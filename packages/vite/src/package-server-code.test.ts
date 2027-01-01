import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import { build, createLogger, createServer, type InlineConfig, type Plugin } from 'vite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { marmeon, type MarmeonOptions } from './plugin.ts';
import { tempDir } from '../../../scripts/test/temp-dir.js';

const NAME = '@acme/board';
const MAIL = 'server-mail-marker';
const PROVIDER = 'server-provider-marker';
const SSR = 'server-renderer-marker';
/** Code of the browser that a passing build must carry. */
const CLIENT = 'client-view-marker';

type Files = Record<string, string>;

interface Fixture {
  /** Files of the package, by their path in it. `installed` ships them from `dist/` instead of `src/`. */
  readonly files?: Files;
  readonly appFiles?: Files;
  /** Keys of the package's `"marmeon"` field that replace or add to the defaults. */
  readonly field?: Record<string, unknown>;
  readonly installed?: boolean;
  /** Subpaths of the package's `exports` that replace or add to the defaults. */
  readonly exports?: Record<string, unknown>;
  /** `false` leaves the source condition out of `NODE_OPTIONS` for a workspace package. */
  readonly source?: boolean;
}

const view = (body = '') => `${body}export default () => '${CLIENT}';\n`;

/**
 * A workspace with the app in `apps/web` and `@acme/board` outside of it, linked into the app's `node_modules`: read from its
 * sources in `packages/board`, or installed the way pnpm lays it out, with its files in `dist/`.
 */
function workspace(fixture: Fixture): { root: string; pkg: string } {
  const { files = {}, appFiles = {}, field = {}, installed = false, source = true } = fixture;

  vi.stubEnv('NODE_OPTIONS', installed || !source ? '' : '--conditions=@marmeon/source');
  const ws = realpathSync(tempDir('marmeon-package-server-code-'));
  const root = join(ws, 'apps/web');
  const pkg = join(ws, installed ? 'node_modules/.pnpm/board/node_modules/@acme/board' : 'packages/board');
  const base = installed ? 'dist' : 'src';
  const ext = installed ? 'js' : 'ts';
  const x = installed ? 'js' : 'tsx';
  const target = (file: string) =>
    installed ? `./dist/${file}.js` : { '@marmeon/source': `./src/${file}`, default: './dist/none.js' };
  const entry = (file: string, extension: string) => target(installed ? file : `${file}.${extension}`);
  const manifest = {
    name: NAME,
    version: '1.0.0',
    type: 'module',
    exports: {
      '.': entry('index', ext),
      './area/client': entry('area/client', ext),
      './area/ssr': entry('area/ssr', ext),
      './views/*': installed ? './dist/views/*.js' : { '@marmeon/source': './src/views/*.tsx', default: './dist/views/*.js' },
      ...fixture.exports,
    },
    marmeon: {
      namespace: 'board',
      entry: { client: './area/client', ssr: './area/ssr' },
      views: './views',
      mailViews: [`${base}/mail`],
      ...field,
    },
  };
  const write = (dir: string, all: Files) => {
    for (const [path, content] of Object.entries(all)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), content);
    }
  };

  write(ws, { 'pnpm-workspace.yaml': 'packages: []\n', 'package.json': '{ "private": true }' });
  write(root, {
    'package.json': JSON.stringify({ name: 'fixture', private: true, type: 'module', dependencies: { [NAME]: '*' } }),
    'index.html': '<!doctype html><html><head></head><body><div id="app"></div></body></html>',
    'bootstrap/client.ts': "import pages from 'virtual:marmeon/pages';\nfor (const load of Object.values(pages)) void load();\n",
    'bootstrap/ssr.ts': 'export const render = () => 1;\n',
    'modules/demo/views/Home.tsx': 'export default 1;\n',
    ...appFiles,
  });
  write(pkg, {
    'package.json': JSON.stringify(manifest),
    [`${base}/index.${ext}`]: 'export {};\n',
    [`${base}/area/client.${ext}`]:
      "import pages from 'virtual:marmeon/pages/board';\nfor (const load of Object.values(pages)) void load();\n",
    [`${base}/area/ssr.${ext}`]: "export const render = () => 'ssr';\n",
    [`${base}/views/Index.${x}`]: view(),
    [`${base}/mail/Welcome.${x}`]: `export default function Welcome() {\n  return ['${MAIL}', Math.random()];\n}\n`,
    ...files,
  });
  mkdirSync(join(root, 'node_modules/@acme'), { recursive: true });
  symlinkSync(pkg, join(root, 'node_modules', NAME), 'dir');

  return { root, pkg };
}

/** The message of a failed build, `undefined` when it passes. */
async function run(root: string, options: MarmeonOptions = {}, config: InlineConfig = {}): Promise<string | undefined> {
  try {
    await build({
      root,
      configFile: false,
      logLevel: 'silent',
      ...config,
      plugins: [
        ...marmeon({ entries: { client: 'bootstrap/client.ts', ssr: 'bootstrap/ssr.ts' }, ...options }),
        ...(config.plugins ?? []),
      ],
    });
  } catch (error) {
    return (error as Error).message;
  }

  return undefined;
}

function carries(root: string, marker: string, dir = 'dist/client'): string[] {
  const from = join(root, dir);

  if (!existsSync(from)) return [];

  return readdirSync(from, { recursive: true, encoding: 'utf8' })
    .map((file) => join(from, file))
    .filter((path) => statSync(path).isFile() && readFileSync(path, 'utf8').includes(marker));
}

const importsMail = "import Welcome from '../mail/Welcome.tsx';\nexport default () => Welcome();\n";

/** A provider with its wiring to a mail view: nothing but a use of the class brings it into a bundle. */
const provider = (declaration = 'export class BoardServiceProvider') =>
  `import Welcome from './mail/Welcome.tsx';\nexport const PREFIX = 'client-prefix-marker';\n${declaration} {\n  static config = ['${PROVIDER}'];\n  boot() {\n    return Welcome;\n  }\n}\n`;

const withProvider = (files: Files): Fixture => ({
  field: { providers: ['BoardServiceProvider'] },
  files: {
    'src/index.ts': "export { BoardServiceProvider } from './provider.ts';\nexport { LIMIT } from './limits.ts';\n",
    'src/limits.ts': "export const LIMIT = 'client-limit-marker';\n",
    'src/provider.ts': provider(),
    ...files,
  },
});

