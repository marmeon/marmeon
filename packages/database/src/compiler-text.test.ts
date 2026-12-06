import {
  BinaryOperationNode,
  ColumnNode,
  JSONOperatorChainNode,
  JSONPathNode,
  JSONReferenceNode,
  ReferenceNode,
  SelectAllNode,
  type OperationNode,
  DummyDriver,
  ExpressionWrapper,
  OperatorNode,
  UnaryOperationNode,
  ValueNode,
  FunctionNode,
  RawNode,
  sql,
  ExplainNode,
  Kysely,
  MysqlAdapter,
  MysqlIntrospector,
  PostgresAdapter,
  PostgresIntrospector,
  SqliteAdapter,
  SqliteIntrospector,
  type DialectAdapter,
  type QueryCompiler,
} from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { driversWithMysql, freshConnections } from './__fixtures__/databases.ts';
import { refuseExplainFormat, refuseFunctionName } from './compiler-text.ts';
import type { Connections } from './connections.ts';
import { rawText } from './migrator-connection.ts';
import { createMysqlDialect } from './mysql.ts';
import { MarmeonMysqlCompiler } from './mysql-compiler.ts';
import { createPostgresDialect, MarmeonPostgresCompiler } from './postgres.ts';
import { createSqliteDialect, RowLockFreeCompiler } from './sqlite.ts';

// Kysely writes a function's name, an explain format and a minus before its operand into the statement as they are. Marmeon's three
// compilers check that text where it is written, for every connection.

interface Tables {
  items: { x: number };
  t: { flags: number; tenant_id: number };
}

const offline = (adapter: () => DialectAdapter, introspector: (db: Kysely<any>) => any, compiler: () => QueryCompiler): Kysely<Tables> =>
  new Kysely<Tables>({ dialect: { createAdapter: adapter, createDriver: () => new DummyDriver(), createIntrospector: introspector, createQueryCompiler: compiler } });

const drivers = {
  sqlite: offline(() => new SqliteAdapter(), (db) => new SqliteIntrospector(db), () => new RowLockFreeCompiler()),
  pgsql: offline(() => new PostgresAdapter(), (db) => new PostgresIntrospector(db), () => new MarmeonPostgresCompiler()),
  mysql: offline(() => new MysqlAdapter(), (db) => new MysqlIntrospector(db), () => new MarmeonMysqlCompiler()),
};

const D10 = /^\[marmeon:D10\] /;

