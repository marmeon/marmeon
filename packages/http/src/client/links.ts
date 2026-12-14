/**
 * Link behaviour every adapter shares: which clicks become client-side visits, and when a link prefetches.
 */

/** The parts of a click a link looks at (a DOM `MouseEvent`, or a UI framework's wrapper of one). */
export interface LinkClick {
  readonly button: number;
  readonly metaKey: boolean;
  readonly ctrlKey: boolean;
  readonly shiftKey: boolean;
  readonly altKey: boolean;
  readonly defaultPrevented: boolean;
}

/**
 * The URL to visit client-side for a click on a link to `href` (absolute, as the browser resolved it, so a path of dot segments
 * and slashes stays on this site) — or undefined when the
 * browser handles the click itself: not a plain left click (a new tab, a download), another `target`, another site,
 * or a handler prevented it.
 */
export function visitUrlOf(
  click: LinkClick,
  href: string,
  target: string | null | undefined,
  location: Pick<Location, 'href' | 'origin'> = window.location,
): string | undefined {
  if (click.defaultPrevented || click.button !== 0) return undefined;
  if (click.metaKey || click.ctrlKey || click.shiftKey || click.altKey) return undefined;
  if (target && target !== '_self') return undefined;
  const url = new URL(href, location.href);

  if (url.origin !== location.origin) return undefined;

  // Absolute: the URL as the browser resolved it (`/.//host/x` stays on this site), never a bare path that starts with two slashes.
  return url.href;
}

/**
 * When a link fetches its page ahead: on `hover` (and when pressed — touch screens have no hover), on `mount`, or in
 * `viewport` (half in view for 250 ms, a few at a time).
 */
export type PrefetchTrigger = 'hover' | 'mount' | 'viewport';

/** A link's `prefetch` option: `true` is `'hover'`. */
export type PrefetchSetting = boolean | PrefetchTrigger | readonly PrefetchTrigger[] | undefined;

/** How long a prefetched page is used by default: 30 s. */
export const DEFAULT_PREFETCH_CACHE_FOR_MS = 30_000;

/** How long the pointer rests on a link before it prefetches (75 ms): passing over it does not. */
export const HOVER_PREFETCH_DELAY_MS = 75;

const NONE: ReadonlySet<PrefetchTrigger> = new Set();

/** The triggers of a `prefetch` setting. */
export function prefetchTriggers(prefetch: PrefetchSetting): ReadonlySet<PrefetchTrigger> {
  if (prefetch === undefined || prefetch === false) return NONE;
  if (prefetch === true) return new Set(['hover']);

  return new Set(typeof prefetch === 'string' ? [prefetch] : prefetch);
}

/** The same-origin path a link prefetches (`/users/2?tab=links`) — undefined for another site, which is never prefetched. */
export function prefetchUrlOf(href: string, location: Pick<Location, 'href' | 'origin'> = window.location): string | undefined {
  const url = new URL(href, location.href);

  return url.origin === location.origin ? url.pathname + url.search : undefined;
}

/** What `activeMatch` holds: a route name or prefix, or one with path parameters the page's route must carry. */
type ActiveMatchPattern =
  | string
  | { readonly name: string; readonly params?: Readonly<Record<string, string | number>> | undefined };

/**
 * Whether a link to `href` points at the page on screen — `aria-current="page"` and `data-current`: the same URL, path and
 * query (in any order; the fragment aside) — a sort link is current for its own order only. With `activeMatch`, also when the
 * route that answered the page (`PageObject.route`) matches one of the patterns: a name (`user-profile.people` — the list,
 * whatever it is filtered by), or a prefix of names (`user-profile.*` — every route whose name starts with `user-profile.`).
 * A pattern `{ name, params }` also needs every named path parameter equal to the page's `routeParams`, compared as text.
 */
export function isCurrentLink(
  page: {
    readonly url: string;
    readonly route?: string | undefined;
    readonly routeParams?: Readonly<Record<string, string>> | undefined;
  },
  href: string,
  activeMatch?: ActiveMatchPattern | readonly ActiveMatchPattern[],
): boolean {
  if (activeMatch !== undefined && page.route !== undefined) {
    const patterns: readonly ActiveMatchPattern[] = Array.isArray(activeMatch)
      ? activeMatch
      : [activeMatch as ActiveMatchPattern];

    if (patterns.some((pattern) => matchesPattern(pattern, page.route!, page.routeParams))) return true;
  }

  const base = 'http://marmeon.invalid';
  let link: URL;
  let current: URL;

  try {
    link = new URL(href, new URL(page.url, base));
    current = new URL(page.url, base);
  } catch {
    return false;
  }

  if (link.origin !== current.origin || link.pathname !== current.pathname) return false;
  const query = (url: URL) =>
    [...url.searchParams]
      .map(([key, value]) => `${key}=${value}`)
      .sort()
      .join('&');

  return query(link) === query(current);
}

/** `user-profile.*` matches `user-profile.show` (and deeper), a plain name only itself, `*` every name. */
export function matchesRouteName(pattern: string, name: string): boolean {
  if (pattern === '*') return true;
  if (pattern.endsWith('.*')) return name.startsWith(pattern.slice(0, -1));

  return pattern === name;
}

/** A pattern of `activeMatch` against the page's route; whatever is not a pattern (a JS caller's value) matches nothing. */
function matchesPattern(
  pattern: ActiveMatchPattern | null | undefined,
  route: string,
  routeParams: Readonly<Record<string, string>> | undefined,
): boolean {
  if (typeof pattern === 'string') return matchesRouteName(pattern, route);
  if (typeof pattern !== 'object' || pattern === null || typeof pattern.name !== 'string') return false;
  if (!matchesRouteName(pattern.name, route)) return false;
  if (pattern.params === undefined || pattern.params === null) return true;
  if (typeof pattern.params !== 'object') return false;

  // A value that is `undefined` names no constraint (`{ user: maybeId }`); any other value that is no text or number never matches.
  // A page without the parameter never matches either: the link is just not current. `hasOwn` keeps inherited keys out as defence in depth.
  return Object.entries(pattern.params).every(
    ([key, value]) =>
      value === undefined ||
      ((typeof value === 'string' || typeof value === 'number') &&
        routeParams !== undefined &&
        Object.hasOwn(routeParams, key) &&
        routeParams[key] === String(value)),
  );
}
