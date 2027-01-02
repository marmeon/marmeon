import {
  ConsoleLogger,
  currentRequest,
  ErrorSolutions,
  Redactor,
  Translator,
  type Application,
  type Container,
  type Logger,
  type Solution,
} from '@marmeon/core';
import { channels, type SsrRenderMessage } from '@marmeon/core/diagnostics';
import { guardedLog, messageBase, trace, shownFor } from '@marmeon/core/internal';
import {
  HttpError,
  isActionRequest,
  RedirectResult,
  isPrefetch,
  regionOf,
  SharedData,
  type FlashMessage,
  type DeferredResult,
  type IslandResult,
  type LayerResult,
  type PageObject,
  type RegionObject,
  type RegionOutcomeStatus,
  type RegionResult,
  type SsrRender,
} from '@marmeon/http';
import { FORM_NAME_FIELD, formNameOf, IntendedKey, pageNamesRoute, ReadOnly } from '@marmeon/http/internal';
import {
  ACTION_HEADER,
  assertStatus,
  ACTION_REDIRECT_HEADER,
  CONFLICT_HEADER,
  FLASH_BODY_HEADER,
  FLASH_HEADER,
  FLASH_WAITING_HEADER,
  flashOf,
  isConflictResult,
  isIslandResult,
  isJsonResult,
  isLayerResult,
  isRedirectResult,
  isViewResult,
  ERROR_PAGE,
  LAYER_BACKDROP,
  ENTRY_HEADER,
  epochOf,
  isProtocolRequest,
  liveOf,
  LOCATION_HEADER,
  MAX_LAYER_DEPTH,
  heldOnceProps,
  onceScopeOf,
  APP_ORIGIN_META,
  ONCE_HEADER,
  ONCE_SCOPE_HEADER,
  PAGE_HEADER,
  PARTIAL_COMPONENT_HEADER,
  PARTIAL_DATA_HEADER,
  PARTIAL_EXCEPT_HEADER,
  protocolHeaders,
  PURPOSE_HEADER,
  partialReloadOf,
  REGION_HEADER,
  REGION_STATUS_HEADER,
  RELOAD_HEADER,
  propOrigins,
  pageOwnProps,
  resolvePageProps,
  ResponseLifecycle,
  serializedFlash,
  signedLive,
  isVisit,
  Flasher,
  jsonResponse,
  DOCUMENT_HEADER,
  LiveSigner,
  PageSession,
  type LiveDeclaration,
  type FlashEntry,
  type PropOrigins,
} from '@marmeon/http/internal';
import { LAYER_CLOSE_HEADER, TURNED_AWAY_HEADER, UPLOAD_HEADER } from '@marmeon/http/protocol';
import {
  addVary,
  CookieJar,
  editableResponse,
  EXPECTS_JSON_VARY,
  ownResponse,
  RequestNonce,
  Router,
  type ResponseContext,
} from '@marmeon/router';
import {
  isCdnHeader,
  keepFromSharedCaches,
  localLocation,
  neverStore,
  neverStoredControl,
  routeLabel,
  sizedJson,
  sizedResponse,
  type LabeledRoute,
} from '@marmeon/router/internal';
import { urlFor } from '@marmeon/router/url';
import {
  defaultToResponse,
  PageAlternates,
  VALIDATE_HEADER,
  VALIDATED_HEADER,
  type ResponseFactory,
  type RouteLookup,
} from '@marmeon/router/internal';
import { documentFor, markPackageDocument, unmarkPackageDocument, type DocumentName } from './documents.ts';
import {
  documentOf as documentFromResult,
  FALLBACK_TEMPLATE,
  renderDocument,
  withNonce,
  withPreloads,
  withStyles,
} from './html.ts';
import { preloadTags, stylesheetTags, type AssetPreloads } from './preloads.ts';
import { printable } from './printable.ts';

export interface PageRenderOptions {
  /** Wait for the whole page before sending — for bots (see {@link isBot}). */
  complete: boolean;
  /** An error after the shell (the browser renders that part instead) — the response is already on its way. */
  onError(error: unknown): void;
  /** A hint for the developer (development only). */
  onWarning(message: string): void;
  /** Stops rendering when the client went away. */
  signal?: AbortSignal;
  /** Resolves an island of this page in-process — `SsrRenderOptions.resolveIsland`. */
  resolveIsland?: (url: string) => Promise<RegionResult>;
  /** Computes a deferred group of this page while it streams — `SsrRenderOptions.resolveDeferred`. */
  resolveDeferred?: (group: string) => Promise<DeferredResult | null>;
  /**
   * The response's CSP nonce, when it has one: on the template's tags (in place of `CSP_NONCE_PLACEHOLDER`), React's
   * streamed scripts and styles and `<Head>`'s scripts. Without it, the template's placeholder attributes are taken out.
   */
  nonce?: string;
  /** The app's `APP_URL`, for the absolute URLs of the document head — `SsrRenderOptions.appUrl`. */
  appUrl?: string;
}

/** Turns a page object into a full HTML document. Implemented per environment (Vite in development, the build in production). */
export interface PageRenderer {
  /**
   * The document with the server-rendered page — streamed: the head and the shell first, Suspense boundaries as they
   * finish. Rejects when the page cannot render on the server (an error in the shell).
   */
  render(page: PageObject, request: Request, options: PageRenderOptions): Promise<string | ReadableStream<Uint8Array>>;
  /** The document without markup: the browser renders the page (server rendering failed, or is off). `nonce` and `appUrl`: as for {@link render}. */
  shell(page: PageObject, request: Request, nonce?: string, appUrl?: string): Promise<string>;
  /** Version of the built assets; undefined in development without package entries (no checks while Vite serves sources); `dev:app` with them. */
  readonly version?: string;
  /** Version of the built assets of each package entry's document (by namespace); absent without package entries. */
  readonly entryVersions?: ReadonlyMap<string, string>;
  /** The document the view renders in (`app`, or a namespace) — throws `H16` for a namespace no package has. Absent without package entries: every view is the app's. */
  documentOf?(view: string): DocumentName;
  /**
   * Development: server rendering of a page failed and its document goes out without markup — tell the developer
   * (the Vite dev renderer shows it in Vite's overlay). What it returns goes into that document, before `</body>`.
   */
  failed?(error: unknown, details: RenderFailureDetails): Promise<string | undefined>;
}

/** What {@link PageRenderer.failed} gets beside the error. */
export interface RenderFailureDetails {
  /** The page that failed. */
  readonly component: string;
  /** The solutions for the error. */
  readonly solutions: readonly Solution[];
  /** The app's redactor: what is shown passes it. */
  readonly redactor: Redactor;
  /** The response's CSP nonce, for a script the markup brings. */
  readonly nonce?: string;
}

/** What the document of a package's entry is made of; `version` is that document's asset version. */
export interface EntryDocumentOptions {
  template(request: Request): string | Promise<string>;
  ssr(): SsrRender | Promise<SsrRender>;
  preloads?: AssetPreloads;
  version?: string;
}

export interface DocumentRendererOptions {
  /** The app's `index.html`, per request (Vite transforms it in development). */
  template(request: Request): string | Promise<string>;
  /** The app's SSR entry (`render` of `bootstrap/ssr.tsx`). */
  ssr(): SsrRender | Promise<SsrRender>;
  /** Maps an error's stack to the sources (Vite's `ssrFixStacktrace` in development). */
  fixStack?(error: unknown): void;
  /** Development: see {@link PageRenderer.failed}. */
  failed?: PageRenderer['failed'];
  /** What each document preloads for its page (production: computed from the build's manifest). */
  preloads?: AssetPreloads;
  version?: string;
  /** The documents of the packages with an entry, by namespace. Each view renders in the one `documentFor` names. */
  packages?: ReadonlyMap<string, EntryDocumentOptions>;
}

const renders = channels.tracing('render.ssr');

/**
 * The app's origin for the browser, once, in the first document: the head's relative URLs resolve against it there as
 * they did here. Not secret, and not in the page object, which every visit's answer carries.
 */
