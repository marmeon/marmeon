/* oxlint-disable unicorn/no-thenable -- `then` names the job a batch queues when it succeeded */
// Type guarantees of the lab's batches, flows and job results — compiled by `pnpm typecheck` / `marmeon build`, never run.
import type { JobContext, JobPayload, Queue } from '@marmeon/queue';
import { CountWordsJob } from './jobs/CountWordsJob.ts';
import { NotifyBatchDoneJob } from './jobs/NotifyBatchDoneJob.ts';
import { SummarizeJob } from './jobs/SummarizeJob.ts';

export async function Results(queue: Queue, job: JobContext) {
  // `static result` types what `queue.result()` and `job.childResults()` give back.
  const counted = await queue.result(CountWordsJob, 'id');
  const words: number | undefined = counted?.words;
  const children = await job.childResults(CountWordsJob);
  const first: number | undefined = children[0]?.words;
  const summary = await queue.result(SummarizeJob, 'id');
  const lines: number | undefined = summary?.lines;
  // @ts-expect-error — only what the schema describes
  void counted?.lines;
  // @ts-expect-error — a number, not text
  const text: string | undefined = counted?.words;
  // @ts-expect-error — a job without `static result` has no result to read
  await queue.result(NotifyBatchDoneJob, 'id');
  // @ts-expect-error — nor children's results
  await job.childResults(NotifyBatchDoneJob);
  return [words, first, lines, text];
}

export async function Composition(queue: Queue) {
  const batch = await queue.batch([[CountWordsJob, { text: 'a b' }]], {
    then: [NotifyBatchDoneJob, { run: crypto.randomUUID() }],
  });
  const ids: readonly string[] = batch.jobIds;
  const flow = await queue.flow(SummarizeJob, {}, [[CountWordsJob, { text: 'a b' }]]);
  const parent: string = flow.jobId;
  // @ts-expect-error — the payload of a member comes from its schema
  await queue.batch([[CountWordsJob, { text: 1 }]]);
  // @ts-expect-error — and so does the payload of `then`
  await queue.batch([[CountWordsJob, { text: 'a' }]], { then: [NotifyBatchDoneJob, {}] });
  // @ts-expect-error — and the children's of a flow
  await queue.flow(SummarizeJob, {}, [[CountWordsJob, {}]]);
  return [ids, parent];
}

export function Payload(payload: JobPayload<typeof CountWordsJob>) {
  const text: string = payload.text;
  // @ts-expect-error — only what the schema describes
  return payload.words ?? text;
}
