import { errorCodeOf } from './error-codes.ts';

/** @internal What a check found, and whether the answer may be kept (not while a transaction or migration of this process is changing the schema, which may roll back). */
export interface CheckAnswer<T> {
  readonly value: T;
  readonly keep: boolean;
}

/**
 * @internal A check of the database that a store makes on its first use, and whose answer it keeps once it passed. A failure is never kept: the next call checks again.
 *
 * Calls outside a transaction that arrive while one of them checks share that check. A call inside a transaction never waits for it and never offers its own: the shared one may
 * need a pool connection that the waiting transactions hold, and a check that runs in a transaction fails when that transaction ends, which says nothing to another caller.
 */
export class FirstUseCheck<T = void> {
  #kept: { readonly value: T } | undefined;
  #shared: Promise<T> | undefined;

  /** The kept answer, or `undefined` while none is kept. */
  get kept(): { readonly value: T } | undefined {
    return this.#kept;
  }

  /**
   * The kept answer, or that of `check`. `inTransaction` says whether the caller's statements run in a transaction; it is asked only when a check is needed.
   * Callers that joined a check and saw it fail with anything but a refusal of the tables (D6) share one more, so that a lost connection
   * neither fails them all nor makes each of them check at once.
   */
  async run(check: () => Promise<CheckAnswer<T>>, inTransaction: () => boolean): Promise<T> {
    if (!this.#kept && inTransaction()) return this.#check(check);

    for (let retried = false; ; retried = true) {
      if (this.#kept) return this.#kept.value;
      const joined = this.#shared !== undefined;

      this.#shared ??= this.#check(check).finally(() => (this.#shared = undefined));
      try {
        return await this.#shared;
      } catch (error) {
        if (!joined || retried || errorCodeOf(error) === 'D6') throw error;
      }
    }
  }

  async #check(check: () => Promise<CheckAnswer<T>>): Promise<T> {
    const { value, keep } = await check();

    if (keep) this.#kept ??= { value };

    return value;
  }
}
