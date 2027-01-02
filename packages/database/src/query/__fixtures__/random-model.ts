/**
 * What SQL says of a query, in JavaScript: the rows as literals, a small description of a query, and what it gives. It imports nothing,
 * so it cannot be wrong in the same way as the builder. A `null` among booleans is "unknown".
 */

/** Only values of one kind are compared with each other. A `decimal` is a number here, a `time` and a `uuid` a text. */
export type Kind = 'int' | 'text' | 'bool' | 'decimal' | 'time' | 'uuid';
export type Value = number | string | boolean | null;
export type Row = Readonly<Record<string, Value>>;
/** What a query gives: a relation is rows inside a row. */
export type Cell = Value | Given | readonly Given[];
export interface Given {
  readonly [name: string]: Cell;
}
export type Operator = 'eq' | 'ne' | 'lt' | 'lte' | 'gt' | 'gte';
export type SetOperator = 'union' | 'unionAll' | 'intersect' | 'except';

/** The rows a relation leads to, under the name `as`. */
export interface Related {
  readonly of: string;
  readonly relation: string;
  readonly as: string;
  readonly where: readonly Expr[];
  readonly trashed: boolean;
}
export type Expr =
  | { readonly is: 'column'; readonly of: string; readonly name: string }
  /** `constant()`, and a value beside a column. */
  | { readonly is: 'constant' | 'given'; readonly kind: Kind; readonly value: Value }
  | { readonly is: 'coalesce'; readonly of: Expr; readonly or: Expr }
  | { readonly is: 'count' | 'sum' | 'min' | 'max'; readonly of?: Expr }
  /** `sql` of the app that gives the value of `of`: `count(*)` written out, and everything else as a part of it. */
  | { readonly is: 'sql'; readonly of: Expr }
  | { readonly is: 'asValue' | 'exists' | 'many' | 'one'; readonly query: Query }
  | ({ readonly is: 'countOf' | 'has' } & Related)
  | ({
      readonly is: 'related';
      readonly order: readonly Order[];
      readonly limit?: number;
      readonly select: Readonly<Record<string, Expr>>;
    } & Related)
  | { readonly is: 'compare'; readonly operator: Operator; readonly left: Expr; readonly right: Expr }
  | { readonly is: 'in' | 'notIn'; readonly of: Expr; readonly kind: Kind; readonly values: readonly Value[] }
  | { readonly is: 'inQuery'; readonly of: Expr; readonly query: Query }
  | { readonly is: 'isNull' | 'isNotNull' | 'not'; readonly of: Expr }
  | { readonly is: 'contains'; readonly of: Expr; readonly text: string }
  | { readonly is: 'and' | 'or'; readonly parts: readonly Expr[] };

export interface Order {
  readonly by: Expr;
  readonly direction: 'asc' | 'desc';
  readonly nulls?: 'first' | 'last';
}
/** A table, a named query, or a query that is read like a table. */
export interface Source {
  readonly as: string;
  readonly read: string | Query;
}
export interface Select {
  readonly is: 'select';
  /** What the generator built it as, to count it; the model does not read it. */
  readonly form?: string;
  readonly from: Source;
  readonly joins: readonly (Source & { readonly type: 'inner' | 'left' | 'right' | 'full'; readonly on: Expr })[];
  readonly where: readonly Expr[];
  readonly group: readonly Expr[];
  readonly having?: Expr;
  readonly select: Readonly<Record<string, Expr>>;
  readonly distinct: boolean;
  readonly order: readonly Order[];
  readonly limit?: number;
  readonly offset?: number;
}
export interface Combined {
  readonly is: SetOperator;
  readonly left: Query;
  readonly right: Query;
  /** By the columns of the whole, which stand under the name {@link WHOLE}. */
  readonly order: readonly Order[];
  readonly limit?: number;
  readonly offset?: number;
}
export type Named =
  | { readonly name: string; readonly query: Query }
  | { readonly name: string; readonly start: Query; readonly next: Query; readonly maxDepth?: number };
export interface With {
  readonly is: 'with';
  /** Starts on the database itself, so it sees no named query of the queries around it. */
  readonly fresh: boolean;
  readonly named: readonly Named[];
  readonly body: Query;
}
export type Query = Select | Combined | With;
export type Write =
  | {
      readonly is: 'update';
      readonly table: string;
      readonly set: Readonly<Record<string, Expr>>;
      readonly where: readonly Expr[];
    }
  | { readonly is: 'delete'; readonly table: string; readonly where: readonly Expr[] };

