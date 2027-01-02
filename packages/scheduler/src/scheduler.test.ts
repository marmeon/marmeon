import { hostname } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { Cache, CacheServiceProvider, type LockStore } from '@marmeon/cache';
import { CACHE_MIGRATION, MemoryStore, StoreCache } from '@marmeon/cache/internal';
import { CliServiceProvider, DevProcesses, type CommandInput } from 'marmeon';
import { CommandRegistry } from 'marmeon/internal';
import { showInstead } from '@marmeon/core/internal';
import {
  Clock,
  ConsoleLogger,
  createApplication,
  currentLogContext,
  currentTask,
  defineModule,
  ErrorReports,
  EventRegistry,
  inTransaction,
  listen,
  Logger,
  providerJobs,
  Redactor,
  type Application,
  type ErrorReport,
  type ErrorReporter,
  type ListenerBinding,
  type ModuleDefinition,
  type ServiceProviderClass,
} from '@marmeon/core';
import { EventFake, TestClock } from '@marmeon/core/testing';
import { channels, type ScheduleTaskMessage } from '@marmeon/core/diagnostics';
import { shownFor } from '@marmeon/core/internal';
import { Connections, DatabaseServiceProvider, type Migration } from '@marmeon/database';
import { runMigration } from '@marmeon/database/internal';
import { EncryptionServiceProvider, generateKey } from '@marmeon/encryption';
import { createPinoLogger } from '@marmeon/log';
import {
  Queue,
  QueueConnections,
  QueueServiceProvider,
  withoutOverlapping,
  type JobClass,
  type JobPayload,
} from '@marmeon/queue';
import { QUEUE_MIGRATION } from '@marmeon/queue/internal';
import * as v from 'valibot';
import { readdirSync, readFileSync } from 'node:fs';
import { Output } from 'marmeon';
import { afterEach, assert, describe, expect, it, onTestFinished, vi } from 'vitest';
import { ScheduleError } from './cron.ts';
import { collectTasks } from './schedule.ts';
import type { UnscheduledTask } from './task.ts';
import {
  defineSchedule,
  ScheduledTaskEvent,
  ScheduledTaskFailed,
  ScheduledTaskFinished,
  ScheduledTaskSkipped,
  ScheduledTaskStarting,
  Scheduler,
  SchedulerServiceProvider,
  type TaskResult,
} from './index.ts';
import { ScheduleTester } from './testing.ts';
import { MINUTE } from './time.ts';
import { ScheduleWorker } from './worker.ts';
import { ScheduleWorkCommand } from './commands/schedule.ts';
import { ScheduleConfig } from './config.ts';
import { warnJobNames } from './job-names.ts';
import { tempDir } from '../../../scripts/test/temp-dir.js';

/** Log entries, for assertions — and silence. */
class Recorder implements Logger {
  readonly entries: { level: string; message: string; context: Record<string, unknown> }[];
  readonly #context: Record<string, unknown>;
  constructor(entries: Recorder['entries'] = [], context: Record<string, unknown> = {}) {
    this.entries = entries;
    this.#context = context;
  }

