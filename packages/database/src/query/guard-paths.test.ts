import type { Kysely } from 'kysely';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { appOf, drivers, freshConnections } from '../__fixtures__/databases.ts';
import type { Connections, QueryEvent } from '../connections.ts';
import { Migrator } from '../migrations/migrator.ts';
import { workspaceTempDir } from '../../../../scripts/test/temp-dir.js';
import { kinMigrations } from './__fixtures__/kin.ts';
import { checkColumn, below, mayStand, type ExpressionKind, type Naming, type Position } from './guard.ts';
import {
  aggregate,
  coalesce,
  column,
  combined,
  compare,
  constantOf,
  contains,
  cteNode,
  cteSource,
  derived,
  equalsHash,
  exists,
  inList,
  inQuery,
  join,
  logic,
  not,
  nullCheck,
  order,
  output,
  param,
  relatedSource,
  relation,
  revealed,
  rowsOf,
  select,
  selfNode,
  source,
  sqlPiece,
  type ExpressionNode,
  type RelationNode,
  type SelectNode,
  type SetOperator,
  type Source,
} from './nodes.ts';
import { render, renderWrite } from './render.ts';
import { runStatement } from './statement.ts';
import { onConflict } from './upsert.ts';
import { assign, insert, remove, update, type AssignNode, type InsertNode, type WriteNode } from './write-nodes.ts';

// Every way to put a secret column into a tree, one level and two levels down. The cases on Postgres and MySQL run in
// `pnpm test:pgsql` and `pnpm test:mysql`, which set MARMEON_TEST_PGSQL_URL and MARMEON_TEST_MYSQL_URL.

const HASH = 'ab'.repeat(32);

// One source for every tree: the nodes of a column name it by identity. Without a name of its own, as a write takes it.
const u = source('twin_users', 'twin_users', false);
// The row an insert could not write.
const fresh = source('twin_users', 'excluded', true);
let aliases = 0;

const of = (from: Source) => nullCheck(true, column(from, 'id'));

/** A select of its own, used as a value. */
function nested(over: (from: Source) => Partial<SelectNode>): SelectNode {
  const from = source('twin_posts', `v${aliases++}`, true);

  return select({ from, columns: [output('id', column(from, 'id'))], ...over(from) });
}

/** The notes of `u`, with a condition, an order or a selection of its own. */
function notes(kind: RelationNode['kind'], over: Partial<SelectNode>): ExpressionNode {
  const from = relatedSource('notes');

  return relation(kind, u, 'notes', false, select({ from, ...over }));
}

type Compares = 'order' | 'group' | 'distinct' | 'set' | 'recursion' | 'aggregate' | 'relation';
/** What a wrapper takes and gives: the types have to fit, so that no tree is refused for its types. */
type Type = 'text' | 'boolean' | 'number' | 'rows';
interface Wrapper {
  takes: Type | 'any';
  /** `same`: what it is given. */
  /** `any`: SQL of the app, which fits everywhere. */
  gives: Type | 'same' | 'any';
  /** The part stands where a comparison of the rows would tell a secret, or in a relation. */
  compares?: Compares;
  make(part: ExpressionNode, boolean: boolean): ExpressionNode;
}

const counted = compare('gt', aggregate('count'), param(0));

/** One column of a query that is read like a table. */
function overDerived(query: SelectNode, name: string): SelectNode {
  const from = derived(query, `d${aliases++}`);

  return select({ from, columns: [output(name, column(from, name))] });
}

/** The part in one of two queries put together; the other one has NULL there. */
function together(operator: SetOperator, side: 'left' | 'right', part: ExpressionNode): SelectNode {
  const [own, other] = [part, constantOf(null)].map((x) => nested(() => ({ columns: [output('x', x)] }))) as [
    SelectNode,
    SelectNode,
  ];

  return select({ from: side === 'left' ? combined(operator, own, other) : combined(operator, other, own) });
}

const value = (boolean: boolean) => param(boolean ? true : 'a');

/** A select that has the sources of the leaves for its own: a query with a name sees none around it. */
const standing = (over: Partial<SelectNode>) =>
  select({ from: u, joins: [join('inner', fresh, of(fresh))], columns: [output('id', column(u, 'id'))], ...over });

/** The keys of a query with a name, which gives more than them. */
function named(query: SelectNode): SelectNode {
  const cte = cteNode('kept', query);
  const from = cteSource(cte, `k${aliases++}`);

  return select({ ctes: [cte], from, columns: [output('id', column(from, 'id'))] });
}

