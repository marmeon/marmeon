import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { tempDir } from '../../../scripts/test/temp-dir.js';
import { BUILT_IN } from './built-in.ts';
import { CommandArgumentsError, CommandRegistry, type CommandClass } from './command.ts';
import {
  MakeModuleCommand,
  MakeEventCommand,
  MakeListenerCommand,
  MakeMigrationCommand,
  MakeJobCommand,
  MakeNotificationCommand,
  MakeCommandCommand,
  MakeControllerCommand,
  MakeSeederCommand,
} from './commands/make.ts';

const MODULE = `import { defineModule } from '@marmeon/core';

export default defineModule({
  name: 'billing',
});
`;

function app(index = MODULE): { root: string; index: string } {
  const root = tempDir('marmeon-make-register-');

  mkdirSync(join(root, 'modules', 'billing'), { recursive: true });
  const file = join(root, 'modules', 'billing', 'index.ts');

  writeFileSync(file, index);

  return { root, index: file };
}

function run(
  command: { handle(input: any): number | Promise<number> },
  root: string,
  args: string[],
  options: Record<string, unknown> = {},
) {
  const lines: string[] = [];
  const push =
    (prefix: string) =>
    (line = '') =>
      lines.push(`${prefix}${line}`);
  const output = { success: push('✓ '), warn: push('! '), error: push('✗ '), line: push('') };
  const code = command.handle({ root, args, options: { module: 'billing', ...options }, output });

  return { code, lines: lines.map((line) => stripVTControlCharacters(line)) };
}

const job = (root: string, options: Record<string, unknown> = {}) =>
  run(new MakeJobCommand(), root, ['SendInvoiceReminder'], options);
const notification = (root: string, options: Record<string, unknown> = {}) =>
  run(new MakeNotificationCommand(), root, ['InvoiceOverdue'], options);

describe('make:job and make:notification register themselves', () => {
  it('adds the job and its import to the module', () => {
    const { root, index } = app();
    const { code, lines } = job(root);

    expect(code).toBe(0);
    expect(lines).toContain('✓ Registered SendInvoiceReminderJob in modules/billing/index.ts (jobs)');
    const text = readFileSync(index, 'utf8');

    expect(text.match(/import \{ SendInvoiceReminderJob \} from '\.\/jobs\/SendInvoiceReminderJob\.ts';/g)).toHaveLength(1);
    expect(text).toContain('jobs: [SendInvoiceReminderJob]');
  });

  it('leaves the module byte for byte the same on a second run', () => {
    const { root, index } = app();

    job(root);
    const before = readFileSync(index, 'utf8');
    const { lines } = job(root, { force: true });

    expect(readFileSync(index, 'utf8')).toBe(before);
    expect(lines).toContain('SendInvoiceReminderJob is already registered in modules/billing/index.ts');
  });

  it('registers a job and a notification in one module, and appends to a list written out over lines', () => {
    const { root, index } = app(MODULE.replace("  name: 'billing',", "  name: 'billing',\n  jobs: [\n    Other,\n  ],"));

    writeFileSync(index, `import { Other } from './jobs/Other.ts';\n${readFileSync(index, 'utf8')}`);
    job(root);
    notification(root);
    const text = readFileSync(index, 'utf8');

    expect(text).toContain('  jobs: [\n    Other,\n    SendInvoiceReminderJob,\n  ],');
    expect(text).toContain('notifications: [InvoiceOverdueNotification]');
  });

  it('prints the lines and touches nothing with --no-register', () => {
    const { root, index } = app();
    const { code, lines } = notification(root, { 'no-register': true });

    expect(code).toBe(0);
    expect(readFileSync(index, 'utf8')).toBe(MODULE);
    expect(lines).toContain('Register it in modules/billing/index.ts:');
    expect(lines).toContain("  import { InvoiceOverdueNotification } from './notifications/InvoiceOverdueNotification.ts';");
    expect(lines).toContain('  notifications: [InvoiceOverdueNotification]');
  });

  it('falls back to the lines to add when the list is not written out in the module', () => {
    const source = MODULE.replace("  name: 'billing',", "  name: 'billing',\n  jobs: allJobs,");
    const { root, index } = app(source);
    const { code, lines } = job(root);

    expect(code).toBe(0);
    expect(readFileSync(index, 'utf8')).toBe(source);
    expect(
      lines.some((line) => line.startsWith('! Not registered — modules/billing/index.ts: ') && line.endsWith('Add it yourself:')),
    ).toBe(true);
    expect(lines).toContain("  import { SendInvoiceReminderJob } from './jobs/SendInvoiceReminderJob.ts';");
    expect(lines).toContain('  jobs: [SendInvoiceReminderJob]');
  });

  it('names the module file, never an absolute path, when the module has no index.ts', () => {
    const { root, index } = app();

    rmSync(index);
    const { code, lines } = job(root);

    expect(code).toBe(0);
    expect(
      lines.some((line) =>
        line.startsWith('! Not registered — modules/billing/index.ts: modules/billing/index.ts does not exist'),
      ),
    ).toBe(true);
    expect(lines.filter((line) => line.includes(root))).toEqual([]);
  });
});

