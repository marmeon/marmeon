import { Connections } from '@marmeon/database';
import type { PageProps } from '@marmeon/http';
import { Queue, type JobContext } from '@marmeon/queue';
import { createTestApp, type TestApp } from '@marmeon/testing';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import application from '../../bootstrap/app.ts';
import { UserFactory } from '../auth/factories/UserFactory.ts';
import { WARM_UP_TIMEOUT, warmUpDatabase } from '../auth/warm-up.ts';
import type {
  ShowQueueRunLabController,
  ShowQueueRunsLabController,
  StartBatchLabController,
} from './controllers/QueueLabController.ts';
import { CountWordsJob } from './jobs/CountWordsJob.ts';
import { NotifyBatchDoneJob } from './jobs/NotifyBatchDoneJob.ts';
import { SummarizeJob } from './jobs/SummarizeJob.ts';
import { QueueRunRepository } from './QueueRunRepository.ts';

/** `/lab/queue`: a batch and a flow of word counts, read by the user who started them and nobody else. */

beforeAll(warmUpDatabase, WARM_UP_TIMEOUT);

let app: TestApp;
beforeEach(async () => {
  app = await createTestApp(application, { database: 'refresh', env: { LAB_PAGES: 'true' } });
});
afterEach(async () => {
  await app.close();
});

const json = { accept: 'application/json' };
const TEXT = 'the quick brown fox\njumps over\n\nthe lazy dog today';

type User = Awaited<ReturnType<typeof newUser>>;
const newUser = () => app.factory(UserFactory).create();

/** Starts a run as `user` and resolves with the path of its page. */
async function start(user: User, kind: 'batches' | 'flows', text = TEXT) {
  const response = await app.actingAs(user).post(`/lab/queue/${kind}`, { json: { text }, headers: json });
  const location = response.headers.get('location')!;
  expect(location).toMatch(/^\/lab\/queue\/[0-9a-f-]{36}$/);
  return location;
}

/** The props of a run's page, as `user` gets them. */
async function read(user: User, path: string) {
  let props!: PageProps<ShowQueueRunLabController>;
  (await app.actingAs(user).navigating().get(path).assertOk()).assertPage<ShowQueueRunLabController>('lab/QueueRun', (page) => {
    props = page;
  });
  return props;
}

