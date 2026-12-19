import { Logger, Redactor, token } from '@marmeon/core';
import { guardedLog } from '@marmeon/core/internal';
import { routeLabel, type LabeledRoute } from '@marmeon/router/internal';
import {
  editableResponse,
  RequestNonce,
  type CookieDefaults as CookieDefaultsOptions,
  type HttpContext,
  type MiddlewareClass,
  type Next,
} from '@marmeon/router';

/**
 * @internal The session and the kernel's: `SESSION_SECURE_COOKIE` decides `Secure` for every cookie. What every cookie of a request gets unless its `set` says otherwise — `@marmeon/session` binds it from its config
 * (`secure`: `SESSION_SECURE_COOKIE`, which follows `APP_URL`), the kernel hands it to each request's cookie jar.
 */
export type CookieDefaults = CookieDefaultsOptions;
/** @internal The session and the kernel's. */
export const CookieDefaults = token<CookieDefaults>('CookieDefaults');

/** Stands for the response's nonce in a directive: `scriptSrc: [NONCE, "'strict-dynamic'"]` → `script-src 'nonce-…' 'strict-dynamic'`. */
export const NONCE: unique symbol = Symbol('nonce');

/** A source of a directive — `'self'`, `https://cdn.example`, `'strict-dynamic'` (quoted as in the header) — or {@link NONCE}. */
export type CspSource = string | typeof NONCE;

/**
 * The directives of a policy, camel-cased (`scriptSrc` → `script-src`). A list of sources, `true` for a directive without
 * sources (`upgradeInsecureRequests`), `false` to leave one of the defaults out.
 */
export interface CspDirectives {
  defaultSrc?: readonly CspSource[] | false;
  scriptSrc?: readonly CspSource[] | false;
  scriptSrcElem?: readonly CspSource[] | false;
  scriptSrcAttr?: readonly CspSource[] | false;
  styleSrc?: readonly CspSource[] | false;
  styleSrcElem?: readonly CspSource[] | false;
  styleSrcAttr?: readonly CspSource[] | false;
  imgSrc?: readonly CspSource[] | false;
  fontSrc?: readonly CspSource[] | false;
  connectSrc?: readonly CspSource[] | false;
  mediaSrc?: readonly CspSource[] | false;
  objectSrc?: readonly CspSource[] | false;
  frameSrc?: readonly CspSource[] | false;
  childSrc?: readonly CspSource[] | false;
  workerSrc?: readonly CspSource[] | false;
  manifestSrc?: readonly CspSource[] | false;
  baseUri?: readonly CspSource[] | false;
  formAction?: readonly CspSource[] | false;
  frameAncestors?: readonly CspSource[] | false;
  sandbox?: readonly string[] | true | false;
  reportUri?: readonly string[] | false;
  reportTo?: readonly string[] | false;
  requireTrustedTypesFor?: readonly string[] | false;
  trustedTypes?: readonly string[] | false;
  upgradeInsecureRequests?: boolean;
}

/** The policy `contentSecurityPolicy()` sends: its directives, plus `reportOnly`. See docs/csp.md#adding-directives. */
export interface ContentSecurityPolicyOptions extends CspDirectives {
  /** `Content-Security-Policy-Report-Only`: the browser reports what the policy would block (`reportUri`/`reportTo`), and blocks nothing. */
  reportOnly?: boolean;
}

/**
 * The strict default: scripts only with the response's nonce — and what those load (`'strict-dynamic'`: the entry's
 * chunks, React's streamed scripts carry the nonce themselves) — no plugins, no `<base>` pointing elsewhere. Styles, images and
 * connections are not restricted: add those directives for your app.
 */
export const DEFAULT_CSP: Readonly<CspDirectives> = Object.freeze<CspDirectives>({
  scriptSrc: [NONCE, "'strict-dynamic'"],
  objectSrc: ["'none'"],
  baseUri: ["'self'"],
});

const HEADER = 'content-security-policy';
const REPORT_ONLY_HEADER = 'content-security-policy-report-only';

/** Where the nonce goes in the compiled header (sources cannot contain it). */
const SLOT = '\u0000';

/** The policy as header pieces: joined with the nonce per response — or one fixed string when it names none. */
export function compilePolicy(directives: CspDirectives): { pieces: readonly string[]; usesNonce: boolean } {
  const out: string[] = [];

  for (const [key, value] of Object.entries(directives) as [string, readonly CspSource[] | boolean | undefined][]) {
    if (value === undefined || value === false) continue;
    if (!/^[a-z][a-zA-Z]*$/.test(key))
      throw new TypeError(`contentSecurityPolicy(): "${key}" is not a directive (camel-cased, like scriptSrc).`);
    const name = key.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);

    if (value === true) {
      out.push(name);
      continue;
    }

    const sources = value.map((source) => {
      if (source === NONCE) return `'nonce-${SLOT}'`;
      if (typeof source !== 'string' || source === '' || /[;,\r\n]/.test(source) || source.includes(SLOT)) {
        throw new TypeError(
          `contentSecurityPolicy(): ${JSON.stringify(source)} in ${key} is not a source (no ";", "," or line breaks).`,
        );
      }

      return source;
    });

    out.push(sources.length > 0 ? `${name} ${sources.join(' ')}` : name);
  }

  const pieces = out.join('; ').split(SLOT);

  return { pieces, usesNonce: pieces.length > 1 };
}

