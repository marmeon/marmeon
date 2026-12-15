import {
  compileRouteTable,
  requestPath,
  type RouteTable,
  type TableEntry,
  type TableMatch,
  type TableMethod,
} from '@marmeon/router/internal';
import { Hono, type Context, type Next } from 'hono';
import { RegExpRouter } from 'hono/router/reg-exp-router';
import { TrieRouter } from 'hono/router/trie-router';
import { describe, expect, it } from 'vitest';
import { honoPath } from './test-helpers/hono-reference.ts';

const { ROUTE_PATTERNS } = (await import(new URL('../../router/src/__fixtures__/route-patterns.ts', import.meta.url).href)) as {
  ROUTE_PATTERNS: readonly {
    pattern: string;
    matches: readonly { path: string; params: Record<string, string> }[];
    misses: readonly string[];
  }[];
};

interface Route {
  readonly methods: readonly TableMethod[];
  readonly pattern: string;
}

interface Hit {
  readonly id: number;
  readonly params: Record<string, string>;
}

const get = (pattern: string): Route => ({ methods: ['GET'], pattern });

/** Routes in registration order; a route's id is its index. */
const ROUTE_SETS: Record<string, readonly Route[]> = {
  ...Object.fromEntries(ROUTE_PATTERNS.map(({ pattern }) => [`pattern ${pattern}`, [get(pattern)]])),
  'a set that forces the trie router': [get('/b/:id{new|edit}'), get('/b/:id{[0-9]+}'), get('/b/:id{new|edit}/x')],
  'a set the regexp router keeps': [get('/users/:id'), get('/users/:id{[0-9]+}'), get('/files/:path{.+}')],
  'the kernel': [
    get('/up'),
    get('/up/ready'),
    get('/_marmeon/live'),
    get('/_marmeon/session'),
    { methods: ['ALL'], pattern: '*' },
    get('/users/:id'),
    get('/users/:id{[0-9]+}'),
    get('/notes/drafts'),
    get('/notes/:note'),
    get('/:page{.+}'),
    get('/docs/:page*'),
    get('/files/:path{.+}'),
    get('/a/:x?'),
    { methods: ['HEAD'], pattern: '/head-only' },
    { methods: ['POST'], pattern: '/users/:id' },
    { methods: ['ALL'], pattern: '/any/:thing' },
    get('/:locale{en|de|de-AT}/about'),
    get('/:locale{en|de|de-AT}/:path*'),
    get('/sitemap.xml'),
    get('/robots.txt'),
    get('/about'),
    get('/assets'),
    get('/assets/:rest*'),
    get('/help/:path*'),
    get('/:path*'),
  ],
  'a guard in front': [{ methods: ['ALL'], pattern: '*' }, get('/users/:id'), get('/:path*')],
  'constraints with braces': [
    get('/archive/:year{[0-9]{4}}'),
    get('/c/:x{[a-z]{2}/.+}'),
    get('/b/:id{new|edit}'),
    get('/b/:id{[0-9]+}'),
  ],
  'a brace in the fixed text': [get('/a{/:role{guest|admin}')],
  'an at sign and a digit in a constraint': [get('/x/:v{a@1}'), get('/z/:v')],
  'a hash and a digit in a constraint': [get('/y/:v{a#1}'), get('/z/:v')],
  'a modifier group alone': [get('/:x{(?i:abc)}')],
  'a lookahead group alone': [get('/:y{(?=a)[a-z]+}')],
  'a modifier group beside other routes': [get('/:x{(?i:abc)}'), get('/users/:id')],
  'a trailing star': [get('/files/*')],
  'a root star': [get('/*')],
  'an escaped brace': [get('/shop/:sku{[a-z]+\\{1}/as/:role{guest|admin}')],
};

