type Answer = () => Response | Promise<Response>;

/** A plain `Symbol`, not `Symbol.for`: a second copy of the package has another one and never finds this router's slot. */
const SLOT = Symbol('marmeon.router.afterAuthorizeAnswer');

/** One dispatch's place for a middleware's deferred answer. It keeps the first offer and refuses every one after `close()`. */
export class AnswerSlot {
  #answer: Answer | undefined;
  #closed = false;

  /** `false` once closed. The first answer stays: the first middleware declared would have answered first. */
  offer(answer: Answer): boolean {
    if (this.#closed) return false;
    this.#answer ??= answer;

    return true;
  }

  close(): Answer | undefined {
    this.#closed = true;

    return this.#answer;
  }
}

/** The context key a dispatch carries its slot under. Router only. */
export const ANSWER_SLOT: typeof SLOT = SLOT;

/**
 * The router answers `answer` once the route's bindings and checks let the request through, in place of everything after
 * them; `false` when it cannot (not a route's dispatch, or too late) — then answer at once. `true` means the handler will not
 * run unconfirmed, not that this answer goes out: an earlier offer is kept, and the address of a localized route without a
 * locale answers with its redirect to the locale (that route asks again).
 * @internal
 */
export function answerAfterAuthorize(ctx: object, answer: Answer): boolean {
  const slot = (ctx as Record<symbol, unknown>)[SLOT];

  return slot instanceof AnswerSlot ? slot.offer(answer) : false;
}

/** Closes the slot of this context and returns the answer offered so far. Router only. */
export function closeAnswerSlot(ctx: object): Answer | undefined {
  const slot = (ctx as Record<symbol, unknown>)[SLOT];

  return slot instanceof AnswerSlot ? slot.close() : undefined;
}
