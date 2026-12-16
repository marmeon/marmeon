import { basename, isAbsolute, relative, sep } from 'node:path';
import { injectConstructorDependencies } from './injection/analyze.ts';
import { isBrowserSource } from './injection/browser.ts';

export { CSP_NONCE_PLACEHOLDER } from './csp.ts';

/** The subset of Vite's plugin interface this plugin uses — keeps `vite` out of core's dependencies. */
export interface InjectionPlugin {
  name: string;
  enforce: 'pre';
  transform(code: string, id: string): { code: string; map: null } | null;
}

/**
 * Vite plugin with the same transform as `@marmeon/core/register` (injection lists, and a marker on island controllers), for code that
 * Vite loads (Vitest, SSR). Runs before Vite strips the types (`enforce: 'pre'`). Like
 * `marmeon package:build`, it leaves a package's browser-only sources alone. While `relativeTo` returns a directory (the app's root in a
 * build, its real path), the reasons the code carries name a file relative to it, so no path of the build machine reaches a bundle. A
 * file that has no relative path to it (another drive) is named by its file name.
 */
export function marmeonInjection(relativeTo: () => string | undefined = () => undefined): InjectionPlugin {
  return {
    name: 'marmeon:injection',
    enforce: 'pre',
    transform(code, id) {
      const file = id.split('?')[0]!;

      if (!/\.[cm]?tsx?$/.test(file) || file.includes('/node_modules/') || isBrowserSource(file)) return null;

      const output = injectConstructorDependencies(code, messageName(file, relativeTo()));

      // Insertions stay on the class's own line, so the existing mapping is still accurate.
      return output === code ? null : { code: output, map: null };
    },
  };
}

/** How the reasons of `file` name it: as it is without `root`, else relative to `root` with `/` separators (`paths`: for tests). */
export function messageName(
  file: string,
  root: string | undefined,
  paths: Pick<typeof import('node:path'), 'basename' | 'isAbsolute' | 'relative' | 'sep'> = {
    basename,
    isAbsolute,
    relative,
    sep,
  },
): string {
  if (root === undefined) return file;
  const name = paths.relative(root, file);

  return paths.isAbsolute(name) ? paths.basename(file) : name.split(paths.sep).join('/');
}
