import { Html, Redactor, type ErrorCode } from '@marmeon/core';
import { ISLAND_CONTROLLER, withCode } from '@marmeon/core/internal';
import {
  formatAccessProblems,
  isEveryone,
  isScoped,
  openBindings,
  RouteAccessError,
  routeAccess,
  type AccessProblem,
} from './access.ts';
import { ANSWER_SLOT, AnswerSlot, closeAnswerSlot } from './after-authorize-answer.ts';
import { buildWithNew } from './default-resolver.ts';
import { HttpError } from './errors.ts';
import { addsConflicts, addsOf, claimedAnswer, runPipeline, type AddsConflict } from './middleware.ts';
import { GLOBAL, MiddlewareGroups } from './middleware-groups.ts';
import { createRequestState, lowerBodyLimit, type RequestState } from './request.ts';
import { isLiveValidation, liveValidationFields, VALIDATED_HEADER } from './live-validation.ts';
import { answeredMethods, localizedPath, shownMethods } from './route-table.ts';
import {
  authorizeRequest,
  nothingToValidate,
  redirectsQuery,
  refuseQuery,
  unauthorized,
  validateRequest,
  ValidationError,
  type RequestDefinition,
  type ValidationHook,
} from './request-definition.ts';
import { isResponse, ownResponse, sizedJson, sizedResponse } from './response.ts';
import { isFallbackDefinition, Route, type RegistrarAudit } from './route.ts';
import { RouteDefinition } from './route-definition.ts';
import type { UrlLocales } from './url-locales.ts';
import type { CheckRouteName, RouteArgs, RouteNameInput } from './routes.ts';
import type {
  AnyAction,
  AnyMiddleware,
  ClassResolver,
  ControllerClass,
  HttpContext,
  HttpMethod,
  MiddlewareHandler,
} from './types.ts';
import { localLocation } from './local-location.ts';
import {
  ANONYMOUS_REST,
  anonymousRestOf,
  holdsDotSegment,
  matchParams,
  restSegmentProblem,
  tokenizePattern,
  type PatternToken,
} from './pattern.ts';
import { requestPath } from './request-path.ts';
import { restParam, restShape } from './rest-path.ts';
import { fillPath, namesLocaleSegment, toSearchParams, urlFor, withoutLocale, type Query } from './url.ts';

/** A module's route file. Nothing is registered until a `Router` loads it. */
export interface RouteDefinitions {
  readonly register: (Route: Route) => void;
}

/**
 * Declares a route file without touching global state, so re-importing it
 * (tests, Vite HMR) never registers routes twice. See docs/routing.md#route-files.
 */
export function defineRoutes(register: (Route: Route) => void): RouteDefinitions {
  return { register };
}

/**
 * A request a package answers in the route's place (`router.intercept(…)`): it runs the route's middleware, bindings and
 * `authorize` (403), then the interceptor answers; the controller is never built. @marmeon/storage answers upload targets
 * this way, so who may submit a form may upload its files. A claimed request that is a live validation too answers 400.
 */
export interface RouteInterceptor {
  /** Whether this request is the interceptor's (a header it looks for). */
  claims(request: Request): boolean;
  answer(ctx: HttpContext, request: RequestDefinition | undefined, resolve: ClassResolver): Response | Promise<Response>;
}

interface RouterOptions {
  /** Default class resolution when `dispatch` gets none. Defaults to building with `new`. */
  resolve?: ClassResolver;
}

export interface DispatchInput {
  request: Request;
  params: Record<string, string>;
}

/**
 * @internal A part of `ResponseContext`. The parsed query of a page's request (`defineRequest({ query })`), for the page object: the fields the URL set
 * (without defaults) and the defaults — so the browser never parses a URL itself (`useQueryState`).
 */
export interface PageQuery {
  readonly values: Readonly<Record<string, unknown>>;
  readonly defaults: Readonly<Record<string, unknown>>;
}

/** @internal The router's: what a response factory gets besides the result: the request — and, behind a query schema, its parsed query. */
export interface ResponseContext {
  readonly request: Request;
  readonly pageQuery?: PageQuery | undefined;
  /** The path values the router matched for `route`, before middleware and bindings — present for a result a route made. */
  readonly routeParams?: Readonly<Record<string, string>> | undefined;
  /** The route's parsed body (`ctx.input()`) — present for a result a route made, absent for an error or a result outside a route. */
  readonly input?: (() => Promise<Record<string, unknown>>) | undefined;
  /** The route the request was dispatched to — present for a result a route made, and for a redirect the exception handler returns for a matched request; absent otherwise (any other error page, a 404, a request refused before it matched). */
  readonly route?: RouteDefinition | undefined;
  /** The route's body if something read it already, else `undefined` — never reads it: a response that only wants to look (the form a refused request came from) must not wait on a body. Present for a route's result and for an error's, absent outside a request. */
  readonly inputRead?: (() => Record<string, unknown> | undefined) | undefined;
}

/** Turns a handler result into a Response. Needs only the request, so errors outside a route can use it too. */
export type ResponseFactory = (result: unknown, ctx: ResponseContext) => Response | Promise<Response>;

export interface DispatchOptions {
  toResponse?: ResponseFactory;
  /** Builds controller and middleware classes for this request, e.g. from a request-scoped container. */
  resolve?: ClassResolver;
  /**
   * Query, input and cookies of this request. The kernel creates it, so it can add
   * queued cookies to any response — error pages included. Created here otherwise.
   */
  state?: RequestState;
  /** Collects middleware with a `terminate` hook, to run once the response is sent. */
  onTerminable?: (handler: MiddlewareHandler<any, any>, ctx: HttpContext) => void;
  /** Turns errors into responses inside the pipeline, so outer middleware still applies (see `runPipeline`). */
  onError?: (error: unknown, ctx: HttpContext) => Response | Promise<Response>;
  /** The locales a localized route's URL can name; the route without its locale redirects with them (`Route.localized()`). `dispatch` reads `unprefixed` too: its value, also none, replaces the bound one. @internal */
  urlLocales?: UrlLocales | undefined;
}

/**
 * Lets `load()` take routes under `/_marmeon/`, which belong to the framework (docs/routing.md#the-frameworks-paths), and
 * exempts them from the access rule. A plain `Symbol()`, not in the registry: nothing but this module's export can make one
 * that matches, and the framework's packages reach it through `@marmeon/router/internal`, not the package's index.
 * @internal
 */
export const FRAMEWORK_ROUTES: unique symbol = Symbol('marmeon.router.framework');

/** The path prefix only routes loaded with {@link FRAMEWORK_ROUTES} may use. */
const RESERVED_PREFIX = '/_marmeon';

/** A path to match, and how a route's fixed text is spelled in it where that differs from the pattern. */
type Reading = readonly [path: string, text?: (text: string) => string];

/** Whether a decoded path is one a fallback may be given: the rule the rest parameter reads a request with, segment by segment. */
function isCanonical(path: string): boolean {
  // A lone surrogate is not a path any request could carry.
  if (!path.startsWith('/') || !path.isWellFormed()) return false;

  return (
    path === '/' ||
    path
      .slice(1)
      .split('/')
      .every((segment) => restSegmentProblem(segment) === undefined)
  );
}

/** Fixed text of a pattern as a fully encoded path holds it. */
const encodedText = (text: string): string =>
  text
    .replace(/%[0-9a-f]{2}/gi, (escape) => escape.toUpperCase())
    .replace(/[@+,:;=&$]/g, encodeURIComponent)
    .replace(/%(?![0-9A-Fa-f]{2})/g, '%25');

/**
 * The ways the server's matching may see a decoded path. There are several because `@`, `+` and the like stand in a URL as
 * they are or percent-encoded, and `requestPath` keeps each as written: first the path as a browser sends it (a bare `%` as
 * typed, then as `%25`), last as `url()` writes it, with encoded parameter values and the fixed text of the route as it stands.
 * Not among them: a URL typed by hand that mixes the spellings in its parameter values, between two or inside one, or that
 * writes an escape in lower case (`%3a`).
 */
function readingsOf(path: string): readonly Reading[] {
  const segments = path.slice(1).split('/');
  const read = (write: (segment: string) => string) => requestPath(`/${segments.map(write).join('/')}`);
  const sent = (segment: string) => encodeURI(segment).replaceAll('?', '%3F').replaceAll('#', '%23');
  const typed = read((segment) => sent(segment).replace(/%25(?![0-9A-Fa-f]{2})/g, '%'));

  // A map: an ordinary path is the same string three times, and is asked once.
  return [
    ...new Map<string, Reading[1]>([
      [typed, undefined],
      [read(sent), undefined],
      [read(encodeURIComponent), encodedText],
    ]),
  ];
}

/**
 * The one reading of the path of a URL as written (no query), beside it decoded, or `undefined` for one that does not decode or
 * is not canonical. `%2F` stays as written in the decoded path, as the server matches it: it splits no segment.
 */
function readUrlPath(path: string): { readonly decoded: string; readonly reading: Reading } | undefined {
  try {
    const decoded = path
      .split('/')
      .map((segment) => decodeURIComponent(segment.replace(/%2f/gi, '%252F')))
      .join('/');

    return isCanonical(decoded) ? { decoded, reading: [requestPath(path)] } : undefined;
  } catch {
    return undefined;
  }
}

/** The health check's paths with no configuration: what an app without `@marmeon/server` assumes. */
const DEFAULT_HEALTH_PATHS: readonly string[] = ['/up', '/up/ready'];

/**
 * The locale without a prefix that `urlLocales` holds, if any. One that is none of its `supported` ones (a wrong spelling, another
 * case) would send every page to a prefix that no request carries, so every reader of it throws.
 */
