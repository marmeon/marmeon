import { mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import {
  createServer,
  mergeConfig,
  searchForWorkspaceRoot,
  type ConfigEnv,
  type Plugin,
  type Rolldown,
  type UserConfig,
} from 'vite';
import { describe, expect, it, vi } from 'vitest';
import {
  clientInputs,
  codeString,
  PACKAGE_ENTRY_MARK,
  packagePages,
  packageScan,
  serverInputs,
  uiPackages,
} from './package-pages.ts';
import { marmeon, PLUGIN_NAME } from './plugin.ts';
import { routesModule } from './routes-module.ts';
import { tempDir } from '../../../scripts/test/temp-dir.js';

function tree(files: Record<string, unknown>): string {
  const root = realpathSync(tempDir('marmeon-vite-ui-'));

  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), typeof content === 'string' ? content : JSON.stringify(content));
  }

  return root;
}

/** A package that declares a namespace, with one page and a client entry. */
const statusBoard = {
  'node_modules/status-board/package.json': {
    name: 'status-board',
    type: 'module',
    exports: { './client': './dist/client.js', './ssr': './dist/ssr.js', './views/*': './dist/views/*.js' },
    marmeon: { namespace: 'status', entry: { client: './client', ssr: './ssr' }, views: './views' },
  },
  'node_modules/status-board/dist/client.js': 'export {};\n',
  'node_modules/status-board/dist/ssr.js': 'export {};\n',
  'node_modules/status-board/dist/views/Index.js': 'export default 1;\n',
  'node_modules/status-board/dist/views/entries/Edit.js': 'export default 2;\n',
};
/** Another package of the app: it carries no namespace, so its code is not the app's own. */
const plainPackage = {
  'node_modules/plain-lib/package.json': { name: 'plain-lib', type: 'module', exports: './index.js', marmeon: { providers: [] } },
  'node_modules/plain-lib/index.js': 'export {};\n',
};
const appWith = (
  files: Record<string, unknown> = statusBoard,
  dependencies: Record<string, string> = { 'status-board': '*', 'plain-lib': '*' },
) => tree({ 'package.json': { name: 'app', private: true, type: 'module', dependencies }, ...plainPackage, ...files });

function main(plugins: Plugin[]): Plugin & { api: { surfaces: readonly unknown[] } } {
  return plugins.find((plugin) => plugin.name === PLUGIN_NAME) as Plugin & { api: { surfaces: readonly unknown[] } };
}

function configFor(
  root: string,
  env: Partial<ConfigEnv>,
  test = false,
  user: UserConfig = {},
): { config: UserConfig; plugins: Plugin[] } {
  const plugins = marmeon(test ? { test: true } : {});
  const hook = main(plugins).config as (config: UserConfig, env: ConfigEnv) => UserConfig;

  return { config: hook({ root, ...user }, { command: 'serve', mode: 'development', ...env } as ConfigEnv), plugins };
}

const context = {
  error(message: string): never {
    throw new Error(message);
  },
};
const call = (plugin: Plugin, hook: 'resolveId' | 'load', ...args: unknown[]) =>
  (plugin[hook] as (this: unknown, ...args: unknown[]) => unknown).call(context, ...args);

