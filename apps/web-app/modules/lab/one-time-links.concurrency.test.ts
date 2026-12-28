import { outsideTransaction } from '@marmeon/core';
import { Connections } from '@marmeon/database';
import { Database, sql } from '@marmeon/database/query';
import { createTestApp, type TestApp } from '@marmeon/testing';
import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import application from '../../bootstrap/app.ts';
import { WARM_UP_TIMEOUT, warmUpDatabase } from '../auth/warm-up.ts';
import { OneTimeLinkRepository } from './OneTimeLinkRepository.ts';

beforeAll(warmUpDatabase, WARM_UP_TIMEOUT);

const CALLERS = 5;

let app: TestApp;
let links: OneTimeLinkRepository;
let id: string;
afterEach(() => app.close());

async function openLink(): Promise<void> {
  app = await createTestApp(application, { database: 'isolated' });
  links = app.make(OneTimeLinkRepository);
  id = (await links.resolveRouteBinding(await links.create()))!.id;
}

const redeemTogether = () => Promise.all(Array.from({ length: CALLERS }, () => links.redeem(id)));

it('redeems a link for one of the callers that arrive at once', async () => {
  await openLink();

  expect((await redeemTogether()).filter(Boolean)).toHaveLength(1);
  expect(await links.findOpen(id)).toBeUndefined();
});

// Only Postgres can let every caller reach the row before one of them writes it: SQLite has one connection.
it.skipIf(process.env.DB_DRIVER !== 'pgsql')('redeems it for one of the callers that all wait for the row', async () => {
  await openLink();
  const db = app.make(Database);
  let redeemed!: Promise<boolean[]>;

  await app.make(Connections).transaction(async () => {
    await db
      .from('lab_one_time_links')
      .where((link) => link.id.eq(id))
      .forUpdate()
      .rows();
    await outsideTransaction(async () => {
      redeemed = redeemTogether();
      await vi.waitFor(
        async () => {
          const waiting = await db.first(sql<{ callers: number }>`
            select cast(count(*) as integer) as callers from pg_stat_activity
            where datname = current_database() and wait_event_type = 'Lock' and query like ${'update "lab_one_time_links"%'}
          `);

          expect(waiting).toEqual({ callers: CALLERS });
        },
        { timeout: 3000 },
      );
    });
  });

  expect((await redeemed).filter(Boolean)).toHaveLength(1);
});
