import type { Resolver } from '@marmeon/core';
import { Application, Clock, CommandArgumentsError } from '@marmeon/core';
import { maskedFor, messageOf } from '@marmeon/core/internal';
import type { CommandInput } from 'marmeon';
import { UploadsConfig } from './config.ts';
import { TemporaryUploads } from './service.ts';

/** The migration `make:uploads-table` copies — a real file, so the tests run exactly what apps get. */
export const UPLOADS_MIGRATION = new URL(
  '../../stubs/migrations/0001_01_01_000000_create_temporary_uploads_table.ts',
  import.meta.url,
);

/** The connection `temporary_uploads` belongs on — for the migration `make:uploads-table` writes: `UPLOADS_CONNECTION`. */
export function uploadsTableConnection(container: Resolver): string {
  return container.make(UploadsConfig).connection;
}

/** `marmeon make:uploads-table [--module=system]`: the migration of `temporary_uploads` into an app module. */
export class MakeUploadsTableCommand {
  static command = 'make:uploads-table';
  static description = 'Create the migration for temporary uploads (temporary_uploads)';
  static usage = '[--module=system]';
  static options = { module: { type: 'string', short: 'm' } } as const;

  readonly #app: Application;

  constructor(app: Application) {
    this.#app = app;
  }

  async handle(input: CommandInput): Promise<number> {
    const [{ publishOwnMigrations }, { StorageServiceProvider }] = await Promise.all([
      import('@marmeon/database/internal'),
      import('../index.ts'),
    ]);

    return publishOwnMigrations(input, new URL('../../', import.meta.url), StorageServiceProvider, this.#app.providers);
  }
}

const HOUR = 3_600_000;

/**
 * `marmeon uploads:prune [--hours=24] [--force]`: deletes unused uploads at once when they expire (after `UPLOADS_LIFETIME_MINUTES`: the open
 * ones count against the limits of `UPLOADS_MAX_OPEN`), and every other upload — used ones — once it was made more than `--hours`
 * ago (a kept upload still waiting is spared, and goes when it expires; an upload used less than an hour ago is spared, as `store()` may still be moving its file). It marks them in one statement — no token resolves them, nothing can claim them and no file can arrive for them through the app's upload route — then deletes each file and only then its row; a file the uploads disk does not have counts as deleted, and a row whose file could not be deleted stays marked: the command ends with 1 and the next run tries again. On S3 a row also stays marked, with exit code 0, until the send window plus an hour has passed since it was made, because the POST policy can create the object again until then. `--hours` below `UPLOADS_LIFETIME_MINUTES` would delete
 * uploads whose token still works (a form still open): refused unless `--force`. For the scheduler:
 * `s.command('uploads:prune').hourly().withoutOverlapping().onOneServer()` — with one shared uploads disk on several servers, run it
 * on one; with a local uploads disk on each server, run it on every server without `onOneServer()` and without
 * `withoutOverlapping()` (with a shared cache, `database` or `redis`, its lock is shared by every server, so the others would skip), and each one deletes the files
 * whose rows another took, a day after they were written. Prunes at once are safe: every step is one conditional statement, and the
 * sweep deletes only files without a row. Last it sweeps the root of the uploads disk: a file named like an upload
 * key (a lowercase v4 UUID, no extension) that has no row and was last written more than a day ago is deleted, whatever `--hours`
 * says, except when the uploads disk is the default disk or may share storage with another disk. Each uploads table needs an uploads disk of its own. See `docs/storage.md#the-uploads-table`.
 */
export class PruneUploadsCommand {
  static command = 'uploads:prune';
  static description =
    'Delete expired and old temporary uploads and files left without a row, retrying what could not be deleted';

  static usage = '[--hours=24] [--force]';
  static options = { hours: { type: 'string' }, force: { type: 'boolean' } } as const;

  readonly #uploads: TemporaryUploads;
  readonly #clock: Clock;
  readonly #config: UploadsConfig;
  readonly #app: Application;

  /** @internal The container builds the command. */
  constructor(uploads: TemporaryUploads, clock: Clock, config: UploadsConfig, app: Application) {
    this.#app = app;
    this.#uploads = uploads;
    this.#clock = clock;
    this.#config = config;
  }