const listener = (root: string, name = 'SendReceipt', event = 'InvoicePaid', options: Record<string, unknown> = {}) =>
  run(new MakeListenerCommand(), root, [name], { event, ...options });
const migration = (root: string, options: Record<string, unknown> = {}) =>
  run(new MakeMigrationCommand(), root, ['create_invoices_table'], options);

describe('make:listener registers the listener with its event', () => {
  it("follows the module's own event and joins the existing core import", () => {
    const { root, index } = app();

    run(new MakeEventCommand(), root, ['InvoicePaid']);
    const { code, lines } = listener(root);

    expect(code).toBe(0);
    expect(lines).toContain('✓ Registered SendReceipt in modules/billing/index.ts (listeners)');
    const text = readFileSync(index, 'utf8');

    expect(text).toContain("import { defineModule, listen } from '@marmeon/core';");
    expect(text).toContain("import { InvoicePaid } from './events/InvoicePaid.ts';");
    expect(text).toContain('listeners: [listen(InvoicePaid, SendReceipt)]');
    expect(readFileSync(join(root, 'modules', 'billing', 'listeners', 'SendReceipt.ts'), 'utf8')).toContain(
      "import type { InvoicePaid } from '../events/InvoicePaid.ts';",
    );
  });

  it('writes a queued listener with a stable name under --queued', () => {
    const { root } = app();

    run(new MakeEventCommand(), root, ['InvoicePaid']);
    expect(listener(root, 'SendReceiptListener', 'InvoicePaid', { queued: true }).code).toBe(0);
    const text = readFileSync(join(root, 'modules', 'billing', 'listeners', 'SendReceiptListener.ts'), 'utf8');

    expect(text).toContain("static readonly listener = 'billing.send-receipt';");
    expect(text).toContain('static readonly queue = {};');
    expect(text).toContain('handle(payload: EventPayload<typeof InvoicePaid>): void');
  });

  it('follows an event the module already imports from a package, without a second import', () => {
    const { root, index } = app(`import { Registered } from '@marmeon/auth';\n${MODULE}`);

    listener(root, 'Welcome', 'Registered');
    const text = readFileSync(index, 'utf8');

    expect(readFileSync(join(root, 'modules', 'billing', 'listeners', 'Welcome.ts'), 'utf8')).toContain(
      "import type { Registered } from '@marmeon/auth';",
    );
    expect(text.match(/import \{ Registered \}/g)).toHaveLength(1);
    expect(text).toContain('listeners: [listen(Registered, Welcome)]');
  });

  it('points a relative import of the module at the listener folder', () => {
    const { root } = app(`import { AccountDeleted } from '../auth/index.ts';\n${MODULE}`);

    listener(root, 'Farewell', 'AccountDeleted');
    expect(readFileSync(join(root, 'modules', 'billing', 'listeners', 'Farewell.ts'), 'utf8')).toContain(
      "import type { AccountDeleted } from '../../auth/index.ts';",
    );
  });

  it("does not register under a same-named binding that is not the module's own event", () => {
    const source = `import { InvoicePaid } from '@marmeon/auth';\n${MODULE}`;
    const { root, index } = app(source);

    run(new MakeEventCommand(), root, ['InvoicePaid']);
    const { code, lines } = listener(root);

    expect(code).toBe(0);
    expect(readFileSync(index, 'utf8')).toBe(source);
    expect(lines.some((line) => line.startsWith('! Not registered'))).toBe(true);
  });

  it('follows an aliased import of the event', () => {
    const { root, index } = app(`import { Registered as SignedUp } from '@marmeon/auth';\n${MODULE}`);

    listener(root, 'Welcome', 'SignedUp');
    const file = readFileSync(join(root, 'modules', 'billing', 'listeners', 'Welcome.ts'), 'utf8');

    expect(file).toContain("import type { Registered as SignedUp } from '@marmeon/auth';");
    expect(file).toContain('handle(event: SignedUp)');
    expect(readFileSync(index, 'utf8')).toContain('listeners: [listen(SignedUp, Welcome)]');
  });

  it('rewrites a sibling and a parent import for the listener folder', () => {
    const { root } = app(`import { Local } from './events.ts';\n${MODULE}`);

    listener(root, 'A', 'Local');
    expect(readFileSync(join(root, 'modules', 'billing', 'listeners', 'A.ts'), 'utf8')).toContain("from '../events.ts';");
  });

  it('writes nothing for a module that does not parse and has no such event', () => {
    const source = 'export default defineModule({ ;;';
    const { root, index } = app(source);
    const { code, lines } = listener(root);

    expect(code).toBe(1);
    expect(readFileSync(index, 'utf8')).toBe(source);
    expect(existsSync(join(root, 'modules', 'billing', 'listeners', 'SendReceipt.ts'))).toBe(false);
    expect(
      lines.some(
        (line) =>
          line.includes('modules/billing/index.ts does not parse. Fix it and run the command again') && !line.includes('neither'),
      ),
    ).toBe(true);
  });

  it('writes no listener and exits 1 when the event is found nowhere', () => {
    const { root, index } = app();
    const { code, lines } = listener(root);

    expect(code).toBe(1);
    expect(readFileSync(index, 'utf8')).toBe(MODULE);
    expect(existsSync(join(root, 'modules', 'billing', 'listeners'))).toBe(false);
    const message = lines.find((line) =>
      line.includes('InvoicePaid is neither in modules/billing/events/ nor imported by modules/billing/index.ts'),
    );

    expect(message).toContain('make:event');
    expect(message).toContain('import it in modules/billing/index.ts first');
  });

  it('writes no listener under --no-register either when the event is found nowhere', () => {
    const { root } = app();

    expect(listener(root, 'SendReceipt', 'InvoicePaid', { 'no-register': true }).code).toBe(1);
    expect(existsSync(join(root, 'modules', 'billing', 'listeners'))).toBe(false);
  });

  it('is idempotent and keeps two listeners of one event', () => {
    const { root, index } = app();

    run(new MakeEventCommand(), root, ['InvoicePaid']);
    listener(root);
    const before = readFileSync(index, 'utf8');

    expect(listener(root, 'SendReceipt', 'InvoicePaid', { force: true }).lines).toContain(
      'SendReceipt is already registered in modules/billing/index.ts',
    );
    expect(readFileSync(index, 'utf8')).toBe(before);
    listener(root, 'Audit');
    expect(readFileSync(index, 'utf8')).toContain('listeners: [listen(InvoicePaid, SendReceipt), listen(InvoicePaid, Audit)]');
  });
});

