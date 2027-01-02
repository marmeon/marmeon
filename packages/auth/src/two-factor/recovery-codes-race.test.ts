import { ConsoleLogger, type Logger, SystemClock } from '@marmeon/core';
import { Connections, secret, sql } from '@marmeon/database';
import { setTimeout as pause } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migratedConnections } from '../__fixtures__/databases.ts';
import { RECOVERY_CODES_TABLE, TwoFactorStore, type RecoveryCodeTable } from './store.ts';

// Both variables are named here: that is what selects this file for `pnpm test:pgsql` and `pnpm test:mysql`.
const PGSQL_URL = process.env.MARMEON_TEST_PGSQL_URL;
const MYSQL_URL = process.env.MARMEON_TEST_MYSQL_URL;

const silent: Logger = Object.assign(new ConsoleLogger(), { debug() {}, info() {} });
const DEADLINE = 10_000;

/** `promise`, or an error that says `what` did not happen in time. */
async function within<R>(promise: Promise<R>, what: string): Promise<R> {
  const timer = new AbortController();

  try {
    return await Promise.race([
      promise,
      pause(DEADLINE, undefined, { signal: timer.signal }).then(() => {
        throw new Error(`${what} did not happen within ten seconds.`);
      }),
    ]);
  } finally {
    timer.abort();
  }
}

function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));

  return { open, opened };
}

/** `connections`, except that the first insert of recovery codes runs `before` ahead of its statement and `after` behind it; a rerun passes. */
function holdingFirstInsert(
  connections: Connections,
  hooks: { before?: () => Promise<unknown>; after?: () => Promise<unknown> },
): Connections {
  let inserts = 0;
  const wrap = (target: any): any =>
    new Proxy(target, {
      get(object, key) {
        const value = Reflect.get(object, key);

        if (typeof value !== 'function') return value;
        if (key === 'execute')
          return async (...args: unknown[]) => {
            const first = inserts++ === 0;

            if (first) await hooks.before?.();
            const result = await value.apply(object, args);

            if (first) await hooks.after?.();

            return result;
          };

        return (...args: unknown[]) => {
          const result = value.apply(object, args);

          return typeof result === 'object' && result !== null ? wrap(result) : result;
        };
      },
    });

  return new Proxy(connections, {
    get(object, key) {
      const value = Reflect.get(object, key);

      if (typeof value !== 'function') return value;
      if (key !== 'get') return value.bind(object);

      return (...args: unknown[]) =>
        new Proxy(value.apply(object, args), {
          get(handle, name) {
            const member = Reflect.get(handle, name);

            if (typeof member !== 'function') return member;
            if (name !== 'insertInto') return member.bind(handle);

            return (table: string) => {
              const query = member.call(handle, table);

              return table === RECOVERY_CODES_TABLE ? wrap(query) : query;
            };
          },
        });
    },
  });
}

/** `connections`, except that its transactions run `hold` between their work and their commit. */
function holdingBeforeCommit(connections: Connections, hold: () => Promise<unknown>): Connections {
  return new Proxy(connections, {
    get(object, key) {
      const value = Reflect.get(object, key);

      if (typeof value !== 'function') return value;
      if (key !== 'transaction') return value.bind(object);

      return (work: (trx: unknown) => unknown, options?: object) =>
        object.transaction(async (trx) => {
          const result = await work(trx);

          await hold();

          return result;
        }, options);
    },
  });
}

