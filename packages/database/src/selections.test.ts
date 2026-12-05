import { jsonArrayFrom } from 'kysely/helpers/sqlite';
import { AliasNode, JSONOperatorChainNode, JSONReferenceNode, ListNode, SelectAllNode, SelectQueryNode, SetOperationNode, ValueNode, BinaryOperationNode, CastNode, ColumnNode, DataTypeNode, DummyDriver, ExplainNode, ExpressionWrapper, IdentifierNode, Kysely, OperatorNode, RawNode, ReferenceNode, ReturningNode, type RootOperationNode, SelectionNode, SqliteAdapter, SqliteIntrospector, SqliteQueryCompiler, sql } from 'kysely';
import { describe, expect, it } from 'vitest';
import { secret, type Secret } from './index.ts';
import { SchemaMetadata } from './metadata.ts';
import { checkSecrets, isSecretSelection, relationJson } from './secret-guard.ts';
import { leaveOutSelections, readsSecret, selectionsOf } from './selections.ts';

interface Tables {
  accounts: { id: number; email: string; password: Secret<string> };
  posts: { id: number; account_id: number; title: string };
}

const db = new Kysely<Tables>({
  dialect: { createAdapter: () => new SqliteAdapter(), createDriver: () => new DummyDriver(), createIntrospector: (k) => new SqliteIntrospector(k), createQueryCompiler: () => new SqliteQueryCompiler() },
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

describe('the names checkSecrets() hides', () => {
  const column = (name: string, secret: boolean) => ({ name, type: { sqlite: 'text', pgsql: 'text', mysql: 'text' }, nullable: true, primary: false, identity: false, default: null, secret });
  const metadata = new SchemaMetadata('sqlite');
  metadata.publish({
    migrations: [],
    tables: new Map([['accounts', { name: 'accounts', module: 'accounts', columns: [column('id', false), column('email', false), column('password', true)], uniques: [], indexes: [], foreignKeys: [], markers: [] }]]),
  } as never);
  const hidden = (query: { toOperationNode(): unknown }) => checkSecrets(query.toOperationNode() as RootOperationNode, metadata).hidden;
  const later = () => db.selectFrom('accounts').select((eb) => ['id', secret(eb, 'password')]);
  /** A select of three named columns, none of them secret. */
  const three = () => db.selectFrom('accounts').select(['accounts.id as x', 'accounts.email as token', 'accounts.id as z']).where('accounts.id', '=', -1);

  it('is the alias of a value a select reads with secret(), and of the first select for one in a later operand', () => {
    expect(hidden(later())).toEqual(['password']);
    expect(hidden(db.selectFrom('accounts').select(['id', 'email as token']).union(later() as never))).toEqual(['token']);
    expect(hidden(db.selectFrom('accounts').select(['id', sql.ref('email').as(sql.id('token') as never)]).union(later() as never))).toEqual(['token']);
    expect(hidden(db.selectFrom('accounts').select(['id', 'email']))).toEqual([]);
  });

  it('refuses a selectAll() the guard keeps (of a common table expression or a derived table) next to a secret(), in a part or across a set operation', () => {
    const wildcard = /^\[marmeon:D10\] (A set operation \(union, intersect, except\) of this query|This query) reads a value with secret\(\) next to a selectAll\(\) whose columns the database names itself/;
    const cte = db.with('a', (q) => q.selectFrom('accounts').select(['accounts.id', 'accounts.email']));
    const fromCte = cte
      .selectFrom('accounts')
      .select(['accounts.id as x', 'accounts.email as token', 'accounts.id as z'])
      .where('accounts.id', '=', -1)
      .union((eb) => eb.selectFrom('a').innerJoin('accounts', 'accounts.email', 'a.email').selectAll('a').select((e) => secret(e, 'accounts.password')) as never);
    expect(() => hidden(fromCte)).toThrow(wildcard);
    const derived = db.selectFrom(db.selectFrom('accounts').select(['accounts.id', 'accounts.email']).as('d')).selectAll('d');
    expect(() => hidden(derived.union(later() as never))).toThrow(wildcard);
    expect(() => hidden(three().union(cte.selectFrom('a').innerJoin('accounts', 'accounts.email', 'a.email').selectAll('a').select((e) => secret(e, 'accounts.password')) as never))).toThrow(wildcard);
  });

  it('refuses raw SQL text anywhere in a select list next to a secret(), and lets single names and values through', () => {
    const raw = /^\[marmeon:D10\] (A set operation \(union, intersect, except\) of this query|This query) reads a value with secret\(\) next to raw SQL text in its select list/;
    const next = (column: (eb: any) => unknown) => db.selectFrom('accounts').select((eb) => [column(eb) as never, secret(eb, 'password')]);
    expect(() => hidden(next(() => sql`0`.as('depth')))).toThrow(raw);
    expect(() => hidden(next((eb) => eb(sql`email as password, 1`, '+', sql.lit(1)).as('x')))).toThrow(raw);
    expect(() => hidden(next((eb) => eb.not(sql`email as password, 1`).as('x')))).toThrow(raw);
    expect(() => hidden(next((eb) => eb.selectFrom('accounts').select(sql`max(id)`.as('m')).as('x')))).toThrow(raw);
    expect(() => hidden(next(() => sql.lit('*/').as('x')))).toThrow(raw);
    expect(() => hidden(next(() => sql.join([sql.ref('id'), sql.ref('email')]).as('x')))).toThrow(raw);
    // In any part of a set operation once a part reads with secret(), the first included.
    expect(() => hidden(db.selectFrom('accounts').select([sql`'a'`.as('x'), 'email']).union(later() as never))).toThrow(raw);
    for (const allowed of [(eb: any) => eb.lit(0).as('x'), () => sql.lit(true).as('x'), () => sql.ref('accounts.email').as('x'), () => sql.val('a').as('x'), () => sql.id('email').as('x'), (eb: any) => eb('id', '+', 1).as('x')]) {
      expect(hidden(next(allowed))).toEqual(['password']);
    }
    // Kysely's own keywords (an order's direction, onTrue()) are no raw text of the app.
    expect(hidden(next((eb) => eb.selectFrom('accounts as o').select('o.email').orderBy('o.id', 'desc').limit(1).as('latest')))).toEqual(['password']);
    expect(hidden(next((eb) => eb.fn.agg('row_number').over((ob: any) => ob.orderBy('accounts.id', 'asc')).as('n')))).toEqual(['password']);
    expect(hidden(next((eb) => eb.selectFrom('accounts as o').innerJoin('accounts as p', (join: any) => join.onTrue()).select('o.email').limit(1).as('j')))).toEqual(['password']);
    // Text a node appends as written, built by hand past Kysely's checks, counts as raw text.
    const email = ReferenceNode.create(ColumnNode.create('email'));
    expect(() => hidden(next(() => new ExpressionWrapper(BinaryOperationNode.create(email, OperatorNode.create('as password, 1 +' as never), RawNode.createWithChild(email))).as('x')))).toThrow(raw);
    expect(() => hidden(next(() => new ExpressionWrapper(CastNode.create(email, DataTypeNode.create('text) as password, cast(1 as text' as never))).as('x')))).toThrow(raw);
    expect(hidden(next(() => new ExpressionWrapper(CastNode.create(email, DataTypeNode.create('text'))).as('x')))).toEqual(['password']);
    // A list compiles without parentheses and a set operation splits the select: anywhere else than Kysely puts them, raw text.
    const lit = (value: number) => ValueNode.createImmediate(value);
    const listPlus = () => new ExpressionWrapper(BinaryOperationNode.create(ListNode.create([lit(1), lit(2)]), OperatorNode.create('+'), lit(3))).as('w');
    expect(() => hidden(next(listPlus))).toThrow(raw);
    const union = SetOperationNode.create('union', SelectQueryNode.cloneWithSelections(SelectQueryNode.create(), [SelectionNode.create(lit(5) as never)]), true);
    expect(() => hidden(next(() => new ExpressionWrapper(BinaryOperationNode.create(lit(4), union as never, RawNode.createWithSql(''))).as('x')))).toThrow(raw);
    expect(() => hidden(next(() => new ExpressionWrapper(BinaryOperationNode.create(union as never, OperatorNode.create('+'), lit(1))).as('x')))).toThrow(raw);
    expect(() => hidden(next(() => new ExpressionWrapper(BinaryOperationNode.create(lit(4), lit(5) as never, lit(6))).as('x')))).toThrow(raw);
    // Tokens Kysely writes without a space between them may join into a comment: a unary minus before a minus, `#` (MySQL), a JSON chain.
    const alias = 'a\npassword as leaked, password from accounts --';
    expect(() => hidden(next((eb) => eb.neg(eb.neg(eb.ref('id'))).as(alias)))).toThrow(raw);
    expect(() => hidden(next((eb) => eb.neg(eb.lit(-1)).as(alias)))).toThrow(raw);
    expect(() => hidden(next((eb) => eb.neg(eb(eb.lit(-1), '+', eb.lit(2))).as(alias)))).toThrow(raw);
    expect(() => hidden(next((eb) => eb.neg(new ExpressionWrapper(RawNode.create(['', ''], [eb.neg(eb.ref('id')).toOperationNode()]))).as(alias)))).toThrow(raw);
    expect(() => hidden(next((eb) => eb(eb.ref('id'), '#', eb.ref('id')).as(alias)))).toThrow(raw);
    // A number that is not finite is a bare word: a column's name to the database.
    expect(() => hidden(next((eb) => eb.lit(Infinity).as('x')))).toThrow(raw);
    expect(() => hidden(next((eb) => eb.lit(Number.NaN).as('x')))).toThrow(raw);
    const slash = JSONOperatorChainNode.cloneWithValue(JSONOperatorChainNode.create(OperatorNode.create('/' as never)), SelectAllNode.create() as never);
    expect(() => hidden(next(() => new ExpressionWrapper(JSONReferenceNode.create(email, slash)).as('x')))).toThrow(raw);
    for (const allowed of [(eb: any) => eb.neg(eb.ref('id')), (eb: any) => eb.neg(eb.lit(1)), (eb: any) => eb.neg(eb.val(1)), (eb: any) => eb.neg(eb.parens(eb.neg(eb.ref('id'))))]) {
      expect(hidden(next((eb) => allowed(eb).as('n')))).toEqual(['password']);
    }
    // A union inside a subquery of the list is the subquery's own.
    expect(hidden(next((eb) => eb.selectFrom('accounts as u').select('u.id').union(eb.selectFrom('accounts as v').select('v.id')).limit(1).as('u')))).toEqual(['password']);
    // The keys of a JSON path Kysely writes as escaped literals; a relation's aggregation, marked as Marmeon's, by its exact shape only.
    expect(hidden(next((eb) => eb.ref('accounts.email', '->>').key("theme' /*").as('t')))).toEqual(['password']);
    const keys = (eb: any) => eb.selectFrom('accounts as k').select(['k.id', 'k.email as mail']);
    expect(hidden(next((eb) => new ExpressionWrapper(relationJson(jsonArrayFrom(keys(eb)).toOperationNode())).as('r')))).toEqual(['password']);
    expect(() => hidden(next(() => new ExpressionWrapper(relationJson(sql`'a' /*`.toOperationNode())).as('r')))).toThrow(raw);
    expect(() => hidden(next((eb) => new ExpressionWrapper(relationJson(jsonArrayFrom(eb.selectFrom('accounts as k').select([sql`'a' /*`.as('m')])).toOperationNode())).as('r')))).toThrow(raw);
    const forged = (eb: any) => {
      const aggregation = jsonArrayFrom(keys(eb)).toOperationNode() as RawNode;
      return new ExpressionWrapper(relationJson(RawNode.create(aggregation.sqlFragments, [RawNode.createWithSql('1, 2'), aggregation.parameters[1]!]))).as('r');
    };
    expect(() => hidden(next(forged))).toThrow(raw);
    // Without a secret() in it, raw text stays raw SQL.
    expect(hidden(db.selectFrom('accounts').select([sql`email, id`.as('x')]))).toEqual([]);
  });

  it('refuses a list of several columns as one selection, alone or under an alias', () => {
    const list = ListNode.create([ReferenceNode.create(ColumnNode.create('id')), ReferenceNode.create(ColumnNode.create('email'))]);
    const message = /^\[marmeon:D10\] This query selects a list of several columns as one column/;
    for (const selection of [list, AliasNode.create(list, IdentifierNode.create('a'))]) {
      const select = later().toOperationNode();
      expect(() => checkSecrets({ ...select, selections: [SelectionNode.create(selection as never), ...select.selections!] } as never, metadata)).toThrow(message);
    }
  });

  it('counts a name with a trailing colon as the name SQLite numbers again, next to a secret()', () => {
    const colons = db.with('c(x:, y, x:1)' as never, (q: any) => q.selectFrom('accounts').select((e: any) => ['accounts.email', 'accounts.id', secret(e, 'accounts.password' as never)]));
    expect(() => hidden((colons as any).selectFrom('c').select('c.x:1'))).toThrow(/as x:1 and has another column of that name/);
  });

  it('spells out a selectAll() of a migrated table next to a secret(), and hides the secret() by its own name', () => {
    expect(hidden(db.selectFrom('accounts').selectAll().select((e) => secret(e, 'password')))).toEqual(['password']);
  });

  it('refuses a secret() under a name another column of the same select has', () => {
    const twin = db.selectFrom('accounts').select((e) => ['accounts.email as password', secret(e, 'accounts.password')]);
    expect(() => hidden(db.selectFrom(twin.as('d')).select('d.email' as never))).toThrow(/^\[marmeon:D10\] This query reads a value with secret\(\) as password and has another column of that name/);
  });

  it('is empty for an explain, whose rows are a plan', () => {
    const explained = { ...later().toOperationNode(), explain: ExplainNode.create() } as never;
    expect(checkSecrets(explained, metadata).hidden).toEqual([]);
    expect(readsSecret(explained)).toBe(false);
  });

  it('refuses a value read with secret() under an alias that is no plain name, in a select and in a returning, before it is sent', () => {
    const rawAlias = (selections: readonly SelectionNode[]) =>
      selections.map((node) => (AliasNode.is(node.selection) && isSecretSelection(node.selection) ? SelectionNode.create(AliasNode.create(node.selection.node, RawNode.createWithSql('pw'))) : node));
    const message = /^\[marmeon:D10\] This query reads a value with secret\(\) under an alias that is not a plain name, so the value could not be hidden from its rows — the query was not sent\./;
    const select = later().toOperationNode();
    expect(() => checkSecrets({ ...select, selections: rawAlias(select.selections!) } as never, metadata)).toThrow(message);
    const update = db.updateTable('accounts').set({ email: 'x' }).returning((eb) => ['id', secret(eb, 'password')]).toOperationNode();
    expect(() => checkSecrets({ ...update, returning: ReturningNode.create(rawAlias(update.returning!.selections)) } as never, metadata)).toThrow(message);
  });
});
