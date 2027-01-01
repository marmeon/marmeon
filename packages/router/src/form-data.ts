/**
 * Bracket notation, the one reading of it for a form's fields: `user[name]=Ada&tags[]=a&tags[]=b` is
 * `{ user: { name: 'Ada' }, tags: ['a', 'b'] }`. The router reads a body with it and the browser a form, so this file has no errors
 * of its own and no imports. A limit on depth or size is the caller's: the router sets both, the browser neither.
 */

/** A group while it is built: without a prototype, so a field named `constructor` or `toString` is a key like any other. */
type Node = { [key: string]: Node | string | File };

/**
 * Splits `a[b][c]` into `['a', 'b', 'c']`; a name that is not a name followed by well-formed `[…]` groups stays literal. Walked by
 * hand: one body holds millions of `[]`, and a quantified regex group over them exhausts the regexp engine's backtrack stack
 * (a 500) before any depth is counted. At most `maxGroups` groups are kept: ask for one more than you accept and count them.
 *
 * @internal
 */
export function fieldSegments(name: string, maxGroups = Infinity): string[] {
  const first = name.search(/[[\]]/);

  if (first <= 0) return [name];
  const segments = [name.slice(0, first)];
  let position = first;

  while (position < name.length) {
    const close = name.indexOf(']', position + 1);

    if (name[position] !== '[' || close === -1) return [name];
    const open = name.indexOf('[', position + 1);

    if (open !== -1 && open < close) return [name];
    if (segments.length <= maxGroups) segments.push(name.slice(position + 1, close));
    position = close + 1;
  }

  return segments;
}

/**
 * Builds nested data from form entries. Later entries win, an empty file field (no file chosen) is skipped, `__proto__` is never a
 * key, and a group whose keys are exactly `0…n-1` becomes an array, so a sparse index can never allocate a huge one. The data
 * itself is always an object. `split` reads a name; what it throws for a name it refuses leaves before anything of that entry is built.
 *
 * @internal
 */
export function buildFields(
  entries: Iterable<readonly [string, string | File]>,
  split: (name: string) => string[] = fieldSegments,
): Record<string, unknown> {
  const root: Node = Object.create(null);
  // Per node, the next free index (highest numeric key + 1), so `a[]` stays O(1) however many items came before.
  const nextIndexes = new Map<Node, number>();
  const put = (node: Node, key: string, value: Node | string | File) => {
    node[key] = value;
    if (/^\d+$/.test(key)) nextIndexes.set(node, Math.max(nextIndexes.get(node) ?? 0, Number(key) + 1));
  };

  for (const [name, value] of entries) {
    if (typeof value !== 'string' && value.name === '' && value.size === 0) continue;
    const path = split(name);
    let node = root;

    for (const [index, segment] of path.entries()) {
      const key = segment === '' ? String(nextIndexes.get(node) ?? 0) : segment;

      if (key === '__proto__') break;
      if (index === path.length - 1) {
        put(node, key, value);
        break;
      }

      let child = node[key];

      if (typeof child !== 'object' || child instanceof Blob) put(node, key, (child = Object.create(null) as Node));
      node = child;
    }
  }

  return group(root);
}

const group = (node: Node): Record<string, unknown> =>
  Object.fromEntries(Object.entries(node).map(([key, value]) => [key, finalize(value)]));

function finalize(node: Node | string | File): unknown {
  if (typeof node === 'string' || node instanceof Blob) return node;
  const keys = Object.keys(node);

  return keys.length > 0 && keys.every((key, index) => key === String(index))
    ? keys.map((key) => finalize(node[key]!))
    : group(node);
}
