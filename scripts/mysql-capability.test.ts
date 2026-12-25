import { existsSync, globSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  Application,
  ConfigError,
  createApplication,
  defineConfig,
  env,
  Logger,
  Redactor,
  resolveConfig,
  type Resolver,
} from '@marmeon/core';
import { describe, expect, it } from 'vitest';
import { DATABASE_STORE_DRIVERS } from '../packages/cache/src/stores/database.ts';
import { DbQueryCommand } from '../packages/database/src/commands/db-query.ts';
import { DatabaseConfig, defineConnection } from '../packages/database/src/config.ts';
import { Connections } from '../packages/database/src/connections.ts';
import type { Migrator } from '../packages/database/src/migrations/migrator.ts';
import { DatabaseServiceProvider } from '../packages/database/src/provider.ts';
import { MYSQL_QUERY_REFUSAL, readOnlyQuery } from '../packages/database/src/read-only-query.ts';
import { UnsupportedDriverError } from '../packages/database/src/supported-driver.ts';
import { AUTH_STORE_DRIVERS } from '../packages/auth/src/store-drivers.ts';
import { DATABASE_LIVE_DRIVERS } from '../packages/live/src/database.ts';
import { NOTIFICATION_STORE_DRIVERS } from '../packages/notifications/src/store.ts';
import { DATABASE_QUEUE_DRIVERS } from '../packages/queue/src/drivers/database.ts';
import type { SearchDriverContext } from '../packages/search/src/driver.ts';
import { databaseDriver } from '../packages/search/src/drivers/database/index.ts';
import { SearchSetupError } from '../packages/search/src/errors.ts';
import { DATABASE_SESSION_DRIVERS } from '../packages/session/src/stores/database.ts';
import { UPLOAD_DRIVERS } from '../packages/storage/src/uploads/service.ts';
import { serviceFiles } from './test/services.ts';
import { tempDir } from './test/temp-dir.js';

// The capability matrix: which package runs on which database driver, and the tests that prove it on MySQL. Each package keeps its driver
// list in one constant next to its store. This file reads those constants, and scans the source of every package for lists of drivers,
// `requireDriver` calls and the sites that write the codes D29 and Q9 (`new UnsupportedDriverError(`, `withCode('D29'`, a `[marmeon:D29]` text,
// `code: 'Q9'`), so none can appear, change or go away without an edit here. A refusal behind a helper (search's `setup()`) counts at the
// helper's one site; its callers are pinned by behavioural tests (here and in the search package), not by the count.
// The needle is written in pieces: the selection of services reads test files, and a file that names the variable would be left
// out of plain `pnpm test` and run in its service projects only.
const MYSQL_VARIABLE = ['MARMEON_TEST', 'MYSQL_URL'].join('_');
const root = join(import.meta.dirname, '..');
const text = (path: string) => readFileSync(join(root, path), 'utf8');
const ALL = ['sqlite', 'pgsql', 'mysql'];

// A lexer for what the scans need: it keeps strings, identifiers and punctuation, and drops comments; regular expressions and the
// parts of template literals are read as what they are, so a quote inside a comment or a pattern cannot hide or invent a token.
interface Token {
  readonly kind: 'id' | 'str' | 'tpl' | 're' | 'num' | 'p';
  readonly text: string;
}
const REGEX_AFTER = new Set([
  'return',
  'typeof',
  'case',
  'in',
  'of',
  'delete',
  'void',
  'throw',
  'new',
  'else',
  'do',
  'yield',
  'await',
]);