  debug(message: string, context = {}) {
    this.entries.push({ level: 'debug', message, context: { ...this.#context, ...context } });
  }

  info(message: string, context = {}) {
    this.entries.push({ level: 'info', message, context: { ...this.#context, ...context } });
  }

  warn(message: string, context = {}) {
    this.entries.push({ level: 'warn', message, context: { ...this.#context, ...context } });
  }

  error(message: string, context = {}) {
    this.entries.push({ level: 'error', message, context: { ...this.#context, ...context } });
  }

  child(context: Record<string, unknown>): Logger {
    return new Recorder(this.entries, { ...this.#context, ...context });
  }
}

/** What the tasks of this file did — a test-only recorder, injected. */
class Runs {
  readonly entries: { task: string; at: number; unit?: string; inTransaction?: boolean }[] = [];
  count(task: string): number {
    return this.entries.filter((entry) => entry.task === task).length;
  }
}

/** Something scoped: one per run, never shared between runs. */
class UnitOfWork {
  readonly id = crypto.randomUUID();
}

class CountRun {
  readonly #runs: Runs;
  readonly #unit: UnitOfWork;
  readonly #clock: Clock;
  constructor(runs: Runs, unit: UnitOfWork, clock: Clock) {
    this.#runs = runs;
    this.#unit = unit;
    this.#clock = clock;
  }

  handle() {
    // The run's log context names its task.
    this.#runs.entries.push({
      task: String(currentLogContext().task),
      at: this.#clock.now(),
      unit: this.#unit.id,
      inTransaction: inTransaction(),
    });
  }
}

class Gate {
  #open: () => void = () => {};
  promise = new Promise<void>((resolve) => (this.#open = resolve));
  running = 0;
  most = 0;
  open() {
    this.#open();
  }
}

/** Takes until the gate opens — a task that runs for minutes. */
class SlowTask {
  readonly #gate: Gate;
  readonly #runs: Runs;
  constructor(gate: Gate, runs: Runs) {
    this.#gate = gate;
    this.#runs = runs;
  }

  async handle() {
    this.#gate.running++;
    this.#gate.most = Math.max(this.#gate.most, this.#gate.running);
    this.#runs.entries.push({ task: 'slow', at: 0 });
    await this.#gate.promise;
    this.#gate.running--;
  }
}

const reported: ErrorReport[] = [];

class Collecting implements ErrorReporter {
  report(report: ErrorReport): void {
    reported.push(report);
  }
}
class ReportingProvider {
  static errorReporters = [Collecting];
}

class FailingTask {
  handle() {
    throw new Error('the report service is down');
  }
}

/** An error whose `message` cannot be read. */
const unreadableMessage = () =>
  Object.defineProperty(new RangeError(), 'message', {
    get() {
      throw new Error('the message cannot be read');
    },
  });

/** What can be thrown and not be read, and the text that stands for it. `thrown` is a function, so that Vitest never prints the value. */
const UNREADABLE: { what: string; thrown: () => unknown; text: string }[] = [
  { what: 'an object without a prototype', thrown: () => Object.create(null) as unknown, text: 'an error' },
  { what: 'an error whose message getter throws', thrown: unreadableMessage, text: 'RangeError' },
  {
    what: 'a revoked Proxy',
    thrown: () => {
      const { proxy, revoke } = Proxy.revocable({}, {});

      revoke();

      return proxy;
    },
    text: 'an error',
  },
];

/** A task that throws `value`. */
const throwsValue = (value: unknown) =>
  class {
    handle(): never {
      throw value;
    }
  };

class PruneCommand {
  static command = 'fixture:prune';
  static description = 'Prunes';
  static options = { hours: { type: 'string' } } as const;
  readonly #runs: Runs;
  constructor(runs: Runs) {
    this.#runs = runs;
  }

  handle({ options, output }: CommandInput) {
    this.#runs.entries.push({ task: `prune ${String(options.hours)}`, at: 0 });
    output.success(`Pruned 3 rows older than ${String(options.hours)}h`);

    return options.hours === 'fail' ? 2 : 0;
  }
}

/** Declares `--token`; a token that starts with `fail` makes it exit with 2, one that starts with `wait` waits for the gate. */
class TokenCommand {
  static command = 'fixture:token';
  static description = 'Takes a token';
  static options = { token: { type: 'string' } } as const;
  readonly #runs: Runs;
  readonly #gate: Gate;
  constructor(runs: Runs, gate: Gate) {
    this.#runs = runs;
    this.#gate = gate;
  }

  async handle({ options, output }: CommandInput) {
    this.#runs.entries.push({ task: `token ${String(options.token)}`, at: 0 });
    if (String(options.token).startsWith('wait')) {
      this.#gate.running++;
      await this.#gate.promise;
    }

    output.success('Used the token');

    return String(options.token).startsWith('fail') ? 2 : 0;
  }
}

/** Reads like a sensitive name: `auth:`. */
class AuthPruneCommand {
  static command = 'auth:prune-tokens';
  static description = 'Prunes tokens';

  handle() {
    return 0;
  }
}

const tokenModules = [defineModule({ name: 'tokens', commands: [TokenCommand, AuthPruneCommand] })];

class StatsJob {
  static readonly job = 'fixture.stats';
  static readonly schema = v.object({ scope: v.string() });
  handle(_payload: JobPayload<typeof StatsJob>) {}
}

/** Names its queue: a scheduled run lands there, though the schedule names none. */
class MailStatsJob {
  static readonly job = 'fixture.mail-stats';
  static readonly schema = v.object({ scope: v.string() });
  static readonly queue = 'mail';
  handle(_payload: JobPayload<typeof MailStatsJob>) {}
}

/** What a package brings: a job the app's schedule can queue, registered by the package's provider. */
class PkgJob {
  static readonly job = 'pkg.sync';
  static readonly schema = v.object({ scope: v.string() });
  handle(_payload: JobPayload<typeof PkgJob>) {}
}

/** Inherits the name of `PkgJob`: the app's schedule queues it, the provider registers its parent. */
class PkgChildJob extends PkgJob {}

/** Another class under the name of `PkgJob`. */
class PkgOtherJob {
  static readonly job = 'pkg.sync';
  static readonly schema = v.object({ scope: v.string() });
  handle(_payload: JobPayload<typeof PkgOtherJob>) {}
}

/** A provider that brings jobs — the one place the test names the key under which a provider lists them. */
function providerOfJobs(...jobs: JobClass[]): ServiceProviderClass {
  return class {
    static [providerJobs] = jobs;
  };
}

/** The check `schedule:work` starts, kept: a test awaits its promise, or lets it never settle. */
const check = vi.hoisted(() => ({ kept: [] as Promise<void>[], neverSettle: false }));

vi.mock('./job-names.ts', async (original) => {
  const real = await original<typeof import('./job-names.ts')>();

  return {
    ...real,
    warnJobNames: (...args: Parameters<typeof real.warnJobNames>) => {
      const promise = check.neverSettle ? new Promise<void>(() => {}) : real.warnJobNames(...args);

      check.kept.push(promise);

      return promise;
    },
  };
});

const START = Date.parse('2026-10-05T10:00:00Z');

interface Booted {
  readonly app: Application;
  readonly scheduler: Scheduler;
  readonly schedule: ScheduleTester;
  readonly clock: TestClock;
  readonly runs: Runs;
  readonly gate: Gate;
  readonly log: Recorder;
}

async function boot(
  schedule: ModuleDefinition['schedule'],
  options: {
    env?: Record<string, string>;
    providers?: ServiceProviderClass[];
    cache?: Cache;
    modules?: ModuleDefinition[];
    listeners?: ListenerBinding[];
    eventFake?: EventFake;
  } = {},
): Promise<Booted> {
  const clock = new TestClock();

  clock.freeze(START);
  const runs = new Runs();
  const gate = new Gate();
  const log = new Recorder();
  const app = await createApplication(
    {
      root: import.meta.dirname,
      discover: false,
      providers: [CliServiceProvider, CacheServiceProvider, ...(options.providers ?? []), SchedulerServiceProvider],
      modules: [defineModule({ name: 'fixture', schedule, commands: [PruneCommand] }), ...(options.modules ?? [])],
      listeners: options.listeners ?? [],
    },
    {
      env: { NODE_ENV: 'test', CACHE_DRIVER: 'memory', ...options.env },
      override: (c) => {
        c.instance(Clock, clock);
        c.instance(Logger, log);
        c.instance(Runs, runs);
        c.instance(Gate, gate);
        c.scoped(UnitOfWork);
        if (options.cache) c.instance(Cache, options.cache);
        // What createTestApp does for `app.events`.
        if (options.eventFake) c.instance(EventFake, options.eventFake);
      },
    },
  );
  const scheduler = app.container.make(Scheduler);

  return { app, scheduler, schedule: new ScheduleTester(scheduler, clock), clock, runs, gate, log };
}

/** Every scheduler event, in order — through the app's EventDispatcher, as a listener of the base class. */
async function withEvents(schedule: ModuleDefinition['schedule'], options: Parameters<typeof boot>[1] = {}) {
  const events: ScheduledTaskEvent[] = [];
  const booted = await boot(schedule, {
    ...options,
    listeners: [listen(ScheduledTaskEvent, (event) => void events.push(event))],
  });

  return { ...booted, events };
}

const names = (events: readonly ScheduledTaskEvent[]) => events.map((event) => `${event.constructor.name} ${event.task}`);

const at = (iso: string) => Date.parse(iso);

describe('the schedule', () => {
  it('knows what is due when — in the time zone of each task', async () => {
    const { schedule, app } = await boot(
      defineSchedule((s) => {
        s.call(CountRun).everyMinute().name('every-minute');
        s.call(CountRun).daily().at('03:10').timeZone('Europe/Berlin').name('berlin-night');
        s.command('fixture:prune', ['--hours=168']).weekly();
        s.call(CountRun).hourly().environments('production').name('production-only');
      }),
    );

    expect(schedule.tasks).toEqual(['every-minute', 'berlin-night', 'fixture:prune --hours=168', 'production-only']);
    expect(schedule.due('2026-10-05T01:10:00Z')).toEqual(['every-minute', 'berlin-night']); // 03:10 in Berlin (CEST)
    expect(schedule.due('2026-11-05T02:10:00Z')).toEqual(['every-minute', 'berlin-night']); // 03:10 in Berlin (CET)
    expect(schedule.due('2026-10-04T00:00:00Z')).toEqual(['every-minute', 'fixture:prune --hours=168']); // Sunday midnight UTC
    // Not in this environment (NODE_ENV=test: APP_ENV testing): never due.
    expect(schedule.due('2026-10-05T11:00:00Z')).toEqual(['every-minute']);
    await app.shutdown();
  });

  it('runs each task in a scope of its own, outside the transaction of whoever ticks', async () => {
    const { scheduler, runs, app, clock } = await boot(
      defineSchedule((s) => void s.call(CountRun).everyMinute().name('count')),
      {
        providers: [DatabaseServiceProvider],
        env: { DB_MANAGED: 'false', DB_DATABASE: ':memory:' },
      },
    );
    const connections = app.container.make(Connections);

    await connections.transaction(async () => {
      expect(inTransaction()).toBe(true);
      const ticked = (await scheduler.tick(clock.now())).runs;

      await Promise.all(ticked.map((run) => run.done));
      const again = (await scheduler.tick(clock.travel({ minutes: 1 }))).runs;

      await Promise.all(again.map((run) => run.done));
    });
    expect(runs.entries.map((entry) => entry.inTransaction)).toEqual([false, false]);
    const [first, second] = runs.entries;

    expect(first!.unit).not.toBe(second!.unit);
    await app.shutdown();
  });

  it('runs commands with their arguments, their output in the log with { task }; a failure ends only that run', async () => {
    const { schedule, runs, log, app } = await boot(
      defineSchedule((s) => {
        s.command('fixture:prune', ['--hours=168']).everyMinute();
        s.command(PruneCommand, ['--hours=fail']).everyMinute();
        s.call(FailingTask).everyMinute();
        s.call(CountRun).everyMinute().name('count');
      }),
    );
    const results = await schedule.run();

    expect(results.map((result) => [result.task, result.outcome])).toEqual([
      ['fixture:prune --hours=168', 'ran'],
      ['fixture:prune --hours=fail', 'failed'],
      ['FailingTask', 'failed'],
      ['count', 'ran'],
    ]);
    expect(runs.entries.map((entry) => entry.task).sort()).toEqual(['count', 'prune 168', 'prune fail']);
    expect(log.entries).toContainEqual({
      level: 'info',
      message: '✓ Pruned 3 rows older than 168h'.slice(2),
      context: { channel: 'schedule', task: 'fixture:prune --hours=168' },
    });
    expect(log.entries).toContainEqual(
      expect.objectContaining({
        level: 'error',
        message: 'Failed: FailingTask',
        context: expect.objectContaining({ exception: 'Error: the report service is down' }),
      }),
    );
    expect(String((results[1] as TaskResult).error)).toContain('exited with code 2');
    await app.shutdown();
  });

  it("asks when() and skip() each time, with the run's scope; schedule:test ignores them", async () => {
    let open = false;
    const { schedule, runs, app } = await boot(
      defineSchedule((s) => {
        s.call(CountRun)
          .everyMinute()
          .name('count')
          .when((scope) => scope.make(Runs) instanceof Runs && open)
          .skip(() => false);
      }),
    );

    expect((await schedule.run())[0]).toMatchObject({ outcome: 'skipped', skipped: 'filter' });
    open = true;
    expect((await schedule.run(START + MINUTE))[0]).toMatchObject({ outcome: 'ran' });
    open = false;
    expect(await schedule.runTask('count')).toMatchObject({ outcome: 'ran', reason: 'test' });
    expect(runs.count('count')).toBe(2);
    await app.shutdown();
  });
});

describe('missed runs (catchUp)', () => {
  const tasks = defineSchedule((s) => {
    s.call(CountRun).everyMinute().name('count');
    s.call(CountRun).hourlyAt(5).name('at-five');
    s.call(CountRun).hourlyAt(7).catchUp('skip').name('at-seven');
  });

  it('a scheduler that was down for ten minutes runs a missed task once when it is back — not once per missed minute', async () => {
    const { schedule, app } = await boot(tasks);
    const first = await schedule.run('2026-10-05T10:00:00Z');

    expect(first.map((result) => result.task)).toEqual(['count']);
    const back = await schedule.run('2026-10-05T10:10:00Z');

    expect(back.map((result) => [result.task, result.reason])).toEqual([
      ['count', 'due'],
      ['at-five', 'catch-up'],
    ]);
    // The catch-up stands for the last missed time (its onOneServer lock is that minute's).
    expect(back[1]!.dueAt).toBe(at('2026-10-05T10:05:00Z'));
    // And only once: the next tick has nothing to catch up.
    expect((await schedule.run('2026-10-05T10:11:00Z')).map((result) => result.task)).toEqual(['count']);
    await app.shutdown();
  });

  it('the loop of schedule:work, paused for ten minutes, ticks on with one catch-up', async () => {
    const { scheduler, clock, runs, app, log } = await boot(tasks);

    clock.freeze(at('2026-10-05T09:59:30Z'));
    const worker = new ScheduleWorker(scheduler, clock, log, app.container.make(Redactor));
    const stop = new AbortController();
    let sleeps = 0;
    const ticks: number[] = [];

    await worker.run({
      signal: stop.signal,
      // Time passes as the loop sleeps; on the third sleep the machine is suspended for ten minutes.
      sleep: async (ms) => {
        sleeps++;
        clock.travel({ milliseconds: ms + (sleeps === 3 ? 10 * MINUTE : 0) });
        await Promise.resolve();
      },
      onTick: (minute) => {
        ticks.push(minute);
        if (ticks.length === 5) stop.abort();
      },
    });
    expect(await worker.drain(1)).toBe(true);
    expect(ticks.map((minute) => new Date(minute).toISOString().slice(11, 16))).toEqual([
      '10:00',
      '10:01',
      '10:12',
      '10:13',
      '10:14',
    ]);
    expect(runs.count('count')).toBe(5); // 10:00, 10:01, 10:12, 10:13, 10:14 — not one per missed minute
    expect(log.entries.filter((entry) => entry.message === 'Running at-five — missed while the scheduler was down')).toHaveLength(
      1,
    );
    expect(log.entries.some((entry) => entry.message.startsWith('Running at-seven'))).toBe(false);
    await app.shutdown();
  });

  it('a timer that fires 1 ms early on the first pass does not tick the minute the loop started in', async () => {
    const { scheduler, clock, app, log } = await boot(tasks);

    clock.freeze(at('2026-10-05T09:59:30Z'));
    const worker = new ScheduleWorker(scheduler, clock, log, app.container.make(Redactor));
    const stop = new AbortController();
    let sleeps = 0;
    const ticks: number[] = [];

    await worker.run({
      signal: stop.signal,
      sleep: async (ms) => {
        sleeps++;
        clock.travel({ milliseconds: sleeps === 1 ? ms - 1 : ms });
        await Promise.resolve();
      },
      onTick: (minute) => {
        ticks.push(minute);
        if (ticks.length === 2) stop.abort();
      },
    });
    await worker.drain(1);
    expect(ticks.map((minute) => new Date(minute).toISOString().slice(11, 16))).toEqual(['10:00', '10:01']);
    await app.shutdown();
  });

  it('a tick that ends after the next minute began does not skip that minute', async () => {
    const { scheduler, clock, app, log } = await boot(tasks);

    clock.freeze(at('2026-10-05T09:59:30Z'));
    let first = true;
    const slow = {
      tick: async (minute: number) => {
        if (first) clock.travel({ seconds: 70 });
        first = false;

        return scheduler.tick(minute);
      },
    } as unknown as Scheduler;
    const worker = new ScheduleWorker(slow, clock, log, app.container.make(Redactor));
    const stop = new AbortController();
    const ticks: number[] = [];

    await worker.run({
      signal: stop.signal,
      sleep: async (ms) => {
        clock.travel({ milliseconds: ms });
        await Promise.resolve();
      },
      onTick: (minute) => {
        ticks.push(minute);
        if (ticks.length === 3) stop.abort();
      },
    });
    await worker.drain(1);
    expect(ticks.map((minute) => new Date(minute).toISOString().slice(11, 16))).toEqual(['10:00', '10:01', '10:02']);
    await app.shutdown();
  });

  it('the minute that begins between the start read and the first wait is ticked', async () => {
    const { scheduler, clock, app, log } = await boot(tasks);

    clock.freeze(at('2026-10-05T09:59:59.999Z'));
    // Every read of the loop's clock moves it on by 1 ms, so the boundary passes between the start read and the next.
    const stepping = {
      now: () => {
        const read = clock.now();

        clock.travel({ milliseconds: 1 });

        return read;
      },
    };
    const worker = new ScheduleWorker(scheduler, stepping, log, app.container.make(Redactor));
    const stop = new AbortController();
    const ticks: number[] = [];

    await worker.run({
      signal: stop.signal,
      sleep: async (ms) => {
        clock.travel({ milliseconds: ms });
        await Promise.resolve();
      },
      onTick: (minute) => {
        ticks.push(minute);
        stop.abort();
      },
    });
    await worker.drain(1);
    expect(ticks.map((minute) => new Date(minute).toISOString().slice(11, 16))).toEqual(['10:00']);
    await app.shutdown();
  });

  it('a clock that reads no number still makes the loop wait before every tick', async () => {
    const { app, log } = await boot(tasks);
    const stop = new AbortController();
    let ticks = 0;
    let sleeps = 0;
    // Stops itself after a few passes, so a loop that never waits ends the test with a count instead of hanging it.
    const counting = {
      tick: async () => {
        if (++ticks === 5) stop.abort();

        return { runs: [], held: [] };
      },
    } as unknown as Scheduler;
    const worker = new ScheduleWorker(counting, { now: () => Number.NaN }, log, app.container.make(Redactor));

    await worker.run({
      signal: stop.signal,
      sleep: async () => {
        sleeps++;
        await Promise.resolve();
      },
    });
    expect({ ticks, sleeps }).toEqual({ ticks: 5, sleeps: 5 });
    await app.shutdown();
  });

  it('a clock that steps back across a minute boundary between two reads does not spin the loop without waiting', async () => {
    const { app, log } = await boot(tasks);
    const stop = new AbortController();
    const ticks: number[] = [];
    // The start read, then the read that sees 10:01, then a read that falls back to 10:00, then forward again.
    const script = ['2026-10-05T10:00:30Z', '2026-10-05T10:01:00.001Z', '2026-10-05T10:00:59.999Z'].map((time) => at(time));
    let reads = 0;
    let sinceSleep = 0;
    let mostSinceSleep = 0;
    const stepping = {
      now: () => {
        const read = reads < script.length ? script[reads]! : script.at(-1)! + (reads - script.length + 1) * 1000;

        reads++;
        mostSinceSleep = Math.max(mostSinceSleep, ++sinceSleep);
        // A loop that spins without waiting ends the test with a count instead of hanging it.
        if (sinceSleep > 20) stop.abort();

        return read;
      },
    };
    const worker = new ScheduleWorker(
      { tick: async () => ({ runs: [], held: [] }) } as unknown as Scheduler,
      stepping,
      log,
      app.container.make(Redactor),
    );

    await worker.run({
      signal: stop.signal,
      sleep: async () => {
        sinceSleep = 0;
        await Promise.resolve();
      },
      onTick: (minute) => {
        ticks.push(minute);
        stop.abort();
      },
    });
    expect({ mostSinceSleep, ticks: ticks.map((minute) => new Date(minute).toISOString().slice(11, 16)) }).toEqual({
      mostSinceSleep: 2,
      ticks: ['10:01'],
    });
    await app.shutdown();
  });

  it('drain cancels its timer once the runs ended: no timer outlives the wait', async () => {
    const { scheduler, clock, gate, app, log } = await boot(
      defineSchedule((s) => void s.call(SlowTask).everyMinute().name('slow')),
    );

    clock.freeze(at('2026-10-05T09:59:30Z'));
    const worker = new ScheduleWorker(scheduler, clock, log, app.container.make(Redactor));
    const stop = new AbortController();

    await worker.run({
      signal: stop.signal,
      sleep: async (ms) => {
        clock.travel({ milliseconds: ms });
        await Promise.resolve();
      },
      onTick: () => stop.abort(),
    });
    expect(worker.running).toBe(1);
    const timers = () => process.getActiveResourcesInfo().filter((resource) => resource === 'Timeout').length;
    const before = timers();
    const drained = worker.drain(3600);

    expect(timers()).toBe(before + 1);
    gate.open();
    expect(await drained).toBe(true);
    expect(timers()).toBe(before);
    await app.shutdown();
  });

  it('nothing to catch up on the first tick ever', async () => {
    const { schedule, app } = await boot(tasks);

    expect((await schedule.run('2026-10-05T10:10:00Z')).map((result) => result.task)).toEqual(['count']);
    await app.shutdown();
  });
});

/** A cache whose writes of the keys in `failing` are refused — the cache of a scheduler that loses it for a moment. */
class FlakyCache extends StoreCache {
  readonly failing = new Set<string>();
  /** What a refused write rejects with: an error, a string, an object without a prototype. */
  reason: () => unknown = () => new Error('the cache refused the write');
  /** The keys whose write lands in the store and is then reported as failed. */
  readonly landing = new Set<string>();
  /** The keys whose read is refused. */
  readonly unreadable = new Set<string>();
  /** The keys that become unreadable when their write is refused: a cache that is down. */
  readonly breaking = new Set<string>();

  constructor() {
    const store = new MemoryStore();

    super({ store, locks: store });
  }

  override async put(key: string, value: unknown, ttl?: Parameters<StoreCache['put']>[2]): Promise<void> {
    if (this.landing.has(key)) await super.put(key, value, ttl);
    if (this.breaking.has(key)) this.unreadable.add(key);
    if (this.failing.has(key)) throw this.reason();
    await super.put(key, value, ttl);
  }

  override get<T>(key: string): Promise<T | undefined> {
    return this.unreadable.has(key) ? Promise.reject(new Error('the cache refused the read')) : super.get<T>(key);
  }
}

const SHARED_KEY = 'schedule:last-tick';
const hostKey = () => `schedule:last-tick:${hostname()}`;

describe('a last tick that cannot be written', () => {
  /** One tick of the loop (`continuing`) or of `schedule:run`; waits for the runs. A rejected tick fails the test. */
  async function tickAt(scheduler: Scheduler, iso: string, continuing = false) {
    const ticked = await scheduler.tick(at(iso), { continuing });

    await Promise.all(ticked.runs.map((run) => run.done));

    return ticked;
  }

  const modes = [
    ['the loop of schedule:work', true],
    ['schedule:run', false],
  ] as const;

  describe.each(modes)('%s', (_mode, continuing) => {
    it('a task without onOneServer runs exactly once when the write of one tick fails', async () => {
      const cache = new FlakyCache();
      const { scheduler, runs, app } = await boot(
        defineSchedule((s) => void s.call(CountRun).cron('1 * * * *').name('hourly')),
        { cache },
      );

      await tickAt(scheduler, '2026-10-05T10:00:00Z', continuing);
      cache.failing.add(hostKey());
      await tickAt(scheduler, '2026-10-05T10:01:00Z', continuing);
      cache.failing.clear();
      await tickAt(scheduler, '2026-10-05T10:02:00Z', continuing);
      await tickAt(scheduler, '2026-10-05T10:03:00Z', continuing);
      expect(runs.count('hourly')).toBe(1);
      await app.shutdown();
    });

    it('a catchUp(skip) task is not held back when the write fails: it runs once, on time', async () => {
      const cache = new FlakyCache();
      const { scheduler, runs, app, log } = await boot(
        defineSchedule((s) => void s.call(CountRun).hourlyAt(1).catchUp('skip').name('skipping')),
        { cache },
      );

      await tickAt(scheduler, '2026-10-05T10:00:00Z', continuing);
      cache.failing.add(hostKey());
      const { held } = await tickAt(scheduler, '2026-10-05T10:01:00Z', continuing);

      expect({ runs: runs.count('skipping'), held }).toEqual({ runs: 1, held: [] });
      expect(log.entries.filter((entry) => entry.level === 'error')).toEqual([
        {
          level: 'error',
          message: `The scheduler could not write ${hostKey()}.`,
          context: { channel: 'schedule', exception: 'Error: the cache refused the write' },
        },
      ]);
      cache.failing.clear();
      await tickAt(scheduler, '2026-10-05T10:02:00Z', continuing);
      await tickAt(scheduler, '2026-10-05T10:03:00Z', continuing);
      expect(runs.count('skipping')).toBe(1);
      await app.shutdown();
    });

    it('with nothing stored on the very first tick, a failed write does not hold the task back', async () => {
      const cache = new FlakyCache();
      const { scheduler, runs, app } = await boot(
        defineSchedule((s) => void s.call(CountRun).hourlyAt(0).name('hourly')),
        { cache },
      );

      cache.failing.add(SHARED_KEY).add(hostKey());
      const { held } = await tickAt(scheduler, '2026-10-05T10:00:00Z', continuing);

      expect({ runs: runs.count('hourly'), held }).toEqual({ runs: 1, held: [] });
      await app.shutdown();
    });

    it('a write that rejects with a string, or with an object that cannot be printed, is logged and the runs start', async () => {
      const cache = new FlakyCache();
      const { scheduler, runs, app, log } = await boot(
        defineSchedule((s) => void s.call(CountRun).everyMinute().name('every-minute').catchUp('skip')),
        { cache },
      );

      cache.failing.add(hostKey());
      cache.reason = () => 'plain string refusal';
      await tickAt(scheduler, '2026-10-05T10:00:00Z', continuing);
      cache.reason = () => Object.create(null) as unknown;
      await tickAt(scheduler, '2026-10-05T10:01:00Z', continuing);
      expect(runs.count('every-minute')).toBe(2);
      expect(log.entries.filter((entry) => entry.level === 'error').map((entry) => entry.context.exception)).toEqual([
        'plain string refusal',
        'an error that cannot be shown',
      ]);
      await app.shutdown();
    });
  });

  describe('the loop of schedule:work', () => {
    it('a write that fails for three hours does not stop an hourly task or run it more often: three runs', async () => {
      const cache = new FlakyCache();
      const { scheduler, runs, app } = await boot(
        defineSchedule((s) => {
          s.call(CountRun).cron('1 * * * *').name('local');
          s.call(CountRun).cron('1 * * * *').name('shared').onOneServer();
        }),
        { cache },
      );

      await tickAt(scheduler, '2026-10-05T10:00:00Z', true);
      cache.failing.add(SHARED_KEY).add(hostKey());
      for (let minute = 1; minute < 180; minute++) await tickAt(scheduler, new Date(START + minute * MINUTE).toISOString(), true);
      expect([runs.count('local'), runs.count('shared')]).toEqual([3, 3]);
      await app.shutdown();
    });

    it('a read that fails starts nothing; the next tick catches that minute up exactly once', async () => {
      const cache = new FlakyCache();
      const { scheduler, runs, app } = await boot(
        defineSchedule((s) => void s.call(CountRun).cron('1 * * * *').name('hourly')),
        { cache },
      );

      await tickAt(scheduler, '2026-10-05T10:00:00Z', true);
      cache.unreadable.add(hostKey());
      await expect(tickAt(scheduler, '2026-10-05T10:01:00Z', true)).rejects.toThrow('the cache refused the read');
      expect(runs.count('hourly')).toBe(0);
      cache.unreadable.clear();
      await tickAt(scheduler, '2026-10-05T10:02:00Z', true);
      await tickAt(scheduler, '2026-10-05T10:03:00Z', true);
      expect(runs.count('hourly')).toBe(1);
      await app.shutdown();
    });

    it('the loop starts the hourly run of every hour while the write fails, with a stored start value: never held back', async () => {
      const cache = new FlakyCache();
      const { scheduler, clock, runs, app, log } = await boot(
        defineSchedule((s) => void s.call(CountRun).hourlyAt(0).name('hourly')),
        { cache },
      );

      await cache.put(hostKey(), START - MINUTE);
      cache.failing.add(hostKey());
      clock.freeze(at('2026-10-05T09:59:30Z'));
      const worker = new ScheduleWorker(scheduler, clock, log, app.container.make(Redactor));
      const stop = new AbortController();
      let ticks = 0;

      await worker.run({
        signal: stop.signal,
        sleep: async (ms) => {
          clock.travel({ milliseconds: ms });
          await Promise.resolve();
        },
        // 10:00 to 13:00: four hours are due.
        onTick: () => {
          if (++ticks === 181) stop.abort();
        },
      });
      expect(await worker.drain(1)).toBe(true);
      expect(runs.count('hourly')).toBe(4);
      await app.shutdown();
    });

    it('cache.forget of both keys while the loop runs: the next tick catches up the missed run exactly once', async () => {
      const cache = new FlakyCache();
      const { scheduler, runs, app } = await boot(
        defineSchedule((s) => {
          s.call(CountRun).hourlyAt(5).name('local');
          s.call(CountRun).hourlyAt(5).name('shared').onOneServer();
        }),
        { cache },
      );

      await tickAt(scheduler, '2026-10-05T10:00:00Z', true);
      await cache.forget(SHARED_KEY);
      await cache.forget(hostKey());
      await tickAt(scheduler, '2026-10-05T10:10:00Z', true);
      await tickAt(scheduler, '2026-10-05T10:11:00Z', true);
      expect([runs.count('local'), runs.count('shared')]).toEqual([1, 1]);
      await app.shutdown();
    });

    it('another server moved the shared key past what this process ticked: nothing is caught up from the older minute', async () => {
      const cache = new FlakyCache();
      const { scheduler, runs, app } = await boot(
        defineSchedule((s) => void s.call(CountRun).hourlyAt(5).name('shared').onOneServer()),
        { cache },
      );

      await tickAt(scheduler, '2026-10-05T10:00:00Z', true);
      await cache.put(SHARED_KEY, at('2026-10-05T10:06:00Z'));
      await tickAt(scheduler, '2026-10-05T10:10:00Z', true);
      expect(runs.count('shared')).toBe(0);
      await app.shutdown();
    });

    it('a tick for an earlier minute does not lower what this process ticked', async () => {
      const cache = new FlakyCache();
      const { scheduler, runs, app } = await boot(
        defineSchedule((s) => void s.call(CountRun).hourlyAt(7).name('local')),
        { cache },
      );

      cache.failing.add(SHARED_KEY).add(hostKey());
      await tickAt(scheduler, '2026-10-05T10:10:00Z', true);
      await tickAt(scheduler, '2026-10-05T10:05:00Z', true);
      await tickAt(scheduler, '2026-10-05T10:20:00Z', true);
      expect(runs.count('local')).toBe(0);
      await app.shutdown();
    });

    it('counts the runs of a tick with a failed write as running, and drain waits for them', async () => {
      const cache = new FlakyCache();
      const { scheduler, clock, gate, app, log } = await boot(
        defineSchedule((s) => void s.call(SlowTask).everyMinute().name('slow')),
        { cache },
      );

      cache.failing.add(SHARED_KEY).add(hostKey());
      clock.freeze(at('2026-10-05T09:59:30Z'));
      const worker = new ScheduleWorker(scheduler, clock, log, app.container.make(Redactor));
      const stop = new AbortController();
      let sleeps = 0;
      const ticks: number[] = [];

      await worker.run({
        signal: stop.signal,
        sleep: async (ms) => {
          // Bounded, so a loop that never reports its tick ends the test instead of hanging it.
          if (++sleeps > 3) stop.abort();
          clock.travel({ milliseconds: ms });
          await Promise.resolve();
        },
        onTick: (minute) => {
          ticks.push(minute);
          stop.abort();
        },
      });
      expect({ ticks: ticks.length, running: worker.running }).toEqual({ ticks: 1, running: 1 });
      let ended = false;
      const drained = worker.drain(3600).then((result) => ((ended = true), result));

      await vi.waitFor(() => expect(gate.running).toBe(1));
      expect(ended).toBe(false);
      gate.open();
      expect(await drained).toBe(true);
      await app.shutdown();
    });
  });

  describe('schedule:run', () => {
    const hourly = defineSchedule((s) => {
      s.call(CountRun).cron('1 * * * *').name('shared').onOneServer();
      s.call(CountRun).cron('1 * * * *').name('local');
    });

    it.each([
      ['the shared key', SHARED_KEY, 'shared', 'local'],
      ['the host key', hostKey(), 'local', 'shared'],
    ])(
      'only the write of %s fails: its tasks are held back until a write works, the others start at once',
      async (_name, key, held, started) => {
        const cache = new FlakyCache();
        const { scheduler, runs, app } = await boot(hourly, { cache });

        await tickAt(scheduler, '2026-10-05T10:00:00Z');
        cache.failing.add(key);
        const ticked = await tickAt(scheduler, '2026-10-05T10:01:00Z');

        expect([runs.count(held), runs.count(started)]).toEqual([0, 1]);
        expect(ticked.held).toEqual([{ task: held, dueAt: at('2026-10-05T10:01:00Z') }]);
        cache.failing.clear();
        await tickAt(scheduler, '2026-10-05T10:02:00Z');
        await tickAt(scheduler, '2026-10-05T10:03:00Z');
        expect([runs.count(held), runs.count(started)]).toEqual([1, 1]);
        await app.shutdown();
      },
    );

    it('a held run that is caught up later is a catch-up run of the minute it was held in', async () => {
      const cache = new FlakyCache();
      const { scheduler, app } = await boot(hourly, { cache });

      await tickAt(scheduler, '2026-10-05T10:00:00Z');
      cache.failing.add(hostKey());
      await tickAt(scheduler, '2026-10-05T10:01:00Z');
      cache.failing.clear();
      const later = await scheduler.tick(at('2026-10-05T10:02:00Z'));
      const results = await Promise.all(later.runs.map((run) => run.done));

      expect(results.map((result) => [result.task, result.reason, result.dueAt])).toEqual([
        ['local', 'catch-up', at('2026-10-05T10:01:00Z')],
      ]);
      await app.shutdown();
    });

    it('both writes fail with stored values: every task is held back, the log names both keys and the tasks under each', async () => {
      const cache = new FlakyCache();
      const { scheduler, runs, app, log } = await boot(
        defineSchedule((s) => {
          s.call(CountRun).cron('1 * * * *').name('shared-one').onOneServer();
          s.call(CountRun).cron('1 * * * *').name('shared-two').onOneServer();
          s.call(CountRun).cron('1 * * * *').name('local');
        }),
        { cache },
      );

      await tickAt(scheduler, '2026-10-05T10:00:00Z');
      cache.failing.add(SHARED_KEY).add(hostKey());
      const ticked = await tickAt(scheduler, '2026-10-05T10:01:00Z');

      expect(ticked.held.map((entry) => entry.task)).toEqual(['shared-one', 'shared-two', 'local']);
      expect(runs.entries).toHaveLength(0);
      expect(log.entries.filter((entry) => entry.level === 'error').map((entry) => entry.message)).toEqual([
        `The scheduler could not write ${SHARED_KEY}. Held until a write of ${SHARED_KEY} succeeds: shared-one, shared-two.`,
        `The scheduler could not write ${hostKey()}. Held until a write of ${hostKey()} succeeds: local.`,
      ]);
      await app.shutdown();
    });

    it('a write that lands before the cache reports it failed does not lose the run: the key is read again', async () => {
      const cache = new FlakyCache();
      const { scheduler, runs, app } = await boot(
        defineSchedule((s) => void s.call(CountRun).cron('1 * * * *').name('hourly')),
        { cache },
      );

      await tickAt(scheduler, '2026-10-05T10:00:00Z');
      cache.landing.add(hostKey());
      cache.failing.add(hostKey());
      const ticked = await tickAt(scheduler, '2026-10-05T10:01:00Z');

      expect({ runs: runs.count('hourly'), held: ticked.held }).toEqual({ runs: 1, held: [] });
      cache.failing.clear();
      await tickAt(scheduler, '2026-10-05T10:02:00Z');
      expect(runs.count('hourly')).toBe(1);
      await app.shutdown();
    });

    it('a read that fails after the write failed keeps the task held back; a later write lets it run exactly once', async () => {
      const cache = new FlakyCache();
      const { scheduler, runs, app } = await boot(
        defineSchedule((s) => void s.call(CountRun).cron('1 * * * *').name('hourly')),
        { cache },
      );

      await tickAt(scheduler, '2026-10-05T10:00:00Z');
      cache.failing.add(hostKey());
      cache.breaking.add(hostKey());
      const ticked = await tickAt(scheduler, '2026-10-05T10:01:00Z');

      expect({ held: ticked.held.map((entry) => entry.task), runs: runs.count('hourly') }).toEqual({ held: ['hourly'], runs: 0 });
      cache.failing.clear();
      cache.breaking.clear();
      cache.unreadable.clear();
      await tickAt(scheduler, '2026-10-05T10:02:00Z');
      await tickAt(scheduler, '2026-10-05T10:03:00Z');
      expect(runs.count('hourly')).toBe(1);
      await app.shutdown();
    });

    it('a held catch-up run is held with the minute it missed and runs later as a catch-up', async () => {
      const cache = new FlakyCache();
      const { scheduler, app } = await boot(
        defineSchedule((s) => void s.call(CountRun).cron('1 * * * *').name('hourly')),
        { cache },
      );

      await tickAt(scheduler, '2026-10-05T10:00:00Z');
      cache.failing.add(hostKey());
      const ticked = await tickAt(scheduler, '2026-10-05T10:05:00Z');

      expect(ticked.held).toEqual([{ task: 'hourly', dueAt: at('2026-10-05T10:01:00Z') }]);
      cache.failing.clear();
      const later = await tickAt(scheduler, '2026-10-05T10:06:00Z');

      expect(later.runs.map((run) => [run.reason, run.dueAt])).toEqual([['catch-up', at('2026-10-05T10:01:00Z')]]);
      await app.shutdown();
    });

    it('a write that fails over several ticks holds the task every time; it runs exactly once when a write works', async () => {
      const cache = new FlakyCache();
      const { scheduler, runs, app } = await boot(
        defineSchedule((s) => void s.call(CountRun).cron('1 * * * *').name('hourly')),
        { cache },
      );

      await tickAt(scheduler, '2026-10-05T10:00:00Z');
      cache.failing.add(hostKey());
      for (const iso of ['10:01', '10:02', '10:03']) {
        const ticked = await tickAt(scheduler, `2026-10-05T${iso}:00Z`);

        expect(ticked.held.map((entry) => entry.task)).toEqual(['hourly']);
      }

      expect(runs.count('hourly')).toBe(0);
      cache.failing.clear();
      await tickAt(scheduler, '2026-10-05T10:04:00Z');
      await tickAt(scheduler, '2026-10-05T10:05:00Z');
      expect(runs.count('hourly')).toBe(1);
      await app.shutdown();
    });

    it('a task with a secret in its name is logged masked while it is held back', async () => {
      const cache = new FlakyCache();
      const { scheduler, app, log } = await boot(
        defineSchedule((s) => void s.call(CountRun).cron('1 * * * *').name('sync marmeon_session=s3ss10nvalue')),
        { cache },
      );

      app.container.make(Redactor).addKeys('marmeon_session');
      await tickAt(scheduler, '2026-10-05T10:00:00Z');
      cache.failing.add(hostKey());
      cache.reason = () => new Error('the cache refused Cookie: a=1; marmeon_session=s3ss10nvalue');
      await tickAt(scheduler, '2026-10-05T10:01:00Z');
      const logged = JSON.stringify(log.entries);

      expect(logged, `the session id reached the log: ${logged}`).not.toContain('s3ss10nvalue');
      expect(log.entries.filter((entry) => entry.level === 'error')).toEqual([
        {
          level: 'error',
          message: `The scheduler could not write ${hostKey()}. Held until a write of ${hostKey()} succeeds: sync marmeon_session=[redacted].`,
          context: { channel: 'schedule', exception: 'Error: the cache refused Cookie: [redacted]; marmeon_session=[redacted]' },
        },
      ]);
      await app.shutdown();
    });

    it('a rejection that cannot be printed does not reject the tick after a run started', async () => {
      const cache = new FlakyCache();
      const { scheduler, runs, app } = await boot(
        defineSchedule((s) => {
          s.call(CountRun).cron('1 * * * *').name('held');
          s.call(CountRun).cron('1 * * * *').name('shared').onOneServer().catchUp('skip');
        }),
        { cache },
      );

      await tickAt(scheduler, '2026-10-05T10:00:00Z');
      cache.failing.add(hostKey()).add(SHARED_KEY);
      cache.reason = () => Object.create(null) as unknown;
      const ticked = await scheduler.tick(at('2026-10-05T10:01:00Z'));

      await Promise.all(ticked.runs.map((run) => run.done));
      expect({ shared: runs.count('shared'), held: ticked.held.map((entry) => entry.task) }).toEqual({
        shared: 1,
        held: ['held'],
      });
      await app.shutdown();
    });

    it('a write that throws before it returns does not reject the tick', async () => {
      const cache = new FlakyCache();
      const { scheduler, runs, app } = await boot(
        defineSchedule((s) => void s.call(CountRun).cron('1 * * * *').name('hourly').catchUp('skip')),
        { cache },
      );

      await tickAt(scheduler, '2026-10-05T10:00:00Z');
      cache.put = () => {
        throw new Error('thrown at once');
      };

      await expect(scheduler.tick(at('2026-10-05T10:01:00Z'))).resolves.toBeDefined();
      expect(runs.count('hourly')).toBe(1);
      await app.shutdown();
    });
  });
});

describe('withoutOverlapping', () => {
  it('a task that runs three minutes, due every minute, never runs twice at once — the ticks go on meanwhile', async () => {
    const { scheduler, clock, gate, runs, app } = await boot(
      defineSchedule((s) => void s.call(SlowTask).everyMinute().withoutOverlapping()),
    );
    const started = (await scheduler.tick(clock.now())).runs;
    const results: TaskResult[] = [];

    for (let minute = 1; minute <= 3; minute++) {
      for (const run of (await scheduler.tick(clock.travel({ minutes: 1 }))).runs) results.push(await run.done);
    }

    expect(results.map((result) => result.skipped)).toEqual(['overlapping', 'overlapping', 'overlapping']);
    gate.open();
    expect((await started[0]!.done).outcome).toBe('ran');
    for (const run of (await scheduler.tick(clock.travel({ minutes: 1 }))).runs) expect((await run.done).outcome).toBe('ran');
    expect(gate.most).toBe(1);
    expect(runs.count('slow')).toBe(2);
    await app.shutdown();
  });

  it('holds the lock for the span given as a Duration, 24 hours by default', async () => {
    const store = new MemoryStore();
    const cache = new StoreCache({ store, locks: store });
    const lock = vi.spyOn(cache, 'lock');
    const { scheduler, clock, gate, app } = await boot(
      defineSchedule((s) => {
        s.call(SlowTask)
          .everyMinute()
          .name('half-hour')
          .withoutOverlapping({ expiresAfter: { minutes: 30 } });
        s.call(CountRun).everyMinute().name('default').withoutOverlapping();
      }),
      { cache },
    );

    expect(scheduler.tasks.map((task) => task.definition.overlapSeconds)).toEqual([1800, 86_400]);
    const runs = (await scheduler.tick(clock.now())).runs;

    gate.open();
    await Promise.all(runs.map((run) => run.done));
    expect(lock.mock.calls.filter(([name]) => name.startsWith('schedule:overlap:')).map(([name, ttl]) => [name, ttl])).toEqual([
      ['schedule:overlap:half-hour', 1800],
      ['schedule:overlap:default', 86_400],
    ]);
    await app.shutdown();
  });

  it('refuses a bare number, an unknown option and a span of zero, saying what to write', () => {
    const define = (overlapping: (task: { withoutOverlapping(...args: never[]): unknown }) => unknown) =>
      collectTasks(
        defineSchedule((s) => void overlapping(s.call(CountRun).hourly() as never)),
        'fixture',
      );

    expect(() => define((task) => task.withoutOverlapping(30 as never))).toThrow(
      new TypeError('withoutOverlapping(30) takes an options object — withoutOverlapping({ expiresAfter: { minutes: 30 } }).'),
    );
    expect(() => define((task) => task.withoutOverlapping({ expiresAfterMinutes: 30 } as never))).toThrow(
      'the only option is expiresAfter',
    );
    expect(() => define((task) => task.withoutOverlapping({ expiresAfter: 0 } as never))).toThrow(
      'the lock needs a span above zero',
    );
    expect(() => define((task) => task.withoutOverlapping({ expiresAfter: '30' } as never))).toThrow(
      /^withoutOverlapping\(\{ expiresAfter \}\): /,
    );
    expect(() => define((task) => task.withoutOverlapping({ expiresAfter: { weeks: 1 } } as never))).toThrow(TypeError);
  });

  it('takes one line of text as a description', () => {
    const describe = (text: unknown) =>
      collectTasks(
        defineSchedule(
          (s) =>
            void s
              .call(CountRun)
              .hourly()
              .description(text as string),
        ),
        'fixture',
      );

    expect(describe('Rebuilds the report')[0]!.description).toBe('Rebuilds the report');
    for (const text of [42, 'two\nlines', 'bell\u0007'])
      expect(() => describe(text)).toThrow('description() takes one line of text.');
  });

  it('frees the lock of runs a stopping scheduler leaves behind', async () => {
    const { scheduler, clock, gate, app } = await boot(
      defineSchedule((s) => void s.call(SlowTask).everyMinute().withoutOverlapping()),
    );

    await scheduler.tick(clock.now());
    // `tick` resolves when the run has started, not when it holds its overlap lock: let it take the lock before releaseHeld().
    await vi.waitFor(() => expect(gate.running).toBe(1));
    await scheduler.releaseHeld();
    const [next] = (await scheduler.tick(clock.travel({ minutes: 1 }))).runs;

    gate.open();
    expect((await next!.done).outcome).toBe('ran');
    await app.shutdown();
  });

  /** The locks of `shared`, with the names asked for recorded and `lock`/`unlock` replaceable by a test that wants the store to hang or fail. */
  function locksOf(
    shared: MemoryStore,
    hooks: {
      lock?: (name: string, take: () => Promise<boolean>) => Promise<boolean>;
      unlock?: (name: string, free: () => Promise<boolean>) => Promise<boolean>;
    } = {},
  ) {
    const asked: string[] = [];
    const store: LockStore = {
      lock: (name, owner, expires) => {
        asked.push(name);
        const take = () => shared.lock(name, owner, expires);

        return hooks.lock ? hooks.lock(name, take) : take();
      },
      unlock: (name, owner) => {
        const free = () => shared.unlock(name, owner);

        return hooks.unlock ? hooks.unlock(name, free) : free();
      },
      forceUnlock: (name) => shared.forceUnlock(name),
      lockOwner: (name) => shared.lockOwner(name),
    };

    return { store, asked };
  }

  it('a run still in its when() filter when the scheduler stops never asks the store for its overlap lock', async () => {
    const shared = new MemoryStore();
    const { store, asked } = locksOf(shared);
    const filter = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const events: ScheduledTaskEvent[] = [];
    const tasks = defineSchedule(
      (s) =>
        void s
          .call(CountRun)
          .everyMinute()
          .name('count')
          .withoutOverlapping()
          .when(async () => {
            entered.resolve();
            await filter.promise;

            return true;
          }),
    );
    const one = await boot(tasks, {
      cache: new StoreCache({ store: shared, locks: store }),
      listeners: [listen(ScheduledTaskEvent, (event) => void events.push(event))],
    });
    const [run] = (await one.scheduler.tick(one.clock.now())).runs;

    await entered.promise;
    await one.scheduler.releaseHeld();
    filter.resolve();
    const result = await run!.done;

    expect(result).toMatchObject({ outcome: 'skipped', skipped: 'overlapping' });
    expect(one.runs.count('count')).toBe(0);
    expect(asked.filter((name) => name.includes('schedule:overlap:count'))).toEqual([]);
    expect(await shared.lockOwner('schedule:overlap:count')).toBeUndefined();
    expect(events.filter((event) => event instanceof ScheduledTaskSkipped)).toMatchObject([
      { task: 'count', skipped: 'overlapping' },
    ]);
    await one.app.shutdown();
  });

  it('releaseHeld waits for an overlap lock being taken and frees it: the run skips, no lock outlives the stop', async () => {
    const shared = new MemoryStore();
    const answer = Promise.withResolvers<void>();
    const asked = Promise.withResolvers<void>();
    // The store takes the lock at once but answers late: the run stands in `get()` when the scheduler stops.
    const { store } = locksOf(shared, {
      lock: async (_name, take) => {
        const taken = await take();

        asked.resolve();
        await answer.promise;

        return taken;
      },
    });
    const one = await boot(
      defineSchedule((s) => void s.call(CountRun).everyMinute().name('count').withoutOverlapping()),
      { cache: new StoreCache({ store: shared, locks: store }) },
    );
    const [run] = (await one.scheduler.tick(one.clock.now())).runs;

    await asked.promise;
    expect(await shared.lockOwner('schedule:overlap:count')).toBeDefined();
    let released = false;
    const releasing = one.scheduler.releaseHeld().then(() => (released = true));

    // Settle everything that can settle without the store's answer.
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(released).toBe(false);
    answer.resolve();
    await releasing;

    expect(await shared.lockOwner('schedule:overlap:count')).toBeUndefined();
    expect(await run!.done).toMatchObject({ outcome: 'skipped', skipped: 'overlapping' });
    expect(one.runs.count('count')).toBe(0);
    await one.app.shutdown();
  });

  /** Task `a` holds its overlap lock (its action waits for the gate); the store hangs on the lock of task `b` until `answer`. */
  async function holdingAndHanging(
    onAnswer: () => Promise<boolean>,
    unlock?: (name: string, free: () => Promise<boolean>) => Promise<boolean>,
  ) {
    const shared = new MemoryStore();
    const answer = Promise.withResolvers<void>();
    const asked = Promise.withResolvers<void>();
    const { store } = locksOf(shared, {
      lock: async (name, take) => {
        if (!name.includes('schedule:overlap:b')) return take();
        const taken = await take();

        asked.resolve();
        await answer.promise;

        return taken && (await onAnswer());
      },
      ...(unlock ? { unlock } : {}),
    });
    const one = await boot(
      defineSchedule((s) => {
        s.call(SlowTask).everyMinute().name('a').withoutOverlapping();
        s.call(CountRun).everyMinute().name('b').withoutOverlapping();
      }),
      { cache: new StoreCache({ store: shared, locks: store }) },
    );
    const { runs } = await one.scheduler.tick(one.clock.now());

    await vi.waitFor(() => expect(one.gate.running).toBe(1));
    await asked.promise;

    return { one, shared, answer, runs };
  }

  it('releaseHeld frees the locks of runs that hold theirs while another lock request still hangs', async () => {
    const { one, shared, answer, runs } = await holdingAndHanging(async () => true);
    let released = false;
    const releasing = one.scheduler.releaseHeld().then(() => (released = true));

    await vi.waitFor(async () => expect(await shared.lockOwner('schedule:overlap:a')).toBeUndefined());
    expect(released).toBe(false);
    answer.resolve();
    await releasing;

    one.gate.open();
    expect((await Promise.all(runs.map((run) => run.done))).map((result) => result.outcome).sort()).toEqual(['ran', 'skipped']);
    expect(await shared.lockOwner('schedule:overlap:b')).toBeUndefined();
    await one.app.shutdown();
  });

  it('releaseHeld resolves and frees what is held when a lock request that it waits for fails; the run fails and its lock is freed', async () => {
    const { one, shared, answer, runs } = await holdingAndHanging(() => Promise.reject(new Error('connection lost')));
    const releasing = one.scheduler.releaseHeld();

    answer.resolve();
    await releasing;

    expect(await shared.lockOwner('schedule:overlap:a')).toBeUndefined();
    expect(await shared.lockOwner('schedule:overlap:b')).toBeUndefined();
    one.gate.open();
    expect((await Promise.all(runs.map((run) => run.done))).map((result) => result.outcome).sort()).toEqual(['failed', 'ran']);
    await one.app.shutdown();
  });

  it('a lock the store set before it failed is freed, and the run fails without a retry', async () => {
    const shared = new MemoryStore();
    const { store, asked } = locksOf(shared, {
      lock: async (_name, take) => {
        await take();

        throw new Error('connection lost');
      },
    });
    const one = await boot(
      defineSchedule((s) => void s.call(CountRun).everyMinute().name('count').withoutOverlapping()),
      { cache: new StoreCache({ store: shared, locks: store }) },
    );
    const [run] = (await one.scheduler.tick(one.clock.now())).runs;

    expect(await run!.done).toMatchObject({ outcome: 'failed' });
    expect(asked.filter((name) => name.includes('schedule:overlap:count'))).toHaveLength(1);
    expect(one.runs.count('count')).toBe(0);
    expect(await shared.lockOwner('schedule:overlap:count')).toBeUndefined();
    await one.app.shutdown();
  });

  it('a lock that cannot be given back while the scheduler stops is logged, and the run still skips', async () => {
    const shared = new MemoryStore();
    const answer = Promise.withResolvers<void>();
    const asked = Promise.withResolvers<void>();
    const { store } = locksOf(shared, {
      lock: async (_name, take) => {
        const taken = await take();

        asked.resolve();
        await answer.promise;

        return taken;
      },
      unlock: () => Promise.reject(new Error('connection lost')),
    });
    const one = await boot(
      defineSchedule((s) => void s.call(CountRun).everyMinute().name('count').withoutOverlapping()),
      { cache: new StoreCache({ store: shared, locks: store }) },
    );
    const [run] = (await one.scheduler.tick(one.clock.now())).runs;

    await asked.promise;
    const releasing = one.scheduler.releaseHeld();

    answer.resolve();
    await releasing;

    expect(await run!.done).toMatchObject({ outcome: 'skipped', skipped: 'overlapping' });
    expect(one.log.entries).toContainEqual(
      expect.objectContaining({
        level: 'warn',
        message: 'The lock schedule:overlap:count could not be freed: it may stay until it expires',
      }),
    );
    await one.app.shutdown();
  });

  const unfreed = { level: 'warn', message: 'The lock schedule:overlap:%s could not be freed: it may stay until it expires' };

  it('a run whose overlap lock cannot be freed afterwards still ends as ran: no Failed, no error report, a warning', async () => {
    reported.length = 0;
    const shared = new MemoryStore();
    const { store } = locksOf(shared, { unlock: () => Promise.reject(new Error('connection lost')) });
    const { scheduler, clock, events, app, log, runs } = await withEvents(
      defineSchedule((s) => void s.call(CountRun).everyMinute().name('count').withoutOverlapping()),
      { cache: new StoreCache({ store: shared, locks: store }), providers: [ReportingProvider] },
    );
    const [run] = (await scheduler.tick(clock.now())).runs;

    expect(await run!.done).toMatchObject({ outcome: 'ran' });
    await app.container.make(ErrorReports).flush();
    expect(runs.count('count')).toBe(1);
    expect(names(events)).toEqual(['ScheduledTaskStarting count', 'ScheduledTaskFinished count']);
    expect(reported).toEqual([]);
    expect(log.entries).toContainEqual(expect.objectContaining({ ...unfreed, message: unfreed.message.replace('%s', 'count') }));
    await app.shutdown();
  });

  it('a failing task whose overlap lock cannot be freed afterwards: one Failed with its own error, and a warning', async () => {
    reported.length = 0;
    const shared = new MemoryStore();
    const { store } = locksOf(shared, { unlock: () => Promise.reject(new Error('connection lost')) });
    const { scheduler, clock, events, app, log } = await withEvents(
      defineSchedule((s) => void s.call(FailingTask).everyMinute().name('failing').withoutOverlapping()),
      { cache: new StoreCache({ store: shared, locks: store }), providers: [ReportingProvider] },
    );
    const [run] = (await scheduler.tick(clock.now())).runs;
    const done = await run!.done;

    expect(done).toMatchObject({ outcome: 'failed' });
    expect((done.error as Error).message).toBe('the report service is down');
    await app.container.make(ErrorReports).flush();
    expect(names(events)).toEqual(['ScheduledTaskStarting failing', 'ScheduledTaskFailed failing']);
    expect(((events[1] as ScheduledTaskFailed).error as Error).message).toBe('the report service is down');
    expect(reported).toMatchObject([{ error: { message: 'the report service is down' }, context: { task: 'failing' } }]);
    expect(log.entries).toContainEqual(
      expect.objectContaining({ ...unfreed, message: unfreed.message.replace('%s', 'failing') }),
    );
    await app.shutdown();
  });

  const unfreedInTime = (entries: readonly { level: string; message: string }[]) =>
    entries.filter((entry) => entry.level === 'warn' && entry.message.includes('could not be freed within'));

  it('keeps the result of a run whose overlap lock does not free, and warns once', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      reported.length = 0;
      const shared = new MemoryStore();
      const { store } = locksOf(shared, { unlock: () => new Promise<boolean>(() => {}) });
      const { scheduler, clock, events, app, log, runs } = await withEvents(
        defineSchedule((s) => void s.call(CountRun).everyMinute().name('count').withoutOverlapping()),
        { cache: new StoreCache({ store: shared, locks: store }), providers: [ReportingProvider] },
      );
      const [run] = (await scheduler.tick(clock.now())).runs;
      let ended = false;
      const done = run!.done.then((result) => ((ended = true), result));

      await vi.advanceTimersByTimeAsync(1999);
      expect(ended, 'the run ended before the 2 seconds for the release were over').toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(await done).toMatchObject({ outcome: 'ran' });
      await app.container.make(ErrorReports).flush();
      expect(runs.count('count')).toBe(1);
      expect(names(events)).toEqual(['ScheduledTaskStarting count', 'ScheduledTaskFinished count']);
      expect(reported).toEqual([]);
      expect(unfreedInTime(log.entries)).toEqual([
        expect.objectContaining({
          message: 'The lock schedule:overlap:count could not be freed within 2000 ms: it may stay until it expires',
        }),
      ]);
      expect(log.entries.filter((entry) => entry.message === unfreed.message.replace('%s', 'count'))).toEqual([]);
      expect(vi.getTimerCount()).toBe(0);

      // The lock stays, so the next run skips: the bound does not open the lock.
      expect(await shared.lockOwner('schedule:overlap:count')).toBeDefined();
      clock.travel({ milliseconds: MINUTE });
      const [next] = (await scheduler.tick(clock.now())).runs;

      expect(await next!.done).toMatchObject({ outcome: 'skipped', skipped: 'overlapping' });
      expect(runs.count('count')).toBe(1);
      await app.shutdown();
    } finally {
      vi.useRealTimers();
    }
  });

  it('warns once for a release() that rejects after the bound (regression guard: no unhandled rejection)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const unhandled: unknown[] = [];
    // A plain function, not vi.fn: a spy that gets a rejecting promise would handle it.
    const sink = (reason: unknown): void => void unhandled.push(reason);

    process.on('unhandledRejection', sink);
    try {
      const shared = new MemoryStore();
      const late = Promise.withResolvers<boolean>();
      const { store } = locksOf(shared, { unlock: () => late.promise });
      const { scheduler, clock, app, log } = await withEvents(
        defineSchedule((s) => void s.call(CountRun).everyMinute().name('count').withoutOverlapping()),
        { cache: new StoreCache({ store: shared, locks: store }) },
      );
      const [run] = (await scheduler.tick(clock.now())).runs;

      await vi.advanceTimersByTimeAsync(2000);
      expect(await run!.done).toMatchObject({ outcome: 'ran' });
      late.reject(new Error('connection lost'));
      await vi.advanceTimersByTimeAsync(0);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(unhandled).toEqual([]);
      expect(
        log.entries.filter((entry) => entry.level === 'warn' && entry.message.includes('schedule:overlap:count')),
      ).toHaveLength(1);
      expect(unfreedInTime(log.entries)).toHaveLength(1);
      await app.shutdown();
    } finally {
      process.off('unhandledRejection', sink);
      vi.useRealTimers();
    }
  });

  it('a run whose overlap lock frees in time logs no warning and leaves no timer behind', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const shared = new MemoryStore();
      const { scheduler, clock, app, log } = await withEvents(
        defineSchedule((s) => void s.call(CountRun).everyMinute().name('count').withoutOverlapping()),
        { cache: new StoreCache({ store: shared, locks: shared }) },
      );
      const [run] = (await scheduler.tick(clock.now())).runs;

      expect(await run!.done).toMatchObject({ outcome: 'ran' });
      expect(log.entries.filter((entry) => entry.level === 'warn')).toEqual([]);
      expect(vi.getTimerCount(), 'the timer of the release bound outlives the release').toBe(0);
      expect(await shared.lockOwner('schedule:overlap:count')).toBeUndefined();
      await app.shutdown();
    } finally {
      vi.useRealTimers();
    }
  });

  /** One task with an overlap lock whose `unlock` is `unlock`; the run is awaited while the fake timers pass the 2 seconds. */
  async function runWithHangingUnlock(
    task: typeof CountRun | typeof FailingTask,
    name: string,
    unlock: (name: string, free: () => Promise<boolean>) => Promise<boolean>,
    options: Parameters<typeof withEvents>[1] = {},
  ) {
    const shared = new MemoryStore();
    const { store } = locksOf(shared, { unlock });
    const booted = await withEvents(
      defineSchedule((s) => void s.call(task).everyMinute().name(name).withoutOverlapping()),
      {
        cache: new StoreCache({ store: shared, locks: store }),
        ...options,
      },
    );
    const [run] = (await booted.scheduler.tick(booted.clock.now())).runs;
    const done = run!.done;

    await vi.advanceTimersByTimeAsync(2000);

    return { ...booted, done: await done };
  }

  it('a release() that throws at once still ends the run as ran, with a warning', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const { done, log, app } = await runWithHangingUnlock(CountRun, 'count', () => {
        throw new Error('connection lost');
      });

      expect(done).toMatchObject({ outcome: 'ran' });
      expect(log.entries).toContainEqual(
        expect.objectContaining({ ...unfreed, message: unfreed.message.replace('%s', 'count') }),
      );
      await app.shutdown();
    } finally {
      vi.useRealTimers();
    }
  });

  it('a logger that throws while warning of the bound does not keep the run from ending', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const warn = Recorder.prototype.warn;

    try {
      Recorder.prototype.warn = () => {
        throw new Error('the log is gone');
      };

      const { done, app } = await runWithHangingUnlock(CountRun, 'count', () => new Promise<boolean>(() => {}));

      expect(done).toMatchObject({ outcome: 'ran' });

      Recorder.prototype.warn = warn;
      await app.shutdown();
    } finally {
      Recorder.prototype.warn = warn;
      vi.useRealTimers();
    }
  });

  it('a logger that throws while warning of a failed release does not keep the run from ending', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const warn = Recorder.prototype.warn;

    try {
      Recorder.prototype.warn = () => {
        throw new Error('the log is gone');
      };

      const { done, app } = await runWithHangingUnlock(CountRun, 'count', () => Promise.reject(new Error('x')));

      expect(done).toMatchObject({ outcome: 'ran' });
      Recorder.prototype.warn = warn;
      await app.shutdown();
    } finally {
      Recorder.prototype.warn = warn;
      vi.useRealTimers();
    }
  });

  it('a task name with a secret is masked in the warning of the bound', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const shared = new MemoryStore();
      const { store } = locksOf(shared, { unlock: () => new Promise<boolean>(() => {}) });
      const { scheduler, clock, app, log } = await withEvents(
        defineSchedule((s) => void s.call(CountRun).everyMinute().name('sync marmeon_session=s3ss10nvalue').withoutOverlapping()),
        { cache: new StoreCache({ store: shared, locks: store }) },
      );

      app.container.make(Redactor).addKeys('marmeon_session');
      const [run] = (await scheduler.tick(clock.now())).runs;

      await vi.advanceTimersByTimeAsync(2000);
      await run!.done;
      expect(JSON.stringify(unfreedInTime(log.entries))).not.toContain('s3ss10nvalue');
      expect(unfreedInTime(log.entries)).toEqual([
        expect.objectContaining({
          message:
            'The lock schedule:overlap:sync marmeon_session=[redacted] could not be freed within 2000 ms: it may stay until it expires',
        }),
      ]);
      await app.shutdown();
    } finally {
      vi.useRealTimers();
    }
  });

  it('names the locks releaseHeld() stops waiting for by the display name', async () => {
    const shared = new MemoryStore();
    const release = Promise.withResolvers<boolean>();
    const { store } = locksOf(shared, { unlock: () => release.promise });
    const { scheduler, clock, app, gate, log } = await boot(
      defineSchedule((s) => void s.command('fixture:token', ['--token', 'wait-t0kenvalue']).everyMinute().withoutOverlapping()),
      { cache: new StoreCache({ store: shared, locks: store }), modules: tokenModules },
    );
    const [run] = (await scheduler.tick(clock.now())).runs;

    await vi.waitFor(() => expect(gate.running).toBe(1));
    await scheduler.releaseHeld(10);
    expect(log.entries.filter((entry) => entry.level === 'warn').map((entry) => entry.message)).toEqual([
      'The scheduler stopped without waiting any longer: 1 release (schedule:overlap:fixture:token --token [redacted]) did not answer within 10 ms: the lock stays until it expires',
    ]);
    release.resolve(true);
    gate.open();
    await run!.done;
    await app.shutdown();
  });

  it('names a lock by the display name when releaseHeld() and the end of its run cannot free it', async () => {
    const shared = new MemoryStore();
    const { store } = locksOf(shared, { unlock: () => Promise.reject(new Error('connection lost')) });
    const { scheduler, clock, app, gate, log } = await boot(
      defineSchedule((s) => void s.command('fixture:token', ['--token', 'wait-t0kenvalue']).everyMinute().withoutOverlapping()),
      { cache: new StoreCache({ store: shared, locks: store }), modules: tokenModules },
    );
    const [run] = (await scheduler.tick(clock.now())).runs;
    const message = 'The lock schedule:overlap:fixture:token --token [redacted] could not be freed: it may stay until it expires';
    const warnings = () => log.entries.filter((entry) => entry.level === 'warn').map((entry) => entry.message);

    await vi.waitFor(() => expect(gate.running).toBe(1));
    await scheduler.releaseHeld();
    expect(warnings()).toEqual([message]);
    gate.open();
    await run!.done;
    expect(warnings()).toEqual([message, message]);
    await app.shutdown();
  });

  it('names the onOneServer() lock of a stopping run by the display name', async () => {
    const shared = new MemoryStore();
    const answer = Promise.withResolvers<void>();
    const asked = Promise.withResolvers<void>();
    const { store } = locksOf(shared, {
      lock: async (name, take) => {
        const taken = await take();

        asked.resolve();
        await answer.promise;

        return taken;
      },
      unlock: () => Promise.reject(new Error('connection lost')),
    });
    const { scheduler, app, log } = await boot(
      defineSchedule(
        (s) => void s.command('fixture:token', ['--token', 't0kenvalue']).everyMinute().onOneServer().withoutOverlapping(),
      ),
      { cache: new StoreCache({ store: shared, locks: store }), modules: tokenModules },
    );
    const [run] = (await scheduler.tick(START)).runs;

    await asked.promise;
    await scheduler.releaseHeld();
    answer.resolve();
    await run!.done;
    expect(log.entries.filter((entry) => entry.level === 'warn').map((entry) => entry.message)).toEqual([
      'The lock schedule:fixture:token --token [redacted]:2026-10-05T10:00 could not be freed: it may stay until it expires',
    ]);
    await app.shutdown();
  });

  it('names a lock that cannot be freed by the display name', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const shared = new MemoryStore();
      const { store } = locksOf(shared, { unlock: () => new Promise<boolean>(() => {}) });
      const { scheduler, clock, app, log } = await boot(
        defineSchedule((s) => void s.command('fixture:token', ['--token', 't0kenvalue']).everyMinute().withoutOverlapping()),
        { cache: new StoreCache({ store: shared, locks: store }), modules: tokenModules },
      );
      const [run] = (await scheduler.tick(clock.now())).runs;

      await vi.advanceTimersByTimeAsync(2000);
      await run!.done;
      expect(unfreedInTime(log.entries)).toEqual([
        expect.objectContaining({
          message:
            'The lock schedule:overlap:fixture:token --token [redacted] could not be freed within 2000 ms: it may stay until it expires',
        }),
      ]);
      await app.shutdown();
    } finally {
      vi.useRealTimers();
    }
  });

  it('a failing task whose overlap lock does not free: failed after 2 seconds, one Failed event with its own error', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const { done, events, app, log } = await runWithHangingUnlock(FailingTask, 'failing', () => new Promise<boolean>(() => {}));

      expect(done).toMatchObject({ outcome: 'failed' });
      expect((done.error as Error).message).toBe('the report service is down');
      expect(events.filter((event) => event instanceof ScheduledTaskFailed)).toHaveLength(1);
      expect(unfreedInTime(log.entries)).toHaveLength(1);
      await app.shutdown();
    } finally {
      vi.useRealTimers();
    }
  });

