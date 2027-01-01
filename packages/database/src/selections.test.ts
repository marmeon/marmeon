import { DummyDriver, Kysely, sql, SqliteAdapter, SqliteIntrospector, SqliteQueryCompiler } from 'kysely';
import { describe, expect, it } from 'vitest';
import { secret, type Secret } from './index.ts';
import { SOFT_DELETE_FILTER } from './placeholders.ts';
import { softDeleteFilter } from './schema-resolver.ts';
import { groupWhere, leaveOutSelections, partNamesOf, rowBoundsOf, selectedExpression, selectionsOf } from './selections.ts';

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
