import type { RequestListener, ServerResponse } from 'node:http';

/** What Node keeps on a response and the guard sets for one thing only: closing the connection after a response whose head went out. */
interface Announced {
  /** True when the connection ends after this response. */
  _last?: unknown;
}

const FRAMING = new Set(['content-length', 'transfer-encoding', 'trailer']);

/** A failure the listener left unanswered with no byte sent: `guarded` reports its cause and answers a whole `500` on a connection that stays open. */
export class FailedBeforeHead extends Error {
  constructor(cause: unknown) {
    super('The body failed before its head.', { cause });
  }
}

/**
 * A listener with what a body that fails or runs past its length leaves open: a response queued behind another takes its
 * connection along, as does one that ends short of its length, no byte follows the announced length, and a request the listener
 * gave up on is answered. A response that can be read correctly is not touched.
 * `report` is given the error of a listener that rejected, or the cause of a `FailedBeforeHead`.
 */
export function guarded(listener: RequestListener, report?: (error: unknown) => void): RequestListener {
  return async (request, response) => {
    guardResponse(response);
    try {
      await listener(request, response);
    } catch (error) {
      const unsent = error instanceof FailedBeforeHead;

      try {
        report?.(unsent ? error.cause : error);
      } catch {
        // A report that fails must not end the process.
      }

      refuse(response, !unsent);

      return;
    }

    // Every answer has its head by now; a listener that ended without one leaves the request open.
    if (!response.headersSent && !response.destroyed) refuse(response, false);
  };
}

/**
 * A whole `500` while no head is out, else the connection goes. `close` ends the connection after it, and says so itself: a
 * head that failed may have removed a `connection` header, and Node then writes none of its own.
 */
function refuse(response: ServerResponse, close: boolean): void {
  if (response.headersSent || response.destroyed) return void response.destroy();
  try {
    if (close) response.shouldKeepAlive = false;
    response.writeHead(500, close ? { 'content-length': '0', connection: 'close' } : { 'content-length': '0' }).end();
  } catch {
    response.destroy();
  }
}

/**
 * The headers of one answer with the framing taken out: `Content-Length`, `Transfer-Encoding` and `Trailer` of a route are not
 * Node's to trust. One `Content-Length` stays when every value of it is the same whole number and no `Transfer-Encoding` came
 * with it; otherwise Node frames the body itself.
 */
function framed(headers: Record<string, unknown>): { headers: Record<string, unknown>; length: number | null } {
  const copy: Record<string, unknown> = {};
  const lengths: string[] = [];
  let transferred = false;

  for (const [name, value] of Object.entries(headers)) {
    const lower = name.toLowerCase();

    if (!FRAMING.has(lower)) {
      copy[name] = value;
      continue;
    }

    if (lower === 'transfer-encoding') transferred = true;
    // An array of values counts as its values joined by commas.
    if (lower === 'content-length')
      lengths.push(
        ...String(value)
          .split(',')
          .map((part) => part.trim()),
      );
  }

  let held: number | null = null;

  if (!transferred && lengths.length > 0 && lengths.every((part) => /^\d+$/.test(part))) {
    const length = Number(lengths[0]);

    if (Number.isSafeInteger(length) && lengths.every((part) => Number(part) === length)) {
      copy['content-length'] = String(length);
      held = length;
    }
  }

  return { headers: copy, length: held };
}

/** The headers of a flat list (`[name, value, …]`) or a list of pairs, as a record; a name given twice keeps its values in order. */
function recordOf(list: readonly unknown[]): Record<string, unknown> {
  const record: Record<string, unknown> = {};
  const pairs = list.every(Array.isArray)
    ? (list as unknown[][])
    : list.flatMap((_, index) => (index % 2 === 0 ? [[list[index], list[index + 1]]] : []));

  for (const [name, value] of pairs) {
    const key = String(name);
    const seen = Object.keys(record).find((known) => known.toLowerCase() === key.toLowerCase());

    if (seen === undefined) record[key] = value;
    else record[seen] = [record[seen], value].flat();
  }

  return record;
}

