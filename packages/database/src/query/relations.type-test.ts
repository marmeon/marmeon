// The types of the relations: which names there are, what each gives, and where the result cannot stand.
import type { ModuleTables } from '../index.ts';
import type { Connections } from '../connections.ts';
import type { KinTables } from './__fixtures__/kin.ts';
import { coalesce, sql } from './builder.ts';
import { databaseOf } from './index.ts';
import { all, countOf, has, many, one, related } from './relations.ts';
import type { Expr, Reads, RelatedValue, SelectQuery } from './types.ts';

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
function assert<_T extends true>(): void {}

type RowOf<Q> = Q extends { rows(): Promise<(infer R)[]> } ? R : never;

declare const connections: Connections;
declare const text: string | undefined;
declare const on: boolean;
const db = databaseOf<KinTables>(connections);
const groups = db.from({ g: 'kin_groups' });
const notes = db.from({ n: 'kin_notes' });
const users = db.from({ u: 'twin_users' });

interface Note {
  id: number;
  group_id: number;
  user_id: number | null;
  parent_id: number | null;
  body: string | null;
  rank: number | null;
  done: boolean;
}
interface Group {
  id: number;
  name: string;
  lead_id: number | null;
}

// A list, one row or null, and one row that is always there.
const loaded = groups.select(({ g }) => ({
  notes: related(g, 'notes'),
  led: related(g, 'lead', (lead) => lead.select((u) => ({ id: u.id }))),
}));

assert<Equal<RowOf<typeof loaded>, { notes: Note[]; led: { id: number } | null }>>();
const owned = notes.select(({ n }) => ({ group: related(n, 'group') }));

assert<Equal<RowOf<typeof owned>, { group: Group }>>();
const through = groups.select(({ g }) => ({ names: related(g, 'twin_users', (list) => list.select((u) => ({ name: u.name }))) }));

assert<Equal<RowOf<typeof through>, { names: { name: string }[] }>>();

// What can leave out that one row makes it `null`; an order and other columns cannot.
const left = notes.select(({ n }) => ({
  where: related(n, 'group', (group) => group.where((g) => g.id.gt(1))),
  whereIf: related(n, 'group', (group) => group.whereIf(text, (g, name) => g.name.eq(name))),
  limit: related(n, 'group', (group) => group.limit(1)),
  offset: related(n, 'group', (group) => group.offset(1)),
  order: related(n, 'group', (group) => group.orderBy((g) => g.id)),
  trashed: related(n, 'group', (group) => group.withTrashed()),
  kept: related(n, 'group', (group) => group.where((g) => g.id.gt(1)).select((g) => ({ id: g.id }))),
}));

assert<
  Equal<
    RowOf<typeof left>,
    {
      where: Group | null;
      whereIf: Group | null;
      limit: Group | null;
      offset: Group | null;
      order: Group;
      trashed: Group;
      kept: { id: number } | null;
    }
  >
>();

// Where a join can leave out the row outside, the one row is `null` too, and a list is empty.
const joined = groups
  .leftJoin({ n: 'kin_notes' }, ({ g, n }) => n.group_id.eq(g.id))
  .select(({ n }) => ({
    group: related(n, 'group'),
    replies: related(n, 'replies', (list) => list.select((r) => ({ id: r.id }))),
  }));

assert<Equal<RowOf<typeof joined>, { group: Group | null; replies: { id: number }[] }>>();

// Nested, and through the rows of another query.
const nested = groups.select(({ g }) => ({
  notes: related(g, 'notes', (list) =>
    list.select((n) => ({ by: related(n, 'user', (user) => user.select((u) => ({ at: u.seen_at }))) })),
  ),
}));

assert<Equal<RowOf<typeof nested>, { notes: { by: { at: string | null } | null }[] }>>();
const again = db.from({ s: nested }).select(({ s }) => ({ notes: s.notes }));

assert<Equal<RowOf<typeof again>, RowOf<typeof nested>>>();
const maybe = groups.leftJoin({ s: nested }, ({ g }) => g.id.eq(1)).select(({ s }) => ({ notes: s.notes }));

assert<Equal<RowOf<typeof maybe>, { notes: { by: { at: string | null } | null }[] | null }>>();
nested.asValue() satisfies RelatedValue<{ by: { at: string | null } | null }[] | null>;

