import { CommandArgumentsError, environment } from '@marmeon/core';
import type { CommandInput } from 'marmeon';
import { QueueConnections } from '../connections.ts';

/**
 * `marmeon queue:clear [queue]`: removes the jobs that wait or are delayed on one queue; a claimed job stays, also one whose claim
 * expired. Needs `--force` where the app is protected. The unique locks of the removed jobs hold until their `uniqueFor`.
 * See `docs/queues.md#clearing-a-queue`.
 */
export class QueueClearCommand {
  static command = 'queue:clear';
  static description = 'Remove the waiting and delayed jobs of a queue';
  static usage = '[queue] [--connection=database|redis] [--force]';
  static options = { connection: { type: 'string' }, force: { type: 'boolean' } } as const;

  readonly #connections: QueueConnections;

  constructor(connections: QueueConnections) {
    this.#connections = connections;
  }

  async handle({ args, options, output }: CommandInput): Promise<number> {
    if (args.length > 1)
      throw new CommandArgumentsError(
        `queue:clear takes one queue name, not ${args.length}.\nUsage: marmeon queue:clear ${QueueClearCommand.usage}`,
      );
    const connection = typeof options.connection === 'string' ? options.connection : this.#connections.default;
    const settings = this.#connections.options(connection);

    if (settings.driver === 'sync') {
      output.error('The sync connection keeps no jobs: each runs when it is dispatched, so there is nothing to clear.');

      return 1;
    }

    const driver = this.#connections.driver(connection);

    if (typeof driver.clear !== 'function') {
      output.error(`The driver of the ${connection} connection cannot clear a queue: it has no clear().`);

      return 1;
    }

    // The check of `confirmed()` in @marmeon/database, written out: that helper is not part of its API, and the queue runs without the database package.
    output.line(`Environment: ${environment.describe()}`);
    if (environment.isProtected() && options.force !== true) {
      output.error(
        `The application is protected (${environment.describe()}). Pass --force to clear a queue — or, on a development machine, set NODE_ENV=development (in .env or the environment).`,
      );

      return 1;
    }

    const queue = args[0] ?? settings.queue;
    const count = await driver.clear(queue);

    output.success(
      `Cleared ${count} ${count === 1 ? 'job' : 'jobs'} from ${connection}/${queue}; their unique locks hold until uniqueFor.`,
    );

    return 0;
  }
}
