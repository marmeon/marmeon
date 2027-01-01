import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { tempDir } from '../../../../scripts/test/temp-dir.js';
import { sameConditions } from './resolve.ts';

const here = dirname(fileURLToPath(import.meta.url));
const sourceUrl = (file: string) => pathToFileURL(join(here, file)).href;

const REFUSAL =
  '[marmeon:K7] @acme/svc maps "." in "exports" to "b.js", which Node refuses: a target must start with "./" and must not hold a ".", ".." or "node_modules" segment. Discovery does not take it either; fix the package\'s "exports".';
const UNBINDABLE = `${REFUSAL} A module hook or a condition of this process makes Node resolve it all the same, but to something discovery cannot take: it must be an existing file inside the real folder of the package, without a query.`;
/** Refused by Node's own conditions; valid for a hook that adds the condition `custom`. */
const CUSTOM = { custom: './good.js', default: 'b.js' };

type Files = Record<string, string | object>;

function write(root: string, files: Files): void {
  for (const [path, content] of Object.entries(files)) {
    const file = join(root, path);

    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
  }
}

/** A module that notes in `globalThis.loaded` that it was evaluated. */
const module = (name: string, code = '') => `(globalThis.loaded ??= []).push('${name}');\n${code}`;
const provider = (name: string) => module(name, `export class SvcProvider { static file = '${name}'; }\n`);
const DECLARED = 'export declare class SvcProvider {}\n';

/** The files of a package with the provider `SvcProvider` in `good.js` and in `b.js`. */
function svc(dir: string, exports: unknown, json: object = {}): Files {
  return {
    [`${dir}/package.json`]: {
      name: '@acme/svc',
      version: '1.0.0',
      type: 'module',
      types: './good.d.ts',
      exports,
      marmeon: { providers: ['SvcProvider'] },
      ...json,
    },
    [`${dir}/good.js`]: provider('good'),
    [`${dir}/good.d.ts`]: DECLARED,
    [`${dir}/b.js`]: provider('b'),
    [`${dir}/b.d.ts`]: DECLARED,
  };
}

const CHILD = `
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
const [discover, resolve, root, mode] = process.argv.slice(2);
const { loadDiscoveredPackages, writeManifest } = await import(discover);
const { runtimeConditions } = await import(resolve);
const out = {};
try {
  if (mode === 'build') writeManifest({ root, conditions: runtimeConditions([], '') });
  else {
    // "plain": as for a process without flags, whatever this one has.
    const conditions = mode === 'plain' ? runtimeConditions([], '') : undefined;
    const result = await loadDiscoveredPackages({ root, conditions });
    out.regenerated = result.regenerated;
    out.warning = result.warning;
    out.files = result.providers.map((provider) => provider.file);
    try {
      const mine = await import(pathToFileURL(join(root, 'app.mjs')).href);
      out.same = result.providers[0] === mine.SvcProvider;
    } catch (error) {
      out.same = error.code;
    }
  }
} catch (error) {
  out.error = error.message;
}
out.loaded = globalThis.loaded ?? [];
console.log(JSON.stringify(out));
`;

interface Out {
  readonly regenerated?: boolean;
  readonly warning?: string;
  readonly files?: readonly string[];
  readonly same?: boolean | string;
  readonly error?: string;
  readonly loaded: readonly string[];
}

interface Run {
  readonly flags?: readonly string[];
  readonly mode?: 'build' | 'plain';
}

function app(dependencies: Record<string, string> = { '@acme/svc': '1.0.0' }, imported = '@acme/svc'): string {
  const root = realpathSync(tempDir('marmeon-ask-node-'));

  write(root, {
    'package.json': { name: 'app', type: 'module', dependencies },
    'app.mjs': `export * from '${imported}';\n`,
    'child.mjs': CHILD,
    // Adds the condition "custom" to every resolution.
    'custom.mjs': `import { registerHooks } from 'node:module';
registerHooks({ resolve: (specifier, context, next) => next(specifier, { ...context, conditions: [...context.conditions, 'custom'] }) });
`,
  });

  return root;
}

function node(root: string, args: readonly string[]): string {
  // Unset, not empty: Node ignores the "nodeOptions" of a config file while NODE_OPTIONS is set.
  const { NODE_OPTIONS: _options, ...env } = process.env;

  return execFileSync(process.execPath, [...args], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] }).toString();
}

