import { rmSync } from 'node:fs';
import type { Application, ModuleDefinition } from '@marmeon/core';
import {
  AliasNode,
  CamelCasePlugin,
  ColumnNode,
  FunctionNode,
  IdentifierNode,
  ParensNode,
  SelectionNode,
  SelectQueryNode as SelectNode,
  ValueNode,
  RawNode,
  ColumnUpdateNode,
  CommonTableExpressionNameNode,
  CommonTableExpressionNode,
  WithNode,
  type UpdateQueryNode,
  OperationNodeTransformer,
  TableNode,
  type InsertQueryNode,
  type Kysely,
  type KyselyPlugin,
  type SelectQueryNode,
} from 'kysely';
import { MANY } from './placeholders.ts';
import { guardSecrets, outputName } from './secret-guard.ts';
import { afterAll, beforeAll, beforeEach, describe, expect, expectTypeOf, it } from 'vitest';
import { drivers, freshConnections, unfresh, otherDrivers } from './__fixtures__/databases.ts';
import type { FixtureTables } from './__fixtures__/tables.ts';
import {
  Migrator,
  Repository,
  secret,
  secretEquals,
  sql,
  type Connections,
  type Generated,
  type Secret,
  type RowOf,
  type Timestamp,
} from './index.ts';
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
    return this.query()
      .select((eb) => ['id', secret(eb, 'password')])
      .where('email', '=', email)
      .executeTakeFirst();
  }
}

const fixtures = (name: string) => new URL(`./__fixtures__/migrations/${name}/`, import.meta.url);
const modules: ModuleDefinition[] = [
  { name: 'auth', migrations: fixtures('auth') },
  { name: 'accounts', migrations: fixtures('accounts') },
];
// The app's root: the migrations come from the fixtures, so nothing is read from it, but it is a directory of its own and not `/`.
let root: string;

beforeAll(() => {
  root = workspaceTempDir('marmeon-secrets-app-');
});
afterAll(() => rmSync(root, { recursive: true, force: true }));
const migrator = (connections: Connections) => new Migrator({ modules, root } as unknown as Application, connections);
const HASH = '$argon2id$v=19$m=19456,t=2,p=1$c2FsdA$aGFzaA';

describe.each(otherDrivers)('secret columns on %s', (driver) => {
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

      return Object.fromEntries(
        [...tables.values()].flatMap((table) => {
          const secret = table.columns
            .filter((column) => column.secret)
            .map((column) => column.name)
            .sort();

          return secret.length > 0 ? [[table.name, secret]] : [];
        }),
      );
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
      projection: await new Migrator(
        { modules: [modules[1]!], root: workspaceTempDir('marmeon-secrets-') } as unknown as Application,
        connections,
      ).projection(),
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
    const joined = await db
      .selectFrom('users')
      .innerJoin('accounts', 'accounts.email', 'users.email')
      .selectAll('accounts')
      .select('users.name')
      .executeTakeFirstOrThrow();

    expect(joined).not.toHaveProperty('password');
    expect(joined).toMatchObject({ email: 'ada@example.com', name: 'Ada' });

    const derived = await db.selectFrom(db.selectFrom('accounts').selectAll().as('a')).selectAll().executeTakeFirstOrThrow();

    expect(derived).not.toHaveProperty('password');
    const cte = await db
      .with('a', (q) => q.selectFrom('accounts').selectAll())
      .selectFrom('a')
      .selectAll()
      .executeTakeFirstOrThrow();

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
    const both = await db
      .selectFrom('users')
      .innerJoin('accounts', 'accounts.email', 'users.email')
      .selectAll('users')
      .selectAll('accounts')
      .executeTakeFirstOrThrow();

    expect(both).not.toHaveProperty('password');
    expect(both).not.toHaveProperty('totp_secret');
    const inserted = await db
      .insertInto('accounts')
      .values({ email: 'grace@example.com', password: HASH })
      .returningAll()
      .execute();

    expect(inserted).toHaveLength(1);
    expect(inserted[0]).not.toHaveProperty('password');
    const updated = await db
      .updateTable('accounts')
      .set({ password: `${HASH}y` })
      .returningAll()
      .execute();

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
    const both = await db
      .selectFrom('accounts')
      .selectAll()
      .select((eb) => secret(eb, 'accounts.totp_secret'))
      .executeTakeFirstOrThrow();

    expect(both).toMatchObject({ totp_secret: 'JBSWY3DP' });
    expect(both).not.toHaveProperty('password');
  });

  describe('secretEquals()', () => {
    // A hex SHA-256, what a token's hash column holds.
    const TOKEN_HASH = 'b5bb9d8014a0f9b1d61e21e796d78dccdf1352f23cd32812f4850b878ae4944c';

    it('finds the row by the hash, in a select, an update and a delete, and returns no hash', async () => {
      const ada = await accounts.insert({ email: 'ada@example.com', password: HASH, recovery_code: TOKEN_HASH });

      await accounts.insert({ email: 'grace@example.com', password: HASH, recovery_code: `${TOKEN_HASH.slice(0, -1)}0` });
      const found = await db
        .selectFrom('accounts')
        .selectAll()
        .where((eb) => secretEquals(eb, 'recovery_code', TOKEN_HASH))
        .execute();

      expect(found).toEqual([ada]);
      expect(found[0]).not.toHaveProperty('recovery_code');
      expect(
        await db
          .selectFrom('accounts')
          .select('id')
          .where((eb) => secretEquals(eb, 'accounts.recovery_code', TOKEN_HASH.toUpperCase()))
          .execute(),
      ).toEqual([]);
      expect(
        await db
          .selectFrom('accounts')
          .select('id')
          .where((eb) => secretEquals(eb, 'recovery_code', 'f'.repeat(64)))
          .execute(),
      ).toEqual([]);

      const updated = await db
        .updateTable('accounts')
        .set({ email: 'ada@example.org' })
        .where((eb) => secretEquals(eb, 'recovery_code', TOKEN_HASH))
        .executeTakeFirst();

      expect(updated.numUpdatedRows).toBe(1n);
      const deleted = await db
        .deleteFrom('accounts')
        .where((eb) => secretEquals(eb, 'recovery_code', TOKEN_HASH))
        .executeTakeFirst();

      expect(deleted.numDeletedRows).toBe(1n);
      expect(await db.selectFrom('accounts').select('email').execute()).toEqual([{ email: 'grace@example.com' }]);
    });

    it('refuses a value that is no hash — a short secret can be guessed — without naming it', () => {
      const compare = (value: unknown) =>
        db
          .selectFrom('accounts')
          .select('id')
          .where((eb) => secretEquals(eb, 'recovery_code', value as string));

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
      const compiled = db
        .selectFrom('accounts')
        .select('id')
        .where((eb) => secretEquals(eb, 'recovery_code', TOKEN_HASH))
        .compile();

      expect(compiled.sql).not.toContain(TOKEN_HASH);
      expect(compiled.parameters).toContain(TOKEN_HASH);
    });
  });

  it('without the connection plugin, select-all would hand out the hash', async () => {
    await insertAda();
    const raw = await db.withoutPlugins().selectFrom('accounts').selectAll().executeTakeFirstOrThrow();

    expect(raw).toMatchObject({ password: HASH });
    // The infrastructure connection has none of the plugins either.
    expect(
      await connections.infrastructure<AccountTables>().selectFrom('accounts').selectAll().executeTakeFirstOrThrow(),
    ).toMatchObject({ password: HASH });
  });

  it('follows migrations on a live connection — a renamed secret stays secret', async () => {
    await migrator(connections).rollback({ steps: 1 });
    await db
      .insertInto('accounts')
      .values({ email: 'ada@example.com', password: HASH, api_secret: 'JBSWY3DP' } as never)
      .execute();
    expect(Object.keys(await db.selectFrom('accounts').selectAll().executeTakeFirstOrThrow()).sort()).toEqual([
      'created_at',
      'email',
      'id',
      'updated_at',
    ]);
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
});

