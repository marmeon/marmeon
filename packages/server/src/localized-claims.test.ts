import { createApplication, defineModule } from '@marmeon/core';
import { EncryptionServiceProvider, generateKey } from '@marmeon/encryption';
import { HttpServiceProvider } from '@marmeon/http';
import { Router, type PathClaim, type RouteDefinition, type RouteDefinitions } from '@marmeon/router';
import { UrlLocales } from '@marmeon/router/internal';
import { beforeAll, describe, expect, it } from 'vitest';
import { createHttpKernel } from './kernel.ts';
import { ServerServiceProvider } from './provider.ts';
import { openRoutes } from './test-helpers/open-routes.ts';

// The same paths of localized routes, asked three ways: whether the start accepts the routes, what `claimedBy()` and
// `fallbackFor()` say, and what a request gets. Every handler returns its own pattern, so a body names the route.

const LOCALES = ['de', 'en', 'de-AT'];

/** `redirect`: no locale without a prefix. `de`: German has none. `none`: nothing bound, an app without `@marmeon/i18n`. */
type Mode = 'redirect' | 'de' | 'none';

const urlLocalesOf = (mode: Mode): UrlLocales | undefined =>
  mode === 'none' ? undefined : { supported: LOCALES, unprefixed: mode === 'de' ? 'de' : undefined, preferred: async () => 'en' };

interface Row {
  /** Decoded: what `claimedBy()` is asked; `fallbackFor()` and `claimedByUrl()` take it as a URL writes it. */
  path: string;
  /** Further spellings of the same path, requested too. */
  raw?: string[];
  /** The pattern of the claiming route, `free`, `framework` or `invalid`. */
  owner: string;
  /** The pattern `fallbackFor()` leads to; only for a free path. */
  fallback?: string;
  /** The body's pattern, a redirect as `301 /about`, or a status. */
  get: string | number;
  /** Only where HEAD differs from GET. */
  head?: string | number;
  /** Required where `owner` and `get` disagree: the deliberate reason. */
  because?: string;
}

interface App {
  name: string;
  mode: Mode;
  routes: readonly RouteDefinitions[];
  rows: readonly Row[];
}

const pages = openRoutes((Route) => {
  const localized = Route.localized();

  localized.get('/', () => '/:locale');
  localized.get('/about', () => '/:locale/about');
  localized.get('/opt/:x?', () => '/:locale/opt/:x?');
  localized.get('/rest/:x*', () => '/:locale/rest/:x*');
  localized.get('/num/:n{[0-9]+}', () => '/:locale/num/:n{[0-9]+}');
  localized.post('/contact', () => '/:locale/contact');
  localized.match(['HEAD'], '/probe', () => '/:locale/probe');
});

const slug = openRoutes((Route) => {
  Route.get('/plain', () => '/plain');
  Route.localized().get('/:slug', () => '/:locale/:slug');
});

const fallbacks = openRoutes((Route) => {
  Route.localized().get('/about', () => '/:locale/about');
  Route.localized().fallback(() => '/:locale/:path*');
  Route.localized()
    .prefix('/help')
    .fallback(() => '/:locale/help/:path*');
  Route.prefix('/legacy').fallback(() => '/legacy/:path*');
});

const wildcard = openRoutes((Route) => void Route.localized().get('/:page{.+}', () => '/:locale/:page{.+}'));

const plain = openRoutes((Route) => void Route.get('/:locale/x', () => '/:locale/x'));

const reserved = openRoutes((Route) => {
  Route.localized().get('/@me', () => '/:locale/@me');
  Route.localized().get('/h/:handle{@[a-z]+}', () => '/:locale/h/:handle{@[a-z]+}');
  Route.get('/c++', () => '/c++');
  Route.prefix('/@team').fallback(() => '/@team/:path*');
});

const about = '/:locale/about';
const slugPage = '/:locale/:slug';
const root = '/:locale/:path*';
const help = '/:locale/help/:path*';
const legacy = '/legacy/:path*';

