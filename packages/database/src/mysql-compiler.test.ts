import { DummyDriver, FunctionNode, Kysely, MysqlAdapter, MysqlIntrospector, RawNode, sql, ValuesNode } from 'kysely';
import { describe, expect, it } from 'vitest';
import { MarmeonMysqlCompiler } from './mysql-compiler.ts';
import { UnsupportedDriverError } from './supported-driver.ts';

// The cases on a server are in pagination.test.ts and row-locks.test.ts, which run in `pnpm test:mysql` (MARMEON_TEST_MYSQL_URL).

interface Tables {
  items: { id: number; flag: boolean | null; a: number | null; label: string | null };
}

const db = new Kysely<Tables>({
  dialect: {
    createAdapter: () => new MysqlAdapter(),
    createDriver: () => new DummyDriver(),
    createIntrospector: (kysely: Kysely<any>) => new MysqlIntrospector(kysely),
    createQueryCompiler: () => new MarmeonMysqlCompiler(),
  },
});
const compiled = (query: { compile(): { sql: string } }) => query.compile().sql;
const compileNode = (node: unknown) => db.getExecutor().compileQuery(node as never, { queryId: 'test' } as never).sql;
const refusal = (run: () => unknown): unknown => {
  try {
    run();
  } catch (error) {
    return error;
  }

  return undefined;
};

