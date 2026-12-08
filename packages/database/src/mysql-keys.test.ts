import type { Application, ModuleDefinition } from '@marmeon/core';
import { DummyDriver, Kysely, MysqlAdapter, MysqlIntrospector, MysqlQueryCompiler, sql, type Generated } from 'kysely';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { freshConnections, unfresh, MYSQL_URL } from './__fixtures__/databases.ts';
import { Migrator, RecordNotFoundError, Repository, type Connections, type Timestamp } from './index.ts';
import { kindOf, SchemaMetadata } from './metadata.ts';
import { RelationsPlugin } from './relations.ts';
import { SchemaResolver } from './schema-resolver.ts';
import { workspaceTempDir } from '../../../scripts/test/temp-dir.js';

// The MySQL cases run in `pnpm test:mysql`, which sets MARMEON_TEST_MYSQL_URL; the unit cases need no server.

describe('the kind of a MySQL column', () => {
  it.each([
    ['tinyint(1)', 'boolean'],
    ['tinyint(4)', 'integer'],
    ['tinyint', 'integer'],
    ['smallint', 'integer'],
    ['mediumint(8) unsigned', 'integer'],
    ['int', 'integer'],
    ['int(11)', 'integer'],
    ['int unsigned', 'integer'],
    ['bigint', 'integer'],
    ['bigint(20)', 'integer'],
    ['bigint unsigned', 'integer'],
    ['datetime', 'timestamp'],
    ['datetime(3)', 'timestamp'],
    ['datetime(6)', 'timestamp'],
    ['timestamp(3)', 'timestamp'],
    ['json', 'json'],
    ['char(36)', 'other'],
    ['varchar(255)', 'other'],
    ['text', 'other'],
    ['longtext', 'other'],
    ['double', 'other'],
    ['date', 'other'],
    ['bit(1)', 'other'],
  ])('reads %s as %s', (type, kind) => {
    expect(kindOf(type, 'mysql')).toBe(kind);
  });

  it('reads the scale of a decimal', () => {
    expect(kindOf('decimal(10,2)', 'mysql')).toEqual({ decimal: 2 });
    expect(kindOf('decimal(8, 0)', 'mysql')).toEqual({ decimal: 0 });
    expect(kindOf('decimal(10,2) unsigned', 'mysql')).toEqual({ decimal: 2 });
  });

  it('keeps the words of the other drivers', () => {
    expect(kindOf('uuid', 'pgsql')).toBe('uuid');
    expect(kindOf('timestamptz(3)', 'pgsql')).toBe('timestamp');
    expect(kindOf('numeric(8, 2)', 'sqlite')).toEqual({ decimal: 2 });
    expect(kindOf('tinyint(1)', 'sqlite')).toBe('other');
  });
});

describe('a statement with a `…Z` text', () => {
  const dummy = new Kysely<any>({
    dialect: {
      createAdapter: () => new MysqlAdapter(),
      createDriver: () => new DummyDriver(),
      createIntrospector: (db) => new MysqlIntrospector(db),
      createQueryCompiler: () => new MysqlQueryCompiler(),
    },
  });
  const resolver = () => {
    const metadata = {
      fresh: true,
      driver: 'mysql',
      managed: true,
      kinds: new Map([
        [
          'notes',
          new Map([
            ['body', 'other'],
            ['seen_at', 'timestamp'],
          ]),
        ],
      ]),
    } as unknown as SchemaMetadata;

    return new SchemaResolver(metadata, {} as never, new RelationsPlugin('mysql', metadata));
  };

  it('comes back as the very node when nothing in it is rewritten, so what remembers a node still knows it', () => {
    const node = dummy
      .updateTable('notes')
      .set({ body: '2026-10-01T12:00:00.000Z' })
      .where('body', '=', '2026-10-01T12:00:00.000Z')
      .toOperationNode();

    expect(resolver().transformQuery({ node, queryId: {} as never })).toBe(node);
  });

  it('is a new node when a timestamp column takes the text', () => {
    const node = dummy.updateTable('notes').set({ seen_at: '2026-10-01T12:00:00.000Z' }).toOperationNode();
    const transformed = resolver().transformQuery({ node, queryId: {} as never });

    expect(transformed).not.toBe(node);
    expect(dummy.getExecutor().compileQuery(transformed, {} as never).parameters).toEqual(['2026-10-01 12:00:00.000']);
  });
});

interface KeyTables {
  tags: {
    slug: string;
    label: string;
    created_at: Generated<Timestamp>;
    updated_at: Generated<Timestamp>;
    deleted_at: Timestamp | null;
  };
  shelves: { slug: string; label: string };
  ledger: { id: Generated<number>; body: string; seen_at: Timestamp | null };
  teams: { id: Generated<string>; name: string };
  lockbox: { token: string; note: string };
  clubs: { slug: string; label: string };
  articles: { id: Generated<number>; title: string };
  coupons: { code: string; label: string };
}

class Tags extends Repository<'tags', KeyTables> {
  static table = 'tags' as const;
}
class Shelves extends Repository<'shelves', KeyTables> {
  static table = 'shelves' as const;
}
class Ledger extends Repository<'ledger', KeyTables> {
  static table = 'ledger' as const;
}
class Teams extends Repository<'teams', KeyTables> {
  static table = 'teams' as const;
}
class Lockbox extends Repository<'lockbox', KeyTables> {
  static table = 'lockbox' as const;
}
class Articles extends Repository<'articles', KeyTables> {
  static table = 'articles' as const;
}
class Coupons extends Repository<'coupons', KeyTables> {
  static table = 'coupons' as const;
}
class Clubs extends Repository<'clubs', KeyTables> {
  static table = 'clubs' as const;
}

/** What the tests call, with keys of any type: the repositories' own types refuse the values the tests send on purpose. */
interface Loose {
  find(id: unknown): Promise<any>;
  findOrFail(id: unknown, options?: { with?: string[] }): Promise<any>;
  findByRouteKey(value: string): Promise<any>;
  relation(
    id: unknown,
    name: string,
  ): { create(values: Record<string, unknown>): Promise<any>; detach(ids?: unknown): Promise<number> };
  findBy(column: string, value: unknown): Promise<any>;
  resolveRouteBinding(value: string, binding: unknown): Promise<any>;
  firstWhere(values: Record<string, unknown>): Promise<any>;
  exists(id: unknown): Promise<boolean>;
  delete(id: unknown): Promise<boolean>;
  forceDelete(id: unknown): Promise<boolean>;
  restore(id: unknown): Promise<boolean>;
  insert(values: Record<string, unknown>): Promise<any>;
  update(id: unknown, values: Record<string, unknown>): Promise<any>;
}

