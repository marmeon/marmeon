import { Clock, type Container, type Logger } from '@marmeon/core';
import { guardedLog, withCode } from '@marmeon/core/internal';
import { addsOf, fillPath, localeAddress, sizedResponse, tokenizePattern } from '@marmeon/router/internal';
import type { Router, RouteDefinition } from '@marmeon/router';
import { matchesPath } from '@marmeon/router/url';
import type { SitemapEntries, SitemapEntry } from '@marmeon/router';

/** The most URLs one sitemap file may list (the protocol's limit); the rest is cut off with a warning. */
export const SITEMAP_LIMIT_URLS = 50_000;

/** How long `/sitemap.xml` answers with the file it made last: the endpoint is open, and an entry hook reads the database. */
export const SITEMAP_CACHE_MS = 300_000;

/** How long a failed run keeps the hook from being called again: requests in it get the last good file, or a 503. */
export const SITEMAP_FAILURE_MS = 30_000;

/** The sitemap and robots.txt, answered by the kernel behind the global middleware only (no session, no cookie). */
export interface SitemapEndpoints {
  sitemap(): Promise<Response>;
  robots(): Response;
}

/** Whether the path has parameters of its own: the `/:locale` of a localized route is the framework's, not the hook's. */
const hasParameters = (route: RouteDefinition): boolean =>
  tokenizePattern(route.localized ? route.path.replace(/^\/:locale/, '') : route.path).some((token) => 'name' in token);

const hookOf = (route: RouteDefinition): boolean =>
  typeof (route.action as { prototype?: { sitemap?: unknown } }).prototype?.sitemap === 'function';

/**
 * The routes marked with `.sitemap()`, after the start checks only the loaded routes cannot make: `APP_URL` is the only source of
 * the host in a `<loc>` (never the request's `Host`), and no middleware of a group may sign a user in. `path` masks secrets in
 * the paths the message names.
 */
export function sitemapRoutes(
  router: Router,
  appUrl: string | undefined,
  path: (route: { path: string }) => string = (route) => route.path,
): readonly RouteDefinition[] {
  const marked = router.routes.filter((route) => route.inSitemap);

  if (marked.length === 0) return marked;
  const first = marked[0]!;

  if (!appUrl || !URL.canParse(appUrl) || !/^https?:$/.test(new URL(appUrl).protocol)) {
    throw new Error(
      withCode(
        'H10',
        `sitemap() on ${first.methods.join('|')} ${path(first)} needs APP_URL, the address the sitemap writes into every <loc>: ${appUrl ? `[${appUrl}] is no http or https URL` : 'it is not set'}. See docs/seo.md#sitemap-and-robotstxt.`,
      ),
    );
  }

  for (const route of marked) {
    if (router.middlewareFor(route).some((middleware) => addsOf(middleware).includes('user'))) {
      throw new TypeError(
        withCode(
          'H10',
          `sitemap() on ${route.methods.join('|')} ${path(route)}: a sitemap lists pages anyone can open, and a middleware of this route's group adds the signed-in user. See docs/seo.md#sitemap-and-robotstxt.`,
        ),
      );
    }
  }

  return marked;
}

/** `YYYY-MM-DD` of a date, in UTC; undefined for one that is no point in time. */
function day(date: Date | undefined): string | undefined {
  return date instanceof Date && !Number.isNaN(date.getTime()) ? date.toISOString().slice(0, 10) : undefined;
}

