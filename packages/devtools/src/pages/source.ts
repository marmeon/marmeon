/**
 * Where a controller or a view is in the app's sources — for the in-page bar's "open in editor": Vite's
 * `/__open-in-editor` opens a file. A controller is the class of the request's route: the routes hold it, V8 names the file it
 * was defined in, and only a file of the app's own sources counts (docs/devtools.md#the-bar-on-every-page). A view is found by
 * the page naming convention (`modules/<module>/views/<Page>.tsx`). Read only: no app code runs, and no file is written.
 */
import { existsSync, realpathSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import { definingLocations, isInside, leavesApp } from '@marmeon/core/internal';

/** A place in a source file: absolute, as shown (relative to the app's root), and Vite's editor link. */
export interface SourceLocation {
  readonly file: string;
  readonly display: string;
  readonly line: number;
  /** `/__open-in-editor?file=…:line` — Vite's dev server opens it (`LAUNCH_EDITOR`). */
  readonly editor: string;
}

/** A class name — nothing else is looked for. */
const IDENTIFIER = /^[A-Za-z_$][\w$]{0,127}$/;
/** A page component (`user-profile/Show`, `users/settings/Edit`): segments of word characters and dashes, no `..`. */
const COMPONENT = /^[\w-]+(?:\/[\w-]+)+$/;

const location = (root: string, file: string, line: number): SourceLocation => ({
  file,
  display: relative(root, file).split(sep).join('/'),
  line,
  editor: `/__open-in-editor?file=${encodeURIComponent(`${file}:${line}`)}`,
});

/** Whether `file` is inside `root` (no way out through `..` or a link's name). */
const inside = (root: string, file: string) => {
  const path = relative(root, file);

  return path !== '' && !path.startsWith('..') && !isAbsolute(path);
};

/** A route as the router holds it: its path and the action (a controller class, a closure). */
export interface RoutedAction {
  readonly path: string;
  readonly action: unknown;
}

/** The router's route table as `routedActions` reads it. */
export interface RouteTable {
  readonly routes: readonly TableRoute[];
  readonly registrationOrder: readonly TableRoute[];
  readonly fallbacks: readonly TableRoute[];
  /** The locale whose pages have no prefix, when the app has one. */
  readonly unprefixedLocale: string | undefined;
}

interface TableRoute extends RoutedAction {
  /** Set on the address a localized route has without its prefix. */
  readonly generatedFrom?: RoutedAction | undefined;
}

/**
 * Every route the router holds as `{ path, action }`, with the action the kernel names the controller after: with a locale
 * served without a prefix, the address of a localized route without its prefix stands for that route, so its action is the
 * page's own — the stub the router registers for the address is no controller. Read at every call.
 */
export function routedActions(table: RouteTable): RoutedAction[] {
  const stands = table.unprefixedLocale !== undefined;

  return [...new Set([...table.routes, ...table.registrationOrder, ...table.fallbacks])].map((route) => ({
    path: route.path,
    action: stands && route.generatedFrom !== undefined ? route.generatedFrom.action : route.action,
  }));
}

/** Whether `real` (a real path) is one of the app's own sources: a TypeScript file inside the root, outside packages and builds. */
function isAppSource(realRoot: string, real: string): boolean {
  if (!isInside(realRoot, real) || leavesApp(realRoot, real)) return false;
  if (
    relative(realRoot, real)
      .split(sep)
      .some((segment) => ['node_modules', 'dist'].includes(segment.toLowerCase()))
  )
    return false;

  return /\.tsx?$/.test(real) && !real.endsWith('.d.ts');
}

/**
 * The file and line of the controller class `name` that `routes` hold — for the route at `routePath` when given. The class
 * comes from the routes, never from the name alone; the file is the one V8 records for its script (code can name its own
 * script a `file:` URL, so this is where Node loaded it from, not a proof). Undefined (fail closed) when the name
 * fits no class or more than one, when V8 names no file, and when the file is not one of the app's own sources: outside the
 * root (also through a link), below `node_modules` or `dist`, in a folder with its own `package.json`, or no `.ts`/`.tsx`.
 * See docs/devtools.md#the-bar-on-every-page.
 */
export async function findController(
  root: string,
  routes: readonly RoutedAction[],
  name: string,
  routePath?: string,
): Promise<SourceLocation | undefined> {
  if (!IDENTIFIER.test(name)) return undefined;
  const classes = new Set<Function>();

  for (const route of routes) {
    const action = route.action;

    if (
      typeof action === 'function' &&
      typeof (action as { prototype?: { handle?: unknown } }).prototype?.handle === 'function' &&
      action.name === name &&
      (routePath === undefined || route.path === routePath)
    ) {
      classes.add(action);
    }
  }

  const [controller] = classes;

  if (classes.size !== 1 || !controller) return undefined;
  const found = (await definingLocations([controller])).get(controller);

  if (!found) return undefined;
  let realRoot: string;
  let real: string;

  try {
    realRoot = realpathSync.native(root);
    real = realpathSync.native(found.file);
  } catch {
    return undefined;
  }

  if (!isAppSource(realRoot, real)) return undefined;
  let line = found.line;

  try {
    // V8 gives a constructor's line for a class that has one: the class's own line, when it is unambiguous in this file.
    const text = await readFile(real, 'utf8');
    const declaration = new RegExp(String.raw`\bclass\s+${RegExp.escape(name)}(?![\w$])`, 'g');
    const matches = [...text.matchAll(declaration)];

    if (matches.length === 1) line = text.slice(0, matches[0]!.index).split('\n').length;
  } catch {
    // keep V8's line
  }

  return location(realRoot, real, line);
}

/** The file of page component `component` (`users/Show` → `modules/users/views/Show.tsx`) — undefined when it is not there. */
export function findView(root: string, component: string): SourceLocation | undefined {
  if (!COMPONENT.test(component)) return undefined;
  const [module, ...rest] = component.split('/');

  for (const extension of ['tsx', 'jsx']) {
    const file = join(root, 'modules', module!, 'views', `${rest.join('/')}.${extension}`);

    if (inside(root, file) && existsSync(file)) return location(root, file, 1);
  }

  return undefined;
}
