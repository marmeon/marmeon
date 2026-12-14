// @vitest-environment happy-dom
import { Catalog } from '@marmeon/i18n/messages';
import type { RouteManifest } from '@marmeon/http/page';
import { usePage } from '@marmeon/react';
import { TestRouter } from '@marmeon/react/testing';
import { act, type ComponentType } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import app from '../../lang/en.ts';
import auth from './lang/en.ts';
import AccessTokens from './views/AccessTokens.tsx';

// The token list in `<TestRouter>`: the real page, the real action transport, the server's answers written in the test.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Token = { id: number; name: string; abilities: string[]; lastUsedAt: string | null; expiresAt: string | null };

const View = AccessTokens as unknown as ComponentType<{ tokens: Token[] }>;

/** What the page's component is in the app: its props are the page's, so an optimistic patch of `tokens` reaches it. */
function TokensPage() {
  return <View tokens={usePage<{ tokens: Token[] }>().props.tokens} />;
}

const routes: RouteManifest = {
  'auth.tokens.destroy': { method: 'delete', path: '/settings/tokens/:token' },
  'auth.tokens.create': { method: 'get', path: '/settings/tokens/create' },
  'auth.password.confirm': { method: 'get', path: '/confirm-password' },
};
const catalog = new Catalog({ fallback: 'en' }).add('en', 'app', app).add('en', 'auth', auth);
const tokens: Token[] = [
  { id: 7, name: 'Backup script', abilities: ['users:read'], lastUsedAt: null, expiresAt: null },
  { id: 8, name: 'Deploy', abilities: ['users:write'], lastUsedAt: null, expiresAt: null },
];
const page = { url: '/settings/tokens', locale: 'en', props: { tokens } };

let root: Root;
let container: HTMLElement;

afterEach(async () => {
  await act(async () => root.unmount());
});

async function mount(props: Omit<Parameters<typeof TestRouter>[0], 'children' | 'page' | 'routes' | 'catalog'>) {
  container = document.createElement('div');
  document.body.replaceChildren(container);
  root = createRoot(container);
  await act(async () =>
    root.render(
      <TestRouter page={page} routes={routes} catalog={catalog} {...props}>
        <TokensPage />
      </TestRouter>,
    ),
  );
}

const names = () => [...container.querySelectorAll('li strong')].map((name) => name.textContent);
const revoke = (name: string) =>
  act(async () =>
    [...container.querySelectorAll('li')]
      .find((row) => row.textContent?.includes(name))!
      .querySelector('button')!
      .click(),
  );
const flush = () => act(async () => {});
/** Flushes React until `check` stops throwing: a step waits for the state it asserts on, not for a time. */
const until = (check: () => void) =>
  vi.waitFor(
    async () => {
      await flush();
      check();
    },
    { timeout: 4_000 },
  );

describe('the access token list', () => {
  it('revokes a token once its name is typed: the row goes at once and stays', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const asked: string[] = [];
    const calls: string[] = [];

    await mount({
      confirm: (request) => {
        asked.push(request.kind === 'confirm' ? (request.title ?? request.message) : request.message);

        return 'Backup script';
      },
      actions: {
        'auth.tokens.destroy': async (call) => {
          calls.push(`${call.method} ${call.url}`);
          await gate;

          return { kind: 'data', data: { revoked: 7 } };
        },
      },
    });
    await revoke('Backup script');
    expect(names()).toEqual(['Deploy']);
    expect(asked).toEqual(['Revoke “Backup script”?']);
    expect(calls).toEqual(['delete /settings/tokens/7']);
    await act(async () => release());
    await flush();
    await flush();
    expect(names()).toEqual(['Deploy']);
  });

  it('a 423 brings the row back and offers to confirm the password again', async () => {
    await mount({
      confirm: () => 'Backup script',
      actions: { 'auth.tokens.destroy': { kind: 'exception', exception: { type: 'server', status: 423 } } },
    });
    expect(container.querySelector('a[href="/confirm-password"]')).toBeNull();
    await revoke('Backup script');
    await until(() =>
      expect(container.querySelector('a[href="/confirm-password"]')?.textContent).toBe(
        'Confirm your password again to manage tokens.',
      ),
    );
    expect(names()).toEqual(['Backup script', 'Deploy']);
  });

  it('a wrong name sends nothing', async () => {
    let calls = 0;

    let asked = 0;

    await mount({
      confirm: () => {
        asked++;

        return 'backup script';
      },
      actions: {
        'auth.tokens.destroy': () => {
          calls++;

          return { kind: 'data', data: { revoked: 7 } };
        },
      },
    });
    await revoke('Backup script');
    await until(() => expect(asked).toBe(1));
    await flush();
    expect(calls).toBe(0);
    expect(names()).toEqual(['Backup script', 'Deploy']);
  });
});
