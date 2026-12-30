const CLASS_NAME = /^[A-Za-z_$][\w$]{0,63}$/;

/**
 * What was thrown, for a message that must show no value: the name of the error's class, or "an error". Read from the prototypes and
 * through property descriptors: `name` and `constructor` of the error itself can be assigned from data, and a getter could throw.
 */
export function thrownName(thrown: unknown): string {
  try {
    if (thrown instanceof Error) {
      for (let proto: unknown = Object.getPrototypeOf(thrown); proto !== null; proto = Object.getPrototypeOf(proto)) {
        const made: unknown = Object.getOwnPropertyDescriptor(proto, 'constructor')?.value;
        const name: unknown = typeof made === 'function' ? Object.getOwnPropertyDescriptor(made, 'name')?.value : undefined;

        if (typeof name === 'string' && CLASS_NAME.test(name)) return name;
      }
    }
  } catch {
    // The traps of a Proxy.
  }

  return 'an error';
}
