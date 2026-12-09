import { Clock, createApplication, defineModule, type Application } from '@marmeon/core';
import { TestClock } from '@marmeon/core/testing';
import { Connections, DatabaseServiceProvider, sql, type Connection, type Database } from '@marmeon/database';
import type { JobContext } from '@marmeon/queue';
import { Queue, QueueServiceProvider } from '@marmeon/queue';
import { QueueFake } from '@marmeon/queue/testing';
import { afterEach, describe, expect, it } from 'vitest';
import { SearchDriver } from './driver.ts';
import { SearchServiceProvider } from './provider.ts';
import { Search } from './search.ts';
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

  toDocument(row: PageRow): SearchDocument<typeof PageIndex> {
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

async function start() {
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
    queue: holder.queue!,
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
    const [older, newer] = queue.dispatched(SyncSearchDocuments).map((job) => job.payload as { index: string; keys: number[] });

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
      'The rows of "pages" changed each of the 3 times this job wrote them; the attempt fails, and the job tries again.',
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
      'The rows of "pages" changed each of the 3 times this job wrote them; the attempt fails, and the job tries again.',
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
    ).rejects.toThrow('The job for "pages" ran out of time after writing its rows; it tries again.');
    expect(driver.calls.map((call) => call.method)).toEqual(['upsert', 'delete']);
    expect(await driver.documents('pages')).toEqual([]);
  });

  it('says no attempt follows when the last attempt runs out of time', async () => {
    const { app, connections } = await start();

    await sql`insert into pages (id, title) values (1, 'Title')`.execute(connections.get());
    const timeout = new AbortController();

    timeout.abort();
    await expect(
      app.container
        .make(SyncSearchDocuments)
        .handle({ index: 'pages', keys: [1] }, context(timeout.signal, SyncSearchDocuments.tries)),
    ).rejects.toThrow(
      /ran out of time after writing its rows; no attempt follows, so a document of its keys can stay until their next search\.index\(\), or a rebuild \(for a deleted row only with a driver that has swap\(\)\)\./,
    );
  });

  it('says no attempt follows when the rows change at each write of the last attempt', async () => {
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
      /the attempt fails, and no attempt follows, so a document of its keys can stay until their next search\.index\(\)/,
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
      'The job for "pages" ran out of time after writing its rows; it tries again.',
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
    ).rejects.toThrow('The job for "pages" ran out of time after writing its rows; it tries again.');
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
      'The job for "pages" ran out of time after writing its rows; it tries again.',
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
      'The rows of "pages" changed each of the 3 times this job wrote them; the attempt fails, and the job tries again.',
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