// The rows of any query.
const own = groups.select(({ g }) => ({
  all: many(
    db
      .from({ n: 'kin_notes' })
      .where(({ n }) => n.group_id.eq(g.id))
      .select(({ n }) => ({ body: n.body })),
  ),
  last: one(db.from('kin_notes')),
}));

assert<Equal<RowOf<typeof own>, { all: { body: string | null }[]; last: Note | null }>>();
// @ts-expect-error no select() yet
many(db.from({ n: 'kin_notes' }));

// A number and a condition.
groups.select(({ g }) => {
  countOf(g, 'notes') satisfies Expr<number>;
  countOf(g, 'notes', (list) =>
    list
      .where((n) => n.done)
      .whereIf(text, (n, body) => n.body.eq(body))
      .withTrashed(),
  ) satisfies Expr<number>;

  return { id: g.id };
});
groups
  .where(({ g }) => has(g, 'twin_users'))
  .where(({ g }) => countOf(g, 'notes').gt(2))
  .orderBy(({ g }) => countOf(g, 'notes'));

// The names are those of the schema, for the table of the source.
// @ts-expect-error no such relation
groups.select(({ g }) => ({ x: related(g, 'note') }));
// @ts-expect-error a relation of another table
groups.where(({ g }) => has(g, 'replies'));
// @ts-expect-error one row is not counted
notes.select(({ n }) => ({ x: countOf(n, 'group') }));
// @ts-expect-error a query that is read like a table has no relations
db.from({ s: loaded }).select(({ s }) => ({ x: related(s, 'notes') }));
// @ts-expect-error all sources are not one
groups.select((sources) => ({ x: related(sources, 'notes') }));
// @ts-expect-error a table without relations
db.from({ p: 'twin_posts' }).select(({ p }) => ({ x: related(p, 'notes') }));

// A module sees a relation only when it sees each table of it.
interface Owners {
  kin_groups: 'a';
  kin_notes: 'a';
  twin_users: 'b';
  kin_members: 'b';
}
const module = databaseOf<ModuleTables<KinTables, Owners, {}, 'a'>>(connections as never);

module.from({ g: 'kin_groups' }).select(({ g }) => ({ notes: related(g, 'notes') }));
// @ts-expect-error the table of another module
module.from({ g: 'kin_groups' }).select(({ g }) => ({ lead: related(g, 'lead') }));
const without = databaseOf<Omit<KinTables, 'kin_members'>>(connections as never);

// @ts-expect-error the table between is not seen
without.from({ g: 'kin_groups' }).select(({ g }) => ({ users: related(g, 'twin_users') }));

// A secret column is not among the rows, and is neither selected nor asked for in an order.
users.select(({ u }) => ({
  keys: related(u, 'keys', (keys) =>
    keys
      // @ts-expect-error a secret column is not selected
      .select((k) => ({ token: k.token })),
  ),
}));
const keys = users.select(({ u }) => ({ keys: related(u, 'keys') }));

assert<Equal<RowOf<typeof keys>, { keys: { user_id: number; name: string }[] }>>();
// @ts-expect-error an order tells what a secret holds
users.select(({ u }) => ({ keys: related(u, 'keys', (list) => list.orderBy((k) => k.token.reveal())) }));

// `false` adds the condition, so a condition that ignores a switch is refused as in a query.
groups.select(({ g }) => ({
  // @ts-expect-error the condition does not take the switch
  list: related(g, 'notes', (list) => list.whereIf(on, (n) => n.done)),
  taken: related(g, 'notes', (list) => list.whereIf(on, (n, done) => n.done.eq(done))),
}));
// @ts-expect-error nor in a filter
groups.where(({ g }) => has(g, 'notes', (list) => list.whereIf(on, (n) => n.done)));
// @ts-expect-error a filter has no order: a number and a condition know none
groups.where(({ g }) => has(g, 'notes', (list) => list.orderBy((n) => n.id)));
// @ts-expect-error nor a limit
groups.where(({ g }) => has(g, 'notes', (list) => list.limit(1)));

