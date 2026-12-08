import { CommandArgumentsError, environment, Application, Logger } from '@marmeon/core';
import { environmentChecks, exitAfterShutdown } from '@marmeon/core/internal';
import type { CommandInput } from 'marmeon';
import { QueueConnections } from '../connections.ts';
import { PRIORITY_COLUMN_MISSING } from '../drivers/database.ts';
import { lockNamePairs } from '../job-lock-names.ts';
import type { JobClass } from '../job.ts';
import { JobRegistry, nameOf, QueueSetupError } from '../registry.ts';
import { longTimeout } from '../timers.ts';

/** Exit code of a worker that had to give up on a job that ignored its timeout (the supervisor restarts it). */
export const EXIT_STUCK = 70;

function number(input: CommandInput, name: string, fallback?: number): number | undefined {
  const raw = input.options[name];

  if (raw === undefined) return fallback;
  const value = Number(raw);

  // A blank value is `Number('') === 0`: `--sleep=` would poll at full speed and `--max-time=` would end the worker at once.
  if (typeof raw !== 'string' || raw.trim() === '' || !Number.isFinite(value) || value < 0) {
    throw new CommandArgumentsError(`--${name} must be a number ≥ 0, not ${String(raw)}.`);
  }

  return value;
}

/** `--stop-timeout`: seconds from 0 to 24 days, the same bound as `schedule:work`. */
function stopTimeoutOf(input: CommandInput): number {
  const raw = input.options['stop-timeout'];

  if (raw === undefined) return 10;
  const value = Number(raw);

  if (typeof raw !== 'string' || raw.trim() === '' || !Number.isFinite(value) || value < 0 || value > 2_073_600) {
    throw new CommandArgumentsError(
      `--stop-timeout must be a number of seconds from 0 to 2073600 (24 days), not ${String(raw)}.`,
    );
  }

  return value;
}

/** `--memory`: megabytes, a number > 0. */
function memory(input: CommandInput): number | undefined {
  const raw = input.options.memory;

  if (raw === undefined) return undefined;
  const value = Number(raw);

  if (typeof raw !== 'string' || raw.trim() === '' || !Number.isFinite(value) || value <= 0)
    throw new CommandArgumentsError(`--memory must be a number of megabytes > 0, not ${String(raw)}.`);

  return value;
}

/** `--block`: seconds, a number > 0. */
function block(input: CommandInput): number | undefined {
  const raw = input.options.block;

  if (raw === undefined) return undefined;
  const value = Number(raw);

  if (typeof raw !== 'string' || raw.trim() === '' || !Number.isFinite(value) || value <= 0)
    throw new CommandArgumentsError(`--block must be a number of seconds > 0, not ${String(raw)}.`);

  return value;
}

/** `--concurrency`: a whole number ≥ 1. */
function concurrency(input: CommandInput): number {
  const raw = input.options.concurrency;

  if (raw === undefined) return 1;
  const value = Number(raw);

  if (typeof raw !== 'string' || raw.trim() === '' || !Number.isInteger(value) || value < 1)
    throw new CommandArgumentsError(`--concurrency must be a whole number ≥ 1, not ${String(raw)}.`);

  return value;
}

/**
 * `marmeon queue:work`: processes jobs until stopped — one at a time (`--concurrency=N`: N at once), each in its own container scope. Without `--queue`
 * it takes every queue fairly; `--queue=mail,default` narrows it down, in strict priority order. On
 * SIGTERM/SIGINT the running jobs may finish for `--stop-timeout` seconds; a job that ignores its timeout ends the worker
 * (code 70) — run workers under a supervisor. See `docs/queues.md#running-workers`.
 */
export class QueueWorkCommand {
  static command = 'queue:work';
  static description = 'Process jobs from the queue';
  static usage =
    '[--connection=database|redis] [--queue=mail,default] [--concurrency=N] [--max-jobs=N] [--max-time=S] [--memory=MB] [--sleep=1] [--block=S] [--stop-timeout=10] [--stop-when-empty] [--no-heartbeat]';

  static options = {
    connection: { type: 'string' },
    queue: { type: 'string' },
    concurrency: { type: 'string' },
    'max-jobs': { type: 'string' },
    'max-time': { type: 'string' },
    memory: { type: 'string' },
    sleep: { type: 'string' },
    block: { type: 'string' },
    'stop-timeout': { type: 'string' },
    'stop-when-empty': { type: 'boolean' },
    'no-heartbeat': { type: 'boolean' },
  } as const;

