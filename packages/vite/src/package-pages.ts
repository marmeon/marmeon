import { readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';
import {
  belongsTo,
  isInside,
  isNamespace,
  isViewName,
  missingEntryError,
  PACKAGE_ENTRIES_FILE,
  packageEntriesText,
  packageJsonText,
  packageServerCode,
  type PackageSurface,
  packageSurfaces,
  ssrEntryName,
  workspaceRoot,
} from '@marmeon/core/internal';
import { parseSync } from 'oxc-parser';
import { normalizePath, type DevEnvironment, type Plugin, type ResolvedConfig, type Rolldown } from 'vite';
import { realFile, type ListedPackage } from './package-server-code.ts';

/** Vite's resolver of the client environment, which leaves the dependency scan's state alone. */
type ResolveFn = ReturnType<ResolvedConfig['createResolver']>;

/** A template carrying this comment is a package's own document: the plugin injects no app client into it. */
export const PACKAGE_ENTRY_MARK = '<!--marmeon:package-entry-->';

const PAGES_PREFIX = 'virtual:marmeon/pages/';

/**
 * A string literal for generated module code. `JSON.stringify` alone leaves `<`, `>` and the line separators U+2028/U+2029 raw;
 * a path holding them must not be able to end the literal or the module's context.
 */
export function codeString(value: string): string {
  return JSON.stringify(value).replace(/[<>\u2028\u2029]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

/** Every package the app lists that declares a namespace, with the real directory discovery found it in (`dir`). */
export function uiPackages(root: string, conditions: readonly string[]): readonly PackageSurface[] {
  return hasPackageJson(root) ? packageSurfaces({ root, conditions }) : [];
}

// An app without a readable package.json has no packages to read; the check that names that file's problem runs elsewhere (H14).
function hasPackageJson(root: string): boolean {
  try {
    JSON.parse(packageJsonText(readFileSync(join(root, 'package.json'))));

    return true;
  } catch {
    return false;
  }
}

/**
 * The server code of every listed package, for the check of the client build. A server entry that is also the client entry or a
 * view of its package is browser code and is not judged.
 */
export function serverCodeOfPackages(
  root: string,
  conditions: readonly (readonly string[])[],
  surfaces: readonly PackageSurface[],
  serverEntries: ReadonlyMap<string, string>,
): readonly ListedPackage[] {
  if (!hasPackageJson(root)) return [];

  return packageServerCode({ root, conditions }).map((code) => {
    const surface = surfaces.find((found) => found.package === code.package);
    const entry = surface && serverEntries.get(surface.namespace);
    const pages = surface?.entry === undefined ? [] : [surface.entry.client, ...Object.values(surface.views)];
    const browserFiles = pages.flatMap((file) => realFile(file) ?? []);
    const ssr = entry === undefined ? undefined : realFile(entry);

    return { ...code, browserFiles, ...(ssr === undefined || browserFiles.includes(ssr) ? {} : { ssr }) };
  });
}

/** The names and real directories of the packages that get the app's plugin chain. */
export function uiPackageSettings(packages: readonly PackageSurface[]): {
  names: string[];
  directories: string[];
} {
  return {
    names: packages.map((surface) => surface.package),
    directories: packages.map((surface) => surface.dir),
  };
}

/**
 * `virtual:marmeon/pages/<namespace>` — the pages of a package with an entry, keyed `<namespace>::<view>` and loaded lazily. Paths are
 * real paths, checked again at load, so a link swapped in since the discovery cannot lead a page out of the package. A namespace no package declares, or one whose
 * package has no pages, is an error: an empty module would hide a typo.
 */
export function packagePages(packages: () => readonly PackageSurface[]): Plugin {
  const find = (namespace: string): PackageSurface | undefined => {
    if (!isNamespace(namespace)) return undefined;
    const found = packages().find((surface) => surface.namespace === namespace);

    return found?.entry === undefined ? undefined : found;
  };

  return {
    name: 'marmeon:package-pages',
    resolveId(source) {
      if (!source.startsWith(PAGES_PREFIX)) return undefined;
      if (find(source.slice(PAGES_PREFIX.length)) === undefined) {
        this.error(
          `${JSON.stringify(source)}: no package the app lists declares that namespace together with an entry and views in its "marmeon" field.`,
        );
      }

      return `\0${source}`;
    },
    load(id) {
      if (!id.startsWith(`\0${PAGES_PREFIX}`)) return undefined;
      const found = find(id.slice(PAGES_PREFIX.length + 1));

      if (found === undefined)
        this.error(
          `${JSON.stringify(id.slice(1))}: no package the app lists declares that namespace together with an entry and views in its "marmeon" field.`,
        );
      const surface = found;
      const directory = surface.dir;
      const entries: string[] = [];

      for (const [view, file] of Object.entries(surface.views)) {
        if (!isViewName(view)) this.error(`${surface.package} lists a view whose name is no view name.`);
        // Checked again here: a link swapped in since the discovery must not lead a page out of the package.
        let real: string;

        try {
          real = realpathSync.native(file);
        } catch {
          this.error(`${surface.package} lists a view that cannot be read.`);
        }

        if (!isInside(directory, real) || !belongsTo(directory, real))
          this.error(`${surface.package} lists a view that lies outside the package.`);
        entries.push(`  ${codeString(`${surface.namespace}::${view}`)}: () => import(${codeString(normalizePath(real))}),`);
      }

      return `export default {\n${entries.join('\n')}\n};\n`;
    },
  };
}

/** A bare specifier has the form of a package name or subpath. A plugin can resolve it to a virtual module. */
function isBare(source: string): boolean {
  return /^[a-z0-9@_$-]/i.test(source) && !source.includes(':') && !isAbsolute(source);
}

/** Whether a file lies in one of the packages' directories, by the notion `virtual:marmeon/pages/<namespace>` applies. */
function inPackage(file: string, packages: readonly PackageSurface[]): boolean {
  return packages.some((surface) => isInside(surface.dir, file) && belongsTo(surface.dir, file));
}

/**
 * Vite runs configured plugins before its scanner. Add fresh hooks beside this plugin for array inputs
 * so concurrent pre-bundles with a dependency map keep excluded imports external.
 */
export function scanOnly(create: () => Rolldown.Plugin): Rolldown.Plugin {
  const plugin: Rolldown.Plugin = {
    name: 'marmeon:package-scan',
    options(options) {
      const plugins = options.plugins;

      // Vite scans an array of entries and pre-bundles a map of dependency ids to files.
      if (!Array.isArray(options.input) || !Array.isArray(plugins)) return;
      // An earlier options hook can copy the plugin object while retaining the hook itself.
      const index = plugins.findIndex(
        (candidate) =>
          candidate && typeof candidate === 'object' && 'options' in candidate && candidate.options === plugin.options,
      );

      if (index < 0) return;

      return { ...options, plugins: plugins.toSpliced(index + 1, 0, create()) };
    },
  };

  return plugin;
}

/** Follow package entries, views, imported components and app plugin modules (docs/vite.md#packages-with-pages-or-components). */
export function packageScan(
  clientEntry: string,
  packages: () => readonly PackageSurface[],
  resolver: () => ResolveFn | undefined = () => undefined,
  client?: DevEnvironment,
): Rolldown.Plugin {
  const virtual = new Set<string>();
  const entry = normalizePath(clientEntry);
  let entryReal: string | undefined;
  let targets: Set<string> | undefined;
  const isEntry = (id: string): boolean => {
    if (normalizePath(id) === entry) return true;

    try {
      entryReal ??= normalizePath(realpathSync.native(clientEntry));

      return normalizePath(realpathSync.native(id)) === entryReal;
    } catch {
      return false;
    }
  };

  return {
    name: 'marmeon:package-imports',
    async load(id) {
      if (!client || (!virtual.has(id) && !inPackage(id, packages()))) return;
      // Vite also passes a one-file array when reading a dependency's exports. Package files in the scan are imports.
      if (this.getModuleInfo(id)?.isEntry) return;

      try {
        const loaded = await client.pluginContainer.load(id);

        if (loaded && typeof loaded !== 'string' && loaded.moduleType)
          return { code: loaded.code, moduleType: loaded.moduleType };

        if (!virtual.has(id)) return typeof loaded === 'string' ? loaded : loaded?.code;

        // A virtual id need not have an extension. A parse error in Rolldown discards the entire scan.
        const code = typeof loaded === 'string' ? loaded : (loaded?.code ?? '');

        for (const lang of ['js', 'jsx', 'ts', 'tsx'] as const) {
          if (parseSync(id, code, { lang }).errors.length === 0) return { code, moduleType: lang };
        }

        return '';
      } catch {
        // Leave the plugin's diagnostic to the request. A failed load would discard the entire scan.
        return '';
      }
    },
    transform(code, id) {
      if (!isEntry(id)) return undefined;
      const found = new Set<string>();

      for (const surface of packages()) {
        if (surface.entry === undefined) continue;

        for (const file of [surface.entry.client, ...Object.values(surface.views)]) {
          try {
            const real = realpathSync.native(file);

            // A file that has turned into a link out of the package must not have the scan read app code; `virtual:marmeon/pages/<namespace>` reports it.
            if (isInside(surface.dir, real) && belongsTo(surface.dir, real)) found.add(normalizePath(real));
          } catch {
            // Unreadable: left out, the page module reports it.
          }
        }
      }

      targets = found;
      if (found.size === 0) return undefined;

      return { code: `${code}\n${[...found].map((file) => `import ${codeString(file)};`).join('\n')}\n` };
    },
    async resolveId(source, importer) {
      if (importer === undefined) return undefined;

      // Vite's scan externalizes an absolute path that resolves to itself, so it would not follow these imports.
      if (targets?.has(source) && isEntry(importer)) return { id: source };

      // A bare id can name a plugin's virtual module even when no package declares it. Vite externalizes that id.
      if (
        client &&
        !source.startsWith('virtual:marmeon/') &&
        (isBare(source) || source.startsWith('virtual:') || virtual.has(importer))
      ) {
        const surface = packages().find(({ package: name }) => source === name || source.startsWith(`${name}/`));
        // Resolve as Vite's scanner does. A normal dev resolution can start optimization while the scan is still running.
        const options = { scan: true, isEntry: false };

        try {
          const resolved = await client.pluginContainer.resolveId(source, importer, options);

          if (resolved?.external) return { id: source, external: true };

          if (resolved) {
            if (resolved.id.startsWith('\0')) {
              virtual.add(resolved.id);

              return { id: resolved.id };
            }

            if ((surface || virtual.has(importer)) && isAbsolute(resolved.id)) {
              const real = realpathSync.native(resolved.id);

              if (surface ? inPackage(real, [surface]) : belongsTo(realpathSync.native(client.config.root), real)) {
                if (/\.[cm]?[jt]sx?$/.test(real)) return { id: normalizePath(real) };

                return virtual.has(importer) && isAbsolute(source) ? { id: source, external: true } : undefined;
              }

              // Falling through lets Vite resolve the rejected path again. Only ordinary dependencies
              // in node_modules still need its scanner to record the bare import.
              if (surface || !isBare(source) || !normalizePath(real).includes('/node_modules/'))
                return { id: source, external: true };
            }
          }
        } catch {
          // A missing export or unreadable target must not stop discovery for the rest of the app.
          if (surface || virtual.has(importer)) return { id: source, external: true };
        }
      }

      // The scan keeps the first copy of a bare id it resolves, and the dev server then serves that copy to every module. A copy
      // that only a package's own `node_modules` holds must not take the id away from the app's: where the app resolves the id to
      // another file, the package's import stays out of the scan. Where the app cannot resolve it, or finds the same file, the
      // scan goes on as usual (a dependency only the package has is pre-bundled).
      if (!isBare(source) || !inPackage(importer, packages())) return undefined;
      const resolve = resolver();

      if (resolve === undefined) return undefined;
      // A throw (an `exports` map that lacks the subpath) must not abort the scan, which would pre-bundle nothing: an id that one of
      // the two copies cannot serve stays out of the scan, whichever copy it is.
      const attempt = async (from: string): Promise<{ file: string | undefined } | undefined> => {
        try {
          return { file: await resolve(source, from) };
        } catch {
          return undefined;
        }
      };
      const [app, own] = await Promise.all([attempt(clientEntry), attempt(importer)]);

      if (app === undefined || own === undefined) return { id: source, external: true };

      return app.file !== undefined && app.file !== own.file ? { id: source, external: true } : undefined;
    },
  };
}

/** The packages whose entry the client build takes as an input of its own. */
export function entryPackages(packages: readonly PackageSurface[]): PackageSurface[] {
  return packages.filter((surface) => surface.entry !== undefined);
}

/** Module id of a file as Vite's bundler names it. */
function moduleId(file: string): string {
  return normalizePath(realpathSync.native(file));
}

/** The module id of an entry file of a package: a file that does not exist is named with its package and the command that builds it. */
function entryModuleId(surface: PackageSurface, file: string, which: 'client' | 'server', root: string): string {
  try {
    return normalizePath(realpathSync.native(file));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;

    throw missingEntryError({ name: surface.package, dir: surface.dir }, file, `its ${which} entry`, root, workspaceRoot(root));
  }
}

/** The client build's inputs and the name each entry's chunks take: `index` for the app's `index.html`, `pkg-<namespace>` for a package. */
export function clientInputs(
  root: string,
  packages: readonly PackageSurface[],
): { input: Record<string, string>; names: Map<string, string> } {
  const html = normalizePath(join(root, 'index.html'));
  const input: Record<string, string> = { index: html };
  // The bundler records a module under its real path, which differs from `html` when the app's root is reached through a link.
  let recorded = html;

  try {
    recorded = moduleId(html);
  } catch {
    // No index.html yet: the build fails on it with its own message.
  }

  const names = new Map<string, string>([[recorded, 'index']]);

  for (const surface of entryPackages(packages)) {
    const file = entryModuleId(surface, surface.entry!.client, 'client', root);

    input[`pkg-${surface.namespace}`] = file;
    names.set(file, `pkg-${surface.namespace}`);
  }

  return { input, names };
}

/** The server build's inputs: the app's `ssr` and `ssr-<namespace>` for each package with an entry (`serverEntries`: its file under the server's conditions), written as `dist/server/ssr-<namespace>.js`. */
export function serverInputs(
  root: string,
  appEntry: string,
  packages: readonly PackageSurface[],
  serverEntries: ReadonlyMap<string, string>,
): Record<string, string> {
  const input: Record<string, string> = { ssr: appEntry };

  for (const surface of entryPackages(packages)) {
    const file = serverEntries.get(surface.namespace);

    if (file === undefined) throw new Error(`${surface.package} has no server entry for the build.`);
    input[ssrEntryName(surface.namespace)] = entryModuleId(surface, file, 'server', root);
  }

  return input;
}

/**
 * Writes `.vite/marmeon-entries.json` into the client build when a package has an entry: `entries` maps each namespace to the manifest key of
 * its client entry, `pages` each `<namespace>::<view>` the build made a chunk of to its manifest key. A view no chunk starts at is left out,
 * so every key listed is in `.vite/manifest.json`.
 */
export function entriesFile(root: () => string, packages: () => readonly PackageSurface[]): Plugin {
  return {
    name: 'marmeon:entries-file',
    apply: 'build',
    generateBundle(_options, bundle) {
      if (this.environment.name !== 'client') return;
      const withEntry = entryPackages(packages());

      if (withEntry.length === 0) return;
      // Vite's manifest names a chunk by its starting module, relative to the root.
      const keys = new Map<string, string>();

      for (const chunk of Object.values(bundle)) {
        if (chunk.type === 'chunk' && chunk.facadeModuleId !== null && (chunk.isEntry || chunk.isDynamicEntry)) {
          keys.set(normalizePath(chunk.facadeModuleId), normalizePath(relative(root(), chunk.facadeModuleId)));
        }
      }

      const entries: Record<string, string> = {};
      const pages: Record<string, string> = {};

      for (const surface of [...withEntry].sort((a, b) => (a.namespace < b.namespace ? -1 : 1))) {
        const client = keys.get(moduleId(surface.entry!.client));

        if (client === undefined) this.error(`${surface.package} has a client entry that the build left out.`);
        entries[surface.namespace] = client;
        for (const [view, file] of Object.entries(surface.views)) {
          const key = keys.get(moduleId(file));

          if (key !== undefined) pages[`${surface.namespace}::${view}`] = key;
        }
      }

      this.emitFile({
        type: 'asset',
        fileName: PACKAGE_ENTRIES_FILE,
        source: packageEntriesText({ entries, pages }),
      });
    },
  };
}