/** The keys of a recursion, whose two queries give what `over` adds to them. */
function recursion(start: Partial<SelectNode>, x: ExpressionNode, next: (from: Source) => Partial<SelectNode>): SelectNode {
  const self = selfNode('kept');
  const from = cteSource(self, `r${aliases++}`);
  const cte = cteNode('kept', standing({ columns: [output('id', column(u, 'id')), output('x', x)], ...start }), {
    self,
    next: standing({
      from,
      joins: [u, fresh].map((source) => join('inner', source, of(source))),
      columns: [output('id', column(from, 'id')), output('x', column(from, 'x'))],
      ...next(from),
    }),
    maxDepth: 2,
  });
  const read = cteSource(cte, `k${aliases++}`);

  return select({ ctes: [cte], from: read, columns: [output('id', column(read, 'id'))] });
}

/**
 * Keyed by the kind, so that a new kind of expression is not left out. A column and the two that ask for one are leaves. The two keys
 * of a relation are columns that the schema names, and `all` stands for columns before the text is written.
 */
const BY_KIND = {
  column: {},
  revealed: {},
  'equals-hash': {},
  key: {},
  constant: {},
  all: {},
  alive: {},
  related: {
    'related output': {
      takes: 'any',
      gives: 'rows',
      compares: 'relation',
      make: (x) => notes('related', { columns: [output('x', x)] }),
    },
    'related where': { takes: 'boolean', gives: 'rows', compares: 'relation', make: (x) => notes('related', { where: x }) },
    'related order': {
      takes: 'any',
      gives: 'rows',
      compares: 'relation',
      make: (x) => notes('related', { order: [order(x, 'desc')], limit: 1 }),
    },
  },
  rows: {
    'many output': {
      takes: 'any',
      gives: 'rows',
      compares: 'relation',
      make: (x) =>
        rowsOf(
          true,
          nested(() => ({ columns: [output('x', x)] })),
        ),
    },
    'one where': {
      takes: 'boolean',
      gives: 'rows',
      compares: 'relation',
      make: (x) =>
        rowsOf(
          false,
          nested(() => ({ where: x })),
        ),
    },
  },
  'count-of': {
    'countOf where': { takes: 'boolean', gives: 'number', make: (x) => notes('count-of', { where: x }) },
  },
  has: {
    'has where': { takes: 'boolean', gives: 'boolean', make: (x) => notes('has', { where: x }) },
  },
  compare: {
    'compare left': { takes: 'any', gives: 'boolean', make: (x, b) => compare('eq', x, value(b)) },
    'compare right': { takes: 'any', gives: 'boolean', make: (x, b) => compare('lt', column(u, b ? 'active' : 'name'), x) },
  },
  logic: {
    logic: { takes: 'boolean', gives: 'boolean', make: (x) => logic('or', [nullCheck(true, column(u, 'id')), x]) },
  },
  'null-check': {
    'null-check': { takes: 'any', gives: 'boolean', make: (x) => nullCheck(false, x) },
  },
  in: {
    in: { takes: 'any', gives: 'boolean', make: (x, b) => inList(false, x, [value(b)]) },
    'in []': { takes: 'any', gives: 'boolean', make: (x) => inList(false, x, []) },
  },
  contains: {
    "contains 'É'": { takes: 'text', gives: 'boolean', make: (x) => contains(x, 'É') },
    "contains ''": { takes: 'text', gives: 'boolean', make: (x) => contains(x, '') },
  },
  not: {
    not: { takes: 'boolean', gives: 'boolean', make: (x) => not(x) },
  },
  coalesce: {
    'coalesce of': { takes: 'any', gives: 'same', make: (x, b) => coalesce(x, value(b)) },
    'coalesce fallback': { takes: 'any', gives: 'same', make: (x, b) => coalesce(column(u, b ? 'active' : 'name'), x) },
  },
  sql: {
    sql: { takes: 'any', gives: 'any', make: (x) => sqlPiece(['', ' is null'], [nullCheck(true, x)]) },
    // The query stands where the piece does: what compares rows outside holds inside it.
    'sql around a query': {
      takes: 'any',
      gives: 'any',
      make: (x) => sqlPiece(['exists ', ''], [nested(() => ({ columns: [output('x', x)] }))]),
    },
  },
  exists: {
    'exists output': { takes: 'any', gives: 'boolean', make: (x) => exists(nested(() => ({ columns: [output('x', x)] }))) },
    'exists where': { takes: 'boolean', gives: 'boolean', make: (x) => exists(nested(() => ({ where: x }))) },
  },
  'in-query': {
    'in-query left': {
      takes: 'text',
      gives: 'boolean',
      make: (x) =>
        inQuery(
          x,
          nested((from) => ({ columns: [output('x', column(from, 'title'))] })),
        ),
    },
    'in-query output': {
      takes: 'text',
      gives: 'boolean',
      make: (x) =>
        inQuery(
          column(u, 'name'),
          nested(() => ({ columns: [output('x', x)] })),
        ),
    },
  },
  aggregate: {
    // In a select of its own, beside a column of it: an aggregate of outer columns alone is refused.
    'aggregate count': {
      takes: 'any',
      gives: 'number',
      compares: 'aggregate',
      make: (x) =>
        nested((from) => ({ columns: [output('n', aggregate('count', logic('and', [nullCheck(true, x), of(from)])))] })),
    },
    'aggregate max': {
      takes: 'text',
      gives: 'text',
      compares: 'aggregate',
      make: (x) => nested((from) => ({ columns: [output('n', aggregate('max', coalesce(column(from, 'title'), x)))] })),
    },
  },
  select: {
    'select group': {
      takes: 'any',
      gives: 'number',
      compares: 'group',
      make: (x) => nested(() => ({ columns: [output('n', aggregate('count'))], group: [nullCheck(true, x)] })),
    },
    'select having': {
      takes: 'boolean',
      gives: 'number',
      make: (x) => nested(() => ({ columns: [output('n', aggregate('count'))], having: logic('or', [counted, x]) })),
    },
    'select distinct': {
      takes: 'any',
      gives: 'same',
      compares: 'distinct',
      make: (x) => nested(() => ({ distinct: true, columns: [output('x', x)] })),
    },
    'derived where': {
      takes: 'boolean',
      gives: 'number',
      make: (x) =>
        overDerived(
          nested(() => ({ where: x })),
          'id',
        ),
    },
    'derived output': {
      takes: 'any',
      gives: 'number',
      make: (x) =>
        overDerived(
          nested((from) => ({ columns: [output('id', column(from, 'id')), output('x', x)] })),
          'id',
        ),
    },
    'select output': { takes: 'any', gives: 'same', make: (x) => nested(() => ({ columns: [output('x', x)] })) },
    'union output': { takes: 'any', gives: 'same', compares: 'set', make: (x) => together('union', 'left', x) },
    'intersect output': { takes: 'any', gives: 'same', compares: 'set', make: (x) => together('intersect', 'right', x) },
    'except output': { takes: 'any', gives: 'same', compares: 'set', make: (x) => together('except', 'right', x) },
    'unionAll output': { takes: 'any', gives: 'same', make: (x) => together('unionAll', 'right', x) },
    'unionAll output under union': {
      takes: 'any',
      gives: 'same',
      compares: 'set',
      make: (x) =>
        select({ from: combined('union', together('unionAll', 'right', x), together('unionAll', 'left', constantOf(null))) }),
    },
    'right nested unionAll output under union': {
      takes: 'any',
      gives: 'same',
      compares: 'set',
      make: (x) =>
        select({
          from: combined(
            'union',
            nested(() => ({ columns: [output('x', constantOf(null))] })),
            together('unionAll', 'left', x),
          ),
        }),
    },
    'limited unionAll output under except': {
      takes: 'any',
      gives: 'same',
      compares: 'set',
      make: (x) =>
        select({
          from: combined(
            'except',
            nested(() => ({ columns: [output('x', constantOf(null))] })),
            select({ from: together('unionAll', 'left', x).from, limit: 1 }),
          ),
        }),
    },
    'cte output': {
      takes: 'any',
      gives: 'number',
      make: (x) => named(standing({ columns: [output('id', column(u, 'id')), output('x', x)] })),
    },
    'cte where': { takes: 'boolean', gives: 'number', make: (x) => named(standing({ where: x })) },
    'recursion start': {
      takes: 'any',
      gives: 'number',
      compares: 'recursion',
      make: (x) => recursion({}, x, () => ({})),
    },
    'recursion next': {
      takes: 'any',
      gives: 'number',
      compares: 'recursion',
      make: (x, b) =>
        recursion({}, constantOf(b ? true : 'a'), (from) => ({ columns: [output('id', column(from, 'id')), output('x', x)] })),
    },
    'recursion start where': {
      takes: 'boolean',
      gives: 'number',
      make: (x) => recursion({ where: x }, constantOf('a'), () => ({})),
    },
    'recursion next where': {
      takes: 'boolean',
      gives: 'number',
      make: (x) => recursion({}, constantOf('a'), () => ({ where: x })),
    },
    'union where': {
      takes: 'boolean',
      gives: 'number',
      make: (x) =>
        select({
          from: combined(
            'union',
            nested((from) => ({ columns: [output('id', column(from, 'id'))] })),
            nested(() => ({ where: x })),
          ),
        }),
    },
    'select where': { takes: 'boolean', gives: 'number', make: (x) => nested(() => ({ where: x })) },
    'select on': {
      takes: 'boolean',
      gives: 'number',
      make: (x) => nested(() => ({ joins: [join('inner', source('twin_posts', `j${aliases++}`, true), x)] })),
    },
    'select order': {
      takes: 'any',
      gives: 'number',
      compares: 'order',
      make: (x) => nested(() => ({ order: [order(x, 'asc')] })),
    },
  },
} satisfies Record<ExpressionKind, Record<string, Wrapper>>;
const WRAPPERS: [string, Wrapper][] = Object.values(BY_KIND).flatMap((of) => Object.entries(of) as [string, Wrapper][]);