describe('a batch', () => {
  it('queues one job for each line with a `then`, counts as the jobs run and runs `then` only after the last', async () => {
    const ada = await newUser();
    const path = await start(ada, 'batches');
    // A second batch, so a `then` bound to the wrong run would show on one of the two pages.
    const otherPath = await start(ada, 'batches', 'one\ntwo');

    app.queue.assertBatchCount(2);
    app.queue.assertBatched(
      (batch) =>
        batch.name === 'word counts' &&
        batch.jobs.length === 3 &&
        batch.jobs.every((job) => job.job === CountWordsJob) &&
        batch.then?.job === NotifyBatchDoneJob,
    );
    expect(app.queue.batches()[0]!.jobs.map((job) => job.payload)).toEqual([
      { text: 'the quick brown fox' },
      { text: 'jumps over' },
      { text: 'the lazy dog today' },
    ]);

    const queued = await read(ada, path);
    expect(queued).toMatchObject({ kind: 'batch', notified: false, counts: [], summary: null });
    expect(queued.progress).toEqual({
      name: 'word counts',
      progress: 0,
      totalJobs: 3,
      processedJobs: 0,
      failedJobs: 0,
      finished: false,
      cancelled: false,
    });

    // One job only: the counters move, and `then` has not run.
    expect(await app.queue.work({ maxJobs: 1 })).toMatchObject({ processed: 1, failed: 0 });
    const partial = await read(ada, path);
    expect(partial).toMatchObject({ notified: false, counts: [4] });
    expect(partial.progress).toMatchObject({ processedJobs: 1, progress: 33, finished: false });

    // Still not: two of three jobs have ended.
    expect(await app.queue.work({ maxJobs: 1 })).toMatchObject({ processed: 1, failed: 0 });
    expect(await read(ada, path)).toMatchObject({ notified: false, counts: [4, 2] });

    expect(await app.queue.work()).toMatchObject({ failed: 0 });
    const done = await read(ada, path);
    expect(done).toMatchObject({ notified: true, counts: [4, 2, 4] });
    expect(done.progress).toMatchObject({ processedJobs: 3, progress: 100, finished: true });
    // The other run was marked by its own `then`.
    expect(await read(ada, otherPath)).toMatchObject({ notified: true, counts: [1, 1] });
    // Each `then` posted once to `ops`, now and not queued: with `job.signal`, so a timed-out job does not leave the post running.
    app.chat.assertSentCount(2).assertSent({ to: 'ops', title: 'A lab batch is done' }).assertNothingQueued();
  });

  it('posts the end of a batch with the signal of its job: an aborted attempt leaves the run for the retry, a marked run posts nothing', async () => {
    const ada = await newUser();
    const run = await app.container.make(QueueRunRepository).start(ada.id, 'batch');
    const then = app.container.make(NotifyBatchDoneJob);
    const attempt = (signal: AbortSignal) => ({ signal }) as JobContext;
    const controller = new AbortController();
    controller.abort();

    await expect(then.handle({ run: run.id }, attempt(controller.signal))).rejects.toMatchObject({
      reason: 'unavailable',
      message: 'The chat message to destination "ops" was not delivered: the request was aborted.',
    });
    app.chat.assertNothingSent();
    expect((await app.container.make(QueueRunRepository).find(run.id))?.notified_at).toBeNull();

    await then.handle({ run: run.id }, attempt(new AbortController().signal));
    await then.handle({ run: run.id }, attempt(new AbortController().signal));
    app.chat.assertSentCount(1);
    expect((await app.container.make(QueueRunRepository).find(run.id))?.notified_at).not.toBeNull();
  });

  it('discards the end of a batch whose run is gone, and posts nothing', async () => {
    const ada = await newUser();
    const runs = app.container.make(QueueRunRepository);
    const run = await runs.start(ada.id, 'batch');
    await runs.delete(run.id);
    const discarded: string[] = [];
    const attempt = {
      signal: new AbortController().signal,
      discard: (reason: string) => void discarded.push(reason),
    } as unknown as JobContext;

    await app.container.make(NotifyBatchDoneJob).handle({ run: run.id }, attempt);
    expect(discarded).toEqual(['the run no longer exists']);
    app.chat.assertNothingSent();
  });

  it('marks the run and posts nothing when CHAT_WEBHOOKS has no ops entry', async () => {
    await app.close();
    app = await createTestApp(application, {
      database: 'refresh',
      env: { LAB_PAGES: 'true', CHAT_WEBHOOKS: 'alerts=https://chat.invalid/alerts' },
    });
    const ada = await newUser();
    const run = await app.container.make(QueueRunRepository).start(ada.id, 'batch');

    await app.container.make(NotifyBatchDoneJob).handle({ run: run.id }, { signal: new AbortController().signal } as JobContext);
    app.chat.assertNothingSent();
    expect((await app.container.make(QueueRunRepository).find(run.id))?.notified_at).not.toBeNull();
  });

  it.each(['batches', 'flows'] as const)(
    'refuses a text of more than ten lines, and a text of nothing, and queues nothing (%s)',
    async (kind) => {
      const ada = await newUser();
      const long = await app
        .actingAs(ada)
        .post(`/lab/queue/${kind}`, {
          json: { text: Array.from({ length: 11 }, (_, i) => `line ${i}`).join('\n') },
          headers: json,
        })
        .assertUnprocessable();
      long.assertInvalid<StartBatchLabController>({ text: 'The text has 11 lines; the most is 10.' });
      const empty = await app
        .actingAs(ada)
        .post(`/lab/queue/${kind}`, { json: { text: '   ' }, headers: json })
        .assertUnprocessable();
      empty.assertInvalid<StartBatchLabController>({ text: 'The text field is required.' });
      app.queue.assertNothingDispatched();
      await app.assertDatabaseCount('lab_queue_runs', 0);
    },
  );
});