describe.each(otherDrivers)('a plugin added to a single query on %s', (driver) => {
  /** Renames a column in whatever the query reads — runs after the connection's own plugins. */
  const rename = (from: string, to: string): KyselyPlugin => ({
    transformQuery: ({ node }) =>
      new (class extends OperationNodeTransformer {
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
      await expect(db.selectFrom('accounts').select('email').withPlugin(rename('email', 'password')).execute()).rejects.toThrow(
        'password',
      );
      await expect(db.selectFrom('accounts').select('email').withPlugin(rename('email', 'password')).execute()).rejects.toThrow(
        'password',
      );
      await expect(db.withPlugin(rename('email', 'password')).selectFrom('accounts').select('email').execute()).rejects.toThrow(
        'password',
      );
      // The same query without the secret stays as it was.
      await expect(db.selectFrom('accounts').select('email').withPlugin(rename('id', 'email')).execute()).resolves.toEqual([
        { email: 'ada@example.com' },
      ]);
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

      await expect(db.selectFrom('accounts').selectAll().withPlugin(camel).execute()).resolves.toMatchObject([
        { email: 'ada@example.com' },
      ]);
      await expect(db.selectFrom('accounts').select('email').withPlugin(camel).execute()).resolves.toEqual([
        { email: 'ada@example.com' },
      ]);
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
      const leak = db
        .selectFrom('accounts')
        .select('password' as never)
        .compile().query;
      const write = db.insertInto('accounts').values({ email: 'x@example.com', password: 'x' }).compile().query;

      fresh();
      await db.selectFrom('users').select('id').execute(); // fresh again
      const replay = (node: unknown): KyselyPlugin => ({
        transformQuery: () => node as never,
        transformResult: async ({ result }) => result,
      });

      await expect(db.selectFrom('accounts').select('email').withPlugin(replay(leak)).execute()).rejects.toThrow('password');
      await expect(
        db.insertInto('users').values({ name: 'Ada', email: 'a@example.com' }).withPlugin(replay(write)).execute(),
      ).rejects.toThrow('changed the tables it writes');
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
        transformQuery: ({ node }) => ({
          ...(node as SelectQueryNode),
          with: WithNode.create(CommonTableExpressionNode.create(CommonTableExpressionNameNode.create('gone'), gone as never)),
        }),
        transformResult: async ({ result }) => result,
      };
      const schemed: KyselyPlugin = {
        transformQuery: ({ node }) => ({ ...(node as InsertQueryNode), into: TableNode.createWithSchema('other', 'users') }),
        transformResult: async ({ result }) => result,
      };

      await expect(db.selectFrom('users').select('id').withPlugin(cte).execute()).rejects.toThrow('changed the tables it writes');
      await expect(
        db.insertInto('users').values({ name: 'Ada', email: 'a@example.com' }).withPlugin(schemed).execute(),
      ).rejects.toThrow('changed the tables it writes');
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

          (update.updates as ColumnUpdateNode[])[0] = ColumnUpdateNode.create(
            ColumnNode.create('email'),
            RawNode.create(['(select password from accounts)'], []),
          );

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
          .withRelation('accounts', { table: 'accounts', foreignKey: 'email', localKey: 'email' }, (q) =>
            q.select(['accounts.id']),
          )
          .execute(),
      );
      const outcome = await Promise.race([
        run.then(() => 'done'),
        new Promise((resolve) => setTimeout(() => resolve('hung'), 2000)),
      ]);

      expect(outcome).toBe('done');
    } finally {
      await close();
    }
  });
});

