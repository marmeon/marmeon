// @vitest-environment happy-dom
// @vitest-environment-options { "url": "https://app.test/users/1" }
import type { RouteManifest } from '@marmeon/http/page';
import { ACTION_HEADER, type PageObject } from '@marmeon/http/protocol';
import {
  loadHistoryFallback,
  type ConfirmHandler,
  type ConfirmRequest,
  type NavigatorWindow,
} from '@marmeon/http/client/adapter';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MarmeonApp, loadLayerStack } from './app.tsx';
import { loadView } from './views.ts';
import { resolveModulePages, type PageComponent } from './pages.ts';
import { useAction } from './use-action.ts';

const HISTORY = [await loadHistoryFallback()];

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ORIGIN = 'https://app.test';

/** A window of the test's own: an in-memory location and history, private listeners, a counting fetch. */
function harnessWindow() {
  let url = new URL('/users/1', ORIGIN);
  let state: unknown = null;
  const listeners = new Map<string, Set<(event: Event) => void>>();
  const fetches: { url: string; headers: Record<string, string> }[] = [];
  const move = (next: string | URL | null | undefined) => {
    if (next != null) url = new URL(String(next), ORIGIN);
  };
  const window: NavigatorWindow = {
    history: {
      get state() {
        return state;
      },
      pushState: (data, _unused, next) => {
        state = data;
        move(next);
      },
      replaceState: (data, _unused, next) => {
        state = data;
        move(next);
      },
    },
    location: {
      get href() {
        return url.href;
      },
      get origin() {
        return url.origin;
      },
      get pathname() {
        return url.pathname;
      },
      get search() {
        return url.search;
      },
      assign: (next) => move(next),
      replace: (next) => move(next),
      reload: () => undefined,
    },
    scrollX: 0,
    scrollY: 0,
    scrollTo: () => undefined,
    fetch: async (input, init = {}) => {
      fetches.push({ url: input, headers: { ...(init.headers as Record<string, string>) } });

      return new Response(JSON.stringify({ stored: true }), { status: 200, headers: { 'content-type': 'application/json' } });
    },
    addEventListener: (type, listener) => {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(listener);
    },
    removeEventListener: (type, listener) => void listeners.get(type)?.delete(listener),
  };

  return { window, fetches };
}

function Form({ confirm }: { confirm?: string }) {
  const store = useAction('links.store');

  return (
    <button type="button" data-testid="store" onClick={() => void store.submit({ data: {}, ...(confirm ? { confirm } : {}) })}>
      store
    </button>
  );
}

function Broken(): never {
  throw new Error('boom-harness');
}

function GuardedLayout({ children }: { children: ReactNode }) {
  return <div data-layout="guarded">{children}</div>;
}

GuardedLayout.error = () => <p data-testid="layout-error">layout error</p>;

function BrokenInLayout(): never {
  throw new Error('boom-in-layout');
}

BrokenInLayout.layout = GuardedLayout;

function BrokenPlaceholder(): never {
  throw new Error('boom-placeholder');
}

function WithPlaceholder() {
  return <p>real</p>;
}

WithPlaceholder.placeholder = BrokenPlaceholder;

const pages: Record<string, PageComponent> = {
  Form,
  ConfirmForm: () => <Form confirm="Sure?" />,
  Broken,
  BrokenInLayout,
  WithPlaceholder,
};
const resolveCalls: string[] = [];
const resolvePages = resolveModulePages(
  Object.fromEntries(
    Object.entries(pages).map(([name, page]) => [`/modules/app/views/${name}.tsx`, async () => ({ default: page })]),
  ),
);
const resolve: typeof resolvePages = Object.assign(async (name: string) => {
  resolveCalls.push(name);

  return resolvePages(name);
}, resolvePages);
const routes: RouteManifest = { 'links.store': { method: 'post', path: '/links' } };
const page = (name: string): PageObject => ({ component: `app/${name}`, props: {}, url: '/users/1', version: null });

