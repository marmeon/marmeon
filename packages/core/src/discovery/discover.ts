/**
 * `marmeon discover`: reads the `.d.ts` files of the packages the app lists (under any of the four dependency keys of its package.json)
 * that have a `"marmeon"` field, and the declarations their constructors point to, and writes `.marmeon/manifest*.json` — the injection lists of their classes and their providers,
 * dependencies first (docs/modules.md#discovery). One file per set of resolution conditions; module paths are relative to the app, so
 * packages installed below other packages resolve. The manifest is read, not
 * imported: `node --watch` never sees it, so regenerating it never restarts a dev server.
 */
import { codeOfMessage, withoutCode } from '../error-codes.ts';
import { answerMark, askNode, nodeQuestions, type NodeQuestions, type TakenEntry } from './ask-node.ts';
import { belongsTo, entryInside, isInside } from './contain.ts';
import { ConfigError } from '../environment.ts';
import { unreadableGeneratedPath, unsafeGeneratedPath } from '../paths.ts';
import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  opendirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { isBuiltin } from 'node:module';
import { basename, dirname, isAbsolute, join, parse as parsePath, relative, resolve as resolvePath, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DeclarationReader, type Location, type ParamInfo } from './declarations.ts';
import { DiscoveryError } from './error.ts';
import { importModule } from './import-package.ts';
import { ParserUnavailableError } from '../oxc.ts';
import { isMissingFile, missingEntryError } from './unbuilt.ts';
import { appOwner, distrust, type Distrust, findLockfile, trustedWay } from './trusted-folders.ts';
import {
  checkExportKeys,
  isNamespace,
  resolveSurface,
  resolveSurfaceEntry,
  resolveSurfaceTexts,
  type PackageSurface,
  type PackageUiField,
} from './surface.ts';

export { DiscoveryError };
export type { PackageSurface };
import {
  ExportsRefusal,
  exportedSubpaths,
  hasExports,
  lookupPackage,
  isFile,
  lenientPackageJsonText,
  nodeModulesSlot,
  nodeModulesWithin,
  NOT_SHOWN,
  packageJsonText,
  packageScope,
  printable,
  readPackageAt,
  readScopePackageJson,
  PackageRefusal,
  refusalMessage,
  installedPackage,
  resolveNodeEntry,
  readsConfigFile,
  sameConditions,
  FLAG_CONDITIONS,
  namesFlagCondition,
  nodeReading,
  slotHolder,
  slotState,
  resolveTypes,
  SubpathRefusal,
  shownForeignPath,
  shownName,
  shownPath,
  runtimeConditions,
  splitSpecifier,
  type FoundPackage,
  type LookupBound,
  type PackageInfo,
  untrustedPackageFolder,
} from './resolve.ts';

/**
 * Bump when the manifest format changes, so old manifests are regenerated — also when what a manifest may list narrows: an older one
 * may name modules this core would not import.
 */
const MANIFEST_VERSION = '12';
const UNRESOLVABLE = Symbol.for('marmeon.injection.unresolvable');
const LOCKFILES = ['pnpm-lock.yaml', 'package-lock.json', 'yarn.lock', 'bun.lock'] as const;

/** The entry a package names, which must lie in the package (also by its real path): discovery imports it and reads its types. */
function contained(pkg: PackageInfo, entry: string | undefined): string | undefined {
  if (entry !== undefined && !entryInside(pkg.dir, entry)) {
    throw new DiscoveryError(
      `${pkg.name} names an entry in its package.json ("main", "types" or "exports") that lies outside the package.`,
    );
  }

  return entry;
}

/** Throws K7 for a package whose package.json Node refuses to load: nothing discovery loads may come from one. */
function loadable(pkg: PackageInfo & { readonly refused?: string }): void {
  if (pkg.refused !== undefined) throw new Error(refusalMessage(pkg.name, join(pkg.dir, 'package.json'), pkg.refused));
}

export function jsEntryOf(
  pkg: PackageInfo,
  subpath: string,
  conditions: readonly string[],
  questions?: NodeQuestions,
): string | undefined {
  loadable(pkg);

  try {
    return contained(pkg, resolveNodeEntry(pkg, subpath, conditions, questions));
  } catch (cause) {
    if (cause instanceof ExportsRefusal) throw new DiscoveryError(withoutCode(cause.message), { cause });
    throw cause;
  }
}

/** The JS and types entry a class was found through. */
interface EntryPair {
  readonly js: string;
  readonly types: string;
}

/**
 * The JS and types entry of a subpath that a search for a class walks over: `undefined` for a subpath that has no JS entry or no
 * declaration file, or whose target discovery does not take (see {@link SubpathRefusal}), or whose `exports` Node refuses. Discovery loads nothing from it then, and a class that only it exports is not found.
 */
function searchedEntries(
  pkg: PackageInfo,
  subpath: string,
  conditions: readonly string[],
  questions?: NodeQuestions,
): EntryPair | undefined {
  try {
    const js = jsEntryOf(pkg, subpath, conditions, questions);
    const types = js && typesEntryOf(pkg, subpath, js);

    return js && types ? { js, types } : undefined;
  } catch (cause) {
    if (cause instanceof SubpathRefusal || isExportsRefusal(cause)) return undefined;
    throw cause;
  }
}

/** Whether `cause` is the `DiscoveryError` that {@link jsEntryOf} makes of an `exports` Node refuses. */
function isExportsRefusal(cause: unknown): cause is DiscoveryError {
  return cause instanceof DiscoveryError && cause.cause instanceof ExportsRefusal;
}

/** What Node appends to a `main` that names no file, in its order. */
const MAIN_COMPLETIONS = ['.js', '.json', '.node', '/index.js', '/index.json', '/index.node'] as const;

/**
 * Why a package without `exports` Node uses cannot be loaded from the file discovery takes, or `undefined`: Node completes a `main`
 * (`a` to `a.js`, a folder to its `index.js`) and falls back to `index.js`, where discovery takes only the file the package.json names.
 */