// On MySQL the SQL text is written with backticks (`quote`), and a statement that reads back with RETURNING or ON CONFLICT is asserted only as far as the check refuses it: MySQL has neither.
describe.each(drivers)('the check for secret columns on %s', (driver) => {
  let connections: Connections;
  let close: () => Promise<void>;
  let db: Kysely<any>;
  let statements = 0;
  // Counts what reaches the database: a refusal sends nothing.
  const counted: KyselyPlugin = {
    transformQuery: ({ node }) => node,
    transformResult: async ({ result }) => ((statements += 1), result),
  };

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
  const quote = (name: string) => (driver === 'mysql' ? `\`${name}\`` : `"${name}"`);
  const outcome = (run: () => { execute(): Promise<unknown> }) =>
    (async () => run().execute())().then(
      () => undefined,
      (error: Error) => error,
    );
  const refused = async (run: () => { execute(): Promise<unknown> }, what = 'accounts.password') => {
    const message = (await outcome(run))?.message;

    expect(message).toMatch(/^\[marmeon:D9\] /);
    expect(message).toContain(`selects ${what}, a secret column`);
    expect(statements).toBe(0);
  };
  const emails = async () =>
    (await db.selectFrom('accounts').select('email').orderBy('id').execute()).map((row: { email: string }) => row.email);

  it('refuses a secret column by name, qualified, through a table alias, under a selection alias and in another case', async () => {
    await refused(() => counting().selectFrom('accounts').select(['email', 'password']));
    await refused(() => counting().selectFrom('accounts').select('accounts.password'));
    await refused(() => counting().selectFrom('accounts as a').select('a.password'));
    await refused(() => counting().selectFrom('accounts').select('password as p'));
    await refused(() => counting().selectFrom('accounts').select('PASSWORD'), 'accounts.PASSWORD');
    await refused(() =>
      counting().selectFrom('users').innerJoin('accounts', 'accounts.email', 'users.email').select(['users.name', 'password']),
    );
  });

  it('refuses one in the returning of an insert, an update and a delete', async () => {
    // Each would change no row if it got through: the email is taken, and no row has the id -1.
    const taken = { email: 'ada@example.com', password: HASH };

    await refused(() =>
      counting()
        .insertInto('accounts')
        .values(taken)
        .onConflict((oc: any) => oc.column('email').doNothing())
        .returning(['id', 'password']),
    );
    await refused(() =>
      counting().updateTable('accounts').set({ email: 'grace@example.com' }).where('id', '=', -1).returning('accounts.password'),
    );
    await refused(() => counting().deleteFrom('accounts as a').where('a.id', '=', -1).returning('a.password'));
    expect(await emails()).toEqual(['ada@example.com']);
  });

  it('refuses one in the select list of a subquery, a common table expression and a derived table', async () => {
    await refused(() =>
      counting()
        .selectFrom('users')
        .select('name')
        .where('email', 'in', (eb: any) => eb.selectFrom('accounts').select('password')),
    );
    await refused(() =>
      counting()
        .selectFrom('users')
        .select('name')
        .orderBy((eb: any) => eb.selectFrom('accounts').select('password').limit(1)),
    );
    await refused(() =>
      counting()
        .with('c', (q: any) => q.selectFrom('accounts').select(['id', 'password']))
        .selectFrom('c')
        .select('c.id'),
    );
    await refused(() => counting().selectFrom(db.selectFrom('accounts').select('password').as('d')).select('d.password'));
  });

  it('refuses one in the returning of an update with a FROM, and spells out its returningAll() of the joined table', async () => {
    const update = () =>
      counting()
        .updateTable('users')
        .set({ name: 'Ada' })
        .from('accounts')
        .whereRef('accounts.email', '=', 'users.email')
        .where('users.id', '=', -1);

    await refused(() => update().returning(['users.id', 'accounts.password']));
    await refused(() =>
      counting()
        .updateTable('users')
        .set({ name: 'Ada' })
        .innerJoin('accounts', 'accounts.email', 'users.email')
        .where('users.id', '=', -1)
        .returning('accounts.password'),
    );
    // MySQL has no returning to spell out, and no UPDATE … FROM.
    if (driver === 'mysql') return;
    const all = update().returningAll('accounts');

    expect(all.compile().sql).toContain('"accounts"."email"');
    expect(all.compile().sql).not.toContain('password');
    // SQLite's returning reads no table of the FROM; Postgres runs it.
    if (driver === 'pgsql') expect(await all.execute()).toEqual([]);
  });

  it.runIf(driver === 'pgsql')('refuses one in the returning of a delete with a USING', async () => {
    await refused(() =>
      counting()
        .deleteFrom('users')
        .using('accounts')
        .whereRef('accounts.email', '=', 'users.email')
        .where('users.id', '=', -1)
        .returning('accounts.password'),
    );
  });

  it('refuses one under a selection alias written as sql.id(), through a table alias written as sql.id(), and from a FROM item in parentheses', async () => {
    await refused(() =>
      counting()
        .selectFrom('accounts')
        .select((eb: any) => eb.ref('password').as(sql.id('p'))),
    );
    const plain = db.withoutPlugins();
    const replayed = (node: unknown) => {
      const replay: KyselyPlugin = { transformQuery: () => node as never, transformResult: async ({ result }) => result };

      return () => counting().selectFrom('accounts').select('email').withPlugin(replay);
    };
    const aliased = plain.selectFrom('accounts as a').select('a.password').toOperationNode();
    const raw = AliasNode.create(TableNode.create('accounts'), sql.id('a').toOperationNode());

    await refused(replayed({ ...aliased, from: { ...aliased.from!, froms: [raw] } }), 'accounts.password');
    const select = plain.selectFrom('accounts').select('password').toOperationNode();

    await refused(replayed({ ...select, from: { ...select.from!, froms: [ParensNode.create(select.from!.froms[0]!)] } }));
  });

  it('refuses a selectAll() of a table that is no source of its own select, and of a name two sources have in other cases', async () => {
    const outer = (eb: any) =>
      eb.exists(eb.selectFrom('users').selectAll('accounts').whereRef('users.email', '=', 'accounts.email'));

    expect((await outcome(() => counting().selectFrom('accounts').select('email').where(outer)))?.message).toMatch(
      /^\[marmeon:D9\] This query selects all columns of "accounts", which is no table or alias of its own select/,
    );
    const cased = () =>
      counting()
        .selectFrom([db.selectFrom('users').select('users.id').as('U'), 'accounts as u'] as never)
        .selectAll('u' as never);

    expect((await outcome(cased))?.message).toMatch(
      /^\[marmeon:D9\] This query selects all columns of "u", which names "u" and "U", names that differ only in case/,
    );
    // One own source in another case: Postgres reads "U" as the outer users, so its * would carry the password.
    const lateral = () =>
      counting()
        .selectFrom('users as U')
        .innerJoinLateral(
          (eb) => eb.selectFrom(eb.selectFrom('accounts').select('accounts.id').as('u')).selectAll('U').as('l'),
          (join) => join.onTrue(),
        )
        .selectAll('l');

    expect((await outcome(lateral))?.message).toMatch(
      /^\[marmeon:D9\] This query selects all columns of "U", which names "U" and "u", names that differ only in case/,
    );
    expect(statements).toBe(0);
  });

  it("spells out a selectAll() that names its own source in another letter case, under the source's own name", async () => {
    const table = counting()
      .selectFrom('accounts as a')
      .selectAll('A' as never);

    expect(table.compile().sql).toContain(`${quote('a')}.${quote('email')}`);
    expect(table.compile().sql).not.toContain('password');
    const [row] = await table.execute();

    expect(row).toEqual(expect.objectContaining({ email: 'ada@example.com' }));
    expect(row).not.toHaveProperty('password');
    const derived = counting()
      .selectFrom(db.selectFrom('users').select('name').as('d'))
      .selectAll('D' as never);

    expect(derived.compile().sql).toContain(`${quote('d')}.*`);
    expect(await derived.execute()).toEqual([{ name: 'Ada' }]);
    // Refused where an outer table has the name exactly: a write's own tables count, with or without a returning.
    statements = 0;
    const inWrite = () =>
      counting()
        .updateTable('users as U')
        .set({ name: 'Ada' })
        .where((eb: any) => eb.exists(eb.selectFrom(eb.selectFrom('accounts').select('accounts.id').as('u')).selectAll('U')));

    expect((await outcome(inWrite))?.message).toMatch(
      /^\[marmeon:D9\] This query selects all columns of "U", which names "U" and "u", names that differ only in case/,
    );
    expect(statements).toBe(0);
  });

  it('walks a node of a kind it has no rule for, and checks the selects inside it', async () => {
    // Kysely compiles no such node, so the check is asked directly.
    const plain = db.withoutPlugins();
    const future = (inner: unknown) => ({ kind: 'FutureQueryNode', inner }) as never;

    await db.selectFrom('accounts').select('id').execute(); // loads the schema
    const metadata = connections.metadata();

    expect(() => guardSecrets(future(plain.selectFrom('accounts').select('password').toOperationNode()), metadata)).toThrow(
      /^\[marmeon:D9\] This query selects accounts\.password/,
    );
    expect(guardSecrets(future(plain.selectFrom('accounts').select('email').toOperationNode()), metadata).size).toBe(0);
  });

  it('spells out a column reference that a join writes into FROM as a table: the database reads it as one', async () => {
    const joined = () =>
      counting()
        .selectFrom('users')
        .innerJoin(
          (eb: any) => eb.ref('accounts').as('a'),
          (join: any) => join.onTrue(),
        );

    for (const query of [joined().selectAll(), joined().selectAll('a' as never)]) {
      const sent = query.compile().sql;

      expect(sent).toContain(`${quote('a')}.${quote('email')}`);
      expect(sent).not.toContain(`${quote('a')}.*`);
      const rows = await query.execute();

      expect(rows).toEqual([expect.objectContaining({ email: 'ada@example.com' })]);
      expect(JSON.stringify(rows)).not.toContain(HASH);
    }

    // On Postgres a qualified reference reads as a schema and a table.
    if (driver === 'pgsql') {
      const qualified = counting()
        .selectFrom('users')
        .innerJoin(
          (eb: any) => eb.ref('public.accounts').as('a'),
          (join: any) => join.onTrue(),
        )
        .selectAll();

      expect(qualified.compile().sql).toContain('"a"."email"');
      expect(JSON.stringify(await qualified.execute())).not.toContain(HASH);
    }
  });

  it('spells out a table that sql.table() or sql.id() names in FROM', async () => {
    const items = [sql.table('accounts').as('a'), sql.id('accounts').as('a'), sql`${sql.table('accounts')}`.as('a')];

    if (driver === 'pgsql') items.push(sql.id('public', 'accounts').as('a'));
    for (const item of items) {
      for (const query of [
        counting()
          .selectFrom(item as never)
          .selectAll(),
        (counting().selectFrom('users') as any).innerJoin(item, (join: any) => join.onTrue()).selectAll('a'),
      ]) {
        expect(query.compile().sql).toContain(`${quote('a')}.${quote('email')}`);
        expect(JSON.stringify(await query.execute())).not.toContain(HASH);
      }
    }
  });

  it('reads a table through brackets and an alias in either order', async () => {
    const plain = db.withoutPlugins();

    await db.selectFrom('accounts').select('id').execute(); // loads the schema
    const metadata = connections.metadata();
    const select = plain.selectFrom('accounts as u').selectAll().toOperationNode() as SelectQueryNode;
    const node = { ...select, from: { ...select.from!, froms: [ParensNode.create(select.from!.froms[0]!)] } } as SelectQueryNode;
    const [spelled] = [...guardSecrets(node, metadata).values()];
    const columns = JSON.stringify(spelled);

    expect(columns).toContain('"email"');
    expect(columns).not.toContain('password');
  });

  it('does not read a value: an object shaped like a node is data', () => {
    const shaped = {
      kind: 'SelectQueryNode',
      selections: [
        { kind: 'SelectionNode', selection: { kind: 'ColumnNode', column: { kind: 'IdentifierNode', name: 'password' } } },
      ],
      from: {
        kind: 'FromNode',
        froms: [
          {
            kind: 'TableNode',
            table: { kind: 'SchemableIdentifierNode', identifier: { kind: 'IdentifierNode', name: 'accounts' } },
          },
        ],
      },
    };

    expect(() =>
      db
        .updateTable('users')
        .set({ settings: JSON.stringify(shaped) })
        .where('name', '=', shaped as never)
        .compile(),
    ).not.toThrow();
  });

  it('gives the same verdict on the first query of a process, before the schema is loaded', async () => {
    const fresh = unfresh(connections);

    try {
      // Without a plugin of its own the query is deferred to the connection, which checks it once the schema is loaded.
      await expect(db.selectFrom('accounts').select('password').execute()).rejects.toThrow(
        /^\[marmeon:D9\] This query selects accounts\.password/,
      );
      if (driver !== 'mysql') {
        const taken = db
          .insertInto('accounts')
          .values({ email: 'ada@example.com', password: HASH })
          .onConflict((oc: any) => oc.column('email').doNothing());

        await expect(taken.returning('password').execute()).rejects.toThrow(/^\[marmeon:D9\] /);
      }

      await refused(() =>
        counting()
          .selectFrom('users')
          .select('name')
          .where('email', 'in', (eb: any) => eb.selectFrom('accounts').select('password')),
      );
    } finally {
      fresh();
    }

    await refused(() => counting().selectFrom('accounts').select('password'));
  });

  it.each(['warm', 'cold'] as const)('refuses a column that a later plugin renames to a secret one — %s', async (temperature) => {
    // Runs after the connection's own plugins: the connection checks what it hands on again.
    const rename: KyselyPlugin = {
      transformQuery: ({ node }) =>
        new (class extends OperationNodeTransformer {
          protected override transformColumn(column: ColumnNode): ColumnNode {
            return column.column.name === 'email' ? ColumnNode.create('password') : column;
          }
        })().transformNode(node),
      transformResult: async ({ result }) => result,
    };
    const fresh = temperature === 'cold' ? unfresh(connections) : undefined;

    try {
      await refused(() => counting().selectFrom('accounts').select('email').withPlugin(rename));
      await refused(() => counting().withPlugin(rename).selectFrom('accounts').select('email'));
    } finally {
      fresh?.();
    }
  });

  describe('in a relation', () => {
    const logins = (callback: (q: any) => any) =>
      counting()
        .selectFrom('users')
        .select('name')
        .withRelation('logins', { table: 'accounts', foreignKey: 'email', localKey: 'email' }, callback as never);
    const message = "withRelation('logins') selects accounts.password, a secret column — a relation never loads one.";

    it('refuses one by name, through a joined table and with secret()', async () => {
      for (const callback of [
        (q: any) => q.select(['email', 'password']),
        (q: any) => q.innerJoin('accounts as other', 'other.id', 'accounts.id').select(['accounts.email', 'other.password']),
        (q: any) => q.select((eb: any) => secret(eb, 'password' as never)),
      ]) {
        expect((await outcome(() => logins(callback)))?.message).toMatch(
          new RegExp(`^\\[marmeon:D9\\] ${message.replace(/[.()]/g, (char) => `\\${char}`)}`),
        );
        expect(statements).toBe(0);
      }
    });

    it('refuses one in a relation of one row too', async () => {
      const login = (callback: (q: any) => any) =>
        counting()
          .selectFrom('users')
          .select('name')
          .withRelation('login', { table: 'accounts', foreignKey: 'email', localKey: 'email', one: true }, callback as never);

      for (const callback of [
        (q: any) => q.select(['email', 'password']),
        (q: any) => q.select((eb: any) => ['email', secret(eb, 'password' as never)]),
      ]) {
        expect((await outcome(() => login(callback)))?.message).toMatch(
          /^\[marmeon:D9\] withRelation\('login'\) selects accounts\.password, a secret column — a relation never loads one/,
        );
        expect(statements).toBe(0);
      }
    });

    it('lets secret() read one after a relation, outside it', async () => {
      const hash = (eb: any) =>
        eb
          .selectFrom('accounts')
          .select((e: any) => secret(e, 'password' as never))
          .whereRef('accounts.email', '=', 'users.email')
          .as('hash');
      const rows = await logins((q: any) => q.select('email'))
        .select((eb: any) => hash(eb))
        .execute();

      expect(rows).toEqual([{ name: 'Ada', logins: [{ email: 'ada@example.com' }], hash: HASH }]);
    });

    it('checks the select of a relation whose argument is in parentheses', async () => {
      // Built without the guard and replayed: the argument of a relation is wrapped in parentheses, as an operand of a union is.
      const plain = db.withoutPlugins();
      const inner = ParensNode.create(plain.selectFrom('accounts').select('password').toOperationNode());
      const relation = FunctionNode.create(MANY, [inner, ValueNode.createImmediate('keys')]);
      const select = plain.selectFrom('accounts').select('id').toOperationNode();
      const node = {
        ...select,
        selections: [
          ...(select.selections ?? []),
          SelectionNode.create(AliasNode.create(relation, IdentifierNode.create('keys'))),
        ],
      };
      const replay: KyselyPlugin = { transformQuery: () => node as never, transformResult: async ({ result }) => result };
      const error = await outcome(() => counting().selectFrom('accounts').select('id').withPlugin(replay));

      expect(error?.message).toMatch(
        /^\[marmeon:D9\] keys selects accounts\.password, a secret column — a relation never loads one/,
      );
      expect(statements).toBe(0);
    });
  });

  it('lets secret() read one at the top level, in a subquery, in a common table expression and in the select of an insert', async () => {
    expect(
      await counting()
        .selectFrom('accounts')
        .select((eb: any) => ['email', secret(eb, 'password' as never)])
        .execute(),
    ).toEqual([{ email: 'ada@example.com', password: HASH }]);
    const hash = (eb: any) =>
      eb
        .selectFrom('accounts')
        .select((e: any) => secret(e, 'password' as never))
        .whereRef('accounts.email', '=', 'users.email')
        .as('hash');

    expect(
      await counting()
        .selectFrom('users')
        .select((eb: any) => ['name', hash(eb)])
        .execute(),
    ).toEqual([{ name: 'Ada', hash: HASH }]);
    const cte = counting().with('c', (q: any) =>
      q.selectFrom('accounts').select((e: any) => ['email', secret(e, 'password' as never)]),
    );

    expect(await cte.selectFrom('c').select('c.email').execute()).toEqual([{ email: 'ada@example.com' }]);
    await counting()
      .insertInto('accounts')
      .columns(['email', 'password'])
      .expression((eb: any) =>
        eb
          .selectFrom('accounts')
          .select((e: any) => [sql<string>`'grace@example.com'`.as('email'), secret(e, 'password' as never)]),
      )
      .execute();
    expect(
      await db
        .selectFrom('accounts')
        .select((eb: any) => ['email', secret(eb, 'password' as never)])
        .orderBy('id')
        .execute(),
    ).toEqual([
      { email: 'ada@example.com', password: HASH },
      { email: 'grace@example.com', password: HASH },
    ]);
    await db.deleteFrom('accounts').where('email', '=', 'grace@example.com').execute();
  });

  it('reads a table written as raw SQL in FROM', async () => {
    expect(
      await counting()
        .selectFrom(sql.table('users').as('u'))
        .select(sql<number>`count(*)`.as('n'))
        .execute(),
    ).toEqual([{ n: expect.anything() }]);
    expect(
      await counting()
        .selectFrom('users')
        .innerJoin(sql`${sql.table('accounts')}`.as('a'), (on: any) => on.onTrue())
        .select('users.email')
        .execute(),
    ).toHaveLength(1);
    expect(
      await counting()
        .selectFrom(sql`(select 1 as n from ${sql.table('users')})`.as('x'))
        .select(sql`x.n`.as('n'))
        .execute(),
    ).toHaveLength(1);
    expect(
      await counting()
        .selectFrom(sql`${sql.id('users')}`.as('u'))
        .select(sql<number>`count(*)`.as('n'))
        .execute(),
    ).toEqual([{ n: expect.anything() }]);
  });

  describe('spelling out select-all', () => {
    it('refuses select * over an item without a name next to a table with secret columns', async () => {
      const message = (
        await outcome(() =>
          counting()
            .selectFrom(['accounts', sql`(select 1 as n)`] as never)
            .selectAll(),
        )
      )?.message;

      expect(message).toMatch(
        /^\[marmeon:D9\] This query selects all columns of accounts, an item without a name, and cannot leave out the secret columns of accounts/,
      );
      expect(statements).toBe(0);
    });

    it('refuses select * over an item without a name next to a table without secret columns, whose newer columns it cannot leave out', async () => {
      const message = (
        await outcome(() =>
          counting()
            .selectFrom(['users', sql`(select 1 as n)`] as never)
            .selectAll(),
        )
      )?.message;

      expect(message).toMatch(
        /^\[marmeon:D9\] This query selects all columns of users, an item without a name, and cannot leave out the columns of users that the migrations do not describe/,
      );
      expect(statements).toBe(0);
    });

    it('spells out a table next to a derived table as its columns and the derived table as d.*', async () => {
      const query = counting()
        .selectFrom(['accounts', db.selectFrom('users').select('name').as('d')] as never)
        .selectAll();
      const sent = query.compile().sql;

      expect(sent).toContain(`${quote('accounts')}.${quote('email')}`);
      expect(sent).toContain(`${quote('d')}.*`);
      expect(sent).not.toContain('password');
      expect(await query.execute()).toEqual([expect.objectContaining({ email: 'ada@example.com', name: 'Ada' })]);
      expect((await query.execute())[0]).not.toHaveProperty('password');
    });

    it('spells out a common table expression named like a table as the table: the query fails at the database, and no row holds the secret', async () => {
      const query = counting()
        .with('users', (q: any) => q.selectFrom('accounts').select((e: any) => ['id', secret(e, 'password' as never)]))
        .selectFrom('users')
        .selectAll();

      expect(query.compile().sql).toContain(`${quote('users')}.${quote('name')}`);
      const error = await outcome(() => query);

      // The database's own error: the expression has no column "name".
      expect(error?.message).toMatch(/no such column|does not exist|Unknown column/);
      expect(error!.message).not.toContain(HASH);
    });
  });

  // The check reads a select list for a column it names, and nothing else: what these queries do with a secret column is their own,
  // like raw SQL. See docs/migrations.md#secret-columns.
  describe('what the check for secret columns does not cover', () => {
    it('a condition on a secret column', async () => {
      expect(await db.selectFrom('accounts').select('email').where('password', '=', HASH).execute()).toEqual([
        { email: 'ada@example.com' },
      ]);
    });

    it('a column of a derived table whose select read it with secret()', async () => {
      const derived = db.selectFrom(
        db
          .selectFrom('accounts')
          .select((e: any) => secret(e, 'password' as never))
          .as('d'),
      );

      expect(await derived.select('d.password').execute()).toEqual([{ password: HASH }]);
    });

    // SQLite has no value for a whole row.
    it.runIf(driver === 'pgsql')('a whole row as one value', async () => {
      expect(
        await db
          .selectFrom('accounts')
          .select((eb: any) => eb.fn('to_jsonb', [eb.table('accounts')]).as('r'))
          .execute(),
      ).toEqual([{ r: expect.objectContaining({ password: HASH }) }]);
    });

    it('an expression over it', async () => {
      expect(
        await db
          .selectFrom('accounts')
          .select((eb: any) => eb.fn('upper', ['password']).as('p'))
          .execute(),
      ).toEqual([{ p: HASH.toUpperCase() }]);
    });

    it('sql.ref() of it in a select list', async () => {
      expect(await db.selectFrom('accounts').select(sql.ref('password').as('p')).execute()).toEqual([{ p: HASH }]);
    });

    it('a set() that copies it into another column', async () => {
      const copy = db.insertInto('accounts').values({ email: 'copy@example.com', password: `${HASH}copy` });
      // MySQL has no RETURNING: the id is the insert id.
      const id =
        driver === 'mysql'
          ? Number((await copy.executeTakeFirstOrThrow()).insertId)
          : (await copy.returning('id').executeTakeFirstOrThrow()).id;

      try {
        await db
          .updateTable('accounts')
          .set((eb: any) => ({ email: eb.ref('password') }))
          .where('id', '=', id)
          .execute();
        expect(await db.selectFrom('accounts').select('email').where('id', '=', id).execute()).toEqual([
          { email: `${HASH}copy` },
        ]);
      } finally {
        await db.deleteFrom('accounts').where('id', '=', id).execute();
      }
    });
  });
});

