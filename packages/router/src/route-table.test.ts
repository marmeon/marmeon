import { describe, expect, it } from 'vitest';
import { ROUTE_PATTERNS } from './__fixtures__/route-patterns.ts';
import { EXPECTED, METHODS, PATHS, ROUTE_SETS, type FixtureAnswer } from './__fixtures__/server-matching.ts';
import { requestPath } from './request-path.ts';
import { compileRouteTable, type TableEntry, type TableMethod } from './route-table.ts';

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

  it('lets an entry that lists GET answer HEAD too, and one for HEAD alone answer only HEAD, in registration order', () => {
    const entries = [entry('/a', 'head', ['HEAD']), entry('/a', 'get')];
    const reversed = [entry('/a', 'get'), entry('/a', 'head', ['HEAD'])];

    expect(matched(entries, '/a', 'GET').map((found) => found.value)).toEqual(['get']);
    expect(matched(entries, '/a', 'HEAD').map((found) => found.value)).toEqual(['head', 'get']);
    expect(matched(reversed, '/a', 'HEAD').map((found) => found.value)).toEqual(['get', 'head']);
    expect(matched([entry('/a', 'all', ['ALL'])], '/a', 'HEAD').map((found) => found.value)).toEqual(['all']);
  });

  it('reads constraints with nested braces and refuses another prefix', () => {
    expect(matched([entry('/c/:x{[a-z]{2}/.+}', 'x')], '/c/ab/cd')).toEqual([{ value: 'x', params: { x: 'ab/cd' } }]);
    expect(matched([entry('/c/:x{[a-z]{2}/.+}', 'x')], '/d/ab/cd')).toEqual([]);
  });

  it('reads the characters of a regular expression in the fixed text of a pattern as text', () => {
    const table = [entry('/a+b(c)/:id', 'x')];

    expect(matched(table, '/a+b(c)/1')).toEqual([{ value: 'x', params: { id: '1' } }]);
    for (const path of ['/aab(c)/1', '/aabc/1', '/ab(c)/1']) expect(matched(table, path)).toEqual([]);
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

describe('the frozen answers of the table', () => {
  /** The values of a hit, in the order of their names. */
  const sorted = (params: Readonly<Record<string, string>>) =>
    Object.fromEntries(Object.entries(params).sort(([a], [b]) => (a < b ? -1 : 1)));

  it('list answers only for sets the fixture defines', () => {
    expect(Object.keys(EXPECTED).filter((name) => !(name in ROUTE_SETS))).toEqual([]);
  });

  it.each(Object.entries(ROUTE_SETS))('answers every request to %s as the fixture says', (name, routes) => {
    const table = compileRouteTable(routes.map((route, id): TableEntry<number> => ({ ...route, value: id })));
    const answers: readonly FixtureAnswer[] = EXPECTED[name] ?? [];
    const listed = new Set<FixtureAnswer>();
    let asked = 0;

    for (const raw of PATHS) {
      const url = new Request(`http://localhost${raw}`).url;

      for (const method of METHODS) {
        const answer = answers.find((candidate) => candidate.path === raw && candidate.methods.includes(method));
        const hits = [...table.match(method, requestPath(url))].map((found) => [found.value, sorted(found.params)]);

        asked++;
        if (answer !== undefined) listed.add(answer);
        expect([method, raw, hits]).toEqual([method, raw, (answer?.hits ?? []).map(([id, params]) => [id, sorted(params)])]);
      }
    }

    expect(asked).toBe(PATHS.length * METHODS.length);
    // An answer no request reaches is stale.
    expect(answers.filter((answer) => !listed.has(answer))).toEqual([]);
  });

  it('carry a reason for every answer that deviates, in words', () => {
    for (const answers of Object.values(EXPECTED)) {
      for (const answer of answers) expect(answer.reason === undefined || answer.reason.length > 20).toBe(true);
    }
  });
});

describe('a constraint with alternatives', () => {
  it.each([
    ['/b/:id{new|edit}', ['/b/new', '/b/edit'], ['/b/newevil', '/b/xedit', '/b/new/x', '/b/evilnew', '/b/']],
    ['/b/:id{new|edit}/x', ['/b/edit/x', '/b/new/x'], ['/b/newevil/x', '/b/edit', '/b/xedit/x']],
    ['/b/:id{new|edit}?', ['/b/new', '/b/edit', '/b'], ['/b/newevil', '/b/xedit', '/b/new/x']],
  ])('in %s is matched as a whole', (pattern, hits, misses) => {
    for (const path of hits) expect(matched([entry(pattern, 'x')], path)).toHaveLength(1);
    for (const path of misses) expect(matched([entry(pattern, 'x')], path)).toEqual([]);
    expect(matched([entry(pattern, 'x')], hits[0]!)[0]?.params).toEqual({ id: hits[0]!.split('/')[2] });
  });

  it('leaves the other constraints of the repository working beside it', () => {
    const table = [entry('/b/:id{new|edit}', 'alt'), entry('/b/:id{[0-9]+}', 'digits'), entry('/:page{.+}', 'rest')];

    expect(matched(table, '/b/7').map((found) => found.value)).toEqual(['digits', 'rest']);
    expect(matched(table, '/b/new').map((found) => found.value)).toEqual(['alt', 'rest']);
    expect(matched([entry('/:path{.*\\.md}', 'x')], '/a.md')[0]?.params).toEqual({ path: 'a.md' });
    expect(matched([entry('/:path{.*\\.md}', 'x')], '/a.mdx')).toEqual([]);
  });
});

describe('a constraint that is only a modifier group or a lookahead', () => {
  it('is compiled and matched', () => {
    const modifier = [entry('/:x{(?i:abc)}', 'x')];
    const lookahead = [entry('/:y{(?=a)[a-z]+}', 'x')];

    expect(matched(modifier, '/ABC').map((found) => found.params)).toEqual([{ x: 'ABC' }]);
    expect(matched(modifier, '/abd')).toEqual([]);
    expect(matched(lookahead, '/ab').map((found) => found.params)).toEqual([{ y: 'ab' }]);
    expect(matched(lookahead, '/b')).toEqual([]);
  });
});
