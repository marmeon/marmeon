import { accessSync, constants, type Dirent, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, extname, isAbsolute, join, matchesGlob, relative, sep } from 'node:path';
import { declaredServerModules, SERVER_MODULES, type ServerModule } from '@marmeon/core/internal';
import type { ResolvedConfig } from 'vite';

/**
 * The paths a module id or a URL may name: with the query cut and a `#` cut in the last segment only (the usual case — a folder may
 * be called `c#`), and cut at the first `?` or `#` like Vite's `cleanUrl` (a leading `#` is a subpath import, not a fragment). A
 * check that judged one reading would be skipped by whichever the other reads, so every one is judged.
 */
export function readings(path: string): string[] {
  const query = path.indexOf('?');
  const head = query === -1 ? path : path.slice(0, query);
  const hash = head.lastIndexOf('#');
  const last = hash > head.lastIndexOf('/') ? head.slice(0, hash) : head;
  const first = path.slice(0, 1) + path.slice(1).split(/[?#]/, 1)[0]!;

  return [...new Set([last, first])].filter((reading) => reading !== '');
}

/** A file that `walkFiles` found: by the path that leads to it, and by its real path. */
export interface Walked {
  readonly path: string;
  readonly real: string;
}

export interface WalkOptions {
  /** The real folders already read, shared between walks: each of them is read once only. */
  readonly once?: Set<string>;
  /** A folder that cannot be listed, although a file in it can be opened by its name. */
  readonly unlisted?: (folder: string) => void;
}

/**
 * The files below `dir`, in sorted order. Links are followed; what cannot be read is skipped. A folder is read once for each
 * path that leads to it, but never inside itself, so a cycle of links ends. With `once`, it is read only once.
 */
export function* walkFiles(
  dir: string,
  enter: (path: string, name: string) => boolean,
  { once, unlisted }: WalkOptions = {},
): Generator<Walked> {
  const visited = once ?? new Set<string>();

  // `real` is the folder's real path: only a link needs a look at the disk for the real path of what it holds.
  function* visit(folder: string, real: string): Generator<Walked> {
    if (visited.has(real)) return;
    let entries: Dirent[];

    try {
      entries = readdirSync(folder, { withFileTypes: true });
    } catch {
      try {
        accessSync(folder, constants.X_OK);
        unlisted?.(folder);
      } catch {
        // cannot be entered either: nothing in it can be opened
      }

      return;
    }

    visited.add(real);

    for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const path = join(folder, entry.name);
      let opened = join(real, entry.name);
      let kind: Pick<Dirent, 'isFile' | 'isDirectory'> = entry;

      if (!entry.isFile() && !entry.isDirectory()) {
        try {
          kind = statSync(path);
          opened = realpathSync.native(path);
        } catch {
          continue; // a broken link
        }
      }

      if (kind.isFile()) yield { path, real: opened };
      else if (kind.isDirectory() && enter(path, entry.name)) yield* visit(path, opened);
    }

    if (!once) visited.delete(real);
  }

  let real: string;

  try {
    real = realpathSync.native(dir);
  } catch {
    return;
  }

  yield* visit(dir, real);
}

/** Which files of one app are server code. */
export interface ServerCode {
  /** The app's root as configured and as on disk, each ending in `/`. */
  readonly roots: readonly string[];
  /** The conventions, package.json's `serverModules` and the option; `!glob` exclusions are applied by `serverModule`. */
  readonly patterns: readonly ServerModule[];
  /**
   * A file of the app, relative to its root. Only a script (`.js`, `.ts`, …) unless `anyFile`: scripts are what is parsed for
   * imports, but a server folder holds other files too (a `.sql`, a `.html`) and the browser must not load those either.
   */
  own(path: string, anyFile?: boolean): string | undefined;
  /** The kind of server code a path relative to the root is, unless `!glob` takes it out. */
  serverModule(rel: string): ServerModule | undefined;
  /**
   * Whether an absolute path names a server file: under its own name or under the name of the file it opens (a link, another
   * letter case). The name it is one under comes with it.
   */
  serverFile(path: string): { rel: string; server: ServerModule } | undefined;
  /** `serverFile` for an absolute path whose real path is known, as `walkFiles` gives both. */
  walkedFile(path: string, real: string): { rel: string; server: ServerModule } | undefined;
  /**
   * `walkedFile` for the files of `publicDir`: a file that really lies there is published on purpose, so a name pattern of the
   * conventions (`**\/*Repository.ts`) does not make it server code, unless it lies in the app's `modules/`.
   */
  publicFiles(publicDir: string): (path: string, real: string) => { rel: string; server: ServerModule } | undefined;
  /** An id for a message: a virtual id without its `\0`, a file under the app's root relative to it, a package file from its `node_modules/`. */
  shown(id: string): string;
}

/** Throws H14 for a broken declaration in package.json, which stops the dev server, the build and Vitest alike. */
export function serverCode(config: Pick<ResolvedConfig, 'root'>, serverModules: readonly string[] = []): ServerCode {
  const lists = [
    ...declaredServerModules(config.root).map((pattern) => ({
      pattern,
      what: `a module of package.json's "serverModules" (${pattern.replace(/^!/, '')})`,
    })),
    ...serverModules.map((pattern) => ({ pattern, what: `a module matching ${pattern}` })),
  ];
  const plain = (pattern: string) => pattern.replace(/^\/+/, '');
  const patterns: readonly ServerModule[] = [
    ...SERVER_MODULES,
    ...lists.filter(({ pattern }) => !pattern.startsWith('!')).map(({ pattern, what }) => ({ pattern: plain(pattern), what })),
  ];
  const excluded = lists.filter(({ pattern }) => pattern.startsWith('!')).map(({ pattern }) => plain(pattern.slice(1)));
  let real = config.root;

  try {
    real = realpathSync.native(config.root);
  } catch {
    // a root that does not exist yet: nothing to check
  }

  const roots = [...new Set([config.root, real])].map((dir) => `${dir}/`);

  const own = (path: string, anyFile = false): string | undefined => {
    if (!anyFile && !/\.[cm]?[jt]sx?$/.test(path)) return undefined;
    const base = roots.find((dir) => path.startsWith(dir));

    if (base === undefined) return undefined;
    const rel = relative(base, path).split(sep).join('/');

    // Judged below the root only: an app may itself lie under a node_modules folder.
    return `/${rel}`.includes('/node_modules/') ? undefined : rel;
  };
  const find = (rel: string, among: readonly ServerModule[]): ServerModule | undefined =>
    excluded.some((pattern) => matchesGlob(rel, pattern)) ? undefined : among.find((module) => matchesGlob(rel, module.pattern));
  const serverModule = (rel: string) => find(rel, patterns);
  const judge = (path: string, among = patterns) => {
    const rel = own(path, true);
    const server = rel === undefined ? undefined : find(rel, among);

    return server === undefined ? undefined : { rel: rel!, server };
  };
  const realOf = (path: string) => {
    try {
      return realpathSync.native(path);
    } catch {
      return undefined;
    }
  };
  const serverFile = (path: string, among = patterns) => {
    if (!isAbsolute(path)) return undefined;
    const written = judge(path, among);

    if (written) return written;

    // The path as written may not be the name on disk: a file system that ignores case opens `Config.ts` for `config.ts`, and
    // a link opens another file than its name says. Not cached: a rename while the dev server runs would make it stale.
    const opened = realOf(path);

    return opened === undefined ? undefined : judge(opened, among);
  };

  return {
    roots,
    patterns,
    own,
    serverModule,
    serverFile: (path) => serverFile(path),
    walkedFile: (path, real) => judge(path) ?? judge(real),
    publicFiles(publicDir) {
      const inside = (dir: string) => {
        const folder = realOf(dir);

        return (path: string) => folder !== undefined && path.startsWith(`${folder}${sep}`);
      };
      const published = inside(publicDir);
      const inModules = inside(join(config.root, 'modules'));
      const declared = patterns.filter((module) => !(SERVER_MODULES.includes(module) && module.pattern.startsWith('**/')));

      return (path, real) => {
        const among = published(real) && !inModules(real) ? declared : patterns;

        return judge(path, among) ?? judge(real, among);
      };
    },
    shown(id) {
      const path = id.replace(/^\0/, '').split('?')[0]!;
      const base = roots.find((dir) => path.startsWith(dir));
      const at = path.lastIndexOf('/node_modules/');

      if (at !== -1) return path.slice(at + 1);

      return base === undefined ? path : path.slice(base.length);
    },
  };
}

/** Where a developer may look: up to three of the modules whose text has the file's name. A help, not a proof. */
export function namedIn(ids: readonly string[], file: string, nameOf: (path: string) => string | undefined): string[] {
  const name = basename(file, extname(file));
  const found = new Set<string>();

  for (const id of ids) {
    if (found.size === 3) break;
    if (id.startsWith('\0')) continue;
    const path = readings(id)[0]!;
    const shown = nameOf(path);

    if (shown === undefined || shown === file) continue;

    try {
      if (readFileSync(path, 'utf8').includes(name)) found.add(shown);
    } catch {
      // A module that is no file on disk.
    }
  }

  return [...found];
}
