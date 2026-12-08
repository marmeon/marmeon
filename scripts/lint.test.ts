import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { tempDir } from './test/temp-dir.js';

const repository = join(dirname(fileURLToPath(import.meta.url)), '..');

/** A trim whose second alternative restarts at every character of a run of dots or spaces that does not end the string. */
const TRIM = "export const trim = (text: string) => text.replace(/^[. ]+|[. ]+$/g, '');\n";
const MOVE = 'regexp(no-super-linear-move)';
const BACKTRACKING = 'regexp(no-super-linear-backtracking)';

/**
 * Lints `files` (path to text) in a fresh directory with a copy of the root config and of the repository's own plugin. `node_modules` holds a link to
 * `eslint-plugin-regexp` and one to `@stylistic/eslint-plugin` so that `jsPlugins` resolves; linking the whole directory would make oxlint walk every installed package. The copy of the plugin is loaded but not linted, and the blank-line rule is off unless `blankLines`
 * is set: the sample files of the other tests are written tight. Returns the
 * exit code and the hits as `file:line:rule`. The timeout matters: `spawnSync` blocks the event loop, so Vitest's own timeout
 * could not stop a hanging oxlint.
 */
function lint(files: Record<string, string>, { blankLines = false } = {}) {
  const root = tempDir('marmeon-lint-');
  // The last override wins: with `blankLines` off, one more at the end turns the rule off for every file.
  const config = readFileSync(join(repository, '.oxlintrc.json'), 'utf8');
  const off = '    ,{ "files": ["**"], "rules": { "@stylistic/padding-line-between-statements": "off" } }\n  ]\n}';

  writeFileSync(join(root, '.oxlintrc.json'), blankLines ? config : config.replace(/\n {2}\]\n\}\s*$/, off));
  mkdirSync(join(root, 'scripts'));
  copyFileSync(join(repository, 'scripts/lint-rules.ts'), join(root, 'scripts/lint-rules.ts'));
  mkdirSync(join(root, 'node_modules/@stylistic'), { recursive: true });
  symlinkSync(join(repository, 'node_modules/eslint-plugin-regexp'), join(root, 'node_modules/eslint-plugin-regexp'), 'dir');
  symlinkSync(
    join(repository, 'node_modules/@stylistic/eslint-plugin'),
    join(root, 'node_modules/@stylistic/eslint-plugin'),
    'dir',
  );
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }

  const result = spawnSync(
    join(repository, 'node_modules/.bin/oxlint'),
    ['--deny-warnings', '-f', 'unix', '--ignore-pattern', 'scripts/lint-rules.ts'],
    { cwd: root, encoding: 'utf8', timeout: 60_000 },
  );
  const hits = new Set<string>();

  for (const line of result.stdout.split('\n')) {
    const match = /^(.+?):(\d+):\d+: .*\[\w+\/((?:regexp|marmeon|@stylistic)\([\w-]+\))\]$/.exec(line);

    if (match) hits.add(`${match[1]}:${match[2]}:${match[3]}`);
  }

  return { status: result.status, hits, output: result.stdout + result.stderr };
}

const CLEAN = {
  // A lookbehind that starts a run only at its first character, and a plain pattern.
  'packages/demo/src/linear.ts': ['export const a = /(?<![. ])[. ]+$/;', 'export const b = /^[a-z][a-z0-9-]*$/;', ''].join('\n'),
  'packages/demo/src/allowed.ts': [
    "// oxlint-disable-next-line regexp/no-super-linear-move -- the value comes from the app's config",
    'export const c = /^[. ]+|[. ]+$/g;',
    '',
  ].join('\n'),
};

