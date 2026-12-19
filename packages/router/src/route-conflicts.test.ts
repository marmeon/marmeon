import { Redactor } from '@marmeon/core';
import { describe, expect, it } from 'vitest';
import { everyone } from './access.ts';
import { FRAMEWORK_ROUTES } from './internal.ts';
import { defineRoutes, describeRouteConflict, Router, routeShape, type RouteDefinitions } from './router.ts';

const open = (register: (Route: Parameters<RouteDefinitions['register']>[0]) => void): RouteDefinitions =>
  defineRoutes((Route) => register(Route.authorize(everyone)));
const load = (...files: RouteDefinitions[]) => new Router().load(...files);
const inMode = (...files: RouteDefinitions[]) => {
  const router = load(...files);

  router.bindUrlLocales({ supported: ['de', 'en'], unprefixed: 'de', preferred: async () => 'de' });

  return router;
};
const shown = (router: Router) =>
  router.routeConflicts().map(({ first, second, methods }) => `${methods.join('|')} ${first.path} < ${second.path}`);

describe('routeShape', () => {
  it('drops the names of parameters and keeps constraints, optional marks and text', () => {
    expect(routeShape('/notes/:id')).toBe(routeShape('/notes/:note'));
    expect(routeShape('/notes/:id{[0-9]+}')).not.toBe(routeShape('/notes/:id'));
    expect(routeShape('/notes/:id{[0-9]+}')).toBe(routeShape('/notes/:n{[0-9]+}'));
    expect(routeShape('/a/:x?')).not.toBe(routeShape('/a/:x'));
    expect(routeShape('/a/:x')).not.toBe(routeShape('/b/:x'));
    expect(routeShape('/a/:x*')).toBe(routeShape('/a/:rest*'));
    expect(routeShape('/a/:x*')).not.toBe(routeShape('/a/:x'));
  });
});

