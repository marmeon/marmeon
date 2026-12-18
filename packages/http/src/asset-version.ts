import { token } from '@marmeon/core';
import { ownResponse, type HttpContext, type Next } from '@marmeon/router';
import { localLocation } from '@marmeon/router/internal';
import { LOCATION_HEADER, PAGE_HEADER, RELOAD_HEADER, speaksProtocol, VERSION_HEADER } from './protocol.ts';

/** The current build's asset version — set by the server kernel; null means "do not check" (development). */
export interface AssetVersion {
  readonly value: string | null;
  /** The versions of the documents of package entries, which are current too: a client with one of them is not stale. */
  readonly others?: readonly string[];
}
export const AssetVersion = token<AssetVersion>('AssetVersion');

/**
 * After a deployment, open tabs still run the old JavaScript, whose chunks may no longer exist: a client-side visit with
 * another asset version gets 409 (`x-marmeon-reload: version`) and the URL to load fully. Only GET visits — a form submit is
 * never thrown away.
 * The location is the path and query only, never the URL a proxy forwarded to, and the answer is `no-store`. See
 * docs/navigation.md#a-new-version-of-the-app.
 */
export class CheckAssetVersion {
  readonly #version: AssetVersion;

  /** @internal Built by the container. */
  constructor(version: AssetVersion) {
    this.#version = version;
  }

  handle(ctx: HttpContext, next: Next<{}>): Response | Promise<Response> {
    const { request } = ctx;
    const current = this.#version.value;
    const client = request.headers.get(VERSION_HEADER);
    const stale =
      current !== null &&
      client !== null &&
      client !== current &&
      !this.#version.others?.includes(client) &&
      (request.method === 'GET' || request.method === 'HEAD') &&
      speaksProtocol(request.headers);

    if (!stale) return next();
    const url = new URL(request.url);

    return ownResponse(
      new Response(null, {
        status: 409,
        headers: {
          [LOCATION_HEADER]: localLocation(url.pathname, url.search),
          [RELOAD_HEADER]: 'version',
          'cache-control': 'no-store',
          vary: `${PAGE_HEADER}, ${VERSION_HEADER}`,
        },
      }),
    );
  }
}
