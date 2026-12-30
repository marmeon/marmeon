# Fakes

## Introduction

A test should not send mail, fill a real queue or write to S3. `createTestApp()` replaces those services with fakes: each one
records what the app asked of it, checks it as the real service would, and lets the test assert on it. The fakes are in place by
default, as soon as the app has the package:

| Fake | Replaces | Keep the real service with |
| --- | --- | --- |
| `app.mail` | The `Mailer`. Records mails instead of sending them. | `mail: 'real'` |
| `app.queue` | The `Queue`. Records jobs, and `work()` runs them. | `queue: 'real'` |
| `app.notifications` | `Notifications`. Records notifications, and `deliver()` delivers them. | `notifications: 'real'` |
| `app.chat` | The `ChatNotifier`. Records chat messages instead of posting them. | `chat: 'real'` |
| `app.search` | The search driver. Keeps every index in memory and records every write. Off by default with `SEARCH_DRIVER=database`. | `search: 'real'` |
| `app.http` | The `HttpClient`. Answers outgoing requests from replies you register, and refuses private addresses as the real client does. | `http: 'real'` |
| `app.storage` | `Storage`. Every disk lives in memory. | `storage: 'real'` |
| `app.events` | Nothing. Records every event; listeners still run unless you hold them back. | `events: 'real'`, the default |
| `app.broadcast` | Nothing. Records every live hint, which still reaches the streams. Needs `@marmeon/live`. | no option; in place as long as you do not bind your own `Broadcaster` or `BroadcastTester` |
| `app.schedule` | Nothing. Runs the schedule on the test's clock. Needs `@marmeon/scheduler`. | always in place |

