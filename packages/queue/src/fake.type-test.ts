// What the fakes accept — checked by `tsc` (typecheck), never run.
import type { Connection, Transaction } from '@marmeon/database';
import * as v from 'valibot';
import type { JobPayload } from './job.ts';
import type { Queue } from './queue.ts';
import { fakeJobContext, type QueueFake } from './testing.ts';

class Mailing {
  static readonly job = 'test.mailing';
  static readonly schema = v.object({ id: v.number() });
  handle(_payload: JobPayload<typeof Mailing>): void {}
}

export function JobContextAssertions() {
  const job = fakeJobContext({ attempt: 2, queue: 'mail' });

  job.assertFailed().assertFailed('x').assertFailed(/x/).assertFailed(TypeError);
  job.assertReleased().assertReleased(30).assertReleased({ minutes: 5 });
  // @ts-expect-error — a reason is a string, a pattern or an error class
  job.assertFailed(42);
  // @ts-expect-error — a delay is seconds or a duration
  job.assertReleased('soon');
  // @ts-expect-error — an attempt is a number
  fakeJobContext({ attempt: '2' });
}

export function DispatchFilters(queue: QueueFake) {
  queue.assertDispatched(Mailing, undefined, { queue: 'mail', connection: 'redis', delay: { minutes: 5 }, unique: 'k' });
  queue.assertDispatchedTimes(Mailing, 1, { id: 1 }, { queue: 'mail', delay: 60 });
  queue.assertNotDispatched(Mailing, undefined, { connection: 'sync' });
  // @ts-expect-error — the queue is a name
  queue.assertDispatched(Mailing, undefined, { queue: 7 });
  // @ts-expect-error — the delay is seconds or a duration
  queue.assertDispatched(Mailing, undefined, { delay: 'soon' });
  // @ts-expect-error — only assertDispatched matches a unique key
  queue.assertDispatchedTimes(Mailing, 1, undefined, { unique: 'k' });
  // @ts-expect-error — and assertNotDispatched takes none
  queue.assertNotDispatched(Mailing, undefined, { unique: 'k' });
}

export function BatchAndFlowFakes(queue: QueueFake) {
  const batch = queue.batches()[0]!;
  const first: string | undefined = batch.jobs[0]?.job.job;
  const after: string | undefined = batch.then?.id;

  void [first, after];
  queue
    .assertBatched()
    .assertBatched((entry) => entry.allowFailures && entry.jobs.length > 1)
    .assertBatchCount(2)
    .assertNothingBatched();
  queue
    .assertFlowDispatched(Mailing)
    .assertFlowDispatched(Mailing, (flow) => flow.onChildFailure === 'continue' && flow.flows.length === 0);
  // @ts-expect-error — a count is a number
  queue.assertBatchCount('2');
  // @ts-expect-error — the match tests a batch, not a payload
  queue.assertBatched({ name: 'x' });
  // @ts-expect-error — the parent is a job class
  queue.assertFlowDispatched('test.mailing');
  // @ts-expect-error — the match tests a flow whose onChildFailure is `fail` or `continue`
  queue.assertFlowDispatched(Mailing, (flow) => flow.onChildFailure === 'stop');
  // @ts-expect-error — a record is read, not changed
  batch.jobs.push(batch.jobs[0]!);
}

export function JobContextBatchAndFlow() {
  const job = fakeJobContext({
    batch: { id: 'b', name: 'import', totalJobs: 3 },
    children: [{ id: 'c', job: 'test.mailing', status: 'processed' }],
    results: [[Mailing, { id: 1 }]],
  });

  job.assertAdded(Mailing).assertAdded(Mailing, 2);
  const added: readonly { readonly job: unknown; readonly payload: unknown; readonly id: string }[] = job.added;

  void added;
  // @ts-expect-error — a batch needs its id
  fakeJobContext({ batch: { name: 'import' } });
  // @ts-expect-error — a counter is a number
  fakeJobContext({ batch: { id: 'b', totalJobs: '3' } });
  // @ts-expect-error — finished follows from finishedAt
  fakeJobContext({ batch: { id: 'b', finished: true } });
  // @ts-expect-error — cancelled follows from cancelledAt
  fakeJobContext({ batch: { id: 'b', cancelled: true } });
  // @ts-expect-error — processedJobs follows from totalJobs and pendingJobs
  fakeJobContext({ batch: { id: 'b', processedJobs: 1 } });
  // @ts-expect-error — progress follows from totalJobs and pendingJobs
  fakeJobContext({ batch: { id: 'b', progress: 50 } });
  // @ts-expect-error — a child's status is processed, failed or pending
  fakeJobContext({ children: [{ id: 'c', job: 'test.mailing', status: 'done' }] });
  // @ts-expect-error — a result names the class that ran: a string is no job class
  fakeJobContext({ results: [['test.mailing', { id: 1 }]] });
  // @ts-expect-error — assertAdded takes a job class
  job.assertAdded('test.mailing');
  // @ts-expect-error — and a count that is a number
  job.assertAdded(Mailing, '2');
}

export function UsingTakesATransaction(queue: Queue, fake: QueueFake, trx: Transaction<{}>, db: Connection<{}>) {
  queue.using(trx.withSchema('x'));
  fake.using(trx.withSchema('x'));
  // @ts-expect-error — a connection is no transaction
  queue.using(db);
  // @ts-expect-error — a connection is no transaction
  fake.using(db);
}
