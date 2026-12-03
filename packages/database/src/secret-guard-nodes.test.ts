import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { TableNode, type RootOperationNode } from 'kysely';
import { describe, expect, it } from 'vitest';
import { SchemaMetadata } from './metadata.ts';
import { guardSecrets } from './secret-guard.ts';
import { childrenOf, EXPECTED_KINDS, type Expected, HANDLED_KINDS, NODE_KINDS, STATEMENT_SHAPES } from './secret-guard-nodes.ts';

// The guard decides what to do with every property of the nodes it walks. A property a newer Kysely adds is on no list, so these tests
// turn red until someone reads what the property holds and files it under `visit`, `scan`, `read`, `source` or `skip`.

const operationNodes = fileURLToPath(new URL('./operation-node/', import.meta.resolve('kysely')));

/**
 * The properties an interface declares in a type declaration: its body is found by matching braces, comments are dropped (a
 * `{@link X}` in one has braces of its own), and only what stands at the top of the body counts (a property's type may have braces too).
 */
export function propertiesOf(text: string, kind: string): string[] | undefined {
  const start = new RegExp(`export interface ${kind} extends OperationNode \\{`).exec(text);
  if (!start) return undefined;
  const source = text.slice(start.index + start[0].length).replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
  let depth = 1;
  let top = '';
  for (const character of source) {
    if (character === '{') depth++;
    if (character === '}' && --depth === 0) break;
    if (depth === 1) top += character;
    else if (character === '\n') top += '\n';
  }
  return [...top.matchAll(/^\s*(?:readonly )?(\w+)\??:/gm)].map((match) => match[1]!).filter((name) => name !== 'kind').sort();
}

/** The properties a Kysely node interface declares, read from its type declaration. */
function declared(kind: string): string[] {
  for (const file of readdirSync(operationNodes)) {
    if (!file.endsWith('-node.d.ts')) continue;
    const found = propertiesOf(readFileSync(`${operationNodes}${file}`, 'utf8'), kind);
    if (found) return found;
  }
  throw new Error(`${kind} is not declared in Kysely's operation nodes`);
}

/** Every kind of node Kysely names in `OperationNodeKind`. */
function kinds(): string[] {
  const text = readFileSync(`${operationNodes}operation-node.d.ts`, 'utf8');
  const union = /type OperationNodeKind = ([^;]*);/.exec(text)?.[1];
  if (union === undefined) throw new Error('OperationNodeKind is not declared');
  return [...union.matchAll(/'(\w+)'/g)].map((match) => match[1]!).sort();
}

describe('the kinds of nodes the secret guard walks', () => {
  it('lists every kind Kysely names, and no other', () => {
    expect(Object.keys(NODE_KINDS).sort()).toEqual(kinds());
  });

  it.each(Object.entries(NODE_KINDS))('knows the properties of %s: the walk visits them all, or none of them can hold a node', (kind, entry) => {
    expect([...entry.properties]).toEqual(declared(kind));
  });

  it('walks a node of a kind it lists and refuses one it does not', () => {
    expect(childrenOf({ kind: 'AndNode', left: { kind: 'IdentifierNode', name: 'a' }, right: { kind: 'IdentifierNode', name: 'b' } })).toHaveLength(2);
    expect(childrenOf({ kind: 'IdentifierNode', name: 'a' })).toEqual([]);
    expect(() => childrenOf({ kind: 'FutureNode', inner: { kind: 'SelectQueryNode' } })).toThrow(/^\[marmeon:D10\] This query holds a node of the kind "FutureNode"/);
    expect(() => childrenOf({ inner: { kind: 'SelectQueryNode' } })).toThrow(/^\[marmeon:D10\] This query holds something that is no node/);
  });
});

describe('the properties of the nodes the secret guard walks', () => {
  it.each(Object.keys(STATEMENT_SHAPES))('the guard has a rule for every property of %s', (kind) => {
    expect(Object.keys(STATEMENT_SHAPES[kind as keyof typeof STATEMENT_SHAPES]).sort()).toEqual(declared(kind));
  });

  it.each(Object.entries(HANDLED_KINDS))('the code that handles %s visits or skips every property it has', (kind, entry) => {
    expect([...entry.visits, ...Object.keys(entry.skips)].sort()).toEqual(declared(kind));
    expect(Object.hasOwn(NODE_KINDS, kind)).toBe(true);
  });
});

