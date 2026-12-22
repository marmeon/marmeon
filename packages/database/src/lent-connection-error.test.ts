import { connect as tcpConnect, createServer, type Socket } from 'node:net';
import type { Logger } from '@marmeon/core';
import { sql, type Kysely } from 'kysely';
import pg from 'pg';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { freshDatabase, MYSQL_URL, PGSQL_URL, silent } from './__fixtures__/databases.ts';
import type { ConnectionOptions } from './config.ts';
import { Connections } from './connections.ts';
import { CONNECT_TIMEOUT_MS, createPostgresDialect } from './postgres.ts';

// The cases run in `pnpm test:pgsql` and `pnpm test:mysql`, which set MARMEON_TEST_PGSQL_URL and MARMEON_TEST_MYSQL_URL; the others skip them.
const LENT = 'A database connection failed while it was in use; the pool replaces it';
const USAGE = { system: 'The counter', remedy: 'Use another store.' };
const drops: (() => Promise<void>)[] = [];
const closers: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const close of closers.splice(0)) await close();
  for (const drop of drops.splice(0)) await drop();
});

/** Collects what no handler caught, for the length of the test. */
function collectUncaught(): unknown[] {
  const uncaught: unknown[] = [];
  const onUncaught = (error: unknown) => void uncaught.push(error);

  process.on('uncaughtException', onUncaught);
  process.on('unhandledRejection', onUncaught);
  onTestFinished(() => {
    process.off('uncaughtException', onUncaught);
    process.off('unhandledRejection', onUncaught);
  });

  return uncaught;
}

/** A logger that records its warnings, and whose `warn` then fails the way a bad sink does when `mode` says so. */
function recordingLogger(seen: string[], mode?: 'throws' | 'rejects'): Logger {
  const warn = ((message: string) => {
    seen.push(message);
    if (mode === 'rejects') return Promise.reject(new Error('logger down'));
    if (mode === 'throws') throw new Error('logger down');
  }) as Logger['warn'];
  const logger: Logger = { debug() {}, info() {}, warn, error() {}, child: () => logger };

  return logger;
}

