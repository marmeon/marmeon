import { authenticate } from '@marmeon/auth';
import { Limit } from '@marmeon/cache';
import { throttleFor } from '@marmeon/cache/internal';
import type { HttpContext, MiddlewareClass, Next } from '@marmeon/http';
import { markJsonAnswering } from '@marmeon/router/internal';
import { defineRoutes, everyone, ownResponse, type RouteDefinitions } from '@marmeon/router';
import type { McpEndpointClass } from './endpoint.ts';
import type { ServerSettings } from './define-server.ts';
import { mcpError } from './errors.ts';

/** The options of `Server.routes()`. See `docs/mcp-endpoints.md#putting-it-on-a-route`. */
export interface McpRoutesOptions {
  /** The path of the endpoint, starting with `/`; `/mcp` without it. */
  readonly path?: string;
  /** Runs before everything else on the endpoint's routes, for example a middleware that answers 404 where the endpoint is off. */
  readonly middleware?: readonly MiddlewareClass<{}, {}>[];
}

/**
 * Puts `Cache-Control: no-store` on every answer of the stack: the refusals of the middleware in front of the endpoint (the token's
 * 401, the `Origin` check's 403, the limit's 429) and the error pages of what is thrown inside it. The router turns a throw into a
 * response before it reaches this middleware, so only responses are handled here.
 */
class NoStore {
  async handle(ctx: HttpContext, next: Next<{}>): Promise<Response> {
    ctx.cookies.markNeverStored();
    const response = await next();

    try {
      response.headers.set('cache-control', 'no-store');

      return response;
    } catch {
      // Immutable headers (`Response.redirect()`): the same answer in a new one.
      const headers = new Headers(response.headers);

      headers.set('cache-control', 'no-store');

      return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
    }
  }
}

// A client of Streamable HTTP lists `text/event-stream` in `Accept` on every POST, yet gets one JSON answer: the server must not
// run such a request read-only like an event stream.
markJsonAnswering(NoStore);

/** GET: a server that sends no events answers none, and says which method it takes. DELETE has no route: it is the router's 404, as a server without sessions has nothing to end. */
class MethodNotAllowed {
  handle(): Response {
    return ownResponse(new Response(null, { status: 405, headers: { allow: 'POST', 'cache-control': 'no-store' } }));
  }
}

/**
 * The routes of a server, in the order that is the security argument: a `no-store` header on every refusal, the caller's own middleware,
 * the `Origin` check, the token, the rate limit (`Limit.perMinute(120)` per token unless the app defines the limiter `Server.limiter`),
 * then the endpoint. The token is the gate (`everyone` for the route), the scopes of the token decide per tool. Throws a `TypeError`
 * with error H17 for a `path` that does not begin with a single `/`, a `middleware` that is no list of middleware classes, options that
 * are no object and an option it does not know. See `docs/mcp-endpoints.md#putting-it-on-a-route`.
 */
export function routesOf(
  settings: ServerSettings,
  parts: {
    readonly Origin: MiddlewareClass<{}, {}>;
    readonly Endpoint: McpEndpointClass;
    readonly tokenKey: (ctx: HttpContext) => string;
  },
  options: McpRoutesOptions = {},
): RouteDefinitions {
  const where = `The MCP server "${settings.name}": routes()`;

  if (typeof options !== 'object' || options === null) throw mcpError(`${where} takes an options object.`);

  for (const key of Object.keys(options)) {
    if (key !== 'path' && key !== 'middleware') {
      throw mcpError(`${where}: unknown option ${JSON.stringify(key)}; the options are "path" and "middleware".`);
    }
  }

  const path = options.path ?? '/mcp';

  if (typeof path !== 'string' || !path.startsWith('/') || path.startsWith('//')) {
    throw mcpError(`${where}: "path" must start with a single "/", such as "/mcp".`);
  }

  const before = options.middleware ?? [];

  if (!Array.isArray(before) || !before.every((middleware) => typeof middleware === 'function')) {
    throw mcpError(`${where}: "middleware" must be a list of middleware classes.`);
  }

  const token = settings.guard === 'api' ? authenticate('api') : settings.guard.authenticateToken();

  return defineRoutes((Route) => {
    // The registrar's types follow every middleware added; the list is only known at run time.
    let stack: any = Route;

    stack = stack.middleware(NoStore);
    for (const middleware of before) stack = stack.middleware(middleware);
    stack = stack.middleware(parts.Origin);

    stack
      .middleware(token)
      .middleware(throttleFor(`mcp.${settings.name}`, (ctx) => Limit.perMinute(120).by(parts.tokenKey(ctx))))
      .authorize(everyone)
      .post(path, parts.Endpoint)
      .name(`${settings.name}.mcp`)
      .maxBodyBytes(settings.maxBodyBytes);
    stack.authorize(everyone).get(path, MethodNotAllowed);
  });
}
