import type { JobPayload } from '@marmeon/queue';
import { rules as r } from '@marmeon/validation';

/** Counts the words of one line. A member of a batch, and a child of a flow: `static result` keeps the count for whoever asks, for an hour (`resultFor`). */
export class CountWordsJob {
  static readonly job = 'lab.count-words';
  static readonly schema = r.object({ text: r.string().max(500) });
  static readonly result = r.object({ words: r.integer() });
  static readonly resultFor = { hours: 1 };

  handle(payload: JobPayload<typeof CountWordsJob>): { words: number } {
    return { words: payload.text.split(/\s+/).filter(Boolean).length };
  }
}
