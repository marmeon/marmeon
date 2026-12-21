import {
  closeSync,
  constants,
  cpSync,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { join, relative, sep } from 'node:path';
import { CommandArgumentsError, editDefinitionFile, importedBindings } from '@marmeon/core';
import {
  escapesRoot,
  linkBelow,
  packageJsonText,
  readStubManifest,
  recordStubSet,
  refusedOverwrite,
  refusedWrite,
  removeLeftovers,
  STUB_MANIFEST,
  stubHash,
} from '@marmeon/core/internal';
import type { CommandInput } from 'marmeon';
import { AUTH_STUBS } from './stub-files.ts';

/**
 * The module templates, per UI adapter: `stubs/<adapter>/modules/auth`. One set: its registration and change of address are
 * private by default and say "taken" with `AUTH_PRIVATE_REGISTRATION=false` — decided at run time, not here.
 */
export const STUBS = AUTH_STUBS;

/**
 * What the generated module imports — reported when the app lacks it (the fixture test checks the list against every import
 * of the templates). `mjml` is the mail package's optional peer behind the templates' `mjml` mails. `marmeon` runs the
 * module in production — `marmeon start`, the worker its mails go through, the scheduler that prunes its tokens — so
 * it is a dependency, never a dev dependency.
 */
export const NEEDED = [
  '@marmeon/auth',
  '@marmeon/cache',
  'marmeon',
  '@marmeon/core',
  '@marmeon/database',
  '@marmeon/http',
  '@marmeon/i18n',
  '@marmeon/mail',
  '@marmeon/queue',
  '@marmeon/react',
  '@marmeon/router',
  '@marmeon/scheduler',
  '@marmeon/session',
  '@marmeon/validation',
  'mjml',
  'react',
];

/** What only the module's tests import — reported as dev dependencies. */
export const NEEDED_FOR_TESTS = ['@marmeon/server', '@marmeon/testing', 'vitest'];

const isFramework = (name: string) => name === 'marmeon' || name.startsWith('@marmeon/');

/** The names for `pnpm add -E`: a framework package in the version of the app (they must all be one), anything else as it is. */
const exact = (names: readonly string[]) =>
  names.map((name) => (isFramework(name) ? `${name}@<version of your app>` : name)).join(' ');

/** The names for `marmeon add`, which takes a framework package short (`@marmeon/redis` as `redis`). */
const shortNames = (names: readonly string[]) =>
  names.map((name) => (name.startsWith('@marmeon/') ? name.slice('@marmeon/'.length) : name)).join(' ');

/**
 * Why `make:auth` may not write what the `escapesRoot` check lets through: a link to nothing at `modules` or the manifest, a link
 * inside the project at `modules/auth` or on the way to a module file it writes, or such a file that has other hard links or is no
 * regular file. The migrations have their own check.
 */
function refusedModuleWrite(root: string, source: string, target: string): string | undefined {
  const modules = join(root, 'modules');
  const toNothing = refusedWrite(root, [modules, join(root, STUB_MANIFEST)]);

  if (toNothing !== undefined) return toNothing;
  const templates = (readdirSync(source, { recursive: true }) as string[]).filter(
    (file) => file !== 'migrations' && !file.startsWith(`migrations${sep}`),
  );

  for (const path of [target, ...templates.map((file) => join(target, file))]) {
    const link = linkBelow(modules, path);

    if (link !== undefined)
      return `${relative(root, link).split(sep).join('/')} is a link, and make:auth would write through it. Replace the link with a real file or directory, then run marmeon make:auth again. Nothing was written.`;
  }

  return refusedOverwrite(
    root,
    templates.filter((file) => statSync(join(source, file)).isFile()).map((file) => join(target, file)),
  );
}

/**
 * `marmeon make:auth`: writes a complete auth module into the app — sign-in, registration, remember-me, password reset,
 * e-mail verification, password confirmation, API tokens, with views, mails, migrations and tests. The code belongs to the
 * app from then on; the mechanics stay in @marmeon/auth.
 */
export class MakeAuthCommand {
  static command = 'make:auth';
  static description = 'Create the auth module (sign-in, registration, reset, verification, API tokens) — yours to change';
  static usage = '[--adapter=react] [--force]';
  // The module is private by default; AUTH_PRIVATE_REGISTRATION=false turns it off at run time — no option for it.
  static options = { force: { type: 'boolean' }, adapter: { type: 'string' } } as const;

  async handle(input: CommandInput): Promise<number> {
    const adapter = typeof input.options.adapter === 'string' ? input.options.adapter : 'react';
    const source = join(STUBS, adapter, 'modules', 'auth');

    if (!/^[a-z]+$/.test(adapter) || !existsSync(source)) {
      throw new CommandArgumentsError(
        `There are no auth templates for the UI adapter "${adapter}". Known: ${readdirSync(STUBS)
          .filter((name) => name !== 'migrations')
          .join(', ')}.`,
      );
    }

    const target = join(input.root, 'modules', 'auth');

    if (existsSync(target) && input.options.force !== true) {
      input.output.error('modules/auth already exists. It is yours now — pass --force to overwrite it with the templates.');

      return 1;
    }

    if (!existsSync(join(input.root, 'config', 'app.ts'))) {
      input.output.error('The templates need config/app.ts exporting AppConfig (APP_NAME, APP_URL) — the app skeleton has one.');

      return 1;
    }

    // No write goes through a link out of the project (a cloned repository can carry one): every path the command writes is
    // checked before the first write.
    const written = [
      // The migrations are written exclusively (`wx`, which never follows a link); their directory is checked below.
      ...(readdirSync(source, { recursive: true }) as string[])
        .filter((file) => file !== 'migrations' && !file.startsWith(`migrations${sep}`))
        .map((file) => join(target, file)),
      join(input.root, 'bootstrap', 'client.tsx'),
      join(input.root, 'bootstrap', 'app.ts'),
      join(input.root, STUB_MANIFEST),
    ];

    for (const path of written) {
      const link = escapesRoot(input.root, path);

      if (link !== undefined) {
        input.output.error(
          `${link.split(sep).join('/')} leads out of the project, and make:auth would write through it. Replace the link with a real file or directory, then run marmeon make:auth again. Nothing was written.`,
        );

        return 1;
      }
    }

    const unwritable = refusedModuleWrite(input.root, source, target);

    if (unwritable !== undefined) {
      input.output.error(unwritable);

      return 1;
    }

    // Read before anything is written: a manifest of a newer Marmeon is not ours to overwrite, and then the module is not either.
    const manifest = readStubManifest(input.root);

    if (!manifest.ok) {
      input.output.error(manifest.error.message);

      return 1;
    }

    // A migration that ran never changes: --force writes the rest of the module again and only adds the migrations the app lacks.
    // Checked before the first write, so a refusal leaves the module as it was.
    const migrations = join(target, 'migrations');
    const entry = lstatSync(migrations, { throwIfNoEntry: false });

    if (entry !== undefined && !entry.isDirectory()) {
      input.output.error(
        'modules/auth/migrations is a link or a file, not a directory of the app. Replace it with the directory, then run marmeon make:auth --force again. Nothing was written.',
      );

      return 1;
    }

    const templates = join(source, 'migrations');
    // Planned before the first write too: a module the command cannot read may hold the migration that decides the plan.
    const planned = planMigrations(templates, migrations, input.root);

    if (!planned.ok) {
      input.output.error(planned.message);

      return 1;
    }

    cpSync(source, target, {
      recursive: true,
      force: true,
      filter: (path) => path !== templates && !path.startsWith(templates + sep),
    });
    const kept = copyMigrations(templates, migrations, planned);

    if (kept.raced.length > 0) {
      for (const file of kept.raced)
        input.output.error(`modules/auth/migrations/${file} appeared while the migrations were written and was not overwritten.`);
      input.output.error(
        'The rest of modules/auth was written again; marmeon-stubs.json was not updated. Run marmeon make:auth --force again.',
      );

      return 1;
    }

    input.output.success(`Created modules/auth (${countFiles(target)} files)`);
    for (const file of kept.odd)
      input.output.warn(`modules/auth/migrations/${file} is no regular file; it counts as the migration and was kept.`);
    for (const file of kept.differs) input.output.info(`modules/auth/migrations/${file} differs from the template and was kept.`);
    if (kept.kept > 0)
      input.output.line(
        `Kept ${kept.kept} migrations in modules/auth/migrations: a migration that ran never changes; a change of a kit table comes as a new migration.`,
      );
    // The migrations are append-only: a file of the framework never changes, a change comes as a new migration, so they are not recorded.
    // Listed from the templates, not from the target: with --force the app may hold files of its own next to them.
    const version = (JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string })
      .version;
    const copied = readdirSync(source, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => relative(source, join(entry.parentPath, entry.name)).split(sep).join('/'))
      .filter((file) => !file.startsWith('migrations/'))
      .sort();

    removeLeftovers(
      input.root,
      'auth',
      manifest.value?.sets[`@marmeon/auth:${adapter}/modules/auth`],
      copied.map((file) => `modules/auth/${file}`),
      input.output,
    );
    const recorded = recordStubSet(input.root, `@marmeon/auth:${adapter}/modules/auth`, {
      package: '@marmeon/auth',
      version,
      files: copied.map((file) => ({ path: `modules/auth/${file}`, stub: `stubs/${adapter}/modules/auth/${file}` })),
    });

    if (recorded.ok) input.output.success(`Recorded the module's files in ${STUB_MANIFEST} (version ${version})`);
    else input.output.warn(recorded.error.message);

    const registered = register(join(input.root, 'bootstrap', 'app.ts'));

    if (registered.status === 'added') input.output.success('Registered the module in bootstrap/app.ts');
    else if (registered.status === 'manual') {
      if (registered.reason) input.output.warn(`Not registered — ${registered.reason}`);
      input.output.line('Register the module in bootstrap/app.ts:');
      input.output.line("  import auth from '#modules/auth';");
      input.output.line('  modules: [auth, …]');
    }

    // Its look: a stylesheet of the app, imported by the client entry — in the built index.html, so a server-rendered
    // page is styled before its code loads; classes, never `style` attributes (a strict `style-src` blocks those).
    const styled = importStyles(join(input.root, 'bootstrap', 'client.tsx'));

    if (styled === 'added') input.output.success('Imported its styles (modules/auth/auth.css) in bootstrap/client.tsx');
    else if (styled === 'manual') input.output.line(`Import its styles in the app's client entry: ${AUTH_STYLES_IMPORT}`);

    const missing = missingDependencies(input.root);
    const runtime = missing.filter((name) => NEEDED.includes(name));
    const forTests = missing.filter((name) => NEEDED_FOR_TESTS.includes(name));
    // A dev dependency is gone after `pnpm install --prod` (a Docker image): what the module runs with belongs in `dependencies`.
    const lists = dependencyLists(input.root);
    const devOnly = NEEDED.filter((name) => name in (lists.devDependencies ?? {}) && !(name in (lists.dependencies ?? {})));
    // The module's routes and views into bootstrap/routes.ts — a fresh process, as this one booted without the module.
    const typed = runtime.length === 0 && registered.status !== 'manual' && (await input.spawn('route:types')) === 0;

    input.output.line();
    // `marmeon add` publishes the migrations of a package that has some, which boots the app: the manual command stays for an app that does not boot yet.
    const runtimeFramework = runtime.filter(isFramework);
    const runtimeOthers = runtime.filter((name) => !isFramework(name));

    // The other libraries first: `marmeon add` may boot the app, which needs them.
    if (runtimeOthers.length > 0) input.output.line(`Install its other libraries: pnpm add -E ${runtimeOthers.join(' ')}`);
    if (runtimeFramework.length > 0) {
      input.output.line(
        `Install what the module uses: marmeon add ${shortNames(runtimeFramework)} (if the app does not boot yet: pnpm add -E ${exact(runtimeFramework)})`,
      );
    }

    if (forTests.length > 0) input.output.line(`And what its tests use: pnpm add -E -D ${exact(forTests)}`);
    if (devOnly.length > 0)
      input.output.line(`Production needs these as dependencies, not dev dependencies: pnpm add -E ${exact(devOnly)}`);
    // The kit's mails are TSX views: the server compiles them with oxc-transform, `marmeon build` ahead of time. Not a framework package, so no exact version.
    if (!('oxc-transform' in installed(input.root)))
      input.output.line('And what compiles its mail views: pnpm add -D oxc-transform');
    if (!typed)
      input.output.line('Then: marmeon route:types — it writes the routes and views of the module into bootstrap/routes.ts.');
    input.output.line(
      'Then: marmeon migrate (with NODE_ENV=development — .env.example sets it — it writes the table types) — and set MAIL_* in .env (development writes mails to the log).',
    );
    input.output.line(
      'Its mails go through the queue, on its "mail" queue: a jobs table (`marmeon add queue` copies its migration; otherwise marmeon make:queue-table, once) and a worker (marmeon dev starts one; in production: marmeon queue:work, which takes every queue).',
    );
    input.output.line(
      'Expired tokens are pruned at night by the scheduler (marmeon dev starts it; in production: marmeon schedule:work or schedule:run from cron).',
    );
    input.output.line(
      'Accounts whose address was never confirmed stay until your app decides: marmeon auth:prune-unverified deletes them after AUTH_UNVERIFIED_DAYS — its line in modules/auth/schedule.ts is commented out.',
    );
    input.output.line(
      'Registration and the change of address are private: they never tell whether an address has an account (AUTH_PRIVATE_REGISTRATION=false makes them say "taken").',
    );
    input.output.line(`Tests: ${relative(input.root, join(target, 'auth.test.ts'))}`);
    // The lint preset and the devtools belong to the app, not to the module — named when the app has neither yet.
    if (!existsSync(join(input.root, '.oxlintrc.json'))) {
      input.output.line(
        "Lint: marmeon make:lint-config writes the app's preset (views import controllers only with import type).",
      );
    }

    if (!('@marmeon/devtools' in installed(input.root))) {
      input.output.line('Devtools for marmeon dev (requests, queries, jobs, mails at /_marmeon/devtools): marmeon add devtools');
    }

    // The Content-Security-Policy belongs to the app's middleware too — named when bootstrap/app.ts has none.
    const bootstrap = join(input.root, 'bootstrap', 'app.ts');

    if (existsSync(bootstrap) && !readFileSync(bootstrap, 'utf8').includes('contentSecurityPolicy(')) {
      input.output.line(
        "Content-Security-Policy: add contentSecurityPolicy() of @marmeon/http to the app's global middleware (a nonce per page).",
      );
    }

    return 0;
  }
}

