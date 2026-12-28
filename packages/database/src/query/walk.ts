/** Follows a column through the queries it is read from, also round and round through a recursion. */
import type { CteNode, SelectNode, SelfNode } from './nodes.ts';

/** One question about a column, on its way through what the column is made from. */
export class Walk {
  /** The recursions it went into. */
  readonly #entered = new Map<SelfNode, CteNode>();
  readonly #met: [Map<string, boolean>, string][] = [];

  enter(of: CteNode): CteNode {
    if (of.recursion) this.#entered.set(of.recursion.self, of);

    return of;
  }

  /** The recursion whose rows these are, `undefined` for one it did not come through. */
  recursionOf(self: SelfNode): CteNode | undefined {
    return this.#entered.get(self);
  }

  meet(answers: Map<string, boolean>, name: string): void {
    this.#met.push([answers, name]);
  }

  /** Takes back what was only assumed on the way. */
  forget(assumed: boolean): void {
    for (const [answers, name] of this.#met) if (answers.get(name) === assumed) answers.delete(name);
  }
}

/**
 * Answers for the columns of queries, each worked out once. `assumed` is the answer that decides nothing: a column met again on the way
 * gives it, since whoever met it first is still looking. It stays for the whole way only if the question ends with it.
 */
export class Answers {
  readonly #assumed: boolean;
  readonly #of = new WeakMap<SelectNode, Map<string, boolean>>();

  constructor(assumed: boolean) {
    this.#assumed = assumed;
  }

  /** A question from outside. */
  ask(question: (walk: Walk) => boolean): boolean {
    const walk = new Walk();
    let answer = !this.#assumed;

    // SECURITY: also when it throws, so that asking once more does not find an assumed answer.
    try {
      answer = question(walk);
    } finally {
      if (answer !== this.#assumed) walk.forget(this.#assumed);
    }

    return answer;
  }

  /** A column on the way. */
  at(query: SelectNode, name: string, walk: Walk, work: () => boolean): boolean {
    const answers = this.#of.get(query) ?? new Map<string, boolean>();
    const known = answers.get(name);

    if (known !== undefined) return known;
    this.#of.set(query, answers);
    answers.set(name, this.#assumed);
    walk.meet(answers, name);
    const answer = work();

    answers.set(name, answer);

    return answer;
  }
}
