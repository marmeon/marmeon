import { tokenOfGuard } from '@marmeon/auth/internal';
import type { Resolver } from '@marmeon/core';
import type { HttpContext } from '@marmeon/http';
import { IncomingRawHeaders } from '@marmeon/http/internal';
import { dropProtoKeys, requestBytes } from '@marmeon/router/internal';
import { callOf, callerOf, type RequestToken } from './caller.ts';
import { methodOf } from './dispatch.ts';
import { legacyMethodOf, shapeLegacy } from './legacy.ts';
import type { McpRegistry, ServerSettings } from './define-server.ts';
import { mcpError } from './errors.ts';
import { INVALID_REQUEST, META_SERVER_INFO, METHOD_NOT_FOUND, PARSE_ERROR } from './protocol/constants.ts';
import { classify } from './protocol/envelope.ts';
import { quoted, rpcError, type RpcFailure, type RpcId } from './protocol/errors.ts';
import { acceptedResponse, rpcResponse } from './response.ts';

/** What the token middleware of the route put on the context. */
type TokenContext = HttpContext<{ readonly user: unknown; readonly token: unknown }>;

/** The name of the guard whose tokens the server takes: `undefined` for the app's own tokens. */
export function guardNameOf(guard: ServerSettings['guard']): string | undefined {
  return guard === 'api' ? undefined : (guard as unknown as { readonly name: string }).name;
}

/** The raw header lines of the request, when it arrived on a socket; `undefined` where the scope has none (an in-process request). */
function rawHeadersOf(resolver: Resolver): readonly string[] | undefined {
  try {
    return resolver.make(IncomingRawHeaders).list;
  } catch {
    return undefined;
  }
}

function isJsonContent(request: Request): boolean {
  return request.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() === 'application/json';
}

/** The request's body as one parsed JSON value, or the answer to send in its place. */
async function readBody(request: Request): Promise<{ readonly body: unknown } | { readonly failure: RpcFailure }> {
  let bytes: Uint8Array;

  try {
    bytes = await requestBytes(request);
  } catch (error) {
    if ((error as { status?: unknown } | null)?.status === 413) {
      return { failure: { status: 413, body: rpcError(undefined, INVALID_REQUEST, 'The request body is too large.').body } };
    }

    throw error;
  }

  let parsed: unknown;

  try {
    // `ignoreBOM`: a byte order mark stays in the text, where JSON.parse refuses it.
    parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes));
  } catch {
    return { failure: rpcError(undefined, PARSE_ERROR, 'The body is not valid JSON.') };
  }

  // The router's own check for a JSON body: nested too deeply is refused, and a `__proto__` key is dropped at any depth.
  if (typeof parsed === 'object' && parsed !== null) {
    try {
      dropProtoKeys(parsed);
    } catch (error) {
      if ((error as { status?: unknown } | null)?.status === 400) {
        return { failure: rpcError(undefined, INVALID_REQUEST, 'The message is nested too deeply.') };
      }

      throw error;
    }
  }

  return { body: parsed };
}

/** The controller class of one server: built per request from the request's scope. */
export type McpEndpointClass = new (resolver: Resolver) => { handle(ctx: TokenContext): Promise<Response> };

/** The class that answers POST of one server. Its start-up mistakes are errors (H17), never answers. */
export function makeEndpoint(settings: ServerSettings): McpEndpointClass {
  const guardName = guardNameOf(settings.guard);

  return class McpEndpoint {
    readonly #resolver: Resolver;

    constructor(resolver: Resolver) {
      this.#resolver = resolver;
    }

    async handle(ctx: TokenContext): Promise<Response> {
      // The route's own token middleware is the gate; this is the second, structural check: a route whose stack authenticated another
      // guard's token (or none) must never reach a method.
      if (!tokenOfGuard(ctx.token, guardName)) {
        throw mcpError(
          `The MCP server "${settings.name}": the request carries no token of ${guardName === undefined ? "the app's API tokens" : `the guard "${guardName}"`}. Serve it with ${settings.name}.routes(), which puts the token middleware in front.`,
        );
      }

      if (!isJsonContent(ctx.request)) {
        return rpcResponse(415, rpcError(undefined, INVALID_REQUEST, 'The Content-Type must be application/json.').body);
      }

      const read = await readBody(ctx.request);

      if ('failure' in read) return rpcResponse(read.failure.status, read.failure.body);

      const classified = classify(ctx.request.headers, read.body, rawHeadersOf(this.#resolver));

      switch (classified.kind) {
        case 'reject':
          return rpcResponse(classified.status, classified.body);
        case 'notification':
          return acceptedResponse();
        case 'legacy':
          return this.#answer(ctx, classified.id, classified.method, classified.params, true);
        case 'modern':
          return this.#answer(ctx, classified.id, classified.method, classified.params, false);
      }
    }

    async #answer(
      ctx: TokenContext,
      id: RpcId,
      method: string,
      params: Record<string, unknown>,
      legacy: boolean,
    ): Promise<Response> {
      const run = legacy ? legacyMethodOf(method) : methodOf(method);

      if (run === undefined) {
        // A 2025 client takes every error as a JSON-RPC answer; a 404 would read as a lost session to it.
        const failure = rpcError(id, METHOD_NOT_FOUND, `Unknown method: ${quoted(method)}.`, undefined, { inBand: legacy });

        return rpcResponse(failure.status, failure.body);
      }

      const registry = this.#resolver.make(settings.registry) as McpRegistry;
      const caller = callerOf(guardName ?? 'api', ctx.user, ctx.token as RequestToken);
      const outcome = await run({
        settings,
        registry,
        resolver: this.#resolver,
        caller,
        call: callOf(caller, ctx.request.signal, this.#resolver),
        id,
        legacy,
        params,
      });

      if (!outcome.ok) return rpcResponse(legacy ? 200 : outcome.failure.status, outcome.failure.body);

      if (legacy) return rpcResponse(200, { jsonrpc: '2.0', id, result: shapeLegacy(outcome.result) });

      return rpcResponse(200, {
        jsonrpc: '2.0',
        id,
        result: {
          resultType: 'complete',
          ...outcome.result,
          _meta: {
            ...(typeof outcome.result._meta === 'object' && outcome.result._meta !== null && !Array.isArray(outcome.result._meta)
              ? outcome.result._meta
              : {}),
            [META_SERVER_INFO]: {
              name: settings.name,
              ...(settings.title === undefined ? {} : { title: settings.title }),
              version: settings.version,
            },
          },
        },
      });
    }
  };
}
