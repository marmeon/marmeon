import { readFileSync, realpathSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { ConfigError } from '@marmeon/core';
import { unreadableGeneratedPath } from '@marmeon/core/internal';
import type { Plugin } from 'vite';
import { collectRouteReferences, ROUTE_SINKS, type RouteReferenceProblem, type RouteSink } from './route-references.ts';

/** Written by `marmeon route:types` (`BROWSER_ROUTES_FILE` of @marmeon/http — this package does not depend on it). */
export const BROWSER_ROUTES_FILE = '.marmeon/routes.json';

const ID = 'virtual:marmeon/routes';
const RESOLVED = `\0${ID}`;
/** Stands in for the client build's manifest until every module is collected (`renderChunk`). */
const PLACEHOLDER = '__MARMEON_ROUTE_MANIFEST__';
const PLACEHOLDER_PATTERN = new RegExp(`(["'\`])${PLACEHOLDER}\\1`, 'g');

type Manifest = Record<string, { readonly method: string; readonly path: string; readonly localized?: true }>;

interface BrowserRoutes {
  readonly routes: Manifest;
  readonly hidden: Record<string, 'internal' | 'api' | 'except'>;
}

export interface RoutesModuleOptions {
  /** Where client code hands route names to the framework (default: the React adapter's, {@link ROUTE_SINKS}). */
  readonly sinks?: readonly RouteSink[];
  /** Real directories of the packages that declare a namespace: their files are the app's own code, so their route names count too. */
  readonly packageDirectories?: () => readonly string[];
  /** Vitest: serve the module, collect nothing. */
  readonly test?: boolean;
}

/**
 * `virtual:marmeon/routes` — the browser's route manifest, from `.marmeon/routes.json`. A client build carries only the
 * names collected in `transform` over the modules it loads (put in at `renderChunk`); the SSR build and dev carry every
 * route the browser may learn. In dev the same collector runs, so a name built at runtime is an error there too, and
 * resolving a name it never saw warns that production lacks it. See docs/urls.md#which-routes-the-browser-knows.
 */
export function routesModule(options: RoutesModuleOptions = {}): Plugin {
  const sinks = options.sinks ?? ROUTE_SINKS;
  const collected = new Map<string, readonly string[]>();
  let root = process.cwd();
  /** The app root as given and as resolved — module ids are real paths, a configured root may be a symlink. */
  let roots: string[] = [];
  let command: 'build' | 'serve' = 'serve';
  let cache: { text: string; routes: BrowserRoutes } | undefined;

  /** The package directory (with `/`) a module belongs to, not counting a `node_modules` below it: another package's code stays out. */
  const packageOf = (path: string): string | undefined =>
    (options.packageDirectories?.() ?? [])
      .map((dir) => `${dir.replaceAll('\\', '/')}/`)
      .find((dir) => path.startsWith(dir) && !path.slice(dir.length).toLowerCase().split('/').includes('node_modules'));

  const file = () => join(root, BROWSER_ROUTES_FILE);
  const read = (): BrowserRoutes | undefined => {
    const refused = unreadableGeneratedPath(root, file());

    if (refused !== undefined) throw new ConfigError(refused);
    let text: string;

    try {
      text = readFileSync(file(), 'utf8');
    } catch {
      return undefined;
    }

    if (cache?.text !== text) cache = { text, routes: JSON.parse(text) as BrowserRoutes };

    return cache.routes;
  };
  const missing = () =>
    `${ID}: ${BROWSER_ROUTES_FILE} is missing — run \`marmeon route:types\` (marmeon dev and marmeon build run it themselves).`;
  const isServer = (context: unknown, ssr: boolean | undefined) => {
    const environment = (context as { environment?: { config: { consumer: string } } }).environment;

    return environment ? environment.config.consumer === 'server' : ssr === true;
  };

  return {
    name: 'marmeon:routes',
    enforce: 'pre',
    configResolved(config) {
      root = config.root;
      command = config.command;
      let real = root;

      try {
        real = realpathSync.native(root);
      } catch {
        // a root that does not exist yet: nothing to collect from
      }

      roots = [...new Set([root, real])].map((dir) => `${dir}/`);
    },
    buildStart() {
      collected.clear();
    },
    resolveId: (source) => (source === ID ? RESOLVED : undefined),
    load(id, loadOptions) {
      if (id !== RESOLVED) return undefined;
      const routes = read();

      this.addWatchFile(file());
      if (!routes) this.error(missing());
      if (command === 'build' && !isServer(this, loadOptions?.ssr))
        return `export const routes = /* filled at renderChunk */ ${JSON.stringify(PLACEHOLDER)};\n`;
      if (command === 'build' || options.test) return `export const routes = ${JSON.stringify(routes.routes)};\n`;

      return devModule(routes.routes);
    },
    transform(code, id) {
      if (options.test) return undefined;
      const path = id.split('?')[0]!;

      if (id.startsWith('\0') || !/\.[cm]?[jt]sx?$/.test(path)) return undefined;
      const ownPackage = packageOf(path);

      if (ownPackage === undefined && (path.includes('/node_modules/') || !roots.some((dir) => path.startsWith(dir))))
        return undefined;
      if (command === 'build' && isServer(this, undefined)) return undefined;

      const routes = read();
      const allowed = routes ? Object.keys(routes.routes) : [];
      const { references, problems } = collectRouteReferences(code, path, { sinks, names: allowed });

      if (references.length === 0 && problems.length === 0) return undefined;
      if (!routes) this.error(missing());

      const all: RouteReferenceProblem[] = [...problems];

      for (const { name, start, maybe } of references) {
        if (Object.hasOwn(routes.routes, name) || maybe) continue;
        const reason = Object.hasOwn(routes.hidden, name) ? routes.hidden[name] : undefined;

        all.push({ message: reason ? hiddenMessage(name, reason) : unknownMessage(name, allowed), start });
      }

      if (all.length > 0) {
        const where = relative(ownPackage ?? roots.find((dir) => path.startsWith(dir)) ?? root, path)
          .split(sep)
          .join('/');

        this.error(
          all
            .sort((a, b) => a.start - b.start)
            .map(({ message, start }) => `[marmeon] ${where}:${position(code, start)} — ${message}`)
            .join('\n'),
        );
      }

      // Only the `maybe` names the browser may learn go into the manifest.
      const names = [...new Set(references.map((reference) => reference.name))]
        .filter((name) => Object.hasOwn(routes.routes, name))
        .sort();

      if (command === 'build') {
        collected.set(path, names);

        return undefined;
      }

      // Dev: the module tells the manifest which names it uses — before any of its components runs.
      return {
        code: `${code}\nimport { __referenceRoutes as __marmeonReferenceRoutes } from '${ID}';\n__marmeonReferenceRoutes(${JSON.stringify(names)});\n`,
        map: null,
      };
    },
    renderChunk(code) {
      if (!code.includes(PLACEHOLDER)) return undefined;
      const routes = read();

      if (!routes) this.error(missing());
      const manifest: Manifest = {};

      for (const name of [...new Set([...collected.values()].flat())].sort()) manifest[name] = routes.routes[name]!;

      return { code: code.replace(PLACEHOLDER_PATTERN, () => JSON.stringify(manifest)), map: null };
    },
  };
}

/** Every allowed route, and a warning for a name no module declared: the client build would lack it. */
function devModule(routes: Manifest): string {
  return `const all = ${JSON.stringify(routes)};
const referenced = new Set();
const warned = new Set();
/** Called by every module that names routes (injected by the marmeon() plugin in dev). */
export function __referenceRoutes(names) {
  for (const name of names) referenced.add(name);
}
function check(name) {
  if (typeof name !== 'string' || !Object.hasOwn(all, name) || referenced.has(name) || warned.has(name)) return;
  warned.add(name);
  console.warn(\`[marmeon] Route [\${name}] is resolved, but no module writes it out (<Link route="\${name}">, route('\${name}'), useForm('\${name}', …)) — the production build will lack it. Name the route where it is used instead of passing the name or the route() function along.\`);
}
// Reading a route warns (resolveRoute reads it); listing the keys does not.
export const routes = new Proxy(all, {
  get(target, key, receiver) {
    check(key);
    return Reflect.get(target, key, receiver);
  },
});
`;
}

function hiddenMessage(name: string, reason: 'internal' | 'api' | 'except'): string {
  const why = {
    internal: 'it is .internal()',
    api: 'API routes stay on the server unless clientRoutes.include lists them',
    except: 'it is in clientRoutes.except',
  }[reason];

  return `'${name}' is never sent to the browser — ${why}. Link to it from the server (redirect().route(), router.url()), not from client code.`;
}

function unknownMessage(name: string, allowed: readonly string[]): string {
  const parent = name.includes('.') ? name.slice(0, name.lastIndexOf('.') + 1) : '';
  const near = parent
    ? allowed.filter((candidate) => candidate.startsWith(parent) && !candidate.slice(parent.length).includes('.')).sort()
    : [];
  const listed = near.length > 5 ? `${near.slice(0, 5).join(', ')}, …` : near.join(', ');

  return `'${name}' is not a route name${near.length > 0 ? ` — did you mean ${listed}?` : ''} (run marmeon route:types after adding a route).`;
}

/** `line:column`, both 1-based like an editor's. */
function position(code: string, offset: number): string {
  const before = code.slice(0, offset);
  const line = before.split('\n').length;

  return `${line}:${offset - before.lastIndexOf('\n')}`;
}
