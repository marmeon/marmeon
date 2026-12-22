import {
  PostgresDialect,
  PostgresQueryCompiler,
  type AggregateFunctionNode,
  type ExplainNode,
  type FunctionNode,
  type JSONOperatorChainNode,
  type JSONPathNode,
  type OperatorNode,
  type QueryCompiler,
  type CompiledQuery,
  type QueryId,
  type RawNode,
  type RootOperationNode,
  type UnaryOperationNode,
} from 'kysely';
import {
  COMMENT_STARTS,
  LINE_COMMENT_STARTS,
  LineCommentTracker,
  minusBeforeMinus,
  refuseExplainFormat,
  refuseFunctionName,
  refuseJsonOperator,
  refuseOperator,
} from './compiler-text.ts';
import { isoTimestamp } from './iso-timestamp.ts';

export interface PostgresOptions {
  url: string;
  /** The connection's name, for the message when `pg` is missing (default `default`, which `DB_DRIVER` configures). */
  name?: string;
  /** Largest number of pooled connections (default 10). */
  poolMax?: number;
  /** How long opening a connection, or waiting for a free one, may take before it fails (default: the URL's `connect_timeout`, else {@link CONNECT_TIMEOUT_MS}). */
  connectTimeoutMs?: number;
  /**
   * An idle pooled connection failed (the server restarted, an admin terminated it). Without a
   * listener, pg emits an unhandled 'error' event — which ends the Node process.
   */
  onIdleError?: (error: Error) => void;
  /**
   * A connection failed while it was in use: the server ended it between two statements, or its socket closed or broke without
   * a message from the server, which also rejects a running query. So does a message whose severity `lc_messages` translated.
   * Called at most once per connection.
   */
  onLentError?: (error: Error) => void;
}

/** How long a connection to Postgres may take to open: an unreachable host fails after it instead of hanging `migrate` and the readiness check. */
export const CONNECT_TIMEOUT_MS = 10_000;

const UTC_SESSION = '-c TimeZone=UTC';

/**
 * What `pg` is given for `url`. `pg` lets the URL's `options` replace the config's, so they are taken out of the URL and sent
 * as `options` with the UTC session after them. A bracketed IPv6 host goes to `pg` as the `host` parameter, because `pg`
 * would look the brackets up as part of a name. The connect timeout is `override`, else libpq's `connect_timeout` (seconds) of the
 * URL, else {@link CONNECT_TIMEOUT_MS}.
 */
export function postgresConnection(
  url: string,
  override?: number,
): { connectionString: string; options: string; connectionTimeoutMillis: number } {
  const parsed = URL.parse(url);

  if (parsed === null)
    return { connectionString: url, options: UTC_SESSION, connectionTimeoutMillis: override ?? CONNECT_TIMEOUT_MS };
  // The value was checked with the configuration: whole seconds, 0 for no limit.
  const seconds = parsed.searchParams.get('connect_timeout');
  const urlTimeout = seconds ? Number(seconds) * 1000 : undefined;
  const urlOptions = parsed.searchParams.get('options');
  let changed = false;

  if (urlOptions !== null) {
    parsed.searchParams.delete('options');
    changed = true;
  }

  if (parsed.hostname.startsWith('[') && !parsed.searchParams.has('host')) {
    parsed.searchParams.set('host', parsed.hostname.slice(1, -1));
    changed = true;
  }

  return {
    connectionString: changed ? parsed.href : url,
    options: [urlOptions?.trim(), UTC_SESSION].filter(Boolean).join(' '),
    connectionTimeoutMillis: override ?? urlTimeout ?? CONNECT_TIMEOUT_MS,
  };
}

// Postgres type OIDs whose default parsing differs from what SQLite returns.
const INT8 = 20;
const DATE = 1082;
const TIMESTAMP = 1114;
const TIMESTAMPTZ = 1184;

/**
 * Kysely's `PostgresDialect` on `pg` — an optional peer, imported on first use, so SQLite-only apps
 * do not need it installed. Values come back as the same JavaScript types as on SQLite:
 *
 * - `bigint`/`bigserial` → `number` (pg returns strings). IDs beyond 2^53 throw instead of rounding.
 * - `timestamp(tz)` → ISO-8601 string in UTC (`2026-10-01T12:00:00.000Z`), never a `Date`: inside a
 *   `jsonArrayFrom` relation Postgres returns text anyway, so a `Date` would only exist at the top level.
 * - `date` → `YYYY-MM-DD` as stored (pg would turn it into a local-midnight `Date`).
 *
 * The session runs in UTC, so timestamps without a time zone are read and written as UTC too.
 */