function unprefixedOf(urlLocales: UrlLocales | undefined): string | undefined {
  const value = urlLocales?.unprefixed;

  if (value === undefined) return undefined;
  if (!urlLocales!.supported.includes(value))
    throw new Error(
      `The locale without a prefix [${value}] is none of the supported ones (${urlLocales!.supported.join(', ')}).`,
    );

  return value;
}

const isReserved = (path: string): boolean => {
  const lower = path.toLowerCase();

  return lower === RESERVED_PREFIX || lower.startsWith(`${RESERVED_PREFIX}/`);
};

export interface LoadOptions {
  /** Middleware group of these routes (`web`, `api`). */
  group?: string;
  /** Path prefix for all of them, e.g. `/api`. */
  prefix?: string;
  /** @internal */
  framework?: typeof FRAMEWORK_ROUTES;
}

/** Turns an action's result into a response: a `Response` as it is, nothing as 204, a string as text, an `Html` as HTML, everything else as JSON. */
export const defaultToResponse: ResponseFactory = (result) => {
  if (isResponse(result)) return result;
  if (result === undefined || result === null) return ownResponse(new Response(null, { status: 204 }));
  // A string is text, never markup: a route that echoes input must not become reflected XSS. Markup is an `Html`.
  if (typeof result === 'string') return sizedResponse(result, { headers: { 'content-type': 'text/plain; charset=utf-8' } });
  if (result instanceof Html)
    return sizedResponse(Html.prototype.toString.call(result), { headers: { 'content-type': 'text/html; charset=utf-8' } });

  return sizedJson(result);
};

/** Masks secrets in the paths the router names in its errors: a webhook's token must not reach a log. */
const shown = new Redactor();
const showPath = (route: RouteDefinition): string => shown.path(route.path, route.path);

/** What {@link Router.checkRoutes} runs on a route: it throws to refuse it. */
export type RouteCheck = (route: RouteDefinition, resolve: ClassResolver) => void;

/**
 * What {@link Router.beforeMiddleware} runs at every dispatch of a route: it throws to answer the request with that error. `request` is
 * the object the middleware see as `ctx.request`.
 */
export type RouteStartHook = (
  route: RouteDefinition,
  pipeline: readonly AnyMiddleware[],
  resolve: ClassResolver,
  request: Request,
) => void;

/** What {@link Router.checkPipelines} asks of every route's middleware list: a finding refuses the start, `undefined` accepts. */
export type PipelineCheck = (route: RouteDefinition, pipeline: readonly AnyMiddleware[]) => PipelineFinding | undefined;

/** One refusal of a {@link PipelineCheck}. The message carries no code; `code` and `docs` are shown beside it. */
export interface PipelineFinding {
  readonly message: string;
  readonly code: ErrorCode;
  readonly docs?: string;
}

/** A route whose middleware list a {@link PipelineCheck} refused (see {@link Router.pipelineProblems}). */
export interface PipelineProblem extends PipelineFinding {
  readonly route: RouteDefinition;
}

/** A route whose middleware declares a key twice (see {@link Router.middlewareProblems}). */
export interface MiddlewareProblem extends AddsConflict {
  readonly route: RouteDefinition;
}

/** Routes that keep `second` from answering a method: `first` (and, for kind `forms`, `others`) is registered before it and takes its path (see {@link Router.routeConflicts}). */
export interface RouteConflict {
  readonly first: RouteDefinition;
  /** The further earlier routes that, with `first`, take the path of `second` (kind `forms`); empty for the other kinds. */
  readonly others: readonly RouteDefinition[];
  readonly second: RouteDefinition;
  /** The methods that never reach `second`; a route that answers `GET` answers `HEAD` too, so `HEAD` is listed only where `GET` is not. */
  readonly methods: readonly HttpMethod[];
  /**
   * `same-path`: both have the same path. `rest`: `first` ends in a rest parameter (`/:path*`) that takes the path of `second`.
   * `optional`: `first` ends in an optional parameter and answers the path of `second` with or without it. `forms`: `second` ends
   * in an optional parameter, and `first` and `others` take its path with and without it.
   */
  readonly kind: 'same-path' | 'rest' | 'optional' | 'forms';
}

/**
 * A route pattern with its parameter names taken out: `/notes/:id` and `/notes/:note` have the same shape, `/notes/:id{[0-9]+}`
 * does not. Two routes of one shape and one method are the same address.
 *
 * @internal
 */
export function routeShape(path: string): string {
  return shapeOf(tokenizePattern(path));
}

function shapeOf(tokens: readonly PatternToken[]): string {
  return tokens
    .map((token) =>
      'text' in token
        ? token.text
        : `/:${token.constraint === undefined ? '' : `{${token.constraint}}`}${token.optional ? '?' : ''}${token.rest ? '*' : ''}`,
    )
    .join('');
}

/**
 * The shapes of the paths a route pattern answers: one, or two when its last parameter is optional — `/a/:x?` answers `/a` and
 * `/a/:`, as the route table matches it. Only the last parameter may be optional (`patternProblem`).
 */
function shapeForms(path: string): readonly string[] {
  const tokens = tokenizePattern(path);
  const last = tokens.at(-1);

  if (last === undefined || 'text' in last || !last.optional) return [shapeOf(tokens)];

  return [shapeOf(tokens.slice(0, -1)), shapeOf([...tokens.slice(0, -1), { ...last, optional: false }])];
}

/**
 * One line per conflict, naming the earlier route or routes and the later one, each with where it was registered; `path` lets a caller redact the path. The same
 * line shape serves any case where one route keeps another from answering.
 *
 * @internal
 */
export function describeRouteConflict(
  { first, others, second, methods, kind }: RouteConflict,
  path: (route: RouteDefinition) => string = showPath,
): string {
  const where = (route: RouteDefinition) => (route.site ? ` (${route.site})` : '');
  const named = (route: RouteDefinition) => `${route.methods.join('|')} ${path(route)}${where(route)}`;
  const own = second.methods.join('|');
  const shown = second.generatedFrom
    ? `${own} ${path(second)}${where(second)}, the address without a locale of ${path(second.generatedFrom)},`
    : `${own} ${path(second)}${where(second)}`;
  const reached = answeredMethods(second.methods);
  const taken = answeredMethods(methods);
  const dead = [...reached].every((method) => taken.has(method));
  const which = dead ? 'never answers' : `never answers for ${methods.join('|')}`;
  const fix = `change the path of one of them${dead ? '' : ' (or the methods of one of them)'}. See docs/routing.md#route-order.`;

  if (kind === 'forms') {
    const all = [first, ...others].map(named);

    return `${shown} ${which}: ${all.slice(0, -1).join(', ')} and ${all.at(-1)} take its path with and without the optional parameter and are registered first — ${fix}`;
  }

  const why =
    kind === 'rest'
      ? 'takes the rest of that path'
      : kind === 'optional'
        ? 'answers that path too (its last parameter is optional)'
        : 'has the same path';

  return `${shown} ${which}: ${named(first)} ${why} and is registered first — ${fix}`;
}

/** A route as {@link Router.routeConflicts} compares it. */
interface SeenRoute {
  readonly route: RouteDefinition;
  /** Its place in the registration order. */
  readonly order: number;
  readonly answers: ReadonlySet<string>;
  /** The shape of its path; a localized route's first segment is `/:{locale}`, no free parameter: it answers the app's locales alone. */
  readonly shape: string;
  /** The shapes of the paths it answers: two with an optional last parameter. */
  readonly forms: readonly string[];
  /** For a route that ends in a rest parameter, the shape before it: the route answers that and every path below it. */
  readonly prefix: string | undefined;
  /**
   * Neither localized nor the address without a locale of a localized route: a first parameter of it takes every value. The address
   * hands a path that starts with a locale on (`forLocale` in the kernel), so it takes none of them.
   */
  readonly plain: boolean;
  /** For a localized route, its shape and forms with the locale read as a free parameter, as an earlier plain route reads them. */
  readonly plainShape: string | undefined;
  readonly plainForms: readonly string[] | undefined;
}

function seenRoute(route: RouteDefinition, order: number): SeenRoute {
  const localized = route.localized === true;
  const own = localized ? route.path.replace(/^\/:locale/, '') : route.path;
  // A pattern that can be empty (`/:page?`) answers `/`.
  const forms = shapeForms(own).map((form) => (localized ? `/:{locale}${form}` : form || '/'));
  const shape = localized ? `/:{locale}${routeShape(own)}` : routeShape(own);

  return {
    route,
    order,
    answers: answeredMethods(route.methods),
    shape,
    forms,
    prefix: shape.endsWith('/:*') ? shape.slice(0, -3) : undefined,
    plain: !localized && route.generatedFrom === undefined,
    plainShape: localized ? routeShape(route.path) : undefined,
    plainForms: localized ? shapeForms(route.path) : undefined,
  };
}

/**
 * Whether `earlier` answers every path of the shape `form` — by the same shape or by its rest parameter. `plainForm` is that form
 * of a localized route with the locale read as a free parameter: an earlier plain route (`/:lang/about`) answers it in every locale.
 * `locales` are the app's locales in the URL.
 */
function takesForm(
  earlier: SeenRoute,
  form: string,
  plainForm: string | undefined,
  locales: readonly string[] | undefined,
): boolean {
  // An address without a locale hands a path that starts with a locale on (`forLocale` in the kernel): a form whose first segment
  // may be one still answers those paths.
  if (earlier.route.generatedFrom !== undefined && mayStartWithLocale(form, locales)) return false;
  const covers = (shape: string) =>
    earlier.forms.includes(shape) ||
    (earlier.prefix !== undefined && (shape === earlier.prefix || shape.startsWith(`${earlier.prefix}/`)));

  return covers(form) || (plainForm !== undefined && earlier.plain && covers(plainForm));
}

