import type { LogContext } from '@marmeon/core';
import { isJson, type JsonObject, type JsonValue } from './json.ts';

/** The longest result, in characters of its JSON text; a longer one is answered `result-too-large`. */
export const MAX_RESULT_CHARACTERS = 200_000;

const KIND = /^[a-z][a-z0-9-]{0,63}$/;
const MAX_JSON_DEPTH = 64;

/** What `tools/call` answers: the result object, and what to log about it (never the arguments, never the token). */
export interface ToolAnswer {
  readonly result: JsonObject;
  readonly log: LogContext | undefined;
}

export const tooLarge = `The result is longer than ${MAX_RESULT_CHARACTERS} characters.`;

/** The JSON of a failure: `{ error, …extra }`; one over the size limit, like a success, is `result-too-large`. */
export function failureData(kind: string, extra: JsonObject = {}): JsonObject {
  const data = { error: kind, ...extra };

  return JSON.stringify(data).length > MAX_RESULT_CHARACTERS ? { error: 'result-too-large', message: tooLarge } : data;
}

/** A failure as the agent reads it: a JSON text, and `isError`. */
export function failureResult(kind: string, extra: JsonObject = {}): JsonObject {
  return { content: [{ type: 'text', text: JSON.stringify(failureData(kind, extra)) }], isError: true };
}

/** A success: the JSON as the only text block, and as `structuredContent` when it is an object (the protocol takes no other). */
function successResult(value: JsonValue, text: string): JsonObject {
  const isObject = typeof value === 'object' && value !== null && !Array.isArray(value);

  return { content: [{ type: 'text', text }], ...(isObject ? { structuredContent: value } : {}) };
}

/** A result of a handler: `{ ok: true, value }` or `{ ok: false, error }` as plain data; anything else is not one. */
function resultParts(
  outcome: unknown,
): { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly error: unknown } | undefined {
  if (typeof outcome !== 'object' || outcome === null) return undefined;

  const { ok, value, error } = outcome as { ok?: unknown; value?: unknown; error?: unknown };

  if (ok === true && Object.hasOwn(outcome, 'value')) return { ok, value };
  if (ok === false && typeof error === 'object' && error !== null) return { ok, error };

  return undefined;
}

/** What a handler's return value says, before anything is made of it: its value, its failure, or why it is neither. */
export type Settled =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly kind: string; readonly message: string | undefined }
  | { readonly ok: undefined; readonly reason: string };

/** Reads an `ok()` or `err()` result by its shape; a failure whose kind does not match the form is refused like a non-result. */
export function settle(outcome: unknown): Settled {
  const parts = resultParts(outcome);

  if (parts === undefined)
    return { ok: undefined, reason: 'The handler returned something that is not an ok() or err() result.' };

  if (parts.ok) return parts;

  const { kind, message } = parts.error as { kind?: unknown; message?: unknown };

  if (typeof kind !== 'string' || !KIND.test(kind)) {
    return { ok: undefined, reason: 'The handler returned an err() whose kind does not match ^[a-z][a-z0-9-]{0,63}$.' };
  }

  return { ok: false, kind, message: typeof message === 'string' ? message : undefined };
}

const failed = (reason: string, extra: LogContext = {}): ToolAnswer => ({
  result: failureResult('failed'),
  log: { reason, ...extra },
});

/**
 * The answer to one `tools/call` from what the handler returned: its JSON as data, its failure as `{ error, message? }`, anything
 * that is neither (not a result, not JSON, a failure kind of the wrong form) as `failed`, and a result over the limit as
 * `result-too-large`. `log` says what went wrong when the agent was told only `failed`.
 */
export function answerOf(outcome: unknown): ToolAnswer {
  const parts = settle(outcome);

  if (parts.ok === undefined) return failed(parts.reason);

  if (!parts.ok) {
    return { result: failureResult(parts.kind, parts.message === undefined ? {} : { message: parts.message }), log: undefined };
  }

  if (!isJson(parts.value, MAX_JSON_DEPTH, true)) {
    return failed(
      'The handler returned a value that is not plain JSON (a Date, NaN, a function, a class instance, a cycle or nesting over 64 levels).',
    );
  }

  const text = JSON.stringify(parts.value);

  if (text.length > MAX_RESULT_CHARACTERS) {
    return {
      result: failureResult('result-too-large', { message: tooLarge }),
      log: { reason: 'The handler returned a result over the limit.', characters: text.length },
    };
  }

  return { result: successResult(parts.value, text), log: undefined };
}