describe('the MySQL compiler: the NULL position of an order', () => {
  const base = () => db.selectFrom('items').select('id');

  it('tests a plain column as it is, and the column after it', () => {
    expect(compiled(base().orderBy('label', (o) => o.asc().nullsLast()))).toBe(
      'select `id` from `items` order by (`label` is null) asc, `label` asc',
    );
    expect(compiled(base().orderBy('items.label', (o) => o.desc().nullsFirst()))).toBe(
      'select `id` from `items` order by (`items`.`label` is null) desc, `items`.`label` desc',
    );
  });

  it('puts an expression in parentheses of its own, so that `is null` binds to all of it', () => {
    expect(
      compiled(
        base().orderBy(
          (eb) => eb.not(eb.ref('flag')),
          (o) => o.asc().nullsLast(),
        ),
      ),
    ).toBe('select `id` from `items` order by ((not `flag`) is null) asc, not `flag` asc');
    expect(compiled(base().orderBy(sql`a or b`, (o) => o.asc().nullsLast()))).toBe(
      'select `id` from `items` order by ((a or b) is null) asc, a or b asc',
    );
    expect(
      compiled(
        base().orderBy(
          (eb) => eb.between('a', 1, 2),
          (o) => o.desc().nullsFirst(),
        ),
      ),
    ).toBe('select `id` from `items` order by ((`a` between ? and ?) is null) desc, `a` between ? and ? desc');
  });

  it('keeps a collation with the column', () => {
    expect(compiled(base().orderBy('label', (o) => o.collate('utf8mb4_bin').asc().nullsLast()))).toBe(
      'select `id` from `items` order by (`label` is null) asc, `label` collate `utf8mb4_bin` asc',
    );
  });

  it('refuses a whole number as the sent text of the order, which MySQL reads as a column position', () => {
    const forms: [string, unknown][] = [
      ['raw', sql`2`],
      ['spaced', sql` 2 `],
      ['parenthesized', sql`(2)`],
      ['unary plus', sql`+2`],
      ['nested', sql`((+ 2))`],
      ['literal', sql.lit(2)],
      ['bigint literal', sql.lit(2n)],
      ['literal in raw', sql`${sql.lit(2)}`],
      ['raw in raw', sql`${sql.raw('2')}`],
      ['block comment', sql`2 /*c*/`],
      ['line comment', sql`2 -- c\n`],
      ['hash comment', sql`2 # c\n`],
    ];

    for (const [name, term] of forms) {
      const error = refusal(() =>
        base()
          .orderBy(term as never, (o) => o.asc().nullsLast())
          .compile(),
      );

      expect(error, name).toBeInstanceOf(UnsupportedDriverError);
      expect((error as Error).message, name).toMatch(/^\[marmeon:D29\] .*position of a column/);
    }
  });

  it('does not refuse what is no position: a bound value, a string, an expression, a name, a fraction', () => {
    const allowed: [string, unknown, string][] = [
      ['bound value', (eb: any) => eb.val(2), '((?) is null) asc'],
      ['bound in raw', sql`${2}`, '((?) is null) asc'],
      ['string literal', sql.lit('2'), "(('2') is null) asc"],
      ['expression', sql`2 + 0`, '((2 + 0) is null) asc'],
      ['name', sql`a2`, '((a2) is null) asc'],
      ['fraction', sql`2.5`, '((2.5) is null) asc'],
      ['column named 2', sql.ref('2'), '((`2`) is null) asc'],
      ['string with a number after a comment', sql`'2' /* 2 */`, "(('2' /* 2 */) is null) asc"],
    ];

    for (const [name, term, text] of allowed)
      expect(compiled(base().orderBy(term as never, (o) => o.asc().nullsLast())), name).toContain(text);
    // Without a NULL position the number is the position it was written as.
    expect(compiled(base().orderBy(sql`2`))).toBe('select `id` from `items` order by 2');
  });

  it('refuses text that MySQL may run as code or read as a hint, in a comment or a string, in an order with a NULL position', () => {
    for (const term of [
      sql`a /*!50000 + 1 */`,
      sql`'/*!50000 x'`,
      sql`a /*+ NO_RANGE_OPTIMIZATION(items) */`,
      sql`'x' /*!50000 or 1 */`,
    ]) {
      const error = refusal(() =>
        base()
          .orderBy(term, (o) => o.asc().nullsFirst())
          .compile(),
      );

      expect(error).toBeInstanceOf(UnsupportedDriverError);
      expect((error as Error).message).toMatch(/^\[marmeon:D29\] .*contains the text/);
    }

    expect(compiled(base().orderBy(sql`a /* plain */`, (o) => o.asc().nullsFirst()))).toContain('((a /* plain */) is null) desc');
  });

  it('refuses a bare column that a select alias of the same name stands for another expression of', () => {
    const named = db.selectFrom('items').select(['id', sql<string>`coalesce(label, '')`.as('label')]);
    const error = refusal(() => named.orderBy('label', (o) => o.asc().nullsLast()).compile());

    expect(error).toBeInstanceOf(UnsupportedDriverError);
    expect((error as Error).message).toMatch(/^\[marmeon:D29\] .*names an expression "label"/);
    // A qualified column, a name the select list does not rename, the column itself, and a statement that does not order by NULL position are read as written.
    expect(compiled(named.orderBy('items.label', (o) => o.asc().nullsLast()))).toContain('(`items`.`label` is null) asc');
    expect(compiled(named.orderBy('id', (o) => o.asc().nullsLast()))).toContain('(`id` is null) asc');
    expect(
      compiled(
        db
          .selectFrom('items')
          .select(['id', 'label'])
          .orderBy('label', (o) => o.asc().nullsLast()),
      ),
    ).toContain('(`label` is null) asc');
    expect(
      compiled(
        db
          .selectFrom('items')
          .select(['id', 'items.label as label'])
          .orderBy('label', (o) => o.asc().nullsLast()),
      ),
    ).toContain('(`label` is null) asc');
    expect(compiled(named.orderBy('label'))).toContain('order by `label`');
    // The alias of an inner select does not reach the outer order.
    expect(
      compiled(
        db
          .selectFrom('items')
          .select('id')
          .where('id', 'in', db.selectFrom('items').select(sql<number>`1`.as('label')))
          .orderBy('label', (o) => o.asc().nullsLast()),
      ),
    ).toContain('(`label` is null) asc');
  });

  it('folds case and accents when it compares an alias with the order, and leaves a window order alone', () => {
    const renamed = (alias: string) => db.selectFrom('items').select(['id', sql<string>`coalesce(label, '')`.as(alias)]);

    for (const [alias, order] of [
      ['Label', 'label'],
      ['label', 'LABEL'],
      ['lábel', 'label'],
      ['label', 'lábel'],
      ['LÁBEL', 'label'],
    ] as const) {
      const error = refusal(() => (renamed(alias) as any).orderBy(order, (o: any) => o.asc().nullsLast()).compile());

      expect(error, `${alias} / ${order}`).toBeInstanceOf(UnsupportedDriverError);
      expect((error as Error).message).toMatch(/names an expression/);
    }

    // The names of the select list are not visible inside a window or an aggregate, on either driver.
    const windowed = db.selectFrom('items').select((eb) => [
      eb.fn
        .agg<number>('row_number')
        .over((over) => over.orderBy('label', (o) => o.asc().nullsLast()))
        .as('label'),
    ]);

    expect(compiled(windowed)).toContain('over(order by (`label` is null) asc, `label` asc)');
    const aggregated = db
      .selectFrom('items')
      .select((eb) => [
        (eb.fn.agg<string>('group_concat', ['id']) as any).orderBy('label', (o: any) => o.asc().nullsLast()).as('label'),
      ]);

    expect(compiled(aggregated)).toContain('(`label` is null) asc, `label` asc');
  });

  it('reads a raw order term as the name it sends, and refuses it like a column when the select list renames it', () => {
    const named = db.selectFrom('items').select(['id', sql<string>`coalesce(label, '')`.as('label')]);

    for (const [name, term] of [
      ['sql.ref', sql.ref('label')],
      ['sql.id', sql.id('label')],
      ['raw name', sql`label`],
      ['raw backticks', sql`\`Label\``],
      ['raw double quotes', sql`"label"`],
      ['raw parenthesized', sql`( label )`],
      ['raw accent', sql`\`LÁBEL\``],
    ] as const) {
      const error = refusal(() => named.orderBy(term as never, (o) => o.asc().nullsLast()).compile());

      expect(error, name).toBeInstanceOf(UnsupportedDriverError);
      expect((error as Error).message, name).toMatch(/names an expression/);
    }

    // A qualified name, an expression, a name the select list does not rename, and a string are no bare name of it.
    for (const term of [sql.ref('items.label'), sql`label + 1`, sql`other`, sql`'label'`, sql.ref('id')]) {
      expect(compiled(named.orderBy(term as never, (o) => o.asc().nullsLast()))).toContain('is null)');
    }
  });

  it("reads an unquoted name by MySQL's rules: a leading digit and characters beyond ASCII belong to it, digits alone are a number", () => {
    for (const [alias, term] of [
      ['1label', sql`1label`],
      ['a€', sql`a€`],
      ['a😀', sql`a😀`],
    ] as const) {
      const renamed = db.selectFrom('items').select(['id', sql<string>`coalesce(label, '')`.as(alias)]);
      const error = refusal(() => renamed.orderBy(term as never, (o) => o.asc().nullsLast()).compile());

      expect(error, alias).toBeInstanceOf(UnsupportedDriverError);
      expect((error as Error).message, alias).toMatch(/names an expression/);
    }

    const numbered = db.selectFrom('items').select(['id', sql<string>`label`.as('2')]);

    expect((refusal(() => numbered.orderBy(sql`2`, (o) => o.asc().nullsLast()).compile()) as Error).message).toMatch(
      /position of a column/,
    );
  });

  it('reads leading white space of an alias and of a raw order term as MySQL does', () => {
    for (const [alias, term] of [
      [' label', sql`label`],
      ['\tlabel', sql.ref('label')],
      ['\u000blabel', sql`label`],
      ['label', sql`label\f`],
      ['label', sql`\u000b(label\u000c)`],
      ['label ', sql`label`],
    ] as const) {
      const named = db.selectFrom('items').select(['id', sql<string>`coalesce(label, '')`.as(alias)]);
      const error = refusal(() => named.orderBy(term as never, (o) => o.asc().nullsLast()).compile());

      expect(error, JSON.stringify([alias, term])).toBeInstanceOf(UnsupportedDriverError);
      expect((error as Error).message).toMatch(/names an expression/);
    }
  });

  it('refuses a NULL position it does not know', () => {
    const node = base()
      .orderBy('label', (o) => o.asc().nullsLast())
      .toOperationNode();
    const item = node.orderBy!.items[0]!;
    const other = { ...node, orderBy: { ...node.orderBy!, items: [{ ...item, nulls: 'middle' }] } };
    const error = refusal(() => compileNode(other));

    expect(error).toBeInstanceOf(UnsupportedDriverError);
    expect((error as Error).message).toMatch(/^\[marmeon:D29\] MySQL has no NULLS MIDDLE/);
  });
});