/** Whether a path of the shape `shape` can start with a locale: its first segment is a parameter or one of `locales`. */
function mayStartWithLocale(shape: string, locales: readonly string[] | undefined): boolean {
  const first = shape.split('/')[1] ?? '';

  return first.startsWith(':') || (locales?.includes(first) ?? false);
}

/** How one earlier route takes every path of a later one. */
function conflictKind(first: SeenRoute, second: SeenRoute): RouteConflict['kind'] {
  if (first.shape === second.shape || (first.plain && first.shape === second.plainShape)) return 'same-path';

  // Not the same shape, and every form taken: by the rest parameter, or by the two forms of an optional last parameter.
  return first.prefix === undefined ? 'optional' : 'rest';
}

function compareOrders(a: readonly SeenRoute[], b: readonly SeenRoute[]): number {
  for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i]!.order !== b[i]!.order) return a[i]!.order - b[i]!.order;

  return a.length - b.length;
}

/** One line per conflict: the route, the key and both layers; `path` lets a caller redact the path. @internal */
export function describeMiddlewareProblem(
  { route, key, first, second }: MiddlewareProblem,
  path: (route: RouteDefinition) => string = showPath,
): string {
  const named = (layer: MiddlewareProblem['first']) => `"${layer.name}"`;

  return (
    `${route.methods.join('|')} ${path(route)}: ${named(first)} and ${named(second)} both add "${key}" to the context. ` +
    'Remove one of them: two calls of authenticate() are two middleware, and a route runs both. See docs/middleware.md#listed-twice.'
  );
}

/**
 * Who answers a path: `route` (an app's, a package's or a locale-free address of a localized one), `framework` (a path the
 * server keeps for itself), or `invalid` (a path no fallback would ever get, which is refused as taken). See
 * docs/routing.md#asking-whether-a-path-is-taken.
 */
export type PathClaim =
  | { readonly by: 'route'; readonly route: RouteDefinition }
  | { readonly by: 'framework'; readonly reason: 'reserved' | 'assets' | 'sitemap' | 'health' }
  | { readonly by: 'invalid' };

export class Router {
  readonly #routes: RouteDefinition[] = [];
  /** The route without its locale, for each localized GET route: it redirects to the visitor's language. */
  readonly #unprefixed = new Map<RouteDefinition, RouteDefinition>();
  /** The addresses without a locale that belong to a localized fallback: they sit with the fallbacks, not among the routes. */
  readonly #fallbackVariants = new WeakSet<RouteDefinition>();
  /** The address of the unprefixed locale of each localized route, any method: it answers the page itself, once `UrlLocales.unprefixed` is bound. */
  readonly #defaultAddresses = new Map<RouteDefinition, RouteDefinition>();
  /** The addresses in {@link Router.#defaultAddresses} that belong to a localized fallback. */
  readonly #fallbackDefaults = new WeakSet<RouteDefinition>();
  /** The fallback of each slot, by {@link fallbackSlots}: one per prefix and kind. */
  readonly #fallbackSlots = new Map<string, RouteDefinition>();
  #snapshot: readonly RouteDefinition[] | undefined;
  /** The locales a localized route's first segment can name and the one without a prefix, once `@marmeon/i18n` binds them; the owner's object, read at every call, never copied. None before. */
  #urlLocales: UrlLocales | undefined;
  /** The paths the server's health check answers; before `@marmeon/server` binds them, the default ones. */
  #healthPaths: readonly string[] = DEFAULT_HEALTH_PATHS;
  readonly #resolve: ClassResolver;
  /** The routes loaded with {@link FRAMEWORK_ROUTES}. A private set: `RouteDefinition.reserved` is a field an app could write. */
  readonly #framework = new WeakSet<RouteDefinition>();
  /** The access problems of the routes `dispatch` has seen, so a request costs a lookup. */
  readonly #judged = new WeakMap<RouteDefinition, AccessProblem[]>();
  #byName = new Map<string, RouteDefinition>();
  /** Middleware groups and the global stack — packages and apps add to them while booting. */
  readonly middleware = new MiddlewareGroups();
  readonly #validationHooks: ValidationHook[] = [];
  readonly #interceptors: RouteInterceptor[] = [];
  readonly #routeChecks: RouteCheck[] = [];
  readonly #startHooks: RouteStartHook[] = [];
  readonly #pipelineChecks: PipelineCheck[] = [];
  readonly #startChecks: (() => readonly PipelineFinding[])[] = [];

  /** @internal Built by the container. */
  constructor(options: RouterOptions = {}) {
    this.#resolve = options.resolve ?? buildWithNew;
  }

