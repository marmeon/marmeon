import { Clock, CommandArgumentsError, environment } from '@marmeon/core';
import type { CommandInput } from 'marmeon';
import { QueueConnections } from '../connections.ts';

const HOUR = 3_600_000;

/** One hours option as the epoch ms before which a batch is due: a blank, non-numeric, negative or infinite value is a wrong call. */
function cutoff(name: string, value: unknown, now: number): number | undefined {
  if (value === undefined) return undefined;
  // A blank value is `Number('') === 0`: `--hours=` would delete every finished batch.
  const hours = typeof value === 'string' && value.trim() !== '' ? Number(value) : Number.NaN;

  if (!Number.isFinite(hours) || hours < 0) throw new CommandArgumentsError(`--${name} must be a number ≥ 0.`);

  // A time before 1970 holds no batch, and a driver's integer column refuses a far smaller one or a fraction (`--hours=1e-7`).
  return Math.max(0, Math.floor(now - hours * HOUR));
}

/**
 * `marmeon queue:prune-batches [--hours=24] [--failed-hours=168] [--cancelled=<hours>] [--unfinished=<hours>]`: deletes finished batches older than `--hours`
 * (those with a failed job older than `--failed-hours`) and the results that expired — for the scheduler. `--cancelled` and `--unfinished` also delete cancelled or unfinished batches, and need `--force`
 * where the app is protected. See `docs/queues.md#pruning-batches-and-results`.
 */
export class QueuePruneBatchesCommand {
  static command = 'queue:prune-batches';
  static description =
    'Delete finished batches older than --hours (default 24; with a failed job, --failed-hours, default 168) and expired job results';

  static usage =
    '[--hours=24] [--failed-hours=168] [--cancelled=<hours>] [--unfinished=<hours>] [--connection=database|redis] [--force]';

  static options = {
    hours: { type: 'string' },
    'failed-hours': { type: 'string' },
    cancelled: { type: 'string' },
    unfinished: { type: 'string' },
    connection: { type: 'string' },
    force: { type: 'boolean' },
  } as const;

  readonly #connections: QueueConnections;
  readonly #clock: Clock;

  constructor(connections: QueueConnections, clock: Clock) {
    this.#connections = connections;
    this.#clock = clock;
  }

  async handle({ options, output }: CommandInput): Promise<number> {
    // A store takes whole milliseconds; a bound clock may give fractions.
    const now = Math.floor(this.#clock.now());
    // Every value is checked before anything is deleted.
    const finishedBefore = cutoff('hours', options.hours ?? '24', now);
    const failedBefore = cutoff('failed-hours', options['failed-hours'] ?? '168', now);
    const cancelledBefore = cutoff('cancelled', options.cancelled, now);
    const unfinishedBefore = cutoff('unfinished', options.unfinished, now);
    const connection = typeof options.connection === 'string' ? options.connection : this.#connections.default;

    if (this.#connections.options(connection).driver === 'sync') {
      output.error('The sync connection keeps no batches: there is nothing to prune.');

      return 1;
    }

    // Finished batches and expired results are what the scheduler prunes; a batch that is still wanted (cancelled, or running) goes only on request.
    if (cancelledBefore !== undefined || unfinishedBefore !== undefined) {
      output.line(`Environment: ${environment.describe()}`);
      if (environment.isProtected() && options.force !== true) {
        output.error(
          `The application is protected (${environment.describe()}). Pass --force to prune cancelled or unfinished batches — or, on a development machine, set NODE_ENV=development (in .env or the environment).`,
        );

        return 1;
      }
    }

    const store = await this.#connections.driver(connection).composition?.();

    if (store === undefined) {
      output.line(`The ${connection} connection keeps no batches or results: there is nothing to prune.`);

      return 0;
    }

    const { batches, results } = await store.prune({
      now,
      finishedBefore: finishedBefore!,
      failedBefore: failedBefore!,
      ...(cancelledBefore === undefined ? {} : { cancelledBefore }),
      ...(unfinishedBefore === undefined ? {} : { unfinishedBefore }),
    });

    output.success(
      `Pruned ${batches} ${batches === 1 ? 'batch' : 'batches'} and ${results} expired ${results === 1 ? 'result' : 'results'} from ${connection}.`,
    );

    return 0;
  }
}
