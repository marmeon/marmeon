import { existsSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createServer, isRunnableDevEnvironment, type Plugin, type ViteDevServer } from 'vite';
import { afterAll, describe, expect, it } from 'vitest';
import { marmeon, type MarmeonOptions } from './plugin.ts';
import { valueImports } from './server-imports.ts';
import { tempDir } from '../../../scripts/test/temp-dir.js';

const temporary: string[] = [];
const servers: ViteDevServer[] = [];

afterAll(async () => {
  for (const server of servers) await server.close();
  for (const dir of temporary) rmSync(dir, { recursive: true, force: true });
});

const CONTROLLER = "export class ShowHomeController {\n  handle() {\n    return 'server-only-secret';\n  }\n}\n";

/** A tiny app: a controller (server code) and a page; `files` overrides or adds. */
function app(files: Record<string, string>): string {
  const root = realpathSync(tempDir('marmeon-server-imports-'));

  temporary.push(root);
  const all: Record<string, string> = {
    'package.json': JSON.stringify({ name: 'fixture', private: true, type: 'module' }),
    'bootstrap/client.ts': "import pages from 'virtual:marmeon/pages';\nfor (const load of Object.values(pages)) void load();\n",
    'bootstrap/ssr.ts':
      "import { ShowHomeController } from '../modules/demo/controllers/ShowHomeController.ts';\nexport const render = () => new ShowHomeController().handle();\n",
    'modules/demo/controllers/ShowHomeController.ts': CONTROLLER,
    'modules/demo/views/Home.tsx':
      "import type { ShowHomeController } from '../controllers/ShowHomeController.ts';\nexport default (props: ReturnType<ShowHomeController['handle']>) => props;\n",
    ...files,
  };

  for (const [path, content] of Object.entries(all)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }

  return root;
}

async function serve(root: string, options: MarmeonOptions = {}, others: Plugin[] = []): Promise<ViteDevServer> {
  const server = await createServer({
    root,
    configFile: false,
    logLevel: 'silent',
    appType: 'custom',
    server: { middlewareMode: true, hmr: false, ws: false },
    plugins: [...others, ...marmeon({ entries: { client: 'bootstrap/client.ts', ssr: 'bootstrap/ssr.ts' }, ...options })],
  });

  servers.push(server);

  return server;
}

/** Loads a module as SSR does (and Vitest with `marmeon({ test: true })`): through the server environment's runner. */
function ssrImport(server: ViteDevServer, path: string): Promise<unknown> {
  const ssr = server.environments.ssr!;

  if (!isRunnableDevEnvironment(ssr)) throw new Error('not runnable');

  return ssr.runner.import(path);
}

/** Whether the file system of the temporary directory opens a file by a name in another letter case. */
function ignoresCase(): boolean {
  const dir = tempDir('marmeon-server-imports-');

  temporary.push(dir);
  writeFileSync(join(dir, 'case.txt'), '');

  return existsSync(join(dir, 'CASE.TXT'));
}

const message = (error: unknown) => (error as Error).message;
const DIRECT =
  "[marmeon] modules/demo/views/Home.tsx:1:1 — imports modules/demo/controllers/ShowHomeController.ts as a value: a controller is server code, and a value import bundles it — with everything it imports — into the browser. A class is a value even where only its type is used: write import type { ShowHomeController } from '../controllers/ShowHomeController.ts'. If the browser needs a value from it, move that value into a module both sides import.";

describe('valueImports()', () => {
  it('finds what loads a module at runtime — not import type, export type or a typeof import()', () => {
    const code = [
      "import type { A } from './a.ts';",
      "import { type B } from './b.ts';",
      "import C, { D, type E } from './c.ts';",
      "import './side.ts';",
      "export type { F } from './f.ts';",
      "export { G } from './g.ts';",
      "export * from './h.ts';",
      "export type * from './i.ts';",
      "const lazy = () => import('./j.ts');",
      "type K = typeof import('./k.ts');",
      'const computed = (name: string) => import(name);',
    ].join('\n');

    expect(valueImports(code, 'x.ts').map((found) => `${found.line}:${found.column} ${found.specifier}`)).toEqual([
      '2:1 ./b.ts',
      '3:1 ./c.ts',
      '4:1 ./side.ts',
      '6:1 ./g.ts',
      '7:1 ./h.ts',
      '9:20 ./j.ts',
    ]);
    const hints = valueImports(code, 'x.ts').map((found) => found.hint);

    expect(hints[0]).toContain(
      "`import { type … }` still loads the module (verbatimModuleSyntax keeps it as `import {} from …`): write import type { B } from './b.ts'.",
    );
    // A default and named ones need two type imports.
    expect(hints[1]).toContain("write import type C from './c.ts'; import type { D, E } from './c.ts'.");
    expect(hints[2]).toContain('side effects only');
    expect(hints[3]).toContain("export type { … } from './g.ts'");
    expect(hints[5]).toContain('import() loads it in the browser');
  });
});

