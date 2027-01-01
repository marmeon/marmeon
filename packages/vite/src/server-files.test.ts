import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build, createServer, preview, type InlineConfig, type Plugin } from 'vite';
import { describe, expect, it } from 'vitest';
import { marmeon, type MarmeonOptions } from './plugin.ts';
import { tempDir } from '../../../scripts/test/temp-dir.js';

const MARKER = 'server-only-file-marker';
/** Larger than `assetsInlineLimit` (4096 bytes), so Vite writes a file and no `data:` URL. */
const SECRET = `export default '${MARKER}';\n// ${'x'.repeat(5000)}\n`;
const PICTURE = `<svg xmlns="http://www.w3.org/2000/svg"><desc>${MARKER} ${'x'.repeat(5000)}</desc></svg>\n`;
const CONFIG = 'modules/demo/config.ts';
const LOGO = 'modules/demo/mail/logo.svg';
const ASK = 'Ask the server for what the page needs (a prop, a route) instead.';
const CONFIG_WHAT = "a module's config (read from the server's environment)";

interface Fixture {
  readonly files?: Record<string, string>;
  /** Files whose text needs the app's root. */
  readonly rooted?: (root: string) => Record<string, string>;
  readonly links?: Record<string, string>;
}

const HTML = (body = '') => `<!doctype html><html><head></head><body>${body}<div id="app"></div></body></html>`;

function app({ files = {}, rooted, links = {} }: Fixture): string {
  const root = realpathSync(tempDir('marmeon-server-files-'));
  const all: Record<string, string> = {
    'package.json': JSON.stringify({ name: 'fixture', private: true, type: 'module' }),
    'index.html': HTML(),
    'bootstrap/client.ts': "import pages from 'virtual:marmeon/pages';\nfor (const load of Object.values(pages)) void load();\n",
    'bootstrap/ssr.ts': 'export const render = () => 1;\n',
    'modules/demo/views/Home.tsx': 'export default 1;\n',
    ...files,
    ...rooted?.(root),
  };

  for (const [path, content] of Object.entries(all)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }

  for (const [path, target] of Object.entries(links)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    symlinkSync(target, join(root, path));
  }

  return root;
}

/** The message of a failed build, `undefined` when it passes. */
async function run(
  root: string,
  options: MarmeonOptions = {},
  config: InlineConfig = {},
  others: Plugin[] = [],
): Promise<string | undefined> {
  try {
    await build({
      root,
      configFile: false,
      logLevel: 'silent',
      plugins: [...marmeon({ entries: { client: 'bootstrap/client.ts', ssr: 'bootstrap/ssr.ts' }, ...options }), ...others],
      ...config,
    });
  } catch (error) {
    return (error as Error).message;
  }

  return undefined;
}

function output(dir: string): string[] {
  if (!existsSync(dir)) return [];

  return readdirSync(dir, { recursive: true, encoding: 'utf8' })
    .map((file) => join(dir, file))
    .filter((path) => statSync(path).isFile());
}

const carries = (root: string, dir = 'dist/client') =>
  output(join(root, dir)).filter((path) => readFileSync(path, 'utf8').includes(MARKER));

/** The build fails with the line for `file`, and nothing of it is in `dist/client`. */
async function refused(
  fixture: Fixture,
  file: string,
  what: string,
  name = file.slice(file.lastIndexOf('/') + 1, file.lastIndexOf('.')),
) {
  const root = app(fixture);
  const error = (await run(root)) ?? 'built';
  const extension = file.slice(file.lastIndexOf('.'));

  expect(carries(root)).toEqual([]);
  expect(error).toContain(
    `[marmeon] ${file} — ${what} is server code, and the build writes it to the browser's assets as assets/${name}-`,
  );
  expect(error).toMatch(new RegExp(`assets/${name}-[\\w-]+\\${extension}\\. `));
  expect(error).toContain(ASK);
  expect(error).not.toContain(MARKER);

  return error;
}

const page = (expression: string) => ({
  [CONFIG]: SECRET,
  'modules/demo/views/Home.tsx': `export default () => ${expression};\n`,
});
const styled = (url: string) => ({
  'modules/demo/views/Home.tsx': "import './style.css';\nexport default 1;\n",
  'modules/demo/views/style.css': `.a { background: url('${url}'); }\n`,
});

function ignoresCase(): boolean {
  const dir = tempDir('marmeon-server-files-');

  writeFileSync(join(dir, 'case.txt'), '');

  return existsSync(join(dir, 'CASE.TXT'));
}