describe('make:migration registers the migrations folder once', () => {
  it('adds the property on the first run and nothing on the second', () => {
    const { root, index } = app();
    const first = migration(root);

    expect(first.lines).toContain('✓ Registered the migrations folder in modules/billing/index.ts');
    const text = readFileSync(index, 'utf8');

    expect(text).toContain("migrations: new URL('./migrations/', import.meta.url)");
    const second = migration(root);

    expect(readFileSync(index, 'utf8')).toBe(text);
    expect(second.lines.some((line) => line.includes('already registered') || line.includes('Registered'))).toBe(false);
  });

  it('leaves a module with migrations written another way alone', () => {
    const source = MODULE.replace("  name: 'billing',", "  name: 'billing',\n  migrations: 'modules/billing/migrations',");
    const { root, index } = app(source);
    const { code, lines } = migration(root);

    expect(code).toBe(0);
    expect(readFileSync(index, 'utf8')).toBe(source);
    expect(lines.some((line) => line.startsWith('!') || line.includes('Registered'))).toBe(false);
  });

  it('does not take the word in a comment or a name for the property', () => {
    const source = MODULE.replace(
      "  name: 'billing',",
      "  name: 'billing', // migrations are added later\n  migrationsFolder: 'm',",
    );
    const { root } = app(source);
    const printed = migration(root, { 'no-register': true });

    expect(printed.lines).toContain('Register the directory in the module (once):');
  });

  it('prints nothing for a definition built elsewhere that sets migrations', () => {
    const source =
      "import { defineModule } from '@marmeon/core';\n\nexport default defineModule(build({ migrations: new URL('./migrations/', import.meta.url) }));\n";
    const { root, index } = app(source);
    const { code, lines } = migration(root);

    expect(code).toBe(0);
    expect(readFileSync(index, 'utf8')).toBe(source);
    expect(lines.some((line) => line.startsWith('!') || line.includes('Register'))).toBe(false);
  });

  it('prints the hint with --no-register only while migrations is missing', () => {
    const { root, index } = app();
    const missing = migration(root, { 'no-register': true });

    expect(readFileSync(index, 'utf8')).toBe(MODULE);
    expect(missing.lines).toContain('Register the directory in the module (once):');
    const source = MODULE.replace("  name: 'billing',", "  name: 'billing',\n  migrations: 'm',");

    writeFileSync(index, source);
    const present = migration(root, { 'no-register': true, force: true });

    expect(present.lines.some((line) => line.includes('Register'))).toBe(false);
  });
});

