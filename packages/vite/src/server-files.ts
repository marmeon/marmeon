import { relative, resolve, sep } from 'node:path';
import type { Plugin, ResolvedConfig } from 'vite';
import { fileOf, inlinedServerFiles, inlineLimit, type Seen } from './inlined-files.ts';
import { packageProblems } from './package-output.ts';
import { mailViewScript, realFile, type ListedPackage, type Resolve } from './package-server-code.ts';
import { namedIn, serverCode, walkFiles, type ServerCode } from './server-code.ts';
import type { ServerImportsOptions } from './server-imports.ts';
import { refuseServerFiles } from './server-requests.ts';

/** What each wrapped `assetsInlineLimit` has let Vite inline. */
const wrappers = new WeakMap<object, Seen>();

/**
 * `marmeon:server-files` — refuses a build that writes a server file to the browser's assets, whatever named the file: every
 * asset of a client environment is judged by the files it came from, and what the build inlines by its content. It also
 * refuses a `publicDir` that holds a server file, and the dev server's requests for one. See
 * docs/vite.md#server-code-in-the-browser.
 *
 * It also refuses a build whose output holds what a package declares as server code (`packages`, empty unless the client is
 * built). See docs/vite.md#server-code-of-a-package.
 */
export function serverFiles(
  options: Pick<ServerImportsOptions, 'serverModules'> & { readonly packages?: () => readonly ListedPackage[] },
): Plugin {
  const packages = options.packages ?? (() => []);
  let resolveImport: Resolve | undefined;
  let inWorker = false;
  let logger: ResolvedConfig['logger'] | undefined;
  let code: ServerCode | undefined;
  let root = '';
  let seen: Seen = new Map();
  let preview = false;
  let published: string | undefined;
  let building = false;
  /** The modules that are no file, as loaded: `getModuleInfo` has their code after Vite inlined into it. Kept for a rebuild. */
  const sources = new WeakMap<object, Map<string, string>>();

  return {
    name: 'marmeon:server-files',
    // With `order: 'post'` below, our hook runs after every other plugin's, so it sees what they emit. Except one: an app's
    // plugin that is `enforce: 'post'` with a post hook of its own and is listed later runs after it.
    enforce: 'post',
    config(_, env) {
      preview = env.isPreview === true;
    },
    configResolved(config) {
      root = config.root;
      building = config.command === 'build';
      code = serverCode(config, options.serverModules);
      resolveImport = config.createResolver();
      inWorker = config.isWorker;
      logger = config.logger;
      const app = code;
      // A small mail view of a package stays a file of its own, so that its name refuses it.
      const judged = {
        serverFile: (path: string) => {
          const hit = app.serverFile(path);

          if (hit || packages().length === 0) return hit;
          const real = realFile(path);

          return real === undefined ? undefined : mailViewScript(packages(), real);
        },
      };

      // A build that copies nothing publishes nothing; the dev server serves the folder whatever that option says.
      const copies =
        config.command !== 'build' ||
        Object.values(config.environments).some((env) => env.consumer === 'client' && env.build.copyPublicDir !== false);

      published = config.publicDir !== '' && copies ? config.publicDir : undefined;

      if (published !== undefined && !config.isWorker && !config.build.ssr && !preview) {
        refusePublicFiles(published, root, code);
      }

      // A worker's build reads the same objects as the app's, so it finds the limit wrapped and shares what was seen.
      for (const environment of Object.values(config.environments)) {
        // A server environment of the dev server inlines into what it renders, and so into the document.
        if (building && environment.consumer !== 'client') continue;
        const { build } = environment;
        const wrapped = typeof build.assetsInlineLimit === 'function' ? wrappers.get(build.assetsInlineLimit) : undefined;

        if (wrapped) {
          seen = wrapped;
          continue;
        }

        const limit = inlineLimit(build.assetsInlineLimit, judged, seen);

        wrappers.set(limit, seen);
        build.assetsInlineLimit = limit;
      }
    },
    configureServer(server) {
      // In the body, not in a returned function: before every file middleware of Vite.
      server.middlewares.use(refuseServerFiles(server, () => code!));
    },
    transform: {
      // Before `new URL()` is rewritten.
      order: 'pre',
      handler(source, id) {
        if (!building || this.environment.config.consumer !== 'client' || fileOf(id) !== undefined) return;
        const known = sources.get(this.environment) ?? new Map<string, string>();

        sources.set(this.environment, known.set(id, source));
      },
    },
    generateBundle: {
      // After every plugin that emits: Vite adds index.html in its own `generateBundle`.
      order: 'post',
      async handler(written, bundle) {
        // The SSR build's assets are not served.
        if (!code || this.environment.config.consumer !== 'client') return;
        const judge = code;
        const ids = [...this.getModuleIds()];
        const found = new Map<string, Problem>();
        const writtenFrom: string[] = [];
        const problem = (hit: { rel: string; server: { what: string } }) => {
          const known = found.get(hit.rel) ?? { what: hit.server.what, written: new Set(), inlined: new Set() };

          found.set(hit.rel, known);

          return known;
        };

        for (const output of Object.values(bundle)) {
          if (output.type !== 'asset') continue;

          // Equal files are one asset with all their names, so a name is proof. Relative to the root, except index.html's.
          for (const name of output.originalFileNames) {
            const path = resolve(root, name);
            const hit = judge.serverFile(path);

            writtenFrom.push(path);

            if (hit) problem(hit).written.add(output.fileName);
          }
        }

        const texts = Object.values(bundle).flatMap((output) => {
          if (output.type === 'chunk') return [{ fileName: output.fileName, text: output.code }];
          // The app names its assets, so the bytes decide, not the name.
          if (output.fileName.endsWith('.map')) return [];
          const bytes = Buffer.from(output.source);

          if (!bytes.includes(';base64,') && !bytes.includes('data:image/svg+xml,')) return [];

          return [{ fileName: output.fileName, text: bytes.toString() }];
        });
        const { inlined, unlisted } = inlinedServerFiles({
          outputs: texts,
          code: judge,
          moduleIds: ids,
          assetSources: writtenFrom,
          codeOf: (id) => sources.get(this.environment)?.get(id),
          outDir: resolve(root, this.environment.config.build.outDir),
          publicDir: published,
          seen,
        });

        for (const hit of inlined) for (const fileName of hit.fileNames) problem(hit).inlined.add(fileName);

        const problems = [...found].map(([rel, { what, written, inlined }]) => {
          const ships = [
            ...(written.size > 0 ? [`writes it to the browser's assets as ${[...written].join(', ')}`] : []),
            ...(inlined.size > 0 ? [`inlines it as a data: URL in ${[...inlined].join(', ')}`] : []),
          ].join(' and ');
          const named = namedIn(ids, rel, (path) => judge.own(path, true));
          const where = named.length > 0 ? ` Named in ${named.join(', ')}.` : '';
          const remedy =
            inlined.size > 0
              ? ' If the same content is meant for the browser, exclude the file with "!" in "serverModules".'
              : '';

          return `[marmeon] ${rel} — ${what} is server code, and the build ${ships}.${where} Ask the server for what the page needs (a prop, a route) instead.${remedy}`;
        });

        const listed = packages();

        if (listed.length > 0) {
          const checked = await packageProblems(bundle, listed, {
            root,
            outDir: written.dir,
            code: judge,
            resolve: resolveImport!,
            ids,
            info: (id) => this.getModuleInfo(id),
          });

          problems.push(...checked.problems);

          // The build of a worker asks the same question: the app's build says it once. The logger, not `this.warn`: an app's
          // `onwarn` may throw, and this line must not stop a build.
          for (const { package: name, provider, destructured } of inWorker ? [] : checked.unchecked) {
            const why = destructured
              ? 'which it takes out of an object or an array, so the build checks a use of that name, but not a class kept under another name.'
              : "but its code cannot be found from the package's entry (a CommonJS or unresolvable entry, or no such export), so the build does not check it.";

            logger!.warn(`[marmeon] the package ${name} lists the provider ${provider}, ${why}`);
          }
        }

        for (const { folder, fileNames } of unlisted) {
          problems.push(
            `[marmeon] ${judge.shown(folder)} — this server folder cannot be listed, so the build cannot compare the data: URLs in ${fileNames.join(', ')} with its files. Make it readable.`,
          );
        }

        if (problems.length > 0) this.error(problems.join('\n'));
      },
    },
  };
}