export type Tables = Readonly<Record<string, readonly Row[]>>;
/** The columns of a combined query, and the row that is written. */
export const WHOLE = 'whole';
export const WRITTEN = 'written';

const [A, B] = ['019a0000-0000-7000-8000-00000000000a', '019a0000-0000-7000-8000-00000000000b'];
const [T1, T2, T3] = ['2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.001Z', '2026-02-01T12:30:00.000Z'];
const table = (names: string, rows: readonly (readonly Value[])[]): readonly Row[] =>
  rows.map((row) => Object.fromEntries(names.split(' ').map((name, at) => [name, row[at]!])));

/** The rows in the tables. Notes 2, 3 and 5 form a circle. */
export const TABLES: Tables = {
  random_teams: table('id parent_id n m t b d at u', [
    [1, null, 2, 1, 'a', true, 1.5, T1, A],
    [2, 1, null, 2, 'b', false, null, T2, B],
    [3, 1, 3, 2, null, null, 0.25, null, null],
    [4, 2, 2, 5, 'a', true, 1.5, T3, A],
    [5, null, null, 3, 'c', false, 2, T1, null],
  ]),
  random_notes: table('id team_id parent_id n m t b d at u deleted_at', [
    [1, 1, null, 1, 3, 'b', true, 1.5, T1, B, null],
    [2, 1, 5, 4, 1, null, null, 2, T3, null, null],
    [3, 2, 2, null, 2, 'a', false, 0.25, null, A, null],
    [4, null, 1, 2, 4, 'c', true, null, T2, A, T1],
    [5, 3, 3, 2, 2, 'a', null, 1.5, T1, null, null],
    [6, 4, 4, null, 6, null, false, 3.75, null, B, T2],
    [7, 2, 1, 5, 1, 'b', true, 0.25, T3, A, null],
  ]),
  random_tags: table('id note_id team_id n m t b d at u', [
    [1, 1, 1, 3, 1, 'a', null, 0.25, T1, A],
    [2, 1, 2, null, 2, 'c', true, 1.5, null, B],
    [3, 3, null, 1, 3, null, false, null, T2, null],
    [4, null, 4, 5, 1, 'b', true, 2, T1, B],
    [5, 7, 5, null, 4, 'a', null, 1.5, T3, null],
    [6, 4, 1, 1, 2, 'b', false, null, null, A],
  ]),
  random_loose: table('id n m t b d at u', [
    [1, null, 5, null, true, 0.25, null, B],
    [2, 5, 2, 'a', null, 1.5, T1, null],
    [3, 7, 1, 'c', false, null, T3, A],
    [4, 1, 5, 'a', false, 2, null, A],
    [5, null, 4, 'b', null, 1.5, T2, null],
    [6, 2, 3, null, true, null, T1, B],
  ]),
  random_members: table('team_id note_id', [
    [1, 1],
    [1, 3],
    [2, 1],
    [3, 4],
    [4, 7],
    [2, 7],
  ]),
};

/** What a delete does to the rows that hang on the one that goes. */
const FOREIGN_KEYS = [
  { table: 'random_teams', column: 'parent_id', to: 'random_teams', cascades: true },
  { table: 'random_notes', column: 'team_id', to: 'random_teams', cascades: true },
  { table: 'random_notes', column: 'parent_id', to: 'random_notes', cascades: false },
  { table: 'random_tags', column: 'note_id', to: 'random_notes', cascades: true },
  { table: 'random_tags', column: 'team_id', to: 'random_teams', cascades: false },
  { table: 'random_members', column: 'team_id', to: 'random_teams', cascades: true },
  { table: 'random_members', column: 'note_id', to: 'random_notes', cascades: true },
] as const;