describe('a server file among the assets of a build', () => {
  it.each([
    ['a type expression', "new URL('../config.ts' as const, import.meta.url).href"],
    ['a type on import.meta.url', "new URL('../config.ts', import.meta.url as string).href"],
    ['parentheses', "new URL(('../config.ts'), (import.meta.url)).href"],
    ['new (URL)', "new (URL)('../config.ts', import.meta.url).href"],
    ['a backslash', "new URL('..\\\\config.ts', import.meta.url).href"],
  ])('is refused when new URL() names it with %s', async (_, expression) => {
    const error = await refused({ files: page(expression) }, CONFIG, CONFIG_WHAT);

    expect(error).toContain('Named in modules/demo/views/Home.tsx. ');
  });

  it('is refused when new URL() names it as a file: URL', async () => {
    await refused(
      {
        files: { [CONFIG]: SECRET },
        rooted: (root) => ({
          'modules/demo/views/Home.tsx': `export default () => new URL('${pathToFileURL(join(root, CONFIG)).href}', import.meta.url).href;\n`,
        }),
      },
      CONFIG,
      CONFIG_WHAT,
    );
  });

  it('is refused from url() in a style sheet', async () => {
    await refused({ files: { [LOGO]: PICTURE, ...styled('../mail/logo.svg') } }, LOGO, 'a mail');
  });

  it('is refused for ?no-inline, which ships a small file as a file of its own', async () => {
    const small = `<svg xmlns="http://www.w3.org/2000/svg"><desc>${MARKER}</desc></svg>\n`;

    await refused({ files: { [LOGO]: small, ...styled('../mail/logo.svg?no-inline') } }, LOGO, 'a mail');
  });

  it('is refused from <img src> in index.html', async () => {
    await refused({ files: { [LOGO]: PICTURE, 'index.html': HTML('<img src="/modules/demo/mail/logo.svg">') } }, LOGO, 'a mail');
  });

  it('is refused from <img src> of a link in a client folder', async () => {
    await refused(
      {
        files: { [LOGO]: PICTURE, 'index.html': HTML('<img src="/modules/demo/views/link.svg">') },
        links: { 'modules/demo/views/link.svg': '../mail/logo.svg' },
      },
      LOGO,
      'a mail',
      // Vite names the asset after the link; the message names the file it opens.
      'link',
    );
  });

  it.skipIf(!ignoresCase())('is refused for a name in another letter case', async () => {
    const root = app({ files: { [LOGO]: PICTURE, ...styled('../Mail/Logo.svg') } });
    const error = await run(root);

    expect(carries(root)).toEqual([]);
    expect(error).toContain(`[marmeon] ${LOGO} — a mail is server code`);
  });

  it('is refused in the build of a worker', async () => {
    await refused(
      {
        files: {
          [CONFIG]: SECRET,
          'modules/demo/worker.ts': "postMessage(new URL('./config.ts' as const, import.meta.url).href);\n",
          'modules/demo/views/Home.tsx':
            "export default () => new Worker(new URL('../worker.ts', import.meta.url), { type: 'module' });\n",
        },
      },
      CONFIG,
      CONFIG_WHAT,
    );
  });

  it('is named, once, when a client file with the same bytes is named as well', async () => {
    const root = app({
      files: {
        [CONFIG]: SECRET,
        // Sorts before the server file among the asset's names.
        'modules/demo/a.txt': SECRET,
        'modules/demo/views/Home.tsx':
          "export default () => [new URL('../a.txt' as const, import.meta.url), new URL('../config.ts' as const, import.meta.url)];\n",
      },
    });
    const error = await run(root);

    expect(carries(root)).toEqual([]);
    expect(error?.split(`[marmeon] ${CONFIG} — `)).toHaveLength(2);
    expect(error).not.toContain('a.txt');
  });

  it('gets a line of its own when there are two', async () => {
    const root = app({
      files: {
        [CONFIG]: SECRET,
        [LOGO]: PICTURE,
        'modules/demo/views/Home.tsx':
          "export default () => [new URL('../config.ts' as const, import.meta.url), new URL('../mail/logo.svg' as const, import.meta.url)];\n",
      },
    });
    const error = await run(root);

    expect(carries(root)).toEqual([]);
    expect(error).toContain(`[marmeon] ${CONFIG} — `);
    expect(error).toContain(`[marmeon] ${LOGO} — `);
  });

  it('names no more than three modules that have its name', async () => {
    const helper = '// reads the config\nexport default 1;\n';
    const error = await refused(
      {
        files: {
          [CONFIG]: SECRET,
          'modules/demo/a.ts': helper,
          'modules/demo/b.ts': helper,
          'modules/demo/c.ts': helper,
          'modules/demo/views/Home.tsx': [
            "import a from '../a.ts';",
            "import b from '../b.ts';",
            "import c from '../c.ts';",
            "export default () => [a, b, c, new URL('../config.ts' as const, import.meta.url)];",
          ].join('\n'),
        },
      },
      CONFIG,
      CONFIG_WHAT,
    );

    expect(/Named in (.+?)\. Ask/.exec(error)?.[1]?.split(', ')).toHaveLength(3);
  });

  it.each([
    ['a post hook', 'post' as const],
    ['a plain hook', undefined],
  ])('is refused when another plugin emits it from %s', async (_, order) => {
    const root = app({ files: { [CONFIG]: SECRET } });
    const emit = function (this: { emitFile(file: object): string }) {
      this.emitFile({ type: 'asset', name: 'copy.ts', originalFileName: CONFIG, source: SECRET });
    };
    const emitting: Plugin = { name: 'test:emit', generateBundle: order ? { order, handler: emit } : emit };
    const error = await run(root, {}, {}, [emitting]);

    expect(carries(root)).toEqual([]);
    expect(error).toContain(`[marmeon] ${CONFIG} — `);
    // No module has the file's name in its text, so there is no "Named in" sentence.
    expect(error).toMatch(/assets\/copy-[\w-]+\.ts\. Ask the server/);
  });
});

describe('a build that is not refused', () => {
  const named = "export default () => new URL('./same.txt' as const, import.meta.url).href;\n";

  it.each([
    ['a client file', {}],
    ['a client file with the bytes of a server file nothing names', { [CONFIG]: SECRET }],
  ])('writes %s', async (_, more) => {
    const root = app({ files: { 'modules/demo/views/same.txt': SECRET, 'modules/demo/views/Home.tsx': named, ...more } });

    await expect(run(root)).resolves.toBeUndefined();
    expect(carries(root)).toHaveLength(1);
  });

  it('writes a file that !glob takes out of the server folders', async () => {
    const root = app({ files: { [LOGO]: PICTURE, ...styled('../mail/logo.svg') } });

    await expect(run(root, { serverModules: [`!${LOGO}`] })).resolves.toBeUndefined();
    expect(carries(root)).toHaveLength(1);
  });

  it('does not check the SSR build, whose assets are not served', async () => {
    const root = app({
      files: {
        [LOGO]: PICTURE,
        'bootstrap/ssr.ts': "import url from '../modules/demo/mail/logo.svg?no-inline';\nexport const render = () => url;\n",
      },
    });

    await expect(run(root, {}, { build: { ssr: true, ssrEmitAssets: true } })).resolves.toBeUndefined();
    expect(carries(root, 'dist/server')).not.toEqual([]);
  });
});

/** Smaller than `assetsInlineLimit`, so Vite inlines them where nothing stops it. */
const SMALL = `export default '${MARKER}';\n`;
const SMALL_SVG = `<svg xmlns="http://www.w3.org/2000/svg"><desc>${MARKER} 50% #1 "a" 'b'</desc></svg>\n`;
const PLAIN_SVG = `<svg xmlns="http://www.w3.org/2000/svg">\n  <desc>${MARKER} 50% #1 &amp;</desc>\n</svg>\n`;
const TEXT_SVG = `<svg xmlns="http://www.w3.org/2000/svg"><text>${MARKER}</text></svg>\n`;
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);
const GIF = Buffer.from('R0lGODlhAQABAIAAAP///wAAACH5BAEAAAAALAAAAAABAAEAAAICRAEAOw==', 'base64');
const GIF_URL = `data:image/gif;base64,${GIF.toString('base64')}`;

/** A fixture whose files may be binary. */
function binary(fixture: Fixture, files: Record<string, Buffer>): string {
  const root = app(fixture);

  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }

  return root;
}

const imported = (specifier: string) => ({
  'modules/demo/views/Home.tsx': `import url from '${specifier}';\nexport default () => url;\n`,
});

/**
 * A page that names `specifier` in `new URL()`, with a type expression the line check does not read. An import of a server file is
 * refused before anything is inlined.
 */
const named = (specifier: string) => ({
  'modules/demo/views/Home.tsx': `export default () => new URL('${specifier}' as const, import.meta.url).href;\n`,
});

/** The build fails because a `data:` URL carries `file`, and nothing is written. */
async function inlined(root: string, file: string, what: string, output_: RegExp, config: InlineConfig = {}) {
  const error = (await run(root, {}, config)) ?? 'built';

  expect(error).toContain(`[marmeon] ${file} — ${what} is server code, and the build inlines it as a data: URL in `);
  expect(error).toMatch(new RegExp(`data: URL in ${output_.source}\\. `));
  expect(error).toContain(ASK);
  expect(error).toContain('If the same content is meant for the browser, exclude the file with "!" in "serverModules".');
  expect(error).not.toContain(MARKER);
  expect(output(join(root, 'dist/client'))).toEqual([]);
}

