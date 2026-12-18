import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { ConsoleLogger } from '@marmeon/core';
import { TestClock } from '@marmeon/core/testing';
import { Connections, sql } from '@marmeon/database';
import { markEndedIsolation } from '@marmeon/database/internal';
import { HttpError } from '@marmeon/router';
import type { TemporaryUpload } from './uploads/temporary-upload.ts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { tempDir } from '../../../scripts/test/temp-dir.js';
import { around, deadlock } from './__fixtures__/statements.ts';
import { MemoryDisk } from './drivers/memory.ts';
import { UPLOADS_TABLE } from './index.ts';
import { NO_TEMPORARY_URLS } from './temporary.ts';
import { TemporaryUploads, type TargetRequest } from './uploads/service.ts';

const silent = Object.assign(new ConsoleLogger(), { debug() {}, info() {}, warn() {}, error() {} });

// What InnoDB does to a target that counts and inserts at the same moment as another: it picks one as a deadlock victim. The statements fail here on
// command (the error InnoDB throws, through the real `isRetryableDeadlock`), so the cases do not depend on two requests meeting.
describe('a target InnoDB picks as a deadlock victim', () => {
  let directory: string;
  let connections: Connections;
  let clock: TestClock;
  let disk: MemoryDisk;

  beforeEach(async () => {
    directory = tempDir('marmeon-uploads-deadlock-');
    clock = new TestClock();
    clock.freeze();
    disk = new MemoryDisk({ name: 'uploads', visibility: 'private', url: undefined, temporaryUrls: NO_TEMPORARY_URLS, clock });
    connections = new Connections({
      connections: { default: { driver: 'sqlite', database: join(directory, 'uploads.sqlite'), managed: false } },
      root: directory,
      logger: silent,
    });
    await sql`
      create table ${sql.table(UPLOADS_TABLE)} (
        id varchar(36) primary key, session varchar(64) not null, route varchar(200) not null, field varchar(200) not null,
        disk varchar(100) not null, key varchar(255) not null, name varchar(255) not null, max_bytes bigint not null, size bigint,
        created_at bigint not null, expires_at bigint not null, started_at bigint, uploaded_at bigint, consumed_at bigint
      )
    `.execute(connections.get());
  });
  afterEach(async () => {
    await connections.destroy();
    rmSync(directory, { recursive: true, force: true });
  });

  const service = (db: object, maxOpen = 20) =>
    new TemporaryUploads({
      sweepConflict: () => undefined,
      sql,
      db: (() => ({ db, driver: 'sqlite' })) as never,
      disk: () => disk,
      clock,
      keys: [new Uint8Array(32).fill(7)],
      lifetimeMilliseconds: 3_600_000,
      sendWithinSeconds: 900,
      maxOpen,
      maxOpenBytes: 1024 * 1024 * 1024,
      maxOpenTotalBytes: 0,
      receiveUrl: (id) => `/_marmeon/uploads/${id}`,
    });
  const request = (session: string): TargetRequest => ({
    route: 'avatar.update',
    field: 'avatar',
    rule: { maxBytes: 1000, mime: undefined },
    session,
    name: 'a.png',
    size: 10,
  });
  const rows = async () =>
    (await sql<{ id: string }>`select id from ${sql.table(UPLOADS_TABLE)}`.execute(connections.get())).rows;
  const isInsert = (statement: string) => statement.startsWith('insert');
  const isDelete = (statement: string) => statement.startsWith('delete');

  /** Fails the first `times` statements `matches` accepts; `seen` counts every one of them. */
  function failing(matches: (statement: string) => boolean, times: number, armed = true, error = deadlock) {
    const seen = { count: 0, armed };
    const db = around(connections.get(), {
      before(statement) {
        if (!seen.armed || !matches(statement)) return;
        seen.count++;
        if (seen.count <= times) throw error();
      },
    });

    return { db, seen };
  }

  /** A deadlock that ended the isolation of a test: the transaction it ran in is gone, so a second try would meet a refusal. */
  const ended = () => {
    const error = deadlock();

    markEndedIsolation(error);

    return error;
  };

  it('is not tried again when the deadlock ended the isolation of a test: the deadlock is thrown after one insert', async () => {
    const { db, seen } = failing(isInsert, Infinity, true, ended);

    await expect(service(db).target(request('s'))).rejects.toMatchObject({ errno: 1213, sqlState: '40001' });
    expect(seen.count).toBe(1);
    expect(await rows()).toEqual([]);
  });

  it('is tried again: two deadlocks, then the upload is stored — one row', async () => {
    const { db, seen } = failing(isInsert, 2);
    const target = await service(db).target(request('s'));

    expect(target.token).toMatch(/^tu_/);
    expect(seen.count).toBe(3);
    expect(await rows()).toHaveLength(1);
  });

  it('is answered with a 429, never the deadlock, when every try deadlocks — and nothing is stored', async () => {
    const { db, seen } = failing(isInsert, Infinity);
    const error = await service(db)
      .target(request('s'))
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(HttpError);
    expect(error).toMatchObject({ status: 429 });
    expect(seen.count).toBe(5);
    expect(await rows()).toEqual([]);
  });

  it('rethrows an error that is no deadlock, at the first statement', async () => {
    const boom = Object.assign(new Error('disk is full'), { errno: 1114 });
    const seen = { count: 0 };
    const db = around(connections.get(), {
      before(statement) {
        if (!isInsert(statement)) return;
        seen.count++;
        throw boom;
      },
    });

    await expect(service(db).target(request('s'))).rejects.toBe(boom);
    expect(seen.count).toBe(1);
  });

  /** A target whose own insert is followed by another request's: the count after it finds the limit passed, and the row is taken back. */
  function overtaken(matchesDelete: (statement: string, deletes: number) => boolean, error = deadlock) {
    const seen = { deletes: 0, rival: false };
    const db = around(connections.get(), {
      before(statement) {
        if (isDelete(statement) && matchesDelete(statement, ++seen.deletes)) throw error();
      },
      async after(statement) {
        if (!isInsert(statement) || seen.rival) return;
        seen.rival = true;
        await sql`insert into ${sql.table(UPLOADS_TABLE)} values ('rival', 's', 'r', 'f', 'uploads', 'rival', 'a', 1, 1, 1, ${clock.now() + 60_000}, null, null, null)`.execute(
          connections.get(),
        );
      },
    });

    return { db, seen };
  }

  it('takes its row back when a deadlock hits the delete, then answers 429 — the rival keeps the only place', async () => {
    const { db, seen } = overtaken((_statement, deletes) => deletes <= 2);
    const error = await service(db, 1)
      .target(request('s'))
      .catch((caught: unknown) => caught);

    expect(error).toMatchObject({ status: 429 });
    expect(seen.deletes).toBe(3);
    expect((await rows()).map((row) => row.id)).toEqual(['rival']);
  });

  it('does not try the delete of its own row again when the deadlock ended the isolation of a test', async () => {
    const { db, seen } = overtaken(() => true, ended);

    await expect(service(db, 1).target(request('s'))).rejects.toMatchObject({ errno: 1213, sqlState: '40001' });
    expect(seen.deletes).toBe(1);
  });

  it('answers 429, not the deadlock, when the delete of its own row deadlocks every time', async () => {
    const { db, seen } = overtaken(() => true);
    const error = await service(db, 1)
      .target(request('s'))
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(HttpError);
    expect(error).toMatchObject({ status: 429 });
    expect(seen.deletes).toBe(5);
  });

  const isUpdate = (statement: string) => statement.startsWith('update');
  const stream = () =>
    new ReadableStream<Uint8Array>({
      start: (controller) => (controller.enqueue(new TextEncoder().encode('a;b\n')), controller.close()),
    });

  /** An upload that arrived and was checked, on a service whose `update` and `delete` statements fail as `db` says. */
  async function sent(uploads: TemporaryUploads) {
    const { token } = await uploads.target({ ...request('s'), route: 'import.preview', field: 'file' });

    await uploads.receive(token.slice(3, 39), 's', stream(), undefined);

    return {
      id: token.slice(3, 39),
      upload: (await uploads.resolve(token, { session: 's', route: 'import.preview', field: 'file' })) as TemporaryUpload,
    };
  }

  describe('the single statements that run again', () => {
    it('prune(): a deadlock on the statement that marks the rows is tried again, and the outcome is exact', async () => {
      const plain = service(connections.get());
      const { id } = await sent(plain);

      clock.travel({ hours: 2 });
      const { db, seen } = failing(isUpdate, 1);

      expect(await service(db).prune(clock.now())).toMatchObject({ pruned: 1, failed: 0 });
      expect(seen.count).toBe(2);
      expect(await rows()).toEqual([]);
      expect(await disk.exists(id)).toBe(false);
    });

    it('prune(): three deadlocks in a row on the marking are thrown, and no row was marked', async () => {
      const { id } = await sent(service(connections.get()));

      clock.travel({ hours: 2 });
      const { db, seen } = failing(isUpdate, Infinity);

      await expect(service(db).prune(clock.now())).rejects.toMatchObject({ errno: 1213 });
      expect(seen.count).toBe(3);
      expect((await rows()).map((row) => row.id)).toEqual([id]);
      expect(await disk.exists(id)).toBe(true);
    });

    it('discard(): a deadlock on the statement that claims the upload, and one on the delete of its row, are tried again', async () => {
      const claim = failing(isUpdate, 1, false);
      const first = await sent(service(claim.db));

      claim.seen.armed = true;
      expect(await first.upload.discard()).toBe(true);
      expect(claim.seen.count).toBe(2);
      expect(await rows()).toEqual([]);

      const removal = failing(isDelete, 1, false);
      const second = await sent(service(removal.db));

      removal.seen.armed = true;
      expect(await second.upload.discard()).toBe(true);
      expect(removal.seen.count).toBe(2);
      expect(await rows()).toEqual([]);
      expect(await disk.exists(second.id)).toBe(false);
    });

    it('keep(): a deadlock on its statement is tried again, and the upload is kept', async () => {
      const { db, seen } = failing(isUpdate, 1, false);
      const uploads = service(db);
      const { id, upload } = await sent(uploads);

      seen.armed = true;
      await upload.keep({ scope: 'flow', minutes: 10 });
      expect(seen.count).toBe(2);
      expect(await uploads.staged('s', id, 'flow')).toBeDefined();
    });
  });
});
