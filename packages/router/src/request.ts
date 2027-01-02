import { MIMEType } from 'node:util';
import { CookieJar, type CookieDefaults } from './cookies.ts';
import { HttpError } from './errors.ts';
import { formBodyFields, formBodyText } from './form-body.ts';
import { buildFields, fieldSegments } from './form-data.ts';
import { RequestNonce } from './nonce.ts';

/**
 * Request input: the body, nested by bracket notation (`user[name]`, `tags[]`). Never the query: a field of the
 * body cannot be set through the URL — a link, a log line or a `Referer` must not be able to fill in a form.
 */
export type Input = Record<string, unknown>;

export interface RequestStateOptions {
  /** Largest accepted body in bytes. Defaults to 8 MiB. */
  maxBodyBytes?: number;
  /** Most fields and groups one form body may build. Defaults to 50,000. */
  maxFormFields?: number;
  /** The client's IP address, as the server determined it (see the kernel's trusted proxies). */
  ip?: string | undefined;
  /** The response's CSP nonce (the kernel binds the same one in the request's scope). Default: a fresh one. */
  nonce?: RequestNonce;
  /** What the request's cookies get unless `set` says otherwise — `secure` from the session's config. */
  cookies?: CookieDefaults;
}

/**
 * What the router adds to every request context beyond the raw `Request`:
 * the query, the parsed input, cookies and content negotiation.
 */
export interface RequestState {
  /**
   * The query string, `ctx.query.get('page')` — or, behind a request with a `query` schema, the parsed query
   * (`defineRequest({ query })`).
   */
  readonly query: URLSearchParams;
  /**
   * The body — and only the body: the query is never merged in, so no
   * field can be set through the URL (read it from `ctx.query`). A GET or HEAD request has no body: `{}`.
   * JSON, `application/x-www-form-urlencoded` and `multipart/form-data` (files are
   * `File`s) are parsed alike. Parsed once and cached: a request body can only be
   * read once, so don't read `ctx.request` yourself after calling this.
   */
  input(): Promise<Input>;
  /**
   * The body if something read it already (`input()` resolved), else undefined — never reads it itself. For observers
   * (the devtools record what the app read), which must not consume or wait for a body.
   */
  readonly inputRead?: () => Input | undefined;
  readonly cookies: CookieJar;
  /** The client's IP address — behind trusted proxies taken from `X-Forwarded-For`. Undefined in tests. */
  readonly ip: string | undefined;
  /**
   * The response's CSP nonce — made on the first call, the same for the whole response: what a script or style tag
   * of HTML the app writes itself needs (`<script nonce="…">`) under `contentSecurityPolicy()`. Documents rendered from
   * `index.html` carry it already.
   */
  nonce(): string;
  /** The client wants JSON back (an API call), not a page. */
  expectsJson(): boolean;
}

const DEFAULT_MAX_BODY_BYTES = 8 * 1024 * 1024;

const DEFAULT_MAX_FORM_FIELDS = 50_000;

/** RFC 2046 allows 1 to 70 characters. The parser's search takes time in boundary × body, so a longer one is refused. */
const MAX_BOUNDARY_LENGTH = 70;

/** Bracket nesting deeper than this is rejected (a request is not a data structure attack surface). */
const MAX_DEPTH = 20;
/** Nesting limit of a JSON body; far below where V8's own recursion gives out, far above any real payload. */
const MAX_JSON_DEPTH = 256;

export function createRequestState(request: Request, options: RequestStateOptions = {}): RequestState {
  const {
    maxBodyBytes = DEFAULT_MAX_BODY_BYTES,
    maxFormFields = DEFAULT_MAX_FORM_FIELDS,
    ip,
    nonce = new RequestNonce(),
    cookies,
  } = options;
  const query = new URL(request.url).searchParams;
  let input: Promise<Input> | undefined;
  let read: Input | undefined;

  limits.set(request, maxBodyBytes);

  return {
    query,
    input: () =>
      (input ??= parseInput(request, maxFormFields).then((parsed) => {
        read = parsed;

        return parsed;
      })),
    inputRead: () => read,
    cookies: new CookieJar(request.headers.get('cookie'), cookies),
    ip,
    nonce: () => nonce.value,
    expectsJson: () => expectsJson(request),
  };
}

