import { createTestApp, startSsrServer, type SsrServer } from '@marmeon/testing';
import { afterAll, beforeAll, it } from 'vitest';
import application from '../../bootstrap/app.ts';

/** `/lab/validation` rendered on the server: the hidden `_back` field is in the HTML a browser without JavaScript gets. */

let server: SsrServer;
// The first server render of a process starts Vite and transforms the views: a hook has the time for it, not a test's 5 s.
beforeAll(async () => {
  server = await startSsrServer(application);
  const app = await createTestApp(application, { ssr: true, ssrServer: server, env: { LAB_PAGES: 'true' } });
  try {
    await app.get('/lab/validation', { headers: { accept: 'text/html' } });
  } finally {
    await app.close();
  }
}, 60_000);
afterAll(() => server?.close());

it('the page names itself in a hidden `_back` field', async () => {
  const app = await createTestApp(application, { ssr: true, ssrServer: server, env: { LAB_PAGES: 'true' } });
  try {
    await app
      .get('/lab/validation', { headers: { accept: 'text/html' } })
      .assertOk()
      .assertServerRendered()
      .assertSee('name="_back"')
      .assertSee('value="/lab/validation"');
  } finally {
    await app.close();
  }
});
