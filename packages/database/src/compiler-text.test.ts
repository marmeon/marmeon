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
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { drivers, freshConnections } from './__fixtures__/databases.ts';
import { LineCommentTracker, refuseExplainFormat, refuseFunctionName } from './compiler-text.ts';
import type { Connections } from './connections.ts';
import { rawText } from './migrator-connection.ts';
import { createMysqlDialect } from './mysql.ts';
import { mysqlCode } from './schema/mysql-words.ts';
import { MarmeonMysqlCompiler } from './mysql-compiler.ts';
import { createPostgresDialect, MarmeonPostgresCompiler } from './postgres.ts';
import { createSqliteDialect, RowLockFreeCompiler } from './sqlite.ts';

// Kysely writes a function's name, an explain format and a minus before its operand into the statement as they are. Marmeon's three
// compilers check that text where it is written, for every connection.

interface Tables {
  items: { x: number };
  t: { flags: number; tenant_id: number };
}

const offline = (
  adapter: () => DialectAdapter,
  introspector: (db: Kysely<any>) => any,
  compiler: () => QueryCompiler,
): Kysely<Tables> =>
  new Kysely<Tables>({
    dialect: {
      createAdapter: adapter,
      createDriver: () => new DummyDriver(),
      createIntrospector: introspector,
      createQueryCompiler: compiler,
    },
  });

const compilers = {
  sqlite: offline(
    () => new SqliteAdapter(),
    (db) => new SqliteIntrospector(db),
    () => new RowLockFreeCompiler(),
  ),
  pgsql: offline(
    () => new PostgresAdapter(),
    (db) => new PostgresIntrospector(db),
    () => new MarmeonPostgresCompiler(),
  ),
  mysql: offline(
    () => new MysqlAdapter(),
    (db) => new MysqlIntrospector(db),
    () => new MarmeonMysqlCompiler(),
  ),
};

const D10 = /^\[marmeon:D10\] /;

