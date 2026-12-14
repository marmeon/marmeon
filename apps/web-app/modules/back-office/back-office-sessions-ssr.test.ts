import { Connections } from '@marmeon/database';
import { createTestApp, startSsrServer, type SsrServer, type TestApp } from '@marmeon/testing';
import { afterAll, beforeAll, beforeEach, describe, it } from 'vitest';
import application from '../../bootstrap/app.ts';
import { WARM_UP_TIMEOUT, warmUpDatabase } from '../auth/warm-up.ts';

beforeAll(warmUpDatabase, WARM_UP_TIMEOUT);

// The sessions page words the guard's `Settings`: the server-rendered markup shows the sign-in lasting the guard's own eight hours.
let server: SsrServer;
let app: TestApp;
beforeAll(async () => {
  server = await startSsrServer(application);
});
afterAll(() => server?.close());
beforeEach(async () => {
  app = await createTestApp(application, { database: 'refresh', seed: true, ssr: true, ssrServer: server });
}, 30_000);

describe('the sessions page of the back office', { timeout: 30_000 }, () => {
  it('says how long a sign-in lasts, from the guard’s own settings', async () => {
    const [eve] = await app.make(Connections).get().selectFrom('office_users').select(['email']).orderBy('id').execute();
    const editor = app.keepingCookies();

    await editor.post('/office/login', { form: { email: eve!.email, password: 'password' } });
    await editor
      .get('/office/sessions', { headers: { accept: 'text/html' } })
      .assertOk()
      .assertServerRendered()
      .assertSee('A sign-in to the back office lasts at most 8 hours.');
  });
});