describe('lint — regular expressions that run in super-linear time', () => {
  const flagged = lint({
    'packages/demo/src/trim.ts': TRIM,
    'packages/demo/src/nested.ts': 'export const nested = /^(\\w+\\s?)*$/;\n',
    'packages/demo/src/constructed.ts': "export const built = new RegExp('(a+)+b');\n",
    'packages/demo/bin/run.js': TRIM.replace(': string', ''),
    'packages/demo/stubs/x.ts': TRIM,
    // Out of scope: tests, fixtures, scripts and examples only see repository content.
    'packages/demo/src/trim.test.ts': TRIM,
    'packages/demo/src/__fixtures__/x.ts': TRIM,
    'scripts/x.ts': TRIM,
    'examples/x/x.ts': TRIM,
    ...CLEAN,
  });

  it('refuses the trim of the old pattern with the move rule only', () => {
    const own = [...flagged.hits].filter((hit) => hit.startsWith('packages/demo/src/trim.ts:'));

    expect(own).toEqual([`packages/demo/src/trim.ts:1:${MOVE}`]);
  });

  it('reports exactly the expected hits and fails the run', () => {
    expect(flagged.status).toBe(1);
    expect([...flagged.hits].sort()).toEqual(
      [
        `packages/demo/bin/run.js:1:${MOVE}`,
        `packages/demo/src/constructed.ts:1:${BACKTRACKING}`,
        `packages/demo/src/constructed.ts:1:${MOVE}`,
        `packages/demo/src/nested.ts:1:${BACKTRACKING}`,
        `packages/demo/src/trim.ts:1:${MOVE}`,
        `packages/demo/stubs/x.ts:1:${MOVE}`,
      ].sort(),
    );
  });

  it('passes a run over linear patterns, an allowed one and out-of-scope files', () => {
    const clean = lint({
      ...CLEAN,
      'packages/demo/src/trim.test.ts': TRIM,
      'packages/demo/src/__fixtures__/x.ts': TRIM,
      'scripts/x.ts': TRIM,
      'examples/x/x.ts': TRIM,
    });

    expect(clean.output).not.toContain('regexp');
    expect([...clean.hits]).toEqual([]);
    expect(clean.status).toBe(0);
  });
});

const own = (rule: string) => `marmeon(${rule})`;