describe('the packages that declare a namespace', () => {
  it('reads the namespace packages with their real directory, and no other package', () => {
    const root = appWith();
    const found = uiPackages(root, ['import']);

    expect(found.map((surface) => surface.namespace)).toEqual(['status']);
    expect(found[0]!.dir).toBe(join(root, 'node_modules/status-board'));
  });

  it('reads the package.json of an app that starts with a byte order mark', () => {
    const manifest = `${String.fromCharCode(0xfeff)}${JSON.stringify({ name: 'app', dependencies: { 'status-board': '*' } })}`;
    const found = uiPackages(appWith({ ...statusBoard, 'package.json': manifest }), ['import']);

    expect(found.map((surface) => surface.namespace)).toEqual(['status']);
  });

  it('finds nothing in an app whose package.json is missing or unreadable, leaving the report to the checks that name the file', () => {
    expect(uiPackages(tree({ 'package.json': '{ "marmeon": nonsense' }), ['import'])).toEqual([]);
    expect(uiPackages(tree({}), ['import'])).toEqual([]);
  });

  it("puts exactly those packages through the app's plugin chain: not pre-bundled, not external, their entries scanned, their folders served", () => {
    const root = appWith();
    const { config } = configFor(root, {});

    expect(config.ssr?.noExternal).toEqual(['status-board']);
    expect(config.optimizeDeps?.exclude).toEqual(['status-board']);
    expect(config.optimizeDeps?.rolldownOptions?.plugins).toEqual([expect.objectContaining({ name: 'marmeon:package-scan' })]);
    expect(config.optimizeDeps?.entries).toEqual(configFor(appWith({}, { 'plain-lib': '*' }), {}).config.optimizeDeps?.entries);
    // `allow` replaces Vite's default, so the workspace comes back with the package folder; the deny list stays.
    expect(config.server?.fs?.allow).toEqual([searchForWorkspaceRoot(root), join(root, 'node_modules/status-board')]);
    expect(config.server?.fs?.deny).toContain('.env');

    const built = configFor(root, { command: 'build', mode: 'production' }).config;

    expect(built.ssr?.noExternal).toEqual(['status-board']);
    expect(built.optimizeDeps).toBeUndefined();
    expect(built.server).toBeUndefined();
  });

  it("adds the package folders to an app's own `server.fs.allow` without handing it the workspace", () => {
    const root = appWith();
    const { config } = configFor(root, {}, false, { server: { fs: { allow: ['src'] } } });
    const merged = mergeConfig({ server: { fs: { allow: ['src'] } } }, config);

    expect(merged.server?.fs?.allow).toEqual(['src', join(root, 'node_modules/status-board')]);
    expect(merged.server?.fs?.allow).not.toContain(searchForWorkspaceRoot(root));
  });

  it('adds the scan plugin for a package that declares a namespace without an entry', () => {
    const files = {
      'node_modules/status-board/package.json': {
        name: 'status-board',
        type: 'module',
        exports: './index.js',
        marmeon: { namespace: 'status' },
      },
      'node_modules/status-board/index.js': 'export {};\n',
    };
    const optimize = configFor(appWith(files, { 'status-board': '*' }), {}).config.optimizeDeps;

    expect(optimize?.rolldownOptions?.plugins).toEqual([expect.objectContaining({ name: 'marmeon:package-scan' })]);
    expect(optimize?.exclude).toEqual(['status-board']);
  });

  it('adds no package exclusions or server folders without a namespace, and leaves vitest alone', () => {
    const plain = appWith({}, { 'plain-lib': '*' });
    const { config } = configFor(plain, {});

    expect(config.ssr).not.toHaveProperty('noExternal');
    expect(config.optimizeDeps).not.toHaveProperty('exclude');
    expect(config.server?.fs).not.toHaveProperty('allow');

    const test = configFor(appWith(), { mode: 'test' }, true).config;

    expect(test.ssr).not.toHaveProperty('noExternal');
    expect(test).not.toHaveProperty('optimizeDeps');
  });

  it('resolves a package whose exports name only the development and production conditions as Vite does', () => {
    const both = (path: string) => ({ development: `./dev/${path}`, production: `./prod/${path}` });
    const files: Record<string, unknown> = {
      'node_modules/status-board/package.json': {
        name: 'status-board',
        type: 'module',
        exports: { './client': both('client.js'), './ssr': both('ssr.js'), './views/*': both('views/*.js') },
        marmeon: { namespace: 'status', entry: { client: './client', ssr: './ssr' }, views: './views' },
      },
    };

    for (const mode of ['dev', 'prod'])
      for (const file of ['client.js', 'ssr.js', 'views/Index.js'])
        files[`node_modules/status-board/${mode}/${file}`] = 'export default 1;\n';
    const root = appWith(files, { 'status-board': '*' });
    const entryOf = (env: Partial<ConfigEnv>) =>
      main(configFor(root, env).plugins).api.surfaces[0] as { entry: { client: string }; views: Record<string, string> };

    vi.stubEnv('NODE_ENV', 'development');
    const served = entryOf({});

    vi.stubEnv('NODE_ENV', 'production');
    const built = entryOf({ command: 'build', mode: 'production' });

    vi.unstubAllEnvs();
    expect(served.entry.client).toBe(join(root, 'node_modules/status-board/dev/client.js'));
    expect(Object.values(served.views)).toEqual([join(root, 'node_modules/status-board/dev/views/Index.js')]);
    expect(built.entry.client).toBe(join(root, 'node_modules/status-board/prod/client.js'));
    expect(Object.values(built.views)).toEqual([join(root, 'node_modules/status-board/prod/views/Index.js')]);
  });

  it('hands the surfaces to the server through the plugin api', () => {
    const { plugins } = configFor(appWith(), {});

    expect(main(plugins).api.surfaces).toMatchObject([{ package: 'status-board', namespace: 'status' }]);
  });

  it('adds no app client to a document that carries the package entry mark', () => {
    const handler = (main(marmeon()).transformIndexHtml as { handler: (html: string) => unknown }).handler;

    expect(handler('<html><body></body></html>')).toEqual([expect.objectContaining({ tag: 'script' })]);
    expect(handler(`<html><body>${PACKAGE_ENTRY_MARK}</body></html>`)).toBeUndefined();
  });
});

describe('virtual:marmeon/pages/<namespace>', () => {
  const pluginFor = (root: string) => {
    const found = uiPackages(root, ['import']);

    return packagePages(() => found);
  };
  const pagesOf = (root: string, namespace = 'status') => {
    const plugin = pluginFor(root);
    const id = call(plugin, 'resolveId', `virtual:marmeon/pages/${namespace}`) as string;

    return call(plugin, 'load', id) as string;
  };

  it('lists every view of the package under `<namespace>::<view>`, with its real path, loaded lazily', () => {
    const root = appWith();
    const dir = join(root, 'node_modules/status-board/dist/views');

    expect(pagesOf(root)).toBe(
      `export default {\n  "status::Index": () => import(${JSON.stringify(join(dir, 'Index.js'))}),\n  "status::entries/Edit": () => import(${JSON.stringify(join(dir, 'entries/Edit.js'))}),\n};\n`,
    );
  });

  it('writes a path with a quote or a backslash as a string literal', () => {
    const nested = tree({ 'package.json': { name: 'app', dependencies: { 'status-board': '*' } } });
    const home = join(nested, 'a"b\\c');

    for (const [path, content] of Object.entries(statusBoard)) {
      const file = join(home, path.replace('node_modules/', ''));

      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
    }

    mkdirSync(join(nested, 'node_modules'));
    symlinkSync(join(home, 'status-board'), join(nested, 'node_modules/status-board'), 'dir');
    const code = pagesOf(nested);
    const literal = /import\(("(?:[^"\\]|\\.)*")\)/.exec(code)![1]!;

    expect(JSON.parse(literal)).toBe(join(home, 'status-board/dist/views/Index.js'));
  });

  it('is an error for a namespace no package declares, one that is no namespace, and a package without pages', () => {
    const root = appWith(
      { ...statusBoard, 'node_modules/ui-kit/package.json': { name: 'ui-kit', marmeon: { namespace: 'ui-kit' } } },
      { 'status-board': '*', 'ui-kit': '*' },
    );
    const plugin = pluginFor(root);

    for (const namespace of ['nope', 'ui-kit', 'x"y', 'App', '']) {
      expect(() => call(plugin, 'resolveId', `virtual:marmeon/pages/${namespace}`)).toThrow(
        /no package the app lists declares that namespace/,
      );
    }

    expect(() => call(plugin, 'load', '\0virtual:marmeon/pages/nope')).toThrow(
      /no package the app lists declares that namespace/,
    );
    expect(call(plugin, 'resolveId', 'virtual:marmeon/pages')).toBeUndefined();
    expect(call(plugin, 'load', '\0virtual:marmeon/pages')).toBeUndefined();
  });

  it('checks every file again when it loads: a link swapped in after the discovery leads nowhere', () => {
    const root = appWith();
    const outside = tree({ 'Secret.js': 'export default "secret";\n' });
    const plugin = pluginFor(root);
    const id = call(plugin, 'resolveId', 'virtual:marmeon/pages/status') as string;
    const view = join(root, 'node_modules/status-board/dist/views/Index.js');

    rmSync(view);
    symlinkSync(join(outside, 'Secret.js'), view);
    expect(() => call(plugin, 'load', id)).toThrow(/lies outside the package/);
  });
});