for (const [driver, url] of [
  ['pgsql', PGSQL_URL],
  ['mysql', MYSQL_URL],
] as const) {
  describe.runIf(url !== undefined)(`TwoFactorStore on ${driver}, two calls that replace recovery codes at once`, () => {
    let connections: Connections;
    let other: Connections;
    let close: () => Promise<void>;
    let store: TwoFactorStore;
    const clock = new SystemClock();
    // Each case has accounts of its own: InnoDB locks the gap at a deleted, not yet purged entry when the same account and hash are inserted again.
    // The old codes sort last and the first call's codes first: a locking read that waits at an old code has passed them.
    const codes = (prefix: string) => Array.from({ length: 3 }, (_, i) => `${prefix.repeat(63)}${i}`);
    const OLD = codes('f');
    const FIRST = codes('1');
    const SECOND = codes('a');

    beforeAll(async () => {
      ({ connections, close } = await migratedConnections(driver));
      const { url: database } = connections.options() as { url: string };

      // A second pool on the same database: what it does is never part of a transaction of `connections`.
      other = new Connections({
        connections: { default: { driver, url: database, poolMax: 3 } },
        root: '/',
        logger: silent,
      });
      store = new TwoFactorStore(connections, clock);
    }, 120_000);
    afterAll(async () => {
      await other?.destroy();
      await close?.();
    }, 60_000);
    const stored = async (userId: number) =>
      (
        await connections
          .get<{ [RECOVERY_CODES_TABLE]: RecoveryCodeTable }>()
          .selectFrom(RECOVERY_CODES_TABLE)
          .select((eb) => [secret(eb, 'code_hash')])
          .where('user_id', '=', userId)
          .execute()
      )
        .map((row) => row.code_hash)
        .sort();

    const lockWaits = async () => {
      const query =
        driver === 'pgsql'
          ? sql<{ n: number | string }>`select count(*) as n from pg_stat_activity
              where datname = current_database() and wait_event_type = 'Lock'`
          : sql<{ n: number | string }>`select count(*) as n from performance_schema.data_lock_waits w
              join performance_schema.data_locks l on l.engine_lock_id = w.requesting_engine_lock_id where l.object_schema = database()`;

      return Number((await query.execute(other.get<any>())).rows[0]!.n);
    };

    /** Waits until a transaction of this database waits for a lock, or until `ended` says the call under watch is over. */
    const untilLockWaitOr = async (ended: () => boolean) => {
      const deadline = Date.now() + DEADLINE;

      while (!ended() && (await lockWaits()) === 0) {
        if (Date.now() > deadline) throw new Error('The second call neither came into a lock wait nor ended within ten seconds.');
        await pause(20); // the poll waits for work to happen; it does not measure it
      }
    };

    /** Holds the first call at `at` of its insert while the second runs up to its lock wait (or to its end), then lets both finish. */
    const overlapping = async (userId: number, at: 'before' | 'after') => {
      const held = gate();
      const release = gate();
      const running: Promise<unknown>[] = [];
      const hold = async () => {
        held.open();
        await within(release.opened, 'The release of the first call');
      };

      try {
        const first = new TwoFactorStore(holdingFirstInsert(connections, { [at]: hold }), clock).replaceRecoveryCodes(
          userId,
          FIRST,
        );

        running.push(first);
        await within(Promise.race([held.opened, first]), 'The first call reaching its insert');
        let ended = false;
        const second = new TwoFactorStore(other, clock).replaceRecoveryCodes(userId, SECOND);

        running.push(second);
        void second.then(
          () => (ended = true),
          () => (ended = true),
        );
        await untilLockWaitOr(() => ended);
        release.open();
        await within(Promise.all([first, second]), 'The end of both calls');
      } finally {
        release.open();
        await Promise.allSettled(running);
      }
    };

    it('leaves only the codes of one call when two replace the codes of an account without an authenticator at once', async () => {
      await store.replaceRecoveryCodes(1, OLD);

      await overlapping(1, 'before');

      expect([FIRST, SECOND]).toContainEqual(await stored(1));
    }, 30_000);

    it('leaves only the codes of one call when two store codes for an account that has none at once', async () => {
      if (driver === 'pgsql') {
        await overlapping(2, 'after');
      } else {
        // Both calls have deleted (nothing) before either inserts, and both have inserted before either reads on.
        const meeting = (step: string) => {
          const both = gate();
          let arrived = 0;

          return async () => {
            if (++arrived === 2) both.open();
            await within(both.opened, `The ${step} of the other call`);
          };
        };
        const hooks = { before: meeting('delete'), after: meeting('insert') };
        const calls = [
          [connections, FIRST],
          [other, SECOND],
        ] as const;
        const results = await within(
          Promise.allSettled(
            calls.map(([on, hashes]) => new TwoFactorStore(holdingFirstInsert(on, hooks), clock).replaceRecoveryCodes(2, hashes)),
          ),
          'The end of both calls',
        );

        expect(results.map((result) => (result.status === 'fulfilled' ? 'fulfilled' : String(result.reason)))).toEqual([
          'fulfilled',
          'fulfilled',
        ]);
      }

      expect([FIRST, SECOND]).toContainEqual(await stored(2));
    }, 30_000);

    it('counts a code that another call spends at once', async () => {
      await store.replaceRecoveryCodes(6, OLD);
      const held = gate();
      const release = gate();
      const running: Promise<number | undefined>[] = [];
      let holding = false;
      const hold = async () => {
        holding = true;
        held.open();
        await within(release.opened, 'The release of the first call');
      };

      try {
        const first = new TwoFactorStore(holdingBeforeCommit(connections, hold), clock).consumeRecoveryCode(6, OLD[0]!);

        running.push(first);
        await within(Promise.race([held.opened, first]), 'The first call counting its codes');
        expect(holding, 'the first call is held between its count and the commit of a transaction of the store').toBe(true);
        let ended = false;
        const second = new TwoFactorStore(other, clock).consumeRecoveryCode(6, OLD[1]!);

        running.push(second);
        void second.then(
          () => (ended = true),
          () => (ended = true),
        );
        await untilLockWaitOr(() => ended);
        // The second call waits before it spends: its code's row is still free. The statement commits by itself, so the row is released at once.
        if (driver === 'pgsql')
          await sql`select id from two_factor_recovery_codes where user_id = 6 and code_hash = ${OLD[1]!} for update nowait`.execute(
            other.get<any>(),
          );
        release.open();

        expect((await within(Promise.all([first, second]), 'The end of both calls')).sort()).toEqual([1, 2]);
      } finally {
        release.open();
        await Promise.allSettled(running);
      }
    }, 30_000);

    it('refuses an old code that is spent while new codes are being stored, and leaves all the new ones unspent', async () => {
      await store.replaceRecoveryCodes(9, OLD);
      const held = gate();
      const release = gate();
      const running: Promise<unknown>[] = [];
      let holding = false;
      const hold = async () => {
        holding = true;
        held.open();
        await within(release.opened, 'The release of the replacement');
      };

      try {
        const replacement = new TwoFactorStore(holdingBeforeCommit(connections, hold), clock).replaceRecoveryCodes(9, SECOND);

        running.push(replacement);
        await within(Promise.race([held.opened, replacement]), 'The replacement storing its codes');
        expect(holding, 'the replacement is held before its commit').toBe(true);
        let ended = false;
        const spend = new TwoFactorStore(other, clock).consumeRecoveryCode(9, OLD[0]!);

        running.push(spend);
        void spend.then(
          () => (ended = true),
          () => (ended = true),
        );
        await untilLockWaitOr(() => ended);
        expect(ended, 'the spend waits for the replacement').toBe(false);
        release.open();
        await within(replacement, 'The end of the replacement');

        expect(await within(spend, 'The end of the spend')).toBeUndefined();
        expect(await stored(9)).toEqual(SECOND);
        expect(await store.remainingRecoveryCodes(9)).toBe(3);
      } finally {
        release.open();
        await Promise.allSettled(running);
      }
    }, 30_000);

    it.runIf(driver === 'pgsql')(
      'refuses a code that another transaction spent meanwhile, also when the database defaults to repeatable read',
      async () => {
        await store.replaceRecoveryCodes(7, OLD);
        // The level is a setting of this pool's sessions only.
        const strictUrl = new URL((connections.options() as { url: string }).url);

        strictUrl.searchParams.set('options', '-c default_transaction_isolation=repeatable\\ read');
        const strict = new Connections({
          connections: { default: { driver: 'pgsql', url: strictUrl.href, poolMax: 2 } },
          root: '/',
          logger: silent,
        });
        const spent = gate();
        const release = gate();
        const running: Promise<unknown>[] = [];

        try {
          const { rows } = await sql<{ transaction_isolation: string }>`show transaction_isolation`.execute(strict.get<any>());

          expect(rows[0]?.transaction_isolation).toBe('repeatable read');
          const holding = connections.transaction(async () => {
            expect(await store.consumeRecoveryCode(7, OLD[0]!)).toBe(2);
            spent.open();
            await within(release.opened, 'The release of the transaction');
          });

          running.push(holding);
          await within(Promise.race([spent.opened, holding]), 'The transaction spending the code');
          let ended = false;
          const second = new TwoFactorStore(strict, clock).consumeRecoveryCode(7, OLD[0]!);

          running.push(second);
          void second.then(
            () => (ended = true),
            () => (ended = true),
          );
          await untilLockWaitOr(() => ended);
          expect(ended, 'the second call waits for the transaction').toBe(false);
          release.open();
          await within(holding, 'The commit of the transaction');
          expect(await within(second, 'The end of the second call')).toBeUndefined();
        } finally {
          release.open();
          await Promise.allSettled(running);
          await strict.destroy();
        }
      },
      30_000,
    );

    // A call of the store's own holds the account's lock while it waits for the row: taking that lock here too would deadlock.
    it.runIf(driver === 'pgsql')(
      "takes no lock on the account's codes in a transaction of the app, which may hold a code's row already",
      async () => {
        await store.replaceRecoveryCodes(8, OLD);
        let second: Promise<number | undefined> | undefined;
        let ended = false;

        try {
          await connections.transaction(async () => {
            await sql`select id from two_factor_recovery_codes where user_id = 8 and code_hash = ${OLD[0]!} for update`.execute(
              connections.get<any>(),
            );
            second = new TwoFactorStore(other, clock).consumeRecoveryCode(8, OLD[0]!);
            void second.then(
              () => (ended = true),
              () => (ended = true),
            );
            await untilLockWaitOr(() => ended);
            expect(ended, 'the other call waits for the row').toBe(false);
            expect(await within(store.consumeRecoveryCode(8, OLD[1]!), 'The spend in the transaction of the app')).toBe(2);
          });

          expect(await within(second!, 'The end of the other call')).toBe(1);
        } finally {
          await Promise.allSettled([second]);
        }
      },
      30_000,
    );

    // Advisory lock first and the row second would deadlock with `confirm()`, which updates the row and then replaces the codes.
    it.runIf(driver === 'pgsql')(
      "waits for the authenticator's row before it takes the lock on the codes, so that a confirmation under way finishes first",
      async () => {
        await store.startSetup(5, 'secret');
        let second: Promise<void> | undefined;
        let ended = false;

        try {
          await connections.transaction(async () => {
            await sql`select id from two_factor_authentications where user_id = 5 for update`.execute(connections.get<any>());
            second = new TwoFactorStore(other, clock).replaceRecoveryCodes(5, SECOND);
            void second.then(
              () => (ended = true),
              () => (ended = true),
            );
            await untilLockWaitOr(() => ended);
            expect(ended, 'the replacement waits for the row').toBe(false);
            expect(await within(store.confirm(5, 1, 'secret', FIRST), 'The confirmation')).toBe(true);
            expect(ended, 'the replacement still waits').toBe(false);
          });
          await within(second!, 'The end of the replacement');
        } finally {
          await Promise.allSettled([second]);
        }

        expect(await stored(5)).toEqual(SECOND);
      },
      30_000,
    );

    it.runIf(driver === 'pgsql')(
      'replaces the codes of an account while a transaction that replaced those of another is open',
      async () => {
        const replaced = gate();
        const release = gate();
        const holding = connections.transaction(async () => {
          await store.replaceRecoveryCodes(3, FIRST);
          replaced.open();
          await release.opened;
        });
        let second: Promise<void> | undefined;

        try {
          await within(Promise.race([replaced.opened, holding]), 'The replacement of the codes of account 3');
          second = new TwoFactorStore(other, clock).replaceRecoveryCodes(4, SECOND);
          await within(second, 'The replacement of the codes of account 4');
          expect(await stored(4)).toEqual(SECOND);
        } finally {
          release.open();
          await Promise.allSettled([holding, second]);
        }

        await holding;
      },
      30_000,
    );
  });
}

