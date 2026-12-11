import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Application } from '@marmeon/core';
import { defineRequest, defineRoutes, everyone, Router } from '@marmeon/router';
import { describe, expect, it, beforeAll } from 'vitest';
import { RouteTypes } from './route-types.ts';
import { tempDir } from '../../../scripts/test/temp-dir.js';

describe('RouteTypes — routes under a locale', () => {
  const router = new Router().load(
    { group: 'web' },
    defineRoutes((Route) => {
      const pages = Route.localized().authorize(everyone);

      pages.get('/about', () => 'about').name('about');
      pages.get('/about/features/:feature', () => 'feature').name('about.feature');
      Route.authorize(everyone)
        .get('/impressum', () => 'legal')
        .name('legal');
    }),
  );
  const types = new RouteTypes({ root: tempDir('marmeon-route-types-'), definition: {} } as unknown as Application, router);

  it('marks the entry with localized: true and writes the path with /:locale in front', async () => {
    const { source } = await types.render();

    expect(source).toContain("'about': { method: 'get'; path: '/:locale/about'; localized: true };");
    expect(source).toContain("'about.feature': { method: 'get'; path: '/:locale/about/features/:feature'; localized: true };");
    expect(source).toContain("'legal': { method: 'get'; path: '/impressum' };");
  });

  it('writes localized: true into the routes of the browser, and nothing for the route without its locale', () => {
    const { routes } = types.browserRoutes();

    expect(routes.about).toEqual({ method: 'get', path: '/:locale/about', localized: true });
    expect(routes.legal).toEqual({ method: 'get', path: '/impressum' });
    expect(Object.keys(routes)).toEqual(['about', 'about.feature', 'legal']);
  });
});

describe('RouteTypes — a controller no file of the app exports', () => {
  class PackagePageController {
    handle() {
      return 'page';
    }
  }
  class PackageFormController {
    static request = defineRequest({ schema: { '~standard': { version: 1, vendor: 'test', validate: () => ({ value: {} }) } } });
    handle() {
      return 'sent';
    }
  }
  // Same names as classes of the app, but defined here, like a controller of a package.
  class ShowLoginController {
    handle() {
      return 'login';
    }
  }
  class ShowSignupController {
    handle() {
      return 'signup';
    }
  }
  class Weird {
    static name = 'a(';
    handle() {
      return 'weird';
    }
  }
  const root = tempDir('marmeon-route-types-');
  let result: { source: string; warnings: string[] };

  function write(file: string, text: string): void {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text);
  }

  const warningFor = (name: string) => result.warnings.filter((warning) => warning.includes(`[${name}]`));

  beforeAll(async () => {
    write('package.json', '{"name":"app","type":"module"}');
    write(
      'modules/hidden.ts',
      "class HiddenController { handle() { return 'hidden'; } }\nexport function register(open: any) { open.get('/hidden', HiddenController).name('hidden.show'); }\n",
    );
    write('modules/auth.ts', 'class ShowLoginController {}\nexport const other = 1;\n');
    write('modules/signup.ts', 'export class ShowSignupController {}\n');
    write('packages/cms/package.json', '{"name":"cms","type":"module"}');
    write(
      'packages/cms/src/admin.ts',
      "class ShowAdminController { handle() { return 'admin'; } }\nexport function register(open: any) { open.get('/admin', ShowAdminController).name('cms.admin'); }\n",
    );
    write(
      'modules/dollar.ts',
      "class DollarController$ { handle() { return 1; } }\nexport function register(open: any) { open.get('/dollar', DollarController$).name('dollar.show'); }\n",
    );
    write('modules/cash.ts', "export class CashController$ { handle() { return 'cash'; } }\n");
    const outside = tempDir('marmeon-route-types-outside-');

    writeFileSync(join(outside, 'package.json'), '{"name":"outside","type":"module"}');
    writeFileSync(
      join(outside, 'linked.ts'),
      "class ShowLinkedController { handle() { return 'linked'; } }\nexport function register(open: any) { open.get('/linked', ShowLinkedController).name('linked.show'); }\n",
    );
    symlinkSync(join(outside, 'linked.ts'), join(root, 'modules/linked.ts'));
    write('packages/cms/src/settings.ts', "export class ShowSettingsController { handle() { return 'settings'; } }\n");

    const hidden = (await import(pathToFileURL(join(root, 'modules/hidden.ts')).href)) as { register(open: unknown): void };
    const admin = (await import(pathToFileURL(join(root, 'packages/cms/src/admin.ts')).href)) as {
      register(open: unknown): void;
    };
    const settings = (await import(pathToFileURL(join(root, 'packages/cms/src/settings.ts')).href)) as {
      ShowSettingsController: new () => { handle(): string };
    };
    const dollar = (await import(pathToFileURL(join(root, 'modules/dollar.ts')).href)) as { register(open: unknown): void };
    const linked = (await import(pathToFileURL(join(outside, 'linked.ts')).href)) as { register(open: unknown): void };
    const cash = (await import(pathToFileURL(join(root, 'modules/cash.ts')).href)) as {
      CashController$: new () => { handle(): string };
    };
    const router = new Router().load(
      { group: 'web' },
      defineRoutes((Route) => {
        const open = Route.authorize(everyone);

        open.prefix('/pages').fallback(PackagePageController).name('pages.show');
        open.post('/send', PackageFormController).name('pages.send');
        open.get('/login', ShowLoginController).name('login.show');
        open.get('/signup', ShowSignupController).name('signup.show');
        open.get('/settings', settings.ShowSettingsController).name('cms.settings');
        open.get('/weird', Weird).name('weird.show');
        open.get('/cash', cash.CashController$).name('cash.show');
        hidden.register(open);
        dollar.register(open);
        linked.register(open);
        admin.register(open);
      }),
    );

    result = await new RouteTypes({ root, definition: {} } as unknown as Application, router).render();
  });

  it('warns about a class the app defines and does not export, and about nothing else', () => {
    expect(result.warnings).toHaveLength(2);
    expect(warningFor('hidden.show')).toHaveLength(1);
    expect(warningFor('hidden.show')[0]).toContain('HiddenController is not exported by any file of the app');
  });

  it('matches a class name that ends in a dollar sign as written, warning for an unexported one and importing an exported one', () => {
    expect(warningFor('dollar.show')).toHaveLength(1);
    expect(warningFor('dollar.show')[0]).toContain('DollarController$ is not exported by any file of the app');
    expect(warningFor('cash.show')).toEqual([]);
    expect(result.source).toContain("import type { CashController$ } from '../modules/cash.ts';");
  });

  it('does not crash on a class whose name is no identifier, and does not warn about it', () => {
    expect(warningFor('weird.show')).toEqual([]);
  });

  it('does not warn about a class defined in a file a symlink of the app points out of the app root to', () => {
    expect(warningFor('linked.show')).toEqual([]);
  });

  it('does not warn about a class of a package that shares its name with an unexported class of the app', () => {
    expect(warningFor('login.show')).toEqual([]);
  });

  it('gives no warning for a class of a package that shares its name with an exported class of the app', () => {
    expect(warningFor('signup.show')).toEqual([]);
    expect(result.source).not.toContain('ShowSignupController');
    expect(result.source).toMatch(/'signup\.show': \{ method: 'get'; path: '\/signup' \};/);
  });

  it('does not warn about a class of a nested package, which is no file of the app', () => {
    expect(warningFor('cms.admin')).toEqual([]);
  });

  it('still imports a class a nested package exports', () => {
    expect(result.source).toContain("import type { ShowSettingsController } from '../packages/cms/src/settings.ts';");
  });
});

