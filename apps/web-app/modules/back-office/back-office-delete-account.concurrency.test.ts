import { DeleteEditorAccount, OfficeAccountSessions } from '@fixtures/back-office';
import { Connections, sql } from '@marmeon/database';
import { createTestApp, type TestApp } from '@marmeon/testing';
import { afterEach, beforeAll, beforeEach, describe, it } from 'vitest';
import application from '../../bootstrap/app.ts';
import { queued } from '../auth/lock-queue.ts';
import { WARM_UP_TIMEOUT, warmUpDatabase } from '../auth/warm-up.ts';

beforeAll(warmUpDatabase, WARM_UP_TIMEOUT);

/**
 * The recipe of `docs/package-users.md#deleting-an-account-of-the-guard` beside the guard's sign-in store, which locks the sign-ins of an account in id
 * order. `AccountSessions.end()` is the public way to the store's `endAll()`. The rows are stored with the higher id first.
 */
describe.skipIf(process.env.DB_DRIVER !== 'pgsql')('deleting an editor while their sign-ins end, on Postgres', () => {
  let app: TestApp;
  beforeEach(async () => {
    app = await createTestApp(application, { database: 'isolated' });
  }, 60_000);
  afterEach(() => app.close());

  it('lets the deletion queue behind end(): both done, no deadlock', async () => {
    const db = app.make(Connections).get();
    await db
      .insertInto('office_users')
      .values({ id: 1, name: 'Eve', email: 'eve@office.example.com', role: 'editor', password: 'hash' })
      .execute();
    const now = new Date();
    for (const id of ['y'.repeat(22), 'b'.repeat(22)])
      await db.insertInto('office_sign_ins').values({ id, user_id: 1, signed_in_at: now, last_seen_at: now }).execute();

    await queued(
      app,
      () => sql`select id from office_sign_ins where id = ${'b'.repeat(22)} for update`.execute(app.make(Connections).get()),
      () => app.make(OfficeAccountSessions).end(1),
      () => app.make(DeleteEditorAccount).delete(1),
    );

    await app.assertDatabaseCount('office_users', 0);
    await app.assertDatabaseCount('office_sign_ins', 0);
  }, 60_000);
});
