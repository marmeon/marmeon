import { inspect } from 'node:util';
import { AssertionError } from 'node:assert';
import * as v from 'valibot';
import { describe, expect, it } from 'vitest';
import { fakeJobContext, FakeJobContext } from './testing.ts';
import { JobOnceBusyError } from './locks.ts';
import { JobPayloadError } from './runner.ts';
import { QueueError } from './registry.ts';
import { JobResultError } from './results.ts';
import { JobTimeoutError } from './worker.ts';

class PaymentDeclined extends Error {}

class ResizeJob {
  static readonly job = 'test.resize';
  static readonly schema = v.object({ n: v.number() });
  static readonly result = v.object({ url: v.string() });
  handle(): { url: string } {
    return { url: 'x' };
  }
}

class ThumbnailJob {
  static readonly job = 'test.thumbnail';
  static readonly schema = v.object({ n: v.number() });
  static readonly result = v.object({ size: v.number() });
  handle(): { size: number } {
    return { size: 1 };
  }
}

class WhenJob {
  static readonly job = 'test.when';
  static readonly schema = v.object({});
  static readonly result = v.object({ at: v.date() });
  handle(): void {}
}

class TextJob {
  static readonly job = 'test.text';
  static readonly schema = v.object({});
  static readonly result = v.object({ at: v.string() });
  handle(): void {}
}

class ElsewhereJob {
  static readonly job = 'test.elsewhere';
  static readonly schema = v.object({});
  static readonly connection = 'other-x';
  handle(): void {}
}

/** Keeps its payload and its result encrypted. */
class SecretJob {
  static readonly job = 'test.secret';
  static readonly schema = v.object({ token: v.string() });
  static readonly result = v.object({ card: v.number() });
  static readonly encrypted = true;
  handle(): { card: number } {
    return { card: 1 };
  }
}

class NoResultJob {
  static readonly job = 'test.no-result';
  static readonly schema = v.object({});
  handle(): void {}
}

/** Encrypted, and its schema and its `static result` throw with the value in an own property of the error. */
class ThrowingSecretJob {
  static readonly job = 'test.throwing-secret';
  static readonly schema = v.pipe(
    v.string(),
    v.transform((href) => new URL(href)),
  );

  static readonly result = v.pipe(
    v.string(),
    v.transform((href) => new URL(href)),
  );