  it('a lock request that fails while the release does not answer: failed with the request error, one Failed, one warning', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const unhandled: unknown[] = [];
    const sink = (reason: unknown): void => void unhandled.push(reason);

    process.on('unhandledRejection', sink);
    try {
      const shared = new MemoryStore();
      const { store } = locksOf(shared, {
        lock: async (_name, take) => {
          await take();
          throw new Error('lock request lost');
        },
        unlock: () => new Promise<boolean>(() => {}),
      });
      const { scheduler, clock, events, app, log } = await withEvents(
        defineSchedule((s) => void s.call(CountRun).everyMinute().name('count').withoutOverlapping()),
        { cache: new StoreCache({ store: shared, locks: store }) },
      );
      const [run] = (await scheduler.tick(clock.now())).runs;

      await vi.advanceTimersByTimeAsync(2000);
      const done = await run!.done;

      expect(done).toMatchObject({ outcome: 'failed' });
      expect((done.error as Error).message).toBe('lock request lost');
      expect(events.filter((event) => event instanceof ScheduledTaskFailed)).toHaveLength(1);
      expect(unfreedInTime(log.entries)).toHaveLength(1);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(unhandled).toEqual([]);
      await app.shutdown();
    } finally {
      process.off('unhandledRejection', sink);
      vi.useRealTimers();
    }
  });

  const unanswered = (entries: readonly { level: string; message: string }[]) =>
    entries.filter((entry) => entry.level === 'warn' && entry.message.includes('did not answer'));

  it('releaseHeld stops waiting for a lock request that never answers, frees the other locks and says so; a lock that comes late goes back', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const { one, shared, answer, runs } = await holdingAndHanging(async () => true);
      let resolved = false;
      const releasing = one.scheduler.releaseHeld().then(() => (resolved = true));

      await vi.advanceTimersByTimeAsync(1999);
      expect(unanswered(one.log.entries)).toEqual([]);
      expect(await shared.lockOwner('schedule:overlap:a')).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(resolved, 'releaseHeld still waits for the lock request that never answers').toBe(true);
      await releasing;
      expect(unanswered(one.log.entries)).toEqual([
        expect.objectContaining({
          message: expect.stringContaining(
            '1 lock request (schedule:overlap:b) did not answer within 2000 ms: a lock it still gets is given back',
          ),
        }),
      ]);
      expect(vi.getTimerCount()).toBe(0);

      // The request answers after the stop: the run still gives the lock back and skips.
      answer.resolve();
      one.gate.open();
      expect((await Promise.all(runs.map((run) => run.done))).map((result) => result.outcome).sort()).toEqual(['ran', 'skipped']);
      expect(await shared.lockOwner('schedule:overlap:b')).toBeUndefined();
      await one.app.shutdown();
    } finally {
      vi.useRealTimers();
    }
  });

  it('releaseHeld stops waiting for a release() that never answers', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const { one, answer, runs } = await holdingAndHanging(
        async () => true,
        (name, free) => (name.includes('schedule:overlap:a') ? new Promise<boolean>(() => {}) : free()),
      );
      let resolved = false;
      const releasing = one.scheduler.releaseHeld().then(() => (resolved = true));

      answer.resolve();
      await vi.advanceTimersByTimeAsync(2000);
      expect(resolved, 'releaseHeld still waits for the release() that never answers').toBe(true);
      await releasing;
      expect(unanswered(one.log.entries)).toEqual([
        expect.objectContaining({
          message: expect.stringContaining(
            '1 release (schedule:overlap:a) did not answer within 2000 ms: the lock stays until it expires',
          ),
        }),
      ]);
      expect(vi.getTimerCount()).toBe(0);
      // The run of `a` ends in the hanging release(): only the run that skipped is awaited.
      expect(await runs[1]!.done).toMatchObject({
        outcome: 'skipped',
        skipped: 'overlapping',
      });
      one.gate.open();
      await one.app.shutdown();
    } finally {
      vi.useRealTimers();
    }
  });

  it('releaseHeld that settles within the bound logs no warning and leaves no timer', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const { one, answer, runs } = await holdingAndHanging(async () => true);
      const releasing = one.scheduler.releaseHeld();

      answer.resolve();
      await releasing;
      expect(unanswered(one.log.entries)).toEqual([]);
      expect(vi.getTimerCount()).toBe(0);
      one.gate.open();
      await Promise.all(runs.map((run) => run.done));
      await one.app.shutdown();
    } finally {
      vi.useRealTimers();
    }
  });

  it('a stopping scheduler leaves the minute of an onOneServer() task to a scheduler that stays', async () => {
    const shared = new MemoryStore();
    const filter = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const define = (when: () => Promise<boolean>) =>
      defineSchedule((s) => void s.call(CountRun).everyMinute().name('count').onOneServer().withoutOverlapping().when(when));
    const cache = () => new StoreCache({ store: shared, locks: shared });
    const recorded = locksOf(shared);
    const stopping = await boot(
      define(async () => {
        entered.resolve();
        await filter.promise;

        return true;
      }),
      { cache: new StoreCache({ store: shared, locks: recorded.store }) },
    );
    const staying = await boot(
      define(async () => true),
      { cache: cache(), env: {} },
    );
    const [early] = (await stopping.scheduler.tick(START)).runs;

    await entered.promise;
    await stopping.scheduler.releaseHeld();
    filter.resolve();
    expect(await early!.done).toMatchObject({ outcome: 'skipped', skipped: 'overlapping' });
    // The stopping scheduler never asked for the minute, so there is nothing to give back: it did not even touch it.
    expect(recorded.asked.filter((name) => name.startsWith('schedule:count:'))).toEqual([]);

    const [late] = (await staying.scheduler.tick(START)).runs;

    expect(await late!.done).toMatchObject({ outcome: 'ran' });
    expect(stopping.runs.count('count') + staying.runs.count('count')).toBe(1);
    expect(staying.runs.count('count')).toBe(1);
    await stopping.app.shutdown();
    await staying.app.shutdown();
  });

  it('releaseHeld says which held lock could not be freed, and still resolves', async () => {
    const { one, answer, runs } = await holdingAndHanging(
      async () => true,
      (name, free) => (name.includes('schedule:overlap:a') ? Promise.reject(new Error('connection lost')) : free()),
    );
    const releasing = one.scheduler.releaseHeld();

    answer.resolve();
    await releasing;

    expect(one.log.entries).toContainEqual(
      expect.objectContaining({
        level: 'warn',
        message: 'The lock schedule:overlap:a could not be freed: it may stay until it expires',
      }),
    );
    one.gate.open();
    await Promise.all(runs.map((run) => run.done));
    await one.app.shutdown();
  });

  it('a run of a stopping scheduler that holds the minute of onOneServer() gives it back, so a scheduler that stays can run it', async () => {
    const shared = new MemoryStore();
    const answer = Promise.withResolvers<void>();
    const asked = Promise.withResolvers<void>();
    const { store } = locksOf(shared, {
      lock: async (name, take) => {
        if (!name.includes('schedule:overlap:count')) return take();
        const taken = await take();

        asked.resolve();
        await answer.promise;

        return taken;
      },
    });
    const define = () =>
      defineSchedule((s) => void s.call(CountRun).everyMinute().name('count').onOneServer().withoutOverlapping());
    const stopping = await boot(define(), { cache: new StoreCache({ store: shared, locks: store }) });
    const staying = await boot(define(), { cache: new StoreCache({ store: shared, locks: shared }), env: {} });
    const [early] = (await stopping.scheduler.tick(START)).runs;

    await asked.promise;
    expect(await shared.lockOwner('schedule:count:2026-10-05T10:00')).toBeDefined();
    const releasing = stopping.scheduler.releaseHeld();

    answer.resolve();
    await releasing;

    expect(await early!.done).toMatchObject({ outcome: 'skipped', skipped: 'overlapping' });
    expect(await shared.lockOwner('schedule:count:2026-10-05T10:00')).toBeUndefined();
    const [late] = (await staying.scheduler.tick(START)).runs;

    expect(await late!.done).toMatchObject({ outcome: 'ran' });
    expect(stopping.runs.count('count')).toBe(0);
    await stopping.app.shutdown();
    await staying.app.shutdown();
  });

  it('a stop that comes while the onOneServer() lock is being asked for keeps the run from asking for its overlap lock', async () => {
    const shared = new MemoryStore();
    const answer = Promise.withResolvers<void>();
    const asked = Promise.withResolvers<void>();
    const { store, asked: names } = locksOf(shared, {
      lock: async (name, take) => {
        if (!name.startsWith('schedule:count:')) return take();
        const taken = await take();

        asked.resolve();
        await answer.promise;

        return taken;
      },
    });
    const one = await boot(
      defineSchedule((s) => void s.call(CountRun).everyMinute().name('count').onOneServer().withoutOverlapping()),
      { cache: new StoreCache({ store: shared, locks: store }) },
    );
    const [run] = (await one.scheduler.tick(START)).runs;

    await asked.promise;
    await one.scheduler.releaseHeld();
    answer.resolve();

    expect(await run!.done).toMatchObject({ outcome: 'skipped', skipped: 'overlapping' });
    expect(names.filter((name) => name.includes('schedule:overlap:count'))).toEqual([]);
    expect(await shared.lockOwner('schedule:count:2026-10-05T10:00')).toBeUndefined();
    await one.app.shutdown();
  });
});

