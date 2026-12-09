import { Application, Clock, CommandArgumentsError, escapeControls, Redactor } from '@marmeon/core';
import type { CommandInput } from 'marmeon';
import { QueueConnections } from '../connections.ts';
import { assertPriority } from '../queue.ts';
import { isCompositionId } from '../composition.ts';
import type { FailedJob, FailedJobStore, QueueDriver } from '../driver.ts';
import { DatabaseFailedJobStore } from '../drivers/database.ts';
import { MemoryFailedJobStore } from '../drivers/memory.ts';
import { QueueSetupError } from '../registry.ts';
import { parseRecord, storedPriority, type ParsedRecord } from '../runner.ts';

/** The migration `make:queue-table` copies — a real file, so the driver tests run exactly what apps get. */
export const QUEUE_MIGRATION = new URL('../../stubs/migrations/0001_01_01_000000_create_jobs_table.ts', import.meta.url);

/** The migration that adds `priority` to `jobs` — the second file `make:queue-table` copies, for an app that has the first. */
export const QUEUE_PRIORITY_MIGRATION = new URL(
  '../../stubs/migrations/0001_01_01_000001_add_priority_to_jobs_table.ts',
  import.meta.url,
);

/** The migration that creates `job_batches`, `job_batch_members` and `job_results` — the third file `make:queue-table` copies. */
export const QUEUE_BATCHES_MIGRATION = new URL(
  '../../stubs/migrations/0001_01_01_000002_create_job_batch_tables.ts',
  import.meta.url,
);

/** `marmeon make:queue-table [--module=system]`: the migrations of `jobs` and `failed_jobs` (their priority column, the tables of batches and results) that an app module lacks. */
export class MakeQueueTableCommand {
  static command = 'make:queue-table';
  static description =
    'Create the migrations for the database queue (jobs, failed_jobs, the priority of jobs, batches and results) that the app lacks';

  static usage = '[--module=system]';
  static options = { module: { type: 'string', short: 'm' } } as const;

  readonly #app: Application;

  constructor(app: Application) {
    this.#app = app;
  }

  async handle(input: CommandInput): Promise<number> {
    const [{ publishOwnMigrations }, { QueueServiceProvider }] = await Promise.all([
      import('@marmeon/database/internal'),
      import('../index.ts'),
    ]);

    return publishOwnMigrations(input, new URL('../../', import.meta.url), QueueServiceProvider, this.#app.providers);
  }
}

/** The first line of a stored error, for listings — its control characters written out, as it may quote what a client sent. */
function headline(job: FailedJob): string {
  const line = escapeControls(job.exception.split('\n')[0] ?? '');

  return line.length > 120 ? `${line.slice(0, 117)}…` : line;
}

/** `marmeon queue:failed`: the failed jobs, newest first. */
export class QueueFailedCommand {
  static command = 'queue:failed';
  static description = 'List the failed jobs';

  readonly #connections: QueueConnections;

  constructor(connections: QueueConnections) {
    this.#connections = connections;
  }

