import cluster from 'node:cluster';
import { createServer, type Server } from 'node:http';
import { join } from 'node:path';
import { heldOnLoopback, shadowedLocalhost } from './loopback.ts';
import { checkLocalizedRoutes } from './localized-routes.ts';
import { createSitemapEndpoints, sitemapRoutes } from './sitemap.ts';
import { randomUUID } from 'node:crypto';
import {
  currentRequest,
  environment,
  EnvironmentConfig,
  ErrorReports,
  ErrorSolutions,
  Logger,
  outsideTransaction,
  Redactor,
  Translator,
  type Application,
  type Container,
  type CurrentRequest,
} from '@marmeon/core';
import {
  environmentChecks,
  guardedLog,
  guardedWarn,
  isThrown,
  messageBase,
  runWithRequest,
  shownFor,
  trace,
  withCode,
} from '@marmeon/core/internal';
import { channels, type HttpRequestMessage, type PageSummary } from '@marmeon/core/diagnostics';
import {
  AfterResponse,
  ClientInfo,
  CookieDefaults,
  ExceptionHandler,
  HttpError,
  isActionRequest,
  regionOf,
  isPageObject,
  type PageObject,
  type RegionObject,
  type RegionResult,
} from '@marmeon/http';
import {
  ERROR_PAGE,
  Flasher,
  ParentRequest,
  ReadOnly,
  ServerClosing,
  ServerServing,
  ENTRY_HEADER,
  IncomingRawHeaders,
  IncomingRequest,
  isViewResult,
  LOCATION_HEADER,
  protocolHeaders,
  REGION_HEADER,
  PAGE_HEADER,
  REGION_STATUS_HEADER,
  SUPPORTED_PROTOCOLS,
  RELOAD_HEADER,
  PageSession,
  ResponseLifecycle,
  isVisit,
  speaksProtocol,
  isRedirectResult,
  isResponseStatus,
  VERSION_HEADER,
  partialReloadOf,
  AssetVersion,
  LIVE_PATH,
  SESSION_PATH,
  warnIfSharedNonce,
  withDefaultPolicy,
  type PropOrigins,
} from '@marmeon/http/internal';
import { ACTION_REDIRECT_HEADER, ERROR_HEADER, sitePath, TURNED_AWAY_HEADER, UPLOAD_HEADER } from '@marmeon/http/protocol';
import {
  CookieJar,
  editableResponse,
  ownResponse,
  RouteAccessError,
  RequestNonce,
  Router,
  type RouteDefinition,
  type HttpContext,
  type MiddlewareHandler,
  type RequestState,
  ValidationError,
} from '@marmeon/router';
import {
  answersJsonOnly,
  clientIp,
  compileRouteTable,
  createRequestState,
  describeMiddlewareProblem,
  describeRouteConflict,
  formatAccessProblems,
  isLiveValidation,
  isResponse,
  claimResponse,
  knownLength,
  markResponse,
  sizedJson,
  sizedResponse,
  keepFromAllCaches,
  keepFromSharedCaches,
  isIslandAction,
  keptFromSharedCaches,
  liveValidationFields,
  localizedPath,
  namesLocaleSegment,
  requestPath,
  routeLabel,
  type LabeledRoute,
  SharedCacheWarnings,
  UrlLocales,
  VALIDATED_HEADER,
  withQueuedCookies,
  type DispatchOptions,
  type TableEntry,
} from '@marmeon/router/internal';
import { overrideMethod } from './method-override.ts';
import { islandOpenedByItself, islandRefusalMessage, refuseIslandRequest } from './island-gate.ts';
import { keepUploadAnswer, unansweredUpload } from './upload-gate.ts';
import { printable, printableMessage } from './printable.ts';
import { protocolGate } from './protocol-gate.ts';
import { createProductionRenderer } from './production.ts';
import { showedPackageDocument, unmarkPackageDocument } from './documents.ts';
import {
  createResponseFactory,
  leaveForeignRedirect,
  neverStoreFullLoad,
  reportTurnedAway,
  toActionResponse,
  toLiveValidationResponse,
  toRegionResponse,
  type LayerBaseResult,
  type PageRenderer,
} from './render.ts';
import { DevDocument } from './dev-document.ts';
import { DevRequestRecorder } from './error-page/recorder-token.ts';
import { devHosts, hostAllowed } from '@marmeon/core/dev';
import { checkHealthPaths, createHealthEndpoints, healthPathsOf } from './health.ts';
import { ServerConfig } from './provider.ts';
import { forwardedRequest, proxyMatcher } from './proxies.ts';
import { serveAssets } from './assets.ts';
import { hasDroppedBody, markDroppedBody, nodeListener } from './node-listener.ts';
import { guarded } from './response-guard.ts';
import { ServerTiming } from './server-timing.ts';
import { createViteDevRenderer } from './vite.ts';

/** What a body carries that may be cancelled when no client reads it: the disks of @marmeon/storage set it. */
const RELEASABLE = Symbol.for('marmeon.body.release');

/** The options of {@link createHttpKernel}; most defaults come from the app's `ServerConfig`. See docs/testing.md#your-own-kernel. */
export interface KernelOptions {
  /** Override the application's container (tests). Every request gets its own scope of it. */
  container?: Container;
  /** @internal */
  renderer?: PageRenderer;
  /** Built client output (production). Only its `/assets/*` files are served. */
  clientDir?: string;
  /**
   * Development error handling: the development error page — code, request, route, queries, log, solutions — for
   * page requests that fail with a 5xx, and exception details plus a `solution` in JSON errors. Default:
   * `ServerConfig.debug` (`NODE_ENV=development`, never "not production"); off without a `ServerConfig`.
   */
  debug?: boolean;
  /** Largest accepted request body in bytes. Defaults to `ServerConfig.maxBodyBytes` (env `SERVER_MAX_BODY_MB`), else 8 MiB. `Infinity` is no limit. Throws a `TypeError` for a value that does not convert to a number, such as `NaN`. */
  maxBodyBytes?: number;
  /** Most fields and groups one form body may build, a positive whole number. Defaults to `ServerConfig.maxFormFields` (env `SERVER_MAX_FORM_FIELDS`), else 50,000. */
  maxFormFields?: number;
  /** Asset version for 409 reloads. Defaults to `SERVER_ASSET_VERSION`, else the renderer's (the build's), else none. */
  assetVersion?: string | null;
  /** Server rendering (default: `ServerConfig.ssr`, env `SERVER_SSR_ENABLED`, on). Off: every page goes out without markup, the browser renders it. */
  ssr?: boolean;
  /**
   * What a write in a read-only request (an island's) does: throw (`true`, the default with `NODE_ENV=development` and
   * `test` — the mistake shows where it is made) or get dropped and logged (`false`, the default everywhere else — production,
   * no `NODE_ENV`: the island and its page stay whole).
   */
  strictReadOnly?: boolean;
  /** How long an island resolved in-process may take before it shows its `exception` fallback (in milliseconds, default 10 000). */
  islandTimeoutMs?: number;
  /**
   * The health endpoints' path: `/up` (liveness) and `/up/ready` (readiness), answered before any middleware. Default:
   * `ServerConfig.health` (env `SERVER_HEALTH_PATH`, `/up`); `false`: none. `router.claimedBy()` sees this value only once the kernel
   * exists; before that it sees `SERVER_HEALTH_PATH`.
   */
  health?: string | false;
}

const REQUEST_ID = /^[\w.:-]{1,128}$/;

const requests = channels.tracing('http.request');
const exceptions = channels.event('exception');

const fetchSite = (request: Request) => {
  const site = request.headers.get('sec-fetch-site');

  return site === null ? {} : { fetchSite: site };
};

/** The class name of a route's action (`ShowUserController`) — none for a closure. */
function controllerOf(route: RouteDefinition): string | undefined {
  const action = route.action as unknown;

  return typeof action === 'function' &&
    action.name !== '' &&
    typeof (action as { prototype?: { handle?: unknown } }).prototype?.handle === 'function'
    ? action.name
    : undefined;
}

/** The page request an island resolved in-process belongs to — what `handle` gives the island's request. */
interface IslandParent {
  readonly request: Request;
  readonly scope: Container;
  readonly requestId: string | undefined;
  /** The package entry whose document the page renders in — its island or layer base asks as a client of that document would. */
  readonly entry?: string;
}

/**
 * What an island's request takes over from its page's request — as the browser would send them with its own
 * request: the `Host` the page was asked for (so host checks see the outer request's, not one a proxy header made of its URL), the cookies
 * (the session's id, a remember-me token — only when the page's answer is private, that is, a kept session), the languages, the client and proxy headers.
 * Nothing that is about the page's own request (its body, `Purpose`, partial reloads).
 */
const ISLAND_HEADERS = [
  'host',
  'cookie',
  'accept-language',
  'user-agent',
  'forwarded',
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
  'x-forwarded-port',
];

type OnTerminable = NonNullable<DispatchOptions['onTerminable']>;

/**
 * The app's HTTP entry: answers a `Request`; `request()` is the shorthand tests use. Given to your code, not meant to be
 * implemented — a later release may add a member. See docs/testing.md#what-every-test-app-has.
 */
export interface HttpKernel {
  /** Answers a request the way the server does. */
  fetch(request: Request, connection?: KernelConnection): Promise<Response>;
  /** `fetch` for a path (against `http://localhost`), a URL or a `Request`; `init` overrides the request's own. */
  request(input: string | URL | Request, init?: RequestInit, connection?: KernelConnection): Promise<Response>;
  /** Resolves once every `terminate` hook scheduled so far has run — tests wait for it to stay deterministic. */
  settle(): Promise<void>;
}

/**
 * The connection a request arrived on, for the listeners of other runtimes and for tests. `remoteAddress` is the socket's peer —
 * it must come from the socket, never from a header — and goes through SERVER_TRUSTED_PROXIES and `X-Forwarded-*` like the server's own. See docs/deployment.md#trusted-proxies.
 */
export interface KernelConnection {
  readonly remoteAddress?: string | undefined;
}

/**
 * What a request brings that its URL and headers do not. `remoteAddress` is the socket's peer, given by the server's listener; `parent`
 * is the page that asked, set only by the kernel's own in-process dispatch (an island, a layer's base) — never read from a caller.
 * `rawHeaders` is the header list as the socket carried it, set only by the kernel's own Node listener (undefined everywhere else).
 */
interface Peer {
  readonly remoteAddress?: string | undefined;
  readonly parent?: IslandParent | undefined;
  readonly rawHeaders?: readonly string[] | undefined;
}

/** One request at one station: the request, its path as `requestPath` reads it (once), the values the entry matched and the peer. */
interface Call {
  readonly request: Request;
  readonly path: string;
  readonly params: Record<string, string>;
  readonly peer: Peer;
}

/** What an entry of the kernel's table runs; `next()` hands the request on to the next entry that matches. */
type Station = ({ readonly kind: 'route'; readonly route: RouteDefinition } | { readonly kind: 'other' }) & {
  readonly run: (call: Call, next: () => Promise<Response>) => Promise<Response>;
};

/** The start check of route middleware (internal; the same `Symbol.for` key in @marmeon/cache's `throttle()`). */
const START_CHECK = Symbol.for('marmeon.middleware.startCheck');

/** The mark of the middleware that starts a session (internal; the same `Symbol.for` key on `StartSession`). */
const SESSION_MIDDLEWARE = Symbol.for('marmeon.middleware.session');

