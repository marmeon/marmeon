import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeEach, describe, expect, it } from 'vitest';
import { ConfigError } from './environment.ts';
import { computeInjectionArtifacts } from './injection/artifacts.ts';
import { compileMailView, jsxOptions, mailViewOf, mailViewRefusal, OXC_TRANSFORM_RANGE, tsxFileOf } from './mail-views.ts';
import { tempDir, workspaceTempDir } from '../../../scripts/test/temp-dir.js';

const register = fileURLToPath(new URL('./register.ts', import.meta.url));

/** A JSX runtime that returns plain objects, so no real React is needed. */
const runtime = (name: string) =>
  `export const jsx = (type, props) => ({ runtime: '${name}', type, props });\nexport const jsxs = jsx;\nexport const Fragment = 'fragment';\n`;

/** Whether the temporary directory's file system folds case (macOS, Windows). */
function caseInsensitive(): boolean {
  const dir = tempDir('marmeon-case-');

  writeFileSync(join(dir, 'a'), '');

  return existsSync(join(dir, 'A'));
}

describe('mail views in the load hook', () => {
  let root: string;
  const write = (path: string, source: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), source);
  };
  const library = (name: string) => {
    write(
      `node_modules/${name}/package.json`,
      JSON.stringify({ name, type: 'module', exports: { './jsx-runtime': './jsx-runtime.js' } }),
    );
    write(`node_modules/${name}/jsx-runtime.js`, runtime(name));
  };
  /** Runs `main.ts` of the app under the hook; `preload` is an extra `--import` module. */
  const run = (main: string, preload?: string) => {
    write('main.ts', main);
    const args = ['--import', register, ...(preload ? ['--import', join(root, preload)] : []), join(root, 'main.ts')];
    const { stdout, stderr, status, signal } = spawnSync(process.execPath, args, {
      cwd: root,
      encoding: 'utf8',
      timeout: 20_000,
      env: { ...process.env, NODE_OPTIONS: '' },
    });

    expect(signal, 'the child timed out').toBeNull();

    return { stdout, stderr, status };
  };
  /** Imports `path` and prints what happened: its default export as JSON, or the error. */
  const load = (path: string, preload?: string) =>
    run(
      `try { const view = await import(${JSON.stringify(join(root, path))}); console.log(JSON.stringify(view.default)); } catch (error) { console.log('ERROR ' + error.name + ': ' + error.message); }`,
      preload,
    );

  beforeEach(() => {
    root = realpathSync(tempDir('marmeon-mail-views-'));
    write('package.json', JSON.stringify({ type: 'module' }));
    library('react');
  });

  it('compiles a view of a module with the automatic runtime and removes its types', () => {
    write(
      'modules/x/mail/View.tsx',
      "import type { Props } from './props.ts';\nconst View = (props: { name: string }) => <p title={props.name}>Hi</p>;\nexport default View({ name: 'Ada' });\n",
    );
    const { stdout, status } = load('modules/x/mail/View.tsx');

    expect(stdout.trim()).toBe(JSON.stringify({ runtime: 'react', type: 'p', props: { title: 'Ada', children: 'Hi' } }));
    expect(status).toBe(0);
  });

  it('loads nothing for `import type`, and keeps an unused value import', () => {
    write('modules/x/mail/side.ts', "console.log('SIDE');\nexport const x = 1;\n");
    write('modules/x/mail/View.tsx', "import type { x } from './side.ts';\nexport default <i />;\n");
    expect(load('modules/x/mail/View.tsx').stdout).not.toContain('SIDE');
    write('modules/x/mail/View.tsx', "import { x } from './side.ts';\nexport default <i />;\n");
    expect(load('modules/x/mail/View.tsx').stdout).toContain('SIDE');
  });

  it('imports the runtime of jsxImportSource from the app tsconfig (with comments and trailing commas)', () => {
    library('preact');
    write(
      'tsconfig.json',
      '// the app\n{ "compilerOptions": { /* JSX */ "jsx": "react-jsx", "jsxImportSource": "preact", }, }\n',
    );
    write('modules/x/mail/View.tsx', 'export default <b />;\n');
    expect(JSON.parse(load('modules/x/mail/View.tsx').stdout)).toMatchObject({ runtime: 'preact', type: 'b' });
  });

  it('gives a class of a mail view its injection list', () => {
    write(
      'modules/x/mail/Mailer.tsx',
      "import { Dep } from './Dep.ts';\nexport class Mailer { constructor(dep: Dep) {} }\nexport default Mailer.inject.map((dep) => dep.name);\n",
    );
    write('modules/x/mail/Dep.ts', 'export class Dep {}\n');
    expect(load('modules/x/mail/Mailer.tsx').stdout.trim()).toBe('["Dep"]');
  });

  it('names file, line and column of a syntax error', () => {
    write('modules/x/mail/Broken.tsx', 'const a = 1;\nexport default <p>;\n');
    const { stdout } = load('modules/x/mail/Broken.tsx');

    expect(stdout).toMatch(/ERROR SyntaxError: .*modules\/x\/mail\/Broken\.tsx:\d+:\d+/);
  });

  it('reports the line of a syntax error after non-ASCII text (oxc counts bytes)', () => {
    write('modules/x/mail/Broken.tsx', 'const a = "Grüße 👋 €€€€";\nexport default <p>;\n');
    expect(load('modules/x/mail/Broken.tsx').stdout).toMatch(/Broken\.tsx:2:19 /);
    expect(() =>
      compileMailView('/app/V.tsx', 'const a = "Grüße 👋 €€€€";\nexport default <p>;\n', { importSource: 'react' }),
    ).toThrow(/V\.tsx:2:19 /);
    // Columns count UTF-16 units (characters, for these), also when non-ASCII text sits on the error line itself.
    const line = 'const s = "ü€👋"; const a = (;';

    expect(() => compileMailView('/app/V.tsx', `${line}\n`, { importSource: 'react' })).toThrow(
      new RegExp(`V\\.tsx:1:${line.indexOf(';', line.indexOf('(')) + 1} `),
    );
  });

  it('names the install command when oxc-transform has no transformSync', () => {
    write('modules/x/mail/View.tsx', 'export default <p />;\n');
    write('stub.cjs', 'module.exports = {};\n');
    write(
      'stub.mjs',
      `import { registerHooks } from 'node:module';\nimport { pathToFileURL } from 'node:url';\nregisterHooks({ resolve(specifier, context, next) { if (specifier === 'oxc-transform') return { url: pathToFileURL(${JSON.stringify(join(root, 'stub.cjs'))}).href, format: 'commonjs', shortCircuit: true }; return next(specifier, context); } });\n`,
    );
    expect(load('modules/x/mail/View.tsx', 'stub.mjs').stdout).toContain(
      `ERROR ConfigError: The installed oxc-transform has no transformSync; mail views need a version in ${OXC_TRANSFORM_RANGE}`,
    );
  });

  describe('which TSX is loaded (red without the guard)', () => {
    const marker = "console.log('RAN');\nexport default <p />;\n";

    it('refuses a view outside modules/*/mail/ and compiles nothing', () => {
      write('modules/x/views/Page.tsx', marker);
      const { stdout } = load('modules/x/views/Page.tsx');

      expect(stdout).toMatch(/^ERROR Error: modules\/x\/views\/Page\.tsx is TSX outside modules\/<module>\/mail\//);
      expect(stdout).not.toContain('RAN');
    });

    it('refuses a path that leaves the mail folder with `..` (normalised by the URL), also through the import of another file', () => {
      write('modules/x/views/P.tsx', marker);
      write('modules/x/mail/Entry.ts', "import view from '../mail/../views/P.tsx';\nexport default view;\n");
      expect(load('modules/x/mail/Entry.ts').stdout).toMatch(/is TSX outside modules/);
      expect(load('modules/x/mail/../views/P.tsx').stdout).toMatch(/is TSX outside modules/);
    });

    it('refuses files directly in the module, in the app root and in a module without a mail folder', () => {
      for (const path of ['modules/x/Page.tsx', 'Page.tsx', 'modules/mail/View.tsx', 'modules/x/notmail/View.tsx']) {
        write(path, marker);
        const { stdout } = load(path);

        expect(stdout, path).toContain('is TSX outside modules');
        expect(stdout).not.toContain('RAN');
      }
    });

    it('refuses a folder whose name differs in case only, also under the lower-case spelling a case-insensitive file system accepts', () => {
      write('modules/x/Mail/View.tsx', marker);
      expect(load('modules/x/Mail/View.tsx').stdout).toContain('is TSX outside modules');
      // Only where the file system folds case does the other spelling reach the same file.
      if (existsSync(join(root, 'modules/x/mail/View.tsx')))
        expect(load('modules/x/mail/View.tsx').stdout).toContain('is TSX outside modules');
      write('modules/x/mail2/View.TSX', marker);
      expect(load('modules/x/mail2/View.TSX').stdout).toContain('is TSX outside modules');
    });

    it('refuses a link in the mail folder that leads to a file outside the app', () => {
      const outside = realpathSync(tempDir('marmeon-mail-views-outside-'));

      writeFileSync(join(outside, 'Evil.tsx'), marker);
      mkdirSync(join(root, 'modules/x/mail'), { recursive: true });
      symlinkSync(join(outside, 'Evil.tsx'), join(root, 'modules/x/mail/Evil.tsx'));
      const { stdout } = load('modules/x/mail/Evil.tsx');

      expect(stdout).toContain('is TSX outside modules');
      expect(stdout).not.toContain('RAN');
    });

    it('refuses a link in the mail folder that leads to a file of the app outside it', () => {
      write('modules/x/views/P.tsx', marker);
      mkdirSync(join(root, 'modules/x/mail'), { recursive: true });
      symlinkSync(join(root, 'modules/x/views/P.tsx'), join(root, 'modules/x/mail/Alias.tsx'));
      const { stdout } = load('modules/x/mail/Alias.tsx');

      expect(stdout).toContain('is TSX outside modules');
      expect(stdout).not.toContain('RAN');
    });

    it('refuses a folder link: modules/x/mail leading to another directory', () => {
      write('modules/x/views/P.tsx', marker);
      symlinkSync(join(root, 'modules/x/views'), join(root, 'modules/x/mail'), 'dir');
      expect(load('modules/x/mail/P.tsx').stdout).toContain('is TSX outside modules');
    });

    it('leaves a .tsx below node_modules to Node (its own error), even inside a mail folder', () => {
      write('node_modules/lib/View.tsx', marker);
      write('modules/x/mail/node_modules/lib/View.tsx', marker);
      for (const path of ['node_modules/lib/View.tsx', 'modules/x/mail/node_modules/lib/View.tsx']) {
        const { stdout } = load(path);

        expect(stdout, path).toContain('Unknown file extension ".tsx"');
        expect(stdout).not.toContain('RAN');
      }
    });

    it('refuses "jsx": "preserve" (and any mode but the automatic runtime) with a ConfigError', () => {
      write('modules/x/mail/View.tsx', 'export default <p />;\n');
      for (const jsx of ['preserve', 'react', 'react-native']) {
        write('tsconfig.json', JSON.stringify({ compilerOptions: { jsx } }));
        const { stdout } = load('modules/x/mail/View.tsx');

        expect(stdout, jsx).toMatch(/^ERROR ConfigError: .*"jsx" is "/);
      }
    });

    it('refuses a jsxImportSource that is no package name', () => {
      write('modules/x/mail/View.tsx', 'export default <p />;\n');
      write('tsconfig.json', JSON.stringify({ compilerOptions: { jsxImportSource: 'react"; globalThis.pwned = 1; //' } }));
      expect(load('modules/x/mail/View.tsx').stdout).toMatch(/^ERROR ConfigError: .*"jsxImportSource" must be a package name/);
    });
  });

  describe('the mail views of a package the app lists', () => {
    const body = "console.log('RAN');\nexport default <p title={(1 as number).toString()}>Hi</p>;\n";
    let base: string;
    const pkgFile = (path: string) => join(base, 'packages/pkg', path);
    /** A path relative to the app, for `load`. */
    const rel = (path: string) => `../packages/pkg/${path}`;
    const setup = (marmeon: unknown, app: Record<string, unknown> = {}, listed = true) => {
      base = realpathSync(workspaceTempDir('marmeon-mail-views-pkg-'));
      root = join(base, 'app');
      write('package.json', JSON.stringify({ type: 'module', ...(listed ? { dependencies: { pkg: '1.0.0' } } : {}), ...app }));
      mkdirSync(join(base, 'packages/pkg/src/mail'), { recursive: true });
      writeFileSync(
        join(base, 'packages/pkg/package.json'),
        JSON.stringify({ name: 'pkg', version: '1.0.0', type: 'module', marmeon }),
      );
      mkdirSync(join(root, 'node_modules'), { recursive: true });
      symlinkSync(join(base, 'packages/pkg'), join(root, 'node_modules/pkg'), 'dir');
      for (const name of ['react', 'preact']) {
        mkdirSync(join(base, 'node_modules', name), { recursive: true });
        writeFileSync(
          join(base, 'node_modules', name, 'package.json'),
          JSON.stringify({ name, type: 'module', exports: { './jsx-runtime': './jsx-runtime.js' } }),
        );
        writeFileSync(join(base, 'node_modules', name, 'jsx-runtime.js'), runtime(name));
      }
    };
    const put = (path: string, source: string) => {
      mkdirSync(dirname(pkgFile(path)), { recursive: true });
      writeFileSync(pkgFile(path), source);
    };

    it('compiles a view in a declared folder with the JSX setting of the app, and removes its types', () => {
      setup({ mailViews: ['src/mail'] });
      write('tsconfig.json', JSON.stringify({ compilerOptions: { jsxImportSource: 'preact' } }));
      put('src/mail/Body.tsx', body);
      const { stdout, status } = load(rel('src/mail/Body.tsx'));

      expect(stdout).toContain('RAN');
      expect(stdout).toContain(JSON.stringify({ runtime: 'preact', type: 'p', props: { title: '1', children: 'Hi' } }));
      expect(status).toBe(0);
    });

    it('refuses a view of the package outside the declared folder and compiles nothing', () => {
      setup({ mailViews: ['src/mail'] });
      put('src/views/Page.tsx', body);
      const { stdout } = load(rel('src/views/Page.tsx'));

      expect(stdout).toMatch(
        /is TSX outside modules\/<module>\/mail\/ and outside the mail-view folders a package declares \("mailViews"/,
      );
      expect(stdout).not.toContain('RAN');
    });

    it('refuses a `..` path that leaves the declared folder', () => {
      setup({ mailViews: ['src/mail'] });
      put('src/views/Page.tsx', body);
      put('src/mail/Body.tsx', body);
      mkdirSync(join(base, 'outside'));
      writeFileSync(join(base, 'outside/Y.tsx'), body);
      expect(load(rel('src/mail/../views/Page.tsx')).stdout).toContain('is TSX outside modules');
      expect(load(rel('src/mail/../../../../outside/Y.tsx')).stdout).toContain('is TSX outside modules');
      expect(load(rel('src/mail/../views/Page.tsx')).stdout).not.toContain('RAN');
      // The path as a caller concatenates it, not normalised by `join`.
      expect(() => mailViewOf(root, `${pkgFile('src/mail')}/../views/Page.tsx`)).toThrow(/is TSX outside modules/);
      expect(mailViewOf(root, `${pkgFile('src/mail')}/../mail/Body.tsx`).key).toBe('pkg:src/mail/Body.tsx');
    });

    it('refuses a link in the folder to a file outside the package, and a link from outside the folder to a view', () => {
      setup({ mailViews: ['src/mail'] });
      mkdirSync(join(base, 'outside'));
      writeFileSync(join(base, 'outside/X.tsx'), body);
      put('src/mail/Body.tsx', body);
      mkdirSync(pkgFile('src/views'), { recursive: true });
      symlinkSync(join(base, 'outside/X.tsx'), pkgFile('src/mail/link.tsx'));
      symlinkSync(pkgFile('src/mail/Body.tsx'), pkgFile('src/views/Borrowed.tsx'));
      // Node follows a link before the hook sees the file, so the load of the link names its target; the guard judges both paths.
      for (const path of ['src/mail/link.tsx', 'src/views/Borrowed.tsx'])
        expect(() => mailViewOf(root, pkgFile(path)), path).toThrow(/is TSX outside modules/);
      expect(load(rel('src/mail/link.tsx')).stdout).toContain('is TSX outside modules');
      expect(load(rel('src/mail/link.tsx')).stdout).not.toContain('RAN');

      expect(mailViewOf(root, pkgFile('src/mail/Body.tsx')).key).toBe('pkg:src/mail/Body.tsx');
    });

    it('refuses a file in a subfolder that is a link to a folder outside the package', () => {
      setup({ mailViews: ['src/mail'] });
      mkdirSync(join(base, 'outside'));
      writeFileSync(join(base, 'outside/X.tsx'), body);
      mkdirSync(pkgFile('src/mail'), { recursive: true });
      symlinkSync(join(base, 'outside'), pkgFile('src/mail/sub'), 'dir');
      expect(() => mailViewOf(root, pkgFile('src/mail/sub/X.tsx'))).toThrow(/is TSX outside modules/);
    });

    it('refuses a file below a node_modules inside the declared folder, and a .TSX', () => {
      setup({ mailViews: ['src/mail'] });
      put('src/mail/node_modules/lib/V.tsx', body);
      put('src/mail/Upper.TSX', body);
      expect(() => mailViewOf(root, pkgFile('src/mail/node_modules/lib/V.tsx'))).toThrow(/is TSX outside modules/);
      expect(() => mailViewOf(root, pkgFile('src/mail/Upper.TSX'))).toThrow(/is TSX outside modules/);
    });

    it('refuses a file that matches a browser glob of the package', () => {
      setup({ mailViews: ['src/mail'], browser: ['src/mail/client/**'] });
      put('src/mail/client/Widget.tsx', body);
      put('src/mail/Body.tsx', body);
      expect(load(rel('src/mail/client/Widget.tsx')).stdout).toContain('is TSX outside modules');
      expect(load(rel('src/mail/client/Widget.tsx')).stdout).not.toContain('RAN');
      expect(load(rel('src/mail/Body.tsx')).stdout).toContain('RAN');
    });

    it('refuses the view of a package the app does not list', () => {
      setup({ mailViews: ['src/mail'] }, {}, false);
      put('src/mail/Body.tsx', body);
      const { stdout } = load(rel('src/mail/Body.tsx'));

      expect(stdout).toContain('is TSX outside modules');
      expect(stdout).not.toContain('RAN');
    });

    it('stops with the K7 message for a malformed declaration of a listed package, and loads nothing', () => {
      setup({ mailViews: ['../x'] });
      put('src/mail/Body.tsx', body);
      const { stdout } = load(rel('src/mail/Body.tsx'));

      expect(stdout).toMatch(/^ERROR DiscoveryError: \[marmeon:K7\] pkg has a "marmeon" field whose "mailViews"/);
      expect(stdout).not.toContain('RAN');
    });

    it('does not read mailViews from the package.json of the app itself', () => {
      setup({}, { marmeon: { mailViews: ['lib'] } });
      write('lib/X.tsx', body);
      const { stdout } = load('lib/X.tsx');

      expect(stdout).toContain('is TSX outside modules');
      expect(stdout).not.toContain('RAN');
    });

    it('refuses a package that is, or contains, the app, so the app is never compiled as a package', () => {
      // The app lists itself through a link to its own folder.
      setup({}, { name: 'app', dependencies: { app: '1.0.0' }, marmeon: { mailViews: ['modules'] } }, false);
      symlinkSync(root, join(root, 'node_modules/app'), 'dir');
      write('modules/x/views/P.tsx', body);
      expect(load('modules/x/views/P.tsx').stdout).toMatch(
        /^ERROR DiscoveryError: \[marmeon:K7\] app has a "marmeon" field whose "mailViews"/,
      );
      expect(load('modules/x/views/P.tsx').stdout).not.toContain('RAN');
      // A package of the workspace root, which contains the app.
      setup({}, { name: 'app', dependencies: { ws: '1.0.0' } }, false);
      writeFileSync(
        join(base, 'package.json'),
        JSON.stringify({ name: 'ws', version: '1.0.0', type: 'module', marmeon: { mailViews: ['app/modules'] } }),
      );
      symlinkSync(base, join(root, 'node_modules/ws'), 'dir');
      write('modules/x/views/P.tsx', body);
      expect(load('modules/x/views/P.tsx').stdout).toMatch(
        /^ERROR DiscoveryError: \[marmeon:K7\] ws has a "marmeon" field whose "mailViews"/,
      );
      expect(load('modules/x/views/P.tsx').stdout).not.toContain('RAN');
    });

    it('starts an app that lists the package above it: a playground inside the package', () => {
      setup({ mailViews: ['src/mail'] });
      // The app moves into the package: `pkg/playground`, listing its parent.
      const playground = join(base, 'packages/pkg/playground');

      mkdirSync(join(playground, 'node_modules'), { recursive: true });
      writeFileSync(join(playground, 'package.json'), JSON.stringify({ type: 'module', dependencies: { pkg: '1.0.0' } }));
      symlinkSync(join(base, 'packages/pkg'), join(playground, 'node_modules/pkg'), 'dir');
      root = playground;
      put('src/mail/Body.tsx', body);
      expect(mailViewOf(root, pkgFile('src/mail/Body.tsx')).key).toBe('pkg:src/mail/Body.tsx');
      expect(load('../src/mail/Body.tsx').stdout).toContain('RAN');
    });

    it('refuses a package inside the modules of the app, and accepts one in a packages folder of the app', () => {
      setup({}, { dependencies: { billing: '1.0.0', lib: '1.0.0' } }, false);
      const make = (dir: string, name: string, folder: string) => {
        mkdirSync(join(root, dir, folder), { recursive: true });
        writeFileSync(
          join(root, dir, 'package.json'),
          JSON.stringify({ name, version: '1.0.0', type: 'module', marmeon: { mailViews: [folder] } }),
        );
        symlinkSync(join(root, dir), join(root, 'node_modules', name), 'dir');
        writeFileSync(join(root, dir, folder, 'V.tsx'), body);
      };

      make('modules/billing', 'billing', 'views');
      expect(load('modules/billing/views/V.tsx').stdout).toMatch(
        /^ERROR DiscoveryError: \[marmeon:K7\] billing has a "marmeon" field/,
      );
      expect(load('modules/billing/views/V.tsx').stdout).not.toContain('RAN');
      // Without the module package, the one in packages/ is accepted.
      rmSync(join(root, 'node_modules/billing'));
      make('packages/lib', 'lib', 'src/mail');
      expect(load('packages/lib/src/mail/V.tsx').stdout).toContain('RAN');
    });

    it('refuses a package below a `modules` that is a link to another folder', () => {
      setup({}, { dependencies: { billing: '1.0.0' } }, false);
      const shared = join(base, 'shared');

      mkdirSync(join(shared, 'billing/views'), { recursive: true });
      writeFileSync(
        join(shared, 'billing/package.json'),
        JSON.stringify({ name: 'billing', version: '1.0.0', type: 'module', marmeon: { mailViews: ['views'] } }),
      );
      writeFileSync(join(shared, 'billing/views/V.tsx'), body);
      symlinkSync(shared, join(root, 'modules'), 'dir');
      symlinkSync(join(root, 'modules/billing'), join(root, 'node_modules/billing'), 'dir');
      expect(load('node_modules/billing/views/V.tsx').stdout).toMatch(
        /^ERROR DiscoveryError: \[marmeon:K7\] billing has a "marmeon" field/,
      );
    });

    it.skipIf(!caseInsensitive())('refuses a package below a `Modules` folder spelt in another case', () => {
      setup({}, { dependencies: { billing: '1.0.0' } }, false);
      mkdirSync(join(root, 'Modules/billing/views'), { recursive: true });
      writeFileSync(
        join(root, 'Modules/billing/package.json'),
        JSON.stringify({ name: 'billing', version: '1.0.0', type: 'module', marmeon: { mailViews: ['views'] } }),
      );
      writeFileSync(join(root, 'Modules/billing/views/V.tsx'), body);
      symlinkSync(join(root, 'Modules/billing'), join(root, 'node_modules/billing'), 'dir');
      expect(load('node_modules/billing/views/V.tsx').stdout).toMatch(
        /^ERROR DiscoveryError: \[marmeon:K7\] billing has a "marmeon" field/,
      );
    });

    it('refuses what the build would leave out: dot-folders, tests, browser files, a backslash in the name', () => {
      setup({ mailViews: ['src'], browser: ['src/client/**'] });
      for (const path of ['src/.hidden/V.tsx', 'src/Body.test.tsx', 'src/Body.spec.tsx', 'src/client/Page.tsx']) put(path, body);
      for (const path of ['src/.hidden/V.tsx', 'src/Body.test.tsx', 'src/Body.spec.tsx', 'src/client/Page.tsx']) {
        expect(() => mailViewOf(root, pkgFile(path)), path).toThrow(/is TSX outside modules/);
        expect(load(rel(path)).stdout, path).toContain('is TSX outside modules');
      }

      put('src/Body.tsx', body);
      expect(load(rel('src/Body.tsx')).stdout).toContain('RAN');
    });

    it.skipIf(process.platform === 'win32')('refuses a file whose name holds a backslash', () => {
      setup({ mailViews: ['src/mail'] });
      put('src/mail/a\\b.tsx', body);
      expect(() => mailViewOf(root, pkgFile('src/mail/a\\b.tsx'))).toThrow(/is TSX outside modules/);
    });

    it('accepts a file for one package only: a link in the folder of one to the folder of another is refused', () => {
      setup({ mailViews: ['src/mail'] });
      const other = join(base, 'packages/other');

      mkdirSync(join(other, 'src/mail'), { recursive: true });
      writeFileSync(
        join(other, 'package.json'),
        JSON.stringify({ name: 'other', version: '1.0.0', type: 'module', marmeon: { mailViews: ['src/mail'] } }),
      );
      writeFileSync(join(other, 'src/mail/Body.tsx'), body);
      symlinkSync(other, join(root, 'node_modules/other'), 'dir');
      write('package.json', JSON.stringify({ type: 'module', dependencies: { pkg: '1.0.0', other: '1.0.0' } }));
      symlinkSync(join(other, 'src/mail/Body.tsx'), pkgFile('src/mail/viaOther.tsx'));
      expect(mailViewOf(root, join(other, 'src/mail/Body.tsx')).key).toBe('other:src/mail/Body.tsx');
      expect(() => mailViewOf(root, pkgFile('src/mail/viaOther.tsx'))).toThrow(/is TSX outside modules/);
    });

    it('judges the packages once per process: a later change of a package.json does not change a verdict', () => {
      setup({ mailViews: ['src/mail'] });
      put('src/mail/Body.tsx', body);
      expect(mailViewOf(root, pkgFile('src/mail/Body.tsx')).key).toBe('pkg:src/mail/Body.tsx');
      writeFileSync(join(base, 'packages/pkg/package.json'), '{ not json');
      expect(mailViewOf(root, pkgFile('src/mail/Body.tsx')).key).toBe('pkg:src/mail/Body.tsx');
    });

    it('refuses what cannot be judged: an app package.json that cannot be read, never a compile', () => {
      setup({ mailViews: ['src/mail'] });
      put('src/mail/Body.tsx', body);
      write('package.json', '{ not json');
      expect(() => mailViewOf(root, pkgFile('src/mail/Body.tsx'))).toThrow(/cannot be judged/);
    });

    it('still compiles a view of an app module and leaves a .tsx below node_modules to Node', () => {
      setup({ mailViews: ['src/mail'] });
      write('modules/x/mail/View.tsx', 'export default <b />;\n');
      write('node_modules/lib/View.tsx', body);
      expect(JSON.parse(load('modules/x/mail/View.tsx').stdout)).toMatchObject({ runtime: 'react', type: 'b' });
      expect(load('node_modules/lib/View.tsx').stdout).toContain('Unknown file extension ".tsx"');
    });
  });

  it('names the install command when oxc-transform is missing', () => {
    write('modules/x/mail/View.tsx', 'export default <p />;\n');
    write(
      'hide.mjs',
      "import { registerHooks } from 'node:module';\nregisterHooks({ resolve(specifier, context, next) { if (specifier === 'oxc-transform') throw Object.assign(new Error('Cannot find module'), { code: 'MODULE_NOT_FOUND' }); return next(specifier, context); } });\n",
    );
    expect(load('modules/x/mail/View.tsx', 'hide.mjs').stdout).toContain(
      `ERROR ConfigError: Mail views are TSX and need oxc-transform to be compiled. Install it: pnpm add -D "oxc-transform@${OXC_TRANSFORM_RANGE}"`,
    );
  });
});

describe('mailViewRefusal', () => {
  let root: string;

  beforeEach(() => {
    root = realpathSync(tempDir('marmeon-mail-views-guard-'));
    mkdirSync(join(root, 'modules/x/mail'), { recursive: true });
    writeFileSync(join(root, 'modules/x/mail/View.tsx'), '');
    writeFileSync(join(root, 'Outside.tsx'), '');
  });

  it('accepts a view of a module and refuses what cannot be resolved or lies outside the app', () => {
    expect(mailViewRefusal(root, join(root, 'modules/x/mail/View.tsx'))).toBeUndefined();
    expect(mailViewRefusal(root, join(root, 'modules/x/mail/Missing.tsx'))).toMatch(/cannot be resolved/);
    expect(mailViewRefusal(root, join(root, 'Outside.tsx'))).toMatch(/^Outside\.tsx is TSX outside modules/);
    expect(mailViewRefusal(join(root, 'modules'), join(root, 'modules/x/mail/View.tsx'))).toMatch(/is TSX outside modules/);
  });

  it('refuses a link from outside the folder to a mail view, though the target is one', () => {
    mkdirSync(join(root, 'modules/x/views'), { recursive: true });
    symlinkSync(join(root, 'modules/x/mail/View.tsx'), join(root, 'modules/x/views/Borrowed.tsx'));
    expect(mailViewRefusal(root, join(root, 'modules/x/views/Borrowed.tsx'))).toMatch(/is TSX outside modules/);
  });

  it('refuses a file below a node_modules inside the mail folder', () => {
    mkdirSync(join(root, 'modules/x/mail/node_modules/lib'), { recursive: true });
    writeFileSync(join(root, 'modules/x/mail/node_modules/lib/V.tsx'), '');
    expect(mailViewRefusal(root, join(root, 'modules/x/mail/node_modules/lib/V.tsx'))).toMatch(/is TSX outside modules/);
  });

  it('refuses a link inside the mail folder to a file outside it or outside the app, judged by where it leads', () => {
    mkdirSync(join(root, 'modules/x/views'), { recursive: true });
    writeFileSync(join(root, 'modules/x/views/P.tsx'), '');
    const outside = realpathSync(tempDir('marmeon-mail-views-guard-outside-'));

    writeFileSync(join(outside, 'Evil.tsx'), '');
    symlinkSync(join(root, 'modules/x/views/P.tsx'), join(root, 'modules/x/mail/Alias.tsx'));
    symlinkSync(join(outside, 'Evil.tsx'), join(root, 'modules/x/mail/Evil.tsx'));
    expect(mailViewRefusal(root, join(root, 'modules/x/mail/Alias.tsx'))).toMatch(/is TSX outside modules/);
    expect(mailViewRefusal(root, join(root, 'modules/x/mail/Evil.tsx'))).toMatch(/is TSX outside modules/);
  });

  it.skipIf(process.platform === 'win32')('refuses a name with a backslash that only looks like a path out of the folder', () => {
    mkdirSync(join(root, 'modules/x/views'), { recursive: true });
    writeFileSync(join(root, 'modules/x/mail\\..\\views\\P.tsx'), '');
    writeFileSync(join(root, 'modules/x/mail/a\\b.tsx'), '');
    expect(mailViewRefusal(root, join(root, 'modules/x/mail\\..\\views\\P.tsx'))).toMatch(/is TSX outside modules/);
    expect(mailViewRefusal(root, join(root, 'modules/x/mail/a\\b.tsx'))).toMatch(/is TSX outside modules/);
  });

  it('refuses a `..` that leaves the folder, even when the file exists', () => {
    mkdirSync(join(root, 'modules/x/views'), { recursive: true });
    writeFileSync(join(root, 'modules/x/views/P.tsx'), '');
    expect(mailViewRefusal(root, `${root}/modules/x/mail/../views/P.tsx`)).toMatch(/is TSX outside modules/);
    expect(mailViewRefusal(root, `${root}/modules/x/mail/../mail/View.tsx`)).toBeUndefined();
  });
});

describe('tsxFileOf', () => {
  it('answers only for a .tsx file URL outside node_modules', () => {
    expect(tsxFileOf('file:///app/modules/x/mail/V.tsx')).toBe('/app/modules/x/mail/V.tsx');
    expect(tsxFileOf('file:///app/node_modules/x/V.tsx')).toBeUndefined();
    expect(tsxFileOf('file:///app/node_modules%2Fx/V.tsx')).toBeUndefined();
    expect(tsxFileOf('file:///app/a.ts')).toBeUndefined();
    expect(tsxFileOf('data:text/javascript,1')).toBeUndefined();
  });
});

describe('jsxOptions', () => {
  it('throws a ConfigError naming the path when tsconfig.json exists but cannot be read, not the defaults', () => {
    const root = tempDir('marmeon-mail-views-jsx-');

    mkdirSync(join(root, 'tsconfig.json'));
    expect(() => jsxOptions(root)).toThrow(/tsconfig\.json cannot be read \(EISDIR\)/);
    expect(() => jsxOptions(root)).toThrow(ConfigError);
  });

  it('defaults to react and throws a ConfigError for a tsconfig that is not JSON', () => {
    const root = tempDir('marmeon-mail-views-jsx-');

    expect(jsxOptions(root)).toEqual({ importSource: 'react' });
    const broken = tempDir('marmeon-mail-views-jsx-');

    writeFileSync(join(broken, 'tsconfig.json'), '{ "compilerOptions": ');
    expect(() => jsxOptions(broken)).toThrow(ConfigError);
  });
});

describe('the optional peer', () => {
  it('uses the range of the manifest, and the manifest marks it optional', () => {
    const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

    expect(manifest.peerDependencies['oxc-transform']).toBe(OXC_TRANSFORM_RANGE);
    expect(manifest.peerDependenciesMeta['oxc-transform']).toEqual({ optional: true });
    expect(manifest.dependencies['oxc-transform']).toBeUndefined();
  });
});

describe('computeInjectionArtifacts', () => {
  it('takes in a mail view and leaves a page view, a test and a link to another folder out', () => {
    const root = realpathSync(tempDir('marmeon-mail-views-artifacts-'));
    const source = "import { Dep } from './Dep.ts';\nexport class A { constructor(dep: Dep) {} }\n";

    for (const path of [
      'modules/x/mail/View.tsx',
      'modules/x/views/Page.tsx',
      'modules/x/mail/View.test.tsx',
      'modules/x/mail/Mail.ts',
    ]) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), source);
    }

    symlinkSync(join(root, 'modules/x/views/Page.tsx'), join(root, 'modules/x/mail/Alias.tsx'));
    expect(Object.keys(computeInjectionArtifacts(root).files).sort()).toEqual([
      'modules/x/mail/Mail.ts',
      'modules/x/mail/View.tsx',
    ]);
  });
});
