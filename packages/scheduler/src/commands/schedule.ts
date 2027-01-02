import type { CommandInput } from 'marmeon';
import { Application, Clock, CommandArgumentsError, environment, escapeControls, Logger, Redactor } from '@marmeon/core';
import { environmentChecks, exitAfterShutdown, shownFor } from '@marmeon/core/internal';
import { ScheduleError } from '../cron.ts';
import { warnJobNames } from '../job-names.ts';
import { Scheduler, type Task, type TaskResult } from '../scheduler.ts';
import { formatMinute, isoMinute } from '../time.ts';
import { ScheduleWorker } from '../worker.ts';

/** Text for the terminal: masked like a log line (an error may quote a secret), control characters escaped. */
function shown(redactor: Redactor, text: string): string {
  return escapeControls(redactor.text(text));
}

function describe(result: TaskResult, redactor: Redactor): string {
  if (result.outcome === 'ran') return `ran (${result.ms} ms)`;
  if (result.outcome === 'failed') {
    const error = shownFor(result.error) ?? result.error;

    return `failed: ${shown(redactor, error instanceof Error ? `${error.name}: ${error.message}` : String(error))}`;
  }

  const why = {
    filter: 'when()/skip() said no',
    'other-server': 'another server runs it',
    overlapping: 'its previous run has not finished',
    'job-waiting': 'the job queued last time still waits',
  };

  return `skipped — ${why[result.skipped!]}`;
}

/** A task's name for the terminal: its display name, masked once by the scheduler — masking it as text again would hide a command word. */
function named(scheduler: Scheduler, task: Task): string {
  return escapeControls(scheduler.displayName(task));
}

/**
 * A scheduler that cannot start (no cache, a missing command …) says so, without a stack trace. One that starts with
 * locks in a cache that is not shared says that too — and starts.
 */
async function checked(
  scheduler: Scheduler,
  output: CommandInput['output'],
  redactor: Redactor,
  options: { warn?: boolean } = {},
): Promise<boolean> {
  try {
    await scheduler.checkProcess();
  } catch (error) {
    if (!(error instanceof ScheduleError)) throw error;
    output.error(shown(redactor, error.message));

    return false;
  }

  const warning = options.warn === false ? undefined : scheduler.lockWarning();

  if (warning) output.warn(escapeControls(warning));

  return true;
}

/**
 * `marmeon schedule:work`: the scheduler as a process of its own — a tick at the start of every minute, until
 * stopped. `marmeon dev` starts it next to the server; in production run one per server under a supervisor (or
 * `schedule:run` from cron). SIGTERM/SIGINT: no new tick; runs still going get `--stop-timeout` seconds, then the process
 * ends and frees their overlap locks.
 */
export class ScheduleWorkCommand {
  static command = 'schedule:work';
  static description = 'Run the scheduled tasks every minute, until stopped';
  static usage = '[--stop-timeout=30]';
  static options = { 'stop-timeout': { type: 'string' } } as const;

  readonly #scheduler: Scheduler;
  readonly #clock: Clock;
  readonly #logger: Logger;
  readonly #redactor: Redactor;
  readonly #app: Application;

  constructor(scheduler: Scheduler, clock: Clock, logger: Logger, redactor: Redactor, app: Application) {
    this.#app = app;
    this.#scheduler = scheduler;
    this.#clock = clock;
    this.#logger = logger.child({ channel: 'schedule' });
    this.#redactor = redactor;
  }

