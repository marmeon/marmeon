import { chmodSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import vm from 'node:vm';
import { describe, expect, it, onTestFinished } from 'vitest';
import { findController, type RoutedAction } from './source.ts';
import { tempDir } from '../../../../scripts/test/temp-dir.js';

const klass = (name: string) => `export class ${name} {\n  handle() {\n    return new Response('x');\n  }\n}\n`;

/** A fresh app root (real path) plus helpers to write files below it and to import a class from one. */
function app() {
  const root = realpathSync.native(tempDir('marmeon-devtools-source-'));
  const write = (relative: string, text: string, base = root) => {
    const file = join(base, relative);

    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);

    return file;
  };
  const load = async (file: string, name: string) =>
    ((await import(pathToFileURL(file).href)) as Record<string, Function>)[name]!;

  return { root, write, load };
}

/**
 * A class that V8 places in `file`: evaluated with the file's `file:` URL as its name, so its position is exact (a transformed
 * import can shift lines). The file is written with the same text, for what the finder reads.
 */
function placedIn(write: (relative: string, text: string) => string, relative: string, name: string, header = ''): Function {
  const source = `${header}(class ${name} {\n  constructor() {}\n\n  handle() {}\n})\n`;
  const file = write(relative, source);

  return vm.runInThisContext(source, { filename: pathToFileURL(file).href }) as Function;
}

const routed = (path: string, action: unknown): RoutedAction => ({ path, action });