function mainRefusal(pkg: PackageInfo, entry: string | undefined): string | undefined {
  if (hasExports(pkg.json)) return undefined;
  if (entry === undefined) {
    return `${pkg.name} has neither "exports" that Node uses nor a "main" that names its entry, so Node would load its index.js; discovery takes only the entry the package.json names. Add "main" with the file and its extension, or "exports".`;
  }

  if (isFileAfterLinks(entry)) return undefined;
  const main = shownPath(String(pkg.json.main));
  const missing = `${pkg.name} has no "exports" that Node uses, and its "main" ${main === NOT_SHOWN ? main : `(${main})`} names no file in the package`;
  const completion = MAIN_COMPLETIONS.find((suffix) => isFileAfterLinks(entry + suffix));

  if (completion === undefined) return `${missing}. Build the package, or point "main" at a file that exists.`;
  // A folder written with its slash ("lib/") is completed to "lib/index.js", not "lib//index.js".
  const found = String(pkg.json.main).endsWith('/') ? completion.replace(/^\//, '') : completion;
  const completed = main === NOT_SHOWN ? `it with "${found}"` : `${main} to "${String(pkg.json.main)}${found}"`;

  return `${missing}, but Node would complete ${completed}; discovery loads only the file "main" names. Name the file with its extension in "main", or add "exports".`;
}

function typesEntryOf(pkg: PackageInfo, subpath: string, jsEntry: string): string | undefined {
  return contained(pkg, resolveTypes(pkg, subpath, jsEntry));
}

export interface DiscoverOptions {
  /** App root: where package.json and `.marmeon/` live. */
  root: string;
  /** Resolution conditions — must match the runtime. Defaults to this process's conditions. */
  conditions?: readonly string[];
}

export interface DiscoverySummary {
  readonly packages: readonly string[];
  readonly injectable: number;
  readonly unresolvable: number;
  readonly providers: number;
}

interface PublicRef {
  readonly url: string;
  readonly exportName: string;
  /** The entry pair the class was found through: the JavaScript Node runs for it, and the types it is read from. */
  readonly entry: EntryPair;
}

/** `[module index, export name]` */
type ExportRef = readonly [number, string];

/**
 * A peer a workspace package's class gets from the app: the start compares that copy with the one Node loads from `from`, the folder of
 * the importing file, and `to` is the real folder of the bound copy, both relative to the app's real path, `/`-separated. It is not in
 * `slots`: a production install removes a package's link to the app's copy, which would then count as a change although the outcome
 * is the same. The start looks the name up again instead.
 */
interface PeerBinding {
  readonly name: string;
  readonly from: string;
  readonly to: string;
}

export interface Manifest {
  readonly version: string;
  readonly hash: string;
  /** The packages the app lists that declare a `marmeon` field, dependencies first. */
  readonly packages: readonly string[];
  /** Module files relative to the app root (`node_modules/.pnpm/…/dist/index.js`); everything else refers to them by index. */
  readonly modules: readonly string[];
  readonly injections: readonly (
    | {
        readonly class: ExportRef;
        readonly inject: readonly ExportRef[];
        readonly package: string;
        /** The peers among the class's imports that a package of the workspace gets from the app. */
        readonly peers?: readonly PeerBinding[];
      }
    | { readonly class: ExportRef; readonly unresolvable: string; readonly package: string }
  )[];
  readonly providers: readonly ExportRef[];
  /**
   * `package.json` files, relative to the app's real path, of the packages the dependency walk reaches that live in the app's workspace
   * outside `node_modules` (a workspace package, a `link:` inside the workspace), with or without a `marmeon` field; a package outside the
   * workspace is not listed. Their change makes the manifest stale. It also lists the package.json files below such a package's root that
   * the lookup for the importing file of a class read, among them those absent when the manifest was written, and one reached through a
   * link discovery cannot watch, which may lead out of the workspace and is listed with a digest no file produces.
   */
  readonly sources: readonly string[];
  /** Over the bytes of the files in `sources`: differs when one of them changes, is deleted, or appears where there was none. */
  readonly sourcesHash: string;
  /**
   * The folders the package lookup judged by `distrust` while generating (passed or stopped at), relative to the app's real path,
   * `/`-separated like `sources`. The app judges them again at every start.
   */
  readonly folders: readonly string[];
  /** Over the verdicts for the folders in `folders`: differs when one of them is now judged otherwise. */
  readonly foldersHash: string;
  /**
   * The folders `node_modules/<name>` a package lookup looked at in the workspace's own folders (the app, the workspace's root, the packages
   * of the workspace outside `node_modules`) while generating, relative to the app's real path, `/`-separated like `folders`: also those
   * where it found nothing. The app checks them at every start with `stat` and `realpath`, without reading a file. Folders inside installed
   * packages, and in the install trees of packages linked from outside the workspace, are not listed.
   */
  readonly slots: readonly string[];
  /**
   * What the lookup saw at each folder in `slots`, in the same order: nothing, the real folder and whether it holds a package.json, or the
   * failure to look. A folder that held a package and is gone does not make the manifest stale (a production install removes such folders),
   * unless the manifest binds a class to something in it or Node now finds another copy further out; any other difference does.
   */
  readonly slotStates: readonly string[];
  /**
   * One line per package with a dependency that is installed but out of reach of discovery, and one per package with service providers
   * that a listed package depends on and the app does not list: the app says them once per process. Paths are relative to the app.
   */
  readonly dropped?: readonly string[];
  /**
   * The mail-view folders (`"marmeon"."mailViews"`) the packages the app lists declare, for those that run from their sources (a real
   * folder outside `node_modules`); only the declaration, as the package says it. The app judges the folders again at every start.
   */
  readonly mailViews: readonly DeclaredMailViews[];
  /**
   * Every package the app lists (with or without a `marmeon` field) that runs from its sources outside the app's workspace and declares no
   * `mailViews`, each with the digest of its `package.json`: neither `sources` nor `mailViews` watches it, so this notices a declaration added
   * later. Installed packages, workspace packages and packages the app does not list are not in it.
   */
  readonly watched: readonly WatchedPackage[];
  /**
   * Every entry discovery took although its own reading refuses the `exports` form (see {@link TakenEntry}); `from` (the folder asked
   * from) and `file` are relative to the app's real path, `/`-separated (`''` for the app itself). Node is asked again at every start.
   * Empty for almost every app.
   */
  readonly asked: readonly TakenEntry[];
  /** The resolution for the sets of {@link FLAG_CONDITIONS} under which it differs; empty for almost every app. */
  readonly variants: readonly ManifestVariant[];
}

/** The part of a manifest that the resolution conditions decide. */
type Resolution = Pick<
  Manifest,
  | 'modules'
  | 'injections'
  | 'providers'
  | 'sources'
  | 'sourcesHash'
  | 'folders'
  | 'foldersHash'
  | 'slots'
  | 'slotStates'
  | 'asked'
>;

/**
 * Why no resolution is listed for a set. With `unparsed`, only the parser did not load in the process that wrote the manifest, so one
 * that can load it writes the manifest again.
 */
interface Unlisted {
  readonly failed: string;
  readonly unparsed?: true;
}

/**
 * The resolution for other sets of {@link FLAG_CONDITIONS}, or why it cannot be listed. `conditions` holds the key of each set it
 * stands for ({@link flagKey}). A start takes the main lists instead where it is not listed, and where its files do not load or lack
 * an export. Under a module hook it can be unlisted although the hook names the same file under both sets: Node answers for one process.
 */
export type ManifestVariant = { readonly conditions: readonly string[] } & (Resolution | Unlisted);

/** The flag conditions present in `conditions`, joined with `+` in the order of {@link FLAG_CONDITIONS}. */
function flagKey(conditions: readonly string[]): string {
  return [...FLAG_CONDITIONS].filter((condition) => conditions.includes(condition)).join('+');
}

/** A package whose `package.json` the manifest watches although it declares no mail views. */
export interface WatchedPackage {
  /** The package's real folder, relative to the app's real path, `/`-separated. */
  readonly dir: string;
  /** Digest of the bytes of the package's `package.json` the walk parsed. */
  readonly digest: string;
}

/** What one package declares in `mailViews`, before its folders are looked at. */
export interface DeclaredMailViews {
  readonly package: string;
  /** The package's real folder, relative to the app's real path, `/`-separated. */
  readonly dir: string;
  /** The entries of `mailViews` as written. */
  readonly folders: readonly string[];
  readonly browser: readonly string[];
  /** Digest of the package's `package.json`: a package linked from outside the workspace is not in `sources`, so this is what notices an edit. */
  readonly digest: string;
}

/** Builds the manifest data (without writing it) from the packages the app lists. */
export function generateManifest({ root, conditions = runtimeConditions() }: DiscoverOptions): {
  manifest: Manifest;
  summary: DiscoverySummary;
} {
  const reader = new DeclarationReader();
  const resolved = new Map<string, readonly [PackageInfo, string]>();
  const { manifest, summary } = generateFor(root, conditions, reader, resolved);

  return { manifest: { ...manifest, variants: variantsOf(root, conditions, manifest, reader, resolved) }, summary };
}

function resolutionOf(manifest: Manifest): Resolution {
  const { modules, injections, providers, sources, sourcesHash, folders, foldersHash, slots, slotStates, asked } = manifest;

  return { modules, injections, providers, sources, sourcesHash, folders, foldersHash, slots, slotStates, asked };
}

/**
 * The variants for the sets of flag conditions other than `conditions`, whose manifest is `first`. A set under which everything a run
 * resolved reads the same ({@link nodeReading}) takes that run: generating for it would go the same way. So an app whose packages do
 * not differ costs no second run.
 */
function variantsOf(
  root: string,
  conditions: readonly string[],
  first: Manifest,
  reader: DeclarationReader,
  resolved: Map<string, readonly [PackageInfo, string]>,
): ManifestVariant[] {
  interface Run {
    readonly conditions: readonly string[];
    readonly resolved: Map<string, readonly [PackageInfo, string]>;
    readonly keys: string[];
    /** `undefined` for a run that gives the same as the first. */
    readonly result?: Resolution | Unlisted;
  }

  const runs: Run[] = [{ conditions, resolved, keys: [] }];
  const named = new Map<string, boolean>();
  const differs = (pkg: PackageInfo) => {
    if (!named.has(pkg.dir)) named.set(pkg.dir, namesFlagCondition(pkg));

    return named.get(pkg.dir)!;
  };
  const others = conditions.filter((condition) => !FLAG_CONDITIONS.has(condition));

  for (const flags of [['module-sync'], ['node-addons'], [], [...FLAG_CONDITIONS]]) {
    const key = flagKey(flags);

    if (key === flagKey(conditions)) continue;
    const set = [...others, ...flags];
    const alike = runs.find((run) =>
      [...run.resolved.values()].every(
        ([pkg, subpath]) => !differs(pkg) || nodeReading(pkg, subpath, run.conditions) === nodeReading(pkg, subpath, set),
      ),
    );

    if (alike) {
      alike.keys.push(key);
      continue;
    }

    const own = new Map<string, readonly [PackageInfo, string]>();
    const result = variantResolution(root, set, first, reader, own);

    runs.push({ conditions: set, resolved: own, keys: [key], ...(result ? { result } : {}) });
  }

  return runs.flatMap((run) => (run.result ? [{ conditions: run.keys, ...run.result }] : []));
}

/** The resolution for `conditions`, why it cannot be listed, or `undefined` when it is the one of `first`. */
function variantResolution(
  root: string,
  conditions: readonly string[],
  first: Manifest,
  reader: DeclarationReader,
  resolved: Map<string, readonly [PackageInfo, string]>,
): Resolution | Unlisted | undefined {
  try {
    const resolution = resolutionOf(generateFor(root, conditions, reader, resolved).manifest);
    const gone = resolution.modules.find((module) => !first.modules.includes(module) && isMissingFile(resolvePath(root, module)));

    if (gone !== undefined) {
      const bound = { app: realRoot(root), limit: workspaceRoot(root) };

      return { failed: `Node would load ${shownFolder(bound, resolvePath(bound.app, gone))}, which does not exist.` };
    }

    const lost = unboundClass(first, resolution);

    if (lost !== undefined) return { failed: lost };

    if (JSON.stringify(resolution) === JSON.stringify(resolutionOf(first))) return undefined;
    // Lists that are stale as they are written make every start under the flag stale, and such a start cannot write them again.
    if (!sourcesFresh(root, resolution)) {
      return {
        failed:
          'A package.json it depends on is reached through a link that discovery cannot watch, so its files cannot be kept.',
      };
    }

    return resolution;
  } catch (error) {
    if (error instanceof ParserUnavailableError) {
      return { failed: 'The parser could not be loaded when the manifest was written.', unparsed: true };
    }

    const { message, code, name } = error as NodeJS.ErrnoException;

    // The text of any other error may be foreign, and the manifest holds no absolute path.
    return {
      failed:
        error instanceof DiscoveryError || codeOfMessage(message) === 'K7'
          ? withoutCode(message).replaceAll(`${realRoot(root)}${sep}`, '')
          : `Discovery failed (${code ?? name}).`,
    };
  }
}

/**
 * Why `variant` must not replace `first`: a class with an injection list in `first` has none in `variant`, so taking the variant would
 * lose what the start binds without it. Classes are told apart by package and export name only (the module differs by design), and
 * counted, as two subpaths may export one name.
 */
function unboundClass(first: Manifest, variant: Resolution): string | undefined {
  const left = [...variant.injections];

  for (const entry of first.injections) {
    if (!('inject' in entry)) continue;
    const same = (other: Manifest['injections'][number]) => other.package === entry.package && other.class[1] === entry.class[1];
    const at = left.findIndex((other) => 'inject' in other && same(other));

    if (at >= 0) {
      left.splice(at, 1);
      continue;
    }

    const named = left.find(same);
    const why =
      named !== undefined && 'unresolvable' in named
        ? named.unresolvable
        : "Node's file for it under these conditions gives discovery no class.";

    return `Discovery cannot bind ${shownExport(entry.class[1])} of ${printable(entry.package)} there: ${why}`;
  }

  return undefined;
}

/** The manifest of one set of conditions, without variants; `resolved` collects what it resolved, also when it throws. */
function generateFor(
  root: string,
  conditions: readonly string[],
  reader: DeclarationReader,
  resolved: Map<string, readonly [PackageInfo, string]>,
): { manifest: Manifest; summary: DiscoverySummary } {
  const modules: string[] = [];
  const moduleIndex = (url: string) => {
    // Kept relative to the app: the same manifest serves the app wherever it is copied to.
    const path = relative(root, fileURLToPath(url)).split(sep).join('/');
    const index = modules.indexOf(path);

    return index === -1 ? modules.push(path) - 1 : index;
  };
  const injections: Manifest['injections'][number][] = [];
  const providers: ExportRef[] = [];
  const names: string[] = [];
  // Before the walk reads anything: an edit while it runs leaves a hash of older bytes, so the manifest is stale at the next start, never fresh.
  const hash = manifestHash(root, conditions);
  const judged = new Map<string, Distrust | undefined>();
  const slots = new Map<string, string>();
  const { ordered, listedPackages, visited, dropped } = walk(root, judged, slots);
  const reached = new Map<string, FoundPackage>();
  const nearer = new Map<string, string | undefined>();
  const bound = { app: realRoot(root), limit: workspaceRoot(root), judged, slots };
  const namespaces: { package: string; dir: string; namespace: string }[] = [];

  // Judged here, not in `typesEntryOf`: `derive()` reaches that too, and its catch of a DiscoveryError would turn this stop into a later K3.
  const readTypes = (pkg: PackageInfo, typesEntry: string, subpath: string) => {
    if (isMissingFile(typesEntry))
      throw missingEntryError(
        pkg,
        typesEntry,
        `the types of ${!belongsTo(bound.limit, pkg.dir) ? shownPath(subpath) : `"${printable(subpath)}"`}`,
        root,
        bound.limit,
      );

    return reader.read(typesEntry, pkg);
  };
  const listedDirs = new Set(ordered.map((pkg) => pkg.dir));
  // A listed package is asked from the app, whose import a refusal speaks about; every other one from itself, as the app may not reach it.
  const questions = nodeQuestions((pkg) => (listedDirs.has(pkg.dir) ? bound.app : pkg.dir), resolved);
  // Classes of a package the app does not list that an injected class of another package names: they get a list too, or building
  // them fails with K3. Only these classes, and what they reference in turn; no provider, page or text of their package registers.
  const worklist: { home: FoundPackage; declared: Location; ref: PublicRef }[] = [];
  const referenced = new Set<string>();
  const enqueue = (home: FoundPackage, declared: Location, ref: PublicRef) => {
    const key = `${declared.file}#${declared.name}`;

    if (listedDirs.has(home.dir) || referenced.has(key)) return;
    referenced.add(key);
    worklist.push({ home, declared, ref });
  };

  // The entry pairs of a package and the classes each exports, read once per package: a class without a JavaScript file for its
  // declaration asks for them, and a package of many subpaths and classes would otherwise read them once per class. A failure is kept
  // with the pair (or the package), so the class that asks gets it.
  const pairsOf = new Map<
    string,
    readonly { readonly entry: EntryPair; readonly exported: ReadonlySet<string> | Error }[] | Error
  >();
  const entriesOf = (pkg: FoundPackage) => {
    let pairs = pairsOf.get(pkg.dir);

    if (pairs) return pairs;

    try {
      const seenPairs = new Set<string>();
      const list: { entry: EntryPair; exported: ReadonlySet<string> | Error }[] = [];

      for (const subpath of exportedSubpaths(pkg)) {
        const entry = searchedEntries(pkg, subpath, conditions, questions);

        // A types file that is missing exports nothing; any other failure to read it stays a failure of the answer.
        if (!entry || isMissingFile(entry.types) || seenPairs.has(`${entry.js}\0${entry.types}`)) continue;
        seenPairs.add(`${entry.js}\0${entry.types}`);

        try {
          list.push({
            entry,
            exported: new Set([...reader.read(entry.types, pkg).exports.values()].map((one) => `${one.file}#${one.name}`)),
          });
        } catch (cause) {
          list.push({ entry, exported: cause as Error });
        }
      }

      pairs = list;
    } catch (cause) {
      pairs = cause as Error;
    }

    pairsOf.set(pkg.dir, pairs);

    return pairs;
  };

  /** Records the injection list of the class `location` of `pkg`, or why it has none. */
  const derive = (pkg: FoundPackage, location: Location, params: readonly ParamInfo[], target: ExportRef, entry: EntryPair) => {
    const required = params.slice(0, firstOptional(params));

    if (required.length === 0) return;
    // Handed on only when the whole list resolves: a class that cannot be built pulls nothing in.
    const resolved: Parameters<typeof enqueue>[] = [];
    const found = (...args: Parameters<typeof enqueue>) => void resolved.push(args);
    const peers: PeerBinding[] = [];
    const peer = (binding: PeerBinding) => {
      if (!peers.some((other) => other.name === binding.name)) peers.push(binding);
    };
    let scripted: ScriptFolder | undefined;
    const script = () =>
      (scripted ??= scriptFolder(pkg.dir, location.file, entry, () => {
        const pairs = entriesOf(pkg);
        const key = `${location.file}#${location.name}`;

        if (pairs instanceof Error) throw pairs;

        return pairs.flatMap(({ entry: other, exported }) => {
          if (other.js === entry.js && other.types === entry.types) return [];
          if (exported instanceof Error) throw exported;

          return exported.has(key) ? [other] : [];
        });
      }));

    try {
      const inject = required.map((param): ExportRef => {
        // A declaration file is foreign input: the class name (identifiers may hold invisible characters), the parameter and the type are
        // shown only when identifier-shaped, the file only when path-shaped.
        const name = SHOWN_KEY.test(location.name) ? location.name : NOT_SHOWN;
        const where = `${shownIn(pkg, location.file, bound.limit)}:${param.line} — ${name}, parameter ${shownParameter(param)}`;

        if (!param.type) {
          throw new DiscoveryError(`Cannot inject ${where}: only classes and tokens can be injected.`);
        }

        const ref = resolveDependency(param.type, location, pkg, {
          reached,
          nearer,
          reader,
          conditions,
          where,
          bound,
          found,
          peer,
          script,
          questions,
        });

        return [moduleIndex(ref.url), ref.exportName];
      });

      injections.push({ class: target, inject, package: pkg.name, ...(peers.length > 0 ? { peers } : {}) });
      for (const args of resolved) enqueue(...args);
    } catch (error) {
      if (!(error instanceof DiscoveryError)) throw error;
      injections.push({ class: target, unresolvable: withoutCode(error.message), package: pkg.name });
    }
  };

  for (const pkg of ordered) {
    const ui = marmeonField(pkg);

    if (ui?.namespace !== undefined) {
      namespaces.push({ package: pkg.name, dir: pkg.dir, namespace: ui.namespace });
      // Only what holds under every condition: the keys the field names. Targets are resolved by whoever reads the surface, with its own conditions.
      checkExportKeys(pkg, ui as PackageUiField);
    }

    // Strict only where discovery loads the entry (a package with providers); otherwise "." is a subpath like any other that is searched.
    let rootEntry: string | undefined;

    try {
      rootEntry = jsEntryOf(pkg, '.', conditions, questions);
    } catch (cause) {
      if (!(cause instanceof SubpathRefusal) || (ui?.providers.length ?? 0) > 0) throw cause;
    }

    names.push(pkg.name);

    // Resolved to TypeScript sources (a workspace package in development): the load
    // hook derives the injection lists there, so only the providers are recorded. The
    // module URL is the one the runtime resolves too, so nothing is loaded twice.
    if (rootEntry && /\.[cm]?tsx?$/.test(rootEntry)) {
      for (const provider of marmeonField(pkg)?.providers ?? []) {
        providers.push([moduleIndex(pathToFileURL(rootEntry).href), provider]);
      }

      continue;
    }

    const seen = new Set<string>();

    for (const subpath of exportedSubpaths(pkg)) {
      const entries = searchedEntries(pkg, subpath, conditions, questions);

      if (!entries) continue;
      const { js: jsEntry, types: typesEntry } = entries;
      // Listed (and imported at boot) only when its types declare a class — any exported class, injected or not: a subpath without
      // one — the React adapter's `./table`, whose optional peer an app without tables does not install — is never loaded on the server.
      const module = () => {
        const refused = mainRefusal(pkg, jsEntry);

        if (refused) throw new DiscoveryError(refused);

        return moduleIndex(pathToFileURL(jsEntry).href);
      };

      for (const [publicName, location] of readTypes(pkg, typesEntry, subpath).exports) {
        const params = reader.read(location.file, pkg).classes.get(location.name);
        const key = `${location.file}#${location.name}`;

        if (!params || seen.has(key)) continue;
        seen.add(key);

        derive(pkg, location, params, [module(), publicName], entries);
      }
    }

    for (const provider of marmeonField(pkg)?.providers ?? []) {
      const refused = mainRefusal(pkg, rootEntry);

      if (refused) throw new DiscoveryError(refused);
      const typesEntry = rootEntry && typesEntryOf(pkg, '.', rootEntry);
      const entry = typesEntry ? readTypes(pkg, typesEntry, '.') : undefined;

      if (!rootEntry || !entry || !(entry.names.has(provider) || entry.opaque)) {
        throw new DiscoveryError(`${pkg.name} lists provider "${provider}" in package.json, but its entry does not export it.`);
      }

      providers.push([moduleIndex(pathToFileURL(rootEntry).href), provider]);
    }
  }

  for (let next = worklist.shift(); next; next = worklist.shift()) {
    const { home, declared, ref } = next;

    // A workspace package resolved to TypeScript sources gets its lists from the load hook.
    if (/\.[cm]?tsx?$/.test(fileURLToPath(ref.url))) continue;
    const params = reader.read(declared.file, home).classes.get(declared.name);

    if (params) derive(home, declared, params, [moduleIndex(ref.url), ref.exportName], ref.entry);
  }

  checkNamespaces(namespaces);
  const manifest: Manifest = {
    version: MANIFEST_VERSION,
    hash,
    packages: names,
    modules,
    injections,
    providers,
    mailViews: declaredMailViews(root, ordered),
    watched: watchedPackages(root, listedPackages),
    ...(dropped.length > 0 ? { dropped } : {}),
    ...workspaceSources(
      root,
      [...visited, ...[...reached.values()].filter((pkg) => !visited.some((seen) => seen.dir === pkg.dir))],
      nearer,
    ),
    ...judgedFolders(root, judged),
    ...probedSlots(root, slots),
    asked: [...questions.taken.values()].map((entry) => ({
      ...entry,
      from: relative(bound.app, entry.from).split(sep).join('/'),
      file: relative(bound.app, entry.file).split(sep).join('/'),
    })),
    variants: [],
  };
  const unresolvable = injections.filter((entry) => 'unresolvable' in entry).length;

  return {
    manifest,
    summary: { packages: names, injectable: injections.length - unresolvable, unresolvable, providers: providers.length },
  };
}

/**
 * The keys of the `"marmeon"` field (docs/package-development.md#the-package-protocol); a new key is a minor release, so an older core refuses it.
 * `serverModules` is for the app's own package.json (`declaredServerModules`): in a dependency it is accepted and ignored.
 */
export const MARMEON_KEYS = [
  'providers',
  'browser',
  'experimental',
  'serverModules',
  'namespace',
  'entry',
  'views',
  'lang',
  'mailViews',
] as const;
const CLASS_NAME = /^[A-Za-z_$][\w$]*$/;
/** An identifier a message may repeat — a `package.json` key, or a parameter or class name from a declaration file: ASCII, at most 64 characters, so foreign text cannot ride along in it. */
const SHOWN_KEY = /^[A-Za-z_$][\w$]{0,63}$/;
/** A type reference a message may repeat: dotted identifiers, as `Clock` or `mail.Mailer`; a comment or space inside is foreign text. */
const SHOWN_TYPE = /^[A-Za-z_$][\w$]{0,63}(?:\.[A-Za-z_$][\w$]{0,63}){0,7}$/;

/** An export name a message may repeat: identifier-shaped (ASCII, at most 64 characters; an export may be a string, `export { A as "…" }`), else `(not shown)`. */
function shownExport(name: string): string {
  return SHOWN_KEY.test(name) ? `"${name}"` : NOT_SHOWN;
}

/**
 * `path` as the package shows it in a message (`name/relative/path`). Text under a folder is the app's own when it lies inside the
 * workspace `limit` and in no `node_modules` there; anything else (installed, or outside the workspace) is someone else's. A package
 * whose folder lies outside the workspace's own folders shows the path only when it is path-shaped, else `name/(not shown)`; a package
 * whose folder lies inside the workspace shows its own path (what lies below `node_modules/<name>` there is a package name, checked by
 * the package-name rule).
 */
function shownIn(pkg: Pick<PackageInfo, 'name' | 'dir'>, path: string, limit: string): string {
  const rel = relative(pkg.dir, path).split(sep).join('/');

  return `${pkg.name}/${!belongsTo(limit, pkg.dir) && shownPath(rel) === NOT_SHOWN ? NOT_SHOWN : printable(rel)}`;
}

function shownType(text: string | undefined): string {
  return text !== undefined && SHOWN_TYPE.test(text) ? `"${text}"` : NOT_SHOWN;
}

/** The parameter by its name from the parser, with its type reference when that is identifier-shaped; anything else is foreign text. */
function shownParameter(param: ParamInfo): string {
  if (param.name === undefined || !SHOWN_KEY.test(param.name)) return NOT_SHOWN;

  return param.type !== undefined && SHOWN_TYPE.test(param.type) ? `"${param.name}: ${param.type}"` : `"${param.name}"`;
}

/**
 * The `"marmeon"` field of a package, checked — `undefined` when it has none. `package.json` of a dependency is someone else's input:
 * a key this core does not know stops discovery rather than being ignored, because a misspelt `provider` would leave the package's
 * providers out without a word. The messages name the package (from the dependency list) and, when it looks like an identifier,
 * the key — never a value of the field. `mailViews` is returned when declared, and `browser` only beside it (the readers of both are
 * `packageMailViews` and `packageServerCode`), so a package without `mailViews` keeps the result it always had.
 */
export function marmeonField(pkg: PackageInfo):
  | ({
      readonly providers: readonly string[];
      readonly mailViews?: readonly string[];
      readonly browser?: readonly string[];
    } & Partial<PackageUiField>)
  | undefined {
  const json = pkg.json as { marmeon?: unknown };

  if (!Object.hasOwn(json, 'marmeon')) return undefined;
  const field = json.marmeon;
  const known = MARMEON_KEYS.join(', ');

  if (typeof field !== 'object' || field === null || Array.isArray(field)) {
    const kind = field === null ? 'null' : Array.isArray(field) ? 'an array' : `a ${typeof field}`;

    throw new DiscoveryError(`${pkg.name} has "marmeon" in its package.json, but it is ${kind}, not an object (keys: ${known}).`);
  }

  for (const key of Object.keys(field)) {
    if ((MARMEON_KEYS as readonly string[]).includes(key)) continue;
    const named = SHOWN_KEY.test(key) ? `an unknown key "${key}"` : 'a key that is not an identifier (not shown)';

    throw new DiscoveryError(
      `${pkg.name} has ${named} in its "marmeon" field (known: ${known}) — a misspelt key would leave its providers out.`,
    );
  }

  // Own properties only: a polluted Object.prototype must not supply a `providers` the file does not have.
  const own = (key: string): unknown => (Object.hasOwn(field, key) ? (field as Record<string, unknown>)[key] : undefined);
  const providers = own('providers');
  const browser = own('browser');
  const experimental = own('experimental');

  if (
    providers !== undefined &&
    (!Array.isArray(providers) || !providers.every((name) => typeof name === 'string' && CLASS_NAME.test(name)))
  ) {
    throw new DiscoveryError(
      `${pkg.name} has a "marmeon" field whose "providers" is not a list of class names — each entry is the name of an exported service provider class.`,
    );
  }

  if (browser !== undefined && (!Array.isArray(browser) || !browser.every((glob) => typeof glob === 'string'))) {
    throw new DiscoveryError(
      `${pkg.name} has a "marmeon" field whose "browser" is not a list of globs — each entry is a string such as "src/client/**".`,
    );
  }

  if (
    experimental !== undefined &&
    experimental !== true &&
    (!Array.isArray(experimental) || !experimental.every((subpath) => typeof subpath === 'string'))
  ) {
    throw new DiscoveryError(
      `${pkg.name} has a "marmeon" field whose "experimental" is neither true nor a list of subpaths of its exports.`,
    );
  }

  const mailViews = own('mailViews');

  if (mailViews !== undefined && !isMailViewList(mailViews)) {
    throw new DiscoveryError(
      `${pkg.name} has a "marmeon" field whose "mailViews" is not a list of at least one and at most 16 folders relative to the package, each at most 256 characters, such as ["src/mail"] (no "..", no leading "/" or "./", no globs).`,
    );
  }

  const ui = uiField(pkg, own);

  return {
    providers: (providers as string[] | undefined) ?? [],
    ...ui,
    ...(mailViews ? { mailViews } : {}),
    ...(mailViews && browser ? { browser: browser as string[] } : {}),
  };
}

/** One folder of `mailViews`: segments of ASCII letters, digits, `.`, `_` and `-` joined by single slashes; a segment starts with a letter, digit or `_`, so none is hidden. */
const MAIL_VIEW_FOLDER = /^(?!.*(?:^|\/)\.)[A-Za-z0-9_][A-Za-z0-9._-]*(?:\/[A-Za-z0-9_][A-Za-z0-9._-]*)*$/;

function isMailViewList(value: unknown): value is readonly string[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.length <= 16 &&
    value.every(
      (entry) =>
        typeof entry === 'string' &&
        entry.length <= 256 &&
        MAIL_VIEW_FOLDER.test(entry) &&
        !entry.split('/').some((segment) => segment.toLowerCase() === 'node_modules'),
    )
  );
}

