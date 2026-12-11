# Cache

## Introduction

Some answers take long to compute and change rarely: the numbers of a dashboard, a feed from another service. The cache keeps
such a value under a key for a while, so the next request reads it instead of computing it again. Inject the `Cache` of
`@marmeon/cache`, which every new app has:

```ts title="modules/notes/controllers/ShowNoteStatsController.ts"
import type { Authenticated } from '@marmeon/auth';
import { Cache } from '@marmeon/cache';
import { Controller, type HttpContext } from '@marmeon/http';
import { NoteRepository } from '../NoteRepository.ts';

export class ShowNoteStatsController extends Controller {
  readonly #cache: Cache;
  readonly #notes: NoteRepository;

  constructor(cache: Cache, notes: NoteRepository) {
    super();
    this.#cache = cache;
    this.#notes = notes;
  }

  async handle(ctx: HttpContext<Authenticated>) {
    const stats = await this.#cache.remember(`notes:stats:${ctx.user.id}`, 600, () => this.#notes.statsFor(ctx.user.id));
    return this.view('notes/Stats', { stats });
  }
}
```

`remember()` returns the cached value, or computes it, stores it for 600 seconds and returns it. The same cache keeps the
framework's rate limits and locks, and the [rate limiting](rate-limiting.md) page covers the limits.

## Configuration

| Variable | Default | Effect |
| --- | --- | --- |
| `CACHE_DRIVER` | `file` | Where entries live: `file`, `database`, `redis`, `memory` or a driver a package brings. |
| `CACHE_CONNECTION` | `default` | The database or Redis connection of the `database` and `redis` drivers. |
| `CACHE_PATH` | `storage/framework/cache` | Where the `file` driver keeps entries, relative to the app. |
| `CACHE_PREFIX` | empty | Put in front of every key and lock. It separates keys, not stores: see below. |

A new app's `.env.test` sets `CACHE_DRIVER=memory`.

`CACHE_PREFIX` keeps the keys of two apps apart, but `marmeon cache:clear` empties the whole store, not the prefix: on the `file`
and `database` drivers every entry, rate-limit counters and `job.once` markers of the other app included. Locks stay. So give each
app a store of its own: its own `CACHE_PATH` with the `file` driver, its own database (`CACHE_CONNECTION`) with the `database`
driver, and with `redis` its own `REDIS_PREFIX`, which `cache:clear` stays within.

## Drivers

| Driver | Where the data lives | Use it for |
| --- | --- | --- |
| `file` | A file per key, in `CACHE_PATH`. | One server. |
| `database` | Rows of the `cache` and `cache_locks` tables. | Several processes or servers. |
| `redis` | Keys `<REDIS_PREFIX>cache:<key>` and `<REDIS_PREFIX>lock:<name>`. | Several servers that run Redis anyway. |
| `memory` | The process. Gone when it stops. | Tests. |

