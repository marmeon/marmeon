import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { withCode } from '../error-codes.ts';
import { isInside } from './contain.ts';
import { appOwner, distrust, type Distrust } from './trusted-folders.ts';

export interface PackageInfo {
  readonly name: string;
  /** Real path of the package directory (symlinks resolved, like Node does). */
  readonly dir: string;
  readonly json: PackageJson;
}

/** A package `findPackage` read: with the digest of the bytes of the `package.json` its `json` was parsed from. */
export type FoundPackage = PackageInfo & {
  readonly digest: string;
  /** Why Node refuses to load this `package.json` (set only by a lenient lookup); `undefined` when it loads. */
  readonly refused: string | undefined;
  /**
   * The last top-level `name` with a string value, decoded; `undefined` when there is none. An escaped key is not a `name`. This is the
   * name Node compares for a self reference, whereas `json.name` is what `JSON.parse` (and so npm) reads: the last key after decoding.
   */
  readonly selfName: string | undefined;
};

export interface PackageJson {
  name?: string;
  main?: string;
  types?: string;
  typings?: string;
  exports?: unknown;
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  /** Foreign input: read it through `marmeonField()`. */
  marmeon?: unknown;
}

/**
 * The conditions Node applies to ESM imports in *this* process: its defaults plus
 * every `--conditions` / `-C` flag. Discovery must resolve exactly like the runtime,
 * otherwise a package loads twice and token identity breaks.
 */
export function runtimeConditions(
  execArgv: readonly string[] = process.execArgv,
  nodeOptions: string = process.env.NODE_OPTIONS ?? '',
): string[] {
  const args = [...execArgv, ...nodeOptions.split(/\s+/).filter(Boolean)];
  const user: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    const inline = /^(?:--conditions|-C)=(.+)$/.exec(arg);

    if (inline) user.push(inline[1]!);
    else if ((arg === '--conditions' || arg === '-C') && args[i + 1]) user.push(args[++i]!);
  }

  return [...user, 'node', 'import', 'module-sync', 'node-addons'];
}

/** Splits `@scope/name/sub/path` into the package name and the `./sub/path` subpath. */
export function splitSpecifier(specifier: string): { name: string; subpath: string } {
  const parts = specifier.split('/');
  const length = specifier.startsWith('@') ? 2 : 1;
  const rest = parts.slice(length).join('/');

  return { name: parts.slice(0, length).join('/'), subpath: rest ? `./${rest}` : '.' };
}

/**
 * `text` with every control, format, line- and paragraph-separator character written as `\uXXXX`, so text from a file
 * of someone else cannot redraw a terminal, hide a link (OSC 8) or reorder what is shown (U+202E).
 */
export function printable(text: string): string {
  return text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (char) => {
    const code = char.codePointAt(0)!;

    return code > 0xffff ? `\\u{${code.toString(16)}}` : `\\u${code.toString(16).padStart(4, '0')}`;
  });
}

