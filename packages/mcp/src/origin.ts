import type { Resolver } from '@marmeon/core';
import type { HttpContext, MiddlewareClass, Next } from '@marmeon/http';
import { ServerConfig } from '@marmeon/server';
import type { ServerSettings } from './define-server.ts';
import { mcpError } from './errors.ts';
import { INVALID_REQUEST } from './protocol/constants.ts';
import { rpcError } from './protocol/errors.ts';
import { rpcResponse } from './response.ts';

/** The key under which the kernel asks a middleware class for its start check (the same `Symbol.for` key as `throttle()`'s). */
const START_CHECK = Symbol.for('marmeon.middleware.startCheck');

/** The origin of `APP_URL`, or `undefined` when it is unset or not an http(s) URL: then only the server's `origins` are allowed. */
function originOf(appUrl: string | undefined): string | undefined {
  if (appUrl === undefined) return undefined;

  try {
    const url = new URL(appUrl);

    return url.protocol === 'http:' || url.protocol === 'https:' ? url.origin : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The first middleware of every route of a server: a request with an `Origin` header that is not `APP_URL`'s or one of the server's
 * `origins` is a 403 before the token is looked up (`null` and anything unparsable included); a request without one (a native client) goes
 * on. Also the start check that stops an app which loads a server's routes without registering the server.
 * See `docs/mcp-endpoints.md#who-may-call`.
 */
export function makeOrigin(settings: ServerSettings): MiddlewareClass<{}, {}> {
  return class McpOrigin {
    static readonly inject = [ServerConfig] as const;

    /** Asked once when the server starts: the server's registration must be there by then. */
    static [START_CHECK](container: Resolver, route: string): void {
      try {
        container.make(settings.registry);
      } catch {
        throw mcpError(
          `The MCP server "${settings.name}": ${route} serves it, but nothing registered it. Call ${settings.name}.register(container, { tools }) in a provider's register().`,
        );
      }
    }

    readonly #allowed: ReadonlySet<string>;

    constructor(config: { readonly appUrl: string | undefined }) {
      const app = originOf(config.appUrl);

      this.#allowed = new Set([...(app === undefined ? [] : [app]), ...settings.origins]);
    }

    async handle(ctx: HttpContext, next: Next<{}>): Promise<Response> {
      const origin = ctx.request.headers.get('origin');

      if (origin !== null && !this.#allowed.has(origin)) {
        return rpcResponse(403, rpcError(undefined, INVALID_REQUEST, 'Origin not allowed.').body);
      }

      return next();
    }
  };
}
