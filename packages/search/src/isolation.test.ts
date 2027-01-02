import { Clock, ConsoleLogger, TransactionFinishedError, type Application, type Logger } from '@marmeon/core';
import { Connections, Repository, sql, type Connection, type Database, type Transaction } from '@marmeon/database';
import { afterEach, describe, expect, it } from 'vitest';
import { migratedApp, PGSQL_URL } from './__fixtures__/databases.ts';
import { SearchDriver } from './driver.ts';
import { keyId } from './key.ts';
import { Rebuilder } from './rebuild.ts';
import { SearchIndexes } from './registry.ts';
import { hasCode, IndexReader, LOCK_CLASS, Search } from './search.ts';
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

/** A repository on the `pages` table, bound to a transaction with `using(trx)`. */
class PageRepository extends Repository<'pages', { pages: { id: number } }> {
  static table = 'pages' as const;
}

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

/** Throws what has no text once `unreadable.on` is set. */
const unreadable = { on: false };

class UnreadablePageIndex extends IsolationPageIndex {
  override toDocument(row: PageRow): SearchDocument<typeof IsolationPageIndex> {
    if (unreadable.on) throw Object.create(null);

    return super.toDocument(row);
  }
}

/** A row titled `BREAK` builds a document that breaks the checks. */
class MixedPageIndex extends IsolationPageIndex {
  override toDocument(row: PageRow): SearchDocument<typeof IsolationPageIndex> {
    return row.title === 'BREAK' ? ({ fields: { title: row.title }, surprise: true } as never) : super.toDocument(row);
  }
}

/** Distinct hyphenated words, more than a tsvector of Postgres holds. */
function tooLongText(): string {
  let next = 0;
  const word = (): string => {
    let value = next++;
    let text = '';

    for (let i = 0; i < 4; i++) {
      text += String.fromCodePoint(0x4e00 + (value % 20000));
      value = Math.floor(value / 20000);
    }

    return text;
  };
  const parts: string[] = [];

  for (let i = 0; i < 19_900; i++) parts.push(`${word()}-${word()}`);

  return parts.join(' ');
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
      .where((eb: any) =>
        eb.not(
          eb.exists(
            eb.selectFrom('isolation_takedowns').select('page_id').whereRef('isolation_takedowns.page_id', '=', 'pages.id'),
          ),
        ),
      );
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
  (
    await sql<{
      key: string;
      a: string;
      c: string;
    }>`select key, a, c from search_documents where index_name = 'isolation-pages' order by key`.execute(db)
  ).rows;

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
    .then(
      () => undefined,
      (error: unknown) => error,
    );

  await taken;
  // Outside the call chain of A: another connection, committed before A goes on.
  await change(db);
  release();

  return { error: await first, documents: await documents(db) };
}

