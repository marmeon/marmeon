/**
 * Responses whose headers this request may change in place — the framework made them for this request (a page, a document, a
 * redirect, a region, an error page) or copied them once already. Weak: a response that is gone is forgotten.
 */
const owned = new WeakSet<Response>();

/**
 * Whether `response` is one the framework made or copied for a request ({@link ownResponse}), so a middleware may change its headers in place.
 * @internal
 */
export function isOwnedResponse(response: Response): boolean {
  return owned.has(response);
}

/**
 * Marks `response` as made for this request alone: middleware may set its headers in place ({@link editableResponse}). Only for a
 * response just constructed with mutable headers — never one an app could hand out twice (a module-level constant), one from
 * `fetch()` or `Response.redirect()`.
 */
export function ownResponse<R extends Response>(response: R): R {
  owned.add(response);

  return response;
}

/** The request an answer with a body was made for, by its stream; a body-less answer of an app's own is never tracked, so a constant one may go to every request. */
const producers = new WeakMap<ReadableStream, object>();
/** The same by the `Response` object: it stays marked when a `clone()` replaced its stream, and a body-less answer the framework made is changed in place. */
const makers = new WeakMap<Response, object>();

/**
 * Marks `answer`, by its stream and, with `object`, by itself, as made for `owner`, unless a request marked it already.
 * @internal
 */
export function markResponse(answer: Response, owner: object, object: boolean): void {
  const body = answer.body;

  if (body !== null && !producers.has(body)) producers.set(body, owner);
  if (object && !makers.has(answer)) makers.set(answer, owner);
}

/**
 * Throws a `TypeError` for an answer that was read, is locked, has no usable body, or was made for another request: its headers (a
 * cookie, say) belong to that request. Else marks it as `owner`'s.
 * @internal
 */
export function claimResponse(answer: Response, owner: object): void {
  const body = answer.body;

  if (body !== null && typeof body !== 'object') refuseReuse();
  const producer = body === null ? undefined : producers.get(body);
  const maker = makers.get(answer);

  if ((producer !== undefined && producer !== owner) || (maker !== undefined && maker !== owner)) refuseReuse();
  if (answer.bodyUsed || body?.locked) refuseReuse();
  // An answer the framework owns is changed in place by every request that gets it (queued cookies, headers): it is that request's alone.
  markResponse(answer, owner, body !== null || isOwnedResponse(answer));
}

function refuseReuse(): never {
  throw new TypeError(
    'A response was read, locked or made for another request. Build a Response for each request instead of keeping one in a middleware or a variable.',
  );
}

/**
 * The text and byte length of a body the framework built from a string, keyed by the body's stream: both belong to exactly
 * those bytes, so a body that was replaced (a middleware's `new Response(other, response)`), cloned or read has neither. Never
 * key it by the response or a header. Weak: a stream that is gone is forgotten. The text is the string the body already holds.
 */
const sized = new WeakMap<ReadableStream, { readonly text: string; readonly length: number }>();

/**
 * A `Response` for `text` whose text and length the framework knows ({@link knownBody}); `HEAD` answers with its length and the
 * Node listener writes its text without reading the body.
 * @internal
 */
export function sizedResponse(text: string, init?: ResponseInit): Response {
  const response = new Response(text, init);

  // `Buffer.byteLength` encodes as the platform's `Response` does, a lone surrogate included (U+FFFD, 3 bytes).
  sized.set(response.body!, { text, length: Buffer.byteLength(text) });

  return response;
}

/**
 * `Response.json(value, init)` with a known length ({@link sizedResponse}): the same headers and bytes. Throws as `Response.json`
 * does for a value that has no JSON form.
 * @internal
 */
export function sizedJson(value: unknown, init?: ResponseInit): Response {
  const text = JSON.stringify(value) as string | undefined;

  if (text === undefined) return Response.json(value, init);
  const headers = new Headers(init?.headers);

  if (!headers.has('content-type')) headers.set('content-type', 'application/json');

  return sizedResponse(text, { ...init, headers });
}