// Rows inside a row are selected and nothing else.
groups.select(({ g }, fn) => {
  const rows = related(g, 'notes');

  // @ts-expect-error not compared
  rows.eq(1);
  // @ts-expect-error not tested for NULL
  rows.isNull();
  // @ts-expect-error not counted
  fn.count(rows);
  // @ts-expect-error no part of your own SQL
  sql`${rows}`;
  // @ts-expect-error no value for coalesce()
  coalesce(rows, []);

  return { rows };
});
// @ts-expect-error not sorted
groups.orderBy(({ g }) => related(g, 'notes'));
// @ts-expect-error no condition
groups.where(({ g }) => related(g, 'notes'));
// @ts-expect-error not grouped
groups.groupBy(({ g }) => related(g, 'notes'));
// @ts-expect-error nor when another query gave them
db.from({ s: loaded }).where(({ s }) => s.notes.isNull());

// Every column of a table, without the secret ones.
const every = groups.select(({ g }) => ({ ...all(g), notes: countOf(g, 'notes') }));

assert<Equal<RowOf<typeof every>, { id: number; name: string; lead_id: number | null; notes: number }>>();
const except = groups.select(({ g }) => all(g, { except: ['lead_id'] }));

assert<Equal<RowOf<typeof except>, { id: number; name: string }>>();
// `undefined` after all() removes the column, in the type too; a flag makes it optional.
const removed = groups.select(({ g }) => ({ ...all(g), name: undefined }));

assert<Equal<RowOf<typeof removed>, { id: number; lead_id: number | null; name?: never }>>();
const flagged = groups.select(({ g }) => ({ ...all(g), name: on ? sql<string>`upper(${g.name})` : undefined }));

assert<Equal<RowOf<typeof flagged>, { id: number; lead_id: number | null; name?: string }>>();
const replaced = notes.select(({ n }) => ({ ...{ own: n.id }, ...all(n, { except: ['user_id'] }), body: coalesce(n.body, '') }));

assert<
  Equal<
    RowOf<typeof replaced>,
    { own: number; id: number; group_id: number; parent_id: number | null; body: string; rank: number | null; done: boolean }
  >
>();
const inside = groups.select(({ g }) => ({
  notes: related(g, 'notes', (list) => list.select((n) => ({ ...all(n), body: undefined }))),
}));

assert<
  Equal<keyof RowOf<typeof inside>['notes'][number], 'id' | 'group_id' | 'user_id' | 'parent_id' | 'body' | 'rank' | 'done'>
>();
// A relation that always has its row stays without `null` only while nothing can leave it out.
notes.select(({ n }) => ({
  group: related(n, 'group', (group) => {
    let kept = group;

    // @ts-expect-error a condition assigned to the same variable would be typed as none
    if (on) kept = group.where((g) => g.id.gt(1));

    return kept;
  }),
}));
notes.select(({ n }) => ({
  group: related(n, 'group', (group) => {
    let kept = group;

    // @ts-expect-error nor a limit
    if (on) kept = group.limit(1);

    return kept;
  }),
}));
groups.select(({ g }) => ({
  // @ts-expect-error two returns give two rows
  x: related(g, 'notes', (list) => (on ? list.select((n) => ({ id: n.id })) : list.select((n) => ({ body: n.body })))),
}));
// On a list and on a row that may be absent, `null` changes nothing, so the same variable takes both.
notes.select(({ n }) => ({
  replies: related(n, 'replies', (list) => {
    let kept = list;

    if (on) kept = kept.where((r) => r.done);

    return kept;
  }),
  parent: related(n, 'parent', (parent) => {
    let kept = parent;

    if (on) kept = kept.limit(1);

    return kept;
  }),
}));
users.select(({ u }) => ({
  // @ts-expect-error a relation never holds a secret
  keys: related(u, 'keys', (keys) => keys.select((k) => ({ t: k.token.reveal() }))),
}));
users.select(({ u }) => ({
  // @ts-expect-error nor rows that a secret chose
  keys: related(u, 'keys', (keys) => keys.where((k) => k.token.equalsHash('x'))),
}));
users.select(({ u }) => ({
  // @ts-expect-error also under a switch
  keys: related(u, 'keys', (keys) => keys.whereIf(text, (k, value) => k.token.equalsHash(value))),
}));
const either = notes.select(({ n }) => ({ of: related(n, on ? 'parent' : 'replies') }));

