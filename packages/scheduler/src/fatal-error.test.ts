import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { tempDir } from '../../../scripts/test/temp-dir.js';

const CLI = fileURLToPath(new URL('../../cli/bin/marmeon.js', import.meta.url));
const APP = fileURLToPath(new URL('./__fixtures__/app/', import.meta.url));
const PRELOAD = new URL('../../cli/src/__fixtures__/crash-preload.mjs', import.meta.url).href;

// A `schedule:work` that runs normally and then ends through an error nobody handles.
describe('the scheduler and an error nobody handles', { timeout: 60_000 }, () => {
  it.each([
    ['rejection', '✗ Unhandled rejection, the process ends:'],
    ['exception', '✗ Uncaught exception, the process ends:'],
  ])('schedule:work masks an unhandled %s and ends with 1', (kind, line) => {
    const directory = tempDir('marmeon-schedule-fatal-');
    const result = spawnSync(process.execPath, ['--conditions=@marmeon/source', CLI, 'schedule:work'], {
      cwd: APP,
      encoding: 'utf8',
      timeout: 25_000,
      killSignal: 'SIGKILL',
      env: {
        PATH: process.env.PATH ?? '',
        NODE_ENV: 'test',
        NO_COLOR: '1',
        APP_NAME: 'Scheduler Fixture',
        DB_MANAGED: 'false',
        DB_DRIVER: 'sqlite',
        DB_DATABASE: join(directory, 'app.sqlite'),
        CACHE_DRIVER: 'memory',
        NODE_OPTIONS: `--import ${PRELOAD}`,
        CRASH: kind,
        CRASH_ON: 'Running the schedule',
      },
    });

    expect(result.stdout).toContain('Running the schedule');
    // Joined as the preload joins them.
    expect(result.stderr).not.toContain(['ROW', 'MARKER'].join(''));
    expect(result.stderr).not.toContain(['CAUSE', 'PASSWORD'].join(''));
    expect(result.stderr).toContain('duplicate key value violates unique constraint "users_email"');
    expect(result.stderr).toContain('"detail":"[redacted]"');
    expect(result.stderr).toContain('"password":"[redacted]"');
    expect(result.stderr.split('\n')).toContain(line);
    expect(result.stderr).toContain('Caused by: ');
    expect(result.status).toBe(1);
  });
});