describe('a flow', () => {
  it('runs the children, then the parent, which receives their results; the page shows its result', async () => {
    const ada = await newUser();
    const path = await start(ada, 'flows');

    app.queue.assertFlowDispatched(
      SummarizeJob,
      (flow) => flow.children.length === 3 && flow.children.every((child) => child.job === CountWordsJob),
    );
    expect(await read(ada, path)).toMatchObject({ kind: 'flow', summary: null });

    // One child ran: the parent waits for the others.
    expect(await app.queue.work({ maxJobs: 1 })).toMatchObject({ processed: 1, failed: 0 });
    expect(await read(ada, path)).toMatchObject({ summary: null });

    expect(await app.queue.work()).toMatchObject({ failed: 0 });
    const done = await read(ada, path);
    // Ten words in three lines: the parent added up what its children returned.
    expect(done).toMatchObject({ kind: 'flow', summary: { lines: 3, words: 10 } });
    expect(done.progress).toMatchObject({ finished: true, progress: 100 });
  });
});

describe('who may read a run', () => {
  it('answers 404 to another user, for the page and for its results, while the owner reads them', async () => {
    const ada = await newUser();
    const grace = await newUser();
    const batchPath = await start(ada, 'batches');
    const flowPath = await start(ada, 'flows');
    await app.queue.work();

    for (const path of [batchPath, flowPath]) {
      await app.actingAs(grace).get(path, { headers: json }).assertNotFound();
      await app.actingAs(grace).navigating().get(path).assertNotFound();
      await app.actingAs(ada).get(path, { headers: json }).assertOk();
    }
    // The queue's own id opens nothing: the address takes the run's id, which is another value.
    const [run] = await app.make(QueueRunRepository).recent(ada.id);
    await app.actingAs(ada).get(`/lab/queue/${run!.batch_id}`, { headers: json }).assertNotFound();
    // Nor does a value that cannot be an id.
    await app.actingAs(ada).get('/lab/queue/not-an-id', { headers: json }).assertNotFound();
  });

  it("lists only the signed-in user's own runs", async () => {
    const ada = await newUser();
    const grace = await newUser();
    const mine = (await start(ada, 'batches')).split('/').pop()!;
    await start(grace, 'flows');
    (await app.actingAs(ada).navigating().get('/lab/queue').assertOk()).assertPage<ShowQueueRunsLabController>(
      'lab/QueueRuns',
      (page) => {
        expect(page.runs).toEqual([{ id: mine, kind: 'batch' }]);
      },
    );
  });

  it('sends a guest to sign in', async () => {
    const id = crypto.randomUUID();
    await app.get('/lab/queue', { headers: json }).assertUnauthorized();
    await app.get(`/lab/queue/${id}`, { headers: json }).assertUnauthorized();
    await app.post('/lab/queue/batches', { json: { text: 'a' }, headers: json }).assertUnauthorized();
    await app.post('/lab/queue/flows', { json: { text: 'a' }, headers: json }).assertUnauthorized();
    app.queue.assertNothingDispatched();
    await app.assertDatabaseCount('lab_queue_runs', 0);
  });

  it('refuses an account whose address is not confirmed', async () => {
    const eve = await app.factory(UserFactory).state('unverified').create();
    await app
      .actingAs(eve)
      .post('/lab/queue/batches', { json: { text: 'a' }, headers: json })
      .assertForbidden();
    await app
      .actingAs(eve)
      .post('/lab/queue/flows', { json: { text: 'a' }, headers: json })
      .assertForbidden();
    await app.actingAs(eve).get('/lab/queue').assertRedirect('/email/verify');
    app.queue.assertNothingDispatched();
    await app.assertDatabaseCount('lab_queue_runs', 0);
  });

  it('limits a user, not an address: ten starts a minute for each', async () => {
    const ada = await newUser();
    const bob = await newUser();
    for (let i = 0; i < 10; i++)
      await app
        .actingAs(ada)
        .post('/lab/queue/batches', { json: { text: 'a' }, headers: json })
        .assertRedirect();
    await app
      .actingAs(ada)
      .post('/lab/queue/batches', { json: { text: 'a' }, headers: json })
      .assertStatus(429);
    await app
      .actingAs(ada)
      .post('/lab/queue/flows', { json: { text: 'a' }, headers: json })
      .assertStatus(429);
    await app
      .actingAs(bob)
      .post('/lab/queue/batches', { json: { text: 'a' }, headers: json })
      .assertRedirect();
    await app.assertDatabaseCount('lab_queue_runs', 11);
  });

  it('is a 404 unless the lab is on, for a signed-in user as well', async () => {
    await app.close();
    app = await createTestApp(application, { database: 'refresh', env: { LAB_PAGES: 'false' } });
    const ada = await newUser();
    const id = crypto.randomUUID();
    await app.get('/lab/queue', { headers: json }).assertNotFound();
    await app.get(`/lab/queue/${id}`, { headers: json }).assertNotFound();
    await app.actingAs(ada).get('/lab/queue', { headers: json }).assertNotFound();
    await app.actingAs(ada).get(`/lab/queue/${id}`, { headers: json }).assertNotFound();
    for (const kind of ['batches', 'flows']) {
      await app.post(`/lab/queue/${kind}`, { json: { text: 'a' }, headers: json }).assertNotFound();
      await app
        .actingAs(ada)
        .post(`/lab/queue/${kind}`, { json: { text: 'a' }, headers: json })
        .assertNotFound();
    }
    app.queue.assertNothingDispatched();
    await app.assertDatabaseCount('lab_queue_runs', 0);
  });

  it('answers 404 for an owned run whose batch the queue no longer has', async () => {
    const ada = await newUser();
    const path = await start(ada, 'batches');
    const runs = app.make(QueueRunRepository);
    await runs.update(path.split('/').pop()!, { batch_id: crypto.randomUUID() });
    await app.actingAs(ada).get(path, { headers: json }).assertNotFound();
  });
});

