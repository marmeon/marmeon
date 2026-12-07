import { type SpawnSyncReturns, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { accessSync, chmodSync, constants, existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { tempDir } from './test/temp-dir.js';

const root = join(import.meta.dirname, '..');
const hook = join(root, '.claude/hooks/cloud-session-start.sh');
const archive = 'node-v26.10.0-linux-x64.tar.xz';
const url = `https://nodejs.org/dist/v26.10.0/${archive}`;
const ready = (docker: string) => `Cloud session ready: Node 26.10.0, pnpm 12.9.1, Docker ${docker}. Start test services with 'docker compose up -d --wait <service>'.\n`;

function realTool(name: string): string | undefined {
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    const path = join(dir, name);
    try {
      accessSync(path, constants.X_OK);
      return path;
    } catch {
      // next directory
    }
  }
  return undefined;
}

const sha256 = realTool('sha256sum') ?? realTool('shasum');
const canPack = realTool('tar') !== undefined && sha256 !== undefined && (realTool('xz') !== undefined || spawnSync('tar', ['--version'], { encoding: 'utf8' }).stdout.includes('bsdtar'));
const whenPackable = it.skipIf(!canPack);

// A Node archive whose node, npm and (after "npm i -g --prefix") pnpm are logging stubs; they read STUB_* from the environment.
let tarball = '';
let tarballHash = '';

beforeAll(() => {
  if (!canPack) return;
  const dir = tempDir('marmeon-cloud-hook-archive-');
  const top = join(dir, 'node-v26.10.0-linux-x64');
  mkdirSync(join(top, 'bin'), { recursive: true });
  const script = (name: string, body: string) => {
    writeFileSync(join(top, 'bin', name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(top, 'bin', name), 0o755);
  };
  script('node', 'echo "node $*" >> "$STUB_CALLS"\necho "v${STUB_NODE_VERSION:-26.10.0}"');
  script(
    'npm',
    `echo "npm $*" >> "$STUB_CALLS"
[ "$1 $2 $3" = "i -g --prefix" ] || exit 1
mkdir -p "$4/bin"
cat > "$4/bin/pnpm" <<'PNPM'
#!/bin/sh
echo "pnpm $0 $*" >> "$STUB_CALLS"
case "$1" in
  -v) echo "\${STUB_PNPM_VERSION:-12.9.1}" ;;
  install) [ -z "\${STUB_INSTALL_FAIL:-}" ] ;;
esac
PNPM
chmod +x "$4/bin/pnpm"`,
  );
  tarball = join(dir, archive);
  const packed = spawnSync('tar', ['-cJf', tarball, '-C', dir, 'node-v26.10.0-linux-x64'], { timeout: 30_000 });
  if (packed.status !== 0) throw new Error(`tar -cJf failed: ${String(packed.stderr)}`);
  tarballHash = createHash('sha256').update(readFileSync(tarball)).digest('hex');
});

interface Options {
  uname?: string;
  nvmrc?: string;
  packageManager?: string;
  /** The content of the pinned checksum file; default: the real hash of the fixture archive. */
  pinned?: string;
  /** 'up': the daemon comes up once dockerd runs; 'down': it never does; 'none': no docker binary. */
  docker?: 'up' | 'down' | 'none';
}

/** A project, a HOME and stubbed tools as the only PATH, logging their calls; never the real network or checkout. */
function fixture(options: Options = {}) {
  const dir = tempDir('marmeon-cloud-hook-');
  const home = join(dir, 'home');
  const project = join(dir, 'project');
  const bin = join(dir, 'bin');
  const calls = join(dir, 'calls.log');
  const envFile = join(dir, 'claude-env');
  for (const path of [home, join(project, '.claude/hooks'), bin]) mkdirSync(path, { recursive: true });
  writeFileSync(calls, '');
  writeFileSync(join(project, '.nvmrc'), options.nvmrc ?? '26.10.0\n');
  writeFileSync(join(project, 'package.json'), JSON.stringify({ packageManager: options.packageManager ?? 'pnpm@12.9.1' }, null, 2));
  writeFileSync(join(project, '.claude/hooks/node-linux-x64.sha256'), options.pinned ?? `${tarballHash}  ${archive}\n`);

  // The only tools the hook finds: these stubs and the real tools it needs, so a docker of the machine is never found.
  for (const name of ['bash', 'tar', 'xz', 'sha256sum', 'shasum', 'sed', 'tr', 'grep', 'head', 'cat', 'rm', 'mv', 'mkdir', 'mktemp', 'seq', 'dirname', 'cp', 'touch', 'chmod']) {
    const real = realTool(name);
    if (real !== undefined) symlinkSync(real, join(bin, name));
  }
  const stub = (name: string, body: string) => {
    writeFileSync(join(bin, name), `#!/bin/sh\necho "${name} $*" >> '${calls}'\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  };
  const [system, machine] = (options.uname ?? 'Linux x86_64').split(' ');
  stub('uname', `case "$1" in -s) echo ${system};; -m) echo ${machine};; esac`);
  stub('curl', `while [ $# -gt 0 ]; do [ "$1" = -o ] && { cp '${tarball}' "$2"; break; }; shift; done`);
  stub('nohup', 'exec "$@"');
  // A real, short sleep, so the hook's wait loop neither races the background dockerd nor takes 30 s.
  stub('sleep', `exec '${realTool('sleep') ?? '/bin/sleep'}' 0.05`);
  // A decoy: the hook must use the pnpm of its own Node directory.
  writeFileSync(join(bin, 'pnpm'), `#!/bin/sh\necho "decoy $*" >> '${calls}'\n`);
  chmodSync(join(bin, 'pnpm'), 0o755);
  const up = join(dir, 'docker-up');
  if ((options.docker ?? 'up') !== 'none') {
    stub('docker', `[ "$1" = info ] && [ -e '${up}' ]`);
    stub('dockerd', options.docker === 'down' ? 'exit 1' : `touch '${up}'`);
  }

  return {
    dir,
    home,
    project,
    envFile,
    nodeDir: join(home, '.local/node-26.10.0'),
    run: (env: Record<string, string | undefined> = {}): SpawnSyncReturns<string> => {
      const merged: Record<string, string | undefined> = {
        PATH: bin,
        HOME: home,
        CLAUDE_PROJECT_DIR: project,
        CLAUDE_ENV_FILE: envFile,
        CLAUDE_CODE_REMOTE: 'true',
        NPM_CONFIG_PREFIX: join(dir, 'other-prefix'),
        STUB_CALLS: calls,
        TMPDIR: dir,
        ...env,
      };
      for (const key of Object.keys(merged)) if (merged[key] === undefined) delete merged[key];
      return spawnSync(join(bin, 'bash'), [hook], { cwd: dir, timeout: 10_000, encoding: 'utf8', env: merged as Record<string, string> });
    },
    calls: () => readFileSync(calls, 'utf8').split('\n').filter(Boolean),
    called: (tool: string) => readFileSync(calls, 'utf8').split('\n').filter((line) => line.startsWith(`${tool} `)),
    envLines: () => (existsSync(envFile) ? readFileSync(envFile, 'utf8').split('\n').filter(Boolean) : []),
  };
}

describe('the cloud session hook', () => {
  for (const remote of ['unset', '', 'false', '1', 'TRUE']) {
    it(`does nothing when CLAUDE_CODE_REMOTE is ${remote === 'unset' ? 'not in the environment' : `'${remote}'`}`, () => {
      const f = fixture();
      const result = f.run({ CLAUDE_CODE_REMOTE: remote === 'unset' ? undefined : remote });
      expect(result.status).toBe(0);
      expect(result.stdout).toBe('');
      expect(result.stderr).toBe('');
      expect(readdirSync(f.home)).toEqual([]);
      expect(f.calls()).toEqual([]);
    });
  }

  it('skips on a platform other than linux-x64, before it touches HOME or the network', () => {
    const f = fixture({ uname: 'Darwin arm64' });
    const result = f.run();
    expect(result.status).toBe(0);
    expect(result.stdout).toBe('');
    expect(result.stderr).toBe('cloud-session-start: sets up linux-x64 only, skipped\n');
    expect(readdirSync(f.home)).toEqual([]);
    expect(f.called('curl')).toEqual([]);
  });

  it.each(['v26', '26.10', 'lts/*', '26.10.0.1'])('refuses .nvmrc %j before any download', (nvmrc) => {
    const f = fixture({ nvmrc });
    const result = f.run();
    expect(result.status).toBe(1);
    expect(result.stderr).toBe(`cloud-session-start: .nvmrc must hold an exact version like 26.10.0, got '${nvmrc}'\n`);
    expect(f.called('curl')).toEqual([]);
  });

  it.each(['pnpm@..', 'pnpm@.1.2', 'pnpm@1..2', 'pnpm@12.9', 'npm@12.9.1', 'pnpm@12.9.1x'])('refuses packageManager %j before any download', (packageManager) => {
    const f = fixture({ packageManager });
    const result = f.run();
    expect(result.status).toBe(1);
    expect(result.stderr).toBe('cloud-session-start: package.json packageManager must be pnpm@X.Y.Z\n');
    expect(f.called('curl')).toEqual([]);
  });

  it('refuses a pinned checksum that names another version than .nvmrc', () => {
    const f = fixture({ pinned: `${'a'.repeat(64)}  node-v26.9.0-linux-x64.tar.xz\n` });
    const result = f.run();
    expect(result.status).toBe(1);
    expect(result.stderr).toBe(`cloud-session-start: .claude/hooks/node-linux-x64.sha256 does not pin ${archive}, update the pinned checksum\n`);
    expect(f.called('curl')).toEqual([]);
  });

  it.each([
    ['a short hash', `${'a'.repeat(63)}  ${archive}\n`],
    ['a hash that is not hex', `${'g'.repeat(64)}  ${archive}\n`],
    ['a hash in capitals', `${'A'.repeat(64)}  ${archive}\n`],
    ['an extra line', `${'a'.repeat(64)}  ${archive}\n${'b'.repeat(64)}  ${archive}\n`],
    ['one space between hash and name', `${'a'.repeat(64)} ${archive}\n`],
  ])('refuses a pin file with %s before any download', (_name, pinned) => {
    const f = fixture({ pinned });
    const result = f.run();
    expect(result.status).toBe(1);
    expect(result.stderr).toBe(`cloud-session-start: .claude/hooks/node-linux-x64.sha256 does not pin ${archive}, update the pinned checksum\n`);
    expect(f.called('curl')).toEqual([]);
  });

  whenPackable('unpacks nothing and leaves nothing behind when the archive does not match the pinned checksum', () => {
    const f = fixture({ pinned: `${'b'.repeat(64)}  ${archive}\n` });
    const result = f.run();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`cloud-session-start: checksum mismatch for ${archive}, nothing unpacked\n`);
    expect(f.called('curl')).toHaveLength(1);
    expect(existsSync(f.nodeDir)).toBe(false);
    expect(readdirSync(join(f.home, '.local'))).toEqual([]);
    expect(existsSync(f.envFile)).toBe(false);
    expect(f.called('npm')).toEqual([]);
  });

  whenPackable('downloads only the pinned archive, over https only', () => {
    const f = fixture();
    expect(f.run().status).toBe(0);
    const curls = f.called('curl');
    expect(curls).toHaveLength(1);
    expect(curls[0]).toContain("--proto =https --proto-redir =https");
    expect(curls[0]!.endsWith(` ${url}`)).toBe(true);
    expect(curls[0]).not.toContain('SHASUMS256');
  });

  whenPackable('sets up Node and pnpm in its own directory and installs with that pnpm', () => {
    const f = fixture();
    const result = f.run();
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toBe(ready('yes'));
    expect(f.calls()).toContain(`npm i -g --prefix ${f.nodeDir} pnpm@12.9.1`);
    expect(f.calls()).toContain(`pnpm ${f.nodeDir}/bin/pnpm install --frozen-lockfile`);
    expect(f.called('decoy')).toEqual([]);
    expect(f.envLines()).toEqual([`export PATH="${f.nodeDir}/bin:$PATH"`]);
    expect(f.called('dockerd')).toHaveLength(1);
  });

  whenPackable('downloads, installs and starts nothing a second time, and keeps one PATH line', () => {
    const f = fixture();
    expect(f.run().status).toBe(0);
    const before = f.calls().length;
    const second = f.run();
    expect(second.status, second.stderr).toBe(0);
    expect(second.stdout).toBe(ready('yes'));
    const added = f.calls().slice(before);
    expect(added.filter((line) => /^(curl|npm|dockerd|decoy) /.test(line))).toEqual([]);
    expect(added).toContain(`pnpm ${f.nodeDir}/bin/pnpm install --frozen-lockfile`);
    expect(f.envLines()).toEqual([`export PATH="${f.nodeDir}/bin:$PATH"`]);
  });

  whenPackable.each([
    ['Node reports another version', { STUB_NODE_VERSION: '26.9.0' }],
    ['pnpm reports another version after the install', { STUB_PNPM_VERSION: '12.0.0' }],
    ['the install fails', { STUB_INSTALL_FAIL: '1' }],
  ])('exits 1 and leaves the PATH of the session alone when %s', (_name, env) => {
    const f = fixture();
    const result = f.run(env);
    expect(result.status).toBe(1);
    expect(result.stdout).toBe('');
    expect(existsSync(f.envFile)).toBe(false);
  });

  whenPackable('says Docker no, and still succeeds, when there is no docker binary', () => {
    const f = fixture({ docker: 'none' });
    const result = f.run();
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toBe(ready('no'));
    expect(f.called('dockerd')).toEqual([]);
  });

  whenPackable('warns, says Docker no, and still succeeds, when the daemon does not come up', () => {
    const f = fixture({ docker: 'down' });
    const result = f.run();
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toBe(ready('no'));
    expect(result.stderr).toContain(`cloud-session-start: Docker did not start (see ${f.dir}/dockerd.log); the session runs without database suites\n`);
    expect(existsSync(join(f.dir, 'dockerd.log'))).toBe(true);
    expect(f.called('dockerd')).toHaveLength(1);
  });

  it('is wired as the only SessionStart hook, for every source, pointing at an executable script', () => {
    const settings = JSON.parse(readFileSync(join(root, '.claude/settings.json'), 'utf8')) as unknown;
    expect(settings).toEqual({
      hooks: { SessionStart: [{ hooks: [{ type: 'command', command: '"$CLAUDE_PROJECT_DIR"/.claude/hooks/cloud-session-start.sh', timeout: 600 }] }] },
    });
    expect(() => accessSync(hook, constants.X_OK)).not.toThrow();
  });

  it('pins the checksum of the .nvmrc version', () => {
    const version = readFileSync(join(root, '.nvmrc'), 'utf8').trim();
    expect(readFileSync(join(root, '.claude/hooks/node-linux-x64.sha256'), 'utf8')).toMatch(new RegExp(`^[0-9a-f]{64}  node-v${version.replaceAll('.', '\\.')}-linux-x64\\.tar\\.xz\\n$`));
  });

  it('is not ignored by git, with its settings file and checksum', () => {
    for (const file of ['.claude/settings.json', '.claude/hooks/cloud-session-start.sh', '.claude/hooks/node-linux-x64.sha256']) {
      const result = spawnSync('git', ['check-ignore', file], { cwd: root, timeout: 10_000, encoding: 'utf8' });
      expect(result.stdout, file).toBe('');
      expect(result.status, file).toBe(1);
    }
  });
});