describe.each(Object.entries(drivers))('the text Kysely writes as it is, on %s', (_, db) => {
  const select = (column: (eb: any) => any) => db.selectFrom('items').select((eb) => column(eb).as('n'));

  it('writes a minus before an operand that starts with a minus with a space, never as the start of a comment', () => {
    for (const column of [(eb: any) => eb.neg(eb.neg(eb.ref('x'))), (eb: any) => eb.neg(eb.lit(-1)), (eb: any) => eb.neg(eb(eb.neg(eb.ref('x')), '+', 1))]) {
      const { sql } = select(column).compile();
      expect(sql).not.toContain('--');
      expect(sql).toContain('- -');
    }
  });

  it('leaves a single minus as Kysely writes it, and spaces one before raw text or a value that starts with a minus', () => {
    expect(select((eb) => eb.neg(eb.ref('x'))).compile().sql).toMatch(/select -["`]x["`] as ["`]n["`] from ["`]items["`]/);
    expect(select((eb) => eb.neg(eb.val(1))).compile().sql).toMatch(/select -(\$1|\?) as/);
    expect(select((eb) => eb.neg(eb.lit(1))).compile().sql).toMatch(/select -1 as/);
    expect(select((eb) => eb.neg(sql`-x`)).compile().sql).toMatch(/select - -x as/);
    expect(select((eb) => eb.neg(eb.lit(-Infinity))).compile().sql).toMatch(/select - -Infinity as/);
  });

  it('spaces a minus before a negative bigint, a raw node that starts with a negative value, an alias of one, and a node of another kind', () => {
    expect(select(() => new ExpressionWrapper(UnaryOperationNode.create(OperatorNode.create('-'), ValueNode.createImmediate(-5n)))).compile().sql).toMatch(/select - -5 as/);
    expect(select((eb) => eb.neg(sql`${eb.lit(-1)}`)).compile().sql).toMatch(/select - -1 as/);
    expect(select((eb) => eb.neg(eb.lit(-1).as('a') as never)).compile().sql).toMatch(/select - -1 as/);
    expect(select((eb) => eb.neg(eb.refTuple('x', 'x') as never)).compile().sql).toMatch(/select - \(/);
    // Raw text that compiles to nothing hides what follows it: such a node gets the space too.
    for (const column of [(eb: any) => eb.neg(sql`${sql.join([])}${eb.lit(-1)}`), (eb: any) => eb.neg(sql`${sql.join([])}${eb.neg(eb.ref('x'))}`), (eb: any) => eb.neg(sql`${sql``}-1`)]) {
      expect(select(column).compile().sql).not.toContain('--');
    }
  });

  it('compiles deeply nested negations, one step of the check per level', () => {
    let column: any = (eb: any) => eb.ref('x');
    for (let depth = 0; depth < 60; depth++) {
      const inner = column;
      column = (eb: any) => eb.neg(eb(inner(eb), '+', 1));
    }
    expect(select(column).compile().sql).not.toContain('--');
  });

  it('refuses a function name that is no identifier, and lets a schema-qualified one through', () => {
    expect(() => select((eb) => eb.fn('lower) || (select 1', [eb.ref('x')])).compile()).toThrow(D10);
    expect(() => select((eb) => eb.fn.agg('count(*) --', [eb.ref('x')])).compile()).toThrow(D10);
    expect(() => select((eb) => eb.fn('"MyFunc"', [eb.ref('x')])).compile()).toThrow(D10);
    expect(() => select((eb) => eb.fn('my$fn', [eb.ref('x')])).compile()).toThrow(D10);
    expect(select((eb) => eb.fn('pg_catalog.lower', [eb.ref('x')])).compile().sql).toContain('pg_catalog.lower(');
  });

  it('refuses an explain format that is no plain identifier, and lets a plain one through', () => {
    const explained = (format: string) => {
      const node = { ...db.selectFrom('items').select('x').toOperationNode(), explain: ExplainNode.create(format as never) };
      return db.getExecutor().compileQuery(node, { queryId: 'explain' } as never).sql;
    };
    expect(() => explained('json; drop table x')).toThrow(D10);
    expect(explained('json')).toContain('json');
  });

  it('refuses an operator built by hand that contains the start of a comment', () => {
    const using = (operator: string) =>
      db.selectFrom('items').selectAll().where(() => new ExpressionWrapper(BinaryOperationNode.create(ValueNode.createImmediate(1), OperatorNode.create(operator as never), ValueNode.createImmediate(1))) as never);
    for (const operator of ['--', '= 1 --', '/*', '= /* x */']) expect(() => using(operator).compile()).toThrow(D10);
    expect(() => select(() => new ExpressionWrapper(UnaryOperationNode.create(OperatorNode.create('not --' as never), ValueNode.createImmediate(1)))).compile()).toThrow(D10);
    expect(using('=').compile().sql).toContain('1 = 1');
    for (const operator of [undefined, 1, {}, new String('=')]) expect(() => using(operator as never).compile()).toThrow(/^\[marmeon:D10\] This query has an operator that is no string/);
  });

  it('refuses a JSON operator built by hand other than -> and ->>, which is written against what follows it', () => {
    const chain = (operator: string, value: OperationNode) =>
      db.selectFrom('items').selectAll().where(() => new ExpressionWrapper(JSONReferenceNode.create(ReferenceNode.create(ColumnNode.create('x')), JSONOperatorChainNode.cloneWithValue(JSONOperatorChainNode.create(OperatorNode.create(operator as never)), value as never))) as never);
    expect(() => chain('/', SelectAllNode.create()).compile()).toThrow(D10);
    expect(() => chain('-', ValueNode.createImmediate(-1)).compile()).toThrow(D10);
    const path = JSONReferenceNode.create(ReferenceNode.create(ColumnNode.create('x')), JSONPathNode.create(OperatorNode.create('-' as never)));
    expect(() => db.selectFrom('items').selectAll().where(() => new ExpressionWrapper(path) as never).compile()).toThrow(D10);
    expect(db.selectFrom('items').select((eb) => eb.ref('x', '->>').key('a' as never).as('a')).compile().sql).toContain('->>');
  });
});

// Kysely accepts `#` as an operator (XOR on Postgres) and writes a statement on one line: on MySQL `#` starts a comment to its end.
describe('the operator # on MySQL', () => {
  const mysql = drivers.mysql;
  const forms = {
    'a delete whose other conditions would be a comment': () => mysql.deleteFrom('t').where((eb) => eb(eb('flags', '#', 4), '=', 0)).where('tenant_id', '=', 7),
    'an update that sets a column with it': () => mysql.updateTable('t').set((eb) => ({ flags: eb('flags', '#', 1) })).where('tenant_id', '=', 7),
    'a where with it': () => mysql.selectFrom('t').selectAll().where('flags', '#' as never, 4).where('tenant_id', '=', 7),
  };

  it.each(Object.entries(forms))('refuses %s with D29', (_, query) => {
    expect(() => query().compile()).toThrow(/^\[marmeon:D29\] MySQL has no # operator/);
  });

  it('is refused on MySQL only, and in a hand-built operator that contains it', () => {
    expect(drivers.pgsql.selectFrom('t').selectAll().where('flags', '#' as never, 4).compile().sql).toContain('"flags" # $1');
    expect(drivers.sqlite.selectFrom('t').selectAll().where('flags', '#' as never, 4).compile().sql).toContain('"flags" # ?');
    const hand = mysql.selectFrom('t').selectAll().where(() => new ExpressionWrapper(BinaryOperationNode.create(ValueNode.createImmediate(1), OperatorNode.create('= 1 #' as never), ValueNode.createImmediate(1))) as never);
    expect(() => hand.compile()).toThrow(D10);
  });
});

describe('the checks of the text Kysely writes as it is', () => {
  it('refuse a value that is no string', () => {
    for (const value of [42, null, undefined, {}]) {
      expect(() => refuseFunctionName(value)).toThrow(D10);
      expect(() => refuseExplainFormat(value)).toThrow(D10);
    }
  });

  it("are in the compiler of every driver's dialect, and in the one the guards read raw text with", () => {
    expect(createSqliteDialect(':memory:').createQueryCompiler()).toBeInstanceOf(RowLockFreeCompiler);
    expect(createPostgresDialect({ url: 'postgres://app@localhost/app' }).createQueryCompiler()).toBeInstanceOf(MarmeonPostgresCompiler);
    expect(createMysqlDialect({ url: 'mysql://app@localhost/app' }).createQueryCompiler()).toBeInstanceOf(MarmeonMysqlCompiler);
    for (const driver of ['sqlite', 'pgsql', 'mysql'] as const) {
      expect(() => rawText(RawNode.createWithChild(FunctionNode.create('lower) --', [])), driver)).toThrow(D10);
    }
  });
});

// The MySQL case runs in `pnpm test:mysql`, which sets MARMEON_TEST_MYSQL_URL.
describe.each(driversWithMysql)('the text Kysely writes as it is, on a %s connection', (driver) => {
  let connections: Connections;
  let close: () => Promise<void>;
  const sent: string[] = [];

  beforeAll(async () => {
    ({ connections, close } = await freshConnections(driver));
    connections.onQuery((query) => sent.push(query.sql));
  });
  afterAll(() => close());

  it('returns every column after a negated negative value', async () => {
    const row = await connections.get().selectNoFrom((eb) => [eb.neg(eb.lit(-1)).as('n'), eb.lit(2).as('m')]).executeTakeFirstOrThrow();
    expect({ n: Number(row.n), m: Number(row.m) }).toEqual({ n: 1, m: 2 });
    expect(Object.keys(row)).toEqual(['n', 'm']);
    // An explain without a format is sent as it is.
    expect(await connections.get().selectNoFrom((eb) => eb.lit(1).as('x')).explain()).not.toHaveLength(0);
  });

  const paths: Record<string, () => Kysely<any>> = {
    "the app's connection (where the secret guard refuses a function name first)": () => connections.get(),
    'the infrastructure connection': () => connections.infrastructure(),
    'a connection without plugins': () => connections.get().withoutPlugins(),
  };

  it.each(Object.entries(paths))('refuses a function name or an explain format that is no identifier on %s, and sends nothing', async (_, db) => {
    sent.length = 0;
    await expect(db().selectNoFrom((eb: any) => eb.fn('lower) || (select 1', [eb.val('A')]).as('x')).execute()).rejects.toThrow(D10);
    await expect(db().selectNoFrom((eb: any) => eb.fn.agg('count(*) --', [eb.lit(1)]).as('x')).execute()).rejects.toThrow(D10);
    await expect(db().selectNoFrom((eb: any) => eb.lit(1).as('x')).explain('json; drop table x' as never)).rejects.toThrow(D10);
    expect(sent).toEqual([]);
  });

  it.runIf(driver === 'mysql')('runs no statement with the operator # on MySQL, so no row is deleted or changed', async () => {
    const db = connections.infrastructure();
    await sql`create table xor_rows (flags int not null, tenant_id int not null)`.execute(db);
    await sql`insert into xor_rows values (4, 7), (5, 8)`.execute(db);
    for (const via of [() => connections.infrastructure(), () => connections.get().withoutPlugins()] as (() => Kysely<any>)[]) {
      sent.length = 0;
      // Literals, so no placeholder count stops the statement: MySQL would read `delete from xor_rows where flags` and delete both rows.
      await expect(via().deleteFrom('xor_rows').where((eb: any) => eb(eb('flags', '#', eb.lit(4)), '=', eb.lit(0))).where((eb: any) => eb('tenant_id', '=', eb.lit(7))).execute()).rejects.toThrow(/\[marmeon:D29\]/);
      await expect(via().updateTable('xor_rows').set((eb: any) => ({ flags: eb('flags', '#', eb.lit(1)) })).where((eb: any) => eb('tenant_id', '=', eb.lit(7))).execute()).rejects.toThrow(/\[marmeon:D29\]/);
      expect(sent).toEqual([]);
    }
    const { rows } = await sql<{ flags: number; tenant_id: number }>`select flags, tenant_id from xor_rows order by tenant_id`.execute(db);
    expect(rows).toEqual([{ flags: 4, tenant_id: 7 }, { flags: 5, tenant_id: 8 }]);
  });
});