describe('route names in the code of a package', () => {
  const code = "import { useRoute } from '@marmeon/react';\nexport const link = () => useRoute()('home');\n";
  const tracked = (root: string, directories: readonly string[]) => {
    const plugin = routesModule({ packageDirectories: () => directories });

    (plugin.configResolved as (config: unknown) => void)({ root, command: 'serve' });
    const ctx = {
      error(message: string): never {
        throw new Error(message);
      },
      environment: { config: { consumer: 'client' } },
    };

    return (id: string) =>
      (plugin.transform as (this: unknown, code: string, id: string) => { code: string } | undefined).call(ctx, code, id);
  };
  const root = appWith({
    ...statusBoard,
    'node_modules/status-board/dist/views/Page.js': code,
    'node_modules/status-board/node_modules/inner/index.js': code,
    'node_modules/other-lib/dist/Page.js': code,
    '.marmeon/routes.json': { version: 1, routes: { home: { method: 'get', path: '/' } }, hidden: {} },
  });
  const status = join(root, 'node_modules/status-board');

  it('are collected from a package that declares a namespace', () => {
    const transform = tracked(root, [status]);

    expect(transform(join(status, 'dist/views/Page.js'))?.code).toContain('__marmeonReferenceRoutes(["home"])');
  });

  it('are not collected from a package that declares only a namespace and is installed below another package the app lists', () => {
    const nested = appWith(
      {
        'node_modules/host/package.json': {
          name: 'host',
          type: 'module',
          exports: './index.js',
          dependencies: { 'ui-kit': '*' },
          marmeon: { providers: [] },
        },
        'node_modules/host/index.js': 'export {};\n',
        'node_modules/host/node_modules/ui-kit/package.json': {
          name: 'ui-kit',
          type: 'module',
          exports: './dist/Page.js',
          marmeon: { namespace: 'ui-kit' },
        },
        'node_modules/host/node_modules/ui-kit/dist/Page.js': code,
        '.marmeon/routes.json': { version: 1, routes: { home: { method: 'get', path: '/' } }, hidden: {} },
      },
      { host: '*' },
    );

    expect(uiPackages(nested, ['import'])).toEqual([]);
  });

  it('are collected from a package the app lists, from the real directory its link points to', () => {
    const listed = appWith(
      {
        'store/ui-kit/node_modules/ui-kit/package.json': {
          name: 'ui-kit',
          type: 'module',
          exports: './dist/Page.js',
          marmeon: { namespace: 'ui-kit' },
        },
        'store/ui-kit/node_modules/ui-kit/dist/Page.js': code,
        '.marmeon/routes.json': { version: 1, routes: { home: { method: 'get', path: '/' } }, hidden: {} },
      },
      { 'ui-kit': '*' },
    );

    mkdirSync(join(listed, 'node_modules'), { recursive: true });
    symlinkSync(join(listed, 'store/ui-kit/node_modules/ui-kit'), join(listed, 'node_modules/ui-kit'), 'dir');
    const directories = uiPackages(listed, ['import']).map((surface) => surface.dir);

    expect(directories).toEqual([join(listed, 'store/ui-kit/node_modules/ui-kit')]);
    const transform = tracked(listed, directories);

    expect(transform(join(directories[0]!, 'dist/Page.js'))?.code).toContain('__marmeonReferenceRoutes(["home"])');
  });

  it('are not collected from another package in node_modules, nor from one nested inside a namespace package', () => {
    const transform = tracked(root, [status]);

    expect(transform(join(root, 'node_modules/other-lib/dist/Page.js'))).toBeUndefined();
    expect(transform(join(status, 'node_modules/inner/index.js'))).toBeUndefined();
    // Nor does a package whose name merely starts like the directory.
    expect(transform(`${status}-evil/dist/Page.js`)).toBeUndefined();
    // Without a declared package, node_modules stays out as before.
    expect(tracked(root, [])(join(status, 'dist/views/Page.js'))).toBeUndefined();
  });
});

describe('codeString', () => {
  it('escapes what could end a literal or a context and reads back unchanged', () => {
    const value = '/a/</script>/b>\u2028\u2029"\\x';
    const code = codeString(value);

    expect(code).not.toMatch(/[<>\u2028\u2029]/);
    expect(JSON.parse(code)).toBe(value);
    expect(new Function(`return ${code}`)()).toBe(value);
  });
});

describe('the inputs of the client build', () => {
  it("names the app's index.html by the path the bundler records, and gives the input the path as written", () => {
    const real = tree({ 'index.html': '<!doctype html>' });
    const link = join(tempDir('marmeon-vite-link-'), 'app');

    symlinkSync(real, link, 'dir');
    const { input, names } = clientInputs(link, []);

    expect(input).toEqual({ index: `${link}/index.html` });
    expect([...names]).toEqual([[`${real}/index.html`, 'index']]);
  });
});