describe('valueImports() and new URL()', () => {
  it("finds new URL('<literal>', import.meta.url) — Vite reads that file as an asset — and no other URL", () => {
    const code = [
      "const a = new URL('./a.ts', import.meta.url);",
      'const b = new URL(`./b.ts`, import.meta.url);',
      "const c = new URL('./c.ts', document.baseURI);",
      'const d = new URL(name, import.meta.url);',
      "const e = () => new Worker(new URL('./e.ts', import.meta.url), { type: 'module' });",
      "const f = new Other('./f.ts', import.meta.url);",
      'const g = new URL(`./${name}.ts`, import.meta.url);',
      "const h = new URL('h.ts', import.meta.url);",
      "const i = new URL(/* @vite-ignore */ './i.ts', import.meta.url);",
      "const j = new URL('/public/j.ts', import.meta.url);",
      "const k = new URL('https://example.com/k.ts', import.meta.url);",
      "const l = new URL( // @vite-ignore\n'./l.ts', import.meta.url);",
      "const m = new URL('./m.ts', import.meta.url, 1);",
      "const n = new /* @vite-ignore */ URL('./n.ts', import.meta.url);",
      "const o = new URL('./o.ts#x/y?z', import.meta.url);",
      "const p = new URL('@app/p.ts', import.meta.url);",
      "const q = new URL /* @vite-ignore */ ('./q.ts', import.meta.url);",
      "const r = new URL(/* a */ /* @vite-ignore */ './r.ts', import.meta.url);",
      "const s = new URL(/* see // @vite-ignore */ './s.ts', import.meta.url);",
      "const t = new URL('./t.ts', import.meta\n.url);",
      "const u = new URL('./u.ts', import . meta . url);",
    ].join('\n');

    // One entry per edge, as written (cut at the first `?` or `#`, like Vite's cleanUrl); which file it means is decided on resolving.
    expect(valueImports(code, 'x.ts').map((found) => `${found.line}:${found.column} ${found.specifier}`)).toEqual([
      '1:11 ./a.ts',
      '2:11 ./b.ts',
      '5:28 ./e.ts',
      '8:11 h.ts',
      '10:11 /public/j.ts',
      '15:11 ./n.ts',
      '16:11 ./o.ts#x/y?z',
      '17:11 @app/p.ts',
      '18:11 ./q.ts',
      '20:11 ./s.ts',
      '21:11 ./t.ts',
      '23:11 ./u.ts',
    ]);
  });
});

describe('valueImports() and new URL() across lines', () => {
  it('finds import.meta.url written over two lines — the pre-filter must not look for the one-line form', () => {
    expect(
      valueImports("export const u = new URL('./u.ts', import.meta\n.url);\n", 'x.ts').map((found) => found.specifier),
    ).toEqual(['./u.ts']);
  });
});