describe('the check for secret columns, on a node built by hand', () => {
  it('reads a name from an alias or a column, and nothing else — never throwing', () => {
    expect(outputName(AliasNode.create(ColumnNode.create('x'), IdentifierNode.create('a')))).toBe('a');
    expect(outputName(AliasNode.create(ColumnNode.create('x'), sql.id('a').toOperationNode()))).toBe('a');
    expect(outputName(AliasNode.create(ColumnNode.create('x'), sql.id('a', 'b').toOperationNode()))).toBeUndefined();
    for (const junk of [{ kind: 'ReferenceNode' }, { kind: 'AliasNode' }, { kind: 'ColumnNode', column: 7 }, { kind: 'Nothing' }])
      expect(outputName(junk as never)).toBeUndefined();
  });

  const all = (table: string) => ({
    ...SelectNode.createFrom([TableNode.create(table)]),
    selections: [SelectionNode.createSelectAll()],
  });

  it('refuses a select-all of a table whose every column is secret, and of one whose columns the migrations do not list', () => {
    // Migrations that know `kinds` (the table's column names; none: the catalog does not list it) and `secret` columns of it.
    const run = (table: string, kinds: readonly string[] | undefined, secret: readonly string[]) => {
      const metadata = {
        managed: true,
        kinds: new Map(kinds ? [[table, new Map(kinds.map((column) => [column, 'string']))]] : []),
        secrets: new Map([[table, new Set(secret)]]),
      };

      return () => guardSecrets(all(table) as never, metadata as never);
    };

    expect(run('safes', ['key'], ['key'])).toThrow(
      /^\[marmeon:D9\] This query selects all columns of safes, and every one is a secret column/,
    );
    expect(run('ghost', undefined, ['key'])).toThrow(
      /^\[marmeon:D9\] This query selects all columns of ghost, and cannot leave out the secret columns of ghost/,
    );
    expect(run('safes', ['id', 'key'], ['key'])().size).toBe(1);
  });
});