let root: Root;
let container: HTMLElement;

beforeEach(() => {
  container = document.createElement('div');
  document.body.replaceChildren(container);
  resolveCalls.length = 0;
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.restoreAllMocks();
});

function render(name: string, harness: { window: NavigatorWindow; confirm: ConfirmHandler }) {
  root = createRoot(container);

  return act(async () => {
    root.render(
      <MarmeonApp
        features={HISTORY}
        initialPage={page(name)}
        initialComponent={await resolve(`app/${name}`)}
        resolve={resolve}
        routes={routes}
        harness={harness}
      />,
    );
  });
}

const click = (testId: string) => act(async () => (container.querySelector(`[data-testid="${testId}"]`) as HTMLElement).click());

describe('MarmeonApp harness', () => {
  it("the navigator sends through the harness window: an action's request reaches its fetch, never window.fetch", async () => {
    const spy = vi.spyOn(window, 'fetch');
    const { window: fake, fetches } = harnessWindow();

    await render('Form', { window: fake, confirm: () => true });
    await click('store');
    expect(fetches).toEqual([{ url: `${ORIGIN}/links`, headers: expect.objectContaining({ [ACTION_HEADER]: 'true' }) }]);
    expect(spy).not.toHaveBeenCalled();
  });

  it('a confirm goes to the harness handler, and its no sends nothing', async () => {
    const { window: fake, fetches } = harnessWindow();
    const asked: ConfirmRequest[] = [];

    await render('ConfirmForm', {
      window: fake,
      confirm: (request) => {
        asked.push(request);

        return false;
      },
    });
    await click('store');
    expect(asked).toEqual([{ kind: 'confirm', message: 'Sure?' }]);
    expect(fetches).toHaveLength(0);
  });

  /** Renders `initial` under the harness and expects the act to reject with `message` — and nothing asked of the server. */
  async function expectRejection(initial: PageObject, message: string, extra: { placeholder?: boolean } = {}) {
    const { window: fake, fetches } = harnessWindow();
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    root = createRoot(container);
    try {
      await expect(
        act(async () => {
          root.render(
            <MarmeonApp
              features={HISTORY}
              initialPage={initial}
              initialComponent={await resolve(initial.component)}
              resolve={resolve}
              routes={routes}
              harness={{ window: fake, confirm: () => true }}
              {...(extra.placeholder ? { initialPlaceholder: {} } : {})}
            />,
          );
        }),
      ).rejects.toThrow(message);
    } finally {
      errors.mockRestore();
    }

    // A reload the error page would ask for is async: let it fire before saying nothing was sent.
    for (let tick = 0; tick < 3; tick++) await new Promise((done) => setTimeout(done, 0));
    expect(fetches).toHaveLength(0);
    expect(resolveCalls).not.toContain('system/errors/Error');
  }

  it('a page that throws rejects the act with its own error — no error page, no request', async () => {
    await expectRejection(page('Broken'), 'boom-harness');
  });

  it('a page that throws below a layout with `error` rejects the act with its error — no LayoutError, no request', async () => {
    await expectRejection(page('BrokenInLayout'), 'boom-in-layout');
    expect(container.querySelector('[data-testid="layout-error"]')).toBeNull();
  });

  it('a placeholder that throws rejects the act with its error instead of showing nothing', async () => {
    await expectRejection(page('WithPlaceholder'), 'boom-placeholder', { placeholder: true });
  });

  it('a layer page that throws rejects the act with its own error — no error page, no request', async () => {
    await Promise.all([loadLayerStack(), loadView(resolve, 'app/Broken')]);
    await expectRejection(
      { ...page('Form'), layers: [{ ...page('Broken'), url: '/users/1/edit', layer: { key: 'app/Broken', base: '/users/1' } }] },
      'boom-harness',
    );
  });
});