describe.skipIf(!PGSQL_URL).each(['repeatable read', 'serializable'] as const)(
  'search.index() and remove() in a transaction at %s on Postgres',
  (level) => {
    it('writes the title another transaction committed after the snapshot, once the transaction commits', async () => {
      const scene = await start();
      const result = await raced(
        scene,
        level,
        (db) => sql`update pages set title = 'New title' where id = 1`.execute(db),
        (search) => search.index(IsolationPageIndex, 1),
      );

      expect(result.error).toBeUndefined();
      expect(result.documents).toEqual([{ key: '1', a: 'New title', c: 'Ada' }]);
    });

    it('writes the author another transaction changed in the joined row after the snapshot', async () => {
      const scene = await start();
      const result = await raced(
        scene,
        level,
        (db) => sql`update isolation_authors set name = 'Grace' where author_id = 1`.execute(db),
        (search) => search.index(IsolationPageIndex, 1),
      );

      expect(result.error).toBeUndefined();
      expect(result.documents).toEqual([{ key: '1', a: 'Old title', c: 'Grace' }]);
    });

    it('writes no document for a row another transaction deleted after the snapshot', async () => {
      const scene = await start();
      const result = await raced(
        scene,
        level,
        (db) => sql`delete from pages where id = 1`.execute(db),
        (search) => search.index(IsolationPageIndex, 1),
      );

      expect(result.error).toBeUndefined();
      expect(result.documents).toEqual([]);
    });

    it('indexes a row another transaction inserted after the snapshot', async () => {
      const scene = await start();
      const result = await raced(
        scene,
        level,
        (db) => sql`insert into pages (id, slug, title, audience, tenant) values (2, 'two', 'Inserted', 'public', 1)`.execute(db),
        (search) => search.index(IsolationPageIndex, 2),
      );

      expect(result.error).toBeUndefined();
      expect(result.documents).toEqual([{ key: '2', a: 'Inserted', c: 'Ada' }]);
    });

    it('removes a document another transaction committed after the snapshot', async () => {
      const scene = await start();
      const result = await raced(
        scene,
        level,
        () => scene.search.index(IsolationPageIndex, 1),
        (search) => search.remove(IsolationPageIndex, 1),
      );

      expect(result.error).toBeUndefined();
      expect(result.documents).toEqual([]);
    });

    it('leaves no document for a row a not-exists subquery of source() excludes since the snapshot', async () => {
      const scene = await start(TakedownPageIndex);
      const result = await raced(
        scene,
        level,
        (db) => sql`insert into isolation_takedowns (page_id) values (1)`.execute(db),
        (search) => search.index(TakedownPageIndex, 1),
      );

      expect(result.error).toBeUndefined();
      expect(result.documents).toEqual([]);
    });

    it.each([
      ['a left join', OuterPageIndex],
      ['a group by', GroupedPageIndex],
    ])('indexes a source with %s', async (_name, Index) => {
      const scene = await start(Index);
      const result = await raced(
        scene,
        level,
        (db) => sql`update pages set title = 'New title' where id = 1`.execute(db),
        (search) => search.index(Index, 1),
      );

      expect(result.error).toBeUndefined();
      expect(result.documents).toEqual([{ key: '1', a: 'New title', c: 'Ada' }]);
    });

    it('writes nothing when the transaction rolls back (a guard of what holds without the deferral too)', async () => {
      const scene = await start();
      const result = await raced(
        scene,
        level,
        () => Promise.resolve(),
        async (search) => {
          await search.index(IsolationPageIndex, 1);
          throw new Error('rolled back');
        },
      );

      expect((result.error as Error).message).toBe('rolled back');
      expect(result.documents).toEqual([]);
    });

    it('does not show the document to a search inside the transaction before the commit (the documented limit)', async () => {
      const scene = await start();
      const seen: number[] = [];

      await raced(
        scene,
        level,
        () => Promise.resolve(),
        async (search) => {
          await search.index(IsolationPageIndex, 1);
          const result = await search.query({ in: IsolationPageIndex, term: 'Old' });

          seen.push(result.ok ? result.value.data.length : -1);
        },
      );
      expect(seen).toEqual([0]);
      const after = await scene.search.query({ in: IsolationPageIndex, term: 'Old' });

      expect(after.ok && after.value.data.length).toBe(1);
    });
  },
);

describe.skipIf(!PGSQL_URL)('search.index() and remove() in a transaction at READ COMMITTED on Postgres', () => {
  it('writes in the transaction: the document is there before the commit', async () => {
    const scene = await start();
    const seen: number[] = [];

    await raced(
      scene,
      'read committed',
      () => Promise.resolve(),
      async (search) => {
        await search.index(IsolationPageIndex, 1);
        const result = await search.query({ in: IsolationPageIndex, term: 'Old' });

        seen.push(result.ok ? result.value.data.length : -1);
      },
    );
    expect(seen).toEqual([1]);
  });
});

/** The level the session of the app starts its transactions at, set in the URL of its connection. */
const DEFAULT_REPEATABLE = '-c default_transaction_isolation=repeatable\\ read';

async function levelOf(scene: Scene): Promise<string> {
  return (await sql<{ level: string }>`select current_setting('transaction_isolation') as level`.execute(scene.connections.get()))
    .rows[0]!.level;
}