function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  const braces: ('{' | '${')[] = [];
  let i = 0;
  const regexAllowed = () => {
    const last = tokens.at(-1);

    if (last === undefined) return true;
    if (last.kind === 'id') return REGEX_AFTER.has(last.text);
    if (last.kind === 'p' && last.text === ')') {
      // `if (x) /re/.test(y)`: a regular expression after the parentheses of if, while, for or with.
      let depth = 0;

      for (let k = tokens.length - 1; k >= 0; k--) {
        if (tokens[k]!.kind !== 'p') continue;
        if (tokens[k]!.text === ')') depth++;
        if (tokens[k]!.text === '(' && --depth === 0) return ['if', 'while', 'for', 'with'].includes(tokens[k - 1]?.text ?? '');
      }

      return false;
    }

    // `value! / 2`: a non-null assertion after a name or a closing bracket is no operator.
    if (
      last.kind === 'p' &&
      last.text === '!' &&
      ((tokens.at(-2)?.kind === 'id' && !REGEX_AFTER.has(tokens.at(-2)!.text)) || [')', ']'].includes(tokens.at(-2)?.text ?? ''))
    )
      return false;
    if (last.kind === 'p') return !(last.text === ']' || last.text === '}');

    return false;
  };
  const template = () => {
    let j = i;

    while (j < source.length && source[j] !== '`') {
      if (source[j] === '\\') {
        j += 2;
        continue;
      }

      if (source[j] === '$' && source[j + 1] === '{') {
        tokens.push({ kind: 'tpl', text: source.slice(i, j) }, { kind: 'p', text: '${' });
        braces.push('${');
        i = j + 2;

        return;
      }

      j++;
    }

    tokens.push({ kind: 'tpl', text: source.slice(i, j) });
    i = j + 1;
  };

  while (i < source.length) {
    const c = source[i]!;
    const next = source[i + 1];

    if (/\s/.test(c)) {
      i++;
    } else if (c === '/' && next === '/') {
      while (i < source.length && source[i] !== '\n') i++;
    } else if (c === '/' && next === '*') {
      const end = source.indexOf('*/', i + 2);

      i = end === -1 ? source.length : end + 2;
    } else if (c === "'" || c === '"') {
      let j = i + 1;

      while (j < source.length && source[j] !== c) {
        if (source[j] === '\n') throw new Error(`the scan found a string that runs over a line end: ${source.slice(i, i + 40)}`);
        j += source[j] === '\\' ? 2 : 1;
      }

      tokens.push({ kind: 'str', text: source.slice(i + 1, j) });
      i = j + 1;
    } else if (c === '`') {
      i++;
      template();
    } else if (c === '/' && regexAllowed()) {
      let j = i + 1;
      let inClass = false;

      while (j < source.length && (source[j] !== '/' || inClass)) {
        if (source[j] === '\\') j++;
        else if (source[j] === '[') inClass = true;
        else if (source[j] === ']') inClass = false;
        j++;
      }

      j++;
      while (/[a-z]/.test(source[j] ?? '')) j++;
      tokens.push({ kind: 're', text: source.slice(i, j) });
      i = j;
    } else if (/[A-Za-z_$#]/.test(c)) {
      let j = i + 1;

      while (/[\w$]/.test(source[j] ?? '')) j++;
      tokens.push({ kind: 'id', text: source.slice(i, j) });
      i = j;
    } else if (/\d/.test(c)) {
      let j = i + 1;

      while (/[\w.]/.test(source[j] ?? '')) j++;
      tokens.push({ kind: 'num', text: source.slice(i, j) });
      i = j;
    } else {
      if (c === '{') braces.push('{');
      if (c === '}' && braces.pop() === '${') {
        tokens.push({ kind: 'p', text: '}' });
        i++;
        template();
        continue;
      }

      tokens.push({ kind: 'p', text: c });
      i++;
    }
  }

  return tokens;
}

const CLOSER: Record<string, string> = { '(': ')', '[': ']', '{': '}', '${': '}' };

/** The index of the token that closes the bracket at `open`, or -1 when the brackets do not balance. */
function closing(tokens: readonly Token[], open: number): number {
  const stack: string[] = [];

  for (let k = open; k < tokens.length; k++) {
    const token = tokens[k]!;

    if (token.kind !== 'p') continue;
    if (token.text in CLOSER) stack.push(CLOSER[token.text]!);
    else if (token.text === ')' || token.text === ']' || token.text === '}') {
      if (stack.pop() !== token.text) return -1;
      if (stack.length === 0) return k;
    }
  }

  return -1;
}

const spelled = (token: Token) => (token.kind === 'str' ? `'${token.text}'` : token.text);
const isDriverWord = (token: Token) => (token.kind === 'str' || token.kind === 'tpl') && ALL.includes(token.text);

interface Scan {
  /** The second argument of every `requireDriver(` call, in source order. */
  readonly calls: string[];
  /** Every other mention of the name `requireDriver`: an import, a type, a destructuring, the definition. A rename (`as`) is a mention nobody expects. */
  readonly mentions: string[];
  /** Every array literal with two or more of the drivers as its own elements (a `new Set([...])` holds one), as written. */
  readonly lists: string[];
  /** The sites of `new UnsupportedDriverError(`, and of the codes: `withCode('D29'`, a `[marmeon:D29]` text, `code: 'D29'` (and Q9). */
  readonly refusals: { readonly unsupported: number; readonly d29: number; readonly q9: number };
  /** Every identifier and string, for the reach check. */
  readonly words: readonly string[];
}

