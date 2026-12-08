/**
 * The rule for a name that MySQL may fold into another: it names columns and aliases without regard to case, and its folding is not
 * JavaScript's (`İd` is `id` to it, a Kelvin sign is a `k`). Imitating it would drift, so the rule is not to: an ASCII name is compared
 * without case, and a name with any other character must be exactly a known name, or it is refused.
 */
export function hasNonAscii(name: string): boolean {
  return [...name].some((character) => character.charCodeAt(0) > 0x7f);
}

/** Whether `name` has a character outside ASCII and is none of the `known` names exactly — the names MySQL may take for another spelling. */
export function isUnknownNonAscii(name: string, known: { has(name: string): boolean }): boolean {
  return hasNonAscii(name) && !known.has(name);
}

/**
 * A name folded further than MySQL folds it, for a check that only refuses (never for one that lets a table through, skips it or counts it
 * out): `İ` as `i`, then the compatibility form (a Kelvin sign is a `k`) in lower case. For
 * a check that only refuses, two names that this makes one are refused as one, whatever the server's own folding turns out to be.
 */
export function refusalFold(name: string): string {
  return name.replace(/İ/g, 'i').normalize('NFKC').toLowerCase();
}
