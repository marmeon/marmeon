import type { Application, ModuleDefinition } from '@marmeon/core';
import { AliasNode, CamelCasePlugin, ColumnNode, expressionBuilder, FunctionNode, IdentifierNode, ParensNode, SelectionNode, ValueNode, type Expression, RawNode, ColumnUpdateNode, CommonTableExpressionNameNode, CommonTableExpressionNode, WithNode, type UpdateQueryNode, ExplainNode, OperationNodeTransformer, TableNode, type InsertQueryNode, type Kysely, type KyselyPlugin, type SelectQueryNode } from 'kysely';
import { jsonArrayFrom } from 'kysely/helpers/sqlite';
import { MANY } from './placeholders.ts';
import { guardSecrets } from './secret-guard.ts';
import { afterAll, afterEach, beforeAll, beforeEach, vi, describe, expect, expectTypeOf, it } from 'vitest';
import { drivers, driversWithMysql, freshConnections, unfresh } from './__fixtures__/databases.ts';
import type { FixtureTables } from './__fixtures__/tables.ts';
import { Migrator, Repository, secret, secretEquals, sql, type Connections, type Generated, type Secret, type RowOf, type Timestamp } from './index.ts';
import { projectMigrations } from './schema/projection.ts';
import { renderTypes } from './types-gen/render.ts';
import { workspaceTempDir } from '../../../scripts/test/temp-dir.js';

/** What `db:types` generates for the accounts fixture (checked below), next to the other fixture tables. */
interface AccountTables extends FixtureTables {
  accounts: {
    id: Generated<number>;
    email: string;
    password: Secret<string>;
    totp_secret: Secret<string | null>;
    recovery_code: Secret<string | null>;
    created_at: Generated<Timestamp>;
    updated_at: Generated<Timestamp>;
  };
}

class AccountRepository extends Repository<'accounts', AccountTables> {
  static table = 'accounts' as const;

  /** The one place that reads the hash. */
  findForSignIn(email: string) {
    return this.query().select((eb) => ['id', secret(eb, 'password')]).where('email', '=', email).executeTakeFirst();
  }
}

const fixtures = (name: string) => new URL(`./__fixtures__/migrations/${name}/`, import.meta.url);
const modules: ModuleDefinition[] = [
  { name: 'auth', migrations: fixtures('auth') },
  { name: 'accounts', migrations: fixtures('accounts') },
];
const migrator = (connections: Connections) => new Migrator({ modules, root: '/' } as unknown as Application, connections);
const HASH = '$argon2id$v=19$m=19456,t=2,p=1$c2FsdA$aGFzaA';

describe.each(drivers)('secret columns on %s', (driver) => {
  let connections: Connections;
  let close: () => Promise<void>;
  let db: Kysely<AccountTables>;
  let accounts: AccountRepository;

  beforeAll(async () => {
    ({ connections, close } = await freshConnections(driver));
    await migrator(connections).migrate();
    db = connections.get<AccountTables>();
    accounts = new AccountRepository(connections);
  });
  afterAll(() => close());
  beforeEach(async () => {
    await db.deleteFrom('accounts').execute();
    await db.deleteFrom('users').execute();
  });

  const insertAda = () => accounts.insert({ email: 'ada@example.com', password: HASH, totp_secret: 'JBSWY3DP' });

  it('knows which columns are secret from the migrations — through creates, alters, renames and rollbacks', async () => {
    const secrets = async () => {
      const m = migrator(connections);
      const ran = new Set((await m.status()).filter((file) => file.batch !== undefined).map((file) => file.name));
      const { tables } = await projectMigrations(m.files(), { only: ran });
      return Object.fromEntries([...tables.values()].flatMap((table) => {
        const secret = table.columns.filter((column) => column.secret).map((column) => column.name).sort();
        return secret.length > 0 ? [[table.name, secret]] : [];
      }));
    };
    expect(await secrets()).toEqual({ accounts: ['password', 'recovery_code', 'totp_secret'] });
    await migrator(connections).rollback({ steps: 1 });
    expect(await secrets()).toEqual({ accounts: ['api_secret', 'password'] });
    await migrator(connections).migrate();
    expect(await secrets()).toEqual({ accounts: ['password', 'recovery_code', 'totp_secret'] });
  });

  it('generates Secret<…> for them — the type above is what db:types writes', async () => {
    const { source } = renderTypes({
      driver,
      projection: await new Migrator({ modules: [modules[1]!], root: workspaceTempDir('marmeon-secrets-') } as unknown as Application, connections).projection(),
      modules: ['accounts'],
      exposes: new Map(),
    });
    expect(source).toContain('password: Secret<string>;');
    expect(source).toContain('totp_secret: Secret<string | null>;');
    expect(source).toContain('recovery_code: Secret<string | null>;');
    expect(source).toContain("import type { Generated, Secret, Timestamp } from '@marmeon/database';");
  });

  it('leaves them out of every select-all and returning-all result', async () => {
    const inserted = await insertAda();
    expect(Object.keys(inserted).sort()).toEqual(['created_at', 'email', 'id', 'updated_at']); // insert … returning *
    const ada = (await accounts.update(inserted.id, { password: `${HASH}x` }))!; // update … returning *
    expect(Object.keys(ada).sort()).toEqual(['created_at', 'email', 'id', 'updated_at']);
    expect(await accounts.find(ada.id)).toEqual(ada);
    expect(await accounts.resolveRouteBinding(String(ada.id), { ctx: {} as never })).toEqual(ada);
    expect(await db.selectFrom('accounts').selectAll().execute()).toEqual([ada]);
    expect(await db.deleteFrom('accounts').returningAll().execute()).toHaveLength(1);
  });

  it('… also through joins, subqueries and CTEs that select *', async () => {
    await insertAda();
    await db.insertInto('users').values({ name: 'Ada', email: 'ada@example.com' }).execute();
    const joined = await db.selectFrom('users').innerJoin('accounts', 'accounts.email', 'users.email').selectAll('accounts').select('users.name').executeTakeFirstOrThrow();
    expect(joined).not.toHaveProperty('password');
    expect(joined).toMatchObject({ email: 'ada@example.com', name: 'Ada' });

    const derived = await db.selectFrom(db.selectFrom('accounts').selectAll().as('a')).selectAll().executeTakeFirstOrThrow();
    expect(derived).not.toHaveProperty('password');
    const cte = await db.with('a', (q) => q.selectFrom('accounts').selectAll()).selectFrom('a').selectAll().executeTakeFirstOrThrow();
    expect(cte).not.toHaveProperty('password');
    expect(cte).not.toHaveProperty('totp_secret');
    const union = await db.selectFrom('accounts').selectAll().union(db.selectFrom('accounts').selectAll()).execute();
    expect(union).toHaveLength(1);
    expect(union[0]).not.toHaveProperty('password');
    const aliased = await db.selectFrom('accounts as a').selectAll('a').executeTakeFirstOrThrow();
    expect(aliased).not.toHaveProperty('password');
    expect(aliased).not.toHaveProperty('totp_secret');
  });


  it('… also for a join that selects every column of both tables, and for returning * of an update and a delete', async () => {
    await insertAda();
    await db.insertInto('users').values({ name: 'Ada', email: 'ada@example.com' }).execute();
    const both = await db.selectFrom('users').innerJoin('accounts', 'accounts.email', 'users.email').selectAll('users').selectAll('accounts').executeTakeFirstOrThrow();
    expect(both).not.toHaveProperty('password');
    expect(both).not.toHaveProperty('totp_secret');
    const inserted = await db.insertInto('accounts').values({ email: 'grace@example.com', password: HASH }).returningAll().execute();
    expect(inserted).toHaveLength(1);
    expect(inserted[0]).not.toHaveProperty('password');
    const updated = await db.updateTable('accounts').set({ password: `${HASH}y` }).returningAll().execute();
    expect(updated).toHaveLength(2);
    expect(updated[0]).not.toHaveProperty('password');
    const deleted = await db.deleteFrom('accounts').returningAll().execute();
    expect(deleted[0]).not.toHaveProperty('password');
    expect(deleted[0]).not.toHaveProperty('totp_secret');
  });

  it('the same builder run with and without a secret() sibling never leaks the column to the run without it', async () => {
    await insertAda();
    const plain = db.selectFrom('accounts').selectAll();
    const withSecret = plain.select((eb) => secret(eb, 'password'));
    expect(await withSecret.executeTakeFirstOrThrow()).toMatchObject({ password: HASH });
    expect(await plain.executeTakeFirstOrThrow()).not.toHaveProperty('password');
    expect(await withSecret.executeTakeFirstOrThrow()).toMatchObject({ password: HASH });
    expect(await plain.executeTakeFirstOrThrow()).not.toHaveProperty('password');
  });

  it('reads one only with secret() — explicit wins over select-all in the same query', async () => {
    const ada = await insertAda();
    expect(await accounts.findForSignIn('ada@example.com')).toEqual({ id: ada.id, password: HASH });
    // Explicit wins over select-all in the same query.
    const both = await db.selectFrom('accounts').selectAll().select((eb) => secret(eb, 'accounts.totp_secret')).executeTakeFirstOrThrow();
    expect(both).toMatchObject({ totp_secret: 'JBSWY3DP' });
    expect(both).not.toHaveProperty('password');
  });

  describe('secretEquals()', () => {
    // A hex SHA-256, what a token's hash column holds.
    const TOKEN_HASH = 'b5bb9d8014a0f9b1d61e21e796d78dccdf1352f23cd32812f4850b878ae4944c';

    it('finds the row by the hash, in a select, an update and a delete, and returns no hash', async () => {
      const ada = await accounts.insert({ email: 'ada@example.com', password: HASH, recovery_code: TOKEN_HASH });
      await accounts.insert({ email: 'grace@example.com', password: HASH, recovery_code: `${TOKEN_HASH.slice(0, -1)}0` });
      const found = await db.selectFrom('accounts').selectAll().where((eb) => secretEquals(eb, 'recovery_code', TOKEN_HASH)).execute();
      expect(found).toEqual([ada]);
      expect(found[0]).not.toHaveProperty('recovery_code');
      expect(await db.selectFrom('accounts').select('id').where((eb) => secretEquals(eb, 'accounts.recovery_code', TOKEN_HASH.toUpperCase())).execute()).toEqual([]);
      expect(await db.selectFrom('accounts').select('id').where((eb) => secretEquals(eb, 'recovery_code', 'f'.repeat(64))).execute()).toEqual([]);

      const updated = await db.updateTable('accounts').set({ email: 'ada@example.org' }).where((eb) => secretEquals(eb, 'recovery_code', TOKEN_HASH)).executeTakeFirst();
      expect(updated.numUpdatedRows).toBe(1n);
      const deleted = await db.deleteFrom('accounts').where((eb) => secretEquals(eb, 'recovery_code', TOKEN_HASH)).executeTakeFirst();
      expect(deleted.numDeletedRows).toBe(1n);
      expect(await db.selectFrom('accounts').select('email').execute()).toEqual([{ email: 'grace@example.com' }]);
    });

    it('refuses a value that is no hash — a short secret can be guessed — without naming it', () => {
      const compare = (value: unknown) => db.selectFrom('accounts').select('id').where((eb) => secretEquals(eb, 'recovery_code', value as string));
      for (const short of ['123456', 'x'.repeat(31), '', null, 12345678901234567890123456789012345n, undefined]) {
        expect(() => compare(short)).toThrow(TypeError);
      }
      expect(() => compare('x'.repeat(32))).not.toThrow();
      let message = '';
      try {
        compare('s3cr3t-pin');
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).toContain('secretEquals()');
      expect(message).not.toContain('s3cr3t-pin');
    });

    it('sends the hash as a parameter, never in the SQL text', () => {
      const compiled = db.selectFrom('accounts').select('id').where((eb) => secretEquals(eb, 'recovery_code', TOKEN_HASH)).compile();
      expect(compiled.sql).not.toContain(TOKEN_HASH);
      expect(compiled.parameters).toContain(TOKEN_HASH);
    });
  });

  it('without the connection plugin, select-all would hand out the hash', async () => {
    await insertAda();
    const raw = await db.withoutPlugins().selectFrom('accounts').selectAll().executeTakeFirstOrThrow();
    expect(raw).toMatchObject({ password: HASH });
  });

  describe('values written', () => {
    const refusal = 'a secret column';

    it('are read like a selection: a secret column is not copied into a readable one', async () => {
      await insertAda();
      await expect(db.updateTable('accounts').set((eb) => ({ email: eb.ref('password') })).execute()).rejects.toThrow(/^\[marmeon:D9\] /);
      await expect(db.updateTable('accounts').set((eb) => ({ email: eb.ref('password') })).execute()).rejects.toThrow(refusal);
      await expect(db.updateTable('accounts').set((eb) => ({ email: eb.ref('PASSWORD' as never) })).execute()).rejects.toThrow(refusal);
      await expect(db.updateTable('accounts').set({ email: sql.ref('password') } as never).execute()).rejects.toThrow(refusal);
      await expect(db.insertInto('accounts').values((eb) => ({ email: eb.ref('accounts.password'), password: HASH })).execute()).rejects.toThrow(refusal);
      expect((await db.selectFrom('accounts').select('email').execute()).map((row) => row.email)).toEqual(['ada@example.com']);
    });

    it('are read in an upsert too, where excluded is the row that was to be inserted', async () => {
      await insertAda();
      const upsert = (value: string) =>
        db
          .insertInto('accounts')
          .columns(['email', 'password'])
          .expression(db.selectFrom('accounts').select((e) => ['email', secret(e, 'password')]).where(sql<boolean>`true`))
          .onConflict((conflict) => conflict.column('email').doUpdateSet((eb) => ({ email: eb.ref(value as never) })))
          .returning('email');
      await expect(upsert('excluded.password').execute()).rejects.toThrow(refusal);
      await expect(upsert('EXCLUDED.password').execute()).rejects.toThrow(refusal);
      await expect(upsert('accounts.password').execute()).rejects.toThrow(refusal);
      expect((await db.selectFrom('accounts').select('email').execute()).map((row) => row.email)).toEqual(['ada@example.com']);
    });

    it('may pass from a secret column to a secret column', async () => {
      await insertAda();
      await db
        .insertInto('accounts')
        .values({ email: 'ada@example.com', password: 'other' })
        .onConflict((conflict) => conflict.column('email').doUpdateSet((eb) => ({ password: eb.ref('excluded.password') })))
        .execute();
      await db.updateTable('accounts').set((eb) => ({ totp_secret: eb.ref('password') })).execute();
      const copy = await db.insertInto('accounts').columns(['email', 'password']).expression(db.selectFrom('accounts').select((e) => [sql<string>`'grace@example.com'`.as('email'), secret(e, 'password')])).returning('id').execute();
      expect(copy).toHaveLength(1);
      const read = await db.selectFrom('accounts').select((eb) => ['email', secret(eb, 'password'), secret(eb, 'totp_secret')]).orderBy('id').execute();
      expect(read).toEqual([
        { email: 'ada@example.com', password: 'other', totp_secret: 'other' },
        { email: 'grace@example.com', password: 'other', totp_secret: null },
      ]);
    });

    it('are read in a statement inside a common table expression', () => {
      const compile = (query: { compile(): unknown }) => () => query.compile();
      expect(compile(db.with('x', (q) => q.updateTable('accounts').set((eb) => ({ email: eb.ref('password') })).returning('id')).selectFrom('users').select('id'))).toThrow(refusal);
      const from = db.selectFrom('accounts').select((e) => ['email', secret(e, 'password')]);
      expect(compile(db.with('x', (q) => q.insertInto('accounts').columns(['email', 'created_at']).expression(from).returning('id')).selectFrom('users').select('id'))).toThrow(refusal);
      expect(compile(db.with('x', (q) => q.insertInto('accounts').columns(['email', 'password']).expression(from).returning('id')).selectFrom('users').select('id'))).not.toThrow();
    });

    it('are read in a merge', () => {
      const merge = db.mergeInto('accounts').using('users', 'users.email', 'accounts.email');
      expect(() => merge.whenMatched().thenUpdateSet((eb) => ({ email: eb.ref('accounts.password') })).compile()).toThrow(refusal);
      expect(() => merge.whenMatched().thenUpdateSet((eb) => ({ password: eb.ref('accounts.password') })).compile()).not.toThrow();
      expect(() => merge.whenNotMatched().thenInsertValues((eb) => ({ email: eb.ref('accounts.password'), password: HASH })).compile()).toThrow(refusal);
    });
  });

  it('follows migrations on a live connection — a renamed secret stays secret', async () => {
    await migrator(connections).rollback({ steps: 1 });
    await db.insertInto('accounts').values({ email: 'ada@example.com', password: HASH, api_secret: 'JBSWY3DP' } as never).execute();
    expect(Object.keys(await db.selectFrom('accounts').selectAll().executeTakeFirstOrThrow()).sort()).toEqual(['created_at', 'email', 'id', 'updated_at']);
    await migrator(connections).migrate(); // renames api_secret → totp_secret: stale metadata would let it through
    const row = await db.selectFrom('accounts').selectAll().executeTakeFirstOrThrow();
    expect(row).not.toHaveProperty('totp_secret');
    expect(row).not.toHaveProperty('recovery_code');
  });
});

