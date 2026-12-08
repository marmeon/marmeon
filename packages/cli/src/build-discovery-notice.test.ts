import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DISCOVERY_SAID } from '@marmeon/core/internal';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { tempDir } from '../../../scripts/test/temp-dir.js';
import { Output } from './output.ts';

afterEach(() => vi.restoreAllMocks());

describe('marmeon build and what discovery reports', () => {
  it('lets only the first of the commands it runs say it, and leaves nothing behind in the environment', async () => {
    const { BuildCommand } = await import('./commands/build.ts');
    const root = realpathSync(tempDir('marmeon-build-notice-'));

    mkdirSync(join(root, 'bootstrap'), { recursive: true });
    writeFileSync(join(root, 'bootstrap/app.ts'), '');
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const quiet: [string, string | undefined][] = [];
    const spawn = async (...args: string[]) => (quiet.push([args[0]!, process.env[DISCOVERY_SAID]]), 0);

    await new BuildCommand().handle({ args: [], options: { 'no-typecheck': true }, output: new Output(), root, spawn } as never);
    expect(quiet).toEqual([
      ['route:types', undefined],
      ['schema:project', String(process.pid)],
      ['modules:check', String(process.pid)],
    ]);
    expect(process.env[DISCOVERY_SAID]).toBeUndefined();
  });

  it('does not leave it behind when schema:project fails, and does not let a value left in the shell reach route:types', async () => {
    const { BuildCommand } = await import('./commands/build.ts');
    const root = realpathSync(tempDir('marmeon-build-notice-'));

    mkdirSync(join(root, 'bootstrap'), { recursive: true });
    writeFileSync(join(root, 'bootstrap/app.ts'), '');
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    vi.stubEnv(DISCOVERY_SAID, '1');
    const seen: [string, string | undefined][] = [];
    const spawn = async (...args: string[]) => (
      seen.push([args[0]!, process.env[DISCOVERY_SAID]]),
      args[0] === 'schema:project' ? 1 : 0
    );
    const code = await new BuildCommand().handle({
      args: [],
      options: { 'no-typecheck': true },
      output: new Output(),
      root,
      spawn,
    } as never);

    expect(code).toBe(1);
    expect(seen).toEqual([
      ['route:types', undefined],
      ['schema:project', String(process.pid)],
    ]);
    expect(process.env[DISCOVERY_SAID]).toBeUndefined();
  });
});