function appOriginTag(appUrl: string | undefined): string {
  if (!appUrl) return '';
  try {
    const { origin, protocol } = new URL(appUrl);

    return protocol === 'http:' || protocol === 'https:'
      ? `<meta name="${APP_ORIGIN_META}" content="${origin.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`)}">`
      : '';
  } catch {
    return '';
  }
}

/** The view whose document `page` renders in: the neutral surface under a layer belongs to its layers' view, the layer is the entry's, the surface only a backdrop. */
function shownView(page: PageObject): string {
  return page.component === LAYER_BACKDROP && page.layers?.[0] ? page.layers[0].component : page.component;
}

/** A renderer from a template and an SSR entry — the one code path of the development and the production renderer. */
export function createDocumentRenderer({
  template,
  ssr,
  fixStack,
  failed,
  preloads,
  version,
  packages,
}: DocumentRendererOptions): PageRenderer {
  // After `withNonce`, so the tags carry the real nonce and never meet the placeholder.
  const documentWith = (
    parts: { preloads?: AssetPreloads | undefined },
    document: string,
    page: PageObject,
    nonce: string | undefined,
    appUrl: string | undefined,
  ) =>
    withStyles(
      withPreloads(
        withNonce(document, nonce),
        (parts.preloads ? preloadTags(parts.preloads.forPage(page), nonce) : '') + appOriginTag(appUrl),
      ),
      parts.preloads ? stylesheetTags(parts.preloads.stylesFor(page), nonce) : '',
    );
  const fixed = (error: unknown) => {
    if (error instanceof Error) fixStack?.(error);

    return error;
  };
  const app: EntryDocumentOptions = { template, ssr, ...(preloads ? { preloads } : {}) };
  const table = packages ? { entries: new Set(packages.keys()) } : undefined;
  // Without package entries there is one document and nothing to decide: every view is the app's.
  const documentOf = table ? (view: string): DocumentName => documentFor(view, table) : undefined;
  const partsOf = (page: PageObject): EntryDocumentOptions => {
    // The neutral surface under a layer renders in its layers' document: the layer is that entry's, the surface only a backdrop.
    const name = documentOf?.(shownView(page)) ?? 'app';

    return name === 'app' ? app : packages!.get(name)!;
  };
  const versions = packages
    ? new Map([...packages].flatMap(([name, entry]) => (entry.version === undefined ? [] : [[name, entry.version] as const])))
    : undefined;

  return {
    async render(page, request, { complete, onError, onWarning, signal, resolveIsland, resolveDeferred, nonce, appUrl }) {
      const parts = partsOf(page);
      const [document, render] = await Promise.all([parts.template(request), parts.ssr()]);
      // Rendering stops when the client goes away — the request aborts, or the server cancels the body. Not an error.
      const stopped = new AbortController();

      try {
        const result = await render(page, {
          complete,
          signal: signal ? AbortSignal.any([signal, stopped.signal]) : stopped.signal,
          onWarning,
          onError: (error) => onError(fixed(error)),
          ...(resolveIsland ? { resolveIsland } : {}),
          ...(resolveDeferred ? { resolveDeferred } : {}),
          ...(nonce ? { nonce } : {}),
          ...(appUrl ? { appUrl } : {}),
        });

        return await documentFromResult(documentWith(parts, document, page, nonce, appUrl), page, result, (reason) =>
          stopped.abort(reason),
        );
      } catch (error) {
        throw fixed(error);
      }
    },
    async shell(page, request, nonce, appUrl) {
      const parts = partsOf(page);

      return renderDocument(documentWith(parts, await parts.template(request), page, nonce, appUrl), page, { html: '' });
    },
    ...(failed ? { failed } : {}),
    version,
    ...(versions ? { entryVersions: versions } : {}),
    ...(documentOf ? { documentOf } : {}),
  };
}

/** Renders an empty shell with the page object — the client renders everything (tests, apps without SSR). */
export const shellRenderer: PageRenderer = {
  render: async (page) => renderDocument(FALLBACK_TEMPLATE, page, { html: '' }),
  shell: async (page) => renderDocument(FALLBACK_TEMPLATE, page, { html: '' }),
};

/**
 * Crawlers and link previews, which read the HTML without running scripts: they get the whole page at once
 * (every Suspense boundary rendered), not a shell that fills in later.
 */
export function isBot(request: Request): boolean {
  return BOTS.test(request.headers.get('user-agent') ?? '');
}

const BOTS =
  /bot\b|bot\/|crawl|spider|slurp|archiver|bingpreview|facebookexternalhit|embedly|quora link preview|outbrain|pinterest|vkshare|w3c_validator|whatsapp|telegram|discord|slack|linkedin|skype|lighthouse|headlesschrome|prerender/i;

/**
 * Page responses differ by these request headers: a page document or its JSON (`x-marmeon`), all props or some
 * (a partial reload), a prefetch or the visit (`Purpose` — a page may skip side effects for a prefetch). A cache
 * (`Cache-Control: private, max-age=…`) must never answer one with the other.
 */
const PAGE_VARY = [
  PAGE_HEADER,
  REGION_HEADER,
  PARTIAL_COMPONENT_HEADER,
  PARTIAL_DATA_HEADER,
  PARTIAL_EXCEPT_HEADER,
  PURPOSE_HEADER,
  ONCE_HEADER,
  ONCE_SCOPE_HEADER,
].join(', ');

/** The names of a comma-separated header value, trimmed, empty ones left out. Split on the comma: a regex around it backtracks over a long run of blanks. */
function listedNames(value: string): string[] {
  return value
    .split(',')
    .map((token) => token.trim())
    .filter(Boolean);
}

/** `Vary` the result already carries (an error's own, or `Accept` from the exception handler), under any spelling. */
function ownVary(headers: Readonly<Record<string, string>> | undefined): string[] {
  return Object.entries(headers ?? {})
    .filter(([name, value]) => name.toLowerCase() === 'vary' && typeof value === 'string')
    .flatMap(([, value]) => listedNames(value));
}

/** The route's headers without any casing of the ones that decide how long a cache may keep the page: `Cache-Control` and the CDN's own. */
function withoutCaching(headers: Readonly<Record<string, string>> | undefined): Record<string, string> {
  return Object.fromEntries(
    Object.entries(headers ?? {}).filter(([name]) => name.toLowerCase() !== 'cache-control' && !isCdnHeader(name)),
  );
}

/** The route's own restricting `Cache-Control` directives plus `no-store`: {@link neverStoredControl}. */
function neverStored(headers: Readonly<Record<string, string>> | undefined): string {
  const own = Object.entries(headers ?? {})
    .filter(([name]) => name.toLowerCase() === 'cache-control')
    .flatMap(([, value]) => (typeof value === 'string' ? [value] : []));

  return neverStoredControl(own.join(', '));
}

function withoutVary(headers: Readonly<Record<string, string>> | undefined): Record<string, string> {
  return Object.fromEntries(Object.entries(headers ?? {}).filter(([name]) => name.toLowerCase() !== 'vary'));
}

/** The page's `Vary` plus whatever the result listed — kept, so a cache still keeps its variants apart. */
function pageVary(headers: Readonly<Record<string, string>> | undefined): string {
  const own = ownVary(headers);

  if (own.includes('*')) return '*';
  const known = new Set(listedNames(PAGE_VARY.toLowerCase()));

  return [PAGE_VARY, ...own.filter((name) => !known.has(name.toLowerCase()))].join(', ');
}

/**
 * The live subscriptions of a response, signed for the request's session — `PageObject.live`. A result that declares
 * some in an app without @marmeon/live is a mistake that says so.
 */
async function liveSubscriptions(
  declarations: readonly LiveDeclaration[],
  scope: Container | undefined,
  component: string,
): Promise<{ live?: PageObject['live'] }> {
  const live = await signedLive(declarations, () => {
    if (!scope?.has(LiveSigner)) {
      throw new Error(
        `[${component}] follows a live channel (.live() or shared.live()), which needs @marmeon/live in the app: marmeon add live (or add LiveServiceProvider to the app's providers; if the app does not boot yet: pnpm add -E @marmeon/live@<version of your app>).`,
      );
    }

    return scope.make(LiveSigner);
  });

  return live ? { live } : {};
}

