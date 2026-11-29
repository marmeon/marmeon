import { SystemClock, type Clock } from '@marmeon/core';
import type { RedisConnection, RedisScript } from '@marmeon/redis';
import { QueueError } from '../registry.ts';
import { withReleaseFields, type QueueCounts, type QueuedPush, type QueueDriver, type QueueWaitOptions, type ReleaseOptions, type ReservedJob } from '../driver.ts';

/**
 * Writes the wake marker of a queue: a sorted set with the one member `w`, scored by the earliest time something there can be
 * claimed. It only moves earlier — a later job never hides an earlier one.
 */
const WAKE = `local function wake(marker, at)
  local score = redis.call('zscore', marker, 'w')
  if not score or tonumber(score) > tonumber(at) then
    redis.call('zadd', marker, at, 'w')
  end
end
`;

/**
 * Moves the due members of the sorted set `from` (score ≤ now) to the end of the list `to` — delayed jobs whose time has
 * come, claimed jobs whose claim expired (their worker died).
 */
const MIGRATE = `local function migrate(from, to, now)
  local due = redis.call('zrangebyscore', from, '-inf', now)
  if #due > 0 then
    redis.call('zremrangebyrank', from, 0, #due - 1)
    for i = 1, #due, 100 do
      redis.call('rpush', to, unpack(due, i, math.min(i + 99, #due)))
    end
  end
end
`;

/**
 * Claims the first job of one queue: due delayed jobs and expired claims back to the list, pop, count the attempt, record the claim,
 * and set the wake marker again while jobs remain.
 */
const CLAIM = `${WAKE}local function claim(list, delayed, reserved, marker, now, expiry)
  migrate(delayed, list, now)
  migrate(reserved, list, now)
  local member = redis.call('lpop', list)
  if not member then return false end
  local id, attempts, payload = string.match(member, '^([^:]*):(%d+):(.*)$')
  if not id then id, attempts, payload = '?', '0', member end
  local claimed = id .. ':' .. (tonumber(attempts) + 1) .. ':' .. payload
  redis.call('zadd', reserved, expiry, claimed)
  -- More jobs waiting: wake the next worker too.
  if redis.call('llen', list) > 0 then wake(marker, now) end
  return claimed
end
`;

/** Queues a member: into the list now, or into the delayed set until its time. Remembers the queue's name and wakes its waiting workers. */
const PUSH_ONE = `${WAKE}local function push(list, delayed, marker, index, name, member, available, now)
  if tonumber(available) > tonumber(now) then
    redis.call('zadd', delayed, available, member)
  else
    redis.call('rpush', list, member)
  end
  redis.call('sadd', index, name)
  wake(marker, available)
end
`;

/**
 * The scripts, defined once per process with `defineRedisScript` (run by hash, loaded when Redis does not know them).
 * @marmeon/redis is an optional peer of the queue — imported when the redis driver is first used.
 */
interface Scripts {
  readonly push: RedisScript;
  readonly pushMany: RedisScript;
  readonly reserve: RedisScript;
  readonly reserveAny: RedisScript;
  readonly ack: RedisScript;
  readonly release: RedisScript;
  readonly extend: RedisScript;
  readonly nextDue: RedisScript;
  readonly wake: RedisScript;
  readonly size: RedisScript;
}
let scripts: Promise<Scripts> | undefined;

