import {
  ConfigError,
  defineConfig,
  env,
  type ConfigDefinition,
  type ConfigOf,
  type StandardSchemaV1,
  type InferOutput,
} from '@marmeon/core';
import { maskUrlPasswords, withCode } from '@marmeon/core/internal';
import { isIPv4, isIPv6 } from 'node:net';
import { domainToASCII } from 'node:url';
import { MYSQL2_OPTIONS, parseMysqlUrl } from './mysql.ts';
import { unknownDriver } from './supported-driver.ts';

/**
 * Where a connection points. `sqlite`: a file (relative to the app root) or `:memory:`. `pgsql`: a URL, the size of its
 * pool, and the size of the small pool its infrastructure (the cache, sessions — `connections.infrastructure()`)
 * opens on first use. `mysql`: the same, for a MySQL server. See `docs/database.md#configuration`.
 */
export type ConnectionOptions =
  | {
      readonly driver: 'sqlite';
      readonly database: string;
      readonly managed?: boolean;
      readonly queryRole?: string;
    }
  | {
      readonly driver: 'pgsql';
      readonly url: string;
      readonly poolMax?: number;
      readonly infrastructurePoolMax?: number;
      readonly managed?: boolean;
      readonly queryRole?: string;
    }
  | {
      readonly driver: 'mysql';
      readonly url: string;
      readonly poolMax?: number;
      readonly infrastructurePoolMax?: number;
      readonly managed?: boolean;
      readonly queryRole?: string;
    };

/**
 * A Postgres connection as a definition's `resolve` returns it: the server and the account in parts, or the whole address in
 * `url` — the same two ways as the default connection's variables. When `url` is set, the parts are not read. Without it, the
 * parts make the URL: `host` (default `127.0.0.1`), `port` (`5432`), `database` (required), `username` (`postgres`) and
 * `password` (none).
 */
export interface PostgresConnectionOptions {
  readonly driver: 'pgsql';
  readonly url?: string | undefined;
  readonly host?: string | undefined;
  readonly port?: number | undefined;
  readonly database?: string | undefined;
  readonly username?: string | undefined;
  readonly password?: string | undefined;
  /** The most connections of its pool (default 10). */
  readonly poolMax?: number | undefined;
  /** The most connections of its infrastructure's own pool (default 4). */
  readonly infrastructurePoolMax?: number | undefined;
  /** `false`: another tool manages this database, not Marmeon's migrations (default `true`). See {@link ConnectionDefinitionOptions}. */
  readonly managed?: boolean | undefined;
  /**
   * The role `marmeon db:query` must be signed in as; on any other it refuses. Unset: any role; an empty string fails the start.
   * The app's own queries do not use it. See docs/database.md#a-role-that-cannot-read-secret-columns.
   */
  readonly queryRole?: string | undefined;
}

/**
 * A MySQL connection as a definition's `resolve` returns it: the server and the account in parts, or the whole address in `url` — the
 * same two ways as {@link PostgresConnectionOptions}. When `url` is set, the parts are not read. Without it, the parts make the URL:
 * `host` (default `127.0.0.1`), `port` (`3306`), `database` (required), `username` (`root`) and `password` (none). MariaDB is not supported.
 * See `docs/database.md#mysql`.
 *
 * Resolving throws a `ConfigError` (the start fails) for a key that is none of these (`user`, `ssl` and `socketPath` are `mysql2`'s names, not
 * Marmeon's), for a `host` that is no host name, IP address or absolute socket path, for a URL `mysql2` could not open as Marmeon does
 * (another scheme, no host or database, a parameter Marmeon does not pass on, a wrong `ssl-mode`), for a connection with neither `url`
 * nor `database`, and for an empty `queryRole`. A message never quotes a URL or a password. A URL is checked by the same parser that
 * opens the connection; the files named by `ssl-ca`, `ssl-cert` and `ssl-key` are read at the first connection.
 */
