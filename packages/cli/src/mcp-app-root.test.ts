import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { tempDir } from '../../../scripts/test/temp-dir.js';
import { McpCommand } from './commands/mcp.ts';

const served = vi.hoisted(() => ({ roots: [] as string[] }));

// The server would read stdin: only the root it is handed matters here.
vi.mock('./mcp/server.ts', () => ({
  serve: async ({ root }: { root: string }) => {
    served.roots.push(root);

    return 0;
  },
}));

/** An app root whose package.json holds `bytes`. */
function app(bytes: Buffer): string {
  const root = realpathSync(tempDir('marmeon-mcp-root-'));

  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, 'package.json'), bytes);

  return root;
}

async function run(root: string) {
  const errors: string[] = [];
  const output = { error: (line: string) => errors.push(line), line: () => {}, success: () => {}, warn: () => {} };

  vi.stubEnv('NODE_ENV', 'development');
  try {
    const code = await new McpCommand().handle({ root, args: [], options: {}, output, spawn: async () => 0 } as never);

    return { code, errors };
  } finally {
    vi.unstubAllEnvs();
  }
}

describe('marmeon mcp: the root of an app', () => {
  it('takes a package.json that starts with a byte order mark and lists marmeon', async () => {
    const json = JSON.stringify({ name: 'shop', devDependencies: { marmeon: '1.0.0' } });
    const root = app(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(json)]));

    expect(await run(root)).toEqual({ code: 0, errors: [] });
    expect(served.roots).toEqual([root]);
  });

  it('refuses a package.json that is not valid UTF-8, which Node refuses too', async () => {
    const root = app(
      Buffer.concat([Buffer.from('{"dependencies":{"marmeon":"1.0.0"},"description":"'), Buffer.from([0xff]), Buffer.from('"}')]),
    );
    const { code, errors } = await run(root);

    expect(code).toBe(1);
    expect(errors.join('\n')).toContain("not an app's root");
  });
});
