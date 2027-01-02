import type { Application } from '@marmeon/core';
import { channels, type DbQueryMessage } from '@marmeon/core/diagnostics';
import { runWithJob, showInstead } from '@marmeon/core/internal';
import { sql } from 'kysely';
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished } from 'vitest';
import { drivers, freshDatabase, silent } from './__fixtures__/databases.ts';
import type { ConnectionOptions } from './config.ts';
import { Connections, type QueryEvent } from './connections.ts';

// The server cases run with MARMEON_TEST_PGSQL_URL (`pnpm test:pgsql`) and MARMEON_TEST_MYSQL_URL (`pnpm test:mysql`).

const FAILED = 'A listener of connections.onQuery() failed';

const app = { container: { has: () => false } } as unknown as Application;

/** Collects the rejections nobody handled until the test ends; read it after `await settle()`. */
function collectUnhandledRejections(): unknown[] {
  const seen: unknown[] = [];
  const collect = (reason: unknown) => void seen.push(reason);

  process.on('unhandledRejection', collect);
  onTestFinished(() => void process.off('unhandledRejection', collect));

  return seen;
}

/** Lets the microtasks and one macrotask run, so a warning or a rejection nobody handled has been reported. */
const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/** The warnings about a listener until the test ends; other warnings may arrive too. */
function collectWarnings(): Error[] {
  const seen: Error[] = [];
  const collect = (warning: Error) => {
    if (warning.message.startsWith(FAILED)) seen.push(warning);
  };

  process.on('warning', collect);
  onTestFinished(() => void process.off('warning', collect));

  return seen;
}