/**
 * Refuses the start when a route does not say who may call it, or lets everyone call it and binds a record by its key. It
 * holds in every environment, production included: an app that starts with such a route is open until someone notices —
 * fail closed, as for a route name given twice. Paths in the message go through the redactor: a webhook's secret segment
 * does not reach the logs. See docs/authorization.md#every-route-decides.
 */
export function refuseUndecidedRoutes(application: Application): void {
  const router = application.container.make(Router);
  const problems = router.accessProblems();
  const duplicates = router.middlewareProblems();
  const pipelines = router.pipelineProblems();
  const started = router.startProblems();

  if (problems.length === 0 && duplicates.length === 0 && pipelines.length === 0 && started.length === 0) return;
  const redactor = application.container.has(Redactor) ? application.container.make(Redactor) : new Redactor();
  const path = (route: { path: string }) => redactor.path(route.path, route.path);
  const parts = [
    ...(problems.length > 0 ? [formatAccessProblems(problems, { path })] : []),
    ...(duplicates.length > 0
      ? [
          withCode(
            'H8',
            `Two middleware add the same key to the context:\n${duplicates.map((problem) => `  ${describeMiddlewareProblem(problem, path)}`).join('\n')}`,
          ),
        ]
      : []),
    // What a package refuses in a route's middleware list (a route that two guards claim): the finding names its own code, in the form `withCode` writes.
    ...pipelines.map(
      (problem) => `[marmeon:${problem.code}] ${problem.route.methods.join('|')} ${path(problem.route)}: ${problem.message}`,
    ),
    // What a package refuses that no route carries (a listener of a guard slot nobody bound).
    ...started.map((problem) => `[marmeon:${problem.code}] ${problem.message}`),
  ];

  throw new RouteAccessError(parts.join('\n\n'));
}

/** A value a caller handed in, as a refusal shows it. An object is never converted: `String` throws for one without a prototype. */
const shown = (value: unknown): string => {
  if (typeof value === 'string') return JSON.stringify(value);

  return typeof value === 'object' && value !== null ? Object.prototype.toString.call(value) : String(value);
};

/** Whether `value` converts to no number. `Number` throws for a Symbol and for an object without a primitive value. */
const isNoNumber = (value: unknown): boolean => {
  try {
    return Number.isNaN(Number(value));
  } catch {
    return true;
  }
};

/**
 * The HTTP kernel: a route table does the URL matching, the Marmeon router runs the
 * typed middleware pipeline and the action. Controllers and middleware classes
 * are resolved from a fresh container scope per request.
 *
 * Every request gets a request id (from `x-request-id` or generated) that all log
 * entries of the request carry, and every error — thrown, `abort()`ed or an
 * unknown route — goes through the application's `ExceptionHandler`.
 *
 * A test builds one of its own from a test app's `application`: docs/testing.md#your-own-kernel.
 */