const APP = `import { defineApplication } from '@marmeon/core';
import system from '#modules/system';

export default defineApplication({
  modules: [system],
});
`;

function bootstrapApp(source: string | null = APP): { root: string; file: string } {
  const root = tempDir('marmeon-make-register-');
  const file = join(root, 'bootstrap', 'app.ts');

  if (source !== null) {
    mkdirSync(join(root, 'bootstrap'), { recursive: true });
    writeFileSync(file, source);
  }

  return { root, file };
}

const makeModule = (root: string, name: string, options: Record<string, unknown> = {}) =>
  run(new MakeModuleCommand(), root, [name], options);

describe('make:module writes the table types', () => {
  const withDatabase = (source = APP) => {
    const made = bootstrapApp(source);

    writeFileSync(join(made.root, 'package.json'), JSON.stringify({ dependencies: { '@marmeon/database': '*' } }));

    return made;
  };

  async function runWith(root: string, spawn: (...args: string[]) => Promise<number>, options: Record<string, unknown> = {}) {
    const lines: string[] = [];
    const push =
      (prefix: string) =>
      (line = '') =>
        lines.push(`${prefix}${line}`);
    const output = { success: push('✓ '), warn: push('! '), error: push('✗ '), line: push('') };
    const code = await new MakeModuleCommand().handle({ root, args: ['checkin'], options, output, spawn } as never);

    return { code, lines: lines.map((line) => stripVTControlCharacters(line)) };
  }

  it('runs db:types once the module is registered in an app with a database', async () => {
    const { root } = withDatabase();
    const calls: string[][] = [];
    const { code } = await runWith(root, async (...args) => (calls.push(args), 0));

    expect(code).toBe(0);
    expect(calls).toEqual([['db:types']]);
  });

  it('names the command to run when db:types fails, and still exits 0', async () => {
    const { root } = withDatabase();
    const { code, lines } = await runWith(root, async () => 1);

    expect(code).toBe(0);
    expect(lines).toContain("! Run marmeon db:types before you use Database<'checkin'>.");
  });

  it('prints db:types as the last line to run when the module is left to register by hand', async () => {
    const { root } = withDatabase();
    const calls: string[][] = [];
    const { code, lines } = await runWith(root, async (...args) => (calls.push(args), 0), { 'no-register': true });

    expect(code).toBe(0);
    expect(calls).toEqual([]);
    expect(lines.at(-1)).toBe('  marmeon db:types');
  });

  it('runs nothing without @marmeon/database, or when the module is not registered', async () => {
    const calls: string[][] = [];
    const spawn = async (...args: string[]) => (calls.push(args), 0);

    await runWith(bootstrapApp().root, spawn);
    await runWith(withDatabase().root, spawn, { 'no-register': true });
    await runWith(withDatabase('export default {};\n').root, spawn);
    expect(calls).toEqual([]);
  });
});

describe('make:module registers the module in bootstrap/app.ts', () => {
  it('adds the import after the last one and the module at the end of the list', () => {
    const { root, file } = bootstrapApp();
    const { code, lines } = makeModule(root, 'billing');

    expect(code).toBe(0);
    expect(lines).toContain('✓ Registered the module in bootstrap/app.ts');
    expect(readFileSync(file, 'utf8')).toBe(
      APP.replace(
        "import system from '#modules/system';",
        "import system from '#modules/system';\nimport billing from '#modules/billing';",
      ).replace('[system]', '[system, billing]'),
    );
    makeModule(root, 'shop-cart');
    const text = readFileSync(file, 'utf8');

    expect(text).toContain("import shopCart from '#modules/shop-cart';");
    expect(text).toContain('modules: [system, billing, shopCart]');
  });

  it('imports a module named like a reserved word under a valid name', () => {
    const { root, file } = bootstrapApp();

    makeModule(root, 'let');
    makeModule(root, 'class');
    const text = readFileSync(file, 'utf8');

    expect(text).toContain("import letModule from '#modules/let';");
    expect(text).toContain("import classModule from '#modules/class';");
    expect(text).toContain('modules: [system, letModule, classModule]');
  });

  it('leaves the file byte for byte the same when the module is registered', () => {
    const { root, file } = bootstrapApp();

    makeModule(root, 'billing');
    const before = readFileSync(file, 'utf8');
    const { lines } = makeModule(root, 'billing', { force: true });

    expect(readFileSync(file, 'utf8')).toBe(before);
    expect(lines).toContain('billing is already registered in bootstrap/app.ts');
  });

  it('prints the lines and touches nothing with --no-register', () => {
    const { root, file } = bootstrapApp();
    const { lines } = makeModule(root, 'billing', { 'no-register': true });

    expect(readFileSync(file, 'utf8')).toBe(APP);
    expect(lines).toContain('Register it in bootstrap/app.ts:');
  });

  it('falls back to the lines when the list is not written out', () => {
    const source = APP.replace('[system]', 'allModules');
    const { root, file } = bootstrapApp(source);
    const { code, lines } = makeModule(root, 'billing');

    expect(code).toBe(0);
    expect(readFileSync(file, 'utf8')).toBe(source);
    expect(lines.some((line) => line.startsWith('! Not registered — bootstrap/app.ts:'))).toBe(true);
    expect(lines).toContain('  modules: [..., billing]');
  });

  it('does not register under a name that is already bound to something else', () => {
    const source = APP.replace('import system', "import billing from '#modules/other';\nimport system");
    const { root, file } = bootstrapApp(source);
    const { lines } = makeModule(root, 'billing');

    expect(readFileSync(file, 'utf8')).toBe(source);
    expect(lines.some((line) => line.startsWith('! Not registered'))).toBe(true);
  });

  it('prints the lines without a warning when the app has no bootstrap/app.ts', () => {
    const { root } = bootstrapApp(null);
    const { code, lines } = makeModule(root, 'billing');

    expect(code).toBe(0);
    expect(lines).toContain('Register it in bootstrap/app.ts:');
    expect(lines.some((line) => line.startsWith('!'))).toBe(false);
  });
});

