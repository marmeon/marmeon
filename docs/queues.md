# Queues

## Introduction

Some work does not belong in a request: a mail to send, numbers to count again, a file to build. The queue keeps such work as a
**job** and a worker runs it later, in a process of its own, so the request answers at once. A job is a class with `handle()`,
built through the container like a controller, with a stable name and a schema for its payload:

```ts title="modules/auth/jobs/SendWelcomeMailJob.ts"
import { Translators } from '@marmeon/i18n';
import { Mailer } from '@marmeon/mail';
import type { JobContext, JobPayload } from '@marmeon/queue';
import { rules as r } from '@marmeon/validation';
import { AppConfig } from '../../../config/app.ts';
import { WelcomeMail } from '../mail/WelcomeMail.ts';
import { UserRepository } from '../UserRepository.ts';

export class SendWelcomeMailJob {
  static readonly job = 'auth.send-welcome-mail';
  static readonly schema = r.object({ userId: r.integer() });
  static readonly tries = 5;
  static readonly backoff = [10, 60, 300];
  static readonly timeout = 30;

  readonly #users: UserRepository;
  readonly #mailer: Mailer;
  readonly #translators: Translators;
  readonly #app: AppConfig;

  constructor(users: UserRepository, mailer: Mailer, translators: Translators, app: AppConfig) {
    this.#users = users;
    this.#mailer = mailer;
    this.#translators = translators;
    this.#app = app;
  }

  async handle(payload: JobPayload<typeof SendWelcomeMailJob>, job: JobContext): Promise<void> {
    const user = await this.#users.find(payload.userId);
    if (!user) return job.discard('the account no longer exists');
    const link = new URL('/users/me', this.#app.url).href;
    await job.once(`welcome-mail:${user.id}`, () => this.#mailer.send(new WelcomeMail(user, link, this.#translators.for(user.locale))));
  }
}
```

Any code that injects the `Queue` dispatches it, here a listener of the `Registered` event:

```ts title="modules/auth/listeners/QueueWelcomeMail.ts"
import type { Registered } from '@marmeon/auth';
import { Queue } from '@marmeon/queue';
import { SendWelcomeMailJob } from '../jobs/SendWelcomeMailJob.ts';

export class QueueWelcomeMail {
  readonly #queue: Queue;

  constructor(queue: Queue) {
    this.#queue = queue;
  }

  async handle(event: Registered): Promise<void> {
    await this.#queue.dispatch(SendWelcomeMailJob, { userId: event.user.id });
  }
}
```