export function createHttpKernel(application: Application, kernelOptions: KernelOptions = {}): HttpKernel {
  if (Object.hasOwn(kernelOptions, 'islandTimeout')) {
    throw new TypeError('createHttpKernel(): `islandTimeout` was renamed `islandTimeoutMs` — the value stays milliseconds.');
  }

  if (Object.hasOwn(kernelOptions, 'version')) {
    throw new TypeError('createHttpKernel(): `version` was renamed `assetVersion` — it is still the asset version of the build.');
  }

  const {
    container = application.container,
    renderer,
    clientDir,
    debug = container.has(ServerConfig) ? container.make(ServerConfig).debug : false,
    maxFormFields = container.has(ServerConfig) ? container.make(ServerConfig).maxFormFields : undefined,
    assetVersion = (container.has(ServerConfig) ? container.make(ServerConfig).assetVersion : undefined) ??
      renderer?.version ??
      null,
    ssr = container.has(ServerConfig) ? container.make(ServerConfig).ssr : true,
    strictReadOnly = !environment.isProtected(),
    islandTimeoutMs = 10_000,
    health = container.has(ServerConfig) ? container.make(ServerConfig).health : '/up',
  } = kernelOptions;
  // `??`, not a default: `null` from a JavaScript caller must not lift the configured limit to the built-in one.
  const maxBodyBytes =
    kernelOptions.maxBodyBytes ?? (container.has(ServerConfig) ? container.make(ServerConfig).maxBodyBytes : undefined);

  // Before anything else is set up, so a refused start leaves nothing behind.
  // A limit that is no number would answer every body with a 413: a configuration error, said at the start.
  if (maxBodyBytes !== undefined && isNoNumber(maxBodyBytes)) {
    throw new TypeError(`createHttpKernel(): maxBodyBytes takes a number of bytes — got ${shown(maxBodyBytes)}.`);
  }

  if (maxFormFields !== undefined && (!Number.isSafeInteger(maxFormFields) || maxFormFields <= 0)) {
    throw new TypeError(
      `createHttpKernel(): maxFormFields takes a positive whole number of fields — got ${shown(maxFormFields)}.`,
    );
  }

  refuseUndecidedRoutes(application);
  const router = application.container.make(Router);
  const logger = container.make(Logger).child({ channel: 'http' });
  // The log line's path without secrets in it: `/reset-password/[redacted]` — by the route's sensitive parameters, else token-like segments.
  // Every error line of the kernel masks its text with it too: the names the app's packages add (the session cookie) count.
  const redactor = application.container.has(Redactor) ? application.container.make(Redactor) : new Redactor();
  // The locales a localized route can name (`@marmeon/i18n`); the start stops without them, and on a route they would shadow.
  const urlLocales = container.has(UrlLocales) ? container.make(UrlLocales) : undefined;

  // What the server answers besides routes, for `claimedBy`. The providers bound both at boot; bound again because the `health` option
  // may override the configuration, and an app may supply `UrlLocales` without `@marmeon/i18n`.
  if (urlLocales) router.bindUrlLocales(urlLocales);
  router.bindHealthPaths(healthPathsOf(health));
  checkLocalizedRoutes(router, urlLocales, (route) => redactor.path(route.path, route.path));
  // A route no request reaches, because an earlier one has its method and path: a warning in development, the start goes on.
  if (environment.isDevelopment()) {
    const conflicts = router.routeConflicts();

    if (conflicts.length > 0) {
      guardedLog(() =>
        logger.warn(
          withCode(
            'H15',
            `${conflicts.length === 1 ? 'A route' : `${conflicts.length} routes`} never answer${conflicts.length === 1 ? 's' : ''}:\n${conflicts.map((conflict) => `  ${describeRouteConflict(conflict, (route) => redactor.path(route.path, route.path))}`).join('\n')}`,
          ),
        ),
      );
    }
  }

  // The routes marked with `.sitemap()`: the start stops here when their sitemap could not be written.
  const appUrl = container.has(ServerConfig) ? container.make(ServerConfig).appUrl : undefined;
  const listed = sitemapRoutes(router, appUrl, (route) => redactor.path(route.path, route.path));
  // One version per package entry's document: the build's own, or — with an assetVersion set by the app — that value and `+<namespace>`.
  const entryVersions =
    assetVersion === null || !renderer?.entryVersions
      ? undefined
      : new Map(
          [...renderer.entryVersions].map(([namespace, own]) => [
            namespace,
            assetVersion === (renderer.version ?? null) ? own : `${assetVersion}+${namespace}`,
          ]),
        );

  container.instance(AssetVersion, { value: assetVersion, ...(entryVersions ? { others: [...entryVersions.values()] } : {}) });
  // SERVER_TRUSTED_PROXIES: only from these peers `X-Forwarded-For` sets the client's address and `X-Forwarded-Proto`/`-Host` the URL.
  const proxies = container.has(ServerConfig) ? container.make(ServerConfig).trustedProxies : [];
  const trusts = proxyMatcher(proxies);
  // `*` trusts the direct peer only: the client's address is the entry that peer added, never one a client wrote before it.
  const forwardedTrust: readonly string[] | ((address: string) => boolean) = proxies.includes('*') ? ['*'] : trusts;
  // What every cookie gets unless its `set` says otherwise — `secure` from the session's config, when there is a session.
  const cookieDefaults = container.has(CookieDefaults) ? container.make(CookieDefaults) : undefined;
  // Development only: its provider binds it when NODE_ENV=development.
  const timing = container.has(ServerTiming) ? container.make(ServerTiming) : undefined;
  // Development only: the error page's queries and log of each request — bound by the provider in debug mode.
  const recorder = debug && container.has(DevRequestRecorder) ? container.make(DevRequestRecorder) : undefined;
  // Debug details (the development error page, an exception's text, the health details) go only to a request for a host the
  // development routes answer — a page re-pointed at this machine carries a foreign `Host` and sees the plain answer.
  const hosts = devHosts(appUrl);
  const showsDebug = (request: Request): boolean => debug && hostAllowed(request, hosts);
  /** Every entry in the order a request meets them; compiled once the last is added. */
  const entries: TableEntry<Station>[] = [];
  /** The route each request in flight matched — its name for the log line and the request channel. */
  const matched = new WeakMap<Request, RouteDefinition>();
  /** The pattern of the route a request reached; the log line and the error report mask the path by it when the request was refused before it matched. */
  const refusedBy = new WeakMap<Request, string>();
  const sharedCacheWarnings = new SharedCacheWarnings();
  const packageCacheWarned = new Set<LabeledRoute | undefined>();
  /**
   * The route a registered one stands for. The address of a localized route without its prefix is that route itself once the app has a
   * locale without a prefix — whichever kind of address it registered: everything that asks which route a request reached (the island
   * gate, the session, the name in the log) must see the page, never the address, or the address would be a way round the route's own
   * rules. Read at every call, like the router reads the mode.
   */
  const stands = (route: RouteDefinition): RouteDefinition =>
    route.generatedFrom !== undefined && router.unprefixedLocale !== undefined ? route.generatedFrom : route;
  /** Whether the route is an address without a prefix the path is not for: a path that starts with a locale belongs to that locale's own address. */
  const forLocale = (route: RouteDefinition, pathname: string): boolean =>
    route.generatedFrom !== undefined &&
    urlLocales !== undefined &&
    router.unprefixedLocale !== undefined &&
    namesLocaleSegment(pathname, urlLocales.supported);

  /**
   * The route a URL of this app points to. Asks the table what a GET for the path would reach: nothing runs, no
   * middleware. A URL of another host, or a path no route answers, has none.
   */
  const routeAt = (target: URL): RouteDefinition | undefined => {
    const seen = requestPath(target.origin + target.pathname);

    for (const { value } of table.match('GET', seen)) {
      // The entry of an address hands such a path on (`next()`): the route behind it is not the one that answers. It decides by the
      // path as `requestPath` reads it, the sitemap's by the same one.
      if (value.kind === 'route' && !forLocale(value.route, target.pathname) && !forFramework(value.route, seen))
        return value.route;
    }

    return undefined;
  };
  /** {@link routeAt} for a URL given as the browser wrote it: one of another host, or an unparsable one, has no route. */
  const routeFor = (value: string, request: Request): RouteDefinition | undefined => {
    try {
      const own = new URL(request.url);
      const target = new URL(value, own);

      if (target.host !== (request.headers.get('host') ?? own.host)) return undefined;

      return routeAt(target);
    } catch {
      return undefined;
    }
  };
  /**
   * Whether the route is an address without a prefix and the path is one the server answers itself: the sitemap and robots.txt, once a route
   * asks for them. The address hands it on, as `claimedBy()` does for such a path.
   */
  const forFramework = (route: RouteDefinition, pathname: string): boolean =>
    route.generatedFrom !== undefined &&
    listed.length > 0 &&
    router.unprefixedLocale !== undefined &&
    (pathname === '/sitemap.xml' || pathname === '/robots.txt');
  /** The pattern of the route a URL points to — for masking a `Location` or `Referer` by it (`/invite/:code`). */
  const routePatternOf = (value: string, request: Request): string | undefined => routeFor(value, request)?.path;
  const startsSessions = new WeakMap<RouteDefinition, boolean>();
  /** Whether the route's chain — global and group middleware included — starts a session. */
  const startsSession = (route: RouteDefinition): boolean => {
    let starts = startsSessions.get(route);

    if (starts === undefined) {
      starts = router
        .middlewareFor(route)
        .some((middleware) => (middleware as { [SESSION_MIDDLEWARE]?: unknown })[SESSION_MIDDLEWARE] === true);
      startsSessions.set(route, starts);
    }

    return starts;
  };
  /** The client address of each request in flight — what an island resolved for it is from, too. */
  const addresses = new WeakMap<Request, string | undefined>();
  /** Whether the answer to an in-process request belongs to a session — what a layer's base tells the page that renders it. */
  const privateAnswers = new WeakMap<Request, boolean>();
  /** Pages whose layer's base made their document private — for the warning's wording. */
  const privateByBase = new WeakSet<Request>();
  /** Each request's state (its parsed body, once read): a validation failure that redirects back names its form from it. Beside it, for the error page
   * in development — and, while something listens to `http.request`, the page it answered with (the devtools) — the route parameters. */
  const states = new WeakMap<Request, RequestState>();
  const pages = new WeakMap<Request, PageSummary>();
  const parameters = new WeakMap<Request, Record<string, string>>();

  // The error lines about islands and layer bases name routes as declared, never a URL: a value in a path can be a secret no mask
  // knows. Only the debug refusal of an island names the path it was asked for, for the developer who debugs it.
  /** The page an island was asked for on. */
  const pageSubject = (request: Request): string => {
    const route = matched.get(request);

    return route ? `the route ${redactor.text(routeLabel(route))}` : 'a page outside any route';
  };
  /** The route a layer's base reaches. */
  const baseSubject = (route: RouteDefinition | undefined): string =>
    route ? `of the route ${redactor.text(routeLabel(route))}` : 'outside any route';

  /**
   * An island, resolved in-process while its page renders: a GET of its URL with the page request's cookies and
   * headers plus `x-marmeon-region: island`, matched by the route table and run through the island route's own middleware and
   * authorization — in a scope of its own, read-only, its session a copy of the page's. What it answers becomes
   * the island's outcome, as for the browser's request (`toRegionResponse`); a 409 — the document is out of date — is
   * left to the browser, whose request reloads the page.
   */
  const dispatchIsland = async (url: string, parent: IslandParent): Promise<RegionResult> => {
    const base = new URL(parent.request.url);
    const target = new URL(url, base);

    if (target.origin !== base.origin) {
      guardedLog(() =>
        logger.error(`An island comes from this site, not from ${target.origin} (on ${pageSubject(parent.request)})`),
      );

      return { status: 'exception', failure: {} };
    }

    // A path, as the page names it (`router.url()`): not a full URL, and not a path the parser folds into another host.
    if (sitePath(url) === undefined) {
      guardedLog(() => logger.error(`An island is the path of a route of this site (on ${pageSubject(parent.request)})`));

      return { status: 'exception', failure: {} };
    }

    // Only a route whose controller answers with `island()` is an island. Decided here too — before the session decision below,
    // which would hand any route to the browser — and before the request is made; the kernel's route handler refuses it as well.
    // The target was checked against the page's own URL above; the page's `Host` header may differ from it behind a proxy.
    const found = routeAt(target);
    // The address of an island's route without a prefix is the island's route: its action and its middleware are the page's.
    const route = found && stands(found);

    if (route === undefined || !isIslandAction(route.action)) {
      // This adds no line outside debugging (whoever steers the `href` could fill the log); the page's renderer logs the
      // failed island as for any other, and the answer is the unknown path's.
      if (!showsDebug(parent.request)) return { status: 'exception', failure: { status: 404 } };
      const message = redactor.text(islandRefusalMessage('GET', target.pathname, route));

      guardedLog(() => logger.error(message));

      return { status: 'exception', failure: { status: 404, message } };
    }

    // A page without a session may be kept by a shared cache and handed to every visitor: an island whose route starts the
    // session then loads in the browser (decided before anything runs, so nothing runs twice). A page with a session, even a
    // guest's, lets such an island adopt it: it needs no cookie.
    const pageHasSession = parent.scope.has(PageSession) && parent.scope.make(PageSession).started();

    if (!pageHasSession) {
      if (startsSession(route)) {
        const pageRoute = matched.get(parent.request);

        const warnedKey = `island ${pageRoute?.path} ${route.path}`;

        // Written once per page and island route: the mark is taken back when the sink did not take the line.
        if (debug && pageRoute && sharedCacheWarnings.first(warnedKey)) {
          const taken = guardedLog(() =>
            logger.warn(
              `The island ${redactor.text(routeLabel(route))} on ${redactor.text(routeLabel(pageRoute))} loads in the browser: its route starts the session and the page does not. A page without the session may be kept by a shared cache (docs/deferred-props.md#how-islands-load).`,
            ),
          );

          if (!taken) sharedCacheWarnings.forget(warnedKey);
        }

        return { status: 'browser' };
      }
    }

    // The cookies go to an island only when the page's answer is already private (a kept session marked it before the route
    // ran): the island's output lands in a document a shared cache may store for everyone, and a guest's page is not private.
    // Every other island runs without them — also when the mark is missing (an app's own cookie auth, a wrapper around
    // StartSession), where it renders as for a guest.
    const sharesCookies = parent.scope.make(CookieJar).markedPrivate;
    const headers = new Headers(protocolHeaders());

    for (const name of ISLAND_HEADERS) {
      if (name === 'cookie' && !sharesCookies) continue;
      const value = parent.request.headers.get(name);

      if (value !== null) headers.set(name, value);
    }

    headers.set(REGION_HEADER, 'island');
    if (assetVersion) headers.set(VERSION_HEADER, assetVersion);
    if (parent.entry) headers.set(ENTRY_HEADER, parent.entry);
    if (parent.requestId) headers.set('x-request-id', parent.requestId);
    const timeout = AbortSignal.timeout(islandTimeoutMs);
    const signal = AbortSignal.any([parent.request.signal, timeout]);
    const request = new Request(target, { method: 'GET', headers, signal });
    const timedOut = new Promise<'timeout'>((resolve) =>
      timeout.addEventListener('abort', () => resolve('timeout'), { once: true }),
    );

    try {
      const response = await Promise.race([serve(request, { parent }), timedOut]);

      if (response === 'timeout') {
        guardedLog(() =>
          logger.error(
            `The island of the route ${redactor.text(routeLabel(route))} took longer than ${islandTimeoutMs} ms — it shows its error`,
          ),
        );

        return {
          status: 'exception',
          failure: {
            status: 504,
            ...(showsDebug(parent.request) ? { message: `The island took longer than ${islandTimeoutMs} ms.` } : {}),
          },
        };
      }

      return await regionResultOf(response);
    } catch (error) {
      guardedLog(() =>
        logger.error(`Resolving the island of the route ${redactor.text(routeLabel(route))} failed`, {
          exception: redactor.text(printable(error)),
        }),
      );

      return { status: 'exception', failure: {} };
    }
  };

  /**
   * The base of a layer whose URL was loaded as a document: a GET of its URL as a layer's client would send it
   * (`x-marmeon`, `x-marmeon-region: layer`) with the page request's cookies and headers, run in-process through the base
   * route's own middleware and authorization — read-only, its session a copy of the request's. Its page object, or what kept
   * it from showing one: a redirect, 401 or 403 (the layer shows alone), anything else.
   */
  const dispatchLayerBase = async (url: string, parent: IslandParent): Promise<LayerBaseResult> => {
    const origin = new URL(parent.request.url);
    const target = new URL(url, origin);

    if (target.origin !== origin.origin) return { status: 'unavailable', httpStatus: 400 };
    const headers = new Headers(protocolHeaders());

    for (const name of ISLAND_HEADERS) {
      const value = parent.request.headers.get(name);

      if (value !== null) headers.set(name, value);
    }

    headers.set(REGION_HEADER, 'layer');
    if (assetVersion) headers.set(VERSION_HEADER, assetVersion);
    if (parent.entry) headers.set(ENTRY_HEADER, parent.entry);
    if (parent.requestId) headers.set('x-request-id', parent.requestId);
    const request = new Request(target, { method: 'GET', headers, signal: parent.request.signal });

    try {
      const response = await serve(request, { parent });

      if (response.status === 200 && speaksProtocol(response.headers)) {
        const page: unknown = await response.json();

        if (!isPageObject(page)) return { status: 'unavailable', httpStatus: 500 };
        // `deepLink` waits for the base before the page's response exists, so this mark still reaches the headers: the
        // page's document then carries what the base rendered for this visitor and must not be kept by a shared cache.
        if (privateAnswers.get(request) === true || keptFromSharedCaches(response.headers)) {
          parent.scope.make(CookieJar).markPrivate();
          privateByBase.add(parent.request);
        }

        // The document contains the base's page, so it is never stored either.
        if (states.get(request)?.cookies.markedNeverStored) parent.scope.make(CookieJar).markNeverStored();

        return { status: 'page', page: page as PageObject };
      }

      await response.body?.cancel();

      return { status: 'unavailable', httpStatus: response.status };
    } catch (error) {
      guardedLog(() =>
        logger.error(`Resolving the layer base ${baseSubject(routeAt(target))} failed`, {
          exception: redactor.text(printable(error)),
        }),
      );

      return { status: 'unavailable', httpStatus: 500 };
    }
  };

  const toResponse = createResponseFactory(renderer, router, assetVersion, {
    app: application,
    ...(entryVersions ? { entryVersions } : {}),
    appUrl: container.has(ServerConfig) ? container.make(ServerConfig).appUrl : undefined,
    // Prop sizes for the `http.request` message — measured only while something listens.
    onPage: (request, page, kind, origins) => {
      if (requests.hasSubscribers) pages.set(request, pageSummary(request, page, kind, origins()));
    },
    logger: container.make(Logger).child({ channel: 'ssr' }),
    ssr,
    debug: showsDebug,
    islands: dispatchIsland,
    layerBases: dispatchLayerBase,
    routeOf: (url, parent) => {
      const own = new URL(parent.request.url);
      const target = URL.parse(url, own);

      return target?.origin === own.origin ? routeAt(target) : undefined;
    },
    onDeferredError: (error, request) => reportLate(error, request, 'deferred'),
  });

  let warnedAboutReport = false;
  /** Errors already reported for a request: one the controller and its late work share (a promise both return) is reported once. Per request, so a failure that recurs is reported again. */
  const reported = new WeakMap<Request, WeakSet<object>>();
  /** Hands a server error (not a client one, an `HttpError` below 500) to the reporters: the request's method, route name and path, never its body, cookies or headers. */
  const giveToReporters = (error: unknown, failed: Request, phase?: 'deferred' | 'after-response' | 'terminate'): void => {
    if (isThrown(error, HttpError) && isResponseStatus(error.status) && error.status < 500) return;
    // The same error object reaches us twice when a controller awaits a promise that its deferred work returns too.
    if (typeof error === 'object' && error !== null && reported.get(failed)?.has(error)) return;
    const route = matched.get(failed);
    const { pathname } = new URL(failed.url);

    if (typeof error === 'object' && error !== null) reported.set(failed, (reported.get(failed) ?? new WeakSet()).add(error));
    container.make(ErrorReports).report(error, {
      source: 'request',
      context: {
        method: failed.method,
        route: (route && stands(route).routeName) ?? '',
        path: redactor.url(pathname, route?.path ?? refusedBy.get(failed)),
        ...(phase ? { phase } : {}),
      },
      // Late work logs its own line (the caller's); a request error logs here.
      ...(phase ? { log: false as const } : {}),
    });
  };

  /**
   * Gives a server error to the app's reporters; a client error (an `HttpError` below 500) is the caller's, not a bug. Never throws:
   * reporting must not change the answer.
   */
  const reportError = (error: unknown, failed: Request, handler: ExceptionHandler): void => {
    try {
      // An exception handler from before reporters: its `report()` is not called any more, which TypeScript does not say.
      if (!warnedAboutReport && typeof (handler as { report?: unknown }).report === 'function') {
        // Written once: the mark stays unset when the sink did not take the line.
        warnedAboutReport = guardedLog(() =>
          logger.warn(
            'The ExceptionHandler has a report() method, which is not called any more: move it into an error reporter (static errorReporters of a service provider, docs/errors.md#reporting).',
          ),
        );
      }

      giveToReporters(error, failed);
    } catch (failure) {
      guardedLog(() =>
        logger.warn('Reporting an error failed', {
          exception: redactor.text(printableMessage(failure)),
        }),
      );
    }
  };

  /**
   * An error of a request's late work (a deferred group while the page streams, `afterResponse.defer()`, a `terminate` hook): the
   * request has been answered, so it is only reported, with `phase` in the context. Never throws. The caller logged it already.
   */
  const reportLate = (error: unknown, request: Request, phase: 'deferred' | 'after-response' | 'terminate'): void => {
    try {
      giveToReporters(error, request, phase);
    } catch (failure) {
      guardedLog(() =>
        logger.warn('Reporting an error failed', {
          exception: redactor.text(printableMessage(failure)),
        }),
      );
    }
  };

  // The `Response` objects the exception handler returned itself: a body-less constant of the app's own stays unmarked, like a route's.
  const handlerOwn = new WeakSet<Response>();
  const handlerResult = (result: unknown): unknown => {
    try {
      // The platform's own class, as for a route's answer: a library may have replaced the global `Response`.
      if (isResponse(result)) handlerOwn.add(result);
    } catch {
      // One the framework refuses (from `fetch()`, used) is not the handler's own; rendering it refuses it.
    }

    return result;
  };

  /** {@link ERROR_HEADER} on a page that answers a failed write, so the client keeps the page it has; on a copy of a kept `Response`. */
  const markErrorPage = (answer: Response, failed: Request): Response => {
    if (failed.method === 'GET' || failed.method === 'HEAD' || answer.status < 400 || !speaksProtocol(answer.headers))
      return answer;
    const marked = editableResponse(answer);

    marked.headers.set(ERROR_HEADER, '1');

    return marked;
  };

  /** The answer to a failed request, marked as made for it: a middleware that keeps it cannot hand it to another request. */
  const renderError = async (error: unknown, failed: Request, scope?: Container): Promise<Response> => {
    const answer = await renderFailure(error, failed, scope);

    try {
      // A handler that keeps its answer would hand one request's headers (a cookie) to the next: claimed like every answer.
      claimResponse(answer, failed);
    } catch (refusal) {
      // Reported once, and the handler is not asked again: a fresh 500 of this request's own.
      try {
        giveToReporters(refusal, failed);
      } catch (failure) {
        guardedLog(() =>
          logger.warn('Reporting an error failed', {
            exception: redactor.text(printableMessage(failure)),
          }),
        );
      }

      const fresh = sizedResponse('Server Error', { status: 500 });

      markResponse(fresh, failed, true);

      return fresh;
    }

    const marked = markErrorPage(answer, failed);

    markResponse(marked, failed, answer.body !== null || !handlerOwn.has(answer));

    return marked;
  };

  /** A copy of the request that asks for JSON: what the exception handler answers with a 422 instead of a redirect back to the form. */
  const acceptingJson = (request: Request): Request =>
    new Request(request.url, {
      method: request.method,
      headers: { ...Object.fromEntries(request.headers), accept: 'application/json' },
    });

  /** Whether the request's session started: what flashed errors need. False without @marmeon/session or before StartSession ran. */
  const sessionStarted = (scope: Container | undefined): boolean =>
    scope?.has(Flasher) === true && scope.make(Flasher).started !== false;

  const renderFailure = async (error: unknown, failed: Request, scope?: Container): Promise<Response> => {
    if (exceptions.hasSubscribers) {
      const status =
        isThrown(error, HttpError) && isResponseStatus(error.status)
          ? error.status
          : isThrown(error, ValidationError)
            ? 422
            : 500;
      const routePath = matched.get(failed)?.path;

      exceptions.publish({
        ...messageBase(application),
        // An encrypted job's error that a `sync` dispatch let through: without the values it quotes.
        error: shownFor(error) ?? error,
        status,
        method: failed.method,
        path: new URL(failed.url).pathname,
        host: failed.headers.get('host') ?? new URL(failed.url).host,
        ...(routePath === undefined ? {} : { routePath }),
        ...fetchSite(failed),
      });
    }

    const handler = container.make(ExceptionHandler);

    // The handler's answer replaces whatever was rendered before the failure: a package document made earlier is not it. An error page that
    // is one marks the request again while it renders.
    if (scope?.has(RequestNonce)) unmarkPackageDocument(scope.make(RequestNonce));
    if (isLiveValidation(failed)) return renderLiveValidationError(handler, error, failed, scope);
    // An upload is answered as JSON whatever it accepts — never back to a form with flashed errors (it is read-only).
    const request = failed.headers.has(UPLOAD_HEADER) ? acceptingJson(failed) : failed;
    /**
     * The handler's answer, and the request it was given. Invalid input sent back to the form keeps its errors in the session: without a
     * started one (an API route, a failure before StartSession ran) that redirect could only fail, so the handler is asked again as for a
     * JSON client. Any other answer is kept, a redirect that keeps no data too: the handler saw the request as the client sent it. Judged
     * by the scope the answer is rendered with; a redirect of another copy of the package, without `keepsData`, counts as keeping data.
     */
    const ask = (translator: Translator | undefined, rendering: Container | undefined): { result: unknown; asked: Request } => {
      const result = handlerResult(handler.render(error, request, { debug: showsDebug(failed), translator }));

      if (
        !(error instanceof ValidationError) ||
        !isRedirectResult(result) ||
        sessionStarted(rendering) ||
        (typeof result.keepsData === 'function' && !result.keepsData())
      )
        return { result, asked: request };
      const asked = acceptingJson(request);

      return { result: handlerResult(handler.render(error, asked, { debug: showsDebug(failed), translator })), asked };
    };

    reportError(error, failed, handler);
    if (regionOf(request) === 'island') return renderRegionError(handler, error, request, scope);
    try {
      // In the request's language, when a translator is bound (@marmeon/i18n) — the error page, its title, validation messages.
      const translator = scope?.has(Translator) ? scope.make(Translator) : undefined;
      const { result, asked } = ask(translator, scope);

      if (showsDebug(failed)) {
        const developed = await developmentError(error, result, failed, asked);

        if (developed) return developed;
      }

      // What the failed request read of its body, never more: a validation failure of the body (it was read) that redirects back carries the
      // `_form` field the form was sent with; a failure before any read (a query, a stalled upload) waits on nothing.
      const state = states.get(failed);
      const inputRead = state ? { inputRead: () => state.inputRead?.() } : {};

      // The route only for a redirect, which names it when the session is missing; an error page does not carry it (its page object would show the route).
      return await toResponse(
        result,
        isRedirectResult(result)
          ? { request: asked, route: matched.get(failed), ...inputRead }
          : { request: asked, ...inputRead },
        scope,
      );
    } catch (failure) {
      // Building the error page failed too — most likely a shared prop (the database is down). Once more without
      // the request's scope, so with the error's own props only; server rendering failing is no reason (the browser
      // renders the page then). Only if even that fails: a plain answer rather than none.
      guardedLog(() => logger.error('Rendering the error response failed', { exception: redactor.text(printable(failure)) }));
      // The fallback page is the app's, rendered without the scope: a package document made earlier in this request is not the answer.
      if (scope?.has(RequestNonce)) unmarkPackageDocument(scope.make(RequestNonce));
      try {
        const { result, asked } = ask(undefined, undefined);

        // The request's own jar all the same: a page with a flash message is marked as never stored there.
        const cookies = states.get(failed)?.cookies;

        return await toResponse(result, { request: asked, ...(cookies ? { cookies } : {}) });
      } catch {
        return sizedResponse('Server Error', { status: 500 });
      }
    }
  };

  /**
   * Development only: what replaces the handler's answer to a 5xx — for a page request (a document or a visit) whose
   * answer is the error page, the development error page, rendered without the app's views or SSR (so also when those are
   * what broke); for a JSON error with exception details, the same JSON plus the first `solution`. Undefined otherwise —
   * an app's own handler answer, a 4xx, an action or an upload keep theirs. The page's code is loaded here, never in production.
   */
  const developmentError = async (
    error: unknown,
    result: unknown,
    failed: Request,
    request: Request,
  ): Promise<Response | undefined> => {
    try {
      const solutions = application.container.has(ErrorSolutions) ? application.container.make(ErrorSolutions) : undefined;

      if (isResponse(result)) {
        if (result.status < 500 || !result.headers.get('content-type')?.includes('json')) return undefined;
        const [solution] = (await solutions?.find(error, { app: application })) ?? [];

        if (!solution) return undefined;
        const body = (await result.clone().json()) as Record<string, unknown>;
        const shown = {
          title: redactor.text(solution.title),
          text: redactor.text(solution.text),
          ...(solution.command ? { command: redactor.text(solution.command) } : {}),
          ...(solution.docs ? { docs: solution.docs } : {}),
        };
        // The body is serialised again: the length and the encoding of the one rendered no longer describe it.
        const headers = new Headers(result.headers);

        for (const name of ['content-length', 'content-encoding', 'transfer-encoding']) headers.delete(name);

        return sizedJson({ ...body, solution: shown }, { status: result.status, headers });
      }

      if (
        !isViewResult(result) ||
        result.component !== ERROR_PAGE ||
        result.status < 500 ||
        isActionRequest(request) ||
        request.headers.has(UPLOAD_HEADER)
      )
        return undefined;
      const info = currentRequest();
      const shown = matched.get(failed);
      const route = shown && stands(shown);
      const state = states.get(failed);
      const { errorPageResponse } = await import('./error-page/index.ts');

      return await errorPageResponse(
        {
          error,
          status: isResponseStatus(result.status) ? result.status : 500,
          request: failed,
          requestId: info?.requestId,
          refererRoutePath: failed.headers.has('referer') ? routePatternOf(failed.headers.get('referer')!, failed) : undefined,
          app: application,
          redactor,
          solutions,
          ...(route
            ? {
                route: {
                  name: route.routeName,
                  // The pattern the request was matched by: the parameters are read from it.
                  path: (shown ?? route).path,
                  methods: route.methods,
                  controller: controllerOf(route),
                  // A class by its name, a defineMiddleware() by the name it was given — as route:list shows them.
                  middleware: router.middlewareFor(route).map((middleware) => middleware.name || '(anonymous)'),
                  params: parameters.get(failed) ?? {},
                },
              }
            : {}),
          ...(state ? { body: () => state.input() } : {}),
          recording: info ? recorder?.recording(info) : undefined,
        },
        result.headers,
      );
    } catch (failure) {
      guardedLog(() =>
        logger.error('Rendering the development error page failed', {
          exception: redactor.text(printable(failure, true)),
        }),
      );

      return undefined;
    }
  };

  /**
   * An error in an island's request: no error page — the island shows its fallback. JSON with the status (and, in
   * development, the exception), which `toRegionResponse` marks as the island's `exception`.
   */
  const renderRegionError = (handler: ExceptionHandler, error: unknown, request: Request, scope?: Container): Response => {
    try {
      const translator = scope?.has(Translator) ? scope.make(Translator) : undefined;
      // Never back to a form with the errors flashed (that would write the session): the island has no form.
      const result =
        error instanceof ValidationError
          ? sizedJson({ message: error.message }, { status: 422 })
          : handlerResult(handler.render(error, request, { debug: showsDebug(request), translator }));

      if (isResponse(result)) return result;
      if (isViewResult(result))
        return sizedJson(result.props, {
          status: isResponseStatus(result.status) ? result.status : 500,
          headers: result.headers,
        });
    } catch (failure) {
      guardedLog(() => logger.error('Rendering the error of an island failed', { exception: redactor.text(printable(failure)) }));
    }

    return sizedJson(
      { message: 'Server Error' },
      { status: isThrown(error, HttpError) && isResponseStatus(error.status) ? error.status : 500 },
    );
  };

  /**
   * What a live validation answers when it does not pass: `422` with the named fields' errors in the request's language —
   * JSON, never a page and never back to the form (that would write the session) — or the failure (403, 419, 429, …) as JSON.
   */
  const renderLiveValidationError = (
    handler: ExceptionHandler,
    error: unknown,
    request: Request,
    scope?: Container,
  ): Response => {
    const translator = scope?.has(Translator) ? scope.make(Translator) : undefined;

    if (isThrown(error, ValidationError)) {
      const { message, errors } = translator ? error.translate(translator) : error;

      return Response.json(
        { message, errors },
        { status: 422, headers: { [VALIDATED_HEADER]: (liveValidationFields(request) ?? []).join(',') } },
      );
    }

    reportError(error, request, handler);

    return renderRegionError(handler, error, request, scope);
  };

  // Middleware that needs what the app defines while it boots (a named rate limiter) says so now, not at its first request:
  // a class's method under the internal start-check symbol runs once, for the first route that uses it.
  const verified = new Set<unknown>();

  for (const route of router.routes) {
    for (const middleware of router.middlewareFor(route)) {
      const verify = typeof middleware === 'function' ? (middleware as { [START_CHECK]?: unknown })[START_CHECK] : undefined;

      if (typeof verify !== 'function' || verified.has(middleware)) continue;
      verified.add(middleware);
      (verify as (container: Container, route: string) => void).call(
        middleware,
        container,
        `${route.methods.join('|')} ${route.path}`,
      );
    }
  }

  // Health: answered first — before the request id, the log line, the request channel and every middleware group.
  if (health !== false) {
    const endpoints = createHealthEndpoints(application, container, { path: health, debug, hosts });

    checkHealthPaths(endpoints, router.routes);
    entries.push(
      { methods: ['GET'], pattern: endpoints.path, value: { kind: 'other', run: async () => endpoints.live() } },
      {
        methods: ['GET'],
        pattern: endpoints.readyPath,
        value: { kind: 'other', run: async ({ request }) => endpoints.ready(request) },
      },
    );
  }

  const wrapper: Station['run'] = async ({ request, path, peer }, next) => {
    const header = request.headers.get('x-request-id');
    const requestId = header && REQUEST_ID.test(header) ? header : randomUUID();
    const started = performance.now();
    const info: CurrentRequest = { requestId };

    timing?.begin(info);
    recorder?.begin(info);

    let answer!: Response;

    await runWithRequest(info, async () => {
      // The log line is written inside the request's trace (a tracer's span: its `trace_id` in the line).
      const run = async () => {
        answer = await next();
        try {
          claimResponse(answer, request);
        } catch (error) {
          if (!(error instanceof Error)) throw error;
          answer = await renderError(error, request);
        }

        if (request.method === 'HEAD') answer = headAnswer(answer);
        // Built only when it goes somewhere: with LOG_LEVEL=silent (or warn) neither the line nor its redacted path.
        guardedLog(() => {
          if (logger.enabled?.('info') === false) return;
          const definition = matched.get(request);
          const route = definition && stands(definition).routeName;

          return logger.info(
            `${request.method} ${redactor.path(path, definition?.path ?? refusedBy.get(request))} ${answer.status}`,
            route === undefined
              ? { ms: Math.round(performance.now() - started) }
              : { route, ms: Math.round(performance.now() - started) },
          );
        });
      };

      // Traced only while something listens: otherwise no message is built at all.
      if (requests.hasSubscribers) await traceRequest(request, requestId, peer.parent !== undefined, run, () => answer);
      else await run();
    });

    // In place when the request owns the response (the framework made it, or a middleware copied it already) — else one copy
    // (a response an app may hand out twice, immutable headers).
    const response = request.method === 'HEAD' ? answer : editableResponse(answer);

    response.headers.set('x-request-id', requestId);
    const serverTiming = timing?.header(info, performance.now() - started);

    if (serverTiming) response.headers.set('server-timing', serverTiming);

    return response;
  };

  entries.push({ methods: ['ALL'], pattern: '*', value: { kind: 'other', run: wrapper } });

  /** One request on the `http.request` channel — with the route and controller it matched, and its status. */
  const traceRequest = (
    request: Request,
    requestId: string,
    inProcess: boolean,
    next: () => Promise<void>,
    response: () => Response,
  ): Promise<void> => {
    const region = regionOf(request);
    const message: HttpRequestMessage = {
      ...messageBase(application),
      requestId,
      method: request.method,
      path: new URL(request.url).pathname,
      url: request.url,
      headers: request.headers,
      ...(region ? { region } : {}),
      inProcess,
    };
    const referer = request.headers.get('referer');
    const refererRoutePath = referer ? routePatternOf(referer, request) : undefined;

    if (refererRoutePath !== undefined) message.refererRoutePath = refererRoutePath;

    return trace(requests, message, next, (ended) => {
      const address = matched.get(request);

      if (address) {
        const route = stands(address);
        const name = route.routeName;
        const controller = controllerOf(route);

        if (name !== undefined) ended.route = name;
        ended.routePath = address.path;
        if (controller !== undefined) ended.controller = controller;
      }

      const answer = response();

      ended.status = answer.status;
      // Where it sends the browser: a redirect, the protocol's full reload (409 + x-marmeon-location) — not a failure — or the
      // 204 of a turned-away write.
      const location =
        answer.status === 409
          ? answer.headers.get(LOCATION_HEADER)
          : answer.status >= 300 && answer.status < 400
            ? answer.headers.get('location')
            : answer.status === 204 && answer.headers.has(TURNED_AWAY_HEADER)
              ? answer.headers.get(ACTION_REDIRECT_HEADER)
              : null;

      if (location) {
        ended.location = location;
        const locationRoutePath = routePatternOf(location, request);

        if (locationRoutePath !== undefined) ended.locationRoutePath = locationRoutePath;
      }

      const reload = answer.status === 409 && location ? answer.headers.get(RELOAD_HEADER) : null;

      if (reload) ended.reload = reload;
      const page = pages.get(request);

      if (page) ended.page = page;
      const input = states.get(request)?.inputRead?.();

      if (input) ended.input = input;
    });
  };

  if (clientDir) {
    // The build's hashed files: cached for a year, `immutable`; the `.br`/`.gz` that `marmeon build` wrote next to them by
    // `Accept-Encoding`. Never compressed here — documents least of all (BREACH): that is the proxy's business.
    const assets = serveAssets(clientDir);

    entries.push({
      methods: ['ALL'],
      pattern: '/assets/:rest*',
      value: { kind: 'other', run: async ({ request, path }, next) => (await assets(request, path)) ?? next() },
    });
  }

  const pending = new Set<Promise<void>>();

  /** Runs one request: a fresh container scope, the request state, terminate hooks after the response. */
  const handle = async (
    request: Request,
    remote: string | undefined,
    run: (scope: Container, state: RequestState, onTerminable: OnTerminable) => Promise<Response>,
    parent?: IslandParent,
    rawHeaders?: readonly string[],
  ) => {
    const scope = container.createScope();
    // An island resolved in-process is from where its page's request is from.
    const ip = parent ? addresses.get(parent.request) : clientIp(remote, request.headers.get('x-forwarded-for'), forwardedTrust);

    addresses.set(request, ip);
    // The response's CSP nonce: made only when a document needs it — the same for the header, React and the template.
    const nonce = new RequestNonce();

    scope.instance(RequestNonce, nonce);
    const state = createRequestState(request, {
      maxBodyBytes,
      maxFormFields,
      ip,
      nonce,
      ...(cookieDefaults ? { cookies: cookieDefaults } : {}),
    });

    states.set(request, state);
    scope.instance(CookieJar, state.cookies); // injectable per request
    scope.instance(IncomingRequest, request); // which tab sent it (`x-marmeon-connection`), for the live Broadcaster
    scope.instance(IncomingRawHeaders, { list: rawHeaders }); // what `Headers` joins: a header sent twice, for an endpoint that refuses it
    // Who sent it — for services without `ctx`: `Auth`'s SignedIn event. The header is read only when asked for.
    scope.instance(ClientInfo, {
      ip,
      get userAgent() {
        return request.headers.get('user-agent') ?? undefined;
      },
    });
    const terminable: [MiddlewareHandler<any, any>, HttpContext][] = [];
    // An island's request is read-only: no session write, no cookie, no work after the response — and so is every
    // request resolved in-process for another (an island while its page renders, a layer's base for its deep link).
    const island = regionOf(request) === 'island';
    // A live validation checks input and changes nothing: read-only like an island — no session write (its flash data
    // stays), no cookie, no work after the response; its controller never runs.
    const live = isLiveValidation(request);
    // An upload's target or its bytes: a request beside the page — like a live validation, it never writes the session
    // (flash data meant for the next page stays) or cookies.
    const upload = request.headers.has(UPLOAD_HEADER);
    // Decided by the route that matched, not by the raw path: the table matches the decoded path, so `/%5Fmarmeon/live` reaches
    // the same route and must get the same treatment. (No route matched for a not-found request.)
    const address = matched.get(request);
    const routePath = address?.path;
    // The page behind an address without a prefix: only the page carries `block()`.
    const page = address && stands(address);
    // An event stream (the live stream: `EventSource` asks for `text/event-stream`) stays open beside the page for as long
    // as the tab does: it reads the session to check who listens, never writes it — no cookie, no flash data taken. The live
    // stream's path is read-only by itself: a request without the header (a script, a proxy that drops it) must not
    // start, extend or save a session there either.
    // Security invariant: the client writes the header, so it must not switch off the lock of a route that blocks, nor the writes
    // of any request that is no GET or HEAD (`EventSource` sends only GET). On another GET it does: see
    // docs/session.md#requests-that-only-read. A route that declared it answers JSON only (the MCP endpoint) is no stream whatever the header lists.
    const stream =
      routePath === LIVE_PATH ||
      ((request.method === 'GET' || request.method === 'HEAD') &&
        request.headers.get('accept')?.includes('text/event-stream') === true &&
        page?.blocking === undefined &&
        !answersJsonOnly(page));
    // The tabs' question for the session's epoch: it reads the session, never writes it — it starts none, extends none
    // (a tab becoming visible is no activity), takes no flash data, sets no cookie.
    const epoch = routePath === SESSION_PATH;

    // Marked here, not in their controllers, so that every refusal in front of them is covered too.
    if (epoch || routePath === LIVE_PATH) state.cookies.markNeverStored();
    const readOnly = scope.has(ReadOnly) ? scope.make(ReadOnly) : undefined;
    // Only what the code declares: the matched route, never the request's path (a value in it can be a secret no mask knows).
    const subject = () => {
      const route = matched.get(request);

      return route ? `the route ${redactor.text(routeLabel(route))}` : `a ${request.method} request outside any route`;
    };

    if ((island || parent || live || upload || stream || epoch) && readOnly) {
      const reason = live
        ? `a live validation on ${subject()}`
        : epoch
          ? `the session's epoch on ${subject()}`
          : upload
            ? `an upload on ${subject()}`
            : stream
              ? `an event stream on ${subject()}`
              : island
                ? `an island request on ${subject()}`
                : `a layer's base, resolved for its deep link, on ${subject()}`;
      const rule = live
        ? 'a live validation is read-only — it checks the input and changes nothing: no session, cookies or flash data, no work after the response. Middleware with side effects skips them for it.'
        : epoch
          ? "the session's epoch is read-only — a tab asks it when it becomes visible: no session, cookies or flash data, no work after the response."
          : upload
            ? 'an upload is read-only — it stores a file beside the page: no session, cookies or flash data, no work after the response.'
            : stream
              ? 'an event stream is read-only — it stays open beside the page and only listens: no session, cookies or flash data, no work after the response.'
              : island
                ? undefined
                : "a layer's base is read-only — it renders under the layer for its deep link, beside the layer's own request: it cannot change the session, cookies or flash data, nor defer work after the response. Do that in the layer's own route or an action.";

      readOnly.engage({
        reason,
        strict: strictReadOnly,
        report: (message) => void guardedLog(() => logger.error(message)),
        ...(rule ? { rule } : {}),
      });
      state.cookies.lock((what) => readOnly.permit(what));
      if (scope.has(AfterResponse)) scope.make(AfterResponse).lock((what) => readOnly.permit(what));
    }

    // Resolved while its page renders: its session is a copy of the page request's (`StartSession`).
    if (parent && scope.has(ParentRequest)) scope.make(ParentRequest).adopt(parent.request, parent.scope);

    let response: Response;

    try {
      response = await run(scope, state, (handler, ctx) => terminable.push([handler, ctx]));
      // The router claimed every layer's answer already; this is the second check for an answer that did not pass the router, before the kernel writes into it (queued cookies, cache headers) or sends it.
      claimResponse(response, request);
    } catch (error) {
      response = await renderError(error, request, scope);
    }

    // Redirects, 401 and 403 of an island become its fallback — never a navigation of the page.
    if (island) response = await toRegionResponse(response);
    // A live validation's answer is never cached, and a redirect of its route (a guest-only page) is reported, not followed.
    else if (live) response = await toLiveValidationResponse(response);
    // An action's redirect is reported, not followed — and its answer is never cached.
    else if (isActionRequest(request)) response = await toActionResponse(response, request);
    // A page visit's and an upload target's `fetch` follow redirects and would carry its CSRF header to another origin: that one becomes a full load.
    // After every middleware (session, clear history), which saw the redirect as it was: a marked one becomes a 204 with its address.
    else if (isVisit(request.headers) || upload)
      response = await reportTurnedAway(await leaveForeignRedirect(response, request), request);
    // After every middleware, which may have set a CDN's header on it.
    response = neverStoreFullLoad(response);
    // The answer lies under the URL of a page: a shared cache must never hand it (a 404, say) to that page's visitors.
    if (upload) response = keepUploadAnswer(response);
    // A package's document without a policy of its own — after every middleware, so a route group's or the app's policy came first and stays.
    let defaulted = false;

    if (showedPackageDocument(nonce)) response = withDefaultPolicy(response, nonce.value, () => void (defaulted = true));
    // Cookies queued during the request reach the client whatever the outcome.
    let final = await withQueuedCookies(response, state.cookies);
    // An answer that sets a cookie is one person's: a shared cache that stored it would hand the cookie to the next visitor.
    // The same for the answer of a session, which carries its data (CSRF token, flash data, who is signed in) with or without a cookie.
    const session = state.cookies.markedPrivate;

    if (parent) privateAnswers.set(request, session);
    if (session || final.headers.has('set-cookie')) {
      const kept = keepFromSharedCaches(final);

      final = kept.response;
      const route = matched.get(request);
      const label = route && (route.routeName ?? `${request.method} ${route.path}`);
      // The text names the route as declared, masked: a pattern can hold a secret the code wrote into it.
      const named = route && redactor.text(routeLabel(route));

      if (kept.outcome === 'downgraded' && route && label && sharedCacheWarnings.first(label)) {
        const taken = guardedLog(() =>
          logger.warn(
            privateByBase.has(request)
              ? `The route ${named} asks shared caches to keep its answer, but its layer's base belongs to a session or is private, so the deep link is sent as private. Drop public, or make the base's answer shareable.`
              : `The route ${named} asks shared caches to keep its answer, but the answer ${session ? 'belongs to a session' : 'sets a cookie'}, so it is sent as private. Serve the route without the session (a group without StartSession), or drop public.`,
          ),
        );

        if (!taken) sharedCacheWarnings.forget(label);
      }
    }

    // After every middleware, and after the block above, so its warning about a route that asks for sharing stays.
    if (state.cookies.markedNeverStored) final = keepFromAllCaches(final);

    // Against the answer as it leaves: one made private above is no risk for a nonce.
    if (defaulted) {
      warnIfSharedNonce(
        logger,
        packageCacheWarned,
        matched.get(request),
        (text) => redactor.text(text),
        final,
        "Keep the document private (no cacheControl('public …')), or give its route group a contentSecurityPolicy() without NONCE.",
      );
    }

    if (terminable.length > 0) {
      // After the response is handed to the server — the client does not wait for this work.
      const task = new Promise<void>((resolve) => setImmediate(resolve))
        // Outside of any transaction: work after the response never joins one that was open during the request.
        .then(() => outsideTransaction(() => Promise.all(terminable.map(([handler, ctx]) => handler.terminate!(ctx, final)))))
        .then(
          () => undefined,
          // Masked like text: a message may quote a connection URL or a token — the log context's keys alone would not catch it.
          (error: unknown) => {
            guardedLog(() => logger.error('A terminate hook failed', { exception: redactor.text(printable(error)) }));
            reportLate(error, request, 'terminate');
          },
        );

      pending.add(task);
      void task.finally(() => pending.delete(task));
    }

    // `afterResponse.defer(…)` work: also after the response, one task after the other.
    const deferred = scope.has(AfterResponse) ? scope.make(AfterResponse).take() : [];

    // The headers are out (the session saved, its cookie set): what still runs in this request — a server-rendered page
    // streams on, computing its deferred props — cannot change the session, cookies or work after the response.
    if (!island && !parent && readOnly) {
      readOnly.engage({
        // Read only when a write is refused: masking the path for every page would be work for a line almost never written.
        get reason() {
          return `${subject()} after its response headers were sent (a deferred prop, streamed with the page)`;
        },
        rule: 'the response headers are out — a deferred prop streamed with the page cannot change the session, cookies or flash data, nor defer work after the response. Do that in the controller before it returns the page, or in an action.',
        strict: strictReadOnly,
        report: (message) => void guardedLog(() => logger.error(message)),
      });
      state.cookies.lock((what) => readOnly.permit(what));
      if (scope.has(AfterResponse)) scope.make(AfterResponse).lock((what) => readOnly.permit(what));
    }

    if (scope.has(ResponseLifecycle)) scope.make(ResponseLifecycle).markHeadersSent();
    if (deferred.length > 0) {
      const task = new Promise<void>((resolve) => setImmediate(resolve)).then(async () => {
        for (const work of deferred) {
          try {
            // A boundary: deferred work runs outside of any transaction, also one still open around this request.
            await outsideTransaction(work);
          } catch (error) {
            guardedLog(() =>
              logger.error('Deferred work failed', {
                exception: redactor.text(printable(error, true)),
              }),
            );
            reportLate(error, request, 'after-response');
          }
        }
      });

      pending.add(task);
      void task.finally(() => pending.delete(task));
    }

    return final;
  };

  /** The exception handler's own 404 for a refused island request; the path in a debugging message goes through the redactor. */
  const refuseWith = (request: Request) => (message: string | undefined) =>
    renderError(new HttpError(404, message === undefined ? undefined : redactor.text(message)), request);

  // Unknown paths still pass the global middleware, then end in the exception handler's 404 — an island's request excepted, see refuseIslandRequest.
  const notFound = async ({ request, peer }: Call) =>
    (await refuseIslandRequest(request, undefined, showsDebug(request), refuseWith(request))) ??
    handle(
      request,
      peer.remoteAddress,
      (scope, state, onTerminable) =>
        router.dispatchNotFound(request, {
          resolve: (Class) => scope.make(Class),
          state,
          onTerminable,
          onError: (error) => renderError(error, request, scope),
        }),
      peer.parent,
      peer.rawHeaders,
    );

  const register = (route: RouteDefinition) => {
    const run: Station['run'] = async ({ request, path, params, peer }, next) => {
      // The address of a localized route without its prefix takes no path that starts with a locale: that path is the locale's own, and
      // whatever follows (a fallback, a 404) answers it. Nothing has run, so nothing is logged or matched for it.
      if (forLocale(route, new URL(request.url).pathname) || forFramework(route, path)) return next();
      // Before the route's middleware, the global ones included: see refuseIslandRequest. What the request is called is the route's
      // (the page behind an address), what it is matched by is the address's own pattern (`refusedBy`, `matched`).
      const page = stands(route);

      refusedBy.set(request, route.path);
      const refused = await refuseIslandRequest(request, page, showsDebug(request), refuseWith(request));

      if (refused) return refused;
      // An island's route opened by itself, or an upload's request nothing answers: the global middleware, then a 404 like an
      // unknown path — see islandOpenedByItself and unansweredUpload.
      const notHere =
        islandOpenedByItself(request, page, showsDebug(request)) ?? unansweredUpload(request, route, router, showsDebug(request));

      if (notHere) {
        return handle(
          request,
          peer.remoteAddress,
          (scope, state, onTerminable) =>
            router.dispatchGlobal(
              request,
              () =>
                Promise.reject(new HttpError(404, notHere.message === undefined ? undefined : redactor.text(notHere.message))),
              {
                resolve: (Class) => scope.make(Class),
                state,
                onTerminable,
                onError: (error) => renderError(error, request, scope),
              },
            ),
          peer.parent,
          peer.rawHeaders,
        );
      }

      matched.set(request, route);
      if (debug) parameters.set(request, params);

      return handle(
        request,
        peer.remoteAddress,
        (scope, state, onTerminable) =>
          router.dispatch(
            route,
            { request: request, params: params },
            {
              toResponse: async (result, ctx) => {
                const made = await toResponse(result, ctx, scope);

                // Marked where the route's answer is made, before any middleware outside it can keep the object for another request.
                markResponse(made, request, made.body !== null || made !== result);

                return made;
              },
              resolve: (Class) => scope.make(Class),
              state,
              onTerminable,
              onError: (error) => renderError(error, request, scope),
              urlLocales,
            },
          ),
        peer.parent,
        peer.rawHeaders,
      );
    };

    entries.push({
      methods: [...route.methods],
      pattern: route.localized && urlLocales ? localizedPath(route.path, urlLocales.supported) : route.path,
      value: { kind: 'route', route, run },
    });
  };

  // The framework's routes first, then a guard, then the app's: a path under `/_marmeon/` that no framework route answered
  // is a 404 here, so no wildcard of the app (`/:page{.+}`) can take it. Entries match in registration order against the decoded
  // path (`%5F` reads `_`), so the guard sees the path as the router does; it compares by `isReservedPath` (any case, doubled slash).
  // With a locale without a prefix its address is a page like the others: it stands in `registrationOrder` behind its route and is registered there.
  const withAddresses = router.unprefixedLocale !== undefined;
  const ordered = router.registrationOrder;

  for (const route of ordered) if (router.isFrameworkRoute(route)) register(route);
  entries.push({
    methods: ['ALL'],
    pattern: '*',
    value: { kind: 'other', run: (call, next) => (router.isReservedPath(call.path) ? notFound(call) : next()) },
  });
  for (const route of ordered) if (!router.isFrameworkRoute(route) && (withAddresses || !route.generatedFrom)) register(route);

  // After every route of the app (one on the same path wins). Without a locale bound as unprefixed, before the localized routes' redirecting versions: such a
  // route (`/:page`) would otherwise take `/sitemap.xml`; with one, the addresses without a prefix registered above hand `/sitemap.xml` and
  // `/robots.txt` on (`forFramework`). Only when a route asks for it, and behind the global middleware alone.
  if (listed.length > 0) {
    // Whether another route or the framework answers a URL's path, as written, in a fallback's place.
    const claimed = (route: RouteDefinition, path: string): boolean => {
      if (!router.isFallback(route)) return false;
      if (router.claimedByUrl(path) !== undefined) return true;
      // The address without a locale of a localized fallback answers that path: still the route's own.
      const answering = router.fallbackFor(path);

      return answering !== route && answering?.generatedFrom !== route;
    };
    // The address without a prefix of any localized route: taken when something other than the route itself answers it (an earlier route, the
    // sitemap, a path of the framework). A fallback is judged as above.
    const claimedAddress = (route: RouteDefinition, path: string): boolean => {
      if (router.isFallback(route)) return claimed(route, path);
      const claim = router.claimedByUrl(path);

      return claim !== undefined && !(claim.by === 'route' && claim.route === route);
    };
    const endpoints = createSitemapEndpoints(listed, container, {
      appUrl: appUrl!,
      locales: urlLocales?.supported,
      unprefixed: () => router.unprefixedLocale,
      claimed,
      claimedAddress,
      logger,
      report: (error) =>
        container
          .make(ErrorReports)
          .report(error, { source: 'request', context: { method: 'GET', route: '', path: '/sitemap.xml' } }),
    });
    const answer =
      (answerWith: () => Response | Promise<Response>) =>
      async ({ request, peer }: Call) =>
        (await refuseIslandRequest(request, undefined, showsDebug(request), refuseWith(request))) ??
        handle(
          request,
          peer.remoteAddress,
          (scope, state, onTerminable) => {
            // A public answer carries no cookie, whatever a global middleware queued: a shared cache would hand it to everyone.
            state.cookies.lock(() => false);

            return router.dispatchGlobal(request, answerWith, {
              resolve: (Class) => scope.make(Class),
              state,
              onTerminable,
              onError: (error) => renderError(error, request, scope),
            });
          },
          peer.parent,
          peer.rawHeaders,
        );

    entries.push(
      { methods: ['GET'], pattern: '/sitemap.xml', value: { kind: 'other', run: answer(() => endpoints.sitemap()) } },
      { methods: ['GET'], pattern: '/robots.txt', value: { kind: 'other', run: answer(() => endpoints.robots()) } },
    );
  }

  if (!withAddresses) for (const route of ordered) if (route.generatedFrom) register(route);

  // The fallbacks answer what nothing above took, whatever order the modules loaded in. The build's `/assets` is no page: a missing
  // file is a 404 here, not a page of the fallback a cache would keep. Only with a fallback, so a wildcard of an app sees `/assets`
  // as before.
  const fallbacks = router.fallbacks;

  if (fallbacks.length > 0) {
    entries.push({ methods: ['GET'], pattern: '/assets/:rest*', value: { kind: 'other', run: notFound } });
    for (const route of fallbacks) register(route);
  }

  const table = compileRouteTable(entries);

  // Runs the entries a request matches, one after the other: an entry hands on with `next()`, a request no entry answers is a 404.
  // An `Error` an entry throws is rendered there — the entries before it, the wrapper among them, still run; anything else leaves.
  // A GET entry answers HEAD as well (the table reads it so); the body of a HEAD answer is dropped.
  const dispatch = async (request: Request, peer: Peer): Promise<Response> => {
    const path = requestPath(request.url);
    const matches = table.match(request.method, path)[Symbol.iterator]();
    const step = async (): Promise<Response> => {
      const found = matches.next();

      if (found.done) return notFound({ request, path, params: {}, peer });

      try {
        return await found.value.value.run({ request, path, params: found.value.params, peer }, step);
      } catch (error) {
        if (error instanceof Error) return renderError(error, request);

        throw error;
      }
    };
    const response = await step();

    return request.method === 'HEAD' ? headAnswer(response) : response;
  };

  // Behind a trusted proxy, the URL the client asked for (`X-Forwarded-Proto`/`-Host`). A plain HTML form's PUT, PATCH or
  // DELETE (`_method` in its POST body) is routed as that method.
  //
  // The protocol's version is checked first of all — before the body is read for `_method`, before the router: a request of another
  // version reaches no middleware and no controller.
  const serve = async (request: Request, peer: Peer): Promise<Response> => {
    const forwarded = forwardedRequest(request, peer.remoteAddress, trusts);
    const refused = protocolGate(forwarded);

    if (refused) {
      // The header is the client's: its text is cut and quoted, never trusted.
      const named = JSON.stringify((forwarded.headers.get(PAGE_HEADER) ?? '').slice(0, 32));

      guardedLog(() =>
        logger.info(
          withCode(
            'H1',
            `${forwarded.method} request of the page protocol names version ${named}, this server speaks ${[...SUPPORTED_PROTOCOLS].join(', ')} — answered 409 before any route ran`,
          ),
        ),
      );

      return refused;
    }

    return dispatch(await overrideMethod(forwarded), peer);
  };

  const kernel: HttpKernel = {
    fetch: async (request, connection) => serve(request, peerOf(connection)),
    request: async (input, init, connection) =>
      serve(
        input instanceof Request ? (init ? new Request(input, init) : input) : new Request(absoluteUrl(input.toString()), init),
        peerOf(connection),
      ),
    settle: async () => {
      while (pending.size > 0) await Promise.all(pending);
    },
  };

  return kernel;
}