describe('make:module --no-routes', () => {
  it('writes an index.ts without routes and no routes.ts', () => {
    const { root } = bootstrapApp();
    const { code, lines } = makeModule(root, 'billing', { 'no-routes': true });

    expect(code).toBe(0);
    const index = readFileSync(join(root, 'modules/billing/index.ts'), 'utf8');

    expect(index).toContain("name: 'billing',");
    expect(index).not.toContain('routes');
    expect(existsSync(join(root, 'modules/billing/routes.ts'))).toBe(false);
    expect(lines).toContain('✓ Registered the module in bootstrap/app.ts');
  });

  it('refuses --no-routes --force over a module that has a routes.ts, and changes nothing', () => {
    const { root } = bootstrapApp();

    makeModule(root, 'billing');
    const before = readFileSync(join(root, 'modules/billing/index.ts'), 'utf8');
    const { code, lines } = makeModule(root, 'billing', { 'no-routes': true, force: true });

    expect(code).toBe(1);
    expect(lines.join('\n')).toContain('modules/billing/routes.ts exists');
    expect(readFileSync(join(root, 'modules/billing/index.ts'), 'utf8')).toBe(before);
  });

  it('still writes routes.ts and lists it without the option', () => {
    const { root } = bootstrapApp();

    makeModule(root, 'billing');
    expect(readFileSync(join(root, 'modules/billing/index.ts'), 'utf8')).toContain("import routes from './routes.ts';");
    expect(existsSync(join(root, 'modules/billing/routes.ts'))).toBe(true);
  });

  it('combines with --no-register: the module is written, bootstrap/app.ts is not touched', () => {
    const { root, file } = bootstrapApp();
    const { code } = makeModule(root, 'billing', { 'no-routes': true, 'no-register': true });

    expect(code).toBe(0);
    expect(readFileSync(file, 'utf8')).toBe(APP);
    expect(existsSync(join(root, 'modules/billing/routes.ts'))).toBe(false);
  });

  it('makes make:controller print the routes.ts to create instead of writing it', () => {
    const { root } = bootstrapApp();

    makeModule(root, 'billing', { 'no-routes': true });
    const made = run(new MakeControllerCommand(), root, ['ShowInvoice'], { module: 'billing' });
    const text = made.lines.join('\n');

    expect(made.code).toBe(0);
    expect(text).toContain('modules/billing/index.ts lists no routes yet. Create modules/billing/routes.ts:');
    expect(text).toContain('export default defineRoutes((Route) => {');
    expect(text).toContain("Route.get('/…', ShowInvoiceController).name('billing.…');");
    expect(text).toContain("import { ShowInvoiceController } from './controllers/ShowInvoiceController.ts';");
    expect(text).toContain('defineModule({ …, routes })');
    expect(text).not.toContain('Add a route in');
    expect(existsSync(join(root, 'modules/billing/routes.ts'))).toBe(false);
    expect(existsSync(join(root, 'modules/billing/controllers/ShowInvoiceController.ts'))).toBe(true);
  });
});

