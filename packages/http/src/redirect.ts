import { token } from '@marmeon/core';
import { objectFromEntries } from '@marmeon/core/internal';
import { localLocation, routeLabel, type LabeledRoute, type RouteLookup } from '@marmeon/router/internal';
import {
  ownResponse,
  type CheckRouteName,
  type Param,
  type Query,
  type RedirectRouteArgs,
  type RouteNameInput,
} from '@marmeon/router';
import { urlFor } from '@marmeon/router/url';
import { flashEntry, type FlashEntry } from './flash.ts';
import { FORM_NAME_FIELD, formNameOf } from './form-name.ts';
import type { CheckFlashKey, FlashValue } from './page.ts';
import { SUBMIT_HEADER } from './protocol.ts';
import { isSensitiveField } from './sensitive-fields.ts';
import { DOCUMENT_HEADER } from './tab-sync-protocol.ts';

const REDIRECT_RESULT = Symbol.for('marmeon.redirect-result');

/** What a redirect needs of the request it answers. */
export interface RedirectContext {
  readonly routes: RouteLookup;
  /** The request's session; without it `with()`, `flash()` and `intended()` throw. */
  readonly flasher?: Flasher;
  /** The request's, for a route of the redirect that is localized and names none. */
  readonly locale?: string;
  /** The route the request was dispatched to, named in the error of a missing session — never the request's own path. Absent outside a route. */
  readonly route?: LabeledRoute | undefined;
  /** The session key `intended()` reads: {@link INTENDED_KEY} (the app's) when no package guard owns the request; `null` reads none, so `intended()` takes its fallback. A function is asked only when `intended()` pulls a page. */
  readonly intendedKey?: string | null | (() => string | null);
  /** The name of the form the request was sent from (its `_form` field), read by the caller; a record the redirect sends back keeps it. */
  readonly formName?: string;
}

/**
 * Keeps data for the next request only — what `redirect().with()` needs — and hands out values
 * stored earlier (`redirect().intended()`). Bound by `@marmeon/session` (to the request's
 * session), so http needs no session itself.
 */
export interface Flasher {
  /** False while the request's session has not started — a route without `StartSession` (outside the `web` group). */
  readonly started?: boolean;
  flashData(key: string, value: unknown): void;
  /**
   * What was flashed under `key` during this request, whatever way (`flashData()`, `flashInput()`, `with()`), `undefined` when
   * nothing was. A redirect builds the record of a refused form from it.
   */
  flashed(key: string): unknown;
  /** Returns a stored value and removes it. */
  pull(key: string): unknown;
  /**
   * Keeps a flash message until a response the user is shown takes it ({@link takeFlash}) — not just for the next
   * request: a prefetch or an island in between leaves it where it is.
   */
  queueFlash(message: FlashEntry): void;
  /**
   * Keeps what a refused form is sent back with (a {@link SentBack} as the `data` of the entry) until the page of its submit takes it —
   * apart from the flash messages: it is none, and no message taker delivers it.
   */
  queueSentBack(record: FlashEntry): void;
  /**
   * The flash messages waiting, taken — by the response that delivers them (a page, a layer, an action's answer). Empty
   * for a read-only request (an island) and without a session. A 409 that reloads the page puts them back (`reflash()`). Never a record
   * of a refused form ({@link queueSentBack}).
   * `document`: the document the request names (`x-marmeon-document`) — a message bound to another document (another
   * tab's request flashed it) is left waiting; without one (a full page load), every message is taken.
   */
  takeFlash(document?: string): FlashEntry[];
  /**
   * Whether flash messages wait, or a record of a refused form ({@link queueSentBack}) — for `document`, as they are taken — without
   * taking them (a prefetch says so).
   */
  hasFlash(document?: string): boolean;
}
export const Flasher = token<Flasher>('Flasher');

/** The status codes a redirect may use. */
export type RedirectStatus = 301 | 302 | 303 | 307 | 308;

type Target =
  | { readonly kind: 'url'; readonly url: string }
  | {
      readonly kind: 'route';
      readonly name: string;
      readonly params?: Readonly<Record<string, Param>> | undefined;
      readonly query?: Query | undefined;
    }
  | { readonly kind: 'back'; readonly fallback: string; readonly page?: string };

/**
 * What a controller returns to redirect — a description, like a view. The kernel
 * turns it into a response, because only it knows the router (named routes) and
 * the request (`back()`).
 *
 * ```ts
 * return this.redirect().route('user-profile.show', { user: user.id });
 * return this.back();
 * ```
 */