describe('RouteTypes — the views of a package', () => {
  const router = new Router();

  function appWith(packages: Record<string, { marmeon: unknown; files: readonly string[] }>): string {
    const root = join(realpathSync(tempDir('marmeon-route-types-')), 'app');

    mkdirSync(root);
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({
        name: 'app',
        type: 'module',
        dependencies: Object.fromEntries(Object.keys(packages).map((name) => [name, '1.0.0'])),
      }),
    );
    for (const [name, { marmeon, files }] of Object.entries(packages)) {
      const dir = join(root, 'node_modules', name);

      mkdirSync(dir, { recursive: true });
      writeFileSync(
        join(dir, 'package.json'),
        JSON.stringify({
          name,
          version: '1.0.0',
          type: 'module',
          exports: {
            './views/*': './dist/views/*.js',
            './area/client': './dist/area/client.js',
            './area/ssr': './dist/area/ssr.js',
            './lang/*': './dist/lang/*.js',
          },
          marmeon,
        }),
      );
      for (const file of files) {
        mkdirSync(dirname(join(dir, file)), { recursive: true });
        writeFileSync(join(dir, file), '');
      }
    }

    return root;
  }

  const render = (root: string) => new RouteTypes({ root, definition: {} } as unknown as Application, router).render();

  it('lists every view of a package as <namespace>::<view>', async () => {
    const root = appWith({
      '@acme/status-board': {
        marmeon: { namespace: 'status', entry: { client: './area/client', ssr: './area/ssr' }, views: './views' },
        files: ['dist/area/client.js', 'dist/area/ssr.js', 'dist/views/Index.js', 'dist/views/entries/Edit.js'],
      },
      '@acme/more': {
        marmeon: { namespace: 'more', entry: { client: './area/client', ssr: './area/ssr' }, views: './views' },
        files: ['dist/views/Card.js'],
      },
    });
    const { source } = await render(root);

    expect(source).toContain("'status::Index': true;");
    expect(source).toContain("'status::entries/Edit': true;");
    expect(source).toContain("'more::Card': true;");
  });

  it('lists nothing for a package without views, or without a namespace', async () => {
    const root = appWith({
      '@acme/texts': { marmeon: { namespace: 'texts', lang: './lang' }, files: [] },
      '@acme/plain': { marmeon: { providers: [] }, files: ['dist/views/Card.js'] },
    });
    const { source } = await render(root);

    expect(source).not.toContain('::');
    expect(source).toContain("interface Views {\n    'system/errors/Error': true;\n  }");
  });

  it('writes a view name as a string literal, quoted', async () => {
    const root = appWith({
      '@acme/status-board': {
        marmeon: { namespace: 'status', entry: { client: './area/client', ssr: './area/ssr' }, views: './views' },
        files: ['dist/views/Index.js'],
      },
    });
    const { source } = await render(root);

    expect(source).toContain(`    ${JSON.stringify('status::Index').replaceAll('"', "'")}: true;`);
  });

  it('stops on a package that declares its views wrongly', async () => {
    const root = appWith({ '@acme/status-board': { marmeon: { namespace: 'App', views: './views' }, files: [] } });

    await expect(render(root)).rejects.toThrow('"namespace" is not valid');
  });
});