/** A subpath of `exports` as a field names it: `./area/client`, never a pattern. */
function isSubpath(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 256 && value.startsWith('./') && value.length > 2 && !value.includes('*');
}

/**
 * The user interface a package declares: `namespace`, `entry` (`client` and `ssr`), `views` and `lang`, shape checked and nothing
 * resolved (`resolveSurface` does that). `namespace` is required with any of the others; `entry` and `views` come together.
 * The messages name the package and the key, never a value.
 */
function uiField(pkg: PackageInfo, own: (key: string) => unknown): PackageUiField | undefined {
  const namespace = own('namespace');
  const entry = own('entry');
  const views = own('views');
  const lang = own('lang');

  if (namespace === undefined && entry === undefined && views === undefined && lang === undefined) return undefined;
  if (namespace === undefined) {
    throw new DiscoveryError(
      `${pkg.name} has a "marmeon" field with "entry", "views" or "lang" but no "namespace" — the namespace is the prefix of its pages and texts.`,
    );
  }

  if (!isNamespace(namespace)) {
    throw new DiscoveryError(
      `${pkg.name} has a "marmeon" field whose "namespace" is not valid: lowercase letters, digits and single hyphens, starting with a letter, at most 32 characters, and not "app" or "marmeon".`,
    );
  }

  let checked: PackageUiField['entry'];

  if (entry !== undefined) {
    const shape = typeof entry === 'object' && entry !== null && !Array.isArray(entry);
    const keys = shape ? Object.keys(entry) : [];
    const client = shape && Object.hasOwn(entry, 'client') ? (entry as Record<string, unknown>).client : undefined;
    const ssr = shape && Object.hasOwn(entry, 'ssr') ? (entry as Record<string, unknown>).ssr : undefined;

    if (!shape || keys.length !== 2 || !isSubpath(client) || !isSubpath(ssr)) {
      throw new DiscoveryError(
        `${pkg.name} has a "marmeon" field whose "entry" is not an object with exactly "client" and "ssr", each a subpath of its exports such as "./area/client".`,
      );
    }

    checked = { client, ssr };
  }

  if (views !== undefined && !isSubpath(views)) {
    throw new DiscoveryError(
      `${pkg.name} has a "marmeon" field whose "views" is not a subpath of its exports such as "./views" (the pattern "./views/*" lists the files).`,
    );
  }

  if (lang !== undefined && !isSubpath(lang)) {
    throw new DiscoveryError(
      `${pkg.name} has a "marmeon" field whose "lang" is not a subpath of its exports such as "./lang" (the pattern "./lang/*" lists the files).`,
    );
  }

  if ((checked === undefined) !== (views === undefined)) {
    throw new DiscoveryError(
      `${pkg.name} has a "marmeon" field with only one of "entry" and "views" — a package's pages need both: the entry that renders them and the views it lists.`,
    );
  }

  return {
    namespace,
    ...(checked ? { entry: checked } : {}),
    ...(views !== undefined ? { views } : {}),
    ...(lang !== undefined ? { lang } : {}),
  };
}

/**
 * Throws when two packages declare one namespace. Packages are told apart by their real directory, so one package reached twice
 * (a workspace link) is one; two names the app lists that resolve to two copies are two. Both are named, the namespace is shown
 * (it passed the namespace check).
 */
function checkNamespaces(
  declared: readonly { readonly package: string; readonly dir: string; readonly namespace: string }[],
): void {
  const owners = new Map<string, { package: string; dir: string }>();

  for (const { package: name, dir, namespace } of declared) {
    const first = owners.get(namespace);

    if (first !== undefined && first.dir !== dir) {
      throw new DiscoveryError(
        `${first.package} and ${name} both declare the namespace "${namespace}" in their "marmeon" field — a namespace belongs to one package.`,
      );
    }

    owners.set(namespace, { package: name, dir });
  }
}

/**
 * The user interface of every package the app lists that declares one, resolved under `conditions` and in dependency order: its
 * namespace, entry, view files and language files. Reads `package.json` files and lists the declared directories; runs no code
 * of a package. Throws `K7` for a field that is wrong, a path that leaves its package and a namespace two packages share.
 */
export function packageSurfaces({ root, conditions = runtimeConditions() }: DiscoverOptions): readonly PackageSurface[] {
  const surfaces: PackageSurface[] = [];
  const declared: { package: string; dir: string; namespace: string }[] = [];

  for (const pkg of walkDependencies(root)) {
    const field = marmeonField(pkg);

    if (field?.namespace === undefined) continue;
    declared.push({ package: pkg.name, dir: pkg.dir, namespace: field.namespace });
    surfaces.push(resolveSurface(pkg, field as PackageUiField, conditions));
  }

  checkNamespaces(declared);

  return surfaces;
}

/**
 * The server entry of every package the app lists that declares a namespace and an entry, by namespace, resolved under `conditions`: one file
 * per package, with the checks `packageSurfaces` makes of an entry, and no other part of the field read. Under the server's conditions a
 * package may map its client entry, views or texts to a browser-only target, which `packageSurfaces` would refuse there.
 */
export function packageServerEntries({ root, conditions = runtimeConditions() }: DiscoverOptions): ReadonlyMap<string, string> {
  const entries = new Map<string, string>();

  for (const pkg of walkDependencies(root)) {
    const field = marmeonField(pkg);

    if (field?.namespace === undefined || field.entry === undefined) continue;
    entries.set(field.namespace, resolveSurfaceEntry(pkg, field.entry, 'ssr', conditions));
  }

  return entries;
}

/**
 * The language files of every package the app lists that declares a namespace and `lang`, in dependency order, resolved under `conditions`:
 * the package, its namespace and its locale → real path map, with the checks `packageSurfaces` makes of `lang`, and no other part of the
 * field resolved. A package whose client entry or views have no target under the server's conditions is no reason to refuse its texts.
 */
export function packageTexts({ root, conditions = runtimeConditions() }: DiscoverOptions): readonly {
  readonly package: string;
  readonly namespace: string;
  readonly lang: Readonly<Record<string, string>>;
}[] {
  const texts: { package: string; namespace: string; lang: Readonly<Record<string, string>> }[] = [];
  const declared: { package: string; dir: string; namespace: string }[] = [];

  for (const pkg of walkDependencies(root)) {
    const field = marmeonField(pkg);

    if (field?.namespace === undefined || field.lang === undefined) continue;
    declared.push({ package: pkg.name, dir: pkg.dir, namespace: field.namespace });
    texts.push({ package: pkg.name, namespace: field.namespace, lang: resolveSurfaceTexts(pkg, field.lang, conditions) });
  }

  checkNamespaces(declared);

  return texts.filter((entry) => Object.keys(entry.lang).length > 0);
}

/** The mail-view folders one package declares, resolved: `packageMailViews`. */
export interface PackageMailViews {
  readonly package: string;
  /** Real path of the package directory. */
  readonly dir: string;
  /** Real paths of the declared folders, each strictly inside `dir`. */
  readonly folders: readonly string[];
  /** The package's `browser` globs (relative to `dir`): a file matching one is never a mail view. */
  readonly browser: readonly string[];
}

/**
 * The mail-view folders (`"marmeon"."mailViews"`, docs/package-development.md#the-marmeon-field) of every package the app lists that runs
 * from its sources, resolved to real paths. Only the packages the app lists count, never the app's own `package.json`. A package whose real
 * folder lies below `node_modules` ships compiled views: its declaration is checked for its shape (`marmeonField`) and nothing else. For
 * the others a declared folder that does not exist is no folder of the package (a package that ships only `dist/` may still say
 * `src/mail`), and a `.tsx` there stays refused; a folder that is no directory, cannot be read, leads out of the package (a link, or a link
 * in its path) or overlaps the app throws `K7`, as does anything that cannot be judged. Reads `package.json` files and the folders'
 * metadata; runs no code of a package.
 */
export function packageMailViews({ root }: { root: string }): readonly PackageMailViews[] {
  return judgeMailViews(root, declaredMailViews(root, walkDependencies(root)));
}

/** The declarations of the packages in `ordered` that run from their sources; their shape is checked by `marmeonField`. */
function declaredMailViews(root: string, ordered: readonly FoundPackage[]): DeclaredMailViews[] {
  const app = realRoot(root);
  const declared: DeclaredMailViews[] = [];

  for (const pkg of ordered) {
    const field = marmeonField(pkg);

    if (field?.mailViews === undefined) continue;
    const dir = realFolder(pkg, undefined, pkg.dir);

    if (dir.split(sep).some((segment) => segment.toLowerCase() === 'node_modules')) continue;
    declared.push({
      package: pkg.name,
      dir: relative(app, dir).split(sep).join('/'),
      folders: field.mailViews,
      browser: field.browser ?? [],
      // The bytes the walk parsed: a second read could pair an edit with the older declaration and leave the manifest fresh.
      digest: pkg.digest,
    });
  }

  return declared;
}

/**
 * The packages the app lists (each once, with or without a `marmeon` field) that run from their sources, lie outside the workspace and
 * declare no `mailViews`. A workspace package is in `sources`, one with `mailViews` in `mailViews`; the rest could add a declaration
 * unseen. Packages the app does not list, and installed ones (below `node_modules`), are not watched.
 */
function watchedPackages(root: string, listed: readonly FoundPackage[]): WatchedPackage[] {
  const app = realRoot(root);
  const watched: WatchedPackage[] = [];
  let boundary: string | undefined;

  for (const pkg of listed) {
    // `pkg.dir` is a real path already; only a listed package's `marmeon` field is read.
    if (marmeonField(pkg)?.mailViews !== undefined) continue;
    if (pkg.dir.split(sep).some((segment) => segment.toLowerCase() === 'node_modules')) continue;
    boundary ??= workspaceRoot(root);
    if (isWorkspaceFile(boundary, join(pkg.dir, 'package.json'))) continue;
    watched.push({ dir: relative(app, pkg.dir).split(sep).join('/'), digest: pkg.digest });
  }

  return watched;
}

/** The declared folders looked at again: real paths, confined to their package and clear of the app. See {@link packageMailViews}. */
export function judgeMailViews(root: string, declared: readonly DeclaredMailViews[]): readonly PackageMailViews[] {
  const found: PackageMailViews[] = [];
  const app = realRoot(root);

  for (const entry of declared) {
    const pkg = { name: entry.package };

    if (!isMailViewList(entry.folders)) {
      throw new DiscoveryError(
        `${entry.package} has a "marmeon" field whose "mailViews" is not a list of folders (the manifest is damaged).`,
      );
    }

    const dir = realFolder(pkg, undefined, join(app, ...entry.dir.split('/')));
    const holdsApp = dir === app || isInside(dir, app);
    const modules = realModules(pkg, app);
    const folders: string[] = [];

    for (const name of entry.folders) {
      const real = realFolder(pkg, name, join(dir, name));

      if (real === undefined) continue;
      if (!belongsTo(dir, real) || !isInside(dir, real)) {
        throw new DiscoveryError(
          `${entry.package} has a "marmeon" field whose "mailViews" names "${name}", which leads out of the package (a symlink or a folder outside it).`,
        );
      }

      // A folder that is, contains or (for a package that is or contains the app) lies inside the app would compile the app's own files.
      const inModules = isInside(modules, real) && !/^[^/\\]+[/\\]mail(?:[/\\]|$)/.test(relative(modules, real));

      if (
        real === app ||
        isInside(real, app) ||
        (holdsApp && isInside(app, real)) ||
        real === modules ||
        isInside(real, modules) ||
        inModules
      ) {
        throw new DiscoveryError(
          `${entry.package} has a "marmeon" field whose "mailViews" names "${name}", which is, contains or lies inside the app itself, or lies in or contains its "modules" folder (outside modules/<module>/mail/); the mail views of an app are its modules' own.`,
        );
      }

      folders.push(real);
    }

    if (folders.length > 0) found.push({ package: entry.package, dir, folders, browser: entry.browser });
  }

  return found;
}

