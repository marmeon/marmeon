import { constants } from 'node:fs';
import { type FileHandle, open, realpath, stat } from 'node:fs/promises';
import { join, sep } from 'node:path';
import { mimeTypeOf } from './mime.ts';

/** How long the build's hashed files may be kept: a year, never revalidated — a new build has new names. */
export const ASSET_CACHE_CONTROL = 'public, max-age=31536000, immutable';

/** What `marmeon build` writes `.br`/`.gz` of — text, scripts, styles, JSON, SVG, WebAssembly (`precompressAssets`). */
const COMPRESSIBLE = /^(?:text\/|application\/(?:javascript|json|manifest\+json|wasm|xml)|image\/svg\+xml)/;

/** The types that may have a `.br`/`.gz`/`.zst` next to the file; an unknown type is tried too. */
const PRECOMPRESSED =
  /^\s*(?:text\/[^;\s]+|application\/(?:javascript|json|xml|xml-dtd|ecmascript|dart|postscript|rtf|tar|toml|vnd\.dart|vnd\.ms-fontobject|vnd\.ms-opentype|wasm|x-httpd-php|x-javascript|x-ns-proxy-autoconfig|x-sh|x-tar|x-virtualbox-hdd|x-virtualbox-ova|x-virtualbox-ovf|x-virtualbox-vbox|x-virtualbox-vdi|x-virtualbox-vhd|x-virtualbox-vmdk|x-www-form-urlencoded)|font\/(?:otf|ttf)|image\/(?:bmp|vnd\.adobe\.photoshop|vnd\.microsoft\.icon|vnd\.ms-dds|x-icon|x-ms-bmp)|message\/rfc822|model\/gltf-binary|x-shader\/x-fragment|x-shader\/x-vertex|[^;\s]+?\+(?:json|text|xml|yaml))(?:[;\s]|$)/i;

/** In the order the variants are tried: the first one the request accepts and the build wrote wins; `.zst` sits between `.br` and `.gz`. */
const ENCODINGS = [
  ['br', '.br'],
  ['zstd', '.zst'],
  ['gzip', '.gz'],
] as const;

/** Refuses a segment `.` or `..`, an empty segment (`//`) and any backslash: a path that could leave the folder or name a file twice. */
const UNSAFE_PATH = /(?:^|[/\\])\.{1,2}(?:$|[/\\])|[/\\]{2,}|\\/;

/** A byte range; the `bytes=` prefix is optional, so `5-9` reads like `bytes=5-9`. A multi-range is no match. */
const BYTE_RANGE = /^(?:bytes=)?(?!-$)(\d*)-(\d*)$/;

/**
 * The bytes a `Range` header asks for in a file of `size`. `undefined` means unsatisfiable: the caller answers 416.
 * A header that is no byte range reads as the whole file.
 */
function resolveRange(header: string, size: number): { start: number; end: number } | undefined {
  const match = BYTE_RANGE.exec(header);
  const [, from = '', to = ''] = match ?? [];

  if (size === 0) return undefined;
  if (match && from === '') {
    const length = Number(to);

    return length === 0 ? undefined : { start: Math.max(size - length, 0), end: size - 1 };
  }

  const start = match ? Number(from) : 0;
  const end = match && to !== '' ? Math.min(Number(to), size - 1) : size - 1;

  return start >= size || start > end ? undefined : { start, end };
}

const CHUNK_BYTES = 64 * 1024;

/** Closes the file of a body nobody holds any more and nobody cancelled, such as one a dropped response left unread. */
const abandoned = new FinalizationRegistry<FileHandle>((handle) => void handle.close().catch(() => {}));

/** Lets the server cancel the body when no client reads it, as for HEAD (the mark `kernel.ts` looks for). */
const RELEASABLE = Symbol.for('marmeon.body.release');

/**
 * The file's bytes `start`..`end` as a stream that reads on demand and closes the handle at the end, on an error and on
 * a cancel. The handle refers to nothing of the stream, so a body that is dropped unread can be collected, and the
 * registry then closes the handle.
 */
function fileBody(handle: FileHandle, start: number, end: number): ReadableStream<Uint8Array> {
  let position = start;
  const release = () => {
    abandoned.unregister(handle);

    return handle.close();
  };
  const body = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        try {
          const wanted = Math.min(CHUNK_BYTES, end - position + 1);

          if (wanted > 0) {
            const chunk = new Uint8Array(wanted);
            const { bytesRead } = await handle.read(chunk, 0, wanted, position);

            if (bytesRead === 0) throw new Error('The file became shorter while it was read.');
            position += bytesRead;

            return controller.enqueue(bytesRead < wanted ? chunk.slice(0, bytesRead) : chunk);
          }
        } catch (error) {
          await release().catch(() => {});
          throw error;
        }

        await release();
        controller.close();
      },
      cancel: release,
    },
    { highWaterMark: 0 },
  );

  abandoned.register(body, handle, handle);

  return Object.assign(body, { [RELEASABLE]: true });
}

interface OpenFile {
  readonly handle: FileHandle;
  readonly size: number;
  readonly mtime: Date;
}

