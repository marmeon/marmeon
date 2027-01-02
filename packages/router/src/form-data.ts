/**
 * Bracket notation, the one reading of it for a form's fields: `user[name]=Ada&tags[]=a&tags[]=b` is
 * `{ user: { name: 'Ada' }, tags: ['a', 'b'] }`. The router reads a body with it and the browser a form, so this file has no errors
 * of its own and no imports. A limit on depth, size or count is the caller's: the router sets them, the browser none.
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

/** The largest array index. An object that had it keeps its numeric keys in a table, without room for the missing ones. */
const LAST_INDEX = '4294967294';

/** V8 reserves about 12 KB for one key such as `1000` in a new object; a small form with many such groups would exhaust the heap. */
function keepSparse(object: Record<string, unknown>): void {
  if (LAST_INDEX in object) return; // a field of that name: the object is such a table already
  object[LAST_INDEX] = 0;
  delete object[LAST_INDEX];
}

/**
 * Builds nested data from form entries. Later entries win, an empty file field (no file chosen) is skipped, `__proto__` is never a
 * key, and a group whose keys are exactly `0…n-1` becomes an array, so a sparse index can never allocate a huge one. The data
 * itself is always an object. `split` reads a name; what it throws for a name it refuses leaves before anything of that entry is built.
 * `onGroup` is called before each group is made; what it throws leaves too.
 *
 * @internal
 */
export function buildFields(
  entries: Iterable<readonly [string, string | File]>,
  split: (name: string) => string[] = fieldSegments,
  onGroup?: () => void,
): Record<string, unknown> {
  const root: Node = Object.create(null);
  // Per node, the next free index (highest numeric key + 1), so `a[]` stays O(1) however many items came before.
  const nextIndexes = new Map<Node, number>();
  const put = (node: Node, key: string, value: Node | string | File) => {
    const numeric = /^\d+$/.test(key);

    // Without the key before it, this index leaves others missing.
    if (numeric && Number(key) > 0 && !(String(Number(key) - 1) in node)) keepSparse(node);
    node[key] = value;
    if (numeric) nextIndexes.set(node, Math.max(nextIndexes.get(node) ?? 0, Number(key) + 1));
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

      if (typeof child !== 'object' || child instanceof Blob) {
        onGroup?.();
        put(node, key, (child = Object.create(null) as Node));
      }

      node = child;
    }
  }

  return group(root);
}

function group(node: Node): Record<string, unknown> {
  const entries = Object.entries(node).map(([key, value]): [string, unknown] => [key, finalize(value)]);

  // Integer keys come first, so the first key says whether there is any.
  if (entries.length === 0 || !/^\d/.test(entries[0]![0])) return Object.fromEntries(entries);
  entries.unshift([LAST_INDEX, 0]); // what `keepSparse` does, before the first of the group's own keys is set
  const object = Object.fromEntries(entries);

  if (!(LAST_INDEX in node)) delete object[LAST_INDEX];

  return object;
}

function finalize(node: Node | string | File): unknown {
  if (typeof node === 'string' || node instanceof Blob) return node;
  const keys = Object.keys(node);

  return keys.length > 0 && keys.every((key, index) => key === String(index))
    ? keys.map((key) => finalize(node[key]!))
    : group(node);
}