export function createPostgresDialect(options: PostgresOptions): PostgresDialect {
  return new (class extends PostgresDialect {
    override createQueryCompiler(): QueryCompiler {
      return new MarmeonPostgresCompiler();
    }
  })({
    pool: async () => {
      const pg = await importPg(undefined, options.name);
      const types = {
        getTypeParser: (oid: number, format?: 'text' | 'binary') => {
          if (oid === INT8) return parseInt8;
          if (oid === TIMESTAMPTZ || oid === TIMESTAMP) return toIsoTimestamp;
          if (oid === DATE) return (value: string) => value;

          return pg.types.getTypeParser(oid, format);
        },
      };
      const lent = new WeakSet<object>();
      const pool = new pg.Pool({
        ...postgresConnection(options.url, options.connectTimeoutMs),
        max: options.poolMax ?? 10,
        types,
        Client: sessionAwareClient(pg),
      });

      // pg-pool takes its listener off a client it lends, so a failure that no query takes is reported from here.
      pool.on('connect', (client) => {
        let reported = false;

        client.on('error', (error) => {
          // An idle client's failure is the pool's to report.
          if (reported || !lent.has(client)) return;
          reported = true;
          options.onLentError?.(error);
        });
      });
      pool.on('acquire', (client) => void lent.add(client));
      pool.on('release', (_error, client) => void lent.delete(client));

      // The pool replaces a broken idle connection by itself; it only needs to be told not to crash.
      pool.on('error', (error) => options.onIdleError?.(error));

      return pool;
    },
  });
}

/** SQLSTATEs the server sends as it ends a session. An app's `raise` or a parallel worker can carry one in a session that lives on. */
const SESSION_ENDING_STATES = new Set(['57P01', '57P02', '57P03', '57P05', '25P03', '25P04']);

/**
 * Whether the server ends the session with this error. `ERROR` leaves it alive, whatever the SQLSTATE. `undefined`: the
 * severity is one `lc_messages` translated and the SQLSTATE is listed, so only the connection can tell.
 */
function endsSession(error: unknown): boolean | undefined {
  const { severity, code } = (error ?? {}) as { severity?: unknown; code?: unknown };

  if (severity === 'ERROR') return false;
  if (severity === 'FATAL' || severity === 'PANIC') return true;

  return typeof code === 'string' && SESSION_ENDING_STATES.has(code) ? undefined : false;
}

/**
 * A session that lives answers an empty query, also in an aborted transaction, so asking costs one round trip and never the
 * transaction. One that ended rejects it or says nothing: the client is closed then, because a message before the socket closes
 * or a read timeout leaves it usable to pg. `end()` marks it at once, so the pool drops it at release. Its promise waits for the
 * server to close the socket, which may never happen, so nothing waits for it.
 */
async function probeSession(client: { end(): Promise<void> }, ask: () => Promise<unknown>): Promise<void> {
  await new Promise<void>((resolve) => {
    const settle = (answered: boolean) => {
      clearTimeout(timer);
      if (!answered) client.end().catch(() => {});
      resolve();
    };
    const timer = setTimeout(settle, CONNECT_TIMEOUT_MS, false);

    ask().then(
      () => settle(true),
      () => settle(false),
    );
  });
}

/**
 * The pool's client, which Kysely also builds on its own for a control query. One whose query failed because the server ends the
 * session still counts as usable until the socket closes, and the pool would lend it again. `end()` marks it at once.
 */
