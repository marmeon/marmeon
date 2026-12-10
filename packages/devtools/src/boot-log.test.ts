import { createApplication, Logger } from '@marmeon/core';
import { onTestFinished, describe, expect, it } from 'vitest';
import { DevtoolsServiceProvider } from './provider.ts';
import { workspaceTempDir } from '../../../scripts/test/temp-dir.js';

/** A log sink that is down for one line: its `warn` and `debug` throw, or return a promise that rejects. Collects the lines it failed on. */
function downSink(failure: 'throws' | 'rejects', line: string) {
  const sink = {
    lines: [] as string[],
    debug(message: string): Promise<void> {
      return sink.write(message);
    },
    info() {},
    warn(message: string): Promise<void> {
      return sink.write(message);
    },
    error() {},
    child: () => sink,
    write(message: string): Promise<void> {
      if (message !== line) return Promise.resolve();
      sink.lines.push(message);
      if (failure === 'throws') throw new Error('log sink down');

      return Promise.reject(new Error('log sink down'));
    },
  };

  return sink;
}

/** Collects the rejections nobody handled until the test ends. */
function unhandledRejections(): unknown[] {
  const seen: unknown[] = [];
  const collect = (reason: unknown) => void seen.push(reason);

  process.on('unhandledRejection', collect);
  onTestFinished(() => void process.off('unhandledRejection', collect));

  return seen;
}

const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

describe('the devtools start-up warning with a log sink that is down', () => {
  it.each(['throws', 'rejects'] as const)(
    'DEVTOOLS_ENABLED without effect: the start goes on when the sink %s',
    async (failure) => {
      const line =
        'DEVTOOLS_ENABLED is on, which has no effect with NODE_ENV=test: the devtools run with NODE_ENV=development only.';
      const sink = downSink(failure, line);
      const seen = unhandledRejections();
      const app = await createApplication(
        {
          root: workspaceTempDir('marmeon-devtools-boot-log-'),
          discover: false,
          providers: [DevtoolsServiceProvider],
        },
        {
          env: { NODE_ENV: 'test', DEVTOOLS_ENABLED: 'true' },
          override: (container) => container.instance(Logger, sink as unknown as Logger),
        },
      );

      try {
        await settle();
        expect(sink.lines).toEqual([line]);
        expect(seen).toEqual([]);
      } finally {
        await app.shutdown();
      }
    },
  );
});