interface Relation {
  readonly to: string;
  readonly from: string;
  readonly at: string;
  /** One row, where the others are a list. */
  readonly single?: true;
  /** The pivot: `from` and `at` are its columns, for the id on each side. */
  readonly through?: string;
}
export const RELATIONS: Readonly<Record<string, Readonly<Record<string, Relation>>>> = {
  random_teams: {
    parent: { to: 'random_teams', from: 'parent_id', at: 'id', single: true },
    children: { to: 'random_teams', from: 'id', at: 'parent_id' },
    notes: { to: 'random_notes', from: 'id', at: 'team_id' },
    tags: { to: 'random_tags', from: 'id', at: 'team_id' },
    random_notes: { to: 'random_notes', through: 'random_members', from: 'team_id', at: 'note_id' },
  },
  random_notes: {
    team: { to: 'random_teams', from: 'team_id', at: 'id', single: true },
    parent: { to: 'random_notes', from: 'parent_id', at: 'id', single: true },
    replies: { to: 'random_notes', from: 'id', at: 'parent_id' },
    tags: { to: 'random_tags', from: 'id', at: 'note_id' },
    random_teams: { to: 'random_teams', through: 'random_members', from: 'note_id', at: 'team_id' },
  },
  random_tags: {
    note: { to: 'random_notes', from: 'note_id', at: 'id', single: true },
    team: { to: 'random_teams', from: 'team_id', at: 'id', single: true },
  },
};

/** The rows a name stands for in one combination of rows, and the table each comes from. */
interface Rows {
  readonly [as: string]: { readonly row: Row; readonly table?: string };
}
/** Stands for the row that an outer join did not find: every column of it is NULL. */
const NONE: Row = Object.freeze({});

type Truth = boolean | null;
type Names = Readonly<Record<string, readonly Row[]>>;

const AGGREGATES: ReadonlySet<string> = new Set(['count', 'sum', 'min', 'max']);
const isQuery = (of: unknown): boolean => typeof of === 'object' && of !== null && 'query' in of;
/** Whether an aggregate of the query itself stands in it, and not one of a query inside. */
const aggregates = (of: unknown): boolean =>
  typeof of === 'object' &&
  of !== null &&
  !isQuery(of) &&
  (AGGREGATES.has((of as { is?: string }).is ?? '') || Object.values(of).some(aggregates));

/** NULL counts as the largest value. */
function compared(a: Value, b: Value): number {
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;

  return a < b ? -1 : 1;
}

function sorted<T extends { readonly keys: readonly Value[] }>(items: readonly T[], order: readonly Order[]): readonly T[] {
  return items.toSorted((one, other) => {
    for (const [at, { direction, nulls }] of order.entries()) {
      const [a, b] = [one.keys[at]!, other.keys[at]!];

      if (a === b) continue;
      if (nulls && (a === null || b === null)) return (a === null) === (nulls === 'first') ? -1 : 1;

      return direction === 'asc' ? compared(a, b) : compared(b, a);
    }

    return 0;
  });
}

/** Two rows are the same where every value is; here NULL is the same as NULL. */
const textOf = (row: Given): string => JSON.stringify(Object.entries(row).toSorted(([a], [b]) => (a < b ? -1 : 1)));
const once = <T extends Given>(rows: readonly T[]): T[] =>
  [...new Map(rows.toReversed().map((row) => [textOf(row), row])).values()].toReversed();

/**
 * The answers over `tables`. `notice` is told what made a difference: a condition that left out a row, a limit that cut one off, and what
 * a condition said.
 */