function sessionAwareClient(pg: Awaited<ReturnType<typeof importPg>>): (typeof pg)['Client'] {
  return class extends pg.Client {
    constructor(config?: ConstructorParameters<typeof pg.Client>[0]) {
      super(config);
      // Kysely cancels or kills an aborted query over a client no pool event reaches: without a listener, its socket dropping
      // ends the process. The failure reaches Kysely as the rejected control query. Only after the login, because before it
      // a listener would swallow errors that pg reports on the client alone.
      this.once('connect', () => this.on('error', () => {}));
    }

    // `super.query`, so that a patch of `pg.Client.prototype.query` applies.
    override query(...args: any[]): any {
      const result: unknown = (super.query as (...args: any[]) => unknown).apply(this, args);

      // Callbacks and submittables (a cursor) are not promises.
      if (!(result instanceof Promise)) return result;

      // Chained, not a detached `catch`: a rejection the caller leaves unhandled stays unhandled.
      return result.then(undefined, async (error: unknown) => {
        const ends = endsSession(error);

        if (ends) this.end().catch(() => {});
        else if (ends === undefined)
          await probeSession(this, async () => (super.query as (text: string) => Promise<unknown>).call(this, ''));
        throw error;
      });
    }
  };
}

/** Kysely's Postgres compiler, with the text Kysely writes as it is checked (`compiler-text.ts`). */
export class MarmeonPostgresCompiler extends PostgresQueryCompiler {
  readonly #lines = new LineCommentTracker(LINE_COMMENT_STARTS);

  override compileQuery(node: RootOperationNode, queryId: QueryId): CompiledQuery {
    this.#lines.reset();

    return super.compileQuery(node, queryId);
  }

  protected override append(str: string): void {
    this.#lines.write(str);
    super.append(str);
  }

  protected override visitRaw(node: RawNode): void {
    const start = this.#lines.length;

    super.visitRaw(node);
    if (this.#lines.commentSince(start)) this.append('\n');
  }

  protected override visitFunction(node: FunctionNode): void {
    refuseFunctionName(node.func);
    super.visitFunction(node);
  }

  protected override visitAggregateFunction(node: AggregateFunctionNode): void {
    refuseFunctionName(node.func);
    super.visitAggregateFunction(node);
  }

  protected override visitExplain(node: ExplainNode): void {
    if (node.format !== undefined) refuseExplainFormat(node.format);
    super.visitExplain(node);
  }

  protected override visitOperator(node: OperatorNode): void {
    refuseOperator(node.operator, COMMENT_STARTS);
    super.visitOperator(node);
  }

  protected override visitJSONOperatorChain(node: JSONOperatorChainNode): void {
    refuseJsonOperator(node.operator);
    super.visitJSONOperatorChain(node);
  }

  protected override visitJSONPath(node: JSONPathNode): void {
    refuseJsonOperator(node.inOperator);
    super.visitJSONPath(node);
  }

  protected override visitUnaryOperation(node: UnaryOperationNode): void {
    if (!minusBeforeMinus(node)) return super.visitUnaryOperation(node);
    this.visitNode(node.operator);
    this.append(' ');
    this.visitNode(node.operand);
  }
}

/** What to install for Postgres — an optional peer (SQLite needs nothing, `pg` is one of the drivers), with the tested major. */
export const PG_INSTALL = 'pnpm add pg@^8';

/**
 * Imports `pg`, or says how to install it — for `connection`: `DB_DRIVER=pgsql` for `default`, the connection's name for any
 * other. Other failures (a broken install) pass through. `load` is replaced in tests.
 */
export async function importPg(
  load: () => Promise<{ default: unknown }> = () => import('pg'),
  connection = 'default',
): Promise<(typeof import('pg'))['default']> {
  try {
    return (await load()).default as (typeof import('pg'))['default'];
  } catch (error) {
    const { code, message } = (error ?? {}) as { code?: unknown; message?: unknown };

    if (
      (code === 'ERR_MODULE_NOT_FOUND' || code === 'MODULE_NOT_FOUND') &&
      typeof message === 'string' &&
      /['"]pg['"]/.test(message)
    ) {
      const who = connection === 'default' ? 'DB_DRIVER=pgsql' : `The Postgres connection "${connection}"`;

      throw new Error(`${who} needs the "pg" package, which is not installed in this app: ${PG_INSTALL}`, { cause: error });
    }

    throw error;
  }
}

function parseInt8(value: string): number {
  const number = Number(value);

  if (!Number.isSafeInteger(number))
    throw new RangeError(`bigint value ${value} does not fit a JavaScript number; cast it to text in the query.`);

  return number;
}

/** `2026-10-01 12:00:00.123456+00` (UTC session) → `2026-10-01T12:00:00.123Z`. */
function toIsoTimestamp(value: string): string {
  return isoTimestamp(value);
}
