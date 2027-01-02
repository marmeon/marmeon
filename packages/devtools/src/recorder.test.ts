import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  Application,
  createApplication,
  defineModule,
  ErrorReports,
  ErrorSolutions,
  EventDispatcher,
  EventRegistry,
  Logger,
  type ErrorReport,
  type ErrorReporter,
  type ServiceProviderClass,
  type ModuleDefinition,
} from '@marmeon/core';
import { coreSolutions, messageBase, publishEnded, runWithJob, runWithRequest, runWithTask, trace } from '@marmeon/core/internal';
import { EventFake } from '@marmeon/core/testing';
import { channels } from '@marmeon/core/diagnostics';
import { Cache, CacheServiceProvider } from '@marmeon/cache';
import { CACHE_MIGRATION } from '@marmeon/cache/internal';
import { defineSchedule, Scheduler, SchedulerServiceProvider } from '@marmeon/scheduler';
import { CliServiceProvider, type CommandClass } from 'marmeon';
import { runMigration } from '@marmeon/database/internal';
import { Connections, Database, DatabaseServiceProvider, Migrator, sql, type Migration } from '@marmeon/database';
import { EncryptionServiceProvider, generateKey } from '@marmeon/encryption';
import { HttpServiceProvider, optional, SharedData, view } from '@marmeon/http';
import { html, Mailer, MailServiceProvider, type Mailable } from '@marmeon/mail';
import { Queue, QueueServiceProvider, type JobClass } from '@marmeon/queue';
import type { HttpContext, RouteDefinitions } from '@marmeon/router';
import { UrlLocales } from '@marmeon/router/internal';
import { createHttpKernel, ServerServiceProvider } from '@marmeon/server';
import * as v from 'valibot';
import { describe, expect, it, vi } from 'vitest';
import { DevtoolsStore, FileDevtoolsStore, type AnyEntry } from './index.ts';
import { MemoryDevtoolsStore } from './store.ts';
import { MAX_BATCH_ENTRIES, Recorder } from './recorder.ts';
import { enableDevtoolsForTests } from './test-opt-in.ts';
import type { DevtoolsTester } from './tester.ts';
import { DevtoolsServiceProvider } from './provider.ts';
import { workspaceTempDir } from '../../../scripts/test/temp-dir.js';
import { openRoutes } from './test-helpers/open-routes.ts';
import { PAGE_HEADER, PROTOCOL_VERSION } from '@marmeon/http/protocol';

const HASH = '$argon2id$v=19$m=19456,t=2,p=1$c2FsdHNhbHRzYWx0$aGFzaGhhc2hoYXNoaGFzaGhhc2hoYXNoaGFzaA';
const API_TOKEN = `marmeon_${randomBytes(30).toString('hex').slice(0, 48)}`;

class ReportJob {
  static readonly job = 'test.report';
  static readonly schema = v.object({ personId: v.number() });
  readonly #db: Database;
  constructor(db: Database) {
    this.#db = db;
  }

  async handle(payload: { personId: number }) {
    await sql`select count(*) as n from people where id = ${payload.personId}`.execute(this.#db);
  }
}

class SecretJob {
  static readonly job = 'test.secret';
  static readonly schema = v.object({ code: v.string() });
  static readonly encrypted = true;
  async handle() {}
}

/** An encrypted job whose field no redaction rule knows by name: only its `encrypted` flag keeps it out of the entries. */
class NoteJob {
  static readonly job = 'test.note';
  static readonly schema = v.object({ note: v.string() });
  static readonly encrypted = true;
  async handle() {}
}

class PersonViewed {
  static readonly event = 'people.viewed';
  readonly #event = true;
  readonly person: number;
  readonly token: string;
  constructor(person: number, token: string) {
    this.person = person;
    this.token = token;
  }
}

class ResetMail implements Mailable {
  readonly #token: string;
  constructor(token: string) {
    this.#token = token;
  }

  envelope() {
    return { to: 'ada@example.com', subject: 'Reset your password' };
  }

  content() {
    return html`<a href="http://localhost/reset-password/${this.#token}?email=ada%40example.com">Reset</a> <a href="http://localhost/verify/1?expires=99&signature=sig-a1b2c3d4">Verify</a></p><p><a href="http://localhost/notes/7/shared?expires=99&signature=sig-visible9">http://localhost/notes/7/shared?expires=99&signature=sig-visible9</a></p><p style="color:#888">Sent by Notes</p>`;
  }
}

class ShowPersonController {
  readonly #db: Database;
  readonly #queue: Queue;
  readonly #logger: Logger;
  readonly #events: EventDispatcher;
  constructor(db: Database, queue: Queue, logger: Logger, events: EventDispatcher) {
    this.#db = db;
    this.#queue = queue;
    this.#logger = logger;
    this.#events = events;
  }

  async handle(ctx: HttpContext<{}, { person: string }>) {
    const person = Number(ctx.params.person);

    await this.#db
      .selectFrom('people' as never)
      .selectAll()
      .where('email' as never, '=', 'ada@example.com' as never)
      .execute();
    await this.#queue.dispatch(ReportJob, { personId: person });
    await this.#queue.dispatch(SecretJob, { code: 'top-secret-code' });
    this.#logger.info('Looked at a person', { person, api_key: 'key-123' });
    await this.#events.dispatch(new PersonViewed(person, 'event-token-value'));

    return view('people/Show', { person: { id: person, name: 'Ada' }, list: Array.from({ length: 50 }, (_, i) => i) });
  }
}

class LoginController {
  readonly #db: Database;
  constructor(db: Database) {
    this.#db = db;
  }

  async handle(ctx: HttpContext) {
    const input = await ctx.input();

    await sql`update people set password = ${HASH} where email = ${String(input.email)}`.execute(this.#db);

    return { ok: true };
  }
}

class ResetController {
  readonly #mailer: Mailer;
  constructor(mailer: Mailer) {
    this.#mailer = mailer;
  }

  async handle(ctx: HttpContext<{}, { token: string }>) {
    await this.#mailer.send(new ResetMail(ctx.params.token));

    return { ok: true };
  }
}

class TransactionController {
  readonly #connections: Connections;
  constructor(connections: Connections) {
    this.#connections = connections;
  }

  async handle() {
    await this.#connections.transaction(async () => {
      await sql`insert into people (email, password) values (${'grace@example.com'}, ${'x'})`.execute(this.#connections.get());
      await sql`select count(*) from people`.execute(this.#connections.get());
    });

    return { ok: true };
  }
}

/** A page with a shared prop and an optional one it leaves out — the badges of the in-page bar. */
class ShowOriginsController {
  readonly #shared: SharedData;
  constructor(shared: SharedData) {
    this.#shared = shared;
  }