describe('reading the properties of an interface', () => {
  it('does not take a {@link} in a comment, a nested type or a comment line for a property', () => {
    const text = `
      export interface FutureNode extends OperationNode {
        readonly kind: 'FutureNode';
        /** The column {@link ColumnNode} the clause is about. */
        readonly column: ColumnNode;
        // readonly commented?: boolean;
        readonly nested?: { readonly inner: string };
        /** {@link X} */
        readonly future?: boolean;
      }
      export interface OtherNode extends OperationNode { readonly other: string; }`;
    expect(propertiesOf(text, 'FutureNode')).toEqual(['column', 'future', 'nested']);
    expect(propertiesOf(text, 'OtherNode')).toEqual(['other']);
    expect(propertiesOf(text, 'MissingNode')).toBeUndefined();
  });
});

describe('a property the secret guard has no rule for', () => {
  const metadata = new SchemaMetadata('sqlite');
  const select = (extra: object) => ({ kind: 'SelectQueryNode', selections: [], ...extra }) as unknown as RootOperationNode;

  it.each([
    ['a select', select({ futureClause: TableNode.create('users') })],
    ['an update', { kind: 'UpdateQueryNode', table: TableNode.create('users'), futureClause: TableNode.create('users') } as unknown as RootOperationNode],
    ['a delete', { kind: 'DeleteQueryNode', from: { kind: 'FromNode', froms: [TableNode.create('users')] }, futureClause: 1 } as unknown as RootOperationNode],
    ['an insert', { kind: 'InsertQueryNode', into: TableNode.create('users'), futureClause: 1 } as unknown as RootOperationNode],
    ['a merge', { kind: 'MergeQueryNode', into: TableNode.create('users'), futureClause: 1 } as unknown as RootOperationNode],
  ])('refuses %s that sets it', (_, node) => {
    expect(() => guardSecrets(node, metadata)).toThrow(/^\[marmeon:D10\] The secret guard does not know the property "futureClause" of /);
  });

  it('is no refusal while it is not set', () => {
    expect(() => guardSecrets(select({ futureClause: undefined }), metadata)).not.toThrow();
  });
});

// A property is visited when what it holds is walked: a node of a kind nobody knows, put there, is refused. The tests above compare lists;
// these run the guard, so a handler that stops visiting a property (or stops reading it) turns one of them red.

const FUTURE = { kind: 'FutureNode' };
const refusal = /^\[marmeon:D(9|10)\] /;
const column_ = (name: string, secret: boolean) => ({ name, type: { sqlite: 'text', pgsql: 'text', mysql: 'text' }, nullable: true, primary: false, identity: false, default: null, secret });
const secrets = new SchemaMetadata('sqlite');
secrets.publish({
  migrations: [],
  tables: new Map([['accounts', { name: 'accounts', module: 'accounts', columns: [column_('id', false), column_('email', false), column_('password', true)], uniques: [], indexes: [], foreignKeys: [], markers: [] }]]),
} as never);
const guard = (node: object) => guardSecrets(node as RootOperationNode, secrets);
/** A column of a table with a secret column, written bare: reading it is refused, scanning it is not. */
const PASSWORD = { kind: 'ReferenceNode', column: { kind: 'ColumnNode', column: { kind: 'IdentifierNode', name: 'password' } }, table: TableNode.create('accounts') };
const accounts = TableNode.create('accounts');
const from = { kind: 'FromNode', froms: [accounts] };
const id = { kind: 'SelectionNode', selection: { kind: 'ColumnNode', column: { kind: 'IdentifierNode', name: 'id' } } };
const ident = (name: string) => ({ kind: 'IdentifierNode', name });
const column = (name: string) => ({ kind: 'ColumnNode', column: ident(name) });
const raw = (text: string) => ({ kind: 'RawNode', sqlFragments: [text], parameters: [] });

