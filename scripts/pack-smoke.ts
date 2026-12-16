/**
 * `pnpm pack:smoke` — the framework as a stranger gets it: a new app (the starter kit with pnpm and `--agents`, `--minimal --npm`) made from the
 * tarballs by `create-marmeon` OUTSIDE the monorepo: install, test, build without .env, `marmeon start` (exactly one Node
 * process; no oxc-parser or pino-pretty loaded), `/login` 200, the notes demo (examples/notes), the recipes (examples/recipes), the landing's snippets (examples/landing), a package in the app's workspace (docs/package-workspace.md, run from its source and from its dist/, built by the app's build script), the packages of the app's own workspace under test (scripts/workspace-packages.ts), `install --prod`, Redis and S3 steps, the skills and `.mcp.json` the creator wrote with `--agents` (and none without it; the block of AGENTS.md names them) and `marmeon mcp` over stdio, and `marmeon doctor --json` (every check passed) in both apps.
 *
 *   pnpm pack:smoke              # packs the current dist/ (pnpm build first; pnpm run ci does)
 *   pnpm pack:smoke --keep       # leaves the apps in $TMPDIR (the path is printed); a red run always keeps them
 *   pnpm pack:smoke --offline [--store-dir <dir>]   # never the network: only what pnpm's store (or that one) and npm's cache have
 *
 * Nothing hoisted: an undeclared import fails here. Framework from `MARMEON_CREATE_TARBALLS` (CONTRIBUTING.md, "The starter's
 * template"). No reachable package source: exit 75, skipped, never green. The Redis step needs compose.yaml's Redis; else red.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { checkDemo, sampleNotes } from './notes-demo.ts';
import { packAll, type PackedPackage } from './packages.ts';
import { checkLanding } from './landing.ts';
import { checkRecipes } from './recipes.ts';
import { checkWorkspacePackage } from './workspace-package-smoke.ts';
import { checkWorkspacePackages } from './workspace-packages.ts';

const root = fileURLToPath(new URL('..', import.meta.url));

/** `pnpm run ci` shows a part that exits with this as skipped (EX_TEMPFAIL): no store, no network. */
export const SKIPPED = 75;
export const OFFLINE =
  /ERR_PNPM_(NO_OFFLINE_TARBALL|NO_OFFLINE_META|META_FETCH_FAIL|TARBALL_FETCH)|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENETUNREACH|in offline mode|ENOTCACHED/;
/** The checks `marmeon doctor` reports, in order, in a migrated app on SQLite; every one must pass in both smoke apps. */
const DOCTOR_CHECKS = ['node', 'packages', 'boot', 'route-types', 'package-migrations', 'db-types', 'migrations', 'readiness'];
/** The Redis of compose.yaml (marmeon-redis) — the driver step of the starter kit talks to it. */
const REDIS_URL = process.env.MARMEON_TEST_REDIS_URL ?? 'redis://127.0.0.1:56379';
/** What a missing AWS SDK says (optional peers, the exact command with the tested major). */
const S3_COMMAND = 'pnpm add @aws-sdk/client-s3@^3 @aws-sdk/s3-request-presigner@^3';

/** A preload that records the URL of every module a process loads in `<name>.json` of `dir`: the `NODE_OPTIONS` to set and the list after the exit. */
function recordLoads(dir: string, name: string): { option: string; read: () => string[] | undefined } {
  const preload = join(dir, `${name}.mjs`);
  const file = join(dir, `${name}.json`);

  writeFileSync(
    preload,
    "import { registerHooks } from 'node:module';\nimport { writeFileSync } from 'node:fs';\nconst urls = [];\n" +
      'registerHooks({ load(url, context, next) { urls.push(url); return next(url, context); } });\n' +
      `process.on('exit', () => writeFileSync(${JSON.stringify(file)}, JSON.stringify(urls)));\n`,
  );
  rmSync(file, { force: true });

  return {
    option: `--import=${pathToFileURL(preload).href}`,
    read: () => (existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as string[]) : undefined),
  };
}

/** What create-marmeon says without a directory and without a terminal. */
const NO_DIRECTORY = 'create-marmeon needs a directory: create-marmeon <dir> [--yes]';

export class SmokeError extends Error {}
export class Offline extends Error {}

/** The environment of every command: nothing of this repository's run (source condition, test databases, pnpm's script variables). */
export function cleanEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};

  for (const [key, value] of Object.entries(process.env)) {
    if (/^(npm_|pnpm_|PNPM_|MARMEON_|DB_|REDIS_|S3_|VITEST|GIT_|INIT_CWD$|NODE_OPTIONS$|NODE_ENV$|NODE_PATH$)/.test(key))
      continue;
    env[key] = value;
  }

  return { ...env, NO_COLOR: '1', FORCE_COLOR: '0' };
}

/** Throws when anything above `dir` could hand the app the repository's packages or make it part of a workspace. */
export function assertIsolated(dir: string): void {
  if (!relative(root, dir).startsWith('..')) throw new SmokeError(`${dir} is inside the repository.`);
  for (let parent = dirname(dir); ; parent = dirname(parent)) {
    for (const leak of ['node_modules/@marmeon', 'pnpm-workspace.yaml']) {
      if (existsSync(join(parent, leak)))
        throw new SmokeError(`${join(parent, leak)} exists above the smoke app — it would not be isolated.`);
    }

    if (dirname(parent) === parent) break;
  }
}

/** The packed `create-marmeon`, unpacked into `dir` — it has no dependencies, so its bin runs as it is. Returns the bin. */
export function unpackScaffolder(tarballs: ReadonlyMap<string, PackedPackage>, dir: string): string {
  const scaffolder = tarballs.get('create-marmeon');

  if (!scaffolder) throw new SmokeError('pnpm pack made no create-marmeon tarball.');
  mkdirSync(dir, { recursive: true });
  const tar = spawnSync('tar', ['-xzf', scaffolder.tarball, '-C', dir], { encoding: 'utf8' });

  if (tar.status !== 0) throw new SmokeError(`could not unpack ${scaffolder.tarball}: ${tar.stderr}`);

  return join(dir, 'package', 'bin', 'create-marmeon.js');
}

/**
 * A git that commits without anyone's signing key or identity — and without the machine's global ignore file, which could hide
 * a `.env` the template's `.gitignore` forgot: for the throwaway repositories of the smoke apps only.
 */
export const THROWAWAY_GIT: NodeJS.ProcessEnv = {
  GIT_CONFIG_COUNT: '2',
  GIT_CONFIG_KEY_0: 'commit.gpgsign',
  GIT_CONFIG_VALUE_0: 'false',
  GIT_CONFIG_KEY_1: 'core.excludesFile',
  GIT_CONFIG_VALUE_1: '/dev/null',
  GIT_AUTHOR_NAME: 'Smoke',
  GIT_AUTHOR_EMAIL: 'smoke@example.com',
  GIT_COMMITTER_NAME: 'Smoke',
  GIT_COMMITTER_EMAIL: 'smoke@example.com',
};

/**
 * Runs the unpacked create-marmeon in `cwd` without a terminal (stdin closed) — the framework from `tarballs`. Throws
 * `Offline` when the install could not reach the registry, a `SmokeError` with its output on any other failure.
 */