const usesProvider = (from: string) =>
  `import { BoardServiceProvider } from '${from}';\nexport default () => [BoardServiceProvider.config, '${CLIENT}'];\n`;

const MAIL_WHAT = 'a file of its "mailViews"';
const PROVIDER_WHAT = 'the service provider BoardServiceProvider';
const MAPS_OFF = 'Turn the source maps off (`build.sourcemap`, `output.sourcemap`), or ';
const OWN_FIX = 'Fix it in the package: move what its browser code needs into a module of its own.';

/** The build fails with the line for `file` of the package, and `marker` is in no file of `dist/client`. */
async function refused(fixture: Fixture, file: string, what: string, marker: string, config: InlineConfig = {}): Promise<string> {
  const { root } = workspace(fixture);
  const error = (await run(root, {}, config)) ?? 'built';

  expect(carries(root, marker)).toEqual([]);
  expect(error).toContain(`[marmeon] ${NAME}/${file} — ${what} is server code of the package ${NAME}, and the `);
  expect(error).not.toContain(marker);

  return error;
}

/** The build passes: it carries `client`, and none of the server's markers. */
async function built(fixture: Fixture, client: string = CLIENT): Promise<string> {
  const { root } = workspace(fixture);

  expect(await run(root)).toBeUndefined();
  expect(carries(root, client)).not.toEqual([]);
  for (const marker of [MAIL, PROVIDER, SSR]) expect(carries(root, marker)).toEqual([]);

  return root;
}