const BASE = {
  SelectQueryNode: { kind: 'SelectQueryNode', from, selections: [id] },
  InsertQueryNode: { kind: 'InsertQueryNode', into: accounts, columns: [column('email')], values: { kind: 'ValuesNode', values: [{ kind: 'PrimitiveValueListNode', values: ['x'] }] } },
  UpdateQueryNode: { kind: 'UpdateQueryNode', table: accounts, updates: [{ kind: 'ColumnUpdateNode', column: column('email'), value: { kind: 'ValueNode', value: 'x' } }] },
  DeleteQueryNode: { kind: 'DeleteQueryNode', from },
  MergeQueryNode: { kind: 'MergeQueryNode', into: accounts, using: { kind: 'JoinNode', joinType: 'InnerJoin', table: TableNode.create('users'), on: { kind: 'OnNode', on: raw('true') } }, whens: [] },
};

/** How a statement holds a node in the property: a clause with its own shape is wrapped, any other holds the node itself. */
const WRAPPED: Record<string, (node: object, kind: string) => object> = {
  with: (node) => ({ kind: 'WithNode', expressions: [{ kind: 'CommonTableExpressionNode', name: { kind: 'CommonTableExpressionNameNode', table: TableNode.create('c') }, expression: node }] }),
  from: (node) => ({ kind: 'FromNode', froms: [node] }),
  joins: (node) => [{ kind: 'JoinNode', joinType: 'InnerJoin', table: node }],
  selections: (node) => [{ kind: 'SelectionNode', selection: node }],
  setOperations: (node) => [{ kind: 'SetOperationNode', operator: 'union', expression: node, all: false }],
  returning: (node) => ({ kind: 'ReturningNode', selections: [{ kind: 'SelectionNode', selection: node }] }),
  frontModifiers: (node) => [{ kind: 'SelectModifierNode', rawModifier: node }],
  endModifiers: (node, kind) => (kind === 'SelectQueryNode' ? [{ kind: 'SelectModifierNode', rawModifier: node }] : [node]),
  output: (node) => ({ kind: 'OutputNode', selections: [{ kind: 'SelectionNode', selection: node }] }),
  using: (node, kind) => (kind === 'DeleteQueryNode' ? { kind: 'UsingNode', tables: [node] } : { kind: 'JoinNode', joinType: 'InnerJoin', table: node }),
};

// What a statement skips: a keyword or a flag, which the compiler writes as it is. A list of column names is walked.
const SKIPPED = ['defaultValues', 'replace'];

describe('the properties of a statement the secret guard visits', () => {
  const cases = Object.entries(STATEMENT_SHAPES).flatMap(([kind, shape]) => Object.entries(shape).filter(([, mode]) => mode !== 'skip').map(([property, mode]) => [kind, property, mode] as const));

  it.each(cases)('%s.%s (%s) is walked: a node nobody knows in it is refused', (kind, property, mode) => {
    const hold = WRAPPED[property] ?? ((node: object) => node);
    expect(() => guard({ ...BASE[kind as keyof typeof BASE], [property]: hold(FUTURE, kind) })).toThrow(refusal);
    // A property that is read, not only walked: a column of a secret table in it is refused, which a walk alone does not do.
    if (mode === 'read' || property === 'selections' || property === 'returning') {
      expect(() => guard({ ...BASE[kind as keyof typeof BASE], [property]: hold(PASSWORD, kind) })).toThrow(/^\[marmeon:D9\] /);
    }
  });

  it('skips only what holds no node', () => {
    const skipped = Object.values(STATEMENT_SHAPES).flatMap((shape) => Object.entries(shape).filter(([, mode]) => mode === 'skip').map(([property]) => property));
    expect([...new Set(skipped)].sort()).toEqual(SKIPPED);
  });
});

