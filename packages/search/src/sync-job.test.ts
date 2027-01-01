import { Clock, createApplication, defineModule, type Application } from '@marmeon/core';
import { TestClock } from '@marmeon/core/testing';
import { Connections, DatabaseServiceProvider, sql, type Connection, type Database } from '@marmeon/database';
import type { JobContext } from '@marmeon/queue';
import { Queue, QueueServiceProvider } from '@marmeon/queue';
import { QueueFake } from '@marmeon/queue/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SearchDriver } from './driver.ts';
import { SearchSyncError } from './drivers/meilisearch/client.ts';
import { SearchIndexes } from './registry.ts';
import { SearchServiceProvider } from './provider.ts';
import { IndexReader, Search } from './search.ts';
import { SearchIndex, type SearchDocument } from './search-index.ts';
import { SyncSearchDocuments } from './sync-job.ts';
import { MemoryDriver } from './test-helpers/memory-driver.ts';

// The job reads its rows when it runs, and again after it wrote them, so jobs of one row that run in swapped order or overlap
// still end with the newest state.

interface PageRow {
  id: number;
  title: string;
}

/** Runs inside `source()`, so a test acts while the job reads its rows. */
const hooks: { onSource?: () => void } = {};

class PageIndex extends SearchIndex<PageRow> {
  static readonly index = 'pages';
  static readonly key = 'id';
  static readonly fields = { title: 'highest' } as const;

  source(db: Database) {
    hooks.onSource?.();

    return (db as unknown as Connection<{ pages: PageRow }>).selectFrom('pages').select(['id', 'title']);
  }

  override includes(row: PageRow): boolean {
    return row.title !== 'hidden';
  }

  toDocument(row: PageRow): SearchDocument<typeof PageIndex> {
    // A title "unreadable" throws what has no text.
    if (row.title === 'unreadable') throw Object.create(null);

    // A title "broken" gives a locale that is no language tag, which the check of the document refuses.
    return { locale: row.title === 'broken' ? 'no locale' : null, fields: { title: row.title } };
  }
}

class MemoryProvider {
  static searchDrivers = { memory: () => new MemoryDriver('queue') };
}

const running: Application[] = [];

afterEach(async () => {
  hooks.onSource = undefined;
  for (const app of running.splice(0)) await app.shutdown();
});

async function start(options: { realQueue?: boolean } = {}) {
  const holder: { queue?: QueueFake } = {};
  const app = await createApplication(
    {
      root: import.meta.dirname,
      discover: false,
      providers: [DatabaseServiceProvider, QueueServiceProvider, SearchServiceProvider, MemoryProvider],
      modules: [defineModule({ name: 'pages', searchIndexes: [PageIndex] })],
    },
    {
      env: {
        LOG_LEVEL: 'silent',
        NODE_ENV: 'test',
        DB_MANAGED: 'false',
        DB_DRIVER: 'sqlite',
        DB_DATABASE: ':memory:',
        SEARCH_DRIVER: 'memory',
        QUEUE_DRIVER: 'sync',
        QUEUE_FAILED_DRIVER: 'null',
      },
      override: (container) => {
        if (options.realQueue) return;
        holder.queue = new QueueFake(container);
        container.instance(Queue, holder.queue);
      },
    },
  );

  running.push(app);
  const connections = app.container.make(Connections);

  await sql`create table pages (id integer primary key, title text not null)`.execute(connections.get());

  return {
    app,
    connections,
    queue: holder.queue,
    search: app.container.make(Search),
    driver: app.container.make(SearchDriver) as MemoryDriver,
  };
}

function context(signal = new AbortController().signal, attempt = 1): JobContext & { failed: unknown[] } {
  const failed: unknown[] = [];

  return {
    failed,
    id: 'job-1',
    name: SyncSearchDocuments.job,
    attempt,
    tries: SyncSearchDocuments.tries,
    queue: 'default',
    connection: 'sync',
    signal,
    batch: undefined,
    children: async () => [],
    childResults: async () => [],
    discard: () => undefined,
    release: () => undefined,
    fail: (reason) => void failed.push(reason),
    once: async () => true,
  };
}

describe('the job marmeon.search.sync when the read again fails', () => {
  it('deletes the documents of its write and fails the attempt with the error of the read', async () => {
    const { app, connections, driver } = await start();

    await sql`insert into pages (id, title) values (1, 'Title 0')`.execute(connections.get());
    const store = driver.upsert.bind(driver);
    const error = new Error('database down');

    driver.upsert = async (index, documents) => {
      await store(index, documents);
      // The read after this write fails.
      hooks.onSource = () => {
        throw error;
      };
    };

    await expect(app.container.make(SyncSearchDocuments).handle({ index: 'pages', keys: [1] }, context())).rejects.toBe(error);
    expect(driver.calls.map((call) => call.method)).toEqual(['upsert', 'delete']);
    expect(await driver.documents('pages')).toEqual([]);
  });

  it('starts no delete that would outlast its timeout, and fails with both errors', async () => {
    const { app, connections, driver } = await start();

    await sql`insert into pages (id, title) values (1, 'Title 0')`.execute(connections.get());
    const clock = new TestClock();

    clock.freeze();
    const store = driver.upsert.bind(driver);
    const error = new Error('database down');

    driver.upsert = async (index, documents) => {
      await store(index, documents);
      clock.travel(35);
      hooks.onSource = () => {
        throw error;
      };
    };

    app.container.instance(Clock, clock);
    const failure = await app.container
      .make(SyncSearchDocuments)
      .handle({ index: 'pages', keys: [1] }, context())
      .catch((caught: unknown) => caught);

    expect(failure).toBeInstanceOf(AggregateError);
    expect((failure as AggregateError).errors[0]).toBe(error);
    expect((failure as AggregateError).errors[1]).toBeInstanceOf(Error);
    expect((failure as AggregateError).errors[1]).not.toBe(error);
    expect((failure as AggregateError).errors[1]).not.toBeInstanceOf(AggregateError);
    expect(driver.calls.map((call) => call.method)).toEqual(['upsert']);
  }, 60_000);

  it('starts no delete when the clock passed the timeout while the read again failed, though the write was fast', async () => {
    const { app, connections, driver } = await start();

    await sql`insert into pages (id, title) values (1, 'Title 0')`.execute(connections.get());
    const clock = new TestClock();

    clock.freeze();
    const error = new Error('database down');
    const store = driver.upsert.bind(driver);

    driver.upsert = async (index, documents) => {
      await store(index, documents);
      hooks.onSource = () => {
        // The read itself is what takes the 70 seconds, and the job is not aborted.
        clock.travel(70);
        throw error;
      };
    };

    app.container.instance(Clock, clock);
    const failure = await app.container
      .make(SyncSearchDocuments)
      .handle({ index: 'pages', keys: [1] }, context())
      .catch((caught: unknown) => caught);

    expect(failure).toBeInstanceOf(AggregateError);
    expect((failure as AggregateError).errors[0]).toBe(error);
    expect(driver.calls.map((call) => call.method)).toEqual(['upsert']);
  }, 60_000);

  it('deletes and fails with the error of the read when the read again took 20 seconds', async () => {
    const { app, connections, driver } = await start();

    await sql`insert into pages (id, title) values (1, 'Title 0')`.execute(connections.get());
    const clock = new TestClock();

    clock.freeze();
    const error = new Error('database down');
    const store = driver.upsert.bind(driver);

    driver.upsert = async (index, documents) => {
      await store(index, documents);
      hooks.onSource = () => {
        clock.travel(20);
        throw error;
      };
    };

    app.container.instance(Clock, clock);
    await expect(app.container.make(SyncSearchDocuments).handle({ index: 'pages', keys: [1] }, context())).rejects.toBe(error);
    expect(driver.calls.map((call) => call.method)).toEqual(['upsert', 'delete']);
  }, 60_000);

  it('starts no delete after a further write that applied, threw and ran past the timeout, and fails with both errors', async () => {
    const { app, connections, driver } = await start();

    await sql`insert into pages (id, title) values (1, 'Title 0')`.execute(connections.get());
    const clock = new TestClock();

    clock.freeze();
    const store = driver.upsert.bind(driver);
    const timeout = new Error('timeout after applying');
    let writes = 0;

    driver.upsert = async (index, documents) => {
      await store(index, documents);
      writes++;
      if (writes === 1) {
        await sql`update pages set title = 'Title 1' where id = 1`.execute(connections.get());

        return;
      }

      clock.travel(70);
      throw timeout;
    };

    app.container.instance(Clock, clock);
    const failure = await app.container
      .make(SyncSearchDocuments)
      .handle({ index: 'pages', keys: [1] }, context())
      .catch((caught: unknown) => caught);

    expect(failure).toBeInstanceOf(AggregateError);
    expect((failure as AggregateError).errors[0]).toBe(timeout);
    expect(driver.calls.map((call) => call.method)).toEqual(['upsert', 'upsert']);
  }, 60_000);
});

