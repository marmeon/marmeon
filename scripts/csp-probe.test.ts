import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { tempDir } from './test/temp-dir.js';

it('builds and starts in production, and migrates and seeds only the throwaway SQLite files', () => {
  const app = tempDir('marmeon-csp-probe-test-');
  const bin = join(app, 'node_modules', '.bin');

  mkdirSync(bin, { recursive: true });
  const calls = join(app, 'calls');

  writeFileSync(
    join(bin, 'marmeon'),
    `#!/usr/bin/env node
const { appendFileSync } = require('node:fs');
const { DB_DRIVER, DB_DATABASE, SYSTEM_DB_DATABASE, NODE_ENV, HOST, PORT, CACHE_DRIVER, SESSION_DRIVER } = process.env;
appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ args: process.argv.slice(2), DB_DRIVER, DB_DATABASE, SYSTEM_DB_DATABASE, NODE_ENV, HOST, PORT, CACHE_DRIVER, SESSION_DRIVER }) + '\\n');
if (process.argv[2] === 'start') process.exitCode = 7;
`,
    { mode: 0o755 },
  );
  const run = spawnSync(
    process.execPath,
    [
      join(import.meta.dirname, 'csp-probe.ts'),
      '--app',
      app,
      '--build',
      '--throwaway',
      '--chrome',
      process.execPath,
      '--env',
      'DB_DRIVER=pgsql',
      '--env',
      'DB_DATABASE=app.sqlite',
      '--env',
      'SYSTEM_DB_DATABASE=system.sqlite',
      '--env',
      'NODE_ENV=test',
      '--env',
      'HOST=0.0.0.0',
      '--env',
      'PORT=3000',
      '--env',
      'CACHE_DRIVER=redis',
      '--env',
      'SESSION_DRIVER=redis',
    ],
    { env: { ...process.env, DB_DRIVER: 'pgsql', DB_URL: 'postgres://audit@database.invalid/app' }, encoding: 'utf8' },
  );

  expect(run.stderr).toContain('marmeon start exited with 7');
  expect(run.status).toBe(1);

  const commands = readFileSync(calls, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));

  expect(commands.map(({ args, NODE_ENV }) => [args, NODE_ENV])).toEqual([
    [['build'], 'production'],
    [['migrate', '--no-types'], 'development'],
    [['db:seed'], 'development'],
    [['start'], 'production'],
  ]);
  const database = commands[0].DB_DATABASE as string;
  const system = commands[0].SYSTEM_DB_DATABASE as string;

  expect(database).toMatch(/marmeon-csp-probe-db-[^/]+\/database\.sqlite$/);
  expect(system).toBe(database.replace(/database\.sqlite$/, 'system.sqlite'));
  for (const command of commands) {
    expect(command).toMatchObject({
      DB_DRIVER: 'sqlite',
      DB_DATABASE: database,
      SYSTEM_DB_DATABASE: system,
      CACHE_DRIVER: 'memory',
      SESSION_DRIVER: 'memory',
    });
  }

  expect(commands.at(-1)).toMatchObject({ HOST: '127.0.0.1', PORT: '0' });
});
