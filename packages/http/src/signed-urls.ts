import { createHmac, hkdfSync, timingSafeEqual } from 'node:crypto';
import { Clock, durationToSeconds, type Duration } from '@marmeon/core';
import { withCode } from '@marmeon/core/internal';
import { fillPath, localeAddress } from '@marmeon/router/internal';
import { EncryptionConfig } from '@marmeon/encryption';
import {
  HttpError,
  Router,
  toSearchParams,
  type CheckRouteName,
  type HttpContext,
  type Next,
  type Param,
  type ParamsOf,
  type RouteNameInput,
} from '@marmeon/router';

/** The route's path parameters, plus any others — those are signed into the query. */
export type SignedParams<N extends string> = ParamsOf<N> & Readonly<Record<string, Param>>;

/** A signed link to a named route: when it stops working, and where it points. */
export interface SignedRouteOptions {
  /** Stops working after this (seconds, or `{ days: 7 }`). A link that never expires is `foreverSignedRoute()`. */
  readonly expiresIn: Duration;
  /** Prepended to the path: `https://app.example` → an absolute link, e.g. for a mail. */
  readonly base?: string;
}

/** A signed link to a named route that never expires. */
export interface ForeverSignedRouteOptions {
  /** Prepended to the path: `https://app.example` → an absolute link, e.g. for a mail. */
  readonly base?: string;
}

/** What a check accepts besides an unexpired link. */
export interface SignatureCheckOptions {
  /** Accept a link without `expires` (a `foreverSignedRoute()` link). Default `false`: such a link is refused. An expired link is refused either way. */
  readonly forever?: boolean;
}

/** What `signed()` can be told about a route. */
export interface SignedMiddlewareOptions extends SignatureCheckOptions {
  /**
   * Leave the route out of CSRF verification when — and only when — the request carries a valid signature, e.g. the
   * one-click unsubscribe a mail client posts without a cookie. Without a valid signature the CSRF check applies as usual.
   * The signature covers the path and the query, not the body or the session: act only on what the link names, never on the
   * session's user or the request's body, since the CSRF check is off for every request that carries the link.
   * See docs/csrf.md#a-link-in-a-mail-that-posts.
   */
  readonly withoutCsrf?: boolean;
}

/** A signed path (not a named route): its query, its expiry, its base. */
export interface SignedPathOptions extends SignedRouteOptions {
  /** Signed with the path (`signature` and `expires` are reserved). */
  readonly query?: Readonly<Record<string, string>>;
}

/** A key for one purpose, derived from `APP_KEY` (HKDF): a signature is never also a cookie or session key. */
function derive(key: Uint8Array, purpose: string): Buffer {
  return Buffer.from(hkdfSync('sha256', key, new Uint8Array(0), `marmeon:${purpose}`, 32));
}

/**
 * Signed URLs: links that prove the app made them — HMAC-SHA-256 over the path and the sorted query, with a key derived from
 * `APP_KEY` (and `APP_PREVIOUS_KEYS`, so links survive a key rotation). Protect the route with `signed()`. The host is not
 * signed: behind proxies, the request host is not always the public one. See docs/urls.md#signed-urls.
 *
 * ```ts
 * const url = signer.signedRoute('auth.verification.verify', { id: user.id, hash }, { expiresIn: { minutes: 60 }, base: config.url });
 * ```
 */
export class UrlSigner {
  readonly #router: Router;
  readonly #keys: readonly Buffer[];
  readonly #clock: Clock;

  /** @internal Built by the container. */
  constructor(router: Router, config: EncryptionConfig, clock: Clock) {
    this.#router = router;
    this.#keys = [config.key, ...config.previousKeys].map((key) => derive(key, 'signed-url'));
    this.#clock = clock;
  }

  /**
   * A signed link to a named route that stops working after `expiresIn`. Parameters the path does not take go into the
   * query — and are signed with it (`{ id, hash, list: 'news' }`).
   */
  signedRoute<const N extends RouteNameInput>(
    name: CheckRouteName<N>,
    params: SignedParams<N>,
    options: SignedRouteOptions,
  ): string {
    return this.#sign(this.#route(name, params), this.#expiry(options), options);
  }