The payload holds the account's id, never the account: the job reads the record as it is when it runs. A job runs outside any
request, so it takes its links from `APP_URL` and its language from the account. `marmeon dev` starts a worker next to the
server, so the job runs a moment later. Queued [listeners](events.md#queued-listeners), [mails](mail.md#sending-mails) and
[notifications](notifications.md#sending-notifications) are jobs of the same queue.

## What the queue promises

Read this part before you write a job. It decides how a job must be written.

### At least once

A job runs **at least once**. A worker can die after `handle()` did its work and before it reported the job done. The job then
comes back and runs again. Exactly once would need the other side, such as an SMTP server or a payment API, to take part. Write
`handle()` so that a second run does no harm: read the record again, check whether the work is done, then do it.

The queue gives you two tools for that:

- **`job.id`** stays the same over every attempt and every retry, also after `queue:retry`. Pass it to an API that takes an
  idempotency key.
- **`job.once(key, fn)`** runs `fn` unless it already ran for `key`. After `fn` succeeds, a marker for the key goes into the
  app's cache for a day, or for `{ for }`: seconds, or a duration such as `{ hours: 1 }`, at most 2,147,483,647 seconds (more is a `QueueError`). A later attempt, a retry or another job with the same key skips it, and
  `once()` resolves `false`. Put an id into the key: `` `welcome-mail:${user.id}` ``.
  If freeing the lock after `fn` fails with an error, or the cache does not answer the release within 2 seconds, `once()` still returns its result, the lock expires on its own, and the worker or the `sync` connection logs a warning (in `failed()` too). If `fn` throws, `once()` rejects with its error.

`once()` makes repeats rare, not impossible: a worker that dies after `fn` and before the marker runs `fn` again. While one attempt
runs `fn` for a key, another attempt with the same key does not run it alongside. That attempt goes back to the queue for five
seconds and does not count, so it runs again also when the job has only one try. It runs `handle()` from the start each time,
every five seconds for as long as the other attempt holds the key, without using up a try. Put `job.once()` first in `handle()`,
or keep what runs before it safe to repeat.
`once()` needs `@marmeon/cache`, and with workers on several machines a cache they share: `database` or `redis`.

### Inside a transaction

A dispatch inside `connections.transaction()` belongs to the transaction. You write nothing extra:

| Connection | Inside a transaction |
| --- | --- |
| `database`, on the same database connection | The job is a row written in the transaction: there with the commit, gone with a rollback. |
| `redis`, `sync`, or `database` on another connection | Held until the outermost commit, dropped on a rollback. A `sync` job then runs after the commit, outside the transaction, and its error is thrown by the `transaction()` call. |

So a registration that rolls back sends no welcome mail, and a worker never reads an account that is not committed yet. A worker
runs every job **outside** any transaction, and so do the `sync` connection and the test fake. Inside
`connections.transaction()`, `queue.using(trx).dispatch(…)` writes through the `trx` it hands you and follows the transaction like
`queue.dispatch()` does: `JobQueued` fires after the commit and not at all after a rollback, a `sync` job runs after the commit, and a
unique job's lock is freed when the transaction rolls back. `JobQueued` does not fire either when a savepoint around the dispatch rolls
back (a nested `transaction()`, or a write of a repository that runs in a savepoint, such as `tryInsert()`), and a `sync` job does not run then. The same holds when a `db.transaction()` of yours around that nested `transaction()`, repository write, batch or flow rolls back.
`queue.using()` takes only a transaction: the connection itself, or anything else, throws a `QueueError`.
On MySQL, a claim with the `database` driver through `queue.using(trx)`, or by a driver on a transaction of yours, is refused with a `QueueError` unless that transaction began at `READ COMMITTED` ([MySQL](#mysql)).

A transaction you begin yourself on Marmeon's `db` (`db.transaction().execute(…)` or `db.startTransaction()`), or one of a second connection, reports neither its commit nor its rollback. A job
written through it with the `database` driver is a row of that transaction, but `JobQueued` is not fired (nothing says when it
commits), and a `sync` job, a `sync` batch or flow, or a unique job is refused with a `QueueError` — dispatch those inside `connections.transaction()`. Pass the `trx` itself: a handle derived from it (`trx.withSchema()`,
`trx.withPlugin()`) is not bound, so it counts as a transaction you began yourself. The
[transactions](transactions.md#what-joins-a-transaction) page explains the transaction context.

Inside `connections.transaction()`, the `database` driver's writes on the transaction's connection run one after the other:
`queue.dispatch()` and `queue.batch()` without `using()`, and writes through `queue.using(trx)`, whether `trx` or a handle
derived from it, such as `trx.withSchema()`, is passed. A batch or flow that the database refuses takes back only its own rows,
also next to dispatches and other batches or flows you start at the same time. Two batches or flows without `using()` started
together run one after the other, too. Start such writes together with `Promise.allSettled()`, not `Promise.all()`:
`Promise.all()` rejects at the first refusal while the other writes still run, and the transaction must not go on or end before
all of them have settled. A plugin that starts a write without `await` is the exception
([below](#dispatching-from-a-plugin-of-the-handle)). Send a statement of your own on the transaction after a batch or flow (with or without `using()`) has sent its savepoint, while it is still being written, and the statement throws `TransactionError` and is not sent. It would run inside the savepoint, and a refusal of the batch or flow would take it back. A statement that you send before the savepoint runs as usual. The same holds for a statement through your own `db.transaction()` or `db.startTransaction()` handle beside a batch or flow of `queue.using(trx)`, or a `transaction()` or `tryInsert()` of a bound repository ([Savepoints beside each other](transactions.md#savepoints-beside-each-other)).

If the transaction's callback returns while a batch or flow through `queue.using(trx)` is still being written, the transaction
rolls back instead of committing and throws a `TransactionError` ([D24](errors.md#server-error-codes)), and nothing of the batch or
flow is kept. A nested `transaction()` rolls back only its savepoint. If the callback returns before the batch or flow has set its
savepoint, the transaction commits, and the batch or flow is refused with an error and writes nothing. This holds for the `trx` of
`connections.transaction()` and for the transaction of `db.transaction()` or `db.startTransaction()` on Marmeon's `db`. A transaction of
a Kysely that Marmeon does not own is not guarded that way, so there you await every batch and flow.

The writes of the `database` failed-job store (recording, forgetting, flushing and pruning) are part of this order; a worker's claims are not.
Neither is a nested `connections.transaction()` of your own: it is a savepoint too.
A `queue.dispatch()` that queues its write while a nested transaction that you started beside it is running throws `TransactionError` and writes no job; the lock of a unique job is freed. A dispatch that queued its write before the nested transaction sent its savepoint runs as usual. Await a nested
transaction before you dispatch next to it.

A nested transaction (a `transaction()`, or a `db.transaction()` inside `connections.transaction()`) that you start beside a batch or
flow through `queue.using(trx)` while it is being written is refused with a `TransactionError`. So is a batch or flow you start while
a nested `connections.transaction()` started elsewhere in the callback is still running. Run them one after the other, as two nested
transactions already must. A batch or flow that you start while a `db.transaction()` started elsewhere in the callback is still running is refused as well.
So is one that you start while a `db.startTransaction()` is open, unless it goes through that transaction's own `trx`. A call of a repository that joins the transaction without `using(trx)` and runs a nested `transaction()` of its
own (`tryInsert()`, for example), made in a `Promise.all()` next to a batch or flow, is refused. A nested transaction that a plugin starts from inside the write belongs to it.
The same holds for `transaction()`, `tryInsert()` and the other savepoint calls of a repository bound with `using(trx)`, for `create()` of a factory bound with `using(trx)` on MySQL, and for
`savepoint()`, `rollbackToSavepoint()` and `releaseSavepoint()` of a transaction from `db.startTransaction()`
([Savepoints beside each other](transactions.md#savepoints-beside-each-other)). A `savepoint` or `rollback to` statement you write
as SQL is not guarded: don't run it beside a batch or flow. In a refreshed test on Postgres or MySQL, a transaction that the test or a worker begins itself (outside `connections.transaction()`) shares the test's connection with the requests, and neither side is refused beside a batch or flow ([Database testing](database-testing.md#how-the-database-is-reset)).

#### Dispatching from a plugin of the handle

A Kysely plugin on the handle you pass to `queue.using()` sees the statements of the queue's writes, but not the savepoint around a
batch or flow, which the database connection sets and ends itself. A write that this plugin
starts belongs to the write it was started from, with or without `await`. That holds whether the plugin writes through
`queue.using()`, or through `queue.dispatch()` or `queue.batch()` without it inside `connections.transaction()`:

- It runs at once, inside that write, and the outer write waits for it before it ends.
- Writes that one write started run one after the other, through one handle in the order they were started. A refused batch
  takes back only its own rows, not a dispatch the plugin started beside it.
- Statements of the outer write that run while a child you did not await is still sending are not ordered with it. A refusal of
  such a child's batch or flow takes back what the outer write sent in the meantime.
- A refusal of the outer batch or flow takes it back too, even when its own promise had resolved. `JobQueued` does not fire for the
  jobs the plugin dispatched, and a `sync` job, batch or flow it dispatched does not run.
- A write the plugin starts when the savepoint of the outer write is already over is not taken back by a refusal.
- A `sync` job, batch or flow the plugin dispatches outside `connections.transaction()` runs at once, and the outer write does not
  wait for it.
- On PostgreSQL, a failing dispatch of the plugin makes the outer batch or flow fail too, with the error of the aborted
  transaction and not its own cause. A batch or flow of the plugin has a savepoint of its own and does not.
- A timer started from the plugin that keeps dispatching holds the outer write up until it stops.
- A write on another transaction holds the outer write up until a statement running there right now is over, such as an open
  stream.

> [!WARNING]
> Await every write a plugin starts.

Some writes wait for ever:

- A write that waits for the promise of the write it was started from.
- A write that waits for a write the same outer write started after it: those run one after the other.
- A write that the outer write waits for but that was started elsewhere, such as a timer that was already running. The queue
  does not recognise it.
- A write on another transaction behind a statement there that waits for a lock the outer transaction holds. On MySQL it ends
  with the lock wait timeout.

Such a write holds up only its own transaction, not the ones that come after it on the same connection. In a test with an
isolated connection it holds up the rest of that test.

### Secrets in payloads

The `jobs` and `failed_jobs` tables, and Redis, are a database: a reset link or a signed URL in a payload is a secret at rest.
Keep ids in a payload and read the rest in the job. When a payload must carry a secret, or personal data such as an address,
encrypt it:

```ts title="modules/auth/jobs/SendPasswordResetLinkJob.ts"
import { rules as r } from '@marmeon/validation';

export class SendPasswordResetLinkJob {
  static readonly job = 'auth.send-password-reset-link';
  static readonly schema = r.object({ email: r.string(), locale: r.string() });
  static readonly encrypted = true;

  async handle(): Promise<void> {
    // creates the token and queues the mail
  }
}
```

`static encrypted = true` encrypts the payload with the app's `APP_KEY`, and `APP_PREVIOUS_KEYS` still decrypt it. It needs
`@marmeon/encryption`, which every new app has; without it the start fails. A plain payload for an encrypted job is never run:
the job fails at once. The framework's own jobs are always encrypted: queued mails with their links, queued listeners and queued
notifications. The error text in `failed_jobs` and the worker's log lines are [redacted](logging.md#keeping-secrets-out-of-the-log)
like any log entry. A schema's own error text quotes the value it rejected, so when the payload of an encrypted job does not match its
schema, at dispatch or in a worker, the error, the retries, `failed_jobs`, the log line and the error reporters name the fields
only (`fields: token`), never the values. The full issues stay on the error's non-enumerable `issues` property.

The queue treats any error with a non-empty `issues` array the same way, when `handle()` of an encrypted job throws it. In a worker,
`failed_jobs`, the log lines and the error reporters then show no value that its issues quote. It also holds when another error
carries it, such as the error of a timeout. Along `cause`, `failed_jobs` and the error reporters name its fields. The log line shows
the text of the outer error only. What hangs on `errors`, `error` or `suppressed` is dropped. An error that `failed()` throws is
logged the same way.

The queue looks into `cause`, `errors`, `error` and `suppressed` of each error, and into arrays, sets, maps and other objects that
they hold. It does not look into other properties of an error. A bare array of issues as `cause` is not recognised: only an `issues`
property counts.

An error around such an error keeps its name, its own `code` and `status`, and its text, but none of its other properties. Its text
is left out when it quotes the message of the error with the issues, or of an error that one holds. Of a message longer than
250 characters, its first 250 are enough. The queue does not find another part of it that your code copies into another error.
In a very large error, any text may be left out although it quotes nothing, also that of the error itself.

The queue looks 10 levels and 1000 objects far. An error that holds more is treated like one around an error with issues. When
something beyond the limits is no error, or is an error that holds others, the queue cannot check any text against it. Every error
around it then loses its text, its name and a `code` that is a string.

`failed()`, `retryDelay()` and `JobFailed` get the original error. What your code logs or sends from there is up to you. A report that the job's own code makes
with `ErrorReports` while it still runs carries the error as it is.

The operations on the [channels](observability.md#the-channels) get the reduced error of an encrypted job too, and so do the spans
of `@marmeon/otel` and the entries of the [devtools](devtools.md). That covers the job's attempt, its dispatch, and what it does
inside, such as sending a mail. The `event` channel carries the `JobFailed` event itself, with the original error.

On `sync`, the caller of a dispatch gets the original error. When a request, a scheduled task or a command lets the error of an
encrypted job through, the error reporters, the `exception` channel and the log line of the request or the task name the fields
only, and so does what a command prints to your terminal. The reporters do that for each `cause` of an error too. Text that your
code copies from the error into another one is not found. The `exception` channel carries an error that you wrap around it as it
is, with the original `cause`, unless a job threw your wrapper (see below). The log line of a failed batch member and the line for a `failed()` that
throws are written as in a worker.

The framework shows an error object that an encrypted job failed with reduced from then on, in a worker and on `sync`. That
covers an error with issues, and one that holds such an error. It also applies when a subscriber of a channel throws the
object, when you pass it to `ErrorReports`, or when another job or a request throws it. Where the shown text names the fields,
it names the first job. The errors with issues inside it are shown reduced too, and so is any other error inside it whose text
quotes one, or that an error with issues holds. Within the limits above, any other error keeps its text, also for an encrypted job.

A job that is not encrypted keeps the text of its own errors in its log lines, in `failed_jobs`, on the channels and in its
span. In a worker, the error reporters name the fields. On `sync`, the error reaches them as it is, and only the log line of a
failed batch member names the fields.

Such a job can let the error of an encrypted `sync` job through, as it is or as the `cause` of its own error. Then its log
lines, `failed_jobs`, the error reporters, the channels, the spans and the devtools show the encrypted job's error reduced. Your
error around it is shown as a copy with its name, text, own `code` and `status`, and `cause`. Its text is left out when it quotes
the message of that error. The queue finds that error within the limits above. When it lies beyond them, or
behind a property that cannot be read, your log lines, `failed_jobs`, channels and spans show your error as it is.

The field names can include the keys of a record. A key stays when it looks like a field name: it starts with a letter, `_`
or `$`, and has at most 32 letters, digits, `_` or `$`. So do not key a record by a secret.

A schema can throw instead of reporting an issue, such as a `transform()` that calls `JSON.parse()`. The text of its error
can quote the value. For an encrypted job the queue leaves out that error's text, stack and cause, and names its class. The
message starts with `The static schema of auth.send-password-reset-link threw (SyntaxError).` The error for a payload that
cannot be written as JSON leaves out that text too, and lists the possible causes. To find the mistake, run the schema on a
payload of your own in a test. Or let the schema report: put a `custom()` before the `transform()`, and the error names its
field. A job that is not encrypted keeps the text. The queue does not check what your `handle()`, or an `Encrypter` of your
own, puts into an error: keep secrets out of it.

The queue catches only what the schema waits for. A `transform()` of Marmeon's rules that returns a promise must be an `async`
function: without `async` it throws a `TypeError`. Await a promise inside the result yourself, and with another library use its
async schema. Otherwise the promise stays in the checked data. When it rejects, Node.js ends the process and prints the text of
the error.

Keys are not encrypted: a `unique` key, and the key of `withoutOverlapping()`, `job.once()`, `rateLimited()` or the `by` of
`throttleExceptions()`. They name locks, markers and counters in the [cache](cache.md), and a unique key is also stored with
the job, except with `uniqueUntil: 'expiry'`. The queue's own log lines and error messages leave them out. An error of the
cache can name its cache key, and your key is part of it: such an error reaches the log and `failed_jobs`,
[redacted](logging.md#keeping-secrets-out-of-the-log) like any other. The [`queue.dispatch`
message](observability.md#the-channels) carries the unique key, and the [devtools](devtools.md#what-they-record) record it
while you develop. A failing `unique` assertion of the queue fake in your tests prints unique keys too. Use an id in a key,
never a secret or personal data.

## Writing jobs

### Generating a job

`make:job` writes a job class with a stable name taken from the class name:

```sh
pnpm marmeon make:job SendInvoiceReminderJob --module=billing
```

The job lands in `modules/billing/jobs/SendInvoiceReminderJob.ts` with the name `billing.send-invoice-reminder`. A worker runs
only the jobs its app knows: a module's `jobs`, or a provider's `static [providerJobs]` (see [package development](package-commands.md#jobs)). `make:job` adds the class to its module (`--no-register` prints the lines instead). The module ends up like this:

```ts title="modules/billing/index.ts"
import { defineModule } from '@marmeon/core';
import { SendInvoiceReminderJob } from './jobs/SendInvoiceReminderJob.ts';

export default defineModule({
  name: 'billing',
  jobs: [SendInvoiceReminderJob],
});
```

A dispatch of a job that neither a module nor a provider lists throws and says where to add it; `marmeon dev` and `marmeon build` warn about a job class
that no module lists and no provider your app lists (see the [development server](console.md#the-development-server)). Two jobs with one name, or a name under `marmeon.`, which
belongs to the framework, stop the app at the start.

### The job class

| Static | Default | What it does |
| --- | --- | --- |
| `job` | required | The stable name the queue stores, at most 255 characters (a longer name stops the start with a `Q4` error). Never derived from the class name, so renaming the class breaks no waiting job. |
| `schema` | required | The payload's schema. Checked at the dispatch and again before `handle()` runs. See [a payload the schema changes](#a-payload-the-schema-changes). |
| `tries` | `1` | Attempts in all. `1` means no retry. |
| `backoff` | `0` | The wait before the next attempt: one value, or one per retry, such as `[10, { minutes: 1 }, 300]`. A number is seconds, at most 2,147,483,647. The last repeats. |
| `jitter` | none | Takes off up to this share of each wait after a failed attempt, at random: `0.2` waits 80 to 100 percent. A number above `0` and up to `1`. See [Backoff](#backoff). |
| `retryDelay` | none | A function `(attempt, error)` that returns the wait after a failed attempt. See [Backoff](#backoff). |
| `retryFor` | none | The longest a job keeps retrying from its dispatch: seconds, or a duration such as `{ minutes: 10 }`. See [Limits by time and by errors](#limits-by-time-and-by-errors). |
| `maxExceptions` | none | The most attempts that may end with a thrown error, a whole number from `1`. See [Limits by time and by errors](#limits-by-time-and-by-errors). |
| `queue` | none | The queue a dispatch of this job uses when it names none, such as `'mail'`. A string; a queued listener's `static queue` is an object, which a job class does not take. |
| `connection` | none | The queue connection a dispatch of this job uses when it names none. A name no connection has throws a `QueueError` at the dispatch, never a fall back to `QUEUE_DRIVER`. A worker takes such jobs only with `queue:work --connection=<name>`. |
| `timeout` | `60` | How long an attempt may take before `job.signal` aborts: seconds, or a duration such as `{ minutes: 2 }`. |
| `encrypted` | `false` | Encrypts the payload in the queue, and the [result](#job-results) too. |
| `result` | none | The schema of what `handle()` returns. With it the queue keeps the value for [`queue.result()`](#job-results); without it nothing is kept. Anything but a Standard Schema stops the start (Q4). |
| `resultFor` | one day | How long a result can be read: seconds above `0`, at most 2,147,483,647, or a duration. Needs `result`; anything else stops the start (Q4). |
| `middleware` | none | Job middleware that runs around each attempt. |

`handle(payload, job)` gets the output of the schema, typed with `JobPayload<typeof YourJob>`, and the `JobContext`: the job's
`id`, `name`, `attempt` from 1, `tries`, `queue`, `connection` and `signal`. A new instance is built for every attempt, in a
container scope of its own, so scoped services are fresh each time.

The payload is stored as JSON, and the schema must describe JSON. A schema with a `Date`, a `Map` or a record class is a compile
error at the dispatch, with this message:

```text
A job payload is stored as JSON — its schema must describe JSON (strings, numbers, booleans, null, arrays, plain objects); pass IDs, not records, Dates or Maps
```

A `handle()` whose payload type differs from the schema's output is a compile error too.

`tries` and `backoff` are stored with each job at its dispatch. A job that waits through a deploy keeps the policy it was
dispatched with, even when a worker of the new version does not know the class yet. `jitter`, `retryDelay`, `retryFor` and `maxExceptions` are not stored: the
worker reads them from its own class.

### A payload the schema changes

A schema may change its payload, such as a number from a string. The queue stores the payload as you dispatched it, and `handle()` gets the schema's output. The schema runs again for each attempt, in the worker, so make a random value, a time or anything of the request, such as its user or tenant, before you dispatch.

Return the change from the schema, and leave its input alone. `r.object()` and `r.array()` do that: they build a new value. A schema you write yourself, or one of another library that passes its input through, can change that input in place. Then the queue stores the changed input, except for an addition that it can take out again:

- What stays the same when the schema runs again is stored as changed, such as `payload.at ??= Date.now()`. Every attempt gets that value.
- What the schema adds around a text or a list, the same on each run, such as a prefix or a new last member, is stored without it. So is a value that the payload did not have and that grows on each run, such as a counter. The worker adds it once, with the worker's own values.
- Any other change that the schema makes on each run is stored as changed, and the worker applies it again: a number it converts, a text it hashes, a list it shortens, a random value. Then the additions beside it are stored too, and the worker repeats them. The same is true of a list that it adds to and whose other members it changes or reorders.

When the schema rejects its own change, the job waits and fails after six hours. On the `sync` connection the dispatch throws, or `transaction()` does after the commit when you dispatch inside one. A change that JSON cannot write at all, such as a `BigInt` or a cycle, is refused at the dispatch.

A schema does not keep a secret out of the queue. When it returns a masked value, the payload is still stored as you dispatched it. Mask the value before the dispatch, or [encrypt the payload](#secrets-in-payloads).

## Dispatching jobs

`dispatch()` checks the payload, queues the job and resolves with its id:

```ts title="modules/billing/controllers/SendRemindersController.ts"
import type { Authenticated } from '@marmeon/auth';
import { Controller, type HttpContext } from '@marmeon/http';
import { Queue } from '@marmeon/queue';
import { SendInvoiceReminderJob } from '../jobs/SendInvoiceReminderJob.ts';

export class SendRemindersController extends Controller {
  readonly #queue: Queue;

  constructor(queue: Queue) {
    super();
    this.#queue = queue;
  }

  async handle(ctx: HttpContext<Authenticated>) {
    await this.#queue.dispatch(SendInvoiceReminderJob, { userId: ctx.user.id }, { delay: { minutes: 5 }, queue: 'mail' });
    return this.back();
  }
}
```

| Option | What it does |
| --- | --- |
| `delay` | A [`Duration`](time.md#spans-of-time), seconds or an object such as `{ minutes: 5 }`, before the job may run, at most 2,147,483,647 seconds (about 68 years); more is a `QueueError`. The `sync` connection runs the job without it and logs a warning; see [Drivers](#drivers). |
| `queue` | The queue's name. Without it the job class's `static queue`, then the connection's default queue, `default` unless configured. |
| `connection` | The queue connection. Without it the job class's `static connection`, then `QUEUE_DRIVER`. |
| `priority` | A whole number from -1000 to 1000, 0 without it. A lower number runs first within its queue; a driver that does not order by priority refuses another number with a `QueueError`, and `sync` ignores a valid one. A job that `job.batch.add()` adds takes the priority of the job that adds it, and no delay. See [Priorities](#priorities). |

`bulk([[Job, payload], [Job, payload]])` queues several jobs and resolves with their ids. Every payload is checked before the
first is queued, so one bad payload queues none. `size(queue?, { connection? })` counts the jobs that wait or run on a queue.

Each job of a `bulk()` goes to the queue of its own class when the options name none. Without a `connection` option, the jobs must all
end up on one connection, their classes' `static connection` or the default: jobs that name different ones throw a `QueueError` that
lists the classes, and none is queued.

`bulk()` hands the jobs to the driver in one call. The `database` driver writes them in a few multi-row `insert` statements,
as many rows each as the database binds in one statement (about 8,000 on SQLite, 16,000 on Postgres), so 2,000 jobs take one. The
`redis` driver pushes them in one script call. A driver of your own without `pushMany` ([drivers](drivers.md#queue-drivers-and-failed-job-stores))
gets one `push` per job.

Inside `connections.transaction()` on the same database connection, the inserts are part of the transaction. The transaction
stays open for the few statements, and every row lock it already holds (a `forUpdate()` read, say) is held that long. Do the
locking work last.

Outside a transaction the `database` driver writes a batch that needs more than one statement in a transaction of its own, so
`bulk()` queues all of the jobs or none. On `redis` the script is one call and nothing else runs between the jobs.

The jobs still go to the driver one after the other when it has no `pushMany`. Then a failure midway leaves the earlier jobs queued,
unless they are rows of a transaction that rolls back. With `sync`, `bulk()` runs the jobs one after the other, so the earlier ones have
already run when a later one throws. Where the push waits for the commit (`redis`, another database connection, a custom driver), a failure
is thrown by `transaction()` although the data is committed ([after the commit](transactions.md#after-the-commit)); a crash between the
commit and the push loses the jobs.

Bound a set of jobs of unknown size. Take the list from a validated input with a limit (`r.array(…).max(100)`), or cut it in slices.

## Running workers

`marmeon queue:work` takes jobs from the queue and runs them, one at a time or `--concurrency` at once, until it is stopped:

```sh
pnpm marmeon queue:work
```

Its first line says what it serves and which environment it assumed, such as `Processing jobs of the database connection: every
queue (oldest first) — in production (APP_ENV=production)`. On a server, set `NODE_ENV` in the worker's environment, not only in `.env`:
a worker that is `development` only because of the app's `.env` logs a warning and runs anyway. The
[configuration](configuration.md#where-node_env-comes-from) page explains where `NODE_ENV` comes from.

| Option | Default | What it does |
| --- | --- | --- |
| `--connection` | `QUEUE_DRIVER` | The connection to work on. |
| `--queue` | every queue | The queues to take, in strict order. |
| `--concurrency` | `1` | How many jobs run at once in this worker. |
| `--sleep` | `1` | Seconds to wait when no job is ready. |
| `--block` | off | Seconds to wait for a push when no job is ready, instead of sleeping `--sleep`. A number above 0, for a driver that can wait (`redis`); see [Waiting for a push](#waiting-for-a-push). |
| `--max-jobs` | none | Stop after this many attempts. With `--concurrency`, no more are claimed than this count, running ones included. |
| `--max-time` | none | Stop after this many seconds, after the running jobs. |
| `--memory` | none | Stop once the worker's resident memory reaches this many megabytes, after the running jobs. A number above 0; see [Restarting workers](#restarting-workers). |
| `--stop-when-empty` | off | Stop when no job is ready and none is running. A queue that is out because its [limit](#limiting-a-queue) is used up is not empty: the worker waits for the window. One that is out because the cache failed ends the worker with that error, once the running jobs have ended. A [paused](#pausing-a-queue) queue counts as empty. |
| `--stop-timeout` | `10` | Seconds each running job may still take after a stop, or after its timeout, from 0 to 2073600 (24 days). |
| `--no-heartbeat` | off | Do not renew the claims of running jobs; see [Timeouts and `retryAfterSeconds`](#timeouts-and-retryafterseconds). |

The flags take seconds, except `--memory`, which takes megabytes. A number flag with no value (`--sleep=`) or only spaces is a wrong call (exit code 2), not 0. Code that runs a `Worker` of `@marmeon/queue` itself passes a [`Duration`](time.md#spans-of-time) (seconds, or an object such as `{ minutes: 5 }`) as `sleep`, `maxTime`,
`block` and `stopTimeout` of `worker.run({ … })` (which also takes `concurrency`, `memory` in megabytes and `stopOnRestart`), and as the `stopTimeout` of `QueueConnections.worker(connection, stopTimeout, { heartbeat })`. `worker.run` takes any finite `stopTimeout` of 0 or more; only the `--stop-timeout` flag refuses more than 2073600 seconds. `{ heartbeat: false }` is `--no-heartbeat`.

### Which queues a worker takes

Without `--queue`, a worker takes **every queue, fairly**. No queue waits for another to run empty, so a long `default` queue never
holds the mails back. The `database` driver takes the oldest due job of all queues in one claim (with the [priority column](#priorities), the head of each queue that became due first). The `redis` driver takes the
queues in turn.

`--queue` narrows a worker down, in **strict order**:

```sh
pnpm marmeon queue:work --queue=mail,default
pnpm marmeon queue:work --queue=mail,*
```

The first worker takes a job of `mail` before any job of `default`, so `default` waits while `mail` has jobs. In a list, `*` stands
for every queue the list does not name, taken fairly at its place: the second worker takes `mail` first, then everything else.
`--queue=*` alone is the same as no `--queue`. For a priority that starves no queue, run two workers: one without `--queue` and
one with `--queue=mail`.

With `--concurrency`, the order holds for each claim: whenever a slot is free, the worker takes from the first queue of the list that has a job. A job of a lower queue can therefore run next to one of a higher queue that had no job left at the moment of the claim.

A worker with a list and no `*` looks at the other queues once a minute while it is idle. Jobs that are ready on a queue it does not
take, at two looks in a row, are named once in a warning, so they do not wait without a word. Code that runs a `Worker` of
`@marmeon/queue` itself sets the interval with `watchOtherQueues` in `worker.run({ … })`, as seconds or a duration, or turns the look off with
`false`.

### Running jobs at once

`--concurrency=4` runs up to four jobs at once in one worker process. The worker still claims one job at a time, and fills a free slot at once; every job has its own container scope, log context and timeout. A worker is not a thread pool: jobs share one event loop, so the flag helps with jobs that wait (mail, HTTP calls, queries), not with jobs that compute.

Give the queue's database as many connections as jobs run at once. With `--concurrency` at or above the pool of the queue's database connection on PostgreSQL or MySQL (`poolMax`, `DB_POOL_MAX` for the default connection), the worker warns at its start: the jobs and the worker's own claims then wait for a free connection. SQLite has a single connection, so the jobs' statements run one after the other, and the worker warns too. A Redis queue needs nothing of the kind. Several workers (containers) scale further than a large `--concurrency`; the two combine.

A claim that waited, behind another job's transaction or for a pool connection, is checked before its job starts, at any concurrency. When it waited at least a margin (`retryAfterSeconds / 20`, at least one second) and what is left of it does not cover the job's `timeout` plus `--stop-timeout` plus that margin (with renewals: two intervals of `retryAfterSeconds / 3`, so the first renewal has time to land, plus that margin), the worker gives the job back with its attempt given back and logs a warning, once per job. The job is claimable again in one second, so the jobs behind it are taken first. A claim that did not wait always runs.

### Timeouts and `retryAfterSeconds`

Node cannot stop a running promise from outside. A job's `timeout` is therefore enforced in two steps:

1. When the timeout passes, `job.signal` aborts. Pass it on, as in `fetch(url, { signal: job.signal })`, or check
   `job.signal.aborted` between steps. The timeout counts from the start of the attempt, middleware included; a job whose timeout passes while a middleware waits does not start.
2. A job that has not stopped `--stop-timeout` seconds later ends the **worker**, with exit code 70. A supervisor starts a new
   worker, and the job comes back `retryAfterSeconds` after its last renewal (after the claim, without renewals). With `--concurrency`, this happens only after the other running jobs have ended or the deadline before the stuck job's claim runs out; see [Stopping a worker](#stopping-a-worker).

This section is about workers. On the `sync` connection `job.signal` aborts at the timeout too, but nothing ends the process; see [Drivers](#drivers).

`retryAfterSeconds`, 90 seconds by default, is how long a claim lasts: a claimed job stays with its worker until it has gone that long without a renewal. While a job runs, the worker renews its claim every `retryAfterSeconds / 3` seconds, so a job may run longer than `retryAfterSeconds`. A worker that dies stops renewing, and its jobs come back `retryAfterSeconds` after the last renewal, however long their timeouts are. Use 30 seconds or more: every renewal is one call to the database or Redis per running job, and a short claim leaves a slow call little time.

The `database` and `redis` drivers renew claims. A [custom driver](drivers.md#queue-drivers-and-failed-job-stores) renews them when it has `extend`. Without `extend`, or with `--no-heartbeat`, a claim lasts `retryAfterSeconds` from when it was made, and `retryAfterSeconds` must be longer than every job's `timeout` plus `--stop-timeout`, or a second worker would run a job the first one still runs. `queue:work` checks every job of the app at its start and refuses to start with a message that names the jobs and what to change. With renewals that check does not apply. `queue:work` also warns about job names that can share a lock (see [Unique jobs](#unique-jobs)).

How often the worker renews, what a failed renewal does and when a claim counts as lost is in [How the worker renews claims](drivers.md#how-the-worker-renews-claims). A lost claim aborts `job.signal` with a `JobClaimLostError`. When the attempt ends, the worker writes nothing for the job: no acknowledgement, release or failed job, no `failed()`, no unique-lock release and no outcome event (`JobProcessed`, `JobReleased`, `JobFailed`). It logs a warning once per attempt and counts the attempt as processed, or as interrupted when a stop request ended the attempt. The job runs again, or already has. An attempt must start in time, or it loses its claim the same way (a hung call is the usual cause). Reading its record may take `retryAfterSeconds` from the claim; after that, the `JobProcessing` listeners and the cache may take until the job's `timeout` plus `--stop-timeout` from the claim. A job that ignores `job.signal` gets `--stop-timeout` seconds, but only until a margin before the end of its last confirmed claim, then it ends the worker like a stuck job. A stuck job sends no more renewals: its claim runs out `retryAfterSeconds` after its last one, and the worker ends before that.

Renewals run on the event loop. A job that blocks it, with a long synchronous loop or a heavy computation, sends none: keep the longest stretch of synchronous work a job does below a third of `retryAfterSeconds`. Past that, the claim can count as lost: the worker writes nothing for the job, and the job runs again. Past about two thirds, another worker may take the job during the attempt. For jobs that compute for long, run the worker with `--no-heartbeat` and a `retryAfterSeconds` above `timeout + --stop-timeout`, or move the work to a worker thread.

A renewal is a separate call of the driver, made outside any transaction of the job. On SQLite, when the queue uses the app's own connection (the default, `QUEUE_DATABASE_CONNECTION=default`), the queue shares one connection with the job: a renewal waits until the job's open transaction ends. A transaction that stays open for more than a third of `retryAfterSeconds` can make the claim count as lost. The job's `job.signal` aborts, the worker writes nothing, and the job runs again, so the work the transaction committed runs twice. Past about two thirds, another worker may take the job while the transaction is still open. Keep such transactions short, or use PostgreSQL or Redis for the queue.

Every server's clock must be synchronised (NTP). With the `database` and `redis` drivers, each worker compares the claims and delays of the queue with its own clock. Locks (`withoutOverlapping()`, unique jobs) and the windows of [rate limiting](rate-limiting.md) live in the app's [cache](cache.md) store: the `database` and `file` cache stores compare times taken on different machines, and the `redis` cache store expires keys by Redis' own clock. With renewals, a worker whose clock is ahead by about two thirds of `retryAfterSeconds` takes a job another worker still runs while renewals succeed, and by about a third while they fail, so the job runs twice. Without renewals the tolerance is `retryAfterSeconds − (timeout + --stop-timeout)`. The worker's own checks use its monotonic time from before the claim was asked for, with a margin of `retryAfterSeconds / 20` (at least one second): a claim that waited behind another job or for a connection is given back, at any concurrency, when it has no more left than its job needs plus that margin, and with `--concurrency` a stuck job ends the worker that margin before its claim runs out. Another worker still decides by its own wall clock against the stamp of the queue, so on that path the tolerance for a clock that runs ahead is the margin, and the time a claim waited lowers the tolerance stated above.

### Stopping a worker

On `SIGTERM` or `SIGINT` a worker takes no new job. Each running job gets `--stop-timeout` seconds to finish, all of them at the same time, then it goes back to
the queue for another worker with its attempt given back (a stop is not the job's failure, so a job with a single try still runs on
the next worker), and the worker ends with exit code 0. A job that was claimed just as the stop arrived is given back without running. The same goes for a job whose own load gets its worker stopped (a liveness
probe, memory pressure): each stop gives the attempt back, so such a job comes back until it fits. A stop request does not abort `job.signal`; it aborts when those seconds are over, as the attempt is given back, or at the job's `timeout` if that comes first. A second signal does not cut this short. A shutdown that hangs
anyway ends the process with exit code 1, `--stop-timeout` plus ten seconds plus `APP_SHUTDOWN_TIMEOUT_SECONDS` (10 by default) after the signal. Give the supervisor a longer grace
period than `--stop-timeout`, and raise both together for long jobs. A stop that lets the running jobs end without `--stop-timeout` is [Restarting workers](#restarting-workers); a job's own `timeout` still applies.

With `--concurrency`, a job that ignores its timeout and the grace period still ends the worker with exit code 70, but the worker first gives back the other running jobs that have not finished, with their attempts, and takes no new job meanwhile. Those jobs get `--stop-timeout`, or less: they must be given back before the stuck job's claim runs out, or another worker would run it while this one still holds the process. The worker ends at the latest a little before that claim runs out (a margin of `retryAfterSeconds / 20`, at least one second). A job still running then is not given back: it returns `retryAfterSeconds` after its last renewal (after its claim, without renewals) and counts that attempt, so a job with a single try fails on its next run. The more of `retryAfterSeconds` a job's `timeout` and `--stop-timeout` use up, the less time is left for this; without renewals, keep `retryAfterSeconds` well above `timeout + --stop-timeout` when you run jobs at once.

`marmeon make:docker` writes the worker as a container and as a systemd unit that restart it whenever it ends. The
[deployment](deployment.md#roles-and-processes) page covers the roles. In development `marmeon dev` runs the worker for you, on
every queue, and restarts it when the code changes. It runs none with `QUEUE_DRIVER=sync`, where a job runs at its dispatch.

### Restarting workers

After a deploy, a worker still runs the old code. `marmeon queue:restart` asks every `queue:work` worker to end once its running jobs are done:

```sh
marmeon queue:restart
```

The command writes the current time to the cache under the key `queue:restart`, without an expiry. Each worker reads the key when it starts and looks at it again about once a second, also while it is idle or all its slots are busy, so it notices within about a second, plus at most one claim already in flight, whatever `--sleep` says. The read runs in the background with a bound of a few seconds: a claim never waits for it, and a cache that hangs or fails is warned about once; a read not answered in 5 seconds is given up on and another starts, up to three that never answered. When the value differs from the worker's base (the value it first read), in either direction, the worker takes no new job, lets the running jobs end normally, logs `Worker stopped (restart)` and exits with code 0. Your supervisor starts it again with the new code. A running job is neither given back nor cut short by `--stop-timeout`: this is not a stop request, so `job.signal` stays untouched. With renewals on, a running job keeps its claim renewed until it ends. `marmeon queue:work` sets `stopOnRestart: true`; code that runs a `Worker` sets it itself, and needs a worker made by `QueueConnections.worker`, which wires the app's cache.

The workers and the command have to share one cache:

- With `CACHE_DRIVER=database` or `redis`, every worker of the app sees the signal.
- With `file`, the default, only the workers that use the same `CACHE_PATH` directory see it, for example the same `storage/` volume. Run the command for each of those directories, or switch to a shared store.
- With `memory`, no other process can read the cache, so `queue:restart` refuses with exit code 1 and writes nothing.

The read is a convenience, not a protection. A worker that cannot read the cache logs one warning and goes on working. A worker of an app without `@marmeon/cache` or its provider logs only at debug level and does not watch the key; `queue:restart` refuses there. The first value a worker reads becomes its base, unless it is a time between the worker's start and now, which is a signal written while it booted or while the cache was down and ends it. A writer whose clock is ahead of the worker's by more than a second only sets the base and gets a warning naming the gap, so it costs about one extra graceful restart per worker. Keep the clocks of your servers synchronised (NTP). Clearing the cache with `cache:clear` removes the key; if `queue:restart` had written it, that counts as a change.

`--memory=<MB>` ends a worker the same way once `process.memoryUsage.rss()` reaches that many megabytes, checked at the same places. It logs a warning and exits with code 0, and the reason in the final line is `memory`. It does not make a leaking job smaller; it bounds how long a leak can grow before the supervisor starts a fresh process. `marmeon queue:work --max-time` bounds a worker by its age in the same way.

### Pausing a queue

`marmeon queue:pause` keeps workers from claiming the jobs of the queues you name, until you resume them. This is how you hold back one queue, for example while a mail provider is down or a migration runs, without stopping the workers:

```sh
marmeon queue:pause mail
marmeon queue:resume mail
```

Both commands take one or more queue names and `--connection=database|redis` (default: `QUEUE_DRIVER`). In code, call `pause`, `resume` and `paused` on `QueueConnections`:

```ts
const queues = app.container.make(QueueConnections); // or take QueueConnections in a constructor

await queues.pause(['mail', 'reports'], { connection: 'redis' });
await queues.paused({ connection: 'redis' }); // ['mail', 'reports']
// Later, from a place of your own that decides who may do this:
await queues.resume('mail', { connection: 'redis' });
```

These calls write to the app's cache, and a pause reaches only the workers that share that cache. With `CACHE_DRIVER=memory` that is only the workers of your own process, such as one you start in code or a test. The commands refuse `memory` for that reason.

After a change, the commands print the paused queues, sorted and in quotes, for example `"default", "mail"`, or `none`. Separate queue names with spaces. `marmeon queue:pause mail,default` pauses one queue named `mail,default` and warns you about the comma, and `marmeon queue:resume mail,default` undoes that pause without a warning. The workers log the same quoted list when it changes (`Paused queues of redis: "mail".`).

A paused queue still takes jobs: `dispatch`, the scheduler and the next job of a chain queue as usual, and the jobs wait. A job that already runs ends normally, and its `job.signal` stays untouched. A worker started with `--queue=mail,default` claims only from `default` while `mail` is paused, and a worker on every queue skips `mail`. If a queue driver hands out a job of a paused queue anyway (its `reserveAny` ignores `except`, or the pause arrives while the claim is out), the worker does not start it: the job goes back with its attempt given back, to be claimed again after a second, and the worker logs one warning per run. With `--stop-when-empty` a queue that is paused counts as empty. The exception is a driver whose `reserveAny` ignores `except`: with it a `--stop-when-empty` worker does not end until you resume the queue or the worker stops (a stop request, `queue:restart`, `--max-time` or `--memory`), because it waits a second between two such jobs, and the job it gave back is due again by then. It neither runs the job nor ends early, so use a driver that honours `except`. With `--block`, the worker waits for a push only on the queues that are not paused. The warning about jobs waiting on queues a worker does not take never names a paused queue. The `sync` connection runs each job when you dispatch it, so it has nothing to pause. `marmeon queue:size` marks a paused queue with `(paused)`.

The list of paused queues lives in the cache under `queue:paused:<connection>`, without an expiry, and every change takes the lock `queue:pause-lock:<connection>`, so two commands at once keep both queues. Each worker reads the key before its first claim, waiting at most 5 seconds for the answer, so a worker that starts while a queue is paused leaves it alone. It looks again about once a second, also while it is idle, so it notices a change within about a second, whatever `--sleep` says.

The workers and the commands have to share one cache, as for [`queue:restart`](#restarting-workers): with `database` or `redis` every worker sees the change, with `file` only the workers that use the same `CACHE_PATH` directory, and with `memory` the commands refuse with exit code 1 and write nothing. `cache:clear` removes the key and so resumes every queue.

Pausing is an operations feature, not a protection, so it fails soft. A worker that cannot read the key logs one warning and goes on with the paused queues it last read; one that never read it successfully pauses nothing, and a worker of an app without `@marmeon/cache` or its provider logs only at debug level. A value in the key that is not a list of at most 1000 queue names counts as no paused queue and is warned about. A running worker that finds the cache down keeps a pause, but a worker that starts while the cache is down pauses nothing, after waiting up to 5 seconds if the cache does not answer (a refused connection fails at once). A cache that loses the key resumes every queue, as `cache:clear` does: Redis without persistence that restarts, an eviction policy of `allkeys-*`, or a file cache on a replaced disk. At most 1000 queues can be paused at once.

### Waiting for a push

An idle worker sleeps `--sleep` seconds and asks again. With `--block=<seconds>` it asks the queue driver to wake it instead: the worker takes a job pushed to its queues as soon as it can be claimed, and still looks after `--block` seconds at the latest, and never later than `--max-time`. The `redis` driver can wait; with the `database` driver, or a custom driver without `wait`, `marmeon queue:work` refuses to start (exit code 2), and `worker.run({ block })` throws a `QueueError`. A `--stop-when-empty` worker never waits: an empty queue ends it (a queue kept out by a [limit](#limiting-a-queue) whose window is used up is not empty: that worker sleeps until the window ends; one kept out by a failing cache ends the worker with the cache's error).

```sh
pnpm marmeon queue:work --connection=redis --block=30
```

A waiting worker holds one more Redis connection, and an unbroken wait can hold two. The wait needs `BZPOPMIN` and `CLIENT ID` besides the queue's own commands. It uses `CLIENT UNBLOCK` (ACL categories `@admin` and `@dangerous`) and `PING` to reuse its connection; without them it still works and drops the connection instead (details under [The queue's blocking wait](redis.md#the-queues-blocking-wait)). A stop request or a finished job ends the wait at once. A restart signal and the `--memory` limit are noticed within about a second, whatever `--block` says. A job that already waits ends the wait at once. Two pushes can wait up to `--block` seconds: one from a process that writes no wake marker (such as an app release without it during a rolling deploy), and one on a queue that is new since the wait began (only for a worker that takes every queue). If the driver's `wait` fails, or runs more than a second past its time and is aborted, the worker logs one warning per run and sleeps `--sleep` for that round; the next idle round tries `wait` again. Without `--block`, nothing changes.

### Priorities

`priority` puts a job ahead of or behind the other jobs of its queue. It is a whole number from -1000 to 1000, and a lower number runs first, like `nice`. The default is 0. `dispatch()`, `bulk()` and `chain()` take it, and a chain gives it to every link, so a link keeps its place when the one before it is done. A job that you queue again with `queue:retry` keeps it too.

```ts
await queue.dispatch(SendInvoiceJob, { orderId }, { priority: -10 });   // before the jobs with the default 0
await queue.dispatch(RebuildStatsJob, { userId }, { priority: 10 });   // after them
```

A priority orders the jobs within one queue. Across queues the order of `--queue` decides (`--queue=mail,default` takes the first queue that has a job, whatever the priorities of the next), and a worker without `--queue` still takes the jobs of the queues fairly, as it does without a priority. Jobs of the same priority keep the order of the queue (see [Order within a queue](#order-within-a-queue)).

Only a driver that orders jobs by priority takes a number other than 0. A dispatch with another number on a driver that does not fails with a `QueueError` before it queues anything, and so does a number that is not a whole number from -1000 to 1000. The `database` driver opts in when its table has the column (see below). A driver of your own opts in with `priorities()`; see [Queue drivers and failed-job stores](drivers.md#queue-drivers-and-failed-job-stores). Without it, [name the queues](#which-queues-a-worker-takes) instead: `--queue=high,default` takes `high` first. `sync` ignores a valid priority, since it runs the job at once, and still refuses one that is not a whole number in range. [The queue fake](fakes.md) refuses a priority exactly as your configured connection does.

`queue:retry` queues a failed job with a priority again only on a connection that orders by priority. On any other it stays failed, and the command exits with 1.

The built-in drivers:

- **`memory`:** It orders by priority, and the queue fake uses it. With `--queue`, the first queue that has a job gives the one with the lowest priority, among equals the one that became due first, then the one that arrived first; an expired claim competes there at its own priority. A worker without `--queue` takes an expired claim first. Otherwise every queue offers its lowest priority, the due job that has waited longest among those, and the worker takes the offer that became due first. With every priority at 0 that is the job that became due first, and a job with a high number never keeps another queue from being taken.

- **`database`:** It orders by priority once the `jobs` table has the column `priority`. A new app has it. In an existing app, run `marmeon make:queue-table` (or `marmeon publish @marmeon/queue`, if your app publishes the queue's migrations) and `marmeon migrate` before you deploy the code that uses it. The migration adds the column (`integer not null default 0`) and one index to `jobs`. When `jobs` already has a column `priority` of your own, the migration stops with the error of the database: rename that one first. A column `priority` that is not an integer is never used for ordering: the driver counts the table as one without the column. An integer column `priority` of your own is taken as it is, with its NULL values and without a default, so rename it before you deploy. Until the column is there, the driver claims jobs in the order of a table without priorities, a dispatch with a priority throws a `QueueError` that says what to run, and `queue:work` warns once at its start. The driver looks for the column when it first needs it and keeps the answer (not one taken while a transaction or migration of this process changes the schema), so a running process notices a migration after a restart: restart every process that dispatches or works jobs, your web processes included (`marmeon queue:restart` reaches the workers only). Workers of the release before the migration keep working: they write jobs without a priority (0) and claim without it, and a worker that has not seen the column takes the successor of a chain without its priority instead of refusing it. With the column, a worker with `--queue` takes from the first queue that has a claimable job (a due job, or one whose claim expired) the one with the lowest priority, among equals the one that became due first, then the lowest id; an expired claim competes at its own priority. A worker without `--queue` takes an expired claim first. Otherwise every queue offers its due job with the lowest priority, among equals the one that became due first, then the lowest id, and the worker takes the offer that became due first. Finding the queues and each offer take a few index seeks per queue and per priority (up to the first with a due job), besides the claims that ran out; a claim never reads the jobs that are not due yet (on MySQL beyond a bound: see [MySQL](#mysql)). Heads that became due at the same time go in the order of their ids. On SQLite a claim is one statement. On Postgres it picks a job without locking anything, then claims that job; when another worker took it first, it picks again without it, and after four attempts it takes the first job it can lock, whatever its priority. So under competition a claim finds no job only when every claimable job is being claimed by another worker. A job whose `priority` is NULL (a column of your own that allows it) comes after every number. With every priority at 0 that is the order of a table without the column.

- **`redis`:** It orders by priority within a queue. Jobs with priority 0 wait in the queue's list, as they always did. Jobs with another priority wait in a sorted set of their own, `queues-priority:<queue>` (see [Redis](redis.md#the-keys-the-framework-writes)). A claim takes the job with the lowest negative priority (among equals the one that became due first), otherwise the job at the front of the list, otherwise the job with the lowest positive priority (among equals the one that became due first). Jobs of one priority other than 0 that became due in the same millisecond go in the order of their member in Redis, which is effectively random, since the member begins with the random job id. A priority 0 job keeps the order of the list: a delayed or released job that is due goes to the end of the list at the next claim, behind the jobs that already wait. A claim that expired goes to the end of its priority: for a number other than 0 it counts as due at the time of the next claim, behind the jobs of its priority that were due before. With `--queue`, the first queue that has a claimable job gives it, in the order you named the queues. Without `--queue`, the worker goes through the queues in turn, as it does without a priority, so a job with a low number does not make its queue win against another. The driver reads the priority of a delayed job or an expired claim from the `priority` field of the job's record. A job that you queue through the queue's own methods with a priority other than 0 always has it. A record without it, or with a value that is not a whole number from -1000 to 1000 other than 0, counts as priority 0 and waits in the list, and so does a record that is nested more than 1000 levels deep or that has spaces around the colon after `"priority"` (the queue writes none). When a large backlog of delayed jobs or expired claims with a priority, or whose data has a field `priority` that holds a number, becomes due at once, the first claim reads each of their records inside one script and blocks Redis meanwhile, so other clients wait.

  Before you deploy, let the queue's Redis user use `<prefix>queues-priority:*` and `<prefix>queues-wake:*` and the commands `TYPE`, `ZPOPMIN`, `ZRANGE` and `ZSCORE` (the whole list is under [An ACL for the queue](redis.md#an-acl-for-the-queue)): every push and claim of the new release touches both keys, even when no job has a priority. During a rolling deploy, deploy the workers first. A worker of the release before does not know the priority set: jobs that wait there stay until a worker of the new release runs. A delayed job with a priority that the old worker finds due, an expired claim it takes again, and an immediate successor of a chain that it hands on when it acknowledges a job (a delayed one keeps its priority in its record until an old worker takes it from the delayed set) go into the list and run without their priority. To roll back, first stop the processes of the new release that dispatch jobs with a priority. Then drain the priority set with the new release (`marmeon queue:work --connection=redis --stop-when-empty`), and roll back after that: the release before never runs the jobs in `queues-priority:*` and does not count them. `--stop-when-empty` does not wait for delayed jobs, and the release before takes a delayed job with a priority into the list without its priority.

### Clearing a queue

`pnpm marmeon queue:clear [queue]` removes the jobs that wait or are delayed on one queue, whatever their [priority](#priorities), on the default queue of the connection when you name none:

```sh
pnpm marmeon queue:clear mail --connection=redis
```

Claimed jobs stay, also ones whose claim expired because their worker died. A running job keeps running and ends as usual. The command never judges whether a claim expired, since that needs the clock and `retryAfterSeconds` of your workers. The next worker that claims from the queue takes an expired claim and runs that job again.

With `redis`, that claim moves every expired claim of the queue back to waiting at once and takes one. The others then count as waiting jobs, and the command removes them, also one whose job still runs without renewing its claim. The `database` and `memory` drivers keep every claimed job, also one whose claim expired, until its worker ends it or another worker claims it again.

A job released for a later retry before the command runs is removed. One released, retried or chained on after it waits as usual.

Name one queue at most, and call the command once per queue. Before it removes anything, it prints the environment it assumed. Where the app is [protected](migrations.md#where-the-app-is-protected), it refuses without `--force`.

It exits with code 1 for the `sync` connection, which keeps no jobs. It also exits with code 1 for a custom driver without `clear()` (see [Queue drivers](drivers.md#queue-drivers-and-failed-job-stores)).

With `redis`, the command counts and removes the jobs in one script, so a worker never claims a job between the two: a job is either claimed and stays, or removed. It empties the queue's list, its delayed set and its priority set `queues-priority:<queue>`, and needs `UNLINK` besides the commands the queue already uses (see [Redis](redis.md#the-keys-the-framework-writes)). When one of those keys holds a value of another type, it removes nothing and fails.

The command prints how many jobs it removed. The [unique locks](#unique-jobs) of those jobs stay until their `uniqueFor` runs out, so dispatching the same unique job again is skipped until then. Failed jobs are not touched: use `queue:flush` for them.

### Order within a queue

A queue is no FIFO guarantee. Which job a worker takes next depends on the driver:

- **`database`:** A worker on named queues (`--queue=mail,default`) takes the due job, or a job whose claim expired, with the lowest id of the first queue that has one, so it does not put expired claims first. A retried or released job keeps its id, so once it is due it runs before newer jobs. On MySQL without the priority column, a claim whose picks kept losing to other workers takes the first job of the queue it can lock instead: an expired claim first, then the job that became due first. A worker on every queue does put jobs with an expired claim first, then the due job with the earliest `available_at`, then the lowest id. A retry therefore sorts by the time it became due. With the [priority column](#priorities) a worker on named queues takes the lowest priority first, among equals the job that became due first, then the lowest id: a retried or delayed job sorts by when it becomes due, and an expired claim competes there with its own priority. A worker on every queue takes the head of each queue, its due job with the lowest priority and then the earliest `available_at`, that became due first.
- **`redis`:** A worker takes the job at the front of the queue's list. A released or retried job waits in the delayed set and goes to the end of the list when it is due, behind the jobs that already wait. A job whose claim expired goes to the end too. With the [priorities](#priorities) in use, the jobs with a negative number go before the list and the ones with a positive number after it, each by that number and then by the time they became due; jobs that became due in the same millisecond go in the order of their member in Redis, effectively random.
- **`sync`:** The job runs at its dispatch, so the order is the order of your calls.

Where a driver orders by [priority](#priorities), a job with a lower number comes before every job of its queue with a higher one, and the driver's own order decides among jobs of one priority: the order above, or with the `database` priority column and `memory` the time a job became due, then its arrival. On `redis` that is the list for 0 and the time a job became due for another number.

Several workers, retries and delays reorder jobs. A job that needs another to finish first belongs in a [chain](#chains), or checks the state itself before it works.

### Limiting a queue

`QueueConnections.limit()` caps how many jobs of one queue start per window, all workers together; [How a limit counts](#how-a-limit-counts) says what counts as a start. A downstream service that takes 600 mails a minute is the usual reason. Register the limit in the `boot()` of a provider, with a `Limit` of [rate limiting](rate-limiting.md#defining-limiters):

```ts title="modules/mail/MailServiceProvider.ts"
import { Limit } from '@marmeon/cache';
import type { Application, ServiceProvider } from '@marmeon/core';
import { QueueConnections } from '@marmeon/queue';

export class MailServiceProvider implements ServiceProvider {
  boot(app: Application): void {
    const queues = app.container.make(QueueConnections);
    if (queues.options(queues.default).driver !== 'sync') queues.limit('mail', Limit.perMinute(600));
  }
}
```

The `sync` connection runs each job where you dispatch it and has no workers, so `limit()` throws a `QueueSetupError` for it. If your app uses `sync` in development or tests, register the limit only for another connection, as the example does. With `{ connection: 'redis' }` the limit belongs to that connection, and you check that one instead of the default.

The queue's provider is discovered with the package, so it boots before the providers of your app and of your modules, which is where `limit()` belongs. A provider that boots before it (another package's, or an app provider listed ahead of it in `providers`) registers its limit unchecked; see [the order](providers.md#the-order) and [what is refused](#what-is-refused).

#### How a limit counts

Every attempt that starts counts, retries too, and so does one that, for example, `rateLimited()`, `throttleExceptions()`, `withoutOverlapping()` or a busy `job.once()` gives back a moment later. Put jobs that often do that on a queue of their own, or the limit counts starts that do no work.

The window is fixed: it begins with its first start and lasts its seconds, then the count begins again. Across the border of two windows nearly twice the limit can start within a short time, so for a hard ceiling choose a limit that is half of it. The count is a number in the app's [cache](cache.md), named `queue:limit:` and a JSON list of the connection, the queue and the seconds of the window. Adding one is a single atomic step of the cache store, so a limit of 600 lets 600 jobs start in a window on any number of processes. That holds when the cache is shared (`database` or `redis`): with `file` each machine counts on its own, and with `memory` each process.

A worker reads the count of each limited queue it takes in the background, at most once a second per queue, and never waits for the answer in a claim: until the first answer is in, it claims from its other queues and leaves that one alone. A queue whose count has reached the limit is not claimed from until the window ends. A read that does not answer within five seconds counts as failed.

That read is a shortcut. What decides is the count after a claim: only the first jobs of a window pass it. The worker that makes the last start of a window starts that job at once and keeps away from the queue until the cache has said how long the window lasts, then until its end. When another worker made the last start meanwhile, the claim goes back to the queue before anything of the job runs: its attempt is not used (not counted in `attempts`), it waits for the rest of the window (at least one second), and no event is emitted. So a worker gives back at most one claim per queue and window. A returned claim counts neither for `--max-jobs` nor in the result of `run()`. The rest of the window comes from the cache: when it answers without a time because the window has just ended, the claim waits one second; when it cannot be asked within five seconds, it waits the whole window.

#### Several queues, idle workers and the order

A queue that is limited does not hold up the others: a worker with `--queue=mail,default` goes on with `default` while the window of `mail` is full, and a worker that does not take a limited queue never reads its count. When every queue a worker takes (a list without `*`) is out, it does not claim at all: it sleeps until the first window ends, whatever `--sleep` says, and never past `--max-time`.

With `--block`, the driver's wait covers the queues that are not out. It ends when the first queue that is out comes back (its window is over, or the second of a failed look), if that comes before `--block` is over, so that queue's jobs are taken when it is open again. A worker on every queue asks the driver for its queues and waits on those, less the ones that are out; with none left, it sleeps at most `--block` seconds, so a queue that is new does not wait for a window. When the driver cannot list its queues, or does not answer within five seconds, it sleeps `--sleep` seconds (at least one) and logs one warning per run; a stop request ends the wait for the listing at once.

A worker with `--stop-when-empty` does not end while a queue is out because its window is used up, if nothing else is left to take. It cannot tell whether jobs wait behind the limit, so it sleeps until the window ends and looks again. It can therefore wait for the end of a window although no job is left. A queue that is out only because a read or a count failed is not empty either (also when another queue's window is used up), and the worker cannot wait it out: `run()` rejects with the cache's error (`marmeon queue:work` exits with code 1), after the running jobs have ended (a cache error never aborts them), and the jobs stay in the queue.

The order of a queue changes: a job that went back waits for the end of the window, and jobs pushed after it can start first. A start that was counted and then cancelled (a stop request came meanwhile) keeps its slot of the window.

#### When the cache fails

The limit fails closed. When the cache cannot be read or counted, or answers a count that is not a whole number of 1 or more, no job of that queue starts: the worker takes no claim from it, gives back a claim it already made without using the attempt, logs one warning per run, and tries again after `--sleep` seconds (at least one). After three calls that still hang, the worker leaves the queue alone until one of them ends. A worker with `--stop-when-empty` does not retry: it ends with the error once its running jobs have ended, unless a read after them succeeds. A stop request does not wait for a count that hangs: the claim goes back at once.

#### What is refused

`limit()` throws a `QueueSetupError` (`Q4`) at once for:

- an `options` that is not `{ connection }` with the name of a connection,
- an unknown connection, and the `sync` connection,
- a queue name that is empty, not text or `*` (a limit over several queues is not available),
- a second limit for the same connection and queue,
- a value that is no `Limit` of `@marmeon/cache`, a limit with a key (`Limit.perMinute(5).by('x')`), and a window longer than 2,147,483,647 seconds.

The last line holds once `@marmeon/cache` is installed and the queue's provider has booted. A provider that boots before it registers its limit unchecked, and the worker's `run()` rejects with the `QueueSetupError` before its first claim; that is also where a limit needs `@marmeon/cache` and its provider, and a missing one is refused. Once the queue's provider has booted, `Limit.none()` sets no limit and is no error, also when it comes twice or next to a real limit. Before that it takes the place of the queue like any limit, so a second limit for the queue is refused.

`limit()` caps one queue. To limit a kind of job, or each customer, use [`rateLimited()`](#rate-limited-jobs): it takes a key and a group of jobs, and it counts when a job's attempt runs, not when a worker takes it.

## Connections and drivers

### Configuration

| Variable | Default | Effect |
| --- | --- | --- |
| `QUEUE_DRIVER` | `database` | The default connection, named after its driver: `database`, `redis`, `sync` or the name of a driver a package brings. |
| `QUEUE_DATABASE_CONNECTION` | `default` | The database connection of the `jobs` table. |
| `QUEUE_DATABASE_QUEUE` | `default` | The default queue of the `database` connection. |
| `QUEUE_DATABASE_RETRY_AFTER_SECONDS` | `90` | Seconds a claim of the `database` connection lasts without a renewal; see [Timeouts and `retryAfterSeconds`](#timeouts-and-retryafterseconds). |
| `QUEUE_REDIS_CONNECTION` | `default` | The Redis connection of the `redis` queue. |
| `QUEUE_REDIS_QUEUE` | `default` | The default queue of the `redis` connection. |
| `QUEUE_REDIS_RETRY_AFTER_SECONDS` | `90` | Seconds a claim of the `redis` connection lasts without a renewal; see [Timeouts and `retryAfterSeconds`](#timeouts-and-retryafterseconds). |
| `QUEUE_FAILED_DRIVER` | `database` | Where failed jobs go: `database`, the `failed_jobs` table, `null`, which only logs them, or the name of a store a package brings. |
| `QUEUE_FAILED_CONNECTION` | `QUEUE_DATABASE_CONNECTION` | The database connection of `failed_jobs`. |

A connection the app does not configure, a driver name nobody brought, an unknown database or Redis connection or a missing driver
package stops the app at its start, with what to do.

### Drivers

| Driver | Where jobs wait | Use it for |
| --- | --- | --- |
| `database` | The `jobs` table. | The default. No extra service, and a dispatch is part of the app's transaction. |
| `redis` | Lists and sorted sets in Redis. | Many jobs, in an app that runs Redis anyway. |
| `sync` | Nowhere: `handle()` runs at the dispatch, in a scope of its own, and its error is the dispatch's. It ignores `delay`, a valid `priority`, `tries`, `backoff`, `jitter`, `retryDelay`, `retryFor` and `maxExceptions`, and cannot stop a job at its `timeout`. It runs a [batch](#the-sync-connection) or a [flow](#the-sync-connection-1) to its end at the dispatch too. | Scripts, and tests that want the work done at once. |

The `database` and `redis` drivers keep [job results](#job-results) next to their jobs, and so does the in-memory driver behind the test queue. The `database` driver needs its tables for them (see the tables below): until they exist and the processes have restarted, `queue.result()` throws a `QueueError` that names the migration, and a worker acknowledges a job with a `static result` without storing it.

A `sync` job runs once, at its dispatch, or at the commit when you dispatch inside a transaction. It ignores `delay`, a valid `priority`, `tries`,
`backoff`, `jitter`, `retryDelay`, `retryFor` and `maxExceptions`. At the job's `timeout`, `job.signal` aborts with a `JobTimeoutError`, and so does the signal of `failed()` at its own timeout. Nothing stops a job that ignores the signal: the dispatch waits until `handle()` returns, and an error that `handle()` throws after the abort reaches the caller as a `JobTimeoutError`. A delay logs one warning per app, connection and job name. A queued listener gets one per event and listener, a notification one per
notification. A `job.release()`, a `withoutOverlapping()` that finds its key taken, a `rateLimited()` over its limit, a `throttleExceptions()` that is open and a chat webhook that answers
429 or 503 with a `Retry-After` fail the job with a `QueueError`, because nothing runs a job a second time. A busy `job.once()` fails
it with a `JobOnceBusyError`. A `unique` lock is taken at the dispatch and freed when the job has run, or when it starts with
`uniqueUntil: 'processing'`, and at the latest after `uniqueFor`. So it is no debounce. Queue a job that has to wait or retry on
`database` or `redis`. A lock with `uniqueUntil: 'expiry'` holds for `uniqueFor` on `sync` too (see [unique jobs](#unique-jobs)).

A `batch()` or `flow()` on `sync` runs completely before the call resolves, or at the commit inside a transaction. Each of its jobs follows the rules of a `sync` job above, with one attempt, but the failure of a job of a batch or a child of a flow does not reach the caller. See [batches](#the-sync-connection) and [flows](#the-sync-connection-1).

Exactly one worker claims a job, also with many workers on Postgres or Redis. The `redis` driver needs `@marmeon/redis`, which
brings the Redis client. The [Redis](redis.md#which-connection-a-driver-uses) page covers its connection.

The `redis` driver keeps the queue `a` in the keys `queues:a`, `queues:a:delayed` and `queues:a:reserved`. It therefore refuses a
queue name that ends in `:delayed` or `:reserved` (`a:delayed` would be the delayed set of `a`): the dispatch, the worker,
`queue:size` and `queue:clear` fail with an error that names the queue. Pick another name, such as `a-delayed`.

Jobs that already wait under such a name (`x:delayed`) are no longer taken, and the queue is no longer listed. To move them, stop the
workers and pick a name no queue uses yet, such as `x-delayed`. Then in Redis move `<prefix>queues:x:delayed` to `<prefix>queues:x-delayed`
with `RENAMENX` (and its `:delayed` and `:reserved` keys, `<prefix>queues:x:delayed:delayed` and `…:reserved`, if they exist): `RENAMENX`
refuses when the target exists, where `RENAME` would overwrite it and lose its jobs. Check `TYPE <prefix>queues:x:delayed` first:
only a `list` holds the jobs of `x:delayed`; a `zset` is the delayed set of the queue `x` and stays where it is. Run `SREM <prefix>queues x:delayed` and
`SADD <prefix>queues x-delayed`, and start the workers. A connection whose default queue (`QUEUE_REDIS_QUEUE`) has such a name stops the app at its start.

The driver also writes the sorted set `queues-wake:a`, the marker that its `wait` blocks on (see [drivers](drivers.md#queue-drivers-and-failed-job-stores)). Its name does not begin with `queues:`, so it takes no queue name away. Jobs with a priority other than 0 wait in the sorted set `queues-priority:a`, which begins with `queues-priority:`, not `queues:`, so it takes no queue name away either.

When a batch, a flow or a job result is stored, the `redis` driver writes more keys under your prefix: `queues-batch:<id>`, `queues-batch:<id>:failed`, `queues-batch:<id>:results`, `queues-batch:<id>:order`, `queues-batch-members:<id>`, `queues-batches`, `queues-result:<id>` and `queues-results`. None begins with `queues:`, so none takes a queue name away: a queue called `x`, `batch` or `batches` never meets a batch. `<id>` is a UUID, and a key is never built from anything else.

- `queues-batch:<id>` is a hash of plain fields: the counters, the times, and each continuation (`then`, `catch`, `finally` or `parent`) as two or three fields of its own: `<name>.queue`, `<name>.payload`, and `<name>.priority` unless it is 0. A continuation leaves the hash in the script that queues it.
- `queues-batch-members:<id>` holds the state of each member: `pending`, `done` or `failed:<job id>`. `queues-batch:<id>:failed` lists the failed members with their jobs. Settling a job reads and writes its own member and the counters, so the work does not grow with the size of the batch.
- A flow keeps the order of its members in the list `queues-batch:<id>:order` and the results of its members in the hash `queues-batch:<id>:results`, which stay until the flow is pruned.
- `queues-batches` is a sorted set of the batches by the time they were created. A prune walks it a hundred batches at a time and removes each batch that is due, with its other keys, in one script. The result keys of a flow's members that have not expired stay until Redis removes them.
- `queues-result:<id>` is a string with the result of a job. Redis removes it a second after the result expires. `queues-results` is a sorted set of the results that are not a flow member's, scored by their expiry, and a prune removes the entries of the results that expired.

A worker acknowledges a job and settles it in one script, so a job counts once however often it runs, and only while its claim is held. When the job counts for a batch, a script that finds the batch in another format version, or a member with a state this release does not know, writes nothing and fails with a `BatchRefusedError` (not a `QueueError`). The worker never counts the job by guessing: what it does instead is described for jobs of a batch below. A settlement that carries only a result acknowledges the job and writes the result. Let the queue's Redis user use these keys and commands before you deploy (see [Redis](redis.md#the-keys-the-framework-writes)).

The `database` driver needs its tables, `jobs` and `failed_jobs`, and the column `priority` of `jobs` to order by [priority](#priorities). A third migration creates `job_batches`, `job_batch_members` and `job_results`, the tables of job batches, flows and stored job results. The queue works and stays ready without them. A new app has all of them. Otherwise write the migrations and run them:

```sh
pnpm marmeon make:queue-table
pnpm marmeon migrate
```

`make:queue-table` writes into the `system` module, or the module that `--module` names. It is `marmeon publish @marmeon/queue`:
it writes every migration of the queue that your app lacks, so an app that has the first two writes the migration of the batch
tables alone, and when your app has them all, it writes nothing and ends with exit code 0. Run `migrate` before you deploy the
code of a release that ships a new one: the processes of the release before keep claiming and writing as they did. Without the
priority column or the batch tables the queue stays ready (`/up/ready` does not ask for them). `marmeon check` names the missing
migration when your `package.json` lists `@marmeon/queue` and your app keeps its migrations in `system` or has them recorded in
`marmeon-stubs.json`. The migration of the tables runs on `QUEUE_DATABASE_CONNECTION` (`queueTablesConnection`), the ones of the
priority column and the batch tables on the same connection whatever `QUEUE_FAILED_CONNECTION` says (`queueJobsConnection`), and
the [migrations](migrations.md#the-frameworks-tables) page says what to do when `failed_jobs` goes elsewhere.

The `database` driver keeps job batches, flows and stored job results in `job_batches`, `job_batch_members` and `job_results`, on the connection of `jobs`. It writes the count of a job and its result in the transaction that ends the job's claim, and only while the worker still holds the claim. A job therefore counts once, and a `then`, `catch`, `finally` or parent is queued once, however many workers run and however often a job is delivered. The count of one job reads and writes its own row and the counters of its batch, so it does not grow with the size of the batch. The tables keep a job name of at most 255 characters: creating a flow with a member whose job name is longer is refused with a `QueueError`, and so is the settlement of a job whose stored result names a longer one, which then stays claimed. An expired result stays in `job_results` until [`queue:prune-batches`](#pruning-batches-and-results) removes it: `queue.result()` skips it, but the row and its value stay on disk until then.

The driver offers batches and results once every column of the three tables exists, as it does for the priority column: it asks the schema once and remembers the answer, so restart the processes after `marmeon migrate`. While a table or column is missing, the driver offers no store, so the queue passes it no settlement and a job ends as it always did. A call that does pass a settlement is refused with a `BatchRefusedError` that names the migration (not a `QueueError`, since the refusal can pass once the tables exist), and nothing is written. A batch stored by a release that writes another format version is neither read nor written; the worker puts its jobs back, or records them as failed without the count, as described for jobs of a batch below. Your app needs no code change for this.

### MySQL

Select MySQL with `DB_DRIVER=mysql` ([MySQL](database.md#mysql)); MariaDB is not supported ([D28](errors.md#server-error-codes)). The database queue's whole driver runs on it: the claims with and without the [column `priority`](#priorities), the heartbeat, the counts, the failed jobs, and [batches, flows and stored results](#batches-flows-and-results-on-mysql).

A worker claims a job in a transaction of its own, at `READ COMMITTED`. A worker on named queues takes the due or expired job with the lowest id; a worker on every queue takes an expired claim first, then the job that became due first ([order within a queue](#order-within-a-queue)). Without the column `priority`, a worker on every queue picks the job with a locking read (`for update skip locked`, so a row another worker holds is neither waited for nor taken). Its two reads walk `jobs_reserved_at_available_at_id_index` in order, so a read takes only one row and locks no other free job, also on a table with few jobs. A worker on every queue that leaves queues out, for example a paused queue, cannot do that, because the queue is no column of that index: a locking read would lock every row of an excluded queue it meets until it drops it, and a claim running then would skip it. It picks like a worker on named queues instead. A worker on named queues, and one that leaves queues out, picks the job with a read that locks nothing. A locking read by its id (`for update skip locked`) then locks it, so a claim holds only the job it takes, whatever plan MySQL chooses for the pick. When another worker holds or took that job, the claim picks again without it. After four picks, or when the picks find only jobs it left out, it takes the first job of the queue it can lock through `jobs_queue_reserved_at_available_at_index`: an expired claim first, then the job that became due first. A worker on every queue that leaves queues out takes the first job it can lock through `jobs_reserved_at_available_at_id_index` instead. Those reads lock each row of an excluded queue they meet until they drop it, and a claim running then skips it. A write by its id then takes the job, counting the attempt. A locking read through an index, like those of a worker on every queue and those a claim falls back on, keeps locked the index entry of each job it skipped because another transaction holds it, until its claim ends. A write of such a job waits for it, for example the claim of another worker that locked the job by its id and has not written it yet, or any other write of that job at that moment. The wait lasts a few milliseconds when the claim has a transaction of its own. In a transaction of your app it lasts until your transaction ends, or until error 1205 once `innodb_lock_wait_timeout` passes, which a claim does not repeat. InnoDB's default level, `REPEATABLE READ`, would lock the range of the index a locking read walked, and every dispatch into that range would wait for as long as the claim is open. A claim inside a transaction of yours joins it, but only when you began that transaction at `READ COMMITTED` (`connections.transaction(…, { isolationLevel: 'read committed' })` or `db.transaction().setIsolationLevel('read committed')`). Any other transaction is refused with a `QueueError` before the claim sends anything. That covers a transaction begun without a level, even when your server's default is `READ COMMITTED`, one at `REPEATABLE READ` or `SERIALIZABLE`, and one of a Kysely instance Marmeon does not own. At the other levels InnoDB keeps jobs the claim did not take locked until your transaction ends. Other workers then skip them, and an `ack` of such a job waits or fails with error 1205, so the job runs again. At `READ COMMITTED` the picks see what is committed now, and the claim locks the job it takes until your transaction ends. The locking reads also keep the index entry of each job they skipped, as described above. Those are the reads of a worker on every queue without the column `priority` that leaves no queue out, and those a claim falls back on. A write of such a job waits until your transaction ends, or fails with error 1205. A rollback gives the job back.

With the column `priority` a claim follows the rules of the `database` driver on the other databases ([priorities](#priorities)). A worker on named queues takes, from the first queue that has a claimable job, the one with the lowest priority. Among equal priorities it takes the job that became due first, then the lowest id. An expired claim competes at its own priority. A worker on every queue takes an expired claim first. Then it takes the head of the queue that became due first, each queue offering its lowest priority. A job whose `priority` is NULL comes after every number. The table of the priority migration cannot hold one, and the queue refuses a table that differs from it. A claim picks a job with index seeks, locks it by its id and takes it. Below the bound, the reads follow the number of queues and of better priorities (one job for each better priority, due or not), never the number of jobs that are not due. The bound is per queue: fewer than 16 better priorities with nothing due. Beyond it, the claim reads the not-due jobs of the better priorities of that queue once, with one ordered read of the index. A worker on every queue does the same for each of its queues, so a large backlog of one queue slows the claims of the others by the time of that read. A worker on every queue walks its queues one priority at a time, at each priority in one statement for each hundred queues that are still open. The cost grows with the number of open queues at each priority walked, on every claim of such a worker: 2,000 queues that each have 15 priorities with nothing due ahead of a due job took about 5 seconds a claim on a local MySQL 8.4, and 2,000 queues with one such priority about half a second; the time depends on the server. The queues that are beyond the bound at that point are read together, in the same chunks. When another worker holds or took that job, the claim picks again, and after four picks it takes the job it can lock, whatever its priority.

The attempt count is the claim's token on MySQL as on the other databases. `ack`, `fail`, `release` and the heartbeat's renewal act only while it is unchanged, so a worker whose claim ran out and was taken over changes nothing of the new claim. MySQL counts matched rows, not changed ones, so a renewal in the very millisecond of the claim still answers `true`. A job id that is not the plain digits of a positive whole number matches no job: MySQL would round `1.6` to 2 and name job 2. The attempt count is checked the same way: only a whole number from 1 can be a claim's token.

InnoDB can pick one of several workers as a deadlock victim and take its transaction back. A claim, a single `ack`, `fail`, `release` or renewal outside a transaction of your app, and the recording of a failed job outside one, run again in that case, three times in all, and throw the deadlock after that. A dispatch, the hand-off of an `ack` without a settlement to the next jobs of a chain, and the recording of a failed job inside a transaction of your app run once: they throw, and the caller knows nothing was queued. An `ack` or `fail` that carries a batch settlement runs again as a whole, as [below](#batches-flows-and-results-on-mysql) says, outside a transaction of your app. Any other error is thrown at once.

A failed job is recorded with a plain `insert`. When the job's uuid is there already (it failed again), the row is replaced by an `update` in the same transaction, never decided on the affected rows of an upsert (MySQL reports a no-op `ON DUPLICATE KEY UPDATE` as a write). Two workers that record the same uuid at once leave one row, one of them.

`jobs` and `failed_jobs` must be exactly what the first migration of `marmeon make:queue-table` creates, or, for `jobs`, that shape with the column `priority` and its index added together by the priority migration: the engine InnoDB, the same columns, types and defaults (`auto_increment` on the id), `utf8mb4_0900_bin` on the text columns so that queues called `Mail` and `mail` stay two queues and a `char` cannot pad two names into one, one unique index on `id` (on `uuid` for `failed_jobs`), the same other indexes (the claims name two of them, and a third with the priority column, so they carry the names the migration gives them: `jobs_reserved_at_available_at_id_index`, `jobs_queue_reserved_at_available_at_index` and `jobs_queue_reserved_at_priority_available_at_id_index`; the message gives the `rename index` statement, and they must be visible, which the message answers with `alter index … visible`), no foreign keys, no triggers (a trigger is only visible to a role with the `TRIGGER` privilege on the table). On first use the queue compares the table with that shape and refuses any difference with error [D6](errors.md#server-error-codes), naming the first one and giving the statement that fixes it, before it writes anything. A queue name or a uuid that is not a string is refused with a `QueueError` on MySQL, which would compare a number with every text.

#### Batches, flows and results on MySQL

A settlement (the acknowledgement of a member and everything it changes) runs in one transaction, as on PostgreSQL: the delete of the job, the counters of the batch, the row of the member, the stored result and the jobs that follow commit together or not at all. Outside a transaction of your app the queue opens the transaction itself, at `READ COMMITTED`, so batches that settle at the same time do not lock the gaps between each other's rows, and runs it again, three times in all, when InnoDB picks it as a deadlock victim. Inside a transaction of your app the settlement runs in a savepoint and takes your transaction's level and locks.

Two workers that end the last two members of a batch at once queue `then` and `finally` exactly once, at any isolation level. Every read that a write rests on is a locking read (`for update`): the batch row, then the member row. A locking read waits for the other settlement and then sees what it committed, where a plain read at `REPEATABLE READ` would show the snapshot from before the wait, count the member twice and queue nothing. The rows of a batch are locked in the order of their ids, as a prune locks them.

A member's state and a stored result are written with `insert … on duplicate key update`. What the statement reports about the rows it changed decides nothing: the write rests on the member state the locked read returned.

`job_batches`, `job_batch_members` and `job_results` must be exactly what the batch migration of `marmeon make:queue-table` creates, like `jobs`: the engine InnoDB, the same columns and types, `utf8mb4_0900_bin` on the text columns, the same indexes, one unique index on `id` (on `(batch_id, member)` for the members, on `uuid` for the results) and no other, no foreign keys, no triggers. A server that generates invisible primary keys (`sql_generate_invisible_primary_key`) adds the column `my_row_id` and a primary key on it to the members table, which has none of its own, on MySQL 8.4; MySQL 9 adds none for it, because the members have a unique key on NOT NULL columns. Both pass: the table with that exact form of the column, and the table without it. The queue checks them on first use, together with `jobs`, as soon as the three tables exist: a table that differs is refused with error [D6](errors.md#server-error-codes), and the statement that fixes it is named. The refusal stops every push, claim and count on that connection, not only batches, as a drifted `jobs` table does, so that no job runs before its result or batch could be written. While the tables do not exist, nothing is checked and the queue works without batches. The refusal is not remembered: the next call checks again. A passed check is kept until the process restarts: a change made afterwards, such as a unique key added to one of these tables, goes unseen until then. A batch, member or job id that is not a lowercase UUID matches nothing: reads answer as for a batch that does not exist, and a settlement that carries one is refused before any statement runs.

`queue:prune-batches` removes a batch with its members in chunks of 500, each in a transaction of its own that locks the batch rows first and judges them again under the lock. It removes expired results in a statement of its own and keeps the result of a job that is a member of a stored flow, which the flow's parent reads.

### Queue drivers and failed-job stores

A package or an app can bring its own queue driver and failed-job store, such as one for SQS. Its provider lists them in
`static queueDrivers` and `static failedJobDrivers`, and `QUEUE_DRIVER` or `QUEUE_FAILED_DRIVER` selects them by name. The
[drivers](drivers.md#queue-drivers-and-failed-job-stores) page has the contract a driver keeps and what the framework does
without its optional members.

## Retries and failures

A job that throws is attempted again after its `backoff` (or the wait that its `retryDelay` returns), until it has used its `tries`, or until `retryFor` or `maxExceptions` ends its retries. Then it **fails**: it goes to the failed
jobs, with its id, connection, queue, name, payload, the redacted error and the time. A job that fails for good is also handed to
the [error reporters](errors.md#reporting) of the app (`source` `job`), with its name, id, queue, connection and attempt, never
its payload. An attempt that will run again is only logged. A job that a reporter queued is logged but not reported when it fails,
so a reporter that queues an alert cannot start a loop.

On the `sync` connection a job gets one attempt. When that fails, its error goes to the caller, and the job is not written to the failed jobs. See [Drivers](#drivers).

A job can also end an attempt on its own:

| Call | What happens |
| --- | --- |
| `job.discard(reason)` | The job ends without a retry and without a failed entry. For a record that is gone. |
| `job.release(delay)` | The job goes back to the queue, to run again after `delay`, a [`Duration`](time.md#spans-of-time) of at most 2,147,483,647 seconds (about 68 years); more is a `QueueError` in the attempt, which then retries as for any other error. The attempt counts, so a release on the last attempt fails the job. On the `sync` connection the job then fails with a `QueueError`. |
| `job.fail(reason)` | The job fails now, without further attempts. |

Some jobs can never succeed, and they fail at once, after one attempt:

- a plain payload for an encrypted job, or an encrypted one that is no ciphertext or no JSON once decrypted,
- a record that is no job record, has no version, or has a chain with a link the worker cannot read.

A job the worker cannot read, but a worker of another release perhaps can, does not fail: it waits. That is a record of a newer
version, a job whose name the worker does not know, a payload the job's schema rejects, as after a deploy that widened it, and an encrypted
payload that `APP_KEY` and `APP_PREVIOUS_KEYS` cannot decrypt, as when a server already writes with a new key during a
[rotation](encryption.md#rotating-the-key). Such a record is held like one of a newer release, up to six hours, and then fails with the reason.
The framework's own jobs are held the same way: a queued listener or notification this app has no name for, and an event or
notification whose data its schema rejects.
See [Deploying while jobs wait](#deploying-while-jobs-wait). A job claimed more often than its `tries`, because its worker died
each time, fails instead of coming back forever.

### Backoff

`backoff` lists the wait before each retry. The last entry repeats. `exponentialBackoff()` builds a growing list for you:

```ts
import { exponentialBackoff } from '@marmeon/queue';
import { rules as r } from '@marmeon/validation';

export class SendInvoiceJob {
  static readonly job = 'billing.send-invoice';
  static readonly schema = r.object({ invoiceId: r.number() });
  static readonly tries = 8;
  static readonly backoff = exponentialBackoff(10, { max: { minutes: 10 } });   // 10, 20, 40, 80, 160, 320, 600
  static readonly jitter = 0.2;
}
```

The first argument is the first wait. `factor` (default `2`, at least `1`) multiplies each wait, and `max` (default one hour) caps
the list: it ends with the first wait that reaches `max`, cut to `max`, and has at most 32 entries. A first wait above one hour needs
a `max` of its own, because the default is one hour. A first wait of `0` or less, a `factor` below `1` and a `max` below the first
wait throw a `QueueError` when the class is loaded, and so does a list whose waits reach more than 2,147,483,647 seconds (about 68 years), the longest wait a queue holds: give a shorter first wait, a smaller `max` or a smaller `factor`. A `max` above that is fine while no wait gets there. The last entry repeats, so `tries = 8` waits seven times, the last time 10 minutes. The list is stored with each job like any other `backoff`.

`jitter` spreads retries so that jobs that failed together do not come back together. A wait of 60 seconds with `jitter = 0.2`
becomes a random wait between 48 and 60 seconds. It applies to retries after an error, not to `job.release()` and not to a job
that waits for a busy lock.

`retryDelay(attempt, error)` decides the wait from your code. It gets the number of the attempt that failed, from 1, and its error.
Return seconds or a duration, or `undefined` to use `backoff`. Return the wait at once: a promise is refused. `jitter` shortens
what `retryDelay` returns too, so leave it off for a wait that the server sets, such as `Retry-After`.

```ts
static retryDelay(_attempt: number, error: Error) {
  return error instanceof RateLimited ? Math.min(3600, Math.max(1, Math.ceil(error.retryAfterSeconds))) : undefined;
}
```

A `retryDelay` that throws, or returns a promise or something that is no span of seconds of at least `0`, logs a warning and the job waits as its `backoff` says.
The warning masks secrets in the error text.

A wait is at most 2,147,483,647 seconds (about 68 years). An entry of `backoff` above that stops the start with [Q4](errors.md#server-error-codes). A `retryDelay` that returns more logs a warning, and the job waits as its `backoff` says. A stored `backoff` above the limit, written by an older release or another writer, is cut to it, with one warning per job and worker process.

The list in `backoff` is stored with the job, so a worker of an older release applies it. `jitter` and `retryDelay` are read from
the class: an older worker ignores them and waits as the stored list says.

### Limits by time and by errors

`tries` counts every attempt. Two more statics end a job sooner, and the job fails as soon as any limit is reached:

```ts
export class SyncInventoryJob {
  static readonly job = 'stock.sync-inventory';
  static readonly schema = r.object({ warehouseId: r.number() });
  static readonly tries = 20;
  static readonly backoff = exponentialBackoff(10, { max: { minutes: 5 } });
  static readonly retryFor = { hours: 1 };
  static readonly maxExceptions = 3;
}
```

`retryFor` is the longest a job keeps retrying. It counts from the dispatch of the job, or from the dispatch of the chain for a link of a chain, so a `delay`, the time in the queue and the time the earlier links took all count. After an attempt throws, the job retries only when the next attempt starts before the window ends. A `job.release()`, including the one of `withoutOverlapping()`, and a wait for a `rateLimited()` limit or an open `throttleExceptions()` follow the same rule. Otherwise the job fails at once and runs `failed()`: with the error of the attempt that threw, and the log line names `retryFor`; a release fails with an error that names `retryFor`.

The window never keeps an attempt from starting: a job claimed after the window ended still runs once. When that attempt throws, calls `job.release()`, finds a `withoutOverlapping()` lock taken, a `rateLimited()` limit used up or a `throttleExceptions()` open, the job fails for good. A busy `job.once()` and a stopping worker put it back without using that attempt. A job that ignores its timeout ends its worker and runs again until `tries` is used up. A failed job that you queue again with `queue:retry` keeps its dispatch time, so when the window is over it gets this one attempt.

`maxExceptions` is the number of attempts that may end with a thrown error. A timeout counts when the job stops at it; a job that ignores its timeout ends its worker, and that attempt counts against `tries` only. A `job.release()`, a job that waits for
a busy `job.once()` or `withoutOverlapping()` lock, a wait for a `rateLimited()` limit or an open `throttleExceptions()`, and an attempt that a stopping worker gives back do not count. The job
fails with the error of the attempt that reaches the limit. The count travels in the stored payload as `exceptions`, and
`queue:retry` starts it again. It is written only for a class that sets `maxExceptions`.

A job that waits for a lock and fails for real reasons needs both: `tries` is high so the waiting does not use it up, and `maxExceptions`
stops it after a few real errors.

A `retryFor` that is not seconds above `0` or a duration, and a `maxExceptions` that is not a whole number from `1`, stop the start with
[Q4](errors.md#server-error-codes). A [queue driver](drivers.md#queue-drivers-and-failed-job-stores) that keeps no count starts it at 1 on every attempt, so a `maxExceptions` of 2 or more ends no job earlier — `tries` stays the limit.

### When a job fails for good

A job fails for good when its last attempt fails or times out, when `retryFor` or `maxExceptions` ends its retries, when it calls `job.fail()`, when it is released on its last attempt, or when
it came back more often than its `tries` because its worker died during each attempt.
It then runs `failed(payload, error, job)` at most once, before `JobFailed`: the job is built like for `handle()`, with constructor injection,
and gets its decrypted payload, the error and the context of the final attempt. Use it to answer for the payload, for example to set a
delivery log to `failed`:

```ts
export class SendInvoiceJob {
  constructor(private readonly deliveries: Deliveries) {}

  async failed(payload: JobPayload<typeof SendInvoiceJob>, error: Error, job: JobContext): Promise<void> {
    await this.deliveries.markFailed(payload.invoiceId, error.message);
  }
}
```

It runs at most once because only the worker that removes the job from the queue calls it: a worker whose claim expired (`retryAfterSeconds`)
does not, as another worker holds the job then and either calls it or finishes the job. A crash between the removal and the call loses the
call, so write a `failed()` that is safe to skip: the failed jobs list still holds the job.

`failed()` is bounded like `handle()`. Its `job.signal` aborts at the job's `timeout`; a `failed()` that has not returned a grace period
later (the stop timeout of the worker) is no longer awaited. The worker logs that it did not finish and goes on with `JobFailed`, and a
stopping worker does not wait for it longer than that.

An attempt that will run again does not call it. Neither does a job whose payload cannot be read (a plain payload for an encrypted job, a
record that is no job): there is no payload to give. On the `sync` connection the one attempt is the last. If `failed()` throws, the
worker logs the message, masked like a failed job's error, and goes on: the entry in the failed jobs and `JobFailed` stand, and the
worker is not stopped.

### Failed jobs

| Command | What it does |
| --- | --- |
| `queue:failed` | Lists the failed jobs, newest first, with their ids and errors. |
| `queue:retry <id…\|all>` | Puts failed jobs back on their queue, with the same id and their attempts from zero. |
| `queue:forget <id>` | Deletes one failed job. |
| `queue:flush` | Deletes every failed job. |
| `queue:prune-failed [--hours=168]` | Deletes failed jobs older than the given hours. A blank `--hours=` is a wrong call (exit code 2), not 0 hours. |
| `queue:prune-batches [--hours=24] [--failed-hours=168]` | Deletes finished batches older than the given hours (those with a failed job: `--failed-hours`) and the job results that expired; see [pruning batches and results](#pruning-batches-and-results). |
| `queue:size [queue…] [--connection=…]` | Counts the jobs per queue. |

What `queue:failed` and `queue:retry` print from the failed jobs (an error, a job's name and id, a connection or a queue) has its
control, format and line-separator characters written out as escapes (`\u001b`, `\r`, `\u2028`), as the console logger does, so an
error that quotes what a client sent cannot redraw the terminal.

After `queue:retry` queued a job, it removes the entry it read, unless the entry stays: for a failure in a cancelled batch, for a batch that the read after the push refuses, and for an entry that a newer failure replaced (see below). The `database` store removes it only if it is still that entry, so a failure that a worker wrote after it ran the retried job stays in `queue:failed`, and the command says so. A store from `failedJobDrivers` removes the entry by id, so a failure written between the push and the removal can be lost there, and so can the entry that a worker writes when it counts a retry as failed in a batch cancelled meanwhile. An id you pass twice is queued again once.

Schedule `queue:prune-failed`, as the [task scheduling](scheduling.md#housekeeping-commands) page shows.

### Deploying while jobs wait

Every job record carries a version, `v`, in the payload column, as every [stored format](releases.md#stored-and-wire-formats) carries one. A worker runs a record only when it understands all of it, and
it puts back what it does not:

| The record | What a worker does |
| --- | --- |
| Version newer than the worker reads | Never runs it, never reads more than its id, name and time. Puts it back untouched. |
| Names a job the worker does not know | Puts it back. A worker of the release that has the job takes it. |
| Payload the job's schema rejects | Puts it back. A newer release may have widened the schema, for example with a new enum member. |
| No version, or a version that is not a positive whole number | Fails it at once, with the reason. Its payload stays in the failed jobs for reading, and it never runs. |
| A chain with a link the worker cannot read | Fails the whole record at once. No part of the chain runs. |
| A record of a batch or a flow | Is written as version 2, and so is every record of a chain that holds one. A worker of the release before puts it back like any newer version. |

A record that waits goes back with its attempt given back, so waiting does not use up its `tries`, and with a pause of a quarter
of the time it has been claimable, at least 15 seconds and at most five minutes. That time starts when the job could first run:
its dispatch, the end of its `delay`, its turn in a chain, or the moment `queue:retry` queued it again. The worker logs a warning
once per job and process, and sends `JobReleased` with `reason: 'unknown'`. Six hours on, a record nobody took fails, with the reason
and its payload. A record without a readable id or time, or with a time more than five minutes ahead of the worker's clock, cannot
be held and fails at once. Watch `queue:failed` after a deploy.

`queue:retry` refuses every failed job whose record this release cannot read at all, as one without a version, with a chain that has
a broken link, or that is no job record: queued again, it would fail the same way. Retry a job that failed because it waited too
long once a worker that can read it is running. The devtools show no payload for such a record, and no retry command.

`queue:retry` also refuses a failed job of a batch whose batch is gone (deleted or pruned), and a failed parent of a flow whose flow is gone or is no flow. The worker would drop such a job without running it, and its `then` could never run. Once its batch is cancelled, it also refuses a failed job that the batch lists in `failedJobIds`: the batch counts it as failed already, and a retry ends there without running. An entry that the store could not count (the worker says so in its message) is not on that list and can still be retried, so that the batch counts it and `finally` can run. A run that succeeded is skipped by the worker and counted as ended, and its entry is gone afterwards. A failure (the worker says it "refused to count the failure") is counted as failed without running, and its entry stays: `queue:retry` says so and exits with 0. That count is the batch's first sight of the failure, so a `catch` that the batch still owes runs then, late, as it would have when the job failed. The worker tells the two apart by the field `outcome` that it writes into the payload of the entry, `succeeded` or `failed`. An entry that an older release wrote has no `outcome` and is taken as a run that succeeded, so its failure is skipped and its entry is gone. An `outcome` this release does not know counts as `failed`. A worker of an older release skips the job even when `queue:retry` kept its entry: that entry then stays although the batch counts the job as ended, and `queue:forget` removes it. A job that `queue:retry` refuses stays failed, the message names the job and says its batch is gone or cancelled (`queue:forget` removes it if you do not need it), and the command exits with 1; the other ids it was given are retried. It refuses as well when the connection keeps no batches or the batch cannot be read, so a missing store never lets a job through. A batch can be cancelled after `queue:retry` read it and before the job is on the queue. So `queue:retry` reads the batch again after the push, and keeps the entry when that read would refuse the job: the batch is cancelled and counts the job as failed, is gone or cannot be read, or the connection keeps no batches. It then says that the job was queued again and why its entry stays, and exits with 1. A newer failure that a worker recorded meanwhile stays instead: the command says so and exits with 0. Any other entry goes as usual, since the job may have run before the cancel: a worker that then counts the job as failed writes a new entry that says so. A retry that is already queued or running while `queue:prune-batches` deletes its batch is still dropped, or runs without its `then`: [prune the batches of failed jobs late](#pruning-batches-and-results).

A failed job that has a [priority](#priorities) is queued again only on a connection that orders by it. On any other the job stays failed and the command exits with 1.

The version only grows with a change that an older worker would misread, such as a field that restricts the job. Fields a worker
does not know are ignored, and a new one never takes anything away from a job. An `until` of a unique job that a worker does not
know is read as `done`: the lock is held longer, never shorter.

A record can carry an `exceptions` count. A worker of an older release ignores it, as it ignores `maxExceptions` of the class: it retries until `tries` is used up, and the attempts that threw there are not counted. Run `queue:retry` with the new release — the command of an older release keeps the count, so a job that `maxExceptions` ended fails at its next error.

## Unique jobs

A unique job is queued once while one with the same key waits. A second dispatch does nothing and resolves `undefined` instead of an
id, so its type is `string | undefined`:

```ts title="modules/user-profile/listeners/RefreshMemberStats.ts"
import type { Registered } from '@marmeon/auth';
import { Queue } from '@marmeon/queue';
import { RebuildMemberStatsJob } from '../jobs/RebuildMemberStatsJob.ts';

export class RefreshMemberStats {
  readonly #queue: Queue;

  constructor(queue: Queue) {
    this.#queue = queue;
  }

  async handle(_event: Registered): Promise<void> {
    // A rebuild is not urgent: `priority: 10` runs it after the jobs with the default 0. The built-in drivers accept it:
    // `database` once its jobs table has the column `priority`, `redis`; `sync` ignores it. A driver of your own
    // without `priorities()` refuses this dispatch.
    await this.#queue.dispatch(RebuildMemberStatsJob, {}, { priority: 10, unique: 'members', uniqueUntil: 'processing', uniqueFor: 600 });
  }
}
```

Ten registrations in a burst queue one rebuild, however long it waits for a free `withoutOverlapping()` key; the unique key is free once its `handle()` runs. The key belongs to the job class: `stats:1` of one job does not block another job.
A unique key and a `withoutOverlapping()` key without `shared` are named by the job's name and the key, so `reports` with the key `daily:7` and `reports:daily` with the key `7` would name one lock. The queue refuses such a unique key with a `QueueError` at dispatch: with both jobs registered, `dispatch(ReportsJob, payload, { unique: 'daily:7' })` throws. A `withoutOverlapping()` key of `reports` that continues past `daily:` fails the job at once, without retrying, with the same error: it goes to the failed jobs (on `sync`, the dispatch call throws). Rename one of the jobs so it does not begin with the other's name and a colon, or build the key so it does not start with `daily:`. A rename does not change the stored jobs, so keep the old name registered until its waiting jobs are gone. `queue:work` also warns at its start when two job names meet that way. A job named `<name>:schedule` makes `s.job()` of the job `<name>` fail with a `ScheduleError`, because the unique key of a scheduled job starts with `schedule:`. Rename that job.
A lock in the app's cache holds the key. It is taken at the dispatch, outside any transaction, so every process sees it at once, and
it is freed again, as long as the cache answers, when the dispatch fails or the transaction around it rolls back (with `uniqueUntil: 'expiry'`, only then, see below). Otherwise it is freed:

- with `uniqueUntil: 'done'`, the default, when the job leaves the queue: processed, failed or discarded (not when [`queue:clear`](#clearing-a-queue) removes it),
- with `uniqueUntil: 'processing'`, when the job really starts: right before its `handle()` runs, after every middleware let it through. An attempt that a middleware holds back (a `rateLimited()` limit used up, a `throttleExceptions()` open, a `withoutOverlapping()` key taken) keeps the key, so a dispatch meanwhile is turned away. A dispatch during the run queues the next one,
- with `uniqueUntil: 'expiry'`, never: the key holds for the whole of `uniqueFor`, which it requires, whatever the job does,
- at the latest after `uniqueFor` seconds, 3600 by default, so a lost job never blocks new ones. `uniqueFor` is at most 2,147,483,647 seconds (about 68 years); more is a `QueueError` at dispatch.

If the cache fails with an error as it frees the key, as the job starts (`uniqueUntil: 'processing'`) or once it is done (`'done'`), the key stays until `uniqueFor` ends. The job keeps its result or its error, and the worker or the `sync` dispatch logs a warning. A dispatch that fails tries to free the key once, without a warning, and waits at most 2 seconds for the cache; if the cache fails or does not answer, the key stays until `uniqueFor` ends. A transaction that rolls back tries to free it too, with no such bound; when that free fails, `transaction()` throws its error (see [after a rollback](transactions.md#after-a-rollback)). A cache that does not answer gets 2 seconds to free the key. After that the worker or the `sync` dispatch logs the same warning, and the job keeps its result or its error. The key then stays until `uniqueFor` ends, unless the free still arrives: it frees the key only while the key belongs to this job.

To queue at most one job per window, use `uniqueUntil: 'expiry'` with a `uniqueFor` of the window. The window counts from the dispatch and limits queued jobs, not runs. A job that waits or retries past `uniqueFor` no longer holds the key.

Nothing frees the lock early except these:

- A rollback of the transaction around the dispatch.
- A dispatch that fails before its job is queued.
- On `sync`, a job whose record could not be read, or whose payload or target is refused when it runs. Once the record is read, the job keeps the key, also when a middleware holds it back or it fails, and `dispatch()` throws its error.

A finished, failed or discarded job does not free it, neither `queue:retry` nor [`queue:clear`](#clearing-a-queue) does, and no worker renews it.

Two mistakes are a `QueueError` at dispatch, before any lock is taken:

- A missing `uniqueFor`: the default of an hour is rarely the window you mean.
- A `delay` of at least `uniqueFor`: the lock would run out before the job is due, and more jobs with the key could be queued meanwhile. This does not apply on `sync`, which ignores a delay.

```ts
// At most one digest queued per user and hour.
await queue.dispatch(SendDigestJob, { userId }, { unique: `digest:${userId}`, uniqueUntil: 'expiry', uniqueFor: { hours: 1 } });
```

A job has no id of your own choosing: the unique key plays the part of a deduplication id. A new job does not replace a waiting one, so a unique key is no debounce.

A unique key keeps a second *dispatch* out, not a second *run* of the same job. Workers on several machines need a cache they
share: `CACHE_DRIVER=database` or `redis`. `bulk()` and `chain()` take no unique key, which is a type error.

## Chains

`chain()` queues jobs that run one after the other:

```ts
await this.#queue.chain([[ImportProfileJob, { id }], [RebuildStatsJob, { userId }]]);
```

The first job is queued now. Each next one is queued only once the one before succeeded, in the same step that marks it done. A
job that fails for good or discards itself ends the chain. Every payload is checked when the chain is dispatched, and `chain()`
resolves with the ids of all of them. All links run on the `queue` option, else on the `static queue` of the first job (the `static queue` of a later job does not apply). Like `bulk()`, a chain needs one connection: the option, or the `static connection` of the jobs' classes, or the default.

## Job results

A job can return a value for the code that dispatched it. Return the value from `handle()`, and name its schema in `static result`. The queue keeps the value, and `queue.result()` reads it:

```ts title="modules/reports/jobs/BuildReportJob.ts"
import { rules as r } from '@marmeon/validation';

export class BuildReportJob {
  static readonly job = 'reports.build';
  static readonly schema = r.object({ reportId: r.number() });
  static readonly result = r.object({ url: r.string() });
  static readonly resultFor = { hours: 6 };

  async handle(payload: { reportId: number }): Promise<{ url: string }> {
    // builds the report and stores the file
    return { url: `/reports/${payload.reportId}.pdf` };
  }
}
```

```ts title="modules/reports/ReportService.ts"
import { Queue } from '@marmeon/queue';
import { BuildReportJob } from './jobs/BuildReportJob.ts';

export class ReportService {
  readonly #queue: Queue;

  constructor(queue: Queue) {
    this.#queue = queue;
  }

  start(reportId: number): Promise<string> {
    return this.#queue.dispatch(BuildReportJob, { reportId });
  }

  // later, for example when the user reloads the page
  built(id: string): Promise<{ url: string } | undefined> {
    return this.#queue.result(BuildReportJob, id);
  }
}
```

Results are opt-in. A class without `static result` keeps nothing, so a value you never meant to store, such as personal data, never reaches the queue's storage. Only a job that succeeds writes a result. A job that fails, discards itself or is released writes none.

### Types

The compiler checks both ends. `handle()` must return JSON that `static result` accepts, which is its input type, and a class without `static result` must return nothing. Each mistake is a compile error where you dispatch the job, with a message that says which:

```text
A job result is stored as JSON — return strings, numbers, booleans, null, arrays, plain objects (null, not undefined)
handle() returns another value than static result accepts
handle() returns a value, but the class keeps none — add static result or return nothing
```

`queue.result(BuildReportJob, id)` resolves with the *output* of the schema, `JobResult<typeof BuildReportJob>`, or with `undefined`. A class without `static result` is a compile error there too. Among other cases, `undefined` means that the job has not finished, that it failed, that the id belongs to a job of another class or is not a UUID, that the result expired, or that a stored result cannot be read: it has a later envelope version, it is broken, it cannot be decrypted for this job, or it is plain for an encrypted class. With `wait`, a `signal` that has aborted gives `undefined` too.

### What a result may be

A result is stored as JSON in an envelope with a version, `{"v":1,"data":…}`. A value that is `undefined` or no JSON fails at compile time. A value that is no JSON at run time, that its schema rejects, that is too big, or that cannot be encrypted fails the job at once with a `JobResultError`. The queue checks the JSON before it encrypts it: the plain JSON may take at most 64 KiB, and so may the envelope that is stored, which for an encrypted class holds the ciphertext. Keep an id or a link in the result and the rest elsewhere.

The queue does not retry such a job, because a retry would repeat the job's side effects and return the same value. The job's `failed()` runs, and `queue:failed` lists the job with the reason. The check runs inside the attempt, so the job's `timeout` and its claim cover it.

A `static result` that throws is different: the attempt fails with an error and the job's `tries` apply.

A job that a middleware kept from running (it never called `next()` and asked for nothing) writes no result and does not fail: `queue.result()` stays `undefined`.

When a stored value no longer matches the schema, for example after a deploy changed it, `queue.result()` throws a `JobResultError` too.

### Encrypting a result

A class with [`static encrypted`](#secrets-in-payloads) encrypts its result with the app's `APP_KEY`. The ciphertext is bound to the job's name, its id and the envelope's version, so nobody can move it to the result of another job or of another run of the same class. A result that cannot be decrypted under the context of the job you ask for reads as `undefined`. So does a plain result for an encrypted class, and `queue.result()` logs a warning without the value. When the result of an encrypted class does not match its schema, the error and the log name the fields only, as for a payload. When `static result` throws, they name the class of the error only. The same holds after you remove `static encrypted` from a class, for a result stored encrypted before and for a job queued encrypted before. When it is no JSON, the error says so without quoting the value.

### How long it is kept

A result can be read for `resultFor`, one day by default, counted from the moment the job finishes. After that `queue.result()` resolves with `undefined`.

### Which connection is read

`queue.result(Job, id)` reads from the connection of the `connection` option, else the job class's `static connection`, else the default. A connection that is not configured throws a `QueueError`.

### Waiting for a result

`queue.result(Job, id, { wait: { seconds: 10 }, signal })` looks at once, and again after 50 ms, 100 ms, 200 ms and so on, up to one second between looks, until the job has run, for about `wait` or until `signal` aborts. Then it resolves with `undefined`, also while a look is still running. A look gets the time that is left of `wait`, but at least 50 ms, so a call can take up to 50 ms longer than `wait`. Do not wait in a request that may block for long: the request holds its connection for as long as the job takes. Return the id, and let the page ask again.

### The id is no permission

The id of a job is a random UUID, but it grants no access. Store it with its owner, such as the user or the tenant who started the job, and check that the reader may see the result before you call `queue.result()`.

### Drivers, `sync` and the fake

A driver keeps results in the [store it offers with `composition`](drivers.md#queue-drivers-and-failed-job-stores). A connection whose driver has none runs the job and acknowledges it without a result. The worker logs one warning for each job name and process, and `queue.result()` on that connection throws a `QueueError`. The `database`, `redis` and in-memory drivers have such a store; the `database` driver only once the tables of batches and results exist and the processes have restarted. A job whose id is not a lowercase UUID, as a record from outside the queue may have, runs and is acknowledged without a result as well.

The `sync` connection stores no result: `queue.result()` throws a `QueueError` there. It still checks the value as a worker does, so a result that is too big or that its schema rejects fails the dispatch.

In tests, `app.queue.result()` reads what `app.queue.work()` ran; see [Testing](fakes.md#queue).

### Deploying a job with a result

A worker of the release before does not know `static result`. It runs the job, acknowledges it and stores nothing, so `queue.result()` stays `undefined` for every job that worker took. Deploy the workers first, as with any [change to a job](#deploying-while-jobs-wait), and read results only from code that ships with them.

## Batches

A batch queues many jobs together with the jobs that follow them: `then` when every job succeeded, `catch` at the first failure, `finally` when every job has run. Each of the three is a job class with its payload, checked when you dispatch the batch.

```ts title="modules/digests/DigestService.ts"
import { Queue } from '@marmeon/queue';
import { DigestSentJob } from './jobs/DigestSentJob.ts';
import { DigestFailedJob } from './jobs/DigestFailedJob.ts';
import { SendDigestJob } from './jobs/SendDigestJob.ts';

export class DigestService {
  readonly #queue: Queue;

  constructor(queue: Queue) {
    this.#queue = queue;
  }

  async send(userIds: number[]): Promise<string> {
    const batch = await this.#queue.batch(
      userIds.map((userId) => [SendDigestJob, { userId }] as const),
      {
        name: 'weekly digest',
        then: [DigestSentJob, { count: userIds.length }],
        catch: [DigestFailedJob, { reason: 'a digest could not be sent' }],
      },
    );
    return batch.id;
  }

  // later, for example when an admin reloads the page
  async progress(id: string): Promise<number | undefined> {
    return (await this.#queue.findBatch(id))?.progress;
  }
}
```

`batch()` needs at least one job. It resolves with the batch as it was queued, which is a [`Batch`](#reading-a-batch) with `jobIds` added (on [`sync`](#the-sync-connection), outside a transaction, as it ended), the ids of its jobs in the order you gave them. The jobs run on the connection you name with `connection`, else the one their classes name, else the default. The jobs and the three continuations must all name the same connection, or `batch()` throws a `QueueError` and writes nothing. A connection whose driver keeps no [store for batches](drivers.md#queue-drivers-and-failed-job-stores) refuses the batch with a `QueueError` as well, except [`sync`](#the-sync-connection), which runs it itself. The `database` and `redis` drivers keep batches next to their jobs, and so does the in-memory driver behind the test queue. The `database` driver needs its tables for them (see the tables [above](#drivers)): until they exist and the processes have restarted, `batch()` and `findBatch()` throw a `QueueError` that names the migration.

### Options

| Option | What it does |
| --- | --- |
| `then`, `catch`, `finally` | A pair `[Job, payload]`, queued by the queue itself when its condition holds. Each is queued once. |
| `allowFailures` | `false` by default: the first failure cancels the batch, so `queue:retry` refuses the jobs that the batch counts as failed. With `true` every job runs, and a failed job stays in the batch until a retry of it succeeds. |
| `name` | A label of at most 255 characters, for you to read in `Batch.name`. |
| `connection`, `priority` | As for [`bulk()`](#dispatching-jobs). They apply to the jobs of the batch and to its continuations. |
| `delay` | As for `bulk()`, for the jobs of the batch. A continuation is queued when its condition holds, without a delay. |
| `queue` | The queue of the jobs of the batch; it wins over their `static queue`, as in `bulk()`. A continuation runs on its own class's `static queue` first, then on this option. |
| `unique` | Not accepted: a batch queues no unique jobs. |
| `flows`, `onChildFailure` | Not accepted: they belong to [`flow()`](#nested-flows), and a batch takes `allowFailures` where a flow takes `onChildFailure`. |

A job name of more than 255 characters stops the start (`Q4`), so no registered job has one.

### When `then`, `catch` and `finally` run

The counting follows these rules, the same for every driver. A job *ends* when it succeeds, discards itself or is skipped. A job *fails* when it fails for good: after its last try, or when it fails itself. A job that is released or retried is neither.

| Event | What happens |
| --- | --- |
| A job ends | The batch counts it once and the job leaves the failed list if it was in it (a retry of it worked). |
| A job fails | The job is listed in `failedJobIds`, once. Without `allowFailures` the batch is cancelled. |
| `then` | Runs when every job ended and the batch was not cancelled. |
| `catch` | Runs at the first failure of the batch, whether or not `allowFailures` is set. |
| `finally` | Runs when every job has run: the others ended, and only the failed ones are left. It runs once, also after a later retry. |
| Cancelled | The jobs that have not started are skipped: the worker acknowledges them without running them and counts them as ended. A job that is already running runs to its end. |

A job of a batch that is [retried](#failed-jobs) with `queue:retry` stays in its batch. When it succeeds, it ends there and `then` can still run for a batch with `allowFailures`. Without `allowFailures` the first failure cancels the batch, so `queue:retry` refuses the jobs that the batch counts as failed, because a retry would end there without running. Only a batch with `allowFailures` takes a failed job back, as long as nobody cancels it. A retry of a failure that is already on the queue when the batch is cancelled, or that `queue:retry` queues while the batch is being cancelled, does not run. It is counted as failed again, and its entry stays in `queue:failed`; if the batch had counted the job as ended already (another copy of the retry succeeded), the worker removes that entry again. A retry of a run whose count the store refused is skipped and counted as ended. A worker of an older release skips a retry of a failure too; an entry that `queue:retry` kept for it then stays although the batch counts the job as ended: forget it with `queue:forget`. A retry of an entry that an older release wrote is skipped by any worker, and its entry is gone.

A continuation is a job like any other. It runs on any worker, and it can read the batch it follows with `job.batch`. A `then` or `catch` that fails does not change the batch.

### Reading a batch

`queue.findBatch(id)` resolves with the batch or `undefined`. In a job, `job.batch` is the batch the job counts to, or the one it follows, and is `undefined` for any other job. To stop a long-running job when its batch is cancelled, ask `job.batch.cancelled()`:

```ts
async handle(payload: { userId: number }, job: JobContext): Promise<void> {
  if (await job.batch?.cancelled()) return;
  // …
}
```

`cancelled()` reads the state of the batch and nothing else. The built-in drivers keep that state apart from the jobs, so it costs the same for a batch of ten jobs and for one of a million; a driver of your own that offers no `state()` is read as `get()` is, at the cost of `get()`. The worker reads the same state before it runs each member of a batch, which is how a cancelled batch skips its jobs, and a member of a batch that is gone is dropped there. So `cancelled()` resolves with `true` for a member whose batch is gone, because the worker would drop it, and with `false` for a `then`, `catch` or `finally` of a batch that is gone, and for a job on a connection that keeps no batches. It also answers in `failed()`. A batch of a format this release does not read makes it throw a `BatchRefusedError`.

`job.batch.get()` resolves with the whole [`Batch`](#reading-a-batch), `failedJobIds` included. On `database` and `redis` its cost grows with the jobs of the batch that failed and with the children of a flow, not with the jobs that succeeded. `database` reads the failed members through an index on their state. The `memory` driver reads every member that ended. Call it when you need the counters, not in a loop over a large batch.

A batch has `id`, `name`, `kind`, `totalJobs`, `pendingJobs`, `processedJobs`, `failedJobs`, `failedJobIds`, `progress`, `allowFailures`, `createdAt`, `cancelledAt`, `finishedAt`, `finished` and `cancelled`. The times are epoch milliseconds. `pendingJobs` counts the jobs that have not ended: a failed job stays in it. `progress` is a whole number from 0 to 100, rounded down, so it is 100 only when every job ended. `finished` means that every job has run, which a batch with a failed job reaches too. `failedJobIds` has no promised order and no payloads: a batch never gives out the data of its jobs.

`findBatch` reads from `options.connection`, else the default connection. It resolves with `undefined` for an id that is not a lowercase UUID, without asking the store, and for the `sync` connection, which keeps no batches. For a connection that is not configured, or whose driver keeps no batches, it throws a `QueueError`.

### Cancelling a batch

`queue.cancelBatch(id)` cancels a batch and resolves with `true`. The jobs of the batch that have not started are skipped, a job that is running finishes, `finally` still runs, and `then` never does. It resolves with `false` when there is no such batch, when every job of it has run already, and when it is cancelled already. It resolves with `false` for an id that is not a lowercase UUID, without asking the store, and for the `sync` connection, which keeps no batches. It acts on `options.connection`, else the default connection, and throws a `QueueError` for a connection that is not configured or whose driver keeps no batches.

```ts
const cancelled = await this.#queue.cancelBatch(batchId);
```

Whoever has the id can cancel the batch, because the id is [no permission](#the-batch-id-is-no-permission). Store the id with its owner, and check that the user may cancel before you call `cancelBatch()`.

### Adding jobs to a batch

A job of a batch adds more jobs to its batch with `job.batch.add(jobs)`. The new jobs count to the batch, so `then` waits for them. It takes the same pairs as `batch()`, checks every payload before it writes anything, and resolves with the ids of the new jobs:

```ts
await job.batch?.add([[SendDigestJob, { userId: nextUserId }]]);
```

The new jobs run on the connection of the job that adds them. Each runs on the `static queue` of its class, else on the queue of the job that adds it. They have the [priority](#priorities) of the job that adds them, which is the priority the batch was dispatched with, and no delay. A class that names another `static connection` throws a `QueueError`, since a batch keeps its jobs on one connection.

`add()` throws a `QueueError` when the batch takes no more jobs: when it is cancelled, when every job of it has run, when it is gone, or when it is a flow. It throws as well when a `then`, `catch` or `finally` calls it, because these follow their batch, and when `failed()` of a job calls it, because the job has failed for good then. Handle the error where a refused job matters.

A job that runs again adds again, because delivery is [at least once](#at-least-once): a retry after a failure, or a claim that expired, queues the new jobs a second time. Guard the call with [`job.once`](#at-least-once):

```ts
await job.once(`add:${job.id}`, () => job.batch?.add(jobs));
```

### The batch id is no permission

A batch id is a random UUID, written in lowercase like every id of the queue, but it grants no access. Store it with its owner, such as the user or the tenant who started the batch, and check that the reader may see it before you call `findBatch()`. Anybody who has the id can read the counters of the batch. The example app's `lab` module (`/lab/queue`) stores each run with the user who started it and answers 404 to any other user.

### At least once, and when a batch is gone

Delivery stays [at least once](#at-least-once). The worker counts a job together with its acknowledgement, in one step of the driver, and only while the job's claim is held. A job that runs twice because its worker died or its claim expired counts once, and the late acknowledgement of an expired claim counts nothing. Make the job itself safe to run again, as for any job.

A job that was queued for a batch that has been deleted or pruned does not run: the worker acknowledges it without counting it, reports it as discarded and logs one warning for the batch. So when a store prunes a cancelled or unfinished batch, its members that still wait go with it.

A worker that finds a job of a batch on a connection that keeps no batches (a missing table, or a driver without a store) puts the job back and names the connection (and, for `database`, the migration to run), as for a record of a newer version: a deploy may be in between, and acknowledging the job would leave the batch waiting for it for ever. A batch the store cannot read, whether it is of a newer format or broken, is not touched either: the worker puts its jobs back. After six hours the job fails with the reason, without being counted. A job that comes back after its last try waits the same way instead of failing at once. When the store refuses the count of a job that has run (a batch that changed to a format this release does not read meanwhile, or a member state it does not know), the worker does not run the job again: it acknowledges it without the count, with its chain and its result, and writes an entry of the failed jobs that says why and holds the job as it was queued, plus its `outcome`, without the chain that the acknowledgement handed on, so a retry does not hand it on again. The job counts as processed, its `failed()` does not run and no failure is reported, and the worker logs one warning for the batch. The batch stays as it was, so it does not finish until the job is counted: `queue:retry` the entry once every worker runs the release that reads the batch. `queue:retry` runs the job a second time, `handle()` included, and counts it only then, so make what it does safe to repeat. For a member of a batch that was cancelled meanwhile, `queue:retry` still takes the entry, but the worker skips the job instead of running it, and the skip counts it as ended. When that acknowledgement does not go through (the claim was lost, or the store failed), the entry stays as well, although the job may be counted later by the worker that holds it then: a retry of such a stale entry runs the job once more, the price of never removing an entry another worker wrote after this one (an entry it wrote before is replaced, since entries are written by the job's id). The worker logs a warning with the job's id then. If `findBatch()` shows the batch finished, the job was counted: forget the entry with `queue:forget` instead of retrying it. `job.once()` guards a step only with a `for` that outlasts the rollout, because its marker is gone after that time. A job that failed for good, and whose failure the store refuses to count, is recorded in the failed jobs with its real error and leaves the queue without the count: `failed()`, the `JobFailed` event and the error reporters run as for any failure, and `queue:retry` brings it back and counts it once it has run again. In a batch that was cancelled meanwhile, the job does not run again: `queue:retry` queues it and keeps its entry, and the worker counts it as failed, so `finally` can run.

### Batches and transactions

Inside `connections.transaction()`, a batch exists only if the transaction commits: after a rollback nothing is queued and `findBatch()` finds none, and until the commit `findBatch()` finds none either.

`job.batch.add()` queues at once, so it throws a `QueueError` inside `connections.transaction()`: call it after the transaction has returned. `cancelBatch()` throws a `QueueError` there too, on every driver and with `queue.using(trx)`, because it acts at once and a rollback could undo a cancel that it reported as done: `true` has to mean cancelled for good. Cancel after the transaction has returned, or from an `afterCommit()` callback of `@marmeon/core`.

### The `sync` connection

`batch()` runs completely on the `sync` connection, one job after the other, each with one attempt and the rules of a [`sync` job](#drivers). Outside a transaction it runs at the dispatch, and the call resolves with the batch as it ended: `finished` is `true`, and `cancelled` tells whether a failure cancelled it. Inside `connections.transaction()` nothing runs before the commit and a rollback runs nothing: the call resolves at once with the batch as it was queued (`finished` is `false`), and the batch runs at the commit, where the `transaction()` call throws what a continuation throws. A transaction you began yourself refuses `batch()` with a `QueueError`, as it refuses a `sync` job.

The batch exists in the dispatch only. `findBatch()` and `cancelBatch()` find none on `sync`, and `job.batch.get()` inside a job reads it while it runs. A job can still add to its batch with `job.batch.add()`, and the added jobs run before `then` does. A `delay` is ignored, with one warning for each job name.

The failure of a job of the batch does not reach the caller: it is logged, `catch` and `finally` handle it, and without `allowFailures` the jobs that have not started are skipped. The failure of a continuation does: the first error of `then`, `catch` or `finally` is thrown once everything has run.

### Deploying a batch

A record of a batch is written as version 2. A worker of the release before holds such a job for up to six hours and then fails it, so roll out the workers before the code that dispatches batches ([a mixed fleet](deployment.md#what-else-a-mixed-fleet-does)). A job outside a batch is written as before.

### Pruning batches and results

A batch stays in the store after it has finished, and so does the result of a job after it has expired (`queue.result()` no longer returns it, but the `database` and `memory` drivers keep its row and value until a prune; on `redis` the value expires by itself and the prune removes the entry of the expired result from its index). `queue:prune-batches` removes them:

```sh
marmeon queue:prune-batches --hours=24
```

It deletes the batches that finished with nothing open more than `--hours` ago (24 by default), the batches that finished while a job of them has failed (`allowFailures`) more than `--failed-hours` ago (168 by default), and every result that has expired, except the results of the members of a flow that is still stored, which stay until the flow goes. It prints how many batches and results it removed. `--connection=<name>` picks the connection, as for `queue:clear` and `queue:size`. A connection that keeps no batches (`sync`, a driver without a store, or `database` before its tables exist) has nothing to prune: the command says so and ends with exit code 0, except `sync`, which it refuses with exit code 1.

Schedule it, as the [task scheduling](scheduling.md#housekeeping-commands) page shows:

```ts
s.command('queue:prune-batches', ['--hours=24']).daily();
```

A flow stays until its parent has been dealt with. The store notes when the parent ended (it succeeded or discarded itself) in the step that acknowledges it, and when it failed for good (again with each failure) in the step that fails it. The default run removes a flow `--hours` after the parent ended, or `--failed-hours` after its last failure; `queue:retry` takes the failure off the flow before it queues the parent again, so a parent that waits again keeps its flow. It never removes a flow whose parent has not ended, whether the parent waits behind a backlog or in a paused queue, or a cancelled flow's parent has not been claimed yet: a parent dropped without a run would leave no failed job and no `failed()`. Only `--unfinished` and `--cancelled` (with `--force` where the app is protected) remove such a flow. A parent that vanished without ending keeps its flow and its children's results the same way, until `--unfinished --force` removes them: a push that failed after `queue:retry` reopened the flow, a failed entry that was forgotten or pruned, or a waiting parent that `queue:clear` removed.

A batch with a failed job stays longer because `queue:retry` can put that job back for as long as `queue:prune-failed` keeps it (168 hours by default): `queue:retry` refuses a job whose batch is gone, because the worker would drop it and its `then` could never run. A failure that is retried and fails again starts the failed job's age anew but not the batch's, so give `--failed-hours` at least the hours of `queue:prune-failed` and more where retries are common; this lowers the chance that a batch goes while a retry is in flight. A cancelled batch, and one whose jobs all succeeded or were skipped, go by `--hours`; a job that a cancelled batch counts as failed cannot be retried any more, so it only waits for `queue:forget` or `queue:prune-failed`. A failure that `queue:retry` takes in a cancelled batch keeps its entry; a run that succeeded does not.

Two options delete batches that are not done:

| Option | What it deletes |
| --- | --- |
| `--cancelled=<hours>` | Batches cancelled more than that many hours ago that had not finished, and cancelled flows whose parent has not ended. |
| `--unfinished=<hours>` | Batches that began more than that many hours ago and have not finished, cancelled or not, and flows that began that long ago whose parent has not ended, finished or not. |

Deleting a batch that is not done stops its jobs that still wait: the worker discards them like those of [a batch that is gone](#at-least-once-and-when-a-batch-is-gone). Where the application is protected (anywhere but `NODE_ENV=development` or `test`), `--cancelled` and `--unfinished` therefore need `--force`; without it the command prints the environment, deletes nothing and exits with code 1, as `queue:clear` does. The default run needs no `--force`: it deletes only what is finished or expired, so a scheduler can run it unattended.

Each of `--hours`, `--failed-hours`, `--cancelled` and `--unfinished` takes a number of hours of 0 or more. A blank, non-numeric, negative or infinite value is a wrong call (exit code 2) and nothing is deleted: `--hours=` is not 0 hours. A value so large that it reaches before 1970 (`--hours=1e308`) matches nothing.

## Flows

A flow queues children and a parent. The parent runs once every child has run, and it reads what the children returned. Use it when one job needs the work of several others, such as a report that waits for its charts.

```ts title="modules/reports/FlowReportService.ts"
import { Queue } from '@marmeon/queue';
import { PublishReportJob } from './jobs/PublishReportJob.ts';
import { RenderChartJob } from './jobs/RenderChartJob.ts';

export class FlowReportService {
  readonly #queue: Queue;

  constructor(queue: Queue) {
    this.#queue = queue;
  }

  async build(reportId: number, charts: string[]): Promise<string> {
    const flow = await this.#queue.flow(
      PublishReportJob,
      { reportId },
      charts.map((chart) => [RenderChartJob, { reportId, chart }] as const),
      { name: 'report' },
    );
    return flow.id;
  }
}
```

`flow(parent, payload, children, options)` checks every payload before it writes anything. It resolves with `{ id, jobId, childIds, flows }`: the id of the flow, the id of the parent job, the ids of the children in the order you gave them and the [flows nested in it](#nested-flows). A flow has 1 to 1000 children. The children and the parent run on the connection you name with `connection`, else the one their classes name, else the default, and they must all name the same one, or `flow()` throws a `QueueError` and writes nothing. A connection whose driver keeps no [store for batches](drivers.md#queue-drivers-and-failed-job-stores) refuses the flow with a `QueueError` as well, except [`sync`](#the-sync-connection-1), which runs it itself. The `database`, `redis` and in-memory drivers have one. The `database` driver needs its tables for flows (see the tables [above](#drivers)): until they exist and the processes have restarted, `flow()` throws a `QueueError` that names the migration.

The id of the flow is what [`findBatch()`](#reading-a-batch) and [`cancelBatch()`](#cancelling-a-batch) take, and it is [no permission](#the-batch-id-is-no-permission) either.

### Options

| Option | What it does |
| --- | --- |
| `onChildFailure` | `'fail'` by default: the first child that fails cancels the flow. With `'continue'` every child runs and the parent runs after the last one. |
| `name` | A label of at most 255 characters, for you to read in `Batch.name`. |
| `connection`, `priority` | As for [`bulk()`](#dispatching-jobs). They apply to the children and to the parent, and to every level of the [nested flows](#nested-flows). |
| `delay` | As for `bulk()`, for the children of every level. The parents are queued when their condition holds, without a delay. |
| `queue` | The queue of the children of every level; it wins over their `static queue`, as in `bulk()`. A parent, of any level, runs on its own class's `static queue` first, then on this option. |
| `flows` | Flows nested in this one, made with `queue.flowNode()`. See [Nested flows](#nested-flows). |
| `unique` | Not accepted: a flow queues no unique jobs. |

A job name of more than 255 characters stops the start (`Q4`), so no registered job has one.

### When the parent runs, and when it fails

The parent never waits for a child that cannot finish. It runs, or it fails, as soon as the flow is decided.

| Event | What happens |
| --- | --- |
| Every child ended | The parent runs. A child *ends* when it succeeds, discards itself or is skipped. |
| A child fails for good, with `'fail'` | The flow is cancelled. The parent fails without running, and the children that have not started are skipped as workers claim them. |
| A child fails for good, with `'continue'` | The other children run. The parent runs after the last child and sees the failed one in `job.children()`. |
| You call [`cancelBatch()`](#cancelling-a-batch) on the flow | The parent fails without running, and the children that have not started are skipped as workers claim them. |

A parent that fails without running ends with a `FlowFailedError`. Its `failedJobIds` are the ids of the children that failed before the flow ended, which are none after a `cancelBatch()` that came first, and its message names them or says that the flow was cancelled. The parent lands in the failed jobs like any job that failed for good. Its `failed()` runs with the error, and `JobFailed` fires. Retrying such a parent with `queue:retry` fails it again as long as its flow is cancelled, and `queue:retry` refuses it once the flow is gone. The parent of a [nested flow](#nested-flows) is different: when its outer flow is cancelled, `queue:retry` refuses it and it stays failed, because the outer flow is its batch.

A child keeps its own [retries](#retries-and-failures). It fails for good only after its last try, so a flaky child does not cancel the flow. A job that is running when the flow is cancelled runs to its end.

### Reading the children

In the parent, `job.children()` resolves with one entry for each child, in the order you gave them:

```ts title="modules/reports/jobs/RenderChartJob.ts"
import type { JobPayload } from '@marmeon/queue';
import { rules as r } from '@marmeon/validation';

export class RenderChartJob {
  static readonly job = 'reports.render-chart';
  static readonly schema = r.object({ reportId: r.number(), chart: r.string() });
  static readonly result = r.object({ url: r.string() });

  async handle(payload: JobPayload<typeof RenderChartJob>): Promise<{ url: string }> {
    return { url: `https://charts.example.com/${payload.reportId}/${payload.chart}.png` };
  }
}
```

```ts title="modules/reports/jobs/PublishReportJob.ts"
import type { JobContext, JobPayload } from '@marmeon/queue';
import { rules as r } from '@marmeon/validation';
import { RenderChartJob } from './RenderChartJob.ts';

export class PublishReportJob {
  static readonly job = 'reports.publish';
  static readonly schema = r.object({ reportId: r.number() });

  async handle(payload: JobPayload<typeof PublishReportJob>, job: JobContext): Promise<void> {
    const failed = (await job.children()).filter((child) => child.status === 'failed');
    const charts = await job.childResults(RenderChartJob);
    console.log(`report ${payload.reportId}: ${charts.length} charts, ${failed.length} failed`, charts.map((chart) => chart.url));
  }

  async failed(payload: JobPayload<typeof PublishReportJob>, error: Error, job: JobContext): Promise<void> {
    // A `pending` child has not ended yet: it may still run, or be skipped later.
    const pending = (await job.children()).filter((child) => child.status === 'pending');
    console.error(`report ${payload.reportId} failed: ${error.message}; ${pending.length} charts have not ended`);
  }
}
```

An entry has `id`, `job` (the child's `static job`) and `status`:

- `failed` is a child that failed for good and has not been retried successfully.
- `pending` is a child that has not ended: it waits, is delayed or runs.
- `processed` is a child that has *ended*: it succeeded, discarded itself or was skipped. It does not mean that the child ran.

A parent that fails when its flow is cancelled can see `pending` children, because it fails without waiting for them: a child that has not started is skipped when a worker claims it, which can be after the parent failed. Code in `failed()` that undoes the work of children checks for `pending` as well as for `processed`. `job.children()` and `job.childResults()` give `[]` in any job that is no parent. In `failed()` of a parent they read the flow too.

### Reading the results

`job.childResults(Job)` resolves with the results of the children that ran `Job`, in the order you gave the children, whatever order they ended in. The type of each is the output of the class's `static result`, and every value is checked against that schema again when it is read; a stored result that no longer matches throws a `JobResultError` in the parent. A child that stored no result is not in the list: one that failed, one that was skipped, one that has not ended, and one whose class has no `static result`, which `children()` still lists. A result that is stored but cannot be read, such as one of a later release, one that is broken or one that cannot be decrypted, is not left out: `childResults()` throws a `JobResultError`. Passing a class with no `static result` is a type error, and a `QueueError` for a caller that skips the types. See [job results](#job-results) for what a result may be.

The results of the children of a flow stay as long as the flow is stored, also after their `resultFor` has passed, so the parent can read them when it runs late.

`job.children()` and `job.childResults()` throw a `QueueError` when the flow is gone (deleted or pruned) while the parent runs, instead of giving a list that looks complete.

### At least once, and when a flow is gone

Delivery stays [at least once](#at-least-once). The store queues the parent in the step that ends the last child, and removes it from the flow in the same step, so a parent is queued once even when two workers end the last children at the same time. After that it is an ordinary job: if its worker dies, it runs again, so make it safe to run twice.

A parent never runs without proof that its flow allows it. The worker reads the flow before it starts the parent:

- A flow that is gone (deleted or pruned) drops the parent without running it. `queue:prune-batches` never removes a flow whose parent has not ended in its default run, and `queue:retry` refuses a failed parent whose flow is gone or is no flow, and keeps its entry. The worker acknowledges it, reports it as discarded and logs one warning for the flow.
- A flow that is cancelled fails the parent without running it, as above. A parent whose own outer flow is cancelled is skipped before that, as a [nested flow](#when-an-inner-parent-does-not-finish) does.
- A flow that is not cancelled and has children that have not ended holds the parent: it is put back until they have. A parent that is queued early, by hand or by a store that was changed, never runs ahead of its children.
- A connection that keeps no store (a missing table, or a driver without one) puts the parent back and names the connection (and, for `database`, the migration to run). A flow the store cannot read, such as one of a newer format, puts it back as well.

Every hold ends after six hours: the parent fails with the reason.

### Nested flows

A child can be a flow itself. Make it with `queue.flowNode(parent, payload, children, options)` and give it in the `flows` option of `flow()`. The parent of the nested flow counts as a child of the flow around it: it runs once its own children have run, and the outer parent runs once it has ended too. The outer parent reads the result of the inner parent like the result of any child.

```ts title="modules/reports/NestedReportService.ts"
import { Queue } from '@marmeon/queue';
import { LoadDataJob } from './jobs/LoadDataJob.ts';
import { PublishReportJob } from './jobs/PublishReportJob.ts';
import { RenderChartJob } from './jobs/RenderChartJob.ts';
import { RenderSectionJob } from './jobs/RenderSectionJob.ts';

export class NestedReportService {
  readonly #queue: Queue;

  constructor(queue: Queue) {
    this.#queue = queue;
  }

  async build(reportId: number): Promise<{ report: string; charts: string }> {
    const charts = this.#queue.flowNode(RenderSectionJob, { reportId, section: 'charts' }, [
      [RenderChartJob, { reportId, chart: 'sales' }],
      [RenderChartJob, { reportId, chart: 'costs' }],
    ]);
    const flow = await this.#queue.flow(PublishReportJob, { reportId }, [[LoadDataJob, { reportId }]], { flows: [charts] });
    // Keep the ids of the nested flows with the outer one: they are what you cancel a part of the tree by.
    return { report: flow.id, charts: flow.flows[0]!.id };
  }
}
```

`flowNode()` writes nothing and checks nothing: it returns an opaque node. It copies the lists you give (the children and the `flows`), the pairs in them and your options, so changing them afterwards changes nothing; payloads are not copied but read when `flow()` runs. `flow()` checks every payload of every level, and the limits of the whole tree, before it writes anything, and creates all levels together. A node takes `name`, `onChildFailure` and `flows` for itself, but no `connection`, `queue`, `delay` or `priority`: they come from the options of the outermost `flow()` and apply to every level, so every job of the tree must name the same connection. Children go on the `queue` option of the outermost flow, else their class's `static queue`; a parent of any level goes on its class's `static queue`, else that option. Only `flowNode()` makes a node. Anything else in `flows` (an object that merely looks like a node, or a copy or a proxy of one) is refused with a `QueueError` and nothing is written.

The limits count the whole tree:

| Limit | Value |
| --- | --- |
| Levels | 10: the outer flow is the first. A tree with 11 is refused. |
| Jobs | 10 000 in all, every parent and every child of every level. |
| Children of a node | 1000. The parent of each nested flow counts as a child of the node it is nested in. |

`flow()` resolves with the nested flows in `flows`, in the order you gave them: each entry is shaped like the result of `flow()` itself, with its own `id`, `jobId`, `childIds` and `flows`. The `childIds` of the outer flow list the children you gave as jobs. The parent of a nested flow is a child as well, and its id is the `jobId` of its entry in `flows`. `job.children()` of the outer parent lists it with the other children.

#### When an inner parent does not finish

An inner parent counts in the outer flow like any child, and the outer flow never waits for one that cannot finish:

| What happens to the inner parent | What the outer flow sees |
| --- | --- |
| It runs and returns | `processed`, and its result is there for `job.childResults()`. |
| It calls `job.discard()` | `processed`, without a result. |
| A child of its flow fails, with `'fail'` on the inner flow | It fails without running, with a `FlowFailedError`, and the outer flow sees `failed`. With `'fail'` on the outer flow (the default) the outer parent fails without running too, with a `FlowFailedError` that lists the inner parent in `failedJobIds`, and `failed()` runs for both. With `'continue'` on the outer flow the outer parent runs and reads it as `failed`. |
| It fails for good after its last try | `failed`, as for any child. |
| It is retried with `queue:retry` after it failed, while the outer flow is cancelled | `queue:retry` refuses it and it stays failed, because the outer flow is its batch. A retry of its failure that is already on the queue, or that `queue:retry` queues while the outer flow is being cancelled, does not run. It is counted as failed again, so the outer flow still lists it in `failedJobIds`, its entry stays in `queue:failed`, and `failed()` does not run again. A worker of an older release, or an entry that one wrote, skips it instead, and the skip takes its failure back: the outer flow no longer lists it. |
| Its flow is gone (deleted or pruned) | It is dropped without running, logged as a warning, and the outer flow sees `failed`. |
| The outer flow is cancelled before it runs | It is skipped like any child, and counts as ended. |

Each flow has its own `onChildFailure`: with `'continue'` on the inner flow, a failed inner child does not fail the inner parent, and the outer flow does not notice.

#### Cancelling a flow in a tree

A cancel does not reach inward. `cancelBatch()` on a flow, or a failed child under `'fail'`, cancels that flow only. What follows from it:

- The parents of the flows nested directly in it are skipped when a worker claims them, as any child of a cancelled flow, and the parent of the cancelled flow itself fails without running.
- The children of the nested flows run on, because their flows are not cancelled.
- Flows nested deeper belong to flows that are not cancelled. They finish, and their parents run. With three levels, cancelling the top flow skips the middle parent, but the parent of the third level runs.
- Cancelling a nested flow by its `id` fails its parent with a `FlowFailedError`. The flow around it sees that parent as `failed`: with `'fail'` its own parent fails too, with `'continue'` its parent runs and reads it as `failed`.

To stop a whole subtree, call `cancelBatch()` on the `id` of every flow in it, from the outermost flow inward: the example above keeps them from `flow.flows`, whose entries have their own `flows`. The calls are separate steps, so a parent that becomes ready before the call for the flow around it may still run; once a flow is cancelled, the parents nested directly in it are skipped.

### Flows and transactions

Inside `connections.transaction()`, a flow exists only if the transaction commits: after a rollback nothing is queued and `findBatch()` finds none.

### The `sync` connection

`flow()` runs completely on the `sync` connection: the children first, then the parent, which reads `job.children()` and `job.childResults()` from the flow in memory, and nested flows run from the inside out. Outside a transaction it runs at the dispatch. Inside `connections.transaction()` nothing runs before the commit and a rollback runs nothing: the call resolves at once, the flow runs at the commit, and the `transaction()` call throws what the dispatch would have thrown. A transaction you began yourself refuses `flow()` with a `QueueError`. A `delay` is ignored, with one warning for each job name. The flow exists in the dispatch only, so `findBatch()` finds none.

A child that fails does not reach the caller by itself; it is logged. Without `onChildFailure: 'continue'` the parent then fails without running, its `failed()` runs, and `flow()` throws a `FlowFailedError` whose `cause` is the error of the child. In a nested flow the parent of the inner flow is a child of the outer one: its failure does not reach the caller either, and `flow()` throws the `FlowFailedError` of the outer parent, whose `cause` is the one of the inner parent, whose `cause` is the error of the child. With `onChildFailure: 'continue'` on the outer flow the outer parent runs and `flow()` throws nothing. If the outer parent runs and throws, `flow()` throws that error. In a test, [`app.queue`](fakes.md#queue) takes a flow and `work()` runs it with the rules above.

### Deploying a flow

The children and the parent of a flow are written as version 2. A worker of the release before holds such a job for up to six hours and then fails it, so roll out the workers before the code that dispatches flows ([a mixed fleet](deployment.md#what-else-a-mixed-fleet-does)). A job outside a batch or a flow is written as before.

## Job middleware

Job middleware runs around each attempt. `withoutOverlapping()` lets no two attempts with the same key run at once, on any worker:

```ts title="modules/user-profile/jobs/RebuildMemberStatsJob.ts"
import { exponentialBackoff, withoutOverlapping, type JobPayload } from '@marmeon/queue';
import { rules as r } from '@marmeon/validation';
import { MemberStats } from '../MemberStats.ts';

export class RebuildMemberStatsJob {
  static readonly job = 'user-profile.rebuild-member-stats';
  static readonly schema = r.object({});
  static readonly tries = 5;
  static readonly backoff = exponentialBackoff(5, { max: 60 });
  static readonly jitter = 0.2;
  static readonly maxExceptions = 2;
  static readonly timeout = 30;
  static readonly middleware = [withoutOverlapping('member-stats', { releaseAfter: 5 })];

  readonly #stats: MemberStats;

  constructor(stats: MemberStats) {
    this.#stats = stats;
  }

  async handle(_payload: JobPayload<typeof RebuildMemberStatsJob>): Promise<void> {
    await this.#stats.rebuild();
  }
}
```

An attempt that finds the key taken does not run. It goes back to the queue for `releaseAfter`, 5 seconds by default. That counts
as an attempt, so a job with this middleware needs `tries`. Waiting for the key never counts toward `maxExceptions`: two waits do not end the job above, its second thrown error does. See [Limits by time and by errors](#limits-by-time-and-by-errors). The key can depend on the payload:
`` withoutOverlapping<typeof RebuildStatsJob>((payload) => `stats:${payload.userId}`) ``. The lock expires after `expiresAfter`,
by default the connection's `retryAfterSeconds`. When the worker renews claims, it takes the lock again with each renewal of the claim, so a long job keeps it. After a worker crashed, the lock ends a moment after the claim, because it is taken after the confirmed renewal and the cache's clock is not the queue's: the job runs again after `retryAfterSeconds`, and waits for the lock only when it is taken back within that moment. If a renewal finds the lock held by another, or the cache fails until the claim would count as lost, the claim is lost (see [Timeouts and `retryAfterSeconds`](#timeouts-and-retryafterseconds)). An `expiresAfter` you give is not renewed: the lock ends after that span, whatever the job does. With the default span two attempts never run at once; an `expiresAfter` shorter than the attempt lets them. `job.once` holds its lock the same way. When freeing the lock after the attempt fails with an error, it stays until it expires: the attempt keeps its result or its error, and the log gets a warning. The job is not run again for it. The call that frees the lock gets 2 seconds to answer; after that it counts as an error, as above. A renewal of the lock that is still out when the attempt ends is waited for until the claim counts as lost. The other cache calls of the attempt are waited for as long as the cache's client waits: taking the lock, a renewal of the lock and, for `job.once`, reading and writing the marker. `releaseAfter` and `expiresAfter` take seconds or a duration such as `{ minutes: 1 }`, at most 2,147,483,647 seconds (about 68 years); more is a `QueueError` when `withoutOverlapping()` is called. `shared: true` shares the key with other jobs. A shared key is the same lock as the per-job key K of a job J whenever it reads `J:K`: the shared key `stats:1` and the key `1` of the job `stats` are one lock.

A middleware of your own implements `handle(context, next)`. `context` holds the `payload`, the `job` context, the job's timeout in `timeoutSeconds`,
the connection's `retryAfterSeconds`, `holdSeconds` and `cache()`. A lock of your own that guards one attempt is not renewed by the worker: let it hold `holdSeconds ?? retryAfterSeconds` seconds. `holdSeconds` is `retryAfterSeconds`, or the job's `timeout` plus `--stop-timeout` plus `retryAfterSeconds` when the worker renews claims, because an attempt may then run longer than a claim; it is `undefined` on the `sync` connection where `retryAfterSeconds` is. After a crash such a lock outlasts the claim, so the job is released for `releaseAfter` while it is held, and each wait is an attempt. `next()` throws the reason of `job.signal` when the attempt's signal aborted while your middleware waited (its timeout passed, or its claim was lost); the job then does not start. Call `next()` to run the job, or end the attempt with `context.job.release()` or
`context.job.discard()`.

### Rate-limited jobs

`rateLimited()` lets at most a number of attempts run per window and key, across all workers. It takes the same `Limit` as [rate limiting](rate-limiting.md#defining-limiters), a list of limits, or a function of the payload that returns either, synchronously or as a promise:

```ts title="modules/billing/jobs/SendReceiptJob.ts"
import { Limit } from '@marmeon/cache';
import { rateLimited, type JobPayload } from '@marmeon/queue';
import { rules as r } from '@marmeon/validation';

export class SendReceiptJob {
  static readonly job = 'billing.send-receipt';
  static readonly schema = r.object({ customerId: r.integer() });
  static readonly middleware = [rateLimited<typeof SendReceiptJob>((payload) => Limit.perMinute(5).by(String(payload.customerId)))];

  async handle(_payload: JobPayload<typeof SendReceiptJob>): Promise<void> {
    // ...
  }
}
```

Every attempt adds one to a counter in the app's [cache](cache.md), named `queue:rate:<job>/<seconds of the window>/<key>`. The jobs of one class share a counter per key, and two classes never share one. Adding is one atomic step of the cache store. With 100 attempts at once against a limit of 10, ten run, on any number of processes. That holds when the cache is shared (`database` or `redis`): with `file` each machine counts on its own, and with `memory` each process.

The key goes into the name of the counter as you give it. Use an id such as `String(payload.customerId)`, and never personal data: hash an address with a keyed HMAC (`createHmac('sha256', secret)`) if the address has to name the counter.

With a list of limits, the shortest window is counted first, and the count stops at the first limit that is used up (limits with the same window keep the order of the list). So a refused attempt counts against the limit that refused it and the shorter ones, not against the longer ones. The job waits until the limits that are used up allow it again: the time left of the one that stopped it, or of a longer one whose counter has reached its maximum already (it is read, not counted). Limits with the same window and key share one counter: it takes the place of the first of them in the list and counts at most once per attempt, against the smallest of their maximums. `Limit.none()` neither counts nor stops, and writes no key.

An attempt over the limit does not run. It goes back to the queue until the window ends, at least one second, and it does not use up a try: it is not counted in `attempts`, so a job with `tries = 1` can wait for any number of windows. `JobReleased` reports it with `reason: 'rate-limited'`. Waiting ends with `retryFor`, not with `tries`: a job whose next attempt would start after its `retryFor` fails, with an error that names it. A wait never counts toward `maxExceptions`. Errors count as always.

The check fails closed. When the cache throws, or the middleware gets a value that is no `Limit` (a plain object with the same fields, a number, or a `Limit` whose numbers were changed into ones it could not have been made with), the attempt fails with that error and `handle()` does not run. `rateLimited()` needs `@marmeon/cache` and its provider: without them the attempt fails with the `QueueSetupError` that says so. A window is at most 2,147,483,647 seconds. On `sync` a job over its limit makes the dispatch throw a `QueueError` (in a request: the request fails), because nothing runs a job a second time, so rate-limit only jobs that a worker's connection runs.

### Pausing after errors

`throttleExceptions()` is a circuit breaker for a job that calls a service that can go down. After `allow` errors within `decay`, further attempts of the job do not run: each goes back to the queue until the window ends and does not use up a try.

```ts title="modules/hooks/jobs/PingHookJob.ts"
import { FetchError, HttpClient } from '@marmeon/fetch';
import { throttleExceptions, type JobPayload } from '@marmeon/queue';
import { rules as r } from '@marmeon/validation';

export class PingHookJob {
  static readonly job = 'hooks.ping';
  static readonly schema = r.object({ hookId: r.integer() });
  static readonly tries = 5;
  static readonly backoff = [10, 60, 300];
  static readonly middleware = [
    throttleExceptions({
      allow: 5,
      decay: { minutes: 5 },
      by: 'hooks.example.com',
      // Only "the service cannot be reached" opens the breaker, not a request that is wrong.
      when: (error) => error instanceof FetchError && (error.reason === 'network' || error.reason === 'timeout'),
    }),
  ];

  readonly #http: HttpClient;

  constructor(http: HttpClient) {
    this.#http = http;
  }

  async handle(payload: JobPayload<typeof PingHookJob>): Promise<void> {
    const response = await this.#http.fetch(`https://hooks.example.com/ping/${payload.hookId}`, { method: 'POST', timeout: 5 });
    await response.body?.cancel();
    // fetch() answers a 5xx with a response, not an error: a down service has to count.
    if (response.status >= 500) throw new FetchError('network', `The hook server answered ${response.status}.`);
  }
}
```

The options:

- `allow` is the number of errors that open the breaker, a whole number of 1 or more.
- `decay` is the window, in whole seconds from 1 to 2,147,483,647 or as a duration. It starts with the first error of the window, and the breaker closes when it ends. A duration such as `{ minutes: 4.1 }` is rounded to the millisecond first, so it means 246 seconds; one that is not whole seconds after that (`1.5`) is refused.
- `by` counts errors apart: a text, or a function of the payload that returns one (`by: (payload) => String(payload.accountId)`). The text goes into the name of the counter as you give it: use an id, never personal data. A function that returns no text, an empty one, or a promise fails the attempt.
- `when` decides which errors count. The default is every error. An error that `when` refuses by returning `false` is thrown as usual and not counted. A `when` that throws, or answers anything but `false`, counts the error, because counting is the cautious way.

Without `by`, the errors of every payload count together, and an open breaker pauses the job for all of them. So count only errors that say "the service cannot be reached", as `when` does above, and give a job that calls one service per account a `by` for that account.

The count is a whole number in the app's [cache](cache.md), named `queue:exceptions:<job>/<seconds of the window>/<by>` (it ends with `/` without `by`). With `file` each machine counts on its own, and with `memory` each process; use `database` or `redis` for workers on several machines. An error that counts is thrown on, so the job retries as usual: the attempt counts against `tries`, and `backoff` and `maxExceptions` apply. When the count has reached `allow`, the attempt does not run. It goes back until the window ends, at least one second (the whole window when the count has no known expiry, one second when it has just ended), and is not counted in `attempts`, so a job with `tries = 1` can wait for any number of windows. `JobReleased` reports it with `reason: 'throttled'`. Waiting ends with `retryFor`, not with `tries`, and never counts toward `maxExceptions`. A job whose `unique` lock is held until it processes keeps the lock, so a dispatch meanwhile is turned away.

Only errors of the job count. A lost claim and a stopping worker end an attempt without the job having failed, so they never count, however the job wraps what it threw. A busy `job.once()` is left out when its `JobOnceBusyError` reaches the worker as it is; a job that wraps it in another error has that error counted. The job's own `timeout` does count.

A run of `handle()` that ends without an error and without `job.release()`, `job.discard()` or `job.fail()` clears the count. A job that another middleware held back (a `rateLimited()` limit, a `skipIf()`) or that released, discarded or failed itself clears nothing. When the cache cannot forget the count after a success, the job still counts as done and the count ends with its window.

The breaker reads the count, then the job runs, then an error is added: this is not one atomic step. Workers that look at the same moment may all run, so the breaker opens after at least `allow` errors, not exactly at `allow`. Two `throttleExceptions()` of one job with the same window and `by` share one counter that an error raises once, and each opens at its own `allow`, so the smaller one decides.

The check fails closed. When the cache throws, or answers with anything but a count, the attempt fails with that error and `handle()` does not run. `throttleExceptions()` needs `@marmeon/cache` and its provider: without them the attempt fails with the `QueueSetupError` that says so. An error of the job stays itself: the middleware never changes it. When the cache cannot add it to the count, the worker (and the `sync` connection) logs a warning with the cache's message and the job's error is thrown as it was. A wrong option (`allow`, `decay`, `by` or `when`) is a `QueueError` when the middleware is made. On `sync` an open breaker makes the dispatch throw a `QueueError` (in a request: the request fails), because nothing runs a job a second time, so use it only for jobs that a worker's connection runs.

### Skipping a job

`skipIf(condition)` discards a job without running it when `condition(payload)` returns `true`, and `skipUnless(condition)` when it returns `false`. The condition is a function of the payload, async if you like, and it returns a boolean: a function without a boolean answer fails the attempt, and a value that is not a function is a `QueueError` when the middleware is made.

```ts title="modules/billing/jobs/SendReceiptJob.ts"
import { skipIf, type JobPayload } from '@marmeon/queue';
import { rules as r } from '@marmeon/validation';

export class SendReceiptJob {
  static readonly job = 'billing.send-receipt';
  static readonly schema = r.object({ customerId: r.integer(), muted: r.boolean() });
  static readonly middleware = [skipIf<typeof SendReceiptJob>((payload) => payload.muted)];

  async handle(_payload: JobPayload<typeof SendReceiptJob>): Promise<void> {
    // ...
  }
}
```

A skipped job ends like `job.discard()`: `JobProcessed` reports `discarded: true`, the rest of its chain is dropped, and a unique lock is freed (except one with `uniqueUntil: 'expiry'`, which holds for `uniqueFor`). Put it before middleware that takes a lock or counts, so a skipped job costs neither.

## Job events

Every step of a job is an event of the app's event dispatcher:

| Event | When | Fields besides `connection`, `queue`, `job` and `jobId` |
| --- | --- | --- |
| `JobQueued` | The job was queued, after the commit when it was dispatched in a transaction; never for a transaction you began yourself. | `delaySeconds`, as asked |
| `JobProcessing` | An attempt starts, before its middleware runs, so an attempt that a middleware holds back is announced too. | `attempt` |
| `JobProcessed` | An attempt ran to its end. | `attempt`, `ms`, `discarded` |
| `JobReleased` | An attempt ended and the job went back to the queue, to run again after `delaySeconds`. | `attempt`, `delaySeconds`, `reason`, `ms` |
| `JobFailed` | The job failed for good and is in the failed jobs now. The rest of its chain is dropped. | `attempt`, `error` |

`reason` says why a job went back:

| `reason` | Why |
| --- | --- |
| `error` | The attempt threw, and the job has tries left. |
| `job` | The job or a middleware asked for it, with `job.release()` or `withoutOverlapping()`. |
| `unknown` | The worker cannot read the job, as during a rolling deploy: a newer record version, no class for its name, or a payload its schema rejects. The attempt is given back. |
| `stopping` | The worker stops, and the running job goes back for another worker. |
| `busy` | `job.once()` found its key running in another attempt. The attempt is given back, so it does not use up a try. |
| `rate-limited` | `rateLimited()` found its limit used up. The attempt is given back, so it does not use up a try. |
| `throttled` | `throttleExceptions()` found its breaker open after too many errors. The attempt is given back, so it does not use up a try. |

So a flaky job that succeeds on its second try sends `JobReleased` with `reason: 'error'` and then `JobProcessed`, never
`JobFailed`. Count retries on `JobReleased` with `reason: 'error'`, and alert on `JobFailed`.

All of them extend `JobEvent`, so `listen(JobEvent, …)` hears every one. A listener runs where the event happens, in the worker or
in the process that dispatched. Its error is logged and changes nothing about the job. Job events cannot have queued listeners,
because such a listener would queue a job whose events queue the next. This listener raises an alert for every failed job:

```ts title="modules/system/listeners/AlertOnFailedJob.ts"
import { Logger, Redactor } from '@marmeon/core';
import type { JobFailed } from '@marmeon/queue';

export class AlertOnFailedJob {
  readonly #logger: Logger;
  readonly #redactor: Redactor;

  constructor(logger: Logger, redactor: Redactor) {
    this.#logger = logger.child({ channel: 'alerts' });
    this.#redactor = redactor;
  }

  handle(event: JobFailed): void {
    this.#logger.error(`The job ${event.job} failed: ${this.#redactor.text(event.error.message)}`, { alert: true, jobId: event.jobId });
  }
}
```

The module registers it with `listeners: [listen(JobFailed, AlertOnFailedJob)]`. The error is the one the job threw, so mask it with
the app's `Redactor` before you log it: it may quote a secret or a cookie header. A job dispatched in a request remembers that request's id, and the
[observability](observability.md#following-a-request) page shows how traces follow a request into its jobs. The queue's driver is
one of the checks of `/up/ready`, which the [health](health.md#the-checks-of-the-packages) page covers.

## Testing

`createTestApp()` puts a fake queue in place. A dispatch is checked like a real one, against the schema and the transaction, and
recorded instead of queued. `app.queue.work()` then runs what was queued, in the test's process:

```ts title="modules/auth/welcome-mail.test.ts"
import { createTestApp } from '@marmeon/testing';
import { expect, it } from 'vitest';
import application from '../../bootstrap/app.ts';
import { SendWelcomeMailJob } from './jobs/SendWelcomeMailJob.ts';
import { WelcomeMail } from './mail/WelcomeMail.ts';

it('queues the welcome mail and sends it when the job runs', async () => {
  const app = await createTestApp(application, { database: 'refresh' });
  await app.post('/register', {
    form: { name: 'Katherine Johnson', email: 'kj@example.com', password: 'orbital mechanics', password_confirmation: 'orbital mechanics' },
  });

  app.queue.assertDispatchedTimes(SendWelcomeMailJob, 1);
  app.mail.assertNotSent(WelcomeMail);

  expect(await app.queue.work()).toMatchObject({ failed: 0 });
  app.mail.assertSent(WelcomeMail);
});
```

`createTestApp(application, { queue: 'real' })` keeps the configured queue instead. The [fakes](fakes.md#queue) page lists every
assertion of the fake.

To test one job without an app, call its `handle(payload, job)` with `fakeJobContext()`, which records a release, a failure or a discard and asserts on it. See [testing a job on its own](fakes.md#testing-a-job-on-its-own).