function loadScripts(): Promise<Scripts> {
  scripts ??= import('@marmeon/redis').then(({ defineRedisScript }) => ({
    // KEYS: list, delayed, queue index, wake marker. ARGV: queue name, member, available at (ms), now (ms).
    push: defineRedisScript(
      'queue.push',
      `${PUSH_ONE}push(KEYS[1], KEYS[2], KEYS[4], KEYS[3], ARGV[1], ARGV[2], ARGV[3], ARGV[4])
return 1`,
    ),
    // KEYS: queue index, then per job: its list, delayed set and wake marker. ARGV: now (ms), then per job: queue name, member, available at (ms).
    pushMany: defineRedisScript(
      'queue.push-many',
      `${PUSH_ONE}local count = (#KEYS - 1) / 3
for i = 1, count do
  push(KEYS[3 * i - 1], KEYS[3 * i], KEYS[3 * i + 1], KEYS[1], ARGV[3 * i - 1], ARGV[3 * i], ARGV[3 * i + 1], ARGV[1])
end
return count`,
    ),
    // KEYS: list, delayed, reserved, wake marker. ARGV: now (ms), claim expiry (ms). The claim — migrate, pop, count the attempt,
    // record the claim — is one atomic step: two workers never pop the same member.
    reserve: defineRedisScript('queue.reserve', `${MIGRATE}${CLAIM}return claim(KEYS[1], KEYS[2], KEYS[3], KEYS[4], ARGV[1], ARGV[2])`),
    // KEYS: list, delayed, reserved, wake marker of each queue in turn. ARGV: now (ms), claim expiry (ms), the queue to try first (1-based).
    // Every queue in one call: from the start queue round to the one before it, the first claim wins — `{ queue, member }`.
    reserveAny: defineRedisScript(
      'queue.reserve-any',
      `${MIGRATE}${CLAIM}local count = #KEYS / 4
for step = 0, count - 1 do
  local queue = (tonumber(ARGV[3]) - 1 + step) % count + 1
  local claimed = claim(KEYS[4 * queue - 3], KEYS[4 * queue - 2], KEYS[4 * queue - 1], KEYS[4 * queue], ARGV[1], ARGV[2])
  if claimed then return { queue, claimed } end
end
return false`,
    ),
    // KEYS: reserved, queue index, then per next job: its list, delayed set and wake marker. ARGV: member, now, then per next job:
    // queue name, member, available at. Acknowledged and the chain handed on together — only for this claim.
    ack: defineRedisScript(
      'queue.ack',
      `${PUSH_ONE}if redis.call('zrem', KEYS[1], ARGV[1]) == 0 then return 0 end
local count = (#KEYS - 2) / 3
for i = 1, count do
  push(KEYS[3 * i], KEYS[3 * i + 1], KEYS[3 * i + 2], KEYS[2], ARGV[3 * i], ARGV[3 * i + 1], ARGV[3 * i + 2], ARGV[2])
end
return 1`,
    ),
    // KEYS: reserved, delayed, wake marker. ARGV: the claimed member, available at, the member to queue (the same, or with the attempt
    // given back). Back to the queue — only for this claim.
    release: defineRedisScript(
      'queue.release',
      `${WAKE}if redis.call('zrem', KEYS[1], ARGV[1]) == 0 then return 0 end
redis.call('zadd', KEYS[2], ARGV[2], ARGV[3])
wake(KEYS[3], ARGV[2])
return 1`,
    ),
    // KEYS: reserved. ARGV: the claimed member, the new claim expiry (ms). Renewed only while this exact member is still claimed
    // (no `ZADD XX CH`: an unchanged score would not count as changed).
    extend: defineRedisScript(
      'queue.extend',
      `if redis.call('zscore', KEYS[1], ARGV[1]) then
  redis.call('zadd', KEYS[1], ARGV[2], ARGV[1])
  return 1
end
return 0`,
    ),
    // KEYS: list, delayed, reserved of each queue in turn. When something there is claimable next: '0' when a list holds a job, else the
    // earliest score of a delayed or reserved set (the time it is due) — or false.
    nextDue: defineRedisScript(
      'queue.next-due',
      `local earliest = false
for i = 1, #KEYS, 3 do
  if redis.call('llen', KEYS[i]) > 0 then return '0' end
  for j = i + 1, i + 2 do
    local first = redis.call('zrange', KEYS[j], 0, 0, 'WITHSCORES')
    if first[2] and (not earliest or tonumber(first[2]) < tonumber(earliest)) then earliest = first[2] end
  end
end
return earliest`,
    ),
    // KEYS: wake marker. ARGV: time (ms). Puts the marker back, only when earlier than the one there.
    wake: defineRedisScript('queue.wake', `${WAKE}wake(KEYS[1], ARGV[1])
return 1`),
    // KEYS: list, delayed, reserved.
    size: defineRedisScript('queue.size', `return redis.call('llen', KEYS[1]) + redis.call('zcard', KEYS[2]) + redis.call('zcard', KEYS[3])`),
  }));
  return scripts;
}