  /** A frozen snapshot: pushing a route into it cannot get one past the checks made at load. */
  get routes(): readonly RouteDefinition[] {
    return (this.#snapshot ??= Object.freeze([...this.#routes]));
  }

  /**
   * The routes in the order the server registers them: the framework's paths under `/_marmeon/` first, so no parameter or
   * wildcard route of an app matches ahead of them. The order inside each group is the order of loading. The fallbacks are
   * not in it — {@link Router.fallbacks} has them, and the server registers them after everything else. With a locale without a
   * prefix bound, the address of that locale stands right behind its route and the redirecting variants are left out.
   *
   * @internal
   */
  get registrationOrder(): readonly RouteDefinition[] {
    const routes = this.#routes.filter((route) => !isFallbackDefinition(route));

    if (this.#unprefixedLocale !== undefined) {
      // The address of the unprefixed locale is a page like the others: it sits right behind its route, so the order of the route files holds for it too.
      const placed = (list: readonly RouteDefinition[]) =>
        list.flatMap((route) => [route, ...(this.#defaultAddresses.has(route) ? [this.#defaultAddresses.get(route)!] : [])]);

      return [...placed(routes.filter((route) => route.reserved)), ...placed(routes.filter((route) => !route.reserved))];
    }

    // The routes without a locale come last: a route of the app always wins, and they answer only what would be a 404 otherwise.
    const variants = [...this.#unprefixed.values()].filter((variant) => !this.#fallbackVariants.has(variant));

    return [...routes.filter((route) => route.reserved), ...routes.filter((route) => !route.reserved), ...variants];
  }

  /**
   * The routes `Route.fallback()` made, and the address without a locale of each localized one, the one under the longest prefix
   * first: the server registers them after every other route, so they answer what nothing else takes. With a locale without a
   * prefix bound, the address of that locale replaces the redirecting variant.
   *
   * @internal
   */
  get fallbacks(): readonly RouteDefinition[] {
    const addresses =
      this.#unprefixedLocale === undefined
        ? [...this.#unprefixed.values()].filter((variant) => this.#fallbackVariants.has(variant))
        : [...this.#defaultAddresses.values()].filter((address) => this.#fallbackDefaults.has(address));

    return [...this.#routes.filter(isFallbackDefinition), ...addresses].sort(fallbackOrder);
  }

  /** Whether `Route.fallback()` made the route; a definition built by hand never is. @internal */
  isFallback(route: RouteDefinition): boolean {
    return isFallbackDefinition(route);
  }

  /**
   * Whether a route, a package or the framework already answers `path` — the decoded path with its leading `/`, as a
   * fallback's `'/' + ctx.params.path` — so a slug can be refused before it is saved. A path no fallback would get (empty,
   * dot or `\` segments, a trailing `/`) is `{ by: 'invalid' }`, never free. A route that answers the path typed as it is or as
   * `url()` writes it takes it. See docs/routing.md#asking-whether-a-path-is-taken.
   */
  claimedBy(path: string): PathClaim | undefined {
    // A value that is no string (a JavaScript caller's `undefined`) is no path anyone could take: refused, not free.
    if (typeof path !== 'string' || !isCanonical(path)) return { by: 'invalid' };

    return this.#claim(path, readingsOf(path));
  }

  /**
   * {@link Router.claimedBy} for the path of a URL as written (still percent-encoded, no query): the caller knows the address, so
   * no other spelling is asked. One that does not decode is `invalid`.
   *
   * @internal
   */
  claimedByUrl(path: string): PathClaim | undefined {
    const url = readUrlPath(path);

    return url ? this.#claim(url.decoded, [url.reading]) : { by: 'invalid' };
  }

  /** Who takes a canonical path: the framework by `decoded`, else the first route that answers one of its `readings`. */
  #claim(decoded: string, readings: readonly Reading[]): PathClaim | undefined {
    if (isReserved(decoded)) return { by: 'framework', reason: 'reserved' };
    if (decoded === '/assets' || decoded.startsWith('/assets/')) return { by: 'framework', reason: 'assets' };
    if ((decoded === '/sitemap.xml' || decoded === '/robots.txt') && this.#routes.some((route) => route.inSitemap))
      return { by: 'framework', reason: 'sitemap' };
    // The server answers these before any route; a path of its own (a moved health check) counts like the default.
    if (this.#healthPaths.includes(decoded)) return { by: 'framework', reason: 'health' };
    const route = this.#answering(
      this.registrationOrder.filter((candidate) => candidate.methods.includes('GET')),
      readings,
    );

    return route && { by: 'route', route: route.generatedFrom ?? route };
  }

  /**
   * The fallback that answers the path of a URL as written, as {@link Router.claimedByUrl} takes it, in the order the server
   * tries them: the one under the longest prefix. `undefined` for a path no fallback is given (not canonical, or none under its prefix).
   *
   * @internal
   */
  fallbackFor(path: string): RouteDefinition | undefined {
    const url = readUrlPath(path);

    // The rest parameter refuses a segment that holds a slash.
    return url && !/%2f/i.test(path) ? this.#answering(this.fallbacks, [url.reading]) : undefined;
  }

  /**
   * @internal `@marmeon/i18n` tells the router the locales a localized route's URL can name, and the one that has no prefix, while
   * the app boots. `registrationOrder`, `fallbacks`, `urlFor`, `dispatch` and {@link Router.claimedBy} read them. The owner holds the values; the router reads them at every call and never copies them. The
   * kernel binds again when an app supplies `UrlLocales` without `@marmeon/i18n`. Unbound, any first segment may be a locale.
   */
  bindUrlLocales(urlLocales: UrlLocales): void {
    this.#urlLocales = urlLocales;
  }

  /**
   * @internal `@marmeon/server` tells the router the paths of the health check (none when it is off), while the app boots, for
   * {@link Router.claimedBy}. The kernel binds again because its `health` option may override
   * the configuration. Unbound, the default `/up` and `/up/ready` count.
   */
  bindHealthPaths(paths: readonly string[]): void {
    this.#healthPaths = paths;
  }

  /** @internal The locale whose pages have no prefix, when the app has one; read from the bound `UrlLocales` at every call, never kept. Where {@link urlFor} finds it. */
  get unprefixedLocale(): string | undefined {
    return this.#unprefixedLocale;
  }

  get #unprefixedLocale(): string | undefined {
    return unprefixedOf(this.#urlLocales);
  }

  /** @internal The app's locales, once bound; the other thing {@link urlFor} needs to refuse an address without a prefix that starts with one. */
  get locales(): readonly string[] | undefined {
    return this.#urlLocales?.supported;
  }

  /**
   * The first of `routes` that answers a GET of the path, as the server would match it: a localized route by the pattern the
   * server registers ({@link localizedPath}). `readings` are tried in order, each against every route.
   */
  #answering(routes: readonly RouteDefinition[], readings: readonly Reading[]): RouteDefinition | undefined {
    // Not bound (an app without `@marmeon/i18n`): any first segment may be a locale, so a localized route claims every one.
    const supported = this.#urlLocales?.supported;
    const unprefixed = this.#unprefixedLocale !== undefined;

    for (const [reading, text] of readings) {
      // A path that starts with a locale is that locale's, never the address of the unprefixed one.
      const ofLocale = unprefixed && supported !== undefined && namesLocaleSegment(reading, supported);

      for (const route of routes) {
        if (ofLocale && route.generatedFrom !== undefined) continue;
        const pattern = route.localized && supported !== undefined ? localizedPath(route.path, supported) : route.path;

        if (matchParams(pattern, reading, text) !== undefined) return route;
      }
    }

    return undefined;
  }

  /**
   * Whether a request path lies under `/_marmeon/` — in any case, with a doubled leading slash counted as one. The server
   * answers such a path no framework route took with a 404 before any route of an app is tried.
   *
   * @internal
   */
  isReservedPath(path: string): boolean {
    return isReserved(path.replace(/^\/+/, '/'));
  }

  /** Whether the route was loaded by the framework itself (`load({ framework: FRAMEWORK_ROUTES }, …)`); nothing an app sets can make it so. @internal */
  isFrameworkRoute(route: RouteDefinition): boolean {
    return this.#framework.has(route);
  }

  /**
   * The routes that do not say who may call them, and the open ones that bind a record by its key. Nothing is enforced here:
   * the kernel and the CLI refuse them. See docs/authorization.md#every-route-decides.
   *
   * @internal
   */
  accessProblems(): AccessProblem[] {
    return this.#routes.flatMap((route) => this.#problemsOf(route));
  }

  /** What `accessProblems()` says of one route; none for the framework's own. */
  #problemsOf(route: RouteDefinition): AccessProblem[] {
    // The route without its locale decides nothing: it only redirects to the localized route, which answers for itself.
    if (this.#framework.has(route) || route.generatedFrom) return [];
    const checks = routeAccess(route);

    if (checks.length === 0) return [{ kind: 'undecided', route }];
    if (!checks.every(isEveryone)) return [];
    const write = !route.methods.every((method) => method === 'GET' || method === 'HEAD');

    return openBindings(route).map((binding) => ({
      kind: 'open-binding',
      route,
      param: binding.param,
      binder: binding.binder.name,
      write,
    }));
  }

  load(...definitions: RouteDefinitions[]): this;
  load(options: LoadOptions, ...definitions: RouteDefinitions[]): this;
  load(...args: (LoadOptions | RouteDefinitions)[]): this {
    const [first, ...rest] = args;
    const options = first && !('register' in first) ? first : {};
    const definitions = (first && 'register' in first ? args : rest) as RouteDefinitions[];

    const audit: RegistrarAudit[] = [];
    let sealed = false;
    const root = new Route(
      (route) => {
        // A route added once the files have run (a stored registrar, an async register function) would have skipped every check made at load.
        if (sealed)
          throw new Error(
            `A route was registered after its routes were loaded${route.site ? ` (${route.site})` : ''}: register routes synchronously, inside the defineRoutes() callback.`,
          );
        this.#routes.push(route);
        this.#snapshot = undefined;
      },
      {
        prefix: options.prefix ?? '/',
        namePrefix: '',
        middleware: [],
        group: options.group,
        audit,
      },
    );
    const before = this.#routes.length;

    try {
      for (const definition of definitions) {
        const returned: unknown = definition.register(root);

        if (typeof (returned as { then?: unknown } | undefined)?.then === 'function') {
          throw new Error(
            'defineRoutes() takes a synchronous function: routes registered after its first await would escape the checks made at load.',
          );
        }
      }
    } finally {
      sealed = true;
    }

    const dropped = audit.find((entry) => !entry.used);

    if (dropped) {
      if (dropped.method === 'afterAuthorize') {
        throw new Error(
          `Route.afterAuthorize() at ${dropped.site ?? 'a route file'} made a registrar that never registered a route: its hook applies only to routes registered through the registrar it returns — keep it in a constant (const shared = Route.afterAuthorize(…)) and register through that.`,
        );
      }

      throw new Error(
        `Route.authorize() at ${dropped.site ?? 'a route file'} made a registrar that never registered a route: its check applies only to routes registered through the registrar it returns — keep it in a constant (const admin = Route.authorize(…)) and register through that. A condition belongs around the whole \`Route.authorize(…)…\` call, not around the routes after it.`,
      );
    }

    if (options.framework === FRAMEWORK_ROUTES) {
      // The exemption is for the framework's own paths alone: a marker in the wrong hands cannot open `/admin`.
      for (const route of this.#routes.slice(before)) {
        if (!isReserved(route.path)) {
          throw new Error(
            `${route.methods.join('|')} ${showPath(route)}: only routes under /_marmeon/ load as the framework's own — give this one a decision with Route.authorize(…).`,
          );
        }

        route.reserved = true;
        this.#framework.add(route);
      }
    }

    // Compared lowercase and against the marker itself, not truthiness: a path that looks like the framework's must fail closed.
    if (options.framework !== FRAMEWORK_ROUTES) {
      for (const route of this.#routes.slice(before)) {
        if (isReserved(route.path)) {
          throw new Error(
            `${route.methods.join('|')} ${route.path}: paths under /_marmeon/ belong to the framework — give the routes of an app or a package a prefix of their own. See docs/routing.md#the-frameworks-paths.`,
          );
        }
      }
    }

    // A binder that ignores `binding.scope` would find a record of another parent; untyped code gets past the type that refuses it.
    for (const route of this.#routes.slice(before)) {
      const unscoped = unscopedBinder(route);

      if (unscoped) throw unscoped;
    }

    // Nothing a request does (`ctx.route`) may change a route for the requests after it.
    for (const route of this.#routes.slice(before)) route.seal();
    for (const route of this.#routes.slice(before)) {
      if (!route.localized) continue;
      // For every method: which of the two addresses answers is decided per request, by what the owner of the locales has bound.
      const address = new RouteDefinition({
        methods: route.methods,
        path: withoutLocale(route.path),
        action: unprefixedAction,
        middleware: [],
        namePrefix: '',
        group: route.group,
        site: route.site,
        generatedFrom: route,
      });

      address.seal();
      this.#defaultAddresses.set(route, address);
      if (isFallbackDefinition(route)) this.#fallbackDefaults.add(address);
      if (!route.methods.includes('GET')) continue;
      const variant = new RouteDefinition({
        methods: ['GET'],
        path: withoutLocale(route.path),
        action: unprefixedAction,
        middleware: [],
        namePrefix: '',
        group: route.group,
        site: route.site,
        generatedFrom: route,
      });

      variant.seal();
      this.#unprefixed.set(route, variant);
      if (isFallbackDefinition(route)) this.#fallbackVariants.add(variant);
    }

    this.#checkFallbacks(this.#routes.slice(before));
    for (const route of this.#routes.slice(before)) if (route.inSitemap) checkSitemapRoute(route);
    this.#indexNames();
    for (const route of this.#routes.slice(before)) for (const check of this.#routeChecks) check(route, this.#resolve);

    return this;
  }

  /**
   * Runs `check` on every route loaded so far and on each one loaded later, as it loads — what it throws stops the start. For
   * packages, while booting.
   *
   * @internal
   */
  checkRoutes(check: RouteCheck): this {
    this.#routeChecks.push(check);
    for (const route of this.#routes) check(route, this.#resolve);

    return this;
  }

  /**
   * Runs `hook` at every dispatch of a route, before its first middleware, with the route's whole middleware list (global, group,
   * route) — synchronously; what it throws answers the request like the error of a middleware. For packages, while booting.
   *
   * @internal
   */
  beforeMiddleware(hook: RouteStartHook): this {
    this.#startHooks.push(hook);

    return this;
  }

  /**
   * Asks `check` about the middleware list of every route when {@link Router.pipelineProblems} is called: the kernel and
   * `marmeon check` refuse the start for each finding. For packages, while booting.
   *
   * @internal
   */
  checkPipelines(check: PipelineCheck): this {
    this.#pipelineChecks.push(check);

    return this;
  }

  /**
   * Asks `check` for findings that belong to no route when {@link Router.startProblems} is called, after every provider has booted: the
   * kernel refuses the start for each one. The build-phase checks of `marmeon check` register the app only and do not ask; a check that builds a kernel does. For packages, while booting.
   *
   * @internal
   */
  checkStart(check: () => readonly PipelineFinding[]): this {
    this.#startChecks.push(check);

    return this;
  }

  /** What the {@link Router.checkStart} checks refuse. @internal */
  startProblems(): PipelineFinding[] {
    return this.#startChecks.flatMap((check) => check());
  }

  /**
   * Runs `hook` before every body schema validates (after `authorize`; a submit and a live validation alike) — it may replace
   * input values with what the schema expects (see {@link ValidationHook}). For packages, while booting.
   */
  beforeValidation(hook: ValidationHook): this {
    this.#validationHooks.push(hook);

    return this;
  }

  /** Whether an interceptor answers this request in its route's place. @internal */
  isIntercepted(request: Request): boolean {
    return this.#interceptors.some((interceptor) => interceptor.claims(request));
  }

  /** Answers requests an interceptor claims in the route's place (see {@link RouteInterceptor}). For packages, while booting. */
  intercept(interceptor: RouteInterceptor): this {
    this.#interceptors.push(interceptor);

    return this;
  }

  /** @internal Used by the redirect, signed-URL and test helpers. */
  findByName(name: string): RouteDefinition | undefined {
    return this.#byName.get(name);
  }

  /**
   * Everything a route runs, in order: global middleware, its group's, then its own.
   * Listed twice (a group's and the route's), a middleware runs once, at its first place.
   */
  middlewareFor(route: RouteDefinition): readonly AnyMiddleware[] {
    // Worked out once per route (every request of it needs the same list) — again only after a group changed.
    const cached = this.#middlewareOf.get(route);

    if (cached?.version === this.middleware.version) return cached.list;
    const list = this.#pipelineOf(route);

    this.#middlewareOf.set(route, { version: this.middleware.version, list });

    return list;
  }

  /**
   * The list a route runs, layer by layer: the router's global, then `declared.global`, the router's group, `declared[group]`, the
   * route's own. As at boot, where the app's definition is appended after the framework's own. Deduplicated at the first place.
   */
  #pipelineOf(
    route: RouteDefinition,
    declared: Partial<Record<string, readonly AnyMiddleware[]>> = {},
  ): readonly AnyMiddleware[] {
    const group = route.group;
    const all = [
      ...this.middleware.get(GLOBAL),
      ...(declared[GLOBAL] ?? []),
      ...(group ? this.middleware.get(group) : []),
      ...(group ? (declared[group] ?? []) : []),
      ...route.middleware,
    ];

    return Object.freeze([...new Set(all)]);
  }

  /**
   * The routes whose middleware has two layers that declare the same key in `adds` (`authenticate()` in a group and again on a
   * route): which route, which key, and both layers. The kernel and `marmeon check` refuse them at start.
   *
   * @internal
   */
  middlewareProblems(): MiddlewareProblem[] {
    return this.#routes.flatMap((route) => addsConflicts(this.middlewareFor(route)).map((conflict) => ({ route, ...conflict })));
  }

  /**
   * What the {@link Router.checkPipelines} checks refuse, per route: the kernel and `marmeon check` stop the start with it. `declared`
   * is what the app's definition lists for `global` and for a group (`web`, `api`): an app that is registered and not booted has not
   * handed it to the router yet, so `marmeon check` passes it here.
   *
   * @internal
   */
  pipelineProblems(declared: Partial<Record<string, readonly AnyMiddleware[]>> = {}): PipelineProblem[] {
    if (this.#pipelineChecks.length === 0) return [];

    return this.#routes.flatMap((route) => {
      const pipeline = Object.keys(declared).length === 0 ? this.middlewareFor(route) : this.#pipelineOf(route, declared);

      return this.#pipelineChecks.flatMap((check) => {
        const finding = check(route, pipeline);

        return finding === undefined ? [] : [{ route, ...finding }];
      });
    });
  }

  /**
   * The routes that can never answer: an earlier one has the same method and the same path (parameter names aside), or earlier
   * ones take every path it has — with and without an optional last parameter. Loaded routes come in the order of registration,
   * the routes without a locale last; the framework's own paths are left out. Nothing is refused here: `marmeon check` and the
   * kernel warn.
   *
   * @internal
   */
  routeConflicts(): RouteConflict[] {
    const conflicts: RouteConflict[] = [];
    /** The routes seen so far in registration order. */
    const before: SeenRoute[] = [];
    // A route of HEAD alone answers HEAD: it takes HEAD from a later GET route, and an earlier GET route takes it from it.

    for (const route of this.registrationOrder) {
      if (this.#framework.has(route)) continue;
      const seen = seenRoute(route, before.length);
      /** The methods that never reach the route, by the earlier routes that take them. */
      const taken = new Map<string, { readonly by: readonly SeenRoute[]; readonly methods: HttpMethod[] }>();

      for (const method of answeredMethods(route.methods)) {
        const by: SeenRoute[] = [];

        // Each form of the route's path goes to the earliest route that answers it: in registration order, so a report names it and not a later one that is dead itself.
        for (const [index, form] of seen.forms.entries()) {
          const taker = before.find(
            (earlier) =>
              earlier.answers.has(method) &&
              // The routes without a locale of two localized routes clash because the routes themselves do, which is reported once.
              !(route.generatedFrom && earlier.route.generatedFrom) &&
              takesForm(earlier, form, seen.plainForms?.[index], this.#urlLocales?.supported),
          );

          if (taker === undefined) {
            by.length = 0;
            break;
          }

          if (!by.includes(taker)) by.push(taker);
        }

        if (by.length === 0) continue;
        by.sort((a, b) => a.order - b.order);
        const key = by.map((earlier) => earlier.order).join(',');

        if (!taken.has(key)) taken.set(key, { by, methods: [] });
        taken.get(key)!.methods.push(method);
      }

      const found = [...taken.values()].sort((a, b) => compareOrders(a.by, b.by));

      for (const { by, methods } of found) {
        const [first, ...others] = by as [SeenRoute, ...SeenRoute[]];

        conflicts.push({
          first: first.route,
          others: others.map((earlier) => earlier.route),
          second: route,
          methods: shownMethods(methods),
          kind: others.length > 0 ? 'forms' : conflictKind(first, seen),
        });
      }

      before.push(seen);
    }

    return conflicts;
  }

  readonly #middlewareOf = new WeakMap<RouteDefinition, { readonly version: number; readonly list: readonly AnyMiddleware[] }>();

  /**
   * The URL of a named route: path parameters filled in, the rest — and `query` —
   * in the query string. Names and parameters are checked against the generated `Routes`.
   *
   * ```ts
   * router.url('user-profile.show', { user: 7 }, { tab: 'links' })   // → /users/7?tab=links
   * ```
   */
  url<const N extends RouteNameInput>(name: CheckRouteName<N>, ...[params, query]: RouteArgs<N>): string {
    return urlFor(this, name, params, query as Query | undefined);
  }

  /**
   * Runs a matched route through its middleware pipeline and action.
   * @internal
   */
  dispatch(route: RouteDefinition, given: DispatchInput, options: DispatchOptions = {}): Promise<Response> {
    let input = given;
    const rest = restShape(route.path);

    // Security invariant: a value that leaves its segment once decoded (`..%2F..%2Fsecret` is `../../secret`) would leave the file path
    // or storage key a controller builds from it, or a URL as the WHATWG parser reads it (`holdsDotSegment`); other URL parsers read
    // more, so a URL is built with `encodeURIComponent`. Checked here, where every value arrives (the kernel and direct callers), and as
    // a string, so a JS caller's array or boxed string is read too. Before the rest block, so no redirect answers for such a value.
    const refuses = (params: DispatchInput['params'], except?: string) =>
      Object.entries(params).some(([name, value]) => name !== except && value !== undefined && holdsDotSegment(String(value)));
    const refused = () => this.dispatchGlobal(given.request, () => Promise.reject(new HttpError(404)), options);

    if (refuses(given.params, rest?.name)) return refused();

    if (rest) {
      // Security invariant: the value is worked out from the raw path, never from the server's match (`%2F` and `//host` would
      // reach the controller as paths of this site), and it replaces whatever a caller passed under that name.
      const url = new URL(given.request.url);
      const found = restParam(route.path, url.pathname, given.request.method, url.search, given.params);

      if (found.kind === 'refused') return this.dispatchGlobal(given.request, () => Promise.reject(new HttpError(404)), options);
      if (found.kind === 'redirect') {
        return this.dispatchGlobal(
          given.request,
          () => ownResponse(new Response(null, { status: 301, headers: { location: found.location } })),
          options,
        );
      }

      // A trailing `/*` has no name: its value serves the redirects of a localized route and never reaches `ctx.params`.
      input = { request: given.request, params: { ...given.params, [rest.name]: found.value } };
      // The value the router read from the raw path is checked like the others.
      if (refuses(input.params)) return refused();
    }

    // Read at every request from what the owner of the locales holds (the options' wins, also with none): nothing about the mode is kept here.
    const urlLocales = options.urlLocales ?? this.#urlLocales;
    let unprefixed: string | undefined;

    try {
      unprefixed = options.urlLocales !== undefined ? unprefixedOf(options.urlLocales) : this.#unprefixedLocale;
    } catch (error) {
      return Promise.reject(error);
    }

    const from = route.generatedFrom;
    const isAddress = from !== undefined && this.#defaultAddresses.get(from) === route;

    // In the mode the redirecting variant answers like the address does: a kernel that registered it before the mode was bound must not send a visitor round in a loop.
    if (from !== undefined && (isAddress || this.#unprefixed.get(from) === route) && unprefixed !== undefined) {
      // A path that starts with a locale is that locale's own, never this address's: a page of the route is no answer to it.
      if (namesLocaleSegment(new URL(input.request.url).pathname, urlLocales!.supported))
        return this.dispatchGlobal(input.request, () => Promise.reject(new HttpError(404)), options);

      // The address of the unprefixed locale is the route itself: it answers as the route does, in that locale.
      return this.#dispatchMatched(from, { request: input.request, params: { ...input.params, locale: unprefixed } }, options);
    }

    // The address has no answer of its own without the mode.
    if (isAddress) return this.dispatchGlobal(input.request, () => Promise.reject(new HttpError(404)), options);
    if (route.localized && unprefixed !== undefined && input.params.locale === unprefixed)
      return this.#redirectToDefaultAddress(route, input, options, urlLocales!.supported);

    return this.#dispatchMatched(route, input, options);
  }

  /**
   * The page at its own prefix, for the locale without one (`/de/about`): a GET or HEAD goes to the page's address with a 301, any
   * other method is a 404 — one page, one address. Only the global middleware runs: no session, no cookie, no check answers it. The target
   * is the route's pattern filled with the matched values, each encoded, and the query — never the path of the request, so no
   * `//host` or `/\\host` can become the `Location`. The `max-age` keeps a browser from holding the 301 for good, which a switch
   * back would turn into a loop. Where the address would start with a locale (`/de/EN` for a user named `EN` → `/EN`), the prefix is
   * its address: the page answers itself, for any method.
   */
  #redirectToDefaultAddress(
    route: RouteDefinition,
    input: DispatchInput,
    options: DispatchOptions,
    supported: readonly string[],
  ): Promise<Response> {
    const method = input.request.method.toUpperCase();
    const { locale: _locale, ...values } = input.params;
    let path: string | undefined;

    try {
      path = fillPath(route.routeName ?? route.path, withoutLocale(route.path), values).path;
    } catch {
      // `dispatch` refuses values that hold a dot segment before this runs; this keeps the 404 should `fillPath` throw for another reason.
      path = undefined;
    }

    if (path !== undefined && namesLocaleSegment(path, supported)) return this.#dispatchMatched(route, input, options);

    return this.dispatchGlobal(
      input.request,
      () => {
        if (path === undefined || (method !== 'GET' && method !== 'HEAD')) throw new HttpError(404);

        return ownResponse(
          new Response(null, {
            status: 301,
            headers: { location: localLocation(path, new URL(input.request.url).search), 'cache-control': 'max-age=3600' },
          }),
        );
      },
      options,
    );
  }

  /** What `dispatch` does once the rest of the path is read: the route's bindings, checks and action behind its middleware. */
  #dispatchMatched(route: RouteDefinition, input: DispatchInput, options: DispatchOptions): Promise<Response> {
    const state = options.state ?? createRequestState(input.request);
    // Whoever calls dispatch directly (a custom server) gets no way around the rules the kernel enforces at start.
    const unscoped = unscopedBinder(route);

    if (unscoped) return Promise.reject(unscoped);
    // Judged once per route: a route's checks and bindings are frozen when it is registered.
    let problems = this.#judged.get(route);

    if (problems === undefined) this.#judged.set(route, (problems = this.#problemsOf(route)));
    if (problems.length > 0) return Promise.reject(new RouteAccessError(formatAccessProblems(problems, { path: showPath })));
    const anonymousRest = input.params[ANONYMOUS_REST];

    if (anonymousRest === undefined) anonymousRestOf.delete(input.request);
    else anonymousRestOf.set(input.request, anonymousRest);
    // Frozen, flat: a layer extends the context with next({…}) and cannot assign to it (deep values stay as they are).
    const ctx: HttpContext = Object.freeze({
      ...state,
      request: input.request,
      params: Object.freeze(Object.fromEntries(Object.entries(input.params).filter(([key]) => key !== ANONYMOUS_REST))),
      route,
      [ANSWER_SLOT]: new AnswerSlot(),
    });
    // Security invariant: the values come from the URL path only (`input.params`, the router's own match) — never `finalCtx.params`,
    // which holds the bound records after `bindParams`, and never a value a middleware added.
    const paramNames = new Set(
      tokenizePattern(route.path).flatMap((token) => ('name' in token && token.name !== ANONYMOUS_REST ? [token.name] : [])),
    );
    const routeParams = Object.freeze(
      Object.fromEntries(Object.entries(input.params).filter(([key, value]) => paramNames.has(key) && typeof value === 'string')),
    );
    // Before any middleware: the CSRF check reads a form's body, so the limit has to hold already.
    const tooLarge = route.bodyLimit === undefined ? undefined : lowerBodyLimit(input.request, route.bodyLimit);
    const toResponse = options.toResponse ?? defaultToResponse;
    const resolve = options.resolve ?? this.#resolve;

    // The kernel marks and claims answers with this same `Request`, so a layer's answer is claimed for the token the kernel checks.
    const run = () =>
      runPipeline(
        ctx,
        this.middlewareFor(route),
        async (afterMiddleware) => {
          try {
            // No bindings, checks or interceptor for the route without its locale: it answers with the redirect and nothing else.
            if (route.generatedFrom)
              return redirectToLocale(route.generatedFrom, afterMiddleware, options.urlLocales, input.params[ANONYMOUS_REST]);
            // Bindings after the middleware (authentication answers before a 404 could tell what exists),
            // before `authorize` (which may look at the bound record).
            const finalCtx: HttpContext = route.bindings.length
              ? Object.freeze({ ...afterMiddleware, params: Object.freeze(await bindParams(route, afterMiddleware, resolve)) })
              : afterMiddleware;
            const { action } = route;

            // The registrar's checks come first and answer before anything else does — interceptor, live validation and handler
            // alike — so there is no second way into a route that skips them.
            for (const check of route.checks) {
              if ((await check(finalCtx, resolve)) !== true) throw unauthorized();
            }

            // The request's own `authorize` is the last decision. Only then do the hooks run: what they share about a bound record
            // never reaches an answer to somebody who may not see it, whichever of the paths below answers.
            const request = isControllerClass(action) ? action.request : undefined;

            if (request) await authorizeRequest(request, finalCtx, resolve);
            // A middleware's deferred answer (see answerAfterAuthorize) goes out here: after the last decision, before anything that
            // acts or shares — hooks, interceptor, live validation, handler. Nothing below runs while one is pending.
            const deferred = closeAnswerSlot(finalCtx);

            if (deferred) return deferred();
            for (const hook of route.afterAuthorize) await hook(finalCtx, resolve);
            // An interceptor or a live validation: the controller is never built, `handle` never runs.
            const interceptor = this.#interceptors.find((candidate) => candidate.claims(finalCtx.request));

            if (interceptor) {
              // The middleware took this request for a live validation — `throttle()` holds one to the route's limit without
              // counting it — so no interceptor may answer it: an upload target would get past the route's limit.
              if (isLiveValidation(finalCtx.request))
                throw new HttpError(
                  400,
                  'A live validation (x-marmeon-validate) is answered by its route’s validation, never by an interceptor such as an upload target.',
                );

              // An interceptor answers before any validation: a query the request refuses is refused here too.
              if (request) await refuseQuery(request, finalCtx);

              return interceptor.answer(finalCtx, request, resolve);
            }

            const live = liveValidationFields(finalCtx.request);

            if (live) {
              const method = finalCtx.request.method;

              if (!isControllerClass(action) || !action.request || method === 'GET' || method === 'HEAD' || live.length === 0)
                throw nothingToValidate();
              await validateRequest(action.request, finalCtx, resolve, {
                only: live,
                hooks: this.#validationHooks,
                authorized: true,
              });

              return ownResponse(
                new Response(null, {
                  status: 204,
                  headers: { [VALIDATED_HEADER]: live.join(','), 'cache-control': 'no-store' },
                }),
              );
            }

            let result: unknown;
            let pageQuery: PageQuery | undefined;

            if (isControllerClass(action)) {
              // REPR: authorize and validate before the controller is even built.
              let handlerCtx: HttpContext = finalCtx;

              if (action.request) {
                const { body, query } = await validateRequest(action.request, finalCtx, resolve, {
                  hooks: this.#validationHooks,
                  authorized: true,
                });

                if (query) {
                  const method = finalCtx.request.method;

                  // A URL with an invalid or unknown field may go to its canonical form instead (GET and HEAD); a signed URL with such a key answers 400 (see `redirectsQuery`).
                  if (
                    action.request.queryOptions?.onInvalid === 'redirect' &&
                    (method === 'GET' || method === 'HEAD') &&
                    redirectsQuery(action.request, query, finalCtx.query)
                  ) {
                    return canonicalRedirect(finalCtx.request, query.canonical);
                  }

                  pageQuery = { values: query.canonical, defaults: query.defaults };
                }

                handlerCtx = Object.freeze({
                  ...finalCtx,
                  ...(action.request.schema ? { body } : {}),
                  ...(query ? { query: query.value as unknown as URLSearchParams } : {}),
                });
              }

              try {
                result = await (resolve(action) as unknown as { handle: (ctx: HttpContext) => unknown }).handle(handlerCtx);
              } catch (error) {
                // A ValidationError of the handler (`failOnDuplicate()`'s 422) gets the request's `messages` and `attributes` too.
                throw action.request ? withRequestLabels(error, action.request) : error;
              }
            } else {
              result = await action(finalCtx);
            }

            return toResponse(result, Object.freeze({ ...finalCtx, routeParams, ...(pageQuery ? { pageQuery } : {}) }));
          } finally {
            // Every other way out closes the slot too, so a late offer gets `false` and its middleware answers at once.
            closeAnswerSlot(afterMiddleware);
          }
        },
        { owner: input.request, resolve, onTerminable: options.onTerminable, onError: options.onError },
      );
    // Before the first middleware, so whatever a package decides about the route holds for the global middleware too.
    // The answer of `onError` is claimed like the ones inside the pipeline: a handler that keeps its answer cannot hand it to a second request.
    const answerError = (error: unknown): Promise<Response> =>
      options.onError
        ? Promise.resolve()
            .then(() => options.onError!(error, ctx))
            .then((answer) => claimedAnswer(answer, input.request, 'The error handler'))
        : Promise.reject(error);
    const start = () => {
      const pipeline = this.middlewareFor(route);

      try {
        for (const hook of this.#startHooks) hook(route, pipeline, resolve, input.request);
      } catch (error) {
        return answerError(error);
      }

      return run();
    };

    // A declared length over the limit, or a body read before the match that is over it, ends the request with the 413 before any middleware.
    return tooLarge ? tooLarge.then(start, answerError) : start();
  }

  /**
   * A request no route matched: it still passes the global middleware (security
   * headers, request logging, …), then ends in a 404.
   * @internal
   */
  dispatchNotFound(request: Request, options: Omit<DispatchOptions, 'toResponse'> = {}): Promise<Response> {
    return this.dispatchGlobal(request, () => Promise.reject(new HttpError(404)), options);
  }

  /**
   * Runs `answer` behind the global middleware only (no group: no session, no CSRF), as the kernel's own endpoints
   * (`/sitemap.xml`) do.
   *
   * @internal
   */
  dispatchGlobal(
    request: Request,
    answer: (ctx: HttpContext) => Response | Promise<Response>,
    options: Omit<DispatchOptions, 'toResponse'> = {},
  ): Promise<Response> {
    const state = options.state ?? createRequestState(request);
    const ctx = Object.freeze({ ...state, request, params: Object.freeze({}) }) as unknown as HttpContext;

    return runPipeline(ctx, this.middleware.get(GLOBAL), async (afterMiddleware) => answer(afterMiddleware), {
      owner: request,
      resolve: options.resolve ?? this.#resolve,
      onTerminable: options.onTerminable,
      onError: options.onError,
    });
  }

  /**
   * Refuses what would leave a fallback without its place: a second one for a prefix, one outside the `web` group, and a route
   * that has its form or covers it — in either order of loading, since `added` is checked against everything loaded so far.
   */
  #checkFallbacks(added: readonly RouteDefinition[]): void {
    for (const route of added) {
      if (!isFallbackDefinition(route)) continue;
      // Fail closed: a route loaded without a group (a package's `boot()` may do that) runs without the web group's middleware.
      if (route.group !== 'web') {
        throw new Error(
          withCode(
            'H15',
            `Route.fallback() at ${route.site ?? 'a route file'} is ${route.group === undefined ? 'in no group' : `in the ${route.group} group`}: a fallback answers pages, so it belongs in the web group — load it with { group: 'web' }. See docs/routing.md#the-fallback-route.`,
          ),
        );
      }

      // The server answers `/assets` and everything below it with a 404 before any fallback; compared in the case the server matches.
      const under = slotPrefix(route);

      if (under === '/assets' || under.startsWith('/assets/')) {
        throw new Error(
          withCode(
            'H15',
            `Route.fallback() at ${route.site ?? 'a route file'} sits under ${under}, which belongs to the build's files: the server answers every path there with a 404 before a fallback, so this one would never answer. Give it another prefix. See docs/routing.md#the-fallback-route.`,
          ),
        );
      }

      // A localized fallback's address without a locale is `/_marmeon/…` then, which the server hands to the framework first.
      if (route.localized && isReserved(under)) {
        throw new Error(
          withCode(
            'H15',
            `Route.fallback() at ${route.site ?? 'a route file'} sits under ${under}, which belongs to the framework: its address without a locale could never answer. Give it another prefix. See docs/routing.md#the-fallback-route.`,
          ),
        );
      }

      const slots = fallbackSlots(route);

      for (const slot of slots) {
        const held = this.#fallbackSlots.get(slot);

        if (!held) continue;
        // A localized fallback also takes the address without its locale, which is where a fallback without a locale sits.
        const mixed =
          held.localized !== route.localized
            ? ' A fallback under a locale also takes the address without one, so the two cannot share a prefix.'
            : '';

        throw new Error(
          withCode(
            'H15',
            `Two fallbacks answer ${showSlotPrefix(route)}: ${atSite(held)} and ${atSite(route)}. A fallback takes every path no route takes under its prefix, so only one fits.${mixed} Move one under another prefix with Route.prefix(…). See docs/routing.md#the-fallback-route.`,
          ),
        );
      }

      for (const slot of slots) this.#fallbackSlots.set(slot, route);
    }

    // The address without a locale of a localized route redirects every path it matches, so it takes part like a route of its own.
    const every = [...this.#routes, ...this.#unprefixed.values()];
    const addedEvery = [...added, ...added.flatMap((route) => this.#unprefixed.get(route) ?? [])];
    const isFallback = (route: RouteDefinition): boolean => isFallbackDefinition(route) || this.#fallbackVariants.has(route);

    for (const route of addedEvery) {
      for (const other of every) {
        if (route === other) continue;
        const fallback = isFallback(route) ? route : other;
        const plain = fallback === route ? other : route;

        if (
          !isFallback(fallback) ||
          isFallback(plain) ||
          this.#framework.has(plain) ||
          plain.localized ||
          !plain.methods.includes('GET')
        )
          continue;
        const named = plain.generatedFrom
          ? `${atSite(plain)}, the address without a locale of ${atSite(plain.generatedFrom)},`
          : atSite(plain);
        const which = fallback.generatedFrom
          ? `the address without a locale of the fallback ${atSite(fallback.generatedFrom)}`
          : `the fallback ${atSite(fallback)}`;

        if (routeShape(plain.path) === routeShape(fallback.path)) {
          throw new Error(
            withCode(
              'H15',
              `GET ${named} has the form of ${which}: it takes every path under ${showFallbackPrefix(fallback)} before the fallback is asked, so the fallback would never answer there. Use Route.fallback() for it, or give the route a path of its own. See docs/routing.md#the-fallback-route.`,
            ),
          );
        }

        if (coversPrefix(plain, fallbackPrefix(fallback))) {
          throw new Error(
            withCode(
              'H15',
              `GET ${named} takes the rest of the path and covers ${which}: it answers everything under ${showFallbackPrefix(fallback)} first, so the fallback would never answer. Make it a Route.fallback() or give it a longer prefix. See docs/routing.md#the-fallback-route.`,
            ),
          );
        }
      }
    }
  }

  /** Names are an API (redirects, links): a name used twice is a boot error, not a silent overwrite. */
  #indexNames(): void {
    const byName = new Map<string, RouteDefinition>();

    for (const route of this.#routes) {
      const name = route.routeName;

      if (name === undefined) continue;
      const taken = byName.get(name);

      if (taken) {
        throw new Error(
          `Route name [${name}] is used twice: ${taken.methods.join('|')} ${taken.path} and ${route.methods.join('|')} ${route.path}.`,
        );
      }

      byName.set(name, route);
    }

    this.#byName = byName;
  }
}

/** What a fallback's path ends with: the rest of the path, which `Route.fallback()` always names `path`. */
const FALLBACK_TAIL = '/:path*';

/** The path a fallback sits under: `''` at the root, `/help` for `/help/:path*`. */
const fallbackPrefix = (route: RouteDefinition): string => route.path.slice(0, -FALLBACK_TAIL.length);

/** The prefix a fallback sits under without the locale a localized one starts with: where its address without a locale is. */
const slotPrefix = (route: RouteDefinition): string =>
  route.localized ? fallbackPrefix(route).replace(/^\/:locale/, '') : fallbackPrefix(route);

/**
 * The keys of the slots a fallback takes, each written with its kind so another kind can be added next to them: `path:` is the
 * paths under a prefix as written, `locale:` the same prefix under each locale. A localized fallback takes both, since its address
 * without a locale redirects every path a fallback of that prefix would answer. Two fallbacks sharing a key cannot both answer.
 */
const fallbackSlots = (route: RouteDefinition): string[] =>
  route.localized ? [`locale:${slotPrefix(route)}`, `path:${slotPrefix(route)}`] : [`path:${slotPrefix(route)}`];

const prefixSegments = (prefix: string): string[] => prefix.split('/').filter(Boolean);

/**
 * The longer prefix first, so `/help/:path*` is tried before `/:path*` (`/:locale` counts as one segment). At equal length a prefix
 * of literals comes before one under a locale: the locale is one of a fixed set, so the two never take the same path, and the
 * order only has to be the same every time.
 */
function fallbackOrder(a: RouteDefinition, b: RouteDefinition): number {
  return (
    prefixSegments(fallbackPrefix(b)).length - prefixSegments(fallbackPrefix(a)).length ||
    Number(a.localized) - Number(b.localized) ||
    (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
  );
}

const showSlotPrefix = (route: RouteDefinition): string =>
  slotPrefix(route) === '' ? 'the root' : shown.path(slotPrefix(route), slotPrefix(route));
const showFallbackPrefix = (route: RouteDefinition): string =>
  fallbackPrefix(route) === '' ? 'the root' : shown.path(fallbackPrefix(route), fallbackPrefix(route));
const atSite = (route: RouteDefinition): string => `${showPath(route)}${route.site ? ` (${route.site})` : ''}`;

/** The constraint as the server anchors it, or `undefined` when it is no regular expression (refused elsewhere). */
function anchored(constraint: string): RegExp | undefined {
  try {
    return new RegExp(`^(?:${constraint})$`);
  } catch {
    return undefined;
  }
}

/**
 * The constraints that take any value, written out: nothing else counts, since a start error must not rest on a guess about
 * what a regular expression matches. A path holds no newline (decoded control characters are refused), so `.` takes anything.
 */
const TAKES_ANYTHING = /^(?:\((?:\?:)(?:\.[*+]|\[\\s\\S\][*+]|\[\^\][*+])\)|\.[*+]|\[\\s\\S\][*+]|\[\^\][*+])$/;

/**
 * Whether `route` answers every path under the fallback's `prefix`: it is segments (literals and parameters) followed by a
 * rest parameter or one whose constraint is a {@link TAKES_ANYTHING} form, and each of its segments accepts the prefix's
 * segment at its place — a literal the same, a parameter without constraint any, one with a constraint if it matches. What
 * remains of the prefix under the last parameter is taken with everything below. Any other constraint leaves the fallback paths
 * (`/help/:p{a/.*}`, `/:slug{[a-z]+/[a-z]+}`, `/:p{[^!]+}`), and a pattern that does take anything in another spelling is missed.
 */
function coversPrefix(route: RouteDefinition, prefix: string): boolean {
  const tokens = tokenizePattern(route.path);
  const last = tokens.at(-1);

  if (
    !last ||
    !('name' in last) ||
    !(last.rest || (last.constraint !== undefined && TAKES_ANYTHING.test(last.constraint.trim())))
  )
    return false;
  const slots: ({ readonly literal: string } | { readonly constraint: string | undefined })[] = [];

  // Only the last parameter of a pattern may be optional (H13), so none of these is.
  for (const token of tokens.slice(0, -1)) {
    if ('text' in token) slots.push(...prefixSegments(token.text).map((literal) => ({ literal })));
    else slots.push({ constraint: token.constraint });
  }

  const fallback = prefixSegments(prefix);

  if (slots.length > fallback.length) return false;
  const fits = slots.every((slot, index) => {
    if ('literal' in slot) return slot.literal === fallback[index];

    return slot.constraint === undefined || (anchored(slot.constraint)?.test(fallback[index]!) ?? false);
  });

  if (!fits) return false;

  return true;
}

/**
 * Refuses a route marked with `.sitemap()` that cannot be a page anyone opens: a write, a route the browser never learns, an API
 * route, one behind `user`, or one with parameters whose controller does not say which are pages.
 */
function checkSitemapRoute(route: RouteDefinition): void {
  const at = `${route.methods.join('|')} ${showPath(route)}`;
  const refuse = (reason: string): never => {
    throw new TypeError(withCode('H10', `sitemap() on ${at}: ${reason}. See docs/seo.md#sitemap-and-robotstxt.`));
  };

  if (route.methods.length !== 1 || route.methods[0] !== 'GET') refuse('a sitemap lists GET pages only');
  if (route.isInternal) refuse('an internal() route is not a public page');
  if (route.group === 'api') refuse('an API route is not a page');
  if (route.middleware.some((middleware) => addsOf(middleware).includes('user')))
    refuse('a sitemap lists pages anyone can open, and this route sits behind a signed-in user');
  // Everyone, and said so: a check that asks who the visitor is (a policy, a role, a login middleware without `adds`) is no public page.
  const checks = routeAccess(route);

  if (checks.length === 0 || !checks.every(isEveryone))
    refuse(
      'a sitemap lists pages anyone can open, and this route asks who may call it (authorize(everyone) says that anyone may)',
    );
  // The `/:locale` of a localized route is not one of its parameters: the sitemap fills it for every language.
  if (
    tokenizePattern(route.localized ? route.path.replace(/^\/:locale/, '') : route.path).some((token) => 'name' in token) &&
    !(isControllerClass(route.action) && typeof route.action.prototype.sitemap === 'function')
  ) {
    const named = tokenizePattern(route.localized ? route.path.replace(/^\/:locale/, '') : route.path).filter(
      (token) => 'name' in token && token.name !== ANONYMOUS_REST,
    );

    refuse(
      `the path ${named.length === 0 ? 'takes the rest of the path' : 'has parameters'}, so its controller needs a sitemap() method that returns the entries (a closure cannot)`,
    );
  }
}

/** The action slot of a route without its locale: `dispatch` answers it with the redirect, so this never runs. */
const unprefixedAction: AnyAction = () => {
  throw new Error('A route without its locale is answered by Router.dispatch().');
};

/**
 * 302 from a localized route's URL without its locale to the same page under the visitor's: the target is the route's own
 * pattern filled with the matched parameters (every value encoded) and the preferred locale, plus the query as it came —
 * never the path the request used, so no `//host` or `/\\host` can become the `Location`. The answer depends on the cookie and
 * the language header, so no shared cache keeps it.
 */
async function redirectToLocale(
  target: RouteDefinition,
  ctx: HttpContext,
  urlLocales: UrlLocales | undefined,
  anonymousRest?: string,
): Promise<Response> {
  if (!urlLocales)
    throw new Error(`${target.path} is a localized route: the locales it can name are missing — @marmeon/i18n binds them.`);
  // The server matches the decoded path: `%2E%2E` arrives as `..`, which `fillPath` refuses — such a URL is no page.
  if (Object.values(ctx.params).some((value) => value === '.' || value === '..')) throw new HttpError(404);
  const locale = await urlLocales.preferred(ctx);

  if (!urlLocales.supported.includes(locale))
    throw new Error(`The preferred locale [${locale}] is none of the supported ones (${urlLocales.supported.join(', ')}).`);
  const { path } = fillPath(target.routeName ?? target.path, target.path, {
    ...(ctx.params as Record<string, string>),
    ...(anonymousRest === undefined ? {} : { [ANONYMOUS_REST]: anonymousRest }),
    locale,
  });

  ctx.cookies.markNeverStored();

  return ownResponse(
    new Response(null, {
      status: 302,
      headers: {
        location: path + new URL(ctx.request.url).search,
        'cache-control': 'private, no-store',
        vary: 'accept-language, cookie',
      },
    }),
  );
}

/** 302 to the same path with only the valid, non-default fields of the query. */
function canonicalRedirect(request: Request, canonical: Readonly<Record<string, unknown>>): Response {
  const search = toSearchParams(canonical as Query).toString();
  const { pathname } = new URL(request.url);

  return ownResponse(
    new Response(null, { status: 302, headers: { location: localLocation(pathname, search ? `?${search}` : '') } }),
  );
}

/** H11 for the first scoped binding of `route` whose binder does not say it reads `binding.scope`; none when all do. */
function unscopedBinder(route: RouteDefinition): Error | undefined {
  for (const binding of route.bindings) {
    if (isScoped(binding) && binding.binder.routeBindingScoped !== true) {
      return new Error(
        withCode(
          'H11',
          `${route.methods.join('|')} ${showPath(route)}: ${binding.binder.name || 'the binder'} of \`${binding.param}\` is scoped by \`${binding.scopedBy}\` but does not say it reads binding.scope — declare static readonly routeBindingScoped = true on it and look the record up within its parent. See docs/routing.md#your-own-binder.`,
        ),
      );
    }
  }

  return undefined;
}

/** Resolves the route's bound parameters in order — a scoped one within its already resolved parent. */
async function bindParams(route: RouteDefinition, ctx: HttpContext, resolve: ClassResolver): Promise<Record<string, unknown>> {
  const params: Record<string, unknown> = { ...(ctx.params as Record<string, string>) };

  for (const binding of route.bindings) {
    const value = params[binding.param];

    if (value === undefined) continue; // an optional parameter that is absent stays absent
    // Without the parent there is nothing to look within: the binder is not asked.
    if (isScoped(binding) && params[binding.scopedBy] === undefined) throw new HttpError(404);
    const scope = isScoped(binding)
      ? { param: binding.scopedBy, parent: params[binding.scopedBy], column: binding.column ?? `${binding.scopedBy}_id` }
      : undefined;
    const bound = await resolve(binding.binder).resolveRouteBinding(String(value), {
      ctx,
      ...(scope ? { scope } : {}),
      ...(binding.with ? { with: binding.with } : {}),
    });

    if (bound === undefined || bound === null) throw new HttpError(404);
    params[binding.param] = bound;
  }

  return params;
}

/**
 * Tells invokable controllers from closures at runtime: only a class has a
 * prototype carrying `handle` (arrow functions have no prototype at all).
 */
export function isControllerClass(action: AnyAction): action is ControllerClass {
  return typeof action.prototype?.handle === 'function';
}

/**
 * Whether a route's action is a controller the loader marked as answering with an island (it calls `this.island()` or
 * `island()` from `@marmeon/http`, see docs/deferred-props.md#the-islands-route). Closures are never islands. A subclass
 * inherits the mark.
 */
export function isIslandAction(action: AnyAction): boolean {
  return isControllerClass(action) && (action as unknown as Record<symbol, unknown>)[Symbol.for(ISLAND_CONTROLLER)] === true;
}

/** `error` with the request's labels, when it is a `ValidationError` of issues that has none of its own. */
function withRequestLabels(error: unknown, request: RequestDefinition): unknown {
  if (!(error instanceof ValidationError) || error.labels !== undefined || !error.issues) return error;
  if (request.messages === undefined && request.attributes === undefined) return error;

  return ValidationError.fromIssues(error.issues, error.input, { messages: request.messages, attributes: request.attributes });
}
