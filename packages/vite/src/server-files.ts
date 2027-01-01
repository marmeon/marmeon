import { readFileSync } from 'node:fs';
import { basename, extname, resolve } from 'node:path';
import type { Plugin } from 'vite';
import { readings, serverCode, type ServerCode } from './server-code.ts';
import type { ServerImportsOptions } from './server-imports.ts';

/**
 * `marmeon:server-files` — refuses a build that writes a server file to the browser's assets, whatever named the file: every
 * asset of a client environment is judged by the files it came from. See docs/vite.md#server-code-in-the-browser.
 */
export function serverFiles(options: Pick<ServerImportsOptions, 'serverModules' | 'test'>): Plugin {
  let code: ServerCode | undefined;
  let root = '';

  return {
    name: 'marmeon:server-files',
    // With `order: 'post'` below, our hook runs after every other plugin's, so it sees what they emit. Except one: an app's
    // plugin that is `enforce: 'post'` with a post hook of its own and is listed later runs after it.
    enforce: 'post',
    configResolved(config) {
      root = config.root;
      code = serverCode(config, options.serverModules);
    },
    generateBundle: {
      // After every plugin that emits: Vite adds index.html in its own `generateBundle`.
      order: 'post',
      handler(_, bundle) {
        // The SSR build's assets are not served.
        if (options.test || !code || this.environment.config.consumer !== 'client') return;
        const judge = code;
        const ids = [...this.getModuleIds()];
        const problems = new Map<string, string>();

        for (const output of Object.values(bundle)) {
          if (output.type !== 'asset') continue;

          // Equal files are one asset with all their names, so a name is proof. Relative to the root, except index.html's.
          for (const name of output.originalFileNames) {
            const hit = judge.serverFile(resolve(root, name));

            if (!hit) continue;
            const named = namedIn(judge, ids, hit.rel);
            const where = named.length > 0 ? ` Named in ${named.join(', ')}.` : '';

            problems.set(
              `${hit.rel}\n${output.fileName}`,
              `[marmeon] ${hit.rel} — ${hit.server.what} is server code, and the build writes it to the browser's assets as ${output.fileName}.${where} Ask the server for what the page needs (a prop, a route) instead.`,
            );
          }
        }

        if (problems.size > 0) this.error([...problems.values()].join('\n'));
      },
    },
  };
}

/** Where a developer may look: up to three of the app's modules whose text has the file's name. A help, not a proof. */
function namedIn(code: ServerCode, ids: readonly string[], file: string): string[] {
  const name = basename(file, extname(file));
  const found = new Set<string>();

  for (const id of ids) {
    if (found.size === 3) break;
    if (id.startsWith('\0')) continue;
    const path = readings(id)[0]!;
    const rel = code.own(path, true);

    if (rel === undefined || rel === file) continue;

    try {
      if (readFileSync(path, 'utf8').includes(name)) found.add(rel);
    } catch {
      // A module that is no file on disk.
    }
  }

  return [...found];
}
