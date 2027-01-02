// @vitest-environment happy-dom
// @vitest-environment-options { "url": "https://app.test/settings" }
import type { RouteManifest } from '@marmeon/http/page';
import { PAGE_HEADER, PAGE_SCRIPT_ID, PROTOCOL_VERSION, REGION_HEADER, type PageObject } from '@marmeon/http/protocol';
import { createMessageLoader } from '@marmeon/i18n/messages';
import { createMarmeonApp, Island, resolveModulePages, type PageComponent } from '@marmeon/react';
import { act, type ComponentType } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import app from '../../lang/en.ts';
import oauth from './lang/en.ts';
import ConfirmButtons from './views/ConfirmButtons.tsx';
import ConnectedAccounts from './views/ConnectedAccounts.tsx';

// The panel as an island on a page, in the real client, with the server's answers written here.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const routes: RouteManifest = {
  'oauth.accounts': { method: 'get', path: '/oauth/accounts' },
  'oauth.unlink': { method: 'post', path: '/oauth/accounts/:provider/remove' },
  'oauth.confirm': { method: 'post', path: '/oauth/confirm/:provider' },
  'oauth.confirm-options': { method: 'get', path: '/oauth/confirm' },
  'oauth.confirm-password': { method: 'post', path: '/oauth/confirm-password' },
};
const Settings = () => <Island route="oauth.accounts" />;
const ConfirmPage = () => <Island route="oauth.confirm-options" />;
const view = (component: PageComponent) => async () => ({ default: component });
const resolve = resolveModulePages({
  '/modules/app/views/Settings.tsx': view(Settings),
  '/modules/app/views/ConfirmPage.tsx': view(ConfirmPage),
  '/modules/oauth/views/ConnectedAccounts.tsx': view(ConnectedAccounts as unknown as ComponentType),
  '/modules/oauth/views/ConfirmButtons.tsx': view(ConfirmButtons as unknown as ComponentType),
});
const messages = createMessageLoader({
  '/lang/en.ts': async () => ({ default: app }),
  '/modules/oauth/lang/en.ts': async () => ({ default: oauth }),
});

/** A page with one island in the real client. Every visit is answered with the same page, the island with what `props` says by then. */
async function mount(pageComponent: string, island: { path: string; component: string; props: () => object }) {
  const page: PageObject = { component: pageComponent, props: {}, url: '/settings', version: null, locale: 'en' };
  const requests: string[] = [];
  vi.spyOn(window, 'fetch').mockImplementation(async (input, init = {}) => {
    const { pathname } = new URL(String(input), location.href);
    const headers = { [PAGE_HEADER]: PROTOCOL_VERSION };

    requests.push(`${init.method ?? 'GET'} ${pathname}`);
    if (pathname !== island.path) return new Response(JSON.stringify(page), { headers });
    const region = { component: island.component, props: island.props(), url: pathname, version: null, locale: 'en' };

    return new Response(JSON.stringify(region), { headers: { ...headers, [REGION_HEADER]: 'island' } });
  });
  const script = document.createElement('script');
  const root = document.createElement('div');

  script.type = 'application/json';
  script.id = PAGE_SCRIPT_ID;
  script.textContent = JSON.stringify(page);
  root.id = 'app';
  document.body.replaceChildren(root, script);
  await act(async () => createMarmeonApp({ resolve, routes, messages, tabSync: false }));
  const until = (check: () => void) =>
    vi.waitFor(
      async () => {
        await act(async () => {});
        check();
      },
      { timeout: 10_000 },
    );

  return { requests, until };
}

const button = (text: string) => [...document.querySelectorAll('button')].find((found) => found.textContent === text);
const press = (text: string) => act(async () => button(text)!.click());
const confirmWith = (provider: string) => oauth.accounts.confirm_with.replace('{provider}', provider);
const github = { provider: 'github', label: 'GitHub', nickname: 'ada-dev', email: null, createdAt: '2026-01-05T00:00:00.000Z' };
const panel = (accounts: () => object[]) => ({
  path: '/oauth/accounts',
  component: 'oauth/ConnectedAccounts',
  props: () => ({ accounts: accounts(), providers: [], confirmed: false, hasPassword: true, hasPasskey: false }),
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('the panel as an island', () => {
  it('shows the confirmation that counts by now when its button brings the same page back', async () => {
    // The window opened elsewhere, in another tab, after this panel loaded: the server answers the button with the same page.
    let confirmed = false;
    const { requests, until } = await mount('app/Settings', {
      path: '/oauth/accounts',
      component: 'oauth/ConnectedAccounts',
      props: () => ({ accounts: [], providers: [], confirmed, hasPassword: true, hasPasskey: false }),
    });
    await until(() => expect(document.querySelector('button')).not.toBeNull());
    confirmed = true;
    await act(async () => document.querySelector('button')!.click());
    await until(() => expect(requests).toContain('POST /oauth/confirm-password'));
    await until(() => expect(document.body.textContent).toContain(oauth.accounts.confirmed));
  }, 30_000);

  it('takes a removed account off the panel when the answer is the same page', async () => {
    let accounts: object[] = [{ ...github, canConfirm: false }];
    const asked = vi.fn(() => true);
    vi.stubGlobal('confirm', asked);
    const { requests, until } = await mount('app/Settings', {
      path: '/oauth/accounts',
      component: 'oauth/ConnectedAccounts',
      props: () => ({ accounts, providers: [], confirmed: true, hasPassword: true, hasPasskey: false }),
    });
    await until(() => expect(document.body.textContent).toContain('ada-dev'));
    expect(requests.filter((request) => request === 'GET /oauth/accounts')).toHaveLength(1);
    accounts = [];
    await press(oauth.accounts.remove);
    await until(() => expect(requests).toContain('POST /oauth/accounts/github/remove'));
    expect(asked).toHaveBeenCalledExactlyOnceWith(oauth.accounts.removing.replace('{provider}', 'GitHub'));
    await until(() => expect(document.body.textContent).toContain(oauth.accounts.none));
    expect(document.body.textContent).not.toContain('ada-dev');
    expect(requests.filter((request) => request === 'GET /oauth/accounts')).toHaveLength(2);
  }, 30_000);

  it('takes an account removed elsewhere off the panel when confirming with it is refused', async () => {
    let accounts: object[] = [{ ...github, canConfirm: true }];
    const { requests, until } = await mount(
      'app/Settings',
      panel(() => accounts),
    );
    await until(() => expect(button(confirmWith('GitHub'))).toBeDefined());
    accounts = [];
    await press(confirmWith('GitHub'));
    await until(() => expect(requests).toContain('POST /oauth/confirm/github'));
    await until(() => expect(document.body.textContent).toContain(oauth.accounts.none));
  }, 30_000);
});

describe('the confirm buttons as an island', () => {
  it('takes an account removed elsewhere off the confirm buttons when confirming with it is refused', async () => {
    const google = { name: 'google', label: 'Google' };
    let providers = [{ name: 'github', label: 'GitHub' }, google];
    const { requests, until } = await mount('app/ConfirmPage', {
      path: '/oauth/confirm',
      component: 'oauth/ConfirmButtons',
      props: () => ({ providers }),
    });
    await until(() => expect(button(confirmWith('GitHub'))).toBeDefined());
    providers = [google];
    await press(confirmWith('GitHub'));
    await until(() => expect(requests).toContain('POST /oauth/confirm/github'));
    await until(() => {
      expect(button(confirmWith('Google'))).toBeDefined();
      expect(button(confirmWith('GitHub'))).toBeUndefined();
    });
  }, 30_000);
});
