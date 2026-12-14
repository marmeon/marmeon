import type { ActionMethod } from '@marmeon/http/client';
import { matchesRoute, type NavigatorWindow } from '@marmeon/http/client/adapter';
import type { FlashMessage, RouteManifest } from '@marmeon/http/page';
import {
  protocolHeaders,
  type PageObject,
  ACTION_HEADER,
  ACTION_REDIRECT_HEADER,
  CONFLICT_HEADER,
  FLASH_HEADER,
  PARTIAL_COMPONENT_HEADER,
  PARTIAL_DATA_HEADER,
  PARTIAL_EXCEPT_HEADER,
  PURPOSE_HEADER,
  REGION_HEADER,
  VALIDATE_HEADER,
} from '@marmeon/http/protocol';
import type { TestActionAnswer, TestActionCall, TestActions, TestReload } from './testing.tsx';

/** The origin a test window has without a document: the `APP_URL` a new app's `.env.test` holds. */
const DEFAULT_ORIGIN = 'http://localhost';

/** The document's origin, so a link's `href` (which the DOM resolves against the document) is a path of this site; else the default. */
function originOfDocument(): string {
  const origin = (globalThis as { location?: { origin?: string } }).location?.origin;

  return origin !== undefined && /^https?:\/\//.test(origin) ? origin : DEFAULT_ORIGIN;
}

const DOCS = 'docs/testing-pages.md#what-fails';

/** The errors `refusal` made: what an answer function throws is told from them by identity, not by message or class. */
const made = new WeakSet<Error>();

/** An error of `<TestRouter>`: `code` is `R22` (the test asked for what the router does not answer) or `R23` (a wrong setup). */
export function refusal(code: 'R22' | 'R23', long: string, cause?: unknown): Error {
  const tag = code === 'R22' ? '[marmeon:R22]' : '[marmeon:R23]';
  const error = new Error(
    process.env.NODE_ENV === 'development' || process.env.NODE_ENV === 'test' ? `${tag} ${long}` : `${tag} TestRouter`,
    cause === undefined ? undefined : { cause },
  );

  made.add(error);

  return error;
}

export interface TestWindowOptions {
  /** The page's URL: where the window starts. */
  readonly url: string;
  readonly routes: RouteManifest | undefined;
  /** The answers, read on each request. */
  readonly actions: () => TestActions | undefined;
  /** The page on screen: a reload of its URL is answered with these props instead of being refused. */
  readonly page: PageObject;
  /** The answer for a reload of the page, read on each request. */
  readonly reload: () => TestReload | undefined;
  /** Stores the error where the test sees it: `<TestRouter>` throws it on its next render, and reports it to the run when that render cannot (`testing.tsx` `fail`). */
  readonly fail: (error: Error) => void;
}

/** What kind of request a refused one was, from the headers the client core sends. */
function kindOf(headers: Headers): string {
  if (headers.has(PARTIAL_DATA_HEADER) || headers.has(PARTIAL_COMPONENT_HEADER)) return 'a reload';
  if (headers.has(REGION_HEADER)) return 'an island';
  if (headers.has(VALIDATE_HEADER)) return 'a live validation';
  if (headers.has(PURPOSE_HEADER)) return 'a prefetch';

  return 'a visit';
}

/** The names of a comma list header, trimmed — as the server reads `only` and `except` of a reload (`page-props.ts`, which holds server code). */
const listOf = (value: string | null): string[] =>
  (value ?? '')
    .split(',')
    .map((name) => name.trim())
    .filter(Boolean);

const abortError = () => new DOMException('The operation was aborted.', 'AbortError');

/** The body of a request as the server would read it: parsed JSON, the `FormData` of an upload, `undefined` without one. */
function bodyOf(body: BodyInit | null | undefined): unknown {
  if (body === undefined || body === null) return undefined;
  if (typeof body !== 'string') return body;
  try {
    return JSON.parse(body) as unknown;
  } catch {
    return body;
  }
}

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
}

const flashHeader = (flash: readonly FlashMessage[] | undefined): Record<string, string> =>
  flash && flash.length > 0 ? { [FLASH_HEADER]: encodeURIComponent(JSON.stringify(flash)) } : {};

