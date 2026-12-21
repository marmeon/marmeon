import { describe, expect, it } from 'vitest';
import { withCode } from './error-codes.ts';
import { FirstUseCheck, type CheckAnswer } from './first-use-check.ts';

const outside = () => false;
const inside = () => true;

/** A check that waits for the test: `runs` has one entry per run, and `runs[n]` settles the n-th one. */
function controlled() {
  const runs: PromiseWithResolvers<CheckAnswer<string>>[] = [];

  return {
    runs,
    check: () => {
      const run = Promise.withResolvers<CheckAnswer<string>>();

      runs.push(run);

      return run.promise;
    },
  };
}

describe('FirstUseCheck', () => {
  it('shares one check between calls outside a transaction, and keeps its answer', async () => {
    const { runs, check } = controlled();
    const first = new FirstUseCheck<string>();
    const calls = [first.run(check, outside), first.run(check, outside)];

    expect(first.kept).toBeUndefined();
    runs[0]!.resolve({ value: 'a', keep: true });
    expect(await Promise.all(calls)).toEqual(['a', 'a']);
    expect(first.kept).toEqual({ value: 'a' });
    expect(await first.run(check, outside)).toBe('a');
    expect(runs).toHaveLength(1);
  });

  it('does not ask whether a transaction is open once an answer is kept', async () => {
    const first = new FirstUseCheck<string>();

    await first.run(async () => ({ value: 'a', keep: true }), outside);
    expect(
      await first.run(
        () => Promise.reject(new Error('checked again')),
        () => {
          throw new Error('asked');
        },
      ),
    ).toBe('a');
  });

  it('lets a call inside a transaction make its own check while another runs, and keeps the answer for all', async () => {
    const { runs, check } = controlled();
    const first = new FirstUseCheck<string>();
    const waiting = first.run(check, outside);
    const own = first.run(check, inside);

    expect(runs).toHaveLength(2);
    runs[1]!.resolve({ value: 'own', keep: true });
    expect(await own).toBe('own');
    expect(await first.run(check, outside)).toBe('own');
    runs[0]!.resolve({ value: 'late', keep: true });
    expect(await waiting).toBe('late');
    expect(first.kept).toEqual({ value: 'own' });
  });

  it('does not offer the check of a call inside a transaction to others', async () => {
    const { runs, check } = controlled();
    const first = new FirstUseCheck<string>();
    const own = first.run(check, inside);
    const other = first.run(check, outside);

    expect(runs).toHaveLength(2);
    runs[0]!.reject(new Error('the transaction ended'));
    await expect(own).rejects.toThrow('the transaction ended');
    runs[1]!.resolve({ value: 'a', keep: true });
    expect(await other).toBe('a');
  });

  it('lets the calls that joined a failed check share one more, and passes its failure on', async () => {
    const { runs, check } = controlled();
    const first = new FirstUseCheck<string>();
    const starter = first.run(check, outside);
    const joined = [first.run(check, outside), first.run(check, outside), first.run(check, outside)];

    runs[0]!.reject(new Error('connection lost'));
    await expect(starter).rejects.toThrow('connection lost');
    await expect.poll(() => runs.length).toBe(2);
    runs[1]!.reject(new Error('still lost'));
    expect(await Promise.allSettled(joined)).toEqual(joined.map(() => ({ status: 'rejected', reason: new Error('still lost') })));
    expect(runs).toHaveLength(2);
  });

  it('answers a call that joined a failed check with the answer another call kept meanwhile', async () => {
    const { runs, check } = controlled();
    const first = new FirstUseCheck<string>();
    const starter = first.run(check, outside);
    const joined = first.run(check, outside);

    await first.run(async () => ({ value: 'kept', keep: true }), inside);
    runs[0]!.reject(new Error('connection lost'));
    await expect(starter).rejects.toThrow('connection lost');
    expect(await joined).toBe('kept');
    expect(runs).toHaveLength(1);
  });

  it('passes a refusal of the tables on to the calls that joined the check', async () => {
    const { runs, check } = controlled();
    const first = new FirstUseCheck<string>();
    const refused = Promise.allSettled([first.run(check, outside), first.run(check, outside)]);

    runs[0]!.reject(new Error(withCode('D6', 'The table is missing.')));
    for (const call of await refused)
      expect(call).toMatchObject({ status: 'rejected', reason: new Error(withCode('D6', 'The table is missing.')) });
    expect(runs).toHaveLength(1);
  });

  it('checks again after a refusal and after an answer that may not be kept', async () => {
    const first = new FirstUseCheck<string>();

    await expect(first.run(() => Promise.reject(new Error(withCode('D6', 'x'))), outside)).rejects.toThrow('D6');
    expect(await first.run(async () => ({ value: 'a', keep: false }), outside)).toBe('a');
    expect(first.kept).toBeUndefined();
    expect(await first.run(async () => ({ value: 'b', keep: true }), outside)).toBe('b');
    expect(first.kept).toEqual({ value: 'b' });
  });
});
