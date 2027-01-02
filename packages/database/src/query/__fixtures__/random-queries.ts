/** Makes a small random query from a number, and builds it with the builder. What it has to give is what `random-model.ts` says. */
import { and, coalesce, constant, countOf, exists, has, many, not, one, or, related, sql } from '../index.ts';
import {
  RELATIONS,
  TABLES,
  WHOLE,
  WRITTEN,
  type Combined,
  type Expr,
  type Kind,
  type Named,
  type Operator,
  type Order,
  type Query,
  type Related,
  type Select,
  type SetOperator,
  type Source,
  type Value,
  type With,
  type Write,
} from './random-model.ts';

/** The same numbers in every run (mulberry32). */
export function numbersFrom(seed: number): (below: number) => number {
  let state = Math.imul(seed, 0x9e3779b1);

  return (below) => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);

    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;

    return ((mixed ^ (mixed >>> 14)) >>> 0) % below;
  };
}

type Shape = Readonly<Record<string, Kind>>;
/** What an expression can name: the columns under an alias, and the table where they are those of one. */
interface Seen {
  readonly as: string;
  readonly columns: Shape;
  readonly table?: string;
}
interface Around {
  /** Of the queries around, never of the sources beside. */
  readonly outside: readonly Seen[];
  readonly names: Readonly<Record<string, Shape>>;
  /** How many more queries may stand inside each other. */
  readonly depth: number;
  /** The recursion that is being written, where it has the name of a table: a query inside `next` cannot read it. */
  readonly self?: string;
}
/** On the database itself: only tables can be read. */
const ALONE: Around = { outside: [], names: {}, depth: 0 };

interface Here extends Around {
  readonly own: readonly Seen[];
  /** In a query with groups: what an aggregate may name. */
  readonly rows?: readonly Seen[];
}

const COMMON: Shape = { id: 'int', n: 'int', m: 'int', t: 'text', b: 'bool', d: 'decimal', at: 'time', u: 'uuid' };
const COLUMNS: Readonly<Record<string, Shape>> = {
  random_teams: { ...COMMON, parent_id: 'int' },
  random_notes: { ...COMMON, team_id: 'int', parent_id: 'int', deleted_at: 'time' },
  random_tags: { ...COMMON, note_id: 'int', team_id: 'int' },
  random_loose: COMMON,
};
const KINDS: readonly Kind[] = ['int', 'int', 'int', 'text', 'text', 'bool', 'decimal', 'time', 'uuid'];
/** What `constant()` can give: a decimal and a UUID would be a number and a text. */
const CONSTANTS: ReadonlySet<Kind> = new Set(['int', 'text', 'bool', 'time']);
const ORDERED: ReadonlySet<Kind> = new Set(['int', 'text', 'decimal', 'time']);
const columnOf = (of: string, name: string): Expr => ({ is: 'column', of, name });

/** Every value of a kind that a table holds: one that is found nowhere tells little. */
const VALUES = Object.fromEntries(
  KINDS.map((kind) => [
    kind,
    [
      ...new Set(
        Object.entries(COLUMNS).flatMap(([table, columns]) =>
          Object.keys(columns)
            .filter((name) => columns[name] === kind)
            .flatMap((name) => TABLES[table]!.map((row) => row[name]!)),
        ),
      ),
    ].filter((value) => value !== null),
  ]),
) as unknown as Readonly<Record<Kind, readonly Exclude<Value, null>[]>>;

