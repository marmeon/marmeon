// @vitest-environment happy-dom
// @vitest-environment-options { "url": "https://app.test/users/1" }
/**
 * The adapter contract is real: a complete "UI adapter" in a dozen lines of plain DOM — it renders a page as its
 * component name and props in text — drives the client core through a visit, Back/Forward, deferred props, a partial
 * reload and a 409, and through islands (loaded, and hydrated from the SSR stream's data block), layers
 * (Back closes, Forward opens from memory), an action with an optimistic patch and its rollback, a flash message fired
 * once, the navigation guard, an instant visit's placeholder, remembered state and a postponed new build — with no UI
 * framework anywhere. A Vue (or Svelte, or Solid) adapter is this plus components.
 */
// happy-dom has no Navigation API: the History fallback writes the history — as an adapter attaches it there.
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RegionResult } from '../page.ts';
import {
  ACTION_HEADER,
  ACTION_REDIRECT_HEADER,
  ERROR_HEADER,
  FLASH_HEADER,
  LOCATION_HEADER,
  PAGE_HEADER,
  PAGE_SCRIPT_ID,
  PARTIAL_COMPONENT_HEADER,
  PARTIAL_DATA_HEADER,
  PURPOSE_HEADER,
  REGION_HEADER,
  REGION_STATUS_HEADER,
  RELOAD_HEADER,
  SUBMIT_HEADER,
  TURNED_AWAY_HEADER,
  VALIDATE_HEADER,
  VALIDATED_HEADER,
  type PageObject,
  PROTOCOL_VERSION,
} from '../protocol.ts';
import {
  actions,
  firstErrors,
  FORM_NAME_FIELD,
  formEntries,
  formObject,
  sameEntries,
  submitForm,
  guard,
  oldInput,
  oldValue,
  hasServerMarkup,
  instant,
  islands,
  optimistic,
  queryState,
  remember,
  revalidateOnBack,
  selection,
  isFormName,
  isHistoryState,
  isSentBackTo,
  liveValidationOnFirstUse,
  loadHistoryFallback,
  loadPageMessages,
  loadSensitiveFields,
  Navigator,
  prefetchWith,
  PROGRESS_ATTRIBUTE,
  readInitialPage,
  regionInitial,
  rootElement,
  scriptJson,
  showProgress,
  visitUrlOf,
  type PageMessages,
  RegionOwner,
} from './adapter.ts';
import { tabSync } from './index.ts';
import { SESSION_PATH } from '../tab-sync-protocol.ts';
import { FakeChannels, FakeWindow } from './test-window.ts';

// The rules that tell sensitive fields load on first use; these tests write and read at once.
await loadSensitiveFields();
const historyFallback = await loadHistoryFallback();

/** The whole adapter: the hydration entry, rendering a page object, the progress bar. */
async function createTextApp(rootId = 'app') {
  const initialPage = readInitialPage();
  const root = await rootElement(rootId);
  const render = async (page: PageObject) => {
    root.textContent = `${page.component} ${JSON.stringify(page.props)}`;
  };

  // "Hydrating" plain text means keeping the server's; without markup the adapter renders the page itself.
  if (!hasServerMarkup(root)) await render(initialPage);
  const navigator = new Navigator({ features: [historyFallback], initialPage, render });
  const stops = [navigator.start(), showProgress(navigator, { delayMs: 0 })];

  return { navigator, root, stop: () => stops.forEach((stop) => stop()) };
}

// ---- a server, as far as the protocol goes ----

const users: Record<string, string> = { '1': 'Ada', '2': 'Grace' };
const requests: { method: string; url: string; headers: Record<string, string> }[] = [];
let slow: Promise<void> | undefined;

const page = (component: string, url: string, props: Record<string, unknown>, extra: Partial<PageObject> = {}): PageObject => ({
  component,
  url,
  props,
  version: 'v1',
  ...extra,
});

function respond(body: PageObject, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { [PAGE_HEADER]: PROTOCOL_VERSION, 'content-type': 'application/json' },
  });
}

/** `/users/:id` with a deferred `activity` and an optional `stats` (only by name, in a partial reload); `POST /logout` → 409. */
async function server(input: string, init: RequestInit = {}): Promise<Response> {
  const url = new URL(input, 'https://app.test');
  const headers = { ...(init.headers as Record<string, string>) };

  requests.push({ method: init.method ?? 'GET', url: url.pathname + url.search, headers });
  await slow;
  if (url.pathname === '/logout' && init.method === 'POST') {
    // Signing out: ClientHistory.clear() — the client must load the next page fully and forget what it kept.
    return new Response(null, { status: 409, headers: { [LOCATION_HEADER]: '/login' } });
  }

  const id = /^\/users\/(\d+)$/.exec(url.pathname)?.[1];

  if (!id || !users[id]) return new Response('not found', { status: 404 });
  const all = { user: users[id], activity: [`${users[id]} signed in`], stats: { links: Number(id) * 3 } };
  const partial = headers[PARTIAL_COMPONENT_HEADER] === 'users/Show' ? headers[PARTIAL_DATA_HEADER]?.split(',') : undefined;

  if (partial)
    return respond(
      page('users/Show', url.pathname, Object.fromEntries(partial.map((key) => [key, all[key as keyof typeof all]]))),
    );

  return respond(page('users/Show', url.pathname, { user: all.user }, { deferredProps: { default: ['activity'] } }));
}

function serverRenderedDocument(initial: PageObject): void {
  document.head.innerHTML = `<script id="${PAGE_SCRIPT_ID}" type="application/json">${JSON.stringify(initial)}</script>`;
  document.body.innerHTML = `<div id="app">${initial.component} ${JSON.stringify(initial.props)}</div>`;
}

afterEach(() => {
  requests.length = 0;
  slow = undefined;
  vi.restoreAllMocks();
});

