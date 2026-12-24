/**
 * For a `bigint` that a JavaScript number cannot hold. Without the value: it may be a secret, and the error reaches the logs.
 */
export const unsafeBigint = (): RangeError =>
  new RangeError('A bigint value does not fit a JavaScript number; cast it to text in the query.');
