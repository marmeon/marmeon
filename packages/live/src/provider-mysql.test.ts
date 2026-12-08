import { createApplication, HealthChecks, Logger, type Application } from '@marmeon/core';
import { Connections, DatabaseServiceProvider, sql } from '@marmeon/database';
import { EncryptionServiceProvider, generateKey } from '@marmeon/encryption';
import { HttpServiceProvider } from '@marmeon/http';
import { SessionServiceProvider } from '@marmeon/session';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { workspaceTempDir } from '../../../scripts/test/temp-dir.js';
import { freshMysql, silent } from './__fixtures__/database.ts';
import { LiveBackend, type LiveMessage } from './backend.ts';
import { Broadcaster, LiveServiceProvider } from './index.ts';

// An app that selects MySQL with `DB_DRIVER=mysql`: the store the provider makes runs on it.
describe.runIf(process.env.MARMEON_TEST_MYSQL_URL !== undefined)(
  'LIVE_DRIVER=database on MySQL, with the backend the provider makes',
  () => {
    let app: Application;
    let drop: () => Promise<void>;

    beforeAll(async () => {
      const fresh = await freshMysql();

      drop = fresh.drop;
      const url = (fresh.target as { url: string }).url;

      app = await createApplication(
        {
          root: workspaceTempDir('marmeon-live-provider-mysql-'),
          discover: false,
          providers: [
            EncryptionServiceProvider,
            HttpServiceProvider,
            DatabaseServiceProvider,
            SessionServiceProvider,
            LiveServiceProvider,
          ],
        },
        {
          env: {
            APP_KEY: generateKey(),
            NODE_ENV: 'test',
            LIVE_DRIVER: 'database',
            LIVE_POLL_MILLISECONDS: '50',
            SESSION_DRIVER: 'memory',
            DB_DRIVER: 'mysql',
            DB_URL: url,
            DB_MANAGED: 'false',
          },
          override: (container) => container.instance(Logger, silent),
        },
      );
    }, 60_000);

    afterAll(async () => {
      try {
        await app?.shutdown();
      } finally {
        await drop?.();
      }
    });

    it('is ready, counts a channel up, and tells a listener of the hint', async () => {
      const report = await app.container.make(HealthChecks).run(app.container);

      expect(report.checks.find((check) => check.name === 'live-table')?.status).toBe('ok');
      expect(report.checks.filter((check) => check.status !== 'ok').map((check) => check.name)).toEqual([]);

      const backend = app.container.make(LiveBackend);
      const heard: LiveMessage[] = [];
      const stop = await backend.listen((message) => void heard.push(message));

      try {
        expect(await backend.refresh('orders', null, undefined)).toBe(1);
        expect(await backend.refresh('orders', null, undefined)).toBe(2);
        expect(await backend.seqs(['orders', 'never'])).toEqual([2, 0]);
        await vi.waitFor(() => expect(heard.length).toBeGreaterThanOrEqual(2), { timeout: 5000 });
      } finally {
        await stop();
      }

      expect(
        Number(
          (
            await sql<{ count: number | string }>`select count(*) as count from live_hints`.execute(
              app.container.make(Connections).get<any>(),
            )
          ).rows[0]!.count,
        ),
      ).toBeGreaterThan(0);
    });

    it('sends a hint of a transaction after its commit, and none after a rollback', async () => {
      class Rollback extends Error {}
      const connections = app.container.make(Connections);
      const broadcaster = app.container.make(Broadcaster);
      const stored = async () =>
        Number(
          (
            await sql<{ count: number | string }>`select count(*) as count from live_hints where channel = 'invoices'`.execute(
              connections.get<any>(),
            )
          ).rows[0]!.count,
        );
      const heard: LiveMessage[] = [];
      const stop = await app.container.make(LiveBackend).listen((message) => void heard.push(message));

      try {
        await expect(
          connections.transaction(async () => {
            await broadcaster.refresh('invoices');
            expect(await stored()).toBe(0);
            throw new Rollback();
          }),
        ).rejects.toBeInstanceOf(Rollback);
        expect(await stored()).toBe(0);
        await connections.transaction(() => broadcaster.refresh('invoices'));
        expect(await stored()).toBe(1);
        await vi.waitFor(
          () => expect(heard.filter((message) => message.kind === 'refresh' && message.channel === 'invoices')).toHaveLength(1),
          { timeout: 5000 },
        );
      } finally {
        await stop();
      }
    });
  },
);