describe('the job marmeon.search.sync', () => {
  it('ends with the newest state when the jobs of an old and a new state run in swapped order', async () => {
    const { app, connections, queue, search, driver } = await start();

    await sql`insert into pages (id, title) values (1, 'Old title')`.execute(connections.get());
    await search.index(PageIndex, 1);
    await sql`update pages set title = 'New title' where id = 1`.execute(connections.get());
    await search.index(PageIndex, 1);
    const [older, newer] = queue!.dispatched(SyncSearchDocuments).map((job) => job.payload as { index: string; keys: number[] });

    expect([older, newer]).toEqual([
      { index: 'pages', keys: [1] },
      { index: 'pages', keys: [1] },
    ]);

    const job = app.container.make(SyncSearchDocuments);

    await job.handle(newer!, context());
    await job.handle(older!, context());
    expect((await driver.documents('pages')).map((document) => document.fields)).toEqual([{ title: 'New title' }]);
  });

  it('ends with the newest state when two jobs overlap and the one that read the old state writes last', async () => {
    const { app, connections, driver } = await start();

    await sql`insert into pages (id, title) values (1, 'Old title')`.execute(connections.get());
    const job = app.container.make(SyncSearchDocuments);
    const store = driver.upsert.bind(driver);
    let overlapped = false;

    // Job A has read "Old title"; before its write lands, the row changes and job B reads, writes and finishes. Then A's old write lands.
    driver.upsert = async (index, documents) => {
      if (!overlapped) {
        overlapped = true;
        await sql`update pages set title = 'New title' where id = 1`.execute(connections.get());
        await job.handle({ index: 'pages', keys: [1] }, context());
      }

      await store(index, documents);
    };

    await job.handle({ index: 'pages', keys: [1] }, context());
    expect((await driver.documents('pages')).map((document) => document.fields)).toEqual([{ title: 'New title' }]);
    expect(driver.calls.filter((call) => call.method === 'upsert')).toHaveLength(3);
  });

  it('ends without the document when a job that read the row overlaps its deletion and writes last', async () => {
    const { app, connections, driver } = await start();

    await sql`insert into pages (id, title) values (1, 'Title')`.execute(connections.get());
    const job = app.container.make(SyncSearchDocuments);
    const store = driver.upsert.bind(driver);
    let overlapped = false;

    driver.upsert = async (index, documents) => {
      if (!overlapped) {
        overlapped = true;
        await sql`delete from pages where id = 1`.execute(connections.get());
        await job.handle({ index: 'pages', keys: [1] }, context());
      }

      await store(index, documents);
    };

    await job.handle({ index: 'pages', keys: [1] }, context());
    expect(await driver.documents('pages')).toEqual([]);
  });

  it('fails the attempt after three writes when the rows change every time, and leaves no document of a row it cannot vouch for', async () => {
    const { app, connections, driver } = await start();

    await sql`insert into pages (id, title) values (1, 'Title 0')`.execute(connections.get());
    const store = driver.upsert.bind(driver);
    let writes = 0;

    driver.upsert = async (index, documents) => {
      await store(index, documents);
      writes++;
      await sql`update pages set title = ${`Title ${writes}`} where id = 1`.execute(connections.get());
    };

    await expect(app.container.make(SyncSearchDocuments).handle({ index: 'pages', keys: [1] }, context())).rejects.toThrow(
      `The rows of "pages" changed each of the 3 times this job wrote them; the attempt fails; the next attempt, if any, reads the rows anew; after the last one the job writes the rows' state once more, or deletes the documents of its keys when it cannot, unless the index already holds only what the rows vouch for.`,
    );
    expect(writes).toBe(3);
    expect(await driver.documents('pages')).toEqual([]);
  });

  it('deletes the document of a row that is gone in the last read before it fails the attempt', async () => {
    const { app, connections, driver } = await start();

    await sql`insert into pages (id, title) values (1, 'Title 0')`.execute(connections.get());
    const store = driver.upsert.bind(driver);
    let writes = 0;

    driver.upsert = async (index, documents) => {
      await store(index, documents);
      writes++;
      if (writes < 3) await sql`update pages set title = ${`Title ${writes}`} where id = 1`.execute(connections.get());
      else await sql`delete from pages where id = 1`.execute(connections.get());
    };

    await expect(app.container.make(SyncSearchDocuments).handle({ index: 'pages', keys: [1] }, context())).rejects.toThrow(
      `The rows of "pages" changed each of the 3 times this job wrote them; the attempt fails; the next attempt, if any, reads the rows anew; after the last one the job writes the rows' state once more, or deletes the documents of its keys when it cannot, unless the index already holds only what the rows vouch for.`,
    );
    expect(driver.calls.at(-1)).toMatchObject({ method: 'delete' });
    expect(await driver.documents('pages')).toEqual([]);
  });

  it('still deletes the document of a gone row when the signal aborts while the job reads again, and fails after that write', async () => {
    const { app, connections, driver } = await start();

    await sql`insert into pages (id, title) values (1, 'Title 0')`.execute(connections.get());
    const timeout = new AbortController();
    const store = driver.upsert.bind(driver);

    driver.upsert = async (index, documents) => {
      await store(index, documents);
      await sql`delete from pages where id = 1`.execute(connections.get());
      // After the write and its hook: the signal aborts during the read that follows. Only the deadline stops a further write.
      hooks.onSource = () => timeout.abort();
    };

    await expect(
      app.container.make(SyncSearchDocuments).handle({ index: 'pages', keys: [1] }, context(timeout.signal)),
    ).rejects.toThrow(
      `The job for "pages" ran out of time after writing its rows; the next attempt, if any, reads the rows anew; after the last one the job writes the rows' state once more, or deletes the documents of its keys when it cannot, unless the index already holds only what the rows vouch for.`,
    );
    expect(driver.calls.map((call) => call.method)).toEqual(['upsert', 'delete']);
    expect(await driver.documents('pages')).toEqual([]);
  });

  it('says what follows a failed attempt when the last attempt runs out of time', async () => {
    const { app, connections } = await start();

    await sql`insert into pages (id, title) values (1, 'Title')`.execute(connections.get());
    const timeout = new AbortController();

    timeout.abort();
    await expect(
      app.container
        .make(SyncSearchDocuments)
        .handle({ index: 'pages', keys: [1] }, context(timeout.signal, SyncSearchDocuments.tries)),
    ).rejects.toThrow(
      /ran out of time after writing its rows; the next attempt, if any, reads the rows anew; after the last one the job writes the rows' state once more, or deletes the documents of its keys when it cannot, unless the index already holds only what the rows vouch for\./,
    );
  });

  it('says what follows a failed attempt when the rows change at each write of the last attempt', async () => {
    const { app, connections, driver } = await start();

    await sql`insert into pages (id, title) values (1, 'Title 0')`.execute(connections.get());
    const store = driver.upsert.bind(driver);
    let writes = 0;

    driver.upsert = async (index, documents) => {
      await store(index, documents);
      await sql`update pages set title = ${`Title ${++writes}`} where id = 1`.execute(connections.get());
    };

    await expect(
      app.container
        .make(SyncSearchDocuments)
        .handle({ index: 'pages', keys: [1] }, context(undefined, SyncSearchDocuments.tries)),
    ).rejects.toThrow(
      /the attempt fails; the next attempt, if any, reads the rows anew; after the last one the job writes the rows' state once more, or deletes the documents of its keys when it cannot, unless the index already holds only what the rows vouch for\./,
    );
  });

  it('starts no delete of a gone row once the job would outlast its timeout', async () => {
    const { app, connections, driver } = await start();

    await sql`insert into pages (id, title) values (1, 'Title 0')`.execute(connections.get());
    const clock = new TestClock();

    clock.freeze();
    const store = driver.upsert.bind(driver);

    driver.upsert = async (index, documents) => {
      await store(index, documents);
      // The write takes 35 seconds and the row is gone meanwhile: the delete would end past the 60 seconds.
      clock.travel(35);
      await sql`delete from pages where id = 1`.execute(connections.get());
    };

    app.container.instance(Clock, clock);
    await expect(app.container.make(SyncSearchDocuments).handle({ index: 'pages', keys: [1] }, context())).rejects.toThrow(
      `The job for "pages" ran out of time after writing its rows; the next attempt, if any, reads the rows anew; after the last one the job writes the rows' state once more, or deletes the documents of its keys when it cannot, unless the index already holds only what the rows vouch for.`,
    );
    expect(driver.calls.map((call) => call.method)).toEqual(['upsert']);
  });

  it('stops after a write once the job ran out of time, rather than read and write again', async () => {
    const { app, connections, driver } = await start();

    await sql`insert into pages (id, title) values (1, 'Title')`.execute(connections.get());
    const timeout = new AbortController();

    timeout.abort();
    await expect(
      app.container.make(SyncSearchDocuments).handle({ index: 'pages', keys: [1] }, context(timeout.signal)),
    ).rejects.toThrow(
      `The job for "pages" ran out of time after writing its rows; the next attempt, if any, reads the rows anew; after the last one the job writes the rows' state once more, or deletes the documents of its keys when it cannot, unless the index already holds only what the rows vouch for.`,
    );
    expect(driver.calls.map((call) => call.method)).toEqual(['upsert']);
  });

  it('starts no further write that would outlast the job timeout', async () => {
    const { app, connections, driver } = await start();

    await sql`insert into pages (id, title) values (1, 'Title 0')`.execute(connections.get());
    const clock = new TestClock();

    clock.freeze();
    const store = driver.upsert.bind(driver);

    driver.upsert = async (index, documents) => {
      await store(index, documents);
      // Each write takes 35 seconds and the row changes meanwhile: a second write would end past the 60 seconds.
      clock.travel(35);
      await sql`update pages set title = 'Title 1' where id = 1`.execute(connections.get());
    };

    // The provider builds the job with the app's Clock.
    app.container.instance(Clock, clock);
    const job = app.container.make(SyncSearchDocuments);

    await expect(job.handle({ index: 'pages', keys: [1] }, context())).rejects.toThrow(
      `The job for "pages" ran out of time after writing its rows; the next attempt, if any, reads the rows anew; after the last one the job writes the rows' state once more, or deletes the documents of its keys when it cannot, unless the index already holds only what the rows vouch for.`,
    );
    expect(driver.calls.map((call) => call.method)).toEqual(['upsert']);
  });

  it('measures each round from the end of the one before, so rounds of different lengths add up right', async () => {
    const { app, connections, driver } = await start();

    await sql`insert into pages (id, title) values (1, 'Title 0')`.execute(connections.get());
    const clock = new TestClock();

    clock.freeze();
    const store = driver.upsert.bind(driver);
    const lengths = [10, 24, 1];
    let writes = 0;

    driver.upsert = async (index, documents) => {
      await store(index, documents);
      clock.travel(lengths[writes]!);
      await sql`update pages set title = ${`Title ${++writes}`} where id = 1`.execute(connections.get());
    };

    app.container.instance(Clock, clock);
    const job = app.container.make(SyncSearchDocuments);

    // The second round takes 24 of the 34 seconds so far, and another 24 fits the 60 seconds; counted from the start it would be 34.
    await expect(job.handle({ index: 'pages', keys: [1] }, context())).rejects.toThrow(
      `The rows of "pages" changed each of the 3 times this job wrote them; the attempt fails; the next attempt, if any, reads the rows anew; after the last one the job writes the rows' state once more, or deletes the documents of its keys when it cannot, unless the index already holds only what the rows vouch for.`,
    );
    expect(writes).toBe(3);
  });

  it('removes the document of a row that is gone by the time the job runs', async () => {
    const { app, connections, driver } = await start();

    await sql`insert into pages (id, title) values (1, 'Title')`.execute(connections.get());
    const job = app.container.make(SyncSearchDocuments);

    await job.handle({ index: 'pages', keys: [1] }, context());
    await sql`delete from pages where id = 1`.execute(connections.get());
    await job.handle({ index: 'pages', keys: [1] }, context());
    expect(driver.calls.map((call) => [call.method, call.keys])).toEqual([
      ['upsert', [1]],
      ['delete', [1]],
    ]);
    expect(await driver.documents('pages')).toEqual([]);
  });

  it('removes a row whose document breaks a check, writes the rest of the batch, and still fails the attempt', async () => {
    const { app, connections, driver } = await start();

    await sql`insert into pages (id, title) values (1, 'One'), (2, 'Two')`.execute(connections.get());
    const job = app.container.make(SyncSearchDocuments);

    await job.handle({ index: 'pages', keys: [1, 2] }, context());
    // Row 1 now gives a document the check refuses, and row 2 a new title.
    await sql`update pages set title = 'broken' where id = 1`.execute(connections.get());
    await sql`update pages set title = 'Two again' where id = 2`.execute(connections.get());
    await expect(job.handle({ index: 'pages', keys: [1, 2] }, context())).rejects.toThrow(
      /^1 of the keys of "pages" failed a check, and the index holds no document for them \(keys 1\): PageIndex\.toDocument\(\) for the key 1: locale is "no locale"/,
    );
    expect((await driver.documents('pages')).map((document) => [document.key, document.fields])).toEqual([
      [2, { title: 'Two again' }],
    ]);
  });

  it('names the keys when a document fails with what cannot be read', async () => {
    const { app, connections, driver } = await start();

    await sql`insert into pages (id, title) values (1, 'unreadable'), (2, 'Two')`.execute(connections.get());
    const job = app.container.make(SyncSearchDocuments);

    await expect(job.handle({ index: 'pages', keys: [1, 2] }, context())).rejects.toThrow(
      /^1 of the keys of "pages" failed a check, .*\(keys 1\): an error$/,
    );
    expect((await driver.documents('pages')).map((document) => document.key)).toEqual([2]);
  });

  it('takes the matched row out too when a key has the other type of its column, and fails the attempt', async () => {
    const { app, connections, driver } = await start();

    await sql`insert into pages (id, title) values (1, 'Title')`.execute(connections.get());
    const job = app.container.make(SyncSearchDocuments);

    await job.handle({ index: 'pages', keys: [1] }, context());
    await expect(job.handle({ index: 'pages', keys: ['1'] }, context())).rejects.toThrow(
      /^1 of the keys of "pages" failed a check/,
    );
    expect(await driver.documents('pages')).toEqual([]);
  });

  it('fails for good, with the name, when no index has that name any more', async () => {
    const { app, driver } = await start();
    const run = context();

    await app.container.make(SyncSearchDocuments).handle({ index: 'gone', keys: [1] }, run);
    expect(run.failed).toEqual([
      'No search index is named "gone" any more (it was renamed or removed), so the documents of this job were not synced.',
    ]);
    expect(driver.calls).toEqual([]);
  });

  it('rethrows an error of the driver, so the queue counts the attempt as failed and tries again', async () => {
    const { app, connections, driver } = await start();

    await sql`insert into pages (id, title) values (1, 'Title')`.execute(connections.get());
    driver.upsert = async () => {
      throw new Error('the search service is down');
    };

    await expect(app.container.make(SyncSearchDocuments).handle({ index: 'pages', keys: [1] }, context())).rejects.toThrow(
      'the search service is down',
    );
    expect(SyncSearchDocuments.tries).toBeGreaterThan(1);
  });
});