/** A page object's view, the bytes of each prop's JSON, and what a partial reload asked for — for the `http.request` message. */
function pageSummary(
  request: Request,
  page: PageObject | RegionObject,
  kind: PageSummary['kind'],
  { shared, optional }: PropOrigins,
): PageSummary {
  const props: Record<string, number> = {};

  for (const [key, value] of Object.entries(page.props ?? {})) props[key] = Buffer.byteLength(JSON.stringify(value) ?? '');
  const partial = partialReloadOf(request, page.component);

  return {
    component: page.component,
    props,
    kind,
    ...(partial?.only ? { only: partial.only } : {}),
    ...(partial && partial.except.length > 0 ? { except: partial.except } : {}),
    ...(page.deferredProps ? { deferred: page.deferredProps } : {}),
    ...(shared.length > 0 ? { shared } : {}),
    ...(optional.length > 0 ? { optional } : {}),
  };
}

/**
 * The answer to a HEAD without its body (a GET route answers it too): a copy that has none. The body of the original is locked, and only one that says it can be released (a disk's) is
 * cancelled, through that lock; an app's stream is never read or pulled. The copy
 * carries the `Content-Length` of a body the framework built from a string (`knownLength`) and none else: not for a body-less
 * answer either, because a handler may drop the body on HEAD alone (a file of unknown size), and `0` would then differ from its
 * GET. A length or `transfer-encoding` the route set stays. A copy of an answer with a body is marked for the listener's
 * `Content-Type` ({@link markDroppedBody}).
 */
