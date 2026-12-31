import { ConsoleLogger, type Logger } from '@marmeon/core';
import { TestClock } from '@marmeon/core/testing';
import { Connections, sql, type QueryEvent } from '@marmeon/database';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { migratedConnections, MYSQL_URL } from './__fixtures__/databases.ts';
import { DatabaseSignIns, SIGN_INS_TABLE } from './sign-ins.ts';
import { ACCESS_TOKEN_TABLE, DatabaseAccessTokens } from './tokens.ts';

const silent: Logger = Object.assign(new ConsoleLogger(), { debug() {}, info() {} });

// These cases need a MySQL server: they run when MARMEON_TEST_MYSQL_URL is set (`pnpm test:mysql`).
describe.runIf(MYSQL_URL !== undefined)('a single removal that InnoDB picks as the deadlock victim', () => {
  // connections: the removal of every row of the account; single: the statement under test; holder: the third transaction; watch: the lock waits.
  let connections: Connections;
  let single: Connections;
  let holder: Connections;
  let watch: Connections;
  let close: () => Promise<void>;
  const clock = new TestClock();

  beforeAll(async () => {
    ({ connections, close } = await migratedConnections('mysql', undefined, () => clock.now()));
    const { url } = connections.options() as { url: string };
    const pool = () =>
      new Connections({
        connections: { default: { driver: 'mysql', url, poolMax: 2 } },
        root: '/',
        logger: silent,
        now: () => clock.now(),
      });

    single = pool();
    holder = pool();
    watch = pool();
    // The kit's foreign key makes this index; the fixture has none.
    await sql`create index personal_access_tokens_user_id_index on personal_access_tokens (user_id)`.execute(
      connections.get<any>(),
    );
  }, 60_000);

  beforeEach(async () => {
    clock.freeze(Date.parse('2026-10-05T10:00:00Z'));
    await connections.get<any>().deleteFrom(SIGN_INS_TABLE).execute();
    await connections.get<any>().deleteFrom(ACCESS_TOKEN_TABLE).execute();
  });

  afterAll(async () => {
    await single?.destroy();
    await holder?.destroy();
    await watch?.destroy();
    await close?.();
  }, 60_000);

  const stores = (on: Connections) => ({
    signIns: new DatabaseSignIns(on, clock),
    tokens: new DatabaseAccessTokens(on, { tokenPrefix: 'marmeon_' } as never, clock),
  });

  interface Removal {
    name: string;
    table: typeof SIGN_INS_TABLE | typeof ACCESS_TOKEN_TABLE;
    call: (on: ReturnType<typeof stores>, row: { id: any; cookie: string }) => Promise<unknown>;
    /** The answer when the rows are still there, and when the other side deleted them. */
    removed: unknown;
    nothing: unknown;
    /** The account's rows after a rerun that found them. */
    left: number;
    /** For a call of two statements whose second is the victim: how often each runs. */
    statements?: { update: number; delete: number };
  }

  const REMOVALS: Removal[] = [
    {
      name: 'end()',
      table: SIGN_INS_TABLE,
      call: (on, row) => on.signIns.end(1, row.id),
      removed: true,
      nothing: false,
      left: 4,
    },
    {
      name: 'forgetToken()',
      table: SIGN_INS_TABLE,
      call: (on, row) => on.signIns.forgetToken(row.cookie),
      removed: undefined,
      nothing: undefined,
      left: 4,
    },
    {
      name: 'prune() of the sign-ins',
      table: SIGN_INS_TABLE,
      call: (on) => on.signIns.prune({ idleSeconds: 60, maxSeconds: 3600 }, 30),
      removed: 5,
      nothing: 0,
      left: 0,
      statements: { update: 1, delete: 2 },
    },
    {
      name: 'endEveryone()',
      table: SIGN_INS_TABLE,
      call: (on) => on.signIns.endEveryone(),
      removed: 5,
      nothing: 0,
      left: 0,
    },
    {
      name: 'revoke()',
      table: ACCESS_TOKEN_TABLE,
      call: (on, row) => on.tokens.revoke(1, row.id),
      removed: true,
      nothing: false,
      left: 4,
    },
    {
      name: 'prune() of the tokens',
      table: ACCESS_TOKEN_TABLE,
      call: (on) => on.tokens.prune(),
      removed: 5,
      nothing: 0,
      left: 0,
    },
    {
      name: 'revokeEveryone()',
      table: ACCESS_TOKEN_TABLE,
      call: (on) => on.tokens.revokeEveryone(),
      removed: 5,
      nothing: 0,
      left: 0,
    },
  ];

  /** Living sign-ins without a token, in one insert. */
  const insertSignIns = async (userId: number, ids: readonly string[]) => {
    const now = new Date(clock.now());

    await connections
      .get<any>()
      .insertInto(SIGN_INS_TABLE)
      .values(
        ids.map((id) => ({
          id,
          user_id: userId,
          user_agent: null,
          signed_in_at: now,
          last_seen_at: now,
          created_at: now,
          updated_at: now,
        })),
      )
      .execute();
  };

  /** The state in which the update of `prune()` takes no row lock through the primary key: it goes through the selector index. */
  const analyzeAndExpectSelectorPlan = async () => {
    await sql`analyze table sign_ins`.execute(connections.get<any>());
    const now = new Date(clock.now());
    const plan = await sql<{
      key: string | null;
    }>`explain format=traditional update sign_ins set remember_selector = null, updated_at = ${now}
      where remember_selector is not null and (remember_until <= ${now} or remember_created_at <= ${new Date(clock.now() - 30 * 86_400_000)})`.execute(
      connections.get<any>(),
    );

    expect(plan.rows[0]?.key, 'the state is missing: the update of prune() does not go through the selector index').toContain(
      'remember_selector',
    );
  };

  /** Five rows of account 1; `row` is the first by id. A remember-me token only for `forgetToken()`: with one, the update of `prune()` would wait for the row too. */
  const seed = async (removal: Removal) => {
    const { signIns, tokens } = stores(connections);
    const ids: any[] = [];
    let cookie = '';

    for (let i = 0; i < 5; i++)
      ids.push(
        removal.table === SIGN_INS_TABLE
          ? await signIns.create({ userId: 1, userAgent: undefined })
          : (await tokens.create(1, 'CI', { abilities: ['*'], expiresIn: { hours: 1 } })).token.id,
      );

    if (removal.table === SIGN_INS_TABLE) ids.sort();
    if (removal.name === 'forgetToken()')
      cookie = await signIns.issueToken(1, ids[0], { until: new Date(clock.now() + 3_600_000), fingerprint: 'f' });
    clock.travel(51 * 86_400);

    // The update of `prune()` must not scan the primary key, or it queues for the held row before the delete does and nothing deadlocks. These rows live and sort last.
    if (removal.name === 'prune() of the sign-ins') {
      await insertSignIns(
        9,
        Array.from({ length: 300 }, (_, i) => `~${String(i).padStart(21, '0')}`),
      );
      await analyzeAndExpectSelectorPlan();
    }

    return { id: ids[0], cookie };
  };

  /** Waits until `count` transactions of this database wait for a lock; `data_lock_waits` is live and server-wide, so it is joined to the locks of this database. Counts the work, caps at ten seconds. */
  const untilWaiting = async (count: number) => {
    const deadline = Date.now() + 10_000;

    while (Date.now() < deadline) {
      const waits = await sql<{
        n: number | string;
      }>`select count(distinct w.requesting_engine_transaction_id) as n from performance_schema.data_lock_waits w
        join performance_schema.data_locks l on l.engine_lock_id = w.requesting_engine_lock_id where l.object_schema = database()`.execute(
        watch.get<any>(),
      );

      if (Number(waits.rows[0]?.n) >= count) return;
      await new Promise((resolve) => setTimeout(resolve, 20)); // the poll waits for work to happen; it does not measure it
    }

    throw new Error(`${count} transactions of this database did not come into lock wait within ten seconds.`);
  };

  const rolledBack = new Error('the removal of the account rolls back');

  // InnoDB rolls back the transaction that changed less: twenty rows written first make the single statement the victim.
  const removeAll = (table: Removal['table'], ending: 'commits' | 'rolls back') =>
    connections.transaction(async () => {
      const { signIns, tokens } = stores(connections);

      for (let i = 0; i < 20; i++) {
        if (table === SIGN_INS_TABLE) await tokens.create(9, 'x', { abilities: [], expiresIn: null });
        else await signIns.create({ userId: 9, userAgent: undefined });
      }

      const count = table === SIGN_INS_TABLE ? await signIns.endAll(1) : await tokens.revokeAll(1);

      if (ending === 'rolls back') throw rolledBack;

      return count;
    });

  /** Only builds the promises of a transaction that holds a lock until `release()`; `start` keeps every call, so that the end of the test waits for all of them. */
  const gate = () => {
    const calls: Promise<unknown>[] = [];
    let held!: () => void;
    let release!: () => void;
    const holding = new Promise<void>((resolve) => (held = resolve));
    const released = new Promise<void>((resolve) => (release = resolve));
    const start = <T>(call: Promise<T>) => {
      call.catch(() => undefined); // read below, by allSettled
      calls.push(call);

      return call;
    };

    return { calls, start, holding, released, held: () => held(), release: () => release() };
  };

  const deadlocksOf = (queries: readonly QueryEvent[]) =>
    queries.filter((query) => (query.error as { errno?: unknown } | undefined)?.errno === 1213).length;

  const statementsOf = (queries: readonly QueryEvent[], verb: 'update' | 'delete') =>
    queries.filter((query) => query.sql.startsWith(`${verb} `)).length;

  const collide = async (removal: Removal, ending: 'commits' | 'rolls back', inside = false) => {
    const row = await seed(removal);
    const queries: QueryEvent[] = [];
    const stop = single.onQuery((query) => void queries.push(query));
    const { calls, start, holding, released, held, release } = gate();

    start(
      holder.transaction(async () => {
        await holder.get<any>().selectFrom(removal.table).select('id').where('id', '=', row.id).forUpdate().execute();
        held();
        await released;
      }),
    );

    try {
      await Promise.race([holding, calls[0]]);
      const call = () => removal.call(stores(single), row);

      start(inside ? single.transaction(call) : call()); // first in the queue for the row
      await untilWaiting(1);
      start(removeAll(removal.table, ending)); // holds the index entry, second in the queue
      await untilWaiting(2);
    } finally {
      release();
      await Promise.allSettled(calls);
      stop();
    }

    const [, one, all] = await Promise.allSettled(calls);
    const mine = await connections.get<any>().selectFrom(removal.table).select('id').where('user_id', '=', 1).execute();

    const statements = { update: statementsOf(queries, 'update'), delete: statementsOf(queries, 'delete') };

    return { one: one!, all: all!, deadlocks: deadlocksOf(queries), left: mine.length, statements };
  };

  it.each(REMOVALS)(
    'runs $name again when the other removal rolls back, and removes what is there',
    async (removal) => {
      const { one, all, deadlocks, left, statements } = await collide(removal, 'rolls back');

      expect(one).toEqual({ status: 'fulfilled', value: removal.removed });
      expect(all).toEqual({ status: 'rejected', reason: rolledBack });
      expect(deadlocks).toBe(1);
      expect(left).toBe(removal.left);
      if (removal.statements) expect(statements).toEqual(removal.statements);
    },
    30_000,
  );

  it.each(REMOVALS)(
    'runs $name again when the other removal commits, and answers for its own rows only',
    async (removal) => {
      const { one, all, deadlocks, left, statements } = await collide(removal, 'commits');

      expect(one).toEqual({ status: 'fulfilled', value: removal.nothing });
      expect(all).toEqual({ status: 'fulfilled', value: 5 });
      expect(deadlocks).toBe(1);
      expect(left).toBe(0);
      if (removal.statements) expect(statements).toEqual(removal.statements);
    },
    30_000,
  );

  it.each(REMOVALS)(
    'lets the deadlock error of $name reach a transaction of the app, and runs nothing again',
    async (removal) => {
      const { one, all, deadlocks } = await collide(removal, 'commits', true);

      expect(one).toMatchObject({ status: 'rejected', reason: { errno: 1213 } });
      expect(all).toEqual({ status: 'fulfilled', value: 5 });
      expect(deadlocks).toBe(1);
    },
    30_000,
  );

  it('runs the first statement of prune() again on its own when it is the victim, and keeps a sign-in whose session lives', async () => {
    const { signIns } = stores(connections);
    const ids = [
      await signIns.create({ userId: 1, userAgent: undefined }),
      await signIns.create({ userId: 1, userAgent: undefined }),
    ].sort();
    const [a, b] = ids as [string, string];

    for (const id of ids) await signIns.issueToken(1, id, { until: new Date(clock.now() + 3_600_000), fingerprint: 'f' });
    // Selectors in the order of the ids, so that the primary key and the selector index give the same order.
    await sql`update sign_ins set remember_selector = ${'a'.repeat(32)} where id = ${a}`.execute(connections.get<any>());
    await sql`update sign_ins set remember_selector = ${'b'.repeat(32)} where id = ${b}`.execute(connections.get<any>());
    clock.travel(2 * 3600);

    const queries: QueryEvent[] = [];
    const stop = single.onQuery((query) => void queries.push(query));
    const { calls, start, holding, released, held, release } = gate();
    const lock = (id: string) =>
      holder.get<any>().selectFrom(SIGN_INS_TABLE).select('id').where('id', '=', id).forUpdate().execute();

    start(
      holder.transaction(async () => {
        const { tokens } = stores(holder);

        for (let i = 0; i < 20; i++) await tokens.create(9, 'x', { abilities: [], expiresIn: null });
        await lock(b);
        held();
        await released;
        await lock(a); // closes the cycle: prune() holds `a` and waits for `b`
      }),
    );

    try {
      await Promise.race([holding, calls[0]]);
      start(stores(single).signIns.prune({ idleSeconds: 86_400, maxSeconds: 30 * 86_400 }, 30));
      await untilWaiting(1);
    } finally {
      release();
      await Promise.allSettled(calls);
      stop();
    }

    const [third, pruned] = await Promise.allSettled(calls);
    const rows = await sql<{ id: string; remember_selector: string | null }>`
      select id, remember_selector from sign_ins order by id`.execute(connections.get<any>());

    expect(pruned).toEqual({ status: 'fulfilled', value: 0 });
    expect(third).toMatchObject({ status: 'fulfilled' });
    expect(deadlocksOf(queries)).toBe(1);
    expect(statementsOf(queries, 'update')).toBe(2);
    expect(statementsOf(queries, 'delete')).toBe(1);
    expect(rows.rows.map((row) => [row.id, row.remember_selector])).toEqual([
      [a, null],
      [b, null],
    ]);
  }, 30_000);

  interface TokenWrite {
    name: 'dropToken()' | 'issueToken()' | 'consume() of an expired token';
    call: (signIns: DatabaseSignIns, row: { id: string; cookie: string }) => Promise<unknown>;
  }

  const TOKEN_WRITES: TokenWrite[] = [
    { name: 'dropToken()', call: (signIns, row) => signIns.dropToken(1, row.id) },
    {
      name: 'issueToken()',
      call: (signIns, row) => signIns.issueToken(1, row.id, { until: new Date(clock.now() + 3_600_000), fingerprint: 'f' }),
    },
    { name: 'consume() of an expired token', call: (signIns, row) => signIns.consume(row.cookie) },
  ];

  const window = { idleSeconds: 86_400, maxSeconds: 30 * 86_400 };

  /**
   * 300 living sign-ins, ten of them with an expired token: so few that the update of `prune()` goes through the selector index. `row` has the last selector, so that
   * `prune()` has changed the nine others when it reaches it and is the heavier transaction.
   */
  const seedTokens = async () => {
    const { signIns } = stores(connections);
    const ids = Array.from({ length: 300 }, (_, i) => String(i).padStart(22, '0'));

    await insertSignIns(1, ids);
    let cookie = '';

    for (let i = 0; i < 10; i++) {
      const issued = await signIns.issueToken(1, ids[i]!, { until: new Date(clock.now() + 3_600_000), fingerprint: 'f' });
      const selector = (i === 9 ? 'z' : String(i)).repeat(22);

      await sql`update sign_ins set remember_selector = ${selector} where id = ${ids[i]}`.execute(connections.get<any>());
      cookie = `${selector}.${issued.split('.')[1]}`;
    }

    clock.travel(2 * 3600);
    await analyzeAndExpectSelectorPlan();

    return { id: ids[9]!, cookie };
  };

  /** The write queues for the row first, then `prune()` takes the selector's index entry and queues behind it. */
  const collideWithPrune = async (write: TokenWrite, inside: boolean) => {
    const row = await seedTokens();
    const queries: QueryEvent[] = [];
    const stop = single.onQuery((query) => void queries.push(query));
    const first = gate();
    const second = gate();
    const hold = ({ start, released, held }: ReturnType<typeof gate>) =>
      start(
        holder.transaction(async () => {
          await holder.get<any>().selectFrom(SIGN_INS_TABLE).select('id').where('id', '=', row.id).forUpdate().execute();
          held();
          await released;
        }),
      );
    let one!: Promise<unknown>;
    let pruned!: Promise<unknown>;

    try {
      await Promise.race([first.holding, hold(first)]);
      const call = () => write.call(stores(single).signIns, row);

      one = first.start(inside ? single.transaction(call) : call());
      await untilWaiting(1);

      // Outside a transaction `consume()` releases the row with its locking read: a second holder keeps its update waiting.
      if (write.name === 'consume() of an expired token' && !inside) {
        const again = hold(second);

        await untilWaiting(2);
        first.release();
        await Promise.race([second.holding, again]);
        await untilWaiting(1);
      }

      pruned = first.start(stores(connections).signIns.prune(window, 30));
      await untilWaiting(2);
    } finally {
      first.release();
      second.release();
      await Promise.allSettled([...first.calls, ...second.calls]);
      stop();
    }

    const [written, prune] = await Promise.allSettled([one, pruned]);
    const stored = await sql<{ remember_selector: string | null }>`
      select remember_selector from sign_ins where id = ${row.id}`.execute(connections.get<any>());

    return {
      id: row.id,
      written,
      prune,
      deadlocks: deadlocksOf(queries),
      updates: statementsOf(queries, 'update'),
      selector: stored.rows[0]!.remember_selector,
    };
  };

  it.each(TOKEN_WRITES)(
    'runs the update of $name again when prune() makes it the victim',
    async (write) => {
      const { id, written, prune, deadlocks, updates, selector } = await collideWithPrune(write, false);

      expect(prune).toEqual({ status: 'fulfilled', value: 0 });
      expect(deadlocks).toBe(1);

      if (write.name === 'issueToken()') {
        // The cookie handed out is the one the row holds.
        expect(written).toEqual({ status: 'fulfilled', value: expect.stringMatching(new RegExp(`^${selector}\\.`)) });
        const { value: cookie } = written as PromiseFulfilledResult<string>;

        expect(await stores(connections).signIns.consume(cookie)).toMatchObject({ ok: true, value: { signIn: id } });
      } else {
        expect(written).toMatchObject(
          write.name === 'dropToken()'
            ? { status: 'fulfilled', value: undefined }
            : { status: 'fulfilled', value: { ok: false, error: { kind: 'invalid' } } },
        );
        expect(selector).toBeNull();
      }

      expect(updates).toBe(2);
    },
    30_000,
  );

  it.each(TOKEN_WRITES)(
    'lets the deadlock error of $name against prune() reach a transaction of the app, and runs nothing again',
    async (write) => {
      const { written, prune, deadlocks, updates } = await collideWithPrune(write, true);

      expect(written).toMatchObject({ status: 'rejected', reason: { errno: 1213 } });
      expect(prune).toEqual({ status: 'fulfilled', value: 0 });
      expect(deadlocks).toBe(1);
      expect(updates).toBe(1);
    },
    30_000,
  );
});
