/**
 * `node scripts/docs-ship.ts` — the documentation of this version for the `marmeon` package: `docs/*.md` and the three policies
 * (`UPGRADING.md`, `SECURITY.md`, `CONTRIBUTING.md`) are copied byte for byte into `packages/cli/`, so every app finds them under
 * `node_modules/marmeon/docs/`. The copies are made by `pnpm build`, never checked in (`pnpm pack:check` holds the tarball to them).
 *
 * Next to the pages it writes `docs/index.json` (format 1) and `docs/llms.txt`; both are deterministic — sorted, `\n`, no time.
 *
 *   { "format": 1, "version", "sections": [{ "title", "pages": [{ "slug", "label", "title", "file" }] }] }
 *
 * `file` is relative to the package (`docs/routing.md`, `UPGRADING.md`), `title` is the page's `#` heading.
 */
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { hostname } from 'node:os';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { DocsDefinition } from '../apps/website/docs.config.ts';

/** The policies the docs show as pages; they sit at the package's root so `../UPGRADING.md` in a page stays valid. */
export const ROOT_FILES = ['UPGRADING.md', 'SECURITY.md', 'CONTRIBUTING.md'] as const;
/** What a copy replaces: the directory and the three files, relative to the package. */
export const SHIPPED = ['docs', ...ROOT_FILES] as const;

const repository = fileURLToPath(new URL('..', import.meta.url));

/** Every file of the documentation as the package carries it — path relative to the package → bytes. */
export async function expectedDocs(root: string): Promise<Map<string, Buffer>> {
  const files = new Map<string, Buffer>();
  // Only regular .md files: a symlink would carry the bytes of a file outside the repository into the tarball.
  const entries = readdirSync(join(root, 'docs'), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));

  for (const entry of entries) {
    if (entry.name === '.DS_Store') continue;
    if (!entry.isFile() || !entry.name.endsWith('.md'))
      throw new Error(`docs/${entry.name} is not a regular .md file — docs/ holds pages only`);
    files.set(`docs/${entry.name}`, readFileSync(join(root, 'docs', entry.name)));
  }

  for (const name of ROOT_FILES) {
    if (!lstatSync(join(root, name)).isFile()) throw new Error(`${name} is not a regular file`);
    files.set(name, readFileSync(join(root, name)));
  }

  const docs = ((await import(pathToFileURL(join(root, 'apps/website/docs.config.ts')).href)) as { default: DocsDefinition })
    .default;
  const version = (JSON.parse(readFileSync(join(root, 'packages/cli/package.json'), 'utf8')) as { version: string }).version;
  const index = docsIndex(docs, files, version);

  // index.json goes last: its presence tells a second run that every page is written (see `shipOnce`).
  files.set('docs/llms.txt', Buffer.from(llmsText(index.sections)));
  files.set('docs/index.json', Buffer.from(`${JSON.stringify(index, null, 2)}\n`));

  return files;
}

/** Replaces the copies in `target` (the `marmeon` package) with the documentation of `root`. */
export async function shipDocs(root: string, target: string): Promise<string[]> {
  const files = await expectedDocs(root);

  for (const name of SHIPPED) rmSync(join(target, name), { recursive: true, force: true });
  for (const [path, bytes] of files) {
    mkdirSync(dirname(join(target, path)), { recursive: true });
    // The marker is renamed into place, so a reader that finds it never finds a half-written file.
    if (path === 'docs/index.json') {
      writeFileSync(join(target, `${path}.tmp`), bytes);
      renameSync(join(target, `${path}.tmp`), join(target, path));
    } else writeFileSync(join(target, path), bytes);
  }

  return [...files.keys()];
}

export type ShipOnceOptions = {
  /** Whether the process with this id still runs; the default asks the operating system. */
  isAlive?: (pid: number) => boolean;
  /** Waits between two looks at the lock; the default sleeps for `pollMilliseconds`. */
  sleep?: (milliseconds: number) => Promise<void>;
  pollMilliseconds?: number;
  timeoutMilliseconds?: number;
  /** Test seam: moves the fresh lock directory onto the lock path; the default is `renameSync`. */
  rename?: (from: string, to: string) => void;
};