const COMPARES = new Map(WRAPPERS.flatMap(([name, { compares }]) => (compares ? [[name, compares] as const] : [])));

/** What goes around a number without a parameter of another type. */
const OVER_A_NUMBER = [
  'null-check',
  'in []',
  'sql',
  'exists output',
  'aggregate count',
  'select output',
  'select order',
  'select group',
  'select distinct',
  'derived output',
  'cte output',
  'recursion start',
  'union output',
  'unionAll output',
];
/** Rows inside a row are selected, and nothing else. */
const OVER_ROWS = ['select output', 'exists output', 'derived output', 'cte output', 'related output', 'many output'];
/** What holds no value: the groups are of columns alone, so the control has nothing else to render there. */
const GROUPS_ONLY = ['null-check', 'coalesce fallback', 'sql'];
const fits = (name: string, wrapper: Wrapper, part: Type) =>
  part === 'rows'
    ? OVER_ROWS.includes(name)
    : part === 'number'
      ? OVER_A_NUMBER.includes(name)
      : wrapper.takes === 'any' || wrapper.takes === part;

type Place =
  | 'output'
  | 'where'
  | 'on'
  | 'order'
  | 'into a secret column'
  | 'into a plain column'
  | 'where of a write'
  | 'from the new row into a secret column'
  | 'from the new row into a plain column';
