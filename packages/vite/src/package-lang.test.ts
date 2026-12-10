import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { ConfigEnv, Plugin, UserConfig } from 'vite';
import { describe, expect, it } from 'vitest';
import { packageLangExtension } from './package-lang.ts';
import { marmeon, PLUGIN_NAME } from './plugin.ts';
import { tempDir } from '../../../scripts/test/temp-dir.js';

function tree(files: Record<string, unknown>): string {
  const root = realpathSync(tempDir('marmeon-vite-lang-'));

  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), typeof content === 'string' ? content : JSON.stringify(content));
  }

  return root;
}

const TEXTS = {
  'dist/lang/en.js': "export default { title: 'Admin' };\n",
  'dist/lang/de.js': "export default { title: 'Verwaltung' };\n",
};

/** An installed package with a namespace and texts; `entry` makes it one with an entry of its own. */
function pkg(
  name: string,
  namespace: string,
  { entry = false, browserOnly = false }: { entry?: boolean; browserOnly?: boolean } = {},
): Record<string, unknown> {
  const dir = `node_modules/${name}`;

  return {
    [`${dir}/package.json`]: {
      name,
      type: 'module',
      exports: {
        './lang/*': './dist/lang/*.js',
        ...(entry
          ? {
              './client': browserOnly ? { browser: './dist/client.js' } : './dist/client.js',
              './ssr': browserOnly ? { node: './dist/ssr.js' } : './dist/ssr.js',
              './views/*': browserOnly ? { browser: './dist/views/*.js' } : './dist/views/*.js',
            }
          : {}),
      },
      marmeon: { namespace, lang: './lang', ...(entry ? { entry: { client: './client', ssr: './ssr' }, views: './views' } : {}) },
    },
    ...Object.fromEntries(Object.entries(TEXTS).map(([file, source]) => [`${dir}/${file}`, source])),
    ...(entry
      ? {
          [`${dir}/dist/client.js`]: 'export {};\n',
          [`${dir}/dist/ssr.js`]: 'export {};\n',
          [`${dir}/dist/views/Index.js`]: 'export default 1;\n',
        }
      : {}),
  };
}

function appWith(packages: string[], files: Record<string, unknown>): string {
  return tree({
    'package.json': {
      name: 'app',
      private: true,
      type: 'module',
      dependencies: Object.fromEntries(packages.map((name) => [name, '*'])),
    },
    ...files,
  });
}

function load(root: string, id: string): { code: unknown; plugins: Plugin[] } {
  const plugins = marmeon({ test: true });
  const main = plugins.find((plugin) => plugin.name === PLUGIN_NAME)!;

  (main.config as (config: UserConfig, env: ConfigEnv) => unknown)({ root }, {
    command: 'serve',
    mode: 'development',
  } as ConfigEnv);
  const context = {
    error(message: string): never {
      throw new Error(message);
    },
  };
  const plugin = plugins.find(
    (candidate) => candidate.name === (id === 'virtual:marmeon/lang' ? `${PLUGIN_NAME}:virtual-lang` : 'marmeon:package-lang'),
  )!;
  const resolved = (plugin.resolveId as (this: unknown, source: string) => string).call(context, id);

  return { code: (plugin.load as (this: unknown, id: string) => unknown).call(context, resolved), plugins };
}

const lang = (root: string, id = 'virtual:marmeon/lang'): string => load(root, id).code as string;