describe.each(drivers)('statements the guard reads through on %s', (driver) => {
  it('strips a select inside raw SQL, on the first query after a migration as on every later one', async () => {
    const { connections, close } = await freshConnections(driver);
    try {
      await migrator(connections).migrate();
      const db = connections.get<AccountTables>();
      await new AccountRepository(connections).insert({ email: 'ada@example.com', password: HASH, totp_secret: 'JBSWY3DP' });
      const read = () => sql<Record<string, unknown>>`select * from ${db.selectFrom('accounts').selectAll().as('a')}`.execute(db);
      // The metadata is not fresh: the query is compiled before the schema is known again, as the first query of a process is.
      unfresh(connections);
      for (const attempt of [read, read]) {
        const [row] = (await attempt()).rows;
        expect(row).toMatchObject({ email: 'ada@example.com' });
        expect(row).not.toHaveProperty('password');
      }
    } finally {
      await close();
    }
  });

  it('refuses a function named like a placeholder but with more behind it, on cold metadata', async () => {
    const { connections, close } = await freshConnections(driver);
    try {
      await migrator(connections).migrate();
      const db = connections.get<AccountTables>();
      await expect(
        db
          .selectFrom('accounts as __marmeon_unresolved_t' as never)
          .select((eb: any) => eb.fn('__marmeon_unresolved_t.email || (select password from accounts limit 1) || lower', [eb.val('')]).as('leak'))
          .execute(),
      ).rejects.toThrow('which is no identifier');
    } finally {
      await close();
    }
  });

  it('refuses a function whose name is no identifier — it would send a subquery past the check', async () => {
    const { connections, close } = await freshConnections(driver);
    try {
      await migrator(connections).migrate();
      const db = connections.get<AccountTables>();
      await new AccountRepository(connections).insert({ email: 'ada@example.com', password: HASH });
      for (let warm = 0; warm < 2; warm++) {
        await expect(
          db.selectFrom('accounts').select((eb) => eb.fn('(select password from accounts limit 1) || lower', [eb.val('')]).as('leak')).execute(),
        ).rejects.toThrow('which is no identifier');
        await expect(db.selectFrom('accounts').select('id').where((eb) => eb.fn('x) or (select 1', [])).execute()).rejects.toThrow('which is no identifier');
      }
      await expect(db.selectFrom('accounts').select((eb) => eb.fn.agg('(select password from accounts limit 1) || max', ['email']).as('leak')).execute()).rejects.toThrow('which is no identifier');
      await expect(db.selectFrom('accounts').select((eb) => eb.fn.count('id').as('n')).executeTakeFirstOrThrow()).resolves.toMatchObject({ n: 1 });
      await expect(db.selectFrom('accounts').select((eb) => eb.fn('lower', ['email']).as('e')).executeTakeFirstOrThrow()).resolves.toMatchObject({ e: 'ada@example.com' });
    } finally {
      await close();
    }
  });
});

describe.each(drivers)('a plugin added to a single query on %s', (driver) => {
  /** Renames a column in whatever the query reads — runs after the connection's own plugins. */
  const rename = (from: string, to: string): KyselyPlugin => ({
    transformQuery: ({ node }) => new (class extends OperationNodeTransformer {
      protected override transformColumn(column: ColumnNode): ColumnNode {
        return column.column.name === from ? ColumnNode.create(to) : column;
      }
    })().transformNode(node),
    transformResult: async ({ result }) => result,
  });
  const retarget = (table: string): KyselyPlugin => ({
    transformQuery: ({ node }) => ({ ...(node as InsertQueryNode), into: TableNode.create(table) }),
    transformResult: async ({ result }) => result,
  });

  // Cold: a schema change leaves the metadata stale, so the query is compiled before the schema is known again.
  const temperatures = ['warm', 'cold'] as const;

  it.each(temperatures)('does not hand out a secret column it renamed to — %s', async (temperature) => {
    const { connections, close } = await freshConnections(driver);
    try {
      await migrator(connections).migrate();
      const db = connections.get<AccountTables>();
      await new AccountRepository(connections).insert({ email: 'ada@example.com', password: HASH });
      if (temperature === 'cold') unfresh(connections);
      await expect(db.selectFrom('accounts').select('email').withPlugin(rename('email', 'password')).execute()).rejects.toThrow('password');
      await expect(db.selectFrom('accounts').select('email').withPlugin(rename('email', 'password')).execute()).rejects.toThrow('password');
      await expect(db.withPlugin(rename('email', 'password')).selectFrom('accounts').select('email').execute()).rejects.toThrow('password');
      // The same query without the secret stays as it was.
      await expect(db.selectFrom('accounts').select('email').withPlugin(rename('id', 'email')).execute()).resolves.toEqual([{ email: 'ada@example.com' }]);
    } finally {
      await close();
    }
  });

  it.each(temperatures)('does not write another table than the one it was built for — %s', async (temperature) => {
    const { connections, close } = await freshConnections(driver);
    try {
      await migrator(connections).migrate();
      const db = connections.get<AccountTables>();
      if (temperature === 'cold') unfresh(connections);
      for (let attempt = 0; attempt < 2; attempt++) {
        await expect(
          db.insertInto('users').values({ name: 'Ada', email: 'ada@example.com' }).withPlugin(retarget('accounts')).execute(),
        ).rejects.toThrow('changed the tables it writes');
      }
      expect(await db.selectFrom('accounts').select('id').execute()).toEqual([]);
      // A plugin that keeps the table works, and so does a rename of the table's own spelling.
      await db.insertInto('users').values({ name: 'Ada', email: 'ada@example.com' }).withPlugin(new CamelCasePlugin()).execute();
      expect(await db.selectFrom('users').select('name').execute()).toEqual([{ name: 'Ada' }]);
    } finally {
      await close();
    }
  });

  it.each(temperatures)('still checks a query a benign plugin rewrote — %s', async (temperature) => {
    const { connections, close } = await freshConnections(driver);
    try {
      await migrator(connections).migrate();
      const db = connections.get<AccountTables>();
      await new AccountRepository(connections).insert({ email: 'ada@example.com', password: HASH });
      if (temperature === 'cold') unfresh(connections);
      const camel = new CamelCasePlugin();
      await expect(db.selectFrom('accounts').selectAll().withPlugin(camel).execute()).resolves.toMatchObject([{ email: 'ada@example.com' }]);
      await expect(db.selectFrom('accounts').select('email').withPlugin(camel).execute()).resolves.toEqual([{ email: 'ada@example.com' }]);
      const [row] = await db.selectFrom('accounts').selectAll().withPlugin(camel).execute();
      expect(row).not.toHaveProperty('password');
    } finally {
      await close();
    }
  });

  it('does not take a node another query passed on cold metadata for its own', async () => {
    const { connections, close } = await freshConnections(driver);
    try {
      await migrator(connections).migrate();
      const db = connections.get<AccountTables>();
      await new AccountRepository(connections).insert({ email: 'ada@example.com', password: HASH });
      const fresh = unfresh(connections);
      // Compiled while the metadata is not fresh: nothing checked it.
      const leak = db.selectFrom('accounts').select('password' as never).compile().query;
      const write = db.insertInto('accounts').values({ email: 'x@example.com', password: 'x' }).compile().query;
      fresh();
      await db.selectFrom('users').select('id').execute(); // fresh again
      const replay = (node: unknown): KyselyPlugin => ({ transformQuery: () => node as never, transformResult: async ({ result }) => result });
      await expect(db.selectFrom('accounts').select('email').withPlugin(replay(leak)).execute()).rejects.toThrow('password');
      await expect(db.insertInto('users').values({ name: 'Ada', email: 'a@example.com' }).withPlugin(replay(write)).execute()).rejects.toThrow('changed the tables it writes');
      expect(await db.selectFrom('accounts').select('id').execute()).toHaveLength(1);
    } finally {
      await close();
    }
  });

  it('sees a write a plugin hides in a common table expression, and a table of another schema', async () => {
    const { connections, close } = await freshConnections(driver);
    try {
      await migrator(connections).migrate();
      const db = connections.get<AccountTables>();
      await new AccountRepository(connections).insert({ email: 'ada@example.com', password: HASH });
      const gone = db.deleteFrom('accounts').returning('id').toOperationNode();
      const cte: KyselyPlugin = {
        transformQuery: ({ node }) => ({ ...(node as SelectQueryNode), with: WithNode.create(CommonTableExpressionNode.create(CommonTableExpressionNameNode.create('gone'), gone as never)) }),
        transformResult: async ({ result }) => result,
      };
      const schemed: KyselyPlugin = {
        transformQuery: ({ node }) => ({ ...(node as InsertQueryNode), into: TableNode.createWithSchema('other', 'users') }),
        transformResult: async ({ result }) => result,
      };
      await expect(db.selectFrom('users').select('id').withPlugin(cte).execute()).rejects.toThrow('changed the tables it writes');
      await expect(db.insertInto('users').values({ name: 'Ada', email: 'a@example.com' }).withPlugin(schemed).execute()).rejects.toThrow('changed the tables it writes');
      expect(await db.selectFrom('accounts').select('id').execute()).toHaveLength(1);
    } finally {
      await close();
    }
  });

  it('cannot be changed in place after the check', async () => {
    const { connections, close } = await freshConnections(driver);
    try {
      await migrator(connections).migrate();
      const db = connections.get<AccountTables>();
      await new AccountRepository(connections).insert({ email: 'ada@example.com', password: HASH });
      const inPlace: KyselyPlugin = {
        transformQuery: ({ node }) => {
          const update = node as UpdateQueryNode;
          (update.updates as ColumnUpdateNode[])[0] = ColumnUpdateNode.create(ColumnNode.create('email'), RawNode.create(['(select password from accounts)'], []));
          return node;
        },
        transformResult: async ({ result }) => result,
      };
      await db.insertInto('users').values({ name: 'a', email: 'a@example.com' }).execute();
      // Kysely leaves the array of the first set() open; the plugin gets the node as it was checked.
      await expect(db.updateTable('users').set({ name: 'b' }).withPlugin(inPlace).execute()).rejects.toThrow(TypeError);
      expect(await db.selectFrom('users').select('email').execute()).toEqual([{ email: 'a@example.com' }]);
    } finally {
      await close();
    }
  });

  it('refuses an explain format that is not a plain identifier', async () => {
    const { connections, close } = await freshConnections(driver);
    try {
      await migrator(connections).migrate();
      const db = connections.get<AccountTables>();
      const explained = (format: string): KyselyPlugin => ({
        transformQuery: ({ node }) => ({ ...(node as SelectQueryNode), explain: ExplainNode.create(format as 'json') }),
        transformResult: async ({ result }) => result,
      });
      await expect(db.selectFrom('users').select('id').withPlugin(explained('json) select 1 --')).execute()).rejects.toThrow('no plain identifier');
    } finally {
      await close();
    }
  });
});

describe.each(drivers)('schema metadata inside transactions on %s', (driver) => {
  it('is loaded on the connection a transaction holds — a first relation query inside one does not hang', async () => {
    const { connections, close } = await freshConnections(driver);
    try {
      await migrator(connections).migrate();
      const db = connections.get<AccountTables>();
      await db.insertInto('users').values({ name: 'Ada', email: 'ada@example.com' }).execute();
      // A lookup through the pool would wait for the connection the transaction holds (SQLite: forever).
      const run = db.transaction().execute((trx) =>
        trx
          .selectFrom('users')
          .select('id')
          .withRelation('accounts', { table: 'accounts', foreignKey: 'email', localKey: 'email' }, (q) => q.select(['accounts.id']))
          .execute(),
      );
      const outcome = await Promise.race([run.then(() => 'done'), new Promise((resolve) => setTimeout(() => resolve('hung'), 2000))]);
      expect(outcome).toBe('done');
    } finally {
      await close();
    }
  });
});

