/**
 * Writes the text of a read from its tree. Every name comes from the schema or was checked, every value is bound, and
 * every other piece of text is one of this file or of `dialects.ts`. Every column is checked by `guard.ts` where it is written.
 */
import type { SchemaMetadata } from '../metadata.ts';
import { below, checkColumn, mayStand, type Naming, type Position } from './guard.ts';
import { decoding } from './decode.ts';
import { dialectOf, type Dialect } from './dialects.ts';
import { checkOutputName, columnTypeName, foldAlias, quotedName, tableOf } from './names.ts';
import type {
  ColumnNode,
  CompareNode,
  Comparison,
  ContainsNode,
  EqualsHashNode,
  ExpressionNode,
  InNode,
  JoinType,
  LogicNode,
  OrderDirection,
  OrderNode,
  ParamNode,
  RevealedNode,
  SelectNode,
  Source,
} from './nodes.ts';
import { assertComparable, bound, checkHash, columnTypeOf, comparable, foldSearch, holds, type ColumnType } from './operands.ts';
import type { Written } from './statement.ts';

// Every word of the tree that becomes text is looked up here: a node made by hand, or by a JavaScript caller, holds any.
const OPERATORS: Readonly<Record<Comparison, string>> = Object.freeze({
  eq: '=',
  ne: '<>',
  lt: '<',
  lte: '<=',
  gt: '>',
  gte: '>=',
});
const JOINS: Readonly<Record<JoinType, string>> = Object.freeze({
  inner: 'inner join',
  left: 'left join',
  right: 'right join',
  full: 'full join',
});
const LOGIC: Readonly<Record<LogicNode['operator'], LogicNode['operator']>> = Object.freeze({ and: 'and', or: 'or' });
const DIRECTIONS: Readonly<Record<OrderDirection, OrderDirection>> = Object.freeze({ asc: 'asc', desc: 'desc' });
const NULLS: Readonly<Record<OrderNode['nulls'], OrderNode['nulls']>> = Object.freeze({ first: 'first', last: 'last' });
const UNKNOWN = 'The query holds a part this renderer does not know, so it was not sent.';

function word<Table extends Readonly<Record<string, string>>, Key extends keyof Table & string>(
  table: Table,
  key: Key,
): Table[Key] {
  // A string only: anything else is turned into one for the lookup and again for the text.
  if (typeof key !== 'string' || !Object.hasOwn(table, key)) throw new TypeError(UNKNOWN);

  return table[key];
}

const BOOLEAN: ColumnType = { class: 'boolean' };
const MAX_LETTERS = 64;

interface Piece {
  readonly text: string;
  readonly type: ColumnType;
  readonly nullable: boolean;
  /** What a message calls it. */
  readonly label: string;
  /** A secret column the query asked for is part of it. */
  readonly secret: boolean;
  /** A condition that leaves out nothing. Required, so that it is never read from the prototype, as no part of a piece is. */
  readonly always: boolean;
}

/**
 * A source as a select reads it. `source` is what a column is matched by; its words are copied once, so that what is checked
 * is what is written.
 */
interface Entry {
  readonly source: Source;
  readonly table: string;
  readonly alias: string;
  readonly named: boolean;
  nullable: boolean;
}

interface Scope {
  readonly sources: readonly Entry[];
  /** How many of them the part being written may name: an `on` sees no later join. */
  visible: number;
}

interface Selected {
  readonly name: string;
  readonly piece: Piece;
}

export interface Rendered extends Written {
  /**
   * The output names whose value a revealed column is part of: all of them where a select with an outer join has one in any
   * `on`, which can decide what is NULL.
   */
  readonly secrets: ReadonlySet<string>;
}

export function render(query: SelectNode, metadata: SchemaMetadata): Rendered {
  return new Rendering(metadata).statement(query);
}

/** One run. Everything it collects is its own, and nothing is kept on the nodes. */
class Rendering {
  readonly #metadata: SchemaMetadata;
  readonly #dialect: Dialect;
  readonly #parameters: unknown[] = [];
  readonly #tables = new Set<string>();
  readonly #scopes: Scope[] = [];
  /** How often a column asked for with `reveal()` was written. */
  #reveals = 0;
  /** A value was asked for by name: with `reveal()`, or compared with `equalsHash()`. */
  #asked = false;

