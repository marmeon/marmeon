import { createApplication, defineModule } from '@marmeon/core';
import { EncryptionServiceProvider, generateKey } from '@marmeon/encryption';
import {
  ClearClientHistory,
  ClientHistory,
  Controller,
  DefaultExceptionHandler,
  ExceptionHandler,
  HttpError,
  HttpServiceProvider,
  view,
  type HttpContext,
  type Next,
  type PageObject,
} from '@marmeon/http';
import { ACTION_HEADER, ERROR_HEADER, LOCATION_HEADER, PAGE_HEADER, PROTOCOL_VERSION } from '@marmeon/http/protocol';
import { VALIDATE_HEADER } from '@marmeon/http/internal';
import { editableResponse } from '@marmeon/router';
import { describe, expect, it } from 'vitest';
import { packageTemplate } from './documents.ts';
import { FALLBACK_TEMPLATE } from './html.ts';
import { createHttpKernel } from './kernel.ts';
import { createDocumentRenderer } from './render.ts';
import { openRoutes } from './test-helpers/open-routes.ts';

/** A global middleware outside the failing route that writes a header into the answer. */
class SetsAHeader {
  async handle(_ctx: HttpContext, next: Next<{}>) {
    const response = editableResponse(await next());

    response.headers.set('x-outer', 'yes');

    return response;
  }
}

/** Signs out, then refuses: the error page becomes a full load. */
class SignsOutAndRefuses extends Controller {
  readonly #history: ClientHistory;

  constructor(history: ClientHistory) {
    super();
    this.#history = history;
  }

  handle(): never {
    this.#history.clear();
    throw new HttpError(403);
  }
}

/** The app's own error handling: its own page with 403 or 200 for two paths, and one `Response` kept for a third. */
class OwnHandler extends DefaultExceptionHandler {
  readonly kept = new Response('{}', { status: 403, headers: { [PAGE_HEADER]: PROTOCOL_VERSION } });

  override render(error: unknown, request: Request, context: Parameters<DefaultExceptionHandler['render']>[2]) {
    const path = new URL(request.url).pathname;

    if (path === '/own/refused') return view('app/Refused', {}, { status: 403 });
    if (path === '/own/fine') return view('app/Fine', {});
    if (path === '/own/kept') return this.kept;

    return super.render(error, request, context);
  }
}

const METHODS = ['post', 'put', 'patch', 'delete'] as const;
const STATUSES = [400, 403, 404, 413, 419, 429];

/** The handler of the last app made. */
let handler: OwnHandler;

/** A fresh app: the kept `Response` of its handler is claimed by the first request that gets it. */
async function app() {
  const application = await createApplication(
    {
      root: import.meta.dirname,
      discover: false,
      providers: [EncryptionServiceProvider, HttpServiceProvider],
      middleware: { global: [SetsAHeader] },
      modules: [
        defineModule({
          name: 'marked',
          routes: openRoutes((Route) => {
            for (const status of STATUSES) {
              for (const method of METHODS) {
                Route[method](`/fails/${status}`, () => {
                  throw new HttpError(status);
                });
              }
            }

            Route.get('/missing', () => {
              throw new HttpError(404);
            });
            Route.post('/own/refused', () => {
              throw new HttpError(422);
            });
            Route.post('/own/fine', () => {
              throw new HttpError(422);
            });
            Route.post('/own/kept', () => {
              throw new HttpError(422);
            });
            Route.middleware(ClearClientHistory).post('/sign-out-and-refuse', SignsOutAndRefuses);
            Route.post('/status/forbidden', () => {
              throw new HttpError(403);
            });

            for (const status of [402, 409, 422]) Route.post(`/view/${status}`, () => view('app/Own', {}, { status }));

            Route.post('/to-forbidden', () => new Response(null, { status: 303, headers: { location: '/forbidden' } }));
            Route.get('/forbidden', () => {
              throw new HttpError(403);
            });
          }),
        }),
      ],
    },
    {
      env: { APP_KEY: generateKey(), LOG_LEVEL: 'silent' },
      override: (container) => void container.instance(ExceptionHandler, (handler = new OwnHandler())),
    },
  );
  const document = packageTemplate({ script: '/assets/pkg-status-a.js', preloads: [], stylesheets: [] });
  const renderer = createDocumentRenderer({
    template: () => FALLBACK_TEMPLATE,
    ssr: () => async () => ({ html: '<p>app</p>' }),
    version: 'app-v',
    packages: new Map([
      ['status', { template: () => document, ssr: () => async () => ({ html: '<p>status</p>' }), version: 'status-v' }],
    ]),
  });

  return createHttpKernel(application, { renderer, assetVersion: null });
}

