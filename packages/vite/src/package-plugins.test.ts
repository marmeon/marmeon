import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createServer, isRunnableDevEnvironment, type Plugin, type ViteDevServer } from 'vite';
import { afterEach, describe, expect, it } from 'vitest';
import { tempDir } from '../../../scripts/test/temp-dir.js';
import { marmeon } from './plugin.ts';

// What an app that shadows a module of a package relies on: the modules of a package with a namespace pass through every plugin of the
// app — in development (client and server rendering) and in the build. The package is the compiled one of fixtures/status-board, installed
// in the app's node_modules as a published package is; the app's plugin answers the import of its `./Badge.js` with a module of the app.

const repo = fileURLToPath(new URL('../../../', import.meta.url));
const vitePackage = dirname(createRequire(import.meta.url).resolve('vite/package.json'));
const fixture = join(repo, 'fixtures/status-board');

/** What the app's module renders in the place of the package's badge; the package's own renders an element with `data-badge`. */
const SHADOW = 'shadowed-badge';
const ORIGINAL = 'data-badge';

/** Whether an import is the package's own import of its badge. */
function replaces(source: string, importer: string | undefined): boolean {
  return source === './Badge.js' && importer?.replaceAll('\\', '/').includes('/@fixtures/status-board/') === true;
}

function write(root: string, files: Record<string, string>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
}

/** An app outside the workspace with the compiled fixture in its `node_modules` and a plugin of its own that replaces the package's badge. */
function shadowingApp(): string {
  if (!existsSync(join(fixture, 'dist/StatusBoard.js')))
    throw new Error('fixtures/status-board is not built: run pnpm build first.');
  // The real path: the dev server compares the files it serves with the root as spelled.
  const root = realpathSync(tempDir('marmeon-vite-shadow-'));

  write(root, {
    'package.json': JSON.stringify({
      name: 'fixture',
      private: true,
      type: 'module',
      dependencies: { '@fixtures/status-board': '*', '@marmeon/react': '*' },
    }),
    'index.html': '<!doctype html><html><head><!--app-head--></head><body><div id="app"><!--app-html--></div></body></html>',
    // Both entries render the component to a string: the markup it makes shows which badge it was given.
    'bootstrap/client.ts':
      "import { StatusBoard } from '@fixtures/status-board/components';\ndocument.title = JSON.stringify(StatusBoard({ services: [{ name: 'Web', state: 'up' }] }));\n",
    'bootstrap/ssr.ts':
      "import { StatusBoard } from '@fixtures/status-board/components';\nexport const render = async () => ({ html: JSON.stringify(StatusBoard({ services: [{ name: 'Web', state: 'up' }] })) });\n",
    '.marmeon/routes.json': JSON.stringify({
      version: 1,
      routes: { 'auth.sensitive': { method: 'get', path: '/settings/sensitive' } },
      hidden: {},
    }),
    'shadow/Badge.js': `export const Badge = ({ state }) => '${SHADOW}:' + state;\n`,
    'node_modules/@marmeon/react/package.json': JSON.stringify({ name: '@marmeon/react', type: 'module', exports: './index.js' }),
    'node_modules/@marmeon/react/index.js': 'export const Link = () => null;\n',
    'node_modules/react/package.json': JSON.stringify({
      name: 'react',
      type: 'module',
      exports: { './jsx-runtime': './jsx-runtime.js' },
    }),
    // Function components are called, so a component's markup is one tree of plain objects and strings.
    'node_modules/react/jsx-runtime.js': [
      'const make = (type, props) => (typeof type === "function" ? type(props) : { type, props });',
      'export const jsx = make;',
      'export const jsxs = make;',
      '',
    ].join('\n'),
    'vite.config.ts': [
      "import { fileURLToPath } from 'node:url';",
      "import { marmeon } from '@marmeon/vite';",
      "const shadow = fileURLToPath(new URL('./shadow/Badge.js', import.meta.url));",
      'export default {',
      '  plugins: [',
      "    marmeon({ entries: { client: 'bootstrap/client.ts', ssr: 'bootstrap/ssr.ts' } }),",
      // The plugin of the app: the package's import of its own badge goes to the app's module.
      "    { name: 'app:shadow', enforce: 'pre', resolveId(source, importer) { if (source === './Badge.js' && importer?.replaceAll('\\\\', '/').includes('/@fixtures/status-board/')) return shadow; } },",
      '  ],',
      '};',
      '',
    ].join('\n'),
  });
  // The package as published: its package.json as `pnpm pack` writes it (the `publishConfig` exports, without the source condition) and
  // what the build made, nothing of its source. Only its components: the app has no use for the package's area here, and the area's
  // entry, pages and texts would be built with it.
  const manifest = JSON.parse(readFileSync(join(fixture, 'package.json'), 'utf8')) as {
    publishConfig: { exports: Record<string, unknown> };
  };

  write(root, {
    'node_modules/@fixtures/status-board/package.json': JSON.stringify({
      name: '@fixtures/status-board',
      type: 'module',
      sideEffects: ['**/*.css'],
      exports: { './components': manifest.publishConfig.exports['./components'] },
      marmeon: { namespace: 'status' },
    }),
  });
  cpSync(join(fixture, 'dist'), join(root, 'node_modules/@fixtures/status-board/dist'), { recursive: true });
  symlinkSync(vitePackage, join(root, 'node_modules/vite'), 'dir');
  symlinkSync(join(repo, 'packages/vite'), join(root, 'node_modules/@marmeon/vite'), 'dir');

  return root;
}

