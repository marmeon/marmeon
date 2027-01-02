import { DummyDriver, Kysely, sql, SqliteAdapter, SqliteIntrospector, SqliteQueryCompiler } from 'kysely';
import { describe, expect, it } from 'vitest';
import { secret, type Secret } from './index.ts';
import { SOFT_DELETE_FILTER } from './placeholders.ts';
import { softDeleteFilter } from './schema-resolver.ts';
import {
  groupWhere,
  leaveOutSelections,
  orderOf,
  partNamesOf,
  rowBoundsOf,
  selectedExpression,
  selectedReads,
  selectionsOf,
  type QueryOrderItem,
} from './selections.ts';

interface Tables {
  accounts: { id: number; email: string; password: Secret<string> };
  posts: { id: number; account_id: number; title: string };
}

const db = new Kysely<Tables>({
  dialect: {
    createAdapter: () => new SqliteAdapter(),
    createDriver: () => new DummyDriver(),
    createIntrospector: (k) => new SqliteIntrospector(k),
    createQueryCompiler: () => new SqliteQueryCompiler(),
  },
});

/** An accounts query with two values of its own (`posts`, `label`) and the secret `password`. */
const base = () =>
  db
    .selectFrom('accounts')
    .select((eb) => [
      'accounts.id',
      eb.selectFrom('posts').select(eb.fn.countAll().as('n')).whereRef('posts.account_id', '=', 'accounts.id').as('posts'),
      eb.fn('upper', ['accounts.email']).as('label'),
      secret(eb, 'password'),
    ]);

describe('selectionsOf', () => {
  it('separates the values a query selects under an alias from its secret() selections', () => {
    const { selected, secret: secrets } = selectionsOf(base());

    expect([...selected].sort()).toEqual(['label', 'posts']);
    expect([...secrets]).toEqual(['password']);
  });

  it('knows nothing of a plain column', () => {
    const { selected, secret: secrets } = selectionsOf(db.selectFrom('accounts').select(['id', 'email']));

    expect(selected.size + secrets.size).toBe(0);
  });
});

describe('rowBoundsOf', () => {
  const accounts = () => db.selectFrom('accounts').select('id');

  it('names a limit of the query, each one apart from the shapes', () => {
    expect(rowBoundsOf(accounts().limit(1))).toEqual({ limits: ['limit()'], shapes: [] });
    expect(rowBoundsOf(accounts().offset(1))).toEqual({ limits: ['offset()'], shapes: [] });
    expect(rowBoundsOf(accounts().fetch(1))).toEqual({ limits: ['fetch()'], shapes: [] });
  });

  it('names distinctOn() and each set operation', () => {
    expect(rowBoundsOf(accounts().distinctOn('id'))).toEqual({ limits: [], shapes: ['distinctOn()'] });
    expect(rowBoundsOf(accounts().union(accounts()))).toEqual({ limits: [], shapes: ['union()'] });
    expect(rowBoundsOf(accounts().unionAll(accounts()))).toEqual({ limits: [], shapes: ['unionAll()'] });
    expect(rowBoundsOf(accounts().intersect(accounts()))).toEqual({ limits: [], shapes: ['intersect()'] });
    expect(rowBoundsOf(accounts().intersectAll(accounts()))).toEqual({ limits: [], shapes: ['intersectAll()'] });
    expect(rowBoundsOf(accounts().except(accounts()))).toEqual({ limits: [], shapes: ['except()'] });
    expect(rowBoundsOf(accounts().exceptAll(accounts()))).toEqual({ limits: [], shapes: ['exceptAll()'] });
  });

  it('finds no bound in where(), orderBy(), groupBy() or distinct()', () => {
    const plain = accounts().where('id', '>', 1).orderBy('id').groupBy('id').distinct();

    expect(rowBoundsOf(plain)).toEqual({ limits: [], shapes: [] });
  });
});

