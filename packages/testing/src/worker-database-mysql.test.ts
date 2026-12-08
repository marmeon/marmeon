import { resolveConfig } from '@marmeon/core';
import { DatabaseConfig } from '@marmeon/database/internal';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { workerDatabase as workerOf } from './database.ts';

// The name of a MySQL worker database, read from the real configuration of an app on DB_DRIVER=mysql (no server is needed).
const named = { url: 'mysql://u:p@localhost:3306/shop' };
const workerDatabase = (root: string, env: Record<string, string | undefined>) =>
  workerOf(root, { DB_DRIVER: 'mysql', DB_URL: named.url, ...env });

describe('workerDatabase() on MySQL', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    named.url = 'mysql://u:p@localhost:3306/shop';
  });
  const nameOf = (url: string) => decodeURIComponent(new URL(url).pathname.slice(1));

  it('names the database after the configured one, with _test_, the tag, the root’s hash and the worker process, and points the app at it', async () => {
    vi.stubEnv('MARMEON_TEST_DATABASE_TAG', 'abcd1234');
    const worker = await workerDatabase('/some/app', {});

    expect(nameOf(worker.key)).toMatch(/^shop_test_abcd1234_[0-9a-z]+_\d+_\d+$/);
    expect(worker.env).toEqual({ DB_DRIVER: 'mysql', DB_URL: worker.key });
    expect(worker.adminUrl).toBe('mysql://u:p@localhost:3306/shop');
  });

  it('gives the app an environment that the real DatabaseConfig reads back as the worker database on MySQL', async () => {
    const worker = await workerDatabase('/some/app', { DB_DATABASE: 'ignored', DB_POOL_MAX: '3' });
    const resolved = (await resolveConfig([DatabaseConfig], { ...worker.env, DB_POOL_MAX: '3' })).get(DatabaseConfig);

    expect(resolved).toMatchObject({ default: { driver: 'mysql', url: worker.key, poolMax: 3 } });
  });

  it('keeps the name within 64 characters, whatever the database is called and however long the ids', async () => {
    named.url = `mysql://u:p@localhost:3306/${'long'.repeat(30)}`;
    const original = process.pid;

    Object.defineProperty(process, 'pid', { value: 4194304, configurable: true });
    try {
      const name = nameOf((await workerDatabase('/some/app', {})).key);

      expect([...name].length).toBeLessThanOrEqual(64);
      expect(name).toMatch(/_4194304_\d+$/);
    } finally {
      Object.defineProperty(process, 'pid', { value: original, configurable: true });
    }
  });

  it('accepts a name of exactly 64 characters and refuses one of 65, with the tag message', async () => {
    // One character of base: a longer one gives way to the tag, and the name would not grow with it.
    named.url = 'mysql://u:p@localhost:3306/s';
    vi.stubEnv('MARMEON_TEST_DATABASE_TAG', 'x');
    const short = nameOf((await workerDatabase('/some/app', {})).key);
    const tagFor = (length: number) => 'x'.repeat(1 + length - short.length);

    vi.stubEnv('MARMEON_TEST_DATABASE_TAG', tagFor(64));
    const name = nameOf((await workerDatabase('/some/app', {})).key);

    expect([...name]).toHaveLength(64);
    vi.stubEnv('MARMEON_TEST_DATABASE_TAG', tagFor(65));
    await expect(workerDatabase('/some/app', {})).rejects.toThrow(
      'longer than the 64 characters MySQL allows: shorten MARMEON_TEST_DATABASE_TAG',
    );
  });

  it('counts characters, not bytes: a name over 64 bytes within 64 characters is accepted and read back whole', async () => {
    named.url = `mysql://u:p@localhost:3306/${encodeURIComponent('é'.repeat(40))}`;
    const name = nameOf((await workerDatabase('/some/app', {})).key);

    expect(Buffer.byteLength(name)).toBeGreaterThan(64);
    expect([...name].length).toBeLessThanOrEqual(64);
    expect(name).toMatch(/^é+_test_/u);
  });

  it('refuses a name that cannot fit rather than let MySQL refuse it', async () => {
    vi.stubEnv('MARMEON_TEST_DATABASE_TAG', 'x'.repeat(60));
    await expect(workerDatabase('/some/app', {})).rejects.toThrow(
      'longer than the 64 characters MySQL allows: shorten MARMEON_TEST_DATABASE_TAG',
    );
  });

  it('reads the name back as the driver does: an escaped "#" survives, a "%" it would read as another name is refused', async () => {
    named.url = 'mysql://u:p@localhost:3306/a%23b';
    expect(nameOf((await workerDatabase('/some/app', {})).key)).toMatch(/^a#b_test_/);
    named.url = 'mysql://u:p@localhost:3306/a%25b';
    await expect(workerDatabase('/some/app', {})).rejects.toThrow('does not survive being written into the URL');
  });
});
