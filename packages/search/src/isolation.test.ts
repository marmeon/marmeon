import { Clock, ConsoleLogger, type Application, type Logger } from '@marmeon/core';
import { Connections, sql, type Connection, type Database } from '@marmeon/database';
import { afterEach, describe, expect, it } from 'vitest';
import { migratedApp, PGSQL_URL } from './__fixtures__/databases.ts';
import { SearchDriver } from './driver.ts';
import { Rebuilder } from './rebuild.ts';
import { SearchIndexes } from './registry.ts';
import { IndexReader, Search } from './search.ts';
import { SearchIndex, type SearchDocument } from './search-index.ts';

// On Postgres, a transaction of the app at REPEATABLE READ or SERIALIZABLE reads from the snapshot of its first statement. The database
// driver then writes after the commit, in a transaction of search's own at READ COMMITTED, so what another transaction committed
// meanwhile is in the index whatever shape source() has.

interface PageRow {
  id: number;
  title: string;
  author: string;
}

type Level = 'repeatable read' | 'serializable';

/** The pages with the name of their author, inner joined. */
class IsolationPageIndex extends SearchIndex<PageRow> {
  static readonly index = 'isolation-pages';
  static readonly key = 'id';
  static readonly fields = { title: 'highest', author: 'normal' } as const;

  source(db: Database) {
    return (db as unknown as Connection<any>)
      .selectFrom('pages')
      .innerJoin('isolation_authors', 'isolation_authors.author_id', 'pages.tenant')
      .select(['pages.id as id', 'pages.title as title', 'isolation_authors.name as author']);
  }

  toDocument(row: PageRow): SearchDocument<typeof IsolationPageIndex> {
    return { fields: { title: row.title, author: row.author } };
  }
}

/** Builds a document that breaks the checks once `broken.on` is set. */
const broken = { on: false };

class BrokenPageIndex extends IsolationPageIndex {
  override toDocument(row: PageRow): SearchDocument<typeof IsolationPageIndex> {
    return broken.on ? ({ fields: { title: row.title }, surprise: true } as never) : super.toDocument(row);
  }
}

/** Left join: the authors table is on the nullable side. */
class OuterPageIndex extends IsolationPageIndex {
  override source(db: Database) {
    return (db as unknown as Connection<any>)
      .selectFrom('pages')
      .leftJoin('isolation_authors', 'isolation_authors.author_id', 'pages.tenant')
      .select(['pages.id as id', 'pages.title as title', 'isolation_authors.name as author']);
  }
}

/** Grouped: `for share` would refuse it. */
class GroupedPageIndex extends IsolationPageIndex {
  override source(db: Database) {
    return (db as unknown as Connection<any>)
      .selectFrom('pages')
      .innerJoin('isolation_authors', 'isolation_authors.author_id', 'pages.tenant')
      .select(['pages.id as id', 'pages.title as title', 'isolation_authors.name as author'])
      .groupBy(['pages.id', 'isolation_authors.name']);
  }
}

/** Pages without a takedown, through a subquery that no row lock reaches. */
class TakedownPageIndex extends IsolationPageIndex {
  override source(db: Database) {
    return (db as unknown as Connection<any>)
      .selectFrom('pages')
      .innerJoin('isolation_authors', 'isolation_authors.author_id', 'pages.tenant')
      .select(['pages.id as id', 'pages.title as title', 'isolation_authors.name as author'])
      .where((eb: any) => eb.not(eb.exists(eb.selectFrom('isolation_takedowns').select('page_id').whereRef('isolation_takedowns.page_id', '=', 'pages.id'))));
  }
}

const silent: Logger = Object.assign(new ConsoleLogger(), { debug() {}, info() {} });

type PageIndexClass = typeof IsolationPageIndex;

const closing: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const close of closing.splice(0)) await close();
});

interface Scene {
  readonly app: Application;
  readonly db: Connection<any>;
  readonly connections: Connections;
  readonly search: Search;
}