/** A response factory that may use the request's container scope (the kernel passes it). */
export type ScopedResponseFactory = (...args: [...Parameters<ResponseFactory>, scope?: Container]) => ReturnType<ResponseFactory>;

/**
 * The page request an island or a layer's base is resolved for, in-process. `entry`: the package entry whose document the page renders
 * in — absent for the app's; the request carries it as a client of that document would.
 */
export interface PageParent {
  readonly request: Request;
  readonly scope: Container;
  readonly requestId: string | undefined;
  readonly entry?: string;
}

export interface ResponseFactoryOptions {
  /** The asset version of each package entry's document, by namespace; a view of a package without one carries the app's. */
  entryVersions?: ReadonlyMap<string, string>;
  /** The app whose pages these are — server rendering is reported on its `render.ssr` channel. */
  app?: Application;
  /** The app's `APP_URL` (`ServerConfig.appUrl`): the head's relative URLs are resolved against it, never against the request. */
  appUrl?: string;
  /**
   * Hears each page, layer or island object a response carries, before it is sent — the kernel's, for the `http.request`
   * message's prop sizes (it computes nothing unless something listens).
   */
  onPage?: (
    request: Request,
    page: PageObject | RegionObject,
    kind: 'page' | 'layer' | 'island',
    origins: () => PropOrigins,
  ) => void;
  /** Hears a deferred group that failed while it streamed with its page (already logged) — the kernel's, for the error reporters. */
  onDeferredError?: (error: unknown, request: Request) => void;
  /** Where server-rendering errors go. */
  logger?: Logger;
  /** Server rendering at all (`SERVER_SSR_ENABLED=false` turns it off for every page: the browser renders them). Default: on. */
  ssr?: boolean;
  /**
   * Development: whether a request gets the details — why an island (or a page) is a 404 where it was asked for the other, the
   * overlay of a failed server rendering. A function, so a request for a foreign host can be refused them.
   */
  debug?: (request: Request) => boolean;
  /**
   * Resolves an island of a page in-process while the page renders — the kernel's: through the island route's own
   * middleware, read-only. Without it, islands load in the browser.
   */
  islands?: (url: string, parent: PageParent) => Promise<RegionResult>;
  /** How long a deferred group streamed with its page may take before the browser loads it instead (in milliseconds, default 10 000). */
  deferredTimeoutMs?: number;
  /**
   * Resolves the base of a layer whose URL was loaded as a document — a deep link or a reload: the kernel's, a GET of
   * `url` in-process through the base route's own middleware and authorization, read-only. Without it, a layer's document
   * shows the layer over the neutral surface.
   */
  layerBases?: (url: string, parent: PageParent) => Promise<LayerBaseResult>;
  /**
   * The route an island's or a layer base's URL reaches — the kernel's. The error lines about them name that route, never the URL:
   * a value in a path can be a secret no mask knows. Without it, they name none.
   */
  routeOf?: (url: string, parent: PageParent) => LabeledRoute | undefined;
}

/**
 * What the base of a deep-linked layer answered: its page object — a page, or another layer (`layer` set: its
 * base comes next) — or nothing to show: a redirect (not signed in), 401, 403, 404, an error. `status` is the HTTP status.
 */
export type LayerBaseResult =
  | { readonly status: 'page'; readonly page: PageObject }
  | { readonly status: 'unavailable'; readonly httpStatus: number };

/** Whether the request writes: only a write is sent back to a form. */
const write = (request: Request): boolean => request.method !== 'GET' && request.method !== 'HEAD';

/** The name of the form a body was sent from (its own `_form` field, 1 to 128 UTF-16 units, no NUL, CR, LF or unpaired surrogate), `undefined` for none — an own property only, never an inherited one. */
function formNameIn(input: unknown): string | undefined {
  return typeof input === 'object' && input !== null && Object.hasOwn(input, FORM_NAME_FIELD)
    ? formNameOf((input as Record<string, unknown>)[FORM_NAME_FIELD])
    : undefined;
}

/**
 * Turns controller results into HTTP responses. Client-side navigations get the
 * page object as JSON, full page loads get a server-rendered document. A partial reload of the rendered component
 * gets only the props it asks for (and only those are computed — see `resolvePageProps`). Redirects
 * resolve named routes through `routes` (the router) and flash through the scope's `Flasher`.
 *
 * Server rendering never breaks a page: when it fails, the document goes out without markup — with the page object,
 * so the browser renders it — and the error is logged.
 */
