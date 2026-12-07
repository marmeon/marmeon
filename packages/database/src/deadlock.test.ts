import { describe, expect, it } from 'vitest';
import { DEADLOCK_ATTEMPTS, isDeadlock, retryDeadlock } from './deadlock.ts';

const deadlock = () => Object.assign(new Error('Deadlock found when trying to get lock; try restarting transaction'), { errno: 1213, sqlState: '40001' });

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

describe('isDeadlock', () => {
  it('knows a deadlock by its errno and its SQLSTATE together', () => {
    expect(isDeadlock(deadlock())).toBe(true);
    for (const other of [Object.assign(new Error('x'), { errno: 1213 }), Object.assign(new Error('x'), { errno: 1205, sqlState: 'HY000' }), Object.assign(new Error('x'), { sqlState: '40001' }), new Error('x'), null, 'deadlock', undefined]) {
      expect(isDeadlock(other)).toBe(false);
    }
  });
});

describe('retryDeadlock', () => {
  it('runs the work again after a deadlock, and returns its result', async () => {
    const operation = failing([deadlock()]);
    expect(await retryDeadlock(operation.run)).toBe('done');
    expect(operation.calls()).toBe(2);
  });

  it('runs at most DEADLOCK_ATTEMPTS times in all, and throws the error of the last', async () => {
    expect(DEADLOCK_ATTEMPTS).toBe(3);
    const third = deadlock();
    const operation = failing([deadlock(), deadlock(), third, deadlock()]);
    await expect(retryDeadlock(operation.run)).rejects.toBe(third);
    expect(operation.calls()).toBe(DEADLOCK_ATTEMPTS);
  });

  it.each([
    ['errno 1213 with another SQLSTATE', Object.assign(new Error('x'), { errno: 1213, sqlState: '42000' })],
    ['another errno with SQLSTATE 40001', Object.assign(new Error('x'), { errno: 1205, sqlState: '40001' })],
    ['an error without a code', new Error('x')],
    ['a value that is no object', 'deadlock'],
  ])('throws %s at once, without a retry', async (_, error) => {
    const operation = failing([error]);
    await expect(retryDeadlock(operation.run)).rejects.toBe(error);
    expect(operation.calls()).toBe(1);
  });

  it('returns what the work returned when it never fails', async () => {
    expect(await retryDeadlock(async () => 7)).toBe(7);
  });
});
