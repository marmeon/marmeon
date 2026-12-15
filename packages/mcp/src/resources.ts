import type { Result } from '@marmeon/core';
import { mcpError } from './errors.ts';
import type { McpServerDefinition } from './define-server.ts';
import type { JsonCompatible, JsonValue } from './json.ts';
import { copyScopes, type McpCall, type McpFailure, type McpScopes, type mcpUser } from './tools.ts';

/**
 * What `read()` returns: text with an optional mime type, or a JSON value (`J`, inferred, like a tool's result). Never both. See
 * `docs/mcp-endpoints.md#resources`.
 */
export type McpResourceContents<J = JsonValue> =
  | { readonly text: string; readonly mimeType?: string; readonly json?: never }
  | { readonly json: J & JsonCompatible<J>; readonly text?: never; readonly mimeType?: never };

/** The options of `server.resource()`. See `docs/mcp-endpoints.md#resources`. */
export interface McpResourceOptions<U, J = JsonValue> {
  /** An absolute URI of at most 2048 characters; not `javascript:`, `vbscript:`, `data:` or `file:`. */
  readonly uri: string;
  readonly name: string;
  readonly title?: string;
  readonly description?: string;
  readonly mimeType?: string;
  readonly scopes: McpScopes;
  read(call: McpCall<U>): Result<McpResourceContents<J>, McpFailure> | Promise<Result<McpResourceContents<J>, McpFailure>>;
}

/**
 * A resource of one server: only that server's `resource()` makes one. The type tells resources of different user types apart; one of
 * another server with the same user type compiles, and `register()` refuses it with error H17.
 */
export interface McpResource<U> {
  readonly uri: string;
  readonly [mcpUser]: (user: U) => U;
}

/** What `resource()` stored: a frozen copy of the options and the server that made it. */
export interface StoredResource {
  readonly server: McpServerDefinition<never>;
  readonly uri: string;
  readonly name: string;
  readonly title: string | undefined;
  readonly description: string | undefined;
  readonly mimeType: string | undefined;
  readonly scopes: McpScopes;
  readonly read: McpResourceOptions<never>['read'];
}

const stored = new WeakMap<object, StoredResource>();

/** The stored definition of a resource a server made, `undefined` for anything else. */
export function storedResource(resource: unknown): StoredResource | undefined {
  return typeof resource === 'object' && resource !== null ? stored.get(resource) : undefined;
}

const MIME_TYPE = /^[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]*\/[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]*$/;

/** Whether `value` is a `type/subtype` of at most 255 characters. */
export const isMimeType = (value: string): boolean => value.length <= 255 && MIME_TYPE.test(value);

const REFUSED_SCHEMES = ['javascript:', 'vbscript:', 'data:', 'file:'];

/** Checks `options` and stores them for `server`; every mistake is a `TypeError` with error code H17. */
export function makeResource<U, J>(server: McpServerDefinition<U>, given: McpResourceOptions<U, J>): McpResource<U> {
  if (typeof given !== 'object' || given === null) {
    throw mcpError(`The MCP server "${server.name}": resource() takes an options object.`);
  }

  // One read of every option: a getter cannot show the checks one value and the store another.
  const options = {
    uri: given.uri,
    name: given.name,
    title: given.title,
    description: given.description,
    mimeType: given.mimeType,
    scopes: given.scopes,
    // Bound, so a class instance's method keeps its `this`.
    read: typeof given.read === 'function' ? given.read.bind(given) : given.read,
  };
  const where = (field: string) =>
    `The MCP server "${server.name}", resource ${typeof options.uri === 'string' ? JSON.stringify(options.uri.slice(0, 80)) : '(without a uri)'}: ${field}`;

  if (typeof options.uri !== 'string' || options.uri.length === 0 || options.uri.length > 2048) {
    throw mcpError(`${where('"uri"')} must be an absolute URI of 1 to 2048 characters.`);
  }

  let url: URL;

  try {
    url = new URL(options.uri);
  } catch {
    throw mcpError(`${where('"uri"')} must be an absolute URI (a scheme, then the rest: \`app://reports/today\`).`);
  }

  if (REFUSED_SCHEMES.includes(url.protocol)) throw mcpError(`${where('"uri"')} must not use the scheme "${url.protocol}".`);

  if (typeof options.name !== 'string' || options.name.trim() === '')
    throw mcpError(`${where('"name"')} must be a non-empty string.`);

  for (const field of ['title', 'description'] as const) {
    if (options[field] !== undefined && typeof options[field] !== 'string')
      throw mcpError(`${where(`"${field}"`)} must be a string.`);
  }

  if (options.mimeType !== undefined && (typeof options.mimeType !== 'string' || !isMimeType(options.mimeType))) {
    throw mcpError(`${where('"mimeType"')} must be a type/subtype of at most 255 characters, such as "application/json".`);
  }

  const scopes = copyScopes(options.scopes, where('"scopes"'));

  if (typeof options.read !== 'function') throw mcpError(`${where('"read"')} must be a function.`);

  const resource = Object.freeze({ uri: options.uri }) as unknown as McpResource<U>;

  stored.set(
    resource,
    Object.freeze({
      server: server as unknown as McpServerDefinition<never>,
      uri: options.uri,
      name: options.name,
      title: options.title,
      description: options.description,
      mimeType: options.mimeType,
      scopes,
      read: options.read as McpResourceOptions<never>['read'],
    }),
  );

  return resource;
}
