import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  rmSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Container } from '@marmeon/core';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { tempDir } from '../../../scripts/test/temp-dir.js';
import { runCommand } from './command.ts';
import { AddCommand } from './commands/add.ts';
import { lackingMigrations } from './framework/migration-hint.ts';
import { PackageManagerProcess, type PackageManagerName } from './framework/package-manager.ts';
import { FRAMEWORK_PACKAGES } from './framework/packages.ts';
import { Output } from './output.ts';
import { noPrompt } from './prompt.ts';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function write(file: string, value: unknown): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value, null, 2));
}

/** An app at `version` with `@marmeon/core`, `@marmeon/http` and a lockfile of `lockfile` installed. */
function app({
  version = '1.1.0',
  lockfile = 'pnpm-lock.yaml',
  extra = {},
}: { version?: string; lockfile?: string; extra?: Record<string, unknown> } = {}): string {
  const root = realpathSync(tempDir('marmeon-add-'));

  write(join(root, 'package.json'), {
    name: 'app',
    dependencies: { '@marmeon/core': version, '@marmeon/http': version },
    ...extra,
  });
  for (const name of ['@marmeon/core', '@marmeon/http'])
    write(join(root, 'node_modules', name, 'package.json'), { name, version });
  write(join(root, lockfile), 'lockfile: 1\n');

  return root;
}

const bytes = (root: string, ...files: string[]) => files.map((file) => readFileSync(join(root, file), 'utf8'));

const file = (name: string, index = 0) => `0001_01_01_00000${index}_${name}.ts`;

/** Adds `name` to `group` of package.json and to `node_modules`, with empty files of `migrations` in its `stubs/migrations`. */
function list(root: string, name: string, migrations: readonly string[] = [], group = 'dependencies'): void {
  const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as Record<string, Record<string, string>>;

  (manifest[group] ??= {})[name] = '1.1.0';
  write(join(root, 'package.json'), manifest);
  write(join(root, 'node_modules', name, 'package.json'), { name, version: '1.1.0' });
  for (const migration of migrations) write(join(root, 'node_modules', name, 'stubs/migrations', migration), '');
}

interface Call {
  readonly name: PackageManagerName;
  readonly args: readonly string[];
  readonly interactive: boolean;
}

/** Stands in for pnpm and npm: writes what an install writes (the manifest, the lockfile, `node_modules`), then ends as `mode` says. */
class FakePackageManager extends PackageManagerProcess {
  readonly calls: Call[] = [];
  mode: 'ok' | 'fail' | 'reject' = 'ok';
  /** What each call does instead of `mode`, in order: `signal` finishes the install and then sends SIGINT to the process, as Ctrl-C would. */
  script: ('ok' | 'fail' | 'reject' | 'signal')[] = [];
  /** What the install writes before the version of a package. */
  specPrefix = '';
  /** The one package whose version the install writes as a `^` range. */
  rangeFor: string | undefined;
  /** The signal a `signal` call sends. */
  signal: 'SIGINT' | 'SIGTERM' | 'SIGHUP' = 'SIGINT';
  /** Leaves `package.json` read-only after the install wrote it. */
  readOnly = false;

  readonly root: string;

  constructor(root: string) {
    super();
    this.root = root;
  }

  override async run(
    name: PackageManagerName,
    args: readonly string[],
    options: Parameters<PackageManagerProcess['run']>[2],
  ): Promise<{ code: number; stdout: string }> {
    const mode = this.script[this.calls.length] ?? this.mode;

    this.calls.push({ name, args, interactive: options.interactive });
    const manifest = JSON.parse(readFileSync(join(this.root, 'package.json'), 'utf8')) as Record<string, Record<string, string>>;
    const group = args.includes('--save-dev') ? 'devDependencies' : 'dependencies';

    for (const target of args.filter((arg) => arg.lastIndexOf('@') > 0)) {
      const at = target.lastIndexOf('@');
      const [package_, version] = [target.slice(0, at), target.slice(at + 1)];

      (manifest[group] ??= {})[package_] = `${package_ === this.rangeFor ? '^' : this.specPrefix}${version}`;
      write(join(this.root, 'node_modules', package_, 'package.json'), { name: package_, version });
    }

    write(join(this.root, 'package.json'), manifest);
    writeFileSync(join(this.root, name === 'pnpm' ? 'pnpm-lock.yaml' : 'package-lock.json'), 'lockfile: changed\n', 'utf8');
    if (this.readOnly) chmodSync(join(this.root, 'package.json'), 0o444);
    if (mode === 'reject') throw new Error(`${name} was stopped by SIGINT`);
    if (mode === 'signal') process.emit(this.signal);

    return { code: mode === 'fail' ? 1 : 0, stdout: '' };
  }
}

function capture() {
  const out: string[] = [];

  vi.spyOn(process.stdout, 'write').mockImplementation(((text: string) => void out.push(String(text))) as never);
  vi.spyOn(process.stderr, 'write').mockImplementation(((text: string) => void out.push(String(text))) as never);

  return out;
}

/** Runs `marmeon add argv` in `root`, with the fake package manager and a recorded `spawn`. */
async function add(
  root: string,
  argv: string[],
  {
    mode = 'ok',
    spawned = {},
    interactive = false,
    configure,
  }: {
    mode?: FakePackageManager['mode'];
    spawned?: Record<string, number>;
    interactive?: boolean;
    configure?: (fake: FakePackageManager) => void;
  } = {},
) {
  const fake = new FakePackageManager(root);

  fake.mode = mode;
  configure?.(fake);
  const container = new Container();

  container.instance(PackageManagerProcess, fake);
  const spawns: string[][] = [];
  const out = capture();
  const code = await runCommand(container, AddCommand, argv, {
    output: new Output(),
    root,
    prompt: { ...noPrompt, interactive },
    spawn: async (...args) => {
      spawns.push(args);

      return spawned[args[0]!] ?? 0;
    },
  });

  return { code, fake, spawns, text: out.join('') };
}