The `database` driver needs `@marmeon/database` and the `redis` driver `@marmeon/redis`, which brings the Redis client. Without
the package the app fails at the start and names it: `CACHE_DRIVER=redis needs @marmeon/redis, which is not installed in this
app: marmeon add redis (or pnpm add -E @marmeon/redis@<version of your app>)`. The [Redis](redis.md#which-connection-a-driver-uses) page covers its connection.

The `database` driver needs its tables once:

```sh
pnpm marmeon make:cache-table
pnpm marmeon migrate
```

`make:cache-table` writes the migration into the `system` module, or the module that `--module` names. It is `marmeon publish
@marmeon/cache`: when your app has the migration already, it writes nothing and ends with exit code 0. The migration creates the
tables on the cache's connection, `CACHE_CONNECTION`. See [the framework's tables](migrations.md#the-frameworks-tables).

### A file the cache cannot read

When the `file` driver cannot read the file of an entry or a lock (no permission, a failing disk, too many open files), the
call throws, as the `database` and `redis` drivers do when they cannot answer. A lock is then not taken, `add()` stores nothing
and a counter does not start over. A file that reads but holds no valid entry, such as an empty one that a power loss can
leave behind, counts as absent, and the next write replaces it. A file that `cache:prune` cannot read or remove, or whose
guard stays busy, stays; `cache:prune` still deletes the other expired files and then ends with the first such error.

### Cache drivers

A package or an app can bring a cache driver of its own, such as one for DynamoDB. Its provider lists it in `static cacheDrivers`,
and `CACHE_DRIVER` selects it by name. A driver is a pair of a store and a lock store; the [drivers](drivers.md#cache-drivers)
page has what each must guarantee.

### The database driver and transactions

The `database` driver never writes inside the app's transactions. A failed sign-in counted inside a transaction that rolls back
would be uncounted, and a rate limit would let the next guess through. A lock taken inside one would stay invisible to other
processes until the commit. So the cache writes on a connection of its own:

| Database | What the cache gets | Inside an open transaction |
| --- | --- | --- |
| Postgres | A small pool of its own to the same database, `DB_INFRA_POOL_MAX` connections, 4 by default. | Works. A count or a lock survives a rollback and is visible at once. |
| SQLite, a file of its own | That file. | Works, and survives a rollback. |
| SQLite, the app's own file | The file's one connection. | Throws `InfrastructureTransactionError`. |

A SQLite file has one writer. A second connection to the app's file would wait for the open transaction, forever if the
transaction waits for the cache. So on SQLite give the cache its own file: a second connection in `config/database.ts`, such as
`system` for `storage/system.sqlite`, and `CACHE_CONNECTION=system`. Outside a transaction, the normal case, the app's own file
works too. The [database](database.md#more-connections) page shows how to define a connection.

### MySQL

Select MySQL with `DB_DRIVER=mysql` ([MySQL](database.md#mysql)); this is how the `database` driver works on it. MariaDB is not supported ([D28](errors.md#server-error-codes)). The cache has no
transactions on its own connection, and MySQL reports an upsert that changed nothing as a write. So the cache never decides on
the affected rows of an upsert. An `add` and a lock delete the expired row, then insert. A duplicate key on `add` means the key
is taken. On a lock it means the lock is held: its owner extends it and gets `true`, anyone else gets `false`. When InnoDB picks one
of several racing callers as a deadlock victim, the cache looks for a live row and tries again a few times before it throws.
`unlock` and `forceUnlock` run a deadlocked delete again the same way, and throw only if every attempt deadlocks. A counter is one statement, and so is its refusal at the bound; the count comes back with the statement's own result.

The tables must be exactly what the migration of `marmeon make:cache-table` creates: the same columns and types, text columns that compare
byte by byte (`profile:aB3` and `profile:Ab3` stay two keys), one unique index on `key`, the same other indexes, no foreign keys, no triggers (a trigger is only visible to a role with the `TRIGGER` privilege on the table), and the InnoDB engine. On
first use the cache compares them and refuses a table that differs, before it writes anything, with error [D6](errors.md#server-error-codes)
that names the first difference and the statement that fixes it.

The key column is `varchar(768)`. A key of up to 767 code points is stored as it is (an emoji counts as one code point). A key of
768 or more is stored as its first 703 code points, a `#` and the 64 hex digits of its SHA-256, so two long keys that begin alike
never share a value, a count or a lock.

## Using the cache

| Method | What it does |
| --- | --- |
| `get(key)` | The value, or `undefined`. |
| `put(key, value, ttl?)` | Stores a value. Without a time it never expires. `ttl` is seconds, or a [`Duration`](time.md#spans-of-time) such as `{ minutes: 5 }`. |
| `add(key, value, ttl?)` | Stores the value only when the key is free, and says whether it did. |
| `has(key)` | Whether the key holds a value. |
| `forget(key)` | Removes the key. |
| `increment(key, by = 1, ttl?)` | Adds a whole number and returns the result. |
| `remember(key, ttl, compute)` | The value, or `compute()` stored and returned. |
| `ttlSeconds(key)` | Seconds until the key expires, or `undefined`. |
| `flush()` | Removes every entry. Locks stay. |

Expiry follows the app's clock, so `app.travel()` in a test moves it, except on Redis, whose keys expire by Redis' own clock.

### Values

The cache stores `JSON.stringify(value)` and reads it back with `JSON.parse()`. Every driver does the same, so a value reads
back alike whether you run `memory` in a test and `redis` in production.

The cache refuses a value that has no JSON form with a `TypeError` and error [S11](errors.md#server-error-codes). It checks
before it writes, so nothing is written and a value already stored under the key stays. Refused are a function, a symbol, a
`BigInt` (also inside an object or a list), an object that refers to itself, and a value whose own `toJSON()` throws or returns
nothing. A nested `toJSON()` that returns nothing drops its field, like `undefined`.

Everything else follows the rules of JSON, on every driver:

- `NaN` and `Infinity` come back as `null`, and `-0` as `0`.
- A `Date` comes back as its ISO string, a `Map` or a `Set` as `{}`, and a class instance as a plain object with its own fields.
- In an object, a field that is `undefined`, a function or a symbol disappears. In a list, each becomes `null`.

`undefined` is no value. `put(key, undefined)` and `add(key, undefined)` throw S11, because there is nothing to write. To remove a
key, use `forget()`. `remember()` returns an `undefined` result without storing it, so a miss computes again. To cache a miss,
return `null` from `compute`.

Entries written before this version read as follows. A `database` or `redis` entry written for `undefined`, a function or a
symbol reads `null` until it is overwritten or expires. A `file` entry without a value counts as absent.

`add()` and `increment()` are atomic in every store, and across processes in the `file`, `database` and `redis` stores. Of two
`add()` calls at once, exactly one stores its value. Two processes that count at once never lose a count. A new key of
`increment()` gets the time to live, and an existing one keeps its expiry, so a window does not start over with every hit.

The `file` driver decides `add()`, `increment()` and locks under a guard per key. A process that stands still inside it for more
than 2 seconds (a blocked event loop, a stopped or frozen machine) loses the guard to a waiting one: its change then fails, and
it decides again on the new state, so it never writes on a stale read. A call that keeps losing or waiting for 10 seconds
throws "stayed busy". The driver needs a file system with hard links; without them `add()` and locks on a key that does not
exist yet throw, so put the cache folder on one that has them or use the `database` or `redis` driver. `cache:prune` also sweeps the
leftovers of a guard a crashed process was building.

`remember()` is no lock: when two requests miss at once, both compute the value. When the work must run only once, take a lock.

### Counters

`increment()` counts in whole numbers from -9,007,199,254,740,991 to 9,007,199,254,740,991 (`Number.MAX_SAFE_INTEGER`). A key holds
a counter when it holds such a number. Anything else starts over at the step, with the new expiry: a missing or expired key, a
fraction, a string (also the string `"5"`), an object, a boolean, `null`, and a whole number outside the range, such as one you
stored with `put()`.

A step that would take the count past the range throws a `RangeError` with error [S11](errors.md#server-error-codes). The count and
its expiry stay as they were, and a smaller step that still fits counts. A step the other way counts too. Every built-in driver
gives the same answer, and the check is part of the atomic step, so two processes counting at the edge at once get exactly the
steps that fit.

A whole number stored outside the range reads with `get()` as the nearest double. This includes a `database` or `redis` counter
of an earlier version that counted past it. `increment()` starts over at the step with the new expiry, and
`RateLimiter.attempts()` reads 0.

## Locks

A lock lets one process do a piece of work while others wait or give up. It is held for a span of time at most (seconds, or a [`Duration`](time.md#spans-of-time)), so a holder
that crashes cannot block it forever:

```ts title="modules/notes/controllers/ExportNotesController.ts"
import type { Authenticated } from '@marmeon/auth';
import { Cache } from '@marmeon/cache';
import { abort, Controller, type HttpContext } from '@marmeon/http';
import { NoteExports } from '../NoteExports.ts';

export class ExportNotesController extends Controller {
  readonly #cache: Cache;
  readonly #exports: NoteExports;

  constructor(cache: Cache, exports: NoteExports) {
    super();
    this.#cache = cache;
    this.#exports = exports;
  }

  async handle(ctx: HttpContext<Authenticated>) {
    const exported = await this.#cache.lock(`notes:export:${ctx.user.id}`, 60).get(() => this.#exports.build(ctx.user.id));
    if (!exported.ok) abort(423);

    return this.back();
  }
}
```

- **`get()`** tries once and says whether it took the lock. `get(callback)` runs the callback while holding it, releases it
  and returns `ok(result)`, or `err({ kind: 'locked' })` without calling it when someone else holds the lock — a
  [`Result`](errors.md#results), so a callback that returns `false` is not mistaken for a taken lock. Returned from a
  `transaction()` callback, `locked` rolls the transaction back ([transactions](transactions.md#returning-an-err)).
- **`block(wait, callback)`** waits up to `wait` (seconds, or a `Duration`) for the lock, trying every 250 milliseconds, runs the
  callback while holding it, releases the lock and returns `ok(result)`. A lock that stays held gives `err({ kind: 'timeout' })`
  and the callback never runs. Returned from a `transaction()` callback, `timeout` rolls the transaction back
  ([transactions](transactions.md#returning-an-err)). Without a callback `block()` throws a `TypeError`: to try once, use `get()`.
- **`release()`** frees the lock only while this lock object holds it. A lock that expired and was taken by another stays
  theirs.
- **`forceRelease()`** frees it, whoever holds it. **`owned()`** says whether this object holds it now.

Each lock object has a random owner token. `cache.lock(name, ttl, owner)` makes an object with a known owner, so a job can
release a lock that a request took, given the lock's `owner`. The time to live must be positive, and `owner` a non-empty string.

If freeing the lock fails after the callback of `get(callback)` or `block()` returned, for example because the store is
unreachable, the call rejects with the error of the store although the callback ran, and the lock stays until its time is up. A
callback that throws keeps its own error, and a failure to free the lock after it is dropped: the lock stays until its time
is up, and nothing reports it, since a lock has no logger.

A lock taken for work inside a transaction must go when the transaction rolls back. `afterRollback(() => lock.release())` of
`@marmeon/database` does that, and the [transactions](transactions.md#after-a-rollback) page explains it.

> [!WARNING]
> The `file` driver locks only one machine, and `memory` only one process. With several servers, or a worker on another machine,
> use `database` or `redis`, or two processes take the same lock.

## What else the cache holds

The framework keeps its own counters and locks in the same cache:

| What | Keys | Read more |
| --- | --- | --- |
| Rate limits | The counters of `throttle()` and the `RateLimiter`. | [Rate limiting](rate-limiting.md#where-the-counts-live) |
| Live validations | Their own limit, 30 a minute per route and address. | [Validation](validation.md#live-validation) |
| Unique jobs, `withoutOverlapping` and `job.once` | `queue:unique:…`, `queue:overlap:…`, `queue:once:…`, `queue:once-lock:…` | [Queues](queues.md#unique-jobs) |
| `rateLimited()` jobs | `queue:rate:<job>/<seconds>/<key>`, a whole number per window. | [Queues](queues.md#rate-limited-jobs) |
| Queue limits | `queue:limit:` and a JSON list of connection, queue and seconds, such as `queue:limit:["redis","mail",60]`, a whole number per window. | [Queues](queues.md#limiting-a-queue) |
| `throttleExceptions()` jobs | `queue:exceptions:<job>/<seconds>/<by>`, a whole number per window. | [Queues](queues.md#pausing-after-errors) |
| Routes that `block()` | `session:<key>`, the session's store key, never its id. | [Session](session.md#requests-that-must-not-overlap) |
| `onOneServer()`, `withoutOverlapping()` and missed runs of the scheduler | `schedule:…` | [Task scheduling](scheduling.md#several-servers-and-long-runs) |

So the warning above holds for all of them: with more than one server, the cache must be one they share.

## Expired entries and clearing

The `file` and `database` stores keep an expired entry until it is read or overwritten. The `memory` store also clears expired
entries and locks as it writes, a few at a time, because `cache:prune` in the scheduler's process cannot reach a web process's
memory. `cache:prune` deletes expired entries and locks, and never touches one that is still valid. Redis expires keys by
itself, and the command says so. Schedule it in a module's schedule, which counts once the module lists it as `schedule` in its
definition, as the [task scheduling](scheduling.md#defining-tasks) page shows:

```ts title="modules/system/schedule.ts"
import { defineSchedule } from '@marmeon/scheduler';

export const schedule = defineSchedule((s) => {
  s.command('cache:prune').hourlyAt(25).withoutOverlapping().onOneServer();
});
```

`cache:clear` empties the cache: every entry, never a lock. Rate-limit windows, the queue's `job.once` markers and the scheduler's
record of its last run go too. Once [`queue:restart`](queues.md#restarting-workers) has run, clearing the cache makes every queue worker end after its running jobs, and it undoes [`queue:pause`](queues.md#pausing-a-queue): every paused queue is claimed again. Clear it after `migrate:fresh`, when ids start over and an old marker would match a new record. On
Redis it deletes only the keys of the cache, never the whole database.

## Testing

Tests usually run on `CACHE_DRIVER=memory`, which `.env.test` sets. The cache, its locks and the rate limits read the time from
the app's clock: `app.travel({ minutes: 1 })` lets an entry expire or a rate-limit window pass without waiting. The
[time](time.md) page covers the clock in tests.
