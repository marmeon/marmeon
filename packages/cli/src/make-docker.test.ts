import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApplication } from '@marmeon/core';
import { ServerConfig, ServerServiceProvider } from '@marmeon/server';
import { describe, expect, it } from 'vitest';
import { inspectApp } from './commands/make-docker.ts';
import { compose, HEALTHCHECK_SCRIPT, systemdUnits, TESTED_PNPM, type DockerApp } from './docker.ts';
import { tempDir } from '../../../scripts/test/temp-dir.js';

const repo = join(dirname(fileURLToPath(import.meta.url)), '../../..');
const bin = join(repo, 'packages/cli/bin/marmeon.js');

function app(files: Record<string, string | Buffer>): string {
  const root = realpathSync(tempDir('marmeon-docker-'));

  for (const [file, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), content);
  }

  return root;
}

/** A global ignore file of the machine must not hide a missing entry of the app's own. */
const NO_GLOBAL_IGNORE = { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.excludesFile', GIT_CONFIG_VALUE_0: '/dev/null' };

function makeDocker(cwd: string, ...args: string[]) {
  const { MARMEON_CHILD: _child, ...parent } = process.env;
  const result = spawnSync(process.execPath, [bin, 'make:docker', ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...parent, ...NO_GLOBAL_IGNORE, NO_COLOR: '1' },
  });

  return {
    code: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
    file: (name: string) => readFileSync(join(cwd, name), 'utf8'),
  };
}

const pnpmApp = () =>
  app({
    'package.json': JSON.stringify({
      name: '@acme/shop',
      packageManager: 'pnpm@12.30.1+sha512.abc',
      dependencies: { '@marmeon/core': 'file:./vendor/fw/core.tgz' },
    }),
    'pnpm-lock.yaml': "lockfileVersion: '9.0'\n",
    'pnpm-workspace.yaml':
      'overrides:\n  "@marmeon/http": "file:./vendor/fw/http.tgz"\n  "left-pad": "file:../outside/left-pad.tgz"\n',
  });