export interface MysqlConnectionOptions {
  readonly driver: 'mysql';
  readonly url?: string | undefined;
  readonly host?: string | undefined;
  readonly port?: number | undefined;
  readonly database?: string | undefined;
  readonly username?: string | undefined;
  readonly password?: string | undefined;
  /** The most connections of its pool (default 10). */
  readonly poolMax?: number | undefined;
  /** The most connections of its infrastructure's own pool (default 4). */
  readonly infrastructurePoolMax?: number | undefined;
  /** `false`: another tool manages this database, not Marmeon's migrations (default `true`). See {@link ConnectionDefinitionOptions}. */
  readonly managed?: boolean | undefined;
  /**
   * Accepted, but without effect, as `marmeon db:query` does not run on MySQL yet.
   * See docs/database.md#a-role-that-cannot-read-secret-columns.
   */
  readonly queryRole?: string | undefined;
}

/**
 * What a connection's `resolve` returns: a SQLite file, or a Postgres or MySQL server in parts or as a URL ({@link PostgresConnectionOptions},
 * {@link MysqlConnectionOptions}).
 * `managed: false` says that another tool owns the database's tables: Marmeon takes no schema from migrations for it (no secret columns, no
 * soft deletes, no timestamps), `marmeon migrate` does not touch it, and its queries are not refused for pending migrations. The default is
 * `true`. See `docs/database.md#a-database-another-tool-manages`.
 */
export type ConnectionDefinitionOptions =
  | {
      readonly driver: 'sqlite';
      readonly database: string;
      readonly managed?: boolean | undefined;
      /**
       * SQLite has no roles, so `marmeon db:query` refuses a connection that sets this.
       * See docs/database.md#a-role-that-cannot-read-secret-columns.
       */
      readonly queryRole?: string | undefined;
    }
  | PostgresConnectionOptions
  | MysqlConnectionOptions;

/** Whether a server URL names a database: without one `pg` reads `PGDATABASE`, then the user name — a default shared between apps; MySQL would connect to none. */
function hasDatabaseName(url: string): boolean {
  try {
    return new URL(url).pathname.length > 1;
  } catch {
    return false;
  }
}

/** Whether the `connect_timeout` of a server URL, if it has one, is whole seconds that a timer can wait: 0 (no limit) to 2147483. */
function hasValidConnectTimeout(url: string): boolean {
  const value = URL.parse(url)?.searchParams.get('connect_timeout');

  return value == null || (/^\d+$/.test(value) && Number(value) <= 2_147_483);
}

/** The schemes a server URL of each driver may have. */
const URL_PROTOCOLS: Record<'pgsql' | 'mysql', readonly string[]> = { pgsql: ['postgres:', 'postgresql:'], mysql: ['mysql:'] };

/** Whether `url` has the scheme of `driver`'s servers and nothing else: a MySQL URL under `DB_DRIVER=pgsql` (or the reverse) would reach the other driver. */
function hasProtocolOf(driver: 'pgsql' | 'mysql', url: string): boolean {
  const protocol = URL.parse(url)?.protocol;

  return protocol !== undefined && URL_PROTOCOLS[driver].includes(protocol);
}

/**
 * The host as it goes into a URL, or `undefined` when `host` is none a connection's parts may name: a host name (letters, digits, `-` and `_`
 * in labels joined by dots, with one trailing dot allowed; a name with other characters in its ASCII form, `domainToASCII`, which must not
 * come out empty), an IPv4 address, an IPv6 literal (with brackets or without; the bare address is returned), or an absolute socket path.
 * Nothing else goes into a URL: a `?`, `#`, `@`, `/` or `:` in a host would change another part of it (the TLS mode, the socket, the user,
 * the port).
 */
