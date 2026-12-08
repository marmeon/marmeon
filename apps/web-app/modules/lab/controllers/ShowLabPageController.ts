import { Container, defineConfig, env, resolveConfig } from '@marmeon/core';
import { Database } from '@marmeon/database';
import { abort, Controller, SharedData, type HttpContext } from '@marmeon/http';
import { PAGE_HEADER } from '@marmeon/http/protocol';
import { Router } from '@marmeon/router';
import { Session } from '@marmeon/session';
import { LabConfig } from '../config.ts';
import { RecentErrors } from '../RecentErrors.ts';
import { CheckoutService, LabReport, Money, Orders, ReminderSchedule } from '../errors.ts';

/** The lab's pages, each one view: a 404 unless the lab is on (`LabConfig`). */
export abstract class LabController extends Controller {
  protected readonly config: LabConfig;

  constructor(config: LabConfig) {
    super();
    this.config = config;
  }

  protected enabled(): void {
    if (!this.config.enabled) abort(404);
  }
}

/** A page with a slow Suspense boundary: the shell is sent at once, the slow part streams in after `LAB_DELAY` ms. */
export class ShowStreamingLabController extends LabController {
  handle() {
    this.enabled();
    return this.view('lab/Streaming', {
      slow: { delayMs: this.config.delayMs, text: `Rendered ${this.config.delayMs} ms after the shell.` },
      now: new Date(),
    });
  }
}

/** A page that reads `window` while rendering: server rendering fails, the browser renders it (client fallback). */
export class ShowClientOnlyLabController extends LabController {
  handle() {
    this.enabled();
    return this.view('lab/ClientOnly', { now: new Date() });
  }
}

/** A page that opts out of server rendering (`BrowserOnly.ssr = false`) — the right way to do what ClientOnly does. */
export class ShowBrowserOnlyLabController extends LabController {
  handle() {
    this.enabled();
    return this.view('lab/BrowserOnly', {});
  }
}

/** A page whose Suspense boundary fails on the server after the shell was sent: the browser renders that boundary. */
export class ShowLateErrorLabController extends LabController {
  handle() {
    this.enabled();
    return this.view('lab/LateError', { late: { delayMs: Math.min(this.config.delayMs, 300) } });
  }
}

/**
 * A page that throws while the browser renders it: the document and the automatic fresh copy the client then asks for
 * both send `broken`, so the layout's error shows; the next request — the click on its retry — renders the page. A request
 * for the whole document starts over (a refresh shows the demo again), and `?fixed=1` renders it at once.
 */
export class ShowRenderErrorLabController extends LabController {
  readonly #session: Session;

  constructor(config: LabConfig, session: Session) {
    super(config);
    this.#session = session;
  }

  handle(ctx: HttpContext) {
    this.enabled();
    const visit = ctx.request.headers.has(PAGE_HEADER);
    const seen = visit ? Number(this.#session.get('lab.render-error') ?? 0) : 0;
    this.#session.put('lab.render-error', seen + 1);
    return this.view('lab/RenderError', { broken: seen < 2 && new URL(ctx.request.url).searchParams.get('fixed') !== '1' });
  }
}

/** What `/lab/errors/:kind` can make go wrong — each with the solution the development error page shows. */
export const ERROR_KINDS = {
  'container-unbound': 'A service needs an interface nobody bound',
  'container-scoped': 'A per-request service resolved outside a request',
  'container-no-list': 'A constructor parameter the container cannot inject (a number)',
  'container-circular': 'Two services that need each other',
  'injection-import-type': 'A constructor parameter whose type is imported with "import type"',
  'optional-parameter': 'A defaulted parameter of an injectable type (a warning) — then an error',
  config: 'Invalid configuration (a variable missing)',
  'app-key': 'A missing APP_KEY',
  route: 'A route name that is not defined',
  table: 'A table that does not exist',
  view: "A page whose view does not exist (server rendering fails: Vite's overlay)",
} as const;
export type ErrorKind = keyof typeof ERROR_KINDS;

/** The lab's list of errors to trigger. */
export class ShowErrorsLabController extends LabController {
  readonly #recent: RecentErrors;

  constructor(config: LabConfig, recent: RecentErrors) {
    super(config);
    this.#recent = recent;
  }

  handle() {
    this.enabled();
    // What the lab's error reporter got: masked, as any reporter would see it.
    const recent = this.#recent.recent().map(({ error, source, context }) => ({
      name: error.name,
      message: error.message,
      source,
      // Where it happened: a request's method and path, else the job, task or command that failed.
      where:
        source === 'request'
          ? `${context.method ?? ''} ${context.path ?? ''}`
          : (context.job ?? context.task ?? context.command ?? ''),
    }));
    return this.view('lab/Errors', { kinds: Object.entries(ERROR_KINDS).map(([kind, label]) => ({ kind, label })), recent });
  }
}

/** Fails on purpose, the way `kind` says — the development error page shows the error and its solution. */
export class TriggerErrorLabController extends LabController {
  readonly #container: Container;
  readonly #router: Router;
  readonly #db: Database;

  constructor(config: LabConfig, container: Container, router: Router, db: Database) {
    super(config);
    this.#container = container;
    this.#router = router;
    this.#db = db;
  }

  async handle(ctx: HttpContext<{}, { kind: string }>) {
    this.enabled();
    const container = this.#container;
    switch (ctx.params.kind as ErrorKind) {
      case 'container-unbound':
        return container.make(CheckoutService);
      case 'container-scoped':
        // The app's container, not the request's scope: shared props live per request.
        return container.make(SharedData);
      case 'container-no-list':
        return container.make(Money);
      case 'container-circular':
        return container.make(Orders as never);
      case 'injection-import-type':
        return container.make(LabReport);
      case 'optional-parameter':
        container.make(ReminderSchedule);
        throw new Error('ReminderSchedule was built with its own SystemClock — see the injection warning below.');
      case 'config':
        return resolveConfig([defineConfig('payments', { env: env({ PAYMENTS_API_URL: env.url() }), resolve: (e) => e })], {});
      case 'app-key':
        // As the start checks it (@marmeon/encryption's configuration) — here with an empty key.
        return resolveConfig(
          [
            defineConfig('encryption', {
              env: env({ APP_KEY: env.string().required('Missing — run "marmeon key:generate"') }),
              resolve: (e) => e,
            }),
          ],
          { APP_KEY: '' },
        );
      case 'route':
        return (this.#router.url as (this: Router, name: string) => string).call(this.#router, 'user-profile.shwo');
      case 'table':
        return this.#db
          .selectFrom('payments' as never)
          .selectAll()
          .execute();
      case 'view':
        return this.view('lab/Missing' as never, {});
      default:
        abort(404);
    }
  }
}