/** Records the level of every statement of the driver that writes, and of the sweep. */
function levelsOfWrites(scene: Scene): string[] {
  const levels: string[] = [];
  const driver = scene.app.container.make(SearchDriver) as SearchDriver & {
    deleteUnchanged(...rest: unknown[]): Promise<number>;
  };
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

  return new Rebuilder({
    indexes: c.make(SearchIndexes),
    reader: c.make(IndexReader),
    driver: () => c.make(SearchDriver),
    connections: () => c.make(Connections),
    container: c,
    clock: c.make(Clock),
  });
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

describe.skipIf(!PGSQL_URL)(
  'search on a connection whose sessions default to READ UNCOMMITTED, which Postgres runs as READ COMMITTED',
  () => {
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
  },
);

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

  it.each([[undefined], ['40P01']])(
    'commits the change of the app, removes the old document and throws an error of search without a code (driver code %s)',
    async (code) => {
      const { scene, down } = await failing(code);
      const result = await raced(
        scene,
        'repeatable read',
        () => Promise.resolve(),
        async (search) => {
          await sql`update pages set title = 'Taken down' where id = 1`.execute(scene.connections.get());
          await search.index(IsolationPageIndex, 1);
        },
      );
      const error = result.error as Error;

      expect(error.message).toContain('Your transaction is committed: do not run it again.');
      expect(error.message).toContain('The documents of 1 key was removed from the index');
      expect('code' in error).toBe(false);
      expect(error.cause).toBe(down);
      expect((await sql<{ title: string }>`select title from pages where id = 1`.execute(scene.db)).rows[0]!.title).toBe(
        'Taken down',
      );
      expect(result.documents).toEqual([]);
    },
  );

  it('reports a failed removal and keeps the cause', async () => {
    const { scene, down } = await failing();
    const driver = scene.app.container.make(SearchDriver);

    driver.delete = () => Promise.reject(new Error('delete down'));
    const result = await raced(
      scene,
      'repeatable read',
      () => Promise.resolve(),
      (search) => search.index(IsolationPageIndex, 1),
    );
    const error = result.error as Error;

    expect(error.message).toContain('Removing them failed too (delete down)');
    expect(error.cause).toBe(down);
  });

  it('reports a removal that failed with what cannot be read, and keeps the cause', async () => {
    const { scene, down } = await failing();
    const driver = scene.app.container.make(SearchDriver);

    driver.delete = () => Promise.reject(Object.create(null));
    const result = await raced(
      scene,
      'repeatable read',
      () => Promise.resolve(),
      (search) => search.index(IsolationPageIndex, 1),
    );
    const error = result.error as Error;

    expect(error.message).toContain('Removing them failed too (an error)');
    expect(error.message).toContain('do not run it again');
    expect(error.cause).toBe(down);
  });

  it('does not say the documents were removed when the removal rejected with undefined', async () => {
    const { scene, down } = await failing();
    const driver = scene.app.container.make(SearchDriver);

    driver.delete = () => Promise.reject(undefined);
    const result = await raced(
      scene,
      'repeatable read',
      () => Promise.resolve(),
      (search) => search.index(IsolationPageIndex, 1),
    );
    const error = result.error as Error;

    expect(error.message).toContain('Removing them failed too (The delete failed.)');
    expect(error.message).not.toContain('removed from the index');
    expect(error.cause).toBe(down);
  });

  it('names the keys of a document that failed after the commit with what cannot be read', async () => {
    const scene = await start(UnreadablePageIndex);

    await scene.search.index(UnreadablePageIndex, 1);
    unreadable.on = true;
    const result = await raced(
      scene,
      'repeatable read',
      () => Promise.resolve(),
      (search) => search.index(UnreadablePageIndex, 1),
    ).finally(() => (unreadable.on = false));
    const { message } = result.error as Error;

    expect(message).toContain('after your transaction committed (keys 1): an error');
    expect(message).toContain('do not run it again');
    expect(result.documents).toEqual([]);
  });

  it('fails remove() the same way when the delete fails', async () => {
    const scene = await start();

    await scene.search.index(IsolationPageIndex, 1);
    const down = new Error('delete down');
    const driver = scene.app.container.make(SearchDriver);
    const remove = driver.delete.bind(driver);
    let calls = 0;

    // The first delete is the one inside the transaction; the second, after the commit, fails; the cleanup after it succeeds.
    driver.delete = (index, keys) => (calls++ === 1 ? Promise.reject(down) : remove(index, keys));
    const result = await raced(
      scene,
      'repeatable read',
      () => Promise.resolve(),
      (search) => search.remove(IsolationPageIndex, 1),
    );

    expect(result.documents).toEqual([]);
    // The delete in the transaction, the failed one after the commit, and the cleanup that follows it.
    expect(calls).toBe(3);
    expect((result.error as Error).cause).toBe(down);
    expect((result.error as Error).message).toContain('The documents of 1 key was removed from the index');
    expect((result.error as Error).message).toContain('search.remove() could not write');
    expect('code' in (result.error as Error)).toBe(false);
  });

  it('throws an AggregateError of one error of search per call when several calls fail', async () => {
    const { scene, down } = await failing();
    const result = await raced(
      scene,
      'repeatable read',
      () => Promise.resolve(),
      async (search) => {
        await search.index(IsolationPageIndex, 1);
        await search.index(IsolationPageIndex, 1);
      },
    );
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
    const result = await raced(
      scene,
      'repeatable read',
      () => Promise.resolve(),
      (search) => search.index(BrokenPageIndex, 1),
    ).finally(() => (broken.on = false));

    expect((result.error as Error).cause).toBeInstanceOf(TypeError);
    expect(result.documents).toEqual([]);
  });
});

