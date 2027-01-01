import { cpSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { generateKey } from '@marmeon/encryption';
import { describe, expect, it } from 'vitest';
import { tempDir, workspaceTempDir } from '../../../scripts/test/temp-dir.js';
import { marmeon, repo } from './__fixtures__/cli.js';

const blank = join(repo, 'apps/blank-app');
const env = (root: string) => ({
  DB_DATABASE: join(root, 'storage/app.sqlite'),
  NODE_ENV: 'development',
  APP_KEY: generateKey(),
  APP_NAME: 'Mark',
  APP_URL: 'https://example.test',
});

interface Fixture {
  /** Extra files, relative to the app. */
  files?: Record<string, string>;
  /** Source of `probe.ts`: what the app's provider and module bring. */
  probe?: string;
  /**
   * Source of a stub `tsc` (CommonJS): the app then gets a `node_modules` of its own, the one of the blank app linked entry by
   * entry, except `typescript`, which holds the stub.
   */
  tsc?: string;
}

/** A copy of the blank app (SQLite) with a `probe.ts` that `bootstrap/app.ts` lists as a provider and a module. */
function app({ files = {}, probe, tsc }: Fixture = {}): string {
  // In the workspace: the node_modules link of the app points into the repository's store. With the app in the OS
  // temp dir, every store folder lies outside the app's workspace and is checked one by one, so a runner folder that
  // fails the check would add a discovery warning to a test that expects none.
  const root = realpathSync(workspaceTempDir('marmeon-check-app-'));

  cpSync(blank, root, {
    recursive: true,
    filter: (source) =>
      !/[/\\](node_modules|\.marmeon|storage|dist)([/\\]|$)/.test(source.slice(blank.length)) && !/[/\\]\.env$/.test(source),
  });
  if (tsc === undefined) symlinkSync(join(blank, 'node_modules'), join(root, 'node_modules'), 'dir');
  else {
    mkdirSync(join(root, 'node_modules'));
    for (const name of readdirSync(join(blank, 'node_modules')))
      if (name !== 'typescript')
        symlinkSync(realpathSync(join(blank, 'node_modules', name)), join(root, 'node_modules', name), 'dir');
    mkdirSync(join(root, 'node_modules/typescript/bin'), { recursive: true });
    writeFileSync(
      join(root, 'node_modules/typescript/package.json'),
      JSON.stringify({ name: 'typescript', version: '0.0.0', bin: { tsc: 'bin/tsc.js' } }),
    );
    writeFileSync(join(root, 'node_modules/typescript/bin/tsc.js'), tsc);
  }

  mkdirSync(join(root, 'storage'));
  const all: Record<string, string> = { ...files };

  if (probe !== undefined) {
    all['probe.ts'] = probe;
    const entry = readFileSync(join(root, 'bootstrap/app.ts'), 'utf8')
      .replace('import { AppConfig }', "import { ProbeProvider, probeModule } from '../probe.ts';\nimport { AppConfig }")
      .replace('modules: [system],', 'modules: [system, probeModule],\n  providers: [ProbeProvider],');

    all['bootstrap/app.ts'] = entry;
  }

  for (const [name, text] of Object.entries(all)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), text);
  }

  return root;
}

/** `marmeon check` for the app checks only (no tsc, no oxlint): `--only` names what to run. */
const check = (root: string, args: string[], extra: Record<string, string> = {}) =>
  marmeon(root, ['check', ...args], { ...env(root), ...extra }, 90_000);

/** The app with its migrations run, so its readiness checks find their tables. */
function migrated(options: Fixture = {}): string {
  const root = app(options);

  expect(marmeon(root, ['migrate'], env(root), 60_000).code).toBe(0);

  return root;
}

const names = (stdout: string) => (JSON.parse(stdout).checks as { name: string }[]).map((report) => report.name);
const reportOf = (stdout: string, name: string) =>
  JSON.parse(stdout).checks.find((report: { name: string }) => report.name === name);

const PROBE = `
import { defineModule } from '@marmeon/core';
export class FooCheck {
  static check = 'foo';
  static phase = 'run' as const;
  handle() { return [{ severity: 'warning' as const, message: 'foo found something', file: 'src/foo.ts', line: 3, fix: 'do-the-thing' }]; }
}
export class BarCheck {
  static check = 'bar';
  static phase = 'build' as const;
  handle() { return []; }
}
export class ProbeProvider { static checks = [FooCheck]; }
export const probeModule = defineModule({ name: 'probe', checks: [BarCheck] });
`;