  constructor(metadata: SchemaMetadata) {
    this.#metadata = metadata;
    this.#dialect = dialectOf(metadata.driver);
  }

  statement(query: SelectNode): Rendered {
    const { text, outputs } = this.#select(query, 'output', true);

    return {
      sql: text,
      parameters: this.#parameters,
      ...decoding(
        outputs.map(({ name, piece }) => ({ name, type: piece.type })),
        this.#dialect,
      ),
      tables: [...this.#tables],
      appText: false,
      askedSecret: this.#asked,
      secrets: new Set(outputs.filter(({ piece }) => piece.secret).map(({ name }) => name)),
    };
  }

  #bind(value: unknown): string {
    this.#parameters.push(value);

    return this.#dialect.placeholder(this.#parameters.length);
  }

  #select(node: SelectNode, position: Position, top: boolean): { text: string; outputs: readonly Selected[] } {
    const scope = this.#scopeOf(node);
    const conditions = below(position, 'condition');
    const sorting = below(position, 'order');

    this.#scopes.push(scope);
    try {
      // The list comes first in the text and may name every source.
      scope.visible = scope.sources.length;
      const outputs = this.#outputs(node, position, top);
      const list = outputs.map(({ name, piece }) => `${piece.text} as ${this.#dialect.quote(name)}`).join(', ');

      scope.visible = 1;
      const parts = [`select ${list} from ${this.#table(scope.sources[0]!)}`];
      // With an outer join, a secret in any `on` can decide which columns are NULL: in that of an inner join too, whose rows a
      // later join keeps or fills up. Then every output tells something about it.
      let outer = false;
      let asked = false;

      for (const [index, join] of node.joins.entries()) {
        const { type } = join;
        const keyword = word(JOINS, type);

        if (type === 'full' && !this.#dialect.fullJoin)
          throw new TypeError('MySQL has no full join, so the query was not sent: use a left join, or two queries.');
        const table = this.#table(scope.sources[index + 1]!);

        scope.visible++;
        const reveals = this.#reveals;
        const on = this.#condition(join.on, conditions, `${type}Join() takes a condition for on`);

        if (type !== 'inner') outer = true;
        if (this.#reveals > reveals) asked = true;

        parts.push(`${keyword} ${table} on ${on.text}`);
      }

      const where = this.#where(node.where, conditions);

      if (where) parts.push(`where ${where}`);
      if (node.order.length) parts.push(`order by ${node.order.map((by) => this.#order(by, sorting)).join(', ')}`);
      const limit = node.limit === undefined ? undefined : this.#bind(node.limit);
      const offset = node.offset === undefined ? undefined : this.#bind(node.offset);
      const page = this.#dialect.page(limit, offset);

      if (page) parts.push(page);

      return {
        text: parts.join(' '),
        outputs: outer && asked ? outputs.map(({ name, piece }) => ({ name, piece: { ...piece, secret: true } })) : outputs,
      };
    } finally {
      this.#scopes.pop();
    }
  }

  #scopeOf(node: SelectNode): Scope {
    const entry = (source: Source, nullable: boolean): Entry => {
      const { table, alias, named } = source;

      // Such a source is written by its table and its columns by its alias: checked against one table, read from another.
      if (!named && alias !== table) throw new TypeError(UNKNOWN);

      return { source, table, alias, named, nullable };
    };
    const sources = [entry(node.from, false)];

    for (const { type, source } of node.joins) {
      if (type === 'right' || type === 'full') for (const earlier of sources) earlier.nullable = true;
      sources.push(entry(source, type === 'left' || type === 'full'));
    }

    const taken = new Map<string, string>();

    for (const open of this.#scopes) for (const { alias } of open.sources) taken.set(foldAlias(alias), alias);
    for (const { alias } of sources) {
      const folded = foldAlias(alias);
      const other = taken.get(folded);

      // SQLite reads an outer `"u"` inside a select on `"U"` as the inner table.
      if (other !== undefined)
        throw new TypeError(
          `The alias ${quotedName(alias)} is used twice in what this query can see (${quotedName(other)}), in any letter case: give one of them another name.`,
        );
      taken.set(folded, alias);
    }

    return { sources, visible: 1 };
  }

  /** The only place that brings a table into the statement, so every one is recorded. */
  #table({ table, alias, named }: Entry): string {
    tableOf(this.#metadata, table);
    this.#tables.add(table);
    const name = this.#dialect.quote(table);

    return named ? `${name} as ${this.#dialect.quote(alias)}` : name;
  }

  #checkKept(name: string): void {
    if (this.#dialect.keepsName(name, this.#metadata.serverEncoding)) return;

    throw new TypeError(
      `${quotedName(name)} cannot be the name of a selected value: Postgres may cut it at 63 bytes of the encoding of this database, so the query was not sent. Use a shorter name, or one of ASCII.`,
    );
  }

  #outputs(node: SelectNode, position: Position, top: boolean): readonly Selected[] {
    if (node.columns !== 'all')
      return node.columns.map((out) => {
        this.#checkKept(out.name);

        return { name: out.name, piece: this.#expression(out.of, position) };
      });
    if (!top) throw new TypeError('A query used as a value selects exactly one column.');
    const { source, table } = this.#scopes.at(-1)!.sources[0]!;

    tableOf(this.#metadata, table);
    // `columns` holds no secret column.
    const names = this.#metadata.columns.get(table) ?? [];

    if (!names.length) throw new TypeError(`The table "${table}" has no column that can be read, so the query was not sent.`);

    return names.map((name) => {
      checkOutputName(name);
      this.#checkKept(name);

      return { name, piece: this.#column({ kind: 'column', source, name }, 'column', position) };
    });
  }

  #expression(node: ExpressionNode, position: Position): Piece {
    // Read once: what is checked is what is written.
    const { kind } = node;

    // The column names itself in the refusal of the two that ask for one.
    if (kind === 'revealed') return this.#revealed(node, position);
    if (kind === 'equals-hash') return this.#equalsHash(node, position);
    if (!mayStand(position, kind)) throw new TypeError(UNKNOWN);

    switch (kind) {
      case 'column':
        return this.#column(node, 'column', position);
      case 'compare':
        return this.#compare(node, position);
      case 'logic':
        return this.#logic(node, position);
      case 'null-check': {
        const of = this.#operand(node.of, position);

        return condition(`${of.text} is ${node.not ? 'not ' : ''}null`, false, [of]);
      }

      case 'in':
        return this.#in(node, position);
      case 'contains':
        return this.#contains(node, position);
      case 'select': {
        const reveals = this.#reveals;
        const { text, outputs } = this.#select(node, position, false);

        if (outputs.length !== 1) throw new TypeError('A query used as a value selects exactly one column.');
        const { piece } = outputs[0]!;

        // Its conditions decide the value too, so a secret in any part of it counts.
        return {
          text: `(${text})`,
          type: piece.type,
          nullable: true,
          label: piece.label,
          secret: this.#reveals > reveals,
          always: false,
        };
      }

      default:
        node satisfies never;
        throw new TypeError(UNKNOWN);
    }
  }

  /** The one part a query reads a secret with. */
  #revealed({ of }: RevealedNode, position: Position): Piece {
    const piece = this.#column(columnNode(of), 'revealed', position);

    this.#reveals++;
    this.#asked = true;

    return { ...piece, secret: true };
  }

  #equalsHash({ of, hash }: EqualsHashNode, position: Position): Piece {
    const column = this.#column(columnNode(of), 'equals-hash', position);
    const { value } = hash;

    if (column.type.class !== 'text' && column.type.class !== 'bytes')
      throw new TypeError(
        `equalsHash() compares a hash kept as text or bytes, and ${column.label} holds ${holds(column.type)}, so the query was not sent.`,
      );
    checkHash(value);
    this.#asked = true;

    const same = `${column.text} = ${this.#bind(bound(value, column.type, column.label, this.#dialect))}`;

    // No part of it is a secret: whoever asks holds the hash, and nobody can work towards one. Never NULL, which would tell
    // that the column holds nothing, whatever the schema says: SQLite takes NULL in a text primary key.
    return condition(`(${column.text} is not null and ${same})`, false, []);
  }

