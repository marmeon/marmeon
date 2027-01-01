import { hostname } from 'node:os';
import { Cache, CacheConfig, type Lock } from '@marmeon/cache';
import type { CommandClass } from 'marmeon';
import {
  Application,
  Clock,
  ErrorReports,
  EventDispatcher,
  Logger,
  outsideTransaction,
  REDACTED,
  Redactor,
  type Container,
} from '@marmeon/core';
import { messageBase, runWithTask, showInstead, shownFor, trace } from '@marmeon/core/internal';
import { channels, type ScheduleTaskMessage } from '@marmeon/core/diagnostics';
import type { JobClass } from '@marmeon/queue';
import { ScheduleConfig } from './config.ts';
import { CronExpression, ScheduleError } from './cron.ts';
import { displayCommand, displayNameOf, displaySummaryOf } from './display-name.ts';
import {
  ScheduledTaskFailed,
  ScheduledTaskFinished,
  ScheduledTaskSkipped,
  ScheduledTaskStarting,
  type ScheduledTaskEvent,
} from './events.ts';
import { collectTasks, type ScheduleDefinition } from './schedule.ts';
import type { CallableTaskClass, TaskDefinition } from './task.ts';
import { checkTimeZone, isDue, lastDue, MINUTE, minuteOf, nextDue } from './time.ts';
import { withCode, withoutCode } from '@marmeon/core/internal';

/** How far back a scheduler that was down looks for missed runs (`catchUp('once')`). */
export const CATCH_UP_DAYS = 7;
/** Seconds the `onOneServer()` lock of a minute is kept — longer than any two servers' clocks or ticks lie apart. */
export const ONE_SERVER_SECONDS = 3600;
/**
 * Seconds a job queued by `s.job()` stays unique beyond the task's next due time — after that, a job lost on its way
 * (deleted, flushed) no longer blocks new ones.
 */
export const JOB_UNIQUE_FOR = 3600;

/**
 * How long `releaseHeld()` waits for lock requests that do not answer, and how long a run waits for the release of its lock
 * after it ended or after a failed lock request; the same grace `schedule:work` gives the exit.
 */
const RELEASE_WAIT_MS = 2000;

const runs = channels.tracing('schedule.task');

/** A task of the schedule, ready to run. */
export interface Task {
  /** Unique in the app: the job's name, the command line, the class name — or `name()`. */
  readonly name: string;
  readonly definition: TaskDefinition;
  readonly expression: CronExpression;
  readonly timeZone: string;
  /** What it does, unmasked: arguments and payload as given. `schedule:list` shows it masked. */
  readonly summary: string;
}

/** Why a task ran: it was due, it was missed while the scheduler was down (`catchUp('once')`), or `schedule:test`. */
export type RunReason = 'due' | 'catch-up' | 'test';

/** Why a due task did not run. */
export type SkipReason = 'filter' | 'other-server' | 'overlapping' | 'job-waiting';

/** What became of one run. */
export interface TaskResult {
  readonly task: string;
  /** The time it was due (for a catch-up: the last time it was missed). */
  readonly dueAt: number;
  readonly reason: RunReason;
  readonly outcome: 'ran' | 'skipped' | 'failed';
  readonly skipped?: SkipReason;
  /** What it threw — redact it before showing it (a message may quote a secret). */
  readonly error?: unknown;
  readonly ms: number;
}

/** @internal A run that started: its task, and its result once done (never rejects). */
export interface TaskRun {
  readonly task: Task;
  readonly dueAt: number;
  readonly reason: RunReason;
  readonly done: Promise<TaskResult>;
}

/** The output of a scheduled command goes to the log, as the task's. */
type OutputLike = {
  line(text?: string): void;
  info(text: string): void;
  success(text: string): void;
  warn(text: string): void;
  error(text: string): void;
  json(document: { readonly format: number; readonly [key: string]: unknown }): void;
  table(header: readonly string[], rows: readonly (readonly string[])[]): void;
};

async function importQueue() {
  try {
    return await import('@marmeon/queue');
  } catch {
    throw new ScheduleError(
      withCode(
        'Q5',
        's.job() queues jobs — it needs @marmeon/queue in the app: marmeon add queue (if the app does not boot yet: pnpm add -E @marmeon/queue@<version of your app>)',
      ),
    );
  }
}

async function importCli() {
  try {
    return { ...(await import('marmeon')), ...(await import('marmeon/internal')) };
  } catch {
    // Manual on purpose: the missing package is `marmeon` itself, so there is no `marmeon add` to run.
    throw new ScheduleError(
      withCode(
        'Q5',
        's.command() runs console commands — it needs marmeon in the app: pnpm add -E -D marmeon@<version of your app>',
      ),
    );
  }
}