const CHUNK = /assets\/[\w-]+\.js/;
const SHEET = /assets\/[\w-]+\.css/;
const minified: [string, InlineConfig][] = [
  ['minified', {}],
  ['not minified', { build: { minify: false, cssMinify: false } }],
];

describe.each(minified)('a server file inlined in a build, %s', (_, config) => {
  it('is refused for ?inline of a large file in a chunk', async () => {
    await inlined(app({ files: { [CONFIG]: SECRET, ...named('../config.ts?inline') } }), CONFIG, CONFIG_WHAT, CHUNK, config);
  });

  it.each([
    ['percent-encoded', PLAIN_SVG],
    ['percent-encoded with both quotes', `<svg xmlns='http://www.w3.org/2000/svg'><desc>${MARKER} "q"</desc></svg>\n`],
    ['base64, for its <text>', TEXT_SVG],
    ['base64, for nested quotes', SMALL_SVG],
  ])('is refused for ?inline of an SVG, %s, in a chunk', async (_, svg) => {
    await inlined(app({ files: { [LOGO]: svg, ...named('../mail/logo.svg?inline') } }), LOGO, 'a mail', CHUNK, config);
  });

  it.each([
    ['percent-encoded', PLAIN_SVG],
    ['base64', TEXT_SVG],
  ])("is refused for url('…?inline') in a style sheet, %s", async (_, svg) => {
    await inlined(app({ files: { [LOGO]: svg, ...styled('../mail/logo.svg?inline') } }), LOGO, 'a mail', SHEET, config);
  });

  it('is refused for <link rel="icon" href="…?inline"> in index.html', async () => {
    const root = app({
      files: {
        [LOGO]: PLAIN_SVG,
        'index.html': `<!doctype html><html><head><link rel="icon" href="/modules/demo/mail/logo.svg?inline"></head><body><div id="app"></div></body></html>`,
      },
    });

    await inlined(root, LOGO, 'a mail', /index\.html/, config);
  });

  it('is refused in the build of a worker', async () => {
    const root = app({
      files: {
        [CONFIG]: SECRET,
        'modules/demo/worker.ts': "postMessage(new URL('./config.ts?inline' as const, import.meta.url).href);\n",
        'modules/demo/views/Home.tsx':
          "export default () => new Worker(new URL('../worker.ts', import.meta.url), { type: 'module' });\n",
      },
    });

    await inlined(root, CONFIG, CONFIG_WHAT, CHUNK, config);
  });
});

/** Without `?inline` Vite asks `assetsInlineLimit`, which answers no for a server file: the asset's name then refuses it. */
describe('a small server file that Vite would inline', () => {
  const small = (name: string) => new RegExp(`writes it to the browser's assets as assets/${name}-`);
  const svg = { [LOGO]: PLAIN_SVG };

  it.each([
    ['new URL() with a type expression', { ...named('../config.ts'), [CONFIG]: SMALL }, 'config'],
    ['an SVG in new URL()', { ...svg, ...named('../mail/logo.svg') }, 'logo'],
    ['url() in a style sheet', { ...svg, ...styled('../mail/logo.svg') }, 'logo'],
    ['<img src>', { ...svg, 'index.html': HTML('<img src="/modules/demo/mail/logo.svg">') }, 'logo'],
    [
      'style="background: url()"',
      { ...svg, 'index.html': HTML('<p style="background: url(/modules/demo/mail/logo.svg)">x</p>') },
      'logo',
    ],
  ])('is named by URL and refused by name from %s', async (_, files, name) => {
    const root = app({ files });
    const error = (await run(root)) ?? 'built';

    expect(error).toMatch(small(name));
    expect(output(join(root, 'dist/client'))).toEqual([]);
  });

  it('is refused by name in the build of a worker, whose config the limit is wrapped in too', async () => {
    const root = app({
      files: {
        ...svg,
        'modules/demo/worker.ts': "postMessage(new URL('./mail/logo.svg' as const, import.meta.url).href);\n",
        'modules/demo/views/Home.tsx':
          "export default () => new Worker(new URL('../worker.ts', import.meta.url), { type: 'module' });\n",
      },
    });
    const error = (await run(root)) ?? 'built';

    expect(error).toMatch(small('logo'));
  });

  it.each([
    ['a function that says yes', () => true],
    ['a large number', 100_000],
  ])('stays a file of its own with %s as the app’s assetsInlineLimit', async (_, limit) => {
    const root = app({ files: { ...svg, ...styled('../mail/logo.svg') } });
    const error = (await run(root, {}, { build: { assetsInlineLimit: limit } })) ?? 'built';

    expect(error).toMatch(small('logo'));
  });

  it('is named by URL in development too', async () => {
    const root = app({ files: { ...svg, ...styled('../mail/logo.svg') } });
    const server = await createServer({
      root,
      configFile: false,
      logLevel: 'silent',
      appType: 'custom',
      server: { middlewareMode: true, ws: false, watch: null },
      optimizeDeps: { noDiscovery: true, include: [] },
      plugins: marmeon({ entries: { client: 'bootstrap/client.ts', ssr: 'bootstrap/ssr.ts' } }),
    });

    try {
      const result = await server.environments.client.transformRequest('/modules/demo/views/style.css?direct');

      expect(result?.code).toContain('logo.svg');
      expect(result?.code).not.toContain('data:');
    } finally {
      await server.close();
    }
  });
});

describe('a client file that a server folder links to', () => {
  it.each([
    ['url() in a style sheet', styled('./logo.svg')],
    ['an import', imported('./logo.svg')],
  ])('builds when Vite inlines it for %s', async (_, files) => {
    const root = app({
      files: { 'modules/demo/views/logo.svg': PLAIN_SVG, ...files },
      links: { 'modules/demo/mail/logo.svg': '../views/logo.svg' },
    });

    await expect(run(root)).resolves.toBeUndefined();
  });

  it('builds for a PNG in a linked folder, named with new URL()', async () => {
    const root = binary(
      { files: named('./img/logo.png'), links: { 'modules/demo/mail': 'views/img' } },
      { 'modules/demo/views/img/logo.png': PNG },
    );

    await expect(run(root)).resolves.toBeUndefined();
  });
});

describe('a server file inlined through a linked folder', () => {
  it('is refused through a linked folder, whose real files are no copy', async () => {
    const root = app({
      files: { 'real/config.ts': SECRET, ...named('../../linked/config.ts?inline') },
      links: { 'modules/linked': '../real' },
    });
    const error = (await run(root)) ?? 'built';

    expect(error).toContain('[marmeon] modules/linked/config.ts — ');
    expect(error).toContain('inlines it as a data: URL');
  });

  it('is refused through a linked folder, whose real image would explain it as a copy', async () => {
    const root = binary(
      { files: named('../jobs/pixel.gif?inline'), links: { 'modules/demo/jobs': '../../real' } },
      { 'real/pixel.gif': GIF },
    );
    const error = (await run(root)) ?? 'built';

    expect(error).toContain('[marmeon] modules/demo/jobs/pixel.gif — a job is server code, and the build inlines it');
  });
});