  async handle({ output }: CommandInput): Promise<number> {
    const jobs = await this.#connections.failed().all();

    if (jobs.length === 0) {
      output.line('No failed jobs.');

      return 0;
    }

    for (const job of jobs) {
      output.line(
        escapeControls(`${new Date(job.failedAt).toISOString()}  ${job.uuid}  ${job.job}  (${job.connection}/${job.queue})`),
      );
      output.line(`    ${headline(job)}`);
    }

    output.line(`${jobs.length} failed ${jobs.length === 1 ? 'job' : 'jobs'} — marmeon queue:retry <id|all>, queue:forget <id>`);

    return 0;
  }
}

/** What a failed record needs stored to complete: the batch it counts to (`batch`) and the flow it is the parent of (`flow`). `null`: a field that does not read as an id. */
interface Needs {
  readonly batch?: string | null;
  readonly flow?: string | null;
}

function needsOf(parsed: ParsedRecord, raw: Record<string, unknown>): Needs {
  if (parsed.kind === 'record')
    return {
      ...(parsed.record.batch === undefined ? {} : { batch: parsed.record.batch.id }),
      ...(parsed.record.parentOf === undefined ? {} : { flow: parsed.record.parentOf }),
    };
  // A record of a newer release was read as an envelope only: its `batch` and `parentOf` are read as plainly as that release writes them. A release that keeps
  // them elsewhere is retried unguarded, and its own worker decides.
  const plain = (value: unknown): string | null => (typeof value === 'string' && isCompositionId(value) ? value : null);

  return {
    ...(raw.batch === undefined
      ? {}
      : {
          batch: plain(
            typeof raw.batch === 'object' && raw.batch !== null ? (raw.batch as Record<string, unknown>).id : undefined,
          ),
        }),
    ...(raw.parentOf === undefined ? {} : { flow: plain(raw.parentOf) }),
  };
}

/** Why a job that needs the stored batch or flow `id` cannot be retried on `driver` — as the rest of a sentence — or `undefined` when it is stored (and, for a batch, not cancelled with the job counted as failed). Fails closed: no store, an unreadable one and a flow that is none refuse too. */
async function storeProblem(
  driver: QueueDriver,
  uuid: string,
  role: 'batch' | 'flow',
  id: string | null,
): Promise<((connection: string) => string) | undefined> {
  const what = role === 'batch' ? 'belongs to the batch' : 'is the parent of the flow';

  if (id === null)
    return () =>
      `has a "${role === 'batch' ? 'batch' : 'parentOf'}" that does not read as a ${role} id, so no ${role} could count it.`;
  let found;

  try {
    const store = await driver.composition?.();

    if (store === undefined) return (connection) => `${what} ${id}, but the ${connection} connection keeps no batches.`;
    found = await store.find(id);
  } catch (error) {
    return () => `${what} ${id}, which could not be read (${error instanceof Error ? error.message : String(error)}).`;
  }

  if (found === undefined)
    return () =>
      `${what} ${id}, which is gone (deleted or pruned): the job cannot complete it any more. Forget it with queue:forget if you do not need it.`;
  // A job the cancelled batch counts as failed would be skipped by the worker, counted as ended and taken off the batch's failed list, and its failed entry would be gone.
  // An entry the store could not count (its ack or fail was refused) is not on that list: it stays retryable, the skip counts it as ended and `finally` can still run.
  // That holds for an uncounted failure too ("refused to count the failure"): `queue:retry` takes it, the worker skips it without running it, and its entry is gone afterwards.
  // A store that lists fewer ids than it counts (`failedJobIds.length < failedJobs`) does not let us tell whether the job is counted: refuse.
  // A parent (role `flow`) is not turned away: it fails again with `failed()`, which says why.
  if (
    role === 'batch' &&
    found.cancelledAt !== undefined &&
    (found.failedJobIds.includes(uuid) || found.failedJobIds.length < found.failedJobs)
  )
    return () =>
      `${what} ${id}, which is cancelled: the worker would skip the job without running it. Forget it with queue:forget if you do not need it.`;
  if (role === 'flow' && found.kind !== 'flow')
    return () => `${what} ${id}, which is no flow: the job cannot run. Forget it with queue:forget if you do not need it.`;

  return undefined;
}

/**
 * Removes the entry `queue:retry` read, after the job was pushed. The built-in stores remove it only while it is still that entry: a worker that already failed the
 * pushed job wrote a new one under the same id, which must stay. Returns whether such a newer entry stays. Any other store is removed by id.
 */
async function forgetRetried(store: FailedJobStore, job: FailedJob): Promise<boolean> {
  if (!(store instanceof DatabaseFailedJobStore || store instanceof MemoryFailedJobStore)) {
    await store.forget(job.uuid);

    return false;
  }

  if (await store.forgetIfUnchanged(job)) return false;

  // Not removed: replaced by a newer failure, or already gone (forgotten meanwhile).
  return (await store.find(job.uuid)) !== undefined;
}

/** `marmeon queue:retry <id…|all>`: puts failed jobs back on their queue — same job id, attempts from zero. */
export class QueueRetryCommand {
  static command = 'queue:retry';
  static description = 'Put failed jobs back on their queue';
  static usage = '<id…|all>';

  readonly #connections: QueueConnections;
  readonly #clock: Clock;

  constructor(connections: QueueConnections, clock: Clock) {
    this.#connections = connections;
    this.#clock = clock;
  }

