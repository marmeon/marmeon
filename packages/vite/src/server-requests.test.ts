import { existsSync, mkdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer, request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import { createServer, type InlineConfig, type ViteDevServer } from 'vite';
import { describe, expect, it, vi } from 'vitest';
import { marmeon, type MarmeonOptions } from './plugin.ts';
import { requestedFiles } from './server-requests.ts';
import { tempDir } from '../../../scripts/test/temp-dir.js';

// A file that exists and can be read, but whose real path cannot be found, as for a folder the process may not search.
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>();
  const native = (path: string) => {
    if (path.endsWith('/unresolvable.sql')) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });

    return fs.realpathSync.native(path);
  };

  return { ...fs, realpathSync: Object.assign((path: string) => fs.realpathSync(path), { native }) };
});

const MARKER = 'server-only-file-marker';
const SECRET = `export default '${MARKER}';\n`;
const SQL = `-- ${MARKER}\n`;
const MIGRATION = 'modules/demo/migrations/0001.sql';

function app(): string {
  const root = realpathSync(tempDir('marmeon-server-requests-'));
  const files: Record<string, string> = {
    'package.json': JSON.stringify({
      name: 'fixture',
      private: true,
      type: 'module',
      marmeon: { serverModules: ['!modules/demo/jobs/labels.ts'] },
    }),
    'index.html': '<!doctype html><html><head></head><body></body></html>',
    'bootstrap/client.ts': 'export {};\n',
    'bootstrap/ssr.ts': 'export const render = () => 1;\n',
    'config/app.ts': SECRET,
    'config/sub/x.ts': SECRET,
    'modules/demo/migrations/a%23.sql': SQL,
    'modules/demo/views/s.css': ".a { background: url('../mail/logo.svg'); }\n",
    'config/index.html': `<p>${MARKER}</p>\n`,
    'modules/demo/config.ts': SECRET,
    [MIGRATION]: SQL,
    'modules/demo/migrations/unresolvable.sql': SQL,
    'modules/demo/jobs/index': SQL,
    'modules/demo/jobs/labels.ts': "export default 'a-label';\n",
    'modules/demo/mail/t.html': `<p>${MARKER}</p>\n`,
    'modules/demo/mail/logo.svg': `<svg xmlns="http://www.w3.org/2000/svg"><desc>${MARKER}</desc></svg>\n`,
    'modules/demo/views/Home.tsx': "import './style.css';\nexport default 'the-page';\n",
    'modules/demo/views/style.css': '.a { color: red; }\n',
    'modules/demo/views/logo.svg': '<svg xmlns="http://www.w3.org/2000/svg"/>\n',
    'public/robots.txt': 'User-agent: *\n',
    'public/samples/UserRepository.ts': '// a-sample\n',
  };

  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }

  symlinkSync('../config.ts', join(root, 'modules/demo/views/lnk.ts'));
  symlinkSync('../migrations', join(root, 'modules/demo/views/sql'));

  return root;
}

interface Answer {
  readonly status: number;
  readonly headers: Record<string, unknown>;
  readonly body: string;
}

interface Running {
  readonly root: string;
  readonly vite: ViteDevServer;
  /** The errors Vite sent to the browser's overlay. */
  readonly overlay: { message: string; pluginCode?: string; id?: string }[];
  /** Sent as written: `fetch` would rewrite `..` and `\`. */
  get(path: string, headers?: Record<string, string>, method?: string): Promise<Answer>;
}