/**
 * The client's address behind proxies: the right-most `X-Forwarded-For` entry that
 * is not a trusted proxy. Left entries are whatever the client claimed, so they
 * count only once every hop to their right is trusted. `'*'` trusts the direct peer
 * only — whoever connects is the proxy, and the address it saw is the right-most entry:
 * what anybody wrote further left never counts.
 *
 * `trusted`: the proxies' addresses (`'*'` for all), or a check — the server's, which also knows CIDR ranges
 * (`SERVER_TRUSTED_PROXIES=10.0.0.0/8`). Addresses reach it without the IPv4-mapped `::ffff:` prefix.
 */
export function clientIp(
  remote: string | undefined,
  forwardedFor: string | null,
  trusted: readonly string[] | ((address: string) => boolean),
): string | undefined {
  const normalize = (address: string) => address.trim().replace(/^::ffff:/, '');

  if (remote === undefined) return undefined;
  if (typeof trusted !== 'function' && trusted.includes('*')) {
    // The direct peer is the proxy: the entry it added — the right-most —, never one before it.
    const nearest = forwardedFor?.split(',').map(normalize).filter(Boolean).at(-1);

    return nearest ?? normalize(remote);
  }

  const isTrusted =
    typeof trusted === 'function'
      ? (address: string) => trusted(normalize(address))
      : (address: string) => trusted.includes(normalize(address));

  if (!isTrusted(remote) || !forwardedFor) return normalize(remote);
  const chain = forwardedFor.split(',').map(normalize).filter(Boolean);

  for (let i = chain.length - 1; i >= 0; i--) {
    if (!isTrusted(chain[i]!) || i === 0) return chain[i];
  }

  return normalize(remote);
}

/**
 * The request headers `expectsJson` reads. A response chosen by it names them in `Vary` (see `addVary`), so a shared cache
 * never hands the page variant to a JSON client or the reverse; change both together.
 */
export const EXPECTS_JSON_VARY = ['Accept', 'X-Requested-With'] as const;

/** Appends `names` to the `Vary` of `headers` (any spelling of the key), keeping what is there; `*` already covers all. */
export function addVary(
  headers: Readonly<Record<string, string>> | undefined,
  names: readonly string[],
): Record<string, string> & { vary: string } {
  const rest: Record<string, string> = {};
  const listed: string[] = [];

  for (const [name, value] of Object.entries(headers ?? {})) {
    if (name.toLowerCase() === 'vary')
      listed.push(
        ...value
          .split(',')
          .map((token) => token.trim())
          .filter(Boolean),
      );
    else rest[name] = value;
  }

  if (!listed.includes('*')) {
    const known = new Set(listed.map((entry) => entry.toLowerCase()));

    for (const name of names) if (!known.has(name.toLowerCase())) listed.push(name);
  }

  return { ...rest, vary: listed.join(', ') };
}

/** Whether the client expects JSON: JSON is the first accepted type, or an XHR that accepts anything. */
export function expectsJson(request: Request): boolean {
  const accept = request.headers.get('accept') ?? '';
  const first = accept.split(',')[0]!.split(';')[0]!.trim().toLowerCase();

  if (/[/+]json$/.test(first)) return true;

  return request.headers.get('x-requested-with') === 'XMLHttpRequest' && (first === '' || first === '*/*');
}

/** Same rule as for form fields: a `__proto__` key never reaches the app, at any depth. Iterative, so depth cannot overflow the stack. */
/** Drops every `__proto__` key at any depth and refuses a body nested deeper than 256 levels (`HttpError` 400). @internal */
export function dropProtoKeys(root: object): void {
  // Parallel stacks instead of tuples: this runs over every node of a body up to the size limit.
  const nodes: object[] = [root];
  const depths: number[] = [1];

  while (nodes.length > 0) {
    const node = nodes.pop()!;
    const depth = depths.pop()!;

    if (depth > MAX_JSON_DEPTH) throw new HttpError(400, 'JSON body nested too deeply.');
    const record = node as Record<string, unknown>;

    for (const key in record) {
      if (key === '__proto__') {
        delete record[key];
        continue;
      }

      const value = record[key];

      if (typeof value === 'object' && value !== null) {
        nodes.push(value);
        depths.push(depth + 1);
      }
    }
  }
}