`fakeOAuth(app)` for [social login](#social-login) is a function, not an `app.*` getter.

A getter whose package the app lacks, whose fake the test turned off, or whose binding the test replaced or removed, says so:

```text
app.queue needs @marmeon/queue in the app (and not createTestApp(…, { queue: 'real' })).
```

A replaced binding is a service that your `override` (or your own code on `app.container`) binds where a fake stands, such as `c.instance(Mailer, own)` for `app.mail`. The fake then records nothing. Its getter throws instead of answering for it: `app.mail has no fake: the test bound its own Mailer.` Assert on your own stand-in, or drop the replacement and use the fake. `app.events` stands where `EventDispatcher` and `EventFake` are bound, and `app.broadcast` where `Broadcaster` and `BroadcastTester` are; they say `records nothing:` in place of `has no fake:`. A binding removed with `unbind()` says `app.mail has no fake: Mailer is no longer bound (the test unbound it).` This holds for every getter except three: the providers of `HttpClient`, `SearchDriver` and `Storage` resolve them while they boot, so an app without one of them does not start (K1) and there is no getter to read.

A test reaches the fakes through `app`. The classes behind the mail, queue, notifications, chat, search, storage, HTTP client and schedule fakes (`MailFake`,
`QueueFake`, `NotificationFake`, `ChatFake`, `SearchFake`, `StorageFake`, `HttpClientFake`, `ScheduleTester`) are in the `/testing` subpath of their package, for the one who types a
variable with them: `import type { QueueFake } from '@marmeon/queue/testing'`. `@marmeon/queue/testing` also exports a value, `fakeJobContext()`, for [a job's unit test](#testing-a-job-on-its-own). The same holds for `BroadcastTester` and `LiveStreamReader` (`@marmeon/live/testing`) and for `DevtoolsTester` (`import type { DevtoolsTester } from '@marmeon/devtools/testing'`). A `*Tester` drives or reads the real
service: `ScheduleTester`, `BroadcastTester` and `DevtoolsTester`. `createTestApp()` makes every fake: a test does not construct
`MailFake` itself, its constructor is not part of the API.

The devtools record into memory with `devtools: true`, as the [devtools](devtools.md#testing) page shows, and the clock is the
subject of the [time](time.md) page.

## Mail

To test the app without a mailer, remove its binding with `override: (c) => c.unbind(Mailer)`. A class that injects the `Mailer` then fails with K1 when it is built, the notifications have no mail channel, and `app.mail` says the `Mailer` is no longer bound. The [testing](testing.md#replacing-services) page has an example.

The mail fake composes every mail as the real mailer does, so a broken template, a relative link or an invalid address fails the
test. It keeps mails sent at once, with `mailer.send()`, apart from queued ones, with `mailer.queue()`:

```ts title="modules/auth/verification-mail.test.ts"
import { createTestApp } from '@marmeon/testing';
import { expect, it } from 'vitest';
import application from '../../bootstrap/app.ts';
import { VerifyEmailMail } from './mail/VerifyEmailMail.ts';

it('mails the new account its verification link', async () => {
  const app = await createTestApp(application, { database: 'refresh' });
  await app.post('/register', {
    form: { name: 'Katherine Johnson', email: 'kj@example.com', password: 'orbital mechanics', password_confirmation: 'orbital mechanics' },
  });
  app.mail.assertNothingQueued();

  await app.queue.work();
  app.mail.assertQueued(VerifyEmailMail, (_mail, message) => message.to[0]!.address === 'kj@example.com');
  const [queued] = app.mail.queued(VerifyEmailMail);
  expect(queued!.message.text).toContain('/email/verify/');
});
```

The registration only queues a listener, so no mail exists until `work()` runs it. Each recorded mail comes with the mailable,
its composed message and, for a queued one, its queue options:

| Assertion | Passes when |
| --- | --- |
| `assertSent(Mail, filter)` | A mail of that class was sent, matching `filter(mail, message)` when given. |
| `assertSentCount(Mail, n)` | Exactly `n` of that class were sent. |
| `assertNotSent(Mail, filter)`, `assertNothingSent()` | None of that class, or no mail at all, was sent. |
| `assertQueued(Mail, filter)` | A mail of that class was queued, matching `filter(mail, message, options)` when given. |
| `assertQueuedCount(Mail, n)` | Exactly `n` of that class were queued. |
| `assertNotQueued(Mail, filter)`, `assertNothingQueued()` | None of that class, or no mail at all, was queued. |

`sent(Mail, filter)` and `queued(Mail, filter)` return the records themselves. `assertSent()` on a mail that was queued fails, and
its message says the mail was queued. The fake does not put queued mails on the queue: with `mail: 'real'` they go through the
queue and its `marmeon.mail` job like in production. The fake refuses a `delay` the way the real queue does: one that is not a span of time, is negative or is above 2,147,483,647 seconds. `queue()` throws. The [mail](mail.md) page covers writing mails.

The fake dispatches no `MailSent`: no transport takes its mails. A listener of that event is tested with `mail: 'real'` and `MAIL_DRIVER=array`, or
by building the event with `new MailSent({ … })` ([mail](mail.md#knowing-when-a-mail-went-out)).

`send()` resolves with a made-up message id (`<fake-1@marmeon.test>`), different for every mail. `failNext(error, times)` makes
the next send fail, to test what the app does when the provider is down: `app.mail.failNext(new Error('smtp down'))` fails the
next `send()` with that error, shows the failure on the `mail.send` channel, and records nothing for it. Without an error it
fails with `The fake mailer failed this send.`; `times` fails that many sends in a row, then sends work again.

`failNext()` reaches `send()` only: the fake takes a queued mail without delivering it. An outage on the way through the queue,
the retries and the failed jobs, is tested with `mail: 'real'` and `queue: 'real'` and a `MailTransport` of the test's own that
throws, bound with `override: (c) => c.instance(MailTransport, transport)`. The tests of the web app's
`modules/auth/queued-mails.test.ts` show the pattern.

## Outgoing requests

The fake of `@marmeon/fetch` opens no connection. You tell it what a server answers, and it records what the app sent:

```ts title="modules/hooks/ping.test.ts"
import { createTestApp } from '@marmeon/testing';
import { expect, it } from 'vitest';
import application from '../../bootstrap/app.ts';
import { UserFactory } from '#modules/auth';

it('pings the address of the hook, and refuses the metadata address with no reply called', async () => {
  const app = await createTestApp(application, { database: 'refresh' });
  const editor = await app.factory(UserFactory).create();
  app.http.respond(/.*/, () => new Response('ok'));
  await app.actingAs(editor).post('/hooks/ping', { json: { url: 'https://hooks.example.com/in' } }).assertOk();
  const [request] = app.http.requests;
  expect(await request!.clone().json()).toEqual({ ping: true });

  await app.actingAs(editor).post('/hooks/ping', { json: { url: 'http://169.254.169.254/latest/meta-data' }, headers: { accept: 'application/json' } }).assertUnprocessable();
  app.http.assertSentCount(1);
});
```

A request nobody answered throws `FetchError('network')` that names the request (`no fake response for GET https://… — add
app.http.respond(…)`), so a test never reaches the network. The fake judges the address before it looks for a reply, with the rules and
the `FETCH_ALLOWED_ADDRESSES` of the real client: an IP address, `localhost` and a host mapped with `dns()` are refused when they are not
public, and a host nobody mapped counts as public. A redirect is followed as in production, and each hop is judged and answered on its own.

| Method | Effect |
| --- | --- |
| `respond(match, reply)` | Answers the requests `match` matches: an address as text (written as `fetch` writes it), a pattern for it or a function of the `Request`. `reply` is a `Response`, read once and copied for every request (its body must end, and your own `Response` stays unread), or a function that returns a new one or a promise of one: a body that streams belongs in the function, `(request) => new Response(stream, …)`. The latest reply that matches wins. |
| `dns(host, addresses)` | Makes `host` stand for `addresses`, as the resolver would; an empty list means the host does not resolve (`network`). |
| `failNext(reason, times)` | Fails the next requests that pass the address policy with a `FetchError` of `reason` (default `network`, `times` default 1). |
| `requests` | The requests that passed the address policy, in order, each with its body: `await request.clone().text()`. A refused request is not among them. |
| `assertSent(match)`, `assertSentCount(n)`, `assertNothingSent()` | Pass when a request matches, exactly `n` were sent, or none was. |

A text that is no address in `respond()` or `assertSent()`, a `dns()` key that is not a bare host name or IP address (a port, user, path, query or fragment is refused), and a `failNext()` with another reason or
a `times` that is not a whole number of 1 or more throw a `TypeError`. The [HTTP client](http-client.md#testing) page shows the client.

## Queue

The queue fake checks a dispatch as the real queue does, against the job's schema and the transaction around it, and records it
instead of queuing it. `app.queue.work()` then runs the jobs for real, in the test's process:

```ts title="modules/auth/password-reset.test.ts"
import { createTestApp } from '@marmeon/testing';
import { expect, it } from 'vitest';
import application from '../../bootstrap/app.ts';
import { UserFactory } from './factories/UserFactory.ts';
import { SendPasswordResetLinkJob } from './jobs/SendPasswordResetLinkJob.ts';
import { ResetPasswordMail } from './mail/ResetPasswordMail.ts';

it('queues a job for every address, and mails only the known one', async () => {
  const app = await createTestApp(application, { database: 'refresh' });
  const ada = await app.factory(UserFactory).create();
  await app.post('/forgot-password', { form: { email: ada.email } });
  await app.post('/forgot-password', { form: { email: 'nobody@example.com' } });

  app.queue.assertDispatchedTimes(SendPasswordResetLinkJob, 2);
  app.queue.assertDispatched(SendPasswordResetLinkJob, { email: ada.email });

  expect(await app.queue.work()).toMatchObject({ failed: 0 });
  app.mail.assertQueuedCount(ResetPasswordMail, 1);
});
```

`work()` runs every job that is due, with the container's injection, a scope per attempt, retries, chains, job middleware and job
events, and jobs that jobs dispatch. It resolves with what it did: `processed`, `failed`, `released`, and the `reason` it stopped.
`work({ queues: ['mail'], maxJobs: 1 })` runs only some queues, or only so many jobs. A job dispatched with a `delay`, or released
with a backoff, waits until the test's clock reaches it: `app.travel({ minutes: 5 })`, then `work()` again. Inside `connections.transaction()`,
a dispatch is recorded with the commit, and a rollback records nothing. That holds for `queue.using(trx)` of that transaction too. Only a transaction nothing reports on is different (one your code began itself with Kysely, one of a second connection, or a handle derived from the `trx` of `connections.transaction()` such as `trx.withSchema()`, see [queues](queues.md#inside-a-transaction)): nothing reports its end, so the fake records the job, batch or flow at once and keeps it after a rollback, unlike the real queue, whose row goes with the rollback. Test a rollback through `connections.transaction()`. `queue.using(trx)` on a connection other than `sync` whose driver [cannot write into a transaction](drivers.md#queue-drivers-and-failed-job-stores) throws the same `QueueError` as on the real queue, whether you dispatch, call `size()`, `findBatch()` or read a `result()` through it. `using()` with something that is no transaction (the connection itself included) throws the real queue's `QueueError` too.

| Assertion | Passes when |
| --- | --- |
| `assertDispatched(Job, match, { unique, queue, connection, delay })` | The job was dispatched, matching a part of the payload or a function when given, with that unique key, on that queue and connection and with that delay when given. |
| `assertDispatchedTimes(Job, n, match, { queue, connection, delay })` | It was dispatched exactly `n` times. |
| `assertNotDispatched(Job, match, { queue, connection, delay })`, `assertNothingDispatched()` | It was not dispatched, or nothing was, and no batch or flow queued it either (see below). |
| `assertChained([JobA, [JobB, payload]])` | A chain of exactly these jobs was dispatched, in this order. |
| `assertListenerQueued(Listener, match)` | A [queued listener](events.md#queued-listeners) was queued; `match` is a part of its checked payload, or a function over it. |
| `assertListenerNotQueued(Listener, match)` | It was not. |
| `assertBatched(match)` | A [batch](queues.md#batches) was dispatched; `match` is a function over the batch (see below) and narrows it when given. |
| `assertBatchCount(n)`, `assertNothingBatched()` | Exactly `n` batches were dispatched, or none. |
| `assertFlowDispatched(Parent, match)` | A [flow](queues.md#flows) whose parent is `Parent` was dispatched, a [nested one](queues.md#nested-flows) included; `match` is a function over the flow and narrows it when given. |

The options narrow the dispatches that count, next to the payload: `app.queue.assertDispatched(SendWelcomeMailJob, undefined, { queue: 'mail', delay: { minutes: 5 } })`.
`delay` is seconds or a duration, compared as seconds. An invalid one throws what a dispatch with it throws, a `QueueError` when it is out of range and a `TypeError` for NaN or a value that is no number, so a typo is never a quiet mismatch. A connection that is not configured throws a `QueueSetupError`, and a key the options do not know (`dealy`) throws a `TypeError`: neither passes quietly.
A dispatch counts on the connection and queue it went to, and the fake stores it under that queue. One that names no connection goes to its job class's `static connection` (for a `bulk()` or chain, the one its jobs share), else to your configured default connection. One that names no queue goes to its job class's `static queue`, else to the queue your config sets for its connection (`QUEUE_DATABASE_QUEUE`, `QUEUE_REDIS_QUEUE`, `default` for `sync`, and `default` for a connection a package brings, whose queue only its driver knows). So the assertions, `size()`, `pending()` and `work({ queues })` see the same queue: `{ connection: 'database' }` matches a plain dispatch when `database` is the default, and `{ queue: 'default' }` matches it only while the connection's queue is `default`. When `assertDispatched` or `assertDispatchedTimes` fails, it names the queue, connection or delay the dispatches of the job had instead.

`dispatched(Job, match)` returns the dispatches themselves, with their payload, id, queue and connection (the values the dispatch got: the option, else the job class's `static queue` or `static connection`, else `undefined`; a chain takes the queue of its first job, and the jobs of a `bulk()` or chain share the connection one of them names), `delaySeconds`, `priority` (0 when none), `inTransaction`, unique key (`unique.key`, `unique.forSeconds`, `unique.until`) and the `chain` of jobs after it. `inTransaction` is `true` for a job dispatched inside `connections.transaction()` or through `queue.using(trx)`. Both are recorded with the commit, so a job whose transaction rolls back is never recorded; only a transaction nothing reports on records at once (see above). `pending()` lists
the jobs still waiting, `failed()` the jobs `work()` recorded as failed, and `size(queue)` counts a queue. A unique job takes its
lock in the app's cache as on a real queue, so a second dispatch with the same key is not recorded until `work()` ran the first. With `uniqueUntil: 'expiry'` (`unique.until` is `'expiry'`), `work()` does not free the key: a rollback around the dispatch or the end of `uniqueFor` (`app.travel()`) does.
After `work()`, `app.queue.result(Job, id)` reads what a job with a [`static result`](queues.md#job-results) returned, the way the real queue does, from the fake's memory for any configured connection, `sync` included. A connection that is not configured throws the same `QueueError`. `wait` and `signal` work as there.
`app.queue.batch()` and `app.queue.flow()` queue into the fake's memory for any configured connection, `sync` included: the fake records them and runs nothing until `work()`, where the real `sync` connection would have run them at the dispatch. A job, `bulk()` or chain on the `sync` connection is recorded too and runs in `work()`, where the real `sync` connection runs it at the dispatch, or at the commit inside a transaction. A `sync` batch or flow for a transaction you began yourself is refused as on the real queue. `app.queue.findBatch()` and `app.queue.cancelBatch()` work on that memory for any configured connection but `sync`, which keeps no batches, as in the real queue (`findBatch()` resolves `undefined`, `cancelBatch()` resolves `false`). `work()` runs the batch and counts it with the rules of [batches](queues.md#batches); a job that runs in `work()` can call `job.batch.add()`. `app.queue.flow()` queues a [flow](queues.md#flows) the same way: `work()` runs the children and then the parent, which reads `job.children()` and `job.childResults()`, and a cancelled flow fails its parent without running it. `app.queue.flowNode()` and the `flows` option work in the fake with the same limits, and `work()` runs the [nested flows](queues.md#nested-flows) with the rules of the real queue.
The jobs of a batch and the parent and children of a flow are not in `dispatched()`, and `assertDispatched()` does not see them. Read them through `batches()` and `flows()`, oldest first. A batch is `{ id, name, jobs, allowFailures, then, catch, finally, connection, queue }`; `jobs` and the `then`, `catch` and `finally` jobs (`undefined` when not given) are dispatched jobs like those of `dispatched()`, with `payload`, `id`, `queue`, `delaySeconds` and `priority`. A flow is `{ id, name, parent, children, flows, onChildFailure, connection, queue }`: `children` holds the children given as jobs, and `flows` the flows nested in it, each with the same fields. `flows()` lists only the outer flows, while `assertFlowDispatched()` also finds a nested one. A batch or flow dispatched inside `connections.transaction()` is listed with the commit, and one that rolls back never is.

A positive assertion means a single dispatch, so `dispatched()`, `assertDispatched()` and `assertDispatchedTimes(Job, n)` with `n` from 1 do not count a job that a batch or flow queued. A negative one means that none of it was queued in any way: `assertNothingDispatched()`, `assertNotDispatched()` and `assertDispatchedTimes(Job, 0)` also search the jobs of every batch and flow, `then`, `catch` and `finally`, parents, children and nested flows, and a failure says how the job was queued, for example `queued as a member of batch 0b9a…` or `queued as the parent of flow 7c1e…`. The payload part, the match function and the `queue`, `connection` and `delay` options apply to those jobs as to dispatched ones. Assert a batch or flow itself with `assertBatched()` and `assertFlowDispatched()`.

```ts title="modules/imports/import.test.ts"
import { createTestApp } from '@marmeon/testing';
import { expect, it } from 'vitest';
import application from '../../bootstrap/app.ts';
import { ImportChunkJob } from './jobs/ImportChunkJob.ts';
import { PublishReportJob } from './jobs/PublishReportJob.ts';

it('imports a file in a batch of chunks and publishes a report at the end', async () => {
  const app = await createTestApp(application);
  await app.post('/imports', { form: { file: 'users.csv' } });

  app.queue.assertBatchCount(1);
  app.queue.assertBatched((batch) => batch.name === 'users.csv' && batch.then?.job === PublishReportJob);
  const [batch] = app.queue.batches();
  expect(batch!.jobs).toContainEqual(expect.objectContaining({ job: ImportChunkJob, payload: { chunk: 2 } }));
});
```

A flow is asserted by its parent, and its children are read from the record:

```ts title="modules/reports/report.test.ts"
import { createTestApp } from '@marmeon/testing';
import { expect, it } from 'vitest';
import application from '../../bootstrap/app.ts';
import { PublishReportJob } from './jobs/PublishReportJob.ts';

it('publishes the report once its three charts are drawn', async () => {
  const app = await createTestApp(application);
  await app.post('/reports', { form: { month: '2031-01' } });

  app.queue.assertFlowDispatched(PublishReportJob, (flow) => flow.children.length === 3);
  expect(app.queue.flows()[0]!.parent.payload).toEqual({ month: '2031-01' });
});
```

When `assertBatched()`, `assertBatchCount()`, `assertNothingBatched()` or `assertFlowDispatched()` fails, it names what was batched (each batch with its name and jobs), or the parents of the flows that were dispatched, instead. `work()` runs the batches and flows the fake recorded, so a test can assert the dispatch first and then the outcome.

The [queues](queues.md) page covers jobs. The fake refuses a `priority` other than 0 exactly as your configured connection does: a connection whose driver does not order by priority throws the same `QueueError`, and nothing is recorded. A connection your app does not configure, named by an option or by a job class's `static connection`, throws the `QueueError` the real queue throws.

### Testing a job on its own

A unit test needs no app and no worker: build the job, call `handle(payload, job)` and give it `fakeJobContext()` from `@marmeon/queue/testing`. The context records what the job asks for, and asserts on it:

```ts title="modules/auth/send-welcome-mail-job.test.ts"
import { fakeJobContext } from '@marmeon/queue/testing';
import { it } from 'vitest';
import { SendWelcomeMailJob } from './jobs/SendWelcomeMailJob.ts';

it('discards itself when the account is gone', async () => {
  const users = { find: async () => undefined };
  const job = new SendWelcomeMailJob(users as never, {} as never, {} as never, {} as never);
  const context = fakeJobContext();

  await job.handle({ userId: 7 }, context);

  context.assertDiscarded();
});
```

`fakeJobContext({ id, name, attempt, tries, queue, connection, batch, children, results })` takes every one of these fields as an option; `attempt` and `tries` are whole numbers from 1, and a key it does not know throws a `TypeError`. Without them `id` is a new UUID, `name` is `test.job`, `attempt` and `tries` are 1, `queue` is `default` and `connection` is `fake`, `job.batch` is `undefined`, and `children()` and `childResults()` resolve `[]`.

A job in a batch or a flow gets its batch, children and results through the options:

```ts title="modules/imports/import-chunk-job.test.ts"
import { fakeJobContext } from '@marmeon/queue/testing';
import { expect, it } from 'vitest';
import { ImportChunkJob } from './jobs/ImportChunkJob.ts';
import { PublishReportJob } from './jobs/PublishReportJob.ts';
import { ResizeImageJob } from '../media/jobs/ResizeImageJob.ts';

it('adds the next chunk to its batch', async () => {
  const context = fakeJobContext({ batch: { id: crypto.randomUUID(), totalJobs: 3, pendingJobs: 2 } });

  await new ImportChunkJob().handle({ chunk: 1 }, context);

  context.assertAdded(ImportChunkJob, 1);
  expect(await context.batch?.get()).toMatchObject({ totalJobs: 3, pendingJobs: 2 });
});

it('fails the report when a resized image failed, and lists the others', async () => {
  const context = fakeJobContext({
    children: [{ id: 'a', job: 'media.resize-image', status: 'processed' }, { id: 'b', job: 'media.resize-image', status: 'failed' }],
    results: [[ResizeImageJob, { url: '/a.png' }]],
  });

  await new PublishReportJob().handle({ reportId: 1 }, context);

  context.assertFailed('1 of 2 images failed');
  expect(await context.childResults(ResizeImageJob)).toEqual([{ url: '/a.png' }]);
});
```

`batch` takes the batch's `id` and any other field of a [`Batch`](queues.md#batches) you want to set, except `processedJobs`, `progress`, `finished` and `cancelled`: those follow from the others (`processedJobs` and `progress` from `totalJobs` and `pendingJobs`, `finished` from `finishedAt`, `cancelled` from `cancelledAt`), so giving one throws a `TypeError`, and so does a key that is no field of a batch, a missing `id` or a value of the wrong type. The counters you leave out are 0, except `failedJobs`, which counts `failedJobIds`; `kind` is `batch` and `allowFailures` is `false`. A snapshot that contradicts itself throws a `TypeError` as well: more pending jobs than `totalJobs`, more failed jobs than `pendingJobs` (a failed job counts as pending until a retry succeeds), or a `finishedAt` while `pendingJobs` is not `failedJobs`, since a real batch finishes only when the jobs left are the failed ones. `job.batch.get()` resolves a copy of that snapshot each time, which `add()` does not change, and `job.batch.cancelled()` resolves whether the snapshot has a `cancelledAt`. The fake always has its snapshot, so the batch is never gone for it: `cancelled()` does not answer `true` for a missing batch as the worker does.

`job.batch.add([[Job, payload]])` refuses, before it records anything and in this order: a call inside `connections.transaction()`; a list that is empty or holds something but `[Job, payload]` pairs; a job class that names another connection than the context's `connection`; a value that is no job class; a payload its schema rejects (a `JobPayloadError`); and a batch that is cancelled, finished or a flow. It resolves an id for each job it takes, and records them in `added` (`{ job, payload, id }`) for `assertAdded(Job, count)`. Some refusals of the real `add()` show only under `app.queue.work()`: a job class that no module registers, a call from a `then`, `catch` or `finally` job or from `failed()`, and a batch that is gone.

`children` is a list of `{ id, job, status }`, with text for `id` and `job` and a `status` of `processed`, `failed` or `pending`, and no other key; anything else throws a `TypeError`. `children()` resolves a fresh copy of it each time. `results` is a list of `[Job, value]` pairs: `childResults(Job)` resolves the values of that class in order, each read as a worker reads a stored result, through JSON and checked against the `static result` of its class. A value the schema rejects, that has no JSON (a BigInt, `undefined`) or that takes more than 64 KiB, as JSON or in the envelope a worker stores, throws a `JobResultError` (for an encrypted class the fake does not measure the ciphertext); for an encrypted class the message names no value. A class without a `static result` is refused with a `QueueError`.

| Member | Passes when, or does |
| --- | --- |
| `assertReleased(delay)` | The job released itself, after `delay` (seconds or a duration) when given. |
| `assertNotReleased()` | It did not. |
| `assertFailed(reason)` | The job failed itself, with a reason equal to the string, matching the pattern, or an error of that class when given. A reason that is an `Error` is compared by its message. |
| `assertNotFailed()` | It did not. |
| `assertDiscarded()` | The job discarded itself. |
| `assertAdded(Job, count)` | The job added `Job` to its batch with `job.batch.add()`, exactly `count` times when given. |
| `released`, `failed`, `discarded` | What the job asked for (`{ delaySeconds }`, `{ reason }`, `{ reason }`), or `undefined`. |
| `added` | The jobs `job.batch.add()` was asked to add, as `{ job, payload, id }`. |
| `timeOut()` | Aborts `signal` with a `JobTimeoutError`, as a worker does at the job's timeout. |

As with a worker, the first request wins: after `release()`, a `fail()` or `discard()` changes nothing. `release(delay)` refuses the delays a worker refuses: a `QueueError` when the delay is out of range, a `TypeError` for NaN or a value that is no number. `once(key, fn)` runs `fn` once per key in one context, and checks its key and `{ for }` as the real one does. A second call with the same key while the first `fn` still runs rejects with a `JobOnceBusyError`, as it does between two attempts. The markers live in the context, so no cache is needed. A failed assertion says what the job did instead.

## Notifications

The notification fake checks a send as the real service does: the notification is registered, a resolver knows the recipient's
type, and the data matches the schema. It records the send, and `deliver()` delivers what was recorded through the app's
channels:

```ts title="modules/notes/share-notification.test.ts"
import { Inbox } from '@marmeon/notifications';
import { createTestApp } from '@marmeon/testing';
import { expect, it } from 'vitest';
import application from '../../bootstrap/app.ts';
import { UserFactory } from '#modules/auth';
import { NoteFactory } from './factories/NoteFactory.ts';
import { NoteSharedNotification } from './notifications/NoteSharedNotification.ts';

it('notifies the person a note is shared with, once', async () => {
  const app = await createTestApp(application, { database: 'refresh' });
  const ada = await app.factory(UserFactory).create();
  const bob = await app.factory(UserFactory).create({ email: 'bob@example.com' });
  const note = await app.factory(NoteFactory).create({ user_id: ada.id });
  await app.actingAs(ada).post(`/notes/${note.id}/share`, { form: { email: 'bob@example.com' } }).assertRedirect();

  app.notifications.assertSentTimes({ type: 'user', id: bob.id }, NoteSharedNotification, 1);
  app.notifications.assertNotSent({ type: 'user', id: ada.id }, NoteSharedNotification);
  await app.notifications.deliver();
  expect(await app.make(Inbox).count({ type: 'user', id: bob.id })).toBe(1);
});
```

| Assertion | Passes when |
| --- | --- |
| `assertSent(recipient, Notification, match)` | It was sent to the recipient, matching a part of the data or a function when given. |
| `assertSentTimes(recipient, Notification, n)` | It was sent to the recipient exactly `n` times. |
| `assertNotSent(recipient, Notification, match)`, `assertNothingSent()` | It was not sent to the recipient, or nothing was. |

A recipient is `{ type, id }`. `sent(Notification, recipient, match)` returns the records. The fake records `send()` and
`sendNow()` alike. `deliver()` delivers each recorded notification once, oldest first, as a worker would: the database channel
writes its row and the mail channel queues its mail on the mail fake, and the [chat channel](#chat) records its message on `app.chat`. It resolves with each notification's id and outcome. Inside
a transaction a notification is recorded with the commit. A `send()` with a `delay` that the real queue refuses throws on the fake too: the same span rules as for a mail. With `notifications: 'real'`, `send()` queues a job, and
`app.queue.work()` delivers it. The [notifications](notifications.md) page covers notifications.

## Chat

The chat fake of `@marmeon/chat-notifications` checks a message as the real notifier does: a destination `CHAT_WEBHOOKS` does not
list, an address the driver refuses and a bad message fail the test. It then records the message and posts nothing. A test uses a
made-up address in the driver's shape, because nothing is posted. `queue()` needs the queue services of the app, like the real one, and a test app that has them
records the message without queueing a job. A notification that goes through the `chat` channel reaches the fake when `deliver()` delivers it:

```ts title="modules/orders/payment-alert.test.ts"
import { createTestApp } from '@marmeon/testing';
import { it } from 'vitest';
import application from '../../bootstrap/app.ts';
import { UserFactory } from '#modules/auth';
import { PaymentFailedNotification } from './notifications/PaymentFailedNotification.ts';

it('tells the ops channel about a declined payment', async () => {
  const app = await createTestApp(application, {
    database: 'refresh',
    env: { CHAT_DRIVER: 'slack', CHAT_WEBHOOKS: 'ops=https://hooks.slack.com/services/test-ops' },
  });
  const buyer = await app.factory(UserFactory).create();
  await app.notifications.send({ type: 'user', id: buyer.id }, PaymentFailedNotification, { order: 'o-1' });
  await app.notifications.deliver();

  app.chat.assertQueued({ to: 'ops', title: 'Payment failed' }).assertQueuedCount(1);
});
```

| Assertion | Passes when |
| --- | --- |
| `assertQueued(match)`, `assertQueuedCount(n)`, `assertNothingQueued()` | A message was queued that matches, exactly `n` were, or none was. |
| `assertSent(match)`, `assertSentCount(n)`, `assertNothingSent()` | The same for the messages `send()` posted. |

A match is an object with a `to`, a `title` or a `text`, or a function of the recorded message; without one, any message
matches. A destination is compared as it is sent, so `{ url, driver: undefined }` equals `{ url }`.

`queued` and `sent` return the records, each with `to`, `content`, `options` and `inTransaction`, which says whether the call was made
inside a transaction.

A message queued inside a transaction is recorded when the transaction commits, and never after a rollback.

`failNext(error, times)` makes the next `send()` calls throw, a `ChatDeliveryError` of the reason `unavailable` by default. It does not
touch `queue()`, because the failure of a queued message belongs to its job.

A `send()` whose `signal` has already aborted throws the `ChatDeliveryError` of the real notifier, records nothing and leaves a
`failNext()` for the next call.

A failed assertion names a destination by its name or host, never by its address.

With `chat: 'real'` the configured driver posts and `app.chat` throws. `app.http` answers the request the driver makes, and
`app.queue.work()` runs a queued message. The [chat notifications](chat-notifications.md#testing) page covers the package.

## Search

The search fake of `@marmeon/search` takes the place of the search driver. The real `Search` stays in front of it, so `index()`
reads the rows through `source()`, `includes()` and `toDocument()` run, and every input is checked as in production. The fake keeps
the documents in memory, records every write and answers searches from what it holds.

The `database` driver needs nothing but the test database, so a test app keeps it when the app selects `SEARCH_DRIVER=database`,
the default. Any other driver is replaced by the fake. `search: 'fake'` puts the fake in place on every driver, and
`search: 'real'` keeps the configured one:

```ts title="modules/pages/page-publishing.test.ts"
import { Search } from '@marmeon/search';
import { createTestApp } from '@marmeon/testing';
import { expect, it } from 'vitest';
import application from '../../bootstrap/app.ts';
import { PageFactory } from './factories/PageFactory.ts';
import { PageIndex } from './PageIndex.ts';
import { PagePublishing } from './PagePublishing.ts';

it('brings a published page into the search index', async () => {
  const app = await createTestApp(application, { database: 'refresh', search: 'fake' });
  const page = await app.factory(PageFactory).create({ published_at: null });

  await app.make(PagePublishing).publish(page.id);

  app.search.assertIndexed(PageIndex, page.id);
  const result = await app.make(Search).query({ in: PageIndex, term: page.title });
  expect(result.ok && result.value.data[0]?.key).toBe(page.id);
});
```

| Assertion | Passes when |
| --- | --- |
| `assertIndexed(Index, key)` | The index holds the document of `key` now. Given a function of the document instead of a key, it passes when the function returns `true` for one document. |
| `assertRemoved(Index, key)` | A removal of `key` was written, by `remove()`, by an `index()` whose row is gone or that `includes()` refused, or by a flush of the index, and the index does not hold `key` now. `remove()` writes back a row that still exists and that `includes()` keeps, as the queue job does, so delete the row first, or let `includes()` refuse it. |
| `assertNothingIndexed()` | No document was written to any index. Removals do not count, but a `remove()` of a row that still exists and that `includes()` keeps writes its document back, and that does. |

`documents(Index)` returns the documents an index holds, each with its `key`, `locale`, `fields` and `filters` as the driver got
them. `written` returns every write in order, each with its `method` (`upsert`, `delete` or `flush`), the `index`, the `keys` and,
for an `upsert`, the `documents`.

The fake writes after the commit, so a write inside a transaction that rolls back records nothing.

A search finds a document that holds every word of the term in its fields, compared without case and diacritics, so `hauser` finds
`Häuser`. With `prefix`, the last word also matches the start of a word. The score adds up the weights of the fields that matched,
4 for `highest` down to 1 for `low`, and the best hits come first. Filters, the locale and the cap of 1000 hits follow the rules of
[searching](full-text-search.md#searching), and the fake compares a filter value with its type, so `1` does not match `true`. An excerpt shows the best field that matched, with the matching words marked.

`failNext(kind, times)` makes the next searches return an `err`, of the kind `unavailable` by default or `missing-index`.

With `search: 'real'`, on the `database` driver without `search: 'fake'`, when your test binds a search driver of its own, and when the app lacks `@marmeon/search` or does not register its provider, `app.search` throws, and its message says which of these it is. Removing the search driver with `unbind()` stops the app from starting. The [search](full-text-search.md#testing) page covers the package.

## Storage

The storage fake turns every configured disk into a disk in memory, with the disk's name, visibility and URL. Every test starts
with empty disks, the app's routes serve the files, and temporary links are signed for real:

```ts title="modules/notes/export.test.ts"
import { createTestApp } from '@marmeon/testing';
import { it } from 'vitest';
import application from '../../bootstrap/app.ts';
import { UserFactory } from '#modules/auth';
import { NoteFactory } from './factories/NoteFactory.ts';

it('exports the notes as JSON to the private disk', async () => {
  const app = await createTestApp(application, { database: 'refresh' });
  const ada = await app.factory(UserFactory).create();
  await app.factory(NoteFactory).create({ user_id: ada.id, title: 'Groceries' });
  await app.actingAs(ada).post('/notes/download').assertRedirect();

  const disk = app.storage.disk('local');
  disk.assertCount(1, 'exports');
  disk.assertExists(`exports/notes-${ada.id}.json`, (bytes) => new TextDecoder().decode(bytes).includes('"Groceries"'));
  app.storage.disk('public').assertCount(0);
});
```

| Assertion | Passes when |
| --- | --- |
| `assertExists(key, contents)` | The file exists, with these contents when given: text, bytes, or a function of the bytes. |
| `assertMissing(key)` | The file does not exist. |
| `assertCount(n, directory)` | The disk, or the directory and everything under it, holds exactly `n` files. |

`files()` lists every key on a disk. A disk name is checked by the compiler as in the app. `app.upload()` sends a file through
the real upload target onto the fake, as the [HTTP tests](http-tests.md#uploads) page shows. The [file storage](storage.md)
page covers disks. The fake's disks honour `range` even where a disk driver of your own does not. To test the whole-file answer of
such a driver, use `createTestApp(app, { storage: 'real' })`.

> [!WARNING]
> With `storage: 'real'` the configured disks stay, and a test writes to and deletes from the real file system or bucket. Use it
> only with disks that `.env.test` points at a directory or a bucket for tests.

## Events

Every test app records the events it dispatches. Their listeners run as usual, unless the test holds them back: `events: 'fake'`
holds back every listener, and a list of event classes holds back the listeners of those classes and their subclasses. A
held-back event is recorded and nothing else, so its listeners neither run nor are queued:

```ts title="modules/auth/registered.test.ts"
import { Registered } from '@marmeon/auth';
import { createTestApp } from '@marmeon/testing';
import { it } from 'vitest';
import application from '../../bootstrap/app.ts';
import { SendEmailVerification } from './listeners/SendEmailVerification.ts';

it('announces a registration', async () => {
  const app = await createTestApp(application, { database: 'refresh', events: [Registered] });
  await app.post('/register', {
    form: { name: 'Katherine Johnson', email: 'kj@example.com', password: 'orbital mechanics', password_confirmation: 'orbital mechanics' },
  });

  app.events.assertDispatched(Registered, (event) => event.user.email === 'kj@example.com');
  app.events.assertListening(Registered, SendEmailVerification);
  app.queue.assertListenerNotQueued(SendEmailVerification);
});
```

| Assertion | Passes when |
| --- | --- |
| `assertDispatched(Event, match)` | The event was dispatched, matching a part of its fields or a function when given. |
| `assertDispatchedTimes(Event, n, match)` | It was dispatched exactly `n` times. |
| `assertNotDispatched(Event, match)`, `assertNothingDispatched()` | It was not dispatched, or no event was. |
| `assertListening(Event, Listener)` | The listener is registered for the event, queued or not. |

`dispatched(Event, match)` returns the events themselves, oldest first. The dispatch assertions match subclasses of the class too.
The [events](events.md) page covers events and listeners.

## Live updates

Live hints go out in a test as in production: the streams a test opens receive them. `app.broadcast` records each hint once it
went out, after its transaction committed:

```ts title="modules/user-profile/links-live.test.ts"
import { UserFactory } from '#modules/auth';
import { createTestApp } from '@marmeon/testing';
import { expect, it } from 'vitest';
import application from '../../bootstrap/app.ts';

it('tells the other tabs on the profile, and only after a valid change', async () => {
  const app = await createTestApp(application, { database: 'refresh' });
  const ada = await app.factory(UserFactory).create();
  const stream = await app.actingAs(ada).live(`/users/${ada.id}`);
  await stream.hello();

  await app.actingAs(ada).expectingJson().post(`/users/${ada.id}/links`, { json: { label: '', url: 'nope' } }).assertUnprocessable();
  app.broadcast.assertNothingRefreshed();

  await app.actingAs(ada).post(`/users/${ada.id}/links`, { json: { label: 'Blog', url: 'https://ada.example' } }).assertRedirect();
  app.broadcast.assertRefreshed(`users.${ada.id}`, { only: ['profile'], times: 1 });
  await stream.waitFor(1);
  expect(stream.hints).toEqual([{ channel: `users.${ada.id}`, only: ['profile'], seq: 1 }]);
});
```

`assertRefreshed(channel, { only, times })` passes when the channel was refreshed, with exactly those props and that many times
when given. It counts the hints that went out: equal hints of one transaction are one, however many times `refresh()` was called. `assertNotRefreshed(channel)` and `assertNothingRefreshed()` check the opposite, and `refreshed(channel)` returns the
records. `app.live(path)` opens the stream of the page at `path` as a tab does, signed for the view's session. `hello()` waits
for the stream's first message, `waitFor(n)` for `n` hints (it fails after two seconds; `waitFor(n, { timeout: { seconds: 5 }, what: 'the profile hint' })` changes the wait and names it in the failure), and `hints` holds them. The [real-time updates](realtime.md) page
explains hints.

`LiveStreamReader`, what `app.live()` returns, has these members besides `hello()`, `waitFor()` and `hints`: `events`, every event so
far as `{ event, id, data }`; `status`; `response`, the `Response` of the stream; `ended`, whether the stream ended, and `closed`, a promise that
resolves when it did; `close()`, which hangs up like a tab that goes away; and, for tests of the stream itself, `heartbeats`, how many heartbeat
comment lines came, and `retryMs`, the stream's `retry:` in milliseconds. `waitFor(until)` also takes a function that returns `true` once what the
test waits for has come. `app.broadcast.clear()` forgets the hints recorded so far.

## The schedule

`app.schedule` runs the app's schedule on the test's clock:

```ts title="modules/auth/prune-tokens.test.ts"
import { AccessTokenStore } from '@marmeon/auth';
import { createTestApp } from '@marmeon/testing';
import { expect, it } from 'vitest';
import application from '../../bootstrap/app.ts';
import { UserFactory } from './factories/UserFactory.ts';

it('prunes expired tokens at night and keeps valid ones', async () => {
  const app = await createTestApp(application, { database: 'refresh' });
  const ada = await app.factory(UserFactory).create();
  app.freeze(Date.parse('2026-10-04T12:00:00Z'));
  await app.make(AccessTokenStore).create(ada.id, 'one hour', { abilities: ['*'], expiresIn: { hours: 1 } });
  const valid = await app.make(AccessTokenStore).create(ada.id, 'a year', { abilities: ['*'], expiresIn: { days: 365 } });

  expect(app.schedule.due('2026-10-05T03:10:00Z')).toContain('auth:prune-tokens');
  const results = await app.schedule.run('2026-10-05T03:10:00Z');
  expect(results.find((result) => result.task === 'auth:prune-tokens')).toMatchObject({ outcome: 'ran' });
  expect((await app.make(AccessTokenStore).list(ada.id)).map((token) => token.id)).toEqual([valid.token.id]);
});
```

| Member | What it does |
| --- | --- |
| `tasks` | The names of every task. |
| `due(time)` | The names of the tasks due in that minute, by frequency and environment. Conditions are asked only when a task runs. |
| `run(time)` | Moves the clock to `time`, runs what is due and what was missed since the last `run()`, and resolves with the results. |
| `runTask(name)` | Runs one task now, as `marmeon schedule:test` does. |

A time is a `Date`, epoch milliseconds or an ISO string such as `'2026-10-04T03:10:00+02:00'`. Each result names its `task` and
its `outcome`: `ran`, `skipped` or `failed`. The [task scheduling](scheduling.md) page covers the schedule.

## Social login

`fakeOAuth(app)` of `@marmeon/oauth/testing` makes every social login provider of the app answer from `app.http`, so a test signs in through the
real `redirect()` and `callback()`: the state, the PKCE check, the nonce, the ID token checks and the confirmation all run. It is not one of the
`app.*` fakes, since the package does not know what your routes look like; call it in the test, before the request that reads `OAuth`. The routes
in the example are the ones of your app, as [social login](oauth.md#the-flow-and-its-security) shows them. The start and the callback must be one browser, since the flow
lives in its session, so both requests go through `app.keepingCookies()`.

```ts title="modules/auth/social.test.ts"
import { fakeOAuth } from '@marmeon/oauth/testing';
import { createTestApp } from '@marmeon/testing';
import { expect, it } from 'vitest';
import application from '../../bootstrap/app.ts';

it('signs a person in with GitHub', async () => {
  const app = await createTestApp(application, { database: 'refresh', env: { APP_URL: 'https://app.example.com' } });
  const oauth = fakeOAuth(app).user('github', { id: '42', email: 'ada@example.com', emailVerified: true });
  const browser = app.keepingCookies();
  const start = await browser.post('/auth/github/start').assertStatus(303);
  await browser.get(oauth.callbackUrl(start)).assertRedirect('/dashboard');
});
```

| Member | What it does |
| --- | --- |
| `fakeOAuth(app, { only })` | Makes every registered provider (or the names in `only`) active with test credentials, built through the checks of the start. An `oidc()` provider is replaced by an OpenID Connect fake that keeps its own mapping, any other by a plain OAuth 2.0 one. Throws a `TypeError` when `app.http` is not the app's client (`http: 'real'`). |
| `user(name, profile)` | The next callback of `name` vouches for `profile`, and starts a new preparation. Only `id` (a non-empty string) is required; `claims` adds ID token claims for an `oidc()` provider. Call it first. |
| `reauthenticated(name)` | The next callback carries a fresh `auth_time`. Throws for a provider that cannot confirm anybody. |
| `staleAuthentication(name, secondsAgo)` | The next callback carries an `auth_time` that long ago, to test a confirmation that is too old. Throws as `reauthenticated()` does. |
| `deny(name)` | The next callback is `error=access_denied`. |
| `callbackUrl(redirect, { state })` | The path and query the provider sends the browser back to, from the `Location` of the redirect (a response, such as the one of `app.post()`, a `URL` or the address as text). `state` replaces the state, to test a forged callback. Throws when no profile is queued and the provider was not denied. |
| `authorizations` | The authorization requests `callbackUrl()` was given, as `URLSearchParams`. |

The providers fall into three groups. GitHub, Discord and your own plain OAuth 2.0 providers never confirm. Google and GitLab are OpenID Connect fakes that do not
confirm either. Microsoft and your own `oidc()` providers confirm after `reauthenticated()`. An ID token has no `auth_time` unless the test asks for it. See [testing social login](oauth.md#testing).