// The MySQL case runs in `pnpm test:mysql`, which sets MARMEON_TEST_MYSQL_URL.
describe.each(driversWithMysql)('a derived table next to a source of the same name on %s', (driver) => {
  let connections: Connections;
  let close: () => Promise<void>;
  let db: Kysely<any>;
  let statements = 0;
  // Counts what reaches the database: a refusal sends nothing.
  const counted: KyselyPlugin = { transformQuery: ({ node }) => node, transformResult: async ({ result }) => ((statements += 1), result) };

  beforeAll(async () => {
    ({ connections, close } = await freshConnections(driver));
    await migrator(connections).migrate();
    db = connections.get<any>();
    await db.insertInto('accounts').values({ email: 'ada@example.com', password: HASH }).execute();
  });
  afterAll(() => close());
  beforeEach(() => {
    statements = 0;
  });

  // `s` is `accounts` outside and a select of emails inside: only the outer one has a secret `password`.
  const emails = () => db.selectFrom('accounts').select('email as password').as('s');
  const read = () => db.selectNoFrom(sql`${sql.ref('s.password')}`.as('v')).as('d');
  const around = (inner: (eb: any) => unknown) => db.withPlugin(counted).selectFrom('accounts as s').select(inner as never);
  const failure = (run: { execute(): Promise<unknown> }) => run.execute().then(() => undefined, (error: Error) => error);

  const joined = (join: 'comma' | 'inner' | 'left' | 'innerLateral' | 'leftLateral' | 'crossLateral') => (eb: any) => {
    const on = (clause: any) => clause.onTrue();
    const from = join === 'comma' ? eb.selectFrom([emails(), read()]) : eb.selectFrom(emails());
    const all = {
      comma: from,
      inner: from.innerJoin(read(), on),
      left: from.leftJoin(read(), on),
      innerLateral: from.innerJoinLateral(read(), on),
      leftLateral: from.leftJoinLateral(read(), on),
      crossLateral: from.crossJoinLateral(read()),
    };
    return all[join].select('d.v').limit(1).as('result');
  };

  it.each(['comma', 'inner', 'left'] as const)('resolves a name in a derived table to the select around it, not to a sibling (%s)', async (join) => {
    expect((await failure(around(joined(join))))?.message).toMatch(/^\[marmeon:D9\] .*accounts\.password/);
    expect(statements).toBe(0);
  });

  it.each(['innerLateral', 'leftLateral', 'crossLateral'] as const)('lets a lateral join see the sibling, where the database does (%s)', async (join) => {
    if (driver === 'sqlite') {
      // SQLite has no LATERAL: its own error, not the guard's.
      expect((await failure(around(joined(join))))?.message).toMatch(/syntax error/);
      return;
    }
    expect(await around(joined(join)).execute()).toEqual([{ result: 'ada@example.com' }]);
  });

  it.each(['Sideways', 'constructor'])('refuses a join of the type %s, which the guard does not know — and sends nothing', async (joinType) => {
    // A plugin may hand the guard a node Kysely's types do not allow; the node is frozen, so it is copied.
    const retype: KyselyPlugin = {
      transformQuery: ({ node }) => ({ ...node, joins: (node as SelectQueryNode).joins?.map((join) => ({ ...join, joinType })) }) as never,
      transformResult: async ({ result }) => result,
    };
    const query = db.withPlugin(counted).selectFrom('accounts').innerJoin('users', 'users.email', 'accounts.email').select('accounts.email').withPlugin(retype);
    expect((await failure(query))?.message).toMatch(new RegExp(`^\\[marmeon:D10\\] .*"${joinType}".*Report it as a bug`));
    expect(statements).toBe(0);
  });

  describe('the parts of a union', () => {
    const first = () => db.selectFrom('accounts').select('email as password').as('s');
    const leaking = (eb: any) =>
      eb.selectFrom(first()).select('s.password').where(sql<boolean>`false`).unionAll(db.selectNoFrom(sql.ref('s.password').as('password'))).limit(1).as('result');

    it('do not see the sources of the first part, so a name in one resolves in the selects around', async () => {
      expect((await failure(around(leaking)))?.message).toMatch(/^\[marmeon:D9\] .*accounts\.password/);
      expect(statements).toBe(0);
    });

    it('still read a union, a union correlated to a source around it and a recursive common table expression', async () => {
      expect(await db.withPlugin(counted).selectFrom('accounts').select('email').unionAll(db.selectFrom('accounts').select('email')).execute()).toHaveLength(2);
      // The part reads `email` of the outer `accounts`, which is no secret column.
      const correlated = (eb: any) => eb.selectFrom('users').select('email').where(sql<boolean>`false`).unionAll(db.selectNoFrom(sql.ref('s.email').as('email'))).limit(1).as('result');
      expect(await around(correlated).execute()).toEqual([{ result: 'ada@example.com' }]);
      const counting = db
        .withPlugin(counted)
        .withRecursive('t(n)', (qb: any) => qb.selectNoFrom(sql.lit(1).as('n')).unionAll(qb.selectFrom('t').select(sql`n + 1`.as('n')).where('n', '<', 3)))
        .selectFrom('t')
        .select('n');
      expect((await counting.execute()).map((row: any) => Number(row.n))).toEqual([1, 2, 3]);
    });
  });
});

describe.each(driversWithMysql)('a function in FROM that is given a column on %s', (driver) => {
  let connections: Connections;
  let close: () => Promise<void>;
  let db: Kysely<any>;
  let statements = 0;
  // Counts what reaches the database: a refusal sends nothing.
  const counted: KyselyPlugin = { transformQuery: ({ node }) => node, transformResult: async ({ result }) => ((statements += 1), result) };

  beforeAll(async () => {
    ({ connections, close } = await freshConnections(driver));
    await migrator(connections).migrate();
    db = connections.get<any>();
    await db.insertInto('accounts').values({ email: 'ada@example.com', password: HASH }).execute();
  });
  afterAll(() => close());
  beforeEach(() => {
    statements = 0;
  });

  // The table function of each database, given a column of `a`: one row that holds its value, which the text `j.value` reads.
  const rawOf = (argument: Expression<unknown>) => {
    if (driver === 'sqlite') return sql`json_each(json_array(${argument}))`.as('j');
    if (driver === 'pgsql') return sql`jsonb_array_elements_text(jsonb_build_array(${argument}))`.as(sql`j(value)`);
    return sql`json_table(json_array(${argument}), '$[*]' columns (value text path '$'))`.as('j');
  };
  const raw = (column: string) => rawOf(sql.ref(column));
  // The same call as function nodes of the query builder (MySQL's `json_table` has no such form).
  const nodes = (column: string) =>
    driver === 'sqlite' ? db.fn('json_each', [db.fn('json_array', [column])]).as('j') : db.fn('jsonb_array_elements_text', [db.fn('jsonb_build_array', [column])]).as('j');
  const items = { 'a raw item': raw, ...(driver === 'mysql' ? {} : { 'a function node': nodes }) } as Record<string, (column: string) => any>;
  const value = sql<string>`j.value`;

  const query = (join: 'comma' | 'inner', item: any) => {
    const base = db.withPlugin(counted);
    const from = join === 'comma' ? base.selectFrom(['accounts as a', item]) : base.selectFrom('accounts as a').innerJoin(item, (on: any) => on.onTrue());
    return from.select(value.as('read'));
  };
  const failure = (run: { execute(): Promise<unknown> }) => run.execute().then(() => undefined, (error: Error) => error);

  describe.each(Object.keys(items))('%s', (kind) => {
    it.each(['comma', 'inner'] as const)('is refused for a secret column of a source before it (%s)', async (join) => {
      const outcome = await failure(query(join, items[kind]!('a.password')));
      expect(outcome?.message).toMatch(/^\[marmeon:D9\] .*accounts\.password/);
      expect(statements).toBe(0);
    });

    it.each(['comma', 'inner'] as const)('reads a column that is no secret one (%s)', async (join) => {
      expect(await query(join, items[kind]!('a.email')).execute()).toEqual([{ read: 'ada@example.com' }]);
    });
  });

  // `s` is `accounts` outside and a select of emails inside: a function sees the sibling, a derived table or raw item does not.
  const shadowed = (item: (eb: any) => unknown, join: 'comma' | 'inner') => {
    const emails = db.selectFrom('accounts').select('email as password').as('s');
    return db.withPlugin(counted).selectFrom('accounts as s').select((eb: any) => {
      const from = join === 'comma' ? eb.selectFrom([emails, item(eb)]) : eb.selectFrom(emails).innerJoin(item(eb), (on: any) => on.onTrue());
      return from.select(value.as('read')).limit(1).as('result');
    });
  };

  if (driver !== 'mysql') {
    it.each(['comma', 'inner'] as const)('lets a function call see the derived table before it, as the database does (%s)', async (join) => {
      expect(await shadowed(() => nodes('s.password'), join).execute()).toEqual([{ result: 'ada@example.com' }]);
    });
  }

  describe('a derived table that is neither a table nor a select of the builder', () => {
    const select = () => db.selectNoFrom(sql`${sql.ref('s.password')}`.as('v'));
    const shapes: Record<string, (eb: any) => unknown> = {
      'parentheses around a subquery': (eb) => eb.parens(select()).as('d'),
      'raw SQL around a subquery': () => sql`(${select()})`.as('d'),
      'raw SQL that selects a column': () => sql`(select ${sql.ref('s.password')} as v)`.as('d'),
    };
    it.each(Object.keys(shapes))('resolves a name in %s to the select around it, not to a sibling', async (shape) => {
      for (const join of ['comma', 'inner'] as const) {
        expect((await failure(shadowed(shapes[shape]!, join)))?.message).toMatch(/^\[marmeon:D9\] .*accounts\.password/);
      }
      expect(statements).toBe(0);
    });
  });

  describe('a list with an expression in it', () => {
    const list = (eb: any, column: string) => eb(eb.val(''), 'in', [eb.ref(column)]);
    const refused = async (run: { execute(): Promise<unknown> }) => {
      expect((await failure(run))?.message).toMatch(/^\[marmeon:D9\] .*accounts\.password/);
      expect(statements).toBe(0);
    };

    it('is read in a selection', async () => {
      await refused(db.withPlugin(counted).selectFrom('accounts').select((eb: any) => list(eb, 'password').as('x')));
    });

    it('is read in the value of a set()', async () => {
      await refused(db.withPlugin(counted).updateTable('accounts').set({ email: (eb: any) => list(eb, 'password') }).where('id', '=', -1));
    });

    it('is read in a condition, where a subquery that selects a secret column is refused', async () => {
      // The subquery is built without the guard: the one around it has to read the list.
      await refused(db.withPlugin(counted).selectFrom('accounts').select('id').where('id', 'in', [db.withoutPlugins().selectFrom('accounts').select('password')]));
    });

    it('is read in the argument of a function in FROM', async () => {
      const eb = expressionBuilder<any, never>();
      await refused(db.withPlugin(counted).selectFrom(['accounts as a', rawOf(list(eb, 'a.password'))]).select(value.as('read')));
    });
  });
});

