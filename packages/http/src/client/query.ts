/**
 * The query of the page on screen as links and islands need it: its defaults filled in, a URL without them. The state that
 * follows and changes it (`QueryState`) is `query-state.ts`.
 */
import { toSearchParams } from '@marmeon/router/url';
import type { Query } from '../page.ts';
import type { PageObject } from '../protocol.ts';

/** The page's query with its defaults filled in — what its controller saw as `ctx.query`. */
export function pageQueryOf(page: Pick<PageObject, 'query' | 'queryDefaults'>): Record<string, unknown> {
  return { ...page.queryDefaults, ...page.query };
}

/**
 * `values` without the fields that are just their default (and without `undefined`) — what a URL needs to carry. A default that
 * `named` (the page's query, which has no defaults otherwise) holds stays: the server keeps it because naming it means something.
 */
export function withoutDefaults(
  values: Readonly<Record<string, unknown>>,
  defaults: Readonly<Record<string, unknown>> = {},
  named: Readonly<Record<string, unknown>> = {},
): Query {
  const query: Record<string, unknown> = {};

  for (const [key, value] of Object.entries(values)) {
    if (value === undefined || value === null) continue;
    if (
      Object.hasOwn(defaults, key) &&
      same(value, defaults[key]) &&
      !(Object.hasOwn(named, key) && same(named[key], defaults[key]))
    )
      continue;
    query[key] = value;
  }

  return query as Query;
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** A page as a URL builder needs it. Of `query` only an object counts, for the defaults it names. */
type UrlPage = Pick<PageObject, 'url' | 'queryDefaults'> & { readonly query?: unknown };

const namedBy = (page: UrlPage) => (typeof page.query === 'object' && page.query !== null ? (page.query as Query) : {});

/**
 * The URL of the page on screen with `values` as its query (values as `String()`, lists as repeated keys). Defaults are left
 * out; one that `page.query` holds stays.
 */
export function queryUrl(page: UrlPage, values: Readonly<Record<string, unknown>>): string {
  const pathname = new URL(page.url, 'http://marmeon.invalid').pathname;
  const search = toSearchParams(withoutDefaults(values, page.queryDefaults, namedBy(page))).toString();

  return search ? `${pathname}?${search}` : pathname;
}

/**
 * The query of a link to `url` (built without a query): for the page on screen — the same path — without the fields
 * that are just its defaults (`<Link query={{ ...query, sort: '-name' }}>` writes no `q=`) — a default that `page.query`
 * holds stays; for any other page as given.
 */
export function linkQuery(page: UrlPage, url: string, query: Query): Query {
  if (!page.queryDefaults) return query;
  const base = 'http://marmeon.invalid';

  return new URL(url, base).pathname === new URL(page.url, base).pathname
    ? withoutDefaults(query, page.queryDefaults, namedBy(page))
    : query;
}