export function modelOf(tables: Tables, notice: (what: string) => void = () => {}) {
  const part = (what: string, all: number, kept: number): void => {
    if (kept > 0 && kept < all) notice(`${what} decides`);
  };

  function rowsOf(query: Query, names: Names, outside: Rows): readonly Given[] {
    if (query.is === 'with') {
      let known: Names = query.fresh ? {} : names;

      for (const named of query.named)
        known = { ...known, [named.name]: ('start' in named ? tree(named, known) : rowsOf(named.query, known, {})) as Row[] };

      return rowsOf(query.body, known, outside);
    }

    return query.is === 'select' ? selected(query, names, outside) : combined(query, names, outside);
  }

  function combined({ is, left, right, order, limit, offset }: Combined, names: Names, outside: Rows): readonly Given[] {
    const [first, second] = [rowsOf(left, names, outside), rowsOf(right, names, outside)];
    const inSecond = new Set(second.map(textOf));
    const all =
      is === 'unionAll'
        ? [...first, ...second]
        : is === 'union'
          ? once([...first, ...second])
          : once(first).filter((row) => inSecond.has(textOf(row)) === (is === 'intersect'));

    if (is === 'union') part(is, first.length + second.length, all.length);
    else if (is === 'unionAll') part(is, all.length, second.length);
    else part(is, once(first).length, all.length);
    const items = all.map((row) => ({
      row,
      keys: order.map(({ by }) => value(by, { [WHOLE]: { row: row as Row } }, names) as Value),
    }));

    return cut(sorted(items, order), limit, offset).map(({ row }) => row);
  }

  function cut<T>(items: readonly T[], limit: number | undefined, offset = 0): readonly T[] {
    const kept = items.slice(offset, limit === undefined ? undefined : offset + limit);

    part('limit', items.length, kept.length);

    return kept;
  }

  /** The rows of `start`, then those that `next` finds for the rows of the step before, each once. */
  function tree({ name, start, next, maxDepth }: Extract<Named, { start: Query }>, names: Names): readonly Given[] {
    const at = (depth: number, rows: readonly Given[]) =>
      once(rows).map((row) => (maxDepth === undefined ? row : { ...row, depth }));
    let step = at(0, rowsOf(start, names, {}));
    const found = new Map(step.map((row) => [textOf(row), row]));

    for (let depth = 1; step.length && (maxDepth === undefined || depth <= maxDepth); depth++) {
      step = at(depth, rowsOf(next, { ...names, [name]: step as Row[] }, {})).filter((row) => !found.has(textOf(row)));
      if (step.length) notice(depth > 1 ? 'recursion of several steps' : 'recursion');
      for (const row of step) found.set(textOf(row), row);
    }

    return [...found.values()];
  }

  function read({ as, read: of }: Source, names: Names, outside: Rows): readonly Rows[string][] {
    if (typeof of !== 'string') return rowsOf(of, names, outside).map((row) => ({ row: row as Row }));
    const rows = names[of];

    if (rows) return rows.map((row) => ({ row }));
    if (!tables[of]) throw new Error(`The model has no ${of} for ${as}.`);

    return tables[of].map((row) => ({ row, table: of }));
  }

  /** The row an outer join did not find. */
  const missing = ({ read: of }: Source, names: Names): Rows[string] =>
    typeof of === 'string' && !names[of] ? { row: NONE, table: of } : { row: NONE };

  function selected(query: Select, names: Names, outside: Rows): readonly Given[] {
    const { from, joins, where, group, having, select, order } = query;
    let found: Rows[] = read(from, names, outside).map((one) => ({ ...outside, [from.as]: one }));
    const before: Record<string, Rows[string]> = { [from.as]: missing(from, names) };

    for (const join of joins) {
      const others = read(join, names, outside);
      const matched = new Set<unknown>();
      const next: Rows[] = [];

      for (const one of found) {
        const hits = others.filter((other) => value(join.on, { ...one, [join.as]: other }, names) === true);

        for (const other of hits) {
          matched.add(other);
          next.push({ ...one, [join.as]: other });
        }

        if (!hits.length && (join.type === 'left' || join.type === 'full'))
          next.push({ ...one, [join.as]: missing(join, names) });
      }

      part(`${join.type}Join`, found.length * others.length, next.length);
      if (join.type === 'right' || join.type === 'full')
        for (const other of others) if (!matched.has(other)) next.push({ ...outside, ...before, [join.as]: other });
      before[join.as] = missing(join, names);
      found = next;
    }

    const kept = found.filter((one) => where.every((part) => value(part, one, names) === true));

    part('where', found.length, kept.length);
    let groups: { readonly one: Rows; readonly all?: readonly Rows[] }[] = kept.map((one) => ({ one }));

    if (group.length || aggregates(Object.values(select)) || aggregates(having) || aggregates(order)) {
      const byKey = new Map<string, Rows[]>(group.length ? [] : [['[]', []]]);

      for (const one of kept) {
        const key = JSON.stringify(group.map((by) => value(by, one, names)));

        byKey.set(key, [...(byKey.get(key) ?? []), one]);
      }

      if (group.length) part('groupBy', kept.length, byKey.size);
      groups = [...byKey.values()].map((all) => ({ one: all[0] ?? { ...outside, ...before }, all }));
    }

    if (having) {
      const all = groups.length;

      groups = groups.filter(({ one, all }) => value(having, one, names, all) === true);
      part('having', all, groups.length);
    }

    let items = groups.map(({ one, all }) => ({
      row: Object.fromEntries(Object.entries(select).map(([name, of]) => [name, value(of, one, names, all)])) as Given,
      keys: order.map(({ by }) => value(by, one, names, all) as Value),
    }));

    if (query.distinct) {
      const all = items.length;

      items = [...new Map(items.map((item) => [textOf(item.row), item])).values()];
      part('distinct', all, items.length);
    }

    return cut(sorted(items, order), query.limit, query.offset).map(({ row }) => row);
  }

  /** The rows of a relation: without the soft-deleted ones, and a row outside that is missing has none. */
  function related({ of, relation, as, where, trashed }: Related, rows: Rows, names: Names): readonly Rows[] {
    const { row, table } = rows[of]!;

    if (row === NONE) return [];
    const { to, from, at, through } = RELATIONS[table!]![relation]!;
    const linked = through
      ? tables[to]!.filter(({ id }) => tables[through]!.some((link) => link[from] === row.id && link[at] === id))
      : tables[to]!.filter((other) => row[from] !== null && other[at] === row[from]);
    const alive = linked.filter((other) => trashed || (other.deleted_at ?? null) === null);
    const kept = alive
      .map((other) => ({ ...rows, [as]: { row: other, table: to } }))
      .filter((one) => where.every((part) => value(part, one, names) === true));

    part('soft deletes', linked.length, alive.length);
    part('where of a relation', alive.length, kept.length);

    return kept;
  }

  /** A value, or what a condition says. `group` are the rows an aggregate computes from. */
  function value(expr: Expr, rows: Rows, names: Names, group?: readonly Rows[]): Cell {
    const of = (inner: Expr) => value(inner, rows, names, group) as Value;
    const truth = (inner: Expr) => of(inner) as Truth;
    const said = (what: string, says: Truth): Truth => {
      notice(`${what} is ${says}`);

      return says;
    };

    switch (expr.is) {
      case 'column': {
        const { row } = rows[expr.of]!;

        if (row === NONE) return null;
        if (row[expr.name] === undefined) throw new Error(`The model finds no ${expr.of}.${expr.name}.`);

        return row[expr.name]!;
      }

      case 'constant':
      case 'given':
        return expr.value;
      case 'coalesce':
        return of(expr.of) ?? of(expr.or);
      case 'sql':
        return of(expr.of);
      case 'count':
      case 'sum':
      case 'min':
      case 'max': {
        if (!group) throw new Error(`The model computes ${expr.is}() from no group.`);
        if (!expr.of) return group.length;
        const all = group.map((one) => value(expr.of!, one, names) as Value).filter((one) => one !== null);

        part(`NULL in ${expr.is}()`, group.length, all.length);
        if (expr.is === 'count') return all.length;
        if (!all.length) return null;
        if (expr.is === 'sum') return all.reduce<number>((sum, one) => sum + (one as number), 0);

        return all.toSorted(compared).at(expr.is === 'min' ? 0 : -1)!;
      }

      case 'asValue': {
        const found = rowsOf(expr.query, names, rows);

        if (found.length > 1) throw new Error('The model finds several rows for asValue().');
        said('asValue() without a row', found.length === 0);

        return found.length ? (Object.values(found[0]!)[0] as Value) : null;
      }

      case 'exists':
        return said('exists()', rowsOf(expr.query, names, rows).length > 0);
      case 'many':
        return rowsOf(expr.query, names, rows);
      case 'one':
        return rowsOf(expr.query, names, rows)[0] ?? null;
      case 'countOf':
        return related(expr, rows, names).length;
      case 'has':
        return said('has()', related(expr, rows, names).length > 0);
      case 'related': {
        const order: Order[] = [...expr.order, { by: { is: 'column', of: expr.as, name: 'id' }, direction: 'asc' }];
        const items = related(expr, rows, names).map((one) => ({
          row: Object.fromEntries(Object.entries(expr.select).map(([name, by]) => [name, value(by, one, names)])) as Given,
          keys: order.map(({ by }) => value(by, one, names) as Value),
        }));
        const found = cut(sorted(items, order), expr.limit).map(({ row }) => row);

        return RELATIONS[rows[expr.of]!.table!]![expr.relation]!.single ? (found[0] ?? null) : found;
      }

      case 'compare': {
        const [left, right] = [of(expr.left), of(expr.right)];

        if (left === null || right === null) return said(expr.operator, null);
        const sign = compared(left, right);

        return said(
          expr.operator,
          { eq: sign === 0, ne: sign !== 0, lt: sign < 0, lte: sign <= 0, gt: sign > 0, gte: sign >= 0 }[expr.operator],
        );
      }

      case 'in':
        return said(expr.is, isIn(of(expr.of), expr.values));
      case 'notIn':
        return said(expr.is, negated(isIn(of(expr.of), expr.values)));
      case 'inQuery':
        return said(
          'in() of a query',
          isIn(
            of(expr.of),
            rowsOf(expr.query, names, rows).map((row) => Object.values(row)[0] as Value),
          ),
        );
      case 'isNull':
        return said(expr.is, of(expr.of) === null);
      case 'isNotNull':
        return said(expr.is, of(expr.of) !== null);
      case 'not':
        return said(expr.is, negated(truth(expr.of)));
      case 'contains': {
        const text = of(expr.of) as string | null;

        return said(expr.is, text === null ? null : text.includes(expr.text));
      }

      case 'and': {
        const parts = expr.parts.map(truth);

        return said(expr.is, parts.includes(false) ? false : parts.includes(null) ? null : true);
      }

      case 'or': {
        const parts = expr.parts.map(truth);

        return said(expr.is, parts.includes(true) ? true : parts.includes(null) ? null : false);
      }
    }
  }

  /** The rows of every table after a write, and how many its condition chose. */
  function written(write: Write): { readonly tables: Tables; readonly chosen: number; readonly alone: number } {
    const chosen = tables[write.table]!.filter((row) =>
      write.where.every((part) => value(part, { [WRITTEN]: { row, table: write.table } }, {}) === true),
    );

    part(write.is, tables[write.table]!.length, chosen.length);
    if (write.is === 'update') {
      const rows = tables[write.table]!.map((row) =>
        chosen.includes(row)
          ? {
              ...row,
              ...Object.fromEntries(
                Object.entries(write.set).map(([name, of]) => [
                  name,
                  value(of, { [WRITTEN]: { row, table: write.table } }, {}) as Value,
                ]),
              ),
            }
          : row,
      );

      return { tables: { ...tables, [write.table]: rows }, chosen: chosen.length, alone: chosen.length };
    }

    const { left, gone } = without(tables, write.table, chosen);

    part('foreign keys', gone, chosen.length);

    // Those that go with another one that was chosen: a database may count them or not.
    const alone = chosen.filter(
      (row) => !chosen.some((other) => other !== row && !holds(without(tables, write.table, [other]).left, write.table, row)),
    );

    return { tables: left, chosen: chosen.length, alone: alone.length };
  }

  return { rowsOf: (query: Query) => rowsOf(query, {}, {}), written };
}