  handle() {
    (this.#shared as unknown as { share(key: string, value: unknown): void }).share('auth', { user: 'ada' });

    return view('people/Origins', { own: 1, stats: optional(() => ({ links: 3 })) });
  }
}

const routes = openRoutes((Route) => {
  Route.get('/people/:person', ShowPersonController).name('people.show');
  Route.get('/origins', ShowOriginsController).name('origins');
  Route.post('/login', LoginController).name('login');
  Route.get('/reset-password/:token', ResetController).name('password.reset');
  Route.get('/transaction', TransactionController).name('transaction');
  Route.get('/fail', () => {
    throw new Error(`The report failed, password=hunter2 with ${API_TOKEN}`);
  });
  Route.get('/invite/:code', () => {
    throw new Error('The invite failed');
  });
  // Where the first route that matches is not the one with the secret: the page's path is masked by every route it could reach.
  Route.get('/u/:id{[0-9]+}', () => ({ ok: true }));
  Route.get('/u/:token', () => ({ ok: true }));
  Route.get('/s/:token/:mode', () => ({ ok: true }));
  Route.get('/s/:id/edit', () => ({ ok: true }));
  Route.post('/reset/:id', () => ({ ok: true }));
  Route.get('/reset/:token', () => ({ ok: true }));
  Route.get('/einladung/über/:code', () => ({ ok: true }));
  Route.get('/ignored', () => ({ ok: true }));
  Route.get('/to-invite', () => new Response(null, { status: 302, headers: { location: '/invite/pin-4839' } }));
  Route.get('/to-code', () => new Response(null, { status: 302, headers: { location: '/invite/1?code=SECRETCODE#/b/c' } }));
  Route.get('/to-fragment', () => new Response(null, { status: 302, headers: { location: '/invite/plum#/b/c' } }));
  Route.get('/to-elsewhere', () => new Response(null, { status: 302, headers: { location: '//evil.example/x?token=abc' } }));
  Route.get('/to-unknown', () => new Response(null, { status: 302, headers: { location: '/unrouted/pin-4839' } }));
});

interface Booted {
  readonly app: Application;
  readonly root: string;
  readonly kernel: ReturnType<typeof createHttpKernel>;
  readonly tester?: DevtoolsTester;
}

async function boot(
  env: Record<string, string> = {},
  options: {
    test?: boolean;
    config?: string;
    providers?: ServiceProviderClass[];
    routes?: RouteDefinitions;
    urlLocales?: UrlLocales;
    jobs?: readonly JobClass[];
    commands?: readonly CommandClass[];
    schedule?: ModuleDefinition['schedule'];
  } = {},
): Promise<Booted> {
  const root = workspaceTempDir('marmeon-devtools-');

  if (options.config) {
    mkdirSync(join(root, 'config'));
    writeFileSync(join(root, 'config', 'devtools.ts'), options.config);
  }

  let tester: DevtoolsTester | undefined;
  const app = await createApplication(
    {
      root,
      discover: false,
      providers: [
        EncryptionServiceProvider,
        HttpServiceProvider,
        ServerServiceProvider,
        DatabaseServiceProvider,
        QueueServiceProvider,
        MailServiceProvider,
        ...(options.providers ?? [DevtoolsServiceProvider]),
      ],
      modules: [
        defineModule({
          name: 'people',
          routes: options.routes ?? routes,
          jobs: [ReportJob, SecretJob, NoteJob, ...(options.jobs ?? [])],
          migrations: new URL('./__fixtures__/migrations/', import.meta.url),
          ...(options.commands ? { commands: [...options.commands] } : {}),
          ...(options.schedule ? { schedule: options.schedule } : {}),
        }),
      ],
    },
    {
      env: {
        NODE_ENV: 'test',
        APP_KEY: generateKey(),
        DB_DRIVER: 'sqlite',
        DB_DATABASE: join(root, 'db.sqlite'),
        QUEUE_DRIVER: 'sync',
        MAIL_DRIVER: 'array',
        ...env,
      },
      override: (container) => {
        if (options.test) tester = enableDevtoolsForTests(container);
        if (options.urlLocales) container.instance(UrlLocales, options.urlLocales);
      },
    },
  );
  const connections = app.container.make(Connections);

  // `people.password` is `.secret()` in its migration — the migrations tell the query channel.
  await new Migrator(app, connections).migrate();
  await sql`insert into people (email) values ('ada@example.com')`.execute(connections.get());

  return { app, root, kernel: createHttpKernel(app), ...(tester ? { tester } : {}) };
}

/** Every line in the app's devtools directory, as text. */
function files(root: string): string {
  const directory = join(root, 'storage', 'framework', 'devtools');

  if (!existsSync(directory)) return '';

  return readdirSync(directory)
    .map((name) => readFileSync(join(directory, name), 'utf8'))
    .join('');
}

describe('the gate (fail closed, development only)', () => {
  it.each([[{ NODE_ENV: 'test' }], [{ NODE_ENV: 'production', APP_ENV: 'local' }], [{}]])(
    'subscribes to nothing and writes nothing with %j',
    async (environment) => {
      const { app, root, kernel } = await boot(environment);

      try {
        expect(app.container.has(Recorder)).toBe(false);
        expect(app.container.has(DevtoolsStore)).toBe(false);
        await kernel.request('/people/1');
        expect(channels.built(app)).toBe(0);
        expect(existsSync(join(root, 'storage', 'framework', 'devtools'))).toBe(false);
      } finally {
        await app.shutdown();
      }
    },
  );

  it('records with NODE_ENV=development — into NDJSON files under storage/framework/devtools', async () => {
    const { app, root, kernel } = await boot({ NODE_ENV: 'development' });

    try {
      expect(app.container.make(DevtoolsStore)).toBeInstanceOf(FileDevtoolsStore);
      await kernel.request('/people/1');
      await app.container.make(Recorder).settled();
      const lines = files(root).trim().split('\n');

      expect(lines.length).toBeGreaterThan(3);
      expect(lines.map((line) => (JSON.parse(line) as AnyEntry).type)).toContain('request');
    } finally {
      await app.shutdown();
    }
  });

  it('stays off in development with DEVTOOLS_ENABLED=false', async () => {
    const { app, root, kernel } = await boot({ NODE_ENV: 'development', DEVTOOLS_ENABLED: 'false' });

    try {
      await kernel.request('/people/1');
      expect(app.container.has(Recorder)).toBe(false);
      expect(existsSync(join(root, 'storage', 'framework', 'devtools'))).toBe(false);
    } finally {
      await app.shutdown();
    }
  });

  it('fails the start with DEVTOOLS_ENABLED=true where the app is protected — and a test opt-in there (no NODE_ENV too; APP_ENV opens nothing)', async () => {
    await expect(boot({ NODE_ENV: 'production', DEVTOOLS_ENABLED: 'true' })).rejects.toThrow(
      /DEVTOOLS_ENABLED is on with production \(APP_ENV=production\)[\s\S]*never run in production or without NODE_ENV, whatever APP_ENV says/,
    );
    await expect(boot({ NODE_ENV: 'production', APP_ENV: 'local', DEVTOOLS_ENABLED: 'true' })).rejects.toThrow(
      /DEVTOOLS_ENABLED is on with production \(APP_ENV=local\)/,
    );
    await expect(boot({ NODE_ENV: '', DEVTOOLS_ENABLED: 'true' })).rejects.toThrow(
      /DEVTOOLS_ENABLED is on with production \(APP_ENV=production, NODE_ENV unset\)/,
    );
    // In any case, and 1 counts as on too (env.boolean()): no spelling is a way round the check; the message does not quote the raw value.
    await expect(boot({ NODE_ENV: 'production', DEVTOOLS_ENABLED: 'TRUE' })).rejects.toThrow(
      /DEVTOOLS_ENABLED is on with production \(APP_ENV=production\)/,
    );
    await expect(boot({ NODE_ENV: 'production', DEVTOOLS_ENABLED: '1' })).rejects.toThrow(
      /DEVTOOLS_ENABLED is on with production \(APP_ENV=production\)/,
    );
    await expect(boot({ NODE_ENV: 'production', DEVTOOLS_ENABLED: 'yes' })).rejects.toThrow(
      /devtools: DEVTOOLS_ENABLED — DEVTOOLS_ENABLED must be true or false/,
    );
    await expect(boot({ NODE_ENV: 'production' }, { test: true })).rejects.toThrow(
      /NODE_ENV=production — they never run in production/,
    );
    await expect(boot({ NODE_ENV: 'production', APP_ENV: 'local' }, { test: true })).rejects.toThrow(
      /NODE_ENV=production — they never run/,
    );
    // What `marmeon` prints with it: the devtools' own solution — not "set the variables in .env".
    const error = await boot({ NODE_ENV: 'production', DEVTOOLS_ENABLED: 'true' }).catch((failure: unknown) => failure);
    const solutions = await new ErrorSolutions([...DevtoolsServiceProvider.solutions, ...coreSolutions]).find(error);

    expect(solutions.map((solution) => solution.title)).toEqual(['Remove DEVTOOLS_ENABLED in production']);
  });

  it('cannot be turned on outside development with DEVTOOLS_ENABLED=true', async () => {
    const { app } = await boot({ NODE_ENV: 'test', DEVTOOLS_ENABLED: 'true' });

    try {
      expect(app.container.has(Recorder)).toBe(false);
      expect(channels.built(app)).toBe(0);
    } finally {
      await app.shutdown();
    }
  });

  it('records in a test only when it opts in — into memory', async () => {
    const { app, tester, kernel } = await boot({ NODE_ENV: 'test' }, { test: true });

    try {
      expect(app.container.make(DevtoolsStore)).toBeInstanceOf(MemoryDevtoolsStore);
      await kernel.request('/people/1');
      expect(tester!.entries('request')).toHaveLength(1);
    } finally {
      await app.shutdown();
    }
  });
});

describe('what the recorder keeps', () => {
  it('records the value of `state` and `code` in the query as [redacted], in the query object and in the URL', async () => {
    const { app, tester, kernel } = await boot({ NODE_ENV: 'test' }, { test: true });

    try {
      await kernel.request('/people/7?state=state-secret&page=2&code=code-secret', {
        headers: { [PAGE_HEADER]: PROTOCOL_VERSION },
      });
      const request = tester!.assertRecorded('request', (content) => content.route === 'people.show');

      expect(request.content.query).toEqual({ state: '[redacted]', page: '2', code: '[redacted]' });
      expect(request.content.url).toBe('http://localhost/people/7?state=[redacted]&page=2&code=[redacted]');
      expect(JSON.stringify(tester!.entries())).not.toMatch(/state-secret|code-secret/);
    } finally {
      await app.shutdown();
    }
  });

  it('records no value under a name with brackets, in the query object or in the URL', async () => {
    const { app, tester, kernel } = await boot({ NODE_ENV: 'test' }, { test: true });

    try {
      await kernel.request('/people/7?user%5Bapi%5D_key=key-secret&user%5Bpassword%5D=word-secret&page=2', {
        headers: { [PAGE_HEADER]: PROTOCOL_VERSION },
      });
      const request = tester!.assertRecorded('request', (content) => content.route === 'people.show');

      expect(request.content.query).toEqual({ 'user[api]_key': '[redacted]', 'user[password]': '[redacted]', page: '2' });
      expect(request.content.url).toBe(
        'http://localhost/people/7?user%5Bapi%5D_key=[redacted]&user%5Bpassword%5D=[redacted]&page=2',
      );
      expect(JSON.stringify(tester!.entries())).not.toMatch(/key-secret|word-secret/);
    } finally {
      await app.shutdown();
    }
  });

  it('a request with its queries, jobs, log entries and events — one batch, tied by the request id', async () => {
    const { app, tester, kernel } = await boot({ NODE_ENV: 'test' }, { test: true });

    try {
      const response = await kernel.request('/people/7?page=2&token=query-token', {
        headers: { [PAGE_HEADER]: PROTOCOL_VERSION, cookie: 'marmeon_session=sess-10n', authorization: `Bearer ${API_TOKEN}` },
      });
      const requestId = response.headers.get('x-request-id')!;
      const request = tester!.assertRecorded('request', (content) => content.route === 'people.show');

      expect(request.requestId).toBe(requestId);
      expect(request.tags).toEqual(expect.arrayContaining(['status:200', 'route:people.show', 'GET']));
      expect(request.content).toMatchObject({
        method: 'GET',
        path: '/people/7',
        routePath: '/people/:person',
        controller: 'ShowPersonController',
        status: 200,
        inProcess: false,
      });
      expect(request.content.query).toEqual({ page: '2', token: '[redacted]' });
      expect(request.content.url).toBe('http://localhost/people/7?page=2&token=[redacted]');
      expect(request.content.headers.cookie).toBe('[redacted]');
      expect(request.content.headers.authorization).toBe('[redacted]');
      // Prop sizes per key, never the values.
      expect(request.content.page).toMatchObject({
        kind: 'page',
        component: 'people/Show',
        props: {
          person: JSON.stringify({ id: 7, name: 'Ada' }).length,
          list: JSON.stringify(Array.from({ length: 50 }, (_, i) => i)).length,
        },
      });
      expect(JSON.stringify(request.content.page)).not.toContain('Ada');
      // Where the props came from: shared and left-out optional props, by name.
      await kernel.request('/origins', { headers: { [PAGE_HEADER]: PROTOCOL_VERSION } });
      expect(tester!.assertRecorded('request', (content) => content.route === 'origins').content.page).toMatchObject({
        component: 'people/Origins',
        shared: ['auth'],
        optional: ['stats'],
      });

      const batch = tester!.batch(request.batch);

      expect(batch.map((entry) => entry.type)).toEqual(expect.arrayContaining(['request', 'query', 'job', 'log', 'event']));
      expect(batch.filter((entry) => entry.type === 'job').map((entry) => entry.content.status)).toEqual(['queued', 'queued']);
      expect(batch.filter((entry) => entry.type === 'job').map((entry) => entry.content.delaySeconds)).toEqual([0, 0]);
      expect(batch.every((entry) => entry.requestId === requestId)).toBe(true);
      // The sync job ran inside the request: its attempt is a batch of its own, tied to the request.
      const attempt = tester!.assertRecorded('job', (job) => job.status === 'done' && job.name === 'test.report');

      expect(attempt.requestId).toBe(requestId);
      expect(attempt.batch).not.toBe(request.batch);
      expect(attempt.content.payload).toEqual({ personId: 7 });
      expect(tester!.batch(attempt.batch).some((entry) => entry.type === 'query' && entry.content.sql.includes('count(*)'))).toBe(
        true,
      );
      // An encrypted job's payload is never shown — neither queued nor run.
      const secret = tester!.entries('job').filter((job) => job.content.name === 'test.secret');

      expect(secret.map((job) => job.content.status).sort()).toEqual(['done', 'queued']);
      expect(secret.every((job) => job.content.payload === '[encrypted]')).toBe(true);
      expect(JSON.stringify(tester!.entries())).not.toContain('top-secret-code');
      // Log context and event fields by key.
      expect(tester!.assertRecorded('log', (log) => log.message === 'Looked at a person').content.context).toMatchObject({
        person: 7,
        api_key: '[redacted]',
      });
      expect(tester!.assertRecorded('event', (event) => event.name === 'people.viewed').content).toMatchObject({
        class: 'PersonViewed',
        payload: { person: 7, token: '[redacted]' },
      });
      expect(JSON.stringify(tester!.entries())).not.toMatch(/sess-10n|query-token|event-token-value|key-123/);
      expect(JSON.stringify(tester!.entries())).not.toContain(API_TOKEN.slice('marmeon_'.length, -8));
    } finally {
      await app.shutdown();
    }
  });

  it('shows batch() and flow() as their own kind on each queued job, an encrypted payload masked', async () => {
    const { app, tester } = await boot({ NODE_ENV: 'test' }, { test: true });

    try {
      const queue = app.container.make(Queue);

      await queue.batch(
        [
          [ReportJob, { personId: 1 }],
          [NoteJob, { note: 'batch-member-note' }],
        ],
        { finally: [NoteJob, { note: 'batch-finally-note' }] },
      );
      await queue.flow(NoteJob, { note: 'flow-parent-note' }, [
        [ReportJob, { personId: 2 }],
        [NoteJob, { note: 'flow-child-note' }],
      ]);
      await tester!.settled();
      const queued = tester!.entries('job').filter((job) => job.content.status === 'queued');

      expect(queued.map((job) => `${job.content.kind} ${job.content.name}`)).toEqual([
        'batch test.report',
        'batch test.note',
        'flow test.report',
        'flow test.note',
      ]);
      expect(queued.map((job) => job.content.payload)).toEqual([{ personId: 1 }, '[encrypted]', { personId: 2 }, '[encrypted]']);
      // The finally job and the parent have no dispatch entry of their own; their attempts do appear, masked.
      const notes = tester!.entries('job').filter((job) => job.content.name === 'test.note');

      expect(notes.map((job) => job.content.status).sort()).toEqual(['done', 'done', 'done', 'done', 'queued', 'queued']);
      expect(notes.every((job) => job.content.payload === '[encrypted]')).toBe(true);
      expect(JSON.stringify(tester!.entries())).not.toMatch(
        /batch-member-note|batch-finally-note|flow-child-note|flow-parent-note/,
      );
    } finally {
      await app.shutdown();
    }
  });

  it('a statement touching secret columns without its parameters, the body without passwords', async () => {
    const { app, tester, kernel } = await boot({ NODE_ENV: 'test' }, { test: true });

    try {
      await kernel.request('/login', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: 'email=ada%40example.com&password=hunter-2&_token=csrf-value',
      });
      const update = tester!.assertRecorded('query', (query) => query.sql.startsWith('update people'));

      expect(update.content).toMatchObject({ sensitive: true, parameters: ['[redacted]', '[redacted]'] });
      expect(tester!.assertRecorded('request', (request) => request.route === 'login').content.input).toEqual({
        email: 'ada@example.com',
        password: '[redacted]',
        _token: '[redacted]',
      });
      const all = JSON.stringify(tester!.entries());

      expect(all).not.toMatch(/hunter-2|csrf-value|\$argon2id\$/);
    } finally {
      await app.shutdown();
    }
  });

  it('mails with a signed link written as visible text: the link masked, the markup and the parenthesis after it kept', async () => {
    const { app, tester, kernel } = await boot({ NODE_ENV: 'test' }, { test: true });

    try {
      await kernel.request('/reset-password/xcTSGsRRdFsBwbUDGMbH_yNyUBMgdklqlolrXjzXiiI');
      const mail = tester!.assertRecorded('mail', (content) => content.subject === 'Reset your password');

      expect(mail.content.html).toContain(
        '<a href="http://localhost/notes/7/shared?expires=99&signature=[redacted]">http://localhost/notes/7/shared?expires=99&signature=[redacted]</a></p><p style="color:#888">Sent by Notes</p>',
      );
      expect(mail.content.text).toContain(
        'Verify (http://localhost/verify/1?expires=99&signature=[redacted])\n\nhttp://localhost/notes/7/shared?expires=99&signature=[redacted]\n\nSent by Notes',
      );
      expect(JSON.stringify(mail.content)).not.toContain('sig-visible9');
    } finally {
      await app.shutdown();
    }
  });

  it('mails with the tokens and signatures in their links masked — and the token path of the request', async () => {
    const { app, tester, kernel } = await boot({ NODE_ENV: 'test' }, { test: true });

    try {
      // Fixed, not random: 32 random bytes as the app makes them — this one without a digit; redact.test.ts covers the
      // random ones.
      const token = 'xcTSGsRRdFsBwbUDGMbH_yNyUBMgdklqlolrXjzXiiI';

      await kernel.request(`/reset-password/${token}`);
      const mail = tester!.assertRecorded('mail', (content) => content.subject === 'Reset your password');

      expect(mail.content).toMatchObject({ mailable: 'ResetMail', mode: 'send', to: ['ada@example.com'] });
      expect(mail.content.html).toContain('/reset-password/[redacted]?email=ada%40example.com');
      expect(mail.content.html).toContain('signature=[redacted]');
      expect(tester!.assertRecorded('request', (request) => request.route === 'password.reset').content.path).toBe(
        '/reset-password/[redacted]',
      );
      const all = JSON.stringify(tester!.entries());

      expect(all).not.toContain(token);
      expect(all).not.toContain('sig-a1b2c3d4');
    } finally {
      await app.shutdown();
    }
  });

  it('an exception with its message redacted and its solutions, in the request batch', async () => {
    const { app, tester, kernel } = await boot({ NODE_ENV: 'test' }, { test: true });

    try {
      const response = await kernel.request('/fail');

      expect(response.status).toBe(500);
      await tester!.settled();
      const exception = tester!.assertRecorded('exception');

      expect(exception.content).toMatchObject({ class: 'Error', in: 'request', status: 500, method: 'GET', path: '/fail' });
      expect(exception.content.message).toBe(`The report failed, password=[redacted] with marmeon_[redacted]`);
      expect(Array.isArray(exception.content.solutions)).toBe(true);
      expect(tester!.assertRecorded('request', (request) => request.path === '/fail').batch).toBe(exception.batch);
    } finally {
      await app.shutdown();
    }
  });

  it("an exception masks a short sensitive route parameter by the route's pattern", async () => {
    const { app, tester, kernel } = await boot({ NODE_ENV: 'test' }, { test: true });

    try {
      await kernel.request('/invite/pin-4839');
      await tester!.settled();
      expect(tester!.assertRecorded('exception').content).toMatchObject({ status: 500, path: '/invite/[redacted]' });
      expect(JSON.stringify(tester!.entries())).not.toContain('pin-4839');
    } finally {
      await app.shutdown();
    }
  });

  it('masks a short sensitive route parameter in the location of a redirect and in the referer', async () => {
    const { app, tester, kernel } = await boot({ NODE_ENV: 'test' }, { test: true });

    try {
      await kernel.request('/to-invite', { headers: { referer: 'http://localhost/invite/pin-4839?x=1' } });
      await kernel.request('/to-unknown', { headers: { referer: 'http://localhost/unrouted/pin-4839' } });
      await kernel.request('/ignored', { headers: { referer: 'https://elsewhere.example/invite/pin-4839' } });
      await tester!.settled();
      const first = tester!.assertRecorded('request', (request) => request.path === '/to-invite').content;

      expect(first.location).toBe('/invite/[redacted]');
      expect(first.headers.referer).toBe('http://localhost/invite/[redacted]?x=1');
      const unknown = tester!.assertRecorded('request', (request) => request.path === '/to-unknown').content;

      expect(unknown.location).toBe('/unrouted/pin-4839');
      expect(unknown.headers.referer).toBe('http://localhost/unrouted/pin-4839');
      const foreign = tester!.assertRecorded('request', (request) => request.path === '/ignored').content;

      expect(foreign.headers.referer).toBe('https://elsewhere.example/invite/pin-4839');
      expect(JSON.stringify(first)).not.toContain('pin-4839');
      await kernel.request('/to-code', { headers: { referer: 'http://localhost/invite/1?code=SECRETCODE' } });
      await kernel.request('/to-fragment');
      await tester!.settled();
      const coded = tester!.assertRecorded('request', (request) => request.path === '/to-code').content;

      expect(JSON.stringify(coded)).not.toContain('SECRETCODE');
      const fragment = tester!.assertRecorded('request', (request) => request.path === '/to-fragment').content;

      expect(fragment.location).toBe('/invite/[redacted]');
    } finally {
      await app.shutdown();
    }
  });

  it('shows the host of a redirect to another site, with its path and query still masked', async () => {
    const { app, tester, kernel } = await boot({ NODE_ENV: 'test' }, { test: true });

    try {
      await kernel.request('/to-elsewhere');
      await tester!.settled();
      const entry = tester!.assertRecorded('request', (request) => request.path === '/to-elsewhere').content;

      expect(entry.location).toBe('//evil.example/x?token=[redacted]');
    } finally {
      await app.shutdown();
    }
  });

  it('cuts an entry at 64 KB', async () => {
    const { app, tester } = await boot({ NODE_ENV: 'test' }, { test: true });

    try {
      // Each string alone is within 64 KB (strings are cut there anyway) — together they are not.
      app.container.make(Logger).info('big', { one: 'y'.repeat(50_000), two: 'z'.repeat(50_000), three: 'w'.repeat(50_000) });
      await tester!.settled();
      const log = tester!.assertRecorded('log', (content) => content.message === 'big');

      expect(Buffer.byteLength(JSON.stringify(log))).toBeLessThan(66 * 1024);
    } finally {
      await app.shutdown();
    }
  });

  it('records queries inside an SQLite transaction without ever using the database itself', async () => {
    const { app, tester, kernel } = await boot({ NODE_ENV: 'test' }, { test: true });

    try {
      const response = await kernel.request('/transaction');

      expect(response.status).toBe(200);
      expect(tester!.entries('query').map((query) => query.content.sql)).toEqual(
        expect.arrayContaining([expect.stringContaining('insert into people'), 'select count(*) from people']),
      );
    } finally {
      await app.shutdown();
    }
  });

  it('leaves out ignored paths with everything they did, and queries the app does not want', async () => {
    const config = `import { defineDevtools } from '${pathToFileURL(join(import.meta.dirname, 'index.ts')).href}';\nexport default defineDevtools({ ignore: { paths: ['/ignored'], queries: (query) => query.sql.includes('count(*)') } });\n`;
    const { app, kernel } = await boot({ NODE_ENV: 'development' }, { config });

    try {
      const store = app.container.make(DevtoolsStore);

      await kernel.request('/ignored');
      await kernel.request('/people/3');
      await app.container.make(Recorder).settled();
      const requests = await store.list({ type: 'request' });

      expect(requests.map((entry) => (entry.type === 'request' ? entry.content.path : ''))).toEqual(['/people/3']);
      const queries = await store.list({ type: 'query' });

      expect(queries.some((entry) => entry.type === 'query' && entry.content.sql.includes('count(*)'))).toBe(false);
    } finally {
      await app.shutdown();
    }
  });

  it('records events a test fake holds back — the fake keeps its slot', async () => {
    const fake: { value?: EventFake } = {};
    const { app, tester } = await boot({ NODE_ENV: 'test' }, { test: true });

    try {
      fake.value = new EventFake(app.container.make(EventRegistry), 'all');
      const dispatcher = new EventDispatcher(app.container.make(EventRegistry), app.container, { app, observer: fake.value });

      await dispatcher.dispatch(new PersonViewed(1, 'x'));
      fake.value.assertDispatched(PersonViewed);
      await tester!.settled();
      tester!.assertRecorded('event', (event) => event.name === 'people.viewed');
    } finally {
      await app.shutdown();
    }
  });

  it('browser reports: the value of `state` and `code` in the page query is [redacted], whatever its spelling', async () => {
    const { app, tester } = await boot({ NODE_ENV: 'test' }, { test: true });

    try {
      const publish = channels.event('browser.log');

      publish.publish({
        ...messageBase(app),
        kind: 'console',
        level: 'warn',
        message: 'A',
        page: '/people/7?state=abc123&page=2&%73tate=enc0ded&%63ode=c0de',
      });
      await tester!.settled();
      const entry = tester!.assertRecorded('browser', (content) => content.message === 'A');

      expect(entry.content.page).toBe('/people/7?state=[redacted]&page=2&%73tate=[redacted]&%63ode=[redacted]');
    } finally {
      await app.shutdown();
    }
  });

  it("browser reports: masked in every text field, the page URL like a request's, tied to the page's request by its id", async () => {
    const { app, tester, kernel } = await boot({ NODE_ENV: 'test' }, { test: true });

    try {
      const response = await kernel.request('/people/7');
      const requestId = response.headers.get('x-request-id')!;
      // Joined at run time: a token-shaped literal in the source would trip secret scanners.
      const token = ['Qm9yZ2VkVG9rZW5Gb3JUZXN0c0Fub3RoZXJPbmVI', 'ZXJl'].join('');
      const publish = channels.event('browser.log');

      publish.publish({
        ...messageBase(app),
        requestId,
        kind: 'error',
        level: 'error',
        message: `Request failed: Bearer ${token} password=hunter-2`,
        stack: `Error: ${token}\n    at fetch (http://localhost/src/app.tsx:1:1)`,
        source: { url: `http://localhost/src/app.tsx?token=${token}`, line: 3, column: 4 },
        page: `/invite/pin-4839?token=${token}`,
        dropped: 2,
      });
      publish.publish({
        ...messageBase(app),
        kind: 'console',
        level: 'warn',
        message: 'Each child needs a key',
        page: '/people/7',
      });
      // A path no route answers is not kept: it could hold a token the route's pattern would have named.
      publish.publish({
        ...messageBase(app),
        kind: 'console',
        level: 'warn',
        message: 'Elsewhere',
        page: `/nowhere/pin-4839?token=${token}`,
      });
      await tester!.settled();
      const entry = tester!.assertRecorded('browser', (content) => content.kind === 'error');
      const request = tester!.assertRecorded('request', (content) => content.route === 'people.show');

      expect(entry.batch).toBe(request.batch);
      expect(entry.requestId).toBe(requestId);
      expect(entry.tags).toEqual(['level:error', 'kind:error']);
      expect(entry.content).toMatchObject({ level: 'error', source: { line: 3, column: 4 }, dropped: 2 });
      expect(entry.content.page).toBe('/invite/[redacted]?token=[redacted]');
      // The warning is kept apart by its level, in a batch of its own.
      const warning = tester!.assertRecorded('browser', (content) => content.kind === 'console');

      expect(warning.tags).toEqual(['level:warn', 'kind:console']);
      expect(warning.batch).not.toBe(request.batch);
      const stored = JSON.stringify(tester!.entries('browser'));

      expect(stored).not.toContain(token);
      expect(stored).not.toContain('hunter-2');
      expect(stored).not.toContain('pin-4839');
      expect(tester!.assertRecorded('browser', (content) => content.message === 'Elsewhere').content.page).toBe(
        '[unmatched page]?token=[redacted]',
      );
      expect(warning.content.page).toBe('/people/7');
    } finally {
      await app.shutdown();
    }
  });

  it.each([
    ['a constrained route first', '/u/abc123', '/u/[redacted]'],
    ['routes that name the secret in different segments', '/s/abc/edit', '/s/[redacted]/edit'],
    ['a POST route first', '/reset/abc123', '/reset/[redacted]'],
    ['a literal with non-ASCII characters', '/einladung/%C3%BCber/abc123', '/einladung/%C3%BCber/[redacted]'],
  ])('browser reports mask the page by every route it could reach: %s', async (_name, page, expected) => {
    const { app, tester } = await boot({ NODE_ENV: 'test' }, { test: true });

    try {
      channels.event('browser.log').publish({ ...messageBase(app), kind: 'console', level: 'warn', message: 'x', page });
      await tester!.settled();
      const shown = tester!.assertRecorded('browser').content.page;

      expect(shown).toBe(expected);
      expect(shown).not.toContain('abc');
    } finally {
      await app.shutdown();
    }
  });

  it('masks the page of a locale served without a prefix by the address it answers at: `/reset/:token`, not only `/:locale/reset/:token`', async () => {
    const localized = openRoutes((Route) => {
      Route.localized().get('/reset/:token', () => ({ ok: true }));
      Route.get('/:section/:slug', () => ({ ok: true }));
    });
    const urlLocales: UrlLocales = { supported: ['de', 'en'], unprefixed: 'de', preferred: async () => 'de' };
    const { app, tester } = await boot({ NODE_ENV: 'test' }, { test: true, routes: localized, urlLocales });

    try {
      channels
        .event('browser.log')
        .publish({ ...messageBase(app), kind: 'console', level: 'warn', message: 'x', page: '/reset/s3cr3t' });
      await tester!.settled();
      const shown = tester!.assertRecorded('browser').content.page;

      expect(shown).toBe('/reset/[redacted]');
      expect(shown).not.toContain('s3cr3t');
    } finally {
      await app.shutdown();
    }
  });

  it('keeps the page of a localized fallback served without a prefix: `/help/a/b` is matched, not recorded as unmatched', async () => {
    const localized = openRoutes(
      (Route) =>
        void Route.localized()
          .prefix('/help')
          .fallback(() => ({ ok: true })),
    );
    const urlLocales: UrlLocales = { supported: ['de', 'en'], unprefixed: 'de', preferred: async () => 'de' };
    const { app, tester } = await boot({ NODE_ENV: 'test' }, { test: true, routes: localized, urlLocales });

    try {
      channels
        .event('browser.log')
        .publish({ ...messageBase(app), kind: 'console', level: 'warn', message: 'x', page: '/help/a/b' });
      await tester!.settled();
      expect(tester!.assertRecorded('browser').content.page).toBe('/help/a/b');
    } finally {
      await app.shutdown();
    }
  });

  it('masks the value of a query parameter whose name is written percent-encoded — also on a path no route matches', async () => {
    const { app, tester } = await boot({ NODE_ENV: 'test' }, { test: true });

    try {
      const publish = channels.event('browser.log');

      publish.publish({
        ...messageBase(app),
        kind: 'console',
        level: 'warn',
        message: 'a',
        page: '/people/7?%74oken=short-secret&page=2',
      });
      publish.publish({
        ...messageBase(app),
        kind: 'console',
        level: 'warn',
        message: 'b',
        page: '/nowhere?%74oken=short-secret',
      });
      await tester!.settled();
      expect(tester!.assertRecorded('browser', (content) => content.message === 'a').content.page).toBe(
        '/people/7?%74oken=[redacted]&page=2',
      );
      expect(tester!.assertRecorded('browser', (content) => content.message === 'b').content.page).toBe(
        '[unmatched page]?%74oken=[redacted]',
      );
      expect(JSON.stringify(tester!.entries('browser'))).not.toContain('short-secret');
    } finally {
      await app.shutdown();
    }
  });

  it("keeps a request's batch within the limit across the late writes of browser reports", async () => {
    const { app, tester, kernel } = await boot({ NODE_ENV: 'test' }, { test: true });

    try {
      const response = await kernel.request('/people/7');
      const requestId = response.headers.get('x-request-id')!;
      const request = tester!.assertRecorded('request', (content) => content.route === 'people.show');
      const publish = channels.event('browser.log');

      for (let round = 0; round < 3; round++) {
        for (let i = 0; i < 500; i++)
          publish.publish({
            ...messageBase(app),
            requestId,
            kind: 'console',
            level: 'warn',
            message: `report ${round}-${i}`,
            page: '/people/7',
          });
        await tester!.settled();
      }

      expect(tester!.batch(request.batch).length).toBeLessThanOrEqual(MAX_BATCH_ENTRIES);
    } finally {
      await app.shutdown();
    }
  });

  it('records no browser reports when `record` leaves them out — and every other type still', async () => {
    const config = `import { defineDevtools } from '${pathToFileURL(join(import.meta.dirname, 'index.ts')).href}';\nexport default defineDevtools({ record: ['requests'] });\n`;
    const { app, kernel } = await boot({ NODE_ENV: 'development' }, { config });

    try {
      await kernel.request('/people/3');
      channels.event('browser.log').publish({ ...messageBase(app), kind: 'console', level: 'error', message: 'nope', page: '/' });
      await app.container.make(Recorder).settled();
      const store = app.container.make(DevtoolsStore);

      expect(await store.list({ type: 'browser' })).toEqual([]);
      expect((await store.list({ type: 'request' })).length).toBeGreaterThan(0);
    } finally {
      await app.shutdown();
    }
  });

  it('keeps a command as one batch — its arguments redacted', async () => {
    const { app, tester } = await boot({ NODE_ENV: 'test' }, { test: true });

    try {
      const commands = channels.tracing('command.run');

      await trace(
        commands,
        { ...messageBase(app), command: 'users:import', args: ['--password=hunter2', 'file.csv'] },
        async () => {
          app.container.make(Logger).info('Imported 3 users');
          await sql`select 1`.execute(app.container.make(Connections).get());

          return 0;
        },
        (ended, code) => {
          ended.exitCode = code;
        },
      );
      await tester!.settled();
      const command = tester!.assertRecorded('command');

      expect(command.content).toMatchObject({
        command: 'users:import',
        args: ['--password=[redacted]', 'file.csv'],
        exitCode: 0,
      });
      expect(
        tester!
          .batch(command.batch)
          .map((entry) => entry.type)
          .sort(),
      ).toEqual(['command', 'log', 'query']);
    } finally {
      await app.shutdown();
    }
  });

  it("records no batch for the devtools' own commands — reading the entries must not add to them", async () => {
    const { app, tester } = await boot({ NODE_ENV: 'test' }, { test: true });

    try {
      for (const command of ['devtools:list', 'devtools:prune', 'devtools:other', 'users:import']) {
        await trace(
          channels.tracing('command.run'),
          { ...messageBase(app), command, args: [] },
          async () => 0,
          (ended, code) => {
            ended.exitCode = code;
          },
        );
      }

      await tester!.settled();
      expect(tester!.entries('command').map((entry) => entry.content.command)).toEqual(['users:import']);
    } finally {
      await app.shutdown();
    }
  });

  it('keeps the time a scheduled task was due as dueAt', async () => {
    const { app, tester } = await boot({ NODE_ENV: 'test' }, { test: true });

    try {
      const dueAt = Date.parse('2026-10-03T12:10:00Z');

      await trace(
        channels.tracing('schedule.task'),
        { ...messageBase(app), task: 'prune', dueAt, reason: 'due' },
        async () => 0,
        (ended) => {
          ended.outcome = 'ran';
        },
      );
      await tester!.settled();
      const run = tester!.assertRecorded('schedule');

      expect(run.content).toMatchObject({ task: 'prune', dueAt, reason: 'due', outcome: 'ran' });
      expect(run.content).not.toHaveProperty('minute');
    } finally {
      await app.shutdown();
    }
  });

  it.each([
    {
      name: 'a display name as it is given',
      message: { task: 'import --token abc', displayName: 'import --token [redacted]' },
      shown: 'import --token [redacted]',
    },
    {
      name: 'a display name that reads like a secret, whole',
      message: { task: 'auth:prune-tokens', displayName: 'auth:prune-tokens' },
      shown: 'auth:prune-tokens',
    },
    // Only `--name=value` can be masked as text.
    {
      name: 'the name masked, without a display name',
      message: { task: 'import --token=abc' },
      shown: 'import --token=[redacted]',
    },
  ])('records a scheduled task by $name', async ({ message, shown }) => {
    const { app, tester } = await boot({ NODE_ENV: 'test' }, { test: true });

    try {
      await trace(
        channels.tracing('schedule.task'),
        { ...messageBase(app), ...message, dueAt: 0, reason: 'due' },
        async () => 0,
        (ended) => {
          ended.outcome = 'failed';
        },
      );
      await tester!.settled();
      const run = tester!.assertRecorded('schedule');

      expect(run.content).toMatchObject({ task: shown, dueAt: 0, reason: 'due', outcome: 'failed' });
      expect(run.tags).toEqual([`task:${shown}`, 'status:failed', 'failed']);
      expect(JSON.stringify(run)).not.toContain('abc"');
    } finally {
      await app.shutdown();
    }
  });

  it('masks password hashes and API tokens by their pattern — where no key or secret column gives them away', async () => {
    const { app, tester } = await boot({ NODE_ENV: 'test' }, { test: true });

    try {
      await trace(channels.tracing('command.run'), { ...messageBase(app), command: 'tokens:check', args: [] }, async () => {
        await sql`select ${HASH} as h, ${`token ${API_TOKEN}`} as t`.execute(app.container.make(Connections).get());
        app.container.make(Logger).info(`Checked ${API_TOKEN} against ${HASH}`);

        return 0;
      });
      await tester!.settled();
      expect(tester!.assertRecorded('query', (query) => query.sql.startsWith('select ? as h')).content).toMatchObject({
        sensitive: false,
        parameters: ['[redacted]', 'token marmeon_[redacted]'],
      });
      expect(tester!.assertRecorded('log', (log) => log.message.startsWith('Checked')).content.message).toBe(
        'Checked marmeon_[redacted] against [redacted]',
      );
    } finally {
      await app.shutdown();
    }
  });

  it('does not record queries outside of a request, job, run or command — a worker polling its queue', async () => {
    const { app, tester } = await boot({ NODE_ENV: 'test' }, { test: true });

    try {
      await sql`select 42`.execute(app.container.make(Connections).get());
      app.container.make(Logger).warn('Outside of everything');
      await tester!.settled();
      expect(tester!.entries('query')).toEqual([]);
      tester!.assertRecorded('log', (log) => log.message === 'Outside of everything');
    } finally {
      await app.shutdown();
    }
  });
});

const VALUE = 'payload-secret-77';

class TokenError extends Error {
  readonly issues = [{ message: `got ${VALUE}`, path: [{ key: 'token' }] }];
  constructor() {
    super(`bad token ${VALUE}`);
  }
}

class EncryptedFailingJob {
  static readonly job = 'test.encrypted-failing';
  static readonly schema = v.object({});
  static readonly encrypted = true;
  handle(): never {
    throw new TokenError();
  }
}

class PlainFailingJob {
  static readonly job = 'test.plain-failing';
  static readonly schema = v.object({});
  handle(): never {
    throw new TokenError();
  }
}

class PlainOuterJob {
  static readonly job = 'test.plain-outer';
  static readonly schema = v.object({});
  static readonly inject = [Queue];
  readonly #queue: Queue;
  constructor(queue: Queue) {
    this.#queue = queue;
  }