describe('the MySQL compiler: row locks', () => {
  const locked = () => db.selectFrom('items').select('id').forUpdate();

  it('refuses a modifier that is no known kind, and sends nothing', () => {
    const node = locked().toOperationNode();
    const error = refusal(() => compileNode({ ...node, endModifiers: [{ ...node.endModifiers![0]!, modifier: 'ForTheFun' }] }));

    expect(error).toBeInstanceOf(UnsupportedDriverError);
    expect((error as Error).message).toMatch(/^\[marmeon:D29\] MySQL has no lock modifier "ForTheFun"/);
  });

  describe('a lock and a derived table', () => {
    const inner = (lock?: 'forUpdate' | 'forShare' | 'forNoKeyUpdate' | 'forKeyShare') => (eb: any) => {
      const query = eb.selectFrom('items').select('id').where('a', '>', 1);

      return (lock ? query[lock]() : query).as('held');
    };
    const outer = (lock: 'forUpdate' | 'forShare' | 'forNoKeyUpdate' | 'forKeyShare', source: (eb: any) => any, of?: string) =>
      (db.selectFrom(source as never) as any).select('held.id')[lock](...(of ? [of] : []));
    const refused = (query: { compile(): unknown }) => {
      const error = refusal(() => query.compile());

      expect(error).toBeInstanceOf(UnsupportedDriverError);
      expect((error as Error).message).toMatch(/^\[marmeon:D29\] .*source "held".*on the subquery/);
    };

    it('refuses a derived table that reads a table without a lock of its own at least as strong', () => {
      for (const lock of ['forUpdate', 'forNoKeyUpdate', 'forShare', 'forKeyShare'] as const) refused(outer(lock, inner()));
      refused(outer('forUpdate', inner('forShare')));
      refused(outer('forNoKeyUpdate', inner('forKeyShare')));
      refused(outer('forUpdate', inner(), 'held'));
      // A join, a lateral join, and a derived table inside a derived table.
      refused(
        (db.selectFrom('items') as any)
          .innerJoin(inner(), (join: any) => join.onRef('held.id', '=', 'items.id'))
          .select('items.id')
          .forUpdate(),
      );
      refused(
        (db.selectFrom('items') as any)
          .innerJoinLateral(inner(), (join: any) => join.onTrue())
          .select('items.id')
          .forUpdate(),
      );
      refused(outer('forUpdate', (eb: any) => eb.selectFrom(inner(undefined)(eb)).select('held.id').as('held')));
    });

    it('sends a derived table with a lock of its own at least as strong, and leaves the lock text of both', () => {
      expect(compiled(outer('forUpdate', inner('forUpdate')))).toBe(
        'select `held`.`id` from (select `id` from `items` where `a` > ? for update) as `held` for update',
      );
      expect(compiled(outer('forNoKeyUpdate', inner('forNoKeyUpdate')))).toContain('for update) as `held` for update');
      expect(compiled(outer('forShare', inner('forShare')))).toContain('for share) as `held` for share');
      expect(compiled(outer('forShare', inner('forUpdate')))).toContain('for update) as `held` for share');
      expect(compiled(outer('forKeyShare', inner('forKeyShare')))).toContain('for share) as `held` for share');
    });

    it('does not refuse what Postgres does not lock either', () => {
      // A derived table that reads no table, and a lock limited to a base table.
      expect(compiled(outer('forUpdate', () => db.selectNoFrom(sql`1`.as('id')).as('held')))).toContain('for update');
      expect(
        compiled(
          (db.selectFrom('items') as any)
            .innerJoin(inner(), (join: any) => join.onRef('held.id', '=', 'items.id'))
            .select('items.id')
            .forUpdate('items'),
        ),
      ).toContain('for update of `items`');
      // A subquery in where or in the select list, and a statement without a lock.
      expect(
        compiled(
          db
            .selectFrom('items')
            .select('id')
            .where('id', 'in', (eb) => eb.selectFrom('items').select('id'))
            .forUpdate(),
        ),
      ).toContain('for update');
      expect(compiled((db.selectFrom(inner() as never) as any).select('held.id'))).not.toContain('for update');
      // A common table expression is read by name, as Postgres does.
      expect(
        compiled(
          (db as any)
            .with('held', (eb: any) => eb.selectFrom('items').select('id'))
            .selectFrom('held')
            .select('id')
            .forUpdate(),
        ),
      ).toContain('for update');
    });

    describe('what a subquery must lock', () => {
      const joined = () => (db as any).selectFrom('items').innerJoin('other', 'other.id', 'items.id').select('items.id');
      const over = (sub: any) => (db.selectFrom(sub.as('d') as never) as any).select('d.id');

      it('needs every source of the subquery covered as strongly as the outer lock, by a clause that names it', () => {
        const refusedFor = (query: any, pattern: RegExp) => {
          const error = refusal(() => query.compile());

          expect(error).toBeInstanceOf(UnsupportedDriverError);
          expect((error as Error).message).toMatch(pattern);
        };

        refusedFor(over(joined().forUpdate(['other'])).forUpdate(), /source "d".*"items"/);
        refusedFor(over(joined().forShare().forUpdate(['other'])).forUpdate(), /source "d".*"items"/);
        refusedFor(over(joined().forShare()).forUpdate(), /source "d"/);
        refusedFor(
          over(joined().forUpdate(['items']))
            .forShare()
            .forUpdate(['d']),
          /source "d".*"other"/,
        );
        expect(compiled(over(joined().forUpdate()).forUpdate())).toContain('for update) as `d` for update');
        expect(compiled(over(joined().forUpdate(['items', 'other'])).forUpdate())).toContain(
          'for update of `items`, `other`) as `d` for update',
        );
        expect(compiled(over(joined().forUpdate(['items']).forShare(['other'])).forShare())).toContain('as `d` for share');
        // An alias on the joined table is the name a clause must use.
        expect(compiled(over((db as any).selectFrom('items as i').select('i.id').forUpdate(['i'])).forUpdate())).toContain(
          'for update of `i`) as `d`',
        );
        refusedFor(over((db as any).selectFrom('items as i').select('i.id').forUpdate(['items'])).forUpdate(), /source "d"/);
      });

      it('passes the required strength on to a derived table inside it', () => {
        const deeper = (lock: string | undefined) => {
          const innermost = (db as any).selectFrom('items').select('id');

          return (db as any).selectFrom((lock ? innermost[lock]() : innermost).as('e')).select('e.id');
        };

        expect(compiled(over(deeper('forUpdate')).forUpdate())).toContain('for update) as `e`) as `d` for update');
        expect(refusal(() => over(deeper(undefined)).forUpdate().compile())).toBeInstanceOf(UnsupportedDriverError);
        expect(refusal(() => over(deeper('forShare')).forUpdate().compile())).toBeInstanceOf(UnsupportedDriverError);
      });

      it("does not let a subquery's own clause with an `of` cover a source whose name cannot be read", () => {
        const unreadable = (db as any)
          .selectFrom((eb: any) => eb.table('items').as(sql`x`))
          .innerJoin('y', 'y.id', 'x.id')
          .select('y.id');
        const error = refusal(() =>
          over(unreadable.forUpdate(['y']))
            .forUpdate()
            .compile(),
        );

        expect(error).toBeInstanceOf(UnsupportedDriverError);
        expect((error as Error).message).toMatch(/source "d"/);
        expect(compiled(over(unreadable.forUpdate()).forUpdate())).toContain('as `d` for update');
      });

      it('covers a source whose alias cannot be read as a name by every clause', () => {
        const sub = (lock?: boolean) => (eb: any) => {
          const query = eb.selectFrom('items').select('id');

          return eb.parens(lock ? query.forUpdate() : query).as(sql`d`);
        };
        const error = refusal(() => (db.selectFrom(sub() as never) as any).select('id').forUpdate(['u']).compile());

        expect(error).toBeInstanceOf(UnsupportedDriverError);
        expect((error as Error).message).toMatch(/^\[marmeon:D29\] .*a source/);
        expect(compiled((db.selectFrom(sub(true) as never) as any).select('id').forUpdate(['u']))).toContain(
          'for update) as d for update of `u`',
        );
      });
    });

    describe('a lock and set operations', () => {
      const refusedSet = (query: any) => {
        const error = refusal(() => query.compile());

        expect(error).toBeInstanceOf(UnsupportedDriverError);
        expect((error as Error).message).toMatch(/^\[marmeon:D29\] .*union, intersect or except/);
      };
      const one = () => (db as any).selectFrom('items').select('id');

      it('refuses a lock on a select that has set operations, or on any of their branches, as Postgres does', () => {
        refusedSet(one().forUpdate().union(one()));
        refusedSet(one().union(one().forUpdate()));
        refusedSet(one().union(one()).union(one().forShare()));
        refusedSet(
          one()
            .modifyEnd(sql`for update`)
            .union(one()),
        );
        refusedSet(one().intersect(one().forNoKeyUpdate()));
        refusedSet(one().except(one().forKeyShare()));
        expect(compiled(one().union(one()))).toBe('select `id` from `items` union select `id` from `items`');
        expect(compiled(one().forUpdate())).toContain('for update');
      });

      it('reads a raw lock on a select or a branch the outer way, and a raw branch by its text', () => {
        refusedSet(
          one()
            .modifyEnd(sql`for update of t`)
            .union(one()),
        );
        refusedSet(
          one()
            .modifyEnd(sql`/*!50000 for update */`)
            .union(one()),
        );
        refusedSet(one().union(one().modifyEnd(sql`for update of t2`)));
        refusedSet(one().union(sql`select id from t2 for update` as never));
        refusedSet(one().union(sql`select id from t2 lock in share mode` as never));
        expect(compiled(one().union(sql`select id from t2` as never))).toBe('select `id` from `items` union select id from t2');
      });

      it("counts a select whose raw parts hold a lock, the union's own or a branch's", () => {
        refusedSet(
          one()
            .union(one())
            .limit(sql`1 for update` as never),
        );
        refusedSet(one().union(one().limit(sql`1 for update` as never)));
        refusedSet(
          one()
            .union(one())
            .orderBy(sql`1 for update`),
        );
        refusedSet(
          one()
            .union(one())
            .limit(sql`1 for/**/update` as never),
        );
        expect(
          compiled(
            one()
              .union(one())
              .limit(sql`1` as never),
          ),
        ).toContain('union');
      });

      it('reads a raw branch by the lock phrases, not by a word', () => {
        refusedSet(one().union(sql`select id from t2 for/**/update` as never));
        expect(compiled(one().union(sql`select lock from t2 where note = 'for sale'` as never))).toContain('union select lock');
        expect(compiled(one().union(sql`select substring(a from 1 for 2) from t2` as never))).toContain('union select substring');
      });

      it('refuses a locked statement over a derived table that has set operations', () => {
        refusedSet((db.selectFrom(one().union(one()).as('d') as never) as any).select('d.id').forUpdate());
        expect(compiled((db.selectFrom(one().union(one()).as('d') as never) as any).select('d.id'))).toContain('union');
      });

      it('reads an entry of the set operations that is no set operation as its text, and leaves the shape to the secret guard', () => {
        const withEntry = (query: any, entry: unknown) => ({ ...query.toOperationNode(), setOperations: [entry] });

        expect(compileNode(withEntry(one(), RawNode.createWithSql('union all select 1')))).toContain('union all select 1');
        expect(() => compileNode(withEntry(one().forUpdate(), RawNode.createWithSql('union all select 1')))).toThrow(
          /^\[marmeon:D29\] .*union, intersect or except/,
        );
        expect(() => compileNode(withEntry(one(), RawNode.createWithSql('union all select 1 for update')))).toThrow(
          /^\[marmeon:D29\] .*union, intersect or except/,
        );
      });
    });

    describe('a function source is no proof of a table', () => {
      const viaFunction = (name: string, args: (eb: any) => unknown[]) => (eb: any) => eb.fn(name, args(eb)).as('d');
      const sub = (eb: any) => eb.selectFrom('items').select('id');
      const refusedSource = (query: any) => {
        const error = refusal(() => query.compile());

        expect(error).toBeInstanceOf(UnsupportedDriverError);
        expect((error as Error).message).toMatch(/^\[marmeon:D29\] /);
      };

      it('refuses a function with no name, or a subquery in an argument, however it is wrapped, as the outer source', () => {
        refusedSource((db.selectFrom(viaFunction('', (eb) => [sub(eb)]) as never) as any).select('d.id').forUpdate());
        refusedSource((db.selectFrom(viaFunction('f', (eb) => [sub(eb)]) as never) as any).select('d.id').forUpdate());
        refusedSource((db.selectFrom(viaFunction('f', (eb) => [eb.parens(sub(eb))]) as never) as any).select('d.id').forUpdate());
        refusedSource(
          (db.selectFrom(viaFunction('f', (eb) => [eb.fn('g', [sub(eb).as('x')])]) as never) as any).select('d.id').forUpdate(),
        );
        refusedSource((db.selectFrom(viaFunction('f', () => [sql`(select 1)`]) as never) as any).select('d.id').forUpdate());
        refusedSource((db.selectFrom(viaFunction('f', (eb) => [sub(eb).as('x')]) as never) as any).select('d.id').forShare());
      });

      it('refuses a function name that is no plain name, with plain arguments', () => {
        refusedSource(
          (db.selectFrom(viaFunction('(select id from items) || f', (eb) => [eb.val(1)]) as never) as any)
            .select('d.id')
            .forUpdate(),
        );
        refusedSource((db.selectFrom(viaFunction('', (eb) => [eb.val(1)]) as never) as any).select('d.id').forUpdate());
        refusedSource((db.selectFrom(viaFunction('a b', (eb) => [eb.val(1)]) as never) as any).select('d.id').forShare());
      });

      it('refuses the same inside a subquery that is read under the lock', () => {
        const wrapped = (make: (eb: any) => unknown) =>
          (
            db.selectFrom(((eb: any) =>
              (db as any)
                .selectFrom(make(eb) as never)
                .select('d.id')
                .forUpdate()
                .as('w')) as never) as any
          )
            .select('w.id')
            .forUpdate();

        refusedSource(wrapped(viaFunction('', (eb) => [sub(eb)])));
        refusedSource(wrapped(viaFunction('f', (eb) => [eb.parens(sub(eb))])));
        expect(compiled(wrapped(viaFunction('generate_series', (eb) => [eb.val(1), eb.val(3)])))).toContain('for update');
      });

      it('leaves a function of plain arguments alone, and refuses values that hold a subquery', () => {
        expect(
          compiled(
            (
              db.selectFrom(
                viaFunction('generate_series', (eb) => [eb.val(1), eb.ref('items.id'), eb.fn('abs', [eb.val(2)])]) as never,
              ) as any
            )
              .select('d.id')
              .forUpdate(),
          ),
        ).toContain('for update');
        const node = (db.selectFrom(viaFunction('f', () => []) as never) as any).select('d.id').forUpdate().toOperationNode();
        const alias = node.from.froms[0];
        const values = { kind: 'ValuesNode', values: [{ kind: 'ValueListNode', values: [sub(db).toOperationNode()] }] };

        refusedSource({ compile: () => compileNode({ ...node, from: { ...node.from, froms: [{ ...alias, node: values }] } }) });
        expect(
          compileNode({
            ...node,
            from: {
              ...node.from,
              froms: [
                {
                  ...alias,
                  node: { kind: 'ValuesNode', values: [{ kind: 'ValueListNode', values: [{ kind: 'ValueNode', value: 1 }] }] },
                },
              ],
            },
          }),
        ).toContain('for update');
      });
    });

    describe('a lock hidden in a raw part after from', () => {
      const unlocked = () =>
        (db.selectFrom(((eb: any) => eb.selectFrom('items').select('id').as('d')) as never) as any).select('d.id');

      it('counts as an exclusive lock, so the derived table is checked', () => {
        for (const [name, query] of [
          ['limit', unlocked().limit(sql`1 for update` as never)],
          [
            'offset',
            unlocked()
              .limit(1)
              .offset(sql`0 lock in share mode` as never),
          ],
          ['order by', unlocked().orderBy(sql`d.id for update`)],
          ['group by', unlocked().groupBy(sql`d.id for update`)],
          ['having', unlocked().having(sql`1 for update` as never)],
          ['where', unlocked().where(sql`1 = 1 for update` as never)],
          ['join on', unlocked().innerJoin('items as i', (join: any) => join.on(sql`i.id = d.id for update`))],
          ['block comment', unlocked().limit(sql`1 /*!50000 for update */` as never)],
          ['comment between the words', unlocked().limit(sql`1 for/**/update` as never)],
          ['comment instead of the space', unlocked().limit(sql`1 lock/**/in/**/share/**/mode` as never)],
          [
            'line break',
            unlocked().limit(
              sql`1 for
            share` as never,
            ),
          ],
        ] as const) {
          const error = refusal(() => query.compile());

          expect(error, name).toBeInstanceOf(UnsupportedDriverError);
          expect((error as Error).message, name).toMatch(/source "d"/);
        }

        expect(compiled(unlocked().limit(sql`1` as never))).toContain('limit 1');
        expect(compiled(unlocked().orderBy(sql`d.id`))).toContain('order by d.id');
      });

      it('is not read from a word alone: a `for` inside substring(), a string, a column named lock', () => {
        for (const [name, query] of [
          ['substring', unlocked().where(sql`substring(d.code from 1 for 3) = ${'abc'}` as never)],
          ['string', unlocked().where(sql`d.note = 'for sale'` as never)],
          ['string with the phrase', unlocked().where(sql`d.note = 'for update'` as never)],
          ['comment with the phrase', unlocked().where(sql`d.id = 1 /* for update */` as never)],
          ['column named lock', unlocked().where(sql.ref('d.lock') as never, '=', 0)],
          ['quoted name', unlocked().where(sql`\`for update\` = 1` as never)],
        ] as const)
          expect(compiled(query), name).not.toMatch(/for update\)? as|for update$/);
      });
    });

    describe('what the check reads', () => {
      const rawRefusal = (query: { compile(): unknown }) => {
        const error = refusal(() => query.compile());

        expect(error).toBeInstanceOf(UnsupportedDriverError);
        expect((error as Error).message).toMatch(/^\[marmeon:D29\] .*raw SQL or an expression/);
      };
      const subquery = () => (db as any).selectFrom('items').select('id');
      /** The statement with its first source replaced by `inner` under the same alias. */
      const withSource = (inner: unknown) => {
        const node = outer('forUpdate', inner_unlocked).toOperationNode();
        const alias = node.from!.froms[0] as any;

        return { ...node, from: { ...node.from!, froms: [{ ...alias, node: inner }] } };
      };
      const inner_unlocked = inner();

      it('looks through parentheses to the subquery, in from and in a join', () => {
        refused(outer('forUpdate', (eb: any) => eb.parens(subquery()).as('held')));
        refused(
          (db.selectFrom('items') as any)
            .innerJoin(
              (eb: any) => eb.parens(subquery()).as('held'),
              (join: any) => join.onRef('held.id', '=', 'items.id'),
            )
            .select('items.id')
            .forUpdate(),
        );
        expect(compiled(outer('forUpdate', (eb: any) => eb.parens(subquery().forUpdate()).as('held')))).toContain(
          'for update) as `held` for update',
        );
      });

      it('refuses a source it cannot read: a builder or text inside raw SQL', () => {
        rawRefusal(outer('forUpdate', () => sql`${subquery()}`.as('held') as never));
        rawRefusal(outer('forUpdate', () => sql`(select id from items)`.as('held') as never));
        rawRefusal(
          (db.selectFrom('items') as any)
            .innerJoin(
              () => sql`(select id from items)`.as('held'),
              (join: any) => join.onTrue(),
            )
            .select('items.id')
            .forUpdate(),
        );
        rawRefusal(outer('forShare', () => sql`(select id from items)`.as('held') as never));
      });

      it('leaves alone a source Postgres does not lock either: values and a function call', () => {
        expect(compileNode(withSource(ValuesNode.create([])))).toContain('for update');
        expect(compileNode(withSource(FunctionNode.create('generate_series', [])))).toContain('for update');
      });

      it('takes the strongest of all clauses that cover a source', () => {
        refused(outer('forShare', inner('forShare')).forNoKeyUpdate());
        refused((outer('forUpdate', inner('forShare'), 'held') as any).forShare());
        refused((db.selectFrom(inner() as never) as any).select('held.id').forUpdate(['u']).forShare());
        refused((db.selectFrom(inner() as never) as any).select('held.id').forUpdate(['u']).forShare(['held']));
        // A clause for another table does not cover the source.
        expect(compiled((db.selectFrom(inner() as never) as any).select('held.id').forUpdate(['u']).forShare(['u']))).toContain(
          'for update',
        );
      });

      it('names a source without regard to case and accents', () => {
        refused((db.selectFrom(inner() as never) as any).select('held.id').forUpdate(['HELD']));
        const accent = (db.selectFrom(((eb: any) => eb.selectFrom('items').select('id').as('héld')) as never) as any)
          .select('héld.id')
          .forUpdate(['held']);
        const error = refusal(() => accent.compile());

        expect((error as Error).message).toMatch(/^\[marmeon:D29\] .*"héld"/);
      });

      it('treats an `of` entry that is no table name as covering every source', () => {
        const node = outer('forUpdate', inner(), 'u').toOperationNode();
        const modifier = { ...node.endModifiers![0]!, of: [{ kind: 'RawNode', sqlFragments: ['x'], parameters: [] }] };
        const error = refusal(() => compileNode({ ...node, endModifiers: [modifier] }));

        expect(error).toBeInstanceOf(UnsupportedDriverError);
        expect((error as Error).message).toMatch(/source "held"/);
      });

      it('reads a raw lock modifier as an exact form, and fails closed on the outer one', () => {
        const rawOuter = (text: string) => (db.selectFrom(inner() as never) as any).select('held.id').modifyEnd(sql.raw(text));
        const rawInner = (text: string) =>
          (db.selectFrom(((eb: any) => eb.selectFrom('items').select('id').modifyEnd(sql.raw(text)).as('held')) as never) as any)
            .select('held.id')
            .forUpdate();

        refused(rawOuter('for update'));
        refused(rawOuter('FOR  UPDATE nowait'));
        refused(rawOuter('for share'));
        refused(rawOuter('lock in share mode skip locked'));
        refused(rawOuter('for update of items'));
        refused(rawOuter('/*!50000 for update */'));
        // Something that is no lock at all leaves the statement unlocked.
        expect(compiled(rawOuter('sql_no_cache'))).not.toContain('for update');
        expect(compiled(rawInner('for update'))).toContain('for update) as `held` for update');
        expect(compiled(rawInner('for update skip locked'))).toContain('skip locked) as `held` for update');
        // An inner text that is not exactly a lock is no lock.
        refused(rawInner('for update of items'));
        refused(rawInner('for share'));
        refused(rawInner('/*!50000 for update */'));
        expect(
          compiled(
            (
              db.selectFrom(((eb: any) =>
                eb
                  .selectFrom('items')
                  .select('id')
                  .modifyEnd(sql`lock in share mode`)
                  .as('held')) as never) as any
            )
              .select('held.id')
              .forShare(),
          ),
        ).toContain('share mode) as `held` for share');
      });
    });
  });

  it('writes the tables a lock is limited to', () => {
    expect(compiled(db.selectFrom('items').select('id').forUpdate('items'))).toBe(
      'select `id` from `items` for update of `items`',
    );
    expect(compiled(db.selectFrom('items').select('id').forNoKeyUpdate('items').skipLocked())).toBe(
      'select `id` from `items` for update of `items` skip locked',
    );
  });

  it('leaves a raw modifier as the app wrote it', () => {
    expect(
      compiled(
        db
          .selectFrom('items')
          .select('id')
          .modifyEnd(sql`for update`),
      ),
    ).toBe('select `id` from `items` for update');
  });
});
