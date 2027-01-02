import type { Application, ModuleDefinition } from '@marmeon/core';
import {
  AliasNode,
  CamelCasePlugin,
  ColumnNode,
  expressionBuilder,
  HavingNode,
  IdentifierNode,
  JoinNode,
  LimitNode,
  OnNode,
  OperationNodeTransformer,
  OrderByItemNode,
  QueryNode,
  ReferenceNode,
  SchemableIdentifierNode,
  SelectionNode,
  SelectModifierNode,
  SelectQueryNode,
  sql,
  TableNode,
  ValueNode,
  type Kysely,
  type KyselyPlugin,
} from 'kysely';
import { jsonArrayFrom as mysqlArray, jsonBuildObject as mysqlBuild } from 'kysely/helpers/mysql';
import { jsonArrayFrom as pgArray, jsonBuildObject as pgBuild } from 'kysely/helpers/postgres';
import { jsonArrayFrom as sqliteArray, jsonBuildObject as sqliteBuild } from 'kysely/helpers/sqlite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { workspaceTempDir } from '../../../scripts/test/temp-dir.js';
import { drivers, freshConnections, unfresh } from './__fixtures__/databases.ts';
import { Migrator, type Connections } from './index.ts';

const root = workspaceTempDir('marmeon-relations-renamed-');
const modules: ModuleDefinition[] = [
  { name: 'shop', migrations: new URL('./__fixtures__/migrations/relations-renamed/', import.meta.url) },
];
const SEEN = '2026-10-01T08:00:00.000Z';
const LIST = { table: 'item_rows', foreignKey: 'owner_id', localKey: 'id' };
const NOTES = { table: 'item_notes', foreignKey: 'item_row_id', localKey: 'id' };

/** Reads the other of two columns: a translation applied twice would give the written names back. */
class Swap extends OperationNodeTransformer {
  protected override transformIdentifier(node: IdentifierNode): IdentifierNode {
    if (node.name === 'is_on') return IdentifierNode.create('unit_price');
    if (node.name === 'unit_price') return IdentifierNode.create('is_on');

    return node;
  }
}

/** Sends a table to another one, and nothing else that has its name (a column, an alias). */
class Redirect extends OperationNodeTransformer {
  readonly #from: string;
  readonly #to: string;

  constructor(from: string, to: string) {
    super();
    this.#from = from;
    this.#to = to;
  }

  protected override transformSchemableIdentifier(node: SchemableIdentifierNode): SchemableIdentifierNode {
    return node.identifier.name === this.#from ? SchemableIdentifierNode.create(this.#to) : node;
  }
}

/** Renames every identifier of one name. */
class Rewrite extends OperationNodeTransformer {
  protected override transformIdentifier(node: IdentifierNode): IdentifierNode {
    return node.name === 'item_notes' ? IdentifierNode.create('item_notes_view') : node;
  }
}

/** Renames `unit_cost` of `owners` only: one name, two targets. */
class PerTable extends OperationNodeTransformer {
  protected override transformReference(node: ReferenceNode): ReferenceNode {
    const own = node.table?.table.identifier.name === 'owners' && ColumnNode.is(node.column);

    return own && (node.column as ColumnNode).column.name === 'unit_cost'
      ? ReferenceNode.create(ColumnNode.create('title'), TableNode.create('owners'))
      : super.transformReference(node);
  }
}

/** ANDs a condition onto the `on` of every join. */
class Narrowing extends OperationNodeTransformer {
  protected override transformJoin(node: JoinNode): JoinNode {
    const join = super.transformJoin(node);
    const present = expressionBuilder<any, any>()('item_rows.title', 'is not', null).toOperationNode();

    return join.on ? { ...join, on: OnNode.cloneWithOperation(join.on, 'And', present) } : join;
  }
}

/** ANDs a condition onto every `having`. */
class Having extends OperationNodeTransformer {
  protected override transformSelectQuery(node: SelectQueryNode): SelectQueryNode {
    const query = super.transformSelectQuery(node);
    const present = expressionBuilder<any, any>()('item_rows.title', 'is not', null).toOperationNode();

    return query.having ? { ...query, having: HavingNode.cloneWithOperation(query.having, 'And', present) } : query;
  }
}