export class RedirectResult {
  readonly [REDIRECT_RESULT] = true;
  #target: Target | undefined;
  #intended = false;
  #status: RedirectStatus | undefined;
  readonly #headers = new Headers();
  readonly #flash = new Map<string, unknown>();
  readonly #messages: FlashEntry[] = [];
  #conflict: { message: string; current?: unknown } | undefined;

  constructor(url?: string) {
    if (url !== undefined) this.#target = { kind: 'url', url };
  }

  /**
   * Redirects to a named route: `route('user-profile.show', { user: 1 })`, with a query as the third argument.
   * Name and parameters are checked against the app's routes (`bootstrap/routes.ts`). A localized route (`Route.localized()`)
   * without a `locale` parameter is reached in the locale of the request.
   */
  route<const N extends RouteNameInput>(name: CheckRouteName<N>, ...[params, query]: RedirectRouteArgs<N>): this {
    this.#target = { kind: 'route', name, params, query: query as Query | undefined };

    return this;
  }

  /** Redirects to the previous page (the `Referer` of this site), or to `fallback`. */
  back(fallback = '/'): this {
    this.#target = { kind: 'back', fallback };

    return this;
  }

  /**
   * @internal — `back()` for a refused form: to the page its `_back` field names when that is a path of this site (`isLocalPath`)
   * and the request comes from this site (`fromThisSite`), else as `back()`. See `docs/validation.md#from-schema-to-handler`.
   */
  backFrom(input: Readonly<Record<string, unknown>>): this {
    const page = Object.hasOwn(input, BACK_FIELD) ? formPage(input[BACK_FIELD]) : undefined;

    this.#target = { kind: 'back', fallback: '/', ...(page !== undefined ? { page } : {}) };

    return this;
  }

  /**
   * To the page remembered when a middleware sent the user to a sign-in, a password confirmation or a second factor — or, without one,
   * to the target set otherwise: `redirect().intended().route('dashboard')`. The guard that completed such a step in this request decides
   * whose page it is, the route's guard only when none did. Only local paths are followed: never another site.
   * See `docs/authentication.md#protecting-routes`.
   */
  intended(): this {
    this.#intended = true;

    return this;
  }

  /**
   * Sets the status. By default, redirects answer GET and HEAD requests with 302 and all
   * other methods with 303, so the browser follows up with a GET — a 302 after
   * PUT or DELETE would repeat the method.
   */
  status(status: RedirectStatus): this {
    this.#status = status;

    return this;
  }

  header(name: string, value: string): this {
    this.#headers.set(name, value);

    return this;
  }

  /**
   * Flashes data to the session for the next request — whatever it is: `back().with('email', email)`, read there with
   * `session.get('email')`. Not shown by itself: a message for the user is a {@link flash}.
   */
  with(key: string, value: unknown): this;
  with(values: Record<string, unknown>): this;
  with(key: string | Record<string, unknown>, value?: unknown): this {
    for (const [name, data] of typeof key === 'string' ? [[key, value] as const] : Object.entries(key))
      this.#flash.set(name, data);

    return this;
  }

  /**
   * A flash message for the page the user sees next — typed by `FlashData` and `PackageFlashData`:
   * `redirect().route('user-profile.show', { user }).flash('toast', { kind: 'success', message })`. It fires exactly once in
   * the browser (`useFlash('toast', …)`): with the page the redirect leads to — or, for an action (`useAction`), with the
   * action's answer itself. Unlike `with()`, it waits for a response that is shown: a prefetch or an island never takes it.
   */
  flash<const K extends string>(key: CheckFlashKey<K>, data: FlashValue<K>): this {
    this.#messages.push(flashEntry(key, data));

    return this;
  }

  /** Flashes validation errors (`errors`) — what a failed page request shows next to the fields. */
  withErrors(errors: Record<string, readonly string[]>): this {
    return this.with(ERRORS_KEY, boundedErrors(errors));
  }

  /**
   * @internal — the page branch of `conflict(…)`: the form goes back with `{ message, current }` waiting for the page of this document
   * (part of the record under {@link SENT_BACK_KEY}, never delivered as a message), bounded like the errors.
   */
  withConflict(conflict: { readonly message: string; readonly current: unknown }): this {
    this.#conflict = boundedConflict(conflict);

    return this;
  }