describe('server imports while serving', () => {
  it('fails a page that imports a controller as a value — in the browser environment (the overlay shows it)', async () => {
    const root = app({
      'modules/demo/views/Home.tsx':
        "import { ShowHomeController } from '../controllers/ShowHomeController.ts';\nexport default (props: ReturnType<ShowHomeController['handle']>) => props;\n",
    });
    const server = await serve(root);
    const error = await server.environments
      .client!.transformRequest('/modules/demo/views/Home.tsx')
      .catch((caught: unknown) => caught);

    expect(message(error)).toBe(DIRECT);
    expect((error as { plugin?: string }).plugin).toBe('marmeon:server-imports');
  });

  const transformError = async (files: Record<string, string>, links: Record<string, string> = {}, preserveSymlinks = false) => {
    const root = app(files);

    for (const [path, target] of Object.entries(links)) symlinkSync(target, join(root, path));
    const server = await createServer({
      root,
      configFile: false,
      logLevel: 'silent',
      appType: 'custom',
      server: { middlewareMode: true, hmr: false, ws: false },
      resolve: { preserveSymlinks },
      plugins: marmeon({ entries: { client: 'bootstrap/client.ts', ssr: 'bootstrap/ssr.ts' } }),
    });

    servers.push(server);

    return server.environments.client!.transformRequest('/modules/demo/views/Home.tsx').then(
      () => undefined,
      (caught: unknown) => message(caught),
    );
  };

  it('judges a link by the file it opens, also with resolve.preserveSymlinks', async () => {
    const page = "import value from './link.ts';\nexport default () => value;\n";

    expect(
      await transformError(
        { 'modules/demo/config.ts': SECRET_CONFIG, 'modules/demo/views/Home.tsx': page },
        { 'modules/demo/views/link.ts': '../config.ts' },
        true,
      ),
    ).toContain("imports modules/demo/config.ts as a value: a module's config");
    expect(
      await transformError(
        { 'modules/demo/shared.ts': 'export default 1;\n', 'modules/demo/views/Home.tsx': page },
        { 'modules/demo/views/link.ts': '../shared.ts' },
        true,
      ),
    ).toBeUndefined();
  });

  it('refuses new URL() of a link to a server module, also with resolve.preserveSymlinks', async () => {
    const error = await transformError(
      {
        'modules/demo/config.ts': SECRET_CONFIG,
        'modules/demo/views/Home.tsx': "export default () => new URL('./link.ts', import.meta.url).href;\n",
      },
      { 'modules/demo/views/link.ts': '../config.ts' },
      true,
    );

    expect(error).toContain('names modules/demo/config.ts in new URL(');
  });

  it('counts a link among the pages as a page in a server environment', async () => {
    const root = app({
      'modules/demo/jobs/page.tsx':
        "import { ShowHomeController } from '../controllers/ShowHomeController.ts';\nexport default () => ShowHomeController.name;\n",
    });

    rmSync(join(root, 'modules/demo/views/Home.tsx'));
    symlinkSync('../jobs/page.tsx', join(root, 'modules/demo/views/Home.tsx'));
    const server = await serve(root, {}, [{ name: 'test:links', config: () => ({ resolve: { preserveSymlinks: true } }) }]);

    await expect(ssrImport(server, '/modules/demo/views/Home.tsx')).rejects.toThrow(
      '[marmeon] modules/demo/views/Home.tsx:1:1 — imports modules/demo/controllers/ShowHomeController.ts as a value',
    );
  });

  it.skipIf(!ignoresCase())('refuses a server module written in another letter case, and names it as on disk', async () => {
    const files = { 'modules/demo/config.ts': SECRET_CONFIG };
    const config = await transformError({
      ...files,
      'modules/demo/views/Home.tsx': "import c from '../Config.ts';\nexport default () => c;\n",
    });
    const controller = await transformError({
      'modules/demo/views/Home.tsx':
        "import { ShowHomeController } from '../Controllers/ShowHomeController.ts';\nexport default () => ShowHomeController;\n",
    });

    expect(config).toContain("imports modules/demo/config.ts as a value: a module's config");
    expect(controller).toContain('imports modules/demo/controllers/ShowHomeController.ts as a value: a controller');
  });

  it('lets import type and type re-exports through, and server code import anything', async () => {
    const root = app({
      'modules/demo/views/Types.tsx':
        "export type { ShowHomeController } from '../controllers/ShowHomeController.ts';\nexport type * from '../controllers/ShowHomeController.ts';\n",
    });
    const server = await serve(root);

    await expect(server.environments.client!.transformRequest('/modules/demo/views/Home.tsx')).resolves.toBeTruthy();
    await expect(server.environments.client!.transformRequest('/modules/demo/views/Types.tsx')).resolves.toBeTruthy();
    // The SSR entry is server code: it may import the controller.
    await expect(ssrImport(server, '/bootstrap/ssr.ts')).resolves.toBeTruthy();
  });

  it('follows client code into the modules it imports: view → helper → controller names the helper and the chain', async () => {
    const root = app({
      'modules/demo/helpers.ts':
        "import { ShowHomeController } from './controllers/ShowHomeController.ts';\nexport const label = () => ShowHomeController.name;\n",
      'modules/demo/views/Home.tsx': "import { label } from '../helpers.ts';\nexport default () => label();\n",
    });
    const server = await serve(root);

    await server.environments.client!.transformRequest('/modules/demo/views/Home.tsx');
    const error = await server.environments
      .client!.transformRequest('/modules/demo/helpers.ts')
      .catch((caught: unknown) => caught);

    expect(message(error)).toContain(
      '[marmeon] modules/demo/helpers.ts:1:1 — imports modules/demo/controllers/ShowHomeController.ts as a value (modules/demo/helpers.ts is client code: modules/demo/views/Home.tsx → modules/demo/helpers.ts): a controller is server code',
    );
  });

  it('checks pages in server environments too (SSR, tests with marmeon({ test: true })) — also through modules loaded before as server code', async () => {
    const files = {
      'modules/demo/helpers.ts':
        "import { ShowHomeController } from './controllers/ShowHomeController.ts';\nexport const label = () => ShowHomeController.name;\n",
      'modules/demo/views/Home.tsx': "import { label } from '../helpers.ts';\nexport default () => label();\n",
    };

    for (const test of [false, true]) {
      const server = await serve(app(files), { test });

      await expect(ssrImport(server, '/modules/demo/views/Home.tsx')).rejects.toThrow(
        '[marmeon] modules/demo/helpers.ts:1:1 — imports modules/demo/controllers/ShowHomeController.ts as a value',
      );

      // The helper is server code first (a controller's import): fine. A page that imports it later fails all the same.
      const later = await serve(app(files), { test });

      await expect(ssrImport(later, '/modules/demo/helpers.ts')).resolves.toBeTruthy();
      await expect(ssrImport(later, '/modules/demo/views/Home.tsx')).rejects.toThrow(
        '(modules/demo/helpers.ts is client code: modules/demo/views/Home.tsx → modules/demo/helpers.ts)',
      );
    }
  });

  it('judges the target of new URL() only: a file it names is no client code, so what that file imports is not refused', async () => {
    const files = {
      'modules/demo/examples/demo.ts':
        "import { ShowHomeController } from '../controllers/ShowHomeController.ts';\nexport const name = ShowHomeController.name;\n",
      'modules/demo/views/Home.tsx': "export default () => new URL('../examples/demo.ts', import.meta.url).href;\n",
    };

    for (const test of [false, true]) {
      const server = await serve(app(files), { test });

      // The file is server code first (the examples may import anything); the page that names it must not turn it into client code.
      await expect(ssrImport(server, '/modules/demo/examples/demo.ts'), String(test)).resolves.toBeTruthy();
      await expect(ssrImport(server, '/modules/demo/views/Home.tsx'), String(test)).resolves.toBeTruthy();
    }
  });

  it('lets a test beside a page import a controller in a server environment — unless a page imports the test', async () => {
    const test =
      "import { ShowHomeController } from '../controllers/ShowHomeController.ts';\nexport const name = ShowHomeController.name;\n";
    const tests = {
      'modules/demo/views/Home.test.tsx': test,
      'modules/demo/views/Home.spec.tsx': test,
      'modules/demo/views/Home.type-test.tsx': test,
    };
    const server = await serve(app(tests), { test: true });

    for (const file of Object.keys(tests)) await expect(ssrImport(server, `/${file}`), file).resolves.toBeTruthy();

    const imported = await serve(
      app({ ...tests, 'modules/demo/views/Home.tsx': "import { name } from './Home.spec.tsx';\nexport default () => name;\n" }),
      { test: true },
    );

    await expect(ssrImport(imported, '/modules/demo/views/Home.tsx')).rejects.toThrow(
      '(modules/demo/views/Home.spec.tsx is client code: modules/demo/views/Home.tsx → modules/demo/views/Home.spec.tsx)',
    );
  });

  it('takes more server modules from marmeon({ serverModules }) — and fewer with !glob', async () => {
    const root = app({
      'modules/demo/services/Billing.ts': "export const billing = 'server-only';\n",
      'modules/demo/jobs/labels.ts': "export const labels = ['shared'];\n",
      'modules/demo/views/Home.tsx':
        "import { billing } from '../services/Billing.ts';\nimport { labels } from '../jobs/labels.ts';\nexport default () => [billing, labels];\n",
    });
    const plain = await serve(root);
    const error = await plain.environments
      .client!.transformRequest('/modules/demo/views/Home.tsx')
      .catch((caught: unknown) => caught);

    expect(message(error)).toContain(
      'modules/demo/views/Home.tsx:2:1 — imports modules/demo/jobs/labels.ts as a value: a job is server code',
    );
    expect(message(error)).not.toContain('Billing');

    const configured = await serve(root, { serverModules: ['modules/*/services/**', '!modules/demo/jobs/labels.ts'] });
    const other = await configured.environments
      .client!.transformRequest('/modules/demo/views/Home.tsx')
      .catch((caught: unknown) => caught);

    expect(message(other)).toContain(
      'modules/demo/views/Home.tsx:1:1 — imports modules/demo/services/Billing.ts as a value: a module matching modules/*/services/** is server code',
    );
    expect(message(other)).not.toContain('labels.ts');
  });

  it('takes the server folders package.json declares — in the browser environment and in tests (test: true) — and honours import type and !glob', async () => {
    const declared = ['modules/*/invoices/**', '!modules/demo/jobs/labels.ts'];
    const root = app({
      'package.json': JSON.stringify({ name: 'fixture', private: true, type: 'module', marmeon: { serverModules: declared } }),
      'modules/demo/invoices/Ctl.ts': "export const invoice = 'server-only';\n",
      'modules/demo/jobs/labels.ts': "export const labels = ['shared'];\n",
      'modules/demo/views/Home.tsx': "import { invoice } from '../invoices/Ctl.ts';\nexport default () => invoice;\n",
      'modules/demo/views/Labels.tsx': "import { labels } from '../jobs/labels.ts';\nexport default () => labels;\n",
      'modules/demo/views/Typed.tsx':
        "import type { invoice } from '../invoices/Ctl.ts';\nexport default (value?: typeof invoice) => value;\n",
    });
    const wanted =
      'imports modules/demo/invoices/Ctl.ts as a value: a module of package.json\'s "serverModules" (modules/*/invoices/**) is server code';
    const browser = await serve(root);
    const error = await browser.environments
      .client!.transformRequest('/modules/demo/views/Home.tsx')
      .catch((caught: unknown) => caught);

    expect(message(error)).toContain(wanted);
    await expect(browser.environments.client!.transformRequest('/modules/demo/views/Labels.tsx')).resolves.toBeTruthy();
    await expect(browser.environments.client!.transformRequest('/modules/demo/views/Typed.tsx')).resolves.toBeTruthy();

    const testing = await serve(root, { test: true });

    await expect(ssrImport(testing, '/modules/demo/views/Home.tsx')).rejects.toThrow(wanted);
    await expect(ssrImport(testing, '/modules/demo/views/Typed.tsx')).resolves.toBeTruthy();
    await expect(ssrImport(testing, '/modules/demo/views/Labels.tsx')).resolves.toBeTruthy();
  });

  it('adds the declaration and the option: both patterns apply', async () => {
    const root = app({
      'package.json': JSON.stringify({
        name: 'fixture',
        private: true,
        type: 'module',
        marmeon: { serverModules: ['modules/*/invoices/**'] },
      }),
      'modules/demo/invoices/Ctl.ts': "export const invoice = 'a';\n",
      'modules/demo/services/Billing.ts': "export const billing = 'b';\n",
      'modules/demo/views/A.tsx': "import { invoice } from '../invoices/Ctl.ts';\nexport default () => invoice;\n",
      'modules/demo/views/B.tsx': "import { billing } from '../services/Billing.ts';\nexport default () => billing;\n",
    });
    const server = await serve(root, { serverModules: ['modules/*/services/**'] });
    const a = await server.environments.client!.transformRequest('/modules/demo/views/A.tsx').catch((caught: unknown) => caught);
    const b = await server.environments.client!.transformRequest('/modules/demo/views/B.tsx').catch((caught: unknown) => caught);

    expect(message(a)).toContain('a module of package.json\'s "serverModules" (modules/*/invoices/**) is server code');
    expect(message(b)).toContain('a module matching modules/*/services/** is server code');
  });

  it('stops the server, in every mode, for a broken declaration (H14)', async () => {
    const invalid = app({ 'package.json': '{ "marmeon": nonsense' });

    await expect(serve(invalid)).rejects.toThrow('[marmeon:H14] package.json: is not valid JSON');
    await expect(serve(invalid, { test: true })).rejects.toThrow('[marmeon:H14]');
    const typo = app({ 'package.json': JSON.stringify({ name: 'fixture', marmeon: { serverModules: 'x' } }) });

    await expect(serve(typo)).rejects.toThrow('[marmeon:H14] package.json: "marmeon"."serverModules" is not a list of globs');
    await expect(serve(typo, { test: true })).rejects.toThrow('[marmeon:H14]');
  });

  it('refuses a value import of @marmeon/mail or @marmeon/react/mail in client code — and lets import type through', async () => {
    for (const specifier of ['@marmeon/mail', '@marmeon/react/mail']) {
      const root = app({
        'modules/demo/views/Home.tsx': `import { toMjml } from '${specifier}';\nexport default () => toMjml;\n`,
      });
      const server = await serve(root);
      const error = await server.environments
        .client!.transformRequest('/modules/demo/views/Home.tsx')
        .catch((caught: unknown) => caught);

      expect(message(error)).toContain(
        `[marmeon] modules/demo/views/Home.tsx:1:1 — imports ${specifier} as a value: the mail package is server code`,
      );
      expect(message(error)).toContain('A mail is composed on the server: render it in modules/<module>/mail/');

      const types = app({
        'modules/demo/views/Home.tsx': `import type { Mailable } from '${specifier}';\nexport type { Mailable } from '${specifier}';\nexport default (props: Mailable) => props;\n`,
      });

      await expect(
        (await serve(types)).environments.client!.transformRequest('/modules/demo/views/Home.tsx'),
      ).resolves.toBeTruthy();
    }
  });

  it('refuses the mail packages behind a helper that a page imports, and in a server environment too', async () => {
    const files = {
      'modules/demo/helpers.ts': "import { Mailer } from '@marmeon/mail';\nexport const label = () => Mailer.name;\n",
      'modules/demo/views/Home.tsx': "import { label } from '../helpers.ts';\nexport default () => label();\n",
    };
    const server = await serve(app(files), { test: true });

    await expect(ssrImport(server, '/modules/demo/views/Home.tsx')).rejects.toThrow(
      '[marmeon] modules/demo/helpers.ts:1:1 — imports @marmeon/mail as a value',
    );
  });
});

