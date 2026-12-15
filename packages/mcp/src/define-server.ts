import type { AuthUser, GuardAccessTokensDefinition, GuardDefinition } from '@marmeon/auth';
import { isTokenGuard, tokenOfGuard } from '@marmeon/auth/internal';
import { token, type Container, type Resolver, type Token } from '@marmeon/core';
import type { HttpContext } from '@marmeon/http';
import type { RouteDefinitions } from '@marmeon/router';
import { guardNameOf, makeEndpoint, type McpEndpointClass } from './endpoint.ts';
import { mcpError } from './errors.ts';
import { makeOrigin } from './origin.ts';
import { routesOf, type McpRoutesOptions } from './routes.ts';
import { makeResource, storedResource, type McpResource, type McpResourceOptions, type StoredResource } from './resources.ts';
import { makeTool, storedTool, type McpTool, type McpToolOptions, type StoredTool } from './tools.ts';

type Listed<T> = readonly T[] | ((resolver: Resolver) => readonly T[] | Promise<readonly T[]>);

/** What a provider registers for a server: lists, or functions that return them per request. See `docs/mcp-endpoints.md#registering`. */
export interface McpRegistration<U> {
  readonly tools: Listed<McpTool<U>>;
  /** The `resources` capability is announced only when this is given. */
  readonly resources?: Listed<McpResource<U>>;
}

/** The options of `defineMcpServer()`. See `docs/mcp-endpoints.md#defining-a-server`. */
export interface McpServerOptions<G> {
  /** A guard defined with `accessTokens: true`, or `'api'` for the app's tokens. */
  readonly guard: G;
  /** Reported as `serverInfo.version`. */
  readonly version: string;
  readonly title?: string;
  readonly instructions?: string;
  /** Origins besides `APP_URL`'s that may send a request with an `Origin` header: exact origins (`https://admin.example.com`). */
  readonly origins?: readonly string[];
  /** The largest request body in bytes, a positive whole number; 1,048,576 without it. */
  readonly maxBodyBytes?: number;
}

/** A defined server: it makes tools and resources and takes their registration. See `docs/mcp-endpoints.md#defining-a-server`. */
export interface McpServerDefinition<U> {
  /** `^[a-z][a-z0-9-]{0,31}$`. */
  readonly name: string;
  /** `mcp.<name>`: replace the default limit with `limiter.for(Server.limiter, …)`. */
  readonly limiter: string;
  /** Makes a tool of this server; a mistake in `options` is a `TypeError` with error code H17. */
  tool<I, R>(options: McpToolOptions<U, I, R>): McpTool<U>;
  /** Makes a resource of this server; a mistake in `options` is a `TypeError` with error code H17. */
  resource<J = never>(options: McpResourceOptions<U, J>): McpResource<U>;
  /** In the provider's `register()`: a second call in the same container is error H17. */
  register(container: Container, registration: McpRegistration<U>): void;
  /**
   * The routes of the endpoint: POST `path` (`/mcp` by default) behind the `Origin` check, the token and a limit of 120 requests a
   * minute per token, and 405 for GET and DELETE. Load them into the `api` group. A `path` that does not begin with a single `/`,
   * a `middleware` that is no list of middleware classes, options that are no object and an unknown option throw a `TypeError` with
   * error H17. See `docs/mcp-endpoints.md#putting-it-on-a-route`.
   */
  routes(options?: McpRoutesOptions): RouteDefinitions;
  /**
   * The key a limit counts by, `<guard>:<token id>`: the limiter of your own (`limiter.for(server.limiter, …)`) uses it. Throws a
   * `TypeError` with error H17 for a request without this server's token. See `docs/mcp-endpoints.md#rate-limit`.
   */
  tokenKey(ctx: HttpContext): string;
}

/** What a registration leaves in the container: frozen, the lists as given (a function is called per request). */
export interface McpRegistry {
  readonly tools: Listed<McpTool<never>>;
  readonly resources: Listed<McpResource<never>> | undefined;
}

/** What a definition keeps for the endpoint. */
export interface ServerSettings {
  readonly name: string;
  readonly guard: 'api' | { readonly authenticateToken: () => unknown };
  readonly version: string;
  readonly title: string | undefined;
  readonly instructions: string | undefined;
  readonly origins: readonly string[];
  readonly maxBodyBytes: number;
  readonly registry: Token<McpRegistry>;
}

const SERVER_NAME = /^[a-z][a-z0-9-]{0,31}$/;
const DEFAULT_BODY_BYTES = 1_048_576;
const settings = new WeakMap<object, ServerSettings>();
const endpoints = new WeakMap<object, () => McpEndpointClass>();

/** The controller class that answers a server's POST, `undefined` for anything `defineMcpServer()` did not make. For tests that wire a route by hand. */
export function endpointOf(server: unknown): McpEndpointClass | undefined {
  return typeof server === 'object' && server !== null ? endpoints.get(server)?.() : undefined;
}

/** The settings of a server `defineMcpServer()` made, `undefined` for anything else. */
export function serverSettings(server: unknown): ServerSettings | undefined {
  return typeof server === 'object' && server !== null ? settings.get(server) : undefined;
}

/**
 * Defines an MCP server of your app (`guard: 'api'`) or of a package (the package's guard). Call it once, at module level, and
 * register the tools in a provider. A mistake in `name` or `options` throws a `TypeError` with error H17. See
 * `docs/mcp-endpoints.md#defining-a-server`.
 */
