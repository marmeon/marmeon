import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import type { Clock } from '@marmeon/core';
import type { Connection, sql as Sql } from '@marmeon/database';
import type { MysqlTableShape } from '@marmeon/database/internal';
import { HttpError, ValidationError } from '@marmeon/router';
import type { Disk } from '../disk.ts';
import type { SweepConflict } from '../storage.ts';
import { FileNotFoundError, StorageError, StorageSetupError } from '../errors.ts';
import { ObjectChangedError, S3Disk } from '../drivers/s3.ts';
import { formatBytes, type UploadRule } from './rule.ts';
import { isActiveType, id3End, isPlainText, SNIFF_BYTES, sniff } from './sniff.ts';
import { KEEP_MAX_MINUTES, RejectedUpload, STAGED_SCOPE, TemporaryUpload } from './temporary-upload.ts';
import { withCode } from '@marmeon/core/internal';

/** The table `marmeon make:uploads-table` creates (the app owns the migration; this package types it itself). */
export const UPLOADS_TABLE = 'temporary_uploads';
/** The database drivers the service's SQL is written for, and what it says of a connection on another one. */
export const UPLOAD_DRIVERS = ['sqlite', 'pgsql', 'mysql'] as const;
export type UploadDriver = (typeof UPLOAD_DRIVERS)[number];
export const UPLOAD_DRIVER_FEATURE = { what: 'The uploads table', instead: 'point UPLOADS_CONNECTION at one' };
/** For messages of the database: who uses its infrastructure connection, and what to do on a shared SQLite file. */
export const UPLOADS_INFRASTRUCTURE = {
  system: 'Temporary uploads (temporary_uploads)',
  remedy:
    'Give them their own SQLite file — the connection of the cache and sessions (UPLOADS_CONNECTION=system) — and `marmeon migrate` (the migration of ' +
    '`marmeon make:uploads-table` follows UPLOADS_CONNECTION), or store a file outside the transaction.',
};

/** The columns the service reads and writes; readiness is red while the table lacks one. */
export const UPLOADS_COLUMNS = [
  'id',
  'session',
  'route',
  'field',
  'disk',
  'key',
  'name',
  'max_bytes',
  'size',
  'created_at',
  'expires_at',
  'started_at',
  'uploaded_at',
  'consumed_at',
];

interface UploadRow {
  id: string;
  session: string;
  route: string;
  field: string;
  disk: string;
  key: string;
  name: string;
  max_bytes: number | string;
  size: number | string | null;
  created_at: number | string;
  expires_at: number | string;
  started_at: number | string | null;
  uploaded_at: number | string | null;
  consumed_at: number | string | null;
}
type Tables = { [UPLOADS_TABLE]: UploadRow };

/**
 * The table as the migration of `marmeon make:uploads-table` creates it on MySQL. The service refuses a table that differs, on first use (D6): the
 * limits and the one-time token rest on `session` and `id` comparing byte by byte. The test of the stub migration on MySQL compares this with the database.
 */
export const UPLOADS_TABLE_SHAPES: readonly MysqlTableShape[] = [
  {
    table: UPLOADS_TABLE,
    columns: [
      { name: 'id', type: 'varchar(36)', nullable: false, text: true },
      { name: 'session', type: 'varchar(64)', nullable: false, text: true },
      { name: 'route', type: 'varchar(200)', nullable: false, text: true },
      { name: 'field', type: 'varchar(200)', nullable: false, text: true },
      { name: 'disk', type: 'varchar(100)', nullable: false, text: true },
      { name: 'key', type: 'varchar(255)', nullable: false, text: true },
      { name: 'name', type: 'varchar(255)', nullable: false, text: true },
      { name: 'max_bytes', type: 'bigint', nullable: false, text: false },
      { name: 'size', type: 'bigint', nullable: true, text: false },
      { name: 'created_at', type: 'bigint', nullable: false, text: false },
      { name: 'expires_at', type: 'bigint', nullable: false, text: false },
      { name: 'started_at', type: 'bigint', nullable: true, text: false },
      { name: 'uploaded_at', type: 'bigint', nullable: true, text: false },
      { name: 'consumed_at', type: 'bigint', nullable: true, text: false },
    ],
    unique: ['id'],
    indexes: [['created_at'], ['expires_at'], ['session', 'expires_at']],
  },
];

/** Where the browser sends the file: the app's own route (local and memory disks) or an S3 presigned POST. */
export interface UploadTarget {
  /** Goes into the form's field once the file is there (`tu_<id>.<signature>`). */
  readonly token: string;
  readonly upload: {
    readonly method: 'PUT' | 'POST';
    readonly url: string;
    /** S3: the fields of the POST policy — sent before the file, in this order. */
    readonly fields?: Readonly<Record<string, string>>;
  };
}

/** The request an upload target is asked for: the file as the browser describes it (its word only — checked again later). */
export interface TargetRequest {
  readonly route: string;
  readonly field: string;
  readonly rule: UploadRule;
  /** The session's scope (a hash of its id) — the upload belongs to it. */
  readonly session: string;
  /** The file's name; stored as at most 255 code points, a lone half of a surrogate pair replaced with U+FFFD, and refused (400) with a NUL character. */
  readonly name: string;
  readonly size: number;
}