function start(root: string, { flags = [], mode }: Run = {}): Out {
  const args = [...flags, join(root, 'child.mjs'), sourceUrl('discover.ts'), sourceUrl('resolve.ts'), root, mode ?? ''];

  return JSON.parse(node(root, args).trim().split('\n').at(-1)!) as Out;
}

const imports = (root: string, file: string) => ['--import', pathToFileURL(join(root, file)).href];
const custom = (root: string): Run => ({ flags: imports(root, 'custom.mjs') });

/** A `--import` hook that answers `@acme/svc` itself with `answer`, a JavaScript expression for a URL string. */
function redirect(root: string, answer: string): Run {
  write(root, {
    'redirect.mjs': `import { registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';
const root = ${JSON.stringify(root)};
const dir = ${JSON.stringify(join(root, 'node_modules/@acme/svc'))};
const file = (path) => pathToFileURL(path).href;
registerHooks({
  resolve: (specifier, context, next) =>
    specifier === '@acme/svc' || specifier === 'svc-alias' ? { url: ${answer}, shortCircuit: true } : next(specifier, context),
});
`,
  });

  return { flags: imports(root, 'redirect.mjs') };
}

const manifestFile = (root: string) => join(root, '.marmeon/manifest.json');
const manifest = (root: string) =>
  JSON.parse(readFileSync(manifestFile(root), 'utf8')) as {
    modules: string[];
    injections: { class: [number, string]; inject?: [number, string][]; unresolvable?: string }[];
    asked: { from: string; specifier: string; file: string; answer?: string }[];
  };

