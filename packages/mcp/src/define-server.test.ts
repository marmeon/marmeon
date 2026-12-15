import { defineGuard, type UserProvider } from '@marmeon/auth';
import { Container, ok } from '@marmeon/core';
import { describe, expect, it } from 'vitest';
import { defineMcpServer, everyToken } from './index.ts';
import { serverSettings } from './define-server.ts';
import { storedResource } from './resources.ts';
import { storedTool } from './tools.ts';

interface OfficeUser {
  readonly id: string;
}

class OfficeUsers {}

const guardOptions = { users: OfficeUsers as unknown as new () => UserProvider<OfficeUser>, tablePrefix: 'office_' };
const OfficeGuard = defineGuard('office', { ...guardOptions, accessTokens: true });
const PlainGuard = defineGuard('plain', { ...guardOptions, tablePrefix: 'plain_' });

const input = { '~standard': { version: 1, vendor: 'test', validate: (value: unknown) => ({ value }) } } as never;
const inputSchema = { type: 'object', properties: { id: { type: 'string' } } } as const;

const Server = defineMcpServer('desk', { guard: 'api', version: '1.0.0' });
const Other = defineMcpServer('other', { guard: 'api', version: '1.0.0' });

function toolOptions(extra: Record<string, unknown> = {}) {
  return {
    name: 'find_order',
    description: 'Finds an order.',
    scopes: ['orders:read'],
    inputSchema,
    input,
    handle: () => ok({ found: true }),
    ...extra,
  } as never;
}

function resourceOptions(extra: Record<string, unknown> = {}) {
  return { uri: 'app://orders/today', name: 'Orders', scopes: ['orders:read'], read: () => ok({ json: [] }), ...extra } as never;
}

function registryOf(container: Container, server = Server) {
  return container.make(serverSettings(server)!.registry);
}