/** Only ESRCH proves the process gone; any other answer (EPERM, an invalid pid, …) keeps the lock. */
const processAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);

    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
};

/**
 * What the processes that can see each other share: the first label of the host name (the rest follows the network on a laptop) and,
 * where there is one, the pid namespace. A lock written under another identity may belong to a process this one cannot see.
 */
export function lockIdentity(
  host: string = hostname(),
  readLink: (path: string) => string = (path) => readlinkSync(path, 'utf8'),
): string {
  let namespace = '';

  try {
    namespace = readLink('/proc/self/ns/pid');
  } catch {
    // No such file (macOS, Windows): one pid space per host name.
  }

  return `${host.split('.')[0]}|${namespace}`;
}

/** The locks this process holds right now (by path): its own pid in a lock it has not taken is a pid that was reused. */
const held = new Set<string>();

/** `path` as one word for a POSIX shell, so a copied command cannot delete another directory (a space or a quote in the checkout's path). */
const shellQuoted = (path: string): string => `'${path.replaceAll("'", "'\\''")}'`;

const codeOf = (error: unknown) => (error as NodeJS.ErrnoException).code;

/**
 * Runs `ship` once for the vitest runs of one checkout that start together (`scripts/test/ship-docs.ts`; `pnpm build` and
 * `pnpm pack:check` call `shipDocs` directly and are not guarded). A run takes `<target>/.docs-ship.lock` by writing its `pid` into
 * a fresh directory `<lock>.new-*` and renaming that onto the lock path, so the lock never exists without its pid and only one
 * rename wins. The others wait until `docs/index.json` exists — `shipDocs` writes it last and renames it into place — or the lock
 * names a process that is gone. One waiter takes such a lock over, holding `<lock>.takeover` exclusively and checking again that
 * it still names the same dead process. A lock without a readable pid, or without the identity of this host and pid namespace
 * (`lockIdentity`, written next to the pid), is not ours to judge: waiters time out and name it. A lock that names this process's
 * own pid without this process holding it is stale: the pid was reused.
 * A lock is deleted by renaming it to `<lock>.gone-*` first, so the lock path is never an empty directory. Returns at once when
 * `docs/index.json` is already there.
 */
