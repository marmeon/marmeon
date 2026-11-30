// What the fakes accept — checked by `tsc` (typecheck), never run.
import * as v from 'valibot';
import type { JobPayload } from './job.ts';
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