async function start(Index: PageIndexClass = IsolationPageIndex, sessionOptions?: string): Promise<Scene> {
  const { app, close } = await migratedApp('pgsql', [Index], {}, [], sessionOptions);
  closing.push(close);
  const connections = app.container.make(Connections);
  const db = connections.get();
  await sql`create table isolation_authors (author_id integer primary key, name text not null)`.execute(db);
  await sql`create table isolation_takedowns (page_id integer primary key)`.execute(db);
  await sql`insert into isolation_authors (author_id, name) values (1, 'Ada')`.execute(db);
  await sql`insert into pages (id, slug, title, audience, tenant) values (1, 'one', 'Old title', 'public', 1)`.execute(db);
  return { app, db, connections, search: app.container.make(Search) };
}

const documents = async (db: Connection<any>): Promise<{ key: string; a: string; c: string }[]> =>
  (await sql<{ key: string; a: string; c: string }>`select key, a, c from search_documents where index_name = 'isolation-pages' order by key`.execute(db)).rows;

/**
 * Transaction A takes its snapshot, `change` commits in another session, then A runs `work` and commits. Resolves with what A threw
 * and what the documents table holds after.
 */
async function raced(
  scene: Scene,
  level: Level | 'read committed',
  change: (db: Connection<any>) => Promise<unknown>,
  work: (search: Search, scene: Scene) => Promise<unknown>,
): Promise<{ error: unknown; documents: { key: string; a: string; c: string }[] }> {
  const { db, connections, search } = scene;
  let snapshotTaken!: () => void;
  const taken = new Promise<void>((resolve) => (snapshotTaken = resolve));
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const first = connections
    .transaction(
      async () => {
        await sql`select count(*) from pages`.execute(connections.get());
        snapshotTaken();
        await gate;
        await work(search, scene);
      },
      { isolationLevel: level },
    )
    .then(() => undefined, (error: unknown) => error);
  await taken;
  // Outside the call chain of A: another connection, committed before A goes on.
  await change(db);
  release();
  return { error: await first, documents: await documents(db) };
}

describe.skipIf(!PGSQL_URL).each(['repeatable read', 'serializable'] as const)('search.index() and remove() in a transaction at %s on Postgres', (level) => {
  it('writes the title another transaction committed after the snapshot, once the transaction commits', async () => {
    const scene = await start();
    const result = await raced(scene, level, (db) => sql`update pages set title = 'New title' where id = 1`.execute(db), (search) => search.index(IsolationPageIndex, 1));
    expect(result.error).toBeUndefined();
    expect(result.documents).toEqual([{ key: '1', a: 'New title', c: 'Ada' }]);
  });

  it('writes the author another transaction changed in the joined row after the snapshot', async () => {
    const scene = await start();
    const result = await raced(scene, level, (db) => sql`update isolation_authors set name = 'Grace' where author_id = 1`.execute(db), (search) => search.index(IsolationPageIndex, 1));
    expect(result.error).toBeUndefined();
    expect(result.documents).toEqual([{ key: '1', a: 'Old title', c: 'Grace' }]);
  });

  it('writes no document for a row another transaction deleted after the snapshot', async () => {
    const scene = await start();
    const result = await raced(scene, level, (db) => sql`delete from pages where id = 1`.execute(db), (search) => search.index(IsolationPageIndex, 1));
    expect(result.error).toBeUndefined();
    expect(result.documents).toEqual([]);
  });

  it('indexes a row another transaction inserted after the snapshot', async () => {
    const scene = await start();
    const result = await raced(scene, level, (db) => sql`insert into pages (id, slug, title, audience, tenant) values (2, 'two', 'Inserted', 'public', 1)`.execute(db), (search) => search.index(IsolationPageIndex, 2));
    expect(result.error).toBeUndefined();
    expect(result.documents).toEqual([{ key: '2', a: 'Inserted', c: 'Ada' }]);
  });

  it('removes a document another transaction committed after the snapshot', async () => {
    const scene = await start();
    const result = await raced(scene, level, () => scene.search.index(IsolationPageIndex, 1), (search) => search.remove(IsolationPageIndex, 1));
    expect(result.error).toBeUndefined();
    expect(result.documents).toEqual([]);
  });

  it('leaves no document for a row a not-exists subquery of source() excludes since the snapshot', async () => {
    const scene = await start(TakedownPageIndex);
    const result = await raced(scene, level, (db) => sql`insert into isolation_takedowns (page_id) values (1)`.execute(db), (search) => search.index(TakedownPageIndex, 1));
    expect(result.error).toBeUndefined();
    expect(result.documents).toEqual([]);
  });

  it.each([
    ['a left join', OuterPageIndex],
    ['a group by', GroupedPageIndex],
  ])('indexes a source with %s', async (_name, Index) => {
    const scene = await start(Index);
    const result = await raced(scene, level, (db) => sql`update pages set title = 'New title' where id = 1`.execute(db), (search) => search.index(Index, 1));
    expect(result.error).toBeUndefined();
    expect(result.documents).toEqual([{ key: '1', a: 'New title', c: 'Ada' }]);
  });

  it('writes nothing when the transaction rolls back (a guard of what holds without the deferral too)', async () => {
    const scene = await start();
    const result = await raced(scene, level, () => Promise.resolve(), async (search) => {
      await search.index(IsolationPageIndex, 1);
      throw new Error('rolled back');
    });
    expect((result.error as Error).message).toBe('rolled back');
    expect(result.documents).toEqual([]);
  });

  it('does not show the document to a search inside the transaction before the commit (the documented limit)', async () => {
    const scene = await start();
    const seen: number[] = [];
    await raced(scene, level, () => Promise.resolve(), async (search) => {
      await search.index(IsolationPageIndex, 1);
      const result = await search.query({ in: IsolationPageIndex, term: 'Old' });
      seen.push(result.ok ? result.value.data.length : -1);
    });
    expect(seen).toEqual([0]);
    const after = await scene.search.query({ in: IsolationPageIndex, term: 'Old' });
    expect(after.ok && after.value.data.length).toBe(1);
  });
});

