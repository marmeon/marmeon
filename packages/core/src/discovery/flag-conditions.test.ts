import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { tempDir } from '../../../../scripts/test/temp-dir.js';
import { generateManifest, loadDiscoveredPackages, manifestPath, writeManifest } from './discover.ts';
import { nodeReading, runtimeConditions } from './resolve.ts';

const here = dirname(fileURLToPath(import.meta.url));
const sourceUrl = (file: string) => pathToFileURL(join(here, file)).href;

type Files = Record<string, string | object>;

function write(root: string, files: Files): void {
  for (const [path, content] of Object.entries(files)) {
    const file = join(root, path);

    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
  }
}

/** A module that notes in `globalThis.loaded` that it was evaluated; every class says which file it is from. */
const marker = (name: string) => `(globalThis.loaded ??= []).push('${name}');\n`;
const esm = (name: string) => `${marker(name)}export class Clock { static file = '${name}'; }
export class Svc { constructor(clock) { this.clock = clock; } }
export class SvcProvider { static file = '${name}'; }
`;
const cjs = (name: string) => `${marker(name)}class Clock {}
class Svc {}
class SvcProvider { static file = '${name}'; }
module.exports = { Clock, Svc, SvcProvider };
`;
const DECLARED = `export declare class Clock {}
export declare class Svc { constructor(clock: Clock); }
export declare class SvcProvider {}
`;

const CHILD = `
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
const [discover, resolve, root, mode] = process.argv.slice(2);
const { loadDiscoveredPackages, writeManifest } = await import(discover);
const { runtimeConditions } = await import(resolve);
const out = {};
try {
  if (mode === 'build') {
    writeManifest({ root });
    out.calls = globalThis.calls?.length;
    out.reads = globalThis.calls?.filter((call) => call === 'readFileSync ' + join(root, 'node_modules/@acme/svc/package.json')).length;
  } else {
    // "as:<flag>": the conditions of a start with that flag, in a process without it.
    const conditions = mode.startsWith('as:') ? runtimeConditions([mode.slice(3)], '') : undefined;
    const result = await loadDiscoveredPackages({ root, conditions });
    out.calls = globalThis.calls?.length;
    out.regenerated = result.regenerated;
    out.warning = result.warning;
    if (mode === 'twice') {
      const second = await loadDiscoveredPackages({ root });
      out.again = second.warning ?? 'none';
      out.againFiles = second.providers.map((provider) => provider.file);
    }
    out.files = result.providers.map((provider) => provider.file);
    try {
      const mine = await import(pathToFileURL(join(root, 'app.mjs')).href);
      out.same = result.providers[0] === mine.SvcProvider;
      out.inject = mine.Svc.inject?.length;
      out.names = mine.Svc.inject?.map((dependency) => dependency.name);
      out.injected = mine.Svc.inject?.[0] === mine.Clock;
    } catch (error) {
      out.same = error.code;
    }
  }
} catch (error) {
  out.error = error.message;
  out.cause = error.cause?.message;
  out.code = error.code;
}
out.loaded = globalThis.loaded ?? [];
console.log(JSON.stringify(out));
`;

/** Counts the calls to \`node:fs\` for paths below the app, and notes the questions discovery asks Node. */
const counting = (root: string) => `import fs from 'node:fs';
import { registerHooks, syncBuiltinESMExports } from 'node:module';
globalThis.calls = [];
const wrap = (holder, name) => {
  const real = holder[name];
  holder[name] = Object.assign(function (path, ...rest) {
    if (String(path).startsWith(${JSON.stringify(root)})) globalThis.calls.push(name + ' ' + path);
    return real.call(this, path, ...rest);
  }, real);
};
for (const name of ['readFileSync', 'statSync', 'lstatSync', 'realpathSync']) wrap(fs, name);
wrap(fs.realpathSync, 'native');
syncBuiltinESMExports();
registerHooks({
  resolve: (specifier, context, next) => {
    if (context.parentURL?.includes('marmeon-question')) globalThis.calls.push('question ' + specifier);
    return next(specifier, context);
  },
});
`;

interface Out {
  readonly calls?: number;
  readonly reads?: number;
  readonly regenerated?: boolean;
  readonly warning?: string;
  readonly again?: string;
  readonly againFiles?: readonly string[];
  readonly files?: readonly string[];
  readonly same?: boolean | string;
  readonly inject?: number;
  readonly names?: readonly string[];
  readonly injected?: boolean;
  readonly error?: string;
  readonly cause?: string;
  readonly code?: string;
  readonly loaded: readonly string[];
}

interface Run {
  readonly flags?: readonly string[];
  readonly via?: 'argv' | 'NODE_OPTIONS';
  readonly mode?: string;
  readonly count?: boolean;
}

function app(exports: unknown, json: object = {}): string {
  const root = realpathSync(tempDir('marmeon-flag-conditions-'));
  const dir = 'node_modules/@acme/svc';

  write(root, {
    'package.json': { name: 'app', type: 'module', dependencies: { '@acme/svc': '1.0.0' } },
    'app.mjs': "export * from '@acme/svc';\n",
    'child.mjs': CHILD,
    'count.mjs': counting(root),
    [`${dir}/package.json`]: {
      name: '@acme/svc',
      version: '1.0.0',
      type: 'module',
      types: './esm.d.ts',
      exports,
      marmeon: { providers: ['SvcProvider'] },
      ...json,
    },
    [`${dir}/esm.js`]: esm('esm'),
    [`${dir}/other.js`]: esm('other'),
    [`${dir}/other.cjs`]: cjs('cjs'),
    [`${dir}/esm.d.ts`]: DECLARED,
    [`${dir}/other.d.ts`]: DECLARED,
  });

  return root;
}