describe('the properties of a node the secret guard handles itself', () => {
  const select = (selection: object) => ({ ...BASE.SelectQueryNode, selections: [{ kind: 'SelectionNode', selection }] });
  const selects = (modifiers: object[]) => ({ ...BASE.SelectQueryNode, frontModifiers: modifiers });
  const insert = (extra: object) => ({ ...BASE.InsertQueryNode, ...extra });
  const raws = (node: object) => ({ kind: 'RawNode', sqlFragments: ['', ''], parameters: [node] });
  const ddl = (expression: object) => ({
    kind: 'AlterTableNode',
    table: accounts,
    columnAlterations: [{ kind: 'AddColumnNode', column: { kind: 'ColumnDefinitionNode', column: column('g'), dataType: { kind: 'DataTypeNode', dataType: 'text' }, generated: { kind: 'GeneratedNode', expression } } }],
  });

  // Each: the node that holds the property, with the sentinel in it, put where the guard meets it.
  const holds: Record<string, Record<string, (value: unknown) => object>> = {
    AliasNode: { node: (v) => select({ kind: 'AliasNode', node: v, alias: ident('a') }), alias: (v) => select({ kind: 'AliasNode', node: raw('1'), alias: v }) },
    FunctionNode: { func: () => select({ kind: 'FunctionNode', func: '(select 1) || lower', arguments: [] }), arguments: (v) => select({ kind: 'FunctionNode', func: 'lower', arguments: [v] }) },
    AggregateFunctionNode: {
      func: () => select({ kind: 'AggregateFunctionNode', func: '(select 1) || sum', aggregated: [] }),
      aggregated: (v) => select({ kind: 'AggregateFunctionNode', func: 'sum', aggregated: [v] }),
      orderBy: (v) => select({ kind: 'AggregateFunctionNode', func: 'sum', aggregated: [], orderBy: v }),
      withinGroup: (v) => select({ kind: 'AggregateFunctionNode', func: 'sum', aggregated: [], withinGroup: v }),
      filter: (v) => select({ kind: 'AggregateFunctionNode', func: 'sum', aggregated: [], filter: v }),
      over: (v) => select({ kind: 'AggregateFunctionNode', func: 'sum', aggregated: [], over: v }),
    },
    ColumnUpdateNode: {
      column: (v) => ({ ...BASE.UpdateQueryNode, updates: [{ kind: 'ColumnUpdateNode', column: v, value: { kind: 'ValueNode', value: 'x' } }] }),
      value: (v) => ({ ...BASE.UpdateQueryNode, updates: [{ kind: 'ColumnUpdateNode', column: column('email'), value: v }] }),
    },
    ValuesNode: { values: (v) => raws({ kind: 'ValuesNode', values: [v] }) },
    GeneratedNode: { expression: (v) => ddl(v as object) },
    SelectModifierNode: { rawModifier: (v) => selects([{ kind: 'SelectModifierNode', rawModifier: v }]) },
    SetOperationNode: { expression: (v) => ({ ...BASE.SelectQueryNode, setOperations: [{ kind: 'SetOperationNode', operator: 'union', expression: v, all: false }] }) },
    ParensNode: { node: (v) => ({ ...BASE.SelectQueryNode, setOperations: [{ kind: 'SetOperationNode', operator: 'union', expression: { kind: 'ParensNode', node: v }, all: false }] }) },
    ListNode: { items: (v) => ({ ...BASE.UpdateQueryNode, table: { kind: 'ListNode', items: [v] } }) },
    JoinNode: {
      joinType: () => ({ ...BASE.SelectQueryNode, joins: [{ kind: 'JoinNode', joinType: 'Sideways', table: TableNode.create('users') }] }),
      table: (v) => ({ ...BASE.SelectQueryNode, joins: [{ kind: 'JoinNode', joinType: 'InnerJoin', table: v }] }),
      on: (v) => ({ ...BASE.SelectQueryNode, joins: [{ kind: 'JoinNode', joinType: 'InnerJoin', table: TableNode.create('users'), on: v }] }),
    },
    FromNode: { froms: (v) => ({ ...BASE.SelectQueryNode, from: { kind: 'FromNode', froms: [v] } }) },
    WithNode: { expressions: (v) => ({ ...BASE.SelectQueryNode, with: { kind: 'WithNode', expressions: [{ kind: 'CommonTableExpressionNode', name: { kind: 'CommonTableExpressionNameNode', table: TableNode.create('c') }, expression: v }] } }) },
    CommonTableExpressionNode: { expression: (v) => ({ ...BASE.SelectQueryNode, with: { kind: 'WithNode', expressions: [{ kind: 'CommonTableExpressionNode', name: { kind: 'CommonTableExpressionNameNode', table: TableNode.create('c') }, expression: v }] } }) },
    OnConflictNode: Object.fromEntries(['columns', 'constraint', 'indexExpression', 'indexWhere', 'updates', 'updateWhere'].map((property) => [property, (v: unknown) => insert({ onConflict: { kind: 'OnConflictNode', [property]: v } })])),
    OnDuplicateKeyNode: { updates: (v) => insert({ onDuplicateKey: { kind: 'OnDuplicateKeyNode', updates: [v] } }) },
    ReturningNode: { selections: (v) => insert({ returning: { kind: 'ReturningNode', selections: [{ kind: 'SelectionNode', selection: v }] } }) },
    WhenNode: {
      condition: (v) => ({ ...BASE.MergeQueryNode, whens: [{ kind: 'WhenNode', condition: v }] }),
      result: (v) => ({ ...BASE.MergeQueryNode, whens: [{ kind: 'WhenNode', condition: raw('true'), result: v }] }),
    },
    SelectionNode: { selection: (v) => select(v as object) },
    OrderByItemNode: Object.fromEntries(['orderBy', 'direction', 'collation'].map((property) => [property, (v: unknown) => ({ ...BASE.SelectQueryNode, orderBy: { kind: 'OrderByNode', items: [{ kind: 'OrderByItemNode', orderBy: property === 'orderBy' ? v : raw('1'), ...(property === 'orderBy' ? {} : { [property]: v }) }] } })])),
  };

  // The properties a handler reads out of a typed child instead of walking it: a name out of a column, a table, a reference. A node of
  // another kind there is no expression, and the handler that reaches into it fails (it throws) rather than reading it.
  const typed: Record<string, readonly string[]> = {
    ReferenceNode: ['column', 'table'],
    ColumnNode: ['column'],
    TableNode: ['table'],
    CommonTableExpressionNode: ['name', 'materialized'],
    WithNode: ['recursive'],
    JoinNode: [],
    AggregateFunctionNode: [],
    ColumnUpdateNode: [],
    OnConflictNode: ['doNothing'],
    OrderByItemNode: ['nulls'],
  };

  // The properties whose value the handler reads, not only walks: a column of a secret table in one is refused.
  const read: Record<string, readonly string[]> = {
    AliasNode: ['node', 'alias'],
    FunctionNode: ['arguments'],
    AggregateFunctionNode: ['aggregated', 'orderBy', 'withinGroup', 'filter', 'over'],
    // The key of a `set()` that is only a name is the column written, not a value; any other key is read, which the test below shows.
    ColumnUpdateNode: ['value'],
    GeneratedNode: ['expression'],
    SelectModifierNode: ['rawModifier'],
    SelectionNode: ['selection'],
    ReturningNode: ['selections'],
  };

  const cases = Object.entries(HANDLED_KINDS).flatMap(([kind, entry]) => entry.visits.filter((property) => !(typed[kind] ?? []).includes(property)).map((property) => [kind, property] as const));

  it.each(cases)('%s.%s is walked: a node nobody knows in it is refused', (kind, property) => {
    const build = holds[kind]?.[property];
    if (!build) throw new Error(`There is no test shape for ${kind}.${property}: add one, or list it as typed with the reason.`);
    expect(() => guard(build(FUTURE))).toThrow(refusal);
    if (read[kind]?.includes(property)) expect(() => guard(build(PASSWORD))).toThrow(/^\[marmeon:D9\] /);
  });
});

