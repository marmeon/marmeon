/* oxlint-disable unicorn/no-thenable -- `then` names the job a batch queues when it succeeded */
// What `queue.batch()` takes and gives back — checked by `tsc` (typecheck), never run.
import * as v from 'valibot';
import { Queue, type Batch, type BatchDispatchOptions, type DispatchedBatch, type JobContext } from './index.ts';

declare const queue: Queue;
declare const job: JobContext;

class MemberJob {
  static readonly job = 'test.member';
  static readonly schema = v.object({ id: v.number() });
  handle(): void {}
}

class SummaryJob {
  static readonly job = 'test.summary';
  static readonly schema = v.object({ count: v.number() });
  handle(): void {}
}

class NotifyJob {
  static readonly job = 'test.notify';
  static readonly schema = v.object({ reason: v.string() });
  handle(): void {}
}

class DateJob {
  static readonly job = 'test.date';
  static readonly schema = v.object({ at: v.date() });
  handle(): void {}
}

class ValueJob {
  static readonly job = 'test.value';
  static readonly schema = v.object({});
  handle(): string {
    return 'lost';
  }
}

// A batch resolves with the batch and the ids of its jobs.
export const dispatched: Promise<DispatchedBatch> = queue.batch(
  [
    [MemberJob, { id: 1 }],
    [MemberJob, { id: 2 }],
  ],
  {
    then: [SummaryJob, { count: 2 }],
    catch: [NotifyJob, { reason: 'x' }],
    finally: [SummaryJob, { count: 0 }],
    name: 'import',
    allowFailures: true,
  },
);
export const withoutOptions: Promise<DispatchedBatch> = queue.batch([[MemberJob, { id: 1 }]]);
export async function shape(): Promise<void> {
  const batch = await queue.batch([[MemberJob, { id: 1 }]]);
  const ids: readonly string[] = batch.jobIds;
  const summary: Batch = batch;
  const progress: number = summary.progress;
  const cancelledAt: number | undefined = summary.cancelledAt;
  const found: Batch | undefined = await queue.findBatch(batch.id, { connection: 'redis' });

  void [ids, progress, cancelledAt, found];
}

// `job.batch` is there for every job, and is `undefined` for a job outside a batch.
export const batchId: string | undefined = job.batch?.id;
export const read: Promise<Batch | undefined> | undefined = job.batch?.get();
// `cancelled()` reads the state of the batch alone and resolves with a boolean; it takes no argument.
export const isCancelled: Promise<boolean> | undefined = job.batch?.cancelled();
// @ts-expect-error -- cancelled() resolves with a boolean, not the batch
export const notABatch: Promise<Batch | undefined> | undefined = job.batch?.cancelled();
// @ts-expect-error -- cancelled() takes no argument
job.batch?.cancelled('id');
// @ts-expect-error -- `batch` is not always there: a job outside a batch has none
export const notAlways: string = job.batch.id;

// A payload that is not the continuation's.
// @ts-expect-error -- `count` is a number
queue.batch([[MemberJob, { id: 1 }]], { then: [SummaryJob, { count: 'two' }] });
// @ts-expect-error -- `catch` takes the payload of NotifyJob
queue.batch([[MemberJob, { id: 1 }]], { catch: [NotifyJob, { count: 1 }] });
// @ts-expect-error -- `finally` takes the payload of SummaryJob
queue.batch([[MemberJob, { id: 1 }]], { finally: [SummaryJob, { reason: 'x' }] });
// @ts-expect-error -- a continuation is a pair, not a class
queue.batch([[MemberJob, { id: 1 }]], { then: SummaryJob });
// @ts-expect-error -- a continuation payload is JSON: no Date
queue.batch([[MemberJob, { id: 1 }]], { then: [DateJob, { at: new Date() }] });
// @ts-expect-error -- a continuation keeps no value its class does not declare
queue.batch([[MemberJob, { id: 1 }]], { then: [ValueJob, {}] });

// A job of the batch takes the payload of its own class.
queue.batch([
  [MemberJob, { id: 1 }],
  // @ts-expect-error -- the payload of the second job is the payload of MemberJob
  [MemberJob, { count: 2 }],
]);
// @ts-expect-error -- `id` is a number
queue.batch([[MemberJob, { id: '1' }]]);
// @ts-expect-error -- a job class is needed
queue.batch([[{ job: 'x' }, {}]]);

// Options: no unique key, a name that is text, `allowFailures` a boolean.
// @ts-expect-error -- batch() queues no unique jobs
queue.batch([[MemberJob, { id: 1 }]], { unique: 'k' });
// The only value of `unique` is the message that says what to do.
export const uniqueMessage: BatchDispatchOptions['unique'] = 'batch() queues no unique jobs — dispatch them one by one';
// @ts-expect-error -- any other text is not the message
export const uniqueOther: BatchDispatchOptions['unique'] = 'k';
// @ts-expect-error -- the name is text
queue.batch([[MemberJob, { id: 1 }]], { name: 5 });
// @ts-expect-error -- allowFailures is true or false
queue.batch([[MemberJob, { id: 1 }]], { allowFailures: 'yes' });

// Mapping a list gives a batch too, and each payload is checked against its class.
export const mapped = queue.batch([1, 2].map((id) => [MemberJob, { id }] as const));
// @ts-expect-error -- `id` is a number
export const mappedWrong = queue.batch([1, 2].map((id) => [MemberJob, { id: String(id) }] as const));

// Cancelling resolves with whether the batch was cancelled; the connection is an option.
export const cancelled: Promise<boolean> = queue.cancelBatch('id');
export const cancelledOn: Promise<boolean> = queue.cancelBatch('id', { connection: 'redis' });
// @ts-expect-error -- the id is text
queue.cancelBatch(5);
// @ts-expect-error -- the option is `connection`
queue.cancelBatch('id', { queue: 'default' });

// A job of a batch adds jobs, each checked against its class, and gets their ids.
export const added: Promise<string[]> | undefined = job.batch?.add([
  [MemberJob, { id: 1 }],
  [SummaryJob, { count: 2 }],
]);
// @ts-expect-error -- `batch` is not always there
job.batch.add([[MemberJob, { id: 1 }]]);
// @ts-expect-error -- `id` is a number
job.batch?.add([[MemberJob, { id: '1' }]]);
job.batch?.add([
  [MemberJob, { id: 1 }],
  // @ts-expect-error -- the second job takes the payload of SummaryJob
  [SummaryJob, { id: 2 }],
]);
// @ts-expect-error -- a job class is needed
job.batch?.add([[{ job: 'x' }, {}]]);
// @ts-expect-error -- a payload is JSON: no Date
job.batch?.add([[DateJob, { at: new Date() }]]);
// @ts-expect-error -- a job that keeps a value its class does not declare is no continuation of the batch
job.batch?.add([[ValueJob, {}]]);