/**
 * A `Content-Security-Policy` for the documents the app renders — opt-in, with a strict default ({@link DEFAULT_CSP}). Each
 * response gets its own nonce (`ctx.nonce()`). Only HTML responses without a policy of their own get the header. A page cached
 * publicly with a nonce is logged once: a shared cache would hand the same nonce to everybody. See docs/csp.md#adding-directives
 * and docs/csp.md#pages-in-a-shared-cache.
 */
export function contentSecurityPolicy(options: ContentSecurityPolicyOptions = {}): MiddlewareClass<{}, {}> {
  const { reportOnly = false, ...given } = options;
  const { pieces, usesNonce } = compilePolicy({ ...DEFAULT_CSP, ...given });
  const fixed = pieces.join('');
  const header = reportOnly ? REPORT_ONLY_HEADER : HEADER;
  const warned = new Set<LabeledRoute | undefined>();

  const ContentSecurityPolicy = class {
    readonly #nonce: RequestNonce;
    readonly #logger: Logger;
    readonly #redactor: Redactor;

    constructor(nonce: RequestNonce, logger: Logger, redactor: Redactor) {
      this.#nonce = nonce;
      this.#logger = logger;
      this.#redactor = redactor;
    }

    async handle(ctx: HttpContext, next: Next<{}>): Promise<Response> {
      // Documents rendered inside need the nonce; a response that turns out to be JSON never makes one.
      if (usesNonce) this.#nonce.want();
      const response = await next();

      if (
        !isDocument(response.headers.get('content-type')) ||
        response.headers.has(HEADER) ||
        response.headers.has(REPORT_ONLY_HEADER)
      ) {
        return response;
      }

      if (usesNonce) this.#warnIfShared(ctx, response);
      const value = usesNonce ? pieces.join(this.#nonce.value) : fixed;
      // In place when the framework made the document for this request; a copy otherwise (one an app may hand out twice — the
      // nonce is this response's alone —, or with immutable headers).
      const secured = editableResponse(response);

      secured.headers.set(header, value);

      return secured;
    }

    #warnIfShared(ctx: HttpContext, response: Response): void {
      warnIfSharedNonce(
        this.#logger,
        warned,
        ctx.route,
        (text) => this.#redactor.text(text),
        response,
        "Keep the page private (no cacheControl('public …')) or leave it out of contentSecurityPolicy().",
      );
    }
  };

  Object.defineProperty(ContentSecurityPolicy, 'name', { value: 'ContentSecurityPolicy' });

  return ContentSecurityPolicy;
}

const DEFAULT_PIECES = compilePolicy(DEFAULT_CSP).pieces;

/**
 * @internal The kernel's too. Logs once per route (`warned` keeps the routes) that a response with a nonce asks shared caches to
 * keep itself: a shared cache would hand the same nonce to everybody. The line names the route as declared, never the request's
 * path: a value in a path can be a secret no mask knows. `mask` is the app's redaction, for a secret written into a pattern; the
 * message is never masked by the logger. Responses outside any route share one line.
 */
export function warnIfSharedNonce(
  logger: Logger,
  warned: Set<LabeledRoute | undefined>,
  route: LabeledRoute | undefined,
  mask: (text: string) => string,
  response: Response,
  remedy: string,
): void {
  const cache = response.headers.get('cache-control')?.toLowerCase() ?? '';

  if (!/\bpublic\b|\bs-maxage\b/.test(cache)) return;
  const label = route === undefined ? undefined : mask(routeLabel(route));
  // The route itself, not its masked label: two routes whose patterns mask alike are two warnings. A localized address is its
  // source's route. `undefined` stands for every response outside any route.
  const key = route?.generatedFrom ?? route;

  if (warned.has(key) || warned.size > 100) return;
  warned.add(key);
  // Once per route: the mark is taken back when the sink did not take the line, so the next response tries again.
  const taken = guardedLog(() =>
    logger.warn(
      `${label === undefined ? 'A page outside any route' : `The route ${label}`} is cached publicly (Cache-Control: ${cache}) and carries a CSP nonce: ` +
        `a shared cache hands the same nonce to everybody, and a script injected into the page could reuse it. ${remedy}`,
      label === undefined ? {} : { route: label },
    ),
  );

  if (!taken) warned.delete(key);
}

/**
 * @internal The kernel's, for the document of a package entry. Gives an HTML response that carries no enforced policy — from a route group
 * or the app — {@link DEFAULT_CSP} with `nonce`, the one the document's tags carry. A report-only policy stays beside it. `onNonce` sees the response the default is added to. Any other
 * response is returned as it is. See docs/csp.md#policies-of-a-package-area.
 */
export function withDefaultPolicy(response: Response, nonce: string, onNonce?: (response: Response) => void): Response {
  if (!isDocument(response.headers.get('content-type')) || response.headers.has(HEADER)) return response;
  onNonce?.(response);
  const secured = editableResponse(response);

  secured.headers.set(HEADER, DEFAULT_PIECES.join(nonce));

  return secured;
}

/** A document a browser runs scripts in: HTML or XHTML — a media type is case-insensitive (`Text/HTML` is HTML too). */
function isDocument(contentType: string | null): boolean {
  const type = contentType?.split(';')[0]!.trim().toLowerCase();

  return type === 'text/html' || type === 'application/xhtml+xml';
}