/** "Did you mean …?" — the closest of `known`, if close enough. */
export function didYouMean(name: string, known: readonly string[]): string {
  const distance = (a: string, b: string): number => {
    const row = Array.from({ length: b.length + 1 }, (_, i) => i);

    for (let i = 1; i <= a.length; i++) {
      let previous = row[0]!;

      row[0] = i;
      for (let j = 1; j <= b.length; j++) {
        const current = row[j]!;

        row[j] = Math.min(row[j]! + 1, row[j - 1]! + 1, previous + (a[i - 1] === b[j - 1] ? 0 : 1));
        previous = current;
      }
    }

    return row[b.length]!;
  };
  const best = known.map((candidate) => ({ candidate, d: distance(name, candidate) })).sort((a, b) => a.d - b.d)[0];

  return best && best.d <= Math.max(2, Math.floor(name.length / 3)) ? ` Did you mean "${best.candidate}"?` : '';
}

function nameOf(definition: TaskDefinition): string {
  if (definition.name) return definition.name;
  switch (definition.kind) {
    case 'job':
      return (definition.target as JobClass).job;
    case 'command': {
      const command =
        typeof definition.target === 'string' ? definition.target.trim() : (definition.target as CommandClass).command;

      return [command, ...definition.args].join(' ');
    }

    case 'call':
      return (definition.target as CallableTaskClass).name;
  }
}

function summaryOf(definition: TaskDefinition): string {
  switch (definition.kind) {
    case 'job':
      return `job ${(definition.target as JobClass).job}${definition.payload && Object.keys(definition.payload).length > 0 ? ` ${JSON.stringify(definition.payload)}` : ''}`;
    case 'command':
      return `command ${[typeof definition.target === 'string' ? definition.target.trim() : (definition.target as CommandClass).command, ...definition.args].join(' ')}`;
    case 'call':
      return `call ${(definition.target as CallableTaskClass).name}`;
  }
}

declare module '@marmeon/core' {
  interface ModuleDefinition {
    /** The module's scheduled tasks — `defineSchedule((s) => { s.command('auth:prune-tokens').daily(); })`. */
    readonly schedule?: ScheduleDefinition;
  }
}

/**
 * The app's schedule: the tasks of every module's `schedule`, and what runs when. `marmeon schedule:work` calls
 * {@link tick} at every minute, `marmeon schedule:run` once (system cron); tests use `app.schedule`.
 *
 * Every run is a boundary like a request or a job: outside any transaction, in a container scope of its own, with
 * `{ task }` in its log entries. Runs never wait for each other — a slow task does not hold up the next tick.
 */
export class Scheduler {
  readonly #container: Container;
  readonly #app: Application;
  readonly #config: ScheduleConfig;
  readonly #clock: Clock;
  readonly #logger: Logger;
  /** What a failure's text and a task's name are masked with in the log: the app's (the names its packages add — the session cookie — count too). */
  readonly #redactor: Redactor;
  #tasks: readonly Task[] | undefined;
  /** Overlap locks of runs in progress — freed when the process must stop before they end. */
  readonly #held = new Set<Lock>();
  /** Overlap locks being taken right now: `releaseHeld()` waits for them, so none is taken behind its back. */
  readonly #acquiring = new Map<Promise<unknown>, Lock>();
  /** Counts the `releaseHeld()` calls: a run that began before one never takes its overlap lock after it. */
  #stops = 0;
  /** What a warning calls a lock: its key with the task's display name. */
  readonly #lockNames = new WeakMap<Lock, string>();

  /** @internal Built by the container. */
  constructor(container: Container, app: Application, config: ScheduleConfig, clock: Clock, logger: Logger) {
    this.#container = container;
    this.#app = app;
    this.#config = config;
    this.#clock = clock;
    this.#logger = logger.child({ channel: 'schedule' });
    this.#redactor = container.has(Redactor) ? container.make(Redactor) : new Redactor();
  }

  /** Every task of the app's modules, checked: a frequency each, valid expressions and time zones, unique names. */
  get tasks(): readonly Task[] {
    this.#tasks ??= this.#build();

    return this.#tasks;
  }

  /** @internal The task's name as it may be shown: secrets masked, `[redacted]` when the redactor cannot judge it. */
  displayName(task: Task): string {
    return this.#shown(() => displayNameOf(task.definition, this.#redactor));
  }

  /** @internal The task's {@link Task.summary} as it may be shown. */
  displaySummary(task: Task): string {
    return this.#shown(() => displaySummaryOf(task.definition, this.#redactor));
  }

  /**
   * The task called `name`, else the only one shown as that (see {@link displayName}) — or an error: two or more are shown
   * as it, or none is, and then it lists the names (and the closest one).
   */
  task(name: string): Task {
    const task = this.tasks.find((candidate) => candidate.name === name);

    if (task) return task;
    const shownAs = this.tasks.filter((candidate) => this.displayName(candidate) === name);

    if (shownAs.length === 1) return shownAs[0]!;
    if (shownAs.length > 1)
      throw new ScheduleError(
        withCode(
          'Q5',
          `${shownAs.length} scheduled tasks are shown as "${name}". Give each a name of its own with .name('…'), or pass the full name.`,
        ),
      );
    const names = this.tasks.map((candidate) => this.displayName(candidate));
    // Typed, so its first word need not be a command: masked as text too.
    const asked = this.#shown(() => this.#redactor.text(displayCommand(name, [], this.#redactor)));

    throw new ScheduleError(
      withCode(
        'Q5',
        names.length === 0
          ? `There is no scheduled task "${asked}" — the app's modules schedule none.`
          : `There is no scheduled task "${asked}".${didYouMean(name, names)} Tasks: ${names.join(', ')}.`,
      ),
    );
  }

