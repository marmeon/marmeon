import { mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { createApplication, Redactor } from '@marmeon/core';
import { channels } from '@marmeon/core/diagnostics';
import { BROWSER_LOG_EVENT } from '@marmeon/http/protocol';
import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { marmeonEntries, createViteDevRenderer, explainConfigError, importVite, ViteSetupError } from './vite.ts';
import { tempDir } from '../../../scripts/test/temp-dir.js';

const repo = fileURLToPath(new URL('../../../', import.meta.url));
const vitePackage = dirname(createRequire(import.meta.url).resolve('vite/package.json'));

/** A UI-free app: `marmeon()` with its own entries, a page, and Vite + @marmeon/vite linked in (or not). */
function app({
  vite = true,
  framework = true,
  config,
  extra = {},
}: { vite?: boolean; framework?: boolean; config?: string; extra?: Record<string, string> } = {}): string {
  const root = tempDir('marmeon-vite-dev-');
  const files: Record<string, string> = {
    'package.json': JSON.stringify({ name: 'fixture', private: true, type: 'module' }),
    'index.html': '<html><head><!--app-head--></head><body><!--app-html--></body></html>',
    'bootstrap/ssr.ts': [
      "import pages from 'virtual:marmeon/pages';",
      'export const render = async (page: { component: string }) => ({ html: `${page.component}: ${Object.keys(pages).join(",")}` });',
    ].join('\n'),
    'modules/demo/views/Home.tsx': "export default 'home';\n",
    'vite.config.ts':
      config ??
      [
        "import { marmeon } from '@marmeon/vite';",
        "export default { plugins: [marmeon({ entries: { client: 'bootstrap/client.ts', ssr: 'bootstrap/ssr.ts' } })] };",
      ].join('\n'),
  };

  for (const [path, content] of Object.entries({ ...files, ...extra })) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }

  mkdirSync(join(root, 'node_modules/@marmeon'), { recursive: true });
  if (vite) symlinkSync(vitePackage, join(root, 'node_modules/vite'), 'dir');
  if (framework) symlinkSync(join(repo, 'packages/vite'), join(root, 'node_modules/@marmeon/vite'), 'dir');

  return root;
}

async function start(root: string) {
  const httpServer = createServer();

  try {
    return await createViteDevRenderer({ root, httpServer });
  } finally {
    httpServer.close();
  }
}

/** `app()` with a package of compiled ESM in `node_modules` that declares the namespace `status`, with an entry, and one without an entry (`help`). */
function appWithPackages(): string {
  const manifest = (name: string, field: Record<string, unknown>, exports: Record<string, unknown>) =>
    JSON.stringify({ name, type: 'module', exports, marmeon: field });

  return app({
    extra: {
      'package.json': JSON.stringify({
        name: 'fixture',
        private: true,
        type: 'module',
        dependencies: { 'status-board': '*', 'help-center': '*' },
      }),
      'node_modules/status-board/package.json': manifest(
        'status-board',
        { namespace: 'status', entry: { client: './client', ssr: './ssr' }, views: './views' },
        { './client': { browser: './dist/client.js' }, './ssr': './dist/ssr.js', './views/*': './dist/views/*.js' },
      ),
      'node_modules/status-board/dist/client.js': 'export {};\n',
      'node_modules/status-board/dist/ssr.js':
        'export const render = async (page) => ({ html: `status ssr: ${page.component}` });\n',
      'node_modules/status-board/dist/views/Index.js': "export default 'status index';\n",
      'node_modules/help-center/package.json': manifest(
        'help-center',
        { namespace: 'help', lang: './lang' },
        { './lang/*': './dist/lang/*.js' },
      ),
      'node_modules/help-center/dist/lang/en.js': 'export default {};\n',
    },
  });
}

