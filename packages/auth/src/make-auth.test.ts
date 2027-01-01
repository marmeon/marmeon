import {
  copyFileSync,
  cpSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readStubManifest, recordStubSet, stubHash } from '@marmeon/core/internal';
import { Router } from '@marmeon/router';
import { formatAccessProblems } from '@marmeon/router/internal';
import { describe, expect, it } from 'vitest';
import { projectApp } from '@marmeon/database/internal';
import { AUTH_STYLES_IMPORT, MakeAuthCommand, NEEDED, NEEDED_FOR_TESTS, planKitMigrations, STUBS } from './make-auth.ts';
import { tree } from '../../../scripts/test/link-refusal.js';
import { tempDir } from '../../../scripts/test/temp-dir.js';

const repo = fileURLToPath(new URL('../../../', import.meta.url));
const blank = join(repo, 'apps', 'blank-app');

/** A copy of the blank app (its installed packages linked in), outside the workspace. */
function blankApp(): string {
  const dir = tempDir('marmeon-make-auth-');

  cpSync(blank, dir, {
    recursive: true,
    filter: (source) =>
      !/[/\\](node_modules|\.marmeon|storage|dist)([/\\]|$)/.test(source.slice(blank.length)) && !source.endsWith('.env'),
  });
  symlinkSync(join(blank, 'node_modules'), join(dir, 'node_modules'), 'dir');
  mkdirSync(join(dir, 'storage'), { recursive: true });
  // Outside the workspace: the shared compiler settings and Node's types by absolute path.
  const tsconfig = JSON.parse(readFileSync(join(dir, 'tsconfig.json'), 'utf8')) as {
    extends: string;
    compilerOptions: Record<string, unknown>;
  };

  tsconfig.extends = join(repo, 'tsconfig.base.json');
  tsconfig.compilerOptions.typeRoots = [join(repo, 'node_modules/@types'), join(dir, 'node_modules')];
  writeFileSync(join(dir, 'tsconfig.json'), JSON.stringify(tsconfig, null, 2));
  writeFileSync(
    join(dir, '.env'),
    readFileSync(join(blank, '.env.test'), 'utf8').replace('DB_DATABASE=:memory:', 'DB_DATABASE=storage/database.sqlite'),
  );

  return dir;
}

function fakeInput(root: string, options: Record<string, unknown> = {}) {
  const lines: string[] = [];
  const spawned: string[][] = [];
  const output = {
    success: (line: string) => lines.push(`✓ ${line}`),
    info: (line: string) => lines.push(`i ${line}`),
    warn: (line: string) => lines.push(`! ${line}`),
    error: (line: string) => lines.push(`✗ ${line}`),
    line: (line = '') => lines.push(line),
  };
  const spawn = async (...args: string[]) => (spawned.push(args), 0);

  return { input: { root, args: [], options, output, spawn } as never, lines, spawned };
}

/** Every file below `directory`, as relative path and content. */
function snapshot(directory: string): Record<string, string> {
  return Object.fromEntries(
    readdirSync(directory, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => {
        const path = join(entry.parentPath, entry.name);

        return [relative(directory, path), readFileSync(path, 'utf8')];
      }),
  );
}