describe('the start page', () => {
  it('lists the latest ten runs, newest first', async () => {
    const ada = await newUser();
    // Written through the repository: eleven starts through the route would pass its limit of ten a minute.
    const runs = app.make(QueueRunRepository);
    const ids: string[] = [];
    for (let i = 0; i < 11; i++) {
      // A stamp each second, so the order does not depend on the clock of the test.
      const run = await runs.insert({
        user_id: ada.id,
        kind: 'batch',
        batch_id: crypto.randomUUID(),
        created_at: new Date(Date.UTC(2031, 0, 1, 0, 0, i)),
      });
      ids.push(run.id);
    }
    (await app.actingAs(ada).navigating().get('/lab/queue').assertOk()).assertPage<ShowQueueRunsLabController>(
      'lab/QueueRuns',
      (page) => {
        expect(page.runs.map((run) => run.id)).toEqual(ids.slice(1).reverse());
      },
    );
  });
});

describe('a start that fails', () => {
  class FailingAttach extends QueueRunRepository {
    override attach(): Promise<void> {
      throw new Error('the attach failed');
    }
  }

  it.each(['batches', 'flows'] as const)('leaves no row and no work when attaching fails (%s)', async (kind) => {
    await app.close();
    app = await createTestApp(application, {
      database: 'refresh',
      env: { LAB_PAGES: 'true' },
      override: (c) => c.bind(QueueRunRepository, (scope) => new FailingAttach(scope.make(Connections))),
    });
    const ada = await newUser();
    await app
      .actingAs(ada)
      .post(`/lab/queue/${kind}`, { json: { text: 'a' }, headers: json })
      .assertStatus(500);
    app.queue.assertNothingDispatched();
    await app.assertDatabaseCount('lab_queue_runs', 0);
  });

  it.each(['batches', 'flows'] as const)('leaves no row when the dispatch fails (%s)', async (kind) => {
    await app.close();
    app = await createTestApp(application, { database: 'refresh', env: { LAB_PAGES: 'true' } });
    const ada = await newUser();
    const queue = app.make(Queue);
    vi.spyOn(queue, 'batch').mockRejectedValue(new Error('the dispatch failed'));
    vi.spyOn(queue, 'flow').mockRejectedValue(new Error('the dispatch failed'));
    await app
      .actingAs(ada)
      .post(`/lab/queue/${kind}`, { json: { text: 'a' }, headers: json })
      .assertStatus(500);
    await app.assertDatabaseCount('lab_queue_runs', 0);
  });
});
