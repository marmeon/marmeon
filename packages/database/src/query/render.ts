/**
 * Writes the text of a read from its tree. Every name comes from the schema or was checked, every value is bound, and
 * every other piece of text is one of this file or of `dialects.ts`. It does not check columns marked secret that a query
 * names.
 */
import type { SchemaMetadata } from '../metadata.ts';
import { decoding } from './decode.ts';
import { dialectOf, type Dialect } from './dialects.ts';
import { checkOutputName, columnTypeName, foldAlias, quotedName, tableOf } from './names.ts';
import type {
  ColumnNode,
  CompareNode,
  Comparison,
  ContainsNode,
  ExpressionNode,
  InNode,
  JoinType,
  LogicNode,
  OrderDirection,
  OrderNode,
  ParamNode,
  SelectNode,
  Source,
} from './nodes.ts';
import { assertComparable, bound, columnTypeOf, comparable, foldSearch, holds, type ColumnType } from './operands.ts';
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
  /** A condition that leaves out nothing. */
  readonly always?: boolean;
}

interface Scope {
  readonly sources: readonly { readonly source: Source; readonly nullable: boolean }[];
  /** How many of them the part being written may name: an `on` sees no later join. */
  visible: number;
}

interface Selected {
  readonly name: string;
  readonly piece: Piece;
}

export function render(query: SelectNode, metadata: SchemaMetadata): Written {
  return new Rendering(metadata).statement(query);
}

/** One run. Everything it collects is its own, and nothing is kept on the nodes. */
class Rendering {
  readonly #metadata: SchemaMetadata;
  readonly #dialect: Dialect;
  readonly #parameters: unknown[] = [];
  readonly #tables = new Set<string>();
  readonly #scopes: Scope[] = [];

  constructor(metadata: SchemaMetadata) {
    this.#metadata = metadata;
    this.#dialect = dialectOf(metadata.driver);
  }

  statement(query: SelectNode): Written {
    const { text, outputs } = this.#select(query, true);

    return {
      sql: text,
      parameters: this.#parameters,
      ...decoding(
        outputs.map(({ name, piece }) => ({ name, type: piece.type })),
        this.#dialect,
      ),
      tables: [...this.#tables],
      appText: false,
    };
  }

  #bind(value: unknown): string {
    this.#parameters.push(value);

    return this.#dialect.placeholder(this.#parameters.length);
  }

  #select(node: SelectNode, top: boolean): { text: string; outputs: readonly Selected[] } {
    const scope = this.#scopeOf(node);

    this.#scopes.push(scope);
    try {
      // The list comes first in the text and may name every source.
      scope.visible = scope.sources.length;
      const outputs = this.#outputs(node, top);
      const list = outputs.map(({ name, piece }) => `${piece.text} as ${this.#dialect.quote(name)}`).join(', ');

      scope.visible = 1;
      const parts = [`select ${list} from ${this.#table(node.from)}`];

      for (const join of node.joins) {
        const keyword = word(JOINS, join.type);

        if (join.type === 'full' && !this.#dialect.fullJoin)
          throw new TypeError('MySQL has no full join, so the query was not sent: use a left join, or two queries.');
        const table = this.#table(join.source);

        scope.visible++;
        const on = this.#condition(join.on, `${join.type}Join() takes a condition for on`);

        parts.push(`${keyword} ${table} on ${on.text}`);
      }

      const where = this.#where(node.where);

      if (where) parts.push(`where ${where}`);
      if (node.order.length) parts.push(`order by ${node.order.map((by) => this.#order(by)).join(', ')}`);
      const limit = node.limit === undefined ? undefined : this.#bind(node.limit);
      const offset = node.offset === undefined ? undefined : this.#bind(node.offset);
      const page = this.#dialect.page(limit, offset);

      if (page) parts.push(page);

      return { text: parts.join(' '), outputs };
    } finally {
      this.#scopes.pop();
    }
  }

  #scopeOf(node: SelectNode): Scope {
    const sources = [{ source: node.from, nullable: false }];

    for (const { type, source } of node.joins) {
      if (type === 'right' || type === 'full')
        for (let index = 0; index < sources.length; index++) sources[index]!.nullable = true;
      sources.push({ source, nullable: type === 'left' || type === 'full' });
    }