function hostForUrl(host: string): string | undefined {
  if (host.startsWith('/'))
    return [...host].every((character) => character.charCodeAt(0) > 0x1f && character.charCodeAt(0) !== 0x7f) ? host : undefined;
  const bracketed = host.startsWith('[') && host.endsWith(']');
  const bare = bracketed ? host.slice(1, -1) : host;

  if (isIPv6(bare)) return bare.includes('%') ? undefined : bare;
  if (bracketed) return undefined;
  if (isIPv4(host)) return host;
  // Only a name outside ASCII is converted: `domainToASCII` also lowers the case of the others, and they stay as written.
  // The ASCII characters of it are checked as written first: `domainToASCII` reads a `#` or `?` as the end of the name and drops the rest.
  const outside = [...host].some((character) => character.charCodeAt(0) > 0x7f);

  if (outside && !/^[A-Za-z0-9_.\-\u0080-\u{10ffff}]+$/u.test(host)) return undefined;
  const ascii = outside ? domainToASCII(host) : host;

  return ascii !== '' && HOST_NAME.test(ascii) ? ascii : undefined;
}

const isHost = (host: string): boolean => hostForUrl(host) !== undefined;
const HOST_NAME =
  /^(?=.{1,254}$)[A-Za-z0-9_](?:[A-Za-z0-9_-]{0,61}[A-Za-z0-9_])?(?:\.[A-Za-z0-9_](?:[A-Za-z0-9_-]{0,61}[A-Za-z0-9_])?)*\.?$/;

/** What is wrong with a MySQL URL that opening a connection would refuse (the same parser), or `undefined`. */
function mysqlUrlProblem(url: string): string | undefined {
  try {
    parseMysqlUrl(url);

    return undefined;
  } catch (error) {
    return error instanceof TypeError ? error.message : 'it is not a URL';
  }
}

/** {@link parseMysqlUrl} for a definition: its refusal quotes no value, so the start may print it. */
function checkMysqlUrl(url: string): void {
  try {
    parseMysqlUrl(url);
  } catch (error) {
    if (error instanceof TypeError) throw new ConfigError(error.message);
    throw error;
  }
}

/** The names of the two server drivers in messages, and the defaults of their parts. */
const SERVERS = {
  pgsql: { label: 'Postgres', scheme: 'postgres', port: 5432, username: 'postgres' },
  mysql: { label: 'MySQL', scheme: 'mysql', port: 3306, username: 'root' },
} as const;

/** What a MySQL definition's `resolve` may return, and what to do instead for the keys people reach for. */
const MYSQL_KEYS: ReadonlySet<string> = new Set([
  'driver',
  'url',
  'host',
  'port',
  'database',
  'username',
  'password',
  'poolMax',
  'infrastructurePoolMax',
  'managed',
  'queryRole',
]);
const MYSQL_KEY_HINTS: Readonly<Record<string, string>> = {
  user: 'use username',
  ssl: "TLS is asked for in the url's ssl-mode",
  socketPath: 'use a host that is an absolute path, or socket in the url',
};

/** The URL a server's parts make, checked to say what the parts say and nothing more: a part never reaches into another. */
function urlOfParts(
  name: string,
  driver: 'pgsql' | 'mysql',
  options: PostgresConnectionOptions | MysqlConnectionOptions,
): string {
  const server = SERVERS[driver];
  const host = options.host ?? '127.0.0.1';
  const wire = hostForUrl(host);

  if (wire === undefined)
    throw new ConfigError(
      `The ${server.label} connection "${name}" has a host that is no host name, IP address or absolute socket path.`,
    );
  const port = options.port ?? server.port;

  if (!Number.isInteger(port) || port < 1 || port > 65_535)
    throw new ConfigError(`The ${server.label} connection "${name}" has a port that is not a whole number from 1 to 65535.`);
  const username = options.username ?? server.username;
  const password = options.password ?? '';
  const database = options.database!;
  // A socket directory (Postgres) or file (MySQL) travels as a parameter (the authority stays: it carries the account); an IPv6 address needs brackets.
  const socket = host.startsWith('/');
  const authority = socket ? 'localhost' : wire.includes(':') ? `[${wire}]` : wire;
  const url = new URL(`${server.scheme}://${authority}:${port}`);
  const parameter = driver === 'mysql' ? 'socket' : 'host';

  if (socket) url.searchParams.set(parameter, host);
  // Encoded here: the setters leave a `%` alone, and the drivers decode what they read, so `100%` or `%41` would arrive as another text.
  url.username = encodeURIComponent(username);
  url.password = encodeURIComponent(password);
  // Postgres: pg-connection-string reads the database with `decodeURI`, which leaves `%23` and `%3F` as they are, so only the `%` is encoded here; a `#` or `?` in the name is
  // then written as `%23` or `%3F` by the setter and read back as another name, which the check below refuses.
  url.pathname = driver === 'mysql' ? `/${encodeURIComponent(database)}` : `/${database.replaceAll('%', '%25')}`;
  // The URL read again says what the parts said: its host, port, account and database, and no fragment or parameter but the socket.
  const read = URL.parse(url.href);
  const keys = read === null ? [] : [...read.searchParams.keys()];
  const same =
    read !== null &&
    read.protocol === `${server.scheme}:` &&
    read.hash === '' &&
    read.port === String(port) &&
    (socket
      ? read.hostname === 'localhost' && keys.length === 1 && keys[0] === parameter && read.searchParams.get(parameter) === host
      : read.search === '' && (wire.includes(':') ? isIPv6(read.hostname.slice(1, -1)) : read.hostname === wire)) &&
    safeDecode(read.username) === username &&
    safeDecode(read.password) === password &&
    (driver === 'mysql' ? safeDecode(read.pathname) : safeDecodeUri(read.pathname)) === `/${database}`;

  if (!same)
    throw new ConfigError(
      `The ${server.label} connection "${name}" has parts (host, port, username, password or database) that do not make one url.`,
    );
  if (driver === 'mysql') checkMysqlUrl(url.href);

  return url.href;
}

