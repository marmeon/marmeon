import { onTestFinished } from 'vitest';

/** Collects the rejections nobody handled until the test ends; read it after `await settle()`. */
export function collectUnhandledRejections(): unknown[] {
  const seen: unknown[] = [];
  const collect = (reason: unknown) => void seen.push(reason);

  process.on('unhandledRejection', collect);
  // Settled first: a test that stops early must not leave its rejections to the next one.
  onTestFinished(async () => {
    await settle();
    process.off('unhandledRejection', collect);
  });

  return seen;
}

/** Lets the microtasks and one macrotask run, so a rejection nobody handled has been reported. */
export const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