/** One random query or write. The same number gives the same one. */
export function randomStatement(seed: number): Query | Write {
  const below = numbersFrom(seed);
  const chance = (percent: number) => below(100) < percent;
  const pick = <T>(of: readonly T[]): T => of[below(of.length)]!;
  /** A choice by weight. */
  const weighed = <T>(of: readonly (readonly [weight: number, make: () => T])[]): T => {
    let at = below(of.reduce((sum, [weight]) => sum + weight, 0));

    for (const [weight, make] of of) if ((at -= weight) < 0) return make();

    throw new Error('No weight.');
  };
  let aliases = 0;
  /** What is left of the size of the statement: nested loops over a few rows get slow too. */
  let size = 14;
  const alias = () => `a${++aliases}`;
  const deeper = <T extends Around>(around: T): T => ({ ...around, depth: around.depth - 1 });
  /** For a query that stands inside: it names what stands here as its outside. */
  const inside = ({ own, outside, names, self, depth }: Here): Around => ({
    outside: [...outside, ...own],
    names,
    self,
    depth: depth - 1,
  });
  const tablesOf = ({ names, self }: Around) => Object.keys(COLUMNS).filter((name) => !names[name] && name !== self);
  const mayNest = ({ depth }: Around) => depth > 0 && size > 0;
  const value = (kind: Kind): Exclude<Value, null> => pick(VALUES[kind]);
  const given = (kind: Kind): Expr => ({ is: 'given', kind, value: value(kind) });
  const columns = (seen: readonly Seen[], kind: Kind): Expr[] =>
    seen.flatMap(({ as, columns }) =>
      Object.keys(columns)
        .filter((name) => columns[name] === kind)
        .map((name) => columnOf(as, name)),
    );

  function source(around: Around): { readonly source: Source; readonly seen: Seen } {
    const as = alias();
    const names = Object.keys(around.names);

    if (names.length && chance(65)) {
      const name = pick(names);

      return { source: { as, read: name }, seen: { as, columns: around.names[name]! } };
    }

    if (mayNest(around) && chance(22)) {
      const columns = shape(3);

      return { source: { as, read: query(columns, deeper(around)) }, seen: { as, columns } };
    }

    const table = pick(tablesOf(around));

    return { source: { as, read: table }, seen: { as, columns: COLUMNS[table]!, table } };
  }

  /** The names a query gives: `x` is a number, so that the ones that read it can be joined. */
  const shape = (most: number): Shape =>
    Object.fromEntries(['x', 'y', 'z'].slice(0, 1 + below(most)).map((name) => [name, name === 'x' ? 'int' : pick(KINDS)]));

  function relatedTo(here: Here, list: boolean): Related | undefined {
    const relations = (table: string) => Object.entries(RELATIONS[table] ?? {}).filter(([, { single }]) => !list || !single);
    const from = [...here.own, ...(chance(20) ? here.outside : [])].filter(({ table }) => table && relations(table).length);

    if (!from.length) return undefined;
    const { as: of, table } = pick(from);
    const [relation, { to }] = pick(relations(table!));
    const as = alias();
    const own = [{ as, columns: COLUMNS[to]!, table: to }];

    return { of, relation, as, where: chance(50) ? [condition({ ...inside(here), own })] : [], trashed: chance(25) };
  }

  /** A value of the kind, from what stands here. */
  function expression(kind: Kind, here: Here): Expr {
    const own = columns(here.own, kind);
    const outside = columns(here.outside, kind);
    const found = () => valueOfQuery(kind, here);
    const rows = columns(here.rows ?? [], kind);

    if (here.rows && chance(45)) {
      if (kind === 'int' && chance(50)) return count(here.rows);
      const of: Expr | undefined = rows.length
        ? chance(20)
          ? { is: 'coalesce', of: pick(rows), or: given(kind) }
          : pick(rows)
        : undefined;

      if (of && (kind === 'int' || kind === 'decimal')) return { is: pick(['sum', 'min', 'max']), of };
      if (of && kind !== 'bool' && kind !== 'uuid') return { is: pick(['min', 'max']), of };
    }

    return weighed<Expr>([
      [own.length ? 60 : 0, () => pick(own)],
      [outside.length ? 8 : 0, () => pick(outside)],
      [
        own.length ? 10 : 0,
        () => ({ is: 'coalesce', of: pick(own), or: kind === 'decimal' || chance(60) ? given(kind) : pick(own) }),
      ],
      [CONSTANTS.has(kind) ? (own.length ? 5 : 30) : 0, () => ({ is: 'constant', kind, value: value(kind) })],
      [mayNest(here) ? (own.length ? 9 : 30) : 0, found],
      [
        kind === 'int' && mayNest(here) && !here.rows ? 6 : 0,
        () => {
          const to = relatedTo(here, true);

          return to ? { is: 'countOf', ...to } : found();
        },
      ],
      [kind === 'bool' && here.depth > 0 && !here.rows ? 20 : 0, () => condition(deeper(here))],
      // Something always gives a value: a table holds every kind.
      [!own.length && !CONSTANTS.has(kind) && !mayNest(here) ? 1 : 0, found],
    ]);
  }

  const count = (rows: readonly Seen[]): Expr => {
    const all = rows.flatMap(({ as, columns }) => Object.keys(columns).map((name) => columnOf(as, name)));

    return chance(40) ? { is: 'count' } : { is: 'count', of: pick(all) };
  };

  /** `asValue()`: an aggregate, or the first row of an order that leaves no choice. */
  function valueOfQuery(kind: Kind, here: Here): Expr {
    const around = inside(here);

    size--;
    if (around.depth >= 0 && kind === 'int' && chance(40))
      return { is: 'asValue', query: select({ x: kind }, around, 'aggregate') };
    const query = around.depth < 0 ? lookup(kind, around) : select({ x: kind }, around, 'rows');

    return {
      is: 'asValue',
      query: { ...query, order: total(query.select, { x: kind }), limit: 1, ...(chance(20) ? { offset: 1 } : {}) },
    };
  }

  /** The smallest query of one column. */
  function lookup(kind: Kind, around: Around): Select {
    const as = alias();
    const table = pick(tablesOf(around));

    return plain({ as, read: table }, { x: pick(columns([{ as, columns: COLUMNS[table]! }], kind)) });
  }

  const plain = (from: Source, select: Select['select']): Select => ({
    is: 'select',
    from,
    joins: [],
    where: [],
    group: [],
    select,
    distinct: false,
    order: [],
  });

  function comparison(here: Here): Expr {
    const kind = pick(KINDS);
    const operators: readonly Operator[] = ORDERED.has(kind) ? ['eq', 'eq', 'ne', 'lt', 'lte', 'gt', 'gte'] : ['eq', 'ne'];
    const left = expression(kind, here);
    const right = left.is === 'constant' || chance(50) ? expression(kind, here) : given(kind);

    // Two constants name no column, and a database may know the answer before it looks.
    return {
      is: 'compare',
      operator: pick(operators),
      left,
      right: left.is === 'constant' && right.is === 'constant' ? given(kind) : right,
    };
  }

  function condition(here: Here): Expr {
    const list = (kind: Kind) => Array.from({ length: below(4) }, () => value(kind));
    const again = () => condition(deeper(here));

    size--;

    return weighed<Expr>([
      [30, () => comparison(here)],
      [7, () => ({ is: pick(['isNull', 'isNotNull'] as const), of: expression(pick(KINDS), here) })],
      [
        8,
        () => {
          const kind = pick(KINDS);

          return { is: pick(['in', 'in', 'notIn'] as const), of: expression(kind, here), kind, values: list(kind) };
        },
      ],
      [3, () => ({ is: 'contains', of: expression('text', here), text: pick(['a', 'b', 'c']) })],
      [here.depth > 0 ? 12 : 0, () => ({ is: 'not', of: again() })],
      [here.depth > 0 ? 5 : 0, () => ({ is: 'and', parts: [again(), again()] })],
      [here.depth > 0 ? 8 : 0, () => ({ is: 'or', parts: [again(), again()] })],
      [
        mayNest(here) ? 16 : 0,
        () => {
          const kind = pick(KINDS);

          return { is: 'inQuery', of: expression(kind, here), query: query({ x: kind }, inside(here)) };
        },
      ],
      [mayNest(here) ? 12 : 0, () => ({ is: 'exists', query: query(shape(2), inside(here)) })],
      [
        mayNest(here) && !here.rows ? 9 : 0,
        () => {
          const to = relatedTo(here, false);

          return to ? { is: 'has', ...to } : comparison(here);
        },
      ],
    ]);
  }

  /** An order that leaves no choice: rows that are equal in all of it are equal. */
  const total = (select: Select['select'], gives: Shape): Order[] =>
    Object.keys(gives)
      .filter((name) => select[name]!.is !== 'constant')
      .map((name) => direction(select[name]!));
  const direction = (by: Expr): Order => ({
    by,
    direction: pick(['asc', 'desc']),
    ...(chance(35) ? { nulls: pick(['first', 'last']) } : {}),
  });
  const paging = (): { limit?: number; offset?: number } => ({
    ...(chance(60) ? { limit: 1 + below(5) } : {}),
    ...(chance(25) ? { offset: 1 + below(2) } : {}),
  });

  function query(gives: Shape, around: Around, top = false): Query {
    size--;

    return weighed<Query>([
      [top ? 60 : 70, () => select(gives, around)],
      ...(around.depth > 0 && size > 0 ? ([[18, () => combined(gives, around)]] as const) : []),
      ...(around.depth > 0 && size > 0 ? ([[top ? 22 : 8, () => named(gives, around)]] as const) : []),
    ]);
  }

  function select(gives: Shape, around: Around, form?: 'rows' | 'aggregate'): Select {
    const first = source(around);
    const own = [first.seen];
    const joins: Select['joins'][number][] = [];

    for (
      let more = weighed([
        [50, () => 0],
        [38, () => 1],
        [12, () => (size > 6 ? 2 : 1)],
      ]);
      more > 0;
      more--
    ) {
      size--;
      const { source: other, seen } = source(around);
      const type = weighed<Select['joins'][number]['type']>([
        [45, () => 'inner'],
        [35, () => 'left'],
        [14, () => 'right'],
        [6, () => 'full'],
      ]);
      const equal: Expr = {
        is: 'compare',
        operator: 'eq',
        left: pick(columns([seen], 'int')),
        right: pick(columns(own, 'int')),
      };
      const both = [...own, seen];

      // Postgres takes nothing but what it can merge or hash in the `on` of a full join.
      if (type === 'full' || chance(60)) joins.push({ ...other, type, on: equal });
      else {
        const more = condition({ ...around, own: both, depth: Math.min(around.depth, 1) });

        joins.push({ ...other, type, on: chance(75) ? { is: 'and', parts: [equal, more] } : more });
      }

      own.push(seen);
    }

    const here: Here = { ...around, own };
    const where = Array.from(
      {
        length: weighed([
          [35, () => 0],
          [50, () => 1],
          [15, () => 2],
        ]),
      },
      () => condition(here),
    );
    const kind =
      form ??
      weighed([
        [72, () => 'rows'],
        [20, () => 'groups'],
        [gives.x === 'int' ? 8 : 0, () => 'aggregate'],
      ] as const);
    const base = { is: 'select', from: first.source, joins, where } as const;

    if (kind === 'rows') {
      const selects = selection(gives, here);
      const distinct = !form && chance(14);
      const bare = Object.values(selects).every(({ is }) => is === 'column');
      const ordered = !form && chance(35) && (!distinct || bare);

      return {
        ...base,
        group: [],
        select: selects,
        distinct,
        order: ordered
          ? [
              ...(!distinct && chance(40) ? [direction(sortable(expression(pick(KINDS), { ...here, depth: 0 }), here))] : []),
              ...total(selects, gives),
            ]
          : [],
        ...(ordered ? paging() : {}),
      };
    }

    const by =
      kind === 'groups'
        ? Array.from({ length: 1 + below(2) }, () => pick(columns(own, pick(KINDS)).concat(columns(own, 'int'))))
        : [];
    const grouped: Here = {
      ...around,
      depth: Math.min(around.depth, 1),
      rows: own,
      own: own
        .map(({ as, columns }) => ({
          as,
          columns: Object.fromEntries(
            Object.entries(columns).filter(([name]) =>
              by.some((one) => one.is === 'column' && one.of === as && one.name === name),
            ),
          ),
        }))
        .filter(({ columns }) => Object.keys(columns).length),
    };
    let selects = selection(gives, grouped);

    // Without a group it is a query of one row only where an aggregate stands in it.
    if (kind === 'aggregate' && !Object.values(selects).some(({ is }) => ['count', 'sum', 'min', 'max'].includes(is)))
      selects = { ...selects, x: count(own) };
    const ordered = kind === 'groups' && chance(30);

    return {
      ...base,
      group: by,
      ...(chance(kind === 'groups' ? 45 : 15) ? { having: condition(grouped) } : {}),
      select: selects,
      distinct: false,
      order: ordered ? total(selects, gives) : [],
      ...(ordered ? paging() : {}),
    };
  }

  /** A constant is no order. */
  const sortable = (by: Expr, { own }: Here): Expr => (by.is === 'constant' ? pick(columns(own, 'int')) : by);
  const selection = (gives: Shape, here: Here): Record<string, Expr> =>
    Object.fromEntries(Object.entries(gives).map(([name, kind]) => [name, expression(kind, here)]));

  function combined(gives: Shape, around: Around): Combined {
    const inner = deeper(around);
    const part = (): Select => select(gives, inner);
    const operator = (): SetOperator => pick(['union', 'unionAll', 'intersect', 'except']);
    // An order that no limit needs would be lost, and is refused.
    const limited = (query: Select): Select =>
      query.order.length && query.limit === undefined && query.offset === undefined ? { ...query, order: [] } : query;
    let right: Query = chance(25) ? query(gives, inner) : part();

    if (right.is === 'select') {
      right = limited(right);
      if (chance(10)) {
        const name = pick(Object.keys(gives));

        if (!right.distinct && !right.group.length && !right.order.length && right.select[name]!.is === 'column')
          right = { ...right, select: { ...right.select, [name]: { is: 'constant', kind: gives[name]!, value: null } } };
      }
    } else if (right.is !== 'with' && right.limit === undefined && right.offset === undefined) right = { ...right, order: [] };
    else if (right.is === 'with') right = unordered(right);

    let left: Query = limited(part());

    if (chance(30)) left = { is: operator(), left, right: limited(part()), order: [] };
    const ordered = chance(40);

    return {
      is: operator(),
      left,
      right,
      order: ordered ? Object.keys(gives).map((name) => direction(columnOf(WHOLE, name))) : [],
      ...(ordered ? paging() : {}),
    };

    function unordered(query: With): With {
      const { body } = query;

      return body.is === 'with' || body.limit !== undefined || body.offset !== undefined
        ? query
        : { ...query, body: { ...body, order: [] } };
    }
  }

  function named(gives: Shape, around: Around): With {
    const fresh = chance(30);
    let names: Around['names'] = fresh ? {} : around.names;
    const list: Named[] = [];
    // It sees nothing of the queries around it.
    const inside = (): Around => ({ names, outside: [], depth: Math.min(around.depth - 1, 1) });
    // One of them is the name of a table, which it stands before.
    const free = () => ['w1', 'w2', 'w3', 'w4', 'w5', 'w6', 'random_tags'].filter((name) => !names[name]);

    for (
      let more = weighed([
        [60, () => 1],
        [40, () => 2],
      ]);
      more > 0;
      more--
    ) {
      const name = pick(free());

      if (chance(40)) {
        const { tree, columns } = recursion(name, inside());

        list.push(tree);
        names = { ...names, [name]: columns };
      } else {
        const columns = shape(3);

        list.push({ name, query: query(columns, inside()) });
        names = { ...names, [name]: columns };
      }
    }

    const body = { ...around, names, depth: around.depth - 1 };

    return { is: 'with', fresh, named: list, body: chance(20) && body.depth > 0 ? combined(gives, body) : select(gives, body) };
  }

  function recursion(name: string, around: Around): { readonly tree: Named; readonly columns: Shape } {
    const columns_ = shape(3);
    const start = select(columns_, { ...around, depth: 0 }, 'rows');
    const [self, as] = [alias(), alias()];
    const table = pick(tablesOf({ ...around, self: name }));
    const seen: readonly Seen[] = [
      { as: self, columns: columns_ },
      { as, columns: COLUMNS[table]!, table },
    ];
    const equal: Expr = { is: 'compare', operator: 'eq', left: pick(columns([seen[1]!], 'int')), right: columnOf(self, 'x') };
    const first = chance(50);
    const [before, after]: [Source, Source] = [
      { as: self, read: name },
      { as, read: table },
    ];
    // The one that reads the name always has a row.
    const type = first && chance(20) ? 'left' : 'inner';
    const here: Here = { own: seen, outside: [], names: around.names, self: name, depth: Math.min(around.depth, 1) };
    // Only columns are handed on, or the rows would never end.
    const hands = (kind: Kind): Expr => {
      const from = columns(chance(70) ? [seen[1]!] : seen, kind);

      return chance(12) ? { is: 'coalesce', of: pick(from), or: given(kind) } : pick(from);
    };
    const next: Select = {
      ...plain(first ? before : after, {}),
      joins: [{ ...(first ? after : before), type, on: equal }],
      where: chance(40) ? [condition(here)] : [],
      select: Object.fromEntries(Object.entries(columns_).map(([key, kind]) => [key, hands(kind)])),
    };
    const maxDepth = chance(50) ? 1 + below(3) : undefined;

    return {
      tree: { name, start, next, ...(maxDepth === undefined ? {} : { maxDepth }) },
      columns: maxDepth === undefined ? columns_ : { ...columns_, depth: 'int' },
    };
  }

  /** Rows inside the rows: only the outermost query gives them. */
  function withRows(query: Select): Select {
    const { from, joins, group, distinct, select: selects } = query;
    const own = [from, ...joins].flatMap(({ as, read }) =>
      typeof read === 'string' && COLUMNS[read] ? [{ as, columns: COLUMNS[read], table: read }] : [],
    );

    if (own.length !== joins.length + 1 || group.length || distinct || query.having) return query;
    if (Object.values(selects).some(({ is }) => ['count', 'sum', 'min', 'max'].includes(is))) return query;
    const here: Here = { own, outside: [], names: {}, depth: 1 };

    size = Math.max(size, 6);
    const relates = own.some(({ table }) => RELATIONS[table]);
    const rows = weighed<Expr>([
      [
        relates ? 60 : 0,
        () => {
          const to = relatedTo(here, false)!;
          const { to: table } = RELATIONS[own.find(({ as }) => as === to.of)!.table]![to.relation]!;
          const inside: Here = {
            own: [{ as: to.as, columns: COLUMNS[table]!, table }],
            outside: own,
            names: {},
            depth: 1,
          };
          const single = RELATIONS[own.find(({ as }) => as === to.of)!.table]![to.relation]!.single;

          return {
            is: 'related',
            ...to,
            order: !single && chance(50) ? [direction(sortable(expression(pick(KINDS), { ...inside, depth: 0 }), inside))] : [],
            ...(!single && chance(40) ? { limit: 1 + below(2) } : {}),
            select: selection(shape(3), inside),
          };
        },
      ],
      [
        40,
        () => {
          const gives = shape(2);
          const inner = select(gives, { outside: own, names: {}, depth: 1 }, 'rows');

          return {
            is: pick(['many', 'one'] as const),
            query: { ...inner, order: total(inner.select, gives), limit: chance(50) ? 1 + below(4) : undefined },
          };
        },
      ],
    ]);

    return {
      ...query,
      select: { ...selects, rows },
      // The rows inside are in no order by themselves: the keys say which row comes first.
      order:
        query.order.length || query.limit !== undefined || query.offset !== undefined
          ? [...query.order, ...own.map(({ as }) => ({ by: columnOf(as, 'id'), direction: 'asc' }) as const)]
          : [],
    };
  }

  /** Most joins of an app go by a key. */
  const byKey = (one: Seen, other: Seen, same: boolean): Expr => ({
    is: 'compare',
    operator: 'eq',
    left: chance(70) ? columnOf(one.as, 'id') : pick(columns([one], 'int')),
    right: same && chance(60) ? columnOf(other.as, 'id') : pick(columns([other], 'int')),
  });

  /** What an outer join finds for each row of a table: values, and NULL where it finds none. */
  function gaps(kind: Kind): Select {
    const [first, second] = [source(ALONE), source(ALONE)];

    return {
      ...plain(first.source, { x: pick(columns([second.seen], kind)) }),
      joins: [{ ...second.source, type: 'left', on: byKey(second.seen, first.seen, false) }],
    };
  }

  /** A constant that a query finds beside a row, among the constants of another one. */
  function sameConstant(own: readonly Seen[]): Expr {
    const [as, other] = [alias(), alias()];
    const one: Expr = { is: 'constant', kind: 'int', value: 1 };
    const key = columnOf(as, 'id');

    return {
      is: 'inQuery',
      of: {
        is: 'asValue',
        query: {
          ...plain({ as, read: pick(Object.keys(COLUMNS)) }, { x: one }),
          // With the bound, the first rows find nothing.
          where: [
            { is: 'compare', operator: 'eq', left: columnOf(as, pick(['id', 'n', 'm'])), right: pick(columns(own, 'int')) },
            { is: 'compare', operator: 'gt', left: key, right: { is: 'given', kind: 'int', value: 1 + below(4) } },
          ],
          order: [{ by: key, direction: 'asc' }],
          limit: 1,
        },
      },
      query: plain({ as: other, read: pick(Object.keys(COLUMNS)) }, { x: one }),
    };
  }

  /** Rows that are the same count once before the first ones are left out. */
  function skippedGroups(kind: Kind): Select {
    const { source: from, seen } = source(ALONE);
    const by = pick(columns([seen], kind));

    return {
      ...plain(from, { x: by }),
      ...(chance(50) ? { group: [by] } : { distinct: true }),
      order: [{ by, direction: 'asc' }],
      offset: 1 + below(6),
    };
  }

  /** Few tables and one hard condition. */
  function membership(): Select {
    const [first, second] = [source(ALONE), source(ALONE)];
    const asks = (own: readonly Seen[]): Expr => {
      const around: Around = { outside: own, names: {}, depth: 1 };
      const kind = chance(50) ? 'int' : pick(KINDS);
      const list = () =>
        weighed<Query>([
          [50, () => combined({ x: kind }, around)],
          [35, () => gaps(kind)],
          [15, () => query({ x: kind }, around)],
        ]);
      const here: Here = { own, outside: [], names: {}, depth: 1 };
      const left = chance(20)
        ? valueOfQuery(kind, here)
        : chance(60)
          ? pick(columns([own[0]!], kind))
          : expression(kind, { ...here, depth: 0 });
      const as = alias();
      const found: Expr = weighed<Expr>([
        // The same value on both sides, or none where the query on the left finds no row.
        [12, () => sameConstant(own)],
        [12, () => ({ is: 'exists', query: skippedGroups(kind) })],
        [60, () => ({ is: 'inQuery', of: left, query: list() })],
        [15, () => ({ is: 'exists', query: list() })],
        // The same question as `in()`, asked of the rows of the list.
        [
          25,
          () => ({
            is: 'exists',
            query: {
              ...plain({ as, read: list() }, { x: columnOf(as, 'x') }),
              where: [{ is: 'compare', operator: 'eq', left: columnOf(as, 'x'), right: pick(columns(own, kind)) }],
            },
          }),
        ],
      ]);

      return chance(40) ? { is: 'not', of: found } : found;
    };

    // The condition inside a query that is read like a table.
    if (chance(15)) {
      const as = alias();
      const seen: Seen = { as, columns: { x: 'int', y: 'int' } };

      return {
        ...plain(first.source, { x: columnOf(first.seen.as, 'id'), y: columnOf(as, 'y') }),
        joins: [
          {
            as,
            read: {
              ...plain(second.source, { x: columnOf(second.seen.as, 'id'), y: pick(columns([second.seen], 'int')) }),
              where: [asks([second.seen])],
            },
            type: pick(['left', 'left', 'right', 'inner']),
            on: { is: 'compare', operator: 'eq', left: columnOf(as, 'x'), right: pick(columns([first.seen], 'int')) },
          },
        ],
        ...(chance(30) ? { where: [condition({ own: [first.seen, seen], outside: [], names: {}, depth: 0 })] } : {}),
      };
    }

    const joined = chance(75);
    const own = joined ? [first.seen, second.seen] : [first.seen];
    const equal = byKey(second.seen, first.seen, true);
    const inOn = joined && chance(70);

    return {
      ...plain(first.source, { x: columnOf(first.seen.as, 'id'), ...(joined ? { y: columnOf(second.seen.as, 'id') } : {}) }),
      joins: joined
        ? [
            {
              ...second.source,
              type: pick(['left', 'left', 'left', 'inner', 'right']),
              on: inOn ? { is: 'and', parts: [equal, asks(own)] } : equal,
            },
          ]
        : [],
      where: inOn && chance(85) ? [] : [asks(own)],
    };
  }

  /** What the rows before the written one hold: wrong where an update reads what it has already changed. */
  function before(table: string, name: string): Expr {
    const as = alias();
    const id = columnOf(as, 'id');

    return {
      is: 'asValue',
      query: {
        ...plain({ as, read: table }, { x: columnOf(as, name) }),
        where: [{ is: 'compare', operator: 'lt', left: id, right: columnOf(WRITTEN, 'id') }],
        order: [{ by: id, direction: 'desc' }],
        limit: 1,
      },
    };
  }

  function write(is: Write['is']): Write {
    const table = pick(Object.keys(COLUMNS));
    const seen: Seen = { as: WRITTEN, columns: COLUMNS[table]!, table };
    const here: Here = { own: [seen], outside: [], names: {}, depth: 2 };
    const own = (kind: Kind) => pick(columns([seen], kind));
    // One that can leave out a row by its form, or the write is refused.
    const narrows = weighed<Expr>([
      [40, () => ({ is: 'compare', operator: 'ne', left: columnOf(WRITTEN, 'id'), right: given('int') })],
      [20, () => ({ is: 'compare', operator: pick(['lte', 'gt'] as const), left: own('int'), right: given('int') })],
      [15, () => ({ is: 'isNotNull', of: columnOf(WRITTEN, pick(['n', 't', 'd', 'at'])) })],
      [25, () => ({ is: 'in', of: columnOf(WRITTEN, 'id'), kind: 'int', values: [1, 2, 3, 4, 5].filter(() => chance(70)) })],
    ]);
    const where = [narrows, ...Array.from({ length: 1 + below(2) }, () => condition(here))];

    if (is === 'delete') return { is, table, where };
    const set: Record<string, Expr> = {};

    for (let more = 1 + below(4); more > 0; more--) {
      // Two of one kind, so that one can take the value of the other.
      const name = pick(['n', 'n', 'm', 'm', 't', 'b', 'at', 'u', 'd']);
      const kind = COMMON[name]!;
      const to: Expr = chance(25)
        ? before(table, name)
        : kind === 'decimal'
          ? given(kind)
          : chance(45)
            ? own(kind)
            : expression(kind, here);

      set[name] = name === 'm' ? { is: 'coalesce', of: to.is === 'constant' ? own('int') : to, or: given('int') } : to;
    }

    return { is, table, set, where };
  }

  const around: Around = { outside: [], names: {}, depth: 2 };

  return weighed<Query | Write>([
    [44, membership],
    [
      36,
      () => {
        const made = query(shape(3), around, true);

        return made.is === 'select' && chance(55) ? withRows(made) : made;
      },
    ],
    [10, () => write('update')],
    [10, () => write('delete')],
  ]);
}

