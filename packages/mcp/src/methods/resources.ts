import { Logger } from '@marmeon/core';
import { shownFor } from '@marmeon/core/internal';
import { INTERNAL_ERROR, INVALID_PARAMS, LEGACY_RESOURCE_NOT_FOUND, METHOD_NOT_FOUND } from '../protocol/constants.ts';
import { quoted, rpcError } from '../protocol/errors.ts';
import { isJson, type JsonObject } from '../json.ts';
import { isMimeType, type StoredResource } from '../resources.ts';
import { failureData, MAX_RESULT_CHARACTERS, settle, tooLarge } from '../results.ts';
import { resolveResources, visible } from '../visibility.ts';
import { answered, refused, type Method, type MethodInput } from './types.ts';

const MAX_JSON_DEPTH = 64;

/** What `resources/list` says about a resource. */
function advertise(resource: StoredResource): JsonObject {
  return {
    uri: resource.uri,
    name: resource.name,
    ...(resource.title === undefined ? {} : { title: resource.title }),
    ...(resource.description === undefined ? {} : { description: resource.description }),
    ...(resource.mimeType === undefined ? {} : { mimeType: resource.mimeType }),
  };
}

/** A server that registered no resources has no resources methods at all. */
const unknownMethod = ({ id }: MethodInput, method: string) =>
  refused(rpcError(id, METHOD_NOT_FOUND, `Unknown method: ${quoted(method)}.`));

const invalidParams = ({ id }: MethodInput, message: string, data?: unknown) =>
  refused(rpcError(id, INVALID_PARAMS, message, data, { inBand: true }));

const internalError = ({ id }: MethodInput, data: JsonObject) =>
  refused(rpcError(id, INTERNAL_ERROR, 'Reading the resource failed.', data, { inBand: true }));

function log(input: MethodInput, resource: StoredResource, message: string, context: Readonly<Record<string, unknown>>): void {
  try {
    input.resolver.make(Logger).error(message, { server: input.settings.name, resource: resource.name, ...context });
  } catch {
    // A logger that fails must not turn a refused read into an answer of another kind.
  }
}

/** `resources/list`: the resources this token may read, in registration order, for this caller only (`private`, never cached). */
const listResources: Method = async (input) => {
  const registered = await resolveResources(input.settings, input.registry, input.resolver);

  if (registered === undefined) return unknownMethod(input, 'resources/list');
  if (input.params.cursor !== undefined) return invalidParams(input, 'Invalid cursor.');

  return answered({
    resources: visible(registered, input.caller).map(advertise),
    ttlMs: 0,
    cacheScope: 'private',
  });
};

/** `resources/templates/list`: the server has no templates, so the list is empty. */
const listTemplates: Method = async (input) => {
  const registered = await resolveResources(input.settings, input.registry, input.resolver);

  if (registered === undefined) return unknownMethod(input, 'resources/templates/list');
  if (input.params.cursor !== undefined) return invalidParams(input, 'Invalid cursor.');

  return answered({ resourceTemplates: [], ttlMs: 0, cacheScope: 'private' });
};

/** The `contents` entry for what `read()` returned, or why it is not one. */
function contentsOf(resource: StoredResource, value: unknown): { readonly entry: JsonObject } | { readonly reason: string } {
  const prototype = typeof value === 'object' && value !== null ? Object.getPrototypeOf(value) : undefined;

  if (typeof value !== 'object' || value === null || (prototype !== Object.prototype && prototype !== null)) {
    return { reason: 'The read() result holds no { text } or { json } object.' };
  }

  // One read of each field: a getter cannot show the checks one value and the answer another.
  const { text, json, mimeType } = value as { text?: unknown; json?: unknown; mimeType?: unknown };
  const hasJson = Object.hasOwn(value, 'json') && json !== undefined;
  const hasText = Object.hasOwn(value, 'text') && text !== undefined;

  if (hasJson === hasText) return { reason: 'The read() result must hold exactly one of "text" and "json".' };

  if (hasJson) {
    if (mimeType !== undefined) return { reason: 'The read() result holds "mimeType" next to "json".' };

    if (!isJson(json, MAX_JSON_DEPTH, true)) {
      return {
        reason:
          'The read() result holds a "json" that is not plain JSON (a Date, NaN, a function, a class instance, a cycle or nesting over 64 levels).',
      };
    }

    return { entry: { uri: resource.uri, mimeType: 'application/json', text: JSON.stringify(json) } };
  }

  if (typeof text !== 'string') return { reason: 'The read() result holds a "text" that is not a string.' };

  if (mimeType !== undefined && (typeof mimeType !== 'string' || !isMimeType(mimeType))) {
    return { reason: 'The read() result holds a "mimeType" that is not a type/subtype.' };
  }

  return { entry: { uri: resource.uri, mimeType: mimeType ?? resource.mimeType ?? 'text/plain', text } };
}

/** `resources/read`: the resource of this URI when this token sees it, its contents as data. */
const readResource: Method = async (input) => {
  const registered = await resolveResources(input.settings, input.registry, input.resolver);

  if (registered === undefined) return unknownMethod(input, 'resources/read');

  const { uri } = input.params;

  if (typeof uri !== 'string') return invalidParams(input, 'Invalid params: "uri" must be a string.');

  // Only the resources this token sees are looked at: a hidden resource answers as a URI that does not exist, byte for byte.
  const resource = visible(registered, input.caller).find((candidate) => candidate.uri === uri);

  if (resource === undefined) {
    return refused(
      rpcError(
        input.id,
        input.legacy ? LEGACY_RESOURCE_NOT_FOUND : INVALID_PARAMS,
        'Resource not found',
        { uri },
        { inBand: true },
      ),
    );
  }

  let outcome: unknown;

  try {
    outcome = await resource.read(input.call as never);
  } catch (error) {
    // The message may hold what the app must not say (a password in a driver's error): it is logged, never sent.
    log(input, resource, "An MCP resource's read() threw.", { error: shownFor(error) ?? error });

    return internalError(input, { error: 'failed' });
  }

  const settled = settle(outcome);

  if (settled.ok === undefined) {
    log(input, resource, "An MCP resource's result was refused.", { reason: settled.reason });

    return internalError(input, { error: 'failed' });
  }

  if (!settled.ok) {
    return internalError(input, failureData(settled.kind, settled.message === undefined ? {} : { message: settled.message }));
  }

  const contents = contentsOf(resource, settled.value);

  if ('reason' in contents) {
    log(input, resource, "An MCP resource's result was refused.", { reason: contents.reason });

    return internalError(input, { error: 'failed' });
  }

  const characters = (contents.entry.text as string).length;

  if (characters > MAX_RESULT_CHARACTERS) {
    log(input, resource, "An MCP resource's result was refused.", { reason: 'The read() result is over the limit.', characters });

    return internalError(input, failureData('result-too-large', { message: tooLarge }));
  }

  return answered({ contents: [contents.entry], ttlMs: 0, cacheScope: 'private' });
};

/** The resources family of the dispatch table. */
export const resourceMethods: Readonly<Record<string, Method>> = Object.freeze({
  'resources/list': listResources,
  'resources/read': readResource,
  'resources/templates/list': listTemplates,
});
