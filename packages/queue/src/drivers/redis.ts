import { SystemClock, type Clock } from '@marmeon/core';
import type { RedisConnection, RedisScript } from '@marmeon/redis';
import { withAvailableAt, type QueueCounts, type QueuedPush, type QueueDriver, type ReleaseOptions, type ReservedJob } from '../driver.ts';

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

/** Claims the first job of one queue: due delayed jobs and expired claims back to the list, pop, count the attempt, record the claim. */
const CLAIM = `local function claim(list, delayed, reserved, now, expiry)
  migrate(delayed, list, now)
  migrate(reserved, list, now)
  local member = redis.call('lpop', list)
  if not member then return false end
  local id, attempts, payload = string.match(member, '^([^:]*):(%d+):(.*)$')
  if not id then id, attempts, payload = '?', '0', member end
  local claimed = id .. ':' .. (tonumber(attempts) + 1) .. ':' .. payload
  redis.call('zadd', reserved, expiry, claimed)
  return claimed
end
`;

/** Queues a member: into the list now, or into the delayed set until its time. And remembers the queue's name. */
const PUSH_ONE = `local function push(list, delayed, index, name, member, available, now)
  if tonumber(available) > tonumber(now) then
    redis.call('zadd', delayed, available, member)
  else
    redis.call('rpush', list, member)
  end
  redis.call('sadd', index, name)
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
  readonly size: RedisScript;
}
let scripts: Promise<Scripts> | undefined;

function loadScripts(): Promise<Scripts> {
  scripts ??= import('@marmeon/redis').then(({ defineRedisScript }) => ({
    // KEYS: list, delayed, queue index. ARGV: queue name, member, available at (ms), now (ms).
    push: defineRedisScript(
      'queue.push',
      `${PUSH_ONE}push(KEYS[1], KEYS[2], KEYS[3], ARGV[1], ARGV[2], ARGV[3], ARGV[4])
return 1`,
    ),
    // KEYS: queue index, then per job: its list and delayed set. ARGV: now (ms), then per job: queue name, member, available at (ms).
    pushMany: defineRedisScript(
      'queue.push-many',
      `${PUSH_ONE}local count = (#KEYS - 1) / 2
for i = 1, count do
  push(KEYS[2 * i], KEYS[2 * i + 1], KEYS[1], ARGV[3 * i - 1], ARGV[3 * i], ARGV[3 * i + 1], ARGV[1])
end
return count`,
    ),
    // KEYS: list, delayed, reserved. ARGV: now (ms), claim expiry (ms). The claim — migrate, pop, count the attempt,
    // record the claim — is one atomic step: two workers never pop the same member.
    reserve: defineRedisScript('queue.reserve', `${MIGRATE}${CLAIM}return claim(KEYS[1], KEYS[2], KEYS[3], ARGV[1], ARGV[2])`),
    // KEYS: list, delayed, reserved of each queue in turn. ARGV: now (ms), claim expiry (ms), the queue to try first (1-based).
    // Every queue in one call: from the start queue round to the one before it, the first claim wins — `{ queue, member }`.
    reserveAny: defineRedisScript(
      'queue.reserve-any',
      `${MIGRATE}${CLAIM}local count = #KEYS / 3
for step = 0, count - 1 do
  local queue = (tonumber(ARGV[3]) - 1 + step) % count + 1
  local claimed = claim(KEYS[3 * queue - 2], KEYS[3 * queue - 1], KEYS[3 * queue], ARGV[1], ARGV[2])
  if claimed then return { queue, claimed } end
end
return false`,
    ),
    // KEYS: reserved, queue index, then per next job: its list and delayed set. ARGV: member, now, then per next job:
    // queue name, member, available at. Acknowledged and the chain handed on together — only for this claim.
    ack: defineRedisScript(
      'queue.ack',
      `${PUSH_ONE}if redis.call('zrem', KEYS[1], ARGV[1]) == 0 then return 0 end
local count = (#KEYS - 2) / 2
for i = 1, count do
  push(KEYS[1 + 2 * i], KEYS[2 + 2 * i], KEYS[2], ARGV[3 * i], ARGV[3 * i + 1], ARGV[3 * i + 2], ARGV[2])
end
return 1`,
    ),
    // KEYS: reserved, delayed. ARGV: the claimed member, available at, the member to queue (the same, or with the attempt given
    // back). Back to the queue — only for this claim.
    release: defineRedisScript(
      'queue.release',
      `if redis.call('zrem', KEYS[1], ARGV[1]) == 0 then return 0 end
redis.call('zadd', KEYS[2], ARGV[2], ARGV[3])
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
 * the queues (`<prefix>queues`).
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
    await redis.run(push, [keys.list, keys.delayed, redis.key('queues')], [queue, `${id}:0:${payload}`, now + Math.round(delaySeconds * 1000), now]);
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
      keys.push(target.list, target.delayed);
      args.push(queue, `${crypto.randomUUID()}:0:${payload}`, now + Math.round(delaySeconds * 1000));
    }
    await redis.run(pushMany, keys, args);
  }

  async reserve(queues: readonly string[]): Promise<ReservedJob | undefined> {
    for (const queue of queues) assertQueueName(queue);
    const [redis, { reserve }] = await Promise.all([this.#connection(), loadScripts()]);
    for (const queue of queues) {
      const now = this.#clock.now();
      const keys = this.#keys(redis, queue);
      const member = await redis.run<string | null>(reserve, [keys.list, keys.delayed, keys.reserved], [now, now + this.#retryAfterSeconds * 1000]);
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
      const { list, delayed, reserved } = this.#keys(redis, queue);
      return [list, delayed, reserved];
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
      keys.push(target.list, target.delayed);
      args.push(push.queue, `${crypto.randomUUID()}:0:${push.payload}`, now + Math.round(push.delaySeconds * 1000));
    }
    return Number(await redis.run(ack, keys, args)) === 1;
  }

  async release(job: ReservedJob, delaySeconds: number, options: ReleaseOptions = {}): Promise<boolean> {
    assertQueueName(job.queue);
    const [redis, { release }] = await Promise.all([this.#connection(), loadScripts()]);
    const keys = this.#keys(redis, job.queue);
    const payload = options.availableAt === undefined ? job.payload : withAvailableAt(job.payload, options.availableAt);
    const back = `${job.id}:${options.refund ? job.attempts - 1 : job.attempts}:${payload}`;
    return Number(await redis.run(release, [keys.reserved, keys.delayed], [member(job), this.#clock.now() + Math.round(delaySeconds * 1000), back])) === 1;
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
    return { list, delayed: `${list}:delayed`, reserved: `${list}:reserved` };
  }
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