  #operand(node: ExpressionNode, position: Position): Piece {
    const piece = this.#expression(node, position);

    return node.kind === 'column' || node.kind === 'revealed' || node.kind === 'select'
      ? piece
      : { ...piece, text: `(${piece.text})` };
  }

  #compare({ operator, left: of, right }: CompareNode, position: Position): Piece {
    const sign = word(OPERATORS, operator);
    const mark = this.#parameters.length;
    const left = this.#operand(of, position);
    const { instant, uuidAsText } = this.#dialect;

    if (instant && left.type.class === 'time') {
      this.#parameters.length = mark;

      return this.#instants(of, left, operator, right, position);
    }

    const uuids = uuidAsText && left.type.class === 'uuid';

    if (right.kind === 'param') {
      const value = bound(right.value, left.type, left.label, this.#dialect) as string;

      if (uuids && operator === 'eq') return this.#anyForm(left, [[right.value as string, value]]);
      if (uuids && operator === 'ne') return condition(`lower(${left.text}) <> ${this.#bind(value)}`, left.nullable, [left]);
      // The stored text sorts by its letter case, and lower case is what an order can be written against.
      if (uuids && operator !== 'eq' && right.value !== value)
        throw new TypeError(
          `${left.label} holds UUIDs kept as text and cannot be ordered against a UUID with capitals: write it in lower case. The query was not sent.`,
        );

      return condition(`${left.text} ${sign} ${this.#bind(value)}`, left.nullable, [left]);
    }

    const other = this.#operand(right, position);

    comparable(left.type, other.type, [left.label, other.label]);
    const nullable = left.nullable || other.nullable;

    return uuids && operator === 'ne'
      ? condition(`lower(${left.text}) <> lower(${other.text})`, nullable, [left, other])
      : condition(`${left.text} ${sign} ${other.text}`, nullable, [left, other]);
  }

  /** A UUID may be stored in either letter case: the given form, lower case and upper case are each looked for. */
  #anyForm(left: Piece, values: readonly (readonly [given: string, lower: string])[]): Piece {
    const forms = [...new Set(values.flatMap(([given, lower]) => [given, lower, lower.toUpperCase()]))];
    const list = forms.map((form) => this.#bind(form)).join(', ');

    return condition(`${left.text} ${forms.length === 1 ? `= ${list}` : `in (${list})`}`, left.nullable, [left]);
  }

  /** A comparison of two times by their instant. A stored text that is no time gives NULL. */
  #instants(of: ExpressionNode, left: Piece, operator: Comparison, right: ExpressionNode | ParamNode, position: Position): Piece {
    const write = () => this.#operand(of, position).text;

    if (right.kind !== 'param') {
      const first = this.#instant(write);
      const mark = this.#parameters.length;
      const other = this.#operand(right, position);

      comparable(left.type, other.type, [left.label, other.label]);
      this.#parameters.length = mark;
      const second = this.#instant(() => this.#operand(right, position).text);

      return condition(`${first} ${word(OPERATORS, operator)} ${second}`, true, [left, other]);
    }

    const value = bound(right.value, left.type, left.label, this.#dialect) as string;
    const bounds = this.#bounds(write, operator === 'ne' ? [] : [value], {
      from: operator === 'eq' || operator === 'gt' || operator === 'gte',
      until: operator === 'eq' || operator === 'lt' || operator === 'lte',
    });
    const test = `${this.#instant(write)} ${word(OPERATORS, operator)} ${this.#bind(value)}`;

    return condition(`(${[...bounds, test].join(' and ')})`, true, [left]);
  }

  #instant(write: () => string): string {
    return this.#dialect.instant!(write);
  }

  /**
   * Coarse bounds on the bare column, so that an index still serves. A stored offset is below a day, so the day of the stored
   * text is at most one off the day of its instant, and a day that does not exist is read as up to three later (February 31 is
   * March 3): from four days before the earliest value to before the second day after the latest.
   */
  #bounds(write: () => string, values: readonly string[], sides: { from: boolean; until: boolean }): string[] {
    if (!values.length) return [];
    const sorted = values.toSorted();
    const low = sides.from ? dayFrom(sorted[0]!, -4) : undefined;
    const high = sides.until ? dayFrom(sorted.at(-1)!, 2) : undefined;
    const bounds: string[] = [];

    if (low !== undefined) bounds.push(`${write()} >= ${this.#bind(low)}`);
    if (high !== undefined) bounds.push(`${write()} < ${this.#bind(high)}`);

    return bounds;
  }

  /** The only place that writes a column, so every one is checked: also one of a part that is dropped again, or written twice. */
  #column({ source, name }: ColumnNode, naming: Naming, position: Position): Piece {
    let found: Entry | undefined;

    for (let depth = this.#scopes.length - 1; depth >= 0 && !found; depth--) {
      const { sources, visible } = this.#scopes[depth]!;

      found = sources.slice(0, visible).find((entry) => entry.source === source);
    }

    if (!found)
      throw new TypeError(
        `The column ${quotedName(`${source.table}.${name}`)} belongs to a source that is not part of this query, or is joined later: use the sources its own callback gets.`,
      );
    const metadata = this.#metadata;
    const { table, alias, nullable } = found;
    const type = columnTypeName(metadata, table, name);

    checkColumn(metadata, table, name, naming, position);

    return {
      text: `${this.#dialect.quote(alias)}.${this.#dialect.quote(name)}`,
      // A managed connection names the Postgres type, whatever its driver.
      type: columnTypeOf(type, metadata.managed ? 'pgsql' : metadata.driver),
      nullable: nullable || (metadata.nullable.get(table)?.has(name) ?? true),
      label: `${table}.${name}`,
      secret: false,
      always: false,
    };
  }

  #condition(node: ExpressionNode, position: Position, takes: string): Piece {
    const piece = this.#expression(node, position);

    // MySQL and SQLite would take a number as true.
    if (piece.type.class !== 'boolean') throw new TypeError(`${takes}, and ${piece.label} holds ${holds(piece.type)}.`);

    return piece;
  }

  /** The parts of the outer `and`, without those that leave out nothing. */
  #where(node: ExpressionNode | undefined, position: Position): string | undefined {
    if (!node) return undefined;
    // An `and` without a part stays whole, so that it is refused and not left out.
    const parts = node.kind === 'logic' && node.operator === 'and' && node.parts.length ? node.parts : [node];
    const texts = parts
      .map((part) => this.#condition(part, position, 'where() takes a condition'))
      .filter((piece) => !piece.always)
      .map((piece) => piece.text);

    return texts.length > 1 ? `(${texts.join(' and ')})` : texts[0];
  }

  #logic({ operator: given, parts }: LogicNode, position: Position): Piece {
    const operator = word(LOGIC, given);

    if (!parts.length) throw new TypeError(`An "${operator}" without a part is no condition, so the query was not sent.`);
    const pieces = parts.map((part) => this.#condition(part, position, `${operator}() takes a condition`));
    const text = pieces.map((piece) => piece.text).join(` ${operator} `);

    return condition(
      pieces.length > 1 ? `(${text})` : text,
      pieces.some((piece) => piece.nullable),
      pieces,
    );
  }

  #in({ left: of, values, not }: InNode, position: Position): Piece {
    const mark = this.#parameters.length;
    const left = this.#operand(of, position);

    assertComparable(left.type, left.label);
    if (!values.length) {
      // Postgres and MySQL take no empty list. The left side was written to be checked, and is dropped.
      this.#parameters.length = mark;

      return condition(not ? '1 = 1' : '1 = 0', false, [left]);
    }

    const checked = values.map(({ value }) => bound(value, left.type, left.label, this.#dialect));
    const keyword = not ? 'not in' : 'in';
    const list = (given: readonly unknown[]) => given.map((value) => this.#bind(value)).join(', ');

    if (this.#dialect.instant && left.type.class === 'time') {
      this.#parameters.length = mark;
      const write = () => this.#operand(of, position).text;
      const bounds = this.#bounds(write, not ? [] : (checked as string[]), { from: true, until: true });
      const test = `${this.#instant(write)} ${keyword} (${list(checked)})`;

      return condition(`(${[...bounds, test].join(' and ')})`, true, [left]);
    }

    if (this.#dialect.uuidAsText && left.type.class === 'uuid') {
      const lower = checked as string[];

      if (!not)
        return this.#anyForm(
          left,
          values.map(({ value }, index) => [value as string, lower[index]!]),
        );

      return condition(`lower(${left.text}) not in (${list([...new Set(lower)])})`, left.nullable, [left]);
    }

    return condition(`${left.text} ${keyword} (${list(checked)})`, left.nullable, [left]);
  }

  #contains({ of, text }: ContainsNode, position: Position): Piece {
    const mark = this.#parameters.length;
    const column = this.#operand(of, position);

    assertComparable(column.type, column.label);
    if (column.type.class !== 'text')
      throw new TypeError(`contains() searches text, and ${column.label} holds ${holds(column.type)}.`);
    if (text === '') {
      this.#parameters.length = mark;

      return { ...condition('1 = 1', false, [column]), always: true };
    }

    const { needle, pairs } = foldSearch(text);
    // The small letters outside ASCII that have capitals, with these.
    const letters = new Map<string, string[]>();

    for (const [capital, small] of pairs) {
      if (small.codePointAt(0)! < 0x80) continue;
      const capitals = letters.get(small);

      if (capitals) capitals.push(capital);
      else letters.set(small, [capital]);
    }

    // Each one nests the column deeper in `replace`, which costs for every row.
    if (letters.size > MAX_LETTERS)
      throw new TypeError(
        `contains() searches at most ${MAX_LETTERS} different letters outside ASCII that have a capital, so the query was not sent.`,
      );
    this.#parameters.length = mark;
    const write = () => this.#operand(of, position).text;
    // A row without one of the letters is turned down before its text is folded.
    const tests = [...letters].map(([small, capitals]) => {
      const found = [small, ...capitals].map((letter) => this.#dialect.holds(write, () => this.#bind(letter)));

      return `(${found.join(' or ')})`;
    });
    const searched = write();
    const placed = pairs.map(([capital, small]) => [this.#bind(capital), this.#bind(small)] as const);
    const pattern = this.#bind(`%${needle.replace(/[!%_]/g, '!$&')}%`);
    const like = this.#dialect.contains(searched, placed, pattern);

    return condition(tests.length ? `(${[...tests, like].join(' and ')})` : like, column.nullable, [column]);
  }

  #order({ by, direction, nulls }: OrderNode, position: Position): string {
    let first: Piece | undefined = this.#operand(by, position);
    const { type, label, nullable } = first;

    assertComparable(type, label);
    const sorted = word(DIRECTIONS, direction);
    const placed = word(NULLS, nulls);
    const write = () => {
      // Written again where the dialect needs the expression twice, so that its values are bound twice.
      const text = (first ?? this.#operand(by, position)).text;

      first = undefined;

      return text;
    };

    return this.#dialect.order(write, sorted, nullable ? placed : undefined);
  }
}

/** A secret is asked for by the name of its column, never of something computed: a node made by hand holds anything. */
function columnNode(of: ColumnNode): ColumnNode {
  if (of.kind !== 'column') throw new TypeError(UNKNOWN);

  return of;
}

/** The day `days` from the one of an ISO text, or `undefined` outside the years 1 to 9999. */
function dayFrom(iso: string, days: number): string | undefined {
  const day = new Date(Date.parse(iso.slice(0, 10)) + days * 86_400_000);
  const year = day.getUTCFullYear();

  return year >= 1 && year <= 9999 ? day.toISOString().slice(0, 10) : undefined;
}

/** `from`: every piece it was computed from. An answer about a secret is one itself: enough of them spell it out. */
function condition(text: string, nullable: boolean, from: readonly Piece[]): Piece {
  return { text, type: BOOLEAN, nullable, label: 'this condition', secret: from.some((piece) => piece.secret), always: false };
}