/**
 * Opens `path` when it is a file whose real path (links resolved) lies under `root`; `undefined` for anything else, a
 * failure to judge or to open included. The file is read through the handle that was opened, so what is sent is what was checked.
 */
async function openInside(path: string, root: string): Promise<OpenFile | undefined> {
  let handle: FileHandle | undefined;

  try {
    const real = await realpath(path);

    if (!real.startsWith(root + sep)) return undefined;
    // No-follow and non-blocking: a FIFO or a link swapped in after `realpath` is never waited on and fails the `isFile()` check.
    handle = await open(real, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stats = await handle.stat();

    if (!stats.isFile()) {
      await handle.close();

      return undefined;
    }

    return { handle, size: stats.size, mtime: stats.mtime };
  } catch {
    await handle?.close().catch(() => undefined);

    return undefined;
  }
}

/**
 * The build's `/assets/*`: Vite names every file by its content's hash, so a file is kept for a year
 * (`public, max-age=31536000, immutable`); a page of the app that answers under `/assets/` keeps its own headers.
 * A file is sent as its `.br`, `.zst` or `.gz` sibling (`marmeon build` writes `.br` and `.gz`), in that order, when the
 * request's `Accept-Encoding` names that token exactly (a token with parameters such as `;q=` is not matched) — `Content-Encoding` set, `Content-Type`
 * the original's — and every compressible file says `Vary: Accept-Encoding`, so a shared cache keeps the variants apart.
 * Nothing is compressed per request: documents never (BREACH — compressing a page with a secret next to reflected input
 * leaks the secret), assets ahead of time; a proxy may compress what it likes. Ranges (a video in the assets) apply to the
 * file as sent, the compressed variant when one is chosen.
 *
 * `path` is the request path as the router reads it, decoded once. A `%` still in it after that decoding (`%2F`, `%25`,
 * a literal `%`) is refused, so a name is never decoded twice.
 *
 * Only a file whose real path (links resolved) lies in `<clientDir>/assets` is sent; a link out of the folder, a file
 * that cannot be opened, or anything the check cannot judge is left to the next station (`undefined`), never served.
 */
export function serveAssets(clientDir: string): (request: Request, path: string) => Promise<Response | undefined> {
  const assetsDir = join(clientDir, 'assets');

  return async (request, path) => {
    if (request.method !== 'GET' && request.method !== 'HEAD') return undefined;
    // A `%` left after the router's decoding is refused: a file name is never decoded a second time.
    if (path.includes('%') || UNSAFE_PATH.test(path)) return undefined;

    let file = join(clientDir, path);

    // Defence in depth: the real-path check in `openInside` is the one that decides.
    if (file !== assetsDir && !file.startsWith(assetsDir + sep)) return undefined;

    let root: string;

    try {
      root = await realpath(assetsDir);
      if ((await stat(file)).isDirectory()) file = join(file, 'index.html');
    } catch {
      return undefined;
    }

    let found = await openInside(file, root);

    if (!found) return undefined;
    // The handle is closed on every way out except a body that streams it (the stream closes it).
    let streaming = false;

    try {
      const mimeType = mimeTypeOf(file);
      const contentType = mimeType ?? 'application/octet-stream';
      const headers = new Headers({ 'content-type': contentType });
      let encoded = false;

      if (!mimeType || PRECOMPRESSED.test(mimeType)) {
        const accepted = new Set(
          request.headers
            .get('accept-encoding')
            ?.split(',')
            .map((encoding) => encoding.trim()),
        );

        for (const [encoding, extension] of ENCODINGS) {
          if (!accepted.has(encoding)) continue;
          const variant = await openInside(file + extension, root);

          if (!variant) continue;
          // The variant becomes `found` first: a failing close of the plain file must not leave the variant's handle unowned.
          const previous = found;

          found = variant;
          await previous.handle.close().catch(() => {});
          headers.set('content-encoding', encoding);
          headers.set('vary', 'Accept-Encoding');
          encoded = true;
          break;
        }
      }

      const { handle, size, mtime } = found;
      const range = request.headers.get('range') ?? '';

      headers.set('last-modified', mtime.toUTCString());

      let status = 200;
      let body: ReadableStream | null = null;

      if (request.method === 'HEAD') {
        headers.set('content-length', String(size));
      } else if (!range) {
        headers.set('content-length', String(size));
        body = fileBody(handle, 0, size - 1);
        streaming = true;
      } else {
        headers.set('accept-ranges', 'bytes');
        const resolved = resolveRange(range, size);

        if (!resolved) {
          headers.set('content-range', `bytes */${size}`);
          status = 416;
        } else {
          headers.set('content-length', String(resolved.end - resolved.start + 1));
          headers.set('content-range', `bytes ${resolved.start}-${resolved.end}/${size}`);
          body = fileBody(handle, resolved.start, resolved.end);
          streaming = true;
          status = 206;
        }
      }

      // Only a file of the build gets the year, a 416 not.
      if (status !== 416) {
        headers.set('cache-control', ASSET_CACHE_CONTROL);
        if (!encoded && COMPRESSIBLE.test(contentType)) headers.set('vary', 'Accept-Encoding');
      }

      return new Response(body, { status, headers });
    } finally {
      if (!streaming) await found.handle.close().catch(() => undefined);
    }
  };
}
