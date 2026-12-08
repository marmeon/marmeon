import { createTestApp, startSsrServer, type SsrServer } from '@marmeon/testing';
import { afterAll, beforeAll, expect, it } from 'vitest';
import application from '../../bootstrap/app.ts';
import { UserFactory } from '../auth/factories/UserFactory.ts';

/** `/lab/queue` rendered on the server, as a browser's first request gets it (the other tests read the page's props). */

let server: SsrServer;
// The first server render of a process starts Vite and transforms the views: a hook has the time for it, not a test's 5 s.
beforeAll(async () => {
  server = await startSsrServer(application);
  const app = await createTestApp(application, { ssr: true, ssrServer: server, env: { LAB_PAGES: 'true' } });
  try {
    await app.get('/lab/chat', { headers: { accept: 'text/html' } });
  } finally {
    await app.close();
  }
}, 60_000);
afterAll(() => server?.close());

it('renders the start page and the progress page of a run', async () => {
  const app = await createTestApp(application, { ssr: true, ssrServer: server, database: 'refresh', env: { LAB_PAGES: 'true' } });
  try {
    const ada = await app.factory(UserFactory).create();
    const started = await app
      .actingAs(ada)
      .post('/lab/queue/flows', { json: { text: 'one two\nthree' }, headers: { accept: 'application/json' } });
    const path = started.headers.get('location')!;
    expect(path).toMatch(/^\/lab\/queue\/[0-9a-f-]{36}$/);
    await app.queue.work();
    const html = { headers: { accept: 'text/html' } };
    await app
      .actingAs(ada)
      .get('/lab/queue', html)
      .assertOk()
      .assertServerRendered()
      .assertSee('Count the words of every line')
      .assertSee(path);
    await app.actingAs(ada).get(path, html).assertOk().assertServerRendered().assertSee('words in all.');
  } finally {
    await app.close();
  }
});
