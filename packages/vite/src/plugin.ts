import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import {
  CSP_NONCE_PLACEHOLDER,
  marmeonInjection,
  packageJsonText,
  packageServerEntries,
  type PackageSurface,
  PAGE_TESTS_GLOB,
  PAGES_GLOB,
  runtimeConditions,
} from '@marmeon/core/internal';
import {
  defaultClientConditions,
  defaultServerConditions,
  searchForWorkspaceRoot,
  type DevEnvironment,
  type Plugin,
  type ResolvedConfig,
  type Rolldown,
  type UserConfig,
} from 'vite';
import { entryChunks, isThirdParty } from './entry-chunks.ts';
import { checkFonts, fontFallbacks, preloadFonts, type MarmeonFont } from './fonts.ts';
import { images, type ImageOptions } from './images.ts';
import { packageLang, packageLangExtension } from './package-lang.ts';
import type { ListedPackage } from './package-server-code.ts';
import {
  PACKAGE_ENTRY_MARK,
  clientInputs,
  entriesFile,
  entryPackages,
  packagePages,
  packageScan,
  scanOnly,
  serverCodeOfPackages,
  serverInputs,
  uiPackages,
  uiPackageSettings,
} from './package-pages.ts';
import { ROUTE_SINKS, type RouteSink } from './route-references.ts';
import { routesModule } from './routes-module.ts';
import { testPackages } from './test-packages.ts';
import { serverFiles } from './server-files.ts';
import { serverImports, type ServerImportsOptions } from './server-imports.ts';

/**
 * The export condition that leads a package of the app's workspace (and the framework's own packages in its repository) to its
 * TypeScript sources. Published packages do not carry it (docs/package-workspace.md#a-package-in-your-apps-workspace).
 */
export const SOURCE_CONDITION = '@marmeon/source';

/** The name of the main plugin; the server finds the entries through its `api`. */
export const PLUGIN_NAME = 'marmeon';

/** Vite's default `server.fs.deny`. A list of its own replaces this one rather than extending it, so ours has to repeat it. */
const VITE_DEFAULT_DENY = ['.env', '.env.*', '*.{crt,pem,key,p12,pfx,cer,der}', '.npmrc', '.yarnrc.yml', '**/.git/**'];

