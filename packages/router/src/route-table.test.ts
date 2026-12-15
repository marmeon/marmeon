import { describe, expect, it } from 'vitest';
import { ROUTE_PATTERNS } from './__fixtures__/route-patterns.ts';
import { compileRouteTable, type TableEntry, type TableMethod } from './internal.ts';

const matched = <T>(entries: readonly TableEntry<T>[], path: string, method = 'GET') => [
  ...compileRouteTable(entries).match(method, path),
];
const entry = (pattern: string, value: string, methods: readonly TableMethod[] = ['GET']): TableEntry<string> => ({
  methods,
  pattern,
  value,
});

describe('compileRouteTable()', () => {
  describe.each(ROUTE_PATTERNS)('the pattern $pattern', ({ pattern, matches, misses }) => {
    it.each(matches.map((match) => [match.path, match.params] as const))('matches %s with its values', (path, params) => {
      expect(matched([entry(pattern, 'x')], path)).toEqual([{ value: 'x', params }]);
    });

    it.each(misses)('does not match %s', (path) => {
      expect(matched([entry(pattern, 'x')], path)).toEqual([]);
    });
  });

  it('answers every matching entry in registration order, not by specificity', () => {
    const entries = [entry('/notes/:note', 'param'), entry('/notes/drafts', 'literal'), entry('*', 'guard')];

    expect(matched(entries, '/notes/drafts').map((found) => found.value)).toEqual(['param', 'literal', 'guard']);
    expect(matched([...entries].reverse(), '/notes/drafts').map((found) => found.value)).toEqual(['guard', 'literal', 'param']);
  });

  it('reads a trailing slash strictly', () => {
    expect(matched([entry('/users/:id', 'x')], '/users/7/')).toEqual([]);
    expect(matched([entry('/users/:id/', 'x')], '/users/7')).toEqual([]);
    expect(matched([entry('/users/:id/', 'x')], '/users/7/')).toHaveLength(1);
    expect(matched([entry('/a/:x?', 'x')], '/a/')).toEqual([]);
    expect(matched([entry('/a/:x?', 'x')], '/a')).toEqual([{ value: 'x', params: {} }]);
  });

  it('tells upper and lower case apart', () => {
    expect(matched([entry('/users/:id', 'x')], '/USERS/7')).toEqual([]);
  });

  it('answers / to a pattern that can be empty and to the empty pattern', () => {
    expect(matched([entry('/:page?', 'x')], '/')).toEqual([{ value: 'x', params: {} }]);
    expect(matched([entry('/:path*', 'x')], '/')).toHaveLength(1);
    expect(matched([entry('', 'x')], '/')).toHaveLength(1);
    expect(matched([entry('/:page?', 'x')], '/a/b')).toEqual([]);
  });

  it('gives the rest parameter no value and lets /x/:rest* answer /x, /x/ and deeper paths', () => {
    const table = [entry('/x/:rest*', 'x')];

    for (const path of ['/x', '/x/', '/x/a/b']) expect(matched(table, path)).toEqual([{ value: 'x', params: {} }]);
    for (const path of ['/xa', '/X/a', '/']) expect(matched(table, path)).toEqual([]);
  });

  it('reads a trailing /* as the rest of the path: /files/* answers /files and everything below', () => {
    const table = [entry('/files/*', 'x')];

    for (const path of ['/files', '/files/', '/files/a', '/files/a/b', '/files/*'])
      expect(matched(table, path)).toEqual([{ value: 'x', params: {} }]);
    for (const path of ['/filesx', '/other']) expect(matched(table, path)).toEqual([]);
  });

  it('answers any path to *', () => {
    for (const path of ['/', '/a/b', '/a/', '//']) expect(matched([entry('*', 'x')], path)).toHaveLength(1);
  });

  it('leaves out an optional parameter the path does not fill', () => {
    expect(matched([entry('/a/:x?', 'x')], '/a/b')[0]!.params).toEqual({ x: 'b' });
    expect(Object.keys(matched([entry('/a/:x?', 'x')], '/a')[0]!.params)).toEqual([]);
  });

  it('decodes each value once and keeps %2F inside its segment', () => {
    const table = [entry('/users/:id', 'x')];

    expect(matched(table, '/users/a%2Fb')[0]!.params).toEqual({ id: 'a/b' });
    expect(matched(table, '/users/%2525')[0]!.params).toEqual({ id: '%25' });
    expect(matched(table, '/users/%zz')[0]!.params).toEqual({ id: '%zz' });
  });

  it('keeps a parameter named like an Object.prototype member as its own value', () => {
    const [found] = matched([entry('/:__proto__', 'x')], '/a');

    expect(Object.keys(found!.params)).toEqual(['__proto__']);
    expect(Object.getPrototypeOf(found!.params)).toBe(Object.prototype);
  });

  it('answers a method an entry lists and ALL for every method', () => {
    const entries = [
      entry('/a', 'get'),
      entry('/a', 'post', ['POST']),
      entry('/a', 'all', ['ALL']),
      entry('/a', 'two', ['PUT', 'PATCH']),
    ];

    expect(matched(entries, '/a', 'GET').map((found) => found.value)).toEqual(['get', 'all']);
    expect(matched(entries, '/a', 'POST').map((found) => found.value)).toEqual(['post', 'all']);
    expect(matched(entries, '/a', 'PATCH').map((found) => found.value)).toEqual(['all', 'two']);
    expect(matched(entries, '/a', 'OPTIONS').map((found) => found.value)).toEqual(['all']);
  });

  it('does not read HEAD as GET: an entry for HEAD alone never answers a GET, and a GET entry never a HEAD', () => {
    const entries = [entry('/a', 'head', ['HEAD']), entry('/a', 'get')];

    expect(matched(entries, '/a', 'GET').map((found) => found.value)).toEqual(['get']);
    expect(matched(entries, '/a', 'HEAD').map((found) => found.value)).toEqual(['head']);
  });

  it('reads constraints with nested braces and refuses another prefix', () => {
    expect(matched([entry('/c/:x{[a-z]{2}/.+}', 'x')], '/c/ab/cd')).toEqual([{ value: 'x', params: { x: 'ab/cd' } }]);
    expect(matched([entry('/c/:x{[a-z]{2}/.+}', 'x')], '/d/ab/cd')).toEqual([]);
  });

  it('is lazy: a caller that stops after the first match leaves the later entries unread', () => {
    const read: string[] = [];
    const late = {
      methods: ['GET'],
      pattern: '/a',
      get value() {
        read.push('late');

        return 'late';
      },
    } satisfies TableEntry<string>;
    const iterator = compileRouteTable([entry('/a', 'one'), late])
      .match('GET', '/a')
      [Symbol.iterator]();

    expect(iterator.next().value).toEqual({ value: 'one', params: {} });
    expect(read).toEqual([]);
    expect(iterator.next().value).toEqual({ value: 'late', params: {} });
    expect(read).toEqual(['late']);
  });

  it('lets the rest of a path hold a line break or a line separator, built at run time', () => {
    const table = [entry('/x/:rest*', 'x')];

    for (const char of ['\n', '\r', String.fromCharCode(0x2028), String.fromCharCode(0x2029), ' ']) {
      expect(matched(table, `/x/a${char}b`)).toEqual([{ value: 'x', params: {} }]);
    }
  });

  it('still matches a long run of slashes before a line break', () => {
    const path = `/x${'/'.repeat(16_000)}\n`;

    expect(matched([entry('/:a{.+}/:path*', 'x')], path)).toHaveLength(1);
  });
});
