import { Repository, type Row } from '@marmeon/database';
import type { AuthUserId } from '@marmeon/auth';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The batches and flows the lab started, each with the user who started it. A batch id grants no access, so a page reads a run
 * through `findOwned()`: another user's run, an unknown one and one that failed to start are all `undefined`.
 */
export class QueueRunRepository extends Repository<'lab_queue_runs'> {
  static table = 'lab_queue_runs' as const;

  /** A run before the queue has answered: its id is what the `then` job of a batch is given. */
  start(userId: AuthUserId, kind: 'batch' | 'flow'): Promise<Row<'lab_queue_runs'>> {
    return this.insert({ user_id: userId, kind });
  }

  /** Links the run to the queue's batch (or flow) id and to the jobs whose results the page shows. The ids come from the queue's answer, never from a request: a result read by an id from input would be an IDOR. */
  async attach(id: Row<'lab_queue_runs'>['id'], batchId: string, jobIds: readonly string[]): Promise<void> {
    await this.db
      .updateTable('lab_queue_runs')
      .set({ batch_id: batchId, job_ids: JSON.stringify(jobIds) })
      .where('id', '=', id)
      .execute();
  }

  /** The user's own run, or `undefined`: the owner is part of the query, never checked after it. Its `job_ids` are the ones the queue returned, never an id from a request. */
  async findOwned(userId: AuthUserId, id: string): Promise<(Row<'lab_queue_runs'> & { batch_id: string }) | undefined> {
    // Postgres throws on text compared with a uuid, so a value that cannot be an id never reaches the query.
    if (!UUID.test(id)) return undefined;
    const run = await this.query()
      .selectAll()
      .where('id', '=', id.toLowerCase())
      .where('user_id', '=', userId)
      .where('batch_id', 'is not', null)
      .executeTakeFirst();
    return run as (Row<'lab_queue_runs'> & { batch_id: string }) | undefined;
  }

  /** The user's latest runs, newest first. */
  recent(userId: AuthUserId): Promise<Row<'lab_queue_runs'>[]> {
    return this.query()
      .selectAll()
      .where('user_id', '=', userId)
      .where('batch_id', 'is not', null)
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .limit(10)
      .execute();
  }

  /** Marks the run as announced by the `then` job. */
  async markNotified(id: Row<'lab_queue_runs'>['id']): Promise<void> {
    await this.db
      .updateTable('lab_queue_runs')
      .set({ notified_at: new Date() })
      .where('id', '=', id)
      .where('notified_at', 'is', null)
      .execute();
  }
}