/** Text whatever stands in it: the column has to take it. */
const written = (x: ExpressionNode) => sqlPiece(['case when ', " is null then 'a' else 'b' end"], [x]);
const changed = (over: Partial<Parameters<typeof update>[0]>) =>
  update({
    table: u,
    set: [assign('name', param('a'))],
    where: undefined,
    all: true,
    omitted: [],
    returning: undefined,
    ...over,
  });
/** An insert of one row, and what the row that is there gets instead. */
const upserted = (set: AssignNode[], over: Partial<Parameters<typeof onConflict>[1]> = {}): InsertNode =>
  onConflict(
    insert({
      table: u,
      rows: [[assign('id', param(1)), assign('name', param('a')), assign('token', param('b'))]],
      part: false,
      omitted: [],
      returning: undefined,
    }),
    { columns: ['id'], set, omitted: [], excluded: fresh, ...over },
  );
const PLACES: Record<Place, (x: ExpressionNode) => SelectNode | WriteNode> = {
  output: (x) => select({ from: u, columns: [output('x', x)] }),
  where: (x) => select({ from: u, columns: [output('x', column(u, 'id'))], where: nullCheck(true, x) }),
  on: (x) =>
    select({
      from: u,
      columns: [output('x', column(u, 'id'))],
      joins: [join('left', source('twin_posts', 'p', true), nullCheck(true, x))],
    }),
  order: (x) => select({ from: u, columns: [output('x', column(u, 'id'))], order: [order(x, 'desc')] }),
  'into a secret column': (x) => changed({ set: [assign('token', written(x))] }),
  'into a plain column': (x) => changed({ set: [assign('name', written(x))] }),
  'where of a write': (x) =>
    changed({ where: logic('and', [compare('gt', column(u, 'id'), param(0)), nullCheck(true, x)]), all: false }),
  'from the new row into a secret column': (x) => upserted([assign('token', written(x))]),
  'from the new row into a plain column': (x) => upserted([assign('name', written(x))]),
};

/** Whose secret it is. */
const ofPlace = (place: Place): Source => (place.startsWith('from the new row') ? fresh : u);

type Leaf = 'naked' | 'revealed' | 'equals-hash' | 'plain';
const LEAVES: Record<Leaf, { type: Type; make(from?: Source): ExpressionNode }> = {
  naked: { type: 'text', make: (from = u) => column(from, 'token') },
  revealed: { type: 'text', make: (from = u) => revealed(column(from, 'token')) },
  'equals-hash': { type: 'boolean', make: (from = u) => equalsHash(column(from, 'token'), param(HASH)) },
  // The control: the same tree has to render, so that no tree is refused for another reason.
  plain: { type: 'text', make: (from = u) => column(from, 'name') },
};