  async handle({ options, output }: CommandInput): Promise<number> {
    const stopTimeout = options['stop-timeout'] === undefined ? 30 : Number(options['stop-timeout']);
    const blank = typeof options['stop-timeout'] === 'string' && options['stop-timeout'].trim() === '';

    if (blank || !Number.isFinite(stopTimeout) || stopTimeout < 0 || stopTimeout > 2_073_600) {
      throw new CommandArgumentsError(
        `--stop-timeout must be a number of seconds from 0 to 2073600 (24 days), not ${String(options['stop-timeout'])}.`,
      );
    }

    if (!(await checked(this.#scheduler, output, this.#redactor))) return 1;

    const stop = new AbortController();
    const onSignal = (signal: NodeJS.Signals) => {
      if (stop.signal.aborted) return; // Ctrl+C arrives twice (terminal + launcher): one shutdown
      this.#logger.info(`${signal} received: no new runs; those still going have ${stopTimeout}s to finish`);
      stop.abort();
      // After the time one provider's `shutdown()` may take as well, so a stuck one does not cut off the providers after it.
      setTimeout(() => process.exit(1), (stopTimeout + 10) * 1000 + this.#app.shutdownTimeoutMs).unref();
    };

    process.on('SIGINT', onSignal).on('SIGTERM', onSignal);

    const tasks = this.#scheduler.tasks;
    // A scheduler as development because a .env says so: a production command — said loudly, not refused.
    const fromDotEnv = environmentChecks.dotEnvDevelopmentWarning('schedule:work');

    if (fromDotEnv) this.#logger.warn(fromDotEnv);
    // The environment it assumed — `.environments(…)` compares against its APP_ENV (`local`, `testing`, `production` by default).
    output.line(
      `Running the schedule every minute: ${tasks.length} ${tasks.length === 1 ? 'task' : 'tasks'}${tasks.length > 0 ? ` (${tasks.map((task) => named(this.#scheduler, task)).join(', ')})` : ''} — in ${environment.describe()}`,
    );
    const worker = new ScheduleWorker(this.#scheduler, this.#clock, this.#logger, this.#redactor);

    try {
      const running = worker.run({ signal: stop.signal });

      // Once, at the start, next to the loop and never before it: a job name another class holds fails every run of its task.
      void warnJobNames(tasks, this.#app, (text) => output.warn(shown(this.#redactor, text)));
      await running;
      if (!(await worker.drain(stopTimeout))) {
        this.#logger.warn(
          `${worker.running} ${worker.running === 1 ? 'run' : 'runs'} did not finish within ${stopTimeout}s and end with the process`,
        );
        await this.#scheduler.releaseHeld();
        exitAfterShutdown(this.#app, 0, 2000);
      }

      this.#logger.info('Scheduler stopped');

      return 0;
    } finally {
      process.off('SIGINT', onSignal).off('SIGTERM', onSignal);
    }
  }
}

/**
 * `marmeon schedule:run`: one tick, for the current minute — for a system cron that calls it every minute
 * (`* * * * * cd /app && marmeon schedule:run`). Waits for the runs, then exits (1 if one failed, or if a task was held back
 * because the cache refused to write the last tick: it runs once a later call can write it). Missed minutes are caught up like in
 * `schedule:work`.
 */
export class ScheduleRunCommand {
  static command = 'schedule:run';
  static description = 'Run the scheduled tasks that are due now (for a system cron, every minute)';

  readonly #scheduler: Scheduler;
  readonly #clock: Clock;
  readonly #redactor: Redactor;

  constructor(scheduler: Scheduler, clock: Clock, redactor: Redactor) {
    this.#scheduler = scheduler;
    this.#clock = clock;
    this.#redactor = redactor;
  }

  async handle({ output }: CommandInput): Promise<number> {
    if (!(await checked(this.#scheduler, output, this.#redactor))) return 1;
    const { runs, held } = await this.#scheduler.tick(this.#clock.now());

    if (runs.length === 0 && held.length === 0) {
      output.line('No scheduled tasks are due.');

      return 0;
    }

    const results = await Promise.all(runs.map((run) => run.done));

    for (const result of results)
      output.line(
        `${named(this.#scheduler, this.#scheduler.task(result.task))}${result.reason === 'catch-up' ? ' (missed earlier)' : ''}: ${describe(result, this.#redactor)}`,
      );

    for (const { task } of held)
      output.error(
        `${named(this.#scheduler, this.#scheduler.task(task))}: held back until the last tick can be written (the cache refused the write)`,
      );

    return results.some((result) => result.outcome === 'failed') || held.length > 0 ? 1 : 0;
  }
}

/** `marmeon schedule:list`: every task, when it runs (in its time zone), when next, and its options. `--json` prints them as a document. */
export class ScheduleListCommand {
  static command = 'schedule:list';
  static description = 'List the scheduled tasks';
  static usage = '[--json]';
  static options = { json: { type: 'boolean' } } as const;

  readonly #scheduler: Scheduler;
  readonly #clock: Clock;

  constructor(scheduler: Scheduler, clock: Clock) {
    this.#scheduler = scheduler;
    this.#clock = clock;
  }

  handle({ options, output }: CommandInput): number {
    const tasks = this.#scheduler.tasks;
    const json = options.json === true;
    // The same warning schedule:work and schedule:run start with.
    const warning = this.#scheduler.lockWarning();

    if (tasks.length === 0 && !json) {
      output.line('No scheduled tasks. Add a schedule to a module: defineModule({ schedule: defineSchedule((s) => { … }) }).');

      return 0;
    }

    const now = this.#clock.now();
    const listed = tasks.map((task) => {
      const { definition } = task;

      return {
        task,
        name: this.#scheduler.displayName(task),
        does: this.#scheduler.displaySummary(task),
        description: definition.description ?? null,
        next: this.#scheduler.next(task, now),
        options: {
          oneServer: definition.onOneServer,
          overlapSeconds: definition.overlapSeconds ?? null,
          catchUp: definition.catchUp,
          environments: definition.environments ? [...definition.environments] : null,
          filtered: definition.when.length + definition.skip.length > 0,
        },
      };
    });

    if (json) {
      output.json({
        format: 2,
        tasks: listed.map(({ task, name, does, description, next, options: taskOptions }) => ({
          name,
          expression: task.expression.source,
          timeZone: task.timeZone,
          next: next === undefined ? null : isoMinute(next, task.timeZone),
          does,
          description,
          options: taskOptions,
        })),
        warnings: warning ? [warning] : [],
      });

      return 0;
    }

    output.table(
      ['Task', 'Schedule', 'Next run', 'Does', 'Options'],
      listed.flatMap(({ task, name, does, description, next, options: o }) => {
        const labels = [
          o.oneServer ? 'one server' : '',
          o.overlapSeconds !== null ? 'no overlap' : '',
          o.catchUp === 'skip' ? 'no catch-up' : '',
          o.environments ? `only ${o.environments.join('/')}` : '',
          o.filtered ? 'filtered' : '',
        ].filter(Boolean);
        const row = [
          escapeControls(name),
          `${task.expression.source} (${task.timeZone})`,
          next === undefined ? '—' : formatMinute(next, task.timeZone),
          escapeControls(does),
          labels.join(', '),
        ];

        return description === null ? [row] : [row, `  ${description}`];
      }),
    );
    if (warning) output.warn(escapeControls(warning));

    return 0;
  }
}

/**
 * `marmeon schedule:test <name>`: runs one task now — whatever its frequency, filters and environments say. The name is the
 * task's own, or the one `schedule:list` shows it as.
 */
export class ScheduleTestCommand {
  static command = 'schedule:test';
  static description = 'Run one scheduled task now';
  static usage = '<name>';

  readonly #scheduler: Scheduler;
  readonly #redactor: Redactor;

  constructor(scheduler: Scheduler, redactor: Redactor) {
    this.#scheduler = scheduler;
    this.#redactor = redactor;
  }

  async handle({ args, output }: CommandInput): Promise<number> {
    const name = args.join(' ').trim();

    if (name === '') {
      throw new CommandArgumentsError(
        `Which task? marmeon schedule:test <name> — one of: ${this.#scheduler.tasks.map((task) => named(this.#scheduler, task)).join(', ') || '(none)'}`,
      );
    }

    // A test run ignores onOneServer(): no word about where its lock lives.
    if (!(await checked(this.#scheduler, output, this.#redactor, { warn: false }))) return 1;
    const task = this.#find(name);
    const result = await this.#scheduler.runNow(task).done;

    (result.outcome === 'failed' ? output.error.bind(output) : output.success.bind(output))(
      `${named(this.#scheduler, task)}: ${describe(result, this.#redactor)}`,
    );

    return result.outcome === 'failed' ? 1 : 0;
  }

  #find(name: string): Task {
    try {
      return this.#scheduler.task(name);
    } catch (error) {
      if (!(error instanceof ScheduleError)) throw error;
      throw new CommandArgumentsError(escapeControls(error.message));
    }
  }
}
