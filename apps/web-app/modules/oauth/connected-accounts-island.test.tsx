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
import ConnectedAccounts from './views/ConnectedAccounts.tsx';

// The panel as an island on a page, in the real client, with the server's answers written here.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const routes: RouteManifest = {
  'oauth.accounts': { method: 'get', path: '/oauth/accounts' },
  'oauth.confirm-password': { method: 'post', path: '/oauth/confirm-password' },
};
const Settings = () => <Island route="oauth.accounts" />;
const view = (component: PageComponent) => async () => ({ default: component });
const resolve = resolveModulePages({
  '/modules/app/views/Settings.tsx': view(Settings),
  '/modules/oauth/views/ConnectedAccounts.tsx': view(ConnectedAccounts as unknown as ComponentType),
});
const messages = createMessageLoader({
  '/lang/en.ts': async () => ({ default: app }),
  '/modules/oauth/lang/en.ts': async () => ({ default: oauth }),
});
const page: PageObject = { component: 'app/Settings', props: {}, url: '/settings', version: null, locale: 'en' };

afterEach(() => vi.restoreAllMocks());

describe('the panel as an island', () => {
  it('shows the confirmation that counts by now when its button brings the same page back', async () => {
    // The window opened elsewhere, in another tab, after this panel loaded: the server answers the button with the same page.
    let confirmed = false;
    const requests: string[] = [];
    vi.spyOn(window, 'fetch').mockImplementation(async (input, init = {}) => {
      const { pathname } = new URL(String(input), location.href);
      const headers = { [PAGE_HEADER]: PROTOCOL_VERSION };

      requests.push(`${init.method ?? 'GET'} ${pathname}`);
      if (pathname !== '/oauth/accounts') return new Response(JSON.stringify(page), { headers });
      const props = { accounts: [], providers: [], confirmed, hasPassword: true, hasPasskey: false };

      return new Response(
        JSON.stringify({ component: 'oauth/ConnectedAccounts', props, url: pathname, version: null, locale: 'en' }),
        { headers: { ...headers, [REGION_HEADER]: 'island' } },
      );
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
    await until(() => expect(document.querySelector('button')).not.toBeNull());
    confirmed = true;
    await act(async () => document.querySelector('button')!.click());
    await until(() => expect(requests).toContain('POST /oauth/confirm-password'));
    await until(() => expect(document.body.textContent).toContain(oauth.accounts.confirmed));
  }, 30_000);
});
