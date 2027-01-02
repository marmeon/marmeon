import { randomUUID } from 'node:crypto';
import { existsSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { TestClock } from '@marmeon/core/testing';
import { sql, type Connections } from '@marmeon/database';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeS3 } from './__fixtures__/s3-fake.ts';
import { uploadDrivers, uploadsDatabase, type UploadsDatabase } from './__fixtures__/uploads-db.ts';
import type { Disk, ListOptions } from './disk.ts';
import { LocalDisk } from './drivers/local.ts';
import { MemoryDisk } from './drivers/memory.ts';
import { S3Disk } from './drivers/s3.ts';
import { FileNotFoundError } from './errors.ts';
import { UPLOADS_TABLE } from './index.ts';
import type { DiskOptions, StorageOptions } from './config.ts';
import { sweepConflict, type SweepConflict } from './storage.ts';
import { NO_TEMPORARY_URLS } from './temporary.ts';
import { PruneUploadsCommand } from './uploads/commands.ts';
import { TemporaryUploads } from './uploads/service.ts';
import { TemporaryUpload } from './uploads/temporary-upload.ts';
import { tempDir } from '../../../scripts/test/temp-dir.js';

// A printed failure asks the app for its redactor: this one has none, so the core lists mask.
const NO_APP = { definition: {}, container: { has: () => false } } as never;

const HOUR = 3_600_000;
const LIFETIME = 2 * HOUR;
const DAY = 24 * HOUR;
const CSV = new TextEncoder().encode('name;email\nAda;ada@example.com\n');
const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const SCOPE = { session: 's', route: 'import.preview', field: 'file' };

/** A memory disk that records what the sweep asks of it and fails on demand. */
class ProbeDisk extends MemoryDisk {
  readonly calls: { method: 'list' | 'lastModified' | 'delete'; key: string; options?: ListOptions | undefined }[] = [];
  listError: unknown;
  /** Which call rejects with `undefined` (a disk that gives no reason). */
  rejectsWithNothing: 'list' | 'delete' | undefined;
  /** Runs after the keys are listed and before `list` returns them. */
  afterList: ((keys: string[]) => Promise<void>) | undefined;
  /** What `lastModified` answers instead of the real time: a date, or an error to throw. */
  timeOf = new Map<string, Date | Error>();
  deleteError: unknown;
  /** Deletes that fail with `disk unavailable`. */
  failures = 0;
  /** While set, `move` waits for it — a slow `store()`; `moving` says it got there. */
  moveGate: Promise<void> | undefined;
  moving: Promise<void>;
  #move!: () => void;