const VISIT = { [PAGE_HEADER]: PROTOCOL_VERSION };
const send = async (path: string, method = 'POST', headers: Record<string, string> = VISIT) =>
  (await app()).request(path, { method, headers });
const mark = (response: Response) => response.headers.get(ERROR_HEADER);
const component = async (response: Response) => ((await response.json()) as PageObject).component;

describe('the error page that answers a write', () => {
  it.each(METHODS.flatMap((method) => STATUSES.map((status) => [method.toUpperCase(), status] as const)))(
    'is marked: %s failing with %i',
    async (method, status) => {
      const response = await send(`/fails/${status}`, method);

      expect([response.status, mark(response)]).toEqual([status, '1']);
      expect(await component(response)).toBe('system/errors/Error');
    },
  );

  it('is marked for a form that stands for another method with _method', async () => {
    const response = await (
      await app()
    ).request('/fails/403', {
      method: 'POST',
      headers: { ...VISIT, 'content-type': 'application/x-www-form-urlencoded' },
      body: '_method=PUT',
    });

    expect([response.status, mark(response)]).toEqual([403, '1']);
  });

  it('is marked for a path no route answers', async () => {
    const response = await send('/nowhere');

    expect([response.status, mark(response)]).toEqual([404, '1']);
  });

  it("is marked when the app's own exception handler answers with another view", async () => {
    const response = await send('/own/refused');

    expect([response.status, mark(response), await component(response)]).toEqual([403, '1', 'app/Refused']);
  });

  it("is not marked when the app's handler answers with a status below 400", async () => {
    const response = await send('/own/fine');

    expect([response.status, mark(response), await component(response)]).toEqual([200, null, 'app/Fine']);
  });

  it('refuses a Response the handler keeps and returns twice, as without the mark', async () => {
    const kernel = await app();
    const first = await kernel.request('/own/kept', { method: 'POST', headers: VISIT });

    expect([first.status, mark(first), await first.text()]).toEqual([403, '1', '{}']);
    // The mark went into a copy, not into the app's own.
    expect(mark(handler.kept)).toBeNull();
    const second = await kernel.request('/own/kept', { method: 'POST', headers: VISIT });

    expect([second.status, mark(second), await second.text()]).toEqual([500, null, 'Server Error']);
  });

  it('keeps the mark when a middleware outside changes the headers', async () => {
    const response = await send('/fails/403');

    expect([response.headers.get('x-outer'), mark(response)]).toEqual(['yes', '1']);
  });

  it('is not marked once signing out turns it into a full load', async () => {
    const response = await send('/sign-out-and-refuse');

    expect([response.status, response.headers.get(LOCATION_HEADER), mark(response)]).toEqual([409, '/sign-out-and-refuse', null]);
  });

  it("is marked for a package entry's client", async () => {
    const response = await send('/status/forbidden', 'POST', { ...VISIT, 'x-marmeon-entry': 'status' });

    expect([response.status, response.headers.get('x-marmeon-reload'), mark(response)]).toEqual([403, null, '1']);
  });
});

describe('an answer that is not marked', () => {
  it.each([402, 409, 422])("is the controller's own page with %i", async (status) => {
    const response = await send(`/view/${status}`);

    expect([response.status, mark(response), await component(response)]).toEqual([status, null, 'app/Own']);
  });

  it.each(['GET', 'HEAD'])('is the error page a %s ends on', async (method) => {
    const response = await send('/missing', method);

    expect([response.status, response.headers.get(PAGE_HEADER), mark(response)]).toEqual([404, PROTOCOL_VERSION, null]);
  });

  it('is a redirect after a write, and the error page it leads to', async () => {
    const kernel = await app();
    const saved = await kernel.request('/to-forbidden', { method: 'POST', headers: VISIT });

    expect([saved.status, mark(saved)]).toEqual([303, null]);
    const page = await kernel.request(saved.headers.get('location')!, { headers: VISIT });

    expect([page.status, mark(page), await component(page)]).toEqual([403, null, 'system/errors/Error']);
  });

  it.each([
    ['an action', 403, { ...VISIT, [ACTION_HEADER]: 'true', accept: 'application/json' }],
    // The route validates nothing, so the live validation itself is refused: a write that failed, answered with no page.
    ['a live validation', 400, { ...VISIT, [VALIDATE_HEADER]: 'title', accept: 'application/json' }],
    ['a document', 403, { accept: 'text/html' }],
  ] as const)('is %s', async (_case, status, headers: Record<string, string>) => {
    const response = await send('/fails/403', 'POST', headers);

    expect([response.status, mark(response)]).toEqual([status, null]);
  });
});