/** A valid npm package name (older ones have capitals) — never a path, so a name from a manifest cannot walk out of `node_modules`. */
const PACKAGE_NAME = /^(@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/i;

/** Finds a package the way Node does: `node_modules/<name>` in `fromDir` and every parent. */
export function findPackage(name: string, fromDir: string): PackageInfo | undefined {
  return findFoundPackage(name, fromDir);
}

function realDir(dir: string): string {
  try {
    return realpathSync.native(dir);
  } catch {
    return dir;
  }
}

/** The folder that holds the outermost `node_modules` `dir` lies in; `dir` itself when it lies in none. */
function installRoot(dir: string): string {
  let top = dir;

  for (let at = dir; dirname(at) !== at; at = dirname(at)) if (basename(at) === 'node_modules') top = dirname(at);

  return top;
}

/** What {@link lookupPackage} found, or why it did not: the folder the way up stopped at, and whether the name is installed above the bound. */
export interface PackageLookup {
  readonly found?: FoundPackage;
  /** The way up ended at this folder, which is not trusted, for this reason. */
  readonly stopped?: { readonly at: string; readonly because: Distrust };
  /** Not found, but a package of that name lies in a `node_modules` beyond the bound. */
  readonly above?: boolean;
  /** The lookup started outside the limit: it looked only in the install tree of the start, up to `installedAt`. */
  readonly outside?: boolean;
  /** The last folder the lookup looked in; set only for a start outside the limit. */
  readonly installedAt?: string;
}

/** Whether a `node_modules/<name>` lies in `dir` or a parent of it: looked at, never read. */
function installedFrom(name: string, dir: string): boolean {
  for (let at = dir; ; at = dirname(at)) {
    if (existsSync(join(at, 'node_modules', name, 'package.json'))) return true;
    if (dirname(at) === at) return false;
  }
}

/**
 * Every top-level member of a package.json text, in file order: `key` as written (its escapes not decoded, which is how Node compares
 * keys) and `raw`, the trimmed text of its value. The text is valid JSON (`JSON.parse` ran on it) and an object; one pass, linear.
 */
function topLevelMembers(text: string): { key: string; raw: string }[] {
  const members: { key: string; raw: string }[] = [];
  let depth = 0;
  let open: { key: string; start: number } | undefined;

  const close = (end: number) => {
    if (open) members.push({ key: open.key, raw: text.slice(open.start, end).trim() });
    open = undefined;
  };

  for (let at = 0; at < text.length; at++) {
    const char = text[at];

    if (char === '"') {
      let end = at + 1;

      while (text[end] !== '"') end += text[end] === '\\' ? 2 : 1;
      let next = end + 1;

      while (text[next] === ' ' || text[next] === '\t' || text[next] === '\n' || text[next] === '\r') next++;
      if (depth === 1 && text[next] === ':') open = { key: text.slice(at + 1, end), start: next + 1 };

      at = end;
    } else if (char === '{' || char === '[') depth++;
    else if (char === '}' || char === ']') {
      if (depth === 1) close(at);
      depth--;
    } else if (char === ',' && depth === 1) close(at);
  }

  return members;
}

/** A package.json that Node refuses to load; `message` is the reason (lower case, no full stop). */
class NodeRefusal extends Error {}

/**
 * A package.json, given as its bytes, parsed with the `exports` and `main` values Node takes from it, or `undefined` when its JSON is no
 * object. The bytes are decoded as UTF-8 the way Node does: one leading byte order mark is dropped, a second one is no JSON. Throws what
 * `JSON.parse` throws for text that is no JSON, and a refusal (a package.json Node refuses to load) for: bytes that are not valid
 * UTF-8; a top-level `name` or `type` whose value is no string; a lone surrogate escape (a `\uD800` to `\uDFFF` without its pair) in the
 * string value of a top-level `name`, `type`, `exports` or `imports`, every occurrence of a repeated key counting; an `exports` or
 * `imports` that is a string starting with `{` or `[`, which Node reads as JSON, and is no JSON. Node compares top-level keys as
 * written, so an escaped key such as `"\u006eame"` is none of these. `exports` is the last one whose value is a string, an object or a
 * list. `main` is the last one whose value is a string that is well-formed (`""` counts: it ends in no entry); Node skips a value with a
 * lone surrogate escape. Not `JSON.parse` alone, which keeps the last of a repeated key whatever its value, or decodes an escaped key.
 * Both are always own properties (`undefined` when Node has none), so a polluted `Object.prototype.main` or `.exports` is never read
 * through the prototype chain.
 */
export function parsePackageJson(bytes: Uint8Array): PackageJson | undefined {
  return parseNodePackageJson(bytes, false).json;
}

/**
 * {@link parsePackageJson} that does not throw a refusal: `refused` is the reason Node refuses the package.json (the first one), and
 * `json` the view discovery has of it all the same: the bytes decoded as UTF-8 without the fatal flag, so invalid ones become replacement
 * characters (which eat no ASCII, so the structure stays) and one leading byte order mark is dropped, as Node and npm read the file.
 * Text that is no JSON still throws. `json` is the parsed view, `refused` the first reason Node refuses the file, `selfName` the name Node
 * compares for a self reference (see `FoundPackage`).
 */
export function readPackageJson(bytes: Uint8Array): NodeRead {
  return parseNodePackageJson(bytes, true);
}

interface NodeRead {
  json: PackageJson | undefined;
  refused: string | undefined;
  selfName: string | undefined;
}

function parseNodePackageJson(bytes: Uint8Array, lenient: boolean): NodeRead {
  let refused: string | undefined;
  const refuse = (reason: string) => {
    if (!lenient) throw new NodeRefusal(reason);
    refused ??= reason;
  };
  let text: string;

  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    refuse('it is not valid UTF-8');
    // Not fatal: replacement characters, and the one leading byte order mark dropped, as Node and npm read it.
    text = new TextDecoder('utf-8').decode(bytes);
  }

  const json: unknown = JSON.parse(text);

  if (typeof json !== 'object' || json === null || Array.isArray(json)) return { json: undefined, refused, selfName: undefined };
  const members = topLevelMembers(text);

  for (const { key, raw } of members) {
    if ((key === 'name' || key === 'type') && !raw.startsWith('"')) refuse(`its "${key}" is not a string`);
    else if (
      (key === 'name' || key === 'type' || key === 'exports' || key === 'imports') &&
      raw.startsWith('"') &&
      !(JSON.parse(raw) as string).isWellFormed()
    ) {
      refuse(`its "${key}" holds a lone surrogate escape (a \\uD800\u2013\\uDFFF without its pair)`);
    }
  }

  const last = (key: string, firsts: string, usable: (raw: string) => boolean = () => true) =>
    members.findLast((member) => member.key === key && firsts.includes(member.raw[0]!) && usable(member.raw))?.raw;

  for (const key of ['exports', 'imports']) {
    const raw = last(key, '"{[');
    const value = raw?.startsWith('"') ? (JSON.parse(raw) as string) : undefined;

    if (value !== undefined && (value.startsWith('{') || value.startsWith('['))) {
      try {
        JSON.parse(value);
      } catch {
        refuse(`its "${key}" is a string that starts with "{" or "[", which Node reads as JSON, and it is no JSON`);
      }
    }
  }

  const { exports: _exports, main: _main, ...rest } = json as Record<string, unknown>;
  const exports = last('exports', '"{[');
  const main = last('main', '"', (raw) => (JSON.parse(raw) as string).isWellFormed());

  const own = last('name', '"');

  return {
    selfName: own === undefined ? undefined : (JSON.parse(own) as string),
    json: {
      ...rest,
      exports: exports === undefined ? undefined : JSON.parse(exports),
      main: main === undefined ? undefined : JSON.parse(main),
    },
    refused,
  };
}