async function parseInput(request: Request, maxFormFields: number): Promise<Input> {
  const type = mediaType(request);

  if (request.method === 'GET' || request.method === 'HEAD' || request.body === null || type === undefined) {
    return {};
  }

  if (type === 'application/json' || type.endsWith('+json')) {
    const text = new TextDecoder().decode(await requestBytes(request));

    if (text.trim() === '') return {};
    let body: unknown;

    try {
      body = JSON.parse(text);
    } catch (error) {
      // V8 parses recursively and gives up on absurd nesting.
      if (error instanceof RangeError) throw new HttpError(400, 'JSON body nested too deeply.');
      throw new HttpError(400, 'Malformed JSON body.');
    }

    if (typeof body !== 'object' || body === null || Array.isArray(body)) {
      throw new HttpError(400, 'The JSON body must be an object.');
    }

    dropProtoKeys(body);

    return { ...body };
  }

  if (type === 'application/x-www-form-urlencoded') {
    const form = formBodyFields(formBodyText(await requestBytes(request)));

    return build(form, maxFormFields);
  }

  if (type === 'multipart/form-data') {
    const bytes = await requestBytes(request);

    bodies.delete(request); // uploads are not kept in memory a second time
    const { contentType, boundary } = multipartType(request.headers.get('content-type')!);

    limitParts(bytes, boundary, maxFormFields); // `formData()` builds every part at once
    let form: FormData;

    try {
      form = await new Response(bytes, { headers: { 'content-type': contentType } }).formData();
    } catch {
      throw malformedMultipart();
    }

    // The parser leaves a file name with many `%22` as a chain of small string pieces, up to 16 times the size of the body. A
    // search joins them, and `fieldSegments()` does the same for the field names.
    for (const value of form.values()) if (typeof value !== 'string') value.name.search(/"/);

    return build(form, maxFormFields);
  }

  // Other bodies (text/plain, binary uploads) are not input; read them from `ctx.request`.
  return {};
}

const malformedMultipart = () => new HttpError(400, 'Malformed multipart body.');

const tooManyFields = (limit: number) => new HttpError(413, `The form body has more than ${limit} fields and groups.`);

/**
 * The boundary of a multipart content type, and the content type the parser gets: rebuilt from that boundary, never the client's
 * header, which the parser could read another way — and then its parts are not the ones counted.
 */
function multipartType(header: string): { contentType: string; boundary: string } {
  try {
    const boundary = new MIMEType(header).params.get('boundary');

    if (boundary && boundary.length <= MAX_BOUNDARY_LENGTH) {
      const type = new MIMEType('multipart/form-data');

      type.params.set('boundary', boundary);

      return { contentType: String(type), boundary };
    }
  } catch {
    // Not a content type: refused like a missing boundary.
  }

  throw malformedMultipart();
}

/** Refuses a body with more delimiter lines than `limit`: the parser makes a part only behind one, so there are never more parts. */
function limitParts(bytes: Uint8Array<ArrayBuffer>, boundary: string, limit: number): void {
  const body = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const delimiter = Buffer.from(`--${boundary}\r\n`); // UTF-8, as the parser encodes it
  let count = 0;

  for (let at = body.indexOf(delimiter); at !== -1; at = body.indexOf(delimiter, at + delimiter.length)) {
    if (!(++count <= limit)) throw tooManyFields(limit);
  }
}

function mediaType(request: Request): string | undefined {
  return request.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() || undefined;
}

const limits = new WeakMap<Request, number>();

/** A route's body limit, or the `TypeError` for what is none: a positive whole number of bytes. */
export function checkedBodyLimit(bytes: unknown, where: string): number {
  if (typeof bytes !== 'number' || !Number.isSafeInteger(bytes) || bytes <= 0) {
    throw new TypeError(`maxBodyBytes() takes a positive whole number of bytes — got ${String(bytes)} — ${where}.`);
  }

  return bytes;
}

/**
 * Lowers the request's body limit to `bytes`; it never raises it. Gives a rejection when the request cannot fit the limit in force
 * already: a declared `Content-Length` over it, or a body something read before the limit applied.
 */
export function lowerBodyLimit(request: Request, bytes: number): Promise<void> | undefined {
  const limit = Math.min(bytes, limits.get(request) ?? DEFAULT_MAX_BODY_BYTES);

  limits.set(request, limit);
  const tooLarge = () => new HttpError(413, `The request body exceeds ${limit} bytes.`);
  const declared = request.headers.get('content-length');

  // The `!(… <= limit)` form refuses under a limit that is not a number.
  if (declared !== null && /^\d+$/.test(declared) && !(Number(declared) <= limit)) return Promise.reject(tooLarge());
  const read = sizes.get(request);

  if (!read) return undefined;

  return read.then((size) => {
    if (!(size <= limit)) throw tooLarge();
  });
}

const bodies = new WeakMap<Request, Promise<Uint8Array<ArrayBuffer>>>();
// What was read, kept after a multipart body's bytes are let go: a limit that applies later still judges it.
const sizes = new WeakMap<Request, Promise<number>>();

/**
 * The request's body as bytes — read once, up to the request state's `maxBodyBytes`, and kept: `input()` parses these same bytes,
 * so what a signature check saw is what the app reads. A request without a body gives no bytes.
 *
 * @internal
 */
export function requestBytes(request: Request): Promise<Uint8Array<ArrayBuffer>> {
  let bytes = bodies.get(request);

  if (!bytes) {
    bytes =
      request.body === null
        ? Promise.resolve(new Uint8Array(0))
        : readBody(request, limits.get(request) ?? DEFAULT_MAX_BODY_BYTES);
    bodies.set(request, bytes);
    // Only the first read counts: a later one on a body already taken fails, and must not stand in for its size.
    if (!sizes.has(request)) {
      // Keeps a failed read as it is, so a limit that applies later answers with that error. The branch nobody awaits is handled here.
      const size = bytes.then((body) => body.byteLength);

      size.catch(() => undefined);
      sizes.set(request, size);
    }
  }

  return bytes;
}

/** Reads the body up to `limit` bytes — a lying or missing `Content-Length` changes nothing. */
async function readBody(request: Request, limit: number): Promise<Uint8Array<ArrayBuffer>> {
  const tooLarge = () => new HttpError(413, `The request body exceeds ${limit} bytes.`);
  const declared = Number(request.headers.get('content-length'));

  // Not `!(declared <= limit)`: a `Content-Length` that is no number passes here, and the bytes are counted.
  if (declared > limit) throw tooLarge();

  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = request.body!.getReader();

  for (;;) {
    const { done, value } = await reader.read();

    if (done) break;
    size += value.byteLength;
    if (!(size <= limit)) {
      await reader.cancel();
      throw tooLarge();
    }

    chunks.push(value);
  }

  const body = new Uint8Array(size);
  let offset = 0;

  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return body;
}

// ---------------------------------------------------------------------------
// Bracket notation: `user[name]=Ada&tags[]=a&tags[]=b` → { user: { name: 'Ada' }, tags: ['a', 'b'] }
// ---------------------------------------------------------------------------

/**
 * The entries of a form body as nested input. A name of more than `MAX_DEPTH` groups refuses the body before anything of that field
 * is built, and so do more than `limit` fields and groups: every field read counts, whatever becomes of it, and every group made.
 */
function build(entries: Iterable<[string, string | File]>, limit: number): Input {
  let count = 0;
  const counted = () => {
    if (!(++count <= limit)) throw tooManyFields(limit); // a limit that is not a number refuses
  };

  function* fields() {
    for (const entry of entries) {
      counted();
      yield entry;
    }
  }

  return buildFields(
    fields(),
    (name) => {
      const path = fieldSegments(name, MAX_DEPTH + 1);

      if (path.length > MAX_DEPTH + 1) throw new HttpError(400, `Input "${path[0]}" is nested too deeply.`);

      return path;
    },
    counted,
  );
}
