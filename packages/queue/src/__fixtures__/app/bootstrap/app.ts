import { join } from 'node:path';
import { CacheServiceProvider } from '@marmeon/cache';
import { CliServiceProvider } from 'marmeon';
import { defineApplication } from '@marmeon/core';
import { DatabaseServiceProvider } from '@marmeon/database';
import { RedisServiceProvider } from '@marmeon/redis';
import { QueueServiceProvider } from '../../../index.ts';
import { DispatchCommand, fixtureJobs } from '../jobs.ts';

// A minimal app for the worker processes of `worker-processes.test.ts`: `marmeon queue:work` runs in it for real. The
// database, queue and cache come from the environment (DB_*, QUEUE_DRIVER, CACHE_DRIVER, REDIS_*), like any app's.
// DEBUG ONLY: event-loop ticks and lag of the worker process, to tell a blocked loop from an await on Redis.
if (process.env.FIXTURE_DIAG) {
  let last = performance.now();
  setInterval(() => {
    const now = performance.now();
    const lag = Math.round(now - last - 250);
    last = now;
    process.stderr.write(`[diag] tick lag=${lag}ms\n`);
  }, 250).unref();
}

export default defineApplication({
  root: join(import.meta.dirname, '..'),
  discover: false,
  providers: [CliServiceProvider, DatabaseServiceProvider, RedisServiceProvider, CacheServiceProvider, QueueServiceProvider],
  modules: [{ name: 'fixture', jobs: fixtureJobs, commands: [DispatchCommand] }],
});