const untouched: KyselyPlugin['transformResult'] = async ({ result }) => result;
const swapping: KyselyPlugin = { transformQuery: ({ node }) => new Swap().transformNode(node), transformResult: untouched };
const filtering: KyselyPlugin = {
  transformQuery: ({ node }) => (SelectQueryNode.is(node) ? QueryNode.cloneWithWhere(node, sql`1 = 1`.toOperationNode()) : node),
  transformResult: untouched,
};
const rewriting = (transformer: OperationNodeTransformer): KyselyPlugin => ({
  transformQuery: ({ node }) => transformer.transformNode(node),
  transformResult: untouched,
});
const adding = (condition: () => any): KyselyPlugin => ({
  transformQuery: ({ node }) => (SelectQueryNode.is(node) ? QueryNode.cloneWithWhere(node, condition()) : node),
  transformResult: untouched,
});
const bigNumMissing = adding(() => expressionBuilder<any, any>()('owners.big_num', 'is', null).toOperationNode());
/** Adds an order, a limit and a modifier at each end to the query itself. */
const ordering: KyselyPlugin = {
  transformQuery: ({ node }) => {
    if (!SelectQueryNode.is(node)) return node;
    const byId = OrderByItemNode.create(ReferenceNode.create(ColumnNode.create('id'), TableNode.create('owners')));

    const comment = SelectModifierNode.createWithExpression(sql`/* added */`.toOperationNode());
    const modified = QueryNode.cloneWithEndModifier(SelectQueryNode.cloneWithFrontModifier(node, comment), comment);

    return SelectQueryNode.cloneWithLimit(
      SelectQueryNode.cloneWithOrderByItems(modified, [byId]),
      LimitNode.create(ValueNode.create(10)),
    );
  },
  transformResult: untouched,
};
/** Reverses the selections of the query itself. */
const reversing: KyselyPlugin = {
  transformQuery: ({ node }) => (SelectQueryNode.is(node) ? { ...node, selections: [...node.selections!].reverse() } : node),
  transformResult: untouched,
};
/** Adds a selection and a condition that compares columns. */
const widening: KyselyPlugin = {
  transformQuery: ({ node }) => {
    if (!SelectQueryNode.is(node)) return node;
    const extra = SelectionNode.create(AliasNode.create(ValueNode.createImmediate(1), IdentifierNode.create('extra')));
    const same = expressionBuilder<any, any>()('item_rows.owner_id', '=', sql.ref('item_rows.owner_id')).toOperationNode();

    return QueryNode.cloneWithWhere(SelectQueryNode.cloneWithSelections(node, [extra]), same);
  },
  transformResult: untouched,
};