  static readonly encrypted = true;
  handle(): string {
    return '';
  }
}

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
    for (const [delay, error] of [
      [-1, QueueError],
      [Number.NaN, TypeError],
      [2147483648, QueueError],
    ] as const) {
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

    job
      .assertFailed()
      .assertFailed('card declined: 4242')
      .assertFailed(/declined/)
      .assertNotReleased();
    expect(() => job.assertFailed('declined')).toThrow(
      'Expected pay to fail with the reason "declined", but it failed with "card declined: 4242".',
    );
    expect(() => job.assertFailed(/expired/)).toThrow(AssertionError);
    expect(() => job.assertFailed(PaymentDeclined)).toThrow(
      'Expected pay to fail with an error of PaymentDeclined, but it failed with "card declined: 4242".',
    );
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
    expect(() => fakeJobContext({ name: 'mail.send' }).assertDiscarded()).toThrow(
      'Expected mail.send to be discarded, but it asked for nothing.',
    );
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
    await expect(
      job.once('flaky', () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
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

describe('fakeJobContext() as a member of a batch or a parent of a flow', () => {
  const batchId = '0b9a39ae-1c8b-4c4f-9a21-3f3f8a0d9a11';

  it('has no batch, no children and no results unless given', async () => {
    const job = fakeJobContext();

    expect(job.batch).toBeUndefined();
    expect(job.added).toEqual([]);
    expect(await job.children()).toEqual([]);
    expect(await job.childResults(ResizeJob)).toEqual([]);
  });

  it('gives job.batch an id and a get() that reads a snapshot with defaults, and the fields given', async () => {
    const job = fakeJobContext({ batch: { id: batchId } });

    expect(job.batch?.id).toBe(batchId);
    expect(await job.batch?.get()).toEqual({
      id: batchId,
      name: undefined,
      kind: 'batch',
      totalJobs: 0,
      pendingJobs: 0,
      processedJobs: 0,
      failedJobs: 0,
      failedJobIds: [],
      progress: 100,
      allowFailures: false,
      createdAt: 0,
      cancelledAt: undefined,
      finishedAt: undefined,
      finished: false,
      cancelled: false,
    });
    const given = fakeJobContext({ batch: { id: batchId, name: 'import', totalJobs: 4, pendingJobs: 3, cancelledAt: 5 } });

    expect(await given.batch?.get()).toMatchObject({
      id: batchId,
      name: 'import',
      totalJobs: 4,
      pendingJobs: 3,
      processedJobs: 1,
      progress: 25,
      cancelledAt: 5,
      cancelled: true,
      finished: false,
    });
    const done = await fakeJobContext({ batch: { id: batchId, finishedAt: 9 } }).batch?.get();

    expect(done).toMatchObject({ finishedAt: 9, finished: true, cancelled: false });
  });

  it('answers cancelled() from the snapshot: false by default, true with cancelledAt, and false when the batch is only finished', async () => {
    expect(await fakeJobContext({ batch: { id: batchId } }).batch!.cancelled()).toBe(false);
    expect(await fakeJobContext({ batch: { id: batchId, cancelledAt: 5 } }).batch!.cancelled()).toBe(true);
    expect(await fakeJobContext({ batch: { id: batchId, finishedAt: 9 } }).batch!.cancelled()).toBe(false);
  });

  it('hands out a copy of the snapshot on each get(), which add() does not change', async () => {
    const job = fakeJobContext({ batch: { id: batchId, totalJobs: 2, pendingJobs: 2, failedJobIds: ['x'] } });
    const first = await job.batch!.get();

    (first!.failedJobIds as string[]).push('y');
    (first as { pendingJobs: number }).pendingJobs = 0;
    await job.batch!.add([[ResizeJob, { n: 1 }]]);
    expect(await job.batch!.get()).toMatchObject({ totalJobs: 2, pendingJobs: 2, failedJobIds: ['x'] });
  });

  it('derives processedJobs, progress, finished and cancelled from what is given, as a real batch does', async () => {
    const running = await fakeJobContext({
      batch: { id: batchId, totalJobs: 8, pendingJobs: 6, failedJobIds: ['x'] },
    }).batch!.get();

    expect(running).toMatchObject({
      processedJobs: 2,
      progress: 25,
      failedJobs: 1,
      failedJobIds: ['x'],
      finished: false,
      cancelled: false,
    });
    // Failed jobs count the ids given, unless given.
    expect(
      await fakeJobContext({ batch: { id: batchId, totalJobs: 8, pendingJobs: 6, failedJobs: 2 } }).batch!.get(),
    ).toMatchObject({ failedJobs: 2, failedJobIds: [] });
    // A finished batch has only failed jobs left.
    expect(
      await fakeJobContext({
        batch: { id: batchId, totalJobs: 3, pendingJobs: 1, failedJobIds: ['x'], finishedAt: 4 },
      }).batch!.get(),
    ).toMatchObject({ processedJobs: 2, finished: true });
  });

  it('refuses a snapshot that contradicts itself: derived fields given, more pending or failed than total, finished with jobs left', () => {
    const refused = (batch: Record<string, unknown>, message: string | RegExp) =>
      expect(() => fakeJobContext({ batch: { id: batchId, ...batch } as never })).toThrow(message);

    refused(
      { totalJobs: 8, pendingJobs: 6, processedJobs: 7 },
      'batch takes no "processedJobs": it follows from totalJobs and pendingJobs.',
    );
    refused({ progress: 80 }, 'batch takes no "progress": it follows from totalJobs and pendingJobs.');
    refused({ totalJobs: 2, pendingJobs: 3 }, 'batch has more pending jobs (3) than totalJobs (2).');
    refused(
      { totalJobs: 2, pendingJobs: 2, failedJobs: 3 },
      'batch has more failed jobs (3) than pendingJobs (2): a failed job counts as pending until a retry succeeds.',
    );
    refused(
      { totalJobs: 1, pendingJobs: 1, failedJobIds: ['a', 'b'] },
      'batch has more failed jobs (2) than pendingJobs (1): a failed job counts as pending until a retry succeeds.',
    );
    refused(
      { totalJobs: 3, pendingJobs: 0, failedJobs: 2 },
      'batch has more failed jobs (2) than pendingJobs (0): a failed job counts as pending until a retry succeeds.',
    );
    refused(
      { totalJobs: 3, pendingJobs: 2, finishedAt: 5 },
      'batch is finished (finishedAt) while pendingJobs (2) is not failedJobs (0)',
    );
    refused({ totalJobs: 3, pendingJobs: 2, failedJobs: 1, finishedAt: 5 }, /while pendingJobs \(2\) is not failedJobs \(1\)/);
  });

  it('refuses a child outcome that is no { id, job, status }', () => {
    const refused = (children: unknown[]) =>
      expect(() => fakeJobContext({ children: children as never })).toThrow('each of children is { id, job, status }');

    refused(['a']);
    refused([null]);
    refused([{ id: 'a', job: 'x' }]);
    refused([{ id: 1, job: 'x', status: 'failed' }]);
    refused([{ id: 'a', job: 2, status: 'failed' }]);
    refused([{ id: 'a', job: 'x', status: 'done' }]);
    refused([{ id: 'a', job: 'x', status: 'failed', extra: true }]);
    refused([
      { id: 'a', job: 'x', status: 'processed' },
      { id: 'b', job: 'x', status: undefined },
    ]);
  });

  it('refuses a batch option that is no batch, with no id, with a field a real batch derives, or with a wrong value', () => {
    const refused = (batch: unknown, message: string | RegExp) =>
      expect(() => fakeJobContext({ batch: batch as never })).toThrow(message);

    refused('b', /batch is an object with the batch's id/);
    refused(null, /batch is an object/);
    refused({}, /batch needs its id/);
    refused({ id: 7 }, /batch needs its id/);
    refused({ id: '' }, /batch needs its id/);
    refused({ id: batchId, total: 3 }, 'batch has no field "total" — it takes id, name, kind');
    refused({ id: batchId, finished: true }, 'batch takes no "finished": it follows from finishedAt.');
    refused({ id: batchId, cancelled: true }, 'batch takes no "cancelled": it follows from cancelledAt.');
    refused({ id: batchId, totalJobs: '3' }, 'totalJobs must be a whole number from 0, not 3.');
    refused({ id: batchId, pendingJobs: -1 }, /pendingJobs must be a whole number from 0/);
    refused({ id: batchId, kind: 'job' }, /kind is "batch" or "flow"/);
    refused({ id: batchId, failedJobIds: 'a' }, /failedJobIds is a list of ids/);
    refused({ id: batchId, cancelledAt: 'now' }, /cancelledAt is a time in epoch ms/);
    expect(() => fakeJobContext({ children: {} as never })).toThrow('children is a list of outcomes');
    expect(() => fakeJobContext({ results: {} as never })).toThrow('results is a list of [Job, value] pairs');
    expect(() => fakeJobContext({ results: [ResizeJob] as never })).toThrow('each of results is a job class and its value');
    expect(() => fakeJobContext({ results: [['test.resize', { url: 'a' }]] as never })).toThrow(
      'each of results is a job class and its value',
    );
  });

  it('refuses add() to a batch that is finished, cancelled or a flow, with the real text, and records nothing', async () => {
    for (const batch of [{ finishedAt: 5 }, { cancelledAt: 5 }, { kind: 'flow' as const }]) {
      const job = fakeJobContext({ batch: { id: batchId, ...batch } });

      await expect(job.batch!.add([[ResizeJob, { n: 1 }]])).rejects.toThrow(
        `The batch ${batchId} takes no more jobs: it is finished, cancelled, a flow or gone.`,
      );
      expect(job.added).toEqual([]);
    }
  });

  it('checks the payload before it says the batch takes no more jobs, as the worker does', async () => {
    const job = fakeJobContext({ batch: { id: batchId, cancelledAt: 5 } });

    await expect(job.batch!.add([[ResizeJob, { n: 'one' }]] as never)).rejects.toBeInstanceOf(JobPayloadError);
    await expect(job.batch!.add([[ElsewhereJob, {}]])).rejects.toThrow('runs on the queue connection');
    await expect(job.batch!.add([])).rejects.toThrow('add() needs at least one job.');
    await expect(job.batch!.add([[ResizeJob, { n: 1 }]])).rejects.toThrow(`The batch ${batchId} takes no more jobs`);
  });

  it('refuses what add() refuses before anything is recorded: the list, a value that is no job class, another connection, a payload the schema rejects', async () => {
    const job = fakeJobContext({ batch: { id: batchId } });
    const add = (jobs: unknown) => job.batch!.add(jobs as never);

    await expect(add([])).rejects.toThrow('add() needs at least one job.');
    await expect(add('x')).rejects.toThrow('add() needs at least one job.');
    await expect(add([ResizeJob])).rejects.toThrow('Each job to add is a job class and its payload: [SendMailJob, { … }].');
    await expect(add([['x', {}]])).rejects.toThrow(/Only job classes can be dispatched/);
    await expect(add([[ElsewhereJob, {}]])).rejects.toThrow(
      'test.elsewhere runs on the queue connection "other-x", but the batch lives on "fake": a batch keeps its jobs on one connection.',
    );
    await expect(
      add([
        [ResizeJob, { n: 1 }],
        [ResizeJob, { n: 'one' }],
      ]),
    ).rejects.toThrow(JobPayloadError);
    await expect(add([[ResizeJob, { n: 1n }]])).rejects.toThrow(JobPayloadError);
    await expect(add([[ResizeJob, { n: new Date() }]])).rejects.toThrow(JobPayloadError);
    // The first job was fine, and is not kept: nothing is recorded when one is refused.
    expect(job.added).toEqual([]);
    await expect(
      fakeJobContext({ connection: 'other-x', batch: { id: batchId } }).batch!.add([[ElsewhereJob, {}]]),
    ).resolves.toHaveLength(1);
  });

  it('names no value of an encrypted job in the refusal of its payload', async () => {
    const job = fakeJobContext({ batch: { id: batchId } });
    const error = await job.batch!.add([[SecretJob, { token: 5 }]] as never).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(JobPayloadError);
    expect((error as Error).message).not.toContain('5');
    expect((error as Error).message).toContain('token');
  });

  it('builds the text of a failed assertAdded only when it fails: a passing one reads no payload again', async () => {
    let reads = 0;
    const payload = {
      n: 1,
      toJSON() {
        reads += 1;
        if (reads > 1) throw new Error('read again');

        return { n: 1 };
      },
    };
    const job = fakeJobContext({ name: 'import.chunk', batch: { id: batchId } });

    await job.batch!.add([[ResizeJob, payload]]);
    expect(reads).toBe(1);
    job.assertAdded(ResizeJob).assertAdded(ResizeJob, 1).assertAdded(NoResultJob, 0);
    expect(reads).toBe(1);
    // A payload whose JSON cannot be read for the text does not turn the assertion's failure into another error.
    expect(() => job.assertAdded(ResizeJob, 2)).toThrow(AssertionError);
    expect(() => job.assertAdded(ResizeJob, 2)).toThrow(
      'Expected import.chunk to add ResizeJob (test.resize) 2 times, but it added it 1 time; it added: ResizeJob (object that has no JSON).',
    );
  });

  it('resolves children() with a copy of the outcomes given', async () => {
    const children = [
      { id: 'a', job: 'test.resize', status: 'processed' },
      { id: 'b', job: 'test.resize', status: 'failed' },
    ] as const;
    const job = fakeJobContext({ children });

    expect(await job.children()).toEqual(children);
    expect(await job.children()).not.toBe(children);
    // Each call reads afresh: changing what one returned changes nothing.
    const first = (await job.children()) as unknown as { id: string; status: string }[];

    first.push({ id: 'z', status: 'pending' } as never);
    first[0]!.id = 'changed';
    expect(await job.children()).toEqual(children);
    // And what the test passed in is not the context's: changing it afterwards changes nothing.
    const mine = [{ id: 'a', job: 'x', status: 'pending' as const }];
    const other = fakeJobContext({ children: mine });

    mine[0]!.id = 'b';
    expect(await other.children()).toEqual([{ id: 'a', job: 'x', status: 'pending' }]);
  });

  it('reads childResults(Job) from the results of that class, in order, and no others', async () => {
    const job = fakeJobContext({
      results: [
        [ResizeJob, { url: 'a' }],
        [ThumbnailJob, { size: 2 }],
        [ResizeJob, { url: 'b' }],
      ],
    });

    expect(await job.childResults(ResizeJob)).toEqual([{ url: 'a' }, { url: 'b' }]);
    expect(await job.childResults(ThumbnailJob)).toEqual([{ size: 2 }]);
  });

  it('reads a result through JSON, as a worker stores it: a Date is its ISO text, a value without JSON is refused', async () => {
    const rejected = await fakeJobContext({ results: [[WhenJob, { at: new Date(0) }]] })
      .childResults(WhenJob)
      .catch((caught: unknown) => caught);

    expect(rejected).toBeInstanceOf(JobResultError);
    expect(await fakeJobContext({ results: [[TextJob, { at: new Date(0) }]] }).childResults(TextJob)).toEqual([
      { at: '1970-01-01T00:00:00.000Z' },
    ]);
    await expect(fakeJobContext({ results: [[ResizeJob, undefined]] }).childResults(ResizeJob)).rejects.toThrow(
      'The result of test.resize cannot be stored as JSON (handle() returned undefined).',
    );
    await expect(fakeJobContext({ results: [[ResizeJob, { url: 1n }]] }).childResults(ResizeJob)).rejects.toBeInstanceOf(
      JobResultError,
    );
    const cycle: Record<string, unknown> = {};

    cycle.self = cycle;
    await expect(fakeJobContext({ results: [[ResizeJob, cycle]] }).childResults(ResizeJob)).rejects.toBeInstanceOf(
      JobResultError,
    );
  });

  it('refuses a result of more than 64 KiB, as a worker does', async () => {
    const big = { url: 'x'.repeat(65_536) };

    await expect(fakeJobContext({ results: [[ResizeJob, big]] }).childResults(ResizeJob)).rejects.toBeInstanceOf(JobResultError);
    await expect(fakeJobContext({ results: [[ResizeJob, big]] }).childResults(ResizeJob)).rejects.toThrow(
      /^The result of test\.resize takes 65546 bytes; a result may take at most 65536\./,
    );
    // The JSON fits, the envelope a worker stores around it (15 bytes more) does not.
    await expect(
      fakeJobContext({ results: [[ResizeJob, { url: 'x'.repeat(65_536 - 10) }]] }).childResults(ResizeJob),
    ).rejects.toThrow(/^The result of test\.resize takes 65551 bytes; a result may take at most 65536\./);
    expect(
      await fakeJobContext({ results: [[ResizeJob, { url: 'x'.repeat(65_536 - 25) }]] }).childResults(ResizeJob),
    ).toHaveLength(1);
  });

  it('names no field value when the result of an encrypted job is refused', async () => {
    const error = await fakeJobContext({ results: [[SecretJob, { card: 'visa-4242' }]] })
      .childResults(SecretJob)
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(JobResultError);
    expect((error as Error).message).not.toContain('visa-4242');
    expect((error as Error).message).toContain('card');
    const noJson = await fakeJobContext({ results: [[SecretJob, { card: 1n }]] })
      .childResults(SecretJob)
      .catch((caught: unknown) => caught);

    expect((noJson as Error).message).toBe(
      'The result of test.secret cannot be stored as JSON (a cycle, a BigInt or a throwing toJSON()).',
    );
  });

  it('checks a result against the static result, as a worker does: JobResultError for a value the schema rejects', async () => {
    const job = fakeJobContext({
      results: [
        [ResizeJob, { url: 'a' }],
        [ResizeJob, { url: 42 }],
      ],
    });
    const error = await job.childResults(ResizeJob).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(JobResultError);
    expect((error as JobResultError).message).toContain('The result of test.resize does not match its static result');
    // Other classes' results are not read, so they are not checked either.
    expect(await fakeJobContext({ results: [[ResizeJob, { url: 42 }]] }).childResults(ThumbnailJob)).toEqual([]);
  });

  it('refuses childResults() of a class without a static result, with or without results', async () => {
    await expect(fakeJobContext().childResults(NoResultJob as never)).rejects.toThrow('NoResultJob keeps no result');
    await expect(fakeJobContext({ results: [[NoResultJob, 1]] }).childResults(NoResultJob as never)).rejects.toThrow(QueueError);
  });

  it('lists the new options in the refusal of an unknown one', () => {
    expect(() => fakeJobContext({ results_: [] } as never)).toThrow(
      'it takes id, name, attempt, tries, queue, connection, batch, children, results.',
    );
  });
});

describe('fakeJobContext() and a schema that throws on encrypted data', () => {
  const value = 'payload-secret-77';

  it.each([
    {
      name: 'job.batch.add()',
      says: 'The static schema of test.throwing-secret threw (TypeError).',
      call: (job: FakeJobContext) => job.batch!.add([[ThrowingSecretJob, value as never]]),
    },
    {
      name: 'job.childResults()',
      says: 'The static result of test.throwing-secret threw (TypeError).',
      call: (job: FakeJobContext) => job.childResults(ThrowingSecretJob),
    },
  ])('shows no value in the error of $name', async (one) => {
    let raw: unknown;

    try {
      new URL(value);
    } catch (error) {
      raw = error;
    }

    expect(raw).toMatchObject({ input: value });
    const job = fakeJobContext({
      batch: { id: '0b9a39ae-1c8b-4c4f-9a21-3f3f8a0d9a11' },
      results: [[ThrowingSecretJob, value as never]],
    });
    const error = await one.call(job).then(
      () => undefined,
      (thrown: unknown) => thrown,
    );

    expect((error as Error).message).toContain(one.says);
    expect((error as Error).cause).toBeUndefined();
    expect(inspect(error, { showHidden: true })).not.toContain(value);
    expect(job.added).toEqual([]);
  });
});