describe.skipIf(!PGSQL_URL)('search.index() and remove() in a transaction at READ COMMITTED on Postgres', () => {
  it('writes in the transaction: the document is there before the commit', async () => {
    const scene = await start();
    const seen: number[] = [];
    await raced(scene, 'read committed', () => Promise.resolve(), async (search) => {
      await search.index(IsolationPageIndex, 1);
      const result = await search.query({ in: IsolationPageIndex, term: 'Old' });
      seen.push(result.ok ? result.value.data.length : -1);
    });
    expect(seen).toEqual([1]);
  });
});

/** The level the session of the app starts its transactions at, set in the URL of its connection. */
const DEFAULT_REPEATABLE = '-c default_transaction_isolation=repeatable\\ read';

async function levelOf(scene: Scene): Promise<string> {
  return (await sql<{ level: string }>`select current_setting('transaction_isolation') as level`.execute(scene.connections.get())).rows[0]!.level;
}

/** Records the level of every statement of the driver that writes, and of the sweep. */
function levelsOfWrites(scene: Scene): string[] {
  const levels: string[] = [];
  const driver = scene.app.container.make(SearchDriver) as SearchDriver & { deleteUnchanged(...rest: unknown[]): Promise<number> };
  const upsert = driver.upsert.bind(driver);
  const remove = driver.delete.bind(driver);
  const sweep = driver.deleteUnchanged.bind(driver);
  driver.upsert = async (index, found) => (levels.push(await levelOf(scene)), upsert(index, found));
  driver.delete = async (index, keys) => (levels.push(await levelOf(scene)), remove(index, keys));
  driver.deleteUnchanged = async (...rest) => (levels.push(`sweep ${await levelOf(scene)}`), sweep(...rest));
  return levels;
}

function rebuilderOf(scene: Scene): Rebuilder {
  const c = scene.app.container;
  return new Rebuilder({ indexes: c.make(SearchIndexes), reader: c.make(IndexReader), driver: () => c.make(SearchDriver), connections: () => c.make(Connections), container: c, clock: c.make(Clock) });
}

const run = { batch: 500, fresh: false, report: () => {} };