const root = workspaceTempDir('marmeon-mysql-keys-app-');
const dir = (name: string) => new URL(`./__fixtures__/migrations/${name}/`, import.meta.url);
const modules: ModuleDefinition[] = [
  { name: 'uuids', migrations: dir('uuids') },
  { name: 'keys', migrations: dir('mysql-keys') },
];

const failure = (work: () => Promise<unknown>) =>
  work().then(
    () => undefined,
    (error: unknown) => error,
  );

/** What a call sent to the server, and what it threw. */
async function attempt<T>(
  connections: Connections,
  work: () => Promise<T>,
): Promise<{ result: T | undefined; error: unknown; sent: string[] }> {
  const sent: string[] = [];
  const stop = connections.onQuery((query) => sent.push(query.sql));
  let result: T | undefined;
  let error: unknown;

  try {
    result = await work();
  } catch (thrown) {
    error = thrown;
  } finally {
    stop();
  }

  return { result, error, sent };
}

describe.runIf(MYSQL_URL !== undefined)('keys and timestamps on MySQL', () => {
  let connections: Connections;
  let close: () => Promise<void>;
  let tags: Loose;
  let shelves: Loose;
  let ledger: Loose;
  let teams: Loose;
  let lockbox: Loose;
  let clubs: Loose;
  let articles: Loose;
  let coupons: Loose;

  beforeAll(async () => {
    ({ connections, close } = await freshConnections('mysql'));
    await new Migrator({ modules, root } as unknown as Application, connections).migrate();
    tags = new Tags(connections) as unknown as Loose;
    shelves = new Shelves(connections) as unknown as Loose;
    ledger = new Ledger(connections) as unknown as Loose;
    teams = new Teams(connections) as unknown as Loose;
    lockbox = new Lockbox(connections) as unknown as Loose;
    clubs = new Clubs(connections) as unknown as Loose;
    articles = new Articles(connections) as unknown as Loose;
    coupons = new Coupons(connections) as unknown as Loose;
  }, 60_000);
  afterAll(async () => {
    await close();
  });

  const db = () => connections.get<any>();
  const slugs = async (table: 'tags' | 'shelves') =>
    (await db().selectFrom(table).select('slug').orderBy('slug').execute()).map((row: { slug: string }) => row.slug);
  const trashed = async () =>
    (await db().selectFrom('tags').select(['slug', 'deleted_at']).orderBy('slug').execute())
      .filter((row: { deleted_at: unknown }) => row.deleted_at !== null)
      .map((row: { slug: string }) => row.slug);

  it('knows the kinds of projected columns: a uuid() column is a uuid', async () => {
    await ledger.find(1);
    expect(connections.metadata().kinds.get('teams')?.get('id')).toBe('uuid');
    expect(connections.metadata().kinds.get('ledger')?.get('id')).toBe('integer');
    expect(connections.metadata().kinds.get('ledger')?.get('seen_at')).toBe('timestamp');
    expect(connections.metadata().kinds.get('tags')?.get('slug')).toBe('other');
  });

  it('refuses a relation from a uuid() column to a string column with D29, and loads one between two uuid() columns', async () => {
    const owner = await teams.insert({ name: 'Core' });

    await db().insertInto('members').values({ team_id: owner.id, name: 'Ada' }).execute();
    await expect(
      db()
        .selectFrom('teams')
        .select('teams.name')
        .withRelation('members', { table: 'members', foreignKey: 'name', localKey: 'id' }, (q: any) => q.select(['members.name']))
        .execute(),
    ).rejects.toThrow(
      /^\[marmeon:D29\] withRelation\('members'\) joins members.name to teams.id on MySQL, and Marmeon cannot tell that they hold the same kind of key \(text and uuid\)/,
    );
    const rows = await db()
      .selectFrom('teams')
      .select('teams.name')
      .withRelation('members', { table: 'members', foreignKey: 'team_id', localKey: 'id' }, (q: any) =>
        q.select(['members.name']),
      )
      .execute();

    expect(rows).toEqual([{ name: 'Core', members: [{ name: 'Ada' }] }]);
  });

  describe('an integer key', () => {
    it('finds no row for a value that is no whole number, and sends nothing', async () => {
      const row = await ledger.insert({ body: 'five' });

      await ledger.find(row.id);
      for (const value of [
        '05',
        '5abc',
        ' 5',
        '5.0',
        '1e1',
        '',
        '-1',
        '99999999999999999',
        1.5,
        2 ** 60,
        Number.NaN,
        null,
        undefined,
        {},
        [5],
        true,
      ]) {
        const found = await attempt(connections, async () => [
          await ledger.find(value),
          await ledger.exists(value),
          await ledger.delete(value),
          await ledger.forceDelete(value),
        ]);

        expect(found.error, String(value)).toBeUndefined();
        expect(found.result, String(value)).toEqual([undefined, false, false, false]);
        expect(found.sent, String(value)).toEqual([]);
      }

      expect(await ledger.find(String(row.id))).toEqual(row);
      expect(await ledger.find(row.id)).toEqual(row);
    });
  });

  describe('findOrFail() and a uuid key', () => {
    it('finds the row, and answers 404 for a key that is not the stored one', async () => {
      const row = await ledger.insert({ body: 'or fail' });

      expect(await ledger.findOrFail(row.id)).toEqual(row);
      expect(await ledger.findOrFail(String(row.id))).toEqual(row);
      await expect(ledger.findOrFail('0' + row.id)).rejects.toBeInstanceOf(RecordNotFoundError);
      await expect(ledger.findOrFail('05')).rejects.toBeInstanceOf(RecordNotFoundError);
    });

    it('loads a relation with with(), on the key the row has', async () => {
      await db().insertInto('clubs').values({ slug: 'with-me', label: 'c' }).execute();
      await db().insertInto('club_items').values({ club_slug: 'with-me', name: 'n' }).execute();
      expect(await clubs.findOrFail('with-me', { with: ['club_items'] })).toEqual({
        slug: 'with-me',
        label: 'c',
        club_items: [{ id: expect.any(Number), club_slug: 'with-me', name: 'n' }],
      });
      expect(await clubs.findOrFail('with-me')).toEqual({ slug: 'with-me', label: 'c' });
      await db().deleteFrom('club_items').execute();
      await db().deleteFrom('clubs').execute();
    });

    it('finds nothing for a value that is no UUID, without a statement, and a UUID in capitals finds the row', async () => {
      const team = await teams.insert({ name: 'T' });

      await teams.find(team.id);
      const invalid = await attempt(connections, async () => [
        await teams.find('not-a-uuid'),
        await teams.exists('not-a-uuid'),
        await teams.find(5),
        await teams.find(null),
      ]);

      expect(invalid.result).toEqual([undefined, false, undefined, undefined]);
      expect(invalid.sent).toEqual([]);
      expect(await teams.find(team.id.toUpperCase())).toEqual(team);
      expect(await teams.exists(team.id.toUpperCase())).toBe(true);
      expect(await teams.findOrFail(team.id.toUpperCase())).toEqual(team);
    });
  });

  describe('a primary key that is a secret column', () => {
    it('finds, checks, updates and deletes by it without returning it', async () => {
      await db().insertInto('lockbox').values({ token: 'tok-1', note: 'one' }).execute();
      await db().insertInto('lockbox').values({ token: 'tok-2', note: 'two' }).execute();
      expect(await lockbox.find('tok-1')).toEqual({ note: 'one' });
      expect(await lockbox.find('tok-9')).toBeUndefined();
      expect(await lockbox.findOrFail('tok-2')).toEqual({ note: 'two' });
      expect(await lockbox.exists('tok-1')).toBe(true);
      expect(await lockbox.exists('tok-9')).toBe(false);
      expect(await lockbox.update('tok-1', { note: 'changed' })).toEqual({ note: 'changed' });
      expect(await lockbox.delete('tok-1')).toBe(true);
      expect(await lockbox.forceDelete('tok-2')).toBe(true);
      expect(await db().selectFrom('lockbox').select('note').execute()).toEqual([]);
    });
  });

  describe('a text key compared with a number', () => {
    const fill = async (table: 'tags' | 'shelves') => {
      await db().deleteFrom(table).execute();
      await db()
        .insertInto(table)
        .values([
          { slug: '5', label: 'five' },
          { slug: '05', label: 'zero five' },
          { slug: ' 5', label: 'space five' },
        ])
        .execute();
    };

    it('finds the row whose key is the digits, never the ones that equal 5 numerically', async () => {
      await fill('shelves');
      expect(await shelves.find(5)).toEqual({ slug: '5', label: 'five' });
      expect(await shelves.find('5')).toEqual({ slug: '5', label: 'five' });
      expect(await shelves.find('05')).toEqual({ slug: '05', label: 'zero five' });
      expect(await shelves.exists(5)).toBe(true);
      expect(await shelves.find(5.5)).toBeUndefined();
      expect(await shelves.find(2 ** 60)).toBeUndefined();
      expect(await shelves.find({})).toBeUndefined();
      expect(await shelves.find(true)).toBeUndefined();
    });

    it('deletes exactly the row of that key and leaves the others', async () => {
      await fill('shelves');
      expect(await shelves.delete(5)).toBe(true);
      expect(await slugs('shelves')).toEqual([' 5', '05']);
      expect(await shelves.delete(5)).toBe(false);
    });

    it('soft-deletes exactly the row of that key', async () => {
      await fill('tags');
      expect(await tags.delete(5)).toBe(true);
      expect(await trashed()).toEqual(['5']);
      expect(await tags.delete(5)).toBe(false);
    });

    it('force-deletes exactly the row of that key', async () => {
      await fill('tags');
      expect(await tags.forceDelete(5)).toBe(true);
      expect(await slugs('tags')).toEqual([' 5', '05']);
    });

    it('restores exactly the row of that key', async () => {
      await fill('tags');
      await db().updateTable('tags').set({ deleted_at: new Date() }).execute();
      expect(await tags.restore(5)).toBe(true);
      expect(await db().selectFrom('tags').select('slug').where('deleted_at', 'is', null).execute()).toEqual([{ slug: '5' }]);
      expect(await trashed()).toEqual([' 5', '05']);
    });
  });

  describe('findBy() and firstWhere()', () => {
    const fillShelves = async () => {
      await db().deleteFrom('shelves').execute();
      await db()
        .insertInto('shelves')
        .values([
          { slug: '5', label: 'five' },
          { slug: '05', label: '0abc' },
          { slug: ' 5', label: 'zero' },
        ])
        .execute();
    };

    it('compare a text column with the text of a number, never the rows that equal it numerically', async () => {
      await fillShelves();
      expect(await shelves.findBy('slug', 5)).toEqual({ slug: '5', label: 'five' });
      expect(await shelves.findBy('slug', '05')).toEqual({ slug: '05', label: '0abc' });
      expect(await shelves.findBy('label', 0)).toBeUndefined();
      expect(await shelves.firstWhere({ slug: '5', label: 'five' })).toEqual({ slug: '5', label: 'five' });
      expect(await shelves.firstWhere({ slug: '05', label: 'five' })).toBeUndefined();
    });

    it('find nothing, and send nothing, for a value that cannot be of the integer column', async () => {
      await ledger.insert({ id: 5, body: '7abc' });
      const sent = await attempt(connections, async () => [
        await ledger.findBy('id', '5abc'),
        await ledger.findBy('id', '05'),
        await ledger.firstWhere({ id: 5.5 }),
        await ledger.firstWhere({ body: 7.5 }),
      ]);

      expect(sent.result).toEqual([undefined, undefined, undefined, undefined]);
      expect(sent.sent).toEqual([]);
      expect(await ledger.findBy('id', 5)).toMatchObject({ id: 5, body: '7abc' });
      expect(await ledger.findBy('id', '5')).toMatchObject({ id: 5 });
      expect(await ledger.firstWhere({ body: '7' })).toBeUndefined();
      expect(await ledger.firstWhere({ body: 7 })).toBeUndefined();
      expect(await ledger.firstWhere({ id: 5, body: '7abc' })).toMatchObject({ id: 5 });
      expect(await ledger.firstWhere({ seen_at: null, body: '7abc' })).toMatchObject({ id: 5 });
      expect(await ledger.findBy('payload', '7abc')).toBeUndefined();
    });
  });

  describe('a decimal key of a migrated table', () => {
    it('finds, updates and deletes by a fraction, and finds no row for a value with more digits than the column holds', async () => {
      await db().deleteFrom('coupons').execute();
      await db()
        .insertInto('coupons')
        .values([
          { code: '12.50', label: 'a' },
          { code: '999999.99', label: 'max' },
        ])
        .execute();
      for (const value of ['12.5', '12.50', 12.5])
        expect(await coupons.find(value), String(value)).toEqual({ code: '12.50', label: 'a' });
      expect(await coupons.findBy('code', '12.5')).toEqual({ code: '12.50', label: 'a' });
      expect(await coupons.exists('12.5')).toBe(true);
      expect(await coupons.update('12.5', { label: 'b' })).toEqual({ code: '12.50', label: 'b' });
      expect(await coupons.find('13')).toBeUndefined();
      expect(await coupons.find('999999.995')).toBeUndefined();
      expect(await coupons.find('12.505')).toBeUndefined();
      expect(await coupons.delete('999999.995')).toBe(false);
      expect(await coupons.delete('12.5')).toBe(true);
      expect(await db().selectFrom('coupons').select('code').execute()).toEqual([{ code: '999999.99' }]);
    });
  });

  describe('detach() on a text related key', () => {
    const link = async () => {
      await db().deleteFrom('article_markers').execute();
      await db().deleteFrom('markers').execute();
      await db().deleteFrom('articles').execute();
      await db().insertInto('articles').values({ id: 1, title: 't' }).execute();
      const slugs = ['5', '05', ' 5', '5.0'];

      await db()
        .insertInto('markers')
        .values(slugs.map((slug) => ({ slug, label: slug })))
        .execute();
      await db()
        .insertInto('article_markers')
        .values(slugs.map((marker_slug) => ({ article_id: 1, marker_slug })))
        .execute();
    };
    const linkedSlugs = async () =>
      (await db().selectFrom('article_markers').select('marker_slug').orderBy('marker_slug').execute()).map(
        (row: { marker_slug: string }) => row.marker_slug,
      );

    it('unlinks only the link that stores exactly that id', async () => {
      await link();
      expect(await articles.relation(1, 'markers').detach([5])).toBe(1);
      expect(await linkedSlugs()).toEqual([' 5', '05', '5.0']);
      expect(await articles.relation(1, 'markers').detach('5abc')).toBe(0);
      expect(await articles.relation(1, 'markers').detach(['5.00', 5.5])).toBe(0);
      expect(await articles.relation(1, 'markers').detach('05')).toBe(1);
      expect(await linkedSlugs()).toEqual([' 5', '5.0']);
      expect(await articles.relation(1, 'markers').detach()).toBe(2);
    });
  });

  describe('a key the server matches more loosely than the column holds it', () => {
    beforeAll(async () => {
      // Accents and case do not count for this column: `cafe` is `café` to the server.
      await sql`alter table shelves modify slug varchar(255) character set utf8mb4 collate utf8mb4_0900_ai_ci not null`.execute(
        db(),
      );
      await sql`alter table tags modify slug varchar(255) character set utf8mb4 collate utf8mb4_0900_ai_ci not null`.execute(
        db(),
      );
      // The relation writer's parent: its foreign key goes first, so both columns can change.
      const keys = await sql<{
        name: string;
      }>`select constraint_name as name from information_schema.referential_constraints where constraint_schema = database() and table_name = 'club_items'`.execute(
        db(),
      );

      for (const { name } of keys.rows) await sql`alter table club_items drop foreign key ${sql.id(name)}`.execute(db());
      await sql`alter table clubs modify slug varchar(255) character set utf8mb4 collate utf8mb4_0900_ai_ci not null`.execute(
        db(),
      );
    });

    it('finds no row for a key that is not the stored one, and changes nothing', async () => {
      await db().deleteFrom('shelves').execute();
      await db().deleteFrom('tags').execute();
      await db().insertInto('shelves').values({ slug: 'café', label: 'a' }).execute();
      await db().insertInto('tags').values({ slug: 'café', label: 'a', deleted_at: new Date() }).execute();
      expect(await shelves.find('cafe')).toBeUndefined();
      expect(await shelves.find('CAFÉ')).toBeUndefined();
      expect(await shelves.exists('cafe')).toBe(false);
      expect(await shelves.delete('cafe')).toBe(false);
      expect(await shelves.forceDelete('cafe')).toBe(false);
      expect(await tags.restore('cafe')).toBe(false);
      expect(await tags.forceDelete('cafe')).toBe(false);
      expect(await slugs('shelves')).toEqual(['café']);
      expect(await trashed()).toEqual(['café']);
      expect(await shelves.find('café')).toEqual({ slug: 'café', label: 'a' });
      expect(await tags.restore('café')).toBe(true);
      expect(await shelves.delete('café')).toBe(true);
    });

    it('updates no row for a key that is not the stored one, and the row it names when it is', async () => {
      await db().deleteFrom('shelves').execute();
      await db().insertInto('shelves').values({ slug: 'café', label: 'a' }).execute();
      expect(await shelves.update('cafe', { label: 'changed' })).toBeUndefined();
      expect(await shelves.update('CAFÉ', { label: 'changed' })).toBeUndefined();
      expect(await db().selectFrom('shelves').select('label').execute()).toEqual([{ label: 'a' }]);
      expect(await shelves.update('café', { label: 'b' })).toEqual({ slug: 'café', label: 'b' });
    });

    it('findBy() and firstWhere() return the row that is exactly the value, past one the collation matches first', async () => {
      await sql`alter table shelves modify label varchar(255) character set utf8mb4 collate utf8mb4_0900_ai_ci not null`.execute(
        db(),
      );
      await db().deleteFrom('shelves').execute();
      await db()
        .insertInto('shelves')
        .values([
          { slug: 'a', label: 'Café' },
          { slug: 'b', label: 'café' },
        ])
        .execute();
      expect(await shelves.findBy('label', 'café')).toEqual({ slug: 'b', label: 'café' });
      expect(await shelves.firstWhere({ label: 'café', slug: 'b' })).toEqual({ slug: 'b', label: 'café' });
      expect(await shelves.findBy('label', 'cafe')).toBeUndefined();
      expect(await shelves.findBy('slug', 'A')).toBeUndefined();
    });

    it('binds no row to a route key that is not the stored one', async () => {
      await db().deleteFrom('shelves').execute();
      await db().insertInto('shelves').values({ slug: 'café', label: 'a' }).execute();
      expect(await shelves.findByRouteKey('cafe')).toBeUndefined();
      expect(await shelves.findByRouteKey('CAFÉ')).toBeUndefined();
      expect(await shelves.findByRouteKey('café')).toEqual({ slug: 'café', label: 'a' });
    });

    it('writes through a relation of no parent whose stored key is not the one given', async () => {
      await db().deleteFrom('club_items').execute();
      await db().deleteFrom('clubs').execute();
      await db().insertInto('clubs').values({ slug: 'café', label: 'g' }).execute();
      await expect(clubs.relation('cafe', 'club_items').create({ name: 'x' })).rejects.toBeInstanceOf(RecordNotFoundError);
      expect(await db().selectFrom('club_items').select('name').execute()).toEqual([]);
      expect(await clubs.relation('café', 'club_items').create({ name: 'y' })).toMatchObject({ name: 'y', club_slug: 'café' });
    });

    it('throws for two rows the server matches for one key, and restore and delete change nothing', async () => {
      await db().deleteFrom('tags').execute();
      await sql`alter table tags drop primary key`.execute(db());
      try {
        await db()
          .insertInto('tags')
          .values([
            { slug: 'cafe', label: 'plain', deleted_at: new Date('2026-01-01T00:00:00Z') },
            { slug: 'café', label: 'accent', deleted_at: new Date('2026-01-01T00:00:00Z') },
          ])
          .execute();
        const snapshot = () => db().selectFrom('tags').select(['slug', 'label', 'deleted_at']).orderBy('label').execute();
        const before = await snapshot();

        for (const key of ['cafe', 'café']) {
          expect(await failure(() => tags.restore(key)), key).toBeInstanceOf(TypeError);
          expect(await snapshot()).toEqual(before);
        }

        await db().updateTable('tags').set({ deleted_at: null }).execute();
        const live = await snapshot();

        expect(await failure(() => tags.delete('cafe'))).toBeInstanceOf(TypeError);
        expect(await failure(() => tags.forceDelete('cafe'))).toBeInstanceOf(TypeError);
        expect(await snapshot()).toEqual(live);
      } finally {
        await db().deleteFrom('tags').execute();
        await sql`alter table tags add primary key (slug)`.execute(db());
      }
    });
  });

  describe('a table whose key is not unique', () => {
    it('throws for two rows of one key, and delete, force delete and restore change nothing', async () => {
      await db().deleteFrom('tags').execute();
      await sql`alter table tags drop primary key`.execute(db());
      try {
        await db()
          .insertInto('tags')
          .values([
            { slug: 'x', label: 'one', deleted_at: new Date() },
            { slug: 'x', label: 'two', deleted_at: new Date() },
          ])
          .execute();
        for (const [name, work] of [
          ['find', () => tags.find('x')],
          ['exists', () => tags.exists('x')],
          ['restore', () => tags.restore('x')],
          ['forceDelete', () => tags.forceDelete('x')],
          ['delete', () => tags.delete('x')],
        ] as const) {
          // `find`, `exists` and `delete` see the rows that are not soft-deleted, `restore` those that are; `forceDelete` sees both.
          const live = name === 'find' || name === 'exists' || name === 'delete';

          await db()
            .updateTable('tags')
            .set({ deleted_at: live ? null : new Date('2026-01-01T00:00:00Z') })
            .execute();
          const before = await db().selectFrom('tags').select(['slug', 'label', 'deleted_at']).orderBy('label').execute();
          const error = await failure(work);

          expect(error, name).toBeInstanceOf(TypeError);
          expect((error as Error).message, name).toMatch(/found 2 rows of tags/);
          expect(await db().selectFrom('tags').select(['slug', 'label', 'deleted_at']).orderBy('label').execute(), name).toEqual(
            before,
          );
        }

        const twice = await failure(() => tags.findOrFail('x'));

        expect(twice).toBeInstanceOf(TypeError);
        expect(await failure(() => tags.update('x', { label: 'changed' }))).toBeInstanceOf(TypeError);
        expect(
          (await db().selectFrom('tags').select('label').orderBy('label').execute()).map((row: { label: string }) => row.label),
        ).toEqual(['one', 'two']);
        expect(await trashed()).toEqual([]);
      } finally {
        await db().deleteFrom('tags').execute();
        await sql`alter table tags add primary key (slug)`.execute(db());
      }
    });
  });

  describe('timestamps written as ISO text', () => {
    const at = '2026-10-01T12:00:00.000Z';

    it('inserts and compares `…Z` text on a timestamp column, and reads it back as it was', async () => {
      await db().deleteFrom('ledger').execute();
      const row = await ledger.insert({ body: 'one', seen_at: at });

      expect(row.seen_at).toBe(at);
      await db().insertInto('ledger').values({ body: 'two', seen_at: '2026-11-01T00:00:00.5Z' }).execute();
      expect(await db().selectFrom('ledger').select('body').where('seen_at', '<', '2026-10-15T00:00:00Z').execute()).toEqual([
        { body: 'one' },
      ]);
      expect(
        await db().selectFrom('ledger').select('body').where('ledger.seen_at', '>=', '2026-10-15T00:00:00.000Z').execute(),
      ).toEqual([{ body: 'two' }]);
      expect(
        await db().selectFrom('ledger').select('body').where('seen_at', 'in', [at, '2027-01-01T00:00:00Z']).execute(),
      ).toEqual([{ body: 'one' }]);
      expect(
        await db()
          .selectFrom('ledger')
          .select('body')
          .where((eb: any) => eb.between('seen_at', '2026-10-01T00:00:00Z', '2026-12-01T00:00:00Z'))
          .orderBy('body')
          .execute(),
      ).toEqual([{ body: 'one' }, { body: 'two' }]);
      expect(await db().selectFrom('ledger as l').select('l.body').where('l.seen_at', '=', at).execute()).toEqual([
        { body: 'one' },
      ]);
    });

    it('updates with `…Z` text', async () => {
      const row = await ledger.insert({ body: 'upd' });

      expect(await ledger.update(row.id, { seen_at: '2026-12-24T18:30:15.123456Z' })).toMatchObject({ id: row.id });
      const stored = await sql<{
        seen_at: unknown;
      }>`select cast(seen_at as char) as seen_at from ledger where id = ${row.id}`.execute(db());

      expect(stored.rows[0]!.seen_at).toMatch(/^2026-12-24 18:30:15\.123/);
    });

    it('rewrites the text on a table the statement gives an alias', async () => {
      await db().deleteFrom('ledger').execute();
      await db()
        .insertInto('ledger')
        .values([
          { body: 'early', seen_at: '2026-01-01T00:00:00Z' },
          { body: 'late', seen_at: '2026-12-01T00:00:00Z' },
        ])
        .execute();
      await db().updateTable('ledger as l').set({ body: 'changed' }).where('l.seen_at', '<', '2026-06-01T00:00:00Z').execute();
      expect(
        (await db().selectFrom('ledger').select('body').orderBy('body').execute()).map((row: { body: string }) => row.body),
      ).toEqual(['changed', 'late']);
      await db().deleteFrom('ledger as l').where('l.seen_at', '>', '2026-06-01T00:00:00.000Z').execute();
      expect((await db().selectFrom('ledger').select('body').execute()).map((row: { body: string }) => row.body)).toEqual([
        'changed',
      ]);
    });

    it('does the same while the schema is not loaded yet', async () => {
      const fresh = unfresh(connections);

      try {
        await db().insertInto('ledger').values({ body: 'late', seen_at: at }).execute();
        expect(
          await db().selectFrom('ledger').select('body').where('seen_at', '=', at).where('body', '=', 'late').execute(),
        ).toEqual([{ body: 'late' }]);
      } finally {
        fresh();
      }
    });

    it('leaves the same text in a text column as written', async () => {
      const row = await ledger.insert({ body: at });

      expect(row.body).toBe(at);
      expect(await db().selectFrom('ledger').select('id').where('body', '=', at).execute()).toEqual([{ id: row.id }]);
    });

    it('leaves a text of another form to the server, which refuses it', async () => {
      for (const value of ['2026-10-01T12:00:00.1234567Z', '2026-13-45T12:00:00Z', 'yesterday']) {
        expect(
          await failure(() => db().insertInto('ledger').values({ body: 'bad', seen_at: value }).execute()),
          value,
        ).toBeInstanceOf(Error);
      }
    });
  });

  describe('a large value in a statement', () => {
    it('is never walked while the statement is looked at for `…Z` text, loaded schema or not', async () => {
      const bytes = new Uint8Array(1_000_000);
      const spy = vi.spyOn(Object, 'values');
      const walked = () => spy.mock.calls.filter(([argument]) => argument instanceof Uint8Array).length;

      try {
        await db().insertInto('ledger').values({ body: 'big', payload: bytes }).execute();
        const fresh = unfresh(connections);

        try {
          await db().insertInto('ledger').values({ body: 'big', payload: bytes }).execute();
        } finally {
          fresh();
        }

        expect(walked()).toBe(0);
      } finally {
        spy.mockRestore();
      }

      expect(await db().selectFrom('ledger').select('body').where('body', '=', 'big').execute()).toHaveLength(2);
    });
  });

  describe('limit and offset', () => {
    it('are bound as parameters of a prepared statement and return the right rows', async () => {
      await db().deleteFrom('ledger').execute();
      await db()
        .insertInto('ledger')
        .values(['a', 'b', 'c', 'd', 'e'].map((body) => ({ body })))
        .execute();
      const page = await attempt(connections, () =>
        db().selectFrom('ledger').select('body').orderBy('body').limit(2).offset(1).execute(),
      );

      expect(page.result).toEqual([{ body: 'b' }, { body: 'c' }]);
      expect(page.sent.some((statement) => /limit \? offset \?/.test(statement))).toBe(true);
      expect(await db().selectFrom('ledger').select('body').orderBy('body').limit(2).execute()).toEqual([
        { body: 'a' },
        { body: 'b' },
      ]);
    });
  });
});