describe.runIf(MYSQL_URL !== undefined)('TwoFactorStore on mysql, a code_hash column that is not text', () => {
  const hashes = (prefix: string) => Array.from({ length: 3 }, (_, i) => `${prefix.repeat(63)}${i}`);

  /** A store on a database of its own whose `code_hash` has `type`, with the codes of `old` stored before the change. */
  async function altered(type: 'varbinary(64)' | 'binary(80)', old: readonly string[]) {
    const { connections, close } = await migratedConnections('mysql');
    const store = new TwoFactorStore(connections, new SystemClock());

    await store.replaceRecoveryCodes(1, old);
    await sql`alter table two_factor_recovery_codes modify code_hash ${sql.raw(type)} not null`.execute(connections.get<any>());

    // A new store, as an app that starts on the changed table: the store's table check accepts any column type.
    return { connections, close, store: new TwoFactorStore(connections, new SystemClock()) };
  }

  it('keeps the new codes of a varbinary column, which the driver returns as bytes', async () => {
    const { close, store } = await altered('varbinary(64)', hashes('f'));

    try {
      await store.replaceRecoveryCodes(1, hashes('a'));

      expect(await store.remainingRecoveryCodes(1)).toBe(3);
      expect(await store.consumeRecoveryCode(1, hashes('a')[0]!)).toBe(2);
    } finally {
      await close();
    }
  }, 60_000);

  it('rejects and keeps the codes stored before when the column does not give back what was written', async () => {
    const { connections, close, store } = await altered('binary(80)', hashes('f'));
    const rows = async () =>
      (
        await sql<{ hash: string }>`select hex(code_hash) as hash from two_factor_recovery_codes order by code_hash`.execute(
          connections.get<any>(),
        )
      ).rows;

    try {
      const before = await rows();
      const error = await store.replaceRecoveryCodes(1, hashes('a')).then(
        () => undefined,
        (thrown: unknown) => thrown as Error,
      );

      expect(error?.message).toMatch(/do not read back as they were written/);
      expect(error?.message).not.toContain('a'.repeat(63));
      expect(before).toHaveLength(3);
      expect(await rows()).toEqual(before);
    } finally {
      await close();
    }
  }, 60_000);
});