const apps: readonly App[] = [
  {
    name: 'pages',
    mode: 'redirect',
    routes: [pages],
    rows: [
      { path: '/de', owner: '/:locale', get: '/:locale' },
      { path: '/en/about', raw: ['/%65n/about', '/en/%61bout'], owner: about, get: about },
      { path: '/de-AT/about', owner: about, get: about },
      { path: '/about', owner: about, get: '302 /en/about' },
      { path: '/DE/about', owner: 'free', get: 404 },
      { path: '/fr/about', owner: 'free', get: 404 },
      { path: '/de-CH/about', owner: 'free', get: 404 },
      { path: '/de-at/about', owner: 'free', get: 404 },
      { path: '/de/opt', owner: '/:locale/opt/:x?', get: '/:locale/opt/:x?' },
      { path: '/de/opt/a', owner: '/:locale/opt/:x?', get: '/:locale/opt/:x?' },
      { path: '/de/rest', owner: '/:locale/rest/:x*', get: '/:locale/rest/:x*' },
      { path: '/de/rest/a/b', owner: '/:locale/rest/:x*', get: '/:locale/rest/:x*' },
      { path: '/de/num/7', owner: '/:locale/num/:n{[0-9]+}', get: '/:locale/num/:n{[0-9]+}' },
      { path: '/de/num/x', owner: 'free', get: 404 },
      { path: '/de/opt/a/b', owner: 'free', get: 404 },
      { path: '/en/contact', owner: 'free', get: 404 },
      { path: '/en/probe', owner: 'free', get: 404, head: 200 },
      { path: '/de/', owner: 'invalid', get: 404 },
      { path: '//de/about', owner: 'invalid', get: 404 },
    ],
  },
  {
    name: 'pages',
    mode: 'de',
    routes: [pages],
    rows: [
      { path: '/about', owner: about, get: about },
      { path: '/de/about', raw: ['/%64e/about'], owner: about, get: '301 /about' },
      { path: '/en/about', owner: about, get: about },
      { path: '/DE/about', owner: 'free', get: 404 },
      { path: '/fr/about', owner: 'free', get: 404 },
      { path: '/probe', owner: 'free', get: 404, head: 200 },
      { path: '/de/probe', owner: 'free', get: 404, head: '301 /probe' },
    ],
  },
  {
    name: 'slug',
    mode: 'redirect',
    routes: [slug],
    rows: [
      { path: '/plain', owner: '/plain', get: '/plain' },
      { path: '/ada', owner: slugPage, get: '302 /en/ada' },
      { path: '/de', owner: slugPage, get: '302 /en/de' },
      { path: '/DE', owner: slugPage, get: '302 /en/DE' },
    ],
  },
  {
    name: 'slug',
    mode: 'de',
    routes: [slug],
    rows: [
      { path: '/ada', owner: slugPage, get: slugPage },
      { path: '/fr', owner: slugPage, get: slugPage },
      { path: '/en', raw: ['/%65n'], owner: 'free', get: 404 },
      { path: '/EN', raw: ['/%45N'], owner: 'free', get: 404 },
      { path: '/de', owner: 'free', get: 404 },
      { path: '/de/EN', owner: slugPage, get: slugPage },
    ],
  },
  {
    name: 'fallbacks',
    mode: 'redirect',
    routes: [fallbacks],
    rows: [
      { path: '/en/x', owner: 'free', fallback: root, get: root },
      { path: '/en/help/x', owner: 'free', fallback: help, get: help },
      { path: '/en/helpful', owner: 'free', fallback: root, get: root },
      { path: '/legacy/x', owner: 'free', fallback: legacy, get: legacy },
      { path: '/x', owner: 'free', fallback: root, get: '302 /en/x' },
      { path: '/fr/x', owner: 'free', fallback: root, get: '302 /en/fr/x' },
      { path: '/DE/x', owner: 'free', fallback: root, get: '302 /en/DE/x' },
      { path: '/help/x', owner: 'free', fallback: help, get: '302 /en/help/x' },
    ],
  },
  {
    name: 'fallbacks',
    mode: 'de',
    routes: [fallbacks],
    rows: [
      { path: '/en/x', owner: 'free', fallback: root, get: root },
      { path: '/en/help/x', owner: 'free', fallback: help, get: help },
      { path: '/en/helpful', owner: 'free', fallback: root, get: root },
      { path: '/legacy/x', owner: 'free', fallback: legacy, get: legacy },
      { path: '/x', owner: 'free', fallback: root, get: root },
      { path: '/fr/x', owner: 'free', fallback: root, get: root },
      { path: '/help/x', owner: 'free', fallback: help, get: help },
      { path: '/DE/x', owner: 'free', get: 404 },
    ],
  },
  {
    name: 'wildcard',
    mode: 'de',
    routes: [wildcard],
    rows: [
      { path: '/a/b', owner: '/:locale/:page{.+}', get: '/:locale/:page{.+}' },
      {
        path: '/assets/x',
        owner: 'framework',
        get: '/:locale/:page{.+}',
        because: 'the server keeps /assets for its build: a slug there is never free, and without a build the route answers',
      },
      {
        path: '//en/x',
        owner: 'invalid',
        get: '/:locale/:page{.+}',
        because: 'a path with an empty segment is never free, although a wildcard takes the request',
      },
    ],
  },
  {
    name: 'without @marmeon/i18n',
    mode: 'none',
    routes: [plain],
    rows: [
      { path: '/de/x', owner: '/:locale/x', get: '/:locale/x' },
      { path: '/fr/x', owner: '/:locale/x', get: '/:locale/x' },
      { path: '/DE/x', owner: '/:locale/x', get: '/:locale/x' },
      { path: '/de', owner: 'free', get: 404 },
    ],
  },
  {
    name: 'reserved characters',
    mode: 'redirect',
    routes: [reserved],
    rows: [
      { path: '/en/@me', owner: '/:locale/@me', get: '/:locale/@me' },
      { path: '/en/h/@max', owner: '/:locale/h/:handle{@[a-z]+}', get: '/:locale/h/:handle{@[a-z]+}' },
      { path: '/c++', owner: '/c++', get: '/c++' },
      { path: '/@team/x', owner: 'free', fallback: '/@team/:path*', get: '/@team/:path*' },
      { path: '/@me', owner: '/:locale/@me', get: '302 /en/@me' },
    ],
  },
  {
    name: 'reserved characters',
    mode: 'de',
    routes: [reserved],
    rows: [
      { path: '/en/@me', owner: '/:locale/@me', get: '/:locale/@me' },
      { path: '/en/h/@max', owner: '/:locale/h/:handle{@[a-z]+}', get: '/:locale/h/:handle{@[a-z]+}' },
      { path: '/c++', owner: '/c++', get: '/c++' },
      { path: '/@team/x', owner: 'free', fallback: '/@team/:path*', get: '/@team/:path*' },
      { path: '/@me', owner: '/:locale/@me', get: '/:locale/@me' },
    ],
  },
];