describe('a node that is none of the kinds a slot holds', () => {
  // A raw node with a builder select inside, that also carries the properties a column, a table or an identifier has: read by name, it
  // would pass, and the compiler writes the raw text with the select in it.
  const select = { ...BASE.SelectQueryNode, selections: [{ kind: 'SelectionNode', selection: PASSWORD }] };
  const chimera = { kind: 'RawNode', sqlFragments: ['', ''], parameters: [select], column: ident('zz'), identifier: ident('zz'), name: 'zz', table: accounts, schema: ident('s') };
  const slot = (selection: object) => ({ ...BASE.SelectQueryNode, selections: [{ kind: 'SelectionNode', selection }] });
  const withTable = (table: object) => ({ ...BASE.SelectQueryNode, from: { kind: 'FromNode', froms: [table] } });

  it.each([
    ['the column of a reference', slot({ kind: 'ReferenceNode', column: chimera })],
    ['the table of a reference', slot({ kind: 'ReferenceNode', column: column('id'), table: chimera })],
    ['the column of a column', slot({ kind: 'ColumnNode', column: chimera })],
    ['the table of a table', withTable({ kind: 'TableNode', table: chimera })],
    ['the identifier of a table', withTable({ kind: 'TableNode', table: { kind: 'SchemableIdentifierNode', identifier: chimera } })],
    ['the schema of a table', withTable({ kind: 'TableNode', table: { kind: 'SchemableIdentifierNode', schema: chimera, identifier: ident('accounts') } })],
    ['the column an update writes', { ...BASE.UpdateQueryNode, updates: [{ kind: 'ColumnUpdateNode', column: { kind: 'ColumnNode', column: chimera }, value: { kind: 'ValueNode', value: 'x' } }] }],
    ['the columns an insert names', { ...BASE.InsertQueryNode, columns: [{ kind: 'ColumnNode', column: chimera }], defaultValues: true, values: undefined }],
    ['the name of a common table expression', { ...BASE.SelectQueryNode, with: { kind: 'WithNode', expressions: [{ kind: 'CommonTableExpressionNode', name: { kind: 'CommonTableExpressionNameNode', table: chimera }, expression: BASE.SelectQueryNode }] } }],
    ['the tables a lock names', { ...BASE.SelectQueryNode, endModifiers: [{ kind: 'SelectModifierNode', modifier: 'forUpdate', of: [chimera] }] }],
    ['a table in a condition', { ...BASE.SelectQueryNode, where: { kind: 'WhereNode', where: { kind: 'TableNode', table: chimera } } }],
    ['the collation of an order', { ...BASE.SelectQueryNode, orderBy: { kind: 'OrderByNode', items: [{ kind: 'OrderByItemNode', orderBy: raw('1'), collation: { kind: 'CollateNode', collation: chimera } }] } }],
    ['an alias that is raw text in a condition', { ...BASE.SelectQueryNode, where: { kind: 'WhereNode', where: { kind: 'AliasNode', node: raw('1'), alias: chimera } } }],
    ['the keyword of an insert or', { ...BASE.InsertQueryNode, orAction: chimera }],
    ['a column among the arguments of a function', slot({ kind: 'FunctionNode', func: 'lower', arguments: [{ kind: 'ColumnNode', column: chimera }] })],
    ['a table among the arguments of a function', slot({ kind: 'FunctionNode', func: 'lower', arguments: [{ kind: 'TableNode', table: chimera }] })],
    ['the identifier of a table among the arguments of a function', slot({ kind: 'FunctionNode', func: 'lower', arguments: [{ kind: 'TableNode', table: { kind: 'SchemableIdentifierNode', identifier: chimera } }] })],
    ['the schema of a table among the arguments of a function', slot({ kind: 'FunctionNode', func: 'lower', arguments: [{ kind: 'TableNode', table: { kind: 'SchemableIdentifierNode', schema: chimera, identifier: ident('t') } }] })],
    ['the column list of a common table expression, a chimera in place of a column', { ...BASE.SelectQueryNode, with: { kind: 'WithNode', expressions: [{ kind: 'CommonTableExpressionNode', name: { kind: 'CommonTableExpressionNameNode', table: TableNode.create('c'), columns: [chimera] }, expression: BASE.SelectQueryNode }] } }],
    ['the column list of a common table expression, a column holding a chimera', { ...BASE.SelectQueryNode, with: { kind: 'WithNode', expressions: [{ kind: 'CommonTableExpressionNode', name: { kind: 'CommonTableExpressionNameNode', table: TableNode.create('c'), columns: [{ kind: 'ColumnNode', column: chimera }] }, expression: BASE.SelectQueryNode }] } }],
    ['the columns an insert names, a chimera in place of a column', { ...BASE.InsertQueryNode, columns: [chimera] }],
    ['a table among the text of a raw item', withTable({ kind: 'AliasNode', node: { kind: 'RawNode', sqlFragments: ['', ''], parameters: [{ kind: 'TableNode', table: chimera }] }, alias: ident('x') })],
  ])('is refused in %s, whatever the properties it carries', (_, node) => {
    expect(() => guard(node)).toThrow(refusal);
  });

  it('refuses a column node in a slot that wants an identifier, and an identifier in one that wants a column', () => {
    expect(() => guard(slot({ kind: 'ColumnNode', column: column('id') }))).toThrow(/^\[marmeon:D10\] /);
    expect(() => guard(slot({ kind: 'ReferenceNode', column: ident('id') }))).toThrow(/^\[marmeon:D10\] /);
  });
});