export function defineMcpServer(name: string, options: McpServerOptions<'api'>): McpServerDefinition<AuthUser>;
export function defineMcpServer<U extends { readonly id: string | number }>(
  name: string,
  options: McpServerOptions<GuardDefinition<U> & GuardAccessTokensDefinition<U>>,
): McpServerDefinition<U>;
export function defineMcpServer(name: string, options: McpServerOptions<any>): McpServerDefinition<any> {
  if (typeof name !== 'string' || !SERVER_NAME.test(name)) {
    throw mcpError(
      `An MCP server's name must be 1 to 32 characters of a-z, 0-9 and "-", starting with a letter; got ${JSON.stringify(String(name).slice(0, 64))}.`,
    );
  }

  const where = (field: string) => `The MCP server "${name}": ${field}`;

  if (typeof options !== 'object' || options === null) throw mcpError(where('defineMcpServer() takes an options object.'));

  const guard = options.guard;

  if (guard !== 'api' && !isTokenGuard(guard)) {
    throw mcpError(where('"guard" must be \'api\' or a guard defined with `accessTokens: true`.'));
  }

  if (typeof options.version !== 'string' || options.version.trim() === '')
    throw mcpError(where('"version" must be a non-empty string.'));

  for (const field of ['title', 'instructions'] as const) {
    if (options[field] !== undefined && typeof options[field] !== 'string') throw mcpError(where(`"${field}" must be a string.`));
  }

  const origins = options.origins ?? [];

  if (!Array.isArray(origins) || !origins.every(isOrigin)) {
    throw mcpError(where('"origins" must list exact origins: scheme, host and port only, such as "https://admin.example.com".'));
  }

  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_BODY_BYTES;

  if (!Number.isSafeInteger(maxBodyBytes) || maxBodyBytes < 1)
    throw mcpError(where('"maxBodyBytes" must be a positive whole number.'));

  const registry = token<McpRegistry>(`McpRegistry:${name}`);

  const guardName = guardNameOf(guard as ServerSettings['guard']);
  let parts: { readonly Origin: ReturnType<typeof makeOrigin>; readonly Endpoint: McpEndpointClass } | undefined;
  // Made on first use: both classes read the settings, which are stored below.
  const partsOf = () =>
    (parts ??= { Origin: makeOrigin(serverSettings(server)!), Endpoint: makeEndpoint(serverSettings(server)!) });

  const server: McpServerDefinition<any> = Object.freeze({
    name,
    limiter: `mcp.${name}`,
    tool: (toolOptions: McpToolOptions<any, unknown, any>) => makeTool(server, toolOptions),
    resource: (resourceOptions: McpResourceOptions<any, any>) => makeResource(server, resourceOptions),
    register(container: Container, registration: McpRegistration<any>) {
      if (typeof registration !== 'object' || registration === null)
        throw mcpError(where('register() takes { tools, resources? }.'));

      if (container.has(registry))
        throw mcpError(where('register() was called twice for this container: register the tools once, in the provider.'));

      const tools = checkList<McpTool<never>, StoredTool>(
        server,
        registration.tools,
        'tools',
        storedTool,
        (stored) => stored.name,
      );
      const resources =
        registration.resources === undefined
          ? undefined
          : checkList<McpResource<never>, StoredResource>(
              server,
              registration.resources,
              'resources',
              storedResource,
              (stored) => stored.uri,
            );

      container.instance(registry, Object.freeze({ tools, resources }));
      const { Endpoint } = partsOf();

      container.scoped(Endpoint, (resolver) => new Endpoint(resolver));
    },
    routes: (routeOptions?: McpRoutesOptions) =>
      routesOf(serverSettings(server)!, { ...partsOf(), tokenKey: (ctx) => server.tokenKey(ctx) }, routeOptions),
    tokenKey(ctx: HttpContext) {
      const found = (ctx as { token?: unknown }).token;

      if (!tokenOfGuard(found, guardName)) {
        throw mcpError(
          where(
            `tokenKey() needs a request that came through ${name}.routes(): its token is not one of ${guardName === undefined ? "the app's API tokens" : `the guard "${guardName}"`}.`,
          ),
        );
      }

      return `${guardName ?? 'api'}:${(found as { id: string | number }).id}`;
    },
  });

  endpoints.set(server, () => partsOf().Endpoint);
  settings.set(
    server,
    Object.freeze({
      name,
      guard: guard as ServerSettings['guard'],
      version: options.version,
      title: options.title,
      instructions: options.instructions,
      origins: Object.freeze([...origins]),
      maxBodyBytes,
      registry,
    }),
  );

  return server;
}

function isOrigin(value: unknown): value is string {
  if (typeof value !== 'string') return false;

  try {
    const url = new URL(value);

    return (url.protocol === 'http:' || url.protocol === 'https:') && url.origin === value;
  } catch {
    return false;
  }
}

/** A static list now (every item made by this server, each name once); a function is checked per request. */
function checkList<T, S extends { readonly server: unknown }>(
  server: McpServerDefinition<any>,
  list: unknown,
  field: 'tools' | 'resources',
  stored: (item: unknown) => S | undefined,
  identity: (stored: S) => string,
): Listed<T> {
  if (typeof list === 'function') return list as Listed<T>;

  if (!Array.isArray(list))
    throw mcpError(`The MCP server "${server.name}": "${field}" must be a list, or a function that returns one.`);

  const seen = new Set<string>();

  for (const item of list) {
    const record = stored(item);

    if (record === undefined || record.server !== server) {
      throw mcpError(
        `The MCP server "${server.name}": "${field}" holds something that this server's ${field === 'tools' ? 'tool()' : 'resource()'} did not make.`,
      );
    }

    const id = identity(record);

    if (seen.has(id)) throw mcpError(`The MCP server "${server.name}": "${field}" holds ${JSON.stringify(id)} twice.`);

    seen.add(id);
  }

  return Object.freeze([...list]) as unknown as Listed<T>;
}
