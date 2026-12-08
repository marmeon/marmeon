import { Connections, sql, type Connection, type Database } from '@marmeon/database';
import { afterEach, describe, expect, it } from 'vitest';
import { migratedApp, PGSQL_URL } from './__fixtures__/databases.ts';
import { SearchDriver } from './driver.ts';
import { Search } from './search.ts';
import { SearchIndex, type SearchDocument } from './search-index.ts';
import { MemoryDriver } from './test-helpers/memory-driver.ts';

// remove() on a driver that writes after the commit, on every database the suite runs on: the documents of the rows it reads again.

/** How often `source()` was called. */
const reads = { pages: 0 };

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

    return (db as unknown as Connection<{ pages: PageRow }>)
      .selectFrom('pages')
      .select(['id', 'slug', 'title', 'audience', 'published']);
  }

  override includes(row: PageRow): boolean {
    return Boolean(row.published);
  }

  toDocument(row: PageRow): SearchDocument<typeof PageIndex> {
    return { fields: { title: row.title }, filters: { audience: row.audience } };
  }
}

const closing: (() => Promise<void>)[] = [];

afterEach(async () => {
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