/** The database as pg-connection-string (2.x) reads it from the path: `decodeURI`, not `decodeURIComponent`. */
function safeDecodeUri(text: string): string | undefined {
  try {
    return decodeURI(text);
  } catch {
    return undefined;
  }
}

function safeDecode(text: string): string | undefined {
  try {
    return decodeURIComponent(text);
  } catch {
    return undefined;
  }
}

/** `options` as the connections use them: a server's parts made into its URL, unless the URL is given. */
function connectionOptions(name: string, options: ConnectionDefinitionOptions): ConnectionOptions {
  // A JavaScript caller (or a cast) with another driver gets this refusal, not a Postgres connection.
  if (options.driver !== 'sqlite' && options.driver !== 'pgsql' && options.driver !== 'mysql') {
    // The driver may come from a variable, so it is not quoted.
    throw new ConfigError(
      withCode('D29', `The connection "${name}" names a driver that Marmeon does not know; use sqlite, pgsql or mysql.`),
    );
  }

  const { queryRole } = options;

  if (queryRole !== undefined && (typeof queryRole !== 'string' || queryRole === ''))
    throw new ConfigError(`The connection "${name}" has an empty or invalid queryRole: name the role, or leave it out.`);
  const managed = options.managed === false ? { managed: false } : {};
  const role = queryRole === undefined ? {} : { queryRole };

  if (options.driver === 'sqlite') return { driver: 'sqlite', database: options.database, ...managed, ...role };
  const { driver } = options;
  const server = SERVERS[driver];

  if (driver === 'mysql') {
    // A key Marmeon does not read is a setting that would silently not apply: `user`, `ssl`, `socketPath` are what `mysql2` calls them.
    for (const key of Object.keys(options)) {
      if (MYSQL_KEYS.has(key)) continue;
      const hint = Object.hasOwn(MYSQL_KEY_HINTS, key) ? MYSQL_KEY_HINTS[key] : undefined;
      // A key is quoted only when it is a known name: a `resolve` can make keys from the value of a variable.
      const named = hint !== undefined || MYSQL2_OPTIONS.includes(key);
      const advice = hint ?? (named ? undefined : `it takes ${[...MYSQL_KEYS].join(', ')}`);

      throw new ConfigError(
        `The MySQL connection "${name}" has an option${named ? ` ${JSON.stringify(key)}` : ''} that Marmeon does not read${advice === undefined ? '' : `; ${advice}`}.`,
      );
    }
  }

  const pools = {
    ...managed,
    ...role,
    ...(options.poolMax === undefined ? {} : { poolMax: options.poolMax }),
    ...(options.infrastructurePoolMax === undefined ? {} : { infrastructurePoolMax: options.infrastructurePoolMax }),
  };

  if (options.url !== undefined) {
    // Postgres keeps what it took before MySQL: any URL its client reads (libpq's `socket:/dir?db=x` form too), but the mix-up with a MySQL one.
    if (driver === 'mysql' ? !hasProtocolOf('mysql', options.url) : URL.parse(options.url)?.protocol === 'mysql:') {
      throw new ConfigError(
        `The ${server.label} connection "${name}" needs a ${URL_PROTOCOLS[driver].map((protocol) => `${protocol}//`).join(' or ')} url.`,
      );
    }

    if (!hasDatabaseName(options.url))
      throw new ConfigError(
        `The ${server.label} connection "${name}" needs a database: the name in its url's path, or database.`,
      );
    if (driver === 'pgsql' && !hasValidConnectTimeout(options.url))
      throw new ConfigError(
        `The Postgres connection "${name}" has a connect_timeout in its url that is not whole seconds from 0 to 2147483.`,
      );
    if (driver === 'mysql') checkMysqlUrl(options.url);

    return { driver, url: new URL(options.url).href, ...pools };
  }

  if (!options.database) throw new ConfigError(`The ${server.label} connection "${name}" needs a url or a database.`);

  return { driver, url: urlOfParts(name, driver, options), ...pools };
}

