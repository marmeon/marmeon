/** Queries with a name: what `cte()` and `recursiveCte()` take, and what has to hold so that a recursion ends with the same rows everywhere. */
import type { Dialect } from './dialects.ts';
import { castText, formOf, together, type Form } from './columns.ts';
import { NOT_SENT } from './guard.ts';
import { checkAlias, foldAlias, quotedName } from './names.ts';
import { holdsAggregate, type CteSource, type ExpressionNode, type ParamNode, type SelectNode, type SelfNode } from './nodes.ts';
import { holds, MOST_DIGITS, type ColumnType } from './operands.ts';
import { chainOf } from './sets.ts';
import { Answers, type Walk } from './walk.ts';

/** The column that `maxDepth` adds. */
export const DEPTH = 'depth';
/** The most levels of `maxDepth`. */
export const MOST_DEPTH = 1_000_000;
/** How many queries with a name one query sees, so that what goes through them stays small. A long chain fails in MySQL before that. */
export const MOST_NAMED = 100;

const INT64: Pick<ColumnType, 'min' | 'max'> = { min: -(1n << 63n), max: (1n << 63n) - 1n };

/** A name nobody took: two names that a reader takes for one are one. */
export function checkCteName(method: 'cte' | 'recursiveCte', name: unknown, before: SelectNode['ctes']): asserts name is string {
  if (typeof name !== 'string') throw new TypeError(`${method}() takes a name first, as text: ${method}('recent', …).`);
  checkAlias(name);
  const other = before.find((one) => foldAlias(one.name) === foldAlias(name));

  if (other)
    throw new TypeError(
      `${method}(${quotedName(name)}) has the name of an earlier query (${quotedName(other.name)}), in any letter case: give one of them another name.`,
    );
  if (before.length >= MOST_NAMED)
    throw new TypeError(
      `${method}(${quotedName(name)}) would be one more than the ${MOST_NAMED} queries with a name that a query can see: read some of them with from({ q: query }) instead.`,
    );
}

export interface RecursionOptions {
  readonly start: (db: unknown) => unknown;
  readonly next: (db: unknown) => unknown;
  readonly maxDepth: number | undefined;
}

/** Only a plain object with these keys: `maxdepth` would otherwise be a recursion without a limit. */
export function recursionOptions(name: string, given: unknown): RecursionOptions {
  const call = `recursiveCte(${quotedName(name)}, …)`;
  const prototype: unknown = typeof given === 'object' && given !== null ? Object.getPrototypeOf(given) : undefined;
  const known = ['start', 'next', 'maxDepth'];

  if (
    (prototype !== Object.prototype && prototype !== null) ||
    typeof given !== 'object' ||
    given === null ||
    !Reflect.ownKeys(given).every((key) => known.includes(key as string))
  )
    throw new TypeError(
      `${call} takes { start: (db) => query, next: (db) => query }, and maxDepth beside them where the depth is limited, and nothing else.`,
    );
  const { start, next, maxDepth } = given as { start?: unknown; next?: unknown; maxDepth?: unknown };

  for (const [key, build] of Object.entries({ start, next }))
    if (typeof build !== 'function') throw new TypeError(`${call} takes a function for ${key} that gives a query.`);
  if (
    maxDepth !== undefined &&
    (typeof maxDepth !== 'number' || !Number.isInteger(maxDepth) || maxDepth < 1 || maxDepth > MOST_DEPTH)
  )
    throw new TypeError(
      `maxDepth of ${call} is a whole number from 1 to ${MOST_DEPTH}: how many steps from the rows of start the deepest row is.`,
    );

  return { start, next, maxDepth } as RecursionOptions;
}

/** Whether a source is the rows of the recursion that `next` is written for. */
export const readsSelf = (source: SelectNode['from'], self: SelfNode): source is CteSource =>
  source.kind === 'cte' && source.of === self;

/**
 * Refuses what one database takes, another gets wrong and a third refuses. How a query deeper in `next` reads the recursion is
 * refused where it is written.
 */