describe('partNamesOf', () => {
  const accounts = () => db.selectFrom('accounts').select(['id', 'email as address']);

  it('gives the names of each part by position', () => {
    // Parts whose names differ, which the types refuse and a cast lets through.
    const union = accounts().union(db.selectFrom('posts').select(['posts.account_id as id', 'title']) as never);

    expect(partNamesOf(union)).toEqual([
      ['id', 'address'],
      ['id', 'title'],
    ]);
  });

  it('gives no name for selectAll() or an expression without an alias', () => {
    const union = accounts().union(db.selectFrom('posts').selectAll() as never);
    const unnamed = db.selectFrom('posts').select([sql<string>`upper(title)` as never, 'id']);
    const computed = accounts().union(unnamed as never);

    expect(partNamesOf(union)[1]).toEqual([undefined]);
    expect(partNamesOf(computed)[1]).toEqual([undefined, 'id']);
  });

  it('gives nothing for a query without a set operation', () => {
    expect(partNamesOf(accounts())).toEqual([]);
  });
});

describe('groupWhere', () => {
  it('puts the whole where() in parentheses, so a later condition narrows all of it', () => {
    const query = db
      .selectFrom('accounts')
      .select('id')
      .where('id', '=', 1)
      .where(sql<boolean>`id = 2 or id = 3`);

    expect(groupWhere(query).where('id', '=', 4).compile()).toMatchObject({
      sql: 'select "id" from "accounts" where ("id" = ? and id = 2 or id = 3) and "id" = ?',
      parameters: [1, 4],
    });
  });

  it('gives the same query back without a where()', () => {
    const query = db.selectFrom('accounts').select('id');

    expect(groupWhere(query)).toBe(query);
  });
});

describe('selectedExpression', () => {
  /** What the query's expression compiles to inside another select, so the text says which node it is. */
  const compiled = (query: ReturnType<typeof base>, name: string) => {
    const found = selectedExpression(query, name);

    return found === undefined
      ? undefined
      : db.selectFrom('accounts').select(db.fn.count('id').as('c')).orderBy(found).compile().sql;
  };

  it('gives the expression a query selects under an alias once, without the alias', () => {
    expect(compiled(base(), 'label')).toBe('select count("id") as "c" from "accounts" order by upper("accounts"."email")');
    expect(compiled(base(), 'posts')).toBe(
      'select count("id") as "c" from "accounts" order by (select count(*) as "n" from "posts" where "posts"."account_id" = "accounts"."id")',
    );
  });

  it('knows nothing of a name selected twice under an alias', () => {
    const twice = db
      .selectFrom('accounts')
      .select((eb) => [eb.fn('upper', ['accounts.email']).as('label'), eb.fn('lower', ['accounts.email']).as('label')]);

    expect(selectedExpression(twice, 'label')).toBeUndefined();
  });

  it('knows nothing of a name that is no alias: a plain column, a secret() or a name the query does not select', () => {
    expect(selectedExpression(base(), 'id')).toBeUndefined();
    expect(selectedExpression(base(), 'password')).toBeUndefined();
    expect(selectedExpression(base(), 'missing')).toBeUndefined();
    expect(selectedExpression(db.selectFrom('accounts').select(['id', 'email']), 'email')).toBeUndefined();
  });
});

describe('leaveOutSelections', () => {
  it('removes the named aliases from the compiled SQL and keeps the others', () => {
    const text = leaveOutSelections(base(), new Set(['posts'])).compile().sql;

    expect(text).not.toContain('as "posts"');
    expect(text).toContain('as "label"');
    expect(text).toContain('"accounts"."id"');
  });

  it('removes them when the query is a subquery of another', () => {
    const inner = leaveOutSelections(base(), new Set(['label'])).as('a');
    const text = db.selectFrom(inner).selectAll().compile().sql;

    expect(text).not.toContain('as "label"');
    expect(text).toContain('as "posts"');
  });

  it('gives the same query back for an empty set', () => {
    const query = base();

    expect(leaveOutSelections(query, new Set())).toBe(query);
  });
});

describe('groupWhere beside a soft-delete filter', () => {
  it('keeps the filter next to the parentheses, where the resolver looks for it', () => {
    const query = db
      .selectFrom('accounts')
      .select('id')
      .where(softDeleteFilter('accounts'))
      .where(sql<boolean>`id = 2 or id = 3`);
    const { sql: text } = groupWhere(query).where('id', '=', 1).compile();

    expect(text).toContain(`${SOFT_DELETE_FILTER}(`);
    expect(text).toMatch(/where __marmeon_unresolved_soft_delete_filter__\([^)]*\) and \(id = 2 or id = 3\) and "id" = \?$/);
  });

  it('leaves a query with nothing but the filter as it is', () => {
    const query = db.selectFrom('accounts').select('id').where(softDeleteFilter('accounts'));

    expect(groupWhere(query)).toBe(query);
  });
});

