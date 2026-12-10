import { sql, type Connection } from '@marmeon/database';

export type Plugin = Parameters<Connection<any>['withPlugin']>[0];

/**
 * `handle` with a plugin that holds the control flow of a unit once its savepoint is open (`wait` is awaited after the first savepoint of the queue):
 * Kysely calls `transformResult` after the connection is handed back, so the connection stays free and only the code that waits for the savepoint is held.
 */
export function gatedAfterSavepoint(handle: Connection<any>, wait: () => Promise<unknown>) {
  const savepoints = new WeakSet<object>();
  let seen = false;
  let reach!: () => void;
  const reached = new Promise<void>((resolve) => (reach = resolve));
  const plugin: Plugin = {
    transformQuery({ node, queryId }) {
      const raw = node as unknown as { kind: string; sqlFragments?: string[] };

      if (
        raw.kind === 'RawNode' &&
        (raw.sqlFragments ?? []).join('').trimStart().startsWith('savepoint ') &&
        JSON.stringify(node).includes('queue_savepoint_')
      )
        savepoints.add(queryId);

      return node;
    },
    async transformResult({ result, queryId }) {
      if (savepoints.has(queryId) && !seen) {
        seen = true;
        reach();
        await wait();
      }

      return result;
    },
  };

  return { handle: handle.withPlugin(plugin), reached };
}

/**
 * `handle` with a plugin that holds the control flow of a unit once the first statement that `matches` has run (`wait` is awaited after its result): for a unit
 * whose savepoint is sent by `Connections` and never reaches a plugin. Kysely calls `transformResult` after the connection is handed back, so the connection
 * stays free and only the code that waits for the statement is held.
 */
export function gatedAtStatement(handle: Connection<any>, matches: (text: string) => boolean, wait: () => Promise<unknown>) {
  let found: object | undefined;
  let seen = false;
  let reach!: () => void;
  const reached = new Promise<void>((resolve) => (reach = resolve));
  const plugin: Plugin = {
    transformQuery({ node, queryId }) {
      const raw = node as unknown as { kind: string; sqlFragments?: string[] };

      if (found === undefined && raw.kind === 'RawNode' && matches((raw.sqlFragments ?? []).join('').trimStart()))
        found = queryId;

      return node;
    },
    async transformResult({ result, queryId }) {
      if (found === queryId && !seen) {
        seen = true;
        reach();
        await wait();
      }

      return result;
    },
  };

  return { handle: handle.withPlugin(plugin), reached };
}

/** Sends `select 1` through `trx` `count` times, one after the other: work to count, not time to wait. */
export async function turns(trx: Connection<any>, count: number): Promise<void> {
  for (let turn = 0; turn < count; turn += 1) await sql`select 1`.execute(trx);
}