/** Connections of the infrastructure pool of a Postgres connection, unless it says otherwise. */
export const DEFAULT_INFRASTRUCTURE_POOL_MAX = 4;

/**
 * The default connection, from the environment: `DB_DRIVER` (`sqlite` by default, `pgsql` or `mysql`), the server and the account
 * in parts (`DB_HOST`, `DB_PORT`, `DB_DATABASE`, `DB_USERNAME`, `DB_PASSWORD`) or the whole address in `DB_URL`, which wins.
 * See `docs/database.md#configuration`.
 */
export const DatabaseConfig = defineConfig('database', {
  env: env({
    DB_DRIVER: env.in(['sqlite', 'pgsql', 'mysql']).default('sqlite'),
    DB_DATABASE: env.string().optional(),
    DB_URL: env
      .url({ protocols: ['postgres', 'postgresql', 'mysql'], message: 'Expected a postgres:// or mysql:// URL' })
      .optional(),
    DB_HOST: env.string().default('127.0.0.1'),
    /** Default 5432 for `pgsql`, 3306 for `mysql`. */
    DB_PORT: env.port().optional(),
    /** Default `postgres` for `pgsql`, `root` for `mysql`. */
    DB_USERNAME: env.string().optional(),
    DB_PASSWORD: env.string().default(''),
    /** Largest number of pooled connections of a server driver. */
    DB_POOL_MAX: env.integer().min(1).default(10),
    /** Postgres and MySQL: largest number of connections of the infrastructure's own pool (cache, rate limits, locks, sessions, uploads). */
    DB_INFRA_POOL_MAX: env.integer().min(1).default(DEFAULT_INFRASTRUCTURE_POOL_MAX),
    /** `false`: another tool manages the database, so Marmeon neither migrates it nor takes a schema from migrations for it. */
    DB_MANAGED: env.boolean().default(true),
    /** The role `marmeon db:query` must be signed in as; on any other it refuses. */
    DB_QUERY_ROLE: env.string().optional(),
  })
    .renamed('DB_CONNECTION', 'DB_DRIVER')
    .check(
      (e) => e.DB_DRIVER !== 'pgsql' || (e.DB_URL !== undefined ? hasDatabaseName(e.DB_URL) : e.DB_DATABASE !== undefined),
      "set DB_DATABASE, or DB_URL with the database's name in its path — apps on one Postgres server share their tables otherwise (docs/database.md#configuration)",
      'DB_DATABASE',
    )
    .check(
      (e) => e.DB_DRIVER !== 'mysql' || (e.DB_URL !== undefined ? hasDatabaseName(e.DB_URL) : e.DB_DATABASE !== undefined),
      "set DB_DATABASE, or DB_URL with the database's name in its path — a MySQL connection without one has no database to use (docs/database.md#mysql)",
      'DB_DATABASE',
    )
    .check(
      (e) => (e.DB_DRIVER !== 'pgsql' && e.DB_DRIVER !== 'mysql') || e.DB_URL !== undefined || e.DB_DATABASE !== ':memory:',
      "DB_DATABASE=:memory: is SQLite's — set DB_DATABASE (or DB_URL) to the server database's name; a starter's .env.test sets it (docs/installation.md#the-database)",
      'DB_DATABASE',
    )
    .check(
      (e) =>
        (e.DB_DRIVER !== 'pgsql' && e.DB_DRIVER !== 'mysql') || e.DB_URL === undefined || hasProtocolOf(e.DB_DRIVER, e.DB_URL),
      'DB_URL has the scheme of the other driver: DB_DRIVER=pgsql takes a postgres:// URL, DB_DRIVER=mysql a mysql:// URL (docs/database.md#configuration)',
      'DB_URL',
    )
    .check(
      (e) => e.DB_DRIVER !== 'mysql' || e.DB_URL === undefined || mysqlUrlProblem(e.DB_URL) === undefined,
      (e) => `DB_URL cannot be opened: ${mysqlUrlProblem(e.DB_URL!)} (docs/database.md#mysql)`,
      'DB_URL',
    )
    .check(
      (e) => e.DB_DRIVER !== 'pgsql' || e.DB_URL === undefined || hasValidConnectTimeout(e.DB_URL),
      'connect_timeout in DB_URL is whole seconds from 0 (no limit) to 2147483 (docs/database.md#configuration)',
      'DB_URL',
    )
    .check(
      (e) => (e.DB_DRIVER !== 'pgsql' && e.DB_DRIVER !== 'mysql') || e.DB_URL !== undefined || isHost(e.DB_HOST),
      "DB_HOST must be a host name, an IPv4 or IPv6 address, or an absolute socket path — nothing else goes into the connection's URL (docs/database.md#configuration)",
      'DB_HOST',
    ),
  resolve: (e): { default: ConnectionOptions } => {
    if (e.DB_DRIVER === 'sqlite')
      return {
        default: connectionOptions('default', {
          driver: 'sqlite',
          database: e.DB_DATABASE ?? 'storage/database.sqlite',
          managed: e.DB_MANAGED,
          queryRole: e.DB_QUERY_ROLE,
        }),
      };

    return {
      default: connectionOptions('default', {
        driver: e.DB_DRIVER,
        url: e.DB_URL,
        host: e.DB_HOST,
        port: e.DB_PORT,
        database: e.DB_DATABASE,
        username: e.DB_USERNAME,
        password: e.DB_PASSWORD,
        poolMax: e.DB_POOL_MAX,
        infrastructurePoolMax: e.DB_INFRA_POOL_MAX,
        managed: e.DB_MANAGED,
        queryRole: e.DB_QUERY_ROLE,
      }),
    };
  },
});
export type DatabaseConfig = ConfigOf<typeof DatabaseConfig>;

