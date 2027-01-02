import { describe, expect, it } from 'vitest';
import { defineRoutes, everyone, Router, type RouteDefinitions } from './index.ts';
import { FRAMEWORK_ROUTES, type UrlLocales } from './internal.ts';

const open = (register: (Route: Parameters<RouteDefinitions['register']>[0]) => void): RouteDefinitions =>
  defineRoutes((Route) => register(Route.authorize(everyone)));
const web = (...files: RouteDefinitions[]) => new Router().load({ group: 'web' }, ...files);
const locales = (supported: readonly string[]): UrlLocales => ({
  supported,
  unprefixed: undefined,
  preferred: async () => supported[0]!,
});
const routeAt = (router: Router, path: string) => {
  const claim = router.claimedBy(path);

  return claim?.by === 'route' ? claim.route.path : claim;
};

const about = open((Route) => void Route.localized().get('/about', () => 'about'));

describe('Router.claimedBy()', () => {
  it('names a route with a rest parameter for a path that holds a line separator', () => {
    const router = web(open((Route) => void Route.get('/docs/:page*', () => 'docs')));

    expect(router.claimedBy(`/docs/a${String.fromCharCode(0x2028)}b`)).toMatchObject({ by: 'route' });
  });

  it('reads a trailing /* as the rest of the path', () => {
    const router = web(open((Route) => void Route.get('/files/*', () => 'files')));

    for (const path of ['/files', '/files/a/b']) expect(routeAt(router, path)).toBe('/files/*');
    expect(router.claimedBy('/filesx')).toBeUndefined();
    expect(router.claimedBy('/other')).toBeUndefined();
  });

  it('names the route that answers a GET path, and nothing for a free one', () => {
    const router = web(open((Route) => void Route.get('/about', () => 'a')));

    expect(routeAt(router, '/about')).toBe('/about');
    expect(router.claimedBy('/free')).toBeUndefined();
    expect(router.claimedBy('/')).toBeUndefined();
  });

  it('counts the root route', () => {
    expect(web(open((Route) => void Route.get('/', () => 'home'))).claimedBy('/')).toMatchObject({ by: 'route' });
  });

  it('answers for a route with a parameter, by its constraint', () => {
    const router = web(open((Route) => void Route.get('/users/:id{[0-9]+}', () => 'u')));

    expect(router.claimedBy('/users/7')).toMatchObject({ by: 'route' });
    expect(router.claimedBy('/users/seven')).toBeUndefined();
    expect(router.claimedBy('/users')).toBeUndefined();
    expect(router.claimedBy('/users/7/x')).toBeUndefined();
  });

  it('answers for a rest route: its prefix and everything below', () => {
    const router = web(open((Route) => void Route.get('/files/:rest*', () => 'f')));

    expect(router.claimedBy('/files')).toMatchObject({ by: 'route' });
    expect(router.claimedBy('/files/a/b/c')).toMatchObject({ by: 'route' });
    expect(router.claimedBy('/other')).toBeUndefined();
  });

  it('matches the path as the server does: a segment with a reserved character stays one segment', () => {
    const router = web(open((Route) => void Route.get('/a/:x', () => 'a')));

    expect(router.claimedBy('/a/b?c')).toMatchObject({ by: 'route' });
    expect(router.claimedBy('/a/100%')).toMatchObject({ by: 'route' });
    expect(router.claimedBy('/a/é')).toMatchObject({ by: 'route' });
  });

  it('counts only routes that answer GET: a POST route and a HEAD-only route claim nothing', () => {
    const router = web(
      open((Route) => void Route.post('/submit', () => 's')),
      open((Route) => void Route.match(['HEAD'], '/probe', () => 'p')),
    );

    expect(router.claimedBy('/submit')).toBeUndefined();
    expect(router.claimedBy('/probe')).toBeUndefined();
    expect(web(open((Route) => void Route.any('/both', () => 'b'))).claimedBy('/both')).toMatchObject({ by: 'route' });
  });

  it('reads a literal % as the server does: /100%25-off is the path of the slug 100%-off', () => {
    const router = web(open((Route) => void Route.get('/100%25-off', () => 'x')));

    expect(router.claimedBy('/100%-off')).toMatchObject({ by: 'route' });
    expect(router.claimedBy('/100-off')).toBeUndefined();
  });

  describe('a character that stands in a URL as it is or percent-encoded', () => {
    it.each([
      ['/@me', '/@me'],
      ['/c++', '/c++'],
      ['/a,b', '/a,b'],
      ['/a:b', '/a:b'],
      ['/a;b', '/a;b'],
      ['/a=b', '/a=b'],
      ['/a&b', '/a&b'],
      ['/$x', '/$x'],
      ['/100%-off', '/100%-off'],
      ['/h/:handle{@[a-z]+}', '/h/@max'],
      ['/t/:time{[0-9]+:[0-9]+}', '/t/10:30'],
    ])('claims a path of the route %s typed as %s', (pattern, path) => {
      const router = web(open((Route) => void Route.get(pattern, () => 'x')));

      expect(routeAt(router, path)).toBe(pattern);
    });

    it('names the route of the address as typed before a later one that takes the encoded spelling', () => {
      const router = web(
        open((Route) => {
          Route.get('/@me', () => 'me');
          Route.get('/:slug', () => 'slug');
        }),
      );

      expect(routeAt(router, '/@me')).toBe('/@me');
    });

    it('claims a localized route under a locale and without one, and leaves an unknown locale free', () => {
      const router = web(open((Route) => void Route.localized().get('/@me', () => 'me')));

      router.bindUrlLocales(locales(['de', 'en']));
      expect(routeAt(router, '/de/@me')).toBe('/:locale/@me');
      expect(routeAt(router, '/@me')).toBe('/:locale/@me');
      expect(router.claimedBy('/fr/@me')).toBeUndefined();
    });

    it('still claims a path that only the encoded spelling reaches', () => {
      const router = web(open((Route) => void Route.get('/n/:x{[^@]+}', () => 'n')));

      expect(routeAt(router, '/n/a@b')).toBe('/n/:x{[^@]+}');
    });

    it('finds the fallback under such a prefix before the one of the root', () => {
      const router = web(
        open((Route) => {
          Route.fallback(() => 'root');
          Route.prefix('/@team').fallback(() => 'team');
        }),
      );

      expect(router.fallbackFor('/@team/x')?.path).toBe('/@team/:path*');
    });

    it('asks the typed address of every route before another spelling of any', () => {
      const router = web(
        open((Route) => {
          Route.get('/:x{[^@]+}', () => 'x');
          Route.get('/@me', () => 'me');
        }),
      );

      expect(routeAt(router, '/@me')).toBe('/@me');
    });

    it('asks for the reserved characters as they are beside a % as %25', () => {
      const router = web(open((Route) => void Route.get('/h/:x{@[0-9]+%25}', () => 'h')));

      expect(routeAt(router, '/h/@5%')).toBe('/h/:x{@[0-9]+%25}');
    });

    it('reads a % before two hex digits as a literal one', () => {
      const router = web(open((Route) => void Route.get('/aA', () => 'a')));

      expect(router.claimedBy('/a%41')).toBeUndefined();
    });

    it('reads ? and # as characters of the path, not as the start of a query or a fragment', () => {
      const router = web(open((Route) => void Route.get('/about', () => 'a')));

      expect(router.claimedBy('/about?x')).toBeUndefined();
      expect(router.claimedBy('/about#x')).toBeUndefined();
    });

    it('claims what url() writes: fixed text as it stands and an encoded parameter value', () => {
      const router = web(open((Route) => void Route.get('/@team/:x{[^@]+}', () => 't').name('team')));

      expect(routeAt(router, '/@team/a@b')).toBe('/@team/:x{[^@]+}');
      expect(router.url('team', { x: 'a@b' })).toBe('/@team/a%40b');
      const written = router.claimedByUrl('/@team/a%40b');

      expect(written).toMatchObject({ by: 'route', route: { path: '/@team/:x{[^@]+}' } });
    });

    it.each(['@', '+', ',', ':', ';', '=', '&', '$'])('claims what url() writes under fixed text with %s', (character) => {
      const pattern = `/a${character}/:x{[^@]+}`;
      const router = web(open((Route) => void Route.get(pattern, () => 'a')));

      expect(routeAt(router, `/a${character}/p@q`)).toBe(pattern);
    });

    it('claims what url() writes under fixed text with a bare %', () => {
      const router = web(open((Route) => void Route.get('/100%-off/:x{[^@]+}', () => 'off')));

      expect(routeAt(router, '/100%-off/a@b')).toBe('/100%-off/:x{[^@]+}');
    });

    it('claims a path for a route whose fixed text has an escape in lower case', () => {
      const router = web(open((Route) => void Route.get('/a%3ab', () => 'a')));

      expect(routeAt(router, '/a:b')).toBe('/a%3ab');
    });

    it('keeps claiming a path for a route that spells the character encoded', () => {
      const router = web(open((Route) => void Route.get('/%40me', () => 'me')));

      expect(routeAt(router, '/@me')).toBe('/%40me');
    });

    it('does not ask for a URL typed by hand that mixes the spellings between two parameter values', () => {
      const router = web(open((Route) => void Route.get('/m/:a{@[a-z]+}/:b{[^@]+}', () => 'm')));

      expect(routeAt(router, '/m/@max/b')).toBe('/m/:a{@[a-z]+}/:b{[^@]+}');
      expect(router.claimedBy('/m/@max/a@b')).toBeUndefined();
    });
  });

  describe('Router.claimedByUrl()', () => {
    const router = web(
      open((Route) => {
        Route.get('/@me', () => 'me');
        Route.get('/one/:x', () => 'one');
        Route.get('/two/:x/:y', () => 'two');
        Route.fallback(() => 'root');
        Route.prefix('/@team').fallback(() => 'team');
      }),
    );
    const claimed = (path: string) => {
      const claim = router.claimedByUrl(path);

      return claim?.by === 'route' ? claim.route.path : claim;
    };

    it('names the route of the URL as written, one spelling only', () => {
      expect(claimed('/@me')).toBe('/@me');
      expect(claimed('/%6Fne/a')).toBe('/one/:x');
      expect(claimed('/%40me')).toBeUndefined();
    });

    it("judges the framework's paths by the decoded path", () => {
      expect(claimed('/%61ssets/a.js')).toEqual({ by: 'framework', reason: 'assets' });
    });

    it.each([
      ['a bare %', '/100%-off'],
      ['invalid UTF-8', '/%FF'],
      ['an encoded parent segment', '/a/%2e%2e/b'],
      ['an encoded backslash', '/a%5Cb'],
      ['a trailing slash', '/a/'],
      ['a lone surrogate', '/a\ud800'],
      ['no leading slash', 'a'],
    ])('is invalid for %s', (_, path) => {
      expect(claimed(path)).toEqual({ by: 'invalid' });
    });

    it('keeps %2F inside its segment', () => {
      expect(claimed('/one/a%2Fb')).toBe('/one/:x');
      expect(claimed('/two/a%2Fb')).toBeUndefined();
      expect(claimed('/assets%2Fa.js')).toBeUndefined();
      // The rest parameter refuses a segment with a slash, so no fallback is given the path.
      expect(router.fallbackFor('/a%2Fb')).toBeUndefined();
    });

    it('finds a fallback by the URL as written too', () => {
      expect(router.fallbackFor('/@team/x')?.path).toBe('/@team/:path*');
      expect(router.fallbackFor('/%40team/x')?.path).toBe('/:path*');
      expect(router.fallbackFor('/a/%2e%2e')).toBeUndefined();
    });
  });

  describe('the health check', () => {
    it('is the default /up and /up/ready until the server says otherwise', () => {
      const router = web();

      expect(router.claimedBy('/up')).toEqual({ by: 'framework', reason: 'health' });
      expect(router.claimedBy('/up/ready')).toEqual({ by: 'framework', reason: 'health' });
    });

    it('is where the server put it, and nowhere when it is off', () => {
      const router = web();

      router.bindHealthPaths(['/healthz', '/healthz/ready']);
      expect(router.claimedBy('/healthz')).toEqual({ by: 'framework', reason: 'health' });
      expect(router.claimedBy('/up')).toBeUndefined();
      router.bindHealthPaths([]);
      expect(router.claimedBy('/healthz')).toBeUndefined();
    });
  });

  it('counts a route a package loads in a second load()', () => {
    const router = web(open((Route) => void Route.get('/first', () => '1')));

    expect(router.claimedBy('/second')).toBeUndefined();
    router.load(
      { group: 'web' },
      open((Route) => void Route.get('/second', () => '2')),
    );
    expect(router.claimedBy('/second')).toMatchObject({ by: 'route' });
  });

  it('never counts a fallback: it takes what nothing else takes', () => {
    const router = web(
      open((Route) => void Route.prefix('/help').fallback(() => 'f')),
      open((Route) => void Route.fallback(() => 'root')),
    );

    expect(router.claimedBy('/help/anything')).toBeUndefined();
    expect(router.claimedBy('/anything')).toBeUndefined();
    expect(router.claimedBy('/help')).toBeUndefined();
  });

  it('names the fallback under the longest prefix as the one that answers a path', () => {
    const router = web(
      open((Route) => void Route.fallback(() => 'root')),
      open((Route) => void Route.prefix('/help').fallback(() => 'help')),
    );

    expect(router.fallbackFor('/help/x')?.path).toBe('/help/:path*');
    expect(router.fallbackFor('/help')?.path).toBe('/help/:path*');
    expect(router.fallbackFor('/helpful')?.path).toBe('/:path*');
    expect(router.fallbackFor('/a//b')).toBeUndefined();
    expect(web().fallbackFor('/x')).toBeUndefined();
  });

  it('names a localized fallback only for a locale the app has: /fr/x belongs to the address without a locale, or to a root fallback', () => {
    const localized = open((Route) => void Route.localized().fallback(() => 'localized'));
    const alone = web(localized);

    // Unbound (an app without @marmeon/i18n): any first segment may be a locale.
    expect(alone.fallbackFor('/fr/x')?.path).toBe('/:locale/:path*');
    alone.bindUrlLocales(locales(['de', 'en']));
    expect(alone.fallbackFor('/de/x')?.path).toBe('/:locale/:path*');
    expect(alone.fallbackFor('/de')?.path).toBe('/:locale/:path*');
    const variant = alone.fallbackFor('/fr/x')!;

    expect([variant.path, variant.generatedFrom?.path]).toEqual(['/:path*', '/:locale/:path*']);
    const beside = web(
      localized,
      open((Route) => void Route.prefix('/legacy').fallback(() => 'legacy')),
    );

    beside.bindUrlLocales(locales(['de', 'en']));
    expect(beside.fallbackFor('/legacy/x')?.path).toBe('/legacy/:path*');
    expect(beside.fallbackFor('/de/legacy/x')?.path).toBe('/:locale/:path*');
    expect(beside.fallbackFor('/fr/legacy/x')?.generatedFrom?.path).toBe('/:locale/:path*');
  });

  it('never counts a localized fallback, nor its address without a locale', () => {
    const router = web(
      open((Route) => void Route.localized().fallback(() => 'root')),
      open(
        (Route) =>
          void Route.localized()
            .prefix('/help')
            .fallback(() => 'help'),
      ),
    );

    for (const bound of [false, true]) {
      if (bound) router.bindUrlLocales(locales(['de', 'en']));
      for (const path of ['/', '/de', '/de/x', '/x', '/help', '/help/x', '/de/help', '/de/help/x'])
        expect(router.claimedBy(path), `${path} (bound ${bound})`).toBeUndefined();
    }
  });

  it('counts the route of the app beside a localized fallback', () => {
    const router = web(
      open((Route) => void Route.localized().fallback(() => 'root')),
      open((Route) => void Route.localized().get('/about', () => 'about')),
    );

    router.bindUrlLocales(locales(['de', 'en']));
    expect(routeAt(router, '/de/about')).toBe('/:locale/about');
    expect(routeAt(router, '/about')).toBe('/:locale/about');
    expect(router.claimedBy('/de/other')).toBeUndefined();
  });

  describe('a localized route', () => {
    it('is answered per locale once the locales are bound, and by its address without a locale', () => {
      const router = web(about);

      router.bindUrlLocales(locales(['de', 'en']));
      expect(routeAt(router, '/de/about')).toBe('/:locale/about');
      expect(routeAt(router, '/en/about')).toBe('/:locale/about');
      expect(router.claimedBy('/fr/about')).toBeUndefined();
      expect(routeAt(router, '/about')).toBe('/:locale/about');
    });

    it('takes any first segment while no locales are bound: conservative', () => {
      expect(web(about).claimedBy('/fr/about')).toMatchObject({ by: 'route' });
    });

    it('reads the bound locales live: one added after the binding counts, and an unbound router stays conservative', () => {
      let list = ['de'];
      const router = web(about);

      expect(router.claimedBy('/fr/about')).toMatchObject({ by: 'route' });
      expect(router.claimedBy('/up')).toEqual({ by: 'framework', reason: 'health' });
      router.bindUrlLocales({
        get supported() {
          return list;
        },
        unprefixed: undefined,
        preferred: async () => 'de',
      });
      expect(router.claimedBy('/fr/about')).toBeUndefined();
      list = [...list, 'fr'];
      expect(router.claimedBy('/fr/about')).toMatchObject({ by: 'route' });
      expect(router.claimedBy('/up')).toEqual({ by: 'framework', reason: 'health' });
    });

    it('skips a localized route for a locale the app lacks, and claims any locale while none are bound', () => {
      const router = web(about);

      expect(routeAt(router, '/fr/about')).toBe('/:locale/about');
      router.bindUrlLocales(locales(['de', 'en']));
      expect(router.claimedBy('/fr/about')).toBeUndefined();
      expect(routeAt(router, '/de/about')).toBe('/:locale/about');
    });

    it('does not tie a route to a prefix: a locale-free address is claimed on its own', () => {
      const router = web(
        open((Route) => void Route.get('/legal', () => 'l')),
        about,
      );

      router.bindUrlLocales(locales(['de']));
      expect(router.claimedBy('/legal')).toMatchObject({ by: 'route' });
    });
  });

  describe('the locale without a prefix', () => {
    const unprefixed = (value: string | undefined): UrlLocales => ({
      supported: ['de', 'en'],
      unprefixed: value,
      preferred: async () => 'de',
    });

    it('claims the page under its own address and under the prefix', () => {
      const router = web(about);

      router.bindUrlLocales(unprefixed('de'));
      expect(routeAt(router, '/about')).toBe('/:locale/about');
      expect(routeAt(router, '/de/about')).toBe('/:locale/about');
      expect(routeAt(router, '/en/about')).toBe('/:locale/about');
    });

    it('leaves a path that starts with a locale to that locale, and claims a slug no locale of the app has', () => {
      const router = web(open((Route) => void Route.localized().get('/:slug', () => 's')));

      router.bindUrlLocales(unprefixed('de'));
      expect(router.claimedBy('/en')).toBeUndefined();
      expect(router.claimedBy('/EN')).toBeUndefined();
      expect(router.claimedBy('/fr')).toMatchObject({ by: 'route' });
      expect(router.claimedBy('/de/fr')).toMatchObject({ by: 'route' });
    });

    it('skips the address of a route whose path begins with a locale, in any case', () => {
      const router = web(open((Route) => void Route.localized().get('/:slug/x', () => 'x')));

      router.bindUrlLocales(unprefixed('de'));
      expect(router.claimedBy('/EN/x')).toBeUndefined();
      expect(router.claimedBy('/en/x')).toBeUndefined();
      expect(router.claimedBy('/other/x')).toMatchObject({ by: 'route' });
    });

    it('answers for both views while nothing is bound: the page at both addresses', () => {
      const router = web(about);

      expect(router.claimedBy('/about')).toMatchObject({ by: 'route' });
      expect(router.claimedBy('/de/about')).toMatchObject({ by: 'route' });
    });

    it('reads the value at every call, never keeps what it saw first', () => {
      let current: string | undefined;
      const router = web(open((Route) => void Route.localized().get('/:slug', () => 's')));

      router.bindUrlLocales({
        supported: ['de', 'en'],
        get unprefixed() {
          return current;
        },
        preferred: async () => 'de',
      });
      // Asked before the mode is on: the routes are listed, which must not hold the view without the mode.
      expect(router.routes).toHaveLength(1);
      expect(router.claimedBy('/en')).toMatchObject({ by: 'route' });
      current = 'de';
      expect(router.claimedBy('/en')).toBeUndefined();
      current = undefined;
      expect(router.claimedBy('/en')).toMatchObject({ by: 'route' });
    });
  });

  describe('the framework', () => {
    it('owns /_marmeon, in any case', () => {
      const router = web();

      expect(router.claimedBy('/_marmeon/x')).toEqual({ by: 'framework', reason: 'reserved' });
      expect(router.claimedBy('/_Marmeon')).toEqual({ by: 'framework', reason: 'reserved' });
    });

    it('owns /assets and what is below it', () => {
      const router = web();

      expect(router.claimedBy('/assets')).toEqual({ by: 'framework', reason: 'assets' });
      expect(router.claimedBy('/assets/a.js')).toEqual({ by: 'framework', reason: 'assets' });
      expect(router.claimedBy('/assetsx')).toBeUndefined();
    });

    it('owns /sitemap.xml and /robots.txt only when a route is marked with .sitemap()', () => {
      const without = web(open((Route) => void Route.get('/about', () => 'a')));

      expect(without.claimedBy('/sitemap.xml')).toBeUndefined();
      expect(without.claimedBy('/robots.txt')).toBeUndefined();
      const listed = web(open((Route) => void Route.get('/about', () => 'a').sitemap()));

      expect(listed.claimedBy('/sitemap.xml')).toEqual({ by: 'framework', reason: 'sitemap' });
      expect(listed.claimedBy('/robots.txt')).toEqual({ by: 'framework', reason: 'sitemap' });
    });

    it('says reserved before it looks at any route', () => {
      const router = new Router().load(
        { group: 'web', framework: FRAMEWORK_ROUTES },
        defineRoutes((Route) => void Route.get('/_marmeon/x', () => 'x')),
      );

      expect(router.claimedBy('/_marmeon/x')).toEqual({ by: 'framework', reason: 'reserved' });
    });
  });

  describe('a path no fallback would ever get', () => {
    // The router has a route that takes everything, so a wrong `undefined` would show as `route` and a missing check as
    // anything but `invalid`: each case has to be refused before any route is asked.
    const router = web(open((Route) => void Route.get('/:any*', () => 'x')));

    it.each([
      ['no leading slash', 'a'],
      ['empty', ''],
      ['a doubled slash', '/a//b'],
      ['a leading doubled slash', '//evil.com/x'],
      ['a trailing slash', '/a/'],
      ['a dot segment', '/./a'],
      ['a parent segment', '/..'],
      ['a parent segment inside', '/a/../b'],
      ['a backslash', '/a\\b'],
      ['a control character', '/a\u0000b'],
      ['a line break', '/a\r\nb'],
      ['a lone surrogate', '/a\ud800'],
      ['an encoded dot segment read once more', '/a/%2e%2e/b'],
      ['a dot segment with a trailing space', '/a/.. /b'],
    ])('%s is invalid', (_, path) => {
      expect(router.claimedBy(path)).toEqual({ by: 'invalid' });
    });

    it('is invalid before the framework is asked: a reserved or assets path that is not canonical', () => {
      expect(router.claimedBy('/_marmeon//x')).toEqual({ by: 'invalid' });
      expect(router.claimedBy('/assets/')).toEqual({ by: 'invalid' });
    });

    it('leaves the root valid', () => {
      expect(router.claimedBy('/')).toMatchObject({ by: 'route' });
    });
  });

  it('refuses a value that is no string, as a JavaScript caller may pass', () => {
    const router = web();

    expect(router.claimedBy(1 as unknown as string)).toEqual({ by: 'invalid' });
    expect(router.claimedBy(undefined as unknown as string)).toEqual({ by: 'invalid' });
  });
});