describe('a build that inlines data and is not refused', () => {
  const pngs = { 'modules/demo/mail/logo.png': PNG, 'modules/demo/views/logo.png': PNG };
  const builds = async (root: string) => {
    await expect(run(root)).resolves.toBeUndefined();

    return output(join(root, 'dist/client'))
      .map((path) => readFileSync(path, 'utf8'))
      .join('\n');
  };

  it('has an empty server file and inlines an empty client file', async () => {
    const root = app({
      files: { 'modules/demo/mail/empty.txt': '', 'modules/demo/views/empty.txt': '', ...named('./empty.txt?inline') },
    });

    await builds(root);
  });

  it('inlines a client .json that a server .json equals', async () => {
    const root = app({
      files: {
        'modules/demo/jobs/a.json': '{}',
        'modules/demo/views/a.json': '{}',
        ...page("new URL('./a.json', import.meta.url).href"),
        [CONFIG]: '',
      },
    });

    await expect(builds(root)).resolves.toContain(`;base64,${Buffer.from('{}').toString('base64')}`);
  });

  it.each([
    ['imported', { ...imported('./logo.png') }],
    ['in a style sheet', styled('./logo.png')],
    ['in index.html', { 'index.html': HTML('<img src="/modules/demo/views/logo.png">') }],
  ])('inlines a PNG that a mail has too, %s', async (_, files) => {
    const root = binary({ files }, pngs);

    await expect(builds(root)).resolves.toContain(PNG.toString('base64'));
  });

  it('inlines a server file whose bytes the public folder publishes', async () => {
    const root = binary(
      { files: named('../mail/logo.png?inline') },
      { 'modules/demo/mail/logo.png': PNG, 'public/logo.png': PNG },
    );

    await expect(builds(root)).resolves.toContain(PNG.toString('base64'));
  });

  it('inlines a server file whose data: URL a style sheet of the app holds', async () => {
    const root = binary(
      { files: { ...named('../mail/pixel.gif?inline'), 'styles/unused.css': `.a { background: url(${GIF_URL}); }\n` } },
      { 'modules/demo/mail/pixel.gif': GIF },
    );

    await builds(root);
  });

  it('has a data: URL written by hand in a page that equals a mail’s file', async () => {
    const root = binary(
      { files: { 'modules/demo/views/Home.tsx': `export default () => '${GIF_URL}';\n` } },
      { 'modules/demo/mail/pixel.gif': GIF },
    );

    await expect(builds(root)).resolves.toContain(GIF_URL);
  });

  it('has a data: URL written by hand in a package that equals a mail’s file', async () => {
    const root = binary(
      {
        files: {
          'node_modules/pixel/package.json': '{ "name": "pixel", "type": "module", "main": "index.js" }',
          'node_modules/pixel/index.js': `export default '${GIF_URL}';\n`,
          ...imported('pixel'),
        },
      },
      { 'modules/demo/mail/pixel.gif': GIF },
    );

    await expect(builds(root)).resolves.toContain(GIF_URL);
  });

  const packaged = { 'node_modules/ui/package.json': '{ "name": "ui", "type": "module", "main": "index.js" }' };

  it('has url() in a package’s style sheet', async () => {
    const root = binary(
      {
        files: {
          ...packaged,
          'node_modules/ui/style.css': '.a { background: url(./logo.gif); }\n',
          'modules/demo/views/Home.tsx': "import 'ui/style.css';\nexport default 1;\n",
        },
      },
      { 'node_modules/ui/logo.gif': GIF, 'modules/demo/mail/logo.gif': GIF },
    );

    await expect(builds(root)).resolves.toContain(GIF.toString('base64'));
  });

  it('has new URL() in a package’s script', async () => {
    const root = binary(
      {
        files: {
          ...packaged,
          'node_modules/ui/index.js': "export default new URL('./logo.gif', import.meta.url).href;\n",
          ...imported('ui'),
        },
      },
      { 'node_modules/ui/logo.gif': GIF, 'modules/demo/mail/logo.gif': GIF },
    );

    await expect(builds(root)).resolves.toContain(GIF.toString('base64'));
  });

  it('pulls a data: URL of a package’s style sheet in with @import', async () => {
    const root = binary(
      {
        files: {
          ...packaged,
          'node_modules/ui/pixel.css': `.a { background: url(${GIF_URL}); }\n`,
          'modules/demo/views/style.css': "@import 'ui/pixel.css';\n",
          'modules/demo/views/Home.tsx': "import './style.css';\nexport default 1;\n",
        },
      },
      { 'modules/demo/mail/pixel.gif': GIF },
    );

    await expect(builds(root)).resolves.toContain(GIF.toString('base64'));
  });

  it('pulls a data: URL of a linked workspace package outside the root in with @import', async () => {
    const outside = realpathSync(tempDir('marmeon-server-files-'));

    writeFileSync(join(outside, 'package.json'), '{ "name": "linked-ui" }');
    writeFileSync(join(outside, 'pixel.css'), `.a { background: url(${GIF_URL}); }\n`);
    const root = binary(
      {
        files: {
          'modules/demo/views/style.css': "@import 'linked-ui/pixel.css';\n",
          'modules/demo/views/Home.tsx': "import './style.css';\nexport default 1;\n",
        },
        links: { 'node_modules/linked-ui': outside },
      },
      { 'modules/demo/mail/pixel.gif': GIF },
    );

    await expect(builds(root)).resolves.toContain(GIF.toString('base64'));
  });

  it('has url() in a style sheet outside the app, which only the build itself has seen', async () => {
    const outside = realpathSync(tempDir('marmeon-server-files-'));

    writeFileSync(join(outside, 'style.css'), '.a { background: url(./logo.gif); }\n');
    writeFileSync(join(outside, 'logo.gif'), GIF);
    const root = binary(
      {
        rooted: (root) => ({
          'modules/demo/views/Home.tsx': `import '${relative(join(root, 'modules/demo/views'), outside)}/style.css';\nexport default 1;\n`,
        }),
      },
      { 'modules/demo/mail/logo.gif': GIF },
    );

    await expect(builds(root)).resolves.toContain(GIF.toString('base64'));
  });

  it('inlines a file that !glob takes out of the server folders', async () => {
    const root = app({ files: { [LOGO]: PLAIN_SVG, ...named('../mail/logo.svg?inline') } });

    await expect(run(root, { serverModules: [`!${LOGO}`] })).resolves.toBeUndefined();
    expect(
      output(join(root, 'dist/client'))
        .map((path) => readFileSync(path, 'utf8'))
        .join('\n'),
    ).toContain('data:image/svg+xml,');
  });
});

