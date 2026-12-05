import { withCode } from '@marmeon/core/internal';
import type { OperationNodeKind } from 'kysely';

/**
 * What the secret guard does with each property of the query nodes it walks. A node of a kind listed here may set only the
 * properties listed for it: one that is not listed is refused (D10), so a property a newer Kysely adds is never passed on unread.
 * `secret-guard-nodes.test.ts` compares these lists with the properties Kysely declares.
 *
 * - `source`: a table or subquery the statement reads or writes — it becomes a source of the statement.
 * - `read`: an expression whose value can leave the database (a selection, a modifier, an output clause): its columns are read.
 * - `scan`: an expression whose value stays in the database (a condition, an order, a limit): only the subqueries and relations in it are checked.
 * - `visit`: the guard's own code reads the property (a with clause, selections, values, a returning clause, set operations).
 * - `skip`: nothing in it can hold a column or a subquery: a keyword or a flag the compiler writes as it is. A list of column names is walked.
 *
 * An `explain`'s format is checked as an identifier at the root, since the compiler writes it as it is; its options are scanned.
 * @internal
 */
export type Mode = 'source' | 'read' | 'scan' | 'visit' | 'skip';

/** The properties of the statements the guard checks as a select or a write. @internal */
export const STATEMENT_SHAPES = {
  SelectQueryNode: {
    with: 'visit',
    from: 'source',
    joins: 'source',
    selections: 'visit',
    distinctOn: 'scan',
    groupBy: 'scan',
    orderBy: 'scan',
    where: 'scan',
    having: 'scan',
    frontModifiers: 'read',
    endModifiers: 'read',
    limit: 'scan',
    offset: 'scan',
    fetch: 'scan',
    top: 'scan',
    setOperations: 'visit',
    explain: 'scan',
  },
  InsertQueryNode: {
    with: 'visit',
    into: 'source',
    columns: 'scan',
    values: 'visit',
    returning: 'visit',
    onConflict: 'scan',
    onDuplicateKey: 'scan',
    orAction: 'visit',
    replace: 'skip',
    defaultValues: 'skip',
    endModifiers: 'read',
    top: 'scan',
    output: 'read',
    explain: 'scan',
  },
  UpdateQueryNode: {
    with: 'visit',
    table: 'source',
    from: 'source',
    joins: 'source',
    where: 'scan',
    updates: 'scan',
    returning: 'visit',
    endModifiers: 'read',
    limit: 'scan',
    top: 'scan',
    output: 'read',
    orderBy: 'scan',
    explain: 'scan',
  },
  DeleteQueryNode: {
    with: 'visit',
    from: 'source',
    using: 'source',
    joins: 'source',
    where: 'scan',
    returning: 'visit',
    orderBy: 'scan',
    limit: 'scan',
    endModifiers: 'read',
    top: 'scan',
    output: 'read',
    explain: 'scan',
  },
  MergeQueryNode: {
    with: 'visit',
    into: 'source',
    using: 'source',
    whens: 'scan',
    top: 'scan',
    returning: 'visit',
    output: 'read',
    endModifiers: 'read',
  },
} as const satisfies Record<string, Record<string, Mode>>;

/**
 * The kinds whose properties the guard's own code reads, instead of the walk: what it visits and what it skips, and why. The two
 * lists together are the kind's properties; `secret-guard-nodes.test.ts` compares them with the properties Kysely declares.
 * @internal
 */
