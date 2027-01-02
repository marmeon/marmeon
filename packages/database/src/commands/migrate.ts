import { relative } from 'node:path';
import type { CommandInput } from 'marmeon';
import { CommandArgumentsError, environment } from '@marmeon/core';
import { printable, withCode } from '@marmeon/core/internal';
import { confirmed } from './confirm.ts';
import { maskedLockMessage, MigrationLockLostError, MigrationLockTimeoutError } from '../migrations/lock.ts';
import { Migrator, type ChangedMigration, type MigrateOptions, type MigrationRun } from '../migrations/migrator.ts';
import { TypeGenerator } from '../types-gen/generator.ts';
import { Seeding } from '../seeders.ts';
import { seed } from './db-seed.ts';
import { writeTypes } from './db-types.ts';

const force = { force: { type: 'boolean' } } as const;
const wait = { ...force, wait: { type: 'string' } } as const;

/**
 * Runs `work` under the migration lock, waiting `--wait` seconds (default 60) for another migration to end. Exit code 1 with the
 * holder when it does not; a lock taken over from a dead process is a warning.
 */
async function underLock(migrator: Migrator, { options, output }: CommandInput, work: () => Promise<number>): Promise<number> {
  const seconds = options.wait === undefined ? undefined : Number(options.wait);

  // A blank value is `Number('') === 0`: `--wait=` would not wait at all instead of the 60 seconds.
  if (
    seconds !== undefined &&
    ((typeof options.wait === 'string' && options.wait.trim() === '') || !Number.isInteger(seconds) || seconds < 0)
  ) {
    throw new CommandArgumentsError('--wait must be a whole number of seconds, 0 or more.');
  }

  migrator.lockWith({
    ...(seconds === undefined ? {} : { waitSeconds: seconds }),
    onTakeover: (previous) =>
      output.warn(
        `Took over the migration lock of ${printable(previous.owner)}: its process is gone or showed no sign of life for ten minutes.`,
      ),
  });
  try {
    return await migrator.locked(work);
  } catch (error) {
    if (!(error instanceof MigrationLockTimeoutError || error instanceof MigrationLockLostError)) throw error;
    // A lost lock quotes the driver, which may quote the connection URL. A held one names its holder, whom the operator has to find.
    output.error(
      error instanceof MigrationLockLostError
        ? maskedLockMessage(error.message, (text) => migrator.masked(text))
        : error.message,
    );

    return 1;
  }
}

/** What a command says when it carried the record of migrations over from the form Marmeon 0.3 wrote. */
function carriedOver(output: CommandInput['output']): NonNullable<MigrateOptions['onCarriedOver']> {
  return ({ recorded, unknown }) =>
    output.info(
      `The record of migrations keeps a checksum per migration now: ${recorded} recorded as their files are now${unknown.length > 0 ? `, ${unknown.length} without a file stay unknown` : ''}.`,
    );
}

const CHANGED_ADVICE =
  'The database has what the file said when it ran, and a migration that ran never runs again. Put the file back and write the change as a new migration — see docs/migrations.md#a-migration-that-changed-after-it-ran.';

/** What a command says before it runs or rolls back with migrations whose file changed after they ran: a warning each, then the advice once. */
function changedMigrations(output: CommandInput['output']): (changed: readonly ChangedMigration[]) => void {
  return (changed) => {
    for (const { name, module, batch } of changed)
      output.warn(`${printable(name)} (${printable(module)}) changed since it ran in batch ${printable(String(batch))}.`);
    output.line(CHANGED_ADVICE);
  };
}

/** What a command says when a MySQL migration stopped after it was marked: the marker refuses every query and every later run until it is resolved. */
function interrupted(output: CommandInput['output']): NonNullable<MigrateOptions['onInterrupted']> {
  return ({ name, module, connection, direction }) =>
    output.error(
      `Migration ${printable(name)} (module "${printable(module)}") stopped during its ${direction}() on the database connection "${printable(connection)}" and is marked as not finished: ` +
        'every query of a process that starts is refused, and `migrate` (without `--interrupted`), `migrate:rollback` and `migrate:reset` run no migration, until you resolve that: undo what it did and run "marmeon migrate --interrupted=retry", or finish it by hand and run "marmeon migrate --interrupted=done". See docs/migrations.md#a-migration-that-stopped-halfway.',
    );
}