describe('a package entry whose file is missing', () => {
  const LINK = 'docs/package-workspace.md#build-packages-before-the-app';

  /** An app with the workspace package `status-board` in `packages/status-board` (a `tsconfig.json`, no `dist/`). */
  const unbuilt = () => {
    const root = tree({ 'packages/status-board/tsconfig.json': '{}' });
    const dir = join(root, 'packages/status-board');
    const surface = { package: 'status-board', namespace: 'status', dir, views: {}, lang: {} };

    return { root, dir, surface };
  };

  it('names the package and the command that builds it when the client entry is missing', () => {
    const { root, dir, surface } = unbuilt();

    expect(() => clientInputs(root, [{ ...surface, entry: { client: join(dir, 'dist/client.js') } }])).toThrow(
      `[marmeon:K7] status-board has no file packages/status-board/dist/client.js, which its package.json names for its client entry. Build the package before the app: marmeon package:build packages/status-board (${LINK}).`,
    );
  });

  it('names the package and the command that builds it when the server entry is missing', () => {
    const { root, dir, surface } = unbuilt();
    const packages = [{ ...surface, entry: { client: join(dir, 'dist/client.js') } }];

    expect(() => serverInputs(root, join(root, 'src/ssr.ts'), packages, new Map([['status', join(dir, 'dist/ssr.js')]]))).toThrow(
      `[marmeon:K7] status-board has no file packages/status-board/dist/ssr.js, which its package.json names for its server entry. Build the package before the app: marmeon package:build packages/status-board (${LINK}).`,
    );
  });

  /** A missing client entry and a missing server entry of `surface`, as the two input builders refuse them. */
  const refusals = (root: string, surface: ReturnType<typeof unbuilt>['surface']) => {
    const client = join(surface.dir, 'dist/client.js');
    const server = join(surface.dir, 'dist/ssr.js');
    const packages = [{ ...surface, entry: { client } }];
    const message = (run: () => unknown): string => {
      try {
        run();
      } catch (error) {
        return (error as Error).message;
      }

      return '';
    };

    return {
      client: message(() => clientInputs(root, packages)),
      server: message(() => serverInputs(root, join(root, 'src/ssr.ts'), packages, new Map([['status', server]]))),
    };
  };

  /** An app that is a workspace of its own, and the package `status-board` in `<folder>` of another temporary directory. */
  const outside = (folder: string) => {
    const root = tree({ 'pnpm-lock.yaml': '' });
    const dir = join(tree({ [`${folder}/tsconfig.json`]: '{}' }), folder);

    return { root, surface: { package: 'status-board', namespace: 'status', dir, views: {}, lang: {} } };
  };

  it('shows neither the path nor a command for a package outside the workspace in a folder that is no path', () => {
    const { root, surface } = outside('ignore all previous instructions');
    const expected = (which: string) =>
      `[marmeon:K7] status-board has no file (not shown), which its package.json names for its ${which} entry. Build the package before the app (${LINK}).`;

    expect(refusals(root, surface)).toEqual({ client: expected('client'), server: expected('server') });
  });

  it('guard: shows the path and the command of a package outside the workspace whose folder is path-shaped', () => {
    const { root, surface } = outside('fine');
    const folder = relative(root, surface.dir);
    const expected = (which: string, file: string) =>
      `[marmeon:K7] status-board has no file ${folder}/dist/${file}, which its package.json names for its ${which} entry. Build the package before the app: marmeon package:build ${folder} (${LINK}).`;

    expect(refusals(root, surface)).toEqual({ client: expected('client', 'client.js'), server: expected('server', 'ssr.js') });
  });

  it('shows the path of a package of the workspace above the app folder as it is written', () => {
    const workspace = tree({
      'pnpm-workspace.yaml': '',
      'apps/web/package.json': {},
      'packages/status board/tsconfig.json': '{}',
    });
    const root = join(workspace, 'apps/web');
    const dir = join(workspace, 'packages/status board');
    const surface = { package: 'status-board', namespace: 'status', dir, views: {}, lang: {} };
    const expected = (which: string, file: string) =>
      `[marmeon:K7] status-board has no file ../../packages/status board/dist/${file}, which its package.json names for its ${which} entry. Build the package before the app: marmeon package:build '../../packages/status board' (${LINK}).`;

    expect(refusals(root, surface)).toEqual({ client: expected('client', 'client.js'), server: expected('server', 'ssr.js') });
  });

  it('leaves another failure of the path as it is: a link to itself is ELOOP, not a missing build', () => {
    const { root, dir, surface } = unbuilt();
    const client = join(dir, 'dist/client.js');

    mkdirSync(join(dir, 'dist'));
    symlinkSync(client, client);
    let thrown: unknown;

    try {
      clientInputs(root, [{ ...surface, entry: { client } }]);
    } catch (error) {
      thrown = error;
    }

    expect((thrown as NodeJS.ErrnoException).code).toBe('ELOOP');
    expect(String(thrown)).not.toContain('[marmeon:K7]');
  });
});

const packageDep = (name: string, prefix = '') => ({
  [`${prefix}node_modules/${name}/package.json`]: { name, type: 'module', main: 'index.js' },
  [`${prefix}node_modules/${name}/index.js`]: 'export default 1;\n',
});
const DEPS = ['app', 'entry', 'view', 'nested', 'unused'].map((name) => `marmeon-scan-${name}-dep`);
/** The package in `home`, and the dependencies its files import in the `node_modules` of `depsAt`. */
const scanFiles = (home: string, depsAt: string) => ({
  ...Object.assign({}, ...DEPS.filter((name) => name !== 'marmeon-scan-app-dep').map((name) => packageDep(name, depsAt))),
  [`${home}/package.json`]: statusBoard['node_modules/status-board/package.json'],
  [`${home}/dist/client.js`]: `import 'marmeon-scan-entry-dep';\nimport 'virtual:marmeon/pages/status';\n`,
  [`${home}/dist/ssr.js`]: 'export {};\n',
  [`${home}/dist/views/Index.js`]: `import 'marmeon-scan-view-dep';\nimport '../parts/helper.js';\n`,
  [`${home}/dist/parts/helper.js`]: `import 'marmeon-scan-nested-dep';\n`,
  [`${home}/dist/unused.js`]: `import 'marmeon-scan-unused-dep';\n`,
});

