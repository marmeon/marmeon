import {
  ConsoleLogger,
  createApplication,
  defineModule,
  Logger,
  redactText,
  type Container,
  type ErrorReport,
  type ErrorReporter,
} from '@marmeon/core';
import { EncryptionServiceProvider, generateKey } from '@marmeon/encryption';
import { ExceptionHandler, HttpServiceProvider, RedirectResult } from '@marmeon/http';
import { createHttpKernel } from '@marmeon/server';
import { beforeEach, describe, expect, it } from 'vitest';
import { everyone, defineRoutes, Router } from '@marmeon/router';
import { plainSessionCodec } from './codec.ts';
import type { SessionConfig } from './config.ts';
import { SessionServiceProvider } from './provider.ts';
import { Session } from './session.ts';
import { MemorySessionStore } from './stores/memory.ts';
import { openRoutes } from './test-helpers/open-routes.ts';

const config = { lifetimeMinutes: 120 } as SessionConfig;
const reports: ErrorReport[] = [];
const seen: unknown[] = [];
const logged: unknown[] = [];

class Collecting implements ErrorReporter {
  async report(report: ErrorReport): Promise<void> {
    reports.push(report);
  }

  async flush(): Promise<void> {}
}
class ReportingProvider {
  static errorReporters = [Collecting];
}
class RecordingLogger extends ConsoleLogger {
  override error(message: string, context?: Record<string, unknown>): void {
    if (message === 'Rendering the error response failed') logged.push(context?.exception);
  }

  override child(): Logger {
    return this;
  }
}
class LoggingProvider {
  register(container: Container) {
    container.singleton(Logger, () => new RecordingLogger());
  }
}

const apiRoutes = openRoutes((Route) => {
  Route.post('/reset/:token', () => new RedirectResult('/').with('status', 'Sent.')).name('password.reset');
  Route.post('/boom/:token', () => {
    throw new Error('boom');
  }).name('password.boom');
});

const MESSAGE =
  'redirect().with() needs a session, and the route POST /api/reset/:token (password.reset) runs without one: StartSession is not among its middleware. Put the route in the web group (an API route has none), or add StartSession to its group.';

async function boot(render: (error: unknown) => unknown) {
  const application = await createApplication(
    {
      root: import.meta.dirname,
      discover: false,
      providers: [EncryptionServiceProvider, HttpServiceProvider, SessionServiceProvider, ReportingProvider, LoggingProvider],
      modules: [defineModule({ name: 'reset', apiRoutes })],
    },
    {
      env: { APP_KEY: generateKey(), SESSION_DRIVER: 'memory' },
      override: (container) => {
        container.instance(ExceptionHandler, { render } as never);
      },
    },
  );

  return { kernel: createHttpKernel(application) };
}

// A token no pattern of the redactor knows: only the declared route keeps it out of the message.
const token = ['ada', 'reset', '7f3k9q'].join('-');

beforeEach(() => {
  reports.length = 0;
  seen.length = 0;
  logged.length = 0;
});

describe('the error of a redirect on a route without a session', () => {
  it('names the declared route, never the path with the token — in the error, its stack and the report', async () => {
    expect(redactText(`/api/reset/${token}`)).toContain(token);
    const { kernel } = await boot((error) => {
      seen.push(error);

      return new Response(null, { status: 500 });
    });
    const response = await kernel.request(`/api/reset/${token}`, { method: 'POST' });

    await kernel.settle();
    expect(response.status).toBe(500);
    const error = seen[0] as Error;

    expect(error).toBeInstanceOf(Error);
    expect(error.message).toBe(MESSAGE);
    expect(error.message).not.toContain(token);
    expect(error.stack).not.toContain(token);
    expect(reports[0]?.error.message).not.toContain(token);
  });

  it('names the route too when the error page of a failed request is a redirect that fails', async () => {
    const { kernel } = await boot(() => new RedirectResult('/').with('status', 'x'));

    await kernel.request(`/api/boom/${token}`, { method: 'POST' });
    const line = String(logged[0]);

    expect(line).toContain('and the route POST /api/boom/:token (password.boom) runs without one');
    expect(line).not.toContain(token);
  });

  it('names only the method for a request that matched no route — never its path', async () => {
    const outside = ['hopper', 'gone', 'w5n8r6'].join('-');
    const { kernel } = await boot(() => new RedirectResult('/').with('status', 'x'));

    await kernel.request(`/nowhere/${outside}`, { method: 'POST' });
    expect(logged).toEqual([
      'Error: redirect().with() needs a session, and this POST request outside any route runs without one: no global middleware starts a session. Add StartSession to the global middleware, or answer without flash data.',
    ]);
  });

  it('names the route a generated address stands for, with the pattern it was declared with', () => {
    const router = new Router().load(
      defineRoutes((Root) => {
        void Root.authorize(everyone)
          .localized()
          .post('/invite/:token', () => null)
          .name('invite');
      }),
    );
    const source = router.routes.find((route) => route.localized)!;
    // The address without a locale the router generates for it: its own path is the request's, the declared one is the source's.
    const variant = { methods: source.methods, path: '/invite/:token', routeName: undefined, generatedFrom: source };
    const flasher = new Session(new MemorySessionStore(), config, plainSessionCodec);
    const request = new Request(`http://app.test/de/invite/${token}`, { method: 'POST' });
    const fail = () =>
      new RedirectResult('/').with('status', 'x').toResponse(request, { routes: router, flasher, route: variant });

    expect(fail).toThrow('and the route POST /:locale/invite/:token (invite) runs without one');
  });
});