const NOT_SENT = 'The query was not sent.';
const SELECTED = `this query selects it without asking. Read it with reveal() where its value is needed, or compare a hash with equalsHash(). ${NOT_SENT}`;
const CONDITION = `this query has a condition on it without asking. Compare a hash with equalsHash(), or ask for the column with reveal(). ${NOT_SENT}`;
const SET = `union(), intersect() and except() compare every column of their queries. The rows that are left tell which ones hold the same secret, so reveal() and equalsHash() are refused here too: select the column with reveal() and put the rows together with unionAll(), and compare in your code. ${NOT_SENT}`;
const RECURSION = `recursiveCte() compares every column with the rows before. The rows that are left tell which ones hold the same secret, so a recursion never gives one, and reveal() and equalsHash() are refused in what it selects: read the secret with a query of its own, by the keys the recursion gives. ${NOT_SENT}`;
const GROUPED = `this query groups by it or by what is computed from it. The groups tell which rows hold the same secret, so reveal() and equalsHash() are refused here too: select the column with reveal() and group in your code. ${NOT_SENT}`;
const DISTINCT = `distinct() compares what this query selects. The rows that are left tell which ones hold the same secret, so reveal() and equalsHash() are refused here too: select the column with reveal() and without distinct(), and compare in your code. ${NOT_SENT}`;
const AGGREGATED = `an aggregate of this query reads it. What it gives can tell what the secrets of many rows hold, so reveal() and equalsHash() are refused here too: select the column with reveal() and compute in your code. ${NOT_SENT}`;
const SORTED = `this query sorts by it or by what is computed from it. The order of the rows tells what a secret holds, so reveal() and equalsHash() are refused here too: select the column with reveal() and sort in your code. ${NOT_SENT}`;
const INTO_SECRET = `this query writes it into a secret column without asking. Ask for it with reveal(). ${NOT_SENT}`;
const INTO_PLAIN = `this query writes it, or what it decides, into a column that is not secret, which everyone who reads that one could see. A secret goes only into a secret column. ${NOT_SENT}`;
const WRITTEN = `A value of doUpdate() reads "twin_users", the table it writes to, in a query. MySQL takes no such query: read the value first. ${NOT_SENT}`;
const NAKED = '[marmeon:D9] twin_users.token is a secret column, and ';

/** Where the column of a refused tree stands. */
type Stands = 'output' | 'condition' | 'assign-secret' | 'assign-plain' | Compares;
const RELATED = `a relation, as related(), many() and one() give it, never holds a secret, nor rows that a secret chose or sorted. reveal() and equalsHash() are refused there too: read the column with a query of its own. ${NOT_SENT}`;
/** What a place that compares the rows says to each way to name the column. */
const compared = (why: string, what = 'twin_users.token') => ({
  naked: NAKED + why,
  revealed: `[marmeon:D9] ${what} is asked for with reveal(), and ${why}`,
  'equals-hash': `[marmeon:D9] ${what} is asked for with equalsHash(), and ${why}`,
});
/** What reading a query with a name says to each way it asked for a secret. */
const asked = (why: string) => ({
  revealed: `[marmeon:D9] The query "kept" asks for a secret with reveal(), in what it gives or to choose its rows, and ${why}`,
  'equals-hash': `[marmeon:D9] The query "kept" asks for a secret with equalsHash(), in what it gives or to choose its rows, and ${why}`,
});
const REFUSALS: Record<Stands, Partial<Record<Leaf, string>>> = {
  output: { naked: NAKED + SELECTED },
  condition: { naked: NAKED + CONDITION },
  'assign-secret': { naked: NAKED + INTO_SECRET },
  'assign-plain': { naked: NAKED + INTO_PLAIN, revealed: compared(INTO_PLAIN).revealed },
  order: compared(SORTED),
  group: compared(GROUPED),
  distinct: compared(DISTINCT),
  set: compared(SET),
  recursion: compared(RECURSION),
  aggregate: compared(AGGREGATED),
  relation: compared(RELATED),
};
const WHY: Partial<Record<Stands, string>> = {
  'assign-plain': INTO_PLAIN,
  order: SORTED,
  group: GROUPED,
  distinct: DISTINCT,
  set: SET,
  recursion: RECURSION,
  aggregate: AGGREGATED,
  relation: RELATED,
};

interface Tree {
  path: string;
  place: Place;
  leaf: Leaf;
  /** The names of the wrappers, outermost first. */
  wrappers: readonly string[];
  query(): SelectNode | WriteNode;
}

const COMPARING: readonly Stands[] = ['order', 'group', 'distinct', 'set', 'recursion', 'aggregate', 'relation'];
const CONDITIONS = [
  'union where',
  'select where',
  'select on',
  'select having',
  'exists where',
  'derived where',
  'countOf where',
  'has where',
  'cte where',
  'recursion start where',
  'recursion next where',
];
/** A query with a name is judged by itself, and then what it asked for by where it is read. */
const NAMED = ['cte output', 'cte where', 'recursion start', 'recursion next', 'recursion start where', 'recursion next where'];

const STARTS: Partial<Record<Place, Stands>> = {
  output: 'output',
  order: 'order',
  'into a secret column': 'assign-secret',
  'into a plain column': 'assign-plain',
  'from the new row into a secret column': 'assign-secret',
  'from the new row into a plain column': 'assign-plain',
};

