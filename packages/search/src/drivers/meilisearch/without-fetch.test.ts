import { createApplication, defineModule } from '@marmeon/core';
import { DatabaseServiceProvider } from '@marmeon/database';
import { QueueServiceProvider } from '@marmeon/queue';
import { describe, expect, it, vi } from 'vitest';
import { workspaceTempDir } from '../../../../../scripts/test/temp-dir.js';
import { SearchSetupError } from '../../errors.ts';
import { SearchServiceProvider } from '../../provider.ts';
import { SearchIndex } from '../../search-index.ts';

// A file of its own: vi.mock replaces importFetch for every import in the file. importFetch itself (undefined only for a missing
// @marmeon/fetch) is proven in client.test.ts; this file proves what the driver does with that answer.
vi.mock('./client.ts', async (original) => ({
  ...(await original<typeof import('./client.ts')>()),
  importFetch: async () => undefined,
}));

class PageIndex extends SearchIndex<{ id: number; title: string }> {
  static readonly index = 'pages';
  static readonly key = 'id';
  static readonly fields = { title: 'highest' } as const;
  source(): never {
    throw new Error('not used');
  }

  toDocument(row: { title: string }) {
    return { fields: { title: row.title } };
  }
}

describe('the meilisearch driver without @marmeon/fetch installed', () => {
  it('stops the start with Q9 and names marmeon add fetch', async () => {
    const env = {
      LOG_LEVEL: 'silent',
      NODE_ENV: 'test',
      DB_MANAGED: 'false',
      DB_DRIVER: 'sqlite',
      DB_DATABASE: ':memory:',
      QUEUE_DRIVER: 'sync',
      QUEUE_FAILED_DRIVER: 'null',
      SEARCH_DRIVER: 'meilisearch',
      SEARCH_MEILISEARCH_URL: 'http://10.0.0.5:7700',
      SEARCH_MEILISEARCH_API_KEY: 'local-test-key',
    };
    const started = createApplication(
      {
        root: workspaceTempDir('marmeon-search-meili-nofetch-'),
        discover: false,
        providers: [DatabaseServiceProvider, QueueServiceProvider, SearchServiceProvider],
        modules: [defineModule({ name: 'pages', searchIndexes: [PageIndex] })],
      },
      { env },
    );
    const error = (await started.then(
      async (app) => {
        await app.shutdown();

        return undefined;
      },
      (caught: unknown) => caught,
    )) as Error | undefined;

    expect(error).toBeInstanceOf(SearchSetupError);
    expect(error?.message).toBe(
      '[marmeon:Q9] SEARCH_DRIVER=meilisearch talks to Meilisearch through @marmeon/fetch (add it to the app: marmeon add fetch; if the app does not boot yet: pnpm add -E @marmeon/fetch@<version of your app>).',
    );
  });
});