/** A table with a key to a row beside it, and the `bigint` columns of the table it leads to. */
const KEYS = [
  { table: 'random_notes', to: 'random_notes', by: 'parent_id', other: ['id', 'team_id', 'parent_id'] },
  { table: 'random_notes', to: 'random_teams', by: 'team_id', other: ['id', 'parent_id'] },
  { table: 'random_tags', to: 'random_notes', by: 'note_id', other: ['id', 'team_id', 'parent_id'] },
] as const;

/**
 * Statements of forms that are built on purpose, which the random ones of
 * {@link randomStatement} build too rarely: an `or` or a `not` over the side of a join that may have no row beside a known
 * key, and a join that a query runs once for each row outside. With `merged` they are of forms of a query that MySQL reads
 * through another one instead: a condition outside a query that it computes on its own, and `exists()` of a named query, with
 * an outer join and without. With `grouped` they are groups that are read for each row outside, with a query in each group.
 * With `alone` they are the one row of an aggregate for each row outside, over some rows or none, with queries beside it
 * and in its `having`, some of them in `sql` of the app. With `key` they are those rows with a condition on the primary key
 * beside the link, and with a limit of 1 or none. With `paged` they are groups in the order of a page, which is by what
 * is computed from grouped columns and from queries that read the group.
 */