describe("lint — the repository's own rules", () => {
  const flagged = lint({
    // fixture-app-root: the folder of the test file as the root of an app whose modules take migrations from `__fixtures__`.
    'packages/demo/src/root.test.ts': [
      "import { createApplication } from '@marmeon/core';",
      "import { fixtureModule, sharedRoot } from './helpers.ts';",
      'const dir = import.meta.dirname;',
      "const migrations = new URL('./__fixtures__/migrations/', import.meta.url);",
      "const modules = [defineModule({ name: 'x', migrations })];",
      'const definition = { root: dir, modules };',
      "createApplication({ root: import.meta.dirname, modules: [defineModule({ name: 'x', migrations: new URL('./__fixtures__/m/', import.meta.url) })] });", // 7
      "createApplication({ root: join(import.meta.dirname, 'x'), modules: [defineModule({ name: 'x', migrations: join(import.meta.dirname, '__fixtures__', 'm') })] });", // 8
      'createApplication({ root: fileURLToPath(new URL(".", import.meta.url)), modules: [{ migrations: `${import.meta.dirname}/__fixtures__/m` }] });', // 9
      'createApplication({ root: import.meta.filename, modules: [{ migrations: "__fixtures__" }] });', // 10
      'createApplication({ root: dir, modules });', // 11: root and modules through constants
      'createApplication({ root: import.meta.dirname, modules: [defineModule({ name: "x", migrations })] });', // 12: migrations through a constant
      'createApplication(definition);', // 13: the whole definition through a constant, reported at its `root` on line 6
      "createApplication({ root: workspaceTempDir('marmeon-x-'), modules: [defineModule({ name: 'x', migrations: new URL('./__fixtures__/m/', import.meta.url) })] });",
      'createApplication({ root: import.meta.dirname, discover: false, providers: [] });',
      "createApplication({ root: import.meta.dirname, modules: [defineModule({ name: 'x', routes })] });",
      "createApplication({ root: import.meta.dirname, modules: [defineModule({ name: 'x', migrations: new URL('./migrations/', import.meta.url) })] });",
      'createApplication({ root: other });',
      'const app = (root) => createApplication({ root });',
      'createApplication({ ...options, root: import.meta.dirname, modules });', // 20: a spread before the root does not matter
      "createApplication({ root: import.meta.dirname, modules, ...{ root: workspaceTempDir('marmeon-x-') } });", // The limit: a spread after the root may override it
      'createApplication({ modules, ...options });', // The limit: a root that may arrive through a spread
      // The limit: a module or a root that comes from a helper or an import is not followed.
      'createApplication({ root: import.meta.dirname, modules: [fixtureModule()] });',
      'createApplication({ root: sharedRoot, modules: [defineModule({ name: "x", migrations })] });',
      '',
    ].join('\n'),
    // exact-body-assertion: a negative assertion of any matcher on an awaited `.json()` or `.text()`, alone, inside `String` or `JSON.stringify`, or held in a `const`.
    'packages/demo/src/body.test.ts': [
      'expect(await response.text()).not.toMatch(/secret/);', // 1
      "expect(await (await fetch('/x')).json()).not.toEqual({ error: true });", // 2
      'expect(JSON.stringify(await visit.json())).not.toMatch(/nonce/i);', // 3
      "expect(await response.text()).not.toContain('secret');", // 4
      "expect(String(await response.text())).not.toContain('secret');", // 5
      "expect.soft(await response.text()).not.toContain('secret');", // 6
      "expect(await response.text()).not!.toContain('secret');", // 7
      '(expect(await response.text()).not as any).toMatch(/secret/);', // 8
      'const held = await response.text();', // a body held in a `const` is followed
      "expect(held).not.toContain('secret');", // 10
      "expect(await response.json()).not.toHaveProperty('secret');", // 11
      "expect(await response.json()).not.toBe('');", // 12
      "expect(String(held)).not.toContain('secret');", // 13: a wrapper around a body held in a `const`
      "expect(JSON.stringify(held)).not.toContain('secret');", // 14
      "expect(JSON.stringify(value)).not.toContain('secret');",
      "expect(JSON.stringify(await visit.json())).toContain('ok');",
      "expect(await response.text()).toBe('ok');",
      "expect(list).not.toContain('secret');",
      "expect(response.text).not.toContain('secret');",
      "expect(held).toContain('ok');", // a positive matcher on a constant body
      // The limits: a `let` can be reassigned, and a `.body` member is not a response body (it may be a config block).
      'let reassigned = await response.text();',
      "expect(reassigned).not.toContain('secret');",
      "expect(block.body).not.toContain('secret');",
      'const { inner } = await response.json();',
      "expect(inner).not.toContain('secret');", // destructuring is not followed
      '',
    ].join('\n'),
    // identity-by-name: `constructor.name` compared — plain, optional, asserted, computed, in a `switch` — in source only.
    'packages/demo/src/identity.ts': [
      "export const a = (x: object) => x.constructor.name === 'Thing';", // 1
      "export const b = (x: object) => 'Thing' !== x.constructor.name;", // 2
      "export const c = (x: object) => { switch (x.constructor.name) { case 'Thing': return 1; default: return 0; } };", // 3
      "export const d = (x: any) => x.constructor?.name === 'AsyncFunction';", // 4
      "export const e = (x: any) => x?.constructor.name == 'Thing';", // 5
      "export const f = (x: any) => (x.constructor as any).name != 'Thing';", // 6
      "export const g = (x: any) => x['constructor'].name === 'Thing';", // 7
      "export const h = (x: any) => x!.constructor!.name === 'Thing';", // 8
      "export const i = (x: any) => { switch (x?.constructor?.name) { case 'Thing': return 1; default: return 0; } };", // 9
      'export const j = (x: object) => x instanceof Date;',
      "export const k = (x: { name: string }) => x.name === 'Thing';",
      'export const l = (x: object) => `${x.constructor.name} failed`;',
      'export const m = (x: any) => x.constructor === Thing;',
      "export const n = (x: any) => x.constructor?.name ?? 'Object';",
      '',
    ].join('\n'),
    // Out of scope: the identity rule skips tests, the two test rules skip source.
    'packages/demo/src/identity.test.ts': "export const g = (x: object) => x.constructor.name === 'Thing';\n",
    'packages/demo/src/body.ts':
      "expect(await response.text()).not.toContain('secret');\ncreateApplication({ root: import.meta.dirname, modules: [{ migrations: '__fixtures__' }] });\n",
  });

  it('reports exactly the expected hits and fails the run', () => {
    expect(flagged.status).toBe(1);
    expect([...flagged.hits].sort()).toEqual(
      [
        `packages/demo/src/root.test.ts:7:${own('fixture-app-root')}`,
        `packages/demo/src/root.test.ts:8:${own('fixture-app-root')}`,
        `packages/demo/src/root.test.ts:9:${own('fixture-app-root')}`,
        `packages/demo/src/root.test.ts:10:${own('fixture-app-root')}`,
        `packages/demo/src/root.test.ts:11:${own('fixture-app-root')}`,
        `packages/demo/src/root.test.ts:12:${own('fixture-app-root')}`,
        `packages/demo/src/root.test.ts:6:${own('fixture-app-root')}`,
        `packages/demo/src/root.test.ts:20:${own('fixture-app-root')}`,
        `packages/demo/src/body.test.ts:1:${own('exact-body-assertion')}`,
        `packages/demo/src/body.test.ts:2:${own('exact-body-assertion')}`,
        `packages/demo/src/body.test.ts:3:${own('exact-body-assertion')}`,
        `packages/demo/src/body.test.ts:4:${own('exact-body-assertion')}`,
        `packages/demo/src/body.test.ts:5:${own('exact-body-assertion')}`,
        `packages/demo/src/body.test.ts:6:${own('exact-body-assertion')}`,
        `packages/demo/src/body.test.ts:7:${own('exact-body-assertion')}`,
        `packages/demo/src/body.test.ts:8:${own('exact-body-assertion')}`,
        `packages/demo/src/body.test.ts:10:${own('exact-body-assertion')}`,
        `packages/demo/src/body.test.ts:11:${own('exact-body-assertion')}`,
        `packages/demo/src/body.test.ts:12:${own('exact-body-assertion')}`,
        `packages/demo/src/body.test.ts:13:${own('exact-body-assertion')}`,
        `packages/demo/src/body.test.ts:14:${own('exact-body-assertion')}`,
        `packages/demo/src/identity.ts:1:${own('identity-by-name')}`,
        `packages/demo/src/identity.ts:2:${own('identity-by-name')}`,
        `packages/demo/src/identity.ts:3:${own('identity-by-name')}`,
        `packages/demo/src/identity.ts:4:${own('identity-by-name')}`,
        `packages/demo/src/identity.ts:5:${own('identity-by-name')}`,
        `packages/demo/src/identity.ts:6:${own('identity-by-name')}`,
        `packages/demo/src/identity.ts:7:${own('identity-by-name')}`,
        `packages/demo/src/identity.ts:8:${own('identity-by-name')}`,
        `packages/demo/src/identity.ts:9:${own('identity-by-name')}`,
      ].sort(),
    );
  });
});

