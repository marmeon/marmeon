import { readFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import type { Rolldown } from 'vite';
import {
  isPackageFile,
  mailViewScript,
  realFile,
  serverExports,
  ships,
  type ListedPackage,
  type Resolve,
  type ServerExports,
  type ServerFile,
} from './package-server-code.ts';
import { namedIn, readings, type ServerCode } from './server-code.ts';

/** The real path of the file a module id names; `undefined` for a virtual one. */
function moduleFile(id: string): string | undefined {
  if (id.startsWith('\0')) return undefined;

  // First with the query cut only: a file name may hold a `#`.
  for (const reading of [id.split('?')[0]!, ...readings(id)]) {
    const real = realFile(reading);

    if (real !== undefined) return real;
  }

  return undefined;
}

interface PackageProblem {
  readonly server: ServerFile;
  readonly mail: boolean;
  readonly written: Set<string>;
  /** The first module of the file that is in a chunk. */
  module?: string;
  /** The chunk whose source map carries the file's text, when nothing else of the file is in the output. */
  mapped?: string;
}

interface PackageCheck {
  readonly root: string;
  /** The `dir` the bundle is written to. */
  readonly outDir: string | undefined;
  readonly code: ServerCode;
  readonly resolve: Resolve;
  readonly ids: readonly string[];
  readonly info: (id: string) => Pick<Rolldown.ModuleInfo, 'isEntry' | 'importers' | 'dynamicImporters'> | null;
}

/** One line for each file of a package whose server code the output holds. */
export async function packageProblems(
  bundle: Rolldown.OutputBundle,
  packages: readonly ListedPackage[],
  { root, code, resolve: resolveImport, ids, info, outDir }: PackageCheck,
): Promise<{ problems: string[]; unchecked: ServerExports['unchecked'] }> {
  const { files: exported, unchecked } = await serverExports(packages, resolveImport, join(root, 'index.html'));
  const found = new Map<string, PackageProblem>();
  const problem = (file: string, server: ServerFile, mail: boolean) => {
    const known = found.get(file) ?? { server, mail, written: new Set<string>() };

    found.set(file, known);

    return known;
  };

  for (const output of Object.values(bundle)) {
    if (output.type === 'asset') {
      for (const name of output.originalFileNames) {
        const path = resolve(root, name);
        const real = code.serverFile(path) ? undefined : realFile(path);

        if (real === undefined) continue;
        const mail = mailViewScript(packages, real);
        // The whole text of the file ships.
        const server = mail ?? exported.get(real)?.[0];

        if (server) problem(real, server, mail !== undefined).written.add(output.fileName);
      }

      continue;
    }

    for (const [id, module] of Object.entries(output.modules)) {
      const real = module.renderedLength > 0 ? moduleFile(id) : undefined;

      if (real === undefined) continue;
      const mail = mailViewScript(packages, real);
      const server = mail ?? exported.get(real)?.find((candidate) => ships(candidate, id, module));

      if (server) problem(real, server, mail !== undefined).module ??= id;
    }
  }

  // A source map carries the text of the files it was made from, whatever the chunk keeps of them and whichever option
  // turned it on. A file counts when a source's path leads to it, and when a text is the file's own: the build chooses how a
  // map names its sources, and a transform chooses what the text is.
  for (const output of Object.values(bundle)) {
    if (output.type !== 'chunk' || !output.map) continue;
    const { sources, sourcesContent = [] } = output.map;
    // A worker's build names no folder; its maps are relative to Vite's default output folder.
    const folder = resolve(outDir ?? 'dist', dirname(output.fileName));
    // A source with a query is what a plugin answered for it, not the file: only its text says whether the file is in it.
    const named = sources.flatMap((source, at) =>
      source !== null && !source.includes('?') && typeof sourcesContent[at] === 'string'
        ? (moduleFile(resolve(folder, source)) ?? [])
        : [],
    );
    const texts = new Set(sourcesContent);
    const moduleOf = new Map<string, string>();

    for (const id of Object.keys(output.modules)) {
      const real = moduleFile(id);

      if (real !== undefined && !moduleOf.has(real)) moduleOf.set(real, id);
    }

    for (const real of new Set([...named, ...moduleOf.keys()])) {
      const mail = mailViewScript(packages, real);
      const server = mail ?? exported.get(real)?.[0];

      if (!server || !(named.includes(real) || texts.has(readFileSync(real, 'utf8')))) continue;
      const known = problem(real, server, mail !== undefined);

      if (known.written.size > 0 || known.module !== undefined) continue;
      known.mapped = output.fileName;
      const module = moduleOf.get(real);

      if (module !== undefined) known.module = module;
    }
  }

  const packageOf = (real: string) => packages.find((p) => isPackageFile(p.dir, real));
  /** `<package>/<path in it>` for a file of a listed package. */
  const packageName = (real: string) => {
    const owner = packageOf(real);

    return owner && `${owner.package}/${relative(owner.dir, real).split(sep).join('/')}`;
  };
  const shown = (id: string) => {
    const real = moduleFile(id);

    return (real === undefined ? undefined : packageName(real)) ?? code.shown(id);
  };

  const appName = (real: string) => (packageOf(real) ? undefined : code.own(real, true));
  const appFile = (id: string) => {
    const real = moduleFile(id);

    return real === undefined ? undefined : appName(real);
  };
  const byRealPath = (nameOf: (real: string) => string | undefined) => (path: string) => {
    const real = realFile(path);

    return real === undefined ? undefined : nameOf(real);
  };
  const problems = [...found].map(([file, { server, mail, written, module, mapped }]) => {
    const owner = packages.find((p) => p.package === server.package)!;
    const name = packageName(file) ?? code.shown(file);
    const way = module === undefined ? [] : wayTo(module, info);
    const path = way.map(shown).join(' → ');
    const named =
      way.length > 0
        ? []
        : namedIn(
            ids,
            name,
            byRealPath((real) => packageName(real) ?? appName(real)),
          );
    const what =
      written.size > 0
        ? `writes it to the browser's assets as ${[...written].join(', ')}`
        : mapped === undefined
          ? 'bundles it into the browser'
          : undefined;
    const ships = what === undefined ? `the source map of ${mapped} carries its whole text` : `the build ${what}`;
    const where = path === '' ? `.${named.length > 0 ? ` Named in ${named.join(', ')}.` : ''}` : `: ${path}.`;
    const remedy = fix({
      way,
      file,
      owner,
      mail,
      mapped: what === undefined,
      shown,
      appFile,
      namedByApp: way.length > 0 ? undefined : namedIn(ids, name, byRealPath(appName))[0],
    });

    return `[marmeon] ${name} — ${server.what} is server code of the package ${server.package}, and ${ships}${where} ${remedy}`;
  });

  return { problems, unchecked };
}

/** The modules from an entry down to `module`, the shortest way, virtual ones left out. */
function wayTo(module: string, info: PackageCheck['info']): string[] {
  /** For each module reached: the next one on the way down to `module`. */
  const next = new Map<string, string | undefined>([[module, undefined]]);

  for (const id of next.keys()) {
    const known = info(id);
    const importers = [...(known?.importers ?? []), ...(known?.dynamicImporters ?? [])];

    if (known?.isEntry || importers.length === 0) {
      const way: string[] = [];

      for (let at: string | undefined = id; at !== undefined; at = next.get(at)) way.push(at);

      return way.filter((step) => !step.startsWith('\0')).slice(-12);
    }

    // A map takes what is added while its keys are read.
    for (const importer of importers) if (!next.has(importer)) next.set(importer, id);
  }

  return [module];
}

interface Remedy {
  readonly way: readonly string[];
  /** The real path of the server file. */
  readonly file: string;
  readonly owner: ListedPackage;
  readonly mail: boolean;
  /** Only a source map carries the file. */
  readonly mapped: boolean;
  readonly shown: (id: string) => string;
  /** The name of a module that is the app's. */
  readonly appFile: (id: string) => string | undefined;
  /** A module of the app whose text names a file that no module of the output leads to. */
  readonly namedByApp: string | undefined;
}

/** Who has to change what: the importer that reaches into the package, the app's file on the way, or the package itself. */
function fix({ way, file, owner, mail, mapped, shown, appFile, namedByApp }: Remedy): string {
  const own = (id: string) => {
    const real = moduleFile(id);

    return real !== undefined && (real === file || isPackageFile(owner.dir, real));
  };
  const installed = owner.dir.split(sep).includes('node_modules');
  const repair = mail
    ? `move what its browser code needs into a module outside "mailViews", or name the file in the package's "browser" globs if the browser may have it`
    : 'move what its browser code needs into a module of its own';
  const inPackage = installed ? `report it to the authors of ${owner.package}` : `fix it in the package: ${repair}`;

  if (mapped) return `Turn the source maps off (\`build.sourcemap\`, \`output.sourcemap\`), or ${inPackage}.`;
  const into = way.findLastIndex((id, at) => at > 0 && own(id) && !own(way[at - 1]!));
  const first = into > 0 ? moduleFile(way[into]!)! : undefined;

  if (first !== undefined && (first === file || owner.entries.includes(first)))
    return `${shown(way[into - 1]!)} must not use it: import its types only (import type), or import what the browser needs from a module of ${owner.package} without server code.`;
  // A view or the client entry is browser code of the package by its declaration: what it pulls in is the package's own doing.
  const declared = first !== undefined && owner.browserFiles.includes(first);
  const onWay = declared ? undefined : way.map(appFile).findLast((name) => name !== undefined);
  const app = onWay ?? namedByApp;

  if (app !== undefined) {
    const how = onWay === undefined ? 'names it' : 'leads to it';

    return `${app} ${how}: import what it needs from a module of ${owner.package} without server code, or ${inPackage}.`;
  }

  return installed
    ? `Your app cannot fix it: report it to the authors of ${owner.package}, whose browser code loads it.`
    : `Fix it in the package: ${repair}.`;
}