  async handle({ args, output }: CommandInput): Promise<number> {
    if (args.length === 0) {
      throw new CommandArgumentsError('Pass the ids of the failed jobs (marmeon queue:failed lists them), or all.');
    }

    const store = this.#connections.failed();
    // `all`: oldest first, so the queue keeps their order.
    const jobs = args.includes('all')
      ? (await store.all()).toReversed()
      : await Promise.all(args.map(async (id) => (await store.find(id)) ?? id));
    let code = 0;
    // An id given twice finds the same entry twice: queued again once, and an unknown one reported once. Apart, so that an id unknown to one lookup
    // and found by the other (it failed in between) is still retried.
    const unknown = new Set<string>();
    const handled = new Set<string>();

    for (const job of jobs) {
      const seen = typeof job === 'string' ? unknown : handled;
      const key = typeof job === 'string' ? job : job.uuid;

      if (seen.has(key)) continue;
      seen.add(key);
      if (typeof job === 'string') {
        output.error(`No failed job with the id ${job}.`);
        code = 1;
        continue;
      }

      // Its connection, if it still keeps jobs — else the default one; a connection that no longer exists at all is no place to guess.
      const named = this.#connections.find(job.connection);

      if (!named) {
        output.error(
          escapeControls(
            `The failed job ${job.uuid} came from the queue connection "${job.connection}", which is not configured. Known: ${this.#connections.names().join(', ')}.`,
          ),
        );
        code = 1;
        continue;
      }

      // A record no release will run (no version, a broken chain): queued again it would only fail again.
      const parsed = parseRecord(job.payload);

      if (parsed.kind === 'invalid') {
        output.error(escapeControls(`The failed job ${job.uuid} cannot be retried: ${parsed.reason}`));
        code = 1;
        continue;
      }

      const connection = named.driver !== 'sync' ? job.connection : this.#connections.default;
      // Claimable from now: a worker that cannot read it yet counts the time it is held from here, not from the first dispatch.
      // The count of thrown errors (`maxExceptions`) starts again.
      // The priority is written back only as it reads (a whole number in range, not 0): a stored value that does not is dropped.
      const { exceptions: _counted, priority: stored, ...record } = JSON.parse(job.payload) as Record<string, unknown>;
      const priority = storedPriority(stored);
      const payload = JSON.stringify({
        ...record,
        ...(priority === undefined ? {} : { priority }),
        availableAt: this.#clock.now(),
      });
      const driver = this.#connections.driver(connection);
      const kind = this.#connections.options(connection).driver;
      // A job of a batch that is gone or cancelled would be dropped unrun by the worker, and its failed entry would be gone: refuse here, where the entry is still kept.
      const needs = needsOf(parsed, JSON.parse(job.payload) as Record<string, unknown>);
      let refused: ((connection: string) => string) | undefined;

      for (const role of ['batch', 'flow'] as const) {
        if (needs[role] !== undefined && refused === undefined) refused = await storeProblem(driver, job.uuid, role, needs[role]);
      }

      if (refused !== undefined) {
        output.error(escapeControls(`The failed job ${job.uuid} ${refused(connection)} It is not retried and stays failed.`));
        code = 1;
        continue;
      }

      if (priority !== undefined && kind !== 'sync') {
        try {
          await assertPriority(priority, kind, connection, driver);
        } catch (error) {
          output.error(
            escapeControls(
              `The failed job ${job.uuid} has the priority ${priority} and stays failed: ${(error as Error).message}`,
            ),
          );
          code = 1;
          continue;
        }
      }

      // The parent of a flow is queued again: the flow stops saying that it failed, before the push, so that a flow never looks failed while its parent waits.
      if (typeof needs.flow === 'string') {
        let reopened = false;
        let why = 'the flow could not be marked as waiting again';

        try {
          reopened = (await (await driver.composition?.())?.reopenParent(needs.flow)) === true;
        } catch (error) {
          why = `${why}: ${error instanceof Error ? error.message : String(error)}`;
        }

        if (!reopened) {
          output.error(escapeControls(`The failed job ${job.uuid} is not retried and stays failed: ${why}.`));
          code = 1;
          continue;
        }
      }

      try {
        await driver.push(job.queue, payload, 0, priority === undefined ? undefined : { priority });
      } catch (error) {
        if (typeof needs.flow !== 'string') throw error;
        // The flow was reopened and the parent is not queued: the flow stays (unmarked) until the parent is retried again or `--unfinished` removes it.
        output.error(
          escapeControls(
            `The failed job ${job.uuid} stays failed: it could not be queued (${error instanceof Error ? error.message : String(error)}). Its flow ${needs.flow} stays until the parent is retried again or queue:prune-batches --unfinished removes it.`,
          ),
        );
        code = 1;
        continue;
      }

      const newer = await forgetRetried(store, job);

      output.success(escapeControls(`Queued ${job.job} (${job.uuid}) again on ${connection}/${job.queue}`));
      if (newer) output.line(escapeControls(`A newer failure of ${job.uuid} was recorded meanwhile and stays in queue:failed.`));
    }

    return code;
  }
}

/** `marmeon queue:forget <id>`: deletes a failed job. */
export class QueueForgetCommand {
  static command = 'queue:forget';
  static description = 'Delete a failed job';
  static usage = '<id>';