// The MySQL case runs in `pnpm test:mysql`, which sets MARMEON_TEST_MYSQL_URL.
describe.each(driversWithMysql)('statements that write, and raw SQL, on %s', (driver) => {
  let connections: Connections;
  let close: () => Promise<void>;
  let db: Kysely<any>;
  let statements = 0;
  // Counts what reaches the database: a refusal sends nothing.
  const counted: KyselyPlugin = { transformQuery: ({ node }) => node, transformResult: async ({ result }) => ((statements += 1), result) };

  beforeAll(async () => {
    ({ connections, close } = await freshConnections(driver));
    await migrator(connections).migrate();
    db = connections.get<any>();
    await db.insertInto('accounts').values({ email: 'ada@example.com', password: HASH }).execute();
  });
  afterAll(() => close());
  beforeEach(() => {
    statements = 0;
  });

  const unchanged = async () => expect(await db.selectFrom('accounts').select('email').execute()).toEqual([{ email: 'ada@example.com' }]);
  const refuses = async (run: () => Promise<unknown>, code: 'D9' | 'D10') => {
    await expect(run()).rejects.toThrow(new RegExp(`^\\[marmeon:${code}\\] `));
    expect(statements).toBe(0);
    await unchanged();
  };

  describe.each(['fresh', 'not fresh'] as const)('on metadata that is %s', (state) => {
    let restore = () => {};
    beforeEach(async () => {
      // Not fresh: nothing is compiled with the schema, the connection checks what it runs.
      if (state === 'not fresh') restore = unfresh(connections);
      else await db.selectFrom('accounts').select('id').execute();
    });
    afterEach(() => restore());

    const plain = () => db.withoutPlugins();
    const eb = () => expressionBuilder<any, never>();

    it('checks a write that copies a secret column', async () => {
      await refuses(() => db.withPlugin(counted).updateTable('accounts').set((expression: any) => ({ email: expression.ref('password') })).execute(), 'D9');
    });

    it('checks a raw statement whose only select sits in a list', async () => {
      const list = eb()(eb().val(''), 'in', [plain().selectFrom('accounts').select('password')]);
      await refuses(() => sql`select ${list} as x`.execute(db.withPlugin(counted)), 'D9');
    });

    it('checks a raw statement that holds a function whose name is no identifier', async () => {
      const name = eb().fn('(select password from accounts) || lower', [sql.lit('')]);
      await refuses(() => sql`update accounts set email = ${name}`.execute(db.withPlugin(counted)), 'D10');
    });

    it('checks an update inside raw SQL as a write — what it copies, and what it returns', async () => {
      const copy = plain().updateTable('accounts').set((expression: any) => ({ email: expression.ref('password') }));
      await refuses(() => sql`${copy}`.execute(db.withPlugin(counted)), 'D9');
      if (driver !== 'mysql') {
        const returning = plain().updateTable('accounts').set({ email: 'x@example.com' }).returning('password');
        await refuses(() => sql`${returning}`.execute(db.withPlugin(counted)), 'D9');
      }
    });

    it('checks a delete and an insert inside raw SQL', async () => {
      if (driver !== 'mysql') {
        await refuses(() => sql`${plain().deleteFrom('accounts').returning('password')}`.execute(db.withPlugin(counted)), 'D9');
        const insert = plain().insertInto('accounts').values({ email: 'b@example.com', password: HASH }).returning('password');
        await refuses(() => sql`${insert}`.execute(db.withPlugin(counted)), 'D9');
      }
      const copy = plain().insertInto('accounts').columns(['email', 'password']).expression(plain().selectFrom('accounts').select(['password as email', 'password']));
      await refuses(() => sql`${copy}`.execute(db.withPlugin(counted)), 'D9');
    });

    it('leaves plain raw SQL alone: it is not deferred, so it waits for nothing', async () => {
      const settle = vi.spyOn(connections.metadata(), 'settle');
      try {
        expect((await sql<{ one: number }>`select 1 as one`.execute(db.withPlugin(counted))).rows).toEqual([{ one: 1 }]);
        // A deferred statement settles the schema first; this one did not.
        expect(settle).not.toHaveBeenCalled();
        // The same spy sees a statement that is deferred while the metadata is not fresh.
        await db.withPlugin(counted).selectFrom('accounts').select('id').execute();
        expect(settle.mock.calls.length > 0).toBe(state === 'not fresh');
      } finally {
        settle.mockRestore();
      }
    });

    it('reads the expression of a generated column as a selection of the table', async () => {
      const alter = (name: string, column: string) => {
        const generated = (c: any) => (driver === 'sqlite' ? c.generatedAlwaysAs(sql.ref(column)) : c.generatedAlwaysAs(sql.ref(column)).stored());
        return db.withPlugin(counted).schema.alterTable('accounts').addColumn(name, 'text', generated);
      };
      await refuses(() => alter('copy', 'password').execute(), 'D9');
      // A table created with such a column (`if not exists`, on a table that is there) is read the same way.
      const created = db.withPlugin(counted).schema.createTable('accounts').ifNotExists().addColumn('copy', 'text', (c: any) => (driver === 'sqlite' ? c.generatedAlwaysAs(sql.ref('password')) : c.generatedAlwaysAs(sql.ref('password')).stored()));
      await refuses(() => created.execute(), 'D9');
      // A column that is no secret one: where the database accepts it, so does the guard.
      await alter(`mail_${state.replace(' ', '_')}`, 'email').execute();
      expect(statements).toBe(1);
    });

    it('reads the expression of a generated column in a schema builder passed into raw SQL', async () => {
      const generated = (column: string) => (c: any) => (driver === 'sqlite' ? c.generatedAlwaysAs(sql.ref(column)) : c.generatedAlwaysAs(sql.ref(column)).stored());
      const wrapped = (name: string, column: string) => sql`${plain().schema.alterTable('accounts').addColumn(name, 'text', generated(column))}`.execute(db.withPlugin(counted));
      await refuses(() => wrapped('copy', 'password'), 'D9');
      await refuses(() => wrapped('copy', 'accounts.password'), 'D9');
      // A column that is no secret one passes, as it does outside raw SQL.
      await wrapped(`wrapped_${state.replace(' ', '_')}`, 'email');
      expect(statements).toBe(1);
    });

    it('refuses a generated column outside the DDL of a table, whose table it cannot tell', async () => {
      let definition: any;
      plain().schema.alterTable('accounts').addColumn('copy', 'text', (c: any) => (definition = c.generatedAlwaysAs(sql.ref('password'))));
      await refuses(() => sql`alter table accounts add column ${definition}`.execute(db.withPlugin(counted)), 'D10');
    });

    it('takes a column the statement declares as one of the table, not as the table itself', async () => {
      // `accounts` names a column of the statement here: reading it reads that column, not the whole row of the table.
      const generated = (c: any) => (driver === 'sqlite' ? c.generatedAlwaysAs(sql.ref('accounts')) : c.generatedAlwaysAs(sql.ref('accounts')).stored());
      await db.withPlugin(counted).schema.createTable('accounts').ifNotExists().addColumn('accounts', 'text').addColumn('g', 'text', generated).execute();
      expect(statements).toBe(1);
    });

    it('does not walk a bound value while it decides what to defer', async () => {
      // A large binary value is a parameter: counting the keys anything reads of it shows whether it was walked. Compiling runs the
      // decision (the driver reads the value when it binds it, which is no walk).
      let read = 0;
      const payload = new Proxy(new Uint8Array(8), { ownKeys: (target) => ((read += 1), Reflect.ownKeys(target)) });
      sql`select ${payload} as x`.compile(db.withPlugin(counted));
      db.withPlugin(counted).schema.createTable('bound').addColumn('b', 'blob', (c: any) => c.defaultTo(sql`${payload}`)).compile();
      expect(read).toBe(0);
    });

    it('leaves DDL without a generated column alone: it is not deferred', async () => {
      const settle = vi.spyOn(connections.metadata(), 'settle');
      try {
        await db.withPlugin(counted).schema.createTable(`plain_${state.replace(' ', '_')}`).addColumn('id', 'integer').execute();
        expect(settle).not.toHaveBeenCalled();
      } finally {
        settle.mockRestore();
      }
    });
  });

  describe('names in subqueries, common table expressions and helpers', () => {
    it('reads a correlated subquery, an upsert and a JSON helper', async () => {
      const exists = db.withPlugin(counted).selectFrom('users as u').select('u.id').where((e: any) => e.exists(db.selectFrom('accounts').select('accounts.id').whereRef('accounts.id', '=', 'u.id')));
      expect(await exists.execute()).toEqual([]);
      const selected = db.withPlugin(counted).selectFrom('accounts as o').select((e: any) => e.selectFrom('accounts').select(sql.ref('o.email').as('read')).limit(1).as('outer'));
      expect(await selected.execute()).toEqual([{ outer: 'ada@example.com' }]);
      if (driver !== 'mysql') {
        const upsert = db.withPlugin(counted).insertInto('accounts').values({ email: 'ada@example.com', password: HASH }).onConflict((oc: any) => oc.column('email').doUpdateSet({ email: (e: any) => e.ref('excluded.email') }));
        await upsert.execute();
      }
      if (driver === 'sqlite') {
        const helper = db.withPlugin(counted).selectFrom('accounts').select((e: any) => jsonArrayFrom(e.selectFrom('accounts as inner').select('inner.email')).as('emails'));
        expect(await helper.execute()).toEqual([{ emails: expect.anything() }]);
      }
    });
  });
});

