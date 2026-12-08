import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CacheServiceProvider } from '@marmeon/cache';
import { CliServiceProvider } from 'marmeon';
import { Clock, defineApplication, defineModule, type Container, type ServiceProvider } from '@marmeon/core';
import { DatabaseServiceProvider } from '@marmeon/database';
import { RedisServiceProvider } from '@marmeon/redis';
import { defineSchedule, SchedulerServiceProvider } from '../../../index.ts';
import { HangRun, RecordRun } from '../tasks.ts';

// A minimal app for the scheduler processes of `processes.test.ts`: `marmeon schedule:work` and `schedule:run` run in it
// for real. Database and cache come from the environment (DB_*, CACHE_DRIVER, REDIS_*), the tasks from FIXTURE_*:
// - FIXTURE_ONE_SERVER=1: the task `record` (every minute) runs on one server only;
// - FIXTURE_HANG=1: the task `hang` (every minute) whose run never ends and holds no handle;
// - FIXTURE_COMMAND_TOKEN=<value>: a command task (due once a year) with `--token=<value>` in its arguments, so its name holds a secret;
// - FIXTURE_MISSED=<minute of the hour>: a task `missed`, due at that minute of every hour;
// - FIXTURE_CLOCK_AT=<ms>: the app's clock reads exactly that at its first read and runs on in real time — so a test can
//   place a minute boundary (or ten minutes of downtime) where it needs them, with the real command and the real timers;
// - FIXTURE_CLOCK_GATE=<path>: the clock stands still at `at` until the real instant (ms) that file holds, then runs on
//   from `at`. Two schedulers must reach the same app minute at the same real moment for the
//   cross-process `cache.lock` race to happen at all — whatever their boot time, which a timer set in advance cannot
//   promise. A process that sees the file late ticks late, not never. For `schedule:work`, which reads the clock again and
//   again, a gate still closed 30 s after the first read fails the read, so an orphaned process ends.
const at = process.env.FIXTURE_CLOCK_AT === undefined ? undefined : Number(process.env.FIXTURE_CLOCK_AT);
const gate = process.env.FIXTURE_CLOCK_GATE;
let offset: number | undefined;
let firstRead: number | undefined;
let gateStart: number | undefined;

/** The gated clock: `at` until the real instant the gate file holds, then in real time from there — never behind `at`. */
function gatedNow(at: number, path: string): number {
  if (firstRead === undefined) {
    firstRead = Date.now();

    return at;
  }

  if (gateStart === undefined) {
    if (!existsSync(path)) {
      if (Date.now() > firstRead + 30_000) throw new Error(`The clock gate ${path} was not opened within 30 s`);

      return at;
    }

    gateStart = Number(readFileSync(path, 'utf8'));
    if (!Number.isFinite(gateStart)) throw new Error(`The clock gate ${path} does not hold a number of milliseconds`);
  }

  return Math.max(at, Date.now() + at - gateStart);
}

/** The definition cannot carry an `override` (test doubles never ship): the fixture's clock is a provider, registered after the core's own. */
class FixtureClock implements ServiceProvider {
  register(container: Container): void {
    container.instance(Clock, {
      now: () => {
        // The first read — the loop of schedule:work right after its "Running…" line, or the tick of schedule:run — is `at`.
        if (at !== undefined && gate !== undefined) return gatedNow(at, gate);
        if (offset === undefined) offset = at === undefined ? 0 : at - Date.now();

        return Date.now() + offset;
      },
    });
  }
}

export default defineApplication({
  root: join(import.meta.dirname, '..'),
  discover: false,
  providers: [
    CliServiceProvider,
    DatabaseServiceProvider,
    RedisServiceProvider,
    CacheServiceProvider,
    SchedulerServiceProvider,
    FixtureClock,
  ],
  modules: [
    defineModule({
      name: 'fixture',
      schedule: defineSchedule((s) => {
        const record = s.call(RecordRun).everyMinute().name('record');

        if (process.env.FIXTURE_ONE_SERVER === '1') record.onOneServer();
        if (process.env.FIXTURE_HANG === '1') s.call(HangRun).everyMinute().name('hang');
        if (process.env.FIXTURE_COMMAND_TOKEN !== undefined)
          s.command('schedule:list', [`--token=${process.env.FIXTURE_COMMAND_TOKEN}`]).cron('0 0 1 1 *');
        if (process.env.FIXTURE_MISSED !== undefined)
          s.call(RecordRun).cron(`${process.env.FIXTURE_MISSED} * * * *`).name('missed');
      }),
    }),
  ],
});
