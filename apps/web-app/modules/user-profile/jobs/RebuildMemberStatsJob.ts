import { Limit } from '@marmeon/cache';
import { exponentialBackoff, rateLimited, withoutOverlapping, type JobPayload } from '@marmeon/queue';
import { rules as r } from '@marmeon/validation';
import { MemberStats } from '../MemberStats.ts';

/**
 * Counts the members again for the dashboard's snapshot (`MemberStats`). Queued as a unique job by `RefreshMemberStats`;
 * at most one a minute on all workers together (`rateLimited`) — a rebuild over that waits until the minute is over without using up a try —
 * and never two at once on any worker (`withoutOverlapping`): one that finds another running waits a few seconds and then counts the newest data.
 */
export class RebuildMemberStatsJob {
  static readonly job = 'user-profile.rebuild-member-stats';
  static readonly schema = r.object({});
  /** Waiting for another rebuild counts as an attempt; waiting for the minute's limit does not. */
  static readonly tries = 5;
  /** A failed rebuild waits longer each time; waiting for the lock stays `releaseAfter` below. */
  static readonly backoff = exponentialBackoff(5, { max: 60 });
  static readonly jitter = 0.2;
  /** Waiting for the lock never counts, only a rebuild that threw: the second one fails the job. */
  static readonly maxExceptions = 2;
  static readonly timeout = 30;
  static readonly middleware = [rateLimited(Limit.perMinute(1)), withoutOverlapping('member-stats', { releaseAfter: 5 })];

  readonly #stats: MemberStats;

  constructor(stats: MemberStats) {
    this.#stats = stats;
  }

  async handle(_payload: JobPayload<typeof RebuildMemberStatsJob>): Promise<void> {
    await this.#stats.rebuild();
  }
}