const PATHS = [
  '/',
  '',
  '/users/7',
  '/users/7/',
  '//users/7',
  '/users//7',
  '/USERS/7',
  '/users/7?x=1',
  '/users/7?a=%2F',
  '/users/7#f',
  '/users/7;x',
  '/users/a%2Fb',
  '/users/a%2fb',
  '/users/%25',
  '/users/%2525',
  '/users/%25E2',
  '/users/%',
  '/users/%zz',
  '/users/%2',
  '/users/a%20b',
  '/users/a+b',
  '/users/%3F',
  '/users/%23',
  '/users/%5C',
  '/users/a%00b',
  '/a/./b',
  '/a/../b',
  '/a/%2E%2E/b',
  '/a/%2e/b',
  '/sitemap%2Exml',
  '/%2E%2E',
  '/a\\b',
  '/a%5Cb',
  '/caf%C3%A9',
  '/café',
  '/%E2%82%AC',
  '/%FF',
  '/%E2%82',
  '/%C0%AF',
  '/_marmeon/live',
  '/%5Fmarmeon/live',
  '/%5fmarmeon/live',
  '/_MARMEON/live',
  '/_marmeon//live',
  '/_marmeon',
  '/_marmeonx',
  '/de/about',
  '/DE/about',
  '/de-AT/about',
  '/de-at/about',
  '/fr/about',
  '/about',
  '/de',
  '/de/',
  '/de/a/b',
  '/assets',
  '/assets/',
  '/assets/x.js',
  '/Assets/x.js',
  '/assetsx',
  '/assets/%2e%2e/x',
  '/docs',
  '/docs/',
  '/docs/a/b',
  '/docs/a%2Fb',
  '/docs//a',
  '/help',
  '/help/x',
  '/up',
  '/up/ready',
  '/head-only',
  '/any/x',
  '/notes/drafts',
  '/notes/7',
  '/files/a/b',
  '/a',
  '/a/',
  '/a/b',
  '/archive/2026',
  '/archive/26',
  '/archive/2026}',
  '/archive/2026/07',
  '/b/new',
  '/b/edit',
  '/b/7',
  '/b/new/x',
  '/b/newx',
  '/c/ab/cd',
  '/c/ab',
  '/a%7B/guest',
  '/a%7B/admin',
  '/a{/guest',
  '/a@%5C0',
  '/x/a@1',
  '/x/a',
  '/y/a#1',
  '/y/a%231',
  '/z/q',
  '/ABC',
  '/abc',
  '/ab',
  '/b',
  '/shop/ab%7B1/as/admin',
  '/shop/ab{1/as/admin',
  '/shop/admin',
  '/x',
  '/x/',
  '/x/a/b',
  '/xa',
  '/X/a',
  '/files',
  '/files/*',
  '/files/%2A',
  '/docs/a%0Ab',
  '/a%0Ab',
  '/docs/a%E2%80%A8b',
  '/de/a%E2%80%A9b',
  '/x/a%0Db',
  '/raw/}}',
  '/raw/a',
  '/blog/hello/2',
  '/files/v1.0/a/b',
  '/files/v1x0/a/b',
];

const METHODS = ['GET', 'HEAD', 'POST', 'OPTIONS', 'PATCH'];

/** What Hono's router answers for the routes: the handlers it ran, in order, with the values it read; or that it threw. */
async function honoHits(routes: readonly Route[], url: string, method: string): Promise<Hit[] | 'throws'> {
  const app = new Hono();
  const hits: Hit[] = [];

  routes.forEach((route, id) => {
    const handler = async (c: Context, next: Next) => {
      hits.push({ id, params: sorted(c.req.param()) });
      await next();
    };
    const path = route.pattern === '*' ? '*' : honoPath(route.pattern);

    if (route.methods.includes('ALL')) app.all(path, handler);
    else app.on([...route.methods], path, handler);
  });

  try {
    await app.fetch(new Request(url, { method }));
  } catch {
    return 'throws';
  }

  return hits;
}

function sorted(params: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(params).sort(([a], [b]) => (a < b ? -1 : 1)));
}

/** The table's answer: HEAD is dispatched as GET before the table is asked, as Hono does. */
function tableHits(table: RouteTable<number>, url: string, method: string): Hit[] {
  return [...table.match(method === 'HEAD' ? 'GET' : method, requestPath(url))].map((found: TableMatch<number>) => ({
    id: found.value,
    params: sorted(found.params),
  }));
}

/**
 * Where the table reads a route differently from Hono on purpose: a path, what Hono answers, what the table answers, and why.
 * `paths: 'all'` means Hono throws for every request to the set. Any other difference fails the test.
 */