describe('marmeon add', () => {
  it('installs a package at the version of the app, discovers it and publishes nothing for a package without migrations', async () => {
    const root = app();
    const { code, fake, spawns, text } = await add(root, ['redis']);

    expect(code).toBe(0);
    expect(fake.calls.map(({ name, args }) => [name, args])).toEqual([
      ['pnpm', ['add', '--save-exact', '--save-prod', '@marmeon/redis@1.1.0']],
    ]);
    expect(spawns).toEqual([['discover']]);
    expect(text).toContain('Added @marmeon/redis@1.1.0');
    expect(text).toContain('marmeon docs redis');
    expect(text).not.toContain('marmeon migrate');
  });

  it('publishes the migrations of a package that ships some, and points to migrate', async () => {
    const { code, spawns, text } = await add(app(), ['@marmeon/session']);

    expect(code).toBe(0);
    expect(spawns).toEqual([['discover'], ['publish', '@marmeon/session']]);
    expect(text).toContain('Next: marmeon migrate');
  });

  it('installs a development package with --save-dev', async () => {
    const { code, fake } = await add(app(), ['vite']);

    expect(code).toBe(0);
    expect(fake.calls[0]!.args).toEqual(['add', '--save-exact', '--save-dev', '@marmeon/vite@1.1.0']);
  });

  it('installs the packages of both groups with one call each, and takes the full name as well as the short one', async () => {
    const { code, fake } = await add(app(), ['@marmeon/redis', 'devtools', 'redis']);

    expect(code).toBe(0);
    expect(fake.calls.map(({ args }) => args.slice(-1)[0])).toEqual(['@marmeon/redis@1.1.0', '@marmeon/devtools@1.1.0']);
  });

  it('takes a prerelease version of the app', async () => {
    const { code, fake } = await add(app({ version: '1.2.0-rc.1' }), ['redis']);

    expect(code).toBe(0);
    expect(fake.calls[0]!.args.slice(-1)).toEqual(['@marmeon/redis@1.2.0-rc.1']);
  });

  it('runs npm for an npm lockfile', async () => {
    const { code, fake } = await add(app({ lockfile: 'package-lock.json' }), ['redis']);

    expect(code).toBe(0);
    expect(fake.calls.map(({ name, args }) => [name, args])).toEqual([
      ['npm', ['install', '--save-exact', '--save-prod', '--include=dev', '--no-fund', '@marmeon/redis@1.1.0']],
    ]);
  });

  it('installs a package named marmeon into dependencies', async () => {
    const { code, text } = await add(app(), ['marmeon', '--dry-run']);

    expect(code).toBe(0);
    expect(text).toContain('pnpm add --save-exact --save-prod marmeon@1.1.0');
  });

  it('lets stdin reach the package manager only when a person is at the terminal', async () => {
    const { fake } = await add(app(), ['redis'], { interactive: true });

    expect(fake.calls[0]!.interactive).toBe(true);
  });

  it('keeps stdin from the package manager without a person at the terminal', async () => {
    const { fake } = await add(app(), ['redis']);

    expect(fake.calls[0]!.interactive).toBe(false);
  });

  describe('refuses a name that is not in the list of the framework with a CommandArgumentsError, and runs no package manager', () => {
    it.each([
      'redis@2.0.0',
      '@evil/redis',
      '../x',
      'file:x',
      'unknown',
      'Redis',
      '@marmeon/unknown',
      '@marmeon/../x',
      'redis --registry=http://x',
      '',
      'create-marmeon',
      '@marmeon/create-marmeon',
    ])('%j', async (name) => {
      const root = app();
      const fake = new FakePackageManager(root);
      const container = new Container();

      container.instance(PackageManagerProcess, fake);
      const error = await runCommand(container, AddCommand, ['--', name], {
        output: new Output(),
        root,
        spawn: async () => 0,
      }).catch((caught: unknown) => caught);

      expect(error).toMatchObject({ name: 'CommandArgumentsError' });
      expect(fake.calls).toEqual([]);
    });

    it('takes a value that looks like an option only after `--`, and an option unknown to the command is refused', async () => {
      const root = app();
      const container = new Container();
      const fake = new FakePackageManager(root);

      container.instance(PackageManagerProcess, fake);
      await expect(
        runCommand(container, AddCommand, ['--registry=http://x'], { output: new Output(), root, spawn: async () => 0 }),
      ).rejects.toMatchObject({ name: 'CommandArgumentsError' });
      await expect(
        runCommand(container, AddCommand, ['--', '--registry=http://x'], { output: new Output(), root, spawn: async () => 0 }),
      ).rejects.toMatchObject({ name: 'CommandArgumentsError' });
      expect(fake.calls).toEqual([]);
    });

    it('suggests close names', async () => {
      const root = app();
      const container = new Container();

      container.instance(PackageManagerProcess, new FakePackageManager(root));
      await expect(
        runCommand(container, AddCommand, ['redsi'], { output: new Output(), root, spawn: async () => 0 }),
      ).rejects.toThrow('Did you mean: @marmeon/redis');
    });

    it('needs a name', async () => {
      const root = app();
      const container = new Container();

      container.instance(PackageManagerProcess, new FakePackageManager(root));
      await expect(
        runCommand(container, AddCommand, [], { output: new Output(), root, spawn: async () => 0 }),
      ).rejects.toMatchObject({ name: 'CommandArgumentsError' });
    });
  });

  it('refuses an app whose framework packages are in different versions', async () => {
    const root = app();

    write(join(root, 'node_modules/@marmeon/http/package.json'), { name: '@marmeon/http', version: '1.0.0' });
    const before = bytes(root, 'package.json', 'pnpm-lock.yaml');
    const { code, fake, spawns, text } = await add(root, ['redis']);

    expect(code).toBe(1);
    expect(fake.calls).toEqual([]);
    expect(spawns).toEqual([]);
    expect(text).toContain('marmeon check --only=packages');
    expect(bytes(root, 'package.json', 'pnpm-lock.yaml')).toEqual(before);
  });

  it('refuses a framework package that is not from the registry', async () => {
    const root = app({ extra: { dependencies: { '@marmeon/core': '1.1.0', '@marmeon/http': 'workspace:*' } } });
    const { code, fake } = await add(root, ['redis']);

    expect(code).toBe(1);
    expect(fake.calls).toEqual([]);
  });

  it('refuses a package that is listed only as a peer, and does not guess a group for it', async () => {
    const root = app({ extra: { peerDependencies: { '@marmeon/redis': '1.1.0' } } });

    write(join(root, 'node_modules/@marmeon/redis/package.json'), { name: '@marmeon/redis', version: '1.1.0' });
    const { code, fake, text } = await add(root, ['redis']);

    expect(code).toBe(1);
    expect(fake.calls).toEqual([]);
    expect(text).toContain('peerDependencies');
  });

  it('tells a yarn app the command to run, and runs nothing', async () => {
    const root = app({ lockfile: 'yarn.lock' });
    const { code, fake, spawns, text } = await add(root, ['redis']);

    expect(code).toBe(1);
    expect(fake.calls).toEqual([]);
    expect(spawns).toEqual([]);
    expect(text).toContain('yarn add -E @marmeon/redis@1.1.0');
  });

  it('says what to do when no command can be named for the lockfile', async () => {
    const { code, fake, text } = await add(app({ lockfile: 'deno.lock' }), ['redis']);

    expect(code).toBe(1);
    expect(fake.calls).toEqual([]);
    expect(text).toContain('with your package manager');
  });

  it('restores package.json and the lockfile when the install fails, and says how to bring node_modules back', async () => {
    const root = app();
    const before = bytes(root, 'package.json', 'pnpm-lock.yaml');
    const { code, spawns, text } = await add(root, ['redis'], { mode: 'fail' });

    expect(code).toBe(1);
    expect(bytes(root, 'package.json', 'pnpm-lock.yaml')).toEqual(before);
    expect(spawns).toEqual([]);
    expect(text).toContain('pnpm install');
    expect(text).toContain('pnpm approve-builds');
  });

  it('restores the files when the package manager rejects as well', async () => {
    const root = app();
    const before = bytes(root, 'package.json', 'pnpm-lock.yaml');
    const { code, text } = await add(root, ['redis'], { mode: 'reject' });

    expect(code).toBe(1);
    expect(bytes(root, 'package.json', 'pnpm-lock.yaml')).toEqual(before);
    expect(text).toContain('stopped by SIGINT');
  });

  it('writes nothing and runs nothing with --dry-run, and names the commands', async () => {
    const root = app();
    const before = bytes(root, 'package.json', 'pnpm-lock.yaml');
    const { code, fake, spawns, text } = await add(root, ['session', 'testing', '--dry-run']);

    expect(code).toBe(0);
    expect(fake.calls).toEqual([]);
    expect(spawns).toEqual([]);
    expect(bytes(root, 'package.json', 'pnpm-lock.yaml')).toEqual(before);
    expect(text).toContain('pnpm add --save-exact --save-prod @marmeon/session@1.1.0');
    expect(text).toContain('pnpm add --save-exact --save-dev @marmeon/testing@1.1.0');
    expect(text).toContain('marmeon publish @marmeon/session');
  });

  it('skips a package the app has, and does nothing when none is left', async () => {
    const { code, fake, spawns, text } = await add(app(), ['http', '@marmeon/core']);

    expect(code).toBe(0);
    expect(fake.calls).toEqual([]);
    expect(spawns).toEqual([]);
    expect(text).toContain('@marmeon/http is already installed (1.1.0)');
  });

  describe('a package the app has', () => {
    const NOT_IN = 'Not in modules/*/migrations';
    const DATABASE = '@marmeon/database';
    const installed = (name: string) => `${name} is already installed (1.1.0).\n`;
    const hint = (names: string, name: string) =>
      `  ${NOT_IN}: ${names}. If your app uses the database tables of this package, run \`marmeon publish ${name}\`.\n`;

    /** An app with `@marmeon/database` and each of `packages` with its migration names. */
    function having(packages: Record<string, readonly string[]>, options?: Parameters<typeof app>[0]): string {
      const root = app(options);

      list(root, DATABASE);
      for (const [name, names] of Object.entries(packages)) {
        // What the package needs is listed too, so the command has nothing to say about it.
        for (const need of FRAMEWORK_PACKAGES.get(name)!.needs) list(root, need);
        list(
          root,
          name,
          names.map((migration, index) => file(migration, index)),
        );
      }

      return root;
    }

    const own = (root: string, module: string, migration: string) =>
      write(join(root, 'modules', module, 'migrations', migration), '');

    it('names the migrations no module has and the publish command, exits with 0 and runs nothing', async () => {
      const root = having({ '@marmeon/queue': ['create_jobs_table', 'add_priority_to_jobs_table', 'create_job_batch_tables'] });
      const { code, fake, spawns, text } = await add(root, ['queue']);

      expect(text).toBe(
        installed('@marmeon/queue') +
          hint('create_jobs_table, add_priority_to_jobs_table, create_job_batch_tables', '@marmeon/queue'),
      );
      expect(code).toBe(0);
      expect(fake.calls).toEqual([]);
      expect(spawns).toEqual([]);
    });

    it('says nothing more once the app has them all, under any timestamp, extension and module', async () => {
      const root = having({ '@marmeon/queue': ['create_jobs_table', 'add_priority_to_jobs_table', 'create_job_batch_tables'] });

      expect((await add(root, ['queue'])).text).toContain(NOT_IN);
      vi.restoreAllMocks();
      own(root, 'system', '2026_05_04_120000_create_jobs_table.js');
      own(root, 'shop', '2027_01_01_000000_add_priority_to_jobs_table.mts');
      own(root, 'auth', '0001_01_01_000000_create_job_batch_tables.mjs');
      const { code, text } = await add(root, ['queue']);

      expect(text).toBe(installed('@marmeon/queue'));
      expect(code).toBe(0);
    });

    it('names only the ones that are missing', async () => {
      const root = having({ '@marmeon/queue': ['create_jobs_table', 'add_priority_to_jobs_table'] });

      own(root, 'system', file('create_jobs_table'));

      expect((await add(root, ['queue'])).text).toBe(
        installed('@marmeon/queue') + hint('add_priority_to_jobs_table', '@marmeon/queue'),
      );
    });

    it('offers make:auth or publish for auth, and not both', async () => {
      const root = having({ '@marmeon/auth': ['create_sign_ins_table'] });

      expect((await add(root, ['auth'])).text).toBe(
        installed('@marmeon/auth') +
          `  ${NOT_IN}: create_sign_ins_table. Run \`marmeon make:auth\` for the auth module, which brings it, or \`marmeon publish @marmeon/auth\` if you write the sign-in yourself. Do not run both.\n`,
      );
    });

    it('offers only a publish into modules/auth when the app has that module, which make:auth would refuse', async () => {
      const root = having({ '@marmeon/auth': ['create_sign_ins_table'] });

      own(root, 'auth', file('create_profiles_table'));
      const { text } = await add(root, ['auth']);

      expect(text).toBe(installed('@marmeon/auth') + hint('create_sign_ins_table', '@marmeon/auth --module=auth'));
      expect(text).not.toContain('make:auth');
    });

    it('does not offer make:auth when modules/auth is a link to nothing', async () => {
      const root = having({ '@marmeon/auth': ['create_sign_ins_table'] });

      mkdirSync(join(root, 'modules'), { recursive: true });
      symlinkSync('nowhere', join(root, 'modules/auth'));

      expect((await add(root, ['auth'])).text).toBe(
        installed('@marmeon/auth') + hint('create_sign_ins_table', '@marmeon/auth --module=auth'),
      );
    });

    it('names the migrations when both packages are development dependencies', async () => {
      const root = app();

      list(root, DATABASE, [], 'devDependencies');
      list(root, '@marmeon/cache', [file('create_cache_table')], 'devDependencies');

      expect((await add(root, ['cache'])).text).toBe(installed('@marmeon/cache') + hint('create_cache_table', '@marmeon/cache'));
    });

    it('gives each listed package its own line', async () => {
      const root = having({ '@marmeon/cache': ['create_cache_table'], '@marmeon/session': ['create_sessions_table'] });

      expect((await add(root, ['cache', 'session'])).text).toBe(
        installed('@marmeon/cache') +
          hint('create_cache_table', '@marmeon/cache') +
          installed('@marmeon/session') +
          hint('create_sessions_table', '@marmeon/session'),
      );
    });

    it.each([
      ['success', 0, 'pnpm-lock.yaml', [], {}],
      ['--dry-run', 0, 'pnpm-lock.yaml', ['--dry-run'], {}],
      ['a yarn lockfile', 1, 'yarn.lock', [], {}],
      ['a failed install', 1, 'pnpm-lock.yaml', [], { mode: 'fail' }],
      ['a failed discover', 1, 'pnpm-lock.yaml', [], { spawned: { discover: 1 } }],
    ] as const)('prints the hint once in a mixed call: %s', async (_, expected, lockfile, flags, options) => {
      const root = having({ '@marmeon/cache': ['create_cache_table'] }, { lockfile });
      const { code, text } = await add(root, ['cache', 'redis', ...flags], options);

      expect(text.split(NOT_IN)).toHaveLength(2);
      expect(code).toBe(expected);
    });

    it('takes an app without modules, and a file or a link to nothing among them, as having none', async () => {
      const root = having({ '@marmeon/cache': ['create_cache_table'] });
      const expected = installed('@marmeon/cache') + hint('create_cache_table', '@marmeon/cache');

      expect((await add(root, ['cache'])).text).toBe(expected);
      vi.restoreAllMocks();
      write(join(root, 'modules/.DS_Store'), 'x');
      symlinkSync('nowhere', join(root, 'modules/gone'));

      expect((await add(root, ['cache'])).text).toBe(expected);
    });

    it('says nothing when a folder cannot be read', async () => {
      const root = having({ '@marmeon/cache': ['create_cache_table'] });

      mkdirSync(join(root, 'modules'));
      expect((await add(root, ['cache'])).text).toContain(NOT_IN);
      vi.restoreAllMocks();
      // A link to itself: ELOOP, which root gets too.
      symlinkSync('loop', join(root, 'modules/loop'));
      const { code, text } = await add(root, ['cache']);

      expect(text).toBe(installed('@marmeon/cache'));
      expect(code).toBe(0);
    });

    it.each([
      ['no @marmeon/database', false, 'dependencies'],
      ['the package in optionalDependencies', true, 'optionalDependencies'],
    ])('says nothing when publish could not run: %s', async (_, database, group) => {
      const control = having({ '@marmeon/cache': ['create_cache_table'] });

      expect((await add(control, ['cache'])).text).toContain(NOT_IN);
      vi.restoreAllMocks();
      const root = app();

      if (database) list(root, DATABASE);
      list(root, '@marmeon/cache', [file('create_cache_table')], group);
      const { code, text } = await add(root, ['cache']);

      expect(text).toBe(installed('@marmeon/cache'));
      expect(code).toBe(0);
    });

    it('names the migrations when the same call adds @marmeon/database', async () => {
      const root = app();

      list(root, '@marmeon/cache', [file('create_cache_table')]);

      expect((await add(root, ['cache', 'database', '--dry-run'])).text).toContain(hint('create_cache_table', '@marmeon/cache'));
    });

    it('prints no migration whose file name is not one', async () => {
      const root = having({ '@marmeon/cache': ['create_cache_table'] });

      list(root, '@marmeon/cache', [file(`create_${String.fromCharCode(27)}[2J_table`, 1)]);

      expect((await add(root, ['cache'])).text).toBe(installed('@marmeon/cache') + hint('create_cache_table', '@marmeon/cache'));
    });

    it('reads the names of every framework package as publish does', async () => {
      const source = new URL('../../database/src/commands/publish-migration.ts', import.meta.url).href;
      const { appMigrations } = (await import(source)) as {
        appMigrations(modules: string): { byName: Map<string, unknown> };
      };
      const names = (files: readonly string[]) =>
        files.map((migration) => migration.replace(/^\d{4}_\d{2}_\d{2}_\d{6}_/, '').replace(/\.ts$/, ''));
      const packages = [...FRAMEWORK_PACKAGES].filter(([, entry]) => entry.migrations).map(([name]) => name);

      expect(packages.length).toBeGreaterThan(0);
      for (const name of packages) {
        const directory = new URL(`../../${name.replace('@marmeon/', '')}/`, import.meta.url);
        const { marmeon } = JSON.parse(readFileSync(new URL('package.json', directory), 'utf8')) as {
          marmeon: { providers: string[] };
        };
        const entry = (await import(new URL('src/index.ts', directory).href)) as Record<string, { migrations?: { from: URL } }>;
        const declared = marmeon.providers.flatMap((provider) => entry[provider]?.migrations?.from ?? []);

        // The folder `publish` reads is the one the provider declares: the hint has to read the same one.
        expect(
          declared.map((from) => resolve(fileURLToPath(from))),
          name,
        ).toEqual([fileURLToPath(new URL('stubs/migrations', directory))]);
        const files = readdirSync(declared[0]!).sort();
        const root = app();

        list(root, name, files);

        expect(files.length, name).toBeGreaterThan(0);
        expect(lackingMigrations(root, name), name).toEqual(names(files));
      }

      const shipped = ['a', 'b', 'c', 'd', 'e'];
      const root = app();

      list(
        root,
        '@marmeon/cache',
        shipped.map((migration, index) => file(migration, index)),
      );
      own(root, 'system', '2026_01_01_000000_a.js');
      own(root, 'shop', '2026_01_01_000000_b.mts');
      own(root, 'system', '26_01_01_000000_c.ts');
      own(root, 'system', '2026_01_01_000000_d.d.ts');
      own(root, 'system', '2026_01_01_000000_E.ts');
      const { byName } = appMigrations(join(root, 'modules'));
      const lacking = lackingMigrations(root, '@marmeon/cache');

      expect(lacking).toEqual(shipped.filter((migration) => !byName.has(migration)));
      expect(lacking).toEqual(['c', 'd', 'e']);
    });
  });

  describe('the packages a package needs', () => {
    const prod = (...names: string[]) => ['add', '--save-exact', '--save-prod', ...names.map((name) => `@marmeon/${name}@1.1.0`)];
    const also = (name: string, ...by: string[]) =>
      `Also needed: @marmeon/${name} (for ${by.map((other) => `@marmeon/${other}`).join(', ')})\n`;
    const LEFT_OUT = 'which a production install may leave out';
    const leftOut = (name: string, ...by: string[]) =>
      `@marmeon/${name} is needed by ${by.map((other) => `@marmeon/${other}`).join(', ')} but listed under "devDependencies", ${LEFT_OUT}: move it to "dependencies".\n`;
    const added = (name: string) => `Added @marmeon/${name}@1.1.0\n`;
    const hint = (name: string) =>
      `  Not in modules/*/migrations: create_${name}_table. If your app uses the database tables of this package, run \`marmeon publish @marmeon/${name}\`.\n`;
    const shipped = (root: string, ...names: string[]) => {
      for (const name of names)
        write(join(root, 'node_modules/@marmeon', name, 'stubs/migrations', file(`create_${name}_table`)), '');
    };

    it('installs them into dependencies and says for whom', async () => {
      const { code, fake, spawns, text } = await add(app(), ['auth']);

      expect(code).toBe(0);
      expect(fake.calls.map(({ args }) => args)).toEqual([prod('auth', 'cache', 'database', 'encryption', 'session')]);
      for (const name of ['cache', 'database', 'encryption', 'session']) expect(text).toContain(also(name, 'auth'));
      expect(text).not.toContain('Also needed: @marmeon/http');
      for (const name of ['auth', 'cache', 'database', 'encryption', 'session'])
        expect(text).toContain(`Added @marmeon/${name}@1.1.0`);
      expect(text).toContain('marmeon docs authentication');
      expect(text).not.toContain('marmeon docs cache');
      expect(spawns).toEqual([['discover'], ['publish', '@marmeon/auth']]);
    });

    it.each([
      ['notifications', ['notifications', 'database']],
      ['scheduler', ['scheduler', 'cache']],
      ['live', ['live', 'encryption']],
      ['mcp', ['mcp', 'auth', 'cache', 'database', 'encryption', 'server', 'session']],
    ])('adds a required peer, and neither an optional one nor one without providers: %s', async (name, installed) => {
      const { code, fake } = await add(app(), [name]);

      expect(code).toBe(0);
      expect(fake.calls.map(({ args }) => args)).toEqual([prod(...installed)]);
    });

    it('looks behind a package the app lists', async () => {
      const root = app();

      list(root, '@marmeon/auth');
      list(root, '@marmeon/database');
      const { code, fake } = await add(root, ['oauth']);

      expect(code).toBe(0);
      expect(fake.calls.map(({ args }) => args)).toEqual([prod('oauth', 'cache', 'encryption', 'fetch', 'session')]);
    });

    it('names every requested package that needs it, once', async () => {
      const { text } = await add(app(), ['auth', 'oauth']);

      expect(text).toContain(also('session', 'auth', 'oauth'));
      expect(text.split('Also needed: @marmeon/session')).toHaveLength(2);
    });

    it('does not call a requested package needed', async () => {
      const { text } = await add(app(), ['auth', 'session']);

      expect(text).toContain(also('encryption', 'auth', 'session'));
      expect(text).not.toContain('Also needed: @marmeon/session');
    });

    it.each(['devDependencies', 'optionalDependencies', 'peerDependencies'])(
      'leaves a needed package in the group the app lists it in: %s',
      async (group) => {
        const root = app();

        list(root, '@marmeon/session', [], group);
        const { code, fake, text } = await add(root, ['i18n']);

        expect(code).toBe(0);
        expect(fake.calls.map(({ args }) => args)).toEqual([prod('i18n', 'encryption')]);
        const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as Record<string, Record<string, string>>;

        expect(manifest[group]).toEqual({ '@marmeon/session': '1.1.0' });
        expect(manifest['dependencies']).not.toHaveProperty('@marmeon/session');
        if (group === 'devDependencies') expect(text).toContain(leftOut('session', 'i18n'));
        else expect(text).not.toContain(LEFT_OUT);
      },
    );

    it('says once that a production install leaves out what a listed package needs, naming each that needs it', async () => {
      const root = app();

      list(root, '@marmeon/scheduler');
      list(root, '@marmeon/cache', [], 'devDependencies');
      const listed = await add(root, ['scheduler']);

      expect(listed.text).toBe('@marmeon/scheduler is already installed (1.1.0).\n' + leftOut('cache', 'scheduler'));
      expect(listed.code).toBe(0);
      expect(listed.fake.calls).toEqual([]);
      vi.restoreAllMocks();
      const before = bytes(root, 'package.json', 'pnpm-lock.yaml');
      const dry = await add(root, ['auth', 'scheduler', '--dry-run']);

      expect(dry.text).toContain(leftOut('cache', 'auth', 'scheduler'));
      expect(dry.text.split(LEFT_OUT)).toHaveLength(2);
      expect(dry.code).toBe(0);
      expect(bytes(root, 'package.json', 'pnpm-lock.yaml')).toEqual(before);
    });

    it('says nothing about a production install for a development package', async () => {
      const root = app();

      list(root, '@marmeon/encryption', [], 'devDependencies');
      const { code, text } = await add(root, ['testing']);

      expect(code).toBe(0);
      expect(text).toContain('Added @marmeon/testing@1.1.0');
      expect(text).not.toContain(LEFT_OUT);
    });

    it('says nothing about a production install for a package the app lists for development only', async () => {
      const root = app();

      list(root, '@marmeon/scheduler', [], 'devDependencies');
      list(root, '@marmeon/cache', [], 'devDependencies');
      const { code, text } = await add(root, ['scheduler']);

      expect(code).toBe(0);
      expect(text).toBe('@marmeon/scheduler is already installed (1.1.0).\n');
    });

    it('says nothing about a needed package listed in "dependencies" and "devDependencies"', async () => {
      const root = app();

      list(root, '@marmeon/cache');
      list(root, '@marmeon/cache', [], 'devDependencies');
      const { code, text } = await add(root, ['scheduler']);

      expect(code).toBe(0);
      expect(text).toContain('Added @marmeon/scheduler@1.1.0');
      expect(text).not.toContain(LEFT_OUT);
    });

    it('says nothing about a needed package listed in "devDependencies" and "peerDependencies"', async () => {
      const root = app();

      list(root, '@marmeon/cache', [], 'devDependencies');
      list(root, '@marmeon/cache', [], 'peerDependencies');
      const { code, text } = await add(root, ['scheduler']);

      expect(code).toBe(0);
      expect(text).toContain('Added @marmeon/scheduler@1.1.0');
      expect(text).not.toContain(LEFT_OUT);
    });

    it('names what a package needs when the app cannot be judged and has to install it by hand', async () => {
      const root = app();
      const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { dependencies: Record<string, string> };

      manifest.dependencies['@marmeon/log'] = 'workspace:*';
      write(join(root, 'package.json'), JSON.stringify(manifest));
      const { code, fake, text } = await add(root, ['i18n', 'redis']);

      expect(code).toBe(1);
      expect(fake.calls).toEqual([]);
      expect(text).toContain(
        '  If you install @marmeon/i18n yourself, your package.json also has to list @marmeon/encryption, @marmeon/http, @marmeon/session.\n',
      );
      expect(text).not.toContain('If you install @marmeon/redis');
    });

    it('adds what a development package needs to dependencies', async () => {
      const { code, fake } = await add(app(), ['testing']);

      expect(code).toBe(0);
      expect(fake.calls.map(({ args }) => args)).toEqual([
        prod('encryption', 'server'),
        ['add', '--save-exact', '--save-dev', '@marmeon/testing@1.1.0'],
      ]);
    });

    it('names them with --dry-run and changes nothing', async () => {
      const root = app();
      const before = bytes(root, 'package.json', 'pnpm-lock.yaml');
      const { code, fake, spawns, text } = await add(root, ['i18n', '--dry-run']);

      expect(code).toBe(0);
      expect(text).toContain(also('encryption', 'i18n') + also('session', 'i18n'));
      expect(text).toContain(`pnpm ${prod('i18n', 'encryption', 'session').join(' ')}\n`);
      expect(fake.calls).toEqual([]);
      expect(spawns).toEqual([]);
      expect(bytes(root, 'package.json', 'pnpm-lock.yaml')).toEqual(before);
    });

    it('names them above the commands of a refusal', async () => {
      const { code, text } = await add(app({ lockfile: 'yarn.lock' }), ['i18n']);

      expect(code).toBe(1);
      expect(text).toContain('yarn add -E @marmeon/i18n@1.1.0 @marmeon/encryption@1.1.0 @marmeon/session@1.1.0');
      expect(text).toContain(also('session', 'i18n'));
      expect(text.indexOf(also('session', 'i18n'))).toBeLessThan(text.indexOf('yarn add -E'));
    });

    it.each(['pnpm-lock.yaml', 'yarn.lock'])('names what a listed package lacks, and installs nothing: %s', async (lockfile) => {
      const root = app({ lockfile });

      list(root, '@marmeon/auth');
      const { code, fake, spawns, text } = await add(root, ['auth']);
      const names = ['cache', 'database', 'encryption', 'session'].map((name) => `@marmeon/${name}`);

      expect(text).toBe(
        '@marmeon/auth is already installed (1.1.0).\n' +
          `  Also needed, but not in package.json: ${names.join(', ')}. Run \`marmeon add ${names.join(' ')}\`.\n`,
      );
      expect(code).toBe(0);
      expect(fake.calls).toEqual([]);
      expect(spawns).toEqual([]);
    });

    it('does not name as lacking what the same call adds', async () => {
      const root = app();

      list(root, '@marmeon/auth');
      const { code, fake, text } = await add(root, ['auth', 'oauth']);

      expect(code).toBe(0);
      expect(text).not.toContain('but not in package.json');
      expect(fake.calls[0]!.args).toContain('@marmeon/session@1.1.0');
    });

    it('names the migrations of a needed package and does not publish them', async () => {
      const added = 'Added @marmeon/session@1.1.0\n';
      const hint =
        '  Not in modules/*/migrations: create_sessions_table. If your app uses the database tables of this package, run `marmeon publish @marmeon/session`.\n';
      const shipped = (root: string) =>
        write(join(root, 'node_modules/@marmeon/session/stubs/migrations', file('create_sessions_table')), '');
      const root = app();

      list(root, '@marmeon/database');
      shipped(root);
      const { code, spawns, text } = await add(root, ['i18n']);

      expect(code).toBe(0);
      expect(spawns).toEqual([['discover']]);
      expect(text).toContain(added + hint);
      vi.restoreAllMocks();

      const without = app();

      shipped(without);
      const control = await add(without, ['i18n']);

      expect(control.code).toBe(0);
      expect(control.text).toContain(added);
      expect(control.text).not.toContain('Not in modules');
    });

    it('names the migrations of each needed package when the call adds @marmeon/database', async () => {
      const root = app();

      shipped(root, 'cache', 'session');
      const { code, text } = await add(root, ['auth']);

      expect(code).toBe(0);
      expect(text).toContain(added('cache') + hint('cache'));
      expect(text).toContain(added('session') + hint('session'));
    });

    it('names the migrations of a listed package when the call adds @marmeon/database for another', async () => {
      const root = app();

      list(root, '@marmeon/cache', [file('create_cache_table')]);
      const { code, text } = await add(root, ['cache', 'notifications']);

      expect(code).toBe(0);
      expect(text).toContain('@marmeon/cache is already installed (1.1.0).\n' + hint('cache'));
    });

    it.each([
      ['discover', '    marmeon publish @marmeon/auth\n    marmeon migrate\n'],
      ['publish', '  marmeon publish @marmeon/auth\n'],
    ])('names the migrations of each needed package when %s fails', async (command, commands) => {
      const root = app();

      shipped(root, 'cache', 'session');
      const { code, text } = await add(root, ['auth'], { spawned: { [command]: 1 } });
      const also = (name: string) => `Also installed: @marmeon/${name}@1.1.0\n${hint(name)}`;

      expect(code).toBe(1);
      expect(text.endsWith(commands + also('cache') + also('session'))).toBe(true);
    });

    it('fails when the manager wrote a range for a package that is only needed', async () => {
      const { code, spawns, text } = await add(app(), ['i18n'], {
        configure: (fake) => void (fake.rangeFor = '@marmeon/encryption'),
      });

      expect(code).toBe(1);
      expect(spawns).toEqual([]);
      expect(text).toContain('@marmeon/encryption is not installed at the version 1.1.0 of your app.\n');
    });
  });

  it('installs only the packages the app lacks', async () => {
    const { code, fake } = await add(app(), ['http', 'redis']);

    expect(code).toBe(0);
    expect(fake.calls.map(({ args }) => args.slice(-1)[0])).toEqual(['@marmeon/redis@1.1.0']);
  });

  it('fails without restoring when the package manager left a package in another version', async () => {
    const root = app();

    class Older extends FakePackageManager {
      override async run(...parameters: Parameters<FakePackageManager['run']>) {
        const result = await super.run(...parameters);

        write(join(root, 'node_modules/@marmeon/redis/package.json'), { name: '@marmeon/redis', version: '1.0.0' });

        return result;
      }
    }
    const fake = new Older(root);
    const container = new Container();

    container.instance(PackageManagerProcess, fake);
    const out = capture();
    const spawns: string[][] = [];
    const code = await runCommand(container, AddCommand, ['redis'], {
      output: new Output(),
      root,
      spawn: async (...args) => {
        spawns.push(args);

        return 0;
      },
    });

    expect(code).toBe(1);
    expect(spawns).toEqual([]);
    expect(out.join('')).toContain('The packages are installed, but');
    expect(out.join('')).toContain('docs/releases.md#the-first-day-after-a-release');
    // The install itself finished: its files stay.
    expect(readFileSync(join(root, 'package.json'), 'utf8')).toContain('@marmeon/redis');
  });

  it('fails when discovery fails, and when publishing fails names what to run', async () => {
    const discovery = await add(app(), ['session'], { spawned: { discover: 1 } });

    expect(discovery.code).toBe(1);
    expect(discovery.text).toContain('marmeon discover');
    expect(discovery.spawns).toEqual([['discover']]);
    expect(discovery.text).toContain('marmeon publish @marmeon/session');
    expect(discovery.text).toContain('marmeon migrate');
    const publish = await add(app(), ['session', 'queue'], { spawned: { publish: 1 } });

    expect(publish.code).toBe(1);
    expect(publish.text).toContain('marmeon publish @marmeon/session');
    expect(publish.text).toContain('marmeon publish @marmeon/queue');
  });
  it('fails when the manager wrote a range, though the installed version is right, and does not restore', async () => {
    const root = app();
    const { code, spawns, text } = await add(root, ['redis'], { configure: (fake) => void (fake.specPrefix = '^') });

    expect(code).toBe(1);
    expect(spawns).toEqual([]);
    expect(text).toContain('not installed at the version 1.1.0 of your app');
    expect(readFileSync(join(root, 'package.json'), 'utf8')).toContain('^1.1.0');
  });

  it('installs nothing when the files cannot be read to take a failed install back', async () => {
    const root = app();

    rmSync(join(root, 'pnpm-lock.yaml'));
    mkdirSync(join(root, 'pnpm-lock.yaml'));
    const { code, fake, spawns, text } = await add(root, ['redis']);

    expect(code).toBe(1);
    expect(fake.calls).toEqual([]);
    expect(spawns).toEqual([]);
    expect(text).toContain('Nothing was installed');
  });

  it('names the files to put back from version control when they cannot be restored, and does not throw', async () => {
    const root = app();
    const { code, text } = await add(root, ['redis'], { mode: 'fail', configure: (fake) => void (fake.readOnly = true) });

    expect(code).toBe(1);
    expect(text).toContain('package.json could not be restored');
    expect(text).toContain('version control');
  });

  describe('signals', () => {
    const counts = () => ['SIGINT', 'SIGTERM', 'SIGHUP'].map((signal) => process.listenerCount(signal));

    it.each(['SIGINT', 'SIGTERM', 'SIGHUP'] as const)(
      'stops after the group that was running when %s came, takes everything back and leaves no listener',
      async (signal) => {
        const root = app();
        const before = bytes(root, 'package.json', 'pnpm-lock.yaml');
        const listeners = counts();
        const { code, fake, spawns } = await add(root, ['redis', 'testing'], {
          configure: (fake) => {
            fake.script = ['signal'];
            fake.signal = signal;
          },
        });

        expect(code).toBe(1);
        expect(fake.calls).toHaveLength(1);
        expect(spawns).toEqual([]);
        expect(bytes(root, 'package.json', 'pnpm-lock.yaml')).toEqual(before);
        expect(counts()).toEqual(listeners);
      },
    );

    it('keeps its listeners until the files are back, so a second signal does not end the process half-way', async () => {
      const root = app();
      const listeners = counts();
      const seen: number[] = [];
      const out: string[] = [];

      vi.spyOn(process.stderr, 'write').mockImplementation(
        ((text: string) =>
          void (out.push(String(text)), text.includes('did not finish') && seen.push(process.listenerCount('SIGINT')))) as never,
      );
      vi.spyOn(process.stdout, 'write').mockImplementation(
        ((text: string) =>
          void (
            out.push(String(text)),
            text.includes('are as they were') && seen.push(process.listenerCount('SIGINT'))
          )) as never,
      );
      const fake = new FakePackageManager(root);

      fake.script = ['signal'];
      const container = new Container();

      container.instance(PackageManagerProcess, fake);
      const code = await runCommand(container, AddCommand, ['redis'], { output: new Output(), root, spawn: async () => 0 });

      expect(code).toBe(1);
      // Once before the restore (the message of the failure) and once after it.
      expect(seen).toEqual([listeners[0]! + 1, listeners[0]! + 1]);
      expect(counts()).toEqual(listeners);
    });

    it('takes back the changes of both groups when the second fails', async () => {
      const root = app();
      const before = bytes(root, 'package.json', 'pnpm-lock.yaml');
      const { code, fake } = await add(root, ['redis', 'testing'], { configure: (fake) => void (fake.script = ['ok', 'fail']) });

      expect(code).toBe(1);
      expect(fake.calls).toHaveLength(2);
      expect(bytes(root, 'package.json', 'pnpm-lock.yaml')).toEqual(before);
    });

    it.each([
      ['success', 'ok'],
      ['failure', 'fail'],
      ['rejection', 'reject'],
    ] as const)('leaves no listener after a %s', async (_, mode) => {
      const listeners = counts();

      await add(app(), ['redis'], { mode });
      expect(counts()).toEqual(listeners);
    });
  });
});