/** The file as JSON: whole-line comments are dropped (both configs carry no other kind). */
const readJsonc = (path: string) =>
  JSON.parse(
    readFileSync(join(repository, path), 'utf8')
      .split('\n')
      .filter((line) => !line.trimStart().startsWith('//'))
      .join('\n'),
  ) as Record<string, any>;

describe('lint — the blank lines that oxfmt leaves to lint', () => {
  const PADDING = '@stylistic(padding-line-between-statements)';
  const CLASS = '@stylistic(lines-between-class-members)';
  const lines = (...text: string[]) => text.join('\n') + '\n';
  const TIGHT = lines('export function f(a: number) {', '  const b = a + 1;', '  return b;', '}');
  /** What a generator or a byte reference holds stays as written: one file per kind of path the override names. */
  const KEPT = [
    'packages/demo/stubs/tight.ts',
    'apps/web-app/bootstrap/routes.ts',
    'apps/web-app/bootstrap/database.d.ts',
    'apps/web-app/modules/x/migrations/tight.ts',
    'packages/create-marmeon/template/base/modules/system/migrations/tight.ts',
    'packages/demo/src/__fixtures__/office-migrations/tight.ts',
    'examples/notes/files/modules/notes/tight.ts',
  ];
  const flagged = lint(
    {
      'packages/demo/src/tight.ts': TIGHT,
      'packages/demo/src/spaced.ts': lines('export function f(a: number) {', '  const b = a + 1;', '', '  return b;', '}'),
      // A return after a statement that is no declaration (only the return rule can refuse it).
      'packages/demo/src/ret.ts': lines('export function h(a: number) {', '  a++;', '  return a;', '}'),
      // A declaration followed by a statement that is no return (only the declaration rule can refuse it); two declarations
      // in a row need no blank line between them.
      'packages/demo/src/decl.ts': lines('export function k(a: number) {', '  const b = a + 1;', '  console.log(b);', '}'),
      'packages/demo/src/decl-spaced.ts': lines(
        'export function k(a: number) {',
        '  const b = a + 1;',
        '  const c = b + 1;',
        '',
        '  console.log(c);',
        '}',
      ),
      // A block followed by a statement; the same with a blank line.
      'packages/demo/src/block.ts': lines('export function g(a: number) {', '  if (a) {', '    a++;', '  }', '  a--;', '}'),
      'packages/demo/src/block-spaced.ts': lines(
        'export function g(a: number) {',
        '  if (a) {',
        '    a++;',
        '  }',
        '',
        '  a--;',
        '}',
      ),
      // A directive followed by a statement; the same with a blank line.
      'packages/demo/src/directive.ts': lines("'use strict';", 'export const a = 1;'),
      'packages/demo/src/directive-spaced.ts': lines("'use strict';", '', 'export const a = 1;'),
      // Two members of several lines with no blank line between them; a run of one-line fields and methods is allowed.
      'packages/demo/src/members.ts': lines(
        'export class A {',
        '  c() {',
        '    return 1;',
        '  }',
        '  d() {',
        '    return 2;',
        '  }',
        '}',
      ),
      'packages/demo/src/members-spaced.ts': lines(
        'export class A {',
        '  c() {',
        '    return 1;',
        '  }',
        '',
        '  d() {',
        '    return 2;',
        '  }',
        '}',
      ),
      'packages/demo/src/fields.ts': lines('export class B {', '  a = 1;', '  b = 2;', '  c() {}', '  d() {}', '}'),
      ...Object.fromEntries(KEPT.map((path) => [path, TIGHT])),
    },
    { blankLines: true },
  );

  it('refuses a return after a declaration, a statement after a declaration, a block or a directive', () => {
    const own = (file: string) => [...flagged.hits].filter((hit) => hit.startsWith(`packages/demo/src/${file}:`));

    expect(own('tight.ts')).toEqual([`packages/demo/src/tight.ts:3:${PADDING}`]);
    expect(own('ret.ts')).toEqual([`packages/demo/src/ret.ts:3:${PADDING}`]);
    expect(own('decl.ts')).toEqual([`packages/demo/src/decl.ts:3:${PADDING}`]);
    expect(own('block.ts')).toEqual([`packages/demo/src/block.ts:5:${PADDING}`]);
    expect(own('directive.ts')).toEqual([`packages/demo/src/directive.ts:2:${PADDING}`]);
  });

  it('refuses a class member of several lines that follows another without a blank line, and allows one-line members in a run', () => {
    const own = (file: string) => [...flagged.hits].filter((hit) => hit.startsWith(`packages/demo/src/${file}:`));

    expect(own('members.ts')).toEqual([`packages/demo/src/members.ts:5:${CLASS}`]);
    expect(own('fields.ts')).toEqual([]);
  });

  it('is content with the same code once the blank lines are there, and leaves what stays byte for byte alone', () => {
    const kept = [...flagged.hits].filter(
      (hit) => KEPT.some((path) => hit.startsWith(`${path}:`)) || hit.includes('-spaced.ts:'),
    );

    expect(kept).toEqual([]);
    expect([...flagged.hits].sort()).toEqual(
      [
        `packages/demo/src/tight.ts:3:${PADDING}`,
        `packages/demo/src/ret.ts:3:${PADDING}`,
        `packages/demo/src/decl.ts:3:${PADDING}`,
        `packages/demo/src/block.ts:5:${PADDING}`,
        `packages/demo/src/directive.ts:2:${PADDING}`,
        `packages/demo/src/members.ts:5:${CLASS}`,
      ].sort(),
    );
    expect(flagged.status).toBe(1);
  });
});

