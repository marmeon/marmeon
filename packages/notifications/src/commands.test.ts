import { MIGRATIONS_LINKED_OUT, migrationsLinkedOut, tree } from '../../../scripts/test/link-refusal.js';
import { createApplication } from '@marmeon/core';
import { existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { resolveConfig, type Resolver } from '@marmeon/core';
import type { Migration } from '@marmeon/database';
import { describe, expect, it } from 'vitest';
import { MakeNotificationsTableCommand, NOTIFICATION_PROOFS_MIGRATION, NOTIFICATIONS_MIGRATION } from './commands.ts';
import { NotificationConfig } from './config.ts';
import { tempDir } from '../../../scripts/test/temp-dir.js';

// The console builds the command through the container, which injects the application.
const application = await createApplication({ root: import.meta.dirname, modules: [], discover: false }, { phase: 'build' });
const command = () => application.container.make(MakeNotificationsTableCommand);

function app(): string {
  const root = tempDir('marmeon-notifications-table-');

  mkdirSync(join(root, 'bootstrap'));
  writeFileSync(
    join(root, 'bootstrap/app.ts'),
    "import { defineApplication } from '@marmeon/core';\nimport auth from '#modules/auth';\n\nexport default defineApplication({ root: '', modules: [auth] });\n",
  );

  return root;
}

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

describe('make:notifications-table', () => {
  it('writes nothing when its migrations directory is a link out of the project', async () => {
    const root = app();
    const { lines, input } = run(root);
    const outside = migrationsLinkedOut(root);
    const before = [tree(root), tree(outside)];

    expect(await command().handle(input)).toBe(1);
    expect(lines).toEqual([MIGRATIONS_LINKED_OUT]);
    expect([tree(root), tree(outside)]).toEqual(before);
  });

  it('writes migrations that run on NOTIFICATIONS_CONNECTION — where the database channel looks', async () => {
    for (const file of [NOTIFICATIONS_MIGRATION, NOTIFICATION_PROOFS_MIGRATION]) {
      const { default: migration } = (await import(file.href)) as { default: Migration };
      const on = async (env: Record<string, string>) => {
        const config = (await resolveConfig([NotificationConfig], env)).get(NotificationConfig);
        const container = { make: () => config } as unknown as Resolver;

        return typeof migration.connection === 'function' ? migration.connection(container) : (migration.connection ?? 'default');
      };

      expect(await on({ NOTIFICATIONS_CONNECTION: 'inbox' }), file.pathname).toBe('inbox');
      expect(await on({}), file.pathname).toBe('default');
    }
  });

  const written = (root: string, suffix: string) =>
    readdirSync(join(root, 'modules/system/migrations')).filter((file) => file.endsWith(suffix));
  const TABLE = '_create_notifications_table.ts';
  const PROOFS = '_create_notification_delivery_proofs_table.ts';

  it('writes both migrations into a new system module, registers the module, and writes neither twice', async () => {
    const root = app();
    const first = run(root);

    expect(await command().handle(first.input)).toBe(0);
    const [migration] = written(root, TABLE);
    const [proofs] = written(root, PROOFS);

    expect(migration).toMatch(/^\d{4}_\d{2}_\d{2}_\d{6}_create_notifications_table\.ts$/);
    expect(proofs).toMatch(/^\d{4}_\d{2}_\d{2}_\d{6}_create_notification_delivery_proofs_table\.ts$/);
    // Exactly the files the package's own tests migrate with — what apps get is what is tested.
    for (const [file, stub] of [
      [migration, NOTIFICATIONS_MIGRATION],
      [proofs, NOTIFICATION_PROOFS_MIGRATION],
    ] as const)
      expect(readFileSync(join(root, 'modules/system/migrations', file!), 'utf8')).toBe(readFileSync(stub, 'utf8'));
    expect(readFileSync(join(root, 'modules/system/index.ts'), 'utf8')).toContain(
      "migrations: new URL('./migrations/', import.meta.url)",
    );
    expect(readFileSync(join(root, 'bootstrap/app.ts'), 'utf8')).toContain("import system from '#modules/system';");
    expect(readFileSync(join(root, 'bootstrap/app.ts'), 'utf8')).toContain('modules: [auth, system]');
    expect(first.lines).toEqual([
      '✓ Created modules/system/index.ts',
      `✓ Created modules/system/migrations/${migration}`,
      '✓ Registered the module in bootstrap/app.ts',
      `✓ Created modules/system/migrations/${proofs}`,
      'Then: marmeon migrate',
    ]);

    const again = run(root, { module: 'inbox' });

    expect(await command().handle(again.input)).toBe(0);
    expect(again.lines).toEqual([
      `modules/system/migrations/${migration} is there — skipped`,
      `modules/system/migrations/${proofs} is there — skipped`,
      '✓ Nothing to publish — every migration of @marmeon/notifications is in your app',
    ]);
    expect(existsSync(join(root, 'modules/inbox'))).toBe(false);
  });

  it('writes only the delivery proofs to an app that has the table of the inbox', async () => {
    const root = app();

    expect(await command().handle(run(root).input)).toBe(0);
    const [migration] = written(root, TABLE);

    unlinkSync(join(root, 'modules/system/migrations', written(root, PROOFS)[0]!));
    const again = run(root);

    expect(await command().handle(again.input)).toBe(0);
    const [proofs] = written(root, PROOFS);

    expect(again.lines).toEqual([
      `modules/system/migrations/${migration} is there — skipped`,
      `✓ Created modules/system/migrations/${proofs}`,
      'Then: marmeon migrate',
    ]);
    expect(written(root, TABLE)).toEqual([migration]);
  });

  it('takes --module=<name> to a module of its own, and refuses a name that leaves modules/', async () => {
    const root = app();

    expect(await command().handle(run(root, { module: '../x' }).input)).toBe(1);
    expect(existsSync(join(root, 'modules'))).toBe(false);
    expect(await command().handle(run(root, { module: 'inbox' }).input)).toBe(0);
    expect(readdirSync(join(root, 'modules/inbox/migrations'))).toHaveLength(2);
  });
});