// Ctrl-C while the package manager runs: a real child process on a PATH of its own, the real PackageManagerProcess, the real signal handling.
describe('marmeon add, interrupted', () => {
  const alive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);

      return true;
    } catch {
      return false;
    }
  };

  async function until(done: () => boolean): Promise<boolean> {
    for (let attempt = 0; attempt < 1000; attempt++) {
      if (done()) return true;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    return false;
  }

  it('stops the package manager, waits until it has ended, restores the files and exits with 1', async () => {
    const root = app();
    const before = bytes(root, 'package.json', 'pnpm-lock.yaml');
    const bin = realpathSync(tempDir('marmeon-add-bin-'));
    const pidFile = join(bin, 'pid');

    // The stand-in writes the manifest as an install does, then ignores nothing: on SIGTERM it takes a moment and writes the manifest once more.
    // A restore that does not wait for it would be written over.
    writeFileSync(
      join(bin, 'pnpm'),
      [
        `#!${process.execPath}`,
        "const fs = require('node:fs');",
        // The pid first, so the test can always end the process; the handler before the files, which are what the test waits for.
        `fs.writeFileSync(${JSON.stringify(`${pidFile}.tmp`)}, String(process.pid));`,
        `fs.renameSync(${JSON.stringify(`${pidFile}.tmp`)}, ${JSON.stringify(pidFile)});`,
        'setTimeout(() => process.exit(0), 20000);',
        "process.on('SIGTERM', () => setTimeout(() => { fs.writeFileSync('package.json', '{\"late\": \"write\"}'); process.exit(143); }, 300));",
        'fs.writeFileSync(\'package.json\', \'{"half": "done"}\');',
        "fs.writeFileSync('pnpm-lock.yaml', 'half done');",
        '',
      ].join('\n'),
    );
    chmodSync(join(bin, 'pnpm'), 0o755);
    vi.stubEnv('PATH', bin);
    let pid: number | undefined;

    onTestFinished(() => {
      // The stand-in writes its pid first: a test that failed before reading it still finds it.
      const target = pid ?? (existsSync(pidFile) ? Number(readFileSync(pidFile, 'utf8')) : undefined);

      if (target === undefined) return;
      try {
        process.kill(target, 'SIGKILL');
      } catch {
        // Gone already.
      }
    });
    const out = capture();
    // The container builds the real package manager process.
    const running = runCommand(new Container(), AddCommand, ['redis'], { output: new Output(), root, spawn: async () => 0 });

    expect(await until(() => existsSync(pidFile))).toBe(true);
    pid = Number(readFileSync(pidFile, 'utf8'));
    expect(await until(() => readFileSync(join(root, 'pnpm-lock.yaml'), 'utf8') === 'half done')).toBe(true);
    process.emit('SIGINT');
    expect(await running).toBe(1);
    expect(await until(() => !alive(pid!))).toBe(true);
    expect(bytes(root, 'package.json', 'pnpm-lock.yaml')).toEqual(before);
    expect(out.join('')).toContain('pnpm install');
  });
});