async function until(condition: () => boolean | Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 10_000;

  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error('the awaited state did not come');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

type Driver = 'pgsql' | 'mysql';

async function connect(driver: Driver, { mode, options }: { mode?: 'throws' | 'rejects'; options?: object } = {}) {
  const uncaught = collectUncaught();
  const seen: string[] = [];
  const fresh = await freshDatabase(driver, { managed: false });

  drops.push(fresh.drop);
  const named = { default: { ...fresh.options, poolMax: 1, ...options } as ConnectionOptions };
  const connections = new Connections({ connections: named, root: '/', logger: recordingLogger(seen, mode) });
  const admin = new Connections({ connections: { default: fresh.options }, root: '/', logger: silent });

  closers.push(
    () => connections.destroy(),
    () => admin.destroy(),
  );

  const { url } = fresh.options as { url: string };

  return { connections, admin: admin.get<any>(), uncaught, seen, url };
}

async function backendId(driver: Driver, db: Kysely<any>): Promise<number> {
  const query = driver === 'pgsql' ? sql`select pg_backend_pid() as id` : sql`select connection_id() as id`;
  const { rows } = await query.execute(db);

  return Number((rows[0] as { id: number }).id);
}

/** The server's row for the backend `id`: what it runs, or `undefined` once it is gone. */
async function backend(driver: Driver, admin: Kysely<any>, id: number): Promise<string | undefined> {
  const query =
    driver === 'pgsql'
      ? sql`select case when state = 'active' then query else '' end as running from pg_stat_activity where pid = ${id}`
      : sql`select coalesce(info, '') as running from information_schema.processlist where id = ${id}`;
  const { rows } = await query.execute(admin);

  return (rows[0] as { running: string } | undefined)?.running;
}

/** Ends the backend and waits until the server has no trace of it. */
async function end(driver: Driver, admin: Kysely<any>, id: number): Promise<void> {
  if (driver === 'pgsql') await sql`select pg_terminate_backend(${sql.lit(id)})`.execute(admin);
  else await sql`kill ${sql.lit(id)}`.execute(admin);
  await until(async () => (await backend(driver, admin, id)) === undefined);
}

/**
 * Waits until the client has read the server's goodbye with no query running — before that, the next statement would take it.
 * MySQL says nothing about it, so a turn of the event loop has to do there.
 */
async function noticed(driver: Driver, seen: string[], uncaught: unknown[]): Promise<void> {
  if (driver === 'pgsql') await until(() => seen.length > 0 || uncaught.length > 0);
  else await new Promise((resolve) => setTimeout(resolve, 50));
}

const one = (db: Kysely<any>) => sql<{ one: number }>`select 1 as one`.execute(db);

describe.each([
  { driver: 'pgsql' as const, enabled: PGSQL_URL !== undefined },
  { driver: 'mysql' as const, enabled: MYSQL_URL !== undefined },
])('a lent $driver connection that the server ends', ({ driver, enabled }) => {
  it.runIf(enabled)(
    'between two statements of a transaction: rejects the transaction and keeps the process',
    { timeout: 30_000 },
    async () => {
      const { connections, admin, uncaught, seen } = await connect(driver);
      const db = connections.get<any>();
      let ended = false;

      await expect(
        db.transaction().execute(async (trx) => {
          await end(driver, admin, await backendId(driver, trx));
          await noticed(driver, seen, uncaught);
          ended = true;
          await one(trx);
        }),
      ).rejects.toThrow();
      expect(ended).toBe(true);
      expect(uncaught).toEqual([]);
      expect((await one(db)).rows).toHaveLength(1);
      expect(uncaught).toEqual([]);
      // Only Postgres reports it: mysql2 hands the loss to the next statement.
      expect(seen).toEqual(driver === 'pgsql' ? [LENT] : []);
    },
  );

  it.runIf(enabled)('while a query runs: the next query gets another connection at once', { timeout: 30_000 }, async () => {
    const { connections, admin, uncaught, seen } = await connect(driver);
    const db = connections.get<any>();
    const id = await backendId(driver, db);
    const running = (driver === 'pgsql' ? sql`select pg_sleep(20)` : sql`do sleep(20)`).execute(db).then(
      () => undefined,
      (error: unknown) => error,
    );

    await until(async () => (await backend(driver, admin, id))?.includes('sleep(20)') === true);
    if (driver === 'pgsql') await sql`select pg_terminate_backend(${sql.lit(id)})`.execute(admin);
    else await sql`kill ${sql.lit(id)}`.execute(admin);

    expect(await running).toBeInstanceOf(Error);
    expect(await backendId(driver, db)).not.toBe(id);
    // The running query took the server's message.
    expect(seen).toEqual([]);
    expect(uncaught).toEqual([]);
  });
});

/**
 * A TCP proxy to the server of `url`. It does not pass on a chunk that contains `marker`, nor anything the connection sends
 * after it: `instead` says what the client gets. A socket stays half open until `instead` or the cleanup closes it.
 */
async function proxyTo(
  url: string,
  marker: string | Buffer,
  instead: (client: Socket, upstream: Socket) => void,
): Promise<{ url: string; hits: () => number }> {
  const target = new URL(url);
  const sockets: Socket[] = [];
  let hits = 0;
  const server = createServer({ allowHalfOpen: true }, (client) => {
    let hit = false;
    const upstream = tcpConnect(Number(target.port || 5432), target.hostname);

    sockets.push(client, upstream);
    for (const socket of [client, upstream]) socket.on('error', () => {});
    upstream.pipe(client);
    client.on('end', () => {
      if (!hit) upstream.end();
    });
    client.on('data', (chunk: Buffer) => {
      if (hit) return;
      if (!chunk.includes(marker)) return void upstream.write(chunk);
      hit = true;
      hits++;
      instead(client, upstream);
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  closers.unshift(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
  });
  const proxied = new URL(url);

  proxied.hostname = '127.0.0.1';
  proxied.port = String((server.address() as { port: number }).port);

  return { url: proxied.href, hits: () => hits };
}

/** The simple query message of `''`. */
const EMPTY_QUERY = Buffer.from([0x51, 0, 0, 0, 5, 0]);

/** The server's `ErrorResponse` of a session it ends, without the close that follows one. */
function fatalMessage(): Buffer {
  const fields = Buffer.from('SFATAL\0C57P01\0Mgone\0\0');
  const head = Buffer.from([0x45, 0, 0, 0, 0]);

  head.writeInt32BE(fields.length + 4, 1);

  return Buffer.concat([head, fields]);
}

/** The next query of any client fails with this, as if the server had sent it. */
function failNextQuery(severity: string, code: string): void {
  const spy = vi.spyOn(pg.Client.prototype, 'query');

  spy.mockImplementationOnce((() => Promise.reject(Object.assign(new Error('sent'), { severity, code }))) as never);
  onTestFinished(() => spy.mockRestore());
}

/** A statement that contains `marker` rejects as the server worded it, but with `changes`: a severity of another language. */
function rewriteErrors(marker: string, changes: { severity: string; code?: string }) {
  const query = pg.Client.prototype.query as (this: pg.Client, ...args: any[]) => any;
  const spy = vi.spyOn(pg.Client.prototype, 'query');

  spy.mockImplementation(function (this: pg.Client, ...args: any[]) {
    const result = query.apply(this, args);

    if (!String(args[0]).includes(marker)) return result;

    return result.catch((error: object) => {
      throw Object.assign(error, changes);
    });
  } as never);
  onTestFinished(() => spy.mockRestore());

  return spy;
}

describe('a pooled pg client', () => {
  it('has no error listener of ours while it logs in', { timeout: 30_000 }, async () => {
    const sockets: Socket[] = [];
    const server = createServer((socket) => void sockets.push(socket));

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const spy = vi.spyOn(pg.Client.prototype, 'connect');
    const { port } = server.address() as { port: number };
    const driver = createPostgresDialect({ url: `postgres://app@127.0.0.1:${port}/app`, connectTimeoutMs: 500 }).createDriver();

    onTestFinished(async () => {
      spy.mockRestore();
      await driver.destroy();
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
    });
    await driver.init();
    const failed = driver.acquireConnection().then(
      () => undefined,
      (error: unknown) => error,
    );

    await until(() => spy.mock.contexts.length > 0);
    const client = spy.mock.contexts[0] as pg.Client;

    // What pg reports on the client alone during the login must not end up in a listener that drops it.
    expect(() => client.emit('error', new Error('during login'))).toThrow('during login');
    expect(await failed).toBeInstanceOf(Error);
  });
});

describe.runIf(PGSQL_URL !== undefined)('a lent pgsql connection', () => {
  let held: Awaited<ReturnType<typeof connect>>;

  describe('of the infrastructure pool', () => {
    beforeEach(async () => {
      held = await connect('pgsql', { options: { infrastructurePoolMax: 1 } });
    });

    it(
      'that the server ends between two statements: rejects the next one and keeps the process',
      { timeout: 30_000 },
      async () => {
        const { connections, admin, uncaught, seen } = held;
        const db = connections.infrastructure<any>('default', USAGE);
        let ended = false;

        await expect(
          db.connection().execute(async (lease) => {
            await end('pgsql', admin, await backendId('pgsql', lease));
            await noticed('pgsql', seen, uncaught);
            ended = true;
            await one(lease);
          }),
        ).rejects.toThrow();
        expect(ended).toBe(true);
        expect(uncaught).toEqual([]);
        expect((await one(db)).rows).toHaveLength(1);
        expect(seen).toEqual([LENT]);
        expect(uncaught).toEqual([]);
      },
    );
  });

  it.each(['throws', 'rejects'] as const)(
    'keeps the process when the logger of the warning %s',
    { timeout: 30_000 },
    async (mode) => {
      const { connections, admin, uncaught, seen } = await connect('pgsql', { mode });
      const db = connections.get<any>();

      await db.connection().execute(async (lease) => {
        await end('pgsql', admin, await backendId('pgsql', lease));
        await noticed('pgsql', seen, uncaught);
      });
      // A rejection nobody handled is reported after the microtasks have run.
      await new Promise((resolve) => setImmediate(resolve));
      expect(seen).toEqual([LENT]);
      expect(uncaught).toEqual([]);
      expect((await one(db)).rows).toHaveLength(1);
    },
  );

  it('stays in the pool after an ordinary query error', { timeout: 30_000 }, async () => {
    const { connections } = await connect('pgsql');
    const db = connections.get<any>();

    await sql`create table words (word text primary key)`.execute(db);
    await sql`insert into words values ('a')`.execute(db);
    const id = await backendId('pgsql', db);

    await expect(sql`selec 1`.execute(db)).rejects.toMatchObject({ code: '42601' });
    await expect(sql`insert into words values ('a')`.execute(db)).rejects.toMatchObject({ code: '23505' });
    expect(await backendId('pgsql', db)).toBe(id);
  });

  // `lc_messages` translates the severity, so these states count by their SQLSTATE, and the connection is asked.
  it.each(['57P01', '57P02', '57P03', '57P05', '25P03', '25P04'])(
    'leaves the pool when the session ended with SQLSTATE %s and a translated severity',
    { timeout: 30_000 },
    async (code) => {
      const { connections, admin, uncaught, seen } = await connect('pgsql');
      const db = connections.get<any>();
      const id = await backendId('pgsql', db);

      rewriteErrors('pg_sleep', { severity: 'FATALE', code });
      const running = sql`select pg_sleep(20)`.execute(db).then(
        () => undefined,
        (error: unknown) => error,
      );

      await until(async () => (await backend('pgsql', admin, id))?.includes('pg_sleep') === true);
      await sql`select pg_terminate_backend(${sql.lit(id)})`.execute(admin);
      expect(await running).toMatchObject({ severity: 'FATALE', code });
      expect(await backendId('pgsql', db)).not.toBe(id);
      // The socket closed while the client waited for the answer, so nothing had marked it closed before.
      expect(seen).toEqual([LENT]);
      expect(uncaught).toEqual([]);
    },
  );

  it('leaves the pool when the question whether the session lives fails', { timeout: 30_000 }, async () => {
    const { connections } = await connect('pgsql');
    const db = connections.get<any>();
    const id = await backendId('pgsql', db);
    const spy = vi.spyOn(pg.Client.prototype, 'query');
    const failed = () => Promise.reject(Object.assign(new Error('sent'), { severity: 'FATALE', code: '57P01' }));

    spy.mockImplementationOnce(failed as never).mockImplementationOnce(failed as never);
    onTestFinished(() => spy.mockRestore());
    await expect(one(db)).rejects.toMatchObject({ code: '57P01' });
    expect(spy.mock.calls[1]).toEqual(['']);
    expect(await backendId('pgsql', db)).not.toBe(id);
  });

  it.each(['FATAL', 'PANIC'])(
    'leaves the pool after severity %s, whatever the SQLSTATE',
    { timeout: 30_000 },
    async (severity) => {
      const { connections } = await connect('pgsql');
      const db = connections.get<any>();
      const id = await backendId('pgsql', db);

      failNextQuery(severity, 'XX000');
      await expect(one(db)).rejects.toMatchObject({ severity });
      expect(await backendId('pgsql', db)).not.toBe(id);
    },
  );

  it.each(['ERROR', 'ERREUR'])(
    'keeps its transaction after an %s with the SQLSTATE of an ending session',
    { timeout: 30_000 },
    async (severity) => {
      const { connections } = await connect('pgsql');
      const db = connections.get<any>();

      await sql`create table words (word text primary key)`.execute(db);
      const id = await backendId('pgsql', db);

      let asked: unknown[] = [];

      await connections.transaction(async () => {
        await sql`insert into words values ('a')`.execute(db);
        // A nested transaction is a savepoint.
        await expect(
          connections.transaction(() => {
            const spy = rewriteErrors('raise exception', { severity });

            asked = spy.mock.calls;

            return sql`do $$ begin raise exception using errcode = '57P01'; end $$`.execute(db);
          }),
        ).rejects.toMatchObject({ code: '57P01', severity });
      });
      // `ERROR` says by itself that the session lives; another language's word does not.
      expect(asked.filter((call) => (call as unknown[])[0] === '')).toHaveLength(severity === 'ERROR' ? 0 : 1);
      expect(await backendId('pgsql', db)).toBe(id);
      expect((await sql`select word from words`.execute(db)).rows).toEqual([{ word: 'a' }]);
    },
  );

  it('keeps the process when the connection that cancels an aborted query drops', { timeout: 30_000 }, async () => {
    const { admin, uncaught, url } = await connect('pgsql');
    const proxy = await proxyTo(url, 'pg_cancel_backend', (client, upstream) => {
      client.destroy();
      upstream.destroy();
    });
    const connections = new Connections({
      connections: { default: { driver: 'pgsql', url: proxy.url, poolMax: 1, managed: false } },
      root: '/',
      logger: silent,
    });

    closers.unshift(() => connections.destroy());
    const db = connections.get<any>();
    // Kysely writes the failure of its background cancel to the console.
    const printed = vi.spyOn(console, 'error').mockImplementation(() => {});

    onTestFinished(() => printed.mockRestore());
    const id = await backendId('pgsql', db);
    const abort = new AbortController();
    const aborted = sql`select pg_sleep(20)`
      .execute(db, { signal: abort.signal, inflightQueryAbortStrategy: 'cancel query' })
      .then(
        () => undefined,
        (error: unknown) => error,
      );

    await until(async () => (await backend('pgsql', admin, id))?.includes('pg_sleep(20)') === true);
    abort.abort();
    expect(await aborted).toBeInstanceOf(Error);
    await until(() => proxy.hits() > 0 && printed.mock.calls.length > 0);
    // The cancel never arrived; the next query would wait for the sleep.
    await sql`select pg_cancel_backend(${sql.lit(id)})`.execute(admin);
    expect((await one(db)).rows).toHaveLength(1);
    expect(proxy.hits()).toBe(1);
    expect(String(printed.mock.calls[0]![0])).toContain('inflightQueryAbortHandler');
    expect(uncaught).toEqual([]);
  });

  it.each([
    { peer: 'never answers', instead: () => {}, wait: CONNECT_TIMEOUT_MS },
    {
      peer: 'answers with a fatal error and keeps the socket open',
      instead: (client: Socket) => void client.write(fatalMessage()),
      wait: 0,
    },
  ])(
    'gives the caller the original error and drops the client when the peer $peer the question',
    { timeout: 10_000 },
    async ({ instead, wait }) => {
      const { url } = await connect('pgsql');
      const proxy = await proxyTo(url, EMPTY_QUERY, instead);
      const connections = new Connections({
        connections: { default: { driver: 'pgsql', url: proxy.url, poolMax: 1, managed: false } },
        root: '/',
        logger: silent,
      });

      closers.push(() => connections.destroy());
      const db = connections.get<any>();
      const id = await backendId('pgsql', db);
      let failed: unknown;

      onTestFinished(() => void vi.useRealTimers());
      await db.connection().execute(async (lease) => {
        rewriteErrors('raise exception', { severity: 'ERREUR' });
        // Only the timer of the question: the connection is open already.
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        let settled = false;
        const raised = sql`do $$ begin raise exception using errcode = '57P01'; end $$`.execute(lease).then(
          () => undefined,
          (error: unknown) => error,
        );

        void raised.then(() => (settled = true));
        while (proxy.hits() === 0) await new Promise((resolve) => setImmediate(resolve));
        if (wait > 0) {
          await vi.advanceTimersByTimeAsync(wait - 1);
          expect(settled).toBe(false);
          await vi.advanceTimersByTimeAsync(1);
        }

        failed = await raised;
        expect(vi.getTimerCount()).toBe(0);
        vi.useRealTimers();
      });

      expect(failed).toMatchObject({ code: '57P01', severity: 'ERREUR' });
      expect(await backendId('pgsql', db)).not.toBe(id);
    },
  );

  it('passes on what `query` returns when it is no promise', { timeout: 30_000 }, async () => {
    const { connections } = await connect('pgsql');
    const spy = vi.spyOn(pg.Client.prototype, 'query');

    onTestFinished(() => spy.mockRestore());
    await connections
      .get<any>()
      .connection()
      .execute(async (lease) => {
        await one(lease);
        const client = spy.mock.contexts.at(-1) as pg.Client;
        const submitted = new pg.Query('select 1 as one');
        const ended = new Promise((resolve) => submitted.once('end', resolve));

        expect(client.query(submitted)).toBe(submitted);
        await ended;
        const rows = await new Promise((resolve, reject) => {
          const returned: unknown = client.query('select 2 as two', (error, result) =>
            error ? reject(error) : resolve(result.rows),
          );

          expect(returned).toBeUndefined();
        });

        expect(rows).toEqual([{ two: 2 }]);
      });
  });
});
