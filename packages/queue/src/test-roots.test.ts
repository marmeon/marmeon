import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CacheServiceProvider } from '@marmeon/cache';
import { createApplication, Logger } from '@marmeon/core';
import { Connections, DatabaseServiceProvider } from '@marmeon/database';
import { EncryptionServiceProvider } from '@marmeon/encryption';
import * as v from 'valibot';
import { describe, expect, it } from 'vitest';
import { migrate, silent } from './__fixtures__/targets.ts';
import { Queue, QueueServiceProvider } from './index.ts';
import { tempDir } from '../../../scripts/test/temp-dir.js';

// The path is assembled so this file never contains the quoted literal it forbids in the others.
const SHARED = `/${'tmp'}`;
/**
 * A quoted string that is the system's shared temporary directory (or its namesake directly below `/var`) or a path inside either: a `root:` value, a `?? fallback` or an
 * argument. A fixed path there is worse than the directory itself, since another user can create it first or make it a symlink.
 */
const SHARED_LITERAL = new RegExp(`(['"\`])(?:/var)?${SHARED}(?:/[^'"\`]*)?\\1`);

const SRC = fileURLToPath(new URL('.', import.meta.url));

function* sources(dir: string): Generator<string> {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);

    if (entry.isDirectory()) yield* sources(path);
    else if (entry.name.endsWith('.test.ts') || (entry.name.endsWith('.ts') && path.split('/').includes('__fixtures__')))
      yield path;
  }
}

/** `file:line` of every line that names the shared directory as a quoted string. */
function offenders(file: string, text: string): string[] {
  return text.split('\n').flatMap((line, index) => (SHARED_LITERAL.test(line) ? [`${file}:${index + 1}`] : []));
}

describe('the roots of the queue tests', () => {
  it('names the forms that wrote locks and files under the shared directory', () => {
    const quoted = (text: string) => offenders('sample', text).length;

    expect(quoted(`root: '${SHARED}',`)).toBe(1);
    expect(quoted(`root: "${SHARED}",`)).toBe(1);
    expect(quoted(`root: options.root ?? '${SHARED}',`)).toBe(1);
    expect(quoted(`input('${SHARED}', [], {})`)).toBe(1);
    expect(quoted(`root: \`${SHARED}\``)).toBe(1);
    expect(quoted(`root: tempDir('marmeon-queue-x-')`)).toBe(0);
    expect(quoted(`'${SHARED}/'`)).toBe(1);
    expect(quoted(`'${SHARED}/other'`)).toBe(1);
    expect(quoted(`'${SHARED}/marmeon-queue-app'`)).toBe(1);
    expect(quoted(`'/var${SHARED}'`)).toBe(1);
    expect(quoted(`"${SHARED}/x"`)).toBe(1);
    expect(quoted(`'${SHARED}foo'`)).toBe(0);
    expect(quoted(`'/srv${SHARED}'`)).toBe(0);
  });

  it('keeps every test file and fixture of the package off the shared directory', () => {
    const files = [...sources(SRC)];

    expect(files.length).toBeGreaterThan(20);
    const found = files.flatMap((file) => offenders(file.slice(SRC.length), readFileSync(file, 'utf8')));

    expect(found).toEqual([]);
  });

  class PingJob {
    static readonly job = 'test-roots.ping';
    static readonly schema = v.object({});
    handle(): void {}
  }

  it("keeps the lock of a unique job under the app's root, not under the shared directory", async () => {
    const root = tempDir('marmeon-queue-test-roots-');

    await using app = await createApplication(
      {
        root,
        discover: false,
        providers: [DatabaseServiceProvider, EncryptionServiceProvider, CacheServiceProvider, QueueServiceProvider],
        modules: [{ name: 'test', jobs: [PingJob] }],
      },
      {
        env: {
          DB_MANAGED: 'false',
          DB_DRIVER: 'sqlite',
          DB_DATABASE: ':memory:',
          APP_KEY: 'base64:J1THMmM0weaSNoc1xHnSWExHWTxE/5A9NwgE4YJajvY=',
          NODE_ENV: 'test',
          QUEUE_DRIVER: 'database',
          CACHE_DRIVER: 'file',
        },
        override: (container) => container.instance(Logger, silent),
      },
    );
    await migrate(app.container.make(Connections));

    // The lock file holds the id of the job that took it, which is how this test finds it among the app's own files.
    const uuid = await app.container.make(Queue).dispatch(PingJob, {}, { unique: `roots-${crypto.randomUUID()}` });

    expect(uuid).toEqual(expect.any(String));

    const own = join(root, 'storage/framework/cache/locks');
    const name = readdirSync(own).find((entry) => readFileSync(join(own, entry), 'utf8').includes(uuid!));

    expect(name).toBeDefined();

    // The file store names a lock by the hash of its key, and the key carries a random id: the same name in the shared directory could
    // only come from this app. Only the name is looked up there, never the content of another user's files.
    const shared = join(SHARED, 'storage/framework/cache/locks');

    expect(existsSync(join(shared, name!))).toBe(false);
  });
});