describe('a publicDir that holds server files', () => {
  const APP = { 'config/app.ts': SECRET, 'modules/demo/migrations/0001.sql': `-- ${MARKER}\n` };
  const OLD = 'the last build';
  const serve = (root: string, config: InlineConfig = {}, options: MarmeonOptions = {}) =>
    createServer({
      root,
      configFile: false,
      logLevel: 'silent',
      appType: 'custom',
      server: { middlewareMode: true, ws: false, watch: null },
      optimizeDeps: { noDiscovery: true, include: [] },
      plugins: marmeon({ entries: { client: 'bootstrap/client.ts', ssr: 'bootstrap/ssr.ts' }, ...options }),
      ...config,
    });

  /** Both the build and the dev server stop with the line, and the last build stays. */
  async function stops(fixture: Fixture, publicDir: string | undefined, line: string, options: MarmeonOptions = {}) {
    const root = app({ ...fixture, files: { ...fixture.files, 'dist/client/old.txt': OLD } });
    const config = publicDir === undefined ? {} : { publicDir };
    const message = `[marmeon] publicDir "${publicDir ?? 'public'}" holds ${line}`;

    await expect(run(root, options, config)).resolves.toContain(message);
    await expect(serve(root, config, options)).rejects.toThrow(message);
    expect(output(join(root, 'dist/client'))).toEqual([join(root, 'dist/client/old.txt')]);
  }

  /** Neither the build nor the dev server stops. */
  async function passes(fixture: Fixture, config: InlineConfig = {}, options: MarmeonOptions = {}) {
    const root = app(fixture);

    await expect(run(root, options, config)).resolves.toBeUndefined();
    await (await serve(root, config, options)).close();
  }

  it.each([
    ['is config/', 'config', `config/app.ts — ${"the app's config (read from the server's environment)"} is server code`],
    ['lies in a server folder', 'modules/demo/migrations', 'modules/demo/migrations/0001.sql — a migration is server code'],
    ['lies around server folders', 'modules', 'modules/demo/migrations/0001.sql — a migration is server code'],
    ['is the app’s root', '.', 'config/app.ts — '],
  ])('is refused when it %s', async (_, publicDir, line) => {
    await stops({ files: APP }, publicDir, line);
  });

  it.each([
    ['a folder', 'public/link', '../config', 'public/link/app.ts (it opens config/app.ts) — '],
    ['one file', 'public/app.txt', '../config/app.ts', 'public/app.txt (it opens config/app.ts) — '],
  ])('is refused when public/ holds a link to %s of a server folder', async (_, link, target, line) => {
    await stops({ files: APP, links: { [link]: target } }, undefined, line);
  });

  it('is refused when public/ holds a file of a declared name pattern', async () => {
    await stops({ files: { 'public/x.server.ts': SECRET } }, undefined, 'public/x.server.ts — ', {
      serverModules: ['**/*.server.ts'],
    });
  });

  it('is refused when it is a folder of repositories in a module', async () => {
    await stops(
      { files: { 'modules/demo/repositories/UserRepository.ts': SECRET } },
      'modules/demo/repositories',
      'modules/demo/repositories/UserRepository.ts — a repository is server code',
    );
  });

  it.each([
    ['the default public/', { files: { 'public/robots.txt': 'x' } }, {}],
    ['no public/', {}, {}],
    ['publicDir: false', { files: APP }, { publicDir: false as const }],
    ['a sample repository in public/', { files: { 'public/samples/UserRepository.ts': SECRET } }, {}],
  ])('lets %s pass', async (_, fixture: Fixture, config: InlineConfig) => {
    await passes(fixture, config);
  });

  // Vite's build fails on these links itself, so only the dev server shows that the walk gets past them.
  it.each([
    ['a cycle of links', { files: { 'public/a.txt': 'x' }, links: { 'public/loop': '.' } }],
    ['a broken link', { files: { 'public/a.txt': 'x' }, links: { 'public/gone': 'nowhere' } }],
  ])('ends and lets %s pass in development', async (_, fixture: Fixture) => {
    await (await serve(app(fixture))).close();
  });

  it('is refused behind a cycle of links and a broken one', async () => {
    const root = app({ files: APP, links: { 'public/a': '.', 'public/b': 'nowhere', 'public/c': '../config' } });

    await expect(serve(root)).rejects.toThrow('[marmeon] publicDir "public" holds public/c/app.ts (it opens config/app.ts) — ');
  });

  it('lets a server folder pass that !glob takes out', async () => {
    await passes({ files: APP }, { publicDir: 'config' }, { serverModules: ['!config/**'] });
  });

  it('lets Vitest pass, which serves no browser', async () => {
    const root = app({ files: APP });

    await (await serve(root, { publicDir: 'config' }, { test: true })).close();
  });

  it.each([
    ['at the top level', { build: { copyPublicDir: false } }],
    ['for the client environment', { environments: { client: { build: { copyPublicDir: false } } } }],
  ])('lets a build pass that copies nothing, set %s — the dev server serves the folder all the same', async (_, more) => {
    const root = app({ files: APP });
    const config = { publicDir: 'config', ...more };

    await expect(run(root, {}, config)).resolves.toBeUndefined();
    expect(carries(root)).toEqual([]);
    await expect(serve(root, config)).rejects.toThrow('[marmeon] publicDir "config" holds ');
  });

  it('lets the SSR build pass, which copies no publicDir', async () => {
    const root = app({ files: APP });

    await expect(run(root, {}, { publicDir: 'config', build: { ssr: true } })).resolves.toBeUndefined();
  });

  it('lets vite preview pass, which serves what an earlier build wrote', async () => {
    const root = app({ files: { ...APP, 'dist/index.html': HTML() } });
    const server = await preview({
      root,
      configFile: false,
      logLevel: 'silent',
      publicDir: 'config',
      preview: { port: 0, open: false },
      plugins: marmeon({ entries: { client: 'bootstrap/client.ts', ssr: 'bootstrap/ssr.ts' } }),
    });

    await server.close();
  });
});