function headAnswer(answer: Response): Response {
  const headers = new Headers(answer.headers);

  if (!headers.has('content-length') && !headers.has('transfer-encoding')) {
    // Before the lock below: a locked body has no known length.
    const length = knownLength(answer);

    if (length !== undefined) headers.set('content-length', String(length));
  }

  const body = answer.body as (ReadableStream & { [RELEASABLE]?: boolean }) | null;
  const reader = body?.getReader();

  if (body?.[RELEASABLE]) void reader?.cancel().catch(() => {});
  const head = ownResponse(new Response(null, { status: answer.status, statusText: answer.statusText, headers }));

  // The listener gives it the `Content-Type` of the GET's body; an answer made by `headAnswer` already has no body of its own.
  if (body !== null || hasDroppedBody(answer)) markDroppedBody(head);

  return head;
}

/** The peer of a request handed to `fetch`: only the socket's address, and only as a string — nothing else a caller passes counts. */
function peerOf(connection: KernelConnection | undefined): Peer {
  const address = connection?.remoteAddress;
  const raw = connection === undefined ? undefined : nodeRawHeaders.get(connection);
  const rawHeaders = raw === undefined ? {} : { rawHeaders: raw };

  return typeof address === 'string' ? { remoteAddress: address, ...rawHeaders } : rawHeaders;
}

