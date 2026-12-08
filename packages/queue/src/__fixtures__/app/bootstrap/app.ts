import { join } from 'node:path';
import { CacheServiceProvider, Limit } from '@marmeon/cache';
import { CliServiceProvider } from 'marmeon';
import { defineApplication, type Application, type ServiceProvider } from '@marmeon/core';
import { DatabaseServiceProvider } from '@marmeon/database';
import { RedisServiceProvider } from '@marmeon/redis';
import { QueueConnections, QueueServiceProvider } from '../../../index.ts';
import { DispatchCommand, fixtureJobs } from '../jobs.ts';

/** Limits the default queue to FIXTURE_QUEUE_LIMIT starts per FIXTURE_QUEUE_WINDOW seconds (default 60) when a test sets it: every worker process of the test registers the same limit. */
class FixtureLimitProvider implements ServiceProvider {
  boot(app: Application): void {
    const limit = Number(process.env.FIXTURE_QUEUE_LIMIT);

    if (Number.isInteger(limit) && limit > 0)
      app.container
        .make(QueueConnections)
        .limit('default', Limit.perSecond(limit, Number(process.env.FIXTURE_QUEUE_WINDOW ?? 60)));
  }
}

// A minimal app for the worker processes of `worker-processes.test.ts`: `marmeon queue:work` runs in it for real. The
// database, queue and cache come from the environment (DB_*, QUEUE_DRIVER, CACHE_DRIVER, REDIS_*), like any app's.
export default defineApplication({
  root: join(import.meta.dirname, '..'),
  discover: false,
  providers: [
    CliServiceProvider,
    DatabaseServiceProvider,
    RedisServiceProvider,
    CacheServiceProvider,
    QueueServiceProvider,
    FixtureLimitProvider,
  ],
  modules: [{ name: 'fixture', jobs: fixtureJobs, commands: [DispatchCommand] }],
});
