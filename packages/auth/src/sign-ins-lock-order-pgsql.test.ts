import type { Connections } from '@marmeon/database';
import { sql } from '@marmeon/database';
import { TestClock } from '@marmeon/core/testing';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { migratedConnections, PGSQL_URL } from './__fixtures__/databases.ts';
import { DatabaseSignIns, SIGN_INS_TABLE } from './sign-ins.ts';
import { INDEX, queueBehind, SEQ, withoutScans } from './test-helpers/pgsql-lock-queue.ts';

// Runs on Postgres (`pnpm test:pgsql`). A locking statement locks the rows in the order its plan delivers them, and after an update a sequential scan (the pruning's) and an index
// scan (a user's revocation) deliver one account's sign-ins in opposite order: two statements that compiled to different plans deadlock unless both fix the order of the locks.
describe.runIf(PGSQL_URL !== undefined)('the locks on the sign-ins of one account on postgres', () => {
  let connections: Connections;
  let close: () => Promise<void>;
  const clock = new TestClock();
  const db = () => connections.get<any>();
  const WINDOW = { idleSeconds: 3600, maxSeconds: 86_400 };
  const HOUR = 3_600_000;
  // The same case, so that the order of the ids does not depend on the collation.
  const LO = 'b'.repeat(22);
  const HI = 'y'.repeat(22);
  // The sign-in `endAll()` keeps in the cases that name one: not one of the pair, and the lowest id, so that a statement locking in id order meets it first.
  const KEPT = 'a'.repeat(22);

  beforeAll(async () => {
    ({ connections, close } = await migratedConnections('pgsql', undefined, () => clock.now()));
  }, 60_000);
  afterAll(() => close());
  beforeEach(async () => {
    clock.freeze(Date.parse('2026-10-05T10:00:00Z'));
    await db().deleteFrom(SIGN_INS_TABLE).execute();
  });

  const delivered = (off: readonly string[], order = '') =>
    withoutScans(connections, off, async () =>
      (await sql<{ id: string }>`select id from sign_ins where user_id = 1 ${sql.raw(order)}`.execute(db())).rows.map(
        (row) => row.id,
      ),
    );

  /**
   * Two sign-ins of the account, `first` inserted before `second`, and `first` updated without moving its index entry (a HOT update): a sequential scan then delivers `[second, first]`,
   * an index scan `[first, second]`. `tokens` says what stands in the way of a deletion: both tokens that expire, or a token of `second` whose cookie was copied.
   */
  const pair = async (
    store: DatabaseSignIns,
    first: string,
    second: string,
    tokens: 'none' | 'both' | 'second',
    kept: boolean,
  ) => {
    await sql`alter table sign_ins set (autovacuum_enabled = false)`.execute(db());
    const now = new Date(clock.now());

    for (const id of kept ? [first, second, KEPT] : [first, second])
      await db()
        .insertInto(SIGN_INS_TABLE)
        .values({ id, user_id: 1, signed_in_at: now, last_seen_at: now, created_at: now, updated_at: now })
        .execute();
    let copied = '';

    // The tokens come before the update: issuing one moves the row.
    if (tokens === 'both')
      for (const id of [first, second])
        await store.issueToken(1, id, { until: new Date(clock.now() + 60_000), fingerprint: 'fingerprint' });
    if (tokens === 'second') {
      copied = await store.issueToken(1, second, { until: new Date(clock.now() + HOUR), fingerprint: 'fingerprint' });
      expect((await store.consume(copied)).ok).toBe(true); // the rotation: the copy now holds the previous validator
      clock.travel(60);
    }

    await sql`update sign_ins set user_agent = 'moved' where id = ${first}`.execute(db());
    const message =
      "A sequential and an index scan no longer deliver the account's sign-ins in opposite order after the update, so the test lacks the state the deadlock needs and must be rebuilt.";

    const ofPair = async (off: readonly string[], order = '') => (await delivered(off, order)).filter((id) => id !== KEPT);

    expect(await ofPair(SEQ), message).toEqual([second, first]);
    expect(await ofPair(INDEX), message).toEqual([first, second]);
    expect(await ofPair(SEQ, 'order by id'), message).toEqual([LO, HI]);

    return copied;
  };

  const holding = (second: string) => () => sql`select id from sign_ins where id = ${second} for update`.execute(db());

  const cases = [
    {
      name: 'endAll() and the delete of prune()',
      tokens: 'none',
      kept: false,
      holds: 'second',
      deleted: 2,
      travel: WINDOW.maxSeconds + 1,
      first: (store: DatabaseSignIns) => withoutScans(connections, SEQ, () => store.prune(WINDOW, 30)),
      second: (store: DatabaseSignIns) => withoutScans(connections, INDEX, () => store.endAll(1)),
    },
    {
      name: 'endAll() and the clearing of expired tokens by prune()',
      tokens: 'both',
      kept: false,
      holds: 'second',
      deleted: 2,
      travel: 120,
      first: (store: DatabaseSignIns) => withoutScans(connections, SEQ, () => store.prune(WINDOW, 30)),
      second: (store: DatabaseSignIns) => withoutScans(connections, INDEX, () => store.endAll(1)),
    },
    {
      name: 'endAll() and endEveryone()',
      tokens: 'none',
      kept: false,
      holds: 'second',
      deleted: 2,
      travel: 0,
      first: (store: DatabaseSignIns) => withoutScans(connections, SEQ, () => store.endEveryone()),
      second: (store: DatabaseSignIns) => withoutScans(connections, INDEX, () => store.endAll(1)),
    },
    {
      name: 'the revocation after a copied cookie and endEveryone()',
      tokens: 'second',
      kept: false,
      holds: 'second',
      deleted: 2,
      travel: 0,
      first: (store: DatabaseSignIns) => withoutScans(connections, SEQ, () => store.endEveryone()),
      second: (store: DatabaseSignIns, copied: string) => withoutScans(connections, INDEX, () => store.consume(copied)),
    },
    {
      name: 'endAll() but one sign-in and the delete of prune()',
      tokens: 'none',
      kept: true,
      holds: 'second',
      deleted: 3,
      travel: WINDOW.maxSeconds + 1,
      first: (store: DatabaseSignIns) => withoutScans(connections, SEQ, () => store.prune(WINDOW, 30)),
      second: (store: DatabaseSignIns) => withoutScans(connections, INDEX, () => store.endAll(1, KEPT)),
    },
    {
      name: 'endAll() but one sign-in followed by dropToken() of that one, in one transaction, and endEveryone()',
      tokens: 'none',
      kept: true,
      // endEveryone() waits for the kept sign-in, the transaction takes the pair and then asks for the kept one: without a lock on it from the start, each waits for the other.
      holds: 'kept',
      deleted: 3,
      travel: 0,
      first: (store: DatabaseSignIns) => withoutScans(connections, SEQ, () => store.endEveryone()),
      second: (store: DatabaseSignIns) =>
        withoutScans(connections, INDEX, async () => {
          const ended = await store.endAll(1, KEPT);

          await store.dropToken(1, KEPT);

          return ended;
        }),
    },
  ] as const;

  it.each(
    cases.flatMap((one) =>
      [
        ['the higher id is held', LO, HI],
        ['the lower id is held', HI, LO],
      ].map(([arrangement, first, second]) => [one.name, arrangement, one, first!, second!] as const),
    ),
  )(
    'lets %s of one account queue when one scans the table and the other the user_id index after an update moved a row (%s): both done, no deadlock',
    async (_name, _arrangement, one, first, second) => {
      const store = new DatabaseSignIns(connections, clock);
      const copied = await pair(store, first, second, one.tokens, one.kept);

      clock.travel(one.travel);
      const [x, y] = await queueBehind(
        connections,
        holding(one.holds === 'kept' ? KEPT : second),
        () => one.first(store),
        () => one.second(store, copied),
      );

      expect(x!.status, `first: ${String((x as PromiseRejectedResult).reason)}`).toBe('fulfilled');
      expect(y!.status, `second: ${String((y as PromiseRejectedResult).reason)}`).toBe('fulfilled');
      // Whichever side came first, the rows went once: the numbers of the two add up to the rows there were, and a consume() that came second found its row gone.
      const counted = (result: PromiseSettledResult<unknown>) =>
        result.status === 'fulfilled' && typeof result.value === 'number' ? result.value : 0;

      expect(counted(x!) + counted(y!)).toBe(one.deleted);
      if (one.tokens === 'second')
        expect(
          (y as PromiseFulfilledResult<unknown>).value,
          'the endEveryone() came first, so the replay found no row to report',
        ).toMatchObject({
          ok: false,
          error: { kind: 'invalid' },
        });
      const left = await sql<{ n: number | string }>`select count(*) as n from sign_ins where user_id = 1`.execute(db());

      expect(Number(left.rows[0]!.n)).toBe(0);
    },
    60_000,
  );
});