describe('a UI adapter on the client core alone (no UI framework)', () => {
  it('visits, goes back and forward, loads deferred props, reloads partially and follows a 409', async () => {
    window.fetch = server as typeof fetch;
    document.cookie = 'XSRF-TOKEN=token-from-the-cookie';
    const loads: string[] = [];

    window.location.assign = (url: string | URL) => void loads.push(String(url));
    serverRenderedDocument(page('users/Show', '/users/1', { user: 'Ada' }));

    const { navigator, root, stop } = await createTextApp();
    const text = () => root.textContent ?? '';

    expect(text()).toBe('users/Show {"user":"Ada"}'); // the server's markup, kept

    // A visit: the next page as JSON, rendered by the adapter; the history entry holds no props.
    await navigator.visit('/users/2');
    expect(requests.at(-1)).toMatchObject({
      method: 'GET',
      url: '/users/2',
      headers: { [PAGE_HEADER]: PROTOCOL_VERSION, 'x-marmeon-version': 'v1' },
    });
    expect(window.location.pathname).toBe('/users/2');
    expect(text()).toContain('"user":"Grace"');
    expect(isHistoryState(window.history.state)).toBe(true);
    expect(JSON.stringify(window.history.state)).not.toContain('Grace');

    // Deferred props: loaded right after the page showed, by a partial reload of their group, merged in.
    await vi.waitFor(() => expect(text()).toBe('users/Show {"user":"Grace","activity":["Grace signed in"]}'));
    expect(requests.at(-1)!.headers).toMatchObject({
      [PARTIAL_COMPONENT_HEADER]: 'users/Show',
      [PARTIAL_DATA_HEADER]: 'activity',
    });

    // Back and Forward: from the in-memory cache — no request, the page as it was left.
    const asked = requests.length;

    window.history.back();
    await vi.waitFor(() => expect(text()).toContain('"user":"Ada"'));
    expect(window.location.pathname).toBe('/users/1');
    window.history.forward();
    await vi.waitFor(() => expect(text()).toContain('"user":"Grace"'));
    expect(requests.length).toBe(asked);

    // A partial reload: only `stats` is asked for and sent, and merged into the props the page has.
    let release!: () => void;

    slow = new Promise((done) => (release = done));
    const reloading = navigator.reload({ only: ['stats'] });

    // The progress bar of the core shows while it runs (delay 0) — plain DOM, no adapter code.
    await vi.waitFor(() => expect(document.querySelector(`[${PROGRESS_ATTRIBUTE}]`)).not.toBeNull());
    release();
    await reloading;
    expect(requests.at(-1)!.headers).toMatchObject({ [PARTIAL_COMPONENT_HEADER]: 'users/Show', [PARTIAL_DATA_HEADER]: 'stats' });
    expect(text()).toBe('users/Show {"user":"Grace","activity":["Grace signed in"],"stats":{"links":6}}');

    // A 409 with a location (signing out, a new build): a full page load there, every page in memory dropped.
    expect(navigator.cachedPages).toBeGreaterThan(0);
    const ended = await navigator.visit('/logout', { method: 'post' });

    expect(requests.at(-1)).toMatchObject({
      method: 'POST',
      url: '/logout',
      headers: { 'x-xsrf-token': 'token-from-the-cookie' },
    });
    expect(ended).toBeUndefined();
    expect(loads).toEqual(['https://app.test/login']);
    expect(navigator.cachedPages).toBe(0);
    stop();
  });

  it('refuses an owner the navigator did not make: a forged one writes into no entry and loads nothing', async () => {
    serverRenderedDocument(page('users/Show', '/users/1', { user: 'Ada' }));
    window.fetch = (async (input: string, init: RequestInit = {}) => server(input, init)) as typeof fetch;
    const { navigator, stop } = await createTextApp();
    const forged = new RegionOwner(navigator.regionOwner.entry);

    expect(() => navigator.use(islands).region('/islands/sign-ins', { owner: forged })).toThrow(TypeError);
    expect(forged.live.size).toBe(0);
    expect(navigator.regionOwner.live.size).toBe(0);
    expect(requests).toEqual([]);
    stop();
  });

  it('takes the owner of its own navigator only: another app on the page makes no region in this one, and a key nothing shows keeps nothing', async () => {
    serverRenderedDocument(page('users/Show', '/users/1', { user: 'Ada' }));
    window.fetch = (async (input: string, init: RequestInit = {}) => server(input, init)) as typeof fetch;
    const mine = await createTextApp();
    const other = new Navigator({ features: [], initialPage: readInitialPage(), render: async () => undefined });

    expect(() => mine.navigator.use(islands).region('/islands/sign-ins', { owner: other.regionOwner })).toThrow(TypeError);
    expect(() => other.use(islands).region('/islands/sign-ins', { owner: mine.navigator.regionOwner })).toThrow(TypeError);
    expect(requests).toEqual([]);
    const entry = mine.navigator.regionOwner.entry!;
    // A key nothing shows gets a detached store: it creates no slot and is empty again on the next ask.
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const lost = mine.navigator.use(remember).of('no-such-entry');

    lost.set('draft', 'x');
    expect(mine.navigator.use(remember).of('no-such-entry').size).toBe(0);
    const unselected = mine.navigator.use(selection).of('members', 'no-such-entry');

    unselected.set([1], true);
    expect(mine.navigator.use(selection).of('members', 'no-such-entry').keys).toEqual([]);
    expect(mine.navigator.regionOwner.entry).toBe(entry);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('"no-such-entry" is not on screen'));
    expect(() => mine.navigator.use(remember).of(entry)).not.toThrow();
    expect(() => mine.navigator.use(selection).of('members', entry)).not.toThrow();
    expect(() => mine.navigator.use(selection).of('members')).not.toThrow();
    mine.stop();
  });

  it('renders islands: each a region of the page — loaded after it, kept in its entry, shown again on Back without a request', async () => {
    window.fetch = (async (input: string, init: RequestInit = {}) => {
      const url = new URL(input, 'https://app.test');
      const headers = { ...(init.headers as Record<string, string>) };

      requests.push({ method: init.method ?? 'GET', url: url.pathname + url.search, headers });
      if (headers[REGION_HEADER] !== 'island') return server(input, init);
      // The server's side (packages/server): the island's region object — or, for the admins' island, its outcome.
      if (url.pathname === '/islands/admins')
        return new Response(null, { status: 204, headers: { [REGION_STATUS_HEADER]: 'forbidden' } });
      const body = { component: 'dashboard/SignIns', props: { who: ['Ada'] }, url: url.pathname + url.search, version: 'v1' };

      return new Response(JSON.stringify(body), {
        headers: { [PAGE_HEADER]: PROTOCOL_VERSION, [REGION_HEADER]: 'island', 'content-type': 'application/json' },
      });
    }) as typeof fetch;
    serverRenderedDocument(page('users/Show', '/users/1', { user: 'Ada' }));
    // The adapter: a page renders its islands into elements of their own, from the regions of its entry (`owner`).
    const initialPage = readInitialPage();
    const root = await rootElement('app');
    let navigator!: Navigator;
    const renderIsland = (element: Element, url: string, owner = navigator.regionOwner) => {
      const region = navigator.use(islands).region(url, { owner });
      const draw = () => {
        const { status, region: shown } = region.snapshot;

        element.textContent = shown ? `${shown.component} ${JSON.stringify(shown.props)}` : status;
      };

      region.subscribe(draw);
      draw();
      void region.load();
    };

    navigator = new Navigator({
      features: [historyFallback],
      initialPage,
      render: async (next, { owner }) => {
        root.innerHTML = `<p>${next.component}</p><div id="island"></div><div id="admins"></div>`;
        renderIsland(root.querySelector('#island')!, '/islands/sign-ins?limit=5', owner);
        renderIsland(root.querySelector('#admins')!, '/islands/admins', owner);
      },
    });
    const stop = navigator.start();

    await navigator.visit('/users/2');
    const island = () => root.querySelector('#island')!.textContent;

    await vi.waitFor(() => expect(island()).toBe('dashboard/SignIns {"who":["Ada"]}'));
    expect(root.querySelector('#admins')!.textContent).toBe('forbidden');
    expect(requests.filter((request) => request.headers[REGION_HEADER] === 'island').map((request) => request.url)).toEqual([
      '/islands/sign-ins?limit=5',
      '/islands/admins',
    ]);

    await navigator.visit('/users/1');
    const asked = requests.length;

    window.history.back();
    await vi.waitFor(() => expect(window.location.pathname).toBe('/users/2'));
    await vi.waitFor(() => expect(island()).toBe('dashboard/SignIns {"who":["Ada"]}'));
    expect(root.querySelector('#admins')!.textContent).toBe('forbidden');
    // From the entry's memory: the island requests not again — the page's deferred props neither.
    expect(requests.slice(asked).filter((request) => request.headers[REGION_HEADER] === 'island')).toEqual([]);
    expect(JSON.stringify(window.history.state)).not.toContain('Ada');
    stop();
  });

  it("names the package entry it runs in on every request — and sends nothing in the app's own document", async () => {
    window.fetch = server as typeof fetch;
    serverRenderedDocument(page('status::Index', '/users/1', {}, { entry: 'status' }));
    const inEntry = new Navigator({
      features: [historyFallback, islands],
      initialPage: readInitialPage(),
      render: async () => undefined,
    });
    const stopEntry = inEntry.start();

    await inEntry.visit('/users/2');
    await inEntry.use(islands).region('/islands/admins').load();
    // The visit, its deferred props and the island: all of them.
    expect(requests.length).toBeGreaterThanOrEqual(2);
    expect(requests.map((request) => request.headers['x-marmeon-entry'])).toEqual(requests.map(() => 'status'));
    expect(requests.some((request) => request.headers[REGION_HEADER] === 'island')).toBe(true);
    stopEntry();
    requests.length = 0;

    serverRenderedDocument(page('users/Show', '/users/1', {}));
    const app = new Navigator({ features: [historyFallback], initialPage: readInitialPage(), render: async () => undefined });
    const stopApp = app.start();

    await app.visit('/users/2');
    expect(requests.length).toBeGreaterThanOrEqual(1);
    expect(requests.some((request) => 'x-marmeon-entry' in request.headers)).toBe(false);
    stopApp();
  });

  it('loads a page of another entry fully: a 409 for `entry` is not postponed like a new build', async () => {
    const loads: string[] = [];

    window.location.assign = (url: string | URL) => void loads.push(String(url));
    window.fetch = (async () =>
      new Response(null, { status: 409, headers: { [LOCATION_HEADER]: '/status', [RELOAD_HEADER]: 'entry' } })) as typeof fetch;
    serverRenderedDocument(page('users/Show', '/users/1', {}));
    const navigator = new Navigator({
      features: [historyFallback],
      initialPage: readInitialPage(),
      render: async () => undefined,
    });
    const stop = navigator.start();

    await navigator.visit('/status');
    expect(loads).toEqual([`${window.location.origin}/status`]);
    stop();
  });

  it('shows the exception of an island whose answer speaks another protocol version', async () => {
    window.fetch = (async (input: string, init: RequestInit = {}) => {
      const headers = { ...(init.headers as Record<string, string>) };

      if (headers[REGION_HEADER] !== 'island') return server(input, init);
      const body = { component: 'dashboard/SignIns', props: {}, url: '/islands/sign-ins', version: 'v1' };

      return new Response(JSON.stringify(body), {
        headers: { [PAGE_HEADER]: '2', [REGION_HEADER]: 'island', 'content-type': 'application/json' },
      });
    }) as typeof fetch;
    serverRenderedDocument(page('users/Show', '/users/1', {}));
    const navigator = new Navigator({
      features: [historyFallback],
      initialPage: readInitialPage(),
      render: async () => undefined,
    });
    const stop = navigator.start();
    const region = navigator.use(islands).region('/islands/sign-ins');

    await region.load();
    expect(region.snapshot.status).toBe('exception');
    stop();
  });

  it('renders layers: each over the page in an element of its own — Back closes the top one, the page untouched; the core loads their code', async () => {
    window.fetch = (async (input: string, init: RequestInit = {}) => {
      const url = new URL(input, 'https://app.test');
      const headers = { ...(init.headers as Record<string, string>) };

      requests.push({ method: init.method ?? 'GET', url: url.pathname + url.search, headers });
      if (url.pathname !== '/users/1/edit') return server(input, init);

      // The server's side: a layer's page object (`this.view(…).layer({ base })`).
      return respond(page('users/Edit', '/users/1/edit', { name: 'Ada' }, { layer: { key: 'users/Edit', base: '/users/1' } }));
    }) as typeof fetch;
    window.history.replaceState(null, '', '/users/1');
    serverRenderedDocument(page('users/Show', '/users/1', { user: 'Ada' }));
    const initialPage = readInitialPage();
    const root = await rootElement('app');
    let pageRenders = 0;
    // The adapter: the page as before — and, when only the layers change (the same page), the layers alone.
    let shown: PageObject | undefined;
    const navigator = new Navigator({
      features: [historyFallback],
      initialPage,
      render: async (next, { layers }) => {
        if (next !== shown) {
          shown = next;
          pageRenders++;
          root.innerHTML = `<p>${next.component}</p><div id="layers"></div>`;
        }

        root.querySelector('#layers')!.innerHTML = layers
          .map((layer) => `<dialog open data-depth="${layer.depth}">${layer.page.component}</dialog>`)
          .join('');
      },
    });
    const stop = navigator.start();
    const dialogs = () => [...root.querySelectorAll('dialog')].map((dialog) => dialog.textContent);

    // A plain visit, and the adapter attached no layers: the server answers with one, the core loads the layers' chunk first.
    await navigator.visit('/users/1/edit');
    expect(dialogs()).toEqual(['users/Edit']);
    expect(window.location.pathname).toBe('/users/1/edit');
    const renders = pageRenders;

    window.history.back();
    await vi.waitFor(() => expect(dialogs()).toEqual([]));
    expect(window.location.pathname).toBe('/users/1');
    expect(pageRenders).toBe(renders); // the page was not rendered again
    expect(JSON.stringify(window.history.state)).not.toContain('Ada');
    stop();
  });

  it('hydrates a streamed island from its data block: no request — and Back shows it from the entry’s memory', async () => {
    window.fetch = server as typeof fetch;
    window.history.replaceState(null, '', '/users/1');
    // What the SSR stream left in the document: the island's markup and, in its boundary, the `RegionResult` the kernel resolved.
    const streamed: RegionResult = {
      status: 'ready',
      region: { component: 'dashboard/SignIns', props: { who: ['Ada'] }, url: '/islands/sign-ins', version: 'v1' },
    };

    serverRenderedDocument(page('users/Show', '/users/1', { user: 'Ada' }));
    document.getElementById('app')!.innerHTML =
      `<p>users/Show</p><div id="island">dashboard/SignIns {"who":["Ada"]}</div><script type="application/json" id="marmeon-island-0">${scriptJson(streamed)}</script>`;
    const initialPage = readInitialPage();
    const root = await rootElement('app');
    let navigator!: Navigator;
    const renderIsland = (element: Element, owner: RegionOwner) => {
      // The adapter reads the data block once, while hydrating — a later render (Back) finds the region in the entry's memory.
      const block = document.getElementById('marmeon-island-0');
      const initial = block ? regionInitial(JSON.parse(block.textContent!) as RegionResult) : undefined;

      block?.remove();
      const region = navigator.use(islands).region('/islands/sign-ins', { owner, initial });
      const draw = () => {
        const shown = region.snapshot.region;

        element.textContent = shown ? `${shown.component} ${JSON.stringify(shown.props)}` : region.snapshot.status;
      };

      region.subscribe(draw);
      draw();
      void region.load();
    };

    navigator = new Navigator({
      features: [historyFallback],
      initialPage,
      render: async (next, { owner }) => {
        root.innerHTML = `<p>${next.component}</p><div id="island"></div>`;
        if (next.component === 'users/Show' && next.url === '/users/1') renderIsland(root.querySelector('#island')!, owner);
      },
    });
    const stop = navigator.start();

    renderIsland(root.querySelector('#island')!, navigator.regionOwner);
    const island = () => root.querySelector('#island')!.textContent;

    expect(island()).toBe('dashboard/SignIns {"who":["Ada"]}');
    await navigator.visit('/users/2');
    window.history.back();
    await vi.waitFor(() => expect(window.location.pathname).toBe('/users/1'));
    await vi.waitFor(() => expect(island()).toBe('dashboard/SignIns {"who":["Ada"]}'));
    expect(requests.filter((request) => request.headers[REGION_HEADER] === 'island')).toEqual([]);
    stop();
  });

  it('opens a layer, Back closes it, Forward opens it again from memory — no request either way', async () => {
    window.fetch = (async (input: string, init: RequestInit = {}) => {
      const url = new URL(input, 'https://app.test');
      const headers = { ...(init.headers as Record<string, string>) };

      requests.push({ method: init.method ?? 'GET', url: url.pathname + url.search, headers });
      if (url.pathname !== '/users/1/edit') return server(input, init);

      return respond(page('users/Edit', '/users/1/edit', { name: 'Ada' }, { layer: { key: 'users/Edit', base: '/users/1' } }));
    }) as typeof fetch;
    window.history.replaceState(null, '', '/users/1');
    serverRenderedDocument(page('users/Show', '/users/1', { user: 'Ada' }));
    const root = await rootElement('app');
    const navigator = new Navigator({
      features: [historyFallback],
      initialPage: readInitialPage(),
      render: async (next, { layers }) => {
        root.innerHTML = `<p>${next.component}</p>${layers.map((layer) => `<dialog open>${layer.page.component} ${JSON.stringify(layer.view.props)}</dialog>`).join('')}`;
      },
    });
    const stop = navigator.start();
    const dialogs = () => [...root.querySelectorAll('dialog')].map((dialog) => dialog.textContent);

    await navigator.visit('/users/1/edit', { layer: true });
    expect(requests.at(-1)!.headers).toMatchObject({ [REGION_HEADER]: 'layer' });
    expect(window.history.state).toMatchObject({ layer: { depth: 1 } });
    const asked = requests.length;

    window.history.back();
    await vi.waitFor(() => expect(dialogs()).toEqual([]));
    window.history.forward();
    await vi.waitFor(() => expect(dialogs()).toEqual(['users/Edit {"name":"Ada"}']));
    expect(window.location.pathname).toBe('/users/1/edit');
    expect(requests.length).toBe(asked);
    stop();
  });

  it('runs an action with an optimistic patch: shown at once, rolled back on a 422 — kept, with its flash, on success', async () => {
    let answer: 'invalid' | 'ok' = 'invalid';
    let release!: () => void;

    window.fetch = (async (input: string, init: RequestInit = {}) => {
      const url = new URL(input, 'https://app.test');
      const headers = { ...(init.headers as Record<string, string>) };

      requests.push({ method: init.method ?? 'GET', url: url.pathname + url.search, headers });
      if (headers[ACTION_HEADER] !== 'true') return server(input, init);
      await new Promise<void>((done) => (release = done));
      if (answer === 'invalid')
        return new Response(JSON.stringify({ message: 'Invalid.', errors: { link: ['Not yours.'] } }), {
          status: 422,
          headers: { 'content-type': 'application/json' },
        });
      // The kernel's answer to an action that redirected: 204 + where to, and the flash messages it took.
      const flash = [{ id: 'f1', key: 'toast', data: { message: 'Removed.' } }];

      return new Response(null, {
        status: 204,
        headers: { [ACTION_REDIRECT_HEADER]: '/users/1', [FLASH_HEADER]: encodeURIComponent(JSON.stringify(flash)) },
      });
    }) as typeof fetch;
    window.history.replaceState(null, '', '/users/1');
    serverRenderedDocument(page('users/Show', '/users/1', { links: ['blog', 'code'] }));
    const { navigator, root, stop } = await createTextApp();
    const toasts: string[] = [];

    navigator.on('flash', (message) => toasts.push((message.data as { message: string }).message));
    // The adapter attaches the features where it uses them: actions, and the patches of the page's entry.
    const run = navigator.use(actions).run;
    const pageTarget = () => navigator.use(optimistic).target(navigator.regionOwner.entry!);
    const withoutCode = {
      target: pageTarget(),
      patch: (props: Readonly<Record<string, unknown>>) => ({
        links: (props.links as string[]).filter((link) => link !== 'code'),
      }),
    };

    const failing = run('/users/1/links/code', { method: 'delete', optimistic: withoutCode });

    await vi.waitFor(() => expect(root.textContent).toBe('users/Show {"links":["blog"]}')); // at once, before the answer
    release();
    expect(await failing).toMatchObject({ ok: false, kind: 'invalid', errors: { link: ['Not yours.'] } });
    expect(root.textContent).toBe('users/Show {"links":["blog","code"]}'); // rolled back
    expect(requests.at(-1)!.headers).toMatchObject({ [ACTION_HEADER]: 'true', accept: 'application/json' });

    answer = 'ok';
    const succeeding = run('/users/1/links/code', { method: 'delete', optimistic: { ...withoutCode, target: pageTarget() } });

    await vi.waitFor(() => expect(root.textContent).toBe('users/Show {"links":["blog"]}'));
    release();
    expect(await succeeding).toMatchObject({ ok: true, kind: 'redirect', redirect: '/users/1' });
    expect(root.textContent).toBe('users/Show {"links":["blog"]}'); // no reload asked: the patch is the state now
    expect(toasts).toEqual(['Removed.']);
    expect(window.location.pathname).toBe('/users/1'); // an action never navigates
    expect(JSON.stringify(window.history.state)).not.toContain('blog');
    stop();
  });

  it('fires a flash message once: not again for a partial reload that brings it again, nor for Back/Forward', async () => {
    const toast = { id: 'saved-1', key: 'toast', data: { message: 'Saved.' } };

    window.fetch = (async (input: string, init: RequestInit = {}) => {
      const url = new URL(input, 'https://app.test');
      const headers = { ...(init.headers as Record<string, string>) };

      requests.push({ method: init.method ?? 'GET', url: url.pathname + url.search, headers });
      if (url.pathname === '/users/1' && init.method === 'PUT')
        return respond(page('users/Show', '/users/1', { user: 'Ada L.' }, { flash: [toast] }));
      // A race of two requests delivered the same message twice: by its id, it fires once.
      if (headers[PARTIAL_DATA_HEADER])
        return respond(page('users/Show', '/users/1', { stats: { links: 3 } }, { flash: [toast] }));

      return server(input, init);
    }) as typeof fetch;
    window.history.replaceState(null, '', '/users/1');
    serverRenderedDocument(page('users/Show', '/users/1', { user: 'Ada' }));
    const { navigator, stop } = await createTextApp();
    const toasts: string[] = [];

    navigator.onFlash('toast', (message) => toasts.push((message.data as { message: string }).message));
    await navigator.visit('/users/1', { method: 'put', data: { name: 'Ada L.' } });
    expect(toasts).toEqual(['Saved.']);
    await navigator.reload({ only: ['stats'] });
    await navigator.visit('/users/2');
    window.history.back();
    await vi.waitFor(() => expect(window.location.pathname).toBe('/users/1'));
    window.history.forward();
    await vi.waitFor(() => expect(window.location.pathname).toBe('/users/2'));
    expect(toasts).toEqual(['Saved.']);
    // The core keeps no message with a page: the history entry and the page in memory hold none.
    expect(JSON.stringify(window.history.state)).not.toContain('Saved');
    stop();
  });

  it('guards unsaved changes: the adapter’s dialog says Stay — no request, Back undone; Leave — the visit goes', async () => {
    window.fetch = server as typeof fetch;
    window.history.replaceState(null, '', '/users/1');
    serverRenderedDocument(page('users/Show', '/users/1', { user: 'Ada' }));
    const root = await rootElement('app');
    // The adapter's confirm: its own dialog (here: an answer queue) — the core decides what the answer means.
    const asked: string[] = [];
    let answer = false;
    const navigator = new Navigator({
      features: [historyFallback],
      initialPage: readInitialPage(),
      render: async (next) => void (root.textContent = `${next.component} ${JSON.stringify(next.props)}`),
      confirm: (request) => (asked.push(`${request.kind}: ${request.message}`), answer),
    });
    const stop = navigator.start();

    await navigator.visit('/users/2');
    await vi.waitFor(() => expect(root.textContent).toContain('activity')); // its deferred props are in
    let dirty = true;
    const lift = navigator.use(guard).add({ message: 'Unsaved changes.', active: () => dirty });
    const sent = requests.length;

    expect(await navigator.visit('/users/1')).toBeUndefined();
    expect(requests.length).toBe(sent); // Stay: nothing sent
    expect(asked).toEqual(['leave: Unsaved changes.']);

    // Back: the browser went already — the core goes forward again and asks; Stay keeps the page and its URL.
    window.history.back();
    await vi.waitFor(() => expect(asked.length).toBe(2));
    await vi.waitFor(() => expect(window.location.pathname).toBe('/users/2'));
    expect(root.textContent).toContain('"user":"Grace"');

    answer = true;
    await navigator.visit('/users/1');
    expect(window.location.pathname).toBe('/users/1');
    expect(asked.length).toBe(3);
    dirty = false;
    await navigator.visit('/users/2');
    expect(asked.length).toBe(3); // nothing unsaved: nothing asked
    lift();
    stop();
  });

  it('asks through the adapter’s dialog when a partial reload is answered with another page: Stay keeps the page and its address', async () => {
    window.fetch = ((input: string, init: RequestInit = {}) =>
      new URL(input, 'https://app.test').pathname === '/media'
        ? Promise.resolve(respond(page('media/Index', '/', {})))
        : server(input, init)) as typeof fetch;
    window.history.replaceState(null, '', '/users/1');
    serverRenderedDocument(page('users/Show', '/users/1', { user: 'Ada' }));
    const root = await rootElement('app');
    const asked: string[] = [];
    let answer = false;
    const navigator = new Navigator({
      features: [historyFallback],
      initialPage: readInitialPage(),
      render: async (next) => void (root.textContent = `${next.component} ${JSON.stringify(next.props)}`),
      confirm: (request) => (asked.push(`${request.kind}: ${request.message}`), answer),
    });
    const stop = navigator.start();
    const lift = navigator.use(guard).add({ message: 'Unsaved changes.' });
    const before = root.textContent;

    expect(
      await navigator.visit('/media', {
        method: 'post',
        data: {},
        only: [],
        preserveState: true,
      }),
    ).toBeUndefined();
    expect(asked).toEqual(['leave: Unsaved changes.']);
    expect(root.textContent).toBe(before);
    expect(window.location.pathname).toBe('/users/1');

    answer = true;
    await navigator.visit('/media', {
      method: 'post',
      data: {},
      only: [],
      preserveState: true,
    });
    expect(root.textContent).toContain('media/Index');
    expect(window.location.pathname).toBe('/');
    lift();
    stop();
  });

  it('shows an instant visit’s placeholder, remembers state per entry and postpones a new build — all from the core', async () => {
    let release!: () => void;
    let newBuild = false;

    window.fetch = (async (input: string, init: RequestInit = {}) => {
      const url = new URL(input, 'https://app.test');

      requests.push({
        method: init.method ?? 'GET',
        url: url.pathname + url.search,
        headers: { ...(init.headers as Record<string, string>) },
      });
      if (newBuild)
        return new Response(null, { status: 409, headers: { [LOCATION_HEADER]: url.pathname, [RELOAD_HEADER]: 'version' } });
      if (url.pathname === '/users/2') await new Promise<void>((done) => (release = done));

      return server(input, init);
    }) as typeof fetch;
    const loads: string[] = [];

    window.location.assign = (url: string | URL) => void loads.push(String(url));
    window.history.replaceState(null, '', '/users/1');
    serverRenderedDocument(page('users/Show', '/users/1', { user: 'Ada' }));
    const root = await rootElement('app');
    let owner!: RegionOwner;
    const navigator = new Navigator({
      features: [historyFallback],
      initialPage: readInitialPage(),
      // The adapter: a placeholder is the view's own (`users/Show` → "Loading <name> …"), never the view with partial props.
      render: async (next, options) => {
        if (options.placeholder) return void (root.textContent = `Loading ${String(next.props.name)} …`);
        owner = options.owner;
        root.textContent = `${next.component} ${JSON.stringify(next.props)}`;
      },
    });

    owner = navigator.regionOwner;
    // Instant visits — attached where an instant link renders (React loads them then).
    navigator.use(instant);
    const stop = navigator.start();
    // Remembered state of /users/1's entry — the feature attached where a component remembers.
    const remembered = () => navigator.use(remember).of(owner.entry!);

    remembered().set('tab', 'links');

    const visiting = navigator.visit('/users/2', { instant: { component: 'users/Show', props: { name: 'Grace' } } });

    await vi.waitFor(() => expect(root.textContent).toBe('Loading Grace …'));
    expect(window.location.pathname).toBe('/users/1'); // the entry comes with the page
    release();
    await visiting;
    expect(root.textContent).toContain('"user":"Grace"');
    expect(window.location.pathname).toBe('/users/2');
    expect(remembered().has('tab')).toBe(false);
    window.history.back();
    await vi.waitFor(() => expect(window.location.pathname).toBe('/users/1'));
    await vi.waitFor(() => expect(remembered().get('tab')).toBe('links'));

    // A new build (409 + `x-marmeon-reload: version`): the adapter keeps the page — "a new version is available".
    newBuild = true;
    navigator.on('version', (event) => event.preventDefault());
    expect(await navigator.visit('/users/2')).toBeUndefined();
    expect(loads).toEqual([]);
    expect(navigator.newVersion).toBe('https://app.test/users/2');
    expect(root.textContent).toContain('"user":"Ada"');
    navigator.reloadForNewVersion();
    expect(loads).toEqual(['https://app.test/users/2']);
    stop();
  });

  it('prefetches with the code loaded on the first hover: the click asks nothing, an instant link to it shows no placeholder', async () => {
    window.fetch = server as typeof fetch;
    window.history.replaceState(null, '', '/users/1');
    serverRenderedDocument(page('users/Show', '/users/1', { user: 'Ada' }));
    const root = await rootElement('app');
    const placeholders: string[] = [];
    const navigator = new Navigator({
      features: [historyFallback],
      initialPage: readInitialPage(),
      render: async (next, options) => {
        if (options.placeholder) placeholders.push(next.url);
        root.textContent = `${next.component} ${JSON.stringify(next.props)}`;
      },
    });
    const stop = navigator.start();
    // Page requests — not the deferred props a page loads after it.
    const pages = () =>
      requests
        .filter((request) => !request.headers[PARTIAL_DATA_HEADER])
        .map((request) => `${request.method} ${request.url} ${request.headers[PURPOSE_HEADER] ?? ''}`.trim());

    // An instant link rendered (its feature attached), then the pointer rested on it: the prefetch feature attaches with its
    // chunk, after the instant visits — its hooks still run first (`order`), so the instant visit knows the page is here.
    navigator.use(instant);
    await prefetchWith(navigator, '/users/2');
    expect(pages()).toEqual(['GET /users/2 prefetch']);
    await navigator.visit('/users/2', { instant: { component: 'users/Show', props: { name: 'Grace' } } });
    expect(root.textContent).toContain('"user":"Grace"');
    expect(pages()).toEqual(['GET /users/2 prefetch']);
    expect(placeholders).toEqual([]);

    // Never across a write: what a form changed is asked for again.
    await prefetchWith(navigator, '/users/1');
    await navigator.visit('/users/2', { method: 'put', data: { name: 'Grace H.' } });
    await navigator.visit('/users/1');
    expect(pages()).toEqual(['GET /users/2 prefetch', 'GET /users/1 prefetch', 'PUT /users/2', 'GET /users/1']);
    // Never anything but a GET.
    await prefetchWith(navigator, '/logout', { method: 'post' } as never);
    expect(pages()).toHaveLength(4);
    stop();
  });

  it('reloads what a view declares when Back shows it from memory — with the revalidateOnBack feature attached', async () => {
    window.fetch = server as typeof fetch;
    const revalidations = () =>
      requests.filter((request) => request.headers[PARTIAL_DATA_HEADER] === 'stats').map((request) => request.url);

    for (const attached of [false, true]) {
      window.history.replaceState(null, '', '/users/1');
      serverRenderedDocument(page('users/Show', '/users/1', { user: 'Ada' }));
      const root = await rootElement('app');
      const navigator = new Navigator({
        features: [historyFallback],
        initialPage: readInitialPage(),
        render: async (next) => void (root.textContent = `${next.component} ${JSON.stringify(next.props)}`),
        // The view says so (React: `Show.revalidateOnBack = ['stats']`) — read by the feature, when it is attached.
        revalidateOnBack: (component) => (component === 'users/Show' ? ['stats'] : undefined),
      });

      if (attached) navigator.use(revalidateOnBack);
      const stop = navigator.start();

      await navigator.visit('/users/2');
      requests.length = 0;
      window.history.back();
      await vi.waitFor(() => expect(window.location.pathname).toBe('/users/1'));
      await vi.waitFor(() => expect(root.textContent).toContain('"user":"Ada"')); // from memory, at once
      if (attached) await vi.waitFor(() => expect(root.textContent).toContain('"stats":{"links":3}'));
      else await new Promise((done) => setTimeout(done, 20));
      expect(revalidations()).toEqual(attached ? ['/users/1'] : []);
      stop();
    }
  });

  it('keeps URL state with the query-state feature, attached where it is used', async () => {
    window.fetch = (async (input: string, init: RequestInit = {}) => {
      const url = new URL(input, 'https://app.test');

      requests.push({
        method: init.method ?? 'GET',
        url: url.pathname + url.search,
        headers: { ...(init.headers as Record<string, string>) },
      });
      const sort = url.searchParams.get('sort') ?? 'name';

      return respond(
        page(
          'people/Index',
          url.pathname + url.search,
          { people: sort === 'name' ? ['Ada', 'Grace'] : ['Grace', 'Ada'] },
          { query: { sort }, queryDefaults: { sort: 'name' } },
        ),
      );
    }) as typeof fetch;
    window.history.replaceState(null, '', '/people');
    serverRenderedDocument(
      page('people/Index', '/people', { people: ['Ada', 'Grace'] }, { query: {}, queryDefaults: { sort: 'name' } }),
    );
    const { navigator, root, stop } = await createTextApp();
    // The adapter attaches it where a component shows query state — an app without it carries none of its code.
    const state = navigator.use(queryState).create<{ sort: string }>({ only: ['people'] });

    expect(state.value()).toEqual({ sort: 'name' });
    state.set({ sort: '-name' });
    expect(state.value()).toEqual({ sort: '-name' }); // at once — the URL follows with the visit
    await vi.waitFor(() => expect(root.textContent).toBe('people/Index {"people":["Grace","Ada"]}'));
    expect(requests.at(-1)).toMatchObject({ url: '/people?sort=-name', headers: { [PARTIAL_DATA_HEADER]: 'people' } });
    expect(window.location.search).toBe('?sort=-name');
    state.set({ sort: undefined }); // back to the default: no query at all
    await vi.waitFor(() => expect(window.location.search).toBe(''));
    state.dispose();
    stop();
  });

  it('renders the page itself when the server sent no markup (SSR failed or ssr = false)', async () => {
    serverRenderedDocument(page('users/Show', '/users/1', { user: 'Ada' }));
    document.getElementById('app')!.innerHTML = '\n  ';
    const { root, stop } = await createTextApp();

    expect(root.textContent).toBe('users/Show {"user":"Ada"}');
    stop();
  });

  it('shares link and form behaviour: which clicks visit, the first error per field', () => {
    const click = { button: 0, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, defaultPrevented: false };
    const location = { href: 'https://app.test/users/1', origin: 'https://app.test' };

    expect(visitUrlOf(click, '/users/2?tab=links#top', undefined, location)).toBe('https://app.test/users/2?tab=links#top');
    expect(visitUrlOf({ ...click, metaKey: true }, '/users/2', undefined, location)).toBeUndefined(); // a new tab
    expect(visitUrlOf(click, '/users/2', '_blank', location)).toBeUndefined();
    expect(visitUrlOf(click, 'https://example.com/', undefined, location)).toBeUndefined();
    expect(visitUrlOf({ ...click, defaultPrevented: true }, '/users/2', undefined, location)).toBeUndefined();
    expect(
      Object.keys(
        firstErrors(page('users/Edit', '/users/1/edit', { errors: JSON.parse('{"__proto__":["Bad."],"toString":["Bad."]}') })),
      ),
    ).toEqual(['__proto__', 'toString']);
    expect(
      firstErrors(page('users/Edit', '/users/1/edit', { errors: { name: ['Too short.', 'Taken.'], bio: 'Too long.' } })),
    ).toEqual({ name: 'Too short.', bio: 'Too long.' });
  });

  it('isFormName takes a string of 1 to 128 units and nothing else', () => {
    expect(FORM_NAME_FIELD).toBe('_form');
    expect(isFormName('a')).toBe(true);
    expect(isFormName('a'.repeat(128))).toBe(true);
    expect(isFormName('😀')).toBe(true); // a paired surrogate survives
    // A form encoding or the HTML parser changes these: LF and CR (to CRLF), a lone surrogate (to U+FFFD), NUL (to U+FFFD).
    for (const changed of ['a\nb', 'a\rb', 'x\ud800y', 'x\udc00y', 'x\ud800', 'a\u0000b'])
      expect(isFormName(changed)).toBe(false);
    expect(isSentBackTo(page('users/Edit', '/users/1/edit', { _form: 'a\nb' }), 'a\nb')).toBe(true);
    expect(isFormName('')).toBe(false);
    expect(isFormName('a'.repeat(129))).toBe(false);
    for (const value of [42, null, undefined, {}, ['a'], true]) expect(isFormName(value)).toBe(false);
  });

  it('isSentBackTo skips only the errors another named form was sent back with', () => {
    const sent = (props: Record<string, unknown>) => page('users/Edit', '/users/1/edit', props);
    const names: [string, Record<string, unknown>][] = [
      ['absent', {}],
      ['null', { _form: null }],
      ['42', { _form: 42 }],
      ['empty', { _form: '' }],
      ['129 units', { _form: 'x'.repeat(129) }],
    ];

    // A page without a usable name: every form takes the errors, as before.
    for (const [, props] of names) {
      for (const formName of [undefined, 'a', 'b']) expect(isSentBackTo(sent(props), formName)).toBe(true);
    }

    // An invalid name of the form is no name: the errors show, as before.
    for (const invalid of ['', 'x'.repeat(129), 42 as never]) expect(isSentBackTo(sent({ _form: 'a' }), invalid)).toBe(true);
    expect(isSentBackTo(sent({ _form: 'a' }), undefined)).toBe(true);
    expect(isSentBackTo(sent({ _form: 'a' }), 'a')).toBe(true);
    expect(isSentBackTo(sent({ _form: 'a' }), 'b')).toBe(false);
  });

  it('reads the input a form was sent back with by a field’s name: texts, lists of texts, own keys only', () => {
    const TOKENS = { method: 'post', url: '/tokens' };
    const old = oldInput(
      page('tokens/Create', '/tokens/create', {
        _old: {
          action: 'POST /tokens',
          input: JSON.parse(
            '{"name":"CI","abilities":["read","write"],"one":"only","none":[],"meta":{"a.b":"dotted"},"links":[{"url":"https://a.test"}],"user":{"age":7,"admin":false},"__proto__":"x"}',
          ),
        },
      }),
      TOKENS,
    );

    expect(oldValue(old, 'name')).toBe('CI');
    expect(oldValue(old, 'abilities[]')).toEqual(['read', 'write']);
    expect(oldValue(old, 'one[]'), 'a single value of a list name').toEqual(['only']);
    expect(oldValue(old, 'meta[a.b]'), 'a bracket key with a dot').toBe('dotted');
    expect(oldValue(old, 'none[]'), 'an empty list: nothing ticked, not "no input"').toEqual([]);
    expect(oldValue(old, 'links[0][url]')).toBe('https://a.test');
    expect(oldValue(old, 'user[age]'), 'a number of a JSON body').toBe('7');
    expect(oldValue(old, 'user[admin]')).toBe('false');
    expect(oldValue(old, '__proto__'), 'an own key').toBe('x');
    expect(oldValue({ '[]': 'x' }, '[]'), 'a literal name that ends in `[]`').toBe('x');
    // What the field cannot hold, or what the input does not have, is no value.
    expect(oldValue(old, 'abilities'), 'a list for a text field').toBeUndefined();
    expect(oldValue(old, 'user'), 'an object for a text field').toBeUndefined();
    expect(oldValue(old, 'links[]'), 'objects for a list of texts').toBeUndefined();
    expect(oldValue(old, 'missing')).toBeUndefined();
    expect(oldValue(old, 'toString'), 'no inherited member').toBeUndefined();
    expect(oldValue(old, 'name[length]'), 'no member of a text').toBeUndefined();
    // No input, or one of the wrong shape: none.
    for (const _old of [undefined, null, 'text', ['a']])
      expect(oldInput(page('tokens/Create', '/tokens/create', { _old }), TOKENS), JSON.stringify(_old)).toEqual({});
  });

  it('gives the input only to the form of the submit it belongs to: same method, same path', () => {
    const sentBack = page('notes/Index', '/notes', { _old: { action: 'PUT /notes/1', input: { title: 'Mine' } } });

    expect(oldInput(sentBack, { method: 'put', url: '/notes/1' })).toEqual({ title: 'Mine' });
    expect(oldInput(sentBack, { method: 'PUT', url: 'https://app.test/notes/1?tab=x' }), 'the query is no part of it').toEqual({
      title: 'Mine',
    });
    // Another row of the same route, another method on the same path, another route: nothing to refill from.
    expect(oldInput(sentBack, { method: 'put', url: '/notes/2' })).toEqual({});
    expect(oldInput(sentBack, { method: 'delete', url: '/notes/1' })).toEqual({});
    expect(oldInput(sentBack, { method: 'post', url: '/notes' })).toEqual({});
    // Input that names no submit (a page's own prop of the old shape) refills nothing.
    for (const _old of [{ title: 'Mine' }, { input: { title: 'Mine' } }, { action: 5, input: { title: 'Mine' } }])
      expect(oldInput(page('notes/Index', '/notes', { _old }), { method: 'put', url: '/notes/1' })).toEqual({});
    expect(
      oldInput(page('notes/Index', '/notes', { _old: { action: 'PUT /notes/1', input: ['x'] } }), {
        method: 'put',
        url: '/notes/1',
      }),
    ).toEqual({});
  });

  it('tells forms of one submit apart by their name: the input refills only the form of the name it was sent back from', () => {
    const replies = (form: unknown) =>
      page('posts/Show', '/posts/1', { _old: { action: 'POST /comments', form, input: { body: 'Reply to three' } } });
    const to = (formName?: string) => ({ method: 'post', url: '/comments', formName });

    expect(oldInput(replies('reply-3'), to('reply-3'))).toEqual({ body: 'Reply to three' });
    expect(oldInput(replies('reply-3'), to('reply-4')), 'another row').toEqual({});
    expect(oldInput(replies('reply-3'), to()), 'a form without a name').toEqual({});
    expect(oldInput(replies(null), to('reply-3')), 'input of a form without a name').toEqual({});
    expect(oldInput(replies(null), to()), 'neither named').toEqual({ body: 'Reply to three' });
    expect(oldInput(replies(3), to('3')), 'a name is text, as a form sends it').toEqual({});
  });

  it('validates a plain form live: an input left shows the server’s message in the DOM, the password never leaves', async () => {
    const sent: { fields: string | null; body: string }[] = [];

    window.fetch = (async (_input: string, init: RequestInit = {}) => {
      const headers = init.headers as Record<string, string>;

      sent.push({ fields: headers[VALIDATE_HEADER] ?? null, body: String(init.body) });
      const email = (JSON.parse(String(init.body)) as { email?: string }).email;

      return email === 'ada@example.com'
        ? new Response(JSON.stringify({ errors: { email: ['Taken.'] } }), {
            status: 422,
            headers: { 'content-type': 'application/json', [VALIDATED_HEADER]: 'email' },
          })
        : new Response(null, { status: 204, headers: { [VALIDATED_HEADER]: 'email' } });
    }) as typeof fetch;
    serverRenderedDocument(page('auth/Register', '/register', {}));
    const { navigator, stop } = await createTextApp();

    // The adapter's form: plain inputs, an element per error — the core decides when to ask and what lands.
    document.body.insertAdjacentHTML(
      'beforeend',
      '<form><input name="email"><input name="password" type="password"><small id="email-error"></small></form>',
    );
    const form = document.querySelector('form')!;
    const data = () => Object.fromEntries(new FormData(form)) as Record<string, unknown>;
    // Its code loads on the form's first use: the first input fetches the feature's chunk.
    const live = liveValidationOnFirstUse(navigator, '/register', {
      method: 'post',
      data,
      onResult: (outcome) => {
        document.getElementById('email-error')!.textContent = outcome.kind === 'invalid' ? (outcome.errors.email?.[0] ?? '') : '';
      },
    });

    form.addEventListener('input', (event) => live.changed((event.target as HTMLInputElement).name));
    form.addEventListener('focusout', (event) => live.blurred((event.target as HTMLInputElement).name));
    const fill = (name: string, value: string) => {
      const input = form.querySelector<HTMLInputElement>(`[name="${name}"]`)!;

      input.value = value;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
    };

    fill('password', 'hunter2-secret');
    fill('email', 'ada@example.com');
    await vi.waitFor(() => expect(document.getElementById('email-error')!.textContent).toBe('Taken.'));
    fill('email', 'grace@example.com');
    await vi.waitFor(() => expect(document.getElementById('email-error')!.textContent).toBe(''));
    expect(sent.map((request) => request.fields)).toEqual(['email', 'email']);
    expect(sent.some((request) => request.body.includes('hunter2'))).toBe(false);
    stop();
  });

  it('submits a plain form: invalid before conflict, a new baseline only on saved, past its own guard only', async () => {
    const sent: { body: unknown; headers: Record<string, string> }[] = [];
    let props: Record<string, unknown> = {};

    window.fetch = (async (_input: string, init: RequestInit = {}) => {
      sent.push({ body: JSON.parse(String(init.body)), headers: init.headers as Record<string, string> });

      return respond(page('users/Show', '/users/1/edit', props));
    }) as typeof fetch;
    window.history.replaceState(null, '', '/users/1/edit');
    serverRenderedDocument(page('users/Show', '/users/1/edit', {}));
    const root = await rootElement('app');
    const asked: string[] = [];
    const navigator = new Navigator({
      features: [historyFallback],
      initialPage: readInitialPage(),
      render: async (next) => void (root.textContent = next.component),
      confirm: (request) => (asked.push(request.message), false),
    });
    const stop = navigator.start();

    document.body.insertAdjacentHTML('beforeend', '<form><input name="title" value="Draft"><small></small></form>');
    const form = document.querySelector('form')!;
    const input = form.querySelector('input')!;
    const message = form.querySelector('small')!;
    let baseline = formEntries(form);
    const dirty = () => !sameEntries(baseline, formEntries(form));
    const own = { message: 'Own unsaved changes.', active: dirty };
    let otherDirty = false;
    const other = { message: 'Other unsaved changes.', active: () => otherDirty };
    const lifts = [navigator.use(guard).add(own), navigator.use(guard).add(other)];

    // The adapter's form: it shows the errors and takes a new baseline only on `saved`.
    const submit = async (options: { headers?: Record<string, string>; ignoreGuards?: true | (typeof other)[] } = {}) => {
      const entries = formEntries(form);
      const answer = await submitForm(
        (url, visit) => navigator.visit(url, visit),
        '/users/1',
        { method: 'put', data: formObject(entries), ...options },
        own,
      );

      if (answer) message.textContent = answer.errors.title ?? '';
      if (answer?.kind === 'saved') baseline = entries;

      return answer;
    };
    const conflict = { message: 'Edited by Ada.', current: { title: 'Theirs' } };

    input.value = 'Mine';
    props = { errors: { title: ['Taken.'] }, _conflict: conflict };
    expect(await submit({ headers: { 'x-app': 'yes' } })).toMatchObject({ kind: 'invalid' });
    expect(message.textContent).toBe('Taken.');
    expect(dirty()).toBe(true);
    expect(asked).toEqual([]); // its own guard held and was not asked

    props = { _conflict: conflict };
    expect(await submit()).toEqual({ kind: 'conflict', errors: {}, conflict });
    expect(message.textContent).toBe('');
    expect(dirty()).toBe(true);

    // Another guard is asked: Stay — nothing sent, nothing known.
    otherDirty = true;
    expect(await submit()).toBeUndefined();
    expect(asked).toEqual(['Other unsaved changes.']);
    expect(sent).toHaveLength(2);

    // The caller's list stays, with the form's own guard beside it; `true` asks nobody.
    props = { _conflict: { message: 5 } };
    expect(await submit({ ignoreGuards: [other] })).toEqual({ kind: 'saved', errors: {} });
    expect(dirty()).toBe(false);
    input.value = 'Again';
    expect(await submit({ ignoreGuards: true })).toEqual({ kind: 'saved', errors: {} });
    expect(asked).toEqual(['Other unsaved changes.']);
    expect(sent.map((request) => request.body)).toEqual([
      { title: 'Mine' },
      { title: 'Mine' },
      { title: 'Mine' },
      { title: 'Again' },
    ]);

    const ids = sent.map((request) => request.headers[SUBMIT_HEADER]);

    expect(ids.every((id) => /^[\w-]{36}$/.test(id ?? ''))).toBe(true);
    expect(new Set(ids).size).toBe(4);
    expect(sent[0]!.headers['x-app']).toBe('yes');
    lifts.forEach((lift) => lift());
    stop();
  });

  it('submits a plain form the server refused: nothing known, dirty still — a conflict and an app’s own 402 page as ever', async () => {
    let answer = { status: 200, marked: false, props: {} as Record<string, unknown> };

    window.fetch = (async () => {
      const response = respond(page('users/Show', '/users/1/edit', answer.props), answer.status);

      if (answer.marked) response.headers.set(ERROR_HEADER, '1');

      return response;
    }) as typeof fetch;
    window.history.replaceState(null, '', '/users/1/edit');
    serverRenderedDocument(page('users/Show', '/users/1/edit', {}));
    const root = await rootElement('app');
    const navigator = new Navigator({
      features: [historyFallback],
      initialPage: readInitialPage(),
      render: async (next) => void (root.textContent = next.component),
    });
    const stop = navigator.start();
    let dirty = true;
    const own = { message: 'Own unsaved changes.', active: () => dirty };
    const submit = async () => {
      const result = await submitForm((url, visit) => navigator.visit(url, visit), '/users/1', { method: 'put', data: {} }, own);

      if (result?.kind === 'saved') dirty = false;

      return result;
    };

    answer = { status: 403, marked: true, props: {} };
    expect(await submit()).toBeUndefined();
    expect(dirty).toBe(true);
    answer = { status: 409, marked: false, props: { _conflict: { message: 'Stale.' } } };
    expect(await submit()).toMatchObject({ kind: 'conflict' });
    expect(dirty).toBe(true);
    answer = { status: 402, marked: false, props: {} };
    expect(await submit()).toEqual({ kind: 'saved', errors: {} });
    expect(dirty).toBe(false);
    stop();
  });

  it('submits a plain form a middleware turned away: nothing known, and the next save is saved', async () => {
    let turnAway = true;
    const beneath = () => respond(page('users/Show', '/users/1/edit', {}));

    window.fetch = (async (_input: string, init: RequestInit = {}) =>
      turnAway && init.method !== 'GET'
        ? new Response(null, {
            status: 204,
            headers: { [TURNED_AWAY_HEADER]: '1', [ACTION_REDIRECT_HEADER]: '/users/1/edit' },
          })
        : beneath()) as typeof fetch;
    window.history.replaceState(null, '', '/users/1/edit');
    serverRenderedDocument(page('users/Show', '/users/1/edit', {}));
    const root = await rootElement('app');
    const navigator = new Navigator({
      features: [historyFallback],
      initialPage: readInitialPage(),
      render: async (next) => void (root.textContent = next.component),
    });
    const stop = navigator.start();
    const called: string[] = [];
    const own = { message: 'Own unsaved changes.', active: () => false };
    const submit = () =>
      submitForm(
        (url, visit) => navigator.visit(url, visit),
        '/users/1',
        { method: 'put', data: {}, onSuccess: () => called.push('success'), onError: () => called.push('error') },
        own,
      );

    expect(await submit()).toBeUndefined();
    expect(called).toEqual([]);
    // A page with an `errors` prop of its own that holds no message: still nothing known.
    window.fetch = (async (_input: string, init: RequestInit = {}) =>
      init.method === 'GET'
        ? respond(page('users/Show', '/users/1/edit', { errors: [{ id: 1 }] }))
        : new Response(null, {
            status: 204,
            headers: { [TURNED_AWAY_HEADER]: '1', [ACTION_REDIRECT_HEADER]: '/users/1/edit' },
          })) as typeof fetch;
    expect(await submit()).toBeUndefined();
    expect(called).toEqual([]);
    window.fetch = (async () => beneath()) as typeof fetch;
    turnAway = false;
    expect(await submit()).toEqual({ kind: 'saved', errors: {} });
    expect(called).toEqual(['success']);
    window.fetch = (async () => respond(page('users/Show', '/users/1/edit', { errors: { a: ['No.'] } }))) as typeof fetch;
    expect(await submit()).toMatchObject({ kind: 'invalid' });
    expect(called).toEqual(['success', 'error']);
    stop();
  });

  it("loads a page's messages in its locale, falling back where the server says (fallbackLocale)", async () => {
    const calls: unknown[][] = [];
    const messages: PageMessages<string> = { fallback: 'en', load: async (...args) => (calls.push(args), 'catalog') };

    expect(await loadPageMessages(page('users/Show', '/users/1', {}, { locale: 'fr', fallbackLocale: 'de' }), messages)).toBe(
      'catalog',
    );
    await loadPageMessages(page('users/Show', '/users/1', {}), messages); // a server without i18n: the loader's own fallback
    expect(calls).toEqual([['fr', { fallback: 'de' }], ['en']]);
    expect(await loadPageMessages(page('users/Show', '/users/1', {}), undefined)).toBeUndefined();
  });
});