describe.skipIf(!PGSQL_URL).each(['repeatable read', 'serializable'] as const)(
  'a key in another spelling in a transaction at %s',
  (level) => {
    async function redacted() {
      const scene = await start();

      await scene.search.index(IsolationPageIndex, 1);
      expect((await documents(scene.db)).map((document) => document.a)).toEqual(['Old title']);
      const result = await raced(
        scene,
        level,
        () => Promise.resolve(),
        async (search) => {
          await sql`update pages set title = 'Redacted' where id = 1`.execute(scene.connections.get());
          await search.index(IsolationPageIndex, '1' as never);
        },
      );

      return { scene, result };
    }

    it('leaves no document of the old text, and the error names what was removed', async () => {
      const { scene, result } = await redacted();

      expect(result.documents).toEqual([]);
      const found = await scene.search.query({ in: IsolationPageIndex, term: 'Old' });

      expect(found.ok && found.value.data).toEqual([]);
      const message = (result.error as Error).message;

      expect(message).toContain(
        'could not build the documents of 1 of the keys of "isolation-pages" after your transaction committed (keys 1)',
      );
      expect(message).toContain('do not run it again');
      expect('code' in (result.error as Error)).toBe(false);
      expect((result.error as Error).cause).toBeInstanceOf(TypeError);
    });

    it('remove() with the key in another spelling removes nothing and claims nothing', async () => {
      const scene = await start();

      await scene.search.index(IsolationPageIndex, 1);
      const result = await raced(
        scene,
        level,
        () => Promise.resolve(),
        (search) => search.remove(IsolationPageIndex, '1' as never),
      );

      expect(result.error).toBeUndefined();
      expect(result.documents).toHaveLength(1);
    });
  },
);

describe.skipIf(!PGSQL_URL)('one error that names every key that failed after the commit, at REPEATABLE READ', () => {
  it('names a broken row and a document too long of the same call, with both causes', async () => {
    const scene = await start(MixedPageIndex);

    await sql`insert into pages (id, slug, title, audience, tenant) values (2, 'two', 'BREAK', 'public', 1), (3, 'three', ${tooLongText()}, 'public', 1)`.execute(
      scene.db,
    );
    const result = await raced(
      scene,
      'repeatable read',
      () => Promise.resolve(),
      (search) => search.index(MixedPageIndex, [1, 2, 3]),
    );
    const error = result.error as Error;

    expect(error.message).toContain('(keys 2)');
    expect(error.message).toContain('the documents of the key 3 are too long for Postgres');
    expect('code' in error).toBe(false);
    expect((error.cause as AggregateError).errors).toHaveLength(2);
    expect(result.documents.map((document) => document.key)).toEqual(['1']);
  });

  it('names the keys of earlier batches when a later batch fails', async () => {
    const scene = await start(MixedPageIndex);

    await sql`update pages set title = 'BREAK' where id = 1`.execute(scene.db);
    await sql`insert into pages (id, slug, title, audience, tenant) select g, 'p' || g, 'Title ' || g, 'public', 1 from generate_series(2, 600) as g`.execute(
      scene.db,
    );
    const driver = scene.app.container.make(SearchDriver);
    const upsert = driver.upsert.bind(driver);
    const down = new Error('driver down');
    let calls = 0;

    driver.upsert = (index, found) => (calls++ === 1 ? Promise.reject(down) : upsert(index, found));
    const keys = Array.from({ length: 600 }, (_, at) => at + 1);
    const result = await raced(
      scene,
      'repeatable read',
      () => Promise.resolve(),
      (search) => search.index(MixedPageIndex, keys),
    );
    const error = result.error as Error;

    expect(error.message).toContain('Also: the key 1 failed a check');
    expect(error.message).toContain('The documents of 100 keys were removed from the index');
    expect('code' in error).toBe(false);
    expect((error.cause as AggregateError).errors).toContain(down);
  });
});