/**
 * `migrate --interrupted`: resolves the marker and says what it did. The exit code when the command ends here: 1 without a marker (nothing was
 * migrated), 0 after `done` and after a `down()` (running the pending migrations would run the one just rolled back). After `retry` of an
 * `up()` it answers the rows to run again (every row of an `up()`): the command goes on to run the pending migrations, and each row stays until its migration starts.
 */
async function resolveInterrupted(
  migrator: Migrator,
  how: 'retry' | 'done',
  output: CommandInput['output'],
): Promise<{ exit: number } | { retry: NonNullable<MigrateOptions['retrying']> }> {
  const found = await migrator.resolveInterruption(how);

  if (found === undefined) {
    output.error(
      'Nothing to resolve: no migration of the database connection "default" stopped halfway (only MySQL marks one). Nothing was migrated.',
    );

    return { exit: 1 };
  }

  const migration = `${printable(found.name)} (${printable(found.module)})`;

  if (found.direction === 'down') {
    output.success(
      how === 'done'
        ? `Recorded ${migration} as rolled back.`
        : `${migration} counts as ran again; run migrate:rollback to roll it back.`,
    );

    return { exit: 0 };
  }

  if (how === 'done') {
    output.success(
      `Recorded ${migration} as ran in batch ${found.batch}, with the checksum of its file as it is now. Run migrate for the migrations that are pending.`,
    );

    return { exit: 0 };
  }

  const rows = found.retrying ?? [{ name: found.name, startedAt: found.startedAt }];

  output.info(
    `${rows.map((row) => printable(row.name)).join(', ')} ${rows.length === 1 ? 'is' : 'are'} run again if the checks pass; each row stays until its migration starts.`,
  );

  return { retry: rows };
}

/** What `migrate` says after a run: the tables 0.3 left, and what the database has that no migration made. */
function notices(output: CommandInput['output']): MigrateOptions {
  return {
    onCarriedOver: carriedOver(output),
    onChanged: changedMigrations(output),
    onInterrupted: interrupted(output),
    onLegacy: (connection, tables) =>
      output.info(
        `${printable(tables.join(', '))} on the connection "${connection}" are left in place for processes of Marmeon 0.3; drop them once none runs.`,
      ),
    onUnknown: (connection, { tables, columns }) => {
      const listed = (names: readonly string[]) =>
        `${printable(names.slice(0, 5).join(', '))}${names.length > 5 ? `, and ${names.length - 5} more` : ''}`;

      if (tables.length > 0) {
        output.info(
          `The database connection "${connection}" has tables no migration made: ${listed(tables)}. Marmeon does not know them: they are unprotected (no secret columns, soft deletes or timestamps). ` +
            'To give one secret columns or soft deletes, create a new table with schema.create() and copy the rows over; type a table of another tool with withTables<…>().',
        );
      }

      if (columns.length > 0) {
        output.warn(
          `The database connection "${connection}" has columns no migration added: ${listed(columns)}. selectAll() leaves them out; name them in a query to read them, ` +
            'or add them with schema.alter() so that Marmeon knows them.',
        );
      }
    },
  };
}

function report(output: CommandInput['output'], verb: string) {
  return (run: MigrationRun) =>
    output.success(`${verb} ${printable(run.name)} (${printable(run.module)}) ${run.ms.toFixed(1)} ms`);
}

/**
 * After new migrations ran: regenerate the table types — with `NODE_ENV=development` only. Anywhere else
 * (production, a test) the committed file is final, and the app directory may not even be writable.
 */
async function afterMigrating(generator: TypeGenerator, input: CommandInput, types: boolean): Promise<void> {
  if (!types || !environment.isDevelopment()) return;
  await writeTypes(generator, input.output, input.root);
}

/** Before anything runs: whether development would write the types afterwards over a file of a newer format — then nothing runs. */
function blockedByNewerTypes(generator: TypeGenerator, { options, output, root }: CommandInput): boolean {
  if (options['no-types'] === true || !environment.isDevelopment()) return false;
  if (generator.fileFormat() !== 'newer') return false;
  output.error(
    withCode(
      'D7',
      `${relative(root, generator.path)} was generated by a newer version of Marmeon — update @marmeon/*; nothing was migrated (--no-types skips this check).`,
    ),
  );

  return true;
}

/**
 * Before anything runs: whether the foreign keys of the migrations give relations that clash — then `db:types` could not follow
 * the migration, and nothing runs. Like the check above it asks only when development would write the types afterwards.
 */
