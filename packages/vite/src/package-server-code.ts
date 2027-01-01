import { readFileSync, realpathSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import { matchesGlob, relative, sep } from 'node:path';
import { belongsTo, isInside, type PackageServerCode } from '@marmeon/core/internal';
import { parseSync } from 'oxc-parser';
import type { Rolldown } from 'vite';

/** A listed package's server code, with what its pages add to it. */
export interface ListedPackage extends PackageServerCode {
  /** The real file of its server entry, unless that file is also in `browserFiles`. */
  readonly ssr?: string;
  /** The real files of its client entry and its views: what they pull in, the package itself loads. */
  readonly browserFiles: readonly string[];
}

/** What makes a file or one of its exports server code of a package, as a message names it. */
export interface ServerFile {
  readonly package: string;
  readonly what: string;
}

/** An export of a file that is server code: a provider class or the renderer of the server entry. */
export interface ServerExport extends ServerFile {
  /** The name the file exports it under. */
  readonly name: string;
  /** The names the file declares it under, its own and those it is a second name of; none for an anonymous default export. */
  readonly locals: readonly string[];
  /** The top-level names of the file's source: the bundler gives none of them to another declaration of the file. */
  readonly bindings: ReadonlySet<string>;
}

/** Resolves an import as the client build does. */
export type Resolve = (id: string, importer: string) => Promise<string | undefined>;

export const realFile = (path: string): string | undefined => {
  try {
    return realpathSync.native(path);
  } catch {
    return undefined;
  }
};

/** Whether the real path `real` is a file of the package: in its folder, and below no `node_modules` of it. */
export const isPackageFile = (dir: string, real: string): boolean => isInside(dir, real) && belongsTo(dir, real);

/** The script of a `mailViews` folder that `real` is, unless a `browser` glob of the package names it. */
export function mailViewScript(
  packages: readonly ListedPackage[],
  real: string,
): (ServerFile & { readonly rel: string }) | undefined {
  if (!/\.[cm]?[jt]sx?$/.test(real)) return undefined;

  for (const p of packages) {
    for (const folder of p.mailViews) {
      if (!isInside(folder, real) || !belongsTo(folder, real)) continue;
      const rel = relative(p.dir, real).split(sep).join('/');

      if (p.browser.some((glob) => matchesGlob(rel, glob))) continue;

      return { package: p.package, rel, what: 'a file of its "mailViews"' };
    }
  }

  return undefined;
}

interface Declaration {
  readonly file: string;
  readonly name: string;
  readonly locals: readonly string[];
  /** Taken out of an object or an array: what is behind the name cannot be told. */
  readonly destructured?: true;
}

/** Where `file` declares what it exports as `name`, followed through re-exports, into other packages too. */
async function declaration(
  file: string,
  name: string,
  resolve: Resolve,
  visited = new Set<string>(),
): Promise<Declaration | undefined> {
  const key = `${file}\0${name}`;

  // Ends cycles of re-exports.
  if (visited.has(key)) return undefined;
  visited.add(key);
  let parsed: ReturnType<typeof parseSync>;

  try {
    parsed = parseSync(file, readFileSync(file, 'utf8'));
  } catch {
    return undefined;
  }

  const { module, program } = parsed;

  const follow = async (specifier: string, wanted: string): Promise<Declaration | undefined> => {
    // Vite's resolver warns about a Node module in browser code, and nothing here imports one.
    if (isBuiltin(specifier)) return undefined;
    let target: string | undefined;

    try {
      target = (await resolve(specifier, file))?.split('?')[0];
    } catch {
      return undefined;
    }

    const opened = target === undefined ? undefined : realFile(target);

    return opened === undefined ? undefined : declaration(opened, wanted, resolve, visited);
  };
  const imported = (local: string) => {
    for (const statement of module.staticImports) {
      const binding = statement.entries.find((candidate) => candidate.localName.value === local);

      if (binding) return { from: statement.moduleRequest.value, ...binding.importName };
    }

    return undefined;
  };
  /** The declaration behind a top-level name of the file: an import, or a variable that is a second name for another. */
  const behind = async (local: string | undefined): Promise<Declaration | undefined> => {
    const locals: string[] = [];

    for (let at = local; at !== undefined && !locals.includes(at);) {
      // `import x from …; export default x`: the declaration is in the imported file.
      const source = imported(at);

      if (source) {
        if (source.kind === 'NamespaceObject') return undefined;

        return follow(source.from, source.kind === 'Default' ? 'default' : source.name!);
      }

      locals.push(at);
      let value = initialiser(program, at);

      if (value === 'pattern') return { file, name, locals, destructured: true };

      // What only tells the compiler something, and parentheses, leave the value what it is.
      while (
        value?.type === 'TSAsExpression' ||
        value?.type === 'TSSatisfiesExpression' ||
        value?.type === 'TSNonNullExpression' ||
        value?.type === 'ParenthesizedExpression'
      )
        value = value.expression;

      if (value?.type === 'MemberExpression' && value.object.type === 'Identifier' && value.property.type === 'Identifier') {
        const namespace = imported(value.object.name);

        if (namespace?.kind === 'NamespaceObject' && !value.computed) return follow(namespace.from, value.property.name);
      }

      at = value?.type === 'Identifier' ? value.name : undefined;
    }

    return { file, name, locals };
  };
  const entries = module.staticExports.flatMap((statement) => statement.entries);

  for (const entry of entries) {
    const exported = entry.exportName.kind === 'Default' ? 'default' : entry.exportName.name;

    if (entry.isType || exported !== name) continue;

    if (entry.moduleRequest) {
      // `export * as ns from` exports a namespace object: no declaration to follow.
      if (entry.importName.kind !== 'Name') return undefined;

      return follow(entry.moduleRequest.value, entry.importName.name!);
    }

    return behind(entry.localName.name ?? undefined);
  }

  // `export *` never carries the default export.
  if (name === 'default') return undefined;

  for (const entry of entries) {
    if (!entry.moduleRequest || entry.importName.kind !== 'AllButDefault') continue;
    const found = await follow(entry.moduleRequest.value, name);

    if (found) return found;
  }

  return undefined;
}

type Program = ReturnType<typeof parseSync>['program'];

/** Whether a destructuring pattern binds `name`. */
function binds(pattern: unknown, name: string): boolean {
  if (typeof pattern !== 'object' || pattern === null) return false;
  const node = pattern as { type?: string; name?: unknown; value?: unknown; left?: unknown };

  if (node.type === 'Identifier') return node.name === name;
  // The key of a property names what is taken, and a default what is used instead: neither is bound.
  if (node.type === 'Property') return binds(node.value, name);
  if (node.type === 'AssignmentPattern') return binds(node.left, name);

  return Object.entries(node).some(([key, child]) => key !== 'typeAnnotation' && binds(child, name));
}

/** What the top-level variable `name` is set to, or `'pattern'` when it is one of a destructuring. */
function initialiser(program: Program, name: string) {
  for (const statement of program.body) {
    const node = statement.type === 'ExportNamedDeclaration' ? statement.declaration : statement;

    if (node?.type !== 'VariableDeclaration') continue;

    for (const { id, init } of node.declarations) {
      if (id.type !== 'Identifier') {
        if (binds(id, name)) return 'pattern' as const;
      } else if (id.name === name) return init;
    }
  }

  return undefined;
}

/** The names that a module declares or imports at its top level. */
function topLevelNames(file: string, code: string): ReadonlySet<string> {
  const names = new Set<string>();

  try {
    for (const statement of parseSync(file, code).program.body) {
      if (statement.type === 'ImportDeclaration') for (const { local } of statement.specifiers) names.add(local.name);
      const node =
        statement.type === 'ExportNamedDeclaration' || statement.type === 'ExportDefaultDeclaration'
          ? statement.declaration
          : statement;

      if (node?.type === 'ClassDeclaration' || node?.type === 'FunctionDeclaration') {
        if (node.id) names.add(node.id.name);
      } else if (node?.type === 'VariableDeclaration') {
        for (const { id } of node.declarations) if (id.type === 'Identifier') names.add(id.name);
      }
    }
  } catch {
    // What cannot be parsed declares nothing here.
  }

  return names;
}

export interface ServerExports {
  /** By the real file that declares them. */
  readonly files: ReadonlyMap<string, readonly ServerExport[]>;
  /** The listed providers the build cannot check in full: no entry leads to one, or it is taken out of an object. */
  readonly unchecked: readonly { readonly package: string; readonly provider: string; readonly destructured: boolean }[];
}

/** The exports of the packages that are server code. `importer` is a file of the app, whose resolution of a package counts too. */
export async function serverExports(
  packages: readonly ListedPackage[],
  resolve: Resolve,
  importer: string,
): Promise<ServerExports> {
  const files = new Map<string, ServerExport[]>();
  const unchecked: { package: string; provider: string; destructured: boolean }[] = [];
  const add = ({ file, name, locals }: Declaration, server: ServerFile) => {
    const known = files.get(file) ?? [];

    if (known.some((other) => other.name === name)) return;
    let source = '';

    try {
      source = readFileSync(file, 'utf8');
    } catch {
      // Gone since it was parsed: no name of it can be excluded.
    }

    files.set(file, [...known, { ...server, name, locals, bindings: topLevelNames(file, source) }]);
  };

  for (const p of packages) {
    const entries = new Set(p.providers.length === 0 ? [] : p.entries);

    if (p.providers.length > 0) {
      // The app's own conditions and aliases may lead elsewhere than the plugin's conditions.
      try {
        const own = (await resolve(p.package, importer))?.split('?')[0];
        const opened = own === undefined ? undefined : realFile(own);

        if (opened !== undefined && isPackageFile(p.dir, opened)) entries.add(opened);
      } catch {
        // A package without an entry for the client.
      }
    }

    for (const provider of p.providers) {
      let found = false;
      let destructured = false;

      for (const entry of entries) {
        const at = await declaration(entry, provider, resolve);

        if (!at) continue;
        found = true;
        destructured ||= at.destructured === true;
        add(at, { package: p.package, what: `the service provider ${provider}` });
      }

      if (!found || destructured) unchecked.push({ package: p.package, provider, destructured });
    }

    if (p.ssr === undefined) continue;
    const render = await declaration(p.ssr, 'render', resolve);

    // Only what that file declares itself: a `render` it passes on may be one the browser uses.
    if (render?.file === p.ssr) add(render, { package: p.package, what: 'its server entry' });
  }

  return { files, unchecked };
}

/** Whether what the bundler rendered of a module holds the export: as used, as a declaration it kept, or as the file's text. */
export function ships(server: ServerExport, id: string, module: Rolldown.RenderedModule): boolean {
  return /[?&](?:raw|url|inline)\b/.test(id) || module.renderedExports.includes(server.name) || declares(module.code, server);
}

/**
 * Whether the rendered code declares the export at its top level, also as the bundler renames it (`local$1`). A class that only
 * a side effect of it keeps is in no export list. An anonymous default export gets a name ending in `_default`.
 */
function declares(code: string | null, { name, locals, bindings }: ServerExport): boolean {
  if (code === null || (locals.length === 0 && name !== 'default')) return false;
  const renamed = (found: string) => {
    if (locals.length === 0) {
      // `import_…` and `require_…` are the bundler's names for a CommonJS module.
      const base = found.replace(/\$\d+$/, '');

      return base.endsWith('_default') && !bindings.has(base) && !/^(?:import|require)_/.test(base);
    }

    return !bindings.has(found) && locals.some((local) => found.replace(/\$\d+$/, '') === local);
  };

  return [...topLevelNames('rendered.js', code)].some((found) => locals.includes(found) || renamed(found));
}