describe.skipIf(!PGSQL_URL)('a failed cleanup after earlier failed keys, at REPEATABLE READ', () => {
  it('does not say the earlier failed key has no document when removing the documents failed too', async () => {
    const scene = await start(MixedPageIndex);

    await sql`update pages set title = 'BREAK' where id = 1`.execute(scene.db);
    await sql`insert into pages (id, slug, title, audience, tenant) select g, 'p' || g, 'Title ' || g, 'public', 1 from generate_series(2, 600) as g`.execute(
      scene.db,
    );
    const driver = scene.app.container.make(SearchDriver);
    const upsert = driver.upsert.bind(driver);
    let calls = 0;

    driver.upsert = (index, found) => (calls++ === 1 ? Promise.reject(new Error('driver down')) : upsert(index, found));
    const remove = driver.delete.bind(driver);
    let deletes = 0;

    // The first batch removes the document of the broken row; every delete after it, the cleanup's included, fails.
    driver.delete = (index, keys) => (deletes++ === 0 ? remove(index, keys) : Promise.reject(new Error('delete down')));
    const keys = Array.from({ length: 600 }, (_, at) => at + 1);
    const result = await raced(
      scene,
      'repeatable read',
      () => Promise.resolve(),
      (search) => search.index(MixedPageIndex, keys),
    );
    const message = (result.error as Error).message;

    expect(message).toContain('Removing them failed too (delete down)');
    expect(message).toContain('the key 1 failed a check');
    expect(message).not.toContain('has no document');
  });
});

describe.skipIf(!PGSQL_URL)('the slot of a key in the spelling the table stores, at REPEATABLE READ', () => {
  it('makes the removal of the stored document wait for a write of that key that is under way', async () => {
    const scene = await start();

    await scene.search.index(IsolationPageIndex, 1);
    const url = new URL(PGSQL_URL!);

    url.pathname = `/${(await sql<{ name: string }>`select current_database() as name`.execute(scene.db)).rows[0]!.name}`;
    const other = new Connections({ connections: { default: { driver: 'pgsql', url: url.href } }, root: '/', logger: silent });
    let racing: ReturnType<typeof raced> | undefined;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let held!: () => void;
    const holding = new Promise<void>((resolve) => (held = resolve));
    // A writer of the key 1 (an integer) that has taken its slot and has not written yet.
    const writer = other.transaction(async () => {
      const db = other.get();

      await sql`select pg_advisory_xact_lock(${LOCK_CLASS}, (hashtext('isolation-pages') & ${~127}) | (hashtext('isolation-pages' || chr(1) || ${keyId(1)}) & 127))`.execute(
        db,
      );
      held();
      await gate;
      // Then it asks for the slot of the spelling the call asked for: a deadlock if the call held that slot while it waited for this one.
      await sql`select pg_advisory_xact_lock(${LOCK_CLASS}, (hashtext('isolation-pages') & ${~127}) | (hashtext('isolation-pages' || chr(1) || ${keyId('1')}) & 127))`.execute(
        db,
      );
    });

    try {
      await holding;
      racing = raced(
        scene,
        'repeatable read',
        () => sql`update pages set title = 'Redacted' where id = 1`.execute(scene.db),
        (search) => search.index(IsolationPageIndex, '1' as never),
      );
      let waited = false;

      for (let attempt = 0; attempt < 500 && !waited; attempt++) {
        const { rows } = await sql<{
          n: number;
        }>`select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock' and wait_event = 'advisory'`.execute(
          scene.db,
        );

        waited = rows[0]!.n > 0;
        if (!waited) await new Promise((resolve) => setTimeout(resolve, 10));
      }

      expect(waited).toBe(true);
      expect(await documents(scene.db)).toHaveLength(1);
      release();
      await writer;
      const result = await racing!;

      // The call reports the key as failed, and neither side was the victim of a deadlock.
      expect(hasCode(result.error, '40P01')).toBe(false);
      expect((result.error as Error).message).toContain('(keys 1)');
      expect(result.documents).toEqual([]);
    } finally {
      release();
      await racing?.catch(() => undefined);
      await writer.catch(() => undefined);
      await other.destroy();
    }
  });
});

describe.skipIf(!PGSQL_URL)('a failed write after a key in another spelling, at REPEATABLE READ', () => {
  it('removes the stored document and says what it removed', async () => {
    const scene = await start();

    await scene.search.index(IsolationPageIndex, 1);
    const driver = scene.app.container.make(SearchDriver);
    const remove = driver.delete.bind(driver);
    const down = new Error('delete down');
    let calls = 0;

    driver.delete = (index, keys) => (calls++ === 0 ? Promise.reject(down) : remove(index, keys));
    const result = await raced(
      scene,
      'repeatable read',
      () => sql`update pages set title = 'Redacted' where id = 1`.execute(scene.db),
      (search) => search.index(IsolationPageIndex, '1' as never),
    );
    const error = result.error as Error;

    expect(error.cause).toBe(down);
    expect(error.message).toContain('The documents of 2 keys were removed from the index');
    expect(result.documents).toEqual([]);
  });
});