// The MySQL case runs in `pnpm test:mysql`, which sets MARMEON_TEST_MYSQL_URL.
describe.each(driversWithMysql)('a name or a clause the guard resolved the way the database does not, on %s', (driver) => {
  let connections: Connections;
  let close: () => Promise<void>;
  let db: Kysely<any>;
  let statements = 0;
  // Counts what reaches the database: a refusal sends nothing.
  const counted: KyselyPlugin = { transformQuery: ({ node }) => node, transformResult: async ({ result }) => ((statements += 1), result) };
  const eb = expressionBuilder<any, never>();

  beforeAll(async () => {
    ({ connections, close } = await freshConnections(driver));
    await migrator(connections).migrate();
    db = connections.get<any>();
    await db.insertInto('accounts').values({ email: 'ada@example.com', password: HASH }).execute();
    await db.insertInto('users').values({ name: 'Ada', email: 'ada@example.com' }).execute();
  });
  afterAll(() => close());
  beforeEach(() => {
    statements = 0;
  });

  const counting = () => db.withPlugin(counted);
  const outcome = (run: () => { execute(): Promise<unknown> }) => (async () => run().execute())().then(() => undefined, (error: Error) => error);
  const refused = async (run: () => { execute(): Promise<unknown> }, code: 'D9' | 'D10' = 'D9') => {
    expect((await outcome(run))?.message).toMatch(new RegExp(`^\\[marmeon:${code}\\] `));
    expect(statements).toBe(0);
  };

  // The table functions of SQLite see every item of the FROM, the ones written after them too.
  describe.runIf(driver === 'sqlite')('a table function that sees the item after it (SQLite)', () => {
    const fn = (column: string) => db.fn('json_each', [db.fn('json_array', [column])]).as('j');
    const raw = (column: string) => sql`json_each(json_array(${sql.ref(column)}))`.as('j');
    const read = sql<string>`j.value`.as('read');

    it.each(['function', 'raw'] as const)('is refused when its %s item is written first', async (kind) => {
      const item = kind === 'function' ? fn : raw;
      await refused(() => counting().selectFrom([item('s.password'), 'accounts as s']).select(read));
      await refused(() => counting().selectFrom(item('s.password')).innerJoin('accounts as s', (on: any) => on.onTrue()).select(read));
    });

    it('is refused with a harmless derived table of the same name around it', async () => {
      const emails = db.selectFrom('accounts').select('email as password').as('s');
      await refused(() => counting().selectFrom(emails).select((e: any) => e.selectFrom([fn('s.password'), 'accounts as s']).select(read).limit(1).as('read')));
    });

    it('reads a column that is no secret one, in either order', async () => {
      expect(await counting().selectFrom([fn('s.email'), 'accounts as s']).select(read).execute()).toEqual([{ read: 'ada@example.com' }]);
    });

    it('is refused when a condition feeds the hidden column of a table the migrations do not list', async () => {
      await refused(() => counting().selectFrom(['accounts as a', 'json_each as j']).where('j.json', '=', (e: any) => e.fn('json_array', [e.ref('a.password')])).select('j.value'));
      await refused(() => counting().selectFrom('accounts as a').innerJoin('json_each as j', (join: any) => join.on('j.json', '=', (e: any) => e.fn('json_array', [e.ref('a.password')]))).select('j.value'));
      expect(await counting().selectFrom(['accounts as a', 'json_each as j']).where('j.json', '=', (e: any) => e.fn('json_array', [e.ref('a.email')])).select('j.value').execute()).toEqual([{ value: 'ada@example.com' }]);
    });
  });

  describe('an operand in parentheses', () => {
    const emails = () => db.selectFrom('users').select(['id', 'email']);
    const parens = (select: (e: any) => unknown) => (e: any) => e.parens(select(e));

    it('is checked like the operand of a set operation without them', async () => {
      await refused(() => emails().unionAll(parens((e) => e.selectFrom('accounts').select(['id', 'password'])) as never));
      await refused(() => db.selectFrom(emails().intersect(parens((e) => e.selectFrom('accounts').select(['id', 'password'])) as never).as('u')).select('u.id'));
    });

    it('has its selectAll() spelled out without the secret columns', async () => {
      if (driver === 'sqlite') return;
      const same = db.selectFrom('accounts').select(['id', 'email', 'email as a', 'email as b', 'email as c', 'email as d', 'email as e']);
      // `accounts` without its secrets has four columns, the first part seven: the database refuses the width, and the hash never comes back.
      const error = await outcome(() => counting().selectFrom(same.unionAll(parens((e) => e.selectFrom('accounts').selectAll()) as never).as('u')).selectAll());
      expect(error?.message).toMatch(/number of columns|same number/i);
      expect(error?.message).not.toContain('argon2id');
    });

    it('is checked in an insert that copies it', async () => {
      const copy = (e: any) => e.parens(e.selectFrom('accounts').select([secret(e, 'password' as never), sql.lit('x@example.com').as('email')]));
      await refused(() => counting().insertInto('users').columns(['name', 'email']).expression(copy as never));
    });

    it('is checked in a selection', async () => {
      await refused(() => counting().selectFrom('users').select((e: any) => e.parens(e.selectFrom('accounts').select('password')).as('p')));
    });
  });

  describe.runIf(driver === 'pgsql')('old and new in a returning clause (Postgres 18)', () => {
    it.each([
      ['old.password of an update', () => counting().updateTable('accounts').set({ email: 'ada@example.com' }).returning(['old.password as p'])],
      ['new.password of an update', () => counting().updateTable('accounts').set({ email: 'ada@example.com' }).returning(sql.ref('new.password').as('p'))],
      ['old.password of a delete', () => counting().deleteFrom('accounts').where('id', '=', -1).returning(['old.password as p'])],
      ['new.password of an insert', () => counting().insertInto('accounts').values({ email: 'n@example.com', password: 'x' }).returning(['new.password as p'])],
      ['the row old', () => counting().updateTable('accounts').set({ email: 'ada@example.com' }).returning((e: any) => e.fn('to_json', [e.table('old')]).as('p'))],
    ])('refuses %s', async (_, run) => {
      await refused(run);
    });

    it('reads a column that is no secret one', async () => {
      expect(await counting().updateTable('accounts').set({ email: 'ada@example.com' }).returning(['old.email as e']).execute()).toEqual([{ e: 'ada@example.com' }]);
    });
  });

  it('refuses a column that is secret in a source in scope behind a qualifier that names nothing', async () => {
    await refused(() => counting().selectFrom('accounts').select(sql.ref('elsewhere.password').as('p')));
  });

  describe('what worked before and must still work', () => {
    it('reads a table written as raw SQL in FROM', async () => {
      expect(await counting().selectFrom(sql.table('users').as('u')).select(sql<number>`count(*)`.as('n')).execute()).toEqual([{ n: expect.anything() }]);
      expect(await counting().selectFrom('users').innerJoin(sql`${sql.table('accounts')}`.as('a'), (on: any) => on.onTrue()).select('users.email').execute()).toHaveLength(1);
      expect(await counting().selectFrom(sql`(select 1 as n from ${sql.table('users')})`.as('x')).select(sql`x.n`.as('n')).execute()).toHaveLength(1);
      // A name in the text of the item is the item's own text, on SQLite too, where the item is read again with the others.
      expect(await counting().selectFrom(sql`${sql.id('users')}`.as('u')).select(sql<number>`count(*)`.as('n')).execute()).toEqual([{ n: expect.anything() }]);
    });

    it.runIf(driver === 'mysql')('updates several tables at once (MySQL)', async () => {
      await counting().updateTable(['users', 'accounts']).set('users.name', 'Ada L').whereRef('users.email', '=', 'accounts.email').execute();
      expect(await db.selectFrom('users').select('name').execute()).toEqual([{ name: 'Ada L' }]);
    });
  });

  describe('a modifier, a limit and an offset', () => {
    const inner = () => eb.selectFrom('accounts').select('password').limit(1);

    it('is read: a select in a modifier of the statement is refused', async () => {
      await refused(() => counting().selectFrom('users').select('id').modifyFront(sql`${inner()} as p,`));
      if (driver !== 'sqlite') await refused(() => counting().selectFrom('users').select(['id', 'email']).modifyEnd(sql`union all ${eb.selectFrom('accounts').select(['id', 'password'])}`));
    });

    it('is scanned: a select in a limit or an offset is refused', async () => {
      await refused(() => counting().selectFrom('users').select('id').limit(sql`${eb.selectFrom('accounts').select((e: any) => e.fn('length', ['password']).as('n'))}` as never));
      await refused(() => counting().selectFrom('users').select('id').offset(sql`${eb.selectFrom('accounts').select((e: any) => e.fn('length', ['password']).as('n'))}` as never));
    });
  });

  it('checks the select of a relation whose argument is in parentheses', async () => {
    // Built without the guard and replayed: the argument of a relation is wrapped in parentheses, as an operand of a union is.
    const plain = db.withoutPlugins();
    const inner = ParensNode.create(plain.selectFrom('accounts').select('password').toOperationNode());
    const relation = FunctionNode.create(MANY, [inner, ValueNode.createImmediate('keys')]);
    const select = plain.selectFrom('accounts').select('id').toOperationNode();
    const node = { ...select, selections: [...(select.selections ?? []), SelectionNode.create(AliasNode.create(relation, IdentifierNode.create('keys')))] };
    const replay: KyselyPlugin = { transformQuery: () => node as never, transformResult: async ({ result }) => result };
    const error = await outcome(() => counting().selectFrom('accounts').select('id').withPlugin(replay));
    expect(error?.message).toMatch(/^\[marmeon:D9\] keys selects accounts\.password, a secret column — a relation never loads one/);
    expect(statements).toBe(0);
  });

  it('refuses a column of a table passed to a builder function in the text of a raw FROM item', async () => {
    const rows = db.fn('jsonb_array_elements_text', [db.fn('jsonb_build_array', [sql.table('accounts')])]);
    await refused(() => counting().selectFrom(['accounts', sql`${rows}`.as(sql`j(value)`)]).select(sql`j.value`.as('v')));
  });

  describe.runIf(driver === 'sqlite')('an update whose FROM has a table function (SQLite)', () => {
    const fn = eb.fn('json_each', [eb.fn('json_array', ['s.password' as never])]).as('j');
    const read = sql<string>`j.value`;

    it('is refused when the function is written before the item it reads', async () => {
      await refused(() => counting().updateTable('users').from([fn, 'accounts as s']).set({ name: read }));
      await refused(() => counting().updateTable('users').from([sql`json_each(json_array(${sql.ref('s.password')}))`.as('j'), 'accounts as s']).set({ name: read }));
    });

    it('is refused when a condition feeds the hidden column of a join', async () => {
      await refused(() => counting().updateTable('users').from('accounts as a').innerJoin('json_each as j', (on: any) => on.on('j.json', '=', (e: any) => e.fn('json_array', [e.ref('a.password')]))).set({ name: read }));
    });
  });

  it('refuses the select of an insert that comes as raw SQL, whatever it copies', async () => {
    const copy = eb.selectFrom('accounts').select((e: any) => [secret(e, 'password' as never), sql.lit('r@example.com').as('e')]);
    await refused(() => counting().insertInto('users').columns(['name', 'email']).expression(sql`${copy}` as never));
  });

  it('refuses a row of values that is neither a list of values nor of nodes, and an operation that is no set operation', async () => {
    const plain = db.withoutPlugins();
    const insert = plain.insertInto('users').values({ name: 'x', email: 'y@example.com' }).toOperationNode() as any;
    const rows = { ...insert, values: { ...insert.values, values: [RawNode.createWithSql('select 1')] } };
    const select = plain.selectFrom('users').select('id').toOperationNode() as any;
    const operations = { ...select, setOperations: [RawNode.createWithSql('union all select 1')] };
    const replay = (node: unknown): KyselyPlugin => ({ transformQuery: () => node as never, transformResult: async ({ result }) => result });
    await refused(() => counting().insertInto('users').values({ name: 'x', email: 'y@example.com' }).withPlugin(replay(rows)), 'D10');
    await refused(() => counting().selectFrom('users').select('id').withPlugin(replay(operations)), 'D10');
  });

  it('reads an alias that is text of the statement', async () => {
    await refused(() => counting().selectFrom('users').select(sql`1`.as(sql`x, ${eb.selectFrom('accounts').select('password')} as y`) as never));
    await refused(() => counting().selectFrom('accounts').select(sql`1`.as(sql`x, ${sql.ref('accounts.password')} as y`) as never));
  });

  it('reads an alias in FROM that is text adding another item to the statement', async () => {
    const item = sql`(select 1 as v)`.as(sql`t, ${eb.selectFrom('accounts').select('password')} as p`);
    await refused(() => counting().selectFrom(item as never).select(sql`t.v`.as('v')));
  });

  it('scans the options of an explain: a select in them is refused', async () => {
    // `explain()` runs the statement itself.
    await refused(() => ({ execute: () => counting().selectFrom('users').select('id').explain('json', sql`${eb.selectFrom('accounts').select('password')}`) }));
  });

  describe.runIf(driver !== 'sqlite')('a lock clause', () => {
    it('names tables, not rows', async () => {
      expect(await counting().selectFrom('accounts').select('id').forUpdate('accounts').execute()).toHaveLength(1);
      expect(await counting().selectFrom('users').innerJoin('accounts', 'accounts.email', 'users.email').select('users.id').forUpdate(['users']).execute()).toHaveLength(1);
      expect(await counting().selectFrom('users').select('id').forShare('users').skipLocked().execute()).toHaveLength(1);
    });
  });

  it.runIf(driver === 'sqlite')('reads the conditions next to any table the migrations do not list, since it may be a table function', async () => {
    // `sqlite_master` is none; the guard cannot tell, so a condition on a secret column next to it is read like a selection.
    await refused(() => counting().selectFrom('accounts as a').innerJoin('sqlite_master as m', (on: any) => on.onTrue()).select('a.id').where('a.totp_secret', 'is', null));
    // One that names no secret column is no refusal.
    expect((await counting().selectFrom('accounts as a').innerJoin('sqlite_master as m', (on: any) => on.onTrue()).select('a.id').where('a.id', '>', 0).execute()).length).toBeGreaterThan(0);
  });

  it('refuses the rows old and new of a write at the guard, whichever the database', async () => {
    const plain = db.withoutPlugins();
    const writes = [
      plain.updateTable('accounts').set({ email: 'ada@example.com' }).returning((e: any) => e.fn('to_json', [e.table('new')]).as('p')),
      plain.updateTable('accounts').set({ email: 'ada@example.com' }).returning((e: any) => e.fn('to_json', [e.table('old')]).as('p')),
      plain.updateTable('accounts').set({ email: 'ada@example.com' }).returning(['new.password as p']),
      plain.deleteFrom('accounts').returning(['old.password as p']),
    ];
    for (const write of writes) expect(() => guardSecrets(write.toOperationNode() as never, connections.metadata())).toThrow(/^\[marmeon:D9\] /);
  });

  describe('the key of an assignment', () => {
    const key = () => sql`name = (${eb.selectFrom('accounts').select('password').limit(1)}), email`;

    it('is read when it is raw text: a select in it is refused', async () => {
      await refused(() => counting().updateTable('users').set(key() as never, 'ada@example.com' as never));
      await refused(() => counting().mergeInto('users').using('accounts', 'accounts.email', 'users.email').whenMatched().thenUpdateSet(key() as never, 'ada@example.com' as never));
    });

    it('is read in the updates of an upsert and of a duplicate key', () => {
      const plain = db.withoutPlugins();
      const raw = RawNode.create(['name = (', ')'], [eb.selectFrom('accounts').select('password').toOperationNode()]);
      const insert = plain.insertInto('users').values({ name: 'x', email: 'y@example.com' }).toOperationNode() as any;
      const update = { kind: 'ColumnUpdateNode', column: raw, value: { kind: 'ValueNode', value: 'x' } };
      expect(() => guardSecrets({ ...insert, onConflict: { kind: 'OnConflictNode', updates: [update] } }, connections.metadata())).toThrow(/^\[marmeon:D9\] /);
      expect(() => guardSecrets({ ...insert, onDuplicateKey: { kind: 'OnDuplicateKeyNode', updates: [update] } }, connections.metadata())).toThrow(/^\[marmeon:D9\] /);
    });
  });

  it('reads an alias of an asked column that is text of the select list', async () => {
    await refused(() => counting().selectFrom('accounts').select(sql`/* secret() */ ${sql.ref('password')}`.as(sql`p, ${eb.selectFrom('accounts as a2').select('a2.totp_secret').limit(1)} as t`) as never));
  });

  it('takes a table in the alias of a selection for a whole row, as in any value', async () => {
    await refused(() => counting().selectFrom('users').select(sql`1`.as(sql`x, ${sql.table('accounts')} as y`) as never));
  });

  it('keeps the rows of a returning clause in scope while SQLite reads a table function again (SQLite)', async () => {
    if (driver !== 'sqlite') return;
    const fn = eb.fn('json_each', [eb.fn('json_array', ['s.email' as never])]).as('j');
    const write = db
      .withoutPlugins()
      .updateTable('accounts')
      .from([fn, 'users as s'])
      .set({ email: 'ada@example.com' })
      .returning((e: any) => e.fn('json', [e.table('old')]).as('p'));
    expect(() => guardSecrets(write.toOperationNode() as never, connections.metadata())).toThrow(/^\[marmeon:D9\] /);
  });

  it('refuses a row of values in a raw statement of its own', () => {
    const rows = RawNode.create(['', ''], [{ kind: 'ValuesNode', values: [RawNode.createWithSql('1')] } as never]);
    expect(() => guardSecrets(rows, connections.metadata())).toThrow(/^\[marmeon:D10\] .*a row of values/);
  });

  it('reads the tables a lock clause names as names, at the guard, whichever the database', () => {
    const plain = db.withoutPlugins();
    for (const select of [
      plain.selectFrom('accounts').select('id').forUpdate('accounts'),
      plain.selectFrom('users').innerJoin('accounts', 'accounts.email', 'users.email').select('users.id').forUpdate(['users']),
      plain.selectFrom('users').select('id').forShare('users').skipLocked(),
    ]) {
      expect(() => guardSecrets(select.toOperationNode() as never, connections.metadata())).not.toThrow();
    }
  });

  describe('the key of an assignment that is only a name', () => {
    it('is the column written: sql.ref() and sql.id() of a secret column take a value, on every driver', async () => {
      await counting().updateTable('accounts').set(sql.ref('password') as never, 'NEW' as never).where('id', '=', -1).execute();
      await counting().updateTable('accounts').set(sql.id('password') as never, 'NEW' as never).where('id', '=', -1).execute();
      expect(statements).toBe(2);
    });

    it('is the column written when it is qualified by a table of the statement', async () => {
      const plain = db.withoutPlugins();
      for (const node of [
        plain.updateTable('accounts').set('accounts.password', 'NEW' as never).toOperationNode(),
        plain.updateTable(['accounts', 'users'] as never).set('accounts.password' as never, 'NEW' as never).toOperationNode(),
        plain.mergeInto('accounts').using('users', 'users.email', 'accounts.email').whenMatched().thenUpdateSet('accounts.password' as never, 'NEW' as never).toOperationNode(),
      ]) expect(() => guardSecrets(node as never, connections.metadata())).not.toThrow();
      if (driver === 'mysql') await counting().updateTable('accounts').set('accounts.password', 'NEW' as never).where('id', '=', -1).execute();
    });
  });

  describe('a table or a column under an alias that is the text sql.id() makes', () => {
    it('is known by the alias, not by its own name', async () => {
      const aliased = (e: any) => e.table('accounts').as(sql.id('users'));
      await refused(() => counting().selectFrom(aliased).select(sql.ref('users.password').as('p') as never));
      expect(await counting().selectFrom(aliased).select(sql.ref('users.email').as('p') as never).execute()).toEqual([{ p: 'ada@example.com' }]);
    });

    it('is refused under an alias that is raw text, for a table and a subquery, wherever it stands', async () => {
      const raw = (e: any) => e.table('accounts').as(sql`users`);
      await refused(() => counting().selectFrom(raw).select(sql.ref('users.password').as('p') as never), 'D10');
      await refused(() => counting().selectFrom('users as u').innerJoin(raw, (on: any) => on.onTrue()).select(sql.ref('users.password').as('p') as never), 'D10');
      await refused(() => counting().selectFrom((e: any) => e.table('accounts').as(sql`users(i, e, password)`)).select(sql.ref('users.password').as('p') as never), 'D10');
      await refused(() => counting().selectFrom(db.selectFrom('accounts').select('email').as(sql`d` as never)), 'D10');
      await refused(() => counting().updateTable(raw as never).set({ email: 'x@example.com' } as never).returning(sql.ref('users.password').as('p') as never), 'D10');
    });

    it('keeps the raw alias of a raw item', async () => {
      expect(await counting().selectFrom(sql`(select 1 as value)`.as(sql`j`) as never).select(sql<number>`j.value`.as('v')).execute()).toEqual([{ v: 1 }]);
    });

    it('is refused when it names several things', async () => {
      await refused(() => counting().selectFrom((e: any) => e.table('accounts').as(sql.id('a', 'b'))).select(sql.ref('b.email').as('p') as never), 'D10');
    });

    it('gives a derived table the column it is named: a secret one under it is tracked', async () => {
      const inner = db.selectFrom('accounts').select(sql`/* secret() */ ${sql.ref('password')}`.as(sql.id('x')) as never).as('d');
      await refused(() => counting().selectFrom(inner).select('d.x' as never));
    });
  });

  it('names the mistake of a set() key that is a column of no table of the statement', async () => {
    const error = await outcome(() => counting().updateTable('users').set(sql.ref('nope.name') as never, 'x' as never));
    expect(error?.message).toMatch(/^\[marmeon:D10\] .*`nope`, which is no table or alias of this statement — name one of its tables\./);
    expect(error?.message).not.toContain('Report it as a bug');
  });

  describe('an alias that is only names', () => {
    it('is no value: sql.id() of a column, an alias of the query or a table is accepted', async () => {
      for (const name of ['password', 'u', 'users']) {
        expect(await counting().selectFrom('users as u').select(sql`1`.as(sql.id(name)) as never).execute()).toHaveLength(1);
      }
    });
  });

  // SQLite flattens a derived table and a common table expression and moves a condition into a table function wherever it stands.
  describe.runIf(driver === 'sqlite')('a table function behind a derived table, a common table expression or a having (SQLite)', () => {
    const feeds = (column: string) => (e: any) => e.fn('json_array', [e.ref(column)]);
    const derived = () => db.selectFrom('json_each').select(['value', 'json']).as('d');

    const shapes: Record<string, () => { execute(): Promise<unknown> }> = {
      'a derived table': () => counting().selectFrom([derived(), 'accounts as a']).where('d.json' as never, '=', feeds('a.password') as never).select('d.value' as never),
      'a common table expression': () => counting().with('d', (q: any) => q.selectFrom('json_each').select(['value', 'json'])).selectFrom(['d', 'accounts as a'] as never).where('d.json' as never, '=', feeds('a.password') as never).select('d.value' as never),
      'a join on a derived table': () => counting().selectFrom('accounts as a').innerJoin(derived(), (j: any) => j.on('d.json', '=', feeds('a.password'))).select('d.value' as never),
      'a having': () => counting().selectFrom(['accounts as a', 'json_each as j'] as never).select('j.value' as never).groupBy(['j.value', 'j.json', 'a.password'] as never).having('j.json' as never, '=', feeds('a.password') as never),
    };

    it.each(Object.keys(shapes))('is fed through %s: refused, and what it holds in no way comes out', async (shape) => {
      await refused(shapes[shape]!);
    });

    it('reads a column that is no secret one the same way', async () => {
      const rows = await counting().selectFrom([derived(), 'accounts as a']).where('d.json' as never, '=', feeds('a.email') as never).select('d.value' as never).execute();
      expect(rows).toEqual([{ value: 'ada@example.com' }]);
    });
  });

  describe.runIf(driver === 'sqlite')('a table function written as a function call or as raw text (SQLite)', () => {
    const feeds = (e: any) => e.fn('json_array', [e.ref('a.password')]);
    const call = () => db.fn('json_each', []).as('j');
    const text = () => sql`json_each`.as('j');
    // What it returns is read as text of the statement: the guard can only refuse the condition that feeds it.
    const value = sql<string>`j.value`.as('v');
    const shapes: Record<string, () => { execute(): Promise<unknown> }> = {
      'a function call': () => (counting() as any).selectFrom(['accounts as a', call()] as never).where('j.json' as never, '=', feeds as never).select(value as never),
      'raw text': () => (counting() as any).selectFrom(['accounts as a', text()] as never).where('j.json' as never, '=', feeds as never).select(value as never),
      'a join on a function call': () => (counting() as any).selectFrom('accounts as a').innerJoin(call() as never, (j: any) => j.on('j.json', '=', feeds)).select(value as never),
      'a having': () => (counting() as any).selectFrom(['accounts as a', call()] as never).select(value as never).groupBy(['j.value', 'j.json', 'a.password'] as never).having('j.json' as never, '=', feeds as never),
    };

    it.each(Object.keys(shapes))('is fed by a condition when it is %s: refused', async (shape) => {
      expect((await outcome(shapes[shape]!))?.message).toMatch(/^\[marmeon:D(9|10)\] /);
      expect(statements).toBe(0);
    });
  });

  describe.runIf(driver === 'sqlite')('a table function inside a derived table or a common table expression, fed from outside (SQLite)', () => {
    const feeds = (e: any) => e.fn('json_array', [e.ref('a.password')]);
    const item = (kind: 'function' | 'raw') => (kind === 'function' ? db.fn('json_each', []).as('j') : sql`json_each`.as('j'));
    const inner = (kind: 'function' | 'raw') => db.selectFrom(item(kind) as never).select([sql<string>`j.value`.as('value'), sql<string>`j.json`.as('json')] as never);
    const value = sql<string>`d.value`.as('v');
    const shapes: Record<string, () => { execute(): Promise<unknown> }> = {
      'a function item in a derived table': () => (counting() as any).selectFrom([inner('function').as('d'), 'accounts as a']).where('d.json', '=', feeds).select(value),
      'a raw item in a derived table': () => (counting() as any).selectFrom([inner('raw').as('d'), 'accounts as a']).where('d.json', '=', feeds).select(value),
      'a function item in a common table expression': () => (counting() as any).with('d', () => inner('function')).selectFrom(['d', 'accounts as a']).where('d.json', '=', feeds).select(value),
      'a raw item in a common table expression': () => (counting() as any).with('d', () => inner('raw')).selectFrom(['d', 'accounts as a']).where('d.json', '=', feeds).select(value),
    };

    it.each(Object.keys(shapes))('is fed by a condition outside when it is %s: refused', async (shape) => {
      expect((await outcome(shapes[shape]!))?.message).toMatch(/^\[marmeon:D(9|10)\] /);
      expect(statements).toBe(0);
    });
  });

  describe.runIf(driver === 'sqlite')('a common table expression whose body is raw text (SQLite)', () => {
    const feeds = (e: any) => e.fn('json_array', [e.ref('a.password')]);
    const body = () => sql`(select value, json from json_each)`;
    const value = sql<string>`d.value`.as('v');

    it('is fed by a condition around it: refused in a where', async () => {
      await refused(() => (counting() as any).with('d', body).selectFrom(['d', 'accounts as a']).where('d.json', '=', feeds).select(value), 'D9');
    });

    it('is fed by a condition around it: refused in a join on', async () => {
      await refused(() => (counting() as any).with('d', body).selectFrom('accounts as a').innerJoin('d', (j: any) => j.on('d.json', '=', feeds)).select(value), 'D9');
    });
  });

  describe.runIf(driver === 'sqlite')('a raw-body common table expression reached through a derived table or a second one (SQLite)', () => {
    const feeds = (e: any) => e.fn('json_array', [e.ref('a.password')]);
    const body = () => sql`(select value, json from json_each)`;
    const inner = (from: string) => db.selectFrom(from as never).select([sql<string>`${sql.raw(from)}.value`.as('value'), sql<string>`${sql.raw(from)}.json`.as('json')] as never);
    const value = sql<string>`e.value`.as('v');

    it('is fed by a condition outside a derived table over it', async () => {
      await refused(() => (counting() as any).with('d', body).selectFrom([inner('d').as('e'), 'accounts as a']).where('e.json', '=', feeds).select(value), 'D9');
    });

    it('is fed by a condition outside a second common table expression over it', async () => {
      await refused(() => (counting() as any).with('d', body).with('e', () => inner('d')).selectFrom(['e', 'accounts as a']).where('e.json', '=', feeds).select(value), 'D9');
    });
  });

  describe.runIf(driver === 'sqlite')('a raw-body common table expression that holds a select asking for a secret column (SQLite)', () => {
    const body = () => sql`(select * from ${eb.selectFrom('accounts').select((e: any) => [secret(e, 'password' as never)] as never)})`;
    const feeds = (e: any) => e.fn('json_array', [e.ref('x.password')]);

    it('is refused: what it holds under secret() is not a column a condition may feed into a function (L1)', async () => {
      const error = await outcome(() => (counting() as any).with('x', body).selectFrom(['x', 'json_each as j']).where('j.json', '=', feeds).select('j.value'));
      expect(error?.message).toMatch(/^\[marmeon:D9\] .*password of a subquery/);
      expect(statements).toBe(0);
    });

    it('is refused when a subquery in an `in` feeds it (L2)', async () => {
      const inSelect = (e: any) => e.selectFrom('x').select(e.fn('json_array', [e.ref('x.password')]).as('v'));
      const error = await outcome(() => (counting() as any).with('x', body).selectFrom('json_each as j').select('j.value').where('j.json', 'in', inSelect));
      expect(error?.message).toMatch(/^\[marmeon:D9\] .*password of a subquery/);
      expect(statements).toBe(0);
    });

    it('is refused when the body is a write that returns the column under secret() (L3)', async () => {
      const write = (q: any) => q.updateTable('accounts').set({ email: 'ada@example.com' }).returning((e: any) => [secret(e, 'password' as never)]);
      const error = await outcome(() => (counting() as any).with('x', write).selectFrom(['x', 'json_each as j']).where('j.json', '=', feeds).select('j.value'));
      expect(error?.message).toMatch(/^\[marmeon:D9\] .*password of a subquery/);
      expect(statements).toBe(0);
    });
  });

  describe.runIf(driver === 'sqlite')('a condition that names a column of a source whose columns are not known (SQLite)', () => {
    const body = () => sql`(select id, name from users)`;

    const name = sql<string>`c.name`.as('n');
    const shapes: Record<string, () => { execute(): Promise<unknown> }> = {
      'a qualified column of a raw-body common table expression': () => (counting() as any).with('c', body).selectFrom('c').select(name).where('c.name', '=', 'Ada'),
      'an unqualified column of it': () => (counting() as any).with('c', body).selectFrom('c').select(name).where('name', '=', 'Ada'),
      'a column of it in a join on': () => (counting() as any).with('c', body).selectFrom('users').innerJoin('c', 'c.id', 'users.id').select('users.id').where('users.name', '=', 'Ada'),
      'a column of a raw table item': () => (counting() as any).selectFrom(sql.table('users').as('u')).select(sql<string>`u.name`.as('n')).where('u.name', '=', 'Ada'),
    };

    it.each(Object.keys(shapes))('is no refusal for %s: the column is not secret and its value stays in the database', async (shape) => {
      expect((await shapes[shape]!().execute()) as unknown[]).toHaveLength(1);
    });

    it('is still refused when the same condition names a secret column of a typed source', async () => {
      const call = db.fn('json_each', []).as('j');
      await refused(() => (counting() as any).selectFrom(['accounts as a', call]).select(sql`j.value`.as('v')).where('j.json', '=', (e: any) => e.fn('json_array', [e.ref('a.password')])), 'D9');
    });
  });

  describe.runIf(driver === 'sqlite')('an update fed through a derived table over a table function (SQLite)', () => {
    it('is refused in its conditions, as a select is', async () => {
      const derived = db.selectFrom('json_each').select(['value', 'json']).as('d');
      await refused(() => counting().updateTable('accounts').from(derived).set({ email: sql`d.value` } as never).where('d.json' as never, '=', (e: any) => e.fn('json_array', [e.ref('accounts.password')])));
    });
  });

  describe.runIf(driver === 'sqlite')('secretEquals() next to a table the migrations do not list (SQLite)', () => {
    const view = async () => void (await sql`create view if not exists account_emails as select id as account_id, email from accounts`.execute(db));

    it('compares the column with the bound value, and the value is all that can reach a table function', async () => {
      await view();
      const equal = (e: any) => secretEquals(e, 'accounts.password' as never, HASH as never);
      expect(await counting().selectFrom('accounts').innerJoin('account_emails as v', 'v.account_id', 'accounts.id').select('v.email' as never).where(equal).execute()).toEqual([{ email: 'ada@example.com' }]);
      // A condition that feeds the table function from another column of the row: the bound value is the one that the comparison names.
      const rows = await counting().selectFrom(['accounts as a', 'json_each as j'] as never).select('j.value' as never).where((e: any) => secretEquals(e, 'a.password' as never, HASH as never)).where('j.json' as never, '=', (e: any) => e.fn('json_array', [e.ref('a.email')])).execute();
      expect(JSON.stringify(rows)).not.toContain('argon2id');
    });

    // Only `column = <bound value>` is allowed: a column against a column, a literal or a plain `where()` is read like a selection.
    const conditions: Record<string, (e: any) => unknown> = {
      'a column compared with a column': (e: any) => e(e.ref('accounts.password'), '=', e.ref('v.email')),
      'the same as raw text': (e: any) => sql<boolean>`${e.ref('accounts.password')} = ${e.ref('v.email')}`,
      'a column compared with a literal': (e: any) => sql<boolean>`${e.ref('accounts.password')} = ${e.lit(1)}`,
      'a plain where() on a secret column': (e: any) => e('accounts.password', '=', HASH),
      'a plain where() on a secret column in a subquery': (e: any) => e.exists(e.selectFrom('accounts').select(e.lit(1).as('one')).where('accounts.password', '=', HASH)),
    };

    it.each(Object.keys(conditions))('refuses %s, and names the table that makes it so', async (name) => {
      await view();
      const error = await outcome(() => counting().selectFrom('accounts').innerJoin('account_emails as v', 'v.account_id', 'accounts.id').select('v.email' as never).where(conditions[name] as never));
      expect(error?.message).toMatch(/^\[marmeon:D9\] .*A condition is read like a selection here: `account_emails` may be a table function, which SQLite feeds from a condition/);
      // The sentence is said once, however deep the condition stands.
      expect(error?.message.match(/A condition is read like a selection here/g)).toHaveLength(1);
    });
  });

  it.runIf(driver === 'pgsql')('refuses a long name that the other rules reach through a whole row', async () => {
    const long = 'x'.repeat(63);
    await refused(() => counting().selectFrom(`accounts as ${long}` as never).select((e: any) => e.fn('to_json', [e.table(`${long}b`)]).as('row')), 'D10');
  });

  describe('a table or a view made from a select', () => {
    const secrets = (e: any) => [secret(e, 'password' as never)];

    it('is refused when the select outputs a secret column', async () => {
      await refused(() => counting().schema.createTable('dump').as(db.selectFrom('accounts').select(secrets as never) as never) as never);
      await refused(() => counting().schema.createView('dump_view').as(db.selectFrom('accounts').select(secrets as never) as never) as never);
    });

    it('is made from columns that are no secret ones', async () => {
      await counting().schema.createTable('dump_ok').as(db.selectFrom('accounts').select(['id', 'email']) as never).execute();
      await counting().schema.createView('dump_view_ok').as(db.selectFrom('accounts').select(['id', 'email']) as never).execute();
      expect(statements).toBe(2);
    });
  });

  describe('every node kind the walk lists', () => {
    it('reads the expressions the builder offers: a case, a cast, a negation, a range and a tuple', async () => {
      const rows = await counting()
        .selectFrom('users')
        .select((e: any) => [
          e.case().when('users.id', '>', 0).then('positive').else('other').end().as('sign'),
          e.cast('users.id', 'char').as('text'),
          e.not(e('users.id', '=', -1)).as('other'),
        ])
        .where((e: any) => e.between('users.id', 0, 1000))
        .where((e: any) => e(e.refTuple('users.id', 'users.name'), 'in', [e.tuple(-1, 'nobody')]))
        .execute();
      expect(rows).toEqual([]);
      const some = await counting().selectFrom('users').select((e: any) => [e.case().when('users.id', '>', 0).then('positive').else('other').end().as('sign'), e.cast('users.id', 'char').as('text')]).execute();
      expect(some).toEqual([{ sign: 'positive', text: expect.anything() }]);
    });

    it('refuses a node of a kind it does not know, wherever it sits', async () => {
      const unknown = sql`${{ toOperationNode: () => ({ kind: 'FutureNode', inner: db.withoutPlugins().selectFrom('accounts').select('password').toOperationNode() }) } as never}`;
      await refused(() => counting().selectFrom('users').select(unknown.as('x')), 'D10');
    });
  });

  it.runIf(driver === 'pgsql')('refuses a name Postgres would cut at 63 bytes', async () => {
    const long = 'x'.repeat(63);
    const emails = db.selectFrom('users').select(['email as password']).as(`${long}b`);
    await refused(
      () => counting().selectFrom(emails).select((e: any) => e.selectFrom(`accounts as ${long}a`).select(sql.ref(`${long}b.password`).as('p')).limit(1).as('read')),
      'D10',
    );
    // Sixty-three bytes are the whole name.
    expect(await counting().selectFrom(db.selectFrom('users').select('email').as('x'.repeat(63))).select(`${'x'.repeat(63)}.email`).execute()).toHaveLength(1);
  });
});

