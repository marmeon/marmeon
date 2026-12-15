import type { Resolver } from '@marmeon/core';
import type { McpRegistry, McpServerDefinition, ServerSettings } from './define-server.ts';
import { mcpError } from './errors.ts';
import { storedResource, type StoredResource } from './resources.ts';
import { storedTool, everyToken, type McpScopes, type StoredTool } from './tools.ts';
import type { McpCaller } from './tools.ts';

/** A list of tools or resources, or the function that returns one per request. */
type Listed<T> = readonly T[] | ((resolver: Resolver) => readonly T[] | Promise<readonly T[]>);

/**
 * The one check of a list of tools or resources, for `register()` and for what a function returns on every request: a list whose
 * every entry this server's `tool()` or `resource()` made, each name or URI once. Returns a frozen snapshot, so a list that changes
 * after the check changes nothing. A list that fails is error H17.
 */
export function checkItems<T, S extends { readonly server: unknown }>(
  server: McpServerDefinition<any>,
  list: unknown,
  field: 'tools' | 'resources',
  stored: (item: unknown) => S | undefined,
  identity: (stored: S) => string,
): readonly T[] {
  if (!Array.isArray(list))
    throw mcpError(`The MCP server "${server.name}": "${field}" must be a list, or a function that returns one.`);

  const items: readonly unknown[] = Array.from(list);
  const seen = new Set<string>();

  for (const item of items) {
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

  return Object.freeze(items) as readonly T[];
}

/** A static list is checked now; a function is kept for the request. */
export function checkList<T, S extends { readonly server: unknown }>(
  server: McpServerDefinition<any>,
  list: unknown,
  field: 'tools' | 'resources',
  stored: (item: unknown) => S | undefined,
  identity: (stored: S) => string,
): Listed<T> {
  if (typeof list === 'function') return list as Listed<T>;

  return checkItems<T, S>(server, list, field, stored, identity);
}

/**
 * The tools registered for this request: the registered list, or what the registered function returns now, checked as `register()`
 * checks a list. A function that returns anything else stops the request (error H17); no partial list is ever served.
 */
export async function resolveTools(
  settings: ServerSettings,
  registry: McpRegistry,
  resolver: Resolver,
): Promise<readonly StoredTool[]> {
  const listed = registry.tools;
  const items: readonly unknown[] =
    typeof listed === 'function'
      ? checkItems(settings.server, await listed(resolver), 'tools', storedTool, (record) => record.name)
      : listed;

  return items.map((item) => storedTool(item)!);
}

/** The resources registered for this request, checked like the tools; `undefined` when the server registered none. */
export async function resolveResources(
  settings: ServerSettings,
  registry: McpRegistry,
  resolver: Resolver,
): Promise<readonly StoredResource[] | undefined> {
  const listed = registry.resources;

  if (listed === undefined) return undefined;

  const items: readonly unknown[] =
    typeof listed === 'function'
      ? checkItems(settings.server, await listed(resolver), 'resources', storedResource, (record) => record.uri)
      : listed;

  return items.map((item) => storedResource(item)!);
}

/** Whether the caller's token has every scope of `scopes` (a `*` token has them all), or the item is open to every token. */
export function isVisible(scopes: McpScopes, caller: McpCaller<unknown>): boolean {
  return scopes === everyToken || scopes.every((scope) => caller.can(scope));
}

/** The items of `registered` the caller sees, in registration order: the one rule that the list and the call of tools and resources follow. */
export function visible<T extends { readonly scopes: McpScopes }>(
  registered: readonly T[],
  caller: McpCaller<unknown>,
): readonly T[] {
  return registered.filter((item) => isVisible(item.scopes, caller));
}
