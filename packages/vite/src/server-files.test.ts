import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build, type InlineConfig, type Plugin } from 'vite';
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