  async handle({ options, output }: CommandInput): Promise<number> {
    const hours = options.hours === undefined ? 24 : Number(options.hours);

    // A blank value is `Number('') === 0`: `--hours=` with `--force` would delete every upload.
    if ((typeof options.hours === 'string' && options.hours.trim() === '') || !Number.isFinite(hours) || hours < 0) {
      throw new CommandArgumentsError(
        `--hours must be a number ≥ 0 (uploads made longer ago than that are deleted), not ${String(options.hours)}.`,
      );
    }

    const lifetime = this.#config.lifetimeMinutes; // minutes

    if (hours * 60 < lifetime && options.force !== true) {
      output.error(
        `--hours=${String(options.hours)} would delete uploads whose token still works: a token works for ${lifetime} minutes (UPLOADS_LIFETIME_MINUTES), ` +
          `so --hours must be at least ${formatHours(lifetime / 60)} — or pass --force to delete them anyway (a form still open loses its files).`,
      );

      return 1;
    }

    const { pruned, waiting, failed, error, elsewhere, orphans } = await this.#uploads.prune(this.#clock.now() - hours * HOUR);
    // What a disk threw may quote its URL or an access key, so the app's redactor masks it.
    const reasonOf = (thrown: unknown): string => maskedFor(this.#app, messageOf(thrown));

    output.success(`Pruned ${pruned} temporary ${pruned === 1 ? 'upload' : 'uploads'}.`);
    if (waiting > 0) {
      output.success(
        `${waiting === 1 ? 'The file of 1 upload was' : `The files of ${waiting} uploads were`} deleted; ${waiting === 1 ? 'its row stays' : 'their rows stay'} until the browser can no longer send to S3 (UPLOADS_SEND_WITHIN_MINUTES plus an hour after ${waiting === 1 ? 'it was' : 'they were'} made), and a later uploads:prune removes ${waiting === 1 ? 'it' : 'them'}.`,
      );
    }

    for (const [disk, count] of elsewhere) {
      output.warn(
        `${count} ${count === 1 ? 'file stays' : 'files stay'} on the disk "${disk}", which uploads no longer use (UPLOADS_DISK): delete ${count === 1 ? 'it' : 'them'} there.`,
      );
    }

    if (orphans.skipped !== undefined) {
      const { reason, disk, cause } = orphans.skipped;

      output.warn(
        `Files without a row were not swept from the uploads disk: ${reason}${disk === undefined ? '' : ` "${disk}"`}${cause === undefined ? '' : ` (${reasonOf(cause)})`}. Give uploads a disk of their own (UPLOADS_DISK) to sweep it.`,
      );
    }

    if (orphans.deleted > 0) {
      output.success(
        `Deleted ${orphans.deleted} ${orphans.deleted === 1 ? 'file' : 'files'} without a row from the uploads disk (last written more than a day ago).`,
      );
    }

    if (failed > 0) {
      output.error(
        `${failed} temporary ${failed === 1 ? 'upload keeps its row' : 'uploads keep their rows'}: ${failed === 1 ? 'its file' : 'their files'} could not be deleted (${reasonOf(error)}). The next uploads:prune tries again.`,
      );
    }

    if (orphans.failed > 0) {
      output.error(
        `${orphans.failed} ${orphans.failed === 1 ? 'file without a row stays' : 'files without a row stay'} on the uploads disk: ${orphans.failed === 1 ? 'its age could not be read or it' : 'their age could not be read or they'} could not be deleted (${reasonOf(orphans.error)}). The next uploads:prune tries again.`,
      );
    } else if (!orphans.listed) {
      output.error(
        `The uploads disk could not be listed (${reasonOf(orphans.error)}): files without a row stay until a later uploads:prune.`,
      );
    }

    return failed > 0 || orphans.failed > 0 || !orphans.listed ? 1 : 0;
  }
}

/** `2`, `0.5`, `1.25` — hours as a short number. */
function formatHours(hours: number): string {
  return String(Math.round(hours * 100) / 100);
}