const XML_ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' };
const escapeXml = (text: string): string => text.replace(/[&<>"']/g, (char) => XML_ESCAPES[char]!);

/** A language tag as hreflang takes it (`de`, `zh-Hant-TW`, `es-419`, `x-default`: language, script, region): nothing that could leave the attribute it is written into. */
const HREFLANG = /^(?:x-default|[A-Za-z]{2,3}(?:-[A-Za-z]{4})?(?:-(?:[A-Za-z]{2}|[0-9]{3}))?)$/;

type Entries = SitemapEntries<Record<string, string | number>>;

/**
 * The sitemap and robots.txt of `routes`; their URLs begin with `appUrl`. A localized route is listed once per entry and locale
 * (`locales`, each in its URL spelling), every `<url>` naming all of its language versions and the address without a locale as
 * `x-default`; an entry that names its `locale` is that language's `<url>` alone, with the `alternates` it gives. With an `unprefixed`
 * locale its page has no prefix (`/about`), and `x-default` is that same address; a page of it whose address without a prefix
 * would start with a locale keeps its prefix (`/de/en/x`). `claimed` says whether another route, a package or the framework answers a decoded path in the route's place
 * (a fallback's entry on such a path is left out, with one warning per route). `claimedAddress` says the same of the address without a prefix of
 * any localized route, a page that is not a fallback's included: that version, and `x-default`, are left out then.
 */
export function createSitemapEndpoints(
  routes: readonly RouteDefinition[],
  container: Container,
  {
    appUrl,
    locales = [],
    unprefixed: modeOf,
    claimed,
    claimedAddress,
    logger,
    report,
  }: {
    appUrl: string;
    locales?: readonly string[];
    unprefixed?: () => string | undefined;
    claimed?: (route: RouteDefinition, path: string) => boolean;
    claimedAddress?: (route: RouteDefinition, path: string) => boolean;
    logger: Pick<Logger, 'warn'>;
    report: (error: unknown) => void;
  },
): SitemapEndpoints {
  const clock = container.has(Clock) ? container.make(Clock) : { now: () => Date.now() };
  /** Whether the sink took the line (see `guardedLog`): a warning made once is marked done only then. */
  const warn = (message: string): boolean => guardedLog(() => logger.warn(message));
  /** The routes already warned about, once each: the file is made every five minutes, a line each time would be noise. */
  const warned = new Set<RouteDefinition>();
  const warnOnce = (route: RouteDefinition, message: string): void => {
    if (warned.has(route)) return;
    warned.add(route);
    if (!warn(message)) warned.delete(route);
  };
  /** The same for the `alternates` of an entry, apart from the warnings about the entry's parameters. */
  const warnedAlternates = new Set<RouteDefinition>();
  const warnAlternatesOnce = (route: RouteDefinition, message: string): void => {
    if (warnedAlternates.has(route)) return;
    warnedAlternates.add(route);
    if (!warn(message)) warnedAlternates.delete(route);
  };
  /** The locale without a prefix, read when each file is made: the app may turn the mode on after the server was made. */
  let unprefixed: string | undefined;
  const warnedDefault = new Set<RouteDefinition>();
  const warnedClaimed = new Set<RouteDefinition>();
  let truncated = false;

  /**
   * The `<xhtml:link>`s for the `alternates` of an entry. Every address is built like the `<loc>`: `APP_URL`, `fillPath` and the
   * route's own pattern. On a localized route a value with `locale` is that language's page; one without is the address
   * without a locale for `x-default`, and the key's own language for any other key. One bad key or value drops all of the
   * entry's links.
   */
  function alternatesOf(route: RouteDefinition, name: string, alternates: Readonly<Record<string, unknown>>): string {
    try {
      const links = Object.entries(alternates).map(([language, params]) => {
        if (!HREFLANG.test(language)) throw new Error('the key is no language tag');
        if (typeof params !== 'object' || params === null) throw new Error('the value is no parameters object');
        let pattern = route.path;
        let filled = params as Record<string, string | number>;
        let path: string | undefined;

        if (route.localized) {
          const own = (params as Record<string, unknown>).locale;

          // The app's locales only: a value never chooses a prefix of its own.
          // Any key but `x-default` is its own locale: a value naming another one contradicts its key.
          if (language !== 'x-default' && own !== undefined && own !== language)
            throw new Error('the locale differs from the key');
          const locale = language === 'x-default' ? own : language;

          if (locale !== undefined && (typeof locale !== 'string' || !locales.includes(locale)))
            throw new Error('the locale is not a supported one');
          // The address of the locale without a prefix (and of no locale, `x-default`) is the pattern without `/:locale`.
          const address = localeAddress(name, route.path, filled, locale as string | undefined, unprefixed, locales);

          path = address.path;
          pattern = address.pattern;
        }

        path ??= fillPath(name, pattern, filled).path;
        if (!matchesPath(pattern, decodeURIComponent(path))) throw new Error('the path does not match the route');
        if (claimed?.(route, decodeURIComponent(path))) throw new Error('another route answers the path');

        return `<xhtml:link rel="alternate" hreflang="${escapeXml(language)}" href="${escapeXml(new URL(path, appUrl).href)}"/>`;
      });

      return links.join('');
    } catch {
      warnAlternatesOnce(
        route,
        `The alternates of a sitemap entry of ${route.methods.join('|')} ${route.path} are left out: a key is no language tag (de, en-GB, x-default), or a value names no page of the route (or a locale other than its key's), or one that another route or the framework answers. See docs/seo.md#sitemap-and-robotstxt.`,
      );

      return '';
    }
  }

  /**
   * For a localized route without parameters of its own whose hook names some entries by `locale` and others not: the locales
   * the named ones list, by every entry of the route. These entries all carry the full automatic set of links.
   */
  const takenOver = new WeakMap<object, ReadonlySet<unknown>>();

  async function* entriesOf(route: RouteDefinition): AsyncGenerator<SitemapEntry<Record<string, string | number>>> {
    // Its own scope: a controller built for the sitemap shares nothing with a request.
    const scope = container.createScope();

    if (!hookOf(route)) {
      if (hasParameters(route)) return;
      yield { params: {} };

      return;
    }

    const controller = scope.make(route.action as unknown as new () => { sitemap(): Entries }) as { sitemap(): Entries };
    const entries = await controller.sitemap();

    if (hasParameters(route)) {
      yield* entries;

      return;
    }

    // A page without parameters is one entry; its hook only says when it changed. On a localized route an entry that names its
    // `locale` is that language's page and passes through, one per language (the latest date): it replaces the generated entry
    // for its language, and when the hook has entries without `locale` too, every entry carries the same links.
    let latest: Date | undefined;
    let plain = false;
    const dateOf = (entry: SitemapEntry<Record<string, string | number>>): Date | undefined => {
      const date = entry?.lastModified;

      return date instanceof Date && !Number.isNaN(date.getTime()) ? date : undefined;
    };
    const named = new Map<unknown, SitemapEntry<Record<string, string | number>>>();

    for await (const entry of entries) {
      const locale = route.localized ? (entry?.params as Record<string, unknown> | undefined)?.locale : undefined;
      const date = dateOf(entry);

      if (locale !== undefined) {
        const kept = named.get(locale);
        const keptDate = kept && dateOf(kept);

        if (!kept || (date && (!keptDate || date > keptDate))) named.set(locale, entry);
        continue;
      }

      plain = true;
      if (date && (!latest || date > latest)) latest = date;
    }

    if (plain) for (const entry of named.values()) takenOver.set(entry, new Set(named.keys()));
    yield* named.values();
    if (!plain && named.size > 0) return;
    const generated: SitemapEntry<Record<string, string | number>> = { params: {}, ...(latest ? { lastModified: latest } : {}) };

    if (named.size > 0) takenOver.set(generated, new Set(named.keys()));
    yield generated;
  }

  async function build(): Promise<string> {
    unprefixed = modeOf?.();
    const lines: string[] = [];
    let count = 0;
    let localizedSeen = false;

    truncated = false;
    collect: for (const route of routes) {
      const name = route.routeName ?? route.path;

      for await (const entry of entriesOf(route)) {
        // An entry of a localized route that names its `locale` is that language's page alone, with the versions it lists itself.
        const ownLocale = route.localized ? (entry.params as Record<string, unknown>).locale : undefined;

        if (ownLocale !== undefined && (typeof ownLocale !== 'string' || !locales.includes(ownLocale))) {
          warnOnce(
            route,
            `A sitemap entry of ${route.methods.join('|')} ${route.path} names a locale the app does not support, so it is left out. See docs/seo.md#sitemap-and-robotstxt.`,
          );
          continue;
        }

        // Otherwise a localized route's hook names the page, not its language: one `<url>` for each of the app's locales.
        const taken = takenOver.get(entry);
        // The links name every language the route lists when the entry is generated, or when the hook also has entries without a locale.
        const automatic = route.localized && (ownLocale === undefined || taken !== undefined);
        const versions = route.localized ? (automatic ? locales : [ownLocale as string]) : [undefined];
        const wanted = versions.filter((locale) => (ownLocale !== undefined ? locale === ownLocale : !taken?.has(locale)));

        if (wanted.length === 0) continue;
        let paths: string[];
        // Whether a version is the page of the locale without a prefix at its bare address (`/about`), not at the prefix it keeps for a path that starts with a locale.
        let bare: boolean[];
        let defaultPath: string | undefined;

        try {
          const params = entry.params as Record<string, string | number>;
          const addresses = versions.map((locale) =>
            route.localized
              ? localeAddress(name, route.path, params, locale, unprefixed, locales)
              : { ...fillPath(name, route.path, params), pattern: route.path },
          );

          paths = addresses.map(({ path, pattern }) => {
            // Matched as the server matches a request: decoded, so `..%2Fadmin` (a segment with a slash) and a value the
            // constraint refuses are no page.
            if (!matchesPath(pattern, decodeURIComponent(path))) throw new Error('the path does not match the route');

            return path;
          });
          bare = addresses.map(
            ({ pattern }, index) => unprefixed !== undefined && versions[index] === unprefixed && pattern !== route.path,
          );
          if (automatic) defaultPath = localeAddress(name, route.path, params, undefined, unprefixed, locales).path;
        } catch {
          warnOnce(
            route,
            `The sitemap entries of ${route.methods.join('|')} ${route.path} include parameters that name no page of the route (a missing one, a dot segment, one its constraint refuses); they are left out.`,
          );
          continue;
        }

        // The page of the locale without a prefix, at an address another route or the framework answers: it is not served there, so the version
        // and the `x-default` that names it are left out — the other versions stand.
        const addressClaimed = claimedAddress ?? claimed;
        const lost = addressClaimed
          ? bare.flatMap((isBare, index) =>
              isBare && addressClaimed(route, decodeURIComponent(paths[index]!)) ? [versions[index]] : [],
            )
          : [];

        if (lost.length > 0 && !warnedDefault.has(route)) {
          warnedDefault.add(route);
          if (
            !warn(
              `The version in the default locale without a prefix [${unprefixed}] and its x-default, if any, of a sitemap entry of ${route.methods.join('|')} ${route.path} are left out: another route or the framework answers its address. See docs/seo.md#sitemap-and-robotstxt.`,
            )
          )
            warnedDefault.delete(route);
        }

        const listed = wanted.filter((locale) => !lost.includes(locale));

        if (listed.length === 0) continue;
        // A fallback's entry on a path another route answers is no page of the fallback: the server never gives it that request.
        if (claimed && paths.some((path, index) => !lost.includes(versions[index]) && claimed(route, decodeURIComponent(path)))) {
          if (!warnedClaimed.has(route)) {
            warnedClaimed.add(route);
            if (
              !warn(
                `A sitemap entry of ${route.methods.join('|')} ${route.path} is answered by another route or the framework, so it is left out. See docs/seo.md#sitemap-and-robotstxt.`,
              )
            )
              warnedClaimed.delete(route);
          }

          continue;
        }

        // The limit counts URLs, each locale one: an entry that does not fit whole is left out, so no `<url>` names a version that is missing.
        if (count + listed.length > SITEMAP_LIMIT_URLS) {
          if (!truncated)
            warn(
              withCode(
                'H10',
                `The sitemap lists ${SITEMAP_LIMIT_URLS} URLs, the most one file may hold: the rest is left out. See docs/seo.md#sitemap-and-robotstxt.`,
              ),
            );
          truncated = true;
          break collect;
        }

        const lastmod = day(entry.lastModified);
        let alternates = '';

        if (automatic) {
          // The address without a locale is `x-default` only where the route itself answers it: a path another route takes would send the visitor elsewhere.
          const defaultTaken =
            lost.length > 0 || (defaultPath !== undefined && claimed?.(route, decodeURIComponent(defaultPath)) === true);

          if (defaultTaken && lost.length === 0 && !warnedDefault.has(route)) {
            warnedDefault.add(route);
            if (
              !warn(
                `The x-default of a sitemap entry of ${route.methods.join('|')} ${route.path} is left out: another route or the framework answers the address without a locale. See docs/seo.md#sitemap-and-robotstxt.`,
              )
            )
              warnedDefault.delete(route);
          }

          alternates = [
            ...versions.flatMap((locale, index) => (lost.includes(locale) ? [] : [[locale!, paths[index]!] as const])),
            ...(defaultTaken ? [] : [['x-default', defaultPath!] as const]),
          ]
            .map(
              ([language, path]) =>
                `<xhtml:link rel="alternate" hreflang="${escapeXml(language)}" href="${escapeXml(new URL(path, appUrl).href)}"/>`,
            )
            .join('');
          if (entry.alternates !== undefined)
            warnAlternatesOnce(
              route,
              `The sitemap entries of ${route.methods.join('|')} ${route.path} name alternates, which are ignored: this route lists a page in every language, with its versions derived from the locales. Give every entry a locale to list its versions yourself. See docs/seo.md#sitemap-and-robotstxt.`,
            );
        } else if (entry.alternates !== undefined) {
          alternates = alternatesOf(route, name, entry.alternates);
        }

        if (alternates) localizedSeen = true;
        const emitted = paths.filter((_, index) => listed.includes(versions[index]));

        for (const path of emitted) {
          lines.push(
            `  <url><loc>${escapeXml(new URL(path, appUrl).href)}</loc>${lastmod ? `<lastmod>${lastmod}</lastmod>` : ''}${alternates}</url>`,
          );
        }

        count += emitted.length;
      }
    }

    return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"${localizedSeen ? ' xmlns:xhtml="http://www.w3.org/1999/xhtml"' : ''}>\n${lines.join('\n')}${lines.length > 0 ? '\n' : ''}</urlset>\n`;
  }

  // Requests that come while the file is made share the run, and for five minutes afterwards its result. A run that fails is
  // reported once, and for SITEMAP_FAILURE_MS the hook is not called again: the last good file is served meanwhile, else a 503.
  let running: Promise<string | undefined> | undefined;
  let last: { xml: string; at: number } | undefined;
  let failedAt: number | undefined;
  const xml = (): string | undefined | Promise<string | undefined> => {
    const now = clock.now();

    if (last && now - last.at < SITEMAP_CACHE_MS) return last.xml;
    if (failedAt !== undefined && now - failedAt < SITEMAP_FAILURE_MS) return last?.xml;
    running ??= build()
      .then(
        (result) => {
          last = { xml: result, at: clock.now() };
          failedAt = undefined;

          return result;
        },
        (error: unknown) => {
          failedAt = clock.now();
          try {
            report(error);
          } catch {
            // Reporting must not change the answer.
          }

          return last?.xml;
        },
      )
      .finally(() => {
        running = undefined;
      });

    return running;
  };

  const sitemapUrl = new URL('/sitemap.xml', appUrl).href;

  return {
    sitemap: async () => {
      const body = await xml();

      if (body === undefined) {
        const wait = Math.max(1, Math.ceil((SITEMAP_FAILURE_MS - (clock.now() - (failedAt ?? 0))) / 1000));

        return sizedResponse('Service Unavailable', {
          status: 503,
          headers: { 'retry-after': String(wait), 'cache-control': 'no-store', 'content-type': 'text/plain; charset=utf-8' },
        });
      }

      return sizedResponse(body, {
        headers: {
          'content-type': 'application/xml; charset=utf-8',
          'cache-control': `public, max-age=${SITEMAP_CACHE_MS / 1000}`,
        },
      });
    },
    robots: () =>
      sizedResponse(`User-agent: *\nDisallow: /_marmeon/\n\nSitemap: ${sitemapUrl}\n`, {
        headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': `public, max-age=${SITEMAP_CACHE_MS / 1000}` },
      }),
  };
}
