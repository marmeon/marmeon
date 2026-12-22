// @vitest-environment happy-dom
// @vitest-environment-options { "url": "https://app.test/dashboard" }
import type { DeferredResult, RegionResult, RouteManifest } from '@marmeon/http/page';
import { scriptJson } from '@marmeon/http/client/adapter';
import { PAGE_SCRIPT_ID, type PageObject } from '@marmeon/http/protocol';
import { act, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { usePage, useRouterContext } from './app.tsx';
import { createMarmeonApp } from './client.tsx';
import { Deferred } from './deferred.tsx';
import { Head } from './head.tsx';
import { Island, useIsland } from './island.tsx';
import { until } from './test-helpers/settle.ts';
import { resolveModulePages } from './pages.ts';
import { createSsrRenderer } from './server.tsx';
import { PAGE_HEADER, PROTOCOL_VERSION } from '@marmeon/http/protocol';
import { islands, type Navigator } from '@marmeon/http/client/adapter';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function Dashboard() {
  return (
    <main>
      <h1>Dashboard</h1>
      <Island route="sign-ins" query={{ limit: 5 }} fallback={<p data-testid="loading">Loading…</p>} />
      <Island route="members" fallback={<p>Loading…</p>} unauthorized={<p data-testid="hidden">Admins only.</p>} />
      <Island route="broken" fallback={<p>Loading…</p>} error={<p data-testid="broken">Broken.</p>} />
      <Island route="stale" fallback={<p data-testid="stale-loading">Loading…</p>} />
    </main>
  );
}

function SignIns({ entries }: { entries: string[] }) {
  const island = useIsland();

  return (
    <div data-testid="sign-ins">
      <span data-testid="entries">{entries.join(',')}</span>
      <span data-testid="range">{String(island.query.range)}</span>
    </div>
  );
}

function Members({ count }: { count: number }) {
  return <p data-testid="members">{count}</p>;
}

/** A page with state of its own beside an island — a click re-renders it while the island may still be streaming. */
function Counter() {
  const [count, setCount] = useState(0);

  return (
    <main>
      <button type="button" data-testid="count" onClick={() => setCount((value) => value + 1)}>
        {count}
      </button>
      <Island route="sign-ins" query={{ limit: 5 }} fallback={<p data-testid="loading">Loading…</p>} />
    </main>
  );
}

function Titled() {
  return (
    <>
      <Head title="From an island" />
      <p>titled</p>
    </>
  );
}

function WithHead() {
  return <Island route="titled" fallback={<p>Loading…</p>} error={<p data-testid="refused">Refused.</p>} />;
}

function Profile({ name, activity }: { name: string; activity?: string[] }) {
  const { props } = usePage<{ activity?: string[] }>();

  return (
    <main>
      <h1>{name}</h1>
      <Deferred data="activity" fallback={<p data-testid="activity-loading">Loading…</p>}>
        {() => <p data-testid="activity">{(activity ?? props.activity)!.join(',')}</p>}
      </Deferred>
    </main>
  );
}

/** The app's navigator — for a test that reloads an island's region from outside the island. */
let navigator: Navigator;

/** A page whose island gets another class name on a click — only an island that is no longer pinned takes it. */
function Renamed() {
  const [name, setName] = useState('before');

  navigator = useRouterContext().navigator() as Navigator;

  return (
    <main>
      <button type="button" data-testid="rename" onClick={() => setName('after')}>
        rename
      </button>
      <Island
        route="sign-ins"
        query={{ limit: 5 }}
        className={name}
        fallback={<p data-testid="loading">Loading…</p>}
        error={<p data-testid="broken">Broken.</p>}
      />
    </main>
  );
}

function Feed({ entries, more }: { entries: string[]; more?: string }) {
  return (
    <p data-testid="feed">
      {entries.join(',')}|{more ?? 'pending'}
    </p>
  );
}

function WithFeed() {
  return (
    <main>
      <Island route="feed" fallback={<p data-testid="loading">Loading…</p>} />
    </main>
  );
}

function Polled() {
  return (
    <main>
      <Island route="sign-ins" query={{ limit: 5 }} pollMs={20} fallback={<p data-testid="loading">Loading…</p>} />
    </main>
  );
}

/** The same island twice: the one that waits to be seen creates the region, the eager one gets it — still loading. */
function Twice() {
  return (
    <main>
      <Island route="sign-ins" query={{ limit: 5 }} load="visible" fallback={<p>Below.</p>} />
      <Island route="sign-ins" query={{ limit: 5 }} className="eager" fallback={<p data-testid="loading">Loading…</p>} />
    </main>
  );
}

const views = { Dashboard, SignIns, Members, Titled, WithHead, Profile, Counter, Renamed, Feed, WithFeed, Polled, Twice };
const modules = Object.fromEntries(
  Object.entries(views).map(([name, page]) => [`/modules/app/views/${name}.tsx`, async () => ({ default: page })]),
);
const resolve = resolveModulePages(modules);

/** The browser's own resolver (its own view cache): one view arrives only when the test lets it — or does not at all. */
function holdView(name: keyof typeof views) {
  let arrive!: () => void;
  let fail!: (error: Error) => void;
  const held = new Promise<void>((done, failed) => ([arrive, fail] = [done, failed]));
  const path = `/modules/app/views/${name}.tsx`;

  return {
    resolve: resolveModulePages({
      ...modules,
      [path]: async () => {
        await held;

        return modules[path]!();
      },
    }),
    arrive: () => act(async () => arrive()),
    fail: () => act(async () => fail(new Error('the chunk is gone'))),
  };
}

const routes: RouteManifest = {
  'sign-ins': { method: 'get', path: '/islands/sign-ins' },
  members: { method: 'get', path: '/islands/members' },
  broken: { method: 'get', path: '/islands/broken' },
  stale: { method: 'get', path: '/islands/stale' },
  titled: { method: 'get', path: '/islands/titled' },
  feed: { method: 'get', path: '/islands/feed' },
};

/** What the server's request resolves for each island URL — in-process, no HTTP. */
const resolved: Record<string, RegionResult> = {
  '/islands/sign-ins?limit=5': {
    status: 'ready',
    region: {
      component: 'app/SignIns',
      props: { entries: ['ada', 'alan'] },
      url: '/islands/sign-ins?limit=5',
      version: null,
      query: { limit: 5 },
      queryDefaults: { range: '30d', limit: 5 },
    },
  },
  '/islands/members': { status: 'forbidden' },
  '/islands/broken': { status: 'exception', failure: { status: 500 } },
  '/islands/stale': { status: 'browser' },
  '/islands/titled': { status: 'ready', region: { component: 'app/Titled', props: {}, url: '/islands/titled', version: null } },
  '/islands/feed': {
    status: 'ready',
    region: {
      component: 'app/Feed',
      props: { entries: ['ada'] },
      url: '/islands/feed',
      version: null,
      deferredProps: { default: ['more'] },
    },
  },
};

let asked: string[];
const resolveIsland = async (url: string): Promise<RegionResult> => {
  asked.push(url);

  return resolved[url] ?? { status: 'exception', failure: { status: 404 } };
};

/** The document as the server sends it — the page object in the head, the markup (all boundaries complete) in `#app`. */
async function serve(
  page: PageObject,
  options: { resolveDeferred?: (group: string) => Promise<DeferredResult | null>; complete?: boolean } = {},
) {
  const result = await createSsrRenderer(resolve, { routes })(page, {
    complete: options.complete ?? true,
    resolveIsland,
    resolveDeferred: options.resolveDeferred,
  });
  const html = await new Response(result.html).text();
  const sent = result.streamedProps ? { ...page, streamedProps: result.streamedProps } : page;

  document.head.innerHTML = `<script type="application/json" id="${PAGE_SCRIPT_ID}">${scriptJson(sent)}</script>`;
  document.body.innerHTML = `<div id="app">${html}</div>`;
  // React's streaming runtime (inline scripts that move late boundaries into place): innerHTML does not run scripts.
  for (const script of [...document.querySelectorAll('#app script:not([type])')]) new Function(script.textContent ?? '')();

  return html;
}

let requests: string[];

beforeEach(() => {
  asked = [];
  requests = [];
  history.replaceState(null, '', '/dashboard');
  vi.spyOn(window, 'fetch').mockImplementation(async (input) => {
    requests.push(String(input).replace(window.location.origin, ''));
    const island = resolved[String(input).replace(window.location.origin, '')];

    if (island?.status === 'ready') {
      const props = { ...island.region.props, more: 'fetched' };

      return new Response(JSON.stringify({ ...island.region, props, deferredProps: undefined }), {
        headers: { [PAGE_HEADER]: PROTOCOL_VERSION, 'x-marmeon-region': 'island' },
      });
    }

    if (String(input).replace(window.location.origin, '').startsWith('/islands/stale')) {
      return new Response(
        JSON.stringify({ component: 'app/Members', props: { count: 3 }, url: '/islands/stale', version: null }),
        {
          headers: { [PAGE_HEADER]: PROTOCOL_VERSION, 'x-marmeon-region': 'island' },
        },
      );
    }

    return new Response(
      JSON.stringify({ component: 'app/Profile', props: { activity: ['fetched'] }, url: '/users/1', version: null }),
      { headers: { [PAGE_HEADER]: PROTOCOL_VERSION } },
    );
  });
});
afterEach(() => vi.restoreAllMocks());

const reported = (spy: { mock: { calls: unknown[][] } }) =>
  spy.mock.calls.filter(([message]) => !String(message).includes('multiple renderers'));
const $ = (selector: string) => document.querySelector(selector);

/** React reveals streamed boundaries in batches (up to ~300 ms after the last one), and nothing in the DOM says when it is done — a deliberate wait on React's own throttle. */
const revealed = () => act(async () => void (await new Promise((done) => setTimeout(done, 350))));

async function start(browser = resolve) {
  await act(async () => {
    await createMarmeonApp({ resolve: browser, routes });
  });
}

describe('islands in the SSR stream', () => {
  it('renders each island in the HTML with its data — the outcome only for a refused one', async () => {
    const html = await serve({ component: 'app/Dashboard', props: {}, url: '/dashboard', version: null });

    expect(asked.sort()).toEqual(['/islands/broken', '/islands/members', '/islands/sign-ins?limit=5', '/islands/stale']);
    expect($('[data-island="sign-ins"]')!.getAttribute('data-status')).toBe('ready');
    expect($('[data-testid="entries"]')!.textContent).toBe('ada,alan');
    expect($('[data-testid="range"]')!.textContent).toBe('30d');
    expect($('[data-testid="hidden"]')).not.toBeNull();
    expect($('[data-testid="broken"]')).not.toBeNull();
    // Left to the browser: its fallback, and no data block.
    expect($('[data-testid="stale-loading"]')).not.toBeNull();
    const blocks = [...document.querySelectorAll('script[type="application/json"][id^="marmeon-island-"]')].map((script) =>
      JSON.parse(script.textContent!),
    );

    expect(blocks).toContainEqual({ status: 'forbidden' });
    expect(blocks.map((block) => block.status).sort()).toEqual(['exception', 'forbidden', 'ready']);
    expect(html).not.toContain('"count"');
  });

  it('hydrates the islands without a mismatch and without a request — only the one the server left to the browser loads', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});

    await serve({ component: 'app/Dashboard', props: {}, url: '/dashboard', version: null });
    await start();
    await until(() => expect($('[data-island="stale"]')!.getAttribute('data-status')).toBe('ready'));
    expect(reported(errors)).toEqual([]);
    expect($('[data-marmeon-hydration]')).toBeNull();
    expect($('[data-testid="entries"]')!.textContent).toBe('ada,alan');
    expect($('[data-testid="hidden"]')).not.toBeNull();
    expect(requests).toEqual(['/islands/stale']);
  });

  it('without the data blocks every island is a request of its own after hydrating', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await serve({ component: 'app/Dashboard', props: {}, url: '/dashboard', version: null });
    for (const script of [...document.querySelectorAll('script[id^="marmeon-island-"]')]) script.remove();
    await start();
    await until(() => expect(requests).toHaveLength(4));
    expect(requests.map((url) => url.split('?')[0]).sort()).toEqual([
      '/islands/broken',
      '/islands/members',
      '/islands/sign-ins',
      '/islands/stale',
    ]);
  });

  it('a re-render of the page while an island still streams does not make the browser load it again', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const page: PageObject = { component: 'app/Counter', props: {}, url: '/dashboard', version: null };
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const result = await createSsrRenderer(resolve, { routes })(page, {
      resolveIsland: async (url) => {
        await held;

        return resolveIsland(url);
      },
    });
    const reader = (result.html as ReadableStream<Uint8Array>).getReader();
    const decoder = new TextDecoder();
    // The shell first, the island's boundary still pending; then the rest — all read before the browser side starts
    // (React does not allow its server and browser renderers to run at the same time in one process).
    const shell = decoder.decode((await reader.read()).value);

    release();
    let rest = '';

    for (;;) {
      const { done, value } = await reader.read();

      if (done) break;
      rest += decoder.decode(value);
    }

    // The document so far: only the shell has arrived — and it is still loading (React fails a pending boundary of a
    // document that has finished loading: its server will never complete it).
    let readyState: DocumentReadyState = 'loading';

    Object.defineProperty(document, 'readyState', { configurable: true, get: () => readyState });
    document.head.innerHTML = `<script type="application/json" id="${PAGE_SCRIPT_ID}">${scriptJson(page)}</script>`;
    document.body.innerHTML = `<div id="app">${shell}</div>`;
    expect($('[data-testid="loading"]')).not.toBeNull();
    await start();
    await act(async () => ($('[data-testid="count"]') as HTMLButtonElement).click());
    expect($('[data-testid="count"]')!.textContent).toBe('1');
    // The rest of the stream arrives: the island with its data.
    $('#app')!.insertAdjacentHTML('beforeend', rest);
    for (const script of [...document.querySelectorAll('#app script:not([type])')]) new Function(script.textContent ?? '')();
    readyState = 'interactive';
    document.dispatchEvent(new Event('DOMContentLoaded'));
    await revealed();
    await until(() => expect($('[data-testid="entries"]')?.textContent).toBe('ada,alan'));
    delete (document as { readyState?: unknown }).readyState;
    expect(requests).toEqual([]);
    expect(reported(errors)).toEqual([]);
  });

  it('a streamed island whose view loads late keeps the server’s markup — no fallback, no request', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});

    await serve({ component: 'app/Counter', props: {}, url: '/dashboard', version: null });
    const content = $('[data-testid="sign-ins"]');
    let fallbacks = 0;
    let removed = false;
    const observer = new MutationObserver(() => {
      if ($('[data-testid="loading"]')) fallbacks++;
      if (!content!.isConnected || content!.getAttribute('style')) removed = true;
    });

    observer.observe($('#app')!, { subtree: true, childList: true, attributes: true });
    const view = holdView('SignIns');

    await start(view.resolve);
    // Past React's throttle for showing a fallback (300 ms).
    await revealed();
    expect($('[data-testid="sign-ins"]'), 'the server’s markup was replaced while the view loaded').toBe(content);
    await view.arrive();
    await revealed();
    observer.disconnect();
    expect($('[data-testid="sign-ins"]')).toBe(content);
    expect({ fallbacks, removed }, 'the fallback showed, or the content left the screen').toEqual({
      fallbacks: 0,
      removed: false,
    });
    expect(requests).toEqual([]);
    expect(reported(errors)).toEqual([]);
  });

  it('asks for the island’s own deferred props only once its view is there', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});

    await serve({ component: 'app/WithFeed', props: {}, url: '/dashboard', version: null });
    const content = $('[data-testid="feed"]');
    const view = holdView('Feed');

    await start(view.resolve);
    await revealed();
    expect(requests, 'asked before the view was there').toEqual([]);
    expect($('[data-testid="feed"]')).toBe(content);
    await view.arrive();
    await until(() => expect($('[data-testid="feed"]')?.textContent).toBe('ada|fetched'));
    expect(requests).toEqual(['/islands/feed']);
    expect(reported(errors)).toEqual([]);
  });

  it('starts polling only once the view is there', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});

    await serve({ component: 'app/Polled', props: {}, url: '/dashboard', version: null });
    const view = holdView('SignIns');

    // The app stays mounted: a hidden tab stops its poll for the tests after this one, also when this one fails.
    onTestFinished(async () => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
      document.dispatchEvent(new Event('visibilitychange'));
      await revealed();
      delete (document as { visibilityState?: unknown }).visibilityState;
    });
    await start(view.resolve);
    await revealed();
    expect(requests, 'polled before the view was there').toEqual([]);
    await view.arrive();
    await until(() => expect(requests.length).toBeGreaterThan(0));
  });

  it('an eager island whose region a `visible` one of the same URL made still asks for and shows its content', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    // Never scrolled into view: only the eager island may ask.
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        observe() {}
        disconnect() {}
      },
    );
    onTestFinished(() => void vi.unstubAllGlobals());

    await serve({ component: 'app/Twice', props: {}, url: '/dashboard', version: null });
    await start();
    await revealed();
    await until(() => expect($('.eager [data-testid="entries"]')?.textContent).toBe('ada,alan'));
    expect($('.eager')!.getAttribute('data-status')).toBe('ready');
    expect(requests).toEqual(['/islands/sign-ins?limit=5']);
  });

  it('an island refused before its view arrived is released', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});

    await serve({ component: 'app/Renamed', props: {}, url: '/dashboard', version: null });
    const view = holdView('SignIns');

    await start(view.resolve);
    await revealed();
    vi.mocked(window.fetch).mockImplementation(async () => new Response(null, { status: 403 }));
    await act(async () => {
      await navigator.use(islands).region('/islands/sign-ins?limit=5', { owner: navigator.regionOwner }).reload();
    });
    expect($('[data-island="sign-ins"]')!.getAttribute('data-status')).toBe('forbidden');
    await act(async () => ($('[data-testid="rename"]') as HTMLButtonElement).click());
    expect($('[data-island="sign-ins"]')!.className, 'the island stayed pinned').toBe('after');
  });

  it('a view that fails to load shows `error` and still releases the island', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});

    await serve({ component: 'app/Renamed', props: {}, url: '/dashboard', version: null });
    const view = holdView('SignIns');

    await start(view.resolve);
    await view.fail();
    await revealed();
    await until(() => expect($('[data-testid="broken"]')).not.toBeNull());
    await act(async () => ($('[data-testid="rename"]') as HTMLButtonElement).click());
    expect($('[data-island="sign-ins"]')!.className, 'the island stayed pinned').toBe('after');
  });

  it('refuses a <Head> in an island (development): its error, not the page title', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});

    await serve({ component: 'app/WithHead', props: {}, url: '/dashboard', version: null });
    await start();
    await until(() => expect($('[data-testid="refused"]')).not.toBeNull());
    expect(document.title).not.toContain('From an island');
    expect(errors.mock.calls.flat().map(String).join('\n')).toContain(
      '<Head> in island [app/Titled] — islands cannot change the document head; set it on the page.',
    );
  });
});