describe('partNamesOf over nested set operations', () => {
  it('lists the parts inside a part too', () => {
    const part = (column: 'id' | 'email') => db.selectFrom('accounts').select(column);

    expect(partNamesOf(part('id').union(part('email').union(part('id') as never)))).toEqual([['id'], ['email'], ['id']]);
  });
});

describe('selectedReads', () => {
  const posts = (eb: any) => eb.selectFrom('posts').select('posts.title').whereRef('posts.account_id', '=', 'accounts.id');
  const reads = (select: (eb: any) => unknown) =>
    selectedReads(
      db.selectFrom('accounts').select((eb) => [select(eb) as never]),
      'v',
    );

  it('names the columns a value reads and what its subqueries select from', () => {
    expect(reads((eb) => posts(eb).as('v'))).toEqual({
      names: ['posts.title', 'posts.account_id', 'accounts.id'],
      sources: [{ table: 'posts', as: 'posts' }],
      raw: false,
    });
    expect(reads((eb) => eb.selectFrom('posts as p').select('p.title').as('v')).sources).toEqual([{ table: 'posts', as: 'p' }]);
  });

  it('gives no table for a derived table or a with() in a subquery', () => {
    const derived = (eb: any) => eb.selectFrom(eb.selectFrom('posts').select('posts.title').as('d')).select('d.title').as('v');

    expect(reads(derived).sources).toContain(undefined);
    expect(
      reads(() =>
        db
          .with('w', (q) => q.selectFrom('posts').select('id'))
          .selectFrom('w')
          .select('w.id')
          .as('v'),
      ).sources,
    ).toContain(undefined);
  });

  it('counts a whole row and every column as unread', () => {
    expect(reads((eb) => eb.fn.toJson('accounts').as('v')).raw).toBe(true);
    expect(reads((eb) => eb.exists(eb.selectFrom('posts').selectAll()).as('v')).raw).toBe(true);
    expect(reads((eb) => eb.exists(eb.selectFrom('posts').selectAll('posts')).as('v')).raw).toBe(true);
    // `count(*)` reads no column; a condition of it does.
    expect(
      reads((eb) =>
        eb
          .selectFrom('posts')
          .select((q: any) => q.fn.countAll().as('n'))
          .as('v'),
      ).raw,
    ).toBe(false);
    expect(reads((eb) => eb.fn.countAll('accounts').as('v')).raw).toBe(false);
    expect(reads((eb) => eb.fn.countAll().filterWhere('accounts.email', '=', 'a').as('v')).names).toContain('accounts.email');
    // A table a query reads from is no value of it.
    expect(reads((eb) => posts(eb).innerJoin('accounts as a', 'a.id', 'posts.id').as('v')).raw).toBe(false);
  });

  it('says whether a value holds raw SQL, whose names are not read', () => {
    expect(reads(() => sql<string>`lower(email)`.as('v')).raw).toBe(true);
    expect(reads(() => sql`${sql.id('email')}`.as('v')).raw).toBe(true);
    // A reference written as raw SQL holds no text of its own, and a direction is none.
    expect(reads(() => sql`${sql.ref('email')}`.as('v'))).toMatchObject({ names: ['email'], raw: false });
    expect(reads((eb) => posts(eb).orderBy('posts.id', 'desc').limit(1).as('v')).raw).toBe(false);
  });
});