/** The regular files below `directory`, counted without following a link: one to `../..` would walk the whole app. */
function countFiles(directory: string): number {
  let count = 0;

  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.isDirectory()) count += countFiles(join(directory, entry.name));
    else if (entry.isFile() && /\.\w+$/.test(entry.name)) count += 1;
  }

  return count;
}

/** The name of a migration without its timestamp and extension, so that the same name under a second timestamp
 * (a new migration to the migrator, which would run again) counts as present — the rule of package-migrations. */
const MIGRATION_FILE = /^\d{4}_\d{2}_\d{2}_\d{6}_([a-z][a-z0-9_]*)\.(?:ts|js|mts|mjs)$/;

/**
 * Kit migrations that a newer one replaces for new apps: the identity of the old one, then of the new one. An app that has the old
 * one or the new one anywhere is complete, and the old one is never written again.
 * @internal
 */
export const REPLACED_MIGRATIONS = new Map([['create_passkeys_table', 'create_passkeys_with_id_hash_table']]);

/**
 * Which of `identities` (for {@link REPLACED_MIGRATIONS}: the old or the new one) the `migrations` directory of some module of the app holds, under any timestamp and extension, and the paths
 * it could not read. Links are followed to list the names (as the migrator walks them); one that leads nowhere, and a file in place of
 * a directory, count as absent. Only the listing follows links: what is written keeps its guards.
 */
