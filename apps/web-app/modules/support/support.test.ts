import { cookieNames } from '@marmeon/auth/testing';
import { createTestApp, type TestApp } from '@marmeon/testing';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import application from '../../bootstrap/app.ts';
import { UserFactory } from '../auth/factories/UserFactory.ts';
import { WARM_UP_TIMEOUT, warmUpDatabase } from '../auth/warm-up.ts';

beforeAll(warmUpDatabase, WARM_UP_TIMEOUT);

/** A PNG as far as the server reads it: the signature and an IHDR that states 1 × 1. */
const PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1, 0, 0, 0, 1,
]);
const png = (name: string) => new File([PNG], name, { type: 'image/png' });
const ROUTE = 'support.contact.send';
const key = (userId: number) => new RegExp(`^support/user-${userId}/[a-z2-7]{26}\\.png$`);

let app: TestApp;
afterEach(async () => app?.close());

async function setUp() {
  app = await createTestApp(application, { database: 'refresh' });
  const ada = await app.factory(UserFactory).create({ name: 'Ada', email: 'ada@example.com' });
  return Object.assign(app.actingAs(ada), { ada });
}

/** Every file below `support/`. */
const stored = async () => app.storage.disk('local').list('support', { recursive: true });

const send = (as: TestApp, screenshots: unknown[]) =>
  as.expectingJson().post('/en/help/contact', { json: { message: 'The export button does nothing.', screenshots } });

describe('a message to the support with screenshots — a list of files (r.array(upload(…)))', () => {
  it('uploads each screenshot on its own, then stores every one on the private disk under a random name, in the sender’s directory', async () => {
    const as = await setUp();
    const tokens = [await as.upload(ROUTE, 'screenshots', png('one.png'), { locale: 'en' })];
    tokens.push(await as.upload(ROUTE, 'screenshots', png('two.png'), { locale: 'en' }));
    app.storage.disk('uploads').assertCount(2);

    await send(as, tokens).assertRedirect().assertFlashed('toast', {
      kind: 'success',
      message: 'Message sent with 2 screenshots.',
    });
    const keys = await stored();
    expect(keys).toHaveLength(2);
    for (const stored of keys) expect(stored).toMatch(key(as.ada.id));
    app.storage.disk('uploads').assertCount(0);
  });

  it('a message without screenshots is sent too', async () => {
    const as = await setUp();
    await send(as, []).assertRedirect().assertFlashed('toast', { kind: 'success', message: 'Message sent.' });
  });

  it('names the screenshot that is refused, and stores none', async () => {
    const as = await setUp();
    const good = await as.upload(ROUTE, 'screenshots', png('good.png'), { locale: 'en' });
    const html = await as.upload(
      ROUTE,
      'screenshots',
      new File(['<!DOCTYPE html><script>alert(1)</script>'], 'shot.png', { type: 'image/png' }),
      { locale: 'en' },
    );

    await send(as, [good, html])
      .assertStatus(422)
      .assertInvalid({ 'screenshots.1': 'This type of file is not accepted (allowed: PNG, JPG, WEBP).' });
    expect(await stored()).toEqual([]);
  });

  it('takes five screenshots at most', async () => {
    const as = await setUp();
    const tokens = [];
    for (let index = 0; index < 6; index++)
      tokens.push(await as.upload(ROUTE, 'screenshots', png(`${index}.png`), { locale: 'en' }));

    // The list's own limit answers, before any token is looked up — not the session's limit of open uploads.
    await send(as, tokens)
      .assertStatus(422)
      .assertInvalid({ screenshots: /must not have more than 5 items/ });
    expect(await stored()).toEqual([]);
  });

  it('is for confirmed accounts: a guest and an unconfirmed account get no upload target and cannot send', async () => {
    app = await createTestApp(application, { database: 'refresh' });
    await expect(app.upload(ROUTE, 'screenshots', png('one.png'), { locale: 'en' })).rejects.toThrow('answered 401');
    await send(app, []).assertStatus(401);
    const kj = await app.factory(UserFactory).state('unverified').create();
    await expect(app.actingAs(kj).upload(ROUTE, 'screenshots', png('one.png'), { locale: 'en' })).rejects.toThrow('answered 403');
    await send(app.actingAs(kj), []).assertStatus(403);
    expect(await stored()).toEqual([]);
  });

  it('is throttled per account: twelve requests a minute, upload targets included', async () => {
    const as = await setUp();
    for (let index = 0; index < 11; index++) await as.upload(ROUTE, 'screenshots', png(`${index}.png`), { locale: 'en' });
    await send(as, []).assertRedirect();
    await send(as, []).assertStatus(429);
  });
});

describe('a message sent by somebody who is not signed in', () => {
  const contact = '/en/help/contact?topic=export';
  const form = { message: 'The export button does nothing.' };

  it('brings a guest back to the contact page after the sign-in', async () => {
    app = await createTestApp(application, { database: 'refresh', csrf: true });
    const { session } = cookieNames(app);
    const ada = await app.factory(UserFactory).create();
    const browser = { accept: 'text/html', 'sec-fetch-site': 'same-origin' };
    const refused = await app
      .post('/en/help/contact', { form, headers: { ...browser, referer: `http://localhost${contact}` } })
      .assertRedirect('/login');

    await app
      .withCookie(session, refused.cookie(session)!)
      .post('/login', { form: { email: ada.email, password: 'password' }, headers: browser })
      .assertRedirect(contact);
  });

  it('refuses the same form from another site before anything is remembered', async () => {
    app = await createTestApp(application, { database: 'refresh', csrf: true });
    const refused = await app
      .post('/en/help/contact', {
        form,
        headers: {
          accept: 'text/html',
          'sec-fetch-site': 'cross-site',
          origin: 'https://evil.example',
          referer: `http://localhost${contact}`,
        },
      })
      .assertForbidden();

    expect(refused.cookie(cookieNames(app).session)).toBeUndefined();
  });
});
