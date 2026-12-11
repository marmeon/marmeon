import { existsSync, readdirSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Cache, CacheServiceProvider, type Lock } from '@marmeon/cache';
import { createApplication, defineModule } from '@marmeon/core';
import { TestClock } from '@marmeon/core/testing';
import { Encrypter, EncryptionServiceProvider, generateKey } from '@marmeon/encryption';
import { cacheControl, Controller, HttpServiceProvider } from '@marmeon/http';
import type { HttpContext } from '@marmeon/router';
import { createHttpKernel } from '@marmeon/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { tempDir } from '../../../../scripts/test/temp-dir.js';
import { plainSessionCodec } from '../codec.ts';
import type { SessionConfig } from '../config.ts';
import { CsrfProtection } from '../csrf.ts';
import { SessionServiceProvider } from '../provider.ts';
import { Session } from '../session.ts';
import { sessionKey, SessionStore, type SessionWrite } from '../store.ts';
import { openRoutes } from '../test-helpers/open-routes.ts';
import { wrapped } from '../test-helpers/wrapped-store.ts';
import { FileSessionStore } from './file.ts';

/** `<operation>:<absolute path>` → the error code that operation throws for that path. */
const failing = vi.hoisted(() => new Map<string, string>());
/** A directory → the name `readdir` lists first there. */
const listedFirst = vi.hoisted(() => new Map<string, string>());
/** The same keys → how many calls pass before `failing` applies. */
const skipping = vi.hoisted(() => new Map<string, number>());

vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  const fail = (operation: string, path: unknown) => {
    const key = `${operation}:${String(path)}`;
    const skip = skipping.get(key) ?? 0;

    if (skip > 0) return void skipping.set(key, skip - 1); // let this many calls through first

    const code = failing.get(key);

    if (code) throw Object.assign(new Error(`${code}: injected, ${operation} '${String(path)}'`), { code });
  };

  return {
    ...fs,
    readFile: (async (path: Parameters<typeof fs.readFile>[0], ...rest: unknown[]) => {
      fail('readFile', path);

      return (fs.readFile as (...args: unknown[]) => unknown)(path, ...rest);
    }) as typeof fs.readFile,
    readdir: (async (path: Parameters<typeof fs.readdir>[0], ...rest: unknown[]) => {
      const names = (await (fs.readdir as (...args: unknown[]) => Promise<string[]>)(path, ...rest)).slice();
      const first = listedFirst.get(String(path));

      return first === undefined ? names : [first, ...names.filter((name) => name !== first)];
    }) as typeof fs.readdir,
    rm: (async (path: Parameters<typeof fs.rm>[0], ...rest: unknown[]) => {
      fail('rm', path);

      return (fs.rm as (...args: unknown[]) => unknown)(path, ...rest);
    }) as typeof fs.rm,
    rename: (async (from: Parameters<typeof fs.rename>[0], ...rest: unknown[]) => {
      fail('rename', from);

      return (fs.rename as (...args: unknown[]) => unknown)(from, ...rest);
    }) as typeof fs.rename,
    stat: (async (path: Parameters<typeof fs.stat>[0], ...rest: unknown[]) => {
      fail('stat', path);

      return (fs.stat as (...args: unknown[]) => unknown)(path, ...rest);
    }) as typeof fs.stat,
  };
});

afterEach(() => {
  failing.clear();
  skipping.clear();
  listedFirst.clear();
  vi.restoreAllMocks();
});

const NEW = { expectedVersion: undefined, lifetimeSeconds: 60 } satisfies SessionWrite;
const KEY = sessionKey('a'.repeat(43));
const config = { lifetimeMinutes: 1 } as SessionConfig;
const CODES = ['EACCES', 'EIO', 'EMFILE'] as const;

class VisitController extends Controller {
  readonly #session: Session;
  constructor(session: Session) {
    super();
    this.#session = session;
  }

  handle() {
    this.#session.put('visits', 1);

    return { ok: true };
  }
}

/** Answers with what an earlier request stored, so a test can tell the same session from a new one. */
class ReadController extends Controller {
  readonly #session: Session;
  constructor(session: Session) {
    super();
    this.#session = session;
  }