/** Runs `use` against a dev server of `root`, behind a real HTTP server; what Vite does not answer is the app's 404. */
async function serving<T>(
  use: (server: Running) => Promise<T>,
  config: InlineConfig = {},
  options: MarmeonOptions = {},
  root = app(),
): Promise<T> {
  const { server: settings, resolve, plugins = [], ...rest } = config;
  const vite = await createServer({
    root,
    configFile: false,
    logLevel: 'silent',
    appType: 'custom',
    optimizeDeps: { noDiscovery: true },
    ...rest,
    resolve: {
      alias: [
        { find: '/al', replacement: join(root, 'modules/demo/migrations') },
        { find: '/rel', replacement: '/modules/demo/migrations' },
        { find: /^\/re\/(.*)$/, replacement: `${root}/modules/demo/$1` },
      ],
      ...resolve,
    },
    server: { middlewareMode: true, cors: false, hmr: false, ws: false, ...settings },
    plugins: [...marmeon({ entries: { client: 'bootstrap/client.ts', ssr: 'bootstrap/ssr.ts' }, ...options }), ...plugins],
  });
  const http = createHttpServer((req, res) =>
    vite.middlewares(req, res, () => {
      res.statusCode = 404;
      res.end('app');
    }),
  );

  const overlay: Running['overlay'] = [];

  vi.spyOn(vite.ws, 'send').mockImplementation((payload: unknown) => {
    const sent = payload as { type?: string; err?: Running['overlay'][number] };

    if (sent.type === 'error') overlay.push(sent.err!);
  });

  try {
    await new Promise<void>((done) => http.listen(0, '127.0.0.1', done));
    const { port } = http.address() as AddressInfo;
    const get = (path: string, headers: Record<string, string> = {}, method = 'GET') =>
      new Promise<Answer>((done, fail) => {
        const sent = request({ host: '127.0.0.1', port, path, headers, method, agent: false }, (answer) => {
          let body = '';

          answer.setEncoding('utf8');
          answer.on('data', (chunk) => (body += chunk));
          answer.on('end', () => done({ status: answer.statusCode!, headers: answer.headers, body }));
        });

        sent.on('error', fail);
        sent.end();
      });

    return await use({ root, vite, overlay, get });
  } finally {
    http.closeAllConnections();
    http.close();
    await vite.close();
  }
}

const document = { 'sec-fetch-dest': 'document' };
const script = { 'sec-fetch-dest': 'script' };

/** The dev server sends this status and nothing of the file. */
async function expectRefused({ get }: Running, path: string, status = 403, headers?: Record<string, string>) {
  const answer = await get(path, headers);

  expect({ path, status: answer.status, leaked: answer.body.includes(MARKER) }).toEqual({ path, status, leaked: false });

  return answer;
}

/**
 * A module request fails the way a transform does: the overlay gets the error, and Vite, in middleware mode, hands the request
 * on to the app.
 */
async function expectFailed(server: Running, path: string, rel: string, headers?: Record<string, string>) {
  await expectRefused(server, path, 404, headers);

  const error = server.overlay.at(-1);

  expect(error?.message).toContain(`[marmeon] ${rel} — `);
  expect(error?.message).toContain('is server code, and the browser loads it');
  expect(error?.pluginCode).toBe('(source withheld: server code)');
  expect(JSON.stringify(error)).not.toContain(MARKER);

  return error!;
}

function ignoresCase(): boolean {
  const dir = tempDir('marmeon-server-requests-');

  writeFileSync(join(dir, 'case.txt'), '');

  return existsSync(join(dir, 'CASE.TXT'));
}

