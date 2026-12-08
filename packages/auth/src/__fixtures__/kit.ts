import { mkdirSync, readdirSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { workspaceTempDir } from '../../../../scripts/test/temp-dir.js';
import { planKitMigrations, REPLACED_MIGRATIONS } from '../make-auth.ts';

const TEMPLATES = new URL('../../stubs/react/modules/auth/migrations/', import.meta.url);

/** The migrations of the kit as `make:auth` leaves them in `modules/auth/migrations` of an app that has `present` of them already, linked into a directory of their own. */
function kitFor(present: ReadonlySet<string>, anywhere: ReadonlySet<string>): URL {
  const plan = planKitMigrations(readdirSync(TEMPLATES).sort(), present, anywhere);
  const directory = workspaceTempDir('marmeon-auth-kit-');

  mkdirSync(directory, { recursive: true });
  for (const name of [...plan.write, ...plan.keep]) symlinkSync(fileURLToPath(new URL(name, TEMPLATES)), join(directory, name));

  return pathToFileURL(`${directory}/`);
}

let newApp: URL | undefined;

/**
 * The kit's migrations of an app made now: the passkeys table with `credential_id_hash`. The linked files resolve their imports from their real location. Call it
 * outside a test body (`beforeAll`): made inside a test, the directory would be removed with that test while the remembered URL still points to it.
 */
export function newAppKit(): URL {
  return (newApp ??= kitFor(new Set(), new Set()));
}

let existingApp: URL | undefined;

/** The kit's migrations of an app that has the old passkeys migration (a unique `credential_id`): the eight files of an app made earlier; same rule for the call as {@link newAppKit}. */
export function existingAppKit(): URL {
  const old = new Set(REPLACED_MIGRATIONS.keys());

  return (existingApp ??= kitFor(old, old));
}