export function scaffold(
  bin: string,
  cwd: string,
  args: string[],
  { tarballs, env = {} }: { tarballs: string; env?: NodeJS.ProcessEnv },
): string {
  const result = spawnSync(process.execPath, [bin, ...args], {
    cwd,
    env: { ...cleanEnvironment(), MARMEON_CREATE_TARBALLS: tarballs, ...env },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024,
    timeout: 10 * 60_000,
  });
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`;

  if (result.status !== 0) {
    throw OFFLINE.test(output)
      ? new Offline(output)
      : new SmokeError(`create-marmeon ${args.join(' ')} failed (exit ${result.status ?? result.signal}):\n${output}`);
  }

  return output;
}

/**
 * The generated package.json: every `@marmeon/*` and the CLI `marmeon` from its vendored tarball — never `workspace:`, never a floating
 * range; `@marmeon/validation` and no `valibot`.
 */
export function checkManifest(app: string, packageManager: 'pnpm' | 'npm'): Record<string, any> {
  const manifest = JSON.parse(readFileSync(join(app, 'package.json'), 'utf8')) as Record<string, any>;

  for (const field of ['dependencies', 'devDependencies', 'overrides'] as const) {
    for (const [name, range] of Object.entries((manifest[field] ?? {}) as Record<string, string>)) {
      if (/workspace:|^latest$|^\*$/.test(range))
        throw new SmokeError(`package.json ${field}.${name} is "${range}" — a new app pins every package.`);
      if (
        (name.startsWith('@marmeon/') || name === 'marmeon') &&
        !/^file:(?:\.|\/.+)\/vendor\/marmeon\/marmeon(?:-[\w-]+)?-\d+\.\d+\.\d+[\w.-]*\.tgz$/.test(range)
      ) {
        throw new SmokeError(`package.json ${field}.${name} is "${range}", not its vendored tarball.`);
      }
    }
  }

  // Validation is @marmeon/validation's: Valibot is its engine, never the app's to install.
  const engines = ['dependencies', 'devDependencies'].filter(
    (field) => 'valibot' in ((manifest[field] ?? {}) as Record<string, string>),
  );

  if (engines.length > 0)
    throw new SmokeError(
      `package.json ${engines.join(' and ')} list valibot — a new app validates with @marmeon/validation and installs no engine.`,
    );
  if (!manifest.dependencies?.['@marmeon/validation'])
    throw new SmokeError('package.json has no @marmeon/validation — the rules of config/app.ts come from it.');
  if (packageManager === 'pnpm' && !/^pnpm@12\.\d+\.\d+$/.test(manifest.packageManager ?? ''))
    throw new SmokeError(`package.json pins no pnpm 12: ${manifest.packageManager}`);
  if (
    packageManager === 'npm' &&
    (manifest.packageManager || existsSync(join(app, 'pnpm-workspace.yaml')) || existsSync(join(app, 'pnpm-lock.yaml')))
  ) {
    throw new SmokeError('the npm app has pnpm files (packageManager, pnpm-workspace.yaml or pnpm-lock.yaml).');
  }

  // A package added later is saved in the version installed: every @marmeon/* package must have the app's.
  const exact = packageManager === 'npm' ? ['.npmrc', /^save-exact=true$/m] : ['pnpm-workspace.yaml', /^saveExact: true$/m];

  if (
    !existsSync(join(app, exact[0] as string)) ||
    !(exact[1] as RegExp).test(readFileSync(join(app, exact[0] as string), 'utf8'))
  ) {
    throw new SmokeError(`${exact[0]} does not save packages exactly (${packageManager}).`);
  }

  const env = readFileSync(join(app, '.env'), 'utf8');

  if (!/^APP_KEY=base64:[A-Za-z0-9+/]{43}=$/m.test(env)) throw new SmokeError('.env has no APP_KEY.');
  if (!/^APP_KEY=$/m.test(readFileSync(join(app, '.env.example'), 'utf8')))
    throw new SmokeError('.env.example carries an APP_KEY.');
  // The framework came from the tarballs: installed inside the app, its manifest without the source condition.
  const core = realpathSync(join(app, 'node_modules/@marmeon/core'));

  if (!core.startsWith(app + sep)) throw new SmokeError(`@marmeon/core resolves to ${core}, not into the app.`);
  if (readFileSync(join(core, 'package.json'), 'utf8').includes('@marmeon/source'))
    throw new SmokeError('the installed @marmeon/core still has the source condition.');

  return manifest;
}

/** An `APP_KEY` as `marmeon key:generate` writes it — the shape a key (a real one or a placeholder) has in any file. */
const KEY_SHAPE = /base64:[A-Za-z0-9+/]{43}=/;

/**
 * Every place in what `marmeon build` wrote (`dist/`, `.marmeon/`) that holds something shaped like an `APP_KEY` or one of
 * `values` — the app's own secrets (the build has none, so none may end up there), and in the directories `extraDirs` names
 * (relative to the app, such as a workspace package's `dist/`). Compressed copies are skipped: their originals are read.
 */
export function secretsIn(app: string, values: readonly string[], extraDirs: readonly string[] = []): string[] {
  const found: string[] = [];
  const walk = (dir: string): void => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);

      if (entry.isDirectory()) walk(path);
      else if (!/\.(br|gz|png|jpe?g|webp|avif|ico|woff2?)$/.test(entry.name)) {
        const text = readFileSync(path, 'utf8');
        const what = [KEY_SHAPE.exec(text)?.[0], ...values.filter((value) => value !== '' && text.includes(value))].filter(
          (hit) => hit !== undefined,
        );

        if (what.length > 0)
          found.push(`${relative(app, path)} (${[...new Set(what)].map((hit) => `${hit.slice(0, 12)}…`).join(', ')})`);
      }
    }
  };

  for (const dir of ['dist', '.marmeon', ...extraDirs]) walk(join(app, dir));

  return found;
}

export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();

    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as { port: number };

      server.close(() => resolve(port));
    });
  });
}

/** One command to a Redis (RESP over a socket — no client library in this script): the reply as text, its first line decides. */
export function redisCommand(url: string, args: readonly string[]): Promise<string> {
  const { hostname, port } = new URL(url);

  return new Promise((resolve, reject) => {
    const socket = connect({ host: hostname, port: Number(port || 6379) });
    let reply = '';

    socket.setTimeout(5_000, () => socket.destroy(new Error(`no answer from Redis at ${url}`)));
    socket.on('connect', () =>
      socket.write(`*${args.length}\r\n${args.map((arg) => `$${Buffer.byteLength(arg)}\r\n${arg}\r\n`).join('')}`),
    );
    socket.on('data', (chunk) => {
      reply += chunk.toString('utf8');
      // Enough for the replies used here: a status, an integer, or an array whose last element ends the reply.
      if (
        /^[+:-][^\r]*\r\n$/.test(reply) ||
        /^\*0\r\n$/.test(reply) ||
        (/^\*\d+\r\n/.test(reply) && reply.split('\r\n').length >= Number(/^\*(\d+)/.exec(reply)![1]) * 2 + 2)
      ) {
        socket.end();
        resolve(reply);
      }
    });
    socket.on('error', (error) =>
      reject(
        new SmokeError(
          `Redis at ${url} is not reachable (${error.message}) — docker compose up -d --wait redis (pnpm run ci starts it).`,
        ),
      ),
    );
  });
}

/** The keys under `prefix` (a smoke run's own: `KEYS` is fine on a test Redis). */
async function redisKeys(prefix: string): Promise<string[]> {
  const reply = await redisCommand(REDIS_URL, ['KEYS', `${prefix}*`]);

  return reply.split('\r\n').filter((line, index) => index > 0 && line !== '' && !line.startsWith('$'));
}

/**
 * A minimal SMTP server without TLS (as Mailpit is): takes one message and hands back its envelope and data. Closed by `close()`.
 */
function smtpServer(): Promise<{ port: number; received: { envelope: string[]; data: string }; close: () => void }> {
  const received = { envelope: [] as string[], data: '' };
  const sockets = new Set<import('node:net').Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    let buffer = '';
    let inData = false;

    socket.write('220 smoke ESMTP\r\n');
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      for (;;) {
        if (inData) {
          const end = buffer.indexOf('\r\n.\r\n');

          if (end === -1) return;
          received.data = buffer.slice(0, end);
          buffer = buffer.slice(end + 5);
          inData = false;
          socket.write('250 queued\r\n');
          continue;
        }

        const newline = buffer.indexOf('\r\n');

        if (newline === -1) return;
        const line = buffer.slice(0, newline);

        buffer = buffer.slice(newline + 2);
        const command = line.slice(0, 4).toUpperCase();

        if (command === 'MAIL' || command === 'RCPT') received.envelope.push(line.replace(/ SIZE=\d+/, ''));
        if (command === 'DATA') {
          inData = true;
          socket.write('354 go ahead\r\n');
        } else if (command === 'QUIT') socket.end('221 bye\r\n');
        else socket.write('250 ok\r\n');
      }
    });
    socket.on('close', () => sockets.delete(socket));
  });

  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const close = () => {
        for (const socket of sockets) socket.destroy();
        server.close();
      };

      resolve({ port: (server.address() as { port: number }).port, received, close });
    });
  });
}

/** A long-running command that `Smoke.launch` started: its output so far, whether it ended, and how to end it. */
export interface Launched {
  readonly pid: number;
  output(): string;
  hasExited(): boolean;
  /** The exit code once the command ended, `null` before that and when a signal ended it. */
  exitCode(): number | null;
  /** SIGTERM to its process group, then waits up to 10 s for the command to exit, then SIGKILL to the group (also when the command exited and children are left). */
  stop(): Promise<void>;
}

interface Step {
  readonly name: string;
  readonly ms: number;
}

export class Smoke {
  readonly steps: Step[] = [];
  readonly env = cleanEnvironment();
  readonly #children = new Set<ChildProcess>();
  readonly app: string;
  readonly label: string;

  constructor(app: string, label: string) {
    this.app = app;
    this.label = label;
  }

  async step<T>(name: string, work: () => Promise<T> | T): Promise<T> {
    const begin = performance.now();

    process.stdout.write(`pack:smoke [${this.label}]: ${name} … `);
    try {
      const result = await work();
      const ms = performance.now() - begin;

      this.steps.push({ name, ms });
      console.log(`${(ms / 1000).toFixed(1)}s`);

      return result;
    } catch (error) {
      console.log('✗');
      throw error;
    }
  }

  /** Runs a command in the app; its output is shown only when it fails. */
  run(command: string, args: string[], env: NodeJS.ProcessEnv = {}): string {
    const result = spawnSync(command, args, {
      cwd: this.app,
      env: { ...this.env, ...env },
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    });
    const output = `${result.stdout ?? ''}${result.stderr ?? ''}`;

    if (result.status !== 0)
      throw new SmokeError(`${[command, ...args].join(' ')} failed (exit ${result.status ?? result.signal}):\n${output}`);

    return output;
  }

  marmeon(...args: string[]): string {
    return this.run(join(this.app, 'node_modules/.bin/marmeon'), args);
  }