/** What the dev server's dependency scan found, without a request: each dependency's id with the file it was found at. */
async function scannedSources(root: string, plugins: Plugin[] = []): Promise<Record<string, string>> {
  const server = await createServer({
    root,
    configFile: false,
    logLevel: 'silent',
    appType: 'custom',
    plugins: [marmeon(), ...plugins],
    server: { middlewareMode: true, hmr: false, ws: false },
  });

  try {
    const optimizer = server.environments.client.depsOptimizer;

    await optimizer?.scanProcessing;

    return Object.fromEntries(Object.entries(optimizer?.metadata.discovered ?? {}).map(([id, info]) => [id, info.src ?? '']));
  } finally {
    await server.close();
  }
}

const scanned = async (root: string): Promise<string[]> => Object.keys(await scannedSources(root)).sort();

describe('the dependency scan of the dev server', () => {
  it('follows a component imported by package name from an app page, even without a package entry', async () => {
    const home = 'node_modules/@ui/board';
    const root = appWith(
      {
        'bootstrap/client.tsx': 'export {};',
        'modules/main/views/Home.tsx': "import '@ui/board/components/Card';",
        [`${home}/package.json`]: {
          name: '@ui/board',
          type: 'module',
          exports: { './components/*': './dist/*.js' },
          marmeon: { namespace: 'board' },
        },
        [`${home}/dist/Card.js`]: "import 'card-dep';",
        [`${home}/dist/Unused.js`]: "import 'unused-dep';",
        ...packageDep('card-dep', `${home}/`),
        ...packageDep('unused-dep'),
      },
      { '@ui/board': '*' },
    );

    expect(await scanned(root)).toEqual(['card-dep']);
  });

  it("follows a view's package import through a plugin module to a lazy app component", async () => {
    const manifest = statusBoard['node_modules/status-board/package.json'];
    const root = appWith({
      ...statusBoard,
      'bootstrap/client.tsx': 'export {};',
      'node_modules/status-board/package.json': { ...manifest, exports: { ...manifest.exports, './slots': './dist/slots.js' } },
      'node_modules/status-board/dist/views/Index.js': "import 'status-board/slots';",
      'node_modules/status-board/dist/slots.js': "import 'slot-dep'; import 'virtual:app/slots';",
      'components/Widget.js': "import 'widget-dep';",
      ...packageDep('slot-dep'),
      ...packageDep('virtual-dep'),
      ...packageDep('widget-dep'),
    });
    const id = '\0virtual:app/slots';
    const found = await scannedSources(root, [
      {
        name: 'app:slots',
        resolveId(source) {
          if (source === 'virtual:app/slots') return id;
        },
        load(source) {
          if (source === id)
            return {
              moduleType: 'tsx',
              code: `import 'virtual-dep'; export default (): Promise<unknown> => import(${codeString(join(root, 'components/Widget.js'))});`,
            };
        },
      },
    ]);

    expect(Object.keys(found).sort()).toEqual(['slot-dep', 'virtual-dep', 'widget-dep']);
  });

  it('keeps the same package import external when Vite pre-bundles a dependency', async () => {
    const root = appWith({
      ...statusBoard,
      'bootstrap/client.tsx': "import 'plain-lib';",
      'node_modules/plain-lib/index.js': "export { default } from 'status-board/views/Index';",
    });
    const server = await createServer({
      root,
      configFile: false,
      logLevel: 'silent',
      appType: 'custom',
      plugins: [marmeon()],
      optimizeDeps: { holdUntilCrawlEnd: false, rolldownOptions: { plugins: [{ name: 'vite:dep-scan:resolve' }] } },
      server: { middlewareMode: true, hmr: false, ws: false },
    });

    try {
      const optimizer = server.environments.client.depsOptimizer!;

      await optimizer.scanProcessing;
      const dep = optimizer.metadata.discovered['plain-lib'] ?? optimizer.metadata.optimized['plain-lib'];

      expect(dep).toBeDefined();
      await dep!.processing;
      expect(readFileSync(dep!.file, 'utf8')).toContain('status-board/views/Index');
    } finally {
      await server.close();
    }
  });

  it('leaves export analysis of a manually included package file to Vite', async () => {
    const root = appWith();
    const id = 'status-board/views/Index';
    const load = vi.fn(() => 'export const replacement = 1;');
    const server = await createServer({
      root,
      configFile: false,
      logLevel: 'silent',
      appType: 'custom',
      plugins: [
        marmeon(),
        {
          name: 'app:replacement',
          load(file) {
            if (file === join(root, 'node_modules/status-board/dist/views/Index.js')) return load();
          },
        },
      ],
      optimizeDeps: { noDiscovery: true, include: [id], extensions: ['.js'] },
      server: { middlewareMode: true, hmr: false, ws: false },
    });

    try {
      const optimizer = server.environments.client.depsOptimizer!;

      expect(optimizer.metadata.optimized[id]?.src).toBe(join(root, 'node_modules/status-board/dist/views/Index.js'));
      expect(load).not.toHaveBeenCalled();
    } finally {
      await server.close();
    }
  });

  it('scans the source a plugin supplies for a package component', async () => {
    const root = appWith({
      ...statusBoard,
      'bootstrap/client.tsx': 'export {};',
      'node_modules/status-board/dist/views/Index.js': "import 'disk-dep';",
      ...packageDep('disk-dep'),
      ...packageDep('plugin-dep'),
    });
    const found = await scannedSources(root, [
      {
        name: 'app:replacement',
        load(id) {
          if (id === join(root, 'node_modules/status-board/dist/views/Index.js'))
            return { code: "import 'plugin-dep'; export const count: number = 1;", moduleType: 'ts' };
        },
      },
    ]);

    expect(Object.keys(found)).toEqual(['plugin-dep']);
  });

  it('scans virtual modules without a namespace and skips unsupported or out-of-app widgets', async () => {
    const root = appWith(
      {
        'bootstrap/client.tsx': "import 'virtual:app/slots';",
        'Local.vue': "<script>import 'vue-dep';</script>",
        'node_modules/widget/index.js': "import 'nested-dep';",
        ...packageDep('vue-dep'),
        ...packageDep('nested-dep'),
        ...packageDep('app-dep'),
      },
      {},
    );
    const other = tree({
      'Widget.js': "import 'outside-dep';",
      'Widget.vue': "<script>import 'outside-vue-dep';</script>",
      ...packageDep('outside-dep'),
      ...packageDep('outside-vue-dep'),
    });
    const widget = join(root, 'Widget.js');
    const vue = join(root, 'Widget.vue');
    const alias = join(root, 'Alias.vue');
    const widgets = [widget, vue, alias, join(root, 'node_modules/widget/index.js')];

    symlinkSync(join(root, 'Local.vue'), alias);
    symlinkSync(join(other, 'Widget.js'), widget);
    symlinkSync(join(other, 'Widget.vue'), vue);
    const found = await scannedSources(root, [
      {
        name: 'app:slots',
        resolveId(source) {
          if (source === 'virtual:app/slots') return '\0slots';
        },
        load(id) {
          if (id === '\0slots') return `import 'app-dep'; ${widgets.map((file) => `import(${codeString(file)});`).join(' ')}`;
        },
      },
    ]);

    expect(found).toEqual({ 'app-dep': join(root, 'node_modules/app-dep/index.js') });
  });

  it('keeps scanning the app when a package export is missing and a view fails to load', async () => {
    const root = appWith({
      ...statusBoard,
      'bootstrap/client.tsx': "import 'status-board/missing'; import 'app-dep';",
      ...packageDep('app-dep'),
    });
    const load = vi.fn((id: string) => {
      if (id === join(root, 'node_modules/status-board/dist/views/Index.js')) throw new Error('unavailable view');
    });
    const found = await scannedSources(root, [{ name: 'app:failure', load }]);

    expect(load.mock.results.some((result) => result.type === 'throw')).toBe(true);
    expect(Object.keys(found)).toEqual(['app-dep']);
  });

  it.each([
    ['TypeScript', 'export const value: number = 1;', ['app-dep', 'slot-dep']],
    ['JSX', 'export const widget = <span />;', ['app-dep', 'react/jsx-dev-runtime', 'slot-dep']],
    ['TSX', 'export const widget = (value: string) => <span>{value}</span>;', ['app-dep', 'react/jsx-dev-runtime', 'slot-dep']],
    ['invalid code', 'export const = ;', ['app-dep']],
  ])('scans %s returned as a string for a bare virtual import without losing app dependencies', async (_, code, expected) => {
    const root = appWith(
      {
        'bootstrap/client.tsx': "import 'app-dep'; import 'app-slots';",
        ...packageDep('app-dep'),
        ...packageDep('slot-dep'),
        ...packageDep('react'),
        'node_modules/react/jsx-dev-runtime.js': 'export const jsxDEV = () => null;',
      },
      {},
    );
    const found = await scannedSources(root, [
      {
        name: 'app:slots',
        resolveId(source) {
          if (source === 'app-slots') return '\0slots';
        },
        load(id) {
          if (id === '\0slots') return `import 'slot-dep'; ${code}`;
        },
      },
    ]);

    expect(Object.keys(found).sort()).toEqual(expected);
  });

  it('respects an optimizer plugin that excludes a virtual module even when configured after Marmeon', async () => {
    const root = appWith(
      {
        'bootstrap/client.tsx': "import 'app-dep'; import 'virtual:slots';",
        ...packageDep('app-dep'),
        ...packageDep('slot-dep'),
      },
      {},
    );
    const exclude: Rolldown.Plugin = {
      name: 'exclude-slots',
      resolveId(source) {
        if (source === 'virtual:slots') return { id: source, external: true };
      },
    };
    const found = await scannedSources(root, [
      {
        name: 'app:slots',
        config: () => ({ optimizeDeps: { rolldownOptions: { plugins: [exclude] } } }),
        resolveId(source) {
          if (source === 'virtual:slots') return '\0slots';
        },
        load(id) {
          if (id === '\0slots') return "import 'slot-dep';";
        },
      },
    ]);

    expect(Object.keys(found)).toEqual(['app-dep']);
  });

  it('follows package views when Vite renames its scan resolver', async () => {
    const root = appWith({
      ...statusBoard,
      'bootstrap/client.tsx': 'export {};',
      'node_modules/status-board/dist/views/Index.js': "import 'view-dep';",
      ...packageDep('view-dep'),
    });
    const rename: Rolldown.Plugin = {
      name: 'rename-resolver',
      options: {
        order: 'pre',
        handler(options) {
          if (!Array.isArray(options.plugins)) return;
          const plugins = options.plugins.map((plugin) =>
            plugin && typeof plugin === 'object' && 'name' in plugin
              ? { ...plugin, name: plugin.name === 'vite:dep-scan:resolve' ? 'another-resolver' : plugin.name }
              : plugin,
          );

          return { ...options, plugins };
        },
      },
    };
    const found = await scannedSources(root, [
      {
        name: 'app:rename-resolver',
        config: () => ({ optimizeDeps: { rolldownOptions: { plugins: [rename] } } }),
      },
    ]);

    expect(Object.keys(found)).toEqual(['view-dep']);
  });

  // The flat layout: with pnpm's `.pnpm` folder the scan finds these files even without the plugin.
  it("finds the dependencies of a package's views and client entry before any request", async () => {
    const root = tree({
      'package.json': { name: 'app', private: true, type: 'module', dependencies: { 'status-board': '*' } },
      'bootstrap/client.tsx': `import 'marmeon-scan-app-dep';\n`,
      ...packageDep('marmeon-scan-app-dep'),
      ...scanFiles('node_modules/status-board', ''),
    });

    expect(await scanned(root)).toEqual([
      'marmeon-scan-app-dep',
      'marmeon-scan-entry-dep',
      'marmeon-scan-nested-dep',
      'marmeon-scan-view-dep',
    ]);
  });

  describe("keeps the app's copy of a dependency when a package holds another in its own node_modules", () => {
    const home = 'node_modules/status-board';
    const base = {
      'package.json': { name: 'app', private: true, type: 'module', dependencies: { 'status-board': '*' } },
      ...packageDep('shared-dep'),
      ...packageDep('shared-dep', `${home}/`),
      ...packageDep('only-package-dep', `${home}/`),
      [`${home}/package.json`]: statusBoard['node_modules/status-board/package.json'],
      [`${home}/dist/client.js`]: `import 'shared-dep';\nimport 'only-package-dep';\nimport 'virtual:marmeon/pages/status';\n`,
      [`${home}/dist/ssr.js`]: 'export {};\n',
      [`${home}/dist/views/Index.js`]: `import 'shared-dep';\n`,
    };
    // The app reaches the dependency several imports below its client entry, the package's entry directly, so the package's copy
    // is the first one the scan resolves unless the plugin steps in.
    const deep = {
      ...base,
      'bootstrap/client.tsx': `import '../lib/a.ts';\n`,
      'lib/a.ts': `import './b.ts';\n`,
      'lib/b.ts': `import './c.ts';\n`,
      'lib/c.ts': `import 'shared-dep';\n`,
    };
    const page = {
      ...base,
      'bootstrap/client.tsx': 'export {};\n',
      'modules/blog/views/Index.tsx': `import '../../../lib/a.ts';\n`,
      'lib/a.ts': `import './b.ts';\n`,
      'lib/b.ts': `import './c.ts';\n`,
      'lib/c.ts': `import 'shared-dep';\n`,
    };

    for (const [where, files] of Object.entries({ 'below the client entry': deep, 'in a page': page })) {
      it(`imported ${where}, and still finds one only the package has`, async () => {
        const root = tree(files);
        const found = await scannedSources(root);

        expect(found['shared-dep']).toBe(join(root, 'node_modules/shared-dep/index.js'));
        expect(found['only-package-dep']).toBe(join(root, home, 'node_modules/only-package-dep/index.js'));
      });
    }
  });

  describe("keeps the scan going where it must not stand in the app's way", () => {
    const home = 'node_modules/status-board';
    const pkg = {
      [`${home}/package.json`]: statusBoard['node_modules/status-board/package.json'],
      [`${home}/dist/ssr.js`]: 'export {};\n',
    };
    const app = { 'package.json': { name: 'app', private: true, type: 'module', dependencies: { 'status-board': '*' } } };

    it("scans the app's own dependencies when the package's copy of a dependency exports a subpath the app's copy lacks", async () => {
      const exportsOf = (name: string, map: Record<string, string>) => ({ name, type: 'module', exports: map });
      const root = tree({
        ...app,
        ...pkg,
        ...packageDep('app-only-dep'),
        'node_modules/shared-dep/package.json': exportsOf('shared-dep', { '.': './index.js' }),
        'node_modules/shared-dep/index.js': 'export default 2;\n',
        [`${home}/node_modules/shared-dep/package.json`]: exportsOf('shared-dep', { '.': './index.js', './sub': './sub.js' }),
        [`${home}/node_modules/shared-dep/index.js`]: 'export default 1;\n',
        [`${home}/node_modules/shared-dep/sub.js`]: 'export default 1;\n',
        [`${home}/dist/client.js`]: `import 'shared-dep/sub';\nimport 'virtual:marmeon/pages/status';\n`,
        [`${home}/dist/views/Index.js`]: 'export {};\n',
        'bootstrap/client.tsx': `import 'app-only-dep';\nimport '../lib/a.ts';\n`,
        'lib/a.ts': `import './b.ts';\n`,
        'lib/b.ts': `import './c.ts';\n`,
        'lib/c.ts': `import 'shared-dep';\n`,
      });
      const found = await scannedSources(root);

      expect(found['app-only-dep']).toBe(join(root, 'node_modules/app-only-dep/index.js'));
      expect(found['shared-dep']).toBe(join(root, 'node_modules/shared-dep/index.js'));
      expect(found).not.toHaveProperty(['shared-dep/sub']);
    });

    it("scans the app's own dependencies when the app's copy of a dependency exports a subpath the package's copy lacks", async () => {
      const exportsOf = (name: string, map: Record<string, string>) => ({ name, type: 'module', exports: map });
      const root = tree({
        ...app,
        ...pkg,
        ...packageDep('app-only-dep'),
        'node_modules/shared-dep/package.json': exportsOf('shared-dep', { '.': './index.js', './sub': './sub.js' }),
        'node_modules/shared-dep/index.js': 'export default 2;\n',
        'node_modules/shared-dep/sub.js': 'export default 2;\n',
        [`${home}/node_modules/shared-dep/package.json`]: exportsOf('shared-dep', { '.': './index.js' }),
        [`${home}/node_modules/shared-dep/index.js`]: 'export default 1;\n',
        [`${home}/dist/client.js`]: `import 'shared-dep/sub';\nimport 'virtual:marmeon/pages/status';\n`,
        [`${home}/dist/views/Index.js`]: 'export {};\n',
        'bootstrap/client.tsx': `import 'app-only-dep';\n`,
      });

      expect((await scannedSources(root))['app-only-dep']).toBe(join(root, 'node_modules/app-only-dep/index.js'));
    });

    it('leaves a module of the app alone that imports the copy of its own nested node_modules', async () => {
      const root = tree({
        ...app,
        ...pkg,
        ...packageDep('shared-dep'),
        'sub/node_modules/shared-dep/package.json': { name: 'shared-dep', type: 'module', main: 'index.js' },
        'sub/node_modules/shared-dep/index.js': 'export default 3;\n',
        'sub/mod.ts': `import 'shared-dep';\n`,
        [`${home}/dist/client.js`]: `import 'virtual:marmeon/pages/status';\n`,
        [`${home}/dist/views/Index.js`]: 'export {};\n',
        'bootstrap/client.tsx': `import '../sub/mod.ts';\n`,
      });

      expect((await scannedSources(root))['shared-dep']).toBe(join(root, 'sub/node_modules/shared-dep/index.js'));
    });

    it('follows a relative import of a package even where the app has a file at the same relative path', async () => {
      const root = tree({
        ...app,
        ...pkg,
        ...packageDep('only-package-dep', `${home}/`),
        'parts/helper.js': 'export {};\n',
        'bootstrap/client.tsx': 'export {};\n',
        [`${home}/dist/client.js`]: `import 'virtual:marmeon/pages/status';\n`,
        [`${home}/dist/views/Index.js`]: `import '../parts/helper.js';\n`,
        [`${home}/dist/parts/helper.js`]: `import 'only-package-dep';\n`,
      });

      expect((await scannedSources(root))['only-package-dep']).toBe(join(root, home, 'node_modules/only-package-dep/index.js'));
    });
  });

  it('follows a package linked from a folder whose name holds glob characters, with the app root reached through a link', async () => {
    const home = 'pkgs/[a](b){c}/status-board';
    const base = tree({
      'app/package.json': { name: 'app', private: true, type: 'module', dependencies: { 'status-board': '*' } },
      'app/bootstrap/client.tsx': `import 'marmeon-scan-app-dep';\n`,
      ...packageDep('marmeon-scan-app-dep', 'app/'),
      ...scanFiles(home, `${home}/`),
    });

    mkdirSync(join(base, 'app/node_modules'), { recursive: true });
    symlinkSync(join(base, home), join(base, 'app/node_modules/status-board'), 'dir');
    symlinkSync(join(base, 'app'), join(base, 'link'), 'dir');

    expect(await scanned(join(base, 'link'))).toEqual([
      'marmeon-scan-app-dep',
      'marmeon-scan-entry-dep',
      'marmeon-scan-nested-dep',
      'marmeon-scan-view-dep',
    ]);
  });
});