function scan(source: string): Scan {
  const tokens = tokenize(source);
  const found: Scan = {
    calls: [],
    mentions: [],
    lists: [],
    refusals: { unsupported: 0, d29: 0, q9: 0 },
    words: tokens.filter((t) => t.kind === 'id' || t.kind === 'str').map((t) => t.text),
  };
  const refusals = found.refusals as { unsupported: number; d29: number; q9: number };

  tokens.forEach((token, k) => {
    const before = tokens[k - 1];
    const after = tokens[k + 1];

    if (token.kind === 'id' && token.text === 'requireDriver') {
      if (after?.text === '(') {
        const end = closing(tokens, k + 1);
        const args: Token[][] = [[]];
        let depth = 0;

        for (let m = k + 2; m < end; m++) {
          const part = tokens[m]!;

          if (part.kind === 'p' && part.text in CLOSER) depth++;
          if (part.kind === 'p' && (part.text === ')' || part.text === ']' || part.text === '}')) depth--;
          if (part.kind === 'p' && part.text === ',' && depth === 0) args.push([]);
          else args.at(-1)!.push(part);
        }

        found.calls.push((args[1] ?? []).map(spelled).join(' '));
      } else {
        found.mentions.push(before?.text === 'function' ? 'definition' : after?.text === 'as' ? 'renamed' : 'name');
      }
    }

    if (token.kind === 'id' && token.text === 'UnsupportedDriverError' && before?.text === 'new') refusals.unsupported++;
    const code =
      token.kind === 'id' && token.text === 'withCode' && after?.text === '(' && tokens[k + 2]?.kind === 'str'
        ? tokens[k + 2]!.text
        : token.kind === 'id' && token.text === 'code' && after?.text === ':' && tokens[k + 2]?.kind === 'str'
          ? tokens[k + 2]!.text
          : (token.kind === 'str' || token.kind === 'tpl') && /\[marmeon:(?:D29|Q9)\]/.test(token.text)
            ? /\[marmeon:(D29|Q9)\]/.exec(token.text)![1]
            : undefined;

    if (code === 'D29') refusals.d29++;
    if (code === 'Q9') refusals.q9++;
    if (token.kind === 'str' && token.text === 'requireDriver') found.mentions.push('string');
    if (token.kind === 'p' && token.text === '[') {
      const end = closing(tokens, k);

      if (end === -1) {
        found.lists.push('unbalanced');

        return;
      }

      const own: Token[] = [];

      for (let m = k + 1; m < end; m++) {
        const part = tokens[m]!;

        if (part.kind === 'p' && part.text in CLOSER) m = closing(tokens, m);
        else own.push(part);
      }

      if (new Set(own.filter(isDriverWord).map((part) => part.text)).size >= 2)
        found.lists.push(`[${own.map(spelled).join(' ')}]`);
    }
  });

  return found;
}

