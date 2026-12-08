import type { Registered } from '@marmeon/auth';
import { Queue } from '@marmeon/queue';
import { RebuildMemberStatsJob } from '../jobs/RebuildMemberStatsJob.ts';

/**
 * A new account changes the member numbers: queue a rebuild of the dashboard's snapshot.
 *
 * Unique: ten registrations in a burst queue one rebuild, not ten — `dispatch()` is a no-op while one waits. Only
 * until its `handle()` runs (`uniqueUntil: 'processing'`; a rebuild that waits for the `withoutOverlapping` key keeps it): a registration during a rebuild queues the next one, so the snapshot
 * never misses it. The registration runs in a transaction: the key's lock is taken on the cache's own connection and
 * freed again if the registration rolls back; the job row commits with the account.
 */
export class RefreshMemberStats {
  readonly #queue: Queue;

  constructor(queue: Queue) {
    this.#queue = queue;
  }

  async handle(_event: Registered): Promise<void> {
    // A rebuild is not urgent: `priority: 10` runs it after the jobs with the default 0. The built-in drivers accept it:
    // `database` once its jobs table has the column `priority`, `redis`; `sync` ignores it. A driver of your own
    // without `priorities()` refuses this dispatch.
    await this.#queue.dispatch(
      RebuildMemberStatsJob,
      {},
      { priority: 10, unique: 'members', uniqueUntil: 'processing', uniqueFor: 600 },
    );
  }
}