/** The header lines of the connections this module's Node listener made: a caller of `fetch` cannot add to it, whatever object it passes. */
const nodeRawHeaders = new WeakMap<object, readonly string[]>();

/** The URL `request()` asks for: an absolute `http(s)` URL as it is, else a path against `http://localhost`. */
function absoluteUrl(input: string): string {
  return /^https?:\/\//.test(input) ? input : `http://localhost/${input.startsWith('/') ? input.slice(1) : input}`;
}

/** What an island's request answered (after `toRegionResponse`), as the outcome streamed with the page. */
async function regionResultOf(response: Response): Promise<RegionResult> {
  if (response.ok && response.headers.get(REGION_HEADER) === 'island')
    return { status: 'ready', region: (await response.json()) as RegionObject };
  // A new build or a document change: the browser's request of the island reloads the page (as on a client-side visit).
  if (response.status === 409 && response.headers.has(LOCATION_HEADER)) {
    await response.body?.cancel();

    return { status: 'browser' };
  }

  const outcome = response.headers.get(REGION_STATUS_HEADER);

  if (outcome === 'unauthorized' || outcome === 'forbidden') {
    await response.body?.cancel();

    return { status: outcome };
  }

  // A success that is no island: only a marked controller with a 200 or JSON answer of its own gets here (a page it returns throws
  // in render.ts first). It is no island, and nothing of its body is relayed.
  if (response.ok) {
    await response.body?.cancel();

    return { status: 'exception', failure: { status: 404 } };
  }

  let message: string | undefined;

  try {
    const body = (await response.json()) as { message?: unknown };

    if (typeof body.message === 'string') message = body.message;
  } catch {
    // No JSON: the status says enough.
  }

  return { status: 'exception', failure: { status: response.status, ...(message === undefined ? {} : { message }) } };
}

