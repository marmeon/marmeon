import { AccessTokenStore, AuthServiceProvider, defineGuard, UserProvider } from '@marmeon/auth';
import { CacheServiceProvider } from '@marmeon/cache';
import {
  Clock,
  createApplication,
  defineModule,
  Logger,
  type Application,
  type Container,
  type ServiceProvider,
} from '@marmeon/core';
import { TestClock } from '@marmeon/core/testing';
import { Connections, DatabaseServiceProvider, Migrator, sql } from '@marmeon/database';
import { EncryptionServiceProvider, generateKey } from '@marmeon/encryption';
import { HttpServiceProvider, type MiddlewareClass } from '@marmeon/http';
import { defineRoutes, everyone } from '@marmeon/router';
import { createHttpKernel, ServerServiceProvider } from '@marmeon/server';
import { CsrfProtection, SessionServiceProvider } from '@marmeon/session';
import { workspaceTempDir } from '../../../../scripts/test/temp-dir.js';
import { defineMcpServer, endpointOf, type McpRegistration } from '../define-server.ts';
import type { McpRoutesOptions } from '../routes.ts';
import { MemoryUsers } from './users.ts';

export interface OfficeUser {
  readonly id: number;
  readonly name: string;
}

interface AppUser {
  readonly id: number;
  readonly name: string;
}

// The same id 1 in every user table: only the guard tells the accounts apart.
const appUsers = new MemoryUsers<AppUser>();
const officeUsers = new MemoryUsers<OfficeUser>();
const deskUsers = new MemoryUsers<OfficeUser>();

class OfficeUsers extends MemoryUsers<OfficeUser> {
  constructor() {
    super();

    return officeUsers;
  }
}

class DeskUsers extends MemoryUsers<OfficeUser> {
  constructor() {
    super();

    return deskUsers;
  }
}

export const OfficeGuard = defineGuard('office', { users: OfficeUsers, tablePrefix: 'office_', accessTokens: true });
export const DeskGuard = defineGuard('desk', { users: DeskUsers, tablePrefix: 'desk_', accessTokens: true });

/** Allows the office's user 1 only. */
export class OfficePolicy {
  static readonly guard = OfficeGuard;
  create(user: OfficeUser) {
    return user.id === 1;
  }
}

export const APP_URL = 'https://app.example.test';
export const LISTED_ORIGIN = 'https://admin.example.test';

/** The server of the app's own tokens and the server of the `office` guard; both allow `LISTED_ORIGIN` besides `APP_URL`. */
export const AppServer = defineMcpServer('app', { guard: 'api', version: '1.0.0', origins: [LISTED_ORIGIN] });
export const OfficeServer = defineMcpServer('office', {
  guard: OfficeGuard,
  version: '2.0.0',
  title: 'Office desk',
  instructions: 'Use it for office work.',
  origins: [LISTED_ORIGIN],
  maxBodyBytes: 2048,
});

/** Registers the servers named in `registered`. */
function providerFor(
  registered: readonly ('app' | 'office')[],
  office: McpRegistration<OfficeUser>,
  extra?: (container: Container) => void,
): new () => ServiceProvider {
  return class McpTestProvider implements ServiceProvider {
    register(container: Container): void {
      if (registered.includes('app')) AppServer.register(container, { tools: [] });
      if (registered.includes('office')) OfficeServer.register(container, office);
      extra?.(container);
    }
  };
}

class GuardsProvider implements ServiceProvider {
  register(container: Container): void {
    OfficeGuard.register(container);
    DeskGuard.register(container);
  }
}

const forever = { abilities: ['*'], expiresIn: null } as const;

export interface BootOptions {
  /** The servers a provider registers (both by default): the routes of another one must stop the start. */
  readonly registered?: readonly ('app' | 'office')[];
  /** The options of the office server's routes; `{ path: '/office/mcp' }` by default. */
  readonly officeRoutes?: McpRoutesOptions;
  /** What the provider registers for the office server; no tools and no resources by default. */
  readonly office?: McpRegistration<OfficeUser>;
  /** Runs in the provider's `register()`, to bind what a registered function reads. */
  readonly register?: (container: Container) => void;
  /** Global middleware of the app. */
  readonly middleware?: MiddlewareClass<{}, {}>[];
}

