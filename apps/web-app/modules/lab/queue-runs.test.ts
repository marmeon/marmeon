import { UserFactory } from '#modules/auth';
import { createTestApp } from '@marmeon/testing';
import { beforeAll, expect, it } from 'vitest';
import application from '../../bootstrap/app.ts';
import { WARM_UP_TIMEOUT, warmUpDatabase } from '../auth/warm-up.ts';
import { QueueRunRepository } from './QueueRunRepository.ts';

beforeAll(warmUpDatabase, WARM_UP_TIMEOUT);

it('shows a run once the queue has answered, to its owner', async () => {
  const app = await createTestApp(application, { database: 'refresh' });
  const [ada, eve] = await app.factory(UserFactory).count(2).create();
  const runs = app.make(QueueRunRepository);
  const { id } = await runs.start(ada!.id, 'batch');
  const [batchId, jobId] = [crypto.randomUUID(), crypto.randomUUID()];

  expect(await runs.findOwned(ada!.id, id)).toBeUndefined();
  expect(await runs.recent(ada!.id)).toEqual([]);

  await runs.attach(id, batchId, [jobId, '[1]']);
  const run = await runs.find(id);

  expect(run).toMatchObject({
    id,
    user_id: ada!.id,
    kind: 'batch',
    batch_id: batchId,
    job_ids: [jobId, '[1]'],
    notified_at: null,
  });
  const { id: hers } = await runs.start(eve!.id, 'flow');
  await runs.attach(hers, crypto.randomUUID(), []);

  expect(await runs.findOwned(ada!.id, id.toUpperCase())).toEqual(run);
  expect(await runs.recent(ada!.id)).toEqual([run]);
  expect((await runs.recent(eve!.id)).map((own) => own.id)).toEqual([hers]);
  expect(await runs.findOwned(eve!.id, id)).toBeUndefined();
  expect(await runs.findOwned(ada!.id, 'not-an-id')).toBeUndefined();
});

it('keeps the time a run was first announced, and lists runs of the same time by their id', async () => {
  const app = await createTestApp(application, { database: 'refresh' });
  const { id: user_id } = await app.factory(UserFactory).create();
  const runs = app.make(QueueRunRepository);
  const created_at = new Date('2026-01-02T03:04:05Z');
  const run = () => runs.insert({ user_id, kind: 'flow', batch_id: crypto.randomUUID(), created_at });
  const ids = [(await run()).id, (await run()).id, (await run()).id].toSorted();
  const announced = new Date('2026-01-03T00:00:00Z');

  expect((await runs.recent(user_id)).map(({ id }) => id)).toEqual(ids.toReversed());
  await runs.markNotified(ids[0]!);
  expect((await runs.find(ids[0]!))!.notified_at).toMatch(/Z$/);
  await runs.update(ids[1]!, { notified_at: announced });
  await runs.markNotified(ids[1]!);
  expect((await runs.find(ids[1]!))!.notified_at).toBe(announced.toISOString());
  expect((await runs.find(ids[2]!))!.notified_at).toBeNull();
});