async function boot(routes: readonly RouteDefinitions[], mode: Mode) {
  const application = await createApplication(
    {
      root: import.meta.dirname,
      discover: false,
      providers: [EncryptionServiceProvider, HttpServiceProvider, ServerServiceProvider],
      modules: routes.map((file, index) => defineModule({ name: `m${index}`, routes: file })),
    },
    { env: { APP_KEY: generateKey(), APP_URL: 'https://app.example', LOG_LEVEL: 'silent' } },
  );
  const urlLocales = urlLocalesOf(mode);

  if (urlLocales) application.container.instance(UrlLocales, urlLocales);

  return { router: application.container.make(Router), kernel: createHttpKernel(application) };
}

const ownerOf = (claim: PathClaim | undefined) =>
  claim === undefined ? 'free' : claim.by === 'route' ? claim.route.path : claim.by;
const pattern = (route: RouteDefinition | undefined) => route && (route.generatedFrom ?? route).path;

async function answerOf(response: Response): Promise<string | number> {
  const location = response.headers.get('location');

  if (location !== null) return `${response.status} ${location}`;

  return response.status === 200 ? response.text() : response.status;
}

const isRedirect = (answer: string | number) => typeof answer === 'string' && /^30\d /.test(answer);

/** Whether the GET answer is what the ownership columns lead a reader to expect. */
function agrees({ owner, fallback, get }: Row): boolean {
  const target = owner === 'free' ? fallback : owner;

  if (owner === 'framework' || owner === 'invalid' || target === undefined) return get === 404;

  return get === target || (isRedirect(get) && target.startsWith('/:locale'));
}

describe('the table of localized paths', () => {
  it('names a reason for every path whose request is not what its owner says', () => {
    const silent = apps.flatMap((app) =>
      app.rows.filter((row) => !agrees(row) && !row.because).map((row) => `${app.name} (${app.mode}) ${row.path}`),
    );

    expect(silent).toEqual([]);
  });
});

describe.each(apps)('$name, mode $mode', ({ routes, mode, rows }) => {
  let app: Awaited<ReturnType<typeof boot>>;

  beforeAll(async () => {
    app = await boot(routes, mode);
  });

  it.each(rows)('$path', async ({ path, raw = [], owner, fallback, get, head }) => {
    expect(ownerOf(app.router.claimedBy(path)), 'claimedBy').toBe(owner);
    expect(pattern(app.router.fallbackFor(path)), 'fallbackFor').toBe(fallback);
    // A page answers HEAD with a 200 and no body to name it; a redirect and a status are the same for both.
    const expectedHead = head ?? (typeof get === 'string' && !isRedirect(get) ? 200 : get);

    for (const spelling of [path, ...raw]) {
      expect(await answerOf(await app.kernel.request(spelling)), `GET ${spelling}`).toBe(get);
      const headResponse = await app.kernel.request(spelling, { method: 'HEAD' });
      const location = headResponse.headers.get('location');

      expect(location === null ? headResponse.status : `${headResponse.status} ${location}`, `HEAD ${spelling}`).toBe(
        expectedHead,
      );
    }

    // Asked with a URL as written, the router names what answers its GET, for the encoded path as for the spellings above.
    for (const url of [path, ...raw, path.split('/').map(encodeURIComponent).join('/')]) {
      const claim = app.router.claimedByUrl(url);
      const named = claim === undefined ? pattern(app.router.fallbackFor(url)) : ownerOf(claim);
      const answered = await answerOf(await app.kernel.request(url));
      const label = `claimedByUrl ${url}`;

      if (owner === 'framework' || owner === 'invalid') expect(named, label).toBe(owner);
      else if (answered === 404) expect(named, label).toBeUndefined();
      else if (isRedirect(answered)) expect(named, label).toBe(owner === 'free' ? fallback : owner);
      else expect(named, label).toBe(answered);
    }
  });
});