  /** A signed link to a named route that never expires: for the rare link that must work for good, e.g. an unsubscribe. */
  foreverSignedRoute<const N extends RouteNameInput>(
    name: CheckRouteName<N>,
    params: SignedParams<N>,
    options: ForeverSignedRouteOptions = {},
  ): string {
    return this.#sign(this.#route(name, params), undefined, options);
  }

  /**
   * A signed link to a path the app serves without a route name — e.g. a file of a disk
   * (`/_marmeon/storage/local/exports/7.json`). `path` is used as given: percent-encode its segments.
   */
  signedPath(path: string, options: SignedPathOptions): string {
    if (!path.startsWith('/') || path.includes('?') || path.includes('#'))
      throw new Error(`signedPath() takes a path without query or fragment, not "${path}".`);
    const expires = this.#expiry(options);
    const query = new URLSearchParams();

    for (const [key, value] of Object.entries(options.query ?? {})) {
      if (key === 'signature' || key === 'expires') throw new Error(`"${key}" is reserved in signed URLs.`);
      query.set(key, value);
    }

    return this.#sign({ path, query }, expires, options);
  }

  /**
   * Whether `url` (absolute, or path and query) carries a valid, unexpired signature. A link without `expires` is valid only
   * with `{ forever: true }`, the way a route says it with `signed({ forever: true })`.
   */
  hasValidSignature(url: string | URL, options: SignatureCheckOptions = {}): boolean {
    const parsed = new URL(url, 'http://signed.invalid');
    const signature = parsed.searchParams.get('signature');

    if (!signature || !/^[0-9a-f]{64}$/.test(signature)) return false;
    const expires = parsed.searchParams.get('expires');

    if (expires === null && options.forever !== true) return false;
    if (expires !== null && (!/^\d{1,12}$/.test(expires) || Number(expires) <= Math.floor(this.#clock.now() / 1000)))
      return false;
    const payload = canonical(parsed.pathname, parsed.searchParams);
    const given = Buffer.from(signature, 'hex');
    // Every key is tried, the comparison is constant-time: the time does not tell which key nearly matched.
    let valid = false;

    for (const key of this.#keys) valid = timingSafeEqual(createHmac('sha256', key).update(payload).digest(), given) || valid;

    return valid;
  }

  /** Seconds since the epoch, by the app's clock. */
  #expiry(options: { readonly expiresIn: Duration } | undefined): number {
    // Untyped callers get the same refusal as typed ones: no expiry given means no link, not a link that lives for ever.
    if (options?.expiresIn === undefined)
      throw new TypeError(
        'A signed link needs `expiresIn`, e.g. `{ expiresIn: { minutes: 60 } }`; for a named route that never expires, foreverSignedRoute().',
      );
    const seconds = Math.floor(durationToSeconds(options.expiresIn));

    // A link that is dead when made is a mistake, not a short expiry.
    if (seconds < 1) throw new RangeError('A signed link needs an `expiresIn` of at least one second.');

    return Math.floor(this.#clock.now() / 1000) + seconds;
  }

  #route(name: string, params: Readonly<Record<string, Param>>): { path: string; query: URLSearchParams } {
    const route = this.#router.findByName(name);

    if (!route) throw new Error(withCode('H4', `Route [${name}] is not defined.`));
    if (typeof params !== 'object' || params === null)
      throw new TypeError(`Route [${name}] needs its parameters: pass \`{}\` when it has none.`);
    for (const key of ['signature', 'expires']) if (key in params) throw new Error(`"${key}" is reserved in signed URLs.`);
    // The same code path as `Router.url()`: path parameters into the path, the rest into the query. The page of the locale without a
    // prefix is signed at its address (`/x`): signed as `/de/x`, the link would be answered with a redirect, which the check refuses.
    const bare = route.localized && typeof params.locale === 'string' && params.locale === this.#router.unprefixedLocale;
    const { path, rest } = bare
      ? localeAddress(name, route.path, params, params.locale as string, this.#router.unprefixedLocale, this.#router.locales)
      : fillPath(name, route.path, params);

    return { path, query: toSearchParams(rest) };
  }

  #sign(
    { path, query }: { path: string; query: URLSearchParams },
    expires: number | undefined,
    { base }: ForeverSignedRouteOptions,
  ): string {
    if (expires !== undefined) query.set('expires', String(expires));
    const signature = createHmac('sha256', this.#keys[0]!).update(canonical(path, query)).digest('hex');

    query.set('signature', signature);
    const relative = `${path}?${query.toString()}`;

    return base === undefined ? relative : new URL(relative, base).href;
  }
}

/** Path plus the query without `signature`, sorted — the order of parameters changes nothing. */
function canonical(path: string, query: URLSearchParams): string {
  const pairs = [...query]
    .filter(([key]) => key !== 'signature')
    .sort(([a, x], [b, y]) => (a === b ? (x < y ? -1 : x > y ? 1 : 0) : a < b ? -1 : 1));

  return `${path}?${new URLSearchParams(pairs).toString()}`;
}

/** Middleware that lets only signed links through: a missing, wrong or expired signature, or a link without `expires`, answers 403. */
export class ValidateSignature {
  /** Read by `marmeon check`: only the holder of a link this app signed gets past. See docs/middleware.md#declaring-what-a-middleware-ensures. */
  static readonly ensures = ['authenticated'] as const;

  readonly #signer: UrlSigner;

  /** @internal Built by the container. */
  constructor(signer: UrlSigner) {
    this.#signer = signer;
  }

  /** @internal Whether a link without `expires` passes; `signed({ forever: true })` sets it. */
  protected readonly forever: boolean = false;

  handle(ctx: HttpContext, next: Next<{}>) {
    if (!this.#signer.hasValidSignature(ctx.request.url, { forever: this.forever }))
      throw new HttpError(403, 'Invalid signature.', {}, { key: 'marmeon.errors.signature' });

    return next();
  }
}

/** The middleware of `signed({ forever: true })`: it also lets through a link without `expires`. */
class ForeverValidateSignature extends ValidateSignature {
  protected override readonly forever: boolean = true;
}

/** The classes `signed({ withoutCsrf: true })` made, and whether they take a link without `expires`: a map, so nothing else can claim to be one. */
const WITHOUT_CSRF = new WeakMap<object, boolean>();

/** The middleware of `signed({ withoutCsrf: true })`; the CSRF check asks the signer itself. */
class SignedWithoutCsrf extends ValidateSignature {}
/** The middleware of `signed({ forever: true, withoutCsrf: true })`. */
class ForeverSignedWithoutCsrf extends ForeverValidateSignature {}
WITHOUT_CSRF.set(SignedWithoutCsrf, false);
WITHOUT_CSRF.set(ForeverSignedWithoutCsrf, true);

/**
 * Whether `layer` is the middleware of `signed({ withoutCsrf: true })`: `{ forever }` says whether it takes a link without
 * `expires`; `undefined`, it is not one. The CSRF check skips a route that has one, for a request with a valid signature. @internal
 */
export function withoutCsrfSignature(layer: unknown): { readonly forever: boolean } | undefined {
  if (typeof layer !== 'function' || !WITHOUT_CSRF.has(layer)) return undefined;

  return { forever: WITHOUT_CSRF.get(layer)! };
}

/**
 * `Route.middleware(signed()).get('/email/verify/:id/:hash', …)` lets through links with a valid signature that have not expired;
 * a link without `expires` is refused. A route whose links are made by `foreverSignedRoute()` says so with
 * `signed({ forever: true })`; `signed({ withoutCsrf: true })` also leaves a validly signed request out of CSRF verification.
 * See docs/urls.md#signed-urls.
 */
export function signed(options: SignedMiddlewareOptions = {}): typeof ValidateSignature {
  const forever = options.forever === true;

  if (options.withoutCsrf === true) return forever ? ForeverSignedWithoutCsrf : SignedWithoutCsrf;

  return forever ? ForeverValidateSignature : ValidateSignature;
}