  constructor(config: ConstructorParameters<typeof MemoryDisk>[0]) {
    super(config);
    this.moving = new Promise((resolve) => (this.#move = resolve));
  }

  override async list(directory?: string, options?: ListOptions): Promise<string[]> {
    this.calls.push({ method: 'list', key: directory ?? '', options });
    if (this.rejectsWithNothing === 'list') return Promise.reject();
    if (this.listError !== undefined) throw this.listError;
    const keys = await super.list(directory, options);

    await this.afterList?.(keys);

    return keys;
  }

  override async lastModified(key: string): Promise<Date> {
    this.calls.push({ method: 'lastModified', key });
    const planned = this.timeOf.get(key);

    if (planned instanceof Error) throw planned;

    return planned ?? super.lastModified(key);
  }

  override async delete(key: string): Promise<boolean> {
    this.calls.push({ method: 'delete', key });
    if (this.rejectsWithNothing === 'delete') return Promise.reject();
    if (this.deleteError !== undefined) throw this.deleteError;
    if (this.failures > 0) {
      this.failures--;
      throw new Error('disk unavailable');
    }

    return super.delete(key);
  }

  override async move(from: string, to: string): Promise<void> {
    if (this.moveGate) {
      this.#move();
      await this.moveGate;
    }

    return super.move(from, to);
  }

  keysOf(method: 'list' | 'lastModified' | 'delete'): string[] {
    return this.calls.filter((call) => call.method === method).map((call) => call.key);
  }
}

// Runs on Postgres when MARMEON_TEST_PGSQL_URL is set (`pnpm test:pgsql`) and on MySQL when MARMEON_TEST_MYSQL_URL is (`pnpm test:mysql`).
describe.each(uploadDrivers)('uploads:prune sweeps the uploads disk for files without a row, on %s', (driver) => {
  let directory: string;
  let connections: Connections;
  let database: UploadsDatabase;
  let clock: TestClock;

  beforeEach(async () => {
    directory = tempDir('marmeon-uploads-orphans-');
    clock = new TestClock();
    clock.freeze();
    database = await uploadsDatabase(driver, directory);
    connections = database.connections;
  });
  afterEach(async () => {
    await database.close();
    rmSync(directory, { recursive: true, force: true });
  });

  const config = (name = 'uploads') => ({
    name,
    visibility: 'private' as const,
    url: undefined,
    temporaryUrls: NO_TEMPORARY_URLS,
  });
  const probe = () => new ProbeDisk({ ...config(), clock });
  const local = (name: string) => new LocalDisk({ ...config(), root: join(directory, name) });
  /** The statements that read rows (`selectFrom`) since the test began. */
  let reads = 0;
  const counted = () => {
    const found = database.db();

    return {
      driver: found.driver,
      db: new Proxy(found.db, {
        get(target, key) {
          if (key === 'selectFrom') reads++;
          const value = Reflect.get(target, key, target);

          return typeof value === 'function' ? value.bind(target) : value;
        },
      }),
    };
  };
  const service = (disk: Disk, sweepConflict: () => SweepConflict | undefined = () => undefined, sendWithinSeconds = 900) =>
    new TemporaryUploads({
      sql,
      db: counted as never,
      disk: () => disk,
      sweepConflict,
      clock,
      keys: [new Uint8Array(32).fill(7)],
      lifetimeMilliseconds: LIFETIME,
      sendWithinSeconds,
      maxOpen: 20,
      maxOpenBytes: 1024 * 1024 * 1024,
      maxOpenTotalBytes: 0,
      receiveUrl: (id) => `/_marmeon/uploads/${id}`,
    });
  const stream = (contents: Uint8Array) =>
    new ReadableStream<Uint8Array>({ start: (controller) => (controller.enqueue(contents), controller.close()) });
  const target = (uploads: TemporaryUploads, size = CSV.byteLength) =>
    uploads.target({
      route: SCOPE.route,
      field: SCOPE.field,
      rule: { maxBytes: 1000, mime: undefined },
      session: 's',
      name: 'data.csv',
      size,
    });
  const rowOf = async (id: string) =>
    connections
      .get()
      .selectFrom(UPLOADS_TABLE as never)
      .selectAll()
      .where('id' as never, '=', id as never)
      .executeTakeFirst();
  /** The only hand-made rows of this file: a row for `id` that no prune of the row phase touches. */
  const rowValues = (id: string, diskName = 'uploads') => ({
    id,
    session: 's',
    route: SCOPE.route,
    field: SCOPE.field,
    disk: diskName,
    key: id,
    name: 'data.csv',
    max_bytes: 1000,
    size: 10,
    created_at: clock.now(),
    expires_at: clock.now() + 100 * DAY,
    started_at: null,
    uploaded_at: null,
    consumed_at: null,
  });
  const insertRows = async (ids: string[], diskName = 'uploads') => {
    for (let from = 0; from < ids.length; from += 50) {
      await connections
        .get()
        .insertInto(UPLOADS_TABLE as never)
        .values(ids.slice(from, from + 50).map((id) => rowValues(id, diskName)) as never)
        .execute();
    }
  };

  /** An upload sent and checked, as the request that received the form sees it. */
  async function checked(uploads: TemporaryUploads) {
    const { token } = await target(uploads);
    const id = token.slice(3, 39);

    await uploads.receive(id, 's', stream(CSV), undefined);
    const found = await uploads.resolve(token, SCOPE);

    expect(found).toBeInstanceOf(TemporaryUpload);

    return { upload: found as TemporaryUpload, token, id };
  }

  const prune = (uploads: TemporaryUploads, hours = 24) => uploads.prune(clock.now() - hours * HOUR);

  /** Runs the command and returns what it printed and its exit code. */
  async function run(uploads: TemporaryUploads, options: Record<string, unknown> = {}) {
    const command = new PruneUploadsCommand(uploads, clock, { lifetimeMinutes: 120 } as never, NO_APP);
    const lines: string[] = [];
    const output = {
      success: (line: string) => lines.push(`success: ${line}`),
      warn: (line: string) => lines.push(`warn: ${line}`),
      error: (line: string) => lines.push(`error: ${line}`),
    };
    const code = await command.handle({ options, args: [], output } as never);

    return { lines, code };
  }

  it('a file left on one server whose row another server took is deleted from its own disk a day after it was written', async () => {
    const diskA = local('a');
    const diskB = local('b');
    const [a, b] = [service(diskA), service(diskB)];
    const { id } = await checked(b);
    const file = join(diskB.root, id);

    expect(existsSync(file)).toBe(true);
    clock.travel({ milliseconds: LIFETIME + 1000 });
    expect(await prune(a)).toMatchObject({ pruned: 1, failed: 0 });
    expect(existsSync(file)).toBe(true);
    clock.travel({ milliseconds: 23 * HOUR - LIFETIME - 1000 });
    expect(await prune(b)).toMatchObject({ orphans: { deleted: 0, failed: 0 } });
    expect(existsSync(file)).toBe(true);
    clock.travel({ milliseconds: 2 * HOUR });
    expect(await prune(b)).toMatchObject({ orphans: { deleted: 1, failed: 0 } });
    expect(existsSync(file)).toBe(false);
  });

  it('a volume that was not mounted during a prune: its rows go at once, its files a day after they were written', async () => {
    const real = local('volume');
    const { id } = await checked(service(real));
    const file = join(real.root, id);
    const unmounted = service(local('not-mounted'));

    clock.travel({ milliseconds: LIFETIME + 1000 });
    expect(await prune(unmounted)).toMatchObject({ pruned: 1, failed: 0, orphans: { deleted: 0, failed: 0 } });
    expect(await rowOf(id)).toBeUndefined();
    expect(existsSync(file)).toBe(true);
    clock.travel({ milliseconds: DAY });
    expect(await prune(service(real))).toMatchObject({ pruned: 0, failed: 0, orphans: { deleted: 1, failed: 0 } });
    expect(existsSync(file)).toBe(false);
  });

  it('only a key of exactly the upload form is dated or deleted, and only the root is listed', async () => {
    const disk = probe();
    const uuid = randomUUID();
    const kept = [
      randomUUID().toUpperCase(),
      `${randomUUID()}.png`,
      `${randomUUID()}.tmp`,
      `x/${randomUUID()}`,
      `${randomUUID()}/x`,
      '3b1f6f0a-8c1e-1a2b-8c3d-4e5f60718293',
      '3b1f6f0a-8c1e-4a2b-cc3d-4e5f60718293',
      'abcdefghijklmnopqrstuvwxyz.png',
      'notes.txt',
    ];

    for (const key of [...kept, uuid]) await disk.put(key, CSV);
    clock.travel({ milliseconds: 2 * DAY });
    expect(await prune(service(disk))).toMatchObject({ orphans: { deleted: 1, failed: 0 } });
    expect(disk.calls.filter((call) => call.method === 'list')).toEqual([{ method: 'list', key: '', options: undefined }]);
    expect(disk.keysOf('lastModified')).toEqual([uuid]);
    expect(disk.keysOf('delete')).toEqual([uuid]);
    disk.assertMissing(uuid);
    for (const key of kept) disk.assertExists(key);
  });

  it('a leftover temporary file of a local disk stays, and a file of the upload form next to it goes', async () => {
    const disk = local('temporary');
    const orphan = randomUUID();
    const leftover = `.marmeon-tmp-${randomUUID()}`;
    const old = new Date(clock.now() - 2 * DAY);

    await disk.put(orphan, CSV);
    writeFileSync(join(disk.root, leftover), 'x');
    for (const name of [orphan, leftover]) utimesSync(join(disk.root, name), old, old);
    expect(await prune(service(disk))).toMatchObject({ orphans: { deleted: 1, failed: 0 } });
    expect(existsSync(join(disk.root, orphan))).toBe(false);
    expect(existsSync(join(disk.root, leftover))).toBe(true);
  });

  describe('a key with a row is never touched, whatever its age', () => {
    it('a row marked for deletion whose file could not be deleted keeps both through the sweep, and the next prune takes both', async () => {
      const disk = probe();
      const uploads = service(disk);
      const { id } = await checked(uploads);

      clock.travel({ milliseconds: LIFETIME + 1000 });
      disk.failures = 1;
      expect(await prune(uploads)).toMatchObject({ pruned: 0, failed: 1 });
      clock.travel({ milliseconds: 2 * DAY });
      disk.failures = 1;
      disk.calls.length = 0;
      expect(await prune(uploads)).toMatchObject({ pruned: 0, failed: 1, orphans: { deleted: 0, failed: 0 } });
      expect(disk.keysOf('lastModified')).toEqual([]);
      disk.assertExists(id);
      expect(await rowOf(id)).toMatchObject({ field: ':pruning' });
      expect(await prune(uploads)).toMatchObject({ pruned: 1, failed: 0 });
      disk.assertMissing(id);
      expect(await rowOf(id)).toBeUndefined();
    });

    it('an upload that store() still moves after a day keeps its file', async () => {
      const disk = probe();
      const uploads = service(disk);
      const { upload, id } = await checked(uploads);
      let release!: () => void;

      disk.moveGate = new Promise((resolve) => (release = resolve));
      const storing = upload.store(disk, 'kept');

      await disk.moving;
      clock.travel({ milliseconds: 2 * DAY });
      disk.calls.length = 0;
      expect(await prune(uploads, 1000)).toMatchObject({ pruned: 0, orphans: { deleted: 0, failed: 0 } });
      expect(disk.keysOf('lastModified')).toEqual([]);
      disk.assertExists(id);
      release();
      disk.assertExists(await storing, CSV);
    });

    it('a kept upload that still waits is not even dated', async () => {
      const disk = probe();
      const uploads = service(disk);
      const { upload, id } = await checked(uploads);

      await upload.keep({ scope: 'flow', minutes: 1440 });
      // A row waits at most a day by itself; push its expiry out so it still waits when the file is older than a day.
      await connections
        .get()
        .updateTable(UPLOADS_TABLE as never)
        .set({ expires_at: clock.now() + 100 * DAY } as never)
        .where('id' as never, '=', id as never)
        .execute();
      clock.travel({ milliseconds: 25 * HOUR });
      disk.calls.length = 0;
      expect(await prune(uploads, 1000)).toMatchObject({ pruned: 0, orphans: { deleted: 0, failed: 0 } });
      expect(disk.keysOf('lastModified')).toEqual([]);
      expect(disk.keysOf('delete')).toEqual([]);
      disk.assertExists(id);
      expect(await rowOf(id)).toMatchObject({ route: 'staged:flow' });
    });
  });

  it('the rows are looked up after the files are listed: a row that appears in between spares its file', async () => {
    const disk = probe();
    const late = randomUUID();
    const orphan = randomUUID();

    await disk.put(late, CSV);
    await disk.put(orphan, CSV);
    clock.travel({ milliseconds: 2 * DAY });
    disk.afterList = async () => insertRows([late]);
    expect(await prune(service(disk), 1000)).toMatchObject({ orphans: { deleted: 1, failed: 0 } });
    disk.assertExists(late);
    disk.assertMissing(orphan);
    expect(disk.keysOf('lastModified')).toEqual([orphan]);
  });

  it('a row of another disk with the same id spares the file: the lookup has no disk filter', async () => {
    const disk = probe();
    const key = randomUUID();

    await disk.put(key, CSV);
    await insertRows([key], 'elsewhere');
    clock.travel({ milliseconds: 2 * DAY });
    expect(await prune(service(disk), 1000)).toMatchObject({ orphans: { deleted: 0, failed: 0 } });
    disk.assertExists(key);
    expect(disk.keysOf('lastModified')).toEqual([]);
  });

  it('1201 files across the batches of the row lookup: three lookups, the ones with a row stay, the others go', async () => {
    const disk = probe();
    const keys = Array.from({ length: 1201 }, () => randomUUID());
    const withRow = keys.filter((_, at) => at % 2 === 1);

    for (const key of keys) await disk.put(key, CSV);
    await insertRows(withRow);
    clock.travel({ milliseconds: 2 * DAY });
    reads = 0;
    expect(await prune(service(disk), 1000)).toMatchObject({ orphans: { deleted: 601, failed: 0 } });
    // One read for the marked rows of the row phase, then 500 + 500 + 201 ids.
    expect(reads).toBe(4);
    expect(disk.files().sort()).toEqual([...withRow].sort());
    expect(disk.keysOf('lastModified')).toHaveLength(601);
  });

  describe('does not sweep a disk that can share storage with another', () => {
    it('lists nothing, deletes nothing and says why, with exit 0; the row phase still runs', async () => {
      const disk = probe();
      const uploads = service(disk, () => ({ reason: 'it shares its directory with the disk', disk: 'public' }));
      const orphan = randomUUID();

      await checked(uploads);
      await disk.put(orphan, CSV);
      clock.travel({ milliseconds: 2 * DAY });
      const { lines, code } = await run(uploads);

      expect(code).toBe(0);
      expect(lines).toEqual([
        'success: Pruned 1 temporary upload.',
        'warn: Files without a row were not swept from the uploads disk: it shares its directory with the disk "public". Give uploads a disk of their own (UPLOADS_DISK) to sweep it.',
      ]);
      expect(disk.keysOf('list')).toEqual([]);
      expect(disk.keysOf('delete')).not.toContain(orphan);
      disk.assertExists(orphan);
    });

    const warning = (reason: string) =>
      `warn: Files without a row were not swept from the uploads disk: ${reason}. Give uploads a disk of their own (UPLOADS_DISK) to sweep it.`;
    const s3Disk = (bucket: string | undefined, root?: string): DiskOptions => ({ driver: 's3', bucket, root });
    const named = (disks: Record<string, DiskOptions>, standard = 'main'): StorageOptions => ({
      default: standard,
      disks: { main: { driver: 'memory' }, ...disks },
    });
    const denied = () => {
      throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
    };

    it.each([
      ['the default disk', named({ uploads: { driver: 'memory' } }, 'uploads'), undefined, 'it is the default disk'],
      [
        'a shared directory',
        named({ uploads: { driver: 'local', root: 'a/b' }, other: { driver: 'local', root: 'a' } }),
        undefined,
        'it shares its directory with the disk "other"',
      ],
      [
        'a shared bucket and prefix',
        named({ uploads: s3Disk('files', 'x'), other: s3Disk('files') }),
        undefined,
        'it shares its bucket and prefix with the disk "other"',
      ],
      [
        'a custom driver on the other disk',
        named({ uploads: { driver: 'memory' }, other: { driver: 'gcs' } as never }),
        undefined,
        'its storage cannot be compared with the disk "other" (the driver "gcs" is not built in)',
      ],
      [
        'a custom driver on the uploads disk',
        named({ uploads: { driver: 'gcs' } as never }),
        undefined,
        'its driver is not built in, so its storage cannot be compared with the other disks',
      ],
      [
        'a bucket that is not set',
        named({ uploads: s3Disk(undefined), other: s3Disk('files') }),
        undefined,
        'its storage cannot be compared with the disk "other" (a bucket is not set)',
      ],
      [
        'a comparison that fails',
        named({ uploads: { driver: 'local', root: 'a' }, other: { driver: 'local', root: 'b' } }),
        denied,
        'its storage cannot be compared with the disk "other" (permission denied)',
      ],
    ])('the warning for %s names the reason, the disk and the cause', async (_name, options, idOf, text) => {
      const disk = probe();
      const uploads = service(disk, () => sweepConflict(options, '/app', 'uploads', idOf));

      clock.travel({ milliseconds: 2 * DAY });
      expect(await run(uploads)).toEqual({ lines: ['success: Pruned 0 temporary uploads.', warning(text)], code: 0 });
    });

    it('a check that throws counts as a conflict', async () => {
      const disk = probe();
      const orphan = randomUUID();

      await disk.put(orphan, CSV);
      clock.travel({ milliseconds: 2 * DAY });
      const { lines, code } = await run(
        service(disk, () => {
          throw new Error('no storage');
        }),
      );

      expect(code).toBe(0);
      expect(lines).toEqual([
        'success: Pruned 0 temporary uploads.',
        warning('its storage could not be compared with the other disks (no storage)'),
      ]);
      disk.assertExists(orphan);
      expect(disk.keysOf('list')).toEqual([]);
    });

    it('a check that finds nothing lets the sweep run', async () => {
      const disk = probe();

      await disk.put(randomUUID(), CSV);
      clock.travel({ milliseconds: 2 * DAY });
      expect(await prune(service(disk, () => undefined))).toMatchObject({ orphans: { deleted: 1, failed: 0 } });
    });
  });

  describe.each(['list', 'delete'] as const)('a rejection without a value when the disk %ss', (step) => {
    it('ends the command with 1', async () => {
      const disk = probe();

      await disk.put(randomUUID(), CSV);
      clock.travel({ milliseconds: 2 * DAY });
      disk.rejectsWithNothing = step;
      const { lines, code } = await run(service(disk));

      expect(code).toBe(1);
      expect(lines.at(-1)).toMatch(
        step === 'list' ? /^error: The uploads disk could not be listed/ : /^error: 1 file without a row stays/,
      );
    });
  });

  describe('fails closed', () => {
    it('a disk that cannot be listed deletes nothing, still prunes the expired rows and ends the command with 1', async () => {
      const disk = probe();
      const uploads = service(disk);
      const orphan = randomUUID();

      await checked(uploads);
      await disk.put(orphan, CSV);
      clock.travel({ milliseconds: 2 * DAY });
      disk.listError = new Error('listing refused');
      const { lines, code } = await run(uploads);

      expect(code).toBe(1);
      expect(lines).toEqual([
        'success: Pruned 1 temporary upload.',
        'error: The uploads disk could not be listed (listing refused): files without a row stay until a later uploads:prune.',
      ]);
      disk.assertExists(orphan);
      expect(disk.keysOf('delete')).not.toContain(orphan);
    });

    it.each([
      [
        'the disk cannot be listed',
        (disk: ProbeDisk) => {
          disk.listError = new Error('listing refused');
          disk.failures = 1;
        },
        'error: The uploads disk could not be listed (listing refused): files without a row stay until a later uploads:prune.',
      ],
      [
        'a file without a row cannot be deleted',
        (disk: ProbeDisk) => {
          disk.failures = 2;
        },
        'error: 1 file without a row stays on the uploads disk: its age could not be read or it could not be deleted (disk unavailable). The next uploads:prune tries again.',
      ],
    ])(
      'a row whose file cannot be deleted and a sweep that fails when %s: both lines, exit 1',
      async (_name, break_, sweepLine) => {
        const disk = probe();
        const uploads = service(disk);

        await checked(uploads);
        await disk.put(randomUUID(), CSV);
        clock.travel({ milliseconds: 2 * DAY });
        break_(disk);
        expect(await run(uploads)).toEqual({
          lines: [
            'success: Pruned 0 temporary uploads.',
            'error: 1 temporary upload keeps its row: its file could not be deleted (disk unavailable). The next uploads:prune tries again.',
            sweepLine,
          ],
          code: 1,
        });
      },
    );

    it('the outcome keeps the error of a disk that cannot be listed, and no failed file', async () => {
      const disk = probe();
      const failure = new Error('listing refused');

      disk.listError = failure;
      const outcome = await prune(service(disk));

      expect(outcome.orphans.error).toBe(failure);
      expect(outcome.orphans).toMatchObject({ deleted: 0, failed: 0 });
    });

    it.each([
      ['an error', () => new Error('stat failed'), 'stat failed'],
      ['the epoch', () => new Date(0), 'gave no time'],
      ['an invalid date', () => new Date(Number.NaN), 'gave no time'],
    ])('a time that is %s keeps the file and counts it as failed', async (_name, planned, message) => {
      const disk = probe();
      const key = randomUUID();

      await disk.put(key, CSV);
      clock.travel({ milliseconds: 2 * DAY });
      disk.timeOf.set(key, planned());
      const outcome = await prune(service(disk));

      expect(outcome.orphans).toMatchObject({ deleted: 0, failed: 1 });
      expect((outcome.orphans.error as Error).message).toContain(message);
      disk.assertExists(key);
    });

    it('a delete that fails keeps the file, goes on with the next one and the command ends with 1', async () => {
      const disk = probe();
      const keys = [randomUUID(), randomUUID()];

      for (const key of keys) await disk.put(key, CSV);
      clock.travel({ milliseconds: 2 * DAY });
      disk.failures = 1;
      const { lines, code } = await run(service(disk));

      expect(code).toBe(1);
      expect(lines).toEqual([
        'success: Pruned 0 temporary uploads.',
        'success: Deleted 1 file without a row from the uploads disk (last written more than a day ago).',
        'error: 1 file without a row stays on the uploads disk: its age could not be read or it could not be deleted (disk unavailable). The next uploads:prune tries again.',
      ]);
      expect(disk.files()).toHaveLength(1);
    });

    it.each(['lastModified', 'delete'] as const)(
      'a file that is gone when %s asks for it is skipped, not counted, exit 0',
      async (step) => {
        const disk = probe();
        const key = randomUUID();

        await disk.put(key, CSV);
        clock.travel({ milliseconds: 2 * DAY });
        if (step === 'lastModified') disk.timeOf.set(key, new FileNotFoundError('uploads', key));
        else disk.deleteError = new FileNotFoundError('uploads', key);
        const { lines, code } = await run(service(disk));

        expect(code).toBe(0);
        expect(lines).toEqual(['success: Pruned 0 temporary uploads.']);
      },
    );
  });

  it('--force --hours=0 does not shorten the day: a file without a row written an hour ago stays', async () => {
    const disk = probe();
    const key = randomUUID();

    await disk.put(key, CSV);
    clock.travel({ milliseconds: HOUR });
    const { lines, code } = await run(service(disk), { hours: '0', force: true });

    expect(code).toBe(0);
    expect(lines).toEqual(['success: Pruned 0 temporary uploads.']);
    disk.assertExists(key);
    expect(disk.keysOf('lastModified')).toEqual([key]);
  });

  it.each([
    [
      1,
      [
        'success: Pruned 0 temporary uploads.',
        'success: Deleted 1 file without a row from the uploads disk (last written more than a day ago).',
      ],
    ],
    [
      2,
      [
        'success: Pruned 0 temporary uploads.',
        'success: Deleted 2 files without a row from the uploads disk (last written more than a day ago).',
      ],
    ],
  ])('the command names the %i file(s) without a row it deleted and ends with 0', async (count, expected) => {
    const disk = probe();

    for (let made = 0; made < count; made++) await disk.put(randomUUID(), CSV);
    clock.travel({ milliseconds: 2 * DAY });
    expect(await run(service(disk))).toEqual({ lines: expected, code: 0 });
    disk.assertCount(0);
  });

  describe('on S3', () => {
    /** The default send window (15 minutes) and the hour of grace after it, counted from the target. */
    const SEND_OVER = 15 * 60_000 + HOUR;
    const options = {
      driver: 's3' as const,
      bucket: 'uploads',
      region: 'us-east-1',
      endpoint: 'http://store.test',
      credentials: { accessKeyId: 'a', secretAccessKey: 's' },
      root: 'files',
      visibility: 'private' as const,
    };
    const age = (fake: FakeS3, id: string, hours: number) => {
      fake.objects.get(`uploads/files/${id}`)!.modified = new Date(clock.now() - hours * HOUR);
    };

    function s3(sweepConflict?: () => SweepConflict | undefined, sendWithinSeconds?: number) {
      const fake = new FakeS3();
      const disk = new S3Disk({ ...config(), options, clock, load: fake.load });

      vi.spyOn(disk, 'presignedPost').mockResolvedValue({ url: 'http://store.test/uploads', fields: {} });
      fake.listPageSize = 2;

      return { fake, disk, uploads: service(disk, sweepConflict, sendWithinSeconds) };
    }

    it('an object a browser posted after a prune took its row goes a day later, across several list pages', async () => {
      const { fake, uploads } = s3();
      const { token } = await target(uploads);
      const id = token.slice(3, 39);
      const others = [randomUUID(), randomUUID(), randomUUID()];

      clock.travel({ milliseconds: SEND_OVER });
      expect(await run(uploads, { hours: '0', force: true })).toMatchObject({ code: 0 });
      expect(await rowOf(id)).toBeUndefined();
      fake.post('uploads', `files/${id}`, PNG);
      for (const other of others) fake.post('uploads', `files/${other}`, PNG);
      for (const key of [id, ...others]) age(fake, key, 25);
      fake.calls.length = 0;
      expect(await prune(uploads)).toMatchObject({ orphans: { deleted: 4, failed: 0 } });
      expect(fake.calledWith('ListObjectsV2').length).toBeGreaterThan(1);
      expect([...fake.objects.keys()]).toEqual([]);
    });

    describe('a row stays until its POST policy can no longer create the object', () => {
      // The sweep is off: whatever goes here goes because of the row.
      const unswept = (sendWithinSeconds?: number) =>
        s3(() => ({ reason: 'it shares its bucket and prefix with the disk', disk: 'public' }), sendWithinSeconds);
      const object = (id: string) => `uploads/files/${id}`;
      const post = (fake: FakeS3, id: string) => fake.post('uploads', `files/${id}`, CSV);
      const targeted = async (uploads: TemporaryUploads) => {
        const { token } = await target(uploads);

        return { token, id: token.slice(3, 39) };
      };
      const sent = async (fake: FakeS3, uploads: TemporaryUploads) => {
        const made = await targeted(uploads);

        post(fake, made.id);

        return { ...made, upload: (await uploads.resolve(made.token, SCOPE)) as TemporaryUpload };
      };

      it('a forced prune keeps the marked row, every later prune deletes the key again, and the last one takes the row', async () => {
        const { fake, uploads } = unswept();
        const { id } = await targeted(uploads);

        expect(await prune(uploads, 0)).toMatchObject({ pruned: 0, failed: 0, waiting: 1 });
        expect(await rowOf(id)).toMatchObject({ field: ':pruning' });
        post(fake, id);
        clock.travel({ milliseconds: 30 * 60_000 });
        expect(await prune(uploads, 0)).toMatchObject({ pruned: 0, waiting: 1 });
        expect(fake.objects.has(object(id))).toBe(false);
        expect(await rowOf(id)).toMatchObject({ field: ':pruning' });
        post(fake, id);
        clock.travel({ milliseconds: SEND_OVER });
        expect(await prune(uploads)).toMatchObject({ pruned: 1, failed: 0, waiting: 0 });
        expect(fake.objects.has(object(id))).toBe(false);
        expect(await rowOf(id)).toBeUndefined();
      });

      it('discard() deletes the object and keeps the row, which no token resolves, so a later POST is still cleaned up', async () => {
        const { fake, uploads } = unswept();
        const { id, token, upload } = await sent(fake, uploads);

        expect(await upload.discard()).toBe(true);
        expect(fake.objects.has(object(id))).toBe(false);
        expect(await rowOf(id)).toMatchObject({ field: ':pruning' });
        expect(await uploads.resolve(token, SCOPE)).toMatchObject({ problem: 'invalid' });
        expect(await upload.discard()).toBe(false);
        post(fake, id);
        clock.travel({ milliseconds: SEND_OVER });
        expect(await prune(uploads)).toMatchObject({ pruned: 1, waiting: 0 });
        expect(fake.objects.has(object(id))).toBe(false);
        expect(await rowOf(id)).toBeUndefined();
      });

      it('a send window longer than the lifetime: a plain prune of the expired upload keeps the row', async () => {
        const { fake, uploads } = unswept(3 * 3600);
        const { id } = await targeted(uploads);

        clock.travel({ milliseconds: LIFETIME + 1000 });
        expect(await prune(uploads)).toMatchObject({ pruned: 0, waiting: 1 });
        expect(await rowOf(id)).toMatchObject({ field: ':pruning' });
        post(fake, id);
        clock.travel({ milliseconds: 2 * HOUR });
        expect(await prune(uploads)).toMatchObject({ pruned: 1, waiting: 0 });
        expect(fake.objects.has(object(id))).toBe(false);
        expect(await rowOf(id)).toBeUndefined();
      });

      it('keep() that shortens the wait: a plain prune after it keeps the row', async () => {
        const { fake, uploads } = unswept();
        const { id, upload } = await sent(fake, uploads);

        await upload.keep({ scope: 'flow', minutes: 1 });
        clock.travel({ milliseconds: 2 * 60_000 });
        expect(await prune(uploads)).toMatchObject({ pruned: 0, waiting: 1 });
        expect(await rowOf(id)).toMatchObject({ field: ':pruning' });
        post(fake, id);
        clock.travel({ milliseconds: SEND_OVER });
        expect(await prune(uploads)).toMatchObject({ pruned: 1, waiting: 0 });
        expect(fake.objects.has(object(id))).toBe(false);
        expect(await rowOf(id)).toBeUndefined();
      });

      it('a used upload under a forced prune keeps its row while its policy still works', async () => {
        const { fake, uploads } = unswept(3 * 3600);
        const { id, upload } = await sent(fake, uploads);

        await upload.store(probe());
        clock.travel({ milliseconds: HOUR + 1000 });
        expect(await prune(uploads, 0)).toMatchObject({ pruned: 0, waiting: 1 });
        expect(await rowOf(id)).toMatchObject({ field: ':pruning' });
        post(fake, id);
        clock.travel({ milliseconds: 3 * HOUR });
        expect(await prune(uploads)).toMatchObject({ pruned: 1, waiting: 0 });
        expect(fake.objects.has(object(id))).toBe(false);
        expect(await rowOf(id)).toBeUndefined();
      });

      it('the row stays up to the send window plus an hour after the target, and goes at that moment', async () => {
        const { uploads } = unswept();
        const { id } = await targeted(uploads);

        clock.travel({ milliseconds: SEND_OVER - 1 });
        expect(await prune(uploads, 0)).toMatchObject({ pruned: 0, waiting: 1 });
        expect(await rowOf(id)).toBeDefined();
        clock.travel({ milliseconds: 1 });
        expect(await prune(uploads, 0)).toMatchObject({ pruned: 1, waiting: 0 });
        expect(await rowOf(id)).toBeUndefined();
      });

      it('with the default times a plain prune takes an expired upload, file and row, in one run', async () => {
        const { fake, uploads } = unswept();
        const { id } = await sent(fake, uploads);

        clock.travel({ milliseconds: LIFETIME + 1000 });
        expect(await prune(uploads)).toMatchObject({ pruned: 1, failed: 0, waiting: 0 });
        expect(fake.objects.has(object(id))).toBe(false);
        expect(await rowOf(id)).toBeUndefined();
      });

      it('without s3:ListBucket a key that is gone already is no failure: the row waits and then goes', async () => {
        const { fake, uploads } = unswept();

        fake.withoutListBucket = true;
        const { id, upload } = await sent(fake, uploads);

        expect(await upload.discard()).toBe(true);
        expect(await prune(uploads)).toMatchObject({ pruned: 0, failed: 0, waiting: 1 });
        clock.travel({ milliseconds: SEND_OVER });
        expect(await prune(uploads)).toMatchObject({ pruned: 1, failed: 0, waiting: 0 });
        expect(await rowOf(id)).toBeUndefined();
      });

      it('without s3:ListBucket an expired upload that was never sent goes in one prune', async () => {
        const { fake, uploads } = unswept();

        fake.withoutListBucket = true;
        const { id } = await targeted(uploads);

        clock.travel({ milliseconds: LIFETIME + 1000 });
        expect(await prune(uploads)).toMatchObject({ pruned: 1, failed: 0, waiting: 0 });
        expect(await rowOf(id)).toBeUndefined();
      });

      it('a delete the store refuses counts as failed, not as waiting, inside the window and after it', async () => {
        const { fake, uploads } = unswept();
        const { id, upload } = await sent(fake, uploads);

        fake.beforeDelete = () => {
          throw Object.assign(new Error('AccessDenied'), { name: 'AccessDenied', $metadata: { httpStatusCode: 403 } });
        };

        await expect(upload.discard()).rejects.toThrow('AccessDenied');
        expect(await prune(uploads)).toMatchObject({ pruned: 0, failed: 1, waiting: 0 });
        expect(await rowOf(id)).toMatchObject({ field: ':pruning' });
        clock.travel({ milliseconds: SEND_OVER });
        expect(await prune(uploads)).toMatchObject({ pruned: 0, failed: 1, waiting: 0 });
        expect(await rowOf(id)).toMatchObject({ field: ':pruning' });
        expect(fake.objects.has(object(id))).toBe(true);
      });

      it('a prune whose delete ends at the end of the window keeps the row: the object could be created while it ran', async () => {
        const { fake, uploads } = unswept();
        const { id } = await targeted(uploads);

        clock.travel({ milliseconds: SEND_OVER - 1 });
        fake.beforeDelete = () => clock.travel({ milliseconds: 1 });
        expect(await prune(uploads, 0)).toMatchObject({ pruned: 0, waiting: 1 });
        expect(await rowOf(id)).toMatchObject({ field: ':pruning' });
      });

      it('a discard() whose delete ends at the end of the window keeps the row', async () => {
        const { fake, uploads } = unswept();
        const { id, upload } = await sent(fake, uploads);

        clock.travel({ milliseconds: SEND_OVER - 1 });
        fake.beforeDelete = () => clock.travel({ milliseconds: 1 });
        expect(await upload.discard()).toBe(true);
        expect(await rowOf(id)).toMatchObject({ field: ':pruning' });
      });

      it.each([
        { name: 'NoSuchKey', of: 'a missing key', counts: { pruned: 1, failed: 0, waiting: 0 }, rows: 0 },
        { name: 'NoSuchBucket', of: 'a bucket that is not there', counts: { pruned: 0, failed: 1, waiting: 0 }, rows: 1 },
      ])('a delete answered with $name, for $of, after the window: $counts', async ({ name, counts, rows }) => {
        const { fake, uploads } = unswept();
        const { id } = await targeted(uploads);

        fake.beforeDelete = () => {
          throw Object.assign(new Error(name), { name, $metadata: { httpStatusCode: 404 } });
        };

        clock.travel({ milliseconds: SEND_OVER });
        expect(await prune(uploads, 0)).toMatchObject(counts);
        expect(await rowOf(id).then((row) => (row === undefined ? 0 : 1))).toBe(rows);
      });

      it('discard() after the window takes the row at once', async () => {
        const { fake, uploads } = unswept();
        const { id, upload } = await sent(fake, uploads);

        clock.travel({ milliseconds: SEND_OVER });
        expect(await upload.discard()).toBe(true);
        expect(fake.objects.has(object(id))).toBe(false);
        expect(await rowOf(id)).toBeUndefined();
      });

      it.each([
        [
          1,
          'success: The file of 1 upload was deleted; its row stays until the browser can no longer send to S3 (UPLOADS_SEND_WITHIN_MINUTES plus an hour after it was made), and a later uploads:prune removes it.',
        ],
        [
          2,
          'success: The files of 2 uploads were deleted; their rows stay until the browser can no longer send to S3 (UPLOADS_SEND_WITHIN_MINUTES plus an hour after they were made), and a later uploads:prune removes them.',
        ],
      ])('the command names the %i row(s) that wait and ends with 0, and says nothing when none does', async (count, line) => {
        const { uploads } = s3();

        for (let made = 0; made < count; made++) await targeted(uploads);
        expect(await run(uploads, { hours: '0', force: true })).toEqual({
          lines: ['success: Pruned 0 temporary uploads.', line],
          code: 0,
        });
        clock.travel({ milliseconds: SEND_OVER });
        expect(await run(uploads, { hours: '0', force: true })).toEqual({
          lines: [`success: Pruned ${count} temporary ${count === 1 ? 'upload' : 'uploads'}.`],
          code: 0,
        });
      });
    });

    it('an object outside the root prefix of the disk is never listed, dated or deleted', async () => {
      const { fake, uploads } = s3();
      const outside = [randomUUID(), randomUUID()];

      fake.post('uploads', `other/${outside[0]}`, PNG);
      fake.post('uploads', outside[1]!, PNG);
      for (const id of ['uploads/other/' + outside[0], 'uploads/' + outside[1]]) {
        fake.objects.get(id)!.modified = new Date(clock.now() - 2 * DAY);
      }

      expect(await prune(uploads)).toMatchObject({ orphans: { deleted: 0, failed: 0 } });
      const named = [...fake.calledWith('HeadObject'), ...fake.calledWith('DeleteObject')].map((input) => String(input.Key));

      expect(named.filter((key) => outside.some((id) => key.includes(id)))).toEqual([]);
      expect(fake.objects.size).toBe(2);
    });

    it('an object answered without a LastModified stays, and counts as failed', async () => {
      const { fake, uploads } = s3();
      const key = randomUUID();

      fake.post('uploads', `files/${key}`, PNG);
      fake.objects.get(`uploads/files/${key}`)!.modified = undefined;
      const outcome = await prune(uploads);

      expect(outcome.orphans).toMatchObject({ deleted: 0, failed: 1 });
      expect(fake.objects.has(`uploads/files/${key}`)).toBe(true);
    });
  });
});