async function blockedByRelations(generator: TypeGenerator, { options, output }: CommandInput): Promise<boolean> {
  if (options['no-types'] === true || !environment.isDevelopment()) return false;
  const refusal = await generator.relationsRefusal();

  if (!refusal) return false;
  output.error(`${refusal}\nNothing was migrated (--no-types skips this check).`);

  return true;
}

/**
 * Runs every pending migration of every module, in one batch, then updates the table types. `--interrupted=retry|done` first resolves
 * a MySQL migration that stopped halfway; only `retry` after an `up()` goes on to migrate. See docs/migrations.md#a-migration-that-stopped-halfway.
 */
export class MigrateCommand {
  static command = 'migrate';
  static description = 'Run the pending migrations';
  static usage = '[--force] [--wait=<seconds>] [--no-types] [--interrupted=retry|done]';
  static options = { ...wait, 'no-types': { type: 'boolean' }, interrupted: { type: 'string' } } as const;

  readonly #migrator: Migrator;
  readonly #types: TypeGenerator;

  /** @internal The container builds the command. */
  constructor(migrator: Migrator, types: TypeGenerator) {
    this.#migrator = migrator;
    this.#types = types;
  }

  async handle(input: CommandInput): Promise<number> {
    const how = input.options.interrupted;

    if (how !== undefined && how !== 'retry' && how !== 'done')
      throw new CommandArgumentsError('--interrupted must be retry or done.');
    if (!confirmed(input, how === undefined ? 'migrate' : 'resolve the interrupted migration')) return 1;
    // `done` migrates nothing, so the types file does not matter to it.
    if (how !== 'done' && (blockedByNewerTypes(this.#types, input) || (await blockedByRelations(this.#types, input)))) return 1;

    return underLock(this.#migrator, input, async () => {
      let retrying: MigrateOptions['retrying'];

      if (how !== undefined) {
        const resolved = await resolveInterrupted(this.#migrator, how, input.output);

        if ('exit' in resolved) return resolved.exit;
        retrying = resolved.retry;
      }

      const runs = await this.#migrator.migrate({
        onRun: report(input.output, 'Migrated'),
        ...notices(input.output),
        ...(retrying === undefined ? {} : { retrying }),
      });

      if (runs.length === 0) input.output.info('Nothing to migrate.');
      await afterMigrating(this.#types, input, runs.length > 0 && input.options['no-types'] !== true);

      return 0;
    });
  }
}

export class MigrateRollbackCommand {
  static command = 'migrate:rollback';
  static description = 'Roll back the last batch of migrations (or --step=n migrations)';
  static usage = '[--step=<n>] [--force] [--wait=<seconds>]';
  static options = { ...wait, step: { type: 'string' } } as const;

  readonly #migrator: Migrator;

  constructor(migrator: Migrator) {
    this.#migrator = migrator;
  }

  async handle(input: CommandInput): Promise<number> {
    const step = input.options.step === undefined ? undefined : Number(input.options.step);

    if (step !== undefined && (!Number.isInteger(step) || step < 1)) {
      throw new CommandArgumentsError('--step must be a positive whole number.');
    }

    if (!confirmed(input, 'roll back')) return 1;

    return underLock(this.#migrator, input, async () => {
      const runs = await this.#migrator.rollback({
        steps: step,
        onRun: report(input.output, 'Rolled back'),
        onCarriedOver: carriedOver(input.output),
        onChanged: changedMigrations(input.output),
        onInterrupted: interrupted(input.output),
      });

      if (runs.length === 0) input.output.info('Nothing to roll back.');

      return 0;
    });
  }
}

export class MigrateResetCommand {
  static command = 'migrate:reset';
  static description = 'Roll back every migration';
  static usage = '[--force] [--wait=<seconds>]';
  static options = wait;

  readonly #migrator: Migrator;

  constructor(migrator: Migrator) {
    this.#migrator = migrator;
  }

  async handle(input: CommandInput): Promise<number> {
    if (!confirmed(input, 'roll back every migration')) return 1;

    return underLock(this.#migrator, input, async () => {
      const runs = await this.#migrator.reset({
        onRun: report(input.output, 'Rolled back'),
        onCarriedOver: carriedOver(input.output),
        onChanged: changedMigrations(input.output),
        onInterrupted: interrupted(input.output),
      });

      if (runs.length === 0) input.output.info('Nothing to roll back.');

      return 0;
    });
  }
}

export class MigrateFreshCommand {
  static command = 'migrate:fresh';
  static description = 'Drop every table and run all migrations (--seed: then the seeders)';
  static usage = '[--seed] [--force] [--wait=<seconds>] [--no-types]';
  static options = { ...wait, 'no-types': { type: 'boolean' }, seed: { type: 'boolean' } } as const;