function presentAnywhere(root: string, identities: Iterable<string>): { found: Set<string>; unreadable: string[] } {
  const wanted = new Set(identities);
  const found = new Set<string>();
  const unreadable: string[] = [];
  const modules = join(root, 'modules');
  const read = (path: string, work: () => void): void => {
    try {
      work();
    } catch {
      unreadable.push(relative(root, path).split(sep).join('/'));
    }
  };

  read(modules, () => {
    if (statSync(modules, { throwIfNoEntry: false })?.isDirectory() !== true) return;
    for (const name of readdirSync(modules)) {
      const migrations = join(modules, name, 'migrations');

      read(migrations, () => {
        if (statSync(join(modules, name), { throwIfNoEntry: false })?.isDirectory() !== true) return;
        if (statSync(migrations, { throwIfNoEntry: false })?.isDirectory() !== true) return;
        for (const file of readdirSync(migrations)) {
          const identity = MIGRATION_FILE.exec(file)?.[1];

          if (identity !== undefined && wanted.has(identity)) found.add(identity);
        }
      });
    }
  });

  return { found, unreadable };
}

/**
 * Which template migrations to write and which to keep and compare. `present` holds the identities in `modules/auth/migrations`,
 * `elsewhere` those of the old or the new migrations of {@link REPLACED_MIGRATIONS} in any module. An old template is never written; a
 * new one is written only when the app has neither it nor the old one.
 * @internal
 */