  /**
   * Flashes the input for `old()`, so the form can be filled again. Files, uploads and
   * passwords never go into the session, and neither does input over 64 KiB. A top-level `_back` and `_form` are the framework's
   * fields and are left out too, without an error: give a field of your own another name. What is kept reaches the browser as the page's `_old`
   * prop, so flash only input the user may see. See `docs/session.md#flash-data`.
   */
  withInput(input: Record<string, unknown>): this {
    return this.with(OLD_INPUT_KEY, flashableInput(input));
  }

  /** @internal — whether the redirect keeps data for the next request (`with()`, `flash()`, a conflict): what {@link toResponse} needs a session for. */
  keepsData(): boolean {
    return this.#flash.size > 0 || this.#messages.length > 0 || this.#conflict !== undefined;
  }

  /** @internal — the kernel turns the result into the redirect. */
  toResponse(request: Request, { routes, flasher, locale, route, intendedKey, formName }: RedirectContext): Response {
    if (this.#flash.size > 0) {
      sessionFor('redirect().with()', request.method, route, flasher);
      for (const [key, value] of this.#flash) flasher.flashData(key, value);
    }

    // Built from what this request flashed, whatever way it did: a controller's own `session.flashData('errors', …)` is part of it.
    const sentBack = this.#sentBack(flasher, request, formName);

    if (this.#messages.length > 0 || sentBack !== undefined) {
      sessionFor(this.#messages.length > 0 ? 'redirect().flash()' : 'redirect().withErrors()', request.method, route, flasher);
      // Bound to the document whose request flashed them: another tab's request (a poll, a visit) never takes them —
      // this tab's next answer does, or the full page load that follows a 409.
      const document = request.headers.get(DOCUMENT_HEADER);
      const submit = request.headers.get(SUBMIT_HEADER);

      for (const message of this.#messages) flasher.queueFlash({ ...message, ...(document ? { document } : {}) });
      // What a refused form is sent back with waits for the page of this very submit: the id the client sent with it. The plain flash
      // data above is only a fallback — any next request ages it.
      if (sentBack !== undefined)
        flasher.queueSentBack({
          ...flashEntry(SENT_BACK_KEY, sentBack),
          ...(document ? { document } : {}),
          ...(submit ? { form: submit } : {}),
        });
    }

    // Without a session nothing was stored: the fallback.
    const key =
      this.#intended && flasher !== undefined && flasher.started !== false
        ? typeof intendedKey === 'function'
          ? intendedKey()
          : intendedKey
        : null;
    const intended = key === null ? undefined : flasher!.pull(key ?? INTENDED_KEY);
    const headers = new Headers(this.#headers);

    headers.set('location', isLocalPath(intended) ? intended : this.#location(request, routes, locale));
    const status = this.#status ?? (request.method === 'GET' || request.method === 'HEAD' ? 302 : 303);

    return ownResponse(new Response(null, { status, headers }));
  }

  /**
   * The record of what this redirect sends the form back with — what the session holds as flashed in this request for `errors` and
   * `_old_input`, validated and bounded, and the conflict. Errors that are no record of texts are left out (the plain flash data
   * then shows as it always did); none when the redirect carries neither errors, input nor conflict. Input is bound to the submit
   * that was refused, its method and path, so only the form that sent it refills from it.
   */
  #sentBack(flasher: Flasher | undefined, request: Request, formName: string | undefined): SentBack | undefined {
    const live = flasher !== undefined && flasher.started !== false ? flasher : undefined;
    const errors = errorsOf(live?.flashed(ERRORS_KEY));
    const given = live?.flashed(OLD_INPUT_KEY);
    const input =
      typeof given === 'object' && given !== null && !Array.isArray(given)
        ? flashableInput(given as Record<string, unknown>)
        : undefined;

    if (errors === undefined && input === undefined && this.#conflict === undefined) return undefined;

    // A name alone never makes a record: it is only added to one that has a part.
    const name = formNameOf(formName);

    return {
      ...(errors !== undefined ? { errors } : {}),
      ...(input !== undefined ? { input, action: actionOf(request) } : {}),
      ...(this.#conflict !== undefined ? { conflict: this.#conflict } : {}),
      ...(name !== undefined ? { name } : {}),
    };
  }

  #location(request: Request, routes: RouteLookup, locale: string | undefined): string {
    const target = this.#target;

    if (!target) throw new Error('redirect() needs a target: redirect(url), redirect().route(name) or back().');
    if (target.kind === 'url') return target.url;
    if (target.kind === 'route') {
      // The request's locale is one of the app's own (the translator never speaks another).
      const localized =
        locale !== undefined && target.params?.locale === undefined && routes.findByName(target.name)?.localized === true;

      return urlFor(routes, target.name, localized ? { ...target.params, locale } : target.params, target.query);
    }

    return (
      (target.page !== undefined && fromThisSite(request) ? target.page : undefined) ?? previousUrl(request) ?? target.fallback
    );
  }
}

/** Session keys shared with @marmeon/session (`old()`) and the shared `errors` prop. */
export const ERRORS_KEY = 'errors';
/** The reserved key of what a form was sent back with: its own session key, apart from the flash messages; each entry holds a {@link SentBack}. */
export const SENT_BACK_KEY = '_sent_back';

/**
 * @internal — what a form was sent back with: its validation errors, its input for `old()`, or the conflict of a stale save. The
 * input comes with the {@link actionOf} of the submit that was refused.
 */
export interface SentBack {
  readonly errors?: Record<string, string[]>;
  readonly input?: Record<string, unknown>;
  readonly action?: string;
  readonly conflict?: { readonly message: string; readonly current?: unknown };
  /** The name of the form it was sent back from (the request's `_form` field, once its body was read), 1 to 128 UTF-16 units without NUL, CR, LF or an unpaired surrogate. See `docs/session.md#flash-data`. */
  readonly name?: string;
}
export const OLD_INPUT_KEY = '_old_input';

/**
 * The submit a request is, as a form names it: its method (after `_method`) and its path — `PUT /notes/1`. The input of a refused
 * form is bound to it, so that only the form that sent it refills from it (`oldInput()` of `@marmeon/http/client/adapter`).
 */
function actionOf(request: Request): string {
  return `${request.method.toUpperCase()} ${new URL(request.url).pathname}`;
}

/** Where the app's guard keeps the page to come back to, for `redirect().intended()`; a package guard keeps its own, under another key. */
export const INTENDED_KEY = '_intended_url';

/** The session key `redirect().intended()` reads on this request (`null`: none): the one of the guard that acts or owns the route. Bound by `@marmeon/auth`. */
export const IntendedKey = token<{ readonly key: string | null }>('IntendedKey');

/** A path on this site (`/users/1?tab=links`) — not `//evil.example`, `/\\evil.example` or a full URL. */
export function isLocalPath(value: unknown): value is string {
  // oxlint-disable-next-line no-control-regex -- control characters are exactly what it refuses
  if (typeof value !== 'string' || !value.startsWith('/') || value.startsWith('//') || /[\\\u0000-\u001f]/.test(value))
    return false;
  try {
    // Dot segments are resolved away (`/a/..//evil.example` is `//evil.example`): what is left must not start with two slashes.
    const resolved = new URL(value, 'http://local.invalid');

    return resolved.host === 'local.invalid' && !resolved.pathname.startsWith('//');
  } catch {
    return false;
  }
}

/** The form field that names the page a refused form goes back to (`docs/validation.md#from-schema-to-handler`). */
const BACK_FIELD = '_back';
/** A `_back` whose normalised path and query are longer is ignored: a `Location` a proxy may refuse, and a form's page path is far shorter. */
const MAX_BACK_LENGTH = 2048;

/**
 * The page a form's `_back` value names, or `undefined`. The value is request input that steers a `Location`: only a path of this
 * site (`isLocalPath`) counts, normalised like the `Referer` — `URL` percent-encodes it to ASCII (`Headers` refuses a character
 * above U+00FF) and drops the fragment.
 */
function formPage(value: unknown): string | undefined {
  if (typeof value !== 'string' || !isLocalPath(value)) return undefined;
  const url = new URL(value, 'http://local.invalid');
  const location = localLocation(url.pathname, url.search);

  // The length that counts is the one that goes out as the `Location`, after the encoding.
  return location.length > MAX_BACK_LENGTH ? undefined : location;
}

/**
 * The input as the session may keep it for `old()`: without credential and payment fields (`password`, `api_token`, `otp`, `recovery_code`, `card_number`, … — `isSensitiveField`), without `_token` and a top-level `_back` and `_form` (the form's name travels in the record), and
 * without files, at every depth; over 64 KiB as JSON none is kept (`docs/session.md#flash-data`). `redirect().withInput()`, the failed form and `Session.flashInput()` all flash through it.
 */
export function flashableInput(input: Record<string, unknown>): Record<string, unknown> {
  const result = keptInput(input);

  // A form refills from the session, it does not keep documents: over the cap nothing is kept (never a cut-off half that looks valid).
  return result === undefined || jsonBytes(result) > MAX_FLASHED_INPUT_BYTES ? {} : result;
}

/** What the session keeps of one failed request's input, and of its errors, each as UTF-8 JSON. */
const MAX_FLASHED_INPUT_BYTES = 65_536;

const jsonBytes = (value: unknown): number => new TextEncoder().encode(JSON.stringify(value)).byteLength;

/**
 * The errors as the session may keep them: all of them while they fit in 64 KiB; else the first message of every field (what a
 * form shows); else as many fields, in order, as fit. A list with thousands of invalid items cannot fill the store.
 */
function boundedErrors(errors: Record<string, readonly string[]>): Record<string, readonly string[]> {
  if (jsonBytes(errors) <= MAX_FLASHED_INPUT_BYTES) return errors;
  const kept: [string, readonly string[]][] = [];
  let size = 2;

  for (const [field, messages] of Object.entries(errors)) {
    const first = messages.slice(0, 1);
    // Key, value, quotes, colon and comma.
    const entry = jsonBytes(field) + jsonBytes(first) + 2;

    if (size + entry > MAX_FLASHED_INPUT_BYTES) break;
    kept.push([field, first]);
    size += entry;
  }

  return Object.fromEntries(kept); // not `result[field] =`: a field named `__proto__` is a key, not the prototype
}

/**
 * The conflict as the session may keep it: `{ message, current }` while that fits in 64 KiB as JSON, else `{ message }` alone — the
 * page's own props carry the record — and a message that alone does not fit is cut. Serialized once and measured as that very string
 * (what is stored is what was measured, a `toJSON()` that answers differently the second time changes nothing); a `current` JSON
 * cannot hold (a cycle, a `BigInt`) is left out the same way.
 */
function boundedConflict(conflict: { readonly message: string; readonly current: unknown }): {
  message: string;
  current?: unknown;
} {
  const serialize = (value: unknown): string | undefined => {
    try {
      return JSON.stringify(value);
    } catch {
      return undefined;
    }
  };
  const fits = (json: string | undefined): json is string =>
    json !== undefined && new TextEncoder().encode(json).byteLength <= MAX_FLASHED_INPUT_BYTES;
  // `current: undefined` drops out of the JSON: nothing to keep.
  const whole = serialize({ message: conflict.message, current: conflict.current });

  if (fits(whole)) return JSON.parse(whole) as { message: string; current?: unknown };
  const only = serialize({ message: conflict.message });

  if (fits(only)) return JSON.parse(only) as { message: string };
  // Cut at a character, never inside a surrogate pair, as long as the whole `{ message }` fits.
  const characters = Array.from(conflict.message);
  const shortened = (count: number) => serialize({ message: `${characters.slice(0, count).join('')}…` })!;
  let low = 0;
  let high = characters.length;

  while (low < high) {
    const middle = Math.ceil((low + high) / 2);

    if (fits(shortened(middle))) low = middle;
    else high = middle - 1;
  }

  return JSON.parse(shortened(low)) as { message: string };
}

/**
 * The errors as the record keeps them: a record whose values are lists of texts, or one text each (the browser reads both) — bounded.
 * Anything else is none: it never becomes fewer errors than were flashed.
 */
function errorsOf(value: unknown): Record<string, string[]> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const lists: [string, string[]][] = [];

  for (const [field, messages] of Object.entries(value)) {
    const list = typeof messages === 'string' ? [messages] : messages;

    if (!Array.isArray(list) || !list.every((item) => typeof item === 'string')) return undefined;
    lists.push([field, [...(list as string[])]]);
  }

  const bounded = boundedErrors(Object.fromEntries(lists));

  return Object.fromEntries(Object.entries(bounded).map(([field, list]) => [field, [...list]]));
}

/** What is left of `input` to keep, or `undefined` once that is certainly over 64 KiB as JSON: the walk stops there. */
function keptInput(input: Record<string, unknown>): Record<string, unknown> | undefined {
  // Taken only for what is kept, and never more than its UTF-8 JSON (commas are not counted): the walk stops only where
  // measuring the whole result would refuse it too.
  let room = MAX_FLASHED_INPUT_BYTES;

  const clean = (given: unknown): unknown => {
    // What JSON would make of it: a verified upload is nothing — neither its token nor its file go into the session.
    const value =
      typeof (given as { toJSON?: unknown } | null)?.toJSON === 'function' ? (given as { toJSON(): unknown }).toJSON() : given;

    if (typeof value === 'string') {
      // UTF-16 units undercount UTF-8 JSON (`€` three bytes, a control character six): measure what could be too big.
      if (value.length > MAX_FLASHED_INPUT_BYTES || (value.length > 10_922 && jsonBytes(value) > MAX_FLASHED_INPUT_BYTES))
        return undefined;
      room -= value.length + 2;

      return value;
    }

    if (value instanceof File) return undefined;
    if (typeof value === 'object' && value !== null)
      return Array.isArray(value) ? list(value) : fields(value as Record<string, unknown>, false);
    if (typeof value === 'number' || typeof value === 'boolean' || value === null) room -= 1;

    return value;
  };

  const list = (items: readonly unknown[]): unknown[] => {
    const kept: unknown[] = [];

    room -= 2;

    for (let index = 0; index < items.length && room >= 0; index++) {
      const item = clean(items[index]);

      if (item !== undefined) kept.push(item);
    }

    return kept;
  };

  const fields = (given: Record<string, unknown>, top: boolean): Record<string, unknown> => {
    const kept: [string, unknown][] = [];

    room -= 2;

    for (const key of Object.keys(given)) {
      if (room < 0) break;
      if (isSensitiveField(key) || key === '_token' || key === '__proto__') continue; // `__proto__` is dropped like the form parser does
      if (top && (key === BACK_FIELD || key === FORM_NAME_FIELD)) continue;
      const value = clean(given[key]);

      if (value === undefined) continue;
      // JSON leaves a function and a symbol out, with their key.
      if (typeof value !== 'function' && typeof value !== 'symbol') room -= key.length + 3;
      kept.push([key, value]);
    }

    return objectFromEntries(kept);
  };

  const kept = fields(input, true);

  return room < 0 ? undefined : kept;
}

export function isRedirectResult(value: unknown): value is RedirectResult {
  return typeof value === 'object' && value !== null && REDIRECT_RESULT in value;
}

/**
 * Whether the request was sent from this site's own origin: `Sec-Fetch-Site: same-origin`; a browser without Fetch Metadata
 * counts when its `Origin` is this one. `none`, `same-site`, `cross-site`, `Origin: null` and no header at all are not this site.
 * A `_back` is request input: a cross-site form that reaches a route without CSRF protection must not steer the `Location`.
 */
function fromThisSite(request: Request): boolean {
  const site = request.headers.get('sec-fetch-site');

  if (site !== null) return site === 'same-origin';
  const origin = request.headers.get('origin');

  try {
    return origin !== null && origin === new URL(request.url).origin;
  } catch {
    return false;
  }
}

/**
 * The referring page — only from this host, and only as path and query, so
 * `back()` can never become an open redirect to another site.
 */
function previousUrl(request: Request): string | undefined {
  const referer = request.headers.get('referer');

  if (!referer) return undefined;
  try {
    const previous = new URL(referer);

    if (previous.host !== new URL(request.url).host) return undefined;

    return localLocation(previous.pathname, previous.search);
  } catch {
    return undefined;
  }
}

/** What keeps data for the next request: the session — or an error that names why there is none for this route, as declared, never by the request's path. */
function sessionFor(
  what: string,
  method: string,
  route: LabeledRoute | undefined,
  flasher: Flasher | undefined,
): asserts flasher is Flasher {
  if (!flasher) throw new Error(`${what} needs a session: install @marmeon/session and start it for this route.`);
  if (flasher.started === false) {
    // Only the method of a request outside any route: its path can carry a secret.
    if (route === undefined)
      throw new Error(
        `${what} needs a session, and this ${method} request outside any route runs without one: no global middleware starts a session. Add StartSession to the global middleware, or answer without flash data.`,
      );
    throw new Error(
      `${what} needs a session, and the route ${routeLabel(route)} runs without one: StartSession is not among its middleware. Put the route in the web group (an API route has none), or add StartSession to its group.`,
    );
  }
}
