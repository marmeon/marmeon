import type { JobContext } from '@marmeon/queue';
import { rules as r } from '@marmeon/validation';
import { CountWordsJob } from './CountWordsJob.ts';

/** The parent of a flow of `CountWordsJob`s: it runs once every child has ended and adds up what they returned. Its own result is kept for an hour (`resultFor`). */
export class SummarizeJob {
  static readonly job = 'lab.summarize';
  static readonly schema = r.object({});
  static readonly result = r.object({ lines: r.integer(), words: r.integer() });
  static readonly resultFor = { hours: 1 };

  async handle(_payload: unknown, job: JobContext): Promise<{ lines: number; words: number }> {
    const counts = await job.childResults(CountWordsJob);
    return { lines: counts.length, words: counts.reduce((sum, count) => sum + count.words, 0) };
  }
}
