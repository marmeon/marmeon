import { existsSync, globSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, matchesGlob, relative, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Application } from '@marmeon/core';
import {
  escapesRoot,
  isNamespace,
  isViewName,
  packageSurfaces,
  PAGE_TESTS_GLOB,
  PAGES_GLOB,
  refuseLeavingProject,
  withCode,
  writeGeneratedFile,
  type PackageSurface,
} from '@marmeon/core/internal';
import {
  BROWSER_ROUTES_FILE,
  ERROR_PAGE,
  legacyFrameworkPage,
  matchesRoutePatterns,
  pageName,
  writeBrowserRoutes,
  browserRoutes,
  type BrowserRoutes,
} from '@marmeon/http/internal';
import { Router, type RouteDefinition } from '@marmeon/router';
import { isControllerClass } from '@marmeon/router/internal';
import { definingFiles } from './function-source.ts';

/** Where the generated routes and views live, relative to the app root. Committed, like `bootstrap/database.d.ts`. */
export const ROUTES_FILE = 'bootstrap/routes.ts';

/** The format of the generated file, as its third header line: `--check` tells a file of another Marmeon version from one that is merely stale. */
const FORMAT_MARK = '// @marmeon-format 1';

interface Located {
  readonly file: string;
  readonly exportName: string;
}

/**
 * Generates `bootstrap/routes.ts` from the booted app: `interface Routes` for the type checker — every
 * named route with its method, path and controller class — and the page components as `interface Views`. Types
 * only: the routes the browser may learn go to `.marmeon/routes.json` (not committed), from which the `marmeon()`
 * Vite plugin builds `virtual:marmeon/routes` with just the names client code writes out. So the committed
 * file depends on routes and views alone (`--check`), and no importable table of every route sits in the repo.
 * Both are written only when something changed, so watchers stay calm.
 */
export class RouteTypes {
  readonly #app: Application;
  readonly #router: Router;

  constructor(app: Application, router: Router) {
    this.#app = app;
    this.#router = router;
  }