/** The outermost place that compares the rows holds for what is below it; else the innermost condition of a nested select decides. */
function standsAt(start: Stands, wrappers: readonly string[]): Stands {
  let stands = start;

  for (const name of wrappers) {
    if (COMPARING.includes(stands)) continue;
    // A condition decides what is written too.
    stands = COMPARES.get(name) ?? (CONDITIONS.includes(name) && stands !== 'assign-plain' ? 'condition' : stands);
  }

  return stands;
}

/** What refuses the leaf, if anything does. */
function refusalOf({ place, leaf, wrappers }: Pick<Tree, 'place' | 'leaf' | 'wrappers'>): string | undefined {
  const at = wrappers.findLastIndex((name) => NAMED.includes(name));
  const refused = (stands: Stands, texts = REFUSALS[stands]) =>
    leaf === 'naked' || (leaf === 'revealed' && stands === 'assign-plain') || (leaf !== 'plain' && COMPARING.includes(stands))
      ? texts[leaf]
      : undefined;
  const start = STARTS[place] ?? 'condition';

  if (at < 0) return refused(standsAt(start, wrappers));
  const inside = refused(standsAt('output', wrappers.slice(at)));

  if (inside) return inside;
  for (let index = at; index >= 0; index--) {
    if (!NAMED.includes(wrappers[index]!)) continue;
    const from = wrappers.findLastIndex((name, before) => before < index && NAMED.includes(name));
    const stands = standsAt(from < 0 ? start : 'output', wrappers.slice(Math.max(from, 0), index));
    const why = `${WHY[stands]?.slice(0, -NOT_SENT.length)}Where it only chose its rows by the secret, read them with a query of their own first, and pass their keys here. ${NOT_SENT}`;
    const read = refused(stands, asked(why));

    if (read) return read;
  }

  return undefined;
}

function treesOf(place: Place, leaf: Leaf, outer: [string, Wrapper]): Tree[] {
  const { type } = LEAVES[leaf];
  const make = () => LEAVES[leaf].make(ofPlace(place));
  const [outerName, over] = outer;
  const found: Tree[] = [];
  /** The places outside a selection take no rows. */
  const placed = (part: Type) => place === 'output' || (over.gives === 'same' ? part : over.gives) !== 'rows';

  const add = (wrappers: string[], part: () => ExpressionNode) =>
    found.push({
      path: `${place}: ${[...wrappers, leaf].join(' > ')}`,
      place,
      leaf,
      wrappers,
      query: () => PLACES[place](part()),
    });

  if (fits(outerName, over, type) && placed(type)) add([outerName], () => over.make(make(), type === 'boolean'));
  for (const [innerName, under] of WRAPPERS) {
    if (!fits(innerName, under, type)) continue;
    if (leaf === 'plain' && outerName === 'select group' && !GROUPS_ONLY.includes(innerName)) continue;
    // SQL is taken for what stands beside it, so it goes everywhere.
    const between = under.gives === 'same' ? type : under.gives;

    if (between !== 'any' && (!fits(outerName, over, between) || !placed(between))) continue;
    if (between === 'any' && !placed('text')) continue;
    add([outerName, innerName], () => over.make(under.make(make(), type === 'boolean'), between === 'boolean'));
  }

  return found;
}

const places = Object.keys(PLACES) as Place[];
const leaves = Object.keys(LEAVES) as Leaf[];
const bare: Tree[] = places.flatMap((place) =>
  leaves.map((leaf) => ({
    path: `${place}: ${leaf}`,
    place,
    leaf,
    wrappers: [],
    query: () => PLACES[place](LEAVES[leaf].make(ofPlace(place))),
  })),
);
const groups = places.flatMap((place) =>
  leaves.flatMap((leaf) =>
    WRAPPERS.map((outer) => ({ place, leaf, outer: outer[0], trees: treesOf(place, leaf, outer) })).filter(
      (group) => group.trees.length,
    ),
  ),
);

it('generates every tree of one and of two levels', () => {
  expect(WRAPPERS).toHaveLength(49);
  expect(bare.length + groups.reduce((sum, group) => sum + group.trees.length, 0)).toBe(37_584);
});

