import type { QueryExecutor } from 'kysely';
import { describe, expect, it } from 'vitest';
import { guardHandle, refuseAfterEnd } from './handle-guard.ts';

const methods = [
  'provideConnection',
  'executeQuery',
  'stream',
  'withConnectionProvider',
  'withPlugin',
  'withPlugins',
  'withPluginAtFront',
  'withoutPlugins',
];
/** A handle whose executor has every method the guard needs, except `missing`. */
const handle = (missing?: string) => {
  const executor = Object.fromEntries(methods.filter((name) => name !== missing).map((name) => [name, () => executor]));

  return { getExecutor: () => executor as unknown as QueryExecutor };
};
const forever = new Promise<void>(() => {});

describe('the guard of a callback’s handle', () => {
  it('refuses a handle that no wrapped execute() guarded: its end could not be told', () => {
    expect(() => refuseAfterEnd(handle(), () => undefined)).toThrow('was not begun by the copy of Kysely');
  });

  it.each(methods)('refuses an executor without %s()', (method) => {
    expect(() => guardHandle(handle(method), forever, () => false)).toThrow(
      `The query executor of this Kysely has no ${method}()`,
    );
  });

  it('takes an executor with all of them', () => {
    const guarded = handle();

    guardHandle(guarded, forever, () => false);
    expect(() => refuseAfterEnd(guarded, () => undefined)).not.toThrow();
  });
});