/** The K7 message for a package.json that Node refuses to load, for the package `name` whose file is `file`. */
export function refusalMessage(name: string, file: string, reason: string): string {
  return withCode('K7', `The package.json of ${name} (${printable(file)}) is one Node refuses to load: ${printable(reason)}.`);
}

/** With `lenient`, a package.json that Node refuses to load is returned with its `refused` reason instead of thrown. */
function readPackage(name: string, candidate: string, lenient = false): FoundPackage {
  let found: string;
  let json: PackageJson | undefined;
  let refused: string | undefined;
  let selfName: string | undefined;
  let bytes: Buffer;

  try {
    found = realpathSync.native(dirname(candidate));
    bytes = readFileSync(join(found, 'package.json'));
    ({ json, refused, selfName } = lenient ? readPackageJson(bytes) : parseNodePackageJson(bytes, false));
  } catch (cause) {
    if (cause instanceof NodeRefusal) throw new Error(refusalMessage(name, candidate, cause.message), { cause });

    // The text of a parser error quotes the file, which may be someone else's: only the code or the fact that it is no JSON is said.
    const why = cause instanceof SyntaxError ? 'it is no JSON' : ((cause as NodeJS.ErrnoException).code ?? 'unknown error');

    const message = withCode('K7', `The package.json of ${name} (${printable(candidate)}) cannot be read as JSON: ${why}.`);

    // The SyntaxError holds the text of the file and causes get printed: only an error of the file system stays as the cause.
    throw cause instanceof SyntaxError ? new Error(message) : new Error(message, { cause });
  }

  if (json === undefined) {
    throw new Error(withCode('K7', `The package.json of ${name} (${printable(candidate)}) is not a JSON object.`));
  }

  return { name, dir: found, json, digest: createHash('sha256').update(bytes).digest('hex'), refused, selfName };
}

