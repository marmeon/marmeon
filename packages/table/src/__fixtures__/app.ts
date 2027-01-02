import { can, Gate, type Auth, type Authenticated } from '@marmeon/auth';
import { withRequestGuard } from '@marmeon/auth/internal';
import { Clock, createApplication, defineModule, Logger, Translator, Application } from '@marmeon/core';
import { Connections, DatabaseServiceProvider, Repository, sql, type Connection, type QueryEvent } from '@marmeon/database';
import { runMigration } from '@marmeon/database/internal';
import { EncryptionServiceProvider } from '@marmeon/encryption';
import { conflict, Controller, defineRequest, HttpServiceProvider, type ContextOf, type MiddlewareClass } from '@marmeon/http';
import { IncomingRequest, PROTOCOL_VERSION } from '@marmeon/http/internal';
import { defineMiddleware, type HttpContext } from '@marmeon/router';
import { createHttpKernel, ServerServiceProvider } from '@marmeon/server';
import { rules as r } from '@marmeon/validation';
import {
  action,
  bulk,
  column,
  defineTable,
  exportCsv,
  filter,
  DataTables,
  TableServiceProvider,
  type DataTable,
  type TableContext,
  type TableExportInfo,
} from '../index.ts';
import { EmailPolicy, MemberPolicy } from './policies.ts';
import { openRoutes } from '../test-helpers/open-routes.ts';
import { tempDir } from '../../../../scripts/test/temp-dir.js';
import './schema.ts';

/** Postgres runs when `MARMEON_TEST_PGSQL_URL` is set (`pnpm test:pgsql`). */
export const PGSQL_URL = process.env.MARMEON_TEST_PGSQL_URL;
/**
 * MySQL runs when the variable of `pnpm test:mysql` is set. Spelled in parts: a file that only imports this module is not a MySQL test. The
 * test files that use `drivers` name the variable themselves, which is what selects them for the MySQL project.
 */
export const MYSQL_URL = process.env[`MARMEON_TEST_${'MYSQL_URL'}`];
/** The drivers a suite runs on: SQLite, and the servers whose variable is set. */
export const drivers: readonly ('sqlite' | 'pgsql' | 'mysql')[] = [
  'sqlite',
  ...(PGSQL_URL ? (['pgsql'] as const) : []),
  ...(MYSQL_URL ? (['mysql'] as const) : []),
];
export type TestDriver = (typeof drivers)[number];

/** A statement's text with MySQL's backticks written as the double quotes of the other drivers, for a test that matches the names in it. */
export const ansi = (sql: string): string => sql.replaceAll('`', '"');

const KEY = 'base64:J1THMmM0weaSNoc1xHnSWExHWTxE/5A9NwgE4YJajvY=';

export const silent: Logger = { debug() {}, info() {}, warn() {}, error() {}, child: () => silent } as unknown as Logger;

export interface TestUser {
  id: number;
  name: string;
  email: string;
  team: number;
  admin?: boolean;
  exporter?: boolean;
}

/** Who acts (the `x-test-user` header): Ada and Alan of team 1 (Ada an admin), Edsger exports without seeing e-mails, Mallory of team 2. */
export const USERS: Readonly<Record<number, TestUser>> = {
  1: { id: 1, name: 'Ada', email: 'ada@example.com', team: 1, admin: true },
  2: { id: 2, name: 'Alan', email: 'alan@example.com', team: 1 },
  4: { id: 4, name: 'Edsger', email: 'edsger@example.com', team: 1, exporter: true },
  9: { id: 9, name: 'Mallory', email: 'mallory@example.com', team: 2 },
};

/** The request's user, from `x-test-user` — and the team in the URL must be theirs (the tenant). */
export const acting = defineMiddleware<Authenticated & { team: number }>(
  'acting',
  (ctx, next) => {
    const user = USERS[Number(ctx.request.headers.get('x-test-user'))];

    if (!user) return new Response('Unauthorized', { status: 401 });
    const team = Number((ctx.params as { team?: string }).team);

    if (team !== user.team) return new Response('Not Found', { status: 404 });

    return next({ user: user as never, team });
  },
  { adds: ['user', 'team'] },
);

/** What the actions did — one per app (the container's singleton). */
export class Recorder {
  readonly deactivated: unknown[] = [];
  readonly batches: unknown[][] = [];
  /** What the actions with input got: `[the keys, the validated input]`. */
  readonly inputs: [unknown[], unknown][] = [];
  /** What the export recorder got: `[the info, the request's route parameters]`. */
  readonly exports: [TableExportInfo, unknown][] = [];
  /** Makes the export recorder throw. */
  failExport = false;
  /** How often `TeamScope` was asked for the team — the base query of `ScopedTable` asks it for each query it builds. */
  scoped = 0;
}

/** A row action: records the row's key. */
export class Deactivate {
  readonly #recorder: Recorder;

  constructor(recorder: Recorder) {
    this.#recorder = recorder;
  }

  handle(row: { readonly id: number }) {
    this.#recorder.deactivated.push(row.id);
  }
}

/** An export recorder: writes down what it was told, and fails when the test says so. */
export class RecordExport {
  readonly #recorder: Recorder;

  constructor(recorder: Recorder) {
    this.#recorder = recorder;
  }

  async handle(info: TableExportInfo, ctx: { params: unknown }) {
    await Promise.resolve(); // an audit log is written asynchronously
    if (this.#recorder.failExport) throw new Error('the audit log is down');
    this.#recorder.exports.push([info, ctx.params]);
  }
}

/** A bulk action: records the keys it got. */
export class DeactivateMany {
  readonly #recorder: Recorder;

  constructor(recorder: Recorder) {
    this.#recorder = recorder;
  }

  handle(rows: readonly { readonly id: number }[]) {
    this.#recorder.batches.push(rows.map((row) => row.id));

    return { last: rows.at(-1)?.id };
  }
}

/**
 * Handlers that answer a stale save, which a table's endpoint refuses. They return `unknown` so the definition compiles: the type
 * check of `ConflictProblem` is `table.type-test.ts`'s, this is the run-time one (a JavaScript caller, a cast).
 */
export class Stale {
  handle(_row: { readonly id: number }): unknown {
    return conflict({ version: 2 });
  }
}
export class StaleMany {
  handle(_rows: readonly { readonly id: number }[]): unknown {
    return conflict({ version: 2 });
  }
}

type TeamContext = TableContext<Authenticated & { team: number }>;

/** The teams — what `exists` asks for an action's input. */
export class TeamRepository extends Repository<'teams'> {
  static table = 'teams' as const;
}

/** A row action with input: writes the role it was given. */
export class SetRole {
  readonly #recorder: Recorder;
  readonly #connections: Connections;

  constructor(recorder: Recorder, connections: Connections) {
    this.#recorder = recorder;
    this.#connections = connections;
  }

  async handle(row: { readonly id: number }, _ctx: unknown, input: { readonly role: 'admin' | 'member' }) {
    this.#recorder.inputs.push([[row.id], input]);
    await this.#connections.get().updateTable('members').set({ role: input.role }).where('id', '=', row.id).execute();
  }
}

/** A bulk action with input: writes the role it was given to every row. */
export class SetRoles {
  readonly #recorder: Recorder;
  readonly #connections: Connections;

  constructor(recorder: Recorder, connections: Connections) {
    this.#recorder = recorder;
    this.#connections = connections;
  }

  async handle(rows: readonly { readonly id: number }[], _ctx: unknown, input: { readonly role: 'admin' | 'member' }) {
    const ids = rows.map((row) => row.id);

    this.#recorder.inputs.push([ids, input]);
    await this.#connections.get().updateTable('members').set({ role: input.role }).where('id', 'in', ids).execute();
  }
}

/** A bulk action whose input names a team: writes it as the rows' team. */
export class MoveToTeam {
  readonly #recorder: Recorder;
  readonly #connections: Connections;

  constructor(recorder: Recorder, connections: Connections) {
    this.#recorder = recorder;
    this.#connections = connections;
  }

  async handle(rows: readonly { readonly id: number }[], _ctx: unknown, input: { readonly team: number }) {
    const ids = rows.map((row) => row.id);

    this.#recorder.inputs.push([ids, input]);
    await this.#connections.get().updateTable('members').set({ team_id: input.team }).where('id', 'in', ids).execute();
  }
}

/** A row action of the text-keyed table: records the key. */
export class DeactivateByEmail {
  readonly #recorder: Recorder;

  constructor(recorder: Recorder) {
    this.#recorder = recorder;
  }

  handle(row: { readonly email: string }) {
    this.#recorder.deactivated.push(row.email);
    // A handler's own response reaches the client as it is.
    if (row.email === 'edsger@example.com') return new Response('teapot', { status: 418 });
  }
}

/** A bulk action of a text-keyed table: records the keys it got. */
export class DeactivateManyByEmail {
  readonly #recorder: Recorder;

  constructor(recorder: Recorder) {
    this.#recorder = recorder;
  }

  handle(rows: readonly { readonly email: string }[]) {
    this.#recorder.deactivated.push(...rows.map((row) => row.email));
  }
}

/** The tenant scope, a service of the container: a base query gets it from its `resolve`, not from the request. */
export class TeamScope {
  static inject = [Recorder, IncomingRequest] as const;
  readonly #recorder: Recorder;
  readonly #request: Request;

  constructor(recorder: Recorder, request: Request) {
    this.#recorder = recorder;
    this.#request = request;
  }