describe('failed()', () => {
  const last = () => context(undefined, SyncSearchDocuments.tries);
  const payload = { index: 'pages', keys: [1] };

  /** Indexes the rows through the job, so the index holds a document of each. */
  async function indexed(titles: string[]) {
    const started = await start();

    for (const [position, title] of titles.entries())
      await sql`insert into pages (id, title) values (${position + 1}, ${title})`.execute(started.connections.get());
    const job = started.app.container.make(SyncSearchDocuments);

    await job.handle({ index: 'pages', keys: titles.map((_, position) => position + 1) }, context());

    return { ...started, job };
  }

  /** The job of `app`, with a rebuild target named `pages_next` and a driver that has swap(). */
  function rebuilding(
    app: Application,
    driver: MemoryDriver,
    target: () => Promise<string | undefined> = async () => 'pages_next',
  ) {
    (driver as unknown as { swap: () => Promise<void> }).swap = async () => undefined;

    return new SyncSearchDocuments(
      app.container.make(SearchIndexes),
      app.container.make(IndexReader),
      driver,
      app.container.make(Clock),
      target,
    );
  }

  it('deletes the documents of a row that is gone when the last attempt ran out of time after its first write', async () => {
    const { app, connections, driver, job } = await indexed(['Title']);
    const clock = new TestClock();

    clock.freeze();
    app.container.instance(Clock, clock);
    const store = driver.upsert.bind(driver);

    // Row 1 changes, and its write takes 35 seconds, so a second write would end past the 60 seconds; the row is gone when the write ends.
    await sql`update pages set title = 'Changed' where id = 1`.execute(connections.get());
    driver.upsert = async (index, documents) => {
      await store(index, documents);
      // The next write would end past the timeout.
      clock.travel(35);
      await sql`delete from pages where id = 1`.execute(connections.get());
    };

    const timed = app.container.make(SyncSearchDocuments);
    const error = await timed.handle(payload, last()).catch((thrown: unknown) => thrown as Error);

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/ran out of time/);
    expect((await driver.documents('pages')).map((document) => document.key)).toEqual([1]);
    await job.failed(payload, error as Error, last());
    expect(await driver.documents('pages')).toEqual([]);
  });

  it('deletes the document of a row, whatever the row became, when the signal aborted after a write', async () => {
    const { app, connections, driver, job } = await indexed(['Title']);
    const timeout = new AbortController();
    const store = driver.upsert.bind(driver);

    await sql`update pages set title = 'Changed' where id = 1`.execute(connections.get());
    driver.upsert = async (index, documents) => {
      await store(index, documents);
      await sql`delete from pages where id = 1`.execute(connections.get());
      timeout.abort();
    };

    const error = await app.container
      .make(SyncSearchDocuments)
      .handle(payload, context(timeout.signal, SyncSearchDocuments.tries))
      .catch((thrown: unknown) => thrown as Error);

    expect((error as Error).message).toMatch(/ran out of time/);
    expect(await driver.documents('pages')).not.toEqual([]);
    // When failed() cannot read the rows, it deletes the documents of all its keys.
    hooks.onSource = () => {
      throw new Error('the database is down');
    };

    await job.failed(payload, error as Error, last());
    expect(await driver.documents('pages')).toEqual([]);
  });

  it('deletes the document of a row that includes() refuses now', async () => {
    const { app, connections, driver, job } = await indexed(['Title']);

    await sql`update pages set title = 'hidden' where id = 1`.execute(connections.get());
    const remove = driver.delete.bind(driver);

    driver.delete = async () => {
      throw new Error('the search service is down');
    };

    const error = await app.container
      .make(SyncSearchDocuments)
      .handle(payload, last())
      .catch((thrown: unknown) => thrown as Error);

    expect((error as Error).message).toBe('the search service is down');
    expect(await driver.documents('pages')).not.toEqual([]);
    driver.delete = remove;

    await job.failed(payload, error as Error, last());
    expect(await driver.documents('pages')).toEqual([]);
  });

  it('deletes the document of a row that is gone when the first read of the last attempt fails', async () => {
    const { app, connections, driver, job } = await indexed(['Title']);

    await sql`delete from pages where id = 1`.execute(connections.get());
    hooks.onSource = () => {
      throw new Error('the database is down');
    };

    const error = await app.container
      .make(SyncSearchDocuments)
      .handle(payload, last())
      .catch((thrown: unknown) => thrown as Error);

    hooks.onSource = undefined;
    expect((error as Error).message).toBe('the database is down');
    expect(await driver.documents('pages')).not.toEqual([]);
    await job.failed(payload, error as Error, last());
    expect(await driver.documents('pages')).toEqual([]);
  });

  it('deletes the documents when the driver failed to write them', async () => {
    const { app, connections, driver, job } = await indexed(['Title']);

    await sql`update pages set title = 'Changed' where id = 1`.execute(connections.get());
    driver.upsert = async () => {
      throw new Error('the search service is down');
    };

    const error = await app.container
      .make(SyncSearchDocuments)
      .handle(payload, last())
      .catch((thrown: unknown) => thrown as Error);

    expect((error as Error).message).toBe('the search service is down');
    expect(await driver.documents('pages')).not.toEqual([]);
    await job.failed(payload, error as Error, last());
    expect(await driver.documents('pages')).toEqual([]);
  });

  it('leaves the good documents of a batch when only a check failed', async () => {
    const { app, connections, driver, job } = await indexed(['One', 'Two']);

    await sql`update pages set title = 'broken' where id = 2`.execute(connections.get());
    const batch = { index: 'pages', keys: [1, 2] };
    const error = await job.handle(batch, last()).catch((thrown: unknown) => thrown as Error);

    expect((error as Error).message).toMatch(/failed a check/);
    const deletes = driver.calls.filter((call) => call.method === 'delete').length;

    await app.container.make(SyncSearchDocuments).failed(batch, error as Error, last());
    expect((await driver.documents('pages')).map((document) => document.key)).toEqual([1]);
    expect(driver.calls.filter((call) => call.method === 'delete')).toHaveLength(deletes);
  });

  it('deletes nothing more when the last attempt gave up and its delete went through', async () => {
    const { app, connections, driver } = await start();

    await sql`insert into pages (id, title) values (1, 'Title 0')`.execute(connections.get());
    const store = driver.upsert.bind(driver);
    let writes = 0;

    driver.upsert = async (index, documents) => {
      await store(index, documents);
      await sql`update pages set title = ${`Title ${++writes}`} where id = 1`.execute(connections.get());
    };

    const job = app.container.make(SyncSearchDocuments);
    const error = await job.handle(payload, last()).catch((thrown: unknown) => thrown as Error);

    expect((error as Error).message).toMatch(/changed each of the 3 times/);
    const calls = driver.calls.length;

    await job.failed(payload, error as Error, last());
    expect(driver.calls).toHaveLength(calls);
  });

  it("writes the rows' state for an error it does not know, and deletes the rows that are gone or refused", async () => {
    const { connections, driver, job } = await indexed(['One', 'Two', 'Three']);

    await sql`delete from pages where id = 2`.execute(connections.get());
    await sql`update pages set title = 'hidden' where id = 3`.execute(connections.get());
    await job.failed({ index: 'pages', keys: [1, 2, 3] }, new Error('x'), last());
    expect((await driver.documents('pages')).map((document) => document.key)).toEqual([1]);
  });

  it('keeps the document a later job of the row wrote while the failed job waited', async () => {
    const { app, connections, driver, job } = await indexed(['Title']);
    const store = driver.upsert.bind(driver);

    await sql`update pages set title = 'Changed' where id = 1`.execute(connections.get());
    driver.upsert = async () => {
      throw new Error('the search service is down');
    };

    const error = await job.handle(payload, last()).catch((thrown: unknown) => thrown as Error);

    expect((error as Error).message).toBe('the search service is down');
    // A later job of the row ran in the backoff time and succeeded.
    driver.upsert = store;
    await sql`update pages set title = 'Newer' where id = 1`.execute(connections.get());
    await app.container.make(SyncSearchDocuments).handle(payload, context());
    const calls = driver.calls.length;

    await job.failed(payload, error as Error, last());
    expect((await driver.documents('pages')).map((document) => document.fields)).toEqual([{ title: 'Newer' }]);
    expect(driver.calls.slice(calls).filter((call) => call.method === 'delete')).toEqual([]);
  });

  it('deletes the document of the row the database matched for a key in another spelling', async () => {
    const { app, driver, job } = await indexed(['Title']);
    const spelled = { index: 'pages', keys: ['1'] };

    // The last attempt failed before it read the rows.
    hooks.onSource = () => {
      throw new Error('the database is down');
    };

    const error = await app.container
      .make(SyncSearchDocuments)
      .handle(spelled, last())
      .catch((thrown: unknown) => thrown as Error);

    hooks.onSource = undefined;
    expect((error as Error).message).toBe('the database is down');
    expect(await driver.documents('pages')).not.toEqual([]);
    driver.calls.length = 0;
    await job.failed(spelled, error as Error, last());
    expect(await driver.documents('pages')).toEqual([]);
    expect(driver.calls.some((call) => call.method === 'delete' && call.keys.includes(1))).toBe(true);
  });

  it("deletes the matched row's document too when the write of its last round fails", async () => {
    const { driver, job } = await indexed(['Title']);
    const remove = driver.delete.bind(driver);
    let deletes = 0;

    driver.delete = async (index, keys) => {
      if (deletes++ === 0) throw new Error('the search service is down');
      await remove(index, keys);
    };

    await expect(job.failed({ index: 'pages', keys: ['1'] }, new Error('x'), last())).resolves.toBeUndefined();
    expect(await driver.documents('pages')).toEqual([]);
  });

  it('deletes only what the read again no longer vouches for, and keeps the rest', async () => {
    const { connections, driver, job } = await indexed(['One', 'Two']);
    const store = driver.upsert.bind(driver);

    driver.upsert = async (index, documents) => {
      await store(index, documents);
      await sql`update pages set title = 'Two changed' where id = 2`.execute(connections.get());
    };

    await job.failed({ index: 'pages', keys: [1, 2] }, new Error('x'), last());
    expect((await driver.documents('pages')).map((document) => document.fields)).toEqual([{ title: 'One' }]);
    expect(driver.calls.at(-1)).toMatchObject({ method: 'delete', keys: [2] });
  });

  it('still deletes the documents of all its keys when it cannot read the rows', async () => {
    const { driver, job } = await indexed(['One', 'Two']);

    hooks.onSource = () => {
      throw new Error('the database is down');
    };

    await expect(job.failed({ index: 'pages', keys: [1, 2] }, new Error('x'), last())).resolves.toBeUndefined();
    expect(await driver.documents('pages')).toEqual([]);
  });

  it('still deletes the documents of all its keys when the read again fails', async () => {
    const { driver, job } = await indexed(['One', 'Two']);
    let reads = 0;

    hooks.onSource = () => {
      if (++reads > 1) throw new Error('the database is down');
    };

    await expect(job.failed({ index: 'pages', keys: [1, 2] }, new Error('x'), last())).resolves.toBeUndefined();
    expect(reads).toBe(2);
    expect(await driver.documents('pages')).toEqual([]);
  });

  it('still deletes the documents of all its keys when the write of its last round fails', async () => {
    const { connections, driver, job } = await indexed(['Title']);

    await sql`update pages set title = 'Changed' where id = 1`.execute(connections.get());
    driver.upsert = async () => {
      throw new Error('the search service is down');
    };

    await expect(job.failed(payload, new Error('x'), last())).resolves.toBeUndefined();
    expect(await driver.documents('pages')).toEqual([]);
  });

  it('writes the state to the target of a running rebuild and then to the index', async () => {
    const { app, connections, driver } = await start();

    await sql`insert into pages (id, title) values (1, 'Title')`.execute(connections.get());
    await rebuilding(app, driver).failed(payload, new Error('x'), last());
    expect(driver.calls.map((call) => [call.method, call.index])).toEqual([
      ['upsert', 'pages_next'],
      ['upsert', 'pages'],
    ]);
  });

  it('deletes what the read again no longer vouches for in the target and the index', async () => {
    const { app, connections, driver } = await start();

    await sql`insert into pages (id, title) values (1, 'Title')`.execute(connections.get());
    const store = driver.upsert.bind(driver);

    driver.upsert = async (index, documents) => {
      await store(index, documents);
      if (index.name === 'pages') await sql`update pages set title = 'Changed' where id = 1`.execute(connections.get());
    };

    await rebuilding(app, driver).failed(payload, new Error('x'), last());
    expect(driver.calls.map((call) => [call.method, call.index, call.keys])).toEqual([
      ['upsert', 'pages_next', [1]],
      ['upsert', 'pages', [1]],
      ['delete', 'pages_next', [1]],
      ['delete', 'pages', [1]],
    ]);
  });

  it('reads again after its signal aborted during the write, and resolves when the rows still vouch for it', async () => {
    const { driver, job } = await indexed(['Title']);
    const timeout = new AbortController();
    const store = driver.upsert.bind(driver);

    driver.upsert = async (index, documents) => {
      await store(index, documents);
      timeout.abort();
    };

    await expect(
      job.failed(payload, new Error('x'), context(timeout.signal, SyncSearchDocuments.tries)),
    ).resolves.toBeUndefined();
    expect((await driver.documents('pages')).map((document) => document.fields)).toEqual([{ title: 'Title' }]);
    expect(driver.calls.filter((call) => call.method === 'delete')).toEqual([]);
  });

  /** A failed() whose first write lands after a later job removed the row's document: the row is unpublished, the job of it deleted the document. */
  async function removedBetweenReadAndWrite(then: (driver: MemoryDriver) => void) {
    const started = await indexed(['Public']);
    const { connections, driver, job } = started;
    const store = driver.upsert.bind(driver);

    driver.upsert = async (index, documents) => {
      await sql`update pages set title = 'hidden' where id = 1`.execute(connections.get());
      await job.handle(payload, context());
      await store(index, documents);
      then(driver);
    };

    return started;
  }

  it('deletes the document it wrote for a row a later job removed meanwhile, also after its signal aborted', async () => {
    const timeout = new AbortController();
    const { driver, job } = await removedBetweenReadAndWrite(() => timeout.abort());

    await expect(
      job.failed(payload, new Error('x'), context(timeout.signal, SyncSearchDocuments.tries)),
    ).resolves.toBeUndefined();
    expect(await driver.documents('pages')).toEqual([]);
  });

  it('names the document it wrote for a row a later job removed meanwhile when it cannot delete it', async () => {
    const { driver, job } = await removedBetweenReadAndWrite((driver) => {
      driver.delete = async () => {
        throw new Error('the search service is down');
      };
    });

    await expect(job.failed(payload, new Error('x'), last())).rejects.toMatchObject({
      message:
        'The job for "pages" failed for good and could not delete the documents it had to delete; a document it wrote itself can stay, even one that a later job removed or that includes() refuses now, until the next search.index() of its row or a rebuild (for a deleted row only with a driver that has swap()): the search service is down',
    });
    expect((await driver.documents('pages')).map((document) => document.fields)).toEqual([{ title: 'Public' }]);
  });

  it('deletes in the target and the index and writes no further after its signal aborted between the two writes', async () => {
    const { app, connections, driver } = await start();

    await sql`insert into pages (id, title) values (1, 'Title')`.execute(connections.get());
    const timeout = new AbortController();
    const store = driver.upsert.bind(driver);

    driver.upsert = async (index, documents) => {
      await store(index, documents);
      timeout.abort();
    };

    await rebuilding(app, driver).failed(payload, new Error('x'), context(timeout.signal, SyncSearchDocuments.tries));
    expect(driver.calls.map((call) => [call.method, call.index, call.keys])).toEqual([
      ['upsert', 'pages_next', [1]],
      ['delete', 'pages_next', [1]],
      ['delete', 'pages', [1]],
    ]);
  });

  it('starts no upsert once its signal aborted during the delete of its write, in the index', async () => {
    const { connections, driver, job } = await indexed(['One', 'Two']);
    const timeout = new AbortController();
    const remove = driver.delete.bind(driver);

    await sql`delete from pages where id = 2`.execute(connections.get());
    driver.delete = async (index, keys) => {
      await remove(index, keys);
      timeout.abort();
    };

    driver.calls.length = 0;
    await job.failed({ index: 'pages', keys: [1, 2] }, new Error('x'), context(timeout.signal, SyncSearchDocuments.tries));
    expect(driver.calls.map((call) => [call.method, call.index, call.keys])).toEqual([
      ['delete', 'pages', [2]],
      ['delete', 'pages', [1, 2]],
    ]);
    expect(await driver.documents('pages')).toEqual([]);
  });

  it('starts no upsert once its signal aborted during the delete of its write, in the rebuild target', async () => {
    const { app, connections, driver } = await start();

    await sql`insert into pages (id, title) values (1, 'One')`.execute(connections.get());
    const timeout = new AbortController();
    const remove = driver.delete.bind(driver);
    const job = rebuilding(app, driver);

    driver.delete = async (index, keys) => {
      await remove(index, keys);
      if (index.name === 'pages_next' && keys.length === 1) timeout.abort();
    };

    await job.failed({ index: 'pages', keys: [1, 2] }, new Error('x'), context(timeout.signal, SyncSearchDocuments.tries));
    expect(driver.calls.map((call) => [call.method, call.index, call.keys])).toEqual([
      ['delete', 'pages_next', [2]],
      ['delete', 'pages_next', [1, 2]],
      ['delete', 'pages', [1, 2]],
    ]);
  });

  it('starts no write when its signal aborted while it read the rows', async () => {
    const { driver, job } = await indexed(['Title']);
    const timeout = new AbortController();
    const calls = driver.calls.length;

    hooks.onSource = () => timeout.abort();
    await expect(job.failed(payload, new Error('x'), context(timeout.signal, SyncSearchDocuments.tries))).rejects.toThrow(
      /ran out of time before it deleted the documents of its keys/,
    );
    expect(driver.calls).toHaveLength(calls);
  });

  it('deletes in the target and the index when the last attempt gave up and the target write failed', async () => {
    const { app, connections, driver } = await start();

    await sql`insert into pages (id, title) values (1, 'Title 0')`.execute(connections.get());
    const job = rebuilding(app, driver);
    const store = driver.upsert.bind(driver);
    let writes = 0;

    driver.upsert = async (index, documents) => {
      if (index.name === 'pages_next') throw new Error('the target is down');
      await store(index, documents);
      await sql`update pages set title = ${`Title ${++writes}`} where id = 1`.execute(connections.get());
    };

    const error = await job.handle(payload, last()).catch((thrown: unknown) => thrown as Error);

    expect((error as Error).message).toMatch(/changed each of the 3 times/);
    driver.calls.length = 0;
    await job.failed(payload, error as Error, last());
    expect(driver.calls.map((call) => [call.method, call.index])).toEqual([
      ['delete', 'pages_next'],
      ['delete', 'pages'],
    ]);
  });

  it('deletes in the target of a running rebuild and then in the index', async () => {
    const { app, driver } = await start();
    const job = rebuilding(app, driver);

    await job.failed(payload, new Error('x'), last());
    expect(driver.calls.map((call) => [call.method, call.index, call.keys])).toEqual([
      ['delete', 'pages_next', [1]],
      ['delete', 'pages', [1]],
    ]);
  });

  it('is no failure when only the target is gone, and the index is still deleted', async () => {
    const { app, driver } = await start();
    const job = rebuilding(app, driver);
    const remove = driver.delete.bind(driver);

    driver.delete = async (index, keys) => {
      if (index.name === 'pages_next') throw new SearchSyncError('no such index', 'index_not_found');
      await remove(index, keys);
    };

    await expect(job.failed(payload, new Error('x'), last())).resolves.toBeUndefined();
    expect(driver.calls.map((call) => [call.method, call.index])).toEqual([['delete', 'pages']]);
  });

  it('is no failure when only the index is gone', async () => {
    const { app, driver } = await start();
    const job = rebuilding(app, driver);
    const remove = driver.delete.bind(driver);

    driver.delete = async (index, keys) => {
      if (index.name === 'pages') throw new SearchSyncError('no such index', 'index_not_found');
      await remove(index, keys);
    };

    let reads = 0;

    hooks.onSource = () => void reads++;
    await expect(job.failed(payload, new Error('x'), last())).resolves.toBeUndefined();
    expect(driver.calls.map((call) => [call.method, call.index])).toEqual([['delete', 'pages_next']]);
    // The index is gone, but the target was written: it reads once more to check it.
    expect(reads).toBe(2);
  });

  it('is no failure when the index is gone at its upsert, with a driver that has no swap(), and reads the rows once', async () => {
    const { connections, driver, job } = await indexed(['Title']);
    const store = driver.upsert.bind(driver);
    let reads = 0;

    await sql`update pages set title = 'Changed' where id = 1`.execute(connections.get());
    driver.upsert = async (index, documents) => {
      if (index.name === 'pages') throw new SearchSyncError('no such index', 'index_not_found');
      await store(index, documents);
    };

    hooks.onSource = () => void reads++;
    await expect(job.failed(payload, new Error('x'), last())).resolves.toBeUndefined();
    expect(reads).toBe(1);
  });

  it('keeps the document it wrote in the rebuild target when the index is gone and the row is unchanged', async () => {
    const { app, connections, driver } = await start();

    await sql`insert into pages (id, title) values (1, 'Title')`.execute(connections.get());
    const job = rebuilding(app, driver);
    const store = driver.upsert.bind(driver);
    let reads = 0;

    driver.upsert = async (index, documents) => {
      if (index.name === 'pages') throw new SearchSyncError('no such index', 'index_not_found');
      await store(index, documents);
    };

    hooks.onSource = () => void reads++;
    await expect(job.failed(payload, new Error('x'), last())).resolves.toBeUndefined();
    // It reads again to check the target, finds the same state, and deletes nothing.
    expect(driver.calls.map((call) => [call.method, call.index])).toEqual([['upsert', 'pages_next']]);
    expect(reads).toBe(2);
    expect((await driver.documents('pages_next')).map((document) => document.key)).toEqual([1]);
  });

  for (const [name, change] of [
    ['deleted', 'delete from pages where id = 1'],
    ['changed', "update pages set title = 'Other' where id = 1"],
  ] as const)
    it(`deletes from the rebuild target the document it wrote when the index is gone and the row ${name} meanwhile`, async () => {
      const { app, connections, driver } = await start();

      await sql`insert into pages (id, title) values (1, 'Title')`.execute(connections.get());
      const job = rebuilding(app, driver);
      const store = driver.upsert.bind(driver);

      driver.upsert = async (index, documents) => {
        if (index.name === 'pages') {
          await sql.raw(change).execute(connections.get());
          throw new SearchSyncError('no such index', 'index_not_found');
        }

        await store(index, documents);
      };

      await expect(job.failed(payload, new Error('x'), last())).resolves.toBeUndefined();
      expect(driver.calls.map((call) => [call.method, call.index])).toEqual([
        ['upsert', 'pages_next'],
        ['delete', 'pages_next'],
        ['delete', 'pages'],
      ]);
      expect(await driver.documents('pages_next')).toEqual([]);
    });

  it('is no failure when the index is gone at its upsert, with a driver that has swap() and no rebuild target, and reads the rows once', async () => {
    const { app, connections, driver } = await start();

    await sql`insert into pages (id, title) values (1, 'Title')`.execute(connections.get());
    const job = rebuilding(app, driver, async () => undefined);
    let reads = 0;

    driver.upsert = async () => {
      throw new SearchSyncError('no such index', 'index_not_found');
    };

    hooks.onSource = () => void reads++;
    await expect(job.failed(payload, new Error('x'), last())).resolves.toBeUndefined();
    expect(reads).toBe(1);
    expect(driver.calls).toEqual([]);
  });

  it('is a failure when the driver reports another code', async () => {
    const { connections, driver, job } = await indexed(['Title']);

    // The write of the round is a delete, and the fallback tries the same delete again.
    await sql`delete from pages where id = 1`.execute(connections.get());
    driver.delete = async () => {
      throw new SearchSyncError('the service answered 500', 'internal');
    };

    await expect(job.failed(payload, new Error('x'), last())).rejects.toThrow(/: the service answered 500$/);
  });

  it('throws an AggregateError with both causes in its text when the target and the index both fail', async () => {
    const { app, driver } = await start();
    const job = rebuilding(app, driver);

    driver.delete = async (index) => {
      throw new Error(`${index.name} is down`);
    };

    const error = await job.failed(payload, new Error('x'), last()).catch((thrown: unknown) => thrown);

    expect(error).toBeInstanceOf(AggregateError);
    expect((error as AggregateError).errors.map((cause: Error) => cause.message)).toEqual([
      'pages_next is down',
      'pages is down',
    ]);
    expect((error as Error).message).toMatch(/: pages_next is down; pages is down$/);
  });

  it('still deletes in the index when it cannot read the rebuild target, then throws', async () => {
    const { app, driver } = await start();
    const job = rebuilding(app, driver, async () => {
      throw new Error('the database is down');
    });

    await expect(job.failed(payload, new Error('x'), last())).rejects.toThrow(/: the database is down$/);
    expect(driver.calls.map((call) => [call.method, call.index])).toEqual([['delete', 'pages']]);
  });

  it('names a cause that is no Error by its text', async () => {
    const { connections, driver, job } = await indexed(['Title']);

    await sql`delete from pages where id = 1`.execute(connections.get());
    driver.delete = () => Promise.reject('a plain string' as never);
    await expect(job.failed(payload, new Error('x'), last())).rejects.toThrow(/: a plain string$/);
  });

  it('names a cause that cannot be read', async () => {
    const { connections, driver, job } = await indexed(['Title']);

    await sql`delete from pages where id = 1`.execute(connections.get());
    driver.delete = () => Promise.reject(Object.create(null));
    await expect(job.failed(payload, new Error('x'), last())).rejects.toThrow(/: an error$/);
  });

  it('starts no write for a driver with swap() and a running target when its signal is already aborted', async () => {
    const { app, driver } = await start();
    const job = rebuilding(app, driver);
    const aborted = new AbortController();

    aborted.abort();
    await expect(job.failed(payload, new Error('x'), context(aborted.signal, SyncSearchDocuments.tries))).rejects.toThrow(
      /ran out of time before it deleted the documents of its keys/,
    );
    expect(driver.calls).toEqual([]);
  });

  it('still deletes in the index when the target fails, then throws', async () => {
    const { app, driver } = await start();
    const job = rebuilding(app, driver);
    const remove = driver.delete.bind(driver);

    driver.delete = async (index, keys) => {
      if (index.name === 'pages_next') throw new Error('the target is down');
      await remove(index, keys);
    };

    await expect(job.failed(payload, new Error('x'), last())).rejects.toThrow(
      /could not delete the documents it had to delete; a document it wrote itself can stay, even one that a later job removed or that includes\(\) refuses now, until the next search\.index\(\) of its row or a rebuild \(for a deleted row only with a driver that has swap\(\)\): the target is down$/,
    );
    expect(driver.calls.map((call) => [call.method, call.index])).toEqual([['delete', 'pages']]);
  });

  it('leaves nothing after a last attempt whose delete after three writes failed', async () => {
    const { app, connections, driver } = await start();

    await sql`insert into pages (id, title) values (1, 'Title 0')`.execute(connections.get());
    const job = app.container.make(SyncSearchDocuments);
    const store = driver.upsert.bind(driver);
    let writes = 0;

    driver.upsert = async (index, documents) => {
      await store(index, documents);
      await sql`update pages set title = ${`Title ${++writes}`} where id = 1`.execute(connections.get());
    };

    const remove = driver.delete.bind(driver);

    driver.delete = async () => {
      throw new Error('the search service is down');
    };

    const error = await job.handle(payload, last()).catch((thrown: unknown) => thrown);

    expect(error).toBeInstanceOf(AggregateError);
    expect((await driver.documents('pages')).map((document) => document.fields)).toEqual([{ title: 'Title 2' }]);
    driver.delete = remove;
    await job.failed(payload, error as Error, last());
    expect(await driver.documents('pages')).toEqual([]);
  });

  it('leaves nothing after a last attempt whose delete after three writes would outlast the timeout', async () => {
    const { app, connections, driver } = await start();
    const clock = new TestClock();

    clock.freeze();
    app.container.instance(Clock, clock);
    await sql`insert into pages (id, title) values (1, 'Title 0')`.execute(connections.get());
    const job = app.container.make(SyncSearchDocuments);
    const store = driver.upsert.bind(driver);
    const lengths = [10, 10, 30];
    let writes = 0;

    driver.upsert = async (index, documents) => {
      await store(index, documents);
      clock.travel(lengths[writes]!);
      await sql`update pages set title = ${`Title ${++writes}`} where id = 1`.execute(connections.get());
    };

    const error = await job.handle(payload, last()).catch((thrown: unknown) => thrown as Error);

    expect((error as Error).message).toMatch(/^The job for "pages" ran out of time after writing its rows/);
    expect(driver.calls.map((call) => call.method)).toEqual(['upsert', 'upsert', 'upsert']);
    expect(await driver.documents('pages')).not.toEqual([]);
    await job.failed(payload, error as Error, last());
    expect(await driver.documents('pages')).toEqual([]);
  });

  it('leaves nothing after a last attempt whose read after a write failed', async () => {
    const { app, connections, driver, job } = await indexed(['Title']);

    await sql`update pages set title = 'Changed' where id = 1`.execute(connections.get());
    const store = driver.upsert.bind(driver);

    driver.upsert = async (index, documents) => {
      await store(index, documents);
      await sql`delete from pages where id = 1`.execute(connections.get());
      hooks.onSource = () => {
        throw new Error('the database is down');
      };
    };

    const error = await app.container
      .make(SyncSearchDocuments)
      .handle(payload, last())
      .catch((thrown: unknown) => thrown as Error);

    hooks.onSource = undefined;
    expect((error as Error).message).toBe('the database is down');
    // Whether the attempt itself deletes what it wrote before it throws is up to reconcile(); a read error is no state the index
    // vouches for, so failed() deletes either way.
    await job.failed(payload, error as Error, last());
    expect(await driver.documents('pages')).toEqual([]);
  });

  it('writes the row back when the last attempt failed reading it again', async () => {
    const { connections, driver, job } = await indexed(['Title']);
    const store = driver.upsert.bind(driver);

    await sql`update pages set title = 'Changed' where id = 1`.execute(connections.get());
    driver.upsert = async (index, documents) => {
      await store(index, documents);
      hooks.onSource = () => {
        throw new Error('the database is down');
      };
    };

    const error = await job.handle(payload, last()).catch((thrown: unknown) => thrown as Error);

    hooks.onSource = undefined;
    driver.upsert = store;
    expect((error as Error).message).toBe('the database is down');
    await job.failed(payload, error as Error, last());
    expect((await driver.documents('pages')).map((document) => document.fields)).toEqual([{ title: 'Changed' }]);
  });

  it('deletes only the spelling it was given when it cannot read the rows for a key in another spelling', async () => {
    const { driver, job } = await indexed(['Title']);
    const spelled = { index: 'pages', keys: ['1'] };

    hooks.onSource = () => {
      throw new Error('the database is down');
    };

    driver.calls.length = 0;
    await job.failed(spelled, new Error('x'), last());
    expect(driver.calls.map((call) => [call.method, call.keys])).toEqual([['delete', ['1']]]);
    expect((await driver.documents('pages')).map((document) => document.key)).toEqual([1]);
  });

  it('does nothing for an index no one has the name of any more', async () => {
    const { driver, job } = await indexed(['Title']);
    const calls = driver.calls.length;

    await expect(job.failed({ index: 'gone', keys: [1] }, new Error('x'), last())).resolves.toBeUndefined();
    expect(driver.calls).toHaveLength(calls);
  });

  it('starts no write when its own signal is already aborted, and throws', async () => {
    const { driver, job } = await indexed(['Title']);
    const calls = driver.calls.length;
    const aborted = new AbortController();
    let reads = 0;

    hooks.onSource = () => void reads++;
    aborted.abort();
    await expect(job.failed(payload, new Error('x'), context(aborted.signal, SyncSearchDocuments.tries))).rejects.toMatchObject({
      message: expect.stringMatching(
        /could not delete the documents it had to delete; a document can stay until the next search\.index\(\)/,
      ),
      cause: { message: expect.stringMatching(/ran out of time before it deleted the documents of its keys/) },
    });
    expect(driver.calls).toHaveLength(calls);
    expect(reads).toBe(0);
  });

  describe('through the queue', () => {
    it('removes the document a failed last attempt would leave, with the error the worker passes', async () => {
      const { connections, driver, search } = await start({ realQueue: true });

      await sql`insert into pages (id, title) values (1, 'Title')`.execute(connections.get());
      await search.index(PageIndex, 1);
      expect(await driver.documents('pages')).not.toEqual([]);
      await sql`update pages set title = 'Changed' where id = 1`.execute(connections.get());
      driver.upsert = async () => {
        throw new Error('the search service is down');
      };

      await search.index(PageIndex, 1).catch(() => undefined);
      expect(await driver.documents('pages')).toEqual([]);
    });

    it('leaves the good document of a batch whose other row failed a check', async () => {
      const { connections, driver, search } = await start({ realQueue: true });

      await sql`insert into pages (id, title) values (1, 'One'), (2, 'Two')`.execute(connections.get());
      await search.index(PageIndex, [1, 2]);
      await sql`update pages set title = 'broken' where id = 2`.execute(connections.get());
      const failed = vi.spyOn(SyncSearchDocuments.prototype, 'failed');

      try {
        await search.index(PageIndex, [1, 2]).catch(() => undefined);
        // failed() ran, with the error of the check, and left the good document.
        expect(failed).toHaveBeenCalledTimes(1);
        expect(failed.mock.calls[0]![1].message).toMatch(/failed a check/);
      } finally {
        failed.mockRestore();
      }

      expect((await driver.documents('pages')).map((document) => document.key)).toEqual([1]);
    });

    it('does not run again over the keys of a batch whose other row failed with what cannot be read', async () => {
      const { connections, driver, search } = await start({ realQueue: true });

      await sql`insert into pages (id, title) values (1, 'One'), (2, 'Two')`.execute(connections.get());
      await search.index(PageIndex, [1, 2]);
      await sql`update pages set title = 'unreadable' where id = 2`.execute(connections.get());
      const writes = () => driver.calls.filter((call) => call.method === 'upsert' || call.method === 'delete').length;
      const original = SyncSearchDocuments.prototype.failed;
      let afterAttempt: number | undefined;
      const failed = vi.spyOn(SyncSearchDocuments.prototype, 'failed').mockImplementation(function (
        this: SyncSearchDocuments,
        ...args
      ) {
        afterAttempt = writes();

        return original.apply(this, args);
      });

      try {
        await search.index(PageIndex, [1, 2]).catch(() => undefined);
        expect(failed).toHaveBeenCalledTimes(1);
        expect(failed.mock.calls[0]![1].message).toMatch(/failed a check, .*: an error$/);
        expect(writes()).toBe(afterAttempt);
      } finally {
        failed.mockRestore();
      }

      expect((await driver.documents('pages')).map((document) => document.key)).toEqual([1]);
    });
  });
});
