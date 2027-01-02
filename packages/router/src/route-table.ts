import { isParameterName, tokenizePattern } from './pattern.ts';
import { decodeParam } from './request-path.ts';
import type { HttpMethod } from './types.ts';

/** A method an entry answers, or every method. */
export type TableMethod = HttpMethod | 'ALL';

/** One route of a {@link RouteTable}: the methods it answers, its pattern and what the caller wants back on a match. */
export interface TableEntry<T> {
  readonly methods: readonly TableMethod[];
  /** A route pattern as {@link tokenizePattern} reads it, or `'*'` for every path. */
  readonly pattern: string;
  readonly value: T;
}

/** An entry that matched, with the decoded value of each parameter the path filled. */
export interface TableMatch<T> {
  readonly value: T;
  readonly params: Record<string, string>;
}

/**
 * Entries compiled once, matched in the order they were given.
 *
 * @internal
 */
export interface RouteTable<T> {
  /**
   * Every entry that answers `method` and `path` (a path as `requestPath` reads it), earlier entries first. The caller
   * iterates and decides whether to go on. An entry that lists `GET` answers `HEAD` too; an entry for `HEAD` alone answers only `HEAD`.
   */
  match(method: string, path: string): Iterable<TableMatch<T>>;
}

interface Compiled<T> {
  readonly methods: ReadonlySet<string>;
  /** Read when the entry matches, not at compile time. */
  readonly entry: TableEntry<T>;
  /** The literal text before the first parameter: a path without it cannot match. */
  readonly prefix: string;
  readonly regexp: RegExp;
  /** The names a match fills. The rest parameter has none: the router reads it from the raw path. */
  readonly names: readonly string[];
}

/**
 * The methods an entry with `methods` answers: those it lists, and `HEAD` when it lists `GET`.
 *
 * @internal
 */
export function answeredMethods<M extends string>(methods: readonly M[]): ReadonlySet<M | 'HEAD'> {
  const answered = new Set<string>(methods);

  if (answered.has('GET')) answered.add('HEAD');

  return answered as ReadonlySet<M | 'HEAD'>;
}

/**
 * `methods` as a message shows them: without `HEAD` where `GET` is in the list, since `GET` answers it.
 *
 * @internal
 */
export function shownMethods<M extends string>(methods: Iterable<M>): M[] {
  const list = [...methods];

  return (list as readonly string[]).includes('GET') ? list.filter((method) => method !== 'HEAD') : list;
}

/**
 * Compiles `entries` into a table: the path is read strictly (a trailing `/` counts, upper and lower case differ), a parameter
 * fills one segment, an optional one may be left out, and `/:path*` or a trailing `/*` is the pattern's tail, zero or more segments. A parameter
 * value is decoded with `decodeParam`. Each pattern is read once, here; matching never throws.
 *
 * @internal
 */
export function compileRouteTable<T>(entries: readonly TableEntry<T>[]): RouteTable<T> {
  const compiled = entries.map((entry): Compiled<T> => {
    const { prefix, regexp, names } = compilePattern(entry.pattern);

    return { methods: answeredMethods(entry.methods), entry, prefix, regexp, names };
  });

  return {
    *match(method, path) {
      const subject = path === '' ? '/' : path;

      for (const entry of compiled) {
        if (!entry.methods.has('ALL') && !entry.methods.has(method)) continue;
        if (!subject.startsWith(entry.prefix)) continue;

        // A pattern that can be empty (`/:page?`, `/:path*`) also answers `/`.
        const found = entry.regexp.exec(subject) ?? (subject === '/' ? entry.regexp.exec('') : null);

        if (found === null) continue;
        const params: Record<string, string> = {};

        for (const name of entry.names) {
          const value = found.groups?.[name];

          if (value !== undefined)
            Object.defineProperty(params, name, {
              value: decodeParam(value),
              enumerable: true,
              writable: true,
              configurable: true,
            });
        }

        yield { value: entry.entry.value, params };
      }
    },
  };
}

function compilePattern(pattern: string): { prefix: string; regexp: RegExp; names: string[] } {
  if (pattern === '*') return { prefix: '', regexp: /^[^]*$/, names: [] };

  const tokens = tokenizePattern(pattern);
  const names: string[] = [];
  let source = '';
  let prefix = '';

  for (const [index, token] of tokens.entries()) {
    if ('text' in token) {
      source += escapeRegExp(token.text);
      if (index === 0) prefix = token.text;
      continue;
    }

    if (token.rest) {
      source += '(?:/[^]*)?';
      continue;
    }

    const group = isParameterName(token.name) ? `?<${token.name}>` : '';
    const segment = `/(${group}${token.constraint ?? '[^/]+'})`;

    if (group) names.push(token.name);
    source += token.optional ? `(?:${segment})?` : segment;
  }

  return { prefix, regexp: new RegExp(`^${source || '/'}$`), names };
}

/** The route pattern of a localized route: its `/:locale` limited to the locales of the app, in their spelling (`/:locale{en|de|de-AT}`). */
export function localizedPath(path: string, supported: readonly string[]): string {
  return path.replace(/^\/:locale/, `/:locale{${supported.map(escapeRegExp).join('|')}}`);
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
