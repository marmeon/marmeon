/** What a Kysely plugin is handed for a statement — only the parts this module reads. */
interface PluginNode {
  kind: string;
  sqlFragments?: readonly string[];
}

/** A connection that takes a plugin, as `Connections.get()` answers. */
interface Pluggable<T> {
  withPlugin(plugin: unknown): T;
}

/** The statement as text to match on: a raw one by its fragments, a builder's by its kind (`insert`, `delete`, `select`, `update`). */
function describe(node: PluginNode): string {
  if (node.kind === 'RawNode') return (node.sqlFragments ?? []).join('?').trim().toLowerCase();

  return node.kind.replace(/QueryNode$/, '').toLowerCase();
}

/**
 * `db`, with `before` called for every statement it is about to send (it may throw: the database never sees the statement) and `after` once the
 * statement answered. Failures a test injects this way stay deterministic: no timing, no second connection.
 */
export function around<T extends Pluggable<T>>(
  db: T,
  hooks: { before?: (statement: string) => void; after?: (statement: string) => Promise<void> },
): T {
  const statements = new Map<unknown, string>();

  return db.withPlugin({
    transformQuery({ node, queryId }: { node: PluginNode; queryId: unknown }) {
      const statement = describe(node);

      statements.set(queryId, statement);
      hooks.before?.(statement);

      return node;
    },
    async transformResult({ result, queryId }: { result: unknown; queryId: unknown }) {
      const statement = statements.get(queryId);

      statements.delete(queryId);
      if (statement !== undefined) await hooks.after?.(statement);

      return result;
    },
  });
}

/** What InnoDB throws for a statement it picked as a deadlock victim. */
export const deadlock = () =>
  Object.assign(new Error('Deadlock found when trying to get lock; try restarting transaction'), {
    errno: 1213,
    sqlState: '40001',
  });