export function joinedStatement(seed: number, of: 'joined' | 'merged' | 'grouped' | 'alone' | 'key' | 'paged' = 'joined'): Query {
  const below = numbersFrom(seed);
  const chance = (percent: number) => below(100) < percent;
  const pick = <T>(of: readonly T[]): T => of[below(of.length)]!;
  let aliases = 0;
  const alias = () => `j${++aliases}`;
  const int = (): Expr => ({ is: 'given', kind: 'int', value: 1 + below(5) });
  const compare = (left: Expr, right: Expr, operator: Operator = 'eq'): Expr => ({ is: 'compare', operator, left, right });
  const select = (from: Source, selects: Select['select'], rest: Partial<Select> = {}): Select => ({
    is: 'select',
    from,
    joins: [],
    where: [],
    group: [],
    select: selects,
    distinct: false,
    order: [],
    ...rest,
  });
  const some = () => pick(['eq', 'ne', 'gt', 'lte'] as const);

  function keyed(form: string): Query {
    const { table, to, by, other } = pick(KEYS);
    const [one, two, three] = [alias(), alias(), alias()];
    const key = 1 + below(TABLES[table]!.length);
    const on = compare(columnOf(two, 'id'), columnOf(one, by));
    const right = chance(20);
    const side = pick(other);
    const own = (): Expr =>
      chance(20)
        ? { is: 'in', of: columnOf(one, pick(['n', 'm'])), kind: 'int', values: [1 + below(5)] }
        : compare(columnOf(one, pick(['n', 'm'])), int(), some());
    const theirs = (): Expr => compare(columnOf(two, side), chance(20) ? columnOf(one, by) : int(), some());
    const either = (): Expr =>
      pick<() => Expr>([
        () => ({ is: 'or', parts: [own(), theirs()] }),
        () => ({ is: 'or', parts: [theirs(), own()] }),
        () => ({ is: 'not', of: { is: 'and', parts: [own(), theirs()] } }),
        () => ({ is: 'not', of: theirs() }),
      ])();
    const joined = (rest: Partial<Select>, selects: Select['select'] = { x: columnOf(one, 'id'), y: columnOf(two, 'id') }) =>
      select({ as: right ? two : one, read: right ? to : table }, selects, {
        joins: [{ as: right ? one : two, read: right ? table : to, type: right ? 'right' : 'left', on }],
        form,
        ...rest,
      });
    const known = compare(columnOf(one, 'id'), { is: 'given', kind: 'int', value: key });

    return pick<() => Query>([
      () => joined({ where: [known, either()] }),
      () =>
        joined({
          where: [known],
          joins: [
            { as: right ? one : two, read: right ? table : to, type: right ? 'right' : 'left', on },
            {
              as: three,
              read: table,
              type: 'inner',
              on: { is: 'and', parts: [compare(columnOf(three, 'id'), columnOf(one, 'id')), either()] },
            },
          ],
        }),
      () =>
        joined(
          {
            where: [known],
            group: [columnOf(one, 'id'), columnOf(one, 'n'), columnOf(one, 'm'), columnOf(one, by), columnOf(two, side)],
            having: either(),
          },
          { x: columnOf(one, 'id') },
        ),
      () => {
        const whole = alias();
        const flat = joined({}, { x: columnOf(one, 'id'), y: columnOf(one, pick(['n', 'm'])), z: columnOf(two, side) });
        const outer = (read: string | Query) =>
          select(
            { as: whole, read },
            { x: columnOf(whole, 'x') },
            {
              where: [
                compare(columnOf(whole, 'x'), { is: 'given', kind: 'int', value: key }),
                { is: 'or', parts: [compare(columnOf(whole, 'y'), int(), some()), compare(columnOf(whole, 'z'), int(), some())] },
              ],
            },
          );

        return chance(50) ? outer(flat) : { is: 'with', fresh: false, named: [{ name: 'w1', query: flat }], body: outer('w1') };
      },
      () => ({
        is: pick(['union', 'unionAll'] as const),
        left: joined({ where: [known, either()] }),
        right: joined({ where: [known, either()] }),
        order: [],
      }),
    ])();
  }

  /** `count()` of a query, which stands as a value of the row outside. */
  const counted = (query: Query): Expr => {
    const whole = alias();

    return { is: 'asValue', query: select({ as: whole, read: query }, { x: { is: 'count' } }) };
  };
  /** The row outside, and a value or a condition that asks `query` for each. */
  const asking = (query: (beside?: Expr) => Query, form: string): Select => {
    const outer = alias();
    const id = columnOf(outer, 'id');
    const from = { as: outer, read: pick(['random_loose', 'random_teams', 'random_tags']) };

    return pick<() => Select>([
      () => select(from, { x: id, y: counted(query(id)) }, { form }),
      () => select(from, { x: id, y: counted(query()) }, { form }),
      () => select(from, { x: id }, { where: [compare(columnOf(outer, 'n'), counted(query(id)), some())], form }),
      // It names no row outside.
      () => select(from, { x: id }, { where: [{ is: 'inQuery', of: columnOf(outer, 'n'), query: query() }], form }),
    ])();
  };
  const number = () => pick(['n', 'm'] as const);
  const loose = () => pick(['random_loose', 'random_teams', 'random_tags', 'random_notes'] as const);
  const outerType = () => pick(['left', 'left', 'inner', 'right'] as const);
  /** Rows without some values, by a comparison of a column. */
  const some_ = (as: string): Expr[] => (chance(30) ? [compare(columnOf(as, number()), int(), 'ne')] : []);
  /** A query that another one joins: of one table, or with a join of its own. */
  const found = (): Select => {
    const [first, second] = [alias(), alias()];
    const table = select({ as: first, read: loose() }, { y: columnOf(first, number()) }, { where: some_(first) });

    if (chance(40)) return table;

    return {
      ...table,
      joins: [
        {
          as: second,
          read: loose(),
          type: outerType(),
          on: compare(columnOf(second, number()), columnOf(first, number())),
        },
      ],
      select: { y: columnOf(chance(70) ? first : second, number()) },
    };
  };
  /** The rows of a table or a query with `sources` joined to it, without the one that `beside` names. */
  const rows = (sources: readonly { readonly as: string; readonly read: string | Query }[], beside?: Expr): Select => {
    const first = alias();
    // A query that is read like a table may stand first too.
    const read = beside === undefined && chance(50) ? found() : loose();
    const own = typeof read === 'string' ? number() : 'y';
    let before: Expr = columnOf(first, own);

    return select(
      { as: first, read },
      { x: columnOf(first, typeof read === 'string' ? 'id' : 'y') },
      {
        joins: sources.map((one, at) => {
          const on = compare(columnOf(one.as, 'y'), before);

          before = columnOf(one.as, 'y');

          // One of them is an outer join, or no hint is due.
          return { ...one, type: at === 0 ? pick(['left', 'right'] as const) : outerType(), on };
        }),
        where: beside ? [compare(columnOf(first, 'id'), beside, 'ne')] : [],
      },
    );
  };
  const joinedQueries = () => Array.from({ length: 1 + below(2) }, () => ({ as: alias(), read: found() }));

  /** Values of an `on` that no row holds together, beside an `or` in `where()` that asks the side the join leaves empty. */
  function contradicting(form: string): Select {
    const [outer, inner, between] = [alias(), alias(), alias()];
    const table = pick(['random_teams', 'random_notes', 'random_tags'] as const);
    const key = columnOf(inner, pick(['id', 'id', table === 'random_tags' ? 'note_id' : 'parent_id']));
    const value = 1 + below(5);
    const other = value + 1 + below(3);
    const is = (operator: Operator, to: number) => compare(key, { is: 'given', kind: 'int', value: to }, operator);
    const huge: Expr = { is: 'given', kind: 'decimal', value: 100000000 + below(5) };
    const empty = pick<() => Expr>([
      () => ({ is: 'and', parts: [is('eq', value), is('eq', other)] }),
      () => ({ is: 'and', parts: [is('gt', other), is('lt', value)] }),
      () => ({ is: 'and', parts: [is('eq', value), { is: 'in', of: key, kind: 'int', values: [other] }] }),
      () => ({ is: 'not', of: { is: 'or', parts: [is('ne', value), is('ne', other)] } }),
      () => compare(columnOf(inner, 'd'), huge),
      () => ({ is: 'in', of: columnOf(inner, 'd'), kind: 'decimal', values: [100000000, 200000000] }),
    ])();
    // A `bigint` column that may hold NULL.
    const asked = columnOf(inner, table === 'random_tags' ? pick(['note_id', 'team_id']) : 'parent_id');
    const either = (): Expr => ({
      is: 'or',
      parts: [compare(columnOf(outer, number()), int()), compare(asked, int(), some())],
    });
    const base = { as: outer, read: pick(['random_teams', 'random_notes']) };

    // A value of one `on` reaches a column that another one compares with a column that `where()` holds to one value.
    if (chance(30)) {
      const [key1, next] = [1 + below(5), alias()];

      return select(
        base,
        { x: columnOf(next, 'parent_id') },
        {
          joins: [
            { as: between, read: table, type: 'left', on: compare(columnOf(between, 'id'), columnOf(outer, 'id')) },
            {
              as: next,
              read: pick(['random_teams', 'random_notes'] as const),
              type: 'left',
              on: compare(columnOf(between, 'id'), { is: 'given', kind: 'int', value: key1 + 1 + below(2) }),
            },
          ],
          where: [compare(columnOf(outer, 'id'), { is: 'given', kind: 'int', value: key1 })],
          form,
        },
      );
    }

    // A value of the `on` can reach a column that another one makes equal to it, where nothing shows it.
    if (chance(30))
      return select(
        base,
        { x: columnOf(outer, 'id') },
        {
          joins: [
            { as: between, read: table, type: 'inner', on: compare(columnOf(between, 'id'), columnOf(outer, 'id')) },
            {
              as: inner,
              read: table,
              type: 'left',
              on: { is: 'and', parts: [is('eq', value), compare(columnOf(inner, 'id'), columnOf(between, 'id'))] },
            },
          ],
          where: [compare(columnOf(between, 'id'), { is: 'given', kind: 'int', value: other }), either()],
          form,
        },
      );

    return select(
      base,
      { x: columnOf(outer, 'id') },
      {
        joins: [{ as: inner, read: table, type: 'left', on: empty }],
        where: [either()],
        form,
      },
    );
  }

  /** A list that the `on` of an outer join asks for, which names no row. */
  function listed(form: string): Select {
    const [outer, inner, first, second, third] = [alias(), alias(), alias(), alias(), alias()];
    const read = loose();
    const column = number();
    const copy = (as: string) => {
      const from = alias();

      return { as, read: select({ as: from, read }, { y: columnOf(from, column), z: columnOf(from, number()) }) };
    };
    const inOn = (one: string, to: string) => ({
      type: 'inner' as const,
      on: compare(columnOf(one, pick(['y', 'z'])), columnOf(to, pick(['y', 'z']))),
    });
    // Without an outer join of its own, so that only where it stands asks for the hint.
    const list = select(
      copy(first),
      { x: columnOf(second, 'y') },
      {
        joins: [
          { ...copy(second), ...inOn(second, first) },
          { ...copy(third), ...inOn(third, first) },
        ],
      },
    );

    return select(
      { as: outer, read: loose() },
      { x: columnOf(outer, 'id'), y: columnOf(inner, 'id') },
      {
        joins: [
          {
            as: inner,
            read: loose(),
            type: 'left',
            on: {
              is: 'and',
              parts: [
                compare(columnOf(inner, number()), columnOf(outer, number())),
                { is: 'inQuery', of: columnOf(inner, number()), query: list },
              ],
            },
          },
        ],
        form,
      },
    );
  }

  /** Queries of one table that are joined outer, and counted for each row outside. */
  function copies(form: string): Select {
    const outer = alias();
    // Few values, so that they meet often.
    const read = loose();
    const column = number();
    const copy = () => {
      const inner = alias();

      return { as: alias(), read: select({ as: inner, read }, { y: columnOf(inner, column), z: columnOf(inner, number()) }) };
    };
    const [first, second, third] = [copy(), copy(), copy()];
    const join = (one: ReturnType<typeof copy>, to: string, type: 'left' | 'right') => ({
      ...one,
      type,
      on: compare(columnOf(one.as, pick(['y', 'z'])), columnOf(to, pick(['y', 'z']))),
    });
    const asked = select(
      first,
      { x: columnOf(second.as, 'y') },
      {
        joins: [join(second, first.as, pick(['left', 'left', 'right'])), join(third, first.as, pick(['right', 'right', 'left']))],
        where: [compare(columnOf(pick([first.as, third.as]), pick(['y', 'z'])), columnOf(outer, number()), some())],
      },
    );

    return select({ as: outer, read: loose() }, { x: columnOf(outer, 'id'), y: counted(asked) }, { form });
  }

  /** A check of the key and of a column of the empty side, outside a query with a name or a computed one. */
  function checked(form: string): Query {
    const { table, to, by, other } = pick(KEYS);
    const [one, two, whole] = [alias(), alias(), alias()];
    const side = pick(other.filter((name) => name !== 'id'));
    const owned = (rest: Partial<Select> = {}) =>
      select(
        { as: one, read: table },
        { x: columnOf(one, 'id'), y: columnOf(two, side) },
        { joins: [{ as: two, read: to, type: 'left', on: compare(columnOf(two, 'id'), columnOf(one, by)) }], ...rest },
      );
    const read = pick<() => Query>([
      () => owned({ distinct: true }),
      () => owned({ group: [columnOf(one, 'id'), columnOf(two, side)] }),
      () => ({ is: pick(['union', 'unionAll'] as const), left: owned(), right: owned(), order: [] }),
    ])();
    const outer = (from: string | Query) =>
      select(
        { as: whole, read: from },
        { x: columnOf(whole, 'x'), y: columnOf(whole, 'y') },
        {
          where: [
            compare(columnOf(whole, 'x'), { is: 'given', kind: 'int', value: 1 + below(TABLES[table]!.length) }),
            compare(columnOf(whole, 'y'), int(), some()),
          ],
          form,
        },
      );

    return chance(30) ? { is: 'with', fresh: false, named: [{ name: 'w1', query: read }], body: outer('w1') } : outer(read);
  }

  /** `exists()` of a named query that joins outer and holds its rows to one key, asked beside a join. */
  function existsOfNamed(form: string): Query {
    const { table, to, by } = pick(KEYS);
    const [one, two, row, outer, beside] = [alias(), alias(), alias(), alias(), alias()];
    const inner = select(
      { as: one, read: table },
      { x: columnOf(one, 'id') },
      {
        joins: [{ as: two, read: to, type: 'left', on: compare(columnOf(two, 'id'), columnOf(one, by)) }],
        where: [compare(columnOf(one, 'id'), { is: 'given', kind: 'int', value: 1 + below(TABLES[table]!.length) })],
      },
    );
    const asked: Expr = { is: 'exists', query: select({ as: row, read: 'w1' }, { x: columnOf(row, 'x') }) };
    const from = loose();

    return {
      is: 'with',
      fresh: false,
      named: [{ name: 'w1', query: inner }],
      body: select(
        { as: outer, read: from },
        { x: columnOf(outer, 'id'), y: columnOf(beside, 'id') },
        {
          joins: [
            { as: beside, read: loose(), type: 'inner', on: compare(columnOf(beside, 'id'), columnOf(outer, 'id'), 'lte') },
          ],
          where: [chance(30) ? { is: 'not', of: asked } : asked],
          form,
        },
      ),
    };
  }

  /** `exists()` of a named query of two comparisons, asked for each row of an inner join: no join is outer. */
  function existsBeside(form: string): Query {
    const [one, row, outer, beside] = [alias(), alias(), alias(), alias()];
    const named = select(
      { as: one, read: loose() },
      { x: columnOf(one, 'id') },
      { where: [compare(columnOf(one, 'id'), int(), some()), compare(columnOf(one, 'n'), int(), some())] },
    );
    const asked: Expr = {
      is: 'exists',
      query: select(
        { as: row, read: 'w1' },
        { x: columnOf(row, 'x') },
        {
          where: [
            compare(columnOf(row, 'x'), { is: 'given', kind: 'int', value: 0 }, 'gt'),
            compare(columnOf(row, 'x'), columnOf(outer, 'id'), 'lte'),
          ],
        },
      ),
    };

    return {
      is: 'with',
      fresh: false,
      named: [{ name: 'w1', query: named }],
      body: select(
        { as: outer, read: loose() },
        { x: columnOf(outer, 'id'), y: columnOf(beside, 'id') },
        {
          joins: [
            {
              as: beside,
              read: loose(),
              type: 'inner',
              on: compare(columnOf(beside, 'id'), columnOf(outer, 'id'), pick(['eq', 'lte'])),
            },
          ],
          where: [chance(20) ? { is: 'not', of: asked } : asked],
          form,
        },
      ),
    };
  }

  /** Groups inside a row, with a query that reads the group: as rows, as the first row, and as a sum. */
  function grouped(form: string): Select {
    const [outer, one, two, asked, whole] = [alias(), alias(), alias(), alias(), alias()];
    const { table, to, by } = pick(KEYS);
    const key = columnOf(one, pick(['id', 'id', 'n', 'm', by]));
    const keys = chance(40) ? [key, columnOf(one, number())] : [key];
    const reader: Expr = {
      is: 'asValue',
      query: select(
        { as: asked, read: to },
        { x: { is: 'max', of: columnOf(asked, 'id') } },
        { where: [compare(columnOf(asked, number()), key, some())] },
      ),
    };
    const order = (chance(20) ? [reader, ...keys] : keys).map((by) => ({ by, direction: pick(['asc', 'desc'] as const) }));
    /** An aggregate beside what every row passes, which MySQL folds away with it. */
    const folded: Expr = {
      is: 'or',
      parts: [{ is: 'notIn', of: key, kind: 'int', values: [] }, compare({ is: 'count' }, int(), 'gte')],
    };
    /** Rows of a query or of a relation inside a group. */
    const list = (): Expr => {
      const from = alias();

      // A relation reads the key of its row, which has to be a grouped column.
      return table === 'random_notes' && key.is === 'column' && key.name === 'id' && chance(50)
        ? {
            is: 'related',
            of: one,
            relation: pick(['replies', 'tags']),
            as: from,
            where: [],
            trashed: false,
            order: [],
            select: { x: columnOf(from, 'id') },
          }
        : {
            is: 'many',
            query: select(
              { as: from, read: to },
              { x: columnOf(from, 'id') },
              {
                where: [compare(columnOf(from, number()), key, some())],
                order: [{ by: columnOf(from, 'id'), direction: 'asc' }],
              },
            ),
          };
    };
    const groups = (rest: Partial<Select> = {}, more: Select['select'] = {}): Select =>
      select(
        { as: one, read: table },
        { x: key, y: reader, ...(chance(20) ? { n: { is: 'count' } as const } : {}), ...more },
        {
          joins: chance(50)
            ? [
                {
                  as: two,
                  read: loose(),
                  type: pick(['inner', 'left'] as const),
                  on: compare(columnOf(two, number()), columnOf(one, number())),
                },
              ]
            : [],
          where: [compare(columnOf(one, pick(['id', by])), columnOf(outer, pick(['id', 'm'])))],
          group: keys,
          ...(chance(30) ? { having: chance(50) ? folded : compare(reader, int(), some()) } : {}),
          order,
          ...rest,
        },
      );
    const listed = (): Select['select'] => (chance(30) ? { l: list() } : {});
    const rows = pick<() => Expr>([
      () => ({ is: 'many', query: groups(chance(30) ? { limit: 1 + below(2) } : {}, listed()) }),
      () => ({ is: 'one', query: groups({}, listed()) }),
      () => ({
        is: 'asValue',
        query: select(
          { as: whole, read: groups(chance(60) ? { order: [] } : {}) },
          { x: { is: 'sum', of: columnOf(whole, 'y') } },
        ),
      }),
    ])();

    return select({ as: outer, read: loose() }, { x: columnOf(outer, 'id'), rows }, { form: `${form} ${rows.is}` });
  }

  /** One row of an aggregate for each row outside, over some rows or none, with queries that read the row outside beside it. */
  function alone(form: string, byKey = false): Select {
    const [outer, group, one, whole] = [alias(), alias(), alias(), alias()];
    const { table, to, by } = pick(KEYS);
    const inGroup = chance(25);
    // In a group of it, the row outside is a group: only what it is grouped by can be read.
    const row = inGroup ? group : outer;
    const link = (): Expr => columnOf(row, inGroup ? 'id' : pick(['id', 'id', 'n', 'm']));
    const aggregate = (): Expr =>
      pick<Expr>([{ is: 'count' }, { is: 'max', of: columnOf(one, 'id') }, { is: 'sum', of: columnOf(one, 'm') }]);
    /** One value of the row outside. */
    const value = (): Expr => {
      const from = alias();
      const where = [compare(columnOf(from, number()), link(), some())];

      return pick<() => Expr>([
        () => ({ is: 'countOf', of: row, relation: pick(['replies', 'tags']), as: from, where: [], trashed: false }),
        () => ({
          is: 'asValue',
          query: select({ as: from, read: to }, { x: { is: 'max', of: columnOf(from, 'id') } }, { where }),
        }),
        () => ({
          is: 'asValue',
          query: select(
            { as: from, read: to },
            { x: columnOf(from, number()) },
            { where, order: [{ by: columnOf(from, 'id'), direction: 'desc' }], limit: 1 },
          ),
        }),
      ])();
    };
    const list = (): Expr => {
      const from = alias();
      const related: Expr = {
        is: 'related',
        of: row,
        relation: pick(['replies', 'tags']),
        as: from,
        where: [],
        trashed: false,
        order: [],
        select: { x: columnOf(from, 'id') },
      };

      return chance(50)
        ? related
        : {
            is: pick(['many', 'one'] as const),
            query: select(
              { as: from, read: to },
              { x: columnOf(from, 'id') },
              {
                where: [compare(columnOf(from, number()), link(), some())],
                order: [{ by: columnOf(from, 'id'), direction: 'asc' }],
              },
            ),
          };
    };
    const linked = compare(columnOf(one, pick(['id', by])), link());
    // By a condition on the primary key, MySQL may see that it finds no row before it reads one.
    const found = byKey ? [linked, compare(columnOf(one, 'id'), int(), some())] : [linked];
    const never = [3, 2].map((id) => compare(columnOf(one, 'id'), { is: 'given', kind: 'int', value: id }));
    const inSql = (of: Expr, percent: number): Expr => (chance(percent) ? { is: 'sql', of } : of);
    /** A comparison of an aggregate with a query, or the two in comparisons of their own. */
    const having = (): Expr => {
      const left = inSql(aggregate(), 25);
      const query = inSql(value(), 25);

      return chance(60)
        ? compare(left, query, some())
        : { is: 'and', parts: [compare(left, int(), some()), compare(query, int(), some())] };
    };
    const counted = (more: Select['select'] = {}): Select => {
      const made = select(
        { as: one, read: table },
        {
          k: aggregate(),
          y: inSql(value(), 25),
          ...(chance(40) ? { z: { is: 'coalesce', of: aggregate(), or: inSql(value(), 25) } as const } : {}),
          ...more,
        },
        { where: pick([found, found, never, [...found, ...never]]), ...(chance(30) ? { having: having() } : {}) },
      );

      if (!byKey) return made;
      // `sql` that is one aggregate and no more. Beside a `having` the query may have none of `fn`, which is refused.
      const columns = { ...made.select };

      // No other column aggregates then, so the `sql` alone says that the query has one row.
      if (!made.having && chance(40)) {
        columns.k = { is: 'sql', of: { is: 'count' } };
        delete columns.z;
      }

      return { ...made, select: columns, ...pick([{}, { limit: 1 }, { limit: 1, offset: 0 }]) };
    };
    const listed = (): Select['select'] => (chance(40) ? { l: list() } : {});
    const rows = pick<() => Expr>([
      () => ({ is: 'many', query: counted(listed()) }),
      () => ({ is: 'one', query: counted(listed()) }),
      () => ({
        is: 'asValue',
        query: select({ as: whole, read: counted() }, { x: { is: 'max', of: columnOf(whole, 'y') } }),
      }),
    ])();
    const named = { form: `${form} ${rows.is}` };
    const selects = { x: columnOf(row, 'id'), rows };

    if (!inGroup) return select({ as: outer, read: 'random_notes' }, selects, named);

    return select(
      { as: outer, read: loose() },
      {
        x: columnOf(outer, 'id'),
        groups: {
          is: 'many',
          query: select({ as: group, read: 'random_notes' }, selects, {
            where: [compare(columnOf(group, 'm'), columnOf(outer, 'm'), some())],
            group: [columnOf(group, 'id')],
            order: [{ by: columnOf(group, 'id'), direction: 'asc' }],
          }),
        },
      },
      named,
    );
  }

  /** Groups in the order of a page: by what is computed from grouped columns and from queries that read the group. */
  function paged(form: string): Select {
    const one = alias();
    const { table, to, by } = pick(KEYS);
    // MySQL finds no row by `in()` of UUIDs whose query reads a group of two columns or more, so such a group has them.
    const byUuid = chance(40);
    const grouped = ['id', ...['n', by].filter((name) => (byUuid && name === 'n') || chance(50))];
    const key = (): Expr => columnOf(one, pick(grouped));
    const asked = (): Expr => {
      const from = alias();
      const where = [compare(columnOf(from, number()), key(), some())];

      return pick<() => Expr>([
        () => ({
          is: 'asValue',
          query: select({ as: from, read: to }, { x: { is: 'max', of: columnOf(from, 'id') } }, { where }),
        }),
        () => ({
          is: 'asValue',
          query: select(
            { as: from, read: to },
            { x: columnOf(from, number()) },
            { where, order: [{ by: columnOf(from, 'id'), direction: 'asc' }], limit: 1 },
          ),
        }),
      ])();
    };
    const exists = (): Expr => {
      const from = alias();

      return {
        is: 'exists',
        query: select(
          { as: from, read: to },
          { x: columnOf(from, 'id') },
          { where: [compare(columnOf(from, number()), key(), some())] },
        ),
      };
    };
    /** An aggregate of a query that reads the group inside it, where the column stands for this group. */
    const summing = new Set<Expr>();
    const summed = (): Expr => {
      const from = alias();

      const made: Expr = {
        is: 'asValue',
        query: select(
          { as: from, read: to },
          { x: { is: pick(['sum', 'max', 'min'] as const), of: { is: 'coalesce', of: columnOf(from, number()), or: key() } } },
          { where: [compare(columnOf(from, number()), key(), some())] },
        ),
      };

      summing.add(made);

      return made;
    };
    /**
     * A query that asks for a grouped column in another one. That one has no limit: a limited query in `in()` that selects
     * something of the group two levels up ends MySQL with signal 11.
     */
    const listed = (): Expr => {
      const [from, of] = [alias(), alias()];
      // Of UUIDs, the query of the list reads the group outside.
      const found: Expr = byUuid
        ? {
            is: 'inQuery',
            of: columnOf(from, 'u'),
            query: select({ as: of, read: to }, { x: columnOf(of, 'u') }, { where: [compare(columnOf(of, number()), key())] }),
          }
        : { is: 'inQuery', of: key(), query: select({ as: of, read: to }, { x: columnOf(of, number()) }) };
      const made: Expr = {
        is: 'exists',
        query: select(
          { as: from, read: to },
          { x: columnOf(from, 'id') },
          { where: [chance(40) ? { is: 'not', of: found } : found, compare(columnOf(from, 'id'), int(), some())] },
        ),
      };

      listing.add(made);

      return chance(40) ? { is: 'not', of: made } : made;
    };
    const listing = new Set<Expr>();
    // Not a query beside an aggregate in one value: MySQL 9.7 sorts groups wrongly by that.
    const value = pick<() => Expr>([
      asked,
      asked,
      exists,
      () => ({ is: 'coalesce', of: asked(), or: chance(50) ? key() : int() }),
      () => ({ is: 'coalesce', of: key(), or: int() }),
      () => ({ is: 'isNull', of: chance(50) ? key() : asked() }),
      () => compare(chance(50) ? key() : asked(), int(), some()),
      () => ({ is: 'and', parts: [compare(key(), int(), some()), exists()] }),
      () => ({ is: 'sum', of: columnOf(one, 'm') }),
      key,
      summed,
      listed,
    ]);
    const first = value();
    const selects: Select['select'] = { id: columnOf(one, 'id'), v: first, w: value() };
    const direction = pick(['asc', 'desc'] as const);

    return select({ as: one, read: table }, selects, {
      form: `${form} ${summing.has(first) ? 'aggregate in a query' : listing.has(first.is === 'not' ? first.of : first) ? 'in() in a query' : first.is}`,
      group: grouped.map((name) => columnOf(one, name)),
      ...(chance(30)
        ? { having: chance(30) ? listed() : compare(pick<() => Expr>([() => ({ is: 'count' }), asked, summed])(), int(), some()) }
        : {}),
      order: [...pick([['v'], ['v', 'w']]), 'id'].map((name) => ({ by: selects[name]!, direction, nulls: 'last' as const })),
    });
  }

  if (of === 'paged') return paged('pages of groups by');
  if (of === 'alone') return alone('one row of an aggregate with a query, read by');
  if (of === 'key') return alone('one row of an aggregate by a key, read by', true);
  if (of === 'grouped') return grouped('groups with a query, read by');
  if (of === 'merged')
    return pick<() => Query>([
      () => checked('condition outside a computed query with an outer join'),
      () => existsOfNamed('exists() of a named query with an outer join'),
      () => existsBeside('exists() of a named query without an outer join'),
    ])();

  return pick<() => Query>([
    () => listed('list in the on of an outer join'),
    () => copies('joined queries of one table, once for each row'),
    () => copies('joined queries of one table, once for each row'),
    () => keyed('known key beside or() of an outer join'),
    () => keyed('known key beside or() of an outer join'),
    () => contradicting('contradicting values in the on of an outer join'),
    () => asking((id) => rows(joinedQueries(), id), 'joins of queries, once for each row'),
    () => asking((id) => rows(joinedQueries(), id), 'joins of queries, once for each row'),
    () => ({
      is: 'with',
      fresh: false,
      named: [{ name: 'w1', query: found() }],
      body: asking(
        (id) => rows([{ as: alias(), read: 'w1' }, ...(chance(50) ? joinedQueries() : [])], id),
        'named query with a join, counted for each row',
      ),
    }),
  ])();
}