function start(root: string, { flags = [], via = 'argv', mode = 'start', count = false }: Run = {}): Out {
  const { NODE_OPTIONS: _options, ...env } = process.env;
  const args = [
    ...(via === 'argv' ? flags : []),
    ...(count ? ['--import', pathToFileURL(join(root, 'count.mjs')).href] : []),
    join(root, 'child.mjs'),
    sourceUrl('discover.ts'),
    sourceUrl('resolve.ts'),
    root,
    mode,
  ];
  const output = execFileSync(process.execPath, args, {
    cwd: root,
    env: via === 'NODE_OPTIONS' ? { ...env, NODE_OPTIONS: flags.join(' ') } : env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  return JSON.parse(output.toString().trim().split('\n').at(-1)!) as Out;
}

/** A hook that names the file of "@acme/svc" itself: by the conditions, or always the one of the main lists. */
const repair = (root: string, always = false) => `import { registerHooks } from 'node:module';
const dir = ${JSON.stringify(pathToFileURL(join(root, 'node_modules/@acme/svc/')).href)};
registerHooks({
  resolve: (specifier, context, next) =>
    specifier === '@acme/svc'
      ? { url: dir + (${always} || context.conditions.includes('node-addons') ? 'esm.js' : 'other.js'), shortCircuit: true }
      : next(specifier, context),
});
`;

/** An app whose manifest a build without flags wrote. */
function built(exports: unknown, json: object = {}): string {
  const root = app(exports, json);

  expect(start(root, { mode: 'build' })).toEqual({ loaded: [] });

  return root;
}

const manifestFile = (root: string) => join(root, '.marmeon/manifest.json');
const manifest = (root: string) =>
  JSON.parse(readFileSync(manifestFile(root), 'utf8')) as {
    modules: string[];
    injections: { class: [number, string]; inject?: [number, string][] }[];
    variants: { conditions: string[]; modules?: string[]; failed?: string }[];
    asked: { file: string }[];
  };

const bound = (file: string) => ({
  regenerated: false,
  files: [file],
  same: true,
  inject: 1,
  names: ['Clock'],
  injected: true,
  loaded: [file],
});

const MODULE_SYNC = { 'module-sync': './esm.js', default: './other.js' };
const NODE_ADDONS = { 'node-addons': './esm.js', default: './other.js' };
const BOTH = { 'node-addons': './esm.js', 'module-sync': './esm.js', default: './other.js' };
const PERMISSION = ['--permission', '--allow-fs-read=*'];
/** A variant that holds every key of a resolution. */
const EMPTY = {
  modules: [],
  injections: [],
  providers: [],
  sources: [],
  sourcesHash: '',
  folders: [],
  foldersHash: '',
  slots: [],
  slotStates: [],
  asked: [],
};

describe('a reading of "exports"', () => {
  const reading = (exports: unknown, conditions: readonly string[]) =>
    nodeReading({ name: '@acme/svc', dir: '/pkg', json: { exports } }, '.', conditions);

  it.each<[string, unknown]>([
    ['targets a message does not show', { 'node-addons': 'e (1).js', default: 'o (2).js' }],
    [
      'a numeric key in both branches',
      { 'node-addons': { 1: './a.js', default: './b.js' }, default: { 1: './c.js', default: './d.js' } },
    ],
    [
      'a refusal whose lenient reading is the other target',
      { 'node-addons': './a.js', default: { 1: './b.js', default: './a.js' } },
    ],
  ])('is not the same for %s', (_name, exports) => {
    expect(reading(exports, ['node', 'import', 'node-addons'])).not.toBe(reading(exports, ['node', 'import']));
  });
});

describe('a start under a Node flag binds the files Node loads there', { timeout: 120_000 }, () => {
  const flagged: [string, unknown, string[]][] = [
    ['--no-require-module', MODULE_SYNC, ['--no-require-module']],
    ['--no-experimental-require-module', MODULE_SYNC, ['--no-experimental-require-module']],
    ['--no-addons', NODE_ADDONS, ['--no-addons']],
    ['--permission', NODE_ADDONS, PERMISSION],
    ['both flags', BOTH, ['--no-addons', '--no-require-module']],
  ];

  it.each(
    flagged.flatMap(([name, exports, flags]) =>
      (['argv', 'NODE_OPTIONS'] as const).map((via) => ({ name, exports, flags, via })),
    ),
  )('binds the file Node loads under $name in $via', ({ exports, flags, via }) => {
    expect(start(built(exports), { flags, via })).toEqual(bound('other'));
  });

  it('binds a CommonJS default under --no-require-module', () => {
    const root = built({ 'module-sync': './esm.js', default: './other.cjs' });

    expect(start(root, { flags: ['--no-require-module'] })).toMatchObject({
      regenerated: false,
      files: ['cjs'],
      same: true,
      inject: 1,
      loaded: ['cjs'],
    });
  });

  it('binds an injected class of a package the app does not list', () => {
    const root = app('./esm.js', { dependencies: { '@acme/dep': '1.0.0' } });
    const svc = 'node_modules/@acme/svc';
    const dep = `${svc}/node_modules/@acme/dep`;

    write(root, {
      [`${svc}/esm.js`]: `export { Dep as Clock } from '@acme/dep';
export class Svc {}
export class SvcProvider { static file = 'esm'; }
`,
      [`${svc}/esm.d.ts`]: `import { Dep } from '@acme/dep';
export declare class Svc { constructor(dep: Dep); }
export declare class SvcProvider {}
`,
      [`${dep}/package.json`]: { name: '@acme/dep', type: 'module', types: './esm.d.ts', exports: MODULE_SYNC },
      [`${dep}/esm.js`]: `${marker('esm')}export class Dep {}\n`,
      [`${dep}/other.js`]: `${marker('other')}export class Dep {}\n`,
      [`${dep}/esm.d.ts`]: 'export declare class Dep {}\n',
    });
    start(root, { mode: 'build' });

    expect(start(root, { flags: ['--no-require-module'] })).toMatchObject({
      regenerated: false,
      inject: 1,
      injected: true,
      loaded: ['other'],
    });
  });

  it.each<[string, unknown, string[]]>([
    ['no flag', BOTH, []],
    ['--no-addons --addons', NODE_ADDONS, ['--no-addons', '--addons']],
    ['--permission --allow-addons', NODE_ADDONS, [...PERMISSION, '--allow-addons']],
  ])('binds as before with %s', (_name, exports, flags) => {
    expect(start(built(exports), { flags })).toEqual(bound('esm'));
  });

  it.each<[string, unknown]>([
    ['both conditions name the same file', { 'module-sync': './esm.js', default: './esm.js' }],
    ['only a subpath without a class differs', { '.': './esm.js', './x': { 'module-sync': './x1.js', default: './x2.js' } }],
    ['no flag condition is in "exports"', { import: './esm.js', default: './other.js' }],
  ])('writes no variant when %s', (_name, exports) => {
    const root = app(exports);
    const svc = 'node_modules/@acme/svc';

    write(root, {
      [`${svc}/x1.js`]: 'export const one = 1;\n',
      [`${svc}/x2.js`]: 'export const one = 2;\n',
      [`${svc}/x1.d.ts`]: 'export declare const one: number;\n',
      [`${svc}/x2.d.ts`]: 'export declare const one: number;\n',
    });
    start(root, { mode: 'build' });

    expect(manifest(root).variants).toEqual([]);
  });

  it('writes one variant for both sets one condition decides', () => {
    const root = built(MODULE_SYNC);

    expect(manifest(root).variants.map((variant) => variant.conditions.toSorted())).toEqual([['', 'node-addons']]);
  });

  it('writes a variant for each set when both decide', () => {
    const root = app({ 'node-addons': './esm.js', 'module-sync': './other.js', default: './third.js' });

    write(root, { 'node_modules/@acme/svc/third.js': esm('third'), 'node_modules/@acme/svc/third.d.ts': DECLARED });
    start(root, { mode: 'build' });

    expect(manifest(root).variants.map((variant) => variant.conditions)).toEqual([['module-sync'], ['']]);
    expect(start(root)).toEqual(bound('esm'));
    expect(start(root, { flags: ['--no-require-module'] })).toEqual(bound('esm'));
    expect(start(root, { flags: ['--no-addons'] })).toEqual(bound('other'));
    expect(start(root, { flags: ['--no-addons', '--no-require-module'] })).toEqual(bound('third'));
  });

  it('resolves a variant with the conditions of the build that a flag leaves', () => {
    const root = app({ x: MODULE_SYNC, default: './third.js' });

    write(root, { 'node_modules/@acme/svc/third.js': esm('third'), 'node_modules/@acme/svc/third.d.ts': DECLARED });
    expect(start(root, { flags: ['--conditions=x'], mode: 'build' })).toEqual({ loaded: [] });

    expect(start(root, { flags: ['--conditions=x', '--no-require-module'] })).toEqual(bound('other'));
  });

  /** An app whose variant without \`module-sync\` reads \`b.d.ts\` of a workspace package, which imports its peer \`@acme/dep\`. */
  function importing(): string {
    const root = app('./unused.js');
    const svc = 'packages/svc';
    const dep = { name: '@acme/dep', type: 'module', types: './index.d.ts', exports: './index.js' };

    rmSync(join(root, 'node_modules/@acme/svc'), { recursive: true });
    write(root, {
      'package.json': { name: 'app', type: 'module', dependencies: { '@acme/a': '*', '@acme/svc': '*' } },
      'node_modules/@acme/a/package.json': { name: '@acme/a', dependencies: { '@acme/svc': '*' } },
      'node_modules/@acme/a/node_modules/@acme/dep/package.json': dep,
      // The app does not list it: only the search from the app for the peer of a workspace package reads it.
      'node_modules/@acme/dep/package.json': 'no JSON',
      [`${svc}/package.json`]: {
        name: '@acme/svc',
        type: 'module',
        exports: { 'module-sync': './a.js', default: './b.js' },
        peerDependencies: { '@acme/dep': '*' },
        marmeon: { providers: ['SvcProvider'] },
      },
      [`${svc}/a.js`]: esm('a'),
      [`${svc}/b.js`]: esm('b'),
      [`${svc}/a.d.ts`]: DECLARED,
      [`${svc}/b.d.ts`]: `import { Dep } from '@acme/dep';
export declare class Svc { constructor(dep: Dep); }
export declare class SvcProvider {}
`,
    });
    symlinkSync(join(root, svc), join(root, 'node_modules/@acme/svc'), 'dir');

    return root;
  }

  it('names a file by its path from the app in the reason of a variant', () => {
    const root = importing();

    expect(start(root, { mode: 'build' })).toEqual({ loaded: [] });

    expect(manifest(root).variants.map((variant) => variant.failed)).toEqual([
      'The package.json of @acme/dep (node_modules/@acme/dep/package.json) cannot be read as JSON: it is no JSON.',
    ]);
  });

  it('keeps only the code of an error that is not one of discovery', () => {
    const root = app({ 'module-sync': './esm.js', default: './gone.js' });

    // A failure of the file system, whose message names the file in full: only the variant looks at this one.
    write(root, {
      'fail.mjs': `import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const real = fs.lstatSync;
fs.lstatSync = (path, ...rest) => {
  if (String(path).endsWith('gone.js')) throw Object.assign(new Error('EIO: i/o error, lstat ' + path), { code: 'EIO' });
  return real(path, ...rest);
};
syncBuiltinESMExports();
`,
    });
    const fail = ['--import', pathToFileURL(join(root, 'fail.mjs')).href];

    expect(start(root, { flags: fail, mode: 'build' })).toEqual({ loaded: [] });

    expect(manifest(root).variants.map((variant) => variant.failed)).toEqual(['Discovery failed (EIO).']);
  });

  it('warns no longer once a stale manifest is written again under the flag', () => {
    const root = built({ 'module-sync': './esm.js', default: 'b.js' });
    const asFlag = 'as:--no-require-module';

    expect(start(root, { mode: asFlag }).warning).toContain('which Node refuses');
    // The package is fixed, and the app's own package.json changes with the install.
    write(root, {
      'package.json': { name: 'app', type: 'module', dependencies: { '@acme/svc': '2.0.0' } },
      'node_modules/@acme/svc/package.json': {
        name: '@acme/svc',
        type: 'module',
        types: './esm.d.ts',
        exports: MODULE_SYNC,
        marmeon: { providers: ['SvcProvider'] },
      },
    });
    const out = start(root, { mode: asFlag });

    expect(out).toMatchObject({ regenerated: true, files: ['other'] });
    expect(out.warning).toBeUndefined();
  });

  const onlyAddons = { 'node-addons': './esm.js', default: 'b.js' };
  const either = { 'node-addons': './esm.js', 'module-sync': './esm.js', default: 'b.js' };

  it.each<[string, unknown, string[], string]>([
    ['one flag', onlyAddons, ['--no-addons'], 'This process lacks the condition "node-addons" (a Node flag removes it), and'],
    [
      'both flags',
      either,
      ['--no-addons', '--no-require-module'],
      'This process lacks the conditions "module-sync" and "node-addons" (Node flags remove them), and',
    ],
  ])('says which conditions are missing with %s', (_name, exports, flags, opening) => {
    const warning = start(built(exports), { flags }).warning;

    expect(warning?.startsWith(opening), warning).toBe(true);
  });

  it('says that the manifest was written without a condition the start has', () => {
    const root = app({ 'node-addons': './gone.js', default: './esm.js' });
    const { manifest: made } = generateManifest({ root, conditions: runtimeConditions(['--no-addons'], '') });

    write(root, { '.marmeon/manifest.json': made });
    const out = start(root);

    expect(out).toMatchObject({ regenerated: false, files: ['esm'] });
    expect(out.warning?.startsWith('The manifest was written without a condition this process has, and'), out.warning).toBe(true);
  });

  it.each<[string, unknown, object, string]>([
    ['Node refuses the target', { 'module-sync': './esm.js', default: 'b.js' }, {}, 'which Node refuses'],
    ['the file is missing', { 'module-sync': './esm.js', default: './gone.js' }, {}, 'which does not exist'],
    ['there is no default', { 'module-sync': './esm.js' }, {}, 'its entry does not export it'],
    [
      'only .d.cts types describe it',
      {
        'module-sync': { types: './esm.d.mts', default: './esm.mjs' },
        default: { types: './other.d.cts', default: './other.cjs' },
      },
      { types: undefined },
      'its entry does not export it',
    ],
  ])('builds and starts when a set cannot be listed, as %s, with one warning', (_name, exports, json, reason) => {
    const root = app(exports, json);
    const svc = 'node_modules/@acme/svc';

    write(root, { [`${svc}/esm.mjs`]: esm('esm'), [`${svc}/esm.d.mts`]: DECLARED, [`${svc}/other.d.cts`]: DECLARED });
    expect(start(root, { mode: 'build' })).toEqual({ loaded: [] });
    expect(readFileSync(manifestFile(root), 'utf8')).not.toContain(root);
    const plain = start(root);

    expect(plain).toMatchObject({ regenerated: false, files: ['esm'] });
    expect(plain.warning).toBeUndefined();

    const out = start(root, { flags: ['--no-require-module'] });

    expect(out).toMatchObject({ regenerated: false, files: ['esm'] });
    expect(out.warning?.split('\n')).toEqual([expect.stringContaining(reason)]);
    expect(out.warning).toContain('"module-sync"');
  });

  it('warns once per process', () => {
    const root = built({ 'module-sync': './esm.js', default: 'b.js' });
    const out = start(root, { flags: ['--no-require-module'], mode: 'twice' });

    expect(out.warning).toContain('which Node refuses');
    expect(out.again).toBe('none');
  });

  it('does not warn under a flag that changes nothing', () => {
    const out = start(built({ 'module-sync': './esm.js', default: 'b.js' }), { flags: ['--no-addons'] });

    expect(out).toEqual(bound('esm'));
  });

  it('keeps the variant fresh, and only its own sources count', () => {
    const root = app('./unused.js');
    const svc = 'packages/svc';
    const entry = `export { Dep as Clock } from '@acme/dep';
export class Svc {}
export class SvcProvider {}
`;

    write(root, {
      [`${svc}/package.json`]: {
        name: '@acme/svc',
        type: 'module',
        types: './types/index.d.ts',
        exports: { 'module-sync': './esm/index.js', default: './cjs/index.js' },
        dependencies: { '@acme/dep': '1.0.0' },
        marmeon: { providers: ['SvcProvider'] },
      },
      [`${svc}/esm/index.js`]: entry,
      [`${svc}/cjs/index.js`]: entry,
      [`${svc}/types/index.d.ts`]: `import { Dep } from '@acme/dep';
export declare class Svc { constructor(dep: Dep); }
export declare class SvcProvider {}
`,
      'node_modules/@acme/dep/package.json': { name: '@acme/dep', type: 'module', types: './index.d.ts', exports: './index.js' },
      'node_modules/@acme/dep/index.js': 'export class Dep {}\n',
      'node_modules/@acme/dep/index.d.ts': 'export declare class Dep {}\n',
    });
    rmSync(join(root, 'node_modules/@acme/svc'), { recursive: true });
    symlinkSync(join(root, svc), join(root, 'node_modules/@acme/svc'), 'dir');
    start(root, { mode: 'build' });
    const asFlag = 'as:--no-require-module';

    // The variant is in use: its provider is not the one this process, which has no flag, imports.
    expect(start(root, { mode: asFlag })).toMatchObject({ regenerated: false, same: false });
    write(root, { [`${svc}/cjs/package.json`]: { type: 'module' } });
    expect(start(root)).toMatchObject({ regenerated: false });
    expect(start(root, { mode: asFlag })).toMatchObject({ regenerated: true });
  });

  it('picks the variant for the full conditions from a manifest made without one', () => {
    const root = app(NODE_ADDONS);
    const conditions = runtimeConditions(['--no-addons'], '');
    const { manifest: made } = generateManifest({ root, conditions });

    write(root, { '.marmeon/manifest.json': made });
    expect(manifestPath(root, conditions)).toBe(manifestFile(root));

    expect(start(root)).toEqual(bound('esm'));
  });

  it.each<[string, unknown]>([
    ['missing', undefined],
    ['no array', 'x'],
    ['a null entry', [null]],
    ['an entry without conditions', [{}]],
    ['conditions that are no list', [{ conditions: 'x' }]],
    ['a reason that is no string', [{ conditions: [''], failed: 1 }]],
    ['a resolution without conditions', [EMPTY]],
    ['a resolution whose conditions are no list', [{ ...EMPTY, conditions: 'x' }]],
    ['no resolution and no reason', [{ conditions: [''] }]],
    ...Object.keys(EMPTY).map((key): [string, unknown] => [`no ${key}`, [{ conditions: [''], ...EMPTY, [key]: undefined }]]),
    ['modules that are no list', [{ conditions: [''], ...EMPTY, modules: 'x' }]],
    ['a hash that is no string', [{ conditions: [''], ...EMPTY, sourcesHash: 1 }]],
  ])('counts a manifest with malformed variants as stale: %s', (_name, variants) => {
    const root = built(MODULE_SYNC);

    writeFileSync(manifestFile(root), JSON.stringify({ ...manifest(root), variants }));

    expect(start(root)).toMatchObject({ regenerated: true, files: ['esm'] });
  });

  const DUAL = {
    'module-sync': { types: './index.d.mts', default: './index.mjs' },
    default: { types: './index.d.cts', default: './index.cjs' },
  };
  /** The files of a package that exports `Dep` as two builds, each with its own types. */
  const dual = (dir: string): Files => ({
    [`${dir}/index.mjs`]: 'export class Dep {}\n',
    [`${dir}/index.cjs`]: 'class Dep {}\nmodule.exports = { Dep };\n',
    [`${dir}/index.d.mts`]: 'export declare class Dep {}\n',
    [`${dir}/index.d.cts`]: 'export declare class Dep {}\n',
  });

  it('keeps the injection list a class has when the other set gives it none', () => {
    const root = app('./esm.js', { dependencies: { '@acme/dep': '1.0.0' } });
    const svc = 'node_modules/@acme/svc';

    write(root, {
      [`${svc}/esm.js`]: `export { Dep as Clock } from '@acme/dep';
export class Svc {}
export class SvcProvider {}
`,
      [`${svc}/esm.d.ts`]: `import { Dep } from '@acme/dep';
export declare class Svc { constructor(dep: Dep); }
export declare class SvcProvider {}
`,
      'node_modules/@acme/dep/package.json': { name: '@acme/dep', type: 'module', exports: DUAL },
      ...dual('node_modules/@acme/dep'),
    });
    start(root, { mode: 'build' });
    const out = start(root, { flags: ['--no-require-module'] });

    expect(out).toMatchObject({ regenerated: false, inject: 1 });
    expect(out.warning?.split('\n')).toEqual([expect.stringContaining('cannot bind "Svc" of @acme/svc')]);
    // The reason the other set has for the class comes with it.
    expect(out.warning).toContain('is only a type \u2014 the package needs to export a token for it. The app therefore');
  });

  it('keeps the injection list of a class that only a subpath has when the other set loses the class', () => {
    const root = app({ '.': './esm.js', './x': DUAL });
    const svc = 'node_modules/@acme/svc';
    const declared = `import { Clock } from './esm.js';
export declare class Extra { constructor(clock: Clock); }
`;

    write(root, {
      ...dual(svc),
      [`${svc}/index.mjs`]: 'export class Extra {}\n',
      [`${svc}/index.cjs`]: 'class Extra {}\nmodule.exports = { Extra };\n',
      [`${svc}/index.d.mts`]: declared,
      [`${svc}/index.d.cts`]: declared,
    });
    start(root, { mode: 'build' });
    const out = start(root, { flags: ['--no-require-module'] });

    expect(out.warning).toContain('cannot bind "Extra" of @acme/svc');
    expect(manifest(root).variants).toMatchObject([{ failed: expect.stringContaining('gives discovery no class') }]);
    expect(manifest(root).injections).toContainEqual(
      expect.objectContaining({ class: [expect.any(Number), 'Extra'], inject: [[0, 'Clock']] }),
    );
  });

  describe.each<[string, string, string]>([
    ['is not listed', 'other.js', 'which Node refuses'],
    ['does not load', './throws.js', 'throws.js did not load (Error).'],
    ['is out of date', './other.js', 'Its lists are out of date: build again.'],
  ])('where the variant %s and a hook made a file of the main lists valid', (state, fallback, reason) => {
    /** Built with the hook, which names the file by the conditions, or always the one of the main lists. */
    function hooked(always: boolean): { root: string; hook: string[] } {
      const root = app({ 'node-addons': 'esm.js', default: fallback });
      const hook = ['--import', pathToFileURL(join(root, 'repair.mjs')).href];

      write(root, {
        'node_modules/@acme/svc/throws.js': "throw new Error('broken');\n",
        'node_modules/@acme/svc/throws.d.ts': DECLARED,
        'repair.mjs': repair(root, always),
      });
      expect(start(root, { flags: hook, mode: 'build' })).toEqual({ loaded: [] });
      expect(manifest(root).asked).toMatchObject([{ file: 'node_modules/@acme/svc/esm.js' }]);

      if (state === 'is out of date') {
        const { variants, ...made } = manifest(root);

        write(root, {
          '.marmeon/manifest.json': { ...made, variants: variants.map((entry) => ({ ...entry, sourcesHash: '' })) },
        });
      }

      return { root, hook };
    }

    it('starts with the main lists while Node still names the file', () => {
      const { root, hook } = hooked(true);
      const out = start(root, { flags: ['--no-addons', ...hook] });

      expect(out).toMatchObject({ regenerated: false, files: ['esm'] });
      expect(out.warning?.split('\n')).toEqual([expect.stringContaining(reason)]);
    });

    it('stops without loading the file when Node no longer names it', () => {
      const { root, hook } = hooked(false);

      // Without the hook Node refuses the form; with it, it names another file under the flag. Neither start can write the manifest again:
      // what stops it is the refused form or, where that form is not read first, the parser.
      for (const flags of [['--no-addons'], ['--no-addons', ...hook]]) {
        expect(start(root, { flags })).toMatchObject({ error: expect.stringMatching(/marmeon:K7|--no-addons/), loaded: [] });
      }
    });
  });

  /** An app whose \`Svc\` takes the \`Dep\` of a package it does not list, which takes a class of its own. */
  function umd(): string {
    const root = app('./esm.js', { dependencies: { '@acme/dep': '1.0.0' } });
    const svc = 'node_modules/@acme/svc';
    const dep = 'node_modules/@acme/dep';

    write(root, {
      [`${svc}/esm.d.ts`]: `import { Dep } from '@acme/dep';
export declare class Svc { constructor(dep: Dep); }
export declare class SvcProvider {}
`,
      [`${dep}/package.json`]: {
        name: '@acme/dep',
        type: 'module',
        types: './index.d.ts',
        exports: { 'module-sync': './index.mjs', default: './umd.cjs' },
      },
      [`${dep}/index.mjs`]: 'export class Inner {}\nexport class Dep {}\n',
      // Node sees no named export in this form, only the default one.
      [`${dep}/umd.cjs`]: `(function (factory) {
  module.exports = factory();
})(function () {
  class Inner {}
  class Dep {}
  return { Dep, Inner };
});
`,
      [`${dep}/index.d.ts`]: `export declare class Inner {}
export declare class Dep { constructor(inner: Inner); }
`,
    });

    return root;
  }

  it('starts with the main lists when a file of the variant lacks an export', () => {
    const root = umd();

    expect(start(root, { mode: 'build' })).toEqual({ loaded: [] });
    const out = start(root, { flags: ['--no-require-module'] });

    expect(out.error).toBeUndefined();
    expect(out).toMatchObject({ regenerated: false, files: ['esm'], names: ['Dep'] });
    expect(out.warning?.split('\n')).toEqual([expect.stringContaining('node_modules/@acme/dep/umd.cjs has no export "')]);
  });

  it('starts with the main lists when a file of the variant does not load', () => {
    const root = app({ 'module-sync': './esm.js', default: './throws.js' });

    write(root, {
      'app.mjs': 'export {};\n',
      'node_modules/@acme/svc/throws.js': "throw new Error('broken');\n",
      'node_modules/@acme/svc/throws.d.ts': DECLARED,
    });
    expect(start(root, { mode: 'build' })).toEqual({ loaded: [] });
    const out = start(root, { flags: ['--no-require-module'] });

    expect(out.error).toBeUndefined();
    expect(out).toMatchObject({ regenerated: false, files: ['esm'] });
    expect(out.warning?.split('\n')).toEqual([expect.stringContaining('node_modules/@acme/svc/throws.js did not load (Error).')]);
    expect(out.warning).not.toContain('broken');
  });

  it('writes the manifest again without a flag when the parser did not load for another set', () => {
    const root = app(
      { 'module-sync': { types: './esm.d.ts', default: './esm.js' }, default: './other.js' },
      { types: undefined, marmeon: { providers: [] } },
    );

    rmSync(join(root, 'node_modules/@acme/svc/other.d.ts'));
    expect(start(root, { flags: ['--no-require-module'] })).toMatchObject({ regenerated: true });
    const out = start(root);

    expect(out).toMatchObject({ regenerated: true, inject: 1 });
    expect(out.warning).toBeUndefined();
  });

  it('lists no variant whose lists every start would find stale', () => {
    const root = app('./unused.js');
    const svc = 'packages/svc';
    const outside = realpathSync(tempDir('marmeon-flag-conditions-'));
    const entry = 'export class Svc {}\nexport class SvcProvider {}\n';

    rmSync(join(root, 'node_modules/@acme/svc'), { recursive: true });
    write(outside, { 'package.json': { type: 'module' } });
    write(root, {
      [`${svc}/package.json`]: {
        name: '@acme/svc',
        type: 'module',
        types: './types/index.d.ts',
        exports: { 'module-sync': './esm/index.js', default: './cjs/index.js' },
        marmeon: { providers: ['SvcProvider'] },
      },
      [`${svc}/esm/index.js`]: entry,
      [`${svc}/cjs/index.js`]: entry,
      // The package does not list "@acme/dep", so the class is unresolvable under both sets.
      [`${svc}/types/index.d.ts`]: `import { Dep } from '@acme/dep';
export declare class Svc { constructor(dep: Dep); }
export declare class SvcProvider {}
`,
    });
    symlinkSync(join(outside, 'package.json'), join(root, svc, 'cjs/package.json'));
    symlinkSync(join(root, svc), join(root, 'node_modules/@acme/svc'), 'dir');
    expect(start(root, { mode: 'build' })).toEqual({ loaded: [] });
    const out = start(root, { flags: ['--no-require-module'] });

    expect(out.error).toBeUndefined();
    expect(out).toMatchObject({ regenerated: false });
    expect(out.warning?.split('\n')).toEqual([expect.stringContaining('link')]);
  });

  const declaring = (name: string) => `export declare class Clock {}
export declare class ${name} { constructor(clock: Clock); }
`;
  const defining = (name: string) => `export class Clock {}\nexport class ${name} {}\n`;

  it('tells apart one export name on two subpaths, of which one is lost', () => {
    const root = app({ '.': './esm.js', './x': './x.js', './y': DUAL });
    const svc = 'node_modules/@acme/svc';

    write(root, {
      ...dual(svc),
      [`${svc}/x.js`]: defining('Extra'),
      [`${svc}/x.d.ts`]: declaring('Extra'),
      [`${svc}/index.mjs`]: defining('Extra'),
      [`${svc}/index.d.mts`]: declaring('Extra'),
    });
    start(root, { mode: 'build' });

    expect(start(root, { flags: ['--no-require-module'] }).warning).toContain('cannot bind "Extra" of @acme/svc');
  });

  it('tells apart one export name in two packages, of which one loses it', () => {
    const root = app(MODULE_SYNC);
    const one = 'node_modules/@acme/one';

    write(root, {
      'package.json': { name: 'app', type: 'module', dependencies: { '@acme/one': '*', '@acme/svc': '*' } },
      [`${one}/package.json`]: { name: '@acme/one', type: 'module', exports: DUAL, marmeon: {} },
      ...dual(one),
      [`${one}/index.mjs`]: defining('Svc'),
      [`${one}/index.d.mts`]: declaring('Svc'),
    });
    // Listed first, so its class is looked for first: the other package's must not stand in for it.
    start(root, { mode: 'build' });

    expect(start(root, { flags: ['--no-require-module'] }).warning).toContain('cannot bind "Svc" of @acme/one');
  });

  it('does not take a class a package gains for one it loses', () => {
    const root = app({ '.': './esm.js', './x': { 'module-sync': './x.js', default: './y.js' } });
    const svc = 'node_modules/@acme/svc';

    write(root, {
      [`${svc}/x.js`]: defining('Before'),
      [`${svc}/x.d.ts`]: declaring('Before'),
      [`${svc}/y.js`]: defining('After'),
      [`${svc}/y.d.ts`]: declaring('After'),
    });
    start(root, { mode: 'build' });

    expect(start(root, { flags: ['--no-require-module'] }).warning).toContain('cannot bind "Before" of @acme/svc');
  });

  it('takes a variant of an app with a class that has no injection list under either set', () => {
    const root = app(MODULE_SYNC);
    const svc = 'node_modules/@acme/svc';
    const declared = `${DECLARED}export declare class Named { constructor(name: string); }\n`;

    write(root, {
      [`${svc}/esm.js`]: `${esm('esm')}export class Named {}\n`,
      [`${svc}/other.js`]: `${esm('other')}export class Named {}\n`,
      [`${svc}/esm.d.ts`]: declared,
      [`${svc}/other.d.ts`]: declared,
    });
    start(root, { mode: 'build' });

    expect(start(root, { flags: ['--no-require-module'] })).toEqual(bound('other'));
  });

  /** A workspace package with a build per set of \`module-sync\`, whose \`Svc\` takes a class of \`@acme/dep\`. */
  function workspace(): string {
    const root = app('./unused.js');
    const svc = 'packages/svc';
    const entry = `export { Dep as Clock } from '@acme/dep';
export class Svc {}
export class SvcProvider { static file = 'built'; }
`;

    rmSync(join(root, 'node_modules/@acme/svc'), { recursive: true });
    write(root, {
      [`${svc}/package.json`]: {
        name: '@acme/svc',
        type: 'module',
        types: './types/index.d.ts',
        exports: { 'module-sync': './esm/index.js', default: './cjs/index.js' },
        dependencies: { '@acme/dep': '1.0.0' },
        marmeon: { providers: ['SvcProvider'] },
      },
      [`${svc}/esm/index.js`]: entry,
      [`${svc}/cjs/index.js`]: entry,
      [`${svc}/types/index.d.ts`]: `import { Dep } from '@acme/dep';
export declare class Svc { constructor(dep: Dep); }
export declare class SvcProvider {}
`,
      'node_modules/@acme/dep/package.json': { name: '@acme/dep', type: 'module', types: './index.d.ts', exports: './index.js' },
      'node_modules/@acme/dep/index.js': 'export class Dep {}\n',
      'node_modules/@acme/dep/index.d.ts': 'export declare class Dep {}\n',
    });
    symlinkSync(join(root, svc), join(root, 'node_modules/@acme/svc'), 'dir');

    return root;
  }

  it('starts with the main lists when the lists of the set are out of date and it cannot write them', () => {
    const root = workspace();

    expect(start(root, { mode: 'build' })).toEqual({ loaded: [] });
    write(root, { 'packages/svc/cjs/package.json': { type: 'module' } });
    const out = start(root, { flags: ['--no-require-module'] });

    expect(out.error).toBeUndefined();
    expect(out).toMatchObject({ regenerated: false, files: ['built'], same: false });
    expect(out.warning?.split('\n')).toEqual([expect.stringContaining('Its lists are out of date: build again.')]);
  });

  it('names why it took the main lists when they do not load either', () => {
    const root = app('./esm.js');
    const one = 'node_modules/@acme/one';

    write(root, {
      // Listed first: its file is the one the variant fails at.
      'package.json': { name: 'app', type: 'module', dependencies: { '@acme/one': '*', '@acme/svc': '*' } },
      [`${one}/package.json`]: {
        name: '@acme/one',
        type: 'module',
        types: './esm.d.ts',
        exports: { 'module-sync': './esm.js', default: './throws.js' },
        marmeon: { providers: ['SvcProvider'] },
      },
      [`${one}/esm.js`]: esm('one'),
      [`${one}/throws.js`]: "throw new Error('variant broke');\n",
      [`${one}/esm.d.ts`]: DECLARED,
      [`${one}/throws.d.ts`]: DECLARED,
      'node_modules/@acme/svc/esm.js': "throw Object.assign(new Error('main broke'), { code: 'MAIN' });\n",
    });
    expect(start(root, { mode: 'build' })).toEqual({ loaded: [] });
    const out = start(root, { flags: ['--no-require-module'] });

    expect(out.error).toContain('main broke');
    expect(out.error).toContain('node_modules/@acme/one/throws.js did not load (Error).');
    expect(out.error).not.toContain('The app therefore starts');
    expect(out).toMatchObject({ code: 'MAIN', cause: 'main broke' });
  });

  it('does not take a rejected variant at a second boot of the process', () => {
    const root = umd();
    const two = 'node_modules/@acme/two';

    write(root, {
      // The only missing export is one a class of a file both sets share names: after the first boot it has a list of its own.
      'node_modules/@acme/dep/index.d.ts': 'export declare class Dep {}\n',
      'node_modules/@acme/dep/umd.cjs': '(function (factory) {\n  module.exports = factory();\n})(() => ({}));\n',
      'package.json': { name: 'app', type: 'module', dependencies: { '@acme/svc': '*', '@acme/two': '*' } },
      [`${two}/package.json`]: {
        name: '@acme/two',
        type: 'module',
        types: './esm.d.ts',
        exports: MODULE_SYNC,
        marmeon: { providers: ['SvcProvider'] },
      },
      [`${two}/esm.js`]: esm('esm'),
      [`${two}/other.js`]: esm('other'),
      [`${two}/esm.d.ts`]: DECLARED,
      [`${two}/other.d.ts`]: DECLARED,
    });
    expect(start(root, { mode: 'build' })).toEqual({ loaded: [] });
    const out = start(root, { flags: ['--no-require-module'], mode: 'twice' });

    expect(out.warning).toContain('has no export "Dep"');
    expect(out.againFiles).toEqual(out.files);
    expect(out.again).toBe('none');
  });

  it('does not write the manifest again under another flag because the parser did not load', () => {
    const root = app(
      { 'module-sync': { types: './esm.d.ts', default: './esm.js' }, default: './other.js' },
      { types: undefined, marmeon: { providers: [] } },
    );

    rmSync(join(root, 'node_modules/@acme/svc/other.d.ts'));
    expect(start(root, { flags: ['--no-require-module'] })).toMatchObject({ regenerated: true });
    const out = start(root, { flags: ['--no-addons'] });

    expect(out).toMatchObject({ regenerated: false });
    expect(out.warning).toContain('The parser could not be loaded');
  });

  it('starts with the main lists when a file of the variant imports a package that is not there', () => {
    const root = app({ 'module-sync': './esm.js', default: './needs.js' });

    write(root, {
      'node_modules/@acme/svc/needs.js': "import 'nowhere';\n",
      'node_modules/@acme/svc/needs.d.ts': DECLARED,
    });
    expect(start(root, { mode: 'build' })).toEqual({ loaded: [] });
    const out = start(root, { flags: ['--no-require-module'] });

    expect(out).toMatchObject({ regenerated: false, files: ['esm'] });
    expect(out.warning).toContain('needs.js did not load (ERR_MODULE_NOT_FOUND).');
  });

  it.each([
    ['SvcProvider', 'Svc'],
    ['Svc', 'SvcProvider'],
  ])('starts with the main lists when a file of the variant has no %s', (lacking, present) => {
    const root = app({ 'module-sync': './esm.js', default: './part.cjs' });

    write(root, {
      'node_modules/@acme/svc/part.cjs': `class Clock {}\nclass ${present} {}\nmodule.exports = { Clock, ${present} };\n`,
      'node_modules/@acme/svc/part.d.ts': DECLARED,
    });
    expect(start(root, { mode: 'build' })).toEqual({ loaded: [] });
    const out = start(root, { flags: ['--no-require-module'] });

    expect(out).toMatchObject({ regenerated: false, files: ['esm'] });
    expect(out.warning).toContain(`part.cjs has no export "${lacking}".`);
  });

  it('writes the manifest again when a file of a variant is gone and the process has no flag', () => {
    const root = app({ 'node-addons': './later.js', default: './esm.js' });
    const svc = 'node_modules/@acme/svc';

    write(root, { [`${svc}/later.js`]: esm('later'), [`${svc}/later.d.ts`]: DECLARED });
    const { manifest: made } = generateManifest({ root, conditions: runtimeConditions(['--no-addons'], '') });

    write(root, { '.marmeon/manifest.json': made });
    // A change of an installed package, which no freshness check sees.
    rmSync(join(root, svc, 'later.js'));
    write(root, {
      [`${svc}/package.json`]: {
        name: '@acme/svc',
        type: 'module',
        types: './esm.d.ts',
        exports: './esm.js',
        marmeon: { providers: ['SvcProvider'] },
      },
    });
    const out = start(root);

    expect(out).toMatchObject({ regenerated: true, files: ['esm'] });
    expect(out.warning).toBeUndefined();
  });

  it('takes a variant whose class has a list of its own, though a file lacks a class the manifest names for it', () => {
    const root = app({ 'module-sync': './esm.js', default: './own.js' });

    write(root, {
      'node_modules/@acme/svc/own.js': `export class Svc { static inject = []; }
export class SvcProvider { static file = 'own'; }
`,
      'node_modules/@acme/svc/own.d.ts': DECLARED,
    });
    expect(start(root, { mode: 'build' })).toEqual({ loaded: [] });
    const out = start(root, { flags: ['--no-require-module'] });

    expect(out).toMatchObject({ regenerated: false, files: ['own'], inject: 0 });
    expect(out.warning).toBeUndefined();
  });

  it.each<[string, () => Record<string, unknown>, RegExp]>([
    [
      'throws',
      () => {
        throw new Error('routed failure');
      },
      /^routed failure$/,
    ],
    ['lacks an export', () => ({}), /has no export "SvcProvider", which the app's packages need to boot/],
  ])('keeps the error of a test for a routed module of a variant that %s', async (_name, module, error) => {
    const root = workspace();
    const slot = Symbol.for('marmeon.test.import');
    const global = globalThis as Record<symbol, unknown>;
    const before = global[slot];

    writeManifest({ root, conditions: runtimeConditions([], '') });
    // The files of the main lists work: only the error of the variant's can stop the start.
    global[slot] = async (url: string) => (url.includes('/cjs/') ? module() : { Svc: class {}, SvcProvider: class {} });

    try {
      await expect(loadDiscoveredPackages({ root, conditions: runtimeConditions(['--no-require-module'], '') })).rejects.toThrow(
        error,
      );
    } finally {
      global[slot] = before;
    }
  });

  it('finds the manifest up to date in a copied app', () => {
    const root = built(MODULE_SYNC);
    // As deep as the original: where the way up ends at an open folder such as `/tmp`, its distance is part of the hash.
    const copy = realpathSync(tempDir('marmeon-flag-conditions-'));

    cpSync(root, copy, { recursive: true });

    expect(start(copy, { flags: ['--no-require-module'] })).toEqual(bound('other'));
  });

  it('reads nothing more for an app whose packages do not differ', () => {
    const counted = (exports: unknown) => start(app(exports), { mode: 'build', count: true });
    const neutral = counted({ import: './esm.js', default: './esm.js' });

    // One generation reads the package.json of a listed package once: a second run for an app that does not differ would read it again.
    expect(neutral.reads).toBe(1);
    expect(counted({ 'module-sync': './esm.js', default: './esm.js' })).toMatchObject({ reads: 1, calls: neutral.calls });
    expect(counted(MODULE_SYNC).calls).toBeGreaterThan(neutral.calls!);
  });

  it.each<[string, unknown]>([
    ['for an app without a variant', { import: './esm.js', default: './esm.js' }],
    ['for an app with a variant that it takes', MODULE_SYNC],
  ])('starts under a flag with the calls of a start without one, %s', (_name, exports) => {
    const root = built(exports);
    const plain = start(root, { count: true }).calls!;

    expect(plain).toBeGreaterThan(0);
    expect(start(root, { flags: ['--no-require-module'], count: true }).calls).toBe(plain);
  });
});

describe('a start under a Node flag that cannot load the parser', { timeout: 120_000 }, () => {
  const ADDONS = 'without native addons (`--no-addons`, or `--permission` without `--allow-addons`)';
  const REQUIRE = 'without `require()` of ES modules (`--no-require-module`)';
  const flagged: [string, string[], string, string][] = [
    ['--no-require-module', ['--no-require-module'], REQUIRE, ADDONS],
    ['--no-addons', ['--no-addons'], ADDONS, REQUIRE],
    ['--permission', PERMISSION, ADDONS, REQUIRE],
  ];

  it.each(
    flagged.flatMap(([name, flags, said, unsaid]) => ['missing', 'stale'].map((state) => ({ name, flags, said, unsaid, state }))),
  )('names the flag and the build when a $state manifest must be written under $name', ({ flags, said, unsaid, state }) => {
    const root = app('./esm.js');

    if (state === 'stale') {
      expect(start(root, { mode: 'build' })).toEqual({ loaded: [] });
      write(root, { 'package.json': { name: 'app', type: 'module', dependencies: { '@acme/svc': '2.0.0' } } });
    }

    const before = existsSync(join(root, '.marmeon')) ? readFileSync(manifestFile(root), 'utf8') : undefined;
    const out = start(root, { flags });

    expect(out.error).toContain(said);
    expect(out.error).toContain('Run this command without the flag.');
    expect(out.error).toContain('run `marmeon build` (or `marmeon discover`) without it;');
    expect(out.error).not.toContain(unsaid);
    expect(out.cause).toBeDefined();
    if (before === undefined) expect(existsSync(join(root, '.marmeon'))).toBe(false);
    else expect(readFileSync(manifestFile(root), 'utf8')).toBe(before);
  });

  it('names both features when both flags remove them', () => {
    const out = start(app('./esm.js'), { flags: ['--no-addons', '--no-require-module'] });

    expect(out.error).toContain(`${ADDONS} and ${REQUIRE}.`);
    expect(out.error).toContain('Run this command without the flags.');
    expect(out.error).toContain('without them;');
  });

  it('passes on another failure to load the parser as it is', () => {
    const root = app('./esm.js');

    write(root, {
      'broken.mjs': `import { registerHooks } from 'node:module';
registerHooks({
  resolve: (specifier, context, next) => {
    if (specifier === 'oxc-parser') throw Object.assign(new Error('the parser is broken'), { code: 'BROKEN' });
    return next(specifier, context);
  },
});
`,
    });

    expect(start(root, { flags: ['--import', pathToFileURL(join(root, 'broken.mjs')).href] })).toEqual({
      error: 'the parser is broken',
      code: 'BROKEN',
      loaded: [],
    });
  });
});