describe('a request for a server file in development', () => {
  it.each<[string, (root: string) => string, number?, Record<string, string>?]>([
    ['its path', () => `/${MIGRATION}`],
    ['an SVG', () => '/modules/demo/mail/logo.svg'],
    ['?raw', () => `/${MIGRATION}?raw`],
    ['?url', () => `/${MIGRATION}?url`],
    ['a percent escape', () => '/modules/demo/migrations/%30001.sql'],
    ['dot and empty segments', () => '/modules/./demo//migrations/0001.sql'],
    ['a parent segment', () => `/x/../${MIGRATION}`],
    ['an empty segment before a parent segment', (root) => `/@fs${root}/modules/demo/migrations//../0001.sql`],
    ['a trailing slash', (root) => `/@fs${root}/${MIGRATION}/`],
    ['a folder that has an index file', (root) => `/@fs${root}/modules/demo/jobs`],
    ['/@fs/', (root) => `/@fs${root}/${MIGRATION}`],
    ['/@fs/ with backslashes', (root) => `/@fs${root}/modules\\demo\\migrations\\0001.sql`],
    ['/@fs/ with an encoded parent segment', (root) => `/@fs/${root}/modules/demo/x/%2e%2e/migrations/0001.sql`],
    ['/@fs/ normalised away', (root) => `/@fs/../abcd${root}/${MIGRATION}`],
    ['an HTML file through /@fs/', (root) => `/@fs${root}/modules/demo/mail/t.html`],
    ['a string alias', () => '/al/0001.sql'],
    ['a RegExp alias', () => '/re/migrations/0001.sql'],
    ['an alias to a path below the root', () => '/rel/0001.sql'],
    ['a name that keeps a percent escape', () => '/modules/demo/migrations/a%23.sql'],
    ['a script as a document', () => '/modules/demo/config.ts', 403, document],
    ['a link to a script as a document', () => '/modules/demo/views/lnk.ts', 403, document],
    ['a file whose real path cannot be found', () => '/modules/demo/views/sql/unresolvable.sql'],
  ])('is refused for %s', async (_, path, status, headers) => {
    await serving((server) => expectRefused(server, path(server.root), status, headers));
  });

  it.each<[string, string, string, Record<string, string>?]>([
    ['?import', `/${MIGRATION}?import&raw`, MIGRATION],
    ['?import on an SVG', '/modules/demo/mail/logo.svg?import', 'modules/demo/mail/logo.svg'],
    ['a script as a module', '/modules/demo/config.ts', 'modules/demo/config.ts', script],
    ['a plain .sql as a script', `/${MIGRATION}`, MIGRATION, script],
    ['a script without Sec-Fetch-Dest', '/modules/demo/config.ts?raw', 'modules/demo/config.ts'],
  ])('fails the module request for %s with an error for the overlay', async (_, path, rel, headers) => {
    await serving((server) => expectFailed(server, path, rel, headers));
  });

  // The transform never sees these: only the middleware refuses them.
  it.each<[string, (root: string) => string, string?]>([
    ['/@fs/ normalised away', (root) => `/@fs/../abcd${root}/${MIGRATION}`],
    ['/@fs/ normalised away, with ?import', (root) => `/@fs/../abcd${root}/${MIGRATION}?import`],
    ['an empty segment before a parent segment', (root) => `/@fs${root}/modules/demo/migrations//../0001.sql`],
    ['a folder that has an index file', (root) => `/@fs${root}/modules/demo/jobs`, 'modules/demo/jobs/index'],
  ])('fails the script request for %s with an error for the overlay', async (_, path, rel = MIGRATION) => {
    await serving((server) => expectFailed(server, path(server.root), rel, script));
  });

  // The `/@fs/` middleware finds no such absolute file, rewrites the URL to the rest and passes it on.
  it.each<[string, (root: string) => string, InlineConfig?, Record<string, string>?]>([
    ['a script', () => '/@fs/config/app.ts', {}, document],
    ['a .sql', () => `/@fs/${MIGRATION}`],
    ['a .sql with ?raw', () => `/@fs/${MIGRATION}?raw`],
    ['a folder that has an index file', () => '/@fs/modules/demo/jobs'],
    ['a doubled slash', () => '/@fs//config/app.ts', {}, document],
    ['a percent-encoded letter', () => '/@fs/config/%61pp.ts', {}, document],
    ['a parent segment after the prefix', () => '/@fs/../abcd/config/app.ts', {}, document],
    ['a parent segment inside', () => '/@fs/public/../config/app.ts', {}, document],
    ['a string alias', () => '/@fs/al/0001.sql'],
    ['a RegExp alias', () => '/@fs/re/migrations/0001.sql'],
    ['an alias to a path below the root', () => '/@fs/rel/0001.sql'],
    ['a base', () => `/b/@fs/${MIGRATION}`, { base: '/b/' }],
    ['a folder with an HTML index', () => '/@fs/config/', { appType: 'spa' }],
    ['a second prefix', (root) => `/@fs/@fs${root}/config/index.html`, { appType: 'spa' }, { accept: 'text/css' }],
  ])('is refused behind /@fs/ for %s', async (_, path, config, headers) => {
    await serving((server) => expectRefused(server, path(server.root), 403, headers), config);
  });

  it('is judged in linear time for a URL of many /@fs/ prefixes', async () => {
    await serving(async ({ vite }) => {
      expect(requestedFiles('/@fs'.repeat(3000), vite.config).length).toBeLessThan(100);
    });
  });

  it.skipIf(!ignoresCase())('is refused for another letter case', async () => {
    await serving(async (server) => {
      await expectRefused(server, '/Modules/demo/migrations/0001.sql');
      await expectRefused(server, '/modules/demo/Config.ts', 403, document);
      await expectRefused(server, `/@fs${server.root.toUpperCase()}/${MIGRATION}`);
    });
  });

  it('says why, in plain text that a browser does not sniff', async () => {
    await serving(async (server) => {
      const answer = await expectRefused(server, `/${MIGRATION}`);

      expect(answer.headers['content-type']).toBe('text/plain; charset=utf-8');
      expect(answer.headers['x-content-type-options']).toBe('nosniff');
      expect(answer.body).toBe(
        `[marmeon] ${MIGRATION} is server code: the dev server does not send it. See docs/vite.md#server-code-in-the-browser.`,
      );
    });
  });

  it.each(['HEAD', 'POST'])('is refused for %s', async (method) => {
    await serving(async ({ get }) => {
      const answer = await get(`/${MIGRATION}`, {}, method);

      expect([answer.status, answer.body.includes(MARKER)]).toEqual([403, false]);
    });
  });

  it.each<[string, InlineConfig['server']]>([
    ['fs.strict is false', { fs: { strict: false } }],
    ['the app has its own fs.allow and fs.deny', { fs: { allow: ['/'], deny: ['*.nothing'] } }],
  ])('is refused when %s', async (_, settings) => {
    await serving(
      async (server) => {
        await expectRefused(server, `/${MIGRATION}`);
        await expectRefused(server, `/@fs${server.root}/${MIGRATION}`);
      },
      { server: settings },
    );
  });

  it('is refused with and without the base', async () => {
    await serving(
      async (server) => {
        await expectRefused(server, `/app/${MIGRATION}`);
        await expectRefused(server, `/${MIGRATION}`);
        await expectRefused(server, `/app/@fs${server.root}/${MIGRATION}`);
        await expectRefused(server, '/app/modules/demo/config.ts', 403, document);
      },
      { base: '/app/' },
    );
  });

  it("is refused where Vite's HTML middlewares would send it", async () => {
    await serving(
      async (server) => {
        await expectRefused(server, '/modules%2Fdemo%2Fmail%2Ft.html');
        await expectRefused(server, '/modules/demo/mail/t');
        await expectRefused(server, '/config/');
      },
      { appType: 'mpa' },
    );
  });

  it('is refused for a link added to publicDir after the start', async () => {
    await serving(async (server) => {
      const { root, vite, get } = server;

      symlinkSync(`../${MIGRATION}`, join(root, 'public/late.sql'));
      writeFileSync(join(root, 'public/late.txt'), 'a-late-file');

      // The test reports the files itself: on Linux, Vite's watcher misses a file made between its first read of a directory and its
      // watch on it, and its `ready` event comes before that watch.
      for (const name of ['late.sql', 'late.txt']) vite.watcher.emit('add', join(root, 'public', name));

      // Vite's public middleware sends a late file once Vite has handled its event; the link's event came first.
      await vi.waitFor(async () => expect(await get('/late.txt')).toMatchObject({ status: 200, body: 'a-late-file' }), {
        timeout: 20_000,
      });

      await expectRefused(server, '/late.sql');
    });
  });

  it('names a small server SVG in a style sheet by its URL, which is then refused', async () => {
    const root = app();

    writeFileSync(join(root, 'modules/demo/views/style.css'), ".a { background: url('../mail/logo.svg'); }\n");
    await serving(
      async (server) => {
        const style = await server.get('/modules/demo/views/style.css', { accept: 'text/css' });

        expect(style.body).toContain('/modules/demo/mail/logo.svg');
        expect(style.body).not.toContain('data:image');
        await expectRefused(server, '/modules/demo/mail/logo.svg');
      },
      {},
      {},
      root,
    );
  });

  it('names a small server SVG by its URL in a style sheet the server renders', async () => {
    await serving(async ({ vite }) => {
      const css = (await vite.ssrLoadModule('/modules/demo/views/s.css?inline')).default as string;

      expect(css).toContain('/modules/demo/mail/logo.svg');
      expect(css).not.toContain('data:image');
    });
  });

  it('fails a module that a virtual module imports, naming the importer and carrying no source', async () => {
    await serving(
      async (server) => {
        expect((await server.get('/@id/__x00__virtual:loader', script)).status).toBe(200);

        const error = await expectFailed(server, '/modules/demo/config.ts', 'modules/demo/config.ts', script);

        expect(error.message).toContain('the browser loads it (imported by virtual:loader)');
      },
      {
        plugins: [
          {
            name: 'loader',
            resolveId: (id) => (id === 'virtual:loader' ? '\0virtual:loader' : undefined),
            load: (id) => (id === '\0virtual:loader' ? "import '/modules/demo/config.ts';" : undefined),
          },
        ],
      },
    );
  });
});

