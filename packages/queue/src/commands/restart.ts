import { isAbsolute, join } from 'node:path';
import { Application, Clock } from '@marmeon/core';
import type { CommandInput } from 'marmeon';
import { importCache, QueueConnections } from '../connections.ts';
import { QueueSetupError } from '../registry.ts';
import { RESTART_KEY } from '../worker.ts';

/**
 * `marmeon queue:restart`: asks every `queue:work` worker to end once its running jobs are done — it writes the time to the app's cache, and
 * the workers see the change. A supervisor starts them again. Refused with `CACHE_DRIVER=memory`: no other process reads that cache.
 * See `docs/queues.md#restarting-workers`.
 */
export class QueueRestartCommand {
  static command = 'queue:restart';
  static description = 'Ask every worker to stop after its running jobs';

  readonly #connections: QueueConnections;
  readonly #app: Application;

  constructor(connections: QueueConnections, app: Application) {
    this.#connections = connections;
    this.#app = app;
  }

  async handle({ output }: CommandInput): Promise<number> {
    let store: string;

    try {
      const cache = await this.#connections.cache('queue:restart', 'keeps its signal');
      const { CacheConfig } = await importCache();
      const config = this.#app.container.make(CacheConfig);
      const { driver } = config;

      if (driver === 'memory') {
        output.error(
          'queue:restart needs a cache the workers can read: CACHE_DRIVER=memory lives in one process only. Use file (workers that share this cache directory), database or redis.',
        );

        return 1;
      }

      await cache.put(RESTART_KEY, this.#app.container.make(Clock).now());
      // What an operator compares with the workers' own settings: a worker that reads another store never sees the signal.
      store =
        driver === 'file'
          ? `the file cache in ${isAbsolute(config.path) ? config.path : join(this.#app.root, config.path)}`
          : `the ${driver} cache`;
    } catch (error) {
      if (!(error instanceof QueueSetupError)) throw error;
      output.error(error.message);

      return 1;
    }

    output.success(
      `Wrote ${RESTART_KEY} to ${store}: workers that read it stop once their running jobs are done, and the supervisor starts them again.`,
    );

    return 0;
  }
}
