// @vitest-environment happy-dom
// @vitest-environment-options { "url": "https://app.test/people" }
/**
 * Query state in the client core, driven by a plain-DOM adapter: the adapter renders `state.value()` and calls
 * `set()` — debouncing, partial reloads, history and Back/Forward are the core's.
 */
// happy-dom has no Navigation API: the History fallback writes the history — as an adapter attaches it there.
import { historyFallback } from './features/history-fallback.ts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PAGE_HEADER, PARTIAL_COMPONENT_HEADER, PARTIAL_DATA_HEADER, type PageObject, PROTOCOL_VERSION } from '../protocol.ts';
import { assertQueryPage, linkQuery, Navigator, pageQueryOf, queryState, queryUrl } from './adapter.ts';
import { withoutDefaults } from './query.ts';

const DEFAULTS = { q: '', sort: 'name' };
const PEOPLE = ['Ada Lovelace', 'Alan Turing', 'Grace Hopper', 'Hedy Lamarr'];
const requests: { url: string; headers: Record<string, string> }[] = [];
let slow: Promise<void> | undefined;
/** The server keeps a `sort` the URL names in `query` even when it is the default, as for a registered field. */
let keepsSort = false;

/** `/people?q=&sort=` as the server answers it: the query parsed (trimmed, an unknown sort falls back), `people` merged. */
async function server(input: string, init: RequestInit = {}): Promise<Response> {
  const url = new URL(input, 'https://app.test');
  const headers = { ...(init.headers as Record<string, string>) };

  requests.push({ url: url.pathname + url.search, headers });
  await slow;
  const q = (url.searchParams.get('q') ?? '').trim();
  const sort = ['name', '-name'].includes(url.searchParams.get('sort') ?? '') ? url.searchParams.get('sort')! : 'name';
  const people = PEOPLE.filter((name) => name.toLowerCase().includes(q.toLowerCase()));

  if (sort === '-name') people.reverse();
  const query = withoutDefaults({ q, sort }, DEFAULTS) as Record<string, unknown>;

  if (keepsSort && url.searchParams.has('sort')) query.sort = sort;
  const partial = headers[PARTIAL_COMPONENT_HEADER] === 'people/List' ? headers[PARTIAL_DATA_HEADER]?.split(',') : undefined;
  const props = partial ? { people } : { people, title: 'People' };
  const body: PageObject = {
    component: 'people/List',
    url: url.pathname + url.search,
    props,
    query,
    queryDefaults: DEFAULTS,
    mergeProps: ['people'],
  };

  return new Response(JSON.stringify(body), { headers: { [PAGE_HEADER]: PROTOCOL_VERSION, 'content-type': 'application/json' } });
}

function start(url = '/people', query: Record<string, unknown> = {}) {
  window.history.replaceState(null, '', url);
  const initialPage: PageObject = {
    component: 'people/List',
    url,
    props: { people: PEOPLE, title: 'People' },
    query,
    queryDefaults: DEFAULTS,
    mergeProps: ['people'],
  };
  let rendered = initialPage;
  const navigator = new Navigator({ features: [historyFallback], initialPage, render: async (page) => void (rendered = page) });
  const stop = navigator.start();

  return { navigator, page: () => rendered, stop };
}

afterEach(() => {
  requests.length = 0;
  slow = undefined;
  keepsSort = false;
});

