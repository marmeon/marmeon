/** For the framework's own packages that write with a connection an app hands them, whichever query builder the app uses. */
import type { Kysely } from 'kysely';
import { Root, rootConnection } from './builder.ts';

/**
 * The connection behind what an app passes: the `Database` of `@marmeon/database/query`, a connection or a transaction. It is asked for
 * with every statement, as the `Database` itself does. `undefined` for anything else: the caller names what it takes.
 *
 * @internal
 */
export function handleOf(given: unknown): (() => Kysely<any>) | undefined {
  if (given instanceof Root && Root.is(given)) return rootConnection(given);

  return typeof (given as { getExecutor?: unknown } | null | undefined)?.getExecutor === 'function'
    ? () => given as Kysely<any>
    : undefined;
}