/** What `encode` returns for a `{ type: 'network' }` answer, which is no response: the request fails as it does offline. */
const OFFLINE = Symbol('offline');

/** Encodes an answer as the response the server would send — and refuses what no server sends. */
function encode(name: string, answer: unknown): Response | typeof OFFLINE {
  const unusable = (what: string) => refusal('R22', `The answer for '${name}' ${what}. See ${DOCS}.`);

  if (typeof answer !== 'object' || answer === null)
    throw unusable('is no object: give { kind: "data", data: … } or another kind');
  const reply = answer as Record<string, unknown>;

  switch (reply.kind) {
    case 'data': {
      const flash = flashHeader(reply.flash as readonly FlashMessage[] | undefined);

      if (reply.data === undefined) {
        if (reply.status !== undefined && reply.status !== 204)
          throw unusable('has a status but no data: a body-less answer is 204');

        return new Response(null, { status: 204, headers: flash });
      }

      const status = reply.status ?? 200;

      if (
        typeof status !== 'number' ||
        !Number.isInteger(status) ||
        status < 200 ||
        status > 299 ||
        status === 204 ||
        status === 205
      )
        throw unusable(`has the status ${String(status)}: a data answer is 200–299 (not 204 or 205, which carry no body)`);

      return json(status, reply.data, flash);
    }

    case 'redirect': {
      if (typeof reply.redirect !== 'string') throw unusable('has no `redirect` string');

      return new Response(null, {
        status: 204,
        headers: { [ACTION_REDIRECT_HEADER]: reply.redirect, ...flashHeader(reply.flash as never) },
      });
    }

    case 'invalid': {
      const errors = reply.errors;

      if (typeof errors !== 'object' || errors === null) throw unusable('has no `errors` object');
      const wrapped = Object.fromEntries(
        Object.entries(errors).map(([field, messages]) => [
          field,
          Array.isArray(messages) ? [...(messages as unknown[])] : [messages],
        ]),
      );

      return json(422, { ...(typeof reply.message === 'string' ? { message: reply.message } : {}), errors: wrapped });
    }

    case 'conflict': {
      if (typeof reply.message !== 'string') throw unusable('has no `message` string');

      return json(409, { message: reply.message, current: reply.current }, { [CONFLICT_HEADER]: '1' });
    }

    case 'exception': {
      const exception = reply.exception as { type?: unknown; status?: unknown; message?: unknown } | null;

      if (exception?.type === 'network') return OFFLINE;
      if (exception?.type !== 'server')
        throw unusable('has an `exception` that is neither { type: "server", status } nor { type: "network" }');
      const status = exception.status;

      if (typeof status !== 'number' || !Number.isInteger(status) || status < 400 || status > 599)
        throw unusable(`has the status ${String(status)}: a server exception is 400–599`);

      return json(status, typeof exception.message === 'string' ? { message: exception.message } : {});
    }

    default:
      throw unusable(`has the kind ${JSON.stringify(reply.kind)}: it is data, redirect, invalid, conflict or exception`);
  }
}

/**
 * The window of a test: an in-memory location and history, and a `fetch` that answers each action with the answer its route has
 * in `actions` — and refuses everything else. A refusal is stored with `fail` and also rejects the request, so nothing hangs.
 */