describe('query state in the client core (no UI framework)', () => {
  it('builds URLs without the defaults, and reads the parsed query of a page (it never parses one)', () => {
    expect(queryUrl({ url: '/people?q=old', queryDefaults: DEFAULTS }, { q: 'ada', sort: 'name', cursor: undefined })).toBe(
      '/people?q=ada',
    );
    expect(queryUrl({ url: '/people', queryDefaults: DEFAULTS }, { q: '', sort: '-name', tags: ['a', 'b'] })).toBe(
      '/people?sort=-name&tags=a&tags=b',
    );
    expect(pageQueryOf({ query: { sort: '-name' }, queryDefaults: DEFAULTS })).toEqual({ q: '', sort: '-name' });
    expect(linkQuery({ url: '/people?q=a', queryDefaults: DEFAULTS }, '/people', { q: 'a', sort: 'name' })).toEqual({ q: 'a' });
    expect(linkQuery({ url: '/people', queryDefaults: DEFAULTS }, '/users/1', { sort: 'name' })).toEqual({ sort: 'name' }); // another page: as given
  });

  it('keeps a default that the page’s query holds, and only that one', () => {
    const page = { url: '/people', queryDefaults: DEFAULTS, query: { sort: 'name' } };

    expect(queryUrl(page, { q: '', sort: 'name' })).toBe('/people?sort=name');
    expect(queryUrl(page, { q: 'a', sort: '-name' })).toBe('/people?q=a&sort=-name');
    expect(linkQuery(page, '/people', { q: '', sort: 'name' })).toEqual({ sort: 'name' });
    // A page whose query does not hold the default drops it, as before.
    expect(queryUrl({ ...page, query: { sort: '-name' } }, { sort: 'name' })).toBe('/people');
    expect(queryUrl({ ...page, query: {} }, { sort: 'name' })).toBe('/people');
  });

  it('drops the draft of an explicit default sort when Back leads to the page without it', async () => {
    keepsSort = true;
    window.fetch = server as typeof fetch;
    const { navigator, stop } = start();
    const state = navigator.use(queryState).create<{ q: string; sort: string | string[] }>({ only: ['people'] });

    // A list of one is not equal to the default, so it reaches the URL.
    state.set({ sort: ['name'] });
    await vi.waitFor(() => expect(window.location.search).toBe('?sort=name'));
    window.history.back();
    await vi.waitFor(() => expect(navigator.page.url).toBe('/people'));
    await vi.waitFor(() => expect(state.draft).toBeUndefined());
    stop();
    state.dispose();
  });

  it('takes a field whose named default the page holds back to the default: the URL no longer names it', async () => {
    keepsSort = true;
    window.fetch = server as typeof fetch;
    const { navigator, stop } = start('/people?sort=name', { sort: 'name' });
    const state = navigator.use(queryState).create<{ q: string; sort: string | string[] | undefined }>({ only: ['people'] });

    state.set({ sort: undefined });
    expect(state.value().sort).toBe('name');
    await vi.waitFor(() => expect(requests.at(-1)?.url).toBe('/people'));
    await vi.waitFor(() => expect(navigator.page.url).toBe('/people'));
    // The reset holds for a change that follows while nothing else names the field.
    state.set({ q: 'a' });
    await vi.waitFor(() => expect(navigator.page.url).toBe('/people?q=a'));
    state.set({ sort: ['name'] });
    await vi.waitFor(() => expect(navigator.page.url).toBe('/people?q=a&sort=name'));
    stop();
    state.dispose();
  });

  it('keeps the reset of a field for a change that follows before the page arrived', async () => {
    keepsSort = true;
    window.fetch = server as typeof fetch;
    const { navigator, stop } = start('/people?sort=name', { sort: 'name' });
    const state = navigator.use(queryState).create<{ q: string; sort: string | string[] | undefined }>({ only: ['people'] });
    let release!: () => void;

    slow = new Promise((resolve) => (release = resolve));
    state.set({ sort: undefined });
    state.set({ q: 'a' });
    release();
    await vi.waitFor(() => expect(navigator.page.url).toBe('/people?q=a'));
    stop();
    state.dispose();
  });

  it('keeps the reset of a field that a change repeats with the value it shows', async () => {
    keepsSort = true;
    window.fetch = server as typeof fetch;
    const { navigator, stop } = start('/people?sort=name', { sort: 'name' });
    const state = navigator.use(queryState).create<{ q: string; sort: string | string[] | undefined }>({ only: ['people'] });
    let release!: () => void;

    slow = new Promise((resolve) => (release = resolve));
    state.set({ sort: undefined });
    state.set((current) => ({ ...current, q: 'a' }));
    release();
    await vi.waitFor(() => expect(navigator.page.url).toBe('/people?q=a'));
    stop();
    state.dispose();
  });

  it('forgets the reset of a field when the page moved on', async () => {
    keepsSort = true;
    window.fetch = server as typeof fetch;
    const { navigator, stop } = start('/people?sort=name', { sort: 'name' });
    const state = navigator.use(queryState).create<{ q: string; sort: string | string[] | undefined }>({ only: ['people'] });

    state.set({ sort: undefined });
    await vi.waitFor(() => expect(navigator.page.url).toBe('/people'));
    window.history.back();
    await vi.waitFor(() => expect(navigator.page.url).toBe('/people?sort=name'));
    await vi.waitFor(() => expect(state.draft).toBeUndefined());
    state.set({ q: 'a' });
    await vi.waitFor(() => expect(navigator.page.url).toBe('/people?q=a&sort=name'));
    stop();
    state.dispose();
  });

  it('takes a page-like object whose query is unknown, as a URL builder did before', () => {
    const page: { url: string; queryDefaults: Record<string, unknown>; query: unknown } = {
      url: '/people',
      queryDefaults: DEFAULTS,
      query: 'sort=name',
    };

    expect(queryUrl(page, { sort: 'name' })).toBe('/people');
    expect(linkQuery(page, '/people', { sort: 'name' })).toEqual({});
  });

  it('belongs to its route’s page — elsewhere it says so', () => {
    expect(() => assertQueryPage('people', '/people', { url: '/users/1', queryDefaults: {} })).toThrow(
      'Query state of [people] (/people) is used on /users/1, a page of another route — it belongs to the page of its route.',
    );
    expect(() => assertQueryPage('show', '/users/:user', { url: '/users/1' })).toThrow(
      'Route [show] has no query schema to keep state in',
    );
    expect(() => assertQueryPage('show', '/users/:user{[0-9]+}', { url: '/users/12', queryDefaults: {} })).not.toThrow();
    // A localized route's page without a prefix belongs to its route once the page names the locale that has none.
    expect(() =>
      assertQueryPage(
        'home',
        { path: '/:locale/people', localized: true },
        { url: '/people', queryDefaults: {}, urlLocales: { unprefixed: 'de', supported: ['en', 'de'] } },
      ),
    ).not.toThrow();
    expect(() =>
      assertQueryPage('home', { path: '/:locale/people', localized: true }, { url: '/people', queryDefaults: {} }),
    ).toThrow('[marmeon:C3]');
    expect(() =>
      assertQueryPage('home', '/:locale/people', {
        url: '/people',
        queryDefaults: {},
        urlLocales: { unprefixed: 'de', supported: ['en', 'de'] },
      }),
    ).toThrow('[marmeon:C3]');
  });

  it('typing: the state changes at once, the URL once per pause — one partial reload, replacing the history entry, the list replaced', async () => {
    window.fetch = server as typeof fetch;
    const { navigator, page, stop } = start();
    const state = navigator
      .use(queryState)
      .create<{ q: string; sort: string }>({ only: ['people'], debounceMs: 20, history: 'replace' });
    const length = window.history.length;

    for (const q of ['a', 'al', 'ala']) state.set({ q });
    expect(state.value()).toEqual({ q: 'ala', sort: 'name' }); // what is typed shows before any request
    expect(requests).toHaveLength(0);
    await vi.waitFor(() => expect(window.location.search).toBe('?q=ala'));
    expect(requests).toEqual([{ url: '/people?q=ala', headers: expect.objectContaining({ [PARTIAL_DATA_HEADER]: 'people' }) }]);
    expect(window.history.length).toBe(length); // replaced, not pushed
    // `people` is a merge() prop: a new query replaces the list instead of appending to it.
    expect(page().props.people).toEqual(['Alan Turing']);
    expect(page().query).toEqual({ q: 'ala' });
    stop();
    state.dispose();
  });

  it('keeps what is typed while a request is on its way — and what the server normalized away (a trailing space)', async () => {
    window.fetch = server as typeof fetch;
    const { navigator, stop } = start();
    const state = navigator
      .use(queryState)
      .create<{ q: string; sort: string }>({ only: ['people'], debounceMs: 10, history: 'replace' });
    let release!: () => void;

    slow = new Promise((done) => (release = done));
    state.set({ q: 'ada ' });
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    state.set({ q: 'ada l' }); // typed on while the first answer is out
    release();
    await vi.waitFor(() => expect(window.location.search).toBe('?q=ada+l'));
    expect(state.value().q).toBe('ada l');
    slow = undefined;
    state.set({ q: 'ada ' });
    await vi.waitFor(() => expect(navigator.page.query).toEqual({ q: 'ada' }));
    expect(state.value().q).toBe('ada '); // the server trimmed — the field keeps the space being typed
    stop();
    state.dispose();
  });

  it('a function of the current state, `undefined` for the default — and Back/Forward bring the state of their entry', async () => {
    window.fetch = server as typeof fetch;
    const { navigator, stop } = start();
    const state = navigator.use(queryState).create<{ q: string; sort: string }>({ only: ['people'] });

    state.set((current) => ({ sort: current.sort === 'name' ? '-name' : 'name' }));
    await vi.waitFor(() => expect(window.location.search).toBe('?sort=-name'));
    state.set({ q: 'a' });
    await vi.waitFor(() => expect(window.location.search).toBe('?q=a&sort=-name'));
    state.set({ sort: undefined });
    await vi.waitFor(() => expect(window.location.search).toBe('?q=a'));

    const asked = requests.length;

    window.history.back();
    await vi.waitFor(() => expect(state.value()).toEqual({ q: 'a', sort: '-name' }));
    window.history.back();
    await vi.waitFor(() => expect(state.value()).toEqual({ q: '', sort: '-name' }));
    window.history.forward();
    await vi.waitFor(() => expect(state.value()).toEqual({ q: 'a', sort: '-name' }));
    expect(requests.length).toBe(asked); // from memory
    stop();
    state.dispose();
  });

  it('"load more" with preserveUrl keeps the query of the page on screen, not the one it asked with', async () => {
    window.fetch = server as typeof fetch;
    const { navigator, stop } = start('/people?q=a');

    await navigator.visit('/people?q=a&sort=-name', { only: ['people'], preserveUrl: true });
    expect(navigator.page.url).toBe('/people?q=a');
    expect(navigator.page.query).toEqual({});
    stop();
  });

  it('drops a change still waiting when it is disposed (the page was left)', async () => {
    window.fetch = server as typeof fetch;
    const { navigator, stop } = start();
    const state = navigator.use(queryState).create({ debounceMs: 10 });

    state.set({ q: 'x' });
    state.dispose();
    await new Promise((done) => setTimeout(done, 30));
    expect(requests).toHaveLength(0);
    stop();
  });
});
