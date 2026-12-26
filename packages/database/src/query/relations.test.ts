import { isDeepStrictEqual } from 'node:util';
import { sql as kyselySql, type Kysely } from 'kysely';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { drivers, freshConnections, unfresh } from '../__fixtures__/databases.ts';
import type { Connections, QueryEvent } from '../connections.ts';
import { kin, type KinTables, SECRET } from './__fixtures__/kin.ts';
import { and, coalesce, exists, not, or, readsOn, selecting, sql } from './builder.ts';
import { decoding } from './decode.ts';
import { DIALECTS } from './dialects.ts';
import { all, countOf, has, many, one, related } from './relations.ts';
import { render } from './render.ts';

// The cases on Postgres and MySQL run in `pnpm test:pgsql` and `pnpm test:mysql`, which set MARMEON_TEST_PGSQL_URL and
// MARMEON_TEST_MYSQL_URL.

const NOT_SENT = 'The query was not sent.';
const NEVER = `a relation, as related(), many() and one() give it, never holds a secret, nor rows that a secret chose or sorted. reveal() and equalsHash() are refused there too: read the column with a query of its own. ${NOT_SENT}`;

describe.each(drivers)('relations, on %s', (driver) => {
  let connections: Connections;
  let close: () => Promise<void>;
  let log: QueryEvent[];
  let stop: () => void;
  let theirs: Kysely<any>;
  const db = readsOn<KinTables>(() => connections.get());
  /** What a caller without types can write. */
  const untyped = db as any;
  const groups = () => db.from({ g: 'kin_groups' }).orderBy(({ g }) => g.id);
  const groups2 = () => db.from({ x: 'kin_groups' });
  const users = () => db.from({ u: 'twin_users' }).orderBy(({ u }) => u.id);
  const notes = () => db.from({ n: 'kin_notes' }).orderBy(({ n }) => n.id);

  beforeAll(async () => {
    ({ connections, close } = await kin(driver, 'relations'));
    theirs = connections.get<any>();
  });
  afterAll(() => close());
  beforeEach(() => {
    stop?.();
    log = [];
    stop = connections.onQuery((event) => void log.push(event));
  });

  /** Refused, and nothing was sent. */
  async function refuses(query: { rows(): Promise<unknown> }, message: string | RegExp): Promise<void> {
    log.length = 0;
    await expect(query.rows()).rejects.toThrow(message);
    expect(log).toEqual([]);
  }

  describe('what it loads', () => {
    it('gives a list, one row, none, and rows through a pivot, as with() does', async () => {
      const rows = await groups()
        .select(({ g }) => ({
          ...all(g),
          lead: related(g, 'lead', (lead) => lead.select((u) => ({ name: u.name, active: u.active, price: u.price }))),
          notes: related(g, 'notes', (list) => list.orderBy((n) => n.id, 'desc').select((n) => ({ body: n.body, done: n.done }))),
          twin_users: related(g, 'twin_users', (list) => list.orderBy((u) => u.name).select((u) => ({ id: u.id }))),
        }))
        .rows();

      expect(rows).toEqual([
        {
          id: 1,
          name: 'one',
          lead_id: 1,
          lead: { name: 'ada', active: true, price: '12.50' },
          notes: [
            { body: 'd', done: true },
            { body: 'c', done: false },
            { body: 'b', done: false },
            { body: 'a', done: true },
          ],
          // Without the soft-deleted user 5, and user 3, whose row in the pivot is.
          twin_users: [{ id: 1 }, { id: 4 }, { id: 2 }],
        },
        { id: 2, name: 'two', lead_id: 5, lead: null, notes: [{ body: null, done: false }], twin_users: [{ id: 2 }] },
        { id: 3, name: 'none', lead_id: null, lead: null, notes: [], twin_users: [] },
      ]);
      expect(log).toHaveLength(1);
      expect(
        await theirs
          .selectFrom('kin_groups')
          .selectAll()
          .orderBy('kin_groups.id')
          .with('lead' as never, (q: any) => q.select(['name', 'active', 'price']))
          .with('notes' as never, (q: any) => q.select(['body', 'done']).orderBy('id', 'desc'))
          .with('twin_users' as never, (q: any) => q.select('id').orderBy('name').orderBy('id'))
          .execute(),
      ).toEqual(rows);
    });

    it('loads every readable column where nothing is selected, by the name each has', async () => {
      const [first, second] = await users()
        .select(({ u }) => ({ keys: related(u, 'keys'), badge: related(u, 'badge') }))
        .limit(2)
        .rows();

      expect(second).toEqual({ keys: [{ user_id: 2, name: 'tablet' }], badge: null });
      expect(first).toEqual({
        keys: expect.arrayContaining([
          { user_id: 1, name: 'laptop' },
          { user_id: 1, name: 'phone' },
        ]),
        badge: { user_id: 1, label: 'gold' },
      });
      expect(first!.keys).toHaveLength(2);
    });

    it('nests, and relates a table to itself', async () => {
      const tree = notes()
        .where(({ n }) => n.id.lt(4))
        .select(({ n }) => ({
          id: n.id,
          parent: related(n, 'parent', (parent) =>
            parent.select((p) => ({ id: p.id, group: related(p, 'group', (group) => group.select((g) => ({ name: g.name }))) })),
          ),
          replies: related(n, 'replies', (replies) =>
            replies
              .orderBy((r) => r.id, 'desc')
              .select((r) => ({ id: r.id, replies: related(r, 'replies', (more) => more.select((m) => ({ id: m.id }))) })),
          ),
        }));

      expect(await tree.rows()).toEqual([
        {
          id: 1,
          parent: null,
          replies: [
            { id: 3, replies: [] },
            { id: 2, replies: [{ id: 4 }] },
          ],
        },
        { id: 2, parent: { id: 1, group: { name: 'one' } }, replies: [{ id: 4, replies: [] }] },
        { id: 3, parent: { id: 1, group: { name: 'one' } }, replies: [] },
      ]);
    });

    it('is not misled by an alias that is the name of a table it reads', async () => {
      const rows = await db
        .from({ kin_notes: 'kin_groups' })
        .orderBy(({ kin_notes: g }) => g.id)
        .select(({ kin_notes: g }) => ({
          notes: countOf(g, 'notes'),
          users: countOf(g, 'twin_users', (list) =>
            // A table of its own under a name the outer query and the pivot have.
            list.where((u) =>
              exists(
                db
                  .from({ kin_members: 'kin_notes' })
                  .where(({ kin_members: n }) => n.user_id.eq(u.id))
                  .select(({ kin_members: n }) => ({ id: n.id })),
              ),
            ),
          ),
        }))
        .rows();

      expect(rows).toEqual([
        { notes: 4, users: 2 },
        { notes: 1, users: 1 },
        { notes: 0, users: 0 },
      ]);
    });

    it('gives nothing for a source a join left out: an empty list, null, 0 and false', async () => {
      const rows = await db
        .from({ g: 'kin_groups' })
        .leftJoin({ n: 'kin_notes' }, ({ g, n }) => and(n.group_id.eq(g.id), n.id.eq(5)))
        .orderBy(({ g }) => g.id)
        .select(({ g, n }) => ({
          group: related(n, 'group', (group) => group.select((of) => ({ id: of.id }))),
          replies: related(n, 'replies'),
          n: countOf(n, 'replies'),
          any: has(n, 'group'),
          all: related(g, 'notes', (list) => list.limit(1).select((of) => ({ id: of.id }))),
        }))
        .rows();

      expect(rows).toEqual([
        { group: null, replies: [], n: 0, any: false, all: [{ id: 1 }] },
        { group: { id: 2 }, replies: [], n: 0, any: true, all: [{ id: 5 }] },
        { group: null, replies: [], n: 0, any: false, all: [] },
      ]);
    });

    it('finds rows by a key that is a UUID', async () => {
      const rows = await db
        .from({ d: 'kin_docs' })
        .orderBy(({ d }) => d.title)
        .select(({ d }) => ({
          title: d.title,
          pages: related(d, 'pages', (pages) =>
            pages
              .orderBy((p) => p.number)
              .select((p) => ({ number: p.number, doc: related(p, 'doc', (doc) => doc.select((of) => ({ id: of.id }))) })),
          ),
        }))
        .rows();
      const doc = { id: '019a0000-0000-7000-8000-0000000000c1' };

      expect(rows).toEqual([
        {
          title: 'x',
          pages: [
            { number: 1, doc },
            { number: 2, doc },
          ],
        },
        { title: 'y', pages: [] },
      ]);
    });

    it('may stand in a query that a condition or an order reads', async () => {
      const inner = () => db.from({ q: groups2().select(({ x }) => ({ id: x.id, name: x.name, notes: related(x, 'notes') })) });

      expect(
        await db
          .from({ g: 'kin_groups' })
          .where(({ g }) =>
            and(
              exists(
                groups2()
                  .where(({ x }) => x.id.eq(g.id))
                  .select(({ x }) => ({ notes: related(x, 'notes') })),
              ),
              g.id.in(inner().select(({ q }) => ({ id: q.id }))),
            ),
          )
          .orderBy(
            ({ g }) =>
              inner()
                .where(({ q }) => q.id.eq(g.id))
                .select(({ q }) => ({ name: q.name }))
                .limit(1)
                .asValue(),
            'desc',
          )
          .select(({ g }) => ({ id: g.id }))
          .rows(),
      ).toEqual([{ id: 2 }, { id: 1 }, { id: 3 }]);
      const loaded = await inner()
        .orderBy(({ q }) => q.id)
        .select(({ q }) => ({ notes: q.notes }))
        .rows();

      expect(loaded.map(({ notes: list }) => list.map(({ id }) => id))).toEqual([[1, 2, 3, 4], [5], []]);
    });

    it('works in a query of one table, first() among it, and inside a value', async () => {
      expect(
        await db
          .from('kin_groups')
          .orderBy((g) => g.id)
          .select((g) => ({
            id: g.id,
            notes: related(g, 'notes', (list) => list.where((n) => n.done).select((n) => ({ id: n.id }))),
          }))
          .limit(2)
          .rows(),
      ).toEqual([
        { id: 1, notes: [{ id: 1 }, { id: 4 }] },
        { id: 2, notes: [] },
      ]);
      expect(
        await db
          .from('kin_docs')
          .select(() => ({
            d: db
              .from('kin_groups')
              .orderBy((g) => g.id)
              .limit(1)
              .select((g) => ({ lead: related(g, 'lead', (u) => u.select((of) => ({ name: of.name }))) }))
              .asValue(),
          }))
          .first(),
      ).toEqual({ d: { name: 'ada' } });
    });

    it('is written again for the schema it runs on, the first query among it', async () => {
      const query = groups().select(({ g }) => ({
        n: countOf(g, 'notes'),
        lead: related(g, 'lead', (u) => u.select((of) => ({ id: of.id }))),
      }));
      const again = unfresh(connections);

      try {
        expect(await query.rows()).toEqual([
          { n: 4, lead: { id: 1 } },
          { n: 1, lead: null },
          { n: 0, lead: null },
        ]);
        await refuses(
          untyped.from({ u: 'twin_users' }).select(({ u }: any) => ({
            t: related(u, 'keys' as never, ((k: any) => k.select((of: any) => ({ t: of.token.reveal() }))) as never),
          })),
          NEVER,
        );
      } finally {
        again();
      }
    });
  });

  // Needs several rows outside, each with another answer.
  describe('a column of the row outside, selected and read again', () => {
    it('is that row in related(), many() and one(), for countOf() and has() beside it', async () => {
      const rows = await groups()
        .select(({ g }) => {
          const inside = () => ({
            of: g.id,
            written: sql<string>`(${g.name})`,
            notes: countOf(g, 'notes'),
            led: has(g, 'lead'),
            members: related(g, 'twin_users', (list) => list.orderBy((u) => u.id).select((u) => ({ id: u.id }))),
            again: many(
              db
                .from({ x: 'kin_groups' })
                .where(({ x }) => x.id.eq(g.id))
                .select(({ x }) => ({ name: x.name })),
            ),
          });
          const of = db
            .from({ n: 'kin_notes' })
            .where(({ n }) => n.group_id.eq(g.id))
            .orderBy(({ n }) => n.id)
            .select(inside)
            .limit(2);

          return {
            related: related(g, 'notes', (list) => list.limit(2).select(inside)),
            many: many(of),
            one: one(of),
          };
        })
        .rows();
      const found = (of: number, written: string, notes: number, led: boolean, members: number[]) => ({
        of,
        written,
        notes,
        led,
        members: members.map((id) => ({ id })),
        again: [{ name: written }],
      });
      const first = found(1, 'one', 4, true, [1, 2, 4]);
      const second = found(2, 'two', 1, false, [2]);

      expect(rows).toEqual([
        { related: [first, first], many: [first, first], one: first },
        { related: [second], many: [second], one: second },
        { related: [], many: [], one: null },
      ]);
    });

    it('is that row in queries put together', async () => {
      const rows = await groups()
        .select(({ g }) => {
          const of = () =>
            db
              .from({ n: 'kin_notes' })
              .where(({ n }) => n.group_id.eq(g.id))
              .orderBy(({ n }) => n.id)
              .select(() => ({
                name: db
                  .from({ x: 'kin_groups' })
                  .where(({ x }) => x.id.eq(g.id))
                  .select(({ x }) => ({ name: x.name }))
                  .limit(1)
                  .asValue(),
                id: g.id,
              }))
              .limit(1);
          const both = () => of().unionAll(of);
          const read = () => db.from({ q: both() }).select(({ q }) => ({ name: q.name, id: q.id }));

          return {
            many: many(both()),
            read: many(read()),
            cut: many(read().limit(1)),
            value: db
              .from({ q: both() })
              .select(({ q }) => ({ id: q.id }))
              .limit(1)
              .asValue(),
          };
        })
        .rows();
      const found = [
        { id: 1, name: 'one' },
        { id: 2, name: 'two' },
      ].map((row) => ({ many: [row, row], read: [row, row], cut: [row], value: row.id }));

      expect(rows).toEqual([...found, { many: [], read: [], cut: [], value: null }]);
    });

    // However SQL of the app spells it, only MySQL knows what it reads.
    const WRITTEN: Record<string, (id: any) => unknown> = {
      'with a comment': (id) => sql`${id} /* of this row */`,
      'in a select of its own': (id) => sql`(select ${id})`,
      'as text': () => sql`g.id`,
      'in brackets': (id) => sql`(${id})`,
    };

    it.each(Object.entries(WRITTEN))('is that row also where SQL of the app writes it %s', async (_, written) => {
      const rows = await untyped
        .from({ g: 'kin_groups' })
        .where(({ g }: any) => g.id.lt(3))
        .orderBy(({ g }: any) => g.id)
        .select(({ g }: any) => ({
          of: related(
            g,
            'notes' as never,
            ((list: any) => list.limit(1).select(() => ({ x: written(g.id), notes: countOf(g, 'notes' as never) }))) as never,
          ),
        }))
        .rows();

      expect(rows).toEqual([{ of: [{ x: 1, notes: 4 }] }, { of: [{ x: 2, notes: 1 }] }]);
    });

    it('leaves SQL of its own columns as it is, so a group of it is found again however it is spelled', async () => {
      const rows = await groups()
        .select(({ g }) => ({
          of: many(
            db
              .from({ n: 'kin_notes' })
              .where(({ n }) => n.group_id.eq(g.id))
              .groupBy(({ n }) => sql<string>`lower(${n.body})`)
              .orderBy(({ n }) => sql<string>`lower(${n.body})`)
              .select(({ n }, fn) => ({ body: sql<string>`(lower(${n.body}))`, notes: fn.count() })),
          ),
        }))
        .limit(1)
        .rows();

      expect(rows).toEqual([{ of: ['a', 'b', 'c', 'd'].map((body) => ({ body, notes: 1 })) }]);
    });

    it('is that row where reveal() asks for it, listed after what reads it', async () => {
      const rows = await untyped
        .from({ g: 'kin_groups' })
        .orderBy(({ g }: any) => g.id)
        .select(({ g }: any) => {
          const inner = untyped
            .from({ n: 'kin_notes' })
            .where(({ n }: any) => n.id.lte(2))
            .select(() => ({
              name: untyped
                .from({ x: 'kin_groups' })
                .where(({ x }: any) => x.id.eq(g.id))
                .select(({ x }: any) => ({ name: x.name }))
                .limit(1)
                .asValue(),
              of: g.id.reveal(),
            }));

          return {
            of: untyped
              .from({ q: inner })
              .select(({ q }: any) => ({ x: q.of.reveal() }))
              .limit(1)
              .asValue(),
          };
        })
        .rows();

      expect(rows).toEqual([{ of: 1 }, { of: 2 }, { of: 3 }]);
    });

    it('is that row in a query that is read like a table, listed after what reads it', async () => {
      const rows = await groups()
        .select(({ g }) => {
          const inner = db
            .from({ n: 'kin_notes' })
            .where(({ n }) => n.id.lte(2))
            .select(() => ({
              name: db
                .from({ x: 'kin_groups' })
                .where(({ x }) => x.id.eq(g.id))
                .select(({ x }) => ({ name: x.name }))
                .limit(1)
                .asValue(),
              of: g.id,
            }));
          const read = () => db.from({ q: inner });

          return {
            name: read()
              .select(({ q }) => ({ x: q.name }))
              .limit(1)
              .asValue(),
            of: read()
              .select(({ q }) => ({ x: q.of }))
              .limit(1)
              .asValue(),
          };
        })
        .rows();

      expect(rows).toEqual([
        { name: 'one', of: 1 },
        { name: 'two', of: 2 },
        { name: 'none', of: 3 },
      ]);
    });

    it('sorts a list, written so that MySQL takes it', async () => {
      const rows = await groups()
        .select(({ g }) => ({
          of: related(g, 'notes', (list) =>
            list
              .orderBy(() => g.id)
              .limit(2)
              .select((n) => ({ id: n.id })),
          ),
        }))
        .rows();

      expect(rows).toEqual([{ of: [{ id: 1 }, { id: 2 }] }, { of: [{ id: 5 }] }, { of: [] }]);
      const column = '"g"."id"';
      const sorted = driver === 'mysql' ? `coalesce(${column})` : column;

      expect(log[0]!.sql.replaceAll('`', '"')).toContain(`row_number() over (order by ${sorted} asc, "__marmeon_t1"."id" asc)`);
    });
  });

  describe('soft-deleted rows', () => {
    it('are left out, and those a deleted row of the pivot leads to', async () => {
      const rows = await groups()
        .select(({ g }) => ({
          alive: countOf(g, 'twin_users'),
          every: countOf(g, 'twin_users', (list) => list.withTrashed()),
          has: has(g, 'twin_users', (list) => list.where((u) => u.id.gte(5))),
          // Not undone by a condition of the app's own SQL that holds always.
          or: countOf(g, 'twin_users', (list) => list.where((u) => sql<boolean>`${u.id} = ${1} or 1 = 1`)),
          loaded: related(g, 'twin_users', (list) => list.withTrashed().select((u) => ({ id: u.id }))),
        }))
        .rows();

      expect(rows).toEqual([
        { alive: 3, every: 5, has: false, or: 3, loaded: [{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }, { id: 5 }] },
        { alive: 1, every: 1, has: false, or: 1, loaded: [{ id: 2 }] },
        { alive: 0, every: 0, has: false, or: 0, loaded: [] },
      ]);
    });

    it('come back for the relation that asks, not for one inside it', async () => {
      const rows = await groups()
        .select(({ g }) => ({
          lead: related(g, 'lead', (lead) =>
            lead.withTrashed().select((u) => ({
              id: u.id,
              notes: related(u, 'notes', (list) =>
                list.select((n) => ({ id: n.id, user: related(n, 'user', (of) => of.select((x) => ({ id: x.id }))) })),
              ),
            })),
          ),
        }))
        .limit(2)
        .rows();

      expect(rows).toEqual([
        {
          lead: {
            id: 1,
            notes: [
              { id: 1, user: { id: 1 } },
              { id: 2, user: { id: 1 } },
            ],
          },
        },
        { lead: { id: 5, notes: [{ id: 5, user: null }] } },
      ]);
    });
  });

  describe('order and limit', () => {
    const idsOf = (rows: readonly { of: readonly { id: number }[] }[]) => rows.map(({ of }) => of.map(({ id }) => id));

    it('sorts equal rows by the primary key, whatever the direction, and NULL as the largest', async () => {
      const by = (direction: 'asc' | 'desc', nulls?: 'first' | 'last') =>
        groups()
          .select(({ g }) => ({
            of: related(g, 'notes', (list) => list.orderBy((n) => n.rank, direction, { nulls }).select((n) => ({ id: n.id }))),
          }))
          .rows();

      expect(idsOf(await by('asc'))).toEqual([[3, 1, 4, 2], [5], []]);
      // A small table comes back by the key without it too, so the text is what shows it.
      expect(log.at(-1)!.sql.replaceAll('`', '"')).toContain('"__marmeon_t1"."id" asc) as "__marmeon_position"');
      expect(idsOf(await by('desc'))).toEqual([[2, 1, 4, 3], [5], []]);
      expect(idsOf(await by('desc', 'last'))).toEqual([[1, 4, 3, 2], [5], []]);
      expect(idsOf(await by('asc', 'first'))).toEqual([[2, 3, 1, 4], [5], []]);
    });

    it('counts limit and offset for each row outside, in the same order', async () => {
      const page = (limit?: number, offset?: number) =>
        groups()
          .select(({ g }) => ({
            of: related(g, 'notes', (list) => {
              const sorted = list.orderBy((n) => n.rank, 'desc').select((n) => ({ id: n.id }));
              const limited = limit === undefined ? sorted : sorted.limit(limit);

              return offset === undefined ? limited : limited.offset(offset);
            }),
          }))
          .rows();

      expect(idsOf(await page(2))).toEqual([[2, 1], [5], []]);
      expect(idsOf(await page(2, 1))).toEqual([[1, 4], [], []]);
      expect(idsOf(await page(undefined, 2))).toEqual([[4, 3], [], []]);
      expect(idsOf(await page(0))).toEqual([[], [], []]);
      // Without an order of its own: by the key.
      expect(
        idsOf(
          await groups()
            .select(({ g }) => ({ of: related(g, 'notes', (list) => list.limit(3).select((n) => ({ id: n.id }))) }))
            .rows(),
        ),
      ).toEqual([[1, 2, 3], [5], []]);
    });

    it('sorts by a number of related rows, by a computed value and by a time', async () => {
      const rows = await groups()
        .select(({ g }) => ({
          count: related(g, 'notes', (list) => list.orderBy((n) => countOf(n, 'replies'), 'desc').select((n) => ({ id: n.id }))),
          value: related(g, 'notes', (list) =>
            list
              .orderBy((n) => coalesce(n.rank, 0))
              .limit(3)
              .select((n) => ({ id: n.id })),
          ),
          time: related(g, 'twin_users', (list) => list.orderBy((u) => u.seen_at, 'desc').select((u) => ({ id: u.id }))),
        }))
        .rows();

      expect(rows).toEqual([
        {
          count: [{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }],
          value: [{ id: 2 }, { id: 3 }, { id: 1 }],
          time: [{ id: 4 }, { id: 2 }, { id: 1 }],
        },
        { count: [{ id: 5 }], value: [{ id: 5 }], time: [{ id: 2 }] },
        { count: [], value: [], time: [] },
      ]);
    });

    it('takes the first of one row by the order that is asked for', async () => {
      const rows = await groups()
        .select(({ g }) => ({
          last: one(
            db
              .from({ n: 'kin_notes' })
              .where(({ n }) => n.group_id.eq(g.id))
              .orderBy(({ n }) => n.id, 'desc')
              .select(({ n }) => ({ id: n.id })),
          ),
          second: one(
            db
              .from({ n: 'kin_notes' })
              .where(({ n }) => n.group_id.eq(g.id))
              .orderBy(({ n }) => n.id)
              .select(({ n }) => ({ id: n.id }))
              .limit(5)
              .offset(1),
          ),
          none: one(
            db
              .from({ n: 'kin_notes' })
              .select(({ n }) => ({ id: n.id }))
              .limit(0),
          ),
        }))
        .rows();

      expect(rows).toEqual([
        { last: { id: 4 }, second: { id: 2 }, none: null },
        { last: { id: 5 }, second: null, none: null },
        { last: null, second: null, none: null },
      ]);
    });
  });

  describe('countOf() and has()', () => {
    const ids = async (query: { rows(): Promise<{ id: number }[]> }) => (await query.rows()).map(({ id }) => id);
    const where = (condition: Parameters<ReturnType<typeof groups>['where']>[0]) =>
      ids(
        groups()
          .where(condition)
          .select(({ g }) => ({ id: g.id })),
      );

    it('filter, count and sort as withCount() and whereHas() do', async () => {
      expect(await where(({ g }) => has(g, 'notes'))).toEqual([1, 2]);
      expect(await where(({ g }) => not(has(g, 'notes')))).toEqual([3]);
      expect(await where(({ g }) => has(g, 'lead'))).toEqual([1]);
      expect(await where(({ g }) => has(g, 'lead', (lead) => lead.withTrashed()))).toEqual([1, 2]);
      expect(
        await where(({ g }) =>
          has(g, 'notes', (list) => list.where((n) => has(n, 'user', (u) => u.where((of) => of.name.eq('bob'))))),
        ),
      ).toEqual([1]);
      expect(await where(({ g }) => countOf(g, 'notes').gte(1))).toEqual([1, 2]);
      expect(await where(({ g }) => countOf(g, 'notes').in([0, 4]))).toEqual([1, 3]);
      expect(await where(({ g }) => countOf(g, 'notes').gt(countOf(g, 'twin_users')))).toEqual([1]);
      expect(await where(({ g }) => or(countOf(g, 'notes').eq(0), g.id.eq(1)))).toEqual([1, 3]);
      expect(await where(({ g }) => countOf(g, 'notes').in([]))).toEqual([]);
      expect(await where(({ g }) => countOf(g, 'notes').notIn([]))).toEqual([1, 2, 3]);
      expect(
        await ids(
          db
            .from({ g: 'kin_groups' })
            .orderBy(({ g }) => countOf(g, 'notes'))
            .select(({ g }) => ({ id: g.id })),
        ),
      ).toEqual([3, 2, 1]);
      const old: any = theirs.selectFrom('kin_groups').select('id').orderBy('id');

      expect(await old.withCount('notes').execute()).toEqual(
        await groups()
          .select(({ g }) => ({ id: g.id, notes_count: countOf(g, 'notes') }))
          .rows(),
      );
      expect((await old.whereDoesntHave('twin_users').execute()).map((row: { id: number }) => row.id)).toEqual(
        await where(({ g }) => not(has(g, 'twin_users'))),
      );
    });

    // MySQL turns one that stands there as it is into a join of its own, which matches rows of an outer join it must not.
    it.runIf(driver === 'mysql')('keep that join of MySQL out of the on of an outer join, and nowhere else', async () => {
      let text = '';
      const stop = connections.onQuery((event) => void (text = event.sql));
      const joined = (type: 'leftJoin' | 'innerJoin') =>
        db
          .from({ n: 'kin_notes' })
          [type]({ g: 'kin_groups' }, ({ n, g }) =>
            and(
              g.id.eq(n.group_id),
              has(g, 'notes', (list) => list.where((of) => has(of, 'user'))),
              exists(groups2().select(({ x }) => ({ id: x.id }))),
              g.id.in(groups2().select(({ x }) => ({ id: x.id }))),
            ),
          )
          .select(({ n }) => ({ id: n.id }));

      try {
        await joined('leftJoin').rows();
        // The two conditions of the `on` itself, and the one by `in()`; not the one inside the first.
        expect(text.match(/if\(true, (exists \(|`g`\.`id` in )/g)).toHaveLength(3);
        expect(text.match(/exists \(/g)).toHaveLength(3);
        await joined('innerJoin').rows();
        expect(text).not.toContain('if(true');
      } finally {
        stop();
      }
    });

    it.runIf(driver === 'mysql')('keep it out of a query that reads queries put together anywhere in it', async () => {
      let text = '';
      const stop = connections.onQuery((event) => void (text = event.sql));
      const ids = (alias: string) => untyped.from({ [alias]: 'kin_groups' }).select((v: any) => ({ id: v[alias].id }));
      const both = () => ids('a').union(() => ids('b'));
      /** The ids of the notes a condition chooses, or of all. */
      const notes = (condition?: (n: any) => unknown) => {
        const all = untyped.from({ n: 'kin_notes' });

        return (condition ? all.where(({ n }: any) => condition(n)) : all).select(({ n }: any) => ({ id: n.id }));
      };
      const wrapped = async (condition: (g: any) => unknown) => {
        await untyped
          .from({ g: 'kin_groups' })
          .where(({ g }: any) => condition(g))
          .select(({ g }: any) => ({ id: g.id }))
          .rows();

        return /where if\(true, (exists \(|`g`\.`id` in )/.test(text);
      };

      try {
        // In a condition of the query, in what it selects, in the filter of a relation and behind an `in()`.
        expect(await wrapped(() => exists(notes(() => exists(both()))))).toBe(true);
        expect(
          await wrapped(() => exists(untyped.from({ n: 'kin_notes' }).select(() => ({ x: both().limit(1).asValue() })))),
        ).toBe(true);
        expect(await wrapped((g) => (has as any)(g, 'notes', (list: any) => list.where(() => exists(both()))))).toBe(true);
        expect(await wrapped((g) => g.id.in(notes((n) => n.id.in(both()))))).toBe(true);
        expect(await wrapped(() => exists(notes(() => exists(ids('c')))))).toBe(false);
      } finally {
        stop();
      }
    });

    it('are computed with, and in a group', async () => {
      expect(
        await db
          .from({ g: 'kin_groups' })
          .select(({ g }, fn) => ({ sum: fn.sum(countOf(g, 'notes')), most: fn.max(countOf(g, 'notes')), some: fn.count(g.id) }))
          .rows(),
      ).toEqual([{ sum: 5, most: 4, some: 3 }]);
      expect(
        await db
          .from({ n: 'kin_notes' })
          .innerJoin({ g: 'kin_groups' }, ({ n, g }) => and(g.id.eq(n.group_id), has(g, 'lead')))
          .groupBy(({ g }) => g.id)
          .having(({ g }) => countOf(g, 'twin_users').gt(2))
          .select(({ g }, fn) => ({
            id: g.id,
            notes: fn.count(),
            members: countOf(g, 'twin_users'),
            plus: coalesce(countOf(g, 'notes'), 0),
          }))
          .rows(),
      ).toEqual([{ id: 1, notes: 4, members: 3, plus: 4 }]);
      await refuses(
        db
          .from({ n: 'kin_notes' })
          .groupBy(({ n }) => n.group_id)
          .select(({ n }) => ({ group: n.group_id, replies: countOf(n, 'replies') })),
        'kin_notes.id has many values in one row of a query with groupBy() or an aggregate',
      );
    });
  });

  describe('the text that is sent', () => {
    /** The rows of one relation as one value, a whole number beyond 2^53 as text. */
    const ROWS = {
      sqlite:
        'json_array(count(*), json_group_array(json_array(json_array("__marmeon_r"."__marmeon_position", ' +
        `case typeof("__marmeon_r"."big") when 'integer' then cast("__marmeon_r"."big" as text) when 'null' then null ` +
        `else json_array(typeof("__marmeon_r"."big"), case typeof("__marmeon_r"."big") when 'integer' then ` +
        `cast("__marmeon_r"."big" as text) when 'blob' then hex("__marmeon_r"."big") when 'text' then "__marmeon_r"."big" || '' ` +
        `else "__marmeon_r"."big" end) end))))`,
      pgsql:
        'json_build_array(count(*), json_agg(json_build_array(json_build_array("__marmeon_r"."__marmeon_position", cast("__marmeon_r"."big" as text)))))',
      mysql:
        'json_array(count(*), json_arrayagg(json_array(json_array("__marmeon_r"."__marmeon_position", cast("__marmeon_r"."big" as char)))))',
    };
    const sent = async (query: { rows(): Promise<unknown> }) => {
      log.length = 0;
      await query.rows();

      return log[0]!.sql.replaceAll('`', '"');
    };

    it('links by the keys of the schema and leaves out what is soft-deleted', async () => {
      expect(
        await sent(
          db.from('kin_groups').select((g) => ({
            of: related(g, 'twin_users', (list) =>
              list
                .orderBy((u) => u.name)
                .limit(2)
                .select((u) => ({ big: u.big })),
            ),
          })),
        ),
      ).toBe(
        // MySQL reads what the statement gives as text, so that JSON it cut fails in Marmeon.
        `select ${driver === 'mysql' ? 'cast(' : ''}(select ${ROWS[driver]} from (select "__marmeon_t1"."big" as "big", ` +
          'row_number() over (order by "__marmeon_t1"."name" asc, "__marmeon_t1"."id" asc) as "__marmeon_position" ' +
          'from "twin_users" as "__marmeon_t1" inner join "kin_members" as "__marmeon_p1" on "__marmeon_t1"."id" = "__marmeon_p1"."user_id" ' +
          'where ("kin_groups"."id" = "__marmeon_p1"."group_id" and "__marmeon_t1"."deleted_at" is null and "__marmeon_p1"."deleted_at" is null) ' +
          `order by "__marmeon_t1"."name" asc, "__marmeon_t1"."id" asc limit ${driver === 'pgsql' ? '$1' : '?'}) as "__marmeon_r")${driver === 'mysql' ? ' as char)' : ''} as "of" from "kin_groups"`,
      );
    });

    it('cuts an offset without a limit in the order it was asked for', async () => {
      const page = { sqlite: 'limit -1 offset ?', pgsql: 'offset $1', mysql: 'limit 18446744073709551615 offset ?' };

      expect(
        await sent(
          db.from('kin_groups').select((g) => ({
            of: related(g, 'notes', (list) =>
              list
                .orderBy((n) => n.id)
                .offset(1)
                .select((n) => ({ id: n.id })),
            ),
          })),
        ),
      ).toContain(`order by "__marmeon_t1"."id" asc ${page[driver]}) as "__marmeon_r"`);
    });

    it('asks for the first row alone where one is meant, also under a limit of the app', async () => {
      const last = (limit?: number) => {
        const query = db
          .from('kin_notes')
          .orderBy((n) => n.id, 'desc')
          .select((n) => ({ rank: n.rank }));

        return db.from('kin_docs').select(() => ({ of: one(limit === undefined ? query : query.limit(limit)) }));
      };

      for (const [limit, bound] of [
        [undefined, 1],
        [5, 1],
        [0, 0],
      ] as const) {
        expect(await sent(last(limit))).toMatch(/ from "kin_notes" order by "kin_notes"\."id" desc limit (?:\?|\$1)\) as /);
        expect(log[0]!.parameters.map(Number)).toEqual([bound]);
      }
    });

    it('compares keys of text by the letter on MySQL, bare on one side each, so that an index serves', async () => {
      const letters = (column: string) => `convert(${column} using utf8mb4) collate utf8mb4_0900_bin`;
      const [outside, inside] = ['"kin_docs"."id"', (n: number) => `"__marmeon_t${n}"."doc_id"`];
      const link = (n: number) =>
        driver === 'mysql'
          ? `(${outside} = ${letters(inside(n))} and ${letters(outside)} = ${inside(n)})`
          : `${outside} = ${inside(n)}`;

      expect(
        await sent(
          db
            .from('kin_docs')
            .where((d) => has(d, 'pages'))
            .select((d) => ({ n: countOf(d, 'pages') })),
        ),
      ).toBe(
        `select (select count(*) as "n" from "kin_pages" as "__marmeon_t1" where ${link(1)}) as "n" from "kin_docs" ` +
          `where exists (select ${inside(2)} as "n" from "kin_pages" as "__marmeon_t2" where ${link(2)})`,
      );
    });

    it.runIf(driver === 'mysql')('is none where MySQL would compare a number with text', async () => {
      const before = connections.metadata().projection!;
      const pages = before.tables.get('kin_pages')!;
      const number = { sqlite: 'integer', pgsql: 'bigint', mysql: 'bigint' };
      const columns = pages.columns.map((column) => (column.name === 'doc_id' ? { ...column, type: number } : column));

      connections.publish({ ...before, tables: new Map([...before.tables, ['kin_pages', { ...pages, columns }]]) });
      try {
        for (const [name, tell] of Object.entries({ related, countOf, has } as Record<string, any>))
          await refuses(
            untyped.from('kin_docs').select((d: any) => ({ x: tell(d, 'pages') })),
            `[marmeon:D29] ${name}("pages") joins kin_pages.doc_id to kin_docs.id on MySQL, and Marmeon cannot tell that they hold the same kind of key (integer and uuid)`,
          );
      } finally {
        connections.publish(before);
      }
    });
  });

  // A managed connection names the Postgres types. SQLite declared a blob where that says bytea, which is no number there.
  it.runIf(driver === 'sqlite')('judges the keys of a migrated table by what SQLite declared', async () => {
    const before = connections.metadata().projection!;
    const typed = (table: string, name: string, type: string) => {
      const found = before.tables.get(table)!;
      const columns = found.columns.map((column) =>
        column.name === name ? { ...column, type: { sqlite: type, pgsql: type, mysql: type } } : column,
      );

      return [table, { ...found, columns }] as const;
    };

    connections.publish({
      ...before,
      tables: new Map([...before.tables, typed('kin_pages', 'doc_id', 'bytea'), typed('kin_docs', 'id', 'text')]),
    });
    try {
      expect(
        await untyped
          .from('kin_docs')
          .select((d: any) => ({ n: countOf(d, 'pages' as never) }))
          .first(),
      ).toEqual({ n: 2 });
    } finally {
      connections.publish(before);
    }
  });

  describe('whereIf()', () => {
    const active = (value: boolean | null | undefined) =>
      groups()
        .select(({ g }) => ({
          n: countOf(g, 'twin_users', (list) => list.whereIf(value, (u, is) => u.active.eq(is))),
          has: has(g, 'twin_users', (list) => list.whereIf(value, (u, is) => u.active.eq(is))),
          of: related(g, 'twin_users', (list) => list.whereIf(value, (u, is) => u.active.eq(is)).select((u) => ({ id: u.id }))),
        }))
        .rows();
    const each = (first: object, second: object) => [first, second, { n: 0, has: false, of: [] }];

    it('filters by false on a boolean column, and leaves out only undefined and null', async () => {
      const second = { n: 1, has: true, of: [{ id: 2 }] };

      expect(await active(false)).toEqual(each({ n: 1, has: true, of: [{ id: 2 }] }, second));
      expect(await active(true)).toEqual(each({ n: 2, has: true, of: [{ id: 1 }, { id: 4 }] }, { n: 0, has: false, of: [] }));
      for (const none of [undefined, null])
        expect(await active(none)).toEqual(each({ n: 3, has: true, of: [{ id: 1 }, { id: 2 }, { id: 4 }] }, second));
    });

    it('filters what has() asks for by false too', async () => {
      const asked = async (value: boolean | undefined) =>
        (
          await notes()
            .select(({ n }) => ({ has: has(n, 'user', (list) => list.whereIf(value, (u, is) => u.active.eq(is))) }))
            .rows()
        ).map((row) => row.has);

      // The users of the five notes: active, active, not active, none, and one that is deleted.
      expect(await asked(false)).toEqual([false, false, true, false, false]);
      expect(await asked(true)).toEqual([true, true, false, false, false]);
      expect(await asked(undefined)).toEqual([true, true, true, false, false]);
    });

    it('filters by 0 and by an empty text', async () => {
      const count = async (condition: (list: any) => any) =>
        (
          await untyped
            .from({ g: 'kin_groups' })
            .where(({ g }: any) => g.id.lt(3))
            .orderBy(({ g }: any) => g.id)
            .select(({ g }: any) => ({ n: countOf(g, 'twin_users' as never, condition as never) }))
            .rows()
        ).map((row: { n: number }) => row.n);

      expect(await count((list) => list.whereIf(0, (u: any, age: number) => u.age.eq(age)))).toEqual([1, 1]);
      expect(await count((list) => list.whereIf('', (u: any, name: string) => u.name.eq(name)))).toEqual([0, 0]);
      expect(await count((list) => list.whereIf('', (u: any, name: string) => u.name.contains(name)))).toEqual([3, 1]);
    });
  });

  describe('a value inside a relation', () => {
    const AT = new Date('2026-10-01T12:00:00.123Z');
    /** One column of each class, with a value that is only in `eve`, and one that is only in `ada` (user 1). */
    const HELD = {
      big: [9007199254740991, null],
      age: [-1, null],
      ratio: [0.1, 1.5],
      price: ['99999999.99', '12.50'],
      wide: ['12345678901.1234', null],
      whole: ['900719925474099', null],
      name: ['eve', null],
      active: [null, null],
      seen_at: [AT, new Date('2026-10-01T12:00:00Z')],
      born_on: ['2000-02-29', '1815-12-10'],
      ref: ['019a0000-0000-7000-8000-00000000000B', '019a0000-0000-7000-8000-00000000000a'],
      raw: [Uint8Array.from([0, 255, 92, 34]), Uint8Array.from([1, 2])],
    } as const;

    it('is what the top level gives, for every class of column, in every form', async () => {
      const top = await db
        .from('twin_users')
        .orderBy((u) => u.id)
        .rows();
      const whole = (list: any) => list.withTrashed();
      const of = (id: number) => top.find((row) => row.id === id)!;

      // Every column that is there for a class of its own holds a value in this row.
      expect(Object.values(of(5)).filter((held) => held === null)).toEqual([]);
      const [one_, two] = await groups()
        .select(({ g }) => ({
          lead: related(g, 'lead', whole),
          list: related(g, 'twin_users', whole),
          led: related(g, 'notes', (list) => list.select((n) => ({ user: related(n, 'user', whole) }))),
          first: one(db.from('twin_users').orderBy((u) => u.id, 'desc')),
          many: many(
            db
              .from({ u: 'twin_users' })
              .orderBy(({ u }) => u.id)
              .select(({ u }) => all(u)),
          ),
        }))
        .limit(2)
        .rows();

      expect(one_!.lead).toEqual(of(1));
      expect(two!.lead).toEqual(of(5));
      expect(one_!.list).toEqual(top);
      expect(one_!.led.map(({ user }) => user)).toEqual([of(1), of(1), of(2), null]);
      expect(two!.led).toEqual([{ user: of(5) }]);
      expect(one_!.first).toEqual(of(5));
      expect(one_!.many).toEqual(top);
      expect(top[4]).toMatchObject({ big: 9007199254740991, wide: '12345678901.1234', data: ['[1]', { a: null }, 1.5, true] });
      // Read through a query that is read like a table, and as a value inside another relation.
      const inner = groups().select(({ g }) => ({ id: g.id, lead: related(g, 'lead', whole) }));

      expect(
        await db
          .from({ q: inner })
          .where(({ q }) => q.id.eq(2))
          .select(({ q }) => ({
            lead: q.lead,
            in: many(
              db
                .from({ r: inner })
                .select(({ r }) => ({ lead: r.lead }))
                .limit(2),
            ),
          }))
          .rows(),
      ).toEqual([{ lead: of(5), in: [{ lead: of(1) }, { lead: of(5) }] }]);
    });

    const every = (list: any) => list.withTrashed();
    /** The users a condition finds: in every form of a relation, as at the top level. */
    const where = async (condition: (u: any) => any) => {
      const rows = await untyped
        .from({ g: 'kin_groups' })
        .where(({ g }: any) => g.id.lt(3))
        .orderBy(({ g }: any) => g.id)
        .select(({ g }: any) => ({
          of: related(
            g,
            'twin_users' as never,
            ((list: any) =>
              every(list)
                .where(condition)
                .select((u: any) => ({ id: u.id }))) as never,
          ),
          n: countOf(g, 'twin_users' as never, ((list: any) => every(list).where(condition)) as never),
          has: has(g, 'twin_users' as never, ((list: any) => every(list).where(condition)) as never),
          many: many(
            db
              .from('twin_users')
              .orderBy((u) => u.id)
              .where(condition)
              .select((u) => ({ id: u.id })),
          ),
          one: one(
            db
              .from('twin_users')
              .orderBy((u) => u.id)
              .where(condition)
              .select((u) => ({ id: u.id })),
          ),
        }))
        .rows();
      const outside = await db
        .from('twin_users')
        .orderBy((u) => u.id)
        .where(condition)
        .select((u) => ({ id: u.id }))
        .rows();

      // Group 2 has user 2 alone; many() and one() name no group.
      const of = (list: typeof outside) => ({
        of: list,
        n: list.length,
        has: list.length > 0,
        many: outside,
        one: outside[0] ?? null,
      });

      expect(rows).toEqual([of(outside), of(outside.filter(({ id }) => id === 2))]);

      return outside.map(({ id }) => id);
    };

    it.each(Object.keys(HELD) as (keyof typeof HELD)[])('compares and sorts by %s in the callback as outside', async (name) => {
      const [eve, ada] = HELD[name];

      if (eve !== null) {
        expect(await where((u) => u[name].eq(eve))).toEqual([5]);
        expect(await where((u) => u[name].in([eve]))).toEqual([5]);
        // A column outside, of the row the relation belongs to.
        expect(await where((u) => and(u[name].eq(u[name]), u[name].notIn([eve])))).not.toContain(5);
      }

      if (ada !== null) expect(await where((u) => u[name].eq(ada))).toEqual([1]);
      expect(await where((u) => u[name].isNull())).not.toContain(5);
      const sorted = await untyped
        .from({ g: 'kin_groups' })
        .where(({ g }: any) => g.id.lt(3))
        .orderBy(({ g }: any) => g.id)
        .select(({ g }: any) => ({
          of: related(
            g,
            'twin_users' as never,
            ((list: any) =>
              every(list)
                .orderBy((u: any) => u[name], 'desc')
                .select((u: any) => ({ id: u.id }))) as never,
          ),
        }))
        .rows();
      const all_ = await db
        .from('twin_users')
        .orderBy((u) => u[name], 'desc')
        .orderBy((u) => u.id)
        .select((u) => ({ id: u.id }))
        .rows();

      expect(sorted).toEqual([{ of: all_ }, { of: [{ id: 2 }] }]);
    });

    const COMPARISONS: Record<string, (u: any) => unknown> = {
      'a boolean that is true': (u) => u.active.eq(true),
      'a boolean that is false': (u) => u.active.eq(false),
      'another text': (u) => u.name.ne('ada'),
      'a smaller number': (u) => u.age.lt(36),
      'a decimal from one on': (u) => u.price.gte('0.10'),
      'an earlier time': (u) => u.seen_at.lt(new Date('2026-10-02T00:00:00Z')),
      'a day from one on': (u) => u.born_on.gte('1990-01-01'),
      'no JSON': (u) => u.data.isNull(),
      'what SQL of the app computes': (u) => sql`upper(${u.name})`.eq('EVE'),
    };

    it.each(Object.entries(COMPARISONS))('finds %s in every form of a relation', async (_, condition) => {
      const found = await where(condition);

      expect(found.length).toBeGreaterThan(0);
      expect(found.length).toBeLessThan(5);
    });

    it('compares with a column of the row outside, for every class', async () => {
      const rows = await untyped
        .from({ u: 'twin_users' })
        .where(({ u }: any) => u.id.lt(3))
        .orderBy(({ u }: any) => u.id)
        .select(({ u }: any) =>
          Object.fromEntries(
            Object.keys(HELD).map((name) => [
              name,
              countOf(
                u,
                'kin_groups' as never,
                ((list: any) =>
                  list.where((g: any) =>
                    has(
                      g,
                      'twin_users' as never,
                      ((of: any) => of.where((x: any) => and(x.id.eq(u.id), x[name].eq(u[name])))) as never,
                    ),
                  )) as never,
              ),
            ]),
          ),
        )
        .rows();
      // Ada is in one group and bob in two; neither has the large numbers, and bob no UUID and no bytes.
      const answers = (groupsOf: number, without: string[]) =>
        Object.fromEntries(Object.keys(HELD).map((name) => [name, without.includes(name) ? 0 : groupsOf]));

      expect(rows).toEqual([answers(1, ['big', 'wide', 'whole']), answers(2, ['big', 'wide', 'whole', 'ref', 'raw'])]);
    });

    it.each(Object.keys(HELD))('compares %s with the row outside in related(), many() and one()', async (name) => {
      const pairs = await untyped
        .from({ u: 'twin_users' })
        .innerJoin({ x: 'twin_users' }, ({ u, x }: any) => x[name].eq(u[name]))
        .orderBy(({ u }: any) => u.id)
        .orderBy(({ x }: any) => x.id)
        .select(({ u, x }: any) => ({ of: u.id, found: x.id }))
        .rows();
      const equal = (u: any) =>
        untyped
          .from({ x: 'twin_users' })
          .where(({ x }: any) => x[name].eq(u[name]))
          .orderBy(({ x }: any) => x.id)
          .select(({ x }: any) => ({ id: x.id }));
      const rows = await untyped
        .from({ u: 'twin_users' })
        .orderBy(({ u }: any) => u.id)
        .select(({ u }: any) => ({
          id: u.id,
          many: many(equal(u)),
          one: one(equal(u)),
          of: related(
            u,
            'kin_members' as never,
            ((list: any) =>
              list
                .where((m: any) =>
                  exists(
                    untyped
                      .from({ x: 'twin_users' })
                      .where(({ x }: any) => and(x.id.eq(m.user_id), x[name].eq(u[name])))
                      .select(({ x }: any) => ({ id: x.id })),
                  ),
                )
                .orderBy((m: any) => m.group_id)
                .select((m: any) => ({ group_id: m.group_id }))) as never,
          ),
        }))
        .rows();

      // Users with other answers, or the rows of another user would pass.
      expect(new Set(rows.map((row: any) => row.many.length)).size).toBeGreaterThan(1);
      for (const row of rows) {
        const found = pairs.filter(({ of }: any) => of === row.id).map(({ found: id }: any) => ({ id }));

        expect(row.many).toEqual(found);
        expect(row.one).toEqual(found[0] ?? null);
        // The groups of users 1 to 5: the membership of user 3 is soft-deleted.
        const groupsOf = [[1], [1, 2], [], [1], [1]][row.id - 1]!;

        expect(row.of).toEqual(found.length ? groupsOf.map((group_id) => ({ group_id })) : []);
      }
    });

    it('is refused where a number cannot hold it, and exact where it is text', async () => {
      const lost = 'A bigint value does not fit a JavaScript number; cast it to text in the query.';
      const wide = (columns: (u: any) => any) =>
        untyped
          .from('kin_docs')
          .limit(1)
          .select(() => ({
            of: many(
              untyped
                .from('twin_users')
                .where((u: any) => u.id.eq(7))
                .select(columns),
            ),
          }))
          .first();

      await theirs
        .insertInto('twin_users')
        .values({ id: 7, name: 'wide', big: 9007199254740993n, whole: '1234567890123456789' })
        .execute();
      try {
        await expect(wide((u) => ({ big: u.big }))).rejects.toThrow(new RangeError(lost));
        await expect(wide((u) => ({ big: sql`${u.big} + 0` }))).rejects.toThrow(new RangeError(lost));
        if (driver === 'mysql')
          await expect(wide(() => ({ n: sql`cast(18446744073709551615 as unsigned)` }))).rejects.toThrow(new RangeError(lost));
        // SQLite keeps it as a whole number, which the top level refuses too.
        if (driver === 'sqlite') await expect(wide((u) => ({ whole: u.whole }))).rejects.toThrow(new RangeError(lost));
        else expect(await wide((u) => ({ whole: u.whole }))).toEqual({ of: [{ whole: '1234567890123456789' }] });
        expect(
          await wide((u) => ({ n: driver === 'mysql' ? sql`cast(${u.big} as char)` : sql`cast(${u.big} as text)` })),
        ).toEqual({
          of: [{ n: '9007199254740993' }],
        });
        if (driver !== 'pgsql') return;
        // A type of the database's own comes as the text it is, never as a number in JSON.
        await kyselySql`create domain kin_wide as bigint`.execute(theirs);
        expect(await wide((u) => ({ big: sql`cast(${u.big} as kin_wide)`, id: sql`cast(${u.id} as kin_wide)` }))).toEqual({
          of: [{ big: '9007199254740993', id: '7' }],
        });
      } finally {
        await theirs.deleteFrom('twin_users').where('id', '=', 7).execute();
      }
    });
  });

  describe('a value whose type only the database knows', () => {
    const one_ = (alias: string, columns: Record<string, unknown>) =>
      untyped
        .from({ [alias]: 'kin_docs' })
        .select(() => columns)
        .limit(1);
    const PIECES: Record<string, Record<'sqlite' | 'pgsql' | 'mysql', () => unknown>> = {
      'a whole number': { sqlite: () => sql`1 + 1`, pgsql: () => sql`count(*)`, mysql: () => sql`1 + 1` },
      'a decimal': {
        sqlite: () => sql`2.50`,
        pgsql: () => sql`cast(2.50 as numeric(6, 2))`,
        mysql: () => sql`cast(2.50 as decimal(6, 2))`,
      },
      'a number': {
        sqlite: () => sql`0.1 + 0.2`,
        pgsql: () => sql`cast(0.1 as double precision) + 0.2`,
        mysql: () => sql`0.1e0 + 0.2e0`,
      },
      'no number': { sqlite: () => sql`9e999`, pgsql: () => sql`cast('NaN' as double precision)`, mysql: () => sql`null` },
      'a number of few digits': {
        sqlite: () => sql`1.1`,
        pgsql: () => sql`cast(1.1 as real)`,
        mysql: () => sql`cast(1.1 as float)`,
      },
      true: { sqlite: () => sql`1 = 1`, pgsql: () => sql`1 = 1`, mysql: () => sql`1 = 1` },
      text: { sqlite: () => sql`'{"a":1}'`, pgsql: () => sql`'{"a":1}'`, mysql: () => sql`'{"a":1}'` },
      'a parameter': { sqlite: () => sql`${'a"b'}`, pgsql: () => sql`cast(${'a"b'} as text)`, mysql: () => sql`${'a"b'}` },
      'text of a JSON function': {
        sqlite: () => sql`json_object('a', 1)`,
        pgsql: () => sql`cast(json_build_object('a', 1) as text)`,
        mysql: () => sql`cast(json_object('a', 1) as char)`,
      },
      JSON: {
        sqlite: () => sql`'[1]'`,
        pgsql: () => sql`cast('{"a": [1.50]}' as jsonb)`,
        mysql: () => sql`cast('{"a": [1.50]}' as json)`,
      },
      'a list of large numbers': {
        sqlite: () => sql`'[9007199254740993]'`,
        pgsql: () => sql`array[[9007199254740993, null], [-1, 2]]`,
        mysql: () => sql`cast(json_array(cast(9007199254740993 as char), null) as json)`,
      },
      'a time': {
        sqlite: () => sql`datetime('2026-01-02 03:04:05')`,
        pgsql: () => sql`cast('2026-01-02 03:04:05.678+02' as timestamptz)`,
        mysql: () => sql`cast('2026-01-02 03:04:05.678' as datetime(3))`,
      },
      'a time without a zone': {
        sqlite: () => sql`datetime('2026-01-02 03:04:05.678')`,
        pgsql: () => sql`cast('2026-01-02 03:04:05.678' as timestamp)`,
        mysql: () => sql`cast('2026-01-02 03:04:05.678' as datetime(6))`,
      },
      'a date': {
        sqlite: () => sql`date('2026-01-02')`,
        pgsql: () => sql`cast('2026-01-02' as date)`,
        mysql: () => sql`cast('2026-01-02' as date)`,
      },
      'a time of day': {
        sqlite: () => sql`time('03:04:05')`,
        pgsql: () => sql`cast('03:04:05.250' as time)`,
        mysql: () => sql`cast('03:04:05.250' as time(3))`,
      },
      bytes: { sqlite: () => sql`x'00ff'`, pgsql: () => sql`cast('\\x00ff' as bytea)`, mysql: () => sql`x'00ff'` },
      'no bytes': { sqlite: () => sql`x''`, pgsql: () => sql`cast('' as bytea)`, mysql: () => sql`x''` },
      NULL: { sqlite: () => sql`null`, pgsql: () => sql`cast(null as numeric)`, mysql: () => sql`cast(null as decimal(6, 2))` },
    };

    it.each(Object.entries(PIECES))('%s comes as it does at the top level', async (_, made) => {
      const top = await one_('a', { x: made[driver]() }).rows();

      expect(top).toHaveLength(1);
      expect(
        await one_('a', { of: many(one_('b', { x: made[driver]() })), first: one(one_('c', { x: made[driver]() })) }).rows(),
      ).toEqual([{ of: top, first: top[0] }]);
    });
  });

  // Postgres says a domain's own name, so only the names of its own types are known to JSON to keep them.
  describe.runIf(driver === 'pgsql')('a value of a type that Postgres lets the app name', () => {
    it('comes as the text it is, and is never rounded or emptied', async () => {
      for (const made of [
        'create domain kin_amount as numeric(24, 4)',
        'create domain blob as bytea',
        'create domain kin_large as bigint',
        'create type kin_pair as (n bigint, s text)',
      ])
        await kyselySql.raw(made).execute(theirs);
      const values = {
        amount: () => sql`cast(1234567890123.4567 as kin_amount)`,
        bytes: () => sql`cast('\\x68656c6c6f' as blob)`,
        list: () => sql`cast(array[9007199254740993, null] as kin_large[])`,
        pair: () => sql`cast(row(9007199254740993, 'x') as kin_pair)`,
        numbers: () => sql`cast(array[1.50] as numeric[])`,
        padded: () => sql`cast('a' as character(3))`,
        ids: () => sql`array[cast('019a0000-0000-7000-8000-0000000000c1' as uuid)]`,
      };

      expect(
        await untyped
          .from('kin_docs')
          .limit(1)
          .select(() => ({
            of: one(
              untyped
                .from({ d: 'kin_docs' })
                .select(() => Object.fromEntries(Object.entries(values).map(([name, made]) => [name, made()])))
                .limit(1),
            ),
          }))
          .first(),
      ).toEqual({
        of: {
          amount: '1234567890123.4567',
          bytes: '\\x68656c6c6f',
          list: '{9007199254740993,NULL}',
          pair: '(9007199254740993,x)',
          numbers: '{1.50}',
          padded: 'a  ',
          ids: ['019a0000-0000-7000-8000-0000000000c1'],
        },
      });
    });
  });

  // MySQL cuts JSON beyond its max_allowed_packet, which no session can lower, so what arrives then is made up here.
  describe.runIf(driver === 'mysql')('rows MySQL could not hold', () => {
    const LOST =
      'holds more rows than MySQL puts into one value (max_allowed_packet), so the row cannot be read: load fewer with limit(), select fewer columns, or read them with a query of their own.';
    const written = () =>
      render(
        selecting(
          untyped.from({ g: 'kin_groups' }).select(({ g }: any) => ({
            list: related(g, 'notes' as never),
            first: one(db.from({ n: 'kin_notes' }).select(({ n }) => ({ body: n.body }))),
          })),
          'test',
        ),
        connections.metadata(),
      );

    it('are read as text, and what is no JSON or NULL is refused without a part of it', () => {
      const { sql: text, decode } = written();

      expect(text).toContain('cast((select json_array(count(*)');
      for (const cut of ['[1, [[["secret', '[1, [[["a"]]', '']) {
        const error = (() => {
          try {
            decode({ list: cut, first: '[0, null]' });
          } catch (thrown) {
            return thrown as Error;
          }
        })();

        expect(error).toEqual(new RangeError(`"list" ${LOST}`));
        expect(error!.cause).toBeUndefined();
        expect(() => decode({ list: '[0, null]', first: cut })).toThrow(new RangeError(`"first" ${LOST}`));
      }
    });
  });

  // Neither can be NULL where the database holds them, so NULL is MySQL saying that they were too large.
  it('refuses NULL where related() or one() give their rows for certain', () => {
    const { decode } = render(
      selecting(
        untyped.from({ g: 'kin_groups' }).select(({ g }: any) => ({
          list: related(g, 'notes' as never),
          first: one(db.from({ n: 'kin_notes' }).select(({ n }) => ({ body: n.body }))),
        })),
        'test',
      ),
      connections.metadata(),
    );
    const none = driver === 'pgsql' ? [0, null] : '[0, null]';

    expect(() => decode({ list: null, first: none })).toThrow(RangeError);
    expect(() => decode({ list: none, first: null })).toThrow(RangeError);
    expect(decode({ list: none, first: none })).toEqual({ list: [], first: null });
  });

  describe('many() and one()', () => {
    it('give values of your own SQL the row outside, each row its own', async () => {
      const rows = await untyped
        .from({ a: 'kin_docs' })
        .orderBy(({ a }: any) => a.title)
        .select(({ a }: any) => {
          const of = untyped
            .from({ b: 'kin_docs' })
            .where(({ b }: any) => b.id.eq(a.id))
            .select(() => ({ loud: sql`upper(${a.title})`, plain: a.title }));

          return { many: many(of), one: one(of) };
        })
        .rows();

      expect(rows).toEqual(
        ['x', 'y'].map((title) => {
          const row = { loud: title.toUpperCase(), plain: title };

          return { many: [row], one: row };
        }),
      );
    });

    it('takes a name of 63 bytes for what is inside', async () => {
      const name = 'n'.repeat(63);
      const inner = () =>
        db
          .from({ n: 'kin_notes' })
          .where(({ n }) => n.id.eq(1))
          .select(({ n }) => ({ [name]: n.id }));

      expect(
        await db
          .from('kin_groups')
          .orderBy((g) => g.id)
          .limit(1)
          .select((g) => ({
            [name]: related(g, 'notes', (list) => list.limit(1).select((n) => ({ [name]: n.id }))),
            many: many(inner()),
            one: one(inner()),
          }))
          .rows(),
      ).toEqual([{ [name]: [{ [name]: 1 }], many: [{ [name]: 1 }], one: { [name]: 1 } }]);
    });

    it('give the rows of any query in its own order: grouped, distinct, joined and computed', async () => {
      const rows = await groups()
        .select(({ g }) => ({
          grouped: many(
            db
              .from({ n: 'kin_notes' })
              .groupBy(({ n }) => n.rank)
              .orderBy((_, fn) => fn.count(), 'desc')
              .orderBy(({ n }) => n.rank)
              .select(({ n }, fn) => ({ rank: n.rank, notes: fn.count() })),
          ),
          distinct: many(
            db
              .from({ n: 'kin_notes' })
              .orderBy(({ n }) => n.rank, 'desc')
              .select(({ n }) => ({ rank: n.rank }))
              .distinct()
              .limit(2),
          ),
          joined: many(
            db
              .from({ n: 'kin_notes' })
              .innerJoin({ u: 'twin_users' }, ({ n, u }) => u.id.eq(n.user_id))
              .where(({ n }) => n.group_id.eq(g.id))
              .orderBy(({ n }) => coalesce(n.rank, 9), 'desc')
              .select(({ n, u }) => ({ id: n.id, name: u.name })),
          ),
          total: one(db.from({ n: 'kin_notes' }).select(({ n }, fn) => ({ n: fn.count(), sum: fn.sum(n.rank) }))),
        }))
        .rows();

      const same = {
        grouped: [
          { rank: 2, notes: 3 },
          { rank: 1, notes: 1 },
          { rank: null, notes: 1 },
        ],
        distinct: [{ rank: null }, { rank: 2 }],
        total: { n: 5, sum: 7 },
      };

      expect(rows).toEqual([
        {
          ...same,
          joined: [
            { id: 2, name: 'ada' },
            { id: 1, name: 'ada' },
            { id: 3, name: 'bob' },
          ],
        },
        { ...same, joined: [{ id: 5, name: 'eve' }] },
        { ...same, joined: [] },
      ]);
    });

    it('keep one row of an aggregate whose value a dropped condition took', async () => {
      const rows = await untyped
        .from({ g: 'kin_groups' })
        .orderBy(({ g }: any) => g.id)
        .select(({ g }: any) => {
          const of = untyped.from({ n: 'kin_notes' }).where(({ n }: any) => n.group_id.eq(g.id));

          return {
            in: many(of.select(({ n }: any, fn: any) => ({ x: fn.max(n.id).in([]) }))),
            contains: many(of.select(({ n }: any, fn: any) => ({ x: fn.max(n.body).contains('') }))),
            // A number of related rows is no aggregate of the query around it: every row stays.
            count: many(of.select(({ n }: any) => ({ x: (countOf as any)(n, 'replies').in([]) }))),
          };
        })
        .rows();

      expect(rows).toEqual(
        [4, 1, 0].map((notesOf) => ({ in: [{ x: false }], contains: [{ x: true }], count: Array(notesOf).fill({ x: false }) })),
      );
    });

    it('take more columns than one function of a database takes values', async () => {
      const wide = Object.fromEntries(Array.from({ length: 230 }, (_, index) => [`c${index}`, index]));
      const [row] = await db
        .from({ d: 'kin_docs' })
        .select(() => ({
          of: many(
            db
              .from({ n: 'kin_notes' })
              .orderBy(({ n }) => n.id)
              .select(({ n }) =>
                Object.fromEntries(Object.keys(wide).map((name) => [name, coalesce(n.parent_id, Number(name.slice(1)))])),
              )
              .limit(2),
          ),
        }))
        .rows();

      expect(row!.of).toEqual([wide, Object.fromEntries(Object.keys(wide).map((name) => [name, 1]))]);
    });

    it('keep every letter of a text, through a query that is read like a table too', async () => {
      const text = 'Üß 漢字 😀 "quoted" \\ back';
      const texts = (alias: string) => untyped.from({ [alias]: 'kin_docs' }).select(() => ({ t: sql<string>`${text}` }));
      const inner = db.from({ a: 'kin_docs' }).select(() => ({ of: many(texts('b')) }));
      const two = [{ t: text }, { t: text }];

      expect(await inner.first()).toEqual({ of: two });
      expect(
        await db
          .from({ q: inner })
          .select(({ q }) => ({ of: q.of }))
          .first(),
      ).toEqual({ of: two });
      expect(
        await db
          .from('kin_docs')
          .select(() => ({ of: texts('c').limit(1).asValue(), list: inner.limit(1).asValue() }))
          .first(),
      ).toEqual({ of: text, list: two });
    });

    it('keep names apart that JSON or an object would mix up', async () => {
      const names = ['1', '0', 'constructor', 'a"b', "it's", 'ä', 'toString', '$[0]', 'length'];
      const [row] = await untyped
        .from({ d: 'kin_docs' })
        .select(() => ({
          of: one(
            untyped
              .from({ n: 'kin_notes' })
              .where(({ n }: any) => n.id.eq(3))
              .select(({ n }: any) => Object.fromEntries(names.map((name) => [name, n.id]))),
          ),
        }))
        .rows();

      expect(row.of).toEqual(Object.fromEntries(names.map((name) => [name, 3])));
      await refuses(
        groups().select(({ g }) => ({ of: related(g, 'notes', (list) => list.select((n) => ({ a: n.id, A: n.rank }))) })),
        'selects "a" and "A", which a database takes for one name',
      );
    });
  });

  describe('all()', () => {
    const one_ = (alias: string, columns: Record<string, unknown>) =>
      untyped
        .from({ [alias]: 'kin_docs' })
        .select(() => columns)
        .limit(1);

    it('stands for the columns that can be read, and a later one of the same name takes the place', async () => {
      const [row] = await untyped
        .from({ u: 'twin_users' })
        .orderBy(({ u }: any) => u.id)
        .select(({ u }: any) => ({ extra: u.name, ...all(u, { except: ['email', 'data', 'raw'] as never[] }), name: u.id }))
        .rows();

      expect(Object.keys(row!)).toEqual([
        'extra',
        'id',
        'name',
        'age',
        'active',
        'price',
        'wide',
        'whole',
        'big',
        'ratio',
        'seen_at',
        'born_on',
        'ref',
        'deleted_at',
      ]);
      expect(row).toMatchObject({ id: 1, name: 1, age: 36, extra: 'ada' });
      expect(
        await db
          .from('kin_keys')
          .where((k) => k.name.eq('phone'))
          .select((k) => all(k))
          .rows(),
      ).toEqual([{ user_id: 1, name: 'phone' }]);
      // One of two sources, and one a join left out.
      expect(
        await groups()
          .leftJoin({ b: 'kin_badges' }, ({ g, b }) => and(b.user_id.eq(g.lead_id), b.label.eq('gold')))
          .select(({ g, b }) => ({ ...all(g, { except: ['lead_id'] }), ...all(b) }))
          .rows(),
      ).toEqual([
        { id: 1, name: 'one', user_id: 1, label: 'gold' },
        { id: 2, name: 'two', user_id: null, label: null },
        { id: 3, name: 'none', user_id: null, label: null },
      ]);
    });

    it('leaves out a column that a later key makes undefined, and takes the value of one that it gives', async () => {
      for (const on of [true, false]) {
        const columns = (b: any) => ({ ...all(b), label: on ? sql<string>`upper(${b.label})` : undefined });
        const label = on ? { label: 'GOLD' } : {};

        expect(
          await untyped
            .from('kin_badges')
            .where((b: any) => b.user_id.eq(1))
            .select(columns)
            .rows(),
        ).toEqual([{ user_id: 1, ...label }]);
        expect(
          await one_('a', {
            of: many(
              untyped
                .from('kin_badges')
                .where((b: any) => b.user_id.eq(1))
                .select(columns),
            ),
          }).rows(),
        ).toEqual([{ of: [{ user_id: 1, ...label }] }]);
        expect(
          await untyped
            .from({ u: 'twin_users' })
            .where(({ u }: any) => u.id.eq(1))
            .select(({ u }: any) => ({ of: related(u, 'badge' as never, ((r: any) => r.select(columns)) as never) }))
            .rows(),
        ).toEqual([{ of: { user_id: 1, ...label } }]);
      }

      expect(
        await db
          .from({ u: 'twin_users' })
          .where(({ u }) => u.id.eq(1))
          .select(({ u }) => ({
            of: related(u, 'badge', (badge) =>
              badge.select((b) => ({ ...{ own: b.user_id }, ...all(b), label: coalesce(b.label, 'none') })),
            ),
          }))
          .rows(),
      ).toEqual([{ of: { own: 1, user_id: 1, label: 'gold' } }]);
    });

    it('refuses a key written before it that names a column it gives, whatever its value', async () => {
      const early =
        '"label" is written before all(), which gives that column, and an object keeps the first place of a key: write it after all() only, or leave the column out with { except: ["label"] }. The query was not sent.';

      for (const label of [undefined, sql`'x'`]) {
        const columns = (b: any) => ({ label, ...all(b) });

        await refuses(untyped.from('kin_badges').select(columns), early);
        await refuses(
          untyped
            .from({ u: 'twin_users' })
            .select(({ u }: any) => ({ of: related(u, 'badge' as never, ((r: any) => r.select(columns)) as never) })),
          early,
        );
        await refuses(one_('a', { of: many(untyped.from('kin_badges').select(columns)) }), early);
      }

      // Between two that give it, it is before the second.
      await refuses(
        untyped.from('kin_badges').select((b: any) => ({ ...all(b), label: undefined, ...all(b) })),
        early,
      );
      // What all() leaves out is free to be written anywhere.
      expect(
        await db
          .from('kin_badges')
          .where((b) => b.user_id.eq(1))
          .select((b) => ({ label: b.user_id, ...all(b, { except: ['label'] }) }))
          .rows(),
      ).toEqual([{ label: 1, user_id: 1 }]);
    });

    it('takes no option it does not know', () => {
      for (const options of [{ exept: ['id'] }, new Map([['except', ['id']]])])
        expect(() => db.from('kin_docs').select((d) => all(d, options as never))).toThrow(
          "all() takes the columns to leave out as { except: ['created_at'] }.",
        );
    });

    it('refuses what it cannot stand for', async () => {
      await refuses(
        untyped.from('kin_docs').select((d: any) => all(d, { except: ['titel' as never] })),
        'The table "kin_docs" has no column "titel"',
      );
      await refuses(
        untyped.from('kin_docs').select((d: any) => all(d, { except: ['id', 'title'] as never[] })),
        'all() leaves out every column, so the query was not sent.',
      );
      await refuses(
        untyped.from({ q: db.from('kin_docs') }).select(({ q }: any) => all(q as never)),
        'all() takes the columns of a table, and "q" is a query: name the ones to read. The query was not sent.',
      );
      expect(() =>
        // @ts-expect-error the types refuse it too
        db.from('kin_docs').select((d) => {
          const { id: _, ...rest } = all(d);

          return rest;
        }),
      ).toThrow('leave it out with { except: ["id"] }');
      expect(() => all(untyped, undefined)).toThrow(
        'The `Database` of `@marmeon/database/query` cannot be used as a value of a query',
      );
      expect(() => all(3 as never)).toThrow('all() takes the columns of a table first, as a callback gets them, not number.');
      expect(() => db.from('kin_docs').select((d) => all(d, { except: 'id' as never }))).toThrow(
        "all() takes the columns to leave out as { except: ['created_at'] }.",
      );
      await refuses(
        untyped
          .from('kin_docs')
          .limit(1)
          .select(() => ({
            of: untyped
              .from({ d: 'kin_docs' })
              .select(({ d }: any) => all(d))
              .limit(1)
              .asValue(),
          })),
        'A query used as a value selects exactly one column.',
      );
    });
  });

  describe('secrets', () => {
    const HASH = 'cd'.repeat(32);
    const asked = (list: any) => list.where((k: any) => k.token.reveal().eq(HASH));
    const SAYS = {
      column: `[marmeon:D9] kin_keys.token is a secret column, and ${NEVER}`,
      reveal: `[marmeon:D9] kin_keys.token is asked for with reveal(), and ${NEVER}`,
      hash: `[marmeon:D9] kin_keys.token is asked for with equalsHash(), and ${NEVER}`,
    };
    const one_ = (made: (u: any) => Record<string, unknown>) => untyped.from({ u: 'twin_users' }).select(({ u }: any) => made(u));
    const keys = (build: (list: any) => any) => one_((u) => ({ of: related(u, 'keys' as never, build as never) }));

    it('never are in a relation: selected, in a condition, in the order, or nested', async () => {
      await refuses(
        keys((list) => list.select((k: any) => ({ t: k.token }))),
        SAYS.column,
      );
      await refuses(
        keys((list) => list.select((k: any) => ({ t: k.token.reveal() }))),
        SAYS.reveal,
      );
      await refuses(
        keys((list) => list.select((k: any) => ({ t: k.token.equalsHash(HASH) }))),
        SAYS.hash,
      );
      await refuses(
        keys((list) => list.where((k: any) => k.token.eq('x'))),
        SAYS.column,
      );
      await refuses(keys(asked), SAYS.reveal);
      await refuses(
        keys((list) => list.where((k: any) => k.token.equalsHash(HASH))),
        SAYS.hash,
      );
      await refuses(
        keys((list) => list.where((k: any) => k.token.reveal().in([]))),
        SAYS.reveal,
      );
      await refuses(
        keys((list) => list.orderBy((k: any) => k.token)),
        SAYS.column,
      );
      await refuses(
        keys((list) => list.orderBy((k: any) => k.token.reveal())),
        SAYS.reveal,
      );
      await refuses(
        keys((list) => list.orderBy((k: any) => k.token.reveal()).limit(1)),
        SAYS.reveal,
      );
      await refuses(
        keys((list) => list.select((k: any) => ({ t: sql`upper(${k.token.reveal()})` }))),
        SAYS.reveal,
      );
      await refuses(
        keys((list) => list.select((k: any) => ({ t: coalesce(k.token.reveal(), 'x') }))),
        SAYS.reveal,
      );
      await refuses(
        untyped.from({ g: 'kin_groups' }).select(({ g }: any) => ({
          of: related(
            g,
            'twin_users' as never,
            ((list: any) =>
              list.select((u: any) => ({
                of: related(u, 'keys' as never, ((k: any) => k.select((x: any) => ({ t: x.token.reveal() }))) as never),
              }))) as never,
          ),
        })),
        SAYS.reveal,
      );
      // A number of rows and whether there is one tell as much.
      for (const tell of [countOf, has] as any[])
        await refuses(
          untyped.from({ g: 'kin_groups' }).select(({ g }: any) => ({
            of: related(
              g,
              'twin_users' as never,
              ((list: any) => list.select((u: any) => ({ n: tell(u, 'keys' as never, asked as never) }))) as never,
            ),
          })),
          SAYS.reveal,
        );
    });

    it('never are in the rows of a query: also through a table, a value and a column of the query outside', async () => {
      const token = untyped.from({ k: 'kin_keys' }).select(({ k }: any) => ({ id: k.user_id, t: k.token.reveal() }));
      const refused: Record<string, unknown> = {
        itself: many(token),
        first: one(token),
        value: many(
          untyped.from({ d: 'kin_docs' }).select(() => ({
            t: untyped
              .from({ k: 'kin_keys' })
              .select(({ k }: any) => ({ t: k.token.reveal() }))
              .limit(1)
              .asValue(),
          })),
        ),
        'a table that selects one': many(untyped.from({ q: token }).select(({ q }: any) => ({ id: q.id }))),
        'a table that one chose': many(
          untyped
            .from({ q: asked(untyped.from('kin_keys')).select((k: any) => ({ name: k.name })) })
            .select(({ q }: any) => ({ name: q.name })),
        ),
        'a join': many(
          untyped
            .from({ d: 'kin_docs' })
            .leftJoin({ k: 'kin_keys' }, ({ k }: any) => k.token.reveal().eq(HASH))
            .select(({ d }: any) => ({ id: d.id })),
        ),
        exists: many(
          untyped
            .from({ d: 'kin_docs' })
            .where(() => exists(token))
            .select(({ d }: any) => ({ id: d.id })),
        ),
      };

      for (const [name, of] of Object.entries(refused))
        await refuses(
          untyped.from({ x: 'kin_docs' }).select(() => ({ of })),
          new RegExp(`^\\[marmeon:D9\\] kin_keys\\.token is asked for with reveal\\(\\), and a relation.*${NOT_SENT}$`),
        ).catch((error) => {
          throw new Error(name, { cause: error });
        });
      // The query outside read it as a table and may: the relation may not take it from there.
      const outside = (column: (q: any) => unknown) =>
        untyped
          .from({ q: token })
          .select(({ q }: any) => ({ of: many(untyped.from({ d: 'kin_docs' }).select(() => ({ t: column(q) }))) }));

      await refuses(
        outside((q) => q.t),
        `[marmeon:D9] q.t is a secret column, and ${NEVER}`,
      );
      await refuses(
        outside((q) => q.t.reveal()),
        `[marmeon:D9] q.t is asked for with reveal(), and ${NEVER}`,
      );
    });

    it('never decide which rows are in a relation, also from inside SQL, in(), exists(), an order or the row outside', async () => {
      const token = (k: any) => k.token.reveal();
      const chosen = () => asked(untyped.from('kin_keys')).select((k: any) => ({ id: k.user_id }));
      const value = () =>
        untyped
          .from('kin_keys')
          .select((k: any) => ({ t: token(k) }))
          .limit(1);
      const notes = (build: (list: any) => any) => one_((u) => ({ of: related(u, 'notes' as never, build as never) }));

      for (const query of [
        notes((list) => list.select(() => ({ t: sql`(${value()})` }))),
        notes((list) => list.where((n: any) => n.user_id.in(chosen()))),
        notes((list) => list.where(() => exists(chosen()))),
        notes((list) => list.orderBy(() => value().asValue())),
        notes((list) =>
          list.orderBy((n: any) =>
            has(n, 'user' as never, ((user: any) => user.where((u: any) => has(u, 'keys' as never, asked as never))) as never),
          ),
        ),
        untyped.from({ k: 'kin_keys' }).select(({ k }: any) => ({
          of: related(k, 'user' as never, ((user: any) => user.where((u: any) => u.name.eq(token(k)))) as never),
        })),
      ])
        await refuses(query, SAYS.reveal);
    });

    it('link no rows as a key', async () => {
      const before = connections.metadata().projection!;
      const notes = before.tables.get('kin_notes')!;
      const columns = notes.columns.map((column) => (column.name === 'user_id' ? { ...column, secret: true } : column));

      connections.publish({ ...before, tables: new Map([...before.tables, ['kin_notes', { ...notes, columns }]]) });
      try {
        for (const tell of [related, countOf, has] as any[])
          await refuses(
            one_((u) => ({ x: tell(u, 'notes') })),
            /^\[marmeon:D9\] kin_notes\.user_id is a secret column, and .*The query was not sent\.$/,
          );
      } finally {
        connections.publish(before);
      }
    });

    it('are not told by the order of rows that have nothing but a secret key', async () => {
      const [first, second] = await users()
        .select(({ u }) => ({ of: related(u, 'keys') }))
        .rows();

      expect(first!.of.map(({ name }) => name).toSorted()).toEqual(['laptop', 'phone']);
      expect(second!.of).toEqual([{ user_id: 2, name: 'tablet' }]);
      // Nothing places or sorts the rows inside: the only order is that of the users.
      const text = log.at(-1)!.sql.replaceAll('`', '"');

      expect(text).not.toContain('row_number');
      expect(text).not.toContain('order by "__marmeon_t');
      expect(log.at(-1)!.sql).not.toMatch(/order by [^)]*token/);
      // The number of rows that are left is no way around it either.
      expect(log.at(-1)!.sql).not.toContain('token');
    });

    it('that chose what is counted mark the number: it is selected, and never sorted by, grouped by or computed with', async () => {
      const n = (u: any) => countOf(u, 'keys' as never, asked as never) as any;
      const any = (u: any) => has(u, 'keys' as never, asked as never) as any;

      expect(
        await users()
          .select(({ u }) => ({ id: u.id, n: n(u), any: any(u) }))
          .limit(2)
          .rows(),
      ).toEqual([
        { id: 1, n: 1, any: true },
        { id: 2, n: 0, any: false },
      ]);
      for (const tell of [
        n,
        any,
        (u: any) => coalesce(n(u), 0),
        (u: any) => n(u).gt(0),
        (u: any) => not(any(u)),
        (u: any) => and(u.id.gt(0), any(u)),
        (u: any) => or(any(u), u.id.gt(0)),
        (u: any) => sql`${n(u)} + 1`,
      ]) {
        await refuses(
          untyped
            .from({ u: 'twin_users' })
            .orderBy(({ u }: any) => tell(u))
            .select(({ u }: any) => ({ id: u.id })),
          /is asked for with reveal\(\), and this query sorts by it.*The query was not sent\.$/,
        );
        await refuses(
          one_((u) => ({ x: tell(u) })).distinct(),
          /is asked for with reveal\(\), and distinct\(\) compares.*The query was not sent\.$/,
        );
        await refuses(
          untyped.from({ u: 'twin_users' }).select(({ u }: any, fn: any) => ({ x: fn.count(tell(u)) })),
          /an aggregate of this query reads it.*The query was not sent\.$/,
        );
        await refuses(
          untyped
            .from({ u: 'twin_users' })
            .groupBy(({ u }: any) => tell(u))
            .select((_: any, fn: any) => ({ x: fn.count() })),
          /this query groups by it.*The query was not sent\.$/,
        );
        // Read from another query, where it would be a number like every other.
        await refuses(
          untyped.from({ q: one_((u) => ({ x: tell(u) })) }).select(({ q }: any) => ({ x: q.x })),
          /^\[marmeon:D9\] q\.x is a secret column, and this query selects it without asking.*The query was not sent\.$/,
        );
        await refuses(
          untyped
            .from({ q: one_((u) => ({ x: tell(u), id: u.id })) })
            .orderBy(({ q }: any) => q.x)
            .select(({ q }: any) => ({ id: q.id })),
          /^\[marmeon:D9\] q\.x is a secret column.*The query was not sent\.$/,
        );
        await refuses(
          untyped
            .from({ q: untyped.from({ r: one_((u) => ({ x: tell(u) })) }).select(({ r }: any) => ({ y: r.x.reveal() })) })
            .select(({ q }: any) => ({ y: q.y })),
          /^\[marmeon:D9\] q\.y is a secret column.*The query was not sent\.$/,
        );
      }
    });

    it('that chose rows by a relation mark what is computed from them', async () => {
      const chosen = () => untyped.from({ u: 'twin_users' }).where(({ u }: any) => has(u, 'keys' as never, asked as never));
      const count = (_: any, fn: any) => ({ n: fn.count() });

      expect(await chosen().select(count).rows()).toEqual([{ n: 1 }]);
      await refuses(
        chosen()
          .orderBy((_: any, fn: any) => fn.count())
          .select(count),
        'orderBy() takes an aggregate of rows that a reveal() chose or gave.',
      );
      await refuses(chosen().select(count).distinct(), 'distinct() compares an aggregate of rows that a reveal() chose or gave.');
      await refuses(
        untyped.from({ q: chosen().select(count) }).select(({ q }: any) => ({ n: q.n })),
        '[marmeon:D9] q.n is a secret column',
      );
      // The number itself, compared in the condition.
      await refuses(
        untyped
          .from({
            q: untyped
              .from({ u: 'twin_users' })
              .where(({ u }: any) => (countOf(u, 'keys' as never, asked as never) as any).eq(1))
              .select(count),
          })
          .select(({ q }: any) => ({ n: q.n })),
        '[marmeon:D9] q.n is a secret column',
      );
      // On the side of an outer join it marks every column.
      await refuses(
        untyped
          .from({
            q: untyped
              .from({ d: 'kin_docs' })
              .leftJoin({ u: 'twin_users' }, ({ u }: any) => has(u, 'keys' as never, asked as never))
              .select(({ u }: any) => ({ id: u.id })),
          })
          .select(({ q }: any) => ({ id: q.id })),
        '[marmeon:D9] q.id is a secret column',
      );
    });

    it('compare with a hash, which tells nothing', async () => {
      const known = (u: any) =>
        countOf(u, 'keys' as never, ((list: any) => list.where((k: any) => k.token.equalsHash(HASH))) as never);

      expect(
        await untyped
          .from({ q: one_((u) => ({ id: u.id, n: known(u) })) })
          .where(({ q }: any) => q.n.eq(1))
          .select(({ q }: any) => ({ id: q.id }))
          .rows(),
      ).toEqual([{ id: 1 }]);
      await refuses(
        untyped
          .from({ u: 'twin_users' })
          .orderBy(({ u }: any) => known(u))
          .select(({ u }: any) => ({ id: u.id })),
        'is asked for with equalsHash(), and this query sorts by it',
      );
    });

    it('are not found by a value the relation reads, which is what eve holds', async () => {
      const everything = JSON.stringify(
        await groups()
          .select(({ g }) => ({
            lead: related(g, 'lead', (u) => u.withTrashed()),
            users: related(g, 'twin_users', (list) =>
              list.withTrashed().select((u) => ({ ...all(u), keys: related(u, 'keys') })),
            ),
          }))
          .rows(),
      );

      expect(everything).toContain('"eve"');
      expect(everything).toContain('"laptop"');
      expect(everything).not.toContain(SECRET);
    });
  });

  describe('what it refuses', () => {
    it('a name that is no relation, and one that has no list to count', async () => {
      await refuses(
        untyped.from({ g: 'kin_groups' }).select(({ g }: any) => ({ x: related(g, 'Notes' as never) })),
        'related("Notes") names no relation of the table "kin_groups", so the query was not sent. Did you mean "notes"? Names are matched exactly, also in their case. It has: kin_members, lead, notes, twin_users.',
      );
      await refuses(
        untyped.from('twin_posts').where((p: any) => has(p, 'user' as never)),
        'has("user") names no relation of the table "twin_posts", so the query was not sent.',
      );
      await refuses(
        untyped.from('kin_groups').where((g: any) => has(g, 'constructor' as never)),
        'has("constructor") names no relation',
      );
      await refuses(
        untyped.from('kin_groups').select((g: any) => ({ n: countOf(g, 'lead' as never) })),
        'countOf("lead") counts the rows of a list, and "lead" of "kin_groups" is one row or none: ask with has(). The query was not sent.',
      );
      await refuses(
        untyped.from({ q: db.from('kin_groups') }).select(({ q }: any) => ({ n: countOf(q, 'notes' as never) })),
        'countOf("notes") takes the columns of a table, and "q" is a query, which has no relations: join the table, or ask in that query. The query was not sent.',
      );
    });

    it('rows where a value is meant', async () => {
      const list = (g: any) => related(g, 'notes' as never) as any;
      const HOLDS =
        'holds the rows of a relation, which can only be selected: count them with countOf(), ask with has(), or name a column in a query of its own.';
      const from = () => untyped.from({ g: 'kin_groups' });

      await refuses(
        from()
          .where(({ g }: any) => list(g))
          .select(({ g }: any) => ({ id: g.id })),
        'where() takes a condition, and related("notes") holds rows.',
      );
      const read = () => untyped.from({ q: from().select(({ g }: any) => ({ id: g.id, of: list(g) })) });

      await refuses(
        from()
          .where(({ g }: any) => list(g).isNull())
          .select(({ g }: any) => ({ id: g.id })),
        `related("notes") ${HOLDS}`,
      );
      await refuses(
        from()
          .orderBy(({ g }: any) => list(g))
          .select(({ g }: any) => ({ id: g.id })),
        `related("notes") ${HOLDS}`,
      );
      await refuses(
        from().select(({ g }: any, fn: any) => ({ n: fn.count(list(g)) })),
        `related("notes") ${HOLDS}`,
      );
      await refuses(
        from().select(({ g }: any) => ({ n: list(g).eq(1) })),
        `related("notes") ${HOLDS}`,
      );
      await refuses(
        from().select(({ g }: any) => ({ n: sql`json_array_length(${list(g)})` })),
        `related("notes") ${HOLDS}`,
      );
      await refuses(
        from().select(({ g }: any) => ({ n: coalesce(list(g), 1 as never) })),
        `related("notes") ${HOLDS}`,
      );
      await refuses(
        read()
          .where(({ q }: any) => q.of.isNull())
          .select(({ q }: any) => ({ id: q.id })),
        `q.of ${HOLDS}`,
      );
      await refuses(
        read()
          .orderBy(({ q }: any) => q.of)
          .select(({ q }: any) => ({ id: q.id })),
        `q.of ${HOLDS}`,
      );
      await refuses(
        read()
          .select(({ q }: any) => ({ of: q.of }))
          .distinct(),
        `q.of ${HOLDS}`,
      );
      await expect(untyped.rows(sql`${from().select(({ g }: any) => ({ of: list(g) }))}`)).rejects.toThrow(
        `related("notes") ${HOLDS}`,
      );
    });

    it('what is no source, no name, no callback, or not the rows it was given', async () => {
      const call = (made: (g: any) => unknown) => () =>
        untyped.from({ g: 'kin_groups' }).select(({ g }: any) => ({ x: made(g) }));

      expect(call(() => related('kin_groups' as never, 'notes' as never))).toThrow(
        'related() takes the columns of a table first, as a callback gets them, not string.',
      );
      expect(call((g) => related(g.id, 'notes' as never))).toThrow(
        'related() takes the columns of a table first, as a callback gets them, not object.',
      );
      expect(call((g) => has(g, 3 as never))).toThrow('has() takes the name of a relation as text, not number.');
      expect(call((g) => countOf(g, 'notes' as never, {} as never))).toThrow(
        'countOf() takes a callback for which rows it means, not object.',
      );
      const ELSE =
        'The callback of related("notes") returns something else than the rows it was given: return them, (rows) => rows.where(…).';

      expect(call((g) => related(g, 'notes' as never, (() => undefined) as never))).toThrow(ELSE);
      expect(call((g) => related(g, 'notes' as never, (() => db.from('kin_notes')) as never))).toThrow(ELSE);
      expect(
        call((g) =>
          related(
            g,
            'notes' as never,
            ((outer: any) => {
              let inner: any;

              has(g, 'notes' as never, ((rows: any) => (inner = rows)) as never);
              void outer;

              return inner;
            }) as never,
          ),
        ),
      ).toThrow(ELSE);
      expect(call((g) => related(g, 'notes' as never, ((list: any) => list.limit(-1)) as never))).toThrow(
        'limit() takes a whole number from 0, not a negative one.',
      );
      expect(call((g) => countOf(g, 'notes' as never, ((list: any) => list.limit(1)) as never))).toThrow(
        'list.limit is not a function',
      );
      expect(call(() => many(3 as never))).toThrow('many() takes a query, not number.');
      expect(call(() => one(db.from({ n: 'kin_notes' }) as never))).toThrow(
        'one() takes a query that knows what it selects: call select() first.',
      );
      expect(call(() => one(db as never))).toThrow('a query starts with its from()');
      expect(() =>
        untyped.from({ g: 'kin_groups' }).select(({ g }: any, fn: any) => ({
          x: related(g, 'notes' as never, ((list: any) => list.select(() => ({ n: fn.count() }))) as never),
        })),
      ).toThrow(
        'related("notes") loads rows and computes nothing from many: count them with countOf(), or read a query that aggregates with one() or many().',
      );
      expect(() =>
        untyped.from({ g: 'kin_groups' }).select(({ g }: any, fn: any) => ({
          x: related(g, 'notes' as never, ((list: any) => list.orderBy(() => fn.count())) as never),
        })),
      ).toThrow('related("notes") loads rows and computes nothing from many');
      await refuses(
        untyped.from({ g: 'kin_groups' }).select(({ g }: any, fn: any) => ({
          x: countOf(g, 'notes' as never, ((list: any) => list.where(() => fn.count().gt(1))) as never),
        })),
        'count() is computed from the rows that where(), on and groupBy() choose',
      );
    });

    it('a source of another callback', async () => {
      let leaked: any;

      groups().select(({ g }) => ({ x: related(g, 'notes', (list) => list.where((n) => ((leaked = n), n.done))) }));
      await refuses(
        untyped.from('kin_groups').where(() => leaked.done),
        'The column "notes.done" belongs to a source that is not part of this query',
      );
      await refuses(
        untyped.from('kin_groups').where(() => has(leaked, 'replies' as never)),
        'The column "notes" belongs to a source that is not part of this query',
      );
      let other: any;

      users().select(({ u }) => ({ id: ((other = u), u.id) }));
      await refuses(
        untyped.from('kin_groups').where(() => has(other, 'notes' as never)),
        'The column "twin_users.id" belongs to a source that is not part of this query',
      );
    });
  });
});

describe.each(drivers)('a column of a type the builder does not know, on %s', (driver) => {
  /** By driver: what each column is, and what it holds. */
  const COLUMNS: Record<(typeof drivers)[number], [name: string, type: string, value: string][]> = {
    sqlite: [
      ['mood', 'mood', "'calm'"],
      ['loose', 'numeric', '2.5'],
      ['many', 'numeric', '9007199254740991'],
      ['blob', 'thing', "x'00ff'"],
    ],
    pgsql: [
      ['mood', 'moods', "'calm'"],
      ['address', 'inet', "'10.0.0.1/8'"],
      ['loose', 'numeric', '2.50'],
      ['few', 'real', '1.1'],
      ['at', 'time', "'03:04:05.250'"],
      ['words', 'text[]', "'{a,b}'"],
    ],
    mysql: [
      ['mood', "enum('calm', 'loud')", "'calm'"],
      ['tags', "set('a', 'b')", "'a,b'"],
      ['at', 'time(3)', "'03:04:05.250'"],
      ['year', 'year', '2026'],
      ['few', 'float', '1.1'],
    ],
  };

  it('comes out of a relation as at the top level', async () => {
    const { connections, close } = await freshConnections(driver, { managed: false });

    try {
      const theirs: Kysely<any> = connections.get();
      const columns = COLUMNS[driver];

      if (driver === 'pgsql') await kyselySql.raw("create type moods as enum ('calm', 'loud')").execute(theirs);
      await kyselySql
        .raw(`create table odd (id integer primary key, ${columns.map(([name, type]) => `${name} ${type}`).join(', ')})`)
        .execute(theirs);
      await kyselySql.raw(`insert into odd values (1, ${columns.map(([, , value]) => value).join(', ')})`).execute(theirs);
      await kyselySql.raw(`insert into odd (id) values (2)`).execute(theirs);
      const ours = readsOn<any>(() => theirs) as any;
      const top = await ours
        .from('odd')
        .orderBy((o: any) => o.id)
        .rows();

      expect(top).toHaveLength(2);
      expect(Object.values(top[0])).not.toContain(null);
      expect(
        await ours
          .from({ x: 'odd' })
          .select(() => ({
            of: many(
              ours
                .from({ o: 'odd' })
                .orderBy(({ o }: any) => o.id)
                .select(({ o }: any) => all(o as never)),
            ),
          }))
          .limit(1)
          .rows(),
      ).toEqual([{ of: top }]);
    } finally {
      await close();
    }
  });
});

describe.each(drivers)('a primary key of a type the builder does not know, on %s', (driver) => {
  // No order was asked for, so the column the added one cannot compare is left out of it.
  it('loads the rows of a relation all the same, ordered by the rest of the key', async () => {
    const { connections, close } = await freshConnections(driver, { managed: false });

    try {
      const theirs: Kysely<any> = connections.get();
      const run = (text: string) => kyselySql.raw(text).execute(theirs);
      const mood = { sqlite: 'mood', pgsql: 'mood', mysql: "enum('calm', 'loud')" }[driver];

      if (driver === 'pgsql') await run("create type mood as enum ('calm', 'loud')");
      await run('create table owners (id integer primary key)');
      await run(
        `create table owner_moods (owner_id integer not null, mood ${mood} not null, primary key (owner_id, mood), foreign key (owner_id) references owners (id))`,
      );
      await run('insert into owners values (1)');
      await run("insert into owner_moods values (1, 'calm'), (1, 'loud')");
      const ours = readsOn<any>(() => theirs) as any;

      expect(
        await ours
          .from('owners')
          .select((o: any) => ({ of: related(o, 'owner_moods' as never) }))
          .rows(),
      ).toEqual([
        {
          of: expect.arrayContaining([
            { owner_id: 1, mood: 'calm' },
            { owner_id: 1, mood: 'loud' },
          ]),
        },
      ]);
    } finally {
      await close();
    }
  });
});

describe.each(drivers)('relations of tables Marmeon did not make, on %s', (driver) => {
  let connections: Connections;
  let close: () => Promise<void>;
  let ours: any;
  const long = `post_${'x'.repeat(50)}`;

  beforeAll(async () => {
    ({ connections, close } = await freshConnections(driver, { managed: false }));
    const theirs: Kysely<any> = connections.get();
    const run = (text: string) => kyselySql.raw(text).execute(theirs);
    // MySQL takes 'A' and 'a' for one key, in a foreign key too.
    const key = driver === 'mysql' ? 'varchar(10) character set utf8mb4 collate utf8mb4_0900_ai_ci' : 'varchar(10)';
    const mood = { sqlite: 'mood', pgsql: 'mood', mysql: "enum('calm', 'loud')" }[driver];

    if (driver === 'pgsql') await run("create type mood as enum ('calm', 'loud')");
    await run(`create table posts (id ${key} primary key)`);
    await run(`create table tags (id ${key} primary key)`);
    await run(
      `create table post_tag (post_id ${key} not null, tag_id ${key} not null, primary key (post_id, tag_id), foreign key (post_id) references posts (id), foreign key (tag_id) references tags (id))`,
    );
    await run(
      `create table ${long} (id integer primary key, post_id ${key} not null, mood ${mood}, foreign key (post_id) references posts (id))`,
    );
    if (driver === 'mysql')
      await run(
        `create table tasks (id integer primary key, post_id ${key} not null, priority enum('low', 'medium', 'high') not null, seen timestamp(3) null, foreign key (post_id) references posts (id))`,
      );
    await run("insert into posts values ('p'), ('q')");
    if (driver === 'mysql')
      await run(
        "insert into tasks values (1, 'p', 'high', '2026-01-02 03:04:05.678'), (2, 'p', 'low', null), (3, 'p', 'medium', null)",
      );
    await run("insert into tags values ('a'), ('b')");
    const pairs = driver === 'mysql' ? "('p', 'a'), ('p', 'B'), ('Q', 'a')" : "('p', 'a')";

    await run(`insert into post_tag values ${pairs}`);
    await run(`insert into ${long} values (1, 'p', 'calm'), (2, 'p', null)`);
    ours = readsOn<any>(() => theirs);
  });
  afterAll(() => close());

  it('links keys of text letter for letter through a pivot', async () => {
    const rows = await ours
      .from('posts')
      .orderBy((p: any) => p.id)
      .select((p: any) => ({
        tags: related(p, 'tags' as never),
        n: countOf(p, 'tags' as never),
        any: has(p, 'tags' as never),
      }))
      .rows();

    expect(rows).toEqual([
      { tags: [{ id: 'a' }], n: 1, any: true },
      { tags: [], n: 0, any: false },
    ]);
  });

  it.runIf(driver === 'mysql')('sorts by SQL of an enum column in the order of the enum, under a limit too', async () => {
    const sorted = (limit?: number) =>
      ours
        .from('posts')
        .where((p: any) => p.id.eq('p'))
        .select((p: any) => ({
          of: related(
            p,
            'tasks' as never,
            ((list: any) => {
              const all_ = list.orderBy((t: any) => sql`${t.priority}`).select((t: any) => ({ priority: t.priority }));

              return limit === undefined ? all_ : all_.limit(limit);
            }) as never,
          ),
        }))
        .rows();
    const priorities = (...of: string[]) => [{ of: of.map((priority) => ({ priority })) }];

    expect(await sorted()).toEqual(priorities('low', 'medium', 'high'));
    expect(await sorted(2)).toEqual(priorities('low', 'medium'));
  });

  it.runIf(driver === 'mysql')('gives a timestamp that SQL of the app reads as it does at the top level', async () => {
    const seen = () =>
      ours
        .from({ t: 'tasks' })
        .where(({ t }: any) => t.id.eq(1))
        .select(({ t }: any) => ({ seen: sql`${t.seen}` }));
    const top = await seen().rows();

    expect(top[0].seen).toMatch(/^2026-01-0\dT\d\d:\d\d:05\.678Z$/);
    expect(
      await ours
        .from('posts')
        .where((p: any) => p.id.eq('p'))
        .select(() => ({ of: many(seen()) }))
        .rows(),
    ).toEqual([{ of: top }]);
  });

  it('reads a table of a long name, and asks a column of an unknown type whether it is NULL', async () => {
    const none = (list: any) => list.where((c: any) => c.mood.isNull());
    const rows = await ours
      .from('posts')
      .orderBy((p: any) => p.id)
      .select((p: any) => ({
        of: related(p, long as never, ((list: any) => none(list).select((c: any) => ({ id: c.id }))) as never),
        n: countOf(p, long as never, none as never),
        any: has(p, long as never, none as never),
        many: many(
          ours
            .from({ c: long })
            .where(({ c }: any) => and(c.post_id.eq(p.id), c.mood.isNull()))
            .select(({ c }: any) => ({ id: c.id })),
        ),
        one: one(
          ours
            .from({ c: long })
            .where(({ c }: any) => and(c.post_id.eq(p.id), c.mood.isNull()))
            .select(({ c }: any) => ({ id: c.id })),
        ),
      }))
      .rows();

    expect(rows).toEqual([
      { of: [{ id: 2 }], n: 1, any: true, many: [{ id: 2 }], one: { id: 2 } },
      { of: [], n: 0, any: false, many: [], one: null },
    ]);
  });
});

// SQLite takes a foreign key between any two columns, and compares them by the types and collations of the two.
describe('keys as SQLite compares them', () => {
  /** An unmanaged SQLite database of these statements, and the builder over it. */
  async function made(statements: readonly string[], use: (ours: any) => Promise<void>): Promise<void> {
    const { connections, close } = await freshConnections('sqlite', { managed: false });

    try {
      const theirs: Kysely<any> = connections.get();

      for (const statement of statements) await kyselySql.raw(statement).execute(theirs);
      await use(readsOn<any>(() => theirs));
    } finally {
      await close();
    }
  }

  const told = (ours: any, table: string, name: string) =>
    ours
      .from(table)
      .orderBy((o: any) => o.id)
      .select((o: any) => ({
        of: related(o, name as never),
        n: countOf(o, name as never),
        any: has(o, name as never),
      }))
      .rows();

  it('are compared as the referenced key compares, whatever the collation of the key that references it', async () => {
    await made(
      [
        'create table owners (id text primary key)',
        'create table tags (id text primary key)',
        'create table things (id integer primary key, owner_id text collate nocase references owners (id))',
        'create table owner_tag (owner_id text collate nocase not null references owners (id), tag_id text collate nocase not null references tags (id), primary key (owner_id, tag_id))',
        "insert into owners values ('a'), ('A')",
        "insert into tags values ('a'), ('A'), ('b')",
        "insert into things values (1, 'a'), (2, 'A')",
        "insert into owner_tag values ('a', 'a'), ('A', 'b')",
      ],
      async (ours) => {
        const found = (of: object) => ({ of: [of], n: 1, any: true });

        // 'A' sorts before 'a'.
        expect(await told(ours, 'owners', 'things')).toEqual([found({ id: 2, owner_id: 'A' }), found({ id: 1, owner_id: 'a' })]);
        expect(await told(ours, 'owners', 'tags')).toEqual([found({ id: 'b' }), found({ id: 'a' })]);
      },
    );
  });

  it('are linked where the referenced key is a number, whatever references it, as the foreign key itself does', async () => {
    await made(
      [
        'create table owners (id integer primary key)',
        'create table codes (id text primary key)',
        'create table things (id integer primary key, owner_id text references owners (id))',
        'create table loose (id integer primary key, owner_id references owners (id))',
        'create table tiny (id integer primary key, owner_id tinyint references owners (id))',
        'create table long_coded (id integer primary key, code_id varchar(36) references codes (id))',
        'insert into owners values (5)',
        "insert into codes values ('05')",
        "insert into things values (1, '05'), (2, '5.0'), (3, ' 5')",
        "insert into loose values (1, '05')",
        'insert into tiny values (1, 5)',
        "insert into long_coded values (1, '05')",
      ],
      async (ours) => {
        for (const [table, name, n] of [
          ['owners', 'things', 3],
          ['owners', 'loose', 1],
          ['owners', 'tiny', 1],
          ['codes', 'long_coded', 1],
        ] as const)
          expect(await told(ours, table, name)).toMatchObject([{ n, any: true }]);
      },
    );
  });

  it('are refused where a number references what is none, or a key is declared any', async () => {
    await made(
      [
        'create table codes (id text primary key)',
        'create table tags (id text primary key)',
        'create table numbered (id integer primary key, code_id integer references codes (id))',
        'create table tiny_coded (id integer primary key, code_id tinyint references codes (id))',
        'create table code_tag (code_id integer not null references codes (id), tag_id integer not null references tags (id), primary key (code_id, tag_id))',
        'create table anys (id any primary key)',
        'create table of_any (id integer primary key, any_id text references anys (id))',
        'create table any_coded (id integer primary key, code_id any references codes (id))',
      ],
      async (ours) => {
        const number = (call: string, child: string, referenced: string) =>
          `[marmeon:D29] ${call} joins ${child} to ${referenced} on SQLite, where ${child} is a number by its declared type and ${referenced} is not: ` +
          "'05' and '5.0' there would both find 5, so the join could attach the rows of another owner. Give both columns the same type.";
        const any = (call: string, child: string, referenced: string) =>
          `[marmeon:D29] ${call} joins ${child} to ${referenced} on SQLite, and a key declared any is refused: the type alone does not say whether SQLite keeps its text. Give both columns the same type.`;

        for (const [name, tell] of Object.entries({ related, countOf, has } as Record<string, any>))
          for (const [table, relation, message] of [
            ['codes', 'numbered', number(`${name}("numbered")`, 'numbered.code_id', 'codes.id')],
            ['codes', 'tiny_coded', number(`${name}("tiny_coded")`, 'tiny_coded.code_id', 'codes.id')],
            ['codes', 'tags', number(`${name}("tags")`, 'code_tag.code_id', 'codes.id')],
            ['anys', 'of_any', any(`${name}("of_any")`, 'of_any.any_id', 'anys.id')],
            ['codes', 'any_coded', any(`${name}("any_coded")`, 'any_coded.code_id', 'codes.id')],
          ] as const)
            await expect(
              ours
                .from(table)
                .select((o: any) => ({ x: tell(o, relation) }))
                .rows(),
            ).rejects.toThrow(message);
      },
    );
  });
});

// A table that is not STRICT takes a value of any storage class into a column of any type.
describe('a value of another storage class than its column, on SQLite', () => {
  const COLUMNS = ['integer', 'real', 'decimal(10,2)', 'text', 'uuid', 'boolean', 'timestamp', 'date', 'json', 'blob', 'thing'];
  const VALUES = [
    'null',
    '1',
    '2',
    '9007199254740993',
    '1.5',
    '0.1 + 0.2',
    "'abc'",
    "'2026-01-02T03:04:05.000Z'",
    `'["integer","1"]'`,
    "x'0102'",
    '9e999',
    '-9223372036854775807',
  ];

  it('comes out of a relation as at the top level, or is refused the same way', async () => {
    const { connections, close } = await freshConnections('sqlite', { managed: false });

    try {
      const theirs: Kysely<any> = connections.get();
      const run = (statement: string) => kyselySql.raw(statement).execute(theirs);
      const cells = COLUMNS.flatMap((type, column) => VALUES.map((value) => ({ type, name: `c${column}`, value })));

      await run('create table o (id integer primary key)');
      await run(
        `create table v (id integer primary key, o_id integer references o(id), ${COLUMNS.map((type, column) => `c${column} ${type}`).join(', ')})`,
      );

      // One row for each cell, so a value that is refused takes no other with it.
      for (const [index, { name, value }] of cells.entries()) {
        await run(`insert into o values (${index})`);
        await run(`insert into v (id, o_id, ${name}) values (${index}, ${index}, ${value})`);
      }

      const ours = readsOn<any>(() => theirs) as any;
      const differs: string[] = [];
      const read = async (name: string, rows: () => Promise<any>) => {
        try {
          return { value: (await rows())[name] };
        } catch (error) {
          return { refused: (error as Error).constructor };
        }
      };

      for (const [index, { type, name, value }] of cells.entries()) {
        const row = () =>
          ours
            .from({ w: 'v' })
            .where(({ w }: any) => w.id.eq(index))
            .select(({ w }: any) => all(w));
        const owner = (pick: (o: any) => unknown) =>
          ours
            .from({ o: 'o' })
            .where(({ o }: any) => o.id.eq(index))
            .select(({ o }: any) => ({ of: pick(o) }))
            .rows();
        const top = await read(name, async () => (await row().rows())[0]);
        const inside = {
          related: await read(name, async () => (await owner((o) => related(o, 'v' as never)))[0].of[0]),
          many: await read(name, async () => (await owner(() => many(row())))[0].of[0]),
          one: await read(name, async () => (await owner(() => one(row())))[0].of),
        };

        for (const [by, got] of Object.entries(inside)) {
          if (!isDeepStrictEqual(got, top)) differs.push(`${by}: ${value} in ${type}`);
        }
      }

      expect(differs).toEqual([]);
    } finally {
      await close();
    }
  });
});

describe('rows inside a value, as they arrive', () => {
  const read = (value: unknown, nullable = false, list = true, placed = false) =>
    decoding(
      [
        {
          name: 'of',
          type: {
            class: 'rows',
            rows: { list, placed, outputs: [{ name: 'id', type: { class: 'text' }, nullable: true }] },
          },
          nullable,
        },
      ],
      DIALECTS.mysql,
    ).decode({ of: value });
  const LOST =
    '"of" holds more rows than MySQL puts into one value (max_allowed_packet), so the row cannot be read: load fewer with limit(), select fewer columns, or read them with a query of their own.';

  it('are refused where MySQL gave NULL for a value that is too large, and never read as none', () => {
    expect(read([2, [[['a']], [['b']]]])).toEqual({ of: [{ id: 'a' }, { id: 'b' }] });
    expect(read([0, null])).toEqual({ of: [] });
    expect(read([0, null], false, false)).toEqual({ of: null });
    expect(() => read([2, null])).toThrow(new RangeError(LOST));
    expect(() => read([2, [[['a']], null]])).toThrow(new RangeError(LOST));
    expect(() => read([1, [[null]]])).toThrow(new RangeError(LOST));
    expect(() => read([1, null], false, false)).toThrow(new RangeError(LOST));
    expect(() => read(null)).toThrow(new RangeError(LOST));
    // Read through a join that left its query out.
    expect(read(null, true)).toEqual({ of: null });
  });

  // The JSON functions of MySQL promise no order, also where a small table shows none broken.
  it('are sorted by the place each row says, which stays behind', () => {
    const rows = [[[10, 'c']], [[2, 'b']], [[1, 'a']]];

    expect(read([3, rows], false, true, true)).toEqual({ of: [{ id: 'a' }, { id: 'b' }, { id: 'c' }] });
  });
});