const COLLIDING_SUFFIXES = [':delayed', ':reserved'];

function collidingSuffix(queue: string): string | undefined {
  return COLLIDING_SUFFIXES.find((ending) => queue.endsWith(ending));
}

function isReservedName(queue: string): boolean {
  return collidingSuffix(queue) !== undefined;
}

/**
 * What is wrong with a queue name for the redis driver, or `undefined`. The keys of queue `a` are `queues:a`,
 * `queues:a:delayed` and `queues:a:reserved`, so a queue named `a:delayed` would use the delayed set of `a` as its list.
 * Such names are refused rather than the layout changed, which would orphan the jobs already in an app's Redis.
 * @internal
 */
export function queueNameProblem(queue: string): string | undefined {
  const suffix = collidingSuffix(queue);
  if (suffix === undefined) return undefined;
  return `The queue "${queue}" cannot be used with the redis driver: its name ends in "${suffix}", which the driver's keys for the queue "${queue.slice(0, -suffix.length)}" use.`;
}

function assertQueueName(queue: string): void {
  const problem = queueNameProblem(queue);
  if (problem !== undefined) throw new Error(`${problem} Rename the queue.`);
}

/** The connection, now or on first use (the driver is built before the Redis package's provider boots). */
export type RedisQueueConnection = RedisConnection | (() => Promise<RedisConnection>);

/**
 * Jobs in Redis (`QUEUE_DRIVER=redis`): a list of waiting jobs per queue (`<prefix>queues:<queue>`),
 * sorted sets of delayed (`:delayed`) and claimed jobs (`:reserved`, scored by when the claim expires), and the names of
 * the queues (`<prefix>queues`). A sorted set `<prefix>queues-wake:<queue>` holds the wake marker `w` that `wait` blocks on.
 *
 * A job is the member `<id>:<attempts>:<payload>`. **The claim is one Lua script**, atomic, so two workers never hold the
 * same job. Acknowledging removes exactly the claimed member: once another worker took the job (`attempts` counted up),
 * a late ack, release or fail changes nothing. Times come from the queue's {@link Clock} (passed to the scripts), not
 * from Redis. A queue name ending in `:delayed` or `:reserved` is refused, as those are the keys of another queue. A dispatch inside `connections.transaction()` is pushed after the commit, dropped on a rollback.
 */
export class RedisQueueDriver implements QueueDriver {
  readonly #connection: () => Promise<RedisConnection>;
  readonly #clock: Clock;
  readonly #retryAfterSeconds: number;
  /** `reserveAny`: the queue it took from last (whose successor comes first next time), and the registry it read. */
  #last: string | undefined;
  #known: { queues: string[]; at: number } | undefined;
  /** `wait`: connections to Redis nobody blocks on now. A blocking pop owns its connection; no other command ever shares it. */
  readonly #idle: RedisConnection[] = [];

  /** `retryAfterSeconds`: seconds after which a claimed job counts as abandoned (its worker died) and is claimed again. */
  constructor(connection: RedisQueueConnection, options: { retryAfterSeconds: number; clock?: Clock }) {
    this.#connection = typeof connection === 'function' ? connection : async () => connection;
    this.#clock = options.clock ?? new SystemClock();
    this.#retryAfterSeconds = options.retryAfterSeconds;
  }