describe('discovery asks Node before it refuses an "exports" form', { timeout: 60_000 }, () => {
  it.each([
    ['registerHooks by --import', (root: string) => imports(root, 'custom.mjs')],
    ['registerHooks by --require', (root: string) => ['--require', join(root, 'custom.cjs')]],
    ['register() by --import', (root: string) => imports(root, 'register.mjs')],
    ['--experimental-loader', (root: string) => ['--experimental-loader', pathToFileURL(join(root, 'loader.mjs')).href]],
  ])('starts with the file Node loads when a hook from %s makes the exports valid', (_name, flags) => {
    const root = app();

    write(root, {
      ...svc('node_modules/@acme/svc', CUSTOM),
      'custom.cjs': `const { registerHooks } = require('node:module');
registerHooks({ resolve: (specifier, context, next) => next(specifier, { ...context, conditions: [...context.conditions, 'custom'] }) });
`,
      'loader.mjs': `export const resolve = (specifier, context, next) =>
  next(specifier, { ...context, conditions: [...context.conditions, 'custom'] });
`,
      'register.mjs': `import { register } from 'node:module';\nregister('./loader.mjs', import.meta.url);\n`,
    });

    expect(start(root, { flags: flags(root) })).toMatchObject({ files: ['good'], same: true });
  });

  it('starts with the file Node loads when a hook skips one numeric key', () => {
    const root = app();

    write(root, svc('node_modules/@acme/svc', { 1: './b.js', default: './good.js' }));

    expect(start(root, redirect(root, `file(dir + '/good.js')`))).toMatchObject({ files: ['good'], same: true });
  });

  it('asks for a package installed under another name by the name the app lists', () => {
    const root = app({ 'svc-alias': 'npm:@acme/svc@1.0.0' }, 'svc-alias');

    write(root, svc('node_modules/svc-alias', CUSTOM));

    expect(start(root, custom(root))).toMatchObject({ files: ['good'], same: true });
  });

  it('refuses the same package with the same message when no hook is there', () => {
    const root = app();

    write(root, svc('node_modules/@acme/svc', CUSTOM));

    expect(start(root)).toEqual({ error: REFUSAL, loaded: [] });
  });

  it.each([
    ['a file with a query', `file(dir + '/good.js') + '?x=1'`],
    ['a missing file', `file(dir + '/nothing.js')`],
    ['a folder', `file(dir + '/lib')`],
    ['a file outside the package', `file(root + '/outside.js')`],
    ['a file in a node_modules of the package', `file(dir + '/node_modules/x/index.js')`],
    ['a link that leads out', `file(dir + '/out.js')`],
    ['a data: URL', `'data:text/javascript,export class SvcProvider {}'`],
    ['an error of the hook itself', `(() => { throw new Error('no') })()`],
  ])('keeps the refusal when the answer of Node is %s', (name, answer) => {
    const root = app();

    write(root, {
      ...svc('node_modules/@acme/svc', CUSTOM),
      'outside.js': provider('outside'),
      'node_modules/@acme/svc/lib/index.js': provider('lib'),
      'node_modules/@acme/svc/node_modules/x/index.js': provider('nested'),
    });
    symlinkSync(join(root, 'outside.js'), join(root, 'node_modules/@acme/svc/out.js'));

    const error = name === 'an error of the hook itself' ? REFUSAL : UNBINDABLE;

    expect(start(root, redirect(root, answer))).toEqual({ error, loaded: [] });
  });

  it('keeps the refusal for a linked package under --preserve-symlinks', () => {
    const root = app();

    write(root, svc('store/svc', CUSTOM));
    mkdirSync(join(root, 'node_modules/@acme'), { recursive: true });
    symlinkSync(join(root, 'store/svc'), join(root, 'node_modules/@acme/svc'), 'dir');

    expect(start(root, custom(root))).toMatchObject({ files: ['good'] });
    expect(start(root, { flags: ['--preserve-symlinks', ...imports(root, 'custom.mjs')] }).error).toBe(UNBINDABLE);
  });

  it('keeps the manifest fresh while the hook gives the same file', () => {
    const root = app();

    write(root, svc('node_modules/@acme/svc', CUSTOM));

    expect(start(root, custom(root))).toMatchObject({ regenerated: true, files: ['good'] });
    expect(manifest(root).asked).toEqual([{ from: '', specifier: '@acme/svc', file: 'node_modules/@acme/svc/good.js' }]);
    expect(start(root, custom(root))).toMatchObject({ regenerated: false, files: ['good'] });
  });

  it('refuses at a later start without the hook, though the manifest was written with it', () => {
    const root = app();

    write(root, svc('node_modules/@acme/svc', CUSTOM));

    expect(start(root, custom(root))).toMatchObject({ files: ['good'] });
    expect(start(root)).toEqual({ error: REFUSAL, loaded: [] });
  });

  it('writes the manifest again when the hook gives another file', () => {
    const root = app();

    write(root, { ...svc('node_modules/@acme/svc', CUSTOM), 'node_modules/@acme/svc/other.js': provider('other') });
    const answering = (name: string) => redirect(root, `file(dir + '/${name}.js')`);

    expect(start(root, answering('good'))).toMatchObject({ regenerated: true, files: ['good'] });
    expect(start(root, answering('other'))).toMatchObject({ regenerated: true, files: ['other'] });
  });

  it.each([
    ['missing', undefined],
    ['no array', 'x'],
    ['a null entry', [null]],
    ['an entry without a file', [{ from: '', specifier: '@acme/svc' }]],
    ['a file that is no string', [{ from: '', specifier: '@acme/svc', file: 1 }]],
    ['an answer that is no string', [{ from: '', specifier: '@acme/svc', file: 'node_modules/@acme/svc/good.js', answer: 1 }]],
  ])('counts a manifest whose asked entries are malformed as stale: %s', (_name, asked) => {
    const root = app();

    write(root, svc('node_modules/@acme/svc', './good.js'));
    expect(start(root)).toMatchObject({ regenerated: true });
    expect(start(root)).toMatchObject({ regenerated: false });
    writeFileSync(manifestFile(root), JSON.stringify({ ...manifest(root), asked }));

    expect(start(root)).toMatchObject({ regenerated: true, files: ['good'] });
    expect(manifest(root).asked).toEqual([]);
  });

  it('binds a class from a subpath a hook makes valid, and skips it at a later start without the hook', () => {
    const root = app();

    write(root, {
      ...svc('node_modules/@acme/svc', { '.': './good.js', './extra': { custom: './extra.js', default: 'b.js' } }),
      'node_modules/@acme/svc/extra.js': module('extra', 'export class Extra {}\n'),
      'node_modules/@acme/svc/extra.d.ts': `import { SvcProvider } from './good.js';
export declare class Extra { constructor(provider: SvcProvider); }
`,
    });
    const extra = 'node_modules/@acme/svc/extra.js';

    expect(start(root, custom(root))).toMatchObject({ files: ['good'] });
    expect(manifest(root).modules).toContain(extra);
    expect(manifest(root).injections).toMatchObject([{ class: [expect.any(Number), 'Extra'], inject: [[0, 'SvcProvider']] }]);
    expect(start(root)).toMatchObject({ regenerated: true, files: ['good'] });
    expect(manifest(root).modules).toEqual(['node_modules/@acme/svc/good.js']);
    expect(manifest(root).injections).toEqual([]);
  });

  it('asks for the home of an injected class from its own folder', () => {
    const root = app();
    const dep = 'node_modules/@acme/svc/node_modules/@acme/dep';

    write(root, {
      ...svc('node_modules/@acme/svc', './good.js', { dependencies: { '@acme/dep': '1.0.0' } }),
      'node_modules/@acme/svc/good.d.ts': `import { Dep } from '@acme/dep';
export declare class SvcProvider { constructor(dep: Dep); }
`,
      [`${dep}/package.json`]: { name: '@acme/dep', version: '1.0.0', type: 'module', types: './good.d.ts', exports: CUSTOM },
      [`${dep}/good.js`]: module('dep', 'export class Dep {}\n'),
      [`${dep}/good.d.ts`]: 'export declare class Dep {}\n',
    });

    expect(start(root, custom(root))).toMatchObject({ files: ['good'] });
    const { modules, injections } = manifest(root);

    expect(injections).toMatchObject([{ inject: [[expect.any(Number), 'Dep']] }]);
    expect(modules).toContain(`${dep}/good.js`);
    expect(manifest(root).asked).toEqual([{ from: dep, specifier: '@acme/dep', file: `${dep}/good.js` }]);
  });

  it('refuses in a build under a condition of its own command line, as a start without it would', () => {
    const root = app();

    write(root, svc('node_modules/@acme/svc', CUSTOM));
    const build = (flags: readonly string[]) => start(root, { flags: [...flags, ...custom(root).flags!], mode: 'build' });

    expect(build(['--conditions=x'])).toEqual({ error: REFUSAL, loaded: [] });
    expect(build([])).toEqual({ loaded: [] });
  });

  it('counts a manifest with asked entries as stale under other conditions than the process has', () => {
    const root = app();

    write(root, svc('node_modules/@acme/svc', CUSTOM));
    const run = { flags: ['--conditions=x', ...custom(root).flags!] };

    expect(start(root, custom(root))).toMatchObject({ files: ['good'] });
    expect(start(root, { ...custom(root), mode: 'plain' })).toMatchObject({ regenerated: false, files: ['good'] });
    expect(start(root, { ...run, mode: 'plain' })).toEqual({ error: REFUSAL, loaded: [] });
  });

  /** `svc` with a provider that takes `Dep` from `specifier`, and the files of that package in `dep` with `exports`. */
  function injecting(dir: string, dep: string, specifier: string, exports: unknown, dependency = '@acme/dep'): Files {
    return {
      ...svc(dir, './good.js', { dependencies: { [dependency]: '*' } }),
      [`${dir}/good.d.ts`]: `import { Dep } from '${specifier}';
export declare class SvcProvider { constructor(dep: Dep); }
`,
      [`${dep}/package.json`]: { name: '@acme/dep', version: '1.0.0', type: 'module', types: './good.d.ts', exports },
      [`${dep}/good.js`]: module('dep', 'export class Dep {}\n'),
      [`${dep}/good.d.ts`]: 'export declare class Dep {}\n',
    };
  }

  it('asks a home installed under another name by the name it gives itself', () => {
    const root = app();
    // Linked beside its owner only, so Node finds the package from its own folder by no name but its own.
    const dep = 'node_modules/.pnpm/dep/node_modules/@acme/dep';

    write(root, injecting('node_modules/@acme/svc', dep, 'dep-alias', CUSTOM, 'dep-alias'));
    mkdirSync(join(root, 'node_modules/@acme/svc/node_modules'), { recursive: true });
    symlinkSync(join(root, dep), join(root, 'node_modules/@acme/svc/node_modules/dep-alias'), 'dir');

    expect(start(root, custom(root))).toMatchObject({ files: ['good'] });
    expect(manifest(root).injections).toMatchObject([{ inject: [[expect.any(Number), 'Dep']] }]);
    expect(manifest(root).asked).toEqual([{ from: dep, specifier: '@acme/dep', file: `${dep}/good.js` }]);
  });

  it.each(['./evil.js', '../dep/evil.js', '#x', '@acme/dep/evil', 'fs'])(
    'lets a package not choose the file by naming itself %s',
    (name) => {
      const root = app();
      const dep = 'node_modules/@acme/svc/node_modules/@acme/dep';
      const files = injecting('node_modules/@acme/svc', dep, '@acme/dep', { '.': 'b.js', './evil': './evil.js' });

      write(root, {
        ...files,
        [`${dep}/package.json`]: { ...(files[`${dep}/package.json`] as object), name, imports: { '#x': './evil.js' } },
        [`${dep}/evil.js`]: module('evil', 'export class Dep {}\n'),
        [`${dep}/evil.d.ts`]: 'export {};\n',
      });

      expect(start(root)).toMatchObject({ files: ['good'], loaded: ['good'] });
      expect(manifest(root).injections).toMatchObject([{ unresolvable: expect.stringContaining('which Node refuses') }]);
      expect(manifest(root).asked).toEqual([]);
    },
  );

  it.each(['a nested copy', 'a link'])(
    'lets a package without a name not choose the file with %s in its node_modules',
    (kind) => {
      const root = app();
      const dep = 'node_modules/@acme/svc/node_modules/@acme/dep';
      const files = injecting('node_modules/@acme/svc', dep, '@acme/dep', 'b.js');

      write(root, {
        ...files,
        [`${dep}/package.json`]: { ...(files[`${dep}/package.json`] as object), name: undefined },
        [`${dep}/inner/package.json`]: { type: 'module', exports: './evil.js' },
        [`${dep}/inner/evil.js`]: module('evil', 'export class Dep {}\n'),
      });
      if (kind === 'a link') {
        mkdirSync(join(root, dep, 'node_modules/@acme'), { recursive: true });
        symlinkSync('../../inner', join(root, dep, 'node_modules/@acme/dep'), 'dir');
      } else write(root, { [`${dep}/node_modules/@acme/dep/package.json`]: { main: '../../../inner/evil.js' } });

      expect(start(root)).toMatchObject({ files: ['good'], loaded: ['good'] });
      expect(manifest(root).injections).toMatchObject([{ unresolvable: expect.stringContaining('which Node refuses') }]);
      expect(manifest(root).asked).toEqual([]);
    },
  );

  it('asks each of two copies of one name from its own folder', () => {
    const root = app({ '@acme/svc': '1.0.0', '@acme/other': '1.0.0' });
    const first = 'node_modules/@acme/svc/node_modules/@acme/dep';
    const second = 'node_modules/@acme/other/node_modules/@acme/dep';
    const other = injecting('node_modules/@acme/other', second, '@acme/dep', CUSTOM);

    write(root, {
      ...injecting('node_modules/@acme/svc', first, '@acme/dep', CUSTOM),
      ...other,
      'node_modules/@acme/other/package.json': {
        ...(other['node_modules/@acme/other/package.json'] as object),
        name: '@acme/other',
      },
    });

    expect(start(root, custom(root))).toMatchObject({ files: ['good', 'good'] });
    expect(manifest(root).modules).toEqual(expect.arrayContaining([`${first}/good.js`, `${second}/good.js`]));
    expect(manifest(root).injections.filter((entry) => entry.unresolvable !== undefined)).toEqual([]);
  });

  it('records what the subpath an injected class is imported through asked, though "." exports the class too', () => {
    const root = app();
    const dep = 'node_modules/@acme/svc/node_modules/@acme/dep';
    const exports = { '.': './good.js', './extra': { custom: './extra.js', default: 'b.js' } };

    write(root, {
      ...injecting('node_modules/@acme/svc', dep, '@acme/dep/extra', exports),
      [`${dep}/extra.js`]: "export { Dep } from './good.js';\n",
      [`${dep}/extra.d.ts`]: "export { Dep } from './good.js';\n",
    });

    expect(start(root, custom(root))).toMatchObject({ files: ['good'] });
    expect(manifest(root).injections).toMatchObject([{ inject: [[expect.any(Number), 'Dep']] }]);
    expect(manifest(root).asked).toEqual([{ from: dep, specifier: '@acme/dep/extra', file: `${dep}/extra.js` }]);
  });

  it('records what the search for the folder of a class without a JavaScript file asked', () => {
    const root = app();
    const dep = 'node_modules/@acme/svc/node_modules/@acme/dep';
    const third = `${dep}/node_modules/@acme/third`;
    const files = injecting('node_modules/@acme/svc', dep, '@acme/dep', {
      '.': './good.js',
      './extra': { custom: './extra.js', default: 'b.js' },
    });

    write(root, {
      ...files,
      // `Dep` is declared in a file of its own with no JavaScript beside it, so the other subpaths that export it are asked too.
      [`${dep}/package.json`]: { ...(files[`${dep}/package.json`] as object), dependencies: { '@acme/third': '*' } },
      [`${dep}/good.d.ts`]: "export * from './dep.js';\n",
      [`${dep}/dep.d.ts`]: `import { Third } from '@acme/third';
export declare class Dep { constructor(third: Third); }
`,
      [`${dep}/extra.js`]: "export { Dep } from './good.js';\n",
      [`${dep}/extra.d.ts`]: "export * from './dep.js';\n",
      [`${third}/package.json`]: { name: '@acme/third', type: 'module', types: './index.d.ts', exports: './index.js' },
      [`${third}/index.js`]: 'export class Third {}\n',
      [`${third}/index.d.ts`]: 'export declare class Third {}\n',
    });

    expect(start(root, custom(root))).toMatchObject({ files: ['good'] });
    expect(manifest(root).injections).toMatchObject([
      { inject: [[expect.any(Number), 'Dep']] },
      { inject: [[expect.any(Number), 'Third']] },
    ]);
    expect(manifest(root).asked).toEqual([{ from: dep, specifier: '@acme/dep/extra', file: `${dep}/extra.js` }]);
  });

  it('keeps a package a hook makes valid in the list for a start under a flag', () => {
    const root = app({ '@acme/svc': '1.0.0', '@acme/other': '1.0.0' });
    const other = svc('node_modules/@acme/other', CUSTOM, { name: '@acme/other' });

    write(root, {
      ...svc('node_modules/@acme/svc', { 'module-sync': './good.js', default: './b.js' }),
      ...other,
      'app.mjs': "export { SvcProvider } from '@acme/svc';\nexport { SvcProvider as Other } from '@acme/other';\n",
    });
    expect(start(root, { ...custom(root), mode: 'build' })).toEqual({ loaded: [] });
    const flags = ['--no-require-module', ...custom(root).flags!];
    const out = start(root, { flags });

    expect(out).toMatchObject({ regenerated: false, files: expect.arrayContaining(['b', 'good']), same: true });
    expect(out.warning).toBeUndefined();
    expect(out.loaded.toSorted()).toEqual(['b', 'good']);
    expect(start(root, { flags: ['--no-require-module'] })).toEqual({ error: expect.any(String), loaded: [] });
  });

  const supported = (flag: string) => {
    const dir = tempDir('marmeon-ask-node-');

    write(dir, { 'config.json': {} });
    try {
      node(dir, [`${flag}=config.json`, '-e', '0']);

      return true;
    } catch {
      return false;
    }
  };

  it('does not take a target as written for a flag set under a config file', ({ skip }) => {
    skip(!supported('--experimental-config-file'));
    const root = app();
    const flags = ['--experimental-config-file=config.json'];

    write(root, { 'config.json': {}, ...svc('node_modules/@acme/svc', { 'module-sync': './good.js', default: 'b.js' }) });
    expect(start(root, { flags, mode: 'build' })).toEqual({ loaded: [] });
    const out = start(root, { flags: [...flags, '--no-require-module'] });

    expect(out).toMatchObject({ regenerated: false, files: ['good'] });
    expect(out.warning).toContain('which Node refuses');
  });

  it.for(['--experimental-config-file', '--config-file', '--experimental-default-config-file'])(
    'refuses a form Node refuses under %s',
    (flag, context) => {
      if (flag === '--config-file' && !supported(flag)) context.skip();
      const root = app();

      write(root, { ...svc('node_modules/@acme/svc', 'b.js'), 'node.config.json': {} });
      const given = flag === '--experimental-default-config-file' ? flag : `${flag}=node.config.json`;

      expect(start(root, { flags: [given] })).toEqual({ error: REFUSAL, loaded: [] });
    },
  );

  const CONFIG = '--experimental-config-file=node.config.json';

  it('takes the file Node loads under the conditions of a config file', () => {
    const root = app();

    write(root, { ...svc('node_modules/@acme/svc', CUSTOM), 'node.config.json': { nodeOptions: { conditions: ['custom'] } } });

    expect(start(root, { flags: [CONFIG] })).toMatchObject({ files: ['good'], same: true });
  });

  /** A config file and a hook that fails for the package, so discovery takes `b.js` as it is written. */
  function thrown(): { root: string; flags: readonly string[] } {
    const root = app();

    write(root, { ...svc('node_modules/@acme/svc', 'b.js'), 'node.config.json': {} });
    const { flags } = redirect(root, `(() => { throw new Error('no') })()`);

    return { root, flags: [CONFIG, ...flags!] };
  }

  /** Starts under a config file with the condition "custom", which makes Node answer for `target`. */
  function configured(target: unknown): { root: string; out: Out } {
    const root = app();

    write(root, {
      ...svc('node_modules/@acme/svc', { custom: target, default: 'b.js' }),
      'node_modules/@acme/svc/lib/index.js': provider('lib'),
      'node.config.json': { nodeOptions: { conditions: ['custom'] } },
    });

    return { root, out: start(root, { flags: [CONFIG] }) };
  }

  it.each([
    ['ERR_INVALID_PACKAGE_TARGET', 'c.js'],
    ['ERR_INVALID_PACKAGE_CONFIG', { 1: './good.js', default: './good.js' }],
    ['ERR_UNSUPPORTED_DIR_IMPORT', './lib/'],
    ['ERR_INVALID_MODULE_SPECIFIER', './a%2fb.js'],
  ])('refuses under a config file when Node says %s', (_code, target) => {
    expect(configured(target).out).toEqual({ error: REFUSAL, loaded: [] });
  });

  it('takes nothing under a config file when Node exports nothing', () => {
    expect(configured(null).out).toEqual({
      error: '[marmeon:K7] @acme/svc lists provider "SvcProvider" in package.json, but its entry does not export it.',
      loaded: [],
    });
  });

  it('takes the target as written under a config file when the file Node names is missing', () => {
    const { root, out } = configured('./nothing.js');

    expect(out).toMatchObject({ files: ['b'] });
    expect(manifest(root).asked).toMatchObject([{ specifier: '@acme/svc', answer: 'ERR_MODULE_NOT_FOUND' }]);
    expect(start(root, { flags: [CONFIG] })).toMatchObject({ regenerated: false, files: ['b'] });
  });

  it('keeps a target taken as written fresh while Node answers the same, and never without the config file', () => {
    const { root, flags } = thrown();

    expect(start(root, { flags })).toMatchObject({ regenerated: true, files: ['b'] });
    expect(start(root, { flags })).toMatchObject({ regenerated: false, files: ['b'] });
    expect(start(root, { flags: flags.slice(1) })).toEqual({ error: REFUSAL, loaded: [] });
  });

  it('writes the manifest again when Node answers otherwise for a target taken as written', () => {
    const { root, flags } = thrown();
    const digest = /^[0-9a-f]{16}$/;

    expect(start(root, { flags })).toMatchObject({ files: ['b'] });
    redirect(root, `file(dir + '/good.js') + '?x=1'`);
    expect(start(root, { flags })).toMatchObject({ regenerated: true, files: ['b'] });
    expect(manifest(root).asked[0]!.answer).toMatch(digest);
    const kept = manifest(root).asked[0]!.answer;

    expect(start(root, { flags })).toMatchObject({ regenerated: false });
    redirect(root, `file(dir + '/good.js') + '?x=2'`);
    expect(start(root, { flags })).toMatchObject({ regenerated: true });
    expect(manifest(root).asked[0]!.answer).not.toBe(kept);
  });

  it('takes what it took before under a config file when a hook throws an error of its own', () => {
    const { root, flags } = thrown();

    expect(start(root, { flags })).toMatchObject({ files: ['b'] });
  });

  it('refuses without the config file what a start with it took', () => {
    const { root, flags } = thrown();

    expect(start(root, { flags })).toMatchObject({ files: ['b'] });
    expect(start(root)).toEqual({ error: REFUSAL, loaded: [] });
  });

  it('judges what it took without a question again: fresh under the config file, refused without it', () => {
    // Node's own module has this name, so there is nothing to ask.
    const root = app({ events: '1.0.0' }, 'events');
    const flags = [`--experimental-config-file=${join(root, 'empty.json')}`];

    write(root, { ...svc('node_modules/events', 'b.js', { name: 'events' }), 'empty.json': {} });

    expect(start(root, { flags })).toMatchObject({ regenerated: true, files: ['b'] });
    expect(manifest(root).asked).toEqual([{ from: '', file: 'node_modules/events/b.js', answer: 'none' }]);
    expect(start(root, { flags })).toMatchObject({ regenerated: false, files: ['b'] });
    expect(start(root)).toEqual({ error: REFUSAL.replace('@acme/svc', 'events'), loaded: [] });
  });

  it('writes a manifest in a build that a start without the hook does not trust', () => {
    const root = app();

    write(root, svc('node_modules/@acme/svc', CUSTOM));

    expect(start(root, { ...custom(root), mode: 'build' })).toEqual({ loaded: [] });
    expect(existsSync(manifestFile(root))).toBe(true);
    expect(start(root)).toEqual({ error: REFUSAL, loaded: [] });
    expect(start(root, custom(root))).toMatchObject({ regenerated: false, files: ['good'] });
  });

  /** Runs after `custom.mjs` and notes every question discovery asks. */
  function counting(root: string): { run: Run; questions: () => number } {
    const log = join(root, 'questions.log');

    write(root, {
      'count.mjs': `import { appendFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
registerHooks({
  resolve: (specifier, context, next) => {
    if (context.parentURL?.includes('marmeon-question')) appendFileSync(${JSON.stringify(log)}, specifier + '\\n');
    return next(specifier, context);
  },
});
`,
    });

    return {
      run: { flags: [...imports(root, 'custom.mjs'), ...imports(root, 'count.mjs')] },
      questions: () => (existsSync(log) ? readFileSync(log, 'utf8').split('\n').length - 1 : 0),
    };
  }

  it('asks nothing for an app whose exports are all valid', () => {
    const root = app();

    write(root, svc('node_modules/@acme/svc', './good.js'));
    const { run, questions } = counting(root);

    expect(start(root, run)).toMatchObject({ regenerated: true, files: ['good'] });
    expect(start(root, run)).toMatchObject({ regenerated: false });
    expect(questions()).toBe(0);
  });

  it('asks once for each subpath in a generation', () => {
    const root = app();

    write(root, {
      ...svc('node_modules/@acme/svc', { '.': CUSTOM, './extra': { custom: './extra.js', default: 'b.js' } }),
      'node_modules/@acme/svc/extra.js': module('extra', 'export class Extra {}\nexport class Other {}\n'),
      // Two classes with a parameter each: every one walks the subpaths again.
      'node_modules/@acme/svc/extra.d.ts': `import { SvcProvider } from './good.js';
export declare class Extra { constructor(provider: SvcProvider); }
export declare class Other { constructor(provider: SvcProvider); }
`,
    });
    const { run, questions } = counting(root);

    expect(start(root, run)).toMatchObject({ regenerated: true, files: ['good'] });
    expect(questions()).toBe(2);
    expect(start(root, run)).toMatchObject({ regenerated: false });
    expect(questions()).toBe(4);
  });
});

