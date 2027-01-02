/** Whether `value` converts to no number. `Number` throws for a Symbol and for an object without a primitive value. */
export const isNoNumber = (value: unknown): boolean => {
  try {
    return Number.isNaN(Number(value));
  } catch {
    return true;
  }
};