export const HANDLED_KINDS = {
  AliasNode: { visits: ['node', 'alias'], skips: {} },
  ReferenceNode: { visits: ['column', 'table'], skips: {} },
  ColumnNode: { visits: ['column'], skips: {} },
  TableNode: { visits: ['table'], skips: {} },
  FunctionNode: { visits: ['func', 'arguments'], skips: {} },
  AggregateFunctionNode: { visits: ['func', 'aggregated', 'orderBy', 'withinGroup', 'filter', 'over'], skips: { distinct: 'a flag' } },
  ColumnUpdateNode: { visits: ['column', 'value'], skips: {} },
  ValuesNode: { visits: ['values'], skips: {} },
  GeneratedNode: { visits: ['expression'], skips: { byDefault: 'a flag', always: 'a flag', identity: 'a flag', stored: 'a flag' } },
  SelectModifierNode: { visits: ['rawModifier'], skips: { modifier: 'a keyword (`for update`)', of: 'the tables a lock names: each is a table node, checked as one, and a name is no row' } },
  SetOperationNode: { visits: ['expression'], skips: { operator: 'a keyword', all: 'a flag' } },
  ParensNode: { visits: ['node'], skips: {} },
  ListNode: { visits: ['items'], skips: {} },
  JoinNode: { visits: ['joinType', 'table', 'on'], skips: {} },
  FromNode: { visits: ['froms'], skips: {} },
  WithNode: { visits: ['expressions', 'recursive'], skips: {} },
  CommonTableExpressionNode: { visits: ['name', 'materialized', 'expression'], skips: {} },
  OnConflictNode: { visits: ['columns', 'constraint', 'indexExpression', 'indexWhere', 'updates', 'updateWhere', 'doNothing'], skips: {} },
  OnDuplicateKeyNode: { visits: ['updates'], skips: {} },
  ReturningNode: { visits: ['selections'], skips: {} },
  WhenNode: { visits: ['condition', 'result'], skips: {} },
  SelectionNode: { visits: ['selection'], skips: {} },
  OrderByItemNode: { visits: ['orderBy', 'direction', 'nulls', 'collation'], skips: {} },
} as const satisfies Record<string, { readonly visits: readonly string[]; readonly skips: Readonly<Record<string, string>> }>;

/**
 * What a property of a statement holds: the kind of node a builder puts there, `*` for an expression of any kind (a source, a value, a
 * modifier of raw text), or a tuple of one of those for a list of them.
 * @internal
 */
export type Expected = OperationNodeKind | '*' | readonly [OperationNodeKind | '*'];

/** The properties of a statement that hold nodes: all but the ones its shape skips. */
type Held<K extends keyof typeof STATEMENT_SHAPES> = {
  readonly [P in keyof (typeof STATEMENT_SHAPES)[K] as (typeof STATEMENT_SHAPES)[K][P] extends 'skip' ? never : P]: Expected;
};

/**
 * What each property of each statement holds, for every property that is not skipped: a missing or an extra key is a compile error. A raw
 * node that carries the properties of the kind expected is refused (D10): the compiler would write its text and what it holds, and the
 * guard would have read the properties it was never given.
 * @internal
 */
export const EXPECTED_KINDS = {
  SelectQueryNode: {
    with: 'WithNode',
    from: 'FromNode',
    joins: ['JoinNode'],
    selections: ['SelectionNode'],
    distinctOn: ['*'],
    groupBy: 'GroupByNode',
    orderBy: 'OrderByNode',
    where: 'WhereNode',
    having: 'HavingNode',
    frontModifiers: ['SelectModifierNode'],
    endModifiers: ['SelectModifierNode'],
    limit: 'LimitNode',
    offset: 'OffsetNode',
    fetch: 'FetchNode',
    top: 'TopNode',
    setOperations: ['SetOperationNode'],
    explain: 'ExplainNode',
  },
  InsertQueryNode: {
    with: 'WithNode',
    into: 'TableNode',
    columns: ['ColumnNode'],
    values: '*',
    returning: 'ReturningNode',
    onConflict: 'OnConflictNode',
    onDuplicateKey: 'OnDuplicateKeyNode',
    orAction: 'OrActionNode',
    endModifiers: ['*'],
    top: 'TopNode',
    output: 'OutputNode',
    explain: 'ExplainNode',
  },
  UpdateQueryNode: {
    with: 'WithNode',
    table: '*',
    from: 'FromNode',
    joins: ['JoinNode'],
    where: 'WhereNode',
    updates: ['ColumnUpdateNode'],
    returning: 'ReturningNode',
    endModifiers: ['*'],
    limit: 'LimitNode',
    top: 'TopNode',
    output: 'OutputNode',
    orderBy: 'OrderByNode',
    explain: 'ExplainNode',
  },
  DeleteQueryNode: {
    with: 'WithNode',
    from: 'FromNode',
    using: 'UsingNode',
    joins: ['JoinNode'],
    where: 'WhereNode',
    returning: 'ReturningNode',
    orderBy: 'OrderByNode',
    limit: 'LimitNode',
    endModifiers: ['*'],
    top: 'TopNode',
    output: 'OutputNode',
    explain: 'ExplainNode',
  },
  MergeQueryNode: {
    with: 'WithNode',
    into: '*',
    using: 'JoinNode',
    whens: ['WhenNode'],
    top: 'TopNode',
    returning: 'ReturningNode',
    output: 'OutputNode',
    endModifiers: ['*'],
  },
} as const satisfies { readonly [K in keyof typeof STATEMENT_SHAPES]: Held<K> };

