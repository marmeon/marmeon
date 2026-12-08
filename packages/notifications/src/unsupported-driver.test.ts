import { createApplication, Logger } from '@marmeon/core';
import { Connections, DatabaseServiceProvider } from '@marmeon/database';
import { describe, expect, it, vi } from 'vitest';
import { Faxed, KEY, silent, Welcome } from './__fixtures__/app.ts';
import { NotificationServiceProvider } from './index.ts';
import { NotificationStore } from './store.ts';
import { tempDir } from '../../../scripts/test/temp-dir.js';

/** Makes the named connection answer with a driver the packages have no SQL for, and records every connection taken from it. */
function onOtherDriver(connection: string): { taken: string[]; restore: () => void } {
  const taken: string[] = [];
  const options = Connections.prototype.options;
  const spies = [
    vi.spyOn(Connections.prototype, 'options').mockImplementation(function (this: Connections, name?: string) {
      return (name ?? 'default') === connection
        ? ({ driver: 'oracle', url: 'oracle://x@127.0.0.1/db' } as never)
        : options.call(this, name);
    }),
    vi.spyOn(Connections.prototype, 'get').mockImplementation((name?: string) => {
      taken.push(`get ${name ?? ''}`);
      throw new Error('no connection may be taken');
    }),
    vi.spyOn(Connections.prototype, 'infrastructure').mockImplementation((name?: string) => {
      taken.push(`infrastructure ${name ?? ''}`);
      throw new Error('no connection may be taken');
    }),
  ];

  return { taken, restore: () => spies.forEach((spy) => spy.mockRestore()) };
}

const open = (notifications: unknown[], connection = 'default') =>
  createApplication(
    {
      root: tempDir('marmeon-notifications-unsupported-driver-'),
      discover: false,
      providers: [DatabaseServiceProvider, NotificationServiceProvider],
      modules: [{ name: 'a', notifications: notifications as never }],
    },
    {
      env: {
        DB_MANAGED: 'false',
        DB_DRIVER: 'sqlite',
        DB_DATABASE: ':memory:',
        APP_KEY: KEY,
        NOTIFICATIONS_CONNECTION: connection,
      },
      override: (c) => c.instance(Logger, silent),
    },
  );

describe('the database channel of notifications on a driver it has no SQL for', () => {
  it('refuses the start of an app that delivers to the table (D29) before a connection is taken', async () => {
    const other = onOtherDriver('reporting');

    try {
      await expect(open([Welcome], 'reporting')).rejects.toThrow(
        /\[marmeon:D29\] The database channel of notifications needs a sqlite or pgsql or mysql connection, not "oracle"\./,
      );
      expect(other.taken).toEqual([]);
    } finally {
      other.restore();
    }
  });

  it('refuses the store on first use when the connection changed driver after the start, before a connection is taken', async () => {
    await using app = await open([Welcome]);
    const other = onOtherDriver('default');

    try {
      await expect(app.container.make(NotificationStore).list({ type: 'member', id: 1 })).rejects.toThrow(
        /\[marmeon:D29\] The database channel of notifications needs a sqlite or pgsql or mysql connection, not "oracle"/,
      );
      expect(other.taken).toEqual([]);
    } finally {
      other.restore();
    }
  });

  it('starts an app without a notification that has `static database` on a connection of such a driver', async () => {
    const other = onOtherDriver('default');

    try {
      await using app = await open([Faxed]);
      expect(app.container.make(NotificationStore)).toBeDefined();
      expect(other.taken).toEqual([]);
    } finally {
      other.restore();
    }
  });
});