describe('make:command and make:seeder register themselves', () => {
  const registry = () => new CommandRegistry().add(BUILT_IN, 'marmeon');
  const command = (root: string, args = ['PruneInvoices'], options: Record<string, unknown> = {}, commands = registry()) =>
    run(new MakeCommandCommand(commands), root, args, options);
  const named = (name: string, className: string): CommandClass =>
    ({
      [className]: class {
        static command = name;
        static description = '';
        handle() {}
      },
    })[className] as unknown as CommandClass;
  const seeder = (root: string, args = ['Invoice'], options: Record<string, unknown> = {}) =>
    run(new MakeSeederCommand(), root, args, options);

  it('writes a command named after its module and class, and lists it', () => {
    const { root, index } = app();
    const { code, lines } = command(root);

    expect(code).toBe(0);
    expect(lines).toContain('✓ Registered PruneInvoicesCommand in modules/billing/index.ts (commands)');
    const text = readFileSync(index, 'utf8');

    expect(text).toContain("import { PruneInvoicesCommand } from './commands/PruneInvoicesCommand.ts';");
    expect(text).toContain('commands: [PruneInvoicesCommand]');
    const file = readFileSync(join(root, 'modules/billing/commands/PruneInvoicesCommand.ts'), 'utf8');

    expect(file).toContain("static command = 'billing:prune-invoices';");
    expect(file).toContain("import type { CommandInput } from 'marmeon';");
  });

  it('names the command as asked with --command, and lists it', () => {
    const { root } = app();
    const { code, lines } = command(root, ['PruneInvoices'], { command: 'invoices:prune' });

    expect(code).toBe(0);
    expect(lines).toContain('✓ Registered PruneInvoicesCommand in modules/billing/index.ts (commands)');
    expect(readFileSync(join(root, 'modules/billing/commands/PruneInvoicesCommand.ts'), 'utf8')).toContain(
      "static command = 'invoices:prune';",
    );
    expect(readFileSync(join(root, 'modules/billing/commands/PruneInvoicesCommand.ts'), 'utf8')).not.toContain(
      'billing:prune-invoices',
    );
  });

  it.each(['Prune', 'a b', "x';y", 'a::b', ':a', 'a:', 'list', 'help', 'dev', 'start', '../x'])(
    'refuses --command=%s and writes nothing',
    (name) => {
      const { root, index } = app();

      expect(() => command(root, ['PruneInvoices'], { command: name })).toThrow(CommandArgumentsError);
      expect(existsSync(join(root, 'modules/billing/commands'))).toBe(false);
      expect(readFileSync(index, 'utf8')).toBe(MODULE);
    },
  );

  it('refuses a --command that another command has, and writes nothing', () => {
    const { root } = app();
    const commands = registry().add([named('invoices:prune', 'Other')], 'module shop');
    const { code, lines } = command(root, ['PruneInvoices'], { command: 'invoices:prune' }, commands);

    expect(code).toBe(1);
    expect(lines.some((line) => line.startsWith('✗ invoices:prune is already the name of Other (module shop)'))).toBe(true);
    expect(existsSync(join(root, 'modules/billing/commands'))).toBe(false);
  });

  it('writes a seeder, lists it last and says the order is the list', () => {
    const { root, index } = app(MODULE.replace("  name: 'billing',", "  name: 'billing',\n  seeders: [Other],"));
    const { code, lines } = seeder(root);

    expect(code).toBe(0);
    expect(lines).toContain('✓ Registered InvoiceSeeder in modules/billing/index.ts (seeders)');
    expect(lines.some((line) => line.includes('order of `seeders`') && line.includes('added last'))).toBe(true);
    expect(readFileSync(index, 'utf8')).toContain('seeders: [Other, InvoiceSeeder]');
    expect(readFileSync(join(root, 'modules/billing/seeders/InvoiceSeeder.ts'), 'utf8')).toContain(
      'async handle({ db, factory }: SeedContext)',
    );
  });

  it('is idempotent with --force', () => {
    const { root, index } = app();

    command(root);
    seeder(root);
    const before = readFileSync(index, 'utf8');

    expect(command(root, ['PruneInvoices'], { force: true }).lines).toContain(
      'PruneInvoicesCommand is already registered in modules/billing/index.ts',
    );
    const again = seeder(root, ['Invoice'], { force: true }).lines;

    expect(again).toContain('InvoiceSeeder is already registered in modules/billing/index.ts');
    expect(again.some((line) => line.includes('added last'))).toBe(false);
    expect(readFileSync(index, 'utf8')).toBe(before);
  });

  it('prints the lines and touches nothing with --no-register', () => {
    const { root, index } = app();
    const { lines } = command(root, ['PruneInvoices'], { 'no-register': true });

    expect(readFileSync(index, 'utf8')).toBe(MODULE);
    expect(lines).toContain('  commands: [PruneInvoicesCommand]');
    const printed = seeder(root, ['Invoice'], { 'no-register': true }).lines;

    expect(printed).toContain('  seeders: [InvoiceSeeder]');
    expect(printed.some((line) => line.includes('added last'))).toBe(false);
    expect(readFileSync(index, 'utf8')).toBe(MODULE);
  });

  it('falls back to the lines when the list is not written out', () => {
    const source = MODULE.replace("  name: 'billing',", "  name: 'billing',\n  seeders: allSeeders,");
    const { root, index } = app(source);
    const { code, lines } = seeder(root);

    expect(code).toBe(0);
    expect(readFileSync(index, 'utf8')).toBe(source);
    expect(lines.some((line) => line.startsWith('! Not registered — modules/billing/index.ts: '))).toBe(true);
    expect(lines.some((line) => line.includes('added last'))).toBe(false);
  });

  it('refuses a name that is a built-in command and writes nothing', () => {
    const { root } = app();

    mkdirSync(join(root, 'modules', 'make'), { recursive: true });
    writeFileSync(join(root, 'modules', 'make', 'index.ts'), MODULE.replace('billing', 'make'));
    const { code, lines } = command(root, ['Seeder'], { module: 'make' });

    expect(code).toBe(1);
    expect(lines.some((line) => line.startsWith('✗ make:seeder is already the name of MakeSeederCommand (marmeon)'))).toBe(true);
    expect(existsSync(join(root, 'modules', 'make', 'commands'))).toBe(false);
    expect(readFileSync(join(root, 'modules', 'make', 'index.ts'), 'utf8')).toBe(MODULE.replace('billing', 'make'));
    expect(command(root, ['PruneInvoices']).lines.some((line) => line.startsWith('!') || line.startsWith('✗'))).toBe(false);
  });

  it('refuses the name of an installed package command and writes nothing', () => {
    const { root } = app();
    const auth = join(root, 'modules', 'auth');

    mkdirSync(auth, { recursive: true });
    writeFileSync(join(auth, 'index.ts'), MODULE.replace('billing', 'auth'));
    const commands = registry().add([named('auth:prune-tokens', 'PruneTokensCommand')], 'AuthServiceProvider');
    const { code, lines } = command(root, ['PruneTokens'], { module: 'auth' }, commands);

    expect(code).toBe(1);
    expect(
      lines.some((line) =>
        line.startsWith('✗ auth:prune-tokens is already the name of PruneTokensCommand (AuthServiceProvider)'),
      ),
    ).toBe(true);
    expect(existsSync(join(auth, 'commands'))).toBe(false);
    expect(readFileSync(join(auth, 'index.ts'), 'utf8')).toBe(MODULE.replace('billing', 'auth'));
  });

  it('refuses a name another module of the app already uses and writes nothing', () => {
    const { root, index } = app();
    const commands = registry().add([named('billing:prune-invoices', 'Prune')], 'module other');
    const { code, lines } = command(root, ['PruneInvoices'], {}, commands);

    expect(code).toBe(1);
    expect(lines.some((line) => line.includes('billing:prune-invoices') && line.includes('Prune (module other)'))).toBe(true);
    expect(existsSync(join(root, 'modules', 'billing', 'commands'))).toBe(false);
    expect(readFileSync(index, 'utf8')).toBe(MODULE);
  });

  it('does not take the same class name in another module or a package for a regeneration', () => {
    const { root } = app();
    const elsewhere = registry().add([named('billing:prune-invoices', 'PruneInvoicesCommand')], 'module other');

    expect(command(root, ['PruneInvoices'], {}, elsewhere).code).toBe(1);
    const packaged = registry().add([named('billing:prune-invoices', 'PruneInvoicesCommand')], 'BillingServiceProvider');

    expect(command(root, ['PruneInvoices'], {}, packaged).code).toBe(1);
    expect(existsSync(join(root, 'modules', 'billing', 'commands'))).toBe(false);
  });

  it('regenerates its own listed command with --force', () => {
    const { root } = app();
    const own = registry().add([named('billing:prune-invoices', 'PruneInvoicesCommand')], 'module billing');

    expect(command(root, ['PruneInvoices'], {}, own).code).toBe(1);
    expect(command(root, ['PruneInvoices'], {}, registry()).code).toBe(0);
    expect(command(root, ['PruneInvoices'], { force: true }, own).code).toBe(0);
  });

  it('refuses a listed class of that name that is not the file it would write', () => {
    const { root } = app();
    const listed = registry().add([named('billing:prune-invoices', 'PruneInvoicesCommand')], 'module billing');

    expect(command(root, ['PruneInvoices'], {}, listed).code).toBe(1);
    expect(existsSync(join(root, 'modules', 'billing', 'commands'))).toBe(false);
  });

  it('refuses a name that is not PascalCase and writes nothing', () => {
    const { root } = app();

    expect(() => command(root, ['prune-invoices'])).toThrow(CommandArgumentsError);
    expect(() => seeder(root, ['invoice'])).toThrow(CommandArgumentsError);
    expect(() => readFileSync(join(root, 'modules/billing/seeders/invoiceSeeder.ts'))).toThrow();
  });
});

