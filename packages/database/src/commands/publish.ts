import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, join, posix, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Application, CommandArgumentsError, type ServiceProviderClass } from '@marmeon/core';
import {
  escapesRoot,
  findPackage,
  newestMigration,
  packageJsonText,
  parsePackageJson,
  printable,
  readStubManifest,
  recordStubSet,
  refusedWrite,
  stampsBehind,
  STUB_MANIFEST,
  stubHash,
  withCode,
} from '@marmeon/core/internal';
import type { CommandInput } from 'marmeon';
import {
  assignMigrations,
  type FolderRefused,
  migrationDeclarations,
  type PackageMigrationFile,
  type PackageMigrations,
  show,
} from '../package-migrations.ts';
import { installRoot } from '../workspace.ts';
import { describeLang, langState, noLang, readLangPackages, writeLang, type Installed } from './publish-lang.ts';
import { appMigrations, findMigration, migrationFile, publishMigration, SYSTEM_MODULE } from './publish-migration.ts';

const KEBAB = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;
/** A valid npm package name: never a path. */
const PACKAGE_NAME = /^(@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/i;
/** The package names `marmeon-stubs.json` can record. */
const RECORDABLE_NAME = /^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;

type Package = NonNullable<ReturnType<typeof findPackage>>;
type Stubs =
  | { readonly ok: true; readonly value: StubManifest | undefined }
  | { readonly ok: false; readonly error: { readonly message: string } };
type StubManifest = NonNullable<Extract<ReturnType<typeof readStubManifest>, { ok: true }>['value']>;

/**
 * The installed package `name` of the app: in `node_modules` of the app, or of a directory above it up to the first one with a
 * lockfile (a workspace root, where the package manager hoists). The way up ends below the first folder that others can write to or
 * that a user other than this user, root or the owner of the app owns (see `installRoot`) — a `node_modules` next to the home directory is not the app's.
 * As Node, the first folder `node_modules/<name>` on the way is the package: one without a package.json, or one that cannot be looked
 * into, throws the K7 error of `findPackage`. One walk decides: a check before a second lookup would leave that one without the bound
 * when the folder vanishes in between (a parallel install).
 */
function locate(name: string, root: string): Package | undefined {
  // From the real path: the install root is one, and a symlinked app root does not lie below it.
  const start = realpathSync.native(root);

  return findPackage(name, start, installRoot(start));
}

/** The version in the package's `package.json`, when it has one. */
const versionOf = (pkg: Package) => {
  const { version } = pkg.json as { version?: unknown };

  return typeof version === 'string' ? version : undefined;
};

/** The module whose `index.ts` carries the line `publish` writes when it creates a module for `name`. */
function ownedModule(modules: string, name: string): string | undefined {
  if (!existsSync(modules)) return undefined;
  const line = `// The tables of ${name}: \`marmeon publish ${name}\` writes their migrations here.`;

  for (const module of readdirSync(modules)) {
    if (!KEBAB.test(module)) continue;
    try {
      if (
        readFileSync(join(modules, module, 'index.ts'), 'utf8')
          .split(/\r?\n/)
          .includes(line)
      )
        return module;
    } catch {
      // no index.ts: not a module `publish` made
    }
  }

  return undefined;
}

/**
 * Whether the app's specification of a dependency installs it from the registry: a semver range, a dist-tag or `catalog:`.
 * Anything with a `/` or another `:` is an alias, a path, a repository or a tarball; `.tgz` ends a tarball name.
 */
function fromRegistry(spec: unknown): boolean {
  if (typeof spec !== 'string') return false;
  const text = spec.trim();

  if (text.startsWith('catalog:')) return !text.includes('/');

  return !text.includes('/') && !text.includes(':') && !text.endsWith('.tgz');
}

/**
 * Whether the existing module `module` may be opened for `name` without `--module`: `system` for a package of the framework
 * itself — named `@marmeon/…` by its own `package.json`, and either listed by the app with a registry specification or the
 * package whose own command runs.
 */
function opensSystem(module: string, name: string, pkg: Package, dependencies: Record<string, unknown>, own = false): boolean {
  if (module !== SYSTEM_MODULE || !name.startsWith('@marmeon/') || pkg.json.name !== name) return false;

  // The command of a package that is running cannot be a package the app did not ask for, so its own command opens `system`
  // whatever the specification; the allowlist protects `publish`, which names the package.
  return own || fromRegistry(dependencies[name]);
}

/** The refusal for a package that declares no migrations. */
const noMigrations = (name: string) => `${name} ships no migrations.`;

/** What `publish` would do for one package: the files the app lacks, and the ones it has. */
export interface Plan {
  readonly package: string;
  /** Where the missing files go; undefined when nothing is missing. */
  readonly module?: string;
  /** The package named in the comment of a module that is created; none for `system`. */
  readonly owner?: string;
  readonly missing: readonly PackageMigrationFile[];
  readonly present: readonly { readonly name: string; readonly path: string }[];
  /** Every migration the package ships and its version, for the record in `marmeon-stubs.json`. */
  readonly files: readonly PackageMigrationFile[];
  readonly version?: string;
  /**
   * Set when these migrations are copied without a record: the line that says so, none when your app does not list the package
   * whose own command runs.
   */
  readonly unrecorded?: { readonly warning?: string };
  /** Migrations the app has whose file in the package changed since the app published them. */
  readonly changed: readonly Drift[];
}

/** What `marmeon-stubs.json` records for a package: the migrations it ships and its version. */
type Recording = Pick<Plan, 'package' | 'files' | 'version'> & Partial<Pick<Plan, 'missing'>>;

/** A migration the app has that stands apart from the package's file: its name and where it lies. */
export interface Drift {
  readonly name: string;
  /** The file in the package, POSIX. */
  readonly file: string;
  /** The app's copy, relative to the app root. */
  readonly path: string;
}

/**
 * Where an installed direct dependency that declares migrations stands in the app. `used` is whether the app has at least one of
 * its migrations — `publish --check` and the check `package-migrations` look only at those.
 */
export type Status = { readonly package: string; readonly used: boolean; readonly changed?: readonly Drift[] } & (
  | { readonly state: 'complete' }
  | { readonly state: 'lacks'; readonly missing: readonly string[] }
  | { readonly state: 'unpublished'; readonly missing: readonly string[] }
  | { readonly state: 'refused'; readonly reason: string }
);

type Entry =
  | { readonly kind: 'ok'; readonly pkg: Package; readonly manifest: PackageMigrations }
  | { readonly kind: 'none' }
  | { readonly kind: 'absent' }
  | {
      readonly kind: 'error';
      readonly message: string;
      readonly pkg?: Package;
      /**
       * Set when the package was refused for its folder: `names` are the migrations its declarations name, `unknown` says that a
       * directory of them cannot be told. Both are empty when no readable declaration points into the package.
       */
      readonly folderRefused?: FolderRefused;
    };

interface Context {
  readonly root: string;
  readonly modules: string;
  readonly dependencies: Record<string, unknown>;
  readonly entries: Map<string, Entry>;
  readonly app: ReturnType<typeof appMigrations>;
  /** The valid packages that ship a migration of that name. */
  readonly shippers: Map<string, string[]>;
  /** Warnings: declarations in a direct dependency that does not claim them, and unreadable ones no direct dependency exports. */
  readonly warnings: string[];
  /** Set when reading the declarations failed for every package: nothing can be planned from what is known. */
  readonly failed?: string;
  /** `marmeon-stubs.json`, where copied migrations are recorded; a problem is reported where a record is needed. */
  readonly stubs: Stubs;
}

/**
 * The dependencies and devDependencies the app's `package.json` lists, by name; undefined when it cannot be read — unless `lenient`,
 * where one that is not there at all lists none. A `package.json` that exists and cannot be read is the app's problem.
 */
function readDependencies(root: string, lenient = false): Record<string, unknown> | undefined {
  try {
    const json = JSON.parse(packageJsonText(readFileSync(join(root, 'package.json')))) as {
      dependencies?: object;
      devDependencies?: object;
    };

    return Object.assign(Object.create(null), json.dependencies, json.devDependencies);
  } catch (error) {
    return lenient && (error as NodeJS.ErrnoException).code === 'ENOENT' ? Object.create(null) : undefined;
  }
}

/**
 * Reads the direct dependencies of the app and the migrations the service providers `providers` declare for them, assigned in one
 * pass over all of them; undefined when the `package.json` cannot be read — unless `lenient`, where an app without one (not there
 * at all) has no dependencies (a command of a package does not need to list it).
 */
async function inspect(root: string, providers: readonly ServiceProviderClass[], lenient = false): Promise<Context | undefined> {
  const dependencies = readDependencies(root, lenient);

  if (dependencies === undefined) return undefined;
  const entries = new Map<string, Entry>();
  const shippers = new Map<string, string[]>();
  // A name goes into messages only after PACKAGE_NAME has passed it; `locate` and `findPackage` look nothing else up.
  const installed = new Map<string, Package>();

  for (const name of Object.keys(dependencies).sort()) {
    try {
      const pkg = PACKAGE_NAME.test(name) ? locate(name, root) : undefined;

      if (!pkg) entries.set(name, { kind: 'absent' });
      else installed.set(name, pkg);
    } catch (error) {
      entries.set(name, { kind: 'error', message: error instanceof Error ? error.message : String(error) });
    }
  }

  const declarations = migrationDeclarations(providers);
  let warnings: string[] = [];
  let failed: string | undefined;
  let results: Awaited<ReturnType<typeof assignMigrations>>['results'] | undefined;
  let refusedFolders: Awaited<ReturnType<typeof assignMigrations>>['folderRefused'] = new Map();

  try {
    const assigned = await assignMigrations([...installed.values()], declarations, root);

    ({ results, folderRefused: refusedFolders } = assigned);
    warnings = [...assigned.unclaimed, ...assigned.unattributed];
  } catch (error) {
    // Every package has its own guard inside, so this is a safety net only.
    failed = error instanceof Error ? error.message : String(error);
    for (const [name, pkg] of installed)
      entries.set(name, { kind: 'error', message: error instanceof Error ? error.message : String(error), pkg });
  }

  if (results) {
    for (const [name, pkg] of installed) {
      const read = results.get(pkg)!;
      const folderRefused = refusedFolders.get(pkg);
      const ships = (migration: string) => shippers.set(migration, [...(shippers.get(migration) ?? []), name]);

      // Its migrations still count for the collision check.
      for (const migration of folderRefused?.names ?? []) ships(migration);
      if (!read.ok) entries.set(name, { kind: 'error', message: read.error.message, pkg, folderRefused });
      else if (!read.value) entries.set(name, { kind: 'none' });
      else {
        entries.set(name, { kind: 'ok', pkg, manifest: read.value });
        for (const file of read.value.files) ships(file.name);
      }
    }
  }

  // Entries are shown and checked in the order of the app's dependencies.
  const ordered = new Map([...entries].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  const modules = join(root, 'modules');

  return {
    root,
    modules,
    dependencies,
    entries: ordered,
    app: appMigrations(modules),
    shippers,
    warnings,
    failed,
    stubs: readStubs(root),
  };
}

const presentOf = (context: Context, manifest: PackageMigrations) =>
  manifest.files.flatMap((file) => {
    const found = context.app.byName.get(file.name);

    return found ? [{ name: file.name, path: relative(context.root, found.path) }] : [];
  });

/** `marmeon-stubs.json` of the app, read only when it does not lead out of the project. */
function readStubs(root: string): Stubs {
  if (escapesRoot(root, STUB_MANIFEST) !== undefined) {
    return {
      ok: false,
      error: {
        message: `${STUB_MANIFEST} leads out of the project, and publish would read and write through it. Replace the link with a real file, then run publish again.`,
      },
    };
  }

  return readStubManifest(root);
}

/** The app path of a file as the manifest writes it: relative, POSIX. */
const appPath = (root: string, path: string) => relative(root, path).split(sep).join('/');

/** The name of a migration from its path in the package: without timestamp and extension, as the app knows it. */
const migrationName = (file: string) =>
  posix
    .basename(file)
    .replace(/^\d{4}_\d{2}_\d{2}_\d{6}_/, '')
    .replace(/\.(ts|js|mts|mjs)$/, '');

/** Whether a template path is a migration of a package (a timestamped file): the only entries `publish` writes into `marmeon-stubs.json`. A set of the starter kit holds others. */
const isMigrationStub = (stub: string) => /^\d{4}_\d{2}_\d{2}_\d{6}_/.test(posix.basename(stub));

/**
 * What is recorded for the migration `migration` of the package `name`, in any of the package's sets: a release that moves its
 * directory or renumbers its files is still the same migration. Only migration entries count; the other files of a set are another command's.
 */
function recordsOf(
  stubs: StubManifest | undefined,
  name: string,
  migration: string,
): { key: string; path: string; sha256: string }[] {
  const found: { key: string; path: string; sha256: string }[] = [];

  for (const [key, set] of Object.entries(stubs?.sets ?? {})) {
    if (set.package !== name) continue;
    for (const [path, entry] of Object.entries(set.files))
      if (isMigrationStub(entry.stub) && migrationName(entry.stub) === migration) found.push({ key, path, sha256: entry.sha256 });
  }

  return found;
}

/** Whether the file at `path` hashes to `hash`; a file that cannot be read is not the same. */
function hashes(path: string, hash: string): boolean {
  try {
    return stubHash(readFileSync(path)) === hash;
  } catch {
    return false;
  }
}

/**
 * The migrations of `manifest` that the app has and whose file in the package no longer matches the record. The app's
 * own copy is not compared (it is the app's to edit, and may lie in another module), and a migration without a record is not judged.
 */
function driftOf(context: Context, name: string, manifest: PackageMigrations): Drift[] {
  // A manifest that cannot be read is reported where it matters (a refusal of `publish`, an error of the check), not judged here.
  const stubs = context.stubs.ok ? context.stubs.value : undefined;
  const changed: Drift[] = [];

  for (const file of manifest.files) {
    const found = context.app.byName.get(file.name);

    if (found === undefined) continue;
    const records = recordsOf(stubs, name, file.name);
    const hash = stubHash(file.contents);

    if (records.length > 0 && !records.some((record) => record.sha256 === hash))
      changed.push({ name: file.name, file: file.file, path: appPath(context.root, found.path) });
  }

  return changed;
}

const VERSION = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/;

/**
 * Why the migrations of `name` cannot go into `marmeon-stubs.json`, as the rest of a sentence that starts with the package; undefined
 * when they can. They are still copied, with a line that says they are not recorded.
 */
function unrecordable(
  name: string,
  version: string | undefined,
  files: readonly PackageMigrationFile[],
  stubs: StubManifest | undefined,
): string | undefined {
  if (version === undefined || !VERSION.test(version)) return 'has no version of the form 1.2.3';
  if (!RECORDABLE_NAME.test(name)) return 'has a name marmeon-stubs.json cannot record';
  const odd = files.find(
    (file) =>
      file.file.startsWith('/') ||
      /[\\\0]/.test(file.file) ||
      file.file.split('/').some((part) => part === '' || part === '.' || part === '..'),
  );

  if (odd) return `ships ${printable(JSON.stringify(odd.file))}, a path marmeon-stubs.json cannot record`;
  // The set of its migrations is its own: one that also holds other files (the starter kit's) is not rewritten.
  for (const file of files) {
    const key = `${name}:${posix.dirname(file.file)}`;
    const set = stubs?.sets[key];

    if (set !== undefined && Object.values(set.files).some((entry) => !isMigrationStub(entry.stub)))
      return `shares the set ${printable(JSON.stringify(key))} of marmeon-stubs.json with files that are not migrations`;
  }

  return undefined;
}

/**
 * Whether the package `pkg`, whose command runs, is the copy `publish` reads in the app. A record is compared with that copy, so
 * the hashes of another one (of the same name, even of the same version) would report a change that is none, or hide one.
 */
function isInstalledCopy(context: Context, name: string, pkg: Package): boolean {
  const entry = context.entries.get(name);

  if (entry?.kind !== 'ok') return false;
  try {
    return realpathSync.native(entry.pkg.dir) === pkg.dir;
  } catch {
    return false;
  }
}

/** Why the migrations of `name` are copied without a record, or undefined when they are recorded. */
function unrecordedOf(
  context: Context,
  name: string,
  pkg: Package,
  manifest: PackageMigrations,
  own: boolean,
): Plan['unrecorded'] {
  const unrecorded = `The migrations of ${name} are not recorded, so a later change will not be noticed.`;

  if (own) {
    // `publish`, `--accept` and the check never look at a package the app does not list.
    if (!(name in context.dependencies)) return {};
    if (!isInstalledCopy(context, name, pkg))
      return {
        warning: `${name} does not run from a copy that marmeon publish can read in your app's node_modules, so its migrations are not recorded and a later change will not be noticed.`,
      };
    if (!context.stubs.ok) return { warning: `${context.stubs.error.message} ${unrecorded}` };
    // A link to nothing reads as no file, and writing would create what it points at.
    if (refusedWrite(context.root, [join(context.root, STUB_MANIFEST)]) !== undefined)
      return { warning: `${STUB_MANIFEST} is a link to nothing. Remove the link. ${unrecorded}` };
  }

  const reason = unrecordable(name, versionOf(pkg), manifest.files, context.stubs.ok ? context.stubs.value : undefined);

  return reason === undefined
    ? undefined
    : { warning: `${name} ${reason}, so its migrations are not recorded and a later change will not be noticed.` };
}

/**
 * The plan for one package whose migrations are read, or why it is refused: a name another installed dependency ships too
 * (both are refused), a file missing before one the app has, or no module to put the files in.
 */
function planOne(
  context: Context,
  name: string,
  pkg: Package,
  manifest: PackageMigrations,
  explicit: string | undefined,
  own = false,
): { plan: Plan } | { refusal: string } {
  if (explicit !== undefined && !KEBAB.test(explicit))
    return { refusal: 'Pass the module as a kebab-case name: --module=<name>.' };

  // A migration is named after its table: two packages that ship one name would create the table twice.
  for (const file of manifest.files) {
    const other = context.shippers.get(file.name)?.find((candidate) => candidate !== name);

    if (other !== undefined)
      return {
        refusal: `${name} and ${other} both ship ${file.name} — one name is one migration in an app, so they cannot both be published`,
      };
  }

  const present = presentOf(context, manifest);
  const missing = manifest.files.filter((file) => !context.app.byName.has(file.name));

  // Migrations run in the order of their timestamps: a file that lands behind one the app has already run would never be in order.
  for (const [index, file] of manifest.files.entries()) {
    if (context.app.byName.has(file.name)) continue;
    const later = manifest.files.slice(index + 1).find((candidate) => context.app.byName.has(candidate.name));

    if (later) {
      const path = relative(context.root, context.app.byName.get(later.name)!.path);

      return {
        refusal: `${file.name} of ${name} is not in your app, but ${later.name}, which comes after it, is (${path}). Copy ${basename(file.file)} from node_modules/${name} into that module by hand, with a timestamp before ${later.name} — with an empty up() if your app does not want it.`,
      };
    }
  }

  const modules = context.modules;
  const { dependencies } = context;
  // The module: --module; else the one `publish` made for this package (its index.ts says so), in which every file of the package
  // that the app has must lie; else the proposal. A module of the app that exists is opened only by --module, by that line, or
  // — `system` — for a package of the framework itself: a package from outside must not put tables into a module of the app,
  // and a file of the package in some module is no reason to.
  const elsewhere = (file: string, where: string) =>
    `Your app already has a migration named ${file} in modules/${where}, and ${name} ships one by that name. If publish should put the files of ${name} there, pass --module=${where}; otherwise ${name} ships a name your app uses for something else.`;
  let module = explicit;

  if (module === undefined) {
    const owned = ownedModule(modules, name);

    if (owned !== undefined) {
      for (const file of manifest.files) {
        if (findMigration(modules, file.name, owned) !== undefined) continue;
        const found = findMigration(modules, file.name);

        if (found) return { refusal: elsewhere(file.name, basename(dirname(dirname(found)))) };
      }

      module = owned;
    } else if (missing.length > 0) {
      for (const file of manifest.files) {
        const found = findMigration(modules, file.name);
        const where = found && basename(dirname(dirname(found)));

        if (where !== undefined && !(where === manifest.module && opensSystem(manifest.module, name, pkg, dependencies, own))) {
          return { refusal: elsewhere(file.name, where) };
        }
      }

      module = manifest.module;
      if (existsSync(join(modules, module)) && !opensSystem(module, name, pkg, dependencies, own)) {
        return {
          refusal: `modules/${module} is your app's — pass --module=<name> to put the tables of ${name} there, or another name.`,
        };
      }
    }
  }

  // `publishMigration` does not check a module it is given.
  if (module !== undefined && !KEBAB.test(module)) return { refusal: 'Pass the module as a kebab-case name: --module=<name>.' };

  return {
    plan: {
      package: name,
      module,
      owner: module === SYSTEM_MODULE ? undefined : name,
      missing,
      present,
      files: manifest.files,
      version: versionOf(pkg),
      unrecorded: unrecordedOf(context, name, pkg, manifest, own),
      changed: own && !isInstalledCopy(context, name, pkg) ? [] : driftOf(context, name, manifest),
    },
  };
}

/**
 * The package whose own command plans: its name, directory and package.json, read from there and not from the app's dependencies.
 * The package.json is read once (its `main` and `exports` the way Node reads them), and the name comes from that same read.
 */
interface Own {
  readonly name: string;
  readonly dir: string;
  readonly json: Package['json'];
  readonly Provider: ServiceProviderClass;
}

/** The migrations the service provider of the package `own` declares for it; its files count as shipped by it for the collision check. */
async function ownEntry(context: Context, own: Own): Promise<Entry> {
  try {
    const pkg: Package = { name: own.name, dir: realpathSync.native(own.dir), json: own.json };
    // The command of this package is running: its entry is loaded, so its folder is not judged.
    const assigned = await assignMigrations([pkg], migrationDeclarations([own.Provider]), undefined);
    const read = assigned.results.get(pkg)!;

    if (!read.ok) return { kind: 'error', message: read.error.message, pkg };
    if (!read.value) {
      // The reason the package does not have it: a static that cannot be read, a provider the entry does not export, or none.
      const why =
        assigned.unattributed[0] ??
        assigned.unclaimed[0] ??
        `the static migrations of ${show(String(own.Provider.name))} is missing or leads out of the package`;

      return { kind: 'error', message: `${own.name} declares no migrations in its package: ${why.replace(/\.$/, '')}.`, pkg };
    }

    context.warnings.push(...assigned.unclaimed, ...assigned.unattributed);
    for (const file of read.value.files) context.shippers.set(file.name, [...(context.shippers.get(file.name) ?? []), own.name]);

    return { kind: 'ok', pkg, manifest: read.value };
  } catch (error) {
    return { kind: 'error', message: error instanceof Error ? error.message : String(error) };
  }
}

/** Why `publish` cannot read the migrations of `name` from its entry, or undefined when it can. */
function refusalOf(name: string, entry: Entry): string | undefined {
  if (entry.kind === 'error') return entry.message;
  if (entry.kind === 'absent') return `${name} is not installed in your app — install your dependencies first.`;
  if (entry.kind === 'none') return noMigrations(name);

  return undefined;
}

/**
 * What `publish --accept` records for `name`: every migration of the package that the app has, as the package ships it now. It
 * plans nothing, so a file the app moved or a module it chose does not stand in the way; the package must be a dependency and
 * its migrations readable, as for `publish`.
 */
async function planAccept(
  root: string,
  providers: readonly ServiceProviderClass[],
  name: string,
): Promise<
  | { recording: Recording; warnings: string[] }
  | { forget: { package: string; reason: string }; warnings: string[] }
  | { refusal: string }
> {
  const context = await inspect(root, providers);

  if (!context) return { refusal: 'The package.json of your app cannot be read.' };
  if (!(name in context.dependencies)) return { refusal: `${name} is not a dependency of your app — add it first.` };
  const entry = context.entries.get(name)!;
  const refusal = refusalOf(name, entry);

  if (refusal !== undefined) return { refusal };
  const { pkg, manifest } = entry as Extract<Entry, { kind: 'ok' }>;

  if (!context.stubs.ok) return { refusal: `${context.stubs.error.message} Nothing was written.` };
  const stubs = context.stubs.value;
  const unrecorded = unrecordable(name, versionOf(pkg), manifest.files, stubs);

  if (unrecorded !== undefined) {
    // What was recorded before cannot be kept up to date, and would be judged for ever: accepting ends that state.
    if (manifest.files.some((file) => recordsOf(stubs, name, file.name).length > 0))
      return { forget: { package: name, reason: unrecorded }, warnings: context.warnings };

    return { refusal: `${name} cannot be accepted: it ${unrecorded}, so marmeon-stubs.json cannot record its migrations.` };
  }

  return { recording: { package: name, files: manifest.files, version: versionOf(pkg) }, warnings: context.warnings };
}

/**
 * Plans `publish` for `packages` without writing anything: a plan for each, and the reasons any was refused (when there is
 * one, nothing is to be written for any package). `warnings` are declarations a direct dependency does not claim: they never
 * change a plan. `module` is `--module`, for a single package. `own` is the package whose command asks: it need not be a
 * dependency of the app, for the app loaded it to run the command.
 */
export async function planPublish(
  root: string,
  providers: readonly ServiceProviderClass[],
  packages: readonly string[],
  module?: string,
  source: { readonly own?: Own } = {},
): Promise<{ plans: Plan[]; refusals: string[]; warnings: string[] }> {
  const plans: Plan[] = [];
  const refusals: string[] = [];
  const context = await inspect(root, providers, source.own !== undefined);

  if (!context) return { plans, refusals: ['The package.json of your app cannot be read.'], warnings: [] };
  // Without the other packages' declarations the collision check would be blind: the own command refuses rather than plan on.
  if (source.own !== undefined && context.failed !== undefined)
    return { plans, refusals: [`The migrations of your packages cannot be read: ${context.failed}`], warnings: context.warnings };
  const chosen: { name: string; pkg: Package }[] = [];

  for (const name of new Set(packages)) {
    const isOwn = source.own !== undefined && source.own.name === name;

    if (!isOwn && !(name in context.dependencies)) {
      refusals.push(`${name} is not a dependency of your app — add it first.`);
      continue;
    }

    const entry = isOwn ? await ownEntry(context, source.own!) : context.entries.get(name)!;
    const refusal = refusalOf(name, entry);

    if (refusal !== undefined) refusals.push(refusal);
    else if (!isOwn && !context.stubs.ok) refusals.push(`${context.stubs.error.message} Nothing was written.`);
    else {
      const ready = entry as Extract<Entry, { kind: 'ok' }>;
      const planned = planOne(context, name, ready.pkg, ready.manifest, module, isOwn);

      if ('plan' in planned) {
        plans.push(planned.plan);
        chosen.push({ name, pkg: ready.pkg });
      } else refusals.push(planned.refusal);
    }
  }

  // Two packages of one run must not both create the same module, unless it is `system` and both are the framework's.
  const creating = new Map<string, string>();

  for (const plan of plans) {
    if (plan.missing.length === 0 || plan.module === undefined || existsSync(join(context.modules, plan.module))) continue;
    const first = creating.get(plan.module);

    if (first === undefined) {
      creating.set(plan.module, plan.package);
      continue;
    }

    const framework = (name: string) => {
      const pkg = chosen.find((entry) => entry.name === name)!.pkg;

      return opensSystem(SYSTEM_MODULE, name, pkg, context.dependencies, source.own?.name === name);
    };

    if (plan.module === SYSTEM_MODULE && framework(first) && framework(plan.package)) continue;
    refusals.push(
      `${first} and ${plan.package} would both create modules/${plan.module} — publish them one at a time, or pass --module=<name> for each.`,
    );
  }

  return { plans, refusals, warnings: context.warnings };
}

/**
 * Whether the app publishes from the package: `publish` made a module for it, or it is a package of the framework with a
 * migration in `system`, or a file of it that still lies in the app is recorded. A migration of the app that happens to have a
 * name of the package does not make it used. A package of the framework refused for its folder whose migration names cannot be told
 * counts as used.
 */
function used(context: Context, name: string, entry: Entry): boolean {
  if (ownedModule(context.modules, name) !== undefined) return true;
  // A record of one of its migrations that the app still has, in whatever module (`--module`, or moved): found by name, not by the
  // recorded path, and also for a package whose declaration cannot be read now.
  if (context.stubs.ok) {
    for (const set of Object.values(context.stubs.value?.sets ?? {})) {
      if (
        set.package === name &&
        Object.values(set.files).some((file) => isMigrationStub(file.stub) && context.app.byName.has(migrationName(file.stub)))
      )
        return true;
    }
  }

  // A package of the framework, by its own package.json: the allowlist of specifications is for opening `system`, not for checking it.
  const folderRefused = entry.kind === 'error' ? entry.folderRefused : undefined;
  const pkg = entry.kind === 'ok' || entry.kind === 'error' ? entry.pkg : undefined;

  if ((entry.kind !== 'ok' && !folderRefused) || !name.startsWith('@marmeon/') || pkg?.json.name !== name) return false;
  // Names that cannot be told count as used: the check fails closed.
  if (folderRefused?.unknown) return true;
  const names = entry.kind === 'ok' ? entry.manifest.files.map((file) => file.name) : folderRefused!.names;

  return names.some((file) => findMigration(context.modules, file, SYSTEM_MODULE) !== undefined);
}

/** Whether the package of `entry` ships migrations, or may: one refused for its folder with names that cannot be told. */
const shipsMigrations = (entry: Entry) =>
  entry.kind === 'ok' ||
  (entry.kind === 'error' &&
    entry.folderRefused !== undefined &&
    (entry.folderRefused.unknown || entry.folderRefused.names.length > 0));

/**
 * Where every installed direct dependency that declares migrations stands in the app, by package name. `warnings` are declarations
 * that no direct dependency claims, and unreadable ones none exports: they change no status. `manifestError` is why
 * `marmeon-stubs.json` cannot be read (only said when a direct dependency declares migrations): without it no record can be compared.
 */
export async function packageStatus(
  root: string,
  providers: readonly ServiceProviderClass[],
): Promise<{ statuses: Status[]; warnings: string[]; manifestError?: string }> {
  const context = await inspect(root, providers);

  if (!context) return { statuses: [], warnings: [] };
  const statuses: Status[] = [];

  for (const [name, entry] of context.entries) {
    if (entry.kind === 'error') {
      statuses.push({ package: name, used: used(context, name, entry), state: 'refused', reason: entry.message });
      continue;
    }

    if (entry.kind !== 'ok') continue;
    const isUsed = used(context, name, entry);
    const planned = planOne(context, name, entry.pkg, entry.manifest, undefined);

    if ('refusal' in planned) {
      statuses.push({ package: name, used: isUsed, state: 'refused', reason: planned.refusal });
      continue;
    }

    const { changed, missing } = planned.plan;

    if (missing.length === 0) statuses.push({ package: name, used: isUsed, changed, state: 'complete' });
    else
      statuses.push({
        package: name,
        used: isUsed,
        changed,
        state: isUsed ? 'lacks' : 'unpublished',
        missing: missing.map((file) => file.name),
      });
  }

  return {
    statuses,
    warnings: context.warnings,
    manifestError:
      context.stubs.ok || ![...context.entries.values()].some(shipsMigrations) ? undefined : context.stubs.error.message,
  };
}

/** What the check and `publish` say of a migration whose file in the package changed after the app published it. */
export const changedMessage = (name: string, drift: Drift) =>
  `${name} changed ${drift.name} since you published it — your database ran the version you published, so ${drift.path} stays as it is. Compare it with node_modules/${name}/${drift.file}, write a new migration for the difference, then run marmeon publish ${name} --accept.`;

/** `changedMessage` with its code: `publish` refuses with it, the package's own command warns. */
const changedRefusal = (name: string, drift: Drift) => withCode('D27', changedMessage(name, drift));

/** The lines the list shows for a package. A reason names the package itself, so it is not prefixed again. */
const describe = (status: Status): string[] => {
  switch (status.state) {
    case 'complete':
      return [`${status.package} — complete`];
    case 'lacks':
      return [`${status.package} — lacks ${status.missing.length}: ${status.missing.join(', ')}`];
    case 'unpublished':
      return [`${status.package} — not published (${status.missing.length})`];
    case 'refused':
      return [`${status.package} — refused`, `  ${status.reason}`];
  }
};

/** Everything `publish` prints passes `printable`: names and messages that come from a package or from file names are not trusted with a terminal. */
function safe(output: CommandInput['output']): CommandInput['output'] {
  return {
    line: (text = '') => output.line(printable(text)),
    info: (text: string) => output.info(printable(text)),
    success: (text: string) => output.success(printable(text)),
    warn: (text: string) => output.warn(printable(text)),
    error: (text: string) => output.error(printable(text)),
  } as unknown as CommandInput['output'];
}

const KINDS = ['migrations', 'lang'] as const;

type Kind = (typeof KINDS)[number];

/** The kinds `--only` names; `migrations` without it. A list that is empty, has an empty entry or names another kind is an error. */
function kindsOf(only: unknown): Set<Kind> {
  if (only === undefined) return new Set<Kind>(['migrations']);
  const usage = 'marmeon publish [<package>] --only=migrations,lang';

  if (typeof only !== 'string') throw new CommandArgumentsError(`--only needs a list of kinds: ${usage}`);
  const kinds = new Set<Kind>();

  for (const name of only.split(',')) {
    const kind = KINDS.find((candidate) => candidate === name.trim());

    if (kind === undefined)
      throw new CommandArgumentsError(`--only knows ${KINDS.join(' and ')}, not ${JSON.stringify(name.trim())}: ${usage}`);
    kinds.add(kind);
  }

  return kinds;
}

/** The direct dependencies of the app that are installed, and the names the app lists; undefined when its `package.json` cannot be read. */
function installedDependencies(root: string): { names: Set<string>; installed: Installed[] } | undefined {
  const dependencies = readDependencies(root);

  if (dependencies === undefined) return undefined;
  const installed: Installed[] = [];

  for (const name of Object.keys(dependencies).sort()) {
    try {
      const pkg = PACKAGE_NAME.test(name) ? locate(name, root) : undefined;

      if (pkg) installed.push(pkg);
    } catch {
      // a package.json that cannot be read is not a package with language files
    }
  }

  return { names: new Set(Object.keys(dependencies)), installed };
}

/**
 * `marmeon publish [<package>] [--module=<name>] [--only=migrations,lang] [--check] [--accept] [--force]` copies the migrations of a direct
 * dependency of your app into a module, or with `--check` says what is missing; `--only=lang` copies the framework's texts into
 * `lang/marmeon/`. Nothing is written unless every chosen package can be published; see
 * `docs/migrations.md#publishing-the-migrations-of-a-package`. It records the migrations in `marmeon-stubs.json`; `--accept` records
 * the package's current files without writing a migration.
 */
export class PublishCommand {
  static command = 'publish';
  static description = 'Copy the migrations of your packages into your app, or check that they are there';
  static usage = '[<package>] [--module=<name>] [--only=migrations,lang] [--check] [--accept] [--force]';
  static options = {
    module: { type: 'string', short: 'm' },
    check: { type: 'boolean' },
    accept: { type: 'boolean' },
    only: { type: 'string' },
    force: { type: 'boolean' },
  } as const;

  readonly #app: Application;

  constructor(app: Application) {
    this.#app = app;
  }

  async handle(raw: CommandInput): Promise<number> {
    const input: CommandInput = { ...raw, output: safe(raw.output) };
    const name = input.args[0];
    const module = typeof input.options.module === 'string' ? input.options.module : undefined;

    if (input.args.length > 1) {
      throw new CommandArgumentsError('Pass one package at most: marmeon publish [<package>] [--module=<name>] [--check]');
    }

    if (module !== undefined && !KEBAB.test(module)) {
      throw new CommandArgumentsError('--module must be a kebab-case name: marmeon publish <package> --module=<name>');
    }

    if (module !== undefined && name === undefined) {
      throw new CommandArgumentsError('--module needs a package: marmeon publish <package> --module=<name>');
    }

    const kinds = kindsOf(input.options.only);
    const force = input.options.force === true;

    if (input.options.accept === true) {
      if (
        name === undefined ||
        input.options.check === true ||
        module !== undefined ||
        input.options.only !== undefined ||
        force
      ) {
        throw new CommandArgumentsError('--accept takes one package and no other option: marmeon publish <package> --accept');
      }

      return this.#accept(input, name);
    }

    if (input.options.check === true && kinds.has('lang')) {
      throw new CommandArgumentsError('--check covers migrations: the language files you published are yours.');
    }

    if (module !== undefined && !kinds.has('migrations'))
      throw new CommandArgumentsError('--module belongs to migrations: marmeon publish <package> --module=<name>');
    if (force && !kinds.has('lang'))
      throw new CommandArgumentsError('--force belongs to language files: marmeon publish <package> --only=lang --force');

    // With both kinds and a package, a kind the package does not ship is skipped; it is an error only to ship neither.
    let shipsMigrations = true;

    if (kinds.size === 2 && name !== undefined) {
      const probe = await planPublish(input.root, this.#app.providers, [name], module);

      shipsMigrations = !(probe.refusals.length === 1 && probe.refusals[0] === noMigrations(name));
    }

    if (kinds.has('migrations') && shipsMigrations) {
      let code: number;

      if (input.options.check === true)
        code = name === undefined ? await this.#checkUsed(input) : await this.#check(input, name, module);
      else if (name !== undefined) code = await this.#publish(input, [name], module);
      // Both kinds without a package: the language files have the last word on "Nothing to publish".
      else code = await this.#choose(input, !kinds.has('lang'));
      // The language files follow only when the migrations went through.
      if (code !== 0 || !kinds.has('lang')) return code;
    }

    return await this.#lang(input, name, force, kinds.size === 2 ? shipsMigrations : undefined);
  }

  /** `--accept`: records the migrations of the package as it ships them now, and writes none. */
  async #accept(input: CommandInput, name: string): Promise<number> {
    const { output } = input;
    const accepted = await planAccept(input.root, this.#app.providers, name);

    if ('refusal' in accepted) {
      output.error(accepted.refusal);

      return 1;
    }

    for (const warning of accepted.warnings) output.warn(warning);
    const unwritable = refusedWrite(input.root, [join(input.root, STUB_MANIFEST)]);

    if (unwritable !== undefined) {
      output.error(unwritable);

      return 1;
    }

    if ('forget' in accepted) {
      forget(input.root, accepted.forget.package);
      output.success(`${name} ${accepted.forget.reason}, so its migrations are no longer recorded in ${STUB_MANIFEST}`);

      return 0;
    }

    const { recording } = accepted;
    // Before anything is written: `record` also drops entries of migrations the app no longer has.
    const have = appMigrations(join(input.root, 'modules')).byName;

    if (!recording.files.some((file) => have.has(file.name))) {
      output.error(`Your app has none of the migrations of ${name} — nothing to accept.`);

      return 1;
    }

    const recorded = record(input.root, [recording], true);

    output.success(
      recorded.changed
        ? `Recorded the migrations of ${name} as they are now in ${STUB_MANIFEST}`
        : `Nothing to accept — ${STUB_MANIFEST} already records the migrations of ${name} as they are`,
    );

    return 0;
  }

  /** `--only=lang`: the language files of the packages that publish some, written into `lang/marmeon/`. */
  async #lang(input: CommandInput, name: string | undefined, force: boolean, optional?: boolean): Promise<number> {
    const { output, prompt } = input;
    const dependencies = installedDependencies(input.root);

    if (!dependencies) {
      output.error('The package.json of your app cannot be read.');

      return 1;
    }

    const { found, errors, warnings } = await readLangPackages(input.root, this.#app.providers, dependencies.installed);

    for (const warning of warnings) output.warn(warning);

    if (name !== undefined) {
      const installed = dependencies.installed.some((pkg) => pkg.name === name);

      if (!dependencies.names.has(name)) output.error(`${name} is not a dependency of your app — add it first.`);
      else if (!installed) output.error(`${name} is not installed in your app — install your dependencies first.`);
      else if (errors.has(name)) output.error(errors.get(name)!);
      else if (!found.has(name)) {
        // The package's migrations were published: it need not ship language files as well.
        if (optional === true) return 0;
        output.error(optional === false ? `${show(name)} ships neither migrations nor language files.` : noLang(name));
      } else return writeLang(input, found.get(name)!.pkg, found.get(name)!.lang, force);

      return 1;
    }

    for (const message of errors.values()) output.error(message);
    const statuses = [...found].map(([package_, { lang }]) => ({ package: package_, state: langState(input.root, lang) }));
    const selectable = statuses.filter((status) => status.state.present < status.state.total);

    if (!prompt.interactive) {
      for (const status of statuses) output.line(describeLang(status.package, status.state));
      if (selectable.length === 0) {
        if (errors.size > 0) return 1;
        output.success('Nothing to publish');

        return 0;
      }

      output.error('Choose on a terminal, or run marmeon publish <package> --only=lang for each of them');

      return 1;
    }

    for (const status of statuses) if (!selectable.includes(status)) output.line(describeLang(status.package, status.state));
    if (selectable.length === 0) {
      if (errors.size > 0) return 1;
      output.success('Nothing to publish');

      return 0;
    }

    const picked = await prompt.choose(
      'Publish the language files of which packages?',
      selectable.map((status) => describeLang(status.package, status.state)),
      { multiple: true },
    );

    if (picked.length === 0) {
      output.line('Nothing published');

      return 0;
    }

    for (const index of picked) {
      const { lang, pkg } = found.get(selectable[index]!.package)!;
      const code = writeLang(input, pkg, lang, force);

      if (code !== 0) return code;
    }

    return 0;
  }

  /** `--check <package>`: that package, used or not. */
  async #check(input: CommandInput, name: string, module: string | undefined): Promise<number> {
    const { plans, refusals, warnings } = await planPublish(input.root, this.#app.providers, [name], module);

    for (const warning of warnings) input.output.warn(warning);
    for (const refusal of refusals) input.output.error(refusal);
    if (refusals.length > 0) return 1;
    for (const drift of plans[0]!.changed) input.output.error(changedRefusal(name, drift));
    if (plans[0]!.changed.length > 0) return 1;
    const lacking = plans[0]!.missing;

    if (lacking.length > 0) {
      input.output.error(
        `${name} lacks ${lacking.length}: ${lacking.map((file) => file.name).join(', ')} — marmeon publish ${name} writes ${lacking.length === 1 ? 'it' : 'them'}`,
      );

      return 1;
    }

    input.output.success(`Every migration of ${name} is in your app`);

    return 0;
  }

  /** `--check` alone: the packages the app publishes from. */
  async #checkUsed(input: CommandInput): Promise<number> {
    let failed = false;
    const { statuses, warnings, manifestError } = await packageStatus(input.root, this.#app.providers);

    for (const warning of warnings) input.output.warn(warning);
    // A manifest that cannot be read is the refusal `publish` gives.
    if (manifestError !== undefined) {
      input.output.error(manifestError);
      failed = true;
    }

    for (const status of statuses) {
      if (!status.used) continue;
      for (const drift of status.changed ?? []) {
        failed = true;
        input.output.error(changedRefusal(status.package, drift));
      }

      if (status.state !== 'lacks' && status.state !== 'refused') continue;
      failed = true;
      if (status.state === 'lacks')
        input.output.error(
          `${status.package} lacks ${status.missing.length}: ${status.missing.join(', ')} — marmeon publish ${status.package}`,
        );
      else input.output.error(status.reason);
    }

    if (failed) return 1;
    input.output.success('Every package you publish from has its migrations in your app');

    return 0;
  }

  /** No package: list, and at a terminal let the person choose. */
  async #choose(input: CommandInput, announce = true): Promise<number> {
    const { output, prompt } = input;
    const { statuses, warnings, manifestError } = await packageStatus(input.root, this.#app.providers);

    for (const warning of warnings) output.warn(warning);
    // The refusal `publish <package>` gives, and `--check` too: with a record that cannot be read nothing is complete.
    if (manifestError !== undefined) {
      output.error(manifestError);

      return 1;
    }

    // A published migration that changed in its package is no "Nothing to publish": the list would otherwise call the package complete.
    const changed = statuses.flatMap((status) => (status.changed ?? []).map((drift) => changedRefusal(status.package, drift)));

    if (changed.length > 0) {
      for (const message of changed) output.error(message);

      return 1;
    }

    const selectable = statuses.filter((status) => status.state === 'lacks' || status.state === 'unpublished');

    if (statuses.length === 0 || (selectable.length === 0 && !statuses.some((status) => status.state === 'refused'))) {
      if (announce) output.success('Nothing to publish');

      return 0;
    }

    if (!prompt.interactive) {
      for (const status of statuses) for (const line of describe(status)) output.line(line);
      if (selectable.length === 0) {
        if (announce) output.success('Nothing to publish');

        return 0;
      }

      output.error('Choose on a terminal, or run marmeon publish <package> for each of them');

      return 1;
    }

    for (const status of statuses)
      if (status.state === 'complete' || status.state === 'refused') for (const line of describe(status)) output.line(line);
    if (selectable.length === 0) {
      if (announce) output.success('Nothing to publish');

      return 0;
    }

    const picked = await prompt.choose(
      'Publish the migrations of which packages?',
      selectable.map((status) => describe(status)[0]!),
      { multiple: true },
    );

    if (picked.length === 0) {
      output.line('Nothing published');

      return 0;
    }

    return await this.#publish(
      input,
      picked.map((index) => selectable[index]!.package),
      undefined,
    );
  }

  /** Plans every package, then writes: one refusal and nothing is written. */
  async #publish(input: CommandInput, packages: readonly string[], module: string | undefined): Promise<number> {
    const { plans, refusals, warnings } = await planPublish(input.root, this.#app.providers, packages, module);

    for (const warning of warnings) input.output.warn(warning);

    return write(input, packages, plans, refusals);
  }
}

/**
 * What the `make:*-table` command of a package does: `publish` for that package alone, with its module from `--module`. The
 * package is read from `packageRoot` (a `file:` URL), so the app need not list it, and its name must be a valid package name;
 * its migrations are the `static migrations` of `Provider`, its own service provider. `providers` are the providers of the app
 * (`app.providers`), which tell what its other packages ship. For the commands of the framework's packages only: it opens an existing
 * `system` module whatever the app's specification of the package, which `publish` would not. It records in
 * `marmeon-stubs.json` as `publish` does when the app lists the package and the command runs its installed copy. A record that
 * cannot be read or written, or a recorded file the package changed (D27), is a warning here and not a refusal: the record must
 * not fail a command. Returns the exit code; with nothing to write it is 0.
 */
export async function publishOwnMigrations(
  raw: CommandInput,
  packageRoot: URL,
  Provider: ServiceProviderClass,
  providers: readonly ServiceProviderClass[],
): Promise<number> {
  const input: CommandInput = { ...raw, output: safe(raw.output) };
  const unreadable = () => {
    input.output.error('The package.json of the package that runs this command cannot be read.');

    return 1;
  };
  let dir: string;
  let json: Package['json'] | undefined;

  try {
    dir = fileURLToPath(packageRoot);
    json = parsePackageJson(readFileSync(join(dir, 'package.json')));
  } catch {
    return unreadable();
  }

  // JSON that is no object (null, a list) is no package.json either.
  if (json === undefined) return unreadable();
  const name: unknown = json.name;

  if (typeof name !== 'string' || !PACKAGE_NAME.test(name)) {
    input.output.error('The package.json of the package that runs this command has no valid package name.');

    return 1;
  }

  const module = typeof input.options.module === 'string' ? input.options.module : undefined;
  const { plans, refusals, warnings } = await planPublish(input.root, [Provider, ...providers], [name], module, {
    own: { name, dir, json, Provider },
  });

  for (const warning of warnings) input.output.warn(warning);

  return write(input, [name], plans, refusals, true);
}

/** Writes the plans, in one run: a refusal and nothing is written. */
function write(
  input: CommandInput,
  packages: readonly string[],
  plans: readonly Plan[],
  refusals: readonly string[],
  own = false,
): number {
  const { output } = input;
  // A migration the app has that the package changed since: publishing on would hide it, so the developer accepts it first.
  const changed = plans.flatMap((plan) => plan.changed.map((drift) => changedRefusal(plan.package, drift)));
  // With a refusal (several packages chosen at a terminal) the output stays the refusals: the changed file is reported once they are out of the way.
  const stopped = [...refusals, ...(refusals.length === 0 && !own ? changed : [])];

  if (stopped.length > 0) {
    for (const refusal of stopped) output.error(refusal);

    return 1;
  }

  // The package's own command goes on and keeps the recorded hash, so the change stays visible until `publish --accept`.
  if (own) for (const warning of changed) output.warn(warning);

  const modules = join(input.root, 'modules');
  const before = appMigrations(modules);
  const count = plans.reduce((sum, plan) => sum + plan.missing.length, 0);
  // One clock for the run, a second apart, behind every migration the app has: a copy can never sort before one that ran.
  const timed = stampsBehind(newestMigration(modules), count, input.root);

  if ('error' in timed) {
    output.error(timed.error);

    return 1;
  }

  const unwritable = refusedWrite(input.root, writtenBy(input.root, plans, timed.stamps));

  if (unwritable !== undefined) {
    output.error(unwritable);

    return 1;
  }

  // A write that fails after the plan leaves the files before it: say which, so the person can run publish again or remove them.
  const known = new Set([...before.byName.values()].map((found) => found.path));
  const indexes = () =>
    existsSync(modules)
      ? readdirSync(modules)
          .map((module) => join(modules, module, 'index.ts'))
          .filter((file) => existsSync(file))
      : [];
  const knownIndexes = new Set(indexes());
  const bootstrap = join(input.root, 'bootstrap', 'app.ts');
  const bootstrapBefore = existsSync(bootstrap) ? readFileSync(bootstrap, 'utf8') : undefined;
  const reportWritten = () => {
    const created = [...appMigrations(modules).byName.values()].map((found) => found.path).filter((path) => !known.has(path));
    const files = [...indexes().filter((file) => !knownIndexes.has(file)), ...created].map((path) => relative(input.root, path));

    if (existsSync(bootstrap) && readFileSync(bootstrap, 'utf8') !== bootstrapBefore) files.push(relative(input.root, bootstrap));
    if (files.length > 0) output.error(`Written before it failed: ${files.join(', ')}`);
  };
  let written = 0;

  try {
    for (const plan of plans) {
      if (packages.length === 1) {
        for (const present of plan.present) output.line(`${present.path} is there — skipped`);
      }

      for (const file of plan.missing) {
        const code = publishMigration(input, {
          name: file.name,
          contents: file.contents,
          module: plan.module!,
          at: timed.stamps[written]!,
          owner: plan.owner,
          hint: false,
        });

        if (code !== 0) {
          reportWritten();

          return code;
        }

        written += 1;
      }
    }

    // Written files and files found unchanged alike: the record is what a later release is compared with.
    for (const plan of plans) if (plan.unrecorded?.warning !== undefined) output.warn(plan.unrecorded.warning);
    const recordings = plans.filter((plan) => plan.unrecorded === undefined);

    try {
      // `record` reads the manifest even for nothing, and the own command goes on with one that cannot be read.
      if (recordings.length > 0) record(input.root, recordings, false);
    } catch (error) {
      if (!own) throw error;
      // The migrations are written: the command did its job, whatever happens to the record.
      const reason = (error instanceof Error ? error.message : String(error)).replace(/\.$/, '');

      output.warn(
        `The migrations of ${packages[0]} could not be recorded in ${STUB_MANIFEST}: ${reason}. A later change will not be noticed.`,
      );
    }
  } catch (error) {
    reportWritten();
    throw error;
  }

  if (written === 0) {
    output.success(
      packages.length === 1
        ? `Nothing to publish — every migration of ${packages[0]} is in your app`
        : 'Nothing to publish — every migration of these packages is in your app',
    );

    return 0;
  }

  output.line('Then: marmeon migrate');

  return 0;
}

/** Every path `write` creates or edits for `plans`, a folder before what lies in it. `stamps` holds one per missing file, in order. */
function writtenBy(root: string, plans: readonly Plan[], stamps: readonly Date[]): string[] {
  const modules = join(root, 'modules');
  const paths: string[] = [];
  let next = 0;

  for (const plan of plans) {
    if (plan.missing.length === 0) continue;
    const directory = join(modules, plan.module!);

    paths.push(modules, directory, join(directory, 'index.ts'), join(directory, 'migrations'));
    for (const file of plan.missing) paths.push(migrationFile(directory, file.name, stamps[next++]!));
    // A module that is created is registered there.
    if (!existsSync(directory)) paths.push(join(root, 'bootstrap', 'app.ts'));
  }

  if (plans.some((plan) => plan.unrecorded === undefined)) paths.push(join(root, STUB_MANIFEST));

  return paths;
}

/**
 * Records the migrations of `recordings` that the app has in `marmeon-stubs.json`, one set per package and directory in the package.
 * A migration is found by its name, in any set of the package, so a release that renumbers or moves its files is the same migration.
 * A file the app has equal to the package's, or that is already recorded, is entered; with `accept`, every file the app has, as the
 * package ships it now, and the entries the name had in other sets are dropped. A file already recorded keeps its hash, so a changed
 * package file is never recorded unseen; a file in `missing`, which this run has written, takes the hash of what was written. Entries
 * of files the app no longer has are dropped. The version of a set moves only when its entries change. A set that holds a file that is
 * no migration is never rewritten. A failure throws: the plan has checked what can be.
 */
function record(root: string, recordings: readonly Recording[], accept: boolean): { changed: boolean; files: number } {
  const manifest = readStubs(root);

  // `publish` has refused a manifest that cannot be read before anything was written, and the own command has left the package out;
  // only one that changes between planning and here gets this far, and no test covers that.
  if (!manifest.ok) throw new Error(manifest.error.message);
  const byName = appMigrations(join(root, 'modules')).byName;
  let changed = false;
  let files = 0;

  for (const recording of recordings) {
    const written = new Set(recording.missing?.map((file) => file.name));
    const original = new Map<string, Readonly<Record<string, { stub: string; sha256: string }>>>();
    const sets = new Map<string, Map<string, { stub: string; sha256: string }>>();

    for (const [key, set] of Object.entries(manifest.value?.sets ?? {})) {
      // A set that holds a file that is no migration is not `publish`'s: it stays as it is.
      if (set.package !== recording.package || Object.values(set.files).some((entry) => !isMigrationStub(entry.stub))) continue;
      original.set(key, set.files);
      sets.set(key, new Map(Object.entries(set.files)));
    }

    for (const file of recording.files) {
      const found = byName.get(file.name);

      if (found === undefined) continue;
      const hash = stubHash(file.contents);
      const before = recordsOf(manifest.value, recording.package, file.name);
      // With a record and no `accept` the recorded hash stays: a file of the package that changed is not recorded by a publish that did not look at it.
      const kept = before.find((record) => record.sha256 === hash) ?? before[0];
      const sha256 = accept || written.has(file.name) ? hash : (kept?.sha256 ?? (hashes(found.path, hash) ? hash : undefined));

      if (sha256 === undefined) continue;
      for (const entries of sets.values())
        for (const [path, entry] of entries) if (migrationName(entry.stub) === file.name) entries.delete(path);
      const key = `${recording.package}:${posix.dirname(file.file)}`;

      if (!sets.has(key)) sets.set(key, new Map());
      sets.get(key)!.set(appPath(root, found.path), { stub: file.file, sha256 });
      files += 1;
    }

    for (const [key, entries] of sets) {
      // A migration the app links to a file inside the project is still there; only one that is really gone, or links out, loses its entry.
      for (const path of [...entries.keys()])
        if (escapesRoot(root, path) !== undefined || statSync(join(root, path), { throwIfNoEntry: false })?.isFile() !== true)
          entries.delete(path);
      const before = original.get(key);
      const same =
        before !== undefined &&
        Object.keys(before).length === entries.size &&
        Object.entries(before).every(
          ([path, entry]) => entries.get(path)?.stub === entry.stub && entries.get(path)?.sha256 === entry.sha256,
        );

      if (same || (before === undefined && entries.size === 0)) continue;
      // `unrecordable` has set a package without a recordable version aside before anything was written.
      const result = recordStubSet(root, key, {
        package: recording.package,
        version: recording.version!,
        files: [...entries].map(([path, entry]) => ({ path, stub: entry.stub, sha256: entry.sha256 })),
      });

      if (!result.ok) throw new Error(result.error.message);
      changed = true;
    }
  }

  return { changed, files };
}

/**
 * Removes the migration entries of `name` from `marmeon-stubs.json`, for a package that can no longer be recorded. Other files of its
 * sets stay, and so does each set's version.
 */
function forget(root: string, name: string): void {
  const manifest = readStubs(root);

  // `planAccept` has refused a manifest that cannot be read; only one that changes in between gets here.
  if (!manifest.ok) throw new Error(manifest.error.message);
  for (const [key, set] of Object.entries(manifest.value?.sets ?? {})) {
    if (set.package !== name) continue;
    const kept = Object.entries(set.files).filter(([, entry]) => !isMigrationStub(entry.stub));

    if (kept.length === Object.keys(set.files).length) continue;
    const result = recordStubSet(root, key, {
      package: name,
      version: set.version,
      files: kept.map(([path, entry]) => ({ path, stub: entry.stub, sha256: entry.sha256 })),
    });

    if (!result.ok) throw new Error(result.error.message);
  }
}
