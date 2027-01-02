// @vitest-environment happy-dom
import { Catalog } from '@marmeon/i18n/messages';
import type { RouteManifest } from '@marmeon/http/page';
import { TestRouter } from '@marmeon/react/testing';
import { act, type ComponentType } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import app from '../../lang/en.ts';
import appDe from '../../lang/de.ts';
import authDe from './lang/de.ts';
import auth from './lang/en.ts';
import Passkeys from './views/Passkeys.tsx';

// The passkeys page in `<TestRouter>`: the real view and its own `fetch` calls, the server's answers written in the test.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Passkey = { id: number; name: string; suspended: boolean; synced: boolean; createdAt: string; lastUsedAt: string | null };
type Answer = { status: number; body: Record<string, unknown> };

const View = Passkeys as unknown as ComponentType<{
  passkeys: Passkey[];
  lastFactor: boolean;
  firstFactor: boolean;
  verified: boolean;
}>;

const routes: RouteManifest = {
  'auth.passkeys.options': { method: 'post', path: '/settings/passkeys/options' },
  'auth.passkeys.store': { method: 'post', path: '/settings/passkeys' },
  'auth.passkeys.update': { method: 'put', path: '/settings/passkeys/:passkey' },
  'auth.passkeys.release': { method: 'post', path: '/settings/passkeys/:passkey/release' },
  'auth.passkeys.destroy': { method: 'post', path: '/settings/passkeys/:passkey/remove' },
  'auth.login': { method: 'get', path: '/login' },
  'auth.verification.send': { method: 'post', path: '/email/verification-notification' },
  'auth.password.confirm': { method: 'get', path: '/confirm-password' },
};
const catalog = new Catalog({ fallback: 'en' })
  .add('en', 'app', app)
  .add('en', 'auth', auth)
  .add('de', 'app', appDe)
  .add('de', 'auth', authDe);
const passkey: Passkey = {
  id: 7,
  name: 'Laptop',
  suspended: false,
  synced: false,
  createdAt: '2026-01-01T00:00:00.000Z',
  lastUsedAt: null,
};

const staleFactor: Answer = { status: 403, body: { error: 'two_factor_unverified' } };
const options: Answer = { status: 200, body: {} };

let root: Root;
let container: HTMLElement;
let answers: Answer[];
let reload: MockInstance;

beforeEach(() => {
  answers = [];
  vi.spyOn(window, 'fetch').mockImplementation(async () => {
    const answer = answers.shift()!;

    return new Response(JSON.stringify(answer.body), {
      status: answer.status,
      headers: { 'content-type': 'application/json' },
    });
  });
  reload = vi.spyOn(window.location, 'reload').mockImplementation(() => {});
  // happy-dom has no WebAuthn: enough of it for the add form to appear and to run its ceremony.
  vi.stubGlobal(
    'PublicKeyCredential',
    class {
      static parseCreationOptionsFromJSON = (json: unknown) => json;
    },
  );
  Object.defineProperty(navigator, 'credentials', {
    configurable: true,
    value: { get: async () => null, create: async () => ({ toJSON: () => ({ id: 'new' }) }) },
  });
});

afterEach(async () => {
  await act(async () => root.unmount());
  Reflect.deleteProperty(navigator, 'credentials');
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function mount({ suspended = false, locale = 'en' } = {}) {
  container = document.createElement('div');
  document.body.replaceChildren(container);
  root = createRoot(container);
  await act(async () =>
    root.render(
      <TestRouter page={{ url: '/settings/passkeys', locale, props: {} }} routes={routes} catalog={catalog}>
        <View passkeys={[{ ...passkey, suspended }]} lastFactor={false} firstFactor={false} verified />
      </TestRouter>,
    ),
  );
}

const alerts = () => [...container.querySelectorAll('[role="alert"]')].map((alert) => alert.textContent);
const button = (label: string) => [...container.querySelectorAll('button')].find((candidate) => candidate.textContent === label)!;
const click = (element: HTMLElement) => act(async () => element.click());
const type = (selector: string, value: string) =>
  act(async () => {
    const input = container.querySelector<HTMLInputElement>(selector)!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
const submit = (field: string) => act(async () => container.querySelector<HTMLInputElement>(field)!.form!.requestSubmit());

async function remove() {
  await click(button('Remove'));
  await submit('#remove-password-7');
}

async function add() {
  await type('#passkey-password', 'password');
  await submit('#passkey-password');
}

const STALE = 'Your account was not changed: your second factor was confirmed too long ago.';
const AGAIN = 'Confirm your second factor again';

describe('the passkeys page', () => {
  it('a removal refused for an old second factor says so and offers the way to the factor', async () => {
    await mount();
    answers = [staleFactor];
    await remove();
    expect(alerts()).toEqual([`${STALE}${AGAIN}`]);
    expect(container.querySelector('[aria-invalid="true"]')).toBeNull();
    expect(document.activeElement).toBe(button(AGAIN));
    await click(button(AGAIN));
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it.each([
    { change: 'releasing', suspended: true, given: [staleFactor], act: () => submit('#release-password-7') },
    { change: 'asking for the options to add', suspended: false, given: [staleFactor], act: add },
    { change: 'storing a new passkey', suspended: false, given: [options, staleFactor], act: add },
  ])('shows the refusal once when $change is refused', async ({ suspended, given, act: change }) => {
    await mount({ suspended });
    answers = [...given];
    await change();
    expect(alerts()).toEqual([`${STALE}${AGAIN}`]);
    expect(answers).toEqual([]);
  });

  it.each([
    { change: 'removal', suspended: false, field: '#remove-password-7', act: remove },
    { change: 'release', suspended: true, field: '#release-password-7', act: () => submit('#release-password-7') },
  ])('focuses the button again at a second refused $change', async ({ suspended, field, act: change }) => {
    await mount({ suspended });
    answers = [staleFactor, staleFactor];
    await change();
    container.querySelector<HTMLInputElement>(field)!.focus();
    expect(document.activeElement).not.toBe(button(AGAIN));
    await submit(field);
    expect(document.activeElement).toBe(button(AGAIN));
  });

  it('says both texts in German', async () => {
    await mount({ locale: 'de' });
    answers = [staleFactor];
    await click(button('Entfernen'));
    await submit('#remove-password-7');
    expect(alerts()).toEqual([
      'An deinem Konto wurde nichts geändert: Die Bestätigung deines zweiten Faktors ist zu lange her.Bestätige deinen zweiten Faktor noch einmal',
    ]);
  });

  it('offers no way to the factor for another 403', async () => {
    await mount();
    answers = [{ status: 403, body: { message: 'Cross-site request refused.' } }];
    await add();
    expect(alerts()).toEqual(['The passkey could not be added. Try again.']);
    expect(button(AGAIN)).toBeUndefined();
  });

  it('keeps a wrong password in the row that asked', async () => {
    await mount();
    answers = [{ status: 422, body: { field: 'password', error: 'Wrong password.' } }];
    await remove();
    expect(alerts()).toEqual([' Wrong password.']);
    expect(container.querySelector('#remove-password-7')!.getAttribute('aria-invalid')).toBe('true');
    expect(button(AGAIN)).toBeUndefined();
  });

  it('offers to confirm the password after a 423 with a button that reloads, not a link', async () => {
    await mount();
    answers = [{ status: 423, body: { message: 'Password confirmation required.' } }];
    await remove();
    expect(container.querySelector('a[href="/confirm-password"]')).toBeNull();
    await click(button('Confirm your password again'));
    expect(reload).toHaveBeenCalledTimes(1);
  });
});