export function planKitMigrations(
  templateFiles: readonly string[],
  present: ReadonlySet<string>,
  elsewhere: ReadonlySet<string>,
): { write: string[]; keep: string[] } {
  const replacing = new Map([...REPLACED_MIGRATIONS].map(([old, replacement]) => [replacement, old]));
  const write: string[] = [];
  const keep: string[] = [];

  for (const file of templateFiles) {
    const identity = MIGRATION_FILE.exec(file)?.[1];

    if (identity !== undefined && present.has(identity)) keep.push(file);
    else if (identity !== undefined && REPLACED_MIGRATIONS.has(identity)) continue;
    else if (
      identity !== undefined &&
      replacing.has(identity) &&
      (elsewhere.has(identity) || elsewhere.has(replacing.get(identity) ?? ''))
    )
      continue;
    else write.push(file);
  }

  return { write, keep };
}

type MigrationPlan = { ok: true; write: string[]; keep: string[]; present: Map<string, string> } | { ok: false; message: string };

/** The plan of {@link copyMigrations}: what `modules/auth/migrations` holds, what the other modules hold of the replaced migrations, and what follows. */
function planMigrations(templates: string, target: string, root: string): MigrationPlan {
  const present = new Map<string, string>();

  for (const file of existsSync(target) ? readdirSync(target) : []) {
    const identity = MIGRATION_FILE.exec(file)?.[1];

    if (identity !== undefined) present.set(identity, file);
  }

  const elsewhere = presentAnywhere(root, [...REPLACED_MIGRATIONS.entries()].flat());
  // A path that cannot be read matters only while it could still change the plan: when the app has a replaced migration, or its replacement, in a place we can read, it cannot.
  const undecided = [...REPLACED_MIGRATIONS].some(
    ([old, replacement]) =>
      !present.has(old) && !present.has(replacement) && !elsewhere.found.has(old) && !elsewhere.found.has(replacement),
  );

  if (undecided && elsewhere.unreadable.length > 0) {
    return {
      ok: false,
      message: `${elsewhere.unreadable.join(', ')} cannot be read, so make:auth cannot tell whether the app has the migration create_passkeys_table or create_passkeys_with_id_hash_table. Fix or remove it, then run marmeon make:auth --force again. Nothing was written.`,
    };
  }

  const plan = planKitMigrations(readdirSync(templates).sort(), new Set(present.keys()), elsewhere.found);

  return { ok: true, ...plan, present };
}

