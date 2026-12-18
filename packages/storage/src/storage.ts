import { lstatSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, resolve, sep } from 'node:path';
import { token, type Clock, type Resolver } from '@marmeon/core';
import type {
  CheckDiskName,
  DefaultDiskName,
  DiskDriverFactory,
  DiskFor,
  DiskNameInput,
  DiskOptions,
  StorageOptions,
} from './config.ts';
import type {
  Disk,
  DiskDriver,
  FileContents,
  ListOptions,
  OpenedFile,
  OpenOptions,
  PutOptions,
  TemporaryUrlOptions,
  Visibility,
} from './disk.ts';
import { forDriver } from './contents.ts';
import { normalizeDirectory, normalizeKey } from './keys.ts';
import { frameworkDisk } from './framework-disks.ts';
import { checkRange, confirmedRange, wholeFile, withoutRange } from './ranges.ts';
import { LocalDisk } from './drivers/local.ts';
import { MemoryDisk } from './drivers/memory.ts';
import { S3Disk, s3BaseUrl } from './drivers/s3.ts';
import { didYouMean, StorageError, StorageSetupError } from './errors.ts';
import type { TemporaryUrls } from './temporary.ts';
import { withCode } from '@marmeon/core/internal';

/**
 * The app's disks, injected as `Storage`: `storage.disk('public')` (typed by the app's `StorageTypes`, so a wrong name is a
 * type error), or `storage.disk()` for the default disk. Given to your code, not meant to be implemented — a later release may
 * add a member.
 */
export interface Storage {
  /** The disk `name` — built on first use (default: the configured default disk). */
  disk<const N extends DiskNameInput = DefaultDiskName>(name?: CheckDiskName<N>): DiskFor<N>;
  /** The configured disks' names. */
  readonly names: readonly string[];
}
export const Storage = token<Storage>('Storage');

export interface StorageDependencies {
  /** The app root — relative local roots are relative to it. */
  readonly root: string;
  readonly clock: Clock;
  readonly temporaryUrls: TemporaryUrls;
  /** The disk drivers that providers bring, by name (`static diskDrivers`). */
  readonly drivers?: ReadonlyMap<string, DiskDriverFactory>;
  /** What a provider's disk driver reads its own configuration from. */
  readonly container?: Resolver;
}

/** The names the framework's own disks answer to — a provider cannot bring a driver under one of them. */
export const BUILT_IN_DISK_DRIVERS = ['local', 's3', 'memory'] as const;

/** Every function a driver's disk must have: a key per member of {@link DiskDriver}, so a new member cannot be forgotten here. */
const DISK_MEMBERS = Object.keys({
  put: true,
  get: true,
  text: true,
  stream: true,
  open: true,
  exists: true,
  delete: true,
  move: true,
  copy: true,
  size: true,
  mimeType: true,
  lastModified: true,
  list: true,
  url: true,
  temporaryUrl: true,
} satisfies Record<
  Exclude<keyof DiskDriver, 'name' | 'visibility' | 'close' | 'acceptsRanges'>,
  true
>) as readonly (keyof DiskDriver)[];

/**
 * A disk of a provider's driver, as the app gets it: every key is checked here ({@link normalizeKey}) before the driver sees it,
 * `url()` of a private disk is refused here and never reaches the driver, `name` and `visibility` are the configured ones, and a
 * `temporaryUrl()` of a private disk that comes back empty is refused. The driver's disk is held privately and each member
 * delegated, so nothing depends on what kind of object the driver returned.
 */
class GuardedDisk implements Disk {
  // Private fields with getters: an assignment to `visibility` (a plain field would take it) never unlocks `url()`.
  readonly #name: string;
  readonly #visibility: Visibility;
  readonly #disk: DiskDriver;
  readonly #ranges: boolean;

  get name(): string {
    return this.#name;
  }

  get visibility(): Visibility {
    return this.#visibility;
  }

  constructor(name: string, visibility: Visibility, made: unknown) {
    const disk = made as Partial<DiskDriver> | null | undefined;
    const missing = DISK_MEMBERS.filter((member) => typeof disk?.[member] !== 'function');

    if (typeof disk !== 'object' || disk === null || missing.length > 0) {
      throw new StorageSetupError(
        withCode(
          'S2',
          `The driver of the disk "${name}" must return a DiskDriver with ${DISK_MEMBERS.join(', ')}, name and visibility${missing.length > 0 ? ` — missing: ${missing.join(', ')}` : ''}.`,
        ),
      );
    }

    if (disk.name !== name) {
      throw new StorageSetupError(
        withCode(
          'S2',
          `The driver of the disk "${name}" returned a disk named "${String(disk.name)}" — name must be the disk's name from the configuration.`,
        ),
      );
    }

    if (disk.visibility !== visibility) {
      throw new StorageSetupError(
        withCode(
          'S2',
          `The disk "${name}" is ${visibility} in the configuration, but its driver returned a ${String(disk.visibility)} disk — it must keep the configured visibility.`,
        ),
      );
    }

    this.#name = name;
    this.#visibility = visibility;
    this.#disk = disk as unknown as DiskDriver;
    this.#ranges = disk.acceptsRanges === true;
  }