describe('findController', () => {
  it('tells two same-named controllers of two app modules apart by the route path, and refuses an ambiguous name', async () => {
    const { root, write, load } = app();
    const users = await load(write('modules/users/ShowController.ts', klass('ShowController')), 'ShowController');
    const posts = await load(write('modules/posts/ShowController.ts', klass('ShowController')), 'ShowController');
    const routes = [routed('/users/:id', users), routed('/posts/:id', posts)];

    expect((await findController(root, routes, 'ShowController', '/users/:id'))?.display).toBe('modules/users/ShowController.ts');
    expect((await findController(root, routes, 'ShowController', '/posts/:id'))?.display).toBe('modules/posts/ShowController.ts');
    expect(await findController(root, routes, 'ShowController')).toBeUndefined();
    expect(await findController(root, routes, 'ShowController', '/nothing')).toBeUndefined();
  });

  it('opens a controller of a package never as the same-named app class, whether the app class is routed or not', async () => {
    const { root, write, load } = app();
    const pkg = placedIn(write, 'node_modules/acme/Show.ts', 'ShowController');
    const own = await load(write('modules/users/ShowController.ts', klass('ShowController')), 'ShowController');
    const routes = [routed('/acme', pkg), routed('/users/:id', own)];

    expect(await findController(root, routes, 'ShowController', '/acme')).toBeUndefined();
    expect((await findController(root, routes, 'ShowController', '/users/:id'))?.display).toBe('modules/users/ShowController.ts');
    // Only the package's class is routed: the app's file of that name stays unopened.
    expect(await findController(root, [routed('/acme', pkg)], 'ShowController')).toBeUndefined();
  });

  it('answers none for a class in a .ts file below node_modules or dist, in a folder with a package.json, outside the app behind a link, or in a .mjs file', async () => {
    const { root, write, load } = app();
    const other = app();

    write('modules/users/ShowController.ts', klass('ShowController')); // the same name in the app, never the answer
    write('packages/acme/package.json', '{}');
    const cases: Record<string, Function> = {
      nodeModules: placedIn(write, 'node_modules/acme/Show.ts', 'ShowController'),
      dist: placedIn(write, 'dist/Show.ts', 'ShowController'),
      nested: await load(write('packages/acme/src/Show.ts', klass('ShowController')), 'ShowController'),
      mjs: await load(write('modules/users/Plain.mjs', klass('ShowController')), 'ShowController'),
    };

    write('Out.ts', klass('ShowController'), other.root);
    symlinkSync(join(other.root, 'Out.ts'), join(root, 'modules/users/Linked.ts'));
    cases.outside = await load(join(root, 'modules/users/Linked.ts'), 'ShowController');

    for (const [name, cls] of Object.entries(cases)) {
      expect(await findController(root, [routed('/x', cls)], 'ShowController', '/x'), name).toBeUndefined();
    }

    // A .ts file in a plain module folder is found: each case above is refused for where it is or what it ends in.
    const own = await load(write('modules/users/Own.ts', klass('ShowController')), 'ShowController');

    expect((await findController(root, [routed('/x', own)], 'ShowController', '/x'))?.display).toBe('modules/users/Own.ts');
  });

  it('finds the class of an app whose root is a link to the real folder: the file is judged by its real path', async () => {
    const real = app();
    const cls = await real.load(real.write('modules/users/Own.ts', klass('ShowController')), 'ShowController');
    const links = realpathSync.native(tempDir('marmeon-devtools-source-'));
    const root = join(links, 'app');

    symlinkSync(real.root, root);
    const found = await findController(root, [routed('/x', cls)], 'ShowController', '/x');

    expect(found).toMatchObject({ file: join(real.root, 'modules/users/Own.ts'), display: 'modules/users/Own.ts' });
  });

  it('finds the same class held by two routes without a route path: it is one class', async () => {
    const { root, write, load } = app();
    const cls = await load(write('modules/users/ShowController.ts', klass('ShowController')), 'ShowController');
    const found = await findController(root, [routed('/a', cls), routed('/b', cls)], 'ShowController');

    expect(found?.display).toBe('modules/users/ShowController.ts');
  });

  it('answers none when the file of the class is gone after it loaded', async () => {
    const { root, write } = app();
    const cls = placedIn(write, 'modules/users/Gone.ts', 'ShowController');

    rmSync(join(root, 'modules/users/Gone.ts'));
    expect(await findController(root, [routed('/x', cls)], 'ShowController', '/x')).toBeUndefined();
  });

  it.skipIf(process.getuid?.() === 0)('keeps V8’s line when the file cannot be read', async () => {
    const { root, write } = app();
    const cls = placedIn(write, 'modules/users/Locked.ts', 'ShowController', '// head\n\n');
    const file = join(root, 'modules/users/Locked.ts');

    chmodSync(file, 0);
    onTestFinished(() => chmodSync(file, 0o600));
    // The class is on line 3, its constructor — V8's position — on line 4.
    expect((await findController(root, [routed('/x', cls)], 'ShowController', '/x'))?.line).toBe(4);
  });

  it('answers none for a class that V8 cannot place in a file', async () => {
    const { root, write } = app();
    const file = write('modules/x/Show.ts', klass('ShowController'));
    // `sourceURL` gives V8 a name without the file: scheme, as Vite's module runner does.
    const evaluated = vm.runInThisContext(`(class ShowController { handle() {} })\n//# sourceURL=${file}`) as Function;

    expect(await findController(root, [routed('/x', evaluated)], 'ShowController', '/x')).toBeUndefined();
  });

  it('answers none for what is no controller: a closure, a class without handle, a class that no route holds', async () => {
    const { root, write, load } = app();
    const file = write(
      'modules/x/Things.ts',
      `${klass('ShowController')}\nexport class NoHandle {}\nexport class Unrouted {\n  handle() {}\n}\n`,
    );
    const show = await load(file, 'ShowController');
    const noHandle = await load(file, 'NoHandle');
    const unrouted = await load(file, 'Unrouted');
    const closure = () => 'x';

    expect(await findController(root, [routed('/a', show)], 'ShowController', '/a')).toMatchObject({
      display: 'modules/x/Things.ts',
    });
    expect(await findController(root, [routed('/a', noHandle)], 'NoHandle', '/a')).toBeUndefined();
    expect(await findController(root, [routed('/a', closure)], 'closure', '/a')).toBeUndefined();
    expect(await findController(root, [routed('/a', show)], 'Unrouted')).toBeUndefined();
    expect(unrouted.name).toBe('Unrouted');
    expect(await findController(root, [routed('/a', show)], 'a.b', '/a')).toBeUndefined();
  });

  it('takes the class’s own line when its name occurs once in the file, and V8’s line (the constructor’s) when it occurs twice', async () => {
    const { root, write } = app();
    const once = placedIn(write, 'modules/x/Once.ts', 'Once', '// head\n\n');
    const twice = placedIn(write, 'modules/x/Twice.ts', 'Twice', '// class Twice is below\n\n');

    expect((await findController(root, [routed('/o', once)], 'Once', '/o'))?.line).toBe(3);
    expect((await findController(root, [routed('/t', twice)], 'Twice', '/t'))?.line).toBe(4);
  });
});
