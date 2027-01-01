import { Logger } from '@marmeon/core';
import { shownFor } from '@marmeon/core/internal';
import { INVALID_PARAMS } from '../protocol/constants.ts';
import { quoted, rpcError } from '../protocol/errors.ts';
import type { JsonObject, JsonValue } from '../json.ts';
import { answerOf, failureResult } from '../results.ts';
import type { McpToolAnnotations, StoredTool } from '../tools.ts';
import { MCP_DATA_NOTICE } from '../tools.ts';
import { resolveTools, visible } from '../visibility.ts';
import { answered, refused, type Method, type MethodInput } from './types.ts';

const MAX_ISSUES = 100;

/** What `tools/list` says about a tool: the description ends with the notice that results are data. */
function advertise(tool: StoredTool): JsonObject {
  return {
    name: tool.name,
    ...(tool.title === undefined ? {} : { title: tool.title }),
    description: `${tool.description} ${MCP_DATA_NOTICE}`,
    inputSchema: tool.inputSchema,
    ...(tool.outputSchema === undefined ? {} : { outputSchema: tool.outputSchema }),
    ...(tool.annotations === undefined ? {} : { annotations: tool.annotations as McpToolAnnotations as JsonObject }),
  };
}

const invalidParams = ({ id }: MethodInput, message: string) =>
  refused(rpcError(id, INVALID_PARAMS, message, undefined, { inBand: true }));

/** `tools/list`: the tools this token may use, in registration order, for this caller only (`private`, never cached). */
const listTools: Method = async (input) => {
  if (input.params.cursor !== undefined) return invalidParams(input, 'Invalid cursor.');

  const registered = await resolveTools(input.settings, input.registry, input.resolver);

  return answered({
    tools: visible(registered, input.caller).map(advertise),
    ttlMs: 0,
    cacheScope: 'private',
  });
};

/** A path of a Standard Schema issue as an array of keys. */
function pathOf(path: readonly (PropertyKey | { readonly key: PropertyKey })[] | undefined): JsonValue[] {
  return (path ?? []).map((part) => {
    const key = typeof part === 'object' ? part.key : part;

    return typeof key === 'number' || typeof key === 'string' ? key : String(key);
  });
}

function log(input: MethodInput, tool: StoredTool, message: string, context: Readonly<Record<string, unknown>>): void {
  try {
    input.resolver.make(Logger).error(message, { server: input.settings.name, tool: tool.name, ...context });
  } catch {
    // A logger that fails must not turn a refused call into an answer of another kind.
  }
}

/** `tools/call`: the named tool when this token sees it, its input checked, its handler's result as data. */
const callTool: Method = async (input) => {
  const { name, arguments: given } = input.params;

  if (typeof name !== 'string') return invalidParams(input, 'Invalid params: "name" must be a string.');

  if (given !== undefined && (typeof given !== 'object' || given === null || Array.isArray(given))) {
    return invalidParams(input, 'Invalid params: "arguments" must be an object.');
  }

  const registered = await resolveTools(input.settings, input.registry, input.resolver);
  // Only the tools this token sees are looked at: a hidden tool answers as a name that does not exist.
  const tool = visible(registered, input.caller).find((candidate) => candidate.name === name);

  if (tool === undefined) return invalidParams(input, `Unknown tool: ${quoted(name)}.`);

  let checked: Awaited<ReturnType<StoredTool['input']['~standard']['validate']>>;

  try {
    checked = await tool.input['~standard'].validate(given ?? {});
  } catch (error) {
    log(input, tool, "An MCP tool's input check threw.", { error: shownFor(error) ?? error });

    return answered(failureResult('failed'));
  }

  if (typeof checked !== 'object' || checked === null) {
    log(input, tool, "An MCP tool's input check returned no result.", {});

    return answered(failureResult('failed'));
  }

  if (checked.issues !== undefined) {
    return answered(
      failureResult('invalid-input', {
        issues: checked.issues.slice(0, MAX_ISSUES).map((issue) => ({ path: pathOf(issue.path), message: issue.message })),
      }),
    );
  }

  let outcome: unknown;

  try {
    outcome = await tool.handle(checked.value as never, input.call as never);
  } catch (error) {
    // The message may hold what the app must not say (a password in a driver's error): it is logged, never sent.
    log(input, tool, "An MCP tool's handler threw.", { error: shownFor(error) ?? error });

    return answered(failureResult('failed'));
  }

  const answer = answerOf(outcome);

  if (answer.log !== undefined) log(input, tool, "An MCP tool's result was refused.", answer.log);

  return answered(answer.result);
};

/** The tools family of the dispatch table. */
export const toolMethods: Readonly<Record<string, Method>> = Object.freeze({
  'tools/list': listTools,
  'tools/call': callTool,
});