export function checkNext(name: string, self: SelfNode, node: SelectNode): void {
  const refuse = (what: string): never => {
    throw new TypeError(`next of recursiveCte(${quotedName(name)}) ${what} ${NOT_SENT}`);
  };
  const { from, joins, columns, distinct, group, having, order, limit, offset, lock } = node;

  if (from.kind === 'combined')
    refuse(
      'puts queries together, which not every database takes there: write one query, with or() in its condition, or put them together in start.',
    );
  if (lock !== undefined)
    refuse(
      `has a lock, which is refused over a query with a name and in it: lock the rows with a query of their own, by their keys, after reading ${quotedName(name)}.`,
    );
  const more = [
    distinct && 'distinct()',
    group.length > 0 && 'groupBy()',
    having !== undefined && 'having()',
    order.length > 0 && 'orderBy()',
    limit !== undefined && 'limit()',
    offset !== undefined && 'offset()',
    columns !== 'all' && columns.some(({ of }) => holdsAggregate(of)) && 'an aggregate',
  ].find((found) => found !== false);

  if (more)
    refuse(
      `has ${more}, which would be that of one step and not of the whole: write it in the query that reads ${quotedName(name)}. Each row is there once already.`,
    );
  // SQLite before 3.54 refuses most right joins in the recursive part, also of tables beside the name.
  if (joins.some(({ type }) => type === 'right'))
    refuse(
      'has rightJoin(), which not every database takes in a recursion: write the tables the other way round, with leftJoin().',
    );
  if (joins.some(({ type }) => type === 'full'))
    refuse('has fullJoin(), which not every database takes in a recursion: join with leftJoin() or innerJoin().');
  const sources = [from, ...joins.map((joined) => joined.source)];
  const count = sources.filter((source) => readsSelf(source, self)).length;

  if (count !== 1)
    refuse(
      `reads ${quotedName(name)} ${count ? 'more than once' : 'in neither its from() nor a join'}: it takes the rows of the step before exactly once, db.from({ t: ${quotedName(name)} }).innerJoin(…).`,
    );
  if (joins.find(({ source }) => readsSelf(source, self))?.type === 'left')
    refuse(
      `reads ${quotedName(name)} on the side of an outer join that may have no row, where the databases differ: use innerJoin(), or leftJoin() with the other table on its right.`,
    );
}

/**
 * Why a recursion without `maxDepth` ends, also where the rows form a circle: each step has to find a row that is new, and there are only so
 * many rows that can be made of the values the tables hold. SECURITY: so `next` hands on values and computes none. A query read like a table is
 * looked through, since a database may compute what it gives again in every step.
 */
export const handsOn = (node: ExpressionNode): boolean => given.ask((walk) => isGiven(node, walk));

const given = new Answers(true);

function isGiven(node: ExpressionNode | ParamNode, walk: Walk): boolean {
  switch (node.kind) {
    case 'param':
    case 'constant':
    // No value of a recursion: the guard says why.
    case 'revealed':
      return true;
    case 'coalesce':
      return isGiven(node.of, walk) && isGiven(node.fallback, walk);

    case 'column': {
      const { source, name } = node;

      switch (source.kind) {
        case 'source':
        case 'related':
          return true;
        case 'derived':
          return givesOn(source.query, name, walk);
        case 'combined':
          return chainOf(source).queries.every((query) => givesOn(query, name, walk));

        case 'cte': {
          const of = source.of.kind === 'self' ? walk.recursionOf(source.of) : walk.enter(source.of);

          // The rows of the step before, of the recursion that is asked about.
          if (!of) return true;
          // The depth of a finished recursion ends at its maxDepth, so it is one of few values.
          if (name === DEPTH && of.recursion?.maxDepth !== undefined) return true;

          return givesOn(of.query, name, walk) && (!of.recursion || givesOn(of.recursion.next, name, walk));
        }

        default:
          source satisfies never;

          return false;
      }
    }

    default:
      return false;
  }
}

/** {@link handsOn} for a column of a query. */
const givesOn = (query: SelectNode, name: string, walk: Walk): boolean =>
  given.at(query, name, walk, () => {
    const { columns, from } = query;
    const at = (source: SelectNode['from']) => isGiven({ kind: 'column', source, name }, walk);

    if (columns === 'all') return at(from);
    const named = columns.find((out) => out.of.kind !== 'all' && out.name === name);

    return named
      ? isGiven(named.of, walk)
      : columns.some(({ of }) => of.kind === 'all') && columns.every(({ of }) => of.kind !== 'all' || at(of.of));
  });

/**
 * Whether the types say that an output is secret again for who reads it: then `all()`, and a query without `select()`, leave it out. One that is
 * secret for another reason is refused there, since the types promise it.
 */
export function isMarked({ columns, from }: SelectNode, name: string): boolean {
  if (columns === 'all') return from.kind === 'combined' && chainOf(from).queries.some((query) => isMarked(query, name));
  const of = columns.find((out) => out.of.kind !== 'all' && out.name === name)?.of;

  return of !== undefined && marked(of);
}