describe.each(drivers)('a listener of connections.onQuery() that fails (%s)', (driver) => {
  let connections: Connections;
  let drop: () => Promise<void>;
  let options: ConnectionOptions;

  beforeAll(async () => {
    const fresh = await freshDatabase(driver, { managed: false });

    drop = fresh.drop;
    options = fresh.options;
    connections = new Connections({ connections: { default: fresh.options }, root: '/', logger: silent, app });
    await sql`create table listener_rows (id integer primary key)`.execute(connections.get<any>());
  }, 60_000);
  afterAll(async () => {
    await connections.destroy();
    await drop();
  });
  beforeEach(async () => {
    await sql`delete from listener_rows`.execute(connections.get<any>());
  });

  const listen = (listener: (query: QueryEvent) => void) => onTestFinished(connections.onQuery(listener));
  const reported = () => {
    const messages: DbQueryMessage[] = [];

    onTestFinished(channels.subscribe(app, 'db.query', { end: (message) => void messages.push(message) }));

    return messages;
  };
  const select = () => sql<{ n: number }>`select 1 as n`.execute(connections.get<any>());
  const selectMissing = () => sql`select * from listener_missing`.execute(connections.get<any>());

  const failing = {
    throws: (marker: string) => () => {
      throw new Error(marker);
    },
    rejects: (marker: string) => async () => {
      throw new Error(marker);
    },
  };

  it("leaves the query its rows when the app's redactor throws, and warns without the password", async () => {
    const warnings = collectWarnings();
    const password = ['hunter2', 'secret'].join('');
    const partner = ['PARTNER', '482913'].join('-');
    const broken = {
      text: () => {
        throw new Error('redactor broke');
      },
    };
    const other = new Connections({
      connections: { default: options },
      root: '/',
      logger: silent,
      app: {
        container: { has: () => true, make: () => broken },
        definition: { redact: { patterns: [/PARTNER-\d{6}/] } },
      } as unknown as Application,
    });

    onTestFinished(() => other.destroy());
    onTestFinished(
      other.onQuery(() => {
        throw new Error(`no connection: postgres://app:${password}@db/app for ${partner}`);
      }),
    );
    const { rows } = await sql<{ n: number }>`select 1 as n`.execute(other.get<any>());

    await settle();
    expect(rows.map(({ n }) => Number(n))).toEqual([1]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]!.message).toContain('postgres://app:');
    expect(warnings[0]!.message).toContain('@db/app');
    expect(warnings[0]!.message).not.toContain(password);
    expect(warnings[0]!.message).not.toContain(partner);
  });

  it('shows what stands for the error a listener threw', async () => {
    const warnings = collectWarnings();
    const error = new Error('got payload-marker-77');

    showInstead(error, new Error('left out'));
    onTestFinished(
      connections.onQuery(() => {
        throw error;
      }),
    );
    await sql`select 1 as n`.execute(connections.get<any>());
    await settle();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]!.message.startsWith(`${FAILED}: Error: left out`)).toBe(true);
    expect(warnings[0]!.message).not.toContain('payload-marker-77');
  });

  it('shows what the job it runs in shows of the error a listener threw', async () => {
    const warnings = collectWarnings();

    onTestFinished(
      connections.onQuery(() => {
        throw new Error('got payload-marker-77');
      }),
    );
    await runWithJob({ job: 'stats', jobId: 'job-9', attempt: 1, shown: () => new Error('left out') }, () =>
      sql`select 1 as n`.execute(connections.get<any>()),
    );
    await settle();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]!.message.startsWith(`${FAILED}: Error: left out`)).toBe(true);
    expect(warnings[0]!.message).not.toContain('payload-marker-77');
  });

  describe.each(['throws', 'rejects'] as const)('a listener that %s', (failure) => {
    it('leaves a successful query its rows, and the later listener and the report their call', async () => {
      const warnings = collectWarnings();
      const unhandled = collectUnhandledRejections();
      const heard: QueryEvent[] = [];
      const marker = `listener-${failure}-success`;

      listen(failing[failure](marker));
      listen((query) => void heard.push(query));
      const messages = reported();
      const { rows } = await select();

      await settle();
      expect(rows.map(({ n }) => Number(n))).toEqual([1]);
      expect(heard).toHaveLength(1);
      expect(messages).toHaveLength(1);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]!.message.startsWith(`${FAILED}: Error: ${marker}`)).toBe(true);
      expect(warnings[0]!.name).toBe('MarmeonDiagnosticsWarning');
      expect(unhandled).toEqual([]);
    });

    it("leaves a failed query the database's error, and the later listener and the report their call", async () => {
      const warnings = collectWarnings();
      const unhandled = collectUnhandledRejections();
      const heard: QueryEvent[] = [];
      const marker = `listener-${failure}-failure`;

      listen(failing[failure](marker));
      listen((query) => void heard.push(query));
      const messages = reported();

      await expect(selectMissing()).rejects.toThrow(/listener_missing/);
      await settle();
      expect(heard).toHaveLength(1);
      expect(heard[0]!.error).toBeDefined();
      expect(messages).toHaveLength(1);
      expect(messages[0]!.error).toBeDefined();
      expect(warnings).toHaveLength(1);
      expect(unhandled).toEqual([]);
    });
  });

  it('that throws on the commit leaves the transaction resolved and its row written', async () => {
    const warnings = collectWarnings();

    listen((query) => {
      if (/^commit/i.test(query.sql)) throw new Error('listener-throws-on-commit');
    });
    await connections.transaction(async (trx) => {
      await sql`insert into listener_rows (id) values (1)`.execute(trx);
    });
    await settle();

    const { rows } = await sql<{ id: number }>`select id from listener_rows`.execute(connections.get<any>());

    expect(rows.map(({ id }) => Number(id))).toEqual([1]);
    expect(warnings).toHaveLength(1);
  });

  it('is warned about without the statement or its parameters', async () => {
    const warnings = collectWarnings();

    listen(() => {
      throw new Error('unrelated failure');
    });
    await sql`select ${'bound-marker-value'} as listener_marker_column`.execute(connections.get<any>());
    await settle();

    expect(warnings).toHaveLength(1);
    expect(warnings[0]!.message).toContain('unrelated failure');
    expect(warnings[0]!.message).not.toContain('bound-marker-value');
    expect(warnings[0]!.message).not.toContain('listener_marker_column');
  });

  it('is warned about with the credentials in its error masked', async () => {
    const warnings = collectWarnings();
    const password = ['listener', 'pass', 'word'].join('-');

    listen(() => {
      throw new Error(['postgres://app:', password, '@db/app'].join(''));
    });
    await select();
    await settle();

    expect(warnings).toHaveLength(1);
    expect(warnings[0]!.message).toContain('@db/app');
    expect(warnings[0]!.message).not.toContain(password);
  });

  it('is not awaited when it returns a thenable that is no promise', async () => {
    let calls = 0;

    listen(() => ({
      // oxlint-disable-next-line unicorn/no-thenable -- the test needs a thenable that is no promise
      then: () => void calls++,
    }));
    await select();
    await settle();

    expect(calls).toBe(0);
  });

  it('registered twice is called once per query, and one off removes it', async () => {
    let calls = 0;
    const listener = () => void calls++;
    const first = connections.onQuery(listener);

    onTestFinished(connections.onQuery(listener));
    await select();
    expect(calls).toBe(1);

    first();
    await select();
    expect(calls).toBe(1);
  });
});