  get path(): string {
    return join(this.#app.root, ROUTES_FILE);
  }

  async render(): Promise<{ source: string; warnings: string[] }> {
    const warnings: string[] = [];
    const named = this.#router.routes.filter(
      (route): route is RouteDefinition & { routeName: string } => route.routeName !== undefined,
    );

    named.sort((a, b) => (a.routeName < b.routeName ? -1 : 1));

    const { located: controllers, unexported } = await this.#locateControllers(named);
    const imports = new Map<Function, string>();
    const aliases = new Set<string>();
    const importLines: string[] = [];

    for (const route of named) {
      const action = route.action;

      if (!isControllerClass(action) || imports.has(action)) continue;
      const located = controllers.get(action);

      if (!located) {
        // Reported only when V8 places the class in a file of the app. One from a package, from a folder with its own
        // `package.json`, or of unknown origin gets no warning: the app cannot export it, and a warning without proof
        // would be false.
        if (!unexported.has(action)) continue;
        warnings.push(
          `Route [${route.routeName}]: ${action.name || 'its controller'} is not exported by any file of the app — useForm('${route.routeName}', …) has no fields.`,
        );
        continue;
      }

      let alias = located.exportName === 'default' ? action.name || 'Controller' : located.exportName;

      for (let n = 2; aliases.has(alias); n++)
        alias = `${located.exportName === 'default' ? action.name : located.exportName}${n}`;
      aliases.add(alias);
      imports.set(action, alias);
      const specifier = relativeImport(join(this.#app.root, 'bootstrap'), located.file);

      importLines.push(
        located.exportName === alias
          ? `import type { ${alias} } from ${quote(specifier)};`
          : `import type { ${located.exportName} as ${alias} } from ${quote(specifier)};`,
      );
    }

    importLines.sort((a, b) => (a < b ? -1 : 1));

    const clientRoutes = this.#app.definition.clientRoutes ?? {};
    const browser = this.browserRoutes();

    for (const [option, patterns] of [
      ['include', clientRoutes.include ?? []],
      ['except', clientRoutes.except ?? []],
    ] as const) {
      for (const pattern of patterns) {
        if (!named.some((route) => matchesRoutePatterns(route.routeName, [pattern])))
          warnings.push(`clientRoutes.${option}: '${pattern}' matches no named route.`);
      }
    }

    const entries = named.map((route) => {
      const methods = [...new Set(route.methods.map((method) => method.toLowerCase()))];
      const controller = isControllerClass(route.action) ? imports.get(route.action) : undefined;
      const fields = [
        `method: ${methods.map(quote).join(' | ')}`,
        `path: ${quote(route.path)}`,
        ...(controller ? [`controller: typeof ${controller}`] : []),
        ...(route.localized ? ['localized: true'] : []),
        ...(Object.hasOwn(browser.routes, route.routeName) ? [] : ['browser: false']),
      ];

      return `    ${quote(route.routeName)}: { ${fields.join('; ')} };`;
    });

    const views = [...new Set([...this.#views(), ...this.#packageViews(), ERROR_PAGE])].sort();

    const source = [
      '// Generated by `marmeon route:types` from the routes and views of the app — do not edit.',
      '// `marmeon dev` and `marmeon build` keep it current; CI checks it with `marmeon route:types --check`.',
      FORMAT_MARK,
      '',
      ...(importLines.length ? [...importLines, ''] : []),
      "declare module '@marmeon/router' {",
      ...(entries.length ? ['  interface Routes {', ...entries, '  }'] : ['  interface Routes {}']),
      '}',
      '',
      "declare module '@marmeon/http/page' {",
      '  interface Views {',
      ...views.map((view) => `    ${quote(view)}: true;`),
      '  }',
      '}',
      '',
    ].join('\n');

    return { source, warnings };
  }

  /** The routes the browser may learn and those it never does — the content of `.marmeon/routes.json`. */
  browserRoutes(): BrowserRoutes {
    return browserRoutes(this.#router.routes, this.#app.definition.clientRoutes);
  }

  /** Where `.marmeon/routes.json` lives. */
  get browserRoutesPath(): string {
    return join(this.#app.root, BROWSER_ROUTES_FILE);
  }

  /** Writes `bootstrap/routes.ts` and `.marmeon/routes.json`; `changed` says whether the committed file changed. */
  async write(): Promise<{ changed: boolean; warnings: string[] }> {
    this.#refuseNewer();
    const { source, warnings } = await this.render();
    // A file that leads out of the project is not read (it could be a device or a FIFO): the write refuses it.
    const changed = this.#leavesProject() || !existsSync(this.path) || readFileSync(this.path, 'utf8') !== source;

    if (changed) writeGeneratedFile(this.#app.root, this.path, source);
    writeBrowserRoutes(this.#app.root, this.browserRoutes());

    return { changed, warnings };
  }

  /**
   * How the committed file relates to this version's format: `undefined` without a file, `'current'`, `'newer'` (a process of a
   * newer Marmeon wrote it: never touched) or `'other'` (no mark or an older one: regenerating is the fix).
   */
  fileFormat(): 'current' | 'newer' | 'other' | undefined {
    refuseLeavingProject(this.#app.root, this.path, 'read');
    if (!existsSync(this.path)) return undefined;
    const lines = readFileSync(this.path, 'utf8').split(/\r?\n/).slice(0, 5);

    if (lines.includes(FORMAT_MARK)) return 'current';
    const found = lines.map((line) => /^\/\/ @marmeon-format (\d+)$/.exec(line)?.[1]).find((n) => n !== undefined);

    return found !== undefined && Number(found) > 1 ? 'newer' : 'other';
  }

  #leavesProject(): boolean {
    return escapesRoot(this.#app.root, this.path) !== undefined;
  }

  /** The message that stops a write over a file of a newer format. */
  #refuseNewer(): void {
    // The write refuses a file that leads out of the project, without reading it.
    if (!this.#leavesProject() && this.fileFormat() === 'newer')
      throw new Error(
        withCode(
          'H2',
          `${relative(this.#app.root, this.path)} was generated by a newer version of Marmeon — update @marmeon/* and is left unchanged`,
        ),
      );
  }

  /** Whether the committed file matches the app (`.marmeon/routes.json` is not committed: not compared). */
  async isCurrent(): Promise<boolean> {
    refuseLeavingProject(this.#app.root, this.path, 'read');

    return existsSync(this.path) && readFileSync(this.path, 'utf8') === (await this.render()).source;
  }

  /**
   * Every view of a package the app lists that declares a namespace, as `<namespace>::<view>` — with or without an entry of its own.
   * Read from the packages' `package.json` and the folders they name; nothing of a package runs (docs/pages.md#pages-of-a-package).
   */
  #packageViews(): string[] {
    // An app without a `package.json` lists no packages.
    if (!existsSync(join(this.#app.root, 'package.json'))) return [];

    return packageSurfaces({ root: this.#app.root }).flatMap(viewsOf);
  }

  #views(): string[] {
    // Matched against the relative path: `globSync`'s `exclude` patterns take in the app root, whose `[` or `{` would break them.
    const files = globSync(PAGES_GLOB, { cwd: this.#app.root })
      .map((file) => file.replaceAll('\\', '/'))
      .filter((file) => !matchesGlob(file, PAGE_TESTS_GLOB))
      .map((file) => ({ file, name: pageName(file) }));
    // `::` separates a package from its page (`package::Page`): an app page must not take such a name.
    const reserved = files.filter(({ name }) => name?.includes('::')).map(({ file }) => file);

    if (reserved.length > 0) {
      throw new Error(
        reserved
          .map((file) => `${file}: "::" is reserved for the pages of packages (package::Page) — rename the file or its folder.`)
          .join('\n'),
      );
    }

    // A file in the former place of an error page or the backdrop would silently lose to the built-in page.
    const moved = files.flatMap(({ file }) => {
      const now = legacyFrameworkPage(file);

      return now ? [[file, now] as const] : [];
    });

    if (moved.length > 0) {
      throw new Error(
        withCode(
          'K14',
          moved
            .map(
              ([old, now]) =>
                `${old} is no page of the framework any more: move it to ${now} (the error pages and the layer backdrop live in the system module). See docs/errors.md#your-own-error-page.`,
            )
            .join('\n'),
        ),
      );
    }

    return files.map(({ name }) => name).filter((name): name is string => name !== undefined);
  }

  /**
   * Which file exports each controller class, and which classes the app defines without exporting them. The router
   * only holds the class objects, so: find the app's files that declare a class of that name (a cheap prefilter),
   * import them (already loaded — the routes imported them) and compare identities. Two modules with a
   * `ShowController` each are told apart. A class no file exports is `unexported` only when V8 says an app file
   * defines it, outside any folder with its own `package.json` and inside the app root after symlinks; a same-named
   * class of a package does not qualify.
   */
  async #locateControllers(
    routes: readonly RouteDefinition[],
  ): Promise<{ located: Map<Function, Located>; unexported: Set<Function> }> {
    const wanted = new Map<string, Function[]>();

    for (const { action } of routes) {
      if (!isControllerClass(action) || !action.name) continue;
      const list = wanted.get(action.name) ?? [];

      if (!list.includes(action)) list.push(action);
      wanted.set(action.name, list);
    }

    const located = new Map<Function, Located>();

    const unexported = new Set<Function>();

    if (wanted.size === 0) return { located, unexported };

    const files = globSync('**/*.ts', { cwd: this.#app.root, exclude: (path: string) => IGNORED.test(path) })
      .filter((file) => !file.endsWith('.d.ts') && !file.endsWith('.test.ts'))
      .map((file) => join(this.#app.root, file));

    const declaredNames = new Set<string>();
    const declarations = [...wanted.keys()].map((name) => ({
      name,
      pattern: new RegExp(`\\bclass\\s+${RegExp.escape(name)}(?![\\w$])`),
    }));

    for (const file of files) {
      const text = readFileSync(file, 'utf8');
      const declared = declarations.filter(({ pattern }) => pattern.test(text)).map(({ name }) => name);

      for (const name of declared) declaredNames.add(name);
      const names = declared.filter(() => /\bexport\b/.test(text));

      if (names.length === 0) continue;
      const exports = (await import(pathToFileURL(file).href)) as Record<string, unknown>;

      for (const [exportName, value] of Object.entries(exports)) {
        if (typeof value === 'function' && wanted.get(value.name)?.includes(value) && !located.has(value))
          located.set(value, { file, exportName });
      }
    }

    const candidates = [...wanted.entries()].flatMap(([name, classes]) =>
      declaredNames.has(name) ? classes.filter((fn) => !located.has(fn)) : [],
    );

    if (candidates.length === 0) return { located, unexported };
    const realRoot = realpathSync.native(this.#app.root);
    const appFiles = new Set<string>();

    for (const file of files) {
      try {
        appFiles.add(realpathSync.native(file));
      } catch {
        // unreadable: not proven to be an app file
      }
    }

    for (const [fn, path] of await definingFiles(candidates)) {
      if (path === undefined) continue;
      try {
        const real = realpathSync.native(path);

        if (appFiles.has(real) && !leavesApp(realRoot, real)) unexported.add(fn);
      } catch {
        // no proof: no warning
      }
    }

    return { located, unexported };
  }
}

/**
 * Whether `file` is no proof of a class of the app: it lies outside `root` (a symlink out of the app), or a folder
 * between it and `root` (the root excluded) has its own `package.json`.
 */
function leavesApp(root: string, file: string): boolean {
  const outside = (path: string) => {
    const below = relative(root, path);

    return below.startsWith('..') || isAbsolute(below);
  };

  if (outside(file)) return true;
  for (let dir = dirname(file); dir !== root && !outside(dir); dir = dirname(dir)) {
    if (existsSync(join(dir, 'package.json'))) return true;
  }

  return false;
}

/** The names `<namespace>::<view>` of a package's views. */
function viewsOf({ namespace, views }: PackageSurface): string[] {
  return Object.keys(views)
    .filter((view) => isNamespace(namespace) && isViewName(view)) // already checked on reading; the names end up in generated code
    .map((view) => `${namespace}::${view}`);
}

const IGNORED = /(^|[/\\])(node_modules|dist|\.marmeon|storage|\.git)$/;

function relativeImport(from: string, file: string): string {
  const path = relative(from, file).split(sep).join('/');

  return path.startsWith('.') ? path : `./${path}`;
}

function quote(text: string): string {
  return `'${text.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
}