describe('Router.routeConflicts()', () => {
  it('finds the same method and path in two files, the earlier one first', () => {
    const router = load(
      open((Route) => void Route.get('/notes', () => 'a')),
      open((Route) => void Route.get('/notes', () => 'b')),
    );
    const [conflict] = router.routeConflicts();

    expect(router.routeConflicts()).toHaveLength(1);
    expect(conflict!.first).toBe(router.routes[0]);
    expect(conflict!.second).toBe(router.routes[1]);
    expect(conflict!.methods).toEqual(['GET']);
  });

  it('finds two routes whose parameters have other names', () => {
    expect(
      shown(
        load(
          open((Route) => {
            Route.get('/notes/:id', () => 'a');
            Route.get('/notes/:note', () => 'b');
          }),
        ),
      ),
    ).toEqual(['GET /notes/:id < /notes/:note']);
  });

  it('finds none when the constraints, the methods or the paths differ', () => {
    const router = load(
      open((Route) => {
        Route.get('/notes/:id{[0-9]+}', () => 'a');
        Route.get('/notes/:id', () => 'b');
        Route.post('/notes/:id', () => 'c');
        Route.get('/notes', () => 'd');
        Route.get('/notes/:id/edit', () => 'e');
      }),
    );

    expect(router.routeConflicts()).toEqual([]);
  });

  it('names the methods any() shares with a get()', () => {
    const router = load(
      open((Route) => {
        Route.get('/ping', () => 'a');
        Route.any('/ping', () => 'b');
      }),
    );

    expect(shown(router)).toEqual(['GET /ping < /ping']);
  });

  it('counts a route that answers GET as answering HEAD', () => {
    const router = load(
      open((Route) => {
        Route.get('/ping', () => 'a');
        Route.match(['HEAD'], '/ping', () => 'b');
      }),
    );

    expect(shown(router)).toEqual(['HEAD /ping < /ping']);
    expect(describeRouteConflict(router.routeConflicts()[0]!)).toContain('never answers:');
  });

  it('reports that a route of HEAD alone takes HEAD from a later GET route', () => {
    const router = load(
      open((Route) => {
        Route.match(['HEAD'], '/x', () => 'a');
        Route.get('/x', () => 'b');
      }),
    );
    const message = describeRouteConflict(router.routeConflicts()[0]!);

    expect(shown(router)).toEqual(['HEAD /x < /x']);
    expect(message).toContain('never answers for HEAD');
    expect(message).toContain('or the methods');
  });

  it('lets any() take the HEAD of a later route of HEAD alone', () => {
    const router = load(
      open((Route) => {
        Route.any('/x', () => 'a');
        Route.match(['HEAD'], '/x', () => 'b');
      }),
    );

    expect(shown(router)).toEqual(['HEAD /x < /x']);
    expect(describeRouteConflict(router.routeConflicts()[0]!)).toContain('never answers:');
  });

  it('reports only HEAD where a route of HEAD alone is followed by a route of GET and HEAD', () => {
    const router = load(
      open((Route) => {
        Route.match(['HEAD'], '/x', () => 'a');
        Route.match(['GET', 'HEAD'], '/x', () => 'b');
      }),
    );
    const message = describeRouteConflict(router.routeConflicts()[0]!);

    expect(shown(router)).toEqual(['HEAD /x < /x']);
    expect(message).toContain('never answers for HEAD');
    expect(message).toContain('or the methods');
  });

  it('reports a third route once, against the first, when the second already shares its method', () => {
    const router = load(
      open((Route) => {
        Route.get('/x', () => 'a');
        Route.any('/x', () => 'b');
        Route.get('/x', () => 'c');
      }),
    );
    const [, third] = router.routeConflicts();

    expect(router.routeConflicts()).toHaveLength(2);
    expect(third).toMatchObject({ first: router.routes[0], second: router.routes[2], methods: ['GET'] });
  });

  it('finds none between a localized route and a free parameter that only looks like its locale', () => {
    expect(
      load(
        open((Route) => {
          Route.localized().get('/', () => 'a');
          Route.localized().get('/:slug', () => 'b');
        }),
      ).routeConflicts(),
    ).toEqual([]);
    expect(
      load(
        open((Route) => {
          Route.localized().get('/', () => 'a');
          Route.get('/:page', () => 'b');
        }),
      ).routeConflicts(),
    ).toEqual([]);
    expect(
      load(
        open((Route) => {
          Route.localized().get('/about', () => 'a');
          Route.get('/:lang/about', () => 'b');
        }),
      ).routeConflicts(),
    ).toEqual([]);
  });

  it('finds none when a rest route comes after a route with a parameter: it also answers the longer paths', () => {
    expect(
      load(
        open((Route) => {
          Route.get('/notes/:id', () => 'a');
          Route.get('/notes/:path*', () => 'b');
        }),
      ).routeConflicts(),
    ).toEqual([]);
  });

  it.each(['/notes/:id', '/notes', '/notes/a/b'])('finds %s behind an earlier rest route with the same prefix', (later) => {
    const router = load(
      open((Route) => {
        Route.get('/notes/:path*', () => 'a');
        Route.get(later, () => 'b');
      }),
    );

    expect(router.routeConflicts()).toMatchObject([{ kind: 'rest', methods: ['GET'] }]);
    expect(describeRouteConflict(router.routeConflicts()[0]!)).toContain('takes the rest of that path');
  });

  it('finds none for a route outside the prefix of an earlier rest route', () => {
    expect(
      load(
        open((Route) => {
          Route.get('/a/:path*', () => 'a');
          Route.get('/b/x', () => 'b');
          Route.get('/ab', () => 'c');
        }),
      ).routeConflicts(),
    ).toEqual([]);
  });

  it('names the methods that never reach a later route, and not the ones it still answers', () => {
    const router = load(
      open((Route) => {
        Route.get('/x', () => 'a');
        Route.match(['GET', 'POST'], '/x', () => 'b');
      }),
    );
    const message = describeRouteConflict(router.routeConflicts()[0]!);

    expect(message).toContain('GET|POST /x');
    expect(message).toContain('never answers for GET:');
    expect(message).toContain('or the methods of one of them');
  });

  it('names the earliest route that takes the methods, not a later one that is dead itself', () => {
    const router = load(
      open((Route) => {
        Route.get('/a/:p*', () => 'a');
        Route.get('/a/x', () => 'b');
        Route.get('/a/x', () => 'c');
      }),
    );

    expect(router.routeConflicts().map((conflict) => [conflict.first, conflict.second])).toEqual([
      [router.routes[0], router.routes[1]],
      [router.routes[0], router.routes[2]],
    ]);
  });

  it('reports a route behind two rest routes once, against the first', () => {
    const router = load(
      open((Route) => {
        Route.get('/a/:p*', () => 'a');
        Route.get('/a/b/:q*', () => 'b');
        Route.get('/a/b/c', () => 'c');
      }),
    );

    expect(router.routeConflicts().map((conflict) => [conflict.first, conflict.second])).toEqual([
      [router.routes[0], router.routes[1]],
      [router.routes[0], router.routes[2]],
    ]);
  });

  it('calls a route dead when its methods, with HEAD answered by GET, are all taken', () => {
    const router = load(
      open((Route) => {
        Route.get('/x', () => 'a');
        Route.match(['GET', 'HEAD'], '/x', () => 'b');
      }),
    );
    const message = describeRouteConflict(router.routeConflicts()[0]!);

    expect(message).toContain('never answers:');
    expect(message).not.toContain('or the methods');
  });

  it('reports a route against each earlier one for the methods it shares with them', () => {
    const router = load(
      open((Route) => {
        Route.get('/x', () => 'a');
        Route.post('/x', () => 'b');
        Route.match(['GET', 'POST', 'PUT'], '/x', () => 'c');
      }),
    );

    expect(router.routeConflicts().map((conflict) => conflict.methods)).toEqual([['GET'], ['POST']]);
  });

  it('finds an app route on the address without a locale of a localized route, which comes later', () => {
    const router = load(
      open((Route) => {
        Route.localized().get('/about', () => 'a');
        Route.get('/about', () => 'b');
      }),
    );
    const [conflict] = router.routeConflicts();

    expect(router.routeConflicts()).toHaveLength(1);
    expect(conflict!.first.path).toBe('/about');
    expect(conflict!.second.generatedFrom?.path).toBe('/:locale/about');
    expect(describeRouteConflict(conflict!)).toContain('the address without a locale of /:locale/about');
  });

  it('reports two localized routes once, not again for their addresses without a locale', () => {
    const router = load(
      open((Route) => {
        Route.localized().get('/about', () => 'a');
        Route.localized().get('/about', () => 'b');
      }),
    );

    expect(shown(router)).toEqual(['GET /:locale/about < /:locale/about']);
  });

  it('finds a route of a package that loads after the modules', () => {
    const router = load(open((Route) => void Route.get('/health', () => 'app')));

    router.load(open((Route) => void Route.get('/health', () => 'package')));
    expect(shown(router)).toEqual(['GET /health < /health']);
  });

  it('leaves the framework’s own routes out', () => {
    const router = new Router();

    router.load(
      { framework: FRAMEWORK_ROUTES },
      defineRoutes((Route) => {
        Route.authorize(everyone).get('/_marmeon/x', () => 'a');
        Route.authorize(everyone).get('/_marmeon/x', () => 'b');
      }),
    );
    expect(router.routeConflicts()).toEqual([]);
  });

  it('names both routes with the place each was registered, and masks a segment that looks like a secret through the caller’s redactor', () => {
    const router = load(
      open((Route) => {
        Route.get('/hooks/zz-1/:token', () => 'a');
        Route.get('/hooks/zz-1/:other', () => 'b');
      }),
    );
    const masked = new Redactor({ patterns: [/zz-\d+/] });
    const message = describeRouteConflict(router.routeConflicts()[0]!, (route) => masked.path(route.path, route.path));

    expect(message).toMatch(
      /^GET \/hooks\/\[redacted\]\/:other \(.*route-conflicts\.test\.ts:\d+\) never answers: GET \/hooks\/\[redacted\]\/\[redacted\] \(.*route-conflicts\.test\.ts:\d+\) has the same path and is registered first/,
    );
    expect(message).toContain('docs/routing.md#route-order');
  });
});

