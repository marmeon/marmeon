import { PendingTestResponse } from './pending.ts';
import type { TestResponse } from './response.ts';

const VERSION = '2026-07-28';
const META_VERSION = 'io.modelcontextprotocol/protocolVersion';
const META_CAPABILITIES = 'io.modelcontextprotocol/clientCapabilities';
const META_CLIENT_INFO = 'io.modelcontextprotocol/clientInfo';

/** A JSON value, as an MCP message carries it. */
export type McpTestJson = string | number | boolean | null | readonly McpTestJson[] | { readonly [key: string]: McpTestJson };

/** A value of the arguments that JSON can carry; an interface-typed object passes, a function or `undefined` does not. */
type CheckValue<V> = V extends string | number | boolean | null
  ? V
  : V extends (...args: never[]) => unknown
    ? never
    : V extends readonly (infer E)[]
      ? readonly CheckValue<E>[]
      : V extends object
        ? CheckObject<V>
        : never;

type CheckObject<A> = {
  readonly [K in keyof A]: {} extends Pick<A, K> // an optional property may be absent
    ? CheckValue<Exclude<A[K], undefined>> | undefined
    : CheckValue<A[K]>;
};

/**
 * The arguments of a tool call: an object of JSON values, an interface-typed one too, nested as deep as you like (an argument typed as a union of objects is
 * refused: narrow it first). A string, an array, a function or `undefined` is refused.
 */
export type McpTestArguments<A extends object = object> = A extends readonly unknown[] | ((...args: never[]) => unknown)
  ? never
  : CheckObject<A>;

/** The JSON-RPC message an MCP endpoint answered with: `result` or `error`; neither for a notification (`202`). */
export interface McpTestRpc {
  readonly jsonrpc?: string;
  readonly id?: number | string | null;
  readonly result?: { readonly [key: string]: McpTestJson | undefined };
  readonly error?: { readonly code: number; readonly message: string; readonly data?: McpTestJson };
}

/** The response of an MCP endpoint: every assertion of a response, and the answered message as `rpc`. */
export type McpTestResponse = TestResponse & {
  /** The body parsed as a JSON-RPC message; `{}` when the answer has no body. */
  readonly rpc: McpTestRpc;
};

/** Sends one POST: the body text and the headers the client built. @internal */
export type McpTransport = (body: string, headers: Record<string, string>) => PromiseLike<TestResponse>;

/** The value of an `Mcp-Name` header: as it is where the header can carry it, else in the `=?base64?…?=` form. */
function headerValue(value: string): string {
  if (/^[\x21-\x7E]([\x20-\x7E]*[\x21-\x7E])?$/.test(value) && !value.includes(',') && !value.startsWith('=?base64?')) {
    return value;
  }

  return `=?base64?${Buffer.from(value, 'utf8').toString('base64')}?=`;
}

/**
 * Calls an MCP endpoint of the app as a client of the `2026-07-28` revision: `app.actingAs(user, { guard: 'api', abilities }).mcp('/mcp')`.
 * Every method sends the headers and the `_meta` the endpoint requires, and answers the response with `rpc`.
 * See `docs/mcp-endpoints.md#testing`.
 */
export class McpTestClient {
  readonly #transport: McpTransport;
  #id = 0;

  /** @internal */
  constructor(transport: McpTransport) {
    this.#transport = transport;
  }

  /** `server/discover`. */
  discover(): PendingTestResponse<McpTestResponse> {
    return this.#call('server/discover', {});
  }

  /** `tools/list`. */
  listTools(): PendingTestResponse<McpTestResponse> {
    return this.#call('tools/list', {});
  }

  /** `tools/call`; `Mcp-Name` is the tool's name. `args` is an object of JSON values (see {@link McpTestArguments}); a union-typed object is refused, narrow it first. */
  callTool<const A extends object = {}>(name: string, args?: A & McpTestArguments<A>): PendingTestResponse<McpTestResponse> {
    return this.#call('tools/call', { name, arguments: args ?? {} }, name);
  }

  /** `resources/list`. */
  listResources(): PendingTestResponse<McpTestResponse> {
    return this.#call('resources/list', {});
  }

  /** `resources/read`; `Mcp-Name` is the URI, in the base64 form where the header needs it. */
  readResource(uri: string): PendingTestResponse<McpTestResponse> {
    return this.#call('resources/read', { uri }, uri);
  }

  /**
   * Sends `body` as it is (an object as JSON, a string as text) with the headers of a POST of JSON, then `headers` — which replace
   * these by name, for a request the other methods cannot build.
   */
  send(body: unknown, headers: Record<string, string> = {}): PendingTestResponse<McpTestResponse> {
    const text = typeof body === 'string' ? body : JSON.stringify(body);
    const sent: Record<string, string> = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
    const replaced = new Set(Object.keys(headers).map((name) => name.toLowerCase()));

    for (const name of Object.keys(sent)) if (replaced.has(name)) delete sent[name];

    return new PendingTestResponse(Promise.resolve(this.#transport(text, { ...sent, ...headers })).then(withRpc));
  }

  #call(method: string, params: Record<string, unknown>, name?: string): PendingTestResponse<McpTestResponse> {
    const body = {
      jsonrpc: '2.0',
      id: ++this.#id,
      method,
      params: {
        ...params,
        _meta: {
          [META_VERSION]: VERSION,
          [META_CAPABILITIES]: {},
          [META_CLIENT_INFO]: { name: 'marmeon-test', version: '1.0.0' },
        },
      },
    };

    return this.send(body, {
      'mcp-protocol-version': VERSION,
      'mcp-method': method,
      ...(name === undefined ? {} : { 'mcp-name': headerValue(name) }),
    });
  }
}

function withRpc(response: TestResponse): McpTestResponse {
  Object.defineProperty(response, 'rpc', {
    get: (): McpTestRpc => (response.body === '' ? {} : (JSON.parse(response.body) as McpTestRpc)),
  });

  return response as McpTestResponse;
}
