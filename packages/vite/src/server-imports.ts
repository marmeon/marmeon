import { readFileSync, realpathSync } from 'node:fs';
import { dirname, matchesGlob, relative, resolve as resolvePath, sep } from 'node:path';
import { declaredServerModules, SERVER_MODULES, type ServerModule } from '@marmeon/core/internal';
import { parseSync } from 'oxc-parser';
import type { Plugin, ResolvedConfig } from 'vite';

/**
 * Packages that compose a mail on the server: client code importing one as a value would bundle the mailer (and, with it,
 * the MJML compiler and the transports) into the browser. Their types are fine.
 */
export const SERVER_PACKAGES: readonly string[] = ['@marmeon/mail', '@marmeon/react/mail'];

/** Client code by convention — where the check starts in a server environment (SSR, tests), besides the pages. */
const CLIENT_LAYOUTS = ['layouts/**', 'modules/*/layouts/**'];
const TEST_FILE = /\.(?:test|spec|type-test)\.[cm]?[jt]sx?$/;

/**
 * The paths a module id or a URL may name: with the query cut and a `#` cut in the last segment only (the usual case — a folder may
 * be called `c#`), and cut at the first `?` or `#` like Vite's `cleanUrl` (a leading `#` is a subpath import, not a fragment). A
 * check that judged one reading would be skipped by whichever the other reads, so every one is judged.
 */