describe('make:migration stamps behind the migrations of every module', () => {
  const other = (root: string, name: string) => {
    mkdirSync(join(root, 'modules/sales/migrations'), { recursive: true });
    writeFileSync(join(root, 'modules/sales/migrations', name), '');
  };
  const written = (root: string) => readdirSync(join(root, 'modules/billing/migrations'));

  beforeEach(() => vi.useFakeTimers({ now: new Date('2026-11-23T10:00:00Z'), toFake: ['Date'] }));
  afterEach(() => vi.useRealTimers());

  it('gives the file the second after a migration of another module that is ahead', () => {
    const { root } = app();

    other(root, '2099_06_01_120000_create_orders_table.ts');
    const { code, lines } = migration(root);

    expect(code).toBe(0);
    expect(written(root)).toEqual(['2099_06_01_120001_create_invoices_table.ts']);
    expect(lines.some((line) => line.startsWith('! '))).toBe(false);
  });

  it('warns about a newer stamp that is no date, writes the file with the stamp of today and exits 0', () => {
    const { root } = app();

    other(root, '2099_13_45_990000_create_orders_table.ts');
    const { code, lines } = migration(root);

    expect(code).toBe(0);
    expect(lines.filter((line) => line.startsWith('! '))).toEqual([
      '! modules/sales/migrations/2099_13_45_990000_create_orders_table.ts has a timestamp that is no date, so a new migration cannot be put behind it — rename it with a valid one.',
    ]);
    expect(written(root)).toEqual(['2026_11_23_100000_create_invoices_table.ts']);
    expect(lines.some((line) => line.startsWith('✓ Created modules/billing/migrations/'))).toBe(true);
  });

  it('keeps the file behind its own module when a stamp of another module is no date', () => {
    const { root } = app();

    mkdirSync(join(root, 'modules/billing/migrations'), { recursive: true });
    writeFileSync(join(root, 'modules/billing/migrations/2099_01_01_000000_create_lines_table.ts'), '');
    other(root, '2099_13_45_990000_create_orders_table.ts');
    const { code, lines } = migration(root);

    expect(code).toBe(0);
    expect(lines.filter((line) => line.startsWith('! '))).toHaveLength(1);
    expect(written(root)).toEqual(['2099_01_01_000000_create_lines_table.ts', '2099_01_01_000001_create_invoices_table.ts']);
  });

  it('stamps with now and still writes the file when its own module has no room behind its newest', () => {
    const { root } = app();

    mkdirSync(join(root, 'modules/billing/migrations'), { recursive: true });
    writeFileSync(join(root, 'modules/billing/migrations/9999_12_31_235959_create_lines_table.ts'), '');
    const { code, lines } = migration(root);

    expect(code).toBe(0);
    expect(lines.filter((line) => line.startsWith('! '))).toEqual([
      '! modules/billing/migrations/9999_12_31_235959_create_lines_table.ts has a timestamp that leaves no room behind it — rename it with an earlier one.',
    ]);
    expect(written(root)).toEqual(['2026_11_23_100000_create_invoices_table.ts', '9999_12_31_235959_create_lines_table.ts']);
  });

  it('ignores a migrations entry of another module that is a file', () => {
    const { root } = app();

    mkdirSync(join(root, 'modules/sales'), { recursive: true });
    writeFileSync(join(root, 'modules/sales/migrations'), '');
    const { code, lines } = migration(root);

    expect(code).toBe(0);
    expect(lines.some((line) => line.startsWith('! '))).toBe(false);
    expect(written(root)).toEqual(['2026_11_23_100000_create_invoices_table.ts']);
  });

  it.skipIf(process.getuid?.() === 0)(
    'warns about a migrations folder of another module that cannot be read, and stamps behind its own module',
    ({ onTestFinished }) => {
      const { root } = app();

      mkdirSync(join(root, 'modules/sales/migrations'), { recursive: true });
      chmodSync(join(root, 'modules/sales/migrations'), 0o000);
      onTestFinished(() => chmodSync(join(root, 'modules/sales/migrations'), 0o755));
      const { code, lines } = migration(root);

      expect(code).toBe(0);
      expect(lines.filter((line) => line.startsWith('! '))).toEqual([
        '! modules/sales/migrations cannot be read, so a new migration is stamped behind its own module only.',
      ]);
      expect(written(root)).toEqual(['2026_11_23_100000_create_invoices_table.ts']);
    },
  );
});