// Runs on Postgres with MARMEON_TEST_PGSQL_URL and on MySQL with MARMEON_TEST_MYSQL_URL.
describe.each(drivers)('relations under a plugin that renames, on %s', (driver) => {
  let connections: Connections;
  let close: () => Promise<void>;
  let db: Kysely<any>;
  let single: number;
  let several: number;
  let bare: number;

  // MySQL has no RETURNING: the id of the row it inserted comes with the result.
  const insert = async (table: string, values: Record<string, unknown>): Promise<number> => {
    const into = db.insertInto(table).values(values);

    return driver === 'mysql'
      ? Number((await into.executeTakeFirstOrThrow()).insertId)
      : (await into.returning('id').executeTakeFirstOrThrow()).id;
  };

  beforeAll(async () => {
    ({ connections, close } = await freshConnections(driver));
    await new Migrator({ modules, root } as unknown as Application, connections).migrate();
    db = connections.get<any>();
    const owner = {
      is_on: true,
      meta_data: JSON.stringify({ tags: ['x'] }),
      unit_price: '12.50',
      big_num: 5,
      seen_at: SEEN,
      born_on: '2000-02-03',
      raw_bytes: Buffer.from('hi'),
      title: 'Acme',
    };
    const item = { is_done: true, done_at: SEEN, unit_cost: '3.50', tag_list: JSON.stringify(['a', 'b']) };

    single = await insert('owners', owner);
    several = await insert('owners', owner);
    const row = await insert('item_rows', { ...item, owner_id: single, title: 'one' });

    await insert('item_notes', { item_row_id: row, is_open: true });
    bare = await insert('owners', { ...owner, big_num: null });
    await insert('item_rows', { ...item, owner_id: bare, title: 'bare' });
    // A table the schema does not know.
    await sql`create view item_notes_view as select * from item_notes`.execute(db);
    // Neither in the order asked for nor in its reverse.
    for (const title of ['b', 'c', 'a']) await insert('item_rows', { ...item, owner_id: several, title });
  });
  afterAll(() => close());

  const camel = () => db.withPlugin(new CamelCasePlugin());
  const ownersOf = (target: Kysely<any>, owner = single) =>
    target.selectFrom('owners').select('owners.id').where('owners.id', '=', owner);

  // SQLite refuses bytes in JSON, with a plugin or without.
  const bytes = driver === 'sqlite' ? [] : ['owners.rawBytes', 'owners.rawBytes as raw'];
  const outerColumns = [
    'item_rows.title',
    'owners.isOn',
    'owners.isOn as flag',
    'owners.metaData',
    'owners.metaData as meta',
    'owners.unitPrice',
    'owners.unitPrice as price',
    'owners.bigNum',
    'owners.seenAt',
    'owners.seenAt as seen',
    'owners.bornOn',
    ...bytes,
  ];
  const outerValues = {
    title: 'one',
    isOn: true,
    flag: true,
    metaData: { tags: ['x'] },
    meta: { tags: ['x'] },
    unitPrice: '12.50',
    price: '12.50',
    bigNum: 5,
    seenAt: SEEN,
    seen: SEEN,
    bornOn: '2000-02-03',
    ...(driver === 'sqlite' ? {} : { rawBytes: '\\x6869', raw: '\\x6869' }),
  };
  const ownColumns = (q: any) =>
    q.select([
      'item_rows.title',
      'item_rows.isDone',
      'item_rows.isDone as done',
      'item_rows.doneAt',
      'item_rows.unitCost',
      'item_rows.tagList',
    ]);
  const ownValues = { title: 'one', isDone: true, done: true, doneAt: SEEN, unitCost: '3.50', tagList: ['a', 'b'] };
  const defaults = () => ({
    id: expect.any(Number),
    ownerId: single,
    title: 'one',
    isDone: true,
    doneAt: SEEN,
    unitCost: '3.50',
    tagList: ['a', 'b'],
  });
  const ordered = (q: any) => q.select(['item_rows.title', 'item_rows.isDone']).orderBy('item_rows.title', 'desc');
  const sorted = [
    { title: 'c', isDone: true },
    { title: 'b', isDone: true },
    { title: 'a', isDone: true },
  ];

  it.each([
    ['the connection', (owner: number) => ownersOf(camel(), owner)],
    ['the builder', (owner: number) => ownersOf(db, owner).withPlugin(new CamelCasePlugin())],
  ])('converts the columns of the outer row, with the plugin on %s', async (_where, from) => {
    const rows = await (from(single) as any).withRelation('list', LIST, (q: any) => q.select(outerColumns)).execute();

    expect(rows).toEqual([{ id: single, list: [outerValues] }]);
  });

  it('converts the columns of the relation itself, written in camelCase', async () => {
    const rows = await (ownersOf(camel()) as any).withRelation('list', LIST, ownColumns).execute();

    expect(rows).toEqual([{ id: single, list: [ownValues] }]);
  });

  it('converts a relation with a name of two words, loading a list and one row', async () => {
    const rows = await (ownersOf(camel()) as any)
      .withRelation('itemList', LIST)
      .withRelation('firstItem', { ...LIST, one: true })
      .execute();

    expect(rows).toEqual([{ id: single, itemList: [defaults()], firstItem: defaults() }]);
  });

  it('keeps the order of a relation with a name of two words, and no key of its own in the rows', async () => {
    const rows = await (ownersOf(camel(), several) as any).withRelation('itemList', LIST, ordered).execute();

    expect(rows).toEqual([{ id: several, itemList: sorted }]);
  });

  it('converts the outer column of with()', async () => {
    const rows = await (ownersOf(camel()) as any)
      .with('item_rows', (q: any) => q.select(['item_rows.title', 'owners.isOn']))
      .execute();

    expect(rows).toEqual([{ id: single, itemRows: [{ title: 'one', isOn: true }] }]);
  });

  it('converts a nested relation, with the columns of the rows above it', async () => {
    const rows = await (ownersOf(camel()) as any)
      .withRelation('list', LIST, (q: any) =>
        q
          .select(['item_rows.title'])
          // `id`, a name the schema knows as written: without one the relation adds its table's columns beside `isOpen`.
          .withRelation('allNotes', NOTES, (n: any) =>
            n.select(['item_notes.id', 'item_notes.isOpen', 'item_rows.isDone', 'item_rows.unitCost as cost', 'owners.isOn']),
          ),
      )
      .execute();

    expect(rows).toEqual([
      {
        id: single,
        list: [{ title: 'one', allNotes: [{ id: expect.any(Number), isOpen: true, isDone: true, cost: '3.50', isOn: true }] }],
      },
    ]);
  });

  it.each([
    ['itemNotes', 'itemNotes'],
    ['itemNotes as theNotes', 'theNotes'],
  ])('converts the columns of a table joined in the callback as %s', async (join, ref) => {
    const rows = await (ownersOf(camel()) as any)
      .withRelation('list', LIST, (q: any) =>
        q.innerJoin(join, `${ref}.itemRowId`, 'item_rows.id').select(['item_rows.title', `${ref}.isOpen`]),
      )
      .execute();

    expect(rows).toEqual([{ id: single, list: [{ title: 'one', isOpen: true }] }]);
  });

  it('gives a query before the schema is loaded the same values as one after it', async () => {
    const load = () => (ownersOf(camel()) as any).withRelation('itemList', LIST, ownColumns).execute();
    const expected = [{ id: single, itemList: [ownValues] }];
    const fresh = unfresh(connections);
    let cold: unknown;

    try {
      cold = await load();
    } finally {
      fresh();
    }

    expect(cold).toEqual(expected);
    expect(await load()).toEqual(expected);
  });

  it('converts the rows of a builder that runs a second time', async () => {
    const query = (ownersOf(camel(), several) as any).withRelation('itemList', LIST, ordered);
    const expected = [{ id: several, itemList: sorted }];

    expect(await query.execute()).toEqual(expected);
    expect(await query.execute()).toEqual(expected);
  });

  it('gives each alias the type of the column a plugin that swaps two names really reads, twice', async () => {
    const query = (ownersOf(db.withPlugin(swapping)) as any).withRelation('list', LIST, (q: any) =>
      q.select(['item_rows.title', 'owners.is_on as first', 'owners.unit_price as second']),
    );
    const expected = [{ id: single, list: [{ title: 'one', first: '12.50', second: true }] }];

    expect(await query.execute()).toEqual(expected);
    expect(await query.execute()).toEqual(expected);
  });

  it.each([
    ['after', [new CamelCasePlugin(), filtering]],
    ['before', [filtering, new CamelCasePlugin()]],
  ])('converts where another plugin adds a condition %s the renaming one', async (_order, plugins) => {
    const target = plugins.reduce((added, plugin) => added.withPlugin(plugin), db);
    const rows = await (ownersOf(target) as any).withRelation('itemList', LIST, ownColumns).execute();

    expect(rows).toEqual([{ id: single, itemList: [ownValues] }]);
  });

  it('leaves the values of a query without an added plugin as they were', async () => {
    const [outer] = await (ownersOf(db) as any)
      .withRelation('list', LIST, (q: any) => q.select(['item_rows.title', 'owners.is_on', 'owners.unit_price as price']))
      .execute();
    const [nested] = await (ownersOf(db) as any)
      .withRelation('item_list', LIST, (q: any) =>
        q.select(['item_rows.title']).withRelation('all_notes', NOTES, (n: any) => n.select(['item_notes.is_open'])),
      )
      .execute();
    const [list] = await (ownersOf(db, several) as any)
      .withRelation('item_list', LIST, (q: any) =>
        q.select(['item_rows.title', 'item_rows.is_done']).orderBy('item_rows.title', 'desc'),
      )
      .execute();

    expect(outer).toEqual({ id: single, list: [{ title: 'one', is_on: true, price: '12.50' }] });
    expect(nested).toEqual({ id: single, item_list: [{ title: 'one', all_notes: [{ is_open: true }] }] });
    expect(list).toEqual({
      id: several,
      item_list: [
        { title: 'c', is_done: true },
        { title: 'b', is_done: true },
        { title: 'a', is_done: true },
      ],
    });
  });

  it('converts each run of a compiled query, and of a second one compiled beside it', async () => {
    const builder = (ownersOf(db.withPlugin(swapping)) as any).withRelation('list', LIST, (q: any) =>
      q.select(['item_rows.title', 'owners.is_on as first', 'owners.unit_price as second']),
    );
    const expected = [{ id: single, list: [{ title: 'one', first: '12.50', second: true }] }];
    const first = builder.compile();
    const second = builder.compile();

    for (const query of [first, first, second]) expect((await db.executeQuery(query)).rows).toEqual(expected);
  });

  it.each([
    ['is_done', 'unit_cost', { is_done: true, unit_cost: '3.50' }],
    ['title', 'tag_list', { title: 'one', tag_list: ['a', 'b'] }],
  ])('converts sibling builders that run together and select %s and %s in either order', async (one, other, values) => {
    const base = ownersOf(db.withPlugin(filtering)) as any;
    const select = (columns: string[]) =>
      base.withRelation('l', LIST, (q: any) => q.select(columns.map((column) => `item_rows.${column}`)));
    const expected = [{ id: single, l: [values] }];

    for (const columns of [
      [one, other],
      [other, one],
    ]) {
      const rows = await Promise.all([select(columns).execute(), select([...columns].reverse()).execute()]);

      expect(rows).toEqual([expected, expected]);
    }
  });

  it.each([
    ['after', [new CamelCasePlugin(), bigNumMissing]],
    ['before', [bigNumMissing, new CamelCasePlugin()]],
  ])('takes no name from a condition another plugin adds %s the renaming one', async (_order, plugins) => {
    const target = plugins.reduce((added, plugin) => added.withPlugin(plugin), db);
    const rows = await (ownersOf(target, bare) as any)
      .where('owners.isOn', '=', true)
      .withRelation('list', LIST, (q: any) => q.select(['item_rows.title', 'owners.isOn']))
      .execute();

    expect(rows).toEqual([{ id: bare, list: [{ title: 'bare', isOn: true }] }]);
  });

  it('takes no name from a condition where a plugin also adds a selection', async () => {
    const rows = await (db.withPlugin(widening) as Kysely<any>)
      .selectFrom('item_rows')
      .select('item_rows.id')
      .where('item_rows.owner_id', '=', single)
      .where('item_rows.unit_cost', '>', '0')
      .withRelation('notes', NOTES, (q: any) => q.select(['item_notes.is_open', 'item_rows.unit_cost']))
      .execute();

    expect(rows).toEqual([{ id: expect.any(Number), extra: 1, notes: [{ is_open: true, unit_cost: '3.50' }] }]);
  });

  it('keeps the table as written where a plugin sends it to one the schema does not know', async () => {
    const rows = await (ownersOf(db.withPlugin(rewriting(new Rewrite()))) as any)
      .withRelation('list', LIST, (q: any) =>
        q.select(['item_rows.title']).withRelation('notes', NOTES, (n: any) => n.select(['item_notes.is_open'])),
      )
      .execute();

    expect(rows).toEqual([{ id: single, list: [{ title: 'one', notes: [{ is_open: true }] }] }]);
  });

  it('keeps a name as written where a plugin renames it differently per table', async () => {
    const rows = await (ownersOf(db.withPlugin(rewriting(new PerTable()))) as any)
      .withRelation('list', LIST, (q: any) =>
        q.select(['item_rows.title', 'item_rows.unit_cost', 'owners.unit_cost as owner_name']),
      )
      .execute();

    expect(rows).toEqual([{ id: single, list: [{ title: 'one', unit_cost: '3.50', owner_name: 'Acme' }] }]);
  });

  it('renames a table that has the name of an alias without renaming the alias', async () => {
    const rows = await (ownersOf(db.withPlugin(rewriting(new Redirect('lines', 'item_rows')))) as any)
      .withRelation('lines', LIST, (q: any) => q.select(['item_rows.title', 'lines.unit_cost']))
      .execute();

    expect(rows).toEqual([{ id: single, lines: [{ title: 'one', unit_cost: '3.50' }] }]);
  });

  // Builders derived from one base share their query id: the node the plugin passed on may be the sibling's.
  const filtered = () => ownersOf(db.withPlugin(filtering)) as any;
  const done = (q: any) => q.select(['item_rows.is_done']);

  it('keeps a text of one sibling as it is next to a relation of the other', async () => {
    const base = filtered();
    const named = () => base.select('owners.title as name').execute();
    const related = () => base.withRelation('l', LIST, done).execute();
    const expected = [{ id: single, name: 'Acme' }];

    expect((await Promise.all([named(), related()]))[0]).toEqual(expected);
    expect((await Promise.all([related(), named()]))[1]).toEqual(expected);
  });

  it('converts siblings with the same selections in another order', async () => {
    const base = filtered();
    const priceFirst = () => base.select('owners.unit_price as price').withRelation('l', LIST, done).execute();
    const listFirst = () => base.withRelation('l', LIST, done).select('owners.unit_price as price').execute();
    const expected = [{ id: single, price: '12.50', l: [{ is_done: true }] }];

    for (const run of [
      [priceFirst, listFirst],
      [listFirst, priceFirst],
    ]) {
      const rows = await Promise.all(run.map((query) => query()));

      expect(rows).toEqual([expected, expected]);
    }
  });

  it('converts the values where a plugin reverses the selections', async () => {
    const rows = await (ownersOf(db.withPlugin(reversing)) as any)
      .select('owners.unit_price as price')
      .withRelation('l', LIST, done)
      .execute();

    expect(rows).toEqual([{ id: single, price: '12.50', l: [{ is_done: true }] }]);
  });

  it('converts siblings whose relation selects two columns in opposite order, both ordered by one of them', async () => {
    const base = filtered();
    const select = (columns: string[]) => base.withRelation('l', LIST, (q: any) => q.select(columns).orderBy('item_rows.title'));
    const one = ['item_rows.title', 'item_rows.unit_cost'];
    const expected = [{ id: single, l: [{ title: 'one', unit_cost: '3.50' }] }];

    for (const columns of [one, [...one].reverse()]) {
      const rows = await Promise.all([select(columns).execute(), select([...columns].reverse()).execute()]);

      expect(rows).toEqual([expected, expected]);
    }
  });

  const build = driver === 'sqlite' ? sqliteBuild : driver === 'mysql' ? mysqlBuild : pgBuild;

  it('leaves a number too large for JSON in a call to build an object alone', async () => {
    const rows = await filtered()
      .select((eb: any) => build({ n: driver === 'pgsql' ? sql`${eb.val(5n)}::bigint` : eb.val(5n) }).as('made'))
      .withRelation('l', LIST, done)
      .execute();

    expect(rows).toEqual([{ id: single, made: { n: 5 }, l: [{ is_done: true }] }]);
  });

  it.runIf(driver !== 'pgsql')('leaves a number too large for JSON in raw json_object() alone', async () => {
    const rows = await filtered()
      .select(sql`json_object(${sql.join([sql.lit('n'), 5n])})`.as('made'))
      .withRelation('l', LIST, done)
      .execute();

    expect(rows).toEqual([{ id: single, made: expect.anything(), l: [{ is_done: true }] }]);
  });

  it.each([
    [
      'on',
      new Narrowing(),
      (q: any) =>
        q
          .innerJoin('itemNotes', (join: any) =>
            join.onRef('itemNotes.itemRowId', '=', 'item_rows.id').on('itemNotes.isOpen', '=', true),
          )
          .select(['item_rows.title', 'itemNotes.isOpen']),
      { title: 'one', isOpen: true },
    ],
    [
      'having',
      new Having(),
      (q: any) =>
        q
          .select(['item_rows.title', 'item_rows.isDone'])
          .groupBy(['item_rows.title', 'item_rows.isDone'])
          .having('item_rows.title', 'is not', null)
          .having('item_rows.isDone', '=', true),
      { title: 'one', isDone: true },
    ],
  ])('takes no name from `%s` where another plugin adds to it', async (_part, transformer, callback, row) => {
    const target = db.withPlugin(new CamelCasePlugin()).withPlugin(rewriting(transformer));
    const rows = await (ownersOf(target) as any).withRelation('list', LIST, callback).execute();

    expect(rows).toEqual([{ id: single, list: [row] }]);
  });

  it('converts a compiled query after the same builder was compiled before the schema was loaded', async () => {
    const builder = filtered().withRelation('l', LIST, done);
    const first = builder.compile();
    const fresh = unfresh(connections);

    try {
      builder.compile();
    } finally {
      fresh();
    }

    expect((await db.executeQuery(first)).rows).toEqual([{ id: single, l: [{ is_done: true }] }]);
  });

  it('converts a compiled query by its own names after a compiled sibling ran again', async () => {
    const base = ownersOf(db.withPlugin(swapping)) as any;
    const sibling = base.withRelation('l', LIST, done).compile();

    await db.executeQuery(sibling);
    const query = base.withRelation('list', LIST, (q: any) => q.select(['item_rows.title', 'owners.is_on as first'])).compile();

    // Run again, the sibling leaves its shapes as the last ones of the id they share.
    await db.executeQuery(sibling);

    expect((await db.executeQuery(query)).rows).toEqual([{ id: single, list: [{ title: 'one', first: '12.50' }] }]);
  });

  it('converts where another plugin adds an order, a limit and modifiers to the renaming one', async () => {
    const target = db.withPlugin(new CamelCasePlugin()).withPlugin(ordering);
    const rows = await (ownersOf(target) as any).withRelation('itemList', LIST, ownColumns).execute();

    expect(rows).toEqual([{ id: single, itemList: [ownValues] }]);
  });

  it('converts two relations where a plugin reverses the selections', async () => {
    const rows = await (ownersOf(db.withPlugin(reversing)) as any)
      .withRelation('a', LIST, done)
      .withRelation('b', LIST, (q: any) => q.select(['item_rows.unit_cost']))
      .select('owners.unit_price as price')
      .execute();

    expect(rows).toEqual([{ id: single, price: '12.50', a: [{ is_done: true }], b: [{ unit_cost: '3.50' }] }]);
  });

  it('keeps a translation of one node out of the shapes of another', async () => {
    const both = (q: any) => q.select(['item_rows.title', 'owners.is_on as first', 'owners.unit_price as second']);
    const base = ownersOf(db) as any;
    const other = base.withPlugin(filtering).select('owners.title as name').withRelation('list', LIST, both).compile();
    const swapped = base.withPlugin(swapping).withRelation('list', LIST, both).compile();

    await db.executeQuery(swapped);
    await db.executeQuery(swapped);

    expect((await db.executeQuery(other)).rows).toEqual([
      { id: single, name: 'Acme', list: [{ title: 'one', first: true, second: '12.50' }] },
    ]);
  });

  // Pins "nothing halfway": with one name ambiguous the other values stay as sent too, which is no result to wish for.
  it('translates no name where one of them is ambiguous', async () => {
    const target = db.withPlugin(new CamelCasePlugin()).withPlugin(rewriting(new PerTable()));
    const rows = await (ownersOf(target) as any)
      .withRelation('list', LIST, (q: any) =>
        q.select(['item_rows.title', 'item_rows.unitCost', 'owners.unitCost as ownerName', 'item_rows.isDone']),
      )
      .execute();
    const isDone = driver === 'pgsql' ? true : 1;

    expect(rows).toEqual([{ id: single, list: [{ title: 'one', unitCost: 3.5, ownerName: 'Acme', isDone }] }]);
  });

  it('takes a bound text for a value, not for a part of the statement', async () => {
    const base = ownersOf(camel()) as any;
    const tagged = (tag: string) =>
      base
        .select(sql`${tag}`.as('tag'))
        .withRelation('itemList', LIST, ownColumns)
        .execute();
    const [first] = await Promise.all([tagged('a'), tagged('b')]);

    expect(first).toEqual([{ id: single, tag: 'a', itemList: [ownValues] }]);
  });

  // No plugin: the sibling compiled last is the node on record, so the other one is rechecked.
  it('converts a relation beside a sibling that builds the same JSON itself, run together', async () => {
    const jsonArrayFrom = driver === 'sqlite' ? sqliteArray : driver === 'mysql' ? mysqlArray : pgArray;
    const cols = (q: any) => q.select(['item_rows.title', 'item_rows.is_done', 'item_rows.unit_cost']);
    const json = (eb: any) =>
      jsonArrayFrom(cols(eb.selectFrom('item_rows')).whereRef('item_rows.owner_id', '=', 'owners.id')).as('b');
    const base = ownersOf(db) as any;

    const rows = await Promise.all([
      base.withRelation('a', LIST, cols).select(json).execute(),
      base.select(json).withRelation('a', LIST, cols).execute(),
    ]);
    const a = [{ title: 'one', is_done: true, unit_cost: '3.50' }];

    expect(rows.map(([row]) => row.a)).toEqual([a, a]);
  });
});