export function createResponseFactory(
  renderer: PageRenderer = shellRenderer,
  routes?: RouteLookup,
  version: string | null = null,
  {
    app,
    appUrl,
    entryVersions,
    logger = new ConsoleLogger({ channel: 'ssr' }),
    ssr = true,
    debug = () => false,
    islands,
    deferredTimeoutMs = 10_000,
    layerBases,
    routeOf,
    onPage,
    onDeferredError,
  }: ResponseFactoryOptions = {},
): ScopedResponseFactory {
  // What the error lines below mask their text with: the app's (the names its packages add — the session cookie — count too).
  const redactor = app?.container.has(Redactor) ? app.container.make(Redactor) : new Redactor();
  const describe = (error: unknown) => errorFields(error, redactor);
  // The routes whose page may name them, decided once for those the kernel serves. A route that is not in the set names
  // nothing, and without an app or its router none does.
  const namedByPage = new Set(
    app?.container.has(Router)
      ? app.container.make(Router).routes.filter((route) => pageNamesRoute(route, app.definition.clientRoutes))
      : [],
  );
  // An island's or a layer base's route as its error line names it: as declared, never the URL the page asked for.
  const routeAtUrl = (url: string, parent: PageParent): string => {
    const route = routeOf?.(url, parent);

    return route === undefined ? 'outside any route' : `of the route ${redactor.text(routeLabel(route))}`;
  };
  // The version of the document the view renders in; the renderer throws (`H16`) for a view no document can show.
  const versionOf = (view: string): string | null => {
    const name = renderer.documentOf?.(view);

    return name === undefined || name === 'app' ? version : (entryVersions?.get(name) ?? version);
  };
  // The page carries its document only when it is a package entry's: nothing is added where there is one document.
  const entryOf = (view: string): { entry?: string } => {
    const name = renderer.documentOf?.(view);

    return name === undefined || name === 'app' ? {} : { entry: name };
  };
  // A request of the page protocol comes from a client that runs in one document (`x-marmeon-entry`, none: the app's); a page of
  // another document is not for it — before anything of the page is computed it loads fully, whatever the method.
  // The error page and the backdrop are neutral: on a visit they render in the client's own document, whichever it is.
  const crossesEntry = (request: Request, view: string): boolean => {
    if (!renderer.documentOf || !isProtocolRequest(request) || view === ERROR_PAGE || view === LAYER_BACKDROP) return false;

    return (request.headers.get(ENTRY_HEADER) ?? 'app') !== renderer.documentOf(view);
  };
  const varied = (vary: string): string => (renderer.documentOf && vary !== '*' ? `${vary}, ${ENTRY_HEADER}` : vary);
  // How the app prefixes its locales (`urlLocales`), for the browser's links: read per page, as the router reads it per call; nothing is
  // added where every locale has a prefix.
  const addressForm = (): { urlLocales?: { unprefixed: string; supported: string[] } } => {
    const unprefixed = routes?.unprefixedLocale;
    const supported = routes?.locales;

    return unprefixed === undefined || supported === undefined ? {} : { urlLocales: { unprefixed, supported: [...supported] } };
  };
  const noRouter: RouteLookup = {
    findByName: (name) => {
      throw new Error(`Cannot redirect to route [${name}]: the response factory has no router.`);
    },
    unprefixedLocale: undefined,
    locales: undefined,
  };

  /**
   * What the page's request resolves while the page streams: its islands — in-process, through their own routes —
   * and its deferred groups, computed in the page's scope once the headers are out (read-only then). Per request.
   */
  const streaming = (
    page: PageObject,
    request: Request,
    props: Readonly<Record<string, unknown>>,
    scope: Container | undefined,
  ): Pick<PageRenderOptions, 'resolveIsland' | 'resolveDeferred'> => {
    if (!scope) return {};
    const requestId = currentRequest()?.requestId;
    // A prefetched document (`Sec-Purpose: prefetch`) leaves its islands to the browser: islands never load ahead.
    const resolveIsland =
      islands && !isPrefetch(request)
        ? async (url: string): Promise<RegionResult> => {
            const parent = { request, scope, requestId, ...entryOf(shownView(page)) };
            const result = await islands(url, parent);

            if (result.status === 'exception')
              guardedLog(() =>
                logger.error(`The island ${routeAtUrl(url, parent)} on [${page.component}] failed — it shows its error`, {
                  component: page.component,
                  status: result.failure.status,
                }),
              );

            return result;
          }
        : undefined;
    const lifecycle = scope.has(ResponseLifecycle) ? scope.make(ResponseLifecycle) : undefined;
    const shared = scope.has(SharedData) ? scope.make(SharedData) : undefined;
    const resolveDeferred =
      lifecycle && page.deferredProps
        ? async (group: string): Promise<DeferredResult | null> => {
            const names = page.deferredProps?.[group];

            if (!names || names.length === 0) return null;
            let timer: ReturnType<typeof setTimeout> | undefined;
            const late = new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), deferredTimeoutMs)));

            try {
              const computed = (async () => {
                // After the headers: the session is saved, the request read-only — a write throws (development) or is dropped.
                await lifecycle.whenHeadersSent();
                // Only the group's props (the controller's or shared ones) — never `always()` props again: they were the page's.
                const group: Record<string, unknown> = {};

                for (const [name, value] of shared?.entries() ?? []) if (names.includes(name)) group[name] = value;
                for (const name of names) if (Object.hasOwn(props, name)) group[name] = props[name];
                const resolved = await resolvePageProps(group, undefined, { only: names, except: [] });

                // Serialized as the browser gets it (a Date is its string) — the same value a partial reload would bring.
                return JSON.parse(JSON.stringify(resolved)) as DeferredResult;
              })();
              const result = await Promise.race([computed, late]);

              if (result === null)
                guardedLog(() =>
                  logger.error(
                    `The deferred group [${group}] of [${page.component}] took longer than ${deferredTimeoutMs} ms — the browser loads it`,
                    { component: page.component },
                  ),
                );

              return result;
            } catch (error) {
              guardedLog(() =>
                logger.error(
                  `The deferred group [${group}] of [${page.component}] failed while streaming — the browser loads it`,
                  {
                    component: page.component,
                    ...describe(error),
                  },
                ),
              );
              try {
                onDeferredError?.(error, request);
              } catch {
                // Reporting must not change what the page streams.
              }

              return null;
            } finally {
              clearTimeout(timer);
            }
          }
        : undefined;

    return { ...(resolveIsland ? { resolveIsland } : {}), ...(resolveDeferred ? { resolveDeferred } : {}) };
  };

  const document = async (
    page: PageObject,
    request: Request,
    resolvers: Pick<PageRenderOptions, 'resolveIsland' | 'resolveDeferred'> = {},
    scope?: Container,
  ): Promise<string | ReadableStream<Uint8Array>> => {
    // The response's CSP nonce — when `contentSecurityPolicy()` wants one (or the app made one): made here, read by the header.
    const requestNonce = scope?.has(RequestNonce) ? scope.make(RequestNonce) : undefined;

    // A package's document never leaves without a policy: it asks for the nonce whatever the app configured (the tags carry it), and
    // the kernel gives the response the strict default unless a route or the app set a policy. Without a nonce to carry, it is not shown.
    if ((renderer.documentOf?.(shownView(page)) ?? 'app') !== 'app') {
      if (!requestNonce)
        throw new Error(
          `The document of [${page.component}] is a package's and needs the response's nonce, which this request has none of.`,
        );
      requestNonce.want();
      markPackageDocument(requestNonce);
    } else if (requestNonce) {
      // A package's document made earlier in this request was dropped (a middleware failed after it): this one is the answer.
      unmarkPackageDocument(requestNonce);
    }

    const nonce = requestNonce?.forDocument();

    if (!ssr) return renderer.shell(page, request, nonce, appUrl);
    const report = (message: string) => (error: unknown) =>
      void guardedLog(() => logger.error(message, { component: page.component, ...describe(error) }));
    const complete = isBot(request);
    const render = () =>
      renderer.render(page, request, {
        complete,
        signal: request.signal,
        onError: report(`Server rendering of [${page.component}] failed in a Suspense boundary — the browser renders that part`),
        onWarning: (message) => void guardedLog(() => logger.warn(message, { component: page.component })),
        ...resolvers,
        ...(nonce ? { nonce } : {}),
        ...(appUrl ? { appUrl } : {}),
      });

    try {
      // On the `render.ssr` channel only while something listens.
      if (app && renders.hasSubscribers) {
        const message: SsrRenderMessage = { ...messageBase(app), component: page.component, complete };

        return await trace(renders, message, render, (ended, result) => {
          ended.streamed = typeof result !== 'string';
        });
      }

      return await render();
    } catch (error) {
      report(`Server rendering of [${page.component}] failed — the browser renders the page`)(error);
      const shell = await renderer.shell(page, request, nonce, appUrl);

      // Development: the developer sees it — in Vite's overlay — instead of a page that silently renders in the browser.
      if (debug(request) && app && renderer.failed) {
        try {
          const solutions = app.container.has(ErrorSolutions)
            ? await app.container.make(ErrorSolutions).find(error, { app })
            : [];
          const markup = await renderer.failed(error, {
            component: page.component,
            solutions,
            redactor,
            ...(nonce ? { nonce } : {}),
          });
          const at = shell.lastIndexOf('</body>');

          if (markup) return at === -1 ? shell + markup : shell.slice(0, at) + markup + shell.slice(at);
        } catch (failure) {
          guardedLog(() => logger.error('Reporting the server-rendering error to the overlay failed', { ...describe(failure) }));
        }
      }

      return shell;
    }
  };

  /** A layer's page object says what it is: its key (default: the view), its base's URL, and whether an action answered it. */
  const layerInfo = (result: LayerResult, request: Request): NonNullable<PageObject['layer']> => {
    const { base, key } = result.layer;
    const target = urlFor(routes ?? noRouter, base.name, base.params, base.query);
    const once = request.method !== 'GET' && request.method !== 'HEAD';

    return { key: key ?? result.component, base: target, ...(once ? { once: true as const } : {}) };
  };

  /**
   * The document of a layer's URL: its base — a page, or another layer, whose base comes next (up to
   * {@link MAX_LAYER_DEPTH}) — then the layers over it. A base that does not answer with its page (a redirect to the login,
   * 401, 403, 404, an error) leaves the layers alone over the neutral surface ({@link LAYER_BACKDROP}): nothing of the
   * base is computed for the browser, let alone sent.
   */
  const deepLink = async (layer: PageObject, request: Request, scope: Container | undefined): Promise<PageObject> => {
    const layers: PageObject[] = [layer];
    let base: PageObject | undefined;
    let next = layer.layer?.base;
    const parent: PageParent | undefined = scope
      ? { request, scope, requestId: currentRequest()?.requestId, ...entryOf(layer.component) }
      : undefined;

    while (layerBases && parent && next !== undefined) {
      const answer = await layerBases(next, parent);
      const failed = next;

      if (answer.status !== 'page') {
        if (answer.httpStatus >= 500)
          guardedLog(() =>
            logger.error(
              `The base ${routeAtUrl(failed, parent)} of the layer [${layer.component}] failed (${answer.httpStatus}) — the layer shows alone`,
              { component: layer.component },
            ),
          );
        break;
      }

      if (!answer.page.layer) {
        base = answer.page;
        break;
      }

      if (layers.length >= MAX_LAYER_DEPTH) {
        guardedLog(() =>
          logger.error(
            `The layer [${layer.component}] has more than ${MAX_LAYER_DEPTH} bases stacked (a cycle?) — it shows alone`,
            { component: layer.component },
          ),
        );
        layers.splice(0, layers.length - 1);
        break;
      }

      layers.unshift(answer.page);
      next = answer.page.layer.base;
    }

    if (base) return { ...base, layers };
    // The neutral surface: the shared props only (the layout's), under the declared base's URL — never the base's data.
    const shared = scope?.has(SharedData) ? scope.make(SharedData) : undefined;
    const resolved = await resolvePageProps({}, shared, undefined);
    const csrf = scope?.has(PageSession) ? scope.make(PageSession).csrfToken() : undefined;
    const epoch = epochOf(scope);
    const surface: PageObject = {
      component: LAYER_BACKDROP,
      ...resolved,
      url: layers[0]!.layer?.base ?? layer.url,
      version: versionOf(layer.component),
      ...entryOf(layer.component),
      ...(csrf !== undefined ? { csrf } : {}),
      ...(epoch !== undefined ? { epoch } : {}),
      ...addressForm(),
      // What every page follows (the layout's bell) — the surface shows the layout.
      ...(await liveSubscriptions(shared?.liveChannels() ?? [], scope, LAYER_BACKDROP)),
    };

    for (const key of ['locale', 'fallbackLocale', 'timeZone'] as const) if (layer[key] !== undefined) surface[key] = layer[key];

    return JSON.parse(JSON.stringify({ ...surface, layers })) as PageObject;
  };

  /**
   * The flash messages a response the user is shown takes: those waiting in the session, then the result's own. Never
   * for a prefetch (the user has not asked for the page yet), an island or any other read-only request (a layer's base,
   * resolved in-process for its deep link): they leave them for the page.
   */
  const deliver = (request: Request, scope: Container | undefined, own: readonly FlashEntry[] = []): FlashMessage[] => {
    if (isPrefetch(request) || regionOf(request) === 'island') return [];
    if (scope?.has(ReadOnly) && scope.make(ReadOnly).active) return [];
    const flasher = scope?.has(Flasher) ? scope.make(Flasher) : undefined;

    // Only those of this document: a message another tab's request flashed waits for that tab.
    return serializedFlash([...(flasher?.takeFlash(documentOfRequest(request)) ?? []), ...own]);
  };

  return async (result, ctx, scope) => {
    if (isRedirectResult(result)) {
      const flasher = scope?.has(Flasher) ? scope.make(Flasher) : undefined;
      const translator = scope?.has(Translator) ? scope.make(Translator) : undefined;
      // The form's name comes from the body only if something read it already (`inputRead`): a redirect never waits on a body nobody asked
      // for — a stalled upload, a body that cannot be parsed — to name a form.
      const formName = write(ctx.request) ? formNameIn(ctx.inputRead?.()) : undefined;
      const response = result.toResponse(ctx.request, {
        routes: routes ?? noRouter,
        flasher,
        locale: translator?.locale,
        route: ctx.route,
        formName,
        intendedKey: scope?.has(IntendedKey) ? () => scope.make(IntendedKey).key : undefined,
      });

      // `closeLayer()` answered a layer's client with the close instead of a redirect: that JSON is never stored.
      if (response.headers.has(LAYER_CLOSE_HEADER)) markNeverStored(scope, ctx);

      // An action's redirect is not followed: its answer is what the user is shown, so it takes the flash messages.
      return isActionRequest(ctx.request) ? withFlash(response, deliver(ctx.request, scope)) : response;
    }

    if (isIslandResult(result)) {
      return islandResponse(
        result,
        ctx,
        versionOf(result.component),
        debug(ctx.request),
        scope,
        onPage,
        varied(PAGE_VARY),
        crossesEntry(ctx.request, result.component),
      );
    }

    if (isConflictResult(result)) {
      const translator = scope?.has(Translator) ? scope.make(Translator) : undefined;
      const raw = result.message;
      const message = translator
        ? raw === undefined
          ? translator.text('marmeon.errors.conflict', {}, 'Someone else changed this in the meantime.')
          : translator.has(raw)
            ? translator.text(raw)
            : raw
        : (raw ?? 'Someone else changed this in the meantime.');

      if (!isActionRequest(ctx.request) && asksForPage(ctx.request)) {
        const flasher = scope?.has(Flasher) ? scope.make(Flasher) : undefined;

        // Back to the form needs a request that writes and a session that keeps the conflict for its page. A GET (a prefetch, a link) never does
        // — no redirect loop, no write — and a route without a session is an API's: a header the client sent does not turn its answer into a failure.
        if (ctx.request.method === 'GET' || ctx.request.method === 'HEAD' || !flasher || flasher.started === false) {
          throw new HttpError(406, debug(ctx.request) ? CONFLICT_FOR_PAGE : undefined);
        }

        // Like a failed validation (back to the page its `_back` field names, else the `Referer`): the page's props are the current record, the flash is the conflict, `old()` the input. The input is a
        // convenience for the refilled form: a body that cannot be read (too large, malformed) leaves it out, the conflict still goes back.
        const input = await (ctx.input?.() ?? Promise.resolve({})).catch(() => ({}));
        const back = new RedirectResult()
          .backFrom(input)
          .withConflict({ message, current: result.current })
          .withInput(input)
          .header('vary', addVary(undefined, [...EXPECTS_JSON_VARY, PAGE_HEADER]).vary);

        return back.toResponse(ctx.request, {
          routes: routes ?? noRouter,
          flasher,
          locale: translator?.locale,
          formName: formNameIn(input),
        });
      }

      // No flash messages: a failure leaves them for the page. Never a location: the 409 must not read as a document change.
      markNeverStored(scope, ctx);

      return ownResponse(
        sizedJson(
          { message, current: result.current },
          {
            status: 409,
            headers: {
              ...addVary(undefined, [...EXPECTS_JSON_VARY, PAGE_HEADER]),
              [CONFLICT_HEADER]: '1',
              'cache-control': 'no-store',
            },
          },
        ),
      );
    }

    if (isJsonResult(result)) {
      const response = jsonResponse(result);

      // An action's data: with the messages its controller flashed — an API client's JSON leaves them for a page.
      return isActionRequest(ctx.request) ? withFlash(response, deliver(ctx.request, scope, flashOf(result))) : response;
    }

    if (!isViewResult(result)) return defaultToResponse(result, ctx);
    if (isActionRequest(ctx.request)) {
      // An action gets data, never a page: the types refuse such a route for `useAction` — a page here is a mistake.
      throw new HttpError(
        406,
        debug(ctx.request)
          ? `[${result.component}] is a page — an action (useAction) gets data: its controller returns this.json(…), a redirect or conflict(…), not this.view(…).`
          : undefined,
      );
    }

    if (regionOf(ctx.request) === 'island') {
      // `<Island route>` takes island routes only (a type error otherwise) — at runtime a page is not one either.
      throw new HttpError(
        404,
        debug(ctx.request)
          ? `[${result.component}] is a page, not an island — its controller returns this.view(…); an island's returns this.island(…).`
          : undefined,
      );
    }

    // A result is data: its status may have changed since view() checked it. Checked before any prop is computed or a
    // flash message is taken.
    assertStatus('view', result.status, true);
    // Before any prop is computed: a view no document can show fails first, and a client of another document loads the page fully.
    const pageVersion = versionOf(result.component);

    if (crossesEntry(ctx.request, result.component)) {
      if (debug(ctx.request) && ctx.request.method !== 'GET' && ctx.request.method !== 'HEAD') {
        guardedLog(() =>
          logger.warn(
            `[${result.component}] answered a ${ctx.request.method} from another package entry's document: the controller has run, and the browser loads this URL again with GET. A write that shows a page of another entry should redirect to it instead.`,
            { component: result.component },
          ),
        );
      }

      return entryChange(ctx.request, varied(PAGE_VARY));
    }

    const url = new URL(ctx.request.url);
    const shared = scope?.has(SharedData) ? scope.make(SharedData) : undefined;
    // Who the page is for: the session's scope for once props, its CSRF token for forms without JavaScript.
    const session = scope?.has(PageSession) ? scope.make(PageSession) : undefined;
    // The page's language — the request's translator speaks one of the app's locales (never a raw header value).
    const translator = scope?.has(Translator) ? scope.make(Translator) : undefined;
    // Who it is for and in which language, as a hash: a guest has a scope too, and a switch of language sends translated values again.
    const onceScope = onceScopeOf(session?.scope(), translator?.locale);
    // Once props the browser holds — under this scope only (another tab may have signed someone else in, or switched the language).
    const once = { component: result.component, held: heldOnceProps(ctx.request, onceScope) };
    // Shared props and the controller's (which win), resolved as far as this response sends them.
    const resolved = await resolvePageProps(
      pageOwnProps(result.props),
      shared,
      partialReloadOf(ctx.request, result.component),
      once,
    );
    const csrf = session?.csrfToken();
    // The session's epoch: the tabs of the browser compare it — on every page, a partial reload's too.
    const epoch = epochOf(scope);
    const pageSession = {
      ...(resolved.onceProps ? { onceScope } : {}),
      ...(csrf !== undefined ? { csrf } : {}),
      ...(epoch !== undefined ? { epoch } : {}),
    };
    const language = translator
      ? {
          locale: translator.locale,
          ...(translator.fallbackLocale ? { fallbackLocale: translator.fallbackLocale } : {}),
          ...(translator.timeZone ? { timeZone: translator.timeZone } : {}),
        }
      : {};
    // The parsed query, for `useQueryState`: what the URL set validly, and the defaults — never parsed again in the browser.
    const query = ctx.pageQuery ? { query: { ...ctx.pageQuery.values }, queryDefaults: { ...ctx.pageQuery.defaults } } : {};
    // The page of a localized route in each locale (set by `SetLocale`), for the language switcher and `hreflang`.
    const alternates = scope?.has(PageAlternates) ? scope.make(PageAlternates).paths : undefined;
    const layer = isLayerResult(result) ? layerInfo(result, ctx.request) : undefined;
    // The route that answered (`<Link activeMatch>`): its name and the path values of its match — never an internal one's nor one
    // `clientRoutes.except` lists, and none for an error page: it has no matched route, so no params.
    const matched = ctx.route;
    const matchedParams = ctx.routeParams;
    const route =
      matched?.routeName !== undefined && namedByPage.has(matched)
        ? {
            route: matched.routeName,
            ...(matchedParams && Object.keys(matchedParams).length > 0 ? { routeParams: { ...matchedParams } } : {}),
          }
        : {};
    // The channels it follows: its own and — a page, which shows the layout — the shared ones, signed for this session.
    const live = await liveSubscriptions(
      [...(layer ? [] : (shared?.liveChannels() ?? [])), ...liveOf(result)],
      scope,
      result.component,
    );
    const page: PageObject = {
      component: result.component,
      ...resolved,
      url: url.pathname + url.search,
      version: pageVersion,
      ...entryOf(result.component),
      ...language,
      ...addressForm(),
      ...(alternates ? { alternates: { ...alternates } } : {}),
      ...query,
      ...(layer ? { layer } : {}),
      ...route,
      ...pageSession,
      ...live,
    };
    // Shown to the user: it takes the flash messages — and a response with them is never kept by a cache (a document
    // from the HTTP cache would fire them again).
    const flash = deliver(ctx.request, scope, flashOf(result));

    if (flash.length > 0) page.flash = flash;
    onPage?.(ctx.request, page, layer ? 'layer' : 'page', () => propOrigins(result.props, shared, Object.keys(resolved.props)));
    // A prefetch takes none — but says when some wait: the client asks again on the click instead of showing it.
    const waiting =
      isPrefetch(ctx.request) &&
      (flashOf(result).length > 0 ||
        (scope?.has(Flasher) === true && scope.make(Flasher).hasFlash(documentOfRequest(ctx.request))));
    // A conflict in the props is shown once, like a message: never from a cache. Nor is the input of a form sent back (`_old`):
    // what the user typed stays out of the browser's cache, whatever the name filter let through.
    const unstored = flash.length > 0 || resolved.props._conflict != null || resolved.props._old != null;

    if (unstored) markNeverStored(scope, ctx);
    const headersOf = (never: boolean) => ({
      ...withoutVary(never ? withoutCaching(result.headers) : result.headers),
      vary: varied(pageVary(result.headers)),
      ...(never ? { 'cache-control': neverStored(result.headers) } : {}),
      ...(waiting ? { [FLASH_WAITING_HEADER]: 'true' } : {}),
    });
    const headers = headersOf(unstored);

    // Serialized once: what the browser gets is also what the server renders from — a Date is a string on both
    // sides (`Serialize<T>`), so the markup hydrates.
    const json = JSON.stringify(page);

    if (isVisit(ctx.request.headers)) {
      // A layer's page object, also to a plain visit: the client opens it over what is on screen.
      return ownResponse(
        sizedResponse(json, {
          status: result.status,
          headers: {
            ...headers,
            'content-type': 'application/json',
            ...protocolHeaders(),
            ...(layer ? { [REGION_HEADER]: 'layer' } : {}),
          },
        }),
      );
    }

    const sent = JSON.parse(json) as PageObject;

    if (layer) {
      // A deep link or a reload of a layer's URL: its declared base under it, resolved in-process — or the neutral
      // surface, when the base turns the user away. The base's deferred props load in the browser (its scope is gone).
      // The flash messages go with the document (the outermost page object), not with the layer in it.
      const { flash: _flash, ...top } = sent;
      const stacked = await deepLink(top, ctx.request, scope);

      if (sent.flash) stacked.flash = sent.flash;
      // The base the deep link resolved carries its own `_old` or `_conflict` into this document, whatever the layer's props say.
      const carried = [stacked, ...(stacked.layers ?? [])].some(
        (page) => page.props._old != null || page.props._conflict != null,
      );
      const documentHeaders = carried && !unstored ? headersOf(true) : headers;
      const { resolveIsland } = streaming(stacked, ctx.request, {}, scope);

      return ownResponse(
        documentResponse(await document(stacked, ctx.request, resolveIsland ? { resolveIsland } : {}, scope), {
          status: result.status,
          headers: { ...documentHeaders, 'content-type': 'text/html; charset=utf-8' },
        }),
      );
    }

    return ownResponse(
      documentResponse(await document(sent, ctx.request, streaming(sent, ctx.request, result.props, scope), scope), {
        status: result.status,
        headers: { ...headers, 'content-type': 'text/html; charset=utf-8' },
      }),
    );
  };
}