/**
 * Every kind of node Kysely has, and what the guard's walk does with it. `satisfies` makes a kind Kysely adds a compile error here, and
 * {@link childrenOf} refuses one that still gets through at runtime (a plugin's node, a newer Kysely than the types).
 *
 * - `walked`: the walk visits every property the kind has; the nodes a statement is made of, and the DDL around them. The code that
 *   treats a kind in its own way (a select, a reference, a function) runs before the walk reaches it.
 * - `harmless`: nothing in it can hold a column, a table or a subquery, for the reason given.
 *
 * `properties` is what Kysely declares for the kind; `secret-guard-nodes.test.ts` compares it, so a field a newer Kysely adds turns the
 * test red until someone decides what the walk does with it.
 * @internal
 */
export const NODE_KINDS = {
  // A name: its use as a column or table is judged where it is read, never by what it holds.
  IdentifierNode: { mode: 'harmless', properties: ['name'] },
  SchemableIdentifierNode: { mode: 'walked', properties: ['identifier', 'schema'] },
  RawNode: { mode: 'walked', properties: ['parameters', 'sqlFragments'] },
  SelectQueryNode: { mode: 'walked', properties: ['distinctOn', 'endModifiers', 'explain', 'fetch', 'from', 'frontModifiers', 'groupBy', 'having', 'joins', 'limit', 'offset', 'orderBy', 'selections', 'setOperations', 'top', 'where', 'with'] },
  SelectionNode: { mode: 'walked', properties: ['selection'] },
  ReferenceNode: { mode: 'walked', properties: ['column', 'table'] },
  ColumnNode: { mode: 'walked', properties: ['column'] },
  TableNode: { mode: 'walked', properties: ['table'] },
  AliasNode: { mode: 'walked', properties: ['alias', 'node'] },
  FromNode: { mode: 'walked', properties: ['froms'] },
  // `*`: it has no properties.
  SelectAllNode: { mode: 'harmless', properties: [] },
  AndNode: { mode: 'walked', properties: ['left', 'right'] },
  OrNode: { mode: 'walked', properties: ['left', 'right'] },
  ParensNode: { mode: 'walked', properties: ['node'] },
  // A bound value, never a node of the query: it holds data.
  ValueNode: { mode: 'harmless', properties: ['immediate', 'value'] },
  ValueListNode: { mode: 'walked', properties: ['values'] },
  // A list of bound values: it holds data.
  PrimitiveValueListNode: { mode: 'harmless', properties: ['values'] },
  JoinNode: { mode: 'walked', properties: ['joinType', 'on', 'table'] },
  // An operator symbol: a string.
  OperatorNode: { mode: 'harmless', properties: ['operator'] },
  WhereNode: { mode: 'walked', properties: ['where'] },
  InsertQueryNode: { mode: 'walked', properties: ['columns', 'defaultValues', 'endModifiers', 'explain', 'into', 'onConflict', 'onDuplicateKey', 'orAction', 'output', 'replace', 'returning', 'top', 'values', 'with'] },
  DeleteQueryNode: { mode: 'walked', properties: ['endModifiers', 'explain', 'from', 'joins', 'limit', 'orderBy', 'output', 'returning', 'top', 'using', 'where', 'with'] },
  ReturningNode: { mode: 'walked', properties: ['selections'] },
  CreateTableNode: { mode: 'walked', properties: ['columns', 'constraints', 'endModifiers', 'frontModifiers', 'ifNotExists', 'indexes', 'onCommit', 'selectQuery', 'table', 'temporary'] },
  ColumnDefinitionNode: { mode: 'walked', properties: ['autoIncrement', 'check', 'column', 'dataType', 'defaultTo', 'endModifiers', 'frontModifiers', 'generated', 'identity', 'ifNotExists', 'notNull', 'nullsNotDistinct', 'primaryKey', 'references', 'unique', 'unsigned'] },
  AddColumnNode: { mode: 'walked', properties: ['column'] },
  DropTableNode: { mode: 'walked', properties: ['cascade', 'ifExists', 'table', 'temporary'] },
  // A type name: a string.
  DataTypeNode: { mode: 'harmless', properties: ['dataType'] },
  OrderByNode: { mode: 'walked', properties: ['items'] },
  OrderByItemNode: { mode: 'walked', properties: ['collation', 'direction', 'nulls', 'orderBy'] },
  GroupByNode: { mode: 'walked', properties: ['items'] },
  GroupByItemNode: { mode: 'walked', properties: ['groupBy'] },
  UpdateQueryNode: { mode: 'walked', properties: ['endModifiers', 'explain', 'from', 'joins', 'limit', 'orderBy', 'output', 'returning', 'table', 'top', 'updates', 'where', 'with'] },
  ColumnUpdateNode: { mode: 'walked', properties: ['column', 'value'] },
  LimitNode: { mode: 'walked', properties: ['limit'] },
  OffsetNode: { mode: 'walked', properties: ['offset'] },
  OnConflictNode: { mode: 'walked', properties: ['columns', 'constraint', 'doNothing', 'indexExpression', 'indexWhere', 'updateWhere', 'updates'] },
  OnDuplicateKeyNode: { mode: 'walked', properties: ['updates'] },
  CreateIndexNode: { mode: 'walked', properties: ['columns', 'ifNotExists', 'name', 'nullsNotDistinct', 'table', 'unique', 'using', 'where'] },
  DropIndexNode: { mode: 'walked', properties: ['cascade', 'ifExists', 'name', 'table'] },
  ListNode: { mode: 'walked', properties: ['items'] },
  ReferencesNode: { mode: 'walked', properties: ['columns', 'onDelete', 'onUpdate', 'table'] },
  PrimaryKeyConstraintNode: { mode: 'walked', properties: ['columns', 'deferrable', 'initiallyDeferred', 'name'] },
  UniqueConstraintNode: { mode: 'walked', properties: ['columns', 'deferrable', 'initiallyDeferred', 'name', 'nullsNotDistinct'] },
  CheckConstraintNode: { mode: 'walked', properties: ['expression', 'name'] },
  ForeignKeyConstraintNode: { mode: 'walked', properties: ['columns', 'deferrable', 'initiallyDeferred', 'name', 'onDelete', 'onUpdate', 'references'] },
  WithNode: { mode: 'walked', properties: ['expressions', 'recursive'] },
  CommonTableExpressionNode: { mode: 'walked', properties: ['expression', 'materialized', 'name'] },
  HavingNode: { mode: 'walked', properties: ['having'] },
  CreateSchemaNode: { mode: 'walked', properties: ['ifNotExists', 'schema'] },
  DropSchemaNode: { mode: 'walked', properties: ['cascade', 'ifExists', 'schema'] },
  AlterTableNode: { mode: 'walked', properties: ['addConstraint', 'addIndex', 'columnAlterations', 'dropConstraint', 'dropIndex', 'renameConstraint', 'renameTo', 'setSchema', 'table'] },
  ModifyColumnNode: { mode: 'walked', properties: ['column'] },
  DropColumnNode: { mode: 'walked', properties: ['column', 'ifExists'] },
  RenameColumnNode: { mode: 'walked', properties: ['column', 'renameTo'] },
  AlterColumnNode: { mode: 'walked', properties: ['column', 'dataType', 'dataTypeExpression', 'dropDefault', 'dropNotNull', 'setDefault', 'setNotNull'] },
  AddConstraintNode: { mode: 'walked', properties: ['constraint'] },
  DropConstraintNode: { mode: 'walked', properties: ['constraintName', 'ifExists', 'modifier'] },
  CreateViewNode: { mode: 'walked', properties: ['as', 'columns', 'ifNotExists', 'materialized', 'name', 'orReplace', 'temporary'] },
  RefreshMaterializedViewNode: { mode: 'walked', properties: ['concurrently', 'name', 'withNoData'] },
  DropViewNode: { mode: 'walked', properties: ['cascade', 'ifExists', 'materialized', 'name'] },
  GeneratedNode: { mode: 'walked', properties: ['always', 'byDefault', 'expression', 'identity', 'stored'] },
  DefaultValueNode: { mode: 'walked', properties: ['defaultValue'] },
  OnNode: { mode: 'walked', properties: ['on'] },
  ValuesNode: { mode: 'walked', properties: ['values'] },
  CommonTableExpressionNameNode: { mode: 'walked', properties: ['columns', 'table'] },
  SelectModifierNode: { mode: 'walked', properties: ['modifier', 'of', 'rawModifier'] },
  CreateTypeNode: { mode: 'walked', properties: ['enum', 'name'] },
  DropTypeNode: { mode: 'walked', properties: ['additionalNames', 'cascade', 'ifExists', 'name'] },
  ExplainNode: { mode: 'walked', properties: ['format', 'options'] },
  // The keyword `default`: it has no properties.
  DefaultInsertValueNode: { mode: 'harmless', properties: [] },
  AggregateFunctionNode: { mode: 'walked', properties: ['aggregated', 'distinct', 'filter', 'func', 'orderBy', 'over', 'withinGroup'] },
  OverNode: { mode: 'walked', properties: ['orderBy', 'partitionBy'] },
  PartitionByNode: { mode: 'walked', properties: ['items'] },
  PartitionByItemNode: { mode: 'walked', properties: ['partitionBy'] },
  SetOperationNode: { mode: 'walked', properties: ['all', 'expression', 'operator'] },
  BinaryOperationNode: { mode: 'walked', properties: ['leftOperand', 'operator', 'rightOperand'] },
  UnaryOperationNode: { mode: 'walked', properties: ['operand', 'operator'] },
  UsingNode: { mode: 'walked', properties: ['tables'] },
  FunctionNode: { mode: 'walked', properties: ['arguments', 'func'] },
  CaseNode: { mode: 'walked', properties: ['else', 'isStatement', 'value', 'when'] },
  WhenNode: { mode: 'walked', properties: ['condition', 'result'] },
  JSONReferenceNode: { mode: 'walked', properties: ['reference', 'traversal'] },
  JSONPathNode: { mode: 'walked', properties: ['inOperator', 'pathLegs'] },
  // One step of a JSON path: a type and a key or index, both plain values.
  JSONPathLegNode: { mode: 'harmless', properties: ['type', 'value'] },
  JSONOperatorChainNode: { mode: 'walked', properties: ['operator', 'values'] },
  TupleNode: { mode: 'walked', properties: ['values'] },
  MergeQueryNode: { mode: 'walked', properties: ['endModifiers', 'into', 'output', 'returning', 'top', 'using', 'whens', 'with'] },
  // The flags of a `when [not] matched`: booleans only.
  MatchedNode: { mode: 'harmless', properties: ['bySource', 'not'] },
  AddIndexNode: { mode: 'walked', properties: ['columns', 'ifNotExists', 'name', 'unique', 'using'] },
  CastNode: { mode: 'walked', properties: ['dataType', 'expression'] },
  FetchNode: { mode: 'walked', properties: ['modifier', 'rowCount'] },
  TopNode: { mode: 'walked', properties: ['expression', 'modifiers'] },
  OutputNode: { mode: 'walked', properties: ['selections'] },
  // The keyword of an `insert or ignore`: a string.
  OrActionNode: { mode: 'harmless', properties: ['action'] },
  CollateNode: { mode: 'walked', properties: ['collation'] },
  RenameConstraintNode: { mode: 'walked', properties: ['newName', 'oldName'] },
  AlterTypeNode: { mode: 'walked', properties: ['addValue', 'name', 'renameTo', 'renameValue', 'setSchema'] },
  AddValueNode: { mode: 'walked', properties: ['ifNotExists', 'isBefore', 'neighborValue', 'value'] },
  RenameValueNode: { mode: 'walked', properties: ['newValue', 'oldValue'] },
} as const satisfies Record<OperationNodeKind, { readonly mode: 'walked' | 'harmless'; readonly properties: readonly string[] }>;

/**
 * The values of `node` the walk goes on to: the properties of a kind it walks, none for one that is harmless. A node of a kind that is
 * not listed, or an object that is no node, is refused (D10): it is never walked by whatever properties it happens to have.
 * @internal
 */
export function childrenOf(node: object, what = 'This query'): unknown[] {
  // A list of nodes is walked item by item.
  if (Array.isArray(node)) return node.filter((value) => value !== null && typeof value === 'object');
  const kind = (node as { kind?: unknown }).kind;
  if (typeof kind !== 'string' || !Object.hasOwn(NODE_KINDS, kind)) {
    throw new Error(
      withCode('D10', `${what} holds ${typeof kind === 'string' ? `a node of the kind ${JSON.stringify(kind)}` : 'something that is no node'}, which the secret guard does not know, so it cannot check what it holds for secret columns — the query was not sent. Report it as a bug. See docs/migrations.md#secret-columns.`),
    );
  }
  if (NODE_KINDS[kind as keyof typeof NODE_KINDS].mode === 'harmless') return [];
  return Object.values(node).filter((value) => value !== null && typeof value === 'object');
}