describe('createViteDevRenderer', () => {
  it("renders a package's page in the package's own document, which the app's client is not part of — and the app's page in the app's", async () => {
    const httpServer = createServer();
    const { vite, renderer } = await createViteDevRenderer({ root: appWithPackages(), httpServer });

    try {
      const render = async (component: string) =>
        String(
          await renderer.render({ component, props: {}, url: '/', version: null }, new Request('http://localhost/'), {
            complete: true,
            onError() {},
            onWarning() {},
            nonce: 'N0NCE',
          }),
        );
      const status = await render('status::Index');

      expect(status).toContain('status ssr: status::Index');
      expect(status).toContain('/@fs/');
      expect(status).toContain('nonce="N0NCE"');
      expect(status).not.toContain('/bootstrap/client.ts');
      // Only packages with an entry have a document: a page of one without an entry fails closed too.
      await expect(render('help::Article')).rejects.toThrow(/^\[marmeon:H16\]/);
      expect(await render('demo/Home')).toContain('/bootstrap/client.ts');
      await expect(render('nope::X')).rejects.toThrow(/^\[marmeon:H16\]/);
      // One development version per document — and none at all without a package entry (below).
      expect([renderer.version, [...renderer.entryVersions!]]).toEqual(['dev:app', [['status', 'dev:status']]]);
    } finally {
      await vite.close();
      httpServer.close();
    }
  }, 120_000);

  it('keeps no version and one document in development without a package entry', async () => {
    const httpServer = createServer();
    const { vite, renderer } = await createViteDevRenderer({ root: app(), httpServer });

    try {
      expect([renderer.version, renderer.entryVersions, renderer.documentOf]).toEqual([undefined, undefined, undefined]);
    } finally {
      await vite.close();
      httpServer.close();
    }
  });

  it('keeps publishing browser reports after Vite restarts in-process (a changed .env, vite.restart())', async () => {
    const application = await createApplication(
      { root: import.meta.dirname, discover: false, providers: [] },
      { env: { NODE_ENV: 'test' } },
    );
    const heard: string[] = [];
    const off = channels.subscribe(application, 'browser.log', (message) => void heard.push(message.message));
    const httpServer = createServer();

    await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    const { vite } = await createViteDevRenderer({ root: app(), httpServer, app: application });
    const report = async (message: string) => {
      const socket = new WebSocket(`ws://127.0.0.1:${(httpServer.address() as AddressInfo).port}/`, 'vite-hmr');

      try {
        await new Promise((resolve, reject) => {
          socket.onopen = resolve;
          socket.onerror = reject;
        });
        socket.send(
          JSON.stringify({
            type: 'custom',
            event: BROWSER_LOG_EVENT,
            data: { kind: 'console', level: 'error', message, page: '/' },
          }),
        );
        for (let waited = 0; !heard.includes(message) && waited < 5000; waited += 20)
          await new Promise((resolve) => setTimeout(resolve, 20));
      } finally {
        socket.close();
      }
    };

    try {
      await report('before');
      await vite.restart();
      await report('after');
      expect(heard).toEqual(['before', 'after']);
    } finally {
      off();
      await vite.close();
      httpServer.close();
    }
  }, 120_000);

  it('publishes no browser reports without an app to name, however a page sends them', async () => {
    const httpServer = createServer();

    await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    const { vite } = await createViteDevRenderer({ root: app(), httpServer });
    const heard: unknown[] = [];
    const hear = (message: unknown) => void heard.push(message);

    subscribe('marmeon:browser.log', hear);
    const socket = new WebSocket(`ws://127.0.0.1:${(httpServer.address() as AddressInfo).port}/`, 'vite-hmr');

    try {
      await new Promise((resolve, reject) => {
        socket.onopen = resolve;
        socket.onerror = reject;
      });
      socket.send(
        JSON.stringify({
          type: 'custom',
          event: BROWSER_LOG_EVENT,
          data: { kind: 'console', level: 'error', message: 'x', page: '/' },
        }),
      );
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(heard).toEqual([]);
    } finally {
      unsubscribe('marmeon:browser.log', hear);
      socket.close();
      await vite.close();
      httpServer.close();
    }
  });

  it("adds the development HTML (DevDocument: the devtools' link) before </body> — outside the app's root, read per request", async () => {
    let body = '<a href="/_marmeon/devtools" data-marmeon-devtools>Devtools</a>';
    const httpServer = createServer();
    const { vite, renderer } = await createViteDevRenderer({ root: app(), httpServer, devBody: () => body });

    try {
      const render = () =>
        renderer.render({ component: 'demo/Home', props: {}, url: '/', version: null }, new Request('http://localhost/'), {
          complete: false,
          onError() {},
          onWarning() {},
        });

      expect(await render()).toContain('<a href="/_marmeon/devtools" data-marmeon-devtools>Devtools</a>\n</body>');
      body = '';
      expect(await render()).not.toContain('data-marmeon-devtools');
    } finally {
      await vite.close();
      httpServer.close();
    }
  });

  it("adds development head HTML (DevDocument: the devtools' bar) before </head> — ahead of the app's entry", async () => {
    const httpServer = createServer();
    const { vite, renderer } = await createViteDevRenderer({
      root: app(),
      httpServer,
      devHead: () => '<script type="module" src="/@id/@marmeon/devtools/client" data-marmeon-devtools></script>',
    });

    try {
      const html = String(
        await renderer.render({ component: 'demo/Home', props: {}, url: '/', version: null }, new Request('http://localhost/'), {
          complete: false,
          onError() {},
          onWarning() {},
        }),
      );
      const bar = html.indexOf('/@id/@marmeon/devtools/client');

      expect(bar).toBeGreaterThan(-1);
      expect(bar).toBeLessThan(html.indexOf('</head>'));
      expect(bar).toBeLessThan(html.indexOf('/bootstrap/client.ts'));
    } finally {
      await vite.close();
      httpServer.close();
    }
  });

  it('takes the SSR entry from marmeon(), serves virtual:marmeon/pages to SSR, and adds the client entry', async () => {
    const { vite, renderer } = await start(app());

    try {
      const html = await renderer.render(
        { component: 'demo/Home', props: {}, url: '/', version: null },
        new Request('http://localhost/'),
        { complete: false, onError() {}, onWarning() {} },
      );

      expect(html).toContain('demo/Home: /modules/demo/views/Home.tsx');
      expect(html).toContain('<script type="module" src="/bootstrap/client.ts"></script>');
    } finally {
      await vite.close();
    }
  });

  it("shows a server-rendering error of a view in Vite's overlay — at the line of the view that threw", async () => {
    const root = app();
    // Types before the throw: what Vite runs has fewer lines than the source — only the source mapping finds the line.
    const view = [
      'interface Props {',
      '  title: string;',
      '  subtitle?: string;',
      '}',
      'type Shown = Props & { shown: true };',
      '',
      'export function renderView(props: Props): string {',
      '  const shown = { ...props, shown: true } as Shown;',
      "  if (shown.title === 'broken') throw new Error('The view failed on purpose');",
      '  return shown.title;',
      '}',
    ];

    writeFileSync(join(root, 'modules/demo/views/Broken.tsx'), view.join('\n'));
    writeFileSync(
      join(root, 'bootstrap/ssr.ts'),
      "import { renderView } from '../modules/demo/views/Broken.tsx';\nexport const render = async () => ({ html: renderView({ title: 'broken' }) });\n",
    );
    const { vite, renderer } = await start(root);
    const sent: {
      type: string;
      err: { message: string; loc?: { file: string; line: number; column: number }; frame?: string };
    }[] = [];
    const hot = vite.environments.client!.hot;

    hot.send = ((payload: (typeof sent)[number]) => void sent.push(payload)) as typeof hot.send;
    try {
      const error = await renderer
        .render({ component: 'demo/Broken', props: {}, url: '/', version: null }, new Request('http://localhost/'), {
          complete: false,
          onError() {},
          onWarning() {},
        })
        .then(
          () => undefined,
          (failure: unknown) => failure,
        );

      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toBe('The view failed on purpose');

      const markup = await renderer.failed!(error, {
        component: 'demo/Broken',
        solutions: [{ title: 'Fix the view', text: 'It throws.' }],
        redactor: new Redactor(),
      });
      const line = view.findIndex((text) => text.includes('throw new Error')) + 1;

      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({
        type: 'error',
        err: { loc: { file: join(realpathSync(root), 'modules/demo/views/Broken.tsx'), line } },
      });
      expect(sent[0]!.err.frame).toContain(
        `${line} |   if (shown.title === 'broken') throw new Error('The view failed on purpose');`,
      );
      expect(sent[0]!.err.message).toContain('Fix the view: It throws.');
      // The failed document brings the same error for its own tab (Vite buffers only while no tab is connected).
      expect(markup).toMatch(/^<script type="module">import\('\/@vite\/client'\)/);
      expect(markup).toContain(`"line":${line}`);
    } finally {
      await vite.close();
    }
  });

  it('does not serve storage, databases or build output — but still the client sources and public files', async () => {
    const root = app();
    const files: Record<string, string> = {
      'storage/database.sqlite': 'secret',
      'storage/app/private/a.txt': 'secret',
      'data/app.db': 'secret',
      'dist/client/x.js': 'export {};',
      '.marmeon/cache.json': '{}',
      '.env': 'KEY=secret',
      '.env.production': 'KEY=secret',
      'bootstrap/client.ts': 'export {};',
      'public/robots.txt': 'User-agent: *',
      'modules/demo/migrations/0001.sql': 'select 1;',
      'config/app.ts': 'export default {};',
    };

    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), content);
    }

    const httpServer = createServer();
    const { vite } = await createViteDevRenderer({ root, httpServer });

    httpServer.on('request', vite.middlewares);
    await new Promise<void>((done) => httpServer.listen(0, '127.0.0.1', done));
    const { port } = httpServer.address() as { port: number };
    const status = async (path: string) => (await fetch(`http://127.0.0.1:${port}${path}`)).status;

    try {
      for (const path of [
        '/storage/database.sqlite',
        '/storage/app/private/a.txt',
        '/data/app.db',
        '/dist/client/x.js',
        '/.marmeon/cache.json',
      ]) {
        expect(await status(path), path).toBe(403);
      }

      // Server files, which `server.fs.deny` does not list.
      expect(await status('/modules/demo/migrations/0001.sql')).toBe(403);
      expect((await fetch(`http://127.0.0.1:${port}/config/app.ts`, { headers: { 'sec-fetch-dest': 'document' } })).status).toBe(
        403,
      );

      // Vite's own deny list stays in force.
      expect(await status('/.env')).toBe(403);
      expect(await status('/.env.production')).toBe(403);
      expect(await status('/bootstrap/client.ts')).toBe(200);
      expect(await status('/robots.txt')).toBe(200);
    } finally {
      await vite.close();
      httpServer.close();
    }
  });

  it("keeps a page requested under another project's path from putting that project's files on Vite's list of servable modules", async () => {
    const outside = realpathSync(tempDir('marmeon-vite-outside-'));

    for (const [path, content] of Object.entries({
      'styles/app.css': 'body{color:red}',
      'src/extra.ts': "export const token = 'OUTSIDE';\n",
      'notes.txt': 'NOTES',
    })) {
      mkdirSync(dirname(join(outside, path)), { recursive: true });
      writeFileSync(join(outside, path), content);
    }

    const root = app({
      extra: {
        'index.html':
          '<html><head><link rel="stylesheet" href="styles/app.css"><script type="module" src="src/extra.ts"></script><!--app-head--></head><body><!--app-html--></body></html>',
        'styles/app.css': 'body{color:green}',
        'src/extra.ts': 'export {};\n',
      },
    });
    const httpServer = createServer();
    const { vite, renderer } = await createViteDevRenderer({ root, httpServer });

    httpServer.on('request', vite.middlewares);
    await new Promise<void>((done) => httpServer.listen(0, '127.0.0.1', done));
    const { port } = httpServer.address() as { port: number };
    const status = async (path: string) => (await fetch(`http://127.0.0.1:${port}${path}`)).status;
    const targets = [`/@fs${outside}/styles/app.css?direct`, `/@fs${outside}/src/extra.ts`];
    const watchedOutside = () => Object.keys(vite.watcher.getWatched()).filter((dir) => dir.startsWith(outside));

    try {
      for (const path of targets) expect(await status(path), `before ${path}`).toBe(403);
      // A page asked for under the other project's path, and one that names a file there through `..`: the document is rendered.
      for (const url of [
        `/@fs${outside}/`,
        `/x/..%2f..%2f..%2f..%2f..%2f..%2f..%2f..%2f..%2f..${encodeURIComponent(outside)}%2fnotes.txt`,
      ]) {
        await renderer.render({ component: 'demo/Home', props: {}, url, version: null }, new Request(`http://localhost${url}`), {
          complete: true,
          onError() {},
          onWarning() {},
          nonce: 'N',
        });
      }

      for (const path of targets) expect(await status(path), `after ${path}`).toBe(403);
      expect(watchedOutside()).toEqual([]);
      // The app's own files stay served.
      expect(await status('/styles/app.css?direct')).toBe(200);
    } finally {
      await vite.close();
      httpServer.close();
    }
  }, 120_000);

  it('keeps a URL that is only a query in the template, and a page asked for as `/@f%73/…`, from listing a file outside the app', async () => {
    const outside = realpathSync(tempDir('marmeon-vite-outside-'));

    writeFileSync(join(outside, 'notes.txt'), 'NOTES');
    const root = app({
      extra: {
        'index.html': '<html><head><link rel="stylesheet" href="?v=1"><!--app-head--></head><body><!--app-html--></body></html>',
      },
    });
    const httpServer = createServer();
    const { vite, renderer } = await createViteDevRenderer({ root, httpServer });

    httpServer.on('request', vite.middlewares);
    await new Promise<void>((done) => httpServer.listen(0, '127.0.0.1', done));
    const { port } = httpServer.address() as { port: number };
    const status = async (path: string) => (await fetch(`http://127.0.0.1:${port}${path}`)).status;

    try {
      expect(await status(`/@fs${outside}/notes.txt`)).toBe(403);
      // Vite's file middleware looks for the literal `/@fs/`; the page is rendered, and Vite decodes the path afterwards.
      const url = `/@f%73${outside}/notes.txt`;

      await renderer.render({ component: 'demo/Home', props: {}, url, version: null }, new Request(`http://localhost${url}`), {
        complete: true,
        onError() {},
        onWarning() {},
        nonce: 'N',
      });
      expect(await status(`/@fs${outside}/notes.txt`)).toBe(403);
    } finally {
      await vite.close();
      httpServer.close();
    }
  }, 120_000);

  it("keeps a relative URL a plugin adds to a package's document from listing a file under the requested path", async () => {
    const outside = realpathSync(tempDir('marmeon-vite-outside-'));

    mkdirSync(join(outside, 'styles'), { recursive: true });
    writeFileSync(join(outside, 'styles/app.css'), 'body{color:red}');
    const manifest = JSON.stringify({
      name: 'status-board',
      type: 'module',
      exports: { './client': { browser: './dist/client.js' }, './ssr': './dist/ssr.js', './views/*': './dist/views/*.js' },
      marmeon: { namespace: 'status', entry: { client: './client', ssr: './ssr' }, views: './views' },
    });
    // A `pre` hook runs before Vite's own HTML transform, so the link it adds goes through Vite's URL resolution like one
    // written in the template; a `post` hook's link would not reach the allow list at all.
    const root = app({
      config: [
        "import { marmeon } from '@marmeon/vite';",
        "const theme = { name: 'theme', transformIndexHtml: { order: 'pre', handler: () => [{ tag: 'link', attrs: { rel: 'stylesheet', href: 'styles/app.css' }, injectTo: 'head' }] } };",
        "export default { plugins: [marmeon({ entries: { client: 'bootstrap/client.ts', ssr: 'bootstrap/ssr.ts' } }), theme] };",
      ].join('\n'),
      extra: {
        'package.json': JSON.stringify({ name: 'fixture', private: true, type: 'module', dependencies: { 'status-board': '*' } }),
        'node_modules/status-board/package.json': manifest,
        'node_modules/status-board/dist/client.js': 'export {};\n',
        'node_modules/status-board/dist/ssr.js': "export const render = async () => ({ html: 'status ssr' });\n",
        'node_modules/status-board/dist/views/Index.js': "export default 'index';\n",
      },
    });
    const httpServer = createServer();
    const { vite, renderer } = await createViteDevRenderer({ root, httpServer });

    httpServer.on('request', vite.middlewares);
    await new Promise<void>((done) => httpServer.listen(0, '127.0.0.1', done));
    const { port } = httpServer.address() as { port: number };
    const status = async (path: string) => (await fetch(`http://127.0.0.1:${port}${path}`)).status;
    const target = `/@fs${outside}/styles/app.css?direct`;

    try {
      expect(await status(target)).toBe(403);
      const url = `/@fs${outside}/`;
      const html = String(
        await renderer.render(
          { component: 'status::Index', props: {}, url, version: null },
          new Request(`http://localhost${url}`),
          { complete: true, onError() {}, onWarning() {}, nonce: 'N' },
        ),
      );

      expect(html).toContain('status ssr');
      expect(html).toContain('styles/app.css'); // the plugin's link is in the document
      expect(await status(target)).toBe(403);
    } finally {
      await vite.close();
      httpServer.close();
    }
  }, 120_000);

  it("resolves the app's relative URLs against its own document, whatever path the page is asked for", async () => {
    const root = app({
      extra: {
        'index.html':
          '<html><head><link rel="stylesheet" href="styles/app.css"><!--app-head--></head><body><!--app-html--></body></html>',
        'styles/app.css': 'body{}',
      },
    });
    const httpServer = createServer();
    const { vite, renderer } = await createViteDevRenderer({ root, httpServer });

    try {
      const html = String(
        await renderer.render(
          { component: 'demo/Home', props: {}, url: '/a/b', version: null },
          new Request('http://localhost/a/b'),
          { complete: true, onError() {}, onWarning() {}, nonce: 'N' },
        ),
      );

      expect(html).toContain('href="/styles/app.css"');
    } finally {
      await vite.close();
      httpServer.close();
    }
  }, 120_000);

  it("renders two package documents and the app's document next to each other, each with its own entry and server render", async () => {
    const manifest = (name: string, namespace: string) =>
      JSON.stringify({
        name,
        type: 'module',
        exports: { './client': { browser: './dist/client.js' }, './ssr': './dist/ssr.js', './views/*': './dist/views/*.js' },
        marmeon: { namespace, entry: { client: './client', ssr: './ssr' }, views: './views' },
      });
    const packageFiles = (name: string, namespace: string) => ({
      [`node_modules/${name}/package.json`]: manifest(name, namespace),
      [`node_modules/${name}/dist/client.js`]: 'export {};\n',
      [`node_modules/${name}/dist/ssr.js`]: `export const render = async () => ({ html: '${namespace} ssr' });\n`,
      [`node_modules/${name}/dist/views/Index.js`]: "export default 'index';\n",
    });
    const root = app({
      extra: {
        'package.json': JSON.stringify({
          name: 'fixture',
          private: true,
          type: 'module',
          dependencies: { 'status-board': '*', 'audit-log': '*' },
        }),
        ...packageFiles('status-board', 'status'),
        ...packageFiles('audit-log', 'audit'),
      },
    });
    const httpServer = createServer();
    const { vite, renderer } = await createViteDevRenderer({ root, httpServer });

    try {
      const render = async (component: string) =>
        String(
          await renderer.render({ component, props: {}, url: '/p', version: null }, new Request('http://localhost/p'), {
            complete: true,
            onError() {},
            onWarning() {},
            nonce: 'N',
          }),
        );

      // Twice, interleaved: a document's second render must not depend on, or disturb, the other's.
      for (let round = 0; round < 2; round++) {
        const [status, audit, home] = [await render('status::Index'), await render('audit::Index'), await render('demo/Home')];

        expect(status).toContain('status ssr');
        expect(status).toContain('/node_modules/status-board/dist/client.js');
        expect(audit).toContain('audit ssr');
        expect(audit).toContain('/node_modules/audit-log/dist/client.js');
        expect(audit).not.toContain('status-board');
        expect(home).toContain('/bootstrap/client.ts');
      }
    } finally {
      await vite.close();
      httpServer.close();
    }
  }, 120_000);

  it('explains a missing Vite, a missing @marmeon/vite, and a config without marmeon()', async () => {
    await expect(start(app({ vite: false }))).rejects.toThrow(
      new ViteSetupError(
        '[marmeon:H5] Vite is not installed in this app. `marmeon dev` and `marmeon build` need it: pnpm add -D vite@^8, then marmeon add vite (without marmeon add: pnpm add -D vite@^8 @marmeon/vite@<version of your app>)',
      ),
    );
    await expect(start(app({ framework: false }))).rejects.toThrow(
      new ViteSetupError(
        '[marmeon:H5] vite.config.ts imports @marmeon/vite, which is not installed in this app: pnpm add -D vite@^8, then marmeon add vite (without marmeon add: pnpm add -D vite@^8 @marmeon/vite@<version of your app>)',
      ),
    );
    await expect(start(app({ config: 'export default {};' }))).rejects.toThrow(
      /^\[marmeon:H5\] vite\.config\.ts does not use the marmeon\(\) plugin/,
    );
  });
});