  /**
   * `marmeon doctor --json`: exit 0, `ok: true`, and the checks it reports are exactly `expected`, in order, every one passed —
   * a new doctor check turns this red until the list is updated. A red run prints the document (the CLI redacted it).
   */
  doctor(expected: readonly string[]): void {
    const result = spawnSync(join(this.app, 'node_modules/.bin/marmeon'), ['doctor', '--json'], {
      cwd: this.app,
      env: this.env,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    });
    const fail = (why: string): never => {
      throw new SmokeError(
        `marmeon doctor in the ${this.label} app: ${why} (exit ${result.status ?? result.signal})${result.error ? ` — ${result.error.message}` : ''}:\n${result.stdout ?? ''}${result.stderr ?? ''}`,
      );
    };
    let document: { ok?: boolean; checks?: { name: string; status: string }[] } | null;

    try {
      document = JSON.parse(result.stdout ?? '');
    } catch {
      return fail('printed no JSON document');
    }

    if (typeof document !== 'object' || document === null) return fail('printed no JSON document');
    if (result.status !== 0 || document.ok !== true) fail('did not pass');
    const checks = document.checks ?? [];
    const names = checks.map((check) => check.name);

    if (names.join(',') !== expected.join(',')) fail(`reported the checks ${names.join(', ')}, expected ${expected.join(', ')}`);
    const notPassed = checks.filter((check) => check.status !== 'passed').map((check) => check.name);

    if (notPassed.length > 0) fail(`${notPassed.join(', ')} did not pass`);
  }

  /**
   * `marmeon build` (or the command given, such as the app's `pnpm run build`) as an image builds it: without the app's `.env` —
   * no key, no name, no database — then what it wrote must hold no secret: neither the app's `APP_KEY` nor anything shaped like one
   * (a placeholder a build phase might have used). Scanned are the app's `dist/` and `.marmeon/` and the directories `scan` names
   * (relative to the app, such as a workspace package's `dist/`); a build that writes elsewhere is not read.
   */
  buildWithoutEnv(
    command: string = join(this.app, 'node_modules/.bin/marmeon'),
    args: string[] = ['build'],
    scan: readonly string[] = [],
  ): string {
    const env = join(this.app, '.env');
    const aside = join(this.app, '.env.aside-for-the-build');

    renameSync(env, aside);
    let output: string;

    try {
      output = this.run(command, args);
    } finally {
      renameSync(aside, env);
    }

    const key = /^APP_KEY=(.*)$/m.exec(readFileSync(env, 'utf8'))?.[1] ?? '';
    const leaked = secretsIn(this.app, [key], scan);

    if (leaked.length > 0)
      throw new SmokeError(
        `${[command, ...args].join(' ')} wrote a secret (or a placeholder key) into its output: ${leaked.join('; ')}`,
      );

    return output;
  }

  /**
   * `marmeon start` on a free port until `path` answers 200 — then SIGTERM to its process group (ours, nobody else's). While it
   * answers, its process group must be exactly one process, and that one Node.
   */
  async serve(
    path: string,
    check?: (base: string, output: () => string) => Promise<void>,
    env: NodeJS.ProcessEnv = {},
  ): Promise<void> {
    const port = await freePort();
    const loads = recordLoads(dirname(this.app), 'loads');
    const child = spawn(join(this.app, 'node_modules/.bin/marmeon'), ['start'], {
      cwd: this.app,
      // As a server runs it: NODE_ENV in the real environment — it wins over the development .env from .env.example.
      env: { ...this.env, NODE_ENV: 'production', HOST: '127.0.0.1', PORT: String(port), NODE_OPTIONS: loads.option, ...env },
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    this.#children.add(child);
    let output = '';

    child.stdout!.on('data', (chunk) => (output += chunk));
    child.stderr!.on('data', (chunk) => (output += chunk));
    const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));

    try {
      const deadline = Date.now() + 30_000;
      let last = '';

      while (Date.now() < deadline) {
        if (child.exitCode !== null) throw new SmokeError(`marmeon start exited with ${child.exitCode}:\n${output}`);
        try {
          const response = await fetch(`http://127.0.0.1:${port}${path}`, {
            redirect: 'manual',
            signal: AbortSignal.timeout(2_000),
          });

          await response.body?.cancel();
          if (response.status === 200) {
            const group = spawnSync('ps', ['-A', '-o', 'pid=,pgid=,comm='], { encoding: 'utf8' })
              .stdout.split('\n')
              .map((line) => line.trim().split(/\s+/))
              .filter(([, pgid]) => pgid === String(child.pid));

            // `comm` is the executable path on macOS, but the main thread's name on Linux, which Node sets to `node-MainThread`.
            if (
              group.length !== 1 ||
              group[0]![0] !== String(child.pid) ||
              !/(^|\/)node(-MainThread)?$/.test(group[0]![2] ?? '')
            ) {
              throw new SmokeError(
                `marmeon start should be one Node process, its process group has: ${group.map((entry) => entry.join(' ')).join('; ') || 'none'}`,
              );
            }

            await check?.(`http://127.0.0.1:${port}`, () => output);
            await this.#checkLoads(child, exited, loads.read, () => output);

            return;
          }

          last = `${response.status}`;
        } catch (error) {
          if (error instanceof SmokeError) throw error; // a failed check, not a server that is not up yet
          last = (error as Error).message;
        }

        await new Promise((resolve) => setTimeout(resolve, 150));
      }

      throw new SmokeError(`GET ${path} did not answer 200 within 30 s (last: ${last}):\n${output}`);
    } finally {
      this.#stop(child);
      await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 10_000))]);
      if (child.exitCode === null && child.signalCode === null) this.#stop(child, 'SIGKILL');
      this.#children.delete(child);
    }
  }

  /** A command of the app that keeps running (`pnpm marmeon dev`): in a process group of its own, which `stopAll()` ends too when a run is interrupted. */
  launch(command: string, args: string[], env: NodeJS.ProcessEnv = {}): Launched {
    const child = spawn(command, args, {
      cwd: this.app,
      env: { ...this.env, ...env },
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    this.#children.add(child);
    let output = '';

    child.stdout!.on('data', (chunk) => (output += chunk));
    child.stderr!.on('data', (chunk) => (output += chunk));
    const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));

    return {
      pid: child.pid!,
      output: () => output,
      hasExited: () => child.exitCode !== null || child.signalCode !== null,
      exitCode: () => child.exitCode,
      stop: async () => {
        this.#stop(child);
        await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 10_000))]);
        this.#stop(child, 'SIGKILL');
        this.#children.delete(child);
      },
    };
  }

  /** `marmeon start` that must not come up: its exit code and output (SIGKILL after 30 s — then it did come up). */
  async startFailing(env: NodeJS.ProcessEnv = {}): Promise<{ code: number | null; output: string }> {
    const child = spawn(join(this.app, 'node_modules/.bin/marmeon'), ['start'], {
      cwd: this.app,
      env: { ...this.env, NODE_ENV: 'production', HOST: '127.0.0.1', PORT: '0', ...env },
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    this.#children.add(child);
    let output = '';

    child.stdout!.on('data', (chunk) => (output += chunk));
    child.stderr!.on('data', (chunk) => (output += chunk));
    const code = await new Promise<number | null>((resolve) => {
      const timer = setTimeout(() => {
        this.#stop(child, 'SIGKILL');
        resolve(null);
      }, 30_000);

      child.once('exit', (exitCode) => {
        clearTimeout(timer);
        resolve(exitCode);
      });
    });

    this.#children.delete(child);

    return { code, output };
  }

  /** After SIGTERM: what the start loaded — no oxc-parser, no pino-pretty — and no "build artifacts" warning. */
  async #checkLoads(
    child: ChildProcess,
    exited: Promise<void>,
    read: () => string[] | undefined,
    output: () => string,
  ): Promise<void> {
    this.#stop(child);
    await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 10_000))]);
    const urls = read();

    if (!urls) throw new SmokeError(`marmeon start wrote no module list (did it exit cleanly?):\n${output()}`);
    const unwanted = ['oxc-parser', 'oxc-transform', 'pino-pretty'].filter((name) =>
      urls.some((url) => url.includes(`/node_modules/${name}/`)),
    );

    if (unwanted.length > 0)
      throw new SmokeError(
        `marmeon start loaded ${unwanted.join(' and ')} (${urls.length} modules) — the injection lists of marmeon build and JSON logs should keep them out.`,
      );
    if (output().includes('Build artifacts are'))
      throw new SmokeError(`marmeon start found the build artifacts stale or missing:\n${output()}`);
  }

  /**
   * `marmeon mcp` of the app as a client runs it: JSON-RPC line by line over stdin and stdout, each request after the answer to
   * the one before, then stdin closed. The child is one of this app's (`stopAll()` ends it); it is killed when `MCP_LIMIT` passes,
   * and when it does not end within `MCP_EXIT` of the closed stdin. Rejects when the child ends before it answered.
   */
  async mcp(
    env: NodeJS.ProcessEnv,
    messages: readonly { id?: number; method: string; params?: object }[],
  ): Promise<{ replies: Map<number, any>; code: number | null; stdout: string; stderr: string; closedAfter: number }> {
    const child = spawn(process.execPath, [join(this.app, 'node_modules/marmeon/bin/marmeon.js'), 'mcp'], {
      cwd: this.app,
      env,
      detached: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    this.#children.add(child);
    let stdout = '';
    let stderr = '';
    let lines = 0;
    let timedOut = false;
    let closedAt: number | undefined;
    const replies = new Map<number, any>();
    const waiting = new Map<number, { resolve: () => void; reject: (error: Error) => void }>();
    const ended = new Promise<number | null>((resolve) => {
      child.once('close', (code) => {
        for (const { reject } of waiting.values())
          reject(
            new SmokeError(
              `marmeon mcp ended (${code ?? child.signalCode}) before it answered${timedOut ? `: it did not end within ${MCP_LIMIT / 1000} s and was killed` : ''}:\n${stdout}${stderr}`,
            ),
          );
        waiting.clear();
        resolve(child.signalCode === null ? code : null);
      });
    });

    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      stdout += chunk;
      const complete = stdout.split('\n');

      complete.pop();
      for (const line of complete.slice(lines)) {
        lines++;
        try {
          const reply = JSON.parse(line) as { id?: number };

          if (typeof reply.id === 'number') {
            replies.set(reply.id, reply);
            waiting.get(reply.id)?.resolve();
          }
        } catch {
          // A line that is no message stays in stdout; the caller reads it.
        }
      }
    });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk));
    child.stdin.on('error', () => undefined); // a child that ended is told by `ended`
    const limit = setTimeout(() => {
      timedOut = true;
      this.#stop(child, 'SIGKILL');
    }, MCP_LIMIT);

    try {
      for (const message of messages) {
        if (child.exitCode !== null || child.signalCode !== null) break;
        const answer =
          message.id === undefined
            ? undefined
            : new Promise<void>((resolve, reject) => waiting.set(message.id!, { resolve, reject }));

        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
        await answer;
      }

      closedAt = performance.now();
      child.stdin.end();
      const exit = setTimeout(() => this.#stop(child, 'SIGKILL'), MCP_EXIT);
      const code = await ended;

      clearTimeout(exit);

      return { replies, code, stdout, stderr, closedAfter: performance.now() - closedAt };
    } finally {
      clearTimeout(limit);
      this.#stop(child, 'SIGKILL');
      this.#children.delete(child);
    }
  }

  #stop(child: ChildProcess, signal: NodeJS.Signals = 'SIGTERM'): void {
    try {
      process.kill(-child.pid!, signal);
    } catch {
      // already gone
    }
  }

  stopAll(): void {
    for (const child of this.#children) this.#stop(child, 'SIGKILL');
  }
}

