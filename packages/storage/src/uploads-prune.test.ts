import { rmSync } from 'node:fs';
import { TestClock } from '@marmeon/core/testing';
import { sql, type Connections } from '@marmeon/database';
import { ValidationError } from '@marmeon/router';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Disk, FileContents, PutOptions } from './disk.ts';
import { MemoryDisk } from './drivers/memory.ts';
import { FileNotFoundError, StorageSetupError } from './errors.ts';
import { UPLOADS_TABLE } from './index.ts';
import { NO_TEMPORARY_URLS } from './temporary.ts';
import { PruneUploadsCommand } from './uploads/commands.ts';
import { TemporaryUploads } from './uploads/service.ts';
import { RejectedUpload, TemporaryUpload } from './uploads/temporary-upload.ts';
import { tempDir } from '../../../scripts/test/temp-dir.js';
import { uploadDrivers, uploadsDatabase, type UploadsDatabase } from './__fixtures__/uploads-db.ts';

// A printed failure asks the app for its redactor: this one has none, so the core lists mask.
const NO_APP = { definition: {}, container: { has: () => false } } as never;

const HOUR = 3_600_000;
const LIFETIME = 2 * HOUR;
const CSV = new TextEncoder().encode('name;email\nAda;ada@example.com\n');
const SCOPE = { session: 's', route: 'import.preview', field: 'file' };

/** A disk whose next `failures` deletes fail, as a disk that is unavailable for a moment. */
class FlakyDisk extends MemoryDisk {
  failures = 0;
  /** Numbers the messages (`disk unavailable #1`) so a test sees which failure a line names. */
  numbered = false;
  #count = 0;
  /** While set, `put` waits for it after it started — a slow upload; `entered` says it did. */
  gate: Promise<void> | undefined;
  entered: Promise<void>;
  #enter!: () => void;
  /** While set, `move` waits for it before it moves — a slow `store()`; `moving` says it got there. */
  moveGate: Promise<void> | undefined;
  moving: Promise<void>;
  #move!: () => void;

