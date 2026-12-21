# Drivers

## Introduction

A driver is the part of a service that talks to the outside: the queue's `database` and `redis`, a disk's S3 bucket. The framework
ships the common ones. A package or an app brings its own by listing a factory on its service provider, and an environment
variable then selects it by name, like a built-in one:

```ts title="src/SqsServiceProvider.ts"
import type { QueueDriverFactory } from '@marmeon/queue';

const sqs: QueueDriverFactory = ({ name, container, clock }) => ({
  driver: new SqsQueueDriver(container.make(SqsConfig), clock),
  queue: 'default',
  retryAfterSeconds: 90,
});

export class SqsServiceProvider {
  static config = [SqsConfig];
  static queueDrivers = { sqs };
}
```

```sh title=".env"
QUEUE_DRIVER=sqs
```

A package whose provider is found by `marmeon discover` brings its driver without any code in the app. An app lists the provider
in `providers` of `defineApplication()`, like any other.

## Bringing a driver

A provider lists drivers in a static record, by name. The record's key tells which service the drivers belong to:

| Static | Service | Selected by |
| --- | --- | --- |
| `queueDrivers` | [Queues](queues.md#queue-drivers-and-failed-job-stores) | `QUEUE_DRIVER` |
| `failedJobDrivers` | [Queues](queues.md#queue-drivers-and-failed-job-stores) | `QUEUE_FAILED_DRIVER` |
| `diskDrivers` | [File storage](storage.md#disk-drivers) | `driver` of a disk in `defineStorage()` |
| `cacheDrivers` | [Cache](cache.md#cache-drivers) | `CACHE_DRIVER` |
| `mailDrivers` | [Mail transports](#mail-transports) | `MAIL_DRIVER` |
| `fetchDrivers` | [Fetch transports](#fetch-transports) | `FETCH_DRIVER` |
| `chatDrivers` | [Chat drivers](#chat-drivers) | `CHAT_DRIVER`, or `driver` of a destination |
| `searchDrivers` | [Search](#search-drivers) | `SEARCH_DRIVER` |

A driver reads its own settings through a configuration of its own, which its provider lists in `static config`
([package development](package-development.md#configuration)). The factory resolves what it needs from the `container` it is given.

The start stops, with a message that names the provider and the name, in these cases:

- **The name is malformed.** A name is lowercase letters, digits and dashes, and starts with a letter: `sqs`, `memory-x`.
- **The name belongs to a built-in driver.** The built-in names are reserved, so that no installed package silently replaces the
  `redis` or `database` driver and with it the way jobs are claimed or payloads are kept.
- **Two providers bring the same name.** There is no "last one wins". Rename one of them.
- **The environment selects a name nobody brought.** The message lists the names there are, so a typo never ends up at another
  driver.

These checks run at every start, also when the driver is not selected. A provider that has no other content than a driver record
is still a valid provider.

The factory itself runs when the driver is selected by the environment, at the start: a factory that throws, or returns a
driver that lacks a required member, stops the start then. A driver nobody selects is built on first use and fails there. A
factory that failed is not run again; later lookups get the same error.

A provider class that extends another inherits its static record: with both listed, the name appears twice and the start stops.
Give the subclass a record of its own.

## Contracts are stable

The interfaces a driver implements, such as `QueueDriver`, `FailedJobStore` and `DiskDriver`, are public API. From 1.0 on, a new method comes
only as an optional member, or with a default that keeps the old behaviour, so a driver written today keeps working. A member that
is optional says in its documentation what the framework does without it.

## Queue drivers and failed-job stores

A queue driver implements `QueueDriver` and returns a `QueueConnection` from its factory: the driver, the connection's default
queue and `retryAfterSeconds`, the seconds before a claim may be taken again. A failed-job store implements `FailedJobStore`.

```ts
import type { FailedJobStoreFactory } from '@marmeon/queue';

const dynamo: FailedJobStoreFactory = ({ container }) => new DynamoFailedJobs(container.make(DynamoConfig));

export class DynamoServiceProvider {
  static config = [DynamoConfig];
  static failedJobDrivers = { dynamo };
}
```

The driver is built once, at the start when `QUEUE_DRIVER` selects it, and on first use otherwise. A factory that returns
no driver, no queue name, or a `retryAfterSeconds` that is not a positive number stops the start. A custom connection is named like its
driver: dispatch to it with `{ connection: 'sqs' }`, work it with `queue:work --connection=sqs`.

What a driver must guarantee:

- **A claim is atomic.** Two workers never hold one job. `ack`, `release` and `fail` act only on the claim they are given, and
  return `false` when the claim has expired and another worker holds the job.
- **`retryAfterSeconds` is honoured.** `reserve` takes a job again whose claim is older than `retryAfterSeconds`, and never earlier. The
  framework checks every job's `timeout` plus the worker's `--stop-timeout` against it when `queue:work` starts (only for a driver
  without `extend`, or with `--no-heartbeat`), but only the driver can keep a claim from being taken too early. A driver that ignores it runs a job twice.
- **The payload is opaque.** It arrives as the queue stores it. A job with `static encrypted` is encrypted before `push`, so the
  driver sees only ciphertext and stores it as it is. The record inside carries a version the worker checks, never the driver. It is the JSON of a `JobRecord` (`@marmeon/queue`), a [stored format](releases.md#stored-and-wire-formats): a driver writes `availableAt` and `exceptions` and leaves every other field as it is.
- **`release` with `refund` gives the attempt back.** The next claim carries the same `attempts`. A driver that ignores it uses up the attempts of every job held during a deploy or stopped with its worker, so a job with few tries fails.
- **`ack(job, next)` queues `next` in the same atomic step.**
- **`ack(job, next, settlement)` and `fail(job, settlement)` write the settlement in the same atomic step.** A settlement says how the job ended for its batch (succeeded, skipped or failed), carries the job's result and, in `parentOf`, names the flow whose parent job this ends (with `ack` or `fail`). With `ack` (it succeeded or discarded itself) the store records the time as `parentSettledAt` of that flow, once; with `fail` (it failed for good) as `parentFailedAt`, anew with each failure; in the same step; it is independent of the batch part, because the parent of a nested flow is a member of its outer flow as well. A `parentOf` that is no UUID is refused, one whose flow is gone or is no flow changes nothing. The result is the envelope of a job's `static result`, `{"v":1,"data":…}`, which the driver stores as it is. A queue passes a settlement only to a driver whose `composition()` returns a store. The step runs only while the claim is held: when `ack` or `fail` returns `false`, no part of the settlement, no continuation and no result is written, so a job counts once although delivery is at-least-once. A settlement that is invalid (an id that is not a lowercase UUID, an outcome other than the three, a result of another batch than the one the settlement names, or of another job than the one its batch part names) is refused with a `QueueError` before anything changes, and the job stays claimed. The result of a job of a flow belongs to the flow, whether or not the result says so; only a result that a stored flow lists as a member's outlives its expiry. A valid settlement for a batch the store does not hold changes nothing about the acknowledgement. A stored batch of another format version is neither read nor written: the driver throws a `BatchRefusedError`, which is no `QueueError` (see below), and writes nothing; so does a flow named by `parentOf` that it cannot read. The worker then writes the job again without the note on the flow. That flow is then pruned like one whose parent has not ended: only by `cancelledBefore` or `unfinishedBefore`.
- **A settlement that can never be written is refused with a `QueueError`.** Throw a `QueueError` only for a settlement that can never be written; the worker then writes the job again without its batch part. A refusal that may pass later must be another error: the claim stays held.
- **A settlement that a newer release could write is refused with a `BatchRefusedError`.** Throw `BatchRefusedError` (exported by `@marmeon/queue`, no `QueueError`) from `ack` and `fail` when the stored batch has a format version you do not read, is broken, or has a member in a state you do not know (the `database` driver also throws it while the tables of batches are missing), from `state` when you cannot read the batch, and from `reopenParent` when you cannot read the flow. Write nothing. The worker never counts the job by guessing. For a job that ran it acknowledges the job without its count and records an entry of the failed jobs, which `queue:retry` runs again and then counts. For a job that failed for good it records the failure with its real error and calls `fail` again without a settlement, under the same claim. A member that has not run, or whose batch `state` refuses, is put back with its attempt given back, and fails without the count after six hours. Any other error (a lost connection, say) ends the worker's run with that error and the claim stays held.
- **A driver with `using` and `composition` returns from `using(trx)` a store that writes through `trx`.**
- **`delaySeconds` is a finite number up to 2147483647.** `push`, `pushMany`, `release` and the entries of `ack(job, next)` take it. The built-in drivers refuse `NaN`, `±Infinity` and a larger value with a `QueueError` before they write anything. A refused `pushMany` queues none of its jobs, and a refused `release` or `ack` leaves the claim held. A negative delay is due at once. A driver of your own should refuse the same values the same way.
- **`priority` is for a driver that says it orders by it.** `push(queue, payload, delaySeconds, { priority })` and the entries of `pushMany` and `ack(job, next)` carry a priority only when it is not 0, a whole number from -1000 to 1000 that is also in the record. The queue refuses a dispatch with a priority unless `priorities()` resolves exactly `true`; anything else, and a driver without the method, refuses it before anything is written, so such a driver never sees one. A driver that has it orders the jobs within one queue, lower first, before their order of arrival, and keeps a job's priority when it releases it. A priority never moves a job across queues: `reserve` still takes the queues in the order given. The built-in `memory` driver and the `database` driver (once its `jobs` table has the column `priority`) also let each queue offer its lowest-priority due job to `reserveAny`, which takes the offer that became due first; an expired claim goes before any offer.
- **`extend` renews only the claim it is given.** It matches the token (`attempts`) like `ack`, `release` and `fail`, and never brings back a job that was acknowledged, failed or released: a driver that writes the claim without checking that it still exists runs finished jobs again.
- **`release` may carry `availableAt`.** `release(job, delaySeconds, { availableAt })` gives the time the job can be claimed again (epoch
  ms). Write it, in epoch ms, into the stored payload's `availableAt` field, so a worker
  that cannot read the record yet counts how long it waited from there. A driver that ignores the option leaves the payload as it
  was; a job released with a long delay may then fail sooner than it should after a deploy.

What happens without an optional member:

| Member | Without it |
| --- | --- |
| `reserveAny` | A worker without `--queue` goes round `queues()` and reserves from each queue itself. |
| `pushMany` | `queue.bulk()` calls `push` for each job in turn; a failure midway leaves the earlier jobs queued. With it, the driver queues the jobs of one `bulk()` in one go, in the order given, as a unit where its store can (a database transaction; a Redis script runs without interleaving). |
| `priorities` | A dispatch with a priority other than 0 fails with a `QueueError` before the queue writes anything. With it, `priorities()` resolves exactly `true` when the driver takes jobs by `PushOptions.priority` and `QueuedPush.priority`, lower first, and `false` while it cannot, for example before a schema has the column. See [Priorities](queues.md#priorities). |
| `extend` | Without it, a claim lasts `retryAfterSeconds` from when it was made, and `queue:work` refuses to start when a job's `timeout` plus `--stop-timeout` is not below it. With it, the worker renews the claim of every running job (see [How the worker renews claims](#how-the-worker-renews-claims)). `extend(job)` renews the claim from now and acts only on the claim it is given (its token `attempts`, as `ack`, `release` and `fail`). It never brings back a job that was acknowledged, failed or released. It returns `true` only when the claim is held; `false` when another worker holds the job or the job left the queue, and it may also return `false` for a claim that expired before anyone took it. |
| `wait` | A caller that wants a job sleeps and asks again. With it, `wait(queues, { seconds, signal })` resolves when a job may be claimable on one of `queues` (every queue the driver knows when the wait starts, when `queues` is `undefined`), after `seconds` at the latest, or at once when `signal` aborts. It is a hint, never a claim: a job may be gone by the time the caller reserves. It rejects when the driver cannot wait. `marmeon queue:work --block` and `worker.run({ block })` use it and refuse to start with a driver that has none. They give up on a `wait` that runs more than a second past `seconds`: they log a warning and sleep for that round (see [Waiting for a push](queues.md#waiting-for-a-push)). The `redis` driver sees a job pushed by a process that writes no marker only after `seconds` when the push comes while the wait is blocked (a job that already waits ends the wait at once), and a queue that is new after the wait started only when `queues` is `undefined`; it blocks on a connection of its own, never on the one of its other commands. |
| `ReleaseOptions.exceptions` | A driver that keeps no count starts it at 1 on every attempt, so a `maxExceptions` of 2 or more ends no job earlier — `tries` stays the limit. A driver that keeps the payload writes the number into its `exceptions` field, like `availableAt`. |
| `clear` | `marmeon queue:clear` refuses with exit code 1. With it, `clear(queue)` removes the jobs that wait or are delayed on `queue`, whatever their priority, and returns how many. It never removes a claimed job, also not one whose claim expired: deciding that would need the clock and `retryAfterSeconds` of the workers. A job that a claim of another worker already moved back to waiting counts as waiting. A job released, retried or chained on after the call waits as usual (see [Clearing a queue](queues.md#clearing-a-queue)). |
| `composition` | The queue never passes a `settlement`, and a call that needs a store is refused with a `QueueError`; jobs run as before. A `composition()` that resolves `undefined` (a missing table, say) counts as a driver without the method. With a store, `create(batches, jobs)` writes the batches and queues the jobs all or nothing, and follows the `using` and `joinsTransaction` rules of `push`; `find`, `cancel` and `add` take a batch id; `state(id)` is optional and reads what `find` reads without `failedJobIds` and `members`, from the batch's own record and counters alone, with no read that grows with the jobs that ended, because the worker calls it before every member of a batch and for `job.batch.cancelled()` (a store without it is read with `find`, at that cost); it throws a `BatchRefusedError`, not a `QueueError`, for a batch it cannot read; `reopenParent(flow)` clears the failure mark of a flow's parent when `queue:retry` queues the parent again, and resolves `true` for a stored flow and `false` for an unknown id or a plain batch, and throws a `BatchRefusedError` for a flow it cannot read (`queue:retry` then leaves the parent failed); `result(id)` returns a result only while its `expiresAt` is in the future, `results(batch)` the results of the jobs of a flow whatever their age, in the order of the flow's members, and an entry the store cannot read as a result is still returned, with an empty `job` or its raw value, never left out (a parent's `childResults()` would silently miss that child) (the list `failedJobIds` of `find` has no promised order, and holds every failed job: as many ids as `failedJobs` counts, since `queue:retry` reads it to tell a failure the cancelled batch counts from one it could not count); `prune` takes `now` and each cutoff as whole epoch milliseconds of 0 or more (anything else is a `QueueError`) and removes batches strictly before each cutoff: a finished batch with nothing open (no pending job, or cancelled) by `finishedBefore`, one that finished with a failed job still open by `failedBefore` (it stays without that cutoff), a flow by what happened to its parent: by `finishedBefore` from `parentSettledAt`, by `failedBefore` from `parentFailedAt` (no `parentSettledAt`), and while neither is set only like an unfinished batch, whether or not the flow finished: by `cancelledBefore` from `cancelledAt` or `unfinishedBefore` from `createdAt`; any other cancelled unfinished batch by `cancelledBefore`, unfinished one by `unfinishedBefore`; and it removes results that expired except those of members of a flow that is still stored. An id that is not a lowercase UUID gives `undefined`, `false` or `[]`. See [Counting rules of a batch](#counting-rules-of-a-batch). |
| `counts` | The devtools show the size of a queue, not its split into ready, delayed and reserved jobs. |
| `using` | `queue.using(trx)` refuses with an error: the driver cannot write into a database transaction. |
| `joinsTransaction` | A dispatch inside a transaction waits for the outermost commit, and is dropped on a rollback. The job never exists before the data it depends on does. |
| `FailedJobStore.prune` | Required: `queue:prune-failed` calls it. |
| `FailedJobStore.forget` | Required: `queue:retry` calls it by id after it pushed the job, so a failure a worker wrote for the same id in between is removed too ([Failed jobs](queues.md#failed-jobs)). The `database` store removes the entry only while it is unchanged. It is not called when `queue:retry` keeps the entry: a failure in a cancelled batch, a batch that the read after the push refuses, or an entry that a newer failure replaced. |

### Counting rules of a batch

A batch (or flow) counts the jobs that belong to it, its members. `pending` is the number of members that have not succeeded or been skipped; a failed member stays counted until a retry succeeds. The store keeps the state of each member outside the batch structure: `pending` (a member of a flow that has not ended), `done` (succeeded or was skipped) or `failed` (with the id of the job that failed). The batch structure itself holds the counters (`pending`, the number of failed members), the timestamps and up to four continuations: `then`, `catch` and `finally` for a batch, `parent` for a flow. A continuation is a job the batch queues itself, stored as a ready job record. A flow node knows its members from the start: as many as its total, each once, at most 1000 children; `create` stores a `pending` entry for each, in the order given, and the store lists them back. `find` of a flow returns its members in the order `create` was given them, each with its state: `pending` while the job waits, is delayed or runs, `done` once it succeeded or was skipped, `failed` once it failed for good. A state the driver does not know is reported as `pending`. A batch has no member list. Each node of a flow is a batch of its own.

Settling a job reads and writes only its own member and the counters, never the states of the other members, so the work for one job does not grow with the size of the batch or of a flow node: no member list is read or written. A driver stores the member state so that a member is counted at most once: a unique key per batch and member, written in the same atomic step as the counters. Without that, a job that runs twice counts twice.

The store queues a continuation, with `availableAt` set to now, in the step that makes its condition true, and removes it from the batch in the same step. A driver applies these rules in the same step as the `ack`, `fail`, `cancel` or `add` that causes them:

- A job that succeeded or was skipped counts its member once: `pending` drops by one and the member enters `done`. A member in `done` changes nothing, so a second job of the same member (a copy that ran again, a retry that was queued twice) is not counted. A member that is neither `done` nor `failed` changes nothing either when every member that is left has failed already. If the member is `failed`, its failure is taken back first (a successful `queue:retry`).
- A job that failed puts its member into `failed` with the job id, raises the failed count and leaves `pending` alone. A member that is `done` or `failed` changes nothing, and neither does a failure when every member that is left has failed already.
- A flow ignores an event for a job that has no `pending`, `done` or `failed` entry, which is a job that is not one of its members. A member state that contradicts the counters (a `failed` member while no job has failed) changes nothing.
- A member entry of a state the driver does not know (written by another release, say) is neither read nor overwritten: the driver throws a `BatchRefusedError` and writes nothing; the worker then ends the job without its count, as the rule about `BatchRefusedError` above says.
- All jobs have run when `pending` equals the number of failed members. The batch is finished from the first time that holds.
- A batch queues `then` when `pending` is 0 and it is not cancelled, `catch` at its first failure, and `finally` when all jobs have run. Without `allowFailures`, the first failure cancels it.
- A flow cancels at the first failure, unless `allowFailures` is set: then it goes on after a child failed. It queues `parent` when it is cancelled, when `pending` reaches 0, or, with `allowFailures`, when all jobs have run.
- `cancel` returns `false` for an unknown or invalid id, a finished batch (all jobs ran) and a cancelled one. A flow queues its parent at once.
- `add` returns `false`, and queues and counts nothing, for a flow, a cancelled batch, a finished one (all jobs ran), an unknown or invalid id, and no jobs.
- A batch of no job queues at `create` the continuations whose condition holds: `then` and `finally` for a batch, `parent` for a flow.
- A queued continuation is gone from the store, so `finally` never runs twice, not even after a retry.

The built-in `memory`, `database` and `redis` drivers apply these rules. A driver without `composition` needs none of this and keeps working as before.

`using` and `joinsTransaction` apply to drivers that keep jobs in the app's database. Any other driver leaves them out and gets
the safe behaviour in the table.

### How the worker renews claims

A driver with `extend` is called by the worker for every job it runs, unless you start it with `--no-heartbeat`.

**When:** The worker calls `extend(job)` every `retryAfterSeconds / 3` seconds, counted from the start of the previous call, and never two calls at once.

**Until:** The worker stops renewing just before it writes the job's outcome (`ack`, `release` or `fail`), waits for a call in flight until the claim would count as lost at the latest, and never calls `extend` again for that claim.

**Locks:** After each `true` the worker also takes the locks of `withoutOverlapping()` and `job.once` again, so they end about with the claim after a crash. A lock another owner holds, or a cache that fails until the claim would count as lost, loses the claim like a `false`.

**An error:** A call that throws, or returns something other than a boolean, is logged and tried again after half an interval.

**A lost claim:** The worker treats the claim as lost when `extend` returns `false`, or when no call returned `true` within two thirds of `retryAfterSeconds` of the claim or of the last `true`. It then aborts `job.signal` and writes nothing for the job. A driver must not return `true` for a claim it cannot vouch for. Because `false` is also the answer for an expired claim nobody took, the worker never assumes who holds the job.

**The start check:** The check of every job's `timeout` at the start does not apply with `extend`. It applies when the worker runs with `--no-heartbeat`, or when `extend` is not a function.

## Disk drivers

A disk driver implements `DiskDriver` and is a `DiskDriverFactory`: it gets the options of the disk from `defineStorage()` and the
disk's `name`, the app `root` and the `container`, and returns the disk. A disk selects its driver by name, like the built-in
`local`, `s3` and `memory`. The built-in drivers are configured in `defineStorage()`, not constructed — their classes are not
part of the public API; a driver of your own implements `DiskDriver`:

```ts title="src/GcsServiceProvider.ts"
import type { DiskDriverFactory } from '@marmeon/storage';

declare module '@marmeon/storage' {
  interface DiskDrivers {
    gcs: { readonly bucket: string };
  }
}

const gcs: DiskDriverFactory<{ bucket: string; visibility?: 'public' | 'private' }> = (options, { name, container }) =>
  new GcsDisk(name, options, container.make(GcsConfig));

export class GcsServiceProvider {
  static config = [GcsConfig];
  static diskDrivers = { gcs };
}
```

```ts title="config/storage.ts"
export const AppStorage = defineStorage({
  default: 'media',
  disks: { media: { driver: 'gcs', bucket: 'files' } }, // without `bucket` this is a type error
});
```

Declaring the options in `DiskDrivers` is what makes `defineStorage()` check them; every disk has `visibility` and `url` on top.
A disk whose `driver` nobody brought stops the start with the disk's name and the drivers there are. The disks of a
driver are built at the start, so a factory that throws, or returns something that is not a `DiskDriver` (every member of the
contract is required), stops it then. The test fake replaces every disk with a memory disk, so a test never reaches a
provider's driver.

What the framework keeps for a disk of a provider's driver, whatever the driver does:

- **Visibility is the configuration's.** The returned disk must have the configured `name` and `visibility`, or the start stops.
  `url()` on a private disk is refused by the framework and never reaches the driver, and a private disk with a `url` option
  stops the start.
- **`temporaryUrl()` gets whole seconds.** The app writes `expiresIn` as seconds or a [`Duration`](time.md#spans-of-time); the
  framework turns it into `expiresInSeconds`, a whole number from 1 to 604 800 (seven days; a longer span throws a `RangeError` before the driver is called), before it calls the driver's `temporaryUrl(key,
  { expiresInSeconds, filename?, base? })`. A driver's factory returns a `DiskDriver`: the members of a disk, with that signature.
- **A private file is reached only through a signed URL.** `temporaryUrl()` of a private disk must sign the URL and let it expire.
  That is the driver's job: the framework cannot tell a signature from a long string and refuses only an empty result. A driver
  that returns an unsigned URL publishes its private files.
- **The app serves nothing for it.** Routes for public paths and signed local URLs exist for `local` and `memory` disks only. The
  `url` of a provider's disk is an address the driver owns, such as a CDN.
- **Keys are checked before the driver sees them.** Every key, and the directory of `list()`, goes through `normalizeKey()` and
  `normalizeDirectory()` first: `..`, absolute paths, backslashes, empty segments and control characters are refused with
  `InvalidKeyError`, as on the built-in disks. Both functions are exported for a driver that checks keys it builds itself.
- **`open(key, options?)` gets a range only when your driver opts in and the app asks for one.** Without a range the framework
  calls `open(key)` with the key alone. With one it calls `open(key, { range })` after it checked the key and the range. A `range`
  is `{ start, end? }` or `{ last }`, as [opening a range](storage.md#opening-a-range) describes. Set `acceptsRanges: true` on the
  driver to opt in. A driver that does not honour ranges does not set `acceptsRanges`: it is always called `open(key)` with the
  key alone and serves the whole file. A driver that opts in does one of two things:
  - **It answers one call with the whole file.** It returns the whole file and no `range`, and the framework treats that as the whole file.
  - **It honours the range exactly.** It returns the requested bytes as `body`, the whole file's size as `size`,
    and `range: { start, end }` with both bounds included and `end` cut to the file's last byte.
    - A range that starts at or after the file's end, and `{ last: 0 }` on any file, gets `range: 'unsatisfiable'` and an empty `body`.
    - A `{ last }` on an empty file gets the empty file and no `range`.

  The framework refuses any other answer: it cancels the body and throws a `StorageError`. It sets `acceptsRanges` on the result
  from your driver's opt-in, not from your driver's answer. A `range` on a result of a call that sent no range, or from a driver
  that did not opt in, is dropped, and the body is taken as the whole file: `startServer()` holds it to `size`.

  Take the size, the time and the bytes from one look at the file, such as one `GetObject` or one file handle. Never call `size()`
  and then read, so that the body is one snapshot. The second parameter is typed `unknown`, so a driver written before ranges,
  whatever its own second parameter, still compiles; it is never given one until it opts in. A driver that wraps another and
  changes its bytes (decrypts, redacts) does not opt in, or drops `options` before it calls the inner driver: a slice of changed
  bytes is not the slice the app asks for.
- **`open()` reports the true size.** `serveFile()` announces it as `Content-Length`, and `startServer()` sends no byte past it, so a size that is too small cuts the file.
- **The disk is held privately.** The app gets a wrapper that delegates to the driver's disk; its `name` and `visibility` are the
  configured ones.

Every member of `DiskDriver` is required except `close()`, which the framework calls at shutdown when the disk has one — close a client
or a connection there.

## Cache drivers

A cache driver is a pair: a `CacheStore` for the entries and a `LockStore` for the locks. The factory returns both, and neither
is optional, so there is no cache without atomic locks. `cache.lock()`, `withoutOverlapping`, `onOneServer()` and unique jobs
all take their locks from the `locks` half.

```ts
import type { CacheDriverFactory } from '@marmeon/cache';

const dynamo: CacheDriverFactory = ({ name, container, clock, prefix }) => {
  const table = new DynamoTable(container.make(DynamoConfig), prefix);
  return { store: new DynamoStore(table, clock), locks: new DynamoLocks(table, clock) };
};

export class DynamoServiceProvider {
  static config = [DynamoConfig];
  static cacheDrivers = { dynamo };
}
```

```sh title=".env"
CACHE_DRIVER=dynamo
```

One object may implement both interfaces and be returned as `{ store: both, locks: both }`, as the built-in stores do. A driver
built from two services, such as entries in a fast store and locks in a store that is safe to share, returns two objects.

`CACHE_PREFIX` is already part of every key and lock name the driver is given. The `prefix` of the factory's context is for a
namespace of the driver's own, such as a table or an index.

The driver is built once, at the start, when `CACHE_DRIVER` selects it. At that point the framework also tries the locks once:
it takes a lock nobody else uses, checks that a second owner cannot take it and cannot free it, frees it with its own owner, and
checks that `add` does not overwrite a key. A driver that fails stops the start with what it did wrong, because a lock store that
lets two owners in would run a `withoutOverlapping` job twice.

What a store must guarantee:

- **`add` is atomic.** Of two calls at once for one key, one writes. It writes only when the key is absent or expired.
- **A write under a lock that can be taken over fails once the lock is no longer the caller's.** A store that reads and writes
  under a lock another process can take over (a file lock that goes stale, say) must make the write fail then, so a caller that
  stood still between the read and the write never overwrites a newer value. This holds for `add`, `increment`, `lock` and
  `unlock`.
- **`increment` is atomic.** Two processes counting at once never lose a count. A counter is a whole number from
  -9,007,199,254,740,991 to 9,007,199,254,740,991. A missing, expired or other key (also a whole number outside that range) starts
  over at `by` with the given expiry; a counter keeps its expiry, so a rate limit window does not restart with every hit. A step
  that would take a counter past the range writes nothing, value and expiry stay, and returns a number outside the range (the
  refused sum, or `Infinity` or `-Infinity`). The framework answers that with a `RangeError` and error S11. It cannot check that a
  driver wrote nothing on a refusal: a driver that writes the refused sum restarts the count on the next step. A driver that
  returns `NaN`, a value that is no number or a fraction gets the contract `TypeError`. A driver that throws instead passes
  its own error on, without a code.
- **Values have a JSON form.** `write` and `add` get a value that survives `JSON.stringify()` and is never `undefined`. `read`
  returns what `JSON.parse(JSON.stringify(value))` gives, so every store reads a value back alike.
- **Expiry is the store's.** `read` returns no entry past its `expires`. The framework drops an entry that does come back
  expired, but an expired entry that `add` still treats as present blocks the next writer.
- **An unreadable entry is not absent.** When the store cannot read an entry, `read`, `add` and `increment` throw: an `add` that wins or a counter that starts over on an entry it could not read lets a second caller in.
- **`clear` removes entries and never a lock.** `marmeon cache:clear` must not free what a running job holds. This is why
  locks are a separate interface: nothing in `clear` has a lock to free.

What a lock store must guarantee:

- **`lock` is atomic.** A lock goes to one owner. It is taken when it is free, expired, or already the caller's own.
- **Only the owner frees a lock.** `unlock(name, owner)` frees it only while `owner` holds it, and an expired lock that another
  owner took over stays. The framework never calls it with an empty owner.
- **A lock expires.** A holder that crashed cannot block everyone forever; `lockOwner` returns nothing for an expired lock.
- **A write under a lock that can be taken over fails once the lock is not the caller's** — the rule above, for `lock` and `unlock`.
- **An unreadable lock is not free.** When the store cannot read a lock, `lock`, `unlock` and `lockOwner` throw instead of answering as if it were free or not held.

The framework hands the driver only text as keys, lock names and owners, answers `true` only when the driver returned exactly
`true`, and never serves an entry past its expiry. It refuses a value without a JSON form with S11 before the driver sees
it, hands the driver the value's JSON form, and gives the caller a copy of what the driver read, so changing a value you got
from `get()` never changes the cache. A driver whose `read` returns a value without a JSON form gets the contract `TypeError`. At
the start the cache writes a counter and reads it back, and a driver that gives anything but the number back stops the start with S1. These are checks on top of the contract, not a replacement for it: whether
a lock is atomic across processes is the driver's to guarantee.

`prune` is optional on both halves. `marmeon cache:prune` calls each one that has it and adds up the counts; when neither has
it, the command says the entries expire on their own. A store that expires entries itself, as Redis does, leaves it out.

## Mail transports

A mail transport implements `MailTransport` and is a `MailDriverFactory`: it gets the `name` it was registered under, the
`container` and a `logger` of the `mail` channel, and returns the transport. `MAIL_DRIVER` selects it by name,
like the built-in `log`, `array`, `smtp`, `postmark` and `resend`. These five names are taken: a provider that brings a driver with one of them stops the start.

```ts title="src/MailgunServiceProvider.ts"
import type { MailDriverFactory } from '@marmeon/mail';

const mailgun: MailDriverFactory = ({ container }) => new MailgunTransport(container.make(MailgunConfig));

export class MailgunServiceProvider {
  static config = [MailgunConfig];
  static mailDrivers = { mailgun };
}
```

```sh title=".env"
MAIL_DRIVER=mailgun
```

`send()` resolves with `{ messageId }`, the id the provider gave the mail, or `{ messageId: undefined }` when it gave none.
`mailer.send()` hands it on as the `messageId` of the sent mail; it is what a delivery report from the provider refers to:

```ts
import { MailDeliveryError, type MailMessage, type MailReceipt, type MailSendOptions, type MailTransport } from '@marmeon/mail';

class MailgunTransport implements MailTransport {
  async send(message: MailMessage, options?: MailSendOptions): Promise<MailReceipt> {
    const reply = await this.#client.post('/messages', toMailgun(message), { signal: options?.signal });
    if (reply.status === 422) throw new MailDeliveryError('rejected', 'Mailgun rejected the mail.', { status: 422 });
    return { messageId: reply.body.id };
  }
}
```

`send()` gets an optional second parameter, `options`. `mailer.send()` passes an empty object, and a caller outside the framework may pass
none, so read it with `?.`. When a worker sends a queued mail, `options` holds two values:

- `signal` aborts when the job's time is over or the worker must stop. Pass it on to the request.
- `idempotencyKey` is the same for every attempt of one queued mail, also for `marmeon queue:retry` of a failed one. Pass it on when the provider takes one, so that a retry after a lost answer does not send the mail twice.

A transport may ignore both, and one that leaves the parameter out is valid too.

When the provider does not take a mail, throw a `MailDeliveryError(reason, message, { status?, providerCode?, retryAfterSeconds? })`
instead of an error of your own. The `reason` tells the queue what to do:

- `refused`: you refused the mail before any request. The job fails at once.
- `rejected`: the provider refused the mail. The job fails at once.
- `unauthorized`: the credentials are wrong. The job fails at once.
- `throttled` and `unavailable`: the job waits `retryAfterSeconds` when your error sets it, or the job's own backoff for that try (10, 60, then 300 seconds), whichever is longer, rounded up and at most an hour. Each wait uses one of the five tries, and the last try fails the job with your error.
- `throttled` and `unavailable` without `retryAfterSeconds`, a `retryAfterSeconds` that is not a finite number of at least 0, and any other error: the job tries again with its usual backoff.

Keep the provider's response text, your credentials and any cause out of the message: the error takes no `cause`, and the response can echo addresses and content.
On the `sync` queue connection, no job runs a second time, so a `throttled` or `unavailable` mail with `retryAfterSeconds` reaches the caller of `mailer.queue()` as a `QueueError`, not as your `MailDeliveryError`.

The transport is built at the start when `MAIL_DRIVER` selects it, so a factory that throws, or returns something without a
`send()`, stops the start. A `MAIL_DRIVER` nobody brought stops it too, with the names there are. A transport may have a `close()`: the framework calls it at
shutdown, to close connections it holds. Mails that are queued reach the
same transport in the worker.

A transport a package brings is responsible for its own route to the provider. The framework's `MAIL_SECURE` and `MAIL_REQUIRE_TLS`
apply to `smtp` only: a transport of your own sends over TLS, checks the certificate of the provider and keeps its credentials out
of the messages it throws and logs. Read your own settings from a configuration of your own, listed in `static config`.

## Fetch transports

A fetch transport sends one outgoing request for `HttpClient` and implements `FetchTransport`. It is a `FetchDriverFactory`: it gets the
`name` it was registered under, the `container` and a `logger` of the `fetch` channel, and returns the transport.
`FETCH_DRIVER` selects it by name, like the built-in `direct`:

```ts title="src/EgressServiceProvider.ts"
import type { FetchDriverFactory } from '@marmeon/fetch';
import { EgressConfig } from './EgressConfig.ts';
import { EgressTransport } from './EgressTransport.ts';

const egress: FetchDriverFactory = ({ container }) => new EgressTransport(container.make(EgressConfig));

export class EgressServiceProvider {
  static config = [EgressConfig];
  static fetchDrivers = { egress };
}
```

```sh title=".env"
FETCH_DRIVER=egress
```

`send(request, context)` resolves with `{ status, headers, body }`: the status, the `Headers` and the body as a stream of bytes, as
the server sent them. It follows no redirect. The `context` holds `isPublic(address)`, the `timeouts` for connecting and for the
response headers, and the `signal` that ends the request at any stage, the reading of the body included. A transport throws a `FetchError` and nothing else, also for the body stream.

A transport resolves the host and connects itself, and it refuses an address for which `context.isPublic` answers `false`.
The `direct` transport checks every address a name resolves to and connects only to a checked one. A transport that hands the connection to an egress
proxy hands that check to the proxy, and has to say so in its own documentation.

The client still decides what no transport should: it refuses a host written as an IP address that is not public, a scheme other than `http` and `https`, credentials in
the address and a redirect from `https` to `http`, at every hop of a redirect, and it follows redirects itself, so every hop is a new `send()`.
`FETCH_ALLOWED_ADDRESSES` lists address ranges that may be reached although they are not public, comma-separated, as CIDR ranges
without host names: `FETCH_ALLOWED_ADDRESSES=10.20.0.0/16,fd00::/8`. An entry that is not a range stops the start.

The transport is built at the start, so a factory that throws, or returns something without a `send()`, stops the start. A
`FETCH_DRIVER` nobody brought stops it too, with the names there are. A transport may have a `close()`: the framework calls it at shutdown.

## Chat drivers

A chat driver formats one message for the webhook of a chat provider. It is a `ChatDriverFactory`: it gets the `name` it was registered
under, the `container` and a `logger` of the `chat` channel, and returns an object with `hosts`, `paths` and `render`.
`CHAT_DRIVER` selects it for the named destinations of `CHAT_WEBHOOKS`, and a destination of its own selects it with
`{ url, driver: 'mattermost' }`. The built-in drivers are `slack`, `discord` and `teams`; the [chat notifications](chat-notifications.md) page covers them and the messages. `log`, the default, is not a driver but a sink:
it sends nothing and writes where a message would go to the log.

```ts title="src/MattermostServiceProvider.ts"
import type { ChatDriverFactory } from '@marmeon/chat-notifications';

const mattermost: ChatDriverFactory = () => ({
  hosts: ['chat.example.com'],
  paths: ['/hooks/'],
  render: (content) => ({ json: { text: content.text } }),
});

export class MattermostServiceProvider {
  static chatDrivers = { mattermost };
}
```

```sh title=".env"
CHAT_DRIVER=mattermost
CHAT_WEBHOOKS=ops=https://chat.example.com/hooks/abc123
```

A driver declares where its webhooks live, and the framework enforces it. `hosts` lists exact host names (`chat.example.com`) or every
subdomain of one (`*.example.com`, never the bare name). `paths` lists the path prefixes of the addresses (`/hooks/`). The framework
checks every address against both before every request, also in the worker that posts a queued message, so a driver cannot forget
the check. It refuses an address that is not https, that carries credentials or a port other than 443, or that is an IP address. The
request goes through the `HttpClient` of [`@marmeon/fetch`](http-client.md), which refuses addresses that are not public and follows
no redirect.

`render(content, raw)` returns `{ json, search? }`. `content` is the neutral message, already cleaned and cut: `title`, `text`,
`fields` and `links`. `raw` is what the message holds under the name of your driver, or `undefined`. Its shape is not checked (it is JSON of a
bounded size), so a driver validates it and throws a `ChatError` for a shape it refuses. `json` must be JSON, without functions or
class instances, with at most 20 000 values, 128 KB as JSON and 64 levels of nesting; more is a `ChatError` on `send()` and a refusal
at `queue()`. `search`
adds query parameters to the address.

`render` runs once for a message you send now, and the framework posts exactly what that call returned. A queued message is
rendered once where you queue it, to check it, and once by the worker on each attempt, which posts what that attempt rendered.
Under `CHAT_DRIVER=log` the framework logs the message instead of posting it.

A message can carry a format of its own for your driver. Declare it as a type alias of JSON values (an interface does not
compile) and merge it into `ChatRawFormats`:

```ts title="src/chat.d.ts"
export type MattermostRaw = { readonly attachments: readonly { readonly text: string }[] };

declare module '@marmeon/chat-notifications' {
  interface ChatRawFormats {
    readonly mattermost: MattermostRaw;
  }
}
```

A message whose `raw` has a key that names no driver is refused when you call `send()` or `queue()`. So is a raw format that the
driver of the destination refuses.

The start stops with [`S10`](errors.md#server-error-codes) when the `FetchServiceProvider` is missing, when `CHAT_DRIVER` names a driver
nobody brought, when an entry of `CHAT_WEBHOOKS` is not `name=address` or repeats a name, when the driver it
selects is built wrongly (it has no `render()`, an empty `hosts` or `paths`, or a host or prefix the check refuses, such as an IP
address, a port or a bare `*`), or when an entry of `CHAT_WEBHOOKS` is an address that driver does not accept (`log` has no list to check against). A driver that no
`CHAT_DRIVER` selects is built when a destination first names it, and fails there.

## Search drivers

A search driver keeps the indexes of [search](full-text-search.md) and runs the searches. It is a `SearchDriverFactory`: it gets the
`name` it was registered under, the `container` and a `logger` of the `search` channel, and returns a `SearchDriver`.
`SEARCH_DRIVER` selects it. The built-in drivers are `database` and `meilisearch`.

```ts title="src/TypesenseServiceProvider.ts"
import type { SearchDriverFactory } from '@marmeon/search';

const typesense: SearchDriverFactory = ({ container }) => new TypesenseSearchDriver(container.make(TypesenseConfig));

export class TypesenseServiceProvider {
  static config = [TypesenseConfig];
  static searchDrivers = { typesense };
}
```

```sh title=".env"
SEARCH_DRIVER=typesense
```

A driver declares in `writes` how search brings changes to it:

| `writes` | What search does |
| --- | --- |
| `'transaction'` | Calls `upsert()` and `delete()` inside the caller's database transaction, or inside a transaction of its own per batch. The driver writes through the app's database, so a rollback takes its writes back. On Postgres, inside a transaction at REPEATABLE READ or SERIALIZABLE, search calls them after the commit instead, in a transaction of its own ([Postgres](full-text-search.md#postgres)). On Postgres, search first takes transaction-scoped advisory locks on the slots of its documents (see [Postgres](full-text-search.md#postgres)), so two writes of one document never interleave. On MySQL only a rebuild batch locks its rows, so `index()` and `remove()` there can interleave two writes of one document; see [Rebuilding and flushing](full-text-search.md#rebuilding-and-flushing). |
| `'queue'` | Queues the job `marmeon.search.sync` with the index name and the keys. The job reads the rows when it runs and calls `upsert()` and `delete()`. The app needs `@marmeon/queue`, or the start stops with [Q9](errors.md#server-error-codes). |
| `'after-commit'` | `index()` reads the documents at the call; both it and `remove()` call `upsert()` and `delete()` once the transaction has committed, never after a rollback. After a write of `index()` or `remove()` it reads the rows again and writes once more while they changed, up to three writes; a row that changes after each of them makes the call throw, after a delete of the documents the last read found gone, refused or changed; a read again that fails deletes the documents of that write first, and a write that fails deletes the documents the rows no longer vouch for; `remove()` writes its delete first. The read follows the write, so `upsert()` and `delete()` resolve only once the write is applied, and a driver whose writes can still overtake each other keeps the order itself. |

Search checks what it hands to the driver, and what the driver hands back:

- `upsert(index, documents)` gets at most 500 documents. Each holds only declared fields and filters, a canonical locale or `null`,
  texts without NUL and without the two characters that mark matches, and filter strings without NUL.
- `delete(index, keys)` gets at most 500 keys.
- `query(request)` gets at least one token, and the tokens hold no syntax. `term` is the text the user typed, normalized and cut,
  but with its web-search syntax: bind it as a parameter and never put it into a query string. The filters are declared by every
  index of the search, each with a value or a non-empty list of values. `offset` is a whole multiple of `limit`, and `offset` plus `limit` is at most 1000.
- A hit carries a valid key and a finite score.
- An outage or a missing index comes back from `query()` as an `err` with the `kind` `unavailable` or `missing-index`, never as a
  throw. Its `message` names no secret.

A driver returns each key with the type `upsert()` got it. Search throws a `TypeError` for a hit whose key is no valid key or whose
score is no finite number, and for a failure of another kind. `flush(index)` removes every
document of an index. `index` is the `IndexInfo` of the index: its name, its key column, its fields with their weights and its
filters.

A driver must have `writes`, `upsert`, `delete`, `query` and `flush`. The start builds the selected driver and stops with
[Q9](errors.md#server-error-codes) when one of them is missing, when `writes` is not one of the three values, or when an optional
member is set but is no method. The optional members:

| Member | Without it |
| --- | --- |
| `boot(app)` | Nothing is checked at the start. With it, the start runs it once after the driver was built, and a check that throws stops the start. |
| `prepare(index, target?)` | A rebuild prepares nothing. With it, a rebuild creates the index, or the target it fills, and applies its settings. |
| `swap(index, target)` | A rebuild writes into the index itself and removes no document of a deleted row: only the built-in `database` driver is swept. With it, a rebuild fills a separate target and swaps it in at the end. While a rebuild runs, the job `marmeon.search.sync` writes to that target too, so a driver with `swap()` must write through the queue: with any other `writes`, the start stops with [Q9](errors.md#server-error-codes). The job writes to the target first and to the index second, so a swap between the two loses nothing. When the write to the target fails, the job still writes the index until it holds the newest state, and then the attempt fails and tries again. The job reads the table `search_rebuilds`, and `/up/ready` stays red until the [migration of the package](full-text-search.md#rebuilding-and-flushing) has run. |
| `discard(index, target)` | A rebuild or `search:flush` empties the target of a run that cannot go on with `flush()`, and the target stays behind. A `flush()` that throws there does not stop them, since that target never goes live again, but the target may then still hold documents: they print its name, so you can delete it by hand. With it, they delete that target. |
| `inspect(indexes, { signal })` | `marmeon check` reports nothing for search. With it, the check [`search-indexes`](check.md#the-app-checks) reports every `SearchProblem` it returns as an error with [Q9](errors.md#server-error-codes): its `index`, when set, starts the message, and its `fix` is shown as the command that fixes it. Name no secret in either. `signal` aborts when the check runs out of time: send nothing more after that. |
| `close()` | Nothing is released at the shutdown. With it, the shutdown calls it once. |
