import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { withCode } from '../error-codes.ts';
import { answerMark, nodeQuestions, type NodeQuestions } from './ask-node.ts';
import { belongsTo, entryInside, isInside } from './contain.ts';
import { PACKAGE_NAME } from './package-name.ts';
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
 * The conditions Node applies to ESM imports in *this* process: its defaults (`node-addons` and `module-sync` unless a flag removes them) plus
 * every `--conditions` / `-C` flag. Discovery must resolve exactly like the runtime,
 * otherwise a package loads twice and token identity breaks.
 */
export function runtimeConditions(
  execArgv: readonly string[] = process.execArgv,
  nodeOptions: string = process.env.NODE_OPTIONS ?? '',
): string[] {
  const args = [...execArgv, ...nodeOptionsArgs(nodeOptions)];
  const user: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    const inline = /^(?:--conditions|-C)=(.+)$/.exec(arg);

    if (inline) user.push(inline[1]!);
    else if ((arg === '--conditions' || arg === '-C') && args[i + 1]) user.push(args[++i]!);
  }

  const { addons, moduleSync } = conditionFlags(execArgv, nodeOptions);

  return [...user, 'node', 'import', ...(moduleSync ? ['module-sync'] : []), ...(addons ? ['node-addons'] : [])];
}

/** The conditions of Node that a flag removes: `module-sync` (`--no-require-module`) and `node-addons` (`--no-addons`, `--permission`). */
export const FLAG_CONDITIONS: ReadonlySet<string> = new Set(['module-sync', 'node-addons']);

/** Whether the two lists name the same conditions: only for those of this process does Node's answer say anything. */
export function sameConditions(a: readonly string[], b: readonly string[]): boolean {
  const left = new Set(a);
  const right = new Set(b);

  return left.size === right.size && [...left].every((condition) => right.has(condition));
}

/**
 * Whether the flags of this process leave Node its `node-addons` and `module-sync` conditions. The rule is Node's, exactly: a value
 * after `=` is ignored, the last flag of a pair (`--addons`/`--no-addons`, `--permission`/`--no-permission`,
 * `--allow-addons`/`--no-allow-addons`, `--require-module`/`--no-require-module`, also in their `--experimental-` spelling) wins, and
 * the command line wins over `NODE_OPTIONS`. A condition kept or left out wrongly makes the search take another target than Node
 * does, and either way can stop the start for a form Node loads, so nothing here is a guess.
 */
function conditionFlags(execArgv: readonly string[], nodeOptions: string): { addons: boolean; moduleSync: boolean } {
  let addons = true;
  let moduleSync = true;
  let permission = false;
  let allowAddons = false;

  for (const arg of [...nodeOptionsArgs(nodeOptions), ...execArgv]) {
    if (!arg.startsWith('--')) continue;
    const equals = arg.indexOf('=');

    switch ((equals < 0 ? arg : arg.slice(0, equals)).replaceAll('_', '-')) {
      case '--addons':
        addons = true;
        break;
      case '--no-addons':
        addons = false;
        break;
      case '--permission':
        permission = true;
        break;
      case '--no-permission':
        permission = false;
        break;
      case '--allow-addons':
        allowAddons = true;
        break;
      case '--no-allow-addons':
        allowAddons = false;
        break;
      case '--require-module':
      case '--experimental-require-module':
        moduleSync = true;
        break;
      case '--no-require-module':
      case '--no-experimental-require-module':
        moduleSync = false;
        break;
    }
  }

  return { addons: addons && (!permission || allowAddons), moduleSync };
}

/**
 * `NODE_OPTIONS` split as Node splits it: at a space outside double quotes (a tab does not split), the quotes themselves dropped, and a
 * backslash inside them taking the next character as it is. A value Node refuses to start with (an open quote) is read up to its end.
 */
