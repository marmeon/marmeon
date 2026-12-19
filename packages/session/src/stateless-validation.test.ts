import { createApplication, defineModule, type Container } from '@marmeon/core';
import { EncryptionServiceProvider, generateKey } from '@marmeon/encryption';
import {
  abort,
  Controller,
  DefaultExceptionHandler,
  defineRequest,
  ExceptionHandler,
  HttpError,
  HttpServiceProvider,
  RedirectResult,
  Router,
  ValidationError,
  type ContextOf,
  type ExceptionRenderOptions,
  type HttpContext,
} from '@marmeon/http';
import { MiddlewarePriority } from '@marmeon/router';
import { createHttpKernel } from '@marmeon/server';
import { describe, expect, it } from 'vitest';
import { SessionServiceProvider } from './provider.ts';
import { openRoutes } from './test-helpers/open-routes.ts';

/** A schema that wants a title: a hand-written Standard Schema, so the test needs no validation library. */
const TitleRequest = defineRequest({
  schema: {
    '~standard': {
      version: 1,
      vendor: 'test',
      validate: (value: unknown) => {
        const title = (value as { title?: unknown }).title;

        return typeof title === 'string' && title !== ''
          ? { value: { title } }
          : { issues: [{ message: 'Required.', path: ['title'] }] };
      },
    },
  },
});

class SaveController extends Controller {
  static request = TitleRequest;
  handle(ctx: ContextOf<typeof TitleRequest>) {
    return { saved: (ctx.body as { title: string }).title };
  }
}

const routes = openRoutes((Route) => {
  Route.post('/stateless-notes', SaveController);
  Route.post('/stateless-missing', () => abort(404));
});

/** Every `Accept` the exception handler was asked with, in order. */
const asked: (string | null)[] = [];

/** Records what it is asked with, and leaves the answer to the default handler. */
class RecordingHandler extends DefaultExceptionHandler {
  override render(error: unknown, request: Request, options: ExceptionRenderOptions): unknown {
    asked.push(request.headers.get('accept'));

    return super.render(error, request, options);
  }
}

/** An app's own page for invalid input from a browser: what an app without a session shows instead of the redirect back. */
class OwnPageHandler extends RecordingHandler {
  override render(error: unknown, request: Request, options: ExceptionRenderOptions): unknown {
    if (error instanceof ValidationError && request.headers.get('accept') === 'text/html') {
      asked.push(request.headers.get('accept'));

      return new Response('<p>Check the title.</p>', { status: 422, headers: { 'content-type': 'text/html' } });
    }

    return super.render(error, request, options);
  }
}

/** Sends every other error home: a redirect that is not invalid input, so nothing asks again. */
class RedirectingHandler extends RecordingHandler {
  override render(error: unknown, request: Request, options: ExceptionRenderOptions): unknown {
    if (!(error instanceof HttpError)) return super.render(error, request, options);
    asked.push(request.headers.get('accept'));

    return new RedirectResult('/');
  }
}

/** Sends invalid input to a page of its own, keeping nothing: a redirect that needs no session. */
class PlainRedirectHandler extends RecordingHandler {
  override render(error: unknown, request: Request, options: ExceptionRenderOptions): unknown {
    if (!(error instanceof ValidationError)) return super.render(error, request, options);
    asked.push(request.headers.get('accept'));

    return new RedirectResult('/failed?invalid=1');
  }
}

/** Refuses a request with `x-refuse` before the session starts: a failure ahead of StartSession on a web route. */
class RefuseEarly {
  async handle(ctx: HttpContext, next: () => Promise<Response>) {
    if (ctx.request.headers.has('x-refuse')) throw new ValidationError({ title: ['Refused early.'] }, {});

    return next();
  }
}

class EarlyProvider {
  boot(application: { container: Container }): void {
    application.container.make(Router).middleware.append('web', RefuseEarly as never, MiddlewarePriority.startSession - 1);
  }
}

const WITH_SESSION = [EncryptionServiceProvider, HttpServiceProvider, SessionServiceProvider];
const WITHOUT_SESSION = [EncryptionServiceProvider, HttpServiceProvider];
const PAGE = { accept: 'text/html', 'sec-fetch-site': 'same-origin', referer: 'http://localhost/notes/new' };
const FORM = { method: 'POST', body: new URLSearchParams({ title: '', note: 'typed' }) };
const INVALID = { message: 'Required.', errors: { title: ['Required.'] } };

