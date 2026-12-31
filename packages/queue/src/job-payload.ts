import { sameValue } from '@marmeon/core/internal';
import type { JobClass } from './job.ts';
import { asJson, isObjectJson } from './listener-payload.ts';
import { toJsonText, validatePayload } from './runner.ts';

// What the queue stores of a job's payload when its schema changes its input in place: the worker runs the schema again,
// so what the schema adds on each run must not be in the store.

/**
 * The payload to store, `json` being the parsed `sent` after the schema ran on it: `json`, or the payload without what the
 * schema adds on each run where a trial run proves that it gives `json` again.
 */
export async function storedPayloadOf(job: JobClass, sent: string, json: unknown): Promise<unknown> {
  // Outside the `try`: a change that JSON cannot write at all is refused at the dispatch.
  const text = toJsonText(job, json);

  if (text === sent) return json;
  const after = JSON.parse(text) as unknown;
  /** What the schema leaves in a copy of `payload`; its returned value may differ on each run without any harm. */
  const left = async (payload: unknown) => {
    const copy = asJson(payload);

    await validatePayload(job, copy, 'dispatch');

    return asJson(copy);
  };

  try {
    const again = await left(after);

    if (sameValue(after, again)) return after;
    // Copied, which also drops the places that are absent.
    const candidate = asJson(putBack(JSON.parse(sent), after, again));

    if (sameValue(after, await left(candidate))) return candidate;
  } catch {
    // Only a trial, so the error is dropped: its text may quote values. A stack overflow of a very deep payload ends here too.
  }

  return after;
}

/**
 * `after` with the places where `again` differs from it put back to `before`, but only where the schema had added to them.
 * A value is taken only where the changed payload shows it with the same addition around it on both runs.
 */
function putBack(before: unknown, after: unknown, again: unknown): unknown {
  if (isObjectJson(before) && isObjectJson(after) && isObjectJson(again)) {
    return Object.fromEntries(Object.keys(after).map((key) => [key, putBack(own(before, key), after[key], own(again, key))]));
  }

  if (
    Array.isArray(before) &&
    Array.isArray(after) &&
    Array.isArray(again) &&
    before.length === after.length &&
    again.length === after.length
  ) {
    return after.map((member, index) => putBack(before[index], member, again[index]));
  }

  if (sameValue(after, again)) return after;
  if (before === undefined) return undefined;

  if (typeof before === 'string' && typeof after === 'string' && typeof again === 'string') {
    return addedAround(before, after, again) ? before : after;
  }

  if (Array.isArray(before) && Array.isArray(after) && Array.isArray(again)) {
    return addedAround(textOf(before), textOf(after), textOf(again)) ? before : after;
  }

  return after;
}

/** By own key: a payload may have a key `constructor` or `__proto__`. */
const own = (record: Record<string, unknown>, key: string): unknown => (Object.hasOwn(record, key) ? record[key] : undefined);

/**
 * Whether the changed payload shows `before` with the same addition around it on both runs; only then is a value taken.
 * `after` alone may hold it by chance, as a mask that contains what it masks. A masked value that equals the text its
 * mask adds looks the same on both runs and is taken; `after` shows that text too.
 */
function addedAround(before: string, after: string, again: string): boolean {
  const added = after.length - before.length;

  if (added < 1 || again.length - after.length !== added) return false;
  // How far both begin and end the same, at most `added`.
  let head = 0;
  let tail = 0;

  while (head < added && after[head] === again[head]) head++;
  while (tail < added && after[after.length - 1 - tail] === again[again.length - 1 - tail]) tail++;
  const first = added - tail;

  // The addition splits between `first` and `head`. A few tries from both ends: each reads the whole text, and hostile
  // text makes every one likely. A split further in is missed, and the value is stored as changed.
  for (let step = 0; step < 16 && first + step <= head; step++) {
    for (const at of [first + step, head - step]) {
      if (after.startsWith(before, at) && again.startsWith(after, at)) return true;
    }
  }

  return false;
}

/** A list as one text, so that its members are judged by the same rule. JSON text holds no raw line break, so no member matches in half. */
const textOf = (list: readonly unknown[]): string => `${list.map((member) => `\n${JSON.stringify(member)}`).join('')}\n`;
