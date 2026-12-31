import { ConsoleLogger, err, ok, type Logger } from '@marmeon/core';
import { TestClock } from '@marmeon/core/testing';
import { Connections, isUniqueViolation, sql } from '@marmeon/database';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { freshMysqlDatabase, hashShapeMigrations, migratedConnections, MYSQL_URL } from './__fixtures__/databases.ts';
import { credentialWriter } from './credential-writer.ts';
import { DatabaseEmailChanges, EMAIL_CHANGES_TABLE } from './email-changes.ts';
import { ACCOUNT_STILL_CLAIMED, CLAIM_ACCOUNT, VERIFIED_SESSION_KEY } from './auth.ts';
import { EmailChange } from './email-change.ts';
import { claimTransaction, mysqlTransaction } from './mysql.ts';
import { TwoFactorDisabled } from './events.ts';
import { NewPassword } from './new-password.ts';
import type { PasswordHash } from './hashing.ts';
import { guardContext } from './test-helpers/guard-context.ts';
import { signInStore, twoFactorState } from './test-helpers/stores.ts';
import { MemoryUsers } from './test-helpers/users.ts';
import type { AuthUser } from './user.ts';
import { PASSKEYS_TABLE, PasskeyStore, type NewPasskey } from './passkeys/store.ts';
import { DatabaseAccessTokens } from './tokens.ts';
import { DatabasePasswordResetTokens, PasswordBroker } from './password-reset.ts';
import { SessionFingerprints } from './fingerprint.ts';
import { PasswordHasher } from './hashing.ts';
import { NO_LOGIN_LIMITS } from './test-helpers/login-limits.ts';
import type { UserProvider } from './user.ts';
import { DatabaseSignIns, SIGN_INS_TABLE } from './sign-ins.ts';
import { RECOVERY_CODES_TABLE, TWO_FACTOR_TABLE, TwoFactorStore } from './two-factor/store.ts';
import { createHash } from 'node:crypto';
import { setTimeout as pause } from 'node:timers/promises';

const silent: Logger = Object.assign(new ConsoleLogger(), { debug() {}, info() {} });
const HOUR = 3_600_000;
const KEY = 'k'.repeat(40);