describe('content that only a copy outside the build would explain', () => {
  const NOTES = 'modules/demo/jobs/notes.txt';
  const PIXEL = 'modules/demo/mail/pixel.gif';
  const out = { environments: { client: { build: { outDir: 'out', emptyOutDir: false } } } };
  const refusedFor = async (root: string, file: string, config: InlineConfig = {}) =>
    expect((await run(root, {}, config)) ?? 'built').toContain(`[marmeon] ${file} — `);

  it.each([
    ['in an editor’s history', '.history/notes_1.txt'],
    ['in a worktree', '.claude/worktrees/x/notes.txt'],
    ['in dist', 'dist/notes.txt'],
    ['in the outDir', 'out/notes.txt'],
    ['in the app', 'modules/demo/views/notes.txt'],
    ['in a package', 'node_modules/ui/notes.txt'],
  ])('is refused for a text file, whatever copy lies %s', async (_, copy) => {
    const root = app({ files: { [NOTES]: SMALL, [copy]: SMALL, ...named('../jobs/notes.txt?inline') } });

    await refusedFor(root, NOTES, out);
  });

  it('is refused for a script that another script copies', async () => {
    const root = app({ files: { [CONFIG]: SECRET, 'scripts/config-copy.ts': SECRET, ...named('../config.ts?inline') } });

    await refusedFor(root, CONFIG);
  });

  it.each([
    ['under a dot folder', '.history/pixel.gif'],
    ['as a dot file', 'modules/demo/views/.pixel.gif'],
    ['in dist', 'dist/pixel.gif'],
    ['in the outDir', 'out/pixel.gif'],
    ['in storage/', 'storage/pixel.gif'],
    ['in a nested checkout', 'vendor/copy/pixel.gif'],
  ])('is refused for an image whose copy lies %s', async (_, copy) => {
    const root = binary(
      { files: { ...named('../mail/pixel.gif?inline'), 'vendor/copy/.git': 'gitdir: x\n' } },
      { [PIXEL]: GIF, [copy]: GIF },
    );

    await refusedFor(root, PIXEL, out);
  });

  it.each([
    ['a copy in the app', { 'modules/demo/views/pixel.gif': GIF }],
    ['an HTML file that holds its data: URL', { 'mockups/page.html': Buffer.from(`<img src="${GIF_URL}">`) }],
  ])('builds for an image with %s', async (_, copies) => {
    const root = binary({ files: named('../mail/pixel.gif?inline') }, { [PIXEL]: GIF, ...copies });

    await expect(run(root)).resolves.toBeUndefined();
  });

  it('builds for a .jpg with a .jpeg copy', async () => {
    const root = binary({ files: named('../mail/a.jpg?inline') }, { 'modules/demo/mail/a.jpg': GIF, 'assets/a.jpeg': GIF });

    await expect(run(root)).resolves.toBeUndefined();
  });

  it('is refused for a public/ copy that the build does not publish', async () => {
    const root = app({ files: { [NOTES]: SMALL, 'public/notes.txt': SMALL, ...named('../jobs/notes.txt?inline') } });

    await refusedFor(root, NOTES, { build: { copyPublicDir: false } });
  });

  it('builds for a text file that public/ publishes', async () => {
    const root = app({ files: { [NOTES]: SMALL, 'public/notes.txt': SMALL, ...named('../jobs/notes.txt?inline') } });

    await expect(run(root)).resolves.toBeUndefined();
  });

  it('is refused through a linked folder whose real folder is read first', async () => {
    const root = app({
      files: { 'lib/notes.txt': SMALL, ...named('../jobs/notes.txt?inline') },
      links: { 'modules/demo/jobs': '../../lib' },
    });

    await refusedFor(root, 'modules/demo/jobs/notes.txt');
  });

  it('is refused for a server folder that is a link, when serverModules names the folder it lies in', async () => {
    const root = app({
      files: { 'real/a.txt': SECRET, ...page("new URL('../../linked/a.txt' as const, import.meta.url).href") },
      links: { 'modules/linked': '../real' },
    });

    expect((await run(root, { serverModules: ['real/**'] })) ?? 'built').toContain(
      '[marmeon] real/a.txt — a module matching real/** is server code, and the build writes it',
    );
  });

  it('names the module that has the inlined file’s name', async () => {
    const root = app({ files: { [NOTES]: SMALL, ...named('../jobs/notes.txt?inline') } });

    expect(await run(root)).toContain('Named in modules/demo/views/Home.tsx. ');
  });

  it('is refused for a copy of another type', async () => {
    const root = binary({ files: named('../mail/pixel.gif?inline') }, { [PIXEL]: GIF, 'modules/demo/views/pixel.gif.orig': GIF });

    await refusedFor(root, PIXEL);
  });

  it('is refused for a script that holds its data: URL and is no part of the build', async () => {
    const root = binary(
      { files: { ...named('../mail/pixel.gif?inline'), 'build/old.js': `export default '${GIF_URL}';\n` } },
      { [PIXEL]: GIF },
    );

    await refusedFor(root, PIXEL);
  });

  it('builds for an image that a package holds too', async () => {
    const root = binary(
      { files: { 'node_modules/ui/package.json': '{ "name": "ui" }', ...named('../mail/pixel.gif?inline') } },
      { [PIXEL]: GIF, 'node_modules/ui/pixel.gif': GIF },
    );

    await expect(run(root)).resolves.toBeUndefined();
  });

  it('builds for an icon that a mail has too', async () => {
    const root = binary(
      { files: named('./icon.ico?inline') },
      { 'modules/demo/mail/icon.ico': GIF, 'modules/demo/views/icon.ico': GIF },
    );

    await expect(run(root)).resolves.toBeUndefined();
  });

  it('is refused in a style sheet whose name has no extension', async () => {
    const root = app({ files: { [CONFIG]: SECRET, ...styled('../config.ts?inline') } });
    const error =
      (await run(root, {}, { build: { rolldownOptions: { output: { assetFileNames: 'assets/[hash]' } } } })) ?? 'built';

    expect(error).toContain(`[marmeon] ${CONFIG} — `);
    expect(error).toMatch(/inlines it as a data: URL in assets\/[\w-]+\. /);
  });

  it('builds for a client file, written as a file, whose own data: URL equals a mail’s image', async () => {
    const picture = `<svg xmlns="http://www.w3.org/2000/svg"><image href="data:image/png;base64,${PNG.toString('base64')}"/><desc>${'x'.repeat(5000)}</desc></svg>\n`;
    const root = binary(
      {
        files: {
          'modules/demo/views/picture.svg': picture,
          'modules/demo/views/Home.tsx': "export default () => new URL('./picture.svg', import.meta.url).href;\n",
        },
      },
      { 'modules/demo/mail/pixel.png': PNG },
    );

    await expect(run(root)).resolves.toBeUndefined();
    expect(output(join(root, 'dist/client')).filter((path) => path.endsWith('.svg'))).toHaveLength(1);
  });

  it('gets one line for a file that is written and inlined', async () => {
    const root = app({
      files: {
        [CONFIG]: SECRET,
        'modules/demo/views/Home.tsx':
          "export default () => [new URL('../config.ts' as const, import.meta.url), new URL('../config.ts?inline' as const, import.meta.url)];\n",
      },
    });
    const error = (await run(root)) ?? 'built';

    expect(error.split(`[marmeon] ${CONFIG} — `)).toHaveLength(2);
    expect(error).toMatch(
      /writes it to the browser's assets as assets\/config-[\w-]+\.ts and inlines it as a data: URL in assets\/[\w-]+\.js\. /,
    );
  });

  it('gets one line with every output that carries it', async () => {
    const root = app({
      files: {
        [LOGO]: PLAIN_SVG,
        'modules/demo/views/Home.tsx':
          "import './style.css';\nexport default () => new URL('../mail/logo.svg?inline' as const, import.meta.url).href;\n",
        'modules/demo/views/style.css': ".a { background: url('../mail/logo.svg?inline'); }\n",
      },
    });
    const error = (await run(root)) ?? 'built';

    expect(error.split(`[marmeon] ${LOGO} — `)).toHaveLength(2);
    expect(error).toMatch(/inlines it as a data: URL in assets\/[\w-]+\.(js|css), assets\/[\w-]+\.(js|css)\. /);
  });
});