/** The kernel sends the answer of this request as `no-store` without the CDN headers it knows, whatever a middleware sets on it later. */
function markNeverStored(scope: Container | undefined, ctx: ResponseContext): void {
  // The error page rendered without the scope brings the request's jar in its context.
  const jar = scope?.has(CookieJar) ? scope.make(CookieJar) : (ctx as { cookies?: CookieJar }).cookies;

  jar?.markNeverStored();
}

/** A document as a response: one rendered whole is a string and has a known length, a streamed one has none (only a read would tell it). */
function documentResponse(body: string | ReadableStream<Uint8Array>, init: ResponseInit): Response {
  return typeof body === 'string' ? sizedResponse(body, init) : new Response(body, init);
}

/**
 * The answer to a visit of a page that belongs to another package entry's document: `409` with the address to load fully and
 * `x-marmeon-reload: entry` — no page object, so no prop of the page was computed and none is sent. The location is path and query only
 * (never a URL a proxy forwarded to), and the answer is never cached.
 */
function entryChange(request: Request, vary: string): Response {
  const url = new URL(request.url);

  return ownResponse(
    new Response(null, {
      status: 409,
      headers: {
        [LOCATION_HEADER]: localLocation(url.pathname, url.search),
        [RELOAD_HEADER]: 'entry',
        'cache-control': 'no-store',
        vary,
      },
    }),
  );
}