/**
 * The folder of the package.json Node takes as the scope of a file in `from`: the nearest folder from `from` up to `stop` (which `from`
 * lies in, or is) whose `package.json` is a file. A folder named `package.json` is skipped, as Node does, and the way ends at a
 * `node_modules` folder with no scope. Throws an `Error` with the `code` of `statSync` and the `dir` for any failure but ENOENT/ENOTDIR;
 * `undefined` when the chain ends at `stop` or the root without a package.json.
 */
export function packageScope(from: string, stop: string): string | undefined {
  for (let dir = from; ; dir = dirname(dir)) {
    if (basename(dir) === 'node_modules') return undefined;

    try {
      if (statSync(join(dir, 'package.json')).isFile()) return dir;
    } catch (cause) {
      const code = (cause as NodeJS.ErrnoException).code;

      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw Object.assign(new Error(code ?? 'unknown'), { code, dir });
    }

    if (dir === stop || dirname(dir) === dir) return undefined;
  }
}

/**
 * Reads the package.json of a scope: its parsed view and the name Node compares for a self reference. Throws an `Error` whose message
 * is the reason Node, or discovery, refuses it (it is no JSON, Node refuses it, no object), and an `Error` with a `code` when the
 * file cannot be read. The text of a parser error is not repeated: it quotes the file, and the reason lands in the manifest.
 */
export function readScopePackageJson(file: string): { json: PackageJson; selfName: string | undefined } {
  let bytes: Buffer;

  try {
    bytes = readFileSync(file);
  } catch (cause) {
    const code = (cause as NodeJS.ErrnoException).code ?? 'unknown';

    throw Object.assign(new Error(`it cannot be read (${code})`, { cause }), { code });
  }

  let read: NodeRead;

  try {
    read = readPackageJson(bytes);
  } catch {
    throw new Error('it is no JSON');
  }

  if (read.refused !== undefined) throw new Error(read.refused);
  if (read.json === undefined) throw new Error('it is not a JSON object');

  return { json: read.json, selfName: read.selfName };
}

/**
 * The first folder `node_modules/<name>` from `fromDir` up to below `stopDir` (`fromDir` lies in `stopDir`), as Node finds it: the first
 * that is a folder, whatever it holds. Returns its real path, `undefined` when there is none. Reads nothing in it. Throws an `Error`
 * with the `code` of `statSync` and the `dir` for any failure but a missing path. These folders lie in the package of the importer:
 * nothing is judged by `distrust`.
 */
export function nodeModulesWithin(name: string, fromDir: string, stopDir: string): string | undefined {
  if (!PACKAGE_NAME.test(name)) return undefined;

  for (let dir = fromDir; dir !== stopDir && dirname(dir) !== dir; dir = dirname(dir)) {
    const candidate = join(dir, 'node_modules', name);

    try {
      if (statSync(candidate).isDirectory()) return realDir(candidate);
    } catch (cause) {
      const code = (cause as NodeJS.ErrnoException).code;

      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw Object.assign(new Error(code ?? 'unknown'), { code, dir: candidate });
    }
  }

  return undefined;
}

