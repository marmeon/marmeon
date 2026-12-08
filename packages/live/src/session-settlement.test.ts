import { createApplication, defineModule, type Container } from '@marmeon/core';
import { Encrypter, EncryptionServiceProvider, generateKey } from '@marmeon/encryption';
import { Controller, HttpServiceProvider } from '@marmeon/http';
import { createHttpKernel, ServerServiceProvider } from '@marmeon/server';
import { Session, SessionServiceProvider, SessionStore } from '@marmeon/session';
import { sessionScope } from '@marmeon/session/internal';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { LiveBackend, MemoryLiveBackend } from './backend.ts';
import { LiveServiceProvider } from './index.ts';
import { openRoutes } from './test-helpers/open-routes.ts';

/** A backend that remembers which scopes it was told to end. */
class RecordingBackend extends MemoryLiveBackend {
  readonly ended: string[] = [];
  override async end(scope: string): Promise<void> {
    this.ended.push(scope);

    return super.end(scope);
  }
}

class KeepController extends Controller {
  readonly #session: Session;
  constructor(session: Session) {
    super();
    this.#session = session;
  }

  handle() {
    this.#session.put('visits' as never, 1 as never);

    return { ok: true };
  }
}

class LeaveController extends Controller {
  readonly #session: Session;
  constructor(session: Session) {
    super();
    this.#session = session;
  }

  handle() {
    this.#session.invalidate();

    return { ok: true };
  }
}

describe('a sign-out whose session cannot be saved', () => {
  it('still ends the streams of the old session, and answers 500', async () => {
    const backend = new RecordingBackend();
    const application = await createApplication(
      {
        root: import.meta.dirname,
        discover: false,
        providers: [
          EncryptionServiceProvider,
          HttpServiceProvider,
          SessionServiceProvider,
          ServerServiceProvider,
          LiveServiceProvider,
        ],
        modules: [
          defineModule({
            name: 'board',
            routes: openRoutes((Route) => {
              Route.get('/keep', KeepController);
              Route.post('/leave', LeaveController);
            }),
          }),
        ],
      },
      {
        env: { APP_KEY: generateKey(), SESSION_DRIVER: 'memory', NODE_ENV: 'test' },
        override: (container: Container) => container.instance(LiveBackend, backend),
      },
    );

    onTestFinished(() => application.shutdown());
    const kernel = createHttpKernel(application);
    const first = await kernel.request('/keep', { headers: { accept: 'application/json' } });
    const sealed = decodeURIComponent(
      first.headers
        .getSetCookie()
        .find((header) => header.startsWith('marmeon_session='))!
        .split(';')[0]!
        .split('=')[1]!,
    );
    const id = await application.container.make(Encrypter).decrypt(sealed, 'cookie:marmeon_session');
    const write = vi.spyOn(application.container.make(SessionStore), 'write').mockRejectedValue(new Error('store down'));

    try {
      const left = await kernel.request('/leave', {
        method: 'POST',
        headers: {
          accept: 'application/json',
          'sec-fetch-site': 'same-origin',
          cookie: `marmeon_session=${encodeURIComponent(sealed)}`,
        },
      });

      expect(left.status).toBe(500);
    } finally {
      write.mockRestore();
    }

    expect(backend.ended).toEqual([sessionScope(id)]);
  }, 20_000);
});
