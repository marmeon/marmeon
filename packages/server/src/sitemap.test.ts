import { fileURLToPath } from 'node:url';
import { Clock, createApplication, defineModule, Logger, type ErrorReport, type ErrorReporter } from '@marmeon/core';
import { TestClock } from '@marmeon/core/testing';
import { EncryptionServiceProvider, generateKey } from '@marmeon/encryption';
import { defineMiddleware, HttpServiceProvider, type SitemapEntries } from '@marmeon/http';
import { GLOBAL, type RouteDefinitions } from '@marmeon/router';
import { Router } from '@marmeon/router';
import { UrlLocales } from '@marmeon/router/internal';
import { describe, expect, it } from 'vitest';
import { createHttpKernel } from './kernel.ts';
import { ServerServiceProvider } from './provider.ts';
import { SITEMAP_CACHE_MS, SITEMAP_FAILURE_MS, SITEMAP_LIMIT_URLS } from './sitemap.ts';
import { collectUnhandledRejections, failingLogger, settle, SINK_FAILURES } from './test-helpers/failing-logger.ts';
import { openRoutes } from './test-helpers/open-routes.ts';

/** Records the warnings — the sitemap says what it left out. */
class Recording implements Logger {
  readonly warnings: string[] = [];
  debug() {}
  info() {}
  warn(message: string) {
    this.warnings.push(message);
  }

  error() {}
  child(): Logger {
    return this;
  }
}

const reports: ErrorReport[] = [];

class Collecting implements ErrorReporter {
  report(report: ErrorReport): void {
    reports.push(report);
  }
}
class Reporting {
  static errorReporters = [Collecting];
}

/** What the hooks of the controllers below return — set per test. */
const state = {
  slugs: [] as { params: { slug: string }; lastModified?: Date; alternates?: Record<string, { slug: string }> }[],
  calls: 0,
  fail: false,
  pause: 0,
};

class PostController {
  handle() {
    return 'post';
  }

  sitemap(): SitemapEntries<{ slug: string }> {
    state.calls++;
    if (state.fail) throw new Error('the database is down');

    return (async () => {
      if (state.pause > 0) await new Promise((resolve) => setTimeout(resolve, state.pause));

      return state.slugs;
    })();
  }
}

class StreamController {
  handle() {
    return 'stream';
  }

  async *sitemap(): SitemapEntries<{ slug: string }> {
    yield { params: { slug: 'first' }, lastModified: new Date('2026-01-02T03:04:05Z') };
    yield { params: { slug: 'second' } };
  }
}

class AboutController {
  handle() {
    return 'about';
  }

  sitemap(): SitemapEntries<{}> {
    return [
      { params: {}, lastModified: new Date('2026-02-03T23:59:59Z') },
      { params: {}, lastModified: new Date('2026-05-06T00:00:01Z') },
    ];
  }
}

/** A localized page without parameters: what its hook returns is set per test. */
const aboutEntries = {
  list: [] as { params: { locale?: string }; lastModified?: Date; alternates?: Record<string, { locale?: string }> }[],
};

class LocalizedAboutController {
  handle() {
    return 'about';
  }

  sitemap(): SitemapEntries<{ locale?: string }> {
    return aboutEntries.list;
  }
}

const url = 'https://marmeon.example';

async function boot<L extends Logger = Recording>({
  routes,
  env = { APP_URL: url },
  urlLocales,
  logger = new Recording() as unknown as L,
}: {
  routes: RouteDefinitions;
  env?: Record<string, string>;
  urlLocales?: UrlLocales;
  logger?: L;
}) {
  const clock = new TestClock();

  clock.freeze();
  const application = await createApplication(
    {
      root: fileURLToPath(new URL('../../../', import.meta.url)),
      discover: false,
      providers: [EncryptionServiceProvider, HttpServiceProvider, ServerServiceProvider, Reporting],
      modules: [defineModule({ name: 'pages', routes })],
    },
    {
      env: { APP_KEY: generateKey(), LOG_LEVEL: 'silent', ...env },
      override: (container) => {
        container.instance(Logger, logger);
        container.instance(Clock, clock);
      },
    },
  );

  if (urlLocales) application.container.instance(UrlLocales, urlLocales);

  return { application, logger, clock, create: () => createHttpKernel(application) };
}

const marked = openRoutes((Route) => {
  Route.get('/about', AboutController).name('about').sitemap();
  Route.get('/posts/:slug', PostController).name('posts.show').sitemap();
  Route.get('/hidden', () => 'hidden').name('hidden');
});

const locs = (xml: string): string[] => [...xml.matchAll(/<loc>(.*?)<\/loc>/g)].map((match) => match[1]!);

/** The whole document of a sitemap: the prolog, the `<urlset>` (with the `xhtml` namespace when its entries carry links) and one `<url>` per line. */
const expectedSitemap = (entries: string[], xhtml = false): string =>
  `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"${xhtml ? ' xmlns:xhtml="http://www.w3.org/1999/xhtml"' : ''}>\n${entries.map((entry) => `  ${entry}\n`).join('')}</urlset>\n`;

const aboutEntry = `<url><loc>${url}/about</loc><lastmod>2026-05-06</lastmod></url>`;
const plainEntry = `<url><loc>${url}/plain</loc></url>`;
/** The two localized versions of `/about`, each naming both and x-default. */
const localizedAbout = ['en', 'de'].map(
  (locale) =>
    `<url><loc>${url}/${locale}/about</loc><lastmod>2026-05-06</lastmod><xhtml:link rel="alternate" hreflang="en" href="${url}/en/about"/><xhtml:link rel="alternate" hreflang="de" href="${url}/de/about"/><xhtml:link rel="alternate" hreflang="x-default" href="${url}/about"/></url>`,
);

