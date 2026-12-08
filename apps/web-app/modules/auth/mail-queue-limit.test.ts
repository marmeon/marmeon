import { Limit } from '@marmeon/cache';
import { QueueConnections } from '@marmeon/queue';
import { createTestApp } from '@marmeon/testing';
import { describe, expect, it } from 'vitest';
import application from '../../bootstrap/app.ts';

describe('the limit of the mail queue', () => {
  it('is registered for the default connection: a second limit for the queue is refused', async () => {
    const app = await createTestApp(application);
    try {
      const connections = app.make(QueueConnections);
      expect(connections.options(connections.default).driver).toBe('database');
      expect(() => connections.limit('mail', Limit.perMinute(10))).toThrow(
        'The "mail" queue of the database connection has a limit already',
      );
    } finally {
      await app.close();
    }
  });

  it('is left out on the sync connection, which has no workers to limit', async () => {
    const app = await createTestApp(application, { env: { QUEUE_DRIVER: 'sync' } });
    try {
      const connections = app.make(QueueConnections);
      // The app's boot did not register one for `database` either: its limit goes in without a duplicate.
      expect(connections.limit('mail', Limit.perMinute(10), { connection: 'database' })).toBe(connections);
    } finally {
      await app.close();
    }
  });
});