describe('two tabs of one browser, each a plain-DOM adapter (tab sync)', () => {
  it('signing out in tab A: tab B lets go of what it shows and loads again — the server shows it the login page', async () => {
    // One browser: its channels, its cookie (the server's session), and two tabs — each a FakeWindow with a plain-DOM root.
    const channels = new FakeChannels();
    const session = { user: 'Ada' as string | undefined, epoch: 'signed-in' };
    const answer = (pathname: string): PageObject =>
      session.user === undefined || pathname === '/login'
        ? page('auth/Login', '/login', {}, { epoch: session.epoch })
        : page('users/Show', pathname, { user: session.user, email: 'ada@example.com' }, { epoch: session.epoch });
    const tab = (url: string) => {
      const win = new FakeWindow(`https://app.test${url}`, channels);

      win.handler = (to, init) => {
        const { pathname } = new URL(to);

        if (pathname === SESSION_PATH) return Response.json({ epoch: session.epoch });
        if (pathname === '/logout' && init.method === 'POST') {
          session.user = undefined;
          session.epoch = 'guest';

          return new Response(null, { status: 409, headers: { [LOCATION_HEADER]: '/login' } });
        }

        return respond(answer(pathname));
      };

      const root = document.createElement('div');

      document.body.append(root);
      // The adapter: a page as its component name and props, in text.
      const render = async (shown: PageObject) => void (root.textContent = `${shown.component} ${JSON.stringify(shown.props)}`);
      const load = (path: string) => {
        const initial = answer(path);

        void render(initial);
        const navigator = new Navigator({ initialPage: initial, render, window: win, features: [tabSync] });

        navigator.start();

        return navigator;
      };

      return { win, root, navigator: load(url), load };
    };
    const settled = async () => {
      for (let i = 0; i < 6; i++) await new Promise((done) => setTimeout(done, 0));
    };

    document.body.innerHTML = '';

    const a = tab('/dashboard');
    const b = tab('/dashboard');

    await b.navigator.visit('/users/1');
    expect(b.root.textContent).toContain('ada@example.com');
    await settled();

    // A signs out: its 409 loads /login fully — a new document, which posts the new epoch when it starts.
    await a.navigator.visit('/logout', { method: 'post' });
    expect(a.win.loads).toEqual(['assign https://app.test/login']);
    a.load('/login');
    await settled();

    // B heard it, asked the server and is leaving its document for a full load; nothing of Ada stays in its memory.
    expect(b.win.loads).toEqual(['reload']);
    expect(b.navigator.cachedPages).toBe(0);
    // The reload: the server's page for this browser now.
    const reloaded = b.load('/users/1');

    expect(b.root.textContent).toBe('auth/Login {}');
    expect(reloaded.page.epoch).toBe('guest');
    // What the tabs said to each other: epochs, nothing else.
    expect(channels.posted.map((message) => message.data)).toEqual([
      { v: 1, epoch: 'signed-in' },
      { v: 1, epoch: 'signed-in' },
      { v: 1, epoch: 'guest' },
      { v: 1, epoch: 'guest' },
    ]);
  });
});
