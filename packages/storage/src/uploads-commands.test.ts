import { MIGRATIONS_LINKED_OUT, migrationsLinkedOut, tree } from '../../../scripts/test/link-refusal.js';
import { createApplication } from '@marmeon/core';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { MakeUploadsTableCommand, PruneUploadsCommand, UPLOADS_MIGRATION } from './uploads/commands.ts';
import { tempDir } from '../../../scripts/test/temp-dir.js';

// The console builds the command through the container, which injects the application.
const application = await createApplication({ root: import.meta.dirname, modules: [], discover: false }, { phase: 'build' });
const command = () => application.container.make(MakeUploadsTableCommand);

function run(root: string, options: Record<string, string> = {}) {
  const lines: string[] = [];
  const output = {
    success: (line: string) => lines.push(`✓ ${line}`),
    error: (line: string) => lines.push(`✗ ${line}`),
    warn: (line: string) => lines.push(`! ${line}`),
    line: (line = '') => lines.push(line),
  };

  return { lines, input: { root, args: [], options, output, spawn: async () => 0 } as never };
}

describe('make:uploads-table', () => {
  it('writes nothing when its migrations directory is a link out of the project', async () => {
    const root = tempDir('marmeon-uploads-table-');
    const { lines, input } = run(root);
    const outside = migrationsLinkedOut(root);
    const before = [tree(root), tree(outside)];

    expect(await command().handle(input)).toBe(1);
    expect(lines).toEqual([MIGRATIONS_LINKED_OUT]);
    expect([tree(root), tree(outside)]).toEqual(before);
  });

  it('writes the migration of temporary_uploads into the system module, next to the cache and session tables', async () => {
    const root = tempDir('marmeon-uploads-table-');

    mkdirSync(join(root, 'modules/system/migrations'), { recursive: true });
    writeFileSync(
      join(root, 'modules/system/index.ts'),
      "import { defineModule } from '@marmeon/core';\n\nexport default defineModule({ name: 'system', migrations: new URL('./migrations/', import.meta.url) });\n",
    );
    writeFileSync(join(root, 'modules/system/migrations/2026_10_02_195920_create_cache_table.ts'), '');

    const first = run(root);

    expect(await command().handle(first.input)).toBe(0);
    const migration = readdirSync(join(root, 'modules/system/migrations')).find((file) =>
      file.endsWith('_create_temporary_uploads_table.ts'),
    )!;

    expect(migration).toMatch(/^\d{4}_\d{2}_\d{2}_\d{6}_create_temporary_uploads_table\.ts$/);
    const contents = readFileSync(join(root, 'modules/system/migrations', migration), 'utf8');

    // Exactly the file the package's own tests migrate with; the table follows UPLOADS_CONNECTION (infrastructure).
    expect(contents).toBe(readFileSync(UPLOADS_MIGRATION, 'utf8'));
    expect(contents).toContain('connection: uploadsTableConnection');
    expect(first.lines).toEqual([`✓ Created modules/system/migrations/${migration}`, 'Then: marmeon migrate']);

    const again = run(root);

    expect(await command().handle(again.input)).toBe(0);
    expect(again.lines).toEqual([
      `modules/system/migrations/${migration} is there — skipped`,
      '✓ Nothing to publish — every migration of @marmeon/storage is in your app',
    ]);
  });

  it('takes --module=<name> to a module of its own, and refuses a name that leaves modules/', async () => {
    const root = tempDir('marmeon-uploads-table-');

    expect(await command().handle(run(root, { module: '../x' }).input)).toBe(1);
    expect(existsSync(join(root, 'modules'))).toBe(false);
    expect(await command().handle(run(root, { module: 'files' }).input)).toBe(0);
    expect(readdirSync(join(root, 'modules/files/migrations'))).toHaveLength(1);
  });
});

describe('uploads:prune with a disk whose error quotes a secret', () => {
  const password = ['hunter2', 'pass', 'word'].join('-');
  const token = ['tenant', 'value', '4711'].join('-');
  const thrown = new Error(`connect https://app:${password}@disk.internal refused, tenant_ref=${token}`);
  // `tenant_ref` is a name the app added: only the app's own redactor knows it. The text ends with its value, so the sentence
  // around it stays whole only when the foreign text is masked before it is embedded.
  const masked = 'connect https://app:***@disk.internal refused, tenant_ref=[redacted]';
  const clean = { listed: true, deleted: 0, failed: 0 };

  async function prune(outcome: Record<string, unknown>): Promise<string[]> {
    const app = await createApplication(
      { root: import.meta.dirname, modules: [], discover: false, redact: { keys: ['tenant_ref'] } },
      { phase: 'build' },
    );
    const uploads = {
      prune: async () => ({ pruned: 0, waiting: 0, failed: 0, elsewhere: new Map(), orphans: clean, ...outcome }),
    };
    const command = new PruneUploadsCommand(uploads as never, { now: () => 0 } as never, { lifetimeMinutes: 60 } as never, app);
    const { lines, input } = run(import.meta.dirname);

    await command.handle(input);

    return lines.filter((line) => !line.startsWith('✓'));
  }

  it('masks it for a file it could not delete', async () => {
    expect(await prune({ failed: 1, error: thrown })).toEqual([
      `✗ 1 temporary upload keeps its row: its file could not be deleted (${masked}). The next uploads:prune tries again.`,
    ]);
  });

  it('names an error without a string form', async () => {
    expect(await prune({ failed: 1, error: Object.create(null) })).toEqual([
      '✗ 1 temporary upload keeps its row: its file could not be deleted (an error). The next uploads:prune tries again.',
    ]);
  });

  it('masks it for a file without a row it could not delete', async () => {
    expect(await prune({ orphans: { ...clean, failed: 1, error: thrown } })).toEqual([
      `✗ 1 file without a row stays on the uploads disk: its age could not be read or it could not be deleted (${masked}). The next uploads:prune tries again.`,
    ]);
  });

  it('masks it for a disk it could not list', async () => {
    expect(await prune({ orphans: { ...clean, listed: false, error: thrown } })).toEqual([
      `✗ The uploads disk could not be listed (${masked}): files without a row stay until a later uploads:prune.`,
    ]);
  });

  it('masks it for disks whose storage could not be compared', async () => {
    const skipped = { reason: 'its storage could not be compared with the other disks', cause: thrown.message };

    expect(await prune({ orphans: { ...clean, skipped } })).toEqual([
      `! Files without a row were not swept from the uploads disk: its storage could not be compared with the other disks (${masked}). Give uploads a disk of their own (UPLOADS_DISK) to sweep it.`,
    ]);
  });
});
