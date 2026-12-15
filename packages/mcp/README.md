# @marmeon/mcp

An MCP endpoint for a Marmeon app or package: tools and resources that your users' agents call with a personal API token, scope by scope.

## Installation

```sh
pnpm marmeon add mcp
```

Where `marmeon add` refuses, run `pnpm add -E @marmeon/mcp@<version of your app>`, then `marmeon discover`.

## A first tool

```ts
import { err, ok } from '@marmeon/core';
import { defineMcpServer } from '@marmeon/mcp';
import { rules } from '@marmeon/validation';

export const Desk = defineMcpServer('desk', { guard: 'api', version: '1.0.0' });

export const Ping = Desk.tool({
  name: 'ping',
  description: 'Answers with the name of the token that asked.',
  scopes: ['desk:read'],
  inputSchema: { type: 'object' },
  input: rules.object({}),
  handle: (_input, call) => (call.caller.token.name ? ok({ token: call.caller.token.name }) : err({ kind: 'failed' })),
});
```

## Documentation

- [MCP endpoints](https://marmeon.com/docs/mcp-endpoints)
- [Defining a server](https://marmeon.com/docs/mcp-endpoints#defining-a-server)
- [Tools](https://marmeon.com/docs/mcp-endpoints#tools)

MIT · part of [Marmeon](https://github.com/marmeon/marmeon)