    const taken = new Map<string, string>();

    for (const open of this.#scopes) for (const { source } of open.sources) taken.set(foldAlias(source.alias), source.alias);
    for (const { source } of sources) {
      const folded = foldAlias(source.alias);
      const other = taken.get(folded);

      // SQLite reads an outer `"u"` inside a select on `"U"` as the inner table.
      if (other !== undefined)
        throw new TypeError(
          `The alias "${source.alias}" is used twice in what this query can see ("${other}"), in any letter case: give one of them another name.`,
        );
      taken.set(folded, source.alias);
    }

    return { sources, visible: 1 };
  }

  /** The only place that brings a table into the statement, so every one is recorded. */
  #table(source: Source): string {
    tableOf(this.#metadata, source.table);
    this.#tables.add(source.table);
    const table = this.#dialect.quote(source.table);

    return source.named ? `${table} as ${this.#dialect.quote(source.alias)}` : table;
  }

  #checkKept(name: string): void {
    if (this.#dialect.keepsName(name, this.#metadata.serverEncoding)) return;

    throw new TypeError(
      `${quotedName(name)} cannot be the name of a selected value: Postgres may cut it at 63 bytes of the encoding of this database, so the query was not sent. Use a shorter name, or one of ASCII.`,
    );
  }

  #outputs(node: SelectNode, top: boolean): readonly Selected[] {
    if (node.columns !== 'all')
      return node.columns.map((out) => {
        this.#checkKept(out.name);

        return { name: out.name, piece: this.#expression(out.of) };
      });
    if (!top) throw new TypeError('A query used as a value selects exactly one column.');
    const { table } = node.from;

    tableOf(this.#metadata, table);
    // `columns` holds no secret column.
    const names = this.#metadata.columns.get(table) ?? [];

    if (!names.length) throw new TypeError(`The table "${table}" has no column that can be read, so the query was not sent.`);

    return names.map((name) => {
      checkOutputName(name);
      this.#checkKept(name);

      return { name, piece: this.#column({ kind: 'column', source: node.from, name }) };
    });
  }

  #expression(node: ExpressionNode): Piece {
    switch (node.kind) {
      case 'column':
        return this.#column(node);
      case 'compare':
        return this.#compare(node);
      case 'logic':
        return this.#logic(node);
      case 'null-check': {
        const of = this.#operand(node.of);

        return condition(`${of.text} is ${node.not ? 'not ' : ''}null`, false);
      }

      case 'in':
        return this.#in(node);
      case 'contains':
        return this.#contains(node);
      case 'select': {
        const { text, outputs } = this.#select(node, false);

        if (outputs.length !== 1) throw new TypeError('A query used as a value selects exactly one column.');
        const { piece } = outputs[0]!;

        return { text: `(${text})`, type: piece.type, nullable: true, label: piece.label };
      }

      default:
        node satisfies never;
        throw new TypeError(UNKNOWN);
    }
  }

  #operand(node: ExpressionNode): Piece {
    const piece = this.#expression(node);

    return node.kind === 'column' || node.kind === 'select' ? piece : { ...piece, text: `(${piece.text})` };
  }

  #compare({ operator, left: of, right }: CompareNode): Piece {
    const sign = word(OPERATORS, operator);
    const mark = this.#parameters.length;
    const left = this.#operand(of);
    const { instant, uuidAsText } = this.#dialect;

    if (instant && left.type.class === 'time') {
      this.#parameters.length = mark;

      return this.#instants(of, left, operator, right);
    }

    const uuids = uuidAsText && left.type.class === 'uuid';