// `marmeon make:docker`: the image, its context, the roles, the proxies.
// Each test runs the CLI as a child process, up to five times: slow on a busy CI runner.
describe('marmeon make:docker', { timeout: 30_000 }, () => {
  it('writes a multi-stage Dockerfile for a pnpm app: pinned pnpm, frozen lockfile, build, production install, non-root, health check, marmeon as the process', () => {
    const root = pnpmApp();
    const result = makeDocker(root);

    expect(result.code).toBe(0);
    expect(result.stdout).toContain('Created Dockerfile');
    const dockerfile = result.file('Dockerfile');

    expect(dockerfile).toContain('ARG NODE_IMAGE=node:26-slim');
    expect(dockerfile).toContain('RUN npm install --global --no-audit --no-fund pnpm@12.30.1\n');
    // The install files and the local packages the lockfile points to come before the install; one outside the context is named.
    expect(dockerfile).toContain(
      'COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./\nCOPY vendor/fw ./vendor/fw\nRUN --mount=type=cache',
    );
    expect(result.stderr).toContain(
      'Local packages outside the app cannot reach the Docker build (its context is the app): ../outside/left-pad.tgz',
    );
    expect(dockerfile).toContain('pnpm install --frozen-lockfile --store-dir /pnpm/store');
    expect(dockerfile).toContain('NODE_ENV=production node_modules/.bin/marmeon build');
    expect(dockerfile).toContain('rm -rf node_modules \\\n && pnpm install --prod --frozen-lockfile');
    expect(dockerfile).toContain('&& node_modules/.bin/marmeon discover');
    expect(dockerfile).toMatch(/ENV NODE_ENV=production HOST=0\.0\.0\.0 PORT=3000/);
    expect(dockerfile).toMatch(/\nUSER node\n/);
    // tini as PID 1: signals passed on, orphans reaped — installed in the final stage, the entrypoint in front of marmeon.
    expect(dockerfile).toContain('apt-get install -y --no-install-recommends tini');
    expect(dockerfile).toContain('ENTRYPOINT ["/usr/bin/tini", "--", "marmeon"]\nCMD ["start"]\n');
    expect(dockerfile).toContain('chown -R node:node storage');
    // The image has no .env: every one stays out of the context — the build needs none, nor a key.
    expect(result.file('.dockerignore')).toMatch(/^\.env\*\n/m);
    expect(result.file('.dockerignore')).not.toContain('!.env.example');
    expect(dockerfile).toContain('RUN NODE_ENV=production node_modules/.bin/marmeon build\n');
    expect(dockerfile).not.toMatch(/APP_KEY=|key:generate|\.env\.example/);
    for (const ignored of ['node_modules', 'dist', '.marmeon', 'storage'])
      expect(result.file('.dockerignore')).toMatch(new RegExp(`^${ignored.replace('.', '\\.')}$`, 'm'));

    const compose = result.file('compose.production.yaml');

    expect(compose).toContain('image: shop');
    expect(compose).not.toMatch(/^\s*init: true/m); // tini is PID 1 already
    expect(compose).toContain("command: ['start']");
    // Every queue: a worker without --queue — no list that forgets a queue.
    expect(compose).toContain("command: ['queue:work']");
    expect(compose).not.toContain("'--queue");
    expect(compose).toContain("command: ['schedule:work']");
    expect(compose.match(/healthcheck:\n {6}disable: true/g)).toHaveLength(2);
    expect(compose).toContain("      - '3000:3000'");
    // The header names the driver the worker's and scheduler's live hints need to reach the web container.
    expect(compose).toContain('LIVE_DRIVER=database in .env.production');
    expect(existsSync(join(root, 'deploy'))).toBe(false);
  });

  it('writes the npm variant for an app with package-lock.json — no pnpm in the image', () => {
    const root = app({ 'package.json': JSON.stringify({ name: 'blog' }), 'package-lock.json': '{}', '.npmrc': 'fund=false\n' });
    const dockerfile = makeDocker(root).file('Dockerfile');

    expect(dockerfile).toContain('COPY package.json package-lock.json .npmrc ./');
    expect(dockerfile).toContain('npm ci --no-audit --no-fund');
    expect(dockerfile).toContain('npm prune --omit=dev');
    expect(dockerfile).not.toContain('pnpm');
  });

  it.each([
    ['pnpm', { 'pnpm-lock.yaml': "lockfileVersion: '9.0'\n" }],
    ['npm', { 'package-lock.json': '{}' }],
  ])(
    '%s: the run stage cannot contain the project .npmrc, and the installs take the registry auth as an optional secret',
    (_name, lock) => {
      const root = app({ 'package.json': JSON.stringify({ name: 'blog' }), ...lock, '.npmrc': 'fund=false\n' });
      const dockerfile = makeDocker(root).file('Dockerfile');
      const [build, ...rest] = dockerfile.split(/^FROM /m).slice(1);
      const run = rest.join('FROM ');
      const runs = build!.split('\n').filter((line) => line.startsWith('RUN --mount=type=cache'));

      expect(runs).toHaveLength(2);
      for (const line of runs) expect(line).toContain('--mount=type=secret,id=npmrc,target=/root/.npmrc');
      expect(dockerfile).not.toContain('required=true');
      // The last instruction of the build stage removes the file; the run stage gets /app only through that stage.
      const last = build!
        .split('\n')
        .filter((line) => !line.startsWith('#') && line !== '')
        .join('\n')
        .split(/\n(?=[A-Z]+ )/)
        .pop()!;

      expect(last).toMatch(
        /&& find \. -path \.\/node_modules -prune -o -name \.npmrc \\\( -type f -o -type l \\\) -exec sh -c '/,
      );
      // A link named .npmrc: its target inside /app goes with it (readlink -f), a directory target stops the build.
      expect(last).toContain('readlink -f "$f"');
      expect(last).toContain('case "$t" in /app/*)');
      expect(last).toContain('[ -d "$t" ]');
      expect(last.trimEnd()).toMatch(/done' _ \{\} \+$/);
      expect(last).toContain('marmeon discover');
      expect(run).toMatch(/^\S/);
      expect(run.split('\n').filter((line) => /^(COPY|ADD)\b/.test(line))).toEqual(['COPY --from=build --chmod=a+rX /app ./']);
      expect(run).not.toContain('.npmrc');
    },
  );

  it('warns when the .npmrc holds a literal credential — naming the key, never the value', () => {
    const token = ['npm', 'x'.repeat(30)].join('_');
    const credentials = (npmrc: string) =>
      makeDocker(app({ 'package.json': JSON.stringify({ name: 'blog' }), 'package-lock.json': '{}', '.npmrc': npmrc }));
    const warned = credentials(
      `fund=false\n//r.example/:_authToken=${token}\n_auth = "${token}"\n//r.example/:_password=${token}\n`,
    );

    expect(warned.code).toBe(0);
    expect(warned.stderr).toContain(
      '.npmrc holds a registry credential (//r.example/:_authToken, _auth, //r.example/:_password)',
    );
    expect(warned.stderr).toContain('docs/deployment#a-private-registry');
    expect(warned.stdout + warned.stderr).not.toContain(token);
    for (const quiet of [
      '//r.example/:_authToken=${NPM_TOKEN}\n',
      'fund=false\n',
      '# //r.example/:_authToken=abc\n; _auth=abc\n',
    ]) {
      expect(credentials(quiet).stderr).not.toContain('registry credential');
    }
  });

  it('warns when the project .npmrc is a link: its target is copied into the image', () => {
    const root = app({
      'package.json': JSON.stringify({ name: 'blog' }),
      'package-lock.json': '{}',
      'config/npmrc.credentials': 'fund=false\n',
    });

    symlinkSync('config/npmrc.credentials', join(root, '.npmrc'));
    const result = makeDocker(root);

    expect(result.code).toBe(0);
    expect(result.stderr).toContain('.npmrc is a link: the Dockerfile deletes its target when that lies inside the app');
    expect(result.file('Dockerfile')).toContain('\\( -type f -o -type l \\)');
  });

  it('refuses an app without a lockfile, two proxies, and existing files without --force', () => {
    expect(makeDocker(app({ 'package.json': '{}' })).stderr).toContain(
      'No lockfile (pnpm-lock.yaml or package-lock.json): install the dependencies first',
    );
    const root = pnpmApp();

    expect(makeDocker(root, '--caddy', '--nginx').stderr).toContain('Choose one proxy: --caddy or --nginx.');
    expect(makeDocker(root).code).toBe(0);
    const again = makeDocker(root);

    expect(again.code).toBe(1);
    expect(again.stderr).toContain(
      'Dockerfile, .dockerignore, compose.production.yaml already exist (use --force to overwrite).',
    );
    expect(makeDocker(root, '--force').code).toBe(0);
  });

  it('warns about an .env.production that git does not ignore', () => {
    const root = pnpmApp();
    const env = { ...process.env, ...NO_GLOBAL_IGNORE };

    spawnSync('git', ['init', '--quiet'], { cwd: root, env });
    writeFileSync(join(root, '.env.production'), 'APP_KEY=\n');
    const warned = makeDocker(root);

    expect(warned.code).toBe(0);
    expect(warned.stderr + warned.stdout).toContain(
      '.env.production holds secrets and git does not ignore it: add `.env*`, `!.env.example` and `!.env.test`',
    );

    spawnSync('git', ['add', '-f', '.env.production'], { cwd: root, env });
    const committed = makeDocker(root, '--force');

    expect(committed.stderr + committed.stdout).toContain('.env.production is committed to git');
    spawnSync('git', ['rm', '--cached', '--quiet', '.env.production'], { cwd: root, env });

    writeFileSync(join(root, '.gitignore'), '.env*\n!.env.example\n');
    const quiet = makeDocker(root, '--force');

    expect(quiet.code).toBe(0);
    expect(quiet.stderr + quiet.stdout).not.toContain('git does not ignore it');
  });

  it('reads a package.json that starts with a byte order mark', () => {
    const manifest = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(JSON.stringify({ name: 'shop' }))]);
    const inspected = inspectApp(app({ 'package.json': manifest, 'pnpm-lock.yaml': '' }));

    if (typeof inspected === 'string') throw new Error(inspected);
    expect(inspected.docker.name).toBe('shop');
  });

  it('pins the tested pnpm when the app names none — the version the repository runs', () => {
    const root = app({ 'package.json': JSON.stringify({ name: 'x' }), 'pnpm-lock.yaml': '' });
    const app_ = inspectApp(root);

    if (typeof app_ === 'string') throw new Error(app_);
    expect(app_.docker.pnpmVersion).toBe(TESTED_PNPM);
    expect(app_.notes[0]).toContain(`package.json names no "packageManager": the Dockerfile pins pnpm@${TESTED_PNPM}`);
    const pinned = (JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8')) as { packageManager: string }).packageManager;

    expect(`pnpm@${TESTED_PNPM}`).toBe(pinned);
  });

  it('--caddy: Caddy in front (h2/h3, TLS), the web container unpublished and trusting it; --nginx: X-Forwarded-* set, buffering off for streams', async () => {
    const caddyRoot = pnpmApp();
    const caddy = makeDocker(caddyRoot, '--caddy');
    const compose = caddy.file('compose.production.yaml');

    expect(compose).toContain('image: caddy:2');
    expect(compose).toContain("      - '443:443/udp'");
    expect(compose).toContain("SERVER_TRUSTED_PROXIES: '*'");
    expect(compose).not.toContain("'3000:3000'");
    const caddyfile = caddy.file('deploy/Caddyfile');

    expect(caddyfile).toContain('{$APP_DOMAIN} {');
    expect(caddyfile).toContain('reverse_proxy web:3000');
    expect(caddyfile).not.toMatch(/^\s*encode/m);
    expect(existsSync(join(caddyRoot, 'deploy/nginx.conf'))).toBe(false);

    const nginx = makeDocker(pnpmApp(), '--nginx');
    const conf = nginx.file('deploy/nginx.conf');

    expect(conf).toContain('server web:3000;');
    expect(conf).toContain('http2 on;');
    expect(conf).toContain('proxy_set_header X-Forwarded-Proto $scheme;');
    // The client's address as nginx sees it — replaced, never appended to the client's own list (the app trusts '*' here).
    expect(conf).toContain('proxy_set_header X-Forwarded-For $remote_addr;');
    expect(conf).not.toContain('X-Forwarded-For $proxy_add_x_forwarded_for');
    expect(conf).toContain('proxy_read_timeout 75s;');
    // nginx closes an idle connection to the app before the app does: the other way round, it would send a request on
    // one the app is just closing — a 502 now and then. The app's default (SERVER_KEEP_ALIVE_TIMEOUT_SECONDS) is longer than nginx's.
    const upstreamIdle = Number(/^\s*keepalive_timeout (\d+)s;/m.exec(conf)?.[1]);
    const app = await createApplication({ root: repo, discover: false, providers: [ServerServiceProvider] }, { env: {} });

    expect(upstreamIdle, 'the template names its keepalive_timeout').toBeGreaterThan(0);
    expect(app.container.make(ServerConfig).keepAliveTimeoutMs).toBeGreaterThan(upstreamIdle * 1000);
    expect(nginx.file('compose.production.yaml')).toContain('image: nginx:mainline-alpine');
  });

  it('--nginx: the bytes of an upload pass without the 8m body limit — every other path keeps it', () => {
    for (const options of [[], ['--systemd']]) {
      const conf = makeDocker(pnpmApp(), '--nginx', ...options).file('deploy/nginx.conf');
      const locations = [...conf.matchAll(/^\tlocation (?:\^~ )?(\S+) \{\n([\s\S]*?)^\t\}$/gm)].map(([, path, body]) => ({
        path,
        body: body!,
      }));

      expect(locations.map((location) => location.path)).toEqual(['/_marmeon/uploads/', '/']);
      const [uploads, rest] = locations;

      expect(uploads!.body).toContain('client_max_body_size 0;');
      expect(uploads!.body).toContain('proxy_request_buffering off;');
      expect(conf).toContain('location ^~ /_marmeon/uploads/ {');
      expect(uploads!.body).toMatch(/limit_except PUT \{\n\t+deny all;/);
      expect(uploads!.body).toContain('proxy_pass http://marmeon;');
      // The headers that tell the app who is asking are the same in both.
      for (const header of [
        'X-Forwarded-For $remote_addr',
        'X-Forwarded-Proto $scheme',
        'X-Forwarded-Host $host',
        'Host $host',
      ]) {
        expect(uploads!.body).toContain(`proxy_set_header ${header};`);
      }

      expect(rest!.body).not.toContain('client_max_body_size');
      // Only the upload location lifts the limit; the server block keeps 8m for everything else.
      expect(conf.match(/client_max_body_size/g)).toHaveLength(2);
      expect(conf).toMatch(/^\tclient_max_body_size 8m;$/m);
    }
  });

  it('--nginx: 16k for the status line and headers of an answer, at the server level of the 443 block only', () => {
    for (const options of [[], ['--systemd']]) {
      const conf = makeDocker(pnpmApp(), '--nginx', ...options).file('deploy/nginx.conf');
      const tls = conf.slice(conf.indexOf('listen 443'));
      const plain = conf.slice(0, conf.indexOf('listen 443'));
      const locations = [...conf.matchAll(/^\tlocation (?:\^~ )?(\S+) \{\n([\s\S]*?)^\t\}$/gm)].map(([, , body]) => body!);

      expect(locations).toHaveLength(2);
      for (const line of ['proxy_buffer_size 16k;', 'proxy_buffers 8 16k;']) {
        expect(conf.split(line)).toHaveLength(2);
        expect(tls).toMatch(new RegExp(`^\\t${line}$`, 'm'));
        expect(plain).not.toContain(line);
        for (const body of locations) expect(body).not.toContain(line);
      }
    }
  });

  it("gives the scheduler more time to stop than its runs get: schedule:work's --stop-timeout (30 s) and its exit 10 s plus the provider limit (10 s) later fit in", () => {
    const shop: DockerApp = {
      name: 'shop',
      packageManager: 'pnpm',
      pnpmVersion: TESTED_PNPM,
      installFiles: [],
      localPackages: [],
    };
    // schedule:work drains for --stop-timeout (30 s by default), then frees the runs' locks; a run that hangs ends the process 10 s plus APP_SHUTDOWN_TIMEOUT_SECONDS later.
    const graceOf = (text: string, service: string) =>
      Number(new RegExp(`\\n  ${service}:\\n(?:    .*\\n)*?    stop_grace_period: (\\d+)s`).exec(text)?.[1]);

    expect(graceOf(compose(shop, {}), 'scheduler')).toBeGreaterThan(30 + 10 + 10);
    expect(Number(/^TimeoutStopSec=(\d+)$/m.exec(systemdUnits(shop).scheduler)?.[1])).toBeGreaterThan(30 + 10 + 10);
  });

  it('--systemd: a unit per role (restart, TimeoutStopSec, loopback + trusted proxy for the web) — the proxy then on the host', () => {
    const result = makeDocker(pnpmApp(), '--systemd', '--caddy');
    const web = result.file('deploy/systemd/web.service');

    expect(web).toContain('ExecStart=/srv/shop/node_modules/.bin/marmeon start');
    expect(web).toContain('Environment=HOST=127.0.0.1 PORT=3000 SERVER_TRUSTED_PROXIES=127.0.0.1');
    expect(web).toContain('TimeoutStopSec=35');
    expect(web).toContain('ReadWritePaths=/srv/shop/storage');
    expect(result.file('deploy/systemd/worker.service')).toMatch(
      /^ExecStart=\/srv\/shop\/node_modules\/\.bin\/marmeon queue:work$/m,
    );
    expect(result.file('deploy/systemd/worker.service')).toContain('Restart=always');
    expect(result.file('deploy/systemd/scheduler.service')).toContain('marmeon schedule:work');
    for (const role of ['web', 'worker', 'scheduler'])
      expect(result.file(`deploy/systemd/${role}.service`)).toContain('LIVE_DRIVER=database');
    // Each unit names the file it is copied to after its role's key — never with a space ("shop-web server.service").
    for (const role of ['web', 'worker', 'scheduler']) {
      const unit = result.file(`deploy/systemd/${role}.service`);

      expect(unit).toContain(`Copy to /etc/systemd/system/shop-${role}.service, then`);
      expect(unit).toMatch(new RegExp(`^#   systemctl daemon-reload && systemctl enable --now shop-${role}$`, 'm'));
    }

    expect(result.file('deploy/Caddyfile')).toContain('reverse_proxy 127.0.0.1:3000');
    // Compose then publishes the web server on loopback for the host's proxy, and runs no proxy of its own.
    expect(result.file('compose.production.yaml')).toContain("- '127.0.0.1:3000:3000'");
    expect(result.file('compose.production.yaml')).not.toContain('caddy:2');
  });
});

// The image's HEALTHCHECK: healthy on 200 from /up only — a draining server (503) or none at all is unhealthy.
describe('the health check of the image', () => {
  async function serve(status: number): Promise<Server> {
    const server = createServer((req, res) => {
      res.statusCode = req.url === '/up' ? status : 404;
      res.end();
    });

    server.listen(0, '127.0.0.1');
    await once(server, 'listening');

    return server;
  }

  async function check(port: number, env: Record<string, string> = {}): Promise<number | null> {
    const child = spawn(process.execPath, ['-e', HEALTHCHECK_SCRIPT], {
      env: { PATH: process.env.PATH, PORT: String(port), ...env },
      stdio: 'ignore',
    });
    const [code] = (await once(child, 'exit')) as [number | null];

    return code;
  }

  it('exits 0 for 200, 1 for 503, 1 when nothing listens; follows PORT and SERVER_HEALTH_PATH', async () => {
    const up = await serve(200);
    const draining = await serve(503);

    try {
      expect(await check((up.address() as AddressInfo).port)).toBe(0);
      expect(await check((draining.address() as AddressInfo).port)).toBe(1);
      expect(await check((up.address() as AddressInfo).port, { SERVER_HEALTH_PATH: '/healthz' })).toBe(1);
      const closed = (draining.address() as AddressInfo).port;

      draining.close();
      await once(draining, 'close');
      expect(await check(closed)).toBe(1);
    } finally {
      up.close();
    }
  });

  it('checks nothing with SERVER_HEALTH_PATH=off: no server answers there, the container stays healthy', async () => {
    const server = await serve(200);
    const port = (server.address() as AddressInfo).port;

    server.close();
    await once(server, 'close');
    expect(await check(port, { SERVER_HEALTH_PATH: 'off' })).toBe(0);
    // An empty SERVER_HEALTH_PATH counts as missing: /up as without it.
    expect(await check(port, { SERVER_HEALTH_PATH: '' })).toBe(1);
  });

  it('is the command in the Dockerfile', () => {
    const root = pnpmApp();

    makeDocker(root);
    expect(readFileSync(join(root, 'Dockerfile'), 'utf8')).toContain(`CMD ["node", "-e", ${JSON.stringify(HEALTHCHECK_SCRIPT)}]`);
  });
});
