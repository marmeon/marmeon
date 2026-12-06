# Redis

## Introduction

[Redis](https://redis.io) is an in-memory store that several processes and machines can share. Marmeon can keep its cache, locks
and rate limits there, its sessions, its queue and the hints of live updates. Redis is optional: every package works without it by
default, and `pnpm dev` and `pnpm test` need no Redis. [Valkey](https://valkey.io) works the same way.

```sh
pnpm marmeon add redis
```

Where [`marmeon add`](packages.md#packages-you-add) refuses (yarn, bun, a workspace and the other cases listed there), run `pnpm add -E @marmeon/redis@<version of your app>` and `marmeon discover`.

The package brings the Redis client, so an app installs nothing else. Then choose Redis per driver in `.env`:

```sh
REDIS_URL=redis://127.0.0.1:6379
CACHE_DRIVER=redis
SESSION_DRIVER=redis
QUEUE_DRIVER=redis
LIVE_DRIVER=redis
```

A Redis driver without the package stops the app at the start and names the command:

```text
[marmeon:S1] CACHE_DRIVER=redis needs @marmeon/redis, which is not installed in this app: marmeon add redis (or pnpm add -E @marmeon/redis@<version of your app>)
```

The [cache](cache.md#drivers), [session](session.md#drivers), [queues](queues.md#drivers) and
[real-time updates](realtime.md#more-than-one-process) pages explain what each driver keeps in Redis.

## Configuration

| Variable | Default | Effect |
| --- | --- | --- |
| `REDIS_URL` | `redis://127.0.0.1:6379` | The server: `redis://[[user]:password@]host[:port][/db]`, or `rediss://` for TLS. |
| `REDIS_PREFIX` | `APP_NAME` as a slug, and `:` | Put in front of every key and channel, so two apps on one Redis never share a key. `My App` becomes `my-app:`. |

`REDIS_URL` must start with `redis://` or `rediss://`, or the app does not start. The prefix comes from `REDIS_PREFIX`, or from
`APP_NAME` when `REDIS_PREFIX` is not set; an empty `REDIS_PREFIX=` counts as not set. A prefix you set is used as you write it,
so end it with the colon yourself: `REDIS_PREFIX=notes-app:`. Names that differ only in case or punctuation give the same
prefix, as do staging and production with one `APP_NAME`; give each its own `REDIS_PREFIX` when they share a Redis.

There is no default prefix. Two apps on one Redis (or staging and production) with the same prefix would share their sessions,
cache, rate limits, locks and queues, so an app with neither variable, or with an `APP_NAME` that has no letter or digit, does not
start:

```text
[marmeon:K6] Invalid configuration — the application cannot start:
  • redis: REDIS_PREFIX — set REDIS_PREFIX, or APP_NAME (with a letter or digit) — apps on one Redis share their keys otherwise (docs/redis.md#configuration)
```

The check runs at the start of every app that has `@marmeon/redis` installed, whichever drivers it uses. Apps made by
`create-marmeon` set `APP_NAME` already. An app whose keys already live under `marmeon:` sets `REDIS_PREFIX=marmeon:`.

Redis holds sessions, queued jobs and locks. Keep it off the public network, give it a password in the URL, and use `rediss://`
whenever the connection leaves a private network.

### Which connection a driver uses

Each driver names the Redis connection it uses, `default` unless you set another:

| Variable | Default | For |
| --- | --- | --- |
| `CACHE_CONNECTION` | `default` | The cache, locks and rate limits, with `CACHE_DRIVER=redis`. |
| `SESSION_CONNECTION` | `default` | Sessions, with `SESSION_DRIVER=redis`. |
| `QUEUE_REDIS_CONNECTION` | `default` | The queue, with `QUEUE_DRIVER=redis`. |
| `LIVE_CONNECTION` | `default` | Live updates, with `LIVE_DRIVER=redis`. |

`CACHE_CONNECTION`, `SESSION_CONNECTION` and `LIVE_CONNECTION` name a database connection instead when their driver is `database`. A driver whose
connection does not exist stops the app at the start, with the names it knows.

### More connections

Another Redis, a separate instance for the queue for example, is a definition with a name. It reads its own variables, which are
checked at the start like all [configuration](configuration.md):

```ts title="config/redis.ts"
import { env } from '@marmeon/core';
import { defineRedisConnection } from '@marmeon/redis';

export const QueueRedis = defineRedisConnection('queue', {
  env: env({ QUEUE_REDIS_URL: env.url({ protocols: ['redis', 'rediss'] }) }),
  resolve: (e) => ({ url: e.QUEUE_REDIS_URL, prefix: 'notes-app:' }),
});
```

List it in `config` of `defineApplication()` in `bootstrap/app.ts`, and point the queue at it with `QUEUE_REDIS_CONNECTION=queue`.
`resolve` returns the URL and the prefix. The prefix is required here too: a connection whose prefix is empty stops the app at
the start, because two apps on one Redis would share their keys. The problem is listed with the other configuration problems,
under the connection's name. `default` is the name of the connection of `REDIS_URL`, and
`defineRedisConnection('default', …)` throws.

## Using Redis yourself

`RedisConnections` gives you a connection by name. It connects on its first command:

```ts title="modules/notes/NoteViews.ts"
import { defineRedisScript, RedisConnections, type RedisConnection } from '@marmeon/redis';

// Defined once, at module scope. Redis runs it atomically.
const countOnce = defineRedisScript(
  'notes.count-view',
  `if redis.call('set', KEYS[1], '1', 'NX', 'EX', ARGV[1]) then return redis.call('incr', KEYS[2]) end
   return tonumber(redis.call('get', KEYS[2]) or '0')`,
);

export class NoteViews {
  readonly #redis: RedisConnection;

  constructor(redis: RedisConnections) {
    this.#redis = redis.get();
  }

  count(noteId: number, viewerId: number): Promise<number> {
    const keys = [this.#redis.key(`notes:viewed:${noteId}:${viewerId}`), this.#redis.key(`notes:views:${noteId}`)];
    return this.#redis.run<number>(countOnce, keys, [3600]);
  }

  async total(noteId: number): Promise<number> {
    return Number((await this.#redis.command<string | null>(['GET', this.#redis.key(`notes:views:${noteId}`)])) ?? 0);
  }
}
```

| Member | What it does |
| --- | --- |
| `redis.get(name?)` | The connection by name, `default` without one. An unknown name throws with the known ones. |
| `connection.command(args)` | Any Redis command, raw: `['SET', key, value, 'EX', 60]`. Numbers are sent as strings. |
| `connection.key(name)` | The key with the connection's prefix: `key('notes:views:7')` is `my-app:notes:views:7`. |
| `connection.run(script, keys, args)` | Runs a script of `defineRedisScript(name, lua)` by its hash, and sends the script itself only when Redis does not know it yet, after a restart for example. |
| `connection.duplicate()` | A second connection to the same Redis, with the same prefix. It throws once the connection is closed. |
| `connection.subscribe(channel, listener, options?)` | Listens on a channel and resolves with a function that stops listening. The function removes only this listener and, once it has resolved, the callbacks of this subscription. `options.onInterrupt` and `options.onResume` tell you when the connection is lost and when it listens again ([When Redis is down](#when-redis-is-down)). |

The connection leaves a channel with its last listener. A second call of the stop function waits for the running stop and does nothing after it succeeded; after a failed stop, the next call tries again. If a listener throws, that is logged and the other listeners still get the message.

Commands are raw, so **keys are not prefixed for you**: name every key with `key()`. A connection that subscribes runs no other
commands, so subscribe on a `duplicate()`:

```ts
const unsubscribe = await this.#redis.duplicate().subscribe(this.#redis.key('notes:events'), (message) => this.#onEvent(message));
```

Every connection closes when the app shuts down, duplicates included, yours too. A duplicate gets a quarter of a second for the replies in flight; then the connection is cut, and a command that still waits rejects. After the shutdown, `duplicate()` throws.

## When Redis is down

- **Requests fail, they do not hang.** The first connection gives up after five seconds, with the address in the message and the
  password masked. While a lost connection reconnects, at most every two seconds, commands fail at once instead of waiting in a
  queue. A request with Redis down gets an error, a 500. When a working connection drops, the log says so with a warning.
- **A subscription hears nothing while its connection reconnects, and Redis keeps nothing for it.** What is published in that
  time is gone. `subscribe(channel, listener, { onInterrupt, onResume })` calls `onInterrupt` when the connection is lost and
  `onResume` when it is back and the channel is subscribed again. `onResume` runs before the first message after the gap. The
  driver notices a lost connection a moment after Redis cut it, so read what you missed from a point before `onInterrupt`, such
  as the last message you heard. Both run once per drop for each subscription, never at the first connect, and they end once the
  stop function has resolved; after a failed stop they keep running, like the listener. A callback that throws or returns a
  rejected promise is logged and ignored. Neither is awaited: a message can arrive while an async `onResume` still runs, so drop
  what you read twice. An app that passes no options notices nothing. The connection turns off the maintenance notifications of
  the Redis client, so a move of the server reaches you as a lost connection and a reconnect.
- **There is no fallback store.** Decide per app whether Redis is critical, and watch it with the readiness check.

The cache, sessions, the queue and live updates load the client when the app starts, so a broken install stops the start. An
unreachable Redis is noticed by the first command. A queue worker that cannot reach Redis, when it starts or later, stops with the
error, so run it under a supervisor that starts it again.

## The keys the framework writes

| Key | Written by |
| --- | --- |
| `<prefix>cache:…` | The cache and rate limits. |
| `<prefix>lock:…` | Locks, and the locks of routes that `block()` their session. |
| `<prefix>session:<key>` | Sessions. `<key>` is the SHA-256 of the session's id, never the id. |
| `<prefix>queues:<queue>`, with `:delayed` and `:reserved`, and the set `<prefix>queues` | The queue. |
| `<prefix>queues-priority:<queue>` | The jobs of the queue with a priority other than 0, in a sorted set scored by priority and the time a job became due; jobs with priority 0 wait in `queues:<queue>`. The queue's scripts touch it at every push, claim, acknowledgement with a successor, size, count and `queue:clear`, and a wait looks at it, also when no job has a priority (every claim reads it). An ACL key pattern must cover it (`~<prefix>queues-priority:*`), or those commands fail with `NOPERM`; the script then stops before it writes anything. The scripts call `ZADD`, `ZREM`, `ZPOPMIN`, `ZRANGE` and `ZCARD` on it and read the priority of a job's record with the `cjson` library that Redis scripts have. `queue:clear` calls `UNLINK` on it, on `queues:<queue>` and on its `:delayed` set. Every script of the queue also calls `TYPE` on the keys of the queue it writes, and stops before it writes anything when one holds a value of another type. See [Priorities](queues.md#priorities). |
| `<prefix>queues-wake:<queue>` | The marker that a call to the queue's `wait` blocks on. The queue's scripts touch it at every push, claim, acknowledgement with a successor and release, whether or not anything waits: an ACL key pattern must cover it (`~<prefix>queues-wake:*`), or those commands fail with `NOPERM`. The scripts call `ZSCORE` and `ZADD` on it, and `wait` blocks on it with `BZPOPMIN`. |
| `<prefix>queues-batch:<id>`, with `:failed`, `:results` and `:order`, and `<prefix>queues-batch-members:<id>` | A batch or flow of the queue, written only when a batch, flow or result is stored. `<id>` is a UUID. `queues-batch:<id>` is a hash with the counters, the times and the continuations (as fields of the same hash); `queues-batch-members:<id>` is a hash with the state of each member; `:failed` and `:results` are hashes, `:order` is a list (a flow's members in order). An ACL key pattern must cover them (`~<prefix>queues-batch:*` and `~<prefix>queues-batch-members:*`), or `queue.batch()`, `findBatch()`, `cancelBatch()`, `job.batch.add()`, the start of a job that belongs to a batch and its acknowledgement fail with `NOPERM`; the script then stops before it writes anything. |
| `<prefix>queues-batches` | The batches by the time they were created, in a sorted set. An ACL key pattern must cover it (`~<prefix>queues-batches`). |
| `<prefix>queues-result:<id>`, and the sorted set `<prefix>queues-results` | The result of a job as a string that Redis removes a second after the result expired, and the ids of the results that are not a flow member's, scored by their expiry, so that a prune can count and remove them. An ACL key pattern must cover both (`~<prefix>queues-result:*` and `~<prefix>queues-results`). |
| The commands of the batch keys | The queue's scripts call `HSET`, `HGET`, `HMGET`, `HGETALL`, `HDEL`, `HEXISTS`, `EXISTS`, `LRANGE`, `SET` with `PX`, `DEL`, `ZADD`, `ZREM` and `ZSCORE` on them, besides `RPUSH` (also on `:order`), `SADD` and `TYPE` as for any push. The driver itself sends `HMGET`, `HKEYS`, `GET`, `ZREM` and `ZRANGEBYSCORE` with `LIMIT`. A script does not roll back, so every script that writes a batch, member or settlement key calls `TYPE` first and stops before it writes anything when a key holds a value of another type. |
| `<prefix>live:seq:<channel>`, and the channel `<prefix>live` | Live updates. |

`marmeon cache:clear` deletes only the cache's own keys, and never empties the whole Redis database: sessions, the queue and locks
may live in the same one.

### An ACL for the queue

A Redis user of its own for the queue needs the keys and commands of the rows above. For an app whose prefix is `my-app:`:

```sh
redis-cli ACL SETUSER queue on '>a-long-password' resetkeys resetchannels -@all \
  +evalsha +eval +rpush +lpop +llen +lrange +sadd +smembers \
  +zadd +zrem +zcard +zscore +zrange +zrangebyscore +zremrangebyrank +zpopmin +bzpopmin \
  +hset +hget +hmget +hgetall +hdel +hexists +hkeys +get +set +exists +del +unlink +type \
  +client\|id +client\|unblock +ping \
  '~my-app:queues' '~my-app:queues:*' '~my-app:queues-priority:*' '~my-app:queues-wake:*' \
  '~my-app:queues-batch:*' '~my-app:queues-batch-members:*' '~my-app:queues-batches' \
  '~my-app:queues-result:*' '~my-app:queues-results'
```

Give the queue a connection of its own with this user, as [More connections](#more-connections) shows: a URL with `queue:a-long-password@`, the same prefix as the key patterns, and `QUEUE_REDIS_CONNECTION` set to its name. The user covers the queue alone, so the cache, locks and sessions keep their own connection. When the URL names a database other than 0 (`/1`), add `+select`: the client selects it on every connect.

`BZPOPMIN` and `CLIENT ID` serve the [blocking wait](#the-queues-blocking-wait): without them, `wait` fails, and a worker with `--block` logs a warning and polls instead (see [Waiting for a push](queues.md#waiting-for-a-push)). `CLIENT UNBLOCK` lets an aborted wait keep its connection. `PING` answers the [readiness check](#readiness) and lets a wait reuse its connection after a server error; without it, `/up/ready` fails for this connection.

Grant the whole list before you deploy a release that adds to it. A key the user may not use stops a script at its first call that touches the key, before it writes anything. A command the user may not use fails only where the script calls it, and what the script wrote before stays, since a script does not roll back: a push without `ZSCORE` queues the job and then throws, so a caller that dispatches again queues it twice.

## Readiness

The readiness check, `/up/ready`, sends `PING` to every Redis connection the app uses: one that a driver or your code asked for. A
configured connection that nothing uses is not checked, since `REDIS_URL` has a default and an app on the database drivers never
talks to it. The [health checks](health.md#liveness-and-readiness) page explains readiness.

## Time

A key's expiry follows the clock of the Redis server, never the app's clock. `app.travel()` in a test therefore does not expire
Redis keys. The [time](time.md) page explains the test clock. The queue is different: it works out its claims with the clock of the app, so the servers of a Redis queue need synchronised clocks as well (see [deployment](deployment.md#more-than-one-instance)).

## The queue's blocking wait

The `wait` of the queue driver blocks with `BZPOPMIN` on a connection of its own, never on the one of the queue's other commands. It
opens one such connection for each wait at the same time and keeps it open for the next. Its commands are `BZPOPMIN`, `CLIENT ID`, `CLIENT UNBLOCK`, `PING`, `SMEMBERS` (the queues of the registry, when `wait` watches every queue) and the queue's scripts (`EVALSHA`, `EVAL`). `CLIENT UNBLOCK` is in the ACL categories `@admin` and `@dangerous`. Without `CLIENT ID`, `wait` rejects. Without `PING`, a connection that answered with a server error is closed instead of reused. A `wait` that runs out of its time needs no `CLIENT UNBLOCK`: it resolves at its time and lets its pop end on the server a moment later. A caller that waits again at once therefore opens a second connection, so a caller that waits all the time holds up to two (count them for `maxclients`). Without
`CLIENT UNBLOCK`, an aborted `wait` still ends at once, and its connection is dropped instead of reused. When the app shuts down, a connection that still blocks in a pop is dropped after a short moment, so the shutdown does not wait for `seconds`. The `wait` that was running then rejects.

`queue:work` calls `wait` with `--block`, and polls without it; see [Waiting for a push](queues.md#waiting-for-a-push). Code that runs a driver itself can call `wait` too.

## What is not supported

Redis Cluster and Sentinel are not supported: a connection is one server at one URL, and the framework's scripts touch several
keys without hash tags.
