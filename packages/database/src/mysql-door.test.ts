import { createApplication, Logger, env } from '@marmeon/core';
import { describe, expect, it } from 'vitest';
import { DatabaseConfig, defineConnection } from './config.ts';
import { Connections } from './connections.ts';
import { DatabaseServiceProvider } from './provider.ts';
import { tempDir } from '../../../scripts/test/temp-dir.js';

// An app selects MySQL through the environment, a connection definition or an override of the default: none of them stops the boot, and no
// connection is opened before the first query (the port below has no server).

const root = tempDir('marmeon-mysql-door-');
const silent: Logger = { debug() {}, info() {}, warn() {}, error() {}, child: () => silent };
const url = 'mysql://app:hunter2x@127.0.0.1:1/app';

const boot = (config: unknown[], environment: Record<string, string>, override?: (container: never) => void) =>
  createApplication(
    { root, discover: false, providers: [DatabaseServiceProvider], config: config as never },
    {
      env: environment,
      override: (container) => {
        container.instance(Logger, silent);
        override?.(container as never);
      },
    },
  );
const sqlite = { DB_DRIVER: 'sqlite', DB_DATABASE: ':memory:' };

describe('an app that is given a MySQL connection', () => {
  it('boots with a connection definition that returns MySQL, as a URL and in parts', async () => {
    const asUrl = defineConnection('analytics', { env: env({}), resolve: () => ({ driver: 'mysql', url }) });
    const inParts = defineConnection('reporting', {
      env: env({}),
      resolve: () => ({ driver: 'mysql', host: 'db', database: 'reports', username: 'app' }),
    });
    const app = await boot([asUrl, inParts], sqlite);
    const connections = app.container.make(Connections);

    expect(connections.options('analytics')).toEqual({ driver: 'mysql', url });
    expect(connections.options('reporting')).toEqual({ driver: 'mysql', url: 'mysql://app@db:3306/reports' });
    expect(connections.options('default').driver).toBe('sqlite');
    await app.shutdown?.();
  });

  it('boots when the default is overridden with one', async () => {
    const app = await boot([], sqlite, (container: any) =>
      container.instance(DatabaseConfig, { default: { driver: 'mysql', url } }),
    );

    expect(app.container.make(Connections).options('default')).toEqual({ driver: 'mysql', url });
    await app.shutdown?.();
  });

  it('boots on DB_DRIVER=mysql with the server in parts, and with a mysql:// DB_URL', async () => {
    const parts = await boot([], { DB_DRIVER: 'mysql', DB_DATABASE: 'app', DB_USERNAME: 'app', DB_PASSWORD: 'pw' });

    expect(parts.container.make(Connections).options('default')).toMatchObject({
      driver: 'mysql',
      url: 'mysql://app:pw@127.0.0.1:3306/app',
    });
    await parts.shutdown?.();
    const whole = await boot([], { DB_DRIVER: 'mysql', DB_URL: url });

    expect(whole.container.make(Connections).options('default')).toMatchObject({ driver: 'mysql', url });
    await whole.shutdown?.();
  });
});
