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

/**
 * The text of what was thrown, always a string: it need not be an error (a string, `null`, an object with no string form), and an
 * error's `message` need not be a string. @internal
 */
export function messageOf(error: unknown): string {
  try {
    const text: unknown = error instanceof Error ? error.message : error;

    return typeof text === 'string' ? text : String(text);
  } catch {
    return thrownName(error);
  }
}

/** What was thrown as `name: message`, or its {@link messageOf} when it is no error. An error that cannot be read is its {@link thrownName}. Never throws. @internal */
export function namedMessageOf(thrown: unknown): string {
  try {
    if (thrown instanceof Error) return `${thrown.name}: ${thrown.message}`;
  } catch {
    return thrownName(thrown);
  }

  return messageOf(thrown);
}

/** The stack of what was thrown, or its {@link messageOf} where it has none that can be read. Always a string. @internal */
export function stackOf(error: unknown): string {
  try {
    const stack: unknown = error instanceof Error ? error.stack : undefined;

    if (typeof stack === 'string') return stack;
  } catch {
    // A getter or the traps of a Proxy.
  }

  return messageOf(error);
}

/**
 * `instanceof` for what was thrown, which never throws: a value whose class cannot be asked (a revoked Proxy, a `getPrototypeOf`
 * trap that throws) is none. @internal
 */
export function isThrown<T>(thrown: unknown, type: abstract new (...args: never[]) => T): thrown is T {
  try {
    return thrown instanceof type;
  } catch {
    return false;
  }
}

/** What was thrown, as an `Error`: an `Error` stays itself, anything else becomes the text of a new one. Never throws. @internal */
export function errorOf(thrown: unknown): Error {
  return isThrown(thrown, Error) ? thrown : new Error(messageOf(thrown));
}