/** A named connection besides the default: a config definition that knows its name. */
export interface ConnectionDefinition extends ConfigDefinition<ConnectionOptions> {
  readonly connection: string;
}

/**
 * Another connection, e.g. a reporting database: list it in the app's (or a module's) `config` and get it with
 * `connections.get(name)`. A Postgres or a MySQL connection takes the server and the account in parts or one URL
 * ({@link PostgresConnectionOptions}, {@link MysqlConnectionOptions}) — the URL wins when both are given. See `docs/database.md#more-connections`.
 */
export function defineConnection<const Schema extends StandardSchemaV1>(
  name: string,
  definition: { env: Schema; resolve: (env: InferOutput<Schema>) => ConnectionDefinitionOptions },
): ConnectionDefinition {
  if (name === 'default') throw new TypeError('"default" is the connection from DB_DRIVER; give this one another name.');

  return Object.freeze({
    ...defineConfig(`database.${name}`, {
      env: definition.env,
      resolve: (e: InferOutput<Schema>) => connectionOptions(name, definition.resolve(e)),
    }),
    connection: name,
  });
}

export function isConnectionDefinition(value: unknown): value is ConnectionDefinition {
  return typeof (value as Partial<ConnectionDefinition> | undefined)?.connection === 'string';
}

/** Whether a URL names a server: a host, or the libpq socket form `scheme:///db?host=/var/run/…` (no host, a `host` parameter that is a directory). */
function hasServer(url: URL): boolean {
  return url.host !== '' || (url.href.startsWith(`${url.protocol}///`) && (url.searchParams.get('host') ?? '').startsWith('/'));
}