/** What the last start judged, by app root: the load hook reads it instead of walking the packages again. */
const judgedMailViews = new Map<string, readonly PackageMailViews[]>();

/** The mail-view folders the last start of the app in `root` judged in this process, or `undefined` before any start. */
export function knownMailViews(root: string): readonly PackageMailViews[] | undefined {
  return judgedMailViews.get(resolvePath(root));
}

/** The app's `modules` folder after symlinks and in its on-disk case; the plain path when it does not exist; `K7` when it cannot be judged. */
function realModules(pkg: Pick<PackageInfo, 'name'>, app: string): string {
  const path = join(app, 'modules');

  try {
    return realpathSync.native(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return path;
    throw new DiscoveryError(
      `${pkg.name} has a "marmeon" field whose "mailViews" cannot be checked: the app's "modules" folder cannot be read (${shownCode((error as NodeJS.ErrnoException).code)}).`,
    );
  }
}

/** The real path of a package directory (`entry` undefined) or of one declared folder, which must be a directory; `undefined` for a folder that does not exist, `K7` for anything else. */
function realFolder(pkg: Pick<PackageInfo, 'name'>, entry: string, path: string): string | undefined;
function realFolder(pkg: Pick<PackageInfo, 'name'>, entry: undefined, path: string): string;
function realFolder(pkg: Pick<PackageInfo, 'name'>, entry: string | undefined, path: string): string | undefined {
  const what = entry === undefined ? 'its folder' : `the "mailViews" folder "${entry}"`;
  const field = `${pkg.name} has a "marmeon" field whose "mailViews"`;
  let real: string;

  try {
    real = realpathSync.native(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;

    if (entry !== undefined && (code === 'ENOENT' || code === 'ENOTDIR')) {
      return undefined; // not shipped: a package that ships only its build may still name its sources
    }

    throw new DiscoveryError(`${field} cannot be checked: ${what} cannot be read (${shownCode(code)}).`);
  }

  if (entry === undefined) return real;
  try {
    if (statSync(real).isDirectory()) {
      // realpath and stat need no read permission: listing the folder is what proves the server can read its files.
      opendirSync(real).closeSync();

      return real;
    }
  } catch (error) {
    throw new DiscoveryError(
      `${field} cannot be checked: ${what} cannot be read (${shownCode((error as NodeJS.ErrnoException).code)}).`,
    );
  }

  throw new DiscoveryError(`${field} names "${entry}", which is not a folder.`);
}

function shownCode(code: unknown): string {
  return typeof code === 'string' && /^[A-Z0-9_]{1,24}$/.test(code) ? code : 'unknown error';
}

/** Post-order walk from the app: the listed packages, each after the packages it depends on. */
export function walkDependencies(root: string): FoundPackage[] {
  return walk(root).ordered;
}

/**
 * The walk: `ordered` are the packages the app lists that have a `marmeon` field; `listedPackages` every package the app lists, with or without
 * one (each once); `visited` every package it reached, listed or not; `dropped` one line
 * per package with a dependency that is installed but out of reach of the lookup (above the app's workspace, behind a folder it refuses, or
 * beyond the install tree of a package linked from outside it), then one per unlisted package with service providers that a package lists in its `dependencies`.
 */
function walk(
  root: string,
  judged?: Map<string, Distrust | undefined>,
  slots?: Map<string, string>,
): { ordered: FoundPackage[]; listedPackages: FoundPackage[]; visited: FoundPackage[]; dropped: string[] } {
  const rootJson = JSON.parse(packageJsonText(readFileSync(join(root, 'package.json'))));
  // Nothing is looked up above the app's workspace: a name that is not installed nearer stays absent.
  const { limit, refused } = workspaceLookup(root);
  const bound = { app: realRoot(root), limit, ...(judged ? { judged } : {}), ...(slots ? { slots } : {}) };
  const seen = new Set<string>();
  const ordered: FoundPackage[] = [];
  const listedPackages: FoundPackage[] = [];
  const visited: FoundPackage[] = [];
  const dropped: string[] = [];
  /** The `dependencies` and `optionalDependencies` edges of every package the walk visited, resolved: what the notice about unregistered providers follows. */
  const edges = new Map<string, { to: FoundPackage; dep: string; spec: unknown }[]>();

  /** Looks `dep` up; one that is installed but out of reach is noted under `who` (only the hard `dependencies` of a package are). */
  const find = (dep: string, from: string, who: { name: string; unreached: string[] } | undefined) => {
    // Lenient: a package.json Node refuses to load stops the start only where Node loads the package for discovery (a listed package with a `marmeon` field); the home of an injected class is unresolvable instead.
    const { found, stopped, above, outside, installedAt, shadowed } = lookupPackage(dep, from, bound, { lenient: true });

    // Node takes this folder for `dep` and it is no package, or it cannot be read: no copy further out is taken in its place.
    if (shadowed && who) {
      who.unreached.push(
        shadowed.code === undefined
          ? `${dep} (Node uses ${shownFolder(bound, shadowed.at)}, which has no package.json)`
          : `${dep} (Node looks it up in ${shownFolder(bound, shadowed.at)}, which cannot be read (${printable(shadowed.code)}))`,
      );
    } else if (!found && above === true && who) {
      const why = stopped
        ? `the search stopped at ${shownFolder(bound, stopped.at)}, ${distrustReason(stopped.because)}`
        : outside
          ? `it lies beyond ${shownFolder(bound, installedAt!)}, where ${who.name} is installed`
          : refused
            ? `the search stopped at ${shownFolder(bound, refused.at)}, ${distrustReason(refused.because)}`
            : `it lies above ${fromApp(bound.app, bound.limit)}, the app's workspace`;

      who.unreached.push(`${dep} (${why})`);
    }

    return found;
  };
  const report = (who: { name: string; unreached: string[] }) => {
    if (who.unreached.length > 0)
      dropped.push(
        `${who.name} depends on ${who.unreached.join(', ')}: installed, but out of reach of discovery, so not listed.`,
      );
  };

  // A package's peers are what the package depending on it provides (as a package manager resolves them) — looked up from
  // that dependent's directory, not the package's own: in a workspace a package's own node_modules also links its dev
  // dependencies, and an app with @marmeon/testing would otherwise discover every package testing is tested with.
  const record = (pkg: FoundPackage, kind: 'dependencies' | 'optionalDependencies', dep: string, to: FoundPackage) => {
    const list = edges.get(pkg.dir) ?? [];

    list.push({ to, dep, spec: ownRecord(pkg.json, kind)[dep] });
    edges.set(pkg.dir, list);
  };
  const visit = (pkg: FoundPackage, dependentDir: string) => {
    if (seen.has(pkg.dir)) return;
    // Whoever can write to the folder a loaded package lies in can change the code the app runs: nothing of it is recorded past this gate.
    if (listed.has(pkg.dir) && Object.hasOwn(pkg.json, 'marmeon')) {
      const untrusted = untrustedPackageFolder(pkg.dir, bound);

      if (untrusted) throw new DiscoveryError(untrustedMessage(pkg.name, bound, untrusted));
    }

    seen.add(pkg.dir);
    visited.push(pkg);
    const who = { name: pkg.name, unreached: [] as string[] };

    for (const dep of Object.keys(ownRecord(pkg.json, 'dependencies'))) {
      const found = find(dep, pkg.dir, who);

      if (found) record(pkg, 'dependencies', dep, found);
      if (found) visit(found, pkg.dir);
    }

    for (const dep of Object.keys(ownRecord(pkg.json, 'optionalDependencies'))) {
      const found = find(dep, pkg.dir, undefined);

      if (found) record(pkg, 'optionalDependencies', dep, found);
      if (found) visit(found, pkg.dir);
    }

    for (const dep of Object.keys(ownRecord(pkg.json, 'peerDependencies'))) {
      const found = find(dep, dependentDir, undefined);

      if (found) visit(found, dependentDir);
    }

    report(who);
    // A listed package with a `marmeon` field that Node refuses to load stops here, before anything reads its surfaces.
    if (listed.has(pkg.dir) && pkg.refused !== undefined && Object.hasOwn(pkg.json, 'marmeon')) loadable(pkg);
    // Security invariant: a package the app does not list, and a second copy of one it does, is walked for the order only. Its
    // `marmeon` field is never parsed and its providers, pages and texts never register; a module of it is imported only as the
    // home of a class or token that an injected class of a listed package names, and only when that owner lists the package in
    // `dependencies`, `peerDependencies` or `optionalDependencies`, or the package is the owner itself with `exports` (resolveDependency). Keep `listed.has` first.
    if (listed.has(pkg.dir) && marmeonField(pkg)) ordered.push(pkg);
    // The object the walk judged: a second read of the same package.json could miss a `mailViews` that `ordered` saw, or the reverse.
    if (listed.has(pkg.dir)) listedPackages.push(pkg);
  };

  // The app's dev dependencies count too — they are simply absent in production installs.
  const app = { name: 'the app', unreached: [] as string[] };
  const hard = new Set(Object.keys(ownRecord(rootJson, 'dependencies')));
  const names = [...new Set([...dependencyNames(rootJson), ...Object.keys(ownRecord(rootJson, 'devDependencies'))])];
  // All names are resolved before any visit: visiting one can reach the directory of a later one through the graph.
  const direct = names.map((dep) => find(dep, root, hard.has(dep) ? app : undefined));
  const listed = new Set(direct.flatMap((found) => (found ? [found.dir] : [])));

  for (const found of direct) if (found) visit(found, root);
  report(app);
  const listedAs = new Map(names.flatMap((name, index) => (direct[index] ? [[name, direct[index]!.dir] as const] : [])));
  const devOnly = new Set(
    Object.keys(ownRecord(rootJson, 'devDependencies')).filter((name) => !dependencyNames(rootJson).includes(name)),
  );
  const reached = unregisteredProviders({ visited, listed, listedAs, appLists: new Set(dependencyNames(rootJson)), edges });

  // Looking at `providers` is an existence check; nothing of the field is printed, and only validated lookup names are.
  for (const pkg of visited) {
    const reach = reached.get(pkg.dir);

    if (!reach) continue;
    if (reach.safe && devOnly.has(pkg.name) && !listedAs.has(pkg.name)) {
      dropped.push(
        `${pkg.name} is listed under devDependencies but not installed here; ${reach.from} depends on it, so its providers are not registered — move it to dependencies.`,
      );
    } else if (reach.safe) {
      dropped.push(
        `${reach.from} depends on ${pkg.name}, which has service providers, but the app does not list it, so they are not registered. To register them, add ${pkg.name} to the app's dependencies.`,
      );
    } else if (devOnly.has(pkg.name) && !listedAs.has(pkg.name)) {
      dropped.push(
        `${pkg.name} is listed under devDependencies but not installed here, and comes with ${reach.from}, so its providers are not registered.`,
      );
    } else {
      dropped.push(
        `${pkg.name} has service providers but is not registered: the app does not list it (it comes with ${reach.from}).`,
      );
    }
  }

  return { ordered, listedPackages, visited, dropped };
}

/**
 * The packages with service providers that a package the app lists brings through `dependencies` or `optionalDependencies`, at any depth, and
 * the app does not list: the first listed package that depends on each directly with advice, else the first that reaches it, and whether the app can be told to add it — only for a direct edge, under
 * the package's own name, with a plain registry version, range or tag (no `:`, no `/`, so no protocol, path or user/repo spec; not starting
 * with `.`; not ending in `.tgz`, `.tar` or `.tar.gz`) and not bundled, in every list that names it, because `pnpm add` would fetch a registry package of that name. Peers are
 * never followed: the app provides its peers. A copy of a listed name that the app resolves to another directory is no notice.
 */
function unregisteredProviders({
  visited,
  listed,
  listedAs,
  appLists,
  edges,
}: {
  visited: readonly FoundPackage[];
  listed: ReadonlySet<string>;
  listedAs: ReadonlyMap<string, string>;
  appLists: ReadonlySet<string>;
  edges: ReadonlyMap<string, readonly { to: FoundPackage; dep: string; spec: unknown }[]>;
}): Map<string, { from: string; safe: boolean }> {
  const reached = new Map<string, { from: string; safe: boolean }>();
  const roots = visited.filter((pkg) => listed.has(pkg.dir));
  // A name the app lists under `dependencies`, `optionalDependencies` or `peerDependencies` is the app's own business, found or not: only a name listed under `devDependencies` alone gets a notice.
  const qualifies = (to: FoundPackage) =>
    !listed.has(to.dir) &&
    to.refused === undefined &&
    !appLists.has(to.name) &&
    !(listedAs.has(to.name) && listedAs.get(to.name) !== to.dir) &&
    listsProviders(to.json);
  const plain = (spec: unknown) =>
    typeof spec === 'string' && REGISTRY_SPEC.test(spec) && !spec.startsWith('.') && !/\.(?:tgz|tar(?:\.gz)?)$/i.test(spec);
  const bundled = (json: object, name: string) =>
    ['bundleDependencies', 'bundledDependencies'].some((key) => {
      if (!Object.hasOwn(json, key)) return false;
      const value = (json as Record<string, unknown>)[key];

      return (
        value === true ||
        (Array.isArray(value) && value.includes(name)) ||
        (typeof value === 'object' && value !== null && !Array.isArray(value) && Object.hasOwn(value, name))
      );
    });

  for (const root of roots) {
    // Every edge from the listed package to a folder must pass: a registry spec under `dependencies` does not make safe a `https://…` one under `optionalDependencies`.
    const verdicts = new Map<string, { to: FoundPackage; safe: boolean }>();

    for (const { to, dep, spec } of edges.get(root.dir) ?? []) {
      // Deliberately npm's reading (`JSON.parse`), not Node's `selfName`: the check is whether the package a name resolves to is what the registry spec names.
      const passes = Object.hasOwn(to.json, 'name') && to.json.name === dep && plain(spec) && !bundled(root.json, dep);
      const before = verdicts.get(to.dir);

      verdicts.set(to.dir, { to, safe: passes && (before?.safe ?? true) });
    }

    for (const { to, safe } of verdicts.values())
      if (safe && qualifies(to) && !reached.has(to.dir)) reached.set(to.dir, { from: root.name, safe: true });
  }

  for (const root of roots) {
    const seen = new Set<string>([root.dir]);
    const queue = [root];

    for (let at = queue.shift(); at; at = queue.shift()) {
      for (const { to } of edges.get(at.dir) ?? []) {
        if (listed.has(to.dir) || seen.has(to.dir)) continue;
        seen.add(to.dir);
        if (qualifies(to) && !reached.has(to.dir)) reached.set(to.dir, { from: root.name, safe: false });
        queue.push(to);
      }
    }
  }

  return reached;
}

/** A dependency spec that names a registry version, range or tag; every protocol, path and `user/repo` form has a `:` or a `/`. */
const REGISTRY_SPEC = /^[\w.^~<>=|*+\s-]+$/;

/**
 * Whether an unlisted package's `marmeon` field has a non-empty `providers` array. Only that existence is looked at: the field is not
 * parsed and nothing of it is printed.
 */
function listsProviders(json: object): boolean {
  if (!Object.hasOwn(json, 'marmeon')) return false;
  const field = (json as { marmeon: unknown }).marmeon;

  if (typeof field !== 'object' || field === null || Array.isArray(field) || !Object.hasOwn(field, 'providers')) return false;
  const providers = (field as { providers: unknown }).providers;

  return Array.isArray(providers) && providers.length > 0;
}

/** A dependency list of a `package.json`, from its own properties only — never one an altered Object.prototype supplies. */
function ownRecord(json: object, key: string): Record<string, unknown> {
  const list = Object.hasOwn(json, key) ? (json as Record<string, unknown>)[key] : undefined;

  // Only an object counts: the keys of a string are one per character, so a 10 MB `dependencies` would take minutes to look up.
  return typeof list === 'object' && list !== null && !Array.isArray(list) ? (list as Record<string, unknown>) : {};
}

/** Whether `pkg` lists `name` where it is present at run time: `dependencies`, `optionalDependencies` or `peerDependencies`, never dev. */
function listsAtRunTime(pkg: PackageInfo, name: string): boolean {
  return ['dependencies', 'optionalDependencies', 'peerDependencies'].some((key) =>
    Object.hasOwn(ownRecord(pkg.json, key), name),
  );
}

function dependencyNames(json: PackageInfo['json']): string[] {
  return [
    ...Object.keys(ownRecord(json, 'dependencies')),
    ...Object.keys(ownRecord(json, 'optionalDependencies')),
    ...Object.keys(ownRecord(json, 'peerDependencies')),
  ];
}

function firstOptional(params: readonly { optional: boolean }[]): number {
  const index = params.findIndex((param) => param.optional);

  return index === -1 ? params.length : index;
}

interface ResolveContext {
  /** Collects the packages resolution reads the `package.json` of, by directory: they decide `sources` too. */
  readonly reached: Map<string, FoundPackage>;
  /** Collects the package.json files below a package root that deciding a self reference looked at, by path, with the digest of the bytes it read (`undefined`: none; `LINK_DIGEST`: reached through a link discovery cannot watch, not read): they decide `sources` too. */
  readonly nearer: Map<string, string | undefined>;
  readonly reader: DeclarationReader;
  readonly conditions: readonly string[];
  readonly where: string;
  /** Called with every class resolved into a package, for the injection list of that class. */
  readonly found: (home: FoundPackage, declared: Location, ref: PublicRef) => void;
  /** The app's workspace: resolution does not look above it. */
  readonly bound: LookupBound;
  readonly questions: NodeQuestions;
  /** Called for a peer a package of the workspace gets from the app. */
  readonly peer: (binding: PeerBinding) => void;
  /** The real folder the importing file of the class being resolved lies in, or why none can be taken. Worked out at the first import by a package name, once per class. */
  readonly script: () => ScriptFolder;
}

/** The start error for a listed package whose folder `untrusted` names. */
function untrustedMessage(name: string, bound: LookupBound, untrusted: { at: string; because: Distrust }): string {
  const effect =
    untrusted.because.kind === 'unreadable'
      ? 'so discovery cannot tell who can write there and does not load it'
      : 'whoever can write there can change the code the app runs, so discovery does not load it';

  return `${name} lies in ${shownFolder(bound, untrusted.at)}, ${distrustReason(untrusted.because)}: ${effect}. Make the folder readable, writable only by you, and owned by you, root or the owner of the app, or install the package elsewhere.`;
}

/**
 * Why discovery would not load the package `name` from its real folder `dir` for the app at `root`: the K7 error of the start, or
 * `undefined` when every folder passes. It judges `dir` and, for an entry `node_modules/<name>` above the app's workspace, where the
 * start never looks, the folder that holds the entry: a link there can lead anywhere. A folder it cannot look into and an entry that
 * does not lead to `dir` are refusals. For a command that imports a package itself: ask right before the import, because the start judges only what it
 * loads itself (a listed package with a `marmeon` field, the home of an injected class), and no listed package with `discover: false`.
 * `entry` is the `node_modules/<name>` the caller found on the way up from the app's real path, its link not followed: it is judged
 * instead of the first folder of that name, for a caller that passes over folders without a `package.json`.
 */
export function packageFolderRefusal(name: string, dir: string, root: string, entry?: string): DiscoveryError | undefined {
  const bound: LookupBound = { app: realRoot(root), limit: workspaceRoot(root) };
  let untrusted: ReturnType<typeof untrustedPackageFolder>;

  try {
    for (const folder of [...entryFolders(name, dir, bound, entry), dir]) {
      untrusted = untrustedPackageFolder(folder, bound);
      if (untrusted) break;
    }
  } catch (error) {
    const { code = 'unknown', dir: at = dir } = error as NodeJS.ErrnoException & { dir?: string };

    untrusted = { at, because: { kind: 'unreadable', code } };
  }

  return untrusted && new DiscoveryError(untrustedMessage(name, bound, untrusted));
}

/**
 * The real folders to judge for the entry `node_modules/<name>` Node finds from the app, which leads to `dir`: the one that holds it, and
 * the one that holds each link among its `node_modules` and `@scope` folders. None for an entry in the workspace, which the start does not
 * judge either. A link that leads through further links is judged by its ends only. Throws when the entry does not lead to `dir`, or
 * when the entry `given` does not lie on the way up from the app.
 */
function entryFolders(name: string, dir: string, { app, limit }: LookupBound, given?: string): string[] {
  const entry =
    given === undefined ? nodeModulesWithin(name, app, parsePath(app).root, { withStop: true }) : entryAt(name, given, app);

  if (entry?.dir !== dir) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT', dir });
  const { at } = entry;

  if (isInside(limit, at)) return [];
  const folders = [realpathSync.native(dirname(at))];
  let part = dirname(at);

  for (let left = name.split('/').length; left > 0; left--, part = dirname(part)) {
    if (lstatSync(part).isSymbolicLink()) folders.push(realpathSync.native(dirname(part)));
  }

  return folders;
}

/** The entry `at`, when it is a `node_modules/<name>` on the way up from `app`, and where it leads. */
function entryAt(name: string, at: string, app: string): { dir: string; at: string } | undefined {
  for (let from = app; ; from = dirname(from)) {
    if (join(from, 'node_modules', name) === at) return { dir: realpathSync.native(at), at };
    if (dirname(from) === from) return undefined;
  }
}

/** Why a folder is not trusted, as the end of a sentence about it: it starts with `which` or `whose`, as in `which everyone can write to`. */
export function distrustReason(refused: Distrust): string {
  switch (refused.kind) {
    case 'open':
      return 'which everyone can write to';
    case 'owner':
      return `which user ${refused.uid} owns, not the user of the process, root or the owner of the app`;
    case 'unreadable':
      return `whose owner and permissions cannot be read (${printable(refused.code)})`;
  }
}

/**
 * {@link fromApp}, for a message and the manifest's `dropped` notes: a folder outside the workspace's own folders is someone else's,
 * and shows only when path-shaped (see `shownForeignPath`), else `(not shown)`.
 */
function shownFolder(bound: { app: string; limit: string }, path: string): string {
  const text = fromApp(bound.app, path);

  return belongsTo(bound.limit, path) ? text : shownForeignPath(bound.limit, path, text);
}

/** `path` relative to the app, with `/`: the manifest holds no absolute path, it is copied between machines. */
function fromApp(app: string, path: string): string {
  const inside = relative(app, path);

  // Another drive on Windows: no relative path exists, and an absolute one does not belong in the manifest.
  if (isAbsolute(inside)) return basename(path);

  return inside.split(sep).join('/') || '.';
}

/** The digest of a nearer package.json that is a link discovery cannot watch: not a hash, so no read of a file matches it. */
const LINK_DIGEST = 'link';

/** The folder discovery takes the importing file of a declaration to lie in, or why it takes none. */
type ScriptFolder = { readonly folder: string } | { readonly refused: 'link' | 'unresolved' | 'pairs' };

/**
 * The names of the JavaScript files a declaration file stands for: `service.d.ts` for `service.js`, `service.mjs` or `service.cjs`,
 * whichever of them exist (a build with `.mjs` or `.cjs` files writes `.d.ts` beside them); `.d.mts` for `.mjs`, `.d.cts` for `.cjs`.
 * Any other declaration file stands for none.
 */
function standInNames(declaration: string): readonly string[] {
  const match = /^(.+)\.d\.([cm]?)ts$/.exec(basename(declaration));

  if (!match) return [];

  return match[2] === '' ? [`${match[1]}.js`, `${match[1]}.mjs`, `${match[1]}.cjs`] : [`${match[1]}.${match[2]}js`];
}

/**
 * The folder of the JavaScript file that `declaration` stands for (see {@link standInNames}), or why none can be told. The file is looked
 * for where a build with `declarationDir` puts it (the folder of the types entry becomes the folder of the JS entry:
 * `dist/types/svc/service.d.ts` is looked up from `dist/esm/svc`), then beside the declaration. A file that is a link counts with the
 * folder of its target. `backed` is true when such a file was found. Without one (JS bundled into the entry), the folder of the JS entry is
 * taken and `backed` is false. Files of one place that lie in different folders (links) leave the folder unresolved.
 */
function standInFolder(
  pkgDir: string,
  declaration: string,
  entry: EntryPair,
): { readonly folder: string; readonly backed: boolean } | { readonly refused: 'link' | 'unresolved' } {
  const names = standInNames(declaration);

  try {
    if (names.length > 0) {
      const mirror = resolvePath(dirname(entry.js), relative(dirname(entry.types), dirname(declaration)));
      const places = [...new Set([mirror, dirname(declaration)])].map((dir) => {
        const folders = new Set<string>();

        for (const name of names) {
          const file = join(dir, name);

          // A mirror outside the package is no file of it; a link that leaves it, dangles or loops, or a folder that cannot be read, is refused.
          if (!belongsTo(pkgDir, file)) continue;
          if (!entryInside(pkgDir, file)) return { refused: 'link' as const };
          if (isFile(file)) folders.add(dirname(realpathSync.native(file)));
        }

        return { folders };
      });
      const refused = places.find((place) => 'refused' in place);

      if (refused) return { refused: refused.refused! };
      const present = places.find((place) => place.folders !== undefined && place.folders.size > 0);

      if (present?.folders) {
        if (present.folders.size > 1) return { refused: 'unresolved' };

        return { folder: [...present.folders][0]!, backed: true };
      }
    }

    return { folder: dirname(realpathSync.native(entry.js)), backed: false };
  } catch {
    return { refused: 'unresolved' };
  }
}

/**
 * Where discovery takes the importing file of a class to lie: see {@link standInFolder}. When no file stands in for the declaration, the
 * other entries the class is exported through are asked too (`others` lists them). An entry that is refused, or that finds a file in
 * another folder, makes the answer `pairs`.
 */
function scriptFolder(pkgDir: string, declaration: string, entry: EntryPair, others: () => readonly EntryPair[]): ScriptFolder {
  const own = standInFolder(pkgDir, declaration, entry);

  if ('refused' in own) return own;
  if (own.backed) return { folder: own.folder };

  try {
    for (const other of others()) {
      const found = standInFolder(pkgDir, declaration, other);

      if ('refused' in found || (found.backed && found.folder !== own.folder)) return { refused: 'pairs' };
    }
  } catch {
    return { refused: 'pairs' };
  }

  return { folder: own.folder };
}

/**
 * Decides by the package.json nearest the importing file, as Node does, not by the package root's; the importing file lies in the folder
 * `script` names (see {@link scriptFolder}). `importer` is the folder where the `node_modules` search starts. Refuses what discovery cannot
 * follow: a JavaScript file behind a link that dangles, loops or leaves the package, a folder that cannot be resolved, entries that
 * disagree on the folder, a nearer package.json that cannot be read or that Node refuses, and one that names the package and has `exports`
 * itself.
 */
function selfReference(
  packageName: string,
  script: () => ScriptFolder,
  pkg: FoundPackage,
  where: string,
  nearer: Map<string, string | undefined>,
  limit: string,
): { self: boolean; importer: string } {
  const scripted = script();
  const link = (): never => {
    throw new DiscoveryError(
      `Cannot inject ${where}: the JavaScript file this declaration file stands for lies behind a link that dangles, loops or leads out of ${pkg.name}, or a folder that cannot be read, so Node's lookup from it cannot be followed.`,
    );
  };

  if ('refused' in scripted) {
    if (scripted.refused === 'link') link();

    throw new DiscoveryError(
      scripted.refused === 'pairs'
        ? `Cannot inject ${where}: ${pkg.name} exports the class through more than one entry, and they do not agree on the folder of the JavaScript of this declaration file, so discovery cannot tell which folder Node's lookup starts in.`
        : `Cannot inject ${where}: the folder of the JavaScript file this declaration file stands for cannot be resolved.`,
    );
  }

  const importer = scripted.folder;

  // Cannot happen after the judgement above; kept as a guard.
  if (importer !== pkg.dir && !isInside(pkg.dir, importer)) link();

  const unreadable = (cause: unknown, file: string) => {
    const { code } = cause as { code?: string };

    return new DiscoveryError(
      `Cannot inject ${where}: ${shownIn(pkg, file, limit)}, the package.json nearest the importing file, cannot be read (${printable(code ?? 'unknown')}).`,
    );
  };
  let scope: string | undefined;
  let failure: unknown;
  const probed: string[] = [];

  try {
    // Every file the way looked at decides the outcome, whether it was there or not. The package root's own is left out: the owner is
    // always among the packages the walk visited or resolution reached, so it is a source already.
    scope = packageScope(importer, pkg.dir, (file) => {
      if (dirname(file) === pkg.dir) return;
      nearer.set(file, undefined);
      probed.push(file);
    });
  } catch (cause) {
    failure = cause;
  }

  // In a workspace package a file that is watched must be one a link cannot lead out of: a dangling link, or one to a file outside the
  // workspace, would keep the manifest fresh while Node follows the target. Packages in `node_modules` are not watched at all.
  if (isWorkspaceFile(limit, join(pkg.dir, 'package.json'))) {
    const refused = probed.filter((file) => !isWorkspaceFile(limit, file));

    // Listed with a digest no read produces: while the link stays, a start finds the entry is no workspace file and looks again; once it is
    // deleted or replaced by a file, the digest differs and the start looks again too.
    for (const file of refused) nearer.set(file, LINK_DIGEST);

    if (refused[0] !== undefined) {
      throw new DiscoveryError(
        `Cannot inject ${where}: ${shownPath(relative(pkg.dir, refused[0]).split(sep).join('/'))} in ${pkg.name} is not watched: a link in its path dangles or leads out of the workspace, so a change to its target would go unseen; remove the link or point it into the workspace.`,
      );
    }
  }

  if (failure !== undefined) throw unreadable(failure, join((failure as { dir: string }).dir, 'package.json'));

  if (scope === undefined) return { self: false, importer };

  if (scope === pkg.dir) {
    // Node's self-reference: the owner's own name resolves to the owner, and only when it has an `exports` Node uses (a string or an object).
    // The name is compared as Node reads it (`selfName`), not as `JSON.parse` does.
    const ownName = pkg.selfName === packageName;
    const self = ownName && Object.hasOwn(pkg.json, 'exports') && hasExports(pkg.json);

    if (ownName && !self) {
      throw new DiscoveryError(
        `Cannot inject ${where}: ${pkg.name} imports its own name ${shownName(packageName)} but has no "exports" Node uses (none, null, a boolean or a number), so Node does not take it as a self reference and looks it up through node_modules, where it may find another copy — import the file with a relative path, or add "exports".`,
      );
    }

    return { self, importer };
  }

  const file = join(scope, 'package.json');
  let found: ReturnType<typeof readScopePackageJson>;

  // The digest comes before the parse: an edit in between leaves older bytes hashed, so the manifest is stale at the next start, never fresh.
  try {
    nearer.set(file, fileDigest(readFileSync(file)));
  } catch {
    // Unreadable stays `undefined`; the read below names why.
  }

  try {
    found = readScopePackageJson(file);
  } catch (cause) {
    if ('code' in (cause as object)) throw unreadable(cause, file);

    throw new DiscoveryError(
      `Cannot inject ${where}: Node refuses ${shownIn(pkg, file, limit)}, the package.json nearest the importing file: ${printable((cause as Error).message)}.`,
    );
  }

  if (found.selfName === packageName && Object.hasOwn(found.json, 'exports') && hasExports(found.json)) {
    throw new DiscoveryError(
      `Cannot inject ${where}: ${shownIn(pkg, file, limit)}, the package.json nearest the importing file, names the package ${shownName(packageName)} and has "exports", so Node resolves the import through it; discovery does not follow a second "exports" in a package.`,
    );
  }

  return { self: false, importer };
}

/** Resolves a constructor parameter type, as written in `location.file`, to a public runtime export. */
function resolveDependency(type: string, location: Location, pkg: FoundPackage, context: ResolveContext): PublicRef {
  const { reader, conditions, where } = context;
  const [root, member] = type.split('.');
  const file = reader.read(location.file, pkg);

  let declared: Location | undefined;
  let home: FoundPackage = pkg;

  if (file.values.has(root!) && !member) {
    declared = { file: location.file, name: root! };
  } else {
    const imported = file.imports.get(root!);

    if (!imported) throw new DiscoveryError(`Cannot inject ${where}: ${shownType(root)} is not imported or declared.`);
    if (imported.typeOnly) {
      throw new DiscoveryError(
        `Cannot inject ${where}: ${shownType(root)} is imported with "import type" — it has no runtime value.`,
      );
    }

    const name = imported.imported === '*' ? member : imported.imported;

    if (!name) throw new DiscoveryError(`Cannot inject ${where}: a namespace itself cannot be injected.`);

    if (imported.from.startsWith('.')) {
      const target = reader.relativeTarget(location.file, imported.from, pkg);

      declared = target ? reader.read(target, pkg).exports.get(name) : undefined;
    } else {
      // Node imports a built-in module for this specifier before it looks at any package, a listed one of that name included. Only
      // Node's own names pass `isBuiltin`, so the specifier is no foreign text in the message.
      if (isBuiltin(imported.from)) {
        throw new DiscoveryError(
          `Cannot inject ${where}: Node imports "${imported.from}" as its built-in module, not as a package, so discovery does not bind it.`,
        );
      }

      const { name: packageName, subpath } = splitSpecifier(imported.from);
      const { self, importer } = selfReference(packageName, context.script, pkg, where, context.nearer, context.bound.limit);
      // Security invariant: discovery resolves only what the owner declares: it lists the package in `dependencies`,
      // `optionalDependencies` or `peerDependencies` (a dev link or a hoisted neighbour is not there in an install), or the package
      // is the owner itself. A peer of a workspace owner comes from the app, of an installed owner from beside it: a workspace owner's
      // own node_modules also links its dev copy. Node may load another copy for the owner; the app's is bound all the same, and the
      // start warns where it derived the list. Node's lookup inside the owner ends at the first folder of the name, the root's
      // `node_modules` included (not for a peer of a workspace owner). That folder may be the owner itself (identity: its real path,
      // decided before anything is read) or a copy, which is read strictly only when the owner lists the name. Beyond the owner,
      // `lookupPackage` ends at the first folder of the name too; one without a package.json, or one that cannot be read, refuses the
      // class. A name the owner does not list is refused without a lookup, unless it is the owner's own name (as `name` or as Node reads
      // it), which the lookup may find.
      const listed = listsAtRunTime(pkg, packageName);
      const unlisted = () =>
        new DiscoveryError(
          `Cannot inject ${where}: ${pkg.name} does not list ${shownName(packageName)} in "dependencies", "peerDependencies" or "optionalDependencies" of its package.json, so discovery does not load it.`,
        );

      if (!self && !listed && packageName !== pkg.name && packageName !== pkg.selfName) throw unlisted();

      if (!self) {
        const peerOnly =
          Object.hasOwn(ownRecord(pkg.json, 'peerDependencies'), packageName) &&
          !Object.hasOwn(ownRecord(pkg.json, 'dependencies'), packageName) &&
          !Object.hasOwn(ownRecord(pkg.json, 'optionalDependencies'), packageName);
        const { limit } = context.bound;
        const installed = installedPackage(limit, pkg.dir);
        let found: FoundPackage | undefined;
        let near: { readonly dir: string; readonly at: string } | undefined;

        try {
          near = nodeModulesWithin(packageName, importer, pkg.dir, { withStop: !(peerOnly && !installed), bound: context.bound });
        } catch (cause) {
          const { code, dir } = cause as { code?: string; dir: string };

          throw new DiscoveryError(
            `Cannot inject ${where}: ${shownIn(pkg, dir, context.bound.limit)}, a folder Node looks the package up in, cannot be read (${printable(code ?? 'unknown')}).`,
          );
        }

        if (near !== undefined) {
          // Node takes the first `node_modules/<name>` that is a folder, and discovery follows it or refuses; it never goes on to look further.
          if (near.dir === pkg.dir) {
            found = pkg;
          } else if (!listed) {
            throw unlisted();
          } else {
            let hasPackageJson: boolean;

            try {
              hasPackageJson = isFile(join(near.dir, 'package.json'));
            } catch (cause) {
              throw new DiscoveryError(
                `Cannot inject ${where}: ${shownIn(pkg, join(near.at, 'package.json'), limit)} cannot be read (${printable((cause as { code?: string }).code ?? 'unknown')}).`,
              );
            }

            if (!hasPackageJson) {
              throw new DiscoveryError(
                `Cannot inject ${where}: Node uses ${shownIn(pkg, near.at, limit)} for ${shownName(packageName)}, which has no package.json; discovery does not follow it.`,
              );
            }

            try {
              found = readPackageAt(packageName, near.dir, shownIn(pkg, join(near.at, 'package.json'), limit));
            } catch (cause) {
              throw refusedWhileInjecting(cause, where, context);
            }
          }
        } else {
          let looked;

          try {
            // The lookup reads what it finds. A copy the owner does not list is not the owner's to have read: whatever it holds (Node never
            // loads it), the answer is that the owner does not list it, never a start error about its file.
            looked = lookupPackage(packageName, peerOnly && !installed ? context.bound.app : pkg.dir, context.bound);
          } catch (cause) {
            if (listed) throw refusedWhileInjecting(cause, where, context);
            throw unlisted();
          }

          const { stopped, above, outside, installedAt, shadowed } = looked;

          if (shadowed) {
            if (!listed) throw unlisted();

            const folder = shownFolder(context.bound, shadowed.at);

            throw new DiscoveryError(
              shadowed.code === undefined
                ? `Cannot inject ${where}: Node uses ${folder} for ${shownName(packageName)}, which has no package.json; discovery does not follow it.`
                : `Cannot inject ${where}: ${folder}, a folder Node looks the package up in, cannot be read (${printable(shadowed.code)}).`,
            );
          }

          found = looked.found;
          if (!found) {
            const why = stopped
              ? `is not found: the lookup stopped at ${shownFolder(context.bound, stopped.at)}, ${distrustReason(stopped.because)}`
              : above && outside
                ? `is not installed where ${pkg.name} is installed (${shownFolder(context.bound, installedAt!)}); a package linked from outside the workspace is looked up only there`
                : above
                  ? `is not installed in the app's workspace (${fromApp(context.bound.app, context.bound.limit)})`
                  : 'is not installed';

            throw new DiscoveryError(`Cannot inject ${where}: package ${shownName(packageName)} ${why}.`);
          }
        }

        if (found.dir !== pkg.dir) {
          if (!listed) throw unlisted();

          const untrusted = untrustedPackageFolder(found.dir, context.bound);

          if (untrusted) {
            throw new DiscoveryError(
              `Cannot inject ${where}: ${shownName(packageName)} lies in ${shownFolder(context.bound, untrusted.at)}, ${distrustReason(untrusted.because)}, so discovery does not bind a class to it.`,
            );
          }

          context.reached.set(found.dir, found);
          home = found;
        }

        if (peerOnly && !installed) {
          const from = relative(context.bound.app, importer);
          const to = relative(context.bound.app, found.dir);

          // Another drive on Windows has no relative path, and the manifest holds no absolute one.
          if (!isAbsolute(from) && !isAbsolute(to))
            context.peer({ name: packageName, from: from.split(sep).join('/'), to: to.split(sep).join('/') });
        }
      }

      let js: string | undefined;
      let types: string | undefined;

      try {
        js = jsEntryOf(home, subpath, conditions, context.questions);
        types = js && typesEntryOf(home, subpath, js);
      } catch (cause) {
        // A subpath whose target discovery does not take: the class is not bound, and the start goes on.
        throw refusedWhileInjecting(cause, where, context);
      }

      declared = types ? reader.read(types, home).exports.get(name) : undefined;
    }
  }

  if (!declared || !reader.read(declared.file, home).values.has(declared.name)) {
    throw new DiscoveryError(
      `Cannot inject ${where}: ${shownType(type)} is only a type — the package needs to export a token for it.`,
    );
  }

  if (!hasExports(home.json)) {
    const refused = mainRefusal(home, jsEntryOf(home, '.', conditions));

    if (refused) throw new DiscoveryError(`Cannot inject ${where}: ${refused}`);
  }

  let ref: PublicRef | undefined;

  try {
    ref = publicRef(home, declared, reader, conditions, context.questions);
  } catch (cause) {
    throw refusedWhileInjecting(cause, where, context);
  }

  if (!ref) {
    throw new DiscoveryError(
      `Cannot inject ${where}: ${shownType(type)} is not exported by ${home.name}, so it cannot be imported from outside.`,
    );
  }

  context.found(home, declared, ref);

  return ref;
}

/**
 * What a subpath whose target discovery does not take, or a package.json Node refuses to load, means for an injected class: it cannot be
 * bound, and the start goes on. Any other error stays as it is. A package whose package.json Node refuses is not imported.
 */
function refusedWhileInjecting(cause: unknown, where: string, context: ResolveContext): unknown {
  if (cause instanceof PackageRefusal) {
    const { name, file, reason, digest, shown } = cause.details;

    // The package is not read again once it is refused, and resolution may have found it where the walk did not: its file is watched here, so a repair is noticed.
    context.nearer.set(file, digest);

    // The manifest holds no absolute path: the file is named from the app, as the neighbouring messages name a folder.
    return new DiscoveryError(
      `Cannot inject ${where}: ${withoutCode(refusalMessage(name, file, reason, shown ?? shownFolder(context.bound, file)))}`,
    );
  }

  if (cause instanceof SubpathRefusal || isExportsRefusal(cause)) {
    return new DiscoveryError(`Cannot inject ${where}: ${withoutCode(cause.message)}`);
  }

  return cause;
}

/** Finds the public subpath + export name under which a declaration is importable. */
function publicRef(
  pkg: PackageInfo,
  declared: Location,
  reader: DeclarationReader,
  conditions: readonly string[],
  questions?: NodeQuestions,
): PublicRef | undefined {
  for (const subpath of exportedSubpaths(pkg)) {
    const entries = searchedEntries(pkg, subpath, conditions, questions);

    if (!entries) continue;
    const { js, types } = entries;

    for (const [exportName, location] of reader.read(types, pkg).exports) {
      if (location.file === declared.file && location.name === declared.name) {
        return { url: pathToFileURL(js).href, exportName, entry: entries };
      }
    }
  }

  return undefined;
}

// ---------------------------------------------------------------------------
// Freshness & loading
// ---------------------------------------------------------------------------

/** Node's own conditions: they stay out of the manifest's file name. */
const NODE_CONDITIONS = new Set(['node', 'import', 'module-sync', 'node-addons', 'default', 'require']);
/** What happens when `.marmeon/` cannot be written: a read-only image, a locked-down directory. */
const UNWRITABLE = new Set(['EACCES', 'EPERM', 'EROFS']);

/**
 * Changes whenever installed dependencies or resolution conditions change. The {@link FLAG_CONDITIONS} always count: a manifest made
 * without a flag stays fresh under it, because a start under such a flag cannot generate one (the parser needs what the flag removes).
 * Where the flags change the resolution, the manifest keeps it in `variants`.
 */
export function manifestHash(root: string, conditions: readonly string[]): string {
  // Resolution depends on the *set* of conditions, not their order or repetition.
  const hash = createHash('sha256')
    .update(MANIFEST_VERSION)
    .update(
      [...new Set([...conditions.filter((condition) => !FLAG_CONDITIONS.has(condition)), ...FLAG_CONDITIONS])].sort().join('\0'),
    );

  hash.update(readFileSync(join(root, 'package.json')));
  // The same rule as the way up to the workspace: a lockfile above the last trusted folder counts as absent, and so does one that is no regular file.
  const app = realRoot(root);
  const { limit, refused } = workspaceLookup(root);
  const lockfile = findLockfile(app, LOCKFILES);

  hash.update(lockfile !== undefined && isFileAfterLinks(lockfile) ? readFileSync(lockfile) : 'no lockfile');
  // The boundary the package lookup uses: a marker added, moved or removed changes which packages are in reach, though neither package.json
  // nor the lockfile did, and so does the folder the way up ends below. Relative to the app, so a copy of the app at another path hashes alike.
  hash
    .update('\0')
    .update(relative(app, limit))
    .update('\0')
    .update(refused === undefined ? '' : relative(app, refused.at))
    // The reason too: a folder that was open and is now owned by another user reads differently in the warnings the manifest keeps. A
    // copy of the app hashes alike only where its way up is refused at the same folder for the same reason, a foreign owner's user id included.
    .update('\0')
    .update(refused === undefined ? '' : JSON.stringify(refused.because));
  // Not hashed here: `folders` and `slots` in the manifest hold the folders the lookup judged and looked at, and `foldersHash` and `slotStates` are checked against them at every start (`foldersFresh`, `slotsFresh`).

  return hash.digest('hex').slice(0, 16);
}

/** The real path of the app, the base of `sources`: two spellings of one app (a link, the real path) list the same entries. */
function realRoot(root: string): string {
  try {
    return realpathSync.native(root);
  } catch {
    return root;
  }
}

/** Whether `path` is a regular file itself: no FIFO or device that a read could block on, and no link. */
function isRegularFile(path: string): boolean {
  try {
    return lstatSync(path).isFile();
  } catch {
    return false;
  }
}

/** Whether `path` is a regular file once links are followed (a lockfile may be a link): a FIFO or device at the target is refused. */
function isFileAfterLinks(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/**
 * Whether `dir` declares a workspace: a `pnpm-workspace.yaml`, or `workspaces` in its `package.json` (a list, or an object with
 * `packages`). The package.json is read as a package manager reads it, not as Node does: a byte order mark or bytes that are not UTF-8
 * do not hide `workspaces`.
 */
function declaresWorkspace(dir: string): boolean {
  if (isRegularFile(join(dir, 'pnpm-workspace.yaml'))) return true;
  const file = join(dir, 'package.json');

  if (!isRegularFile(file)) return false;
  try {
    const { workspaces } = JSON.parse(lenientPackageJsonText(readFileSync(file))) as { workspaces?: unknown };

    if (Array.isArray(workspaces)) return true;

    return (
      typeof workspaces === 'object' && workspaces !== null && Array.isArray((workspaces as { packages?: unknown }).packages)
    );
  } catch {
    return false;
  }
}

/** Whether `dir` holds a lockfile. */
function hasLockfile(dir: string): boolean {
  return LOCKFILES.some((name) => existsSync(join(dir, name)));
}

/**
 * The app's workspace: the way up from the app ends at the first folder that declares a workspace (a `pnpm-workspace.yaml`, or a
 * `package.json` with `workspaces`) or holds a lockfile, whichever comes first; an app with a lockfile of its own is its own root. Without
 * either, the app folder. The way up ends below the first folder that others can write to or another user (neither the user of the
 * process, root nor the owner of the app) owns: what it holds is no one's to trust. A real path, like the directories of the packages.
 */
export function workspaceRoot(root: string): string {
  return workspaceLookup(root).limit;
}

/** {@link workspaceRoot}, and the refused folder when the app has no workspace marker or lockfile below it (the limit shrank to the app there). */
function workspaceLookup(root: string): { limit: string; refused?: { at: string; because: Distrust } } {
  const app = realRoot(root);
  const { top, refused } = trustedWay(app);

  for (let dir = app; ; dir = dirname(dir)) {
    if (declaresWorkspace(dir) || hasLockfile(dir)) return { limit: dir };
    if (dir === top) return refused ? { limit: app, refused } : { limit: app };
  }
}

/** Whether `file` is a `package.json` that lies in `boundary` by its path and its real path, outside `node_modules`: no link leads out. */
function isWorkspaceFile(boundary: string, file: string): boolean {
  if (basename(file) !== 'package.json') return false;
  try {
    return entryInside(boundary, file);
  } catch {
    return false;
  }
}

/**
 * The `sources` and `sourcesHash` of a manifest: the packages of the walk that lie in the app's workspace, hashed from the bytes the walk
 * parsed; then the package.json files nearer than a package root that `selfReference` looked at (some absent), hashed from the bytes it read,
 * and those reached through a link it cannot watch, listed with `LINK_DIGEST` although they may lead out of the workspace.
 */
function workspaceSources(
  root: string,
  visited: readonly FoundPackage[],
  nearer: ReadonlyMap<string, string | undefined>,
): Pick<Manifest, 'sources' | 'sourcesHash'> {
  const sources: string[] = [];

  // No package reached, nothing to place; the workspace is not searched again here.
  if (visited.length === 0) return { sources, sourcesHash: combineDigests([]) };
  const boundary = workspaceRoot(root);
  const base = realRoot(root);
  const digests: (string | undefined)[] = [];

  for (const pkg of visited) {
    const file = join(pkg.dir, 'package.json');

    if (!isWorkspaceFile(boundary, file)) continue;
    sources.push(relative(base, file).split(sep).join('/'));
    digests.push(pkg.digest);
  }

  // The package.json files nearer than a package root that a self reference was decided by, or found missing: edited, added or removed, the
  // decision may differ. One reached through a link discovery cannot watch is listed even outside the workspace, so the start looks again.
  for (const [file, digest] of nearer) {
    if (digest !== LINK_DIGEST && !isWorkspaceFile(boundary, file)) continue;
    const entry = relative(base, file).split(sep).join('/');

    if (sources.includes(entry)) continue;
    sources.push(entry);
    digests.push(digest);
  }

  return { sources, sourcesHash: combineDigests(digests) };
}

/**
 * Changes whenever one of the listed `package.json` files does. `undefined` when an entry is not what generation writes — not a string,
 * not a `package.json`, or leading out of the workspace: such an entry is never read, and the manifest counts as stale. Generation itself
 * lists a nearer package.json reached through a link that dangles or leads out of the workspace, so the manifest is stale at every start
 * until the link is fixed.
 */
function currentSourcesHash(root: string, sources: unknown): string | undefined {
  if (!Array.isArray(sources)) return undefined;
  // Nothing listed: nothing to read. At boot, an app whose manifest lists no workspace package does not search for the workspace again.
  if (sources.length === 0) return combineDigests([]);
  const boundary = workspaceRoot(root);
  const base = realRoot(root);
  const digests: (string | undefined)[] = [];

  for (const entry of sources) {
    if (typeof entry !== 'string') return undefined;
    const file = resolvePath(base, entry);

    if (!isWorkspaceFile(boundary, file)) return undefined;
    try {
      digests.push(fileDigest(readFileSync(file)));
    } catch {
      digests.push(undefined);
    }
  }

  return combineDigests(digests);
}

function sourcesFresh(root: string, manifest: Pick<Manifest, 'sources' | 'sourcesHash'>): boolean {
  const current = currentSourcesHash(root, manifest.sources);

  return current !== undefined && current === manifest.sourcesHash;
}

/** The `folders` and `foldersHash` of a manifest: what the package lookup judged, with the verdicts it used. */
function judgedFolders(
  root: string,
  judged: ReadonlyMap<string, Distrust | undefined>,
): Pick<Manifest, 'folders' | 'foldersHash'> {
  const base = realRoot(root);
  const folders: string[] = [];
  const verdicts: (Distrust | undefined)[] = [];

  for (const [dir, verdict] of judged) {
    folders.push(relative(base, dir).split(sep).join('/'));
    verdicts.push(verdict);
  }

  return { folders, foldersHash: verdictsHash(verdicts) };
}

/** The `slots` and `slotStates` of a manifest: every folder `node_modules/<name>` a lookup looked at in the workspace, with what it saw. */
function probedSlots(root: string, slots: ReadonlyMap<string, string>): Pick<Manifest, 'slots' | 'slotStates'> {
  const base = realRoot(root);

  return {
    slots: [...slots.keys()].map((at) => relative(base, at).split(sep).join('/')),
    slotStates: [...slots.values()],
  };
}

/** Whether a recorded state of a slot is a package: a real folder that held a package.json, which is the state a vanished folder may leave. */
function heldPackage(state: string): boolean {
  return state.endsWith(' package.json') && !state.endsWith(' no package.json');
}

/**
 * Whether the manifest binds a class to something inside one of `folders`: a module an injection list names as the home of a dependency, a
 * package folder it watches or a mail-view folder. A folder that held such a package and is gone leaves the manifest bound to it, while Node
 * may now load another copy. A module that only registers the gone package (a development dependency) is not bound this way: the app finds
 * it missing when it imports it, and discovers again then.
 */
function bindsInside(root: string, manifest: Manifest, folders: readonly string[]): boolean {
  const base = realRoot(root);
  const inside = (path: string) => folders.some((folder) => path === folder || isInside(folder, path));
  const dirs = (list: unknown): string[] =>
    Array.isArray(list) ? list.flatMap((entry: { dir?: unknown }) => (typeof entry?.dir === 'string' ? [entry.dir] : [])) : [];
  const bound = new Set<unknown>();

  if (!Array.isArray(manifest.injections) || !Array.isArray(manifest.modules)) return true;
  for (const injection of manifest.injections as readonly { inject?: unknown }[]) {
    if (!Array.isArray(injection?.inject)) continue;
    for (const ref of injection.inject as unknown[]) if (Array.isArray(ref)) bound.add(ref[0]);
  }

  return (
    [...bound].some((index) => {
      const module: unknown = typeof index === 'number' ? manifest.modules[index] : undefined;

      return typeof module !== 'string' || inside(resolvePath(root, module)) || inside(resolvePath(base, module));
    }) || [...dirs(manifest.mailViews), ...dirs(manifest.watched)].some((dir) => inside(resolvePath(base, dir)))
  );
}

/** Whether every `peers` of the injections is what generation writes; such a list that is not makes the manifest stale. */
function peersFresh(manifest: Manifest): boolean {
  if (!Array.isArray(manifest.injections)) return false;

  return (manifest.injections as readonly unknown[]).every((entry) => {
    const peers = (entry as { peers?: unknown } | null)?.peers;

    return (
      peers === undefined ||
      (Array.isArray(peers) &&
        peers.every((peer: unknown) => {
          const { name, from, to } = (peer ?? {}) as Partial<PeerBinding>;

          return typeof name === 'string' && typeof from === 'string' && typeof to === 'string';
        }))
    );
  });
}

/**
 * The first folder `node_modules/<name>` on Node's way up from `from`: where it is and its real path; `'unknown'` when it cannot be
 * looked into, `undefined` when there is none. Neither the workspace limit nor distrust ends the way: the folder is only compared, never
 * read or bound. A folder that cannot be looked into says nothing: after a production install the way may go up to the root of the file
 * system, and an unreadable folder there would warn in a healthy app. A folder with neither a package.json nor an `index.js` is passed
 * over: `require` goes on behind it, and an `import` of the bare name fails there. An `import` of a subpath loads a file from such a
 * folder; that copy goes unreported.
 */
function nodeCopy(name: string, from: string): { at: string; real: string } | 'unknown' | undefined {
  for (let dir = from; ; dir = dirname(dir)) {
    const slot = nodeModulesSlot(dir, name);

    if (slot.kind === 'shadowed' && slot.code !== undefined) return 'unknown';
    if (slot.kind !== 'none') {
      const at = slot.kind === 'package' ? dirname(slot.file) : slot.at;

      try {
        if (slot.kind === 'package' || isFile(join(at, 'index.js'))) return { at, real: realpathSync.native(at) };
      } catch {
        return 'unknown';
      }
    }

    if (dirname(dir) === dir) return undefined;
  }
}

/**
 * Whether what the lookup sees at every folder in `slots` is what it saw. A folder that held a package and is gone counts as unchanged,
 * unless the manifest binds a class to something in it or Node now finds another copy further out; a folder that cannot be looked at is not gone. False when `slots` or `slotStates` is not what
 * generation writes, or an entry leads out of the workspace's own folders by its path (a link is not resolved for this check): such a
 * manifest counts as stale, and nothing is looked at for that entry.
 */
function slotsFresh(root: string, manifest: Manifest): boolean {
  const { slots, slotStates } = manifest as { slots: unknown; slotStates: unknown };

  if (!Array.isArray(slots) || !Array.isArray(slotStates) || slots.length !== slotStates.length) return false;
  if (slots.length === 0) return true;
  const boundary = workspaceRoot(root);
  const base = realRoot(root);

  return slots.every((entry: unknown, index) => {
    const recorded: unknown = slotStates[index];

    if (typeof entry !== 'string' || typeof recorded !== 'string') return false;
    const holder = slotHolder(entry);

    if (holder === undefined || !belongsTo(boundary, resolvePath(base, holder))) return false;
    const at = resolvePath(base, entry);
    const state = slotState(at, base);

    if (state === recorded) return true;
    if (state !== 'none' || !heldPackage(recorded)) return false;

    return (
      !bindsInside(root, manifest, [at, resolvePath(base, recorded.slice(0, -' package.json'.length))]) &&
      !nodeFindsFurtherOut(boundary, resolvePath(base, holder), slotName(entry))
    );
  });
}

/** The package name at the end of a slot entry `<holder>/node_modules/<name>`. */
function slotName(entry: string): string {
  const parts = entry.split('/');
  const last = parts[parts.length - 1]!;
  const scope = parts[parts.length - 2];

  return scope?.startsWith('@') === true ? `${scope}/${last}` : last;
}

/**
 * Whether a folder `node_modules/<name>` now exists (or cannot be looked at) in a folder above `holder`, up to `boundary`: where the
 * nearer folder is gone, Node takes that one, and the lookup that wrote the manifest stopped at the nearer folder and never saw it.
 */
function nodeFindsFurtherOut(boundary: string, holder: string, name: string): boolean {
  for (let dir = holder; dir !== boundary && dirname(dir) !== dir;) {
    dir = dirname(dir);
    if (!belongsTo(boundary, dir)) return false;
    if (slotState(join(dir, 'node_modules', name), dir) !== 'none') return true;
  }

  return false;
}

function verdictsHash(verdicts: readonly (Distrust | undefined)[]): string {
  return createHash('sha256')
    .update(JSON.stringify(verdicts.map((verdict) => verdict ?? null)))
    .digest('hex')
    .slice(0, 16);
}

/** The verdicts for `folders` now. `undefined` when `folders` is not what generation writes: such a manifest counts as stale. */
function currentFoldersHash(root: string, folders: unknown): string | undefined {
  if (!Array.isArray(folders)) return undefined;
  const base = realRoot(root);
  const owner = appOwner(base);
  const verdicts: (Distrust | undefined)[] = [];

  for (const entry of folders) {
    if (typeof entry !== 'string') return undefined;
    verdicts.push(distrust(resolvePath(base, entry), owner));
  }

  return verdictsHash(verdicts);
}

/** Whether every listed package that runs from its sources and declares `mailViews` still has the `package.json` it had; one that cannot be read counts as changed. {@link watchedFresh} covers those that declare none. */
function mailViewsFresh(root: string, manifest: Manifest): boolean {
  const app = realRoot(root);

  return manifest.mailViews.every((entry) => {
    try {
      return (
        typeof entry.digest === 'string' &&
        fileDigest(readFileSync(join(app, ...entry.dir.split('/'), 'package.json'))) === entry.digest
      );
    } catch {
      return false;
    }
  });
}

/** Whether every watched package still has the `package.json` it had; a malformed entry, or one that cannot be read, counts as changed. */
function watchedFresh(root: string, manifest: Manifest): boolean {
  if (!Array.isArray(manifest.watched)) return false;
  const app = realRoot(root);

  return manifest.watched.every((entry: unknown) => {
    try {
      const { dir, digest } = entry as Partial<WatchedPackage>;

      return (
        typeof dir === 'string' &&
        typeof digest === 'string' &&
        fileDigest(readFileSync(join(app, ...dir.split('/'), 'package.json'))) === digest
      );
    } catch {
      return false;
    }
  });
}

function foldersFresh(root: string, manifest: Manifest): boolean {
  const current = currentFoldersHash(root, manifest.folders);

  return current !== undefined && current === manifest.foldersHash;
}

/**
 * Whether Node still answers for every entry in `asked` as it did: with its file, or, for one taken as written, with the same
 * other answer (none for an entry without a specifier) and still under a config file. Anything else, a broken entry or other `conditions`
 * than this process's included, leaves the manifest stale.
 */
function askedFresh(root: string, manifest: Manifest, conditions: readonly string[]): boolean {
  const asked: unknown = manifest.asked;

  if (!Array.isArray(asked)) return false;
  if (asked.length === 0) return true;
  if (!sameConditions(conditions, runtimeConditions())) return false;
  const app = realRoot(root);

  return asked.every((entry: unknown) => {
    const { from, specifier, file, answer } = (entry ?? {}) as Record<string, unknown>;

    if (typeof from !== 'string' || typeof file !== 'string') return false;
    if (specifier !== undefined && typeof specifier !== 'string') return false;
    const said = specifier === undefined ? undefined : askNode(specifier, resolvePath(app, from));

    if (answer !== undefined) return readsConfigFile(process.execArgv) && answerMark(said) === answer;

    return said !== undefined && 'url' in said && said.url === pathToFileURL(resolvePath(app, file)).href;
  });
}

/** The digest of one file's bytes, as {@link combineDigests} takes it. */
export function fileDigest(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** SHA-256 (16 hex digits) over the digests of the files in order; a fixed marker stands for a missing one. */
export function combineDigests(digests: readonly (string | undefined)[]): string {
  const hash = createHash('sha256');

  for (const digest of digests) hash.update(digest ?? 'missing').update('\0');

  return hash.digest('hex').slice(0, 16);
}

/**
 * The manifest of one set of conditions: `.marmeon/manifest.json` with Node's own (published packages, production),
 * `.marmeon/manifest.source.json` with `@marmeon/source` (the monorepo), `manifest.<conditions>.json` for any other set.
 */
export function manifestPath(root: string, conditions: readonly string[] = runtimeConditions()): string {
  // `@marmeon/source` reads as `source`; Vitest adds `development`: `manifest.development+source.json`.
  const own = [...new Set(conditions.filter((condition) => !NODE_CONDITIONS.has(condition)))].map((condition) =>
    condition === '@marmeon/source' ? 'source' : condition.replace(/[^\w.-]+/g, '_'),
  );

  return join(root, '.marmeon', own.length === 0 ? 'manifest.json' : `manifest.${own.sort().join('+')}.json`);
}

/** Writes the manifest of the given (or this process's) conditions — what `marmeon discover` and `marmeon build` run. */
export function writeManifest(options: DiscoverOptions): DiscoverySummary & { readonly path: string } {
  const conditions = options.conditions ?? runtimeConditions();
  const result = regenerate({ ...options, conditions });

  if (result.unwritable) throw result.unwritable;

  return { ...result.summary, path: manifestPath(options.root, conditions) };
}

/**
 * Generates and writes the manifest atomically: a temporary file renamed into place.
 * Several processes may regenerate at once (the dev server, `marmeon` commands, test
 * workers) — a reader must never see a half-written file. A directory that cannot be
 * written is no failure here: the manifest is returned with the error.
 */
function regenerate(options: DiscoverOptions): {
  manifest: Manifest;
  summary: DiscoverySummary;
  unwritable?: NodeJS.ErrnoException;
} {
  const conditions = options.conditions ?? runtimeConditions();
  const result = generateManifest({ ...options, conditions });
  const path = manifestPath(options.root, conditions);
  const refused = unsafeGeneratedPath(options.root, path);

  if (refused !== undefined) throw new ConfigError(refused);
  const temporary = `${path}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;

  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(temporary, `${JSON.stringify(result.manifest, null, 2)}\n`);
    renameSync(temporary, path);
  } catch (error) {
    if (!UNWRITABLE.has((error as NodeJS.ErrnoException).code ?? '')) throw error;
    rmSync(temporary, { force: true });

    return { ...result, unwritable: error as NodeJS.ErrnoException };
  }

  return result;
}

export interface DiscoveredPackages {
  /** Service provider classes of discovered packages, dependencies first. */
  readonly providers: readonly (new (...args: any[]) => unknown)[];
  readonly packages: readonly string[];
  /** Whether the manifest was (re)generated during this call. */
  readonly regenerated: boolean;
  /**
   * One line per notice: an out-of-date manifest that cannot be written (the packages were discovered in memory: run `marmeon build` or
   * `marmeon discover` where it can write, e.g. in the image's build stage), and, once per process, why a start took the lists of other
   * conditions, each package whose dependency is installed but out of reach of discovery, and each injected peer of which Node finds
   * another copy. The app logs it.
   */
  readonly warning?: string;
}

/** Whether `conditions` hold every one of {@link FLAG_CONDITIONS}. */
function lacksNoFlag(conditions: readonly string[]): boolean {
  return [...FLAG_CONDITIONS].every((condition) => conditions.includes(condition));
}

/**
 * The part of `manifest` for a start under `conditions`: its variant when one holds their key (`picked`), else the manifest itself, with
 * `failed` when the variant could not be listed. `undefined`, the manifest is stale: for malformed `variants`, and for a variant only the
 * parser kept from being listed, in a process that can load it.
 */
function viewFor(
  manifest: Manifest,
  conditions: readonly string[],
): { view: Manifest; failed?: string; picked?: true } | undefined {
  const variants: unknown = manifest.variants;
  const wellFormed = (entry: unknown) => {
    const variant = (entry ?? {}) as Record<string, unknown>;

    if (!Array.isArray(variant.conditions)) return false;
    if (variant.failed !== undefined) return typeof variant.failed === 'string';

    // A key a variant lacks would be taken from the main lists, which belong to other conditions.
    return (
      ['modules', 'injections', 'providers', 'sources', 'folders', 'slots', 'slotStates', 'asked'].every((key) =>
        Array.isArray(variant[key]),
      ) && ['sourcesHash', 'foldersHash'].every((key) => typeof variant[key] === 'string')
    );
  };

  if (!Array.isArray(variants) || !variants.every(wellFormed)) return undefined;
  const key = flagKey(conditions);
  const variant = (variants as ManifestVariant[]).find((entry) => entry.conditions.includes(key));

  if (!variant) return { view: manifest };
  if ('failed' in variant) {
    return variant.unparsed === true && lacksNoFlag(runtimeConditions()) ? undefined : { view: manifest, failed: variant.failed };
  }

  const { conditions: _keys, ...resolution } = variant;

  return { view: { ...manifest, ...resolution }, picked: true };
}

/** Why a start takes the main lists: its variant is not listed or does not work. */
function unlistedReason(conditions: readonly string[], failed: string): string {
  const lacks = [...FLAG_CONDITIONS].filter((condition) => !conditions.includes(condition)).map((name) => `"${name}"`);
  const start =
    lacks.length === 0
      ? 'The manifest was written without a condition this process has'
      : lacks.length === 1
        ? `This process lacks the condition ${lacks[0]} (a Node flag removes it)`
        : `This process lacks the conditions ${lacks.join(' and ')} (Node flags remove them)`;

  return printable(`${start}, and discovery cannot use the files Node loads here: ${failed}`);
}

/** The line for a start that takes the main lists. */
function unlistedWarning(conditions: readonly string[], failed: string): string {
  return `${unlistedReason(conditions, failed)} The app therefore starts every package with the files listed for other conditions. A class of a package whose files differ may then exist twice, so injecting it or "instanceof" fails.`;
}

/**
 * The variants a start of this process could not take, by manifest path: the lists it tried, as text, and why. A later start does not
 * try them again: lists written onto a class they share with the main ones would hide what is missing.
 */
const rejected = new Map<string, { readonly lists: string; readonly reason: string }>();

/** `cause` with why the start had taken the main lists, which would else be lost with the start. */
function afterFallback(cause: unknown, why: string): Error {
  const { code, message } = (cause ?? {}) as NodeJS.ErrnoException;

  return Object.assign(new Error(`${message ?? String(cause)}\n${why}`, { cause }), code === undefined ? {} : { code });
}

/** An error code or class name as a message may repeat it. */
function shownKind(kind: unknown): string {
  return typeof kind === 'string' && SHOWN_KEY.test(kind) ? kind : 'unknown error';
}

/**
 * Why a start cannot take the variant `view`, whose modules are `imports`: a file does not load, or a class is not there. `undefined`
 * when it can, and where today's rules come first: a module the test's importer loaded (`routed`), and a package that is gone in a
 * process that can generate. Writes nothing onto a class.
 */
async function variantProblem(
  view: Manifest,
  conditions: readonly string[],
  imports: readonly Promise<Record<string, any>>[],
  routed: readonly boolean[],
  shown: (module: number) => string,
): Promise<string | undefined> {
  const settled = await Promise.allSettled(imports);
  const modules: Record<string, any>[] = [];

  for (const [index, result] of settled.entries()) {
    if (result.status === 'fulfilled') {
      modules.push(result.value);
      continue;
    }

    const { code, name } = (result.reason ?? {}) as NodeJS.ErrnoException;

    if (routed[index] || (code === 'ERR_MODULE_NOT_FOUND' && lacksNoFlag(conditions))) return undefined;

    return `${shown(index)} did not load (${shownKind(code ?? name)}).`;
  }

  const value = ([module, name]: ExportRef): unknown => modules[module]![name];
  const problem = ([module, name]: ExportRef, usable: (found: unknown) => boolean) => {
    const found = value([module, name]);

    if (routed[module] || usable(found)) return undefined;

    return found === undefined
      ? `${shown(module)} has no export ${shownExport(name)}.`
      : `${shown(module)} exports ${shownExport(name)}, which is no class.`;
  };
  const isTarget = (found: unknown) => typeof found === 'function' || (typeof found === 'object' && found !== null);
  const checks = [
    ...view.providers.map((ref) => () => problem(ref, isConstructor)),
    ...view.injections.map((entry) => () => {
      const missing = problem(entry.class, isTarget);

      // An own list wins over the manifest's, so nothing it names is needed.
      if (missing !== undefined || !('inject' in entry) || Object.hasOwn((value(entry.class) ?? {}) as object, 'inject')) {
        return missing;
      }

      return entry.inject.map((ref) => problem(ref, (found) => found !== undefined)).find((found) => found !== undefined);
    }),
  ];

  for (const check of checks) {
    const found = check();

    if (found !== undefined) return found;
  }

  return undefined;
}

/** Manifest files a warning was given for — once per process, not once per app (tests boot many). */
const warned = new Set<string>();
/** Manifest files the packages left out of the lookup were reported for: once per process too. */
const warnedDropped = new Set<string>();
/** Manifest files a variant that was not taken was reported for: once per process too. */
const warnedFailed = new Set<string>();
/** Manifest files the second copies of a peer were reported for. */
const warnedPeers = new Set<string>();

/**
 * Loads the manifest — regenerating it first if dependencies or conditions changed,
 * so `pnpm add some-package` needs no extra step — and applies it: injection lists
 * are attached to package classes, provider classes are returned.
 */
export async function loadDiscoveredPackages(options: DiscoverOptions & { force?: boolean }): Promise<DiscoveredPackages> {
  const conditions = options.conditions ?? runtimeConditions();
  const path = manifestPath(options.root, conditions);
  const expected = manifestHash(options.root, conditions);
  let unwritable: NodeJS.ErrnoException | undefined;
  let failed: string | undefined;
  const discover = () => {
    const result = regenerate({ root: options.root, conditions });

    unwritable ??= result.unwritable;
    // Generated for the conditions of this start: its own lists are the ones to take.
    failed = undefined;

    return result.manifest;
  };

  const unreadable = unreadableGeneratedPath(options.root, path);

  if (unreadable !== undefined) throw new ConfigError(unreadable);
  const stored = readManifest(path);
  // Every check below, and the start, see the lists for these conditions only.
  const chosen = stored ? viewFor(stored, conditions) : undefined;

  failed = chosen?.failed;
  const isStale = (view: Manifest | undefined) =>
    options.force === true ||
    view?.hash !== expected ||
    view.version !== MANIFEST_VERSION ||
    !Array.isArray(view.mailViews) ||
    !mailViewsFresh(options.root, view) ||
    !watchedFresh(options.root, view) ||
    !sourcesFresh(options.root, view) ||
    !foldersFresh(options.root, view) ||
    !peersFresh(view) ||
    !slotsFresh(options.root, view) ||
    // Last: a manifest that is stale anyway asks Node nothing. Main lists taken in place of a variant are asked about too: a file only a
    // hook made valid must not load where Node does not name it.
    !askedFresh(options.root, view, conditions);
  let manifest!: Manifest;
  let regenerated = false;
  const take = (view: Manifest | undefined, variant = false): void => {
    regenerated = isStale(view);
    // A variant that is out of date takes nothing away from a process that cannot write it again: the main lists, if they are fresh.
    // Not where Node no longer confirms an entry of it: that start stops, as it does for the main lists.
    const cannotWrite = variant && regenerated && options.force !== true && !lacksNoFlag(runtimeConditions());

    if (cannotWrite && askedFresh(options.root, view!, conditions)) {
      failed = 'Its lists are out of date: build again.';

      return take(stored);
    }

    // Use what was just generated — re-reading the file could see another process's write.
    manifest = regenerated ? discover() : view!;
    // Every start judges the declared mail-view folders afresh, from the manifest: no walk of the packages, and no folder is cached.
    judgedMailViews.set(resolvePath(options.root), judgeMailViews(options.root, manifest.mailViews));
  };

  const earlier = chosen?.picked === true ? rejected.get(path) : undefined;

  if (earlier !== undefined && earlier.lists === JSON.stringify(chosen!.view)) {
    failed = earlier.reason;
    take(stored);
  } else take(chosen?.view, chosen?.picked === true);

  // Which modules the test's importer loaded: only for those, a missing export is refused below.
  let routed: boolean[] = [];
  const importAll = (current: Manifest) => {
    routed = [];

    return current.modules.map((file, index) => {
      const imported = importModule(pathToFileURL(resolvePath(options.root, file)).href);

      routed[index] = imported.routed;

      return imported.module;
    });
  };
  const load = (current: Manifest) => Promise.all(importAll(current));

  // Where the test's importer loaded a module (docs/vite.md#packages-of-your-workspace), a mock may leave out what discovery needs.
  // A module in the workspace's own folders shows its path as it is; one installed or outside the workspace (a package linked from
  // elsewhere) is someone else's and shows only when it is path-shaped. The text shown is the one judged: the real path, relative to the
  // app's real folder. A file that cannot be resolved counts as someone else's.
  let limit: string | undefined;
  const file = (module: number) => {
    const path = resolvePath(options.root, manifest.modules[module]!);
    const app = realRoot(options.root);
    let real: string | undefined;

    try {
      real = realpathSync.native(path);
    } catch {
      real = undefined;
    }

    limit ??= workspaceRoot(options.root);
    if (real !== undefined) {
      const shown = relative(app, real);

      return belongsTo(limit, real) ? shown : shownForeignPath(limit, real, shown);
    }

    return shownForeignPath(limit, undefined, relative(app, path));
  };

  // A variant that does not work takes nothing away: the start goes on with the main lists, as for one that was not listed.
  if (chosen?.picked === true && failed === undefined && !regenerated) {
    const imports = importAll(manifest);
    const problem = await variantProblem(manifest, conditions, imports, routed, file);

    if (problem !== undefined) {
      rejected.set(path, { lists: JSON.stringify(manifest), reason: problem });
      failed = problem;
      take(stored);
    }
  }

  let modules: Record<string, any>[];

  try {
    modules = await load(manifest!);
  } catch (error) {
    // A package the manifest lists is gone while package.json and the lockfile stayed — a production install without the dev
    // dependencies (`pnpm install --prod`, a pruned image) next to a manifest written with them (@marmeon/devtools).
    // Discover again from what is installed, once.
    const instead = failed;

    try {
      if (regenerated || (error as { code?: unknown }).code !== 'ERR_MODULE_NOT_FOUND') throw error;
      manifest = discover();
      regenerated = true;
      modules = await load(manifest);
    } catch (cause) {
      throw instead === undefined ? cause : afterFallback(cause, unlistedReason(conditions, instead));
    }
  }

  const missing = ([module, name]: ExportRef) =>
    new DiscoveryError(
      `${file(module)} has no export ${shownExport(name)}, which the app's packages need to boot. If a test mocks it, the mock must export it.`,
    );
  const resolve = (ref: ExportRef) => {
    const value = modules[ref[0]]![ref[1]];

    if (value === undefined && routed[ref[0]]) throw missing(ref);

    return value;
  };

  // Before anything is written: a provider that is no class refuses the boot, routed or not (a package resolved to TypeScript sources lists
  // its providers unchecked, and a `.d.ts` may name a type that has no value). A routed injection target that cannot be used refuses too.
  // An undefined injected value refuses while the lists are written, for routed modules only: unrouted targets are not checked here.
  const refuse = (ref: ExportRef) =>
    new DiscoveryError(
      `${file(ref[0])} ${routed[ref[0]] ? `exports ${shownExport(ref[1])}, which is no class, so it cannot be a service provider. If a test mocks it, the mock must export the provider class.` : `lists ${shownExport(ref[1])} as a service provider, but the module has no export of that name that is a class. Fix the package, or report it to its author.`}`,
    );
  const unusable = () => manifest!.providers.find((ref) => !isConstructor(resolve(ref)));
  let bad = unusable();

  // The manifest may be stale (a package renamed a provider while package.json and the lockfile stayed): discover again once, as above.
  if (bad !== undefined && !regenerated && !routed[bad[0]]) {
    const refusal = refuse(bad);

    try {
      manifest = discover();
    } catch (error) {
      // The first refusal names the provider; what the second discovery met on the way is its cause. Loading the fresh manifest
      // stays outside: its failures belong to the current install and surface as themselves.
      refusal.cause = error;
      throw refusal;
    }

    regenerated = true;
    modules = await load(manifest);
    bad = unusable();
  }

  if (bad !== undefined) throw refuse(bad);
  if (routed.some(Boolean)) {
    for (const { class: ref } of manifest!.injections) {
      if (!routed[ref[0]]) continue;
      const target = resolve(ref);

      if (target === null || (typeof target !== 'object' && typeof target !== 'function')) {
        throw new DiscoveryError(
          `${file(ref[0])} exports ${shownExport(ref[1])}, which is no object or function, so it cannot take an injection list. If a test mocks it, the mock must export the class.`,
        );
      }
    }
  }

  const otherCopies: { owner: string; className: string; name: string; bound: string; at: string }[] = [];
  const app = realRoot(options.root);

  for (const entry of manifest!.injections) {
    const target = resolve(entry.class);

    // Own lists win: an explicit `static inject` or one embedded by `marmeon package:build`.
    if (Object.hasOwn(target, 'inject')) continue;
    if (!('inject' in entry)) {
      target[UNRESOLVABLE] ??= entry.unresolvable;
      continue;
    }

    target.inject = entry.inject.map(resolve);

    // The test's module runner dedupes to the app's copy only the required peers of the framework and "marmeon" packages the app lists in
    // `dependencies` or `devDependencies` (adapterPeers of @marmeon/vite), so a routed module is not compared: a second copy of any other
    // peer, an optional one included, goes unreported there.
    if (routed[entry.class[0]] || warnedPeers.has(path)) continue;

    for (const { name, from, to } of entry.peers ?? []) {
      const copy = nodeCopy(name, resolvePath(app, from));
      const bound = resolvePath(app, to);

      if (copy !== undefined && copy !== 'unknown' && copy.real !== bound)
        otherCopies.push({ owner: entry.package, className: entry.class[1], name, bound, at: copy.at });
    }
  }

  const lines: string[] = [];

  if (failed !== undefined && !warnedFailed.has(path)) {
    warnedFailed.add(path);
    lines.push(unlistedWarning(conditions, failed));
  }

  if (unwritable && !warned.has(path)) {
    warned.add(path);
    lines.push(
      `${relative(options.root, path)} is out of date and .marmeon/ cannot be written (${unwritable.code}): the packages were discovered in memory, ` +
        'on every start and command run. Run `marmeon build` (or `marmeon discover`) where the app can write — in a Docker image, in its build stage.',
    );
  }

  // What the lookup left out: said once per process too, from the manifest, so a fresh one says it at every start.
  const dropped = Array.isArray(manifest!.dropped)
    ? manifest!.dropped.filter((line): line is string => typeof line === 'string')
    : [];

  if (dropped.length > 0 && !warnedDropped.has(path)) {
    warnedDropped.add(path);
    lines.push(...dropped.map((line) => printable(line)));
  }

  if (otherCopies.length > 0) {
    warnedPeers.add(path);
    const bound = { app, limit: limit ?? workspaceRoot(options.root) };

    for (const { owner, className, name, bound: copy, at } of otherCopies) {
      const shown = SHOWN_KEY.test(className) ? className : NOT_SHOWN;

      lines.push(
        printable(
          `${owner}: ${shown} gets ${shownName(name)} from your app (${shownFolder(bound, copy)}), but Node resolves it from the package to ${shownFolder(bound, at)}. ` +
            `Where the package imports it, "instanceof" and private fields do not match your app's objects. Use one version of ${shownName(name)}, and of its own peers, in the app and the package (docs/package-publishing.md#one-copy-of-a-framework-package).`,
        ),
      );
    }
  }

  const warning = lines.length > 0 ? lines.join('\n') : undefined;

  return {
    providers: manifest!.providers.map(resolve),
    packages: manifest!.packages,
    regenerated,
    ...(warning ? { warning } : {}),
  };
}

/** Whether a value can be called with `new`, found without running it. */
function isConstructor(value: unknown): boolean {
  if (typeof value !== 'function') return false;
  try {
    Reflect.construct(String, [], value);

    return true;
  } catch {
    return false;
  }
}

function readManifest(path: string): Manifest | undefined {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as Manifest;
  } catch {
    return undefined;
  }
}