  async put(key: string, contents: FileContents, options?: PutOptions): Promise<void> {
    return this.#disk.put(normalizeKey(key), contents, options);
  }

  async get(key: string): Promise<Uint8Array> {
    return this.#disk.get(normalizeKey(key));
  }

  async text(key: string): Promise<string> {
    return this.#disk.text(normalizeKey(key));
  }

  async stream(key: string): Promise<ReadableStream<Uint8Array>> {
    return this.#disk.stream(normalizeKey(key));
  }

  async open(key: string, options?: OpenOptions): Promise<OpenedFile> {
    const checked = normalizeKey(key);
    const asked = options?.range;
    const range = asked === undefined ? undefined : checkRange(asked);

    // A driver that did not opt in never gets the argument, whatever its own second parameter means.
    if (!this.#ranges) return withoutRange(await this.#disk.open(checked), range !== undefined);
    if (range === undefined) return wholeFile(await this.#disk.open(checked));

    return confirmedRange(range, await this.#disk.open(checked, { range }));
  }

  async exists(key: string): Promise<boolean> {
    return this.#disk.exists(normalizeKey(key));
  }

  async delete(key: string): Promise<boolean> {
    return this.#disk.delete(normalizeKey(key));
  }

  async move(from: string, to: string): Promise<void> {
    return this.#disk.move(normalizeKey(from), normalizeKey(to));
  }

  async copy(from: string, to: string): Promise<void> {
    return this.#disk.copy(normalizeKey(from), normalizeKey(to));
  }

  async size(key: string): Promise<number> {
    return this.#disk.size(normalizeKey(key));
  }

  async mimeType(key: string): Promise<string> {
    return this.#disk.mimeType(normalizeKey(key));
  }

  async lastModified(key: string): Promise<Date> {
    return this.#disk.lastModified(normalizeKey(key));
  }

  async list(directory = '', options?: ListOptions): Promise<string[]> {
    return this.#disk.list(normalizeDirectory(directory), options);
  }

  url(key: string): string {
    const checked = normalizeKey(key);

    if (this.#visibility === 'private') {
      throw new StorageError(
        `The disk "${this.#name}" is private: its files have no public URL — use temporaryUrl(key, { expiresIn }).`,
      );
    }

    return this.#disk.url(checked);
  }

  async temporaryUrl(key: string, options: TemporaryUrlOptions): Promise<string> {
    const url = await this.#disk.temporaryUrl(normalizeKey(key), forDriver(options));

    if (typeof url !== 'string' || url === '')
      throw new StorageError(`The driver of the disk "${this.name}" returned no URL from temporaryUrl().`);

    return url;
  }

  async close(): Promise<void> {
    await this.#disk.close?.();
  }
}

/** A disk's visibility, `private` unless configured `public`. */
export function visibilityOf(options: DiskOptions): Visibility {
  return options.visibility === 'public' ? 'public' : 'private';
}

/** The absolute root of a local disk, normalized: no `..` reaches the kernel, which would follow a link before it, and the startup check compares this very string. */
export function localRoot(appRoot: string, root: string): string {
  return resolve(appRoot, root);
}

/**
 * A path's real path: its deepest existing part resolved by the system, the parts that do not exist yet appended. A root that is
 * created later nests with one that exists now, so both must be compared where they will lie (symlinked roots compare by where they lead).
 * Only a part that is not there walks up: a link to nothing (it would be created where it points) or a part that cannot be inspected stops the start.
 */
function realOrSelf(path: string): string {
  const missing: string[] = [];

  for (let existing = path; ; existing = dirname(existing)) {
    try {
      return resolve(realpathSync.native(existing), ...missing);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;

      if (code === 'ENOENT' && lstatSync(existing, { throwIfNoEntry: false })?.isSymbolicLink()) {
        throw new StorageSetupError(
          withCode(
            'S2',
            `The local root ${path} runs through ${existing}, a link to nothing — its files would be created where it points. Remove or fix the link.`,
          ),
        );
      }

      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        throw new StorageSetupError(
          withCode('S2', `The local root ${path} cannot be inspected (${existing}: ${code ?? 'error'}).`),
        );
      }

      const parent = dirname(existing);

      if (parent === existing) return path;
      missing.unshift(basename(existing));
    }
  }
}

function nests(a: string, b: string): boolean {
  const withSep = (path: string) => (path.endsWith(sep) ? path : path + sep);

  return a === b || a.startsWith(withSep(b)) || b.startsWith(withSep(a));
}

/** Why uploads:prune must not sweep the uploads disk, the other disk it could share storage with, and what stopped the comparison. */
export interface SweepConflict {
  /** A phrase that takes the disk's name after it (`it shares its directory with the disk`), or stands alone without `disk`. */
  readonly reason: string;
  readonly disk?: string;
  /** What went wrong, when the comparison itself failed. */
  readonly cause?: string;
}

/** Whether `inner` is `outer` or lies below it. */
function within(inner: string, outer: string): boolean {
  return inner === outer || inner.startsWith(outer.endsWith(sep) ? outer : outer + sep);
}

/** What the file system calls a directory: its device and inode (`undefined` for a path that is not there). */
type DirectoryId = (path: string) => { readonly dev: bigint; readonly ino: bigint } | undefined;

const directoryId: DirectoryId = (path) => statSync(path, { bigint: true, throwIfNoEntry: false });

/**
 * Whether `outer` is one of the directories `inners` (paths of one root, as written and as resolved) or a parent of one, under another
 * name (a case-insensitive or bind-mounted path that `realpath` keeps apart): the same device and inode. An error other than a
 * missing path, or an inode of 0, proves nothing and throws.
 */
function sameDirectoryAbove(inners: readonly string[], outer: string, idOf: DirectoryId): boolean {
  const idAt = (path: string) => {
    try {
      const id = idOf(path);

      if (id !== undefined && id.ino === 0n) throw new StorageError(`the inode of ${path} is not known`);

      return id;
    } catch (error) {
      if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return undefined;
      throw error;
    }
  };
  const wanted = idAt(outer);

  if (wanted === undefined) return false;

  for (const inner of inners) {
    for (let path = inner; ; path = dirname(path)) {
      const found = idAt(path);

      if (found?.dev === wanted.dev && found?.ino === wanted.ino) return true;
      if (dirname(path) === path) break;
    }
  }

  return false;
}

/**
 * Whether the sweep of `uploads:prune` (it deletes files in the form of an upload key at the root of the uploads disk) could reach
 * files of another disk: the uploads disk is the default disk, or another disk's storage is the uploads root or above it (a local root
 * compared by its resolved path, its real path and its device and inode; an S3 bucket of the same name, whatever its endpoint, with a
 * prefix equal to the uploads prefix or above it). A disk of a driver that is not built in, or a comparison that fails, counts as a
 * conflict: nothing is proved, so nothing is swept. Reads the configuration and, for local roots, the file system; no disk is built.
 */
export function sweepConflict(
  options: StorageOptions,
  appRoot: string,
  name: string,
  idOf: DirectoryId = directoryId,
): SweepConflict | undefined {
  if (options.default === name) return { reason: 'it is the default disk' };
  const uploads = options.disks[name];

  if (uploads === undefined) return { reason: 'it is not configured' };
  const builtIn = (disk: DiskOptions) => (BUILT_IN_DISK_DRIVERS as readonly string[]).includes(disk.driver);

  if (!builtIn(uploads)) {
    return { reason: 'its driver is not built in, so its storage cannot be compared with the other disks' };
  }

  for (const [other, disk] of Object.entries(options.disks)) {
    if (other === name) continue;
    if (!builtIn(disk)) {
      return {
        reason: 'its storage cannot be compared with the disk',
        disk: other,
        cause: `the driver "${String(disk.driver)}" is not built in`,
      };
    }

    try {
      if (uploads.driver === 'local' && disk.driver === 'local') {
        const [inner, outer] = [localRoot(appRoot, uploads.root), localRoot(appRoot, disk.root)];

        const [realInner, realOuter] = [realOrSelf(inner), realOrSelf(outer)];

        if (within(inner, outer) || within(realInner, realOuter) || sameDirectoryAbove([inner, realInner], outer, idOf)) {
          return { reason: 'it shares its directory with the disk', disk: other };
        }
      } else if (uploads.driver === 's3' && disk.driver === 's3') {
        if (!uploads.bucket || !disk.bucket) {
          return { reason: 'its storage cannot be compared with the disk', disk: other, cause: 'a bucket is not set' };
        }

        // The same bucket name counts whatever the endpoints say: one store can be written as `undefined`, an AWS URL or a port.
        if (uploads.bucket !== disk.bucket) continue;
        const [inner, outer] = [normalizeDirectory(uploads.root ?? ''), normalizeDirectory(disk.root ?? '')];

        if (outer === '' || inner === outer || inner.startsWith(`${outer}/`)) {
          return { reason: 'it shares its bucket and prefix with the disk', disk: other };
        }
      }
    } catch (error) {
      return {
        reason: 'its storage cannot be compared with the disk',
        disk: other,
        cause: error instanceof Error ? error.message : String(error),
      };
    }
  }

  return undefined;
}

/**
 * Checks the configuration at startup: the default disk exists, every driver is known (built in, or one of `drivers` — the names
 * providers bring), a private disk has no `url`, a public local disk's `url` is a path or an absolute URL — and **no private local disk shares a directory with a public
 * one** (the same root, or one inside the other): its files would be served under the public disk's URL.
 */
export function checkStorage(options: StorageOptions, appRoot: string, drivers: Iterable<string> = []): void {
  const known = [...BUILT_IN_DISK_DRIVERS, ...drivers];
  const names = Object.keys(options.disks);

  if (names.length === 0) throw new StorageSetupError(withCode('S2', 'The storage configuration has no disks.'));
  if (!Object.hasOwn(options.disks, options.default)) {
    throw new StorageSetupError(
      withCode(
        'S2',
        `The default disk "${options.default}" is not configured — the disks: ${names.join(', ')}.${didYouMean(options.default, names)}`,
      ),
    );
  }

  for (const [name, disk] of Object.entries(options.disks)) {
    if (!known.includes(disk.driver)) {
      throw new StorageSetupError(
        withCode(
          'S2',
          `The disk "${name}" has an unknown driver "${String(disk.driver)}" — the drivers: ${known.join(', ')}.${didYouMean(String(disk.driver), known)}`,
        ),
      );
    }

    if (disk.visibility !== undefined && disk.visibility !== 'public' && disk.visibility !== 'private') {
      throw new StorageSetupError(
        withCode('S2', `The disk "${name}" has an unknown visibility "${String(disk.visibility)}" — public or private.`),
      );
    }

    if (visibilityOf(disk) === 'private' && disk.url !== undefined) {
      throw new StorageSetupError(
        withCode(
          'S2',
          `The disk "${name}" is private but has a url — private files are never public: remove url (and use temporaryUrl()), or make the disk public.`,
        ),
      );
    }

    if (
      disk.url !== undefined &&
      (disk.driver === 'local' || disk.driver === 'memory') &&
      !disk.url.startsWith('/') &&
      !/^https?:\/\//.test(disk.url)
    ) {
      throw new StorageSetupError(
        withCode('S2', `The url of the disk "${name}" must be a path ("/storage") or an absolute URL, not "${disk.url}".`),
      );
    }

    if (disk.driver === 'local' && (typeof disk.root !== 'string' || disk.root === ''))
      throw new StorageSetupError(withCode('S2', `The local disk "${name}" needs a root directory.`));
  }

  const local = Object.entries(options.disks).flatMap(([name, disk]) =>
    disk.driver === 'local' ? [{ name, visibility: visibilityOf(disk), root: realOrSelf(localRoot(appRoot, disk.root)) }] : [],
  );

  for (const open of local.filter((disk) => disk.visibility === 'public')) {
    for (const closed of local.filter((disk) => disk.visibility === 'private')) {
      if (nests(open.root, closed.root)) {
        throw new StorageSetupError(
          withCode(
            'S2',
            `The private disk "${closed.name}" and the public disk "${open.name}" share a directory (${closed.root} / ${open.root}) — private files would be served as public. Give them separate directories.`,
          ),
        );
      }
    }
  }

  // The same on S3: one bucket (on one endpoint), the prefix of one inside the other's — the public one's URLs (and the bucket policy
  // that makes them public) reach the private files.
  const buckets = Object.entries(options.disks).flatMap(([name, disk]) =>
    disk.driver === 's3' && disk.bucket
      ? [
          {
            name,
            visibility: visibilityOf(disk),
            at: `${disk.endpoint ?? ''} ${disk.bucket}`,
            root: (disk.root ?? '').replace(/^\/+|(?<!\/)\/+$/g, ''),
          },
        ]
      : [],
  );

  for (const open of buckets.filter((disk) => disk.visibility === 'public')) {
    for (const closed of buckets.filter((disk) => disk.visibility === 'private' && disk.at === open.at)) {
      if (open.root === '' || closed.root === '' || nests(`${open.root}/`, `${closed.root}/`)) {
        throw new StorageSetupError(
          withCode(
            'S2',
            `The private disk "${closed.name}" and the public disk "${open.name}" share a prefix of one bucket ("${closed.root}" / "${open.root}") — private files would be served as public. Give them separate prefixes (root) or buckets.`,
          ),
        );
      }
    }
  }
}

/** The `Storage` of the app: builds each disk on first use from its configuration. */
export class StorageManager implements Storage {
  readonly #options: StorageOptions;
  readonly #dependencies: StorageDependencies;
  readonly #disks = new Map<string, Disk>();

  constructor(options: StorageOptions, dependencies: StorageDependencies) {
    this.#options = options;
    this.#dependencies = dependencies;
  }

  get names(): readonly string[] {
    return Object.keys(this.#options.disks);
  }

  get defaultDisk(): string {
    return this.#options.default;
  }

  disk<const N extends DiskNameInput = DefaultDiskName>(name?: CheckDiskName<N>): DiskFor<N> {
    return this.named((name as string | undefined) ?? this.#options.default) as DiskFor<N>;
  }

  /** The disk `name`, untyped — for names from configuration or the URL (an unknown one throws {@link StorageError}). */
  named(name: string): Disk {
    let disk = this.#disks.get(name);

    if (!disk) {
      disk = frameworkDisk(this.build(name, this.options(name)));
      this.#disks.set(name, disk);
    }

    return disk;
  }

  /**
   * Builds every disk of a driver a provider brought, so that a factory's error — and a disk that breaks the contract — stops
   * the start instead of the first request.
   */
  verify(): void {
    for (const [name, options] of Object.entries(this.#options.disks)) {
      if (!(BUILT_IN_DISK_DRIVERS as readonly string[]).includes(options.driver)) this.named(name);
    }
  }

  /** @internal Why `uploads:prune` must not sweep the disk `name`, if it could share storage with another disk; `undefined` when nothing says so. */
  sweepConflict(name: string): SweepConflict | undefined {
    return sweepConflict(this.#options, this.#dependencies.root, name);
  }

  /** The configuration of the disk `name` — or a {@link StorageError} with the known names. */
  options(name: string): DiskOptions {
    if (!Object.hasOwn(this.#options.disks, name)) {
      throw new StorageError(`No disk "${name}" — the disks: ${this.names.join(', ')}.${didYouMean(name, this.names)}`);
    }

    return this.#options.disks[name]!;
  }

  /** Builds a disk from its configuration (the fake builds memory disks instead). */
  protected build(name: string, options: DiskOptions): Disk {
    const { clock, temporaryUrls, root } = this.#dependencies;
    const visibility = visibilityOf(options);

    switch (options.driver) {
      case 'local':
        return new LocalDisk({ name, root: localRoot(root, options.root), visibility, url: options.url, temporaryUrls });
      case 'memory':
        return new MemoryDisk({ name, visibility, url: options.url, temporaryUrls, clock });
      case 's3':
        return new S3Disk({ name, options, visibility, clock });
      default:
        return this.#custom(name, options);
    }
  }

  /** The disk a provider's driver makes. `verify()` builds every one at the start, so a failing factory never runs again later. */
  #custom(name: string, options: DiskOptions): Disk {
    const { drivers, container, root } = this.#dependencies;
    const driver = String(options.driver);
    const factory = drivers?.get(driver);

    if (!factory || !container) {
      throw new StorageSetupError(
        withCode(
          'S2',
          `The disk "${name}" has an unknown driver "${driver}" — the drivers: ${[...BUILT_IN_DISK_DRIVERS, ...(drivers?.keys() ?? [])].join(', ')}.`,
        ),
      );
    }

    return new GuardedDisk(name, visibilityOf(options), factory(options, { name, root, container }));
  }

  /** Builds a memory disk like the configured one — for the fake. */
  protected memory(name: string, options: DiskOptions): Disk {
    const { clock, temporaryUrls } = this.#dependencies;
    const visibility = visibilityOf(options);
    const url =
      options.driver === 's3' ? (visibility === 'public' && options.bucket ? s3BaseUrl(options) : undefined) : options.url;

    return new MemoryDisk({ name, visibility, url, temporaryUrls, clock });
  }

  /** Closes every built disk that has a `close()` (S3 clients, a driver's connections). */
  async close(): Promise<void> {
    await Promise.all([...this.#disks.values()].map((disk) => disk.close?.()));
  }
}