/**
 * The host of the start line: `localhost` for every interface and for 127.0.0.1 (the address `APP_URL`, its mail links, the
 * session cookie and passkeys use; `localhost` reaches 127.0.0.1), else the one listened on (an IPv6 address in brackets).
 * Not when another program holds the same port on `::1` (`shadowed`): `localhost` may reach it, so 127.0.0.1 is named.
 */
function shownHost(host: string | undefined, shadowed: boolean): string {
  if (host === undefined || (host === '127.0.0.1' && !shadowed) || host === '0.0.0.0' || host === '::') return 'localhost';

  return host.includes(':') ? `[${host}]` : host;
}

/**
 * What {@link startServer} takes: the app, where it listens and how it shuts down. Unset values come from {@link ServerConfig};
 * the mode follows `NODE_ENV`, the SSR entry that of the `marmeon()` Vite plugin, and `drainTimeoutMs` defaults to 8 s.
 */
export interface ServeOptions {
  app: Application;
  /** Development: SSR entry relative to `root`. Defaults to the entry of the `marmeon()` Vite plugin. */
  ssrEntry?: string;
  /** Defaults to `ServerConfig.port` (env `PORT`). */
  port?: number;
  /** The interface to listen on. Defaults to `ServerConfig.host` (env `HOST`, default 127.0.0.1). */
  host?: string;
  /**
   * `development` runs Vite's dev server in front of the app (source modules, HMR, `/__open-in-editor`); `production` serves
   * the build. Defaults to `development` only with `NODE_ENV=development` — `production`, a missing `NODE_ENV` or `test`
   * serves the build: never "anything but production". Any other `NODE_ENV` does not start.
   */
  mode?: 'development' | 'production';
  /**
   * How long `close()` waits for work after the responses — `afterResponse.defer(…)` tasks, `terminate` hooks — before
   * it gives up on them (default 8 s; `marmeon serve` exits after 10 s at the latest).
   */
  drainTimeoutMs?: number;
  /**
   * How long an idle keep-alive connection stays open (ms) — above the keep-alive of the proxy in front. Defaults to
   * `ServerConfig.keepAliveTimeoutMs` (env `SERVER_KEEP_ALIVE_TIMEOUT_SECONDS`, default 65). The time to receive a request's headers
   * (`headersTimeout`) is a second longer — between 60 s and the 300 s of `requestTimeout`.
   */
  keepAliveTimeoutMs?: number;
  /**
   * How long `close()` keeps taking requests first, with `/up/ready` at 503 — so a load balancer that learns from its
   * probes sends the next requests elsewhere before this server stops listening. Defaults to `ServerConfig.shutdownDelayMs`
   * (env `SERVER_SHUTDOWN_DELAY_SECONDS`, default 0).
   */
  shutdownDelayMs?: number;
}