const negated = (says: Truth): Truth => (says === null ? null : !says);

/** Nothing is in an empty list, not even NULL; beside a NULL nobody can say that a value is missing. */
function isIn(value: Value, list: readonly Value[]): Truth {
  if (!list.length) return false;
  if (value === null) return null;

  return list.includes(value) || (list.includes(null) ? null : false);
}

const holds = (tables: Tables, table: string, row: Row): boolean => tables[table]!.some(({ id }) => id === row.id);

/** The tables without the rows, and without or changed what hangs on them. */
export function without(tables: Tables, table: string, rows: readonly Row[]): { readonly left: Tables; readonly gone: number } {
  if (!rows.length) return { left: tables, gone: 0 };
  const ids = new Set(rows.map(({ id }) => id));
  let left: Tables = { ...tables, [table]: tables[table]!.filter((row) => !rows.includes(row)) };
  let gone = rows.length;

  for (const key of FOREIGN_KEYS) {
    if (key.to !== table) continue;
    const hanging = left[key.table]!.filter((row) => row[key.column] !== null && ids.has(row[key.column]!));

    if (key.cascades) {
      const more = without(left, key.table, hanging);

      left = more.left;
      gone += more.gone;
    } else
      left = {
        ...left,
        [key.table]: left[key.table]!.map((row) => (hanging.includes(row) ? { ...row, [key.column]: null } : row)),
      };
  }

  return { left, gone };
}