/** An app with two token guards, the two servers on the `api` group, and a hand-wired route that reaches the office endpoint behind the desk's token. */
export async function bootMcpApp(options: BootOptions = {}) {
  appUsers.rows.clear();
  officeUsers.rows.clear();
  deskUsers.rows.clear();
  const clock = new TestClock();
  const errors: string[] = [];
  const logger = {
    debug() {},
    info() {},
    warn() {},
    error: (message: string, context?: unknown) =>
      void errors.push(
        `${message} ${JSON.stringify(context, (_key, value) => (value instanceof Error ? value.message : value))}`,
      ),
    child: () => logger,
  } as unknown as Logger;
  const application: Application = await createApplication(
    {
      root: workspaceTempDir('marmeon-mcp-'),
      discover: false,
      ...(options.middleware ? { middleware: { global: options.middleware } } : {}),
      providers: [
        EncryptionServiceProvider,
        HttpServiceProvider,
        ServerServiceProvider,
        SessionServiceProvider,
        DatabaseServiceProvider,
        CacheServiceProvider,
        GuardsProvider,
        AuthServiceProvider,
        providerFor(options.registered ?? ['app', 'office'], options.office ?? { tools: [], resources: [] }, options.register),
      ],
      modules: [
        defineModule({ name: 'mcp-test', migrations: new URL('../__fixtures__/migrations/', import.meta.url) }),
        defineModule({
          name: 'mcp-routes',
          apiRoutes: defineRoutes((Route) => {
            OfficeServer.routes(options.officeRoutes ?? { path: '/office/mcp' }).register(Route);
            AppServer.routes({ path: '/app/mcp' }).register(Route);
            // Wired wrong: the office endpoint behind the desk guard's token.
            Route.middleware(DeskGuard.authenticateToken()).authorize(everyone).post('/crossed/mcp', endpointOf(OfficeServer)!);
          }),
        }),
      ],
    },
    {
      env: {
        NODE_ENV: 'test',
        APP_KEY: generateKey(),
        APP_URL,
        SESSION_DRIVER: 'memory',
        SESSION_LOTTERY: '0/1',
        LOG_LEVEL: 'silent',
        CACHE_DRIVER: 'memory',
        HASH_ARGON_MEMORY_KB: '1024',
        HASH_ARGON_TIME: '1',
        DB_DATABASE: ':memory:',
      },
      override: (container: Container) => {
        container.instance(UserProvider, appUsers as unknown as UserProvider);
        container.make(CsrfProtection).disable();
        container.instance(Clock, clock);
        container.instance(Logger, logger);
      },
    },
  );
  const { container } = application;

  await container.make(Migrator).migrate();

  appUsers.add({ id: 1, name: 'App Ada' });
  officeUsers.add({ id: 1, name: 'Office Ada' });
  deskUsers.add({ id: 1, name: 'Desk Ada' });

  const appTokens = container.make(AccessTokenStore);
  const officeTokens = container.make(OfficeGuard.AccessTokens);
  const deskTokens = container.make(DeskGuard.AccessTokens);
  const kernel = createHttpKernel(application);

  return {
    application,
    kernel,
    clock,
    errors,
    appTokens,
    officeTokens,
    deskTokens,
    /** Another account of the office guard (the table starts with user 1 only). */
    addOfficeUser: (user: OfficeUser) => officeUsers.add(user),
    app: await appTokens.create(1, 'app', forever),
    office: await officeTokens.create(1, 'office', forever),
    desk: await deskTokens.create(1, 'desk', forever),
    /** The raw `last_used_at` of the office token table, read without noting a use. */
    async lastUsed(table = 'office_personal_access_tokens'): Promise<unknown[]> {
      const rows = await sql<{ last_used_at: unknown }>`select last_used_at from ${sql.table(table)}`.execute(
        container.make(Connections).get(),
      );

      return rows.rows.map((row) => row.last_used_at);
    },
  };
}

export type McpApp = Awaited<ReturnType<typeof bootMcpApp>>;

const VERSION = '2026-07-28';

/** A modern request: the header set and the `_meta` of the revision, plus what the test changes. */
export function modernRequest(
  method: string,
  params: Record<string, unknown> = {},
  options: { readonly token?: string; readonly headers?: Record<string, string>; readonly id?: unknown } = {},
): { readonly init: RequestInit } {
  const body = {
    jsonrpc: '2.0',
    id: options.id ?? 1,
    method,
    params: {
      ...params,
      _meta: { 'io.modelcontextprotocol/protocolVersion': VERSION, 'io.modelcontextprotocol/clientCapabilities': {} },
    },
  };

  return {
    init: {
      method: 'POST',
      body: JSON.stringify(body),
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': VERSION,
        'mcp-method': method,
        ...(options.token === undefined ? {} : { authorization: `Bearer ${options.token}` }),
        ...options.headers,
      },
    },
  };
}
