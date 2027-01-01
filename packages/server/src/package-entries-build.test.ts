import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { PageObject } from '@marmeon/http';
import { describe, expect, it } from 'vitest';
import { tempDir } from '../../../scripts/test/temp-dir.js';
import { createProductionRenderer } from './production.ts';

const repo = fileURLToPath(new URL('../../../', import.meta.url));
const vitePackage = dirname(createRequire(import.meta.url).resolve('vite/package.json'));

function write(root: string, files: Record<string, string>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
}

/** Builds an app with one package that has an entry of its own into `root`. */
function buildFixture(root: string): void {
  write(root, {
    'package.json': JSON.stringify({ name: 'fixture', private: true, type: 'module', dependencies: { 'status-board': '*' } }),
    'index.html': '<!doctype html><html><head><!--app-head--></head><body><div id="app"><!--app-html--></div></body></html>',
    'vite.config.ts': [
      "import { marmeon } from '@marmeon/vite';",
      "export default { plugins: [marmeon({ entries: { client: 'bootstrap/client.ts', ssr: 'bootstrap/ssr.ts' } })] };",
    ].join('\n'),
    'bootstrap/client.ts': [
      "import pages from 'virtual:marmeon/pages';",
      "document.title = 'APP_CLIENT_MARK';",
      'for (const load of Object.values(pages)) void load();',
    ].join('\n'),
    'bootstrap/ssr.ts': "export const render = async () => ({ html: '<p>app ssr</p>' });\n",
    'modules/demo/views/Home.tsx': "export default 'APP_PAGE_MARK';\n",
    'node_modules/status-board/package.json': JSON.stringify({
      name: 'status-board',
      type: 'module',
      exports: { './client': './dist/client.js', './ssr': './dist/ssr.js', './views/*': './dist/views/*.js' },
      marmeon: { namespace: 'status', entry: { client: './client', ssr: './ssr' }, views: './views' },
    }),
    'node_modules/status-board/dist/client.js': [
      "import pages from 'virtual:marmeon/pages/status';",
      "document.title = 'STATUS_CLIENT_MARK';",
      'for (const load of Object.values(pages)) void load();',
    ].join('\n'),
    'node_modules/status-board/dist/ssr.js': "export const render = async () => ({ html: '<p>status ssr</p>' });\n",
    'node_modules/status-board/dist/views/Index.js': "export default 'STATUS_PAGE_MARK';\n",
  });
  mkdirSync(join(root, 'node_modules/@marmeon'), { recursive: true });
  symlinkSync(vitePackage, join(root, 'node_modules/vite'), 'dir');
  symlinkSync(join(repo, 'packages/vite'), join(root, 'node_modules/@marmeon/vite'), 'dir');

  const env: Record<string, string | undefined> = { ...process.env };

  for (const key of Object.keys(env))
    if (key.startsWith('VITEST') || key === 'TEST' || key === 'NODE_ENV' || key === 'NODE_OPTIONS') delete env[key];
  const result = spawnSync(process.execPath, [join(repo, 'packages/cli/bin/marmeon.js'), 'build', '--no-typecheck'], {
    cwd: root,
    env,
    encoding: 'utf8',
    timeout: 60_000,
  });

  expect(`${result.stdout}${result.stderr}`).toContain('Built dist/client and dist/server');
  expect(result.status).toBe(0);
}

/** The text of every script the document names. */
const scriptsOf = (root: string, html: string) =>
  [...html.matchAll(/(?:src|href)="(\/assets\/[^"]+\.js)"/g)]
    .map((match) => readFileSync(join(root, 'dist/client', match[1]!), 'utf8'))
    .join('\n');

const page = (component: string) => ({ component, props: {}, url: '/', version: null }) as unknown as PageObject;

describe('createProductionRenderer reads a build with a package entry', () => {
  it(
    "renders the package's page with its own server entry, script and page chunk, and the app's page with the app's",
    { timeout: 90_000 },
    async () => {
      const root = tempDir('marmeon-package-entries-');

      buildFixture(root);
      const renderer = await createProductionRenderer({ root });

      expect(renderer.documentOf?.('status::Index')).toBe('status');
      const render = async (component: string) =>
        String(
          await renderer.render(page(component), new Request('http://h/'), { complete: true, onError() {}, onWarning() {} }),
        );
      const html = await render('status::Index');

      expect(html).toContain('<p>status ssr</p>');
      expect(html).not.toContain('<p>app ssr</p>');
      const scripts = scriptsOf(root, html);

      expect(scripts).toContain('STATUS_CLIENT_MARK');
      expect(scripts).toContain('STATUS_PAGE_MARK');
      expect(scripts).not.toContain('APP_CLIENT_MARK');
      expect(scripts).not.toContain('APP_PAGE_MARK');
      expect(renderer.documentOf?.('demo/Home')).toBe('app');
      const app = await render('demo/Home');

      expect(app).toContain('<p>app ssr</p>');
      expect(app).not.toContain('<p>status ssr</p>');
      const appScripts = scriptsOf(root, app);

      expect(appScripts).toContain('APP_CLIENT_MARK');
      expect(appScripts).toContain('APP_PAGE_MARK');
      expect(appScripts).not.toContain('STATUS_CLIENT_MARK');
      expect(appScripts).not.toContain('STATUS_PAGE_MARK');
    },
  );
});
