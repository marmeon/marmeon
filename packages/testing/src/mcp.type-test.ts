// Type guarantees of `app.mcp()` — checked by `tsc` (typecheck), never run.
import { expectTypeOf } from 'vitest';
import type { McpTestResponse, McpTestRpc, PendingTestResponse, TestApp } from './index.ts';

declare const app: TestApp;
const client = app.mcp('/mcp');

expectTypeOf(client.listTools()).toEqualTypeOf<PendingTestResponse<McpTestResponse>>();
expectTypeOf(client.listTools().assertOk()).toEqualTypeOf<PendingTestResponse<McpTestResponse>>();

async function chained() {
  const response = await client.listTools().assertOk();

  expectTypeOf(response.rpc).toEqualTypeOf<McpTestRpc>();
}

void chained;
expectTypeOf<McpTestResponse['rpc']['error']>().toEqualTypeOf<
  { readonly code: number; readonly message: string; readonly data?: import('./index.ts').McpTestJson } | undefined
>();

client.callTool('read_note');
client.callTool('read_note', { id: '7', nested: { list: [1, null, true] } });

interface Input {
  id: string;
  limit?: number;
}
declare const input: Input;

interface Filter {
  q: string;
  tags: string[];
}
interface Outer {
  filter: Filter;
  filters?: Filter[];
}
declare const outer: Outer;

client.callTool('read_note', outer);

interface WithFunction {
  filter: { run: () => void };
}
declare const withFunction: WithFunction;

// @ts-expect-error -- a nested function is no JSON value
client.callTool('read_note', withFunction);

// A pending MCP response is a pending response.
const pending: PendingTestResponse = client.listTools();

void pending;

client.callTool('read_note', input);

// @ts-expect-error -- the arguments are a JSON object, not a string
client.callTool('read_note', 'id=7');
// @ts-expect-error -- an array is not a JSON object of arguments
client.callTool('read_note', ['7']);
// @ts-expect-error -- a function is no JSON value
client.callTool('read_note', { run: () => 1 });
// @ts-expect-error -- `undefined` is no JSON value
client.callTool('read_note', { id: undefined });
