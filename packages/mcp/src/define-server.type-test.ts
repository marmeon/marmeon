// Type guarantees of `defineMcpServer()` and its tools — checked by `tsc` (typecheck), never run.
import { defineGuard, type AuthUser, type Credentials, type UserProvider } from '@marmeon/auth';
import { err, ok, type StandardSchemaV1 } from '@marmeon/core';
import { defineMiddleware, type HttpContext, type Next } from '@marmeon/http';
import { describe, expectTypeOf, it } from 'vitest';
import { defineMcpServer, everyToken, type McpResource, type McpResourceContents, type McpTool } from './index.ts';

interface OfficeUser {
  readonly id: string;
  readonly name: string;
}

declare class OfficeUsers implements UserProvider<OfficeUser> {
  findById(id: string): Promise<Credentials<OfficeUser> | undefined>;
  findForSignIn(identifier: string): Promise<Credentials<OfficeUser> | undefined>;
  updatePasswordHash(
    id: string,
    hash: never,
    options?: { readonly expected?: never; readonly sessionKey?: string; readonly expectedSessionKey?: string | null },
  ): Promise<boolean>;
  updateSessionKey(id: string, key: string, expected: string | null | undefined): Promise<boolean>;
  updateEverySessionKey(key: string): Promise<{ readonly accounts: number; readonly sampleId: string | undefined }>;
}

const TokenGuard = defineGuard('office', { users: OfficeUsers, tablePrefix: 'office_', accessTokens: true });
const PlainGuard = defineGuard('office', { users: OfficeUsers, tablePrefix: 'office_' });

const Office = defineMcpServer('office', { guard: TokenGuard, version: '1' });
const Desk = defineMcpServer('desk', { guard: 'api', version: '1' });

declare const input: StandardSchemaV1<unknown, { readonly orderId: string }>;

