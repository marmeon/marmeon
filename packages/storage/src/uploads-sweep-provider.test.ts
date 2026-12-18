import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Clock, createApplication, type Application, type ConfigDefinition } from '@marmeon/core';
import { TestClock } from '@marmeon/core/testing';
import { Connections, DatabaseServiceProvider, sql } from '@marmeon/database';
import { EncryptionServiceProvider, generateKey } from '@marmeon/encryption';
import { HttpServiceProvider } from '@marmeon/http';
import { afterEach, describe, expect, it } from 'vitest';
import { removeDirectories } from './__fixtures__/disks.ts';
import { defineStorage } from './config.ts';
import { StorageFake } from './fake.ts';
import { Storage, StorageServiceProvider, UPLOADS_TABLE } from './index.ts';
import { PruneUploadsCommand } from './uploads/commands.ts';
import { tempDir } from '../../../scripts/test/temp-dir.js';

const DAY = 86_400_000;

describe('uploads:prune of an app that boots the storage provider: the sweep asks the storage first', () => {
  const apps: Application[] = [];

  afterEach(async () => {
    for (const app of apps.splice(0)) await app.shutdown();
    removeDirectories();
  });

  /** An app whose uploads disk is `uploadsDisk`, with the disks of `config`; `fake` swaps the storage as `createTestApp` does. */
  async function boot(uploadsDisk: string, config: ConfigDefinition<unknown>, fake = false) {
    const root = tempDir('marmeon-uploads-sweep-');
    const clock = new TestClock();

    clock.freeze();
    const app = await createApplication(
      {
        root,
        discover: false,
        config: [config],
        providers: [EncryptionServiceProvider, DatabaseServiceProvider, HttpServiceProvider, StorageServiceProvider],
      },
      {
        env: {
          APP_KEY: generateKey(),
          LOG_LEVEL: 'silent',
          DB_MANAGED: 'false',
          DB_DATABASE: join(root, 'app.sqlite'),
          UPLOADS_CONNECTION: 'default',
          UPLOADS_DISK: uploadsDisk,
        },
        override: (container) => {
          container.instance(Clock, clock);
          if (fake) container.instance(Storage, new StorageFake(container));
        },
      },
    );

    apps.push(app);
    await sql`
      create table ${sql.table(UPLOADS_TABLE)} (
        id varchar(36) primary key, session varchar(64) not null, route varchar(200) not null, field varchar(200) not null,
        disk varchar(100) not null, key varchar(255) not null, name varchar(255) not null, max_bytes bigint not null, size bigint,
        created_at bigint not null, expires_at bigint not null, started_at bigint, uploaded_at bigint, consumed_at bigint
      )
    `.execute(app.container.make(Connections).get<any>());

    return { app, root, clock };
  }

  /** A file in the form of an upload key, written two days ago, in `directory`. */
  function oldFile(directory: string) {
    const key = randomUUID();
    const file = join(directory, key);
    const old = new Date(Date.now() - 2 * DAY);

    mkdirSync(directory, { recursive: true });
    writeFileSync(file, 'x');
    utimesSync(file, old, old);

    return file;
  }

  async function prune(app: Application) {
    const lines: string[] = [];
    const output = {
      success: (line: string) => lines.push(`success: ${line}`),
      warn: (line: string) => lines.push(`warn: ${line}`),
      error: (line: string) => lines.push(`error: ${line}`),
    };
    const code = await app.container.make(PruneUploadsCommand).handle({ options: {}, args: [], output } as never);

    return { lines, code };
  }

  const disks = (root: string, uploads: string) =>
    defineStorage({
      default: 'local',
      disks: {
        local: { driver: 'local', root: join(root, 'private') },
        shared: { driver: 'local', root: join(root, 'shared') },
        uploads: { driver: 'local', root: uploads },
      },
    });
  // The root is only known inside `boot`, so the configurations are built from a fixed directory under the system's temp path.
  const base = tempDir('marmeon-uploads-sweep-base-');

  it('an uploads disk of its own is swept: the old file goes and nothing is warned', async () => {
    const { app } = await boot('uploads', disks(base, join(base, 'own')));
    const file = oldFile(join(base, 'own'));

    expect(await prune(app)).toEqual({
      lines: [
        'success: Pruned 0 temporary uploads.',
        'success: Deleted 1 file without a row from the uploads disk (last written more than a day ago).',
      ],
      code: 0,
    });
    expect(existsSync(file)).toBe(false);
  });

  it('the default disk as uploads disk is not swept: the old file stays and the warning says why', async () => {
    const { app } = await boot('local', disks(base, join(base, 'own')));
    const file = oldFile(join(base, 'private'));

    expect(await prune(app)).toEqual({
      lines: [
        'success: Pruned 0 temporary uploads.',
        'warn: Files without a row were not swept from the uploads disk: it is the default disk. Give uploads a disk of their own (UPLOADS_DISK) to sweep it.',
      ],
      code: 0,
    });
    expect(existsSync(file)).toBe(true);
  });

  it('an uploads disk inside the root of another disk is not swept', async () => {
    const { app } = await boot('uploads', disks(base, join(base, 'shared', 'uploads')));
    const file = oldFile(join(base, 'shared', 'uploads'));

    expect(await prune(app)).toEqual({
      lines: [
        'success: Pruned 0 temporary uploads.',
        'warn: Files without a row were not swept from the uploads disk: it shares its directory with the disk "shared". Give uploads a disk of their own (UPLOADS_DISK) to sweep it.',
      ],
      code: 0,
    });
    expect(existsSync(file)).toBe(true);
  });

  describe('with the storage fake of a test app', () => {
    it('asks the configuration: the default disk warns, with no message about an internal failure', async () => {
      const { app } = await boot('local', disks(base, join(base, 'own')), true);
      const { lines, code } = await prune(app);

      expect(code).toBe(0);
      expect(lines).toEqual([
        'success: Pruned 0 temporary uploads.',
        'warn: Files without a row were not swept from the uploads disk: it is the default disk. Give uploads a disk of their own (UPLOADS_DISK) to sweep it.',
      ]);
    });

    it('an uploads disk of its own runs the sweep without a warning', async () => {
      const { app } = await boot('uploads', disks(base, join(base, 'own')), true);

      expect(await prune(app)).toEqual({ lines: ['success: Pruned 0 temporary uploads.'], code: 0 });
    });
  });
});