export interface UploadsOptions {
  /** The `sql` tag of @marmeon/database — handed in by boot, because that package is an optional peer and must not load with storage. */
  readonly sql: typeof Sql;
  /** The infrastructure connection of `temporary_uploads` and its driver — resolved, and the driver judged, on first use. */
  readonly db: () => { readonly db: Connection<Tables>; readonly driver: UploadDriver };
  /** The private disk of temporary uploads. */
  readonly disk: () => Disk;
  /**
   * Why `uploads:prune` must not sweep the uploads disk (it is the default disk, or its storage overlaps another disk's); `undefined`
   * when nothing says so. A function that throws counts as a conflict. Boot hands it in; a caller that wants the sweep says so
   * with `() => undefined`.
   */
  readonly sweepConflict: () => SweepConflict | undefined;
  readonly clock: Clock;
  /** HMAC keys of the tokens: the first signs, all verify (APP_KEY and APP_PREVIOUS_KEYS, derived). */
  readonly keys: readonly Uint8Array[];
  /** How long a token works. */
  readonly lifetimeMilliseconds: number;
  /** How long the browser has to send the file. */
  readonly sendWithinSeconds: number;
  /** Open uploads (not used, token still works) one session may hold. */
  readonly maxOpen: number;
  /** Bytes the open uploads of one session may announce together. */
  readonly maxOpenBytes: number;
  /** Bytes the open uploads of all sessions may announce together; 0 = no limit. */
  readonly maxOpenTotalBytes: number;
  /** The signed URL the bytes of upload `id` go to (local and memory disks). */
  readonly receiveUrl: (id: string, expiresInSeconds: number) => string;
}

/** @internal What one prune did — the command reports it. */
export interface PruneOutcome {
  /** Rows removed (file deleted or already gone, or on a disk uploads no longer use), earlier leftovers included. */
  readonly pruned: number;
  /** Rows kept marked, their file deleted, because an S3 POST policy can still create the object again. */
  readonly waiting: number;
  /** Rows kept marked because their file could not be deleted — the next prune tries again. */
  readonly failed: number;
  /** The first such error, for the command's line. */
  readonly error?: unknown;
  /** Rows dropped whose disk uploads no longer use (UPLOADS_DISK), by disk name — their files stay there. */
  readonly elsewhere: ReadonlyMap<string, number>;
  /** The sweep of the uploads disk: files in the form of an upload key, without a row, last written more than a day ago. */
  readonly orphans: {
    /** `false` when the disk could not be listed (`error` says why): nothing was swept, and the command ends with 1. */
    readonly listed: boolean;
    /** Why the sweep did not run: the uploads disk could share storage with another disk. Nothing was swept, and that is no failure. */
    readonly skipped?: SweepConflict;
    /** Files deleted. */
    readonly deleted: number;
    /** Files kept because their age could not be read or their delete failed — the next prune tries again. */
    readonly failed: number;
    /** The first error of the sweep — also when the disk could not be listed (nothing deleted then, `failed` 0). */
    readonly error?: unknown;
  };
}

/** Every open upload counts for at least this many bytes in the sums, so files of 0 or 1 byte still run into the limits (a row costs more than its file). */
export const OPEN_UPLOAD_MIN_CHARGE = 64 * 1024;

/** How often a target that lost a race for the last place tries again before it is turned away. */
const SETTLE_ATTEMPTS = 5;

/** What `keep()` writes before its scope into the route column: no route is named so, so a kept upload fits no field's token any more. */
const STAGED_PREFIX = 'staged:';

/** What a row's field becomes once uploads:prune or discard() takes the upload, until its row is deleted: no field path is named so (`FIELD` of http.ts has no ":"), so no token resolves it. */
const PRUNING = ':pruning';

/** How long uploads:prune leaves a used upload's row alone, whatever its age: `store()` moves the file after it used the upload up, and a large copy to S3 takes minutes. */
const USED_GRACE_MILLISECONDS = 3_600_000;

/** How long after the send window a POST still counts: S3 checks a policy when a POST starts, so it can finish later; also covers clock skew and the policy being signed just after `created_at`. */
const POLICY_GRACE_MILLISECONDS = 3_600_000;

/** The key of an upload's file: the row's id, a v4 UUID from `randomUUID()`, at the root of the uploads disk. */
const UPLOAD_KEY = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/**
 * How long a file without a row must rest before uploads:prune deletes it. Never below `UPLOADS_SEND_WITHIN_MINUTES` at its
 * maximum (1440): a presigned POST works that long, so a file last written longer ago cannot be followed by another write. It
 * also covers the longest a row waits unused and the clock skew between the app and the store.
 */
const ORPHAN_AGE_MILLISECONDS = 86_400_000;

/** How many ids one row lookup of the sweep names: under every driver's limit on statement variables. */
const ORPHAN_BATCH = 500;

const TOKEN = /^tu_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.([\w-]{43})$/;
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** A field's validation error (422) with a key the request's translator turns into its language. */
export function uploadError(field: string, key: string, message: string, params: Record<string, unknown> = {}): ValidationError {
  const filled = message.replace(/\{(\w+)\}/g, (match, name: string) => (name in params ? String(params[name]) : match));
  const issue = { message: filled, path: field.split('.'), [Symbol.for('marmeon.translation')]: { key, params } };

  return ValidationError.fromIssues([issue], {});
}

/**
 * The uploads a flow kept over several requests (`TemporaryUpload.keep()`), found again for the session of the current request —
 * inject it where the flow continues:
 *
 * ```ts
 * const upload = await this.#uploads.staged(ctx.params.import, 'products-import');
 * ```
 *
 * Without a session in the request it finds nothing. See `docs/storage.md#an-upload-over-several-requests`.
 */
export class StagedUploads {
  readonly #uploads: TemporaryUploads;
  readonly #session: () => string | undefined;

  /** @internal The storage provider makes it, once per request. */
  constructor(uploads: TemporaryUploads, session: () => string | undefined) {
    this.#uploads = uploads;
    this.#session = session;
  }

  /**
   * The upload `id` that `keep()` held under `scope` — only when it belongs to this request's session, carries this scope and is neither
   * used nor expired; every other case, such as another user's id, is the same `undefined`.
   */
  staged(id: string, scope: string): Promise<TemporaryUpload | undefined> {
    return this.#uploads.staged(this.#session(), id, scope);
  }
}