describe.each(drivers)('a secret column in every part of a tree, on %s', (driver) => {
  let connections: Connections;
  let close: () => Promise<void>;
  let db: Kysely<any>;
  let log: QueryEvent[];
  let stop: () => void;

  beforeAll(async () => {
    ({ connections, close } = await freshConnections(driver));
    const app = appOf(kinMigrations, workspaceTempDir('marmeon-query-guard-paths-'));

    await new Migrator(app, connections).migrate();
    db = connections.get();
  });
  afterAll(() => close());
  beforeEach(() => {
    stop?.();
    log = [];
    stop = connections.onQuery((event) => void log.push(event));
  });

  const run = (query: SelectNode | WriteNode) =>
    query.kind === 'select'
      ? runStatement(db, 'select', (metadata) => render(query, metadata), { of: {} })
      : runStatement(db, 'write', (metadata) => renderWrite(query, metadata), { of: {} });

  async function judge({ path, place, leaf, wrappers, query }: Tree): Promise<void> {
    const refusal = refusalOf({ place, leaf, wrappers });

    // The query with the name reads the written table, which MySQL takes nowhere in an upsert. Which of the two is said first is no matter.
    if (driver === 'mysql' && place.startsWith('from the new row') && wrappers.some((name) => NAMED.includes(name))) {
      log.length = 0;
      const said = await run(query()).then(
        () => 'nothing',
        (error: Error) => error.message,
      );

      expect([refusal, WRITTEN], path).toContain(said);
      expect(log, path).toEqual([]);

      return;
    }

    if (refusal !== undefined) {
      log.length = 0;
      await expect(run(query()), path).rejects.toThrow(new TypeError(refusal));
      expect(log, path).toEqual([]);

      return;
    }

    const tree = query();
    const { secrets, askedSecret } =
      tree.kind === 'select' ? render(tree, connections.metadata()) : renderWrite(tree, connections.metadata());

    expect(askedSecret, path).toBe(leaf !== 'plain');
    // `on` is that of a left join here: a revealed column in it marks every output.
    expect([...secrets], path).toEqual(leaf === 'revealed' && (place === 'output' || place === 'on') ? ['x'] : []);
  }

  it('logs an allowed tree that is run, so an empty log means that nothing was sent', async () => {
    await run(PLACES.where(revealed(column(u, 'token'))));

    expect(log).toHaveLength(1);
  });

  it.each(bare)('$path', judge);

  const UNKNOWN = 'The query holds a part this renderer does not know, so it was not sent.';
  const name = assign('name', param('a'));
  const inserted = (rows: (typeof name)[][]) => insert({ table: u, rows, part: false, omitted: [], returning: undefined });
  const chosen = compare('eq', column(u, 'id'), param(1));
  const MADE_ALWAYS: [string, () => WriteNode][] = [
    ['a written table under another name', () => changed({ table: source('twin_users', 'other', false) })],
    ['a written table that is named', () => changed({ table: source('twin_users', 'twin_users', true) })],
    ['an insert of no row', () => inserted([])],
    ['a row that names a column twice', () => inserted([[name, name]])],
    ['all() beside a condition, of an update', () => changed({ where: chosen, all: true })],
    ['all() beside a condition, of a delete', () => remove({ table: u, where: chosen, all: true, returning: undefined })],
    ['an update of nothing', () => changed({ set: [] })],
    ['an update of a column twice', () => changed({ set: [name, name] })],
    ['a column twice on a conflict', () => upserted([name, name])],
    ['a conflict that sets nothing', () => upserted([])],
    ['a new row of another table', () => upserted([name], { excluded: source('twin_posts', 'excluded', true) })],
    ['a new row under another name', () => upserted([name], { excluded: source('twin_users', 'other', true) })],
    ['a new row that has no name', () => upserted([name], { excluded: source('twin_users', 'excluded', false) })],
  ];
  const MADE_BY_HAND: typeof MADE_ALWAYS = [
    ...MADE_ALWAYS,
    // MySQL refuses any returning() first.
    ...(driver === 'mysql' ? [] : ([['returning() of nothing', () => changed({ returning: [] })]] as typeof MADE_ALWAYS)),
  ];

  it.each(MADE_BY_HAND)('a tree made by hand: %s', async (_, tree) => {
    log.length = 0;
    await expect(run(tree())).rejects.toThrow(new TypeError(UNKNOWN));
    expect(log).toEqual([]);
  });

  // The builder never puts rows of different columns into one statement where a database has no word for a default.
  it.runIf(driver === 'sqlite')('a tree made by hand: rows of different columns in one statement', async () => {
    log.length = 0;
    await expect(run(inserted([[name, assign('id', param(1))], [name]]))).rejects.toThrow(new TypeError(UNKNOWN));
    expect(log).toEqual([]);
  });

  it.runIf(driver === 'pgsql')('a returned name Postgres would cut is refused by the renderer too', async () => {
    const long = 'n'.repeat(64);

    log.length = 0;
    await expect(run(changed({ returning: [output(long, column(u, 'id'))] }))).rejects.toThrow(
      `"${long}" cannot be the name of a selected value`,
    );
    expect(log).toEqual([]);
  });

  it('refuses an aggregate of rows that reveal() chose, sorted by and read like a table', async () => {
    const chosen = (parts: Partial<SelectNode> = {}) => {
      const own = source('twin_users', `c${aliases++}`, true);

      return select({
        from: own,
        where: compare('eq', revealed(column(own, 'token')), param('kept')),
        columns: [output('n', aggregate('count'))],
        ...parts,
      });
    };
    const sorted = chosen({ order: [order(aggregate('count'), 'asc')] });
    const table = derived(chosen(), `d${aliases++}`);
    const read = select({ from: table, columns: [output('x', column(table, 'n'))] });

    log.length = 0;
    await expect(run(sorted)).rejects.toThrow('[marmeon:D9] orderBy() takes an aggregate of rows that a reveal() chose or gave');
    await expect(run(read)).rejects.toThrow('[marmeon:D9]');
    expect(log).toEqual([]);
  });

  // Without a null check around it: only what is a condition can stand so.
  const alone: [string, (x: ExpressionNode) => SelectNode][] = [
    ['where', (x) => select({ from: u, columns: [output('x', column(u, 'id'))], where: x })],
    [
      'one part of an `and` in where',
      (x) =>
        select({ from: u, columns: [output('x', column(u, 'id'))], where: logic('and', [nullCheck(true, column(u, 'id')), x]) }),
    ],
    [
      'on',
      (x) =>
        select({ from: u, columns: [output('x', column(u, 'id'))], joins: [join('left', source('twin_posts', 'p', true), x)] }),
    ],
  ];

  it.each(alone)('a bare condition in %s', async (path, put) => {
    log.length = 0;
    await expect(run(put(LEAVES.naked.make())), path).rejects.toThrow(new TypeError(REFUSALS.condition.naked!));
    expect(log).toEqual([]);

    expect([...render(put(LEAVES['equals-hash'].make()), connections.metadata()).secrets]).toEqual([]);
  });

  it.each(groups)('$place: $outer around $leaf', async ({ trees }) => {
    for (const tree of trees) await judge(tree);
  });
});

