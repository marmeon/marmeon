import { isAbsolute, join } from 'node:path';
import { Application, CommandArgumentsError, escapeControls } from '@marmeon/core';
import type { CommandInput } from 'marmeon';
import { importCache, QueueConnections } from '../connections.ts';
import { QueueError, QueueSetupError } from '../registry.ts';

/**
 * Writes the paused queues for `queue:pause` and `queue:resume`. Refused with `CACHE_DRIVER=memory`: no worker, which runs in another
 * process, reads that cache.
 */
async function change(
  connections: QueueConnections,
  app: Application,
  { args, options, output }: CommandInput,
  command: 'queue:pause' | 'queue:resume',
): Promise<number> {
  if (args.length === 0)
    throw new CommandArgumentsError(
      `Pass the queues to ${command === 'queue:pause' ? 'pause' : 'resume'} (marmeon ${command} mail default).`,
    );
  const connection = typeof options.connection === 'string' ? options.connection : connections.default;

  try {
    await connections.cache(command, 'keeps its state');
    const { CacheConfig } = await importCache();
    const config = app.container.make(CacheConfig);
    const { driver } = config;

    if (driver === 'memory') {
      output.error(
        `${command} needs a cache the workers can read: CACHE_DRIVER=memory lives in one process only. Use file (workers that share this cache directory), database or redis.`,
      );

      return 1;
    }

    if (command === 'queue:pause') await connections.pause(args, { connection });
    else await connections.resume(args, { connection });
    const store =
      driver === 'file'
        ? `the file cache in ${isAbsolute(config.path) ? config.path : join(app.root, config.path)}`
        : `the ${driver} cache`;
    const paused = await connections.paused({ connection });

    // A name with a comma is one queue, as given: the quotes show where names begin and end. Only `queue:pause` warns: `queue:resume` with the same name undoes the slip.
    if (command === 'queue:pause') {
      for (const name of args.filter((arg) => arg.includes(','))) {
        output.warn(
          escapeControls(
            `${JSON.stringify(name)} contains a comma: it is one queue name. Separate queue names with spaces; marmeon queue:resume with the same name undoes this pause.`,
          ),
        );
      }
    }

    output.success(
      escapeControls(
        `Wrote the paused queues of ${connection} to ${store}: ${paused.length === 0 ? 'none' : paused.map((queue) => JSON.stringify(queue)).join(', ')}. Workers see it within about a second.`,
      ),
    );
  } catch (error) {
    if (!(error instanceof QueueSetupError) && !(error instanceof QueueError)) throw error;
    output.error(error.message);

    return 1;
  }

  return 0;
}

/** `marmeon queue:pause <queue…> [--connection=…]`: workers stop claiming jobs of the queues; running jobs end normally. See `docs/queues.md#pausing-a-queue`. */
export class QueuePauseCommand {
  static command = 'queue:pause';
  static description = 'Keep workers from claiming jobs of queues';
  static usage = '<queue…> [--connection=database|redis]';
  static options = { connection: { type: 'string' } } as const;

  readonly #connections: QueueConnections;
  readonly #app: Application;

  constructor(connections: QueueConnections, app: Application) {
    this.#connections = connections;
    this.#app = app;
  }

  handle(input: CommandInput): Promise<number> {
    return change(this.#connections, this.#app, input, 'queue:pause');
  }
}

/** `marmeon queue:resume <queue…> [--connection=…]`: workers claim jobs of the queues again. See `docs/queues.md#pausing-a-queue`. */
export class QueueResumeCommand {
  static command = 'queue:resume';
  static description = 'Let workers claim jobs of paused queues again';
  static usage = '<queue…> [--connection=database|redis]';
  static options = { connection: { type: 'string' } } as const;

  readonly #connections: QueueConnections;
  readonly #app: Application;

  constructor(connections: QueueConnections, app: Application) {
    this.#connections = connections;
    this.#app = app;
  }

  handle(input: CommandInput): Promise<number> {
    return change(this.#connections, this.#app, input, 'queue:resume');
  }
}
