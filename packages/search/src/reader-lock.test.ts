import { Database } from '@marmeon/database';
import type { Connections } from '@marmeon/database';
import type { Resolver } from '@marmeon/core';
import { describe, expect, it } from 'vitest';
import { SearchIndexes } from './registry.ts';
import { IndexReader, lockStyle } from './search.ts';
import { SearchIndex, type SearchDocument } from './search-index.ts';

interface PageRow {
  id: number;
  title: string;
}

/** The clauses a select of `source()` was given, in order; `locking` says whether the stub has the lock methods. */
function stubSelect(log: string[], locking: 'both' | 'forUpdate' | 'none') {
  const select: Record<string, unknown> = {
    where: (column: string, operator: string, value: unknown) => (
      log.push(`where ${column} ${operator} ${JSON.stringify(value)}`),
      select
    ),
    execute: async () => {
      log.push('execute');

      return [{ id: 1, title: 'One' }];
    },
  };

  if (locking !== 'none') {
    select.forUpdate = () => {
      log.push('forUpdate');

      return locking === 'both' ? select : { execute: select.execute };
    };
  }

  if (locking === 'both') select.noWait = () => (log.push('noWait'), select);

  return select;
}

function readerOf(locking: 'both' | 'forUpdate' | 'none') {
  const log: string[] = [];

  class PageIndex extends SearchIndex<PageRow> {
    static readonly index = 'pages';
    static readonly key = 'id';
    static readonly fields = { title: 'highest' } as const;
    source() {
      return stubSelect(log, locking) as never;
    }

    toDocument(row: PageRow): SearchDocument<typeof PageIndex> {
      return { fields: { title: row.title } };
    }
  }
  const registry = new SearchIndexes().add([PageIndex], 'test');
  const container = {
    make: ((key: unknown) => (key === Database ? {} : new (key as new () => unknown)())) as Resolver['make'],
  } as Resolver;

  return { reader: new IndexReader(registry, container), PageIndex, log };
}

describe('IndexReader.read with lock', () => {
  it('locks each key by its own equality statement with for update and nowait, in the order of the keys, and reads no list of keys', async () => {
    const { reader, PageIndex, log } = readerOf('both');

    await reader.read(PageIndex, [1, 2], { lock: true });
    expect(log).toEqual(['where id = 1', 'forUpdate', 'noWait', 'execute', 'where id = 2', 'forUpdate', 'noWait', 'execute']);
  });

  it('never asks for a lock without lock', async () => {
    const { reader, PageIndex, log } = readerOf('none');

    await reader.read(PageIndex, [1, 2]);
    expect(log).toEqual(['where id in [1,2]', 'execute']);
  });

  it.each([['none'], ['forUpdate']] as const)(
    'refuses a source whose select cannot lock (%s) with a TypeError and reads nothing',
    async (locking) => {
      const { reader, PageIndex, log } = readerOf(locking);

      await expect(reader.read(PageIndex, [1], { lock: true })).rejects.toThrow(
        'PageIndex.source() returns a select that cannot lock its rows (forUpdate() or noWait() is missing), which a rebuild on MySQL needs: return a select of the query chain from the Database it receives, and do not add forUpdate() or noWait() yourself, the rebuild adds them.',
      );
      expect(log).not.toContain('execute');
    },
  );
});

describe('lockStyle', () => {
  const on = (driver: string) => ({ options: () => ({ driver }) }) as unknown as Connections;

  it('says how each driver keeps two writes of a document apart, and refuses one it does not know', () => {
    expect(lockStyle(on('pgsql'))).toBe('slots');
    expect(lockStyle(on('mysql'))).toBe('rows');
    // SQLite: transactions begin immediate, so one writer runs at a time and nothing is locked.
    expect(lockStyle(on('sqlite'))).toBe('none');
    expect(() => lockStyle(on('oracle'))).toThrow('"oracle"');
  });
});