/** What the dev server must never serve, even to a client that reaches it over the network: storage, databases, build output. */
function privateFiles(root: string): string[] {
  let real = root;

  try {
    real = realpathSync.native(root);
  } catch {
    // A root that does not exist yet has nothing to resolve.
  }

  // `resolve.preserveSymlinks` keeps the path as written, otherwise Vite sees the real one.
  // Vite matches the absolute path with picomatch. Its middlewares (static files, `/@fs/`, transforms) first turn every `\` into `/`,
  // while `isFileLoadingAllowed` callers pass the path as is: on POSIX a backslash is a character of a directory's name, so both
  // forms are denied. In a glob a backslash cannot be escaped reliably (picomatch collapses runs of them), so it becomes `?`, which
  // denies slightly more and never less.
  const bases = [
    ...new Set(
      [resolve(root), real].flatMap((dir) =>
        process.platform === 'win32' ? [dir.replaceAll('\\', '/')] : [dir, dir.replaceAll('\\', '/')],
      ),
    ),
  ].map((dir) => dir.replace(/[\\[\]{}()*?!+@|"]/g, (char) => (char === '\\' ? '?' : `\\${char}`)));

  return [
    ...VITE_DEFAULT_DENY,
    ...bases.flatMap((base) => [`${base}/storage/**`, `${base}/dist/**`, `${base}/.marmeon/**`]),
    ...['sqlite', 'sqlite3', 'db', 'db3'].flatMap((extension) => [`**/*.${extension}`, `**/*.${extension}-*`]),
  ];
}

export interface MarmeonEntries {
  /** Browser entry. See `MarmeonOptions.entries`. */
  client: string;
  /** SSR entry. See `MarmeonOptions.entries`. */
  ssr: string;
}

/** What the server and the CLI read from the resolved Vite config (`plugins.find(p => p.name === 'marmeon').api`). */
export interface MarmeonPluginApi {
  entries: MarmeonEntries;
  /** The packages that declare a namespace, as the config hook read them (empty until it ran). */
  surfaces: readonly PackageSurface[];
}

export interface MarmeonOptions {
  /**
   * Entries relative to the app root — override only if the app keeps them elsewhere. `client` is the browser entry
   * (default `bootstrap/client.tsx`), `ssr` the entry exporting `render` (default `bootstrap/ssr.tsx`). Further entries come as their own options.
   */
  entries?: { client?: string; ssr?: string };
  /**
   * More places where client code hands a route name to the framework, besides the React adapter's
   * (`<Link route>`, `useRoute()`, `useForm(name, …)` — built in). Only names written out at a sink
   * reach the browser's route manifest (`virtual:marmeon/routes`).
   */
  routeSinks?: readonly RouteSink[];
  /**
   * How `import hero from './hero.jpg?image'` builds its widths and formats (needs `sharp`, loaded only for such an import).
   * See docs/images.md#images-of-the-app.
   */
  images?: ImageOptions;
  /**
   * More server modules for this config only — declare them in package.json (`"marmeon": { "serverModules": […] }`) so that
   * the tests and the lint preset see them too. See docs/vite.md#server-folders-of-your-own.
   */
  serverModules?: readonly string[];
  /**
   * Fonts the first screen sets. The built `index.html` preloads each, so the text paints in its own font at once. With
   * `family` and `fallback`, `virtual:marmeon/fonts.css` holds a fallback font of matching size. See docs/vite.md#fonts.
   */
  fonts?: readonly MarmeonFont[];
  /**
   * For `vitest.config.ts`: conditions, injection, virtual modules (and `virtual:marmeon/test-packages`) and the check of the app's own server imports only — no entries,
   * no HTML, no CSP nonce, no pre-bundling, no build settings. Default `false`. See docs/vite.md#tests.
   */
  test?: boolean;
  /**
   * Keep Vite's own handling of `.env` files and `VITE_*` variables: every `VITE_*` variable of the process and of the `.env`
   * files of the app's folder that client code reads through `import.meta.env` is written into the public bundle. Off by
   * default, so a variable never reaches the browser by its name, and an own `envDir` or `envPrefix` is refused. `MODE`, `DEV`,
   * `PROD`, `SSR` and `BASE_URL` stay either way. See docs/vite.md#environment-variables.
   */
  viteEnv?: boolean;
}

/**
 * How the client build splits what the first page loads: `vendor` (third-party libraries, cached across the app's own
 * deployments) and `index` (the framework, the app's entry and layouts). Without it, every module a lazy chunk shares with the
 * first page becomes an initial chunk of its own. What loads on first use keeps its own chunks.
 */
export const CLIENT_CHUNKS: Rolldown.CodeSplittingOptions = {
  groups: [
    { name: 'vendor', test: isThirdParty, tags: ['$initial'], priority: 1 },
    { name: 'index', tags: ['$initial'] },
  ],
};

const ENV_OWNED =
  'marmeon(): `envDir` and `envPrefix` are set by the plugin, so no variable reaches the client bundle by its name. Remove them from the config, or pass `marmeon({ viteEnv: true })` to manage them yourself. See docs/vite.md#environment-variables.';
const NO_PUBLIC_ENV_PREFIX = '__MARMEON_NO_PUBLIC_ENV__';
const DEFAULT_ENTRIES: MarmeonEntries = { client: 'bootstrap/client.tsx', ssr: 'bootstrap/ssr.tsx' };
const PAGES = [PAGES_GLOB, `!${PAGE_TESTS_GLOB}`];
const LANG = ['modules/*/lang/*.ts', 'lang/*.ts'];
const REMOVED_OPTIONS: Record<string, string> = {
  pages: 'page components live in `modules/<module>/views/`',
  lang: 'language files live in `lang/` and `modules/<module>/lang/`',
};

/** `root` with its symlinks resolved, as Vite names the modules below it; `root` itself while it does not exist. */
function realRoot(root: string): string {
  try {
    return realpathSync.native(root);
  } catch {
    return root;
  }
}

/**
 * Whether `NODE_OPTIONS` names the source condition, as `--conditions` or `-C`: then Node resolves the sources in this process and its
 * children. A flag on the command line alone does not count: it reaches no child, so `route:types` would still load `dist/`.
 */
function nodeReadsSources(): boolean {
  return runtimeConditions([], process.env.NODE_OPTIONS ?? '').includes(SOURCE_CONDITION);
}

/** Whether `base` is `/` or a clean absolute URL — the rule `@marmeon/server` applies again at start: http(s), ending in `/`, no credentials, query or fragment, and written as the URL normalizes. */
function isServableBase(base: string): boolean {
  if (base === '/') return true;
  try {
    const url = new URL(base);

    return (
      (url.protocol === 'http:' || url.protocol === 'https:') &&
      url.href === base &&
      url.pathname.endsWith('/') &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash
    );
  } catch {
    return false;
  }
}

/**
 * The Vite plugin of a Marmeon app. UI-agnostic: the adapter brings its own plugin. See docs/vite.md#introduction.
 *
 * ```ts
 * export default defineConfig({ plugins: [marmeon(), react()] });          // vite.config.ts
 * export default defineConfig({ plugins: [marmeon({ test: true })] });     // vitest.config.ts
 * ```
 */
export function marmeon(options: MarmeonOptions = {}): Plugin[] {
  for (const [name, hint] of Object.entries(REMOVED_OPTIONS)) {
    if ((options as Record<string, unknown>)[name] !== undefined) {
      throw new TypeError(`marmeon(): \`${name}\` was removed: ${hint} (docs/vite.md#options). Remove it from \`marmeon()\`.`);
    }
  }

  checkFonts(options.fonts ?? []);
  const entries: MarmeonEntries = { ...DEFAULT_ENTRIES, ...options.entries };
  const api: MarmeonPluginApi = { entries, surfaces: [] };
  const importsOptions: ServerImportsOptions = {
    pages: [PAGES_GLOB],
    client: entries.client,
    ...(options.serverModules ? { serverModules: options.serverModules } : {}),
    ...(options.test ? { test: true } : {}),
  };
  let packages: readonly PackageSurface[] = [];
  /** Server code of the listed packages, read for the client build only. */
  let serverCodeListed: readonly ListedPackage[] = [];
  const serverFilesOptions = { ...importsOptions, packages: () => serverCodeListed };
  let client: DevEnvironment | undefined;
  let scanPlugin: Rolldown.Plugin | undefined;
  let resolveLikeApp: ReturnType<ResolvedConfig['createResolver']> | undefined;
  let appRoot = process.cwd();
  // Set in a build only: the injection transform names files relative to it there.
  let buildRoot: string | undefined;
  let clientConditions: readonly string[] = [];

  const main: Plugin & { api: MarmeonPluginApi } = {
    name: PLUGIN_NAME,
    api,
    config(config, { command, mode, isSsrBuild }) {
      const root = resolve(config.root ?? process.cwd());

      appRoot = root;
      buildRoot = command === 'build' ? realRoot(root) : undefined;
      // Sources while serving in development or test. A build takes them only when `NODE_OPTIONS` names the condition: the steps of
      // `marmeon build` that Node runs (the app load of `route:types`, the manifest) get the variable too, so every step reads the same
      // files. Without it a build takes what a published package ships (docs/package-workspace.md#build-from-the-sources).
      const source =
        (command === 'serve' && (mode === 'development' || mode === 'test')) || (command === 'build' && nodeReadsSources())
          ? [SOURCE_CONDITION]
          : [];
      // `import` and `default` are what Node and the bundler match on top of the client's conditions.
      // Vite swaps its `development|production` marker for the mode's condition when it resolves; discovery matches keys literally, so
      // it gets the condition itself. Vite has settled NODE_ENV before it runs this hook (a build without one is production).
      const nodeEnv = process.env.NODE_ENV;
      const modeCondition = nodeEnv === 'development' || nodeEnv === 'test' ? 'development' : 'production';
      const conditions = defaultClientConditions.map((condition) =>
        condition === 'development|production' ? modeCondition : condition,
      );

      clientConditions = [...source, ...conditions, 'import'];
      packages = uiPackages(root, clientConditions);
      // A package's server entry is the one its `node` export names, not the browser's: only that subpath is read again, with the server's conditions.
      const serverConditions = defaultServerConditions.map((condition) =>
        condition === 'development|production' ? modeCondition : condition,
      );
      const serverEntries =
        command === 'build' && entryPackages(packages).length > 0
          ? packageServerEntries({ root, conditions: [...source, ...serverConditions, 'import'] })
          : new Map<string, string>();

      api.surfaces = packages;
      serverCodeListed =
        command === 'build' && !isSsrBuild && !options.test
          ? serverCodeOfPackages(root, [clientConditions, [...source, ...serverConditions, 'import']], packages, serverEntries)
          : [];
      const result: UserConfig = {
        resolve: { conditions: [...source, ...defaultClientConditions], dedupe: adapterPeers(root) },
        // Vitest hands the server conditions to its Node workers (`--conditions`). Node itself never matches `module`: with
        // it, tests would load builds only a bundler can run (the AWS SDK's ES build, with extensionless imports).
        ssr: {
          resolve: {
            conditions: [
              ...source,
              ...(options.test ? defaultServerConditions.filter((condition) => condition !== 'module') : defaultServerConditions),
            ],
          },
        },
      };

      // No `.env` file is read and no variable has a public prefix, so nothing reaches `import.meta.env` by its name: the prefix
      // is no real variable name. `MODE`, `DEV`, `PROD` and `SSR` stay, Vite sets them itself.
      if (!options.viteEnv) {
        // Our values would replace a string or an `envDir` of the app silently: say so instead.
        if (config.envDir !== undefined || config.envPrefix !== undefined) throw new Error(ENV_OWNED);
        result.envDir = false;
        result.envPrefix = NO_PUBLIC_ENV_PREFIX;
      }

      // Tags (and the `csp-nonce` meta Vite reads) carry the placeholder; the server replaces only this value with the
      // response's nonce, or takes the attribute out.
      if (!options.test) result.html = { cspNonce: CSP_NONCE_PLACEHOLDER };
      // Packages with a namespace are compiled like the app's own source, so its plugins see their modules: not pre-bundled in
      // development, not left to Node in server rendering.
      const ui = uiPackageSettings(packages);

      if (packages.length > 0 && !options.test) result.ssr!.noExternal = ui.names;
      if (command === 'serve' && !options.test) {
        // Vite scans index.html as written, which lacks the client entry and the devtools' bar: found only on the first request,
        // each re-bundling reloads the page (a 504 "Outdated Optimize Dep"). A package's modules are excluded, so the scan stops at
        // them; it follows their client entry and views from the app's client entry instead (`packageScan`), because Vite drops
        // entries that lie under a `dist` folder.
        scanPlugin = scanOnly(() =>
          packageScan(
            resolve(root, entries.client),
            () => packages,
            () => resolveLikeApp,
            client,
          ),
        );
        result.optimizeDeps = {
          entries: [entries.client, ...PAGES],
          include: installedModules(root, PREBUNDLED),
          ...(packages.length > 0 ? { exclude: ui.names } : {}),
          rolldownOptions: { plugins: [scanPlugin] },
        };
      }

      // An app's own `server.fs.deny` is extended by this list, not replaced (Vite concatenates arrays). A pattern
      // with a slash is matched against the absolute path, so the app's directories carry the root.
      // A list of `allow` replaces Vite's default (the workspace the app lies in), and Vite concatenates the app's own list with ours:
      // the workspace comes back only for an app that sets none, otherwise just the packages' folders join its list.
      if (command === 'serve' && !options.test) {
        const base = config.server?.fs?.allow === undefined ? [searchForWorkspaceRoot(root)] : [];

        result.server = {
          fs: { deny: privateFiles(root), ...(ui.directories.length > 0 ? { allow: [...base, ...ui.directories] } : {}) },
        };
      }

      if (command === 'build' && !options.test) {
        // A package with an entry is one more input of the same build; without one the build stays as it was.
        const several = entryPackages(packages).length > 0;
        const ssrInput = resolve(root, entries.ssr);

        if (isSsrBuild) {
          result.build = {
            outDir: 'dist/server',
            emptyOutDir: true,
            rolldownOptions: { input: several ? serverInputs(root, ssrInput, packages, serverEntries) : { ssr: ssrInput } },
          };
        } else {
          // `manifest`: the server reads it at start to preload each page's chunks (docs/vite.md#building).
          let rolldownOptions: Rolldown.RolldownOptions = { output: { codeSplitting: CLIENT_CHUNKS } };

          if (several) {
            const { input, names } = clientInputs(root, packages);

            // The client pass runs first and empties `dist/client`: a package's server entry that is missing is refused here, before
            // anything is written, so this failure leaves no new client assets next to an old `dist/server`.
            serverInputs(root, ssrInput, packages, serverEntries);
            rolldownOptions = { input, output: { codeSplitting: entryChunks(names) } };
          }

          result.build = { outDir: 'dist/client', emptyOutDir: true, manifest: true, rolldownOptions };
          // A worker is bundled with plugins of its own, the app's are not among them: the guards join them. Vite chains this with the
          // app's own `worker.plugins` when it merges the configs.
          result.worker = { plugins: () => [serverImports(importsOptions), serverFiles(serverFilesOptions)] };
        }
      }

      return result;
    },
    configureServer(server) {
      // The dependency scan uses the client container even if the app enables scanning for another environment.
      client = server.environments.client;
      // Other config hooks can append optimizer plugins. Give all of them a chance to externalize imports first.
      const plugins = client.config.optimizeDeps.rolldownOptions?.plugins;

      if (scanPlugin && Array.isArray(plugins)) {
        const index = plugins.indexOf(scanPlugin);

        if (index >= 0 && index < plugins.length - 1) plugins.push(...plugins.splice(index, 1));
      }
    },
    configResolved(resolved) {
      resolveLikeApp = resolved.createResolver();
      // The server serves `dist/client` under `/`: a path or relative `base` would build a site whose assets all 404.
      if (resolved.command === 'build' && !options.test && !isServableBase(resolved.base)) {
        throw new Error(
          `marmeon: \`base\` must be '/' or an absolute URL, not '${resolved.base}': the server serves dist/client under '/'. Build for the root, or put the assets on another origin with a URL such as 'https://cdn.example/'.`,
        );
      }

      if (options.viteEnv) return;
      // An app's own `envPrefix` array is concatenated with ours, a string or an `envDir` replaces it, and another plugin may add
      // prefixes: whatever the merge left, a public variable would reach the bundle by its name.
      const prefixes = [resolved.envPrefix ?? []].flat();

      if (resolved.envDir !== false || prefixes.length !== 1 || prefixes[0] !== NO_PUBLIC_ENV_PREFIX) {
        throw new Error(ENV_OWNED);
      }
    },
    transformIndexHtml: {
      order: 'pre',
      handler(html) {
        if (options.test || html.includes(`src="/${entries.client}"`) || html.includes(PACKAGE_ENTRY_MARK)) return undefined;

        return [{ tag: 'script', attrs: { type: 'module', src: `/${entries.client}` }, injectTo: 'body' }];
      },
    },
  };

  // `async`: a streamed page hydrates its shell while slow Suspense boundaries still stream in (the page object is in the
  // head). Build only: the dev runtime's preambles (React Refresh) must run first.
  const asyncEntry: Plugin = {
    name: 'marmeon:async-entry',
    apply: 'build',
    transformIndexHtml: {
      order: 'post',
      handler(html, { chunk }) {
        if (options.test || !chunk) return undefined;
        const entry = new RegExp(
          `<script type="module"((?:(?!async)[^>])*\\ssrc="[^"]*/${chunk.fileName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}")`,
        );

        return html.replace(entry, '<script type="module" async$1');
      },
    },
  };

  const langOptions = { root: () => appRoot, conditions: () => clientConditions, packages: () => packages };

  return [
    main,
    asyncEntry,
    marmeonInjection(() => buildRoot) as Plugin,
    virtualGlob('pages', PAGES),
    virtualGlob('lang', LANG, { extend: () => packageLangExtension(langOptions) }),
    packageLang(langOptions),
    packagePages(() => packages),
    ...(options.test
      ? []
      : [
          entriesFile(
            () => appRoot,
            () => packages,
          ),
        ]),
    ...(options.fonts?.length ? [fontFallbacks(options.fonts)] : []),
    ...(options.fonts?.length && !options.test ? [preloadFonts(options.fonts)] : []),
    routesModule({
      sinks: [...ROUTE_SINKS, ...(options.routeSinks ?? [])],
      packageDirectories: () => uiPackageSettings(packages).directories,
      ...(options.test ? { test: true } : {}),
    }),
    serverImports(importsOptions),
    ...(options.test ? [] : [serverFiles(serverFilesOptions)]),
    images(options.images),
    // `enforce: 'pre'` orders it, so no other plugin changes its position.
    ...(options.test ? [testPackages()] : []),
  ];
}

/**
 * A virtual module `virtual:marmeon/<name>` whose default export is `import.meta.glob(pattern)`. Patterns are relative to
 * the app root; the keys are root-absolute (`/modules/…`). `extend` adds entries after the glob's own (code that has to be in the module).
 */
export function virtualGlob(
  name: string,
  pattern: string | string[],
  options: { eager?: boolean; extend?: () => { imports: string; entries: string } | undefined } = {},
): Plugin {
  const id = `virtual:marmeon/${name}`;
  const resolved = `\0${id}`;
  const patterns = (Array.isArray(pattern) ? pattern : [pattern]).map((glob) =>
    glob.startsWith('!') ? `!/${glob.slice(1).replace(/^\/+/, '')}` : `/${glob.replace(/^\/+/, '')}`,
  );

  return {
    name: `${PLUGIN_NAME}:virtual-${name}`,
    resolveId: (source) => (source === id ? resolved : undefined),
    load(loaded) {
      if (loaded !== resolved) return undefined;
      const glob = `import.meta.glob(${JSON.stringify(patterns)}${options.eager ? ', { eager: true }' : ''})`;
      const extension = options.extend?.();

      // Without an extension the module is exactly the glob: an app with nothing to add keeps its bundle byte for byte.
      return extension
        ? `${extension.imports}export default { ...${glob}, ${extension.entries} };\n`
        : `export default ${glob};\n`;
    },
  };
}

/**
 * The non-optional peer dependencies of the app's framework packages (`@marmeon/*`, the CLI `marmeon`, or with a
 * `"marmeon"` field) — deduped, so the adapter and the app share one React even when the adapter is linked from a workspace.
 */
export function adapterPeers(root: string): string[] {
  const app = readJson(join(root, 'package.json'));

  if (!app) return [];
  const names = Object.keys({ ...(app.dependencies as object), ...(app.devDependencies as object) });
  const peers = new Set<string>();

  for (const name of names) {
    const manifest = findPackage(root, name);

    if (!manifest || (!name.startsWith('@marmeon/') && name !== 'marmeon' && manifest.marmeon === undefined)) continue;
    const optional = (manifest.peerDependenciesMeta ?? {}) as Record<string, { optional?: boolean }>;

    for (const peer of Object.keys((manifest.peerDependencies ?? {}) as object)) {
      if (!optional[peer]?.optional) peers.add(peer);
    }
  }

  return [...peers].sort();
}

/** Modules a page loads that no file of the app imports: the devtools' bar (development only, added by the server). */
const PREBUNDLED = ['@marmeon/devtools/client'];

/**
 * The modules among `specifiers` an installed package provides — in `node_modules` for real: a workspace link (the monorepo's
 * sources) is never pre-bundled. The package is looked up as Vite does (see `findPackage`).
 */
function installedModules(root: string, specifiers: readonly string[]): string[] {
  return specifiers.filter((specifier) => {
    const name = specifier
      .split('/')
      .slice(0, specifier.startsWith('@') ? 2 : 1)
      .join('/');

    for (let dir = root; ; dir = dirname(dir)) {
      const candidate = join(dir, 'node_modules', name);

      if (existsSync(join(candidate, 'package.json'))) return realpathSync.native(candidate).includes(`${sep}node_modules${sep}`);
      if (dirname(dir) === dir) return false;
    }
  });
}

type Manifest = Record<string, unknown>;

/**
 * Vite's lookup of a package (`node_modules/<name>/package.json` upwards, so a folder without one is passed over, unlike
 * in Node's `import`) — `exports` need not list `package.json`.
 */
function findPackage(root: string, name: string): Manifest | undefined {
  for (let dir = root; ; dir = dirname(dir)) {
    const file = join(dir, 'node_modules', name, 'package.json');

    if (existsSync(file)) return readJson(file);
    if (dirname(dir) === dir) return undefined;
  }
}

function readJson(file: string): Manifest | undefined {
  try {
    return JSON.parse(packageJsonText(readFileSync(file))) as Manifest;
  } catch {
    return undefined;
  }
}