describe('development stylesheets', () => {
  const page = { component: 'demo/Home', props: {}, url: '/', version: null };
  const options = { complete: false, onError() {}, onWarning() {} };

  /** The fixture app: static, virtual, foreign, CSS-module, broken and lazy stylesheets behind the client entry. */
  function stylesApp(): string {
    const root = app({
      config: [
        "import { marmeon } from '@marmeon/vite';",
        'export default { plugins: [',
        "  marmeon({ entries: { client: 'bootstrap/client.ts', ssr: 'bootstrap/ssr.ts' } }),",
        // `\\0` writes a NUL escape into the config's source.
        "  { name: 'test-css', resolveId: (id) => (id === 'virtual:test.css' ? '\\0virtual:test.css' : undefined), load: (id) => (id.split('?')[0] === '\\0virtual:test.css' ? 'p { color: red }' : undefined) },",
        "  { name: 'strict-css', resolveId: (id) => (id === 'virtual:strict.css' ? '\\0virtual:strict.css' : undefined), load: (id) => (id === '\\0virtual:strict.css' ? 'p { color: blue }' : undefined) },",
        // Without a PostCSS setup Vite does not parse CSS, so a syntax error is simulated by a plugin that refuses the file.
        "  { name: 'broken-css', transform: (code, id) => { if (id.split('?')[0].endsWith('broken.css')) throw new Error('Unclosed block'); } },",
        '] };',
      ].join('\n'),
    });
    const files: Record<string, string> = {
      'bootstrap/client.ts': [
        "import './dep.ts';",
        "import '../styles/second.css';",
        "import 'virtual:test.css';",
        "import 'virtual:strict.css';",
        "import 'https://example.com/foreign.css';",
        "import '../styles/card.module.css';",
        "import '../styles/broken.css';",
        "export const later = () => import('./lazy.ts');",
      ].join('\n'),
      'bootstrap/dep.ts': "import '../styles/first.css';\nexport {};\n",
      'bootstrap/lazy.ts': "import '../styles/lazy.css';\nexport {};\n",
      'styles/first.css': 'a { color: red }',
      'styles/second.css': 'b { color: red }',
      'styles/third.css': 'i { color: red }',
      'styles/lazy.css': 'u { color: red }',
      'styles/card.module.css': '.card { color: red }',
      'styles/broken.css': 'a { color: red }',
    };

    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), content);
    }

    return root;
  }

  async function startStyled(root: string) {
    const httpServer = createServer();
    const started = await createViteDevRenderer({ root, httpServer, styles: true });

    return {
      ...started,
      httpServer,
      render: async (nonce?: string) =>
        String(
          await started.renderer.render(page, new Request('http://localhost/'), { ...options, ...(nonce ? { nonce } : {}) }),
        ),
    };
  }

  it('links the static stylesheets of the client entry in import order, before </head>', async () => {
    const root = stylesApp();
    const { vite, httpServer, render } = await startStyled(root);

    try {
      const html = await render();
      const links = [...html.matchAll(/<link rel="stylesheet" href="([^"]*)"/g)].map((match) => match[1]);

      expect(links).toEqual(['/styles/first.css', '/styles/second.css', '/@id/__x00__virtual:test.css']);
      expect(html.lastIndexOf('<link rel="stylesheet"')).toBeLessThan(html.indexOf('</head>'));
      expect(html).toContain(`data-vite-dev-id="${realpathSync(root)}/styles/first.css"`);
      const virtual = /<link rel="stylesheet" href="\/@id\/__x00__virtual:test\.css" data-marmeon-dev-id="([^"]*)"/.exec(html);

      expect(JSON.parse(virtual![1]!.replaceAll('&quot;', '"'))).toBe('\0virtual:test.css');
      expect(html.match(/<script nonce|<script>for/g)).toHaveLength(1);
      expect(html.indexOf('<script>for')).toBeGreaterThan(html.indexOf('virtual:test.css'));
    } finally {
      await vite.close();
      httpServer.close();
    }
  });

  it('leaves out lazy, CSS-module, unservable and foreign stylesheets — and still renders', async () => {
    const { vite, httpServer, render } = await startStyled(stylesApp());

    try {
      const html = await render();

      for (const left of ['lazy.css', 'card.module.css', 'broken.css', 'virtual:strict.css', 'example.com'])
        expect(html, left).not.toContain(left);
    } finally {
      await vite.close();
      httpServer.close();
    }
  });

  it("puts the response's nonce on every link and the script, and leaves no placeholder without one", async () => {
    const { vite, httpServer, render } = await startStyled(stylesApp());

    try {
      const html = await render('n0nce');

      expect(html.match(/<link rel="stylesheet"[^>]*nonce="n0nce">/g)).toHaveLength(3);
      expect(html).toContain('<script nonce="n0nce">for(');
      const plain = await render();

      expect(plain).toContain('<link rel="stylesheet"');
      expect(plain).not.toContain('nonce=');
      expect(plain).not.toContain('__marmeon_csp_nonce__');
    } finally {
      await vite.close();
      httpServer.close();
    }
  });

  it('keeps the linked stylesheets hot-updatable: the ?direct module is a self-accepting css module', async () => {
    const { vite, httpServer, render } = await startStyled(stylesApp());

    try {
      await render();
      const node = await vite.environments.client!.moduleGraph.getModuleByUrl('/styles/second.css?direct');

      expect(node?.type).toBe('css');
      expect(node?.isSelfAccepting).toBe(true);
    } finally {
      await vite.close();
      httpServer.close();
    }
  });

  it('shows a stylesheet the entry imports later on the next reload', async () => {
    const root = stylesApp();
    const { vite, httpServer, render } = await startStyled(root);

    try {
      expect(await render()).not.toContain('/styles/third.css');
      writeFileSync(
        join(root, 'bootstrap/client.ts'),
        `${readFileSync(join(root, 'bootstrap/client.ts'), 'utf8')}\nimport '../styles/third.css';\n`,
      );
      vite.environments.client!.moduleGraph.onFileChange(join(realpathSync(root), 'bootstrap/client.ts'));
      const html = await render();

      expect(html.indexOf('/styles/third.css')).toBeGreaterThan(html.indexOf('/@id/__x00__virtual:test.css'));
    } finally {
      await vite.close();
      httpServer.close();
    }
  });

  it('links nothing unless asked to', async () => {
    const { vite, renderer } = await start(stylesApp());

    try {
      expect(String(await renderer.render(page, new Request('http://localhost/'), options))).not.toContain(
        '<link rel="stylesheet"',
      );
    } finally {
      await vite.close();
    }
  });
});

