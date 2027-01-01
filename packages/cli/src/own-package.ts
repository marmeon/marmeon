import { existsSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { belongsTo, packageFolderRefusal } from '@marmeon/core/internal';

/**
 * The entry `node_modules/<name>` of the package for the app at `root`: the first on the way up that has a `package.json`.
 * A folder without one is passed over, as `require.resolve` passes over an empty one.
 */
export function packageEntry(root: string, name: string): string | undefined {
  for (let dir = resolve(root); ; dir = dirname(dir)) {
    const entry = join(dir, 'node_modules', ...name.split('/'));

    if (existsSync(join(entry, 'package.json'))) return entry;
    if (dirname(dir) === dir) return undefined;
  }
}

/**
 * The real folder of the installed package `name` for the app at `root`, judged for a command that takes code or data from it —
 * `refused`: discovery would not load from it, or it cannot be judged. `undefined`: not installed.
 */
export function ownFolder(root: string, name: string): { dir: string } | { refused: Error } | undefined {
  let entry: string | undefined;

  try {
    // From the real path, as discovery and Node look: a link the app is reached through has neighbours of its own.
    entry = packageEntry(realpathSync.native(root), name);
    if (entry === undefined) return undefined;
    const dir = realpathSync.native(entry);
    const refused = packageFolderRefusal(name, dir, root, entry);

    return refused ? { refused } : { dir };
  } catch (error) {
    return entry === undefined ? undefined : { refused: error as Error };
  }
}

/**
 * The file of `specifier`, of the installed package `name`, for a command that imports it itself. `refused` as {@link ownFolder},
 * before anything of it is imported. `unresolved`: installed, but nothing to import, with the message that says why.
 * `undefined`: not installed.
 */
export function ownFile(
  root: string,
  name: string,
  specifier = name,
): { file: string } | { refused: Error } | { unresolved: string } | undefined {
  const folder = ownFolder(root, name);

  if (!folder || 'refused' in folder) return folder;
  try {
    const file = createRequire(join(realpathSync.native(root), 'package.json')).resolve(specifier);

    // Only the judged folder: `require.resolve` passes over a folder without package.json for some forms, takes a bare file from it
    // for others (`node_modules/@marmeon/database/internal.js`), and reads NODE_PATH.
    // Compared by the spelling on disk, which a link target need not have; imported by the one `require.resolve` gives, as Node does.
    if (belongsTo(folder.dir, realpathSync.native(file))) return { file };

    return { unresolved: `${name} is installed, but ${specifier} resolves to a file outside its folder.` };
  } catch {
    // A path that cannot be read is never imported.
    return { unresolved: `${name} is installed, but ${specifier} cannot be resolved in its folder (reinstall it).` };
  }
}