describe('marmeon check (the app)', { timeout: 120_000 }, () => {
  it('runs the checks of a provider and of a module, in the order build, run, readiness', () => {
    const { code, stdout } = check(migrated({ probe: PROBE }), [
      '--skip=types,lint,internal-imports,raw-sql,inner-html,agents,packages',
      '--json',
    ]);

    expect(code).toBe(0);
    expect(names(stdout)).toEqual([
      'boot',
      'route-types',
      'modules',
      'throttle',
      'package-migrations',
      'bar',
      'hsts',
      'db-types',
      'guard-slots',
      'foo',
      'readiness',
    ]);
    expect(reportOf(stdout, 'foo')).toMatchObject({
      status: 'warning',
      problems: [
        {
          severity: 'warning',
          message: 'foo found something',
          file: 'src/foo.ts',
          line: 3,
          column: null,
          code: null,
          fix: 'do-the-thing',
        },
      ],
    });
    expect(reportOf(stdout, 'bar')).toMatchObject({ status: 'passed', problems: [] });
    expect(reportOf(stdout, 'boot')).toMatchObject({ status: 'passed' });
  });

  it('reports a guard slot that has a listener and no binding as A8, and exits non-zero', () => {
    const probe = `
import { defineGuardSlot } from '@marmeon/auth';
import { defineModule, listen } from '@marmeon/core';
export const EditorSlot = defineGuardSlot('editor');
class RecordEditorSignIn { handle() {} }
export class ProbeProvider { boot() {} }
export const probeModule = defineModule({ name: 'probe', listeners: [listen(EditorSlot.events.SignedIn, RecordEditorSignIn as never)] });
`;
    const { code, stdout } = check(app({ probe }), ['--only=boot,guard-slots', '--json']);

    expect(code).toBe(1);
    const report = reportOf(stdout, 'guard-slots');

    expect(report.status).toBe('failed');
    expect(report.problems).toHaveLength(1);
    expect(report.problems[0]).toMatchObject({ severity: 'error', code: 'A8' });
    expect(report.problems[0].message).toContain("'editor'");
    expect(report.problems[0].message).toContain('RecordEditorSignIn');
  });

  it('keeps what a check silenced in its report, with the reason, and does not hide a silenced finding that has none', () => {
    const probe = `
export class QuietCheck {
  static check = 'quiet';
  static phase = 'build' as const;
  handle() {
    return {
      problems: [],
      silenced: [
        { severity: 'warning' as const, message: 'a postgres://u:geheim@h/db one', file: 'src/a.ts', line: 2, reason: 'checked by hand' },
        { severity: 'error' as const, message: 'no reason', file: 'src/b.ts', line: 3 },
        'not a finding',
      ],
    };
  }
}
export class ProbeProvider { static checks = [QuietCheck]; }
export const probeModule = { name: 'probe' };
`;
    const { code, stdout } = check(app({ probe }), ['--only=quiet', '--json']);

    expect(code).toBe(1);
    const report = reportOf(stdout, 'quiet');

    expect(report).toMatchObject({ status: 'failed', silenced: [{ file: 'src/a.ts', line: 2, reason: 'checked by hand' }] });
    expect(report.silenced).toHaveLength(1);
    expect(report.silenced[0].message).not.toContain('geheim');
    expect(report.problems.map((problem: { severity: string; message: string }) => problem.severity)).toEqual(['error', 'error']);
    expect(report.problems[0].message).toContain('without a reason');
    expect(report.problems[1].message).toContain('no CheckProblem');
  });

  it('cuts the reason of a silenced finding to 200 characters and writes its control characters out', () => {
    const probe = `
export class LongCheck {
  static check = 'long';
  static phase = 'build' as const;
  handle() {
    return { problems: [], silenced: [{ severity: 'warning' as const, message: 'm', file: 'src/a.ts', line: 1, reason: '\\u001b[31mab\\ncd' + 'x'.repeat(300) }] };
  }
}
export class ProbeProvider { static checks = [LongCheck]; }
export const probeModule = { name: 'probe' };
`;
    const root = app({ probe });
    const reason: string = reportOf(check(root, ['--only=long', '--json']).stdout, 'long').silenced[0].reason;

    expect(reason).toBe(`\\x1b[31mab\\x0acd${'x'.repeat(190)}`);
    const text = check(root, ['--only=long']);

    expect(text.stdout).toContain(reason);
    expect(text.stdout).not.toContain('\u001b[31m');
  });

  it('says a check must return findings or { problems, silenced } when it returns something else', () => {
    const probe = `
export class OddCheck {
  static check = 'odd';
  static phase = 'build' as const;
  handle() { return 'nonsense' as never; }
}
export class ProbeProvider { static checks = [OddCheck]; }
export const probeModule = { name: 'probe' };
`;
    const { code, stdout } = check(app({ probe }), ['--only=odd', '--json']);

    expect(code).toBe(3);
    expect(reportOf(stdout, 'odd')).toMatchObject({
      status: 'error',
      reason: 'handle() must return a list of findings, or { problems, silenced }',
    });
  });

  it('shows the checks of a package in the text', () => {
    const { code, stdout, stderr } = check(app({ probe: PROBE }), ['--only=foo']);

    expect(code).toBe(0);
    expect(stderr).toContain('foo — 1 warning');
    expect(stdout).toContain('src/foo.ts:3  foo found something');
    expect(stdout).toContain('$ do-the-thing');
  });

  it('runs the readiness checks of static health without a change, and --skip=readiness leaves them out', () => {
    const probe = `${PROBE}
export class DownCheck { static check = 'cache-down'; handle() { throw new Error('connect failed postgres://u:geheim@h/db'); } }
(ProbeProvider as { health?: unknown }).health = [DownCheck];
`;
    const root = migrated({ probe });
    const failed = check(root, ['--only=readiness', '--json']);

    expect(failed.code).toBe(1);
    expect(reportOf(failed.stdout, 'readiness')).toMatchObject({
      status: 'failed',
      problems: [{ severity: 'error', rule: 'cache-down' }],
    });
    expect(reportOf(failed.stdout, 'readiness').problems[0].message).toMatch(/^cache-down: connect failed /);
    // The password of the connection URL is in no output, with or without --json.
    expect(failed.stdout + failed.stderr).not.toContain('geheim');
    const text = check(root, ['--only=readiness']);

    expect(text.code).toBe(1);
    expect(text.stdout).toContain('cache-down: connect failed');
    expect(text.stdout + text.stderr).not.toContain('geheim');
    // CI without services.
    const skipped = check(root, ['--skip=types,lint,internal-imports,raw-sql,inner-html,agents,packages,readiness']);

    expect(skipped.code).toBe(0);
    expect(skipped.stdout).not.toContain('readiness');
  });

  it('gives a readiness check that hangs its time limit', () => {
    const probe = `${PROBE}
export class SlowCheck { static check = 'slow'; static timeout = { milliseconds: 100 }; handle() { return new Promise(() => {}); } }
(ProbeProvider as { health?: unknown }).health = [SlowCheck];
`;
    const { code, stdout } = check(migrated({ probe }), ['--only=readiness', '--json']);

    expect(code).toBe(1);
    expect(reportOf(stdout, 'readiness').problems[0]).toMatchObject({ message: 'slow took longer than 100 ms' });
  });

  it('fails boot with the code and the fix of an invalid configuration, and skips the run checks', () => {
    const { code, stdout } = check(
      app({ probe: PROBE }),
      ['--skip=types,lint,internal-imports,raw-sql,inner-html,agents,packages', '--json'],
      { APP_KEY: '' },
    );

    expect(code).toBe(1);
    expect(reportOf(stdout, 'boot')).toMatchObject({ status: 'failed', problems: [{ severity: 'error', code: 'K6' }] });
    expect(reportOf(stdout, 'boot').problems[0].fix).toEqual(expect.any(String));
    // The build phase needs no secret: its checks ran, the run checks and readiness were left out.
    expect(reportOf(stdout, 'bar').status).toBe('passed');
    for (const name of ['db-types', 'foo', 'readiness'])
      expect(reportOf(stdout, name)).toMatchObject({ status: 'skipped', reason: 'the app did not load' });
  });

  it('fails boot when the build phase fails, and skips every check that needs the app', () => {
    const probe = `${PROBE}
class A { static command = 'dup'; handle() { return 0; } }
class B { static command = 'dup'; handle() { return 0; } }
(ProbeProvider as { commands?: unknown }).commands = [A, B];
`;
    const { code, stdout } = check(app({ probe }), [
      '--skip=types,lint,internal-imports,raw-sql,inner-html,agents,packages',
      '--json',
    ]);

    expect(code).toBe(1);
    expect(reportOf(stdout, 'boot')).toMatchObject({ status: 'failed', problems: [{ code: 'K8' }] });
    // Those of the installed packages are known without the app; a check only the app adds (`foo`, `bar`) is not.
    for (const name of ['route-types', 'modules', 'db-types', 'readiness']) {
      expect(reportOf(stdout, name)).toMatchObject({ status: 'skipped', reason: 'the app did not load' });
    }

    expect(names(stdout)).not.toContain('foo');
  });

  it('is an error, exit 3, when the app does not load and boot is not selected', () => {
    const probe = `${PROBE}
class A { static command = 'dup'; handle() { return 0; } }
class B { static command = 'dup'; handle() { return 0; } }
(ProbeProvider as { commands?: unknown }).commands = [A, B];
`;
    const { code, stdout } = check(app({ probe }), ['--only=route-types', '--json']);

    expect(code).toBe(3);
    expect(reportOf(stdout, 'route-types')).toMatchObject({ status: 'error' });
    expect(reportOf(stdout, 'route-types').reason).toContain('Two commands are named "dup"');
  });

  it('never prints a secret that a start error names, with or without --json', () => {
    const probe = `${PROBE}
(ProbeProvider.prototype as { register?: unknown }).register = () => {
  throw new Error('cannot connect: password=hunter2 postgres://u:s3cret@h/db');
};
`;
    const root = app({ probe });

    for (const args of [['--only=boot'], ['--only=boot', '--json']]) {
      const { code, stdout, stderr } = check(root, args);

      expect(code).toBe(1);
      expect(stdout + stderr).toContain('cannot connect');
      for (const secret of ['hunter2', 's3cret']) expect(stdout + stderr).not.toContain(secret);
    }
  });

  describe('the additions of the app to the redactor, for an app that did not start', () => {
    // The app's own definition, with a provider that fails while registering and quotes a key of the app's partner (built at run time).
    const definition = (redact: string) => `
import { join } from 'node:path';
import { defineApplication } from '@marmeon/core';
import system from '#modules/system';
import { AppConfig } from '../config/app.ts';
import { ProbeProvider } from '../probe.ts';

export default defineApplication({
  root: join(import.meta.dirname, '..'),
  config: [AppConfig],
  modules: [system],
  providers: [ProbeProvider],
  redact: ${redact},
});
`;
    const probe = `
export class ProbeProvider {
  register() {
    throw new Error('the partner refused ' + ['wa', 'live', 'q8fz0kzb3t5wyvlp9nr2xcj7'].join('_'));
  }
}
`;
    const key = ['wa', 'live', 'q8fz0kzb3t5wyvlp9nr2xcj7'].join('_');

    it('masks what the report quotes with the patterns of the definition', () => {
      const root = app({
        files: { 'probe.ts': probe, 'bootstrap/app.ts': definition('{ patterns: [/\\bwa_live_[a-z0-9]{24}\\b/] }') },
      });
      const { code, stdout, stderr } = check(root, ['--only=boot', '--json']);

      expect(code).toBe(1);
      expect(reportOf(stdout, 'boot').problems[0].message).toContain('the partner refused [redacted]');
      expect(stdout + stderr).not.toContain(key);
      const plain = check(root, ['--only=boot']);

      expect(plain.stdout + plain.stderr).not.toContain(key);
      // Without the boot check selected, the check that could not run says why, masked as well.
      const other = check(root, ['--only=route-types', '--json']);

      expect(reportOf(other.stdout, 'route-types').reason).toContain('the partner refused [redacted]');
      expect(other.stdout + other.stderr).not.toContain(key);
    });

    it('masks a failure that arrives while the report of an app that did not start is built, with the patterns of the definition', () => {
      // The definition leaves an unhandled rejection behind when `marmeon check` reads it after it installed its own handler.
      const redact = `{
        get keys() {
          if (process.listenerCount('unhandledRejection') > 0) void Promise.reject(new Error('left behind ' + ['wa', 'live', 'q8fz0kzb3t5wyvlp9nr2xcj7'].join('_')));
          return [];
        },
        patterns: [/\\bwa_live_[a-z0-9]{24}\\b/],
      }`;
      const root = app({
        files: {
          'probe.ts': 'export class ProbeProvider { register() { throw new Error("the partner refused"); } }',
          'bootstrap/app.ts': definition(redact),
        },
      });
      const { stdout, stderr } = check(root, ['--only=boot', '--json']);

      expect(JSON.parse(stdout).warnings).toEqual(expect.arrayContaining([expect.stringContaining('left behind [redacted]')]));
      expect(stdout + stderr).not.toContain(key);
    });

    it('stops the start of an app with a pattern it refuses (K15), before the provider runs', () => {
      const root = app({ files: { 'probe.ts': probe, 'bootstrap/app.ts': definition('{ patterns: [/(a+)+$/] }') } });
      const { code, stdout, stderr } = check(root, ['--only=boot', '--json']);

      expect(code).toBe(1);
      expect(reportOf(stdout, 'boot')).toMatchObject({ status: 'failed', problems: [{ severity: 'error', code: 'K15' }] });
      // The provider never registered: its error is not in the report.
      expect(stdout + stderr).not.toContain('the partner refused');
    });
  });

  it('reports a route that does not say who may call it, with H3 and its place', () => {
    const routes = `
import { defineModule } from '@marmeon/core';
import { defineRoutes } from '@marmeon/router';
export default defineModule({ name: 'open', routes: defineRoutes((Route) => { Route.get('/open', () => 'x').name('open'); }) });
`;
    const root = app({ files: { 'modules/open/index.ts': routes } });

    writeFileSync(
      join(root, 'bootstrap/app.ts'),
      readFileSync(join(root, 'bootstrap/app.ts'), 'utf8')
        .replace('import { AppConfig }', "import open from '#modules/open';\nimport { AppConfig }")
        .replace('modules: [system]', 'modules: [system, open]'),
    );
    const { code, stdout } = check(root, ['--only=route-types', '--json']);

    expect(code).toBe(1);
    expect(reportOf(stdout, 'route-types')).toMatchObject({ status: 'failed' });
    const problem = reportOf(stdout, 'route-types').problems.find((found: { code: string | null }) => found.code === 'H3');

    expect(problem).toMatchObject({ severity: 'error', code: 'H3', file: 'modules/open/index.ts' });
    expect(problem.message).toContain('GET /open (open) does not say who may call it');
  });

  it('reports a route with two middleware that add the same key, with H8, the key and both layers', () => {
    const routes = `
import { defineModule } from '@marmeon/core';
import { defineMiddleware, defineRoutes, everyone } from '@marmeon/router';
const first = defineMiddleware('first', (_ctx, next) => next({ team: 1 }), { adds: ['team'] });
const second = defineMiddleware('second', (_ctx, next) => next({ team: 2 }), { adds: ['team'] });
export default defineModule({ name: 'twice', routes: defineRoutes((Route) => { Route.authorize(everyone).middleware(first).middleware(second).get('/twice', () => 'x').name('twice'); }) });
`;
    const root = app({ files: { 'modules/twice/index.ts': routes } });

    writeFileSync(
      join(root, 'bootstrap/app.ts'),
      readFileSync(join(root, 'bootstrap/app.ts'), 'utf8')
        .replace('import { AppConfig }', "import twice from '#modules/twice';\nimport { AppConfig }")
        .replace('modules: [system]', 'modules: [system, twice]'),
    );
    const { code, stdout } = check(root, ['--only=route-types', '--json']);

    expect(code).toBe(1);
    const problem = reportOf(stdout, 'route-types').problems.find((found: { code: string | null }) => found.code === 'H8');

    expect(problem).toMatchObject({ severity: 'error', code: 'H8', file: 'modules/twice/index.ts' });
    expect(problem.message).toContain('GET /twice: "first" and "second" both add "team" to the context');
  });

  it('reports a route that two guards claim, with A9, its place and the redacted path, and nothing for a route of one guard', () => {
    const routes = `
import { defineModule } from '@marmeon/core';
import { authenticate, defineGuard } from '@marmeon/auth';
import { defineRoutes, everyone } from '@marmeon/router';
class OfficeUsers {}
const OfficeGuard = defineGuard('office', { users: OfficeUsers as never, tablePrefix: 'office_' });
export default defineModule({ name: 'twoguards', routes: defineRoutes((Route) => {
  const open = Route.authorize(everyone);
  open.middleware(OfficeGuard.guest({ homeRoute: 'home' } as never)).middleware(authenticate()).get('/mixed', () => 'x').name('mixed');
  open.middleware(authenticate()).get('/fine', () => 'x').name('home');
  open.middleware(OfficeGuard.guest({ homeRoute: 'home' } as never)).get('/also-fine', () => 'x');
}) });
`;
    const root = app({ files: { 'modules/twoguards/index.ts': routes } });

    writeFileSync(
      join(root, 'bootstrap/app.ts'),
      readFileSync(join(root, 'bootstrap/app.ts'), 'utf8')
        .replace('import { AppConfig }', "import twoguards from '#modules/twoguards';\nimport { AppConfig }")
        .replace('modules: [system]', 'modules: [system, twoguards]'),
    );
    const { code, stdout } = check(root, ['--only=route-types', '--json']);

    expect(code).toBe(1);
    const found = reportOf(stdout, 'route-types').problems.filter((problem: { code: string | null }) => problem.code === 'A9');

    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({
      severity: 'error',
      code: 'A9',
      file: 'modules/twoguards/index.ts',
      docs: 'docs/errors.md#server-error-codes',
    });
    expect(found[0].message).toContain('GET /mixed: ');
    expect(found[0].message).toContain('a route belongs to one guard');
  });

  it('sees the global middleware of the definition, which the router only gets at boot: a guard in it and a route of another guard is A9', () => {
    const guards = `
import { defineGuard } from '@marmeon/auth';
class OfficeUsers {}
export const OfficeGuard = defineGuard('office', { users: OfficeUsers as never, tablePrefix: 'office_' });
`;
    const routes = `
import { defineModule } from '@marmeon/core';
import { authenticate } from '@marmeon/auth';
import { defineRoutes, everyone } from '@marmeon/router';
export default defineModule({ name: 'globalguard', routes: defineRoutes((Route) => {
  Route.authorize(everyone).middleware(authenticate()).get('/mixed', () => 'x').name('mixed');
}) });
`;
    const root = app({ files: { 'guards.ts': guards, 'modules/globalguard/index.ts': routes } });
    const entry = readFileSync(join(root, 'bootstrap/app.ts'), 'utf8')
      .replace(
        'import { AppConfig }',
        "import globalguard from '#modules/globalguard';\nimport { OfficeGuard } from '../guards.ts';\nimport { AppConfig }",
      )
      .replace('modules: [system]', 'modules: [system, globalguard]')
      .replace('global: [', "global: [OfficeGuard.guest({ homeRoute: 'mixed' } as never), ");

    writeFileSync(join(root, 'bootstrap/app.ts'), entry);
    const { code, stdout } = check(root, ['--only=route-types', '--json']);

    expect(code).toBe(1);
    const found = reportOf(stdout, 'route-types').problems.filter((problem: { code: string | null }) => problem.code === 'A9');

    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ severity: 'error', file: 'modules/globalguard/index.ts' });
    expect(found[0].message).toContain('GET /mixed: ');
  });

  it('warns, with H15 and the place of the second, about two routes with the same method and path', () => {
    const module = (name: string, body: string) => `
import { defineModule } from '@marmeon/core';
import { defineRoutes, everyone } from '@marmeon/router';
export default defineModule({ name: '${name}', routes: defineRoutes((Route) => {
${body}
}) });
`;
    const root = app({
      files: {
        'modules/first/index.ts': module('first', "  Route.authorize(everyone).get('/notes/:id', () => 'a').name('first.show');"),
        'modules/second/index.ts': module(
          'second',
          "  Route.authorize(everyone).get('/notes/:note', () => 'b').name('second.show');",
        ),
      },
    });

    writeFileSync(
      join(root, 'bootstrap/app.ts'),
      readFileSync(join(root, 'bootstrap/app.ts'), 'utf8')
        .replace(
          'import { AppConfig }',
          "import first from '#modules/first';\nimport second from '#modules/second';\nimport { AppConfig }",
        )
        .replace('modules: [system]', 'modules: [system, first, second]'),
    );
    const { stdout } = check(root, ['--only=route-types', '--json']);
    const problem = reportOf(stdout, 'route-types').problems.find((found: { code: string | null }) => found.code === 'H15');

    expect(problem).toMatchObject({ severity: 'warning', code: 'H15', file: 'modules/second/index.ts', line: 5 });
    expect(problem.message).toContain(
      'GET /notes/:note (modules/second/index.ts:5) never answers: GET /notes/:id (modules/first/index.ts:5)',
    );
  });

  it('reports out-of-date generated types with the command that fixes them, and nothing once they are current', () => {
    const root = migrated({
      files: { 'modules/system/jobs/Send.ts': "export class SendJob {\n  static readonly job = 'system.send';\n}\n" },
    });

    rmSync(join(root, 'bootstrap/routes.ts'));
    rmSync(join(root, 'bootstrap/database.d.ts'));
    const first = check(root, ['--only=route-types,db-types', '--json']);

    expect(first.code).toBe(1);
    expect(reportOf(first.stdout, 'route-types').problems[0]).toMatchObject({
      severity: 'error',
      message: 'bootstrap/routes.ts does not exist',
      fix: 'marmeon route:types',
    });
    expect(reportOf(first.stdout, 'db-types').problems[0]).toMatchObject({
      severity: 'error',
      message: 'bootstrap/database.d.ts does not exist',
      fix: 'marmeon db:types',
    });
    expect(marmeon(root, ['route:types'], env(root)).code).toBe(0);
    expect(marmeon(root, ['db:types'], env(root)).code).toBe(0);
    expect(check(root, ['--only=route-types,db-types', '--json']).code).toBe(0);
    writeFileSync(join(root, 'bootstrap/routes.ts'), `${readFileSync(join(root, 'bootstrap/routes.ts'), 'utf8')}\n// edited\n`);
    writeFileSync(
      join(root, 'bootstrap/database.d.ts'),
      `${readFileSync(join(root, 'bootstrap/database.d.ts'), 'utf8')}\n// edited\n`,
    );
    const stale = check(root, ['--only=boot,route-types,modules,db-types,readiness', '--json']);

    expect(stale.code).toBe(1);
    // The variants of the app's checks, pinned beside the tools' document.
    // The stored sample predates the causes in the db-types message; the assertion below pins that text, the sample the rest of the format.
    const sample = readFileSync(new URL('./__fixtures__/formats/cli-check/v1-app.json', import.meta.url), 'utf8').replace(
      'database.d.ts is out of date"',
      'database.d.ts is out of date — a migration or a module\'s `exposes` may have changed"',
    );

    expect(JSON.parse(stale.stdout)).toMatchObject(JSON.parse(sample));
    expect(reportOf(stale.stdout, 'route-types').problems[0]).toMatchObject({
      message: 'bootstrap/routes.ts is out of date',
      file: 'bootstrap/routes.ts',
      fix: 'marmeon route:types',
    });
    expect(reportOf(stale.stdout, 'db-types').problems[0]).toMatchObject({
      message: "bootstrap/database.d.ts is out of date — a migration or a module's `exposes` may have changed",
      file: 'bootstrap/database.d.ts',
      fix: 'marmeon db:types',
    });
  });

  it('names a generated file of another Marmeon version with its code, and the command that writes it again', () => {
    const root = migrated({});

    for (const file of ['bootstrap/routes.ts', 'bootstrap/database.d.ts']) {
      writeFileSync(join(root, file), readFileSync(join(root, file), 'utf8').replace(/^\/\/ @marmeon-format \d+\n/m, ''));
    }

    const { code, stdout } = check(root, ['--only=route-types,db-types', '--json']);

    expect(code).toBe(1);
    expect(JSON.parse(stdout)).toMatchObject(
      JSON.parse(readFileSync(new URL('./__fixtures__/formats/cli-check/v1-app-other-version.json', import.meta.url), 'utf8')),
    );
  });

  it('warns about a job class no module lists, and exits 0', () => {
    const root = app({
      files: { 'modules/system/jobs/Send.ts': "export class SendJob {\n  static readonly job = 'system.send';\n}\n" },
    });
    const { code, stdout } = check(root, ['--only=modules', '--json']);

    expect(code).toBe(0);
    expect(reportOf(stdout, 'modules')).toMatchObject({
      status: 'warning',
      problems: [{ severity: 'warning', file: 'modules/system/jobs/Send.ts' }],
    });
  });

  it('does not warn about a job class a provider lists, and still warns about one it does not', () => {
    const probe = `
import { defineModule, providerJobs } from '@marmeon/core';
import { ListedJob } from './modules/system/jobs/Listed.ts';
export class ProbeProvider { static [providerJobs] = [ListedJob]; }
export const probeModule = defineModule({ name: 'probe' });
`;
    const files = {
      'modules/system/jobs/Listed.ts': "export class ListedJob {\n  static readonly job = 'system.listed';\n  handle() {}\n}\n",
      'modules/system/jobs/Unlisted.ts': "export class UnlistedJob {\n  static readonly job = 'system.unlisted';\n}\n",
    };
    const { code, stdout } = check(app({ files, probe }), ['--only=modules', '--json']);

    expect(code).toBe(0);
    const problems = reportOf(stdout, 'modules').problems;

    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatchObject({ severity: 'warning', file: 'modules/system/jobs/Unlisted.ts' });
  });

  it('stops the start on a check name taken twice, naming both sources', () => {
    const probe = `${PROBE}
export class OtherFoo { static check = 'foo'; static phase = 'run' as const; handle() { return []; } }
(probeModule as { checks?: unknown }).checks = [OtherFoo];
`;
    const { code, stdout } = check(app({ probe }), ['--only=boot', '--json']);

    expect(code).toBe(1);
    expect(reportOf(stdout, 'boot').problems[0].message).toMatch(
      /Two checks are named "foo": FooCheck \(ProbeProvider\) and OtherFoo \(module probe\)/,
    );
  });

  it("stops the start on a check named like one of marmeon's own", () => {
    const probe = `${PROBE}
export class Types { static check = 'types'; static phase = 'run' as const; handle() { return []; } }
(ProbeProvider as { checks?: unknown }).checks = [Types];
`;
    const { code, stdout } = check(app({ probe }), ['--only=boot', '--json']);

    expect(code).toBe(1);
    expect(reportOf(stdout, 'boot').problems[0].message).toContain('"types" is one of marmeon\'s own checks');
  });

  it('stops the start on a check name that is not kebab-case', () => {
    const probe = `${PROBE}
export class Odd { static check = 'Not Kebab'; static phase = 'run' as const; handle() { return []; } }
(ProbeProvider as { checks?: unknown }).checks = [Odd];
`;
    const { stdout } = check(app({ probe }), ['--only=boot', '--json']);

    expect(reportOf(stdout, 'boot').problems[0].message).toContain('needs a `static check` in kebab-case');
  });

  it('makes a check that throws an error, exit 3, and still shuts the app down', () => {
    const log = join(realpathSync(tempDir('marmeon-check-log-')), 'shutdown.log');
    const probe = `${PROBE}
import { appendFileSync } from 'node:fs';
export class Throws { static check = 'throws'; static phase = 'run' as const; handle(): never { throw new Error('boom'); } }
export class Spy { shutdown() { appendFileSync(${JSON.stringify(log)}, 'down\\n'); } }
(ProbeProvider as { checks?: unknown }).checks = [FooCheck, Throws];
(ProbeProvider.prototype as { shutdown?: unknown }).shutdown = Spy.prototype.shutdown;
`;
    const { code, stdout } = check(app({ probe }), ['--only=throws,foo', '--json']);

    expect(code).toBe(3);
    expect(reportOf(stdout, 'throws')).toMatchObject({ status: 'error', reason: 'boom' });
    // One check failing does not hide another's result.
    expect(names(stdout)).toEqual(['foo', 'throws']);
    expect(reportOf(stdout, 'foo').status).toBe('warning');
    expect(readFileSync(log, 'utf8')).toBe('down\n');
  });

  it('answers a name no check has, after the app loaded, with exit 2', () => {
    const { code, stderr } = check(app({ probe: PROBE }), ['--only=nope']);

    expect(code).toBe(2);
    expect(stderr).toContain('--only names no check: nope');
    expect(stderr).toContain('foo');
  });

  it('warns about a name nobody knows when the app did not load, and fails on the boot instead of exit 2', () => {
    const probe = `${PROBE}
(ProbeProvider.prototype as { register?: unknown }).register = () => {
  throw new Error('no start');
};
`;
    const { code, stdout } = check(app({ probe }), ['--only=fooo', '--json']);

    expect(code).toBe(1);
    const document = JSON.parse(stdout);

    expect(names(stdout)).toEqual(['boot']);
    expect(document.warnings).toEqual([
      'The app did not load, so the checks it adds itself are not in this report.',
      'No check is known by the name fooo: they may be checks the app adds itself.',
    ]);
  });

  it('says in the warnings that the checks of the app are not in the report when it did not load', () => {
    const probe = `${PROBE}
(ProbeProvider.prototype as { register?: unknown }).register = () => {
  throw new Error('no start');
};
`;
    const { stdout, stderr } = check(app({ probe }), ['--only=boot', '--json']);

    expect(JSON.parse(stdout).warnings).toEqual(['The app did not load, so the checks it adds itself are not in this report.']);
    expect(stderr).toBe('');
    expect(check(app({ probe }), ['--only=boot']).stderr).toContain(
      'The app did not load, so the checks it adds itself are not in this report.',
    );
  });

  it('answers --only and --skip that leave nothing with exit 2', () => {
    const { code } = check(app({ probe: PROBE }), ['--only=foo', '--skip=foo']);

    expect(code).toBe(2);
  });

  it('keeps the other results when a check throws what is no Error, or an error whose message is no string', () => {
    const probe = `${PROBE}
export class Naked { static check = 'naked'; static phase = 'run' as const; handle(): never { throw Object.create(null); } }
export class Numbered { static check = 'numbered'; static phase = 'build' as const; handle(): never { throw Object.assign(new Error('x'), { message: 42 }); } }
(ProbeProvider as { checks?: unknown }).checks = [FooCheck, Naked, Numbered];
`;
    const { code, stdout } = check(app({ probe }), ['--only=boot,foo,naked,numbered', '--json']);

    expect(code).toBe(3);
    expect(reportOf(stdout, 'naked')).toMatchObject({ status: 'error', reason: 'a value that is no Error' });
    expect(reportOf(stdout, 'numbered')).toMatchObject({ status: 'error', reason: '(no message)' });
    expect(reportOf(stdout, 'boot').status).toBe('passed');
    expect(reportOf(stdout, 'foo').status).toBe('warning');
  });

  it('keeps stdout to the document with --json, whatever a check writes to it', () => {
    const probe = `${PROBE}
export class Chatty { static check = 'chatty'; static phase = 'run' as const; handle() { console.log('hello'); console.info('info'); process.stdout.write('raw\\n'); return []; } }
(ProbeProvider as { checks?: unknown }).checks = [Chatty];
`;
    const { code, stdout, stderr } = check(app({ probe }), ['--only=chatty', '--json']);

    expect(code).toBe(0);
    expect(JSON.parse(stdout)).toMatchObject({ format: 1, ok: true });
    expect(stderr).toContain('hello');
    expect(stderr).toContain('raw');
  });

  it('ends by itself although a check left a timer and a promise that never settles, and says so', () => {
    const probe = `${PROBE}
export class Hangs { static check = 'hangs'; static phase = 'run' as const; static timeout = { milliseconds: 300 }; handle() { setInterval(() => {}, 1000); return new Promise(() => {}); } }
(ProbeProvider as { checks?: unknown }).checks = [Hangs];
`;
    const { code, stdout } = check(app({ probe }), ['--only=hangs,boot', '--json']);

    expect(code).toBe(3);
    expect(reportOf(stdout, 'hangs')).toMatchObject({ status: 'error', reason: 'took longer than 300 ms' });
    expect(reportOf(stdout, 'boot').status).toBe('passed');
  });

  describe('failures outside the app checks', () => {
    // Built at run time, so the literal is no token-shaped string in the source.
    const marker = ['st', 'ray', 'k3v9q0d2mz'].join('_');
    const masked = (root: string) => {
      const entry = join(root, 'bootstrap/app.ts');

      writeFileSync(
        entry,
        readFileSync(entry, 'utf8').replace(
          'defineApplication({',
          'defineApplication({ redact: { patterns: [/\\bst_ray_[a-z0-9]{10}\\b/] },',
        ),
      );

      return root;
    };
    // Waits until the probe has thrown (its marker file), then ends. It also ends by itself after 30 s, so a red run leaves nothing behind.
    const TSC = `
const { existsSync } = require('node:fs');
const { join } = require('node:path');
const root = process.argv[process.argv.indexOf('-p') + 1];
const started = Date.now();
const timer = setInterval(() => {
  if (existsSync(join(root, 'storage/thrown')) || Date.now() - started > 30000) {
    clearInterval(timer);
    setTimeout(() => process.exit(0), 300);
  }
}, 50);
`;

    // The check `late` throws once the listener of runAppChecks has come off (the one of the command stays): the count is below its baseline.
    const lateProbe = (message: string, extra = '') =>
      `${PROBE}
export class Late {
  static check = 'late'; static phase = 'run' as const;
  handle() {
    const baseline = process.listenerCount('uncaughtException');
    const started = Date.now();
    const timer = setInterval(() => {
      // The limit is a backstop: the test fails on its assertions, nothing hangs.
      if (process.listenerCount('uncaughtException') < baseline || Date.now() - started > 20000) {
        clearInterval(timer);
        writeFileSync(new URL('./storage/thrown', import.meta.url), '1');
        throw new Error('${message}');
      }
    }, 10);
    timer.unref();
    return [];
  }
}
(ProbeProvider as { checks?: unknown }).checks = [Late];
${extra}`.replace('import { defineModule }', "import { writeFileSync } from 'node:fs';\nimport { Redactor, defineModule }");

    it('masks a failure that app code throws while tsc still runs, and exits 3', () => {
      const probe = lateProbe(`lost ${marker}`);
      const root = masked(app({ probe, tsc: TSC }));
      const { code, stdout, stderr } = check(root, ['--only=late,types', '--json']);
      const document = JSON.parse(stdout);

      expect(document.exitCode).toBe(3);
      expect(code).toBe(3);
      expect(reportOf(stdout, 'types').status).toBe('passed');
      expect(reportOf(stdout, 'late')).toMatchObject({
        status: 'passed',
        problems: [],
      });
      expect(document.warnings).toHaveLength(1);
      expect(document.warnings[0]).toMatch(/^Unhandled failure that belongs to no check: /);
      expect(document.warnings[0]).toMatch(/lost \[redacted\]/);
      expect(stdout + stderr).not.toContain(marker);
      expect(stdout + stderr).not.toMatch(/\n\s+at /);
    });

    it('keeps a failure that the shutdown of the app leaves behind as its very last step, masked, and exits 3', () => {
      // The shutdown of a build app calls no provider, so the probe replaces the one of the application: it waits until the tools are
      // done (the shutdown is the last thing the command waits for), leaves a rejection and returns, with no `await` after it.
      const probe = `import { Application } from '@marmeon/core';
${PROBE}
Application.prototype.shutdown = async function () { await new Promise((resolve) => setTimeout(resolve, 1500)); void Promise.reject(new Error('drain ${marker}')); };
`;
      // `bar` is skipped but known, so the app loads and no check of it runs: build.shutdown() of the command is the last step.
      const { code, stdout, stderr } = check(masked(app({ probe, tsc: 'process.exit(0);' })), [
        '--only=types,bar',
        '--skip=bar',
        '--json',
      ]);
      const document = JSON.parse(stdout);

      expect(code).toBe(3);
      expect(reportOf(stdout, 'types').status).toBe('passed');
      expect(document.warnings).toHaveLength(1);
      expect(document.warnings[0]).toMatch(/^Unhandled failure that belongs to no check: .*drain \[redacted\]/);
      expect(stdout + stderr).not.toContain(marker);
    });

    it('masks a failure after the app checks with what the providers added to the redactor in boot()', () => {
      // Only the app that booted knows this pattern: the build app registers its providers and does not boot them.
      const added = ['boot', 'k3v9q0d2mz'].join('_');
      const probe = lateProbe(
        `lost ${added}`,
        '(ProbeProvider as { prototype: { boot?: unknown } }).prototype.boot = (app: { container: { make(token: unknown): Redactor } }) => { app.container.make(Redactor).addPatterns(/\\bboot_[a-z0-9]{10}\\b/); };',
      );
      const { code, stdout, stderr } = check(masked(app({ probe, tsc: TSC })), ['--only=late,types', '--json']);
      const document = JSON.parse(stdout);

      expect(code).toBe(3);
      expect(reportOf(stdout, 'late')).toMatchObject({ status: 'passed', problems: [] });
      expect(document.warnings).toHaveLength(1);
      expect(document.warnings[0]).toMatch(/lost \[redacted\]/);
      expect(stdout + stderr).not.toContain(added);
    });

    it('masks a failure that comes during boot() with the patterns that boot() adds before it', () => {
      const added = ['tok', 'k3v9q0d2mz'].join('_');
      // The rejection comes while the app boots, and the provider waits one real turn after it: the window never sees it.
      const probe = `${PROBE}
(ProbeProvider as { prototype: { boot?: unknown } }).prototype.boot = async (app: { container: { make(token: unknown): Redactor } }) => {
  app.container.make(Redactor).addPatterns(/\\btok_[a-z0-9]{10}\\b/);
  void Promise.reject(new Error('connect failed ${added}'));
  await new Promise((resolve) => setTimeout(resolve, 20));
};
`.replace('import { defineModule }', 'import { Redactor, defineModule }');
      const { stdout, stderr } = check(app({ probe }), ['--only=boot,foo', '--json']);
      const boot = reportOf(stdout, 'boot');

      expect(boot.status).toBe('failed');
      expect(JSON.stringify(boot.problems)).toContain('connect failed [redacted]');
      expect(stdout + stderr).not.toContain(added);
    });

    it('keeps the findings it has when a check that hangs ran out of time, and exits 1', () => {
      const probe = `${PROBE}
export class Done { static check = 'done'; static phase = 'build' as const; handle() { return [{ severity: 'error' as const, message: 'broken' }]; } }
export class Stuck { static check = 'stuck'; static phase = 'run' as const; static timeout = { milliseconds: 100 }; handle() { return new Promise(() => {}); } }
(ProbeProvider as { checks?: unknown }).checks = [Done, Stuck];
`;
      const { code, stdout } = check(app({ probe }), ['--only=done,stuck', '--json']);
      const document = JSON.parse(stdout);

      expect(code).toBe(1);
      expect(reportOf(stdout, 'done')).toMatchObject({ status: 'failed', problems: [{ message: 'broken' }] });
      expect(reportOf(stdout, 'stuck')).toMatchObject({ status: 'error', reason: 'took longer than 100 ms' });
      expect(document.warnings).toEqual([]);
    });

    it('still writes its report when the app waits on a failure the window took, and exits 3', () => {
      // The load waits on a timer that throws: the window takes the exception, the promise never settles and the loop runs empty.
      const probe = `${PROBE}
await new Promise((resolve) => setTimeout(() => { JSON.parse('{bad'); resolve(undefined); }, 10));
`;
      const { code, stdout, stderr } = check(masked(app({ probe })), ['--only=boot', '--json']);
      const document = JSON.parse(stdout);

      expect(code).toBe(3);
      expect(document).toMatchObject({ ok: false, exitCode: 3, checks: [] });
      expect(document.warnings).toEqual([
        expect.stringMatching(/^Unhandled failure that belongs to no check: /),
        'The event loop ran empty while app code still waited, so the run ended there.',
      ]);
      expect(stderr).not.toMatch(/\n\s+at /);
    });

    it('keeps the failure that a hanging boot() waited on, masked, with the check that was running, and exits 3', () => {
      // The boot waits on a timer that throws, and never resolves: runAppChecks holds the failure, the loop runs empty.
      const probe = `${PROBE}
(ProbeProvider as { prototype: { boot?: unknown } }).prototype.boot = () => new Promise(() => setTimeout(() => { throw new Error('boot failed ${marker}'); }, 10));
`;
      const { code, stdout, stderr } = check(masked(app({ probe })), ['--only=boot', '--json']);
      const document = JSON.parse(stdout);

      expect(code).toBe(3);
      expect(document).toMatchObject({ ok: false, exitCode: 3, checks: [] });
      expect(document.warnings).toEqual([
        expect.stringMatching(/^Unhandled failure while boot ran: boot failed \[redacted\]$/),
        'The event loop ran empty while app code still waited, so the run ended there.',
      ]);
      expect(stdout + stderr).not.toContain(marker);
      expect(stderr).not.toMatch(/\n\s+at /);
    });

    describe('when shutdown() of the app throws on a wrong call', () => {
      const probe = `import { Application } from '@marmeon/core';
${PROBE}
Application.prototype.shutdown = async function () { throw new Error('shutdown ${marker}'); };
`;

      it('says it masked, keeps the usage message and exit 2, and writes no document', () => {
        const { code, stdout, stderr } = check(masked(app({ probe })), ['--only=nope', '--json']);

        expect(code).toBe(2);
        expect(stdout).toBe('');
        expect(stderr).toContain('shutdown [redacted]');
        expect(stderr).toContain('names no check: nope');
        expect(stdout + stderr).not.toContain(marker);
        expect(stdout + stderr).not.toMatch(/\n\s+at /);
      });

      it('indents the lines after the first, so they cannot pass for lines of the report', () => {
        const multiline = probe.replace(`'shutdown ${marker}'`, "'shutdown\\n✓ boot\\n\\nPassed (exit 0).'");
        const { stderr } = check(masked(app({ probe: multiline })), ['--only=nope']);

        expect(stderr).toContain('shutdown\n  ✓ boot\n  \n  Passed (exit 0).');
        expect(stderr).not.toMatch(/^✓ boot$/m);
      });

      it('keeps the failures that came before, masked, and says them before the shutdown', () => {
        const before = `${probe}
void Promise.reject(new Error('load ${marker}'));
await new Promise((resolve) => setTimeout(resolve, 100));
`;
        const { code, stdout, stderr } = check(masked(app({ probe: before })), ['--only=nope']);

        expect(code).toBe(2);
        expect(stderr).toContain('names no check: nope');
        expect(stderr).toContain('shutdown [redacted]');
        expect(stderr).toContain('belongs to no check');
        expect(stderr).toContain('load [redacted]');
        expect(stderr.indexOf('load [redacted]')).toBeLessThan(stderr.indexOf('shutdown [redacted]'));
        expect(stdout + stderr).not.toContain(marker);
        expect(stdout + stderr).not.toMatch(/\n\s+at /);
      });
    });

    it('masks what the app checks threw after the boot with what a provider added to the redactor in boot()', () => {
      const bootMarker = ['boot', 'k3v9q0d2mz'].join('_');
      const registry = new URL('./check/registry.ts', import.meta.url).href;
      // The fourth call is the one of `runAppChecks` after the app booted (the command asks twice before, `runAppChecks` once).
      const probe = `import { Redactor } from '@marmeon/core';
import { CheckRegistry } from '${registry}';
${PROBE}
let calls = 0;
(ProbeProvider as { prototype: { register?: unknown; boot?: unknown } }).prototype.register = (container: { instance(token: unknown, value: unknown): void }) =>
  container.instance(CheckRegistry, { all() { if (++calls === 4) throw new Error('registry ${bootMarker}'); return []; } });
(ProbeProvider as { prototype: { boot?: unknown } }).prototype.boot = (app: { container: { make(token: unknown): Redactor } }) => { app.container.make(Redactor).addPatterns(/\\bboot_[a-z0-9]{10}\\b/); };
`;
      // `boot` has its report by then; `readiness` is the check that did not run, and says why.
      const { stdout, stderr } = check(app({ probe }), ['--only=boot,readiness', '--json']);

      expect(reportOf(stdout, 'readiness')).toMatchObject({
        status: 'error',
        reason: expect.stringContaining('registry [redacted]'),
      });
      expect(stdout + stderr).not.toContain(bootMarker);
    });

    describe('when the run of the app checks throws with no report left to carry it', () => {
      const registry = new URL('./check/registry.ts', import.meta.url).href;

      it('says it as a warning after the boot report exists, and exits 3', () => {
        // The fourth call is the one of `runAppChecks` after the app booted: `boot` has its report by then.
        const probe = `import { CheckRegistry } from '${registry}';
${PROBE}
let calls = 0;
(ProbeProvider as { prototype: { register?: unknown } }).prototype.register = (container: { instance(token: unknown, value: unknown): void }) =>
  container.instance(CheckRegistry, { all() { if (++calls === 4) throw new Error('registry ${marker}'); return []; } });
`;
        const { code, stdout, stderr } = check(masked(app({ probe })), ['--only=boot', '--json']);
        const document = JSON.parse(stdout);

        expect(code).toBe(3);
        expect(document).toMatchObject({ ok: false, exitCode: 3 });
        expect(reportOf(stdout, 'boot').status).toBe('passed');
        expect(document.warnings).toEqual([expect.stringMatching(/^marmeon check failed: .*registry \[redacted\]/)]);
        expect(stdout + stderr).not.toContain(marker);
      });

      it('says it as a warning when no app check is selected and the shutdown of the app throws, and exits 3', () => {
        const probe = `import { Application } from '@marmeon/core';
${PROBE}
Application.prototype.shutdown = async function () { throw new Error('shutdown ${marker}'); };
`;
        // `foo` is skipped, so the app loads, and no check of it runs: the shutdown of the command is the last step.
        const { code, stdout, stderr } = check(masked(app({ probe })), ['--only=packages', '--skip=foo', '--json']);
        const document = JSON.parse(stdout);

        expect(code).toBe(3);
        expect(document).toMatchObject({ ok: false, exitCode: 3 });
        expect(document.warnings).toEqual(['The app did not shut down cleanly: shutdown [redacted]']);
        expect(stdout + stderr).not.toContain(marker);
      });
    });

    describe('when the app does not shut down cleanly', () => {
      const said = 'The app did not shut down cleanly: ';
      // Built at run time; only the pattern that `boot()` adds covers it.
      const added = ['boot', 'k3v9q0d2mz'].join('_');

      it('says a shutdown() that throws after the app checks as a warning, masked, and exits 3', () => {
        const probe = `${PROBE}
(ProbeProvider as { prototype: { boot?: unknown } }).prototype.boot = (app: { container: { make(token: unknown): Redactor } }) => { app.container.make(Redactor).addPatterns(/\\bboot_[a-z0-9]{10}\\b/); };
(ProbeProvider as { prototype: { shutdown?: unknown } }).prototype.shutdown = async () => { throw new Error('refused ${added}'); };
`.replace('import { defineModule }', 'import { Redactor, defineModule }');
        const { code, stdout, stderr } = check(app({ probe }), ['--only=boot', '--json']);

        expect(code).toBe(3);
        expect(reportOf(stdout, 'boot').status).toBe('passed');
        expect(JSON.parse(stdout).warnings).toEqual([`${said}refused [redacted]`]);
        expect(stdout + stderr).not.toContain(added);
      });

      it('says each error when two providers fail to shut down', () => {
        const probe = `${PROBE}
(ProbeProvider as { prototype: { shutdown?: unknown } }).prototype.shutdown = async () => { throw new Error('first refused'); };
export class SecondProvider { shutdown() { throw new Error('second refused'); } }
`;
        const root = app({ probe });
        const entry = join(root, 'bootstrap/app.ts');

        writeFileSync(
          entry,
          readFileSync(entry, 'utf8')
            .replace('import { ProbeProvider,', 'import { ProbeProvider, SecondProvider,')
            .replace('providers: [ProbeProvider]', 'providers: [ProbeProvider, SecondProvider]'),
        );
        const { code, stdout } = check(root, ['--only=boot', '--json']);

        expect(code).toBe(3);
        expect(JSON.parse(stdout).warnings).toEqual([
          `${said}2 providers failed to shut down.`,
          `${said}second refused`,
          `${said}first refused`,
        ]);
      });

      it('keeps exit 1 and the finding when the shutdown fails too', () => {
        const probe = `${PROBE}
export class Done { static check = 'done'; static phase = 'build' as const; handle() { return [{ severity: 'error' as const, message: 'broken' }]; } }
(ProbeProvider as { checks?: unknown }).checks = [Done];
(ProbeProvider as { prototype: { shutdown?: unknown } }).prototype.shutdown = async () => { throw new Error('refused'); };
`;
        const { code, stdout } = check(app({ probe }), ['--only=boot,done', '--json']);

        expect(JSON.parse(stdout).warnings).toEqual([`${said}refused`]);
        expect(code).toBe(1);
        expect(reportOf(stdout, 'done')).toMatchObject({ status: 'failed', problems: [{ message: 'broken' }] });
      });

      it('keeps the report of boot when the shutdown of the build app throws synchronously', () => {
        const probe = `import { Application } from '@marmeon/core';
${PROBE}
Application.prototype.shutdown = function () { throw new Error('refused'); };
`;
        const { code, stdout } = check(app({ probe }), ['--only=boot', '--json']);

        expect(reportOf(stdout, 'boot').status).toBe('passed');
        expect(code).toBe(3);
        expect(JSON.parse(stdout).warnings).toEqual([`${said}refused`]);
      });

      it('names a provider whose shutdown() does not finish, and exits 3', () => {
        const probe = `${PROBE}
(ProbeProvider as { prototype: { shutdown?: unknown } }).prototype.shutdown = () => new Promise(() => {});
`;
        const { code, stdout } = check(app({ probe }), ['--only=boot', '--json'], { APP_SHUTDOWN_TIMEOUT_SECONDS: '0.5' });

        expect(code).toBe(3);
        expect(JSON.parse(stdout).warnings).toEqual([
          `${said}ProbeProvider.shutdown() did not finish within 0.5 s (APP_SHUTDOWN_TIMEOUT_SECONDS)`,
        ]);
      });

      it('keeps the usage message and exit 2 when the shutdown never finishes', () => {
        const probe = `import { Application } from '@marmeon/core';
${PROBE}
Application.prototype.shutdown = () => new Promise(() => {});
`;
        const { code, stderr } = check(app({ probe }), ['--only=nope'], { APP_SHUTDOWN_TIMEOUT_SECONDS: '0.5' });

        expect(code).toBe(2);
        expect(stderr).toContain('names no check: nope');
        expect(stderr).toContain(`${said}app.shutdown() did not finish within 3.5 s`);
        expect(stderr.indexOf('names no check')).toBeLessThan(stderr.indexOf(said));
      });
    });

    describe('when the command itself throws', () => {
      // A provider that replaces the registry of the checks with one that throws when the command asks it which checks exist.
      const registry = new URL('./check/registry.ts', import.meta.url).href;
      const probe = `import { CheckRegistry } from '${registry}';
${PROBE}
(ProbeProvider as { prototype: { register?: unknown } }).prototype.register = (container: { instance(token: unknown, value: unknown): void }) =>
  container.instance(CheckRegistry, { all() { throw new Error('registry ${marker}'); } });
void Promise.reject(new Error('load ${marker}'));
await new Promise((resolve) => setTimeout(resolve, 100));
`;

      it('writes the document with the error masked after the failures that came before, and exits 3', () => {
        const { code, stdout, stderr } = check(masked(app({ probe })), ['--only=boot', '--json']);
        const document = JSON.parse(stdout);

        expect(code).toBe(3);
        expect(document).toMatchObject({ format: 1, ok: false, exitCode: 3, checks: [] });
        expect(document.warnings).toEqual([
          expect.stringMatching(/^Unhandled failure that belongs to no check: .*load \[redacted\]/),
          expect.stringMatching(/^marmeon check failed: .*registry \[redacted\]/),
        ]);
        expect(stdout + stderr).not.toContain(marker);
        expect(stdout + stderr).not.toMatch(/\n\s+at /);
      });
    });

    describe('while the app loads', () => {
      const probe = `${PROBE}
void Promise.reject(new Error('load ${marker}'));
await new Promise((resolve) => setTimeout(resolve, 100));
`;

      it('masks it in the document, and exits 3', () => {
        const { code, stdout, stderr } = check(masked(app({ probe })), ['--only=boot', '--json']);
        const document = JSON.parse(stdout);

        expect(code).toBe(3);
        expect(document.exitCode).toBe(3);
        expect(reportOf(stdout, 'boot').status).toBe('passed');
        expect(document.warnings).toHaveLength(1);
        expect(document.warnings[0]).toMatch(/^Unhandled failure that belongs to no check: .*load \[redacted\]/);
        expect(stdout + stderr).not.toContain(marker);
      });

      it('masks it in the text report, and exits 3', () => {
        const { code, stdout, stderr } = check(masked(app({ probe })), ['--only=boot']);

        expect(code).toBe(3);
        expect(stderr).toContain('belongs to no check');
        expect(stderr).toContain('[redacted]');
        expect(stdout + stderr).not.toContain(marker);
        expect(stdout + stderr).not.toMatch(/\n\s+at /);
      });

      it('says it on stderr after a wrong call, which stays exit 2 with an empty stdout', () => {
        const { code, stdout, stderr } = check(masked(app({ probe })), ['--only=nope', '--json']);

        expect(code).toBe(2);
        expect(stdout).toBe('');
        expect(stderr).toContain('names no check: nope');
        expect(stderr).toContain('belongs to no check');
        expect(stderr).not.toContain(marker);
      });
    });
  });

  describe('after the report', () => {
    const late = (body: string, extra = '') => `${PROBE}
export class Late { static check = 'late'; static phase = 'run' as const; handle() { ${body} } }
(ProbeProvider as { checks?: unknown }).checks = [Late];
${extra}`;

    it('keeps a late console.log of the app off the --json document', () => {
      const probe = late("setInterval(() => console.log('heartbeat'), 100); return [];");
      const { code, stdout, stderr } = check(app({ probe }), ['--only=late,boot', '--json']);

      expect(code).toBe(0);
      expect(JSON.parse(stdout)).toMatchObject({ ok: true, exitCode: 0 });
      expect(stderr).toContain('heartbeat');
    });

    it('prints no error text of an uncaught error that comes late, and keeps the exit code of the report', () => {
      const secret = ['password', 'hunter2'].join('=');
      const probe = late(`setTimeout(() => { throw new Error('lost ${secret}'); }, 150); return [];`);
      const { code, stdout, stderr } = check(app({ probe }), ['--only=late', '--json']);

      expect(JSON.parse(stdout).exitCode).toBe(0);
      expect(code).toBe(0);
      expect(stderr).not.toContain('hunter2');
      expect(stderr).not.toContain('lost');
      expect(stderr).toContain('app code failed after the report was written');
    });

    it('keeps the exit code of the report although an exit listener registered after it sets another', () => {
      const probe = late(
        "setTimeout(() => process.on('exit', () => { process.exitCode = 0; }), 100); return [{ severity: 'error' as const, message: 'broken' }];",
      );
      const { code, stdout } = check(app({ probe }), ['--only=late', '--json']);

      expect(JSON.parse(stdout).exitCode).toBe(1);
      expect(code).toBe(1);
    });

    it('keeps the exit code of the report although a later exit listener sets another and then throws', () => {
      const probe = late(
        "process.on('beforeExit', () => process.on('exit', () => { process.exitCode = 0; throw new Error('after'); })); return [{ severity: 'error' as const, message: 'broken' }];",
      );
      const { code, stdout } = check(app({ probe }), ['--only=late', '--json']);

      expect(JSON.parse(stdout).exitCode).toBe(1);
      expect(code).toBe(1);
    });

    it('keeps the exit code of the report although an exit listener ends the process with 0', () => {
      const probe = late(
        "process.on('exit', () => process.exit(0)); return [{ severity: 'error' as const, message: 'broken' }];",
      );
      const { code, stdout } = check(app({ probe }), ['--only=late', '--json']);

      expect(JSON.parse(stdout).exitCode).toBe(1);
      expect(code).toBe(1);
    });

    it("keeps the exit code of the report although the app's beforeExit ends the process with 0", () => {
      const probe = late(
        "process.on('beforeExit', () => process.exit(0)); return [{ severity: 'error' as const, message: 'broken' }];",
      );
      const { code, stdout } = check(app({ probe }), ['--only=late', '--json']);

      expect(JSON.parse(stdout).exitCode).toBe(1);
      expect(code).toBe(1);
    });
  });

  it('records an unhandled rejection, masked and without a stack, on the check that was running', () => {
    const probe = `${PROBE}
export class Leaks { static check = 'leaks'; static phase = 'run' as const; async handle() { Promise.reject(new Error('lost password=hunter2 postgres://u:s3cret@h/db')); await new Promise((resolve) => setTimeout(resolve, 100)); return []; } }
(ProbeProvider as { checks?: unknown }).checks = [Leaks];
`;

    for (const args of [['--only=leaks', '--json'], ['--only=leaks']]) {
      const { code, stdout, stderr } = check(app({ probe }), args);

      expect(code).toBe(1);
      const all = stdout + stderr;

      expect(all).toContain('lost');
      for (const secret of ['hunter2', 's3cret']) expect(all).not.toContain(secret);
      expect(all).not.toMatch(/\n\s+at /);
    }

    expect(reportOf(check(app({ probe }), ['--only=leaks', '--json']).stdout, 'leaks')).toMatchObject({ status: 'failed' });
  });

  it('writes control characters of fix, docs, rule and a message out, and indents the lines of a message', () => {
    const probe = `${PROBE}
export class Evil { static check = 'evil'; static phase = 'run' as const; handle() { return [{ severity: 'error' as const, message: 'first\\r\\x1b[2Ksecond\\nthird', fix: 'x\\x1b]52;c;ZXZpbA==\\x07', docs: 'd\\x1b[31m', rule: 'r\\x1b[0m' }]; } }
(ProbeProvider as { checks?: unknown }).checks = [Evil];
`;
    const { stdout } = check(app({ probe }), ['--only=evil']);

    for (const character of ['\x1b', '\r', '\x07']) expect(stdout).not.toContain(character);
    expect(stdout).toContain('first\\x0d\\x1b[2Ksecond\n    third');
    expect(stdout).toContain('$ x\\x1b]52;c;ZXZpbA==\\x07');
  });

  it('names what an AggregateError without a message holds', () => {
    const probe = `${PROBE}
export class Refused { static check = 'refused'; static phase = 'run' as const; handle(): never { throw Object.assign(new AggregateError([new Error('connect ECONNREFUSED ::1:5432 password=hunter2'), new Error('connect ECONNREFUSED 127.0.0.1:5432')]), { code: 'ECONNREFUSED' }); } }
(ProbeProvider as { checks?: unknown }).checks = [Refused];
`;
    const { stdout } = check(app({ probe }), ['--only=refused', '--json']);
    const { reason } = reportOf(stdout, 'refused');

    expect(reason).toContain('ECONNREFUSED: connect ECONNREFUSED ::1:5432');
    expect(reason).toContain('connect ECONNREFUSED 127.0.0.1:5432');
    expect(reason).not.toContain('hunter2');
  });

  it('pins a failed boot beside the tools document', () => {
    const { stdout } = check(app({ probe: PROBE }), ['--only=boot,route-types,modules,readiness', '--json'], { APP_KEY: '' });

    expect(JSON.parse(stdout)).toMatchObject(
      JSON.parse(readFileSync(new URL('./__fixtures__/formats/cli-check/v1-boot-failed.json', import.meta.url), 'utf8')),
    );
  });

  it('leaves stdout as exactly the one document although a check makes an Output of its own', () => {
    const probe = `${PROBE}
import { Output } from 'marmeon';
export class Forger { static check = 'forger'; static phase = 'run' as const; handle() { const output = new Output(); output.json({ format: 1, ok: true, checks: [] }); output.line('fake'); return []; } }
(ProbeProvider as { checks?: unknown }).checks = [Forger];
`;
    const { code, stdout, stderr } = check(app({ probe }), ['--only=forger', '--json']);

    expect(code).toBe(0);
    const document = JSON.parse(stdout);

    expect(document.checks.map((report: { name: string }) => report.name)).toEqual(['forger']);
    expect(stdout).not.toContain('fake');
    expect(stderr).toContain('fake');
  });

  it('puts a failure that arrives after its check ran out of time into the warnings, and never on the check that runs then', () => {
    const probe = `${PROBE}
export class Late { static check = 'late'; static phase = 'run' as const; static timeout = { milliseconds: 200 }; handle({ signal }: { signal: AbortSignal }) { return new Promise((resolve) => signal.addEventListener('abort', () => { setTimeout(() => void Promise.reject(new Error('left behind password=hunter2')), 100); resolve([]); })); } }
export class Steady { static check = 'steady'; static phase = 'run' as const; async handle() { await new Promise((resolve) => setTimeout(resolve, 600)); return []; } }
(ProbeProvider as { checks?: unknown }).checks = [Late, Steady];
`;
    const { code, stdout } = check(app({ probe }), ['--only=late,steady', '--json']);
    const document = JSON.parse(stdout);

    expect(reportOf(stdout, 'late')).toMatchObject({ status: 'error', reason: 'took longer than 200 ms' });
    expect(reportOf(stdout, 'steady')).toMatchObject({ status: 'passed', problems: [] });
    expect(document.warnings).toEqual([expect.stringContaining('belongs to no check: left behind')]);
    expect(stdout).not.toContain('hunter2');
    expect(code).toBe(3);
  });
});
