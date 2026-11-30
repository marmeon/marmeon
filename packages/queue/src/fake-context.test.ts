import { AssertionError } from 'node:assert';
import { describe, expect, it } from 'vitest';
import { fakeJobContext, FakeJobContext } from './testing.ts';
import { JobOnceBusyError } from './locks.ts';
import { QueueError } from './registry.ts';
import { JobTimeoutError } from './worker.ts';

class PaymentDeclined extends Error {}

/** A job in the shape the framework runs: `handle(payload, job)`. */
async function handle(job: FakeJobContext, action: (job: FakeJobContext) => void | Promise<void>): Promise<FakeJobContext> {
  await action(job);
  return job;
}

describe('fakeJobContext()', () => {
  it('gives a job an id, a name, an attempt and the other fields, from its options or by default', () => {
    expect(fakeJobContext()).toMatchObject({ name: 'test.job', attempt: 1, tries: 1, queue: 'default', connection: 'fake' });
    expect(fakeJobContext().id).not.toBe(fakeJobContext().id);
    const job = fakeJobContext({ id: 'abc', name: 'mail.send', attempt: 2, tries: 5, queue: 'mail', connection: 'redis' });
    expect(job).toBeInstanceOf(FakeJobContext);
    expect(job).toMatchObject({ id: 'abc', name: 'mail.send', attempt: 2, tries: 5, queue: 'mail', connection: 'redis' });
    expect(job.signal.aborted).toBe(false);
  });

  it('records a release and asserts its delay, in seconds or as a duration', async () => {
    const job = await handle(fakeJobContext({ name: 'mail.send' }), (j) => j.release(30));
    expect(job.released).toEqual({ delaySeconds: 30 });
    job.assertReleased().assertReleased(30).assertReleased({ seconds: 30 }).assertNotFailed();
    expect(() => job.assertReleased(10)).toThrow(AssertionError);
    expect(() => job.assertReleased(10)).toThrow('Expected mail.send to be released after 10 s, but it was released after 30 s.');
    expect(() => job.assertNotReleased()).toThrow('Expected mail.send not to be released, but it was released after 30 s.');
    expect(() => job.assertDiscarded()).toThrow('Expected mail.send to be discarded, but it was released after 30 s.');
    expect(() => job.assertFailed()).toThrow('Expected mail.send to fail, but it was released after 30 s.');
  });

  it('releases for 0 seconds without a delay, and refuses the delays a worker refuses', () => {
    const job = fakeJobContext();
    job.release();
    expect(job.released).toEqual({ delaySeconds: 0 });
    for (const [delay, error] of [[-1, QueueError], [Number.NaN, TypeError], [2147483648, QueueError]] as const) {
      const other = fakeJobContext();
      expect(() => other.release(delay)).toThrow(error);
      // A refused delay is no request: the job may still ask for something else.
      other.fail('x');
      expect(other.failed).toEqual({ reason: 'x' });
    }
    const limit = fakeJobContext();
    limit.release(2147483647);
    limit.assertReleased(2147483647);
  });

  it('records a failure and asserts its reason: a string, a pattern or an error class', async () => {
    const job = await handle(fakeJobContext({ name: 'pay' }), (j) => j.fail('card declined: 4242'));
    job.assertFailed().assertFailed('card declined: 4242').assertFailed(/declined/).assertNotReleased();
    expect(() => job.assertFailed('declined')).toThrow('Expected pay to fail with the reason "declined", but it failed with "card declined: 4242".');
    expect(() => job.assertFailed(/expired/)).toThrow(AssertionError);
    expect(() => job.assertFailed(PaymentDeclined)).toThrow('Expected pay to fail with an error of PaymentDeclined, but it failed with "card declined: 4242".');
    expect(() => job.assertNotFailed()).toThrow('Expected pay not to fail, but it failed with "card declined: 4242".');

    const error = new PaymentDeclined('card declined');
    const withError = await handle(fakeJobContext(), (j) => j.fail(error));
    expect(withError.failed).toEqual({ reason: error });
    withError.assertFailed(PaymentDeclined).assertFailed(Error).assertFailed('card declined').assertFailed(/^card/);
    expect(() => withError.assertFailed(TypeError)).toThrow('but it failed with PaymentDeclined: card declined.');
  });

  it('is not fooled by a global pattern, whose lastIndex moves between tests', () => {
    const job = fakeJobContext();
    job.fail('x');
    const pattern = /x/g;
    job.assertFailed(pattern).assertFailed(pattern);
  });

  it('records a discard with its reason', async () => {
    const job = await handle(fakeJobContext({ name: 'mail.send' }), (j) => j.discard('user no longer exists'));
    expect(job.discarded).toEqual({ reason: 'user no longer exists' });
    job.assertDiscarded().assertNotReleased().assertNotFailed();
    expect(() => fakeJobContext({ name: 'mail.send' }).assertDiscarded()).toThrow('Expected mail.send to be discarded, but it asked for nothing.');
    const bare = fakeJobContext();
    bare.discard();
    expect(bare.discarded).toEqual({ reason: undefined });
  });

  it('keeps the first request, as a worker does: a second one changes nothing', () => {
    const job = fakeJobContext();
    job.release(30);
    job.fail('late');
    job.discard('later');
    job.release(60);
    expect(job.released).toEqual({ delaySeconds: 30 });
    expect(job.failed).toBeUndefined();
    expect(job.discarded).toBeUndefined();
    job.assertReleased(30).assertNotFailed();

    const failing = fakeJobContext();
    failing.fail('first');
    failing.release(5);
    failing.assertFailed('first').assertNotReleased();
  });

  it('aborts its signal with a JobTimeoutError on timeOut()', () => {
    const job = fakeJobContext({ name: 'slow' });
    job.timeOut();
    expect(job.signal.aborted).toBe(true);
    expect(job.signal.reason).toBeInstanceOf(JobTimeoutError);
    job.timeOut();
    expect(job.signal.reason).toBeInstanceOf(JobTimeoutError);
  });

  it('runs once() for a key once per context, and keeps the rules of the real one', async () => {
    const job = fakeJobContext();
    let runs = 0;
    expect(await job.once('mail:1', () => void runs++)).toBe(true);
    expect(await job.once('mail:1', () => void runs++)).toBe(false);
    expect(await job.once('mail:2', () => void runs++, { for: { hours: 1 } })).toBe(true);
    expect(runs).toBe(2);
    // Another context knows nothing of it.
    expect(await fakeJobContext().once('mail:1', () => void runs++)).toBe(true);
    expect(runs).toBe(3);

    // No marker without success: a throwing fn runs again on the next call.
    await expect(job.once('flaky', () => { throw new Error('boom'); })).rejects.toThrow('boom');
    expect(await job.once('flaky', () => void runs++)).toBe(true);

    await expect(job.once('', () => {})).rejects.toThrow(QueueError);
    await expect(job.once('k', () => {}, { for: 2147483648 })).rejects.toThrow(QueueError);
    await expect(job.once('k', () => {}, { for: 0 })).rejects.toThrow(QueueError);
  });

  it('refuses an option it does not know and an attempt or tries that is no whole number from 1', () => {
    expect(() => fakeJobContext({ atempt: 2 } as never)).toThrow('Unknown option "atempt" for fakeJobContext()');
    for (const bad of [0, -1, 1.5, Number.NaN, '2' as never]) {
      expect(() => fakeJobContext({ attempt: bad })).toThrow(TypeError);
      expect(() => fakeJobContext({ tries: bad })).toThrow(/tries must be a whole number from 1/);
    }
    // An attempt past `tries` is allowed: a released attempt may be given back without being used up.
    expect(fakeJobContext({ attempt: 3, tries: 1 }).attempt).toBe(3);
  });

  it('refuses a second once() on a key while the first still runs, as the real one does', async () => {
    const job = fakeJobContext();
    const gate = Promise.withResolvers<void>();
    let runs = 0;
    const first = job.once('k', async () => {
      runs++;
      await gate.promise;
    });
    await expect(job.once('k', () => void runs++)).rejects.toThrow(JobOnceBusyError);
    // A different key never waits for the one that is busy.
    expect(await job.once('other', () => void runs++)).toBe(true);
    gate.resolve();
    expect(await first).toBe(true);
    expect(runs).toBe(2);
    // The lock is free again afterwards.
    expect(await job.once('k', () => void runs++)).toBe(false);
  });

  it('refuses a reason that is neither a string, a pattern nor a class, at run time', () => {
    const job = fakeJobContext();
    job.fail('x');
    expect(() => job.assertFailed(42 as never)).toThrow(TypeError);
  });
});