/** `response` with the flash messages it delivers — in a header: an action's body is its controller's data. */
function withFlash(response: Response, flash: readonly FlashMessage[]): Response {
  if (flash.length === 0) return response;
  const headers = new Headers(response.headers);

  headers.set(FLASH_HEADER, encodeURIComponent(JSON.stringify(flash)));
  neverStore(headers);

  return ownResponse(new Response(response.body, { status: response.status, statusText: response.statusText, headers }));
}

/**
 * The answer to an island's request: its region object as JSON — the page object of the island route, without
 * shared props and without the page's locale. Only for a region request (`x-marmeon-region: island`): anything else —
 * a direct hit, a page visit or a prefetch of the island's URL — is a 404 (an island has no head, layout or title).
 */
async function islandResponse(
  result: IslandResult,
  ctx: ResponseContext,
  version: string | null,
  debug: boolean,
  scope: Container | undefined,
  onPage: ResponseFactoryOptions['onPage'],
  vary: string,
  crossesEntry: boolean,
): Promise<Response> {
  const { request } = ctx;

  if (request.method !== 'GET' && request.method !== 'HEAD') {
    // The types refuse this already (`Route.post(…)` with an island's controller); a route built without them fails here.
    throw new Error(
      `[${result.component}] is an island, and islands answer GET requests only — ${ctx.route ? `the route ${routeLabel(ctx.route)}` : 'the route'} returned this.island(…).`,
    );
  }

  if (regionOf(request) !== 'island' || isPrefetch(request)) {
    throw new HttpError(
      404,
      debug
        ? `[${result.component}] is an island: it is loaded by <Island route> on a page (x-marmeon-region: island), never visited, linked or prefetched by itself.`
        : undefined,
    );
  }

  // An island of another document's entry is not this document's to load: nothing of it is computed.
  if (crossesEntry) {
    throw new HttpError(
      404,
      debug
        ? `[${result.component}] belongs to another package entry than the document that asks for it — an island is loaded by a page of its own entry.`
        : undefined,
    );
  }

  const url = new URL(request.url);
  // Its own props only: the page around it has the shared ones. Partial reloads of the island name its component.
  const resolved = await resolvePageProps(result.props, undefined, partialReloadOf(request, result.component));
  const query = ctx.pageQuery ? { query: { ...ctx.pageQuery.values }, queryDefaults: { ...ctx.pageQuery.defaults } } : {};
  // The channels it follows, signed for the session of the page around it (an island's request carries its cookie).
  const live = await liveSubscriptions(liveOf(result), scope, result.component);
  const region: RegionObject = {
    component: result.component,
    ...resolved,
    url: url.pathname + url.search,
    version,
    ...query,
    ...live,
  };

  onPage?.(request, region, 'island', () => propOrigins(result.props, undefined, Object.keys(resolved.props)));

  return ownResponse(
    sizedResponse(JSON.stringify(region), {
      status: 200,
      headers: { vary, 'content-type': 'application/json', ...protocolHeaders(), [REGION_HEADER]: 'island' },
    }),
  );
}