describe.runIf(MYSQL_URL !== undefined)('keys of other types on MySQL, read from the catalog', () => {
  let connections: Connections;
  let close: () => Promise<void>;

  beforeAll(async () => {
    ({ connections, close } = await freshConnections('mysql', { managed: false }));
    const db = connections.get<any>();

    await sql`create table plain_uuids (id char(36) primary key, label varchar(20))`.execute(db);
    await sql`create table chunks (id binary(4) primary key, label varchar(20))`.execute(db);
    await sql`create table prices (id decimal(10,2) primary key, label varchar(20))`.execute(db);
    await sql`create table moments (id datetime(3) primary key, label varchar(20))`.execute(db);
    await sql`create table days (id date primary key, label varchar(20))`.execute(db);
    await sql`create table hours (id time primary key, label varchar(20))`.execute(db);
    await sql`create table bigs (id decimal(30,0) primary key, label varchar(20))`.execute(db);
    await sql`create table parents (id decimal(30,0) primary key)`.execute(db);
    await sql`create table children (id int primary key, parent_id decimal(30,0) not null, foreign key (parent_id) references parents (id))`.execute(
      db,
    );
    await sql`create table docs (id int primary key)`.execute(db);
    await sql`create table chips (id binary(2) primary key)`.execute(db);
    await sql`create table doc_chips (doc_id int not null, chip_id binary(2) not null, primary key (doc_id, chip_id), foreign key (doc_id) references docs (id), foreign key (chip_id) references chips (id))`.execute(
      db,
    );
    await sql`create table rates (id decimal(10,2) primary key)`.execute(db);
    await sql`create table doc_rates (doc_id int not null, rate_id decimal(10,2) not null, primary key (doc_id, rate_id), foreign key (doc_id) references docs (id), foreign key (rate_id) references rates (id))`.execute(
      db,
    );
    await sql`create table huge (id decimal(65,0) primary key, label varchar(20))`.execute(db);
    await sql`insert into plain_uuids values ('ABCDEFAB-0000-4000-8000-000000000001', 'upper')`.execute(db);
    await sql`insert into chunks values (${Buffer.from([1, 2, 3, 4])}, 'bytes'), (${Buffer.from([0, 0, 0, 5])}, 'five')`.execute(
      db,
    );
    await sql`insert into prices values (12.50, 'twelve and a half'), (5.00, 'five')`.execute(db);
    await sql`insert into moments values ('2026-10-01 12:00:00.000', 'noon')`.execute(db);
    await sql`insert into days values ('2026-10-01', 'day')`.execute(db);
    await sql`insert into parents values (123456789012345678), (123456789012345679)`.execute(db);
    await sql`insert into children values (1, 123456789012345679)`.execute(db);
    await sql`insert into docs values (5), (6)`.execute(db);
    await sql`insert into chips values (${Buffer.from([0xff, 1])}), (${Buffer.from([0xfe, 1])})`.execute(db);
    await sql`insert into doc_chips values (5, ${Buffer.from([0xff, 1])}), (5, ${Buffer.from([0xfe, 1])}), (6, ${Buffer.from([0xff, 1])})`.execute(
      db,
    );
    await sql`insert into rates values (12.50), (13.00)`.execute(db);
    await sql`insert into doc_rates values (5, 12.50), (5, 13.00)`.execute(db);
    await sql`insert into huge values (1234567890123456789012345678901234567890, 'forty digits'), (12345678901234567890123456789012345678901234567890123456789012345, 'sixty five')`.execute(
      db,
    );
    await sql`insert into bigs values (123456789012345678, 'low'), (123456789012345679, 'high')`.execute(db);
  }, 60_000);
  afterAll(async () => {
    await close();
  });

  const repository = (table: string) =>
    new (class extends Repository<any, any> {
      static table = table;
    })(connections) as unknown as Loose;

  it('reads a char(36) as text: the case it is written in is the key', async () => {
    const uuids = repository('plain_uuids');

    expect(await uuids.find('ABCDEFAB-0000-4000-8000-000000000001')).toEqual({
      id: 'ABCDEFAB-0000-4000-8000-000000000001',
      label: 'upper',
    });
    expect(connections.metadata().kinds.get('plain_uuids')?.get('id')).toBe('other');
    expect(await uuids.find('abcdefab-0000-4000-8000-000000000001')).toBeUndefined();
  });

  it('finds a binary key by its bytes only, and nothing for a string', async () => {
    const chunks = repository('chunks');

    expect(await chunks.find(new Uint8Array([1, 2, 3, 4]))).toMatchObject({ label: 'bytes' });
    expect(await chunks.find(Buffer.from([0, 0, 0, 5]))).toMatchObject({ label: 'five' });
    expect(await chunks.find(new Uint8Array([1, 2, 3]))).toBeUndefined();
    expect(await chunks.find(new Uint8Array([1, 2, 3, 5]))).toBeUndefined();
    const sent = await attempt(connections, () => chunks.find('5'));

    expect(sent.result).toBeUndefined();
    expect(sent.sent).toEqual([]);
    expect(await chunks.exists(new Uint8Array([1, 2, 3, 4]))).toBe(true);
    expect(await chunks.delete(new Uint8Array([1, 2, 3, 4]))).toBe(true);
    expect(await chunks.exists(new Uint8Array([1, 2, 3, 4]))).toBe(false);
  });

  it('finds a decimal key by its value, whatever the scale it is written in', async () => {
    const prices = repository('prices');

    for (const value of ['12.5', '12.50', '012.500', 12.5, '+12.5'])
      expect(await prices.find(value), String(value)).toMatchObject({ label: 'twelve and a half' });
    expect(await prices.find(5)).toMatchObject({ label: 'five' });
    for (const value of ['12.51', '12.5abc', '1.25e1', '', ' 12.5', 12.51, Number.NaN, 1e21, {}, null])
      expect(await prices.find(value), String(value)).toBeUndefined();
  });

  it('finds a timestamp key by its instant, from a Date or an ISO text in UTC', async () => {
    const moments = repository('moments');

    expect(await moments.find(new Date('2026-10-01T12:00:00.000Z'))).toMatchObject({ label: 'noon' });
    expect(await moments.find('2026-10-01T12:00:00.000Z')).toMatchObject({ label: 'noon' });
    expect(await moments.find(new Date('2026-10-01T12:00:00.001Z'))).toBeUndefined();
    const sent = await attempt(connections, () => moments.find('2026-10-01 12:00:00.000'));

    expect(sent.result).toBeUndefined();
    expect(sent.sent).toEqual([]);
    expect(await moments.find(new Date(Number.NaN))).toBeUndefined();
    // Digits past the millisecond are no key of this column: the text would otherwise be cut to the row of the millisecond before.
    const finer = await attempt(connections, async () => [
      await moments.find('2026-10-01T12:00:00.000999Z'),
      await moments.find('2026-10-01T12:00:00.0001Z'),
    ]);

    expect(finer.result).toEqual([undefined, undefined]);
    expect(finer.sent).toEqual([]);
    expect(await moments.find('2026-10-01T12:00:00.000000Z')).toMatchObject({ label: 'noon' });
  });

  it('finds, changes and deletes no row for an impossible date, whichever day a Date would normalise it to', async () => {
    const moments = repository('moments');
    const days = repository('days');
    const db = connections.get<any>();

    await db
      .insertInto('moments')
      .values([
        { id: new Date('2026-03-02T12:00:00.000Z'), label: 'march' },
        { id: new Date('2026-05-01T00:00:00.000Z'), label: 'may' },
        { id: new Date('2026-01-02T00:00:00.000Z'), label: 'january' },
      ])
      .execute();
    await db.insertInto('days').values({ id: '2026-03-02', label: 'march day' }).execute();
    const impossible = ['2026-02-30T12:00:00.000Z', '2026-04-31T00:00:00Z', '2026-01-01T24:00:00Z', '2026-13-01T00:00:00Z'];
    const attempted = await attempt(connections, async () => {
      const seen: unknown[] = [];

      for (const text of impossible)
        seen.push(
          await moments.find(text),
          await moments.exists(text),
          await moments.update(text, { label: 'changed' }),
          await moments.delete(text),
          await moments.findBy('id', text),
        );
      for (const text of ['2026-02-30', '2026-04-31', '2026-00-10'])
        seen.push(await days.find(text), await days.exists(text), await days.delete(text));

      return seen;
    });

    expect(attempted.error).toBeUndefined();
    expect(attempted.result!.map((value) => value ?? false)).toEqual(attempted.result!.map(() => false));
    expect(attempted.sent).toEqual([]);
    expect(
      (await db.selectFrom('moments').select('label').orderBy('label').execute()).map((row: { label: string }) => row.label),
    ).toEqual(['january', 'march', 'may', 'noon']);
    expect(await moments.find('2026-03-02T12:00:00.000Z')).toMatchObject({ label: 'march' });
    expect(await days.find('2026-03-02')).toMatchObject({ label: 'march day' });
  });

  it('still finds a valid leap day, and finds nothing for the same day of a year that has none', async () => {
    const moments = repository('moments');
    const days = repository('days');
    const db = connections.get<any>();

    await db
      .insertInto('moments')
      .values({ id: new Date('2028-02-29T00:00:00.000Z'), label: 'leap' })
      .execute();
    await db.insertInto('days').values({ id: '2028-02-29', label: 'leap day' }).execute();
    expect(await moments.find('2028-02-29T00:00:00.000Z')).toMatchObject({ label: 'leap' });
    expect(await days.find('2028-02-29')).toMatchObject({ label: 'leap day' });
    expect(await days.findBy('id', '2028-02-29')).toMatchObject({ label: 'leap day' });
    const none = await attempt(connections, async () => [
      await moments.find('2026-02-29T00:00:00Z'),
      await days.find('2026-02-29'),
      await days.findBy('id', '2026-02-30'),
    ]);

    expect(none.result).toEqual([undefined, undefined, undefined]);
    expect(none.sent).toEqual([]);
  });

  it('finds a decimal key exactly, also when two keys differ past the digits of a float', async () => {
    const bigs = repository('bigs');

    expect(await bigs.find('123456789012345678')).toMatchObject({ label: 'low' });
    expect(await bigs.find('123456789012345679')).toMatchObject({ label: 'high' });
    expect(await bigs.exists('123456789012345679')).toBe(true);
    expect(await bigs.update('123456789012345678', { label: 'low2' })).toMatchObject({ label: 'low2' });
    expect(await bigs.update('123456789012345679', { label: 'high2' })).toMatchObject({ label: 'high2' });
    expect(await bigs.update('123456789012345679', { id: '123456789012345677' })).toMatchObject({ label: 'high2' });
    expect(await bigs.find('123456789012345677')).toMatchObject({ label: 'high2' });
    expect(await bigs.update('123456789012345677', { id: '123456789012345679' })).toMatchObject({ label: 'high2' });
    expect(await bigs.delete('123456789012345679')).toBe(true);
    expect(await bigs.find('123456789012345678')).toMatchObject({ label: 'low2' });
    expect(await bigs.find('123456789012345679')).toBeUndefined();
  });

  it('binds a child only to the parent whose decimal key is exactly the scope', async () => {
    const children = repository('children');
    const scope = (id: string) => ({ ctx: {}, scope: { param: 'parent', parent: { id }, column: 'parent_id' } });

    expect(await children.resolveRouteBinding('1', scope('123456789012345678'))).toBeUndefined();
    expect(await children.resolveRouteBinding('1', scope('123456789012345679'))).toMatchObject({ id: 1 });
  });

  it('detaches the link of one binary key, not of another that reads as the same text', async () => {
    const docs = repository('docs');

    expect(await docs.relation(5, 'chips').detach([Buffer.from([0xff, 1])])).toBe(1);
    expect(await connections.get<any>().selectFrom('doc_chips').select('doc_id').where('doc_id', '=', 5).execute()).toHaveLength(
      1,
    );
    expect(await docs.relation(6, 'chips').detach([Buffer.from([0xfe, 1])])).toBe(0);
  });

  it('detaches no link of an integer related key for an id that merely starts with its digits', async () => {
    const chips = repository('chips');
    const db = connections.get<any>();

    await db.deleteFrom('doc_chips').execute();
    await db
      .insertInto('doc_chips')
      .values({ doc_id: 5, chip_id: Buffer.from([0xfe, 1]) })
      .execute();
    expect(await chips.relation(Buffer.from([0xfe, 1]), 'docs').detach('5abc')).toBe(0);
    expect(await chips.relation(Buffer.from([0xfe, 1]), 'docs').detach('5')).toBe(1);
  });

  it('detaches the link of a decimal related key by its value, whatever the scale', async () => {
    const docs = repository('docs');

    expect(await docs.relation(5, 'rates').detach(['12.5', '99'])).toBe(1);
    expect(await docs.relation(5, 'rates').detach('13.000')).toBe(1);
  });

  it('finds a decimal key of more digits than the cast of a default scale holds', async () => {
    const huge = repository('huge');

    expect(await huge.find('1234567890123456789012345678901234567890')).toMatchObject({ label: 'forty digits' });
    expect(await huge.find('12345678901234567890123456789012345678901234567890123456789012345')).toMatchObject({
      label: 'sixty five',
    });
    expect(await huge.exists('1234567890123456789012345678901234567890')).toBe(true);
    expect(await huge.find('1234567890123456789012345678901234567891')).toBeUndefined();
    expect(await huge.delete('1234567890123456789012345678901234567890')).toBe(true);
  });

  it('finds a date key by its text', async () => {
    const days = repository('days');

    expect(await days.find('2026-10-01')).toMatchObject({ label: 'day' });
    expect(await days.find('2026-10-02')).toBeUndefined();
    const sent = await attempt(connections, async () => [
      await days.find('2026-10-1'),
      await days.find('2026-10-01T00:00:00Z'),
      await days.find(20261001),
    ]);

    expect(sent.result).toEqual([undefined, undefined, undefined]);
    expect(sent.sent).toEqual([]);
  });

  it('refuses a key of a type it cannot compare exactly, naming the column, and sends no query', async () => {
    const hours = repository('hours');

    await hours.find('x').catch(() => undefined);
    const refused = await attempt(connections, () => hours.find('12:00:00'));

    expect(refused.error).toBeInstanceOf(TypeError);
    expect((refused.error as Error).message).toMatch(/hours\.id is a time column/);
    expect(refused.sent).toEqual([]);
  });
});
