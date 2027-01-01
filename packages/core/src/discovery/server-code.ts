import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import { belongsTo, entryInside, isInside } from './contain.ts';
import { marmeonField, walkDependencies } from './discover.ts';
import { resolveNodeEntry, type PackageInfo } from './resolve.ts';

/** What a listed package declares as server code in its `"marmeon"` field, as real paths. */
export interface PackageServerCode {
  readonly package: string;
  /** Real path of the package directory. */
  readonly dir: string;
  /** Class names, exports of `.`. */
  readonly providers: readonly string[];
  /** The real files `.` leads to, one per distinct target of the condition sets. */
  readonly entries: readonly string[];
  /** Real paths of the `mailViews` folders. */
  readonly mailViews: readonly string[];
  /** Globs relative to `dir`: a file of a mail-view folder that one names is browser code. */
  readonly browser: readonly string[];
}

const real = (path: string): string | undefined => {
  try {
    return realpathSync.native(path);
  } catch {
    return undefined;
  }
};

/**
 * The server code of every package the app lists that has a `"marmeon"` field, installed ones included. Reads `package.json` files
 * and the declared paths; runs no code of a package. What cannot be judged is left out, and the build does not check it. The app's
 * start reports such a mail-view folder only for a package that runs from its sources.
 */
export function packageServerCode({
  root,
  conditions,
}: {
  root: string;
  conditions: readonly (readonly string[])[];
}): readonly PackageServerCode[] {
  const app = real(root) ?? root;
  const found: PackageServerCode[] = [];

  for (const pkg of walkDependencies(root)) {
    const field = marmeonField(pkg);

    if (field === undefined) continue;
    found.push({
      package: pkg.name,
      dir: pkg.dir,
      providers: field.providers,
      entries: entriesOf(pkg, conditions),
      mailViews: (field.mailViews ?? []).flatMap((name) => {
        const folder = real(join(pkg.dir, name));
        const declared =
          folder !== undefined &&
          isInside(pkg.dir, folder) &&
          belongsTo(pkg.dir, folder) &&
          folder !== app &&
          !isInside(folder, app);

        return declared ? [folder] : [];
      }),
      browser: field.browser ?? [],
    });
  }

  return found;
}

function entriesOf(pkg: PackageInfo, conditions: readonly (readonly string[])[]): readonly string[] {
  const entries = new Set<string>();

  for (const set of conditions) {
    try {
      const file = resolveNodeEntry(pkg, '.', set);

      if (file === undefined || !entryInside(pkg.dir, file)) continue;
      const opened = real(file);

      if (opened !== undefined) entries.add(opened);
    } catch {
      // An `exports` map that cannot be read this way leaves the package without an entry here.
    }
  }

  return [...entries];
}