/** The built browser files that keep a development branch: the client core calls the devtools hook only there. */
function developmentBranchesIn(client: string): string[] {
  const found: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);

      if (entry.isDirectory()) walk(path);
      else if (entry.name.endsWith('.js') && readFileSync(path, 'utf8').includes('__MARMEON_DEVTOOLS_HOOK__'))
        found.push(path.slice(client.length + 1));
    }
  };

  walk(client);

  return found;
}

/**
 * The look comes from stylesheets the built index.html links: `@marmeon/react/styles.css` — resolved from the packed
 * package's `exports` — and, in the kit, the auth module's `auth.css`. No inline style needed under a strict `style-src`.
 */
function checkStyles(app: string, classes: readonly string[]): void {
  const client = join(app, 'dist/client');
  const html = readFileSync(join(client, 'index.html'), 'utf8');
  const linked = [...html.matchAll(/<link rel="stylesheet"[^>]* href="\/([^"]+\.css)"/g)].map((match) => match[1]!);
  const css = linked.map((file) => readFileSync(join(client, file), 'utf8')).join('\n');
  const missing = classes.filter((name) => !css.includes(`.${name}`));

  if (missing.length > 0)
    throw new SmokeError(
      `the built index.html links ${linked.join(', ') || 'no stylesheet'} — without ${missing.map((name) => `.${name}`).join(', ')}.`,
    );
}

/**
 * The production HTTP defaults of the starter kit: `/login` under its CSP — one nonce in the header and on the
 * entry script — and never compressed, for a guest without a cookie, a cross-site post refused; the entry script as the
 * `.br` `marmeon build` wrote, kept a year (`immutable`); the home page.
 */
async function checkProductionHttp(base: string): Promise<void> {
  const home = await fetch(`${base}/`, { headers: { accept: 'text/html' }, signal: AbortSignal.timeout(5_000) });
  const homeHtml = await home.text();

  if (home.status !== 200 || !homeHtml.includes('home/Home'))
    throw new SmokeError(`GET / answered ${home.status} without the home page (modules/home).`);
  const page = await fetch(`${base}/login`, {
    headers: { accept: 'text/html', 'accept-encoding': 'gzip, deflate, br' },
    signal: AbortSignal.timeout(5_000),
  });
  const html = await page.text();
  const policy = page.headers.get('content-security-policy') ?? '';
  const nonce = /'nonce-([^']+)'/.exec(policy)?.[1];

  if (!nonce || !policy.includes("'strict-dynamic'"))
    throw new SmokeError(`GET /login has no strict CSP with a nonce: ${policy || '(no header)'}`);
  if (page.headers.get('content-encoding'))
    throw new SmokeError(`GET /login was compressed (${page.headers.get('content-encoding')}) — documents never are (BREACH).`);
  // A guest's page keeps no session: no cookie — and a post from another site is refused before the token is asked for.
  if (page.headers.getSetCookie().length > 0)
    throw new SmokeError(
      `GET /login of a guest set cookies (no session for a guest): ${page.headers.getSetCookie().join(' | ')}`,
    );
  const forged = await fetch(`${base}/login`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'sec-fetch-site': 'cross-site', 'content-type': 'application/x-www-form-urlencoded' },
    body: 'email=a%40example.com&password=x',
    signal: AbortSignal.timeout(5_000),
  });

  await forged.arrayBuffer();
  if (forged.status !== 403)
    throw new SmokeError(`A cross-site POST /login answered ${forged.status}, expected 403 (Fetch Metadata).`);
  const entry = /<script type="module"[^>]*\ssrc="(\/assets\/[^"]+\.js)"[^>]*>/.exec(html);

  if (!entry || !entry[0].includes(`nonce="${nonce}"`))
    throw new SmokeError(`The entry script of /login does not carry the response's nonce: ${entry?.[0] ?? '(no entry script)'}`);
  const asset = await fetch(`${base}${entry[1]}`, { headers: { 'accept-encoding': 'br' }, signal: AbortSignal.timeout(5_000) });

  await asset.arrayBuffer();
  if (asset.headers.get('content-encoding') !== 'br')
    throw new SmokeError(
      `${entry[1]} came without Brotli (${asset.headers.get('content-encoding') ?? 'identity'}) — marmeon build writes the .br.`,
    );
  if (!asset.headers.get('cache-control')?.includes('immutable'))
    throw new SmokeError(`${entry[1]} is not cached as immutable: ${asset.headers.get('cache-control')}`);
}

/**
 * The registration of the starter kit: private by default — a sign-up with an address that has an account is answered
 * like one with a new address (303 to /register/sent); with `AUTH_PRIVATE_REGISTRATION=false` the second sign-up with an address is
 * told "already registered", and the boot of a production server warns once.
 */
function checkRegistration(privately: boolean) {
  return async (base: string, output: () => string): Promise<void> => {
    const email = privately ? 'private@example.com' : 'open@example.com';
    const register = async (cookie?: string) => {
      const response = await fetch(`${base}/register`, {
        method: 'POST',
        redirect: 'manual',
        headers: {
          origin: base,
          referer: `${base}/register`,
          'content-type': 'application/x-www-form-urlencoded',
          ...(cookie ? { cookie } : {}),
        },
        body: new URLSearchParams({
          name: 'Katherine Johnson',
          email,
          password: 'orbital mechanics',
          password_confirmation: 'orbital mechanics',
        }),
        signal: AbortSignal.timeout(10_000),
      });

      await response.arrayBuffer();

      return response;
    };
    const first = await register();
    const second = await register();
    const where = (response: Response) => `${response.status} → ${response.headers.get('location')}`;

    if (privately) {
      for (const response of [first, second]) {
        if (response.status !== 303 || !response.headers.get('location')?.endsWith('/register/sent'))
          throw new SmokeError(
            `A sign-up answered ${where(response)}, expected 303 → /register/sent for a new and a known address alike.`,
          );
      }

      if (second.headers.getSetCookie().length > 0)
        throw new SmokeError('A sign-up with a known address set a cookie — the private registration answers without a session.');

      return;
    }

    if (first.status !== 303 || !first.headers.get('location')?.endsWith('/dashboard'))
      throw new SmokeError(
        `With AUTH_PRIVATE_REGISTRATION=false a sign-up answered ${where(first)}, expected 303 → /dashboard (signed in).`,
      );
    if (!second.headers.get('location')?.endsWith('/register'))
      throw new SmokeError(
        `With AUTH_PRIVATE_REGISTRATION=false a second sign-up answered ${where(second)}, expected back to /register with an error.`,
      );
    const cookie = second.headers
      .getSetCookie()
      .map((line) => line.split(';')[0])
      .join('; ');
    const page = await fetch(`${base}/register`, {
      headers: { accept: 'text/html', cookie },
      signal: AbortSignal.timeout(5_000),
    });

    if (!(await page.text()).includes('This e-mail address is already registered.'))
      throw new SmokeError('With AUTH_PRIVATE_REGISTRATION=false the form did not say "already registered" for a known address.');
    if (!output().includes('AUTH_PRIVATE_REGISTRATION=false outside development and tests'))
      throw new SmokeError(`A production start with AUTH_PRIVATE_REGISTRATION=false did not warn:\n${output()}`);
  };
}