describe('the table of what may stand where', () => {
  const PLAIN: ExpressionKind[] = [
    'column',
    'constant',
    'compare',
    'logic',
    'not',
    'null-check',
    'in',
    'in-query',
    'exists',
    'contains',
    'coalesce',
    'aggregate',
    'sql',
    'select',
    'count-of',
    'has',
    'key',
    'related',
    'rows',
    'alive',
  ];
  const ALL: ExpressionKind[] = [...PLAIN, 'revealed', 'equals-hash'];
  // `all` nowhere: it stands for columns, and is replaced by them before anything is written.
  const TABLE = {
    output: ALL,
    condition: ALL,
    order: PLAIN,
    group: PLAIN,
    distinct: PLAIN,
    set: PLAIN,
    recursion: PLAIN,
    aggregate: PLAIN,
    relation: PLAIN,
    'assign-secret': ALL,
    'assign-plain': [...PLAIN, 'equals-hash'],
    target: ['column'],
    lookup: ['column'],
  } satisfies Record<Position, ExpressionKind[]>;

  it('the table is this', () => {
    const found = Object.fromEntries(
      (Object.keys(TABLE) as Position[]).map((position) => [
        position,
        (Object.keys(BY_KIND) as ExpressionKind[]).filter((kind) => mayStand(position, kind)).sort(),
      ]),
    );

    expect(found).toEqual(Object.fromEntries(Object.entries(TABLE).map(([position, kinds]) => [position, [...kinds].sort()])));
  });
});

describe.each(drivers)('the position of a column that is written, on %s', (driver) => {
  let connections: Connections;
  let close: () => Promise<void>;

  beforeAll(async () => {
    ({ connections, close } = await freshConnections(driver));
    const app = appOf(kinMigrations, workspaceTempDir('marmeon-query-guard-positions-'));

    await new Migrator(app, connections).migrate();
    await connections.get<any>().selectFrom('twin_posts').select('id').execute();
  });
  afterAll(() => close());

  const ASKED = {
    revealed: ' is asked for with reveal()',
    'equals-hash': ' is asked for with equalsHash()',
  };

  it('asks for no value, and what compares rows, and a relation, hold for all below them', () => {
    const check = (naming: Naming) => () => checkColumn(connections.metadata(), 'twin_users', 'token', naming, 'target');

    for (const naming of ['revealed', 'equals-hash'] as const)
      expect(check(naming), naming).toThrow(
        new TypeError(`[marmeon:D9] twin_users.token${ASKED[naming]}, and it cannot stand here. ${NOT_SENT}`),
      );
    expect(check('column')).not.toThrow();

    const parts = ['condition', 'order', 'group', 'distinct', 'set', 'recursion', 'aggregate', 'relation'] as const;

    for (const position of ['order', 'group', 'distinct', 'set', 'recursion', 'aggregate', 'relation', 'target'] as const)
      for (const part of parts) expect(below(position, part), `${part} below ${position}`).toBe(position);

    // A relation in a written value is one like any other, and what only chooses rows there still decides what is written.
    for (const part of parts) expect(below('assign-secret', part), part).toBe(part);
    for (const part of parts) expect(below('assign-plain', part), part).toBe(part === 'condition' ? 'assign-plain' : part);
  });
});