  readonly #connections: QueueConnections;

  constructor(connections: QueueConnections) {
    this.#connections = connections;
  }

  async handle({ args, output }: CommandInput): Promise<number> {
    const [id] = args;

    if (!id) {
      throw new CommandArgumentsError('Pass the id of the failed job (marmeon queue:failed lists them).');
    }

    if (!(await this.#connections.failed().forget(id))) {
      output.error(`No failed job with the id ${id}.`);

      return 1;
    }

    output.success(`Deleted the failed job ${id}.`);

    return 0;
  }
}

/** `marmeon queue:flush`: deletes every failed job. */
export class QueueFlushCommand {
  static command = 'queue:flush';
  static description = 'Delete all failed jobs';

  readonly #connections: QueueConnections;

  constructor(connections: QueueConnections) {
    this.#connections = connections;
  }

  async handle({ output }: CommandInput): Promise<number> {
    const removed = await this.#connections.failed().flush();

    output.success(`Deleted ${removed} failed ${removed === 1 ? 'job' : 'jobs'}.`);

    return 0;
  }
}

/** `marmeon queue:prune-failed [--hours=168]`: deletes failed jobs older than the given hours — for the scheduler. */
export class QueuePruneFailedCommand {
  static command = 'queue:prune-failed';
  static description = 'Delete failed jobs older than --hours (default 168)';
  static usage = '[--hours=168]';
  static options = { hours: { type: 'string' } } as const;

  readonly #connections: QueueConnections;
  readonly #clock: Clock;

  constructor(connections: QueueConnections, clock: Clock) {
    this.#connections = connections;
    this.#clock = clock;
  }

  async handle({ options, output }: CommandInput): Promise<number> {
    const hours = options.hours === undefined ? 168 : Number(options.hours);

    // A blank value is `Number('') === 0`: `--hours=` would delete every failed job.
    if ((typeof options.hours === 'string' && options.hours.trim() === '') || !Number.isFinite(hours) || hours < 0) {
      throw new CommandArgumentsError('--hours must be a number ≥ 0.');
    }

    // Whole milliseconds, 0 or more: a database column takes no fraction (`--hours=1e-7`) and no time before 1970.
    const removed = await this.#connections.failed().prune(Math.max(0, Math.floor(this.#clock.now() - hours * 3_600_000)));

    output.success(`Pruned ${removed} failed ${removed === 1 ? 'job' : 'jobs'} older than ${hours} hours.`);

    return 0;
  }
}

/** `marmeon queue:size [queue…] [--connection=…]`: how many jobs wait (or run) per queue. */
export class QueueSizeCommand {
  static command = 'queue:size';
  static description = 'Show how many jobs each queue holds';
  static usage = '[queue…] [--connection=database|redis]';
  static options = { connection: { type: 'string' } } as const;

  readonly #connections: QueueConnections;
  readonly #app: Application;

  constructor(connections: QueueConnections, app: Application) {
    this.#connections = connections;
    this.#app = app;
  }

  #redactor(): Redactor {
    return this.#app.container.has(Redactor) ? this.#app.container.make(Redactor) : new Redactor();
  }

  async handle({ args, options, output }: CommandInput): Promise<number> {
    const connection = typeof options.connection === 'string' ? options.connection : this.#connections.default;
    const settings = this.#connections.options(connection);

    if (settings.driver === 'sync') {
      output.line('The sync connection keeps no jobs: each runs when it is dispatched.');

      return 0;
    }

    const driver = this.#connections.driver(connection);
    // Without names: every queue that holds jobs — and the default one, also when it is empty.
    const queues = args.length > 0 ? args : [...new Set([settings.queue, ...(await driver.queues())])];
    // A cache that cannot be read only costs the marks: the sizes are the driver's.
    let paused: readonly string[] = [];

    try {
      paused = await this.#connections.paused({ connection });
    } catch (error) {
      // The text may quote a connection string: it is masked like any other failure a command prints.
      if (!(error instanceof QueueSetupError))
        output.warn(
          this.#redactor().text(
            `Could not read the paused queues, so none is marked: ${error instanceof Error ? error.message : String(error)}`,
          ),
        );
    }

    for (const queue of queues)
      output.line(`${connection}/${queue}: ${await driver.size(queue)}${paused.includes(queue) ? ' (paused)' : ''}`);

    return 0;
  }
}