/**
 * The production install sends a mail over SMTP — nodemailer is a dependency of @marmeon/mail, the app never names it. The child
 * boots an app as an app does, through the public API: `createApplication` with the `MailServiceProvider` and no `env`, so the
 * mail settings come from the process environment (`MAIL_DRIVER=smtp`; a local server without TLS, so `MAIL_REQUIRE_TLS=false`,
 * as for Mailpit). The `Mailer` sends one mail and `shutdown()` closes the transport.
 */
async function checkSmtp(smoke: Smoke): Promise<void> {
  const server = await smtpServer();

  try {
    const script =
      "import { createApplication } from '@marmeon/core';\n" +
      "import { Mailer, MailServiceProvider } from '@marmeon/mail';\n" +
      'const app = await createApplication({ root: process.cwd(), providers: [MailServiceProvider], discover: false });\n' +
      "await app.container.make(Mailer).send({ envelope: () => ({ to: 'ada@example.com', subject: 'Smoke' }), content: () => ({ html: '<p>Hello</p>', text: 'Hello' }) });\n" +
      'await app.shutdown();\n';
    const env = {
      ...smoke.env,
      MAIL_DRIVER: 'smtp',
      MAIL_HOST: '127.0.0.1',
      MAIL_PORT: String(server.port),
      MAIL_SECURE: 'false',
      MAIL_REQUIRE_TLS: 'false',
      MAIL_FROM_ADDRESS: 'app@example.com',
    };
    // Asynchronously: the SMTP server lives in this process (spawnSync would block it).
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
      cwd: smoke.app,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';

    child.stdout!.on('data', (chunk) => (output += chunk));
    child.stderr!.on('data', (chunk) => (output += chunk));
    const timer = setTimeout(() => child.kill('SIGKILL'), 30_000);
    const code = await new Promise<number | null>((resolve) => child.once('exit', (exitCode) => resolve(exitCode)));

    clearTimeout(timer);
    if (code !== 0)
      throw new SmokeError(`SMTP from the production install failed (exit ${code ?? 'killed after 30 s'}):\n${output}`);
    if (!server.received.envelope.includes('RCPT TO:<ada@example.com>') || !/^Subject: Smoke$/m.test(server.received.data)) {
      throw new SmokeError(`the SMTP server got no mail: ${JSON.stringify(server.received)}`);
    }
  } finally {
    server.close();
  }
}

/**
 * The Redis drivers of the starter kit: `/up/ready` (the cache takes and frees a key, Redis answers PING), a failed sign-in writes its
 * flash into a Redis session — and the keys are under the run's prefix.
 */
async function checkRedisDrivers(base: string, prefix: string): Promise<void> {
  const ready = await fetch(`${base}/up/ready`, { signal: AbortSignal.timeout(5_000) });
  const readiness = await ready.text();

  if (ready.status !== 200) throw new SmokeError(`GET /up/ready with the Redis drivers answered ${ready.status}: ${readiness}`);
  const login = await fetch(`${base}/login`, {
    method: 'POST',
    redirect: 'manual',
    headers: { origin: base, referer: `${base}/login`, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ email: 'nobody@example.com', password: 'not the password' }),
    signal: AbortSignal.timeout(10_000),
  });

  await login.arrayBuffer();
  if (login.status !== 303 || !login.headers.getSetCookie().some((cookie) => cookie.startsWith('marmeon_session='))) {
    throw new SmokeError(
      `A failed sign-in answered ${login.status} without a session cookie — expected 303 back to /login with its error in the session.`,
    );
  }

  const keys = await redisKeys(prefix);

  if (!keys.some((key) => key.startsWith(`${prefix}session:`)))
    throw new SmokeError(`No session in Redis under ${prefix} — the keys: ${keys.join(', ') || 'none'}`);
}

/** The most a `marmeon mcp` of the smoke run may live: past it the process is killed, so a hanging server never holds the run. */
const MCP_LIMIT = 60_000;
/** What the server has to take to end after its stdin closed. */
const MCP_EXIT = 5_000;
/** Tools `marmeon mcp` must offer (it may offer more). */
const MCP_TOOLS = [
  'app_overview',
  'check',
  'commands',
  'database',
  'devtools_entries',
  'docs_read',
  'docs_search',
  'last_error',
  'migrations',
  'query',
  'routes',
  'schema',
];

/**
 * The agent kit the creator installed (`--agents`): `agents:install --check` passes; `marmeon mcp`
 * answers over stdio in development (the SDK loaded only there), and in production it stops with exit 1 and nothing on stdout.
 */
