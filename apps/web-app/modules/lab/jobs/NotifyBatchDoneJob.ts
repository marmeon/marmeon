import type { JobPayload } from '@marmeon/queue';
import { rules as r } from '@marmeon/validation';
import { QueueRunRepository } from '../QueueRunRepository.ts';

/**
 * The `then` of a batch: queued once, when every job has ended without a failure. Delivery is at least once, so marking the run is
 * idempotent (`markNotified` keeps the first time).
 */
export class NotifyBatchDoneJob {
  static readonly job = 'lab.notify-batch-done';
  static readonly schema = r.object({ run: r.uuid() });

  readonly #runs: QueueRunRepository;

  constructor(runs: QueueRunRepository) {
    this.#runs = runs;
  }

  async handle(payload: JobPayload<typeof NotifyBatchDoneJob>): Promise<void> {
    await this.#runs.markNotified(payload.run);
  }
}
