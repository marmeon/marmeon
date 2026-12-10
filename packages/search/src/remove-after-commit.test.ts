import { ConsoleLogger, type Logger } from '@marmeon/core';
import { Connections, sql, type Connection, type Database } from '@marmeon/database';
import { afterEach, describe, expect, it } from 'vitest';
import { migratedApp, PGSQL_URL } from './__fixtures__/databases.ts';
import { SearchDriver } from './driver.ts';
import { Search } from './search.ts';
import { SearchIndex, type SearchDocument } from './search-index.ts';
import { MemoryDriver } from './test-helpers/memory-driver.ts';

// index() and remove() on a driver that writes after the commit, on every database the suite runs on: the documents of the rows they read again.

/** How often `source()` was called. */
const reads = { pages: 0 };

/** While set, `source()` reads a table that does not exist, as a database that fails after the write would. */
const failing = { source: false };

interface PageRow {
  id: number;
  slug: string;
  title: string;
  audience: string;
  published: boolean | number;
}

class PageIndex extends SearchIndex<PageRow> {
  static readonly index = 'pages';
  static readonly key = 'id';
  static readonly fields = { title: 'highest' } as const;
  static readonly filters = ['audience'] as const;

  source(db: Database) {
    reads.pages++;
    if (failing.source) return (db as unknown as Connection<any>).selectFrom('pages_missing').select(['id' as never]) as never;

    return (db as unknown as Connection<{ pages: PageRow }>)
      .selectFrom('pages')
      .select(['id', 'slug', 'title', 'audience', 'published']);
  }

  override includes(row: PageRow): boolean {
    return Boolean(row.published);
  }

  toDocument(row: PageRow): SearchDocument<typeof PageIndex> {
    if (row.title === 'broken') throw new TypeError('broken toDocument');

    return { fields: { title: row.title }, filters: { audience: row.audience } };
  }
}

const closing: (() => Promise<void>)[] = [];

afterEach(async () => {
  failing.source = false;
  for (const close of closing.splice(0)) await close();
});

async function start(driver: 'sqlite' | 'pgsql') {
  const { app, close } = await migratedApp(driver, [PageIndex]);

  closing.push(close);
  const memory = new MemoryDriver('after-commit');

  app.container.instance(SearchDriver, memory);
  const connections = app.container.make(Connections);

  return { search: app.container.make(Search), driver: memory, connections, db: connections.get() as Connection<any> };
}

async function insertPage(db: Connection<any>, id: number, title = `Title ${id}`, published = true): Promise<void> {
  await sql`insert into pages (id, slug, title, audience, published) values (${id}, ${`page-${id}`}, ${title}, 'public', ${published})`.execute(
    db,
  );
}

const titles = async (driver: MemoryDriver) => (await driver.documents('pages')).map((document) => document.fields['title']);

const drivers: ('sqlite' | 'pgsql')[] = PGSQL_URL ? ['sqlite', 'pgsql'] : ['sqlite'];

describe.each(drivers)('Search.remove() on a driver that writes after the commit (%s)', (name) => {
  it('keeps the document of a row that comes back when an older remove() lands after the newer index()', async () => {
    const { search, driver, connections, db } = await start(name);

    await insertPage(db, 1, 'Old');
    await search.index(PageIndex, 1);
    // The first delete waits until the test lets it go; every later one runs at once.
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let waiting!: () => void;
    const reached = new Promise<void>((resolve) => (waiting = resolve));
    const remove = driver.delete.bind(driver);
    let first = true;

    driver.delete = async (index, keys) => {
      if (first) {
        first = false;
        waiting();
        await held;
      }

      await remove(index, keys);
    };

    const older = connections.transaction(async () => {
      await sql`delete from pages where id = 1`.execute(connections.get());
      await search.remove(PageIndex, 1);
    });

    await reached;
    await insertPage(db, 1, 'Restored');
    await connections.transaction(() => search.index(PageIndex, 1));
    expect(await titles(driver)).toEqual(['Restored']);
    release();
    await older;
    expect(await titles(driver)).toEqual(['Restored']);
  });

  it('removes the document of a deleted row with one delete and no upsert', async () => {
    const { search, driver, connections, db } = await start(name);

    await insertPage(db, 1);
    await search.index(PageIndex, 1);
    const before = reads.pages;

    await connections.transaction(async () => {
      await sql`delete from pages where id = 1`.execute(connections.get());
      await search.remove(PageIndex, 1);
    });
    expect(await titles(driver)).toEqual([]);
    // The rows are read again once after the delete.
    expect(reads.pages).toBe(before + 1);
    expect(driver.calls.map((call) => call.method)).toEqual(['upsert', 'delete']);
  });

  it('keeps a document out when the row still exists but includes() refuses it', async () => {
    const { search, driver, connections, db } = await start(name);

    await insertPage(db, 1);
    await search.index(PageIndex, 1);
    await sql`update pages set published = ${false} where id = 1`.execute(db);
    const before = reads.pages;

    await connections.transaction(() => search.remove(PageIndex, 1));
    expect(await titles(driver)).toEqual([]);
    expect(reads.pages).toBe(before + 1);
    expect(driver.calls.map((call) => call.method)).toEqual(['upsert', 'delete']);
  });
});