describe('/sitemap.xml', () => {
  it('lists a route without parameters once, with the latest date its hook gives, and a route with its entries', async () => {
    state.slugs = [{ params: { slug: 'hello' }, lastModified: new Date('2026-03-04T10:00:00Z') }, { params: { slug: 'plain' } }];
    const { application, create } = await boot({ routes: marked });

    try {
      const response = await create().request('/sitemap.xml');

      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toBe('application/xml; charset=utf-8');
      expect(response.headers.get('cache-control')).toBe('public, max-age=300');
      expect(response.headers.has('set-cookie')).toBe(false);
      const xml = await response.text();

      expect(
        xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">'),
      ).toBe(true);
      expect(locs(xml)).toEqual([`${url}/about`, `${url}/posts/hello`, `${url}/posts/plain`]);
      expect(xml).toContain(`<loc>${url}/about</loc><lastmod>2026-05-06</lastmod>`);
      expect(xml).toContain(`<loc>${url}/posts/hello</loc><lastmod>2026-03-04</lastmod>`);
      expect(xml).toContain(`<loc>${url}/posts/plain</loc></url>`);
      expect(xml).toBe(
        expectedSitemap([
          aboutEntry,
          `<url><loc>${url}/posts/hello</loc><lastmod>2026-03-04</lastmod></url>`,
          `<url><loc>${url}/posts/plain</loc></url>`,
        ]),
      );
      expect((await create().request('/sitemap.xml', { method: 'HEAD' })).status).toBe(200);
    } finally {
      await application.shutdown();
    }
  });

  it('takes the entries of an async generator', async () => {
    const { application, create } = await boot({
      routes: openRoutes((Route) => void Route.get('/streams/:slug', StreamController).sitemap()),
    });

    try {
      const xml = await (await create().request('/sitemap.xml')).text();

      expect(xml).toContain(`<loc>${url}/streams/first</loc><lastmod>2026-01-02</lastmod>`);
      expect(xml).toContain(`<loc>${url}/streams/second</loc></url>`);
    } finally {
      await application.shutdown();
    }
  });

  it('writes a parameter encoded and the address escaped for XML', async () => {
    state.slugs = [{ params: { slug: 'a&b<c>"d\'e' } }];
    const { application, create } = await boot({ routes: marked });

    try {
      const xml = await (await create().request('/sitemap.xml')).text();

      // encodeURIComponent leaves the apostrophe: the XML escape is what keeps it in its element.
      expect(xml).toContain(`<loc>${url}/posts/a%26b%3Cc%3E%22d&apos;e</loc>`);
      expect(locs(xml).every((loc) => !/[<>"']/.test(loc))).toBe(true);
    } finally {
      await application.shutdown();
    }
  });

  it('leaves out an entry that names no page of the route, with one warning for the route', async () => {
    state.slugs = [
      { params: { slug: '../admin' } },
      { params: { slug: '..' } },
      { params: { slug: 'a/b' } },
      { params: { slug: '' } },
      { params: { slug: 'ok' } },
    ];
    const { application, create, logger } = await boot({ routes: marked });

    try {
      const xml = await (await create().request('/sitemap.xml')).text();

      expect(locs(xml)).toEqual([`${url}/about`, `${url}/posts/ok`]);
      expect(xml).toBe(expectedSitemap([aboutEntry, `<url><loc>${url}/posts/ok</loc></url>`]));
      expect(logger.warnings).toHaveLength(1);
      expect(logger.warnings[0]).toContain('/posts/:slug');
    } finally {
      await application.shutdown();
    }
  });

  it('leaves out an entry the constraint of the route refuses', async () => {
    state.slugs = [{ params: { slug: 'Upper' } }, { params: { slug: 'lower-case' } }];
    const routes = openRoutes((Route) => void Route.get('/posts/:slug{[a-z-]+}', PostController).sitemap());
    const { application, create } = await boot({ routes });

    try {
      expect(locs(await (await create().request('/sitemap.xml')).text())).toEqual([`${url}/posts/lower-case`]);
    } finally {
      await application.shutdown();
    }
  });

  it('writes a constrained parameter whole, and leaves out a value the braces of its constraint would not hold', async () => {
    state.slugs = [{ params: { slug: '2026' } }, { params: { slug: '26' } }, { params: { slug: '2026}/x' } }];
    const routes = openRoutes((Route) => void Route.get('/archive/:slug{[0-9]{4}}', PostController).sitemap());
    const { application, create } = await boot({ routes });

    try {
      expect(locs(await (await create().request('/sitemap.xml')).text())).toEqual([`${url}/archive/2026`]);
    } finally {
      await application.shutdown();
    }
  });

  it('HEAD of the sitemap and of robots.txt carries the length its GET sends', async () => {
    state.slugs = [{ params: { slug: 'x' } }];
    const { application, create } = await boot({ routes: marked, env: { APP_URL: url } });

    try {
      for (const path of ['/sitemap.xml', '/robots.txt']) {
        const get = await create().request(path);
        const head = await create().request(path, { method: 'HEAD' });
        const bytes = (await get.arrayBuffer()).byteLength;

        expect(head.status).toBe(200);
        expect(bytes).toBeGreaterThan(0);
        expect(head.headers.get('content-length')).toBe(String(bytes));
      }
    } finally {
      await application.shutdown();
    }
  });

  it('writes APP_URL into every address, whatever Host or X-Forwarded-Host says', async () => {
    state.slugs = [{ params: { slug: 'x' } }];
    const { application, create } = await boot({ routes: marked, env: { APP_URL: url, SERVER_TRUSTED_PROXIES: '*' } });

    try {
      const response = await create().request('/sitemap.xml', {
        headers: { host: 'evil.example', 'x-forwarded-host': 'evil.example', 'x-forwarded-proto': 'http' },
      });
      const xml = await response.text();

      expect(response.status).toBe(200);
      expect(xml).toBe(expectedSitemap([aboutEntry, `<url><loc>${url}/posts/x</loc></url>`]));
      expect(locs(xml).every((loc) => loc.startsWith(`${url}/`))).toBe(true);
      const robots = await (
        await create().request('/robots.txt', { headers: { host: 'evil.example', 'x-forwarded-host': 'evil.example' } })
      ).text();

      expect(robots).toBe(`User-agent: *\nDisallow: /_marmeon/\n\nSitemap: ${url}/sitemap.xml\n`);
    } finally {
      await application.shutdown();
    }
  });

  it('lists nothing else than the marked routes: 404 for both paths without a mark', async () => {
    const { application, create } = await boot({ routes: openRoutes((Route) => void Route.get('/hello', () => 'hi')), env: {} });

    try {
      expect((await create().request('/sitemap.xml')).status).toBe(404);
      expect((await create().request('/robots.txt')).status).toBe(404);
    } finally {
      await application.shutdown();
    }
  });

  it('gives way to a route of the app on the same path', async () => {
    const routes = openRoutes((Route) => {
      Route.get('/about', () => 'about').sitemap();
      Route.get('/sitemap.xml', () => new Response('mine', { headers: { 'content-type': 'text/plain' } }));
      Route.get(
        '/robots.txt',
        () => new Response('User-agent: *\nDisallow: /search\n', { headers: { 'content-type': 'text/plain' } }),
      );
    });
    const { application, create } = await boot({ routes });

    try {
      expect(await (await create().request('/sitemap.xml')).text()).toBe('mine');
      expect(await (await create().request('/robots.txt')).text()).toBe('User-agent: *\nDisallow: /search\n');
    } finally {
      await application.shutdown();
    }
  });

  it('is not taken by the route without its locale of a localized `/:page`', async () => {
    const urlLocales: UrlLocales = { supported: ['en', 'de'], unprefixed: undefined, preferred: async () => 'de' };
    const withMark = openRoutes((Route) => {
      Route.get('/about', () => 'about').sitemap();
      Route.localized().get('/:page', () => 'page');
    });
    const { application, create } = await boot({ routes: withMark, urlLocales });

    try {
      const kernel = create();

      // `GET /:page` (the localized route without its locale) would redirect every one-segment path: not these two.
      expect(locs(await (await kernel.request('/sitemap.xml')).text())).toEqual([`${url}/about`]);
      expect((await kernel.request('/robots.txt')).status).toBe(200);
      expect((await kernel.request('/anything')).status).toBe(302);
      expect((await kernel.request('/de/anything')).status).toBe(200);
    } finally {
      await application.shutdown();
    }
  });

  describe('a localized route', () => {
    const urlLocales: UrlLocales = { supported: ['en', 'de'], unprefixed: undefined, preferred: async () => 'en' };
    const features = openRoutes((Route) => {
      Route.localized().get('/about', AboutController).name('about').sitemap();
      Route.localized().get('/features/:slug', PostController).name('features.show').sitemap();
      Route.get('/plain', () => 'plain')
        .name('plain')
        .sitemap();
    });
    const links = (xml: string): string[] =>
      [...xml.matchAll(/<xhtml:link rel="alternate" hreflang="([^"]+)" href="([^"]+)"\/>/g)].map(
        (match) => `${match[1]} ${match[2]}`,
      );

    it('lists every locale of every entry, each `<url>` naming all versions and x-default without a prefix', async () => {
      state.slugs = [{ params: { slug: 'a' } }, { params: { slug: 'b' } }, { params: { slug: 'c' } }];
      const { application, create } = await boot({ routes: features, urlLocales });

      try {
        const xml = await (await create().request('/sitemap.xml')).text();

        expect(xml).toContain('xmlns:xhtml="http://www.w3.org/1999/xhtml"');
        const urls = xml.split('<url>').slice(1);

        expect(locs(xml)).toEqual([
          `${url}/en/about`,
          `${url}/de/about`,
          `${url}/en/features/a`,
          `${url}/de/features/a`,
          `${url}/en/features/b`,
          `${url}/de/features/b`,
          `${url}/en/features/c`,
          `${url}/de/features/c`,
          `${url}/plain`,
        ]);
        // Three entries in two locales: six `<url>` with three links each.
        const pages = urls.filter((entry) => entry.includes('/features/'));

        expect(pages).toHaveLength(6);
        for (const entry of pages) expect(entry.match(/<xhtml:link /g)).toHaveLength(3);
        expect(links(urls[2]!)).toEqual([`en ${url}/en/features/a`, `de ${url}/de/features/a`, `x-default ${url}/features/a`]);
        expect(links(urls[3]!)).toEqual(links(urls[2]!));
        expect(links(urls[0]!)).toEqual([`en ${url}/en/about`, `de ${url}/de/about`, `x-default ${url}/about`]);
        // A route that is not localized is as it was.
        expect(urls.at(-1)).toBe(`<loc>${url}/plain</loc></url>\n</urlset>\n`);
      } finally {
        await application.shutdown();
      }
    });

    it('escapes the parameters in every address and attribute, and leaves out an entry that names no page', async () => {
      state.slugs = [{ params: { slug: "a&b'c" } }, { params: { slug: '..' } }];
      const { application, create, logger } = await boot({ routes: features, urlLocales });

      try {
        const xml = await (await create().request('/sitemap.xml')).text();

        expect(xml).toContain(`<xhtml:link rel="alternate" hreflang="x-default" href="${url}/features/a%26b&apos;c"/>`);
        const escaped = (locale: string) =>
          `<url><loc>${url}/${locale}/features/a%26b&apos;c</loc><xhtml:link rel="alternate" hreflang="en" href="${url}/en/features/a%26b&apos;c"/><xhtml:link rel="alternate" hreflang="de" href="${url}/de/features/a%26b&apos;c"/><xhtml:link rel="alternate" hreflang="x-default" href="${url}/features/a%26b&apos;c"/></url>`;

        expect(xml).toBe(expectedSitemap([...localizedAbout, escaped('en'), escaped('de'), plainEntry], true));
        expect(logger.warnings).toHaveLength(1);
      } finally {
        await application.shutdown();
      }
    });

    it('writes APP_URL into every link, whatever Host says', async () => {
      state.slugs = [];
      const { application, create } = await boot({
        routes: features,
        urlLocales,
        env: { APP_URL: url, SERVER_TRUSTED_PROXIES: '*' },
      });

      try {
        const xml = await (
          await create().request('/sitemap.xml', { headers: { host: 'evil.example', 'x-forwarded-host': 'evil.example' } })
        ).text();

        expect(xml).toBe(expectedSitemap([...localizedAbout, plainEntry], true));
        expect(links(xml).every((link) => link.split(' ')[1]!.startsWith(`${url}/`))).toBe(true);
      } finally {
        await application.shutdown();
      }
    });

    it('lists an entry that names its locale once, in that language, with the versions it gives', async () => {
      state.slugs = [
        {
          params: { slug: 'leistungen', locale: 'de' },
          alternates: { de: { slug: 'leistungen' }, en: { slug: 'services' }, 'x-default': { slug: 'services', locale: 'en' } },
        },
      ] as unknown as typeof state.slugs;
      const { application, create } = await boot({ routes: features, urlLocales });

      try {
        const xml = await (await create().request('/sitemap.xml')).text();

        expect(xml).toContain('xmlns:xhtml="http://www.w3.org/1999/xhtml"');
        const feature = xml.split('<url>').filter((entry) => entry.includes('/features/'));

        expect(feature).toHaveLength(1);
        expect(locs(feature[0]!)).toEqual([`${url}/de/features/leistungen`]);
        expect(links(feature[0]!)).toEqual([
          `de ${url}/de/features/leistungen`,
          `en ${url}/en/features/services`,
          `x-default ${url}/en/features/services`,
        ]);
      } finally {
        await application.shutdown();
      }
    });

    it('takes x-default without a locale as the address without a prefix, and lists no links for an entry without alternates', async () => {
      state.slugs = [
        { params: { slug: 'a', locale: 'en' }, alternates: { en: { slug: 'a' }, 'x-default': { slug: 'a' } } },
        { params: { slug: 'only', locale: 'de' } },
      ] as unknown as typeof state.slugs;
      const { application, create } = await boot({ routes: features, urlLocales });

      try {
        const feature = (await (await create().request('/sitemap.xml')).text())
          .split('<url>')
          .filter((entry) => entry.includes('/features/'));

        expect(links(feature[0]!)).toEqual([`en ${url}/en/features/a`, `x-default ${url}/features/a`]);
        expect(feature[1]!.trim()).toBe(`<loc>${url}/de/features/only</loc></url>`);
      } finally {
        await application.shutdown();
      }
    });

    it('leaves out an entry that names a locale the app does not have, with one warning', async () => {
      state.slugs = [
        { params: { slug: 'a', locale: '//evil.example' } },
        { params: { slug: 'a', locale: 'fr' } },
        { params: { slug: 'b', locale: 5 } },
      ] as unknown as typeof state.slugs;
      const { application, logger, create } = await boot({ routes: features, urlLocales });

      try {
        const xml = await (await create().request('/sitemap.xml')).text();

        expect(locs(xml).filter((loc) => loc.includes('/features/'))).toEqual([]);
        expect(xml).toBe(expectedSitemap([...localizedAbout, plainEntry], true));
        expect(logger.warnings.filter((warning) => warning.includes('names a locale the app does not support'))).toHaveLength(1);
      } finally {
        await application.shutdown();
      }
    });

    it('leaves out all links of an entry with a key or a value that names no page, and keeps the entry', async () => {
      state.slugs = [
        { params: { slug: 'a', locale: 'de' }, alternates: { de: { slug: 'a' }, 'x"><evil': { slug: 'b' } } },
        { params: { slug: 'b', locale: 'de' }, alternates: { de: { slug: 'b' }, en: { slug: '..' } } },
        { params: { slug: 'c', locale: 'de' }, alternates: { de: { slug: 'c' }, 'x-default': { slug: 'c', locale: 'fr' } } },
        {
          params: { slug: 'd', locale: 'de' },
          alternates: { de: { slug: 'd' }, 'x-default': { slug: 'd', locale: '//evil.example' } },
        },
      ] as unknown as typeof state.slugs;
      const { application, create } = await boot({ routes: features, urlLocales });

      try {
        const xml = await (await create().request('/sitemap.xml')).text();

        expect(locs(xml).filter((loc) => loc.includes('/features/'))).toEqual([
          `${url}/de/features/a`,
          `${url}/de/features/b`,
          `${url}/de/features/c`,
          `${url}/de/features/d`,
        ]);
        expect(xml).toBe(
          expectedSitemap(
            [
              ...localizedAbout,
              ...['a', 'b', 'c', 'd'].map((slug) => `<url><loc>${url}/de/features/${slug}</loc></url>`),
              plainEntry,
            ],
            true,
          ),
        );
      } finally {
        await application.shutdown();
      }
    });

    it('leaves out the links of an entry whose value names another locale than its key, and keeps the entry', async () => {
      state.slugs = [
        { params: { slug: 'a', locale: 'de' }, alternates: { de: { slug: 'a' }, en: { slug: 'a', locale: 'de' } } },
      ] as unknown as typeof state.slugs;
      const { application, create } = await boot({ routes: features, urlLocales });

      try {
        const xml = await (await create().request('/sitemap.xml')).text();

        expect(locs(xml).filter((loc) => loc.includes('/features/'))).toEqual([`${url}/de/features/a`]);
        expect(
          links(
            xml
              .split('<url>')
              .filter((entry) => entry.includes('/features/'))
              .join(''),
          ),
        ).toEqual([]);
      } finally {
        await application.shutdown();
      }
    });

    describe('without parameters of its own', () => {
      const about = openRoutes((Route) => void Route.localized().get('/about', LocalizedAboutController).name('about').sitemap());
      const aboutLocs = async (): Promise<{ xml: string; warnings: string[] }> => {
        const { application, logger, create } = await boot({ routes: about, urlLocales });

        try {
          return { xml: await (await create().request('/sitemap.xml')).text(), warnings: logger.warnings };
        } finally {
          await application.shutdown();
        }
      };

      it('lists an entry that names its locale in that language alone', async () => {
        aboutEntries.list = [{ params: { locale: 'de' } }];
        const { xml } = await aboutLocs();

        expect(locs(xml)).toEqual([`${url}/de/about`]);
        expect(links(xml)).toEqual([]);
      });

      it('leaves out an entry that names a locale the app does not have, with the warning', async () => {
        aboutEntries.list = [{ params: { locale: 'fr' } }];
        const { xml, warnings } = await aboutLocs();

        expect(locs(xml)).toEqual([]);
        expect(warnings.filter((warning) => warning.includes('names a locale the app does not support'))).toHaveLength(1);
      });

      it('lets an entry that names its locale win over the generated one for its language, every <url> naming the same versions', async () => {
        aboutEntries.list = [
          { params: {}, lastModified: new Date('2026-01-02T00:00:00Z') },
          { params: { locale: 'de' }, lastModified: new Date('2026-05-06T00:00:00Z') },
        ];
        const { xml } = await aboutLocs();

        expect(locs(xml)).toEqual([`${url}/de/about`, `${url}/en/about`]);
        const entries = xml.split('<url>').slice(1);

        expect(entries[0]).toContain('<lastmod>2026-05-06</lastmod>');
        expect(entries[1]).toContain('<lastmod>2026-01-02</lastmod>');
        const set = [`en ${url}/en/about`, `de ${url}/de/about`, `x-default ${url}/about`];

        expect(links(entries[0]!)).toEqual(set);
        expect(links(entries[1]!)).toEqual(set);
      });

      it('ignores the alternates of an entry that names its locale when other entries are listed in every language, with a warning', async () => {
        aboutEntries.list = [{ params: {} }, { params: { locale: 'de' }, alternates: { de: { locale: 'de' } } }];
        const { xml, warnings } = await aboutLocs();
        const entries = xml.split('<url>').slice(1);

        expect(links(entries[0]!)).toEqual([`en ${url}/en/about`, `de ${url}/de/about`, `x-default ${url}/about`]);
        expect(links(entries[1]!)).toEqual(links(entries[0]!));
        expect(warnings.filter((warning) => warning.includes('name alternates, which are ignored'))).toHaveLength(1);
      });

      it('lists the alternates an entry writes itself when every entry names its locale', async () => {
        aboutEntries.list = [{ params: { locale: 'de' }, alternates: { de: { locale: 'de' }, en: { locale: 'en' } } }];
        const { xml } = await aboutLocs();

        expect(locs(xml)).toEqual([`${url}/de/about`]);
        expect(links(xml)).toEqual([`de ${url}/de/about`, `en ${url}/en/about`]);
      });

      it('keeps one <url> for a locale two entries name, the one with the latest date', async () => {
        aboutEntries.list = [
          { params: { locale: 'de' }, lastModified: new Date('2026-01-02T00:00:00Z') },
          { params: { locale: 'de' }, lastModified: new Date('2026-03-04T00:00:00Z') },
          { params: { locale: 'de' } },
        ];
        const { xml } = await aboutLocs();

        expect(locs(xml)).toEqual([`${url}/de/about`]);
        expect(xml).toContain('<lastmod>2026-03-04</lastmod>');
      });
    });

    it("lets no hook choose a prefix: a locale that is not the app's never reaches an address", async () => {
      state.slugs = [
        { params: { slug: 'a' }, alternates: { en: { slug: 'a', locale: '//evil.example' } } },
        { params: { slug: 'a', locale: 'en' }, alternates: { en: { slug: 'a', locale: '//evil.example' } } },
      ] as unknown as typeof state.slugs;
      const { application, create } = await boot({ routes: features, urlLocales });

      try {
        const xml = await (await create().request('/sitemap.xml')).text();

        expect(xml).toBe(
          expectedSitemap(
            [
              ...localizedAbout,
              ...['en', 'de'].map(
                (locale) =>
                  `<url><loc>${url}/${locale}/features/a</loc><xhtml:link rel="alternate" hreflang="en" href="${url}/en/features/a"/><xhtml:link rel="alternate" hreflang="de" href="${url}/de/features/a"/><xhtml:link rel="alternate" hreflang="x-default" href="${url}/features/a"/></url>`,
              ),
              `<url><loc>${url}/en/features/a</loc></url>`,
              plainEntry,
            ],
            true,
          ),
        );
        expect(locs(xml).filter((loc) => loc.includes('/features/'))).toEqual([
          `${url}/en/features/a`,
          `${url}/de/features/a`,
          `${url}/en/features/a`,
        ]);
      } finally {
        await application.shutdown();
      }
    });

    it('counts every locale against the limit and leaves out an entry that does not fit whole', async () => {
      state.slugs = Array.from({ length: SITEMAP_LIMIT_URLS }, (_, index) => ({ params: { slug: `p${index}` } }));
      const routes = openRoutes((Route) => {
        Route.get('/plain', () => 'plain')
          .name('plain')
          .sitemap();
        Route.localized().get('/features/:slug', PostController).sitemap();
      });
      const { application, create, logger } = await boot({ routes, urlLocales });

      try {
        const xml = await (await create().request('/sitemap.xml')).text();

        // One plain URL and 24 999 entries of two locales fit; the next entry would make 50 001, so neither of its versions is listed.
        expect(locs(xml)).toHaveLength(SITEMAP_LIMIT_URLS - 1);
        expect(locs(xml).at(-1)).toBe(`${url}/de/features/p24998`);
        expect(logger.warnings).toHaveLength(1);
      } finally {
        await application.shutdown();
      }
    });
  });

  describe('alternates of an entry', () => {
    const help = openRoutes((Route) => void Route.get('/help/:slug{[a-z-]+}', PostController).name('help.show').sitemap());
    const links = (xml: string): string[] =>
      [...xml.matchAll(/<xhtml:link rel="alternate" hreflang="([^"]+)" href="([^"]+)"\/>/g)].map(
        (match) => `${match[1]} ${match[2]}`,
      );
    const sitemapOf = async (routes: RouteDefinitions, urlLocales?: UrlLocales) => {
      const { application, create, logger } = await boot({ routes, ...(urlLocales ? { urlLocales } : {}) });

      try {
        return { xml: await (await create().request('/sitemap.xml')).text(), logger };
      } finally {
        await application.shutdown();
      }
    };

    it('writes a link for each version of a route that is not localized, and declares the namespace', async () => {
      state.slugs = [
        {
          params: { slug: 'about' },
          alternates: { en: { slug: 'about' }, de: { slug: 'ueber-uns' }, 'x-default': { slug: 'about' } },
        },
      ];
      const { xml, logger } = await sitemapOf(help);

      expect(xml).toContain('xmlns:xhtml="http://www.w3.org/1999/xhtml"');
      expect(links(xml)).toEqual([`en ${url}/help/about`, `de ${url}/help/ueber-uns`, `x-default ${url}/help/about`]);
      expect(locs(xml)).toEqual([`${url}/help/about`]);
      expect(logger.warnings).toEqual([]);
    });

    it('is byte for byte as before without alternates', async () => {
      state.slugs = [{ params: { slug: 'a' } }];
      const { xml } = await sitemapOf(help);

      expect(xml).toBe(
        `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n  <url><loc>${url}/help/a</loc></url>\n</urlset>\n`,
      );
    });

    it('leaves out all links of an entry with a key that is no language tag, and keeps the entry', async () => {
      state.slugs = [{ params: { slug: 'bad' } }, { params: { slug: 'good' }, alternates: { 'en-GB': { slug: 'good' } } }];
      for (const key of [
        '"><evil/>',
        'a"b',
        'de<',
        'e',
        'de_DE',
        'x-defaults',
        ' de',
        '',
        'en-a',
        'en-x',
        'en-x-foo',
        'de-DE-1996',
        'en-US-u-ca-gregory',
      ]) {
        state.slugs[0] = { params: { slug: 'bad' }, alternates: { [key]: { slug: 'bad' } } };
        const { xml, logger } = await sitemapOf(help);

        expect(locs(xml)).toEqual([`${url}/help/bad`, `${url}/help/good`]);
        expect(xml).toBe(
          expectedSitemap(
            [
              `<url><loc>${url}/help/bad</loc></url>`,
              `<url><loc>${url}/help/good</loc><xhtml:link rel="alternate" hreflang="en-GB" href="${url}/help/good"/></url>`,
            ],
            true,
          ),
        );
        expect(logger.warnings).toHaveLength(1);
      }
    });

    it('accepts the language tags search engines read', async () => {
      const keys = ['de', 'en-GB', 'zh-Hant', 'zh-Hant-TW', 'es-419', 'x-default'];

      state.slugs = [{ params: { slug: 'a' }, alternates: Object.fromEntries(keys.map((key) => [key, { slug: 'a' }])) }];
      const { xml, logger } = await sitemapOf(help);

      expect(links(xml).map((link) => link.split(' ')[0])).toEqual(keys);
      expect(logger.warnings).toEqual([]);
    });

    it('leaves out all links of an entry with parameters the constraint refuses, and keeps the entry', async () => {
      state.slugs = [
        { params: { slug: 'a' }, alternates: { en: { slug: 'a' }, de: { slug: 'UPPER' } } },
        { params: { slug: 'b' }, alternates: { de: { slug: '..' } } },
        { params: { slug: 'c' }, alternates: { de: { slug: 'c/d' } } },
        { params: { slug: 'd' }, alternates: { de: {} as { slug: string } } },
        { params: { slug: 'e' }, alternates: { de: 'https://evil.example/x' as unknown as { slug: string } } },
      ];
      const { xml, logger } = await sitemapOf(help);

      expect(locs(xml)).toEqual(['a', 'b', 'c', 'd', 'e'].map((slug) => `${url}/help/${slug}`));
      expect(xml).toBe(expectedSitemap(['a', 'b', 'c', 'd', 'e'].map((slug) => `<url><loc>${url}/help/${slug}</loc></url>`)));
      expect(logger.warnings).toHaveLength(1);
    });

    it('builds every address from APP_URL, whatever an alternate says', async () => {
      state.slugs = [
        {
          params: { slug: 'a' },
          alternates: { de: { slug: 'a', host: 'evil.example', locale: '//evil.example' } as unknown as { slug: string } },
        },
      ];
      const { xml } = await sitemapOf(help);

      expect(xml).toBe(
        expectedSitemap(
          [`<url><loc>${url}/help/a</loc><xhtml:link rel="alternate" hreflang="de" href="${url}/help/a"/></url>`],
          true,
        ),
      );
    });

    it('ignores the alternates of a localized route, and warns once', async () => {
      const urlLocales: UrlLocales = { supported: ['en', 'de'], unprefixed: undefined, preferred: async () => 'en' };

      state.slugs = [
        { params: { slug: 'a' }, alternates: { en: { slug: 'a' }, fr: { slug: 'x' } } },
        { params: { slug: 'b' }, alternates: { en: { slug: 'b' } } },
      ];
      const { xml, logger } = await sitemapOf(
        openRoutes((Route) => void Route.localized().get('/features/:slug', PostController).sitemap()),
        urlLocales,
      );

      expect(links(xml.split('<url>').slice(1, 2).join(''))).toEqual([
        `en ${url}/en/features/a`,
        `de ${url}/de/features/a`,
        `x-default ${url}/features/a`,
      ]);
      expect(links(xml)).toHaveLength(12);
      expect(xml).toBe(
        expectedSitemap(
          ['a', 'b'].flatMap((slug) =>
            ['en', 'de'].map(
              (locale) =>
                `<url><loc>${url}/${locale}/features/${slug}</loc><xhtml:link rel="alternate" hreflang="en" href="${url}/en/features/${slug}"/><xhtml:link rel="alternate" hreflang="de" href="${url}/de/features/${slug}"/><xhtml:link rel="alternate" hreflang="x-default" href="${url}/features/${slug}"/></url>`,
            ),
          ),
          true,
        ),
      );
      expect(logger.warnings).toHaveLength(1);
    });

    it('does not count the links against the limit', async () => {
      const word = (index: number): string =>
        [...index.toString(26)].map((char) => String.fromCharCode(97 + Number.parseInt(char, 26))).join('');

      state.slugs = Array.from({ length: SITEMAP_LIMIT_URLS }, (_, index) => ({
        params: { slug: word(index) },
        alternates: { en: { slug: word(index) }, de: { slug: `q${word(index)}` } },
      }));
      const { xml, logger } = await sitemapOf(help);

      expect(locs(xml)).toHaveLength(SITEMAP_LIMIT_URLS);
      expect(logger.warnings).toEqual([]);
    });
  });

  it('cuts the file at 50 000 URLs and warns once', async () => {
    state.slugs = Array.from({ length: SITEMAP_LIMIT_URLS + 1 }, (_, index) => ({ params: { slug: `p${index}` } }));
    const { application, create, logger, clock } = await boot({
      routes: openRoutes((Route) => void Route.get('/posts/:slug', PostController).sitemap()),
    });

    try {
      const xml = await (await create().request('/sitemap.xml')).text();

      expect(locs(xml)).toHaveLength(SITEMAP_LIMIT_URLS);
      expect(locs(xml).at(-1)).toBe(`${url}/posts/p${SITEMAP_LIMIT_URLS - 1}`);
      expect(logger.warnings.filter((line) => line.includes('50000'))).toHaveLength(1);
      clock.travel({ milliseconds: SITEMAP_CACHE_MS });
      await create().request('/sitemap.xml');
      expect(logger.warnings.filter((line) => line.includes('50000'))).toHaveLength(2);
    } finally {
      await application.shutdown();
    }
  });

  it('runs a hook once for requests that come together, and again only after five minutes', async () => {
    state.slugs = [{ params: { slug: 'one' } }];
    state.calls = 0;
    state.pause = 20;
    const { application, create, clock } = await boot({
      routes: openRoutes((Route) => void Route.get('/posts/:slug', PostController).sitemap()),
    });

    try {
      const kernel = create();
      const [first, second] = await Promise.all([kernel.request('/sitemap.xml'), kernel.request('/sitemap.xml')]);

      expect(await first.text()).toBe(await second.text());
      expect(state.calls).toBe(1);
      state.slugs = [{ params: { slug: 'two' } }];
      clock.travel({ milliseconds: SITEMAP_CACHE_MS - 1 });
      expect(locs(await (await kernel.request('/sitemap.xml')).text())).toEqual([`${url}/posts/one`]);
      expect(state.calls).toBe(1);
      clock.travel({ milliseconds: 1 });
      expect(locs(await (await kernel.request('/sitemap.xml')).text())).toEqual([`${url}/posts/two`]);
      expect(state.calls).toBe(2);
    } finally {
      state.pause = 0;
      await application.shutdown();
    }
  });

  it('reports a failing hook once, answers 503 with Retry-After and leaves the hook alone for a while', async () => {
    state.slugs = [{ params: { slug: 'one' } }];
    state.calls = 0;
    state.fail = true;
    state.pause = 20;
    const { application, create, clock } = await boot({
      routes: openRoutes((Route) => void Route.get('/posts/:slug', PostController).sitemap()),
    });

    reports.length = 0;
    try {
      const kernel = create();
      const [first, second] = await Promise.all([kernel.request('/sitemap.xml'), kernel.request('/sitemap.xml')]);

      for (const failed of [first, second]) {
        expect(failed.status).toBe(503);
        expect(failed.headers.get('retry-after')).toBe('30');
        expect(failed.headers.get('cache-control')).toBe('no-store');
        expect(failed.headers.has('set-cookie')).toBe(false);
        expect(await failed.text()).toBe('Service Unavailable');
      }

      const head = await kernel.request('/sitemap.xml', { method: 'HEAD' });

      expect([head.status, head.headers.get('content-length')]).toEqual([503, String('Service Unavailable'.length)]);

      expect(reports).toHaveLength(1);
      expect(reports[0]!.error.message).toBe('the database is down');
      expect(state.calls).toBe(1);
      state.fail = false;
      clock.travel({ milliseconds: SITEMAP_FAILURE_MS - 1 });
      expect((await kernel.request('/sitemap.xml')).status).toBe(503);
      expect(state.calls).toBe(1);
      clock.travel({ milliseconds: 1 });
      const recovered = await kernel.request('/sitemap.xml');

      expect(recovered.status).toBe(200);
      expect(locs(await recovered.text())).toEqual([`${url}/posts/one`]);
    } finally {
      state.fail = false;
      state.pause = 0;
      await application.shutdown();
    }
  });

  it('keeps serving the last good file while the hook fails', async () => {
    state.slugs = [{ params: { slug: 'one' } }];
    state.calls = 0;
    state.fail = false;
    const { application, create, clock } = await boot({
      routes: openRoutes((Route) => void Route.get('/posts/:slug', PostController).sitemap()),
    });

    reports.length = 0;
    try {
      const kernel = create();

      expect((await kernel.request('/sitemap.xml')).status).toBe(200);
      state.fail = true;
      clock.travel({ milliseconds: SITEMAP_CACHE_MS });
      const stale = await kernel.request('/sitemap.xml');

      expect(stale.status).toBe(200);
      expect(locs(await stale.text())).toEqual([`${url}/posts/one`]);
      expect(reports).toHaveLength(1);
      expect(state.calls).toBe(2);
      expect((await kernel.request('/sitemap.xml')).status).toBe(200);
      expect(state.calls).toBe(2);
    } finally {
      state.fail = false;
      await application.shutdown();
    }
  });

  it('sends no cookie a global middleware queued', async () => {
    state.slugs = [];
    const baker = defineMiddleware('baker', async (ctx, next) => {
      ctx.cookies.set('tracking', 'abc');

      return next();
    });
    const { application, create } = await boot({ routes: marked });

    try {
      application.container.make(Router).middleware.append(GLOBAL, baker);
      const kernel = create();

      for (const path of ['/sitemap.xml', '/robots.txt']) {
        const response = await kernel.request(path);

        expect(response.status).toBe(200);
        expect(response.headers.has('set-cookie')).toBe(false);
      }
    } finally {
      await application.shutdown();
    }
  });
});

describe('/robots.txt', () => {
  it("names the sitemap and shuts out the framework's paths — three lines, nothing more", async () => {
    const { application, create } = await boot({ routes: marked });

    try {
      const response = await create().request('/robots.txt');

      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toBe('text/plain; charset=utf-8');
      expect(response.headers.has('set-cookie')).toBe(false);
      expect(await response.text()).toBe(`User-agent: *\nDisallow: /_marmeon/\n\nSitemap: ${url}/sitemap.xml\n`);
    } finally {
      await application.shutdown();
    }
  });
});

describe('the start with a marked route', () => {
  it('stops without APP_URL, naming the route', async () => {
    const { application, create } = await boot({ routes: marked, env: {} });

    try {
      expect(() => create()).toThrow(/needs APP_URL.*not set|APP_URL.*is not set/);
      expect(() => create()).toThrow('GET /about');
    } finally {
      await application.shutdown();
    }
  });

  it('stops on an APP_URL that is no http address', async () => {
    const { application, create } = await boot({ routes: marked, env: { APP_URL: 'javascript:alert(1)' } });

    try {
      expect(() => create()).toThrow('no http or https URL');
    } finally {
      await application.shutdown();
    }
  });

  it('stops when a middleware of a group adds the user to a marked route', async () => {
    const authenticate = defineMiddleware<{ user: { id: number } }>('authenticate', (_ctx, next) => next({ user: { id: 1 } }), {
      adds: ['user'],
    });
    const { application, create } = await boot({ routes: marked });

    try {
      application.container.make(Router).middleware.append(GLOBAL, authenticate);
      expect(() => create()).toThrow('a sitemap lists pages anyone can open');
    } finally {
      await application.shutdown();
    }
  });

  it('stops on a marked route with parameters and no sitemap() on its controller', async () => {
    class Plain {
      handle() {
        return 'x';
      }
    }
    await expect(boot({ routes: openRoutes((Route) => void Route.get('/posts/:slug', Plain).sitemap()) })).rejects.toThrow(
      'needs a sitemap() method',
    );
  });

  it('stops on a marked POST route', async () => {
    await expect(boot({ routes: openRoutes((Route) => void Route.post('/contact', () => 'x').sitemap()) })).rejects.toThrow(
      TypeError,
    );
  });
});

describe('/sitemap.xml of a fallback', () => {
  class PageController {
    handle() {
      return 'page';
    }

    sitemap(): SitemapEntries<{ path: string }> {
      return [
        { params: { path: 'about' } },
        { params: { path: 'free' } },
        { params: { path: 'sitemap.xml' } },
        { params: { path: 'assets/a.js' } },
        { params: { path: 'help/inner' } },
      ];
    }
  }
  const routes = openRoutes((Route) => {
    Route.get('/about', () => 'about');
    Route.get('/help/inner', () => 'inner');
    Route.fallback(PageController).sitemap();
  });

  it('leaves out an entry on a path another route or the framework answers, and warns once per route', async () => {
    const { application, logger, create } = await boot({ routes });

    try {
      const kernel = create();
      const xml = await (await kernel.request('/sitemap.xml')).text();

      expect(locs(xml)).toEqual([`${url}/free`]);
      expect(logger.warnings.filter((warning) => warning.includes('is answered by another route or the framework'))).toHaveLength(
        1,
      );
    } finally {
      await application.shutdown();
    }
  });

  it.each([
    ['alone', false],
    ['beside one of the root', true],
  ])('lists the entry of a fallback under /@team, %s', async (_, rooted) => {
    class Team {
      handle() {
        return 'team';
      }

      sitemap(): SitemapEntries<{ path: string }> {
        return [{ params: { path: 'x' } }];
      }
    }
    const { application, create } = await boot({
      routes: openRoutes((Route) => {
        Route.prefix('/@team').fallback(Team).sitemap();
        if (rooted) Route.fallback(() => 'root');
      }),
    });

    try {
      expect(locs(await (await create().request('/sitemap.xml')).text())).toEqual([`${url}/@team/x`]);
    } finally {
      await application.shutdown();
    }
  });

  /** The sitemap of `routes`, and who answers a GET of `path`. */
  const listedAndAnswer = async (routes: RouteDefinitions, path: string) => {
    const { application, create } = await boot({ routes });

    try {
      const kernel = create();

      return {
        listed: locs(await (await kernel.request('/sitemap.xml')).text()),
        answer: await (await kernel.request(path)).text(),
      };
    } finally {
      await application.shutdown();
    }
  };
  const entry = (path: string) =>
    class {
      handle() {
        return `listing ${path}`;
      }

      sitemap(): SitemapEntries<{ path: string }> {
        return [{ params: { path } }];
      }
    };

  it('lists an entry of the root fallback whose written path the fallback under /@team does not get', async () => {
    const { listed, answer } = await listedAndAnswer(
      openRoutes((Route) => {
        Route.fallback(entry('@team/x')).sitemap();
        Route.prefix('/@team').fallback(() => 'team');
      }),
      '/%40team/x',
    );

    expect(answer).toBe('listing @team/x');
    expect(listed).toEqual([`${url}/%40team/x`]);
  });

  it('lists an entry of a fallback whose written path a route with the character unencoded does not get', async () => {
    const { listed, answer } = await listedAndAnswer(
      openRoutes((Route) => {
        Route.get('/@me', () => 'me');
        Route.fallback(entry('@me')).sitemap();
      }),
      '/%40me',
    );

    expect(answer).toBe('listing @me');
    expect(listed).toEqual([`${url}/%40me`]);
  });

  it('leaves out an entry whose written path a route under the same prefix answers', async () => {
    const { listed, answer } = await listedAndAnswer(
      openRoutes((Route) => {
        Route.prefix('/@team').fallback(entry('a@b')).sitemap();
        Route.get('/@team/:x{[^@]+}', () => 'member');
      }),
      '/@team/a%40b',
    );

    expect(answer).toBe('member');
    expect(listed).toEqual([]);
  });

  it.each([
    [
      'an alternate',
      'de',
      { params: { path: '@me', locale: 'en' }, alternates: { de: { path: '@me' }, en: { path: '@me' } } },
      'de',
    ],
    ['x-default', undefined, { params: { path: '@me' } }, 'x-default'],
  ])(
    'links %s to the written path, which a route with the character unencoded does not get',
    async (_, unprefixed, listed, hreflang) => {
      class Localized {
        handle() {
          return 'page';
        }

        sitemap(): SitemapEntries<{ path: string }> {
          return [listed];
        }
      }
      const { application, create } = await boot({
        urlLocales: { supported: ['de', 'en'], unprefixed, preferred: async () => 'de' },
        routes: openRoutes((Route) => {
          Route.get('/@me', () => 'me');
          Route.localized().fallback(Localized).sitemap();
        }),
      });

      try {
        const xml = await (await create().request('/sitemap.xml')).text();

        expect(xml).toContain(`hreflang="${hreflang}" href="${url}/%40me"`);
      } finally {
        await application.shutdown();
      }
    },
  );

  it('leaves out an entry that a fallback under a longer prefix answers instead', async () => {
    class Root {
      handle() {
        return 'root';
      }

      sitemap(): SitemapEntries<{ path: string }> {
        return [{ params: { path: 'free' } }, { params: { path: 'help/deeper' } }, { params: { path: 'help' } }];
      }
    }
    const { application, create } = await boot({
      routes: openRoutes((Route) => {
        Route.fallback(Root).sitemap();
        Route.prefix('/help').fallback(() => 'help');
      }),
    });

    try {
      expect(locs(await (await create().request('/sitemap.xml')).text())).toEqual([`${url}/free`]);
    } finally {
      await application.shutdown();
    }
  });

  it('keeps the entries of a localized fallback in each language, and still drops one a fallback under a longer prefix answers', async () => {
    class Pages {
      handle() {
        return 'page';
      }

      sitemap(): SitemapEntries<{ path: string }> {
        return [{ params: { path: 'free' } }, { params: { path: 'docs/a' } }];
      }
    }
    const { application, create } = await boot({
      urlLocales: { supported: ['de', 'en'], unprefixed: undefined, preferred: async () => 'de' },
      routes: openRoutes((Route) => {
        Route.localized().fallback(Pages).sitemap();
        Route.localized()
          .prefix('/docs')
          .fallback(() => 'docs');
      }),
    });

    try {
      expect(locs(await (await create().request('/sitemap.xml')).text())).toEqual([`${url}/de/free`, `${url}/en/free`]);
    } finally {
      await application.shutdown();
    }
  });

  it('drops the alternates of an entry when one names a path another route answers, and keeps the entry', async () => {
    class WithAlternates {
      handle() {
        return 'p';
      }

      sitemap(): SitemapEntries<{ path: string }> {
        return [
          { params: { path: 'free' }, alternates: { en: { path: 'free' }, de: { path: 'about' } } },
          { params: { path: 'other' }, alternates: { en: { path: 'other' }, de: { path: 'anderes' } } },
        ];
      }
    }
    const { application, logger, create } = await boot({
      routes: openRoutes((Route) => {
        Route.get('/about', () => 'about');
        Route.fallback(WithAlternates).sitemap();
      }),
    });

    try {
      const xml = await (await create().request('/sitemap.xml')).text();

      expect(locs(xml)).toEqual([`${url}/free`, `${url}/other`]);
      expect(xml).toBe(
        expectedSitemap(
          [
            `<url><loc>${url}/free</loc></url>`,
            `<url><loc>${url}/other</loc><xhtml:link rel="alternate" hreflang="en" href="${url}/other"/><xhtml:link rel="alternate" hreflang="de" href="${url}/anderes"/></url>`,
          ],
          true,
        ),
      );
      expect(xml).toContain('hreflang="de" href="https://marmeon.example/anderes"');
      expect(logger.warnings.filter((warning) => warning.includes('The alternates of a sitemap entry'))).toHaveLength(1);
    } finally {
      await application.shutdown();
    }
  });

  describe('a localized fallback', () => {
    const urlLocales: UrlLocales = { supported: ['de', 'en'], unprefixed: undefined, preferred: async () => 'de' };
    const links = (xml: string): string[] =>
      [...xml.matchAll(/<xhtml:link rel="alternate" hreflang="([^"]+)" href="([^"]+)"\/>/g)].map(
        (match) => `${match[1]} ${match[2]}`,
      );

    it('leaves x-default out of an entry whose address without a locale another route answers, and keeps the other links', async () => {
      class Pages {
        handle() {
          return 'page';
        }

        sitemap(): SitemapEntries<{ path: string }> {
          return [{ params: { path: 'free' } }, { params: { path: 'about' } }];
        }
      }
      const { application, logger, create } = await boot({
        urlLocales,
        routes: openRoutes((Route) => {
          Route.get('/about', () => 'about');
          Route.localized().fallback(Pages).sitemap();
        }),
      });

      try {
        const urls = (await (await create().request('/sitemap.xml')).text()).split('<url>').slice(1);

        expect(links(urls[0]!)).toEqual([`de ${url}/de/free`, `en ${url}/en/free`, `x-default ${url}/free`]);
        expect(links(urls[2]!)).toEqual([`de ${url}/de/about`, `en ${url}/en/about`]);
        expect(logger.warnings.filter((warning) => warning.includes('The x-default of a sitemap entry'))).toHaveLength(1);
      } finally {
        await application.shutdown();
      }
    });

    it('warns about a left-out x-default and about other left-out alternates separately', async () => {
      class Pages {
        handle() {
          return 'page';
        }

        sitemap(): SitemapEntries<{ locale?: string; path: string }> {
          return [
            { params: { locale: 'de', path: 'a' }, alternates: { 'x-default': { path: 'about' } } },
            { params: { path: 'about' } },
          ];
        }
      }
      const { application, logger, create } = await boot({
        urlLocales,
        routes: openRoutes((Route) => {
          Route.get('/about', () => 'about');
          Route.localized().fallback(Pages).sitemap();
        }),
      });

      try {
        await (await create().request('/sitemap.xml')).text();
        expect(logger.warnings.filter((warning) => warning.includes('The alternates of a sitemap entry'))).toHaveLength(1);
        expect(logger.warnings.filter((warning) => warning.includes('The x-default of a sitemap entry'))).toHaveLength(1);
      } finally {
        await application.shutdown();
      }
    });

    it('drops the links of an entry that names its locale when one points to a path another route answers, and keeps the entry', async () => {
      class Pages {
        handle() {
          return 'page';
        }

        sitemap(): SitemapEntries<{ locale?: string; path: string }> {
          return [
            {
              params: { locale: 'de', path: 'leistungen' },
              alternates: { de: { locale: 'de', path: 'leistungen' }, 'x-default': { path: 'leistungen' } },
            },
            {
              params: { locale: 'de', path: 'ueber' },
              alternates: { de: { locale: 'de', path: 'ueber' }, 'x-default': { path: 'about' } },
            },
          ];
        }
      }
      const { application, create } = await boot({
        urlLocales,
        routes: openRoutes((Route) => {
          Route.get('/about', () => 'about');
          Route.localized().fallback(Pages).sitemap();
        }),
      });

      try {
        const urls = (await (await create().request('/sitemap.xml')).text()).split('<url>').slice(1);

        expect(locs(urls.join(''))).toEqual([`${url}/de/leistungen`, `${url}/de/ueber`]);
        expect(links(urls[0]!)).toEqual([`de ${url}/de/leistungen`, `x-default ${url}/leistungen`]);
        expect(links(urls[1]!)).toEqual([]);
      } finally {
        await application.shutdown();
      }
    });
  });

  it('keeps the entries of a route that is no fallback, even on a path another route answers', async () => {
    class Other {
      handle() {
        return 'o';
      }

      sitemap(): SitemapEntries<{ slug: string }> {
        return [{ params: { slug: 'x' } }];
      }
    }
    const { application, create } = await boot({
      routes: openRoutes((Route) => {
        Route.get('/posts/x', () => 'taken');
        Route.get('/posts/:slug', Other).sitemap();
      }),
    });

    try {
      expect(locs(await (await create().request('/sitemap.xml')).text())).toEqual([`${url}/posts/x`]);
    } finally {
      await application.shutdown();
    }
  });
});

describe('/sitemap.xml with the default locale without a prefix', () => {
  const urlLocales: UrlLocales = { supported: ['de', 'en'], unprefixed: 'de', preferred: async () => 'de' };
  const links = (xml: string): string[] =>
    [...xml.matchAll(/<xhtml:link rel="alternate" hreflang="([^"]+)" href="([^"]+)"\/>/g)].map(
      (match) => `${match[1]} ${match[2]}`,
    );
  const sitemapOf = async (routes: RouteDefinitions) => {
    const { application, logger, create } = await boot({ routes, urlLocales });

    try {
      return { xml: await (await create().request('/sitemap.xml')).text(), warnings: logger.warnings };
    } finally {
      await application.shutdown();
    }
  };

  /** The sitemap of `routes`, and who answers a GET of each of `paths`. */
  const sitemapAndAnswers = async (routes: RouteDefinitions, paths: readonly string[]) => {
    const { application, create } = await boot({ routes, urlLocales });

    try {
      const kernel = create();
      const listed = locs(await (await kernel.request('/sitemap.xml')).text());
      const answers = await Promise.all(paths.map(async (path) => (await kernel.request(path)).text()));

      return { listed, answers };
    } finally {
      await application.shutdown();
    }
  };

  it('leaves out the address of an entry whose written path another route answers', async () => {
    state.slugs = [{ params: { slug: '@me' } }];
    const { listed, answers } = await sitemapAndAnswers(
      openRoutes((Route) => {
        Route.get('/:id{[^@./]+}', () => 'id');
        Route.localized().get('/:slug', PostController).name('posts.show').sitemap();
      }),
      ['/%40me', '/en/%40me'],
    );

    expect(answers).toEqual(['id', 'post']);
    expect(listed).toEqual([`${url}/en/%40me`]);
  });

  it('lists the address of an entry whose written path the route itself answers', async () => {
    state.slugs = [{ params: { slug: '100%-off' } }];
    const { listed, answers } = await sitemapAndAnswers(
      openRoutes((Route) => {
        Route.localized().get('/:slug', PostController).name('posts.show').sitemap();
        Route.get('/:page{[^.]+}', () => 'page');
      }),
      ['/100%25-off'],
    );

    expect(answers).toEqual(['post']);
    expect(listed).toEqual([`${url}/100%25-off`, `${url}/en/100%25-off`]);
  });

  it('lists the address of an entry whose value holds a slash, which is written %2F', async () => {
    state.slugs = [{ params: { slug: 'a/b' } }];
    const { listed, answers } = await sitemapAndAnswers(
      openRoutes((Route) => void Route.localized().get('/:slug{.+}', PostController).name('posts.show').sitemap()),
      ['/a%2Fb'],
    );

    expect(answers).toEqual(['post']);
    expect(listed).toEqual([`${url}/a%2Fb`, `${url}/en/a%2Fb`]);
  });

  it('lists the page of the default locale without its prefix, and x-default as that same address', async () => {
    const { xml } = await sitemapOf(
      openRoutes((Route) => void Route.localized().get('/about', AboutController).name('about').sitemap()),
    );

    expect(locs(xml)).toEqual([`${url}/about`, `${url}/en/about`]);
    const set = [`de ${url}/about`, `en ${url}/en/about`, `x-default ${url}/about`];

    for (const entry of xml.split('<url>').slice(1)) expect(links(entry)).toEqual(set);
  });

  it('lists the root of a page whose only parameter is optional, left out', async () => {
    aboutEntries.list = [{ params: {} }];
    const { xml, warnings } = await sitemapOf(
      openRoutes((Route) => void Route.localized().get('/:page?', LocalizedAboutController).name('start').sitemap()),
    );

    expect(locs(xml)).toEqual([`${url}/`, `${url}/en`]);
    expect(warnings).toEqual([]);
  });

  it('builds the address of a page with a parameter and of the root the same way', async () => {
    state.slugs = [{ params: { slug: 'a' } }];
    const { xml } = await sitemapOf(
      openRoutes((Route) => {
        Route.localized().get('/', AboutController).name('home').sitemap();
        Route.localized().get('/features/:slug', PostController).name('features.show').sitemap();
      }),
    );

    expect(locs(xml)).toEqual([`${url}/`, `${url}/en`, `${url}/features/a`, `${url}/en/features/a`]);
    expect(links(xml.split('<url>')[3]!)).toEqual([
      `de ${url}/features/a`,
      `en ${url}/en/features/a`,
      `x-default ${url}/features/a`,
    ]);
  });

  it('lists an entry that names the default locale without a prefix, and its alternates the same way', async () => {
    aboutEntries.list = [
      { params: { locale: 'de' }, alternates: { de: { locale: 'de' }, en: { locale: 'en' }, 'x-default': { locale: 'de' } } },
    ];
    const { xml } = await sitemapOf(
      openRoutes((Route) => void Route.localized().get('/about', LocalizedAboutController).name('about').sitemap()),
    );

    expect(locs(xml)).toEqual([`${url}/about`]);
    expect(links(xml)).toEqual([`de ${url}/about`, `en ${url}/en/about`, `x-default ${url}/about`]);
  });

  it('keeps the prefix of a default-locale page whose address without one would start with a locale: /de/en/x, also as x-default', async () => {
    class Pages {
      handle() {
        return 'page';
      }

      sitemap(): SitemapEntries<{ path: string }> {
        return [{ params: { path: 'en/x' } }, { params: { path: 'x' } }];
      }
    }
    const { xml, warnings } = await sitemapOf(openRoutes((Route) => void Route.localized().fallback(Pages).sitemap()));

    expect(locs(xml)).toEqual([`${url}/de/en/x`, `${url}/en/en/x`, `${url}/x`, `${url}/en/x`]);
    expect(links(xml.split('<url>')[1]!)).toEqual([`de ${url}/de/en/x`, `en ${url}/en/en/x`, `x-default ${url}/de/en/x`]);
    expect(links(xml.split('<url>')[3]!)).toEqual([`de ${url}/x`, `en ${url}/en/x`, `x-default ${url}/x`]);
    expect(warnings).toEqual([]);
  });

  it('keeps the prefix of a page whose first parameter looks like a locale (a user named EN), and only that one', async () => {
    state.slugs = [{ params: { slug: 'EN' } }];
    const { xml } = await sitemapOf(
      openRoutes((Route) => void Route.localized().get('/users/:slug', PostController).name('users').sitemap()),
    );

    // The value is no first segment here: `/users/EN` is a page of the default locale like any other.
    expect(locs(xml)).toEqual([`${url}/users/EN`, `${url}/en/users/EN`]);
    state.slugs = [{ params: { slug: 'a' } }];
    const first = await sitemapOf(
      openRoutes((Route) => void Route.localized().get('/:slug/edit', PostController).name('slug').sitemap()),
    );

    expect(locs(first.xml)).toEqual([`${url}/a/edit`, `${url}/en/a/edit`]);
    state.slugs = [{ params: { slug: 'EN' } }];
    const named = await sitemapOf(
      openRoutes((Route) => void Route.localized().get('/:slug/edit', PostController).name('slug').sitemap()),
    );

    expect(locs(named.xml)).toEqual([`${url}/de/EN/edit`, `${url}/en/EN/edit`]);
    expect(links(named.xml)).toContain(`x-default ${url}/de/EN/edit`);
  });

  it('leaves out the default-locale version and x-default of an entry another route answers, with one warning, and keeps the rest', async () => {
    class Pages {
      handle() {
        return 'page';
      }

      sitemap(): SitemapEntries<{ path: string }> {
        return [{ params: { path: 'free' } }, { params: { path: 'about' } }, { params: { path: 'contact' } }];
      }
    }
    const { xml, warnings } = await sitemapOf(
      openRoutes((Route) => {
        Route.get('/about', () => 'about');
        Route.get('/contact', () => 'contact');
        Route.localized().fallback(Pages).sitemap();
      }),
    );
    const urls = xml.split('<url>').slice(1);

    expect(locs(xml)).toEqual([`${url}/free`, `${url}/en/free`, `${url}/en/about`, `${url}/en/contact`]);
    expect(links(urls[0]!)).toEqual([`de ${url}/free`, `en ${url}/en/free`, `x-default ${url}/free`]);
    expect(links(urls[2]!)).toEqual([`en ${url}/en/about`]);
    expect(links(urls[3]!)).toEqual([`en ${url}/en/contact`]);
    expect(
      warnings.filter((warning) => warning.includes('are left out: another route or the framework answers its address')),
    ).toHaveLength(1);
  });

  it('leaves out the version without a prefix of an ordinary localized page when the framework answers its address, with one warning', async () => {
    state.slugs = [{ params: { slug: 'about' } }, { params: { slug: 'sitemap.xml' } }];
    const { xml, warnings } = await sitemapOf(
      openRoutes((Route) => void Route.localized().get('/:slug', PostController).name('slug').sitemap()),
    );

    expect(locs(xml)).toEqual([`${url}/about`, `${url}/en/about`, `${url}/en/sitemap.xml`]);
    expect(links(xml.split('<url>')[1]!)).toEqual([`de ${url}/about`, `en ${url}/en/about`, `x-default ${url}/about`]);
    expect(links(xml.split('<url>')[3]!)).toEqual([`en ${url}/en/sitemap.xml`]);
    expect(
      warnings.filter((warning) => warning.includes('are left out: another route or the framework answers its address')),
    ).toHaveLength(1);
  });

  it('leaves out the version without a prefix of a page an earlier route answers, and keeps the versions with a prefix', async () => {
    state.slugs = [{ params: { slug: 'foo' } }];
    const routes = openRoutes((Route) => {
      Route.get('/:username{[a-z]+}', () => 'user');
      Route.localized().get('/:slug', PostController).name('slug').sitemap();
    });
    const { xml, warnings } = await sitemapOf(routes);

    expect(locs(xml)).toEqual([`${url}/en/foo`]);
    expect(links(xml)).toEqual([`en ${url}/en/foo`]);
    expect(
      warnings.filter((warning) => warning.includes('are left out: another route or the framework answers its address')),
    ).toHaveLength(1);
    // Without the mode the same routes are listed as they were: the prefix on every version, x-default without one.
    const { application, create } = await boot({ routes, urlLocales: { ...urlLocales, unprefixed: undefined } });

    try {
      const plain = await (await create().request('/sitemap.xml')).text();

      expect(locs(plain)).toEqual([`${url}/de/foo`, `${url}/en/foo`]);
      expect(links(plain.split('<url>')[1]!)).toEqual([`de ${url}/de/foo`, `en ${url}/en/foo`, `x-default ${url}/foo`]);
    } finally {
      await application.shutdown();
    }
  });

  it('is unchanged without the mode: the prefix on every version, x-default without one', async () => {
    const { application, create } = await boot({
      routes: openRoutes((Route) => void Route.localized().get('/about', AboutController).name('about').sitemap()),
      urlLocales: { ...urlLocales, unprefixed: undefined },
    });

    try {
      const xml = await (await create().request('/sitemap.xml')).text();

      expect(locs(xml)).toEqual([`${url}/de/about`, `${url}/en/about`]);
      expect(links(xml.split('<url>')[1]!)).toEqual([`de ${url}/de/about`, `en ${url}/en/about`, `x-default ${url}/about`]);
    } finally {
      await application.shutdown();
    }
  });
});

describe.each(SINK_FAILURES)('/sitemap.xml with a log sink that %s', (failure) => {
  it('leaves out an invalid entry and makes the file again from the new entries after the cache expires, though the warning cannot be written', async () => {
    state.slugs = [{ params: { slug: '../admin' } }, { params: { slug: 'ok' } }];
    const rejections = collectUnhandledRejections();
    const logger = failingLogger(failure);
    const { application, create, clock } = await boot({ routes: marked, logger });

    try {
      const kernel = create();
      const response = await kernel.request('/sitemap.xml');

      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toBe('application/xml; charset=utf-8');
      expect(locs(await response.text())).toEqual([`${url}/about`, `${url}/posts/ok`]);
      expect(logger.calls.warn).toHaveLength(1);
      expect(logger.calls.warn[0]).toContain('/posts/:slug');
      state.slugs = [{ params: { slug: '../admin' } }, { params: { slug: 'next' } }];
      clock.travel({ milliseconds: SITEMAP_CACHE_MS });
      const again = await kernel.request('/sitemap.xml');

      expect(again.status).toBe(200);
      expect(locs(await again.text())).toEqual([`${url}/about`, `${url}/posts/next`]);
      await settle();
      expect(rejections).toEqual([]);
    } finally {
      await application.shutdown();
    }
  });

  it('keeps a sitemap whose entry another route answers, though the warning cannot be written', async () => {
    class PageController {
      handle() {
        return 'page';
      }

      sitemap(): SitemapEntries<{ path: string }> {
        return [{ params: { path: 'about' } }, { params: { path: 'free' } }];
      }
    }
    const rejections = collectUnhandledRejections();
    const logger = failingLogger(failure);
    const { application, create } = await boot({
      routes: openRoutes((Route) => {
        Route.get('/about', () => 'about');
        Route.fallback(PageController).sitemap();
      }),
      logger,
    });

    try {
      const response = await create().request('/sitemap.xml');

      expect(response.status).toBe(200);
      expect(locs(await response.text())).toEqual([`${url}/free`]);
      expect(logger.calls.warn.filter((line) => line.includes('is answered by another route or the framework'))).toHaveLength(1);
      await settle();
      expect(rejections).toEqual([]);
    } finally {
      await application.shutdown();
    }
  });
});

describe('/sitemap.xml with a log sink that throws only on its first warning', () => {
  it('writes the warning about an invalid entry when the file is made again', async () => {
    state.slugs = [{ params: { slug: '../admin' } }, { params: { slug: 'ok' } }];
    const written: string[] = [];
    let asked = 0;
    const logger = {
      debug() {},
      info() {},
      warn: (message: string) => {
        if (++asked === 1) throw new Error('log sink down');
        written.push(message);
      },
      error() {},
      child: () => logger,
    } as unknown as Logger;
    const { application, create, clock } = await boot({ routes: marked, logger });

    try {
      const kernel = create();

      expect((await kernel.request('/sitemap.xml')).status).toBe(200);
      expect(written).toEqual([]);
      clock.travel({ milliseconds: SITEMAP_CACHE_MS });
      expect((await kernel.request('/sitemap.xml')).status).toBe(200);
      expect(written).toHaveLength(1);
      expect(written[0]).toContain('/posts/:slug');
      clock.travel({ milliseconds: SITEMAP_CACHE_MS });
      await kernel.request('/sitemap.xml');
      expect(written).toHaveLength(1);
    } finally {
      await application.shutdown();
    }
  });
});

describe('/sitemap.xml with a log sink that throws only on its first warning, for each warning made once', () => {
  class Pages {
    handle() {
      return 'page';
    }

    sitemap(): SitemapEntries<{ path: string }> {
      return [{ params: { path: 'free' } }, { params: { path: 'about' } }];
    }
  }
  class WithAlternates {
    handle() {
      return 'page';
    }

    sitemap(): SitemapEntries<{ path: string }> {
      return [{ params: { path: 'free' }, alternates: { en: { path: 'free' }, de: { path: 'about' } } }];
    }
  }
  const de: UrlLocales = { supported: ['de', 'en'], unprefixed: undefined, preferred: async () => 'de' };
  const cases: { name: string; part: string; urlLocales?: UrlLocales; routes: () => RouteDefinitions; slugs?: string[] }[] = [
    {
      name: 'the alternates of an entry that name a path another route answers',
      part: 'The alternates of a sitemap entry',
      routes: () =>
        openRoutes((Route) => {
          Route.get('/about', () => 'about');
          Route.fallback(WithAlternates).sitemap();
        }),
    },
    {
      name: 'the version without a prefix that another route answers',
      part: 'are left out: another route or the framework answers its address',
      urlLocales: { supported: ['de', 'en'], unprefixed: 'de', preferred: async () => 'de' },
      slugs: ['about', 'sitemap.xml'],
      routes: () => openRoutes((Route) => void Route.localized().get('/:slug', PostController).name('slug').sitemap()),
    },
    {
      name: 'the x-default whose address without a locale another route answers',
      part: 'The x-default of a sitemap entry',
      urlLocales: de,
      routes: () =>
        openRoutes((Route) => {
          Route.get('/about', () => 'about');
          Route.localized().fallback(Pages).sitemap();
        }),
    },
    {
      name: 'an entry that another route answers',
      part: 'is answered by another route or the framework',
      routes: () =>
        openRoutes((Route) => {
          Route.get('/about', () => 'about');
          Route.fallback(Pages).sitemap();
        }),
    },
  ];

  it.each(cases)('writes the warning about $name when the file is made again', async ({ part, urlLocales, routes, slugs }) => {
    if (slugs) state.slugs = slugs.map((slug) => ({ params: { slug } }));
    const written: string[] = [];
    let asked = 0;
    const logger = {
      debug() {},
      info() {},
      warn: (message: string) => {
        if (++asked === 1) throw new Error('log sink down');
        written.push(message);
      },
      error() {},
      child: () => logger,
    } as unknown as Logger;
    const { application, create, clock } = await boot({ routes: routes(), logger, ...(urlLocales ? { urlLocales } : {}) });
    const mine = () => written.filter((line) => line.includes(part));

    try {
      const kernel = create();

      expect((await kernel.request('/sitemap.xml')).status).toBe(200);
      expect(mine()).toEqual([]);
      clock.travel({ milliseconds: SITEMAP_CACHE_MS });
      expect((await kernel.request('/sitemap.xml')).status).toBe(200);
      expect(mine()).toHaveLength(1);
      clock.travel({ milliseconds: SITEMAP_CACHE_MS });
      await kernel.request('/sitemap.xml');
      expect(mine()).toHaveLength(1);
    } finally {
      await application.shutdown();
    }
  });
});
