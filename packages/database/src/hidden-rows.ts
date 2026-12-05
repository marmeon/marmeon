import { withCode } from '@marmeon/core/internal';
import { CamelCasePlugin, type CompiledQuery, type QueryExecutor, type QueryResult } from 'kysely';
import { hiddenOf, readsSecret } from './selections.ts';

const guarded = new WeakSet<object>();
const DERIVING = ['withPlugin', 'withPlugins', 'withPluginAtFront', 'withConnectionProvider', 'withoutPlugins'] as const;

/**
 * Makes the executor of a connection (and every executor derived from it by `withPlugin()`, a transaction or the like) refuse rows
 * that lost the protection of a value read with `secret()` after every plugin ran: a result plugin that rebuilds rows leaves the value
 * enumerable, or under another name. `CamelCasePlugin` always rebuilds rows, so a query it would run on is refused before it is sent.
 * See `docs/migrations.md#secret-columns`.
 */
export function guardHiddenRows<E extends QueryExecutor>(executor: E): E {
  if (guarded.has(executor)) return executor;
  guarded.add(executor);
  const self = executor as unknown as Record<string, (...args: unknown[]) => unknown>;
  const execute = executor.executeQuery;
  const stream = executor.stream;
  self.executeQuery = async function (this: QueryExecutor, ...args: unknown[]) {
    refuseRebuilding(this, args[0] as CompiledQuery);
    const result = (await (execute as (...a: unknown[]) => Promise<QueryResult<unknown>>).apply(this, args)) as QueryResult<unknown>;
    checkHidden(args[0] as CompiledQuery, result);
    return result;
  };
  self.stream = async function* (this: QueryExecutor, ...args: unknown[]) {
    refuseRebuilding(this, args[0] as CompiledQuery);
    for await (const result of (stream as (...a: unknown[]) => AsyncIterable<QueryResult<unknown>>).apply(this, args)) {
      checkHidden(args[0] as CompiledQuery, result);
      yield result;
    }
  };
  for (const method of DERIVING) {
    const derive = self[method]!;
    self[method] = function (this: QueryExecutor, ...args: unknown[]) {
      return guardHiddenRows(derive.apply(this, args) as QueryExecutor);
    };
  }
  return executor;
}

const WRITES = new Set(['InsertQueryNode', 'UpdateQueryNode', 'DeleteQueryNode', 'MergeQueryNode']);
const PLUGINS = 'a result plugin that rebuilds rows (such as CamelCasePlugin, or ParseJSONResultsPlugin with objectStrategy \'create\') cannot be combined with secret()';

/** Before the statement is sent: a `CamelCasePlugin` of the executor would rebuild the rows of a query that reads with `secret()`. */
function refuseRebuilding(executor: QueryExecutor, query: CompiledQuery): void {
  // An exact match: a subclass may override `transformResult`, so refusing it before sending could be wrong; the check on the rows catches it.
  if (!executor.plugins.some((plugin) => Object.getPrototypeOf(plugin) === CamelCasePlugin.prototype)) return;
  if (!readsSecret(query.query)) return;
  throw new Error(withCode('D10', `This query reads a value with secret(), and ${PLUGINS} — the query was not sent. Run it in a query without that plugin. See docs/migrations.md#secret-columns.`));
}

/** Every row of `result` carries each value `query` read with `secret()` (as `convert` found them) as a property that is not enumerable. */
function checkHidden(query: CompiledQuery, result: QueryResult<unknown>): void {
  const hidden = hiddenOf.get(query);
  if (hidden === undefined || hidden.length === 0) return;
  for (const alias of hidden) {
    for (const row of result.rows) {
      const kept = typeof row === 'object' && row !== null ? Object.getOwnPropertyDescriptor(row, alias) : undefined;
      if (kept !== undefined && !kept.enumerable) continue;
      const written = WRITES.has(query.query.kind) ? ' The write has run; connections.transaction() rolls it back when this error leaves the callback.' : '';
      throw new Error(
        withCode('D10', `The rows of this query lost the protection of the value read with secret() as "${alias}": a row does not carry that column as the hidden property the secret guard expected, so the rows were refused after the statement ran.${written} One cause is a result plugin that rebuilds rows (such as CamelCasePlugin, or ParseJSONResultsPlugin with objectStrategy 'create'), which cannot be combined with secret(): run the query without it. See docs/migrations.md#secret-columns.`),
      );
    }
  }
}