/** The columns under each alias, as the callbacks of the builder get them. */
type Built = Readonly<Record<string, any>>;

/** A value as an app writes it. */
function plainly(kind: Kind, value: Value): unknown {
  if (value === null) return null;

  return kind === 'time' ? new Date(value as string) : kind === 'decimal' ? String(value) : value;
}

/** Builds statements on `base` with the builder. `used` is told every method that was called. */
export function builderOn(base: any, used: (what: string) => void = () => {}) {
  function query(of: Query, db: any, outside: Built): any {
    if (of.is === 'with') {
      let known = of.fresh ? base : db;

      for (const named of of.named) {
        if ('start' in named) {
          const { name, start, next, maxDepth } = named;

          used('recursiveCte');
          if (maxDepth !== undefined) used('maxDepth');
          known = known.recursiveCte(name, {
            start: (inner: any) => query(start, inner, {}),
            next: (inner: any) => query(next, inner, {}),
            ...(maxDepth === undefined ? {} : { maxDepth }),
          });
        } else {
          used('cte');
          known = known.cte(named.name, (inner: any) => query(named.query, inner, {}));
        }
      }

      return query(of.body, known, outside);
    }

    if (of.is !== 'select') {
      used(of.is);

      const both = query(of.left, db, outside)[of.is]((inner: any) => query(of.right, inner, outside));

      return paged(
        sorted(both, of.order, (row) => ({ [WHOLE]: row })),
        of,
      );
    }

    const { from, joins, where, group, having, select, distinct } = of;

    if (of.form) used(of.form);
    const source = ({ as, read }: Source) => {
      if (typeof read === 'string') return { [as]: read };
      used('query in from()');

      return { [as]: query(read, db, outside) };
    };
    const inside = (row: Built): Built => ({ ...outside, ...row });
    let built = db.from(source(from));

    for (const join of joins) {
      used(`${join.type}Join`);
      built = built[`${join.type}Join`](source(join), (row: Built) => expression(join.on, db, inside(row)));
    }

    for (const part of where) {
      used('where');
      built = built.where((row: Built) => expression(part, db, inside(row)));
    }

    if (group.length) {
      used('groupBy');
      built = built.groupBy((row: Built) => group.map((by) => expression(by, db, inside(row))));
    }

    if (having) {
      used('having');
      built = built.having((row: Built, fn: any) => expression(having, db, inside(row), fn));
    }

    built = sorted(built, of.order, inside).select((row: Built, fn: any) =>
      Object.fromEntries(Object.entries(select).map(([name, by]) => [name, expression(by, db, inside(row), fn)])),
    );
    if (distinct) {
      used('distinct');
      built = built.distinct();
    }

    return paged(built, of);

    function sorted(built: any, order: readonly Order[], named: (row: any) => Built): any {
      for (const { by, direction, nulls } of order) {
        used(nulls ? 'orderBy with nulls' : 'orderBy');
        built = built.orderBy(
          (row: any, fn: any) => expression(by, db, named(row), fn),
          direction,
          ...(nulls ? [{ nulls }] : []),
        );
      }

      return built;
    }

    function paged(built: any, { limit, offset }: Pick<Select, 'limit' | 'offset'>): any {
      if (limit !== undefined) {
        used('limit');
        built = built.limit(limit);
      }

      if (offset !== undefined) {
        used('offset');
        built = built.offset(offset);
      }

      return built;
    }
  }

  function expression(of: Expr, db: any, rows: Built, fn?: any): any {
    const inner = (one: Expr) => expression(one, db, rows, fn);
    const filtered =
      ({ as, where, trashed }: Related, callback: (built: any, row: (row: any) => Built) => any) =>
      (given: any) => {
        const named = (row: any): Built => ({ ...rows, [as]: row });
        let built = trashed ? given.withTrashed() : given;

        for (const part of where) built = built.where((row: any) => expression(part, db, named(row)));

        return callback(built, named);
      };

    if (of.is !== 'column' && of.is !== 'given') used(of.is);
    switch (of.is) {
      case 'column':
        return rows[of.of][of.name];
      case 'constant':
        return constant((of.kind === 'decimal' ? of.value : plainly(of.kind, of.value)) as never);
      case 'given':
        return plainly(of.kind, of.value);
      case 'coalesce':
        return coalesce(inner(of.of), inner(of.or));
      case 'sql':
        return of.of.is === 'count' && !of.of.of ? sql`count(*)` : sql`${inner(of.of)}`;
      case 'count':
      case 'sum':
      case 'min':
      case 'max':
        return of.of ? fn[of.is](inner(of.of)) : fn[of.is]();
      case 'asValue':
        return query(of.query, db, rows).asValue();
      case 'exists':
        return exists(query(of.query, db, rows));
      case 'many':
        return many(query(of.query, db, rows));
      case 'one':
        return one(query(of.query, db, rows));
      case 'countOf':
        return countOf(rows[of.of], of.relation as never, filtered(of, (built) => built) as never);
      case 'has':
        return has(rows[of.of], of.relation as never, filtered(of, (built) => built) as never);
      case 'related':
        return related(
          rows[of.of],
          of.relation as never,
          filtered(of, (built, named) => {
            for (const { by, direction, nulls } of of.order)
              built = built.orderBy((row: any) => expression(by, db, named(row)), direction, ...(nulls ? [{ nulls }] : []));
            if (of.limit !== undefined) built = built.limit(of.limit);

            return built.select((row: any) =>
              Object.fromEntries(Object.entries(of.select).map(([name, by]) => [name, expression(by, db, named(row))])),
            );
          }) as never,
        );
      case 'compare':
        return inner(of.left)[of.operator](inner(of.right));
      case 'in':
      case 'notIn':
        return inner(of.of)[of.is](of.values.map((value) => plainly(of.kind, value)));
      case 'inQuery':
        return inner(of.of).in(query(of.query, db, rows));
      case 'isNull':
      case 'isNotNull':
        return inner(of.of)[of.is]();
      case 'not':
        return not(inner(of.of));
      case 'contains':
        return inner(of.of).contains(of.text);
      case 'and':
        return and(...(of.parts.map(inner) as [any]));
      case 'or':
        return or(...(of.parts.map(inner) as [any]));
    }
  }

  function write(of: Write): any {
    used(of.is);
    const named = (row: any): Built => ({ [WRITTEN]: row });
    const start =
      of.is === 'delete'
        ? base.deleteFrom(of.table)
        : base
            .update(of.table)
            .set((row: any) =>
              Object.fromEntries(Object.entries(of.set).map(([name, by]) => [name, expression(by, base, named(row))])),
            );

    return of.where.reduce((built: any, part) => built.where((row: any) => expression(part, base, named(row))), start);
  }

  return { query: (of: Query) => query(of, base, {}), write };
}