describe('every kind the walk lists', () => {
  const sentinel = { kind: 'FutureNode' };
  const walked = Object.entries(NODE_KINDS).flatMap(([kind, entry]) => (entry.mode === 'walked' ? entry.properties.map((property) => [kind, property] as const) : []));

  it.each(walked)('walks %s.%s: what it holds is among the nodes the walk goes on to', (kind, property) => {
    expect(childrenOf({ kind, [property]: sentinel })).toContain(sentinel);
    expect(childrenOf({ kind, [property]: [sentinel] })).toEqual([[sentinel]]);
  });

  it.each(Object.entries(NODE_KINDS).filter(([, entry]) => entry.mode === 'harmless').map(([kind]) => kind))('goes no further than %s, which holds no node', (kind) => {
    expect(childrenOf({ kind, anything: sentinel })).toEqual([]);
  });

  it('checks a select where a common table expression holds its body, not only walks it', () => {
    // A walk refuses a node nobody knows; only the check of the select refuses a secret column that its list names.
    for (const [selection, expected] of [[FUTURE, refusal], [PASSWORD, /^\[marmeon:D9\] /]] as const) {
      const body = { ...BASE.SelectQueryNode, selections: [{ kind: 'SelectionNode', selection }] };
      expect(() => guard({ ...BASE.SelectQueryNode, with: { kind: 'WithNode', expressions: [{ kind: 'CommonTableExpressionNode', name: { kind: 'CommonTableExpressionNameNode', table: TableNode.create('c') }, expression: body }] } })).toThrow(expected);
    }
  });
});