describe('virtual:marmeon/lang/<namespace>', () => {
  const root = appWith(['status-board'], pkg('status-board', 'status', { entry: true }));

  it("holds the package's language files under the module keys createMessageLoader reads, and the app's lang/<namespace>/ laid over them", () => {
    const code = lang(root, 'virtual:marmeon/lang/status');

    expect(code).toContain(JSON.stringify(join(root, 'node_modules/status-board/dist/lang/en.js')));
    expect(code).toContain(JSON.stringify(join(root, 'node_modules/status-board/dist/lang/de.js')));
    expect(code).toContain('compose("status"');
    expect(code).toContain('import.meta.glob(["/lang/status/*.{js,ts}"');
  });

  it('reads the package.json of an app that starts with a byte order mark', () => {
    const manifest = `${String.fromCharCode(0xfeff)}${JSON.stringify({ name: 'app', dependencies: { 'status-board': '*' } })}`;
    const bom = appWith(['status-board'], { ...pkg('status-board', 'status', { entry: true }), 'package.json': manifest });

    expect(lang(bom, 'virtual:marmeon/lang/status')).toContain(
      JSON.stringify(join(bom, 'node_modules/status-board/dist/lang/en.js')),
    );
  });

  it('is an error for a namespace no package declares together with an entry, and for one that is no namespace', () => {
    expect(() => lang(root, 'virtual:marmeon/lang/nope')).toThrow(/no package the app lists declares that namespace/);
    expect(() => lang(root, 'virtual:marmeon/lang/../x')).toThrow(/no package the app lists declares that namespace/);
    const without = appWith(['text-only'], pkg('text-only', 'plain'));

    expect(() => lang(without, 'virtual:marmeon/lang/plain')).toThrow(/no package the app lists declares that namespace/);
  });

  it('is an error for a package with an entry and no texts, whose lang/<namespace>/ the server ignores', () => {
    const bare = appWith(['status-board'], {
      ...pkg('status-board', 'status', { entry: true }),
      'node_modules/status-board/package.json': {
        name: 'status-board',
        type: 'module',
        exports: { './client': './dist/client.js', './ssr': './dist/ssr.js', './views/*': './dist/views/*.js' },
        marmeon: { namespace: 'status', entry: { client: './client', ssr: './ssr' }, views: './views' },
      },
      'lang/status/en.ts': 'export default {};\n',
    });

    expect(() => lang(bare, 'virtual:marmeon/lang/status')).toThrow(/no package the app lists declares that namespace/);
  });

  it('reads the texts of a package whose client entry, server entry and views each have a target for one side only', () => {
    const split = appWith(['status-board'], pkg('status-board', 'status', { entry: true, browserOnly: true }));

    expect(lang(split, 'virtual:marmeon/lang/status')).toContain('dist/lang/en.js');
  });
});

describe('virtual:marmeon/lang', () => {
  it("is exactly the glob of the app's own files without a package that has texts and no entry", () => {
    const root = appWith(['status-board'], pkg('status-board', 'status', { entry: true }));

    expect(lang(root)).toBe('export default import.meta.glob(["/modules/*/lang/*.ts","/lang/*.ts"]);\n');
    expect(lang(appWith([], {}))).toBe('export default import.meta.glob(["/modules/*/lang/*.ts","/lang/*.ts"]);\n');
  });

  it('names no path of a package with an entry', () => {
    const root = appWith(['status-board', 'text-only'], {
      ...pkg('status-board', 'status', { entry: true }),
      ...pkg('text-only', 'plain'),
    });
    const code = lang(root);

    expect(code).not.toContain('status-board');
    expect(code).not.toContain('"status"');
    expect(code).toContain(JSON.stringify(join(root, 'node_modules/text-only/dist/lang/en.js')));
    expect(code).toContain('compose("plain"');
  });
});

describe('compose, the merge in the generated module', () => {
  /** The `compose` of the generated code, run here. */
  function compose(): (
    namespace: string,
    own: Record<string, () => Promise<unknown>>,
    overrides: Record<string, () => Promise<unknown>>,
  ) => Record<string, () => Promise<{ default: Record<string, string> }>> {
    const root = appWith(['status-board'], pkg('status-board', 'status'));
    const extension = packageLangExtension({
      root: () => root,
      conditions: () => ['node', 'import', 'default'],
      packages: () => [],
    })!;

    return new Function(`${extension.imports}return compose;`)();
  }

  const text = (tag: string, title: string) => async () => ({ default: { tag, title } });

  it('lays an override of another spelling over the package’s file, under the package’s spelling', async () => {
    const files = compose()(
      'status',
      { de: text('de', 'Zustand') },
      { '/lang/status/DE.ts': async () => ({ default: { title: 'Lage' } }) },
    );

    expect(Object.keys(files)).toEqual(['modules/status/lang/de.ts']);
    expect((await files['modules/status/lang/de.ts']!()).default).toEqual({ tag: 'de', title: 'Lage' });
  });

  it('takes the first override of a locale, as the server refuses a second', async () => {
    const files = compose()(
      'status',
      { de: text('de', 'Zustand') },
      {
        '/lang/status/DE.ts': async () => ({ default: { title: 'Erste' } }),
        '/lang/status/de.ts': async () => ({ default: { title: 'Zweite' } }),
      },
    );

    expect((await files['modules/status/lang/de.ts']!()).default.title).toBe('Erste');
  });

  it('skips an override whose name is no language tag, as the server does: the Kelvin sign is no K', async () => {
    const kelvin = String.fromCodePoint(0x212a);
    const files = compose()(
      'status',
      { ko: text('ko', 'Paket') },
      { [`/lang/status/${kelvin}o.ts`]: async () => ({ default: { title: 'Fremd' } }) },
    );

    expect(Object.keys(files)).toEqual(['modules/status/lang/ko.ts']);
    expect((await files['modules/status/lang/ko.ts']!()).default.title).toBe('Paket');
  });
});