/** Whether the decoded path holds no `@` or `:`, where userinfo would hide (`%40`, `%3A`); a path that does not decode does not count. */
function cleanPath(url: URL): boolean {
  try {
    return !/[@:]/.test(decodeURIComponent(url.pathname));
  } catch {
    return false;
  }
}

/** The query parameters of a URL that `describeConnection` keeps, per driver: where the server is and how it is reached, never a password or a key path. */
const SHOWN_PARAMETERS: Record<'pgsql' | 'mysql', ReadonlySet<string>> = {
  pgsql: new Set(['host', 'port', 'sslmode', 'application_name']),
  mysql: new Set(['ssl-mode', 'socket']),
};

/** For messages and `db:show`: where a connection points — host, port and database, the user, the password masked, of the query string only `host`, `port`, `sslmode` and `application_name` (MySQL: `ssl-mode` and `socket`). */
export function describeConnection(options: ConnectionOptions): string {
  switch (options.driver) {
    case 'sqlite':
      return `sqlite ${options.database}`;
    case 'pgsql':
    case 'mysql':
      return describeUrl(options.driver, options.url);
    default:
      return unknownDriver(options);
  }
}

/**
 * The URL of a server-based connection for `describeConnection`, the password masked. A URL that cannot be taken apart safely (a raw `?` or
 * `#` in the password, any raw `@` after the first `?` or `#`: in a query value it must be written `%40`) is only described as `<driver> (invalid URL)`: it still connects.
 */
function describeUrl(driver: 'pgsql' | 'mysql', address: string): string {
  // A password with a raw `/` can leave no URL at all; the text is not quoted then (the parser's error carries it).
  const url = URL.parse(address);

  // Only a URL with an authority and the driver's own scheme is taken apart: `postgres:app:pw@h/db` is an opaque path with no host that
  // masking would not see into, and a DSN such as `user:pw@tcp(h)/db` parses as a scheme of its own.
  if (url === null || !hasServer(url) || !URL_PROTOCOLS[driver].includes(url.protocol)) return `${driver} (invalid URL)`;
  // A raw `?` or `#` in the password ends the authority early (`mysql://app:12?socket=secret/part@db/app`): `app` is the host, `12` the port, and
  // the rest of the password is a query string whose kept parameters would show it. The userinfo may have an `@` of its own (`app:foo@bar:12?socket=secret@db/app`
  // is the password `foo@bar:12?socket=secret`), so any raw `@` after the first `?` or `#` makes the URL only describable as invalid.
  const cut = address.search(/[?#]/);

  if (cut !== -1 && address.slice(cut).includes('@')) return `${driver} (invalid URL)`;
  if (url.password) url.password = '***';
  // The query string may carry the password again (`?password=…`) or a key path: only the parameters that say where the
  // server is stay (a socket connection is `?host=/var/run/postgresql`).
  for (const name of [...url.searchParams.keys()]) if (!SHOWN_PARAMETERS[driver].has(name)) url.searchParams.delete(name);
  url.hash = '';
  // A password with a raw `/` or `@` ends the userinfo early: what the parser took for the path still holds a rest of it.
  const masked = maskUrlPasswords(url.href);
  // What is left after masking must be a path with no userinfo in it: a password hidden in the path (`/x%3Apw%40h`) is not masked.
  const again = URL.parse(masked);

  if (again === null || !cleanPath(again)) return `${driver} (invalid URL)`;

  return `${driver} ${masked}`;
}