// The cases that need a MySQL server: they run when MARMEON_TEST_MYSQL_URL is set (`pnpm test:mysql`). The contract the stores share is in the suites that run on every driver.
describe.runIf(MYSQL_URL !== undefined)('the auth stores on MySQL', () => {
  let connections: Connections;
  let other: Connections;
  let close: () => Promise<void>;
  const clock = new TestClock();
  const db = () => connections.get<any>();

  beforeAll(async () => {
    ({ connections, close } = await migratedConnections('mysql', undefined, () => clock.now()));
    // A second pool on the same database: what it does is never part of a transaction of `connections`.
    const options = connections.options() as { url: string };

    other = new Connections({
      connections: { default: { driver: 'mysql', url: options.url, poolMax: 2 } },
      root: '/',
      logger: silent,
    });
  }, 60_000);
  afterAll(async () => {
    await other.destroy();
    await close();
  }, 60_000);
  beforeEach(() => {
    clock.freeze(Date.parse('2026-10-05T10:00:00Z'));
  });

  /** `connections`, except that the first `delete` that executes throws the deadlock error. */
  const failingOnce = (only?: string) => {
    const state = { thrown: 0 };
    const wrap = (target: any): any =>
      new Proxy(target, {
        get(object, key) {
          const value = Reflect.get(object, key);

          if (typeof value !== 'function') return value;
          if (key === 'execute')
            return async (...args: unknown[]) => {
              if (state.thrown === 0) {
                state.thrown++;
                throw Object.assign(new Error('Deadlock found when trying to get lock; try restarting transaction'), {
                  errno: 1213,
                  sqlState: '40001',
                });
              }

              return value.apply(object, args);
            };

          return (...args: unknown[]) => {
            const result = value.apply(object, args);

            return typeof result === 'object' && result !== null ? wrap(result) : result;
          };
        },
      });
    const proxied: Connections = new Proxy(connections, {
      get(object, key) {
        const value = Reflect.get(object, key);

        if (typeof value !== 'function') return value;
        if (key === 'get')
          return (...args: unknown[]) => {
            const database = value.apply(object, args);

            return new Proxy(database, {
              get(handle, name) {
                const member = Reflect.get(handle, name);

                return name === 'deleteFrom'
                  ? (...rest: unknown[]) => {
                      const query = member.apply(handle, rest);

                      return only === undefined || rest[0] === only ? wrap(query) : query;
                    }
                  : typeof member === 'function'
                    ? member.bind(handle)
                    : member;
              },
            });
          };

        return value.bind(object);
      },
    });

    return { proxied, state };
  };

  describe('sign-ins', () => {
    beforeEach(async () => {
      await db().deleteFrom(SIGN_INS_TABLE).execute();
    });

    // The contract of `endAll`: the counts of two calls that overlap add up to the rows that there were. (The statement that decides who reports a theft is the next case.)
    it('counts each sign-in once when two sign-outs of the same account run at once', async () => {
      const store = new DatabaseSignIns(connections, clock);

      for (let at = 0; at < 12; at++) await store.create({ userId: 1, userAgent: undefined });
      await store.create({ userId: 2, userAgent: undefined });
      const counts = await Promise.all([store.endAll(1), store.endAll(1)]);

      expect(counts[0]! + counts[1]!).toBe(12);
      expect(await db().selectFrom(SIGN_INS_TABLE).select('user_id').execute()).toEqual([{ user_id: 2 }]);
    });

    it('ends one sign-in for exactly one of two requests that name it', async () => {
      const store = new DatabaseSignIns(connections, clock);
      const id = await store.create({ userId: 1, userAgent: undefined });

      expect((await Promise.all([store.end(1, id), store.end(1, id)])).sort()).toEqual([false, true]);
    });

    it('reports a copied remember-me cookie to exactly one of the requests that present it, and ends every sign-in of the account and none of another', async () => {
      const store = new DatabaseSignIns(connections, clock);
      const own = await store.create({ userId: 1, userAgent: undefined });

      for (let at = 0; at < 4; at++) await store.create({ userId: 1, userAgent: undefined });
      await store.create({ userId: 2, userAgent: undefined });
      await store.create({ userId: 2, userAgent: undefined });
      const copied = await store.issueToken(1, own, { until: new Date(clock.now() + HOUR), fingerprint: 'fingerprint' });
      const rotated = await store.consume(copied);

      expect(rotated.ok).toBe(true);
      clock.travel(60); // the grace for the other tab's request is over
      const answers = await Promise.all(Array.from({ length: 4 }, () => store.consume(copied)));

      expect(answers.filter((answer) => !answer.ok && answer.error.kind === 'stolen')).toHaveLength(1);
      expect(answers.filter((answer) => !answer.ok && answer.error.kind === 'invalid')).toHaveLength(3);
      expect(await db().selectFrom(SIGN_INS_TABLE).select('user_id').execute()).toEqual([{ user_id: 2 }, { user_id: 2 }]);
    });
  });

  describe('sign-ins and the order of locks', () => {
    beforeEach(async () => {
      await db().deleteFrom(SIGN_INS_TABLE).execute();
    });

    /** Waits until a transaction of this database waits for a lock; `data_lock_waits` is live and server-wide, so it is joined to the locks of this database. Counts the work, caps at ten seconds. */
    const untilLockWait = async () => {
      const deadline = Date.now() + 10_000;

      while (Date.now() < deadline) {
        const waits = await sql<{
          n: number | string;
        }>`select count(distinct w.requesting_engine_transaction_id) as n from performance_schema.data_lock_waits w
          join performance_schema.data_locks l on l.engine_lock_id = w.requesting_engine_lock_id where l.object_schema = database()`.execute(
          other.get<any>(),
        );

        if (Number(waits.rows[0]?.n) >= 1) return;
        await new Promise((resolve) => setTimeout(resolve, 20)); // the poll waits for work to happen; it does not measure it
      }

      throw new Error(
        'No transaction of this database came into lock wait within ten seconds: the call did not reach the row the other transaction holds.',
      );
    };

    /** What `#removeAllOf` does: locks the rows of the account, then deletes them (or, with `deleting` off, ends without writing). Resolves with how the call under test ended, once it waits. */
    const against = async <R>(
      call: () => Promise<R>,
      deleting: boolean,
    ): Promise<{ removing: PromiseSettledResult<void>; called: PromiseSettledResult<R> }> => {
      let locked!: () => void;
      const holding = new Promise<void>((resolve) => (locked = resolve));
      let release!: () => void;
      const released = new Promise<void>((resolve) => (release = resolve));
      const removing = connections.transaction(async () => {
        const ids = (
          await db().selectFrom(SIGN_INS_TABLE).select('id').where('user_id', '=', 1).orderBy('id', 'asc').forUpdate().execute()
        ).map((row: { id: string }) => row.id);

        locked();
        await released;
        if (deleting) for (const id of ids) await db().deleteFrom(SIGN_INS_TABLE).where('id', '=', id).execute();
      });

      await holding;
      const called = call();

      try {
        await untilLockWait();
      } catch (error) {
        release();
        await Promise.allSettled([removing, called]);
        throw error;
      }

      release();
      const [removed, result] = await Promise.allSettled([removing, called]);

      expect(removed.status, String((removed as PromiseRejectedResult).reason)).toBe('fulfilled');

      return { removing: removed, called: result };
    };

    const withToken = async () => {
      const store = new DatabaseSignIns(connections, clock);
      const own = await store.create({ userId: 1, userAgent: undefined });

      await store.create({ userId: 1, userAgent: undefined });

      return {
        store,
        cookie: await store.issueToken(1, own, { until: new Date(clock.now() + HOUR), fingerprint: 'fingerprint' }),
      };
    };

    // `removeAllOf` locks the account's rows (through the `user_id` index, then each row by its primary key) and needs the selector's index record when it deletes them. A call that locked the index record first
    // and then waited for the row would be the other half of a deadlock, and inside a transaction of the app it would take that transaction down.
    const calls: Record<
      'consume' | 'rebind' | 'remembered' | 'forgetToken',
      {
        run: (store: DatabaseSignIns, cookie: string) => Promise<unknown>;
        gone: (value: unknown) => boolean;
        kept: (value: unknown) => boolean;
      }
    > = {
      consume: {
        run: (store: DatabaseSignIns, cookie: string) => store.consume(cookie),
        gone: (value: unknown) => (value as { ok: boolean; error: { kind: string } }).error.kind === 'invalid',
        kept: (value: unknown) => (value as { ok: boolean }).ok,
      },
      rebind: {
        run: (store: DatabaseSignIns, cookie: string) => store.rebind(1 as never, cookie, 'fingerprint'),
        gone: (value: unknown) => (value as { ok: boolean; error: { kind: string } }).error.kind === 'invalid',
        kept: (value: unknown) => (value as { ok: boolean }).ok,
      },
      remembered: {
        run: (store: DatabaseSignIns, cookie: string) => store.remembered(cookie),
        gone: (value: unknown) => value === false,
        kept: (value: unknown) => value === true,
      },
      forgetToken: {
        run: (store: DatabaseSignIns, cookie: string) => store.forgetToken(cookie),
        gone: (value: unknown) => value === undefined,
        kept: (value: unknown) => value === undefined,
      },
    };

    it.each(['consume', 'rebind', 'remembered', 'forgetToken'] as const)(
      'does not deadlock %s() of a cookie with a transaction that holds the rows of the account and then deletes them',
      async (method) => {
        const { store, cookie } = await withToken();
        const { called } = await against(() => calls[method].run(store, cookie), true);

        expect(called.status, String((called as PromiseRejectedResult).reason)).toBe('fulfilled');
        expect(calls[method].gone((called as PromiseFulfilledResult<unknown>).value), 'the row went with the transaction').toBe(
          true,
        );
        expect(await db().selectFrom(SIGN_INS_TABLE).select('id').execute()).toEqual([]);
      },
      30_000,
    );

    it.each(['consume', 'rebind', 'remembered'] as const)(
      'answers %s() from the row under the lock when the transaction that held it ends without deleting',
      async (method) => {
        const { store, cookie } = await withToken();
        const { called } = await against(() => calls[method].run(store, cookie), false);

        expect(called.status, String((called as PromiseRejectedResult).reason)).toBe('fulfilled');
        expect(calls[method].kept((called as PromiseFulfilledResult<unknown>).value), 'the row is still there').toBe(true);
      },
      30_000,
    );

    it("deletes the row of the cookie with forgetToken() once the transaction that held it ends without deleting, and leaves the account's other sign-in", async () => {
      const { store, cookie } = await withToken();
      const { called } = await against(() => store.forgetToken(cookie), false);

      expect(called.status, String((called as PromiseRejectedResult).reason)).toBe('fulfilled');
      const left = (await sql<{ remember_selector: string | null }>`select remember_selector from sign_ins`.execute(db())).rows;

      expect(left).toHaveLength(1);
      expect(left[0]!.remember_selector, "the row that is left is not the cookie's").toBeNull();
    }, 30_000);

    // A delete of `id in (…)` can scan the whole table when the account owns most of it, and then locks every row of other accounts and the end of the table until the commit of the
    // transaction of the app. The rows go one by one by their id, which locks no existing row of another account (the gaps around the account's own index entries stay locked).
    it('leaves a sign-in of another account and a new sign-in of a later account unlocked while the revocation after a copied cookie waits for the commit of a transaction of the app', async () => {
      const store = new DatabaseSignIns(connections, clock);
      const own = await store.create({ userId: 1, userAgent: undefined });
      const ids = [own];

      for (let n = 1; n < 30; n++) ids.push(await store.create({ userId: 1, userAgent: undefined }));
      const theirs = await store.create({ userId: 2, userAgent: undefined });

      await store.create({ userId: 2, userAgent: undefined });
      const copied = await store.issueToken(1, own, { until: new Date(clock.now() + HOUR), fingerprint: 'fingerprint' });

      expect((await store.consume(copied)).ok).toBe(true); // the rotation: the copy now holds the previous validator
      clock.travel(60);
      await sql`analyze table sign_ins`.execute(db());
      // The format is named: MySQL 9 explains as a tree by default, which has no `type` column.
      const explained = await sql<{
        type: string;
      }>`explain format=traditional delete from sign_ins where id in (${sql.join(ids)})`.execute(db());

      expect(
        explained.rows[0]?.type,
        "These statistics no longer make the server scan the table for a delete of the account's ids, so the test lacks the state the danger needs and must be rebuilt.",
      ).toBe('ALL');
      const options = connections.options() as { url: string };
      const second = new Connections({
        connections: { default: { driver: 'mysql', url: options.url, poolMax: 1 } },
        root: '/',
        logger: silent,
      });

      try {
        await connections.transaction(
          async () => {
            const answer = await store.consume(copied);

            expect(answer.ok).toBe(false);
            expect(answer.ok ? undefined : answer.error.kind).toBe('stolen');

            // One transaction pins one connection, so the timeout is the one of these statements: a lock held by the first transaction ends it with errno 1205 after a second.
            await second.transaction(async () => {
              await sql`set session innodb_lock_wait_timeout = 1`.execute(second.get<any>());
              expect(await new DatabaseSignIns(second, clock).seen(2, theirs, true)).toBe(true);
              await new DatabaseSignIns(second, clock).create({ userId: 3, userAgent: undefined });
            });
          },
          { isolationLevel: 'repeatable read' },
        );
      } finally {
        await second.destroy();
      }

      const left = await db().selectFrom(SIGN_INS_TABLE).select('user_id').execute();

      expect(left.map((row: { user_id: number | string }) => Number(row.user_id)).sort()).toEqual([2, 2, 3]);
    }, 30_000);

    // A delete of `user_id = ?` can scan the whole table when the account owns most of it, and then locks every row of other accounts and the end of the table until the commit of
    // the transaction of the app. endAll() locks the account's rows through the index and deletes them one by one by their id.
    it.each([
      ['every sign-in', false],
      ['every sign-in but its own', true],
    ] as const)(
      "leaves another account's sign-ins and new sign-ins unlocked while a transaction of the app that called endAll() of %s is still open",
      async (_name, keepOwn) => {
        const store = new DatabaseSignIns(connections, clock);
        const own = await store.create({ userId: 1, userAgent: undefined });

        for (let n = 1; n < 30; n++) await store.create({ userId: 1, userAgent: undefined });
        const theirs = await store.create({ userId: 2, userAgent: undefined });

        await store.create({ userId: 2, userAgent: undefined });
        await sql`analyze table sign_ins`.execute(db());
        // The format is named: MySQL 9 explains as a tree by default, which has no `type` column.
        const explained = (
          await sql<{
            type: string;
            key: string | null;
          }>`explain format=traditional ${sql.raw(`delete from sign_ins where user_id = 1${keepOwn ? ` and id != '${own}'` : ''}`)}`.execute(
            db(),
          )
        ).rows[0];
        const message =
          "These statistics no longer make the server leave the account's index for a delete of its sign-ins, so the test lacks the state the danger needs and must be rebuilt.";

        // Either plan leaves the account's index: a scan of the whole table, or a range over the primary key, which MySQL 8.4 picks for the `id != ?` of the sign-in that stays.
        expect(
          explained?.type === 'ALL' || explained?.key === 'PRIMARY',
          `${message} (type ${explained?.type}, key ${explained?.key})`,
        ).toBe(true);
        const options = connections.options() as { url: string };
        const second = new Connections({
          connections: { default: { driver: 'mysql', url: options.url, poolMax: 1 } },
          root: '/',
          logger: silent,
        });

        try {
          await connections.transaction(
            async () => {
              expect(await store.endAll(1, keepOwn ? own : undefined)).toBe(keepOwn ? 29 : 30);

              // One transaction pins one connection, so the timeout is the one of these statements: a lock held by the first transaction ends it with errno 1205 after a second.
              await second.transaction(async () => {
                await sql`set session innodb_lock_wait_timeout = 1`.execute(second.get<any>());
                expect(await new DatabaseSignIns(second, clock).seen(2, theirs, true)).toBe(true);
                await new DatabaseSignIns(second, clock).create({ userId: 3, userAgent: undefined });
              });
            },
            { isolationLevel: 'repeatable read' },
          );
        } finally {
          await second.destroy();
        }

        const left = await db().selectFrom(SIGN_INS_TABLE).select('user_id').execute();

        expect(left.map((row: { user_id: number | string }) => Number(row.user_id)).sort()).toEqual(
          keepOwn ? [1, 2, 2, 3] : [2, 2, 3],
        );
      },
      30_000,
    );

    // The deadlock error is the one the driver throws, from the first delete of the account's rows: InnoDB does not promise which side of a real deadlock it picks.
    describe("when InnoDB picks the end of the account's sign-ins as the deadlock victim", () => {
      const accounts = async () => {
        const store = new DatabaseSignIns(connections, clock);

        for (let n = 0; n < 3; n++) await store.create({ userId: 1, userAgent: undefined });
        await store.create({ userId: 2, userAgent: undefined });
      };

      it('runs endAll() again where it owns its transaction, and answers the full count', async () => {
        await accounts();
        const { proxied, state } = failingOnce();

        expect(await new DatabaseSignIns(proxied, clock).endAll(1)).toBe(3);
        expect(state.thrown).toBe(1);
        expect(
          (await db().selectFrom(SIGN_INS_TABLE).select('user_id').execute()).map((row: { user_id: number | string }) =>
            Number(row.user_id),
          ),
        ).toEqual([2]);
      });

      it('lets the deadlock error reach the caller of endAll() inside a transaction of the app, which is not run again', async () => {
        await accounts();
        const { proxied, state } = failingOnce();

        await expect(connections.transaction(() => new DatabaseSignIns(proxied, clock).endAll(1))).rejects.toMatchObject({
          errno: 1213,
        });
        expect(state.thrown).toBe(1);
        expect(await db().selectFrom(SIGN_INS_TABLE).select('id').execute()).toHaveLength(4);
      });
    });

    // A transaction of the app at REPEATABLE READ reads its snapshot first: a token that another connection issued after it is still found, as a locking read through the selector finds it.
    it.each(['consume', 'rebind', 'remembered', 'forgetToken'] as const)(
      'finds a token issued after the snapshot of a repeatable-read transaction of the app, in %s()',
      async (method) => {
        const store = new DatabaseSignIns(connections, clock);
        const own = await store.create({ userId: 1, userAgent: undefined });
        const answer = await connections.transaction(
          async () => {
            await db().selectFrom(SIGN_INS_TABLE).select('id').execute(); // fixes the snapshot
            const cookie = await new DatabaseSignIns(other, clock).issueToken(1, own, {
              until: new Date(clock.now() + HOUR),
              fingerprint: 'fingerprint',
            });
            const selector = cookie.split('.')[0];

            // The plain lookup of the store misses the token: the call below takes the path through the selector.
            expect((await sql`select id from sign_ins where remember_selector = ${selector}`.execute(db())).rows).toEqual([]);

            return calls[method].run(store, cookie);
          },
          { isolationLevel: 'repeatable read' },
        );

        if (method === 'forgetToken')
          expect(
            await db().selectFrom(SIGN_INS_TABLE).select('id').where('id', '=', own).execute(),
            'the row of the cookie is gone',
          ).toEqual([]);
        else expect(calls[method].kept(answer)).toBe(true);
      },
      30_000,
    );
  });

  describe('the claim transaction', () => {
    const deadlock = () =>
      Object.assign(new Error('Deadlock found when trying to get lock; try restarting transaction'), {
        errno: 1213,
        sqlState: '40001',
      });

    // A real deadlock needs a second transaction that is the victim by weight, which InnoDB does not promise: the error is the one the driver throws, from inside the work.
    it('runs the work again with `rerun: true` when InnoDB picks it as a deadlock victim, and keeps the write of the attempt that ended only', async () => {
      await db().deleteFrom(SIGN_INS_TABLE).execute();
      let attempts = 0;
      const result = await claimTransaction(
        connections,
        async () => {
          attempts++;
          await new DatabaseSignIns(connections, clock).create({ userId: 7, userAgent: `attempt-${attempts}` });
          if (attempts === 1) throw deadlock();

          return attempts;
        },
        { rerun: true },
      );

      expect(result).toBe(2);
      expect(
        (await db().selectFrom(SIGN_INS_TABLE).select('user_agent').execute()).map(
          (row: { user_agent: string }) => row.user_agent,
        ),
      ).toEqual(['attempt-2']);
    });

    it('runs the work once by default, and at most three times in all with `rerun: true`, then throws the deadlock', async () => {
      let attempts = 0;
      const always = async () => {
        attempts++;
        throw deadlock();
      };

      await expect(claimTransaction(connections, always)).rejects.toMatchObject({ errno: 1213 });
      expect(attempts).toBe(1);
      attempts = 0;
      await expect(claimTransaction(connections, always, { rerun: true })).rejects.toMatchObject({ errno: 1213 });
      expect(attempts).toBe(3);
    });

    // The handlers are the app's code: a rerun would call them twice.
    describe.each([
      ['apply', false],
      ['deliver', true],
    ] as const)('EmailChange.request() with a failing %s handler', (handler, privateRegistration) => {
      it('calls the handler once and hands the deadlock to the caller', async () => {
        await db().deleteFrom(EMAIL_CHANGES_TABLE).execute();
        await db().deleteFrom('users').execute();
        await db().insertInto('users').values({ id: 1, session_key: KEY }).execute();
        const auth = {
          user: async () => ({ id: 1, email: 'ada@example.com' }),
          checkPassword: async () => ({ ok: true }),
          [CLAIM_ACCOUNT]: async () => true,
          [VERIFIED_SESSION_KEY]: () => KEY,
          [ACCOUNT_STILL_CLAIMED]: async () => true,
        };
        const config = { privateRegistration, emailChangeThrottleSeconds: 0, emailChangeMinutes: 60 };
        const service = new EmailChange(
          auth as never,
          undefined as never,
          { factors: async () => [] } as never,
          new DatabaseEmailChanges(connections, clock),
          config as never,
          clock,
          connections,
          { clear: async () => {} } as never,
          { dispatch: async () => {} } as never,
        );
        let calls = 0;
        const fail = async () => {
          calls++;
          throw deadlock();
        };
        const handlers = {
          apply: handler === 'apply' ? fail : async () => ok(undefined),
          deliver: handler === 'deliver' ? fail : async () => {},
        };

        await expect(service.request('new@example.com', 'secret', handlers as never)).rejects.toMatchObject({ errno: 1213 });
        expect(calls).toBe(1);
        expect(await db().selectFrom(EMAIL_CHANGES_TABLE).select('user_id').execute(), 'nothing of the attempt stays').toEqual(
          [],
        );
      });
    });
  });

  describe('changes of address', () => {
    const OLD_KEY = 'the-key-the-session-was-checked-against-0123456789';
    const NEW_KEY = 'the-key-after-the-sessions-ended-0123456789abcdef';
    const hash = (value: string) => createHash('sha256').update(value).digest('hex');
    const changes = () => new DatabaseEmailChanges(connections, clock);
    const expiry = () => new Date(clock.now() + HOUR);

    beforeEach(async () => {
      await db().deleteFrom(EMAIL_CHANGES_TABLE).execute();
      await db().deleteFrom('users').execute();
      await db().insertInto('users').values({ id: 1, session_key: NEW_KEY }).execute();
    });

    const held = async (userId: number) =>
      (
        await sql<{
          user_id: number;
          email: string;
          token_hash: string;
        }>`select user_id, email, token_hash from email_changes where user_id = ${userId}`.execute(db())
      ).rows;

    // The key check is part of the statement that writes (an `update … where exists`): a key that has changed leaves the row it finds as it is.
    it('leaves the row of the account alone and returns undefined for a stale session key, when it holds a change already', async () => {
      const at = expiry();

      await db()
        .insertInto(EMAIL_CHANGES_TABLE)
        .values({
          user_id: 1,
          email: 'same@example.com',
          token_hash: hash('held'),
          session_key: OLD_KEY,
          expires_at: at,
          created_at: new Date(clock.now()),
        })
        .execute();
      const before = await db().selectFrom(EMAIL_CHANGES_TABLE).selectAll().execute();

      expect(await changes().create(1, 'same@example.com', at, OLD_KEY)).toBeUndefined();
      expect(await changes().create(1, 'other@example.com', at, OLD_KEY)).toBeUndefined();
      expect(await db().selectFrom(EMAIL_CHANGES_TABLE).selectAll().execute()).toEqual(before);
      expect((await held(1))[0]!.token_hash).toBe(hash('held'));
    });

    // The same check in the other statement (`insert … select … where`): nothing is inserted.
    it('stores nothing and returns undefined for a stale session key, when the account has no change yet', async () => {
      expect(await changes().create(1, 'new@example.com', expiry(), OLD_KEY)).toBeUndefined();
      expect(await held(1)).toEqual([]);
    });

    it('leaves exactly one row when two requests of an account that has none arrive at once, each with the link it was given or a later one', async () => {
      const [first, second] = await Promise.all([
        changes().create(1, 'first@example.com', expiry(), NEW_KEY),
        changes().create(1, 'second@example.com', expiry(), NEW_KEY),
      ]);

      expect(first).toBeTypeOf('string');
      expect(second).toBeTypeOf('string');
      const rows = await held(1);

      expect(rows).toHaveLength(1);
      expect(
        [`first@example.com:${hash(first!)}`, `second@example.com:${hash(second!)}`],
        "the row is one request's, address and link together",
      ).toContain(`${rows[0]!.email}:${rows[0]!.token_hash}`);
    });

    // A copy of the table with a second unique key: an `on duplicate key update` would act on it and rewrite the row of the account that holds the address.
    it('leaves the row of another account alone when a second unique key of the table is hit', async () => {
      await db().insertInto('users').values({ id: 2, session_key: NEW_KEY }).execute();
      const token = (await changes().create(2, 'taken@example.com', expiry(), NEW_KEY))!;

      await sql`alter table email_changes add unique key email_only (email)`.execute(db());
      try {
        await expect(changes().create(1, 'taken@example.com', expiry(), NEW_KEY)).rejects.toSatisfy(isUniqueViolation);
        expect(await held(1)).toEqual([]);
        expect(await held(2)).toEqual([{ user_id: 2, email: 'taken@example.com', token_hash: hash(token) }]);
      } finally {
        await sql`alter table email_changes drop key email_only`.execute(db());
      }
    });

    it('opens one link for exactly one of two requests that use it at once', async () => {
      const token = (await changes().create(1, 'new@example.com', expiry(), NEW_KEY))!;
      const answers = await Promise.all([
        changes().claim(1, token, new Date(clock.now())),
        changes().claim(1, token, new Date(clock.now())),
      ]);

      expect(answers.filter((answer) => answer === 'new@example.com')).toHaveLength(1);
      expect(answers.filter((answer) => answer === undefined)).toHaveLength(1);
    });

    it('refuses a number for the address: MySQL would compare it with text as a number', async () => {
      await expect(changes().create(1, 5 as never, expiry(), NEW_KEY)).rejects.toThrow(TypeError);
      await expect(changes().pending(1, 5 as never, 'v'.repeat(43))).rejects.toThrow(/must be a string/);
    });
  });

  describe('reset links', () => {
    it('refuses a number for the address, which MySQL would compare with text as a number', async () => {
      const store = new DatabasePasswordResetTokens(connections, clock);

      await expect(store.create(5 as never, 60)).rejects.toThrow(/must be a string/);
      await expect(store.consume(5 as never, 'v'.repeat(43), 60)).rejects.toThrow(/must be a string/);
      await expect(store.forget(5 as never)).rejects.toThrow(/must be a string/);
    });
  });

  describe('two-factor', () => {
    beforeEach(async () => {
      await db().deleteFrom(TWO_FACTOR_TABLE).execute();
      await db().deleteFrom(RECOVERY_CODES_TABLE).execute();
    });

    it('starts a setup once when two starts of one account run at once, and the last secret wins', async () => {
      const store = new TwoFactorStore(connections, clock);

      await Promise.all([store.startSetup(1, 'first-secret'), store.startSetup(1, 'second-secret')]);
      const rows = await db().selectFrom(TWO_FACTOR_TABLE).select('user_id').execute();

      expect(rows).toHaveLength(1);
      expect(['first-secret', 'second-secret']).toContain((await store.find(1))!.encryptedSecret);
    });

    it('leaves a confirmed authenticator alone and refuses the start', async () => {
      const store = new TwoFactorStore(connections, clock);

      await store.startSetup(1, 'the-secret');
      expect(await store.confirm(1, 7, 'the-secret-again', null)).toBe(true);
      await expect(store.startSetup(1, 'another-secret')).rejects.toThrow(/already on/);
      expect(await store.find(1)).toMatchObject({ encryptedSecret: 'the-secret-again', confirmed: true, lastUsedStep: 7 });
    });
  });

  describe('recovery codes and the order of locks', () => {
    const CASES = ['replaceRecoveryCodes', 'removeTotp', 'passkey remove'] as const;
    const hash = (n: number) => String(n).padStart(64, '0');
    const passkey: NewPasskey = {
      userId: 1,
      userHandle: 'handle-1',
      credentialId: 'cred-1',
      publicKey: 'key-1',
      algorithm: -7,
      signCount: 0,
      transports: [],
      aaguid: '00000000-0000-0000-0000-000000000000',
      backupEligible: false,
      backedUp: false,
      name: 'Laptop',
    };

    beforeEach(async () => {
      for (const table of [RECOVERY_CODES_TABLE, TWO_FACTOR_TABLE, PASSKEYS_TABLE]) await db().deleteFrom(table).execute();
    });

    /** Account 1 owns ten of twelve codes, inserted in an order that differs from the order of their hashes. Returns the call of the case, which deletes them, and the id of a code of account 2. */
    const seeded = async (which: (typeof CASES)[number]) => {
      const twoFactor = new TwoFactorStore(connections, clock);
      const passkeys = new PasskeyStore(connections, clock);

      await twoFactor.replaceRecoveryCodes(
        1,
        [7, 2, 9, 0, 5, 3, 8, 1, 6, 4].map((n) => hash(n)),
      );
      await twoFactor.replaceRecoveryCodes(2, [hash(100), hash(101)]);
      if (which === 'removeTotp') await twoFactor.startSetup(1, 'secret');
      if (which === 'passkey remove') await passkeys.create(passkey);
      await sql`analyze table two_factor_recovery_codes`.execute(db());
      const theirs = (await sql<{ id: number }>`select id from two_factor_recovery_codes where user_id = 2 limit 1`.execute(db()))
        .rows[0]!.id;
      const call = async () => {
        if (which === 'replaceRecoveryCodes') return twoFactor.replaceRecoveryCodes(1, [hash(200)]);
        if (which === 'removeTotp') return twoFactor.removeTotp(1, { lastFactor: true });
        const pk = (await passkeys.forUser(1))[0]!.id;

        expect(await passkeys.remove(1, pk, { lastFactorAllowed: true })).toEqual({ ok: true, value: { lastFactor: true } });
      };

      return { theirs, call };
    };
    const codesOf = async (userId: number) =>
      (
        await sql<{ n: number | string }>`select count(*) as n from two_factor_recovery_codes where user_id = ${userId}`.execute(
          db(),
        )
      ).rows[0]!.n;
    const secondConnection = () =>
      new Connections({
        connections: { default: { driver: 'mysql', url: (connections.options() as { url: string }).url, poolMax: 1 } },
        root: '/',
        logger: silent,
      });

    // At REPEATABLE READ and SERIALIZABLE, a delete of `user_id = ?` can scan the whole table when the account owns most of it, and then locks every code of other accounts and the
    // end of the table until the commit of the transaction of the app. The deletes of the three callers lock the account's codes through the index on (user_id, code_hash) and delete them one by one by id.
    it.each(CASES)(
      "leaves another account's recovery codes and new ones unlocked while %s() deletes the codes of an account that owns most of the table and waits for the commit of a transaction of the app",
      async (which) => {
        const { theirs, call } = await seeded(which);
        // The format is named: MySQL 9 explains as a tree by default, which has no `type` column.
        const explain = async (statement: string) =>
          (await sql<{ type: string; key: string | null }>`explain format=traditional ${sql.raw(statement)}`.execute(db()))
            .rows[0];
        const message =
          "These statistics no longer make the server scan the table for a delete of the account's recovery codes, so the test lacks the state the danger needs and must be rebuilt.";

        expect((await explain('delete from two_factor_recovery_codes where user_id = 1'))?.type, message).toBe('ALL');
        expect(
          (await explain('select id from two_factor_recovery_codes where user_id = 1 order by code_hash for update'))?.key,
          message,
        ).toBe('two_factor_recovery_codes_user_id_code_hash_unique');
        const second = secondConnection();

        try {
          await connections.transaction(
            async () => {
              await call();

              // The second transaction pins its own connection and the timeout set here applies to its statements. No timeout is expected: nothing the first transaction still holds
              // is in the way, and a lock that it did hold would end the statement with errno 1205 after a second.
              await second.transaction(async () => {
                await sql`set session innodb_lock_wait_timeout = 1`.execute(second.get<any>());
                expect(
                  (await sql`select id from two_factor_recovery_codes where id = ${theirs} for update`.execute(second.get<any>()))
                    .rows,
                ).toHaveLength(1);
                await sql`insert into two_factor_recovery_codes (user_id, code_hash, created_at, updated_at) values (3, ${hash(300)}, now(), now())`.execute(
                  second.get<any>(),
                );
              });
            },
            { isolationLevel: 'repeatable read' },
          );
        } finally {
          await second.destroy();
        }

        expect(Number(await codesOf(1))).toBe(which === 'replaceRecoveryCodes' ? 1 : 0);
        expect(Number(await codesOf(2))).toBe(2);
        expect(Number(await codesOf(3))).toBe(1);
      },
      30_000,
    );

    // The documented gap locks of the covering read at REPEATABLE READ: a code for the account that another connection inserts waits for the commit. This test pins
    // the locking read (`forUpdate()`); the old delete by `user_id` would pass it too, so it does not show the scan fix.
    it.each(CASES)(
      'makes a new recovery code of the account wait while a repeatable-read transaction of the app that called %s() is still open',
      async (which) => {
        const { call } = await seeded(which);
        const second = secondConnection();

        try {
          await connections.transaction(
            async () => {
              await call();

              // The second transaction pins its own connection and the timeout set here applies to its statements: the lock that the first transaction still holds ends the insert
              // with errno 1205 after a second.
              await expect(
                second.transaction(async () => {
                  await sql`set session innodb_lock_wait_timeout = 1`.execute(second.get<any>());
                  await sql`insert into two_factor_recovery_codes (user_id, code_hash, created_at, updated_at) values (1, ${hash(150)}, now(), now())`.execute(
                    second.get<any>(),
                  );
                }),
              ).rejects.toMatchObject({ errno: 1205 });
            },
            { isolationLevel: 'repeatable read' },
          );
        } finally {
          await second.destroy();
        }

        expect(Number(await codesOf(1))).toBe(which === 'replaceRecoveryCodes' ? 1 : 0);
        expect(Number(await codesOf(2))).toBe(2);
      },
      30_000,
    );

    /** Counts the lock waits on locks of the transaction `trx` (an id of InnoDB); no other connection of the server is looked at. */
    const waitsOn = async (trx: string) =>
      Number(
        (
          await sql<{
            n: number | string;
          }>`select count(*) as n from performance_schema.data_lock_waits where blocking_engine_transaction_id = ${trx}`.execute(
            other.get<any>(),
          )
        ).rows[0]!.n,
      );

    /** The id InnoDB gave the transaction that `on` has open; it must hold a record lock. */
    const trxOf = async (on: Connections) =>
      String(
        // Not information_schema.innodb_trx: its contents are cached for a tenth of a second.
        (
          await sql<{
            trx_id: string;
          }>`select engine_transaction_id as trx_id from performance_schema.data_locks where lock_type = 'RECORD' and thread_id = (select thread_id from performance_schema.threads where processlist_id = connection_id()) limit 1`.execute(
            on.get<any>(),
          )
        ).rows[0]!.trx_id,
      );

    // The codes are locked in the order of the index, so a transaction that locks the last code of the account while the call waits for the first one cannot deadlock with it.
    // Locked in the opposite order, the call would hold the last code while it waits for the first, and the two would wait for each other.
    it.each([...CASES, 'consumeRecoveryCode'] as const)(
      'does not deadlock with a transaction that locks the last recovery code of the account in the order of their hashes while %s() waits for the first one',
      async (which) => {
        const seed = await seeded(which === 'consumeRecoveryCode' ? 'replaceRecoveryCodes' : which);
        // It spends the code whose hash sorts last, which the other transaction locks second.
        const call =
          which === 'consumeRecoveryCode'
            ? async () => expect(await new TwoFactorStore(connections, clock).consumeRecoveryCode(1, hash(9))).toBe(9)
            : seed.call;
        const ids = (
          await sql<{ id: number }>`select id from two_factor_recovery_codes where user_id = 1 order by code_hash asc`.execute(
            db(),
          )
        ).rows.map((row) => row.id);
        const second = secondConnection();
        const lock = (id: number) =>
          sql`select id from two_factor_recovery_codes where id = ${id} for update`.execute(second.get<any>());

        try {
          let calling: Promise<unknown> | undefined;
          const holding = second.transaction(
            async () => {
              await lock(ids[0]!);
              const trx = await trxOf(second);

              // A transaction of the app, so that a deadlock victim is not run again.
              calling = connections.transaction(() => call(), { isolationLevel: 'read committed' });
              const deadline = Date.now() + 10_000;

              while ((await waitsOn(trx)) === 0) {
                if (Date.now() > deadline) throw new Error('The call did not come into a lock wait within ten seconds.');
                await pause(20); // the poll waits for work to happen; it does not measure it
              }

              await lock(ids[ids.length - 1]!);
            },
            { isolationLevel: 'read committed' },
          );
          const settled = [
            ...(await Promise.allSettled([holding])),
            ...(await Promise.allSettled([calling ?? Promise.reject(new Error('The call never started.'))])),
          ];

          expect(settled.map((result) => (result.status === 'fulfilled' ? 'fulfilled' : String(result.reason)))).toEqual([
            'fulfilled',
            'fulfilled',
          ]);
        } finally {
          await second.destroy();
        }

        expect(Number(await codesOf(1))).toBe(which === 'consumeRecoveryCode' ? 10 : which === 'replaceRecoveryCodes' ? 1 : 0);
        expect(Number(await codesOf(2))).toBe(2);
      },
      30_000,
    );

    it('spends a recovery code without waiting while a transaction of the app that replaced the codes of another account is open', async () => {
      await seeded('replaceRecoveryCodes');
      let calling: Promise<number | undefined> | undefined;
      let ended = false;
      let endedBeforeCommit = false;

      try {
        await connections.transaction(
          async () => {
            await new TwoFactorStore(connections, clock).replaceRecoveryCodes(2, [hash(102)]);
            const trx = await trxOf(connections);

            calling = new TwoFactorStore(other, clock).consumeRecoveryCode(1, hash(5));
            const end = () => (ended = true);

            void calling.then(end, end);
            const deadline = Date.now() + 10_000;

            // A short `innodb_lock_wait_timeout` cannot be set for the call beforehand, because the pool resets the session when a connection
            // goes back: the test looks for the wait.
            while (!ended && (await waitsOn(trx)) === 0) {
              if (Date.now() > deadline) throw new Error('The call neither ended nor came into a lock wait within ten seconds.');
              await pause(20); // the poll waits for work to happen; it does not measure it
            }

            endedBeforeCommit = ended;
          },
          { isolationLevel: 'repeatable read' },
        );
      } finally {
        await Promise.allSettled([calling]);
      }

      expect(endedBeforeCommit, 'the call waited for the transaction of the app').toBe(true);
      expect(await calling).toBe(9);
    }, 30_000);

    it.each(['repeatable read', 'serializable'] as const)(
      "leaves another account's recovery codes and new ones unlocked after a wrong and a right code in a %s transaction of the app",
      async (isolationLevel) => {
        await seeded('replaceRecoveryCodes');
        const explained = await sql<{
          type: string;
        }>`explain format=traditional select count(*) from two_factor_recovery_codes where user_id = 1 and used_at is null`.execute(
          db(),
        );

        expect(
          explained.rows[0]?.type,
          "These statistics no longer make the server scan the table for a count of the account's recovery codes, so the test lacks the state the danger needs and must be rebuilt.",
        ).toBe('ALL');
        const theirs = (
          await sql<{ id: number }>`select id from two_factor_recovery_codes where user_id = 2 order by code_hash asc`.execute(
            db(),
          )
        ).rows.map((row) => row.id);
        const second = secondConnection();

        try {
          await connections.transaction(
            async () => {
              const store = new TwoFactorStore(connections, clock);

              expect(await store.consumeRecoveryCode(1, hash(55))).toBeUndefined();
              expect(await store.consumeRecoveryCode(1, hash(5))).toBe(9);

              // A lock the first transaction holds would end a statement with errno 1205 after a second.
              await second.transaction(async () => {
                await sql`set session innodb_lock_wait_timeout = 1`.execute(second.get<any>());
                await sql`select id from two_factor_recovery_codes where id = ${theirs[0]!} for update`.execute(
                  second.get<any>(),
                );
                expect(await new TwoFactorStore(second, clock).consumeRecoveryCode(2, hash(101))).toBe(1);
                await sql`delete from two_factor_recovery_codes where id = ${theirs[0]!}`.execute(second.get<any>());
                await sql`insert into two_factor_recovery_codes (user_id, code_hash, created_at, updated_at) values (3, ${hash(300)}, now(), now())`.execute(
                  second.get<any>(),
                );
              });
            },
            { isolationLevel },
          );
        } finally {
          await second.destroy();
        }

        expect(Number(await codesOf(2))).toBe(1);
        expect(Number(await codesOf(3))).toBe(1);
      },
      30_000,
    );

    it('keeps the codes of the account locked after a wrong code in a transaction of the app', async () => {
      await seeded('replaceRecoveryCodes');
      const mine = (await sql<{ id: number }>`select id from two_factor_recovery_codes where user_id = 1 limit 1`.execute(db()))
        .rows[0]!.id;
      const second = secondConnection();

      try {
        await connections.transaction(
          async () => {
            expect(await new TwoFactorStore(connections, clock).consumeRecoveryCode(1, hash(55))).toBeUndefined();

            await expect(
              second.transaction(async () => {
                await sql`set session innodb_lock_wait_timeout = 1`.execute(second.get<any>());
                await sql`select id from two_factor_recovery_codes where id = ${mine} for update`.execute(second.get<any>());
              }),
            ).rejects.toMatchObject({ errno: 1205 });
          },
          { isolationLevel: 'read committed' },
        );
      } finally {
        await second.destroy();
      }
    }, 30_000);

    it('spends two codes beside each other in one transaction of the app', async () => {
      await seeded('replaceRecoveryCodes');
      const store = new TwoFactorStore(connections, clock);
      const left = await connections.transaction(() =>
        Promise.all([store.consumeRecoveryCode(1, hash(1)), store.consumeRecoveryCode(1, hash(2))]),
      );

      expect(left).not.toContain(undefined);
      expect(await store.remainingRecoveryCodes(1)).toBe(8);
    });

    it('reports a different number of codes left to each of four calls that spend codes of one account at once', async () => {
      await seeded('replaceRecoveryCodes');
      const store = new TwoFactorStore(connections, clock);
      const left = await Promise.all([1, 2, 3, 4].map((n) => store.consumeRecoveryCode(1, hash(n))));

      expect(left.sort()).toEqual([6, 7, 8, 9]);
    });

    it('counts the codes another request spent after the transaction of the app took its snapshot', async () => {
      await seeded('replaceRecoveryCodes');

      await connections.transaction(
        async () => {
          await sql`select count(*) from two_factor_recovery_codes`.execute(db());
          expect(await new TwoFactorStore(other, clock).consumeRecoveryCode(1, hash(1))).toBe(9);
          expect(await new TwoFactorStore(connections, clock).consumeRecoveryCode(1, hash(2))).toBe(8);
        },
        { isolationLevel: 'repeatable read' },
      );
    });

    /** `connections`, except that the first read of the recovery codes after an update of them throws `error`. */
    const failingCount = (error: Error) => {
      const state = { updated: false, thrown: 0 };
      const proxied: Connections = new Proxy(connections, {
        get(object, key) {
          const value = Reflect.get(object, key);

          if (typeof value !== 'function') return value;
          if (key !== 'get') return value.bind(object);

          return (...args: unknown[]) =>
            new Proxy(value.apply(object, args), {
              get(handle, name) {
                const member = Reflect.get(handle, name);

                if (typeof member !== 'function') return member;

                return (...rest: unknown[]) => {
                  if (rest[0] === RECOVERY_CODES_TABLE) {
                    if (name === 'updateTable') state.updated = true;
                    if (name === 'selectFrom' && state.updated && state.thrown === 0) {
                      state.thrown++;
                      throw error;
                    }
                  }

                  return member.apply(handle, rest);
                };
              },
            });
        },
      });

      return { proxied, state };
    };

    it('leaves the code unspent when the count after it fails, and accepts it on the next call', async () => {
      await seeded('replaceRecoveryCodes');
      const store = new TwoFactorStore(connections, clock);
      const failure = new Error('The connection was lost.');
      const { proxied, state } = failingCount(failure);

      await expect(new TwoFactorStore(proxied, clock).consumeRecoveryCode(1, hash(5))).rejects.toBe(failure);
      expect(state.thrown).toBe(1);
      expect(await store.remainingRecoveryCodes(1)).toBe(10);
      expect(await store.consumeRecoveryCode(1, hash(5))).toBe(9);
    });

    it('spends the code once when the count fails with the deadlock error of InnoDB and the transaction runs again', async () => {
      await seeded('replaceRecoveryCodes');
      const { proxied, state } = failingCount(
        Object.assign(new Error('Deadlock found when trying to get lock; try restarting transaction'), {
          errno: 1213,
          sqlState: '40001',
        }),
      );

      expect(await new TwoFactorStore(proxied, clock).consumeRecoveryCode(1, hash(5))).toBe(9);
      expect(state.thrown).toBe(1);
      expect(await new TwoFactorStore(connections, clock).remainingRecoveryCodes(1)).toBe(9);
    });

    // The first delete of a recovery code, the one that every caller runs, throws the deadlock error. Whether InnoDB picks the transaction of the store's call as the victim is not
    // promised; what is promised is that the store's own transaction runs again and a transaction of the app does not.
    describe('when the first delete of a recovery code of the account fails with the deadlock error of InnoDB', () => {
      const seededCodes = async (which: (typeof CASES)[number]) => {
        const twoFactor = new TwoFactorStore(connections, clock);
        const passkeys = new PasskeyStore(connections, clock);

        await twoFactor.replaceRecoveryCodes(1, [hash(1), hash(2), hash(3)]);
        await twoFactor.replaceRecoveryCodes(2, [hash(100)]);
        if (which === 'removeTotp') await twoFactor.startSetup(1, 'secret');
        if (which === 'passkey remove') await passkeys.create(passkey);
      };
      /** The call of the case on the stores over `on`; the codes of account 1 are gone after it, or replaced by one. */
      const callOn = async (which: (typeof CASES)[number], on: Connections) => {
        if (which === 'replaceRecoveryCodes') return new TwoFactorStore(on, clock).replaceRecoveryCodes(1, [hash(200)]);
        if (which === 'removeTotp') return new TwoFactorStore(on, clock).removeTotp(1, { lastFactor: true });
        const pk = (await new PasskeyStore(connections, clock).forUser(1))[0]!.id;

        expect(await new PasskeyStore(on, clock).remove(1, pk, { lastFactorAllowed: true })).toEqual({
          ok: true,
          value: { lastFactor: true },
        });
      };

      it.each(CASES)('runs %s() again where the store opens its own transaction, and deletes every code', async (which) => {
        await seededCodes(which);
        const { proxied, state } = failingOnce(RECOVERY_CODES_TABLE);

        await callOn(which, proxied);
        expect(state.thrown).toBe(1);
        expect(Number(await codesOf(1))).toBe(which === 'replaceRecoveryCodes' ? 1 : 0);
        expect(Number(await codesOf(2))).toBe(1);
      });

      it.each(CASES)(
        'lets the deadlock error reach the caller of %s() inside a transaction of the app, which is not run again, and keeps every code',
        async (which) => {
          await seededCodes(which);
          const { proxied, state } = failingOnce(RECOVERY_CODES_TABLE);

          await expect(connections.transaction(() => callOn(which, proxied))).rejects.toMatchObject({ errno: 1213 });
          expect(state.thrown).toBe(1);
          expect(Number(await codesOf(1))).toBe(3);
          expect(Number(await codesOf(2))).toBe(1);
        },
      );
    });
  });

  describe('credentialWriter', () => {
    beforeAll(async () => {
      await sql`create table accounts (id integer primary key, password text not null, session_key varchar(64), updated_at datetime(3))`.execute(
        db(),
      );
    });
    beforeEach(async () => {
      await sql`delete from accounts`.execute(db());
      // Written with the time of the frozen clock: the compare-and-set below sets the very same values and changes no column.
      await sql`insert into accounts (id, password, session_key, updated_at) values (1, 'hash', ${KEY}, ${new Date(clock.now())})`.execute(
        db(),
      );
    });

    it('counts a row that matched and changed no column as updated (the connection asks for found rows)', async () => {
      const result = await db()
        .updateTable('accounts')
        .set({ session_key: KEY, updated_at: new Date(clock.now()) })
        .where('id', '=', 1)
        .executeTakeFirst();

      expect(result.numUpdatedRows).toBe(1n);
    });

    it('takes the row lock with a compare-and-set of the key it already has, and says true', async () => {
      const writer = credentialWriter(db(), { table: 'accounts' });
      let release!: () => void;
      const released = new Promise<void>((resolve) => (release = resolve));
      let locked!: () => void;
      const holding = new Promise<void>((resolve) => (locked = resolve));
      const claiming = connections.transaction(async () => {
        const held = await writer.updateSessionKey(1, KEY, KEY);

        locked();
        await released;

        return held;
      });

      // A claim that fails before it holds the lock fails the test with its own message, instead of leaving `holding` pending.
      await Promise.race([holding, claiming.then(() => Promise.reject(new Error('the claim ended before it held the lock')))]);
      // A second connection cannot lock the row, and does not wait to learn it.
      const nowait = await sql`select id from accounts where id = 1 for update nowait`.execute(other.get<any>()).then(
        () => undefined,
        (error: unknown) => error as { errno?: number; cause?: { errno?: number }; message?: string },
      );

      release();
      expect(await claiming, 'the same key and the same time: no column changed, and the row counts as updated').toBe(true);
      expect(nowait?.errno ?? nowait?.cause?.errno, `the row of the claim is locked until the commit (${nowait?.message})`).toBe(
        3572,
      );
      const row = (await sql<{ session_key: string }>`select session_key from accounts where id = 1`.execute(db())).rows[0]!;

      expect(row.session_key).toBe(KEY);
    });
  });

  describe('transactions of a claim', () => {
    it("reads what was committed after the transaction's first read, where a plain transaction keeps its snapshot", async () => {
      await sql`create table claim_reads (id integer primary key)`.execute(db());
      const count = async () =>
        Number((await sql<{ n: number | string }>`select count(*) as n from claim_reads`.execute(db())).rows[0]!.n);
      const during = async (run: (work: () => Promise<number[]>) => Promise<number[]>) =>
        run(async () => {
          const first = await count();

          await sql`insert into claim_reads (id) values (${first + 1})`.execute(other.get<any>());

          return [first, await count()];
        });
      const [claimedFirst, claimedAgain] = await during((work) => claimTransaction(connections, work));

      expect(claimedAgain, 'a claim sees the ending that committed since its first read').toBe(claimedFirst! + 1);
      // The control: the same steps in a transaction at the server's default level keep the first read's snapshot.
      const [plainFirst, plainAgain] = await during((work) => connections.transaction(work));

      expect(plainAgain).toBe(plainFirst);
    });

    // The claim of an account would read the snapshot of the app's transaction, where a session that ended since is still valid: it refuses.
    it('refuses to run inside a transaction that is open, and does not call the work', async () => {
      let called = false;

      await expect(
        connections.transaction(() =>
          claimTransaction(connections, async () => {
            called = true;
          }),
        ),
      ).rejects.toThrow(/must run outside a database transaction on MySQL/);
      expect(called).toBe(false);
    });
  });

  describe('locking reads after a lock', () => {
    const passkey = (overrides: Partial<NewPasskey>): NewPasskey => ({
      userId: 1,
      userHandle: 'handle-1',
      credentialId: 'cred-1',
      publicKey: 'key-1',
      algorithm: -7,
      signCount: 0,
      transports: [],
      aaguid: '00000000-0000-0000-0000-000000000000',
      backupEligible: false,
      backedUp: false,
      name: 'Laptop',
      ...overrides,
    });

    beforeEach(async () => {
      for (const table of [PASSKEYS_TABLE, TWO_FACTOR_TABLE, RECOVERY_CODES_TABLE]) await db().deleteFrom(table).execute();
    });

    // The stores `AccountSessions.forget()` calls in the transaction that deletes the account: its factors, recovery codes and passkeys go in that transaction.
    it('removes the authenticator, the recovery codes and the passkeys of an account inside a transaction of the app, and keeps them when it rolls back', async () => {
      const passkeys = new PasskeyStore(connections, clock);
      const twoFactor = new TwoFactorStore(connections, clock);
      const count = async (table: string) => (await db().selectFrom(table).select('user_id').execute()).length;
      const marker = new Error('delete failed');

      await passkeys.create(passkey({}));
      await twoFactor.startSetup(1, 'the-secret');
      await twoFactor.replaceRecoveryCodes(1, ['code-hash']);
      await expect(
        connections.transaction(async () => {
          await twoFactor.removeAll(1);
          await passkeys.removeAll(1);
          expect(await count(PASSKEYS_TABLE), 'inside').toBe(0);
          throw marker;
        }),
      ).rejects.toBe(marker);
      expect([await count(TWO_FACTOR_TABLE), await count(RECOVERY_CODES_TABLE), await count(PASSKEYS_TABLE)]).toEqual([1, 1, 1]);

      await connections.transaction(async () => {
        await twoFactor.removeAll(1);
        await passkeys.removeAll(1);
      });
      expect([await count(TWO_FACTOR_TABLE), await count(RECOVERY_CODES_TABLE), await count(PASSKEYS_TABLE)]).toEqual([0, 0, 0]);
    });

    // A transaction of the app that read before it called the store keeps that snapshot: a plain read after the lock would not see a passkey that was added since, and the removal would take the account's last factor with its recovery codes.
    it('sees a passkey that another request added after the transaction took its snapshot, when removing one', async () => {
      const store = new PasskeyStore(connections, clock);
      const first = await store.create(passkey({}));

      await new TwoFactorStore(connections, clock).replaceRecoveryCodes(1, ['code-hash']);
      const removed = await connections.transaction(async () => {
        await db().selectFrom(PASSKEYS_TABLE).select('id').execute(); // the snapshot
        const now = new Date(clock.now());

        await other
          .get<any>()
          .insertInto(PASSKEYS_TABLE)
          .values({
            user_id: 1,
            user_handle: 'handle-1',
            credential_id: 'cred-2',
            public_key: 'key-2',
            algorithm: -7,
            sign_count: 0,
            transports: '[]',
            aaguid: 'a',
            backup_eligible: false,
            backed_up: false,
            name: 'Phone',
            created_at: now,
            updated_at: now,
          })
          .execute();

        return store.remove(1, first.ok ? first.value.id : -1, { lastFactorAllowed: false });
      });

      expect(removed).toEqual({ ok: true, value: { lastFactor: false } });
      expect(await db().selectFrom(RECOVERY_CODES_TABLE).select('id').execute()).toHaveLength(1);
    });

    it('sees an authenticator that another request confirmed after the transaction took its snapshot, when removing the last passkey', async () => {
      const store = new PasskeyStore(connections, clock);
      const first = await store.create(passkey({}));
      const totp = new TwoFactorStore(other, clock);
      const removed = await connections.transaction(async () => {
        await db().selectFrom(PASSKEYS_TABLE).select('id').execute(); // the snapshot
        await totp.startSetup(1, 'secret');
        await totp.confirm(1, 5, 'secret', null);

        return store.remove(1, first.ok ? first.value.id : -1, { lastFactorAllowed: false });
      });

      expect(removed).toEqual({ ok: true, value: { lastFactor: false } });
    });

    // The other tab's request rotated the token after this transaction took its snapshot: the update of `consume` matches nothing, and its re-read must show the rotation, which makes the cookie the previous validator of the grace.
    it('lets the cookie of the other tab in after a rotation that landed once the transaction had taken its snapshot', async () => {
      await db().deleteFrom(SIGN_INS_TABLE).execute();
      const store = new DatabaseSignIns(connections, clock);
      const own = await store.create({ userId: 1, userAgent: undefined });
      const copied = await store.issueToken(1, own, { until: new Date(clock.now() + HOUR), fingerprint: 'fingerprint' });
      const answer = await connections.transaction(async () => {
        await db().selectFrom(SIGN_INS_TABLE).select('id').execute(); // the snapshot
        expect((await new DatabaseSignIns(other, clock).consume(copied)).ok, 'the other tab rotates').toBe(true);

        return store.consume(copied);
      });

      expect(answer).toMatchObject({ ok: true, value: { userId: 1, cookie: undefined } });
    });

    // The app's transaction took its snapshot after a rotation, and another request ended the sign-in since: the cookie of the grace period must not sign in on a row that is gone.
    it('refuses the previous validator of the grace period when the sign-in was ended after the transaction took its snapshot', async () => {
      await db().deleteFrom(SIGN_INS_TABLE).execute();
      const store = new DatabaseSignIns(connections, clock);
      const own = await store.create({ userId: 1, userAgent: undefined });
      const previous = await store.issueToken(1, own, { until: new Date(clock.now() + HOUR), fingerprint: 'fingerprint' });

      expect((await store.consume(previous)).ok, 'the rotation').toBe(true);
      const answer = await connections.transaction(async () => {
        await db().selectFrom(SIGN_INS_TABLE).select('id').execute(); // the snapshot, after the rotation
        expect(await new DatabaseSignIns(other, clock).end(1, own)).toBe(true);

        return store.consume(previous);
      });

      expect(answer).toMatchObject({ ok: false, error: { kind: 'invalid' } });
    });

    it('says a remember-me cookie of an ended sign-in is not remembered, whatever the snapshot of the transaction', async () => {
      await db().deleteFrom(SIGN_INS_TABLE).execute();
      const store = new DatabaseSignIns(connections, clock);
      const own = await store.create({ userId: 1, userAgent: undefined });
      const cookie = await store.issueToken(1, own, { until: new Date(clock.now() + HOUR), fingerprint: 'fingerprint' });
      const remembered = await connections.transaction(async () => {
        await db().selectFrom(SIGN_INS_TABLE).select('id').execute(); // the snapshot
        expect(await new DatabaseSignIns(other, clock).end(1, own)).toBe(true);

        return store.remembered(cookie);
      });

      expect(remembered).toBe(false);
    });

    // `rebind()` also decides the theft branch: a rotation by the copy's holder after the snapshot must still be reported, with every sign-in of the account ended.
    it('reports a theft when the holder of a copy rotated the token after the transaction took its snapshot, and ends every sign-in of the account', async () => {
      await db().deleteFrom(SIGN_INS_TABLE).execute();
      const store = new DatabaseSignIns(connections, clock);
      const own = await store.create({ userId: 1, userAgent: undefined });

      await store.create({ userId: 1, userAgent: undefined });
      const first = await store.issueToken(1, own, { until: new Date(clock.now() + HOUR), fingerprint: 'fingerprint' });
      const second = await store.consume(first);

      expect(second.ok && second.value.cookie, 'the first rotation').toBeTruthy();
      const answer = await connections.transaction(async () => {
        await db().selectFrom(SIGN_INS_TABLE).select('id').execute(); // the snapshot: the first cookie is the previous validator of the grace period
        const third = await new DatabaseSignIns(other, clock).consume((second as { value: { cookie: string } }).value.cookie);

        expect(third.ok, "the copy's holder rotates again").toBe(true);

        return store.rebind(1, first, 'fingerprint');
      });

      expect(answer).toMatchObject({ ok: false, error: { kind: 'stolen' } });
      expect(await db().selectFrom(SIGN_INS_TABLE).select('id').execute()).toEqual([]);
    });

    it('says a sign-in that ended after the transaction took its snapshot is not seen', async () => {
      await db().deleteFrom(SIGN_INS_TABLE).execute();
      const store = new DatabaseSignIns(connections, clock);
      const own = await store.create({ userId: 1, userAgent: undefined });
      const seen = await connections.transaction(async () => {
        await db().selectFrom(SIGN_INS_TABLE).select('id').execute(); // the snapshot
        expect(await new DatabaseSignIns(other, clock).end(1, own)).toBe(true);

        return store.seen(1, own, true);
      });

      expect(seen).toBe(false);
    });

    it('says a sign-in that ended after the snapshot is not seen, also without a touch', async () => {
      await db().deleteFrom(SIGN_INS_TABLE).execute();
      const store = new DatabaseSignIns(connections, clock);
      const own = await store.create({ userId: 1, userAgent: undefined });
      const seen = await connections.transaction(async () => {
        await db().selectFrom(SIGN_INS_TABLE).select('id').execute(); // the snapshot
        expect(await new DatabaseSignIns(other, clock).end(1, own)).toBe(true);

        return store.seen(1, own, false);
      });

      expect(seen).toBe(false);
    });

    // Both write after they read: a share lock for both would deadlock on the upgrade.
    it('sees a sign-in for two touching requests at once inside transactions of the app, without a deadlock', async () => {
      await db().deleteFrom(SIGN_INS_TABLE).execute();
      const store = new DatabaseSignIns(connections, clock);
      const own = await store.create({ userId: 1, userAgent: undefined });

      clock.travel(3600); // past the granularity of the touch
      const answers = await Promise.all([
        connections.transaction(() => store.seen(1, own, true)),
        connections.transaction(() => store.seen(1, own, true)),
      ]);

      expect(answers).toEqual([true, true]);
    });

    it('gives one rotation and one grace answer when two tabs present one cookie inside transactions of the app, without a deadlock', async () => {
      await db().deleteFrom(SIGN_INS_TABLE).execute();
      const store = new DatabaseSignIns(connections, clock);
      const own = await store.create({ userId: 1, userAgent: undefined });
      const cookie = await store.issueToken(1, own, { until: new Date(clock.now() + HOUR), fingerprint: 'fingerprint' });
      const answers = await Promise.all([
        connections.transaction(() => store.consume(cookie)),
        connections.transaction(() => store.consume(cookie)),
      ]);

      expect(answers.every((answer) => answer.ok)).toBe(true);
      const cookies = answers.map((answer) => (answer.ok ? answer.value.cookie : 'failed'));

      expect(cookies.filter((value) => value === undefined)).toHaveLength(1);
      expect(cookies.filter((value) => typeof value === 'string')).toHaveLength(1);
    });

    it('does not open a link for an account whose key changed after the transaction took its snapshot', async () => {
      const OLD = 'the-key-the-session-was-checked-against-0123456789';

      await db().deleteFrom(EMAIL_CHANGES_TABLE).execute();
      await db().deleteFrom('users').execute();
      await db().insertInto('users').values({ id: 1, session_key: OLD }).execute();
      const changes = new DatabaseEmailChanges(connections, clock);
      const token = (await changes.create(1, 'new@example.com', new Date(clock.now() + HOUR), OLD))!;
      const claimed = await connections.transaction(async () => {
        await db().selectFrom('users').select('id').execute(); // the snapshot
        await sql`update users set session_key = ${'a-key-written-by-the-end-of-the-sessions-0123456'} where id = 1`.execute(
          other.get<any>(),
        );

        return changes.claim(1, token, new Date(clock.now()));
      });

      expect(claimed).toBeUndefined();
      expect(
        (await db().selectFrom(EMAIL_CHANGES_TABLE).select('email').execute()).map((row: { email: string }) => row.email),
      ).toEqual(['new@example.com']);
    });
  });

  describe('access tokens', () => {
    // A connection that does not manage the tables has no migration metadata: the store must not depend on it for the id of a new row.
    it('creates, finds and revokes a token on a connection that does not manage the tables', async () => {
      // A database without the record of migrations, as another tool manages it: no projection tells the store which column is the key.
      const fresh = await freshMysqlDatabase();
      const unmanaged = new Connections({
        connections: { default: { driver: 'mysql', url: fresh.url, poolMax: 2, managed: false } },
        root: '/',
        logger: silent,
      });

      try {
        await sql`create table personal_access_tokens (id bigint not null auto_increment primary key, user_id bigint not null, name varchar(255) not null, token_hash varchar(64) not null unique, abilities json not null, last_used_at datetime(3) null, expires_at datetime(3) null, created_at datetime(3) not null, updated_at datetime(3) not null)`.execute(
          unmanaged.get<any>(),
        );
        const tokens = new DatabaseAccessTokens(unmanaged, { tokenPrefix: 'marmeon_' } as never, clock);
        const made = await tokens.create(1, 'CI', { abilities: ['read'], expiresIn: null });

        expect(made.token).toMatchObject({ userId: 1, name: 'CI', abilities: ['read'] });
        expect(await tokens.find(made.plainText)).toMatchObject({ id: made.token.id, name: 'CI' });
        expect(await tokens.revoke(1, made.token.id)).toBe(true);
        expect(await tokens.find(made.plainText)).toBeUndefined();
      } finally {
        await unmanaged.destroy();
        await fresh.drop();
      }
    });

    // A delete of `user_id = ?` can scan the whole table when the account owns most of it, and then locks every row of other accounts and the end of the table until the commit of
    // the transaction of the app. revokeAll() locks the account's tokens through the index and deletes them one by one by their id.
    it("leaves another account's tokens and new tokens unlocked while a transaction of the app that called revokeAll() of an account that owns most of the table is still open", async () => {
      // The index the foreign key of the kit's migration gives the table on MySQL; the fixture has no foreign key.
      await sql`create index personal_access_tokens_user_id_index on personal_access_tokens (user_id)`.execute(db());
      await sql`delete from personal_access_tokens`.execute(db());

      try {
        const config = { tokenPrefix: 'marmeon_' } as never;
        const tokens = new DatabaseAccessTokens(connections, config, clock);

        for (let n = 0; n < 30; n++) await tokens.create(1, 'CI', { abilities: ['*'], expiresIn: null });
        const theirs = (await tokens.create(2, 'CI', { abilities: ['*'], expiresIn: null })).token;

        await tokens.create(2, 'CI', { abilities: ['*'], expiresIn: null });
        await sql`analyze table personal_access_tokens`.execute(db());
        // The format is named: MySQL 9 explains as a tree by default, which has no `type` column.
        const explain = async (statement: string) =>
          (await sql<{ type: string; key: string | null }>`explain format=traditional ${sql.raw(statement)}`.execute(db()))
            .rows[0];
        const message =
          "These statistics no longer make the server leave the account's index for a delete of its tokens, so the test lacks the state the danger needs and must be rebuilt.";

        expect((await explain('delete from personal_access_tokens where user_id = 1'))?.type, message).toBe('ALL');
        expect(
          (await explain('select id from personal_access_tokens where user_id = 1 order by id for update'))?.key,
          message,
        ).toBe('personal_access_tokens_user_id_index');
        const options = connections.options() as { url: string };
        const second = new Connections({
          connections: { default: { driver: 'mysql', url: options.url, poolMax: 1 } },
          root: '/',
          logger: silent,
        });

        try {
          await connections.transaction(
            async () => {
              expect(await tokens.revokeAll(1)).toBe(30);

              // One transaction pins one connection, so the timeout is the one of these statements: a lock held by the first transaction ends it with errno 1205 after a second.
              await second.transaction(async () => {
                await sql`set session innodb_lock_wait_timeout = 1`.execute(second.get<any>());
                const other = new DatabaseAccessTokens(second, config, clock);

                await other.touch(theirs);
                await other.create(3, 'CI', { abilities: ['*'], expiresIn: null });
              });
            },
            { isolationLevel: 'repeatable read' },
          );
        } finally {
          await second.destroy();
        }

        expect((await tokens.list(1)).length).toBe(0);
        expect((await tokens.list(2)).length).toBe(2);
        expect((await tokens.list(3)).length).toBe(1);
      } finally {
        await sql`drop index personal_access_tokens_user_id_index on personal_access_tokens`.execute(db());
        await sql`delete from personal_access_tokens`.execute(db());
      }
    }, 30_000);

    // The covering read locks with the gaps next to the account's index entries at REPEATABLE READ: a token for the account that another connection inserts waits for the commit.
    it('makes a new token of the account wait while a repeatable-read transaction of the app that called revokeAll() is still open', async () => {
      // The index the foreign key of the kit's migration gives the table on MySQL; the fixture has no foreign key.
      await sql`create index personal_access_tokens_user_id_index on personal_access_tokens (user_id)`.execute(db());
      await sql`delete from personal_access_tokens`.execute(db());

      try {
        const config = { tokenPrefix: 'marmeon_' } as never;
        const tokens = new DatabaseAccessTokens(connections, config, clock);

        for (let n = 0; n < 3; n++) await tokens.create(1, 'CI', { abilities: ['*'], expiresIn: null });
        await tokens.create(2, 'CI', { abilities: ['*'], expiresIn: null });
        const options = connections.options() as { url: string };
        const second = new Connections({
          connections: { default: { driver: 'mysql', url: options.url, poolMax: 1 } },
          root: '/',
          logger: silent,
        });

        try {
          await connections.transaction(
            async () => {
              expect(await tokens.revokeAll(1)).toBe(3);

              // One transaction pins one connection, so the timeout is the one of these statements: a lock held by the first transaction ends the insert with errno 1205 after a second.
              await expect(
                second.transaction(async () => {
                  await sql`set session innodb_lock_wait_timeout = 1`.execute(second.get<any>());
                  await new DatabaseAccessTokens(second, config, clock).create(1, 'CI', { abilities: ['*'], expiresIn: null });
                }),
              ).rejects.toMatchObject({ errno: 1205 });
            },
            { isolationLevel: 'repeatable read' },
          );
        } finally {
          await second.destroy();
        }

        expect(await tokens.list(1)).toEqual([]);
        expect(await tokens.list(2)).toHaveLength(1);
      } finally {
        await sql`drop index personal_access_tokens_user_id_index on personal_access_tokens`.execute(db());
        await sql`delete from personal_access_tokens`.execute(db());
      }
    }, 30_000);

    // The deadlock error is the one the driver throws, from the first delete of the account's tokens: InnoDB does not promise which side of a real deadlock it picks.
    describe("when InnoDB picks the end of the account's tokens as the deadlock victim", () => {
      const tokensOfTwo = async () => {
        const tokens = new DatabaseAccessTokens(connections, { tokenPrefix: 'marmeon_' } as never, clock);

        await sql`delete from personal_access_tokens`.execute(db());
        for (let n = 0; n < 3; n++) await tokens.create(1, 'CI', { abilities: ['*'], expiresIn: null });
        await tokens.create(2, 'CI', { abilities: ['*'], expiresIn: null });
      };
      const remaining = async () =>
        (await db().selectFrom('personal_access_tokens').select('user_id').execute()).map((row: { user_id: number | string }) =>
          Number(row.user_id),
        );

      it('runs revokeAll() again where it owns its transaction, and answers the full count', async () => {
        await tokensOfTwo();
        const { proxied, state } = failingOnce();

        expect(await new DatabaseAccessTokens(proxied, { tokenPrefix: 'marmeon_' } as never, clock).revokeAll(1)).toBe(3);
        expect(state.thrown).toBe(1);
        expect(await remaining()).toEqual([2]);
      });

      it('lets the deadlock error reach the caller of revokeAll() inside a transaction of the app, which is not run again', async () => {
        await tokensOfTwo();
        const { proxied, state } = failingOnce();

        await expect(
          connections.transaction(() =>
            new DatabaseAccessTokens(proxied, { tokenPrefix: 'marmeon_' } as never, clock).revokeAll(1),
          ),
        ).rejects.toMatchObject({ errno: 1213 });
        expect(state.thrown).toBe(1);
        expect(await remaining()).toHaveLength(4);
      });
    });
  });

  describe('passkeys on a table with credential_id_hash', () => {
    let hashed: Connections;
    let closeHashed: () => Promise<void>;

    beforeAll(async () => {
      ({ connections: hashed, close: closeHashed } = await migratedConnections('mysql', hashShapeMigrations(), () =>
        clock.now(),
      ));
    }, 60_000);
    afterAll(() => closeHashed(), 60_000);
    beforeEach(async () => {
      await hashed.get<any>().deleteFrom(PASSKEYS_TABLE).execute();
      await db().deleteFrom(PASSKEYS_TABLE).execute();
    });
    const passkey = (credentialId: string, userId = 1): NewPasskey => ({
      userId,
      userHandle: `handle-${userId}`,
      credentialId,
      publicKey: 'key-1',
      algorithm: -7,
      signCount: 0,
      transports: [],
      aaguid: '00000000-0000-0000-0000-000000000000',
      backupEligible: false,
      backedUp: false,
      name: 'Laptop',
    });

    // The longest id the specification allows is 1023 bytes: 1364 characters of base64url. The unique index of the old shape holds 768.
    it('stores and finds a credential id of 1364 characters, which the old shape refuses with errno 1406', async () => {
      const id = 'Ab_-'.repeat(341);

      expect(id).toHaveLength(1364);
      const store = new PasskeyStore(hashed, clock);
      const created = await store.create(passkey(id));

      expect(created.ok).toBe(true);
      expect(await store.findByCredentialId(id)).toMatchObject({ credentialId: id });
      await expect(new PasskeyStore(connections, clock).create(passkey(id))).rejects.toMatchObject({ errno: 1406 });
    });

    it('lets exactly one of two parallel creations of one credential id win, the other is a duplicate', async () => {
      const store = new PasskeyStore(hashed, clock);
      const results = await Promise.all([store.create(passkey('same-id', 1)), store.create(passkey('same-id', 2))]);

      expect(results.filter((result) => result.ok)).toHaveLength(1);
      expect(results.filter((result) => !result.ok)).toEqual([
        { ok: false, error: { kind: 'duplicate', columns: ['credential_id'] } },
      ]);
    });
  });

  describe('passkeys', () => {
    it('refuses a number for the credential id, which MySQL would compare with text as a number', async () => {
      await expect(new PasskeyStore(connections, clock).findByCredentialId(5 as never)).rejects.toThrow(/must be a string/);
    });
  });

  describe('new password', () => {
    // `removeAll()` of the factors, then the factors read again to tell whether any is left: a removal that committed after the first read must show.
    it('reads the factors it removed afresh, so that a removal of another request is neither an error nor a missing notice', async () => {
      await sql`create table held_factors (id integer primary key)`.execute(db());
      await sql`insert into held_factors (id) values (1)`.execute(db());
      let reads = 0;
      const state = twoFactorState({
        factors: async () => {
          const count = Number(
            (await sql<{ n: number | string }>`select count(*) as n from held_factors`.execute(db())).rows[0]!.n,
          );

          if (++reads === 1) await sql`delete from held_factors`.execute(other.get<any>()); // lands after the first read, which took the snapshot

          return count > 0 ? ['totp'] : [];
        },
        removeAll: async () => {},
      });
      const events: object[] = [];
      const logged: string[] = [];
      const logger = { info() {}, warn() {}, error: (message: string) => logged.push(message) } as never;
      const users = new MemoryUsers<AuthUser>();

      users.add(
        { id: 1, name: 'Ada', email: 'ada@example.com' },
        'old' as unknown as PasswordHash,
        'old-session-key-of-the-account-0123456789',
      );
      const newPassword = new NewPassword(
        guardContext({
          accessTokens: { revokeAll: async () => 0 } as never,
          settings: { revokeTokensOnPasswordChange: false } as never,
          signIns: signInStore({ endAll: async () => 0, dropToken: async () => {} }),
          factors: state,
          connections,
          logger,
          events: { dispatch: async (event: object) => void events.push(event) } as never,
        }),
      );

      await newPassword.store(users, 1, 'hash' as unknown as PasswordHash, 'reset', {
        id: 1,
        email_verified_at: null,
        first_verified_at: null,
      } as never);
      expect(logged, 'no factor is left, so nothing is logged as left behind').toEqual([]);
      expect(
        events.some((event) => event instanceof TwoFactorDisabled),
        'the owner is told',
      ).toBe(true);
    });
  });

  describe('a reset inside a transaction of the app', () => {
    const EMAIL = 'mysql-reset-claim@example.com';
    const OLD_KEY = 'old-session-key-of-the-account-0123456789';
    const hasher = new PasswordHasher({
      driver: 'argon2id',
      argon2: { memory: 1024, time: 1, parallelism: 1 },
      scrypt: { cost: 10, blockSize: 8, parallelism: 1 },
    });

    beforeAll(async () => {
      await sql`create table reset_accounts (id integer primary key, password text not null, session_key varchar(64), updated_at datetime(3))`.execute(
        db(),
      );
    });
    afterAll(async () => {
      await sql`drop table reset_accounts`.execute(db());
    });
    beforeEach(async () => {
      await sql`delete from reset_accounts`.execute(db());
      await sql`delete from password_reset_tokens where email = ${EMAIL}`.execute(db());
      await sql`insert into reset_accounts (id, password, session_key, updated_at) values (1, 'hash', ${OLD_KEY}, ${new Date(clock.now())})`.execute(
        db(),
      );
    });

    const accounts = (): UserProvider => {
      const credentials = async (id: number) => {
        const row = (
          await sql<{
            id: number;
            password: string;
            session_key: string | null;
          }>`select id, password, session_key from reset_accounts where id = ${id}`.execute(db())
        ).rows[0];

        return row === undefined
          ? undefined
          : { user: { id: row.id, name: 'Ada', email: EMAIL }, passwordHash: row.password as never, sessionKey: row.session_key };
      };
      const writer = credentialWriter(db(), { table: 'reset_accounts' });

      return {
        findById: credentials as never,
        findForSignIn: async (email) => (email === EMAIL ? credentials(1) : undefined),
        updatePasswordHash: (id, hash, options) => writer.updatePasswordHash(id as number, hash, options),
        updateSessionKey: (id, key, expected) => writer.updateSessionKey(id as number, key, expected),
        updateEverySessionKey: (key) => writer.updateEverySessionKey(key),
      };
    };

    // The password is hashed after the account was read; what `other` does lands in that time, on another connection.
    it.each([
      ['rotates the session key', () => sql`update reset_accounts set session_key = ${'k'.repeat(40)} where id = 1`],
      ['deletes the row', () => sql`delete from reset_accounts where id = 1`],
    ])(
      'answers invalid-token and spends the link when another connection %s while the password is hashed',
      async (_name, change) => {
        const resets = new DatabasePasswordResetTokens(connections, clock);
        const fingerprints = new SessionFingerprints({ key: new Uint8Array(32).fill(3), previousKeys: [] });
        const hashing = { make: async (password: string) => (await change().execute(other.get<any>()), hasher.make(password)) };
        const broker = new PasswordBroker(
          guardContext({
            users: accounts(),
            passwordResets: resets,
            settings: { resetMinutes: 60, resetThrottleSeconds: 0 } as never,
            fingerprints,
            newPassword: new NewPassword(
              guardContext({
                accessTokens: { revokeAll: async () => 0 } as never,
                settings: { revokeTokensOnPasswordChange: false } as never,
                signIns: signInStore({ endAll: async () => 0, dropToken: async () => {} }),
                connections,
                logger: silent,
              }),
            ),
            signInThrottle: { ...NO_LOGIN_LIMITS, clearAccount: async () => {} } as never,
          }),
          hashing as never,
          { dispatch: async () => {} } as never,
        );
        const created = await broker.createToken(EMAIL);

        if (!created.ok) throw new Error('no token');
        // Inside a transaction of the app, which keeps its REPEATABLE READ snapshot of the account.
        const answer = await connections.transaction(() =>
          broker.reset(EMAIL, created.value.token, 'a new password that is long enough'),
        );

        expect(answer).toStrictEqual(err({ kind: 'invalid-token' }));
        const links = (await sql`select email from password_reset_tokens where email = ${EMAIL}`.execute(db())).rows;

        expect(links, 'the link is spent').toEqual([]);
      },
    );
  });

  describe('deadlocks', () => {
    const deadlock = () => Object.assign(new Error('Deadlock found when trying to get lock'), { errno: 1213, sqlState: '40001' });

    it('runs the work of a transaction again after a deadlock', async () => {
      let calls = 0;
      const answer = await mysqlTransaction(connections, async () => {
        if (++calls === 1) throw deadlock();

        return 'done';
      });

      expect(answer).toBe('done');
      expect(calls).toBe(2);
    });

    it('gives up after three attempts at a deadlock that does not go away', async () => {
      let calls = 0;
      const failure = deadlock();

      await expect(
        mysqlTransaction(connections, async () => {
          calls++;
          throw failure;
        }),
      ).rejects.toBe(failure);
      expect(calls).toBe(3);
    });

    it('does not run the work again inside a transaction of the app: the error goes to its owner', async () => {
      let calls = 0;
      const failure = deadlock();

      await expect(
        connections.transaction(() =>
          mysqlTransaction(connections, async () => {
            calls++;
            throw failure;
          }),
        ),
      ).rejects.toBe(failure);
      expect(calls).toBe(1);
    });

    // `@@transaction_isolation` shows the session's level, not the one set for the next transaction: the level is read off what the transaction sees.
    it('opens its own transaction at READ COMMITTED: a second read sees what committed after the first', async () => {
      await sql`create table isolation_reads (id integer primary key)`.execute(db());
      const count = async () =>
        Number((await sql<{ n: number | string }>`select count(*) as n from isolation_reads`.execute(db())).rows[0]!.n);
      const seen = await mysqlTransaction(connections, async () => {
        const first = await count();

        await sql`insert into isolation_reads (id) values (1)`.execute(other.get<any>());

        return [first, await count()];
      });

      expect(seen).toEqual([0, 1]);
    });

    it('stops starting a setup after three attempts when its insert keeps failing with a duplicate key', async () => {
      await sql`create trigger refuse_setup before insert on ${sql.id(TWO_FACTOR_TABLE)} for each row signal sqlstate '23000' set mysql_errno = 1062, message_text = 'Duplicate entry'`.execute(
        db(),
      );
      const original = connections.transaction.bind(connections) as (...args: unknown[]) => Promise<unknown>;
      let attempts = 0;

      (connections as any).transaction = (...args: unknown[]) => {
        attempts++;

        return original(...args);
      };

      try {
        await expect(new TwoFactorStore(connections, clock).startSetup(1, 'secret')).rejects.toSatisfy(isUniqueViolation);
        expect(attempts).toBe(3);
      } finally {
        delete (connections as any).transaction;
        await sql`drop trigger refuse_setup`.execute(db());
      }
    });
  });
});
