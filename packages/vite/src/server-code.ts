import { realpathSync } from 'node:fs';
import { isAbsolute, matchesGlob, relative, sep } from 'node:path';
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
    if (path.includes('/node_modules/') || (!anyFile && !/\.[cm]?[jt]sx?$/.test(path))) return undefined;
    const base = roots.find((dir) => path.startsWith(dir));

    return base === undefined ? undefined : relative(base, path).split(sep).join('/');
  };
  const serverModule = (rel: string): ServerModule | undefined =>
    excluded.some((pattern) => matchesGlob(rel, pattern))
      ? undefined
      : patterns.find((module) => matchesGlob(rel, module.pattern));
  const judge = (path: string) => {
    const rel = own(path, true);
    const server = rel === undefined ? undefined : serverModule(rel);

    return server === undefined ? undefined : { rel: rel!, server };
  };

  return {
    roots,
    patterns,
    own,
    serverModule,
    serverFile(path) {
      if (!isAbsolute(path)) return undefined;
      const written = judge(path);

      if (written) return written;

      // The path as written may not be the name on disk: a file system that ignores case opens `Config.ts` for `config.ts`, and
      // a link opens another file than its name says. Not cached: a rename while the dev server runs would make it stale.
      try {
        return judge(realpathSync.native(path));
      } catch {
        return undefined;
      }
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
