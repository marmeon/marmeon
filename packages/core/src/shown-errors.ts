/**
 * What the framework shows of an error or an event that holds values it must not record (an encrypted job's): channels, error
 * reporters and log lines read the shown one, while the app is handed the original. Kept by object, so nothing of the app's changes.
 */
const shown = new WeakMap<object, unknown>();
/** The way back from a shown error, for its class only: a span names the error that was thrown. */
const originals = new WeakMap<object, unknown>();

/** From now on the framework shows `replacement` where it would show `original`. @internal */
export function showInstead(original: object, replacement: object): void {
  shown.set(original, replacement);
}

/** What the framework shows of `original`, if anything else than itself. @internal */
export function shownFor(original: unknown): unknown {
  return shown.get(original as object);
}

/** Says that `replacement` stands for `original`, for {@link originalOf}. @internal */
export function standsFor(replacement: object, original: unknown): void {
  originals.set(replacement, original);
}

/** The error `replacement` stands for, if it is a stand-in: to name its class, never its text. @internal */
export function originalOf(replacement: unknown): unknown {
  return originals.get(replacement as object);
}
