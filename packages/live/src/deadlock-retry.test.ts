import { describe, expect, it } from 'vitest';
import { untilNoDeadlock } from './database.ts';

const deadlock = () => Object.assign(new Error('Deadlock found'), { errno: 1213, sqlState: '40001' });

/** An operation that fails with each of `failures` in turn, then returns `done`; `calls` counts its runs. */
function failing(failures: unknown[]): { run: () => Promise<string>; calls: () => number } {
  let calls = 0;
  return {
    run: async () => {
      const failure = failures[calls++];
      if (failure !== undefined) throw failure;
      return 'done';
    },
    calls: () => calls,
  };
}

describe('untilNoDeadlock', () => {
  it('runs a statement again after a deadlock, and returns its result', async () => {
    const operation = failing([deadlock()]);
    expect(await untilNoDeadlock(operation.run)).toBe('done');
    expect(operation.calls()).toBe(2);
  });

  it('runs at most three times, and throws the error of the third', async () => {
    const third = deadlock();
    const operation = failing([deadlock(), deadlock(), third, deadlock()]);
    await expect(untilNoDeadlock(operation.run)).rejects.toBe(third);
    expect(operation.calls()).toBe(3);
  });

  it.each([
    ['errno 1213 with another SQLSTATE', Object.assign(new Error('x'), { errno: 1213, sqlState: '42000' })],
    ['another errno with SQLSTATE 40001', Object.assign(new Error('x'), { errno: 1205, sqlState: '40001' })],
    ['an error without a code', new Error('x')],
    ['a value that is no object', 'deadlock'],
  ])('throws %s at once, without a retry', async (_, error) => {
    const operation = failing([error]);
    await expect(untilNoDeadlock(operation.run)).rejects.toBe(error);
    expect(operation.calls()).toBe(1);
  });
});
