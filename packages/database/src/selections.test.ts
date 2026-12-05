import { AliasNode, DummyDriver, ExplainNode, Kysely, RawNode, ReturningNode, type RootOperationNode, SelectionNode, SqliteAdapter, SqliteIntrospector, SqliteQueryCompiler, sql } from 'kysely';
import { describe, expect, it } from 'vitest';
import { secret, type Secret } from './index.ts';
import { SchemaMetadata } from './metadata.ts';
import { checkSecrets, isSecretSelection } from './secret-guard.ts';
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
    expect(hidden(db.selectFrom('accounts').select(['id', sql<string>`email`.as(sql.id('token') as never)]).union(later() as never))).toEqual(['token']);
    expect(hidden(db.selectFrom('accounts').select(['id', 'email']))).toEqual([]);
  });

  it('lines a later operand up by the columns it outputs: a selectAll() of a common table expression or a derived table counts every column', () => {
    const cte = db.with('a', (q) => q.selectFrom('accounts').select(['accounts.id', 'accounts.email']));
    const fromCte = cte
      .selectFrom('accounts')
      .select(['accounts.id as x', 'accounts.email as token', 'accounts.id as z'])
      .where('accounts.id', '=', -1)
      .union((eb) => eb.selectFrom('a').innerJoin('accounts', 'accounts.email', 'a.email').selectAll('a').select((e) => secret(e, 'accounts.password')) as never);
    expect(hidden(fromCte)).toEqual(['z']);
    const derived = db.selectFrom(db.selectFrom('accounts').select(['accounts.id', 'accounts.email']).as('d')).innerJoin('accounts', 'accounts.id', 'd.id').selectAll('d').select((e) => secret(e, 'accounts.password'));
    expect(hidden(three().union(derived as never))).toEqual(['z']);
  });

  it('is the own name of a secret() in the first select, behind a selectAll() of a common table expression', () => {
    const query = db
      .with('a', (q) => q.selectFrom('accounts').select(['accounts.id', 'accounts.email']))
      .selectFrom('a')
      .innerJoin('accounts', 'accounts.email', 'a.email')
      .selectAll('a')
      .select((e) => secret(e, 'accounts.password'))
      .union(three() as never);
    expect(hidden(query)).toEqual(['password']);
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