// The MySQL cases run in `pnpm test:mysql`, which sets MARMEON_TEST_MYSQL_URL.
describe.each(drivers)('secret columns in a relation on %s', (driver) => {
  let connections: Connections;
  let close: () => Promise<void>;
  let db: Kysely<AccountTables>;

  beforeAll(async () => {
    ({ connections, close } = await freshConnections(driver));
    await migrator(connections).migrate();
    db = connections.get<AccountTables>();
    await db.insertInto('users').values({ name: 'Ada', email: 'ada@example.com' }).execute();
    await db
      .insertInto('accounts')
      .values({ email: 'ada@example.com', password: HASH, totp_secret: 'JBSWY3DP', recovery_code: 'recover-me' })
      .execute();
  });
  afterAll(() => close());

  const users = () => db.selectFrom('users').select('users.name');
  const relation = (callback: (q: any) => any) =>
    users().withRelation('accounts', { table: 'accounts', foreignKey: 'email', localKey: 'email' }, callback);

  it.each([
    ['selectAll()', (q: any) => q.selectAll()],
    ['selectAll() of the table', (q: any) => q.selectAll('accounts')],
    ['selectAll() next to a column', (q: any) => q.selectAll().select('accounts.id as number')],
    ['the columns it names', (q: any) => q.select(['accounts.id', 'accounts.email'])],
  ])('leaves the secret columns out of the JSON of a relation that selects %s', async (_label, callback) => {
    const [ada] = await relation(callback).execute();

    expect(ada!.accounts).toHaveLength(1);
    const text = JSON.stringify(ada);

    for (const leaked of [HASH, 'JBSWY3DP', 'recover-me', 'password', 'totp_secret', 'recovery_code'])
      expect(text).not.toContain(leaked);
    expect(ada!.accounts[0]).toMatchObject({ email: 'ada@example.com' });
  });

  // A plugin added after the connection's own hands on another node (a copy, a renamed one): the relations were turned into JSON already,
  // and on MySQL each ordered one carries a window whose order is the relation's own — ordering by a secret column is allowed, reading it is not.
  describe('through a plugin that hands on another node', () => {
    const peers = (target: Kysely<any>, callback: (q: any) => any) =>
      target
        .selectFrom('accounts')
        .select('accounts.email')
        .withRelation('peers', { table: 'accounts', foreignKey: 'created_at', localKey: 'created_at' }, callback)
        .where('accounts.email', 'like', 'peer-%')
        .orderBy('accounts.email');
    const copying = () =>
      (db as Kysely<any>).withPlugin({
        transformQuery: ({ node }) => ({ ...node }),
        transformResult: async ({ result }) => result,
      });
    const camel = () => (db as Kysely<any>).withPlugin(new CamelCasePlugin());

    beforeAll(async () => {
      const at = new Date('2026-01-01T00:00:00.000Z');

      await db
        .insertInto('accounts')
        .values([
          { email: 'peer-a@example.com', password: 'p1', created_at: at },
          { email: 'peer-b@example.com', password: 'p3', created_at: at },
          { email: 'peer-c@example.com', password: 'p2', created_at: at },
        ] as never)
        .execute();
    });

    it.each([
      ['a plugin that copies the node', copying],
      ['CamelCasePlugin', camel],
    ])('runs a relation ordered by a secret column through %s, sorted, without the key or the secret', async (_label, plugin) => {
      const rows = await peers(plugin(), (q) => q.select(['accounts.email']).orderBy('accounts.password', 'desc')).execute();

      expect(rows).toHaveLength(3);
      for (const row of rows)
        expect(row.peers.map((peer: any) => peer.email)).toEqual([
          'peer-b@example.com',
          'peer-c@example.com',
          'peer-a@example.com',
        ]);
      const text = JSON.stringify(rows);

      for (const leaked of ['__marmeon', 'p1', 'p2', 'p3', 'password']) expect(text).not.toContain(leaked);
    });

    it.each([
      ['a plugin that copies the node', copying],
      ['CamelCasePlugin', camel],
    ])('still refuses a relation that selects the secret through %s', async (_label, plugin) => {
      await expect(
        peers(plugin(), (q) => q.select(['accounts.password']).orderBy('accounts.password')).execute(),
      ).rejects.toThrow(/password/);
    });
  });

  it.each(['warm', 'cold'] as const)(
    'refuses a secret column that a relation names, by its own name, through an alias or with secret() (%s)',
    async (temperature) => {
      const fresh = temperature === 'cold' ? unfresh(connections) : undefined;

      try {
        await expect(relation((q) => q.select(['accounts.password'])).execute()).rejects.toThrow(/password/);
        await expect(relation((q) => q.select(['accounts.password as pw'])).execute()).rejects.toThrow(/password/);
        await expect(
          relation((q) => q.select((eb: any) => [secret(eb as never, 'accounts.password' as never)])).execute(),
        ).rejects.toThrow(/password/);
        await expect(
          relation((q) =>
            q
              .select(['accounts.id'])
              .orderBy('accounts.id')
              .select((eb: any) => eb.ref('accounts.totp_secret').as('t')),
          ).execute(),
        ).rejects.toThrow(/totp_secret/);
      } finally {
        fresh?.();
      }
    },
  );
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
  const hashed = accountsDb
    .selectFrom('accounts')
    .select('id')
    .where((eb) => secretEquals(eb, 'password', 'hash'));

  expectTypeOf(await hashed.executeTakeFirst()).toEqualTypeOf<{ id: number } | undefined>();
  accountsDb.deleteFrom('accounts').where((eb) => secretEquals(eb, 'accounts.password', 'hash'));
  accountsDb
    .selectFrom('accounts')
    .select('id')
    // @ts-expect-error — `email` is not secret: compare it with where()
    .where((eb) => secretEquals(eb, 'email', 'ada@example.com'));
  accountsDb
    .selectFrom('accounts')
    .select('id')
    // @ts-expect-error — the value is the column's type
    .where((eb) => secretEquals(eb, 'password', 42));

  // Kysely's `selectAll()` type keeps the key as `never` (the runtime drops it).
  const all = await accountsDb.selectFrom('accounts').selectAll().executeTakeFirstOrThrow();

  expectTypeOf(all.password).toEqualTypeOf<never>();
}