describe('Vite setup helpers', () => {
  it('passes other config errors through unchanged', () => {
    const other = Object.assign(new Error("Cannot find package 'left-pad' imported from vite.config.ts"), {
      code: 'ERR_MODULE_NOT_FOUND',
    });

    expect(explainConfigError(other)).toBe(other);
    expect(explainConfigError(undefined)).toBeUndefined();
  });

  it('reads the entries from the plugin api', () => {
    expect(
      marmeonEntries({ plugins: [{ name: 'marmeon', api: { entries: { client: 'a.ts', ssr: 'b.ts' } } }] } as never),
    ).toEqual({ client: 'a.ts', ssr: 'b.ts' });
    expect(() => marmeonEntries({ plugins: [{ name: 'vite:react' }] } as never)).toThrow(ViteSetupError);
  });

  it("imports the app's own Vite", async () => {
    expect(typeof (await importVite(app())).createServer).toBe('function');
  });

  it('passes over a folder without a package.json and imports the Vite further up', async () => {
    const outer = tempDir('marmeon-vite-dev-outer-');
    const root = join(outer, 'app');

    mkdirSync(join(root, 'node_modules/vite'), { recursive: true });
    mkdirSync(join(outer, 'node_modules/vite'), { recursive: true });
    writeFileSync(join(outer, 'node_modules/vite/package.json'), JSON.stringify({ type: 'module', exports: './index.js' }));
    writeFileSync(join(outer, 'node_modules/vite/index.js'), "export const marker = 'further up';\n");
    writeFileSync(join(root, 'package.json'), '{}');

    expect(await importVite(root)).toMatchObject({ marker: 'further up' });
  });
});
