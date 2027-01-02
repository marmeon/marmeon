import { currentTask, Logger, Redactor } from '@marmeon/core';
import type { ScheduledTaskFailed } from '@marmeon/scheduler';

/**
 * A scheduled task failed: one error entry with `alert: true` on the `alerts` channel — what a log shipper pages
 * someone for (the scheduler's own `Failed: …` line is for reading the log, this one is for acting on it). The error's
 * message is masked by the app's Redactor: it may quote a secret or a cookie header (the session cookie's name counts too).
 * The task's name holds a command's arguments: the entry names it by its display name.
 */
export class AlertOnFailedTask {
  readonly #logger: Logger;
  readonly #redactor: Redactor;

  constructor(logger: Logger, redactor: Redactor) {
    this.#logger = logger.child({ channel: 'alerts' });
    this.#redactor = redactor;
  }

  handle(event: ScheduledTaskFailed): void {
    const message = event.error instanceof Error ? `${event.error.name}: ${event.error.message}` : String(event.error);
    const task = currentTask()?.displayName ?? this.#redactor.text(event.task);

    this.#logger.child({ task }).error(`The scheduled task ${task} failed: ${this.#redactor.text(message)}`, {
      alert: true,
      due: new Date(event.dueAt).toISOString(),
      ms: event.ms,
    });
  }
}