/**
 * Writes the migrations of the templates the app lacks and leaves every other file as it is. A migration counts as present when
 * the app has a file of the same name apart from timestamp and extension; `differs` lists the kept files whose content is not the template's.
 * {@link planKitMigrations} decides which templates are written.
 */
function copyMigrations(
  templates: string,
  target: string,
  plan: Extract<MigrationPlan, { ok: true }>,
): { kept: number; differs: string[]; odd: string[]; raced: string[] } {
  const { present } = plan;

  mkdirSync(target, { recursive: true });
  let kept = 0;
  const differs: string[] = [];
  const odd: string[] = [];
  const raced: string[] = [];

  for (const file of plan.write) {
    try {
      writeFileSync(join(target, file), readFileSync(join(templates, file)), { flag: 'wx' });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      raced.push(file);
    }
  }

  for (const file of plan.keep) {
    const existing = present.get(MIGRATION_FILE.exec(file)![1]!)!;

    kept++;
    // A link or a directory is never read: it stands for the migration, and the app looks at it.
    if (!lstatSync(join(target, existing)).isFile()) odd.push(existing);
    else if (stubHash(readFileSync(join(target, existing))) !== stubHash(readFileSync(join(templates, file))))
      differs.push(existing);
  }

  return { kept, differs, odd, raced };
}