// --- Type guarantees (never called: `declare const` values are undefined at runtime) ---------

declare const accountsDb: Kysely<AccountTables>;
declare const repository: AccountRepository;

export async function secretTypes() {
  // The row type has no secret column — not as `never`, not at all.
  type Account = RowOf<AccountTables['accounts']>;
  expectTypeOf<keyof Account>().toEqualTypeOf<'id' | 'email' | 'created_at' | 'updated_at'>();
  const found = (await repository.find(1))!;
  // @ts-expect-error — a repository's rows do not carry the hash
  found.password;

  // Writing it is ordinary: NOT NULL secrets are required on insert.
  // @ts-expect-error — `password` is missing
  await accountsDb.insertInto('accounts').values({ email: 'ada@example.com' }).execute();
  await accountsDb.insertInto('accounts').values({ email: 'ada@example.com', password: 'hash' }).execute();
  await accountsDb.updateTable('accounts').set({ password: 'new hash' }).execute();

  // Reading it takes `secret()`, typed by the column…
  const login = await repository.findForSignIn('ada@example.com');
  expectTypeOf(login).toEqualTypeOf<{ id: number; password: string } | undefined>();
  // …and only for secret columns of tables in scope.
  // @ts-expect-error — `email` is not secret: select it as usual
  accountsDb.selectFrom('accounts').select((eb) => secret(eb, 'email'));
  // @ts-expect-error — `accounts` is not in this query
  accountsDb.selectFrom('users').select((eb) => secret(eb, 'accounts.password'));

  // Comparing one takes `secretEquals()`: the operand of `where()` has no value to compare.
  // @ts-expect-error — a secret column cannot be an operand of where()
  accountsDb.selectFrom('accounts').select('id').where('password', '=', 'hash');
  const hashed = accountsDb.selectFrom('accounts').select('id').where((eb) => secretEquals(eb, 'password', 'hash'));
  expectTypeOf(await hashed.executeTakeFirst()).toEqualTypeOf<{ id: number } | undefined>();
  accountsDb.deleteFrom('accounts').where((eb) => secretEquals(eb, 'accounts.password', 'hash'));
  // @ts-expect-error — `email` is not secret: compare it with where()
  accountsDb.selectFrom('accounts').select('id').where((eb) => secretEquals(eb, 'email', 'ada@example.com'));
  // @ts-expect-error — the value is the column's type
  accountsDb.selectFrom('accounts').select('id').where((eb) => secretEquals(eb, 'password', 42));

  // Kysely's `selectAll()` type keeps the key as `never` (the runtime drops it).
  const all = await accountsDb.selectFrom('accounts').selectAll().executeTakeFirstOrThrow();
  expectTypeOf(all.password).toEqualTypeOf<never>();
}