describe('make:auth', () => {
  it('writes the module, registers it, generates its route types, and reports what the app still needs', async () => {
    const root = blankApp();
    const { input, lines, spawned } = fakeInput(root);

    expect(await new MakeAuthCommand().handle(input)).toBe(0);
    // In a fresh process: this one booted without the module.
    expect(spawned).toEqual([['route:types']]);
    expect(existsSync(join(root, 'modules/auth/controllers/LoginController.ts'))).toBe(true);
    expect(existsSync(join(root, 'modules/auth/migrations/0001_01_01_000000_create_users_table.ts'))).toBe(true);
    // Two-factor authentication: the pages, and the tables of its factor and recovery codes (the rest of the framework is bound in the provider).
    expect(existsSync(join(root, 'modules/auth/views/TwoFactorChallenge.tsx'))).toBe(true);
    expect(readFileSync(join(root, 'modules/auth/migrations/0001_01_01_000004_create_two_factor_tables.ts'), 'utf8')).toContain(
      "foreignId('user_id').constrained().cascadeOnDelete()",
    );
    // auth:reset-two-factor comes with the package, not with the module.
    expect(existsSync(join(root, 'modules/auth/commands/ResetTwoFactorCommand.ts'))).toBe(false);
    // Passkeys: the page (the browser code comes from the package), and the table (a foreign key that cascades, and the mark of a suspended passkey).
    expect(existsSync(join(root, 'modules/auth/views/Passkeys.tsx'))).toBe(true);
    expect(existsSync(join(root, 'modules/auth/passkeys.ts'))).toBe(false);
    const passkeyTable = readFileSync(
      join(root, 'modules/auth/migrations/0001_01_01_000009_create_passkeys_with_id_hash_table.ts'),
      'utf8',
    );

    expect(passkeyTable).toContain("foreignId('user_id').constrained().cascadeOnDelete()");
    expect(passkeyTable).toContain('suspended_at');
    expect(passkeyTable).toContain("table.string('credential_id_hash', 64).unique();");
    expect(readFileSync(join(root, 'modules/auth/AuthServiceProvider.ts'), 'utf8')).toContain(
      'combineFactors(c.make(TwoFactorStore), c.make(PasskeyStore))',
    );
    // The sign-ins list: opt-in by the binding of its store, the table of it, and the route that ends one.
    expect(readFileSync(join(root, 'modules/auth/AuthServiceProvider.ts'), 'utf8')).not.toContain('SignInStore');
    expect(readFileSync(join(root, 'modules/auth/migrations/0001_01_01_000006_create_sign_ins_table.ts'), 'utf8')).toContain(
      "foreignId('user_id').constrained().cascadeOnDelete()",
    );
    expect(existsSync(join(root, 'modules/auth/controllers/EndSignInController.ts'))).toBe(true);
    const app = readFileSync(join(root, 'bootstrap/app.ts'), 'utf8');

    expect(app).toContain("import auth from '#modules/auth';");
    expect(app).toMatch(/modules: \[auth, system\]/);
    expect(app).not.toContain('A new app: only');
    expect(lines[0]).toMatch(/^✓ Created modules\/auth \(\d+ files\)$/);
    expect(lines).toContain('✓ Registered the module in bootstrap/app.ts');
    // Its look: a stylesheet the client entry imports — once, after the framework's.
    const client = readFileSync(join(root, 'bootstrap/client.tsx'), 'utf8');

    expect(client.match(/modules\/auth\/auth\.css/g)).toHaveLength(1);
    expect(client.indexOf(AUTH_STYLES_IMPORT)).toBeGreaterThan(client.indexOf("import '@marmeon/react/styles.css';"));
    expect(lines).toContain('✓ Imported its styles (modules/auth/auth.css) in bootstrap/client.tsx');
    // The blank app has its lint preset, the devtools and a Content-Security-Policy: none is named.
    expect(
      lines.filter(
        (line) => line.startsWith('Lint:') || line.startsWith('Devtools') || line.startsWith('Content-Security-Policy'),
      ),
    ).toEqual([]);
    // The auth mails' queue, and the worker production needs for it.
    expect(lines).toContain(
      'Its mails go through the queue, on its "mail" queue: a jobs table (`marmeon add queue` copies its migration; otherwise marmeon make:queue-table, once) and a worker (marmeon dev starts one; in production: marmeon queue:work, which takes every queue).',
    );
    expect(lines).toContain(
      'Accounts whose address was never confirmed stay until your app decides: marmeon auth:prune-unverified deletes them after AUTH_UNVERIFIED_DAYS — its line in modules/auth/schedule.ts is commented out.',
    );
  });

  it('writes no check that always says yes: a controller types its context, and the routes decide', async () => {
    const root = blankApp();

    expect(await new MakeAuthCommand().handle(fakeInput(root).input)).toBe(0);
    const written = (directory: string): string[] =>
      readdirSync(directory, { withFileTypes: true }).flatMap((entry) =>
        entry.isDirectory() ? written(join(directory, entry.name)) : [join(directory, entry.name)],
      );

    for (const file of written(join(root, 'modules/auth')).filter((path) => /\.tsx?$/.test(path))) {
      expect(readFileSync(file, 'utf8'), file).not.toMatch(/\) => true\b/);
    }

    const routes = readFileSync(join(root, 'modules/auth/routes.ts'), 'utf8');

    expect(routes).toContain('const guests = Route.middleware(guest({ homeRoute: HOME })).authorize(everyone);');
    expect(routes).toContain('const account = Route.middleware(authenticate()).authorize(everyone);');
    expect(readFileSync(join(root, 'modules/auth/controllers/RenamePasskeyController.ts'), 'utf8')).toContain(
      'ContextOf<typeof RenamePasskeyRequest> & Authenticated',
    );
    // Every route of the generated module, the API one included, says who may call it.
    const router = new Router();

    for (const file of ['routes.ts', 'api-routes.ts']) {
      const loaded = (await import(pathToFileURL(join(root, 'modules/auth', file)).href)) as {
        default: Parameters<Router['load']>[0];
      };

      router.load(loaded.default);
    }

    expect(router.accessProblems().length, formatAccessProblems(router.accessProblems())).toBe(0);
  }, 30_000); // imports the generated route files, and with them the framework packages they use, for the first time

  it('registers in the real modules list — a commented-out one before the call is left alone', async () => {
    const root = blankApp();
    const bootstrap = join(root, 'bootstrap/app.ts');
    const source = readFileSync(bootstrap, 'utf8');

    writeFileSync(
      bootstrap,
      source.replace('export default defineApplication', '// modules: [legacy]\nexport default defineApplication'),
    );
    const { input, lines } = fakeInput(root);

    expect(await new MakeAuthCommand().handle(input)).toBe(0);
    const app = readFileSync(bootstrap, 'utf8');

    expect(app).toContain('// modules: [legacy]\n');
    expect(app).toMatch(/modules: \[auth, system\]/);
    expect(lines).toContain('✓ Registered the module in bootstrap/app.ts');
  });

  it('leaves bootstrap/app.ts as it is when the modules list is not written out there, and says what to add', async () => {
    const root = blankApp();
    const bootstrap = join(root, 'bootstrap/app.ts');
    const source = readFileSync(bootstrap, 'utf8').replace('modules: [system]', 'modules: appModules');

    writeFileSync(bootstrap, source);
    const { input, lines } = fakeInput(root);

    expect(await new MakeAuthCommand().handle(input)).toBe(0);
    expect(readFileSync(bootstrap, 'utf8')).toBe(source);
    expect(lines.some((line) => line.startsWith('! Not registered — '))).toBe(true);
    expect(lines).toContain('Register the module in bootstrap/app.ts:');
    expect(lines).toContain("  import auth from '#modules/auth';");
  });

  it('prints the registration when the module is imported but the modules list does not hold it', async () => {
    const root = blankApp();
    const bootstrap = join(root, 'bootstrap/app.ts');
    const source = readFileSync(bootstrap, 'utf8')
      .replace('modules: [system]', 'modules: appModules')
      .replace(
        "import system from '#modules/system';",
        "import system from '#modules/system';\nimport auth from '#modules/auth';",
      );

    writeFileSync(bootstrap, source);
    const { input, lines, spawned } = fakeInput(root);

    expect(await new MakeAuthCommand().handle(input)).toBe(0);
    expect(readFileSync(bootstrap, 'utf8')).toBe(source);
    expect(lines.some((line) => line.startsWith('! Not registered — '))).toBe(true);
    expect(lines).toContain('Register the module in bootstrap/app.ts:');
    expect(lines).toContain('Then: marmeon route:types — it writes the routes and views of the module into bootstrap/routes.ts.');
    expect(spawned).toEqual([]);
  });

  it.each(['auth', 'login'])(
    'answers present, and prints no registration, when the modules list holds the module as %s',
    async (name) => {
      const root = blankApp();
      const bootstrap = join(root, 'bootstrap/app.ts');
      const source = readFileSync(bootstrap, 'utf8')
        .replace('modules: [system]', `modules: [system, ${name}]`)
        .replace(
          "import system from '#modules/system';",
          `import system from '#modules/system';\nimport ${name} from '#modules/auth';`,
        );

      writeFileSync(bootstrap, source);
      const { input, lines, spawned } = fakeInput(root);

      expect(await new MakeAuthCommand().handle(input)).toBe(0);
      expect(readFileSync(bootstrap, 'utf8')).toBe(source);
      expect(lines.filter((line) => line.includes('Not registered') || line.includes('Register the module'))).toEqual([]);
      expect(spawned).toEqual([['route:types']]);
    },
  );

  it('prints no registration on a second run with --force', async () => {
    const root = blankApp();

    expect(await new MakeAuthCommand().handle(fakeInput(root).input)).toBe(0);
    const { input, lines, spawned } = fakeInput(root, { force: true });

    expect(await new MakeAuthCommand().handle(input)).toBe(0);
    expect(lines.filter((line) => line.includes('Not registered') || line.includes('Register the module'))).toEqual([]);
    expect(spawned).toEqual([['route:types']]);
  });

  it('names the lint preset, the devtools and the CSP only while the app has none of them (they belong to the app)', async () => {
    const root = blankApp();

    rmSync(join(root, '.oxlintrc.json'));
    const bootstrap = join(root, 'bootstrap/app.ts');

    writeFileSync(bootstrap, readFileSync(bootstrap, 'utf8').replace(', contentSecurityPolicy()', ''));
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { devDependencies: Record<string, string> };

    delete pkg.devDependencies['@marmeon/devtools'];
    writeFileSync(join(root, 'package.json'), JSON.stringify(pkg, null, 2));
    const without = fakeInput(root);

    expect(await new MakeAuthCommand().handle(without.input)).toBe(0);
    expect(without.lines).toContain(
      "Lint: marmeon make:lint-config writes the app's preset (views import controllers only with import type).",
    );
    expect(without.lines).toContain(
      'Devtools for marmeon dev (requests, queries, jobs, mails at /_marmeon/devtools): marmeon add devtools',
    );
    expect(without.lines).toContain(
      "Content-Security-Policy: add contentSecurityPolicy() of @marmeon/http to the app's global middleware (a nonce per page).",
    );
    writeFileSync(join(root, '.oxlintrc.json'), '{}\n');
    pkg.devDependencies['@marmeon/devtools'] = 'workspace:*';
    writeFileSync(join(root, 'package.json'), JSON.stringify(pkg, null, 2));
    const both = fakeInput(root, { force: true });

    expect(await new MakeAuthCommand().handle(both.input)).toBe(0);
    expect(both.lines.filter((line) => line.startsWith('Lint:') || line.startsWith('Devtools'))).toEqual([]);
  });

  it('refuses to overwrite an existing module unless forced — the module belongs to the app', async () => {
    const root = blankApp();

    await new MakeAuthCommand().handle(fakeInput(root).input);
    writeFileSync(join(root, 'modules/auth/routes.ts'), '// changed by the app\n');
    const { input, lines } = fakeInput(root);

    expect(await new MakeAuthCommand().handle(input)).toBe(1);
    expect(lines).toEqual(['✗ modules/auth already exists. It is yours now — pass --force to overwrite it with the templates.']);
    expect(readFileSync(join(root, 'modules/auth/routes.ts'), 'utf8')).toBe('// changed by the app\n');
    expect(await new MakeAuthCommand().handle(fakeInput(root, { force: true }).input)).toBe(0);
    expect(readFileSync(join(root, 'bootstrap/app.ts'), 'utf8').match(/#modules\/auth/g)).toHaveLength(1); // registered once
    expect(readFileSync(join(root, 'bootstrap/client.tsx'), 'utf8').match(/modules\/auth\/auth\.css/g)).toHaveLength(1); // its styles too
  });

  describe('--force and the migrations', () => {
    const users = 'modules/auth/migrations/0001_01_01_000000_create_users_table.ts';
    const REFUSED =
      '✗ modules/auth/migrations is a link or a file, not a directory of the app. Replace it with the directory, then run marmeon make:auth --force again. Nothing was written.';
    const advice = 'a migration that ran never changes; a change of a kit table comes as a new migration.';

    it('leaves a migration of the app byte for byte and says so when it differs from the template', async () => {
      const root = blankApp();

      await new MakeAuthCommand().handle(fakeInput(root).input);
      writeFileSync(join(root, users), '// changed by the app\n');
      const { input, lines } = fakeInput(root, { force: true });

      expect(await new MakeAuthCommand().handle(input)).toBe(0);
      expect(readFileSync(join(root, users), 'utf8')).toBe('// changed by the app\n');
      expect(lines).toContain(
        'i modules/auth/migrations/0001_01_01_000000_create_users_table.ts differs from the template and was kept.',
      );
      expect(lines).toContain(`Kept 8 migrations in modules/auth/migrations: ${advice}`);
    });

    it('writes a migration of the kit the app lacks', async () => {
      const root = blankApp();

      await new MakeAuthCommand().handle(fakeInput(root).input);
      const missing = 'modules/auth/migrations/0001_01_01_000007_create_email_changes_table.ts';

      rmSync(join(root, missing));
      const { input, lines } = fakeInput(root, { force: true });

      expect(await new MakeAuthCommand().handle(input)).toBe(0);
      expect(readFileSync(join(root, missing), 'utf8')).toBe(readFileSync(join(STUBS, 'react', missing), 'utf8'));
      expect(lines).toContain(`Kept 7 migrations in modules/auth/migrations: ${advice}`);
    });

    it('keeps a migration under another timestamp or extension and writes no duplicate of it', async () => {
      const root = blankApp();

      await new MakeAuthCommand().handle(fakeInput(root).input);
      const dir = join(root, 'modules/auth/migrations');

      renameSync(join(dir, '0001_01_01_000000_create_users_table.ts'), join(dir, '2026_02_03_040506_create_users_table.ts'));
      renameSync(
        join(dir, '0001_01_01_000002_create_password_reset_tokens_table.ts'),
        join(dir, '0001_01_01_000002_create_password_reset_tokens_table.js'),
      );
      await new MakeAuthCommand().handle(fakeInput(root, { force: true }).input);
      expect(readdirSync(dir).filter((file) => file.includes('create_users_table'))).toEqual([
        '2026_02_03_040506_create_users_table.ts',
      ]);
      expect(readdirSync(dir).filter((file) => file.includes('create_password_reset_tokens_table'))).toEqual([
        '0001_01_01_000002_create_password_reset_tokens_table.js',
      ]);
    });

    it('does not touch a migration of its own that the app added', async () => {
      const root = blankApp();

      await new MakeAuthCommand().handle(fakeInput(root).input);
      const own = join(root, 'modules/auth/migrations/2026_03_01_000000_add_nickname_to_users.ts');

      writeFileSync(own, "// the app's own\n");
      await new MakeAuthCommand().handle(fakeInput(root, { force: true }).input);
      expect(readFileSync(own, 'utf8')).toBe("// the app's own\n");
    });

    it('still overwrites the other files of the module', async () => {
      const root = blankApp();

      await new MakeAuthCommand().handle(fakeInput(root).input);
      writeFileSync(join(root, 'modules/auth/routes.ts'), '// changed by the app\n');
      await new MakeAuthCommand().handle(fakeInput(root, { force: true }).input);
      expect(readFileSync(join(root, 'modules/auth/routes.ts'), 'utf8')).toBe(
        readFileSync(join(STUBS, 'react/modules/auth/routes.ts'), 'utf8'),
      );
    });

    it('refuses a dangling link or a plain file as modules/auth/migrations and writes nothing', async () => {
      for (const make of [
        (dir: string) => symlinkSync(join(dir, 'gone'), dir + '.link'),
        (dir: string) => writeFileSync(dir + '.link', 'x'),
      ]) {
        const root = blankApp();

        await new MakeAuthCommand().handle(fakeInput(root).input);
        const dir = join(root, 'modules/auth/migrations');

        rmSync(dir, { recursive: true });
        make(dir);
        renameSync(dir + '.link', dir);
        writeFileSync(join(root, 'modules/auth/routes.ts'), '// changed by the app\n');
        const before = snapshot(join(root, 'modules/auth'));
        const { input, lines } = fakeInput(root, { force: true });

        expect(await new MakeAuthCommand().handle(input)).toBe(1);
        expect(lines).toEqual([REFUSED]);
        expect(snapshot(join(root, 'modules/auth'))).toEqual(before);
      }
    });

    it('keeps a dead link or a directory that has the identity of a kit migration, without reading it', async () => {
      const root = blankApp();

      await new MakeAuthCommand().handle(fakeInput(root).input);
      const dir = join(root, 'modules/auth/migrations');

      rmSync(join(dir, '0001_01_01_000000_create_users_table.ts'));
      symlinkSync(join(dir, 'gone'), join(dir, '0001_01_01_000000_create_users_table.ts'));
      rmSync(join(dir, '0001_01_01_000002_create_password_reset_tokens_table.ts'));
      mkdirSync(join(dir, '0001_01_01_000002_create_password_reset_tokens_table.ts'));
      const { input, lines } = fakeInput(root, { force: true });

      expect(await new MakeAuthCommand().handle(input)).toBe(0);
      expect(lines).toContain(
        '! modules/auth/migrations/0001_01_01_000000_create_users_table.ts is no regular file; it counts as the migration and was kept.',
      );
      expect(lines).toContain(
        '! modules/auth/migrations/0001_01_01_000002_create_password_reset_tokens_table.ts is no regular file; it counts as the migration and was kept.',
      );
      expect(readdirSync(dir)).toHaveLength(8);
    });

    it('writes nothing when modules/auth/migrations is no real directory', async () => {
      const root = blankApp();

      await new MakeAuthCommand().handle(fakeInput(root).input);
      const outside = tempDir('marmeon-make-auth-outside-');
      const dir = join(root, 'modules/auth/migrations');

      rmSync(dir, { recursive: true });
      symlinkSync(outside, dir, 'dir');
      writeFileSync(join(root, 'modules/auth/routes.ts'), '// changed by the app\n');
      const before = snapshot(join(root, 'modules/auth'));
      const { input, lines } = fakeInput(root, { force: true });

      expect(await new MakeAuthCommand().handle(input)).toBe(1);
      expect(lines).toEqual([REFUSED]);
      expect(snapshot(join(root, 'modules/auth'))).toEqual(before);
      expect(readdirSync(outside)).toEqual([]);
    });

    it.each([
      'modules',
      'modules/auth/controllers',
      'bootstrap',
      'bootstrap/client.tsx',
      'bootstrap/app.ts',
      'marmeon-stubs.json',
    ])('refuses to write through the link %s out of the project, names it, and writes nothing', async (place) => {
      const root = blankApp();

      if (place !== 'modules') await new MakeAuthCommand().handle(fakeInput(root).input);
      const outside = tempDir('marmeon-make-auth-outside-');

      writeFileSync(join(outside, 'kept.txt'), 'untouched');
      const link = join(root, place);

      rmSync(link, { recursive: true, force: true });
      const isFile = /\.\w+$/.test(place);

      symlinkSync(isFile ? join(outside, 'kept.txt') : outside, link);
      if (place !== 'modules') writeFileSync(join(root, 'modules/auth/routes.ts'), '// changed by the app\n');
      const before = place === 'modules' ? {} : snapshot(join(root, 'modules/auth'));
      const { input, lines } = fakeInput(root, { force: true });

      expect(await new MakeAuthCommand().handle(input)).toBe(1);
      expect(lines).toEqual([
        `✗ ${place} leads out of the project, and make:auth would write through it. Replace the link with a real file or directory, then run marmeon make:auth again. Nothing was written.`,
      ]);
      expect(readdirSync(outside).sort()).toEqual(['kept.txt']);
      expect(readFileSync(join(outside, 'kept.txt'), 'utf8')).toBe('untouched');
      if (place !== 'modules') expect(snapshot(join(root, 'modules/auth'))).toEqual(before);
    });
  });

  describe('a link inside the project, or a hard link in the module', () => {
    const through = (path: string) =>
      `✗ ${path} is a link, and make:auth would write through it. Replace the link with a real file or directory, then run marmeon make:auth again. Nothing was written.`;
    const link = (root: string, aim: string, path: string) => {
      mkdirSync(join(root, path, '..'), { recursive: true });
      rmSync(join(root, path), { recursive: true, force: true });
      symlinkSync(aim, join(root, path));
    };
    const folder = (root: string, path: string) => {
      mkdirSync(join(root, 'modules/elsewhere'), { recursive: true });
      link(root, join(root, 'modules/elsewhere'), path);
    };
    // The real file or folder moves aside, and its place links to it.
    const movedAside = (root: string, path: string, aside = `linked/${path}`) => {
      mkdirSync(join(root, aside, '..'), { recursive: true });
      renameSync(join(root, path), join(root, aside));
      symlinkSync(join(root, aside), join(root, path));
    };
    const cases: [string, (root: string, outside: string) => void, string, { force?: boolean }][] = [
      ['modules/auth as a link', (root) => folder(root, 'modules/auth'), through('modules/auth'), { force: true }],
      [
        'a directory of the module as a link',
        (root) => folder(root, 'modules/auth/controllers'),
        through('modules/auth/controllers'),
        { force: true },
      ],
      [
        'a module file as a link to another file',
        (root) => link(root, join(root, 'README.md'), 'modules/auth/routes.ts'),
        through('modules/auth/routes.ts'),
        { force: true },
      ],
      [
        'a module file as a link to nothing',
        (root) => link(root, join(root, 'gone'), 'modules/auth/routes.ts'),
        through('modules/auth/routes.ts'),
        { force: true },
      ],
      [
        'a module file with a hard link',
        (root, outside) => {
          mkdirSync(join(root, 'modules/auth'));
          linkSync(join(outside, 'kept.txt'), join(root, 'modules/auth/routes.ts'));
        },
        '✗ modules/auth/routes.ts is a link, a hard link or no regular file, and --force would write through it. Remove it, then run the command again. Nothing was written.',
        { force: true },
      ],
      ['modules as a link to nothing', (root) => link(root, join(root, 'gone'), 'modules'), through('modules'), {}],
      [
        'marmeon-stubs.json as a link to nothing',
        (root) => link(root, join(root, 'gone.json'), 'marmeon-stubs.json'),
        through('marmeon-stubs.json'),
        {},
      ],
      ['modules as a link to a folder of the project', (root) => movedAside(root, 'modules'), through('modules'), {}],
      ['bootstrap as a link to a folder of the project', (root) => movedAside(root, 'bootstrap'), through('bootstrap'), {}],
      [
        'bootstrap/app.ts as a link to a file of the project',
        (root) => movedAside(root, 'bootstrap/app.ts'),
        through('bootstrap/app.ts'),
        {},
      ],
      [
        'bootstrap/routes.ts as a link to a file of the project',
        (root) => movedAside(root, 'bootstrap/routes.ts'),
        through('bootstrap/routes.ts'),
        {},
      ],
      [
        'a directory of the module as a link to itself',
        (root) => link(root, join(root, 'modules/auth/controllers'), 'modules/auth/controllers'),
        through('modules/auth/controllers'),
        { force: true },
      ],
      [
        'modules/auth/migrations as a link to a folder of the project',
        (root) => folder(root, 'modules/auth/migrations'),
        '✗ modules/auth/migrations is a link or a file, not a directory of the app. Replace it with the directory, then run marmeon make:auth --force again. Nothing was written.',
        { force: true },
      ],
      [
        "the client entry as a link to a package's file with one name",
        (root) => movedAside(root, 'bootstrap/client.tsx', 'vendor/pkg/client.tsx'),
        through('bootstrap/client.tsx'),
        {},
      ],
      [
        'the client entry as a link to nothing',
        (root) => link(root, join(root, 'gone.tsx'), 'bootstrap/client.tsx'),
        through('bootstrap/client.tsx'),
        {},
      ],
      [
        'marmeon-stubs.json as a link to a manifest of the project',
        (root) => {
          recordStubSet(root, '@marmeon/other:react/modules/other', { package: '@marmeon/other', version: '1.0.0', files: [] });
          movedAside(root, 'marmeon-stubs.json');
        },
        through('marmeon-stubs.json'),
        {},
      ],
    ];

    it.each(cases)('refuses %s, and writes nothing', async (_name, prepare, message, options) => {
      const root = blankApp();
      const outside = tempDir('marmeon-make-auth-outside-');

      writeFileSync(join(outside, 'kept.txt'), 'untouched');
      prepare(root, outside);
      const before = [tree(root), tree(outside)];
      const { input, lines, spawned } = fakeInput(root, options);

      expect(await new MakeAuthCommand().handle(input)).toBe(1);
      expect(lines).toEqual([message]);
      expect([tree(root), tree(outside)]).toEqual(before);
      expect(spawned).toEqual([]);
    });
  });

  it('leaves a client entry that is a hard link, and prints the import line', async () => {
    const root = blankApp();
    const shared = join(tempDir('marmeon-make-auth-outside-'), 'shared.js');

    copyFileSync(join(root, 'bootstrap/client.tsx'), shared);
    rmSync(join(root, 'bootstrap/client.tsx'));
    linkSync(shared, join(root, 'bootstrap/client.tsx'));
    const before = readFileSync(shared, 'utf8');
    const { input, lines } = fakeInput(root);

    expect(await new MakeAuthCommand().handle(input)).toBe(0);
    expect(readFileSync(shared, 'utf8')).toBe(before);
    expect(lines).toContain(`Import its styles in the app's client entry: ${AUTH_STYLES_IMPORT}`);
  });

  describe('--force and the files of an earlier kit', () => {
    const key = '@marmeon/auth:react/modules/auth';
    const old = 'modules/auth/controllers/CreateAccessTokenController.ts';
    const removed = `✓ Removed ${old}: the kit of 0.4.0 wrote it, this one no longer ships it, and it was unchanged.`;

    /** An app with the module whose recorded set also lists `extra` (written with `contents`) as an earlier kit's file. */
    async function appWithLeftovers(extra: Record<string, string>) {
      const root = blankApp();

      await new MakeAuthCommand().handle(fakeInput(root).input);
      const manifest = readStubManifest(root);

      if (!manifest.ok) throw new Error(manifest.error.message);
      const files = Object.entries(manifest.value!.sets[key]!.files).map(([path, entry]) => ({
        path,
        stub: entry.stub,
        sha256: entry.sha256,
      }));

      for (const [path, contents] of Object.entries(extra)) {
        mkdirSync(join(root, path, '..'), { recursive: true });
        writeFileSync(join(root, path), contents);
        files.push({ path, stub: `stubs/react/${path}`, sha256: stubHash(contents) });
      }

      recordStubSet(root, key, { package: '@marmeon/auth', version: '0.4.0', files });

      return root;
    }

    it('deletes a file the earlier kit wrote that the app left unchanged, and records the new set without it', async () => {
      const root = await appWithLeftovers({ [old]: 'export {};\n' });
      const { input, lines } = fakeInput(root, { force: true });

      expect(await new MakeAuthCommand().handle(input)).toBe(0);
      expect(lines).toContain(removed);
      expect(existsSync(join(root, old))).toBe(false);
      const after = readStubManifest(root);

      if (!after.ok) throw new Error('unreadable');
      expect(after.value!.sets[key]!.files[old]).toBeUndefined();
      // The second run has nothing to say about it.
      const second = fakeInput(root, { force: true });

      await new MakeAuthCommand().handle(second.input);
      expect(second.lines.filter((line) => line.includes(old))).toEqual([]);
    });

    it('keeps a file the app changed and names it', async () => {
      const root = await appWithLeftovers({ [old]: 'export {};\n' });

      writeFileSync(join(root, old), 'export const mine = 1;\n');
      const { input, lines } = fakeInput(root, { force: true });

      expect(await new MakeAuthCommand().handle(input)).toBe(0);
      expect(lines).toContain(
        `! Kept ${old}: the kit of 0.4.0 wrote it and this one no longer ships it, but it was changed. Delete it once nothing of yours imports it.`,
      );
      expect(readFileSync(join(root, old), 'utf8')).toBe('export const mine = 1;\n');
      const second = fakeInput(root, { force: true });

      await new MakeAuthCommand().handle(second.input);
      expect(second.lines.filter((line) => line.includes(old))).toEqual([]);
    });

    it('says nothing about a file that is gone, and leaves one the app made itself', async () => {
      const root = await appWithLeftovers({ [old]: 'export {};\n' });

      rmSync(join(root, old));
      writeFileSync(join(root, 'modules/auth/controllers/MineController.ts'), 'export {};\n');
      const { input, lines } = fakeInput(root, { force: true });

      expect(await new MakeAuthCommand().handle(input)).toBe(0);
      expect(lines.filter((line) => line.includes(old))).toEqual([]);
      expect(existsSync(join(root, 'modules/auth/controllers/MineController.ts'))).toBe(true);
    });

    it('touches nothing outside modules/auth, or under its migrations, however the manifest lists it', async () => {
      const outside = {
        'bootstrap/keep.ts': 'a\n',
        'modules/auth/migrations/0001_01_01_999999_old.ts': 'b\n',
        'modules/authx/keep.ts': 'c\n',
      };
      const root = await appWithLeftovers(outside);
      const { input } = fakeInput(root, { force: true });

      expect(await new MakeAuthCommand().handle(input)).toBe(0);
      for (const path of Object.keys(outside)) expect(existsSync(join(root, path)), path).toBe(true);
    });

    it('refuses a link, whatever the file it leads to holds, and leaves the target as it is', async () => {
      const root = await appWithLeftovers({});
      const outside = tempDir('marmeon-make-auth-outside-');

      writeFileSync(join(outside, 'target.ts'), 'outside\n');
      writeFileSync(join(root, 'inside.ts'), 'inside\n');
      const links = { 'modules/auth/outer.ts': join(outside, 'target.ts'), 'modules/auth/inner.ts': join(root, 'inside.ts') };

      for (const [path, aim] of Object.entries(links)) symlinkSync(aim, join(root, path));
      const manifest = readStubManifest(root);

      if (!manifest.ok) throw new Error(manifest.error.message);
      const files = [
        ...Object.entries(manifest.value!.sets[key]!.files).map(([path, entry]) => ({
          path,
          stub: entry.stub,
          sha256: entry.sha256,
        })),
        { path: 'modules/auth/outer.ts', stub: 'x', sha256: stubHash('outside\n') },
        { path: 'modules/auth/inner.ts', stub: 'x', sha256: stubHash('inside\n') },
      ];

      recordStubSet(root, key, { package: '@marmeon/auth', version: '0.4.0', files });
      const { input, lines } = fakeInput(root, { force: true });

      expect(await new MakeAuthCommand().handle(input)).toBe(0);
      expect(
        lines.filter(
          (line) => line.startsWith('! Kept modules/auth/outer.ts') || line.startsWith('! Kept modules/auth/inner.ts'),
        ),
      ).toHaveLength(2);
      expect(lines.filter((line) => line.startsWith('✓ Removed'))).toEqual([]);
      expect(readFileSync(join(outside, 'target.ts'), 'utf8')).toBe('outside\n');
      expect(readFileSync(join(root, 'inside.ts'), 'utf8')).toBe('inside\n');
      for (const path of Object.keys(links)) expect(lstatSync(join(root, path)).isSymbolicLink(), path).toBe(true);
    });

    it('does not delete through a directory that is a link out of the project', async () => {
      const root = await appWithLeftovers({});
      const outside = tempDir('marmeon-make-auth-outside-');

      writeFileSync(join(outside, 'target.ts'), 'outside\n');
      symlinkSync(outside, join(root, 'modules/auth/linked'), 'dir');
      const manifest = readStubManifest(root);

      if (!manifest.ok) throw new Error(manifest.error.message);
      const files = [
        ...Object.entries(manifest.value!.sets[key]!.files).map(([path, entry]) => ({
          path,
          stub: entry.stub,
          sha256: entry.sha256,
        })),
        { path: 'modules/auth/linked/target.ts', stub: 'x', sha256: stubHash('outside\n') },
      ];

      recordStubSet(root, key, { package: '@marmeon/auth', version: '0.4.0', files });
      const { input, lines } = fakeInput(root, { force: true });

      expect(await new MakeAuthCommand().handle(input)).toBe(0);
      expect(lines.filter((line) => line.startsWith('✓ Removed'))).toEqual([]);
      expect(readFileSync(join(outside, 'target.ts'), 'utf8')).toBe('outside\n');
    });

    it('does not delete through a directory link that stays inside the project', async () => {
      const root = await appWithLeftovers({});

      mkdirSync(join(root, 'vendor/pkg'), { recursive: true });
      writeFileSync(join(root, 'vendor/pkg/index.js'), 'vendored\n');
      symlinkSync(join(root, 'vendor'), join(root, 'modules/auth/nm'), 'dir');
      symlinkSync(join(root, 'modules/auth/migrations'), join(root, 'modules/auth/mig'), 'dir');
      const migration = 'modules/auth/migrations/0001_01_01_999999_mine.ts';

      writeFileSync(join(root, migration), 'mine\n');
      const manifest = readStubManifest(root);

      if (!manifest.ok) throw new Error(manifest.error.message);
      const files = [
        ...Object.entries(manifest.value!.sets[key]!.files).map(([path, entry]) => ({
          path,
          stub: entry.stub,
          sha256: entry.sha256,
        })),
        { path: 'modules/auth/nm/pkg/index.js', stub: 'x', sha256: stubHash('vendored\n') },
        { path: 'modules/auth/mig/0001_01_01_999999_mine.ts', stub: 'x', sha256: stubHash('mine\n') },
      ];

      recordStubSet(root, key, { package: '@marmeon/auth', version: '0.4.0', files });
      const { input, lines } = fakeInput(root, { force: true });

      expect(await new MakeAuthCommand().handle(input)).toBe(0);
      expect(lines.filter((line) => line.startsWith('✓ Removed'))).toEqual([]);
      expect(existsSync(join(root, 'vendor/pkg/index.js'))).toBe(true);
      expect(existsSync(join(root, migration))).toBe(true);
    });

    it('keeps a file the kit still ships when a leftover reaches it through a link to its own directory', async () => {
      const root = await appWithLeftovers({});

      symlinkSync('.', join(root, 'modules/auth/alias'), 'dir');
      const manifest = readStubManifest(root);

      if (!manifest.ok) throw new Error(manifest.error.message);
      const files = [
        ...Object.entries(manifest.value!.sets[key]!.files).map(([path, entry]) => ({
          path,
          stub: entry.stub,
          sha256: entry.sha256,
        })),
        {
          path: 'modules/auth/alias/abilities.ts',
          stub: 'x',
          sha256: stubHash(readFileSync(join(root, 'modules/auth/abilities.ts'))),
        },
      ];

      recordStubSet(root, key, { package: '@marmeon/auth', version: '0.4.0', files });
      const { input, lines } = fakeInput(root, { force: true });

      expect(await new MakeAuthCommand().handle(input)).toBe(0);
      expect(lines.filter((line) => line.startsWith('✓ Removed'))).toEqual([]);
      expect(existsSync(join(root, 'modules/auth/abilities.ts'))).toBe(true);
    });

    it('counts the files of the module without following a link out of it', async () => {
      const root = blankApp();

      await new MakeAuthCommand().handle(fakeInput(root).input);
      const plain = fakeInput(root, { force: true });

      await new MakeAuthCommand().handle(plain.input);
      symlinkSync('../..', join(root, 'modules/auth/up'), 'dir');
      const linked = fakeInput(root, { force: true });

      await new MakeAuthCommand().handle(linked.input);
      expect(linked.lines[0]).toBe(plain.lines[0]);
    });

    // Only where the file system ignores case (macOS, Windows); elsewhere there is no such file to name.
    const caseBlind = (() => {
      const dir = tempDir('marmeon-make-auth-case-');

      writeFileSync(join(dir, 'a.txt'), '');

      return existsSync(join(dir, 'A.TXT'));
    })();

    it.skipIf(!caseBlind)('keeps a file the kit still ships, or a migration, that a leftover names in another case', async () => {
      const root = await appWithLeftovers({});
      const manifest = readStubManifest(root);

      if (!manifest.ok) throw new Error(manifest.error.message);
      const users = 'modules/auth/migrations/0001_01_01_000000_create_users_table.ts';
      const abilities = readFileSync(join(root, 'modules/auth/abilities.ts'), 'utf8');
      const files = [
        ...Object.entries(manifest.value!.sets[key]!.files).map(([path, entry]) => ({
          path,
          stub: entry.stub,
          sha256: entry.sha256,
        })),
        { path: 'modules/auth/ABILITIES.ts', stub: 'x', sha256: stubHash(abilities) },
        {
          path: 'modules/auth/MIGRATIONS/0001_01_01_000000_create_users_table.ts',
          stub: 'x',
          sha256: stubHash(readFileSync(join(root, users))),
        },
      ];

      recordStubSet(root, key, { package: '@marmeon/auth', version: '0.4.0', files });
      const { input, lines } = fakeInput(root, { force: true });

      expect(await new MakeAuthCommand().handle(input)).toBe(0);
      expect(lines.filter((line) => line.startsWith('✓ Removed'))).toEqual([]);
      expect(existsSync(join(root, 'modules/auth/abilities.ts'))).toBe(true);
      expect(existsSync(join(root, users))).toBe(true);
    });

    it('deletes nothing without --force, with no manifest, with a malformed one, or with no earlier set', async () => {
      const root = await appWithLeftovers({ [old]: 'export {};\n' });
      const refused = fakeInput(root);

      expect(await new MakeAuthCommand().handle(refused.input)).toBe(1);
      expect(existsSync(join(root, old))).toBe(true);

      writeFileSync(join(root, 'marmeon-stubs.json'), '{ not json');
      const broken = fakeInput(root, { force: true });

      expect(await new MakeAuthCommand().handle(broken.input)).toBe(1);
      expect(existsSync(join(root, old))).toBe(true);

      rmSync(join(root, 'marmeon-stubs.json'));
      expect(await new MakeAuthCommand().handle(fakeInput(root, { force: true }).input)).toBe(0);
      expect(existsSync(join(root, old))).toBe(true);

      // A set of another key lists it: not the set of this module.
      recordStubSet(root, 'other:stubs', { package: 'other', version: '1.0.0', files: [{ path: old, stub: 'x' }] });
      expect(await new MakeAuthCommand().handle(fakeInput(root, { force: true }).input)).toBe(0);
      expect(existsSync(join(root, old))).toBe(true);
    });
  });

  describe('the passkeys migration with the id hash', () => {
    const migrations = 'modules/auth/migrations';
    const OLD = '0001_01_01_000005_create_passkeys_table.ts';
    const NEW = '0001_01_01_000009_create_passkeys_with_id_hash_table.ts';
    const templates = join(STUBS, 'react', migrations);
    const kitFiles = (): string[] =>
      readdirSync(templates)
        .filter((file) => file !== NEW)
        .sort();

    /** An app with the module made, registered and styled, whose migrations are the eight an earlier release wrote (with the old passkeys migration). */
    async function existingApp(): Promise<string> {
      const root = blankApp();

      await new MakeAuthCommand().handle(fakeInput(root).input);
      rmSync(join(root, migrations, NEW));
      copyFileSync(join(templates, OLD), join(root, migrations, OLD));

      return root;
    }

    // The output of `--force` on an app whose eight kit migrations are untouched: no "differs" line and no notice about the passkeys migration.
    const PINNED_FORCE_OUTPUT = (version: string): string[] => [
      expect.stringMatching(/^✓ Created modules\/auth \(\d+ files\)$/) as unknown as string,
      `Kept 8 migrations in modules/auth/migrations: a migration that ran never changes; a change of a kit table comes as a new migration.`,
      `✓ Recorded the module's files in marmeon-stubs.json (version ${version})`,
      '',
      'Then: marmeon migrate (with NODE_ENV=development — .env.example sets it — it writes the table types) — and set MAIL_* in .env (development writes mails to the log).',
      'Its mails go through the queue, on its "mail" queue: a jobs table (`marmeon add queue` copies its migration; otherwise marmeon make:queue-table, once) and a worker (marmeon dev starts one; in production: marmeon queue:work, which takes every queue).',
      'Expired tokens are pruned at night by the scheduler (marmeon dev starts it; in production: marmeon schedule:work or schedule:run from cron).',
      'Accounts whose address was never confirmed stay until your app decides: marmeon auth:prune-unverified deletes them after AUTH_UNVERIFIED_DAYS — its line in modules/auth/schedule.ts is commented out.',
      'Registration and the change of address are private: they never tell whether an address has an account (AUTH_PRIVATE_REGISTRATION=false makes them say "taken").',
      'Tests: modules/auth/auth.test.ts',
    ];
    const packageVersion = (): string =>
      (JSON.parse(readFileSync(join(import.meta.dirname, '../package.json'), 'utf8')) as { version: string }).version;

    it('gives a new app the migration with the hash and not the old one, and every other kit file as it is', async () => {
      const root = blankApp();

      expect(await new MakeAuthCommand().handle(fakeInput(root).input)).toBe(0);
      const files = readdirSync(join(root, migrations)).sort();

      expect(files).toContain(NEW);
      expect(files).not.toContain(OLD);
      expect(files).toEqual(
        readdirSync(templates)
          .filter((file) => file !== OLD)
          .sort(),
      );
      for (const file of files)
        expect(readFileSync(join(root, migrations, file)).equals(readFileSync(join(templates, file))), file).toBe(true);
    });

    it('leaves an app with the old migration as it is under --force, and prints no notice about it', async () => {
      const root = await existingApp();
      const before = snapshot(join(root, migrations));
      const { input, lines } = fakeInput(root, { force: true });

      expect(await new MakeAuthCommand().handle(input)).toBe(0);
      expect(readdirSync(join(root, migrations)).sort()).toEqual(kitFiles());
      expect(snapshot(join(root, migrations))).toEqual(before);
      expect(lines).toEqual(PINNED_FORCE_OUTPUT(packageVersion()));
      expect(lines.some((line) => line.includes('differs'))).toBe(false);
    });

    it('counts the old migration in another module as the app having it, under any timestamp', async () => {
      const root = await existingApp();

      rmSync(join(root, migrations, OLD));
      mkdirSync(join(root, 'modules/accounts/migrations'), { recursive: true });
      writeFileSync(join(root, 'modules/accounts/migrations/2026_02_03_040506_create_passkeys_table.js'), "// the app's own\n");
      expect(await new MakeAuthCommand().handle(fakeInput(root, { force: true }).input)).toBe(0);
      expect(existsSync(join(root, migrations, NEW))).toBe(false);
      expect(existsSync(join(root, migrations, OLD))).toBe(false);
    });

    it('keeps the migration with the hash that an app has, without a notice', async () => {
      const root = blankApp();

      await new MakeAuthCommand().handle(fakeInput(root).input);
      const { input, lines } = fakeInput(root, { force: true });

      expect(await new MakeAuthCommand().handle(input)).toBe(0);
      expect(readdirSync(join(root, migrations))).toContain(NEW);
      expect(lines.filter((line) => line.includes(NEW) || line.includes('differs'))).toEqual([]);
      expect(lines).toContain(
        `Kept 8 migrations in modules/auth/migrations: a migration that ran never changes; a change of a kit table comes as a new migration.`,
      );
    });

    it('writes the migration with the hash when the app has neither', async () => {
      const root = await existingApp();

      rmSync(join(root, migrations, OLD));
      expect(await new MakeAuthCommand().handle(fakeInput(root, { force: true }).input)).toBe(0);
      expect(existsSync(join(root, migrations, NEW))).toBe(true);
      expect(existsSync(join(root, migrations, OLD))).toBe(false);
    });

    const accountsOld = '2026_02_03_040506_create_passkeys_table.ts';

    /** The migration directory of a module the app keeps elsewhere, with the old passkeys migration in it. */
    function oldMigrationOutside(): string {
      const outside = tempDir('marmeon-make-auth-outside-');

      mkdirSync(join(outside, 'migrations'), { recursive: true });
      writeFileSync(join(outside, 'migrations', accountsOld), "// the app's own\n");

      return outside;
    }

    it('counts the old migration in a linked module, or behind a linked migrations directory, as the app having it', async () => {
      for (const link of ['module', 'migrations'] as const) {
        const root = await existingApp();

        rmSync(join(root, migrations, OLD));
        const outside = oldMigrationOutside();

        if (link === 'module') {
          symlinkSync(outside, join(root, 'modules/accounts'), 'dir');
        } else {
          mkdirSync(join(root, 'modules/accounts'), { recursive: true });
          symlinkSync(join(outside, 'migrations'), join(root, 'modules/accounts/migrations'), 'dir');
        }

        const { input, lines } = fakeInput(root, { force: true });

        expect(await new MakeAuthCommand().handle(input), link).toBe(0);
        expect(existsSync(join(root, migrations, NEW)), link).toBe(false);
        // The pinned output, but for the old migration the app does not keep in `modules/auth`: seven kept.
        expect(lines, link).toEqual(
          PINNED_FORCE_OUTPUT(packageVersion()).map((line) =>
            typeof line === 'string' ? line.replace('Kept 8 migrations', 'Kept 7 migrations') : line,
          ),
        );
      }
    });

    it('skips a file in place of a migrations directory and a link that leads nowhere, and writes the migration with the hash', async () => {
      const root = await existingApp();

      rmSync(join(root, migrations, OLD));
      mkdirSync(join(root, 'modules/plain'), { recursive: true });
      writeFileSync(join(root, 'modules/plain/migrations'), 'x');
      symlinkSync(join(root, 'modules/gone'), join(root, 'modules/dangling'));
      mkdirSync(join(root, 'modules/hollow'), { recursive: true });
      symlinkSync(join(root, 'modules/hollow/gone'), join(root, 'modules/hollow/migrations'));
      const { input, lines } = fakeInput(root, { force: true });

      expect(await new MakeAuthCommand().handle(input)).toBe(0);
      expect(lines.some((line) => line.startsWith('✗'))).toBe(false);
      expect(existsSync(join(root, migrations, NEW))).toBe(true);
    });

    const accountsNew = '2026_02_03_040506_create_passkeys_with_id_hash_table.ts';

    it('counts the migration with the hash in another module as the app having it, under any timestamp and extension', async () => {
      for (const file of [accountsNew, '2027_05_06_070809_create_passkeys_with_id_hash_table.mjs']) {
        const root = await existingApp();

        rmSync(join(root, migrations, OLD));
        mkdirSync(join(root, 'modules/accounts/migrations'), { recursive: true });
        writeFileSync(join(root, 'modules/accounts/migrations', file), "// the app's own\n");
        const { input, lines } = fakeInput(root, { force: true });

        expect(await new MakeAuthCommand().handle(input), file).toBe(0);
        expect(
          lines.some((line) => line.startsWith('✗')),
          file,
        ).toBe(false);
        expect(existsSync(join(root, migrations, NEW)), file).toBe(false);
        expect(existsSync(join(root, migrations, OLD)), file).toBe(false);
      }
    });

    it('counts the migration with the hash in a linked module, or behind a linked migrations directory, as the app having it', async () => {
      for (const link of ['module', 'migrations'] as const) {
        const root = await existingApp();

        rmSync(join(root, migrations, OLD));
        const outside = tempDir('marmeon-make-auth-outside-');

        mkdirSync(join(outside, 'migrations'), { recursive: true });
        writeFileSync(join(outside, 'migrations', accountsNew), "// the app's own\n");
        if (link === 'module') {
          symlinkSync(outside, join(root, 'modules/accounts'), 'dir');
        } else {
          mkdirSync(join(root, 'modules/accounts'), { recursive: true });
          symlinkSync(join(outside, 'migrations'), join(root, 'modules/accounts/migrations'), 'dir');
        }

        expect(await new MakeAuthCommand().handle(fakeInput(root, { force: true }).input), link).toBe(0);
        expect(existsSync(join(root, migrations, NEW)), link).toBe(false);
      }
    });

    it('does not refuse for an unreadable module when a readable one already has the migration with the hash', async () => {
      const root = await existingApp();

      rmSync(join(root, migrations, OLD));
      mkdirSync(join(root, 'modules/accounts/migrations'), { recursive: true });
      writeFileSync(join(root, 'modules/accounts/migrations', accountsNew), "// the app's own\n");
      mkdirSync(join(root, 'modules/loop'), { recursive: true });
      symlinkSync(join(root, 'modules/loop/migrations'), join(root, 'modules/loop/migrations'));
      const { input, lines } = fakeInput(root, { force: true });

      expect(await new MakeAuthCommand().handle(input)).toBe(0);
      expect(lines.some((line) => line.startsWith('✗'))).toBe(false);
      expect(existsSync(join(root, migrations, NEW))).toBe(false);
    });

    it('plans neither to write nor to keep a template whose replacement is only in another module', () => {
      const templateFiles = [OLD, NEW, '0001_01_01_000001_create_users_table.ts'];

      expect(planKitMigrations(templateFiles, new Set(), new Set(['create_passkeys_with_id_hash_table']))).toEqual({
        write: ['0001_01_01_000001_create_users_table.ts'],
        keep: [],
      });
      expect(planKitMigrations(templateFiles, new Set(), new Set(['create_passkeys_table']))).toEqual({
        write: ['0001_01_01_000001_create_users_table.ts'],
        keep: [],
      });
    });

    it('refuses before the first write when a module cannot be read and the plan depends on it', async () => {
      const root = await existingApp();

      rmSync(join(root, migrations, OLD));
      mkdirSync(join(root, 'modules/loop'), { recursive: true });
      symlinkSync(join(root, 'modules/loop/migrations'), join(root, 'modules/loop/migrations'));
      writeFileSync(join(root, 'modules/auth/routes.ts'), '// changed by the app\n');
      const before = {
        auth: snapshot(join(root, 'modules/auth')),
        stubs: readFileSync(join(root, 'marmeon-stubs.json'), 'utf8'),
      };
      const { input, lines } = fakeInput(root, { force: true });

      expect(await new MakeAuthCommand().handle(input)).toBe(1);
      expect(lines).toEqual([
        '✗ modules/loop/migrations cannot be read, so make:auth cannot tell whether the app has the migration create_passkeys_table or create_passkeys_with_id_hash_table. Fix or remove it, then run marmeon make:auth --force again. Nothing was written.',
      ]);
      expect({
        auth: snapshot(join(root, 'modules/auth')),
        stubs: readFileSync(join(root, 'marmeon-stubs.json'), 'utf8'),
      }).toEqual(before);
    });

    it('does not refuse for an unreadable module when a readable one already has the old migration', async () => {
      const root = await existingApp();

      mkdirSync(join(root, 'modules/loop'), { recursive: true });
      symlinkSync(join(root, 'modules/loop/migrations'), join(root, 'modules/loop/migrations'));
      expect(await new MakeAuthCommand().handle(fakeInput(root, { force: true }).input)).toBe(0);
      expect(existsSync(join(root, migrations, NEW))).toBe(false);
    });

    it('writes nothing next to both and leaves the refusal to the projection: one passkeys table only', async () => {
      const root = await existingApp();

      copyFileSync(join(templates, NEW), join(root, migrations, NEW));
      const before = snapshot(join(root, migrations));

      expect(await new MakeAuthCommand().handle(fakeInput(root, { force: true }).input)).toBe(0);
      expect(snapshot(join(root, migrations))).toEqual(before);
      const app = {
        root,
        modules: [{ name: 'auth', migrations: join(root, migrations) }],
        container: { has: () => false, make: () => ({}) },
      } as never;

      await expect(projectApp(app)).rejects.toThrow(
        /^\[marmeon:D19\] .*creates table "passkeys", which an earlier migration created/s,
      );
    }, 30_000);
  });

  it('records every copied file but the migrations in marmeon-stubs.json, with the package version and the hash of what was written', async () => {
    const root = blankApp();
    const { input, lines } = fakeInput(root);

    expect(await new MakeAuthCommand().handle(input)).toBe(0);
    const version = (JSON.parse(readFileSync(join(import.meta.dirname, '../package.json'), 'utf8')) as { version: string })
      .version;

    expect(lines).toContain(`✓ Recorded the module's files in marmeon-stubs.json (version ${version})`);
    const manifest = readStubManifest(root);

    if (!manifest.ok) throw new Error(manifest.error.message);
    const set = manifest.value?.sets['@marmeon/auth:react/modules/auth'];

    expect(set).toMatchObject({ package: '@marmeon/auth', version });
    const templates = join(STUBS, 'react', 'modules', 'auth');
    const expected = readdirSync(templates, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => relative(templates, join(entry.parentPath, entry.name)).split(sep).join('/'))
      .filter((file) => !file.startsWith('migrations/'))
      .sort();

    expect(expected.length).toBeGreaterThan(100);
    expect(Object.keys(set!.files).sort()).toEqual(expected.map((file) => `modules/auth/${file}`));
    for (const [path, entry] of Object.entries(set!.files)) {
      expect(entry.sha256, path).toBe(stubHash(readFileSync(join(root, path))));
      expect(entry.stub).toBe(`stubs/react/${path}`);
    }

    // The migrations are append-only: a file of the framework never changes, a change comes as a new migration — so they are not recorded.
    expect(Object.keys(set!.files).filter((path) => path.includes('/migrations/'))).toEqual([]);
  });

  it('records the module again with --force — the set holds the templates and the package version again, the sets of other packages stay', async () => {
    const root = blankApp();

    await new MakeAuthCommand().handle(fakeInput(root).input);
    const key = '@marmeon/auth:react/modules/auth';
    const version = (JSON.parse(readFileSync(join(import.meta.dirname, '../package.json'), 'utf8')) as { version: string })
      .version;
    const recorded = readStubManifest(root);

    recordStubSet(root, 'other:stubs', {
      package: 'other',
      version: '1.0.0',
      files: [{ path: 'modules/auth/routes.ts', stub: 'x/routes.ts' }],
    });
    // The set as an old run or a hand edit left it: another version, one file.
    recordStubSet(root, key, {
      package: '@marmeon/auth',
      version: '0.0.1',
      files: [{ path: 'modules/auth/routes.ts', stub: 'stubs/react/modules/auth/routes.ts' }],
    });
    writeFileSync(join(root, 'modules/auth/routes.ts'), '// changed by the app\n');
    expect(await new MakeAuthCommand().handle(fakeInput(root, { force: true }).input)).toBe(0);
    const after = readStubManifest(root);

    if (!recorded.ok || !after.ok) throw new Error('unreadable');
    expect(after.value!.sets[key]).toEqual(recorded.value!.sets[key]);
    expect(after.value!.sets[key]!.version).toBe(version);
    expect(Object.keys(after.value!.sets[key]!.files).length).toBeGreaterThan(100);
    expect(after.value!.sets['other:stubs']?.version).toBe('1.0.0');
  });

  it('writes no module when marmeon-stubs.json is of a newer Marmeon', async () => {
    const root = blankApp();
    const newer = '{"format":2,"sets":{}}\n';

    writeFileSync(join(root, 'marmeon-stubs.json'), newer);
    const { input, lines, spawned } = fakeInput(root);

    expect(await new MakeAuthCommand().handle(input)).toBe(1);
    expect(lines).toEqual(['✗ marmeon-stubs.json was written by a newer Marmeon — update the packages.']);
    expect(existsSync(join(root, 'modules/auth'))).toBe(false);
    expect(spawned).toEqual([]);
    expect(readFileSync(join(root, 'marmeon-stubs.json'), 'utf8')).toBe(newer);
  });

  it("names every package its templates import — the module's in NEEDED, its tests' in NEEDED_FOR_TESTS", () => {
    const imported = (test: boolean) => {
      const names = new Set<string>();

      for (const file of readdirSync(STUBS, { recursive: true }) as string[]) {
        if (!/\.tsx?$/.test(file) || /\.test\.tsx?$/.test(file) !== test) continue;
        for (const [, specifier] of readFileSync(join(STUBS, file), 'utf8').matchAll(/(?:from|import)\s+'([^'.#][^']*)'/g)) {
          if (specifier!.startsWith('node:')) continue;
          const parts = specifier!.split('/');

          names.add(specifier!.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0]!);
        }
      }

      return [...names].sort();
    };
    const module = imported(false);

    expect(module).toContain('@marmeon/i18n');
    expect(module.filter((name) => !NEEDED.includes(name))).toEqual([]);
    expect(imported(true).filter((name) => !NEEDED.includes(name) && !NEEDED_FOR_TESTS.includes(name))).toEqual([]);
  });

  it("reports what the app lacks — the module's packages and its tests'", async () => {
    const root = blankApp();
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
      dependencies: Record<string, string>;
      devDependencies: Record<string, string>;
    };

    delete pkg.dependencies['@marmeon/i18n'];
    delete pkg.devDependencies['@marmeon/testing'];
    writeFileSync(join(root, 'package.json'), JSON.stringify(pkg, null, 2));
    const { input, lines, spawned } = fakeInput(root);

    expect(await new MakeAuthCommand().handle(input)).toBe(0);
    expect(lines).toContain(
      'Install what the module uses: marmeon add i18n (if marmeon add refuses or the app does not boot yet: pnpm add -E @marmeon/i18n@<version of your app>, then marmeon discover)',
    );
    expect(lines).toContain('And what its tests use: pnpm add -E -D @marmeon/testing@<version of your app>');
    // Without the module's packages the route types would not load: not generated now.
    expect(spawned).toEqual([]);
  });

  it('names the other libraries before the framework packages, and only what is missing', async () => {
    const root = blankApp();
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { dependencies: Record<string, string> };

    for (const name of ['react', 'mjml', '@marmeon/i18n', '@marmeon/mail']) delete pkg.dependencies[name];
    writeFileSync(join(root, 'package.json'), JSON.stringify(pkg, null, 2));
    const { input, lines } = fakeInput(root);

    expect(await new MakeAuthCommand().handle(input)).toBe(0);
    const others = 'Install its other libraries: pnpm add -E mjml react';
    const framework =
      'Install what the module uses: marmeon add i18n mail (if marmeon add refuses or the app does not boot yet: pnpm add -E @marmeon/i18n@<version of your app> @marmeon/mail@<version of your app>, then marmeon discover)';

    expect(lines).toContain(others);
    expect(lines).toContain(framework);
    expect(lines.indexOf(others)).toBeLessThan(lines.indexOf(framework));
  });

  it('sees the dependencies of a package.json that starts with a byte order mark', async () => {
    const root = blankApp();
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { dependencies: Record<string, string> };

    delete pkg.dependencies['react'];
    writeFileSync(join(root, 'package.json'), Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(JSON.stringify(pkg))]));
    const { input, lines } = fakeInput(root);

    expect(await new MakeAuthCommand().handle(input)).toBe(0);
    expect(lines).toContain('Install its other libraries: pnpm add -E react');
    expect(lines.filter((line) => line.startsWith('Install what the module uses'))).toEqual([]);
  });

  it('names no framework install when only a library is missing', async () => {
    const root = blankApp();
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { dependencies: Record<string, string> };

    delete pkg.dependencies['react'];
    writeFileSync(join(root, 'package.json'), JSON.stringify(pkg, null, 2));
    const { input, lines } = fakeInput(root);

    expect(await new MakeAuthCommand().handle(input)).toBe(0);
    expect(lines).toContain('Install its other libraries: pnpm add -E react');
    expect(lines.filter((line) => line.startsWith('Install what the module uses'))).toEqual([]);
  });

  it('names what the module runs with in production but the app has as a dev dependency — marmeon', async () => {
    const root = blankApp();
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
      dependencies: Record<string, string>;
      devDependencies: Record<string, string>;
    };

    pkg.devDependencies['marmeon'] = pkg.dependencies['marmeon']!;
    delete pkg.dependencies['marmeon'];
    writeFileSync(join(root, 'package.json'), JSON.stringify(pkg, null, 2));
    const { input, lines } = fakeInput(root);

    expect(await new MakeAuthCommand().handle(input)).toBe(0);
    expect(lines).toContain(
      'Production needs these as dependencies, not dev dependencies: pnpm add -E marmeon@<version of your app>',
    );
    expect(lines.filter((line) => line.startsWith('Install what the module uses'))).toEqual([]);
  });

  it("names what compiles the kit's mail views, oxc-transform, only while the app lacks it", async () => {
    const line = 'And what compiles its mail views: pnpm add -D oxc-transform';
    const root = blankApp();
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { devDependencies: Record<string, string> };
    const version = pkg.devDependencies['oxc-transform']!;

    delete pkg.devDependencies['oxc-transform'];
    writeFileSync(join(root, 'package.json'), JSON.stringify(pkg, null, 2));
    const without = fakeInput(root);

    expect(await new MakeAuthCommand().handle(without.input)).toBe(0);
    expect(without.lines).toContain(line);
    pkg.devDependencies['oxc-transform'] = version;
    writeFileSync(join(root, 'package.json'), JSON.stringify(pkg, null, 2));
    const withIt = fakeInput(root, { force: true });

    expect(await new MakeAuthCommand().handle(withIt.input)).toBe(0);
    expect(withIt.lines).not.toContain(line);
  });

  it('knows its adapters', async () => {
    const { input, lines } = fakeInput(blankApp(), { adapter: 'vue' });

    await expect(new MakeAuthCommand().handle(input)).rejects.toMatchObject({
      name: 'CommandArgumentsError',
      message: 'There are no auth templates for the UI adapter "vue". Known: react.',
    });
    expect(lines).toEqual([]);
  });

  it('makes one module, private by default — AUTH_PRIVATE_REGISTRATION=false turns it off, no flag of the command', async () => {
    expect(Object.keys(MakeAuthCommand.options)).toEqual(['force', 'adapter']);
    const defaults = blankApp();
    const plain = fakeInput(defaults);

    expect(await new MakeAuthCommand().handle(plain.input)).toBe(0);
    expect(plain.lines.filter((line) => line.startsWith('!'))).toEqual([]);
    expect(existsSync(join(STUBS, 'react', 'private-registration'))).toBe(false);
    // The change of address is `EmailChange`'s (pending by default, immediate with the switch off), kept in its own table.
    const controller = readFileSync(join(defaults, 'modules/auth/controllers/UpdateEmailController.ts'), 'utf8');

    expect(controller).toContain('EmailChange');
    expect(controller).toContain('applyEmailChange');
    expect(readdirSync(join(defaults, 'modules/auth/migrations'))).toContain('0001_01_01_000007_create_email_changes_table.ts');
    // The users table is made with every column it has — no migration adds one later (no app is older than its table).
    const migrations = readdirSync(join(defaults, 'modules/auth/migrations')).filter((file) => file.includes('users_table'));

    expect(migrations).toEqual(['0001_01_01_000000_create_users_table.ts']);
    const users = readFileSync(join(defaults, 'modules/auth/migrations', migrations[0]!), 'utf8');

    for (const column of ['first_verified_at', 'session_key']) expect(users).toContain(`'${column}'`);
    // An address its owner has not confirmed is not on `users`, which other modules read.
    for (const column of ['pending_email', 'pending_email_token', 'pending_email_expires_at'])
      expect(users).not.toContain(`'${column}'`);
    expect(plain.lines).toContain(
      'Registration and the change of address are private: they never tell whether an address has an account (AUTH_PRIVATE_REGISTRATION=false makes them say "taken").',
    );
  });

  it("the web app's users table is made with the starter's account columns — no later migration adds them", () => {
    const folder = join(repo, 'apps/web-app/modules/auth/migrations');
    const files = readdirSync(folder).filter((file) => file.includes('users_table'));
    const create = files.find((file) => file.endsWith('_create_users_table.ts'))!;
    const columns = ['first_verified_at', 'session_key'];
    const users = readFileSync(join(folder, create), 'utf8');

    for (const column of columns) expect(users, `${create} makes no ${column}`).toContain(`'${column}'`);
    // Another migration that names one of them adds it to a table made without it — and backfills rows no app has.
    const later = files.filter(
      (file) => file !== create && columns.some((column) => readFileSync(join(folder, file), 'utf8').includes(`'${column}'`)),
    );

    expect(later, `later migrations of the users table add the starter's account columns: ${later.join(', ')}`).toEqual([]);
  });
});
