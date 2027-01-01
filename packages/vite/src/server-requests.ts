import { realpathSync, statSync } from 'node:fs';
import { basename, dirname, join, posix } from 'node:path';
import type { Connect, ResolvedConfig, ViteDevServer } from 'vite';
import type { ServerCode } from './server-code.ts';
import { refusal } from './server-imports.ts';

/** A file a request may mean. */
export interface RequestedFile {
  readonly path: string;
  /** Found in `publicDir`, where the exemption of `ServerCode.publicFiles` applies. */
  readonly public: boolean;
}

type Config = Pick<ResolvedConfig, 'root' | 'publicDir' | 'base' | 'resolve' | 'appType'>;

/**
 * Every file that Vite's file middlewares (public, static, `/@fs/`, HTML) could send for a URL: a superset of how they read it,
 * because a reading that is missing here would be served unchecked. They differ in what they decode, normalise and strip, so
 * every combination counts. What the transform middleware resolves is judged by `marmeon:server-imports`.
 */
export function requestedFiles(url: string, config: Config): RequestedFile[] {
  const { root, publicDir } = config;
  const files = new Map<string, RequestedFile>();
  const add = (path: string, isPublic: boolean) => files.set(`${isPublic} ${path}`, { path, public: isPublic });
  // Vite's static server drops a trailing slash and also tries `<path>/index`. Its HTML middlewares (not in an app of type
  // `custom`) try `<path>.html` and `<path>/index.html`.
  const endings = ['', '/index', ...(config.appType === 'custom' ? [] : ['.html', '/index.html'])];
  const found = (path: string, isPublic: boolean) => {
    let plain = path;

    while (plain.endsWith('/')) plain = plain.slice(0, -1);

    for (const ending of endings) add(`${plain}${ending}`, isPublic);
  };
  const query = url.split('?', 1)[0]!;

  for (const sent of new Set([query, query.split('#', 1)[0]!])) {
    const { base } = config;
    const stripped = base !== '/' && sent.startsWith(base) ? [`/${sent.slice(base.length)}`] : [];

    for (const raw of new Set([sent, ...stripped])) {
      // The `/@fs/` middleware decides by the URL as sent, then cuts the prefix off the normalised path, whatever it is now.
      const fsRequest = raw.startsWith('/@fs/');

      for (const form of new Set([raw, normalized(raw)])) {
        for (const decoded of new Set([decode(decodeURI, form), decode(decodeURIComponent, form)])) {
          for (const path of new Set([decoded, decoded.replaceAll('\\', '/')])) {
            const { files: absolute, urls } = fsReadings(path, fsRequest);

            for (const file of absolute) found(file, false);

            for (const read of urls) {
              found(join(root, read), false);
              if (publicDir !== '') found(join(publicDir, read), true);
              const aliased = staticAlias(read, config.resolve.alias);

              // Vite takes the replacement as a path below the root unless it starts with the root.
              if (aliased !== undefined) found(aliased.startsWith(`${root}/`) ? aliased : join(root, aliased), false);
            }
          }
        }
      }
    }
  }

  return [...files.values()];
}

/**
 * What the `/@fs/` prefix of a path can stand for: the absolute file after it, and the rest read as a URL path again. Vite's
 * middlewares hand a rewritten URL on: the `/@fs/` middleware that finds no such absolute file leaves `/<rest>` to the static
 * and HTML ones, and the HTML one reads a `/@fs/` of that rest once more. No third reading exists, so a URL of many prefixes
 * costs no more than one with two.
 */
function fsReadings(path: string, fsRequest: boolean): { files: string[]; urls: string[] } {
  const files: string[] = [];
  const urls = [path];
  let rest = path;

  for (const first of [true, false]) {
    if (!(first && fsRequest) && !rest.startsWith('/@fs/')) break;
    const tail = rest.slice('/@fs/'.length);

    files.push(join('/', tail));
    rest = posix.normalize(`/${tail}`);
    urls.push(rest);
  }

  return { files, urls };
}

/** The path as `new URL()` reads it, which Vite's static middlewares do: dot segments and backslashes are resolved first. */
function normalized(path: string): string {
  try {
    return new URL(path, 'http://vite.invalid').pathname;
  } catch {
    return path;
  }
}

function decode(decoder: (text: string) => string, text: string): string {
  try {
    return decoder(text);
  } catch {
    return text;
  }
}

/** Like Vite's `applyStaticAlias`: the first alias that matches. */
function staticAlias(path: string, aliases: Config['resolve']['alias']): string | undefined {
  for (const { find, replacement } of aliases) {
    if (typeof find === 'string') {
      if (path === find || path.startsWith(`${find}/`)) return replacement + path.slice(find.length);
    } else if (find.test(path)) return path.replace(find, replacement);
  }

  return undefined;
}

/**
 * The dev server's middleware that answers no request for a server file, whatever `server.fs` allows. A module request fails
 * with the error the transform would give, so the overlay shows it; anything else gets a 403.
 */
export function refuseServerFiles(server: ViteDevServer, code: () => ServerCode): Connect.NextHandleFunction {
  return (req, res, next) => {
    const url = req.url ?? '/';
    const judge = code();
    const { publicDir } = server.config;
    const publicFile = publicDir === '' ? undefined : judge.publicFiles(publicDir);

    for (const file of requestedFiles(url, server.config)) {
      try {
        // Only a file can be sent: an app route with the name of a server folder passes.
        if (!statSync(file.path).isFile()) continue;
      } catch {
        continue;
      }

      const real = realPath(file.path);
      const hit = file.public && publicFile ? publicFile(file.path, real) : judge.walkedFile(file.path, real);

      if (!hit) continue;
      const dest = req.headers['sec-fetch-dest'];
      const module =
        dest === 'script' || (dest !== 'document' && /\.[cm]?[jt]sx?$/.test(url.split('?', 1)[0]!)) || /[?&]import\b/.test(url);

      if (module) {
        const nodes = server.environments.client.moduleGraph.getModulesByFile(file.path);
        const importers = [...(nodes ?? [])].flatMap((node) => [...node.importers]);
        const names = new Set(importers.map((node) => judge.shown(node.id ?? node.url)));

        return next(refusal(hit.rel, hit.server, [...names], file.path));
      }

      res.statusCode = 403;
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.end(
        `[marmeon] ${hit.rel} is server code: the dev server does not send it. See docs/vite.md#server-code-in-the-browser.`,
      );

      return;
    }

    next();
  };
}

/** The real path; for a file that cannot be resolved, the name in the real folder, so the folder is still judged. */
function realPath(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    try {
      return join(realpathSync.native(dirname(path)), basename(path));
    } catch {
      return path;
    }
  }
}