/** What `close()` of a {@link RunningServer} takes. */
export interface CloseOptions {
  /** Skip the shutdown delay (`SERVER_SHUTDOWN_DELAY_SECONDS`) — `marmeon serve` on Ctrl+C (SIGINT): nobody routes to a terminal. */
  readonly immediately?: boolean;
}

/**
 * A listening server. `close()` stops it gracefully: readiness (`/up/ready`) answers 503 at once and, for `SERVER_SHUTDOWN_DELAY_SECONDS`
 * seconds, requests are still answered; then no new connections, requests in flight finish, and then the work
 * they deferred until after their response (a reset mail sent by `afterResponse.defer`) finishes too — before the app
 * shuts down and closes its pools.
 */
export interface RunningServer {
  readonly server: Server;
  readonly port: number;
  close(options?: CloseOptions): Promise<void>;
}

/**
 * Starts serving `app` — behind Vite's dev server in development, the build in production — and returns the running
 * server. See docs/deployment.md#building-and-starting.
 */
export async function startServer({
  app,
  ssrEntry,
  port = app.container.has(ServerConfig) ? app.container.make(ServerConfig).port : 3000,
  host = app.container.has(ServerConfig) ? app.container.make(ServerConfig).host : '127.0.0.1',
  mode: chosenMode,
  drainTimeoutMs = 8_000,
  shutdownDelayMs = app.container.has(ServerConfig) ? app.container.make(ServerConfig).shutdownDelayMs : 0,
  keepAliveTimeoutMs = app.container.has(ServerConfig) ? app.container.make(ServerConfig).keepAliveTimeoutMs : 65_000,
}: ServeOptions): Promise<RunningServer> {
  // An unknown NODE_ENV never serves — also where a script changed it after the app booted.
  environmentChecks.check();
  // Before Vite starts: a refused start must not leave a dev server running.
  refuseUndecidedRoutes(app);
  const mode = chosenMode ?? (environment.isDevelopment() ? 'development' : 'production');
  // Node closes an idle keep-alive connection after 5 s; a proxy that keeps its connections longer (nginx's upstream keepalive:
  // 60 s) would send a request on one the app is closing — a 502 now and then — so the app waits longer than the proxy.
  // `headersTimeout` is a second above it, within 60 s and the 300 s of `requestTimeout` (kept: a slow client must not hold a
  // connection longer).
  const server = createServer({
    keepAliveTimeout: keepAliveTimeoutMs,
    headersTimeout: Math.min(300_000, Math.max(60_000, keepAliveTimeoutMs + 1000)),
  });
  const closing = app.container.has(ServerClosing) ? app.container.make(ServerClosing) : undefined;

  // While the server drains (SERVER_SHUTDOWN_DELAY_SECONDS) a keep-alive connection ends after its response: the client's next
  // request opens a new one — which the load balancer, told by the failing readiness, gives to another instance.
  server.prependListener('request', (_req, res) => {
    if (closing?.draining.aborted) res.setHeader('connection', 'close');
  });
  const { root } = app;
  const reportUnanswered = (error: unknown) => {
    const redactor = app.container.has(Redactor) ? app.container.make(Redactor) : new Redactor();

    // The child logger is built inside the guard: a sink that fails to make one must not turn a failed answer into a rejection.
    guardedLog(() =>
      app.container
        .make(Logger)
        .child({ channel: 'http' })
        .error('The server could not answer a request', {
          exception: redactor.text(printable(error, true)),
        }),
    );
  };
  let closeVite: (() => Promise<void>) | undefined;
  let kernel: HttpKernel;
  // The one place that reads the Node connection: the socket's peer goes to the kernel as its `remoteAddress`, and its header
  // lines (name, value, name, …) go along as the socket carried them.
  const requestListener = nodeListener((request, connection, rawHeaders) => {
    nodeRawHeaders.set(connection, rawHeaders);

    return kernel.fetch(request, connection);
  });

  if (mode === 'development') {
    const { vite, renderer } = await createViteDevRenderer({
      root,
      ssrEntry,
      app,
      httpServer: server,
      styles: true,
      // Bound only with NODE_ENV=development: a Vite dev server elsewhere adds nothing.
      devBody: () => (app.container.has(DevDocument) ? app.container.make(DevDocument).body : ''),
      devHead: () => (app.container.has(DevDocument) ? app.container.make(DevDocument).head : ''),
    });

    // Debug mode follows `ServerConfig.debug` — `NODE_ENV=development`, not this mode: Vite asked for elsewhere shows no stack.
    try {
      kernel = createHttpKernel(app, { renderer });
    } catch (error) {
      await vite.close();
      throw error;
    }

    const handle = guarded(requestListener, reportUnanswered);

    // Vite answers module, asset and HMR requests; everything else falls through to the kernel.
    server.on('request', (req, res) => vite.middlewares(req, res, () => handle(req, res)));
    closeVite = () => vite.close();
  } else {
    const renderer = await createProductionRenderer({ root });

    kernel = createHttpKernel(app, { renderer, clientDir: join(root, 'dist/client') });
    server.on('request', guarded(requestListener, reportUnanswered));
  }

  let closed: Promise<void> | undefined;
  const close = ({ immediately = false }: CloseOptions = {}) => (closed ??= shutdown(immediately));
  const shutdown = async (immediately: boolean) => {
    // Not ready from now on — and, for SERVER_SHUTDOWN_DELAY_SECONDS, still answering what the load balancer sends until it notices.
    closing?.drain();
    if (shutdownDelayMs > 0 && !immediately) await new Promise((resolve) => setTimeout(resolve, shutdownDelayMs));
    // Responses that stay open (live streams) end first: `server.close()` waits for every connection, and a tab never
    // closes its stream by itself — it connects to the next server instead.
    closing?.close();
    const stopped = new Promise<void>((resolve) => server.close(() => resolve()));

    server.closeIdleConnections();
    // A connection whose response is ending now (a live stream just closed) turns idle only afterwards — sweep those up too.
    const sweep = setInterval(() => server.closeIdleConnections(), 50);

    // Vite's HMR WebSocket is an upgraded socket: neither `close()` nor `closeAllConnections()` ends it,
    // so the server would wait forever for an open browser tab. Closing Vite closes its clients.
    await closeVite?.();
    await stopped;
    clearInterval(sweep);
    // The requests are answered; what they deferred until after their response (a mail, a terminate hook) still runs —
    // and needs the app's pools, which the caller closes next. Bounded: a hanging task must not block the exit.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const settled = await Promise.race([
      kernel.settle().then(() => true),
      new Promise<false>((resolve) => (timer = setTimeout(() => resolve(false), drainTimeoutMs))),
    ]);

    clearTimeout(timer);
    if (!settled) {
      const logger = app.container.make(Logger);

      guardedLog(() =>
        logger.warn(`Work after responses still ran ${drainTimeoutMs} ms after the server closed; shutting down anyway`),
      );
    }
  };

  // Every interface beside a program on 127.0.0.1 (macOS): said before listening — a cluster's primary said it for its workers.
  const beside = cluster.isWorker ? undefined : await heldOnLoopback(port, host);

  if (beside) {
    const logger = app.container.make(Logger);

    guardedWarn(logger, beside);
  }

  // 127.0.0.1 beside a program on `::`/`::1`: `localhost` may reach that program — said before listening (a worker only names 127.0.0.1).
  const shadow = await shadowedLocalhost(port, host);

  if (shadow && !cluster.isWorker) {
    const logger = app.container.make(Logger);

    guardedWarn(logger, shadow);
  }

  // Before the port accepts connections: what the app needs ready for its first request (the live backend's subscription).
  try {
    if (app.container.has(ServerServing)) {
      const logger = app.container.make(Logger);

      await app.container
        .make(ServerServing)
        .begin((deadlineMs) =>
          guardedLog(() =>
            logger.warn(`A start-up task did not finish within ${deadlineMs} ms; the server starts without waiting for it`),
          ),
        );
    }
  } catch (error) {
    await closeVite?.();
    throw error;
  }

  return new Promise((resolve, reject) => {
    // A port that is taken (EADDRINUSE) or not allowed (EACCES): the start fails with Node's error — not an uncaught exception,
    // and without a Vite left running.
    const failed = (error: Error) => void (closeVite?.() ?? Promise.resolve()).finally(() => reject(error));

    server.once('error', failed);
    server.listen(port, host, () => {
      server.off('error', failed);
      // The port it got — `0` asks the system for a free one.
      const listening = (server.address() as { port?: number } | null)?.port ?? port;
      const routes = app.container.make(Router).routes.length;
      const packages = app.packages.length ? `, packages: ${app.packages.join(', ')}` : '';
      // The environment as the framework reads it: `in production (APP_ENV=staging)` — APP_ENV as the configuration read it.
      const serving = mode === 'development' ? "Vite's dev server" : 'the build';
      const named = app.container.has(EnvironmentConfig) ? app.container.make(EnvironmentConfig).app : undefined;

      const logger = app.container.make(Logger);

      guardedLog(() =>
        logger.info(
          `Marmeon in ${environment.describe(process.env, named)} on http://${shownHost(host, shadow !== undefined)}:${listening} (${serving}; ${routes} routes, ${app.modules.length} modules${packages})`,
        ),
      );
      resolve({ server, port: listening, close });
    });
  });
}