describe.skipIf(!PGSQL_URL)('search on a connection whose sessions default to REPEATABLE READ', () => {
  it('runs index() and remove() outside a transaction at READ COMMITTED', async () => {
    const scene = await start(IsolationPageIndex, DEFAULT_REPEATABLE);
    expect(await levelOf(scene)).toBe('repeatable read');
    const levels = levelsOfWrites(scene);
    await scene.search.index(IsolationPageIndex, 1);
    await scene.search.remove(IsolationPageIndex, 1);
    expect(levels).toEqual(['read committed', 'read committed']);
  });

  it('runs the batches and the sweep of a rebuild at READ COMMITTED', async () => {
    const scene = await start(IsolationPageIndex, DEFAULT_REPEATABLE);
    expect(await levelOf(scene)).toBe('repeatable read');
    // A document whose row never existed: the sweep removes it.
    await sql`insert into search_documents (index_name, key) values ('isolation-pages', '99')`.execute(scene.db);
    const levels = levelsOfWrites(scene);
    expect(await rebuilderOf(scene).rebuild(IsolationPageIndex, run)).toMatchObject({ status: 'done', indexed: 1, removed: 1 });
    expect(levels).toContain('sweep read committed');
    expect(levels.filter((level) => level.startsWith('sweep'))).toEqual(['sweep read committed']);
    expect(levels.filter((level) => !level.startsWith('sweep') && level !== 'read committed')).toEqual([]);
  });

  it('defers a write in an app transaction that takes the default level', async () => {
    const scene = await start(IsolationPageIndex, DEFAULT_REPEATABLE);
    const seen: number[] = [];
    await scene.connections.transaction(async () => {
      await scene.search.index(IsolationPageIndex, 1);
      seen.push((await documents(scene.db)).length);
    });
    expect(seen).toEqual([0]);
    expect((await documents(scene.db)).length).toBe(1);
  });
});

describe.skipIf(!PGSQL_URL)('search on a connection whose sessions default to READ UNCOMMITTED, which Postgres runs as READ COMMITTED', () => {
  it('writes inside the transaction, where a search finds the document before the commit', async () => {
    const scene = await start(IsolationPageIndex, '-c default_transaction_isolation=read\\ uncommitted');
    const seen: number[] = [];
    await scene.connections.transaction(async () => {
      expect(await levelOf(scene)).toBe('read uncommitted');
      await scene.search.index(IsolationPageIndex, 1);
      const result = await scene.search.query({ in: IsolationPageIndex, term: 'Old' });
      seen.push(result.ok ? result.value.data.length : -1);
    });
    expect(seen).toEqual([1]);
  });
});