/** The client entry's import of the module's stylesheet. */
export const AUTH_STYLES_IMPORT = "import '../modules/auth/auth.css';";

/**
 * Adds the import of `modules/auth/auth.css` after the client entry's last import — or says it cannot. The entry may be a link inside the
 * project, so it is opened once and checked, read and written on that descriptor: what was checked is what is written.
 */
function importStyles(file: string): 'added' | 'present' | 'manual' {
  let fd: number;

  try {
    fd = openSync(file, constants.O_RDWR | (constants.O_NONBLOCK ?? 0));
  } catch {
    return 'manual'; // missing, a directory, not writable: the command prints the line to add
  }

  try {
    const entry = fstatSync(fd);

    // Reading a FIFO or a device would hang.
    if (!entry.isFile()) return 'manual';
    const source = readFileSync(fd, 'utf8');

    if (source.includes('modules/auth/auth.css')) return 'present';
    // A hard link shares its content, with a package manager's store for one: writing would change the other names too.
    if (entry.nlink > 1) return 'manual';
    // oxlint-disable-next-line regexp/no-super-linear-backtracking -- the text is the app's source that the generator edits
    const lastImport = [...source.matchAll(/^import .*;.*$/gm)].at(-1);

    if (!lastImport) return 'manual';
    const at = lastImport.index + lastImport[0].length;
    const edited = Buffer.from(
      `${source.slice(0, at)}\n${AUTH_STYLES_IMPORT} // the auth module's look (make:auth)${source.slice(at)}`,
    );

    // From the start, and longer than before: nothing of the old text is left behind it.
    for (let done = 0; done < edited.length;) done += writeSync(fd, edited, done, edited.length - done, done);

    return 'added';
  } finally {
    closeSync(fd);
  }
}

/** Adds `auth` to the front of `modules` of the application definition — or says why it cannot. */
function register(file: string): { status: 'added' | 'present' } | { status: 'manual'; reason?: string } {
  if (!existsSync(file)) return { status: 'manual' };
  const edited = editDefinitionFile(
    file,
    {
      define: { name: 'defineApplication', from: '@marmeon/core' },
      key: 'modules',
      add: { element: (names) => names.auth!, position: 'first' },
      imports: [{ name: 'auth', from: '#modules/auth', kind: 'default' }],
    },
    'bootstrap/app.ts',
  );

  if (edited.status !== 'manual') return { status: edited.status };
  // A list the editor cannot read may still be the app's own, with auth imported by hand: that is registered.
  const binding = [...importedBindings(readFileSync(file, 'utf8'), 'bootstrap/app.ts').values()].find(
    (candidate) => candidate.from === '#modules/auth' && candidate.imported === 'default' && !candidate.typeOnly,
  );

  return binding ? { status: 'present' } : { status: 'manual', reason: edited.reason };
}

function missingDependencies(root: string): string[] {
  if (!existsSync(join(root, 'package.json'))) return [...NEEDED, ...NEEDED_FOR_TESTS];
  const have = installed(root);

  return [...NEEDED, ...NEEDED_FOR_TESTS].filter((name) => !(name in have));
}

/** The app's dependencies and dev dependencies (none without a package.json). */
function installed(root: string): Record<string, string> {
  const pkg = dependencyLists(root);

  return { ...pkg.dependencies, ...pkg.devDependencies };
}

function dependencyLists(root: string): { dependencies?: Record<string, string>; devDependencies?: Record<string, string> } {
  const file = join(root, 'package.json');

  if (!existsSync(file)) return {};

  return JSON.parse(packageJsonText(readFileSync(file))) as {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  };
}