/**
 * Temporary uploads: the table of tokens and the private disk their files wait on. A target is
 * handed out for one route's field and one session; the bytes arrive once, cut off at the size the browser announced (never above
 * the field's `maxBytes`); the open ones are counted against `maxOpen`, `maxOpenBytes` and `maxOpenTotalBytes`; on submit the
 * token is verified (signature, session, route and field, expiry, not used) and the file's type read from its bytes; storing
 * it uses the token up — one `UPDATE … WHERE consumed_at IS NULL`, so of two submits racing exactly one wins.
 *
 * The table is infrastructure: the statements run on their own connection and never join the app's transaction —
 * a rollback after `store()` never makes a used token usable again (a second store of the same upload).
 */
export class TemporaryUploads {
  readonly #options: UploadsOptions;
  #tableChecked: Promise<void> | undefined;
  #internal: Promise<typeof import('@marmeon/database/internal')> | undefined;

  constructor(options: UploadsOptions) {
    this.#options = options;
  }

  /** What an open upload counts for in the sums. On MySQL the constant is cast, so the sum stays an integer, as on the other drivers. */
  #charge(driver: UploadDriver): ReturnType<typeof Sql> {
    const { sql } = this.#options;

    return driver === 'mysql'
      ? sql`case when size > ${OPEN_UPLOAD_MIN_CHARGE} then size else cast(${OPEN_UPLOAD_MIN_CHARGE} as signed) end`
      : sql`case when size > ${OPEN_UPLOAD_MIN_CHARGE} then size else ${OPEN_UPLOAD_MIN_CHARGE} end`;
  }

  /**
   * The connection, its driver and what the statements take from `@marmeon/database/internal` (loaded here: that package is an optional peer and must not
   * load with storage). On MySQL a table that differs from the migration is refused before any statement (the check runs once; a failed one runs again on the next call).
   */
  async #use(): Promise<{
    db: Connection<Tables>;
    driver: UploadDriver;
    isRetryableDeadlock: (error: unknown) => boolean;
    retryDeadlock: <R>(run: () => Promise<R>) => Promise<R>;
  }> {
    const { db, driver } = this.#options.db();

    this.#internal ??= import('@marmeon/database/internal');
    const internal = await this.#internal;

    if (driver === 'mysql') {
      this.#tableChecked ??= internal
        .requireMysqlTables(db, UPLOADS_TABLE_SHAPES, { what: 'the uploads service', command: 'marmeon make:uploads-table' })
        .catch((error: unknown) => {
          this.#tableChecked = undefined;
          throw error;
        });
      await this.#tableChecked;
    }

    return { db, driver, isRetryableDeadlock: internal.isRetryableDeadlock, retryDeadlock: internal.retryDeadlock };
  }

  get disk(): Disk {
    return this.#options.disk();
  }

  /**
   * A target for one file: a row for its token, and where the bytes go. A name with a NUL character: 400; a name longer than 255 code points is cut to 255. A file the browser says is too large: 422 at once. A
   * session over its open uploads, or all sessions over theirs: 429 with `Retry-After` — what keeps unsent files from filling the disk.
   */
  async target(request: TargetRequest): Promise<UploadTarget> {
    const { rule, field } = request;

    // Postgres refuses a NUL in a text column (a 500) and SQLite keeps it. A lone half of a surrogate pair is replaced with U+FFFD here, as
    // the UTF-8 encoding of both drivers would do anyway, so every driver stores the same name.
    if (request.name.includes('\0')) throw new HttpError(400, 'An upload’s name may not contain a NUL character.');
    // A file no limit would ever take is a 422 with the real maximum, not a 429 that promises a later try.
    const { maxOpenBytes, maxOpenTotalBytes } = this.#options;
    const largest = Math.min(rule.maxBytes, maxOpenBytes, maxOpenTotalBytes === 0 ? Infinity : maxOpenTotalBytes);

    if (request.size > largest)
      throw uploadError(field, 'marmeon.validation.upload.max', 'The file may be at most {max}.', { max: formatBytes(largest) });
    const disk = this.disk;
    const id = randomUUID();
    const now = this.#options.clock.now();
    const { db, driver, isRetryableDeadlock } = await this.#use();
    const charge = Math.max(request.size, OPEN_UPLOAD_MIN_CHARGE);

    // Counting and inserting are one statement, so requests one after another never get past a limit. On a database where statements
    // do not see each other's uncommitted rows (Postgres), requests at the very same moment may all have counted before any inserted:
    // the count after the insert settles it, and those that find a limit passed give way — and try again a moment later, so a burst
    // does not turn everyone away. On MySQL at REPEATABLE READ (the default) the statement locks the rows it counts, so requests at the
    // same moment may deadlock: InnoDB rolls the victim back and nothing of it is written, which counts like a limit that passed
    // meanwhile. At READ COMMITTED it does not lock, and the count after the insert settles it.
    for (let attempt = 1; ; attempt++) {
      let inserted: bigint;

      try {
        ({ numAffectedRows: inserted } = await this.#insertWithinLimits(db, driver, {
          id,
          session: request.session,
          route: request.route,
          field,
          disk: disk.name,
          name: Array.from(request.name.toWellFormed().slice(0, 1020)).slice(0, 255).join(''),
          maxBytes: rule.maxBytes,
          size: request.size,
          charge,
          now,
        }));
      } catch (error) {
        if (!isRetryableDeadlock(error)) throw error;
        if (attempt === SETTLE_ATTEMPTS) throw await this.#tooMany(db, driver, request.session, charge, now);
        await new Promise((resolve) => setTimeout(resolve, Math.random() * 20 * attempt));
        continue;
      }

      if (inserted !== 1n) throw await this.#tooMany(db, driver, request.session, charge, now);
      if (!(await this.#over(db, driver, request.session, 0, 0, now))) break;
      // Never a 500 from here: when the row cannot be taken back, the request is turned away like any other over a limit.
      if (!(await this.#removeOwn(db, isRetryableDeadlock, id)) || attempt === SETTLE_ATTEMPTS)
        throw await this.#tooMany(db, driver, request.session, charge, now);
      await new Promise((resolve) => setTimeout(resolve, Math.random() * 20 * attempt));
    }

    const token = `tu_${id}.${this.#sign(id)}`;

    if (disk instanceof S3Disk) {
      const post = await disk.presignedPost(id, {
        maxBytes: Math.max(1, request.size),
        expiresIn: this.#options.sendWithinSeconds,
      });

      return { token, upload: { method: 'POST', url: post.url, fields: post.fields } };
    }

    return { token, upload: { method: 'PUT', url: this.#options.receiveUrl(id, this.#options.sendWithinSeconds) } };
  }

  /**
   * The bytes of upload `id` (a local or memory disk): once per upload, for its session, cut off after the size announced with its target (at most the field's `maxBytes`)
   * — whatever `Content-Length` said — with nothing left behind (the disk writes a temporary file and renames it only when
   * complete). Returns the size.
   */
  async receive(
    id: string,
    session: string,
    body: ReadableStream<Uint8Array> | null,
    declared: number | undefined,
  ): Promise<number> {
    if (!ID.test(id)) throw new HttpError(404);
    const { db } = await this.#use();
    const row = await db.selectFrom(UPLOADS_TABLE).selectAll().where('id', '=', id).executeTakeFirst();
    const now = this.#options.clock.now();

    // A row that was marked or discarded before any byte arrived is as good as none. (One that was sent already says so below: 409.)
    if (!row || row.session !== session || (row.consumed_at !== null && row.started_at === null) || Number(row.expires_at) <= now)
      throw new HttpError(404);
    // The size the browser announced is the limit — the open uploads were counted by it.
    const max = Math.min(Number(row.max_bytes), row.size === null ? Infinity : Number(row.size));

    if (declared !== undefined && declared > max) throw new HttpError(413, `The file may be at most ${formatBytes(max)}.`);
    // One sender: the first claims the upload.
    const claimed = await db
      .updateTable(UPLOADS_TABLE)
      .set({ started_at: now })
      .where('id', '=', id)
      .where('started_at', 'is', null)
      .where('consumed_at', 'is', null)
      .executeTakeFirst();

    if (Number(claimed.numUpdatedRows) !== 1) throw new HttpError(409, 'This upload was sent already.');
    if (!body) throw new HttpError(400, 'The upload has no body.');
    let size = 0;
    let tooLarge = false;
    const limited = body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          size += chunk.byteLength;
          if (size > max) {
            tooLarge = true;
            controller.error(new HttpError(413, `The file may be at most ${formatBytes(max)}.`));

            return;
          }

          controller.enqueue(chunk);
        },
      }),
    );
    const disk = this.#named(row.disk);

    try {
      await disk.put(row.key, limited);
    } catch (error) {
      // Cut off (or the client went away): nothing of it stays — the disk removed its temporary file.
      await disk.delete(row.key).catch(() => false);
      if (tooLarge) throw new HttpError(413, `The file may be at most ${formatBytes(max)}.`);
      throw error;
    }

    // A prune that marked the row while the file was arriving leaves the file without a row: it goes too.
    const done = await db
      .updateTable(UPLOADS_TABLE)
      .set({ size, uploaded_at: this.#options.clock.now() })
      .where('id', '=', id)
      .where('consumed_at', 'is', null)
      .executeTakeFirst();

    if (Number(done.numUpdatedRows) !== 1) {
      // A failing delete is not hidden: the file would stay without a row, and the 500 is logged.
      try {
        await disk.delete(row.key);
      } catch (error) {
        if (!(error instanceof FileNotFoundError)) throw error;
      }

      throw new HttpError(404);
    }

    return size;
  }

  /** How many open uploads one session may hold (`UPLOADS_MAX_OPEN`) — no list of files can hold more valid tokens. */
  get maxOpen(): number {
    return this.#options.maxOpen;
  }

  /**
   * What an upload field's token stands for — for this session, route and field — verified, with the file's type read from its
   * bytes; or why it is refused (the same `invalid` for a forged token, another session's, another field's, one never sent).
   * `path` names the upload in its errors: the field, or an item of a list field (`photos.2`).
   */
  async resolve(
    value: string,
    scope: { session: string; route: string; field: string; path?: string },
  ): Promise<TemporaryUpload | RejectedUpload> {
    const match = TOKEN.exec(value);

    if (!match || !this.#verify(match[1]!, match[2]!)) return new RejectedUpload('invalid');
    const id = match[1]!;
    const { db } = await this.#use();
    const row = await db.selectFrom(UPLOADS_TABLE).selectAll().where('id', '=', id).executeTakeFirst();

    if (!row || row.session !== scope.session || row.route !== scope.route || row.field !== scope.field)
      return new RejectedUpload('invalid');
    if (row.consumed_at !== null) return new RejectedUpload('used');
    if (Number(row.expires_at) <= this.#options.clock.now()) return new RejectedUpload('expired');

    return this.#open(row, undefined, scope.path);
  }

  /**
   * The upload `id` that was kept under `scope` (`TemporaryUpload.keep()`), for `session` — or
   * `undefined`: another session's (also the same user after signing in), another scope, a made-up id, a used or expired upload, and a
   * file that is gone or changed all look the same. The file's type is read again, and one that is HTML, SVG or XML, or larger than
   * the field allowed, is not returned.
   */
  async staged(session: string | undefined, id: string, scope: string): Promise<TemporaryUpload | undefined> {
    if (session === undefined || !ID.test(id) || !STAGED_SCOPE.test(scope)) return undefined;
    const now = this.#options.clock.now();
    const { db } = await this.#use();
    const row = await db
      .selectFrom(UPLOADS_TABLE)
      .selectAll()
      .where('id', '=', id)
      .where('session', '=', session)
      .where('consumed_at', 'is', null)
      .where('expires_at', '>', now)
      .executeTakeFirst();
    // `staged:<scope>`, and on S3 `staged:<scope>:<etag>` — the object the check saw, which a presigned POST must not swap meanwhile.
    const own = `${STAGED_PREFIX}${scope}`;

    if (!row || (row.route !== own && !row.route.startsWith(`${own}:`))) return undefined;
    const pinned = row.route === own ? undefined : row.route.slice(own.length + 1);
    const found = await this.#open(row, pinned);

    if (found instanceof RejectedUpload || isActiveType(found.mime) || found.size > Number(row.max_bytes)) return undefined;

    return found;
  }

  /** The upload of a row that passed its checks, with the file's type read from its bytes — or why the file is refused. */
  async #open(row: UploadRow, pinned?: string, path = row.field): Promise<TemporaryUpload | RejectedUpload> {
    const id = row.id;
    const disk = this.#named(row.disk);
    let size: number;
    let head: Uint8Array;
    let afterTag: Uint8Array | undefined;
    let etag: string | undefined;

    try {
      if (disk instanceof S3Disk) {
        // The ETag of the object as it is now: what is read here, and later stored, must be this object — the POST policy lets
        // the browser send to the key again until it expires.
        const found = await disk.fingerprint(row.key);

        // A kept upload is the object `keep()` saw, or nothing.
        if (found.etag === undefined || (pinned !== undefined && found.etag !== pinned)) return new RejectedUpload('invalid');
        etag = found.etag;
        size = found.size;
        head = await firstBytes(await disk.streamIfMatch(row.key, found.etag), SNIFF_BYTES);
      } else {
        // A local upload knows its size once complete.
        if (row.uploaded_at === null) return new RejectedUpload('invalid');
        size = Number(row.size);
        head = await firstBytes(await disk.stream(row.key), SNIFF_BYTES);
      }

      if (size > head.byteLength) afterTag = await behindTags(disk, row.key, etag, head, size);
    } catch (error) {
      if (error instanceof FileNotFoundError || error instanceof ObjectChangedError) return new RejectedUpload('invalid');
      throw error;
    }

    const { mime, extension } = sniff(head, afterTag);

    return new TemporaryUpload(
      { id, field: path, name: row.name, size, mime, extension, plainText: isPlainText(head, size) },
      {
        disk,
        key: row.key,
        etag,
        readStart: (count) => readStart(disk, row.key, etag, count),
        read: (limit) => readWhole(disk, row.key, etag, limit),
        consume: () => this.consume(id),
        keep: (scope, minutes) => this.#keep(id, row.session, scope, minutes, etag),
        discard: () => this.#discard(id, disk, row.key, row.created_at),
      },
    );
  }

  /** Holds upload `id` of `session` under `scope`: one conditional statement, so a used, expired or foreign upload is never touched. */
  async #keep(id: string, session: string, scope: string, minutes: number, etag: string | undefined): Promise<boolean> {
    const now = this.#options.clock.now();
    const wanted = now + minutes * 60_000;
    const { sql } = this.#options;
    const { db, driver, retryDeadlock } = await this.#use();
    // One statement that changes the indexed `expires_at` beside the targets' inserts: a deadlock victim rolled none of it back, so it runs again.
    const result = await retryDeadlock(() =>
      db
        .updateTable(UPLOADS_TABLE)
        // Never past KEEP_MAX_MINUTES after the upload was made: asking again does not make it last for ever.
        .set({
          route: etag === undefined ? `${STAGED_PREFIX}${scope}` : `${STAGED_PREFIX}${scope}:${etag}`,
          expires_at: sql`case when created_at + ${KEEP_MAX_MINUTES * 60_000} < ${wanted} then created_at + ${KEEP_MAX_MINUTES * 60_000} else cast(${wanted} as ${sql.raw(driver === 'mysql' ? 'signed' : 'bigint')}) end`,
        })
        .where('id', '=', id)
        .where('session', '=', session)
        .where('consumed_at', 'is', null)
        .where('expires_at', '>', now)
        .executeTakeFirst(),
    );

    return Number(result.numUpdatedRows) === 1;
  }

  /**
   * Whether the POST policy of a row made at `createdAt` can still create the object on `disk`. The send window is the one configured
   * now: after it was lowered, an older policy can create a file without a row, which the sweep of `uploads:prune` takes only where
   * it runs.
   */
  #sendable(disk: Disk, createdAt: number | string, now: number): boolean {
    return disk instanceof S3Disk && now < Number(createdAt) + this.#options.sendWithinSeconds * 1000 + POLICY_GRACE_MILLISECONDS;
  }

  /** Deletes an upload's file; one that is gone already counts as deleted. */
  async #deleteFile(disk: Disk, key: string): Promise<void> {
    // Not `delete()` on S3: it asks first, and a row that waits names a key that is usually gone.
    if (disk instanceof S3Disk) return disk.remove(key);

    try {
      await disk.delete(key);
    } catch (error) {
      if (!(error instanceof FileNotFoundError)) throw error;
    }
  }

  /**
   * Claims upload `id` (so `store()` can no longer win) and marks its row so no token resolves it, in one statement; then deletes its
   * file (already gone is done) and its row. On S3 the marked row stays while its POST policy can create the object again, and a later
   * `uploads:prune` takes both, as it does when the file cannot be deleted.
   */
  async #discard(id: string, disk: Disk, key: string, createdAt: number | string): Promise<boolean> {
    const now = this.#options.clock.now();
    const { db, retryDeadlock } = await this.#use();
    // One statement each, so a deadlock rolled none of it back and the statement runs again.
    const result = await retryDeadlock(() =>
      db
        .updateTable(UPLOADS_TABLE)
        .set({ consumed_at: now, field: PRUNING })
        .where('id', '=', id)
        .where('consumed_at', 'is', null)
        .where('expires_at', '>', now)
        .executeTakeFirst(),
    );

    if (Number(result.numUpdatedRows) !== 1) return false;
    await this.#deleteFile(disk, key);
    if (this.#sendable(disk, createdAt, now)) return true;

    await retryDeadlock(() => db.deleteFrom(UPLOADS_TABLE).where('id', '=', id).where('field', '=', PRUNING).execute());

    return true;
  }

  /** Uses upload `id` up — `false` when it was used already or has expired. One statement: of two at once, one wins. */
  async consume(id: string): Promise<boolean> {
    const now = this.#options.clock.now();
    const { db } = await this.#use();
    const result = await db
      .updateTable(UPLOADS_TABLE)
      .set({ consumed_at: now })
      .where('id', '=', id)
      .where('consumed_at', 'is', null)
      .where('expires_at', '>', now)
      .executeTakeFirst();

    return Number(result.numUpdatedRows) === 1;
  }

  /**
   * Removes the uploads that expired unused and those made before `before` (epoch ms), except a kept upload that is still waiting
   * (it expires at the latest 24 hours after it was made, and goes then). It marks them in one statement — no token resolves them,
   * nothing can claim them and no file can arrive for them through `receive()` — then deletes each file and only then its row: a token not used yet either still finds
   * its row (and its file) or is refused. On S3 a row whose POST policy can still create the object (the send window plus an hour after
   * it was made) stays marked and is counted in `waiting`; every prune deletes its key again, and the first one after that takes the row. A row used less than an hour ago is spared whatever its age, so a `store()` past its `consume()` keeps the
   * file it is moving; a `store()` that takes longer than that can lose it. A file the uploads disk does not have counts as deleted; a row whose file could not be deleted stays
   * marked for the next prune, which also takes the leftovers of earlier runs. A row on another disk than the one uploads use now
   * is dropped (its file stays there) and named in `elsewhere`; with no uploads disk configured the prune throws before it marks anything.
   * Every step is one statement, so it runs on the uploads connection, which has no transactions, and a deadlock victim runs again.
   * Last it sweeps the root of the uploads disk: a file named like an upload key (a lowercase v4 UUID, no extension) that has no row,
   * whatever its state, and was last written more than a day ago is deleted — the day outlasts every token, receive URL and
   * presigned POST, and the longest a row waits unused. A key with any row is never touched; a disk that cannot be listed, or a
   * file whose age or delete fails, keeps its files. It does not run when the uploads disk is the default disk or its storage could
   * overlap another disk's (`sweepConflict`).
   */
  async prune(before: number): Promise<PruneOutcome> {
    const now = this.#options.clock.now();
    const { db, driver, retryDeadlock } = await this.#use();
    const { sql } = this.#options;
    // Resolved before anything is marked: a missing uploads disk (a setup error) ends the run, it never drops rows.
    const disk = this.disk;

    await retryDeadlock(() =>
      db
        .updateTable(UPLOADS_TABLE)
        .set({
          field: PRUNING,
          consumed_at: sql`coalesce(consumed_at, cast(${now} as ${sql.raw(driver === 'mysql' ? 'signed' : 'bigint')}))`,
        })
        .where((eb) =>
          eb.or([
            eb.and([eb('expires_at', '<=', now), eb('consumed_at', 'is', null)]),
            eb.and([
              eb('created_at', '<=', before),
              eb.not(
                eb.and([eb('route', 'like', `${STAGED_PREFIX}%`), eb('consumed_at', 'is', null), eb('expires_at', '>', now)]),
              ),
              eb.or([eb('consumed_at', 'is', null), eb('consumed_at', '<=', now - USED_GRACE_MILLISECONDS)]),
            ]),
          ]),
        )
        .execute(),
    );
    const marked = await db
      .selectFrom(UPLOADS_TABLE)
      .select(['id', 'disk', 'key', 'created_at'])
      .where('field', '=', PRUNING)
      .where('consumed_at', 'is not', null)
      .execute();
    let pruned = 0;
    let failed = 0;
    let waiting = 0;
    let error: unknown;
    const elsewhere = new Map<string, number>();

    for (const row of marked) {
      const here = row.disk === disk.name;

      if (here) {
        try {
          await this.#deleteFile(disk, row.key);
        } catch (cause) {
          if (failed === 0) error = cause;
          failed++;
          continue;
        }

        // `now` was read before the delete: a row dropped here had a dead policy already when its file went.
        if (this.#sendable(disk, row.created_at, now)) {
          waiting++;
          continue;
        }
      }

      const removed = await retryDeadlock(() =>
        db.deleteFrom(UPLOADS_TABLE).where('id', '=', row.id).where('field', '=', PRUNING).executeTakeFirst(),
      );

      if (Number(removed.numDeletedRows) !== 1) continue;
      pruned++;
      if (!here) elsewhere.set(row.disk, (elsewhere.get(row.disk) ?? 0) + 1);
    }

    const orphans = await this.#sweep(db, disk, now);

    return { pruned, waiting, failed, ...(failed > 0 ? { error } : {}), elsewhere, orphans };
  }

  /** Deletes the files at the root of `disk` that are in upload-key form, have no row and were last written more than a day before `now`. */
  async #sweep(db: Connection<Tables>, disk: Disk, now: number): Promise<PruneOutcome['orphans']> {
    let skipped: SweepConflict | undefined;

    try {
      skipped = this.#options.sweepConflict();
    } catch (cause) {
      skipped = {
        reason: 'its storage could not be compared with the other disks',
        cause: cause instanceof Error ? cause.message : String(cause),
      };
    }

    if (skipped !== undefined) return { listed: true, skipped, deleted: 0, failed: 0 };
    let listed: string[];

    try {
      listed = await disk.list('');
    } catch (error) {
      return { listed: false, deleted: 0, failed: 0, error };
    }

    const candidates = listed.filter((key) => UPLOAD_KEY.test(key));
    let deleted = 0;
    let failed = 0;
    let error: unknown;
    const fail = (cause: unknown) => {
      if (failed === 0) error = cause;
      failed++;
    };

    for (let from = 0; from < candidates.length; from += ORPHAN_BATCH) {
      const batch = candidates.slice(from, from + ORPHAN_BATCH);
      // After the list: a row committed before this lookup is seen. A file for a key is written only after target() handed out its URL, which comes after the row's last insert, so a row that is gone never comes back.
      const found = await db.selectFrom(UPLOADS_TABLE).select('id').where('id', 'in', batch).execute();
      const withRow = new Set(found.map((row) => row.id));

      for (const key of batch) {
        if (withRow.has(key)) continue;

        try {
          const time = (await disk.lastModified(key)).getTime();

          if (!Number.isFinite(time) || time <= 0) {
            fail(new StorageError(`The uploads disk gave no time for "${key}", so its age is unknown; the file stays.`));
            continue;
          }

          if (time >= now - ORPHAN_AGE_MILLISECONDS) continue;
          if (await disk.delete(key)) deleted++;
        } catch (cause) {
          if (!(cause instanceof FileNotFoundError)) fail(cause);
        }
      }
    }

    return { listed: true, deleted, failed, ...(failed > 0 ? { error } : {}) };
  }

  /** Deletes the row of this call's own upload, which has no token yet; a deadlock waits and tries again. `false` when it never went through. */
  async #removeOwn(db: Connection<Tables>, isRetryableDeadlock: (error: unknown) => boolean, id: string): Promise<boolean> {
    for (let attempt = 1; attempt <= SETTLE_ATTEMPTS; attempt++) {
      try {
        await db.deleteFrom(UPLOADS_TABLE).where('id', '=', id).execute();

        return true;
      } catch (error) {
        if (!isRetryableDeadlock(error)) throw error;
        await new Promise((resolve) => setTimeout(resolve, Math.random() * 20 * attempt));
      }
    }

    return false;
  }

  async #insertWithinLimits(
    db: Connection<Tables>,
    driver: UploadDriver,
    row: {
      id: string;
      session: string;
      route: string;
      field: string;
      disk: string;
      name: string;
      maxBytes: number;
      size: number;
      charge: number;
      now: number;
    },
  ): Promise<{ numAffectedRows: bigint }> {
    const { maxOpen, maxOpenBytes, maxOpenTotalBytes, sql } = this.#options;
    const charge = this.#charge(driver);
    // The `bigint` of the other drivers is `signed` on MySQL.
    const bigint = sql.raw(driver === 'mysql' ? 'signed' : 'bigint');
    const open = sql`consumed_at is null and expires_at > ${row.now}`;
    const total =
      maxOpenTotalBytes === 0
        ? sql`1 = 1`
        : sql`(select coalesce(sum(${charge}), 0) from ${sql.table(UPLOADS_TABLE)} where ${open}) + ${row.charge} <= ${maxOpenTotalBytes}`;
    // The key is the id: the sweep of uploads:prune finds a file's row by its id.
    const result = await sql`
      insert into ${sql.table(UPLOADS_TABLE)}
        (id, session, route, field, disk, "key", name, max_bytes, size, created_at, expires_at, started_at, uploaded_at, consumed_at)
      select ${row.id}, ${row.session}, ${row.route}, ${row.field}, ${row.disk}, ${row.id}, ${row.name}, cast(${row.maxBytes} as ${bigint}),
        cast(${row.size} as ${bigint}), cast(${row.now} as ${bigint}), cast(${row.now + this.#options.lifetimeMilliseconds} as ${bigint}), null, null, null
      where (select count(*) from ${sql.table(UPLOADS_TABLE)} where session = ${row.session} and ${open}) < ${maxOpen}
        and (select coalesce(sum(${charge}), 0) from ${sql.table(UPLOADS_TABLE)} where session = ${row.session} and ${open}) + ${row.charge} <= ${maxOpenBytes}
        and ${total}
    `
      .execute(db)
      .catch((error: unknown) => {
        // The table is the app's to make: say which command makes it, not the driver's "no such table".
        const message = String((error as Error)?.message);

        if (message.includes(UPLOADS_TABLE) && /no such table|does not exist/i.test(message)) {
          throw new StorageSetupError(
            `The table ${UPLOADS_TABLE} is missing — run marmeon make:uploads-table, then marmeon migrate.`,
            { cause: error },
          );
        }

        throw error;
      });

    return { numAffectedRows: BigInt(result.numAffectedRows ?? 0) };
  }

  /** Whether the open uploads of `session` (and of all) stand over a limit once `count` more files and `bytes` more bytes are added. */
  async #over(
    db: Connection<Tables>,
    driver: UploadDriver,
    session: string,
    count: number,
    bytes: number,
    now: number,
  ): Promise<'session' | 'total' | undefined> {
    const { maxOpen, maxOpenBytes, maxOpenTotalBytes, sql } = this.#options;
    const charge = this.#charge(driver);
    const open = sql`consumed_at is null and expires_at > ${now}`;
    const mine = await sql<{ files: number | string; bytes: number | string | null }>`
      select count(*) as files, coalesce(sum(${charge}), 0) as bytes from ${sql.table(UPLOADS_TABLE)} where session = ${session} and ${open}
    `.execute(db);

    if (Number(mine.rows[0]!.files) + count > maxOpen || Number(mine.rows[0]!.bytes) + bytes > maxOpenBytes) return 'session';
    if (maxOpenTotalBytes === 0) return undefined;
    const all = await sql<{
      bytes: number | string | null;
    }>`select coalesce(sum(${charge}), 0) as bytes from ${sql.table(UPLOADS_TABLE)} where ${open}`.execute(db);

    return Number(all.rows[0]!.bytes) + bytes > maxOpenTotalBytes ? 'total' : undefined;
  }

  /** The 429 of a target over a limit: `Retry-After` is when the first open upload that counts expires. */
  async #tooMany(db: Connection<Tables>, driver: UploadDriver, session: string, size: number, now: number): Promise<HttpError> {
    const { sql } = this.#options;
    const over = (await this.#over(db, driver, session, 1, size, now)) ?? 'total';
    const oldest = await sql<{ at: number | string | null }>`
      select min(expires_at) as at from ${sql.table(UPLOADS_TABLE)}
      where consumed_at is null and expires_at > ${now} ${over === 'session' ? sql`and session = ${session}` : sql``}
    `.execute(db);
    const at = oldest.rows[0]?.at;
    const seconds = at === null || at === undefined ? 60 : Math.max(1, Math.ceil((Number(at) - now) / 1000));

    return new HttpError(
      429,
      'Too many files are waiting to be sent. Send the form, or wait a little and choose the file again.',
      { 'retry-after': String(seconds) },
      { key: 'marmeon.validation.upload.too_many' },
    );
  }

  #named(name: string): Disk {
    const disk = this.disk;

    if (disk.name !== name)
      throw new StorageSetupError(
        withCode('S2', `An upload is on the disk "${name}", but uploads use "${disk.name}" now (UPLOADS_DISK).`),
      );

    return disk;
  }

  #sign(id: string): string {
    return createHmac('sha256', this.#options.keys[0]!).update(`upload:${id}`).digest('base64url');
  }

  #verify(id: string, signature: string): boolean {
    const given = Buffer.from(signature, 'base64url');

    // One spelling per token: base64url ignores the spare bits of the last character, so four strings decode to these bytes.
    // Only the one `#sign()` wrote is taken, or a list could hold one upload twice.
    if (given.toString('base64url') !== signature) return false;
    // Every key is tried, constant-time: the time tells nothing about which nearly matched.
    let valid = false;

    for (const key of this.#options.keys)
      valid = timingSafeEqual(createHmac('sha256', key).update(`upload:${id}`).digest(), given) || valid;

    return valid;
  }
}