/**
 * The text and byte length of the body of `response` when the framework sized it ({@link sizedResponse}) and the body was
 * neither read, locked nor replaced since; else `undefined`. Never reads the body.
 * @internal
 */
export function knownBody(response: Response): { readonly text: string; readonly length: number } | undefined {
  const body = response.body;

  if (body === null || response.bodyUsed || body.locked) return undefined;

  return sized.get(body);
}

/**
 * The byte length of the body of `response` when the framework sized it ({@link knownBody}); else `undefined`.
 * @internal
 */
export function knownLength(response: Response): number | undefined {
  return knownBody(response)?.length;
}

/** The platform's own `Response`: what `Response` is when a realm or a library has not put a class of its own in front of it. */
const platformResponse = (() => {
  let platform: { prototype: object } = Response;

  // Up to the class whose parent is no class: the parent of the root is a realm's `Function.prototype`, which has no `prototype`.
  for (
    let parent = Object.getPrototypeOf(platform) as { prototype?: unknown } | null;
    typeof parent?.prototype === 'object' && parent.prototype !== null;
    parent = Object.getPrototypeOf(platform)
  ) {
    platform = parent as { prototype: object };
  }

  return platform;
})();

/**
 * Whether `value` is a `Response` of the platform, a subclass or a clone included, whatever its state. `false` for anything else,
 * a revoked Proxy included.
 * @internal
 */
export function isPlatformResponse(value: unknown): value is Response {
  try {
    return typeof value === 'object' && value !== null && platformResponse.prototype.isPrototypeOf(value);
  } catch {
    return false;
  }
}

/**
 * Whether `value` is a `Response` that a route may return: one that is not from `fetch()`, also a subclass or a clone of one. Throws a
 * `TypeError` for one it must not pass on: from `fetch()` or its clone, `Response.error()`, and one whose body is used or locked.
 * `false` means `value` is no `Response` of the platform at all. Never `instanceof`: a class that wraps `Response` (a
 * realm's, a library's) would make that true for a `Response` that is not the platform's.
 * @internal
 */
export function isResponse(value: unknown): value is Response {
  if (!isPlatformResponse(value)) return false;
  const response = value as Response;

  if (response.type !== 'default' || response.bodyUsed || response.body?.locked) {
    throw new TypeError(
      'A route returned a Response it must not pass on: one from fetch(), Response.error(), or one whose body is used or locked. Build a Response of your own from the body and the headers you mean to pass on.',
    );
  }

  return true;
}

/**
 * `response`, ready for its headers to be set: itself when this request owns it ({@link ownResponse}), else a copy it owns from
 * now on — at most one copy per request. A response the framework did not make is copied rather than changed: an app may
 * return the same `Response` without a body to every request, and a cookie set in place would reach the next request that gets
 * it; its headers may also be immutable (`Response.redirect`, `fetch`). See docs/middleware.md#changing-the-response.
 */
export function editableResponse(response: Response): Response {
  if (owned.has(response)) return response;
  const copy = new Response(response.body, response);

  owned.add(copy);

  return copy;
}

/**
 * The `Content-Disposition` value that names a download, safe for any filename: an ASCII fallback in which quotes, backslashes,
 * slashes, percent signs, control characters (CR and LF cannot break the header) and non-ASCII characters become `_`, plus the
 * real name as `filename*` (RFC 8187; a lone surrogate becomes U+FFFD). `serveFile()` uses the same encoder. See docs/responses.md#downloads.
 */
export function contentDisposition(type: 'attachment' | 'inline', filename: string): string {
  // encodeURIComponent throws on a lone surrogate (a slice() through an emoji).
  filename = filename.toWellFormed();
  const fallback = filename.replace(/[^\x20-\x7e]|["\\/%]/g, '_');

  return `${type}; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(filename).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)}`;
}
