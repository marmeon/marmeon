import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, readdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it, onTestFinished } from 'vitest';
import { tempDir } from '../../../scripts/test/temp-dir.js';
import { bin, repo } from './__fixtures__/cli.js';
import { OWN, PARTNER, PASSWORD, ROW } from './__fixtures__/crash-preload.mjs';

const fixture = fileURLToPath(new URL('./__fixtures__/fatal-error.ts', import.meta.url));
const preload = new URL('./__fixtures__/crash-preload.mjs', import.meta.url).href;

const REJECTION = '✗ Unhandled rejection, the process ends:';
const EXCEPTION = '✗ Uncaught exception, the process ends:';

/** The fixture's process, with or without the guard. */
function run(variant: 'guard' | 'plain', scenario: string, flags: string[] = []) {
  const result = spawnSync(process.execPath, ['--conditions=@marmeon/source', ...flags, fixture, variant, scenario], {
    encoding: 'utf8',
    timeout: 20_000,
    killSignal: 'SIGKILL',
    env: { PATH: process.env.PATH ?? '', NO_COLOR: '1' },
  });

  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

/** Both processes end with the same code after the same events. */
function same(scenario: string, flags: string[] = []) {
  const plain = run('plain', scenario, flags);
  const guard = run('guard', scenario, flags);

  expect({ status: guard.status, stdout: guard.stdout }).toEqual({ status: plain.status, stdout: plain.stdout });

  return { plain, guard };
}

/** {@link same}, for an error Node prints with its fields: the guard prints it without the marker. */
function masked(scenario: string, status: number, message = 'duplicate key', flags: string[] = [], kind = EXCEPTION) {
  const { plain, guard } = same(scenario, flags);

  expect(guard.status).toBe(status);
  expect(plain.stderr).toContain(ROW);
  expect(guard.stderr).not.toContain(ROW);
  expect(guard.stderr).toContain(message);
  expect(guard.stderr.split('\n')).toContain(kind);
}

describe('the guard around the error that ends a process, beside Node', { timeout: 60_000 }, () => {
  it.each([
    ['an unhandled rejection', 'rejection', REJECTION],
    ['an uncaught exception', 'exception', EXCEPTION],
    ['a frozen error', 'frozen', EXCEPTION],
  ])('ends with the same code and events as Node for %s', (_name, scenario, kind) => {
    masked(scenario, 1, 'duplicate key', [], kind);
  });

  it.each([
    ['3', 'code-3', 3],
    ['0', 'code-0', 0],
    ['undefined', 'code-undefined', 1],
  ])('keeps the exit code %s an exit listener sets', (_name, scenario, status) => {
    masked(scenario, status);
  });

  it('masks when an exit listener throws', () => {
    masked('exit-listener-throws', 1);
  });

  it('masks when an exit listener throws during process.exit(2)', () => {
    masked('exit-listener-throws-in-exit', 2, 'from the exit listener');
  });

  it('masks when an exit listener throws at the natural end', () => {
    masked('exit-listener-throws-at-end', 1, 'from the exit listener');
  });

  it('prints nothing when an exit listener ends the process itself', () => {
    const { guard } = same('exit-listener-exits');

    expect(guard.status).toBe(5);
    expect(guard.stderr).toBe('');
  });

  it('masks what an uncaughtException handler throws', () => {
    masked('handler-throws', 7);
  });

  it('masks what a monitor throws', () => {
    masked('monitor-throws', 7, 'from the monitor');
  });

  // The guard throws a new overflow into Node, which prints that one itself.
  it.each(['overflow-rethrow', 'overflow-new-with-cause'])(
    'prints nothing of the app when a handler throws a stack overflow (%s)',
    (scenario) => {
      const { plain, guard } = same(scenario);

      expect(guard.status).toBe(7);
      expect(plain.stderr).toContain(ROW);
      expect(guard.stderr).not.toContain(ROW);
      expect(guard.stderr).toContain('RangeError: Maximum call stack size exceeded');
    },
  );

  it('says so when Node has no function to ask, and goes on', () => {
    const { status, stderr } = run('guard', 'no-hook');

    expect(stderr).toBe(
      `marmeon: Node.js ${process.version} prints an error that nobody handles itself, with its fields unmasked.\n`,
    );
    expect(status).toBe(0);
  });

  it('hands a stack overflow back to a catch of the app, as Node does', () => {
    const { guard } = same('overflow-caught');

    expect(guard.status).toBe(0);
    expect(guard.stdout).toMatch(/^caught RangeError; alive; /);
    expect(guard.stderr).toBe('');
  });

  it('writes the masked text when app code replaced process.stderr.write', () => {
    masked('replaced-stderr', 1);
  });

  it('ends with code 1 when a long text is never read', async () => {
    const child = spawn(process.execPath, ['--conditions=@marmeon/source', fixture, 'guard', 'large'], {
      env: { PATH: process.env.PATH ?? '' },
      stdio: ['ignore', 'ignore', 'pipe'],
      timeout: 20_000,
      killSignal: 'SIGKILL',
    });

    // Never read.
    child.stderr.pause();
    onTestFinished(() => void child.stderr.destroy());
    expect(await new Promise((resolve) => child.once('exit', resolve))).toBe(1);
  });

  it('starts no line of its own for a line break in a message', () => {
    const { stderr } = run('guard', 'forged-line');

    expect(stderr).toContain('\n  {"level":"info","msg":"forged"}');
    expect(stderr).not.toContain('\n{"level"');
  });

  it.each([
    'handler-before',
    'handler-after',
    'handler-once',
    'handler-from-monitor',
    'handler-of-rejections',
    'capture-callback',
  ])('leaves the process to a handler (%s)', (scenario) => {
    const { guard } = same(scenario);

    expect(guard.status).toBe(0);
    expect(guard.stdout).toMatch(/alive; exit\(0,\w+\); $/);
    expect(guard.stderr).toBe('');
  });

  it('is no listener an error service counts', () => {
    const { guard } = same('listeners');

    expect(guard.stdout).toContain('listeners 0; ');
  });

  it('ends when reallyExit was replaced by app code', () => {
    masked('replaced-exit', 1);
  });

  it('masks under --unhandled-rejections=strict', () => {
    masked('rejection', 1, 'duplicate key', ['--unhandled-rejections=strict'], REJECTION);
  });

  it('still writes the report of --report-uncaught-exception', () => {
    const directory = tempDir('marmeon-fatal-report-');
    const result = run('guard', 'exception', ['--report-uncaught-exception', `--report-directory=${directory}`]);

    expect(result.status).toBe(1);
    expect(readdirSync(directory)).toEqual([expect.stringMatching(/^report\..*\.json$/)]);
  });

  it('writes no report without --report-uncaught-exception', () => {
    const directory = tempDir('marmeon-fatal-report-');

    expect(run('guard', 'exception', [`--report-directory=${directory}`]).status).toBe(1);
    expect(readdirSync(directory)).toEqual([]);
  });

  it('ends with code 1 when nobody reads stderr', async () => {
    const child = spawn(process.execPath, ['--conditions=@marmeon/source', fixture, 'guard', 'exception'], {
      env: { PATH: process.env.PATH ?? '' },
      stdio: ['ignore', 'ignore', 'pipe'],
      timeout: 20_000,
      killSignal: 'SIGKILL',
    });

    child.stderr.destroy();
    expect(await new Promise((resolve) => child.once('exit', resolve))).toBe(1);
  });
});

/** An app of its own with the framework's packages, whose start a preload or a switch of the environment ends. */
function crashingApp(): string {
  const app = realpathSync(tempDir('marmeon-fatal-app-'));
  const packages = ['core', 'encryption', 'http', 'router', 'server', 'cache', 'database', 'scheduler', 'queue'];

  mkdirSync(join(app, 'node_modules/@marmeon'), { recursive: true });
  for (const name of packages) symlinkSync(join(repo, 'packages', name), join(app, 'node_modules/@marmeon', name), 'dir');
  symlinkSync(join(repo, 'packages/cli'), join(app, 'node_modules/marmeon'), 'dir');
  writeFileSync(
    join(app, 'package.json'),
    JSON.stringify({
      type: 'module',
      dependencies: { ...Object.fromEntries(packages.map((name) => [`@marmeon/${name}`, '*'])), marmeon: '*' },
    }),
  );
  mkdirSync(join(app, 'storage'));
  mkdirSync(join(app, 'bootstrap'));
  writeFileSync(
    join(app, 'bootstrap/app.ts'),
    [
      "import { join } from 'node:path';",
      "import { defineApplication, defineModule, Redactor, type Application } from '@marmeon/core';",
      "import type { CommandInput } from 'marmeon';",
      `import { crashError } from ${JSON.stringify(preload)};`,
      'class CrashProvider {',
      '  async boot(app: Application) {',
      "    app.container.make(Redactor).addKeys('ownname');",
      '    if (!process.env.CRASH_IN_BOOT) return;',
      '    void Promise.reject(crashError());',
      '    await new Promise((resolve) => setTimeout(resolve, 5000));',
      '  }',
      '}',
      'class LaterCommand {',
      "  static command = 'later:crash';",
      "  static description = 'Leaves a timer that throws';",
      '  async handle({ output }: CommandInput) {',
      '    setTimeout(() => {',
      '      throw crashError();',
      '    }, 300);',
      "    output.line('command done');",
      '    return 0;',
      '  }',
      '}',
      "export default defineApplication({ root: join(import.meta.dirname, '..'), providers: [CrashProvider], redact: { patterns: [/\\bacme_live_\\d+\\b/] }, modules: [defineModule({ name: 'crash', commands: [LaterCommand] })] });",
      '',
    ].join('\n'),
  );
  mkdirSync(join(app, 'dist/client'), { recursive: true });
  mkdirSync(join(app, 'dist/server'), { recursive: true });
  writeFileSync(join(app, 'dist/client/index.html'), '<!doctype html><html><head></head><body></body></html>\n');
  writeFileSync(join(app, 'dist/server/ssr.js'), "export const render = async () => ({ html: '' });\n");

  return app;
}

describe('a marmeon process that ends through an error', { timeout: 60_000 }, () => {
  let app: string;

  beforeAll(() => {
    app = crashingApp();
  });

  const environment = (env: Record<string, string>) => ({
    PATH: process.env.PATH ?? '',
    NO_COLOR: '1',
    NODE_ENV: 'production',
    APP_KEY: `base64:${Buffer.alloc(32, 3).toString('base64')}`,
    HOST: '127.0.0.1',
    PORT: '0',
    DB_MANAGED: 'false',
    DB_DRIVER: 'sqlite',
    DB_DATABASE: join(app, 'storage/app.sqlite'),
    CACHE_DRIVER: 'memory',
    QUEUE_DRIVER: 'database',
    ...env,
  });

  function marmeon(args: string[], env: Record<string, string>) {
    const result = spawnSync(process.execPath, ['--conditions=@marmeon/source', bin, ...args], {
      cwd: app,
      encoding: 'utf8',
      timeout: 25_000,
      killSignal: 'SIGKILL',
      env: environment(env),
    });

    return { status: result.status, stdout: result.stdout, stderr: result.stderr };
  }

  const crashOnStart = (kind: string) => ({ NODE_OPTIONS: `--import ${preload}`, CRASH: kind, CRASH_ON: 'Marmeon in' });

  function expectMasked(stderr: string) {
    for (const key of ['password', 'partner', 'ownname']) expect(stderr).toContain(`"${key}":"[redacted]"`);
    expect(stderr).not.toContain(ROW);
    expect(stderr).not.toContain(PASSWORD);
    expect(stderr).not.toContain(PARTNER);
    expect(stderr).not.toContain(OWN);
    expect(stderr).toContain('duplicate key value violates unique constraint "users_email"');
    expect(stderr).toContain('"detail":"[redacted]"');
    expect(stderr).toContain('Caused by: ');
    expect(stderr).toMatch(/\n\s+at /);
  }

  it.each([
    ['rejection', REJECTION],
    ['exception', EXCEPTION],
  ])('marmeon start masks an unhandled %s and ends with 1', (kind, line) => {
    const result = marmeon(['start'], crashOnStart(kind));

    expect(result.stderr.split('\n')).toContain(line);
    expectMasked(result.stderr);
    expect(result.status).toBe(1);
  });

  it("masks with the definition's patterns while the app boots", () => {
    const result = marmeon(['start'], { CRASH_IN_BOOT: '1' });

    expect(result.stdout).not.toContain('Marmeon in');
    expect(result.stderr).not.toContain(ROW);
    expect(result.stderr).not.toContain(PASSWORD);
    expect(result.stderr).not.toContain(PARTNER);
    expect(result.stderr).toContain('"partner":"[redacted]"');
    expect(result.stderr).toContain('"password":"[redacted]"');
    expect(result.status).toBe(1);
  });

  it('masks after the command has ended and the app is shut down', () => {
    const result = marmeon(['later:crash'], {});

    expect(result.stdout).toContain('command done');
    expectMasked(result.stderr);
    expect(result.status).toBe(1);
  });

  it('masks in a cluster worker', async () => {
    const child = spawn(process.execPath, ['--conditions=@marmeon/source', bin, 'start', '--workers=1'], {
      cwd: app,
      env: environment({ ...crashOnStart('exception'), CRASH_IN_WORKER: '1' }),
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    const exited = new Promise((resolve) => child.once('exit', resolve));
    let stderr = '';

    onTestFinished(() => void child.kill('SIGKILL'));
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`no crash of a worker:\n${stderr}`)), 25_000);

      child.stderr.on('data', (chunk) => {
        stderr += chunk;
        if (!stderr.includes('\nNode.js ')) return;
        clearTimeout(timer);
        resolve();
      });
    });
    child.kill('SIGTERM');
    await exited;
    expectMasked(stderr);
  });
});