const files = (dir: string, extension: string) =>
  readdirSync(dir, { recursive: true, encoding: 'utf8' })
    .filter((file) => file.endsWith(extension))
    .map((file) => readFileSync(join(dir, file), 'utf8'))
    .join('\n');

let server: ViteDevServer | undefined;

afterEach(async () => {
  await server?.close();
  server = undefined;
});

/**
 * The dev server of the app, with the plugin from this checkout (the config file would load the package's build) and the app's plugin
 * of the config file's text.
 */
async function serve(root: string): Promise<ViteDevServer> {
  const shadow = join(root, 'shadow/Badge.js');
  const appPlugin: Plugin = {
    name: 'app:shadow',
    enforce: 'pre',
    resolveId: (source, importer) => (replaces(source, importer) ? shadow : undefined),
  };

  server = await createServer({
    root,
    configFile: false,
    logLevel: 'silent',
    plugins: [marmeon({ entries: { client: 'bootstrap/client.ts', ssr: 'bootstrap/ssr.ts' } }), appPlugin],
    server: { port: 0, host: '127.0.0.1', hmr: false, ws: false },
  });
  await server.listen();

  return server;
}

/** The import specifiers of module code the dev server made — the URLs the browser would request next. */
const importsOf = (code: string) => [...code.matchAll(/(?:from|import)\s*["']([^"']+)["']/g)].map(([, url]) => url!);

/** What the browser is served for the client entry and for every module of the package or the app it reaches. */
async function clientModules(dev: ViteDevServer): Promise<string> {
  const seen = new Set<string>();
  const codes: string[] = [];
  const queue = ['/bootstrap/client.ts'];

  while (queue.length > 0 && seen.size < 40) {
    const url = queue.shift()!;

    if (seen.has(url)) continue;
    seen.add(url);
    const result = await dev.transformRequest(url);

    if (!result) continue;
    codes.push(result.code);
    // The package and the app's module; nothing of the stubs' own dependencies matters.
    queue.push(...importsOf(result.code).filter((specifier) => /status-board|shadow/.test(specifier)));
  }

  return codes.join('\n');
}