  constructor(config: ConstructorParameters<typeof MemoryDisk>[0]) {
    super(config);
    this.entered = new Promise((resolve) => (this.#enter = resolve));
    this.moving = new Promise((resolve) => (this.#move = resolve));
  }

  override async move(from: string, to: string): Promise<void> {
    if (this.moveGate) {
      this.#move();
      await this.moveGate;
    }

    return super.move(from, to);
  }

  override async put(key: string, contents: FileContents, options?: PutOptions): Promise<void> {
    if (this.gate) {
      this.#enter();
      await this.gate;
    }

    return super.put(key, contents, options);
  }

  override async delete(key: string): Promise<boolean> {
    if (this.failures > 0) {
      this.failures--;
      throw new Error(this.numbered ? `disk unavailable #${++this.#count}` : 'disk unavailable');
    }

    return super.delete(key);
  }
}

/** A disk whose delete says the file is not there. */
class VanishedDisk extends MemoryDisk {
  override async delete(key: string): Promise<boolean> {
    throw new FileNotFoundError(this.name, key);
  }
}

interface Row {
  id: string;
  field: string;
  route: string;
  consumed_at: number | null;
}

// Runs on Postgres when MARMEON_TEST_PGSQL_URL is set (`pnpm test:pgsql`) and on MySQL when MARMEON_TEST_MYSQL_URL is (`pnpm test:mysql`).
describe.each(uploadDrivers)('uploads:prune keeps a row until its file is gone, on %s', (driver) => {
  let directory: string;
  let connections: Connections;
  let database: UploadsDatabase;
  let clock: TestClock;
  let disk: FlakyDisk;

  beforeEach(async () => {
    directory = tempDir('marmeon-uploads-prune-');
    clock = new TestClock();
    clock.freeze();
    disk = new FlakyDisk({ name: 'uploads', visibility: 'private', url: undefined, temporaryUrls: NO_TEMPORARY_URLS, clock });
    database = await uploadsDatabase(driver, directory);
    connections = database.connections;
  });
  afterEach(async () => {
    await database.close();
    rmSync(directory, { recursive: true, force: true });
  });

  const service = (limits: { maxOpen?: number } = {}, on: () => Disk = () => disk) =>
    new TemporaryUploads({
      sweepConflict: () => undefined,
      sql,
      db: database.db as never,
      disk: on,
      clock,
      keys: [new Uint8Array(32).fill(7)],
      lifetimeMilliseconds: LIFETIME,
      sendWithinSeconds: 900,
      maxOpen: 20,
      maxOpenBytes: 1024 * 1024 * 1024,
      maxOpenTotalBytes: 0,
      receiveUrl: (id) => `/_marmeon/uploads/${id}`,
      ...limits,
    });
  const stream = (contents: Uint8Array) =>
    new ReadableStream<Uint8Array>({ start: (controller) => (controller.enqueue(contents), controller.close()) });
  const row = async (id: string) =>
    (await connections
      .get()
      .selectFrom(UPLOADS_TABLE as never)
      .selectAll()
      .where('id' as never, '=', id as never)
      .executeTakeFirst()) as Row | undefined;
  const target = (uploads: TemporaryUploads) =>
    uploads.target({
      route: SCOPE.route,
      field: SCOPE.field,
      rule: { maxBytes: 1000, mime: undefined },
      session: 's',
      name: 'data.csv',
      size: CSV.byteLength,
    });
  const publicDisk = () =>
    new MemoryDisk({ name: 'public', visibility: 'private', url: undefined, temporaryUrls: NO_TEMPORARY_URLS, clock });

  /** An upload sent and checked, as the request that received the form sees it. */
  async function checked(uploads: TemporaryUploads) {
    const { token } = await target(uploads);
    const id = token.slice(3, 39);

    await uploads.receive(id, 's', stream(CSV), undefined);
    const found = await uploads.resolve(token, SCOPE);

    expect(found).toBeInstanceOf(TemporaryUpload);

    return { upload: found as TemporaryUpload, token, id };
  }

  /** An upload that expired unused whose file cannot be deleted once: pruned once, it leaves a marked row. */
  async function leftover(uploads: TemporaryUploads) {
    const made = await checked(uploads);

    clock.travel({ milliseconds: LIFETIME + 1000 });
    disk.failures = 1;
    expect(await uploads.prune(clock.now() - 24 * HOUR)).toMatchObject({ pruned: 0, failed: 1 });

    return made;
  }

  it('a file that cannot be deleted keeps its row, which no token resolves any more, and the next prune deletes both', async () => {
    const uploads = service();
    const { token, id } = await leftover(uploads);

    expect(await row(id)).toMatchObject({ field: ':pruning' });
    expect((await row(id))!.consumed_at).not.toBeNull();
    disk.assertCount(1);
    expect(await uploads.resolve(token, SCOPE)).toMatchObject({ problem: 'invalid' });
    expect(await uploads.resolve(token, SCOPE)).toBeInstanceOf(RejectedUpload);
    expect(await uploads.consume(id)).toBe(false);
    expect(await uploads.prune(clock.now() - 24 * HOUR)).toMatchObject({ pruned: 1, failed: 0 });
    expect(await row(id)).toBeUndefined();
    disk.assertCount(0);
  });

  it('a row being pruned cannot be stored or kept: store() is a 422 "used", keep() throws, and the next prune removes the file', async () => {
    const uploads = service({ maxOpen: 1 });
    const { token, upload, id } = await checked(uploads);
    const other = (await uploads.resolve(token, SCOPE)) as TemporaryUpload;

    disk.failures = 1;
    expect(await uploads.prune(clock.now())).toMatchObject({ pruned: 0, failed: 1 });
    const destination = publicDisk();

    await expect(upload.store(destination)).rejects.toBeInstanceOf(ValidationError);
    destination.assertCount(0);
    await expect(other.keep({ scope: 'flow', minutes: 10 })).rejects.toBeInstanceOf(TypeError);
    // The row no longer counts as open: the single place of the session is free again.
    await expect(target(uploads)).resolves.toBeDefined();
    expect((await row(id))!.field).toBe(':pruning');
    await uploads.prune(clock.now());
    disk.assertCount(0);
  });

  it('a file that is already gone counts as deleted', async () => {
    const uploads = service();
    const { id } = await leftover(uploads);

    expect(await disk.delete(`${id}`)).toBe(true);
    expect(await uploads.prune(clock.now() - 24 * HOUR)).toMatchObject({ pruned: 1, failed: 0 });
    expect(await row(id)).toBeUndefined();

    const vanished = new VanishedDisk({
      name: 'uploads',
      visibility: 'private',
      url: undefined,
      temporaryUrls: NO_TEMPORARY_URLS,
      clock,
    });
    const second = service({}, () => vanished);
    const { token } = await target(second);

    clock.travel({ milliseconds: LIFETIME + 1000 });
    expect(await second.prune(clock.now() - 24 * HOUR)).toMatchObject({ pruned: 1, failed: 0 });
    expect(await row(token.slice(3, 39))).toBeUndefined();
  });

  it('two prunes at once retry a leftover once: deleted once, counted once, neither fails', async () => {
    const uploads = service();
    const { id } = await leftover(uploads);
    const before = clock.now() - 24 * HOUR;
    const [first, second] = await Promise.all([uploads.prune(before), uploads.prune(before)]);

    expect(first!.pruned + second!.pruned).toBe(1);
    expect(first!.failed + second!.failed).toBe(0);
    expect(await row(id)).toBeUndefined();
    disk.assertCount(0);
  });

  it('a retry touches only rows marked for deletion: an upload being stored and an open one keep their files', async () => {
    const uploads = service();
    const { id: marked } = await leftover(uploads);
    const stored = await checked(uploads);

    expect(await uploads.consume(stored.id)).toBe(true);
    const open = await checked(uploads);

    expect(await uploads.prune(clock.now() - 24 * HOUR)).toMatchObject({ pruned: 1, failed: 0 });
    expect(await row(marked)).toBeUndefined();
    expect(await row(stored.id)).toMatchObject({ field: SCOPE.field });
    disk.assertExists(stored.id);
    expect(await uploads.resolve(open.token, SCOPE)).toBeInstanceOf(TemporaryUpload);
    disk.assertCount(2);
  });

  it('a kept upload still waiting is spared, even by a prune with before = now', async () => {
    const uploads = service();
    const { upload, id } = await checked(uploads);

    await upload.keep({ scope: 'flow', minutes: 30 });
    expect(await uploads.prune(clock.now())).toMatchObject({ pruned: 0, failed: 0 });
    expect(await row(id)).toMatchObject({ route: 'staged:flow', field: SCOPE.field, consumed_at: null });
    expect(await uploads.staged('s', id, 'flow')).toBeInstanceOf(TemporaryUpload);
    disk.assertExists(id);
  });

  it('a store() past its consume() keeps its file through a prune with before = now, and the row goes an hour after it was used', async () => {
    const uploads = service();
    const { upload, id } = await checked(uploads);
    let release!: () => void;

    disk.moveGate = new Promise((resolve) => (release = resolve));
    const storing = upload.store(disk, 'kept');

    await disk.moving;
    expect(await uploads.prune(clock.now())).toMatchObject({ pruned: 0, failed: 0 });
    expect((await row(id))!.field).toBe(SCOPE.field);
    disk.assertExists(id);
    release();
    const key = await storing;

    disk.assertExists(key, CSV).assertMissing(id);
    clock.travel({ milliseconds: HOUR - 1000 });
    expect(await uploads.prune(clock.now())).toMatchObject({ pruned: 0, failed: 0 });
    clock.travel({ milliseconds: 1000 });
    expect(await uploads.prune(clock.now())).toMatchObject({ pruned: 1, failed: 0 });
    expect(await row(id)).toBeUndefined();
    disk.assertExists(key, CSV);
  });

  it('a kept upload used at the end of its day keeps its file through the default prune while store() moves it', async () => {
    const uploads = service();
    const { upload, id } = await checked(uploads);

    await upload.keep({ scope: 'flow', minutes: 1440 });
    clock.travel({ milliseconds: 24 * HOUR - 1000 });
    const kept = (await uploads.staged('s', id, 'flow'))!;
    let release!: () => void;

    disk.moveGate = new Promise((resolve) => (release = resolve));
    const storing = kept.store(disk, 'kept');

    await disk.moving;
    clock.travel({ milliseconds: 2000 });
    expect(await uploads.prune(clock.now() - 24 * HOUR)).toMatchObject({ pruned: 0, failed: 0 });
    release();
    disk.assertExists(await storing, CSV);
  });

  it('a store() that failed after its consume() keeps its file through a prune with before = now for an hour after it was used', async () => {
    const uploads = service();
    const { upload, id } = await checked(uploads);
    const destination = new FlakyDisk({
      name: 'public',
      visibility: 'private',
      url: undefined,
      temporaryUrls: NO_TEMPORARY_URLS,
      clock,
    });

    destination.gate = Promise.reject(new Error('disk full'));
    destination.gate.catch(() => {});
    await expect(upload.store(destination)).rejects.toThrow('disk full');
    disk.assertExists(id);
    expect(await uploads.prune(clock.now())).toMatchObject({ pruned: 0, failed: 0 });
    clock.travel({ milliseconds: HOUR });
    expect(await uploads.prune(clock.now())).toMatchObject({ pruned: 1, failed: 0 });
    expect(await row(id)).toBeUndefined();
    disk.assertCount(0);
  });

  it('a row on a disk uploads no longer use is dropped and named', async () => {
    const before = service();
    const { id } = await checked(before);

    clock.travel({ milliseconds: LIFETIME + 1000 });
    const now = new MemoryDisk({ name: 'other', visibility: 'private', url: undefined, temporaryUrls: NO_TEMPORARY_URLS, clock });
    const outcome = await service({}, () => now).prune(clock.now() - 24 * HOUR);

    expect(outcome).toMatchObject({ pruned: 1, failed: 0, elsewhere: new Map([['uploads', 1]]) });
    expect(await row(id)).toBeUndefined();
  });

  it('discard() whose file cannot be deleted throws, leaves no usable row, and the next prune deletes both', async () => {
    const uploads = service();
    const { upload, id } = await checked(uploads);

    await upload.keep({ scope: 'flow', minutes: 30 });
    const staged = (await uploads.staged('s', id, 'flow'))!;

    disk.failures = 1;
    await expect(staged.discard()).rejects.toThrow('disk unavailable');
    expect(await uploads.staged('s', id, 'flow')).toBeUndefined();
    expect(await uploads.prune(clock.now() - 24 * HOUR)).toMatchObject({ pruned: 1, failed: 0 });
    disk.assertCount(0);
    expect(await row(id)).toBeUndefined();
  });

  it('uploads:prune names files it could not delete and ends with 1; the next run deletes them and ends with 0', async () => {
    const uploads = service();

    await checked(uploads);
    clock.travel({ milliseconds: LIFETIME + 1000 });
    disk.failures = 1;
    const command = new PruneUploadsCommand(uploads, clock, { lifetimeMinutes: 120 } as never, NO_APP);
    const lines: string[] = [];
    const output = {
      success: (line: string) => lines.push(`success: ${line}`),
      warn: (line: string) => lines.push(`warn: ${line}`),
      error: (line: string) => lines.push(`error: ${line}`),
    };

    expect(await command.handle({ options: {}, args: [], output } as never)).toBe(1);
    expect(lines).toEqual([
      'success: Pruned 0 temporary uploads.',
      'error: 1 temporary upload keeps its row: its file could not be deleted (disk unavailable). The next uploads:prune tries again.',
    ]);
    lines.length = 0;
    expect(await command.handle({ options: {}, args: [], output } as never)).toBe(0);
    expect(lines).toEqual(['success: Pruned 1 temporary upload.']);
    disk.assertCount(0);
  });

  it('a prune that cannot name the uploads disk throws before it marks or drops any row', async () => {
    const uploads = service();
    const { id } = await checked(uploads);

    clock.travel({ milliseconds: LIFETIME + 1000 });
    const broken = service({}, () => {
      throw new StorageSetupError('The uploads disk is not configured.');
    });

    await expect(broken.prune(clock.now() - 24 * HOUR)).rejects.toBeInstanceOf(StorageSetupError);
    expect(await row(id)).toMatchObject({ field: SCOPE.field, consumed_at: null });
    disk.assertCount(1);
  });

  it('three expired uploads, two files that cannot be deleted: two rows stay marked, one goes, and the command names the first message', async () => {
    const uploads = service();
    const ids = [(await checked(uploads)).id, (await checked(uploads)).id, (await checked(uploads)).id];

    clock.travel({ milliseconds: LIFETIME + 1000 });
    disk.numbered = true;
    disk.failures = 2;
    const command = new PruneUploadsCommand(uploads, clock, { lifetimeMinutes: 120 } as never, NO_APP);
    const lines: string[] = [];
    const output = {
      success: (line: string) => lines.push(`success: ${line}`),
      warn: (line: string) => lines.push(`warn: ${line}`),
      error: (line: string) => lines.push(`error: ${line}`),
    };

    expect(await command.handle({ options: {}, args: [], output } as never)).toBe(1);
    expect(lines).toEqual([
      'success: Pruned 1 temporary upload.',
      'error: 2 temporary uploads keep their rows: their files could not be deleted (disk unavailable #1). The next uploads:prune tries again.',
    ]);
    const left = (await Promise.all(ids.map(row))).filter((found) => found !== undefined);

    expect(left).toHaveLength(2);
    expect(left.map((found) => found.field)).toEqual([':pruning', ':pruning']);
    disk.assertCount(2);
  });

  it.each([
    [
      1,
      'success: Pruned 1 temporary upload.',
      'warn: 1 file stays on the disk "uploads", which uploads no longer use (UPLOADS_DISK): delete it there.',
    ],
    [
      2,
      'success: Pruned 2 temporary uploads.',
      'warn: 2 files stay on the disk "uploads", which uploads no longer use (UPLOADS_DISK): delete them there.',
    ],
  ])('uploads:prune names the disk of %i dropped row(s) and still ends with 0', async (count, success, warning) => {
    const before = service();

    for (let made = 0; made < count; made++) await checked(before);
    clock.travel({ milliseconds: LIFETIME + 1000 });
    const other = new MemoryDisk({
      name: 'other',
      visibility: 'private',
      url: undefined,
      temporaryUrls: NO_TEMPORARY_URLS,
      clock,
    });
    const command = new PruneUploadsCommand(
      service({}, () => other),
      clock,
      { lifetimeMinutes: 120 } as never,
      NO_APP,
    );
    const lines: string[] = [];
    const output = {
      success: (line: string) => lines.push(`success: ${line}`),
      warn: (line: string) => lines.push(`warn: ${line}`),
      error: (line: string) => lines.push(`error: ${line}`),
    };

    expect(await command.handle({ options: {}, args: [], output } as never)).toBe(0);
    expect(lines).toEqual([success, warning]);
  });

  it('a file sent to a row that is being pruned is refused like an unknown upload', async () => {
    const uploads = service();
    const second = await target(uploads);
    const secondId = second.token.slice(3, 39);

    await connections
      .get()
      .updateTable(UPLOADS_TABLE as never)
      .set({ field: ':pruning', consumed_at: clock.now() } as never)
      .where('id' as never, '=', secondId as never)
      .execute();
    await expect(uploads.receive(secondId, 's', stream(CSV), undefined)).rejects.toMatchObject({ status: 404 });
    expect(await row(secondId)).toMatchObject({ field: ':pruning', started_at: null });
    disk.assertCount(0);
  });

  it('a prune between the start and the end of a slow upload leaves no file without a row', async () => {
    const uploads = service();
    const { token } = await target(uploads);
    const id = token.slice(3, 39);
    let release!: () => void;

    disk.gate = new Promise((resolve) => (release = resolve));
    const sending = uploads.receive(id, 's', stream(CSV), undefined);
    const outcome = sending.then(
      () => 'accepted',
      (error: unknown) => error,
    );

    await disk.entered;
    clock.travel({ milliseconds: LIFETIME + 1000 });
    expect(await uploads.prune(clock.now() - 24 * HOUR)).toMatchObject({ pruned: 1, failed: 0 });
    release();
    expect(await outcome).toMatchObject({ status: 404 });
    disk.assertCount(0);
    expect(await row(id)).toBeUndefined();
  });

  it('a file that cannot be deleted after a prune took its row is not hidden: receive() fails with the disk error, not a 404', async () => {
    const uploads = service();
    const { token } = await target(uploads);
    const id = token.slice(3, 39);
    let release!: () => void;

    disk.gate = new Promise((resolve) => (release = resolve));
    const outcome = uploads.receive(id, 's', stream(CSV), undefined).then(
      () => 'accepted',
      (error: unknown) => error,
    );

    await disk.entered;
    clock.travel({ milliseconds: LIFETIME + 1000 });
    await uploads.prune(clock.now() - 24 * HOUR);
    disk.failures = 1;
    release();
    expect(await outcome).toMatchObject({ message: 'disk unavailable' });
  });

  it('a file sent to an upload that was sent and used already is a 409, as before', async () => {
    const uploads = service();
    const { upload, id } = await checked(uploads);

    await upload.store(publicDisk());
    await expect(uploads.receive(id, 's', stream(CSV), undefined)).rejects.toMatchObject({ status: 409 });
  });

  it('a slow upload that ends while its row stays marked (the prune could not delete) is refused, its file removed, and the next prune takes the row', async () => {
    const uploads = service();
    const { token } = await target(uploads);
    const id = token.slice(3, 39);
    let release!: () => void;

    disk.gate = new Promise((resolve) => (release = resolve));
    const outcome = uploads.receive(id, 's', stream(CSV), undefined).then(
      () => 'accepted',
      (error: unknown) => error,
    );

    await disk.entered;
    clock.travel({ milliseconds: LIFETIME + 1000 });
    disk.failures = 1;
    expect(await uploads.prune(clock.now() - 24 * HOUR)).toMatchObject({ pruned: 0, failed: 1 });
    release();
    expect(await outcome).toMatchObject({ status: 404 });
    disk.assertCount(0);
    expect(await row(id)).toMatchObject({ field: ':pruning' });
    expect(await uploads.prune(clock.now() - 24 * HOUR)).toMatchObject({ pruned: 1, failed: 0 });
    expect(await row(id)).toBeUndefined();
  });
});
