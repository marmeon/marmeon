/** What `unique` and `exists` ask a repository that answers itself, instead of building a query of it here. */
export interface ValueQuestion {
  readonly kind: 'unique' | 'exists';
  /** `email`, or `users.email`. */
  readonly column: string;
  /** From the request, unchecked. */
  readonly value: unknown;
  /** `unique`: the rows that do not count, the one being edited. */
  readonly except?: { readonly column: string; readonly value: unknown };
  /** The `where` of the rule: narrows the query it is given. */
  readonly narrow?: (query: never) => unknown;
}

/**
 * The method that answers whether the rule holds. SECURITY: a symbol, so that no method an app wrote for something else is taken for it;
 * registered, so that two copies of this package mean the same one.
 */
export const HOLDS_VALUE: unique symbol = Symbol.for('marmeon.repository.holds-value');

/** A repository that has it. */
export interface HoldsValue {
  [HOLDS_VALUE](question: ValueQuestion): Promise<boolean>;
}