  /** @internal Whether a task runs the command `name` — e.g. the session asks for `session:prune` (then its lottery stays off). */
  schedules(command: string): boolean {
    return this.tasks.some(
      (task) =>
        task.definition.kind === 'command' &&
        (typeof task.definition.target === 'string'
          ? task.definition.target.trim()
          : (task.definition.target as CommandClass).command) === command,
    );
  }

  /** @internal The tasks due in the minute of `time` (in this environment) — before their `when`/`skip` filters, which are asked when they run. */
  due(time: number): Task[] {
    const minute = minuteOf(time);

    return this.tasks.filter((task) => this.#inEnvironment(task) && isDue(task.expression, minute, task.timeZone));
  }

  /** When `task` is due next after `time`. */
  next(task: Task, time = this.#clock.now()): number | undefined {
    return nextDue(task.expression, time, task.timeZone);
  }

  /**
   * @internal One tick, for the minute of `time`: starts every task due then — and, for a task with `catchUp('once')` (the
   * default), one run if it was due while the scheduler was down (since its last tick, at most {@link CATCH_UP_DAYS}
   * back), however many times it was missed. Resolves, once the runs started, with those runs and the held-back ones (`held`);
   * each run's `done` resolves when it ends.
   *
   * The last tick is kept in the cache: `schedule:last-tick` for tasks that run on one server (any server's tick counts),
   * `schedule:last-tick:<host>` for the others. It is written before the runs start, so a run that began is not caught up
   * by the next tick. A failed write is logged; the tick does not reject. A failed read rejects it, and nothing starts.
   *
   * What a failed write does depends on who ticks. A process that ticks on (`schedule:work`, `options.continuing`) keeps
   * the minutes it ticked itself and catches up from them when the cache has nothing newer: nothing is held back, and a cache
   * that refuses the last-tick write does not stop a task (one that needs a lock of the cache — `onOneServer()`,
   * `withoutOverlapping()`, `s.job()` — still fails while the cache cannot write that). A process that ticks once (`schedule:run`, a test) cannot remember: it holds
   * back the tasks the next tick would catch up again (`catchUp('once')` with a stored last tick) and returns them as
   * `held`. They run once, as soon as a tick can write; until then they do not run — not even those that need no cache. A
   * write that the cache performs but reports as failed is found again by reading the key; one that lands only later makes
   * the run drop out. `catchUp('skip')` tasks and tasks with no stored last tick start at once in both cases.
   */
  async tick(
    time: number,
    options: { readonly continuing?: boolean } = {},
  ): Promise<{ runs: TaskRun[]; held: { task: string; dueAt: number }[] }> {
    const minute = minuteOf(time);
    const cache = this.#cache();
    const continuing = options.continuing === true;
    const sharedKey = 'schedule:last-tick';
    const hostKey = `schedule:last-tick:${hostname()}`;
    const [shared, local] = await Promise.all([cache.get<number>(sharedKey), cache.get<number>(hostKey)]);
    const stored = new Map<string, number | undefined>([
      [sharedKey, shared],
      [hostKey, local],
    ]);
    // What a continuing process knows of its own ticks, where the cache has nothing newer (a lost write, `cache:clear`).
    const floor = (key: string): number | undefined => {
      const kept = continuing ? this.#ticked.get(key) : undefined;
      const value = stored.get(key);

      if (typeof value !== 'number') return kept;

      return kept === undefined ? value : Math.max(value, kept);
    };
    const pending: { task: Task; dueAt: number; reason: RunReason; key: string }[] = [];

    for (const task of this.tasks) {
      if (!this.#inEnvironment(task)) continue;
      const key = task.definition.onOneServer ? sharedKey : hostKey;

      if (isDue(task.expression, minute, task.timeZone)) {
        pending.push({ task, dueAt: minute, reason: 'due', key });
        continue;
      }

      if (task.definition.catchUp !== 'once') continue;
      const previous = floor(key);

      if (previous === undefined || previous >= minute - MINUTE) continue;
      // Missed while the scheduler was down: once, for the last time it was due — not once per missed time.
      const from = Math.max(previous + MINUTE, minute - CATCH_UP_DAYS * 24 * 60 * MINUTE);
      const missed = lastDue(task.expression, from, minute - MINUTE, task.timeZone);

      if (missed !== undefined) pending.push({ task, dueAt: missed, reason: 'catch-up', key });
    }

    const ttl = (CATCH_UP_DAYS + 1) * 86_400;
    const keys = [sharedKey, hostKey];
    // A write that throws before it returns must not reject the tick after the other write is already under way.
    const settled = await Promise.allSettled(
      keys.map((key) => {
        const value = stored.get(key);

        return typeof value === 'number' && value >= minute
          ? undefined
          : Promise.resolve().then(() => cache.put(key, minute, ttl));
      }),
    );
    const failed = new Map<string, unknown>();

    keys.forEach((key, index) => {
      const result = settled[index]!;

      if (result.status === 'rejected') failed.set(key, result.reason as unknown);
    });
    // A held-back run waits for a tick that can write; a write the cache did perform before it said no needs no waiting.
    const unwritten = new Set(failed.keys());

    if (!continuing && unwritten.size > 0) {
      const reads = await Promise.allSettled([...unwritten].map((key) => Promise.resolve().then(() => cache.get<number>(key))));

      [...unwritten].forEach((key, index) => {
        const read = reads[index]!;

        if (read.status === 'fulfilled' && typeof read.value === 'number' && read.value >= minute) unwritten.delete(key);
      });
    }

    const starting: typeof pending = [];
    const held: { task: string; dueAt: number }[] = [];
    const heldNames = new Map<string, string[]>();

    for (const entry of pending) {
      // The next tick would catch this run up again from the old time (no stored time: it catches nothing up).
      const again =
        !continuing &&
        unwritten.has(entry.key) &&
        entry.task.definition.catchUp === 'once' &&
        typeof stored.get(entry.key) === 'number';

      if (again) {
        held.push({ task: entry.task.name, dueAt: entry.dueAt });
        heldNames.set(entry.key, [...(heldNames.get(entry.key) ?? []), this.displayName(entry.task)]);
      } else starting.push(entry);
    }

    for (const [key, error] of failed) this.#logWriteFailure(key, error, heldNames.get(key) ?? []);
    if (continuing) for (const key of keys) this.#ticked.set(key, Math.max(this.#ticked.get(key) ?? minute, minute));

    return { runs: starting.map((entry) => this.#start(entry.task, entry.dueAt, entry.reason)), held };
  }

  /** What `tick` knows of its own minutes, per key of the last tick — only for a process that ticks on. */
  readonly #ticked = new Map<string, number>();

  /** Logs a failed write of the last tick, in a way that cannot throw: the runs of the tick start either way. */
  #logWriteFailure(key: string, error: unknown, names: string[]): void {
    let exception = 'an error that cannot be shown';

    try {
      // A reason that cannot be turned into text (no prototype, a throwing getter) keeps the fallback.
      exception = this.#redactor.text(error instanceof Error ? `${error.name}: ${error.message}` : String(error));
    } catch {}

    try {
      this.#logger.error(
        `The scheduler could not write ${key}.${names.length === 0 ? '' : ` Held until a write of ${key} succeeds: ${names.join(', ')}.`}`,
        { exception },
      );
    } catch {
      // A logger that fails does not stop the runs.
    }
  }

  /** @internal Runs `task` now (`schedule:test`): without its frequency, filters, environments and `onOneServer` — its overlap lock still counts. */
  runNow(task: Task): TaskRun {
    return this.#start(task, minuteOf(this.#clock.now()), 'test');
  }

  /**
   * @internal What a scheduler process checks before its first tick (`schedule:work`, `schedule:run`), on top of the checks at
   * boot: the app has a cache (`ScheduleError` without one), every `s.command()` names a known command, every `s.job()` a
   * registered job. Locks in a cache that is not shared are no error — see {@link lockWarning}.
   */
  async checkProcess(): Promise<void> {
    const tasks = this.tasks;

    if (!this.#container.has(Cache)) {
      throw new ScheduleError(
        withCode(
          'Q5',
          "The scheduler keeps its locks and its last tick in the app's cache — register the CacheServiceProvider of @marmeon/cache (add it to the app: marmeon add cache).",
        ),
      );
    }

    // A command limited to other environments is never run here — and may not exist here (`devtools:prune` locally:
    // its package is a dev dependency, absent in a production install).
    const commands = tasks.filter(
      (task) => task.definition.kind === 'command' && typeof task.definition.target === 'string' && this.#inEnvironment(task),
    );

    if (commands.length > 0) {
      const cli = await importCli();
      const registry = this.#container.has(cli.CommandRegistry)
        ? this.#container.make(cli.CommandRegistry)
        : new cli.CommandRegistry();
      const known = registry.all().map((command) => command.command);

      for (const task of commands) {
        const name = (task.definition.target as string).trim();

        if (!registry.get(name))
          throw new ScheduleError(
            withCode(
              'Q5',
              `The schedule of module ${task.definition.module} runs the command "${this.#shownCommand(name)}", which the app does not have.${didYouMean(name, known)}`,
            ),
          );
      }
    }

    const jobs = tasks.filter((task) => task.definition.kind === 'job');

    if (jobs.length > 0) {
      const queue = await importQueue();

      if (!this.#container.has(queue.Queue))
        throw new ScheduleError(
          withCode(
            'Q5',
            's.job() queues jobs — register the QueueServiceProvider of @marmeon/queue (add it to the app: marmeon add queue).',
          ),
        );
      if (this.#container.has(queue.JobRegistry)) {
        const registry = this.#container.make(queue.JobRegistry);

        for (const task of jobs) {
          const job = task.definition.target as JobClass;

          if (!registry.get(job.job))
            throw new ScheduleError(
              withCode(
                'Q5',
                `The schedule of module ${task.definition.module} queues ${job.name} ("${job.job}"), which is no module's job — add it to jobs: [...] of its module, or no worker can run it.`,
              ),
            );
        }
      }
    }
  }

  /**
   * @internal The warning a scheduler shows at its start, in every environment, when tasks lock with
   * `onOneServer()` or `withoutOverlapping()` in a cache that is not shared: `file` locks hold on this machine only, `memory`
   * locks in this process only. A single scheduler runs correctly with them — a production with one instance included —
   * so it is a warning, not an error. `undefined` when there is nothing to warn about. `schedule:list` shows it too.
   */
  lockWarning(): string | undefined {
    if (!this.#container.has(CacheConfig)) return undefined;
    const { driver } = this.#container.make(CacheConfig);

    if (driver !== 'file' && driver !== 'memory') return undefined;
    const locking = this.tasks.filter((task) => task.definition.onOneServer || task.definition.overlapSeconds !== undefined);

    if (locking.length === 0) return undefined;
    const kinds = [
      locking.some((task) => task.definition.onOneServer) ? 'onOneServer()' : '',
      locking.some((task) => task.definition.overlapSeconds !== undefined) ? 'withoutOverlapping()' : '',
    ].filter(Boolean);
    const scope =
      driver === 'file'
        ? 'locks only hold on this machine. With more than one scheduler instance (more servers), use CACHE_DRIVER=database (marmeon make:cache-table) or redis.'
        : 'locks only hold in this process — a second schedule:work, even on this machine, runs the tasks again. Use CACHE_DRIVER=file for one machine, database (marmeon make:cache-table) or redis for more.';

    return `${kinds.join('/')} ${kinds.length === 1 ? 'locks' : 'lock'} in CACHE_DRIVER=${driver}: ${scope} Tasks: ${locking.map((task) => this.displayName(task)).join(', ')}`;
  }

  /**
   * @internal Frees the overlap locks of runs still going — when the process stops before they end (they end with it). A
   * run that began earlier and has not taken its lock yet (a slow `when()`, a slow lock store) skips instead of taking it,
   * and this waits for the lock requests already under way, so that no such run holds a lock once it resolves — unless the
   * wait (`waitMs`, 2 seconds) ends first: a store that does not answer cannot hold the stop. A lock that cannot be freed
   * (the store fails, or does not answer) stays until it expires; both are logged as a warning. A lock that a request
   * still gets after the wait is given back if that comes before the process ends.
   */
  async releaseHeld(waitMs: number = RELEASE_WAIT_MS): Promise<void> {
    this.#stops++;
    const locks = [...this.#held];

    this.#held.clear();
    const requests = new Set<Lock>();
    const releases = new Set<Lock>();
    const track = (work: Promise<unknown>, lock: Lock, pending: Set<Lock>) => {
      pending.add(lock);

      return work.then(
        () => void pending.delete(lock),
        () => void pending.delete(lock),
      );
    };
    const settled = Promise.all([
      ...[...this.#acquiring].map(([work, lock]) => track(work, lock, requests)),
      ...locks.map((lock) => track(this.#free(lock), lock, releases)),
    ]);
    let timer: NodeJS.Timeout | undefined;
    // Not unref'd: when the hanging call holds no handle, this timer is what keeps the process alive until the warning and
    // the shutdown after it. It is cleared below, so it lives `waitMs` at most.
    const expired = new Promise<'expired'>((resolve) => {
      timer = setTimeout(() => resolve('expired'), waitMs);
    });

    try {
      if ((await Promise.race([settled.then(() => 'settled' as const), expired])) === 'expired') {
        // Built inside the try: an app's redaction pattern that throws must not keep the stop from going on.
        try {
          const named = (pending: Set<Lock>, one: string, many: string) =>
            `${pending.size} ${pending.size === 1 ? one : many} (${[...pending].map((lock) => this.#lockName(lock)).join(', ')})`;
          const parts: string[] = [];

          if (requests.size > 0)
            parts.push(
              `${named(requests, 'lock request', 'lock requests')} did not answer within ${waitMs} ms: a lock ${requests.size === 1 ? 'it' : 'they'} still get${requests.size === 1 ? 's' : ''} is given back if that comes before the process ends and its release answers, otherwise it stays until it expires`,
            );
          if (releases.size > 0)
            parts.push(
              `${named(releases, 'release', 'releases')} did not answer within ${waitMs} ms: ${releases.size === 1 ? 'the lock stays' : 'the locks stay'} until ${releases.size === 1 ? 'it expires' : 'they expire'}`,
            );
          this.#logger.warn(`The scheduler stopped without waiting any longer: ${parts.join('; ')}`);
        } catch {}
      }
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Gives `lock` back after a stop, or when a request for it was answered after the stop. A store that fails here leaves it until it expires: the log says so,
   * and a logger that throws changes nothing.
   */
  async #free(lock: Lock): Promise<void> {
    try {
      await lock.release();
    } catch {
      try {
        this.#logger.warn(`The lock ${this.#lockName(lock)} could not be freed: it may stay until it expires`);
      } catch {}
    }
  }

  /**
   * Gives `lock` back when a run ends or its lock request failed, waiting `waitMs` for the store at most: a store that does not answer cannot hold the
   * end of the run, whose result stays as it is. The lock then may stay until it expires, and the warning says so. A release
   * that fails later is handled by the race and logs nothing more; one that answers later still gives the lock back, and only
   * this run's own (the store frees by owner).
   */
  async #freeWithin(lock: Lock, waitMs: number): Promise<void> {
    // The wrapper turns a `release()` that throws at once into a rejection, so that it takes the same path.
    const release = (async () => lock.release())();
    let timer: NodeJS.Timeout | undefined;
    // Not unref'd: a hanging release holds no handle, and this timer keeps the process alive until the warning is written.
    // Cleared below, so it lives `waitMs` at most.
    const expired = new Promise<'expired'>((resolve) => {
      timer = setTimeout(() => resolve('expired'), waitMs);
    });

    try {
      if ((await Promise.race([release.then(() => 'freed' as const), expired])) === 'expired') {
        try {
          this.#logger.warn(
            `The lock ${this.#lockName(lock)} could not be freed within ${waitMs} ms: it may stay until it expires`,
          );
        } catch {}
      }
    } catch {
      try {
        this.#logger.warn(`The lock ${this.#lockName(lock)} could not be freed: it may stay until it expires`);
      } catch {}
    } finally {
      clearTimeout(timer);
    }
  }

  #build(): Task[] {
    const tasks: Task[] = [];

    for (const module of this.#app.modules) {
      if (module.schedule === undefined) continue;
      for (const definition of collectTasks(module.schedule, module.name)) {
        const name = nameOf(definition);
        const shown = this.#shown(() => displayNameOf(definition, this.#redactor));
        const where = `The task "${shown}" (schedule of module ${module.name})`;
        const source = definition.expression ?? definition.fields?.join(' ');

        if (source === undefined)
          throw new ScheduleError(
            withCode('Q5', `${where} has no frequency — add one: .daily(), .everyFifteenMinutes(), .cron('…').`),
          );
        let expression: CronExpression;

        try {
          expression = new CronExpression(source);
        } catch (error) {
          throw new ScheduleError(withCode('Q5', `${where}: ${withoutCode((error as Error).message)}`));
        }

        const timeZone = checkTimeZone(definition.timeZone ?? this.#config.timeZone, where);
        const existing = tasks.find((task) => task.name === name);

        if (existing) {
          throw new ScheduleError(
            withCode(
              'Q5',
              `Two scheduled tasks are named "${shown}" (modules ${existing.definition.module} and ${module.name}) — the name keys their locks: give one a name of its own with .name('…').`,
            ),
          );
        }

        tasks.push({ name, definition, expression, timeZone, summary: summaryOf(definition) });
      }
    }

    return tasks;
  }

  #inEnvironment(task: Task): boolean {
    return task.definition.environments === undefined || task.definition.environments.includes(this.#config.environment);
  }

  #cache(): Cache {
    if (!this.#container.has(Cache))
      throw new ScheduleError(
        withCode(
          'Q5',
          "The scheduler keeps its locks and its last tick in the app's cache — register the CacheServiceProvider of @marmeon/cache.",
        ),
      );

    return this.#container.make(Cache);
  }

  #start(task: Task, dueAt: number, reason: RunReason): TaskRun {
    return { task, dueAt, reason, done: this.#execute(task, dueAt, reason) };
  }

  /** One run — never rejects: a failure is logged and reported in the result, the scheduler goes on. Traced on `schedule.task` while something listens. */
  #execute(task: Task, dueAt: number, reason: RunReason): Promise<TaskResult> {
    if (!runs.hasSubscribers) return this.#run(task, dueAt, reason);
    const message: ScheduleTaskMessage = {
      ...messageBase(this.#app),
      task: task.name,
      displayName: this.displayName(task),
      dueAt,
      reason,
    };

    return trace(
      runs,
      message,
      () => this.#run(task, dueAt, reason),
      (ended, result) => {
        ended.outcome = result.outcome;
        if (result.skipped) ended.skipped = result.skipped;
        if (result.outcome === 'failed') ended.error = result.error;
      },
    );
  }

  /**
   * Takes the overlap lock for a run that began when `releaseHeld()` had been called `stops` times. Resolves `taken` (the
   * run holds it), `held` (another run holds it) or `stopping` (`releaseHeld()` came first: the lock is not held, the run
   * must not start). A store that fails after it set the lock gets the lock back before the error reaches the run.
   */
  async #takeOverlap(lock: Lock, stops: number): Promise<'taken' | 'held' | 'stopping'> {
    if (stops !== this.#stops) return 'stopping';

    const taking = (async () => {
      try {
        if (!(await lock.get())) return 'held' as const;
      } catch (error) {
        await this.#freeWithin(lock, RELEASE_WAIT_MS);

        throw error;
      }

      if (stops === this.#stops) {
        this.#held.add(lock);

        return 'taken' as const;
      }

      // `releaseHeld()` came while the store was answering: this run never starts, so the lock goes back.
      await this.#free(lock);

      return 'stopping' as const;
    })();

    this.#acquiring.set(taking, lock);
    try {
      return await taking;
    } finally {
      this.#acquiring.delete(taking);
    }
  }

  async #run(task: Task, dueAt: number, reason: RunReason): Promise<TaskResult> {
    const started = performance.now();
    const stops = this.#stops;
    const result = (outcome: TaskResult['outcome'], extra: Partial<TaskResult> = {}): TaskResult => ({
      task: task.name,
      dueAt,
      reason,
      outcome,
      ms: Math.round(performance.now() - started),
      ...extra,
    });

    const name = this.displayName(task);

    // A run is a boundary: never inside a transaction of whoever ticked, in a scope of its own (like a request or a job).
    return outsideTransaction(() =>
      runWithTask({ task: task.name, displayName: name }, async () => {
        const scope = this.#container.createScope();
        const logger = this.#logger.child({ task: name });
        const about = { task: task.name, dueAt, reason };
        // The events go through the app's dispatcher; a listener's error is logged, never the run's.
        const emit = async (event: ScheduledTaskEvent) => {
          try {
            await scope.make(EventDispatcher).dispatch(event);
          } catch (error) {
            const shown = shownFor(error) ?? error;

            logger.warn(
              `A listener of ${event.constructor.name} failed: ${this.#redactor.text(shown instanceof Error ? shown.message : String(shown))}`,
            );
          }
        };
        const skip = async (skipped: SkipReason) => {
          await emit(new ScheduledTaskSkipped({ ...about, skipped }));

          return result('skipped', { skipped });
        };
        let outcome: TaskResult;

        try {
          if (reason !== 'test' && !(await this.#passes(task, scope))) {
            logger.debug(`Skipped ${name}: its when()/skip() said no`);

            return await skip('filter');
          }

          const cache = this.#cache();

          const stopping = async () => {
            logger.info(`Skipped ${name}: the scheduler is stopping (withoutOverlapping)`);

            return await skip('overlapping');
          };

          // A run of a stopping scheduler must not take the minute from a scheduler that stays.
          if (task.definition.overlapSeconds !== undefined && stops !== this.#stops) return await stopping();

          let oneServer: Lock | undefined;

          if (reason !== 'test' && task.definition.onOneServer) {
            const minute = new Date(dueAt).toISOString().slice(0, 16);

            oneServer = cache.lock(`schedule:${task.name}:${minute}`, ONE_SERVER_SECONDS);
            this.#lockNames.set(oneServer, `schedule:${name}:${minute}`);

            if (!(await oneServer.get())) {
              logger.debug(`Skipped ${name}: another server runs it`);

              return await skip('other-server');
            }
          }

          let overlap: Lock | undefined;

          if (task.definition.overlapSeconds !== undefined) {
            overlap = cache.lock(`schedule:overlap:${task.name}`, task.definition.overlapSeconds);
            this.#lockNames.set(overlap, `schedule:overlap:${name}`);
            const taken = await this.#takeOverlap(overlap, stops);

            if (taken === 'stopping') {
              if (oneServer) await this.#free(oneServer);

              return await stopping();
            }

            if (taken === 'held') {
              logger.info(`Skipped ${name}: its previous run has not finished (withoutOverlapping)`);

              return await skip('overlapping');
            }
          }

          try {
            logger.info(reason === 'catch-up' ? `Running ${name} — missed while the scheduler was down` : `Running ${name}`);
            await emit(new ScheduledTaskStarting(about));
            const queued = await this.#perform(task, dueAt, scope, logger);

            if (queued === false) {
              logger.info(`Skipped ${name}: the job queued last time still waits for a worker`);
              outcome = result('skipped', { skipped: 'job-waiting' });
            } else {
              outcome = result('ran');
              logger.info(`Done: ${name}`, { ms: outcome.ms });
            }
          } finally {
            if (overlap) {
              this.#held.delete(overlap);
              await this.#freeWithin(overlap, RELEASE_WAIT_MS);
            }
          }
        } catch (error) {
          const shown = shownFor(error) ?? error;
          const exception = this.#redactor.text(shown instanceof Error ? `${shown.name}: ${shown.message}` : String(shown));

          if (this.#container.has(ErrorReports)) {
            this.#container.make(ErrorReports).report(error, {
              source: 'schedule',
              context: { task: task.name },
              log: {
                message: `Failed: ${name}`,
                bindings: { channel: 'schedule', task: name },
                fields: { exception },
              },
            });
          } else {
            logger.error(`Failed: ${name}`, { exception });
          }

          const failed = result('failed', { error });

          const event = new ScheduledTaskFailed({ ...about, error, ms: failed.ms });
          const reduced = shownFor(error);

          // What the devtools record of the event; the listeners get it as it is.
          if (reduced !== undefined) showInstead(event, new ScheduledTaskFailed({ ...about, error: reduced, ms: failed.ms }));
          await emit(event);

          return failed;
        }

        if (outcome.outcome === 'skipped') await emit(new ScheduledTaskSkipped({ ...about, skipped: outcome.skipped! }));
        else await emit(new ScheduledTaskFinished({ ...about, ms: outcome.ms }));

        return outcome;
      }),
    );
  }

  /** A redaction that throws (an app's pattern) hides the text; it must not fail the run. */
  #shown(make: () => string): string {
    try {
      return make();
    } catch {
      return REDACTED;
    }
  }

  #shownCommand(command: string, args: readonly string[] = []): string {
    return this.#shown(() => displayCommand(command, args, this.#redactor));
  }

  #lockName(lock: Lock): string {
    return this.#lockNames.get(lock) ?? REDACTED;
  }

  async #passes(task: Task, scope: Container): Promise<boolean> {
    for (const filter of task.definition.when) if (!(await filter(scope))) return false;
    for (const filter of task.definition.skip) if (await filter(scope)) return false;

    return true;
  }

  /** Does the work; `false` when a job was not queued because the last one still waits. */
  async #perform(task: Task, dueAt: number, scope: Container, logger: Logger): Promise<boolean | void> {
    const { definition } = task;

    switch (definition.kind) {
      case 'job': {
        const { Queue } = await importQueue();
        // Unique until right before its `handle()` runs: while the last one still waits, no second one — workers that are behind
        // or down find one waiting job, not one per tick. The lock outlives the next due time (by JOB_UNIQUE_FOR), so a
        // job lost on its way never blocks the task for longer than that.
        const next = nextDue(task.expression, dueAt, task.timeZone);
        let id: string | undefined;

        try {
          id = await scope.make(Queue).dispatch(definition.target as JobClass, definition.payload as never, {
            unique: `schedule:${task.name}`,
            uniqueUntil: 'processing',
            uniqueFor: (next === undefined ? 0 : (next - dueAt) / 1000) + JOB_UNIQUE_FOR,
          });
        } catch (error) {
          // The task's key starts with `schedule:`, so a job named `<job>:schedule` owns the same lock: the dispatch cannot work until that job is renamed.
          // Only the refusal of that unique key counts: on the sync connection the dispatch also runs the job, and a key refused inside it (a
          // middleware, a nested dispatch) keeps its own error. `kind` is a guard no run reaches: the outer unique check refuses this key
          // first, so an `overlap` refusal with it cannot arrive here.
          // Loaded defensively: a missing export or a failed import never hides the original error.
          const { JobKeyLockError: lock } = await import('@marmeon/queue/internal').catch(() => ({ JobKeyLockError: undefined }));

          if (typeof lock !== 'function' || !(error instanceof lock)) throw error;
          if (
            error.kind !== 'unique' ||
            error.job !== (definition.target as JobClass).job ||
            error.key !== `schedule:${task.name}`
          )
            throw error;
          throw new ScheduleError(
            withCode(
              'Q5',
              `The task "${this.displayName(task)}" queues the job "${error.job}", but the app registers a job named "${error.other}", and the unique key of a scheduled job starts with "schedule:", so both name one lock. Rename "${error.other}" so it does not begin with "${error.job}:". See docs/queues.md#unique-jobs.`,
            ),
          );
        }

        return id !== undefined;
      }

      case 'command': {
        const cli = await importCli();
        const Command =
          typeof definition.target === 'string'
            ? this.#container.has(cli.CommandRegistry)
              ? this.#container.make(cli.CommandRegistry).get(definition.target.trim())
              : undefined
            : (definition.target as CommandClass);

        if (!Command) throw new ScheduleError(`The command "${this.#shownCommand(String(definition.target))}" does not exist.`);
        const output = taskOutput(cli.Output, logger);
        const code = await cli.runCommand(scope, Command, definition.args, {
          output,
          root: this.#app.root,
          spawn: (...args) => cli.spawnMarmeon(this.#app.root, args),
        });

        if (code !== 0)
          throw new ScheduleError(`marmeon ${this.#shownCommand(Command.command, definition.args)} exited with code ${code}.`);

        return;
      }

      case 'call': {
        const instance = scope.make(definition.target as never) as { handle?: () => unknown };

        if (typeof instance.handle !== 'function')
          throw new ScheduleError(
            `${(definition.target as CallableTaskClass).name} has no handle() — s.call() runs callable task classes.`,
          );
        await instance.handle();

        return;
      }
    }
  }
}

/** An `Output` whose lines go to the task's log. */
function taskOutput(Output: new () => OutputLike, logger: Logger): OutputLike {
  const output = new Output();

  return Object.assign(output, {
    line: (text = '') => text !== '' && logger.info(text),
    info: (text: string) => logger.info(text),
    success: (text: string) => logger.info(text),
    warn: (text: string) => logger.warn(text),
    error: (text: string) => logger.error(text),
  });
}
