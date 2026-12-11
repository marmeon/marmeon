import { describe, expect, it, vi } from 'vitest';
import { Output } from './output.ts';

// A tool check that found an error and one that rejects afterwards: the command throws with one report already finished.
vi.mock('./check/tools.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./check/tools.ts')>()),
  agentsCheck: async () => ({
    report: (await import('./check/report.ts')).reportOf('agents', [{ severity: 'error', message: 'the block is missing' }], 1),
  }),
  lintCheck: async () => {
    await (await import('node:timers/promises')).setTimeout(30);

    throw new Error('lint runner exploded');
  },
}));

const { CheckCommand } = await import('./commands/check.ts');

describe('marmeon check, when the command itself throws after a check found an error', () => {
  it('keeps the finding in the document, adds the error as a warning, and exits 1', async () => {
    const documents: { exitCode: number; ok: boolean; checks: { name: string; status: string }[]; warnings: string[] }[] = [];
    const output = new Output(() => undefined);

    output.json = ((document: unknown) =>
      void documents.push(document as (typeof documents)[number])) as unknown as Output['json'];
    const code = await new CheckCommand().handle({
      args: [],
      options: { only: 'agents,lint', json: true },
      output,
      root: '/srv/app',
      spawn: async () => 0,
      prompt: { interactive: false },
    } as never);

    expect(code).toBe(1);
    expect(documents).toHaveLength(1);
    expect(documents[0]).toMatchObject({ ok: false, exitCode: 1 });
    expect(documents[0]!.checks).toEqual([expect.objectContaining({ name: 'agents', status: 'failed' })]);
    expect(documents[0]!.warnings).toEqual([expect.stringMatching(/^marmeon check failed: .*lint runner exploded/)]);
  });
});