/** Source of the packages, without tests, fixtures, type tests and helpers of tests. */
const SOURCES = globSync('packages/*/src/**/*.ts', { cwd: root, exclude: (name) => name === 'node_modules' || name === 'dist' })
  .filter((path) => !/\.(?:test|type-test)\.ts$/.test(path) && !/\/(?:__fixtures__|test-helpers)\//.test(path))
  .sort();
const scans = new Map(SOURCES.map((path) => [path, scan(text(path))]));
const where = <T>(pick: (found: Scan) => T, keep: (value: T) => boolean) =>
  Object.fromEntries([...scans].map(([path, found]) => [path, pick(found)] as const).filter(([, value]) => keep(value)));

interface Feature {
  /** The constant the feature's `requireDriver` calls check against. */
  readonly constant: string;
  readonly declaredIn: string;
  /** The value the package exports: the same list the source declares. */
  readonly drivers: readonly string[];
  /** Tests that run the feature's store on a MySQL server, through what the provider makes where an app builds it. */
  readonly store: readonly string[];
  /** Tests that run the stub migration up and down on MySQL. */
  readonly migration: readonly string[];
  /** The source that calls `requireMysqlTables`, and the test that holds its golden shape against the server; none for a package that checks columns only. */
  readonly shape?: { readonly source: string; readonly test: string };
  /** The source that calls `requireMysqlStoreTables` for tables the app owns, and the test that holds its refusals against the server. */
  readonly storeTables?: { readonly source: string; readonly test: string };
  /** The docs page and the anchor of the heading whose section holds the paragraph on MySQL. */
  readonly docs: { readonly page: string; readonly anchor: string };
}

const FEATURES: Readonly<Record<string, Feature>> = {
  cache: {
    constant: 'DATABASE_STORE_DRIVERS',
    declaredIn: 'packages/cache/src/stores/database.ts',
    drivers: DATABASE_STORE_DRIVERS,
    store: [
      'packages/cache/src/provider-mysql.test.ts',
      'packages/cache/src/stores/stores.test.ts',
      'packages/cache/src/stores/mysql.test.ts',
      'packages/cache/src/stores/atomic.test.ts',
    ],
    migration: ['packages/cache/src/stores/mysql.test.ts'],
    shape: { source: 'packages/cache/src/stores/database.ts', test: 'packages/cache/src/stores/mysql-shape.test.ts' },
    docs: { page: 'docs/cache.md', anchor: 'mysql' },
  },
  session: {
    constant: 'DATABASE_SESSION_DRIVERS',
    declaredIn: 'packages/session/src/stores/database.ts',
    drivers: DATABASE_SESSION_DRIVERS,
    store: [
      'packages/session/src/provider-mysql.test.ts',
      'packages/session/src/stores/stores.test.ts',
      'packages/session/src/stores/mysql.test.ts',
      'packages/session/src/stores/processes.test.ts',
    ],
    migration: ['packages/session/src/stores/mysql.test.ts'],
    shape: { source: 'packages/session/src/stores/database.ts', test: 'packages/session/src/stores/mysql-shape.test.ts' },
    docs: { page: 'docs/session.md', anchor: 'the-database-driver' },
  },
  queue: {
    constant: 'DATABASE_QUEUE_DRIVERS',
    declaredIn: 'packages/queue/src/drivers/database.ts',
    drivers: DATABASE_QUEUE_DRIVERS,
    store: [
      'packages/queue/src/provider-mysql.test.ts',
      'packages/queue/src/drivers/mysql.test.ts',
      'packages/queue/src/drivers/drivers.test.ts',
      'packages/queue/src/batches.test.ts',
      'packages/queue/src/flows.test.ts',
      'packages/queue/src/results.test.ts',
      'packages/queue/src/heartbeat-mysql.test.ts',
    ],
    migration: ['packages/queue/src/drivers/mysql.test.ts'],
    shape: { source: 'packages/queue/src/drivers/database.ts', test: 'packages/queue/src/drivers/mysql.test.ts' },
    docs: { page: 'docs/queues.md', anchor: 'mysql' },
  },
  live: {
    constant: 'DATABASE_LIVE_DRIVERS',
    declaredIn: 'packages/live/src/database.ts',
    drivers: DATABASE_LIVE_DRIVERS,
    store: [
      'packages/live/src/provider-mysql.test.ts',
      'packages/live/src/database.test.ts',
      'packages/live/src/database-provider.test.ts',
    ],
    migration: ['packages/live/src/database.test.ts'],
    shape: { source: 'packages/live/src/table-check.ts', test: 'packages/live/src/database.test.ts' },
    docs: { page: 'docs/realtime.md', anchor: 'mysql' },
  },
  auth: {
    constant: 'AUTH_STORE_DRIVERS',
    declaredIn: 'packages/auth/src/store-drivers.ts',
    drivers: AUTH_STORE_DRIVERS,
    store: [
      'packages/auth/src/mysql-stores.test.ts',
      'packages/auth/src/mysql-claims.test.ts',
      'packages/auth/src/sign-ins.test.ts',
      'packages/auth/src/tokens.test.ts',
    ],
    migration: ['packages/auth/src/mysql-migrations.test.ts', 'packages/auth/src/kit-migrations.test.ts'],
    storeTables: { source: 'packages/auth/src/store-drivers.ts', test: 'packages/auth/src/mysql-tables.test.ts' },
    docs: { page: 'docs/authentication.md', anchor: 'mysql' },
  },
  notifications: {
    constant: 'NOTIFICATION_STORE_DRIVERS',
    declaredIn: 'packages/notifications/src/store.ts',
    drivers: NOTIFICATION_STORE_DRIVERS,
    // `notifications.test.ts` builds the app with the provider on a MySQL `Connections` (the fixture hands the container a real one), so the store is the provider's.
    store: ['packages/notifications/src/notifications.test.ts', 'packages/notifications/src/notifications-mysql.test.ts'],
    migration: ['packages/notifications/src/notifications-mysql.test.ts'],
    shape: { source: 'packages/notifications/src/store.ts', test: 'packages/notifications/src/notifications-mysql.test.ts' },
    docs: { page: 'docs/notifications.md', anchor: 'mysql' },
  },
  uploads: {
    constant: 'UPLOAD_DRIVERS',
    declaredIn: 'packages/storage/src/uploads/service.ts',
    drivers: UPLOAD_DRIVERS,
    store: [
      'packages/storage/src/uploads-provider-mysql.test.ts',
      'packages/storage/src/uploads-store.test.ts',
      'packages/storage/src/uploads-mysql.test.ts',
      'packages/storage/src/uploads-prune.test.ts',
    ],
    migration: ['packages/storage/src/uploads-mysql.test.ts'],
    shape: { source: 'packages/storage/src/uploads/service.ts', test: 'packages/storage/src/uploads-mysql.test.ts' },
    docs: { page: 'docs/storage.md', anchor: 'mysql' },
  },
};

/** What a package does without a list of drivers of its own, and the tests that run it on MySQL. */
const WITHOUT_LIST: Readonly<
  Record<
    string,
    {
      readonly why: string;
      readonly proofs: readonly string[];
      readonly docs: { readonly page: string; readonly anchor: string };
    }
  >
> = {
  'social accounts (oauth)': {
    why: 'a repository on the connection; no SQL of its own per driver',
    proofs: [
      'packages/oauth/src/accounts/store.test.ts',
      'packages/oauth/src/accounts/stub-migration.test.ts',
      'packages/oauth/src/accounts/social-accounts.test.ts',
      'packages/oauth/src/accounts/mysql-tables.test.ts',
    ],
    docs: { page: 'docs/oauth.md', anchor: 'mysql' },
  },
  'search rebuild (search)': {
    why: 'the rebuild runs on the default connection; only the `database` search driver refuses MySQL',
    proofs: ['packages/search/src/rebuild-mysql.test.ts'],
    docs: { page: 'docs/full-text-search.md', anchor: 'mysql' },
  },
  'test databases (testing)': {
    why: 'TEST_DATABASE_DRIVERS is private to the package, so the scan below reads it',
    proofs: ['packages/testing/src/database-mysql.test.ts'],
    docs: { page: 'docs/database-testing.md', anchor: 'how-the-database-is-reset' },
  },
};

const slug = (heading: string) =>
  heading
    .toLowerCase()
    .replace(/`/g, '')
    .replace(/[^\w\s-]/g, '')
    .trim()
    .replace(/\s+/g, '-');

/** The text of the section a heading opens, up to the next heading of the same or a higher level. */
function section(page: string, anchor: string): string | undefined {
  const lines = text(page).split('\n');
  let inFence = false;
  let start = -1;
  let level = 0;

  for (let k = 0; k < lines.length; k++) {
    if (lines[k]!.startsWith('```')) inFence = !inFence;
    const heading = inFence ? null : /^(#{1,6}) (.*)$/.exec(lines[k]!);

    if (!heading) continue;
    if (start !== -1 && heading[1]!.length <= level) return lines.slice(start, k).join('\n');
    if (start === -1 && slug(heading[2]!) === anchor) {
      start = k;
      level = heading[1]!.length;
    }
  }

  return start === -1 ? undefined : lines.slice(start).join('\n');
}

/** Whether the code reads the variable of the MySQL URL (by its name, or in the parts the fixtures spell it in) and has something of its own named for MySQL: a `'mysql'` kind, a `freshMysql`. */
function readsMysqlUrl(source: string): boolean {
  const tokens = tokenize(source);
  const named = tokens.some(
    (token) =>
      (token.kind === 'id' || token.kind === 'str') &&
      /mysql/i.test(token.text) &&
      token.text !== MYSQL_VARIABLE &&
      token.text !== 'MYSQL_URL',
  );

  return (
    named &&
    tokens.some(
      (token, k) =>
        (token.kind === 'id' && token.text === MYSQL_VARIABLE) ||
        (token.kind === 'tpl' &&
          token.text.endsWith('MARMEON_TEST_') &&
          tokens[k + 1]?.text === '${' &&
          tokens[k + 2]?.text === 'MYSQL_URL'),
    )
  );
}

/** The files a file imports by a relative path (one that exists), and so the files its tests may take MySQL from. */
function imported(file: string): string[] {
  const dir = join(root, file, '..');
  const paths = new Set<string>();
  const tokens = tokenize(text(file));

  tokens.forEach((token, k) => {
    if (
      token.kind === 'str' &&
      token.text.startsWith('.') &&
      (tokens[k - 1]?.text === 'from' || tokens[k - 1]?.text === '(' || tokens[k - 1]?.text === 'import')
    ) {
      const resolved = join(dir, token.text.replace(/\.js$/, '.ts'));

      if (existsSync(resolved) && resolved.endsWith('.ts')) paths.add(resolved.slice(root.length + 1));
    }
  });

  return [...paths];
}

/** Whether the file or a file it imports (down to three levels) reads the MySQL URL. */
function reachesUrl(file: string, depth = 3, seen = new Set<string>()): boolean {
  if (seen.has(file)) return false;
  seen.add(file);

  return readsMysqlUrl(text(file)) || (depth > 0 && imported(file).some((path) => reachesUrl(path, depth - 1, seen)));
}

/** Whether `pnpm test:mysql` selects the file (the repository's own rule for the services a file needs), and whether the file or a fixture it imports reads the MySQL URL. */
function runsOnMysql(file: string): { selected: boolean; reaches: boolean } {
  return { selected: serviceFiles(root, [file]).get(file)?.has('mysql') === true, reaches: reachesUrl(file) };
}

describe('the capability matrix: the drivers each feature runs on', () => {
  it('reads sqlite, pgsql and mysql, in this order, from the constant of each feature', () => {
    expect(Object.fromEntries(Object.entries(FEATURES).map(([name, feature]) => [name, [...feature.drivers]]))).toEqual(
      Object.fromEntries(Object.keys(FEATURES).map((name) => [name, ALL])),
    );
  });

  it('knows every list of drivers in the source of a package, as the source writes it', () => {
    expect(
      where(
        (found) => found.lists,
        (lists) => lists.length > 0,
      ),
    ).toEqual({
      ...Object.fromEntries(Object.values(FEATURES).map((feature) => [feature.declaredIn, ["['sqlite' , 'pgsql' , 'mysql']"]])),
      // The test app's database: the constant is private to its package.
      'packages/testing/src/database.ts': ["['sqlite' , 'pgsql' , 'mysql']"],
      // What the migrator and the schema builder write for each driver.
      'packages/database/src/schema/schema.ts': ["['sqlite' , 'pgsql' , 'mysql']"],
      // `DB_DRIVER`: the door of an app, which takes all three.
      'packages/database/src/config.ts': ["['sqlite' , 'pgsql' , 'mysql']"],
    });
  });

  it('knows every call of requireDriver, one entry per call, and every other mention of the name', () => {
    expect(
      where(
        (found) => found.calls,
        (calls) => calls.length > 0,
      ),
    ).toEqual({
      'packages/auth/src/define-guard.ts': ['AUTH_STORE_DRIVERS'],
      'packages/auth/src/passkeys/provider.ts': ['AUTH_STORE_DRIVERS'],
      'packages/auth/src/store-drivers.ts': ['AUTH_STORE_DRIVERS'],
      'packages/auth/src/upgrades.ts': ['AUTH_STORE_DRIVERS'],
      'packages/cache/src/index.ts': ['DATABASE_STORE_DRIVERS', 'DATABASE_STORE_DRIVERS'],
      'packages/live/src/index.ts': ['DATABASE_LIVE_DRIVERS', 'DATABASE_LIVE_DRIVERS'],
      'packages/live/src/table-check.ts': ['DATABASE_LIVE_DRIVERS'],
      'packages/notifications/src/index.ts': ['NOTIFICATION_STORE_DRIVERS'],
      'packages/notifications/src/store.ts': ['NOTIFICATION_STORE_DRIVERS'],
      'packages/queue/src/connections.ts': ['DATABASE_QUEUE_DRIVERS'],
      'packages/queue/src/drivers/database.ts': Array(8).fill('DATABASE_QUEUE_DRIVERS'),
      'packages/queue/src/index.ts': ['DATABASE_QUEUE_DRIVERS', 'DATABASE_QUEUE_DRIVERS'],
      'packages/session/src/provider.ts': ['DATABASE_SESSION_DRIVERS', 'DATABASE_SESSION_DRIVERS'],
      'packages/storage/src/index.ts': ['UPLOAD_DRIVERS'],
      'packages/testing/src/database.ts': ['TEST_DATABASE_DRIVERS', 'TEST_DATABASE_DRIVERS'],
    });
    expect(
      where(
        (found) => found.mentions,
        (mentions) => mentions.length > 0,
      ),
    ).toEqual({
      // Imports and destructurings of the name, and the one definition; the queue's connection also carries it as a member.
      'packages/auth/src/define-guard.ts': ['name'],
      'packages/auth/src/passkeys/provider.ts': ['name'],
      'packages/auth/src/store-drivers.ts': ['name'],
      'packages/auth/src/upgrades.ts': ['name'],
      'packages/cache/src/index.ts': ['name', 'name'],
      'packages/database/src/internal.ts': ['name'],
      'packages/database/src/supported-driver.ts': ['definition'],
      'packages/live/src/index.ts': ['name', 'name'],
      'packages/live/src/table-check.ts': ['name'],
      'packages/notifications/src/index.ts': ['name'],
      'packages/notifications/src/store.ts': ['name'],
      'packages/queue/src/connections.ts': ['name'],
      'packages/queue/src/drivers/database.ts': ['name', 'string', ...Array(6).fill('name')], // the string indexes the type of the internal export, for the member the connection carries
      'packages/queue/src/index.ts': ['name'],
      'packages/session/src/provider.ts': ['name', 'name'],
      'packages/storage/src/index.ts': ['name'],
      'packages/testing/src/database.ts': ['name', 'string', 'string'], // two `Pick<…, 'requireDriver'>` types
    });
  });

  it('has a constant of exactly sqlite, pgsql and mysql wherever a feature declares one', () => {
    for (const feature of Object.values(FEATURES)) {
      expect(scans.get(feature.declaredIn)!.lists, feature.constant).toEqual(["['sqlite' , 'pgsql' , 'mysql']"]);
      expect(text(feature.declaredIn)).toContain(`${feature.constant} = ['sqlite', 'pgsql', 'mysql'] as const`);
    }
  });
});

describe('the capability matrix: the proof of each feature on MySQL', () => {
  const proofsOf = (feature: Feature) => [
    ...feature.store,
    ...feature.migration,
    ...(feature.shape ? [feature.shape.test] : []),
    ...(feature.storeTables ? [feature.storeTables.test] : []),
  ];

  it.each(Object.entries(FEATURES))(
    '%s: its tests are selected for test:mysql and read the URL; the docs have the paragraph',
    (_name, feature) => {
      for (const file of proofsOf(feature)) {
        expect(existsSync(join(root, file)), `${file} exists`).toBe(true);
        expect(runsOnMysql(file), file).toEqual({ selected: true, reaches: true });
      }

      expect(feature.store.length).toBeGreaterThan(0);
      expect(feature.migration.length).toBeGreaterThan(0);
      if (feature.shape)
        expect(scans.get(feature.shape.source)?.words, `${feature.shape.source} calls requireMysqlTables`).toContain(
          'requireMysqlTables',
        );
      if (feature.storeTables)
        expect(
          scans.get(feature.storeTables.source)?.words,
          `${feature.storeTables.source} calls requireMysqlStoreTables`,
        ).toContain('requireMysqlStoreTables');
      const paragraph = section(feature.docs.page, feature.docs.anchor);

      expect(paragraph, `${feature.docs.page} has the heading #${feature.docs.anchor}`).toBeDefined();
      expect(
        /cannot be selected yet/.test(paragraph!),
        `${feature.docs.page}#${feature.docs.anchor} still says that MySQL cannot be selected`,
      ).toBe(false);
      expect(
        paragraph!.includes('Select MySQL with `DB_DRIVER=mysql`'),
        `${feature.docs.page}#${feature.docs.anchor} says how to select MySQL`,
      ).toBe(true);
      expect(
        paragraph!.includes('database.md#mysql'),
        `${feature.docs.page}#${feature.docs.anchor} links database.md#mysql`,
      ).toBe(true);
    },
  );

  it.each(Object.entries(WITHOUT_LIST))(
    '%s: no list of drivers; its tests are selected for test:mysql and read the URL',
    (_name, feature) => {
      for (const file of feature.proofs) {
        expect(existsSync(join(root, file)), `${file} exists`).toBe(true);
        expect(runsOnMysql(file), file).toEqual({ selected: true, reaches: true });
      }

      const paragraph = section(feature.docs.page, feature.docs.anchor);

      expect(paragraph, `${feature.docs.page} has the heading #${feature.docs.anchor}`).toBeDefined();
      expect(
        /cannot be selected yet/.test(paragraph!),
        `${feature.docs.page}#${feature.docs.anchor} still says that MySQL cannot be selected`,
      ).toBe(false);
      expect(
        paragraph!.includes('database.md#mysql'),
        `${feature.docs.page}#${feature.docs.anchor} links database.md#mysql`,
      ).toBe(true);
    },
  );

  it('knows every package that owns tables and checks their shape on MySQL', () => {
    const owners = Object.keys(
      where(
        (found) => (found.words.includes('requireMysqlTables') ? 1 : 0),
        (count) => count > 0,
      ),
    ).filter((path) => !path.startsWith('packages/database/'));

    expect(owners).toEqual([
      'packages/cache/src/stores/database.ts',
      'packages/live/src/database.ts',
      'packages/live/src/table-check.ts',
      'packages/notifications/src/store.ts',
      'packages/queue/src/drivers/database.ts',
      'packages/session/src/stores/database.ts',
      'packages/storage/src/uploads/service.ts',
    ]);
  });

  it('knows every package that checks the tables of its stores on MySQL', () => {
    const owners = Object.keys(
      where(
        (found) => (found.words.includes('requireMysqlStoreTables') ? 1 : 0),
        (count) => count > 0,
      ),
    ).filter((path) => !path.startsWith('packages/database/'));

    expect(owners).toEqual(['packages/auth/src/store-drivers.ts']);
  });
});

describe('the capability matrix: the places that refuse a driver', () => {
  const silent: Logger = { debug() {}, info() {}, warn() {}, error() {}, child: () => silent };
  const url = 'mysql://app:hunter2x@127.0.0.1:1/app';

  it('names every `new UnsupportedDriverError(` and every D29 and Q9 code of the source, by file', () => {
    const sites = where(
      (found) => found.refusals,
      (refusals) => refusals.unsupported + refusals.d29 + refusals.q9 > 0,
    );
    // Refusals of a whole driver: an unknown one at the door, the feature checks, the one-statement tools.
    const driver = {
      'packages/database/src/config.ts': { unsupported: 1, d29: 1, q9: 0 }, // defineConnection: a driver that is none of sqlite, pgsql and mysql
      'packages/database/src/read-only-query.ts': { unsupported: 0, d29: 1, q9: 0 }, // db:query and the MCP query
      'packages/database/src/supported-driver.ts': { unsupported: 2, d29: 2, q9: 0 }, // requireDriver() and unknownDriver()
      'packages/cli/src/tinker/session.ts': { unsupported: 0, d29: 1, q9: 0 }, // a driver tinker does not know
      'packages/search/src/drivers/database/index.ts': { unsupported: 0, d29: 0, q9: 1 }, // SEARCH_DRIVER=database on MySQL
    };
    // Limits of one statement or one run, which hold on a MySQL connection (one on SQLite) whatever the feature: a dialect gap, never a refusal of the driver.
    const statement = {
      'packages/database/src/migrations/migrator.ts': { unsupported: 1, d29: 1, q9: 0 }, // a migration on another connection than default while default is not MySQL
      'packages/database/src/mysql-compiler.ts': { unsupported: 14, d29: 14, q9: 0 },
      'packages/database/src/mysql-returning.ts': { unsupported: 1, d29: 1, q9: 0 },
      'packages/database/src/query/render.ts': { unsupported: 1, d29: 1, q9: 0 }, // two keys of a relation that SQLite would compare as numbers
      'packages/database/src/relation-keys.ts': { unsupported: 1, d29: 1, q9: 0 }, // two keys of a relation, for both query builders
      'packages/database/src/relations.ts': { unsupported: 3, d29: 3, q9: 0 },
    };
    // Setup errors of search that name no driver.
    const setup = Object.fromEntries(
      [
        'packages/search/src/check.ts',
        'packages/search/src/config.ts',
        'packages/search/src/drivers/database/pgsql.ts',
        'packages/search/src/drivers/meilisearch/client.ts',
        'packages/search/src/drivers/meilisearch/index.ts',
        'packages/search/src/languages.ts',
        'packages/search/src/provider.ts',
        'packages/search/src/registry.ts',
        'packages/search/src/search.ts',
      ].map((path) => [path, { unsupported: 0, d29: 0, q9: 1 }]),
    );

    expect(sites).toEqual({ ...driver, ...statement, ...setup });
  });

  it('stops the start of SEARCH_DRIVER=database on a MySQL default connection with Q9', async () => {
    const connections = new Connections({ connections: { default: { driver: 'mysql', url } }, root: '/', logger: silent });

    try {
      const container = { make: () => connections } as unknown as Resolver;
      const driver = databaseDriver({ name: 'database', container, logger: silent } satisfies SearchDriverContext);
      const app = { container: { make: () => ({ require: () => {} }) } } as unknown as Application;
      const error = await driver.boot!(app).then(
        () => undefined,
        (caught: unknown) => caught as Error,
      );

      expect(error).toBeInstanceOf(SearchSetupError);
      expect(error!.message).toBe(
        '[marmeon:Q9] SEARCH_DRIVER=database does not run on MySQL, and the default database connection is a MySQL one.',
      );
    } finally {
      await connections.destroy();
    }
  });

  it('refuses db:query on a MySQL connection with D29 through the command, before it reads a migration or opens a connection', async () => {
    const untouched = () => {
      throw new Error('nothing may be read or opened');
    };
    const connections = {
      options: () => ({ driver: 'mysql', url }),
      get: untouched,
      infrastructure: untouched,
      sqliteFile: untouched,
    } as unknown as Connections;
    const migrator = {
      readProjection: untouched,
      ranProjection: untouched,
      undescribedColumns: untouched,
    } as unknown as Migrator;
    const errors: string[] = [];
    const output = { error: (line: string) => errors.push(line), line() {}, success() {}, warn() {} };
    const code = await new DbQueryCommand(connections, migrator, new Redactor()).handle({
      args: ['select 1'],
      options: {},
      output,
      root: '/',
    } as never);

    expect(code).toBe(3);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain(MYSQL_QUERY_REFUSAL);
    expect(errors[0]).not.toContain('hunter2x');
    expect(MYSQL_QUERY_REFUSAL).toMatch(/^\[marmeon:D29\] /);
  });

  it('refuses a MySQL connection in readOnlyQuery() with D29, the function the MCP query shares', async () => {
    const connections = { options: () => ({ driver: 'mysql', url }), sqliteFile: () => undefined } as unknown as Connections;
    const result = await readOnlyQuery(connections, 'default', 'select 1', {
      limit: 10,
      secrets: new Map(),
      redact: (value) => value,
      timeoutMs: 1000,
    });

    expect(result.ok ? undefined : result.error).toEqual({ kind: 'refused', message: MYSQL_QUERY_REFUSAL });
  });

  it('opens the door of an app: DB_DRIVER=mysql with a database, a definition that names mysql and an overridden default boot', async () => {
    const boot = (config: unknown[], environment: Record<string, string>, override?: (container: never) => void) =>
      createApplication(
        {
          root: tempDir('marmeon-mysql-capability-'),
          discover: false,
          providers: [DatabaseServiceProvider],
          config: config as never,
        },
        {
          env: environment,
          override: (container) => {
            container.instance(Logger, silent);
            override?.(container as never);
          },
        },
      );
    const sqlite = { DB_DRIVER: 'sqlite', DB_DATABASE: ':memory:' };

    const resolved = await resolveConfig([DatabaseConfig], { DB_DRIVER: 'mysql', DB_DATABASE: 'app' });

    expect(resolved.get(DatabaseConfig)).toMatchObject({ default: { driver: 'mysql', url: 'mysql://root@127.0.0.1:3306/app' } });
    const byEnv = await boot([], { DB_DRIVER: 'mysql', DB_DATABASE: 'app', DB_USERNAME: 'app' });

    expect(byEnv.container.make(Connections).options('default')).toMatchObject({
      driver: 'mysql',
      url: 'mysql://app@127.0.0.1:3306/app',
    });
    await byEnv.shutdown?.();

    // Without a database name the start fails, and it names the variable.
    const noDatabase = await resolveConfig([DatabaseConfig], { DB_DRIVER: 'mysql' }).then(
      () => undefined,
      (caught: unknown) => caught,
    );

    expect(noDatabase).toBeInstanceOf(ConfigError);
    expect((noDatabase as Error).message).toContain('DB_DATABASE');

    const definition = defineConnection('reporting', { env: env({}), resolve: () => ({ driver: 'mysql', url }) });

    expect(definition.resolve({})).toEqual({ driver: 'mysql', url });
    const named = await boot(
      [
        {
          ...defineConfig('database.analytics', { env: env({}), resolve: () => ({ driver: 'mysql', url }) }),
          connection: 'analytics',
        },
      ],
      sqlite,
    );

    expect(named.container.make(Connections).options('analytics')).toEqual({ driver: 'mysql', url });
    await named.shutdown?.();

    const byDefault = await boot([], sqlite, (container: any) =>
      container.instance(DatabaseConfig, { default: { driver: 'mysql', url } }),
    );

    expect(byDefault.container.make(Connections).options('default')).toEqual({ driver: 'mysql', url });
    await byDefault.shutdown?.();

    // A driver that is none of the three is still refused, with D29.
    const unknown = defineConnection('reporting', { env: env({}), resolve: () => ({ driver: 'mariadb' as never, url }) });

    expect(() => unknown.resolve({})).toThrow(UnsupportedDriverError);
    expect(() => unknown.resolve({})).toThrow(
      /^\[marmeon:D29\] The connection "reporting" names the driver "mariadb"; use sqlite, pgsql or mysql\./,
    );
  });

  it('takes a MySQL connection in a Connections built directly: that is the way the tests reach it', async () => {
    const direct = new Connections({ connections: { default: { driver: 'mysql', url } }, root: '/', logger: silent });

    try {
      expect(direct.options('default').driver).toBe('mysql');
    } finally {
      await direct.destroy();
    }
  });
});