const SECRET_CONFIG = "export default { apiKey: 'server-only-config-secret' };\n";

/** A plugin of the app (not one of Marmeon's): `virtual:test/leak` loads the config, `leak-config` names it. */
const leaking: Plugin = {
  name: 'test:leak',
  enforce: 'pre',
  resolveId(source) {
    if (['virtual:test/leak', 'virtual:test/leak?v=1', 'virtual:test/leak-hash'].includes(source)) return `\0${source}`;
    if (source === 'leak-config') return `${this.environment.config.root}/modules/demo/config.ts`;

    return undefined;
  },
  load(id) {
    if (id === '\0virtual:test/leak-hash') return "import config from '/modules/demo/config.ts#x';\nexport default config;\n";
    if (id.startsWith('\0virtual:test/leak')) return "import config from '/modules/demo/config.ts';\nexport default config;\n";

    return undefined;
  },
};
const LEAKING_FILES = {
  'modules/demo/config.ts': SECRET_CONFIG,
  'modules/demo/controllers/Show.test.ts': "export const name = 'a test';\n",
};
const REFUSED =
  "[marmeon] modules/demo/config.ts — a module's config (read from the server's environment) is server code, and the browser loads it";

describe("a server module the browser environment loads through a module that is not the app's", () => {
  it('refuses it in the browser environment, naming the module and the virtual importer, without its source', async () => {
    const server = await serve(app(LEAKING_FILES), {}, [leaking]);
    const client = server.environments.client!;

    await client.transformRequest('virtual:test/leak');
    const error = await client.transformRequest('/modules/demo/config.ts').catch((caught: unknown) => caught);

    expect(message(error)).toContain(REFUSED);
    expect(message(error)).toContain('imported by virtual:test/leak)');
    expect(message(error)).not.toContain('server-only-config-secret');
    expect(message(error)).not.toContain('\n');
    expect((error as { frame?: string }).frame).toBeUndefined();
    expect((error as { plugin?: string }).plugin).toBe('marmeon:server-imports');
  });

  it("refuses it behind a bare specifier a plugin resolves to the app's file", async () => {
    const server = await serve(
      app({
        ...LEAKING_FILES,
        'modules/demo/views/Home.tsx': "import config from 'leak-config';\nexport default () => config;\n",
      }),
      {},
      [leaking],
    );
    const client = server.environments.client!;

    await client.transformRequest('/modules/demo/views/Home.tsx');
    const error = await client.transformRequest('/modules/demo/config.ts').catch((caught: unknown) => caught);

    expect(message(error)).toContain(REFUSED);
    expect(message(error)).toContain('imported by modules/demo/views/Home.tsx)');
  });

  it('refuses it with ?raw too', async () => {
    const server = await serve(app(LEAKING_FILES), {}, [leaking]);
    const error = await server.environments
      .client!.transformRequest('/modules/demo/config.ts?raw')
      .catch((caught: unknown) => caught);

    expect(message(error)).toContain(REFUSED);
  });

  it('refuses it behind a #fragment a plugin adds to the path', async () => {
    const server = await serve(app(LEAKING_FILES), {}, [leaking]);
    const client = server.environments.client!;

    await client.transformRequest('virtual:test/leak-hash');
    const error = await client.transformRequest('/modules/demo/config.ts#x').catch((caught: unknown) => caught);

    expect(message(error)).toContain(REFUSED);
  });

  it('lets it through in server rendering', async () => {
    const server = await serve(app(LEAKING_FILES), {}, [leaking]);

    await expect(ssrImport(server, 'virtual:test/leak')).resolves.toMatchObject({
      default: { apiKey: 'server-only-config-secret' },
    });
  });

  it('lets it through with marmeon({ test: true }) — Vitest loads modules for itself', async () => {
    const server = await serve(app(LEAKING_FILES), { test: true }, [leaking]);
    const client = server.environments.client!;

    await expect(client.transformRequest('virtual:test/leak')).resolves.toBeTruthy();
    await expect(client.transformRequest('/modules/demo/config.ts')).resolves.toBeTruthy();
  });

  it('refuses a test file inside a server folder too, as it does for an import', async () => {
    const server = await serve(app(LEAKING_FILES), {}, [leaking]);
    const error = await server.environments
      .client!.transformRequest('/modules/demo/controllers/Show.test.ts')
      .catch((caught: unknown) => caught);

    expect(message(error)).toContain('[marmeon] modules/demo/controllers/Show.test.ts — ');
  });

  it('keeps the module source out of the error — message, pluginCode and every other field — for the file, ?raw and ?url', async () => {
    const server = await serve(app(LEAKING_FILES), {}, [leaking]);

    for (const url of ['/modules/demo/config.ts', '/modules/demo/config.ts?raw', '/modules/demo/config.ts?url']) {
      const error = (await server.environments.client!.transformRequest(url).catch((caught: unknown) => caught)) as Error;

      expect(message(error), url).toContain(REFUSED);
      expect(JSON.stringify({ ...error, message: error.message }), url).not.toContain('server-only-config-secret');
      expect((error as { pluginCode?: string }).pluginCode, url).not.toContain('server-only-config-secret');
    }
  });

  it('names a package file that loads it, from node_modules/, and an importer without its query', async () => {
    const server = await serve(
      app({
        ...LEAKING_FILES,
        'node_modules/pkg/package.json': JSON.stringify({ name: 'pkg', type: 'module', exports: './index.js' }),
        'node_modules/pkg/index.js': "import config from '/modules/demo/config.ts';\nexport default config;\n",
      }),
      {},
      [leaking],
    );
    const client = server.environments.client!;

    await client.transformRequest('/node_modules/pkg/index.js');
    const fromPackage = await client.transformRequest('/modules/demo/config.ts').catch((caught: unknown) => caught);

    expect(message(fromPackage)).toContain('imported by node_modules/pkg/index.js)');

    const queried = await serve(app(LEAKING_FILES), {}, [leaking]);

    await queried.environments.client!.transformRequest('virtual:test/leak?v=1');
    const error = await queried.environments
      .client!.transformRequest('/modules/demo/config.ts')
      .catch((caught: unknown) => caught);

    expect(message(error)).toContain('imported by virtual:test/leak)');
  });

  it('honours a !glob of serverModules for it', async () => {
    const server = await serve(app(LEAKING_FILES), { serverModules: ['!modules/demo/config.ts'] }, [leaking]);

    await expect(server.environments.client!.transformRequest('/modules/demo/config.ts')).resolves.toBeTruthy();
  });
});