export function testWindow({ url, routes, actions, page, reload, fail }: TestWindowOptions): NavigatorWindow {
  const origin = originOfDocument();
  let location = new URL(url, origin);
  let state: unknown = null;
  const events = new EventTarget();
  const refuse = (error: Error): never => {
    fail(error);
    throw error;
  };
  const move = (next: string | URL | null | undefined) => {
    if (next !== undefined && next !== null) location = new URL(String(next), origin);
  };

  /**
   * Runs `produce` (an answer function, or a fixed answer) against the request's abort and encodes what it gives. Only the abort
   * of this request ends the call as cancelled; whatever else `produce` throws is the test's mistake and a refusal.
   */
  async function settle<T>(
    signal: AbortSignal | undefined,
    who: string,
    produce: () => unknown,
    encodeGiven: (given: unknown) => T,
  ): Promise<T> {
    let onAbort: (() => void) | undefined;
    // The one error of this request's abort: only it ends the call as cancelled, whatever an answer function throws.
    const abort = abortError();
    const aborted = new Promise<never>((_, reject) => {
      if (signal?.aborted) reject(abort);
      onAbort = () => reject(abort);
      signal?.addEventListener('abort', onAbort, { once: true });
    });

    try {
      const given = await Promise.race([aborted, (async () => produce())()]);

      return encodeGiven(given);
    } catch (error) {
      if (error === abort) throw error;
      if (made.has(error as Error)) throw refuse(error as Error);
      // Whatever else an answer function throws is the test's mistake, never an offline or cancelled call.
      throw refuse(
        refusal('R22', `${who} threw: ${error instanceof Error ? error.message : String(error)}. See ${DOCS}.`, error),
      );
    } finally {
      if (onAbort) signal?.removeEventListener('abort', onAbort);
    }
  }

  /** The page's props as the server sends them for a reload of the page on screen. */
  function reloadResponse(target: URL, headers: Headers, signal: AbortSignal | undefined, answer: TestReload): Promise<Response> {
    // Only a request for the page's own component is partial; an empty `except` without `only` asks for every prop.
    const partial = headers.get(PARTIAL_COMPONENT_HEADER) === page.component;
    const only = partial && headers.has(PARTIAL_DATA_HEADER) ? listOf(headers.get(PARTIAL_DATA_HEADER)) : undefined;
    const except = partial ? listOf(headers.get(PARTIAL_EXCEPT_HEADER)) : [];
    const { flash: _flash, ...sent } = page;

    return settle(
      signal,
      'The `reload` function',
      () => answer({ ...(only === undefined ? {} : { only }), ...(except.length === 0 ? {} : { except }) }),
      (given) => {
        if (typeof given !== 'object' || given === null || Array.isArray(given))
          throw refusal('R22', `The \`reload\` function returned no props object: return { name: value, … }. See ${DOCS}.`);

        // Only the props a partial reload names land, whatever else the test's function returns.
        const props = Object.fromEntries(
          Object.entries(given).filter(([name]) => (only === undefined || only.includes(name)) && !except.includes(name)),
        );

        // A server flashes once: the page on screen holds its flash already.
        return json(200, { ...sent, url: `${target.pathname}${target.search}`, props }, protocolHeaders());
      },
    );
  }

  async function answerOf(input: string, init: RequestInit): Promise<Response> {
    const target = new URL(input, origin);

    if (target.origin !== origin)
      return refuse(
        refusal(
          'R22',
          `A request to ${target.origin}${target.pathname} left the app: TestRouter answers actions of this site only. See ${DOCS}.`,
        ),
      );
    const headers = new Headers(init.headers as HeadersInit | undefined);
    const method = (init.method ?? 'GET').toLowerCase() as ActionMethod;

    if (!headers.has(ACTION_HEADER)) {
      const reloads =
        method === 'get' &&
        !headers.has(REGION_HEADER) &&
        !headers.has(VALIDATE_HEADER) &&
        !headers.has(PURPOSE_HEADER) &&
        `${target.pathname}${target.search}` === `${location.pathname}${location.search}` &&
        (headers.get(PARTIAL_COMPONENT_HEADER) ?? page.component) === page.component;

      if (reloads) {
        const answer = reload();

        if (answer) return reloadResponse(target, headers, init.signal ?? undefined, answer);

        return refuse(
          refusal(
            'R22',
            `The component reloaded the page (GET ${target.pathname}${target.search}) and TestRouter has no \`reload\`: add reload={() => ({ …props })} to TestRouter, which returns the props the server sends. See ${DOCS}.`,
          ),
        );
      }

      return refuse(
        refusal(
          'R22',
          `The component asked for ${kindOf(headers)} (${method.toUpperCase()} ${target.pathname}${target.search}). TestRouter answers actions` +
            ` and a reload of the page's own URL (${location.pathname}${location.search}) as it is: a visit to another URL, a reload with other data (a query), a reload of an island or another page, a prefetch, a live validation, an upload and a stream are refused. See ${DOCS}.`,
        ),
      );
    }

    const answers = actions() ?? {};
    const candidates = Object.entries(routes ?? {}).filter(
      ([, entry]) => entry.method.split(',').includes(method) && matchesRoute(entry, target.pathname),
    );

    if (candidates.length === 0)
      return refuse(
        refusal(
          'R22',
          `${method.toUpperCase()} ${target.pathname} is no route of \`routes\` of this TestRouter: pass \`routes\`. See ${DOCS}.`,
        ),
      );
    const answered = candidates.filter(
      ([name]) => Object.hasOwn(answers, name) && (answers as Record<string, unknown>)[name] !== undefined,
    );

    if (answered.length === 0) {
      const names = candidates.map(([name]) => `'${name}'`).join(', ');

      return refuse(
        refusal(
          'R22',
          `The action ${names} (${method.toUpperCase()} ${target.pathname}) has no answer: add \`actions={{ '${candidates[0]![0]}': { kind: 'data', data: … } }}\` to TestRouter. See ${DOCS}.`,
        ),
      );
    }

    if (answered.length > 1)
      return refuse(
        refusal(
          'R22',
          `${method.toUpperCase()} ${target.pathname} is ambiguous: ${answered.map(([name]) => `'${name}'`).join(' and ')} both match and both have an answer. See ${DOCS}.`,
        ),
      );
    const [name] = answered[0]!;
    const answer = (answers as Record<string, unknown>)[name];
    const call: TestActionCall = { url: `${target.pathname}${target.search}`, method, body: bodyOf(init.body) };
    const encoded = await settle(
      init.signal ?? undefined,
      `The answer function of '${name}'`,
      () => (typeof answer === 'function' ? (answer as (call: TestActionCall) => unknown)(call) : answer),
      (given) => encode(name, given as TestActionAnswer<string>),
    );

    // Offline: what a browser's `fetch` does when the network is gone.
    if (encoded === OFFLINE) throw new TypeError('Failed to fetch');

    return encoded;
  }

  const window: NavigatorWindow = {
    history: {
      get state() {
        return state;
      },
      length: 1,
      scrollRestoration: 'manual',
      pushState: (data, _unused, next) => {
        state = data;
        move(next);
      },
      replaceState: (data, _unused, next) => {
        state = data;
        move(next);
      },
      go: (delta) =>
        void refuse(
          refusal(
            'R22',
            `The component stepped ${delta} entries in the history (Back or Forward): TestRouter keeps one page. See ${DOCS}.`,
          ),
        ),
    },
    location: {
      get href() {
        return location.href;
      },
      get origin() {
        return location.origin;
      },
      get pathname() {
        return location.pathname;
      },
      get search() {
        return location.search;
      },
      assign: (next) =>
        void refuse(
          refusal('R22', `The component loaded the whole page ${String(next)}: TestRouter keeps one page. See ${DOCS}.`),
        ),
      replace: (next) =>
        void refuse(
          refusal('R22', `The component loaded the whole page ${String(next)}: TestRouter keeps one page. See ${DOCS}.`),
        ),
      reload: () => void refuse(refusal('R22', `The component reloaded the whole page: TestRouter keeps one page. See ${DOCS}.`)),
    },
    scrollX: 0,
    scrollY: 0,
    scrollTo: () => undefined,
    fetch: (input, init = {}) => answerOf(input, init),
    addEventListener: (type, listener, options) => events.addEventListener(type, listener, options),
    removeEventListener: (type, listener, options) => events.removeEventListener(type, listener, options),
    // Live updates need the server: a component that asks for them fails the test, as it would find no stream.
    EventSource: class {
      constructor(source: string) {
        fail(refusal('R22', `The component opened a live stream (${source}): live updates need the server. See ${DOCS}.`));
      }

      addEventListener() {}
      removeEventListener() {}
      close() {}
    } as unknown as NonNullable<NavigatorWindow['EventSource']>,
    ...(typeof globalThis.document === 'undefined'
      ? {}
      : { document: globalThis.document as unknown as NonNullable<NavigatorWindow['document']> }),
  };

  return window;
}
