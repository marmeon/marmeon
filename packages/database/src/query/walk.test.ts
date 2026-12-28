import { describe, expect, it } from 'vitest';
import { select, source } from './nodes.ts';
import { Answers, type Walk } from './walk.ts';

const query = () => select({ from: source('notes', 'n', true) });

describe.each([true, false])('answers that assume %s', (assumed) => {
  it('keep nothing that was only assumed when a question throws', () => {
    const answers = new Answers(assumed);
    const [outer, inner] = [query(), query()];
    const ask = (work: () => boolean) =>
      answers.ask((walk) => answers.at(outer, 'a', walk, () => answers.at(inner, 'b', walk, work)));

    expect(() =>
      ask(() => {
        throw new RangeError('too deep');
      }),
    ).toThrow('too deep');
    expect(ask(() => !assumed)).toBe(!assumed);
  });

  it('keep what a question ends with, and work it out once', () => {
    const answers = new Answers(assumed);
    const of = query();
    let worked = 0;
    const ask = () => answers.ask((walk) => answers.at(of, 'a', walk, () => (worked++, assumed)));

    expect([ask(), ask()]).toEqual([assumed, assumed]);
    expect(worked).toBe(1);
  });

  it('work out again what met an open column, when the question ends the other way', () => {
    const answers = new Answers(assumed);
    const [a, b] = [query(), query()];
    // b hangs on a alone, and a on b and on what decides.
    const askA = (walk: Walk): boolean =>
      answers.at(a, 'a', walk, () => {
        askB(walk);

        return !assumed;
      });
    const askB = (walk: Walk): boolean => answers.at(b, 'b', walk, () => askA(walk));

    expect(answers.ask(askA)).toBe(!assumed);
    expect(answers.ask(askB)).toBe(!assumed);
  });
});