  /** The team of the request's user, read from the request itself: only a resolver of this request knows it. */
  teamOf(): number {
    this.#recorder.scoped += 1;

    return USERS[Number(this.#request.headers.get('x-test-user'))]!.team;
  }
}

/** The team's members, scoped by a service the base query resolves — on the page and on every endpoint. */
export const ScopedTable = defineTable({
  name: 'scoped',
  query: (db, _ctx: TeamContext, resolve) => db.selectFrom('members').where('members.team_id', '=', resolve(TeamScope).teamOf()),
  key: 'members.id',
  columns: { name: column('members.name').sortable().searchable() },
  filters: { role: filter.select('members.role', ['admin', 'member']) },
  actions: { deactivate: action(Deactivate).authorize(MemberPolicy, 'deactivate') },
  bulk: { deactivate: bulk(DeactivateMany).authorize(MemberPolicy, 'deactivate').max(5) },
  export: {
    csv: exportCsv()
      .authorize(() => true)
      .onExport(RecordExport),
  },
});

/** A table with a `filter.has()`: its first request checks the filter against the base query, which resolves its scope, too. */
export const ScopedTeamsTable = defineTable({
  name: 'scoped-teams',
  query: (db, _ctx: TeamContext, resolve) => db.selectFrom('teams').where('teams.id', '=', resolve(TeamScope).teamOf()),
  key: 'teams.id',
  columns: { name: column('teams.name') },
  filters: { member: filter.has('members', () => ['admin'], { column: 'role' }) },
});

export const ScopedTeamsRequest = defineRequest({ query: ScopedTeamsTable.query });

export class ScopedTeamsPage extends Controller {
  static request = ScopedTeamsRequest;
  readonly #tables: DataTables;

  constructor(tables: DataTables) {
    super();
    this.#tables = tables;
  }

  async handle(ctx: ContextOf<typeof ScopedTeamsRequest> & Authenticated & { team: number }) {
    return this.json({ teams: await this.#tables.resolve(ScopedTeamsTable, ctx) });
  }
}

export const ScopedRequest = defineRequest({ query: ScopedTable.query });

export class ScopedPage extends Controller {
  static request = ScopedRequest;
  readonly #tables: DataTables;

  constructor(tables: DataTables) {
    super();
    this.#tables = tables;
  }

  async handle(ctx: ContextOf<typeof ScopedRequest> & Authenticated & { team: number }) {
    return this.json({ members: await this.#tables.resolve(ScopedTable, ctx) });
  }
}

/** The team's members — the tenant is the base query. */
export const MembersTable = defineTable({
  name: 'members',
  query: (db, ctx: TeamContext) => db.selectFrom('members').where('members.team_id', '=', ctx.team),
  key: 'members.id',
  columns: {
    name: column('members.name').sortable().searchable(),
    email: column('members.email').visible(MemberPolicy, 'viewEmails').sortable().searchable(),
    role: column('members.role'),
    joined: column('members.created_at').sortable(),
    seen: column('members.last_seen_at').sortable(),
  },
  filters: { role: filter.select('members.role', ['admin', 'member']), joined: filter.dateRange('members.created_at') },
  defaultSort: 'name',
  pagination: { perPage: [2, 10] },
  actions: { deactivate: action(Deactivate).visible(MemberPolicy, 'manage').authorize(MemberPolicy, 'deactivate').confirm() },
  bulk: { deactivate: bulk(DeactivateMany).visible(MemberPolicy, 'manage').authorize(MemberPolicy, 'deactivate').max(5) },
  export: { csv: exportCsv().authorize(MemberPolicy, 'export') },
});

/** The same members, paged by an encrypted cursor ("load more"). */
const feed = (name: string) =>
  defineTable({
    name,
    prefix: 'feed',
    query: (db, ctx: TeamContext) => db.selectFrom('members').where('members.team_id', '=', ctx.team),
    key: 'members.id',
    columns: { name: column('members.name').sortable(), seen: column('members.last_seen_at').sortable() },
    defaultSort: '-seen',
    pagination: { perPage: 2, cursor: true },
  });

export const FeedTable = feed('feed');

/** Another list with the same order and the same keys: a cursor of the feed is no cursor of this one. */
export const FeedCopyTable = feed('feed-copy');

/** A base query that selects a column itself (it should not): the props still carry only the visible columns. */
export const LeakyTable = defineTable({
  name: 'leaky',
  query: (db, ctx: TeamContext) => db.selectFrom('members').select(['members.email']).where('members.team_id', '=', ctx.team),
  key: 'members.id',
  columns: {
    name: column('members.name').sortable(),
    email: column('members.email').visible(MemberPolicy, 'viewEmails'),
    joined: column('members.created_at').visible(MemberPolicy, 'viewEmails'),
  },
  // A filter without a visibility of its own, on a column some may not see (named without its table): hidden with the column.
  filters: { since: filter.dateRange('created_at') },
});

/** One column of every cell form the CSV export writes: text, integer, decimal, boolean, time, JSON, a formula-like text. */
export const LedgerTable = defineTable({
  name: 'ledger',
  query: (db, _ctx: TeamContext) => db.selectFrom('ledger'),
  key: 'ledger.id',
  columns: {
    note: column('ledger.note').label('Note').sortable(),
    qty: column('ledger.qty'),
    amount: column('ledger.amount'),
    paid: column('ledger.paid'),
    booked: column('ledger.booked_at'),
    meta: column('ledger.meta'),
    formula: column('ledger.formula'),
  },
  defaultSort: 'note',
  export: {
    csv: exportCsv().authorize(() => true),
    semicolon: exportCsv()
      .authorize(() => true)
      .delimiter(';'),
    tab: exportCsv()
      .authorize(() => true)
      .delimiter('\t'),
  },
});

/** Headings in the request's language (`x-test-locale`), and the separator that follows it: a semicolon for German. */
export const LocalizedTable = defineTable({
  name: 'localized',
  query: (db, ctx: TeamContext) => db.selectFrom('members').where('members.team_id', '=', ctx.team),
  key: 'members.id',
  columns: {
    name: column('members.name')
      .label((t) => t('columns.name'))
      .sortable(),
    // A translation that is a formula: the heading goes through the same escape as a cell.
    role: column('members.role').label((t) => t('columns.role')),
    plain: column('members.email').label('E-mail'),
    bare: column('members.created_at'),
  },
  defaultSort: 'name',
  export: {
    csv: exportCsv()
      .authorize(() => true)
      .delimiter((_ctx, _resolve, translator) => (translator?.locale === 'de' ? ';' : ',')),
    // From the request's own context: administrators get a semicolon.
    byUser: exportCsv()
      .authorize(() => true)
      .delimiter((ctx) => (ctx.user.admin ? ';' : ',')),
    wrong: exportCsv()
      .authorize(() => true)
      .delimiter(() => '|' as never)
      .onExport(RecordExport),
  },
});

export const LocalizedRequest = defineRequest({ query: LocalizedTable.query });

export class LocalizedPage extends Controller {
  static request = LocalizedRequest;
  readonly #tables: DataTables;

  constructor(tables: DataTables) {
    super();
    this.#tables = tables;
  }

  async handle(ctx: ContextOf<typeof LocalizedRequest> & Authenticated & { team: number }) {
    return this.json({ localized: await this.#tables.resolve(LocalizedTable, ctx) });
  }
}

/** Its only sortable column is one some may not see: no default sort, `?sort=` is the table's key all the same. */
export const HiddenSortTable = defineTable({
  name: 'hidden-sort',
  query: (db, ctx: TeamContext) => db.selectFrom('members').where('members.team_id', '=', ctx.team),
  key: 'members.id',
  columns: { name: column('members.name'), email: column('members.email').visible(MemberPolicy, 'viewEmails').sortable() },
});

export const HiddenSortRequest = defineRequest({ query: HiddenSortTable.query });

export class HiddenSortPage extends Controller {
  static request = HiddenSortRequest;
  readonly #tables: DataTables;

  constructor(tables: DataTables) {
    super();
    this.#tables = tables;
  }

  async handle(ctx: ContextOf<typeof HiddenSortRequest> & Authenticated & { team: number }) {
    return this.json({ sort: ctx.query.sort ?? null, hidden: await this.#tables.resolve(HiddenSortTable, ctx) });
  }
}

/** Columns of the page, columns only the files have (one of them only for admins), and exports that choose their columns. */
export const FileColumnsTable = defineTable({
  name: 'file-columns',
  query: (db, ctx: TeamContext) => db.selectFrom('members').where('members.team_id', '=', ctx.team),
  key: 'members.id',
  columns: {
    name: column('members.name').sortable(),
    email: column('members.email').visible(MemberPolicy, 'viewEmails'),
    active: column('members.active').label('Active').exportOnly(),
    role: column('members.role').sortable(),
    seen: column('members.last_seen_at').visible(MemberPolicy, 'viewEmails').exportOnly(),
  },
  // A filter on a file-only column: hidden from whoever may not see the column, as for any column.
  filters: { seen: filter.dateRange('members.last_seen_at') },
  defaultSort: 'name',
  export: {
    all: exportCsv().authorize(() => true),
    chosen: exportCsv()
      .authorize(() => true)
      .columns(['active', 'name', 'email', 'seen'])
      .onExport(RecordExport),
    admins: exportCsv()
      .authorize(() => true)
      .columns(['email', 'seen'])
      .onExport(RecordExport),
  },
});

export const FileColumnsRequest = defineRequest({ query: FileColumnsTable.query });

export class FileColumnsPage extends Controller {
  static request = FileColumnsRequest;
  readonly #tables: DataTables;

  constructor(tables: DataTables) {
    super();
    this.#tables = tables;
  }

  async handle(ctx: ContextOf<typeof FileColumnsRequest> & Authenticated & { team: number }) {
    return this.json({
      table: await this.#tables.resolve(FileColumnsTable, ctx),
      listed: await this.#tables.exports(FileColumnsTable, ctx),
    });
  }
}

/** Exports of at most three rows — the limit refuses, it never cuts. */
export const SmallExportTable = defineTable({
  name: 'small',
  query: (db, ctx: TeamContext) => db.selectFrom('members').where('members.team_id', '=', ctx.team),
  key: 'members.id',
  columns: { name: column('members.name').sortable() },
  export: {
    csv: exportCsv()
      .max(3)
      .authorize(() => true),
  },
});

/** Exports that record themselves: one of any size, one limited to three rows. */
export const AuditedTable = defineTable({
  name: 'audited',
  query: (db, ctx: TeamContext) => db.selectFrom('members').where('members.team_id', '=', ctx.team),
  key: 'members.id',
  columns: {
    name: column('members.name').sortable().searchable(),
    email: column('members.email').visible(MemberPolicy, 'viewEmails'),
  },
  filters: { role: filter.select('members.role', ['admin', 'member']) },
  export: {
    csv: exportCsv().authorize(MemberPolicy, 'export').onExport(RecordExport),
    small: exportCsv()
      .max(3)
      .authorize(() => true)
      .onExport(RecordExport),
  },
});

/** Sorted by a boolean column (with NULLs) — exported in batches by its keyset. */
export const ActiveTable = defineTable({
  name: 'active',
  query: (db, ctx: TeamContext) => db.selectFrom('members').where('members.team_id', '=', ctx.team),
  key: 'members.id',
  columns: { name: column('members.name').sortable().searchable(), active: column('members.active').sortable() },
  export: { csv: exportCsv().authorize(() => true) },
});

/**
 * Exports that name their files: from the `x-test-name` header (percent-encoded — a header carries no raw U+202E), from the route
 * and the app's day, as a string, by a function that throws.
 */
export const NamedTable = defineTable({
  name: 'named',
  query: (db, ctx: TeamContext) => db.selectFrom('members').where('members.team_id', '=', ctx.team),
  key: 'members.id',
  columns: { name: column('members.name').sortable() },
  export: {
    given: exportCsv()
      .authorize(() => true)
      .filename((ctx) => decodeURIComponent(ctx.request.headers.get('x-test-name') ?? '')),
    day: exportCsv()
      .authorize(() => true)
      .filename((ctx, resolve) => `team-${ctx.params.team}-${new Date(resolve(Clock).now()).toISOString().slice(0, 10)}`),
    fixed: exportCsv()
      .authorize(() => true)
      .filename('summer party'),
    broken: exportCsv()
      .authorize(() => true)
      .filename(() => {
        throw new Error('no name for you');
      })
      .onExport(RecordExport),
    nothing: exportCsv()
      .authorize(() => true)
      .filename((() => undefined) as never)
      .onExport(RecordExport),
    number: exportCsv()
      .authorize(() => true)
      .filename((() => 42) as never),
  },
});

/** A table a page links the exports of: one for everyone who sees the table, one by policy, one by a check, one for nobody. */
export const ExportsOnlyTable = defineTable({
  name: 'exports-only',
  query: (db, ctx: TeamContext) => db.selectFrom('members').where('members.team_id', '=', ctx.team),
  key: 'members.id',
  columns: { name: column('members.name') },
  export: {
    open: exportCsv().authorize(() => true),
    audit: exportCsv().authorize(MemberPolicy, 'export').max(50),
    admins: exportCsv().authorize((ctx) => (ctx as unknown as { user: TestUser }).user.admin === true),
    nobody: exportCsv().authorize(() => false),
  },
});

/** A page that only links exports: no table, no rows. */
export class ExportLinksPage extends Controller {
  readonly #tables: DataTables;

  constructor(tables: DataTables) {
    super();
    this.#tables = tables;
  }

  async handle(ctx: HttpContext & Authenticated & { team: number }) {
    const which = new URL(ctx.request.url).searchParams.get('which');

    if (which === 'unattached') return this.json({ exports: await this.#tables.exports(LedgerTable, ctx as never) });
    // Two tables on one page need their own prefixes: the guarded one has its page.
    const table = ctx.route?.path.endsWith('/guarded-links')
      ? GuardedTable
      : ctx.route?.path.endsWith('/scoped-links')
        ? ScopedTable
        : ExportsOnlyTable;

    return this.json({ exports: await this.#tables.exports(table, ctx as never) });
  }
}

/** A test sets this to make `GuardedTable`'s `authorize` answer something else than its policy; reset it to `undefined`. */
export const guardedOverride: { check?: () => unknown } = {};

const guardedPolicy = can(MemberPolicy, 'viewAny');

/** Only admins see it: the table's own `authorize` is a policy's ability, asked by `can()`. */
export const GuardedTable = defineTable({
  name: 'guarded',
  query: (db, ctx: TeamContext) => db.selectFrom('members').where('members.team_id', '=', ctx.team),
  key: 'members.id',
  columns: { name: column('members.name').sortable() },
  authorize: (ctx, resolve) => (guardedOverride.check ? (guardedOverride.check() as never) : guardedPolicy(ctx, resolve)),
  actions: { deactivate: action(Deactivate).authorize(MemberPolicy, 'deactivate') },
  bulk: { deactivate: bulk(DeactivateMany).authorize(MemberPolicy, 'deactivate').max(5) },
  export: { csv: exportCsv().authorize(() => true) },
});

export const GuardedRequest = defineRequest({ query: GuardedTable.query });

export class GuardedPage extends Controller {
  static request = GuardedRequest;
  readonly #tables: DataTables;

  constructor(tables: DataTables) {
    super();
    this.#tables = tables;
  }

  async handle(ctx: ContextOf<typeof GuardedRequest> & Authenticated & { team: number }) {
    return this.json({ guarded: await this.#tables.resolve(GuardedTable, ctx) });
  }
}

/** How often an input schema was built — a factory that runs for a request that was not let on has told it something. */
export const inputFactories = { calls: 0 };

/** Actions that take input: a role from a list, and a team the request's own team has to be (`exists` with a `where` on the request). */
export const InputTable = defineTable({
  name: 'input',
  query: (db, ctx: TeamContext) => db.selectFrom('members').where('members.team_id', '=', ctx.team),
  key: 'members.id',
  columns: { name: column('members.name').sortable(), role: column('members.role') },
  defaultSort: 'name',
  // Edsger is refused by the table itself.
  authorize: (ctx) => (ctx as unknown as { user: { id: number } }).user.id !== 4,
  actions: {
    // Visible to administrators only; its schema is built per request and counted.
    hiddenRole: action(SetRole)
      .authorize(MemberPolicy, 'act')
      .visible((ctx: { user: { admin?: boolean } }) => ctx.user.admin === true)
      .input(() => {
        inputFactories.calls++;

        return r.object({ role: r.in(['admin', 'member']) });
      }),
    setRole: action(SetRole)
      .authorize(MemberPolicy, 'act')
      .input(r.object({ role: r.in(['admin', 'member']) })),
    deactivate: action(Deactivate).authorize(MemberPolicy, 'act'),
    stale: action(Stale).authorize(MemberPolicy, 'act'),
  },
  bulk: {
    stale: bulk(StaleMany).authorize(MemberPolicy, 'act'),
    setRole: bulk(SetRoles)
      .authorize(MemberPolicy, 'act')
      .input(r.object({ role: r.in(['admin', 'member']) }))
      .max(5),
    moveToTeam: bulk(MoveToTeam)
      .authorize(MemberPolicy, 'act')
      .input(() => {
        inputFactories.calls++;

        return r.object({
          team: r.integer().exists(TeamRepository, 'id', {
            where: (query, ctx: HttpContext<Authenticated & { team: number }>) => query.where('id', '=', ctx.team),
          }),
        });
      })
      .max(5),
    hiddenMove: bulk(MoveToTeam)
      .authorize(MemberPolicy, 'act')
      .visible((ctx: { user: { admin?: boolean } }) => ctx.user.admin === true)
      .input(() => {
        inputFactories.calls++;

        return r.object({ team: r.integer().exists(TeamRepository, 'id') });
      }),
    deactivate: bulk(DeactivateMany).authorize(MemberPolicy, 'act'),
  },
});

/** Keyed by text (the e-mail): keys are parsed as text, never as numbers. */
export const ByEmailTable = defineTable({
  name: 'by-email',
  query: (db, ctx: TeamContext) => db.selectFrom('members').where('members.team_id', '=', ctx.team),
  key: { column: 'members.email', type: 'string' },
  columns: { name: column('members.name').sortable() },
  actions: { deactivate: action(DeactivateByEmail).authorize(EmailPolicy, 'deactivate') },
});

/** Keyed by text, with a bulk action: the chosen keys are text. */
export const ByEmailBulkTable = defineTable({
  name: 'by-email-bulk',
  query: (db, ctx: TeamContext) => db.selectFrom('members').where('members.team_id', '=', ctx.team),
  key: { column: 'members.email', type: 'string' },
  columns: { name: column('members.name').sortable() },
  bulk: { deactivate: bulk(DeactivateManyByEmail).authorize(EmailPolicy, 'deactivate') },
});

/** A base query that loads a relation: the table pages it like any other query. */
export const WithTeamTable = defineTable({
  name: 'with-team',
  query: (db, ctx: TeamContext) =>
    db
      .selectFrom('members')
      .where('members.team_id', '=', ctx.team)
      .with('team', (team) => team.select('name')),
  key: 'members.id',
  columns: { name: column('members.name').sortable() },
  defaultSort: 'name',
});

/** The teams with their number of members — values the base query selects (`withCount`), shown and sorted by their names. */
export const TeamsTable = defineTable({
  name: 'teams',
  query: (db, _ctx: TeamContext) =>
    db
      .selectFrom('teams')
      .withCount('members', { as: 'size' })
      .withCount('members', { as: 'admins' }, (members) => members.where('role', '=', 'admin')),
  key: 'teams.id',
  columns: {
    name: column('teams.name').sortable(),
    size: column('size').sortable(),
    admins: column('admins').visible(MemberPolicy, 'viewEmails').sortable(),
  },
  defaultSort: 'name',
  export: { csv: exportCsv().authorize(MemberPolicy, 'export') },
});

/** How often the options below were computed, and with which route parameters — computed for a request that was not let on, they have told it something. */
export const filterOptions = { calls: 0, params: [] as unknown[] };

/**
 * Teams filtered by the members they have: the options are the names of the request's own team, so another team's member is no option.
 * The role filter offers `admin` to administrators only.
 */
export const TeamFilterTable = defineTable({
  name: 'team-filter',
  query: (db, _ctx: TeamContext) => db.selectFrom('teams'),
  key: 'teams.id',
  columns: { name: column('teams.name').sortable() },
  defaultSort: 'name',
  authorize: (ctx) => (ctx as unknown as { user: { id: number } }).user.id !== 4,
  filters: {
    member: filter.has(
      'members',
      async (resolve, ctx: TeamContext & { params: { team: string } }) => {
        filterOptions.calls++;
        filterOptions.params.push(ctx.params.team);
        const rows = await resolve(Connections)
          .get()
          .selectFrom('members')
          .select(['name', 'email', 'team_id'])
          .where('team_id', '=', ctx.team)
          .orderBy('name')
          .execute();

        // A row spread into the option: what else it carries (the e-mail) must not reach the props.
        return rows.map((row) => ({ ...row, value: row.name, label: `Member ${row.name}` }));
      },
      { column: 'name' },
    ),
    ada: filter.has('members', ['Ada', 'Mallory'], { column: 'name' }),
    role: filter.has(
      'members',
      (_resolve, ctx: TeamContext) => ((ctx.user as unknown as TestUser).admin ? ['admin', 'member'] : ['member']),
      { column: 'role' },
    ),
    hidden: filter
      .has('members', ['Ada'], { column: 'name' })
      .visible((ctx: { user: { admin?: boolean } }) => ctx.user.admin === true),
  },
  bulk: { touch: bulk(DeactivateMany).authorize(MemberPolicy, 'act').max(5) },
  export: { csv: exportCsv().authorize(() => true) },
});

/** Members filtered by an own-team option list on a column of the table itself (`select` with options per request). */
export const RoleOptionsTable = defineTable({
  name: 'role-options',
  query: (db, ctx: TeamContext) => db.selectFrom('members').where('members.team_id', '=', ctx.team),
  key: 'members.id',
  columns: { name: column('members.name').sortable(), role: column('members.role') },
  defaultSort: 'name',
  filters: {
    role: filter.select('members.role', (_resolve, ctx: TeamContext) =>
      (ctx.user as unknown as TestUser).admin ? [{ value: 'admin', label: 'Administrators' }, 'member'] : ['member'],
    ),
  },
});

/** An action, a bulk action and an export that each decide for themselves — registered with middleware per endpoint. */
export const ProbedTable = defineTable({
  name: 'probed',
  query: (db, ctx: TeamContext) => db.selectFrom('members').where('members.team_id', '=', ctx.team),
  key: 'members.id',
  columns: { name: column('members.name').sortable() },
  actions: { deactivate: action(Deactivate).authorize(MemberPolicy, 'deactivate') },
  bulk: { deactivate: bulk(DeactivateMany).authorize(MemberPolicy, 'deactivate').max(5) },
  export: { csv: exportCsv().authorize(MemberPolicy, 'export').onExport(RecordExport) },
});

/** A table whose user decides the scope, with a column and a filter only admins may see — Edsger may not see the table at all. */
export const ProtectedTable = defineTable({
  name: 'protected',
  query: (db, _ctx: TeamContext, resolve) => db.selectFrom('members').where('members.team_id', '=', resolve(TeamScope).teamOf()),
  key: 'members.id',
  columns: {
    id: column('members.id').sortable(),
    name: column('members.name').sortable().searchable(),
    email: column('members.email').visible(MemberPolicy, 'viewEmails').sortable().searchable(),
  },
  filters: {
    role: filter.select('members.role', ['admin', 'member']),
    joined: filter.dateRange('members.created_at').visible(MemberPolicy, 'viewEmails'),
  },
  authorize: (ctx) => (ctx as unknown as { user: { id: number } }).user.id !== 4,
  defaultSort: 'id',
  pagination: { perPage: [50, 2] },
  actions: { deactivate: action(Deactivate).authorize(MemberPolicy, 'act') },
  bulk: { touch: bulk(DeactivateMany).authorize(MemberPolicy, 'act').max(50) },
  export: {
    csv: exportCsv()
      .authorize(() => true)
      .onExport(RecordExport),
  },
});

/** A table over a base query with one shape, with everything that reads or changes its rows. `overrides` replaces parts of the definition. */
function bounded(
  name: string,
  query: (db: Connection<any>, ctx: TeamContext) => unknown,
  overrides: Record<string, unknown> = {},
): DataTable {
  return defineTable({
    name,
    query,
    key: 'members.id',
    columns: { id: column('members.id').sortable(), name: column('members.name').sortable().searchable() },
    filters: { role: filter.select('members.role', ['admin', 'member']) },
    defaultSort: 'id',
    actions: { deactivate: action(Deactivate).authorize(MemberPolicy, 'act') },
    bulk: { touch: bulk(DeactivateMany).authorize(MemberPolicy, 'act').max(50) },
    export: {
      csv: exportCsv()
        .authorize(() => true)
        .onExport(RecordExport),
    },
    ...overrides,
  } as never) as unknown as DataTable;
}

/** The members of the request's team — the base of every shape below. */
const teamMembers = (db: Connection<any>, ctx: TeamContext) => db.selectFrom('members').where('members.team_id', '=', ctx.team);

/** Base queries with a part of their own that the table's conditions or limits would get past. */
export const BOUNDED = {
  limit: bounded('bounded-limit', (db, ctx) => teamMembers(db, ctx).orderBy('members.id').limit(2)),
  offset: bounded('bounded-offset', (db, ctx) => teamMembers(db, ctx).orderBy('members.id').limit(10).offset(2)),
  distinctOn: bounded('bounded-distinct-on', (db, ctx) =>
    teamMembers(db, ctx).distinctOn('members.team_id').orderBy('members.team_id').orderBy('members.id'),
  ),
  // Both selects aliased: the key is `id`, and a condition added to the query lands on the first select only.
  union: bounded(
    'bounded-union',
    (db, ctx) => {
      const one = () => teamMembers(db, ctx).select(['members.id as id', 'members.name as name']);

      return one().union(one());
    },
    { key: 'id', columns: { id: column('id' as never).sortable(), name: column('name' as never).sortable() } },
  ),
  cursor: bounded('bounded-cursor', (db, ctx) => teamMembers(db, ctx).orderBy('members.id').limit(2), {
    pagination: { perPage: 10, cursor: true },
  }),
  /** What the refusal's message advises: the bounded query as a derived table. */
  derived: bounded(
    'bounded-derived',
    (db, ctx) =>
      db.selectFrom(
        teamMembers(db, ctx).orderBy('members.id').limit(2).select(['members.id', 'members.name', 'members.role']).as('rows'),
      ),
    {
      key: 'rows.id',
      columns: {
        id: column('rows.id' as never).sortable(),
        name: column('rows.name' as never)
          .sortable()
          .searchable(),
      },
      filters: { role: filter.select('rows.role' as never, ['admin', 'member']) },
    },
  ),
  // Read as `(a and b) or c` by SQL, so a condition added without parentheses would bind to `c` alone.
  rawOr: bounded(
    'bounded-raw-or',
    (db, ctx) =>
      db.selectFrom('members').where(sql<boolean>`members.team_id = ${ctx.team} and members.id < ${4} or members.id = ${9}`),
    {
      columns: {
        id: column('members.id').sortable(),
        name: column('members.name').sortable().searchable(),
        email: column('members.email').searchable(),
      },
    },
  ),
  /** A join made unique with `distinct()`: an ordinary base query, whose export is limited too. */
  distinct: bounded(
    'bounded-distinct',
    (db, ctx) => teamMembers(db, ctx).innerJoin('teams', 'teams.id', 'members.team_id').distinct(),
    {
      export: {
        small: exportCsv()
          .max(2)
          .authorize(() => true)
          .onExport(RecordExport),
        csv: exportCsv()
          .authorize(() => true)
          .onExport(RecordExport),
      },
    },
  ),
} as const;

/** Teams with their members, one row per team — the base of the grouped shapes. */
const teamsWithMembers = (db: Connection<any>) =>
  db.selectFrom('teams').innerJoin('members', 'members.team_id', 'teams.id').groupBy('teams.id');

/** `having()` on the number of members: only the teams with fewer than three. */
const smallTeams = (db: Connection<any>) => teamsWithMembers(db).having((eb) => eb(eb.fn.count('members.id'), '<', 3));

const teamColumns = { id: column('teams.id').sortable(), name: column('teams.name').sortable().searchable() };

const teamFilters = {
  role: filter.select('members.role', ['admin', 'member']),
  name: filter.select('teams.name', ['Team one', 'Team two']),
  owns: filter.has('members', ['admin'], { column: 'role' }),
};

const grouped = (name: string, query: (db: Connection<any>, ctx: TeamContext) => unknown, overrides = {}) =>
  bounded(name, query, { key: 'teams.id', columns: teamColumns, filters: teamFilters, ...overrides });

/** Grouped base queries: a condition is harmless only where it keeps or drops whole groups. */
export const GROUPED = {
  having: grouped('grouped-having', smallTeams),
  plain: grouped('grouped-plain', teamsWithMembers),
  // A searched column of the joined table: only SQLite reads such a query, from any row of the group.
  searchJoined: grouped('grouped-search', smallTeams, {
    columns: { ...teamColumns, member: column('members.name').searchable() },
  }),
  // A `has` filter whose relation belongs to the joined table, over a join where it differs within a group.
  hasJoined: grouped(
    'grouped-has',
    (db) =>
      db
        .selectFrom('teams')
        .innerJoin('members', (join) => join.on('members.id', '>', 0))
        .groupBy('teams.id')
        .having((eb) => eb(eb.fn.count('members.id'), '<', 5)),
    { filters: { team: filter.has('team', ['Team one'], { column: 'name' }) } },
  ),
  // Grouped by another column than the key.
  byRole: bounded('grouped-role', (db, ctx) => teamMembers(db, ctx).groupBy('members.role'), {
    filters: { name: filter.select('members.name', ['Ada', 'Alan', 'Grace', 'Edsger']) },
  }),
  // Grouped by another column than the key, under `having()`.
  keyInGroup: bounded(
    'grouped-key-in-group',
    (db, ctx) =>
      teamMembers(db, ctx)
        .groupBy('members.team_id')
        .having((eb) => eb(eb.fn.countAll(), '>', 0)),
    { columns: { team: column('members.team_id').sortable() }, filters: {}, defaultSort: 'team' },
  ),
  // A `with()` under the name of a table: `teams.id` is a column of its rows, not the table's primary key.
  cte: grouped(
    'grouped-cte',
    (db) =>
      db
        .with('teams', (inner) => inner.selectFrom('members').select(['members.team_id as id', 'members.name']))
        .selectFrom('teams')
        .groupBy('teams.id')
        .having((eb) => eb(eb.fn.countAll(), '<', 3)),
    { filters: { name: filter.select('teams.name', ['Team one', 'Team two']) } },
  ),
  // Grouped by a column that is no primary key: the key is on its own table, and yet not one row per group.
  perTeam: bounded(
    'grouped-per-team',
    (db) =>
      db
        .selectFrom('members')
        .groupBy('members.team_id')
        .having((eb) => eb(eb.fn.countAll(), '<', 3)),
    {
      key: 'members.team_id',
      columns: { id: column('members.team_id').sortable() },
      filters: { role: filter.select('members.role', ['admin', 'member']) },
    },
  ),
  // A key that is not the grouped column, though the group determines it.
  byName: grouped('grouped-by-name', smallTeams, { key: { column: 'teams.name', type: 'string' } }),
  aliased: grouped(
    'grouped-aliased',
    (db) =>
      db
        .selectFrom('teams as t')
        .innerJoin('members', 'members.team_id', 't.id')
        .groupBy('t.id')
        .having((eb) => eb(eb.fn.count('members.id'), '<', 3)),
    {
      key: 't.id',
      columns: { id: column('t.id' as never).sortable(), name: column('t.name' as never).sortable() },
      filters: {
        name: filter.select('t.name' as never, ['Team one', 'Team two']),
        owns: filter.has('members', ['admin'], { column: 'role' }),
      },
    },
  ),
  // The key and a filtered column without a table, in a query with a join.
  unqualified: grouped(
    'grouped-unqualified',
    (db) =>
      db
        .selectFrom('teams')
        .innerJoin(
          db.selectFrom('members').select(['members.team_id as member_team', 'members.role']).as('m'),
          'm.member_team',
          'teams.id',
        )
        .groupBy('teams.id')
        .having((eb) => eb(eb.fn.count('m.member_team'), '<', 3)),
    {
      key: 'id',
      columns: { id: column('id' as never).sortable(), name: column('teams.name').sortable() },
      filters: { role: filter.select('role' as never, ['admin', 'member']) },
    },
  ),
  twoFroms: grouped(
    'grouped-two-froms',
    (db) =>
      db
        .selectFrom(['teams', 'members'])
        .whereRef('members.team_id', '=', 'teams.id')
        .groupBy('teams.id')
        .having((eb) => eb(eb.fn.count('members.id'), '<', 3)),
    { filters: { name: filter.select('teams.name', ['Team one', 'Team two']), role: filter.select('role' as never, ['admin']) } },
  ),
  // `member_tags` has the primary key `(team_id, tag)`: one of the two names no row, both do.
  partOfKey: bounded(
    'grouped-part-of-key',
    (db) =>
      db
        .selectFrom('member_tags')
        .groupBy('member_tags.team_id')
        .having((eb) => eb(eb.fn.countAll(), '<', 3)),
    {
      key: 'member_tags.team_id',
      columns: { id: column('member_tags.team_id' as never).sortable() },
      filters: { note: filter.select('member_tags.note' as never, ['a', 'b']) },
    },
  ),
  wholeKey: bounded(
    'grouped-whole-key',
    (db) =>
      db
        .selectFrom('member_tags')
        .groupBy(['member_tags.team_id', 'member_tags.tag'])
        .having((eb) => eb(eb.fn.countAll(), '<', 3)),
    {
      key: { column: 'member_tags.tag', type: 'string' },
      columns: { id: column('member_tags.team_id' as never).sortable(), tag: column('member_tags.tag' as never) },
      filters: { note: filter.select('member_tags.note' as never, ['a', 'b']) },
    },
  ),
  // A to-one join whose primary key is grouped by too.
  toOne: bounded(
    'grouped-to-one',
    (db, ctx) =>
      teamMembers(db, ctx)
        .innerJoin('teams', 'teams.id', 'members.team_id')
        .groupBy(['members.id', 'teams.id'])
        .having((eb) => eb(eb.fn.countAll(), '>', 0)),
    { filters: { team: filter.select('teams.name', ['Team one', 'Team two']) } },
  ),
  // MySQL alone takes a `having()` that reads single rows without `groupBy()` — on a column the statement selects.
  rowHaving: bounded(
    'grouped-row-having',
    (db, ctx) => teamMembers(db, ctx).having('members.role' as never, '=', 'member' as never),
    {
      columns: {
        id: column('members.id').sortable(),
        name: column('members.name').sortable(),
        role: column('members.role'),
      },
      filters: { name: filter.select('members.name', ['Ada', 'Alan', 'Grace']) },
    },
  ),
  // `having()` without `groupBy()`: all rows are one group.
  ungrouped: bounded('grouped-none', (db, ctx) => teamMembers(db, ctx).having((eb) => eb(eb.fn.countAll(), '>', 0))),
} as const;

/** A `union()` of the admins and the members, both selecting the key and the e-mail as values. */
const roleUnion = (name: string, columns: Record<string, unknown>) =>
  bounded(
    name,
    (db, ctx) => {
      const part = (role: string) =>
        teamMembers(db, ctx).where('members.role', '=', role).select(['members.id as id', 'members.email as email']);

      return part('admin').union(part('member'));
    },
    { key: 'id', columns, pagination: { perPage: 10, cursor: true } },
  );

const roleColumns = {
  id: column('id' as never).sortable(),
  email: column('email' as never).visible(MemberPolicy, 'viewEmails'),
};

/** Set operations whose other parts do not follow what the table changes in the first one. */
export const ROLE_UNIONS = {
  // For a user who may not see e-mails, one value goes and `name` comes: the other part's e-mail lands under `name`.
  added: roleUnion('union-added', { ...roleColumns, name: column('members.name') }),
  // The table gives the first part its names, which are the other part's: nothing is changed by position.
  firstSelectsNothing: bounded(
    'union-first-selects-nothing',
    (db, ctx) => teamMembers(db, ctx).union(teamMembers(db, ctx).select(['members.id', 'members.name'])),
    {
      columns: { id: column('members.id').sortable(), name: column('members.name') },
      pagination: { perPage: 10, cursor: true },
    },
  ),
  // Nothing to add: only the hidden value goes.
  leftOut: roleUnion('union-left-out', roleColumns),
} as const;

/** Base queries with an `orderBy()` of their own — the table's order while the URL names none. */
const ordered = (
  name: string,
  query: (db: Connection<any>, ctx: TeamContext) => unknown,
  overrides: Record<string, unknown> = {},
) => bounded(name, query, { defaultSort: 'name', ...overrides });

const cursorPages = { pagination: { perPage: 2, cursor: true } };

const newest = (db: Connection<any>, ctx: TeamContext) => teamMembers(db, ctx).orderBy('members.created_at', 'desc');

const emailColumns = {
  id: column('members.id').sortable(),
  name: column('members.name').sortable().searchable(),
  email: column('members.email').visible(MemberPolicy, 'viewEmails').sortable(),
};

/** The same base as an offset table and as a cursor one. */
const bothPages = (
  name: string,
  query: (db: Connection<any>, ctx: TeamContext) => unknown,
  overrides: Record<string, unknown> = {},
) => ({
  offset: ordered(name, query, overrides),
  cursor: ordered(`${name}-cursor`, query, { ...overrides, ...cursorPages }),
});

const teams = (db: Connection<any>) => db.selectFrom('teams');

const teamShape = (columns: Record<string, unknown>) => ({
  key: 'teams.id',
  columns: { id: column('teams.id').sortable(), name: column('teams.name').sortable(), ...columns },
  filters: {},
});

const gauges = (db: Connection<any>, ctx: TeamContext) =>
  db.selectFrom('gauges' as never).where('gauges.team_id' as never, '=', ctx.team as never) as any;

const gaugeShape = (table = 'gauges') => ({
  key: `${table}.id`,
  columns: { id: column(`${table}.id` as never).sortable(), name: column(`${table}.name` as never).sortable() },
  filters: {},
});

const contactShape = {
  columns: {
    id: column('members.id').sortable(),
    name: column('members.name').sortable(),
    contact: column('contact' as never).visible(MemberPolicy, 'viewEmails'),
  },
};

const emailShape = (source: string) => ({
  key: `${source}.id`,
  columns: {
    id: column(`${source}.id` as never).sortable(),
    name: column(`${source}.name` as never).sortable(),
    email: column(`${source}.email` as never).visible(MemberPolicy, 'viewEmails'),
  },
  filters: {},
});

/** A plugin of an app that renames a column in the statement, as a naming plugin does. */
const renaming = {
  transformQuery: ({ node }: { node: unknown }) =>
    JSON.parse(JSON.stringify(node), (_key, value) =>
      value?.kind === 'IdentifierNode' && value.name === 'lastSeenAt' ? { ...value, name: 'last_seen_at' } : value,
    ),
  transformResult: async ({ result }: { result: unknown }) => result,
};

export const ORDERED = {
  newest: bothPages('ordered', newest),
  implicit: bothPages('ordered-implicit', newest, {
    columns: { id: column('members.id'), name: column('members.name').sortable().searchable() },
    defaultSort: undefined,
  }),
  seenAsc: bothPages('ordered-seen-asc', (db, ctx) => teamMembers(db, ctx).orderBy('members.last_seen_at', 'asc')),
  seenDesc: bothPages('ordered-seen-desc', (db, ctx) => teamMembers(db, ctx).orderBy('members.last_seen_at', 'desc')),
  seenDescLast: bothPages('ordered-seen-desc-last', (db, ctx) =>
    teamMembers(db, ctx).orderBy('members.last_seen_at', (o) => o.desc().nullsLast()),
  ),
  seenAscFirst: bothPages('ordered-seen-asc-first', (db, ctx) =>
    teamMembers(db, ctx).orderBy('members.last_seen_at', (o) => o.asc().nullsFirst()),
  ),
  two: bothPages('ordered-two', (db, ctx) =>
    teamMembers(db, ctx).orderBy('members.role', 'asc').orderBy('members.created_at', 'desc'),
  ),
  byKey: bothPages('ordered-by-key', (db, ctx) => teamMembers(db, ctx).orderBy('members.id', 'desc')),
  oldest: bothPages('ordered-oldest', (db, ctx) => teamMembers(db, ctx).orderBy('members.created_at', 'asc')),
  /** A value the query selects, which the file leaves out. */
  size: bothPages('ordered-size', (db) => teams(db).withCount('members', { as: 'size' }).orderBy('size'), {
    ...teamShape({ size: column('size').sortable() }),
    export: {
      csv: exportCsv().authorize(() => true),
      bare: exportCsv()
        .authorize(() => true)
        .columns(['id', 'name']),
    },
  }),
  hiddenSize: bothPages('ordered-hidden-size', (db) => teams(db).withCount('members', { as: 'size' }).orderBy('size'), {
    ...teamShape({ size: column('size').visible(MemberPolicy, 'viewEmails') }),
  }),
  grouped: bothPages(
    'ordered-grouped',
    (db) =>
      teams(db)
        .innerJoin('members', 'members.team_id', 'teams.id')
        .groupBy(['teams.id', 'teams.name'])
        .select((eb) => eb.fn.count('members.id').as('size'))
        .orderBy('size'),
    teamShape({}),
  ),
  hidden: bothPages('ordered-hidden', (db, ctx) => teamMembers(db, ctx).orderBy('members.email', 'desc'), {
    columns: emailColumns,
  }),
  raw: bothPages('ordered-raw', (db, ctx) => teamMembers(db, ctx).orderBy(sql`lower(members.name) desc`)),
  distinct: bothPages('ordered-distinct', (db, ctx) => teamMembers(db, ctx).distinct().orderBy('members.name', 'desc')),
  union: ordered(
    'ordered-union',
    (db, ctx) => {
      const one = () => teamMembers(db, ctx).select(['members.id as id', 'members.name as name']);

      return one().union(one()).orderBy('name', 'desc');
    },
    {
      key: 'id',
      columns: { id: column('id' as never).sortable(), name: column('name' as never).sortable() },
      defaultSort: 'id',
      filters: {},
      ...cursorPages,
    },
  ),
  limit: bothPages('ordered-limit', (db, ctx) => newest(db, ctx).limit(2)),
  distinctOn: bothPages('ordered-distinct-on', (db, ctx) =>
    teamMembers(db, ctx).distinctOn('members.role').orderBy('members.role').orderBy('members.id', 'desc'),
  ),
  // Column types a cursor cannot hold, as a column, under another name and through a derived table.
  gaugeFlavor: bothPages('ordered-gauge-flavor', (db, ctx) => gauges(db, ctx).orderBy('gauges.flavor'), gaugeShape()),
  gaugeRatio: bothPages('ordered-gauge-ratio', (db, ctx) => gauges(db, ctx).orderBy('gauges.ratio'), gaugeShape()),
  gaugeAlias: bothPages(
    'ordered-gauge-alias',
    (db, ctx) => gauges(db, ctx).select('gauges.ratio as v').orderBy('v'),
    gaugeShape(),
  ),
  gaugeDerived: bothPages(
    'ordered-gauge-derived',
    (db, ctx) =>
      db
        .selectFrom(gauges(db, ctx).select(['gauges.id', 'gauges.name', 'gauges.ratio']).as('rows'))
        .orderBy('rows.ratio' as never),
    gaugeShape('rows'),
  ),
  gaugeBig: bothPages('ordered-gauge-big', (db, ctx) => gauges(db, ctx).orderBy('gauges.big'), gaugeShape()),
  laterHidden: bothPages(
    'ordered-later-hidden',
    (db, ctx) => teamMembers(db, ctx).orderBy('members.role').orderBy('members.email', 'desc'),
    { columns: emailColumns },
  ),
  contact: bothPages(
    'ordered-contact',
    (db, ctx) => teamMembers(db, ctx).select('members.email as contact').orderBy('members.email', 'desc'),
    contactShape,
  ),
  computedContact: bothPages(
    'ordered-computed-contact',
    (db, ctx) =>
      teamMembers(db, ctx)
        .select((eb) => eb.fn('lower', ['members.email']).as('contact'))
        .orderBy('members.email', 'desc'),
    contactShape,
  ),
  subquery: ordered(
    'ordered-subquery',
    (db, ctx) =>
      teamMembers(db, ctx).orderBy(
        (eb) => eb.selectFrom('members as other').select('other.email').whereRef('other.id', '=', 'members.id'),
        'desc',
      ),
    { columns: emailColumns },
  ),
  rawHidden: ordered('ordered-raw-hidden', (db, ctx) => teamMembers(db, ctx).orderBy(sql`lower(members.email) desc`), {
    columns: emailColumns,
  }),
  counted: bothPages(
    'ordered-counted',
    (db) => teams(db).withCount('members', { as: 'size' }).orderBy('size'),
    teamShape({ size: column('size'), secretive: column('teams.name').visible(MemberPolicy, 'viewEmails') }),
  ),
  distinctOnHidden: ordered(
    'ordered-distinct-on-hidden',
    (db, ctx) => teamMembers(db, ctx).distinctOn('members.role').orderBy('members.role', 'desc').orderBy('members.email', 'desc'),
    {
      columns: { id: column('members.id'), name: column('members.name'), email: emailColumns.email },
      defaultSort: undefined,
    },
  ),
  rawLimit: ordered('ordered-raw-limit', (db, ctx) => newest(db, ctx).modifyEnd(sql`limit 2`), cursorPages),
  /** An order by a value only a file shows. */
  exportOnly: bothPages('ordered-export-only', (db) => teams(db).withCount('members', { as: 'size' }).orderBy('size'), {
    ...teamShape({ size: column('size').exportOnly() }),
  }),
  /** An e-mail under a name of its own, out of a derived table. */
  derivedTwin: bothPages(
    'ordered-derived-twin',
    (db, ctx) =>
      db
        .selectFrom(
          teamMembers(db, ctx)
            .select(['members.id', 'members.name', 'members.email'])
            .select((eb) => eb.fn('lower', ['members.email']).as('lower_email'))
            .as('rows'),
        )
        .orderBy('rows.lower_email', 'desc'),
    emailShape('rows'),
  ),
  derivedRaw: bothPages(
    'ordered-derived-raw',
    (db, ctx) =>
      db
        .selectFrom(
          teamMembers(db, ctx)
            .select(['members.id', 'members.name', 'members.email'])
            .select(sql<string>`lower(members.email)`.as('lower_email'))
            .as('rows'),
        )
        .orderBy('rows.lower_email', 'desc'),
    emailShape('rows'),
  ),
  secondAlias: bothPages(
    'ordered-second-alias',
    (db, ctx) => teamMembers(db, ctx).innerJoin('members as buddy', 'buddy.id', 'members.id').orderBy('buddy.email', 'desc'),
    { columns: emailColumns },
  ),
  withTwin: bothPages(
    'ordered-with-twin',
    (db, ctx) =>
      db
        .with('recent', (inner) =>
          inner
            .selectFrom('members')
            .where('members.team_id', '=', ctx.team)
            .select(['members.id', 'members.name', 'members.email', 'members.email as copy']),
        )
        .selectFrom('recent' as never)
        .orderBy('recent.copy' as never, 'desc'),
    emailShape('recent'),
  ),
  rawDirection: bothPages(
    'ordered-raw-direction',
    (db, ctx) => teamMembers(db, ctx).orderBy('members.role', sql`asc, members.email desc`),
    { columns: emailColumns },
  ),
  rawValue: bothPages(
    'ordered-raw-value',
    (db, ctx) =>
      teamMembers(db, ctx)
        .select(sql<string>`lower(members.email)`.as('contact'))
        .orderBy('members.email', 'desc'),
    contactShape,
  ),
  byHiddenName: bothPages(
    'ordered-by-hidden-name',
    (db, ctx) => teamMembers(db, ctx).select('members.email as contact').orderBy('contact', 'desc'),
    contactShape,
  ),
  /** A hidden value read out of a derived table: nothing tells which columns it ranks like. */
  derivedValue: bothPages(
    'ordered-derived-value',
    (db, ctx) =>
      teamMembers(db, ctx)
        .select((eb) =>
          eb
            // Names without a table: only the derived table itself says that they are not columns of one.
            .selectFrom(eb.selectFrom('members as other').select(['other.id as other_id', 'other.email as e']).as('d'))
            .select('e')
            .whereRef('other_id' as never, '=', 'members.id')
            .as('contact'),
        )
        .orderBy('members.created_at', 'desc'),
    contactShape,
  ),
  /** A column of a self-join that the table shows, beside a hidden one of the same name. */
  selfJoin: bothPages(
    'ordered-self-join',
    (db, ctx) => teamMembers(db, ctx).innerJoin('members as boss', 'boss.id', 'members.id').orderBy('boss.email', 'desc'),
    { columns: { ...emailColumns, boss: column('boss.email' as never).sortable() } },
  ),
  /** A column the table does not define, beside a hidden one. */
  undefinedColumn: bothPages('ordered-undefined-column', newest, { columns: emailColumns }),
  /** A `with()` of a table's name, with a column that table does not have. */
  withShadow: bothPages(
    'ordered-with-shadow',
    (db, ctx) =>
      db
        .with('teams', (inner) =>
          inner
            .selectFrom('members')
            .where('members.team_id', '=', ctx.team)
            .select(['members.id', 'members.name', 'members.created_at as extra']),
        )
        .selectFrom('teams')
        .orderBy('teams.extra' as never, 'desc'),
    teamShape({}),
  ),
  /** A float seen through a `with()`, where its type cannot be read. */
  gaugeWith: ordered(
    'ordered-gauge-with',
    (db, ctx) =>
      db
        .with('g', (inner) =>
          inner
            .selectFrom('gauges' as never)
            .selectAll()
            .where('team_id' as never, '=', ctx.team as never),
        )
        .selectFrom('g' as never)
        .orderBy('g.ratio' as never),
    {
      key: 'g.id',
      columns: { id: column('g.id' as never), name: column('g.name' as never).sortable() },
      filters: {},
      ...cursorPages,
    },
  ),
  frontModifier: bothPages('ordered-front-modifier', (db, ctx) => newest(db, ctx).modifyFront(sql`/* hint */`)),
  /** A `distinct on` written as raw SQL: the order chooses the row of each role. */
  frontDistinct: ordered('ordered-front-distinct', (db, ctx) =>
    teamMembers(db, ctx)
      .orderBy('members.role')
      .orderBy('members.created_at', 'desc')
      .modifyFront(sql`distinct on (members.role)`),
  ),
  endModifier: bothPages(
    'ordered-end-modifier',
    (db, ctx) =>
      teamMembers(db, ctx)
        .orderBy('members.email', 'desc')
        .modifyEnd(sql`/* bound */`),
    { columns: emailColumns },
  ),
  keptExportOnly: bothPages(
    'ordered-kept-export-only',
    (db) =>
      teams(db)
        .withCount('members', { as: 'size' })
        .orderBy('size')
        .modifyEnd(sql`/* bound */`),
    teamShape({ size: column('size').exportOnly() }),
  ),
  keptHidden: bothPages(
    'ordered-kept-hidden',
    (db) =>
      teams(db)
        .withCount('members', { as: 'size' })
        .orderBy('size')
        .modifyEnd(sql`/* bound */`),
    teamShape({ size: column('size').visible(MemberPolicy, 'viewEmails') }),
  ),
  /** A hidden column goes by the name of a column of the source the order names. */
  hiddenName: bothPages('ordered-hidden-name', (db, ctx) => teamMembers(db, ctx).orderBy('role' as never, 'desc'), {
    columns: { ...emailColumns, role: column('members.email' as never).visible(MemberPolicy, 'viewEmails') },
  }),
  hiddenAlias: bothPages('ordered-hidden-alias', (db, ctx) => teamMembers(db, ctx).orderBy('contact' as never, 'desc'), {
    columns: { ...emailColumns, contact: column('members.email' as never).visible(MemberPolicy, 'viewEmails') },
  }),
  /** A column only a file has goes by the name of another column of the source. */
  exportName: bothPages('ordered-export-name', (db, ctx) => teamMembers(db, ctx).orderBy('role' as never, 'desc'), {
    columns: { ...emailColumns, role: column('members.email' as never).exportOnly() },
  }),
  /** A hidden count reads none of the columns it counts. */
  besideCount: bothPages(
    'ordered-beside-count',
    (db, ctx) =>
      teamMembers(db, ctx)
        .select((eb) =>
          eb
            .selectFrom('teams')
            .select((inner) => inner.fn.countAll().as('count'))
            .whereRef('teams.id', '=', 'members.team_id')
            .as('contact'),
        )
        .orderBy('members.created_at', 'desc'),
    contactShape,
  ),
  /** The query selects a column of the table itself. */
  selectsColumn: bothPages(
    'ordered-selects-column',
    (db, ctx) => teamMembers(db, ctx).select('members.created_at').orderBy('created_at', 'desc'),
    { columns: { ...emailColumns, created_at: column('members.created_at') } },
  ),
  /** The same column under its own name. */
  exportSame: bothPages('ordered-export-same', (db, ctx) => teamMembers(db, ctx).orderBy('created_at', 'desc'), {
    columns: { ...emailColumns, created_at: column('members.created_at').exportOnly() },
  }),
  /** The whole row of the table as one value: which columns it reads is not said. */
  wholeRow: bothPages(
    'ordered-whole-row',
    (db, ctx) =>
      teamMembers(db, ctx)
        .select((eb) => eb.fn.toJson('members').as('contact'))
        .orderBy('members.email', 'desc'),
    contactShape,
  ),
  /** A `with()` under a table's name in another case, which SQLite reads for that name. */
  withCase: bothPages(
    'ordered-with-case',
    (db, ctx) =>
      db
        .with('Teams', (inner) =>
          inner
            .selectFrom('members')
            .where('members.team_id', '=', ctx.team)
            .select(['members.id', 'members.name', 'members.email', 'members.email as copy']),
        )
        .selectFrom('teams')
        .orderBy('teams.copy' as never, 'desc'),
    emailShape('teams'),
  ),
  derivedNames: bothPages(
    'ordered-derived-names',
    (db, ctx) =>
      db
        .selectFrom(
          teamMembers(db, ctx)
            .select(['members.id'])
            .select((eb) => eb.fn('lower', ['members.email']).as('low'))
            .as('rows'),
        )
        .innerJoin('members', 'members.id', 'rows.id')
        .select('rows.low as contact' as never)
        .orderBy('members.email', 'desc'),
    contactShape,
  ),
  derivedBare: bothPages(
    'ordered-derived-bare',
    (db, ctx) =>
      db
        .selectFrom(
          teamMembers(db, ctx)
            .select(['members.id as tid'])
            .select((eb) => eb.fn('lower', ['members.email']).as('low'))
            .as('rows'),
        )
        .innerJoin('members', 'members.id', 'rows.tid')
        .select('low as contact' as never)
        .orderBy('members.email', 'desc'),
    contactShape,
  ),
  withValue: bothPages(
    'ordered-with-value',
    (db, ctx) =>
      db
        .with('twin', (inner) =>
          inner
            .selectFrom('members')
            .select('members.id')
            .select((eb) => eb.fn('lower', ['members.email']).as('low')),
        )
        .selectFrom('members')
        .where('members.team_id', '=', ctx.team)
        .select((eb: any) => eb.selectFrom('twin').select('twin.low').whereRef('twin.id', '=', 'members.id').as('contact'))
        .orderBy('members.email', 'desc'),
    contactShape,
  ),
  rawBesideHidden: bothPages(
    'ordered-raw-beside-hidden',
    (db, ctx) =>
      teamMembers(db, ctx)
        .select(sql<string>`lower(members.email)`.as('contact'))
        .orderBy('members.email', 'desc'),
    { columns: { ...contactShape.columns, position: column('members.role').visible(MemberPolicy, 'viewEmails') } },
  ),
  bareValue: bothPages(
    'ordered-bare-value',
    (db, ctx) =>
      db
        .selectFrom(
          teamMembers(db, ctx)
            .select(['members.id', 'members.name', 'members.email'])
            .select((eb) => eb.fn('lower', ['members.email']).as('low'))
            .as('rows'),
        )
        .orderBy('low' as never, 'desc'),
    emailShape('rows'),
  ),
  joinedValue: bothPages(
    'ordered-joined-value',
    (db, ctx) =>
      teamMembers(db, ctx)
        .innerJoin(
          db
            .selectFrom('members')
            .select('members.id as tid')
            .select((eb) => eb.fn('lower', ['members.email']).as('low'))
            .as('twin'),
          'twin.tid',
          'members.id',
        )
        .orderBy('low' as never, 'desc'),
    { columns: emailColumns },
  ),
  /** A `distinctOn()` without an order of its own. */
  distinctUnordered: ordered('ordered-distinct-unordered', (db, ctx) => teamMembers(db, ctx).distinctOn('members.role')),
  /** The order depends on who asks. */
  byUser: ordered(
    'ordered-by-user',
    // Another column per user, in one direction: only the order's own names tell the cursors apart.
    (db, ctx) => teamMembers(db, ctx).orderBy(ctx.user.admin ? 'members.created_at' : 'members.name', 'desc'),
    cursorPages,
  ),
  renamed: bothPages(
    'ordered-renamed',
    (db, ctx) => (teamMembers(db, ctx).orderBy('members.lastSeenAt' as never, 'desc') as any).withPlugin(renaming),
    {
      columns: {
        id: column('members.id').sortable(),
        name: column('members.name').sortable(),
        seen: column('members.lastSeenAt' as never).visible(MemberPolicy, 'viewEmails'),
      },
    },
  ),
  stopAtKey: ordered(
    'ordered-stop-at-key',
    (db, ctx) =>
      teamMembers(db, ctx)
        .orderBy('members.id', 'desc')
        .orderBy(sql`coalesce(1, 2)`),
    cursorPages,
  ),
  aliasName: bothPages('ordered-alias-name', (db, ctx) => teamMembers(db, ctx).orderBy('joined' as never, 'desc'), {
    columns: {
      id: column('members.id').sortable(),
      name: column('members.name').sortable(),
      joined: column('members.created_at'),
    },
  }),
  cte: bothPages(
    'ordered-cte',
    (db, ctx) =>
      db
        .with('recent', (inner) => inner.selectFrom('members').selectAll().where('members.team_id', '=', ctx.team))
        .selectFrom('recent' as never)
        .orderBy('recent.created_at' as never, 'desc'),
    {
      key: 'recent.id',
      columns: { id: column('recent.id' as never).sortable(), name: column('recent.name' as never).sortable() },
      filters: {},
    },
  ),
} as const;

const orderedTables = (): DataTable[] =>
  Object.values(ORDERED).flatMap((entry) => ('offset' in entry ? [entry.offset, entry.cursor] : [entry]));

/** The page of one bounded table. */
function boundedPage(table: DataTable) {
  const request = defineRequest({ query: table.query });

  return class extends Controller {
    static request = request;
    static inject = [DataTables] as const;
    readonly #tables: DataTables;

    constructor(tables: DataTables) {
      super();
      this.#tables = tables;
    }

    async handle(ctx: ContextOf<typeof request> & Authenticated & { team: number }) {
      return this.json({ table: await this.#tables.resolve(table, ctx as never) });
    }
  };
}

export const ProtectedRequest = defineRequest({ query: ProtectedTable.query });

export class ProtectedPage extends Controller {
  static request = ProtectedRequest;
  readonly #tables: DataTables;

  constructor(tables: DataTables) {
    super();
    this.#tables = tables;
  }

  async handle(ctx: ContextOf<typeof ProtectedRequest> & Authenticated & { team: number }) {
    return this.json({ table: await this.#tables.resolve(ProtectedTable, ctx) });
  }
}

export const MembersRequest = defineRequest({ query: MembersTable.query });
export const FeedRequest = defineRequest({ query: FeedTable.query });
export const LeakyRequest = defineRequest({ query: LeakyTable.query });
export const WithTeamRequest = defineRequest({ query: WithTeamTable.query });
export const TeamsRequest = defineRequest({ query: TeamsTable.query });
export const TeamFilterRequest = defineRequest({ query: TeamFilterTable.query });
export const RoleOptionsRequest = defineRequest({ query: RoleOptionsTable.query });

/** The page: the table as JSON (the page protocol is the http package's — here the prop alone). */
export class MembersPage extends Controller {
  static request = MembersRequest;
  readonly #tables: DataTables;

  constructor(tables: DataTables) {
    super();
    this.#tables = tables;
  }

  async handle(ctx: ContextOf<typeof MembersRequest> & Authenticated & { team: number }) {
    return this.json({ members: await this.#tables.resolve(MembersTable, ctx) });
  }
}

export class FeedPage extends Controller {
  static request = FeedRequest;
  readonly #tables: DataTables;

  constructor(tables: DataTables) {
    super();
    this.#tables = tables;
  }

  async handle(ctx: ContextOf<typeof FeedRequest> & Authenticated & { team: number }) {
    return this.json({ feed: await this.#tables.resolve(FeedTable, ctx) });
  }
}

export class FeedCopyPage extends Controller {
  static request = FeedRequest;
  readonly #tables: DataTables;

  constructor(tables: DataTables) {
    super();
    this.#tables = tables;
  }

  async handle(ctx: ContextOf<typeof FeedRequest> & Authenticated & { team: number }) {
    return this.json({ feed: await this.#tables.resolve(FeedCopyTable, ctx) });
  }
}

export class LeakyPage extends Controller {
  static request = LeakyRequest;
  readonly #tables: DataTables;

  constructor(tables: DataTables) {
    super();
    this.#tables = tables;
  }

  async handle(ctx: ContextOf<typeof LeakyRequest> & Authenticated & { team: number }) {
    return this.json({ leaky: await this.#tables.resolve(LeakyTable, ctx) });
  }
}

export class WithTeamPage extends Controller {
  static request = WithTeamRequest;
  readonly #tables: DataTables;

  constructor(tables: DataTables) {
    super();
    this.#tables = tables;
  }

  async handle(ctx: ContextOf<typeof WithTeamRequest> & Authenticated & { team: number }) {
    return this.json({ members: await this.#tables.resolve(WithTeamTable, ctx) });
  }
}

export class TeamFilterPage extends Controller {
  static request = TeamFilterRequest;
  readonly #tables: DataTables;

  constructor(tables: DataTables) {
    super();
    this.#tables = tables;
  }

  async handle(ctx: ContextOf<typeof TeamFilterRequest> & Authenticated & { team: number }) {
    return this.json({ teams: await this.#tables.resolve(TeamFilterTable, ctx) });
  }
}

export class RoleOptionsPage extends Controller {
  static request = RoleOptionsRequest;
  readonly #tables: DataTables;

  constructor(tables: DataTables) {
    super();
    this.#tables = tables;
  }

  async handle(ctx: ContextOf<typeof RoleOptionsRequest> & Authenticated & { team: number }) {
    return this.json({ members: await this.#tables.resolve(RoleOptionsTable, ctx) });
  }
}

export class TeamsPage extends Controller {
  static request = TeamsRequest;
  readonly #tables: DataTables;

  constructor(tables: DataTables) {
    super();
    this.#tables = tables;
  }

  async handle(ctx: ContextOf<typeof TeamsRequest> & Authenticated & { team: number }) {
    return this.json({ teams: await this.#tables.resolve(TeamsTable, ctx) });
  }
}

/** The export, answered from inside a transaction the controller opened — its later batches run after it finished. */
export class ExportInTransaction extends Controller {
  readonly #tables: DataTables;
  readonly #connections: Connections;

  constructor(tables: DataTables, connections: Connections) {
    super();
    this.#tables = tables;
    this.#connections = connections;
  }

  handle(ctx: HttpContext<Authenticated & { team: number }>) {
    return this.#connections.transaction(() =>
      this.#tables.export(MembersTable.definition, 'csv', ctx as unknown as HttpContext),
    );
  }
}

/** A page that forgot the table's query schema. */
export class NoSchemaPage extends Controller {
  readonly #tables: DataTables;

  constructor(tables: DataTables) {
    super();
    this.#tables = tables;
  }

  async handle(ctx: HttpContext<Authenticated & { team: number }>) {
    return this.json({ members: await this.#tables.resolve(MembersTable, ctx) });
  }
}

/** The members table on a page whose request, not its registrar, holds the admin check: the endpoints have to carry it. */
export const AdminMembersRequest = defineRequest({
  query: MembersTable.query,
  authorize: (ctx) => (ctx as unknown as { user: TestUser }).user.admin === true,
});

export class AdminMembersPage extends Controller {
  static request = AdminMembersRequest;
  readonly #tables: DataTables;

  constructor(tables: DataTables) {
    super();
    this.#tables = tables;
  }

  async handle(ctx: ContextOf<typeof AdminMembersRequest> & Authenticated & { team: number }) {
    return this.json({ members: await this.#tables.resolve(MembersTable, ctx) });
  }
}

/** No `.authorize()` on its action, bulk action or export, and none on the table: the page's request alone says who may use it. */
export const AdminOnlyTable = defineTable({
  name: 'admin-only',
  query: (db, ctx: TeamContext) => db.selectFrom('members').where('members.team_id', '=', ctx.team),
  key: 'members.id',
  columns: { name: column('members.name').sortable() },
  actions: { deactivate: action(Deactivate) },
  bulk: { deactivate: bulk(DeactivateMany).max(5) },
  export: { csv: exportCsv().onExport(RecordExport) },
});

/** The admin check sits in the request of the page alone — not on the registrar, not on the table. */
export const AdminOnlyRequest = defineRequest({
  query: AdminOnlyTable.query,
  authorize: (ctx) => (ctx as unknown as { user: TestUser }).user.admin === true,
});

export class AdminOnlyPage extends Controller {
  static request = AdminOnlyRequest;
  readonly #tables: DataTables;

  constructor(tables: DataTables) {
    super();
    this.#tables = tables;
  }

  async handle(ctx: ContextOf<typeof AdminOnlyRequest> & Authenticated & { team: number }) {
    return this.json({ adminOnly: await this.#tables.resolve(AdminOnlyTable, ctx) });
  }
}

/** A page that shows nothing: it only gives a table with endpoints a route to hang them on. */
export class StubPage extends Controller {
  handle() {
    return this.json({});
  }
}

/** The pages the tables are attached to in the app, by the table's name — the endpoints are under them. */
const PAGE_PATHS: Readonly<Record<string, string>> = {
  members: '/members',
  scoped: '/scoped',
  'scoped-teams': '/scoped-teams',
  feed: '/feed',
  'feed-copy': '/feed-copy',
  leaky: '/leaky',
  'with-team': '/with-team',
  teams: '/teams',
  'team-filter': '/team-filter',
  'role-options': '/role-options',
  ledger: '/ledger',
  named: '/named',
  'exports-only': '/export-links',
  small: '/small',
  audited: '/audited',
  'by-email': '/by-email',
  'by-email-bulk': '/by-email-bulk',
  localized: '/localized',
  'file-columns': '/file-columns',
  guarded: '/guarded',
  active: '/active',
  input: '/input',
  probed: '/probed',
  'admin-only': '/admin-only',
  protected: '/protected',
  ...Object.fromEntries(
    [...[BOUNDED, GROUPED, ROLE_UNIONS].flatMap((tables) => Object.values(tables)), ...orderedTables()].map(({ definition }) => [
      definition.name,
      `/${definition.name}`,
    ]),
  ),
};

/** The URL of an endpoint of `table` in the app, for the page the table is attached to: `endpoint(MembersTable, 'action', 'deactivate')`. */
export function endpoint(table: DataTable, kind: 'action' | 'bulk' | 'export', name: string, team = 1): string {
  const page = PAGE_PATHS[table.definition.name];

  if (page === undefined) throw new Error(`The fixture app has no page for the table '${table.definition.name}'.`);
  const segment = kind === 'action' ? 'actions' : kind === 'bulk' ? 'bulk' : 'export';

  return `/teams/${team}${page}/_tables/${table.definition.name}/${segment}/${name}`;
}

const routes = openRoutes((Route) => {
  const team = Route.prefix('/teams/:team').middleware(acting);

  team.get('/members', MembersPage).attach(MembersTable.endpoints());
  // The same table on a second page, whose request decides who may see it: its endpoints answer only an admin of the team.
  team.prefix('/in/:role').get('/members', AdminMembersPage).attach(MembersTable.endpoints());
  team.get('/scoped', ScopedPage).attach(ScopedTable.endpoints());
  team.get('/scoped-teams', ScopedTeamsPage).attach(ScopedTeamsTable.endpoints());
  team.get('/scoped-links', ExportLinksPage).attach(ScopedTable.endpoints());
  team.get('/feed', FeedPage).attach(FeedTable.endpoints());
  team.get('/feed-copy', FeedCopyPage).attach(FeedCopyTable.endpoints());
  team.get('/leaky', LeakyPage).attach(LeakyTable.endpoints());
  team.get('/with-team', WithTeamPage).attach(WithTeamTable.endpoints());
  team.get('/teams', TeamsPage).attach(TeamsTable.endpoints());
  team.get('/team-filter', TeamFilterPage).attach(TeamFilterTable.endpoints());
  team.get('/role-options', RoleOptionsPage).attach(RoleOptionsTable.endpoints());
  // Reads the table without a query schema in its request.
  team.get('/no-schema', NoSchemaPage).attach(MembersTable.endpoints());
  team.get('/export-in-transaction', ExportInTransaction);
  team.get('/ledger', StubPage).attach(LedgerTable.endpoints());
  team.get('/named', StubPage).attach(NamedTable.endpoints());
  team.get('/export-links', ExportLinksPage).attach(ExportsOnlyTable.endpoints());
  team.get('/guarded-links', ExportLinksPage).attach(GuardedTable.endpoints());
  team.get('/small', StubPage).attach(SmallExportTable.endpoints());
  team.get('/audited', StubPage).attach(AuditedTable.endpoints());
  team.get('/by-email', StubPage).attach(ByEmailTable.endpoints());
  team.get('/by-email-bulk', StubPage).attach(ByEmailBulkTable.endpoints());
  team.get('/localized', LocalizedPage).attach(LocalizedTable.endpoints());
  team.get('/file-columns', FileColumnsPage).attach(FileColumnsTable.endpoints());
  team.get('/hidden-sort', HiddenSortPage).attach(HiddenSortTable.endpoints());
  team.get('/guarded', GuardedPage).attach(GuardedTable.endpoints());
  team.get('/active', StubPage).attach(ActiveTable.endpoints());
  team.get('/input', StubPage).attach(InputTable.endpoints());
  // A parameter in the page's path: the endpoints under it carry it, too.
  team.get('/views/:view', MembersPage).attach(MembersTable.endpoints());
  Route.prefix('/bound/:team')
    .middleware(acting)
    .bind('team', TeamRepository)
    .authorize(() => true)
    .get('/members', MembersPage)
    .attach(MembersTable.endpoints());
  team.get('/admin-only', AdminOnlyPage).attach(AdminOnlyTable.endpoints());
  team.get('/protected', ProtectedPage).attach(ProtectedTable.endpoints());
  for (const table of [...[BOUNDED, GROUPED, ROLE_UNIONS].flatMap((tables) => Object.values(tables)), ...orderedTables()])
    team.get(`/${table.definition.name}`, boundedPage(table)).attach(table.endpoints());
  team
    .middleware(traced('registrar'))
    .get('/probed', StubPage)
    .attach(
      ProbedTable.endpoints({
        export: { middleware: [traced('export-first'), traced('export-second')] },
        bulk: { middleware: [traced('bulk')] },
        action: { middleware: [traced('action')] },
      }),
    );
  // A path that holds the word `export`: the middleware follows the kind of endpoint, not the path. `all` runs on every kind.
  team
    .prefix('/export')
    .middleware(traced('registrar'))
    .get('/', StubPage)
    .attach(ProbedTable.endpoints({ middleware: [traced('all')], export: { middleware: [traced('export-first')] } }));
});

export interface TableTestApp {
  readonly application: Application;
  readonly connections: Connections;
  readonly recorder: Recorder;
  /** Every query since the app started (or since `queries.length = 0`). */
  readonly queries: QueryEvent[];
  request(
    path: string,
    init?: { user?: number; method?: string; json?: unknown; action?: boolean; form?: string; headers?: Record<string, string> },
  ): Promise<Response>;
  insert(
    rows: readonly Partial<{
      id: number;
      team_id: number;
      name: string;
      email: string;
      role: string;
      created_at: string;
      last_seen_at: string | null;
      active: boolean | null;
    }>[],
  ): Promise<void>;
  close(): Promise<void>;
}

/** A fresh database per app: SQLite in memory, or a new Postgres or MySQL database (dropped by `close()`). */
export async function freshDatabase(
  driver: TestDriver,
): Promise<{ env: Record<string, string>; drop: () => Promise<void>; url?: string }> {
  if (driver === 'sqlite')
    return { env: { DB_MANAGED: 'false', DB_DRIVER: 'sqlite', DB_DATABASE: ':memory:' }, drop: async () => {} };
  if (driver === 'mysql') return freshMysqlDatabase();
  const name = `marmeon_test_${process.env.MARMEON_TEST_DATABASE_TAG ?? 'untagged'}_${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}`;
  const admin = new Connections({ connections: { default: { driver: 'pgsql', url: PGSQL_URL! } }, root: '/', logger: silent });

  await sql`create database ${sql.id(name)}`.execute(admin.get());
  const url = new URL(PGSQL_URL!);

  url.pathname = `/${name}`;

  return {
    env: { DB_MANAGED: 'false', DB_DRIVER: 'pgsql', DB_URL: url.href, DB_POOL_MAX: '3' },
    drop: async () => {
      await sql`drop database ${sql.id(name)} with (force)`.execute(admin.get());
      await admin.destroy();
    },
  };
}

/**
 * A new MySQL database, dropped by `drop()`: the app selects it with `DB_DRIVER=mysql` and the address of the database.
 */
async function freshMysqlDatabase(): Promise<{ env: Record<string, string>; drop: () => Promise<void> }> {
  const name = `marmeon_test_${process.env.MARMEON_TEST_DATABASE_TAG ?? 'untagged'}_${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}`;
  const admin = new Connections({
    connections: { default: { driver: 'mysql', url: MYSQL_URL!, poolMax: 1, managed: false } },
    root: '/',
    logger: silent,
  });

  await sql`create database ${sql.id(name)} default character set utf8mb4 collate utf8mb4_0900_bin`.execute(admin.get());
  const url = new URL(MYSQL_URL!);

  url.pathname = `/${name}`;

  return {
    env: { DB_MANAGED: 'false', DB_DRIVER: 'mysql', DB_URL: url.href, DB_POOL_MAX: '3' },
    drop: async () => {
      await sql`drop database ${sql.id(name)}`.execute(admin.get());
      await admin.destroy();
    },
  };
}

/** Which middleware ran for a request to the endpoints of `ProbedTable`, in order. Cleared by the test that reads it. */
export const endpointTrace: string[] = [];

/**
 * Middleware that writes its name to `endpointTrace`; answers 429 when `x-test-block` names it and throws when `x-test-throw` does.
 */
export const traced = (name: string) =>
  defineMiddleware(`traced-${name}`, (ctx, next) => {
    endpointTrace.push(name);
    if (ctx.request.headers.get('x-test-block') === name) return new Response('Too Many Requests', { status: 429 });
    if (ctx.request.headers.get('x-test-throw') === name) throw new Error(`${name} failed`);

    return next();
  });

/** The team members of every test: Ada, Alan, Grace (protected by the policy) and Edsger in team 1, Mallory in team 2. */
export const MEMBERS = [
  {
    id: 1,
    team_id: 1,
    name: 'Ada',
    email: 'ada@example.com',
    role: 'admin',
    created_at: '2026-01-10 09:00:00',
    last_seen_at: '2026-10-01 10:00:00',
  },
  {
    id: 2,
    team_id: 1,
    name: 'Alan',
    email: 'alan@example.com',
    role: 'member',
    created_at: '2026-02-10 09:00:00',
    last_seen_at: null,
  },
  {
    id: 3,
    team_id: 1,
    name: 'Grace',
    email: 'grace@example.com',
    role: 'member',
    created_at: '2026-03-10 09:00:00',
    last_seen_at: '2026-10-03 10:00:00',
  },
  {
    id: 4,
    team_id: 1,
    name: 'Edsger',
    email: 'edsger@example.com',
    role: 'member',
    created_at: '2026-03-20 09:00:00',
    last_seen_at: null,
  },
  {
    id: 9,
    team_id: 2,
    name: 'Mallory',
    email: 'mallory@example.com',
    role: 'admin',
    created_at: '2026-01-01 09:00:00',
    last_seen_at: '2026-10-02 10:00:00',
  },
];

/** `translator: false` leaves the app without a `Translator`, as one without @marmeon/i18n. */
export async function tableApp(
  driver: TestDriver,
  options: { readonly translator?: boolean; readonly root?: string; readonly middleware?: MiddlewareClass<{}, {}>[] } = {},
): Promise<TableTestApp> {
  const database = await freshDatabase(driver);
  const recorder = new Recorder();
  const application = await createApplication(
    {
      // A test that runs startServer needs a root of its own, with the files of a build.
      root: options.root ?? tempDir('marmeon-table-app-'),
      discover: false,
      providers: [
        EncryptionServiceProvider,
        HttpServiceProvider,
        ServerServiceProvider,
        DatabaseServiceProvider,
        TableServiceProvider,
      ],
      modules: [defineModule({ name: 'table-test', routes })],
      ...(options.middleware ? { middleware: { global: options.middleware } } : {}),
    },
    {
      env: { ...database.env, APP_KEY: KEY, NODE_ENV: 'test', LOG_LEVEL: 'silent' },
      override: (container) => {
        container.instance(Logger, silent);
        container.instance(Recorder, recorder);
        // A translator speaking the request's `x-test-locale` (English without it).
        if (options.translator !== false)
          container.scoped(Translator, (scope) => {
            const locale = scope.make(IncomingRequest).headers.get('x-test-locale') ?? 'en';
            const messages: Record<string, Record<string, string>> = {
              en: { 'columns.name': 'Name', 'columns.role': 'Role' },
              de: { 'columns.name': 'Name', 'columns.role': '=Rolle' },
            };

            return { locale, has: (key) => key in messages[locale]!, text: (key) => messages[locale]![key] ?? key };
          });
        // The request's user for the policies: from the same header the `acting` middleware reads.
        container.scoped(Gate, (scope) => {
          const auth = {
            user: async () => USERS[Number(scope.make(IncomingRequest).headers.get('x-test-user'))],
          } as unknown as Auth;

          return new Gate(
            auth,
            withRequestGuard((Class) => scope.make(Class)),
          );
        });
      },
    },
  );
  const connections = application.container.make(Connections);

  await runMigration(connections, {
    up: (schema) =>
      schema.create('teams', (table) => {
        table.id();
        table.string('name');
      }),
  });
  await connections
    .get()
    .insertInto('teams')
    .values([
      { id: 1, name: 'Team one' },
      { id: 2, name: 'Team two' },
    ])
    .execute();
  await runMigration(connections, {
    up: (schema) =>
      schema.create('members', (table) => {
        table.id();
        table.foreignId('team_id').constrained();
        table.string('name');
        table.string('email');
        table.string('role');
        table.string('password').default('secret-hash');
        table.timestamp('created_at');
        table.timestamp('last_seen_at').nullable();
        table.boolean('active').nullable();
      }),
  });
  await runMigration(connections, {
    up: (schema) =>
      schema.create('ledger', (table) => {
        table.id();
        table.string('note');
        table.integer('qty');
        table.decimal('amount', 10, 2);
        table.boolean('paid');
        table.timestamp('booked_at');
        table.json('meta');
        table.string('formula');
      }),
  });
  // A composite primary key, for the grouped shapes: by hand, the schema builder declares one column.
  for (const statement of [
    sql`create table member_tags (team_id integer not null, tag varchar(20) not null, note varchar(20) not null, primary key (team_id, tag))`,
    sql`insert into member_tags (team_id, tag, note) values (1, 'x', 'a'), (1, 'y', 'b'), (1, 'z', 'b'), (2, 'x', 'a')`,
  ])
    await statement.execute(connections.get());
  // Column types the schema builder has no word for, and integers above 2^53: by hand as well.
  const [flavor, ratio] = { mysql: ["enum('b','a')", 'float'], pgsql: ['bytea', 'jsonb'], sqlite: ['blob', 'blob'] }[driver];

  for (const statement of [
    sql`create table gauges (id integer primary key, team_id integer not null, name varchar(20) not null, flavor ${sql.raw(flavor!)}, ratio ${sql.raw(ratio!)}, big bigint)`,
    sql`insert into gauges values (1, 1, 'Cy', 'b', '1.5', 9007199254740993), (2, 1, 'Abe', 'a', '2.5', 9007199254740995), (3, 1, 'Dee', 'a', '1.5', 9007199254740992), (4, 1, 'Bo', 'b', '3.5', 9007199254740994)`,
  ])
    await statement.execute(connections.get());
  const queries: QueryEvent[] = [];

  connections.onQuery((query) => void queries.push(query));
  const db = connections.get();
  const insert: TableTestApp['insert'] = async (rows) => {
    if (rows.length === 0) return;
    for (let at = 0; at < rows.length; at += 200)
      await db
        .insertInto('members')
        .values(rows.slice(at, at + 200) as never)
        .execute();
    // Postgres keeps its own counter for `id`, so it is set past the ids inserted above. An insert with an id moves MySQL's `auto_increment` on its own.
    if (driver === 'pgsql')
      await sql`select setval(pg_get_serial_sequence('members', 'id'), (select max(id) from members))`.execute(db);
  };

  await insert(MEMBERS);
  queries.length = 0;
  const kernel = createHttpKernel(application);

  return {
    application,
    connections,
    recorder,
    queries,
    request: async (path, init = {}) =>
      kernel.request(path, {
        method: init.method ?? 'GET',
        headers: {
          accept: 'application/json',
          ...(init.user === undefined ? {} : { 'x-test-user': String(init.user) }),
          ...(init.action ? { 'x-marmeon': PROTOCOL_VERSION, 'x-marmeon-action': 'true' } : {}),
          ...(init.json === undefined ? {} : { 'content-type': 'application/json' }),
          ...(init.form === undefined ? {} : { 'content-type': 'application/x-www-form-urlencoded' }),
          ...init.headers,
        },
        ...(init.json === undefined ? {} : { body: JSON.stringify(init.json) }),
        ...(init.form === undefined ? {} : { body: init.form }),
      }),
    insert,
    close: async () => {
      await application.shutdown();
      await database.drop();
    },
  };
}