  readonly #migrator: Migrator;
  readonly #types: TypeGenerator;
  readonly #seeding: Seeding;

  /** @internal The container builds the command. */
  constructor(migrator: Migrator, types: TypeGenerator, seeding: Seeding) {
    this.#migrator = migrator;
    this.#types = types;
    this.#seeding = seeding;
  }

  async handle(input: CommandInput): Promise<number> {
    if (
      !confirmed(input, 'drop every table') ||
      blockedByNewerTypes(this.#types, input) ||
      (await blockedByRelations(this.#types, input))
    )
      return 1;
    const migrated = await underLock(this.#migrator, input, async () => {
      const connections = await this.#migrator.dropAllTables();

      input.output.info(
        connections.length === 1 ? 'Dropped all tables.' : `Dropped all tables of the connections ${connections.join(', ')}.`,
      );
      const runs = await this.#migrator.migrate({ onRun: report(input.output, 'Migrated'), ...notices(input.output) });

      await afterMigrating(this.#types, input, runs.length > 0 && input.options['no-types'] !== true);

      return 0;
    });

    return migrated === 0 && input.options.seed === true ? seed(this.#seeding, input) : migrated;
  }
}

/** Lists every migration with its batch or `Pending`; `--json` prints the document described in docs/migrations.md#status. */
export class MigrateStatusCommand {
  static command = 'migrate:status';
  static description = 'Show which migrations have run';
  static usage = '[--json]';
  static options = { json: { type: 'boolean' } } as const;

  readonly #migrator: Migrator;

  constructor(migrator: Migrator) {
    this.#migrator = migrator;
  }

  async handle({ options, output }: CommandInput): Promise<number> {
    const migrations: {
      name: string;
      module: string;
      connection: string | null;
      batch: number | null;
      status: 'ran' | 'pending';
    }[] = [];

    for (const m of await this.#migrator.status()) {
      migrations.push({
        name: m.name,
        module: m.module,
        connection: (await this.#migrator.connectionOf(m)) ?? null,
        batch: m.batch ?? null,
        status: m.batch === undefined ? ('pending' as const) : ('ran' as const),
      });
    }

    const left = await this.#migrator.interruption();
    const interrupted =
      left === undefined ? null : { name: left.name, module: left.module, direction: left.direction, startedAt: left.startedAt };
    const changed = await this.#migrator.changed();
    // No error text: what an import throws can carry values of the app; `marmeon migrate` says why.
    const warnings = [
      ...(await this.#migrator.missing()).map((m) => `${m.name} ran in batch ${m.batch} but no module has its file`),
      ...changed.map((m) => `${m.name} changed since it ran in batch ${m.batch}`),
      ...migrations
        .filter((m) => m.connection === null)
        .map((m) => `${m.name}: the connection it runs on is unknown — marmeon migrate says why`),
    ];

    if (options.json === true) {
      output.json({ format: 1, migrations, warnings, interrupted });

      return 0;
    }

    for (const warning of warnings) output.warn(printable(warning));
    // Not in `warnings`: the document has `interrupted` for it, which a tool reads without matching text.
    if (left !== undefined) {
      output.warn(
        `${printable(left.name)} started its ${printable(left.direction)}() at ${printable(left.startedAt)} and has not finished — marmeon migrate --interrupted=retry|done resolves it once it is not running`,
      );
    }

    if (changed.length > 0) output.line(CHANGED_ADVICE);
    if (migrations.length === 0) {
      output.info(
        "No migrations. Add a directory to a module: defineModule({ migrations: new URL('./migrations/', import.meta.url) }).",
      );

      return 0;
    }

    const state = (m: (typeof migrations)[number]) => (m.batch === null ? 'Pending' : `[${printable(String(m.batch))}] Ran`);

    // The column only when a migration runs elsewhere (an unknown connection counts), so an app on one connection sees the three columns only.
    if (migrations.some((m) => m.connection !== 'default')) {
      output.table(
        ['MIGRATION', 'MODULE', 'CONNECTION', 'BATCH / STATUS'],
        migrations.map((m) => [printable(m.name), printable(m.module), m.connection ?? '?', state(m)]),
      );
    } else {
      output.table(
        ['MIGRATION', 'MODULE', 'BATCH / STATUS'],
        migrations.map((m) => [printable(m.name), printable(m.module), state(m)]),
      );
    }

    return 0;
  }
}
