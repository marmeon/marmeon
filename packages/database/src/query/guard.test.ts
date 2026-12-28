import { join as joinPath } from 'node:path';
import { outsideTransaction } from '@marmeon/core';
import { channels, type DbQueryMessage } from '@marmeon/core/diagnostics';
import { sql, type Kysely } from 'kysely';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { appOf, drivers, freshConnections, freshDatabase, silent, unfresh } from '../__fixtures__/databases.ts';
import type { ConnectionOptions } from '../config.ts';
import { Connections, type QueryEvent } from '../connections.ts';
import { Migrator } from '../migrations/migrator.ts';
import type { ProjectedColumn, SchemaProjection } from '../schema/projection.ts';
import { workspaceTempDir } from '../../../../scripts/test/temp-dir.js';
import type { TwinTables } from './__fixtures__/twins.ts';
import { readsOn, sql as ourSql } from './builder.ts';
import { databaseOf } from './database.ts';
import {
  column,
  compare,
  equalsHash,
  inList,
  join,
  order,
  output,
  param,
  revealed,
  select,
  source,
  type ExpressionNode,
  type JoinType,
  type SelectNode,
  type Source,
} from './nodes.ts';
import { countOf, related } from './relations.ts';
import { Repository } from './repository.ts';
import { render } from './render.ts';
import { runStatement } from './statement.ts';
import type { Reads } from './types.ts';

// The cases on Postgres and MySQL run in `pnpm test:pgsql` and `pnpm test:mysql`, which set MARMEON_TEST_PGSQL_URL and
// MARMEON_TEST_MYSQL_URL.

const migrations = new URL('./__fixtures__/migrations/', import.meta.url);

class Users extends Repository<'twin_users', TwinTables> {
  static table = 'twin_users' as const;
}
// Joined at run time: a scanner takes a literal of this shape for a token.
const HASH = 'ab'.repeat(32);
const BASE64URL = 'Zm9vYmFyQmF6-_x'.repeat(3).slice(0, 43);
const BYTES = Uint8Array.from({ length: 32 }, (_, index) => index);
const UUID = '019a0000-0000-7000-8000-00000000000a';
const UNKNOWN = 'The query holds a part this renderer does not know, so it was not sent.';
const MADE_BY_METHODS = 'The objects of a query are made by its methods.';

const NOT_SENT = 'The query was not sent.';
const D9 = '[marmeon:D9] twin_users.token';
const SORTS = `this query sorts by it or by what is computed from it. The order of the rows tells what a secret holds, so reveal() and equalsHash() are refused here too: select the column with reveal() and sort in your code. ${NOT_SENT}`;
const REFUSAL = {
  output: `${D9} is a secret column, and this query selects it without asking. Read it with reveal() where its value is needed, or compare a hash with equalsHash(). ${NOT_SENT}`,
  condition: `${D9} is a secret column, and this query has a condition on it without asking. Compare a hash with equalsHash(), or ask for the column with reveal(). ${NOT_SENT}`,
  order: `${D9} is a secret column, and ${SORTS}`,
};
const NO_HASH =
  'equalsHash() takes the hash of a random token or a keyed MAC: at least 32 printable ASCII characters without a space, or at least 16 bytes. A shorter secret can be guessed: check it in your code.';