describe('an SVG compared with what the output holds', () => {
  const svg = (body: string) => `<svg xmlns="http://www.w3.org/2000/svg">${body}</svg>`;

  it.each([
    ['a backslash of its own', svg(`<desc>C:\\data\\x</desc>`)],
    ['a CSS escape', svg(`<style>a::after{content:"\\201C"}</style>`)],
    ['a control character', svg('<desc>a\bb\u0001c</desc>')],
  ])('is refused when it holds %s', async (_, source) => {
    const root = app({ files: { [LOGO]: source, ...named('../mail/logo.svg?inline') } });

    expect((await run(root)) ?? 'built').toContain(`[marmeon] ${LOGO} — `);
  });

  const EXPORTED = svg(`<g inkscape:export-filename="C:\\Users\\anna\\Documents\\tmp\\logo.png"/>`);

  it.each([
    ['a chunk', named('../mail/logo.svg?inline')],
    ['a style sheet', styled('../mail/logo.svg?inline')],
    ['index.html', { 'index.html': HTML('<link rel="icon" href="/modules/demo/mail/logo.svg?inline">') }],
  ])('is refused when it holds a Windows path and is inlined in %s', async (_, files) => {
    const root = app({ files: { [LOGO]: EXPORTED, ...files } });

    expect((await run(root)) ?? 'built').toContain(`[marmeon] ${LOGO} — `);
  });

  it('is refused when it holds a Windows path and comes through a style sheet imported with ?inline', async () => {
    const root = app({
      files: {
        [LOGO]: svg(`<g inkscape:export-filename="C:\\Users\\anna\\Documents\\x.png"/>`),
        'modules/demo/views/style.css': ".a { background: url('../mail/logo.svg?inline'); }\n",
        'modules/demo/views/Home.tsx': "import css from './style.css?inline';\nexport default () => css;\n",
      },
    });

    expect((await run(root)) ?? 'built').toContain(`[marmeon] ${LOGO} — `);
  });

  const whole = svg('<desc>logo</desc>');

  it.each([
    ['a comment in front', `<!-- ours -->${whole}`],
    ['a comment behind', `${whole}<!-- ours -->`],
  ])('builds for a client SVG that holds a mail’s with %s', async (_, client) => {
    for (const files of [styled('./logo.svg?inline'), named('./logo.svg?inline')]) {
      const root = app({ files: { [LOGO]: whole, 'modules/demo/views/logo.svg': client, ...files } });

      await expect(run(root)).resolves.toBeUndefined();
      expect(output(join(root, 'dist/client')).some((path) => readFileSync(path, 'utf8').includes('data:image/svg+xml,'))).toBe(
        true,
      );
    }
  });

  it.each([
    ['a BOM', `${String.fromCodePoint(0xfeff)}${whole}`],
    ['an XML declaration', `<?xml version="1.0" encoding="UTF-8"?>\n${whole}\n`],
  ])('is refused when it begins with %s, in a chunk, a style sheet and a worker', async (_, source) => {
    const worker = {
      'modules/demo/worker.ts': "postMessage(new URL('./mail/logo.svg?inline' as const, import.meta.url).href);\n",
      'modules/demo/views/Home.tsx':
        "export default () => new Worker(new URL('../worker.ts', import.meta.url), { type: 'module' });\n",
    };

    for (const files of [named('../mail/logo.svg?inline'), styled('../mail/logo.svg?inline'), worker]) {
      const root = app({ files: { [LOGO]: source, ...files } });

      expect((await run(root)) ?? 'built').toContain(`[marmeon] ${LOGO} — `);
    }
  });

  it('builds although the output holds an escape past the last code point', async () => {
    const root = app({
      files: {
        [LOGO]: PLAIN_SVG,
        'modules/demo/views/client.svg': svg('<desc>client</desc>'),
        'modules/demo/views/Home.tsx':
          "export default () => [String.raw`\\ffffff `, new URL('./client.svg', import.meta.url).href];\n",
      },
    });

    await expect(run(root)).resolves.toBeUndefined();
  });

  // No `?inline`: Vite writes the same URL for both files, so the client one must count.
  const server = `<svg xmlns="http://www.w3.org/2000/svg">\n  <desc id="a">logo</desc>\n</svg>`;

  it('builds for a client logo that is inlined with ?inline and differs in a trailing newline', async () => {
    const root = app({ files: { [LOGO]: server, 'modules/demo/views/logo.svg': `${server}\n`, ...styled('./logo.svg?inline') } });

    await expect(run(root)).resolves.toBeUndefined();
  });

  it.each([
    ['a trailing newline', `${server}\n`],
    ['CRLF', server.replaceAll('\n', '\r\n')],
    ['quotes', server.replaceAll('"', "'")],
  ])('builds for a client logo that differs from a mail’s in %s', async (_, client) => {
    const uses: Record<string, string>[] = [
      styled('./logo.svg'),
      { 'index.html': HTML('<img src="/modules/demo/views/logo.svg">') },
      { 'modules/demo/views/Home.tsx': "export default () => new URL('./logo.svg', import.meta.url).href;\n" },
    ];

    for (const files of uses) {
      const root = app({ files: { [LOGO]: server, 'modules/demo/views/logo.svg': client, ...files } });

      await expect(run(root)).resolves.toBeUndefined();
      expect(output(join(root, 'dist/client')).some((path) => readFileSync(path, 'utf8').includes('data:image/svg+xml,'))).toBe(
        true,
      );
    }
  });
});

describe('the bundle of a worker, which the build of the app sees as one asset', () => {
  const page_ = {
    'modules/demo/views/Home.tsx':
      "export default () => new Worker(new URL('../worker.ts', import.meta.url), { type: 'module' });\n",
  };

  it('builds for a data: URL written by hand that equals a mail’s file', async () => {
    const root = binary(
      { files: { ...page_, 'modules/demo/worker.ts': `postMessage('${GIF_URL}');\n` } },
      { 'modules/demo/mail/pixel.gif': GIF },
    );

    await expect(run(root)).resolves.toBeUndefined();
  });

  it('builds for an inlined client file that a server file equals', async () => {
    const root = app({
      files: {
        ...page_,
        'modules/demo/worker.ts': "import url from './views/a.txt?inline';\npostMessage(url);\n",
        'modules/demo/views/a.txt': SMALL,
        'modules/demo/jobs/a.txt': SMALL,
      },
    });

    await expect(run(root)).resolves.toBeUndefined();
  });

  it('is still refused for a server file', async () => {
    const root = app({
      files: {
        ...page_,
        'modules/demo/worker.ts': "postMessage(new URL('./config.ts?inline' as const, import.meta.url).href);\n",
        [CONFIG]: SECRET,
      },
    });

    expect((await run(root)) ?? 'built').toContain(`[marmeon] ${CONFIG} — `);
  });
});