  async handle(): Promise<void> {
    await this.#queue.dispatch(EncryptedFailingJob, {});
  }
}

class OuterSyncFailController {
  readonly #queue: Queue;
  constructor(queue: Queue) {
    this.#queue = queue;
  }

  async handle() {
    await this.#queue.dispatch(PlainOuterJob, {});

    return { ok: true };
  }
}

class PlainSyncFailController {
  readonly #queue: Queue;
  constructor(queue: Queue) {
    this.#queue = queue;
  }

  async handle() {
    await this.#queue.dispatch(PlainFailingJob, {});

    return { ok: true };
  }
}

class SyncFailController {
  readonly #queue: Queue;
  constructor(queue: Queue) {
    this.#queue = queue;
  }

  async handle() {
    await this.#queue.dispatch(EncryptedFailingJob, {});

    return { ok: true };
  }
}

const reported: ErrorReport[] = [];

class Collecting implements ErrorReporter {
  report(report: ErrorReport): void {
    reported.push(report);
  }
}

class ReportingProvider {
  static errorReporters = [Collecting];
}

describe("what the recorder keeps of a job's error with issues", () => {
  const failing = () =>
    boot(
      { NODE_ENV: 'test' },
      {
        test: true,
        providers: [DevtoolsServiceProvider, ReportingProvider],
        jobs: [EncryptedFailingJob, PlainFailingJob, PlainOuterJob],
        routes: openRoutes((Route) => {
          Route.get('/sync-fail', SyncFailController);
          Route.get('/plain-fail', PlainSyncFailController);
          Route.get('/outer-fail', OuterSyncFailController);
        }),
      },
    );
  const recorded = (tester: DevtoolsTester, type: 'job' | 'exception' | 'event') =>
    tester
      .entries(type)
      .map((entry) => JSON.stringify(entry.content))
      // Of the events, the one that carries the error.
      .filter((content) => type !== 'event' || content.includes('"JobFailed"'));

  it('is the fields of an encrypted job, under the class of the error, in every entry and report', async () => {
    const { app, kernel, tester } = await failing();

    try {
      reported.length = 0;
      expect((await kernel.fetch(new Request('http://localhost/sync-fail'))).status).toBe(500);
      await app.container.make(ErrorReports).flush();
      await tester!.settled();

      for (const type of ['job', 'exception', 'event'] as const) {
        const entries = recorded(tester!, type);

        expect(entries.length, type).toBeGreaterThan(0);
        for (const entry of entries) expect(entry, type).toContain('fields: token');
      }

      // The dispatch on `sync` and the attempt.
      expect(recorded(tester!, 'job')).toHaveLength(2);

      expect(JSON.stringify(tester!.entries())).not.toContain(VALUE);
      expect(JSON.stringify(reported)).toContain('fields: token');
      expect(JSON.stringify(reported)).not.toContain(VALUE);
      expect(tester!.entries('exception').map((entry) => entry.content.class)).toEqual(['TokenError', 'TokenError']);
    } finally {
      await app.shutdown();
    }
  });

  it('is the fields in a plain job that lets the error of an encrypted one through', async () => {
    const { app, kernel, tester } = await failing();

    try {
      reported.length = 0;
      await kernel.fetch(new Request('http://localhost/outer-fail'));
      await app.container.make(ErrorReports).flush();
      await tester!.settled();

      // Both dispatches and both attempts.
      expect(recorded(tester!, 'job')).toHaveLength(4);

      for (const type of ['job', 'exception', 'event'] as const) {
        const entries = recorded(tester!, type);

        expect(entries.length, type).toBeGreaterThan(0);
        for (const entry of entries) expect(entry, type).toContain('fields: token');
      }

      expect(recorded(tester!, 'event')).toHaveLength(2);
      expect(JSON.stringify({ entries: tester!.entries(), reported })).not.toContain(VALUE);
    } finally {
      await app.shutdown();
    }
  });

  it('is the error itself for a plain job', async () => {
    const { app, kernel, tester } = await failing();

    try {
      await kernel.fetch(new Request('http://localhost/plain-fail'));
      await tester!.settled();

      expect(recorded(tester!, 'job')).toHaveLength(2);
      for (const type of ['job', 'exception', 'event'] as const) {
        const entries = recorded(tester!, type);

        expect(entries.length, type).toBeGreaterThan(0);
        for (const entry of entries) expect(entry, type).toContain(`bad token ${VALUE}`);
      }
    } finally {
      await app.shutdown();
    }
  });
});

describe('a real run of a scheduled command with a secret argument', () => {
  /** A command that takes `--token` and exits with `code`. */
  const command = (name: string, code: number): CommandClass =>
    class {
      static command = name;
      static description = name;
      static options = { token: { type: 'string' } } as const;
      handle() {
        return code;
      }
    };
  const outcomes = [
    { name: 'fixture:works', code: 0, outcome: 'ran', event: 'ScheduledTaskFinished' },
    { name: 'fixture:fails', code: 2, outcome: 'failed', event: 'ScheduledTaskFailed' },
    { name: 'fixture:waits', code: 0, outcome: 'skipped', event: 'ScheduledTaskSkipped' },
  ];
  const secret = ['--token', 't0kenvalue'];

  it('records the display name in events and lock queries, and the secret in no entry', async () => {
    const { app, tester } = await boot(
      { CACHE_DRIVER: 'database' },
      {
        test: true,
        providers: [CliServiceProvider, CacheServiceProvider, SchedulerServiceProvider, DevtoolsServiceProvider],
        commands: outcomes.map(({ name, code }) => command(name, code)),
        schedule: defineSchedule((s) => {
          for (const { name } of outcomes) s.command(name, secret).everyMinute().withoutOverlapping().onOneServer();
        }),
      },
    );

    try {
      const connections = app.container.make(Connections);

      await runMigration(connections, ((await import(CACHE_MIGRATION.href)) as { default: Migration }).default);
      // The previous run of this one has not finished.
      await app.container.make(Cache).lock('schedule:overlap:fixture:waits --token t0kenvalue', 60).get();
      const { runs } = await app.container.make(Scheduler).tick(Date.now());

      expect((await Promise.all(runs.map((run) => run.done))).map((run) => run.outcome)).toEqual(
        outcomes.map(({ outcome }) => outcome),
      );
      await tester!.settled();
      const entries = await app.container.make(DevtoolsStore).list({ limit: 500 });
      const events = entries.flatMap((entry) =>
        entry.type === 'event' ? [[entry.content.name, (entry.content.payload as { task: string }).task]] : [],
      );
      const locks = entries.flatMap((entry) =>
        entry.type === 'query' ? entry.content.parameters.filter((value) => String(value).startsWith('schedule:overlap:')) : [],
      );

      for (const { name, event } of outcomes) {
        const shown = `${name} --token [redacted]`;

        expect(events).toContainEqual([event, shown]);
        expect(locks).toContain(`schedule:overlap:${shown}`);
      }

      expect(JSON.stringify(entries)).not.toContain('t0kenvalue');
    } finally {
      await app.shutdown();
    }
  });

  it("masks the name in a query's parameters, and the whole text of its error: MySQL quotes the start of a lock key", async () => {
    const { app, tester } = await boot({}, { test: true });
    // A `$&` in a name is text, not a pattern of the replacement.
    const task = 'import --token t0kenvalue';
    const displayName = 'import $& --token [redacted]';

    try {
      await runWithTask({ task, displayName }, () =>
        trace(
          channels.tracing('schedule.task'),
          { ...messageBase(app), task, displayName, dueAt: 0, reason: 'due' },
          async () => {
            publishEnded(channels.tracing('db.query'), {
              ...messageBase(app),
              connection: 'default',
              driver: 'mysql',
              sql: 'insert into cache_locks values (?)',
              parameters: [`schedule:overlap:${task}`, `schedule:${task}:2026-10-06T03:10`, `${task}-longer`, `${task}:longer`],
              secret: false,
              durationMs: 1,
              error: new Error(`Duplicate entry '${`schedule:overlap:${task}`.slice(0, 36)}' for key 'cache_locks.PRIMARY'`),
            });
          },
        ),
      );
      await tester!.settled();
      const query = tester!.assertRecorded('query');

      expect(query.content.parameters).toEqual([
        `schedule:overlap:${displayName}`,
        `schedule:${displayName}:2026-10-06T03:10`,
        `${displayName}[redacted]`,
        `${displayName}[redacted]`,
      ]);
      expect(query.content.error).toEqual({ class: 'Error', message: '[redacted]' });
    } finally {
      await app.shutdown();
    }
  });
});

/** A run of a scheduled task, published as the scheduler publishes it. */
function scheduled(
  app: Application,
  dueAt: number,
  work: () => Promise<{ outcome: 'ran' | 'skipped' | 'failed'; skipped?: string; error?: unknown }>,
): Promise<unknown> {
  const task = 'slow';

  return trace(
    channels.tracing('schedule.task'),
    { ...messageBase(app), task, dueAt, reason: 'due' },
    () => runWithTask({ task }, work),
    (ended, result) => {
      ended.outcome = result.outcome;
      if (result.skipped) ended.skipped = result.skipped;
      if (result.outcome === 'failed') ended.error = result.error;
    },
  );
}

/** One attempt of a job, published as the queue publishes it. */
function attempt(app: Application, jobId: string, work: () => Promise<void>): Promise<void> {
  const info = { job: 'test.report', jobId, attempt: 1 };

  return trace(channels.tracing('queue.job'), { ...messageBase(app), ...info, queue: 'default', connection: 'sync' }, () =>
    runWithJob(info, work),
  );
}

function gate(): { readonly opened: Promise<void>; readonly open: () => void } {
  const { promise, resolve } = Promise.withResolvers<void>();

  return { opened: promise, open: () => resolve() };
}

/** An entry as one line: its type and what tells it from the others. */
function line(entry: AnyEntry): string {
  switch (entry.type) {
    case 'log':
      return `log ${entry.content.message}`;
    case 'query':
      return `query ${entry.content.sql}`;
    case 'schedule':
      return `schedule ${entry.content.outcome}`;
    case 'exception':
      return `exception ${entry.content.message}`;
    case 'job':
      return `job ${entry.content.status}`;
    case 'command':
      return `command ${entry.content.command}`;
    default:
      return entry.type;
  }
}

/** The lines of the batch that holds the log entry `message`. */
function batchOf(tester: DevtoolsTester, message: string): string[] {
  return tester.batch(tester.assertRecorded('log', (log) => log.message === message).batch).map(line);
}

describe('runs that overlap', () => {
  const dueA = Date.parse('2026-10-03T12:10:00Z');
  const dueB = dueA + 60_000;

  function work(app: Application) {
    const log = (message: string) => app.container.make(Logger).info(message);
    const query = async (alias: string) => {
      await sql`select 1 as ${sql.raw(alias)}`.execute(app.container.make(Connections).get());
    };

    return { log, query };
  }

  /** The `schedule` entry of the run due at `dueAt`, and the lines of its batch. */
  function runDue(tester: DevtoolsTester, dueAt: number): { batch: string; lines: string[] } {
    const entry = tester.assertRecorded('schedule', (run) => run.dueAt === dueAt);

    return { batch: entry.batch, lines: tester.batch(entry.batch).map(line) };
  }

  it('two runs of one task: each keeps its entries, its outcome and its failure', async () => {
    const { app, tester } = await boot({ NODE_ENV: 'test' }, { test: true });

    try {
      const { log, query } = work(app);
      const [startedA, startedB, goA, goB] = [gate(), gate(), gate(), gate()];
      const a = scheduled(app, dueA, async () => {
        log('a1');
        await query('a_q1');
        startedA.open();
        await goA.opened;
        log('a2');
        await query('a_q2');

        return { outcome: 'failed', error: new Error('A failed') };
      });

      await startedA.opened;
      const b = scheduled(app, dueB, async () => {
        log('b1');
        startedB.open();
        await goB.opened;
        log('b2');
        await query('b_q1');

        return { outcome: 'ran' };
      });

      await startedB.opened;
      goA.open();
      await a;
      goB.open();
      await b;
      await tester!.settled();

      const runA = runDue(tester!, dueA);
      const runB = runDue(tester!, dueB);

      expect(runA.batch).not.toBe(runB.batch);
      expect(runA.lines).toEqual([
        'log a1',
        'query select 1 as a_q1',
        'log a2',
        'query select 1 as a_q2',
        'schedule failed',
        'exception A failed',
      ]);
      expect(runB.lines).toEqual(['log b1', 'log b2', 'query select 1 as b_q1', 'schedule ran']);
    } finally {
      await app.shutdown();
    }
  });

  it('the same when the later run ends first', async () => {
    const { app, tester } = await boot({ NODE_ENV: 'test' }, { test: true });

    try {
      const { log, query } = work(app);
      const [startedA, goA] = [gate(), gate()];
      const a = scheduled(app, dueA, async () => {
        log('a1');
        await query('a_q1');
        startedA.open();
        await goA.opened;
        log('a2');

        return { outcome: 'failed', error: new Error('A failed') };
      });

      await startedA.opened;
      await scheduled(app, dueB, async () => ({ outcome: 'skipped', skipped: 'overlapping' }));
      goA.open();
      await a;
      await tester!.settled();

      const runA = runDue(tester!, dueA);
      const runB = runDue(tester!, dueB);

      expect(runA.batch).not.toBe(runB.batch);
      expect(runA.lines).toEqual(['log a1', 'query select 1 as a_q1', 'log a2', 'schedule failed', 'exception A failed']);
      expect(runB.lines).toEqual(['schedule skipped']);
    } finally {
      await app.shutdown();
    }
  });

  it('close() writes both open runs of one task', async () => {
    const { app, tester } = await boot({ NODE_ENV: 'test' }, { test: true });
    const [startedA, startedB, go] = [gate(), gate(), gate()];
    const { log } = work(app);
    const held = (message: string, started: () => void) => async () => {
      log(message);
      started();
      await go.opened;

      return { outcome: 'ran' as const };
    };
    const a = scheduled(app, dueA, held('a1', startedA.open));

    await startedA.opened;
    const b = scheduled(app, dueB, held('b1', startedB.open));

    await startedB.opened;

    try {
      await app.shutdown();
      expect(batchOf(tester!, 'a1')).toEqual(['log a1']);
      expect(batchOf(tester!, 'b1')).toEqual(['log b1']);
    } finally {
      go.open();
      await Promise.all([a, b]);
    }
  });

  it('work a run left behind does not join a later run of the task', async () => {
    const { app, tester } = await boot({ NODE_ENV: 'test' }, { test: true });

    try {
      const { log } = work(app);
      const [leftGo, startedB, goB] = [gate(), gate(), gate()];
      let left: Promise<void> | undefined;

      await scheduled(app, dueA, async () => {
        left = leftGo.opened.then(() => log('left behind'));

        return { outcome: 'ran' };
      });
      const b = scheduled(app, dueB, async () => {
        log('b1');
        startedB.open();
        await goB.opened;

        return { outcome: 'ran' };
      });

      await startedB.opened;
      leftGo.open();
      await left;
      goB.open();
      await b;
      await tester!.settled();

      const runA = runDue(tester!, dueA);
      const runB = runDue(tester!, dueB);

      expect(batchOf(tester!, 'left behind')).toEqual(['log left behind']);
      expect(runA.lines).toEqual(['schedule ran']);
      expect(runB.lines).toEqual(['log b1', 'schedule ran']);
    } finally {
      await app.shutdown();
    }
  });

  it('two attempts of one job class at once, and a job inside a job', async () => {
    const { app, tester } = await boot({ NODE_ENV: 'test' }, { test: true });

    try {
      const { log, query } = work(app);
      const [startedFirst, startedSecond, goFirst, goSecond] = [gate(), gate(), gate(), gate()];
      const first = attempt(app, 'first', async () => {
        log('first1');
        await query('first_q1');
        startedFirst.open();
        await goFirst.opened;
        log('first2');
        throw new Error('first failed');
      });
      const rejected = expect(first).rejects.toThrow('first failed');

      await startedFirst.opened;
      const second = attempt(app, 'second', async () => {
        log('second1');
        startedSecond.open();
        await goSecond.opened;
        await attempt(app, 'third', async () => {
          log('third1');
          await query('third_q1');
        });
        log('second2');
        await query('second_q1');
      });

      await startedSecond.opened;
      goFirst.open();
      await rejected;
      goSecond.open();
      await second;
      await tester!.settled();

      expect(batchOf(tester!, 'first1')).toEqual([
        'log first1',
        'query select 1 as first_q1',
        'log first2',
        'job failed',
        'exception first failed',
      ]);
      expect(batchOf(tester!, 'second1')).toEqual(['log second1', 'log second2', 'query select 1 as second_q1', 'job done']);
      expect(batchOf(tester!, 'third1')).toEqual(['log third1', 'query select 1 as third_q1', 'job done']);
    } finally {
      await app.shutdown();
    }
  });

  it('a job inside a run keeps its own batch, and the run goes on in its', async () => {
    const { app, tester } = await boot({ NODE_ENV: 'test' }, { test: true });

    try {
      const { log } = work(app);

      await scheduled(app, dueA, async () => {
        await attempt(app, 'in-run', async () => log('in the job'));
        log('in the run');

        return { outcome: 'ran' };
      });
      await tester!.settled();

      expect(batchOf(tester!, 'in the job')).toEqual(['log in the job', 'job done']);
      expect(batchOf(tester!, 'in the run')).toEqual(['log in the run', 'schedule ran']);
    } finally {
      await app.shutdown();
    }
  });

  it('a run started inside a request keeps its entries, and the request keeps its own', async () => {
    const { app, tester } = await boot({ NODE_ENV: 'test' }, { test: true });

    try {
      const { log } = work(app);
      const requestId = 'around-a-run';

      await trace(
        channels.tracing('http.request'),
        {
          ...messageBase(app),
          requestId,
          method: 'GET',
          path: '/run',
          url: 'http://localhost/run',
          headers: new Headers(),
          inProcess: false,
        },
        () =>
          runWithRequest({ requestId }, async () => {
            await scheduled(app, dueA, async () => {
              log('in the run');

              return { outcome: 'ran' };
            });
            log('in the request');
          }),
      );
      await tester!.settled();

      expect(batchOf(tester!, 'in the run')).toEqual(['log in the run', 'schedule ran']);
      expect(batchOf(tester!, 'in the request')).toEqual(['log in the request', 'request']);
    } finally {
      await app.shutdown();
    }
  });

  it("close() removes the recorder's wrapper of scheduled runs", async () => {
    const around = channels.around;
    const removals: (() => void)[] = [];
    const spy = vi.spyOn(channels, 'around').mockImplementation((app, name, wrapper) => {
      const off = vi.fn(around(app, name, wrapper));

      if (name === 'schedule.task') removals.push(off);

      return off;
    });

    try {
      const { app } = await boot({ NODE_ENV: 'test' }, { test: true });

      try {
        expect(removals).toHaveLength(1);
        expect(removals[0]).not.toHaveBeenCalled();
      } finally {
        await app.shutdown();
      }

      expect(removals[0]).toHaveBeenCalledOnce();
    } finally {
      spy.mockRestore();
    }
  });

  it('an ignored command that stays open is no batch, what runs in it is', async () => {
    const { app, tester } = await boot({ NODE_ENV: 'test' }, { test: true });

    try {
      const { log } = work(app);

      await trace(channels.tracing('command.run'), { ...messageBase(app), command: 'schedule:work', args: [] }, async () => {
        await scheduled(app, dueA, async () => {
          log('in the run');

          return { outcome: 'ran' };
        });
        log('outside the run');
      });
      await tester!.settled();

      expect(runDue(tester!, dueA).lines).toEqual(['log in the run', 'schedule ran']);
      expect(batchOf(tester!, 'outside the run')).toEqual(['log outside the run']);
      expect(tester!.entries('command')).toEqual([]);
    } finally {
      await app.shutdown();
    }
  });

  it('a recorded command around a run', async () => {
    const { app, tester } = await boot({ NODE_ENV: 'test' }, { test: true });

    try {
      const { log } = work(app);

      await trace(channels.tracing('command.run'), { ...messageBase(app), command: 'schedule:run', args: [] }, async () => {
        await scheduled(app, dueA, async () => {
          log('in the run');

          return { outcome: 'ran' };
        });
        log('in the command');
      });
      await tester!.settled();

      expect(runDue(tester!, dueA).lines).toEqual(['log in the run', 'schedule ran']);
      expect(batchOf(tester!, 'in the command')).toEqual(['log in the command', 'command schedule:run']);
    } finally {
      await app.shutdown();
    }
  });
});