/** Whether `file` is a file, following links; a missing path is no file. Throws what `statSync` throws otherwise. */
export function isFile(file: string): boolean {
  try {
    return statSync(file).isFile();
  } catch (cause) {
    const code = (cause as NodeJS.ErrnoException).code;

    if (code === 'ENOENT' || code === 'ENOTDIR') return false;
    throw cause;
  }
}

/** {@link readPackage} for the package in `dir`, read strictly. */
export function readPackageAt(name: string, dir: string): FoundPackage {
  return readPackage(name, join(dir, 'package.json'));
}

/** Where discovery looks: the app, and the workspace root above it that no lookup passes. */
export interface LookupBound {
  /** Real path of the app folder. */
  readonly app: string;
  /** Real path of the workspace root: the app or a folder above it, vetted where it is computed. */
  readonly limit: string;
}

/**
 * {@link findFoundPackage} with the reason for a miss. With a `bound` the way up ends at its `limit` (compared by real path): a name that
 * is not installed nearer is not found above the app's workspace. The app, what lies in it and the folders from it up to the limit are
 * not checked on the way: the app's install tree is the app's, and the folders above it are vetted where the limit is computed. Any other
 * folder the way leads through (a package linked from elsewhere in the workspace) must not be refused by `distrust`, with the owner of
 * the app as an owner too. A start outside the limit (a package of a store elsewhere, a linked one) looks only in its own install tree:
 * up to the folder of its outermost `node_modules`, or just its own `node_modules` when it lies in none. With `lenient`, a package.json
 * that Node refuses to load does not throw: the package comes back with its `refused` reason (broken JSON still throws).
 */
export function lookupPackage(
  name: string,
  fromDir: string,
  bound?: LookupBound,
  options: { readonly lenient?: boolean } = {},
): PackageLookup {
  if (!PACKAGE_NAME.test(name)) return {};
  if (bound === undefined) {
    for (let dir = fromDir; ; dir = dirname(dir)) {
      const candidate = join(dir, 'node_modules', name, 'package.json');

      if (existsSync(candidate)) return { found: readPackage(name, candidate, options.lenient) };
      if (dirname(dir) === dir) return {};
    }
  }

  const start = realDir(fromDir);
  const { app, limit } = bound;
  const inside = start === limit || isInside(limit, start);
  const last = inside ? limit : installRoot(start);
  const owner = appOwner(app);
  const vetted = (dir: string) =>
    dir === app ||
    isInside(app, dir) ||
    (isInside(dir, app) && (dir === limit || isInside(limit, dir))) ||
    // The install tree of the workspace is the workspace's own: the `.pnpm` store, the hoisted packages.
    (inside && (dir === join(limit, 'node_modules') || isInside(join(limit, 'node_modules'), dir)));

  for (let dir = start; ; dir = dirname(dir)) {
    const refused = dir !== start && !vetted(dir) ? distrust(dir, owner) : undefined;

    if (refused)
      return {
        stopped: { at: dir, because: refused },
        above: installedFrom(name, dir),
        ...(inside ? {} : { outside: true, installedAt: last }),
      };
    const candidate = join(dir, 'node_modules', name, 'package.json');

    if (existsSync(candidate)) return { found: readPackage(name, candidate, options.lenient) };
    if (dir === last || dirname(dir) === dir)
      return { above: installedFrom(name, dirname(dir)), ...(inside ? {} : { outside: true, installedAt: last }) };
  }
}

/** {@link findPackage} with the digest of the `package.json` it parsed: discovery hashes those bytes, not a second read. Takes the `bound` of {@link lookupPackage}. */
export function findFoundPackage(name: string, fromDir: string, bound?: LookupBound): FoundPackage | undefined {
  return lookupPackage(name, fromDir, bound).found;
}

/**
 * Resolves `subpath` through a package's `exports` field — first match in the
 * object's key order, like Node. Subpath patterns (`./*`) are not supported yet.
 */