describe('what each property of a statement holds', () => {
  it.each(Object.entries(STATEMENT_SHAPES))('is given for every property of %s that is not skipped, and for no other', (kind, shape) => {
    const held = Object.entries(shape).filter(([, mode]) => mode !== 'skip').map(([property]) => property).sort();
    expect(Object.keys(EXPECTED_KINDS[kind as keyof typeof EXPECTED_KINDS]).sort()).toEqual(held);
  });

  it('expects an expression of any kind only in the slots that hold one', () => {
    const anyKind = Object.entries(EXPECTED_KINDS).flatMap(([kind, held]) =>
      Object.entries(held as Record<string, Expected>).filter(([, expected]) => expected === '*' || (Array.isArray(expected) && expected[0] === '*')).map(([property]) => `${kind}.${property}`),
    );
    expect(anyKind.sort()).toEqual([
      'DeleteQueryNode.endModifiers',
      'InsertQueryNode.endModifiers',
      'InsertQueryNode.values',
      'MergeQueryNode.endModifiers',
      'MergeQueryNode.into',
      'SelectQueryNode.distinctOn',
      'UpdateQueryNode.endModifiers',
      'UpdateQueryNode.table',
    ]);
  });
});

describe('a raw node in a slot of a statement', () => {
  // The compiler writes a raw node as its text and what it holds. This one holds a column of a table with a secret column, bare (only a
  // read refuses it) and a select that outputs one (a walk refuses it), and it carries the properties of what the slot expects. A slot
  // that takes it for what it expects reads nothing of what it holds; a slot that expects any expression walks it. Either way: refused.
  const select = { ...BASE.SelectQueryNode, selections: [{ kind: 'SelectionNode', selection: PASSWORD }] };
  const holds = { kind: 'RawNode', sqlFragments: ['', ' ', ''], parameters: [PASSWORD, select], froms: [accounts], joinType: 'InnerJoin', table: TableNode.create('c'), selections: [id], selection: id.selection, expressions: [], tables: [accounts], on: raw('true'), updates: [], items: [] };
  const lists = new Set(['joins', 'selections', 'setOperations', 'whens', 'columns', 'updates', 'distinctOn', 'endModifiers', 'frontModifiers']);
  const cases = Object.entries(STATEMENT_SHAPES).flatMap(([kind, shape]) => Object.entries(shape).filter(([, mode]) => mode !== 'skip').map(([property]) => [kind, property] as const));

  // The same, holding nothing a walk would refuse: a slot that expects a kind refuses it for its kind alone.
  const benign = { ...holds, parameters: [] };
  const anyKind = (kind: string, property: string) => {
    const expected = (EXPECTED_KINDS[kind as keyof typeof EXPECTED_KINDS] as Record<string, Expected | undefined>)[property];
    return expected === undefined || expected === '*' || expected[0] === '*';
  };

  it.each(cases)('%s.%s refuses it', (kind, property) => {
    const base = BASE[kind as keyof typeof BASE];
    const node = anyKind(kind, property) ? holds : benign;
    expect(() => guard({ ...base, [property]: lists.has(property) ? [node] : node })).toThrow(refusal);
    // As the list itself, for a slot that holds a list.
    if (lists.has(property)) expect(() => guard({ ...base, [property]: node })).toThrow(refusal);
  });

  it.each([
    ['the expressions of a with clause', { ...BASE.SelectQueryNode, with: { kind: 'WithNode', expressions: [{ ...benign, name: { kind: 'CommonTableExpressionNameNode', table: TableNode.create('c') }, expression: BASE.SelectQueryNode }] } }],
    ['the name of a common table expression', { ...BASE.SelectQueryNode, with: { kind: 'WithNode', expressions: [{ kind: 'CommonTableExpressionNode', name: benign, expression: BASE.SelectQueryNode }] } }],
    ['the tables of a delete using', { ...BASE.DeleteQueryNode, using: { ...benign } }],
    ['the join a merge uses', { ...BASE.MergeQueryNode, using: benign }],
    ['the assignments of an upsert', { ...BASE.InsertQueryNode, onConflict: { kind: 'OnConflictNode', updates: [benign] } }],
    ['the assignments of a duplicate key', { ...BASE.InsertQueryNode, onDuplicateKey: { kind: 'OnDuplicateKeyNode', updates: [benign] } }],
    ['the assignments of a merge', { ...BASE.MergeQueryNode, whens: [{ kind: 'WhenNode', condition: raw('true'), result: { kind: 'UpdateQueryNode', updates: [benign] } }] }],
  ])('%s refuses it', (_, node) => {
    expect(() => guard(node)).toThrow(refusal);
  });

  it('refuses a long name where a whole row is read, on Postgres', () => {
    const long = 'x'.repeat(63);
    const selection = { kind: 'SelectionNode', selection: { kind: 'FunctionNode', func: 'to_json', arguments: [{ kind: 'TableNode', table: { kind: 'SchemableIdentifierNode', identifier: ident(`${long}b`) } }] } };
    const node = { ...BASE.SelectQueryNode, from: { kind: 'FromNode', froms: [{ kind: 'AliasNode', node: accounts, alias: ident(long) }] }, selections: [selection] };
    expect(() => guardSecrets(node as unknown as RootOperationNode, new SchemaMetadata('pgsql'))).toThrow(/^\[marmeon:D10\] .*63 bytes/);
  });
});