describe('defineMcpServer', () => {
  it('names the limiter after the server and keeps the defaults', () => {
    const settings = serverSettings(Server)!;

    expect(Server.name).toBe('desk');
    expect(Server.limiter).toBe('mcp.desk');
    expect(settings.maxBodyBytes).toBe(1_048_576);
    expect(settings.origins).toEqual([]);
    expect(settings.guard).toBe('api');
    expect(settings.version).toBe('1.0.0');
    expect(settings.title).toBeUndefined();
    expect(settings.instructions).toBeUndefined();
  });

  it('keeps the options: a guard object, title, instructions, a body limit and a frozen copy of the origins', () => {
    const origins = ['https://admin.example.com', 'http://localhost:3000'];
    const server = defineMcpServer('office', {
      guard: OfficeGuard,
      version: '2',
      title: 'Office',
      instructions: 'Ask for orders.',
      origins,
      maxBodyBytes: 4096,
    });
    const settings = serverSettings(server)!;

    origins.push('https://evil.example');

    expect(settings.guard).toBe(OfficeGuard);
    expect(settings.title).toBe('Office');
    expect(settings.instructions).toBe('Ask for orders.');
    expect(settings.maxBodyBytes).toBe(4096);
    expect(settings.origins).toEqual(['https://admin.example.com', 'http://localhost:3000']);
    expect(Object.isFrozen(settings)).toBe(true);
    expect(Object.isFrozen(settings.origins)).toBe(true);
  });

  it.each([
    ['a name that starts with a digit', () => defineMcpServer('1desk', { guard: 'api', version: '1' }), /name/],
    ['an uppercase name', () => defineMcpServer('Desk', { guard: 'api', version: '1' }), /name/],
    ['a name over 32 characters', () => defineMcpServer('a'.repeat(33), { guard: 'api', version: '1' }), /name/],
    ['a name that is no string', () => defineMcpServer(1 as never, { guard: 'api', version: '1' }), /name/],
    [
      'options that are null',
      () => defineMcpServer('desk', null as never),
      /"desk": defineMcpServer\(\) takes an options object/,
    ],
    ['options that are no object', () => defineMcpServer('desk', 'api' as never), /takes an options object/],
    ['an empty version', () => defineMcpServer('desk', { guard: 'api', version: ' ' }), /"version"/],
    ['a version that is no string', () => defineMcpServer('desk', { guard: 'api', version: 1 as never }), /"version"/],
    ['a title that is no string', () => defineMcpServer('desk', { guard: 'api', version: '1', title: 1 as never }), /"title"/],
    [
      'instructions that are no string',
      () => defineMcpServer('desk', { guard: 'api', version: '1', instructions: {} as never }),
      /"instructions"/,
    ],
    ['a guard that is none', () => defineMcpServer('desk', { guard: 'web' as never, version: '1' }), /"guard"/],
    [
      'a plain object with authenticateToken',
      () => defineMcpServer('desk', { guard: { authenticateToken() {} } as never, version: '1' }),
      /"guard"/,
    ],
    [
      'a guard defined without accessTokens',
      () => defineMcpServer('desk', { guard: PlainGuard as never, version: '1' }),
      /"guard"/,
    ],
    [
      'an origin with a path',
      () => defineMcpServer('desk', { guard: 'api', version: '1', origins: ['https://a.example/x'] }),
      /"origins"/,
    ],
    [
      'an origin with a trailing slash',
      () => defineMcpServer('desk', { guard: 'api', version: '1', origins: ['https://a.example/'] }),
      /"origins"/,
    ],
    [
      'an origin with the default port',
      () => defineMcpServer('desk', { guard: 'api', version: '1', origins: ['https://a.example:443'] }),
      /"origins"/,
    ],
    [
      'an origin with an uppercase host',
      () => defineMcpServer('desk', { guard: 'api', version: '1', origins: ['https://A.example'] }),
      /"origins"/,
    ],
    [
      'an origin of another scheme',
      () => defineMcpServer('desk', { guard: 'api', version: '1', origins: ['ftp://a.example'] }),
      /"origins"/,
    ],
    ['the origin "null"', () => defineMcpServer('desk', { guard: 'api', version: '1', origins: ['null'] }), /"origins"/],
    [
      'origins that are no list',
      () => defineMcpServer('desk', { guard: 'api', version: '1', origins: 'https://a.example' as never }),
      /"origins"/,
    ],
    ['a body limit of 0', () => defineMcpServer('desk', { guard: 'api', version: '1', maxBodyBytes: 0 }), /"maxBodyBytes"/],
    [
      'a fractional body limit',
      () => defineMcpServer('desk', { guard: 'api', version: '1', maxBodyBytes: 1.5 }),
      /"maxBodyBytes"/,
    ],
    [
      'an unsafe body limit',
      () => defineMcpServer('desk', { guard: 'api', version: '1', maxBodyBytes: 2 ** 53 }),
      /"maxBodyBytes"/,
    ],
  ])('refuses %s with H17 and names the field', (_name, define, field) => {
    expect(define).toThrow(TypeError);
    expect(define).toThrow(/^\[marmeon:H17\] /);
    expect(define).toThrow(field);
  });

  it('takes a real guard with accessTokens', () => {
    expect(defineMcpServer('office', { guard: OfficeGuard, version: '2' }).name).toBe('office');
  });
});

