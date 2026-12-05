import type { Application, ModuleDefinition } from '@marmeon/core';
import { AliasNode, CamelCasePlugin, ParseJSONResultsPlugin, ColumnNode, expressionBuilder, FunctionNode, IdentifierNode, ParensNode, SelectionNode, ValueNode, type Expression, RawNode, ColumnUpdateNode, CommonTableExpressionNameNode, CommonTableExpressionNode, WithNode, type UpdateQueryNode, ExplainNode, OperationNodeTransformer, TableNode, type InsertQueryNode, type Kysely, type KyselyPlugin, type SelectQueryNode } from 'kysely';
import { inspect } from 'node:util';
import { jsonArrayFrom } from 'kysely/helpers/sqlite';
import { MANY } from './placeholders.ts';
import { guardSecrets } from './secret-guard.ts';
import { afterAll, afterEach, beforeAll, beforeEach, vi, describe, expect, expectTypeOf, it } from 'vitest';
import { drivers, driversWithMysql, freshConnections, unfresh } from './__fixtures__/databases.ts';
import type { FixtureTables } from './__fixtures__/tables.ts';
import { cursorPaginate, Migrator, paginate, Repository, secret, secretEquals, sql, type Connections, type Generated, type Secret, type RowOf, type Timestamp } from './index.ts';
import { projectMigrations } from './schema/projection.ts';
import { renderTypes } from './types-gen/render.ts';
import { workspaceTempDir } from '../../../scripts/test/temp-dir.js';
import { testEncrypter } from './__fixtures__/encrypter.ts';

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
    expect(await accounts.findForSignIn('ada@example.com')).toMatchObject({ id: ada.id, password: HASH });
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
      const copy = await db.insertInto('accounts').columns(['email', 'password']).expression(db.selectFrom('accounts').select((e) => [e.val('grace@example.com').as('email'), secret(e, 'password')])).returning('id').execute();
      expect(copy).toHaveLength(1);
      const read = await db.selectFrom('accounts').select((eb) => ['email', secret(eb, 'password'), secret(eb, 'totp_secret')]).orderBy('id').execute();
      expect(read).toMatchObject([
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
      const copy = (e: any) => e.parens(e.selectFrom('accounts').select([secret(e, 'password' as never), e.val('x@example.com').as('email')]));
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
    const copy = eb.selectFrom('accounts').select((e: any) => [secret(e, 'password' as never), e.val('r@example.com').as('e')]);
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

describe.each(driversWithMysql)('a value read with secret() is hidden on %s', (driver) => {
  let connections: Connections;
  let close: () => Promise<void>;
  let db: Kysely<AccountTables>;
  let id: number;

  beforeAll(async () => {
    ({ connections, close } = await freshConnections(driver));
    await migrator(connections).migrate();
    db = connections.get<AccountTables>();
  });
  afterAll(() => close());
  beforeEach(async () => {
    await db.deleteFrom('accounts').execute();
    await db.insertInto('accounts').values({ email: 'ada@example.com', password: HASH, totp_secret: null }).execute();
    ({ id } = await db.selectFrom('accounts').select('id').where('email', '=', 'ada@example.com').executeTakeFirstOrThrow());
  });

  const read = () => db.selectFrom('accounts').select((eb) => ['id', 'email', secret(eb, 'password')]).where('id', '=', id).executeTakeFirstOrThrow();

  /** The row reads the value by name, and every copy and serialization of it lacks the value. */
  const expectHidden = (row: Record<string, unknown>) => {
    expect(row.password).toBe(HASH);
    const { password } = row;
    expect(password).toBe(HASH);
    expect(row).toHaveProperty('password');
    for (const copy of [JSON.parse(JSON.stringify(row)), { ...row }, Object.assign({}, row), structuredClone(row)]) {
      expect(copy).toEqual({ id, email: 'ada@example.com' });
    }
    expect(Object.keys(row).sort()).toEqual(['email', 'id']);
    expect(Object.entries(row)).toHaveLength(2);
    const shown = inspect(row);
    expect(shown).not.toContain(HASH);
    expect(shown).toContain('ada@example.com');
    expect(JSON.stringify(row)).not.toContain(HASH);
  };

  it('keeps it readable by name and out of every copy and serialization', async () => {
    expectHidden(await read());
  });

  it('hides a value that is null too, and keeps the property', async () => {
    const row = await db.selectFrom('accounts').select((eb) => ['id', secret(eb, 'totp_secret')]).where('id', '=', id).executeTakeFirstOrThrow();
    expect(row.totp_secret).toBeNull();
    expect(Object.keys(row)).toEqual(['id']);
    expect(Object.getOwnPropertyNames(row)).toContain('totp_secret');
  });

  it('hides it in every row of a result', async () => {
    await db.insertInto('accounts').values({ email: 'grace@example.com', password: `${HASH}g` }).execute();
    const rows = await db.selectFrom('accounts').select((eb) => ['email', secret(eb, 'password')]).orderBy('email').execute();
    expect(rows.map((row) => row.password)).toEqual([HASH, `${HASH}g`]);
    expect(JSON.parse(JSON.stringify(rows))).toEqual([{ email: 'ada@example.com' }, { email: 'grace@example.com' }]);
  });

  // The Postgres driver of the fixtures has no cursor, so it cannot stream.
  it.skipIf(driver === 'pgsql')('hides it when the result is streamed', async () => {
    const rows: Record<string, unknown>[] = [];
    for await (const row of db.selectFrom('accounts').select((eb) => ['id', 'email', secret(eb, 'password')]).where('id', '=', id).stream()) rows.push(row);
    expect(rows).toHaveLength(1);
    expectHidden(rows[0]!);
  });

  // MySQL has no RETURNING: the repository re-reads the row there without a secret column.
  it.skipIf(driver === 'mysql')('hides it in the returning of a write', async () => {
    const inserted = await db.insertInto('accounts').values({ email: 'grace@example.com', password: `${HASH}g` }).returning((eb) => ['email', secret(eb, 'password')]).executeTakeFirstOrThrow();
    expect(inserted.password).toBe(`${HASH}g`);
    expect(JSON.parse(JSON.stringify(inserted))).toEqual({ email: 'grace@example.com' });
    const updated = await db.updateTable('accounts').set({ email: 'ada2@example.com' }).where('id', '=', id).returning((eb) => ['id', 'email', secret(eb, 'password')]).executeTakeFirstOrThrow();
    expect(updated.password).toBe(HASH);
    expect({ ...updated }).toEqual({ id, email: 'ada2@example.com' });
  });

  it('hides it inside a transaction', async () => {
    await db.transaction().execute(async (trx) => {
      const row = await trx.selectFrom('accounts').select((eb) => ['id', 'email', secret(eb, 'password')]).where('id', '=', id).executeTakeFirstOrThrow();
      expectHidden(row);
    });
  });

  it('leaves paginate() data readable by name and out of its JSON', async () => {
    const page = await paginate(db, db.selectFrom('accounts').select((eb) => ['id', 'email', secret(eb, 'password')]).orderBy('id'), { page: 1, perPage: 10 });
    expect(page.data).toHaveLength(1);
    expect(page.data[0]!.password).toBe(HASH);
    expect(JSON.stringify(page)).not.toContain(HASH);
    expect(JSON.stringify(page)).toContain('ada@example.com');
  });

  it('leaves cursorPaginate() data readable by name and out of its JSON, on every page', async () => {
    await db.insertInto('accounts').values({ email: 'grace@example.com', password: HASH }).execute();
    const encrypter = testEncrypter();
    const query = () => db.selectFrom('accounts').select((eb) => ['id', 'email', secret(eb, 'password')]);
    const first = await cursorPaginate(query(), { column: 'id', perPage: 1, encrypter });
    const second = await cursorPaginate(query(), { column: 'id', perPage: 1, cursor: first.meta.nextCursor!, encrypter });
    for (const page of [first, second]) {
      expect(page.data).toHaveLength(1);
      expect(page.data[0]!.password).toBe(HASH);
      expect(JSON.stringify(page)).not.toContain(HASH);
    }
    expect([first.data[0]!.email, second.data[0]!.email]).toEqual(['ada@example.com', 'grace@example.com']);
  });

  it('runs a select-list subquery whose only condition is withTrashed() next to a secret(), and keeps the value hidden', async () => {
    const rows = await db
      .selectFrom('accounts')
      .select((e) => [(e.selectFrom('users').select('users.id') as any).withTrashed().limit(1).as('n'), secret(e, 'password')])
      .where('id', '=', id)
      .execute();
    expect(rows[0]!.password).toBe(HASH);
    expect(JSON.stringify(rows)).not.toContain(HASH);
  });

  it('refuses a name a derived table or common table expression that carries a secret() does not give a column, before it is sent', async () => {
    const notNamed = /^\[marmeon:D10\] This query reads (d\.)?x:1, a name the derived table or common table expression d does not give any of its columns/;
    const derived = () => db.selectFrom('accounts').select((e) => ['accounts.email as x', secret(e, 'accounts.password')]);
    await expect((db.selectFrom(derived().as('d')).select('d.x:1' as never) as any).execute()).rejects.toThrow(notNamed);
    await expect((db.selectFrom(derived().as('d')).select('x:1' as never) as any).execute()).rejects.toThrow(notNamed);
    // SQLite cuts a trailing colon before it numbers a repeated name: x:, x: and x:1 are three x to it, labelled x:, x:1 and x:2.
    const colons = (db as any).with('d(x:, y, x:1)', (q: any) => q.selectFrom('accounts').select((e: any) => ['accounts.email', 'accounts.id', secret(e, 'accounts.password' as never)]));
    await expect(colons.selectFrom('d').select('d.x:1').execute()).rejects.toThrow(/^\[marmeon:D10\] The common table expression d of this query reads a value with secret\(\) as x:1 and has another column of that name/);
    // A name the source gives stays readable.
    const rows = await db.selectFrom(derived().as('d')).select(((e: any) => ['d.x', secret(e, 'd.password' as never)]) as never).execute();
    expect(rows).toHaveLength(1);
  });

  it('does not write the hash back when a row that was read is passed to set()', async () => {
    const row = await read();
    await db.updateTable('accounts').set({ password: `${HASH}-new` }).where('id', '=', id).execute();
    await db.updateTable('accounts').set(row as never).where('id', '=', id).execute();
    const stored = await db.selectFrom('accounts').select((eb) => [secret(eb, 'password')]).where('id', '=', id).executeTakeFirstOrThrow();
    expect(stored.password).toBe(`${HASH}-new`);
  });

  it('refuses to read it on a connection without Marmeon\'s plugins, and returns nothing', async () => {
    await expect(db.withoutPlugins().selectFrom('accounts').select((eb) => ['id', secret(eb, 'password')]).execute()).rejects.toThrow("which only the app's connection checks");
  });

  it('runs an explain of a query that reads with secret(), and returns its plan', async () => {
    const plan = await db.selectFrom('accounts').select((eb) => ['id', secret(eb, 'password')]).explain();
    expect(plan.length).toBeGreaterThan(0);
  });

  it('does not write the hash when a row that was read is passed to values(): the column it lacks is missing', async () => {
    const row = await read();
    await db.deleteFrom('accounts').where('id', '=', id).execute();
    // password is NOT NULL: the insert fails because the hidden value is not among the values.
    await expect(db.insertInto('accounts').values(row as never).execute()).rejects.toThrow();
    expect(await db.selectFrom('accounts').select('id').execute()).toEqual([]);
  });

  describe('through a set operation', () => {
    const later = () => db.selectFrom('accounts').select((eb) => ['id', secret(eb, 'password')]);
    // The first select decides the names of the columns; its own rows are left out, so only the later operand's value is in the result.
    const first = () => db.selectFrom('accounts').select(['id', 'email as token']).where('id', '=', -1);

    it.each(['union', 'unionAll'] as const)('hides a value that only a later operand of %s() reads, under the name of the first select', async (operator) => {
      const rows = await (first()[operator](later() as never) as never as { execute(): Promise<Record<string, unknown>[]> }).execute();
      expect(rows).toHaveLength(1);
      expect(rows[0]!.token).toBe(HASH);
      expect(JSON.stringify(rows)).not.toContain(HASH);
      expect(JSON.parse(JSON.stringify(rows))).toEqual([{ id }]);
      expect(Object.keys(rows[0]!)).toEqual(['id']);
    });

    it('hides it under a first-select name written with sql.id()', async () => {
      const named = db.selectFrom('accounts').select(['id', sql.ref<string>('email').as(sql.id('token') as never)]).where('id', '=', -1);
      const rows = await (named.union(later() as never) as never as { execute(): Promise<Record<string, unknown>[]> }).execute();
      expect(rows[0]!.token).toBe(HASH);
      expect(JSON.stringify(rows)).not.toContain(HASH);
    });

    it('hides it on a connection whose schema is not loaded yet, where selectAll() is not spelled out in the query the builder passed', async () => {
      const restore = unfresh(connections);
      try {
        const wide = db.selectFrom('accounts').selectAll().where('id', '=', -1);
        const read = db.selectFrom('accounts').select((eb) => ['id', secret(eb, 'password'), 'created_at', 'updated_at']);
        const rows = await (wide.union(read as never) as never as { execute(): Promise<Record<string, unknown>[]> }).execute();
        expect(rows[0]!.email).toBe(HASH); // the first select names the column
        expect(JSON.stringify(rows)).not.toContain(HASH);
      } finally {
        restore();
      }
    });

    type Rows = { execute(): Promise<Record<string, unknown>[]>; stream(): AsyncIterable<Record<string, unknown>> };
    const wildcard = /^\[marmeon:D10\] (A set operation \(union, intersect, except\) of this query|This query) reads a value with secret\(\) next to a selectAll\(\) whose columns the database names itself .* — the query was not sent\. Name the columns instead of selectAll\(\)/;
    const twice = /^\[marmeon:D10\] This query reads a value with secret\(\) as password and has another column of that name, .* — the query was not sent\./;
    /** What a query gives: its rows as JSON, or the message of its refusal. */
    const outcome = (query: Rows) => query.execute().then((rows) => JSON.stringify(rows), (error: Error) => error.message);
    /** Refused before it is sent (the message says so), and nothing of the hash in what comes back. */
    const counted = async (query: () => Rows, refusal: RegExp) => {
      const result = await Promise.resolve()
        .then(() => outcome(query()))
        .catch((error: Error) => error.message);
      expect(result).toMatch(refusal);
      expect(result).not.toContain(HASH);
    };
    /** Fourteen columns, the eleventh read with secret(): it lines up with the second `id` of `users` joined to `accounts`. */
    const fourteen = (eb: any) =>
      eb.selectFrom('accounts').select((e: any) => [...Array.from({ length: 10 }, (_, at) => e.val(`f${at}`).as(`f${at}`)), secret(e, 'accounts.password' as never), ...Array.from({ length: 3 }, (_, at) => e.val(`g${at}`).as(`g${at}`))]);

    it('refuses a set operation one of whose parts keeps a selectAll() of a derived table with two columns of one name', async () => {
      const joined = db.selectFrom('users').innerJoin('accounts', 'accounts.email', 'users.email').selectAll(['users', 'accounts'] as never);
      await counted(() => db.selectFrom(joined.as('d')).selectAll('d').where(sql`1`, '=', 0).unionAll((eb) => fourteen(eb) as never) as never as Rows, wildcard);
    });

    it('refuses it before sending on a connection whose schema is not loaded yet, and in stream()', async () => {
      const query = () =>
        db
          .with('a', (q) => q.selectFrom('users').innerJoin('accounts', 'accounts.email', 'users.email').select(['users.id', 'accounts.id']))
          .selectFrom('a')
          .selectAll('a')
          .unionAll(db.selectFrom('accounts').select((e) => ['accounts.id', secret(e, 'accounts.password')]) as never) as never as Rows;
      const restore = unfresh(connections);
      try {
        await counted(query, wildcard);
      } finally {
        restore();
      }
      const streamed = await (async () => {
        try {
          for await (const row of query().stream()) return JSON.stringify(row);
          return '';
        } catch (error) {
          return (error as Error).message;
        }
      })();
      expect(streamed).toMatch(wildcard);
    });

    it('refuses a later part that reads with secret() next to a selectAll() of a common table expression or a derived table', async () => {
      const three = () => db.selectFrom('accounts').select(['accounts.id as x', 'accounts.email as token', 'accounts.email as z']).where('accounts.id', '=', -1);
      const fromCte = () =>
        db
          .with('a', (q) => q.selectFrom('accounts').select(['accounts.id', 'accounts.email']))
          .selectFrom('accounts')
          .select(['accounts.id as x', 'accounts.email as token', 'accounts.email as z'])
          .where('accounts.id', '=', -1)
          .union((eb) => eb.selectFrom('a').innerJoin('accounts', 'accounts.email', 'a.email').selectAll('a').select((e) => secret(e, 'accounts.password')) as never) as never as Rows;
      await counted(fromCte, wildcard);
      const derived = db.selectFrom(db.selectFrom('accounts').select(['accounts.id', 'accounts.email']).as('d')).innerJoin('accounts', 'accounts.id', 'd.id').selectAll('d').select((e) => secret(e, 'accounts.password'));
      await counted(() => three().union(derived as never) as never as Rows, wildcard);
    });

    it('refuses a first select that reads with secret() next to a selectAll() of a common table expression, before sending', async () => {
      const query = () =>
        db
          .with('a', (q) => q.selectFrom('accounts').select(['accounts.id', 'accounts.email']))
          .selectFrom('a')
          .innerJoin('accounts', 'accounts.email', 'a.email')
          .selectAll('a')
          .select((e) => secret(e, 'accounts.password'))
          .union(db.selectFrom('accounts').select(['accounts.id', 'accounts.email', 'accounts.email as other']).where('accounts.id', '=', -1) as never) as never as Rows;
      await counted(query, wildcard);
    });

    it('refuses a set operation whose first select keeps a selectAll() of a common table expression', async () => {
      const wild = db.with('a', (q) => q.selectFrom('users').selectAll()).selectFrom('a').selectAll().where('id', '=', -1);
      await counted(() => wild.union(later() as never) as never as Rows, wildcard);
    });

    it('still hides a secret() next to a selectAll() of a migrated table, which the guard spells out', async () => {
      const rows = await db.selectFrom('accounts').selectAll().select((e) => secret(e, 'password')).where('id', '=', id).execute();
      expect(rows[0]!.password).toBe(HASH);
      expect(JSON.stringify(rows)).not.toContain(HASH);
      expect(JSON.parse(JSON.stringify(rows))[0]).toMatchObject({ id, email: 'ada@example.com' });
    });

    it('refuses a set operation whose first select names a column twice, which a later part reads with secret() (SQLite labels it id:1)', async () => {
      const twice = /^\[marmeon:D10\] A set operation \(union, intersect, except\) of this query reads a value with secret\(\) as id and has another column of that name/;
      const later = () => db.selectFrom('accounts').select((e) => ['accounts.email', secret(e, 'accounts.password')]);
      const first = () => db.selectFrom('users').innerJoin('accounts', 'accounts.email', 'users.email').select(['users.id', 'accounts.id']).where('users.id', '=', -1);
      await counted(() => db.selectFrom(first().unionAll(later() as never).as('d')).select('d.id:1' as never) as never as Rows, twice);
      await counted(() => db.with('c', () => first().unionAll(later() as never)).selectFrom('c').select('c.id:1' as never) as never as Rows, twice);
      const cased = db.selectFrom('users').innerJoin('accounts', 'accounts.email', 'users.email').select(['users.id', 'accounts.id as ID']).where('users.id', '=', -1);
      await counted(() => db.selectFrom(cased.unionAll(later() as never).as('d')).select('d.ID:1' as never) as never as Rows, /^\[marmeon:D10\] A set operation .* has another column of that name/);
    });

    it('refuses a common table expression whose column list names a column twice next to a secret()', async () => {
      await counted(
        () => db.with('c(a, a)' as never, (q: any) => q.selectFrom('accounts').select((e: any) => ['id', secret(e, 'password' as never)])).selectFrom('c' as never).select('c.a:1' as never) as never as Rows,
        /^\[marmeon:D10\] The common table expression c of this query reads a value with secret\(\) as a and has another column of that name/,
      );
    });

    it('refuses a column without a name the guard knows next to a secret(), in a derived table and across a set operation', async () => {
      const unnamed = /^\[marmeon:D10\] (This query|A set operation \(union, intersect, except\) of this query) reads a value with secret\(\) next to a column without a name/;
      const bare = db.selectFrom('accounts').select((e) => [e('accounts.id', '+', 1) as never, secret(e, 'password')]);
      await counted(() => db.selectFrom(bare.as('d')).select('d.password' as never) as never as Rows, unnamed);
      const first = db.selectFrom('users').select((e) => [e('users.id', '+', 1) as never, 'users.name as y']).where('users.id', '=', -1);
      const later = db.selectFrom('accounts').select((e) => ['accounts.email', secret(e, 'password')]);
      await counted(() => first.unionAll(later as never) as never as Rows, unnamed);
    });

    it('counts the columns past a common table expression column list shorter than its body, which keep their own names on Postgres', async () => {
      await counted(
        () => db.with('c(a)' as never, (q: any) => q.selectFrom('accounts').select((e: any) => ['id', secret(e, 'password' as never)])).selectFrom('c' as never).select('c.password' as never) as never as Rows,
        /^\[marmeon:D9\] /,
      );
    });

    it('refuses raw SQL text in a select list next to a secret(), in a derived table and across a set operation, and runs builder forms', async () => {
      const raw = /^\[marmeon:D10\] (This query|A set operation \(union, intersect, except\) of this query) reads a value with secret\(\) next to raw SQL text in its select list .* eb\.lit\(\) for a number/;
      const comma = db.selectFrom('accounts').select((e) => [sql`email as password, 1`.as('x'), secret(e, 'password')]);
      await counted(() => db.selectFrom(comma.as('d')).select('d.password:1' as never) as never as Rows, raw);
      const nested = db.selectFrom('accounts').select((e) => [e(sql`email as password, 1`, '+', sql.lit(1)).as('x'), secret(e, 'password')]);
      await counted(() => db.selectFrom(nested.as('d')).select('d.password:1' as never) as never as Rows, raw);
      // A comment opened in one column and closed in the next swallows the comma between them.
      const swallowed = db.selectFrom('accounts').select((e) => [sql`'a' /*`.as('x'), sql`*/ email as password`.as('y'), secret(e, 'password')]);
      await counted(() => db.selectFrom(swallowed.as('d')).select('d.password' as never) as never as Rows, raw);
      const first = db.selectFrom('users').select([sql`'a', 'b'`.as('y'), 'users.name as z']).where('users.id', '=', -1);
      const later = db.selectFrom('accounts').select((e) => [secret(e, 'password'), 'accounts.email']);
      await counted(() => first.unionAll(later as never) as never as Rows, raw);
      await counted(() => db.selectFrom('accounts').select((e) => [sql<number>`0`.as('depth'), secret(e, 'password')]) as never as Rows, raw);
      await counted(() => db.selectFrom('accounts').select((e) => [sql.lit('a').as('depth'), secret(e, 'password')]) as never as Rows, raw);
      // The builder forms compile to one value or name each: they run, and the value stays hidden.
      const rows = await db
        .selectFrom('accounts')
        .select((e) => [e.lit(0).as('depth'), e('accounts.id', '+', 1).as('next'), sql.ref('accounts.email').as('mail'), e.val('v').as('v'), secret(e, 'password')])
        .where('id', '=', id)
        .execute();
      expect(rows[0]).toMatchObject({ next: id + 1, mail: 'ada@example.com', v: 'v' });
      expect(Number(rows[0]!.depth)).toBe(0);
      expect(rows[0]!.password).toBe(HASH);
      expect(JSON.stringify(rows)).not.toContain(HASH);
    });

    it('refuses a derived table or common table expression that reads with secret() under a name another of its columns has', async () => {
      const twin = () => db.selectFrom('accounts').select((e) => ['accounts.email as password', secret(e, 'accounts.password')]);
      await counted(() => db.selectFrom(twin().as('d')).select('d.password:1' as never) as never as Rows, twice);
      await counted(() => db.selectFrom(twin().as('d')).select('password:1' as never) as never as Rows, twice);
      await counted(() => db.selectFrom(twin().as('d')).select(sql.ref('d.password:1').as('leak')) as never as Rows, twice);
      await counted(() => db.with('d', () => twin()).selectFrom('d').select('d.password:1' as never) as never as Rows, twice);
    });

    it('is refused by the guard when the first select has no name for the column that a later operand reads with secret()', async () => {
      const unnamed = db.selectFrom('accounts').select(['id', sql<string>`'x'` as never]).where('id', '=', -1);
      await expect((unnamed.union(later() as never) as never as { execute(): Promise<unknown> }).execute()).rejects.toThrow(/^\[marmeon:D9\] /);
    });
  });

  describe('with a result plugin', () => {
    const lost = /^\[marmeon:D10\] The rows of this query lost the protection of the value read with secret\(\) as "password"/;
    const notSent = /^\[marmeon:D10\] This query reads a value with secret\(\), and a result plugin that rebuilds rows .* the query was not sent\./;
    const create = () => new ParseJSONResultsPlugin({ objectStrategy: 'create' });
    const query = (executor: Kysely<AccountTables>) => executor.selectFrom('accounts').select((eb) => ['id', 'email', secret(eb, 'password')]).where('id', '=', id);

    it('refuses CamelCasePlugin before the query is sent, whether or not a row would come back', async () => {
      await expect(query(db.withPlugin(new CamelCasePlugin())).execute()).rejects.toThrow(notSent);
      await expect(query(db.withPlugin(new CamelCasePlugin())).where('id', '=', -1).execute()).rejects.toThrow(notSent);
    });

    it('refuses CamelCasePlugin inside a transaction', async () => {
      await expect(db.transaction().execute((trx) => query(trx.withPlugin(new CamelCasePlugin())).execute())).rejects.toThrow(notSent);
    });

    it.skipIf(driver === 'mysql')('sends no write with a returning that CamelCasePlugin would rebuild', async () => {
      const insert = db.withPlugin(new CamelCasePlugin()).insertInto('accounts').values({ email: 'grace@example.com', password: HASH }).returning((eb) => ['email', secret(eb, 'password')]);
      await expect(insert.execute()).rejects.toThrow(notSent);
      expect(await db.selectFrom('accounts').select('email').execute()).toEqual([{ email: 'ada@example.com' }]);
    });

    it("refuses rows that ParseJSONResultsPlugin({ objectStrategy: 'create' }) rebuilt", async () => {
      await expect(query(db.withPlugin(create())).execute()).rejects.toThrow(lost);
    });

    it.skipIf(driver === 'pgsql')("refuses a streamed chunk that ParseJSONResultsPlugin({ objectStrategy: 'create' }) rebuilt", async () => {
      // The fixtures' Postgres driver has no cursor.
      const run = async () => {
        for await (const row of query(db.withPlugin(create())).stream()) void row;
      };
      await expect(run()).rejects.toThrow(lost);
    });

    it.skipIf(driver === 'mysql')('refuses a write with a returning and rolls it back inside a transaction', async () => {
      const insert = (trx: Kysely<AccountTables>) => trx.withPlugin(create()).insertInto('accounts').values({ email: 'grace@example.com', password: HASH }).returning((eb) => ['email', secret(eb, 'password')]).execute();
      await expect(connections.transaction(() => insert(connections.get<AccountTables>()))).rejects.toThrow(/The write has run; connections.transaction\(\) rolls it back when this error leaves the callback\./);
      expect(await db.selectFrom('accounts').select('email').execute()).toEqual([{ email: 'ada@example.com' }]);
    });

    describe('while the schema is not loaded yet', () => {
      let restore = () => {};
      beforeEach(() => {
        restore = unfresh(connections);
      });
      afterEach(() => restore());

      /** What a plugin that copies every own property of a row, hidden ones too, hands back. */
      const copying: KyselyPlugin = {
        transformQuery: ({ node }) => node,
        transformResult: async ({ result }) => ({ ...result, rows: result.rows.map((row) => Object.fromEntries(Object.getOwnPropertyNames(row).map((name) => [name, (row as Record<string, unknown>)[name]]))) }),
      };
      const refused = async (run: () => Promise<unknown>) => {
        const error = await run().then(() => undefined, (thrown: Error) => thrown);
        expect(error?.message).toMatch(lost);
        expect(error?.message).not.toContain(HASH);
      };

      it("refuses rows that ParseJSONResultsPlugin({ objectStrategy: 'create' }) rebuilt", async () => {
        await refused(() => query(db.withPlugin(create())).execute());
      });

      it('refuses rows inside a transaction', async () => {
        await refused(() => db.transaction().execute((trx) => query(trx.withPlugin(create())).execute()));
      });

      it.skipIf(driver === 'pgsql')('refuses a streamed chunk', async () => {
        await refused(async () => {
          for await (const row of query(db.withPlugin(create())).stream()) void row;
        });
      });

      it('refuses rows that a plugin copied with their hidden properties made enumerable', async () => {
        await refused(() => query(db.withPlugin(copying)).execute());
      });
    });

    it('refuses the rows of a CamelCasePlugin subclass after the statement ran, not before', async () => {
      class Camel extends CamelCasePlugin {}
      await expect(query(db.withPlugin(new Camel())).execute()).rejects.toThrow(lost);
    });

    it('keeps the rows of a CamelCasePlugin subclass whose transformResult returns them unchanged', async () => {
      class Keeping extends CamelCasePlugin {
        override async transformResult(args: Parameters<CamelCasePlugin['transformResult']>[0]) {
          return args.result;
        }
      }
      const row = await query(db.withPlugin(new Keeping())).executeTakeFirstOrThrow();
      expect(row.password).toBe(HASH);
      expect(JSON.stringify(row)).not.toContain(HASH);
    });

    it('keeps rows that a plugin leaves in place, with the value readable and hidden', async () => {
      const noop: KyselyPlugin = { transformQuery: ({ node }) => node, transformResult: async ({ result }) => result };
      for (const plugin of [noop, new ParseJSONResultsPlugin()]) {
        const row = await query(db.withPlugin(plugin)).executeTakeFirstOrThrow();
        expect(row.password).toBe(HASH);
        expect(JSON.stringify(row)).not.toContain(HASH);
      }
    });

    it('passes an empty result of a plugin that keeps the rows', async () => {
      expect(await query(db.withPlugin(new ParseJSONResultsPlugin())).where('id', '=', -1).execute()).toEqual([]);
    });
  });
});

describe.each(drivers)('a value read with secret() next to a relation on %s', (driver) => {
  let connections: Connections;
  let close: () => Promise<void>;
  let db: Kysely<FixtureTables>;

  beforeAll(async () => {
    ({ connections, close } = await freshConnections(driver));
    await new Migrator({ modules: [{ name: 'auth', migrations: fixtures('auth') }, { name: 'keys', migrations: fixtures('relations-secrets') }], root: '/' } as unknown as Application, connections).migrate();
    db = connections.get<FixtureTables>();
  });
  afterAll(() => close());

  it('hides only the secret and keeps the relation\'s JSON', async () => {
    const { id } = await db.insertInto('users').values({ name: 'Ada', email: 'ada@example.com' }).returning('id').executeTakeFirstOrThrow();
    await db.insertInto('api_keys').values({ user_id: id, name: 'cli', token: 'the-secret-token' }).execute();
    const row = await db.selectFrom('api_keys').select((eb) => ['name', secret(eb, 'token')]).with('user', (q) => q.select('name')).executeTakeFirstOrThrow();
    expect(row.token).toBe('the-secret-token');
    expect(JSON.parse(JSON.stringify(row))).toEqual({ name: 'cli', user: { name: 'Ada' } });
    expect(Object.keys(row).sort()).toEqual(['name', 'user']);
  });

  it('keeps a relation next to a secret() through a plugin added later, on warm metadata — as a derived table and in a transaction too', async () => {
    const noop: KyselyPlugin = { transformQuery: ({ node }) => node, transformResult: async ({ result }) => result };
    const { id } = await db.insertInto('users').values({ name: 'Bea', email: 'bea@example.com' }).returning('id').executeTakeFirstOrThrow();
    await db.insertInto('api_keys').values({ user_id: id, name: 'ci', token: 'bea-token' }).execute();
    const query = (on: Kysely<FixtureTables>) =>
      on.selectFrom('api_keys').select((e) => ['api_keys.id', secret(e, 'api_keys.token')]).where('api_keys.user_id', '=', id).with('user', (q) => q.select('name'));
    await query(db).execute();
    for (const rows of [
      await query(db).withPlugin(noop).execute(),
      await query(db.withPlugin(noop)).execute(),
      await db.transaction().execute((trx) => query(trx).withPlugin(noop).execute()),
    ]) {
      expect(rows[0]!.token).toBe('bea-token');
      expect(JSON.parse(JSON.stringify(rows[0]))).toMatchObject({ user: { name: 'Bea' } });
      expect(JSON.stringify(rows)).not.toContain('bea-token');
    }
    const derived = await (db.selectFrom(query(db).as('d')).select(((e: any) => ['d.id', secret(e, 'd.token' as never), 'd.user']) as never).withPlugin(noop) as any).execute();
    expect(derived[0].token).toBe('bea-token');
    expect(JSON.stringify(derived)).not.toContain('bea-token');
  });

  it('refuses raw SQL text in the select of a relation next to a secret(), before it is sent', () => {
    const query = db.selectFrom('api_keys').select((eb) => ['name', secret(eb, 'token')]).with('user', (q) => q.select(['name', sql<string>`'a' /*`.as('x')] as never));
    expect(() => query.compile()).toThrow(/^\[marmeon:D10\] This query reads a value with secret\(\) next to raw SQL text in its select list/);
  });
});
