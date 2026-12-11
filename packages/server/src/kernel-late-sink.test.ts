import { createApplication, defineModule, ErrorReports, Logger } from '@marmeon/core';
import { EncryptionServiceProvider, generateKey } from '@marmeon/encryption';
import { AfterResponse, DefaultExceptionHandler, ExceptionHandler, HttpServiceProvider, type HttpContext } from '@marmeon/http';
import type { Next } from '@marmeon/router';
import { describe, expect, it } from 'vitest';
import { createHttpKernel } from './kernel.ts';
import { collectUnhandledRejections, failingLogger, settle, SINK_FAILURES } from './test-helpers/failing-logger.ts';
import { openRoutes } from './test-helpers/open-routes.ts';

const ran: string[] = [];

/** An exception handler from before reporters: it has a `report()`, which is not called any more. */
class OldHandler extends DefaultExceptionHandler {
  report(): void {}
}

class Terminating {
  handle(_ctx: HttpContext, next: Next<{}>) {
    return next();
  }

  terminate(ctx: HttpContext): void {
    if (new URL(ctx.request.url).pathname === '/terminate') throw new Error('a terminate hook refused');
  }
}
class Deferring {
  readonly #after: AfterResponse;
  constructor(after: AfterResponse) {
    this.#after = after;
  }

  handle() {
    this.#after.defer(() => {
      throw new Error('the first deferred work refused');
    });
    this.#after.defer(() => void ran.push('second'));

    return 'accepted';
  }
}

/** The reporters, as a recording stand-in; `fails` makes giving an error to them throw. */
function reporters(fails: boolean) {
  const reported: unknown[] = [];
  const stand = {
    report(error: unknown) {
      reported.push(error);
      if (fails) throw new Error('the reporters refused');
    },
    async flush() {},
  };

  return { reported, stand: stand as unknown as ErrorReports };
}

async function boot(failure: (typeof SINK_FAILURES)[number], fails = false, old = false) {
  const logger = failingLogger(failure);
  const { reported, stand } = reporters(fails);

  ran.length = 0;
  const application = await createApplication(
    {
      root: import.meta.dirname,
      discover: false,
      providers: [EncryptionServiceProvider, HttpServiceProvider],
      middleware: { global: [Terminating] },
      modules: [
        defineModule({
          name: 'late',
          routes: openRoutes((Route) => {
            Route.get('/defer', Deferring);
            Route.get('/terminate', () => 'accepted');
            Route.get('/boom', () => {
              throw new Error('the route refused');
            });
          }),
        }),
      ],
    },
    {
      env: { APP_KEY: generateKey() },
      override: (container) => {
        container.instance(Logger, logger);
        container.instance(ErrorReports, stand);
        if (old) container.singleton(ExceptionHandler, OldHandler);
      },
    },
  );

  return { application, kernel: createHttpKernel(application), logger, reported };
}

describe.each(SINK_FAILURES)('a log sink that %s on the line of late work', (failure) => {
  it('does not stop the deferred work after the one that failed, nor settle(), and the failure reaches the reporters', async () => {
    const rejections = collectUnhandledRejections();
    const { application, kernel, logger, reported } = await boot(failure);

    try {
      expect((await kernel.request('/defer')).status).toBe(200);
      await kernel.settle();
      await settle();
      expect(logger.calls.error).toEqual(['Deferred work failed']);
      expect(ran).toEqual(['second']);
      expect(reported).toHaveLength(1);
      expect(rejections).toEqual([]);
    } finally {
      await application.shutdown();
    }
  });

  it('does not make settle() reject when a terminate hook failed, and the failure reaches the reporters', async () => {
    const rejections = collectUnhandledRejections();
    const { application, kernel, logger, reported } = await boot(failure);

    try {
      expect((await kernel.request('/terminate')).status).toBe(200);
      await kernel.settle();
      await settle();
      expect(logger.calls.error).toEqual(['A terminate hook failed']);
      expect(reported).toHaveLength(1);
      expect(rejections).toEqual([]);
    } finally {
      await application.shutdown();
    }
  });

  it('keeps the answer and settle() when the reporters throw after the late work failed', async () => {
    const rejections = collectUnhandledRejections();
    const { application, kernel, logger } = await boot(failure, true);

    try {
      expect((await kernel.request('/defer')).status).toBe(200);
      await kernel.settle();
      await settle();
      expect(ran).toEqual(['second']);
      expect(logger.calls.warn).toEqual(['Reporting an error failed']);
      expect(rejections).toEqual([]);
    } finally {
      await application.shutdown();
    }
  });

  it('keeps the 500 answer when the reporters throw after a request failed', async () => {
    const rejections = collectUnhandledRejections();
    const { application, kernel, logger } = await boot(failure, true);

    try {
      expect((await kernel.request('/boom')).status).toBe(500);
      await kernel.settle();
      await settle();
      expect(logger.calls.warn).toEqual(['Reporting an error failed']);
      expect(rejections).toEqual([]);
    } finally {
      await application.shutdown();
    }
  });
});

describe.each(SINK_FAILURES)('a log sink that %s on a warning in the error path of a request', (failure) => {
  it('does not change the 500 answer when the exception handler still has a report() method; a sink that threw is asked again, one that rejected is not', async () => {
    const rejections = collectUnhandledRejections();
    const { application, kernel, logger } = await boot(failure, false, true);

    try {
      expect((await kernel.request('/boom')).status).toBe(500);
      expect((await kernel.request('/boom')).status).toBe(500);
      await kernel.settle();
      await settle();
      expect(logger.calls.warn.filter((line) => line.includes('The ExceptionHandler has a report() method'))).toHaveLength(
        failure === 'throws' ? 2 : 1,
      );
      expect(rejections).toEqual([]);
    } finally {
      await application.shutdown();
    }
  });
});
