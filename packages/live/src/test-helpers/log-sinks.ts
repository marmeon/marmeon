/** The two ways a log sink fails: it throws, or (an `async` method) it returns a promise that rejects. */
export const sinks = [
  {
    name: 'throws',
    warn: () => {
      throw new Error('the log is broken');
    },
    error: () => {
      throw new Error('the log is broken');
    },
  },
  {
    name: 'rejects',
    warn: async () => {
      throw new Error('the log is broken');
    },
    error: async () => {
      throw new Error('the log is broken');
    },
  },
];

/** Runs `work`, gives a pending rejection one round of macrotasks to surface, and returns every `unhandledRejection` seen meanwhile. */
export async function collectRejections(work: () => Promise<void>): Promise<unknown[]> {
  const rejected: unknown[] = [];
  const onRejected = (reason: unknown) => rejected.push(reason);

  process.on('unhandledRejection', onRejected);
  try {
    await work();
    await new Promise((resolve) => setImmediate(resolve));
  } finally {
    process.off('unhandledRejection', onRejected);
  }

  return rejected;
}