describe.each(drivers)('Search.index() on a driver that writes after the commit, outside a transaction (%s)', (name) => {
  it('deletes the document of a row that includes() refuses in the last read before it throws', async () => {
    const { search, driver, db } = await start(name);

    await insertPage(db, 1, 'T0');
    // Each of the three writes changes the row again; the third makes includes() refuse it, so the last read removes it.
    const upsert = driver.upsert.bind(driver);
    let writes = 0;

    driver.upsert = async (index, documents) => {
      await upsert(index, documents);
      writes++;
      if (writes < 3) await sql`update pages set title = ${`T${writes}`} where id = 1`.execute(db);
      else await sql`update pages set published = ${false} where id = 1`.execute(db);
    };

    await expect(search.index(PageIndex, 1)).rejects.toThrow('changed each of the 3 times');
    expect(writes).toBe(3);
    expect(await titles(driver)).toEqual([]);
  });

  it('tries the second batch when the first fails, and throws the error of the first', async () => {
    const { search, driver, db } = await start(name);
    const broken = new Error('broken');

    await insertPage(db, 1);
    await insertPage(db, 501);
    const upsert = driver.upsert.bind(driver);

    driver.upsert = async (index, documents) => {
      if (documents.some((document) => document.key === 1)) throw broken;
      await upsert(index, documents);
    };

    const keys = Array.from({ length: 501 }, (_, position) => position + 1);

    await expect(search.index(PageIndex, keys)).rejects.toBe(broken);
    expect(await titles(driver)).toEqual(['Title 501']);
  });

  it('throws an AggregateError when several batches fail', async () => {
    const { search, driver, db } = await start(name);

    await insertPage(db, 1);
    await insertPage(db, 501);
    driver.upsert = async () => {
      throw new Error('broken');
    };

    const keys = Array.from({ length: 501 }, (_, position) => position + 1);
    const error = await search.index(PageIndex, keys).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(AggregateError);
    expect((error as AggregateError).errors).toHaveLength(2);
  });

  it('deletes the document of a row whose filter changed in the last read, so no search with the old filter finds it', async () => {
    const { search, driver, db } = await start(name);

    await insertPage(db, 1, 'T0');
    const upsert = driver.upsert.bind(driver);
    let writes = 0;

    driver.upsert = async (index, documents) => {
      await upsert(index, documents);
      writes++;
      if (writes < 3) await sql`update pages set title = ${`T${writes}`} where id = 1`.execute(db);
      else await sql`update pages set audience = 'members' where id = 1`.execute(db);
    };

    await expect(search.index(PageIndex, 1)).rejects.toThrow('changed each of the 3 times');
    expect(await driver.documents('pages')).toEqual([]);
  });

  it('empties the index when the row is refused in the last read of a call inside a transaction, and the transaction() call throws', async () => {
    const { search, driver, connections, db } = await start(name);

    await insertPage(db, 1, 'T0');
    const upsert = driver.upsert.bind(driver);
    let writes = 0;

    driver.upsert = async (index, documents) => {
      await upsert(index, documents);
      writes++;
      if (writes < 3) await sql`update pages set title = ${`T${writes}`} where id = 1`.execute(db);
      else await sql`update pages set published = ${false} where id = 1`.execute(db);
    };

    await expect(connections.transaction(() => search.index(PageIndex, 1))).rejects.toThrow('changed each of the 3 times');
    expect(writes).toBe(3);
    expect(await titles(driver)).toEqual([]);
  });

  it('throws the error of the read of the first batch at once inside a transaction, and reads no second batch', async () => {
    const { search, connections, db } = await start(name);

    await insertPage(db, 1, 'broken');
    await insertPage(db, 501);
    const before = reads.pages;
    const keys = Array.from({ length: 501 }, (_, position) => position + 1);

    await expect(connections.transaction(() => search.index(PageIndex, keys))).rejects.toThrow('broken toDocument');
    expect(reads.pages).toBe(before + 1);
  });
});