export async function shipOnce(target: string, ship: () => Promise<unknown>, options: ShipOnceOptions = {}): Promise<void> {
  const { isAlive = processAlive, pollMilliseconds = 100, timeoutMilliseconds = 120_000 } = options;
  const sleep = options.sleep ?? ((milliseconds: number) => new Promise<void>((resolve) => setTimeout(resolve, milliseconds)));
  const index = join(target, 'docs/index.json');
  const lock = join(target, '.docs-ship.lock');
  const takeover = `${lock}.takeover`;
  const pidFile = join(lock, 'pid');
  const identityFile = join(lock, 'identity');
  const identity = lockIdentity();
  const rename = options.rename ?? renameSync;

  /** `undefined`: no lock. `'live'`: keep waiting. Otherwise the pid of a dead holder, which the takeover checks again. */
  const lockState = (): string | undefined => {
    let text: string;

    try {
      text = readFileSync(pidFile, 'utf8');
    } catch (error) {
      if (codeOf(error) !== 'ENOENT') return 'live'; // unreadable is not gone
      try {
        lstatSync(lock);

        return 'live'; // something is there without a pid: only outside hands make that
      } catch (statError) {
        return codeOf(statError) === 'ENOENT' ? undefined : 'live';
      }
    }

    const pid = Number(text);

    if (!Number.isInteger(pid) || pid <= 0) return 'live';
    // Fail closed: a lock of another host or namespace (a checkout mounted into a container) or without an identity may be alive.
    try {
      if (readFileSync(identityFile, 'utf8') !== identity) return 'live';
    } catch {
      return 'live';
    }

    if (pid === process.pid && !held.has(lock)) return String(pid);

    return isAlive(pid) ? 'live' : String(pid);
  };

  /** Makes the lock with its pid inside; false when the lock path is taken. */
  const acquire = (): boolean => {
    const fresh = mkdtempSync(`${lock}.new-`);

    try {
      writeFileSync(join(fresh, 'pid'), String(process.pid));
      writeFileSync(join(fresh, 'identity'), identity);
      rename(fresh, lock);
      held.add(lock);

      return true;
    } catch (error) {
      rmSync(fresh, { recursive: true, force: true });
      if (['ENOTEMPTY', 'EEXIST', 'ENOTDIR', 'EISDIR'].includes(codeOf(error) ?? '')) return false;
      throw error;
    }
  };

  /** Moves the lock away under a name of its own before deleting it: deleting in place would leave the lock path an empty directory that a rename onto it replaces. */
  const removeLock = (): void => {
    const gone = `${lock}.gone-${process.pid}-${randomUUID()}`;

    try {
      renameSync(lock, gone);
    } catch (error) {
      if (codeOf(error) === 'ENOENT') return;
      throw error;
    }

    rmSync(gone, { recursive: true, force: true });
  };

  /** Replaces the lock of the dead process `dead` by ours; false when someone else was quicker. */
  const takeOver = (dead: string): boolean => {
    try {
      mkdirSync(takeover);
    } catch (error) {
      if (codeOf(error) !== 'EEXIST') throw error;

      return false;
    }

    try {
      if (lockState() !== dead) return false;
      removeLock();

      return acquire();
    } finally {
      rmSync(takeover, { recursive: true, force: true });
    }
  };

  /** Removes the lock only when it still names this process. */
  const releaseOwn = (): void => {
    try {
      if (readFileSync(pidFile, 'utf8') === String(process.pid)) removeLock();
    } catch (error) {
      if (codeOf(error) !== 'ENOENT') throw error;
    }
  };

  let waited = 0;

  for (;;) {
    if (existsSync(index)) return;
    const state = lockState();
    const owned = state === undefined ? acquire() : state === 'live' ? false : takeOver(state);

    if (!owned) {
      if (waited >= timeoutMilliseconds)
        throw new Error(
          `docs-ship: ${lock} (or ${takeover}) is held by another run for more than ${timeoutMilliseconds / 1000} s — if its holder is gone, remove it: rm -r ${shellQuoted(lock)} ${shellQuoted(takeover)}`,
        );
      await sleep(pollMilliseconds);
      waited += pollMilliseconds;
      continue;
    }

    try {
      if (!existsSync(index)) await ship();
    } finally {
      releaseOwn();
      held.delete(lock);
    }

    return;
  }
}

/** `docs/index.json` (format 1) of `definition` over `files` (path relative to the package → bytes): every listed page has to be among them. */
export function docsIndex(
  definition: DocsDefinition,
  files: ReadonlyMap<string, Buffer>,
  version: string,
): { format: 1; version: string; sections: Sections } {
  const sections = definition.sections.map((section) => ({
    title: section.title,
    pages: section.pages.map((entry) => {
      const file = entry.file ?? `docs/${entry.slug}.md`;
      const bytes = files.get(file);

      if (bytes === undefined) throw new Error(`docs.config.ts lists ${entry.slug}, but ${file} does not exist`);

      return { slug: entry.slug, label: entry.label, title: titleOf(bytes.toString('utf8'), entry.label), file };
    }),
  }));

  return { format: 1, version, sections };
}

/** The first `#` heading outside a code fence. */
export function titleOf(text: string, fallback: string): string {
  let fenced = false;

  for (const line of text.split('\n')) {
    if (/^(```|~~~)/.test(line)) fenced = !fenced;
    else if (!fenced && line.startsWith('# ')) return line.slice(2).trim();
  }

  return fallback;
}

type Sections = { title: string; pages: { slug: string; label: string; title: string; file: string }[] }[];

/** The pages as a list for a reader without the index: links relative to `docs/`. */
function llmsText(sections: Sections): string {
  const lines = ['# Marmeon', '', '> The documentation of the installed version. Links are relative to this file.'];

  for (const section of sections) {
    lines.push('', `## ${section.title}`, '');
    for (const page of section.pages)
      lines.push(`- [${page.title}](${page.file.startsWith('docs/') ? page.file.slice('docs/'.length) : `../${page.file}`})`);
  }

  return `${lines.join('\n')}\n`;
}

if (import.meta.main) {
  const written = await shipDocs(repository, join(repository, 'packages/cli'));

  console.log(`docs-ship: ${written.length} files into packages/cli`);
}