describe.skipIf(!PGSQL_URL)('remove() in a transaction at REPEATABLE READ', () => {
  it('fails with a serialization failure when another transaction wrote the document since the snapshot, and commits nothing (accepted: the app retries)', async () => {
    const scene = await start();

    await scene.search.index(IsolationPageIndex, 1);
    const result = await raced(
      scene,
      'repeatable read',
      async (db) => {
        await sql`update pages set title = 'New title' where id = 1`.execute(db);
        await scene.search.index(IsolationPageIndex, 1);
      },
      async (search) => {
        // A write that does not touch the row the other transaction rewrote: the failure must come from the delete of remove().
        await sql`insert into isolation_takedowns (page_id) values (99)`.execute(scene.connections.get());
        await search.remove(IsolationPageIndex, 1);
      },
    );

    expect(hasCode(result.error, '40001')).toBe(true);
    expect((await sql<{ n: number }>`select count(*)::int as n from isolation_takedowns`.execute(scene.db)).rows[0]!.n).toBe(0);
    expect(result.documents.map((document) => document.a)).toEqual(['New title']);
  });

  it('deletes inside the transaction: a search inside it no longer finds the document', async () => {
    const scene = await start();

    await scene.search.index(IsolationPageIndex, 1);
    const seen: number[] = [];

    await raced(
      scene,
      'repeatable read',
      () => Promise.resolve(),
      async (search) => {
        await search.remove(IsolationPageIndex, 1);
        const result = await search.query({ in: IsolationPageIndex, term: 'Old' });

        seen.push(result.ok ? result.value.data.length : -1);
      },
    );
    expect(seen).toEqual([0]);
  });

  it('keeps the document when the transaction rolls back', async () => {
    const scene = await start();

    await scene.search.index(IsolationPageIndex, 1);
    const result = await raced(
      scene,
      'repeatable read',
      () => Promise.resolve(),
      async (search) => {
        await search.remove(IsolationPageIndex, 1);
        throw new Error('rolled back');
      },
    );

    expect((result.error as Error).message).toBe('rolled back');
    expect(result.documents).toHaveLength(1);
  });
});