describe('defineMcpServer', () => {
  it('types the handler from the input and the caller from the guard', () => {
    Office.tool({
      name: 'find_order',
      description: 'Finds an order.',
      scopes: ['orders:read'],
      inputSchema: { type: 'object' },
      input,
      handle(arguments_, call) {
        expectTypeOf(arguments_).toEqualTypeOf<{ readonly orderId: string }>();
        expectTypeOf(call.caller.user).toEqualTypeOf<OfficeUser>();

        return ok({ orderId: arguments_.orderId });
      },
    });
    Desk.tool({
      name: 'find_order',
      description: 'Finds an order.',
      scopes: everyToken,
      inputSchema: { type: 'object' },
      input,
      handle(_arguments, call) {
        expectTypeOf(call.caller.user).toEqualTypeOf<AuthUser>();

        return ok(null);
      },
    });
  });

  it('refuses a guard without accessTokens', () => {
    // @ts-expect-error — the guard has no token store, so no authenticateToken().
    defineMcpServer('office', { guard: PlainGuard, version: '1' });
    // @ts-expect-error — only 'api' is a guard by name.
    defineMcpServer('office', { guard: 'web', version: '1' });
  });

  it('keeps the tools and resources of one user type apart from another', () => {
    expectTypeOf<McpTool<OfficeUser>>().not.toMatchTypeOf<McpTool<AuthUser>>();
    expectTypeOf<McpTool<AuthUser>>().not.toMatchTypeOf<McpTool<OfficeUser>>();
    expectTypeOf<McpResource<OfficeUser>>().not.toMatchTypeOf<McpResource<AuthUser>>();
    expectTypeOf<McpResource<AuthUser>>().not.toMatchTypeOf<McpResource<OfficeUser>>();

    // @ts-expect-error — a tool of a package's guard is no tool of the app's.
    Desk.register(undefined as never, { tools: [undefined as unknown as McpTool<OfficeUser>] });
  });

  it('refuses an object literal as a tool', () => {
    // @ts-expect-error — only tool() makes a tool.
    const tool: McpTool<AuthUser> = { name: 'find_order' };

    void tool;
  });

  it('refuses an empty scope list', () => {
    Desk.tool({
      name: 'find_order',
      description: 'Finds an order.',
      // @ts-expect-error — no default opens a tool: name a scope or use everyToken.
      scopes: [],
      inputSchema: { type: 'object' },
      input,
      handle: () => ok(null),
    });
  });

  it('types the caller of a resource from the guard', () => {
    Office.resource({
      uri: 'app://orders/today',
      name: 'Orders',
      scopes: ['orders:read'],
      read(call) {
        expectTypeOf(call.caller.user).toEqualTypeOf<OfficeUser>();

        return ok({ json: [1] });
      },
    });
    Office.resource({
      uri: 'app://orders/today',
      name: 'Orders',
      scopes: ['orders:read'],
      read: () => ok({ text: 'x', mimeType: 'text/plain' }),
    });
  });

  it('refuses a handler that returns no Result and a root schema that is no object', () => {
    Desk.tool({
      name: 'find_order',
      description: 'Finds an order.',
      scopes: everyToken,
      inputSchema: { type: 'object' },
      input,
      // @ts-expect-error — a handler returns ok() or err(), not a bare value.
      handle: () => ({ found: true }),
    });
    Desk.tool({
      name: 'find_order',
      description: 'Finds an order.',
      scopes: everyToken,
      // @ts-expect-error — the root of an input schema is an object.
      inputSchema: { type: 'string' },
      input,
      handle: () => ok(null),
    });
  });

  it('takes an interface with an optional field and refuses a Date in it', () => {
    interface Note {
      id: number;
      note?: string;
    }
    const note: Note = { id: 1 };

    Desk.tool({
      name: 'find_note',
      description: 'Finds a note.',
      scopes: everyToken,
      inputSchema: { type: 'object' },
      input,
      handle: () => ok(note),
    });
    Desk.tool({
      name: 'find_note',
      description: 'Finds a note.',
      scopes: everyToken,
      inputSchema: { type: 'object' },
      input,
      // @ts-expect-error — a Date is no JSON, in an optional field either.
      handle: () => ok({ id: 1, note: new Date() } satisfies { id: number; note?: Date }),
    });
  });

  it('takes a result of an interface and refuses a Date or a function in it', () => {
    interface Order {
      number: number;
      status: string;
      lines: { sku: string }[];
    }
    const order: Order = { number: 1, status: 'open', lines: [] };

    Desk.tool({
      name: 'find_order',
      description: 'Finds an order.',
      scopes: everyToken,
      inputSchema: { type: 'object' },
      input,
      handle: () => (order.number > 0 ? ok(order) : err({ kind: 'not-found' })),
    });
    Desk.resource({
      uri: 'app://orders/today',
      name: 'Orders',
      scopes: everyToken,
      read: () => ok({ json: order }),
    });
    Desk.tool({
      name: 'find_order',
      description: 'Finds an order.',
      scopes: everyToken,
      inputSchema: { type: 'object' },
      input,
      // @ts-expect-error — a Date is no JSON: send toISOString().
      handle: () => ok({ placedAt: new Date() }),
    });
    Desk.tool({
      name: 'find_order',
      description: 'Finds an order.',
      scopes: everyToken,
      inputSchema: { type: 'object' },
      input,
      // @ts-expect-error — a function is no JSON.
      handle: () => ok({ cancel: () => 1 }),
    });
    Desk.resource({
      uri: 'app://orders/today',
      name: 'Orders',
      scopes: everyToken,
      // @ts-expect-error — a Date is no JSON in a resource either.
      read: () => ok({ json: { placedAt: new Date() } }),
    });
  });

  it('keeps the text and the JSON of resource contents apart', () => {
    // @ts-expect-error — contents are text or JSON, not both.
    const both: McpResourceContents = { text: 'x', json: 1 };
    // @ts-expect-error — a mime type belongs to text; JSON has its own.
    const mime: McpResourceContents = { json: 1, mimeType: 'text/plain' };

    void both;
    void mime;
  });
});

describe('the routes of a server', () => {
  it('takes middleware classes that need nothing from the context, and a request context for the key', () => {
    class Plain {
      handle(_ctx: HttpContext, next: Next<{}>) {
        return next();
      }
    }
    class NeedsUser {
      handle(ctx: HttpContext<{ readonly user: unknown }>, next: Next<{}>) {
        void ctx.user;

        return next();
      }
    }

    Office.routes({ path: '/mcp', middleware: [Plain] });
    // @ts-expect-error — it runs before the token: there is no `ctx.user` yet.
    Office.routes({ middleware: [NeedsUser] });
    // @ts-expect-error — a `defineMiddleware()` object is no class.
    Office.routes({ middleware: [defineMiddleware('plain', (_ctx, next) => next())] });
    // @ts-expect-error — an unknown option.
    Office.routes({ middlewares: [Plain] });
    // @ts-expect-error — the key is made from a request context, not from a token.
    Office.tokenKey({ id: 1 });
    // @ts-expect-error — nor from a string.
    Office.tokenKey('office:1');
    expectTypeOf(Office.tokenKey).parameter(0).toEqualTypeOf<HttpContext>();
  });
});