describe('content that a package or a virtual module holds', () => {
  /** A virtual module of `source`, imported by the page. */
  const virtualModule = (source: string): Plugin => ({
    name: 'test:virtual',
    resolveId: (id) => (id === 'virtual:test/module' ? `\0${id}` : undefined),
    load: (id) => (id === '\0virtual:test/module' ? source : undefined),
  });

  it('is refused when a virtual module has Vite inline a server file', async () => {
    const root = app({ files: { [CONFIG]: SECRET, ...imported('virtual:test/module') } });
    const source = `export default new URL('/${CONFIG}?inline', import.meta.url).href;\n`;

    expect((await run(root, {}, {}, [virtualModule(source)])) ?? 'built').toContain(`[marmeon] ${CONFIG} — `);
  });

  const PIXEL = 'modules/demo/mail/pixel.gif';
  const sheet = `.a { background: url(${GIF_URL}); }\n`;
  const page_ = {
    'modules/demo/views/Home.tsx': "import './style.css';\nexport default 1;\n",
  };

  it('builds for a package hoisted to the workspace’s node_modules', async () => {
    const repo = realpathSync(tempDir('marmeon-server-files-'));
    const root = join(repo, 'apps/web');
    const files: Record<string, string | Buffer> = {
      'package.json': '{ "name": "repo", "private": true, "workspaces": ["apps/*"] }',
      'node_modules/ui/package.json': '{ "name": "ui" }',
      'node_modules/ui/pixel.css': sheet,
      'apps/web/package.json': '{ "name": "web", "private": true, "type": "module" }',
      'apps/web/index.html': HTML(),
      'apps/web/bootstrap/client.ts':
        "import pages from 'virtual:marmeon/pages';\nfor (const load of Object.values(pages)) void load();\n",
      'apps/web/modules/demo/views/Home.tsx': "import './style.css';\nexport default 1;\n",
      'apps/web/modules/demo/views/style.css': "@import 'ui/pixel.css';\n",
      [`apps/web/${PIXEL}`]: GIF,
    };

    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(repo, path)), { recursive: true });
      writeFileSync(join(repo, path), content);
    }

    await expect(run(root)).resolves.toBeUndefined();
  });

  it('builds for what a package depends on, where pnpm puts it', async () => {
    const root = binary(
      {
        files: {
          ...page_,
          'modules/demo/views/style.css': "@import 'a/style.css';\n",
          'node_modules/.pnpm/a@1/node_modules/a/package.json': '{ "name": "a" }',
          'node_modules/.pnpm/a@1/node_modules/a/style.css': "@import 'b/pixel.css';\n",
          'node_modules/.pnpm/b@1/node_modules/b/package.json': '{ "name": "b" }',
          'node_modules/.pnpm/b@1/node_modules/b/pixel.css': sheet,
        },
        links: {
          'node_modules/a': '.pnpm/a@1/node_modules/a',
          'node_modules/.pnpm/a@1/node_modules/b': '../../b@1/node_modules/b',
        },
      },
      { [PIXEL]: GIF },
    );

    await expect(run(root)).resolves.toBeUndefined();
  });

  it('builds for a data: URL that a virtual module holds', async () => {
    const root = binary({ files: imported('virtual:test/pixel') }, { [PIXEL]: GIF });
    const virtual: Plugin = {
      name: 'test:pixel',
      resolveId: (source) => (source === 'virtual:test/pixel' ? `\0${source}` : undefined),
      load: (id) => (id === '\0virtual:test/pixel' ? `export default '${GIF_URL}';\n` : undefined),
    };

    await expect(run(root, {}, {}, [virtual])).resolves.toBeUndefined();
  });
});

describe('publicDir, more', () => {
  const dev = (root: string, config: InlineConfig = {}) =>
    createServer({
      root,
      configFile: false,
      logLevel: 'silent',
      appType: 'custom',
      server: { middlewareMode: true, ws: false, watch: null },
      optimizeDeps: { noDiscovery: true, include: [] },
      plugins: marmeon({ entries: { client: 'bootstrap/client.ts', ssr: 'bootstrap/ssr.ts' } }),
      ...config,
    });

  it('is refused for a link to a file that a name pattern makes server code', async () => {
    const root = app({ files: { 'lib/UserRepository.ts': SECRET }, links: { 'public/repo.ts': '../lib/UserRepository.ts' } });

    await expect(dev(root)).rejects.toThrow('holds public/repo.ts (it opens lib/UserRepository.ts) — a repository');
  });

  it('is refused for a link under its node_modules', async () => {
    const root = app({ files: { 'config/app.ts': SECRET }, links: { 'public/node_modules/x': '../../config' } });

    await expect(dev(root)).rejects.toThrow('holds public/node_modules/x/app.ts (it opens config/app.ts) — ');
  });

  it('is refused when another client environment copies it', async () => {
    const root = app({ files: { 'config/app.ts': SECRET } });
    const environments = { client: { build: { copyPublicDir: false } }, other: { consumer: 'client' as const } };

    expect(await run(root, {}, { publicDir: 'config', environments })).toContain('[marmeon] publicDir "config" holds ');
  });
});

describe('a server folder that cannot be listed', () => {
  const closed = async (
    files: Record<string, string>,
    check: (root: string) => Promise<void>,
    path = 'modules/demo/jobs',
    mode = 0o311,
  ) => {
    const root = app({ files });
    const folder = join(root, path);

    chmodSync(folder, mode);

    try {
      await check(root);
    } finally {
      chmodSync(folder, 0o755);
    }
  };
  const NOTES = { 'modules/demo/jobs/notes.txt': SMALL };
  const CLIENT = { 'modules/demo/views/n.txt': SMALL, ...named('./n.txt?inline') };
  const builds = async (root: string) => {
    await expect(run(root)).resolves.toBeUndefined();
  };

  // Root lists every folder.
  it.skipIf(process.getuid?.() === 0)('is refused while the output holds content that nothing explains', async () => {
    await closed({ ...NOTES, ...named('../jobs/notes.txt?inline') }, async (root) => {
      expect(await run(root)).toContain('[marmeon] modules/demo/jobs — this server folder cannot be listed');
    });
  });

  it.skipIf(process.getuid?.() === 0)('is refused while the output holds an SVG that nothing explains', async () => {
    await closed({ 'modules/demo/jobs/a.svg': PLAIN_SVG, ...named('../jobs/a.svg?inline') }, async (root) => {
      expect(await run(root)).toContain('[marmeon] modules/demo/jobs — this server folder cannot be listed');
    });
  });

  it.skipIf(process.getuid?.() === 0)('is left alone when the build publishes all it inlines', async () => {
    await closed({ ...NOTES, 'modules/demo/views/a.txt': 'a', ...named('./a.txt') }, builds);
  });

  it.skipIf(process.getuid?.() === 0)('is not reported for a folder that is no server folder', async () => {
    await closed({ 'modules/demo/views/closed/a.txt': 'a', ...CLIENT }, builds, 'modules/demo/views/closed');
  });

  it.skipIf(process.getuid?.() === 0)('is left alone when it cannot be entered either', async () => {
    await closed({ ...NOTES, ...CLIENT }, builds, 'modules/demo/jobs', 0o000);
  });
});