interface Deviation {
  readonly set: string;
  readonly paths: readonly string[] | 'all';
  readonly hono: Hit[] | 'throws';
  readonly own: readonly Hit[] | undefined;
  readonly reason: string;
}

const DEVIATIONS: readonly Deviation[] = [
  {
    set: 'a brace in the fixed text',
    paths: ['/a%7B/guest', '/a{/guest'],
    hono: [],
    own: [{ id: 0, params: { role: 'guest' } }],
    reason: 'Hono ends the fixed text at the brace and reads the rest as a constraint; the table reads the text as written.',
  },
  {
    set: 'a brace in the fixed text',
    paths: ['/a%7B/admin'],
    hono: [],
    own: [{ id: 0, params: { role: 'admin' } }],
    reason: 'Hono ends the fixed text at the brace and reads the rest as a constraint; the table reads the text as written.',
  },
  {
    set: 'a brace in the fixed text',
    paths: ['/a@%5C0'],
    hono: [{ id: 0, params: {} }],
    own: [],
    reason: 'Hono answers a path that is not the route (and reads no value for the parameter); the table does not match it.',
  },
  {
    set: 'constraints with braces',
    paths: ['/c/ab/cd'],
    hono: [],
    own: [{ id: 1, params: { x: 'ab/cd' } }],
    reason:
      'Hono falls back to its trie for this set, which ends a constraint at the first brace before a slash; the table reads nested braces.',
  },
  {
    set: 'an at sign and a digit in a constraint',
    paths: ['/x/a@1'],
    hono: [],
    own: [{ id: 0, params: { v: 'a@1' } }],
    reason:
      'Hono mistakes the text for one of its own markers in the combined expression and misses; the table reads it as text.',
  },
  {
    set: 'an at sign and a digit in a constraint',
    paths: ['/x/a'],
    hono: 'throws',
    own: [],
    reason: 'Hono throws on a request whose path the marker text confuses; the table answers.',
  },
  {
    set: 'an at sign and a digit in a constraint',
    paths: ['/z/q'],
    hono: 'throws',
    own: [{ id: 1, params: { v: 'q' } }],
    reason: 'The neighbouring route of the set fails in Hono for the same reason; the table answers it.',
  },
  {
    set: 'a hash and a digit in a constraint',
    paths: ['/y/a#1'],
    hono: 'throws',
    own: [],
    reason: 'Hono throws on a request whose path the marker text confuses; the table answers.',
  },
  {
    set: 'an escaped brace',
    paths: ['/shop/ab%7B1/as/admin', '/shop/ab{1/as/admin'],
    hono: [],
    own: [{ id: 0, params: { role: 'admin', sku: 'ab{1' } }],
    reason: 'Hono reads the escaped brace as the end of a repeat count; the table reads an escape as the character.',
  },
  {
    set: 'a modifier group alone',
    paths: 'all',
    hono: 'throws',
    own: undefined,
    reason:
      'Hono cannot compile a constraint that holds only a modifier group, and throws on every request; the table compiles each route at start.',
  },
];

const deviationOf = (set: string, path: string): Deviation | undefined =>
  DEVIATIONS.find((deviation) => deviation.set === set && deviation.paths !== 'all' && deviation.paths.includes(path));