describe('onOneServer', () => {
  it('two schedulers sharing a cache: the task runs once per minute', async () => {
    const shared = new MemoryStore();
    const tasks = defineSchedule((s) => void s.call(CountRun).everyMinute().name('count').onOneServer());
    const one = await boot(tasks, { cache: new StoreCache({ store: shared, locks: shared }) });
    const two = await boot(tasks, { cache: new StoreCache({ store: shared, locks: shared }), env: {} });

    for (let minute = 0; minute < 3; minute++) {
      const time = START + minute * MINUTE;
      const runs = [...(await one.scheduler.tick(time)).runs, ...(await two.scheduler.tick(time)).runs];
      const results = await Promise.all(runs.map((run) => run.done));

      expect(results.map((result) => result.outcome).sort()).toEqual(['ran', 'skipped']);
    }

    expect(one.runs.count('count') + two.runs.count('count')).toBe(3);
    await one.app.shutdown();
    await two.app.shutdown();
  });

  it('with a file or memory cache the scheduler starts — and says where its locks hold', async () => {
    const { scheduler, app } = await boot(
      defineSchedule((s) => void s.command('fixture:prune').daily().at('03:10').onOneServer()),
    );

    await expect(scheduler.checkProcess()).resolves.toBeUndefined();
    expect(scheduler.lockWarning()).toBe(
      'onOneServer() locks in CACHE_DRIVER=memory: locks only hold in this process — a second schedule:work, even on this machine, runs the tasks again. ' +
        'Use CACHE_DRIVER=file for one machine, database (marmeon make:cache-table) or redis for more. Tasks: fixture:prune',
    );
    await app.shutdown();
    const file = await boot(
      defineSchedule((s) => {
        s.command('fixture:prune').daily().onOneServer();
        s.call(SlowTask).everyMinute().name('slow').withoutOverlapping();
        s.call(CountRun).everyMinute().name('count');
      }),
      { env: { CACHE_DRIVER: 'file', CACHE_PATH: tempDir('marmeon-schedule-') } },
    );

    await expect(file.scheduler.checkProcess()).resolves.toBeUndefined();
    expect(file.scheduler.lockWarning()).toBe(
      'onOneServer()/withoutOverlapping() lock in CACHE_DRIVER=file: locks only hold on this machine. With more than one scheduler instance (more servers), ' +
        'use CACHE_DRIVER=database (marmeon make:cache-table) or redis. Tasks: fixture:prune, slow',
    );
    await file.app.shutdown();
    // Nothing to warn about: no task locks, or a cache all servers share.
    const plain = await boot(defineSchedule((s) => void s.call(CountRun).everyMinute().name('count')));

    expect(plain.scheduler.lockWarning()).toBeUndefined();
    await plain.app.shutdown();
    const shared = await boot(
      defineSchedule((s) => void s.call(CountRun).everyMinute().name('count').onOneServer()),
      {
        providers: [DatabaseServiceProvider],
        env: { CACHE_DRIVER: 'database', DB_MANAGED: 'false', DB_DATABASE: ':memory:' },
      },
    );

    expect(shared.scheduler.lockWarning()).toBeUndefined();
    await shared.app.shutdown();
  });

  it('schedule:list shows the same warning', async () => {
    const { app } = await boot(defineSchedule((s) => void s.call(CountRun).everyMinute().name('count').withoutOverlapping()));
    const lines: string[] = [];
    const output = {
      line: (text = '') => lines.push(text),
      info: (text: string) => lines.push(text),
      success: (text: string) => lines.push(text),
      warn: (text: string) => lines.push(`WARN ${text}`),
      error: (text: string) => lines.push(`ERROR ${text}`),
      table: () => {},
    };
    const List = app.container.make(CommandRegistry).get('schedule:list')!;

    expect(
      await (app.container.make(List) as { handle(input: unknown): number }).handle({
        args: [],
        options: {},
        output,
        root: app.root,
      }),
    ).toBe(0);
    expect(lines).toEqual([
      'WARN withoutOverlapping() locks in CACHE_DRIVER=memory: locks only hold in this process — a second schedule:work, even on this machine, runs the tasks again. Use CACHE_DRIVER=file for one machine, database (marmeon make:cache-table) or redis for more. Tasks: count',
    ]);
    await app.shutdown();
  });
});

