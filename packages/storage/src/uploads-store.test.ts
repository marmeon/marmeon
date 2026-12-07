import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { ConsoleLogger } from '@marmeon/core';
import { TestClock } from '@marmeon/core/testing';
import { Connections, sql } from '@marmeon/database';
import { ValidationError } from '@marmeon/router';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { InvalidKeyError } from './errors.ts';
import { MemoryDisk } from './drivers/memory.ts';
import type { FileContents, PutOptions } from './disk.ts';
import { UPLOADS_TABLE } from './index.ts';
import { NO_TEMPORARY_URLS } from './temporary.ts';
import { TemporaryUploads } from './uploads/service.ts';
import { RejectedUpload, TemporaryUpload } from './uploads/temporary-upload.ts';
import { tempDir } from '../../../scripts/test/temp-dir.js';

const silent = Object.assign(new ConsoleLogger(), { debug() {}, info() {}, warn() {}, error() {} });
const HOUR = 3_600_000;
const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const SCOPE = { session: 's', route: 'avatar.update', field: 'avatar' };

class BrokenDisk extends MemoryDisk {
  override async put(_key: string, _contents: FileContents, _options?: PutOptions): Promise<void> {
    throw new Error('the disk is full');
  }
}

describe('store() checks its target before it uses the upload up', () => {
  let directory: string;
  let connections: Connections;
  let clock: TestClock;
  let uploadsDisk: MemoryDisk;
  let uploads: TemporaryUploads;

  const memory = (name: string, Disk: typeof MemoryDisk = MemoryDisk) => new Disk({ name, visibility: 'private', url: undefined, temporaryUrls: NO_TEMPORARY_URLS, clock });

  beforeEach(async () => {
    directory = tempDir('marmeon-uploads-store-');
    clock = new TestClock();
    clock.freeze();
    uploadsDisk = memory('uploads');
    connections = new Connections({ connections: { default: { driver: 'sqlite', database: join(directory, 'uploads.sqlite'), managed: false } }, root: directory, logger: silent });
    await sql`
      create table ${sql.table(UPLOADS_TABLE)} (
        id varchar(36) primary key, session varchar(64) not null, route varchar(200) not null, field varchar(200) not null,
        disk varchar(100) not null, key varchar(255) not null, name varchar(255) not null, max_bytes bigint not null, size bigint,
        created_at bigint not null, expires_at bigint not null, started_at bigint, uploaded_at bigint, consumed_at bigint
      )
    `.execute(connections.get());
    uploads = new TemporaryUploads({
      sql,
      db: (() => connections.get()) as never,
      disk: () => uploadsDisk,
      clock,
      keys: [new Uint8Array(32).fill(7)],
      lifetimeMilliseconds: 2 * HOUR,
      sendWithinSeconds: 900,
      maxOpen: 20,
      maxOpenBytes: 1024 * 1024 * 1024,
      maxOpenTotalBytes: 0,
      receiveUrl: (id) => `/_marmeon/uploads/${id}`,
    });
  });
  afterEach(async () => {
    await connections.destroy();
    rmSync(directory, { recursive: true, force: true });
  });

  const stream = () => new ReadableStream<Uint8Array>({ start: (controller) => (controller.enqueue(PNG), controller.close()) });
  /** A token of an upload that arrived and was checked. */
  async function sent() {
    const { token } = await uploads.target({ route: SCOPE.route, field: SCOPE.field, rule: { maxBytes: 1000, mime: undefined }, session: 's', name: 'a.png', size: PNG.byteLength });
    await uploads.receive(token.slice(3, 39), 's', stream(), undefined);
    return token;
  }
  async function found(token: string): Promise<TemporaryUpload> {
    const upload = await uploads.resolve(token, SCOPE);
    expect(upload).toBeInstanceOf(TemporaryUpload);
    return upload as TemporaryUpload;
  }

  it('a directory that is no valid key throws before the upload is used up: the same upload stores afterwards', async () => {
    const target = memory('public');
    const upload = await found(await sent());
    await expect(upload.store(target, '../x')).rejects.toThrow(InvalidKeyError);
    await expect(upload.store(target, 'x'.repeat(1000))).rejects.toThrow(InvalidKeyError);
    expect(await upload.bytes()).toEqual(PNG);
    expect(await upload.store(target, 'ok')).toMatch(/^ok\/[a-z2-7]{26}\./);
    target.assertCount(1);
  });

  it.each([undefined, null, {}, 'public'])('a call with %j instead of a disk throws a TypeError before the upload is used up', async (notADisk) => {
    const target = memory('public');
    const upload = await found(await sent());
    await expect(upload.store(notADisk as never)).rejects.toThrow(TypeError);
    expect(await upload.store(target)).toMatch(/^[a-z2-7]{26}\./);
    target.assertCount(1);
  });

  it('of two submits racing, one with a wrong directory, the valid one stores the file', async () => {
    const target = memory('public');
    const token = await sent();
    const bad = await found(token);
    const good = await found(token);
    const [first, second] = await Promise.allSettled([bad.store(target, '../x'), good.store(target, 'ok')]);
    expect(first.status).toBe('rejected');
    expect((first as PromiseRejectedResult).reason).toBeInstanceOf(InvalidKeyError);
    expect(second.status).toBe('fulfilled');
    target.assertCount(1);
  });

  it('of two valid submits racing, exactly one stores the file and the other is a 422', async () => {
    const target = memory('public');
    const token = await sent();
    const a = await found(token);
    const b = await found(token);
    const results = await Promise.allSettled([a.store(target, 'ok'), b.store(target, 'ok')]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const refused = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect(refused.reason).toBeInstanceOf(ValidationError);
    target.assertCount(1);
  });

  it('a disk that fails after the upload was used up leaves it used; the temporary file stays until prune by age', async () => {
    const target = memory('public', BrokenDisk);
    const token = await sent();
    const upload = await found(token);
    await expect(upload.store(target, 'ok')).rejects.toThrow('the disk is full');
    const again = await uploads.resolve(token, SCOPE);
    expect(again).toBeInstanceOf(RejectedUpload);
    expect((again as RejectedUpload).problem).toBe('used');
    uploadsDisk.assertCount(1);
    clock.travel({ milliseconds: 25 * HOUR });
    await uploads.prune(clock.now() - 24 * HOUR);
    uploadsDisk.assertCount(0);
  });

  it('a move that fails on the uploads disk itself leaves the upload used; the file stays until prune by age', async () => {
    const token = await sent();
    const upload = await found(token);
    const move = uploadsDisk.move.bind(uploadsDisk);
    uploadsDisk.move = async () => {
      throw new Error('the move failed');
    };
    await expect(upload.store(uploadsDisk, 'ok')).rejects.toThrow('the move failed');
    uploadsDisk.move = move;
    const again = await uploads.resolve(token, SCOPE);
    expect(again).toBeInstanceOf(RejectedUpload);
    expect((again as RejectedUpload).problem).toBe('used');
    uploadsDisk.assertCount(1);
    clock.travel({ milliseconds: 25 * HOUR });
    await uploads.prune(clock.now() - 24 * HOUR);
    uploadsDisk.assertCount(0);
  });
});
