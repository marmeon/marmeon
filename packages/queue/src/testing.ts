/**
 * Test doubles for apps' tests — see `docs/fakes.md#queue`. `createTestApp()` puts a `QueueFake` in as the `Queue`, so an app
 * imports it only to type a variable; `fakeJobContext()` is the one value, for a job's unit test.
 */
export { QueueFake } from './fake.ts';
export type {
  ChainMatch,
  DispatchedBatchRecord,
  DispatchedFlowRecord,
  DispatchedJob,
  DispatchedUnique,
  DispatchFilter,
  DispatchMatch,
} from './fake.ts';
export { fakeJobContext, FakeJobContext } from './fake-context.ts';
export type { AddedJob, FakeJobContextOptions } from './fake-context.ts';