describe('route table against Hono', () => {
  it.each(Object.entries(ROUTE_SETS))('answers %s as Hono does, but for the listed deviations', async (name, routes) => {
    const entries: TableEntry<number>[] = routes.map((route, id) => ({ ...route, value: id }));
    const table = compileRouteTable(entries);
    const everything = DEVIATIONS.find((deviation) => deviation.set === name && deviation.paths === 'all');
    const seen = new Set<Deviation>();
    let compared = 0;

    for (const raw of PATHS) {
      const url = new Request(`http://localhost${raw}`).url;

      for (const method of METHODS) {
        const expected = await honoHits(routes, url, method);
        const own = tableHits(table, url, method);

        compared++;
        if (everything !== undefined) {
          expect(expected, `${method} ${raw}`).toBe('throws');
          continue;
        }

        const deviation = method === 'GET' || method === 'HEAD' ? deviationOf(name, raw) : undefined;

        if (deviation === undefined) {
          expect(own, `${method} ${raw}`).toEqual(expected);
        } else {
          seen.add(deviation);
          expect({ hono: expected, own }, `${method} ${raw}`).toEqual({ hono: deviation.hono, own: deviation.own });
        }
      }
    }

    expect(compared).toBe(PATHS.length * METHODS.length);
    // A deviation nothing triggers is stale.
    for (const deviation of DEVIATIONS) {
      if (deviation.set === name && deviation.paths !== 'all') expect(seen.has(deviation), deviation.reason).toBe(true);
    }
  });

  it('compiles a constraint that is only a modifier group or a lookahead and matches it', () => {
    const modifier = compileRouteTable([{ methods: ['GET'], pattern: '/:x{(?i:abc)}', value: 0 }]);
    const lookahead = compileRouteTable([{ methods: ['GET'], pattern: '/:y{(?=a)[a-z]+}', value: 0 }]);

    expect([...modifier.match('GET', '/ABC')].map((found) => found.params)).toEqual([{ x: 'ABC' }]);
    expect([...modifier.match('GET', '/abd')]).toEqual([]);
    expect([...lookahead.match('GET', '/ab')].map((found) => found.params)).toEqual([{ y: 'ab' }]);
    expect([...lookahead.match('GET', '/b')]).toEqual([]);
  });
});

describe('a constraint with alternatives', () => {
  const probe = (path: string, kind: 'reg-exp' | 'trie') => {
    const app = new Hono({ router: kind === 'trie' ? new TrieRouter() : new RegExpRouter() });

    app.get(honoPath(path), (c) => c.text(JSON.stringify(c.req.param())));

    return async (url: string) => {
      const response = await app.request(url);

      return response.status === 200 ? await response.text() : response.status;
    };
  };

  it.each(['reg-exp', 'trie'] as const)('is matched as a whole by the %s router', async (kind) => {
    const get = probe('/b/:id{new|edit}', kind);

    expect(await get('/b/new')).toBe('{"id":"new"}');
    expect(await get('/b/edit')).toBe('{"id":"edit"}');
    for (const url of ['/b/newevil', '/b/xedit', '/b/new/x', '/b/evilnew', '/b/']) expect(await get(url)).toBe(404);
  });

  it('is matched as a whole when a literal follows it', async () => {
    const get = probe('/b/:id{new|edit}/x', 'trie');

    expect(await get('/b/edit/x')).toBe('{"id":"edit"}');
    expect(await get('/b/newevil/x')).toBe(404);
  });

  it('is matched as a whole when optional', async () => {
    const get = probe('/b/:id{new|edit}?', 'trie');

    expect(await get('/b/new')).toBe('{"id":"new"}');
    expect(await get('/b/newevil')).toBe(404);
  });

  it('leaves the other constraints of the repository working on the trie router', async () => {
    const digits = probe('/n/:note{[0-9]+}', 'trie');

    expect(await digits('/n/42')).toBe('{"note":"42"}');
    expect(await digits('/n/4x')).toBe(404);
    const markdown = probe('/:path{.*\\.md}', 'trie');

    expect(await markdown('/a.md')).toBe('{"path":"a.md"}');
    expect(await markdown('/a.mdx')).toBe(404);
    const rest = probe('/:page{.+}', 'trie');

    expect(await rest('/a/b')).toBe('{"page":"a/b"}');
  });
});

describe('the patterns every place reads', () => {
  it.each(['reg-exp', 'trie'] as const)('are matched by the %s router as the fixture says', async (kind) => {
    for (const { pattern, matches, misses } of ROUTE_PATTERNS) {
      const app = new Hono({ router: kind === 'trie' ? new TrieRouter() : new RegExpRouter() });

      app.get(honoPath(pattern), (c) => c.text(JSON.stringify(c.req.param())));
      for (const { path, params } of matches) {
        const response = await app.request(path);

        expect([pattern, path, response.status, response.status === 200 ? JSON.parse(await response.text()) : null]).toEqual([
          pattern,
          path,
          200,
          params,
        ]);
      }

      for (const path of misses) expect([pattern, path, (await app.request(path)).status]).toEqual([pattern, path, 404]);
    }
  });
});