describe.skipIf(!PGSQL_URL)('a write after the commit that fails, at REPEATABLE READ', () => {
  async function failing(code?: string) {
    const scene = await start();
    await scene.search.index(IsolationPageIndex, 1);
    expect((await documents(scene.db)).map((document) => document.a)).toEqual(['Old title']);
    const driver = scene.app.container.make(SearchDriver);
    const down = Object.assign(new Error('driver down'), code === undefined ? {} : { code });
    driver.upsert = () => Promise.reject(down);
    return { scene, down };
  }

  it.each([[undefined], ['40P01']])('commits the change of the app, removes the old document and throws an error of search without a code (driver code %s)', async (code) => {
    const { scene, down } = await failing(code);
    const result = await raced(scene, 'repeatable read', () => Promise.resolve(), async (search) => {
      await sql`update pages set title = 'Taken down' where id = 1`.execute(scene.connections.get());
      await search.index(IsolationPageIndex, 1);
    });
    const error = result.error as Error;
    expect(error.message).toContain('Your transaction is committed: do not run it again.');
    expect(error.message).toContain('The documents of 1 key was removed from the index');
    expect('code' in error).toBe(false);
    expect(error.cause).toBe(down);
    expect((await sql<{ title: string }>`select title from pages where id = 1`.execute(scene.db)).rows[0]!.title).toBe('Taken down');
    expect(result.documents).toEqual([]);
  });

  it('reports a failed removal and keeps the cause', async () => {
    const { scene, down } = await failing();
    const driver = scene.app.container.make(SearchDriver);
    driver.delete = () => Promise.reject(new Error('delete down'));
    const result = await raced(scene, 'repeatable read', () => Promise.resolve(), (search) => search.index(IsolationPageIndex, 1));
    const error = result.error as Error;
    expect(error.message).toContain('Removing them failed too (delete down)');
    expect(error.cause).toBe(down);
  });

  it('fails remove() the same way when the delete fails', async () => {
    const scene = await start();
    await scene.search.index(IsolationPageIndex, 1);
    const down = new Error('delete down');
    const driver = scene.app.container.make(SearchDriver);
    const remove = driver.delete.bind(driver);
    // Only the first delete fails: the cleanup that follows it removes the document.
    let calls = 0;
    driver.delete = (index, keys) => (calls++ === 0 ? Promise.reject(down) : remove(index, keys));
    const result = await raced(scene, 'repeatable read', () => Promise.resolve(), (search) => search.remove(IsolationPageIndex, 1));
    expect(result.documents).toEqual([]);
    expect((result.error as Error).cause).toBe(down);
    expect((result.error as Error).message).toContain('search.remove() could not write');
    expect('code' in (result.error as Error)).toBe(false);
  });

  it('throws an AggregateError of one error of search per call when several calls fail', async () => {
    const { scene, down } = await failing();
    const result = await raced(scene, 'repeatable read', () => Promise.resolve(), async (search) => {
      await search.index(IsolationPageIndex, 1);
      await search.index(IsolationPageIndex, 1);
    });
    const error = result.error as AggregateError;
    expect(error).toBeInstanceOf(AggregateError);
    expect(error.errors).toHaveLength(2);
    for (const each of error.errors as Error[]) {
      expect(each.cause).toBe(down);
      expect('code' in each).toBe(false);
    }
  });

  it('throws the error of the read after the commit as well, with its TypeError as the cause, and removes the old document', async () => {
    const scene = await start(BrokenPageIndex);
    await scene.search.index(BrokenPageIndex, 1);
    expect(await documents(scene.db)).toHaveLength(1);
    broken.on = true;
    const result = await raced(scene, 'repeatable read', () => Promise.resolve(), (search) => search.index(BrokenPageIndex, 1)).finally(() => (broken.on = false));
    expect((result.error as Error).cause).toBeInstanceOf(TypeError);
    expect(result.documents).toEqual([]);
  });
});