export function resolveExports(pkg: PackageInfo, subpath: string, conditions: readonly string[]): string | undefined {
  const resolved = selectExportsTarget(pkg, subpath, conditions);

  // `resolve`, not `join`: an absolute target stays absolute, so the containment check sees it instead of reading it as relative.
  return resolved ? resolve(pkg.dir, resolved) : undefined;
}

/** Whether Node uses the `exports` of a package.json: only a string or an object counts, anything else (none, null, a boolean, a number) is ignored. */
export function hasExports(json: { readonly exports?: unknown }): boolean {
  return typeof json.exports === 'string' || (typeof json.exports === 'object' && json.exports !== null);
}

/** The target `exports` selects for `subpath` under `conditions`, as written in the file: not resolved, not normalized. */
export function selectExportsTarget(pkg: PackageInfo, subpath: string, conditions: readonly string[]): string | undefined {
  const { exports } = pkg.json;

  // Node ignores an `exports` that is neither a string nor an object, and loads the package through `main`.
  if (!hasExports(pkg.json)) {
    return subpath === '.' && typeof pkg.json.main === 'string' && pkg.json.main ? pkg.json.main : undefined;
  }

  const isSubpathMap =
    typeof exports === 'object' &&
    exports !== null &&
    !Array.isArray(exports) &&
    Object.keys(exports).some((key) => key.startsWith('.'));
  const target = isSubpathMap ? (exports as Record<string, unknown>)[subpath] : subpath === '.' ? exports : undefined;

  return pickTarget(target, conditions, pkg.name, 0);
}

/** All explicit subpaths a package exports (`.`, `./testing`, …). */
export function exportedSubpaths(pkg: PackageInfo): string[] {
  const { exports } = pkg.json;

  if (typeof exports === 'object' && exports !== null && !Array.isArray(exports)) {
    const keys = Object.keys(exports).filter((key) => key.startsWith('.') && !key.includes('*'));

    if (keys.length > 0) return keys;
  }

  return ['.'];
}

/** The declaration file for a subpath: the `types` condition, or the `.d.ts` next to the JS entry. */
export function resolveTypes(pkg: PackageInfo, subpath: string, jsEntry: string): string | undefined {
  const viaCondition = resolveExports(pkg, subpath, ['types']);

  if (viaCondition?.endsWith('.d.ts') || viaCondition?.endsWith('.d.mts')) return viaCondition;
  const declared = pkg.json.types ?? pkg.json.typings;

  if (subpath === '.' && typeof declared === 'string' && declared) return resolve(pkg.dir, declared);
  const sibling = jsEntry.replace(/\.m?js$/, (ext) => (ext === '.mjs' ? '.d.mts' : '.d.ts'));

  return existsSync(sibling) ? sibling : undefined;
}

/** How deep `exports` may nest conditions and fallback lists: real packages use a handful of levels, a hostile one would overflow the stack. */
const MAX_EXPORTS_DEPTH = 32;

function pickTarget(target: unknown, conditions: readonly string[], packageName: string, depth: number): string | undefined {
  if (typeof target === 'string') return target;
  if (typeof target !== 'object' || target === null) return undefined;
  if (depth >= MAX_EXPORTS_DEPTH) {
    throw new Error(
      withCode(
        'K7',
        `The "exports" of ${packageName} nest deeper than ${MAX_EXPORTS_DEPTH} levels, so its entry cannot be resolved.`,
      ),
    );
  }

  if (Array.isArray(target)) {
    for (const entry of target) {
      const picked = pickTarget(entry, conditions, packageName, depth + 1);

      if (picked) return picked;
    }

    return undefined;
  }

  for (const [condition, value] of Object.entries(target)) {
    if (condition === 'default' || conditions.includes(condition)) {
      const picked = pickTarget(value, conditions, packageName, depth + 1);

      if (picked) return picked;
    }
  }

  return undefined;
}