function marked(node: ExpressionNode | ParamNode): boolean {
  if (node.kind === 'revealed') return true;
  if (node.kind === 'coalesce') return marked(node.of) || marked(node.fallback);
  if (node.kind !== 'select') return false;
  if (node.columns !== 'all') return node.columns.some(({ of }) => marked(of));

  return node.from.kind === 'combined' && chainOf(node.from).queries.some(marked);
}

/** What `start` or `next` gives under one name. */
export interface Side {
  readonly type: ColumnType;
  readonly label: string;
}

/**
 * The one type a column of a recursion has, and how both queries have to give it. Always the same cast on both: Postgres refuses two types that
 * differ at all, and MySQL takes that of `start` and cuts, rounds or refuses what `next` gives.
 */
export function agreed(
  name: string,
  cte: string,
  [start, next]: readonly [Side, Side],
  dialect: Dialect,
  managed: boolean,
  bounded: boolean,
): { readonly type: ColumnType; readonly forms: readonly [Form | undefined, Form | undefined] } {
  const refuse = (why: string): never => {
    throw new TypeError(`${quotedName(name)} of recursiveCte(${quotedName(cte)}) ${why} ${NOT_SENT}`);
  };

  for (const { type, label } of [start, next]) {
    const join = `read it for the rows the recursion gives, with a join on their key.`;

    if (type.class === 'rows') refuse(`holds the rows of a relation (${label}), which a recursion cannot give: ${join}`);
    if (type.class === 'json') refuse(`holds JSON (${label}), which the databases compare differently: ${join}`);
    if (type.class === 'bytes')
      refuse(`holds bytes (${label}), which MySQL would pad or refuse by the length of the first ones: ${join}`);
    if (type.class === 'other')
      refuse(`holds the type "${type.declared}" (${label}), which the builder does not compare: ${join}`);
  }

  const both =
    start.type.class === 'null' ? next.type : next.type.class === 'null' ? start.type : together(start.type, next.type);

  if (!both) {
    if (start.type.class !== 'sql' && next.type.class !== 'sql')
      return refuse(
        `holds ${holds(start.type)} in start (${start.label}) and ${holds(next.type)} in next (${next.label}): give what is of one kind the same name.`,
      );
    const [ours, other] = start.type.class === 'sql' ? ['start', next] : ['next', start];
    // Without maxDepth next computes nothing, so sql in both is refused: only start can change.
    const advice = bounded
      ? 'write the column in sql`…` with the same cast in both.'
      : 'select in start what next hands on, a column or constant(), or add maxDepth and write the column in sql`…` with the same cast in both.';

    return refuse(
      `comes from SQL of your own in ${ours} and holds ${holds(other.type)} in ${ours === 'start' ? 'next' : 'start'} (${other.label}). Nobody knows the type of what your SQL gives, and a database that takes it for another one changes the values without a word: ${advice}`,
    );
  }

  if (both.class === 'null') return { type: both, forms: [undefined, undefined] };
  if (both.class === 'sql') {
    // Postgres and MySQL make text of such a NULL before they see the other query.
    if (start.type.class === 'null')
      refuse(
        `is constant(null) in start and SQL of your own in next, whose type nobody knows: write sql\`cast(null as …)\` in start.`,
      );

    return { type: both, forms: [undefined, undefined] };
  }

  const wide = both.class === 'integer' && [start.type, next.type].some((type) => type.summed || (type.max ?? 0n) > INT64.max!);
  const type: ColumnType =
    both.class === 'integer' ? { class: 'integer', ...INT64, ...(wide && { max: 1n << 64n, summed: true }) } : both;

  if (dialect.driver === 'mysql' && type.class === 'decimal' && type.digits! > MOST_DIGITS)
    refuse(`would need ${type.digits} digits to hold the decimals of start and next, and MySQL keeps ${MOST_DIGITS}.`);
  if (dialect.driver === 'sqlite') {
    const meeting = { name, operators: ['union'], dialect, managed } as const;
    const form = ({ type: of, label }: Side): Form | undefined => {
      const one = formOf({ type: of, label, constant: undefined, compared: true }, type, meeting, refuse);

      if (type.class !== 'text' || one?.kind === 'text') return one;

      // A column can have a collation of its own, by which two texts are one: what hangs on the second would be missing.
      return { kind: 'cast', once: true, write: (text) => `${one ? one.write(text) : text} collate binary` };
    };

    return { type, forms: [form(start), form(next)] };
  }

  const form: Form = { kind: 'cast', once: true, write: castText(type, wide, dialect.driver) };

  return { type, forms: [form, form] };
}
