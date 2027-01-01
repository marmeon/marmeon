import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import { tempDir } from '../../../scripts/test/temp-dir.js';
import { CLIENT_CHUNKS, marmeon } from './plugin.ts';

const repo = fileURLToPath(new URL('../../../', import.meta.url));
const vitePackage = dirname(createRequire(import.meta.url).resolve('vite/package.json'));

function write(root: string, files: Record<string, string>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
}

/**
 * A minimal app outside the workspace: no UI adapter (the plugin is UI-agnostic), and one framework
 * package whose `@marmeon/source` condition points at different code than its build.
 */
function app({
  vite = true,
  plugin = true,
  typescript,
  files = {},
}: { vite?: boolean; plugin?: boolean; typescript?: string; files?: Record<string, string> } = {}): string {
  const root = tempDir('marmeon-vite-');

  write(root, {
    'package.json': JSON.stringify({ name: 'fixture', private: true, type: 'module', dependencies: { '@marmeon/fake': '*' } }),
    'index.html': '<!doctype html><html><head><!--app-head--></head><body><div id="app"><!--app-html--></div></body></html>',
    'bootstrap/client.ts': [
      "import { origin } from '@marmeon/fake';",
      "import pages from 'virtual:marmeon/pages';",
      "if (import.meta.env.DEV) console.log('development only');",
      'document.title = `${origin} ${Object.keys(pages).join(",")}`;',
      'for (const load of Object.values(pages)) void load();',
    ].join('\n'),
    'bootstrap/ssr.ts': "import { origin } from '@marmeon/fake';\nexport const render = async () => ({ html: origin });\n",
    'modules/demo/views/Home.tsx': "export default 'home page';\n",
    'node_modules/@marmeon/fake/package.json': JSON.stringify({
      name: '@marmeon/fake',
      type: 'module',
      exports: { '.': { '@marmeon/source': './src/index.js', default: './dist/index.js' } },
    }),
    'node_modules/@marmeon/fake/src/index.js': "export const origin = 'from-src';\n",
    'node_modules/@marmeon/fake/dist/index.js': "export const origin = 'from-dist';\n",
    'vite.config.ts': plugin
      ? [
          "import { marmeon } from '@marmeon/vite';",
          "export default { plugins: [marmeon({ entries: { client: 'bootstrap/client.ts', ssr: 'bootstrap/ssr.ts' } })] };",
        ].join('\n')
      : 'export default {};',
  });
  write(root, files);
  if (vite) {
    symlinkSync(vitePackage, join(root, 'node_modules/vite'), 'dir');
    symlinkSync(join(repo, 'packages/vite'), join(root, 'node_modules/@marmeon/vite'), 'dir');
  }

  if (typescript !== undefined) {
    // An app with its own TypeScript: `marmeon build` type-checks `modules/` first.
    symlinkSync(realpathSync(join(repo, 'node_modules/typescript')), join(root, 'node_modules/typescript'), 'dir');
    write(root, {
      'tsconfig.json': JSON.stringify({
        compilerOptions: { strict: true, noEmit: true, module: 'nodenext', types: [] },
        include: ['modules/**/*.ts'],
      }),
      'modules/demo/total.ts': typescript,
    });
  }

  return root;
}

/** `marmeon build` as an app runs it: a fresh process, no test environment. */
function build(root: string, ...args: string[]): { code: number | null; out: string } {
  return buildWith({}, root, ...args);
}

/** `marmeon build` with `extra` set in its environment, such as the `NODE_OPTIONS` of the app's `marmeon` script. */
function buildWith(extra: Record<string, string>, root: string, ...args: string[]): { code: number | null; out: string } {
  const env: Record<string, string | undefined> = { ...process.env, VITE_FROM_PROCESS: 'process-secret-value' };

  for (const key of Object.keys(env))
    if (key.startsWith('VITEST') || key === 'TEST' || key === 'NODE_ENV' || key === 'NODE_OPTIONS') delete env[key];
  Object.assign(env, extra);
  const result = spawnSync(process.execPath, [join(repo, 'packages/cli/bin/marmeon.js'), 'build', ...args], {
    cwd: root,
    env,
    encoding: 'utf8',
    timeout: 60_000,
  });

  return { code: result.status, out: `${result.stdout}${result.stderr}` };
}

const bundle = (dir: string) =>
  readdirSync(dir, { recursive: true, encoding: 'utf8' })
    .filter((file) => file.endsWith('.js'))
    .map((file) => readFileSync(join(dir, file), 'utf8'))
    .join('\n');

/**
 * Whether anything in `dist/client` carries `secret`: as text, or inside a `data:` URL — Vite embeds a file it inlines as base64 —
 * or as a copy of the file itself (an asset). A build that failed has no `dist/client` and ships nothing.
 */
function shipped(root: string, secret: string): boolean {
  const dir = join(root, 'dist/client');

  if (!existsSync(dir)) return false;

  return readdirSync(dir, { recursive: true, encoding: 'utf8' }).some((file) => {
    const path = join(dir, file);

    if (!statSync(path).isFile()) return false;
    const text = readFileSync(path, 'utf8');
    const decoded = [...text.matchAll(/base64,([A-Za-z0-9+/=]+)/g)].map((found) =>
      Buffer.from(found[1]!, 'base64').toString('utf8'),
    );

    return [text, ...decoded].some((part) => part.includes(secret));
  });
}