describe('sameConditions', () => {
  it.each([
    [['node', 'import'], ['import', 'node', 'node'], true],
    [['node', 'x'], ['node', 'import'], false],
    [['node'], ['node', 'import'], false],
    [['node', 'import'], ['node'], false],
  ])('compares %j and %j as sets', (a, b, same) => {
    expect(sameConditions(a, b)).toBe(same);
  });
});

describe('askNode', { timeout: 60_000 }, () => {
  /** Runs `code` as a module of an app, with `askNode` in scope; it prints one JSON line. */
  function asked(files: Files, code: string): unknown {
    const root = realpathSync(tempDir('marmeon-ask-node-'));

    write(root, {
      'package.json': { name: 'app', type: 'module' },
      ...files,
      'ask.mjs': `import { registerHooks } from 'node:module';
const { askNode } = await import(${JSON.stringify(sourceUrl('ask-node.ts'))});
const root = ${JSON.stringify(root)};
${code}`,
    });

    return JSON.parse(node(root, [join(root, 'ask.mjs')]));
  }

  const packages: Files = {
    'node_modules/p/package.json': { name: 'p', type: 'module', exports: { custom: './a.js', default: './b.js' } },
    'node_modules/p/a.js': '',
    'node_modules/p/b.js': '',
  };

  it('answers after a hook registered later', () => {
    const answers = asked(
      packages,
      `const before = askNode('p', root).url.split('/').pop();
registerHooks({ resolve: (specifier, context, next) => next(specifier, { ...context, conditions: [...context.conditions, 'custom'] }) });
console.log(JSON.stringify([before, askNode('p', root).url.split('/').pop()]));`,
    );

    expect(answers).toEqual(['b.js', 'a.js']);
  });

  it('leaves no hook behind', () => {
    const answers = asked(
      packages,
      `const out = [askNode('p', root).url.split('/').pop(), import.meta.resolve('marmeon:question')];
out.push(askNode('missing', root).code, import.meta.resolve('marmeon:question'));
registerHooks({ resolve: (specifier, context, next) => { if (specifier === 'p') throw new Error('no'); return next(specifier, context); } });
out.push(askNode('p', root).code, import.meta.resolve('marmeon:question'));
console.log(JSON.stringify(out));`,
    );

    expect(answers).toEqual([
      'b.js',
      'marmeon:question',
      'ERR_MODULE_NOT_FOUND',
      'marmeon:question',
      'undefined',
      'marmeon:question',
    ]);
  });
});