// Each name of a union gives its own form.
assert<Equal<RowOf<typeof either>, { of: Note | Note[] | null }>>();
// @ts-expect-error all() writes over what stands before it, and the query is refused
groups.select(({ g }) => ({ name: undefined, ...all(g) }));
groups.select(({ g }) => ({
  notes: related(g, 'notes', (list) =>
    // @ts-expect-error inside a relation too
    list.select((n) => ({ body: undefined, ...all(n) })),
  ),
}));
const outer = groups.leftJoin({ n: 'kin_keys' }, ({ g, n }) => n.user_id.eq(g.id)).select(({ n }) => ({ ...all(n) }));

assert<Equal<RowOf<typeof outer>, { user_id: number | null; name: string | null }>>();
// @ts-expect-error no such column
groups.select(({ g }) => all(g, { except: ['nam'] }));
// @ts-expect-error a secret column is left out already
users.select(({ u }) => all(u, { except: ['token'] }));
// @ts-expect-error the columns of a query were named in it
db.from({ s: loaded }).select(({ s }) => all(s));

// A helper takes a query with relations as it takes any.
const first = <Row>(query: SelectQuery<Row>) => query.first();

void (first(nested) satisfies Promise<RowOf<typeof nested> | undefined>);

// A column taken out of all() by hand would be read all the same: run time sees all() as one key.
function omit<T extends object, K extends keyof T>(from: T, ...keys: K[]): Omit<T, K> {
  return Object.fromEntries(Object.entries(from).filter(([key]) => !keys.includes(key as K))) as Omit<T, K>;
}

// @ts-expect-error taken out by a rest
groups.select(({ g }) => {
  const { name: _, ...rest } = { ...all(g), n: g.id };

  return rest;
});
// @ts-expect-error of all() itself, which throws when it runs
groups.select(({ g }) => {
  const { name: _, ...rest } = all(g);

  return rest;
});
// @ts-expect-error by a helper
groups.select(({ g }) => omit({ ...all(g), n: g.id }, 'name'));
const pairs = groups.leftJoin({ n: 'kin_notes' }, ({ g, n }) => n.group_id.eq(g.id));

// @ts-expect-error of the second table
pairs.select(({ g, n }) => omit({ ...all(g), ...all(n) }, 'body'));
// @ts-expect-error of the first one
pairs.select(({ g, n }) => omit({ ...all(g), ...all(n) }, 'name'));
// @ts-expect-error beside a column that `except` leaves out
groups.select(({ g }) => omit({ ...all(g, { except: ['lead_id'] }) }, 'name'));
// @ts-expect-error in the query over one table too
db.from('kin_groups').select((g) => omit({ ...all(g) }, 'name'));
groups.select(({ g }) => ({
  notes: related(g, 'notes', (list) =>
    // @ts-expect-error in a relation too
    list.select((n) => omit({ ...all(n) }, 'body')),
  ),
}));

// What leaves a column out as it should, and what only looks like it.
groups.select(({ g }) => ({ ...all(g, { except: ['name'] }), n: g.id }));
groups.select(({ g }) => ({ ...all(g, { except: ['name'] }), name: g.id }));
groups.select(({ g }) => ({ ...all(g), name: undefined }));
groups.select(({ g }) => ({ ...all(g), name: on ? g.name : undefined }));
groups.select(({ g }) => omit({ ...all(g), n: g.id }, 'n'));
groups.select(({ g }) => ({ ...omit({ ...all(g) }, 'name'), name: coalesce(g.name, '') }));
pairs.select(({ g, n }) => ({ ...all(g), ...all(n, { except: ['body'] }) }));
pairs.select(({ g, n }) => ({ ...(on ? all(g) : all(n)), x: g.id }));
groups.select(({ g }) => (on ? { ...all(g), n: g.id } : { id: g.id }));
databaseOf<any>(connections)
  .from('x')
  .select((x) => ({ ...all(x), a: x.b }));
// Generic over the selection and over the schema.
const chosen = <S extends Record<string, Expr<unknown>>>(more: S): SelectQuery<unknown, S> =>
  db.from('kin_groups').select(() => more);
const beside = <S extends Record<string, Expr<unknown>>>(more: S) => groups.select(({ g }) => ({ ...all(g), ...more }));
const whole = <DB extends Pick<KinTables, 'kin_groups'>>(reads: Reads<DB>) =>
  reads.from('kin_groups').select((g) => ({ ...all(g), n: sql<number>`1` }));

void [chosen, beside, whole];