function ignoresCase(): boolean {
  const dir = tempDir('marmeon-package-server-code-');

  writeFileSync(join(dir, 'case.txt'), '');

  return existsSync(join(dir, 'CASE.TXT'));
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('server code of a package in the browser', () => {
  it('a view that imports a mail view of its package, read from its sources', async () => {
    const error = await refused({ files: { 'src/views/Index.tsx': importsMail } }, 'src/mail/Welcome.tsx', MAIL_WHAT, MAIL);

    expect(error).toContain(
      `[marmeon] ${NAME}/src/mail/Welcome.tsx — a file of its "mailViews" is server code of the package ${NAME}, and the build bundles it into the browser: ${NAME}/src/area/client.ts → ${NAME}/src/views/Index.tsx → ${NAME}/src/mail/Welcome.tsx. Fix it in the package: move what its browser code needs into a module outside "mailViews", or name the file in the package's "browser" globs if the browser may have it.`,
    );
  });

  const large = `// ${'x'.repeat(5000)}\n`;

  it.each([
    ['import.meta.glob', "export default () => import.meta.glob('../mail/*.tsx');\n", ''],
    ['?raw', "import text from '../mail/Welcome.tsx?raw';\nexport default () => text;\n", ''],
    ['?url', "import url from '../mail/Welcome.tsx?url';\nexport default () => url;\n", ''],
    ['new URL() of a large file', "export default () => new URL('../mail/Welcome.tsx', import.meta.url).href;\n", large],
    ['new URL() of a small file', "export default () => new URL('../mail/Welcome.tsx', import.meta.url).href;\n", ''],
  ])('a mail view loaded with %s', async (_, code, padding) => {
    await refused(
      {
        files: {
          'src/views/Index.tsx': code,
          'src/mail/Welcome.tsx': `export default () => ['${MAIL}', Math.random()];\n${padding}`,
        },
      },
      'src/mail/Welcome.tsx',
      MAIL_WHAT,
      MAIL,
    );
  });

  it('a mail view loaded with import(), with the way to it', async () => {
    const error = await refused(
      { files: { 'src/views/Index.tsx': "export default () => import('../mail/Welcome.tsx');\n" } },
      'src/mail/Welcome.tsx',
      MAIL_WHAT,
      MAIL,
    );

    expect(error).toContain(
      `bundles it into the browser: ${NAME}/src/area/client.ts → ${NAME}/src/views/Index.tsx → ${NAME}/src/mail/Welcome.tsx. `,
    );
  });

  it.each<[string, Files, string]>([
    [
      'a renamed re-export and export *',
      {
        'src/index.ts': "export * from './barrel.ts';\n",
        'src/barrel.ts': "export { Inner as BoardServiceProvider } from './provider.ts';\n",
        'src/provider.ts': provider('export class Inner'),
      },
      'src/provider.ts',
    ],
    [
      'a default export passed on by an import',
      {
        'src/index.ts': "export { default as BoardServiceProvider } from './passed.ts';\n",
        'src/passed.ts': "import Inner from './provider.ts';\nexport default Inner;\n",
        'src/provider.ts': provider('export default class Inner'),
      },
      'src/provider.ts',
    ],
  ])('a view that uses the provider class, through the package’s own entry, %s', async (_, files, file) => {
    const error = await refused(
      withProvider({ ...files, 'src/views/Index.tsx': usesProvider(NAME) }),
      file,
      PROVIDER_WHAT,
      PROVIDER,
    );

    expect(error).toContain(`→ ${NAME}/src/views/Index.tsx → ${NAME}/src/index.ts → `);
    expect(error).toContain(OWN_FIX);
  });

  it('a provider that only a side effect keeps in the output', async () => {
    await refused(
      withProvider({
        'src/provider.ts': `export class BoardServiceProvider {\n  static {\n    globalThis.console.log('${PROVIDER}');\n  }\n}\n`,
        'src/views/Index.tsx': `import { LIMIT } from '${NAME}';\nexport default () => LIMIT;\n`,
      }),
      'src/provider.ts',
      PROVIDER_WHAT,
      PROVIDER,
    );
  });

  it('a mail view that a worker of the package imports', async () => {
    await refused(
      {
        files: {
          'src/views/Index.tsx':
            "export default () => new Worker(new URL('../worker.ts', import.meta.url), { type: 'module' });\n",
          'src/worker.ts': "import Welcome from './mail/Welcome.tsx';\npostMessage(Welcome());\n",
        },
      },
      'src/mail/Welcome.tsx',
      MAIL_WHAT,
      MAIL,
    );
  });

  it('an installed package behind a pnpm link: component → helper → a folder listed as dist/mail', async () => {
    const error = await refused(
      {
        installed: true,
        files: {
          'dist/views/Index.js': "import { card } from '../card.js';\nexport default () => card();\n",
          'dist/card.js': "import { greet } from './helper.js';\nexport const card = () => greet();\n",
          'dist/helper.js': "import Welcome from './mail/Welcome.js';\nexport const greet = () => Welcome();\n",
        },
      },
      'dist/mail/Welcome.js',
      MAIL_WHAT,
      MAIL,
    );

    expect(error).toContain(`${NAME}/dist/card.js → ${NAME}/dist/helper.js → ${NAME}/dist/mail/Welcome.js. `);
    expect(error).toContain(`Your app cannot fix it: report it to the authors of ${NAME}, whose browser code loads it.`);
  });

  it('a page of the app that uses the provider of an installed package', async () => {
    const error = await refused(
      {
        installed: true,
        field: { providers: ['BoardServiceProvider'] },
        files: {
          'dist/index.js': "export { BoardServiceProvider } from './provider.js';\n",
          'dist/provider.js': `export class BoardServiceProvider {\n  static config = ['${PROVIDER}'];\n}\n`,
        },
        appFiles: { 'modules/demo/views/Home.tsx': usesProvider(NAME) },
      },
      'dist/provider.js',
      PROVIDER_WHAT,
      PROVIDER,
    );

    expect(error).toContain(
      `modules/demo/views/Home.tsx must not use it: import its types only (import type), or import what the browser needs from a module of ${NAME} without server code.`,
    );
  });

  it('a client entry that uses render of the server entry, although a browser glob names the file', async () => {
    await refused(
      {
        field: { browser: ['src/area/**'] },
        files: {
          'src/area/client.ts': "import { render } from './ssr.ts';\nconsole.log(render());\n",
          'src/area/ssr.ts': `export const render = () => ['${SSR}', Math.random()];\n`,
        },
      },
      'src/area/ssr.ts',
      'its server entry',
      SSR,
    );
  });

  it.each(['raw', 'url'])('the provider’s file imported with ?%s', async (query) => {
    await refused(
      withProvider({ 'src/views/Index.tsx': `import text from '../provider.ts?${query}';\nexport default () => text;\n` }),
      'src/provider.ts',
      PROVIDER_WHAT,
      PROVIDER,
    );
  });

  it('a large provider file named with new URL(), as an asset of its own', async () => {
    const error = await refused(
      withProvider({
        'src/provider.ts': `${provider()}// ${'x'.repeat(5000)}\n`,
        'src/views/Index.tsx': "export default () => new URL('../provider.ts', import.meta.url).href;\n",
      }),
      'src/provider.ts',
      PROVIDER_WHAT,
      PROVIDER,
    );

    expect(error.replace(/assets\/provider-[\w-]+\.ts/, 'assets/provider.ts')).toContain(
      `[marmeon] ${NAME}/src/provider.ts — ${PROVIDER_WHAT} is server code of the package ${NAME}, and the build writes it to the browser's assets as assets/provider.ts. Named in ${NAME}/src/views/Index.tsx. ${OWN_FIX}`,
    );
  });

  const prefix = { 'src/views/Index.tsx': "import { PREFIX } from '../provider.ts';\nexport default () => PREFIX;\n" };

  it.each([true, 'inline', 'hidden'] as const)('the provider’s file in a source map (sourcemap: %s)', async (sourcemap) => {
    const error = await refused(withProvider(prefix), 'src/provider.ts', PROVIDER_WHAT, PROVIDER, { build: { sourcemap } });

    expect(error).toMatch(/and the source map of assets\/[\w-]+\.js carries its whole text: /);
    expect(error).toContain(`${MAPS_OFF}fix it in the package: `);
  });

  it('the provider’s file in the source map of a worker', async () => {
    const error = await refused(
      withProvider({
        'src/views/Index.tsx': "export default () => new Worker(new URL('../worker.ts', import.meta.url), { type: 'module' });\n",
        'src/worker.ts': "import { PREFIX } from './provider.ts';\npostMessage(PREFIX);\n",
      }),
      'src/provider.ts',
      PROVIDER_WHAT,
      PROVIDER,
      { build: { sourcemap: true } },
    );

    expect(error).toContain('source map');
  });

  it.each<[string, InlineConfig]>([
    ['output.sourcemap', { build: { rolldownOptions: { output: { sourcemap: true } } } }],
    ['output.sourcemap inline', { build: { rolldownOptions: { output: { sourcemap: 'inline' } } } }],
    [
      'sourcemapPathTransform',
      { build: { sourcemap: true, rolldownOptions: { output: { sourcemapPathTransform: () => 'x' } } } },
    ],
  ])('the provider’s file in a source map turned on through %s', async (_, config) => {
    const error = await refused(withProvider(prefix), 'src/provider.ts', PROVIDER_WHAT, PROVIDER, config);

    expect(error).toContain(MAPS_OFF);
  });

  it('a used provider class is reported as bundled, with source maps on', async () => {
    const error = await refused(
      withProvider({ 'src/views/Index.tsx': usesProvider(NAME) }),
      'src/provider.ts',
      PROVIDER_WHAT,
      PROVIDER,
      { build: { sourcemap: true } },
    );

    expect(error).toContain('and the build bundles it into the browser: ');
    expect(error).not.toContain('Turn the source maps off');
  });

  it('a page that imports the provider’s file through a subpath of the package', async () => {
    const error = await refused(
      {
        ...withProvider({}),
        exports: { './provider': './src/provider.ts' },
        appFiles: { 'modules/demo/views/Home.tsx': usesProvider(`${NAME}/provider`) },
      },
      'src/provider.ts',
      PROVIDER_WHAT,
      PROVIDER,
    );

    expect(error).toContain('modules/demo/views/Home.tsx must not use it: import its types only (import type)');
  });

  it.each<[string, InlineConfig]>([
    ['resolve.conditions', { resolve: { conditions: ['@marmeon/source'] } }],
    ['resolve.alias', {}],
  ])('a provider that only the app’s %s leads to', async (option, config) => {
    const { root, pkg } = workspace({
      ...withProvider({ 'dist/index.js': 'export {};\n', 'src/views/Index.tsx': usesProvider(NAME) }),
      source: false,
      exports: {
        '.': option === 'resolve.alias' ? './dist/index.js' : { '@marmeon/source': './src/index.ts', default: './dist/index.js' },
        './area/client': './src/area/client.ts',
        './area/ssr': './src/area/ssr.ts',
        './views/*': './src/views/*.tsx',
      },
    });
    const alias = { resolve: { alias: [{ find: /^@acme\/board$/, replacement: join(pkg, 'src/index.ts') }] } };
    const error = (await run(root, {}, option === 'resolve.alias' ? alias : config)) ?? 'built';

    expect(carries(root, PROVIDER)).toEqual([]);
    expect(error).toContain(`[marmeon] ${NAME}/src/provider.ts — ${PROVIDER_WHAT} is server code`);
  });

  it('a provider in the entry of one condition set only', async () => {
    await refused(
      {
        ...withProvider({
          'src/browser.ts': 'export {};\n',
          'src/views/Index.tsx': usesProvider('../provider.ts'),
        }),
        exports: { '.': { browser: './src/browser.ts', default: './src/index.ts' } },
      },
      'src/provider.ts',
      PROVIDER_WHAT,
      PROVIDER,
    );
  });

  /** A provider whose constructor makes Marmeon's transform rewrite the file, beside a value the browser may use. */
  const injected = `export class Clock {}\nexport const PREFIX = 'client-prefix-marker';\nexport class BoardServiceProvider {\n  static config = ['${PROVIDER}'];\n  constructor(private readonly clock: Clock) {}\n}\n`;
  const inWorker = {
    'src/views/Index.tsx': "export default () => new Worker(new URL('../worker.ts', import.meta.url), { type: 'module' });\n",
    'src/worker.ts': "import { PREFIX } from './provider.ts';\npostMessage(PREFIX);\n",
  };
  const usesPrefix = {
    'src/views/Index.tsx': "import { PREFIX } from '../provider.ts';\nexport default () => PREFIX;\n",
  };
  /** Changes the provider's file on load, without a source map of its own. */
  const banner = (): Plugin => ({
    name: 'banner',
    load(id) {
      return id.endsWith('/src/provider.ts') ? `// banner\n${readFileSync(id, 'utf8')}` : undefined;
    },
  });

  it.each<[string, Files, InlineConfig]>([
    ['rewritten for injection', { ...usesPrefix, 'src/provider.ts': injected }, {}],
    ['rewritten for injection, in a worker', { ...inWorker, 'src/provider.ts': injected }, {}],
    ['changed by a load hook', usesPrefix, { plugins: [banner()] }],
    ['changed by a load hook, in a worker', inWorker, { worker: { plugins: () => [banner()] } }],
  ])('the provider’s file in a source map, %s', async (_, files, config) => {
    const error = await refused(withProvider(files), 'src/provider.ts', PROVIDER_WHAT, PROVIDER, {
      ...config,
      build: { sourcemap: true },
    });

    expect(error).toContain('source map');
  });

  const aliased: Record<string, string> = {
    'a class expression under a second name': `var _B = class _B {};\nglobalThis.console.log(_B, '${PROVIDER}');\nvar BoardServiceProvider = _B;\nexport { BoardServiceProvider };\n`,
    'a constant that names the class': `class Board {\n  static {\n    globalThis.console.log('${PROVIDER}');\n  }\n}\nexport const BoardServiceProvider = Board;\n`,
    'a member of a namespace import':
      "import * as classes from './classes.ts';\nexport const BoardServiceProvider = classes.Board;\n",
  };

  it.each(
    Object.entries(aliased).flatMap(([shape, code]) => [
      [shape, 'read from its sources', code],
      [shape, 'installed', code],
    ]) as [string, string, string][],
  )('a provider that is %s, %s', async (shape, origin, code) => {
    const installed = origin === 'installed';
    const base = installed ? 'dist' : 'src';
    const ext = installed ? 'js' : 'ts';
    const member = shape === 'a member of a namespace import';

    await refused(
      {
        installed,
        field: { providers: ['BoardServiceProvider'] },
        files: {
          [`${base}/index.${ext}`]: `export { BoardServiceProvider } from './provider.${ext}';\nexport const LIMIT = 'client-limit-marker';\n`,
          [`${base}/provider.${ext}`]: code.replace('./classes.ts', `./classes.${ext}`),
          [`${base}/classes.${ext}`]: `export class Board {\n  static {\n    globalThis.console.log('${PROVIDER}');\n  }\n}\n`,
          [`${base}/views/Index.${installed ? 'js' : 'tsx'}`]: `import { LIMIT } from '${NAME}';\nexport default () => LIMIT;\n`,
        },
      },
      `${base}/${member ? 'classes' : 'provider'}.${ext}`,
      PROVIDER_WHAT,
      PROVIDER,
    );
  });

  const registry = `const registry = {\n  BoardServiceProvider: class {\n    static config = ['${PROVIDER}'];\n  },\n};\nexport const { BoardServiceProvider } = registry;\n`;

  it.each([
    ['taken out of an object', registry],
    [
      'also the default of a pattern',
      `export class BoardServiceProvider {\n  static config = ['${PROVIDER}'];\n}\nexport const { provider = BoardServiceProvider } = {} as { provider?: unknown };\n`,
    ],
    [
      'also named in the type of a pattern',
      `export class BoardServiceProvider {\n  static config = ['${PROVIDER}'];\n}\nconst { list }: { list: BoardServiceProvider[] } = { list: [] };\nexport const count = list.length;\n`,
    ],
  ])('a provider that is %s and is used', async (_, code) => {
    await refused(
      withProvider({ 'src/provider.ts': code, 'src/views/Index.tsx': usesProvider(NAME).replace('.config', '') }),
      'src/provider.ts',
      PROVIDER_WHAT,
      PROVIDER,
    );
  });

  it.each([
    ['a type assertion', 'Board as typeof Board'],
    ['a satisfies and a non-null assertion', '(Board satisfies unknown as typeof Board)!'],
    ['parentheses', '(Board)'],
  ])('a second name behind %s, for a class that a side effect keeps', async (_, expression) => {
    await refused(
      withProvider({
        'src/provider.ts': `class Board {\n  static {\n    globalThis.console.log('${PROVIDER}');\n  }\n}\nexport const BoardServiceProvider = ${expression};\n`,
        'src/views/Index.tsx': `import { LIMIT } from '${NAME}';\nexport default () => LIMIT;\n`,
      }),
      'src/provider.ts',
      PROVIDER_WHAT,
      PROVIDER,
    );
  });

  it('an anonymous default class that the bundler renames', async () => {
    await refused(
      withProvider({
        'src/index.ts':
          "export { default as BoardServiceProvider } from './provider.ts';\nexport { LIMIT } from './limits.ts';\n",
        'src/provider.ts': `export default class {\n  static {\n    globalThis.console.log('${PROVIDER}');\n  }\n}\n`,
        'src/other/provider.ts': "export default ['client-other-marker', Math.random()];\n",
        'src/views/Index.tsx': `import { LIMIT } from '${NAME}';\nimport other from '../other/provider.ts';\nexport default () => [other, LIMIT];\n`,
      }),
      'src/provider.ts',
      PROVIDER_WHAT,
      PROVIDER,
    );
  });

  it('a provider that the entry passes on from another package', async () => {
    const { root } = workspace(
      withProvider({
        'src/index.ts': "export { BoardServiceProvider } from 'other';\n",
        'src/views/Index.tsx': usesProvider(NAME),
        'node_modules/other/package.json': '{ "name": "other", "type": "module", "exports": "./index.js" }',
        'node_modules/other/index.js': `export class BoardServiceProvider {\n  static config = ['${PROVIDER}'];\n}\n`,
      }),
    );
    const error = (await run(root)) ?? 'built';

    expect(carries(root, PROVIDER)).toEqual([]);
    expect(error).toContain(`node_modules/other/index.js — ${PROVIDER_WHAT} is server code of the package ${NAME}`);
    expect(error).toContain(`→ ${NAME}/src/index.ts → `);
    expect(error).toContain(OWN_FIX);
  });

  it('a provider behind more than sixteen export *', async () => {
    const chain = Object.fromEntries(
      Array.from({ length: 20 }, (_, at) => [
        `src/c${at}.ts`,
        `export * from './${at === 19 ? 'provider' : `c${at + 1}`}.ts';\n`,
      ]),
    );

    await refused(
      withProvider({ ...chain, 'src/index.ts': "export * from './c0.ts';\n", 'src/views/Index.tsx': usesProvider(NAME) }),
      'src/provider.ts',
      PROVIDER_WHAT,
      PROVIDER,
    );
  });

  it('an anonymous default class that only a side effect keeps', async () => {
    await refused(
      withProvider({
        'src/index.ts':
          "export { default as BoardServiceProvider } from './provider.ts';\nexport { LIMIT } from './limits.ts';\n",
        'src/provider.ts': `export default class {\n  static {\n    globalThis.console.log('${PROVIDER}');\n  }\n}\n`,
        'src/views/Index.tsx': `import { LIMIT } from '${NAME}';\nexport default () => LIMIT;\n`,
      }),
      'src/provider.ts',
      PROVIDER_WHAT,
      PROVIDER,
    );
  });

  it('a provider that the bundler renames because another class has its name', async () => {
    const error = await refused(
      withProvider({
        'src/card.ts': "export class BoardServiceProvider {\n  static kind = 'client-card-marker';\n}\n",
        'src/provider.ts': `export class BoardServiceProvider {\n  static {\n    globalThis.console.log('${PROVIDER}');\n  }\n}\n`,
        'src/views/Index.tsx': `import { LIMIT } from '${NAME}';\nimport { BoardServiceProvider as Card } from '../card.ts';\nexport default () => [Card.kind, LIMIT];\n`,
      }),
      'src/provider.ts',
      PROVIDER_WHAT,
      PROVIDER,
    );

    expect(error).toContain(OWN_FIX);
  });

  it('a mail view with # in its name', async () => {
    await refused(
      {
        installed: true,
        files: {
          'dist/mail/Wel#come.js': `export default function Welcome() {\n  return ['${MAIL}', Math.random()];\n}\n`,
          'dist/views/Index.js': "import Welcome from '../mail/Wel#come.js';\nexport default () => Welcome();\n",
        },
      },
      'dist/mail/Wel#come.js',
      MAIL_WHAT,
      MAIL,
    );
  });

  const ADVICE = `import what it needs from a module of ${NAME} without server code, or report it to the authors of ${NAME}.`;

  it('a mail view that a page of the app reaches through a subpath of an installed package', async () => {
    const error = await refused(
      {
        installed: true,
        exports: { './greet': './dist/greet.js' },
        files: {
          'dist/area/client.js': 'export {};\n',
          'dist/greet.js': "import Welcome from './mail/Welcome.js';\nexport const greet = () => Welcome();\n",
        },
        appFiles: { 'modules/demo/views/Home.tsx': `import { greet } from '${NAME}/greet';\nexport default () => greet();\n` },
      },
      'dist/mail/Welcome.js',
      MAIL_WHAT,
      MAIL,
    );

    expect(error).toContain(`modules/demo/views/Home.tsx leads to it: ${ADVICE}`);
    expect(error).not.toContain('Your app cannot fix it');
  });

  it('a mail view that a page of the app names with new URL()', async () => {
    const error = await refused(
      {
        installed: true,
        appFiles: {
          'modules/demo/views/Home.tsx':
            "export default () => new URL('../../../node_modules/@acme/board/dist/mail/Welcome.js', import.meta.url).href;\n",
        },
      },
      'dist/mail/Welcome.js',
      MAIL_WHAT,
      MAIL,
    );

    expect(error).toContain(`modules/demo/views/Home.tsx names it: ${ADVICE}`);
    expect(error).not.toContain('Your app cannot fix it');
  });

  it('a page of the app that uses a view of a package, which imports the mail view', async () => {
    const error = await refused(
      {
        installed: true,
        files: {
          'dist/area/client.js': 'export {};\n',
          'dist/views/Index.js': "import Welcome from '../mail/Welcome.js';\nexport default () => Welcome();\n",
        },
        appFiles: {
          'modules/demo/views/Home.tsx': `import Index from '${NAME}/views/Index';\nexport default () => Index();\n`,
        },
      },
      'dist/mail/Welcome.js',
      MAIL_WHAT,
      MAIL,
    );

    expect(error).toContain(`Your app cannot fix it: report it to the authors of ${NAME}, whose browser code loads it.`);
    expect(error).not.toContain('Home.tsx must not');
    expect(error).not.toContain('Home.tsx leads');
  });

  it.skipIf(!ignoresCase())('a mail view imported in another letter case', async () => {
    await refused(
      { files: { 'src/views/Index.tsx': importsMail.replace('../mail/Welcome', '../Mail/welcome') } },
      'src/mail/Welcome.tsx',
      MAIL_WHAT,
      MAIL,
    );
  });

  // A page of the app reaches the package through the link, so with `preserveSymlinks` every module id keeps the link's path.
  it('a mail view imported with resolve.preserveSymlinks', async () => {
    await refused(
      {
        files: { 'src/index.ts': "import Welcome from './mail/Welcome.tsx';\nexport const greet = () => Welcome();\n" },
        appFiles: { 'modules/demo/views/Home.tsx': `import { greet } from '${NAME}';\nexport default () => greet();\n` },
      },
      'src/mail/Welcome.tsx',
      MAIL_WHAT,
      MAIL,
      { resolve: { preserveSymlinks: true } },
    );
  });
});

/** Runs the build and keeps what Vite's logger is told to warn about. */
async function warned(fixture: Fixture, config: InlineConfig = {}): Promise<string[]> {
  const warnings: string[] = [];
  const logger = createLogger('silent');
  const { root } = workspace(fixture);
  const keep = (message: string) => void warnings.push(message);
  const customLogger = { ...logger, warn: keep, warnOnce: keep };

  expect(await run(root, {}, { logLevel: 'warn', customLogger, ...config })).toBeUndefined();

  return warnings;
}

describe('what a package’s browser code may still use', () => {
  it('import type and import { type … } of a mail view and a provider', async () => {
    await built(
      withProvider({
        'src/views/Index.tsx': `import type Welcome from '../mail/Welcome.tsx';\nimport { type BoardServiceProvider } from '${NAME}';\nexport default (welcome: typeof Welcome, provider: BoardServiceProvider) => [welcome, provider, '${CLIENT}'];\n`,
      }),
    );
  });

  it.each([
    ['a self-reference to an entry that also exports the provider', 'LIMIT', NAME, 'client-limit-marker'],
    ['a constant from the provider’s file', 'PREFIX', '../provider.ts', 'client-prefix-marker'],
  ])('%s', async (_, name, from, marker) => {
    await built(
      withProvider({ 'src/views/Index.tsx': `import { ${name} } from '${from}';\nexport default () => ${name};\n` }),
      marker,
    );
  });

  it('a third-party package with config/, Controllers/, mail/ and a browser class *ServiceProvider in its client code', async () => {
    await built({
      installed: true,
      field: { providers: ['BoardServiceProvider'], mailViews: undefined },
      files: {
        'dist/index.js': "export { BoardServiceProvider } from './provider.js';\nexport const LIMIT = 'client-limit-marker';\n",
        'dist/provider.js': `export class BoardServiceProvider {\n  static config = ['${PROVIDER}'];\n}\n`,
        'dist/config/theme.js': "export const theme = 'client-theme-marker';\n",
        'dist/Controllers/Tabs.js': "export const tabs = 'client-tabs-marker';\n",
        'dist/mail/Icon.js': "export const icon = 'client-icon-marker';\n",
        'dist/ThemeServiceProvider.js': "export class ThemeServiceProvider {\n  static kind = 'client-class-marker';\n}\n",
        'dist/views/Index.js': `import { theme } from '../config/theme.js';\nimport { tabs } from '../Controllers/Tabs.js';\nimport { icon } from '../mail/Icon.js';\nimport { ThemeServiceProvider } from '../ThemeServiceProvider.js';\nimport { LIMIT } from '${NAME}';\nexport default () => [theme, tabs, icon, ThemeServiceProvider.kind, LIMIT, '${CLIENT}'];\n`,
      },
    });
  });

  it('a file of a mail-view folder that a browser glob names', async () => {
    await built(
      {
        field: { browser: ['src/mail/shared.ts'] },
        files: {
          'src/mail/shared.ts': "export const shared = 'client-shared-marker';\n",
          'src/views/Index.tsx': "import { shared } from '../mail/shared.ts';\nexport default () => shared;\n",
        },
      },
      'client-shared-marker',
    );
  });

  it('a logo of a mail-view folder on a page', async () => {
    await built(
      {
        files: {
          'src/mail/logo.svg': `<svg xmlns="http://www.w3.org/2000/svg"><desc>client-logo-marker ${'x'.repeat(5000)}</desc></svg>\n`,
          'src/views/Index.tsx': "import logo from '../mail/logo.svg';\nexport default () => logo;\n",
        },
      },
      'client-logo-marker',
    );
  });

  it('one file as client and server entry', async () => {
    await built(
      {
        field: { entry: { client: './area/client', ssr: './area/client' } },
        files: {
          'src/area/client.ts':
            "import pages from 'virtual:marmeon/pages/board';\nexport const render = () => 'client-render-marker';\nconsole.log(render(), pages);\n",
        },
      },
      'client-render-marker',
    );
  });

  it('one view as server entry and view, whose render the client uses', async () => {
    await built({
      field: { entry: { client: './area/client', ssr: './views/Index' } },
      exports: { './views/Index': './src/views/Index.tsx' },
      files: {
        'src/views/Index.tsx': `export const render = () => '${CLIENT}';\nexport default () => render();\n`,
      },
    });
  });

  it('a server entry that passes on the render of a view', async () => {
    await built({
      files: {
        'src/area/ssr.ts': "export { render } from '../views/Index.tsx';\n",
        'src/views/Index.tsx': `export const render = () => '${CLIENT}';\nexport default () => render();\n`,
      },
    });
  });

  it('a provider and a server entry beside a value of their own named like a renamed one', async () => {
    await built(
      withProvider({
        'src/provider.ts': `${provider()}export const BoardServiceProvider$1 = 'client-own-marker';\n`,
        'src/area/ssr.ts': `export const render = () => '${SSR}';\nexport const render$1 = 'client-render-marker';\n`,
        'src/views/Index.tsx': `import { BoardServiceProvider$1 } from '../provider.ts';\nimport { render$1 } from '../area/ssr.ts';\nexport default () => [BoardServiceProvider$1, render$1, '${CLIENT}'];\n`,
      }),
    );
  });

  it.each([true, 'inline'] as const)('with source maps, what no server file is in (sourcemap: %s)', async (sourcemap) => {
    const { root } = workspace(
      withProvider({
        'src/views/Index.tsx': `import type Welcome from '../mail/Welcome.tsx';\nimport { LIMIT } from '${NAME}';\nexport default (w: typeof Welcome) => [w, LIMIT];\n`,
      }),
    );

    expect(await run(root, {}, { build: { sourcemap } })).toBeUndefined();
    expect(carries(root, 'client-limit-marker')).not.toEqual([]);
    for (const marker of [MAIL, PROVIDER]) expect(carries(root, marker)).toEqual([]);
  });

  it('a render that the server entry passes on from another file of the package', async () => {
    await built(
      {
        files: {
          'src/area/ssr.ts': "export { render } from './render.ts';\n",
          'src/area/render.ts': `export const render = () => ['client-render-marker', Math.random()];\n`,
          'src/area/client.ts': "import { render } from './render.ts';\nconsole.log(render());\n",
          'src/views/Index.tsx': view(),
        },
      },
      'client-render-marker',
    );
  });

  it('a render that the server entry passes on from another package', async () => {
    await built(
      {
        files: {
          'src/area/ssr.ts': "export { renderToString as render } from 'other';\n",
          'src/views/Index.tsx': `import { renderToString } from 'other';\nexport default () => [renderToString(), '${CLIENT}'];\n`,
          'node_modules/other/package.json': '{ "name": "other", "type": "module", "exports": "./index.js" }',
          'node_modules/other/index.js': "export const renderToString = () => ['client-render-marker', Math.random()];\n",
        },
      },
      'client-render-marker',
    );
  });

  it('one file as client and server entry that passes on a render of another file', async () => {
    await built(
      {
        field: { entry: { client: './area/client', ssr: './area/client' } },
        files: {
          'src/area/client.ts':
            "import pages from 'virtual:marmeon/pages/board';\nimport { render } from './render.ts';\nexport { render };\nconsole.log(render(), pages);\n",
          'src/area/render.ts': "export const render = () => 'client-render-marker';\n",
        },
      },
      'client-render-marker',
    );
  });

  it('a provider’s file that imports a CommonJS module named like a default export', async () => {
    await built(
      withProvider({
        'src/index.ts': "export { default as BoardServiceProvider } from './provider.ts';\n",
        'src/theme-default.cjs': "module.exports = { name: 'client-theme-marker' };\n",
        'src/provider.ts':
          "import theme from './theme-default.cjs';\nexport const PREFIX = theme.name;\nexport default class {}\n",
        'src/views/Index.tsx': "import { PREFIX } from '../provider.ts';\nexport default () => PREFIX;\n",
      }),
      'client-theme-marker',
    );
  });

  it('a provider’s file with a value of its own ending in _default, renamed by the bundler', async () => {
    await built(
      withProvider({
        'src/index.ts': "export { default as BoardServiceProvider } from './provider.ts';\n",
        'src/card.ts': "export const theme_default = ['client-card-marker', Math.random()];\n",
        'src/provider.ts': "export const theme_default = ['client-own-marker', Math.random()];\nexport default class {}\n",
        'src/views/Index.tsx': `import { theme_default as own } from '../provider.ts';\nimport { theme_default as card } from '../card.ts';\nexport default () => [card, own, '${CLIENT}'];\n`,
      }),
    );
  });

  it('source maps that name an app file with the provider’s base name, and no value of the provider’s file', async () => {
    const { root } = workspace({
      ...withProvider({ 'src/views/Index.tsx': `import { LIMIT } from '${NAME}';\nexport default () => LIMIT;\n` }),
      appFiles: {
        'modules/demo/views/Home.tsx': "import { name } from '../provider.ts';\nexport default () => name;\n",
        'modules/demo/provider.ts': "export const name = ['client-app-marker', Math.random()];\n",
      },
    });

    expect(await run(root, {}, { build: { sourcemap: true } })).toBeUndefined();
    expect(carries(root, 'client-app-marker')).not.toEqual([]);
    expect(carries(root, PROVIDER)).toEqual([]);
  });

  it('a second name for a provider class that the bundler drops', async () => {
    await built(
      withProvider({
        'src/provider.ts': `class Board {\n  static config = ['${PROVIDER}'];\n}\nexport const BoardServiceProvider = Board;\n`,
        'src/views/Index.tsx': `import { LIMIT } from '${NAME}';\nexport default () => LIMIT;\n`,
      }),
      'client-limit-marker',
    );
  });

  it('a provider taken out of an object warns that only its name is checked', async () => {
    const warnings = await warned(
      withProvider({
        'src/provider.ts':
          'const registry = { BoardServiceProvider: class {} };\nexport const { BoardServiceProvider } = registry;\n',
      }),
    );

    expect(warnings).toEqual([
      expect.stringContaining('BoardServiceProvider, which it takes out of an object or an array, so the build checks'),
    ]);
  });

  it.each([
    ['the default', 'export const { provider = BoardServiceProvider } = {} as { provider?: unknown };\n'],
    ['the type', 'const { list }: { list: BoardServiceProvider[] } = { list: [] };\nexport const count = list.length;\n'],
  ])('a provider class that is %s of a pattern gives no warning', async (_, pattern) => {
    expect(await warned(withProvider({ 'src/provider.ts': `export class BoardServiceProvider {}\n${pattern}` }))).toEqual([]);
  });

  it('a module of another query that a source map names like the provider’s file', async () => {
    const meta: Plugin = {
      name: 'meta',
      load: (id) =>
        id.endsWith('/src/provider.ts?meta') ? "export default ['client-meta-marker', Math.random()];\n" : undefined,
    };
    const { root } = workspace(
      withProvider({ 'src/views/Index.tsx': "import meta from '../provider.ts?meta';\nexport default () => meta;\n" }),
    );

    expect(await run(root, {}, { build: { sourcemap: true }, plugins: [meta] })).toBeUndefined();
    expect(carries(root, 'client-meta-marker')).not.toEqual([]);
    expect(carries(root, PROVIDER)).toEqual([]);
  });

  it('source maps without the sources’ text', async () => {
    const { root } = workspace(
      withProvider({ 'src/views/Index.tsx': "import { PREFIX } from '../provider.ts';\nexport default () => PREFIX;\n" }),
    );

    expect(
      await run(root, {}, { build: { sourcemap: true, rolldownOptions: { output: { sourcemapExcludeSources: true } } } }),
    ).toBeUndefined();
    expect(carries(root, 'client-prefix-marker')).not.toEqual([]);
    expect(carries(root, PROVIDER)).toEqual([]);
  });

  const missing: Fixture = { field: { providers: ['MissingProvider'] }, files: { 'src/index.ts': 'export {};\n' } };

  it('a provider that cannot be found, with an onwarn that throws', async () => {
    const onwarn = () => {
      throw new Error('no warnings');
    };

    expect(await warned(missing, { build: { rolldownOptions: { onwarn } } })).toEqual([
      expect.stringContaining('MissingProvider'),
    ]);
  });

  it('a provider found behind an export * of a Node module, without a warning', async () => {
    // As in `marmeon build`: Vite warns about a Node module in browser code only in production.
    vi.stubEnv('NODE_ENV', 'production');
    const warnings = await warned(
      withProvider({ 'src/index.ts': "export * from 'node:util';\nexport * from './provider.ts';\n" }),
    );

    expect(warnings).toEqual([]);
  });

  it('a cycle of export * that does not hold the listed provider', async () => {
    let lookups = 0;

    // The resolver asks this pattern about every specifier: the bound ends a lookup that would go round for ever.
    class Bounded extends RegExp {
      override test(specifier: string): boolean {
        if (specifier.startsWith('./cycle') && ++lookups > 50) throw new Error('the cycle was followed again');

        return super.test(specifier);
      }
    }
    const warnings = await warned(
      {
        field: { providers: ['MissingProvider'] },
        files: {
          'src/index.ts': "export * from './cycle-a.ts';\n",
          'src/cycle-a.ts': "export * from './cycle-b.ts';\n",
          'src/cycle-b.ts': "export * from './cycle-a.ts';\n",
        },
      },
      { resolve: { alias: [{ find: new Bounded('^never-imported$'), replacement: 'never' }] } },
    );

    expect(warnings).toEqual([expect.stringContaining('MissingProvider')]);
    expect(lookups).toBeGreaterThan(0);
    expect(lookups).toBeLessThan(10);
  });

  it('a provider that cannot be found warns once and does not refuse', async () => {
    const warnings: string[] = [];
    const logger = createLogger('silent');
    const { root } = workspace({
      field: { providers: ['MissingProvider'] },
      files: {
        'src/index.ts': 'export {};\n',
        'src/views/Index.tsx': "export default () => new Worker(new URL('../worker.ts', import.meta.url), { type: 'module' });\n",
        'src/worker.ts': 'postMessage(1);\n',
      },
    });

    expect(
      await run(root, {}, { logLevel: 'warn', customLogger: { ...logger, warn: (message) => warnings.push(message) } }),
    ).toBeUndefined();
    expect(warnings.filter((message) => message.includes('MissingProvider'))).toEqual([
      expect.stringContaining(`the package ${NAME} lists the provider MissingProvider, but its code cannot be found`),
    ]);
  });

  it('the SSR build, which loads the mail view', async () => {
    const { root } = workspace({
      files: {
        'src/area/ssr.ts': "import Welcome from '../mail/Welcome.tsx';\nexport const render = () => Welcome();\n",
      },
    });

    expect(await run(root, {}, { build: { ssr: true } })).toBeUndefined();
    expect(carries(root, MAIL, 'dist/server')).not.toEqual([]);
  });

  it('a package the app does not list, and a copy nested below a listed one', async () => {
    const other = JSON.stringify({ name: 'other', type: 'module', exports: './mail/Other.js', marmeon: { mailViews: ['mail'] } });
    const root = await built({
      files: {
        'src/mail/node_modules/nested/package.json': '{ "name": "nested", "type": "module", "exports": "./index.js" }',
        'src/mail/node_modules/nested/index.js': "export const nested = 'client-nested-marker';\n",
        'src/views/Index.tsx': `import { nested } from '../mail/node_modules/nested/index.js';\nimport { unlisted } from 'other';\nexport default () => [nested, unlisted, '${CLIENT}'];\n`,
        'node_modules/other/package.json': other,
        'node_modules/other/mail/Other.js': "export const unlisted = 'client-unlisted-marker';\n",
      },
    });

    expect(carries(root, 'client-nested-marker')).not.toEqual([]);
    expect(carries(root, 'client-unlisted-marker')).not.toEqual([]);
  });

  it('marmeon dev serves the self-reference', async () => {
    const { root, pkg } = workspace(
      withProvider({ 'src/views/Index.tsx': `import { LIMIT } from '${NAME}';\nexport default () => LIMIT;\n` }),
    );
    const vite = await createServer({
      root,
      configFile: false,
      logLevel: 'silent',
      appType: 'custom',
      server: { middlewareMode: true, ws: false, watch: null },
      optimizeDeps: { noDiscovery: true },
      plugins: marmeon({ entries: { client: 'bootstrap/client.ts', ssr: 'bootstrap/ssr.ts' } }),
    });
    const http = createHttpServer((req, res) =>
      vite.middlewares(req, res, () => {
        res.statusCode = 404;
        res.end('app');
      }),
    );

    try {
      await new Promise<void>((done) => http.listen(0, '127.0.0.1', done));
      const { port } = http.address() as AddressInfo;

      for (const [file, body] of [
        ['src/views/Index.tsx', 'LIMIT'],
        ['src/index.ts', 'provider.ts'],
        ['src/provider.ts', PROVIDER],
      ] as const) {
        const answer = await fetch(`http://127.0.0.1:${port}/@fs${join(pkg, file)}`);

        expect(answer.status).toBe(200);
        expect(await answer.text()).toContain(body);
      }
    } finally {
      http.closeAllConnections();
      http.close();
      await vite.close();
    }
  });
});