describe('deferred props in the SSR stream', () => {
  const profile: PageObject = {
    component: 'app/Profile',
    props: { name: 'Ada' },
    url: '/users/1',
    version: null,
    deferredProps: { default: ['activity'] },
  };

  it('streams the group with the page and lands it without a request', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});

    await serve(profile, { complete: false, resolveDeferred: async () => ({ props: { activity: ['signed in'] } }) });
    expect(JSON.parse($(`#${PAGE_SCRIPT_ID}`)!.textContent!).streamedProps).toEqual(['default']);
    await start();
    await revealed();
    await until(() => expect($('[data-testid="activity"]')?.textContent).toBe('signed in'));
    expect(requests).toEqual([]);
    expect(reported(errors)).toEqual([]);
  });

  it('without streamedProps the browser asks for the group', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await serve(profile, { complete: false });
    expect(JSON.parse($(`#${PAGE_SCRIPT_ID}`)!.textContent!).streamedProps).toBeUndefined();
    await start();
    await until(() => expect($('[data-testid="activity"]')?.textContent).toBe('fetched'));
    expect(requests).toEqual(['/users/1']);
  });

  it('asks for a group the server could not stream', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await serve(profile, { complete: false, resolveDeferred: async () => null });
    await start();
    await revealed();
    await until(() => expect($('[data-testid="activity"]')?.textContent).toBe('fetched'));
    expect(requests).toEqual(['/users/1']);
  });
});