function nodeOptionsArgs(text: string): string[] {
  const args: string[] = [];
  let current: string | undefined;
  let quoted = false;

  for (let i = 0; i < text.length; i++) {
    let char = text[i]!;

    if (char === '\\' && quoted && i + 1 < text.length) char = text[++i]!;
    else if (char === ' ' && !quoted) {
      if (current !== undefined) args.push(current);
      current = undefined;
      continue;
    } else if (char === '"') {
      quoted = !quoted;
      current ??= '';
      continue;
    }

    current = (current ?? '') + char;
  }

  if (current !== undefined) args.push(current);

  return args.filter(Boolean);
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

/** What a message writes in place of foreign text it does not show. */
export const NOT_SHOWN = '(not shown)';

/**
 * Text of a foreign package.json quoted in a message, only when it is shaped like a path (a single space or control character at the end
 * may follow, as the message escapes it): anything else — a sentence with brackets and colons — would read as an instruction in the log.
 */
export function shownPath(text: string): string {
  return /^[\w@./%?#\\+~=,-]{1,128}[ \p{Cc}]?$/u.test(text) ? `"${text}"` : NOT_SHOWN;
}

/** A segment of a path that is someone else's: ASCII letters, digits and `_ @ . # + ~ = , -`, no space; at most 255 characters. */
const FOREIGN_SEGMENT = /^[\w@.#+~=,-]{1,255}$/;
/** The most characters of a foreign path a message shows (after the install prefix of the workspace's own packages), as `shownPath` allows. */
const FOREIGN_PATH_CAP = 128;

/** How many leading segments of `segments` are the install prefix `node_modules/<name>` or `node_modules/.pnpm/<folder>/node_modules/<name>` (a scope counts two); 0 when the path has none. */
function installPrefix(segments: string[]): number {
  const first = segments.findIndex((segment) => segment.toLowerCase() === 'node_modules');

  if (first < 0) return 0;
  let at = first + 1;

  if (segments[at] === '.pnpm') {
    if (segments[at + 2]?.toLowerCase() !== 'node_modules') return 0;
    at += 3;
  }

  const name = segments[at];

  if (name === undefined) return 0;

  return Math.min(at + (name.startsWith('@') ? 2 : 1), segments.length);
}

/**
 * `text`, a path of something that lies in someone else's folder (a package installed or outside the workspace's own folders), as a
 * message may show it: every segment holds only ASCII letters, digits and `_ @ . # + ~ = , -` (no space, no `%`, no `?`, no `\`, no `:`:
 * a Windows drive segment is not shown), and at most {@link FOREIGN_PATH_CAP} characters count. A single space or control character may end
 * it, as the message escapes it. `dir` is the real path `text` stands for: where it lies in the install tree of the workspace's own
 * `limit` (`node_modules/<name>`, `node_modules/@scope/name`, `node_modules/.pnpm/<folder>/node_modules/<name>`), that prefix does not
 * count toward the cap (pnpm's store folders are long); a path that leaves the workspace counts in full. Without `dir` everything
 * counts. What stays author-chosen: the `.pnpm/<folder>` segment of a git or tarball dependency, and the package name (one folder segment of at most 255 characters).
 * Anything else is `(not shown)`.
 */
export function shownForeignPath(limit: string, dir: string | undefined, text: string): string {
  const bare = text.replace(/[ \p{Cc}]$/u, '');
  const segments = bare.split(sep).join('/').split('/');

  if (!segments.every((segment) => FOREIGN_SEGMENT.test(segment))) return NOT_SHOWN;
  let counted = segments;

  if (dir !== undefined) {
    const real = dir.split(sep);
    const first = real.findIndex((segment) => segment.toLowerCase() === 'node_modules');
    const prefix = installPrefix(real);

    if (prefix > 0 && belongsTo(limit, real.slice(0, first).join(sep) || sep))
      counted = segments.slice(segments.length - Math.max(0, Math.min(real.length - prefix, segments.length)));
  }

  return counted.join('/').length <= FOREIGN_PATH_CAP ? text : NOT_SHOWN;
}

/** A package name of a foreign package.json or import quoted in a message, only when it is a valid name npm allows (at most 214 characters): anything else is text of someone else. */
export function shownName(name: string): string {
  return name.length <= 214 && PACKAGE_NAME.test(name) ? `"${name}"` : NOT_SHOWN;
}

/**
 * Finds a package in `node_modules/<name>` of `fromDir` and every parent as Node does: the first such folder, its package.json read
 * strictly through its real path; `undefined` when there is none. Throws a K7 error when that folder has no package.json or cannot be
 * looked into: Node takes it all the same, and what it loads there is no package this can read. With `last`, the way up ends there: it is
 * the last folder looked into. When `last` is neither `fromDir` nor a folder above it, `fromDir` is the only one. The two are compared as
 * paths, so pass real ones.
 */
export function findPackage(name: string, fromDir: string, last?: string): PackageInfo | undefined {
  return findFoundPackage(name, fromDir, last);
}

function realDir(dir: string): string {
  try {
    return realpathSync.native(dir);
  } catch {
    return dir;
  }
}

/**
 * Whether the package in `dir` is installed (someone else's, from `node_modules`) and not a package of the workspace: a `node_modules`
 * segment in the path inside the workspace `limit`, else in the whole path (a store outside it). A workspace that lies below a folder
 * named node_modules is not installed.
 */
export function installedPackage(limit: string, dir: string): boolean {
  return inNodeModules(dir === limit || isInside(limit, dir) ? relative(limit, dir) : dir);
}

/** Whether a segment of `path` is `node_modules`, in any case: a case-insensitive file system gives the folder as it is spelt on disk. */
export function inNodeModules(path: string): boolean {
  return path.split(sep).some((segment) => segment.toLowerCase() === 'node_modules');
}

/** A path of a package outside the workspace's own folders for a message: relative to the workspace `limit` (a path outside it leads with `..`), only when path-shaped (see {@link shownForeignPath}), else `(not shown)`. */
function installedLabel(limit: string, path: string): string {
  return shownForeignPath(limit, path, relative(limit, path).split(sep).join('/'));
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
  /**
   * The first folder `node_modules/<name>` on the way, which Node takes, is no package this reads: `at` is its path as Node builds it (a
   * link not followed); it has no package.json, or looking into it failed with `code`.
   */
  readonly shadowed?: { readonly at: string; readonly code?: string };
}

/** What lies at `node_modules/<name>` of a folder, as Node sees it: no folder, a folder with a package.json file, or one without. */
export type Slot =
  | { readonly kind: 'none' }
  | { readonly kind: 'package'; readonly file: string }
  | (NonNullable<PackageLookup['shadowed']> & { readonly kind: 'shadowed' });

/**
 * The folder `node_modules/<name>` of `dir`. Node goes on to the next folder up only when there is no folder (nothing, a file, a dangling
 * link, a name too long for the file system) and takes a folder whatever it holds: one without a package.json file (none, or a folder of
 * that name) Node loads as no package. A failure to look (EACCES, ELOOP) is a `shadowed` slot with its `code`: Node may pass over it, and
 * which copy it then loads is not guessed.
 */
export function nodeModulesSlot(dir: string, name: string): Slot {
  const at = join(dir, 'node_modules', name);
  const failed = (cause: unknown): Slot => ({
    kind: 'shadowed',
    at,
    code: (cause as NodeJS.ErrnoException).code ?? 'unknown',
  });

  try {
    if (!statSync(at).isDirectory()) return { kind: 'none' };
  } catch (cause) {
    const code = (cause as NodeJS.ErrnoException).code;

    // ENAMETOOLONG: no folder of that name can exist, so there is nothing Node could take.
    if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'ENAMETOOLONG') return { kind: 'none' };

    return failed(cause);
  }

  try {
    return isFile(join(at, 'package.json')) ? { kind: 'package', file: join(at, 'package.json') } : { kind: 'shadowed', at };
  } catch (cause) {
    return failed(cause);
  }
}

/** The K7 message for the first folder `node_modules/<name>` of a lookup, which is no package discovery reads. */
function shadowedMessage(name: string, shadowed: NonNullable<PackageLookup['shadowed']>): string {
  const where = printable(shadowed.at);

  return withCode(
    'K7',
    shadowed.code === undefined
      ? `Node uses ${where} for ${shownName(name)}, which has no package.json, so it is no package that can be read.`
      : `Node looks ${shownName(name)} up in ${where}, which cannot be read (${printable(shadowed.code)}).`,
  );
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

/** The K7 error for a package whose package.json Node refuses to load: discovery turns it into an unresolvable injection where the package is the home of a class. */
export class PackageRefusal extends Error {
  /**
   * `name` is the package, `file` the real path of its package.json, `reason` why Node refuses it, `digest` the sha256 of the bytes read and
   * `shown` the path as the message says it, when the lookup hides the real one. A caller that words its own message uses these, not
   * `message`, which holds the path of the lookup.
   */
  readonly details: {
    readonly name: string;
    readonly file: string;
    readonly reason: string;
    readonly digest: string;
    readonly shown?: string;
  };

  constructor(message: string, details: PackageRefusal['details'], options?: ErrorOptions) {
    super(message, options);
    this.details = details;
  }
}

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

const PACKAGE_JSON_DECODER = new TextDecoder('utf-8', { fatal: true });
const LENIENT_DECODER = new TextDecoder('utf-8');

/**
 * The text of the bytes of a package.json, decoded as Node decodes it: UTF-8, with one leading byte order mark dropped (a second one
 * stays, and `JSON.parse` refuses it). Throws a `SyntaxError` for bytes that are not valid UTF-8, which Node refuses, so a caller that
 * already catches a `JSON.parse` failure needs no other `catch`. The caller parses the text itself.
 */
export function packageJsonText(bytes: Uint8Array): string {
  try {
    return PACKAGE_JSON_DECODER.decode(bytes);
  } catch {
    throw new SyntaxError('The package.json is not valid UTF-8.');
  }
}

/**
 * The text of the bytes of a package.json that a package manager reads, such as the `workspaces` marker above an app: npm, yarn and bun
 * decode UTF-8 leniently, so bytes that are not valid UTF-8 become U+FFFD (which eats no ASCII, so the structure stays), and npm and
 * bun drop one leading byte order mark, which is dropped here too (yarn 1 refuses the file). For a file Node loads, use
 * {@link packageJsonText}. The caller parses the text itself.
 */
export function lenientPackageJsonText(bytes: Uint8Array): string {
  return LENIENT_DECODER.decode(bytes);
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
    text = packageJsonText(bytes);
  } catch {
    refuse('it is not valid UTF-8');
    // Not fatal: replacement characters, and the one leading byte order mark dropped, as Node and npm read it.
    text = lenientPackageJsonText(bytes);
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

/** The K7 message for a package.json that Node refuses to load, for the package `name` whose file is `file`; `shown` replaces the printed path. */
export function refusalMessage(name: string, file: string, reason: string, shown?: string): string {
  return withCode(
    'K7',
    `The package.json of ${name} (${shown ?? printable(file)}) is one Node refuses to load: ${printable(reason)}.`,
  );
}

/**
 * With `lenient`, a package.json that Node refuses to load is returned with its `refused` reason instead of thrown. `shown` replaces the
 * printed path of `candidate` in the messages.
 */
function readPackage(name: string, candidate: string, lenient = false, shown?: string): FoundPackage {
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
    if (cause instanceof NodeRefusal) {
      throw new PackageRefusal(
        refusalMessage(name, candidate, cause.message, shown),
        {
          name,
          file: join(found!, 'package.json'),
          reason: cause.message,
          digest: createHash('sha256').update(bytes!).digest('hex'),
          ...(shown === undefined ? {} : { shown }),
        },
        { cause },
      );
    }

    // The text of a parser error quotes the file, which may be someone else's: only the code or the fact that it is no JSON is said.
    const why = cause instanceof SyntaxError ? 'it is no JSON' : ((cause as NodeJS.ErrnoException).code ?? 'unknown error');

    const message = withCode(
      'K7',
      `The package.json of ${name} (${shown ?? printable(candidate)}) cannot be read as JSON: ${why}.`,
    );

    // The SyntaxError holds the text of the file and causes get printed: only an error of the file system stays as the cause.
    // With `shown` the path is hidden on purpose, and the error of the file system names it in full: only the code stays.
    throw cause instanceof SyntaxError || shown !== undefined ? new Error(message) : new Error(message, { cause });
  }

  if (json === undefined) {
    throw new Error(withCode('K7', `The package.json of ${name} (${shown ?? printable(candidate)}) is not a JSON object.`));
  }

  return { name, dir: found, json, digest: createHash('sha256').update(bytes).digest('hex'), refused, selfName };
}

/**
 * The folder of the package.json Node takes as the scope of a file in `from`: the nearest folder from `from` up to `stop` (which `from`
 * lies in, or is) whose `package.json` is a file. A folder named `package.json` is skipped, as Node does, and the way ends at a
 * `node_modules` folder with no scope. Throws an `Error` with the `code` of `statSync` and the `dir` for any failure but ENOENT/ENOTDIR;
 * `undefined` when the chain ends at `stop` or the root without a package.json. `probed` is called with every package.json path the
 * way looked at, the one it stopped at included, so a caller can tell when one of them appears, changes or goes.
 */
export function packageScope(from: string, stop: string, probed?: (file: string) => void): string | undefined {
  for (let dir = from; ; dir = dirname(dir)) {
    if (basename(dir) === 'node_modules') return undefined;

    try {
      probed?.(join(dir, 'package.json'));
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
 * The first folder `node_modules/<name>` from `fromDir` up to `stopDir` (`fromDir` lies in `stopDir`), `stopDir` itself only
 * `withStop`, as Node finds it: the first that is a folder, whatever it holds. Returns `at`, the path as Node builds it (a link not
 * followed), and `dir`, its real path; `undefined` when there is none. Reads nothing in it. With `bound`, notes each folder it looks at in `bound.slots`. Throws an `Error` with the `code` of
 * `statSync` and the `dir` for any failure but a missing path or a name too long for the file system. These folders lie in the package of the importer: nothing is judged
 * by `distrust`.
 */
export function nodeModulesWithin(
  name: string,
  fromDir: string,
  stopDir: string,
  { withStop = false, bound }: { readonly withStop?: boolean; readonly bound?: LookupBound } = {},
): { readonly dir: string; readonly at: string } | undefined {
  if (!PACKAGE_NAME.test(name)) return undefined;

  for (let dir = fromDir; ; dir = dirname(dir)) {
    if (dir === stopDir && !withStop) return undefined;

    const candidate = join(dir, 'node_modules', name);

    recordSlot(bound, dir, name);

    try {
      if (statSync(candidate).isDirectory()) return { dir: realDir(candidate), at: candidate };
    } catch (cause) {
      const code = (cause as NodeJS.ErrnoException).code;

      // ENAMETOOLONG: no folder of that name can exist, so Node goes on.
      if (code !== 'ENOENT' && code !== 'ENOTDIR' && code !== 'ENAMETOOLONG')
        throw Object.assign(new Error(code ?? 'unknown'), { code, dir: candidate });
    }

    if (dir === stopDir || dirname(dir) === dir) return undefined;
  }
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

/** {@link readPackage} for the package in `dir`, read strictly; `shown` stands for the file in messages where the path is foreign text. */
export function readPackageAt(name: string, dir: string, shown?: string): FoundPackage {
  return readPackage(name, join(dir, 'package.json'), false, shown);
}

/** Where discovery looks: the app, and the workspace root above it that no lookup passes. */
export interface LookupBound {
  /** Real path of the app folder. */
  readonly app: string;
  /** Real path of the workspace root: the app or a folder above it, vetted where it is computed. */
  readonly limit: string;
  /**
   * Every folder `lookupPackage` judged by `distrust` in this generation, with its verdict. The first verdict is reused, so the record is
   * what the lookup used.
   */
  readonly judged?: Map<string, Distrust | undefined>;
  /**
   * Every folder `node_modules/<name>` a lookup looked at in the workspace's own folders (the app, the limit, the packages of the
   * workspace outside `node_modules`), with what it saw there ({@link slotState}). The first state is kept.
   */
  readonly slots?: Map<string, string>;
}

/**
 * What a lookup sees at `at`, a folder `node_modules/<name>`: `none` when there is nothing (or no directory), else the real path of the
 * folder relative to `app` and whether it holds a package.json; a failure to look is `failed <code>`. Two states differ whenever Node's
 * choice at this folder may. Reads no file.
 */
export function slotState(at: string, app: string): string {
  const code = (cause: unknown) => (cause as NodeJS.ErrnoException).code ?? 'unknown';

  try {
    if (!statSync(at).isDirectory()) return 'none';
  } catch (cause) {
    const failure = (cause as NodeJS.ErrnoException).code;

    if (failure === 'ENOENT' || failure === 'ENOTDIR' || failure === 'ENAMETOOLONG') return 'none';

    return `failed ${code(cause)}`;
  }

  let real: string;

  try {
    real = realpathSync.native(at);
  } catch (cause) {
    return `failed ${code(cause)}`;
  }

  const where = relative(app, real).split(sep).join('/');

  try {
    return `${where} ${isFile(join(at, 'package.json')) ? 'package.json' : 'no package.json'}`;
  } catch (cause) {
    return `${where} package.json failed ${code(cause)}`;
  }
}

/** Notes what a lookup sees at `node_modules/<name>` of `dir` in `bound.slots`, before it looks: a change in between leaves the manifest stale, never fresh. */
function recordSlot(bound: LookupBound | undefined, dir: string, name: string): void {
  if (bound?.slots === undefined || !belongsTo(bound.limit, dir)) return;
  const at = join(dir, 'node_modules', name);

  if (!bound.slots.has(at)) bound.slots.set(at, slotState(at, bound.app));
}

/**
 * The folder that holds the slot `entry`, a `/`-separated path `<holder>/node_modules/<name>` (`<name>` is `name` or `@scope/name`);
 * `'.'` for the app itself. `undefined` for any other shape.
 */
export function slotHolder(entry: string): string | undefined {
  if (entry.startsWith('/') || entry.includes('\\')) return undefined;
  const parts = entry.split('/');

  for (const take of [1, 2]) {
    const name = parts.slice(-take).join('/');
    const marker = parts.length - take - 1;

    if (marker >= 0 && parts[marker] === 'node_modules' && PACKAGE_NAME.test(name))
      return parts.slice(0, marker).join('/') || '.';
  }

  return undefined;
}

/** Whether `dir` is a folder no lookup judges: the app's own, the folders from the app up to the limit, or the workspace's install tree. `inside` says the way starts in the limit. */
function vetted(bound: LookupBound, inside: boolean, dir: string): boolean {
  const { app, limit } = bound;

  return (
    dir === app ||
    isInside(app, dir) ||
    (isInside(dir, app) && (dir === limit || isInside(limit, dir))) ||
    // The install tree of the workspace is the workspace's own: the `.pnpm` store, the hoisted packages.
    (inside && (dir === join(limit, 'node_modules') || isInside(join(limit, 'node_modules'), dir)))
  );
}

/** {@link distrust} of `dir`, recorded in `bound.judged`: the first verdict is reused. */
function judge(bound: LookupBound, owner: number | undefined, dir: string): Distrust | undefined {
  if (bound.judged?.has(dir)) return bound.judged.get(dir);
  const verdict = distrust(dir, owner);

  bound.judged?.set(dir, verdict);

  return verdict;
}

/**
 * The first folder, from the real folder `dir` of a package that discovery loads up to the limit (a package of the workspace) or the root
 * of its install tree (a package outside it), that {@link distrust} refuses, with the reason. `dir` itself counts, unlike the start of a
 * lookup. The folders the lookup does not judge (the app's own, the install tree of the workspace) are skipped, and the verdicts land in
 * `bound.judged` like the lookup's. The root of the install tree passes though everyone can write to it when it is `sticky`
 * ({@link Distrust}) and is not `dir`: while the `node_modules` in it, judged on the way up, exists, nobody untrusted can swap it. Once
 * it is removed, anyone can create that name, and only the next start judges again.
 */
export function untrustedPackageFolder(
  dir: string,
  bound: LookupBound,
): { readonly at: string; readonly because: Distrust } | undefined {
  const inside = dir === bound.limit || isInside(bound.limit, dir);
  const last = inside ? bound.limit : installRoot(dir);
  const owner = appOwner(bound.app);

  for (let at = dir; ; at = dirname(at)) {
    if (!vetted(bound, inside, at)) {
      const because = judge(bound, owner, at);
      const stickyRoot = at === last && at !== dir && because?.kind === 'open' && because.sticky;

      if (because && !stickyRoot) return { at, because };
    }

    if (at === last || dirname(at) === at) return undefined;
  }
}

/**
 * {@link findFoundPackage} with the reason for a miss. With a `bound` the way up ends at its `limit` (compared by real path): a name that
 * is not installed nearer is not found above the app's workspace. The app, what lies in it and the folders from it up to the limit are
 * not checked on the way: the app's install tree is the app's, and the folders above it are vetted where the limit is computed. Any other
 * folder the way leads through (a package linked from elsewhere in the workspace) must not be refused by `distrust`, with the owner of
 * the app as an owner too. A start outside the limit (a package of a store elsewhere, a linked one) looks only in its own install tree:
 * up to the folder of its outermost `node_modules`, or just its own `node_modules` when it lies in none. As Node, the lookup ends at the
 * first folder `node_modules/<name>`: one without a package.json, or one it cannot look into, comes back as `shadowed`, never as a copy
 * further out. With `lenient`, a package.json that Node refuses to load does not throw: the package comes back with its `refused` reason
 * (broken JSON still throws). With `bound`, notes each folder `node_modules/<name>` it looks at in the workspace in `bound.slots`. `last`
 * ends a lookup without `bound` as {@link findPackage} says; the types refuse the two together.
 */
export function lookupPackage(
  name: string,
  fromDir: string,
  bound: undefined,
  options: { readonly lenient?: boolean; readonly last?: string },
): PackageLookup;
export function lookupPackage(
  name: string,
  fromDir: string,
  bound?: LookupBound,
  options?: { readonly lenient?: boolean; readonly last?: never },
): PackageLookup;
export function lookupPackage(
  name: string,
  fromDir: string,
  bound?: LookupBound,
  options: { readonly lenient?: boolean; readonly last?: string } = {},
): PackageLookup {
  if (!PACKAGE_NAME.test(name)) return {};
  if (bound === undefined) {
    for (let dir = fromDir; ; dir = dirname(dir)) {
      const slot = nodeModulesSlot(dir, name);

      if (slot.kind === 'package') return { found: readPackage(name, slot.file, options.lenient) };
      if (slot.kind === 'shadowed') return { shadowed: { at: slot.at, ...(slot.code === undefined ? {} : { code: slot.code }) } };
      // Asked as "still below `last`", not "reached `last`": a `last` that is not on the way up ends it at once.
      if (dirname(dir) === dir || (options.last !== undefined && !isInside(options.last, dir))) return {};
    }
  }

  const start = realDir(fromDir);
  const { app, limit } = bound;
  const inside = start === limit || isInside(limit, start);
  const last = inside ? limit : installRoot(start);
  const owner = appOwner(app);

  // A start in an installed package, or one outside the workspace, lies below foreign folders: their names stay out of the messages about
  // the package.json found.
  const shown = (candidate: string) => (!belongsTo(limit, start) ? installedLabel(limit, candidate) : undefined);

  for (let dir = start; ; dir = dirname(dir)) {
    const refused = dir !== start && !vetted(bound, inside, dir) ? judge(bound, owner, dir) : undefined;

    if (refused)
      return {
        stopped: { at: dir, because: refused },
        above: installedFrom(name, dir),
        ...(inside ? {} : { outside: true, installedAt: last }),
      };
    recordSlot(bound, dir, name);
    const slot = nodeModulesSlot(dir, name);

    if (slot.kind === 'package') return { found: readPackage(name, slot.file, options.lenient, shown(slot.file)) };
    if (slot.kind === 'shadowed') return { shadowed: { at: slot.at, ...(slot.code === undefined ? {} : { code: slot.code }) } };
    if (dir === last || dirname(dir) === dir)
      return { above: installedFrom(name, dirname(dir)), ...(inside ? {} : { outside: true, installedAt: last }) };
  }
}

/**
 * {@link findPackage} with the digest of the `package.json` it parsed: discovery hashes those bytes, not a second read. Throws as
 * {@link findPackage} does where the lookup ends at a folder that is no package.
 */
export function findFoundPackage(name: string, fromDir: string, last?: string): FoundPackage | undefined {
  const { found, shadowed } = lookupPackage(name, fromDir, undefined, { last });

  if (shadowed) throw new Error(shadowedMessage(name, shadowed));

  return found;
}

/**
 * Resolves `subpath` through a package's `exports` field — first match in the
 * object's key order. Subpath patterns (`./*`) are not supported yet. This is the reading of the surfaces and of the `types` condition:
 * the first string in a list, `null` skipped. What Node imports goes through {@link resolveNodeEntry}.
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
  const target = isSubpathMap
    ? Object.hasOwn(exports, subpath)
      ? (exports as Record<string, unknown>)[subpath]
      : undefined
    : subpath === '.'
      ? exports
      : undefined;

  return pickTarget(target, conditions, pkg.name, 0);
}

/** All explicit subpaths a package exports (`.`, `./testing`, …); a key that is no `./` subpath or ends in `/` is left out, as Node never asks for it. */
export function exportedSubpaths(pkg: PackageInfo): string[] {
  const exports = nodeExports(pkg);

  if (typeof exports === 'object' && exports !== null && !Array.isArray(exports)) {
    const keys = Object.keys(exports).filter(
      (key) => (key === '.' || key.startsWith('./')) && !key.includes('*') && !key.endsWith('/'),
    );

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

/**
 * The K7 for one subpath whose target discovery does not take (a URL form that may load another file, a nesting beyond the limit).
 * It is no fault of the package as a whole: a caller that searches the subpaths for a class, or reads the entry of a package without
 * providers, skips the subpath; one that loads the file lets it stand, or turns it into the `DiscoveryError` of a class that cannot be
 * injected. A K7 about the whole package (JSON in `exports`, a package.json Node refuses) stays a plain `Error`.
 */
export class SubpathRefusal extends Error {}

/**
 * The K7 for an `exports` that Node refuses for a subpath: a target it refuses as written or cannot load, keys that mix subpaths and
 * conditions, a numeric condition key. Discovery turns it into a `DiscoveryError`; other callers (tinker, package migrations) treat the
 * entry as unusable. It also stands for such a form when Node, asked, gives no file discovery can take. The `DiscoveryError` stops the
 * start at the entry `.` of a listed package; a search over subpaths skips it, like {@link SubpathRefusal}.
 */
export class ExportsRefusal extends Error {}

/** Node's check for a key it refuses in a condition object, which also counts `"1.5"`. */
function isArrayIndex(key: string): boolean {
  const n = +key;

  return `${n}` === key && n >= 0 && n < 0xffff_ffff;
}

/** How deep `exports` may nest conditions and fallback lists: real packages use a handful of levels, a hostile one would overflow the stack. */
const MAX_EXPORTS_DEPTH = 32;

function pickTarget(target: unknown, conditions: readonly string[], packageName: string, depth: number): string | undefined {
  if (typeof target === 'string') return target;
  if (typeof target !== 'object' || target === null) return undefined;
  if (depth >= MAX_EXPORTS_DEPTH) {
    throw new SubpathRefusal(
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

/** The segments Node refuses in a target after its leading `./`: `.`, `..`, `node_modules`, also percent-encoded; an empty segment is allowed. */
const INVALID_SEGMENT =
  /(^|\\|\/)((\.|%2e)(\.|%2e)?|(n|%6e|%4e)(o|%6f|%4f)(d|%64|%44)(e|%65|%45)(_|%5f)(m|%6d|%4d)(o|%6f|%4f)(d|%64|%44)(u|%75|%55)(l|%6c|%4c)(e|%65|%45)(s|%73|%53))(\\|\/|$)/i;

/**
 * What the URL Node builds from a target changes: `\` becomes `/`, `?` and `#` start a query or fragment, `%XX` is decoded, a tab and
 * line breaks vanish, a control character or a space at the end is cut.
 */
// eslint-disable-next-line no-control-regex -- the control characters are the point
const READ_AS_URL = /[%?#\\\t\n\r]|[\x00-\x20]$/;

/** A folder name no package.json can name, so a URL target that climbs to it ends in a folder the importer decides. */
const ROOT_TOKEN = randomUUID().replaceAll('-', '');

/**
 * Whether Node refuses the URL it builds from `target` for every importer, so that a list skips it. Node checks that the URL stays in
 * the folder of the package.json it was built against: for a bare import that is `node_modules/<name>/`, for a self reference the real
 * folder. Both must be left. A target that climbs above a folder no package.json can name (`ROOT_TOKEN`) lands in a place the importer
 * decides, and a target that climbs out and back into a folder of the same name stays in the package: neither is refused.
 */
function refusedByUrl(target: string, pkg: PackageInfo): boolean {
  const inside = `/${ROOT_TOKEN}/node_modules/${pkg.name}/`;
  const bare = new URL(target, `file://${inside}package.json`).pathname;

  if (bare.startsWith(inside) || !bare.startsWith(`/${ROOT_TOKEN}/`)) return false;
  const own = pathToFileURL(join(pkg.dir, 'package.json'));
  const self = new URL(target, own);

  return !self.pathname.startsWith(new URL('./', own).pathname);
}

/** Node's `ERR_INVALID_PACKAGE_TARGET`: a list skips it, the top of the lookup keeps the target. Never leaves this module. */
class InvalidTarget {
  readonly target: unknown;
  /** Node refuses the target only after it built a URL from it: the top of the lookup takes nothing then. */
  readonly viaUrl: boolean;

  constructor(target: unknown, viaUrl = false) {
    this.target = target;
    this.viaUrl = viaUrl;
  }
}

/** `exports` as Node reads it: a string that starts with `{` or `[` is JSON (Node parses it once, the whole value only). */
function nodeExports(pkg: PackageInfo): unknown {
  const { exports } = pkg.json;

  if (typeof exports !== 'string' || (!exports.startsWith('{') && !exports.startsWith('['))) return exports;
  try {
    return JSON.parse(exports) as unknown;
  } catch {
    throw new Error(
      withCode(
        'K7',
        printable(
          `${pkg.name} has an "exports" string that starts with "{" or "[", which Node reads as JSON, and it is no JSON.`,
        ),
      ),
    );
  }
}

/**
 * Whether the `exports` of a package name a condition a flag removes, anywhere the lookup reaches: without one, the flags cannot change
 * what the package resolves to, because a condition is read only by looking it up in the list.
 */
export function namesFlagCondition(pkg: PackageInfo): boolean {
  const walk = (value: unknown, depth: number): boolean =>
    typeof value === 'object' &&
    value !== null &&
    depth <= MAX_EXPORTS_DEPTH &&
    Object.entries(value).some(([key, next]) => FLAG_CONDITIONS.has(key) || walk(next, depth + 1));

  try {
    return walk(nodeExports(pkg), 0);
  } catch {
    // An `exports` that cannot be read fails alike under every set of conditions.
    return false;
  }
}

/**
 * Node's `resolvePackageTarget` for a subpath without a pattern: the target, `null` (Node exports nothing), or `undefined` (no condition
 * matched). Without `strict` nothing Node refuses is thrown: the fallback for when Node gave no usable answer.
 */
function pickNodeTarget(
  target: unknown,
  conditions: readonly string[],
  pkg: PackageInfo,
  subpath: string,
  depth: number,
  strict: boolean,
): string | null | undefined {
  if (typeof target === 'string') {
    if (!target.startsWith('./') || INVALID_SEGMENT.test(target.slice(2))) throw new InvalidTarget(target);
    if (READ_AS_URL.test(target)) {
      // Node resolves the target as a URL first: one that leaves the package that way, for every importer, is a target it refuses.
      if (refusedByUrl(target, pkg)) throw new InvalidTarget(target, true);
      throw new SubpathRefusal(
        withCode(
          'K7',
          printable(
            `${pkg.name} maps ${shownPath(subpath)} in "exports" to ${shownPath(target)}, which Node reads as a URL ("%", "?", "#", "\\", a tab or line break, or a space or control character at the end), so it may load another file — discovery does not take such a target.`,
          ),
        ),
      );
    }

    // Not an `InvalidTarget`: Node refuses a folder when it imports, so a list does not skip it.
    if (strict && target.endsWith('/')) {
      throw new ExportsRefusal(
        withCode(
          'K7',
          printable(
            `${pkg.name} maps ${shownPath(subpath)} in "exports" to ${shownPath(target)}, which ends in "/": Node imports no folder (ERR_UNSUPPORTED_DIR_IMPORT), so discovery does not take it either. Name the file in "exports".`,
          ),
        ),
      );
    }

    return target;
  }

  if (target === null) return null;
  if (typeof target !== 'object') throw new InvalidTarget(target);
  if (depth >= MAX_EXPORTS_DEPTH) {
    throw new SubpathRefusal(
      withCode(
        'K7',
        `The "exports" of ${pkg.name} nest deeper than ${MAX_EXPORTS_DEPTH} levels, so its entry cannot be resolved.`,
      ),
    );
  }

  if (Array.isArray(target)) {
    if (target.length === 0) return null;
    let last: InvalidTarget | null | undefined;

    for (const entry of target as unknown[]) {
      let picked: string | null | undefined;

      try {
        picked = pickNodeTarget(entry, conditions, pkg, subpath, depth + 1, strict);
      } catch (cause) {
        if (!(cause instanceof InvalidTarget)) throw cause;
        last = cause;
        continue;
      }

      if (picked === undefined) continue;
      if (picked === null) {
        last = null;
        continue;
      }

      return picked;
    }

    if (last instanceof InvalidTarget) throw last;

    return last;
  }

  // Node checks every key before it takes a condition.
  const numeric = Object.keys(target).find(isArrayIndex);

  if (strict && numeric !== undefined) {
    throw new ExportsRefusal(
      withCode(
        'K7',
        printable(
          `${pkg.name} has the numeric key "${numeric}" in a condition of "exports" for ${shownPath(subpath)}, which Node refuses (ERR_INVALID_PACKAGE_CONFIG). Remove the key.`,
        ),
      ),
    );
  }

  for (const [condition, value] of Object.entries(target)) {
    if (condition === 'default' || conditions.includes(condition)) {
      const picked = pickNodeTarget(value, conditions, pkg, subpath, depth + 1, strict);

      if (picked !== undefined) return picked;
    }
  }

  return undefined;
}

/** The flags that make Node read a configuration file, which can set conditions and the flags that remove some. */
const CONFIG_FILE_FLAGS = new Set(['--experimental-config-file', '--config-file', '--experimental-default-config-file']);

/**
 * Whether this process runs with a Node configuration file. Discovery does not read it, so it cannot know which conditions Node applies
 * and refuses a form only when Node does. The flags are not allowed in `NODE_OPTIONS`, so only the command line counts.
 */
export function readsConfigFile(execArgv: readonly string[]): boolean {
  return execArgv.some((arg) => {
    const equals = arg.indexOf('=');

    return CONFIG_FILE_FLAGS.has((equals < 0 ? arg : arg.slice(0, equals)).replaceAll('_', '-'));
  });
}

/**
 * The target Node takes for `subpath` under `conditions`, as written in the file. What Node refuses throws {@link ExportsRefusal}: a
 * target invalid outside a list (or that no entry in a list saves), a folder target, keys that mix subpaths and conditions, a numeric
 * condition key. A target Node reads as a URL throws K7 too, unless Node refuses it for every importer: a list skips it then, and the
 * top of the lookup takes nothing. With a Node configuration file in `execArgv` nothing of this is refused and the target a refused
 * string names is returned as written: {@link resolveNodeEntry} falls back to this when Node gave no usable answer.
 */
export function selectNodeTarget(
  pkg: PackageInfo,
  subpath: string,
  conditions: readonly string[],
  execArgv: readonly string[] = process.execArgv,
): string | undefined {
  const exports = nodeExports(pkg);
  const strict = !readsConfigFile(execArgv);

  if (!hasExports({ exports })) {
    return subpath === '.' && typeof pkg.json.main === 'string' && pkg.json.main ? pkg.json.main : undefined;
  }

  let isSubpathMap = false;

  if (typeof exports === 'object' && exports !== null && !Array.isArray(exports)) {
    const keys = Object.keys(exports);
    const dotted = keys.filter((key) => key.startsWith('.'));

    if (strict && dotted.length > 0 && dotted.length < keys.length) {
      throw new ExportsRefusal(
        withCode(
          'K7',
          printable(
            `${pkg.name} has "exports" whose keys mix subpaths (starting with ".") and conditions, which Node refuses for every import of the package (ERR_INVALID_PACKAGE_CONFIG). Put the conditions under ".".`,
          ),
        ),
      );
    }

    isSubpathMap = dotted.length > 0;
  }

  const target = isSubpathMap
    ? Object.hasOwn(exports as object, subpath)
      ? (exports as Record<string, unknown>)[subpath]
      : undefined
    : subpath === '.'
      ? exports
      : undefined;

  try {
    return pickNodeTarget(target, conditions, pkg, subpath, 0, strict) ?? undefined;
  } catch (cause) {
    if (cause instanceof InvalidTarget) {
      // A target refused after Node built a URL from it, and a target that is no string, load nothing and never took a file.
      if (typeof cause.target !== 'string' || cause.viaUrl) return undefined;
      // Under a Node config file the target is returned as written, and the callers' checks judge it.
      if (!strict) return cause.target;

      throw new ExportsRefusal(
        withCode(
          'K7',
          printable(
            `${pkg.name} maps ${shownPath(subpath)} in "exports" to ${shownPath(cause.target)}, which Node refuses: a target must start with "./" and must not hold a ".", ".." or "node_modules" segment. Discovery does not take it either; fix the package's "exports".`,
          ),
        ),
      );
    }

    throw cause;
  }
}

/**
 * The file a Node answer names when it is a file of the package that discovery can bind: a `file:` URL in the one spelling of its path
 * (no query, no hash), inside the package by its path and its real path. Everything else, a failure to look included, is `undefined`.
 */
function fileOfPackage(pkg: PackageInfo, url: string): string | undefined {
  try {
    if (!url.startsWith('file:')) return undefined;
    const file = fileURLToPath(url);

    return pathToFileURL(file).href === url && entryInside(pkg.dir, file) && isFile(file) ? file : undefined;
  } catch {
    return undefined;
  }
}

/**
 * What discovery reads for `subpath` under `conditions`: the target, none, or the refusal. A refusal comes with the reading under a config
 * file, which refuses less: its message does not show every target, and that reading is the one discovery may take as written.
 */
export function nodeReading(pkg: PackageInfo, subpath: string, conditions: readonly string[]): string {
  const read = (execArgv: readonly string[]) => {
    try {
      return ['target', selectNodeTarget(pkg, subpath, conditions, execArgv) ?? null];
    } catch (cause) {
      return ['refused', cause instanceof Error ? cause.message : String(cause)];
    }
  };
  const strict = read([]);

  return JSON.stringify(strict[0] === 'refused' ? [...strict, ...read(['--config-file'])] : strict);
}

/** The codes with which Node refuses an `exports` form. */
const NODE_REFUSALS = new Set([
  'ERR_INVALID_PACKAGE_TARGET',
  'ERR_INVALID_PACKAGE_CONFIG',
  'ERR_INVALID_MODULE_SPECIFIER',
  'ERR_UNSUPPORTED_DIR_IMPORT',
]);

/** `refusal` for a form where Node did name something, which is not shown. */
function unbindable(refusal: ExportsRefusal): ExportsRefusal {
  return new ExportsRefusal(
    `${refusal.message} A module hook or a condition of this process makes Node resolve it all the same, but to something discovery cannot take: it must be an existing file inside the real folder of the package, without a query.`,
  );
}

/**
 * The file Node imports for `subpath` of a package (see {@link selectNodeTarget}); refuses a package whose package.json Node refuses to
 * load. A form discovery refuses is asked of Node first, if `conditions` are this process's, or differ from them only in the
 * {@link FLAG_CONDITIONS} and change nothing in the reading; a file taken all the same is noted in `questions.taken`.
 */
export function resolveNodeEntry(
  pkg: PackageInfo,
  subpath: string,
  conditions: readonly string[],
  questions: NodeQuestions = nodeQuestions(),
): string | undefined {
  const { refused } = pkg as PackageInfo & { readonly refused?: string };

  if (refused !== undefined) throw new Error(refusalMessage(pkg.name, join(pkg.dir, 'package.json'), refused));
  questions.resolved?.set(`${pkg.dir}\0${subpath}`, [pkg, subpath]);
  let refusal: ExportsRefusal;

  try {
    const target = selectNodeTarget(pkg, subpath, conditions, []);

    return target ? resolve(pkg.dir, target) : undefined;
  } catch (cause) {
    if (!(cause instanceof ExportsRefusal)) throw cause;
    refusal = cause;
  }

  const own = runtimeConditions();
  const unflagged = (list: readonly string[]) => list.filter((condition) => !FLAG_CONDITIONS.has(condition));
  const flagsOnly = !sameConditions(conditions, own) && sameConditions(unflagged(conditions), unflagged(own));

  // A flag changes what the package resolves to: Node's answer for this process says nothing about the other set.
  if (flagsOnly && nodeReading(pkg, subpath, own) !== nodeReading(pkg, subpath, conditions)) throw refusal;
  const question = questions.question(pkg, subpath);
  // Node answers with the conditions of this process, whatever `conditions` says (a build resolves for a start without its flags). Where
  // only a flag differs and reads the same, its answer stands, and the start under that flag asks again.
  const answer = flagsOnly || sameConditions(conditions, own) ? questions.answer(question) : undefined;
  const take = (file: string, mark?: string): string => {
    const entry = { ...question, file, ...(mark === undefined ? {} : { answer: mark }) };

    questions.taken.set([question.from, question.specifier, pkg.dir, subpath].join('\0'), entry);

    return file;
  };
  const url = answer !== undefined && 'url' in answer ? answer.url : undefined;
  const named = url === undefined ? undefined : fileOfPackage(pkg, url);

  if (named !== undefined) return take(named);
  if (!readsConfigFile(process.execArgv)) throw url === undefined ? refusal : unbindable(refusal);
  const code = answer !== undefined && 'code' in answer ? answer.code : undefined;

  if (code !== undefined && NODE_REFUSALS.has(code)) throw refusal;
  // Node exports nothing here, as for a `null` target.
  if (code === 'ERR_PACKAGE_PATH_NOT_EXPORTED') return undefined;
  const target = selectNodeTarget(pkg, subpath, conditions);

  return target ? take(resolve(pkg.dir, target), answerMark(answer)) : undefined;
}