/**
 * What a region request's response becomes on its way out — whatever the island route's middleware or controller
 * answered: the region object passes, so does a 409 (a new build: the client loads the whole page again). A redirect, a
 * 401 or a 423 is `unauthorized`, a 403 `forbidden` — `204` with `x-marmeon-region-status`, the redirect never followed,
 * so the island shows its fallback and the page never navigates. Anything else is an `exception`, with its status (an
 * error's JSON body, from the kernel, stays for development).
 *
 * A `304` that carries the island header passes too: an app's own ETag middleware answered the browser's revalidation of
 * a cached island, and the browser hands `fetch` that cached answer, not the 304. Without the header a 304 is a redirect-like
 * outcome, `unauthorized`.
 */
export async function toRegionResponse(response: Response): Promise<Response> {
  if ((response.ok || response.status === 304) && response.headers.get(REGION_HEADER) === 'island') return response;
  if (response.status === 409 && response.headers.has(LOCATION_HEADER)) return response;
  const outcome = regionOutcome(response.status);
  let headers = new Headers(response.headers);

  for (const name of ['location', 'set-cookie', 'content-length', PAGE_HEADER, REGION_HEADER]) headers.delete(name);
  headers.set(REGION_STATUS_HEADER, outcome);
  // An outcome is about who asked, and the island URL answers otherwise without the header: kept by the visitor's browser at
  // most, when the route's own Cache-Control says so (a shared cache would hand one visitor's refusal to the next), and kept apart.
  if (headers.has('cache-control')) headers = keepFromSharedCaches(new Response(null, { headers })).response.headers;
  else neverStore(headers);
  const vary = headers.get('vary');

  if (!(vary && listedNames(vary.toLowerCase()).includes(REGION_HEADER)))
    headers.set('vary', vary ? `${vary}, ${REGION_HEADER}` : REGION_HEADER);
  const json = response.headers.get('content-type')?.includes('json') ?? false;

  if (outcome !== 'exception' || !json) {
    await response.body?.cancel();
    headers.delete('content-type');

    // A success without the island header is a marked controller that answered without an island: no island, a 404.
    return ownResponse(
      new Response(null, {
        status: outcome === 'exception' ? (response.ok ? 404 : response.status >= 400 ? response.status : 500) : 204,
        headers,
      }),
    );
  }

  // A JSON success stays a 2xx: the readers of an island's answer (the kernel, the browser's transport) take a 2xx without the
  // island header for "no island" and drop its body. As a 404 its `message` would be relayed like a route's error text.
  return ownResponse(
    new Response(response.body, {
      status: response.ok ? response.status : response.status >= 400 ? response.status : 500,
      headers,
    }),
  );
}

/**
 * What an action's response becomes on its way out — whatever its route's middleware or controller answered:
 * - a redirect is not followed (the browser's `fetch` would, and the action would read the next page): `204` with
 *   {@link ACTION_REDIRECT_HEADER} — the client reports where it pointed;
 * - a 409 with `x-marmeon-location` (signed out through the action, a new build) passes: the client loads that page;
 * - never kept by any cache (`no-store`, whatever the route set): the answer is about who asked, at that moment;
 * - when `request` sends `x-marmeon-flash-body: true` and the flash messages exceed {@link FLASH_HEADER_LIMIT}, the body becomes
 *   `{ status, data?, flash }` and the header goes: a redirect is then a `200` that keeps `x-marmeon-redirect`. A body that is
 *   no plain JSON (encoded, another type), a header that is no array of messages, and a 409 with `x-marmeon-location` keep the
 *   answer as it is.
 */
export async function toActionResponse(response: Response, request: Request): Promise<Response> {
  const headers = new Headers(response.headers);

  neverStore(headers);
  const vary = headers.get('vary');

  if (!(vary && listedNames(vary.toLowerCase()).includes(ACTION_HEADER)))
    headers.set('vary', vary ? `${vary}, ${ACTION_HEADER}` : ACTION_HEADER);
  const location = response.status >= 300 && response.status < 400 ? response.headers.get('location') : null;
  // Flash messages over the header's limit go into the body for a client that accepts them there: after every middleware, which saw the redirect as it was.
  // A 409 with `x-marmeon-location` is a document change: the client reads that and nothing of the body.
  const messages =
    request.headers.get(FLASH_BODY_HEADER) === 'true' && (location !== null || !response.headers.has(LOCATION_HEADER))
      ? overLimitFlash(headers.get(FLASH_HEADER))
      : undefined;

  if (location !== null) {
    await response.body?.cancel();
    for (const name of ['location', 'content-type', 'content-length']) headers.delete(name);
    headers.set(ACTION_REDIRECT_HEADER, location);

    return messages ? flashBody(204, undefined, messages, headers) : ownResponse(new Response(null, { status: 204, headers }));
  }

  if (messages && isPlainJson(response)) {
    const bytes = new Uint8Array(await response.arrayBuffer());
    let data: unknown;

    try {
      data = bytes.length === 0 ? undefined : JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    } catch {
      // Not JSON after all: no envelope can carry it, so the answer stays as it was.
      return ownResponse(new Response(bytes, { status: response.status, statusText: response.statusText, headers }));
    }

    return flashBody(response.status, data, messages, headers);
  }

  return ownResponse(new Response(response.body, { status: response.status, statusText: response.statusText, headers }));
}