// The MySQL cases run in `pnpm test:mysql`, which sets MARMEON_TEST_MYSQL_URL.
describe.each(driversWithMysql)('secret column names outside ASCII on %s', (driver) => {
  let connections: Connections;
  let close: () => Promise<void>;
  let db: Kysely<any>;
  let statements = 0;
  // Counts what reaches the database: a refusal sends nothing.
  const counted: KyselyPlugin = { transformQuery: ({ node }) => node, transformResult: async ({ result }) => ((statements += 1), result) };
  const lockers = (): any => db.withPlugin(counted);

  // İ (U+0130) is `i` to MySQL, the Kelvin sign (U+212A) is `k`.
  const dotted = ['p\u0130n', 'P\u0130N'] as const;
  const kelvin = '\u212aey';
  const failure = (run: Promise<unknown>) => run.then(() => undefined, (error: unknown) => error as Error);

  beforeAll(async () => {
    ({ connections, close } = await freshConnections(driver));
    // The app's root is a directory of the workspace, so the boundary the migrations are read in is that, not the filesystem.
    const root = workspaceTempDir('marmeon-secret-names-');
    await new Migrator({ modules: [{ name: 'lockers', migrations: fixtures('secret-names') }], root } as unknown as Application, connections).migrate();
    db = connections.get<any>();
    await db.insertInto('lockers').values({ pin: '4711', key: 'k-1', label: 'one', box: 'top', 'gr\u00f6\u00dfe': 'large' }).execute();
    // Raw: the seed does not go through the checks the tests are about.
    if (driver === 'mysql') await sql`insert into notes (label, ${sql.id('\u212aey')}) values ('note', 'hidden')`.execute(db);
  });
  afterAll(() => close());
  beforeEach(() => {
    statements = 0;
  });

  it('reads a column named exactly as the migrations name it', async () => {
    expect(await lockers().selectFrom('lockers').select('gr\u00f6\u00dfe').execute()).toEqual([{ 'gr\u00f6\u00dfe': 'large' }]);
    expect(await lockers().selectFrom('lockers').select('lockers.gr\u00f6\u00dfe').where('gr\u00f6\u00dfe', '=', 'large').execute()).toEqual([{ 'gr\u00f6\u00dfe': 'large' }]);
    expect(await lockers().selectFrom('lockers').selectAll().execute()).toEqual([{ id: expect.anything(), label: 'one', box: 'top', 'gr\u00f6\u00dfe': 'large' }]);
  });

  it('refuses an ASCII spelling of a secret column on every driver', async () => {
    for (const run of [lockers().selectFrom('lockers').select('PIN').execute(), lockers().selectFrom('lockers').select('Key').execute()]) {
      expect((await failure(run))?.message).toMatch(/^\[marmeon:D9\] /);
    }
    expect(statements).toBe(0);
  });

  if (driver === 'mysql') {
    const refused = async (...runs: (() => Promise<unknown>)[]) => {
      // A subquery is checked when it is built, so the refusal may come before the query is run.
      for (const run of runs) expect((await failure((async () => run())()))?.message).toMatch(/^\[marmeon:D10\] .*outside ASCII/);
      expect(statements).toBe(0);
    };
    const sub = () => db.selectFrom('lockers').select('label as p\u0130n');

    it('refuses a name MySQL may fold into a secret column — before a statement is sent', async () => {
      await refused(
        () => lockers().selectFrom('lockers').select(dotted[0]).execute(),
        () => lockers().selectFrom('lockers').select(dotted[1]).execute(),
        () => lockers().selectFrom('lockers').select(kelvin).execute(),
        () => lockers().selectFrom('lockers').select(`lockers.${dotted[0]}`).execute(),
        () => lockers().selectFrom('lockers').select('label').where(dotted[0], '=', '4711').execute(),
        () => lockers().selectFrom('lockers').select('label').where(`lockers.${kelvin}`, '=', 'k-1').execute(),
        () => lockers().selectFrom('lockers').select('label').orderBy(dotted[0]).execute(),
      );
    });

    it('does not take a table alias, a source of another name or a column of another scope for the column MySQL looks up', async () => {
      await refused(
        // MySQL looks a name up as a column, never as the name of a source.
        () => lockers().selectFrom(['lockers', db.selectNoFrom(sql`1`.as('x')).as(dotted[0])]).select(dotted[0]).execute(),
        // The select's own sources come first: `lockers` has `pin`, whatever a source around it has.
        () => lockers().selectFrom(sub().as('s')).select((eb: any) => eb.selectFrom('lockers').select(dotted[0]).limit(1).as('leaked')).execute(),
        () => lockers().selectFrom('lockers').select(sql`${sql.id(dotted[0])}`.as('leaked')).execute(),
        () => lockers().updateTable('lockers').set({ label: (eb: any) => eb.selectFrom('lockers').select(dotted[0]).limit(1) }).where('id', '=', -1).execute(),
      );
    });

    it('refuses a secret column asked for in a subquery or a common table expression when it is re-selected under another spelling', async () => {
      const inner = (eb: any) => eb.selectFrom('lockers').select((qb: any) => secret(qb, 'pin' as never)).as('s');
      await refused(
        () => lockers().selectFrom(inner).select(dotted[0]).execute(),
        () => lockers().selectFrom(inner).select(`s.${dotted[0]}`).execute(),
        // A non-secret column is selected: it is the condition's name that is refused.
        () => lockers().selectFrom(inner).where(dotted[0], '=', '4711').select('s.label' as never).execute(),
        () => lockers().with('c', (qb: any) => qb.selectFrom('lockers').select((eb: any) => secret(eb as never, 'pin' as never))).selectFrom('c').select(dotted[0]).execute(),
      );
    });

    it('refuses a secret column asked for under a name outside ASCII when it is read by an ASCII one', async () => {
      // `secret()` takes a typed column name and so cannot write an alias outside ASCII: the node is built by hand.
      const asked = db.selectFrom('lockers').select((eb) => secret(eb as never, 'pin' as never)).compile().query as any;
      const renamed = { ...asked, selections: asked.selections.map((node: any) => ({ ...node, selection: { ...node.selection, alias: { ...node.selection.alias, name: dotted[0] } } })) };
      const plugin: KyselyPlugin = { transformQuery: () => ({ kind: 'SelectQueryNode', from: { kind: 'FromNode', froms: [{ kind: 'AliasNode', node: renamed, alias: { kind: 'IdentifierNode', name: 's' } }] }, selections: [{ kind: 'SelectionNode', selection: { kind: 'ReferenceNode', column: { kind: 'ColumnNode', column: { kind: 'IdentifierNode', name: 'pin' } } } }] }) as never, transformResult: async ({ result }) => result };
      await refused(() => lockers().selectFrom('lockers').select('label').withPlugin(plugin).execute());
    });

    it('refuses a table or alias that MySQL may take for another source, whichever is named first', async () => {
      await refused(
        () => lockers().selectFrom('l\u00e9ckers' as never).select('label').execute(),
        // `\u0130` is `i` to MySQL: a qualifier written `i` is the alias.
        () => lockers().selectFrom('lockers as \u0130').select('i.label' as never).execute(),
        // The qualifier is a common table expression's, but a source of the select may be what MySQL takes it for.
        () => lockers().with('\u212aa', (qb: any) => qb.selectFrom('lockers').select('label as pin')).selectFrom('lockers as ka').select('\u212aa.pin').execute(),
        // A table of the migrations named outside ASCII and an alias that may be it.
        () => lockers().selectFrom('\u0130ade').innerJoin('lockers as iade', 'iade.id', '\u0130ade.id').select('iade.label').execute(),
        () => lockers().selectFrom('lockers as iade').innerJoin('\u0130ade', 'iade.id', '\u0130ade.id').select('iade.label').execute(),
      );
    });

    it('refuses two sources whose names MySQL may take for one, however they are added', async () => {
      const labels = () => db.selectFrom('lockers').select('label');
      await refused(
        () => lockers().selectFrom(labels().as('\u0130d')).innerJoin('lockers as id', 'id.label', '\u0130d.label').select('id.label').execute(),
        () => lockers().selectFrom('lockers as id').innerJoin(labels().as('\u0130d'), '\u0130d.label', 'id.label').select('id.label').execute(),
        () => lockers().with('x\u0130', () => labels()).selectFrom('x\u0130').innerJoin('lockers as xi', 'xi.label', 'x\u0130.label').select('xi.label').execute(),
      );
    });

    it('does not take one character outside ASCII for the letter it resembles: MySQL compares one character to one', async () => {
      // `\u00e9` is no `e`, `\u00df` no `ss`: these names are what they are, whatever they sit next to.
      expect(await lockers().selectFrom('lockers as v\u00e9').innerJoin('lockers as ve', 've.id', 'v\u00e9.id').select('ve.label').execute()).toHaveLength(1);
      expect(await lockers().selectFrom('lockers as l\u00e9').innerJoin('lockers as lo', 'lo.id', 'l\u00e9.id').select('lo.label').execute()).toHaveLength(1);
    });

    it('does not take a name inside a derived table for a column of a derived table next to it', async () => {
      // Built without the guard and replayed: a derived table is checked on its own when it is built, and alone it has no sibling.
      const plain = db.withoutPlugins();
      const labels = plain.selectFrom('t\u00e9st').select('label as p\u0130n').as('s');
      const read = plain.selectNoFrom(sql`${sql.id('p\u0130n')}`.as('v')).as('d');
      const node = plain.selectFrom('lockers as o').select((eb: any) => eb.selectFrom([labels, read]).select('d.v').limit(1).as('leaked')).toOperationNode();
      const replay: KyselyPlugin = { transformQuery: () => node as never, transformResult: async ({ result }) => result };
      await refused(() => lockers().selectFrom('lockers').select('label').withPlugin(replay).execute());
    });

    it('does not take a name in a later part of a union for a column of the first part', async () => {
      // Built without the guard and replayed, as above: alone, the later part has no first part to read from.
      const plain = db.withoutPlugins();
      const first = plain.selectFrom(plain.selectFrom('t\u00e9st').select('label as p\u0130n').as('s')).select('p\u0130n');
      const later = plain.selectNoFrom(sql`${sql.id('p\u0130n')}`.as('p\u0130n'));
      const node = plain.selectFrom('lockers as o').select(() => first.unionAll(later).limit(1).as('leaked')).toOperationNode();
      const replay: KyselyPlugin = { transformQuery: () => node as never, transformResult: async ({ result }) => result };
      await refused(() => lockers().selectFrom('lockers').select('label').withPlugin(replay).execute());
    });

    it('refuses a name outside ASCII in the argument of a function in FROM and in raw SQL there, read both ways', async () => {
      const value = "'$[*]' columns (value text path '$')";
      await refused(
        () => lockers().selectFrom(['lockers', sql`json_table(json_array(${sql.ref('lockers.p\u0130n')}), ${sql.raw(value)})`.as('j')]).select('lockers.label').execute(),
        () => lockers().selectFrom('lockers').innerJoin(sql`(select ${sql.ref('lockers.p\u0130n')} as v)`.as('d'), (on: any) => on.onTrue()).select('lockers.label').execute(),
        // A function call in FROM: refused before it is sent, so the call need not be one MySQL runs.
        () => lockers().selectFrom(['lockers', expressionBuilder<any, never>().fn('json_table', [sql.ref('lockers.p\u0130n')]).as('j')]).select('lockers.label').execute(),
      );
    });

    it('refuses a name outside ASCII in the expression of a generated column', async () => {
      await refused(
        () => lockers().schema.alterTable('lockers').addColumn('g', 'text', (c: any) => c.generatedAlwaysAs(sql.ref('p\u0130n')).stored()).execute(),
        () => lockers().schema.createTable('lockers').ifNotExists().addColumn('g', 'text', (c: any) => c.generatedAlwaysAs(sql.ref('lockers.p\u0130n')).stored()).execute(),
        // A table name MySQL may take for `lockers` (the Kelvin sign is `k` where it folds table names).
        () => lockers().schema.alterTable('loc\u212aers').addColumn('g', 'text', (c: any) => c.generatedAlwaysAs(sql.ref('pin')).stored()).execute(),
        () => lockers().schema.createTable('loc\u212aers').ifNotExists().addColumn('g', 'text', (c: any) => c.generatedAlwaysAs(sql.ref('loc\u212aers.pin')).stored()).execute(),
      );
      // An ASCII name MySQL may take for a table named outside ASCII that has secret columns.
      await refused(
        () => lockers().schema.alterTable('iade').addColumn('g', 'text', (c: any) => c.generatedAlwaysAs(sql.ref('tutar')).stored()).execute(),
      );
      // A new table no table with secret columns may be read as (its name has another length): its generated column reads its own column.
      await lockers().schema.createTable('t\u00e9ble_neu').addColumn('n', 'integer').addColumn('g', 'integer', (c: any) => c.generatedAlwaysAs(sql.ref('n')).stored()).execute();
      // A column the statement itself declares, named outside ASCII, is its own: nothing to refuse.
      await lockers().schema.createTable('gen_names').addColumn('gr\u00f6\u00dfe', 'integer').addColumn('g', 'integer', (c: any) => c.generatedAlwaysAs(sql.ref('gr\u00f6\u00dfe')).stored()).execute();
    });

    it('refuses an ASCII table name that a table named outside ASCII with secret columns may be', async () => {
      await refused(
        () => lockers().selectFrom('iade' as never).select('tutar' as never).execute(),
        () => lockers().selectFrom('iade' as never).select('label' as never).execute(),
      );
      // The table under its own name: a column that is no secret one is read.
      expect(await lockers().selectFrom('\u0130ade' as never).select('label' as never).execute()).toEqual([]);
      // A name of another length is no spelling of a table, whatever its characters: the database answers, not the check.
      expect((await failure(lockers().selectFrom('report_view' as never).select('label' as never).execute()))?.message).not.toContain('[marmeon:');
    });

    it('refuses a common table expression named as MySQL may read a table with secret columns', async () => {
      const database = (await sql<{ name: string }>`select database() as name`.execute(db)).rows[0]!.name;
      const body = (qb: any) => qb.selectFrom('lockers').select(['id', 'label as tutar']);
      await refused(
        () => lockers().with('iade', body).selectFrom(`${database}.iade` as never).select('tutar' as never).execute(),
        () => lockers().with('iade', body).updateTable(`${database}.iade` as never).set({ label: (e: any) => e.ref('tutar') } as never).execute(),
        () => lockers().with('IADE', body).selectFrom(`${database}.IADE` as never).select('tutar' as never).execute(),
      );
      // A name of the same length whose letters no character of a table with secret columns can be: the database answers, not the check.
      const totals = lockers().with('totals', (qb: any) => qb.selectFrom('lockers').select('label')).selectFrom('totals' as never).select('label' as never);
      expect(await totals.execute()).toEqual([{ label: 'one' }]);
      expect((await failure(lockers().selectFrom('orders' as never).select('label' as never).execute()))?.message).not.toContain('[marmeon:');
    });

    it('refuses a name outside ASCII in a write inside raw SQL', async () => {
      const copy = db.withoutPlugins().updateTable('lockers').set({ label: (e: any) => e.ref('p\u0130n') });
      await refused(() => sql`${copy}`.execute(lockers()));
    });

    it('writes only a column named exactly: a set() target or an insert column that MySQL may read as another is refused', async () => {
      await refused(
        // `p\u0130n` is `pin` to MySQL: it would write the secret column.
        () => lockers().updateTable('lockers').set({ 'p\u0130n': 'x' }).execute(),
        // `key` is the secret column `\u212aey` of `notes` to MySQL, `ix` the column `\u0130x`.
        () => lockers().updateTable('notes').set({ key: 'x' } as never).execute(),
        () => lockers().updateTable('notes').set({ ix: 'x' } as never).execute(),
        () => lockers().insertInto('lockers').values({ 'p\u0130n': 'x', label: 'y' }).execute(),
        () => lockers().insertInto('notes').values({ ix: 'x', label: 'y' } as never).execute(),
        () => lockers().insertInto('lockers').values({ label: 'y', pin: 'x', key: 'z' }).onDuplicateKeyUpdate({ 'p\u0130n': 'x' }).execute(),
        // The table is one the migrations created, the column is none of its columns.
        () => lockers().updateTable('t\u00e9st').set({ 'z\u00fc': 'x' } as never).execute(),
      );
      // A column named outside ASCII, exactly as the table has it, is written; `\u00f6` is no `o`, so `grosse` is no `gr\u00f6\u00dfe`.
      await lockers().updateTable('lockers').set({ 'gr\u00f6\u00dfe': 'big' }).where('id', '=', -1).execute();
      expect(statements).toBe(1);
      const error = await failure(lockers().updateTable('lockers').set({ grosse: 'x' }).execute());
      expect(error?.message).not.toContain('[marmeon:');
    });

    it('does not call a table whose spelling differs only in ASCII case a name outside ASCII', async () => {
      const error = await failure(lockers().selectFrom('LOCKERS' as never).select('label' as never).execute());
      expect(error?.message ?? '').not.toMatch(/outside ASCII/);
      expect(error?.message ?? '').not.toContain('[marmeon:');
    });

    it('applies to the paths of raw SQL and clauses: an alias, opaque rows, a modifier, a raw set() key and a lock clause', async () => {
      const lookalike = sql.ref('lockers.p\u0130n');
      await refused(
        () => lockers().selectFrom((e: any) => e.table('lockers').as(sql.id('\u0130d'))).innerJoin('lockers as id', (on: any) => on.onTrue()).select('id.label').execute(),
        () => lockers().insertInto('lockers').columns(['label']).expression(sql`select ${lookalike}` as never).execute(),
        () => lockers().selectFrom('lockers').select('label').modifyEnd(sql`${lookalike}`).execute(),
        () => lockers().updateTable('lockers').set(sql`label = ${lookalike}, label` as never, 'x' as never).execute(),
        () => lockers().selectFrom('lockers').select('label').forUpdate('l\u00e9ckers').execute(),
        // The body of a common table expression that is raw text is read as a raw item is.
        () => lockers().with('c', () => sql`(select ${lookalike} as v)`).selectFrom('c' as never).select('lockers.label' as never).execute(),
      );
    });

    it('refuses a name outside ASCII in a raw condition and a name no source of the query has', async () => {
      await refused(
        () => lockers().selectFrom('lockers').select('label').where(sql<boolean>`${sql.id('p\u0130n')} = '4711'`).execute(),
        // A common table expression named outside ASCII may be an ASCII table of the query to MySQL.
        () => lockers().with('loc\u212aers', (qb: any) => qb.selectFrom('t\u00e9st').select('label')).selectFrom('lockers').select('label').execute(),
        // The table is one the migrations created, the column is none of its columns.
        () => lockers().selectFrom('t\u00e9st').select('z\u00fc' as never).execute(),
        () => lockers().selectFrom('t\u00e9st').select('t\u00e9st.z\u00fc' as never).execute(),
      );
    });

    it('refuses a name no other spelling of a secret column named outside ASCII is allowed', async () => {
      await refused(
        () => lockers().selectFrom('notes').select('notes.key' as never).execute(),
        () => lockers().selectFrom('notes').select('label').where('notes.key' as never, '=', 'x').execute(),
        () => lockers().selectFrom('notes').select('key' as never).execute(),
        () => lockers().selectFrom('notes').select('label').where('KEY' as never, '=', 'x').execute(),
      );
      expect(await lockers().selectFrom('notes').select('notes.label').execute()).toEqual([{ label: 'note' }]);
      // The exact secret column is the ordinary rule's: without secret() it is refused as any secret column is.
      expect((await failure(lockers().selectFrom('notes').select('\u212aey' as never).execute()))?.message).toMatch(/^\[marmeon:D9\] /);
    });

    // `notes` has the secret column `\u212aey`: a name of another length is none of its spellings, whatever letters it shares with it.
    it.each(['every', 'entry', 'money'])('does not refuse the alias %s next to a secret column named outside ASCII, in an order and a having', async (alias) => {
      expect(await lockers().selectFrom('notes').select([`label as ${alias}`] as never).orderBy(alias as never).execute()).toHaveLength(1);
      expect(await lockers().selectFrom('notes').select([`label as ${alias}`] as never).groupBy(alias as never).having(alias as never, '!=', 'x').execute()).toHaveLength(1);
    });

    it('does not refuse a column of an outer query read without its table, next to a secret column named outside ASCII', async () => {
      const outer = db.selectFrom('lockers').select('label as entry').as('o');
      const correlated = lockers().selectFrom(outer).select((e: any) => e.selectFrom('notes').select('label').whereRef('label', '!=', 'entry').limit(1).as('other'));
      expect(await correlated.execute()).toEqual([{ other: 'note' }]);
    });

    it('refuses a common table expression read under the name MySQL takes it for, where no table of the migrations is that name', async () => {
      const body = (qb: any) => qb.selectFrom('lockers').select((e: any) => secret(e, 'pin' as never));
      await refused(
        // The Kelvin sign is `k`: `kest` is the expression.
        () => lockers().with('\u212aest', body).selectFrom('kest' as never).select('pin' as never).execute(),
        // `\u0130` is `i`: `xi` is the expression.
        () => lockers().with('x\u0130', body).selectFrom('xi' as never).select('pin' as never).execute(),
      );
    });

    it('reads a qualifier that names nothing, such as an alias only a template defines, for the secret column MySQL takes it for', async () => {
      await refused(() => lockers().selectFrom('notes').select(sql.ref('x.key').as('p') as never).execute());
    });

    it('reads an output alias written as sql.id() in an order', async () => {
      expect(await lockers().selectFrom('lockers').select(sql`label`.as(sql.id('\u00e9tiquette')) as never).orderBy('\u00e9tiquette' as never).execute()).toEqual([{ '\u00e9tiquette': 'one' }]);
    });

    it('reads the collation of a window in a selection as a name, next to a source whose columns are not known', async () => {
      const window = (e: any) => e.fn.countAll().over((ob: any) => ob.orderBy(sql`'x'`, (o: any) => o.collate('utf8mb4_bin'))).as('n');
      expect(await lockers().selectFrom(sql`(select 'x' as label)`.as('t') as never).select(window).execute()).toEqual([{ n: 1 }]);
      expect(await lockers().selectFrom('lockers').select(window).execute()).toHaveLength(1);
    });

    it('does not refuse a statement for a name that cannot be a secret column', async () => {
      const database = (await sql<{ name: string }>`select database() as name`.execute(db)).rows[0]!.name;
      // The target of a write is a source, judged as one; its name outside ASCII is a table of the migrations.
      await lockers().updateTable('t\u00e9st as v').set({ label: 'x' }).where('v.id', '=', -1).execute();
      await lockers().deleteFrom('t\u00e9st as v').where('v.id', '=', -1).execute();
      await lockers().deleteFrom(`${database}.notes as v`).where('v.id', '=', -1).execute();
      await lockers().updateTable('notes as v').set({ label: 'note' }).where('v.id', '=', -1).execute();
      expect(await lockers().selectFrom(`${database}.lockers`).select('label').execute()).toEqual([{ label: 'one' }]);
      // A collation is no column, and a name in a join is the one column of its source.
      expect(await lockers().selectFrom('notes').select('label').orderBy('label', (ob: any) => ob.collate('utf8mb4_bin')).execute()).toEqual([{ label: 'note' }]);
      expect(await lockers().selectFrom('notes').innerJoin('lockers', 'lockers.id', 'notes.id').select('box').execute()).toEqual([{ box: 'top' }]);
      expect(statements).toBe(7);
    });

    it('reads an output alias outside ASCII in order by, unless a secret column may be read as it', async () => {
      expect(await lockers().selectFrom('lockers').select('label as \u00e9tiquette').orderBy('\u00e9tiquette').execute()).toEqual([{ '\u00e9tiquette': 'one' }]);
      statements = 0;
      await refused(() => lockers().selectFrom('lockers').select('label as p\u0130n').orderBy('p\u0130n').execute());
    });

    it('still reads an alias or a common table expression with its own exact name', async () => {
      expect(await lockers().selectFrom('lockers').select('label as \u00e9tiquette').execute()).toEqual([{ '\u00e9tiquette': 'one' }]);
      expect(await lockers().selectFrom((eb: any) => eb.selectFrom('lockers').select('label as \u00e9tiquette').as('s')).select('\u00e9tiquette').execute()).toEqual([{ '\u00e9tiquette': 'one' }]);
      expect(await lockers().with('\u00e9tage', (qb: any) => qb.selectFrom('lockers').select('label')).selectFrom('\u00e9tage').select('\u00e9tage.label').execute()).toEqual([{ label: 'one' }]);
    });
  } else {
    it('leaves the other spellings to the database, whose names are folded as ASCII only', async () => {
      for (const name of [dotted[0], kelvin]) {
        const error = await failure(lockers().selectFrom('lockers').select(name).execute());
        expect(error).toBeInstanceOf(Error);
        expect(error?.message).not.toContain('[marmeon:');
        // The database's own refusal: no such column.
        if (driver === 'sqlite') expect(error?.message).toMatch(/no such column/);
        else expect((error as Error & { code?: string }).code).toBe('42703');
      }
    });
  }
});