function readings(path: string): string[] {
  const query = path.indexOf('?');
  const head = query === -1 ? path : path.slice(0, query);
  const hash = head.lastIndexOf('#');
  const last = hash > head.lastIndexOf('/') ? head.slice(0, hash) : head;
  const first = path.slice(0, 1) + path.slice(1).split(/[?#]/, 1)[0]!;

  return [...new Set([last, first])].filter((reading) => reading !== '');
}

export interface ServerImportsOptions {
  /** The page glob (`modules/*\/views/**\/*.tsx`), client code. */
  readonly pages: readonly string[];
  /** The client entry, relative to the app root — client code. */
  readonly client: string;
  /** More server modules (globs relative to the app root); `!glob` takes modules out. */
  readonly serverModules?: readonly string[];
  /** Vitest runs the app (`marmeon({ test: true })`): its client environment loads modules for itself and reaches no browser. */
  readonly test?: boolean;
}

/** A value import of one of the app's own modules. */
interface Edge {
  readonly target: string;
  readonly line: number;
  readonly column: number;
  readonly specifier: string;
  readonly hint: string;
  /** Set when the import names a package of `SERVER_PACKAGES`: `target` is then the specifier, not a file. */
  readonly serverPackage?: boolean;
  /** Set for `new URL('<file>', import.meta.url)`: Vite ships the file's text, so only the target itself is judged. */
  readonly url?: boolean;
}

interface Problem {
  readonly file: string;
  readonly edge: Edge;
  readonly what: string;
}

interface State {
  /** The value imports of the client modules checked so far, resolved. */
  readonly edges: Map<string, readonly Edge[]>;
  /** App modules a server environment transformed as server code — not parsed; read again if client code reaches one. */
  readonly seen: Set<string>;
  /** App modules client code imports (as values) — in a server environment, where not every module is client code. */
  readonly reached: Set<string>;
  /** Which client module first imported a module: the chain in the message. */
  readonly parents: Map<string, string>;
}

/**
 * `marmeon:server-imports` — refuses client code that imports a server module as a value, which would bundle it into the
 * browser. See docs/vite.md#server-code-in-the-browser.
 *
 * In the client environment every module of the app is client code. In a server environment (SSR in dev and tests,
 * Vitest) only the pages, layouts, the client entry and their value imports are; server code may import anything. The
 * SSR build is not checked: the client build has checked what reaches the browser.
 */
export function serverImports(options: ServerImportsOptions): Plugin {
  // The conventions from the start; configResolved adds the package.json declaration and the option once the app root is known.
  let serverModules: ServerModule[] = [...SERVER_MODULES];
  let excluded: string[] = [];
  const clientRoots = [...options.pages, ...CLIENT_LAYOUTS, options.client].map((pattern) => pattern.replace(/^\/+/, ''));

  let roots: string[] = [];
  let command: 'build' | 'serve' = 'serve';
  let aliases: ResolvedConfig['resolve']['alias'] = [];
  // Vite's resolver for the URL of `new URL()`, with the options Vite gives it (no extension, no index, relative first).
  let assets: (id: string, importer: string) => Promise<string | undefined> = async () => undefined;
  const states = new Map<string, State>();
  const stateOf = (environment: string): State => {
    let state = states.get(environment);

    if (!state) states.set(environment, (state = { edges: new Map(), seen: new Set(), reached: new Set(), parents: new Map() }));

    return state;
  };

  /**
   * A file of the app, relative to its root. Only a script (`.js`, `.ts`, …) unless `anyFile`: scripts are what is parsed for
   * imports, but a server folder holds other files too (a `.sql`, a `.html`) and the browser must not load those either.
   */
  const own = (path: string, anyFile = false): string | undefined => {
    if (path.includes('/node_modules/') || (!anyFile && !/\.[cm]?[jt]sx?$/.test(path))) return undefined;
    const base = roots.find((dir) => path.startsWith(dir));

    return base === undefined ? undefined : relative(base, path).split(sep).join('/');
  };
  const serverModule = (rel: string): ServerModule | undefined =>
    excluded.some((pattern) => matchesGlob(rel, pattern))
      ? undefined
      : serverModules.find((module) => matchesGlob(rel, module.pattern));
  /** An importer for a message: a virtual id without its `\0`, a file under the app's root relative to it, a package file from its `node_modules/`. */
  const shown = (id: string): string => {
    const path = id.replace(/^\0/, '').split('?')[0]!;
    const base = roots.find((dir) => path.startsWith(dir));
    const at = path.lastIndexOf('/node_modules/');

    if (at !== -1) return path.slice(at + 1);

    return base === undefined ? path : path.slice(base.length);
  };
  /** The reading of a resolved id that an edge can follow: a script of the app, or any file of a server folder. */
  const pick = (id: string): string | undefined =>
    readings(id).find((reading) => {
      const rel = own(reading, true);

      return rel !== undefined && (own(reading) !== undefined || serverModule(rel) !== undefined);
    });
  /**
   * The server module (any file) a `new URL('<literal>', import.meta.url)` may name — an id, or `undefined`. Vite resolves a URL
   * starting with `.` like an import (extensions, `index`, `.js` for `.ts`) and falls back to the exact path against the folder.
   * It resolves every other URL with its resolver for assets (aliases and `#` imports, no extension added, no index) and falls back
   * to the exact path against the folder as well. Here the same: `viaImport` stands for the first, `assets` for the second.
   */
  const urlTarget = async (
    literal: string,
    importer: string,
    viaImport: (candidate: string) => Promise<string | undefined>,
  ): Promise<string | undefined> => {
    // A resolver may throw on a name it cannot take (an empty one): that names no file.
    const attempt = async (resolve: () => Promise<string | undefined> | string | undefined) => {
      try {
        return await resolve();
      } catch {
        return undefined;
      }
    };

    for (const specifier of readings(literal)) {
      const ids = [
        await attempt(() => (literal.startsWith('.') ? viaImport(specifier) : assets(specifier, importer))),
        resolvePath(dirname(importer), specifier),
      ];

      for (const reading of ids.flatMap((id) => (id === undefined ? [] : readings(id)))) {
        const rel = own(reading, true);

        if (rel !== undefined && serverModule(rel)) return reading;
      }
    }

    return undefined;
  };
  const isClientRoot = (rel: string) => !TEST_FILE.test(rel) && clientRoots.some((pattern) => matchesGlob(rel, pattern));
  /** Specifiers that can name one of the app's files: relative, root-absolute, subpath imports (`#modules/…`), aliases. */
  const resolvable = (specifier: string) =>
    /^[./#]/.test(specifier) ||
    aliases.some(({ find }) =>
      typeof find === 'string' ? specifier === find || specifier.startsWith(`${find}/`) : find.test(specifier),
    );

  return {
    name: 'marmeon:server-imports',
    enforce: 'pre',
    configResolved(config) {
      command = config.command;
      // Throws H14 for a broken declaration, which stops the dev server, the build and Vitest alike.
      const declared = declaredServerModules(config.root);
      const lists = [
        ...declared.map((pattern) => ({
          pattern,
          what: `a module of package.json's "serverModules" (${pattern.replace(/^!/, '')})`,
        })),
        ...(options.serverModules ?? []).map((pattern) => ({ pattern, what: `a module matching ${pattern}` })),
      ];
      const plain = (pattern: string) => pattern.replace(/^\/+/, '');

      serverModules = [
        ...SERVER_MODULES,
        ...lists
          .filter(({ pattern }) => !pattern.startsWith('!'))
          .map(({ pattern, what }) => ({ pattern: plain(pattern), what })),
      ];
      excluded = lists.filter(({ pattern }) => pattern.startsWith('!')).map(({ pattern }) => plain(pattern.slice(1)));
      const assetResolver = config.createResolver({ extensions: [], mainFields: [], tryIndex: false, preferRelative: true });

      assets = (id, importer) => assetResolver(id, importer);
      aliases = config.resolve.alias.filter(({ find }) => typeof find !== 'string' || !find.startsWith('@vite/'));
      let real = config.root;

      try {
        real = realpathSync.native(config.root);
      } catch {
        // a root that does not exist yet: nothing to check
      }

      roots = [...new Set([config.root, real])].map((dir) => `${dir}/`);
    },
    buildStart() {
      states.clear();
    },
    async transform(code, id, transformOptions) {
      if (id.startsWith('\0')) return undefined;
      // The reading that is a server module wins: it is the one to refuse. Any file counts here, not only scripts.
      const named = readings(id).flatMap((reading) => {
        const rel = own(reading, true);

        return rel === undefined ? [] : [{ path: reading, rel }];
      });
      const { path, rel } = named.find((entry) => serverModule(entry.rel)) ?? named[0] ?? {};

      if (path === undefined || rel === undefined) return undefined;
      const environment = (this as { environment?: Environment }).environment;
      const client = environment ? environment.config.consumer === 'client' : transformOptions?.ssr !== true;

      // What the client environment transforms, dev serves to the browser and the build bundles into it — whoever loads it: a
      // virtual module, a package, a name a plugin resolves, `import.meta.glob`, `?raw`. A test run reaches no browser.
      if (client && !options.test) {
        const server = serverModule(rel);

        if (server) {
          const importers = [...(environment?.moduleGraph?.getModuleById(id)?.importers ?? [])].map(
            (node) => node.id ?? node.url,
          );
          const by = importers.length > 0 ? ` (imported by ${importers.map(shown).join(', ')})` : '';
          const message = `[marmeon] ${rel} — ${server.what} is server code, and the browser loads it${by}: whatever loads it bundles it into the browser. Import it on the server only; if the browser needs a value from it, move that value into a module both sides import.`;

          // Vite appends the source of the module being transformed (`pluginCode`) to an error it formats itself, and sends it to
          // the browser's overlay. An error that carries its own `pluginCode`, plugin and id goes through unchanged.
          this.error(
            Object.assign(new Error(message), {
              plugin: 'marmeon:server-imports',
              id,
              pluginCode: '(source withheld: server code)',
            }),
          );
        }
      }

      // Only scripts are parsed for imports.
      if (own(path) === undefined) return undefined;
      // The SSR build may bundle server code; the client build has already checked what reaches the browser.
      if (command === 'build' && !client) return undefined;

      const state = stateOf(environment?.name ?? (client ? 'client' : 'ssr'));

      // Server code is not parsed: a server environment (and Vitest, where most modules are server code) pays only for pages,
      // layouts and what they import.
      if (!client && !state.reached.has(path) && !isClientRoot(rel)) {
        state.seen.add(path);

        return undefined;
      }

      const edgesOf = async (file: string, source: string): Promise<Edge[]> => {
        const edges: Edge[] = [];

        for (const found of valueImports(source, file)) {
          if (SERVER_PACKAGES.some((name) => found.specifier === name || found.specifier.startsWith(`${name}/`))) {
            edges.push({ ...found, target: found.specifier, serverPackage: true, hint: PACKAGE_HINT });
            continue;
          }

          if (found.url) {
            // Vite resolves the URL itself and reads the file without a transform: this is where we resolve it the same way.
            const hit = await urlTarget(found.specifier, file, async (candidate) => {
              const resolved = await this.resolve(candidate, file, { skipSelf: true });

              return resolved && !resolved.external ? resolved.id : undefined;
            });

            if (hit) edges.push({ ...found, target: hit });
            continue;
          }

          if (!resolvable(found.specifier)) continue;
          const resolved = await this.resolve(found.specifier, file, { skipSelf: true });

          if (!resolved || resolved.external) continue;
          const target = pick(resolved.id);

          if (target !== undefined) edges.push({ ...found, target });
        }

        return edges;
      };

      state.edges.set(path, await edgesOf(path, code));

      // In the client environment every module is checked when it is transformed. A server environment follows the value
      // imports of client code — into modules not transformed yet (checked when they are) and into modules it transformed
      // before as server code, which it is not asked to transform again: those it reads from disk.
      const problems: Problem[] = [];
      const visit = async (file: string): Promise<void> => {
        for (const edge of state.edges.get(file) ?? []) {
          if (edge.serverPackage) {
            problems.push({ file, edge, what: 'the mail package' });
            continue;
          }

          const target = own(edge.target, true)!;
          const server = serverModule(target);

          if (server) {
            problems.push({ file, edge, what: server.what });
            continue;
          }

          // Vite copies the text of a `new URL()` target and runs no code of it: it is no client code.
          if (edge.url) continue;

          if (!state.parents.has(edge.target) && edge.target !== file) state.parents.set(edge.target, file);
          if (client || state.reached.has(edge.target)) continue;
          state.reached.add(edge.target);
          if (!state.seen.has(edge.target)) continue;
          let source: string;

          try {
            source = readFileSync(edge.target, 'utf8');
          } catch {
            continue;
          }

          state.edges.set(edge.target, await edgesOf(edge.target, source));
          await visit(edge.target);
        }
      };

      state.reached.add(path);
      await visit(path);
      if (problems.length === 0) return undefined;

      const lines = problems.map(({ file, edge, what }) => {
        const at = own(file)!;
        const chain = isClientRoot(at) ? [] : chainOf(file, state.parents, own);
        const via = chain.length > 1 ? ` (${at} is client code: ${chain.join(' → ')})` : '';

        if (edge.url)
          return `[marmeon] ${at}:${edge.line}:${edge.column} — names ${own(edge.target, true)} in new URL(…, import.meta.url): ${what} is server code, and Vite ships the file with the browser's assets. ${edge.hint}`;

        return `[marmeon] ${at}:${edge.line}:${edge.column} — imports ${edge.serverPackage ? edge.target : own(edge.target, true)} as a value${via}: ${what} is server code, and a value import bundles it — with everything it imports — into the browser. ${edge.hint}`;
      });

      this.error(lines.join('\n'));
    },
  };
}

/** The part of the environment the plugin reads (Vite's `this.environment`). */
interface Environment {
  readonly name: string;
  readonly config: { readonly consumer: string };
  readonly moduleGraph?: {
    getModuleById(id: string): { readonly importers: Iterable<{ readonly id: string | null; readonly url: string }> } | undefined;
  };
}

const PACKAGE_HINT =
  'A mail is composed on the server: render it in modules/<module>/mail/, and import its types only (import type).';

/** `a → b → c`: the client modules from the first one that imported `file` down to it. */
function chainOf(file: string, parents: ReadonlyMap<string, string>, name: (path: string) => string | undefined): string[] {
  const chain = [file];

  for (let at = parents.get(file); at !== undefined && !chain.includes(at) && chain.length < 12; at = parents.get(at))
    chain.unshift(at);

  return chain.map((path) => name(path) ?? path);
}

type Node = { type: string; start: number; end: number; [key: string]: any };

/**
 * The imports of a module that load another module at runtime — everything but `import type`, `export type … from` and
 * `export type * from`. `import { type A } from` counts: with `verbatimModuleSyntax` it stays as `import {} from …` and loads
 * the module (and so does `export { type A } from`). `import()` with a literal counts; a `typeof import()` type does not.
 * So does `new URL('<literal>', import.meta.url)`, marked `url`: Vite ships the file it names, unless a `@vite-ignore` comment is there.
 */
export function valueImports(code: string, filename: string): Omit<Edge, 'target'>[] {
  if (!/\bimport\b|\bexport\b/.test(code)) return [];
  const { program, module, errors } = parseSync(filename, code);

  if (errors.length > 0) return []; // Vite reports syntax errors itself
  const found: Omit<Edge, 'target'>[] = [];
  const at = (offset: number) => position(code, offset);

  for (const node of program.body as Node[]) {
    if (node.type === 'ImportDeclaration') {
      if (node.importKind === 'type') continue;
      const specifier = node.source.value as string;

      found.push({ specifier, ...at(node.start), hint: importHint(node, specifier) });
    } else if ((node.type === 'ExportNamedDeclaration' && node.source) || node.type === 'ExportAllDeclaration') {
      if (node.exportKind === 'type') continue;
      const specifier = node.source.value as string;

      found.push({ specifier, ...at(node.start), hint: `Re-export its types only: export type { … } from '${specifier}'.` });
    }
  }

  for (const dynamic of module.dynamicImports) {
    const literal = code.slice(dynamic.moduleRequest.start, dynamic.moduleRequest.end);
    const quoted = /^(['"])(.*)\1$/s.exec(literal) ?? /^(`)([^`$]*)`$/s.exec(literal);

    if (!quoted) continue;
    found.push({
      specifier: quoted[2]!,
      ...at(dynamic.start),
      hint: 'import() loads it in the browser — ask the server for what the page needs (a prop, a route) instead.',
    });
  }

  // `new URL('<file>', import.meta.url)`: Vite reads the file as an asset, without a transform, and ships its text (inlined as a
  // data URL or copied to the assets). Which file it means is decided where the edge is resolved (`edgesOf`); here only the literal
  // as written, and not the ones Vite leaves unprocessed (a `@vite-ignore` comment) or this check does not follow: a URL with a
  // scheme (`https:`, `data:` — and `file:`, which Vite does read, a gap noted in docs/vite.md#server-code-in-the-browser).
  if (/\bURL\b/.test(code)) {
    for (const node of newUrls(program as Node)) {
      const [first] = node.arguments as Node[];
      const literal = first!.type === 'TemplateLiteral' ? (first!.quasis[0].value.cooked as string) : (first!.value as string);

      if (ignored(code.slice(node.callee.end, first!.start))) continue;
      if (literal === '' || /^[a-z][a-z\d+.-]*:/i.test(literal)) continue;

      found.push({
        specifier: literal,
        ...at(node.start),
        url: true,
        hint: 'Ask the server for what the page needs (a prop, a route) instead.',
      });
    }
  }

  return found.sort((a, b) => a.line - b.line || a.column - b.column);
}

/**
 * Whether the text between `URL` and the first argument is `(` and comments, one of which begins with `@vite-ignore`: the form
 * Vite skips. Each comment is judged on its own; a comment before the `(`, or any other text, does not count.
 */
function ignored(between: string): boolean {
  const open = /^\s*\(/.exec(between);

  if (!open) return false;

  for (let rest = between.slice(open[0].length).trimStart(); ;) {
    const comment = /^\/\*([^]*?)\*\//.exec(rest) ?? /^\/\/([^\n]*)(?:\n|$)/.exec(rest);

    if (!comment) return false;
    if (/^\s*@vite-ignore\s*$/.test(comment[1]!) || (comment[0].startsWith('//') && /^\s*@vite-ignore\b/.test(comment[1]!)))
      return true;
    rest = rest.slice(comment[0].length).trimStart();
  }
}

/**
 * `new URL(<string literal>, import.meta.url)` in a module: the plain spelling, exactly these two arguments, `import.meta.url` as
 * itself. Other spellings (a type expression such as `as const`, parentheses, `new (URL)`, a computed path) are not recognised —
 * Vite reads some of them all the same, and this check does not see them.
 */
function newUrls(root: Node): Node[] {
  const found: Node[] = [];
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) visit(item);

      return;
    }

    if (typeof value !== 'object' || value === null) return;
    const node = value as Node;

    if (node.type === 'NewExpression' && node.callee.type === 'Identifier' && node.callee.name === 'URL') {
      const [first, second, ...more] = node.arguments as Node[];
      const literal =
        more.length === 0 &&
        first !== undefined &&
        ((first.type === 'Literal' && typeof first.value === 'string') ||
          (first.type === 'TemplateLiteral' && first.expressions.length === 0));
      const meta =
        second?.type === 'MemberExpression' &&
        !second.computed &&
        second.property.name === 'url' &&
        second.object.type === 'MetaProperty' &&
        second.object.meta.name === 'import';

      if (literal && meta) found.push(node);
    }

    for (const [key, child] of Object.entries(node)) if (key !== 'parent') visit(child);
  };

  visit(root);

  return found;
}

function importHint(node: Node, specifier: string): string {
  const specifiers = (node.specifiers ?? []) as Node[];
  const names = specifiers.map((entry) => {
    if (entry.type === 'ImportDefaultSpecifier') return { kind: 'default', text: entry.local.name as string };
    if (entry.type === 'ImportNamespaceSpecifier') return { kind: 'namespace', text: `* as ${entry.local.name as string}` };
    const imported =
      entry.imported.type === 'Identifier' ? (entry.imported.name as string) : JSON.stringify(entry.imported.value);

    return { kind: 'named', text: imported === entry.local.name ? imported : `${imported} as ${entry.local.name as string}` };
  });
  const shared = 'If the browser needs a value from it, move that value into a module both sides import.';

  if (names.length === 0) return `It is imported for its side effects only — leave it to the server. ${shared}`;
  const inlineOnly = specifiers.every((entry) => entry.type === 'ImportSpecifier' && entry.importKind === 'type');
  const named = names.filter((name) => name.kind === 'named').map((name) => name.text);
  // `import type` takes a default (or namespace) import or named ones, never both.
  const clauses = [
    names.find((name) => name.kind !== 'named')?.text,
    named.length > 0 ? `{ ${named.join(', ')} }` : undefined,
  ].filter(Boolean);
  const suggestion = clauses.map((clause) => `import type ${clause} from '${specifier}'`).join('; ');

  if (inlineOnly)
    return `\`import { type … }\` still loads the module (verbatimModuleSyntax keeps it as \`import {} from …\`): write ${suggestion}. ${shared}`;

  return `A class is a value even where only its type is used: write ${suggestion}. ${shared}`;
}

/** 1-based line and column, like an editor's. */
function position(code: string, offset: number): { line: number; column: number } {
  const before = code.slice(0, offset);

  return { line: before.split('\n').length, column: offset - before.lastIndexOf('\n') };
}
