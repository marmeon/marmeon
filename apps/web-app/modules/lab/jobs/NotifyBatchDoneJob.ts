import { ChatNotifier } from '@marmeon/chat-notifications';
import type { JobContext, JobPayload } from '@marmeon/queue';
import { rules as r } from '@marmeon/validation';
import { LAB_CHAT_DESTINATION } from '../notifications.ts';
import { QueueRunRepository } from '../QueueRunRepository.ts';

/**
 * The `then` of a batch: queued once, when every job has ended without a failure. It posts to the `ops` destination of
 * `CHAT_WEBHOOKS` when the app has one, then marks the run. Delivery is at least once: a run already marked posts nothing more.
 */
export class NotifyBatchDoneJob {
  static readonly job = 'lab.notify-batch-done';
  static readonly schema = r.object({ run: r.uuid() });

  readonly #runs: QueueRunRepository;
  readonly #chat: ChatNotifier;

  constructor(runs: QueueRunRepository, chat: ChatNotifier) {
    this.#runs = runs;
    this.#chat = chat;
  }

  async handle(payload: JobPayload<typeof NotifyBatchDoneJob>, job: JobContext): Promise<void> {
    const run = await this.#runs.find(payload.run);
    // a run deleted with its user's account is not announced
    if (run === undefined) return job.discard('the run no longer exists');
    if (run.notified_at !== null) return;
    if (this.#chat.check(LAB_CHAT_DESTINATION) === undefined) {
      // `job.signal` aborts at the job's timeout and after `--stop-timeout` on a stop: a retry does not post beside this request.
      await this.#chat.send(
        { to: LAB_CHAT_DESTINATION, title: 'A lab batch is done', text: 'Every job of the batch ended without a failure.' },
        { signal: job.signal },
      );
    }
    await this.#runs.markNotified(payload.run);
  }
}
