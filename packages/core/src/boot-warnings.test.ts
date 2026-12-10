import { afterEach, describe, expect, it, vi } from 'vitest';
import { tempDir } from '../../../scripts/test/temp-dir.js';
import { createApplication } from './application.ts';
import { Logger } from './logger.ts';
import { collectUnhandledRejections, failingLogger, settle, SINK_FAILURES } from './test-helpers/failing-logger.ts';

vi.mock('./environment.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./environment.ts')>()),
  resolveEnvironment: () => ({ name: 'test', source: 'process', warnings: ['<marker resolved>'] }),
}));
vi.mock('./injection/artifacts.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./injection/artifacts.ts')>()),
  takeInjectionWarning: () => '<marker stale>',
}));

describe('the warnings of a boot', () => {
  afterEach(() => vi.restoreAllMocks());

  it.each(SINK_FAILURES)(
    'starts when the logger %s on the environment and the stale injection lines, and says them once',
    async (failure) => {
      const lines: string[] = [];
      const spies = (['log', 'warn', 'error'] as const).map((level) =>
        vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void lines.push(args.map(String).join(' '))),
      );
      const unhandled = collectUnhandledRejections();
      const logger = failingLogger(failure);

      try {
        await createApplication(
          { root: tempDir('marmeon-boot-warnings-'), discover: false },
          { override: (container) => container.instance(Logger, logger) },
        );
        await settle();
      } finally {
        for (const spy of spies) spy.mockRestore();
      }

      expect(logger.calls.warn).toEqual(['<marker resolved>', '<marker stale>']);
      expect(unhandled).toEqual([]);
      // A sink that threw leaves each line to stderr once; one that rejected may have written it, so the console stays silent.
      expect(lines.filter((line) => line.includes('<marker'))).toEqual(
        failure === 'throws' ? ['[warn] <marker resolved>', '[warn] <marker stale>'] : [],
      );
    },
  );
});