describe.skipIf(!PGSQL_URL)('a write after the commit and the transactions around it, at REPEATABLE READ', () => {
  it('writes nothing for a savepoint that rolls back while the outer transaction commits', async () => {
    const scene = await start();
    const result = await raced(
      scene,
      'repeatable read',
      () => Promise.resolve(),
      async (search) => {
        await scene.connections
          .transaction(async () => {
            await search.index(IsolationPageIndex, 1);
            throw new Error('savepoint rolled back');
          })
          .catch(() => undefined);
      },
    );

    expect(result.error).toBeUndefined();
    expect(result.documents).toEqual([]);
  });

  it('writes nothing for transaction() of a repository bound with using(trx) that rolls back while the outer transaction commits', async () => {
    const scene = await start();
    let indexed = false;
    let rejection: unknown;
    const result = await raced(
      scene,
      'repeatable read',
      () => Promise.resolve(),
      async (search) => {
        const pages = new PageRepository(scene.connections as never);

        await scene.connections.transaction(async (trx) => {
          await pages
            .using(trx as Transaction<any>)
            .transaction(async () => {
              await search.index(IsolationPageIndex, 1);
              indexed = true;
              throw new Error('savepoint rolled back');
            })
            .catch((error: unknown) => void (rejection = error));
        });
      },
    );

    expect(indexed).toBe(true);
    expect((rejection as Error).message).toBe('savepoint rolled back');
    expect(result.error).toBeUndefined();
    expect(result.documents).toEqual([]);
  });

  it('writes after the commit of the outer transaction for a savepoint that commits', async () => {
    const scene = await start();
    const inside: number[] = [];
    const result = await raced(
      scene,
      'repeatable read',
      () => Promise.resolve(),
      async (search) => {
        await scene.connections.transaction(() => search.index(IsolationPageIndex, 1));
        inside.push((await documents(scene.db)).length);
      },
    );

    expect(result.error).toBeUndefined();
    expect(inside).toEqual([0]);
    expect(result.documents).toHaveLength(1);
  });

  /** A second set of connections to the database of the scene: its frames carry the label `default` too, but are not the app's. */
  async function secondConnections(scene: Scene): Promise<Connections> {
    const url = new URL(PGSQL_URL!);

    url.pathname = `/${(await sql<{ name: string }>`select current_database() as name`.execute(scene.db)).rows[0]!.name}`;

    return new Connections({
      connections: { default: { driver: 'pgsql', url: url.href }, other: { driver: 'pgsql', url: url.href } },
      root: '/',
      logger: silent,
    });
  }

  it.each(['other', 'default'] as const)(
    'refuses a transaction of the app that runs inside a transaction of another set of connections (named %s)',
    async (connection) => {
      const scene = await start();
      const other = await secondConnections(scene);

      try {
        await expect(
          other.transaction(
            () =>
              scene.connections.transaction(() => scene.search.index(IsolationPageIndex, 1), {
                isolationLevel: 'repeatable read',
              }),
            { connection },
          ),
        ).rejects.toThrow('inside a transaction of another connection');
        expect(await documents(scene.db)).toEqual([]);
      } finally {
        await other.destroy();
      }
    },
  );

  it('refuses a transaction of the app inside a transaction of another connection inside a transaction of the app', async () => {
    const scene = await start();
    const other = await secondConnections(scene);

    try {
      await expect(
        scene.connections.transaction(
          () =>
            other.transaction(() => scene.connections.transaction(() => scene.search.index(IsolationPageIndex, 1)), {
              connection: 'other',
            }),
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
      const result = await raced(
        scene,
        'repeatable read',
        () => Promise.resolve(),
        async (search) => {
          await other
            .transaction(
              async () => {
                await search.index(IsolationPageIndex, 1);
                throw new Error('inner rolled back');
              },
              { connection: 'other' },
            )
            .catch(() => undefined);
        },
      );

      expect(result.error).toBeUndefined();
      expect(result.documents).toHaveLength(1);
    } finally {
      await other.destroy();
    }
  });

  /**
   * Holds the answer of the query that asks for the isolation level, for the one call that follows `arm()`: the query is answered on the
   * connection first, and its caller gets the answer only once `until` has settled. What happens to the transaction meanwhile
   * is therefore after the level was read and before the frame is looked up. `restore()` puts `connections.get` back.
   */
  function holdLevelAnswer(scene: Scene, until: Promise<unknown>) {
    const original = scene.connections.get;
    const get = original.bind(scene.connections);
    let armed = false;
    let answered!: () => void;
    const level = new Promise<void>((resolve) => (answered = resolve));

    scene.connections.get = ((name?: string) => {
      const db = get(name);

      if (!armed) return db;
      armed = false;

      return new Proxy(db, {
        get: (target, key) => {
          if (key !== 'getExecutor') {
            const value = Reflect.get(target, key) as unknown;

            return typeof value === 'function' ? value.bind(target) : value;
          }

          return () =>
            new Proxy(target.getExecutor(), {
              get: (executor, member) => {
                const value = Reflect.get(executor, member) as unknown;

                if (member !== 'executeQuery') return typeof value === 'function' ? value.bind(executor) : value;

                return async (...args: unknown[]) => {
                  const answer = await (value as (...given: unknown[]) => Promise<unknown>).apply(executor, args);

                  answered();
                  await until;

                  return answer;
                };
              },
            });
        },
      });
    }) as typeof scene.connections.get;

    return {
      arm: () => void (armed = true),
      level,
      get: () => get('default'),
      restore: () => void (scene.connections.get = original),
    };
  }

  it('throws TransactionFinishedError instead of dropping the write when the transaction of the app commits right after index() asked for its isolation level', async () => {
    const scene = await start();
    const other = await secondConnections(scene);
    let committed!: () => void;
    const afterCommit = new Promise<void>((resolve) => (committed = resolve));
    const held = holdLevelAnswer(scene, afterCommit);

    try {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      let inner!: Promise<unknown>;

      const outer = scene.connections.transaction(
        async () => {
          await sql`select count(*) from pages`.execute(held.get());
          // Not awaited: it goes on after the transaction of the app has committed.
          inner = other
            .transaction(
              async () => {
                await gate;
                held.arm();
                await scene.search.index(IsolationPageIndex, 1);
              },
              { connection: 'other' },
            )
            .catch((error: unknown) => error);
          release();
          await held.level;
        },
        { isolationLevel: 'repeatable read' },
      );

      await outer;
      committed();

      expect(await inner).toBeInstanceOf(TransactionFinishedError);
      expect(await documents(scene.db)).toEqual([]);
    } finally {
      held.restore();
      await other.destroy();
    }
  });

  it('throws TransactionFinishedError when the savepoint of the app that index() belongs to has committed, and the transaction around it is still open', async () => {
    const scene = await start();
    const other = await secondConnections(scene);
    let committed!: () => void;
    const afterCommit = new Promise<void>((resolve) => (committed = resolve));
    const held = holdLevelAnswer(scene, afterCommit);

    try {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      let inner!: Promise<unknown>;

      await scene.connections.transaction(
        async () => {
          await sql`select count(*) from pages`.execute(held.get());
          await scene.connections.transaction(async () => {
            // Not awaited: it goes on after the savepoint has committed, while the transaction around it is open.
            inner = other
              .transaction(
                async () => {
                  await gate;
                  held.arm();
                  await scene.search.index(IsolationPageIndex, 1);
                },
                { connection: 'other' },
              )
              .catch((error: unknown) => error);
            release();
            await held.level;
          });
          committed();
          expect(await inner).toBeInstanceOf(TransactionFinishedError);
        },
        { isolationLevel: 'repeatable read' },
      );

      expect(await documents(scene.db)).toEqual([]);
    } finally {
      held.restore();
      await other.destroy();
    }
  });

  it('throws TransactionFinishedError when the level of the savepoint of the app ended on the driver while its frame is open', async () => {
    const scene = await start();
    let committed!: () => void;
    const afterCommit = new Promise<void>((resolve) => (committed = resolve));
    const held = holdLevelAnswer(scene, afterCommit);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let started!: () => void;
    const running = new Promise<void>((resolve) => (started = resolve));
    let inner!: Promise<unknown>;
    let refused: unknown;

    try {
      // The callback returns while the nested transaction is still running: the driver ends its level, its frame is open until it returns.
      const outer = scene.connections
        .transaction(
          async () => {
            await sql`select count(*) from pages`.execute(held.get());
            inner = scene.connections
              .transaction(async () => {
                started();
                await gate;
                held.arm();
                await scene.search.index(IsolationPageIndex, 1).catch((error: unknown) => void (refused = error));
              })
              .catch((error: unknown) => error);
            await running;
            release();
            await held.level;
          },
          { isolationLevel: 'repeatable read' },
        )
        .catch((error: unknown) => error);

      await outer;
      committed();

      await inner;
      // The error of index() itself: the nested transaction fails at its own end whatever index() did.
      expect(refused).toBeInstanceOf(TransactionFinishedError);
      expect(await documents(scene.db)).toEqual([]);
    } finally {
      held.restore();
    }
  });

  it('writes every batch of more than 500 keys after the commit', async () => {
    const scene = await start();

    await sql`insert into pages (id, slug, title, audience, tenant) select g, 'p' || g, 'Title ' || g, 'public', 1 from generate_series(2, 1200) as g`.execute(
      scene.db,
    );
    const keys = Array.from({ length: 1200 }, (_, at) => at + 1);
    const result = await raced(
      scene,
      'repeatable read',
      () => Promise.resolve(),
      (search) => search.index(IsolationPageIndex, keys),
    );

    expect(result.error).toBeUndefined();
    expect(result.documents).toHaveLength(1200);
  });
});

describe.skipIf(!PGSQL_URL)('a rebuild or a flush inside a transaction of the app on Postgres', () => {
  const refusal =
    'A rebuild or a flush of a search index must see every row that has committed, which a transaction at REPEATABLE READ or SERIALIZABLE does not: run it outside a transaction, or at READ COMMITTED.';

  it.each(['repeatable read', 'serializable'] as const)(
    'refuses the rebuild at %s and leaves no row in search_rebuilds',
    async (level) => {
      const scene = await start();

      await expect(
        scene.connections.transaction(() => rebuilderOf(scene).rebuild(IsolationPageIndex, run), { isolationLevel: level }),
      ).rejects.toThrow(refusal);
      expect((await sql<{ n: number }>`select count(*)::int as n from search_rebuilds`.execute(scene.db)).rows[0]!.n).toBe(0);
    },
  );

  it.each(['repeatable read', 'serializable'] as const)('refuses the flush at %s and leaves the documents', async (level) => {
    const scene = await start();

    await scene.search.index(IsolationPageIndex, 1);
    const info = scene.app.container.make(SearchIndexes).info(IsolationPageIndex);

    await expect(scene.connections.transaction(() => rebuilderOf(scene).flush(info), { isolationLevel: level })).rejects.toThrow(
      refusal,
    );
    expect(await documents(scene.db)).toHaveLength(1);
  });

  it('runs the rebuild inside a transaction at READ COMMITTED', async () => {
    const scene = await start();
    const outcome = await scene.connections.transaction(() => rebuilderOf(scene).rebuild(IsolationPageIndex, run), {
      isolationLevel: 'read committed',
    });

    expect(outcome).toMatchObject({ status: 'done', indexed: 1 });
  });
});