/** A router with the same routes and locales, loaded by hand: the start refused, so this says who would have had the path. */
const byHand = (routes: readonly RouteDefinitions[], mode: Mode) => {
  const router = new Router().load({ group: 'web' }, ...routes);
  const urlLocales = urlLocalesOf(mode);

  if (urlLocales) router.bindUrlLocales(urlLocales);

  return router;
};

const plainGet = (path: string) => openRoutes((Route) => void Route.get(path, () => path));
const localizedGet = (path: string) => openRoutes((Route) => void Route.localized().get(path, () => `/:locale${path}`));
const both: readonly Mode[] = ['redirect', 'de'];

const refusals = [
  { name: 'plain /about, localized /about', modes: both, path: '/about', owner: '/about' },
  {
    name: 'plain HEAD /about, localized /about',
    routes: [openRoutes((Route) => void Route.match(['HEAD'], '/about', () => 'head')), localizedGet('/about')],
    modes: both,
    path: '/about',
    owner: '/:locale/about',
  },
  {
    name: 'plain /DE/x, localized /about',
    routes: [plainGet('/DE/x'), localizedGet('/about')],
    modes: both,
    path: '/DE/x',
    owner: '/DE/x',
  },
  {
    name: 'localized /:slug, then plain /login',
    routes: [localizedGet('/:slug'), plainGet('/login')],
    modes: ['de'],
    path: '/login',
    owner: '/:locale/:slug',
  },
  {
    name: 'localized /about/:x?, then plain /about',
    routes: [localizedGet('/about/:x?'), plainGet('/about')],
    modes: ['de'],
    path: '/about',
    owner: '/:locale/about/:x?',
  },
  { name: 'localized /de/x', routes: [localizedGet('/de/x')], modes: ['de'], path: '/de/x', owner: 'free' },
  {
    name: 'localized /about without locales',
    routes: [localizedGet('/about')],
    modes: ['none'],
    path: '/fr/about',
    owner: '/:locale/about',
  },
].map((row) => ({ ...row, routes: row.routes ?? [plainGet('/about'), localizedGet('/about')] })) satisfies readonly {
  name: string;
  routes: readonly RouteDefinitions[];
  modes: readonly string[];
  path: string;
  owner: string;
}[];

const starting = [
  { name: 'plain /login, then localized /:slug', routes: [plainGet('/login'), localizedGet('/:slug')], modes: ['de'] },
  { name: 'plain /login, then localized /:slug', routes: [plainGet('/login'), localizedGet('/:slug')], modes: ['redirect'] },
  { name: 'localized /:slug, then plain /login', routes: [localizedGet('/:slug'), plainGet('/login')], modes: ['redirect'] },
].map((row) => ({ ...row, path: '/login', owner: '/login' }));

const starts = [
  ...starting,
  {
    name: 'plain GET /c, localized POST /c',
    routes: [plainGet('/c'), openRoutes((Route) => void Route.localized().post('/c', () => 'sent'))],
    modes: both,
    path: '/c',
    owner: '/c',
  },
  {
    name: 'plain /u/:id, localized /u/:name',
    routes: [openRoutes((Route) => void Route.get('/u/:id', () => '/u/:id')), localizedGet('/u/:name')],
    modes: both,
    path: '/u/7',
    owner: '/u/:id',
  },
];

const perMode = <T extends { modes: readonly string[] }>(rows: readonly T[]) =>
  rows.flatMap((row) => row.modes.map((mode) => ({ ...row, mode: mode as Mode })));

describe('the start, for routes that share a path', () => {
  it.each(perMode(refusals))('refuses $name (mode $mode)', async ({ routes, mode, path, owner }) => {
    await expect(boot(routes, mode)).rejects.toThrow('[marmeon:H9]');
    expect(ownerOf(byHand(routes, mode).claimedBy(path))).toBe(owner);
  });

  it.each(perMode(starts))('accepts $name (mode $mode)', async ({ routes, mode, path, owner }) => {
    const { router, kernel } = await boot(routes, mode);

    expect(ownerOf(router.claimedBy(path))).toBe(owner);
    expect(await answerOf(await kernel.request(path))).toBe(owner);
  });
});