describe('route conflicts with an optional last parameter', () => {
  const kinds = (router: Router) =>
    router
      .routeConflicts()
      .map(({ first, others, second, methods, kind }) =>
        [kind, methods.join('|'), [first, ...others].map((route) => route.path).join(' + '), second.path].join(' '),
      );

  it.each(['/a', '/a/:y'])('finds %s behind an earlier /a/:x?, which answers it with or without the parameter', (later) => {
    const router = load(
      open((Route) => {
        Route.get('/a/:x?', () => 'a');
        Route.get(later, () => 'b');
      }),
    );

    expect(kinds(router)).toEqual([`optional GET /a/:x? ${later}`]);
    expect(describeRouteConflict(router.routeConflicts()[0]!)).toMatch(
      /^GET \/a(\/:y)? \(.*\) never answers: GET \/a\/:x\? \(.*\) answers that path too \(its last parameter is optional\) and is registered first — change the path of one of them\. See docs\/routing\.md#route-order\.$/,
    );
  });

  it('finds / behind an earlier /:page?, which answers it without the parameter', () => {
    expect(
      kinds(
        load(
          open((Route) => {
            Route.get('/:page?', () => 'a');
            Route.get('/', () => 'b');
          }),
        ),
      ),
    ).toEqual(['optional GET /:page? /']);
  });

  it('finds none for a later /a/:x? when only one of its forms is taken: it still answers the other', () => {
    expect(
      load(
        open((Route) => {
          Route.get('/a', () => 'a');
          Route.get('/a/:x?', () => 'b');
        }),
      ).routeConflicts(),
    ).toEqual([]);
    expect(
      load(
        open((Route) => {
          Route.get('/a/:y', () => 'a');
          Route.get('/a/:x?', () => 'b');
        }),
      ).routeConflicts(),
    ).toEqual([]);
  });

  it('finds a later /a/:x? whose two forms two earlier routes take, and names both', () => {
    const router = load(
      open((Route) => {
        Route.get('/a', () => 'a');
        Route.get('/a/:y', () => 'b');
        Route.get('/a/:x?', () => 'c');
      }),
    );
    const message = describeRouteConflict(router.routeConflicts()[0]!);

    expect(kinds(router)).toEqual(['forms GET /a + /a/:y /a/:x?']);
    expect(router.routeConflicts()[0]).toMatchObject({ first: router.routes[0], others: [router.routes[1]] });
    expect(message).toMatch(
      /^GET \/a\/:x\? \(.*\) never answers: GET \/a \(.*\) and GET \/a\/:y \(.*\) take its path with and without the optional parameter and are registered first — change the path of one of them\./,
    );
  });

  it('finds none when the two forms are taken for different methods', () => {
    expect(
      load(
        open((Route) => {
          Route.get('/a', () => 'a');
          Route.post('/a/:y', () => 'b');
          Route.match(['GET', 'POST'], '/a/:x?', () => 'c');
        }),
      ).routeConflicts(),
    ).toEqual([]);
  });

  it('names only the methods whose every form is taken', () => {
    const router = load(
      open((Route) => {
        Route.any('/a', () => 'a');
        Route.get('/a/:y', () => 'b');
        Route.match(['GET', 'POST'], '/a/:x?', () => 'c');
      }),
    );

    expect(kinds(router)).toEqual(['forms GET /a + /a/:y /a/:x?']);
    expect(describeRouteConflict(router.routeConflicts()[0]!)).toContain('never answers for GET:');
  });

  it('calls two routes that end in the same optional parameter the same path', () => {
    expect(
      kinds(
        load(
          open((Route) => {
            Route.get('/a/:x?', () => 'a');
            Route.get('/a/:y?', () => 'b');
          }),
        ),
      ),
    ).toEqual(['same-path GET /a/:x? /a/:y?']);
  });

  it('keeps the kind rest for a later /a/:x? behind an earlier rest route with the prefix /a', () => {
    expect(
      kinds(
        load(
          open((Route) => {
            Route.get('/a/:p*', () => 'a');
            Route.get('/a/:x?', () => 'b');
          }),
        ),
      ),
    ).toEqual(['rest GET /a/:p* /a/:x?']);
  });

  it('masks every route a forms message names through the caller’s redactor', () => {
    const router = load(
      open((Route) => {
        Route.get('/hooks/zz-1', () => 'a');
        Route.get('/hooks/zz-1/:b', () => 'b');
        Route.get('/hooks/zz-1/:c?', () => 'c');
      }),
    );
    const masked = new Redactor({ patterns: [/zz-\d+/] });
    const message = describeRouteConflict(router.routeConflicts()[0]!, (route) => masked.path(route.path, route.path));

    expect(message).not.toContain('zz-1');
    expect(message).toMatch(
      /^GET \/hooks\/\[redacted\]\/:c\? \(.*\) never answers: GET \/hooks\/\[redacted\] \(.*\) and GET \/hooks\/\[redacted\]\/:b \(.*\) take its path with and without the optional parameter and are registered first/,
    );
  });

  it('keeps constraints apart: /a/:x? does not take /a/:id{[0-9]+} by shape', () => {
    expect(
      load(
        open((Route) => {
          Route.get('/a/:x?', () => 'a');
          Route.get('/a/:id{[0-9]+}', () => 'b');
        }),
      ).routeConflicts(),
    ).toEqual([]);
  });

  it('finds a localized route with an optional parameter behind a localized one of the same forms', () => {
    expect(
      kinds(
        load(
          open((Route) => {
            Route.localized().get('/docs', () => 'a');
            Route.localized().get('/docs/:page', () => 'b');
            Route.localized().get('/docs/:page?', () => 'c');
          }),
        ),
      ),
    ).toEqual(['forms GET /:locale/docs + /:locale/docs/:page /:locale/docs/:page?']);
  });
});