async function boot(providers: unknown[], handler: new () => ExceptionHandler = RecordingHandler) {
  asked.length = 0;
  const application = await createApplication(
    {
      root: import.meta.dirname,
      discover: false,
      providers: providers as never,
      modules: [defineModule({ name: 'stateless-notes', routes, apiRoutes: routes })],
    },
    {
      env: { APP_KEY: generateKey(), SESSION_DRIVER: 'memory', LOG_LEVEL: 'silent' },
      override: (container) => container.singleton(ExceptionHandler, handler),
    },
  );

  return createHttpKernel(application);
}

describe('invalid input on a request without a session', () => {
  it('answers an api route with a 422 and the errors, whatever the client accepts — never a redirect that needs a session', async () => {
    const kernel = await boot(WITH_SESSION);

    for (const accept of ['text/html', '*/*', undefined]) {
      const response = await kernel.request('/api/stateless-notes', { ...FORM, headers: accept === undefined ? {} : { accept } });

      expect(response.status, String(accept)).toBe(422);
      expect(response.headers.get('content-type'), String(accept)).toContain('application/json');
      expect(response.headers.get('location'), String(accept)).toBeNull();
      expect(response.headers.getSetCookie(), String(accept)).toEqual([]);
      expect(await response.json(), String(accept)).toEqual(INVALID);
    }
  });

  it('asks the handler with the Accept the client sent first, and as a JSON client only after it chose the redirect', async () => {
    const kernel = await boot(WITH_SESSION);

    await kernel.request('/api/stateless-notes', { ...FORM, headers: { accept: 'text/html' } });
    expect(asked).toEqual(['text/html', 'application/json']);
  });

  it('keeps an answer of the app’s own handler: it sees the request as the client sent it', async () => {
    const kernel = await boot(WITHOUT_SESSION, OwnPageHandler);
    const response = await kernel.request('/stateless-notes', { ...FORM, headers: { accept: 'text/html' } });

    expect(response.status).toBe(422);
    expect(await response.text()).toBe('<p>Check the title.</p>');
    expect(asked).toEqual(['text/html']);
  });

  it('keeps a redirect of the app’s own handler that keeps no data: it needs no session', async () => {
    const kernel = await boot(WITH_SESSION, PlainRedirectHandler);
    const response = await kernel.request('/api/stateless-notes', { ...FORM, headers: { accept: 'text/html' } });

    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe('/failed?invalid=1');
    expect(asked).toEqual(['text/html']);
  });

  it('answers a web route with a 422 too when no session package is installed', async () => {
    const kernel = await boot(WITHOUT_SESSION);
    const response = await kernel.request('/stateless-notes', { ...FORM, headers: PAGE });

    expect(response.status).toBe(422);
    expect(await response.json()).toEqual(INVALID);
  });

  it('answers a web route with a 422 when the input is refused before StartSession ran', async () => {
    const kernel = await boot([...WITH_SESSION, EarlyProvider]);
    const response = await kernel.request('/stateless-notes', { ...FORM, headers: { ...PAGE, 'x-refuse': '1' } });

    expect(response.status).toBe(422);
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(await response.json()).toEqual({ message: 'Refused early.', errors: { title: ['Refused early.'] } });
  });

  it('still sends a page form of the web group back with a redirect: its session keeps the errors', async () => {
    const kernel = await boot(WITH_SESSION);
    const response = await kernel.request('/stateless-notes', { ...FORM, headers: PAGE });

    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe('/notes/new');
    expect(asked).toEqual(['text/html']);
  });

  it('leaves other errors of an api route as they were: asked once, with what the client accepts', async () => {
    const kernel = await boot(WITH_SESSION);
    const response = await kernel.request('/api/stateless-missing', { method: 'POST', headers: { accept: 'text/html' } });

    expect(response.status).toBe(404);
    expect(asked).toEqual(['text/html']);
  });

  it('asks again only for invalid input: a redirect for another error of an api route goes out as the handler made it', async () => {
    const kernel = await boot(WITH_SESSION, RedirectingHandler);
    const response = await kernel.request('/api/stateless-missing', { method: 'POST', headers: { accept: 'text/html' } });

    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe('/');
    expect(asked).toEqual(['text/html']);
  });
});