describe('tool()', () => {
  it('stores a valid tool, frozen, with its title', () => {
    const tool = Server.tool(toolOptions({ title: 'Find an order' }));
    const stored = storedTool(tool)!;

    expect(tool.name).toBe('find_order');
    expect(stored.title).toBe('Find an order');
    expect(stored.scopes).toEqual(['orders:read']);
    expect(Object.isFrozen(stored)).toBe(true);
    expect(Object.isFrozen(stored.inputSchema)).toBe(true);
    expect(Object.isFrozen(stored.scopes)).toBe(true);
  });

  it('keeps what it advertised when the caller mutates its objects afterwards', () => {
    const schema = { type: 'object', properties: { id: { type: 'string' } } };
    const output = { type: 'object', properties: { ok: { type: 'boolean' } } };
    const annotations = { readOnlyHint: true };
    const scopes = ['orders:read'];
    const stored = storedTool(Server.tool(toolOptions({ inputSchema: schema, outputSchema: output, annotations, scopes })))!;

    (schema.properties as Record<string, unknown>).secret = { type: 'string' };
    schema.type = 'string';
    (output.properties as Record<string, unknown>).secret = { type: 'string' };
    (annotations as Record<string, unknown>).destructiveHint = false;
    scopes.push('admin');

    expect(stored.inputSchema).toEqual({ type: 'object', properties: { id: { type: 'string' } } });
    expect(stored.outputSchema).toEqual({ type: 'object', properties: { ok: { type: 'boolean' } } });
    expect(stored.annotations).toEqual({ readOnlyHint: true });
    expect(stored.scopes).toEqual(['orders:read']);
    expect(Object.isFrozen(stored.outputSchema)).toBe(true);
    expect(Object.isFrozen(stored.annotations)).toBe(true);
  });

  it('stores the scopes it checked when a getter would answer differently the second time', () => {
    let reads = 0;
    const options = toolOptions();

    Object.defineProperty(options, 'scopes', { get: () => (reads++ === 0 ? ['orders:read'] : ['admin']), enumerable: true });

    expect(storedTool(Server.tool(options))!.scopes).toEqual(['orders:read']);
  });

  it('takes a class instance whose handle is a method, and keeps its this', () => {
    class Lookup {
      readonly name = 'find_order';
      readonly description = 'Finds an order.';
      readonly scopes = ['orders:read'];
      readonly inputSchema = inputSchema;
      readonly input = input;
      readonly answer = 'found';
      handle() {
        return ok({ answer: this.answer });
      }
    }
    const stored = storedTool(Server.tool(new Lookup() as never))!;

    expect(stored.handle({} as never, {} as never)).toEqual(ok({ answer: 'found' }));
  });

  it('takes everyToken as scopes', () => {
    expect(storedTool(Server.tool(toolOptions({ scopes: everyToken })))!.scopes).toBe(everyToken);
  });

  it.each([
    ['a name with a space', { name: 'find order' }, /"name"/],
    ['an empty name', { name: '' }, /"name"/],
    ['a name over 128 characters', { name: 'a'.repeat(129) }, /"name"/],
    ['no name', { name: undefined }, /"name"/],
    ['a title that is no string', { title: 1 }, /"title"/],
    ['an empty description', { description: ' ' }, /"description"/],
    ['no scopes', { scopes: undefined }, /"scopes"/],
    ['an empty scope list', { scopes: [] }, /"scopes"/],
    ['an empty scope', { scopes: [''] }, /"scopes"/],
    ['a scope that is no string', { scopes: [1] }, /"scopes"/],
    ['a scope twice', { scopes: ['a', 'a'] }, /"scopes".*twice/],
    ['a string as scopes', { scopes: 'orders:read' }, /"scopes"/],
    ['scopes of an array without elements', { scopes: Array.from({ length: 1 }) }, /"scopes"/],
    ['a hole in the scopes', { scopes: Object.assign([], { 1: 'x' }) }, /"scopes"/],
    ['an input schema that is not JSON', { inputSchema: { type: 'object', default: new Date() } }, /"inputSchema"/],
    ['an input schema with an undefined value', { inputSchema: { type: 'object', title: undefined } }, /"inputSchema"/],
    ['an input schema of an array', { inputSchema: [] }, /"inputSchema"/],
    ['an input schema without type object', { inputSchema: { type: 'string' } }, /"inputSchema"/],
    ['an input schema without a type', { inputSchema: {} }, /"inputSchema"/],
    [
      'x-mcp-header in the input schema',
      { inputSchema: { type: 'object', properties: { a: { type: 'string', 'x-mcp-header': 'A' } } } },
      /"inputSchema".*x-mcp-header/,
    ],
    [
      'x-mcp-header in an array of the input schema',
      { inputSchema: { type: 'object', anyOf: [{ 'x-mcp-header': 'A' }] } },
      /"inputSchema".*x-mcp-header/,
    ],
    ['an output schema that is not JSON', { outputSchema: { type: 'object', default: Number.NaN } }, /"outputSchema"/],
    [
      'x-mcp-header in the output schema',
      { outputSchema: { type: 'object', 'x-mcp-header': 'A' } },
      /"outputSchema".*x-mcp-header/,
    ],
    ['an annotation that is none', { annotations: { dangerous: true } }, /"annotations".*"dangerous"/],
    ['a title annotation that is no string', { annotations: { title: true } }, /"annotations".*"title"/],
    ['a hint that is no boolean', { annotations: { readOnlyHint: 'yes' } }, /"annotations".*"readOnlyHint"/],
    ['an input that is no Standard Schema', { input: { validate: () => ({ value: 1 }) } }, /"input"/],
    ['no input', { input: undefined }, /"input"/],
    ['a handler that is no function', { handle: 'nope' }, /"handle"/],
  ])('refuses %s with H17, naming the server and the field', (_name, extra, field) => {
    const make = () => Server.tool(toolOptions(extra));

    expect(make).toThrow(/^\[marmeon:H17\] The MCP server "desk"/);
    expect(make).toThrow(field);
  });

  it('refuses options that are no object with H17', () => {
    expect(() => Server.tool(null as never)).toThrow(/^\[marmeon:H17\] The MCP server "desk": tool\(\) takes an options object/);
  });

  it('accepts the five annotations', () => {
    const annotations = { title: 'Find', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

    expect(storedTool(Server.tool(toolOptions({ annotations })))!.annotations).toEqual(annotations);
  });
});

describe('resource()', () => {
  it('stores a valid resource, frozen, with its optional fields', () => {
    const resource = Server.resource(resourceOptions({ mimeType: 'application/json', title: 'Orders', description: 'Today' }));
    const stored = storedResource(resource)!;

    expect(resource.uri).toBe('app://orders/today');
    expect(stored.mimeType).toBe('application/json');
    expect(stored.title).toBe('Orders');
    expect(stored.description).toBe('Today');
    expect(Object.isFrozen(stored)).toBe(true);
    expect(Object.isFrozen(stored.scopes)).toBe(true);
  });

  it('keeps its scopes when the caller mutates the list afterwards', () => {
    const scopes = ['orders:read'];
    const stored = storedResource(Server.resource(resourceOptions({ scopes })))!;

    scopes.push('admin');

    expect(stored.scopes).toEqual(['orders:read']);
  });

  it('stores the scopes it checked when a getter would answer differently the second time', () => {
    let reads = 0;
    const options = resourceOptions();

    Object.defineProperty(options, 'scopes', { get: () => (reads++ === 0 ? ['orders:read'] : ['admin']), enumerable: true });

    expect(storedResource(Server.resource(options))!.scopes).toEqual(['orders:read']);
  });

  it('takes a class instance whose read is a method, and keeps its this', () => {
    class Today {
      readonly uri = 'app://orders/today';
      readonly name = 'Orders';
      readonly scopes = ['orders:read'];
      readonly body = 'today';
      read() {
        return ok({ text: this.body });
      }
    }
    const stored = storedResource(Server.resource(new Today() as never))!;

    expect(stored.read({} as never)).toEqual(ok({ text: 'today' }));
  });

  it('takes everyToken as scopes', () => {
    expect(storedResource(Server.resource(resourceOptions({ scopes: everyToken })))!.scopes).toBe(everyToken);
  });

  it('takes a uri of 2048 characters and refuses one of 2049', () => {
    const uri = (length: number) => `app://x/${'a'.repeat(length - 'app://x/'.length)}`;

    expect(() => Server.resource(resourceOptions({ uri: uri(2048) }))).not.toThrow();
    expect(() => Server.resource(resourceOptions({ uri: uri(2049) }))).toThrow(/^\[marmeon:H17\] .*"uri"/);
  });

  it.each([
    ['a relative uri', { uri: '/orders' }, /"uri"/],
    ['a uri that is no uri', { uri: 'orders today' }, /"uri"/],
    ['an empty uri', { uri: '' }, /"uri"/],
    ['a javascript: uri', { uri: 'javascript:alert(1)' }, /"uri".*javascript:/],
    ['a vbscript: uri', { uri: 'VBScript:msgbox(1)' }, /"uri".*vbscript:/],
    ['a data: uri', { uri: 'data:text/plain,hi' }, /"uri".*data:/],
    ['a file: uri', { uri: 'file:///etc/passwd' }, /"uri".*file:/],
    ['no name', { name: '' }, /"name"/],
    ['a title that is no string', { title: 1 }, /"title"/],
    ['a description that is no string', { description: 1 }, /"description"/],
    ['a mime type that is none', { mimeType: 'json' }, /"mimeType"/],
    ['a mime type over 255 characters', { mimeType: `text/${'a'.repeat(251)}` }, /"mimeType"/],
    ['no scopes', { scopes: [] }, /"scopes"/],
    ['a scope twice', { scopes: ['a', 'a'] }, /"scopes".*twice/],
    ['a hole in the scopes', { scopes: Object.assign([], { 1: 'x' }) }, /"scopes"/],
    ['a read that is no function', { read: 1 }, /"read"/],
  ])('refuses %s with H17, naming the server and the field', (_name, extra, field) => {
    const make = () => Server.resource(resourceOptions(extra));

    expect(make).toThrow(/^\[marmeon:H17\] The MCP server "desk"/);
    expect(make).toThrow(field);
  });
});

describe('register()', () => {
  it('leaves a frozen registry with the registered lists in the container', () => {
    const container = new Container();
    const tool = Server.tool(toolOptions());
    const resource = Server.resource(resourceOptions());
    const tools = [tool];
    const resources = [resource];

    Server.register(container, { tools, resources });
    tools.push(Server.tool(toolOptions({ name: 'other_tool' })));
    resources.length = 0;

    const registry = registryOf(container);

    expect(Object.isFrozen(registry)).toBe(true);
    expect(registry.tools).toEqual([tool]);
    expect(registry.resources).toEqual([resource]);
    expect(Object.isFrozen(registry.tools)).toBe(true);
    expect(Object.isFrozen(registry.resources)).toBe(true);
  });

  it('leaves no resources in the registry when none are given', () => {
    const container = new Container();

    Server.register(container, { tools: [] });

    expect(registryOf(container).resources).toBeUndefined();
  });

  it('refuses a second registration in the same container with H17, and takes one in another', () => {
    const container = new Container();

    Server.register(container, { tools: [] });

    expect(() => Server.register(container, { tools: [] })).toThrow(/^\[marmeon:H17\] .*twice/);
    expect(() => Server.register(new Container(), { tools: [] })).not.toThrow();
  });

  it('refuses a tool of another server in a static list with H17', () => {
    const foreign = Other.tool(toolOptions());

    expect(() => Server.register(new Container(), { tools: [foreign as never] })).toThrow(/^\[marmeon:H17\] .*"tools"/);
  });

  it('refuses a resource of another server in a static list with H17', () => {
    const foreign = Other.resource(resourceOptions());

    expect(() => Server.register(new Container(), { tools: [], resources: [foreign as never] })).toThrow(
      /^\[marmeon:H17\] .*"resources"/,
    );
  });

  it('refuses a tool among the resources and a resource among the tools with H17', () => {
    const tool = Server.tool(toolOptions());
    const resource = Server.resource(resourceOptions());

    expect(() => Server.register(new Container(), { tools: [], resources: [tool as never] })).toThrow(
      /^\[marmeon:H17\] .*"resources"/,
    );
    expect(() => Server.register(new Container(), { tools: [resource as never] })).toThrow(/^\[marmeon:H17\] .*"tools"/);
  });

  it('refuses an object literal that looks like a tool with H17', () => {
    expect(() => Server.register(new Container(), { tools: [{ name: 'find_order' } as never] })).toThrow(/^\[marmeon:H17\] /);
  });

  it('refuses two tools with the same name and two resources with the same uri with H17', () => {
    const one = Server.tool(toolOptions());
    const two = Server.tool(toolOptions());

    expect(() => Server.register(new Container(), { tools: [one, two] })).toThrow(/^\[marmeon:H17\] .*"find_order" twice/);

    const first = Server.resource(resourceOptions());
    const second = Server.resource(resourceOptions());

    expect(() => Server.register(new Container(), { tools: [], resources: [first, second] })).toThrow(
      /^\[marmeon:H17\] .*"app:\/\/orders\/today" twice/,
    );
  });

  it('refuses a registration that is null or has no tools list with H17', () => {
    expect(() => Server.register(new Container(), null as never)).toThrow(/^\[marmeon:H17\] .*register\(\)/);
    expect(() => Server.register(new Container(), {} as never)).toThrow(/^\[marmeon:H17\] .*"tools"/);
  });

  it('keeps a function as the list and leaves its check to the request', () => {
    const container = new Container();
    const tools = () => [];
    const resources = () => [];

    Server.register(container, { tools, resources });

    expect(registryOf(container).tools).toBe(tools);
    expect(registryOf(container).resources).toBe(resources);
  });

  it('binds no registry when the registration failed', () => {
    const container = new Container();

    expect(() => Server.register(container, { tools: [{ name: 'x' } as never] })).toThrow();
    expect(container.has(serverSettings(Server)!.registry)).toBe(false);
    expect(() => Server.register(container, { tools: [] })).not.toThrow();
  });
});