describe('route conflicts of a localized route behind a route without a locale', () => {
  it('finds a localized route behind an earlier /:lang/about, which takes every locale', () => {
    const router = load(
      open((Route) => {
        Route.get('/:lang/about', () => 'a');
        Route.localized().get('/about', () => 'b');
      }),
    );

    expect(shown(router)).toEqual(['GET /:lang/about < /:locale/about']);
    expect(router.routeConflicts()[0]!.kind).toBe('same-path');
  });

  it('finds the localized root behind an earlier /:page', () => {
    expect(
      shown(
        load(
          open((Route) => {
            Route.get('/:page', () => 'a');
            Route.localized().get('/', () => 'b');
          }),
        ),
      ),
    ).toEqual(['GET /:page < /:locale']);
  });

  it('finds a localized route behind an earlier rest route that starts with a parameter', () => {
    const router = load(
      open((Route) => {
        Route.get('/:section/:p*', () => 'a');
        Route.localized().get('/about', () => 'b');
      }),
    );

    expect(shown(router)).toEqual(['GET /:section/:p* < /:locale/about']);
    expect(router.routeConflicts()[0]!.kind).toBe('rest');
  });

  it('finds a localized route with an optional parameter once earlier plain routes take both its forms in every locale', () => {
    const router = load(
      open((Route) => {
        Route.get('/:lang/docs', () => 'a');
        Route.get('/:lang/docs/:p', () => 'b');
        Route.localized().get('/docs/:page?', () => 'c');
      }),
    );

    expect(router.routeConflicts()).toMatchObject([
      { kind: 'forms', first: router.routes[0], others: [router.routes[1]], second: router.routes[2] },
    ]);
  });

  it('finds none for a localized route with an optional parameter when an earlier plain route takes one form only', () => {
    expect(
      load(
        open((Route) => {
          Route.get('/:lang/docs/:p', () => 'a');
          Route.localized().get('/docs/:page?', () => 'b');
        }),
      ).routeConflicts(),
    ).toEqual([]);
  });

  it('finds the localized root and its address behind an earlier /:lang?, which answers both', () => {
    const router = load(
      open((Route) => {
        Route.get('/:lang?', () => 'a');
        Route.localized().get('/', () => 'b');
      }),
    );

    expect(router.routeConflicts().map(({ first, second, kind }) => [kind, first.path, second.path])).toEqual([
      ['optional', '/:lang?', '/:locale'],
      ['optional', '/:lang?', '/'],
    ]);
  });

  it('finds none behind a first segment with a constraint: the route may still answer the other locales', () => {
    expect(
      load(
        open((Route) => {
          Route.get('/:lang{fr}/about', () => 'a');
          Route.localized().get('/about', () => 'b');
        }),
      ).routeConflicts(),
    ).toEqual([]);
  });

  it('does not read an address without a locale as a free first parameter: it hands a path with a locale on', () => {
    const router = inMode(
      open((Route) => {
        Route.localized().get('/:section/about', () => 'a');
        Route.localized().get('/about', () => 'b');
      }),
    );

    expect(router.registrationOrder.map((route) => route.path)).toEqual([
      '/:locale/:section/about',
      '/:section/about',
      '/:locale/about',
      '/about',
    ]);
    expect(router.routeConflicts()).toEqual([]);
  });
});