describe('an app plugin that replaces a module of an installed package with a namespace', () => {
  it("is asked in development: the browser is served the app's module, not the package's own", async () => {
    const dev = await serve(shadowingApp());
    const served = await clientModules(dev);

    expect(served).toContain(SHADOW);
    expect(served).not.toContain(ORIGINAL);
  }, 60_000);

  it("is asked in server rendering in development: the module that renders on the server is the app's", async () => {
    const dev = await serve(shadowingApp());
    const ssr = (await dev.ssrLoadModule('/bootstrap/ssr.ts')) as { render(): Promise<{ html: string }> };
    const { html } = await ssr.render();

    expect(html).toContain(SHADOW);
    expect(html).not.toContain(ORIGINAL);
  }, 60_000);

  it("is asked in the production build: the client bundle holds the app's module and the server bundle runs it", () => {
    const root = shadowingApp();
    const env: Record<string, string | undefined> = { ...process.env };

    for (const key of Object.keys(env))
      if (key.startsWith('VITEST') || key === 'TEST' || key === 'NODE_ENV' || key === 'NODE_OPTIONS') delete env[key];
    const built = spawnSync(process.execPath, [join(repo, 'packages/cli/bin/marmeon.js'), 'build', '--no-typecheck'], {
      cwd: root,
      env,
      encoding: 'utf8',
      timeout: 60_000,
    });

    expect(`${built.stdout}${built.stderr}`).toContain('Built dist/client and dist/server');
    expect(built.status).toBe(0);

    const client = files(join(root, 'dist/client'), '.js');

    expect(client).toContain(SHADOW);
    expect(client).not.toContain(ORIGINAL);

    const server = files(join(root, 'dist/server'), '.js');

    expect(server).toContain(SHADOW);
    expect(server).not.toContain(ORIGINAL);
    // Run as `marmeon start` runs it: the package is in the bundle, not left for Node to load (its stylesheet import would stop Node).
    const ran = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const { render } = await import(${JSON.stringify(pathToFileURL(join(root, 'dist/server/ssr.js')).href)}); console.log((await render()).html);`,
      ],
      {
        encoding: 'utf8',
        env: { PATH: process.env.PATH },
      },
    );

    expect(ran.stdout).toContain(SHADOW);
    expect(ran.stdout).not.toContain(ORIGINAL);
  }, 90_000);
});

// What a package with an entry relies on when its view reaches an app component through a module an app plugin serves: the package's
// `views` and `entry` are compiled with the app's plugin chain (`ssr.noExternal`, `optimizeDeps.exclude`), so the plugin's virtual module
// resolves in the package's modules too. The view's `import()` of the component stays a chunk of its own, and the built server entry
// `ssr-<namespace>.js` runs under Node without a `virtual:` import left. These tests are the contract for the way that is allowed (the
// component is the app's own, so the browser may load it); the last ones show the way that stays refused: a module of the package that
// imports a server file of the app.

/** What the app's component renders; no other file holds it, so a chunk that contains it contains the component. */
const MARKER = 'app-widget-marker';
const SLOTS = 'virtual:app-test/slots';
const PLUGIN_AREA = '@fixtures/plugin-area';

/** An app outside the workspace with a plain ESM package that has an entry and a view, and an app plugin serving `virtual:app-test/slots`. */
function pluginAreaApp(extra: Record<string, string> = {}): string {
  const root = realpathSync(tempDir('marmeon-vite-plugin-area-'));
  const area = `node_modules/${PLUGIN_AREA}`;

  write(root, {
    'package.json': JSON.stringify({ name: 'fixture', private: true, type: 'module', dependencies: { [PLUGIN_AREA]: '*' } }),
    'index.html': '<!doctype html><html><head><!--app-head--></head><body><div id="app"><!--app-html--></div></body></html>',
    // Neither entry imports the component: only the package's view reaches it, through the plugin's module.
    'bootstrap/client.ts': "document.title = 'app';\n",
    'bootstrap/ssr.ts': "export const render = async () => ({ html: 'app' });\n",
    'components/Widget.js': `export default () => '${MARKER}';\n`,
    '.marmeon/routes.json': JSON.stringify({ version: 1, routes: {}, hidden: {} }),
    'vite.config.ts': [
      "import { fileURLToPath } from 'node:url';",
      "import { marmeon } from '@marmeon/vite';",
      "const widget = fileURLToPath(new URL('./components/Widget.js', import.meta.url));",
      'export default {',
      '  plugins: [',
      "    marmeon({ entries: { client: 'bootstrap/client.ts', ssr: 'bootstrap/ssr.ts' } }),",
      `    { name: 'app:slots', resolveId(source) { if (source === '${SLOTS}') return '\\0${SLOTS}'; }, load(id) { if (id === '\\0${SLOTS}') return 'export default { widget: () => import(' + JSON.stringify(widget) + ') };'; } },`,
      '  ],',
      '};',
      '',
    ].join('\n'),
    [`${area}/package.json`]: JSON.stringify({
      name: PLUGIN_AREA,
      type: 'module',
      exports: {
        './area/client': './dist/area/client.js',
        './area/ssr': { node: './dist/area/ssr.js', import: './dist/area/ssr.js' },
        './views/*': './dist/views/*.js',
        './slots': './dist/slots.js',
      },
      marmeon: { namespace: 'area', entry: { client: './area/client', ssr: './area/ssr' }, views: './views' },
    }),
    // The view reaches the plugin's module through the package's own bare import, which is what pre-bundling or Node would take.
    [`${area}/dist/views/Index.js`]: `import slots from '${PLUGIN_AREA}/slots';\nexport default async () => (await slots.widget()).default();\n`,
    [`${area}/dist/slots.js`]: `import slots from '${SLOTS}';\nexport default slots;\n`,
    [`${area}/dist/area/client.js`]:
      "import pages from 'virtual:marmeon/pages/area';\npages['area::Index']().then((view) => { document.title = String(view); });\n",
    [`${area}/dist/area/ssr.js`]:
      "import pages from 'virtual:marmeon/pages/area';\nexport const render = async () => ({ html: await (await pages['area::Index']()).default() });\n",
  });
  write(root, extra);
  mkdirSync(join(root, 'node_modules/@marmeon'), { recursive: true });
  symlinkSync(vitePackage, join(root, 'node_modules/vite'), 'dir');
  symlinkSync(join(repo, 'packages/vite'), join(root, 'node_modules/@marmeon/vite'), 'dir');

  return root;
}

/** The dev server of that app, with the plugin from this checkout and the app's plugin as the config file's text has it. */
async function servePluginArea(root: string): Promise<ViteDevServer> {
  const widget = join(root, 'components/Widget.js');
  const appPlugin: Plugin = {
    name: 'app:slots',
    resolveId: (source) => (source === SLOTS ? `\0${SLOTS}` : undefined),
    load: (id) => (id === `\0${SLOTS}` ? `export default { widget: () => import(${JSON.stringify(widget)}) };` : undefined),
  };

  server = await createServer({
    root,
    configFile: false,
    logLevel: 'silent',
    plugins: [marmeon({ entries: { client: 'bootstrap/client.ts', ssr: 'bootstrap/ssr.ts' } }), appPlugin],
    server: { port: 0, host: '127.0.0.1', hmr: false, ws: false },
  });
  await server.listen();

  return server;
}

/** The import specifiers of module code, static and dynamic. */
const allImportsOf = (code: string) => [...code.matchAll(/(?:from|import)\s*\(?\s*["']([^"']+)["']/g)].map(([, url]) => url!);

/** `marmeon build` of the app, as the command line runs it (no test runner's variables). */
function build(root: string): SpawnSyncReturns<string> {
  const env: Record<string, string | undefined> = { ...process.env };

  for (const key of Object.keys(env))
    if (key.startsWith('VITEST') || key === 'TEST' || key === 'NODE_ENV' || key === 'NODE_OPTIONS') delete env[key];

  return spawnSync(process.execPath, [join(repo, 'packages/cli/bin/marmeon.js'), 'build', '--no-typecheck'], {
    cwd: root,
    env,
    encoding: 'utf8',
    timeout: 60_000,
  });
}

interface ManifestChunk {
  file: string;
  imports?: string[];
  isDynamicEntry?: boolean;
}

describe("a package with an entry whose view reaches an app component through an app plugin's virtual module", () => {
  it('is served in development: the view, the virtual module and the app component', async () => {
    const root = pluginAreaApp();
    const dev = await servePluginArea(root);
    const served = new Map<string, string>();
    const queue = [`/@fs${join(root, `node_modules/${PLUGIN_AREA}/dist/area/client.js`)}`];

    while (queue.length > 0 && served.size < 20) {
      const url = queue.shift()!;

      if (served.has(url)) continue;
      // The id a browser asks for as `/@id/__x00__<id>` is the plugin's own id.
      const result = await dev.transformRequest(url.replace('/@id/__x00__', ''));

      if (!result) continue;
      served.set(url, result.code);
      queue.push(...allImportsOf(result.code).filter((specifier) => /plugin-area|app-test|Widget|pages\/area/.test(specifier)));
    }

    const urls = [...served.keys()].join('\n');
    const code = [...served.values()].join('\n');

    // Not pre-bundled: the package's modules are served from the package's own folder (`optimizeDeps.exclude`).
    expect(urls).toContain(`/node_modules/${PLUGIN_AREA}/dist/views/Index.js`);
    expect(urls).toContain(`/node_modules/${PLUGIN_AREA}/dist/slots.js`);
    expect(urls).not.toContain('.vite/deps');
    expect(code).not.toContain('.vite/deps');
    expect(code).toContain(MARKER);
  }, 60_000);

  it('renders in server rendering in development as the server loads a package entry', async () => {
    const root = pluginAreaApp();
    const dev = await servePluginArea(root);
    // As `@marmeon/server` loads a package's server entry in development.
    const ssr = dev.environments.ssr;

    if (!isRunnableDevEnvironment(ssr)) throw new Error('The SSR environment is not runnable.');
    const { render } = await ssr.runner.import<{ render(): Promise<{ html: string }> }>(
      `/@fs${join(root, `node_modules/${PLUGIN_AREA}/dist/area/ssr.js`)}`,
    );

    expect((await render()).html).toBe(MARKER);
  }, 60_000);

  it('is built: a chunk of its own outside the first load of both entries, and the built server entry renders it', () => {
    const root = pluginAreaApp();
    const built = build(root);

    expect(`${built.stdout}${built.stderr}`).toContain('Built dist/client and dist/server');
    expect(built.status).toBe(0);

    const client = join(root, 'dist/client');
    const entries = JSON.parse(readFileSync(join(client, '.vite/marmeon-entries.json'), 'utf8')) as {
      entries: Record<string, { client: string }>;
      pages: Record<string, string>;
    };
    const manifest = JSON.parse(readFileSync(join(client, '.vite/manifest.json'), 'utf8')) as Record<string, ManifestChunk>;

    expect(entries.entries.area).toBeDefined();
    expect(entries.pages['area::Index']).toBeDefined();

    const widget = manifest['components/Widget.js'];

    expect(widget?.isDynamicEntry).toBe(true);
    expect(readFileSync(join(client, widget!.file), 'utf8')).toContain(MARKER);

    // What each entry loads before anything runs: the entry's chunk and every chunk it imports statically.
    const firstLoad = (key: string): string => {
      const seen = new Set<string>();
      const visit = (name: string): void => {
        if (seen.has(name)) return;
        seen.add(name);
        for (const next of manifest[name]?.imports ?? []) visit(next);
      };

      visit(key);

      return [...seen].map((name) => readFileSync(join(client, manifest[name]!.file), 'utf8')).join('\n');
    };

    for (const key of ['index.html', entries.entries.area!.client]) {
      expect(manifest[key], key).toBeDefined();
      expect(firstLoad(key), key).not.toContain(MARKER);
    }

    // Run as `marmeon start` loads it: under Node, which must find no import of a virtual module in the built file.
    const file = join(root, 'dist/server/ssr-area.js');

    expect(
      allImportsOf(readFileSync(file, 'utf8')).filter(
        (specifier) => specifier.startsWith('virtual:') || specifier.includes('\0'),
      ),
    ).toEqual([]);
    const ran = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const { render } = await import(${JSON.stringify(pathToFileURL(file).href)}); console.log((await render()).html);`,
      ],
      { encoding: 'utf8', env: { PATH: process.env.PATH } },
    );

    expect(ran.stdout.trim(), ran.stderr).toBe(MARKER);
  }, 90_000);

  // The way that stays refused: a module of the package reaches a server file of the app, which the browser would load. Built at run time:
  // the value must not be a literal that is found in the test file's own text.
  const SECRET = ['server', 'only', 'config', 'value'].join('-');
  const leaking = () =>
    pluginAreaApp({
      'modules/demo/config.ts': `export default { value: '${SECRET}' };\n`,
      [`node_modules/${PLUGIN_AREA}/dist/slots.js`]: `import config from '/modules/demo/config.ts';\nimport slots from '${SLOTS}';\nexport default { ...slots, config };\n`,
    });
  const REFUSED = '[marmeon] modules/demo/config.ts — ';

  it('refuses in development a package module that imports a server file of the app, in the browser environment', async () => {
    const root = leaking();
    const dev = await servePluginArea(root);
    const client = dev.environments.client!;
    const slots = await client.transformRequest(`/@fs${join(root, `node_modules/${PLUGIN_AREA}/dist/slots.js`)}`);
    // The URL the browser would ask for next, read from what the package module was served as.
    const url = allImportsOf(slots?.code ?? '').find((specifier) => specifier.includes('config.ts'));

    expect(url).toBeDefined();
    const error = await client.transformRequest(url!).catch((caught: unknown) => caught);
    const message = (error as Error).message;

    expect(message).toContain(REFUSED);
    expect(message).toContain('(imported by node_modules/@fixtures/plugin-area/dist/slots.js)');
    expect(message).not.toContain(SECRET);
  }, 60_000);

  it('loads in server rendering in development the same package module that imports a server file of the app', async () => {
    const root = leaking();
    const dev = await servePluginArea(root);
    const ssr = dev.environments.ssr;

    if (!isRunnableDevEnvironment(ssr)) throw new Error('The SSR environment is not runnable.');
    const { render } = await ssr.runner.import<{ render(): Promise<{ html: string }> }>(
      `/@fs${join(root, `node_modules/${PLUGIN_AREA}/dist/area/ssr.js`)}`,
    );

    expect((await render()).html).toBe(MARKER);
  }, 60_000);

  it('refuses in the build a package module that imports a server file of the app, and writes no client bundle', () => {
    const root = leaking();
    const built = build(root);
    const output = `${built.stdout}${built.stderr}`;

    // The build names the file and not who imports it (Rolldown does not tell the plugin).
    expect(built.status).toBe(1);
    expect(output).toContain(REFUSED);
    expect(output).not.toContain(SECRET);
    expect(output).not.toMatch(/\n\s+at /);
    expect(existsSync(join(root, 'dist/client'))).toBe(false);
  }, 90_000);
});