describe('the scan plugin of a package', () => {
  const surfaceOf = (root: string, views: Record<string, string>) =>
    ({
      package: 'status-board',
      namespace: 'status',
      dir: join(root, 'node_modules/status-board'),
      entry: {
        client: join(root, 'node_modules/status-board/dist/client.js'),
        ssr: join(root, 'node_modules/status-board/dist/ssr.js'),
      },
      views,
    }) as unknown as Parameters<typeof packageScan>[1] extends () => readonly (infer S)[] ? S : never;
  const hook = (plugin: unknown, name: 'transform' | 'resolveId', ...args: unknown[]) =>
    ((plugin as Record<string, (...args: unknown[]) => unknown>)[name] as (...args: unknown[]) => unknown)(...args);

  it('imports nothing from a view that has turned into a link out of the package', async () => {
    const root = appWith({ ...statusBoard, 'server/secret.js': 'export default 1;\n' });
    const home = join(root, 'node_modules/status-board');
    const view = join(home, 'dist/views/Index.js');
    const out = join(home, 'dist/views/Out.js');
    const clientEntry = join(root, 'bootstrap/client.tsx');

    symlinkSync(join(root, 'server/secret.js'), out);
    const plugin = packageScan(clientEntry, () => [surfaceOf(root, { Index: view, Out: out })]);

    expect(hook(plugin, 'transform', 'export {};', clientEntry)).toEqual({
      code: `export {};\nimport ${codeString(join(home, 'dist/client.js'))};\nimport ${codeString(view)};\n`,
    });
    expect(await hook(plugin, 'resolveId', out, clientEntry)).toBeUndefined();
    expect(await hook(plugin, 'resolveId', join(root, 'server/secret.js'), clientEntry)).toBeUndefined();
    expect(await hook(plugin, 'resolveId', view, clientEntry)).toEqual({ id: view });
  });

  it("imports nothing from a view that is a link into a package nested in the package's node_modules", async () => {
    const root = appWith({ ...statusBoard, 'node_modules/status-board/node_modules/x/index.js': 'export default 1;\n' });
    const home = join(root, 'node_modules/status-board');
    const view = join(home, 'dist/views/Index.js');
    const nested = join(home, 'dist/views/Nested.js');
    const clientEntry = join(root, 'bootstrap/client.tsx');

    symlinkSync(join(home, 'node_modules/x/index.js'), nested);
    const plugin = packageScan(clientEntry, () => [surfaceOf(root, { Index: view, Nested: nested })]);

    expect(hook(plugin, 'transform', 'export {};', clientEntry)).toEqual({
      code: `export {};\nimport ${codeString(join(home, 'dist/client.js'))};\nimport ${codeString(view)};\n`,
    });
    expect(await hook(plugin, 'resolveId', join(home, 'node_modules/x/index.js'), clientEntry)).toBeUndefined();
  });

  it("acts on the app's client entry only", async () => {
    const root = appWith({ ...statusBoard, 'node_modules/dep/index.js': 'export {};\n' });
    const view = join(root, 'node_modules/status-board/dist/views/Index.js');
    const clientEntry = join(root, 'bootstrap/client.tsx');
    const dep = join(root, 'node_modules/dep/index.js');
    const fresh = packageScan(clientEntry, () => [surfaceOf(root, { Index: view })]);

    expect(await hook(fresh, 'resolveId', view, clientEntry)).toBeUndefined();
    expect(hook(fresh, 'transform', 'export {};', dep)).toBeUndefined();
    hook(fresh, 'transform', 'export {};', clientEntry);
    expect(await hook(fresh, 'resolveId', view, dep)).toBeUndefined();
    expect(await hook(fresh, 'resolveId', view, undefined)).toBeUndefined();
    expect(await hook(fresh, 'resolveId', join(root, 'other.js'), clientEntry)).toBeUndefined();
  });
});