describe('route conflicts in the mode', () => {
  const shown = (router: Router) => router.routeConflicts().map(({ first, second }) => `${first.path} < ${second.path}`);

  it('finds an app route on the address of the unprefixed locale, in either order of the files', () => {
    const localized = open((Route) => void Route.localized().get('/about', () => 'a'));
    const plain = open((Route) => void Route.get('/about', () => 'b'));

    expect(shown(inMode(localized, plain))).toEqual(['/about < /about']);
    expect(shown(inMode(plain, localized))).toEqual(['/about < /about']);
  });

  it('needs no other rule for a localized page on two files: the routes themselves clash, once', () => {
    const page = open((Route) => void Route.localized().get('/about', () => 'a'));

    expect(shown(inMode(page, page))).toEqual(['/:locale/about < /:locale/about']);
  });

  it('finds no route behind an address that starts with a parameter: the address hands a path with a locale on', () => {
    const page = open((Route) => void Route.localized().get('/:page', () => 'p'));

    expect(
      shown(
        inMode(
          page,
          open((Route) => void Route.get('/:x', () => 'x')),
        ),
      ),
    ).toEqual([]);
    expect(
      shown(
        inMode(
          open((Route) => void Route.get('/', () => 'home')),
          page,
          open((Route) => void Route.get('/:x?', () => 'x')),
        ),
      ),
    ).toEqual([]);
  });

  it('finds a route behind a rest address only where its first segment is no locale', () => {
    const rest = open((Route) => void Route.localized().get('/:path*', () => 'p'));
    const later = open((Route) => {
      Route.get('/en/x', () => 'en');
      Route.get('/docs/x', () => 'docs');
    });

    expect(shown(inMode(rest, later))).toEqual(['/:path* < /docs/x']);
  });

  it("lists the address of the unprefixed locale right behind its route, so a parameter route registered before it comes first in the router's order", () => {
    const username = open((Route) => void Route.get('/:username', () => 'u'));
    const about = open((Route) => void Route.localized().get('/about', () => 'a'));

    expect(inMode(username, about).registrationOrder.map((route) => route.path)).toEqual([
      '/:username',
      '/:locale/about',
      '/about',
    ]);
    expect(inMode(about, username).registrationOrder.map((route) => route.path)).toEqual([
      '/:locale/about',
      '/about',
      '/:username',
    ]);
  });
});