    if (right.kind === 'param') {
      const value = bound(right.value, left.type, left.label, this.#dialect) as string;

      if (uuids && operator === 'eq') return this.#anyForm(left, [[right.value as string, value]]);
      if (uuids && operator === 'ne') return condition(`lower(${left.text}) <> ${this.#bind(value)}`, left.nullable);
      // The stored text sorts by its letter case, and lower case is what an order can be written against.
      if (uuids && operator !== 'eq' && right.value !== value)
        throw new TypeError(
          `${left.label} holds UUIDs kept as text and cannot be ordered against a UUID with capitals: write it in lower case. The query was not sent.`,
        );

      return condition(`${left.text} ${sign} ${this.#bind(value)}`, left.nullable);
    }

    const other = this.#operand(right);

    comparable(left.type, other.type, [left.label, other.label]);
    const nullable = left.nullable || other.nullable;

    return uuids && operator === 'ne'
      ? condition(`lower(${left.text}) <> lower(${other.text})`, nullable)
      : condition(`${left.text} ${sign} ${other.text}`, nullable);
  }

  /** A UUID may be stored in either letter case: the given form, lower case and upper case are each looked for. */
  #anyForm(left: Piece, values: readonly (readonly [given: string, lower: string])[]): Piece {
    const forms = [...new Set(values.flatMap(([given, lower]) => [given, lower, lower.toUpperCase()]))];
    const list = forms.map((form) => this.#bind(form)).join(', ');

    return condition(`${left.text} ${forms.length === 1 ? `= ${list}` : `in (${list})`}`, left.nullable);
  }

  /** A comparison of two times by their instant. A stored text that is no time gives NULL. */
  #instants(of: ExpressionNode, left: Piece, operator: Comparison, right: ExpressionNode | ParamNode): Piece {
    const write = () => this.#operand(of).text;

    if (right.kind !== 'param') {
      const first = this.#instant(write);
      const mark = this.#parameters.length;
      const other = this.#operand(right);

      comparable(left.type, other.type, [left.label, other.label]);
      this.#parameters.length = mark;
      const second = this.#instant(() => this.#operand(right).text);

      return condition(`${first} ${word(OPERATORS, operator)} ${second}`, true);
    }