/** The flash messages of a header value over {@link FLASH_HEADER_LIMIT} — undefined for a smaller one or one that is no array. */
function overLimitFlash(value: string | null): unknown[] | undefined {
  if (value === null || value.length <= FLASH_HEADER_LIMIT) return undefined;
  try {
    const parsed: unknown = JSON.parse(decodeURIComponent(value));

    return Array.isArray(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** An empty body, or one that is JSON as sent (no `content-encoding`) — the only bodies an envelope can carry as data. */
function isPlainJson(response: Response): boolean {
  if (response.headers.has('content-encoding')) return false;

  return response.body === null || (response.headers.get('content-type') ?? '').toLowerCase().includes('json');
}

/**
 * The most an action's `x-marmeon-flash` header carries, encoded. nginx's default buffer of 4 or 8 KB holds the status line and
 * every header of an answer: the cookies and the app's own headers need the rest, so larger messages travel in the body.
 */
export const FLASH_HEADER_LIMIT = 1024;

/** The envelope `{ status, data?, flash }` as the body of `headers`' answer: a null-body status answers 200, the envelope keeps the original. */
function flashBody(status: number, data: unknown, flash: unknown[], headers: Headers): Response {
  for (const name of [FLASH_HEADER, 'content-length', 'content-type', 'content-encoding', 'etag']) headers.delete(name);
  headers.set(FLASH_BODY_HEADER, 'true');
  const nullBody = status === 204 || status === 205 || status === 304;

  return ownResponse(sizedJson({ status, data, flash }, { status: nullBody ? 200 : status, headers }));
}

/**
 * A page request (or an upload's target request) answered with a redirect to another origin becomes `409` with `x-marmeon-location`
 * and `x-marmeon-reload: foreign`, the client's full load.
 * The client's `fetch` would follow the redirect and send its `x-xsrf-token` header on to that origin. "Another" is measured
 * against the origin the request came to (after `SERVER_TRUSTED_PROXIES`); a protocol-relative `//host` is another origin. Same-origin
 * redirects, and anything but http(s), pass as they are.
 */
export async function leaveForeignRedirect(response: Response, request: Request): Promise<Response> {
  const location = response.status >= 300 && response.status < 400 ? response.headers.get('location') : null;

  if (location === null) return response;
  let target: URL;

  try {
    target = new URL(location, request.url);
  } catch {
    return response;
  }

  if ((target.protocol !== 'http:' && target.protocol !== 'https:') || target.origin === new URL(request.url).origin)
    return response;
  await response.body?.cancel();
  const headers = new Headers(response.headers);

  for (const name of ['location', 'content-type', 'content-length', PAGE_HEADER, TURNED_AWAY_HEADER]) headers.delete(name);
  headers.set(LOCATION_HEADER, target.href);
  // Leaving the app, not signing in or out: a visit that kept the page asks its navigation guard before it goes.
  headers.set(RELOAD_HEADER, 'foreign');
  // The answer depends on the request kind: a shared cache must not hand this 409 to a plain load.
  neverStore(headers);
  varyBy(headers, [PAGE_HEADER, UPLOAD_HEADER]);

  return ownResponse(new Response(null, { status: 409, headers }));
}

/** Adds `names` to the `Vary` of `headers`. */
function varyBy(headers: Headers, names: readonly string[]): void {
  const vary = headers.get('vary');

  headers.set('vary', addVary(vary ? { vary } : undefined, names).vary);
}

/**
 * The marked redirect (`x-marmeon-turned-away`) a middleware answered a visit's write with, for a client that asks, becomes
 * `204` with the mark and the address in `x-marmeon-redirect`: the client asks for that page itself and reports no success.
 * Only 301, 302 and 303 to this origin (307 and 308 repeat the method); path and query alone are sent, never a host.
 */
export async function reportTurnedAway(response: Response, request: Request): Promise<Response> {
  if (request.method === 'GET' || request.method === 'HEAD') return response;
  if (request.headers.get(TURNED_AWAY_HEADER) !== '1' || response.headers.get(TURNED_AWAY_HEADER) !== '1') return response;
  const location = [301, 302, 303].includes(response.status) ? response.headers.get('location') : null;

  if (location === null) return response;
  let target: URL;

  try {
    target = new URL(location, request.url);
  } catch {
    return response;
  }

  if ((target.protocol !== 'http:' && target.protocol !== 'https:') || target.origin !== new URL(request.url).origin)
    return response;
  await response.body?.cancel();
  const headers = new Headers(response.headers);

  for (const name of ['location', 'content-type', 'content-length']) headers.delete(name);
  headers.set(ACTION_REDIRECT_HEADER, localLocation(target.pathname, target.search));
  neverStore(headers);
  varyBy(headers, [PAGE_HEADER, TURNED_AWAY_HEADER]);

  return ownResponse(new Response(null, { status: 204, headers }));
}

/**
 * A `409` with `x-marmeon-location` (a new build, a page of another package entry) is never cached: it lies under the URL the
 * client loads fully next, and a CDN that kept it would answer that load too. Any other response passes as it is.
 */
export function neverStoreFullLoad(response: Response): Response {
  if (response.status !== 409 || !response.headers.has(LOCATION_HEADER)) return response;
  const editable = editableResponse(response);

  neverStore(editable.headers);

  return editable;
}

/**
 * The answer of a live validation: never cached (`no-store`, `Vary`), and a redirect of its route — middleware that sends
 * a guest away, say — becomes `204` with `x-marmeon-redirect`, like an action's: reported, not followed. Only its own `204` and
 * `422` carry `x-marmeon-validated` (the router's and the kernel's) — what the client takes for a result.
 */
export async function toLiveValidationResponse(response: Response): Promise<Response> {
  const headers = new Headers(response.headers);

  neverStore(headers);
  const vary = headers.get('vary');

  if (!(vary && listedNames(vary.toLowerCase()).includes(VALIDATE_HEADER)))
    headers.set('vary', vary ? `${vary}, ${VALIDATE_HEADER}` : VALIDATE_HEADER);
  const location = response.status >= 300 && response.status < 400 ? response.headers.get('location') : null;

  if (location !== null) {
    await response.body?.cancel();
    for (const name of ['location', 'content-type', 'content-length', VALIDATED_HEADER]) headers.delete(name);
    headers.set(ACTION_REDIRECT_HEADER, location);

    return ownResponse(new Response(null, { status: 204, headers }));
  }

  return ownResponse(new Response(response.body, { status: response.status, statusText: response.statusText, headers }));
}

function regionOutcome(status: number): RegionOutcomeStatus {
  if ((status >= 300 && status < 400) || status === 401 || status === 423) return 'unauthorized';
  if (status === 403) return 'forbidden';

  return 'exception';
}

/** An error's name, message and stack for a log line's context — its text masked by `redactor` (the app's). */
function errorFields(original: unknown, redactor: Redactor): { exception: string; message: string; stack?: string } {
  const error = shownFor(original) ?? original;

  // Total: a getter or a proxy trap that throws gives the fixed text, so the line still names the failure.
  try {
    if (!(error instanceof Error)) return { exception: 'Error', message: redactor.text(printable(error)) };

    return {
      exception: error.name,
      message: redactor.text(error.message),
      ...(error.stack === undefined ? {} : { stack: redactor.text(error.stack) }),
    };
  } catch {
    return { exception: 'Error', message: 'Unprintable error' };
  }
}

/** The document a request of the client core names (`x-marmeon-document`, the tabSync feature) — undefined: none (a full page load). */
function documentOfRequest(request: Request): string | undefined {
  return request.headers.get(DOCUMENT_HEADER) ?? undefined;
}

const CONFLICT_FOR_PAGE =
  'A conflict goes back to the form that sent it, which needs a POST, PUT, PATCH or DELETE in a route with a session (the web group); this request is a GET, or its route has no session — return conflict(…) only from a route that those call, or one an action or API client calls.';

// A page-protocol request, or one whose first accepted type is HTML (a form posted without JavaScript): it wants a page, not JSON.
// No `Accept`, or a wildcard, is an API client's.
function asksForPage(request: Request): boolean {
  if (request.headers.has(PAGE_HEADER)) return true;
  const first = (request.headers.get('accept') ?? '').split(',')[0]!.split(';')[0]!.trim().toLowerCase();

  return first === 'text/html' || first === 'application/xhtml+xml';
}