describe.each(drivers)('secret columns in a read, on %s', (driver) => {
  let connections: Connections;
  let app: ReturnType<typeof appOf>;
  let drop: () => Promise<void>;
  let options: ConnectionOptions;
  let root: string;
  let db: Kysely<any>;
  let log: QueryEvent[];
  let stop: () => void;
  const reads: Reads<TwinTables> = readsOn<TwinTables>(() => connections.get());
  /** As a JavaScript caller or a cast sees it. */
  const loose = reads as unknown as Reads<any> & { from(given: unknown): any };

  beforeAll(async () => {
    root = workspaceTempDir('marmeon-query-guard-');
    const fresh =
      driver === 'sqlite'
        ? { options: { driver: 'sqlite' as const, database: joinPath(root, 'app.sqlite') }, drop: async () => {} }
        : await freshDatabase(driver);

    drop = fresh.drop;
    options = fresh.options;
    app = appOf([{ name: 'twins', migrations }], root);
    connections = new Connections({ connections: { default: fresh.options }, root, logger: silent, app });
    await new Migrator(app, connections).migrate();
    db = connections.get();
    const nothing = {
      email: null,
      age: null,
      active: null,
      price: null,
      wide: null,
      whole: null,
      big: null,
      ratio: null,
      seen_at: null,
      born_on: null,
      ref: null,
      raw: null,
      data: null,
      token: null,
      deleted_at: null,
    };

    await db
      .insertInto('twin_users')
      .values([
        {
          ...nothing,
          id: 1,
          name: 'ada',
          email: 'ada@x.io',
          age: 36,
          active: true,
          price: '12.50',
          wide: '2.2500',
          big: 4,
          ratio: 1.5,
          seen_at: new Date('2026-10-01T12:00:00Z'),
          born_on: '1815-12-10',
          ref: UUID,
          raw: Buffer.from(BYTES),
          data: JSON.stringify({ a: 1 }),
          token: HASH,
        },
        { ...nothing, id: 2, name: 'bob', raw: Buffer.alloc(32, 7), token: BASE64URL },
        { ...nothing, id: 3, name: 'cid' },
      ])
      .execute();
    await db
      .insertInto('twin_posts')
      .values([
        { id: 1, user_id: 1, title: HASH, views: 1 },
        { id: 2, user_id: null, title: 'without a user', views: 0 },
      ])
      .execute();
  });
  afterAll(async () => {
    await connections.destroy();
    await drop();
  });
  beforeEach(() => {
    stop?.();
    log = [];
    stop = connections.onQuery((event) => void log.push(event));
  });

  const users = () => loose.from('twin_users');
  const ids = async (condition: (u: any) => any) =>
    (
      await users()
        .where(condition)
        .orderBy((u: any) => u.id)
        .select((u: any) => ({ id: u.id }))
        .rows()
    ).map((row: any) => row.id as number);
  /** Refused with `message` by the time the rows are asked for, and nothing sent. */
  const refused = async (run: () => unknown, message: string, what = '') => {
    log.length = 0;
    await expect((async () => await run())(), what).rejects.toThrow(new TypeError(message));
    expect(log, what).toEqual([]);
  };
  const published = () => connections.metadata().projection!;
  /** The published schema with these columns of `twin_users` marked secret, as a later migration would leave it. */
  const marked = (...names: string[]): SchemaProjection => {
    const before = published();
    const table = before.tables.get('twin_users')!;
    const columns = table.columns.map((c): ProjectedColumn => (names.includes(c.name) ? { ...c, secret: true } : c));

    return { ...before, tables: new Map([...before.tables, ['twin_users', { ...table, columns }]]) };
  };

  describe('asked for by name', () => {
    it('reads the hash at sign-in with `reveal()`', async () => {
      const row = await reads
        .from('twin_users')
        .where((u) => u.email.eq('ada@x.io'))
        .select((u) => ({ id: u.id, token: u.token.reveal() }))
        .first();

      expect(row).toEqual({ id: 1, token: HASH });
      expect(log).toHaveLength(1);
    });

    it('reads every class revealed back as it was written, and finds its row again', async () => {
      const names = [
        'name',
        'age',
        'active',
        'price',
        'wide',
        'big',
        'ratio',
        'seen_at',
        'born_on',
        'ref',
        'raw',
        'data',
        'token',
      ];
      const long = 'n'.repeat(32);

      await db.updateTable('twin_users').set({ name: long }).where('id', '=', 1).execute();
      const plain = await users()
        .where((u: any) => u.id.eq(1))
        .firstOrThrow();
      const before = published();

      connections.publish(marked(...names));
      try {
        const row = await users()
          .where((u: any) => u.id.eq(1))
          .select((u: any) => Object.fromEntries(names.map((name) => [name, u[name].reveal()])))
          .firstOrThrow();

        expect(row).toEqual({ ...Object.fromEntries(names.map((name) => [name, plain[name]])), token: HASH, raw: row.raw });
        expect(Uint8Array.from(row.raw as Uint8Array)).toEqual(BYTES);
        for (const name of names.filter((name) => name !== 'data'))
          expect(await ids((u) => u[name].reveal().eq(row[name])), name).toEqual([1]);
        for (const name of ['name', 'token', 'raw']) expect(await ids((u) => u[name].equalsHash(row[name])), name).toEqual([1]);
      } finally {
        connections.publish(before);
        await db.updateTable('twin_users').set({ name: 'ada' }).where('id', '=', 1).execute();
      }
    });
  });

  describe('what is computed from a revealed column', () => {
    const u = source('twin_users', 'u', true);
    const secretsOf = (of: ExpressionNode) => [
      ...render(select({ from: u, columns: [output('x', of)] }), connections.metadata()).secrets,
    ];

    it.each([
      ['ref', UUID],
      ['seen_at', '2026-10-01T12:00:00Z'],
    ])('stays marked on every path of %s', (name, value) => {
      const plain = column(u, name);
      const asked = revealed(plain);
      const paths: Record<string, ExpressionNode> = {
        'eq with a value': compare('eq', asked, param(value)),
        'ne with a value': compare('ne', asked, param(value)),
        in: inList(false, asked, [param(value)]),
        notIn: inList(true, asked, [param(value)]),
        'eq, revealed on the left': compare('eq', asked, plain),
        'eq, revealed on the right': compare('eq', plain, asked),
        'ne, revealed on the left': compare('ne', asked, plain),
        'ne, revealed on the right': compare('ne', plain, asked),
      };

      for (const [path, of] of Object.entries(paths)) expect(secretsOf(of), path).toEqual(['x']);
    });

    it('cannot sort by a comparison of a time with a revealed one', () => {
      const seen = column(u, 'seen_at');
      const query = select({
        from: u,
        columns: [output('x', column(u, 'id'))],
        order: [order(compare('eq', seen, revealed(seen)), 'asc')],
      });

      expect(() => render(query, connections.metadata())).toThrow(
        new TypeError(`[marmeon:D9] twin_users.seen_at is asked for with reveal(), and ${SORTS}`),
      );
    });

    const p = source('twin_posts', 'p', true);
    const secretly = () => compare('eq', revealed(column(u, 'token')), column(p, 'title'));
    const joined = (type: JoinType, on: ExpressionNode, where?: ExpressionNode): SelectNode =>
      select({
        from: p,
        columns: [output('post', column(p, 'id')), output('name', column(u, 'name'))],
        joins: [join(type, u, on)],
        where,
      });
    const marked = (query: SelectNode) => [...render(query, connections.metadata()).secrets];

    const byPost = () => compare('eq', column(u, 'id'), column(p, 'user_id'));
    /** A second source after `u`, so that a join can follow the one that holds the condition. */
    const followed = (first: ExpressionNode, then: JoinType): SelectNode => {
      const last = source('twin_posts', 'q', true);

      return select({
        from: p,
        columns: [output('post', column(p, 'id')), output('name', column(u, 'name'))],
        joins: [join('inner', u, first), join(then, last, compare('eq', column(last, 'id'), column(p, 'id')))],
      });
    };

    it('marks every output where one stands in the `on` of an outer join', () => {
      expect(marked(joined('left', secretly()))).toEqual(['post', 'name']);
      expect(marked(joined('right', secretly()))).toEqual(['post', 'name']);
      // MySQL has no full join.
      if (driver !== 'mysql') expect(marked(joined('full', secretly()))).toEqual(['post', 'name']);
    });

    it('marks every output where one stands in an inner `on` that an outer join follows', () => {
      expect(marked(followed(secretly(), 'left'))).toEqual(['post', 'name']);
      expect(marked(followed(secretly(), 'right'))).toEqual(['post', 'name']);
      if (driver !== 'mysql') expect(marked(followed(secretly(), 'full'))).toEqual(['post', 'name']);
      // The control: an outer join alone marks nothing.
      expect(marked(followed(byPost(), 'right'))).toEqual([]);
    });

    it('marks no output where inner joins and `where` only choose rows', () => {
      expect(marked(joined('inner', secretly()))).toEqual([]);
      expect(marked(followed(secretly(), 'inner'))).toEqual([]);
      expect(marked(joined('left', byPost(), secretly()))).toEqual([]);
    });

    // Only SQLite keeps JSON as text that nothing has checked.
    it.runIf(driver === 'sqlite')('names the output, never the text, when stored JSON does not parse', async () => {
      const stored = 'stored-text-that-is-no-json';

      await db.updateTable('twin_users').set({ data: stored }).where('id', '=', 1).execute();
      try {
        const one = () => users().where((t: any) => t.id.eq(1));
        const reads = [
          () =>
            one()
              .select((t: any) => ({ doc: t.data.reveal() }))
              .rows(),
          () =>
            one()
              .select((t: any) => ({ doc: t.data }))
              .rows(),
        ];

        for (const read of reads) {
          const error: Error = await read().then(
            () => new Error('read'),
            (reason: Error) => reason,
          );

          expect(error).toBeInstanceOf(TypeError);
          expect(error.message).toBe('"doc" holds JSON text that does not parse, so the row cannot be read.');
          expect(error.message).not.toContain(stored);
          expect(error.cause).toBeUndefined();
        }
      } finally {
        await db
          .updateTable('twin_users')
          .set({ data: JSON.stringify({ a: 1 }) })
          .where('id', '=', 1)
          .execute();
      }
    });
  });

  describe('equalsHash()', () => {
    it('finds the row by its hash; not by another, a shortened one, or one in other letter case', async () => {
      expect(await ids((u) => u.token.equalsHash(HASH))).toEqual([1]);
      expect(await ids((u) => u.token.equalsHash('cd'.repeat(32)))).toEqual([]);
      expect(await ids((u) => u.token.equalsHash(HASH.slice(0, 63)))).toEqual([]);
      expect(await ids((u) => u.token.equalsHash(HASH.toUpperCase()))).toEqual([]);
    });

    it('finds a hash kept as bytes, also from a `Buffer` and a view of a larger one', async () => {
      const view = Buffer.concat([Buffer.from([9]), Buffer.from(BYTES)]).subarray(1);

      expect(await ids((u) => u.raw.equalsHash(BYTES))).toEqual([1]);
      expect(await ids((u) => u.raw.equalsHash(Buffer.from(BYTES)))).toEqual([1]);
      expect(await ids((u) => u.raw.equalsHash(view))).toEqual([1]);
      expect(await ids((u) => u.raw.equalsHash(Uint8Array.from([...BYTES, 0])))).toEqual([]);
    });

    it('still finds the row when the app changes its bytes after the call', async () => {
      const mine = Uint8Array.from(BYTES);
      const query = users()
        .where((u: any) => u.raw.equalsHash(mine))
        .select((u: any) => ({ id: u.id }));

      mine.fill(0);

      expect(await query.rows()).toEqual([{ id: 1 }]);
    });

    it('gives `true` or `false` when it is selected, also for a NULL column, and none of them secret', async () => {
      const rows = await reads
        .from('twin_users')
        .orderBy((u) => u.id)
        .select((u) => ({ ok: u.token.equalsHash(HASH) }))
        .rows();
      const u = source('twin_users', 'u', true);
      const { secrets } = render(
        select({ from: u, columns: [output('ok', equalsHash(column(u, 'token'), param(HASH)))] }),
        connections.metadata(),
      );

      expect(rows).toEqual([{ ok: true }, { ok: false }, { ok: false }]);
      expect([...secrets]).toEqual([]);
    });

    it('does not tell whether a secret is set, also where a left join found no row', async () => {
      expect(await ids((u) => u.token.equalsHash(HASH).isNull())).toEqual([]);
      const joined = () => loose.from({ p: 'twin_posts' }).leftJoin({ u: 'twin_users' }, ({ u, p }: any) => u.id.eq(p.user_id));

      expect(
        await joined()
          .orderBy(({ p }: any) => p.id)
          .select(({ u }: any) => ({ ok: u.token.equalsHash(HASH) }))
          .rows(),
      ).toEqual([{ ok: true }, { ok: false }]);
      // A column that the schema says holds no NULL, in the row the join did not find.
      expect(
        await joined()
          .orderBy(({ p }: any) => p.id)
          .select(({ u }: any) => ({ ok: u.name.equalsHash(HASH) }))
          .rows(),
      ).toEqual([{ ok: false }, { ok: false }]);
      expect(
        await joined()
          .where(({ u }: any) => u.token.equalsHash(HASH).isNull())
          .select(({ p }: any) => ({ id: p.id }))
          .rows(),
      ).toEqual([]);
    });

    // SQLite takes NULL in a text primary key, which the schema records as holding none.
    it.runIf(driver === 'sqlite')('is false for NULL in a column the schema says holds none', async () => {
      const before = published();
      const posts = before.tables.get('twin_posts')!;
      const token: ProjectedColumn = {
        ...posts.columns[0]!,
        name: 'token',
        type: { sqlite: 'varchar(255)', pgsql: 'varchar(255)', mysql: 'varchar(255)' },
        primary: true,
        identity: false,
        nullable: false,
        secret: true,
      };
      const table = { ...posts, name: 'twin_logins', columns: [token], uniques: [['token']], indexes: [] };

      await sql`create table twin_logins (token varchar(255) primary key)`.execute(db);
      await sql`insert into twin_logins values (null)`.execute(db);
      connections.publish({ ...before, tables: new Map([...before.tables, ['twin_logins', table]]) });
      try {
        const logins = () => loose.from('twin_logins');

        expect(
          await logins()
            .select((l: any) => ({ ok: l.token.equalsHash(HASH) }))
            .rows(),
        ).toEqual([{ ok: false }]);
        expect(
          await logins()
            .where((l: any) => l.token.equalsHash(HASH).isNull())
            .select((l: any) => ({ ok: l.token.equalsHash(HASH) }))
            .rows(),
        ).toEqual([]);
      } finally {
        connections.publish(before);
        await sql`drop table twin_logins`.execute(db);
      }
    });

    it('refuses a query and what Kysely made as a hash', async () => {
      await refused(
        () => ids((u) => u.token.equalsHash(users())),
        'A query cannot be used as a value of another query: call asValue() on it, pass it to in() or exists(), or read it with from().',
      );
      await refused(
        () => ids((u) => u.token.equalsHash(sql`x`)),
        'This expression comes from `@marmeon/database`, the query from `@marmeon/database/query`. The two builders do not mix: import `sql`, `Repository` and `Database` from the same entry point, and write the whole query with one builder.',
      );
    });

    it.each([
      ['31 characters', () => 'a'.repeat(31)],
      ['an empty text', () => ''],
      ['a leading space', () => ` ${HASH}`],
      ['a trailing space', () => `${HASH} `],
      ['a line break', () => `${HASH}\n`],
      ['40 zero width spaces', () => String.fromCharCode(0x200b).repeat(40)],
      ['null', () => null],
      ['undefined', () => undefined],
      ['a number', () => 987654321],
      ['a String object', () => new String(HASH)],
      ['a list', () => [HASH]],
      ['15 bytes', () => new Uint8Array(15)],
      ['an ArrayBuffer', () => new ArrayBuffer(32)],
      ['an expression', (u: any) => u.name],
    ] as const)('refuses what is no hash: %s', async (_, made) => {
      await ids((u) => u.id.eq(1));
      expect(log).toHaveLength(1);
      log.length = 0;
      let given: unknown;
      let message = '';

      try {
        await users()
          .where((u: any) => u.token.equalsHash((given = made(u))))
          .rows();
      } catch (error) {
        message = (error as Error).message;
      }

      expect(message).toBe(NO_HASH);
      if ((typeof given === 'string' && given) || typeof given === 'number') expect(message).not.toContain(String(given));
      expect(log).toEqual([]);
    });

    it('takes exactly 32 characters and 16 bytes', async () => {
      expect(await ids((u) => u.token.equalsHash('a'.repeat(32)))).toEqual([]);
      expect(await ids((u) => u.raw.equalsHash(new Uint8Array(16)))).toEqual([]);
      expect(log).toHaveLength(2);
    });

    it('refuses a hash on a column that keeps neither text nor bytes, and text against bytes', async () => {
      const kept = (name: string, what: string) =>
        `equalsHash() compares a hash kept as text or bytes, and twin_users.${name} holds ${what}, so the query was not sent.`;
      const against = (name: string, what: string, given: string) =>
        `twin_users.${name} holds ${what} and cannot be compared with ${given}, so the query was not sent.`;
      const cases: [string, unknown, string][] = [
        ['ref', HASH, kept('ref', 'UUIDs')],
        ['seen_at', HASH, kept('seen_at', 'times')],
        ['data', HASH, kept('data', 'JSON')],
        ['age', HASH, kept('age', 'whole numbers')],
        ['raw', HASH, against('raw', 'bytes', 'text')],
        ['token', BYTES, against('token', 'text', 'bytes')],
      ];

      for (const [name, hash, message] of cases) await refused(() => ids((u) => u[name].equalsHash(hash)), message, name);
    });
  });

  describe('a JavaScript caller or a cast', () => {
    const attempts: [string, keyof typeof REFUSAL, (name: string) => Promise<unknown>][] = [
      [
        'select',
        'output',
        (name) =>
          users()
            .select((u: any) => ({ x: u[name] }))
            .rows(),
      ],
      ['eq', 'condition', (name) => ids((u) => u[name].eq(HASH))],
      ['the right side', 'condition', (name) => ids((u) => u.email.eq(u[name]))],
      ['in([])', 'condition', (name) => ids((u) => u[name].in([]))],
      ["contains('')", 'condition', (name) => ids((u) => u[name].contains(''))],
      ['isNull', 'condition', (name) => ids((u) => u[name].isNull())],
      [
        'orderBy',
        'order',
        (name) =>
          users()
            .orderBy((u: any) => u[name])
            .rows(),
      ],
    ];

    it.each(attempts)('does not get the secret through %s', async (_, place, run) => {
      log.length = 0;
      await expect(run('token')).rejects.toThrow(new TypeError(REFUSAL[place]));
      expect(log).toEqual([]);
    });

    it.each(attempts)('runs the same through %s with a plain column', async (_, __, run) => {
      await run('name');

      expect(log).toHaveLength(1);
    });

    it('cannot sort by what `reveal()` or `equalsHash()` gives, or by what is computed from it', async () => {
      const sorted = (by: (u: any) => any) => () => users().orderBy(by).rows();

      await refused(
        sorted((u) => u.token.reveal().lt('T')),
        `${D9} is asked for with reveal(), and ${SORTS}`,
      );
      await refused(
        sorted((u) => u.token.equalsHash(HASH)),
        `${D9} is asked for with equalsHash(), and ${SORTS}`,
      );
    });

    it('cannot ask for what was computed from a column', async () => {
      const computed = (method: string) => `${method}() is called on a column itself, before anything is computed from it.`;

      await refused(() => ids((u) => u.name.eq('x').reveal()), computed('reveal'));
      await refused(() => ids((u) => u.token.reveal().reveal()), computed('reveal'));
      await refused(() => ids((u) => u.name.isNull().equalsHash(HASH)), computed('equalsHash'));
    });

    it('cannot make a column its own with `Object.assign`', async () => {
      const chosen = (of: (u: any) => any) => () =>
        users()
          .select((u: any) => ({ x: of(u) }))
          .rows();
      const attempts: [(u: any) => any, string][] = [
        [(u) => Object.assign(u.token, { kind: 'revealed' }), 'object is not extensible'],
        [(u) => Object.assign({}, u.token), '"x" is no expression of this query.'],
        [(u) => Object.assign(u, { token: u.name }).token, 'A source is not a list of columns'],
      ];

      for (const [of, message] of attempts) {
        log.length = 0;
        await expect((async () => await chosen(of)())(), message).rejects.toThrow(message);
        expect(log, message).toEqual([]);
      }
    });
  });

  describe('a tree of its own', () => {
    const u = source('twin_users', 'u', true);
    const tree = column(u, 'token');
    const query = () => select({ from: u, columns: [output('x', tree)] });
    /** A query of each of the three classes. */
    const queries = (): [string, any][] => [
      ['a table', users()],
      ['named sources', loose.from({ u: 'twin_users' })],
      ['a selection', loose.from({ u: 'twin_users' }).select(({ u }: any) => ({ id: u.id }))],
      ['a query of a repository', new Users(connections).query()],
      ['queries put together', users().unionAll(() => users())],
    ];
    const anExpression = () => {
      let found: any;

      users().select((t: any) => ({ x: (found = t.id) }));

      return found;
    };
    /** The rows the callback of a relation gets, of each of the two classes. */
    const relatedRows = (): any[] => {
      const found: any[] = [];

      users().select((t: any) => ({
        list: (related as any)(t, 'any', (rows: any) => (found.push(rows), rows)),
        number: (countOf as any)(t, 'any', (rows: any) => (found.push(rows), rows)),
      }));

      return found;
    };
    /** The prototypes of an object of the builder, up to the one every object has. */
    const prototypes = (of: object) => {
      const found: any[] = [];

      for (let next = Object.getPrototypeOf(of); next !== Object.prototype; next = Object.getPrototypeOf(next)) found.push(next);

      return found;
    };
    /** A write at each of its steps. */
    const writes = (): [string, any][] => {
      const root: any = databaseOf(connections);
      const conflict = root
        .insertInto('twin_users')
        .values({ id: 1, name: 'a' })
        .onConflict((t: any) => t.id);

      return [
        ['an insert before its values', root.insertInto('twin_users')],
        ['an insert', root.insertInto('twin_users').values({ name: 'a' })],
        ['a conflict before what happens', conflict],
        ['an insert or update', conflict.doUpdate(() => ({ name: 'b' }))],
        ['an update before its values', root.update('twin_users')],
        ['an update', root.update('twin_users').set({ name: 'a' })],
        ['a write that gives rows', root.deleteFrom('twin_users').returning((t: any) => ({ id: t.id }))],
      ];
    };
    const everyPrototype = () =>
      new Set(
        [
          loose,
          databaseOf(connections),
          anExpression(),
          ...relatedRows(),
          ...[...queries(), ...writes()].map(([, made]) => made),
        ].flatMap((made) => prototypes(made)),
      );

    const OF_A_CLASS = ['length', 'name', 'prototype'];
    const COMPARISONS = ['eq', 'gt', 'gte', 'lt', 'lte', 'ne'];
    /** By class: the statics and the members of its prototype. */
    const MEMBERS: Record<string, [string[], string[]]> = {
      BuilderObject: [
        ['is', ...OF_A_CLASS],
        ['constructor', 'expressionType', 'toJSON', 'toOperationNode'],
      ],
      Expression: [
        OF_A_CLASS,
        ['constructor', ...COMPARISONS, 'contains', 'equalsHash', 'in', 'isNotNull', 'isNull', 'notIn', 'reveal'],
      ],
      Root: [OF_A_CLASS, ['constructor', 'cte', 'first', 'from', 'recursiveCte', 'rows', 'run', 'toJSON']],
      Unawaited: [OF_A_CLASS, ['constructor', 'runsBy', 'then']],
      SelectQuery: [
        OF_A_CLASS,
        [
          'constructor',
          'asValue',
          'distinct',
          'except',
          'first',
          'firstOrThrow',
          'forShare',
          'forUpdate',
          'intersect',
          'limit',
          'offset',
          'rows',
          'stream',
          'union',
          'unionAll',
        ],
      ],
      CombinedQuery: [OF_A_CLASS, ['constructor', 'distinct', 'forShare', 'forUpdate', 'orderBy']],
      TableQuery: [OF_A_CLASS, ['constructor', 'orderBy', 'select', 'where', 'whereIf']],
      RepositoryQuery: [OF_A_CLASS, ['constructor', 'withTrashed']],
      FromQuery: [
        OF_A_CLASS,
        [
          'constructor',
          'fullJoin',
          'groupBy',
          'having',
          'innerJoin',
          'leftJoin',
          'orderBy',
          'rightJoin',
          'runsBy',
          'select',
          'where',
          'whereIf',
        ],
      ],
      RelatedFilter: [OF_A_CLASS, ['constructor', 'where', 'whereIf', 'withTrashed']],
      RelatedQuery: [OF_A_CLASS, ['constructor', 'limit', 'offset', 'orderBy', 'select']],
      WritableRoot: [OF_A_CLASS, ['constructor', 'deleteFrom', 'insertInto', 'update']],
      Unsent: [OF_A_CLASS, ['constructor', 'runsBy', 'then', 'toJSON']],
      Into: [OF_A_CLASS, ['constructor', 'runsBy', 'values']],
      Table: [OF_A_CLASS, ['constructor', 'runsBy', 'set']],
      Sendable: [OF_A_CLASS, ['constructor']],
      Upsert: [OF_A_CLASS, ['constructor', 'returning', 'run']],
      Insert: [OF_A_CLASS, ['constructor', 'onConflict']],
      Conflicting: [OF_A_CLASS, ['constructor', 'doNothing', 'doUpdate', 'runsBy']],
      Changes: [OF_A_CLASS, ['constructor', 'all', 'returning', 'run', 'where']],
      Returned: [OF_A_CLASS, ['constructor', 'first', 'firstOrThrow', 'rows', 'runsBy']],
    };

    it('has no member that gives or takes one', () => {
      for (const [kind, made] of [...queries(), ...writes()])
        for (const name of ['next', 'node', 'connection', 'table']) expect(name in made, `${kind}: ${name}`).toBe(false);
      for (const rows of relatedRows()) for (const name of ['next', 'node', 'state']) expect(name in rows, name).toBe(false);
      expect('nodeOf' in anExpression().constructor).toBe(false);
    });

    it('cannot put a `constructor`, a method or a static in front of one of the builder', () => {
      const all = [...everyPrototype()];

      expect(all).toHaveLength(21);
      // Every member by name: a new one that gives or takes a tree has to be added here.
      expect(
        Object.fromEntries(
          all.map((prototype) => [
            prototype.constructor.name,
            [Object.getOwnPropertyNames(prototype.constructor).sort(), Object.getOwnPropertyNames(prototype).sort()],
          ]),
        ),
      ).toEqual(Object.fromEntries(Object.entries(MEMBERS).map(([name, of]) => [name, of.map((names) => names.toSorted())])));
      for (const prototype of all) {
        const made = prototype.constructor;

        expect(() => (prototype.constructor = class {}), made.name).toThrow(TypeError);
        expect(() => (made.nodeOf = () => tree), made.name).toThrow(TypeError);
        expect(Object.isFrozen(prototype), made.name).toBe(true);
        expect(Object.isFrozen(made), made.name).toBe(true);
      }
    });

    it('is refused by every class, also with a key of the same name', async () => {
      const forged = Symbol('own');
      const attempts: [string, () => unknown][] = [
        ['an expression', () => new (anExpression().constructor)(forged, tree)],
        ['an expression without a key', () => new (anExpression().constructor)(tree)],
        ...[...queries(), ...writes()].map(([kind, made]): [string, () => unknown] => [
          kind,
          () => new made.constructor(forged, () => db, query()),
        ]),
        ...[...everyPrototype()].map((prototype): [string, () => unknown] => [
          prototype.constructor.name,
          () => new prototype.constructor(forged, () => db, query()),
        ]),
      ];

      for (const [what, attempt] of attempts) {
        log.length = 0;
        // The classes the others come from take no tree at all.
        if (what === 'BuilderObject' || what === 'Unsent') expect('rows' in (attempt() as object), what).toBe(false);
        else expect(attempt, what).toThrow(new TypeError(MADE_BY_METHODS));
        expect(log, what).toEqual([]);
      }
    });

    it('reads the words of a source once, so what is checked is what is written', async () => {
      const shifting = (first: string, then: string) => {
        const seen = { table: 0, alias: 0, named: 0 };
        const made: Source = Object.freeze({
          kind: 'source' as const,
          get table() {
            return seen.table++ ? then : first;
          },
          get alias() {
            seen.alias++;

            return 's';
          },
          get named() {
            seen.named++;

            return true;
          },
        });

        return { made, seen };
      };
      const once = { table: 1, alias: 1, named: 1 };

      for (const columns of ['all', 'id'] as const) {
        const { made, seen } = shifting('twin_posts', 'twin_users');
        const written = render(
          select({ from: made, columns: columns === 'all' ? columns : [output('id', column(made, columns))] }),
          connections.metadata(),
        );

        expect(written.sql, columns).toContain('twin_posts');
        expect(written.sql, columns).not.toContain('twin_users');
        expect(written.tables, columns).toEqual(['twin_posts']);
        expect(seen, columns).toEqual(once);
      }

      const { made, seen } = shifting('twin_users', 'twin_posts');
      const secret = select({ from: made, columns: [output('x', column(made, 'token'))] });

      log.length = 0;
      await expect(runStatement(db, 'select', (metadata) => render(secret, metadata))).rejects.toThrow(
        new TypeError(REFUSAL.output),
      );
      expect(log).toEqual([]);
      expect(seen).toEqual(once);
    });
  });

  describe('a node made by hand', () => {
    const u = source('twin_users', 'u', true);
    const written = (of: unknown) => () =>
      render(select({ from: u, columns: [output('x', of as ExpressionNode)] }), connections.metadata());

    it('is refused or written safely', () => {
      const inner = source('twin_posts', 'i', true);
      const query = select({ from: inner, columns: [output('id', column(inner, 'id'))] });

      expect(written(revealed(query as never))).toThrow(new TypeError(UNKNOWN));
      expect(written(equalsHash(query as never, param(HASH)))).toThrow(new TypeError(UNKNOWN));
      expect(written(equalsHash(column(u, 'token'), param('short')))).toThrow(new TypeError(NO_HASH));
      expect(written({ ...column(u, 'token') })).toThrow(new TypeError(REFUSAL.output));
      expect(written({ kind: 'nope' })).toThrow(new TypeError(UNKNOWN));
      // The control: the copy of a plain column is written, so the one above is refused for being secret.
      expect(written({ ...column(u, 'name') })).not.toThrow();
    });
  });

  it('refuses a source that is read by another name than its table', async () => {
    const before = published();
    const table = before.tables.get('twin_users')!;
    const columns = table.columns.map((c) => (c.name === 'id' ? { ...c, secret: true } : c));

    connections.publish({ ...before, tables: new Map([...before.tables, ['twin_users', { ...table, columns }]]) });
    try {
      // `id` would be checked as that of `twin_posts` and read as `"twin_users"."id"`.
      const posts = source('twin_posts', 'twin_users', false);
      const users = source('twin_users', 'x', false);
      const query = select({
        from: posts,
        columns: [output('x', column(posts, 'id'))],
        joins: [join('inner', users, compare('eq', column(users, 'name'), column(posts, 'title')))],
      });

      log.length = 0;
      await expect(runStatement(db, 'select', (metadata) => render(query, metadata))).rejects.toThrow(new TypeError(UNKNOWN));
      expect(log).toEqual([]);
    } finally {
      connections.publish(before);
    }
  });

  describe('names from outside', () => {
    // A line break, an escape and a C1 control: each would start or repaint a line of a log.
    const forged = `a${String.fromCharCode(10)}b${String.fromCharCode(27)}c${String.fromCharCode(0x9b)}d`;
    const quoted = String.raw`"a\nb\u001bc\u009bd"`;
    const unknownColumn = `The table "twin_users" has no column ${quoted}, so the query was not sent.`;

    it('are quoted in the message that refuses them, without a control character', async () => {
      await refused(
        () =>
          users()
            .select((u: any) => ({ x: u[forged] }))
            .rows(),
        unknownColumn,
      );
      await refused(() => loose.from(forged).rows(), `There is no table ${quoted} in the schema, so the query was not sent.`);
      await refused(
        () => loose.from({ [forged]: 'twin_users' }),
        `${quoted} cannot be an alias: use ASCII letters, digits and _, at most 63 characters, starting with a letter or _. "__proto__" and names that start with "__marmeon_" are reserved.`,
      );
      await refused(() => loose.from(forged).where((u: any) => u), `${quoted} is a source: name one of its columns.`);
    });

    it('are quoted where an alias is used twice', () => {
      const first = source('twin_users', forged, true);
      const second = source('twin_posts', forged, true);
      const query = select({
        from: first,
        columns: [output('x', column(first, 'id'))],
        joins: [join('inner', second, compare('eq', column(second, 'id'), column(first, 'id')))],
      });

      expect(() => render(query, connections.metadata())).toThrow(
        new TypeError(
          `The alias ${quoted} is used twice in what this query can see (${quoted}), in any letter case: give one of them another name.`,
        ),
      );
    });

    it('are quoted where the schema holds the name in another case', () => {
      const { driver: kind, managed } = connections.metadata();
      // A schema whose table has such a name, as another tool could have made it.
      const metadata = { driver: kind, managed, types: new Map([[forged.toUpperCase(), new Map()]]) };
      const t = source(forged, 't', true);

      expect(() => render(select({ from: t, columns: [output('x', column(t, 'id'))] }), metadata as never)).toThrow(
        new TypeError(
          `There is no table ${quoted} in the schema, so the query was not sent. Did you mean ${String.raw`"A\nB\u001bC\u009bD"`}? Names are matched exactly, also in their case.`,
        ),
      );
    });

    it('are quoted where an output or a column of another source is named', async () => {
      const name = `a${String.fromCharCode(0x9b)}`;

      await refused(() => users().select(() => ({ [name]: 1 }) as any), String.raw`"a\u009b" is no expression of this query.`);
      const u = source('twin_users', 'u', true);
      const other = source(forged, 'o', true);

      expect(() => render(select({ from: u, columns: [output('x', column(other, forged))] }), connections.metadata())).toThrow(
        new TypeError(
          `The column ${String.raw`"a\nb\u001bc\u009bd.a\nb\u001bc\u009bd"`} belongs to a source that is not part of this query, or is joined later: use the sources its own callback gets.`,
        ),
      );
    });
  });

  describe('names', () => {
    it('matches them in their letter case', async () => {
      const hinted = (run: () => unknown) => async () => {
        log.length = 0;
        await expect((async () => await run())()).rejects.toThrow('Did you mean');
        expect(log).toEqual([]);
      };

      for (const name of ['TOKEN', 'Token'])
        await hinted(() =>
          users()
            .select((u: any) => ({ x: u[name] }))
            .rows(),
        )();
      await hinted(() => loose.from('Twin_Users').rows())();
    });

    it('goes by the source and the column, not by an alias or the name of an output', async () => {
      for (const alias of ['token', 'twin_posts']) {
        const from = () => loose.from({ [alias]: 'twin_users' });

        await refused(
          () =>
            from()
              .select((s: any) => ({ x: s[alias].token }))
              .rows(),
          REFUSAL.output,
          alias,
        );
        expect(
          await from()
            .where((s: any) => s[alias].id.eq(1))
            .select((s: any) => ({ x: s[alias].token.reveal() }))
            .rows(),
        ).toEqual([{ x: HASH }]);
      }

      const u = source('twin_users', 'u', true);
      const { secrets } = render(
        select({ from: u, columns: [output('public_id', revealed(column(u, 'token')))] }),
        connections.metadata(),
      );

      expect([...secrets]).toEqual(['public_id']);
    });

    it('checks the columns of every source', async () => {
      const joined = () => loose.from({ p: 'twin_posts' });

      await refused(
        () =>
          joined()
            .innerJoin({ u: 'twin_users' }, ({ u, p }: any) => u.token.eq(p.title))
            .select(({ p }: any) => ({ x: p.id }))
            .rows(),
        REFUSAL.condition,
      );
      await refused(
        () =>
          joined()
            .rightJoin({ u: 'twin_users' }, ({ u, p }: any) => u.id.eq(p.user_id))
            .select(({ u }: any) => ({ x: u.token }))
            .rows(),
        REFUSAL.output,
      );
    });
  });

  describe('the schema a query runs with', () => {
    const naked = () => reads.from('twin_users').select((u) => ({ x: (u as any).token as ReturnType<typeof u.id.gt> }));
    const byName = () => users().select((u: any) => ({ x: u.name }));
    const NAME_SELECTED = REFUSAL.output.replace('twin_users.token', 'twin_users.name');

    const withColumns = (name: string, change: (column: ProjectedColumn) => ProjectedColumn): SchemaProjection => {
      const before = published();
      const table = before.tables.get(name)!;

      return { ...before, tables: new Map([...before.tables, [name, { ...table, columns: table.columns.map(change) }]]) };
    };

    it('refuses a retired secret column, with `reveal()` too', async () => {
      const before = published();
      const unknown = 'The table "twin_users" has no column "token", so the query was not sent.';

      connections.publish(withColumns('twin_users', (c) => (c.name === 'token' ? { ...c, retired: true } : c)));
      try {
        await refused(
          () =>
            users()
              .select((u: any) => ({ x: u.token }))
              .rows(),
          unknown,
        );
        await refused(
          () =>
            users()
              .select((u: any) => ({ x: u.token.reveal() }))
              .rows(),
          unknown,
        );
      } finally {
        connections.publish(before);
      }
    });

    it('selects nothing from a table that has only secret columns', async () => {
      const before = published();

      connections.publish(withColumns('twin_posts', (c) => ({ ...c, secret: true })));
      try {
        await refused(
          () => loose.from('twin_posts').rows(),
          'The table "twin_posts" has no column that can be read, so the query was not sent.',
        );
      } finally {
        connections.publish(before);
      }
    });

    it('refuses a secret column that the list of readable ones holds by mistake', () => {
      const { driver: kind, managed, types, secrets, nullable, serverEncoding } = connections.metadata();
      const columns = new Map([['twin_users', ['id', 'token']]]);
      const disagreeing = { driver: kind, managed, types, secrets, nullable, serverEncoding, columns };
      const all = select({ from: source('twin_users', 'u', true) });

      expect(() => render(all, disagreeing as never)).toThrow(new TypeError(REFUSAL.output));
    });

    it('is asked on the first query of a process too', async () => {
      const release = unfresh(connections);

      try {
        await refused(() => naked().rows(), REFUSAL.output);
        expect(
          await reads
            .from('twin_users')
            .where((u) => u.id.eq(1))
            .select((u) => ({ x: u.token.reveal() }))
            .rows(),
        ).toEqual([{ x: HASH }]);
      } finally {
        release();
      }
    });

    it('refuses a column that was marked after the query was built', async () => {
      const query = byName();
      const before = published();

      expect(await query.rows()).toHaveLength(3);
      connections.publish(marked('name'));
      try {
        await refused(() => query.rows(), NAME_SELECTED);
      } finally {
        connections.publish(before);
      }
    });

    /** Takes every connection of the pool, so that the next statement waits for one. */
    const holdAll = async () => {
      const gate = Promise.withResolvers<void>();
      const held: Promise<unknown>[] = [];

      for (let taken = 0; taken < (driver === 'sqlite' ? 1 : 3); taken++) {
        const ready = Promise.withResolvers<void>();

        held.push(
          outsideTransaction(() =>
            db.connection().execute(async () => {
              ready.resolve();
              await gate.promise;
            }),
          ),
        );
        await ready.promise;
      }

      return async () => {
        gate.resolve();
        await Promise.all(held);
      };
    };

    it('refuses a column that is marked while the statement waits for its connection', async () => {
      const before = published();
      const changed = marked('name');
      const release = await holdAll();

      try {
        log.length = 0;
        const named = byName().rows();
        const all = users()
          .where((u: any) => u.id.eq(1))
          .rows();
        const rejected = expect(named).rejects.toThrow(new TypeError(NAME_SELECTED));

        connections.publish(changed);
        await release();
        await rejected;
        const [row] = await all;

        expect(row).toHaveProperty('id', 1);
        expect(row).not.toHaveProperty('name');
        // The select-all alone was sent.
        expect(log).toHaveLength(1);
      } finally {
        connections.publish(before);
      }
    });
  });

  /** A database of its own that another tool manages, with a table by the name of `twin_posts`. */
  const theirs = async (): Promise<{ options: ConnectionOptions; drop: () => Promise<void> }> => {
    const fresh =
      driver === 'sqlite'
        ? {
            options: { driver: 'sqlite' as const, database: joinPath(root, 'theirs.sqlite'), managed: false },
            drop: async () => {},
          }
        : await freshDatabase(driver, { managed: false });
    const on = new Connections({ connections: { default: fresh.options }, root, logger: silent });

    await sql`create table twin_posts (id integer, title varchar(100))`.execute(on.get());
    await on.destroy();

    return fresh;
  };

  // `twin_posts` has no secret column, and a connection another tool manages knows none at all.
  it.each([
    ['a table without a marked column', async () => ({ options, drop: async () => {} })],
    ['a connection another tool manages', theirs],
  ])('marks a value asked for by name as secret in the log, on %s', async (_, database) => {
    const used = await database();
    const statements: [string, boolean, (posts: any) => any][] = [
      ['reveal()', true, (posts) => posts.select((p: any) => ({ x: p.title.reveal() }))],
      ['equalsHash()', true, (posts) => posts.where((p: any) => p.title.equalsHash(HASH))],
      ['neither', false, (posts) => posts.select((p: any) => ({ x: p.title }))],
    ];

    for (const [what, secret, query] of statements) {
      // A new process: its first statement is written on the connection, the second at once.
      const other = new Connections({ connections: { default: used.options }, root, logger: silent, app });
      const seen: DbQueryMessage[] = [];
      const off = channels.subscribe(app, 'db.query', { end: (message) => void seen.push(message) });
      const posts = () => query(readsOn<any>(() => other.get()).from('twin_posts'));

      try {
        expect(other.metadata().fresh, what).toBe(false);
        await posts().rows();
        expect(other.metadata().fresh, what).toBe(true);
        await posts().rows();
      } finally {
        off();
        await other.destroy();
      }

      const marks = seen.filter((message) => message.sql.includes('twin_posts')).map((message) => message.secret);

      expect(marks, what).toEqual([secret, secret]);
    }

    await used.drop();
  });

  it('marks every query of a table with secret columns as secret in the log, by the table', async () => {
    const seen: DbQueryMessage[] = [];
    const off = channels.subscribe(app, 'db.query', { end: (message) => void seen.push(message) });

    try {
      await reads
        .from('twin_users')
        .select((u) => ({ x: u.token.reveal() }))
        .rows();
      await ids((u) => u.token.equalsHash(HASH));
      await ids((u) => u.id.eq(1));
      await reads.from('twin_posts').rows();
      // A write by the columns of its text and the tables it reads.
      const root = databaseOf<TwinTables>(connections);

      await root.insertInto('twin_users').values({ id: 900, name: 'marked', data: '{}', token: HASH }).run();
      await root
        .deleteFrom('twin_users')
        .where((u) => u.name.eq('marked'))
        .run();
      await root
        .deleteFrom('twin_posts')
        .where((p) => p.id.in([]))
        .run();
      // A table inside another query, and one that only the text of the app's SQL names.
      await reads
        .from('twin_posts')
        .where((p) => p.user_id.in(reads.from('twin_users').select((u) => ({ id: u.id }))))
        .rows();
      await reads
        .from('twin_posts')
        .where(() => ourSql<boolean>`exists (select 1 from twin_users)`)
        .rows();
      await databaseOf(connections).rows(ourSql`select id from twin_users`);
      await databaseOf(connections).rows(ourSql`select id from twin_posts`);
    } finally {
      off();
    }

    expect(seen.map((message) => message.secret)).toEqual([true, true, true, false, true, true, false, true, true, true, false]);
  });
});

describe.each(drivers)('a connection another tool manages, on %s', (driver) => {
  let connections: Connections;
  let close: () => Promise<void>;

  beforeAll(async () => {
    ({ connections, close } = await freshConnections(driver, { managed: false }));
    const db = connections.get<any>();

    await sql`create table twin_keys (id integer, token varchar(100))`.execute(db);
    await db.insertInto('twin_keys').values({ id: 1, token: HASH }).execute();
  });
  afterAll(() => close());

  it('knows no secret column, so every way to name one runs', async () => {
    const keys = () => readsOn<any>(() => connections.get()).from('twin_keys') as any;

    expect(
      await keys()
        .select((t: any) => ({ x: t.token }))
        .rows(),
    ).toEqual([{ x: HASH }]);
    expect(
      await keys()
        .select((t: any) => ({ x: t.token.reveal() }))
        .rows(),
    ).toEqual([{ x: HASH }]);
    expect(
      await keys()
        .where((t: any) => t.token.equalsHash(HASH))
        .rows(),
    ).toEqual([{ id: 1, token: HASH }]);
  });
});