/** The first `count` bytes of an upload's file; on S3 a ranged read of the object the check saw. */
async function readStart(disk: Disk, key: string, etag: string | undefined, count: number): Promise<Uint8Array> {
  try {
    const stream =
      disk instanceof S3Disk && etag !== undefined ? await disk.streamIfMatch(key, etag, count) : await disk.stream(key);

    return await firstBytes(stream, count);
  } catch (error) {
    if (error instanceof FileNotFoundError || error instanceof ObjectChangedError) return new Uint8Array(0);
    throw error;
  }
}

/** The most ID3 tags in a row that are followed: each may cost a read. */
const MAX_TAGS = 4;

/**
 * The {@link SNIFF_BYTES} behind the ID3 tags at the start of a file (`head` are its first bytes): they decide its type, and a tag
 * may be longer than `head`. `undefined` without a tag; past {@link MAX_TAGS} what is there is one more tag, so no audio.
 */
async function behindTags(
  disk: Disk,
  key: string,
  etag: string | undefined,
  head: Uint8Array,
  size: number,
): Promise<Uint8Array | undefined> {
  let behind: Uint8Array | undefined;
  let start = 0;

  for (let tags = 0; tags < MAX_TAGS; tags++) {
    const end = id3End(behind ?? head);

    if (end === undefined) break;
    start += end;
    behind = start < size ? await bytesFrom(disk, key, etag, start, SNIFF_BYTES) : new Uint8Array(0);
  }

  return behind;
}

