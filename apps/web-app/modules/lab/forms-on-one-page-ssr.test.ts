import { createTestApp, startSsrServer, type SsrServer, type TestApp } from '@marmeon/testing';
import { afterAll, beforeAll, expect, it } from 'vitest';
import application from '../../bootstrap/app.ts';

/** `/lab/forms-on-one-page` rendered on the server after a rejected submit — what a browser without JavaScript shows. */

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

const referer = { referer: 'http://localhost/lab/forms-on-one-page' };

/** The page's markup after a rejected submit, split into the two forms. */
async function after(app: TestApp, path: string, form: Record<string, string>) {
  const sent = await app
    .post(`/lab/forms-on-one-page/${path}`, { form, headers: referer })
    .assertRedirect('/lab/forms-on-one-page');
  const page = await app
    .withCookie('marmeon_session', sent.cookie('marmeon_session')!)
    .get('/lab/forms-on-one-page', { headers: { accept: 'text/html' } })
    .assertOk()
    .assertServerRendered();
  const html = page.body;
  const forms = new Map<string, string>();
  for (const match of html.matchAll(/<form[^>]*data-form="([a-z]+)"[\s\S]*?<\/form>/g)) forms.set(match[1]!, match[0]);
  return forms;
}

const INVALID = 'The email field must be a valid email address.';
const REQUIRED = 'The message field is required.';

it.each([
  ['newsletter', 'contact', { _form: 'newsletter', email: 'nope' }],
  ['contact', 'newsletter', { _form: 'contact', email: 'nope', message: 'Hi' }],
])('the error of a rejected %s form shows in that form only, not in the %s form', async (own, other, form) => {
  const app = await createTestApp(application, { ssr: true, ssrServer: server, database: 'refresh', env: { LAB_PAGES: 'true' } });
  try {
    const forms = await after(app, own, form);
    expect([...forms.keys()].sort()).toEqual(['contact', 'newsletter']);
    expect(forms.get(own)).toContain(INVALID);
    expect(forms.get(other)).not.toContain(INVALID);
    expect(forms.get(other)).not.toContain('data-error=');
  } finally {
    await app.close();
  }
});

it('a contact form without a message: the error is in the contact form only, none at its good address', async () => {
  const app = await createTestApp(application, { ssr: true, ssrServer: server, database: 'refresh', env: { LAB_PAGES: 'true' } });
  try {
    const forms = await after(app, 'contact', { _form: 'contact', email: 'ada@example.com', message: '' });
    expect(forms.get('contact')).toContain(REQUIRED);
    expect(forms.get('contact')).not.toContain('data-error="email"');
    expect(forms.get('newsletter')).not.toContain('data-error=');
  } finally {
    await app.close();
  }
});

it('a submit that names no form shows its error in both forms, as before', async () => {
  const app = await createTestApp(application, { ssr: true, ssrServer: server, database: 'refresh', env: { LAB_PAGES: 'true' } });
  try {
    const forms = await after(app, 'newsletter', { email: 'nope' });
    expect(forms.get('newsletter')).toContain(INVALID);
    expect(forms.get('contact')).toContain(INVALID);
  } finally {
    await app.close();
  }
});