function guardResponse(response: ServerResponse): void {
  const { write, end, writeHead, flushHeaders } = response;
  // What the guard knows from the head it let through, not from fields of Node: the length it sent, and whether the response has a body.
  let announcedLength: number | null = null;
  let hasBody = true;
  /** The length the body is held to: only for a response that has a body and names a length. */
  const heldTo = (): number | null => (hasBody ? announcedLength : null);
  let started = false;
  let written = 0;
  let cut = false;
  let ended = false;

  // Destroyed while queued it had no socket to destroy. One that was ended before is whole: it goes out, then the connection
  // ends, as Node releases no next response after a destroyed one.
  response.on('socket', (socket) => {
    if (!response.destroyed) return;
    if (ended) process.nextTick(() => socket.destroySoon());
    else socket.destroy();
  });
  response.writeHead = ((...args: unknown[]) => {
    const status = args[0];

    if (typeof status === 'number' && status < 200) throw new RangeError(`A response cannot be sent with the status ${status}.`);
    const list = args.at(-1);
    const headers = Array.isArray(list) ? recordOf(list) : list;

    hasBody = response.req?.method !== 'HEAD' && status !== 204 && status !== 304;
    const record =
      typeof headers === 'object' && headers !== null && !Array.isArray(headers)
        ? (headers as Record<string, unknown>)
        : undefined;
    // What was set before the head counts as well: a layer above may have set headers on the response first.
    const given = record ?? {};
    const givenNames = new Set(Object.keys(given).map((name) => name.toLowerCase()));
    const preset: Record<string, unknown> = {};

    for (const name of FRAMING) {
      const value = response.getHeader(name);

      if (value !== undefined && !givenNames.has(name)) preset[name] = value;
    }

    const all = { ...preset, ...given };

    announcedLength = null;
    if (record === undefined && Object.keys(preset).length === 0) return Reflect.apply(writeHead, response, args);
    let framing = framed(all);
    const before = response.getHeader('content-length');

    // A length the head names badly stands as the one set before it, when that one is whole.
    if (framing.length === null && before !== undefined && givenNames.has('content-length')) {
      const rest = Object.fromEntries(Object.entries(all).filter(([name]) => name.toLowerCase() !== 'content-length'));

      framing = framed({ ...rest, 'content-length': before });
    }

    // Node sends a length only when the guard judged it.
    if (framing.length === null) response.removeHeader('content-length');
    announcedLength = framing.length;
    for (const name of Object.keys(preset)) response.removeHeader(name);
    const rest = record === undefined ? (typeof args[1] === 'string' ? args : args.slice(0, 1)) : args.slice(0, -1);

    return Reflect.apply(writeHead, response, [...rest, framing.headers]);
  }) as typeof writeHead;
  /** A length set on the response before a head Node writes by itself is judged as one a head names: the head is written here, with it. */
  const settleHead = () => {
    if (response.headersSent || response.destroyed) return;
    if ([...FRAMING].some((name) => response.hasHeader(name))) response.writeHead(response.statusCode);
  };

  response.flushHeaders = () => {
    settleHead();
    started = true;
    flushHeaders.call(response);
  };

  /** Sends `chunk` up to the length and ends the response: a client reads exactly these bytes of such a response anyway. */
  const cutAt = (length: number, chunk: string | Uint8Array, encoding: BufferEncoding | undefined) => {
    cut = true;
    ended = true;
    const room = length - written;

    if (room > 0) Reflect.apply(end, response, [Buffer.from(chunk as string, encoding).subarray(0, room)]);
    else Reflect.apply(end, response, []);
  };

  response.write = ((...args: unknown[]) => {
    if (cut) return false;
    settleHead();
    started = true;
    const chunk = args[0] as string | Uint8Array;
    const encoding = typeof args[1] === 'string' ? (args[1] as BufferEncoding) : undefined;
    const size = Buffer.byteLength(chunk, encoding);
    const length = heldTo();

    if (length !== null && written + size > length) {
      cutAt(length, chunk, encoding);

      return false;
    }

    written += size;

    return Reflect.apply(write, response, args);
  }) as typeof write;
  response.end = ((...args: unknown[]) => {
    if (cut) return response;
    const chunk = args[0] && typeof args[0] !== 'function' ? (args[0] as string | Uint8Array) : undefined;

    // A streamed body ends without a chunk: a chunk after its start is no part of it.
    if (chunk !== undefined && started) return response.destroy();

    const encoding = typeof args[1] === 'string' ? (args[1] as BufferEncoding) : undefined;

    settleHead();
    const length = heldTo();

    if (length !== null && !response.destroyed) {
      const total = written + (chunk === undefined ? 0 : Buffer.byteLength(chunk, encoding));

      if (total > length) {
        cutAt(length, chunk!, encoding);

        return response;
      }

      if (total < length) {
        // A body that ends short of its length cannot be read: the connection goes with it. With no byte written, the head still
        // goes out, as a proxy that replaces the body reads it, and then the connection closes: Node ends it after this response.
        if (!started && chunk === undefined && typeof (response as Announced)._last === 'boolean') {
          (response as Announced)._last = true;
          ended = true;

          return Reflect.apply(end, response, []);
        }

        return response.destroy();
      }
    }

    if (!response.destroyed) ended = true;

    return Reflect.apply(end, response, args);
  }) as typeof end;
}