describe.skipIf(!PGSQL_URL)('Search.index() in a transaction of another set of connections', () => {
  it('throws the error of the read of the first batch at once, and reads no second batch', async () => {
    const { search, db } = await start('pgsql');
    const url = new URL(PGSQL_URL!);

    url.pathname = `/${(await sql<{ name: string }>`select current_database() as name`.execute(db)).rows[0]!.name}`;
    // Its transaction is not one of the app's Connections, but index() is inside a transaction all the same.
    const logger: Logger = Object.assign(new ConsoleLogger(), { debug() {}, info() {} });
    const other = new Connections({ connections: { default: { driver: 'pgsql', url: url.href } }, root: '/', logger });

    try {
      await insertPage(db, 1, 'broken');
      await insertPage(db, 501);
      const before = reads.pages;
      const keys = Array.from({ length: 501 }, (_, position) => position + 1);

      await expect(other.transaction(() => search.index(PageIndex, keys))).rejects.toThrow('broken toDocument');
      expect(reads.pages).toBe(before + 1);
    } finally {
      await other.destroy();
    }
  });
});

describe.each(drivers)('Search.remove() that gives up on rows that keep changing (%s)', (name) => {
  it('still leaves no document of a row that includes() refuses in the last read, and throws, as it did before the delete of the last read', async () => {
    const { search, driver, connections, db } = await start(name);

    await insertPage(db, 1, 'T0');
    await search.index(PageIndex, 1);
    const upsert = driver.upsert.bind(driver);
    let writes = 0;

    driver.upsert = async (index, documents) => {
      await upsert(index, documents);
      writes++;
      if (writes < 2) await sql`update pages set title = ${`T${writes}`} where id = 1`.execute(db);
      else await sql`update pages set published = ${false} where id = 1`.execute(db);
    };

    await expect(connections.transaction(() => search.remove(PageIndex, 1))).rejects.toThrow('changed each of the 3 times');
    expect(await titles(driver)).toEqual([]);
  });
});

