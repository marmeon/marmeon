import type { IncomingMessage, RequestListener, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { knownBody } from '@marmeon/router/internal';
import type { KernelConnection } from './kernel.ts';
import { FailedBeforeHead } from './response-guard.ts';

/** Hosts and targets that `new URL` leaves as they are: the rest goes through it, whose result is what the kernel reads. */
const PLAIN_HOST = /^[a-z0-9._-]+(?::(?:[1-5]\d{3,4}|[6-9]\d{3}))?$/;
/** A last label `new URL` reads as a number (`2130706433`, `127.1`, `0x7f`) turns the host into an address: it never takes the plain path. */
const NUMERIC_HOST = /(?:^|\.)(?:\d+|0x[0-9a-f]*)\.?(?::\d+)?$/i;
const PLAIN_TARGET = /^\/[!#$&'()*+,\-./0-9:;=?@A-Z[\]_a-z~]*$/;
/** The segments `new URL` reads as `.` or `..`. */
const DOT_SEGMENTS = new Set(['.', '..', '%2e', '.%2e', '%2e.', '%2e%2e']);
/** What `new URL` drops from a path (a tab, a line break) or trims at its end, and could so turn `.\t.` into `..`. */
// oxlint-disable-next-line no-control-regex -- control characters are exactly what it refuses
const SPACE_OR_CONTROL = /[\x00-\x20\x7f]/;
/** The mark the kernel and the file bodies share. */
const RELEASABLE = Symbol.for('marmeon.body.release');
const DEFAULT_CONTENT_TYPE = 'text/plain; charset=UTF-8';
/** Answers to a HEAD whose GET has a body: they get the `Content-Type` that body gets. */
const droppedBodies = new WeakSet<Response>();
/** What is left of a request body nobody read is drained after the response, up to this long and this many bytes, so the connection can be reused. */
const DRAIN_MILLISECONDS = 500;

/** Methods `new Request` refuses: none can reach the kernel. Node itself refuses `CONNECT` and `TRACK` today; they stay as a defence should that change. */
const UNSUPPORTED_METHODS = new Set(['CONNECT', 'TRACE', 'TRACK']);

export const DRAIN_BYTES = 64 * 1024 * 1024;

/** `rawHeaders` are the header lines (name, value, name, …) as the socket carried them: `Headers` joins a header sent twice. */
type Answer = (request: Request, connection: KernelConnection, rawHeaders: readonly string[]) => Promise<Response> | Response;

/** A request the server will not read: it is answered `400` and never reaches the kernel. */
class Refused extends Error {}

/**
 * The listener that turns a Node request into a `Request` for `answer` and writes the `Response` back — the one place that reads
 * the Node connection. The target is read the way `new URL` reads it (escapes), so the kernel sees the path a browser's address
 * names. A request is answered `400`, and never reaches `answer`, when its target has a backslash or a dot segment in the path
 * (`..`, `%2e%2e`: a proxy in front would judge another path than the app answers, see docs/deployment.md#dot-segments-in-a-path),
 * when it names no host or its host holds `/ \ ? # @`, when `new URL` reads another host than the Host line names for a target that is a path (`2130706433` for `127.0.0.1`), or when it has more than one Host line. The peer address comes from the
 * socket only, and the text of an error of a body is never sent to the client.
 * A `TRACE` (and `CONNECT`, `TRACK`, should Node pass them on) is answered `501` and never reaches `answer`.
 * The `signal` of the request aborts when the client closes the connection before the answer ended, and, for a `HEAD`, once its
 * answer is sent: the body of that answer is never read, and an app's stream that stops on the abort is freed. Work after the
 * response of a HEAD (`terminate()`, `afterResponse.defer()`) may find the signal aborted.
 * A rejection of `answer` or of the body is for the caller to answer: wrap the listener in `guarded`.
 */
export function nodeListener(answer: Answer): RequestListener {
  return async (incoming, outgoing) => {
    if (incoming.method !== undefined && UNSUPPORTED_METHODS.has(incoming.method)) {
      // What is left of a body is dropped within the drain's bounds, as for any request nobody read.
      outgoing.once('finish', () => drain(incoming));
      await send(outgoing, new Response(null, { status: 501 }), incoming.method);

      return;
    }

    const aborter = new AbortController();
    let request: Request;

    try {
      request = toRequest(incoming, aborter.signal);
    } catch (error) {
      if (!(error instanceof Refused) && !(error instanceof TypeError)) throw error;
      await send(outgoing, new Response(null, { status: 400 }), 'GET');

      return;
    }

    // This listener holds `request` until it fires, and a request derived from it (see `derivedFrom`) lives as long as it does.
    outgoing.once('close', () => {
      if (!outgoing.writableEnded)
        aborter.abort(incoming.errored ?? new Error('The client closed the connection before the answer.'));
      // The body of a HEAD answer is dropped unread, so what the app holds for it (a timer, a subscription) is freed by this abort.
      else if (request.method === 'HEAD')
        aborter.abort(new Error('The answer to a HEAD request was sent; its body is not read.'));
    });
    // A body the kernel cancelled destroys `incoming` and takes `incoming.socket` with it, so the socket is kept here.
    const socket = incoming.socket;

    outgoing.once('finish', () => {
      if (request.method === 'GET' || request.method === 'HEAD' || incoming.readableEnded) return;
      // A body that was cut off cannot be drained, and the rest of it is still on the wire: the connection ends.
      if (incoming.destroyed && !incoming.complete) socket?.destroySoon();
      else drain(incoming, socket);
    });
    const response = await answer(request, { remoteAddress: incoming.socket?.remoteAddress }, incoming.rawHeaders);

    // The rest of a body that was cut off is still on the wire: the answer says the connection ends.
    if (incoming.destroyed && !incoming.complete) outgoing.shouldKeepAlive = false;
    await send(outgoing, response, incoming.method ?? 'GET');
  };
}

function toRequest(incoming: IncomingMessage, signal: AbortSignal): Request {
  const method = methodOf(incoming.method);
  const target = incoming.url || '/';
  const headers = new Headers();

  for (let index = 0; index < incoming.rawHeaders.length; index += 2) {
    const name = incoming.rawHeaders[index]!;

    if (!name.startsWith(':')) headers.append(name, incoming.rawHeaders[index + 1]!);
  }

  // RFC 9112: a request with more than one Host line is refused, where Node keeps the first and drops the rest.
  let hostLines = 0;

  for (let index = 0; index < incoming.rawHeaders.length; index += 2)
    if (incoming.rawHeaders[index]!.toLowerCase() === 'host') hostLines++;
  if (hostLines > 1) throw new Refused('A request names its host twice.');

  refuseDotSegment(target);
  const init: RequestInit & { duplex?: 'half' } = { method, headers, signal };
  let url: string;

  if (target[0] !== '/' && (target.startsWith('http://') || target.startsWith('https://'))) {
    refuseBackslash(target);
    url = new URL(target).href;
  } else {
    const host = incoming.headers.host;

    if (!host) throw new Refused('A request names no host.');
    // A host is a name and a port: what ends it or starts something else is no host, and the target must never become one.
    if (/[/\\?#@]/.test(host)) throw new Refused('The host is not a host.');
    if (target[0] !== '/') throw new Refused('A request target is a path.');
    url = urlOf((incoming.socket as { encrypted?: boolean } | undefined)?.encrypted ? 'https' : 'http', host, target);
  }

  if (method !== 'GET' && method !== 'HEAD') {
    init.body = bodyOf(incoming);
    init.duplex = 'half';
  }

  return new Request(url, init);
}

/** Node's parser has refused a method that is no upper-case token by now; `new Request` folds DELETE, GET, HEAD, OPTIONS, POST and PUT itself. */
function methodOf(method: string | undefined): string {
  return typeof method === 'string' && method.length > 0 ? method : 'GET';
}

function refuseBackslash(target: string): void {
  const backslash = target.indexOf('\\');

  if (backslash === -1) return;
  const query = target.indexOf('?');

  if (query === -1 || backslash < query) throw new Refused('A request target has a backslash in its path.');
}

/**
 * Refuses a target whose path holds a segment `new URL` would resolve: the kernel would answer another path than the one a proxy or
 * firewall in front of the app has judged.
 */
function refuseDotSegment(target: string): void {
  let start = 0;

  // An absolute-form target: the path starts after the authority, which ends at the first `/`, `?` or `#`.
  if (target[0] !== '/') {
    const authority = target.indexOf('//') + 2;
    const end = /[/?#]/.exec(target.slice(authority));

    if (authority < 2 || end === null) return;
    start = authority + end.index;
  }

  const rest = target.slice(start);
  const end = rest.search(/[?#]/);
  const path = end === -1 ? rest : rest.slice(0, end);

  // Node's parser refuses these in a target today; the check must not rest on that.
  if (SPACE_OR_CONTROL.test(path)) throw new Refused('A request target has a space or control character in its path.');
  for (const segment of path.split('/'))
    if (DOT_SEGMENTS.has(segment.toLowerCase())) throw new Refused('A request target has a dot segment in its path.');
}

/** The URL of the request, as a string `new URL` would give; the host must be the one the header names, nothing a path or credentials add. */
function urlOf(scheme: string, host: string, target: string): string {
  const url = `${scheme}://${host}${target}`;

  if (!PLAIN_HOST.test(host) || NUMERIC_HOST.test(host)) {
    refuseBackslash(target);
    const parsed = new URL(url);
    const named = (host.includes(':') ? host.replace(/:\d+$/, '') : host).toLowerCase();

    if (parsed.hostname !== named) throw new Refused('The host is not a host.');

    return parsed.href;
  }

  // Anything `new URL` could write differently (escapes, a backslash) is read by it; a dot segment in the path is refused by now.
  if (!PLAIN_TARGET.test(target)) {
    refuseBackslash(target);

    return new URL(url).href;
  }

  return url;
}

/** The body, read only when the kernel asks for it: a request nobody reads leaves the stream of Node alone for the drain. */
function bodyOf(incoming: IncomingMessage): ReadableStream<Uint8Array> {
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;

  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        try {
          reader ??= Readable.toWeb(incoming).getReader() as ReadableStreamDefaultReader<Uint8Array>;
          const { done, value } = await reader.read();

          if (done) controller.close();
          else controller.enqueue(value);
        } catch (error) {
          controller.error(error);
        }
      },
      cancel: (reason) => reader?.cancel(reason),
    },
    { highWaterMark: 0 },
  );
}

/**
 * Reads what is left of a request body and drops it, for a limited time and size, then closes the connection `socket`; so does a
 * body that fails or is cut off while it is drained.
 */
export function drain(incoming: IncomingMessage, socket: IncomingMessage['socket'] | undefined = incoming.socket): void {
  if (incoming.destroyed) return;
  let read = 0;
  const done = () => {
    clearTimeout(timer);
    incoming.off('data', onData);
    incoming.off('end', done);
    incoming.off('error', giveUp);
    incoming.off('close', giveUp);
  };
  const giveUp = () => {
    done();
    socket?.destroySoon();
  };
  const timer = setTimeout(giveUp, DRAIN_MILLISECONDS);
  const onData = (chunk: Buffer) => {
    read += chunk.length;
    if (read > DRAIN_BYTES) giveUp();
  };

  timer.unref();
  incoming.on('data', onData);
  incoming.on('end', done);
  incoming.on('error', giveUp);
  incoming.on('close', giveUp);
  incoming.resume();
}

/** The status text without the characters a head cannot carry. */
function statusTextOf(text: string): string {
  return Array.from(text)
    .filter((character) => {
      const code = character.codePointAt(0)!;

      return code > 0x1f && code !== 0x7f;
    })
    .join('');
}

/**
 * Reads ahead of the head, without waiting: `true` when the body is whole at once, with its bytes in `chunks`. What was asked of the
 * reader and not yet answered stays in `pending`.
 */
async function lookAhead(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  chunks: Uint8Array[],
  state: { pending?: ReturnType<ReadableStreamDefaultReader<Uint8Array>['read']> },
): Promise<boolean> {
  for (let attempt = 0, attempts = 2; attempt < attempts; attempt++) {
    state.pending ??= reader.read();
    const read = await Promise.race([state.pending, Promise.resolve().then(() => Promise.resolve(undefined))]);

    if (read === undefined) {
      if (attempt === 1) {
        await new Promise((resolve) => setTimeout(resolve));
        attempts = 3;
        continue;
      }

      return false;
    }

    state.pending = undefined;
    if (read.value) chunks.push(read.value);
    if (read.done) return true;
  }

  return false;
}

/** Marks `head`, the answer to a HEAD, as one whose GET has a body that `head` does not carry. */
export function markDroppedBody(head: Response): void {
  droppedBodies.add(head);
}

/** Whether `response` is an answer to a HEAD marked with {@link markDroppedBody}. */
export function hasDroppedBody(response: Response): boolean {
  return droppedBodies.has(response);
}

/**
 * Cancels a body that is not sent. The reader stays on the stream and keeps it locked: the same `Response` sent a second time
 * fails at `getReader()`, as after a read, instead of going out empty with the headers of the first answer.
 */
function letGo(body: ReadableStream | null): void {
  if (body === null) return;
  try {
    void body
      .getReader()
      .cancel()
      .catch(() => {});
  } catch {
    // Locked by someone else already: cancelling it is refused, and the body is not sent anyway.
  }
}

/**
 * Writes `response` to `outgoing`. A body the framework built from a string goes out whole with its length, without a reader;
 * for any other the reader is cancelled when the client goes: a body that holds a file lets it go then.
 */
async function send(outgoing: ServerResponse, response: Response, method: string): Promise<void> {
  const headers: Record<string, string | string[]> = {};
  const cookies = response.headers.getSetCookie();

  for (const [name, value] of response.headers) if (name !== 'set-cookie') headers[name] = value;
  if (cookies.length > 0) headers['set-cookie'] = cookies;
  const { status, body } = response;
  const text = statusTextOf(response.statusText);

  const head = (length?: number) => {
    const sent =
      length === undefined || 'content-length' in headers || 'transfer-encoding' in headers
        ? headers
        : { ...headers, 'content-length': String(length) };

    // With a header set before the head, Node copies the route's one by one and throws at a value it refuses (a control
    // character that Fetch takes), keeping what it copied and the route's reason: the 500 written next would carry them.
    // Removing `date` turns `sendDate` off, so that is put back too.
    const kept = outgoing.getHeaderNames().map((name) => [name, outgoing.getHeader(name)!] as const);
    const { statusCode, statusMessage, sendDate } = outgoing;

    try {
      if (text === '') outgoing.writeHead(status, sent);
      else outgoing.writeHead(status, text, sent);
    } catch (error) {
      if (!outgoing.headersSent) {
        for (const name of outgoing.getHeaderNames()) outgoing.removeHeader(name);
        for (const [name, value] of kept) outgoing.setHeader(name, value);
        outgoing.statusCode = statusCode;
        outgoing.statusMessage = statusMessage;
        outgoing.sendDate = sendDate;
      }

      throw error;
    }
  };

  // A HEAD, 204 or 304 has no body to send: the kernel gives a HEAD none, and a stream that is there anyway is let go, not read.
  if (method === 'HEAD' || status === 204 || status === 304 || body === null) {
    letGo(body);
    // A HEAD carries the head of its GET (RFC 9110 §9.3.2), and the GET of a body without a type gets the default below.
    if (method === 'HEAD' && status !== 204 && status !== 304 && (body !== null || droppedBodies.has(response)))
      headers['content-type'] ??= DEFAULT_CONTENT_TYPE;
    if (body === null && method !== 'HEAD' && status !== 204 && status !== 304) head(0);
    else head();
    outgoing.end();

    return;
  }

  if (outgoing.destroyed) {
    letGo(body);

    return;
  }

  headers['content-type'] ??= DEFAULT_CONTENT_TYPE;
  const known = knownBody(response);

  if (known !== undefined) {
    letGo(body);
    head(known.length);
    // As bytes: Node writes a string body together with the head as UTF-8, which would re-encode a header value above U+007F.
    outgoing.end(Buffer.from(known.text));

    return;
  }

  const reader = body.getReader();
  const cancel = (reason?: unknown) => void reader.cancel(reason).catch(() => {});
  const chunks: Uint8Array[] = [];
  const state: { pending?: ReturnType<ReadableStreamDefaultReader<Uint8Array>['read']> } = {};

  outgoing.once('close', cancel);
  // An error of the response is handled here, and ends the read; without a listener it would end the process.
  outgoing.on('error', cancel);
  let finished = false;

  try {
    // The first chunk is looked for before the head, for a short while only: a body that fails on it is a whole 500 that `send`
    // writes, no head of a success out yet, and a body whose first chunk is late gets its head out without it.
    // A body that is whole at once is sent with its length; one that is not, chunked.
    // A body marked releasable holds a file: its first read is waited for, so a failing disk is a whole 500 and no 200 head.
    if ((body as { [RELEASABLE]?: boolean })[RELEASABLE]) {
      const first = await reader.read();

      if (first.value) chunks.push(first.value);
      finished = first.done;
    }

    if (!finished) finished = await lookAhead(reader, chunks, state);

    if (outgoing.destroyed) return void cancel();

    if (finished) head(chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0));
    else head();
    for (const chunk of chunks) outgoing.write(chunk);
    // A head with no chunk behind it is sent now: a stream whose first chunk is late must not hide it.
    if (!finished) outgoing.flushHeaders();

    if (finished) return void outgoing.end();

    for (;;) {
      const read = await (state.pending ?? reader.read());

      state.pending = undefined;
      if (outgoing.destroyed) return;
      if (read.done) return void outgoing.end();
      if (!outgoing.write(read.value)) await drained(outgoing);
      if (outgoing.destroyed) return;
    }
  } catch (error) {
    // A source that closed early before the head: nothing is written, the guard reports it and answers on the open connection.
    if (!outgoing.headersSent && (error as { code?: unknown } | null)?.code === 'ERR_STREAM_PREMATURE_CLOSE')
      throw new FailedBeforeHead(error);

    // Before the head the answer is a whole 500 with no text, and the connection ends after it; with the head out the connection goes.
    // The guard reports the error, redacted, and its text never reaches the client. The 500 names its length and its close
    // itself: a length set before the head, or a `connection` a failed head removed, must not decide them.
    if (outgoing.headersSent) outgoing.destroy(error instanceof Error ? error : new Error('The body failed.', { cause: error }));
    else if (!outgoing.destroyed) {
      outgoing.shouldKeepAlive = false;
      outgoing.writeHead(500, { 'content-type': DEFAULT_CONTENT_TYPE, 'content-length': '0', connection: 'close' }).end();
    }

    throw error;
  }
}

function drained(outgoing: ServerResponse): Promise<void> {
  return new Promise((resolve) => {
    const settle = () => {
      outgoing.off('drain', settle);
      outgoing.off('close', settle);
      resolve();
    };

    outgoing.once('drain', settle);
    outgoing.once('close', settle);
  });
}