describe('orderOf', () => {
  /** The items of a query's order, and the SQL each value compiles to. */
  const items = (query: Parameters<typeof orderOf>[0]): readonly QueryOrderItem[] => orderOf(query)?.items ?? [];
  const text = (value: QueryOrderItem['value']) =>
    value === undefined
      ? undefined
      : db
          .selectFrom('accounts')
          .select(sql`1`.as('one'))
          .orderBy(value)
          .compile()
          .sql.replace('select 1 as "one" from "accounts" order by ', '');
  const read = (query: Parameters<typeof orderOf>[0]) => items(query).map((item) => ({ ...item, value: text(item.value) }));

  it('is undefined without orderBy()', () => {
    expect(orderOf(base())).toBeUndefined();
    expect(orderOf(base().orderBy('id').clearOrderBy())).toBeUndefined();
  });

  it('reads a qualified, an unqualified and a deprecated "id desc" name', () => {
    expect(read(base().orderBy('accounts.email', 'desc'))).toEqual([
      {
        name: 'accounts.email',
        plain: true,
        selected: false,
        value: '"accounts"."email"',
        direction: 'desc',
        nulls: undefined,
      },
    ]);
    expect(read(base().orderBy('email'))).toEqual([
      { name: 'email', plain: true, selected: false, value: '"email"', direction: 'asc', nulls: undefined },
    ]);
    expect(read(base().orderBy('id desc' as 'id'))).toEqual([
      { name: 'id', plain: true, selected: false, value: '"id"', direction: 'desc', nulls: undefined },
    ]);
  });

  it('gives the expression of a value the query selects under the name', () => {
    expect(read(base().orderBy('label', 'asc'))).toEqual([
      {
        name: 'label',
        plain: true,
        selected: true,
        value: 'upper("accounts"."email")',
        direction: 'asc',
        nulls: undefined,
      },
    ]);
    expect(read(base().orderBy('posts'))[0]).toMatchObject({
      selected: true,
      value: '(select count(*) as "n" from "posts" where "posts"."account_id" = "accounts"."id")',
    });
  });

  it('holds no value of a name selected twice', () => {
    const twice = db
      .selectFrom('accounts')
      .select((eb) => [eb.fn('upper', ['accounts.email']).as('label'), eb.fn('lower', ['accounts.id']).as('label')])
      .orderBy('label');

    expect(read(twice)[0]).toMatchObject({ selected: true, value: undefined });
    expect(selectedReads(twice, 'label').names).toEqual(['accounts.email', 'accounts.id']);
  });

  it('holds no value of a secret() name', () => {
    expect(read(base().orderBy('password' as 'id'))[0]).toMatchObject({
      name: 'password',
      selected: false,
      value: undefined,
    });
  });

  it('holds no value of an expression or a collation, which are no plain name', () => {
    const cases = [
      base().orderBy(sql`${sql.ref('accounts.email')} desc`),
      base().orderBy(sql.ref('email')),
      base().orderBy(sql`random()`),
      base().orderBy((eb) => eb.fn('lower', ['accounts.email'])),
      base().orderBy((eb) => eb.fn.max('accounts.id')),
      base().orderBy((eb) => eb.case().when('email', '=', 'x').then(eb.ref('id')).end()),
    ];

    for (const query of cases)
      expect(read(query)[0], query.compile().sql).toMatchObject({ name: undefined, selected: false, value: undefined });
    expect(read(base().orderBy('accounts.email', (order) => order.collate('nocase')))[0]).toMatchObject({
      name: 'accounts.email',
      plain: false,
      value: undefined,
    });
  });

  it('does not take a direction that is not the text asc or desc', () => {
    expect(read(base().orderBy('email', sql`desc nulls last`))[0]).toMatchObject({
      plain: false,
      value: undefined,
      direction: 'asc',
    });
    expect(orderOf(base().orderBy('email', sql`desc nulls last`))!.last).toBe('asc');
  });

  it('holds no value of a distinct() or a set operation query', () => {
    const accounts = () => db.selectFrom('accounts').select(['id', 'email']);

    expect(read(accounts().distinct().orderBy('email'))[0]).toMatchObject({ name: 'email', value: undefined });
    expect(read(accounts().union(accounts()).orderBy('email').orderBy('id')).map((item) => item.value)).toEqual([
      undefined,
      undefined,
    ]);
    expect(read(accounts().distinctOn('email').orderBy('email'))[0]!.value).toBe('"email"');
  });

  it('reads the NULL place of each item, and the direction of the last', () => {
    const order = orderOf(
      base()
        .orderBy('email', (o) => o.asc().nullsFirst())
        .orderBy('id', (o) => o.desc().nullsLast()),
    )!;

    expect(order.items.map(({ direction, nulls }) => [direction, nulls])).toEqual([
      ['asc', 'first'],
      ['desc', 'last'],
    ]);
    expect(order.last).toBe('desc');
    expect(orderOf(base().orderBy('id', 'desc').orderBy('email'))!.last).toBe('asc');
  });
});