describe('the formatter and the blank-line rules agree on what stays as written', () => {
  // `.oxfmtrc.json` also ignores types of file oxfmt would format and oxlint never reads, and build output and scratch space.
  const NOT_CODE = /^\*\*\/\*\.[a-z0-9]+$/;
  const ONLY_FORMATTER = new Set(['**/dist/', '.tmp/']);
  // The files of an app, which oxlint reads with the app's own config: there the rules do not exist, so nothing switches them off.
  const OWN_CONFIG = new Set(['apps/web-app/modules/bookmarks/', 'apps/website/docs.config.js', 'apps/website/docs.config.d.ts']);
  const patterns = (readJsonc('.oxfmtrc.json').ignorePatterns as string[]).filter(
    (pattern) => !NOT_CODE.test(pattern) && !ONLY_FORMATTER.has(pattern) && !OWN_CONFIG.has(pattern),
  );
  const override = (readJsonc('.oxlintrc.json').overrides as { files: string[]; rules: Record<string, string> }[]).find(
    (entry) => entry.rules['@stylistic/padding-line-between-statements'] === 'off',
  );
  /** A directory pattern of the formatter (`dir/`) is `dir/**` for oxlint. */
  const asGlob = (pattern: string) => (pattern.endsWith('/') ? `${pattern}**` : pattern);

  it("has one lint override that switches both rules off for exactly the formatter's paths of code", () => {
    expect(override).toBeDefined();
    expect(Object.keys(override!.rules).sort()).toEqual([
      '@stylistic/lines-between-class-members',
      '@stylistic/padding-line-between-statements',
    ]);
    expect([...override!.files].sort()).toEqual(patterns.map(asGlob).sort());
  });

  it('names no other difference than the types of file, the build output, the scratch directory and the own config of an app', () => {
    const all = readJsonc('.oxfmtrc.json').ignorePatterns as string[];

    expect(
      all
        .filter((pattern) => !patterns.includes(pattern))
        .every((pattern) => NOT_CODE.test(pattern) || ONLY_FORMATTER.has(pattern) || OWN_CONFIG.has(pattern)),
    ).toBe(true);
    expect(patterns.length).toBeGreaterThan(5);
  });
});