  handle() {
    return { visits: this.#session.get('visits') ?? null };
  }
}

class MarkController extends Controller {
  readonly #session: Session;
  constructor(session: Session) {
    super();
    this.#session = session;
  }

  handle(ctx: HttpContext) {
    this.#session.put('mark', 'written-by-the-route');
    ctx.cookies.set('bound_one', 'v');
    this.#session.bindCookie('bound_one', {});

    return { ok: true };
  }
}

const routes = openRoutes((Route) => {
  Route.get('/start', VisitController);
  Route.get('/again', ReadController);
  Route.middleware(cacheControl('public, s-maxage=600')).get('/cached', ReadController);
  Route.middleware(cacheControl('public, s-maxage=600')).get('/cached-blocked', ReadController).block({ lock: 5, wait: 0.05 });
  Route.post('/plain', MarkController);
  Route.post('/blocked', MarkController).block({ lock: 5, wait: 1 });
});

describe('the file session store reads only a missing file as "no session"', () => {
  describe.each(CODES)('a session file that cannot be read (%s)', (code) => {
    it('makes read() throw instead of answering undefined', async () => {
      const directory = tempDir('marmeon-session-read-errors-');
      const store = new FileSessionStore(directory, new TestClock());

      await store.write(KEY, '{"a":1}', NEW);
      failing.set(`readFile:${join(directory, KEY)}`, code);

      await expect(store.read(KEY)).rejects.toMatchObject({ code });
    });

    it('fails a request start instead of starting a new session', async () => {
      const directory = tempDir('marmeon-session-read-errors-');
      const files = new FileSessionStore(directory, new TestClock());
      const first = new Session(files, config, plainSessionCodec);

      await first.start();
      first.put('base', 1);
      await first.save();
      failing.set(`readFile:${join(directory, sessionKey(first.id))}`, code);

      await expect(new Session(files, config, plainSessionCodec).start(first.id)).rejects.toMatchObject({ code });
    });

    it('turns a write-back whose re-read cannot read into a failed outcome and leaves the competing record', async () => {
      vi.spyOn(Math, 'random').mockReturnValue(0);
      const directory = tempDir('marmeon-session-read-errors-');
      const files = new FileSessionStore(directory, new TestClock());
      const first = new Session(files, config, plainSessionCodec);

      await first.start();
      first.put('base', 1);
      await first.save();
      const slow = new Session(files, config, plainSessionCodec);

      await slow.start(first.id);
      const fast = new Session(files, config, plainSessionCodec);

      await fast.start(first.id);
      fast.put('fast', 1);
      expect(await fast.save()).toBe(true);
      failing.set(`readFile:${join(directory, sessionKey(first.id))}`, code);
      slow.put('slow', 1);
      const settled = await slow.settle();

      expect(settled).toMatchObject({ outcome: 'failed', error: { code } });
      failing.clear();
      const stored = (await files.read(sessionKey(first.id)))!;

      expect(stored.version).toBe(2);
      expect(stored.data).toContain('"fast"');
      expect(stored.data).not.toContain('"slow"');
    });
  });

  it('still reads no file as undefined', async () => {
    const store = new FileSessionStore(tempDir('marmeon-session-read-errors-'), new TestClock());

    expect(await store.read(KEY)).toBeUndefined();
  });

  it('throws when the second read, under the guard, cannot read a torn record', async () => {
    const directory = tempDir('marmeon-session-read-errors-');
    const store = new FileSessionStore(directory, new TestClock());

    await writeFile(join(directory, KEY), '{"expires":');
    skipping.set(`readFile:${join(directory, KEY)}`, 1);
    failing.set(`readFile:${join(directory, KEY)}`, 'EACCES');

    await expect(store.read(KEY)).rejects.toMatchObject({ code: 'EACCES' });
  });

  it('still starts a new session over a record broken for good', async () => {
    const directory = tempDir('marmeon-session-read-errors-');
    const store = new FileSessionStore(directory, new TestClock());

    await writeFile(join(directory, KEY), '{"expires":');

    expect(await store.read(KEY)).toBeUndefined();
  });
});

describe('a request whose session file cannot be read', () => {
  async function boot() {
    const directory = tempDir('marmeon-session-read-errors-');
    const real = new FileSessionStore(directory);
    let armed = false;
    const store = wrapped(real, {
      write: async (key, data, options) => {
        if (options.expectedVersion !== undefined && armed) {
          armed = false;
          // The competing request: it rewrites the session over its version, so the write below conflicts.
          const stored = (await real.read(key))!;

          await real.write(key, stored.data, { ...options, expectedVersion: stored.version });
          failing.set(`readFile:${join(directory, key)}`, 'EACCES');
        }

        return real.write(key, data, options);
      },
    });
    const booted = await createApplication(
      {
        root: import.meta.dirname,
        discover: false,
        providers: [EncryptionServiceProvider, HttpServiceProvider, SessionServiceProvider, CacheServiceProvider],
        modules: [defineModule({ name: 'read-errors', routes })],
      },
      {
        env: { NODE_ENV: 'test', APP_KEY: generateKey(), SESSION_DRIVER: 'memory', CACHE_DRIVER: 'memory' },
        override: (container) => {
          container.make(CsrfProtection).disable();
          container.instance(SessionStore, store);
        },
      },
    );
    const kernel = createHttpKernel(booted);
    const first = await kernel.request('/start', { headers: { accept: 'application/json' } });
    const sealed = decodeURIComponent(
      first.headers
        .getSetCookie()
        .find((header) => header.startsWith('marmeon_session='))!
        .split(';')[0]!
        .split('=')[1]!,
    );
    const id = await booted.container.make(Encrypter).decrypt(sealed, 'cookie:marmeon_session');
    const headers = { accept: 'application/json', cookie: `marmeon_session=${encodeURIComponent(sealed)}; bound_one=v` };

    return {
      kernel,
      headers,
      real,
      container: booted.container,
      directory,
      key: sessionKey(id),
      file: join(directory, sessionKey(id)),
      arm: () => (armed = true),
      shutdown: () => booted.shutdown(),
    };
  }

  const sessionCookies = (response: Response) =>
    response.headers.getSetCookie().filter((header) => header.startsWith('marmeon_session='));

  it('answers 500 at the start without replacing the session cookie, and the session is still there once the file reads', async () => {
    const { kernel, headers, real, key, file, directory, shutdown } = await boot();

    try {
      failing.set(`readFile:${file}`, 'EACCES');
      const response = await kernel.request('/again', { headers });

      expect(response.status).toBe(500);
      expect(sessionCookies(response)).toEqual([]);
      expect(response.headers.get('cache-control') ?? '(none)').toMatch(/private/);
      failing.clear();
      expect((await real.read(key))!.data).toContain('"visits":1');
      const next = await kernel.request('/again', { headers });

      expect(next.status).toBe(200);
      expect(await next.json()).toEqual({ visits: 1 }); // the same session, not a new one
      expect(readdirSync(directory).filter((name) => /^[0-9a-f]{64}$/.test(name))).toEqual([key]);
    } finally {
      await shutdown();
    }
  });

  it('keeps the 500 of a route a shared cache may store private, when the request brought a session cookie', async () => {
    const { kernel, headers, file, shutdown } = await boot();

    try {
      failing.set(`readFile:${file}`, 'EACCES');
      const response = await kernel.request('/cached', { headers });

      expect(response.status).toBe(500);
      expect(response.headers.get('cache-control') ?? '(none)').toMatch(/private/);
      expect(response.headers.get('cache-control')).not.toMatch(/s-maxage/);
    } finally {
      await shutdown();
    }
  });

  describe('a route that block()s and is cached publicly', () => {
    it('answers 423 private when the session is busy', async () => {
      const { kernel, headers, key, container, shutdown } = await boot();

      try {
        await container.make(Cache).lock(`session:${key}`, 5).get(); // another request holds the session
        const response = await kernel.request('/cached-blocked', { headers });

        expect(response.status).toBe(423);
        expect(response.headers.get('cache-control') ?? '(none)').toMatch(/private/);
      } finally {
        await shutdown();
      }
    });

    it('answers 500 private when the session is busy and cannot be read', async () => {
      const { kernel, headers, key, file, container, shutdown } = await boot();

      try {
        await container.make(Cache).lock(`session:${key}`, 5).get();
        failing.set(`readFile:${file}`, 'EACCES');
        const response = await kernel.request('/cached-blocked', { headers });

        expect(response.status).toBe(500);
        expect(response.headers.get('cache-control') ?? '(none)').toMatch(/private/);
      } finally {
        await shutdown();
      }
    });

    it('answers 500 private when the lock store fails before the session is read', async () => {
      const { kernel, headers, container, shutdown } = await boot();

      try {
        vi.spyOn(container.make(Cache), 'lock').mockReturnValue({
          get: async () => {
            throw Object.assign(new Error('ECONNREFUSED: injected, lock'), { code: 'ECONNREFUSED' });
          },
        } as unknown as Lock);
        const response = await kernel.request('/cached-blocked', { headers });

        expect(response.status).toBe(500);
        expect(response.headers.get('cache-control') ?? '(none)').toMatch(/private/);
      } finally {
        await shutdown();
      }
    });
  });

  it.each(['/plain', '/blocked'])(
    'answers 500 on %s when the write-back cannot re-read, and keeps the competing record',
    async (path) => {
      vi.spyOn(Math, 'random').mockReturnValue(0);
      const { kernel, headers, real, key, arm, shutdown } = await boot();

      try {
        const before = (await real.read(key))!;

        arm();
        const response = await kernel.request(path, { method: 'POST', headers });

        expect(response.status).toBe(500);
        expect(sessionCookies(response)).toEqual([]);
        expect(
          response.headers.getSetCookie().filter((header) => header.startsWith('bound_one=') && /Max-Age=0/i.test(header)),
        ).toHaveLength(1);
        expect(response.headers.get('cache-control') ?? '(none)').toMatch(/private/);
        failing.clear();
        const stored = (await real.read(key))!;

        expect(stored.version).toBe(before.version + 1);
        expect(stored.data).not.toContain('written-by-the-route');
      } finally {
        await shutdown();
      }
    },
  );
});

describe('FileSessionStore.gc', () => {
  it('fails when a session file cannot be inspected, instead of counting it as removed', async () => {
    const directory = tempDir('marmeon-session-read-errors-');
    const store = new FileSessionStore(directory, new TestClock());

    await store.write(KEY, '{"a":1}', NEW);
    failing.set(`stat:${join(directory, KEY)}`, 'EIO');

    await expect(store.gc(60)).rejects.toMatchObject({ code: 'EIO' });
  });

  it('deletes the other expired files before it fails on one it cannot delete', async () => {
    const directory = tempDir('marmeon-session-read-errors-');
    const clock = new TestClock();
    const store = new FileSessionStore(directory, clock);
    const other = sessionKey('b'.repeat(43));

    await store.write(KEY, '{"a":1}', NEW);
    await store.write(other, '{"b":1}', NEW);
    clock.travel({ seconds: 120 });
    const first = KEY;
    const second = other;

    listedFirst.set(directory, first); // the failing file comes first, so a run that stops at it leaves the other behind
    failing.set(`rename:${join(directory, first)}`, 'EPERM'); // an expired session goes by `hold.remove()`, a move under its guard

    await expect(store.gc(60)).rejects.toMatchObject({ code: 'EPERM' });
    expect(await store.read(second)).toBeUndefined();
    expect(existsSync(join(directory, second))).toBe(false);
    expect(existsSync(join(directory, first))).toBe(true);
  });

  it('skips a file that vanished meanwhile (ENOENT)', async () => {
    const directory = tempDir('marmeon-session-read-errors-');
    const store = new FileSessionStore(directory, new TestClock());

    await store.write(KEY, '{"a":1}', NEW);
    failing.set(`stat:${join(directory, KEY)}`, 'ENOENT');

    expect(await store.gc(60)).toBe(0);
  });
});