describe('events', () => {
  it('refuses an event built with the old minute field', () => {
    expect(() => new ScheduledTaskStarting({ task: 'count', minute: START, reason: 'due' } as never)).toThrow(
      /dueAt is the time the task was due/,
    );
  });

  it('a run that ends: Starting, then Finished with how long it took', async () => {
    const { schedule, events, app } = await withEvents(defineSchedule((s) => void s.call(CountRun).everyMinute().name('count')));

    await schedule.runTask('count');
    expect(names(events)).toEqual(['ScheduledTaskStarting count', 'ScheduledTaskFinished count']);
    expect(events[0]).toMatchObject({ task: 'count', dueAt: START, reason: 'test' });
    expect((events[1] as ScheduledTaskFinished).ms).toBeGreaterThanOrEqual(0);
    await app.shutdown();
  });

  it('a run that fails: exactly one Failed, with the error', async () => {
    const { scheduler, events, app, clock } = await withEvents(
      defineSchedule((s) => void s.call(FailingTask).everyMinute().name('failing')),
    );
    const runs = (await scheduler.tick(clock.now())).runs;
    const [result] = await Promise.all(runs.map((run) => run.done));

    expect(result).toMatchObject({ task: 'failing', outcome: 'failed' });
    expect(names(events)).toEqual(['ScheduledTaskStarting failing', 'ScheduledTaskFailed failing']);
    expect(((events[1] as ScheduledTaskFailed).error as Error).message).toBe('the report service is down');
    await app.shutdown();
  });

  it('a listener that throws changes nothing about the run — logged as a warning', async () => {
    const thrown: unknown[] = [];

    class Alert {
      handle(event: ScheduledTaskFailed) {
        thrown.push(event.error);
        throw new Error('the pager is down');
      }
    }
    const { scheduler, app, clock, log } = await boot(
      defineSchedule((s) => void s.call(FailingTask).everyMinute().name('failing')),
      {
        listeners: [listen(ScheduledTaskFailed, Alert)],
      },
    );
    const [result] = await Promise.all((await scheduler.tick(clock.now())).runs.map((run) => run.done));

    expect(result).toMatchObject({ task: 'failing', outcome: 'failed' });
    expect((thrown[0] as Error).message).toBe('the report service is down');
    expect(
      log.entries.some(
        (entry) => entry.level === 'warn' && entry.message === 'A listener of ScheduledTaskFailed failed: the pager is down',
      ),
    ).toBe(true);
    await app.shutdown();
  });

  it('reports a task that throws to the error reporters, by its name; one that works is not reported', async () => {
    reported.length = 0;
    const { scheduler, app, clock, log } = await boot(
      defineSchedule((s) => {
        s.call(FailingTask).everyMinute().name('failing');
        s.call(CountRun).everyMinute().name('count');
      }),
      { providers: [ReportingProvider] },
    );

    await Promise.all((await scheduler.tick(clock.now())).runs.map((run) => run.done));
    await app.container.make(ErrorReports).flush();
    expect(reported).toMatchObject([
      { source: 'schedule', error: { message: 'the report service is down' }, context: { task: 'failing' } },
    ]);
    // The log line is the one it was before.
    expect(log.entries).toContainEqual(
      expect.objectContaining({
        level: 'error',
        message: 'Failed: failing',
        context: expect.objectContaining({ channel: 'schedule', exception: 'Error: the report service is down' }),
      }),
    );
    await app.shutdown();
  });

  it('gives the error reporters the display name of a task: the argument after a flag is masked', async () => {
    reported.length = 0;
    const { scheduler, app, clock } = await boot(
      defineSchedule((s) => void s.command('fixture:token', ['--token', 'failt0kenvalue']).everyMinute()),
      { providers: [ReportingProvider], modules: tokenModules },
    );

    const [result] = await Promise.all((await scheduler.tick(clock.now())).runs.map((run) => run.done));

    await app.container.make(ErrorReports).flush();
    expect(reported).toHaveLength(1);
    expect(reported[0]!.context).toEqual({ task: 'fixture:token --token [redacted]' });
    expect(JSON.stringify(reported)).not.toContain('t0kenvalue');
    expect(result!.task).toBe('fixture:token --token failt0kenvalue');
    await app.shutdown();
  });

  it('masks a command word that reads like a sensitive name in what the reporters get', async () => {
    reported.length = 0;
    // The command declares no option, so the run fails on the unknown flag.
    const { scheduler, app, clock } = await boot(
      defineSchedule((s) => void s.command('auth:prune-tokens', ['--hours=24']).everyMinute()),
      { providers: [ReportingProvider], modules: tokenModules },
    );

    await Promise.all((await scheduler.tick(clock.now())).runs.map((run) => run.done));
    await app.container.make(ErrorReports).flush();
    expect(reported.map((report) => report.context)).toEqual([{ task: 'auth:[redacted] --hours=24' }]);
    await app.shutdown();
  });

  /** Runs a failing task in an app whose error reporter writes through the logger `rootOf` makes; what the `log` channel carries. */
  const failThrough = async (rootOf: (app: Application) => Logger) => {
    const { scheduler, app, clock } = await boot(defineSchedule((s) => void s.call(FailingTask).everyMinute().name('failing')));
    const raw: unknown[] = [];
    const off = channels.subscribe(app, 'log', ({ context }) => void raw.push(context));

    app.container.instance(ErrorReports, new ErrorReports(rootOf(app), app.container.make(Redactor), app.container));
    await Promise.all((await scheduler.tick(clock.now())).runs.map((run) => run.done));
    off();
    await app.shutdown();

    return raw;
  };
  const failedFields = { channel: 'schedule', task: 'failing', exception: 'Error: the report service is down' };

  it.each([
    { root: 'no channel', bindings: {} },
    { root: 'a channel of the app', bindings: { channel: 'app' } },
  ])('writes the Failed line of a task with channel schedule when the root is bound with $root', async ({ bindings }) => {
    const lines: Record<string, unknown>[] = [];
    const destination = new Writable({
      write(chunk, _encoding, done) {
        lines.push(JSON.parse(String(chunk)));
        done();
      },
    });
    const raw = await failThrough((app) =>
      createPinoLogger({ level: 'info', format: 'json' }, { destination, app }).child(bindings),
    );

    expect(lines).toEqual([{ ...failedFields, level: 50, time: expect.any(Number), msg: 'Failed: failing' }]);
    expect(raw).toEqual([failedFields]);
  });

  it('writes the Failed line of a task with channel schedule on the console too, when the app bound its root with a channel', async () => {
    const printed = vi.spyOn(console, 'error').mockImplementation(() => {});

    onTestFinished(() => printed.mockRestore());
    const raw = await failThrough((app) => new ConsoleLogger({ channel: 'app' }, app));
    const line = String(printed.mock.calls[0]?.[0]);

    expect(line).toMatch(/^\[error\] Failed: failing \{/);
    expect(JSON.parse(line.slice(line.indexOf('{')))).toEqual(failedFields);
    expect(raw).toEqual([failedFields]);
  });

  it("logs a failed run, a failing listener and a failed tick masked by the app's Redactor — the session cookie an error quotes stays out", async () => {
    const leaky = 'Cookie: a=1; marmeon_session=s3ss10nvalue';

    class LeakyTask {
      handle() {
        throw new Error(`the store refused ${leaky}`);
      }
    }
    class LeakyAlert {
      handle() {
        throw new Error(`the pager refused ${leaky}`);
      }
    }
    const { scheduler, app, clock, log } = await boot(
      defineSchedule((s) => void s.call(LeakyTask).everyMinute().name('leaky')),
      {
        listeners: [listen(ScheduledTaskFailed, LeakyAlert)],
      },
    );

    // What the session package does at boot: the session cookie's name joins the app's Redactor.
    app.container.make(Redactor).addKeys('marmeon_session');
    await Promise.all((await scheduler.tick(clock.now())).runs.map((run) => run.done));
    // The loop of schedule:work, with the app's Redactor: a tick that fails (the cache is down) is logged and the loop goes on.
    const stop = new AbortController();
    const failing = { tick: () => Promise.reject(new Error(`the cache refused ${leaky}`)) } as unknown as Scheduler;
    let sleeps = 0;

    await new ScheduleWorker(failing, clock, log, app.container.make(Redactor)).run({
      signal: stop.signal,
      // One tick (it fails), then the loop is stopped while it sleeps.
      sleep: async (ms) => {
        if (++sleeps > 1) stop.abort();
        clock.travel({ milliseconds: ms });
        await Promise.resolve();
      },
    });
    const logged = JSON.stringify(log.entries);

    expect(logged, `the session id reached the log: ${logged}`).not.toContain('s3ss10nvalue');
    expect(log.entries).toContainEqual(
      expect.objectContaining({
        message: 'Failed: leaky',
        context: expect.objectContaining({
          exception: 'Error: the store refused Cookie: [redacted]; marmeon_session=[redacted]',
        }),
      }),
    );
    expect(log.entries.map((entry) => entry.message)).toContain(
      'A listener of ScheduledTaskFailed failed: the pager refused Cookie: [redacted]; marmeon_session=[redacted]',
    );
    expect(log.entries).toContainEqual(
      expect.objectContaining({
        message: 'The scheduler could not tick',
        context: expect.objectContaining({
          exception: 'Error: the cache refused Cookie: [redacted]; marmeon_session=[redacted]',
        }),
      }),
    );
    await app.shutdown();
  });

  it('logs what stands for the error of a tick, not the error itself', async () => {
    const error = new Error('got payload-secret-77');

    showInstead(error, new Error('left out'));
    const exceptions: unknown[] = [];
    const log = { error: (_message: string, context: { exception: unknown }) => void exceptions.push(context.exception) };
    const stop = new AbortController();
    const failing = { tick: () => Promise.reject(error) } as unknown as Scheduler;

    const clock = new TestClock();
    let sleeps = 0;

    await new ScheduleWorker(failing, clock, log as unknown as Logger, new Redactor()).run({
      signal: stop.signal,
      sleep: async (ms) => {
        if (++sleeps > 1) stop.abort();
        clock.travel({ milliseconds: ms });
      },
    });
    expect(exceptions).toEqual(['Error: left out']);
  });

  it("masks a task's name in every line about its run and in the task field: running, done, failed, caught up, skipped", async () => {
    const secret = 'marmeon_session=s3ss10nvalue';
    const masked = 'marmeon_session=[redacted]';
    const { scheduler, app, clock, gate, log, runs, events } = await withEvents(
      defineSchedule((s) => {
        s.call(CountRun).everyMinute().name(`runs ${secret}`);
        s.call(FailingTask).everyMinute().name(`fails ${secret}`);
        s.call(CountRun)
          .everyMinute()
          .name(`filtered ${secret}`)
          .when(() => false);
        s.call(CountRun).everyMinute().name(`elsewhere ${secret}`).onOneServer();
        s.call(SlowTask).everyMinute().name(`slow ${secret}`).withoutOverlapping();
        s.call(CountRun).hourlyAt(5).name(`late ${secret}`);
      }),
    );

    app.container.make(Redactor).addKeys('marmeon_session');
    const first = await scheduler.tick(clock.now());

    // Another server holds the minute of the second tick.
    clock.travel({ minutes: 10 });
    await app.container
      .make(Cache)
      .lock(`schedule:elsewhere ${secret}:${new Date(clock.now()).toISOString().slice(0, 16)}`, 60)
      .get();
    const second = await scheduler.tick(clock.now());

    await Promise.all(second.runs.map((run) => run.done));
    gate.open();
    await Promise.all(first.runs.map((run) => run.done));

    const messages = log.entries.map((entry) => entry.message);

    for (const message of [
      `Running runs ${masked}`,
      `Done: runs ${masked}`,
      `Failed: fails ${masked}`,
      `Running late ${masked} — missed while the scheduler was down`,
      `Skipped filtered ${masked}: its when()/skip() said no`,
      `Skipped elsewhere ${masked}: another server runs it`,
      `Skipped slow ${masked}: its previous run has not finished (withoutOverlapping)`,
    ])
      expect(messages).toContain(message);
    expect(log.entries.find((entry) => entry.message === `Running runs ${masked}`)!.context.task).toBe(`runs ${masked}`);
    expect(log.entries.find((entry) => entry.message === `Failed: fails ${masked}`)!.context.task).toBe(`fails ${masked}`);
    expect(JSON.stringify(log.entries)).not.toContain('s3ss10nvalue');
    // Only the log is masked: the run's own context, its events and its result keep the name the app gave.
    expect(runs.count(`runs ${secret}`)).toBe(2);
    expect(names(events)).toContain(`ScheduledTaskFailed fails ${secret}`);
    expect((await first.runs[0]!.done).task).toBe(`runs ${secret}`);
    await app.shutdown();
  });

  it('masks the name of a run that is skipped because the scheduler stops', async () => {
    const filter = Promise.withResolvers<boolean>();
    const { scheduler, app, clock, log } = await boot(
      defineSchedule(
        (s) =>
          void s
            .call(CountRun)
            .everyMinute()
            .name('sync marmeon_session=s3ss10nvalue')
            .withoutOverlapping()
            .when(() => filter.promise),
      ),
    );

    app.container.make(Redactor).addKeys('marmeon_session');
    const [run] = (await scheduler.tick(clock.now())).runs;

    await scheduler.releaseHeld();
    filter.resolve(true);
    await run!.done;
    expect(log.entries.map((entry) => entry.message)).toContain(
      'Skipped sync marmeon_session=[redacted]: the scheduler is stopping (withoutOverlapping)',
    );
    await app.shutdown();
  });

  it('masks an argument after its flag in every line of a run, in the task field and in a line the command logs itself', async () => {
    const { scheduler, app, clock, log, events } = await withEvents(
      defineSchedule((s) => {
        s.command('fixture:token', ['--token', 't0kenvalue']).everyMinute().withoutOverlapping();
        // The command does not declare `--token`: the run fails.
        s.command('fixture:prune', ['--token', 't0kenvalue']).everyMinute().withoutOverlapping();
      }),
      { modules: tokenModules },
    );
    const [ran, failed] = (await scheduler.tick(clock.now())).runs;
    const results = await Promise.all([ran!.done, failed!.done]);
    const shown = 'fixture:token --token [redacted]';

    expect(results.map((result) => result.outcome)).toEqual(['ran', 'failed']);
    for (const message of [`Running ${shown}`, 'Used the token', `Done: ${shown}`])
      expect(log.entries.find((entry) => entry.message === message)?.context.task).toBe(shown);
    expect(log.entries.find((entry) => entry.message === 'Failed: fixture:prune --token [redacted]')?.context.task).toBe(
      'fixture:prune --token [redacted]',
    );
    expect(JSON.stringify(log.entries)).not.toContain('t0kenvalue');
    expect(results[0]!.task).toBe('fixture:token --token t0kenvalue');
    expect(names(events)).toContain('ScheduledTaskStarting fixture:token --token t0kenvalue');
    await app.shutdown();
  });

  it('gives a run both names in currentTask(): the real one and the display name', async () => {
    const seen: unknown[] = [];
    const { schedule, app } = await boot(
      defineSchedule(
        (s) =>
          void s
            .command('fixture:token', ['--token', 't0kenvalue'])
            .everyMinute()
            .when(() => (seen.push(currentTask()), true)),
      ),
      { modules: tokenModules },
    );

    await schedule.run();
    expect(seen).toEqual([{ task: 'fixture:token --token t0kenvalue', displayName: 'fixture:token --token [redacted]' }]);
    await app.shutdown();
  });

  it('runTask() takes the shown name of a task, and refuses one that two tasks have', async () => {
    const { schedule, runs, app } = await boot(
      defineSchedule((s) => {
        s.command('fixture:token', ['--token', 't0kenvalue']).everyMinute();
        s.command('fixture:prune', ['--password=a']).everyMinute();
        s.command('fixture:prune', ['--password=b']).everyMinute();
      }),
      { modules: tokenModules },
    );

    await expect(schedule.runTask('fixture:token --token [redacted]')).resolves.toMatchObject({
      task: 'fixture:token --token t0kenvalue',
      outcome: 'ran',
    });
    await expect(schedule.runTask('fixture:prune --password=[redacted]')).rejects.toThrow(
      '[marmeon:Q5] 2 scheduled tasks are shown as "fixture:prune --password=[redacted]". Give each a name of its own with .name(\'…\'), or pass the full name.',
    );
    expect(runs.entries.map((entry) => entry.task)).toEqual(['token t0kenvalue']);
    await app.shutdown();
  });

  it('the error of a command that exits with a code holds no argument', async () => {
    const { schedule, app } = await boot(
      defineSchedule((s) => void s.command('fixture:token', ['--token', 'failt0kenvalue']).everyMinute()),
      { modules: tokenModules },
    );
    const [result] = await schedule.run();

    expect((result!.error as Error).message).toBe('marmeon fixture:token --token [redacted] exited with code 2.');
    await app.shutdown();
  });

  it('runs a task whose name the redactor cannot judge, and hides the name', async () => {
    const { scheduler, runs, app, clock, log } = await boot(
      defineSchedule((s) => {
        s.call(CountRun).everyMinute().name('count');
        s.command('fixture:prune', ['--hours=1']).everyMinute();
      }),
    );
    const text = vi.spyOn(app.container.make(Redactor), 'text').mockImplementation(() => {
      throw new Error('the pattern failed');
    });

    try {
      const [run, command] = (await scheduler.tick(clock.now())).runs;

      expect(await run!.done).toMatchObject({ outcome: 'ran' });
      expect(await command!.done).toMatchObject({ outcome: 'ran' });
      expect(runs.count('count')).toBe(1);
      const messages = log.entries.map((entry) => entry.message);

      for (const message of ['Running [redacted]', 'Done: [redacted]'])
        expect(messages.filter((candidate) => candidate === message)).toHaveLength(2);
    } finally {
      text.mockRestore();
    }

    await app.shutdown();
  });

  describe('the output of schedule:run and schedule:test', () => {
    async function print(
      schedule: ModuleDefinition['schedule'],
      command: 'schedule:run' | 'schedule:test' | 'schedule:list',
      args: string[] = [],
      cache?: Cache,
      options: Record<string, boolean> = {},
      ran: string[] = [],
    ) {
      const { app, scheduler, runs, log } = await boot(schedule, { cache, modules: tokenModules });

      app.container.make(Redactor).addKeys('marmeon_session');
      const out: string[] = [];
      const stdout = vi.spyOn(process.stdout, 'write').mockImplementation((text) => (out.push(String(text)), true));
      const stderr = vi.spyOn(process.stderr, 'write').mockImplementation((text) => (out.push(String(text)), true));

      try {
        const Command = app.container.make(CommandRegistry).get(command)!;
        const code = await (app.container.make(Command) as { handle(input: unknown): Promise<number> }).handle({
          args,
          options,
          output: new Output(),
          root: app.root,
        });

        return { code, text: out.join(''), warning: scheduler.lockWarning(), log: log.entries };
      } finally {
        ran.push(...runs.entries.map((entry) => entry.task));
        stdout.mockRestore();
        stderr.mockRestore();
        await app.shutdown();
      }
    }

    const throwing = (message: string, name = 'leaky') =>
      defineSchedule((s) => {
        s.call(
          class {
            handle() {
              throw new Error(message);
            }
          },
        )
          .everyMinute()
          .name(name);
      });

    it.each((['schedule:run', 'schedule:test'] as const).flatMap((command) => UNREADABLE.map((row) => ({ command, ...row }))))(
      '$command prints a line for a task that throws $what and exits with 1',
      async ({ command, thrown, text: shownAs }) => {
        const { code, text } = await print(
          defineSchedule((s) => void s.call(throwsValue(thrown())).everyMinute().name('unreadable')),
          command,
          command === 'schedule:test' ? ['unreadable'] : [],
        );

        expect(code).toBe(1);
        expect(text).toContain(`unreadable: failed: ${shownAs}`);
      },
    );

    it('schedule:test never shows the original text of an error whose stand-in cannot be read', async () => {
      const original = new Error('bad token payload-secret-77');

      showInstead(original, unreadableMessage());
      const { code, text } = await print(
        defineSchedule((s) => void s.call(throwsValue(original)).everyMinute().name('unreadable')),
        'schedule:test',
        ['unreadable'],
      );

      expect(code).toBe(1);
      expect(text).toContain('unreadable: failed: RangeError');
      expect(text).not.toContain('payload-secret-77');
    });

    it('schedule:run names a task held back for a failed last-tick write, masked, and exits with 1 even when nothing else is due', async () => {
      const cache = new FlakyCache();
      const hourly = defineSchedule((s) => void s.call(CountRun).hourlyAt(0).name('sync marmeon_session=s3ss10nvalue'));

      await cache.put(hostKey(), START - MINUTE);
      cache.failing.add(hostKey());
      const { code, text } = await print(hourly, 'schedule:run', [], cache);

      expect(code).toBe(1);
      expect(text).toContain('sync marmeon_session=[redacted]: held back until the last tick can be written');
      expect(text).not.toContain('s3ss10nvalue');
      expect(text).not.toContain('No scheduled tasks are due.');
    });

    it('schedule:run with a failed last-tick write and nothing held back runs the tasks and exits with 0', async () => {
      const cache = new FlakyCache();
      const hourly = defineSchedule((s) => void s.call(CountRun).hourlyAt(0).name('hourly'));

      cache.failing.add(hostKey());
      const { code, text } = await print(hourly, 'schedule:run', [], cache);

      expect(code).toBe(0);
      expect(text).toContain('hourly: ');
    });

    it.each(['schedule:run', 'schedule:test'] as const)('%s masks a secret in the error', async (command) => {
      const { code, text } = await print(
        throwing('the store refused Cookie: a=1; marmeon_session=s3ss10nvalue'),
        command,
        command === 'schedule:test' ? ['leaky'] : [],
      );

      expect(code).toBe(1);
      expect(text, text).not.toContain('s3ss10nvalue');
      expect(text).toContain('[redacted]');
    });

    it.each(['schedule:run', 'schedule:test'] as const)(
      '%s escapes control characters in the error: one line',
      async (command) => {
        const { text } = await print(
          throwing('boom\nFORGED\u001b]52;c;eA==\u0007'),
          command,
          command === 'schedule:test' ? ['leaky'] : [],
        );

        expect(text.trimEnd().split('\n')).toHaveLength(1);
        expect(text).toContain('boom\\nFORGED\\u001b]52;c;eA==\\u0007');
        expect(text).not.toContain('\u001b]52');
      },
    );

    it('masks and escapes a task name — in the result line, the task list and the lock warning', async () => {
      const schedule = defineSchedule((s) => {
        s.command('fixture:prune', ['--token=t0kenvalue']).everyMinute().onOneServer();
        s.call(CountRun).everyMinute().name('esc\nape');
      });
      const run = await print(schedule, 'schedule:run');

      expect(run.text, run.text).not.toContain('t0kenvalue');
      expect(run.text).toContain('esc\\nape: ran');
      // One line per task, plus the lock warning.
      expect(run.text.trimEnd().split('\n')).toHaveLength(3);
      expect(run.warning).not.toContain('t0kenvalue');
      const asked = await print(schedule, 'schedule:test', ['fixture:prune', '--token=t0kenvalue']);

      expect(asked.text).not.toContain('t0kenvalue');
      expect(asked.text).toContain('--token=[redacted]');
      // The "Which task?" list and the unknown-name message list every name.
      await expect(print(schedule, 'schedule:test')).rejects.toThrow(/--token=\[redacted\]/);
      await expect(print(schedule, 'schedule:test')).rejects.not.toThrow('t0kenvalue');
      await expect(print(schedule, 'schedule:test', ['nope'])).rejects.toThrow(/--token=\[redacted\]/);
      await expect(print(schedule, 'schedule:test', ['nope'])).rejects.not.toThrow('t0kenvalue');
    });

    describe('arguments after their flag', () => {
      const split = defineSchedule((s) => void s.command('fixture:token', ['--token', 't0kenvalue']).everyMinute().onOneServer());
      const shown = 'fixture:token --token [redacted]';

      it.each<['schedule:run' | 'schedule:list', Record<string, boolean>]>([
        ['schedule:list', {}],
        ['schedule:list', { json: true }],
        ['schedule:run', {}],
      ])('%s %j masks them', async (command, options) => {
        const { code, text } = await print(split, command, [], undefined, options);

        expect(code).toBe(0);
        expect(text).toContain(shown);
        expect(text).not.toContain('t0kenvalue');
      });

      it('schedule:test masks them in the result line', async () => {
        const { code, text } = await print(split, 'schedule:test', [shown]);

        expect(code).toBe(0);
        expect(text).toContain(`${shown}: ran`);
        expect(text).not.toContain('t0kenvalue');
      });

      it('schedule:run masks them in the line of a held-back task, and so does the log of the failed write', async () => {
        const cache = new FlakyCache();
        const hourly = defineSchedule((s) => void s.command('fixture:token', ['--token', 't0kenvalue']).hourlyAt(0));

        await cache.put(hostKey(), START - MINUTE);
        cache.failing.add(hostKey());
        const { text, log } = await print(hourly, 'schedule:run', [], cache);

        expect(text).toContain(`${shown}: held back until the last tick can be written (the cache refused the write)`);
        expect(text).not.toContain('t0kenvalue');
        expect(log.map((entry) => entry.message)).toContain(
          `The scheduler could not write ${hostKey()}. Held until a write of ${hostKey()} succeeds: ${shown}.`,
        );
      });

      it('schedule:list masks them in a command scheduled by its class', async () => {
        const { text } = await print(
          defineSchedule((s) => void s.command(TokenCommand, ['--token', 't0kenvalue']).daily()),
          'schedule:list',
          [],
          undefined,
          { json: true },
        );

        expect(JSON.parse(text).tasks[0]).toMatchObject({ name: shown, does: `command ${shown}` });
      });

      it('schedule:test escapes control characters in the unknown-name and the ambiguous-name error', async () => {
        const twins = defineSchedule((s) => {
          s.command('fixture:prune', ['x\u001b', '--password=a']).everyMinute();
          s.command('fixture:prune', ['x\u001b', '--password=b']).everyMinute();
        });
        const ambiguous = print(twins, 'schedule:test', ['fixture:prune x\u001b --password=[redacted]']);

        await expect(ambiguous).rejects.toThrow('shown as "fixture:prune x\\u001b --password=[redacted]"');
        await expect(ambiguous).rejects.not.toThrow('\u001b');
        const unknown = print(split, 'schedule:test', ['no\u001bpe']);

        await expect(unknown).rejects.toThrow('There is no scheduled task "no\\u001bpe".');
        await expect(unknown).rejects.not.toThrow('\u001b');
      });

      it('schedule:test masks them in the task list and the unknown-name message', async () => {
        await expect(print(split, 'schedule:test')).rejects.toThrow(`one of: ${shown}`);
        await expect(print(split, 'schedule:test', ['nope'])).rejects.toThrow(`Tasks: ${shown}.`);
        await expect(print(split, 'schedule:test', ['fixture:token', '--token', 'oth3rvalue'])).rejects.toThrow(
          `There is no scheduled task "${shown}".`,
        );
      });

      it('schedule:test masks an unknown name as text too: what was typed need not be a command', async () => {
        await expect(print(split, 'schedule:test', ['password:t0kenvalue'])).rejects.toThrow(
          'There is no scheduled task "password:[redacted]".',
        );
      });

      it('schedule:list shows a command word that reads like a sensitive name', async () => {
        const { text } = await print(
          defineSchedule((s) => void s.command('auth:prune-tokens').daily()),
          'schedule:list',
          [],
          undefined,
          { json: true },
        );

        expect(JSON.parse(text).tasks[0]).toMatchObject({ name: 'auth:prune-tokens', does: 'command auth:prune-tokens' });
      });
    });

    describe('the name schedule:test takes', () => {
      it('runs a task by its real name and by the name schedule:list shows', async () => {
        const schedule = defineSchedule((s) => void s.command('fixture:token', ['--token=t0kenvalue']).everyMinute());

        for (const name of ['fixture:token --token=t0kenvalue', 'fixture:token --token=[redacted]']) {
          const { code, text } = await print(schedule, 'schedule:test', [name]);

          expect(code, text).toBe(0);
          expect(text).toContain('fixture:token --token=[redacted]: ran');
          expect(text).not.toContain('t0kenvalue');
        }
      });

      it('refuses a shown name two tasks have, and runs neither; both run by their real names', async () => {
        const schedule = defineSchedule((s) => {
          s.command('fixture:token', ['--token=a']).everyMinute();
          s.command('fixture:token', ['--token=failb']).everyMinute();
        });
        const ran: string[] = [];

        await expect(
          print(schedule, 'schedule:test', ['fixture:token', '--token=[redacted]'], undefined, {}, ran),
        ).rejects.toThrow(
          `2 scheduled tasks are shown as "fixture:token --token=[redacted]". Give each a name of its own with .name('…'), or pass the full name.`,
        );
        expect(ran).toEqual([]);

        for (const [value, outcome] of [
          ['a', 'ran'],
          ['failb', 'failed'],
        ] as const) {
          const { text } = await print(schedule, 'schedule:test', [`fixture:token --token=${value}`], undefined, {}, ran);

          expect(text).toContain(`fixture:token --token=[redacted]: ${outcome}`);
        }

        expect(ran).toEqual(['token a', 'token failb']);
      });

      it('takes a real name before a name another task is shown as', async () => {
        const schedule = defineSchedule((s) => {
          s.command('fixture:token', ['--token=t0kenvalue']).everyMinute();
          s.call(CountRun).everyMinute().name('fixture:token --token=[redacted]');
        });
        const ran: string[] = [];
        const { code } = await print(schedule, 'schedule:test', ['fixture:token --token=[redacted]'], undefined, {}, ran);

        expect(code).toBe(0);
        expect(ran).toEqual(['fixture:token --token=[redacted]']);
      });
    });

    describe('the lock warning and the process check in the output of the schedule commands', () => {
      const locking = defineSchedule((s) => void s.call(CountRun).everyMinute().name('lock\nname').onOneServer());

      it.each(['schedule:run', 'schedule:list'] as const)(
        '%s prints the lock warning on one line, a control character in a task name escaped',
        async (command) => {
          const { text } = await print(locking, command);
          const warning = text.split('\n').filter((line) => line.includes('Tasks:'));

          expect(warning).toHaveLength(1);
          expect(warning[0]).toContain('Tasks: lock\\nname');
          // The table row of schedule:list is one line as well.
          if (command === 'schedule:list')
            expect(text.split('\n').filter((line) => line.includes('lock\\nname') && line.includes('* * * * *'))).toHaveLength(1);
        },
      );

      it('schedule:run says a command the app does not have masked: the name may hold an argument', async () => {
        const { code, text } = await print(
          defineSchedule((s) => void s.command('nosuch --token=t0kenvalue').everyMinute()),
          'schedule:run',
        );

        expect(code).toBe(1);
        expect(text).toContain('--token=[redacted]');
        expect(text).not.toContain('t0kenvalue');
      });
    });
  });

  it('a run that does not happen: Skipped with why — filter, overlapping', async () => {
    const { scheduler, events, app, clock, gate } = await withEvents(
      defineSchedule((s) => {
        s.call(CountRun)
          .everyMinute()
          .name('never')
          .when(() => false);
        s.call(SlowTask).everyMinute().name('slow').withoutOverlapping();
      }),
    );
    const first = (await scheduler.tick(clock.now())).runs;
    const second = (await scheduler.tick(clock.travel({ minutes: 1 }))).runs;

    await Promise.all(second.map((run) => run.done));
    gate.open();
    await Promise.all(first.map((run) => run.done));
    expect(
      events
        .filter((event) => event instanceof ScheduledTaskSkipped)
        .map((event) => [event.task, (event as ScheduledTaskSkipped).skipped]),
    ).toEqual([
      ['never', 'filter'],
      ['never', 'filter'],
      ['slow', 'overlapping'],
    ]);
    await app.shutdown();
  });

  it("are in a test app's app.events like every event — through the dispatcher, not around it", async () => {
    const fake = new EventFake(new EventRegistry(), []);
    const { schedule, app } = await boot(
      defineSchedule((s) => void s.call(CountRun).everyMinute().name('count')),
      { eventFake: fake },
    );

    await schedule.runTask('count');
    fake.assertDispatched(ScheduledTaskStarting, (event) => event.task === 'count');
    fake.assertDispatched(ScheduledTaskFinished);
    fake.assertNotDispatched(ScheduledTaskFailed);
    await app.shutdown();
  });
});

describe('an error that cannot be read', () => {
  const ranAll = async (scheduler: Scheduler, time: number) =>
    Promise.all((await scheduler.tick(time)).runs.map((run) => run.done));

  it.each(UNREADABLE)(
    'a task that throws $what fails alone: it is reported and sent, and the other task runs',
    async ({ thrown, text }) => {
      const value = thrown();
      const failed: ScheduledTaskFailed[] = [];

      reported.length = 0;
      const { scheduler, app, clock, log, runs } = await boot(
        defineSchedule((s) => {
          s.call(throwsValue(value)).everyMinute().name('unreadable');
          s.call(CountRun).everyMinute().name('count');
        }),
        { providers: [ReportingProvider], listeners: [listen(ScheduledTaskFailed, (event) => void failed.push(event))] },
      );
      const results = await ranAll(scheduler, clock.now());

      await app.container.make(ErrorReports).flush();
      expect(results.map((result) => result.outcome)).toEqual(['failed', 'ran']);
      expect(failed).toHaveLength(1);
      expect(failed[0]!.error === value).toBe(true);
      expect(reported).toMatchObject([
        { source: 'schedule', error: { name: 'Error', message: 'Unprintable error' }, context: { task: 'unreadable' } },
      ]);
      expect(log.entries).toContainEqual(
        expect.objectContaining({
          level: 'error',
          message: 'Failed: unreadable',
          context: expect.objectContaining({ exception: text }),
        }),
      );
      await ranAll(scheduler, clock.travel({ minutes: 1 }));
      expect(runs.count('count')).toBe(2);
      await app.shutdown();
    },
  );

  it.each(UNREADABLE)(
    'a listener of ScheduledTaskStarting that throws $what does not keep the task from running',
    async ({ thrown, text }) => {
      const value = thrown();
      const { scheduler, app, clock, log, runs } = await boot(
        defineSchedule((s) => void s.call(CountRun).everyMinute().name('count')),
        {
          listeners: [
            listen(ScheduledTaskStarting, () => {
              throw value;
            }),
          ],
        },
      );
      const [result] = await ranAll(scheduler, clock.now());

      expect(result!.outcome).toBe('ran');
      expect(runs.count('count')).toBe(1);
      expect(log.entries).toContainEqual(
        expect.objectContaining({ level: 'warn', message: `A listener of ScheduledTaskStarting failed: ${text}` }),
      );
      await app.shutdown();
    },
  );

  it.each([
    {
      event: ScheduledTaskFailed,
      schedule: defineSchedule((s) => void s.call(FailingTask).everyMinute().name('task')),
      outcome: 'failed',
    },
    {
      event: ScheduledTaskFinished,
      schedule: defineSchedule((s) => void s.call(CountRun).everyMinute().name('task')),
      outcome: 'ran',
    },
    {
      event: ScheduledTaskSkipped,
      schedule: defineSchedule(
        (s) =>
          void s
            .call(CountRun)
            .everyMinute()
            .name('task')
            .when(() => false),
      ),
      outcome: 'skipped',
    },
  ])(
    'a listener of $event.name that throws an object without a prototype changes nothing about the run',
    async ({ event, schedule, outcome }) => {
      const value: unknown = Object.create(null);
      const { scheduler, app, clock, log } = await boot(schedule, {
        listeners: [
          listen(event, () => {
            throw value;
          }),
        ],
      });
      const [result] = await ranAll(scheduler, clock.now());

      expect(result!.outcome).toBe(outcome);
      expect(log.entries).toContainEqual(
        expect.objectContaining({ level: 'warn', message: `A listener of ${event.name} failed: an error` }),
      );
      await app.shutdown();
    },
  );

  it('a redactor that throws hides the text of a failure and of a listener error, and the run still ends', async () => {
    const failed: ScheduledTaskFailed[] = [];
    const { scheduler, app, clock, log } = await boot(
      defineSchedule((s) => void s.call(FailingTask).everyMinute().name('failing')),
      {
        listeners: [
          listen(ScheduledTaskFailed, (event) => {
            failed.push(event);
            throw new Error('the pager is down');
          }),
        ],
      },
    );
    const redactor = app.container.make(Redactor);
    const redact = redactor.text.bind(redactor);
    // Only for the two errors: a redactor that fails for every text also drops the line itself.
    const text = vi.spyOn(redactor, 'text').mockImplementation((value) => {
      if (/the report service is down|the pager is down/.test(value)) throw new Error('the pattern failed');

      return redact(value);
    });

    try {
      const [result] = await ranAll(scheduler, clock.now());

      expect(result!.outcome).toBe('failed');
      expect(failed).toHaveLength(1);
      expect(log.entries).toContainEqual(
        expect.objectContaining({ level: 'warn', message: 'A listener of ScheduledTaskFailed failed: [redacted]' }),
      );
      expect(log.entries).toContainEqual(
        expect.objectContaining({
          level: 'error',
          message: 'Failed: failing',
          context: expect.objectContaining({ exception: '[redacted]' }),
        }),
      );
      expect(JSON.stringify(log.entries)).not.toMatch(/the report service is down|the pager is down/);
    } finally {
      text.mockRestore();
    }

    await app.shutdown();
  });

  it("an error whose stand-in cannot be read never shows the original's text", async () => {
    const original = new Error('bad token payload-secret-77');

    showInstead(original, unreadableMessage());
    reported.length = 0;
    const { scheduler, app, clock, log } = await boot(
      defineSchedule((s) => void s.call(throwsValue(original)).everyMinute().name('unreadable')),
      {
        providers: [ReportingProvider],
        listeners: [
          listen(ScheduledTaskFailed, (event) => {
            throw event.error;
          }),
        ],
      },
    );
    const [result] = await ranAll(scheduler, clock.now());

    await app.container.make(ErrorReports).flush();
    expect(result!.outcome).toBe('failed');
    expect(result!.error === original).toBe(true);
    expect(log.entries).toContainEqual(
      expect.objectContaining({ message: 'Failed: unreadable', context: expect.objectContaining({ exception: 'RangeError' }) }),
    );
    expect(log.entries.map((entry) => entry.message)).toContain('A listener of ScheduledTaskFailed failed: RangeError');
    expect(reported).toHaveLength(1);
    expect(JSON.stringify(log.entries)).not.toContain('payload-secret-77');
    expect(JSON.stringify(reported)).not.toContain('payload-secret-77');
    await app.shutdown();
  });

  it.each(UNREADABLE)('the loop of schedule:work ticks on after a tick that rejects with $what', async ({ thrown, text }) => {
    const value = thrown();
    const exceptions: unknown[] = [];
    const log = { error: (_message: string, context: { exception: unknown }) => void exceptions.push(context.exception) };
    const stop = new AbortController();
    let ticks = 0;
    const failing = {
      tick: () => {
        ticks++;

        return Promise.reject(value);
      },
    } as unknown as Scheduler;
    const clock = new TestClock();
    let sleeps = 0;

    await new ScheduleWorker(failing, clock, log as unknown as Logger, new Redactor()).run({
      signal: stop.signal,
      sleep: async (ms) => {
        if (++sleeps > 2) stop.abort();
        clock.travel({ milliseconds: ms });
      },
    });
    expect(ticks).toBe(2);
    expect(exceptions).toEqual([text, text]);
  });
});

describe('the schedule.task channel', () => {
  it('traces each run for its app — with the outcome and the error', async () => {
    const one = await boot(
      defineSchedule((s) => {
        s.call(CountRun).everyMinute().name('count');
        s.call(FailingTask).everyMinute().name('failing');
      }),
    );
    const other = await boot(defineSchedule((s) => void s.call(CountRun).everyMinute().name('count')));
    const ended: ScheduleTaskMessage[] = [];
    const off = channels.subscribe(one.app, 'schedule.task', { end: (message) => void ended.push(message) });

    try {
      await Promise.all((await one.scheduler.tick(one.clock.now())).runs.map((run) => run.done));
      await Promise.all((await other.scheduler.tick(other.clock.now())).runs.map((run) => run.done));
    } finally {
      off();
    }

    expect(ended.map((message) => [message.task, message.outcome, message.reason, message.dueAt]).sort()).toEqual([
      ['count', 'ran', 'due', START],
      ['failing', 'failed', 'due', START],
    ]);
    expect((ended.find((message) => message.task === 'failing')!.error as Error).message).toBe('the report service is down');
    expect(ended.every((message) => message.app === one.app && typeof message.durationMs === 'number')).toBe(true);
    await one.app.shutdown();
    await other.app.shutdown();
  });
});

describe('the schedule.task channel names a task', () => {
  it('by its real name and its display name', async () => {
    const { schedule, app } = await boot(
      defineSchedule((s) => void s.command('fixture:token', ['--token', 't0kenvalue']).everyMinute()),
      { modules: tokenModules },
    );
    const ended: ScheduleTaskMessage[] = [];
    const off = channels.subscribe(app, 'schedule.task', { end: (message) => void ended.push(message) });

    try {
      await schedule.run();
    } finally {
      off();
    }

    expect(ended.map((message) => [message.task, message.displayName])).toEqual([
      ['fixture:token --token t0kenvalue', 'fixture:token --token [redacted]'],
    ]);
    await app.shutdown();
  });
});

describe('s.job()', () => {
  async function withQueue(
    schedule: ModuleDefinition['schedule'],
    extra: { providers?: ServiceProviderClass[]; modules?: ModuleDefinition[]; env?: Record<string, string> } = {},
  ) {
    const dir = tempDir('marmeon-schedule-queue-');
    const booted = await boot(schedule, {
      providers: [EncryptionServiceProvider, DatabaseServiceProvider, QueueServiceProvider, ...(extra.providers ?? [])],
      env: {
        APP_KEY: generateKey(),
        DB_MANAGED: 'false',
        DB_DATABASE: join(dir, 'app.sqlite'),
        QUEUE_DRIVER: 'database',
        CACHE_DRIVER: 'database',
        ...extra.env,
      },
      modules: extra.modules ?? [defineModule({ name: 'jobs', jobs: [StatsJob] })],
    });

    for (const file of [QUEUE_MIGRATION, CACHE_MIGRATION])
      await runMigration(booted.app.container.make(Connections), ((await import(file.href)) as { default: Migration }).default);

    return booted;
  }

  it('queues a scheduled job on the queue its class names, and keeps one waiting job per task', async () => {
    const { scheduler, clock, app } = await withQueue(
      defineSchedule((s) => void s.job(MailStatsJob, { scope: 'all' }).everyMinute()),
      { modules: [defineModule({ name: 'jobs', jobs: [MailStatsJob] })] },
    );
    const queue = app.container.make(Queue);
    const outcomes: string[] = [];

    for (let minute = 0; minute < 3; minute++) {
      for (const run of (await scheduler.tick(clock.now() + minute * MINUTE)).runs)
        outcomes.push((await run.done).skipped ?? 'queued');
    }

    expect(outcomes).toEqual(['queued', 'job-waiting', 'job-waiting']);
    expect(await queue.size('mail')).toBe(1);
    expect(await queue.size('default')).toBe(0);
    await app.shutdown();
  });

  it('masks the name of a task whose job still waits', async () => {
    const { scheduler, clock, app, log } = await withQueue(
      defineSchedule((s) => void s.job(StatsJob, { scope: 'all' }).everyMinute().name('stats marmeon_session=s3ss10nvalue')),
    );

    app.container.make(Redactor).addKeys('marmeon_session');
    for (let minute = 0; minute < 2; minute++)
      await Promise.all((await scheduler.tick(clock.now() + minute * MINUTE)).runs.map((run) => run.done));

    expect(log.entries.map((entry) => entry.message)).toContain(
      'Skipped stats marmeon_session=[redacted]: the job queued last time still waits for a worker',
    );
    await app.shutdown();
  });

  it('workers stopped, due every minute: one waiting job, not one per minute — a new one once a worker took it', async () => {
    const { scheduler, clock, app } = await withQueue(
      defineSchedule((s) => void s.job(StatsJob, { scope: 'all' }).everyMinute()),
    );
    const queue = app.container.make(Queue);
    const outcomes: string[] = [];

    for (let minute = 0; minute < 10; minute++) {
      for (const run of (await scheduler.tick(clock.now() + minute * MINUTE)).runs)
        outcomes.push((await run.done).skipped ?? 'queued');
    }

    expect(outcomes).toEqual(['queued', ...Array<string>(9).fill('job-waiting')]);
    expect(await queue.size()).toBe(1);
    // A worker starts it (unique until processing): the next tick queues the next one.
    await app.container
      .make(QueueConnections)
      .worker('database', 1)
      .run({ queues: ['default'], stopWhenEmpty: true, sleep: 0 });
    expect(await queue.size()).toBe(0);
    for (const run of (await scheduler.tick(clock.now() + 10 * MINUTE)).runs) expect((await run.done).outcome).toBe('ran');
    expect(await queue.size()).toBe(1);
    await app.shutdown();
  });

  it('names a job no module registers when the scheduler starts', async () => {
    const { scheduler, app } = await boot(
      defineSchedule((s) => void s.job(StatsJob, { scope: 'x' }).hourly()),
      {
        providers: [EncryptionServiceProvider, DatabaseServiceProvider, QueueServiceProvider],
        env: { APP_KEY: generateKey(), DB_MANAGED: 'false', DB_DATABASE: ':memory:' },
      },
    );

    await expect(scheduler.checkProcess()).rejects.toThrow(
      'The schedule of module fixture queues StatsJob ("fixture.stats"), which is no module\'s job — add it to jobs: [...] of its module, or no worker can run it.',
    );
    await app.shutdown();
  });

  describe('a job name that belongs to another class', () => {
    const MARK = 'but this app registers that job name for';
    const warned = (text: string) => text.split('\n').filter((line) => line.includes(MARK));
    const full = (task: string, mine: string, job: string, other: string) =>
      `The task "${task}" queues ${mine} ("${job}"), ${MARK} ${other}. The queue of @marmeon/queue refuses ${mine}, so the task's runs fail. Schedule the class the app registers, or a job class of your own (not a subclass of it) with another job name (not under marmeon.), listed in a module's jobs.`;
    const TWO_COPIES = ' Two classes with one name also come from an app that loads two copies of one package: load one.';

    /** The decisive case: the provider registers `PkgJob`; the app schedules a subclass that inherits its name and another class under it. */
    const mismatched = () =>
      defineSchedule((s) => {
        s.job(PkgChildJob, { scope: 'child' }).everyMinute().name('child');
        s.job(PkgOtherJob, { scope: 'other' }).everyMinute().name('other');
        s.call(CountRun).everyMinute().name('count');
      });
    const withPackage = (schedule: ModuleDefinition['schedule'], extra: Parameters<typeof withQueue>[1] = {}) =>
      withQueue(schedule, { modules: [], providers: [providerOfJobs(PkgJob)], ...extra });

    /** What the function says for `tasks` in `app`: the lines it hands to its `warn`. */
    async function said(app: Application, tasks: readonly unknown[]) {
      const lines: string[] = [];

      await warnJobNames(tasks as never, app, (text) => void lines.push(text));

      return lines;
    }

    /** A job task as the scheduler holds it. */
    const jobTask = (name: string, target: unknown, environments?: string[]) => ({
      name,
      definition: { kind: 'job', target, environments },
    });

    /** `schedule:work` as the process runs it: stopped by SIGTERM after its start line — or at once, before the check ends. Waits for `lines` warnings. */
    async function work(
      app: Application,
      options: { lines?: number; early?: boolean; scheduler?: Scheduler; logger?: Logger; stopTimeout?: string } = {},
    ) {
      const out: string[] = [];
      const wanted = options.lines ?? 0;
      let started!: () => void;
      const running = new Promise<void>((resolve) => (started = resolve));
      let seen!: () => void;
      const lines = new Promise<void>((resolve) => (seen = resolve));

      if (wanted === 0) seen();
      const record = (text: unknown) => {
        out.push(String(text));
        if (String(text).includes('Running the schedule every minute')) {
          if (options.early) process.emit('SIGTERM');
          started();
        }

        if (warned(out.join('')).length >= wanted) seen();

        return true;
      };
      const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(record);
      const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(record);

      // The command arms a timer that ends the process after the stop timeout; a test never lets it count down.
      vi.useFakeTimers({ toFake: ['setTimeout'] });
      const command = new ScheduleWorkCommand(
        options.scheduler ?? app.container.make(Scheduler),
        app.container.make(Clock),
        options.logger ?? app.container.make(Logger),
        app.container.make(Redactor),
        app,
      );
      const done = (command as unknown as { handle(input: unknown): Promise<number> }).handle({
        args: [],
        options: { 'stop-timeout': options.stopTimeout ?? '0' },
        output: new Output(),
        root: app.root,
      });

      try {
        await running;
        process.emit('SIGTERM');
        const code = await done;

        await lines;

        return { code, text: out.join('') };
      } finally {
        // A red run must not leave the loop sleeping.
        process.emit('SIGTERM');
        vi.useRealTimers();
        stdout.mockRestore();
        stderr.mockRestore();
      }
    }

    /** `schedule:run` or `schedule:test`: output and exit code. */
    async function once(app: Application, command: 'schedule:run' | 'schedule:test', args: string[] = []) {
      const out: string[] = [];
      const stdout = vi.spyOn(process.stdout, 'write').mockImplementation((text) => (out.push(String(text)), true));
      const stderr = vi.spyOn(process.stderr, 'write').mockImplementation((text) => (out.push(String(text)), true));

      try {
        const Command = app.container.make(CommandRegistry).get(command)!;
        const code = await (app.container.make(Command) as { handle(input: unknown): Promise<number> }).handle({
          args,
          options: {},
          output: new Output(),
          root: app.root,
        });

        return { code, text: out.join('') };
      } finally {
        stdout.mockRestore();
        stderr.mockRestore();
      }
    }

    it(
      'schedule:work prints one line per task at its start, exits 0 and keeps no other line from the scheduler',
      { timeout: 20_000 },
      async () => {
        const { app, log } = await withPackage(mismatched());
        const { code, text } = await work(app, { lines: 2 });

        expect(code).toBe(0);
        expect(text).toContain('Running the schedule every minute: 3 tasks (child, other, count)');
        expect(warned(text)).toHaveLength(2);
        expect(text).toContain(full('child', 'PkgChildJob', 'pkg.sync', 'PkgJob'));
        expect(text).toContain(full('other', 'PkgOtherJob', 'pkg.sync', 'PkgJob'));
        expect(log.entries.some((entry) => entry.message === 'Scheduler stopped')).toBe(true);
        expect(log.entries.filter((entry) => entry.level === 'warn')).toEqual([]);
        await app.shutdown();
      },
    );

    it('schedule:work accepts the longest --stop-timeout, 2073600 seconds', { timeout: 20_000 }, async () => {
      const { app } = await withQueue(defineSchedule((s) => void s.call(CountRun).everyMinute().name('count')));

      expect((await work(app, { stopTimeout: '2073600' })).code).toBe(0);
      await app.shutdown();
    });

    it('a name a module registers for another class warns too — the shape an app has on 1.2.2', { timeout: 20_000 }, async () => {
      class StatsChild extends StatsJob {}
      const { app } = await withQueue(
        defineSchedule((s) => void s.job(StatsChild, { scope: 'x' }).everyMinute().name('stats-child')),
      );
      const { code, text } = await work(app, { lines: 1 });

      expect(code).toBe(0);
      expect(warned(text)).toEqual([expect.stringContaining(full('stats-child', 'StatsChild', 'fixture.stats', 'StatsJob'))]);
      await app.shutdown();
    });

    it('a clean schedule gets no line: a module job and a provider job', async () => {
      const { app } = await withPackage(
        defineSchedule((s) => {
          s.job(PkgJob, { scope: 'all' }).everyMinute().name('pkg');
          s.job(StatsJob, { scope: 'all' }).everyMinute().name('stats');
        }),
        { modules: [defineModule({ name: 'jobs', jobs: [StatsJob] })] },
      );

      expect(await said(app, app.container.make(Scheduler).tasks)).toEqual([]);
      await app.shutdown();
    });

    it('SIGTERM while the check still runs: the command exits 0 and the line still comes', { timeout: 20_000 }, async () => {
      const { app } = await withPackage(mismatched());
      const { code, text } = await work(app, { lines: 2, early: true });

      expect(code).toBe(0);
      expect(warned(text)).toHaveLength(2);
      await app.shutdown();
    });

    it('schedule:work names the tasks of its start line by their display names', async () => {
      const { app } = await boot(
        defineSchedule((s) => void s.command('fixture:token', ['--token', 't0kenvalue']).daily()),
        { modules: tokenModules },
      );
      const { code, text } = await work(app, { early: true });

      expect(code).toBe(0);
      expect(text).toContain('Running the schedule every minute: 1 task (fixture:token --token [redacted]) — in ');
      expect(text).not.toContain('t0kenvalue');
      await app.shutdown();
    });

    it(
      "an app's own scheduler object with a job task: tasks is read once, the command stops at once and exits 0",
      { timeout: 20_000 },
      async () => {
        const { app } = await withPackage(defineSchedule(() => {}));
        let reads = 0;
        const own = {
          checkProcess: async () => {},
          lockWarning: () => undefined,
          get tasks() {
            return reads++ === 0 ? [jobTask('child', PkgChildJob)] : undefined;
          },
          tick: async () => ({ runs: [], held: [] }),
          releaseHeld: async () => {},
          displayName: (task: { name: string }) => task.name,
        } as unknown as Scheduler;
        const { code, text } = await work(app, { scheduler: own, lines: 1, early: true });

        expect(code).toBe(0);
        expect(reads).toBe(1);
        expect(warned(text)).toHaveLength(1);
        await app.shutdown();
      },
    );

    it('reads that throw, or an output that throws, never reach the start: the next task still gets its line', async () => {
      const { app } = await withPackage(defineSchedule(() => {}));
      const throws = () => {
        throw new Error('no');
      };

      await expect(warnJobNames({ filter: throws } as never, app, () => {})).resolves.toBeUndefined();
      await expect(
        warnJobNames([jobTask('a', PkgChildJob)] as never, { container: { make: throws, has: throws } } as never, () => {}),
      ).resolves.toBeUndefined();
      const broken = {
        name: 'broken',
        definition: {
          kind: 'job',
          target: PkgChildJob,
          get environments(): never {
            throw new Error('no environments');
          },
        },
      };

      expect(await said(app, [broken, jobTask('child', PkgChildJob)])).toEqual([
        full('child', 'PkgChildJob', 'pkg.sync', 'PkgJob'),
      ]);
      let calls = 0;

      await expect(
        warnJobNames([jobTask('child', PkgChildJob), jobTask('other', PkgOtherJob)] as never, app, () => {
          calls++;
          throw new Error('the output is closed');
        }),
      ).resolves.toBeUndefined();
      expect(calls).toBe(2);
      await app.shutdown();
    });

    it('a registry without has, an app without the queue, and a job the app does not know: no line, no throw', async () => {
      const { app } = await withPackage(defineSchedule(() => {}));
      const registry = { get: () => PkgJob };
      const fake = { has: () => true, make: (token: unknown) => (token === ScheduleConfig ? { environment: 'test' } : registry) };

      await expect(
        warnJobNames([jobTask('child', PkgChildJob)] as never, { container: fake } as never, () => assert.fail('no line')),
      ).resolves.toBeUndefined();
      const bare = await boot(defineSchedule((s) => void s.job(PkgChildJob, { scope: 'x' }).everyMinute().name('child')));

      expect(await said(bare.app, bare.scheduler.tasks)).toEqual([]);
      await bare.app.shutdown();
      expect(await said(app, [jobTask('unknown', StatsJob)])).toEqual([]);
      await app.shutdown();
    });

    it(
      'a logger whose warn rejects sees no call from the new line, and nothing is left unhandled',
      { timeout: 20_000 },
      async () => {
        const { app, log } = await withPackage(mismatched());
        const unhandled: unknown[] = [];
        const onUnhandled = (reason: unknown) => void unhandled.push(reason);

        process.on('unhandledRejection', onUnhandled);
        const calls: string[] = [];
        const rejecting: Logger = {
          debug: () => {},
          info: () => {},
          warn: (message: string) => (calls.push(message), Promise.reject(new Error('the transport is down')) as never),
          error: () => {},
          child: () => rejecting,
        };

        try {
          const { code, text } = await work(app, { lines: 2, logger: rejecting });

          expect(code).toBe(0);
          expect(warned(text)).toHaveLength(2);
          await new Promise<void>((resolve) => setImmediate(resolve));
        } finally {
          process.off('unhandledRejection', onUnhandled);
        }

        expect(calls).toEqual([]);
        expect(log.entries.filter((entry) => entry.level === 'warn')).toEqual([]);
        expect(unhandled).toEqual([]);
        await app.shutdown();
      },
    );

    it.each(['schedule:run', 'schedule:test'] as const)(
      '%s prints no line: the failed run is reported and the exit code is 1',
      async (command) => {
        const { app } = await withPackage(mismatched());
        const { code, text } = await once(app, command, command === 'schedule:test' ? ['child'] : []);

        expect(code).toBe(1);
        expect(text).toContain('child: failed:');
        expect(warned(text)).toEqual([]);
        if (command === 'schedule:run') expect(text).toContain('count: ran');
        await app.shutdown();
      },
    );

    it("the failed run says what the line says, in the queue's words", async () => {
      const { app, scheduler, clock, runs } = await withPackage(mismatched());

      await expect(scheduler.checkProcess()).resolves.toBeUndefined();
      const results = await Promise.all((await scheduler.tick(clock.now())).runs.map((tick) => tick.done));

      expect(results.map((result) => [result.task, result.outcome]).sort()).toEqual([
        ['child', 'failed'],
        ['count', 'ran'],
        ['other', 'failed'],
      ]);
      expect((results.find((result) => result.task === 'child')!.error as Error).message).toBe(
        'PkgChildJob is named "pkg.sync", but that name belongs to PkgJob in this app\'s jobs.',
      );
      expect(runs.count('count')).toBe(1);
      await app.shutdown();
    });

    it('names that cannot be shown: empty, a Symbol, a method, a getter that throws, both unnamed', async () => {
      const variant = (define: (job: JobClass) => void) => {
        const job = class {
          static readonly job = 'pkg.sync';
          static readonly schema = v.object({ scope: v.string() });
          handle() {}
        };

        define(job);

        return job;
      };
      const { app } = await withPackage(defineSchedule(() => {}));
      const table: [string, JobClass][] = [
        ['empty', variant((job) => Object.defineProperty(job, 'name', { value: '' }))],
        ['symbol', variant((job) => Object.defineProperty(job, 'name', { value: Symbol('sym') }))],
        ['method', variant((job) => Object.defineProperty(job, 'name', { value() {} }))],
        [
          'getter',
          variant((job) =>
            Object.defineProperty(job, 'name', {
              get() {
                throw new Error('no name');
              },
            }),
          ),
        ],
      ];

      for (const [, job] of table)
        expect(await said(app, [jobTask('t', job)]), String(table.findIndex(([, other]) => other === job))).toEqual([
          full('t', '(unnamed class)', 'pkg.sync', 'PkgJob'),
        ]);
      await app.shutdown();
      const unnamed = variant((job) => Object.defineProperty(job, 'name', { value: '' }));
      const both = await withQueue(
        defineSchedule(() => {}),
        { modules: [], providers: [providerOfJobs(unnamed)] },
      );

      expect(
        await said(both.app, [
          jobTask(
            't',
            variant((job) => Object.defineProperty(job, 'name', { value: '' })),
          ),
        ]),
      ).toEqual([full('t', '(unnamed class)', 'pkg.sync', 'another class') + TWO_COPIES]);
      await both.app.shutdown();
    });

    it('two copies of one class: the line says "another class" and names the two copies', async () => {
      const copy = class PkgJob {
        static readonly job = 'pkg.sync';
        static readonly schema = v.object({ scope: v.string() });
        handle() {}
      };
      const { app } = await withPackage(defineSchedule(() => {}));

      expect(await said(app, [jobTask('copy', copy)])).toEqual([
        full('copy', 'PkgJob', 'pkg.sync', 'another class') + TWO_COPIES,
      ]);
      await app.shutdown();
    });

    it('the line holds neither the secret of a task name nor a control character', { timeout: 20_000 }, async () => {
      const { app } = await withPackage(
        defineSchedule(
          (s) => void s.job(PkgChildJob, { scope: 'x' }).everyMinute().name('esc\nape Cookie: a=1; marmeon_session=s3ss10nvalue'),
        ),
      );

      app.container.make(Redactor).addKeys('marmeon_session');
      const { text } = await work(app, { lines: 1 });

      expect(text).not.toContain('s3ss10nvalue');
      expect(warned(text)).toHaveLength(1);
      expect(text).toContain('The task "esc\\nape Cookie: [redacted]; marmeon_session=[redacted]" queues PkgChildJob');
      await app.shutdown();
    });

    it('a task of another environment gets no line; an unknown name there is refused as before', async () => {
      const elsewhere = await withPackage(
        defineSchedule((s) => void s.job(PkgOtherJob, { scope: 'x' }).everyMinute().environments('production').name('prod-only')),
      );

      expect(await said(elsewhere.app, elsewhere.scheduler.tasks)).toEqual([]);
      await expect(elsewhere.scheduler.checkProcess()).resolves.toBeUndefined();
      await elsewhere.app.shutdown();
      const unknown = await withPackage(
        defineSchedule((s) => void s.job(StatsJob, { scope: 'x' }).everyMinute().environments('production').name('prod-only')),
      );

      await expect(unknown.scheduler.checkProcess()).rejects.toThrow(
        'The schedule of module fixture queues StatsJob ("fixture.stats"), which is no module\'s job — add it to jobs: [...] of its module, or no worker can run it.',
      );
      await unknown.app.shutdown();
    });

    it(
      'a task limited to the own environment warns; a production app warns for production, not for local',
      { timeout: 20_000 },
      async () => {
        const mine = await withPackage(defineSchedule(() => {}));
        const environment = mine.app.container.make(ScheduleConfig).environment;

        expect(
          await said(mine.app, [
            jobTask('here', PkgChildJob, [environment]),
            jobTask('there', PkgChildJob, [`not-${environment}`]),
          ]),
        ).toEqual([full('here', 'PkgChildJob', 'pkg.sync', 'PkgJob')]);
        await mine.app.shutdown();
        const production = await withPackage(
          defineSchedule((s) => {
            s.job(PkgChildJob, { scope: 'p' }).everyMinute().environments('production').name('for-production');
            s.job(PkgChildJob, { scope: 'l' }).everyMinute().environments('local').name('for-local');
          }),
          { env: { NODE_ENV: 'production' } },
        );

        expect(await said(production.app, production.scheduler.tasks)).toEqual([
          full('for-production', 'PkgChildJob', 'pkg.sync', 'PkgJob'),
        ]);
        await production.app.shutdown();
      },
    );

    it('command and call tasks only: the queue is neither read nor made', async () => {
      const { app } = await withPackage(defineSchedule(() => {}));
      let touched = 0;
      const counting = { container: { make: () => touched++, has: () => touched++ } };

      await expect(
        warnJobNames(
          [
            { name: 'c', definition: { kind: 'command', target: 'x' } },
            { name: 'k', definition: { kind: 'call', target: CountRun } },
          ] as never,
          counting as never,
          () => assert.fail('no line'),
        ),
      ).resolves.toBeUndefined();
      expect(touched).toBe(0);
      await app.shutdown();
    });

    it('a check that never settles does not hold up the start: SIGTERM still exits 0', { timeout: 20_000 }, async () => {
      const { app } = await withPackage(mismatched());

      check.neverSettle = true;
      try {
        const { code, text } = await work(app);

        expect(code).toBe(0);
        expect(warned(text)).toEqual([]);
      } finally {
        check.neverSettle = false;
      }

      await app.shutdown();
    });

    it('a clean schedule prints no line at command level once the check has ended', { timeout: 20_000 }, async () => {
      const { app } = await withPackage(defineSchedule((s) => void s.job(PkgJob, { scope: 'all' }).everyMinute().name('pkg')));

      check.kept.length = 0;
      const { code, text } = await work(app);

      await Promise.all(check.kept);
      expect(code).toBe(0);
      expect(check.kept).toHaveLength(1);
      expect(warned(text)).toEqual([]);
      await app.shutdown();
    });

    it('an unknown name still refuses the start, with the text it had', async () => {
      const { app, scheduler } = await withPackage(defineSchedule((s) => void s.job(StatsJob, { scope: 'x' }).everyMinute()));

      await expect(scheduler.checkProcess()).rejects.toThrow(
        'The schedule of module fixture queues StatsJob ("fixture.stats"), which is no module\'s job — add it to jobs: [...] of its module, or no worker can run it.',
      );
      await app.shutdown();
    });

    it("the advice works: the registered class, or a class of your own with another name in a module's jobs", async () => {
      class OwnJob {
        static readonly job = 'app.sync';
        static readonly schema = v.object({ scope: v.string() });
        handle(_payload: JobPayload<typeof OwnJob>) {}
      }
      const { app, scheduler, clock } = await withPackage(
        defineSchedule((s) => {
          s.job(PkgJob, { scope: 'registered' }).everyMinute().name('registered');
          s.job(OwnJob, { scope: 'own' }).everyMinute().name('own');
        }),
        { modules: [defineModule({ name: 'own', jobs: [OwnJob] })] },
      );

      await expect(scheduler.checkProcess()).resolves.toBeUndefined();
      expect(await said(app, scheduler.tasks)).toEqual([]);
      const results = await Promise.all((await scheduler.tick(clock.now())).runs.map((tick) => tick.done));

      expect(results.map((result) => [result.task, result.outcome]).sort()).toEqual([
        ['own', 'ran'],
        ['registered', 'ran'],
      ]);
      expect(await app.container.make(Queue).size()).toBe(2);
      await app.shutdown();
    });
  });
});

describe('the provider', () => {
  it('adds the schedule:* commands — and marmeon dev runs schedule:work only when the app schedules something', async () => {
    const some = await boot(defineSchedule((s) => void s.call(CountRun).hourly()));

    expect(
      some.app.container
        .make(CommandRegistry)
        .all()
        .map((command) => command.command),
    ).toEqual(expect.arrayContaining(['schedule:work', 'schedule:run', 'schedule:list', 'schedule:test']));
    expect(some.app.container.make(DevProcesses).all()).toEqual([
      { name: 'schedule', args: ['schedule:work', '--stop-timeout=5'] },
    ]);
    await some.app.shutdown();
    const none = await boot(defineSchedule(() => {}));

    expect(none.app.container.make(DevProcesses).all()).toEqual([]);
    await none.app.shutdown();
  });

  it('lists the schedule:* commands while the app only registers (marmeon build)', async () => {
    const built = await createApplication(
      {
        root: import.meta.dirname,
        discover: false,
        providers: [CliServiceProvider, SchedulerServiceProvider],
      },
      { phase: 'build', env: { NODE_ENV: 'test', CACHE_DRIVER: 'memory' } },
    );

    expect(
      built.container
        .make(CommandRegistry)
        .all()
        .map((command) => command.command),
    ).toEqual(expect.arrayContaining(['schedule:work', 'schedule:run', 'schedule:list', 'schedule:test']));
  });
});

describe('a schedule set up wrongly', () => {
  it('fails the start: no frequency, two tasks with one name, an invalid expression or time zone', async () => {
    await expect(boot(defineSchedule((s) => void s.call(CountRun)))).rejects.toThrow(
      '[marmeon:Q5] The task "CountRun" (schedule of module fixture) has no frequency — add one: .daily(), .everyFifteenMinutes(), .cron(\'…\').',
    );
    await expect(boot(defineSchedule((s) => (s.call(CountRun).daily(), void s.call(CountRun).hourly())))).rejects.toThrow(
      'Two scheduled tasks are named "CountRun" (modules fixture and fixture) — the name keys their locks: give one a name of its own with .name(\'…\').',
    );
    await expect(boot(defineSchedule((s) => void s.call(CountRun).cron('*/5 25 * * *')))).rejects.toThrow(
      'The task "CountRun" (schedule of module fixture): Invalid cron expression "*/5 25 * * *": the hour field "25" has 25, outside 0–23.',
    );
    await expect(boot(defineSchedule((s) => void s.call(CountRun).daily().timeZone('Europe/Berln')))).rejects.toThrow(
      '"Europe/Berln" is not a time zone',
    );
    await expect(
      boot(
        defineSchedule(
          (s) =>
            void s
              .call(CountRun)
              .daily()
              .at('24:00' as string),
        ),
      ),
    ).rejects.toThrow('at(): "24:00" is not a time of day — use HH:MM, like \'03:10\'');
    await expect(
      boot(
        defineSchedule(() => {}),
        { env: { SCHEDULE_TIMEZONE: 'Mars/Olympus' } },
      ),
    ).rejects.toThrow(/SCHEDULE_TIMEZONE/);
  });

  it('masks the arguments of a command in the errors of a schedule set up wrongly', async () => {
    const command = (frequency: (task: UnscheduledTask<'command'>) => void) =>
      defineSchedule((s) => frequency(s.command('fixture:prune', ['--token', 't0kenvalue'])));
    const where = 'The task "fixture:prune --token [redacted]" (schedule of module fixture)';

    await expect(boot(command(() => {}))).rejects.toThrow(
      `[marmeon:Q5] ${where} has no frequency — add one: .daily(), .everyFifteenMinutes(), .cron('…').`,
    );
    await expect(boot(command((task) => void task.cron('*/5 25 * * *')))).rejects.toThrow(
      `${where}: Invalid cron expression "*/5 25 * * *": the hour field "25" has 25, outside 0–23.`,
    );
    await expect(boot(command((task) => void task.daily().timeZone('Europe/Berln')))).rejects.toThrow(where);
    await expect(
      boot(
        defineSchedule((s) => {
          for (let i = 0; i < 2; i++) s.command('fixture:prune', ['--token', 't0kenvalue']).daily();
        }),
      ),
    ).rejects.toThrow(
      'Two scheduled tasks are named "fixture:prune --token [redacted]" (modules fixture and fixture) — the name keys their locks',
    );
  });

  it('masks the arguments of a command the app does not have, at the check and in the run', async () => {
    const { scheduler, schedule, app } = await boot(
      defineSchedule((s) => void s.command('nosuch --token t0kenvalue').everyMinute()),
    );

    await expect(scheduler.checkProcess()).rejects.toThrow(
      'runs the command "nosuch --token [redacted]", which the app does not have.',
    );
    const [result] = await schedule.run();

    expect((result!.error as Error).message).toBe('The command "nosuch --token [redacted]" does not exist.');
    await app.shutdown();
  });

  it('masks a secret in the asked name when the app schedules nothing', async () => {
    const { scheduler, app } = await boot(defineSchedule(() => {}));

    expect(() => scheduler.task('import --token t0kenvalue')).toThrow(
      `[marmeon:Q5] There is no scheduled task "import --token [redacted]" — the app's modules schedule none.`,
    );
    await app.shutdown();
  });

  it('names an unknown command when the scheduler starts — with the closest one', async () => {
    const { scheduler, app } = await boot(defineSchedule((s) => void s.command('fixture:prnue').daily()));

    await expect(scheduler.checkProcess()).rejects.toThrow(
      'The schedule of module fixture runs the command "fixture:prnue", which the app does not have. Did you mean "fixture:prune"?',
    );
    await app.shutdown();
  });

  it('says how to add the cache or the queue when the scheduler starts without one', async () => {
    const noCache = await createApplication(
      {
        root: import.meta.dirname,
        discover: false,
        providers: [CliServiceProvider, SchedulerServiceProvider],
        modules: [defineModule({ name: 'fixture', schedule: defineSchedule((s) => void s.call(CountRun).everyMinute()) })],
      },
      { env: { NODE_ENV: 'test' } },
    );

    await expect(noCache.container.make(Scheduler).checkProcess()).rejects.toThrow(
      "[marmeon:Q5] The scheduler keeps its locks and its last tick in the app's cache — register the CacheServiceProvider of @marmeon/cache (add it to the app: marmeon add cache).",
    );
    await noCache.shutdown();
    const { scheduler, app } = await boot(defineSchedule((s) => void s.job(StatsJob, { scope: 'x' }).everyMinute()));

    await expect(scheduler.checkProcess()).rejects.toThrow(
      '[marmeon:Q5] s.job() queues jobs — register the QueueServiceProvider of @marmeon/queue (add it to the app: marmeon add queue).',
    );
    await app.shutdown();
  });

  it('does not ask for a command limited to other environments — its package may be a dev dependency (devtools:prune)', async () => {
    const elsewhere = await boot(
      defineSchedule((s) => void s.command('devtools:prune').hourly().environments('local')),
      { env: { NODE_ENV: 'production' } },
    );

    await expect(elsewhere.scheduler.checkProcess()).resolves.toBeUndefined();
    await elsewhere.app.shutdown();
    const here = await boot(
      defineSchedule((s) => void s.command('devtools:prune').hourly().environments('local')),
      { env: { NODE_ENV: 'development' } },
    );

    await expect(here.scheduler.checkProcess()).rejects.toThrow(
      'runs the command "devtools:prune", which the app does not have.',
    );
    await here.app.shutdown();
  });

  it('counts a missing NODE_ENV as production for environments() — protected like production', async () => {
    const schedule = defineSchedule((s) => {
      s.call(CountRun).hourly().environments('production').name('production-only');
      s.call(CountRun).hourly().environments('local').name('local-only');
    });
    const unset = await boot(schedule, { env: { NODE_ENV: '' } });

    expect(unset.schedule.due('2026-10-05T11:00:00Z')).toEqual(['production-only']);
    await unset.app.shutdown();
  });

  it("selects the tasks by APP_ENV: a staging server runs its staging tasks and leaves production's out", async () => {
    const schedule = defineSchedule((s) => {
      s.call(CountRun).hourly().environments('production').name('production-only');
      s.call(CountRun).hourly().environments('staging').name('staging-only');
      s.call(CountRun).hourly().environments('staging', 'production').name('both');
      s.call(CountRun).hourly().environments('local').name('local-only');
    });
    const at = '2026-10-05T11:00:00Z';
    const staging = await boot(schedule, { env: { NODE_ENV: 'production', APP_ENV: 'staging' } });

    expect(staging.schedule.due(at), 'NODE_ENV=production APP_ENV=staging').toEqual(['staging-only', 'both']);
    await staging.app.shutdown();
    const production = await boot(schedule, { env: { NODE_ENV: 'production' } });

    expect(production.schedule.due(at), 'NODE_ENV=production (APP_ENV production by default)').toEqual([
      'production-only',
      'both',
    ]);
    await production.app.shutdown();
    const development = await boot(schedule, { env: { NODE_ENV: 'development' } });

    expect(development.schedule.due(at), 'NODE_ENV=development (APP_ENV local by default)').toEqual(['local-only']);
    await development.app.shutdown();
  });
});

describe('schedule:list --json', () => {
  afterEach(() => vi.restoreAllMocks());

  async function list(schedule: ModuleDefinition['schedule'], options: Record<string, boolean>, shared = false) {
    const { app } = await boot(
      schedule,
      shared ? { providers: [DatabaseServiceProvider], env: { CACHE_DRIVER: 'database', DB_DATABASE: ':memory:' } } : {},
    );
    const stdout: string[] = [];
    const stderr: string[] = [];

    vi.spyOn(process.stdout, 'write').mockImplementation((text) => (stdout.push(String(text)), true));
    vi.spyOn(process.stderr, 'write').mockImplementation((text) => (stderr.push(String(text)), true));
    const List = app.container.make(CommandRegistry).get('schedule:list')!;
    const code = (app.container.make(List) as { handle(input: unknown): number }).handle({
      args: [],
      options,
      output: new Output(),
      root: app.root,
    });

    vi.restoreAllMocks();
    await app.shutdown();

    return { code, stdout: stdout.join(''), stderr: stderr.join('') };
  }

  const tasks = defineSchedule((s) => {
    s.call(CountRun).everyMinute().name('plain');
    s.call(CountRun)
      .daily()
      .at('03:10')
      .timeZone('Europe/Berlin')
      .name('berlin')
      .description('Rebuilds the night report')
      .onOneServer()
      .withoutOverlapping({ expiresAfter: { minutes: 30 } })
      .catchUp('skip')
      .environments('production', 'local')
      .when(() => true);
    s.call(CountRun).cron('0 0 30 2 *').name('never');
    s.job(StatsJob, { scope: 'all' }).hourly().name('stats');
    s.command('fixture:prune', ['--days=30']).daily().name('prune');
  });

  it('prints one document that pins every field of every variant, in the stored format', async () => {
    const { code, stdout, stderr } = await list(tasks, { json: true }, true);

    expect(code).toBe(0);
    expect(stderr).toBe('');
    expect(stdout.endsWith('\n')).toBe(true);
    const document = JSON.parse(stdout) as Record<string, unknown>;

    expect(Object.keys(document)[0]).toBe('format');
    const fixture = JSON.parse(
      readFileSync(new URL('./__fixtures__/formats/cli-schedule-list/v2.json', import.meta.url), 'utf8'),
    );

    expect(document).toMatchObject(fixture);
    // toMatchObject ignores extra keys: the lists and the options of each task are exactly these.
    expect((document.tasks as Record<string, unknown>[]).map((task) => Object.keys(task))).toEqual(
      Array(5).fill(['name', 'expression', 'timeZone', 'next', 'does', 'description', 'options']),
    );
    expect((document.tasks as { options: object }[]).map((task) => Object.keys(task.options))).toEqual(
      Array(5).fill(['oneServer', 'overlapSeconds', 'catchUp', 'environments', 'filtered']),
    );
  });

  it('keeps every older format in the directory: version 1 named the lock in minutes and had no description', () => {
    const directory = new URL('./__fixtures__/formats/cli-schedule-list/', import.meta.url);

    expect(readdirSync(directory).sort()).toEqual(['v1.json', 'v2.json']);
    const v1 = JSON.parse(readFileSync(new URL('v1.json', directory), 'utf8')) as {
      format: number;
      tasks: { description?: unknown; options: Record<string, unknown> }[];
    };

    expect(v1.format).toBe(1);
    expect(v1.tasks.map((task) => Object.keys(task.options)[1])).toEqual(Array(5).fill('overlapMinutes'));
    expect(v1.tasks.some((task) => 'description' in task)).toBe(false);
    // Version 1 reads as version 2: minutes become seconds, and a missing description reads as null.
    const v2 = JSON.parse(readFileSync(new URL('v2.json', directory), 'utf8')) as {
      tasks: { description: string | null; options: Record<string, unknown> }[];
    };
    const asV2 = v1.tasks.map((task) =>
      task.options.overlapMinutes === null ? null : (task.options.overlapMinutes as number) * 60,
    );

    expect(asV2).toEqual(v2.tasks.map((task) => task.options.overlapSeconds));
  });

  it('shows .description() under the task in the table', async () => {
    const table = await list(tasks, {}, true);
    const lines = table.stdout.split('\n');
    const berlin = lines.findIndex((line) => line.startsWith('berlin'));

    expect(lines[berlin + 1]).toMatch(/^ {2}Rebuilds the night report\s*$/);
    expect(lines.filter((line) => line.includes('Rebuilds the night report'))).toHaveLength(1);
    // The note is outside the columns: a long description does not widen the Task column.
    expect(lines.find((line) => line.startsWith('plain'))).toMatch(/^plain {3}\* \* \* \* \*/);
  });

  it('puts the lock warning in warnings, and keeps it off stdout apart from that', async () => {
    const { stdout, stderr } = await list(
      defineSchedule((s) => void s.call(CountRun).everyMinute().name('count').withoutOverlapping()),
      { json: true },
    );

    expect(JSON.parse(stdout).warnings).toEqual([expect.stringContaining('withoutOverlapping() locks in CACHE_DRIVER=memory')]);
    expect(stderr).toBe('');
  });

  it('prints an empty list as a document, and the table without --json', async () => {
    const empty = await list(
      defineSchedule(() => {}),
      { json: true },
    );

    expect(JSON.parse(empty.stdout)).toEqual({ format: 2, tasks: [], warnings: [] });
    const table = await list(tasks, {}, true);

    expect(table.stdout).toMatch(/^Task\s+Schedule\s+Next run/);
    expect(table.stdout).toContain('one server, no overlap, no catch-up, only production/local, filtered');
  });
});

describe('schedule:list masks secrets', () => {
  afterEach(() => vi.restoreAllMocks());

  it('shows no job payload value or command argument the redactor knows, in the table or the document', async () => {
    const { app } = await boot(
      defineSchedule((s) => {
        s.job(StatsJob, { scope: 'all', apiKey: 'geheim' } as never).hourly();
        s.command('fixture:prune', ['--password=geheim']).daily();
      }),
    );
    const List = app.container.make(CommandRegistry).get('schedule:list')!;

    for (const options of [{ json: true }, {}]) {
      const stdout: string[] = [];

      vi.spyOn(process.stdout, 'write').mockImplementation((text) => (stdout.push(String(text)), true));
      (app.container.make(List) as { handle(input: unknown): number }).handle({
        args: [],
        options,
        output: new Output(),
        root: app.root,
      });
      vi.restoreAllMocks();
      expect(stdout.join(''), JSON.stringify(options)).not.toContain('geheim');
      expect(stdout.join('')).toContain('fixture.stats');
    }

    await app.shutdown();
  });
});

describe('s.job() next to a job named <job>:schedule', () => {
  class ReportsJob {
    static readonly job = 'reports';
    static readonly schema = v.object({});
    handle() {}
  }
  class ReportsScheduleJob {
    static readonly job = 'reports:schedule';
    static readonly schema = v.object({});
    handle() {}
  }

  class PickyJob {
    static readonly job = 'picky';
    static readonly schema = v.object({ n: v.number() });
    handle() {}
  }

  async function withJobs(
    jobs: JobClass[],
    schedule: ModuleDefinition['schedule'] = defineSchedule((s) => void s.job(ReportsJob).everyMinute().name('reports-task')),
    driver = 'database',
  ) {
    const dir = tempDir('marmeon-schedule-queue-');
    const booted = await boot(schedule, {
      providers: [EncryptionServiceProvider, DatabaseServiceProvider, QueueServiceProvider],
      env: {
        APP_KEY: generateKey(),
        DB_MANAGED: 'false',
        DB_DATABASE: join(dir, 'app.sqlite'),
        QUEUE_DRIVER: driver,
        CACHE_DRIVER: 'database',
      },
      modules: [defineModule({ name: 'jobs', jobs })],
    });

    for (const file of [QUEUE_MIGRATION, CACHE_MIGRATION])
      await runMigration(booted.app.container.make(Connections), ((await import(file.href)) as { default: Migration }).default);

    return booted;
  }

  it('masks a secret of a hand-written task name in the key clash error', async () => {
    const { scheduler, clock, app } = await withJobs(
      [ReportsJob, ReportsScheduleJob],
      defineSchedule((s) => void s.job(ReportsJob).everyMinute().name('sync password=h4ndvalue')),
    );
    const [run] = (await scheduler.tick(clock.now())).runs;
    const { error } = await run!.done;

    expect((error as Error).message).toContain('The task "sync password=[redacted]" queues the job "reports"');
    expect((error as Error).message).not.toContain('h4ndvalue');
    await app.shutdown();
  });

  it('fails the tick with a ScheduleError that names the task and the job, and not the key', async () => {
    const { scheduler, clock, app } = await withJobs([ReportsJob, ReportsScheduleJob]);
    const [run] = (await scheduler.tick(clock.now())).runs;
    const result = await run!.done;

    expect(result).toMatchObject({ task: 'reports-task', outcome: 'failed' });
    expect(result.error).toBeInstanceOf(ScheduleError);
    expect((result.error as Error).message).toBe(
      '[marmeon:Q5] The task "reports-task" queues the job "reports", but the app registers a job named "reports:schedule", and the unique key of a scheduled job starts with "schedule:", so both name one lock. Rename "reports:schedule" so it does not begin with "reports:". See docs/queues.md#unique-jobs.',
    );
    expect((result.error as Error).message).not.toContain('schedule:reports-task');
    expect(await app.container.make(Queue).size()).toBe(0);
    await app.shutdown();
  });

  describe('on the sync connection, where the dispatch also runs the job', () => {
    class ReportsDailyJob {
      static readonly job = 'reports:daily';
      static readonly schema = v.object({});
      handle() {}
    }
    class OverlapJob {
      static readonly job = 'reports';
      static readonly schema = v.object({});
      static readonly middleware = [withoutOverlapping('daily:7')];
      handle() {}
    }
    class NestingJob {
      static readonly job = 'nesting';
      static readonly schema = v.object({});
      static readonly inject = [Queue];
      readonly #queue: Queue;
      constructor(queue: Queue) {
        this.#queue = queue;
      }

      async handle() {
        await this.#queue.dispatch(ReportsJob, {}, { unique: 'daily:7' });
      }
    }

    // Dispatches `target` with the unique key it is given, from inside the scheduled job.
    const dispatching = (name: string, target: JobClass, unique: string) =>
      class {
        static readonly job = name;
        static readonly schema = v.object({});
        static readonly inject = [Queue];
        readonly #queue: Queue;
        constructor(queue: Queue) {
          this.#queue = queue;
        }

        async handle() {
          await this.#queue.dispatch(target, {}, { unique });
        }
      };

    async function withSync(jobs: JobClass[], target: JobClass, name: string) {
      const booted = await withJobs(
        jobs,
        defineSchedule((s) => void s.job(target).everyMinute().name(name)),
        'sync',
      );
      const [run] = (await booted.scheduler.tick(booted.clock.now())).runs;

      return { ...booted, result: await run!.done };
    }

    it('keeps the JobKeyLockError of a withoutOverlapping() key instead of blaming the unique key of the schedule', async () => {
      const { result, app } = await withSync([OverlapJob, ReportsDailyJob], OverlapJob, 'reports-task');

      expect(result.outcome).toBe('failed');
      expect(result.error).not.toBeInstanceOf(ScheduleError);
      expect(result.error).toMatchObject({
        name: 'JobKeyLockError',
        job: 'reports',
        other: 'reports:daily',
        key: 'daily:7',
        kind: 'overlap',
      });
      await app.shutdown();
    });

    // The conversion needs all of: the key is the schedule's, the job is the scheduled one, and the kind is `unique`. The kind clause
    // has no test of its own: a key that starts with `schedule:` and meets a lock is refused by the outer dispatch before the job runs,
    // so no `overlap` refusal of the scheduled job reaches the catch; the clause stays as a guard.
    it('keeps the error when the scheduled job dispatches a job of its own name with another unique key (the key clause)', async () => {
      const Self = dispatching('reports', ReportsJob, 'daily:7');
      const { result, app } = await withSync([Self, ReportsDailyJob], Self, 'reports-task');

      expect(result.outcome).toBe('failed');
      expect(result.error).not.toBeInstanceOf(ScheduleError);
      expect(result.error).toMatchObject({
        name: 'JobKeyLockError',
        job: 'reports',
        other: 'reports:daily',
        key: 'daily:7',
        kind: 'unique',
      });
      await app.shutdown();
    });

    it('keeps the error when another job is refused with the schedule key of the task (the job clause)', async () => {
      const Outer = dispatching('nesting', ReportsJob, 'schedule:nesting-task');
      const { result, app } = await withSync([Outer, ReportsJob, ReportsScheduleJob], Outer, 'nesting-task');

      expect(result.outcome).toBe('failed');
      expect(result.error).not.toBeInstanceOf(ScheduleError);
      expect(result.error).toMatchObject({
        name: 'JobKeyLockError',
        job: 'reports',
        other: 'reports:schedule',
        key: 'schedule:nesting-task',
        kind: 'unique',
      });
      await app.shutdown();
    });

    it('keeps a thrown value whose class cannot be asked: the run fails with it, not with another error', async () => {
      const { proxy, revoke } = Proxy.revocable({}, {});

      revoke();
      class RevokedJob {
        static readonly job = 'revoking';
        static readonly schema = v.object({});
        handle(): never {
          throw proxy;
        }
      }
      const { result, app } = await withSync([RevokedJob], RevokedJob, 'revoking-task');

      expect(result.outcome).toBe('failed');
      expect(result.error === proxy).toBe(true);
      await app.shutdown();
    });

    it('keeps the JobKeyLockError of a job dispatched from inside the scheduled job', async () => {
      const { result, app } = await withSync([NestingJob, ReportsJob, ReportsDailyJob], NestingJob, 'nesting-task');

      expect(result.outcome).toBe('failed');
      expect(result.error).not.toBeInstanceOf(ScheduleError);
      expect(result.error).toMatchObject({
        name: 'JobKeyLockError',
        job: 'reports',
        other: 'reports:daily',
        key: 'daily:7',
        kind: 'unique',
      });
      await app.shutdown();
    });
  });

  it('keeps the own error of a dispatch that fails for another reason: a QueueError, not a ScheduleError', async () => {
    const { scheduler, clock, app } = await withJobs(
      [ReportsJob, ReportsScheduleJob, PickyJob],
      defineSchedule(
        (s) =>
          void s
            .job(PickyJob, {} as never)
            .everyMinute()
            .name('picky-task'),
      ),
    );
    const [run] = (await scheduler.tick(clock.now())).runs;
    const result = await run!.done;

    expect(result.outcome).toBe('failed');
    expect(result.error).not.toBeInstanceOf(ScheduleError);
    expect(result.error).toBeInstanceOf((await import('@marmeon/queue')).QueueError);
    expect(result.error).toMatchObject({ name: 'JobPayloadError' });
    await app.shutdown();
  });

  it('still queues the job when no job is named <job>:schedule', async () => {
    const { scheduler, clock, app } = await withJobs([ReportsJob]);
    const [run] = (await scheduler.tick(clock.now())).runs;

    expect((await run!.done).outcome).toBe('ran');
    expect(await app.container.make(Queue).size()).toBe(1);
    await app.shutdown();
  });
});

describe('a task that lets the error of an encrypted sync job through', () => {
  const VALUE = 'payload-secret-77';

  class EncryptedFailingJob {
    static readonly job = 'fixture.encrypted-failing';
    static readonly schema = v.object({});
    static readonly encrypted = true;
    handle(): never {
      throw Object.assign(new Error(`bad token ${VALUE}`), {
        issues: [{ message: `got ${VALUE}`, path: [{ key: 'token' }] }],
      });
    }
  }

  class DispatchingTask {
    static readonly inject = [Queue];
    readonly #queue: Queue;
    constructor(queue: Queue) {
      this.#queue = queue;
    }

    async handle() {
      await this.#queue.dispatch(EncryptedFailingJob, {});
    }
  }

  it('names the fields only in its channel, report, log lines, event and command output', async () => {
    const failed: ScheduledTaskFailed[] = [];
    const { app, schedule, log } = await boot(
      defineSchedule((s) => void s.call(DispatchingTask).everyMinute().name('dispatching')),
      {
        providers: [EncryptionServiceProvider, DatabaseServiceProvider, QueueServiceProvider, ReportingProvider],
        modules: [defineModule({ name: 'jobs', jobs: [EncryptedFailingJob] })],
        env: { APP_KEY: generateKey(), DB_MANAGED: 'false', DB_DATABASE: ':memory:', QUEUE_DRIVER: 'sync' },
        listeners: [
          listen(ScheduledTaskFailed, (event) => {
            failed.push(event);
            throw event.error;
          }),
        ],
      },
    );

    try {
      const messages: ScheduleTaskMessage[] = [];

      channels.subscribe(app, 'schedule.task', { end: (message) => void messages.push(message) });
      reported.length = 0;
      const [result] = await schedule.run();

      expect(result).toMatchObject({ outcome: 'failed' });
      await app.container.make(ErrorReports).flush();
      // The listener was handed the error itself, and threw it on.
      expect((failed[0]!.error as Error).message).toBe(`bad token ${VALUE}`);
      expect((shownFor(failed[0]) as ScheduledTaskFailed).error).toMatchObject({ message: expect.stringContaining('fields') });
      expect(JSON.stringify(log.entries.filter((entry) => entry.message.startsWith('A listener of')))).toContain('fields: token');
      expect(JSON.stringify(log.entries)).not.toContain(VALUE);

      const out: string[] = [];
      const write = (text: unknown) => (out.push(String(text)), true);
      const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(write);
      const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(write);

      try {
        const Command = app.container.make(CommandRegistry).get('schedule:test')!;

        await (app.container.make(Command) as { handle(input: unknown): Promise<number> }).handle({
          args: ['dispatching'],
          options: {},
          output: new Output(),
          root: app.root,
        });
      } finally {
        stdout.mockRestore();
        stderr.mockRestore();
      }

      expect(out.join('')).toContain('fields: token');
      expect(out.join('')).not.toContain(VALUE);

      const line = JSON.stringify(log.entries.filter((entry) => entry.level === 'error'));

      expect((messages[0]!.error as Error).message).toContain('fields: token');
      expect((messages[0]!.error as Error).stack).not.toContain(VALUE);
      expect(line).toContain('fields: token');
      expect(line).not.toContain(VALUE);
      expect(JSON.stringify(reported)).toContain('fields: token');
      expect(JSON.stringify(reported)).not.toContain(VALUE);
    } finally {
      await app.shutdown();
    }
  });
});
