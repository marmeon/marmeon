import { createTestApp, type TestApp } from '@marmeon/testing';
import { afterEach, beforeAll, beforeEach, expect, it } from 'vitest';
import application from '../../bootstrap/app.ts';
import { WARM_UP_TIMEOUT, warmUpDatabase } from '../auth/warm-up.ts';
import type { PageProps } from '@marmeon/http';
import type { ShowFormsOnOnePageLabController } from './controllers/FormsOnOnePageLabController.ts';

beforeAll(warmUpDatabase, WARM_UP_TIMEOUT);

/** `/lab/forms-on-one-page`: two forms with an `email` field — the page names the form a rejected submit came from. */

let app: TestApp;
beforeEach(async () => {
  app = await createTestApp(application, { database: 'refresh', env: { LAB_PAGES: 'true' } });
});
afterEach(async () => {
  await app.close();
});

const referer = { referer: 'http://localhost/lab/forms-on-one-page' };
const INVALID = 'The email field must be a valid email address.';
const REQUIRED = 'The message field is required.';

/** Posts a form and returns the session that carries what was sent back. */
async function post(path: string, form: Record<string, string>) {
  const sent = await app.post(`/lab/forms-on-one-page/${path}`, { form, headers: referer });
  return { sent, cookie: sent.cookie('marmeon_session')! };
}

/** A navigating GET of the page with this session: its `_form` and `errors`. */
async function read(cookie: string) {
  let props!: PageProps<ShowFormsOnOnePageLabController>;
  (
    await app.withCookie('marmeon_session', cookie).navigating().get('/lab/forms-on-one-page').assertOk()
  ).assertPage<ShowFormsOnOnePageLabController>('lab/FormsOnOnePage', (page) => {
    props = page;
  });
  return props;
}

/** Posts a rejected form and reads the page after it. */
async function sentBack(path: string, form: Record<string, string>) {
  const { sent, cookie } = await post(path, form);
  sent.assertRedirect('/lab/forms-on-one-page');
  return read(cookie);
}

it('a rejected newsletter form names itself: `_form` is "newsletter", the error is at `email`', async () => {
  const props = await sentBack('newsletter', { _form: 'newsletter', email: 'nope' });
  expect(props._form).toBe('newsletter');
  expect(props.errors).toEqual({ email: [INVALID] });
});

it('a rejected contact form names itself the same way', async () => {
  const props = await sentBack('contact', { _form: 'contact', email: 'nope', message: 'Hi' });
  expect(props._form).toBe('contact');
  expect(props.errors).toEqual({ email: [INVALID] });
});

it('a contact form with a good address and no message: the error is at `message` only, and names the contact form', async () => {
  const props = await sentBack('contact', { _form: 'contact', email: 'ada@example.com', message: '' });
  expect(props._form).toBe('contact');
  expect(props.errors).toEqual({ message: [REQUIRED] });
});

it('a submit without `_form` names no form: `_form` is null', async () => {
  const props = await sentBack('newsletter', { email: 'nope' });
  expect(props._form).toBeNull();
  expect(props.errors).toEqual({ email: [INVALID] });
});

it.each([
  ['newsletter', { _form: 'newsletter', email: 'ADA@example.com' }, 'Subscribed ada@example.com — nothing was saved.'],
  ['contact', { _form: 'contact', email: 'ada@example.com', message: 'Hi' }, 'Message from ada@example.com — nothing was saved.'],
])('a valid %s form: a toast, and the page after it names no form and shows no error', async (path, form, message) => {
  const { sent, cookie } = await post(path, form);
  sent.assertValid().assertRedirect('/lab/forms-on-one-page');
  await app
    .withCookie('marmeon_session', cookie)
    .navigating()
    .get('/lab/forms-on-one-page')
    .assertOk()
    .assertFlash('toast', { message })
    .assertPage<ShowFormsOnOnePageLabController>('lab/FormsOnOnePage', (props) => {
      expect(props._form).toBeNull();
      expect(props.errors).toEqual({});
    });
});

it('a reload after a rejection shows neither the name nor the errors again', async () => {
  const { cookie } = await post('newsletter', { _form: 'newsletter', email: 'nope' });
  const first = await read(cookie);
  expect(first._form).toBe('newsletter');
  const second = await read(cookie);
  expect(second._form).toBeNull();
  expect(second.errors).toEqual({});
});