async function checkAgents(smoke: Smoke): Promise<void> {
  const app = smoke.app;

  smoke.marmeon('agents:install', '--check');
  // The creator ran agents:sync before agents:install, so the block must already name what was installed.
  smoke.marmeon('agents:sync', '--check');
  const agentsText = readFileSync(join(app, 'AGENTS.md'), 'utf8');

  for (const needle of ['## Skills and MCP tools', '.claude/skills/<name>/SKILL.md', 'app_overview']) {
    if (!agentsText.includes(needle)) throw new SmokeError(`AGENTS.md of the --agents app does not contain "${needle}".`);
  }

  const skill = readFileSync(join(app, '.claude/skills/marmeon-migration/SKILL.md'), 'utf8');

  if (!/^\s+marmeon-skill: "1"$/m.test(skill))
    throw new SmokeError('.claude/skills/marmeon-migration/SKILL.md has no marmeon-skill mark.');
  const mcp = JSON.parse(readFileSync(join(app, '.mcp.json'), 'utf8')) as { mcpServers?: Record<string, unknown> };

  if (!mcp.mcpServers?.marmeon) throw new SmokeError('.mcp.json has no marmeon entry.');

  // Another command does not load the SDK.
  const loads = recordLoads(dirname(app), 'loads-route-list');

  smoke.run(join(app, 'node_modules/.bin/marmeon'), ['route:list'], { NODE_OPTIONS: loads.option });
  const urls = loads.read() ?? [];

  if (!urls.some((url) => url.includes('/node_modules/marmeon/')))
    throw new SmokeError(`the module list of marmeon route:list holds no module of the command (${urls.length} modules).`);
  const sdk = urls.filter((url) => url.includes('@modelcontextprotocol'));

  if (sdk.length > 0) throw new SmokeError(`marmeon route:list loaded the MCP SDK:\n${sdk.join('\n')}`);

  // NODE_ENV comes from the app's .env (cleanEnvironment() sets none).
  const session = await smoke.mcp(smoke.env, [
    {
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'pack-smoke', version: '1' } },
    },
    { method: 'notifications/initialized' },
    { id: 2, method: 'tools/list' },
    { id: 3, method: 'tools/call', params: { name: 'routes', arguments: {} } },
    { id: 4, method: 'tools/call', params: { name: 'docs_search', arguments: { query: 'migration' } } },
  ]);
  const said = `${session.stdout}${session.stderr}`;
  const version = session.replies.get(1)?.result?.protocolVersion;

  if (!(version ?? '').startsWith('2025-'))
    throw new SmokeError(`marmeon mcp answered initialize with protocol version ${version}:\n${said}`);
  const names = ((session.replies.get(2)?.result?.tools ?? []) as { name: string }[]).map((tool) => tool.name).sort();
  const missing = MCP_TOOLS.filter((tool) => !names.includes(tool));

  if (missing.length > 0) throw new SmokeError(`marmeon mcp lists ${names.join(', ')}, missing ${missing.join(', ')}.`);
  // The whole reply in the message: a JSON-RPC error has no `result`.
  const routes = session.replies.get(3)?.result;

  if (routes?.isError || !JSON.stringify(routes?.structuredContent ?? null).includes('"/"'))
    throw new SmokeError(`the routes tool does not list "/":\n${JSON.stringify(session.replies.get(3) ?? null)}`);
  const found = session.replies.get(4)?.result;

  if (found?.isError || (found?.structuredContent?.results?.length ?? 0) < 1)
    throw new SmokeError(`docs_search for "migration" found nothing:\n${JSON.stringify(session.replies.get(4) ?? null)}`);
  if (session.code !== 0 || session.closedAfter > MCP_EXIT)
    throw new SmokeError(
      `marmeon mcp should end with 0 within ${MCP_EXIT / 1000} s after stdin closed, it ended with ${session.code} after ${Math.round(session.closedAfter)} ms:\n${said}`,
    );

  // Production: refused before the SDK, nothing on stdout (stdout is the protocol's).
  const production = await smoke.mcp({ ...smoke.env, NODE_ENV: 'production' }, []);

  if (production.code !== 1 || production.stdout !== '')
    throw new SmokeError(
      `marmeon mcp with NODE_ENV=production should end with 1 and an empty stdout, it ended with ${production.code}:\n${production.stdout}${production.stderr}`,
    );
}

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: { keep: { type: 'boolean' }, offline: { type: 'boolean' }, 'store-dir': { type: 'string' } },
  });
  const started = performance.now();
  const work = realpathSync(mkdtempSync(join(tmpdir(), 'marmeon-pack-smoke-')));
  const pnpmApp = new Smoke(join(work, 'app'), 'pnpm');
  const npmApp = new Smoke(join(work, 'app-npm'), 'npm');

  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.on(signal, () => {
      pnpmApp.stopAll();
      npmApp.stopAll();
      process.exit(130);
    });
  }

  // The package managers' own settings through their environment (the scaffolder runs the install): a warm store, or none of the network.
  const offline = values.offline === true;
  const installEnv: NodeJS.ProcessEnv = {
    ...(offline
      ? { pnpm_config_offline: 'true', npm_config_offline: 'true' }
      : { pnpm_config_prefer_offline: 'true', npm_config_prefer_offline: 'true' }),
    ...(values['store-dir'] ? { pnpm_config_store_dir: values['store-dir'] } : {}),
  };
  const pnpmFlags = [
    offline ? '--offline' : '--prefer-offline',
    ...(values['store-dir'] ? ['--store-dir', values['store-dir']] : []),
  ];
  let keep = values.keep === true;
  let sampleUser = false;

  try {
    assertIsolated(pnpmApp.app);
    const tarballDir = join(work, 'tarballs');
    const tarballs = await pnpmApp.step(
      'pnpm pack (all packages)',
      () => new Map(packAll(root, tarballDir).map((tarball) => [tarball.name, tarball])),
    );
    const bin = unpackScaffolder(tarballs, join(work, 'create-marmeon'));

    // Without a directory and without a terminal: exit 2 and the reason — at once, never a prompt that waits for an answer.
    await pnpmApp.step('create-marmeon without a directory, no terminal → exit 2', () => {
      const result = spawnSync(process.execPath, [bin], {
        cwd: work,
        env: cleanEnvironment(),
        encoding: 'utf8',
        stdio: ['pipe', 'pipe', 'pipe'],
        timeout: 15_000,
      });

      if (result.error)
        throw new SmokeError(
          `create-marmeon without a directory did not end within 15 s (waiting for an answer?): ${result.error.message}`,
        );
      if (result.status !== 2 || !result.stderr.includes(NO_DIRECTORY))
        throw new SmokeError(
          `create-marmeon without a directory ended with ${result.status}, expected 2 and "${NO_DIRECTORY}":\n${result.stdout}${result.stderr}`,
        );
    });

    // ── The starter kit with pnpm (the defaults — its registration private) ──
    const app = pnpmApp.app;

    await pnpmApp.step(
      'create-marmeon app --yes --agents (starter kit, pnpm, install, make:auth, migrate, agents:install, git)',
      () => {
        const output = scaffold(bin, work, ['app', '--yes', '--agents'], {
          tarballs: tarballDir,
          env: { ...installEnv, ...THROWAWAY_GIT },
        });

        if (!output.includes('marmeon make:auth') || !output.includes('git: a repository with the first commit'))
          throw new SmokeError(`create-marmeon skipped a step:\n${output}`);
        if (!output.includes('marmeon agents:install (skills, .mcp.json)') || output.includes('agents:install failed'))
          throw new SmokeError(`create-marmeon skipped agents:install:\n${output}`);
        checkManifest(app, 'pnpm');
        for (const file of [
          'modules/auth/routes.ts',
          'modules/auth/controllers/ConfirmEmailChangeController.ts',
          'modules/home/routes.ts',
          'pnpm-lock.yaml',
          'storage/database.sqlite',
          'AGENTS.md',
          'CLAUDE.md',
        ]) {
          if (!existsSync(join(app, file))) throw new SmokeError(`the starter kit has no ${file}.`);
        }

        // One commit, nothing left over — and none of what the app writes or keeps secret in it (.gitignore of the template).
        const git = (...args: string[]) => pnpmApp.run('git', args, THROWAWAY_GIT).trim();

        if (git('rev-list', '--count', 'HEAD') !== '1')
          throw new SmokeError('the new repository should have exactly one commit.');
        if (git('status', '--porcelain') !== '')
          throw new SmokeError(`the first commit left files behind:\n${git('status', '--porcelain')}`);
        const tracked = git('ls-files').split('\n');
        const leaked = tracked.filter((file) =>
          /^(\.env$|node_modules\/|dist\/|\.marmeon\/)|\.sqlite$|^storage\/(?!.*\.gitignore$)/.test(file),
        );

        if (leaked.length > 0) throw new SmokeError(`the first commit carries ${leaked.join(', ')}.`);
        for (const file of ['.claude/skills/marmeon-migration/SKILL.md', '.mcp.json']) {
          if (!existsSync(join(app, file))) throw new SmokeError(`--agents wrote no ${file}.`);
          if (!tracked.includes(file)) throw new SmokeError(`${file} is not in the first commit.`);
        }
      },
    );
    // As a developer migrates: NODE_ENV=development from the .env — no --force there.
    await pnpmApp.step('marmeon migrate (development from .env)', () => {
      const output = pnpmApp.marmeon('migrate');

      if (!output.includes('Environment: development (APP_ENV=local, NODE_ENV from .env)'))
        throw new SmokeError(`marmeon migrate did not take NODE_ENV=development from .env:\n${output}`);
    });
    // The kit is migrated by now (create-marmeon and the step above), so `migrations` has nothing pending; SQLite needs no service.
    await pnpmApp.step('marmeon doctor --json → ok, every check passed', () => pnpmApp.doctor(DOCTOR_CHECKS));
    await pnpmApp.step('marmeon docs routing → the page of the installed version, node_modules/marmeon/docs/index.json', () => {
      if (!existsSync(join(app, 'node_modules/marmeon/docs/index.json')))
        throw new SmokeError('the installed marmeon has no docs/index.json — the tarball must carry the documentation.');
      // The path is the app's own (node_modules/marmeon/…), not the version-bound one under .pnpm.
      const where = pnpmApp.marmeon('docs', 'routing', '--path').trim();

      if (where !== join(app, 'node_modules/marmeon/docs/routing.md'))
        throw new SmokeError(
          `marmeon docs routing --path should end on node_modules/marmeon/docs/routing.md in the app, it printed:\n${where}`,
        );
      const page = pnpmApp.marmeon('docs', 'routing');

      if (!page.startsWith('# Routing'))
        throw new SmokeError(`marmeon docs routing should print the page and begin with "# Routing":\n${page.slice(0, 300)}`);
    });
    await pnpmApp.step(
      'marmeon agents:install --check, marmeon mcp over stdio (initialize, tools, routes, docs_search, exit 0), production → exit 1',
      () => checkAgents(pnpmApp),
    );
    const tests = await pnpmApp.step('vitest run (auth, home, system)', () => {
      const output = pnpmApp.run(join(app, 'node_modules/.bin/vitest'), ['run', '--reporter=verbose']);

      if (!/modules\/home\/home\.test\.ts/.test(output))
        throw new SmokeError(`vitest did not run the home module's tests:\n${output}`);
      if (!/modules\/auth\/email-change\.test\.ts/.test(output))
        throw new SmokeError(`vitest did not run the change of address's tests (email-change.test.ts):\n${output}`);
      if (!/AUTH_PRIVATE_REGISTRATION=false/.test(output))
        throw new SmokeError(`vitest did not run the tests with AUTH_PRIVATE_REGISTRATION=false:\n${output}`);

      return /Tests\s+(\d+) passed/.exec(output)?.[1] ?? '?';
    });

    await pnpmApp.step("lint (oxlint with the app's preset, no warnings)", () =>
      pnpmApp.run('pnpm', ['run', 'lint', '--deny-warnings']),
    );
    await pnpmApp.step('marmeon build without .env (no key) → no secret in dist/ or .marmeon/, the stylesheets linked', () => {
      pnpmApp.buildWithoutEnv();
      checkStyles(app, ['marmeon-layer', 'marmeon-failure', 'auth-header']);
      // The injection lists of the app: the auth module's controllers take their services through the constructor.
      const injections = JSON.parse(readFileSync(join(app, '.marmeon/injections.json'), 'utf8')) as {
        files: Record<string, { insert: unknown[] }>;
      };
      const listed = Object.entries(injections.files).filter(
        ([name, entry]) => name.startsWith('modules/auth/') && entry.insert.length > 0,
      );

      if (listed.length < 5)
        throw new SmokeError(
          `marmeon build precomputed the injection lists of ${listed.length} auth modules — expected the controllers.`,
        );
    });
    await pnpmApp.step(
      'marmeon start → GET /login 200 (CSP nonce, no cookie for a guest, a cross-site post refused, precompressed assets), GET / 200, private registration',
      () =>
        pnpmApp.serve('/login', async (base, output) => {
          await checkProductionHttp(base);
          await checkRegistration(true)(base, output);
        }),
    );
    await pnpmApp.step('marmeon start with AUTH_PRIVATE_REGISTRATION=false → "already registered", a boot warning', () =>
      pnpmApp.serve('/login', checkRegistration(false), { AUTH_PRIVATE_REGISTRATION: 'false' }),
    );
    const discovered = await pnpmApp.step('marmeon discover (pnpm, nothing hoisted)', () =>
      discoveredPackages(pnpmApp.marmeon('discover')),
    );

    // The notes demo (examples/notes) on this same app — before the production install takes the dev dependencies away.
    await pnpmApp.step(
      'notes demo (examples/notes): overlay, test, typecheck, lint, build, start → GET /notes sends a guest to /login',
      async () => {
        await checkDemo(pnpmApp, 'pnpm');
        // A kept app is for looking at: the confirmed test user and a few notes.
        if (keep) {
          sampleNotes(app, (args) => void pnpmApp.run('pnpm', ['exec', 'marmeon', ...args]));
          sampleUser = true;
        }
      },
    );
    // The recipes (examples/recipes) on the same app, after the demo: their overlays, and the blocks of their pages in the app's files.
    await pnpmApp.step('recipes (examples/recipes/*): overlays, blocks in the app, test, typecheck, lint, check, docs', () =>
      checkRecipes(pnpmApp, 'pnpm'),
    );
    // The landing page's code (examples/landing) on the same app, after the recipes: every snippet word for word in a file that type checks, and each typo of the chain with the compiler's error.
    await pnpmApp.step(
      'landing snippets (examples/landing): overlay, every snippet in the app, test, typecheck, lint, every typo of the chain fails with its error',
      () => checkLanding(pnpmApp, 'pnpm'),
    );
    // A package in the app's workspace (docs/package-workspace.md): its source with the variable, its dist/ without — the app as found afterwards.
    await pnpmApp.step(
      "a package in the app's workspace: dev, migrate, check and build run its source without dist/ and fail without the variable; the app's build script builds its dist/ and the app, start runs its dist/",
      () => checkWorkspacePackage(pnpmApp, pnpmFlags),
    );
    // The packages of the app's own workspace (sources, a source condition, built files, a guard) after the landing: the tests of the app run against them with and without the import of `virtual:marmeon/test-packages`.
    await pnpmApp.step(
      'workspace packages (packages/*): the tests import the class discovery booted — only with the import; the same suite with external node_modules, with the native runner, with @marmeon/vite linked from outside; a package with a namespace in dev, build, start',
      () => checkWorkspacePackages(pnpmApp, pnpmFlags),
    );
    // Production installs without the dev dependencies: `marmeon` is a dependency, and the app starts without the rest.
    // A mail view, built with oxc-transform (a dev dependency here, as in an image's build stage) and started without it.
    await pnpmApp.step('marmeon build with a mail view (oxc-transform as a dev dependency) → .marmeon/mail-views.json', () => {
      pnpmApp.run('pnpm', ['add', '-D', 'oxc-transform@>=0.157.0 <1.0.0', ...pnpmFlags, '--reporter', 'append-only']);
      mkdirSync(join(app, 'modules/home/mail'), { recursive: true });
      writeFileSync(
        join(app, 'modules/home/mail/Probe.tsx'),
        'export default function Probe() {\n  return <p>mail-view-probe</p>;\n}\n',
      );
      pnpmApp.buildWithoutEnv();
      const views = JSON.parse(readFileSync(join(app, '.marmeon/mail-views.json'), 'utf8')) as { files: Record<string, unknown> };

      if (!Object.hasOwn(views.files, 'modules/home/mail/Probe.tsx'))
        throw new SmokeError('marmeon build did not precompile modules/home/mail/Probe.tsx into .marmeon/mail-views.json.');
    });
    await pnpmApp.step('pnpm install --prod → node_modules/.bin/marmeon', () => {
      pnpmApp.run('pnpm', ['install', '--prod', ...pnpmFlags, '--reporter', 'append-only']);
      if (existsSync(join(app, 'node_modules/vitest')))
        throw new SmokeError('pnpm install --prod left the dev dependency vitest in node_modules.');
      if (!existsSync(join(app, 'node_modules/.bin/marmeon')))
        throw new SmokeError('pnpm install --prod has no node_modules/.bin/marmeon — marmeon must be a dependency of the app.');
    });
    await pnpmApp.step(
      'production install without oxc-transform → the precompiled mail view renders, nothing loads oxc-transform',
      () => {
        if (existsSync(join(app, 'node_modules/oxc-transform')))
          throw new SmokeError('pnpm install --prod left the dev dependency oxc-transform in node_modules.');
        const script = join(app, 'probe-mail-view.mjs');

        writeFileSync(
          script,
          "import { renderToStaticMarkup } from 'react-dom/server';\nimport { createElement } from 'react';\nconst { default: Probe } = await import('./modules/home/mail/Probe.tsx');\nconsole.log(renderToStaticMarkup(createElement(Probe)));\n",
        );
        try {
          const output = pnpmApp.run('node', ['--import', '@marmeon/core/register', script], { NODE_ENV: 'production' });

          // Without oxc-transform a stale or unknown view throws instead of loading, so the render proves it came from the artifact.
          if (!output.includes('<p>mail-view-probe</p>'))
            throw new SmokeError(`the precompiled mail view did not render without oxc-transform:\n${output}`);
        } finally {
          rmSync(script, { force: true });
          // Later steps build again without oxc-transform: an app with no mail view needs none.
          rmSync(join(app, 'modules/home/mail'), { recursive: true, force: true });
        }
      },
    );
    await pnpmApp.step('marmeon start (production install) → GET /login 200', () => pnpmApp.serve('/login'));
    // ── The driver rule as an app meets it ──
    await pnpmApp.step('SMTP from the production install (nodemailer comes with @marmeon/mail)', () => checkSmtp(pnpmApp));
    await pnpmApp.step('pnpm add @marmeon/redis @marmeon/storage (their tarballs — nothing else) → marmeon build', () => {
      const tarball = (name: string) => {
        const packed = tarballs.get(name);

        if (!packed) throw new SmokeError(`pnpm pack made no tarball for ${name}.`);

        return `./vendor/marmeon/${packed.tarball.split(sep).pop()}`;
      };

      pnpmApp.run('pnpm', [
        'add',
        tarball('@marmeon/redis'),
        tarball('@marmeon/storage'),
        ...pnpmFlags,
        '--reporter',
        'append-only',
      ]);
      const manifest = JSON.parse(readFileSync(join(app, 'package.json'), 'utf8')) as { dependencies: Record<string, string> };
      const drivers = Object.keys(manifest.dependencies).filter((name) => name === 'redis' || name.startsWith('@aws-sdk/'));

      if (drivers.length > 0)
        throw new SmokeError(
          `the kit's package.json lists ${drivers.join(', ')} — the driver step must show what @marmeon/redis brings by itself.`,
        );
      if (!manifest.dependencies['@marmeon/redis'] || !manifest.dependencies['@marmeon/storage'])
        throw new SmokeError('pnpm add did not add @marmeon/redis and @marmeon/storage.');
      // New packages, new injection lists: built as before a deploy (the start must not parse anything).
      pnpmApp.buildWithoutEnv();
      // The packages the app added come from tarballs of one version: pnpm's layout (a package's siblings beside it) is read as it is.
      if (!/✓ packages/.test(pnpmApp.marmeon('check', '--only=packages')))
        throw new SmokeError('marmeon check --only=packages did not pass in the pnpm app.');
    });
    await pnpmApp.step(
      'marmeon start with CACHE_DRIVER=redis SESSION_DRIVER=redis — redis came with @marmeon/redis',
      async () => {
        const prefix = `marmeon-smoke-${process.pid}-${Date.now()}:`;

        try {
          await pnpmApp.serve('/login', (base) => checkRedisDrivers(base, prefix), {
            CACHE_DRIVER: 'redis',
            SESSION_DRIVER: 'redis',
            REDIS_URL,
            REDIS_PREFIX: prefix,
          });
        } finally {
          await redisCommand(REDIS_URL, [
            'EVAL',
            "for _, key in ipairs(redis.call('KEYS', ARGV[1])) do redis.call('DEL', key) end return 0",
            '0',
            `${prefix}*`,
          ]).catch(() => undefined);
        }
      },
    );
    await pnpmApp.step('an S3 default disk without the AWS SDK → the start fails with the exact command', async () => {
      const bootstrap = join(app, 'bootstrap/app.ts');
      const original = readFileSync(bootstrap, 'utf8');

      if (!original.includes('config: [AppConfig],'))
        throw new SmokeError('bootstrap/app.ts of the kit has no "config: [AppConfig]," to add the storage configuration to.');
      writeFileSync(
        join(app, 'config/storage.ts'),
        "import { defineStorage } from '@marmeon/storage';\n\nexport const Storage = defineStorage({\n  default: 'files',\n  disks: { files: { driver: 's3', bucket: 'smoke' }, uploads: { driver: 'local', root: 'storage/app/uploads' } },\n});\n",
      );
      writeFileSync(
        bootstrap,
        `import { Storage } from '../config/storage.ts';\n${original.replace('config: [AppConfig],', 'config: [AppConfig, Storage],')}`,
      );
      try {
        const { code, output } = await pnpmApp.startFailing();

        if (code === null)
          throw new SmokeError(
            `marmeon start came up with an S3 default disk and no AWS SDK — it should fail at the start:\n${output}`,
          );
        if (code === 0 || !output.includes(S3_COMMAND))
          throw new SmokeError(
            `marmeon start with an S3 default disk and no AWS SDK ended with ${code}, without "${S3_COMMAND}":\n${output}`,
          );
      } finally {
        writeFileSync(bootstrap, original);
        rmSync(join(app, 'config/storage.ts'), { force: true });
      }
    });

    // ── A blank app with npm (npm's flat node_modules) ──
    await npmApp.step('create-marmeon app-npm --minimal --npm --no-git (install, migrate)', () => {
      scaffold(bin, work, ['app-npm', '--minimal', '--npm', '--no-git'], { tarballs: tarballDir, env: installEnv });
      checkManifest(npmApp.app, 'npm');
      if (existsSync(join(npmApp.app, 'modules/auth')) || existsSync(join(npmApp.app, 'modules/home')))
        throw new SmokeError("--minimal wrote the starter kit's modules.");
      if (!existsSync(join(npmApp.app, 'package-lock.json'))) throw new SmokeError('the npm app has no package-lock.json.');
      if (!existsSync(join(npmApp.app, 'AGENTS.md'))) throw new SmokeError('the npm app has no AGENTS.md.');
      if (existsSync(join(npmApp.app, '.claude/skills')) || existsSync(join(npmApp.app, '.mcp.json')))
        throw new SmokeError('the npm app has agent skills or .mcp.json without --agents.');
      const npmAgents = readFileSync(join(npmApp.app, 'AGENTS.md'), 'utf8');

      if (!npmAgents.includes("`marmeon agents:install` adds the framework's skills") || npmAgents.includes('## Skills'))
        throw new SmokeError('the AGENTS.md of the npm app is not the block for an app without skills.');
    });
    await npmApp.step('marmeon doctor --json → ok, every check passed', () => npmApp.doctor(DOCTOR_CHECKS));
    await npmApp.step("marmeon build without .env, the framework's stylesheet linked", () => {
      npmApp.buildWithoutEnv();
      checkStyles(npmApp.app, ['marmeon-layer']);
    });
    // The README's way on a developer's machine: `npm run build` next to the .env of .env.example (NODE_ENV=development) —
    // the browser code must still be production's: no development branch, no devtools hook.
    await npmApp.step(
      'npm run build with the development .env → a production client (no development branch in dist/client)',
      () => {
        if (!/^NODE_ENV=development$/m.test(readFileSync(join(npmApp.app, '.env'), 'utf8')))
          throw new SmokeError("the app's .env has no NODE_ENV=development (from .env.example).");
        const output = npmApp.run('npm', ['run', 'build']);
        const leaked = developmentBranchesIn(join(npmApp.app, 'dist/client'));

        if (leaked.length > 0)
          throw new SmokeError(
            `npm run build with the development .env built a development client — ${leaked.join(', ')} carry __MARMEON_DEVTOOLS_HOOK__.`,
          );
        if (!output.includes('marmeon build builds for production'))
          throw new SmokeError(`npm run build did not say that it builds for production:\n${output}`);
      },
    );
    // The client is production's unless the environment says development: NODE_ENV=test builds it for production too, and a
    // NODE_ENV that is none of development, test, production builds nothing.
    await npmApp.step(
      'NODE_ENV=test npm run build → a production client; NODE_ENV=staging npm run build → the start error',
      () => {
        const output = npmApp.run('npm', ['run', 'build'], { NODE_ENV: 'test' });
        const leaked = developmentBranchesIn(join(npmApp.app, 'dist/client'));

        if (leaked.length > 0)
          throw new SmokeError(
            `NODE_ENV=test npm run build built a development client — ${leaked.join(', ')} carry __MARMEON_DEVTOOLS_HOOK__.`,
          );
        if (!output.includes('marmeon build with NODE_ENV=test builds for production'))
          throw new SmokeError(`NODE_ENV=test npm run build did not say that it builds for production:\n${output}`);
        const staging = spawnSync('npm', ['run', 'build'], {
          cwd: npmApp.app,
          env: { ...npmApp.env, NODE_ENV: 'staging' },
          encoding: 'utf8',
        });
        const said = `${staging.stdout}${staging.stderr}`;

        if (
          staging.status === 0 ||
          !said.includes('NODE_ENV=staging is not an environment Node knows — set NODE_ENV=production and APP_ENV=staging')
        ) {
          throw new SmokeError(
            `NODE_ENV=staging npm run build should stop with the start error (exit ${staging.status}):\n${said}`,
          );
        }
      },
    );
    // The staging probe: production, named by APP_ENV — and NODE_ENV=staging does not start.
    await npmApp.step(
      'marmeon start with NODE_ENV=production APP_ENV=staging → the start line names it; NODE_ENV=staging → the start error',
      async () => {
        await npmApp.serve(
          '/up',
          async (_base, output) => {
            if (!output().includes('Marmeon in production (APP_ENV=staging) on http://'))
              throw new SmokeError(`the start line does not name APP_ENV=staging:\n${output()}`);
          },
          { APP_ENV: 'staging' },
        );
        const failing = await npmApp.startFailing({ NODE_ENV: 'staging' });

        if (failing.code !== 1 || !failing.output.includes('NODE_ENV=staging is not an environment Node knows')) {
          throw new SmokeError(
            `NODE_ENV=staging marmeon start should stop with the start error (exit ${failing.code}):\n${failing.output}`,
          );
        }
      },
    );
    await npmApp.step('marmeon start → GET /up 200', () => npmApp.serve('/up'));
    const npmTests = await npmApp.step(
      'vitest run',
      () => /Tests\s+(\d+) passed/.exec(npmApp.run(join(npmApp.app, 'node_modules/.bin/vitest'), ['run']))?.[1] ?? '?',
    );

    // Discovery walks node_modules as Node resolves: in npm's flat layout it finds every package pnpm's finds.
    await npmApp.step("marmeon discover (npm) finds what pnpm's finds", () => {
      // The same packages, and in them the same providers and injectable classes (a constructor's types resolve from the package's
      // own dependencies — another place where a lookup could assume pnpm's layout).
      const flat = discoveredPackages(npmApp.marmeon('discover'));
      const missing = discovered.names.filter((name) => !flat.names.includes(name));

      if (missing.length > 0 || flat.names.length !== discovered.names.length || flat.summary !== discovered.summary) {
        throw new SmokeError(
          `discovery in npm's node_modules found ${flat.summary} (${flat.names.join(', ')}), in pnpm's ${discovered.summary} — missing: ${missing.join(', ') || 'none'}`,
        );
      }

      // npm's flat layout puts a package's siblings in the app's node_modules: the versions check finds them there too.
      if (!/✓ packages/.test(npmApp.marmeon('check', '--only=packages')))
        throw new SmokeError('marmeon check --only=packages did not pass in the npm app.');
    });

    const total = ((performance.now() - started) / 1000).toFixed(1);

    console.log(
      `pack:smoke: ${tarballs.size} tarballs outside the monorepo — create-marmeon: the starter kit with pnpm (${tests} tests, doctor, lint, build, start, the notes demo, production install, the drivers: SMTP, Redis, S3 without its SDK) and a blank app with npm (${npmTests} test, doctor, build, start, discovery as with pnpm: ${discovered.summary}): green (${total}s).`,
    );

    return 0;
  } catch (error) {
    if (error instanceof Offline) {
      console.error(
        `pack:smoke: SKIPPED — the third-party packages could not be fetched (no store or cache, no network):\n${error.message.trim().split('\n').slice(-5).join('\n')}`,
      );

      return SKIPPED;
    }

    keep = true;
    console.error(`pack:smoke: ${error instanceof SmokeError ? error.message : (error as Error).stack}`);

    return 1;
  } finally {
    pnpmApp.stopAll();
    npmApp.stopAll();
    leave(work, keep, sampleUser);
  }
}

/** The end of a run: a kept directory is named (and, with the demo's sample user, how to sign in); any other is removed. */
export function leave(work: string, keep: boolean, sampleUser: boolean, log: (line: string) => void = console.log): void {
  if (!keep) {
    rmSync(work, { recursive: true, force: true });

    return;
  }

  log(`pack:smoke: kept ${work}`);
  if (sampleUser)
    log(
      "pack:smoke: sign in to the kept app as test@example.com — the password is the seeder's (modules/auth/seeders/UserSeeder.ts)",
    );
}

/** What `marmeon discover` found: the package names (one per line, indented), sorted, and its summary (packages, providers, classes). */
function discoveredPackages(output: string): { names: string[]; summary: string } {
  const names = output
    .split('\n')
    .filter((line) => /^\s+@?[\w./-]+$/.test(line))
    .map((line) => line.trim())
    .sort();
  const summary = /(\d+ packages, \d+ providers, \d+ injectable classes[^→]*)/.exec(output)?.[1]?.trim();

  if (!summary) throw new SmokeError(`marmeon discover printed no summary:\n${output}`);

  return { names, summary };
}

if (import.meta.main) process.exitCode = await main();
