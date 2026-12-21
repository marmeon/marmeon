import { outsideTransaction } from '@marmeon/core';
import { sql, type Connection } from '@marmeon/database';

export type Plugin = Parameters<Connection<any>['withPlugin']>[0];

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

/** The text a statement starts with when it is the first of a unit's work: a batch or flow created, a result settled, a chunk added, pruned or cancelled. */
const UNIT_START = [
  'select id from job_batches',
  'insert into jobs',
  'delete from jobs',
  'select options from job_batches',
  'update job_batches set id = id',
];

/** Whether the raw text of a statement is the first one of a unit's work (see {@link gatedAtUnitStart}). */
export const startsUnit = (text: string): boolean => UNIT_START.some((prefix) => text.startsWith(prefix));

/**
 * `handle` with a plugin that holds the control flow of a unit once its work has started (`wait` is awaited after the result of the first statement of the work
 * through `handle`): the unit's savepoint is set by the database connection and never reaches a plugin. Kysely calls `transformResult` after the connection
 * is handed back, so the connection stays free and only the code that waits for the statement is held.
 */
export function gatedAtUnitStart(handle: Connection<any>, wait: () => Promise<unknown>) {
  return gatedAtStatement(handle, startsUnit, wait);
}

/**
 * Sends `select 1` through `trx` `count` times, one after the other: work to count, not time to wait. It leaves the call chain of the transaction, so the
 * statements are no part of what the driver refuses beside a nested transaction() that runs.
 */
export function turns(trx: Connection<any>, count: number): Promise<void> {
  return outsideTransaction(async () => {
    for (let turn = 0; turn < count; turn += 1) await sql`select 1`.execute(trx);
  });
}