    const value = bound(right.value, left.type, left.label, this.#dialect) as string;
    const bounds = this.#bounds(write, operator === 'ne' ? [] : [value], {
      from: operator === 'eq' || operator === 'gt' || operator === 'gte',
      until: operator === 'eq' || operator === 'lt' || operator === 'lte',
    });
    const test = `${this.#instant(write)} ${word(OPERATORS, operator)} ${this.#bind(value)}`;

    return condition(`(${[...bounds, test].join(' and ')})`, true);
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

  #column({ source, name }: ColumnNode): Piece {
    let found: { nullable: boolean } | undefined;

    for (let depth = this.#scopes.length - 1; depth >= 0 && !found; depth--) {
      const { sources, visible } = this.#scopes[depth]!;

      found = sources.slice(0, visible).find((entry) => entry.source === source);
    }

    if (!found)
      throw new TypeError(
        `The column ${source.table}.${name} belongs to a source that is not part of this query, or is joined later: use the sources its own callback gets.`,
      );
    const metadata = this.#metadata;
    const type = columnTypeName(metadata, source.table, name);

    return {
      text: `${this.#dialect.quote(source.alias)}.${this.#dialect.quote(name)}`,
      // A managed connection names the Postgres type, whatever its driver.
      type: columnTypeOf(type, metadata.managed ? 'pgsql' : metadata.driver),
      nullable: found.nullable || (metadata.nullable.get(source.table)?.has(name) ?? true),
      label: `${source.table}.${name}`,
    };
  }

  #condition(node: ExpressionNode, takes: string): Piece {
    const piece = this.#expression(node);

    // MySQL and SQLite would take a number as true.
    if (piece.type.class !== 'boolean') throw new TypeError(`${takes}, and ${piece.label} holds ${holds(piece.type)}.`);

    return piece;
  }

  /** The parts of the outer `and`, without those that leave out nothing. */
  #where(node: ExpressionNode | undefined): string | undefined {
    if (!node) return undefined;
    // An `and` without a part stays whole, so that it is refused and not left out.
    const parts = node.kind === 'logic' && node.operator === 'and' && node.parts.length ? node.parts : [node];
    const texts = parts
      .map((part) => this.#condition(part, 'where() takes a condition'))
      .filter((piece) => !piece.always)
      .map((piece) => piece.text);

    return texts.length > 1 ? `(${texts.join(' and ')})` : texts[0];
  }

  #logic({ operator: given, parts }: LogicNode): Piece {
    const operator = word(LOGIC, given);

    if (!parts.length) throw new TypeError(`An "${operator}" without a part is no condition, so the query was not sent.`);
    const pieces = parts.map((part) => this.#condition(part, `${operator}() takes a condition`));
    const text = pieces.map((piece) => piece.text).join(` ${operator} `);

    return condition(
      pieces.length > 1 ? `(${text})` : text,
      pieces.some((piece) => piece.nullable),
    );
  }

  #in({ left: of, values, not }: InNode): Piece {
    const mark = this.#parameters.length;
    const left = this.#operand(of);

    assertComparable(left.type, left.label);
    if (!values.length) {
      // Postgres and MySQL take no empty list. The left side was written to be checked, and is dropped.
      this.#parameters.length = mark;

      return condition(not ? '1 = 1' : '1 = 0', false);
    }

    const checked = values.map(({ value }) => bound(value, left.type, left.label, this.#dialect));
    const keyword = not ? 'not in' : 'in';
    const list = (given: readonly unknown[]) => given.map((value) => this.#bind(value)).join(', ');

    if (this.#dialect.instant && left.type.class === 'time') {
      this.#parameters.length = mark;
      const write = () => this.#operand(of).text;
      const bounds = this.#bounds(write, not ? [] : (checked as string[]), { from: true, until: true });
      const test = `${this.#instant(write)} ${keyword} (${list(checked)})`;

      return condition(`(${[...bounds, test].join(' and ')})`, true);
    }

    if (this.#dialect.uuidAsText && left.type.class === 'uuid') {
      const lower = checked as string[];

      if (!not)
        return this.#anyForm(
          left,
          values.map(({ value }, index) => [value as string, lower[index]!]),
        );

      return condition(`lower(${left.text}) not in (${list([...new Set(lower)])})`, left.nullable);
    }

    return condition(`${left.text} ${keyword} (${list(checked)})`, left.nullable);
  }

  #contains({ of, text }: ContainsNode): Piece {
    const mark = this.#parameters.length;
    const column = this.#operand(of);

    assertComparable(column.type, column.label);
    if (column.type.class !== 'text')
      throw new TypeError(`contains() searches text, and ${column.label} holds ${holds(column.type)}.`);
    if (text === '') {
      this.#parameters.length = mark;

      return { ...condition('1 = 1', false), always: true };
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
    const write = () => this.#operand(of).text;
    // A row without one of the letters is turned down before its text is folded.
    const tests = [...letters].map(([small, capitals]) => {
      const found = [small, ...capitals].map((letter) => this.#dialect.holds(write, () => this.#bind(letter)));

      return `(${found.join(' or ')})`;
    });
    const searched = write();
    const placed = pairs.map(([capital, small]) => [this.#bind(capital), this.#bind(small)] as const);
    const pattern = this.#bind(`%${needle.replace(/[!%_]/g, '!$&')}%`);
    const like = this.#dialect.contains(searched, placed, pattern);

    return condition(tests.length ? `(${[...tests, like].join(' and ')})` : like, column.nullable);
  }

  #order({ by, direction, nulls }: OrderNode): string {
    let first: Piece | undefined = this.#operand(by);
    const { type, label, nullable } = first;

    assertComparable(type, label);
    const sorted = word(DIRECTIONS, direction);
    const placed = word(NULLS, nulls);
    const write = () => {
      // Written again where the dialect needs the expression twice, so that its values are bound twice.
      const text = (first ?? this.#operand(by)).text;

      first = undefined;

      return text;
    };

    return this.#dialect.order(write, sorted, nullable ? placed : undefined);
  }
}

/** The day `days` from the one of an ISO text, or `undefined` outside the years 1 to 9999. */
function dayFrom(iso: string, days: number): string | undefined {
  const day = new Date(Date.parse(iso.slice(0, 10)) + days * 86_400_000);
  const year = day.getUTCFullYear();

  return year >= 1 && year <= 9999 ? day.toISOString().slice(0, 10) : undefined;
}

function condition(text: string, nullable: boolean): Piece {
  return { text, type: BOOLEAN, nullable, label: 'this condition' };
}