describe.each(drivers)(
  'Search.index() and remove() after the commit when the read again or a further write fails (%s)',
  (name) => {
    it('deletes the documents it wrote when toDocument() throws in the read again, so a row that includes() refuses is not findable', async () => {
      const { search, driver, db } = await start(name);

      await insertPage(db, 1);
      await insertPage(db, 2);
      const upsert = driver.upsert.bind(driver);

      driver.upsert = async (index, documents) => {
        await upsert(index, documents);
        // Row 1 stops belonging and row 2 cannot be turned into a document: the read again throws.
        await sql`update pages set published = ${false} where id = 1`.execute(db);
        await sql`update pages set title = 'broken' where id = 2`.execute(db);
      };

      await expect(search.index(PageIndex, [1, 2])).rejects.toThrow('broken toDocument');
      expect(await titles(driver)).toEqual([]);
    });

    it('deletes the documents it wrote when the database fails in the read again, and throws the error of the database', async () => {
      const { search, driver, db } = await start(name);

      await insertPage(db, 1);
      await insertPage(db, 2);
      const upsert = driver.upsert.bind(driver);

      driver.upsert = async (index, documents) => {
        await upsert(index, documents);
        failing.source = true;
      };

      const error = await search.index(PageIndex, [1, 2]).catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(AggregateError);
      expect(String((error as Error).message)).toMatch(/pages_missing/);
      expect(await titles(driver)).toEqual([]);
      expect(driver.calls.at(-1)?.method).toBe('delete');
    });

    it('deletes the document of the row that changed between two writes when the further write applies and then throws, and keeps the one that did not', async () => {
      const { search, driver, db } = await start(name);
      const timeout = new Error('timeout after applying');

      await insertPage(db, 1, 'T0');
      await insertPage(db, 2, 'Stays');
      const upsert = driver.upsert.bind(driver);
      let writes = 0;

      driver.upsert = async (index, documents) => {
        await upsert(index, documents);
        writes++;
        if (writes === 1) await sql`update pages set title = 'T1' where id = 1`.execute(db);
        else throw timeout;
      };

      await expect(search.index(PageIndex, [1, 2])).rejects.toBe(timeout);
      expect(writes).toBe(2);
      expect(await titles(driver)).toEqual(['Stays']);
    });

    it('deletes the document of a row that was refused meanwhile when the first upsert applies and then throws', async () => {
      const { search, driver, db } = await start(name);
      const timeout = new Error('timeout after applying');

      await insertPage(db, 1);
      const upsert = driver.upsert.bind(driver);

      driver.upsert = async (index, documents) => {
        await upsert(index, documents);
        // Another call unpublished the row and indexed it while this write was in flight; the document of the older read landed after.
        await sql`update pages set published = ${false} where id = 1`.execute(db);
        throw timeout;
      };

      await expect(search.index(PageIndex, 1)).rejects.toBe(timeout);
      expect(await titles(driver)).toEqual([]);
    });

    it('writes no further delete when the first upsert throws and the row still vouches for its document', async () => {
      const { search, driver, db } = await start(name);
      const timeout = new Error('timeout');
      const upsert = driver.upsert.bind(driver);

      await insertPage(db, 1);
      driver.upsert = async (index, documents) => {
        await upsert(index, documents);
        throw timeout;
      };

      await expect(search.index(PageIndex, 1)).rejects.toBe(timeout);
      expect(driver.calls.map((call) => call.method)).toEqual(['upsert']);
      expect(await titles(driver)).toEqual(['Title 1']);
    });

    it('deletes after the commit when the read again fails in a transaction, and the transaction() call throws', async () => {
      const { search, driver, connections, db } = await start(name);

      await insertPage(db, 1);
      await insertPage(db, 2);
      const upsert = driver.upsert.bind(driver);

      driver.upsert = async (index, documents) => {
        await upsert(index, documents);
        failing.source = true;
      };

      await expect(connections.transaction(() => search.index(PageIndex, [1, 2]))).rejects.toThrow(/pages_missing/);
      expect(await titles(driver)).toEqual([]);
      expect(driver.calls.map((call) => call.method)).toEqual(['upsert', 'delete']);
    });

    it('writes only the delete and throws the error of the read when remove() cannot read the rows after its delete', async () => {
      const { search, driver, db } = await start(name);

      await insertPage(db, 1);
      await search.index(PageIndex, 1);
      const remove = driver.delete.bind(driver);

      driver.delete = async (index, keys) => {
        await remove(index, keys);
        failing.source = true;
      };

      await expect(search.remove(PageIndex, 1)).rejects.toThrow(/pages_missing/);
      expect(driver.calls.map((call) => call.method)).toEqual(['upsert', 'delete']);
    });

    it('keeps the document it wrote back when its upsert applies and throws and the row still vouches for it', async () => {
      const { search, driver, db } = await start(name);
      const timeout = new Error('timeout after applying');

      await insertPage(db, 1);
      await search.index(PageIndex, 1);
      const upsert = driver.upsert.bind(driver);

      driver.upsert = async (index, documents) => {
        await upsert(index, documents);
        throw timeout;
      };

      await expect(search.remove(PageIndex, 1)).rejects.toBe(timeout);
      expect(await titles(driver)).toEqual(['Title 1']);
    });

    it('still deletes the document it wrote back when the read after that write fails', async () => {
      const { search, driver, db } = await start(name);

      await insertPage(db, 1);
      await search.index(PageIndex, 1);
      const upsert = driver.upsert.bind(driver);

      driver.upsert = async (index, documents) => {
        await upsert(index, documents);
        failing.source = true;
      };

      // The row exists, so remove() writes it back after its delete; the read after that write fails.
      await expect(search.remove(PageIndex, 1)).rejects.toThrow(/pages_missing/);
      expect(await titles(driver)).toEqual([]);
    });
  },
);