describe('marmeon build with the marmeon() plugin', () => {
  it('never resolves the source condition, builds for production, and writes both bundles where the server looks', async () => {
    const root = app();
    const { code, out } = build(root);

    expect(out).toContain('Built dist/client and dist/server');
    expect(code).toBe(0);

    const client = bundle(join(root, 'dist/client'));
    const server = bundle(join(root, 'dist/server'));

    // The source condition is for serving inside the monorepo only: a build takes what a published package ships.
    expect(client).toContain('from-dist');
    expect(`${client}${server}`).not.toContain('from-src');
    expect(`${client}${server}`).not.toMatch(/@marmeon\/fake\/src\//);
    // A production build (`resolveConfig` must not leave NODE_ENV=development behind).
    expect(client).not.toContain('development only');

    // The client entry comes from the plugin, not from index.html.
    // `async`: a streamed page hydrates its shell while the rest still arrives.
    // Every tag carries the nonce placeholder (Vite's `html.cspNonce`) — the server fills in each response's nonce.
    const html = readFileSync(join(root, 'dist/client/index.html'), 'utf8');

    expect(html).toMatch(
      /<script type="module" async crossorigin src="\/assets\/index-[\w-]+\.js" nonce="__marmeon_csp_nonce__"><\/script>/,
    );
    expect(html).toContain('<meta property="csp-nonce" nonce="__marmeon_csp_nonce__">');
    // virtual:marmeon/pages: root-absolute keys, one chunk per page.
    expect(client).toContain('/modules/demo/views/Home.tsx');
    expect(readdirSync(join(root, 'dist/client/assets')).some((file) => file.startsWith('Home-'))).toBe(true);

    // Vite's manifest sits beside index.html (not in assets/, which a CDN may serve); the server preloads from it.
    const manifest = JSON.parse(readFileSync(join(root, 'dist/client/.vite/manifest.json'), 'utf8')) as Record<
      string,
      { isEntry?: boolean }
    >;

    expect(Object.values(manifest).some((chunk) => chunk.isEntry === true)).toBe(true);
    expect(manifest['modules/demo/views/Home.tsx']).toBeDefined();
    expect(readdirSync(join(root, 'dist/client/assets')).some((file) => file.includes('manifest'))).toBe(false);

    // The overridden SSR entry still lands at dist/server/ssr.js, and runs as `marmeon start` runs it (no source condition).
    const ssr = spawnSync(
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

    expect(ssr.stdout.trim()).toBe('from-dist');
  }, 60_000);

  it('ships no test beside a page — neither to the browser nor in the server bundle', () => {
    const root = app({
      files: {
        'bootstrap/ssr.ts':
          "import pages from 'virtual:marmeon/pages';\nexport const render = async () => ({ html: Object.keys(pages).join(',') });\n",
        'modules/demo/views/islands/Clock.test.tsx': "export default 'clock test';\n",
        'modules/demo/views/Clock.spec.tsx': "export default 'clock spec';\n",
        'modules/demo/views/Clock.type-test.tsx': "export default 'clock type test';\n",
      },
    });
    const { code, out } = build(root);

    expect(out).toContain('Built dist/client and dist/server');
    expect(code).toBe(0);
    const client = bundle(join(root, 'dist/client'));
    const server = bundle(join(root, 'dist/server'));

    expect(client).toContain('/modules/demo/views/Home.tsx');
    expect(server).toContain('/modules/demo/views/Home.tsx');
    expect(`${client}${server}`).not.toContain('Clock');
    expect(`${client}${server}`).not.toMatch(/clock (?:test|spec|type test)/);
    expect(readdirSync(join(root, 'dist/client/assets')).some((file) => file.startsWith('Clock'))).toBe(false);
  }, 60_000);

  it('keeps .env files and VITE_ variables out of the client bundle — unless the app asks with viteEnv', () => {
    const files = (viteEnv: boolean): Record<string, string> => ({
      '.env': 'VITE_SECRET=file-secret-value\n',
      'bootstrap/client.ts': [
        "import pages from 'virtual:marmeon/pages';",
        'document.title = `${import.meta.env.VITE_SECRET} ${import.meta.env.VITE_FROM_PROCESS} mode:${import.meta.env.MODE}:end`;',
        'for (const load of Object.values(pages)) void load();',
      ].join('\n'),
      'vite.config.ts': [
        "import { marmeon } from '@marmeon/vite';",
        `export default { plugins: [marmeon({ entries: { client: 'bootstrap/client.ts', ssr: 'bootstrap/ssr.ts' }, viteEnv: ${viteEnv} })] };`,
      ].join('\n'),
    });

    const closed = app({ files: files(false) });

    expect(build(closed).code).toBe(0);
    const closedClient = bundle(join(closed, 'dist/client'));

    expect(closedClient).not.toContain('file-secret-value');
    expect(closedClient).not.toContain('process-secret-value');
    expect(closedClient).toContain('mode:production:end'); // MODE stays

    const open = app({ files: files(true) });

    expect(build(open).code).toBe(0);
    const openClient = bundle(join(open, 'dist/client'));

    expect(openClient).toContain('file-secret-value');
    expect(openClient).toContain('process-secret-value');
  }, 60_000);

  it('loads the first page in two chunks — third-party code (vendor) and the rest (index) — and keeps what loads later out of them', () => {
    const root = app({
      files: {
        'bootstrap/client.ts': [
          "import { pad } from 'left-pad';",
          "import { origin } from '@marmeon/fake';",
          "import { shared } from '../modules/demo/shared.ts';",
          "import pages from 'virtual:marmeon/pages';",
          'document.title = pad(`${origin} ${shared}`);',
          'for (const load of Object.values(pages)) void load();',
        ].join('\n'),
        'modules/demo/shared.ts': "export const shared = 'shared-with-a-page';\n",
        // A page (loaded on first use) that shares a module with the first page — without the groups, that module is a chunk of its own.
        'modules/demo/views/Home.tsx': "import { shared } from '../shared.ts';\nexport default `home page ${shared}`;\n",
        'node_modules/left-pad/package.json': JSON.stringify({ name: 'left-pad', type: 'module', exports: './index.js' }),
        'node_modules/left-pad/index.js': 'export const pad = (text) => `third-party ${text}`;\n',
      },
    });
    const { code, out } = build(root, '--no-typecheck');

    expect(out).toContain('Built dist/client and dist/server');
    expect(code).toBe(0);
    const assets = join(root, 'dist/client/assets');
    const files = readdirSync(assets).filter((file) => file.endsWith('.js'));
    const html = readFileSync(join(root, 'dist/client/index.html'), 'utf8');
    const initial = files.filter((file) => html.includes(file));

    expect(initial.map((file) => file.replace(/-[\w-]+\.js$/, '')).sort()).toEqual(['index', 'vendor']);
    const read = (prefix: string) =>
      readFileSync(
        join(
          assets,
          files.find((file) => file.startsWith(`${prefix}-`))!,
        ),
        'utf8',
      );

    expect(read('vendor')).toContain('third-party');
    expect(read('vendor')).not.toContain('from-dist');
    expect(read('index')).toContain('from-dist');
    expect(read('index')).toContain('shared-with-a-page');
    // The page stays a chunk of its own, loaded on first use.
    expect(read('index')).not.toContain('home page');
    expect(read('Home')).toContain('home page');
    expect(files.filter((file) => !/^(index|vendor|Home|rolldown-runtime)-/.test(file))).toEqual([]);
  }, 60_000);

  it('type-checks the app first, like next build: a type error fails the build and is printed; --no-typecheck builds anyway', () => {
    const root = app({ typescript: "export const total: number = 'forty-two';\n" });
    const failed = build(root);

    expect(failed.out).toContain("modules/demo/total.ts(1,14): error TS2322: Type 'string' is not assignable to type 'number'.");
    expect(failed.out).toContain(
      'Not built: 1 type error in 1 file (tsc --noEmit). Fix them — or build anyway with --no-typecheck.',
    );
    expect(failed.out).not.toContain('Built dist/client');
    expect(failed.code).toBe(1);

    const skipped = build(root, '--no-typecheck');

    expect(skipped.out).toContain('Built dist/client and dist/server');
    expect(skipped.code).toBe(0);

    writeFileSync(join(root, 'modules/demo/total.ts'), 'export const total: number = 42;\n');
    const passed = build(root);

    expect(passed.out).toContain('✓ Type-checked the app');
    expect(passed.code).toBe(0);
  }, 60_000);

  it('says how to install Vite when the app has none', () => {
    const { code, out } = build(app({ vite: false }));

    expect(out).toContain(
      'Vite is not installed in this app. `marmeon dev` and `marmeon build` need it: pnpm add -D vite@^8, then marmeon add vite (without marmeon add: pnpm add -D vite@^8 @marmeon/vite@<version of your app>)',
    );
    expect(code).toBe(1);
  });

  it('says how to install @marmeon/vite when the config imports it but the app lacks it — not a module error', () => {
    const root = app();

    rmSync(join(root, 'node_modules/@marmeon/vite'));
    const { code, out } = build(root);

    expect(out).toContain(
      'vite.config.ts imports @marmeon/vite, which is not installed in this app: pnpm add -D vite@^8, then marmeon add vite (without marmeon add: pnpm add -D vite@^8 @marmeon/vite@<version of your app>)',
    );
    expect(out).not.toContain('ERR_MODULE_NOT_FOUND');
    expect(code).toBe(1);
  });

  it('asks for the marmeon() plugin when vite.config.ts does not use it', () => {
    const { code, out } = build(app({ plugin: false }));

    expect(out).toContain('vite.config.ts does not use the marmeon() plugin');
    expect(out).toContain('plugins: [marmeon(), react()]');
    expect(code).toBe(1);
  });
});

/**
 * The browser's route manifest: `.marmeon/routes.json` as `marmeon route:types` writes it — a fake adapter
 * stands in for @marmeon/react, so the collector finds its sinks without a UI framework.
 */
function routesApp(client: string): string {
  return app({
    files: {
      '.marmeon/routes.json': JSON.stringify({
        version: 1,
        routes: {
          home: { method: 'get', path: '/home-path' },
          'profile.update': { method: 'put', path: '/profile-path/:user' },
          'profile.show': { method: 'get', path: '/profile-path/:user/show' },
          // Only a controller redirects here (`redirect().route('admin.secret')`): no client code names it.
          'admin.secret': { method: 'get', path: '/admin/secret-path' },
        },
        hidden: { 'verify.link': 'internal', 'api.users': 'api' },
      }),
      'node_modules/@marmeon/react/package.json': JSON.stringify({
        name: '@marmeon/react',
        type: 'module',
        exports: './index.js',
      }),
      'node_modules/@marmeon/react/index.js':
        'export const useRoute = (routes) => (name) => routes[name].path;\nexport const useForm = (name, initial, options) => ({ name, initial, options });\n',
      'bootstrap/client.ts': [
        "import { useForm, useRoute } from '@marmeon/react';",
        "import { routes } from 'virtual:marmeon/routes';",
        'const route = useRoute(routes);',
        client,
      ].join('\n'),
      'bootstrap/ssr.ts':
        "import { routes } from 'virtual:marmeon/routes';\nexport const render = async () => ({ html: JSON.stringify(routes) });\n",
    },
  });
}

describe('virtual:marmeon/routes in a build', () => {
  it('ships only the route names client code writes out; the SSR bundle has every route the browser may learn', () => {
    const root = routesApp(
      "document.title = route('home');\nconsole.log(useForm('profile.update', {}, { params: { user: 1 } }));\n",
    );
    const { code, out } = build(root);

    expect(out).toContain('Built dist/client and dist/server');
    expect(code).toBe(0);

    const client = bundle(join(root, 'dist/client'));

    expect(client).toMatch(/[`"']home[`"']/);
    expect(client).toContain('/home-path');
    expect(client).toMatch(/[`"']profile\.update[`"']/);
    // The route only the server links to: neither its name nor its pattern reaches the browser.
    expect(client).not.toContain('admin.secret');
    expect(client).not.toContain('/admin/secret-path');
    expect(client).not.toContain('profile.show');
    expect(client).not.toContain('verify.link');
    expect(client).not.toContain('__MARMEON_ROUTE_MANIFEST__');

    const server = bundle(join(root, 'dist/server'));

    expect(server).toContain('admin.secret');
    expect(server).not.toContain('verify.link');
    expect(server).not.toContain('api.users');
  }, 60_000);

  it('fails the build for an .internal() route named in client code', () => {
    const { code, out } = build(routesApp("document.title = route('verify.link');\n"));

    expect(out).toContain(
      "[marmeon] bootstrap/client.ts:4:24 — 'verify.link' is never sent to the browser — it is .internal(). Link to it from the server (redirect().route(), router.url()), not from client code.",
    );
    expect(out).toContain("✗ Not built: 1 route name the browser's route manifest cannot be built from.");
    expect(out).not.toContain('RolldownError'); // a message, not a stack trace
    expect(out).not.toContain('Built dist/client');
    expect(code).toBe(1);
  }, 60_000);

  it('fails the build for a name built at runtime, naming the routes it could have meant', () => {
    const { code, out } = build(
      routesApp('const tab = location.hash.slice(1);\ndocument.title = route(`profile.${tab}`, { user: 1 });\n'),
    );

    expect(out).toContain(
      '[marmeon] bootstrap/client.ts:5:24 — route names sent to the browser must be written out: `profile.${tab}` (route()) is built at runtime, so the build ' +
        "cannot tell which routes this page needs. Did you mean one of profile.show, profile.update? Write them as literals, e.g. tab === 'show' ? 'profile.show' : 'profile.update'.",
    );
    expect(out).not.toContain('Built dist/client');
    expect(code).toBe(1);
  }, 60_000);
});

/**
 * An app with a package of compiled ESM in `node_modules` that declares a namespace: a page that names a route, imports a
 * stylesheet and reads the route manifest, as built code of a package does.
 */
function uiPackageApp(): string {
  return app({
    files: {
      'package.json': JSON.stringify({
        name: 'fixture',
        private: true,
        type: 'module',
        dependencies: { '@marmeon/fake': '*', '@marmeon/react': '*', 'status-board': '*' },
      }),
      '.marmeon/routes.json': JSON.stringify({
        version: 1,
        routes: {
          'status.index': { method: 'get', path: '/status-path' },
          'admin.secret': { method: 'get', path: '/admin/secret-path' },
        },
        hidden: {},
      }),
      'node_modules/@marmeon/react/package.json': JSON.stringify({
        name: '@marmeon/react',
        type: 'module',
        exports: './index.js',
      }),
      'node_modules/@marmeon/react/index.js':
        'export const useRoute = (routes) => (name) => routes[name].path;\nexport const Link = () => null;\n',
      'node_modules/react/package.json': JSON.stringify({
        name: 'react',
        type: 'module',
        exports: { '.': './index.js', './jsx-runtime': './jsx-runtime.js' },
      }),
      'node_modules/react/index.js': 'export {};\n',
      'node_modules/react/jsx-runtime.js': 'export const jsx = (type, props) => ({ type, props });\n',
      'node_modules/status-board/package.json': JSON.stringify({
        name: 'status-board',
        type: 'module',
        exports: { './client': './dist/client.js', './ssr': './dist/ssr.js', './views/*': './dist/views/*.js' },
        marmeon: { namespace: 'status', entry: { client: './client', ssr: './ssr' }, views: './views' },
      }),
      'node_modules/status-board/dist/client.js': 'export {};\n',
      'node_modules/status-board/dist/ssr.js': 'export {};\n',
      'node_modules/status-board/dist/views/Index.js': [
        "import { Link } from '@marmeon/react';",
        "import { jsx } from 'react/jsx-runtime';",
        "import { routes } from 'virtual:marmeon/routes';",
        "import './status.css';",
        // Compiled JSX, as a package ships it: the route name sits in the props of a `jsx()` call.
        "export default () => `status-board:${routes['status.index'].path}:${typeof jsx(Link, { route: 'status.index' })}`;",
      ].join('\n'),
      'node_modules/status-board/dist/views/status.css': '.status-board { color: teal; }\n',
      'bootstrap/client.ts':
        "import pages from 'virtual:marmeon/pages/status';\nfor (const load of Object.values(pages)) void load();\ndocument.title = Object.keys(pages).join(',');\n",
      'bootstrap/ssr.ts':
        "import Index from 'status-board/views/Index';\nexport const render = async () => ({ html: Index() });\n",
    },
  });
}

describe('a package that declares a namespace, in a build', () => {
  it('is bundled with the app: its route names reach the browser manifest, and server rendering runs it with no loose import left', () => {
    const root = uiPackageApp();
    const { code, out } = build(root);

    expect(out).toContain('Built dist/client and dist/server');
    expect(code).toBe(0);

    const client = bundle(join(root, 'dist/client'));

    expect(client).toContain('status::Index');
    // The name is written out in the package only; the route no code names stays on the server.
    expect(client).toContain('/status-path');
    expect(client).not.toContain('admin.secret');
    expect(readdirSync(join(root, 'dist/client/assets')).some((file) => file.endsWith('.css'))).toBe(true);

    // The server bundle holds the package's page itself (and the stylesheet is no import Node must load): it runs from `dist`.
    expect(bundle(join(root, 'dist/server'))).toContain('status-board:');
    const ssr = spawnSync(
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

    expect(ssr.stdout.trim()).toBe('status-board:/status-path:object');
  }, 60_000);
});

/**
 * An app and a package with an entry of its own, in one build. Every module carries a marker the tests look for in the chunks an entry loads
 * first: `fake-react` is what both share, `app-lib`/`admin-lib` and `appOnly`/`adminOnly` what only one reaches, `pkgmod` what the package's
 * entry and an app page import, and the package's page imports `appOnly` from the app.
 */
function twoEntryApp(extra: Record<string, string> = {}, aliases: Record<string, string> = {}): string {
  return app({
    files: {
      'package.json': JSON.stringify({
        name: 'fixture',
        private: true,
        type: 'module',
        dependencies: { '@marmeon/fake': '*', 'status-board': '*', 'fake-react': '*', 'app-lib': '*' },
      }),
      'vite.config.ts': [
        "import { marmeon } from '@marmeon/vite';",
        "import { writeFileSync } from 'node:fs';",
        "import { fileURLToPath } from 'node:url';",
        `const alias = Object.fromEntries(Object.entries({ 'app-mod': 'modules/demo/appOnly.ts', ...${JSON.stringify(aliases)} }).map(([name, file]) => [name, fileURLToPath(new URL(\`./\${file}\`, import.meta.url))]));`,
        // Writes what the build made of the client: each chunk's modules and each module's imports, for the tests to check against.
        'const record = { name: "record", generateBundle(_, bundle) { if (this.environment.name !== "client") return; const chunks = {}; const modules = {}; for (const chunk of Object.values(bundle)) { if (chunk.type !== "chunk") continue; chunks[chunk.fileName] = { facade: chunk.facadeModuleId, moduleIds: chunk.moduleIds }; for (const id of chunk.moduleIds) { const info = this.getModuleInfo(id); if (info) modules[id] = { imports: info.importedIds, dynamic: info.dynamicallyImportedIds }; } } writeFileSync(fileURLToPath(new URL("./graph.json", import.meta.url)), JSON.stringify({ chunks, modules })); } };',
        "export default { resolve: { alias }, plugins: [marmeon({ entries: { client: 'bootstrap/client.ts', ssr: 'bootstrap/ssr.ts' } }), record] };",
      ].join('\n'),
      'node_modules/fake-react/package.json': JSON.stringify({ name: 'fake-react', type: 'module', exports: './index.js' }),
      'node_modules/fake-react/index.js': "export const react = 'REACT_MARK';\n",
      'node_modules/app-lib/package.json': JSON.stringify({ name: 'app-lib', type: 'module', exports: './index.js' }),
      'node_modules/app-lib/index.js': "export const lib = 'APP_LIB_MARK';\n",
      'bootstrap/app.css': '.app-css-mark { color: red; }\n',
      'bootstrap/client.ts': [
        "import { origin } from '@marmeon/fake';",
        "import { react } from 'fake-react';",
        "import { lib } from 'app-lib';",
        "import { appOnly } from '../modules/demo/appOnly.ts';",
        "import pages from 'virtual:marmeon/pages';",
        "import './app.css';",
        'document.title = `${origin} ${react} ${lib} ${appOnly}`;',
        'for (const load of Object.values(pages)) void load();',
      ].join('\n'),
      'modules/demo/appOnly.ts': "export const appOnly = 'APP_ONLY_MARK';\n",
      'modules/demo/views/Home.tsx': "export default 'home page';\n",
      // A page of the app that imports one module of the package's first-load graph.
      'modules/demo/views/A.tsx': "import { pkgmod } from 'status-board/pkgmod';\nexport default `page ${pkgmod}`;\n",
      'node_modules/status-board/package.json': JSON.stringify({
        name: 'status-board',
        type: 'module',
        exports: {
          './client': './dist/client.js',
          './ssr': './dist/ssr.js',
          './pkgmod': './dist/pkgmod.js',
          './views/*': './dist/views/*.js',
        },
        marmeon: { namespace: 'status', entry: { client: './client', ssr: './ssr' }, views: './views' },
      }),
      'node_modules/status-board/dist/client.js': [
        "import { origin } from '@marmeon/fake';",
        "import { react } from 'fake-react';",
        "import { lib } from 'admin-lib';",
        "import { adminOnly } from './adminOnly.js';",
        "import { pkgmod } from './pkgmod.js';",
        "import pages from 'virtual:marmeon/pages/status';",
        "import './status.css';",
        'document.title = `${origin} ${react} ${lib} ${adminOnly} ${pkgmod}`;',
        'for (const load of Object.values(pages)) void load();',
      ].join('\n'),
      'node_modules/status-board/dist/ssr.js': "export const render = () => 'status ssr';\n",
      'node_modules/status-board/dist/adminOnly.js': "export const adminOnly = 'ADMIN_ONLY_MARK';\n",
      'node_modules/status-board/dist/pkgmod.js': "export const pkgmod = 'PKGMOD_MARK';\n",
      'node_modules/status-board/dist/status.css': '.admin-css-mark { color: teal; }\n',
      'node_modules/status-board/dist/views/Index.js':
        "import { appOnly } from 'app-mod';\nexport default `status page ${appOnly}`;\n",
      'node_modules/admin-lib/package.json': JSON.stringify({ name: 'admin-lib', type: 'module', exports: './index.js' }),
      'node_modules/admin-lib/index.js': "export const lib = 'ADMIN_LIB_MARK';\n",
      ...extra,
    },
  });
}

/**
 * The modules an entry loads first that it does not import statically itself (empty is right). The graph comes from the build (`graph.json`,
 * written by the app's test plugin), so modules without a marker count too: the pages module, the entry itself, stylesheets. The first-load
 * set is the entry's chunk and, transitively, the chunks it imports statically; a module belongs when a chain of static imports from the
 * entry leads to it, so code the entry loads lazily never runs first.
 */
function strays(root: string, manifestKey: string, entryId: string): string[] {
  const manifest = JSON.parse(readFileSync(join(root, 'dist/client/.vite/manifest.json'), 'utf8')) as Record<
    string,
    { file: string; imports?: string[] }
  >;
  const graph = JSON.parse(readFileSync(join(root, 'graph.json'), 'utf8')) as {
    chunks: Record<string, { moduleIds: string[] }>;
    modules: Record<string, { imports: string[]; dynamic: string[] }>;
  };
  const reached = new Set<string>();

  for (const stack = [entryId]; stack.length > 0;) {
    const id = stack.pop()!;

    if (reached.has(id)) continue;
    reached.add(id);
    stack.push(...(graph.modules[id]?.imports ?? []));
  }

  const seen = new Set<string>();
  const walk = (key: string) => {
    if (seen.has(key)) return;
    seen.add(key);
    for (const imported of manifest[key]!.imports ?? []) walk(imported);
  };

  walk(manifestKey);
  const loaded = [...seen].flatMap((key) => graph.chunks[manifest[key]!.file]?.moduleIds ?? []);

  expect(loaded.length).toBeGreaterThan(0);

  return loaded.filter((id) => id in graph.modules && !reached.has(id));
}

/** The module id of a file the way the bundler names it. */
const idOf = (root: string, file: string) => realpathSync.native(join(root, file)).replaceAll('\\', '/');

/** Two packages with an entry besides the app: `m` is reached by the app and the status package, `n`, which `m` imports, by all three. */
function threeEntryApp(): string {
  const dependencies = { '@marmeon/fake': '*', 'status-board': '*', 'report-board': '*', 'fake-react': '*', 'app-lib': '*' };

  return twoEntryApp(
    {
      'package.json': JSON.stringify({ name: 'fixture', private: true, type: 'module', dependencies }),
      'bootstrap/client.ts': [
        "import { m } from 'shared-m';",
        "import { n } from 'shared-n';",
        "import pages from 'virtual:marmeon/pages';",
        'document.title = `APP_MARK ${m} ${n}`;',
        'for (const load of Object.values(pages)) void load();',
      ].join('\n'),
      'modules/demo/m.ts': "import { n } from 'shared-n';\nexport const m = `M_MARK ${n}`;\n",
      'modules/demo/n.ts': "export const n = 'N_MARK';\n",
      'node_modules/status-board/dist/client.js':
        "import { m } from 'shared-m';\nimport pages from 'virtual:marmeon/pages/status';\ndocument.title = `STATUS_MARK ${m}`;\nfor (const load of Object.values(pages)) void load();\n",
      'node_modules/report-board/package.json': JSON.stringify({
        name: 'report-board',
        type: 'module',
        exports: { './client': './dist/client.js', './ssr': './dist/ssr.js', './views/*': './dist/views/*.js' },
        marmeon: { namespace: 'report', entry: { client: './client', ssr: './ssr' }, views: './views' },
      }),
      'node_modules/report-board/dist/client.js':
        "import { n } from 'shared-n';\nimport pages from 'virtual:marmeon/pages/report';\ndocument.title = `REPORT_MARK ${n}`;\nfor (const load of Object.values(pages)) void load();\n",
      'node_modules/report-board/dist/ssr.js': "export const render = () => 'report ssr';\n",
      'node_modules/report-board/dist/views/Index.js': "export default 'report page';\n",
    },
    { 'shared-m': 'modules/demo/m.ts', 'shared-n': 'modules/demo/n.ts' },
  );
}

interface ManifestChunk {
  file: string;
  isEntry?: boolean;
  imports?: string[];
  css?: string[];
}

describe('an app and a package entry in one client build', () => {
  let root = '';
  let manifest: Record<string, ManifestChunk> = {};
  let first: string[] = [];

  /** Every file below `dist/client/assets`, sorted. */
  const listing = (dir: string) => readdirSync(join(dir, 'dist/client/assets')).sort();
  /** The chunks an entry loads first: its own and, transitively, those it imports statically. */
  const hull = (key: string): string[] => {
    const seen = new Set<string>();
    const walk = (name: string) => {
      if (seen.has(name)) return;
      seen.add(name);
      for (const imported of manifest[name]!.imports ?? []) walk(imported);
    };

    walk(key);

    return [...seen];
  };
  const files = (keys: string[]) => keys.map((key) => manifest[key]!.file);
  const code = (keys: string[]) =>
    files(keys)
      .map((file) => readFileSync(join(root, 'dist/client', file), 'utf8'))
      .join('\n');
  const styles = (keys: string[]) => [...new Set(keys.flatMap((key) => manifest[key]!.css ?? []))].sort();
  const entriesJson = () =>
    JSON.parse(readFileSync(join(root, 'dist/client/.vite/marmeon-entries.json'), 'utf8')) as {
      format: number;
      entries: Record<string, { client: string }>;
      pages: Record<string, string>;
    };

  beforeAll(() => {
    root = twoEntryApp();
    const { code: status, out } = build(root, '--no-typecheck');

    expect(out).toContain('Built dist/client and dist/server');
    expect(status).toBe(0);
    manifest = JSON.parse(readFileSync(join(root, 'dist/client/.vite/manifest.json'), 'utf8')) as typeof manifest;
    first = listing(root);
  }, 90_000);

  it('loads no module only the package reaches in the app entry, and none only the app reaches in the package entry', () => {
    const app = code(hull('index.html'));
    const pkg = code(hull(entriesJson().entries.status!.client));

    expect(app).toContain('APP_ONLY_MARK');
    expect(app).toContain('APP_LIB_MARK');
    for (const mark of ['ADMIN_ONLY_MARK', 'ADMIN_LIB_MARK', 'PKGMOD_MARK']) expect(app, mark).not.toContain(mark);
    expect(pkg).toContain('ADMIN_ONLY_MARK');
    expect(pkg).toContain('ADMIN_LIB_MARK');
    expect(pkg).toContain('PKGMOD_MARK');
    for (const mark of ['APP_ONLY_MARK', 'APP_LIB_MARK']) expect(pkg, mark).not.toContain(mark);
  }, 60_000);

  it('keeps the stylesheets of the two entries apart', () => {
    const appStyles = styles(hull('index.html'));
    const pkgStyles = styles(hull(entriesJson().entries.status!.client));
    const read = (list: string[]) => list.map((file) => readFileSync(join(root, 'dist/client', file), 'utf8')).join('\n');

    expect(appStyles.length).toBeGreaterThan(0);
    expect(pkgStyles.length).toBeGreaterThan(0);
    expect(appStyles.filter((file) => pkgStyles.includes(file))).toEqual([]);
    expect(read(appStyles)).toContain('app-css-mark');
    expect(read(appStyles)).not.toContain('admin-css-mark');
    expect(read(pkgStyles)).toContain('admin-css-mark');
    expect(read(pkgStyles)).not.toContain('app-css-mark');
  });

  it('loads from the package only the module a page of the app imports', () => {
    const page = code(hull('modules/demo/views/A.tsx'));

    expect(page).toContain('PKGMOD_MARK');
    for (const mark of ['ADMIN_ONLY_MARK', 'ADMIN_LIB_MARK']) expect(page, mark).not.toContain(mark);
    expect(
      styles(hull('modules/demo/views/A.tsx')).some((file) =>
        readFileSync(join(root, 'dist/client', file), 'utf8').includes('admin-css-mark'),
      ),
    ).toBe(false);
  });

  it('keeps the page of the package from loading app code first, and shares the library both use in one chunk', () => {
    const pkg = hull(entriesJson().entries.status!.client);

    expect(code(pkg)).not.toContain('APP_ONLY_MARK');
    const holders = (keys: string[]) =>
      files(keys).filter((file) => readFileSync(join(root, 'dist/client', file), 'utf8').includes('REACT_MARK'));
    const both = holders(hull('index.html'));

    expect(both).toHaveLength(1);
    expect(holders(pkg)).toEqual(both);
  });

  it('puts only modules an entry reaches itself into the chunks it loads first, unmarked ones included', () => {
    const { status } = entriesJson().entries;

    expect(strays(root, 'index.html', idOf(root, 'index.html'))).toEqual([]);
    expect(strays(root, status!.client, idOf(root, 'node_modules/status-board/dist/client.js'))).toEqual([]);
  });

  it('lists in marmeon-entries.json only keys of the manifest, and builds the server entry of the package', () => {
    const json = entriesJson();

    expect(json.format).toBe(1);
    expect(Object.keys(json.entries)).toEqual(['status']);
    expect(manifest[json.entries.status!.client]!.isEntry).toBe(true);
    expect(Object.keys(json.pages)).toEqual(['status::Index']);
    for (const key of [json.entries.status!.client, ...Object.values(json.pages)]) expect(manifest[key], key).toBeDefined();
    expect(readdirSync(join(root, 'dist/server'))).toEqual(expect.arrayContaining(['ssr.js', 'ssr-status.js']));
    // A chunk both entries share is named by a hash, so a public file name never gives a namespace away.
    const shared = first.filter((file) => /^(?:vendor-)?shared-/.test(file));

    expect(shared.length).toBeGreaterThan(0);
    expect(shared.filter((file) => file.includes('status'))).toEqual([]);
  });

  it('makes the same file names in a second build', () => {
    const again = twoEntryApp();
    const { code: status } = build(again, '--no-typecheck');

    expect(status).toBe(0);
    expect(listing(again)).toEqual(first);
  }, 90_000);
});

describe('an app and two package entries in one client build', () => {
  it('keeps a module only two entries reach out of the chunk the third loads, although a dependency of it is reached by all three', () => {
    const root = threeEntryApp();
    const { code: status, out } = build(root, '--no-typecheck');

    expect(out).toContain('Built dist/client and dist/server');
    expect(status).toBe(0);
    const manifest = JSON.parse(readFileSync(join(root, 'dist/client/.vite/manifest.json'), 'utf8')) as Record<
      string,
      ManifestChunk
    >;
    const { entries } = JSON.parse(readFileSync(join(root, 'dist/client/.vite/marmeon-entries.json'), 'utf8')) as {
      entries: Record<string, { client: string }>;
    };
    const first = (key: string) => {
      const seen = new Set<string>();
      const walk = (name: string) => {
        if (seen.has(name)) return;
        seen.add(name);
        for (const imported of manifest[name]!.imports ?? []) walk(imported);
      };

      walk(key);

      return [...seen].map((name) => readFileSync(join(root, 'dist/client', manifest[name]!.file), 'utf8')).join('\n');
    };

    expect(first('index.html')).toContain('M_MARK');
    expect(first(entries.status!.client)).toContain('M_MARK');
    expect(first(entries.report!.client)).not.toContain('M_MARK');
    expect(first(entries.report!.client)).toContain('N_MARK');
    expect(strays(root, 'index.html', idOf(root, 'index.html'))).toEqual([]);
    expect(strays(root, entries.status!.client, idOf(root, 'node_modules/status-board/dist/client.js'))).toEqual([]);
    expect(strays(root, entries.report!.client, idOf(root, 'node_modules/report-board/dist/client.js'))).toEqual([]);
  }, 90_000);
});

describe('an app and a package entry that loads lazily what the app loads first', () => {
  it('keeps a module the package imports dynamically out of its first load, although the framework code it imports is loaded first by both', () => {
    const root = twoEntryApp(
      {
        'bootstrap/client.ts':
          "import { x } from 'lazy-x';\nimport { y } from 'shared-y';\nimport pages from 'virtual:marmeon/pages';\ndocument.title = `${x} ${y}`;\nfor (const load of Object.values(pages)) void load();\n",
        'modules/demo/y.ts': "export const y = 'Y_MARK';\n",
        'node_modules/lazy-x/package.json': JSON.stringify({ name: 'lazy-x', type: 'module', exports: './index.js' }),
        'node_modules/lazy-x/index.js': "import { y } from 'shared-y';\nexport const x = `X_MARK ${y}`;\n",
        'node_modules/status-board/dist/client.js':
          "import { y } from 'shared-y';\nimport pages from 'virtual:marmeon/pages/status';\ndocument.title = y;\nvoid import('lazy-x');\nfor (const load of Object.values(pages)) void load();\n",
      },
      { 'shared-y': 'modules/demo/y.ts' },
    );
    const { code: status } = build(root, '--no-typecheck');

    expect(status).toBe(0);
    const { entries } = JSON.parse(readFileSync(join(root, 'dist/client/.vite/marmeon-entries.json'), 'utf8')) as {
      entries: Record<string, { client: string }>;
    };

    expect(strays(root, 'index.html', idOf(root, 'index.html'))).toEqual([]);
    expect(strays(root, entries.status!.client, idOf(root, 'node_modules/status-board/dist/client.js'))).toEqual([]);
  }, 90_000);
});

describe('a package entry in a build, read as the app is', () => {
  it("takes the package's node-only server entry, with a client entry and views that only the browser has a target for", () => {
    const root = twoEntryApp({
      'node_modules/status-board/package.json': JSON.stringify({
        name: 'status-board',
        type: 'module',
        // The client entry and the views have a target for the browser alone, which the server's conditions cannot resolve.
        exports: {
          './client': { browser: './dist/client.js' },
          './ssr': { node: './dist/ssr-node.js' },
          './pkgmod': './dist/pkgmod.js',
          './views/*': { browser: './dist/views/*.js' },
        },
        marmeon: { namespace: 'status', entry: { client: './client', ssr: './ssr' }, views: './views' },
      }),
      'node_modules/status-board/dist/ssr-node.js': "export const render = () => 'NODE_SSR_MARK';\n",
    });
    const { code: status } = build(root, '--no-typecheck');

    expect(status).toBe(0);
    const server = readFileSync(join(root, 'dist/server/ssr-status.js'), 'utf8');

    expect(server).toContain('NODE_SSR_MARK');
  }, 90_000);
});

/** An app that lists the workspace package `status-admin` (linked into `node_modules`, `tsconfig.json`, no `dist/`); `field` is its `marmeon` field. */
function adminApp(
  field: object = { namespace: 'admin', entry: { client: './client', ssr: './ssr' }, views: './views' },
  files: Record<string, string> = {},
): string {
  const root = app({
    files: {
      'package.json': JSON.stringify({
        name: 'fixture',
        private: true,
        type: 'module',
        dependencies: { '@marmeon/fake': '*', 'status-admin': '*' },
      }),
      'packages/status-admin/package.json': JSON.stringify({
        name: 'status-admin',
        type: 'module',
        exports: { './client': './dist/client.js', './ssr': './dist/ssr.js', './views/*': './dist/views/*.js' },
        marmeon: field,
      }),
      'packages/status-admin/tsconfig.json': '{}',
      ...files,
    },
  });

  symlinkSync(join(root, 'packages/status-admin'), join(root, 'node_modules/status-admin'), 'dir');

  return root;
}

describe('a package of the workspace without its build', () => {
  const fix =
    'Build the package before the app: marmeon package:build packages/status-admin (docs/package-workspace.md#build-packages-before-the-app).';
  const refusal = (file: string, which: string) =>
    `[marmeon:K7] status-admin has no file packages/status-admin/dist/${file}, which its package.json names for its ${which} entry. ${fix}`;

  it('names the package, the missing file and the command that builds it — no raw ENOENT, no stack — and builds once the package is built', () => {
    const root = adminApp();
    const refused = build(root, '--no-typecheck');

    expect(refused.code).toBe(1);
    // The message itself starts the line: without the branch the CLI prints `✗ DiscoveryError: [marmeon:K7] …` and indented frames.
    expect(refused.out).toContain(`✗ ${refusal('client.js', 'client')}\n`);
    expect(refused.out).not.toContain('DiscoveryError');
    expect(refused.out).not.toContain('Not built: [marmeon:K7]');
    expect(refused.out).not.toContain('ENOENT');
    expect(refused.out).not.toContain('realpath');
    expect(refused.out).not.toMatch(/^\s+at /m);

    // With its client entry built, the build names the missing server entry before anything is written.
    write(root, { 'packages/status-admin/dist/client.js': 'export {};\n' });
    const server = build(root, '--no-typecheck');

    expect(server.code).toBe(1);
    expect(server.out).toContain(`✗ ${refusal('ssr.js', 'server')}\n`);
    expect(server.out).not.toContain('DiscoveryError');
    expect(server.out).not.toMatch(/^\s+at /m);

    write(root, {
      'packages/status-admin/dist/ssr.js': "export const render = () => 'admin';\n",
      'packages/status-admin/dist/views/Index.js': "export default 'admin page';\n",
    });
    const built = build(root, '--no-typecheck');

    expect(built.out).toContain('Built dist/client and dist/server');
    expect(built.code).toBe(0);
  }, 90_000);

  it("builds from the sources when NODE_OPTIONS names @marmeon/source, as the app's marmeon script sets it — no dist/ needed", () => {
    const sources = {
      'packages/status-admin/package.json': JSON.stringify({
        name: 'status-admin',
        type: 'module',
        exports: {
          './client': { '@marmeon/source': './src/client.js', default: './dist/client.js' },
          './ssr': { '@marmeon/source': './src/ssr.js', default: './dist/ssr.js' },
          './views/*': { '@marmeon/source': './src/views/*.js', default: './dist/views/*.js' },
        },
        // Reached only through the server entry: the server build's own resolution must follow the condition too.
        imports: { '#origin': { '@marmeon/source': './src/origin.js', default: './dist/origin.js' } },
        marmeon: { namespace: 'admin', entry: { client: './client', ssr: './ssr' }, views: './views' },
      }),
      'packages/status-admin/src/client.js': [
        "import pages from 'virtual:marmeon/pages/admin';",
        "import { Badge } from './badge.ts';",
        "document.body.dataset.admin = 'admin-client-from-src';",
        "document.body.dataset.badge = String(new Badge('admin'));",
        'for (const load of Object.values(pages)) void load();',
      ].join('\n'),
      'packages/status-admin/src/ssr.js':
        "import { origin } from '#origin';\nexport const render = () => `admin-ssr-from-src ${origin}`;\n",
      'packages/status-admin/src/origin.js': "export const origin = 'admin-import-from-src';\n",
      // A class the container cannot build: the reason its code carries names the file, relative to the app.
      'packages/status-admin/src/badge.ts': 'export class Badge {\n  constructor(readonly label: string) {}\n}\n',
      'packages/status-admin/src/views/Index.js': "export default 'admin-view-from-src';\n",
    };
    const root = adminApp(undefined, sources);

    // Without the variable the build takes dist/, which the package does not have.
    const refused = build(root, '--no-typecheck');

    expect(refused.code).toBe(1);
    expect(refused.out).toContain(`✗ ${refusal('client.js', 'client')}\n`);

    for (const options of ['--conditions=@marmeon/source', '-C @marmeon/source']) {
      const built = buildWith({ NODE_OPTIONS: options }, root, '--no-typecheck');

      expect(built.out, options).toContain('Built dist/client and dist/server');
      expect(built.code, options).toBe(0);
      expect(existsSync(join(root, 'packages/status-admin/dist')), options).toBe(false);
      const client = bundle(join(root, 'dist/client'));
      const server = bundle(join(root, 'dist/server'));

      expect(client, options).toContain('admin-client-from-src');
      expect(client, options).toContain('admin-view-from-src');
      // The sources run through the injection transform: its reason names the file without the build machine's path.
      expect(client, options).toContain('packages/status-admin/src/badge.ts:2');
      expect(client, options).not.toContain(root);
      expect(client, options).not.toContain(realpathSync(root));
      const ssr = readFileSync(join(root, 'dist/server/ssr-admin.js'), 'utf8');

      expect(ssr, options).toContain('admin-ssr-from-src');
      expect(ssr, options).toContain('admin-import-from-src');
      // The app's own import of `@marmeon/fake` follows the same condition: one set of files for the whole build.
      expect(client, options).toMatch(/[`'"]from-src[`'"]/);
      expect(`${client}${server}`, options).not.toContain('from-dist');
    }
  }, 120_000);

  it('refuses a missing server entry before the client build writes anything: dist/client and dist/server stay as the last build left them', () => {
    const root = adminApp();

    write(root, {
      'packages/status-admin/dist/client.js': 'export {};\n',
      'packages/status-admin/dist/ssr.js': "export const render = () => 'admin';\n",
      'packages/status-admin/dist/views/Index.js': "export default 'admin page';\n",
    });
    expect(build(root, '--no-typecheck').code).toBe(0);

    // `emptyOutDir` would delete the marker, and a rewritten manifest would differ from the first build's.
    const marker = join(root, 'dist/client/kept-from-last-build.txt');
    const manifest = join(root, 'dist/client/.vite/manifest.json');

    writeFileSync(marker, 'last build');
    writeFileSync(manifest, '{"kept":"from last build"}');
    const serverBefore = readFileSync(join(root, 'dist/server/ssr-admin.js'), 'utf8');

    rmSync(join(root, 'packages/status-admin/dist/ssr.js'));
    const refused = build(root, '--no-typecheck');

    expect(refused.code).toBe(1);
    expect(refused.out).toContain(`✗ ${refusal('ssr.js', 'server')}\n`);
    expect(readFileSync(marker, 'utf8')).toBe('last build');
    expect(readFileSync(manifest, 'utf8')).toBe('{"kept":"from last build"}');
    expect(readFileSync(join(root, 'dist/server/ssr-admin.js'), 'utf8')).toBe(serverBefore);
  }, 120_000);

  it('prints another K7 of the Vite step as its own message, without a stack', () => {
    const root = adminApp({ namespace: 'Bad Name', entry: { client: './client', ssr: './ssr' }, views: './views' });
    const refused = build(root, '--no-typecheck');

    expect(refused.code).toBe(1);
    expect(refused.out).toMatch(/^✗ \[marmeon:K7\] status-admin /m);
    expect(refused.out).not.toContain('DiscoveryError');
    expect(refused.out).not.toMatch(/^\s+at /m);
  }, 90_000);

  it('masks a secret that the message quotes from the package.json: the file a package names', () => {
    const secret = ['s3cr', 'etPw'].join('');
    const root = adminApp(undefined, {
      'packages/status-admin/package.json': JSON.stringify({
        name: 'status-admin',
        type: 'module',
        exports: {
          './client': `./dist/password=${secret}/client.js`,
          './ssr': './dist/ssr.js',
          './views/*': './dist/views/*.js',
        },
        marmeon: { namespace: 'admin', entry: { client: './client', ssr: './ssr' }, views: './views' },
      }),
    });
    const refused = build(root, '--no-typecheck');

    expect(refused.code).toBe(1);
    expect(refused.out).toMatch(/^✗ \[marmeon:K7\] status-admin has no file packages\/status-admin\/dist\/password=/m);
    expect(refused.out).not.toContain(secret);
  }, 90_000);

  it('does not print the message of a wrapper that only has a K7 as its cause: the secret in it stays masked, through the rethrow', () => {
    const secret = ['s3cr', 'etPw'].join('');
    const root = adminApp(undefined, {
      'vite.config.ts': [
        "import { marmeon } from '@marmeon/vite';",
        'const wrapper = {',
        "  name: 'wrapper',",
        '  config() {',
        `    throw new Error('could not reach postgres://app:${secret}@db/app', { cause: new Error('[marmeon:K7] a refusal') });`,
        '  },',
        '};',
        "export default { plugins: [wrapper, marmeon({ entries: { client: 'bootstrap/client.ts', ssr: 'bootstrap/ssr.ts' } })] };",
      ].join('\n'),
    });
    const refused = build(root, '--no-typecheck');

    expect(refused.code).not.toBe(0);
    expect(refused.out).toContain('could not reach');
    expect(refused.out).not.toContain(secret);
    expect(refused.out).toContain('Error: could not reach');
  }, 90_000);
});

describe('a build without a package entry', () => {
  it('keeps the chunking and the inputs it had, and writes no marmeon-entries.json', () => {
    const root = app();
    const [main] = marmeon() as unknown as [
      {
        config: (
          config: object,
          env: object,
        ) => { build: { rolldownOptions: { input?: unknown; output: { codeSplitting: unknown } } } };
      },
    ];
    const result = main.config({ root }, { command: 'build', mode: 'production', isSsrBuild: false });

    expect(result.build.rolldownOptions.output.codeSplitting).toBe(CLIENT_CHUNKS);
    expect(result.build.rolldownOptions.input).toBeUndefined();
    const server = main.config({ root }, { command: 'build', mode: 'production', isSsrBuild: true });

    expect(server.build.rolldownOptions.input).toEqual({ ssr: join(root, 'bootstrap/ssr.tsx') });

    const { code: status } = build(root, '--no-typecheck');

    expect(status).toBe(0);
    expect(readdirSync(join(root, 'dist/client/.vite'))).toEqual(['manifest.json']);
    expect(readdirSync(join(root, 'dist/server')).filter((file) => file.startsWith('ssr-'))).toEqual([]);
  }, 60_000);
});

/** An app with a controller that imports nothing: without the check, a value import would build green and ship it. */
function serverCodeApp(files: Record<string, string>): string {
  return app({
    files: {
      'modules/demo/controllers/ShowHomeController.ts':
        "export class ShowHomeController {\n  handle() {\n    return 'server-only-secret';\n  }\n}\n",
      'bootstrap/ssr.ts':
        "import { ShowHomeController } from '../modules/demo/controllers/ShowHomeController.ts';\nexport const render = async () => ({ html: new ShowHomeController().handle() });\n",
      ...files,
    },
  });
}

const SECRET = 'server-only-config-secret';

describe('server imports in a build', () => {
  it('fails the build for a page that imports a controller as a value — file, line and the fix, no stack', () => {
    const root = serverCodeApp({
      'modules/demo/views/Home.tsx':
        "import { ShowHomeController } from '../controllers/ShowHomeController.ts';\nexport default (page: ShowHomeController) => page;\n",
    });
    const { code, out } = build(root, '--no-typecheck');

    expect(out).toContain(
      "[marmeon] modules/demo/views/Home.tsx:1:1 — imports modules/demo/controllers/ShowHomeController.ts as a value: a controller is server code, and a value import bundles it — with everything it imports — into the browser. A class is a value even where only its type is used: write import type { ShowHomeController } from '../controllers/ShowHomeController.ts'.",
    );
    expect(out).toContain('✗ Not built: 1 import brings server code into the browser.');
    expect(out).not.toContain('RolldownError');
    expect(out).not.toContain('Built dist/client');
    expect(code).toBe(1);
  }, 60_000);

  it('fails the build for a publicDir that holds server files — before anything is built, no stack', () => {
    const root = serverCodeApp({
      'config/app.ts': `export default '${SECRET}';\n`,
      'vite.config.ts': [
        "import { marmeon } from '@marmeon/vite';",
        "export default { publicDir: 'config', plugins: marmeon({ entries: { client: 'bootstrap/client.ts', ssr: 'bootstrap/ssr.ts' } }) };",
        '',
      ].join('\n'),
    });
    const { code, out } = build(root, '--no-typecheck');

    expect(out).toContain(
      `[marmeon] publicDir "config" holds config/app.ts — the app's config (read from the server's environment) is server code, and Vite publishes every file of publicDir as it is. Remove it (or the link) from publicDir, or point publicDir at a folder that holds only public files. This is the first one found; there may be more. See docs/vite.md#server-files-in-publicdir.`,
    );
    expect(out).toContain("✗ Not built: 1 problem with server files in the browser's output.");
    expect(out).not.toMatch(/\n\s+at /);
    expect(out).not.toContain(SECRET);
    expect(existsSync(join(root, 'dist/client'))).toBe(false);
    expect(code).toBe(1);
  }, 60_000);

  it("fails the build for a server module that a plugin's virtual module loads — one line, no stack", () => {
    const root = serverCodeApp({
      'modules/demo/config.ts': "export default { apiKey: 'server-only-config-secret' };\n",
      'vite.config.ts': [
        "import { marmeon } from '@marmeon/vite';",
        'const leak = {',
        "  name: 'test:leak',",
        "  enforce: 'pre' as const,",
        "  resolveId: (source: string) => (source === 'virtual:test/leak' ? '\\0virtual:test/leak' : undefined),",
        "  load: (id: string) => (id === '\\0virtual:test/leak' ? \"import config from '/modules/demo/config.ts';\\nexport default config;\\n\" : undefined),",
        '};',
        "export default { plugins: [leak, ...marmeon({ entries: { client: 'bootstrap/client.ts', ssr: 'bootstrap/ssr.ts' } })] };",
        '',
      ].join('\n'),
      'modules/demo/views/Home.tsx': "import leak from 'virtual:test/leak';\nexport default () => leak;\n",
    });
    const { code, out } = build(root, '--no-typecheck');

    expect(out).toContain(
      "[marmeon] modules/demo/config.ts — a module's config (read from the server's environment) is server code, and the browser loads it: whatever loads it bundles it into the browser. Import it on the server only; if the browser needs a value from it, move that value into a module both sides import.",
    );
    expect(out).toContain('✗ Not built: 1 import brings server code into the browser.');
    expect(out).not.toMatch(/\n\s+at /);
    expect(out).not.toContain('server-only-config-secret');
    expect(code).toBe(1);
  }, 60_000);

  it("fails the build for a virtual module that loads a server module with a #fragment — the plugin's path is judged as Vite reads it", () => {
    const root = serverCodeApp({
      'modules/demo/config.ts': `export default { apiKey: '${SECRET}' };\n`,
      'vite.config.ts': [
        "import { marmeon } from '@marmeon/vite';",
        'const leak = {',
        "  name: 'test:leak',",
        "  enforce: 'pre' as const,",
        "  resolveId: (source: string) => (source === 'virtual:test/leak' ? '\\0virtual:test/leak' : undefined),",
        "  load: (id: string) => (id === '\\0virtual:test/leak' ? \"import config from '/modules/demo/config.ts#x';\\nexport default config;\\n\" : undefined),",
        '};',
        "export default { plugins: [leak, ...marmeon({ entries: { client: 'bootstrap/client.ts', ssr: 'bootstrap/ssr.ts' } })] };",
        '',
      ].join('\n'),
      'modules/demo/views/Home.tsx': "import leak from 'virtual:test/leak';\nexport default () => leak;\n",
    });
    const { code, out } = build(root, '--no-typecheck');

    expect(shipped(root, SECRET)).toBe(false);
    expect(out).toContain('[marmeon] modules/demo/config.ts — ');
    expect(out).toContain('✗ Not built: 1 import brings server code into the browser.');
    expect(code).toBe(1);
    expect(existsSync(join(root, 'dist/client'))).toBe(false);
  }, 60_000);

  it("fails the build for new URL('<server module>', import.meta.url) — Vite would copy the source into dist/client", () => {
    const root = serverCodeApp({
      'modules/demo/config.ts': "export default { apiKey: 'server-only-config-secret' };\n",
      'modules/demo/views/Home.tsx': "export default () => new URL('../config.ts', import.meta.url).href;\n",
    });
    const { code, out } = build(root, '--no-typecheck');

    expect(shipped(root, SECRET)).toBe(false);
    expect(out).toContain(
      "[marmeon] modules/demo/views/Home.tsx:1:22 — names modules/demo/config.ts in new URL(…, import.meta.url): a module's config (read from the server's environment) is server code, and Vite ships the file with the browser's assets. Ask the server for what the page needs (a prop, a route) instead.",
    );
    expect(out).toContain('✗ Not built: 1 import brings server code into the browser.');
    expect(out).not.toContain('server-only-config-secret');
    expect(code).toBe(1);
    expect(existsSync(join(root, 'dist/client'))).toBe(false);
  }, 60_000);

  it('fails the build for a server file that only the output shows — new URL() with as const, which no line check reads', () => {
    const root = app({
      files: {
        'modules/demo/config.ts': `export default { apiKey: 'server-only-config-secret' };\n// ${'x'.repeat(5000)}\n`,
        'modules/demo/views/Home.tsx': "export default () => new URL('../config.ts' as const, import.meta.url).href;\n",
      },
    });
    const { code, out } = build(root);

    expect(out).toContain(
      "✗ [marmeon] modules/demo/config.ts — a module's config (read from the server's environment) is server code, and the build writes it to the browser's assets as assets/config-",
    );
    expect(out).toContain("✗ Not built: 1 problem with server files in the browser's output.");
    expect(out).not.toMatch(/\n\s+at /);
    expect(out).not.toContain('server-only-config-secret');
    expect(code).toBe(1);
    expect(existsSync(join(root, 'dist/client'))).toBe(false);

    // A worker is a build of its own, whose error arrives wrapped in the one of the build.
    write(root, {
      'modules/demo/worker.ts': "postMessage(new URL('./config.ts' as const, import.meta.url).href);\n",
      'modules/demo/views/Home.tsx':
        "export default () => new Worker(new URL('../worker.ts', import.meta.url), { type: 'module' });\n",
    });
    const worker = build(root);

    expect(worker.out).toContain('✗ [marmeon] modules/demo/config.ts — ');
    expect(worker.out).toContain("✗ Not built: 1 problem with server files in the browser's output.");
    expect(worker.out).not.toMatch(/\n\s+at /);
    expect(worker.code).toBe(1);

    write(root, {
      'modules/demo/jobs/report.txt': `server-only-job\n${'x'.repeat(5000)}\n`,
      'modules/demo/views/Home.tsx':
        "export default () => [new URL('../config.ts' as const, import.meta.url), new URL('../jobs/report.txt' as const, import.meta.url)];\n",
    });
    const two = build(root);

    expect(two.out).toContain('✗ [marmeon] modules/demo/config.ts — ');
    expect(two.out).toContain('✗ [marmeon] modules/demo/jobs/report.txt — ');
    expect(two.out).toContain("✗ Not built: 2 problems with server files in the browser's output.");
    expect(two.code).toBe(1);
  });

  it('fails the build for a server module named with a #fragment, or with new URL() and no ./ before it', () => {
    const files = {
      'modules/demo/config.ts': "export default { apiKey: 'server-only-config-secret' };\n",
    };

    for (const [name, page] of Object.entries({
      'an import with #x': "import config from '../config.ts#x';\nexport default () => config;\n",
      'new URL() with #x': "export default () => new URL('../config.ts#x', import.meta.url).href;\n",
    })) {
      const root = serverCodeApp({ ...files, 'modules/demo/views/Home.tsx': page });
      const { code, out } = build(root, '--no-typecheck');

      expect(shipped(root, SECRET), name).toBe(false);
      expect(out, name).toContain('modules/demo/config.ts');
      expect(out, name).toContain('✗ Not built: 1 import brings server code into the browser.');
      expect(out, name).not.toContain('server-only-config-secret');
      expect(code, name).toBe(1);
    }

    // Without `./` Vite still resolves against the page's folder: a module the app declares there is refused ...
    const declared = {
      'package.json': JSON.stringify({
        name: 'fixture',
        private: true,
        type: 'module',
        dependencies: { '@marmeon/fake': '*' },
        marmeon: { serverModules: ['modules/demo/views/secret.ts'] },
      }),
      'modules/demo/views/secret.ts': "export default 'server-only-config-secret';\n",
      'modules/demo/views/Home.tsx': "export default () => new URL('secret.ts', import.meta.url).href;\n",
    };
    const bare = build(serverCodeApp(declared), '--no-typecheck');

    expect(bare.out).toContain('modules/demo/views/Home.tsx:1:22 — names modules/demo/views/secret.ts in new URL(');
    expect(bare.code).toBe(1);

    // ... and the config.ts of the app's root is not the one it names.
    const sibling = serverCodeApp({
      ...files,
      'modules/demo/views/Home.tsx': "export default () => new URL('config.ts', import.meta.url).href;\n",
      'modules/demo/views/config.ts': "export default 'not the server module';\n",
    });

    expect(build(sibling, '--no-typecheck').code).toBe(0);
  }, 120_000);

  it('fails the build for new URL() onto a server module in the forms the check resolves — from the root, an alias, a #import, an extension left out, an index, .js for .ts, a #x/y suffix', () => {
    const viteConfig = [
      "import { marmeon } from '@marmeon/vite';",
      "import { resolve } from 'node:path';",
      "export default { resolve: { alias: { '@app': resolve(process.cwd()), '@cfg': resolve(process.cwd(), 'modules/demo/config.ts') } }, plugins: [...marmeon({ entries: { client: 'bootstrap/client.ts', ssr: 'bootstrap/ssr.ts' } })] };",
      '',
    ].join('\n');
    const config = 'modules/demo/config.ts';
    const forms: Record<string, [string, string]> = {
      'a #import onto an index (the map every app has)': ["new URL('#mod/demo', import.meta.url)", 'modules/demo/index.ts'],
      'an alias onto a file': ["new URL('@cfg', import.meta.url)", config],
      'a comment that only mentions @vite-ignore': ["new URL(/* see // @vite-ignore */ '../config.ts', import.meta.url)", config],
      'a path from the root': ["new URL('/modules/demo/config.ts', import.meta.url)", config],
      'an alias': ["new URL('@app/modules/demo/config.ts', import.meta.url)", config],
      'a #import': ["new URL('#modules/demo/config.ts', import.meta.url)", config],
      'a #x/y suffix': ["new URL('../config.ts#x/y', import.meta.url)", config],
      'an extension left out': ["new URL('../config', import.meta.url)", config],
      'an index': ["new URL('../controllers', import.meta.url)", 'modules/demo/controllers/index.ts'],
      '.js for .ts': ["new URL('../config.js', import.meta.url)", config],
      'a .js for .ts without a ./': ["new URL('@app/modules/demo/config.js', import.meta.url)", config],
      'a @vite-ignore between new and URL': ["new /* @vite-ignore */ URL('../config.ts', import.meta.url)", config],
    };

    for (const [name, [url, module]] of Object.entries(forms)) {
      const root = serverCodeApp({
        'package.json': JSON.stringify({
          name: 'fixture',
          private: true,
          type: 'module',
          dependencies: { '@marmeon/fake': '*' },
          imports: { '#modules/*': './modules/*', '#mod/*': './modules/*/index.ts' },
        }),
        'vite.config.ts': viteConfig,
        'modules/demo/config.ts': `export default { apiKey: '${SECRET}' };\n`,
        'modules/demo/controllers/index.ts': `export const secret = '${SECRET}';\n`,
        'modules/demo/index.ts': `export const secret = '${SECRET}';\n`,
        'modules/demo/views/Home.tsx': `export default () => ${url}.href;\n`,
      });
      const { code, out } = build(root, '--no-typecheck');

      expect(shipped(root, SECRET), name).toBe(false);
      expect(out, name).toContain(`${module} in new URL(`);
      expect(out, name).toContain('✗ Not built: 1 import brings server code into the browser.');
      expect(out, name).not.toContain(SECRET);
      expect(code, name).toBe(1);
      expect(existsSync(join(root, 'dist/client')), name).toBe(false);
    }
  }, 240_000);

  it('fails the build for a file of a server folder that is no script — ?raw of a .sql, new URL() of a .html — and builds the assets outside them', () => {
    const files = {
      'modules/demo/migrations/0001.sql': `insert into secrets values ('${SECRET}');\n`,
      'modules/demo/mail/welcome.html': `<p>${SECRET}</p>\n`,
    };
    const forms: Record<string, [string, string]> = {
      'a ?raw import': [
        "import sql from '../migrations/0001.sql?raw';\nexport default () => sql;\n",
        'modules/demo/migrations/0001.sql',
      ],
      'a plain import': [
        "import sql from '../migrations/0001.sql?url';\nexport default () => sql;\n",
        'modules/demo/migrations/0001.sql',
      ],
      'a new URL()': [
        "export default () => new URL('../mail/welcome.html', import.meta.url).href;\n",
        'modules/demo/mail/welcome.html',
      ],
    };

    for (const [name, [page, module]] of Object.entries(forms)) {
      const root = serverCodeApp({ ...files, 'modules/demo/views/Home.tsx': page });
      const { code, out } = build(root, '--no-typecheck');

      expect(shipped(root, SECRET), name).toBe(false);
      expect(out, name).toContain(module);
      expect(out, name).toContain('✗ Not built: 1 import brings server code into the browser.');
      expect(code, name).toBe(1);
    }

    const outside = serverCodeApp({
      ...files,
      'modules/demo/views/style.css': 'body { color: red; }\n',
      'modules/demo/views/logo.svg': '<svg xmlns="http://www.w3.org/2000/svg"></svg>\n',
      'modules/demo/views/Home.tsx': "import './style.css';\nexport default () => new URL('./logo.svg', import.meta.url).href;\n",
    });
    const built = build(outside, '--no-typecheck');

    expect(built.code, built.out).toBe(0);
    expect(shipped(outside, SECRET)).toBe(false);
  }, 120_000);

  it('builds new URL() with an anchor only — it names no file', () => {
    const root = serverCodeApp({
      'modules/demo/views/Home.tsx':
        "export default () => [new URL('#anchor', import.meta.url), new URL('#', import.meta.url)];\n",
    });
    const { code, out } = build(root, '--no-typecheck');

    expect(code, out).toBe(0);
  }, 60_000);

  it('builds new URL() that Vite leaves unprocessed or that names no file, and ships nothing — a missing file, a root path without its extension, a // @vite-ignore, a third argument', () => {
    const forms: Record<string, string> = {
      'a name that is no file': "new URL('../missing', import.meta.url)",
      'a path from the root without its extension': "new URL('/modules/demo/config', import.meta.url)",
      'a // @vite-ignore after the parenthesis': "new URL( // @vite-ignore\n'../config.ts', import.meta.url)",
      'a third argument': "new URL('../config.ts', import.meta.url, 1)",
    };

    for (const [name, url] of Object.entries(forms)) {
      const root = serverCodeApp({
        'modules/demo/config.ts': `export default { apiKey: '${SECRET}' };\n`,
        'modules/demo/views/Home.tsx': `export default () => ${url}.href;\n`,
      });
      const { code, out } = build(root, '--no-typecheck');

      expect(code, `${name}: ${out}`).toBe(0);
      expect(shipped(root, SECRET), name).toBe(false);
    }
  }, 180_000);

  it('fails the build for a server module in a folder named with a #, and for new URL() onto it', () => {
    const files = {
      'modules/c#/config.ts': "export default { apiKey: 'server-only-config-secret' };\n",
    };
    const imported = serverCodeApp({
      ...files,
      'modules/c#/views/Home.tsx': "import config from '../config.ts';\nexport default () => config;\n",
    });
    const refused = build(imported, '--no-typecheck');

    expect(refused.out).toContain('modules/c#/views/Home.tsx:1:1 — imports modules/c#/config.ts');
    expect(refused.out).toContain('✗ Not built: 1 import brings server code into the browser.');
    expect(refused.code).toBe(1);

    const suffixed = serverCodeApp({
      ...files,
      'modules/c#/views/Home.tsx': "import config from '../config.ts#x';\nexport default () => config;\n",
    });
    const fragment = build(suffixed, '--no-typecheck');

    expect(fragment.out).toContain('modules/c#/views/Home.tsx:1:1 — imports modules/c#/config.ts');
    expect(fragment.code).toBe(1);

    const named = serverCodeApp({
      ...files,
      'modules/c#/views/Home.tsx': "export default () => new URL('../config.ts', import.meta.url).href;\n",
    });
    const url = build(named, '--no-typecheck');

    expect(url.out).toContain('modules/c#/views/Home.tsx:1:22 — names modules/c#/config.ts in new URL(');
    expect(url.code).toBe(1);
  }, 120_000);

  it('builds new URL() on a server module under @vite-ignore — Vite skips it too', () => {
    const root = serverCodeApp({
      'modules/demo/config.ts': "export default { apiKey: 'server-only-config-secret' };\n",
      'modules/demo/views/Home.tsx': "export default () => new URL(/* @vite-ignore */ '../config.ts', import.meta.url).href;\n",
    });
    const { code } = build(root, '--no-typecheck');

    expect(code).toBe(0);
    expect(shipped(root, SECRET)).toBe(false);
  }, 60_000);

  it('runs a worker plugin of the app once — as a function or as an array — beside the guard', () => {
    const marker = {
      plugin: [
        "const marker = { name: 'test:marker', transform: (code: string, id: string) => (id.endsWith('worker.ts') ? `${code}\\nself.postMessage('worker-plugin-ran');` : undefined) };",
        "const entries = { client: 'bootstrap/client.ts', ssr: 'bootstrap/ssr.ts' };",
      ],
    };

    for (const worker of ['{ plugins: () => [marker] }', '{ plugins: [marker] }']) {
      const root = serverCodeApp({
        'vite.config.ts': [
          "import { marmeon } from '@marmeon/vite';",
          ...marker.plugin,
          `export default { worker: ${worker}, plugins: [...marmeon({ entries })] };`,
          '',
        ].join('\n'),
        'modules/demo/worker.ts': "self.postMessage('hello');\n",
        'modules/demo/views/Home.tsx':
          "export default () => new Worker(new URL('../worker.ts', import.meta.url), { type: 'module' });\n",
      });
      const { code, out } = build(root, '--no-typecheck');

      expect(code, `${worker}: ${out}`).toBe(0);
      expect(bundle(join(root, 'dist/client')).split('worker-plugin-ran').length - 1, worker).toBe(1);
    }
  }, 120_000);

  it('fails the build for a server module a worker imports — the worker bundle has the guard too', () => {
    const root = serverCodeApp({
      'modules/demo/config.ts': "export default { apiKey: 'server-only-config-secret' };\n",
      'modules/demo/worker.ts': "import config from './config.ts';\nself.postMessage(config);\n",
      'modules/demo/views/Home.tsx':
        "export default () => new Worker(new URL('../worker.ts', import.meta.url), { type: 'module' });\n",
    });
    const { code, out } = build(root, '--no-typecheck');

    expect(out).toContain('[marmeon] modules/demo/worker.ts:1:1 — imports modules/demo/config.ts as a value');
    expect(out).toContain('✗ Not built: 1 import brings server code into the browser.');
    expect(out).not.toContain('RolldownError');
    expect(out).not.toMatch(/\n\s+at /);
    expect(out).not.toContain('server-only-config-secret');
    expect(code).toBe(1);
  }, 60_000);

  it('fails it for an indirect import too (page → helper → controller), naming the helper and the chain', () => {
    const root = serverCodeApp({
      'modules/demo/helpers.ts':
        "import { ShowHomeController } from './controllers/ShowHomeController.ts';\nexport const label = () => ShowHomeController.name;\n",
      'modules/demo/views/Home.tsx': "import { label } from '../helpers.ts';\nexport default label();\n",
    });
    const { code, out } = build(root, '--no-typecheck');

    expect(out).toContain(
      '[marmeon] modules/demo/helpers.ts:1:1 — imports modules/demo/controllers/ShowHomeController.ts as a value (modules/demo/helpers.ts is client code: modules/demo/views/Home.tsx → modules/demo/helpers.ts): a controller is server code',
    );
    expect(code).toBe(1);
  }, 60_000);

  it('builds a page that imports the controller with import type or re-exports its type — the controller stays on the server, where SSR may import it', () => {
    const root = serverCodeApp({
      'modules/demo/views/Home.tsx':
        "import type { ShowHomeController } from '../controllers/ShowHomeController.ts';\nexport type { ShowHomeController as Page } from '../controllers/ShowHomeController.ts';\nexport default (page?: ShowHomeController) => `home page ${typeof page}`;\n",
    });
    const { code, out } = build(root, '--no-typecheck');

    expect(out).toContain('Built dist/client and dist/server');
    expect(code).toBe(0);
    expect(bundle(join(root, 'dist/client'))).not.toContain('server-only-secret');
    expect(bundle(join(root, 'dist/server'))).toContain('server-only-secret');
  }, 60_000);

  it('fails the build for a value import from a folder package.json declares, and stops early on a broken declaration', () => {
    const declared = serverCodeApp({
      'package.json': JSON.stringify({
        name: 'fixture',
        private: true,
        type: 'module',
        dependencies: { '@marmeon/fake': '*' },
        marmeon: { serverModules: ['modules/*/invoices/**'] },
      }),
      'modules/demo/invoices/Table.ts': "export const table = 'server-only-invoices';\n",
      'modules/demo/views/Home.tsx': "import { table } from '../invoices/Table.ts';\nexport default () => table;\n",
    });
    const refused = build(declared, '--no-typecheck');

    expect(refused.out).toContain('a module of package.json\'s "serverModules" (modules/*/invoices/**) is server code');
    expect(refused.out).toContain('✗ Not built: 1 import brings server code into the browser.');
    expect(refused.code).toBe(1);

    const broken = serverCodeApp({
      'package.json': JSON.stringify({
        name: 'fixture',
        private: true,
        type: 'module',
        dependencies: { '@marmeon/fake': '*' },
        marmeon: { serverModules: 'modules/x/**' },
      }),
      'modules/demo/views/Home.tsx': 'export default () => 1;\n',
    });
    const stopped = build(broken, '--no-typecheck');

    expect(stopped.out).toContain('Not built: [marmeon:H14]');
    expect(stopped.out).not.toMatch(/\n\s+at /);
    expect(stopped.code).toBe(1);
  }, 60_000);
});

describe('the texts of packages in a build', () => {
  const dependencies = { '@marmeon/fake': '*', 'status-board': '*', 'fake-react': '*', 'app-lib': '*', 'shared-texts': '*' };
  const packageJson = (name: string, extra: Record<string, unknown>) =>
    JSON.stringify({
      name,
      type: 'module',
      exports: { './lang/*': './dist/lang/*.js', ...(extra.exports as object) },
      marmeon: extra.marmeon,
    });
  const build_ = () =>
    twoEntryApp({
      'package.json': JSON.stringify({ name: 'fixture', private: true, type: 'module', dependencies }),
      'bootstrap/client.ts':
        "import pages from 'virtual:marmeon/pages';\nimport lang from 'virtual:marmeon/lang';\ndocument.title = Object.keys(lang).join();\nfor (const load of Object.values(pages)) void load();\n",
      'node_modules/status-board/dist/client.js':
        "import pages from 'virtual:marmeon/pages/status';\nimport lang from 'virtual:marmeon/lang/status';\ndocument.title = Object.keys(lang).join();\nfor (const load of Object.values(pages)) void load();\n",
      'node_modules/status-board/package.json': packageJson('status-board', {
        exports: {
          './client': './dist/client.js',
          './ssr': './dist/ssr.js',
          './pkgmod': './dist/pkgmod.js',
          './views/*': './dist/views/*.js',
        },
        marmeon: { namespace: 'status', entry: { client: './client', ssr: './ssr' }, views: './views', lang: './lang' },
      }),
      'node_modules/status-board/dist/lang/en.js':
        "export default { title: 'ADMIN_TEXT_MARK', other: 'PACKAGE_WORDING_MARK' };\n",
      'node_modules/shared-texts/package.json': packageJson('shared-texts', { marmeon: { namespace: 'shared', lang: './lang' } }),
      'node_modules/shared-texts/dist/lang/en.js': "export default { title: 'SHARED_TEXT_MARK' };\n",
      'lang/status/en.ts': "export default { title: 'OVERRIDE_TEXT_MARK' };\n",
    });

  it("keeps the texts of a package with an entry out of everything a public page can load, and puts the app's rewording with them", () => {
    const root = build_();
    const { code: status, out } = build(root, '--no-typecheck');

    expect(out).toContain('Built dist/client');
    expect(status).toBe(0);
    const manifest = JSON.parse(readFileSync(join(root, 'dist/client/.vite/manifest.json'), 'utf8')) as Record<
      string,
      ManifestChunk & { dynamicImports?: string[] }
    >;
    const { entries } = JSON.parse(readFileSync(join(root, 'dist/client/.vite/marmeon-entries.json'), 'utf8')) as {
      entries: Record<string, { client: string }>;
    };
    // Everything an entry can ever load: its static imports and what it imports lazily.
    const reachable = (key: string): string => {
      const seen = new Set<string>();
      const walk = (name: string) => {
        if (seen.has(name)) return;
        seen.add(name);
        for (const next of [...(manifest[name]!.imports ?? []), ...(manifest[name]!.dynamicImports ?? [])]) walk(next);
      };

      walk(key);

      return [...seen].map((name) => readFileSync(join(root, 'dist/client', manifest[name]!.file), 'utf8')).join('\n');
    };
    const app = reachable('index.html');
    const pkg = reachable(entries.status!.client);

    for (const mark of ['ADMIN_TEXT_MARK', 'OVERRIDE_TEXT_MARK', 'PACKAGE_WORDING_MARK']) expect(app, mark).not.toContain(mark);
    // The package's file and the app's rewording of it are both in the entry's texts; the merge happens in the browser.
    expect(pkg).toContain('OVERRIDE_TEXT_MARK');
    expect(pkg).toContain('PACKAGE_WORDING_MARK');
    expect(pkg).toContain('ADMIN_TEXT_MARK');
    // A package without an entry has no document of its own: its texts are the app's.
    expect(app).toContain('SHARED_TEXT_MARK');
    expect(pkg).not.toContain('SHARED_TEXT_MARK');
    expect(strays(root, 'index.html', idOf(root, 'index.html'))).toEqual([]);
    expect(strays(root, entries.status!.client, idOf(root, 'node_modules/status-board/dist/client.js'))).toEqual([]);
  }, 90_000);
});

describe('a marmeon build whose Vite step fails', () => {
  /** Every file below `dist/`, path → content. */
  const dist = (root: string): Record<string, string> => {
    const dir = join(root, 'dist');

    return Object.fromEntries(
      readdirSync(dir, { recursive: true, encoding: 'utf8' })
        .filter((file) => statSync(join(dir, file)).isFile())
        .map((file) => [file, readFileSync(join(dir, file), 'base64')]),
    );
  };

  const client = (marker: string) => `document.title = '${marker}';\n`;

  it('keeps the last build when the server entry is gone, and builds the new code once it is back', () => {
    const root = app({ files: { 'bootstrap/client.ts': client('first-build') } });

    expect(build(root).code).toBe(0);
    const before = dist(root);
    const ssr = readFileSync(join(root, 'bootstrap/ssr.ts'), 'utf8');

    write(root, { 'bootstrap/client.ts': client('second-build') });
    rmSync(join(root, 'bootstrap/ssr.ts'));

    expect(build(root).code).toBe(1);
    expect(dist(root)).toEqual(before);
    expect(existsSync(join(root, '.marmeon/last-build'))).toBe(false);

    write(root, { 'bootstrap/ssr.ts': ssr });

    expect(build(root).code).toBe(0);
    expect(bundle(join(root, 'dist/client'))).toContain('second-build');
    expect(existsSync(join(root, '.marmeon/last-build'))).toBe(false);
  }, 120_000);

  it('keeps the last build when the server bundle does not compile', () => {
    const root = app({ files: { 'bootstrap/client.ts': client('first-build') } });

    expect(build(root).code).toBe(0);
    const before = dist(root);

    write(root, {
      'bootstrap/client.ts': client('second-build'),
      'bootstrap/ssr.ts': "import './missing.ts';\nexport const render = async () => ({ html: '' });\n",
    });
    const failed = build(root);

    expect(failed.out).toContain('missing.ts');
    expect(failed.code).toBe(1);
    expect(dist(root)).toEqual(before);
  }, 120_000);

  it('leaves no dist/client and no dist/server when there was no build before', () => {
    const root = app();

    rmSync(join(root, 'bootstrap/ssr.ts'));

    expect(build(root).code).toBe(1);
    expect(existsSync(join(root, 'dist/client'))).toBe(false);
    expect(existsSync(join(root, 'dist/server'))).toBe(false);
  }, 60_000);

  it('builds in dist/client and dist/server themselves: a plugin of the SSR pass reads the manifest of this build', () => {
    const root = app({
      files: {
        'bootstrap/client.ts': client('first-build'),
        'vite.config.ts': [
          "import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';",
          "import { marmeon } from '@marmeon/vite';",
          'let ssr = false;',
          'const spy = {',
          "  name: 'spy',",
          '  configResolved(config) {',
          '    ssr = Boolean(config.build.ssr);',
          "    appendFileSync('out-dirs.txt', `${config.build.outDir}\\n`);",
          '  },',
          '  buildStart() {',
          "    if (ssr) writeFileSync('seen.json', readFileSync('dist/client/.vite/manifest.json'));",
          '  },',
          '};',
          "export default { plugins: [marmeon({ entries: { client: 'bootstrap/client.ts', ssr: 'bootstrap/ssr.ts' } }), spy] };",
        ].join('\n'),
      },
    });
    const read = (file: string) => readFileSync(join(root, file), 'utf8');

    expect(build(root).code).toBe(0);
    const first = read('dist/client/.vite/manifest.json');

    write(root, { 'bootstrap/client.ts': client('second-build'), 'out-dirs.txt': '' });

    expect(build(root).code).toBe(0);
    expect(read('seen.json')).toBe(read('dist/client/.vite/manifest.json'));
    expect(read('seen.json')).not.toBe(first);
    expect([...new Set(read('out-dirs.txt').split('\n').filter(Boolean))]).toEqual(['dist/client', 'dist/server']);
  }, 120_000);

  it('builds without the copy when it cannot be made, and says that a failed build may then mix two builds', () => {
    const root = app({ files: { '.marmeon/last-build': 'not a directory' } });
    const built = build(root);

    expect(built.out).toContain('Could not keep a copy of the last build');
    expect(built.out).not.toContain('may be from two builds');
    expect(built.code).toBe(0);

    rmSync(join(root, 'bootstrap/ssr.ts'));
    const failed = build(root);

    expect(failed.out).toContain('Could not keep a copy of the last build');
    expect(failed.out).toContain('dist/client and dist/server may be from two builds');
    expect(failed.code).toBe(1);
  }, 120_000);

  /** An app whose plugin does what `action.txt` says in the SSR pass, with `run` to build it so. */
  const meddled = () => {
    const root = app({
      files: {
        'action.txt': '',
        'vite.config.ts': [
          "import { chmodSync, readFileSync, rmSync, writeFileSync } from 'node:fs';",
          "import { marmeon } from '@marmeon/vite';",
          'let ssr = false;',
          'const meddle = {',
          "  name: 'meddle',",
          '  configResolved(config) { ssr = Boolean(config.build.ssr); },',
          '  buildStart() {',
          "    const action = ssr ? readFileSync('action.txt', 'utf8') : '';",
          "    if (action.startsWith('remove-copy')) rmSync('.marmeon/last-build', { recursive: true });",
          "    if (action === 'lock-fail') chmodSync('.marmeon', 0o500);",
          "    if (action === 'block-client') { rmSync('dist/client', { recursive: true }); writeFileSync('dist/client', ''); }",
          "    if (action.endsWith('fail') || action === 'block-client') throw new Error('meddled');",
          '  },',
          '};',
          "export default { plugins: [marmeon({ entries: { client: 'bootstrap/client.ts', ssr: 'bootstrap/ssr.ts' } }), meddle] };",
        ].join('\n'),
      },
    });
    const run = (action: string) => {
      write(root, { 'action.txt': action });

      return build(root);
    };

    return { root, run };
  };

  it('says what happened to the copy: gone, not put back, or left by an earlier build', () => {
    const { root, run } = meddled();

    expect(run('').code).toBe(0);

    const gone = run('remove-copy-and-fail');

    expect(gone.out).toContain('may be from two builds (the copy of the last build is gone or incomplete)');
    expect(gone.code).toBe(1);

    const removed = run('remove-copy');

    expect(removed.out).toContain('another build may have ended in this folder meanwhile');
    expect(removed.code).toBe(0);

    const blocked = run('block-client');

    expect(blocked.out).toContain('the last build could not be put back');
    expect(blocked.out).not.toContain('There is already a copy');
    expect(blocked.code).toBe(1);
    expect(existsSync(join(root, '.marmeon/last-build/folders.json'))).toBe(true);

    rmSync(join(root, 'dist/client'));
    const next = run('');

    expect(next.out).toContain('There is already a copy of an earlier build in .marmeon/last-build');
    expect(next.code).toBe(0);
    expect(existsSync(join(root, '.marmeon/last-build'))).toBe(false);
  }, 180_000);

  it.skipIf(process.getuid?.() === 0)(
    'says that the copy could not be removed, not that it could not be put back',
    () => {
      const { root, run } = meddled();

      expect(run('').code).toBe(0);
      try {
        const failed = run('lock-fail');

        expect(failed.out).toContain('The copy of the last build could not be removed');
        expect(failed.out).not.toContain('could not be put back');
        expect(failed.code).toBe(1);
      } finally {
        chmodSync(join(root, '.marmeon'), 0o755);
      }
    },
    120_000,
  );
});