describe('a request the dev server still answers', () => {
  it.each<[string, string, string, Record<string, string>?]>([
    ['a page module with its source map', '/modules/demo/views/Home.tsx', 'sourceMappingURL=data:', script],
    ['a page module after an edit', '/modules/demo/views/Home.tsx?t=1700000000000', 'the-page', script],
    ['a style sheet beside a page', '/modules/demo/views/style.css', 'color: red', { accept: 'text/css' }],
    ['an image beside a page', '/modules/demo/views/logo.svg', '<svg'],
    ['a file of publicDir', '/robots.txt', 'User-agent'],
    ['a sample in publicDir named like a repository', '/samples/UserRepository.ts', 'a-sample'],
    ["Vite's client", '/@vite/client', 'createHotContext', script],
    ['a file taken out with "!"', '/modules/demo/jobs/labels.ts?raw', 'a-label'],
    ['a module taken out with "!"', '/modules/demo/jobs/labels.ts', 'a-label', script],
  ])('sends %s', async (_, path, content, headers) => {
    await serving(async ({ get }) => {
      const answer = await get(path, headers);

      expect(answer.status).toBe(200);
      expect(answer.body).toContain(content);
    });
  });

  it('sends a client file, and a package file outside the root that Vite allows, through /@fs/', async () => {
    const outside = realpathSync(tempDir('marmeon-server-requests-'));

    writeFileSync(join(outside, 'index.js'), "export default 'from-a-package';\n");
    const root = app();

    await serving(
      async ({ get }) => {
        for (const [path, content] of [
          [`/@fs${root}/modules/demo/views/Home.tsx`, 'the-page'],
          [`/@fs${outside}/index.js`, 'from-a-package'],
        ] as const) {
          const answer = await get(path, script);

          expect({ path, status: answer.status }).toEqual({ path, status: 200 });
          expect(answer.body).toContain(content);
        }
      },
      { server: { fs: { allow: [root, outside] } } },
      {},
      root,
    );
  });

  it.each(['/config', '/config/app', '/config/sub'])('leaves the route %s to the app', async (path) => {
    await serving(async ({ get }) => {
      expect(await get(path)).toMatchObject({ status: 404, body: 'app' });
    });
  });

  it('lets the server load a server module', async () => {
    await serving(async ({ vite }) => {
      expect((await vite.ssrLoadModule('/config/app.ts')).default).toBe(MARKER);
    });
  });

  it('adds no middleware under test: true', async () => {
    await serving(
      async ({ get }) => {
        expect((await get(`/${MIGRATION}`)).status).toBe(200);
      },
      {},
      { test: true },
    );
  });
});