/** Vite publishes every file of `publicDir` as it is, following links: stops at the first server file among them. */
function refusePublicFiles(publicDir: string, root: string, code: ServerCode): void {
  const shown = (from: string, path: string) => relative(from, path).split(sep).join('/') || '.';
  const judge = code.publicFiles(publicDir);
  const realRoot = code.roots.at(-1)!;

  for (const { path, real } of walkFiles(publicDir, () => true)) {
    const hit = judge(path, real);

    if (!hit) continue;
    const at = shown(root, path);
    const opened = shown(realRoot, real);
    const opens = opened === at ? '' : ` (it opens ${opened})`;
    const message = `[marmeon] publicDir "${shown(root, publicDir)}" holds ${at}${opens} — ${hit.server.what} is server code, and Vite publishes every file of publicDir as it is. Remove it (or the link) from publicDir, or point publicDir at a folder that holds only public files. This is the first one found; there may be more. See docs/vite.md#server-files-in-publicdir.`;

    // `errors` makes the CLI print the line like a plugin's build error, without a stack.
    throw Object.assign(new Error(message), { errors: [{ plugin: 'marmeon:server-files', message }] });
  }
}

interface Problem {
  readonly what: string;
  readonly written: Set<string>;
  readonly inlined: Set<string>;
}