  readonly #connections: QueueConnections;
  readonly #logger: Logger;
  readonly #app: Application;

  constructor(connections: QueueConnections, logger: Logger, app: Application) {
    this.#connections = connections;
    this.#logger = logger;
    this.#app = app;
  }

  async handle(input: CommandInput): Promise<number> {
    const { options, output } = input;
    let setup;

    try {
      setup = this.#setup(input);
    } catch (error) {
      // A configuration problem is a message, not a stack trace.
      if (!(error instanceof QueueSetupError)) throw error;
      output.error(error.message);

      return 1;
    }

    const {
      connection,
      stopTimeout,
      queues,
      worker,
      sleep,
      block: blockSeconds,
      maxJobs,
      maxTime,
      memory: memoryMb,
      concurrency: jobsAtOnce,
    } = setup;

    const stop = new AbortController();
    const onSignal = (signal: NodeJS.Signals) => {
      if (stop.signal.aborted) return; // a second signal (Ctrl+C reaches every process of the group, a supervisor may repeat): one shutdown
      this.#logger.info(`${signal} received: no new jobs; the running ones have ${stopTimeout}s to finish`);
      stop.abort();
      // A shutdown that hangs anyway (a stuck release) still ends — after the time one provider's `shutdown()` may take, so a stuck one does not cut off the providers after it.
      longTimeout(() => process.exit(1), (stopTimeout + 10) * 1000 + this.#app.shutdownTimeoutMs, { unref: true });
    };

    process.on('SIGINT', onSignal).on('SIGTERM', onSignal);

    // A worker as development because a .env says so: a production command — said loudly, not refused.
    const fromDotEnv = environmentChecks.dotEnvDevelopmentWarning('queue:work');

    if (fromDotEnv) this.#logger.warn(fromDotEnv);
    // The environment it assumed: `in production (APP_ENV=staging)`, `in production (APP_ENV=production, NODE_ENV unset)`.
    output.line(
      `Processing jobs of the ${connection} connection: ${describeQueues(queues, this.#connections.options(connection).driver)}${jobsAtOnce > 1 ? ` — ${jobsAtOnce} jobs at a time` : ''} — in ${environment.describe()}`,
    );
    if (jobsAtOnce > 1) await this.#warnPool(connection, jobsAtOnce, output);
    await this.#warnPriority(connection, output);
    this.#warnLockNames(output);
    try {
      let result;

      try {
        result = await worker.run({
          ...(queues ? { queues } : {}),
          sleep,
          ...(blockSeconds !== undefined ? { block: blockSeconds } : {}),
          concurrency: jobsAtOnce,
          ...(maxJobs !== undefined ? { maxJobs } : {}),
          ...(maxTime !== undefined ? { maxTime } : {}),
          ...(memoryMb !== undefined ? { memory: memoryMb } : {}),
          stopOnRestart: true,
          stopWhenEmpty: options['stop-when-empty'] === true,
          stopTimeout,
          signal: stop.signal,
          onStuck: () => process.exit(EXIT_STUCK),
        });
      } catch (error) {
        // Jobs may still run in this process (a failing driver): once the app has shut down, end it anyway.
        exitAfterShutdown(this.#app, 1, 2000);
        throw error;
      }

      this.#logger.info(
        `Worker stopped (${result.reason}): ${result.processed} processed, ${result.released} released, ${result.failed} failed`,
      );
      // An interrupted job was released but may still hold the process (a hung socket): once the app has shut down, exit anyway — with 0.
      if (result.reason === 'interrupted') exitAfterShutdown(this.#app, 0, 2000);

      return 0;
    } finally {
      process.off('SIGINT', onSignal).off('SIGTERM', onSignal);
    }
  }

  /** More jobs at once than the queue's database connection can run statements for: they wait on each other. A warning never stops the worker. */
  async #warnPool(connection: string, jobs: number, output: CommandInput['output']): Promise<void> {
    try {
      const pool = await this.#connections.poolLimit(connection);

      if (!pool) return;
      // MySQL shares the Postgres branch: both are pools, not one connection.
      if (pool.driver === 'sqlite') {
        output.warn(
          `--concurrency=${jobs} on SQLite: the database connection "${pool.database}" is one connection, so the jobs' statements run one after the other. Use PostgreSQL or Redis for the queue to gain from it.`,
        );
      } else if (jobs >= pool.limit) {
        output.warn(
          `--concurrency=${jobs} is not below the pool of the queue's database connection "${pool.database}" (${pool.limit}; poolMax, DB_POOL_MAX for the default connection): the jobs and the worker's claims wait for a free connection. Raise the pool above the concurrency.`,
        );
      }
    } catch {
      // A warning that cannot be made never stops the worker.
    }
  }

  /** A database queue whose jobs table has no `priority` column yet: it claims in the order of a table without priorities and refuses a priority — said once, at the start. A warning never stops the worker. */
  async #warnPriority(connection: string, output: CommandInput['output']): Promise<void> {
    try {
      if (this.#connections.options(connection).driver !== 'database') return;
      if ((await this.#connections.driver(connection).priorities?.()) !== false) return;
      output.warn(
        `The jobs table of the "${connection}" queue connection ${PRIORITY_COLUMN_MISSING} Until then the jobs are claimed in the order of a table without priorities, and a dispatch with a priority throws a QueueError.`,
      );
    } catch {
      // A warning that cannot be made never stops the worker.
    }
  }

  /** One warning per pair of job names that can share a lock. A warning never stops the worker. */
  #warnLockNames(output: CommandInput['output']): void {
    try {
      const classes = new Map<string, string>();

      for (const job of this.#app.container.make(JobRegistry).all()) classes.set(job.job, safeName(job));
      for (const [short, long] of lockNamePairs([...classes.keys()])) {
        try {
          output.warn(
            `The jobs "${short}" (${classes.get(short)}) and "${long}" (${classes.get(long)}) can share a lock: "${short}" with the key "${long.slice(short.length + 1)}:<key>" and "${long}" with the key "<key>" name one lock, for a unique key as for a withoutOverlapping() key without shared. The queue refuses such a unique key of "${short}" with a QueueError at dispatch, and fails the job at once, without retrying, when its withoutOverlapping() key does: it goes to the failed jobs (on sync, the dispatch call throws). Rename one of the jobs so it does not begin with the other's name and a colon (keep the old name registered until its waiting jobs are gone), or build the keys of "${short}" so they do not start with "${long.slice(short.length + 1)}:". See docs/queues.md#unique-jobs.`,
          );
        } catch {
          // This pair's line cannot be made or printed: the next pair is still checked.
        }
      }
    } catch {
      // A warning that cannot be made never stops the worker.
    }
  }

  #setup(input: CommandInput) {
    const { options } = input;
    const connection = typeof options.connection === 'string' ? options.connection : this.#connections.default;
    const stopTimeout = stopTimeoutOf(input);
    let queues: string[] | undefined;

    if (options.queue !== undefined) {
      queues =
        typeof options.queue === 'string'
          ? options.queue
              .split(',')
              .map((queue) => queue.trim())
              .filter(Boolean)
          : [];
      if (queues.length === 0) throw new CommandArgumentsError('--queue names no queue — leave it out to take every queue.');
      if (queues.filter((queue) => queue === '*').length > 1) throw new CommandArgumentsError('--queue names * more than once.');
      // `--queue=*` alone is no list: every queue, the same as without --queue.
      if (queues.length === 1 && queues[0] === '*') queues = undefined;
    }

    const blockSeconds = block(input);
    const worker = this.#connections.worker(connection, stopTimeout, { heartbeat: options['no-heartbeat'] !== true });

    if (blockSeconds !== undefined && typeof this.#connections.driver(connection).wait !== 'function') {
      throw new CommandArgumentsError(
        `--block needs a queue driver that can wait for a push, such as redis: the "${connection}" connection uses the ${this.#connections.options(connection).driver} driver, which cannot.`,
      );
    }

    return {
      connection,
      stopTimeout,
      queues,
      worker,
      sleep: number(input, 'sleep', 1)!,
      block: blockSeconds,
      maxJobs: number(input, 'max-jobs'),
      maxTime: number(input, 'max-time'),
      memory: memory(input),
      concurrency: concurrency(input),
    };
  }
}

/** A class's name for a message: `nameOf`, and a stand-in when the class's `name` is a getter that throws. */
function safeName(job: JobClass): string {
  try {
    return nameOf(job);
  } catch {
    return '(unnamed class)';
  }
}

/** The start line's queues: `every queue (oldest first)`, `mail, default` (strict), `mail, every other queue (oldest first)`. */
function describeQueues(queues: readonly string[] | undefined, driver: string): string {
  const how = driver === 'database' ? ' (oldest first)' : driver === 'redis' ? ' (in turn)' : '';

  if (!queues) return `every queue${how}`;

  return queues.map((queue) => (queue === '*' ? `every other queue${how}` : queue)).join(', ');
}