describe.each(Object.entries(compilers))('the text Kysely writes as it is, on %s', (_, db) => {
  const select = (column: (eb: any) => any) => db.selectFrom('items').select((eb) => column(eb).as('n'));

  it('writes a minus before an operand that starts with a minus with a space, never as the start of a comment', () => {
    for (const column of [
      (eb: any) => eb.neg(eb.neg(eb.ref('x'))),
      (eb: any) => eb.neg(eb.lit(-1)),
      (eb: any) => eb.neg(eb(eb.neg(eb.ref('x')), '+', 1)),
    ]) {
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
    expect(
      select(
        () => new ExpressionWrapper(UnaryOperationNode.create(OperatorNode.create('-'), ValueNode.createImmediate(-5n))),
      ).compile().sql,
    ).toMatch(/select - -5 as/);
    expect(select((eb) => eb.neg(sql`${eb.lit(-1)}`)).compile().sql).toMatch(/select - -1 as/);
    expect(select((eb) => eb.neg(eb.lit(-1).as('a') as never)).compile().sql).toMatch(/select - -1 as/);
    expect(select((eb) => eb.neg(eb.refTuple('x', 'x') as never)).compile().sql).toMatch(/select - \(/);
    // Raw text that compiles to nothing hides what follows it: such a node gets the space too.
    for (const column of [
      (eb: any) => eb.neg(sql`${sql.join([])}${eb.lit(-1)}`),
      (eb: any) => eb.neg(sql`${sql.join([])}${eb.neg(eb.ref('x'))}`),
      (eb: any) => eb.neg(sql`${sql``}-1`),
    ]) {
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
      db
        .selectFrom('items')
        .selectAll()
        .where(
          () =>
            new ExpressionWrapper(
              BinaryOperationNode.create(
                ValueNode.createImmediate(1),
                OperatorNode.create(operator as never),
                ValueNode.createImmediate(1),
              ),
            ) as never,
        );

    for (const operator of ['--', '= 1 --', '/*', '= /* x */']) expect(() => using(operator).compile()).toThrow(D10);
    expect(() =>
      select(
        () =>
          new ExpressionWrapper(UnaryOperationNode.create(OperatorNode.create('not --' as never), ValueNode.createImmediate(1))),
      ).compile(),
    ).toThrow(D10);
    expect(using('=').compile().sql).toContain('1 = 1');
    for (const operator of [undefined, 1, {}, new String('=')])
      expect(() => using(operator as never).compile()).toThrow(/^\[marmeon:D10\] This query has an operator that is no string/);
  });

  it('refuses a JSON operator built by hand other than -> and ->>, which is written against what follows it', () => {
    const chain = (operator: string, value: OperationNode) =>
      db
        .selectFrom('items')
        .selectAll()
        .where(
          () =>
            new ExpressionWrapper(
              JSONReferenceNode.create(
                ReferenceNode.create(ColumnNode.create('x')),
                JSONOperatorChainNode.cloneWithValue(
                  JSONOperatorChainNode.create(OperatorNode.create(operator as never)),
                  value as never,
                ),
              ),
            ) as never,
        );

    expect(() => chain('/', SelectAllNode.create()).compile()).toThrow(D10);
    expect(() => chain('-', ValueNode.createImmediate(-1)).compile()).toThrow(D10);
    const path = JSONReferenceNode.create(
      ReferenceNode.create(ColumnNode.create('x')),
      JSONPathNode.create(OperatorNode.create('-' as never)),
    );

    expect(() =>
      db
        .selectFrom('items')
        .selectAll()
        .where(() => new ExpressionWrapper(path) as never)
        .compile(),
    ).toThrow(D10);
    expect(
      db
        .selectFrom('items')
        .select((eb) =>
          eb
            .ref('x', '->>')
            .key('a' as never)
            .as('a'),
        )
        .compile().sql,
    ).toContain('->>');
  });
});

// Kysely accepts `#` as an operator (XOR on Postgres) and writes a statement on one line: on MySQL `#` starts a comment to its end.
describe('the operator # on MySQL', () => {
  const mysql = compilers.mysql;
  const forms = {
    'a delete whose other conditions would be a comment': () =>
      mysql
        .deleteFrom('t')
        .where((eb) => eb(eb('flags', '#', 4), '=', 0))
        .where('tenant_id', '=', 7),
    'an update that sets a column with it': () =>
      mysql
        .updateTable('t')
        .set((eb) => ({ flags: eb('flags', '#', 1) }))
        .where('tenant_id', '=', 7),
    'a where with it': () =>
      mysql
        .selectFrom('t')
        .selectAll()
        .where('flags', '#' as never, 4)
        .where('tenant_id', '=', 7),
  };

  it.each(Object.entries(forms))('refuses %s with D29', (_, query) => {
    expect(() => query().compile()).toThrow(/^\[marmeon:D29\] MySQL has no # operator/);
  });

  it('is refused on MySQL only, and in a hand-built operator that contains it', () => {
    expect(
      compilers.pgsql
        .selectFrom('t')
        .selectAll()
        .where('flags', '#' as never, 4)
        .compile().sql,
    ).toContain('"flags" # $1');
    expect(
      compilers.sqlite
        .selectFrom('t')
        .selectAll()
        .where('flags', '#' as never, 4)
        .compile().sql,
    ).toContain('"flags" # ?');
    const hand = mysql
      .selectFrom('t')
      .selectAll()
      .where(
        () =>
          new ExpressionWrapper(
            BinaryOperationNode.create(
              ValueNode.createImmediate(1),
              OperatorNode.create('= 1 #' as never),
              ValueNode.createImmediate(1),
            ),
          ) as never,
      );

    expect(() => hand.compile()).toThrow(D10);
  });
});

describe.each(Object.entries(compilers))('a raw fragment that ends in a line comment, on %s', (name, db) => {
  const q = name === 'mysql' ? '`' : '"';
  const p = name === 'pgsql' ? '$1' : '?';
  const items = () => db.selectFrom('items').select('x');
  const from = `select ${q}x${q} from ${q}items${q}`;

  it('compiles a fragment without a comment marker as it was', () => {
    expect(
      items()
        .where(sql<boolean>`x > 1`)
        .limit(5)
        .compile().sql,
    ).toBe(`${from} where x > 1 limit ${p}`);
  });

  it('is followed by a line break, so the comment ends there', () => {
    expect(
      items()
        .where(sql<boolean>`x > 1 -- c`)
        .limit(5)
        .compile().sql,
    ).toBe(`${from} where x > 1 -- c\n limit ${p}`);
  });

  it('ends the comment of a fragment that sits in another one, or is an item of sql.join()', () => {
    expect(
      items()
        .where(sql<boolean>`${sql<boolean>`x -- c`}`)
        .limit(5)
        .compile().sql,
    ).toBe(`${from} where x -- c\n limit ${p}`);
    expect(
      items()
        .where(sql<boolean>`${sql<boolean>`x > 1 -- c`} and x < 9`)
        .compile().sql,
    ).toBe(`${from} where x > 1 -- c\n and x < 9`);
    expect(
      items()
        .where(sql<boolean>`${sql<boolean>`x > 1 -- c\n`} and x < 9`)
        .compile().sql,
    ).toBe(`${from} where x > 1 -- c\n and x < 9`);
    expect(
      items()
        .where(sql.join([sql<boolean>`x is not null -- soft delete`, sql<boolean>`x < 9`], sql` and `) as never)
        .compile().sql,
    ).toBe(`${from} where x is not null -- soft delete\n and x < 9`);
  });

  it('writes a break inside a string literal that is split across fragments, after the part that holds the marker', () => {
    const dashes = name === 'mysql' ? 'a-- b' : 'a--b';

    expect(sql`select '${sql.raw(dashes)}' as v`.compile(db).sql).toBe(`select '${dashes}\n' as v`);
    expect(db.selectNoFrom(sql<string>`'${sql.raw(dashes)}'`.as('v')).compile().sql).toBe(`select '${dashes}\n' as ${q}v${q}`);
  });

  it('writes a marker inside a string literal of one fragment as it was, with the break after the fragment', () => {
    // MySQL reads `--b` as no comment, so it writes no break there.
    expect(sql`select 'a--b' as v`.compile(db).sql).toBe(name === 'mysql' ? "select 'a--b' as v" : "select 'a--b' as v\n");
    expect(sql`select 'a-- b' as v`.compile(db).sql).toBe("select 'a-- b' as v\n");
  });

  it('reads `--` at the end of a fragment as a comment, except on MySQL where the next text decides', () => {
    const joined = sql`select ${sql.raw('2--')}1 as v`.compile(db).sql;

    expect(joined).toBe(name === 'mysql' ? 'select 2--1 as v' : 'select 2--\n1 as v');
    expect(sql`select ${sql.raw('2--')} 1 as v`.compile(db).sql).toBe('select 2--\n 1 as v');
    expect(sql`select ${sql.raw('2--')}\t1 as v`.compile(db).sql).toBe('select 2--\n\t1 as v');
    expect(sql`select 2${sql.raw('--')}`.compile(db).sql).toBe(name === 'mysql' ? 'select 2--' : 'select 2--\n');
  });

  it('forgets a `--` at the end of the last statement, so the next one starts clean', () => {
    const Compiler = { sqlite: RowLockFreeCompiler, pgsql: MarmeonPostgresCompiler, mysql: MarmeonMysqlCompiler }[
      name as 'sqlite'
    ];
    const compiler = new Compiler();
    const first = sql`select 2${sql.raw('--')}`.toOperationNode() as RawNode;
    const second = sql.raw(' 1').toOperationNode() as RawNode;

    compiler.compileQuery(first, { queryId: 'one' } as never);
    expect(compiler.compileQuery(second, { queryId: 'two' } as never).sql).toBe(' 1');
  });

  it.runIf(name === 'mysql')('writes exactly one line break when the text after `--` starts with one', () => {
    expect(sql`select ${sql.raw('2--')}\n1`.compile(db).sql).toBe('select 2--\n1');
  });

  it.runIf(name === 'mysql')('writes the break exactly where MySQL reads a comment, for the character after `--`', () => {
    // Whether MySQL reads the `--` as a comment that swallows what follows on its line (measured on the server), as literals.
    const cases: [string, string, boolean][] = [
      ['space', ' ', true],
      ['tab', '\t', true],
      ['newline', '\n', false],
      ['control', '\x01', true],
      ['delete', '\x7f', true],
      ['letter', 'x', false],
      ['digit', '1', false],
      ['no-break space', '\u00a0', false],
      ['minus', '-', false],
    ];

    for (const [label, next, swallows] of cases) {
      const unbroken = `select 1 --${next}+ 2`;
      const compiled = sql`select 1 ${sql.raw('--')}${sql.raw(`${next}+ 2`)}`.compile(db).sql;

      // A break is written exactly where the comment would swallow the rest; the newline case holds one already.
      expect({ label, broken: compiled.split('\n').length > unbroken.split('\n').length }).toEqual({ label, broken: swallows });
      expect({ label, swallows: !mysqlCode(unbroken).includes('2') }).toEqual({ label, swallows });
    }

    expect(sql`select 1 ${sql.raw('--')}`.compile(db).sql).toBe('select 1 --');
  });

  it.runIf(name === 'mysql')(
    'decides on a `--` that ends a fragment by the next text written, also after a nested fragment',
    () => {
      expect(sql`select ${sql`${sql.raw('a--')}`}b from t`.compile(db).sql).toBe('select a--b from t');
      expect(sql`select ${sql`${sql.raw('a--')}`} b from t`.compile(db).sql).toBe('select a--\n b from t');
      expect(sql`select 1${sql.raw('-')}${sql.raw('-')}${sql.raw('')}${sql.raw('\n')}`.compile(db).sql).toBe('select 1--\n');
      expect(sql`select a--${sql.raw('-')}b`.compile(db).sql).toBe('select a---b');
    },
  );

  it('writes no break after a fragment without a marker, whatever stands before it', () => {
    expect(
      (db as Kysely<any>)
        .selectFrom('it--ems')
        .select('x')
        .where(sql<boolean>`x > 1`)
        .compile().sql,
    ).toBe(`select ${q}x${q} from ${q}it--ems${q} where x > 1`);
    expect(sql`a-${sql.raw('b')}`.compile(db).sql).toBe('a-b');
  });

  it('breaks after a fragment under a builder node, in a subquery inside another fragment', () => {
    const inner = db
      .selectFrom('items')
      .select('x')
      .where(sql<boolean>`x > 1 -- c`)
      .limit(1);

    expect(sql`select 1 where exists ${inner}`.compile(db).sql).toBe(
      `select 1 where exists (${from} where x > 1 -- c\n limit ${p})`,
    );
  });

  it('breaks after a marker that a second write completes', () => {
    expect(
      items()
        .where(sql<boolean>`x > 1 -${sql.raw('-')} c`)
        .limit(5)
        .compile().sql,
    ).toBe(`${from} where x > 1 -- c\n limit ${p}`);
  });

  // Counts what is written and how often the compiler reads its text back, not time.
  it('reads each character it writes about once, and never the statement back from a fragment', () => {
    const Compiler = { sqlite: RowLockFreeCompiler, pgsql: MarmeonPostgresCompiler, mysql: MarmeonMysqlCompiler }[
      name as 'sqlite'
    ];
    const reads = vi.spyOn(Compiler.prototype as unknown as { getSql(): string }, 'getSql');
    const written = vi.spyOn(LineCommentTracker.prototype, 'write');
    // Reads of the compiler that compiles the statement, not of the scratch compilers the MySQL one compiles raw parts with.
    const compile = (count: number) => {
      const compiler = new Compiler();

      reads.mockClear();
      written.mockClear();
      const node = items()
        .where(
          sql.join(
            Array.from({ length: count }, (_, at) => sql<boolean>`x > ${at} -- c`),
            sql` and `,
          ) as never,
        )
        .toOperationNode();
      const { sql: text } = compiler.compileQuery(node, { queryId: 'count' } as never);
      const total = written.mock.calls.reduce((sum, [part]) => sum + part.length, 0);

      return { text, total, own: reads.mock.contexts.filter((context) => context === compiler).length };
    };
    const small = compile(50);
    const large = compile(500);

    expect(large.text.endsWith('-- c\n')).toBe(true);
    // The MySQL compiler also compiles the raw parts after `from` apart, to look for a lock: a few times the text, never once per fragment.
    if (name === 'mysql') expect(large.total).toBeLessThanOrEqual(3 * large.text.length);
    else expect(large.total).toBe(large.text.length);
    // Kysely's `compileQuery` asks once, for the result, however many fragments there are.
    expect(small.own).toBe(1);
    expect(large.own).toBe(1);
    reads.mockRestore();
    written.mockRestore();
  });

  it.runIf(name === 'mysql')('breaks after # on MySQL only', () => {
    expect(
      items()
        .where(sql<boolean>`x > 1 # c`)
        .limit(5)
        .compile().sql,
    ).toBe(`${from} where x > 1 # c\n limit ?`);
    expect(
      compilers.sqlite
        .selectFrom('items')
        .select('x')
        .where(sql<boolean>`x > 1 # c`)
        .limit(5)
        .compile().sql,
    ).toBe('select "x" from "items" where x > 1 # c limit ?');
    expect(
      compilers.pgsql
        .selectFrom('items')
        .select('x')
        .where(sql<boolean>`x > 1 # c`)
        .limit(5)
        .compile().sql,
    ).toBe('select "x" from "items" where x > 1 # c limit $1');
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
    expect(createPostgresDialect({ url: 'postgres://app@localhost/app' }).createQueryCompiler()).toBeInstanceOf(
      MarmeonPostgresCompiler,
    );
    expect(createMysqlDialect({ url: 'mysql://app@localhost/app' }).createQueryCompiler()).toBeInstanceOf(MarmeonMysqlCompiler);
    for (const driver of ['sqlite', 'pgsql', 'mysql'] as const) {
      expect(() => rawText(RawNode.createWithChild(FunctionNode.create('lower) --', [])), driver)).toThrow(D10);
    }
  });
});

// The MySQL case runs in `pnpm test:mysql`, which sets MARMEON_TEST_MYSQL_URL.
describe.each(drivers)('the text Kysely writes as it is, on a %s connection', (driver) => {
  let connections: Connections;
  let close: () => Promise<void>;
  const sent: string[] = [];

  beforeAll(async () => {
    ({ connections, close } = await freshConnections(driver));
    connections.onQuery((query) => sent.push(query.sql));
  });
  afterAll(() => close());

  it('returns every column after a negated negative value', async () => {
    const row = await connections
      .get()
      .selectNoFrom((eb) => [eb.neg(eb.lit(-1)).as('n'), eb.lit(2).as('m')])
      .executeTakeFirstOrThrow();

    expect({ n: Number(row.n), m: Number(row.m) }).toEqual({ n: 1, m: 2 });
    expect(Object.keys(row)).toEqual(['n', 'm']);
    // An explain without a format is sent as it is.
    expect(
      await connections
        .get()
        .selectNoFrom((eb) => eb.lit(1).as('x'))
        .explain(),
    ).not.toHaveLength(0);
  });

  const paths: Record<string, () => Kysely<any>> = {
    "the app's connection (where the secret guard refuses a function name first)": () => connections.get(),
    'the infrastructure connection': () => connections.infrastructure(),
    'a connection without plugins': () => connections.get().withoutPlugins(),
  };

  it.each(Object.entries(paths))(
    'refuses a function name or an explain format that is no identifier on %s, and sends nothing',
    async (_, db) => {
      sent.length = 0;
      await expect(
        db()
          .selectNoFrom((eb: any) => eb.fn('lower) || (select 1', [eb.val('A')]).as('x'))
          .execute(),
      ).rejects.toThrow(D10);
      await expect(
        db()
          .selectNoFrom((eb: any) => eb.fn.agg('count(*) --', [eb.lit(1)]).as('x'))
          .execute(),
      ).rejects.toThrow(D10);
      // The builder of explain() refuses the format by itself; a node built by hand reaches the compiler.
      await expect(
        db()
          .selectNoFrom((eb: any) => eb.lit(1).as('x'))
          .explain('json; drop table x' as never),
      ).rejects.toThrow(/invalid ExplainFormat/);
      const node = {
        ...db()
          .selectNoFrom((eb: any) => eb.lit(1).as('x'))
          .toOperationNode(),
        explain: ExplainNode.create('json; drop table x' as never),
      };

      expect(() =>
        db()
          .getExecutor()
          .compileQuery(node, { queryId: 'explain' } as never),
      ).toThrow(D10);
      expect(sent).toEqual([]);
    },
  );

  describe('a raw fragment that ends in a line comment', () => {
    const table = `comment_rows_${driver}`;

    beforeAll(async () => {
      const db = connections.infrastructure();

      await sql`create table ${sql.table(table)} (x int not null)`.execute(db);
      await sql`insert into ${sql.table(table)} values (1), (2), (3), (4)`.execute(db);
    });
    const rowsOf = (db: Kysely<any>) => db.selectFrom(table).select('x').orderBy('x');
    const xs = async (query: { execute(): Promise<unknown[]> }) =>
      ((await query.execute()) as { x: number }[]).map((row) => Number(row.x));
    const through: Record<string, () => Kysely<any>> = {
      "the app's connection": () => connections.get(),
      'the infrastructure connection': () => connections.infrastructure(),
      'a connection without plugins': () => connections.get().withoutPlugins(),
    };

    it.each(Object.entries(through))('keeps the condition and the limit that follow it on %s', async (_, db) => {
      expect(
        await xs(
          rowsOf(db())
            .where(sql<boolean>`x > 1 -- only the large ones`)
            .where('x', '<', 4),
        ),
      ).toEqual([2, 3]);
      expect(
        await xs(
          rowsOf(db())
            .where(sql<boolean>`x > 1 -- c`)
            .limit(2),
        ),
      ).toEqual([2, 3]);
    });

    it('keeps the limit of a subquery inside another fragment', async () => {
      const db = connections.infrastructure() as Kysely<any>;
      const inner = db
        .selectFrom(table)
        .select('x')
        .where(sql<boolean>`x > 1 -- c`)
        .orderBy('x')
        .limit(1);
      const { rows } = await sql<{ x: number }>`select * from (${inner}) as t`.execute(db);

      expect(rows.map((row) => Number(row.x))).toEqual([2]);
    });

    it.each(Object.entries(through))(
      'keeps the condition after a fragment inside another one, or an item of sql.join(), on %s',
      async (_, db) => {
        const soft = sql<boolean>`x > 1 -- soft delete`;
        const tenant = sql<boolean>`x < 4`;

        expect(await xs(rowsOf(db()).where(sql.join([soft, tenant], sql` and `) as never))).toEqual([2, 3]);
        expect(await xs(rowsOf(db()).where(sql<boolean>`${soft} and ${tenant}`))).toEqual([2, 3]);
      },
    );

    it('returns a marker inside a string literal of one fragment as it is', async () => {
      const db = connections.infrastructure();

      expect((await sql<{ v: string }>`select 'a--b' as v`.execute(db)).rows).toEqual([{ v: 'a--b' }]);
      expect(
        await xs(
          rowsOf(db as Kysely<any>)
            .where(sql<boolean>`'a--b' = 'a--b'`)
            .limit(1),
        ),
      ).toEqual([1]);
    });

    it.runIf(driver === 'mysql')(
      'reads `--` as MySQL does: arithmetic without a space after it, a comment with a space or a control character',
      async () => {
        const db = connections.infrastructure();
        const value = async (query: { execute(db: Kysely<any>): Promise<{ rows: { v: unknown }[] }> }) =>
          Number((await query.execute(db)).rows[0]!.v);

        expect(await value(sql`select ${sql.raw('2--')}1 as v`)).toBe(3);
        expect(await value(sql`select ${sql.raw('2-- ')}${sql.raw('+ 1')} as v`)).toBe(3);
        expect(await value(sql`select ${sql.raw('2--\t')}${sql.raw('+ 1')} as v`)).toBe(3);
      },
    );

    it.runIf(driver !== 'mysql')('reads `--` as a comment wherever it stands, as the server does', async () => {
      const db = connections.infrastructure();

      expect((await sql<{ v: number }>`select 7 as v ${sql.raw('--')}`.execute(db)).rows).toEqual([{ v: 7 }]);
      expect((await sql<{ v: number }>`select 2 ${sql.raw('--')}${sql.raw('+ 1')} as v`.execute(db)).rows).toEqual([{ v: 3 }]);
    });

    it.runIf(driver === 'mysql')(
      'keeps the condition after `--` and a delete character, which MySQL reads as a comment',
      async () => {
        const db = connections.infrastructure() as Kysely<any>;

        expect(
          await xs(
            rowsOf(db)
              .where(sql<boolean>`${sql.raw('x > 0 --\x7f')}`)
              .where('x', '<', 3),
          ),
        ).toEqual([1, 2]);
      },
    );

    it.runIf(driver === 'mysql')('keeps what follows a # comment', async () => {
      expect(
        await xs(
          rowsOf(connections.infrastructure() as Kysely<any>)
            .where(sql<boolean>`x > 1 # c`)
            .limit(2),
        ),
      ).toEqual([2, 3]);
    });

    it.runIf(driver !== 'mysql')('keeps the returning that follows it', async () => {
      const done = await (connections.infrastructure() as Kysely<any>)
        .updateTable(table)
        .set({ x: sql`x + 10 -- c` })
        .where('x', '=', 4)
        .returning('x')
        .execute();

      expect(done).toEqual([{ x: 14 }]);
    });
  });

  it.runIf(driver === 'mysql')('runs no statement with the operator # on MySQL, so no row is deleted or changed', async () => {
    const db = connections.infrastructure();

    await sql`create table xor_rows (flags int not null, tenant_id int not null)`.execute(db);
    await sql`insert into xor_rows values (4, 7), (5, 8)`.execute(db);
    for (const via of [() => connections.infrastructure(), () => connections.get().withoutPlugins()] as (() => Kysely<any>)[]) {
      sent.length = 0;
      // Literals, so no placeholder count stops the statement: MySQL would read `delete from xor_rows where flags` and delete both rows.
      await expect(
        via()
          .deleteFrom('xor_rows')
          .where((eb: any) => eb(eb('flags', '#', eb.lit(4)), '=', eb.lit(0)))
          .where((eb: any) => eb('tenant_id', '=', eb.lit(7)))
          .execute(),
      ).rejects.toThrow(/\[marmeon:D29\]/);
      await expect(
        via()
          .updateTable('xor_rows')
          .set((eb: any) => ({ flags: eb('flags', '#', eb.lit(1)) }))
          .where((eb: any) => eb('tenant_id', '=', eb.lit(7)))
          .execute(),
      ).rejects.toThrow(/\[marmeon:D29\]/);
      expect(sent).toEqual([]);
    }

    const { rows } = await sql<{
      flags: number;
      tenant_id: number;
    }>`select flags, tenant_id from xor_rows order by tenant_id`.execute(db);

    expect(rows).toEqual([
      { flags: 4, tenant_id: 7 },
      { flags: 5, tenant_id: 8 },
    ]);
  });
});