/** `count` bytes of the file from `start` on (fewer at its end). Throws like the disk when it is gone, or on S3 changed. */
async function bytesFrom(disk: Disk, key: string, etag: string | undefined, start: number, count: number): Promise<Uint8Array> {
  if (disk instanceof S3Disk && etag !== undefined) {
    const found = await disk.rangeIfMatch(key, etag, start, count);

    return firstBytes(found.body, count, start - found.start);
  }

  const { body, range } = await disk.open(key, { range: { start, end: start + count - 1 } });

  // A disk that cannot open a range answers with the whole file.
  return firstBytes(body, count, range === undefined ? start : 0);
}

/**
 * The whole file as the check saw it, or `undefined` when it is gone, changed (on S3: another ETag), shorter or longer than `limit` —
 * the read stops one byte past the limit, so a file that grew never fills memory.
 */
async function readWhole(disk: Disk, key: string, etag: string | undefined, limit: number): Promise<Uint8Array | undefined> {
  let stream: ReadableStream<Uint8Array>;

  try {
    stream = disk instanceof S3Disk && etag !== undefined ? await disk.streamIfMatch(key, etag) : await disk.stream(key);
  } catch (error) {
    if (error instanceof FileNotFoundError || error instanceof ObjectChangedError) return undefined;
    throw error;
  }

  const reader = stream.getReader();
  const bytes = new Uint8Array(limit);
  let size = 0;

  try {
    for (;;) {
      const { done, value } = await reader.read();

      if (done) break;
      if (size + value.byteLength > limit) return undefined;
      bytes.set(value, size);
      size += value.byteLength;
    }
  } catch (error) {
    if (error instanceof FileNotFoundError || error instanceof ObjectChangedError) return undefined;
    throw error;
  } finally {
    await reader.cancel().catch(() => {});
  }

  return size === limit ? bytes : undefined;
}

/** The first `count` bytes of a file after `skip` of them (fewer when it is shorter); the skipped ones are not held. */
async function firstBytes(stream: ReadableStream<Uint8Array>, count: number, skip = 0): Promise<Uint8Array> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let ahead = skip;

  try {
    while (size < count) {
      const { done, value } = await reader.read();

      if (done) break;
      const wanted = value.subarray(ahead);

      ahead = Math.max(0, ahead - value.byteLength);
      // An empty view would keep the whole skipped buffer alive.
      if (wanted.byteLength > 0) chunks.push(wanted);
      size += wanted.byteLength;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }

  const bytes = new Uint8Array(Math.min(size, count));
  let offset = 0;

  for (const chunk of chunks) {
    bytes.set(chunk.subarray(0, bytes.length - offset), offset);
    offset += chunk.byteLength;
    if (offset >= bytes.length) break;
  }

  return bytes;
}