describe.skipIf(!PGSQL_URL)('a write after the commit and the transactions around it, at REPEATABLE READ', () => {
  it('writes nothing for a savepoint that rolls back while the outer transaction commits', async () => {
    const scene = await start();
    const result = await raced(scene, 'repeatable read', () => Promise.resolve(), async (search) => {
      await scene.connections.transaction(async () => {
        await search.index(IsolationPageIndex, 1);
        throw new Error('savepoint rolled back');
      }).catch(() => undefined);
    });
    expect(result.error).toBeUndefined();
    expect(result.documents).toEqual([]);
  });

  it('writes after the commit of the outer transaction for a savepoint that commits', async () => {
    const scene = await start();
    const inside: number[] = [];
    const result = await raced(scene, 'repeatable read', () => Promise.resolve(), async (search) => {
      await scene.connections.transaction(() => search.index(IsolationPageIndex, 1));
      inside.push((await documents(scene.db)).length);
    });
    expect(result.error).toBeUndefined();
    expect(inside).toEqual([0]);
    expect(result.documents).toHaveLength(1);
  });

  /** A second set of connections to the database of the scene: its frames carry the label `default` too, but are not the app's. */
  async function secondConnections(scene: Scene): Promise<Connections> {
    const url = new URL(PGSQL_URL!);
    url.pathname = `/${(await sql<{ name: string }>`select current_database() as name`.execute(scene.db)).rows[0]!.name}`;
    return new Connections({ connections: { default: { driver: 'pgsql', url: url.href }, other: { driver: 'pgsql', url: url.href } }, root: '/', logger: silent });
  }

  it.each(['other', 'default'] as const)('refuses a transaction of the app that runs inside a transaction of another set of connections (named %s)', async (connection) => {
    const scene = await start();
    const other = await secondConnections(scene);
    try {
      await expect(
        other.transaction(() => scene.connections.transaction(() => scene.search.index(IsolationPageIndex, 1), { isolationLevel: 'repeatable read' }), { connection }),
      ).rejects.toThrow('inside a transaction of another connection');
      expect(await documents(scene.db)).toEqual([]);
    } finally {
      await other.destroy();
    }
  });

  it('refuses a transaction of the app inside a transaction of another connection inside a transaction of the app', async () => {
    const scene = await start();
    const other = await secondConnections(scene);
    try {
      await expect(
        scene.connections.transaction(
          () => other.transaction(() => scene.connections.transaction(() => scene.search.index(IsolationPageIndex, 1)), { connection: 'other' }),
          { isolationLevel: 'repeatable read' },
        ),
      ).rejects.toThrow('inside a transaction of another connection');
      expect(await documents(scene.db)).toEqual([]);
    } finally {
      await other.destroy();
    }
  });

  it('writes after the commit of the app when index() runs in a transaction of another connection that rolls back inside it', async () => {
    const scene = await start();
    const other = await secondConnections(scene);
    try {
      const result = await raced(scene, 'repeatable read', () => Promise.resolve(), async (search) => {
        await other
          .transaction(async () => {
            await search.index(IsolationPageIndex, 1);
            throw new Error('inner rolled back');
          }, { connection: 'other' })
          .catch(() => undefined);
      });
      expect(result.error).toBeUndefined();
      expect(result.documents).toHaveLength(1);
    } finally {
      await other.destroy();
    }
  });

  it('writes every batch of more than 500 keys after the commit', async () => {
    const scene = await start();
    await sql`insert into pages (id, slug, title, audience, tenant) select g, 'p' || g, 'Title ' || g, 'public', 1 from generate_series(2, 1200) as g`.execute(scene.db);
    const keys = Array.from({ length: 1200 }, (_, at) => at + 1);
    const result = await raced(scene, 'repeatable read', () => Promise.resolve(), (search) => search.index(IsolationPageIndex, keys));
    expect(result.error).toBeUndefined();
    expect(result.documents).toHaveLength(1200);
  });
});

describe.skipIf(!PGSQL_URL)('a rebuild or a flush inside a transaction of the app on Postgres', () => {
  const refusal = 'A rebuild or a flush of a search index must see every row that has committed, which a transaction at REPEATABLE READ or SERIALIZABLE does not: run it outside a transaction, or at READ COMMITTED.';

  it.each(['repeatable read', 'serializable'] as const)('refuses the rebuild at %s and leaves no row in search_rebuilds', async (level) => {
    const scene = await start();
    await expect(scene.connections.transaction(() => rebuilderOf(scene).rebuild(IsolationPageIndex, run), { isolationLevel: level })).rejects.toThrow(refusal);
    expect((await sql<{ n: number }>`select count(*)::int as n from search_rebuilds`.execute(scene.db)).rows[0]!.n).toBe(0);
  });

  it.each(['repeatable read', 'serializable'] as const)('refuses the flush at %s and leaves the documents', async (level) => {
    const scene = await start();
    await scene.search.index(IsolationPageIndex, 1);
    const info = scene.app.container.make(SearchIndexes).info(IsolationPageIndex);
    await expect(scene.connections.transaction(() => rebuilderOf(scene).flush(info), { isolationLevel: level })).rejects.toThrow(refusal);
    expect(await documents(scene.db)).toHaveLength(1);
  });

  it('runs the rebuild inside a transaction at READ COMMITTED', async () => {
    const scene = await start();
    const outcome = await scene.connections.transaction(() => rebuilderOf(scene).rebuild(IsolationPageIndex, run), { isolationLevel: 'read committed' });
    expect(outcome).toMatchObject({ status: 'done', indexed: 1 });
  });
});