  async push(queue: string, payload: string, delaySeconds: number): Promise<string> {
    assertQueueName(queue);
    const [redis, { push }] = await Promise.all([this.#connection(), loadScripts()]);
    const id = crypto.randomUUID();
    const now = this.#clock.now();
    const keys = this.#keys(redis, queue);
    await redis.run(push, [keys.list, keys.delayed, redis.key('queues'), keys.marker], [queue, `${id}:0:${payload}`, availableAt(now, delaySeconds), now]);
    return id;
  }

  /** All jobs in ONE script call: every member is queued, or none (a script is atomic). */
  async pushMany(entries: readonly QueuedPush[]): Promise<void> {
    if (entries.length === 0) return;
    for (const { queue } of entries) assertQueueName(queue);
    const [redis, { pushMany }] = await Promise.all([this.#connection(), loadScripts()]);
    const now = this.#clock.now();
    const keys = [redis.key('queues')];
    const args: (string | number)[] = [now];
    for (const { queue, payload, delaySeconds } of entries) {
      const target = this.#keys(redis, queue);
      keys.push(target.list, target.delayed, target.marker);
      args.push(queue, `${crypto.randomUUID()}:0:${payload}`, availableAt(now, delaySeconds));
    }
    await redis.run(pushMany, keys, args);
  }

  async reserve(queues: readonly string[]): Promise<ReservedJob | undefined> {
    for (const queue of queues) assertQueueName(queue);
    const [redis, { reserve }] = await Promise.all([this.#connection(), loadScripts()]);
    for (const queue of queues) {
      const now = this.#clock.now();
      const keys = this.#keys(redis, queue);
      const member = await redis.run<string | null>(reserve, [keys.list, keys.delayed, keys.reserved, keys.marker], [now, now + this.#retryAfterSeconds * 1000]);
      if (typeof member !== 'string') continue;
      const { id, attempts, payload } = parseMember(member);
      return { id, queue, payload, attempts, reservedAt: now };
    }
    return undefined;
  }

  /**
   * Every queue in turn, in ONE script call: Redis keeps a list per queue, so there is no oldest job across them — the
   * queue after the one this driver took from last is tried first (round robin), then the rest. The queues come from the
   * registry (`SMEMBERS <prefix>queues`), asked again after a second or a round without a job — so an idle round costs two
   * calls, whatever the number of queues. Their keys go to the script as `KEYS`.
   */
  async reserveAny(except: readonly string[] = []): Promise<ReservedJob | undefined> {
    const [redis, { reserveAny }] = await Promise.all([this.#connection(), loadScripts()]);
    const queues = (await this.#registry(redis)).filter((queue) => !except.includes(queue));
    if (queues.length === 0) return this.#forget();
    // Round robin by name, not by position: a queue that appears in between does not shift whose turn it is.
    const last = this.#last;
    const after = last === undefined ? 0 : queues.findIndex((queue) => queue > last);
    const keys = queues.flatMap((queue) => {
      const { list, delayed, reserved, marker } = this.#keys(redis, queue);
      return [list, delayed, reserved, marker];
    });
    const now = this.#clock.now();
    const claimed = await redis.run<[number, string] | null>(reserveAny, keys, [now, now + this.#retryAfterSeconds * 1000, Math.max(after, 0) + 1]);
    if (!Array.isArray(claimed)) return this.#forget();
    const queue = queues[Number(claimed[0]) - 1]!;
    this.#last = queue;
    const { id, attempts, payload } = parseMember(claimed[1]);
    return { id, queue, payload, attempts, reservedAt: now };
  }

  /** The registry's queues, at most a second old (sorted, like `queues()`, without the names the driver refuses). */
  async #registry(redis: RedisConnection): Promise<string[]> {
    if (this.#known && performance.now() - this.#known.at < 1000) return this.#known.queues;
    const queues = (await redis.command<string[]>(['SMEMBERS', redis.key('queues')])).filter((queue) => !isReservedName(queue)).sort();
    this.#known = { queues, at: performance.now() };
    return queues;
  }

  /** No job in any queue: ask the registry again next time — a new queue is taken in the next round. */
  #forget(): undefined {
    this.#known = undefined;
    return undefined;
  }

  async ack(job: ReservedJob, next: readonly QueuedPush[] = []): Promise<boolean> {
    assertQueueName(job.queue);
    for (const push of next) assertQueueName(push.queue);
    const [redis, { ack }] = await Promise.all([this.#connection(), loadScripts()]);
    const now = this.#clock.now();
    const keys = [this.#keys(redis, job.queue).reserved, redis.key('queues')];
    const args: (string | number)[] = [member(job), now];
    for (const push of next) {
      const target = this.#keys(redis, push.queue);
      keys.push(target.list, target.delayed, target.marker);
      args.push(push.queue, `${crypto.randomUUID()}:0:${push.payload}`, availableAt(now, push.delaySeconds));
    }
    return Number(await redis.run(ack, keys, args)) === 1;
  }

  async release(job: ReservedJob, delaySeconds: number, options: ReleaseOptions = {}): Promise<boolean> {
    assertQueueName(job.queue);
    const [redis, { release }] = await Promise.all([this.#connection(), loadScripts()]);
    const keys = this.#keys(redis, job.queue);
    const payload = withReleaseFields(job.payload, options);
    const back = `${job.id}:${options.refund ? job.attempts - 1 : job.attempts}:${payload}`;
    return Number(await redis.run(release, [keys.reserved, keys.delayed, keys.marker], [member(job), availableAt(this.#clock.now(), delaySeconds), back])) === 1;
  }

  async fail(job: ReservedJob): Promise<boolean> {
    assertQueueName(job.queue);
    const redis = await this.#connection();
    return Number(await redis.command(['ZREM', this.#keys(redis, job.queue).reserved, member(job)])) === 1;
  }

  async extend(job: ReservedJob): Promise<boolean> {
    assertQueueName(job.queue);
    const [redis, { extend }] = await Promise.all([this.#connection(), loadScripts()]);
    return Number(await redis.run(extend, [this.#keys(redis, job.queue).reserved], [member(job), this.#clock.now() + this.#retryAfterSeconds * 1000])) === 1;
  }

  /**
   * Blocks until a job may be claimable on a watched queue, for at most `seconds`: a job waits in a list, a delayed job is due, or a
   * claim expired. A push, a release and a claim that leaves jobs behind write the queue's wake marker, which only tells a blocked
   * wait to look again. `queues` undefined watches the queues the registry knows when the wait starts: a queue that is new, or a
   * push by a process that writes no marker while a wait is blocked, is seen at the latest after `seconds`. The blocking pop runs on
   * a connection of its own (see {@link RedisConnection.duplicate}). The wait resolves at the latest at its time, and at once on an
   * abort, whatever Redis is doing — a connection that hangs does not hold it. Only the caller's abort unblocks a pop that is
   * already sent; at the end of the time the pop ends by itself, so the wait needs no `CLIENT UNBLOCK` to run out.
   */
  async wait(queues: readonly string[] | undefined, options: QueueWaitOptions): Promise<void> {
    if (queues !== undefined) for (const queue of queues) assertQueueName(queue);
    const deadline = performance.now() + Math.min(options.seconds * 1000, MAX_TIMER);
    const { seconds, signal } = options;
    if (!(seconds > 0) || signal?.aborted) return;
    // `halt` ends the preparation (connect, registry, what is due, the id) at the caller's abort or at the time.
    const halt = new AbortController();
    const onHalt = () => halt.abort();
    signal?.addEventListener('abort', onHalt, { once: true });
    const timer = setTimeout(onHalt, Math.min(seconds * 1000, MAX_TIMER));
    timer.unref();
    const work = this.#watch(queues, deadline, halt.signal, signal);
    // Settled by the halt whatever the work is doing; the work ends in the background.
    work.catch(() => {});
    const halted = new Promise<void>((resolve) => halt.signal.addEventListener('abort', () => resolve(), { once: true }));
    try {
      await Promise.race([work, halted]);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onHalt);
    }
  }

  /**
   * The work of `wait`. After a halt it opens nothing and sends nothing more: every step looks at the signal first. A marker the
   * pop took is put back at every end except in two cases: it is past once what is due has been asked (a job there would have been
   * claimable), and a marker still unexamined is put back too. The caller's claim goes on with the chain when it returns for a job.
   */
  async #watch(queues: readonly string[] | undefined, deadline: number, halt: AbortSignal, abort: AbortSignal | undefined): Promise<void> {
    const [redis, { nextDue, wake }] = await Promise.all([this.#connection(), loadScripts()]);
    if (halt.aborted) return;
    const watched = queues ?? (await this.#registry(redis));
    if (halt.aborted) return;
    if (watched.length === 0) return sleep(deadline - performance.now(), halt);
    const keys = watched.map((queue) => this.#keys(redis, queue));
    const markers = keys.map(({ marker }) => marker);
    const due = keys.flatMap(({ list, delayed, reserved }) => [list, delayed, reserved]);
    // Per marker key the earliest score taken: `wake` only moves a marker earlier.
    const held = new Map<string, number>();
    try {
      while (!halt.aborted) {
        // What is claimable is asked of Redis after every wake, never worked out from a marker's score: the pusher's clock may differ.
        const next = await redis.run<string | null>(nextDue, due);
        if (halt.aborted) break;
        const now = this.#clock.now();
        for (const [key, score] of held) if (score <= now) held.delete(key);
        // Redis writes an infinite score as `inf` (nothing is due) or `-inf` (due now, as `migrate` takes it).
        const at = next === '-inf' ? Number.NEGATIVE_INFINITY : Number(next);
        const dueAt = typeof next === 'string' && at < Number.POSITIVE_INFINITY ? at : undefined;
        if (dueAt !== undefined && dueAt - now <= 0) return;
        if (!(deadline - performance.now() > 0)) return;
        const popped = await this.#block(redis, markers, deadline, dueAt, halt, abort);
        if (popped) held.set(popped[0], Math.min(held.get(popped[0]) ?? Number.POSITIVE_INFINITY, Number(popped[2])));
      }
    } finally {
      for (const [key, score] of held) await redis.run(wake, [key], [score]).catch(() => {});
    }
  }

  /**
   * `BZPOPMIN` on a connection that is not shared; it returns when a marker was taken or the time ran out. The time it blocks is
   * worked out here, after the connection answered, from what is left of the wait and of the time until something is due, so the
   * server ends the pop by itself. The caller's abort unblocks it (`CLIENT UNBLOCK`, from the normal connection); the end of the
   * wait's time does not. The connection is pooled again once its pop settled; one that failed its health check, that did not
   * answer before the halt, whose pop could not be unblocked or is still blocked a moment after its time, is destroyed instead:
   * closing it gracefully would wait for the pop.
   */
  async #block(
    redis: RedisConnection,
    markers: string[],
    deadline: number,
    dueAt: number | undefined,
    halt: AbortSignal,
    abort: AbortSignal | undefined,
  ): Promise<[string, string, number | string] | undefined> {
    if (halt.aborted) return undefined;
    const blocking = this.#idle.pop() ?? redis.duplicate();
    let settled = false;
    let discard = false;
    let onAbort: (() => void) | undefined;
    let hung: NodeJS.Timeout | undefined;
    // Before the pop is sent, a halt leaves the connection in an unknown state (the question may never be answered): it is dropped.
    const dropOnHalt = () => {
      discard = true;
      void blocking.destroy().catch(() => {});
    };
    halt.addEventListener('abort', dropOnHalt, { once: true });
    try {
      // Asked every time: a connection that reconnected in the pool has another id.
      const id = Number(await blocking.command(['CLIENT', 'ID']));
      halt.removeEventListener('abort', dropOnHalt);
      if (halt.aborted) return undefined;
      const remaining = Math.min(deadline - performance.now(), dueAt === undefined ? Number.POSITIVE_INFINITY : dueAt - this.#clock.now(), MAX_TIMER - POP_GRACE);
      if (!(remaining > 0)) return undefined;
      // Never 0 (which would block forever): at least a millisecond.
      const milliseconds = Math.max(1, Math.ceil(remaining));
      const pop = blocking.command<[string, string, number | string] | null>(['BZPOPMIN', ...markers, String(milliseconds / 1000)]);
      onAbort = () => {
        void unblock(redis, id, () => settled).then((unblocked) => {
          // Settled meanwhile: the connection went back to the pool, or was closed there; it is not this handler's to close.
          if (unblocked || settled) return;
          discard = true;
          void blocking.destroy().catch(() => {});
        });
      };
      abort?.addEventListener('abort', onAbort, { once: true });
      // The server ends the pop at its timeout; one that is not over a moment later is stuck.
      hung = setTimeout(() => {
        if (settled) return;
        discard = true;
        void blocking.destroy().catch(() => {});
      }, Math.min(milliseconds + POP_GRACE, MAX_TIMER));
      hung.unref();
      let popped: Awaited<typeof pop>;
      try {
        popped = await pop;
      } finally {
        settled = true;
      }
      return Array.isArray(popped) ? popped : undefined;
    } catch (error) {
      // An error reply of the server leaves a healthy connection; a lost socket does not. A health check tells them apart, no error class.
      discard ||= !(await blocking.command(['PING']).then(
        () => true,
        () => false,
      ));
      throw error;
    } finally {
      settled = true;
      clearTimeout(hung);
      halt.removeEventListener('abort', dropOnHalt);
      if (onAbort) abort?.removeEventListener('abort', onAbort);
      if (discard) void blocking.destroy().catch(() => {});
      else if (!this.#idle.includes(blocking)) this.#idle.push(blocking);
    }
  }

  async size(queue: string): Promise<number> {
    assertQueueName(queue);
    const [redis, { size }] = await Promise.all([this.#connection(), loadScripts()]);
    const keys = this.#keys(redis, queue);
    return Number(await redis.run(size, [keys.list, keys.delayed, keys.reserved]));
  }

  async counts(queue: string): Promise<QueueCounts> {
    assertQueueName(queue);
    const redis = await this.#connection();
    const keys = this.#keys(redis, queue);
    const [ready, delayed, reserved] = await Promise.all([
      redis.command<number>(['LLEN', keys.list]),
      redis.command<number>(['ZCARD', keys.delayed]),
      redis.command<number>(['ZCARD', keys.reserved]),
    ]);
    return { ready: Number(ready), delayed: Number(delayed), reserved: Number(reserved) };
  }

  async queues(): Promise<string[]> {
    const redis = await this.#connection();
    return (await redis.command<string[]>(['SMEMBERS', redis.key('queues')])).filter((queue) => !isReservedName(queue)).sort();
  }

  #keys(redis: RedisConnection, queue: string) {
    const list = redis.key(`queues:${queue}`);
    return { list, delayed: `${list}:delayed`, reserved: `${list}:reserved`, marker: redis.key(`queues-wake:${queue}`) };
  }
}

/** When a job queued `delaySeconds` from `now` is available (epoch ms). A delay that is not a finite number never reaches the scripts: Redis would store half of the push. */
function availableAt(now: number, delaySeconds: number): number {
  const at = now + Math.round(delaySeconds * 1000);
  if (!Number.isFinite(at)) throw new QueueError(`A delay must be a finite number of seconds, not ${delaySeconds}.`);
  return at;
}

/** The claimed member a job came from — `<id>:<attempts>:<payload>`, attempts as claimed (the claim's token). */
function member(job: ReservedJob): string {
  return `${job.id}:${job.attempts}:${job.payload}`;
}

/** @internal Splits a claimed member `<id>:<attempts>:<payload>`; the payload is opaque to the driver. */
export function parseMember(value: string): { id: string; attempts: number; payload: string } {
  const first = value.indexOf(':');
  const second = value.indexOf(':', first + 1);
  return { id: value.slice(0, first), attempts: Number(value.slice(first + 1, second)), payload: value.slice(second + 1) };
}

/** The longest a timer runs: a larger delay overflows the Node timer. A pop is held to it less `POP_GRACE`, so its guard timer fits and the loop asks Redis again. */
const MAX_TIMER = 2 ** 31 - 1;

/**
 * How long after its timeout (ms) a blocking pop may still be open before its connection counts as stuck. Only for a half-open socket:
 * a server that stalls (a large script, a snapshot) must not cost a healthy connection, nor a marker.
 */
const POP_GRACE = 5000;

/** How often `CLIENT UNBLOCK` is sent before a pop counts as stuck: it can reach the server before the pop does. */
const UNBLOCK_ATTEMPTS = 40;

/** Unblocks the blocking command of client `id` until it settled; false when it did not in time or the command failed. */
async function unblock(redis: RedisConnection, id: number, settled: () => boolean): Promise<boolean> {
  try {
    for (let attempt = 0; attempt < UNBLOCK_ATTEMPTS && !settled(); attempt++) {
      if (Number(await redis.command(['CLIENT', 'UNBLOCK', id])) === 1) return true;
      await sleep(25);
    }
  } catch {
    return false;
  }
  return settled();
}

/** Resolves after `milliseconds`, or at once when `signal` aborts. */
function sleep(milliseconds: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, Math.min(milliseconds, MAX_TIMER));
    // The shutdown of a process that only sleeps here is not held up by the timer.
    timer.unref();
    signal?.addEventListener('abort', done, { once: true });
  });
}
