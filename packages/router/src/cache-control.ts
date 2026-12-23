import { editableResponse } from './response.ts';

/** Directives that let a shared cache store an answer or keep it fresh for others. */
const SHARED = new Set(['public', 's-maxage', 'proxy-revalidate']);

/** Headers a CDN or proxy obeys in place of `Cache-Control`. */
const CDN_HEADERS: readonly string[] = ['cdn-cache-control', 'surrogate-control'];

/**
 * Whether `name`, in any casing, is `CDN-Cache-Control` or `Surrogate-Control`, which a CDN obeys in place of `Cache-Control`.
 * Every place that removes such headers asks here.
 * @internal
 */
export function isCdnHeader(name: string): boolean {
  return CDN_HEADERS.includes(name.toLowerCase());
}

/** Removes the headers {@link isCdnHeader} names. */
function dropCdnHeaders(headers: Headers): void {
  for (const name of [...headers.keys()].filter(isCdnHeader)) headers.delete(name);
}

/**
 * Makes `headers` those of an answer no cache is to keep: `Cache-Control: no-store` in place of what was set, and none of the
 * headers {@link isCdnHeader} names.
 * @internal
 */
export function neverStore(headers: Headers): void {
  headers.set('cache-control', 'no-store');
  dropCdnHeaders(headers);
}

// `must-understand` lets a cache that knows the status ignore `no-store`, and the directives that grant storage (`public`,
// `max-age`, `s-maxage`, `immutable`, `stale-*`) contradict it: only these restricting ones survive.
const KEPT_CACHE_DIRECTIVES = new Set(['private', 'no-cache', 'no-transform', 'must-revalidate']);

/**
 * The `Cache-Control` of an answer no cache is to keep: the restricting directives of `value`, in their order, plus `no-store`,
 * last unless `value` listed it.
 * @internal
 */
export function neverStoredControl(value: string): string {
  const own = splitDirectives(value).map((part) => part.split('=')[0]!.trim().toLowerCase());
  const kept = [...new Set(own.filter((name) => name === 'no-store' || KEPT_CACHE_DIRECTIVES.has(name)))];

  return (kept.includes('no-store') ? kept : [...kept, 'no-store']).join(', ');
}

/**
 * Makes `response` a `no-store` answer: {@link neverStoredControl} of its own `Cache-Control`, and none of the headers
 * {@link isCdnHeader} names. Returns the response itself when there is nothing to change, else one that may be edited.
 * @internal
 */
export function keepFromAllCaches(response: Response): Response {
  const own = response.headers.get('cache-control');
  const control = neverStoredControl(own ?? '');

  if (control === own && ![...response.headers.keys()].some(isCdnHeader)) return response;
  const editable = editableResponse(response);

  editable.headers.set('cache-control', control);
  dropCdnHeaders(editable.headers);

  return editable;
}

/** The most keys {@link SharedCacheWarnings} remembers: a key is a route, but a table that grows needs an end. */
const MAX_WARNED = 500;

export type SharedCacheOutcome = 'kept' | 'changed' | 'downgraded';

/**
 * Makes `response` something no shared cache may store: `public`, `s-maxage` and `proxy-revalidate` are dropped, `private`
 * leads, and `CDN-Cache-Control` and `Surrogate-Control` are removed. Beside `no-store`, `must-understand` goes too: a cache that
 * knows the status may ignore `no-store` then. An answer that is `no-store` or `private` already, without it, stays
 * as it is. `downgraded` means the response asked for sharing (a warning is due), `changed` that only `private` was added or `must-understand` dropped.
 * Returns the response to hand on — a copy when the original may not be changed in place.
 * @internal
 */
export function keepFromSharedCaches(response: Response): { response: Response; outcome: SharedCacheOutcome } {
  const directives = splitDirectives(response.headers.get('cache-control') ?? '')
    .map((part) => part.trim())
    .filter((part) => part !== '')
    .map((text) => ({ text, name: (text.split('=')[0] ?? '').trim().toLowerCase(), qualified: text.includes('=') }));
  const noStore = directives.some((d) => d.name === 'no-store');
  // `private="x"` shields only the named fields: the rest of the answer would still be shared.
  const bare = directives.some((d) => d.name === 'private' && !d.qualified);
  const qualified = directives.some((d) => d.name === 'private' && d.qualified);
  const shared = directives.some((d) => SHARED.has(d.name));
  const cdn = [...response.headers.keys()].some(isCdnHeader);

  const understood = noStore ? directives.filter((d) => d.name !== 'must-understand') : directives;
  const fine = (noStore || bare) && !qualified && !shared && !cdn;

  if (fine && understood.length === directives.length) return { response, outcome: 'kept' };

  const editable = editableResponse(response);
  const rest = understood.filter((d) => !SHARED.has(d.name) && d.name !== 'private').map((d) => d.text);
  // Where only `must-understand` goes, `private` keeps its place.
  const control = fine ? understood.map((d) => d.text) : noStore ? rest : ['private', ...rest];

  editable.headers.set('cache-control', control.join(', '));
  dropCdnHeaders(editable.headers);

  return { response: editable, outcome: shared || cdn ? 'downgraded' : 'changed' };
}

/**
 * Whether the headers keep an answer from shared caches by themselves: `no-store` or `private`. A qualified
 * `private="x"` counts too — a caller deciding whether to share fails closed.
 * @internal
 */
export function keptFromSharedCaches(headers: Headers): boolean {
  return splitDirectives(headers.get('cache-control') ?? '').some((part) => {
    const name = (part.split('=')[0] ?? '').trim().toLowerCase();

    return name === 'no-store' || name === 'private';
  });
}

/** Splits at the commas outside quotes: `private="a, b", max-age=60` is two directives. */
function splitDirectives(value: string): string[] {
  const parts: string[] = [];
  let current = '';
  let quoted = false;

  for (const character of value) {
    if (character === '"') quoted = !quoted;
    if (character === ',' && !quoted) {
      parts.push(current);
      current = '';
    } else current += character;
  }

  parts.push(current);

  return parts;
}

/** Which routes were warned about already, so a log carries one line per route. Bounded: a key is a route, never a raw path. */
export class SharedCacheWarnings {
  readonly #seen = new Set<string>();

  /** Whether this is the first time `key` (a route name, or `METHOD pattern`) asks — and it can still be remembered. */
  first(key: string): boolean {
    if (this.#seen.has(key) || this.#seen.size >= MAX_WARNED) return false;
    this.#seen.add(key);

    return true;
  }

  /** Takes `key` back, so the next `first(key)` is true again: the warning for it was not written. */
  forget(key: string): void {
    this.#seen.delete(key);
  }
}
