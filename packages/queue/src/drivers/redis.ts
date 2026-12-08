import { SystemClock, type Clock } from '@marmeon/core';
import type { RedisConnection, RedisScript } from '@marmeon/redis';
import {
  BATCH_FORMAT,
  isCompositionId,
  type BatchState,
  newBatchProblem,
  readBatchState,
  refusalOf,
  settlementProblem,
  startBatch,
  toStoredBatch,
  toStoredState,
} from '../composition.ts';
import { QueueError } from '../registry.ts';
import { PRIORITY_LIMIT, priorityOf } from '../runner.ts';
import { longTimeout, MAX_TIMER_MS, sleep, timerSpan } from '../timers.ts';
import {
  availableAtOf,
  withReleaseFields,
  type StoredMember,
  type NewBatch,
  type PruneBatchesOptions,
  type PushOptions,
  type QueueComposition,
  type QueueCounts,
  type QueuedPush,
  type QueueDriver,
  type QueueWaitOptions,
  type ReleaseOptions,
  type ReservedJob,
  type Settlement,
  type StoredBatch,
  type StoredBatchState,
  type StoredPush,
  type StoredResult,
} from '../driver.ts';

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
 * Where a job with a priority other than 0 waits: the sorted set `<prefix>queues-priority:<queue>`, scored `priority * 2^42 + at`, `at`
 * being the millisecond the job became due. A priority of at most 1000 either way and an `at` below 2^42 (the year 2109) keep the score
 * exact (below 2^53), and since 0 <= at < 2^42 a score is negative exactly when the priority is. `at` is clamped into that range.
 */
const SCORE = `local function score(priority, at)
  return tonumber(priority) * 4398046511104 + math.min(math.max(tonumber(at), 0), 4398046511103)
end
`;

/**
 * The priority a queued member carries, 0 for none. It reads the top-level `priority` of the record in the payload with the rule of
 * `storedPriority` in runner.ts: a whole number from -1000 to 1000, not 0. A payload that is no JSON, no object, or has
 * the word only in its `data` counts as 0 — the job then waits in the list, as it did before priorities.
 * The decode is the cost of a claim that finds many due members, and it runs inside the atomic script, so a member is decoded only when it holds the text
 * `"priority":` and a digit (or `-` and a digit) — the form `JSON.stringify` writes for a number — which a record with no priority, or a data field `priority`
 * that is no number, does not. Three places where the script reads less than `JSON.parse` does, and each leaves the job in the list (priority 0): a record
 * written by hand with a space around that colon, a key whose letters are written as `\u` escapes
 * (`JSON.stringify` never writes one, and the prefilter skips such a record to save the decode), and a record nested more than 1000 levels (the depth `cjson`
 * stops at; the record is level 1). A lone surrogate written as an escape is the opposite case: `JSON.stringify` writes one for a string with a lone surrogate,
 * `JSON.parse` accepts it and `cjson` refuses it, so the escapes of surrogates are replaced by a space before the decode. That text feeds the decode only, never
 * what is stored. `cjson` also reads some number forms that `JSON.parse` refuses (`0x10`, `05`, `+5`, `5.`). The framework writes records with `JSON.stringify`,
 * which writes JSON numbers only, so only a record written by hand has one; the worker fails it as invalid wherever it waits, so where the script puts it only
 * decides when.
 */
const PRIORITY_OF = `local function priorityOf(member)
  if not string.find(member, '"priority":%-?%d') then return 0 end
  local payload = string.match(member, '^[^:]*:%d+:(.*)$')
  if not payload then return 0 end
  payload = string.gsub(payload, '\\\\u[dD][89a-fA-F]%x%x', '\\\\u0020')
  local ok, record = pcall(cjson.decode, payload)
  if not ok or type(record) ~= 'table' then return 0 end
  local priority = record.priority
  if type(priority) ~= 'number' or priority ~= priority or priority == 0 or math.abs(priority) > ${PRIORITY_LIMIT} or math.floor(priority) ~= priority then return 0 end
  return priority
end
`;

/**
 * Moves the due members of the sorted set `from` (score <= now) back to waiting — delayed jobs whose time has come, claimed jobs whose claim
 * expired (their worker died). A member with priority 0 goes to the end of the list `to`. One with another priority goes to `prio`, scored by when it
 * became due: a delayed job by its due time, a claim that expired (`lapsed`) by `now`, so it ends up behind the jobs of its priority that
 * were due before.
 */
const MIGRATE = `${SCORE}${PRIORITY_OF}local function migrate(from, to, prio, now, lapsed)
  local due = redis.call('zrangebyscore', from, '-inf', now, 'WITHSCORES')
  if #due == 0 then return end
  redis.call('zremrangebyrank', from, 0, #due / 2 - 1)
  local plain = {}
  for i = 1, #due, 2 do
    local priority = priorityOf(due[i])
    if priority == 0 then
      plain[#plain + 1] = due[i]
    else
      redis.call('zadd', prio, score(priority, lapsed and now or due[i + 1]), due[i])
    end
  end
  for i = 1, #plain, 100 do
    redis.call('rpush', to, unpack(plain, i, math.min(i + 99, #plain)))
  end
end
`;

/**
 * Refuses a queue with a key that holds a value of another type. Redis does not roll back a script that fails partway, so every script checks
 * every key it writes (pairs of key and type) before it writes anything: a refused script has changed nothing. It names the key, never a payload.
 */
const GUARD = `local function refuse(...)
  local keys = {...}
  for i = 1, #keys, 2 do
    local found = redis.call('type', keys[i]).ok
    if found ~= 'none' and found ~= keys[i + 1] then
      error('A key of this queue holds a value of another type: ' .. keys[i])
    end
  end
end
local function refuseWrite(list, delayed, prio, marker)
  refuse(list, 'list', delayed, 'zset', prio, 'zset', marker, 'zset')
end
local function refuseClaim(list, delayed, reserved, prio, marker)
  refuse(list, 'list', delayed, 'zset', reserved, 'zset', prio, 'zset', marker, 'zset')
end
`;

/**
 * Claims the first job of one queue: due delayed jobs and expired claims back to waiting, take (a negative priority first, then the list,
 * then a positive priority), count the attempt, record the claim, and set the wake marker again while jobs remain.
 */
const CLAIM = `${WAKE}local function claim(list, delayed, reserved, prio, marker, now, expiry)
  migrate(delayed, list, prio, now, false)
  migrate(reserved, list, prio, now, true)
  local member
  local head = redis.call('zrange', prio, 0, 0, 'WITHSCORES')
  if head[2] and tonumber(head[2]) < 0 then
    member = head[1]
    redis.call('zrem', prio, member)
  else
    member = redis.call('lpop', list)
    if not member then member = redis.call('zpopmin', prio)[1] end
  end
  if not member then return false end
  local id, attempts, payload = string.match(member, '^([^:]*):(%d+):(.*)$')
  if not id then id, attempts, payload = '?', '0', member end
  local claimed = id .. ':' .. (tonumber(attempts) + 1) .. ':' .. payload
  redis.call('zadd', reserved, expiry, claimed)
  -- More jobs waiting: wake the next worker too.
  if redis.call('llen', list) > 0 or redis.call('zcard', prio) > 0 then wake(marker, now) end
  return claimed
end
`;

/**
 * Queues a member: with a priority other than 0 and due, into the priority set; otherwise into the list now, or into the delayed set until
 * its time (a delayed job keeps its priority in its record; `migrate` reads it when the job is due). Remembers the queue's name and wakes
 * its waiting workers.
 */
const PUSH_ONE = `${WAKE}${SCORE}${GUARD}local function push(list, delayed, prio, marker, index, name, member, available, now, priority)
  if tonumber(available) > tonumber(now) then
    redis.call('zadd', delayed, available, member)
  elseif tonumber(priority) ~= 0 then
    redis.call('zadd', prio, score(priority, available), member)
  else
    redis.call('rpush', list, member)
  end
  redis.call('sadd', index, name)
  wake(marker, available)
end
`;

/**
 * The rules of a batch in Lua, mirroring `applyBatchEvent` in composition.ts rule by rule (`docs/drivers.md#counting-rules-of-a-batch`). The
 * script reads and writes numbers and text and never JSON: a batch is a hash of plain fields, a continuation is three fields of its own
 * (`then.queue`, `then.priority`, `then.payload`), and the member states are fields of a second hash (`pending`, `done` or `failed:<job>`).
 * A script that uses it checks the types of its keys first, so it refuses before it writes. The codes the scripts return for a refusal are
 * negative: -1 a stored batch this release cannot read, -2 a member state it does not know, -5 a batch that exists already.
 */
/** The one test of a continuation's payload that `plan` and `findBatch` share: the text of an object with fields, starting with a brace. A field that is missing reads as `false` in a script, which is no text. */
const PAYLOAD_FITS = `local function fitsPayload(payload)
  return type(payload) == 'string' and string.sub(payload, 1, 1) == '{' and not string.find(payload, '^{%s*}')
end
`;
const BATCH = `${PAYLOAD_FITS}local MAX = 9007199254740991
local HEX = '[0-9a-f]'
local UUID = string.rep(HEX, 8) .. '%-' .. string.rep(HEX, 4) .. '%-' .. string.rep(HEX, 4) .. '%-' .. string.rep(HEX, 4) .. '%-' .. string.rep(HEX, 12)
local function whole(value)
  if not value or #value > 16 or not string.find(value, '^%d+$') then return nil end
  local n = tonumber(value)
  if n > MAX then return nil end
  return n
end
local function written(n) return string.format('%.0f', n) end
local function readBatch(key)
  if redis.call('exists', key) == 0 then return nil end
  local f = redis.call('hmget', key, 'v', 'kind', 'total', 'pending', 'failed', 'allow', 'created', 'cancelled', 'finished', 'parentSettled', 'parentFailed')
  if f[1] ~= '1' then return false end
  local b = { kind = f[2], total = whole(f[3]), pending = whole(f[4]), failed = whole(f[5]), created = whole(f[7]) }
  if b.kind ~= 'batch' and b.kind ~= 'flow' then return false end
  if not b.total or not b.pending or not b.failed or not b.created or b.failed > b.pending then return false end
  if f[6] == '1' then b.allow = true elseif f[6] == '0' then b.allow = false else return false end
  if f[8] then
    b.cancelled = whole(f[8])
    if not b.cancelled then return false end
  end
  if f[9] then
    b.finished = whole(f[9])
    if not b.finished then return false end
  end
  if f[10] then
    b.parentSettled = whole(f[10])
    if not b.parentSettled then return false end
  end
  if f[11] then
    b.parentFailed = whole(f[11])
    if not b.parentFailed then return false end
  end
  return b
end
local function memberState(key, member)
  local value = redis.call('hget', key, member)
  if not value then return nil end
  if value == 'pending' or value == 'done' then return value end
  if string.find(value, '^failed:' .. UUID .. '$') then return 'failed' end
  return false
end
local function apply(b, event, member, now, added)
  local unknown = b.kind == 'flow' and member == nil
  local total, pending, failed, cancelled = b.total, b.pending, b.failed, b.cancelled
  local write, first
  if event == 'succeeded' or event == 'skipped' then
    if unknown or member == 'done' then return nil end
    if member == 'failed' then
      if failed < 1 or pending < 1 then return nil end
      failed = failed - 1
    elseif pending <= failed then
      return nil
    end
    write = 'done'
    pending = pending - 1
  elseif event == 'failed' then
    if unknown or (member ~= nil and member ~= 'pending') or failed >= pending then return nil end
    write = 'failed'
    first = b.failed == 0
    failed = failed + 1
    if not b.allow and cancelled == nil then cancelled = now end
  elseif event == 'cancelled' then
    if cancelled ~= nil or b.pending == b.failed then return nil end
    cancelled = now
  elseif event == 'added' then
    if b.kind == 'flow' or cancelled ~= nil or b.finished ~= nil or b.pending == b.failed or added < 1 then return nil end
    total = total + added
    pending = pending + added
  else
    return nil
  end
  local take = {}
  local ran = pending == failed
  if b.kind == 'batch' then
    if pending == 0 and cancelled == nil then take[#take + 1] = 'then' end
    if first then take[#take + 1] = 'catch' end
    if ran then take[#take + 1] = 'finally' end
  elseif cancelled ~= nil or (b.allow and ran) or (not b.allow and pending == 0) then
    take[#take + 1] = 'parent'
  end
  local finished = b.finished
  if finished == nil and ran then finished = now end
  return { total = total, pending = pending, failed = failed, cancelled = cancelled, finished = finished, write = write, take = take }
end
local function plan(key, take, conts)
  local payloads = {}
  for _, name in ipairs(take) do
    local queue = redis.call('hget', key, name .. '.queue')
    if queue then
      local payload = redis.call('hget', key, name .. '.payload')
      local priority = redis.call('hget', key, name .. '.priority') or '0'
      local cont = conts[name]
      if not fitsPayload(payload) or not cont or cont.queue ~= queue or cont.priority ~= priority then return false end
      payloads[name] = payload
    end
  end
  return payloads
end
local function store(key, applied, payloads, conts, index, nowText)
  local fields = { 'total', written(applied.total), 'pending', written(applied.pending), 'failed', written(applied.failed) }
  if applied.cancelled ~= nil then fields[#fields + 1] = 'cancelled'; fields[#fields + 1] = written(applied.cancelled) end
  if applied.finished ~= nil then fields[#fields + 1] = 'finished'; fields[#fields + 1] = written(applied.finished) end
  redis.call('hset', key, unpack(fields))
  for _, name in ipairs(applied.take) do
    local payload = payloads[name]
    if payload then
      local cont = conts[name]
      redis.call('hdel', key, name .. '.queue', name .. '.priority', name .. '.payload')
      push(cont.keys[1], cont.keys[2], cont.keys[4], cont.keys[3], index, cont.queue, cont.id .. ':0:{"availableAt":' .. nowText .. ',' .. string.sub(payload, 2), nowText, nowText, cont.priority)
    end
  end
end
local kc, ac = 0, 0
local function key()
  kc = kc + 1
  return KEYS[kc]
end
local function arg()
  ac = ac + 1
  return ARGV[ac]
end
local function targets()
  local list = key()
  local delayed = key()
  local marker = key()
  local prio = key()
  return { list, delayed, marker, prio }
end
local function continuations(n)
  local conts = {}
  for _ = 1, n do
    local cont = {}
    local name = arg()
    cont.queue = arg()
    cont.priority = arg()
    cont.id = arg()
    cont.keys = targets()
    conts[name] = cont
  end
  return conts
end
local function refuseContinuations(conts)
  for _, cont in pairs(conts) do refuseWrite(cont.keys[1], cont.keys[2], cont.keys[4], cont.keys[3]) end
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
  readonly clear: RedisScript;
  readonly settle: RedisScript;
  readonly createBatches: RedisScript;
  readonly findBatch: RedisScript;
  readonly stateBatch: RedisScript;
  readonly cancelBatch: RedisScript;
  readonly addToBatch: RedisScript;
  readonly batchResults: RedisScript;
  readonly pruneBatch: RedisScript;
  readonly reopenParent: RedisScript;
  readonly pruneResults: RedisScript;
}
let scripts: Promise<Scripts> | undefined;

function loadScripts(): Promise<Scripts> {
  scripts ??= import('@marmeon/redis').then(({ defineRedisScript }) => ({
    // KEYS: list, delayed, queue index, wake marker, priority set. ARGV: queue name, member, available at (ms), now (ms), priority.
    push: defineRedisScript(
      'queue.push',
      `${PUSH_ONE}refuse(KEYS[3], 'set')
refuseWrite(KEYS[1], KEYS[2], KEYS[5], KEYS[4])
push(KEYS[1], KEYS[2], KEYS[5], KEYS[4], KEYS[3], ARGV[1], ARGV[2], ARGV[3], ARGV[4], ARGV[5])
return 1`,
    ),
    // KEYS: queue index, then per job: its list, delayed set, wake marker and priority set. ARGV: now (ms), then per job: queue name, member,
    // available at (ms), priority.
    pushMany: defineRedisScript(
      'queue.push-many',
      `${PUSH_ONE}local count = (#KEYS - 1) / 4
refuse(KEYS[1], 'set')
for i = 1, count do
  refuseWrite(KEYS[4 * i - 2], KEYS[4 * i - 1], KEYS[4 * i + 1], KEYS[4 * i])
end
for i = 1, count do
  push(KEYS[4 * i - 2], KEYS[4 * i - 1], KEYS[4 * i + 1], KEYS[4 * i], KEYS[1], ARGV[4 * i - 2], ARGV[4 * i - 1], ARGV[4 * i], ARGV[1], ARGV[4 * i + 1])
end
return count`,
    ),
    // KEYS: list, delayed, reserved, wake marker, priority set. ARGV: now (ms), claim expiry (ms). The claim — migrate, pop, count the attempt,
    // record the claim — is one atomic step: two workers never pop the same member.
    reserve: defineRedisScript(
      'queue.reserve',
      `${GUARD}${MIGRATE}${CLAIM}refuseClaim(KEYS[1], KEYS[2], KEYS[3], KEYS[5], KEYS[4])
return claim(KEYS[1], KEYS[2], KEYS[3], KEYS[5], KEYS[4], ARGV[1], ARGV[2])`,
    ),
    // KEYS: list, delayed, reserved, wake marker, priority set of each queue in turn. ARGV: now (ms), claim expiry (ms), the queue to try first (1-based).
    // Every queue in one call: from the start queue round to the one before it, the first claim wins — `{ queue, member }`.
    reserveAny: defineRedisScript(
      'queue.reserve-any',
      `${GUARD}${MIGRATE}${CLAIM}local count = #KEYS / 5
for queue = 1, count do
  refuseClaim(KEYS[5 * queue - 4], KEYS[5 * queue - 3], KEYS[5 * queue - 2], KEYS[5 * queue], KEYS[5 * queue - 1])
end
for step = 0, count - 1 do
  local queue = (tonumber(ARGV[3]) - 1 + step) % count + 1
  local claimed = claim(KEYS[5 * queue - 4], KEYS[5 * queue - 3], KEYS[5 * queue - 2], KEYS[5 * queue], KEYS[5 * queue - 1], ARGV[1], ARGV[2])
  if claimed then return { queue, claimed } end
end
return false`,
    ),
    // KEYS: reserved, queue index, then per next job: its list, delayed set, wake marker and priority set. ARGV: member, now, then per next
    // job: queue name, member, available at, priority. Acknowledged and the chain handed on together — only for this claim.
    ack: defineRedisScript(
      'queue.ack',
      `${PUSH_ONE}local count = (#KEYS - 2) / 4
if count > 0 then refuse(KEYS[2], 'set') end
for i = 1, count do
  refuseWrite(KEYS[4 * i - 1], KEYS[4 * i], KEYS[4 * i + 2], KEYS[4 * i + 1])
end
if redis.call('zrem', KEYS[1], ARGV[1]) == 0 then return 0 end
for i = 1, count do
  push(KEYS[4 * i - 1], KEYS[4 * i], KEYS[4 * i + 2], KEYS[4 * i + 1], KEYS[2], ARGV[4 * i - 1], ARGV[4 * i], ARGV[4 * i + 1], ARGV[2], ARGV[4 * i + 2])
end
return 1`,
    ),
    // KEYS: reserved, delayed, wake marker. ARGV: the claimed member, available at, the member to queue (the same, or with the attempt
    // given back). Back to the queue — only for this claim.
    release: defineRedisScript(
      'queue.release',
      `${WAKE}${GUARD}refuse(KEYS[1], 'zset', KEYS[2], 'zset', KEYS[3], 'zset')
if redis.call('zrem', KEYS[1], ARGV[1]) == 0 then return 0 end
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
    // KEYS: list, delayed, reserved, priority set of each queue in turn. When something there is claimable next: '0' when the list or the
    // priority set holds a job, else the earliest score of a delayed or reserved set (the time it is due) — or false.
    nextDue: defineRedisScript(
      'queue.next-due',
      `local earliest = false
for i = 1, #KEYS, 4 do
  if redis.call('llen', KEYS[i]) > 0 or redis.call('zcard', KEYS[i + 3]) > 0 then return '0' end
  for j = i + 1, i + 2 do
    local first = redis.call('zrange', KEYS[j], 0, 0, 'WITHSCORES')
    if first[2] and (not earliest or tonumber(first[2]) < tonumber(earliest)) then earliest = first[2] end
  end
end
return earliest`,
    ),
    // KEYS: wake marker. ARGV: time (ms). Puts the marker back, only when earlier than the one there.
    wake: defineRedisScript(
      'queue.wake',
      `${WAKE}wake(KEYS[1], ARGV[1])
return 1`,
    ),
    // KEYS: list, delayed, reserved, priority set.
    size: defineRedisScript(
      'queue.size',
      `return redis.call('llen', KEYS[1]) + redis.call('zcard', KEYS[2]) + redis.call('zcard', KEYS[3]) + redis.call('zcard', KEYS[4])`,
    ),
    // KEYS: list, delayed, priority set. Drops the waiting jobs of every priority and the delayed jobs, never a claimed one (the reserved set
    // stays untouched, also its expired claims); returns how many. One script, so no claim runs between the count and the unlink. The queue's
    // index entry and wake marker stay: a worker the marker wakes finds nothing and waits again.
    clear: defineRedisScript(
      'queue.clear',
      `${GUARD}refuse(KEYS[1], 'list', KEYS[2], 'zset', KEYS[3], 'zset')
local count = redis.call('llen', KEYS[1]) + redis.call('zcard', KEYS[2]) + redis.call('zcard', KEYS[3])
redis.call('unlink', KEYS[1], KEYS[2], KEYS[3])
return count`,
    ),
    // The acknowledgement or failure of a job with a settlement: the claim, the next jobs of a chain, the counting of the job's member, the
    // continuations that became due and the result, in one step — only while this claim is held, and nothing is written when a check
    // refuses. KEYS: reserved, queue index, result index, then (with a batch) the batch hash, its failed hash, its members hash and its
    // results hash, then (with a parent flow) its batch hash, then (with a result) the result key, then 4 keys (list, delayed, wake marker, priority set) for each continuation a
    // reading before the script found and for each next job. ARGV: the claimed member, now (ms), the outcome ('' for none, else
    // succeeded, skipped or failed), the job's member id, its job id, the batch id, whether a batch block follows (1/0), whether a result
    // follows (1/0), whether a parent flow follows (0 none, 1 its parent ended, 2 its parent failed), the number of continuations, the number of next jobs; then (with a result) its id, its expiry (ms, whole), the
    // milliseconds it lives (0: none), its JSON without the closing brace, whether that JSON names its batch (1/0); then per
    // continuation: its name, its queue, its priority as stored, a fresh job id; then per next job: queue name, member, available at, priority.
    // Returns 1, 0 when the claim is not held, -1 for a batch this release cannot read, -2 for a member state it does not know.
    settle: defineRedisScript(
      'queue.settle',
      `${PUSH_ONE}${BATCH}local reserved = key()
local index = key()
local resultIndex = key()
local claim = arg()
local nowText = arg()
local outcome = arg()
local member = arg()
local job = arg()
local batchId = arg()
local hasBlock = arg() == '1'
local hasResult = arg() == '1'
local parentMode = arg()
local hasParent = parentMode ~= '0'
local nConts = tonumber(arg())
local nNext = tonumber(arg())
local now = tonumber(nowText)
local batchKey, failedKey, membersKey, resultsKey
if hasBlock then
  batchKey = key()
  failedKey = key()
  membersKey = key()
  resultsKey = key()
end
local parentKey
if hasParent then parentKey = key() end
local result
if hasResult then
  result = { key = key() }
  result.id = arg()
  result.at = arg()
  result.px = arg()
  result.head = arg()
  result.explicit = arg() == '1'
end
local conts = continuations(nConts)
local nexts = {}
for i = 1, nNext do
  local n = {}
  n.queue = arg()
  n.member = arg()
  n.available = arg()
  n.priority = arg()
  n.keys = targets()
  nexts[i] = n
end
refuse(reserved, 'zset', index, 'set', resultIndex, 'zset')
if hasBlock then refuse(batchKey, 'hash', failedKey, 'hash', membersKey, 'hash', resultsKey, 'hash') end
if hasParent then refuse(parentKey, 'hash') end
if hasResult then refuse(result.key, 'string') end
refuseContinuations(conts)
for _, n in ipairs(nexts) do refuseWrite(n.keys[1], n.keys[2], n.keys[4], n.keys[3]) end
if not redis.call('zscore', reserved, claim) then return 0 end
local parent
if hasParent then
  parent = readBatch(parentKey)
  if parent == false then return -3 end
end
local b, applied, payloads
if hasBlock then
  b = readBatch(batchKey)
  if outcome ~= '' and b == false then return -1 end
  if b == false then b = nil end
  if outcome ~= '' and b then
    local state = memberState(membersKey, member)
    if state == false then return -2 end
    applied = apply(b, outcome, state, now, 0)
    if applied then
      payloads = plan(batchKey, applied.take, conts)
      if not payloads then return -1 end
    end
  end
end
redis.call('zrem', reserved, claim)
for _, n in ipairs(nexts) do
  push(n.keys[1], n.keys[2], n.keys[4], n.keys[3], index, n.queue, n.member, n.available, nowText, n.priority)
end
-- The end of a flow's parent (mode 1) is noted once, a failure of it (mode 2) every time, with the acknowledgement or the failure.
if parent and parent.kind == 'flow' then
  if parentMode == '1' and parent.parentSettled == nil then redis.call('hset', parentKey, 'parentSettled', nowText) end
  if parentMode == '2' then redis.call('hset', parentKey, 'parentFailed', nowText) end
end
if applied then
  store(batchKey, applied, payloads, conts, index, nowText)
  if applied.write == 'done' then
    redis.call('hset', membersKey, member, 'done')
    redis.call('hdel', failedKey, member)
  elseif applied.write == 'failed' then
    redis.call('hset', membersKey, member, 'failed:' .. job)
    redis.call('hset', failedKey, member, job)
  end
end
if result then
  local value = result.head
  if outcome ~= '' and b and b.kind == 'flow' and not result.explicit then value = value .. ',"batch":"' .. batchId .. '"' end
  value = value .. '}'
  -- Only a member of a flow keeps its result past its expiry, in the flow's results hash; any other result is listed in the index until a prune.
  if b and b.kind == 'flow' and redis.call('hexists', membersKey, result.id) == 1 then
    redis.call('hset', resultsKey, result.id, result.at .. ' ' .. value)
  else
    redis.call('zadd', resultIndex, result.at, result.id)
  end
  if tonumber(result.px) > 0 then redis.call('set', result.key, value, 'PX', result.px) end
end
return 1`,
    ),
    // Creates batches and queues jobs, all or nothing. KEYS: queue index, batch index, then per batch its hash, members hash and order list,
    // then 4 keys (list, delayed, wake marker, priority set) per job. ARGV: now (ms), the number of batches, the number of jobs; per batch: its
    // id, its created time, the number of field/value pairs and the pairs, the number of members and per member its id and its order entry;
    // per job: queue name, member, available at, priority. Returns the number of batches, or -5 when one exists already.
    createBatches: defineRedisScript(
      'queue.create-batches',
      `${PUSH_ONE}${BATCH}local index = key()
local batches = key()
local nowText = arg()
local nBatches = tonumber(arg())
local nJobs = tonumber(arg())
local created = {}
for i = 1, nBatches do
  local batch = { hash = key(), members = key(), order = key() }
  batch.id = arg()
  batch.created = arg()
  batch.fields = {}
  for j = 1, tonumber(arg()) * 2 do batch.fields[j] = arg() end
  batch.ids = {}
  batch.entries = {}
  for j = 1, tonumber(arg()) do
    batch.ids[j] = arg()
    batch.entries[j] = arg()
  end
  created[i] = batch
end
local jobs = {}
for i = 1, nJobs do
  local n = {}
  n.queue = arg()
  n.member = arg()
  n.available = arg()
  n.priority = arg()
  n.keys = targets()
  jobs[i] = n
end
refuse(index, 'set', batches, 'zset')
for _, batch in ipairs(created) do refuse(batch.hash, 'hash', batch.members, 'hash', batch.order, 'list') end
for _, n in ipairs(jobs) do refuseWrite(n.keys[1], n.keys[2], n.keys[4], n.keys[3]) end
for _, batch in ipairs(created) do
  if redis.call('exists', batch.hash) == 1 then return -5 end
end
for _, batch in ipairs(created) do
  for j = 1, #batch.fields, 100 do redis.call('hset', batch.hash, unpack(batch.fields, j, math.min(j + 99, #batch.fields))) end
  redis.call('zadd', batches, batch.created, batch.id)
  for j = 1, #batch.ids, 100 do
    local pending = {}
    for k = j, math.min(j + 99, #batch.ids) do
      pending[#pending + 1] = batch.ids[k]
      pending[#pending + 1] = 'pending'
    end
    redis.call('hset', batch.members, unpack(pending))
    redis.call('rpush', batch.order, unpack(batch.entries, j, math.min(j + 99, #batch.ids)))
  end
end
for _, n in ipairs(jobs) do
  push(n.keys[1], n.keys[2], n.keys[4], n.keys[3], index, n.queue, n.member, n.available, nowText, n.priority)
end
return nBatches`,
    ),
    // KEYS: batch hash, its failed hash, its order list, its members hash. Reads the batch as one step: false when there is none, else the fields
    // v, kind, name, total, pending, failed, allow, created, cancelled and finished, the failed hash (member, job, ...), the members of a flow in order, the queue and
    // priority of each continuation (then, catch, finally, parent) and a verdict on each continuation's payload: 1 fits, 0 none, -1 broken (the test `plan` applies).
    findBatch: defineRedisScript(
      'queue.find-batch',
      `${PAYLOAD_FITS}if redis.call('exists', KEYS[1]) == 0 then return false end
local verdicts = {}
for _, name in ipairs({ 'then', 'catch', 'finally', 'parent' }) do
  local payload = redis.call('hget', KEYS[1], name .. '.payload')
  -- A field that is not there reads as false in a script, so 0 (none) is what a missing payload gives.
  verdicts[#verdicts + 1] = fitsPayload(payload) and 1 or (payload and -1 or 0)
end
return {
  redis.call('hmget', KEYS[1], 'v', 'kind', 'name', 'total', 'pending', 'failed', 'allow', 'created', 'cancelled', 'finished', 'parentSettled', 'parentFailed'),
  redis.call('hgetall', KEYS[2]),
  redis.call('lrange', KEYS[3], 0, -1),
  redis.call('hmget', KEYS[1], 'then.queue', 'then.priority', 'catch.queue', 'catch.priority', 'finally.queue', 'finally.priority', 'parent.queue', 'parent.priority'),
  verdicts,
  -- Only a flow's members hash is read: a batch's holds the members that ended, which can be many and which nothing reads.
  redis.call('hget', KEYS[1], 'kind') == 'flow' and redis.call('hgetall', KEYS[4]) or {},
}`,
    ),
    // KEYS: batch hash. Reads what `findBatch` reads of the batch itself and no more: the fields, the queue and priority of each continuation and the verdicts. Never the failed hash,
    // the order list or the members hash, which grow with the jobs; false when there is no batch.
    stateBatch: defineRedisScript(
      'queue.state-batch',
      `${PAYLOAD_FITS}if redis.call('exists', KEYS[1]) == 0 then return false end
local verdicts = {}
for _, name in ipairs({ 'then', 'catch', 'finally', 'parent' }) do
  local payload = redis.call('hget', KEYS[1], name .. '.payload')
  verdicts[#verdicts + 1] = fitsPayload(payload) and 1 or (payload and -1 or 0)
end
return {
  redis.call('hmget', KEYS[1], 'v', 'kind', 'name', 'total', 'pending', 'failed', 'allow', 'created', 'cancelled', 'finished', 'parentSettled', 'parentFailed'),
  redis.call('hmget', KEYS[1], 'then.queue', 'then.priority', 'catch.queue', 'catch.priority', 'finally.queue', 'finally.priority', 'parent.queue', 'parent.priority'),
  verdicts,
}`,
    ),
    // KEYS: queue index, batch hash, then 4 keys per continuation the reading before the script found. ARGV: now (ms), the number of
    // continuations, then per continuation: name, queue, priority as stored, a fresh job id. Returns 1 for a cancel, 0 when nothing changed,
    // -1 for a batch this release cannot read.
    cancelBatch: defineRedisScript(
      'queue.cancel-batch',
      `${PUSH_ONE}${BATCH}local index = key()
local batchKey = key()
local nowText = arg()
local now = tonumber(nowText)
local conts = continuations(tonumber(arg()))
refuse(index, 'set', batchKey, 'hash')
refuseContinuations(conts)
local b = readBatch(batchKey)
if b == nil then return 0 end
if b == false then return -1 end
local applied = apply(b, 'cancelled', nil, now, 0)
if not applied then return 0 end
local payloads = plan(batchKey, applied.take, conts)
if not payloads then return -1 end
store(batchKey, applied, payloads, conts, index, nowText)
return 1`,
    ),
    // KEYS: batch hash. Clears the failure of a flow's parent. Returns 1 for a stored flow (marked or not), 0 for no batch or a plain batch, -1 for a batch this release cannot read.
    reopenParent: defineRedisScript(
      'queue.reopen-parent',
      `${PUSH_ONE}${BATCH}local batchKey = key()
refuse(batchKey, 'hash')
local b = readBatch(batchKey)
if b == nil then return 0 end
if b == false then return -1 end
if b.kind ~= 'flow' then return 0 end
redis.call('hdel', batchKey, 'parentFailed')
return 1`,
    ),
    // KEYS: queue index, batch hash, then 4 keys per continuation, then 4 keys per job. ARGV: now (ms), the number of jobs, the number of
    // continuations, then per continuation: name, queue, priority as stored, a fresh job id; then per job: queue name, member, available at,
    // priority. Counts and queues the jobs. Returns 1, 0 when nothing changed, -1 for a batch this release cannot read.
    addToBatch: defineRedisScript(
      'queue.add-to-batch',
      `${PUSH_ONE}${BATCH}local index = key()
local batchKey = key()
local nowText = arg()
local now = tonumber(nowText)
local nJobs = tonumber(arg())
local conts = continuations(tonumber(arg()))
local jobs = {}
for i = 1, nJobs do
  local n = {}
  n.queue = arg()
  n.member = arg()
  n.available = arg()
  n.priority = arg()
  n.keys = targets()
  jobs[i] = n
end
refuse(index, 'set', batchKey, 'hash')
refuseContinuations(conts)
for _, n in ipairs(jobs) do refuseWrite(n.keys[1], n.keys[2], n.keys[4], n.keys[3]) end
local b = readBatch(batchKey)
if b == nil then return 0 end
if b == false then return -1 end
local applied = apply(b, 'added', nil, now, nJobs)
if not applied then return 0 end
local payloads = plan(batchKey, applied.take, conts)
if not payloads then return -1 end
store(batchKey, applied, payloads, conts, index, nowText)
for _, n in ipairs(jobs) do
  push(n.keys[1], n.keys[2], n.keys[4], n.keys[3], index, n.queue, n.member, n.available, nowText, n.priority)
end
return 1`,
    ),
    // KEYS: batch hash, its results hash, its order list. Returns { the members in order, the results (member, "<expiry> <JSON>", ...) } of a
    // flow, read in one step so that a prune of the flow cannot come between them; 0 for no flow or no batch, -1 for a batch this release cannot read.
    batchResults: defineRedisScript(
      'queue.batch-results',
      `${PUSH_ONE}${BATCH}refuse(KEYS[1], 'hash', KEYS[2], 'hash', KEYS[3], 'list')
local b = readBatch(KEYS[1])
if b == nil then return 0 end
if b == false then return -1 end
if b.kind ~= 'flow' then return 0 end
return { redis.call('lrange', KEYS[3], 0, -1), redis.call('hgetall', KEYS[2]) }`,
    ),
    // Removes one batch if it is due, with everything it keeps, in one step. KEYS: batch index, batch hash, failed hash, members hash,
    // results hash, order list, then the result key of each result id of the flow. ARGV: batch id, now (ms), finished-before, cancelled-before,
    // unfinished-before, failed-before ('' for none), then the result ids. Returns { 1 removed, 0 stays, 2 gone from the index only; the number of expired results it held } — a batch this
    // release cannot read stays.
    pruneBatch: defineRedisScript(
      'queue.prune-batch',
      `${PUSH_ONE}${BATCH}local batches = key()
local batchKey = key()
local failedKey = key()
local membersKey = key()
local resultsKey = key()
local orderKey = key()
local id = arg()
local now = tonumber(arg())
local finishedBefore = tonumber(arg())
local cancelledBefore = tonumber(arg())
local unfinishedBefore = tonumber(arg())
local failedBefore = tonumber(arg())
refuse(batches, 'zset', batchKey, 'hash', failedKey, 'hash', membersKey, 'hash', resultsKey, 'hash', orderKey, 'list')
local b = readBatch(batchKey)
if b == nil then
  redis.call('zrem', batches, id)
  return { 2, 0 }
end
if b == false then return { 0, 0 } end
local due = false
local decided = false
if b.kind == 'flow' then
  -- A flow goes with its parent: by finishedBefore from the parent's end, by failedBefore from its last failure; while the parent has not ended, only as an unfinished batch.
  if b.parentSettled ~= nil then
    decided = true
    due = finishedBefore ~= nil and b.parentSettled < finishedBefore
  elseif b.parentFailed ~= nil then
    decided = true
    due = failedBefore ~= nil and b.parentFailed < failedBefore
  end
elseif b.finished ~= nil then
  decided = true
  local before = failedBefore
  if b.pending == 0 or b.cancelled ~= nil then before = finishedBefore end
  due = before ~= nil and b.finished < before
end
if not decided then
  due = (b.cancelled ~= nil and cancelledBefore ~= nil and b.cancelled < cancelledBefore) or (unfinishedBefore ~= nil and b.created < unfinishedBefore)
end
if not due then return { 0, 0 } end
local expired = 0
local keysFrom, argsFrom = kc, ac
for i = 1, #KEYS - keysFrom do
  local entry = redis.call('hget', resultsKey, ARGV[argsFrom + i])
  local at = entry and tonumber(string.match(entry, '^(%-?%d+) '))
  if at and at <= now then
    expired = expired + 1
    redis.call('del', KEYS[keysFrom + i])
  end
end
redis.call('del', batchKey, failedKey, membersKey, resultsKey, orderKey)
redis.call('zrem', batches, id)
return { 1, expired }`,
    ),
    // Removes results that expired. KEYS: result index, then the result key of each id. ARGV: now (ms), then the ids. Returns how many.
    pruneResults: defineRedisScript(
      'queue.prune-results',
      `${GUARD}refuse(KEYS[1], 'zset')
local removed = 0
for i = 2, #KEYS do
  local score = redis.call('zscore', KEYS[1], ARGV[i])
  if score and tonumber(score) <= tonumber(ARGV[1]) then
    redis.call('zrem', KEYS[1], ARGV[i])
    redis.call('del', KEYS[i])
    removed = removed + 1
  end
end
return removed`,
    ),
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
 * Jobs with a priority other than 0 wait in the sorted set `<prefix>queues-priority:<queue>` instead of the list; a claim takes a
 * negative priority first, then the list, then a positive priority (see `docs/queues.md#priorities`).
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

  async priorities(): Promise<boolean> {
    return true;
  }

  async push(queue: string, payload: string, delaySeconds: number, options: PushOptions = {}): Promise<string> {
    assertQueueName(queue);
    const priority = priorityOf(options.priority);
    const [redis, { push }] = await Promise.all([this.#connection(), loadScripts()]);
    const id = crypto.randomUUID();
    const now = this.#clock.now();
    const keys = this.#keys(redis, queue);

    await redis.run(
      push,
      [keys.list, keys.delayed, redis.key('queues'), keys.marker, keys.priority],
      [queue, `${id}:0:${payload}`, availableAtOf(now, delaySeconds), now, priority],
    );

    return id;
  }

  /** All jobs in ONE script call: every member is queued, or none (a script is atomic). */
  async pushMany(entries: readonly QueuedPush[]): Promise<void> {
    if (entries.length === 0) return;
    for (const { queue } of entries) assertQueueName(queue);
    // Every priority is checked before the script runs: one bad entry queues none.
    const priorities = entries.map(({ priority }) => priorityOf(priority));
    const [redis, { pushMany }] = await Promise.all([this.#connection(), loadScripts()]);
    const now = this.#clock.now();
    const keys = [redis.key('queues')];
    const args: (string | number)[] = [now];

    for (const [index, { queue, payload, delaySeconds }] of entries.entries()) {
      const target = this.#keys(redis, queue);

      keys.push(target.list, target.delayed, target.marker, target.priority);
      args.push(queue, `${crypto.randomUUID()}:0:${payload}`, availableAtOf(now, delaySeconds), priorities[index]!);
    }

    await redis.run(pushMany, keys, args);
  }

  async reserve(queues: readonly string[]): Promise<ReservedJob | undefined> {
    for (const queue of queues) assertQueueName(queue);
    const [redis, { reserve }] = await Promise.all([this.#connection(), loadScripts()]);

    for (const queue of queues) {
      const now = this.#clock.now();
      const keys = this.#keys(redis, queue);
      const member = await redis.run<string | null>(
        reserve,
        [keys.list, keys.delayed, keys.reserved, keys.marker, keys.priority],
        [now, now + this.#retryAfterSeconds * 1000],
      );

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
      const { list, delayed, reserved, marker, priority } = this.#keys(redis, queue);

      return [list, delayed, reserved, marker, priority];
    });
    const now = this.#clock.now();
    const claimed = await redis.run<[number, string] | null>(reserveAny, keys, [
      now,
      now + this.#retryAfterSeconds * 1000,
      Math.max(after, 0) + 1,
    ]);

    if (!Array.isArray(claimed)) return this.#forget();
    const queue = queues[Number(claimed[0]) - 1]!;

    this.#last = queue;
    const { id, attempts, payload } = parseMember(claimed[1]);

    return { id, queue, payload, attempts, reservedAt: now };
  }

  /** The registry's queues, at most a second old (sorted, like `queues()`, without the names the driver refuses). */
  async #registry(redis: RedisConnection): Promise<string[]> {
    if (this.#known && performance.now() - this.#known.at < 1000) return this.#known.queues;
    const queues = (await redis.command<string[]>(['SMEMBERS', redis.key('queues')]))
      .filter((queue) => !isReservedName(queue))
      .sort();

    this.#known = { queues, at: performance.now() };

    return queues;
  }

  /** No job in any queue: ask the registry again next time — a new queue is taken in the next round. */
  #forget(): undefined {
    this.#known = undefined;

    return undefined;
  }

  async ack(job: ReservedJob, next: readonly QueuedPush[] = [], settlement?: Settlement): Promise<boolean> {
    assertQueueName(job.queue);
    for (const push of next) assertQueueName(push.queue);
    const priorities = next.map((push) => priorityOf(push.priority));
    const problem = settlementProblem(settlement);

    if (problem !== undefined) throw new QueueError(`${problem} The job stays claimed.`);
    if (settlement?.batch !== undefined || settlement?.result !== undefined || settlement?.parentOf !== undefined)
      return this.#settle(job, next, priorities, settlement, false);
    const [redis, { ack }] = await Promise.all([this.#connection(), loadScripts()]);
    const now = this.#clock.now();
    const keys = [this.#keys(redis, job.queue).reserved, redis.key('queues')];
    const args: (string | number)[] = [member(job), now];

    for (const [index, push] of next.entries()) {
      const target = this.#keys(redis, push.queue);

      keys.push(target.list, target.delayed, target.marker, target.priority);
      args.push(
        push.queue,
        `${crypto.randomUUID()}:0:${push.payload}`,
        availableAtOf(now, push.delaySeconds),
        priorities[index]!,
      );
    }

    return Number(await redis.run(ack, keys, args)) === 1;
  }

  async release(job: ReservedJob, delaySeconds: number, options: ReleaseOptions = {}): Promise<boolean> {
    assertQueueName(job.queue);
    const [redis, { release }] = await Promise.all([this.#connection(), loadScripts()]);
    const keys = this.#keys(redis, job.queue);
    const payload = withReleaseFields(job.payload, options);
    const back = `${job.id}:${options.refund ? job.attempts - 1 : job.attempts}:${payload}`;

    return (
      Number(
        await redis.run(
          release,
          [keys.reserved, keys.delayed, keys.marker],
          [member(job), availableAtOf(this.#clock.now(), delaySeconds), back],
        ),
      ) === 1
    );
  }

  async fail(job: ReservedJob, settlement?: Settlement): Promise<boolean> {
    assertQueueName(job.queue);
    const problem = settlementProblem(settlement);

    if (problem !== undefined) throw new QueueError(`${problem} The job stays claimed.`);
    if (settlement?.batch !== undefined || settlement?.result !== undefined || settlement?.parentOf !== undefined)
      return this.#settle(job, [], [], settlement, true);
    const redis = await this.#connection();

    return Number(await redis.command(['ZREM', this.#keys(redis, job.queue).reserved, member(job)])) === 1;
  }

  async composition(): Promise<QueueComposition> {
    return this.#composition;
  }

  async extend(job: ReservedJob): Promise<boolean> {
    assertQueueName(job.queue);
    const [redis, { extend }] = await Promise.all([this.#connection(), loadScripts()]);

    return (
      Number(
        await redis.run(
          extend,
          [this.#keys(redis, job.queue).reserved],
          [member(job), this.#clock.now() + this.#retryAfterSeconds * 1000],
        ),
      ) === 1
    );
  }

  /**
   * Blocks until a job may be claimable on a watched queue, for at most `seconds`: a job waits in a list or the priority set, a delayed job is due, or a
   * claim expired. A push, a release and a claim that leaves jobs behind write the queue's wake marker, which only tells a blocked
   * wait to look again. `queues` undefined watches the queues the registry knows when the wait starts: a queue that is new, or a
   * push by a process that writes no marker while a wait is blocked, is seen at the latest after `seconds`. The blocking pop runs on
   * a connection of its own (see {@link RedisConnection.duplicate}). The wait resolves at the latest at its time, and at once on an
   * abort, whatever Redis is doing — a connection that hangs does not hold it. Only the caller's abort unblocks a pop that is
   * already sent; at the end of the time the pop ends by itself, so the wait needs no `CLIENT UNBLOCK` to run out.
   */
  async wait(queues: readonly string[] | undefined, options: QueueWaitOptions): Promise<void> {
    if (queues !== undefined) for (const queue of queues) assertQueueName(queue);
    const { seconds, signal } = options;

    if (!(seconds > 0) || signal?.aborted) return;
    // `seconds` may be `Infinity` from a caller of its own: the wait then lasts the longest a timer holds, and the loop asks again.
    const span = timerSpan(Math.min(seconds * 1000, MAX_TIMER_MS));
    const deadline = performance.now() + span;
    // `halt` ends the preparation (connect, registry, what is due, the id) at the caller's abort or at the time.
    const halt = new AbortController();
    const onHalt = () => halt.abort();

    signal?.addEventListener('abort', onHalt, { once: true });
    const timer = longTimeout(onHalt, span, { unref: true });
    const work = this.#watch(queues, deadline, halt.signal, signal);

    // Settled by the halt whatever the work is doing; the work ends in the background.
    work.catch(() => {});
    const halted = new Promise<void>((resolve) => halt.signal.addEventListener('abort', () => resolve(), { once: true }));

    try {
      await Promise.race([work, halted]);
    } finally {
      timer.clear();
      signal?.removeEventListener('abort', onHalt);
    }
  }

  /**
   * The work of `wait`. After a halt it opens nothing and sends nothing more: every step looks at the signal first. A marker the
   * pop took is put back at every end except in two cases: it is past once what is due has been asked (a job there would have been
   * claimable), and a marker still unexamined is put back too. The caller's claim goes on with the chain when it returns for a job.
   */
  async #watch(
    queues: readonly string[] | undefined,
    deadline: number,
    halt: AbortSignal,
    abort: AbortSignal | undefined,
  ): Promise<void> {
    const [redis, { nextDue, wake }] = await Promise.all([this.#connection(), loadScripts()]);

    if (halt.aborted) return;
    const watched = queues ?? (await this.#registry(redis));

    if (halt.aborted) return;
    if (watched.length === 0) return sleep(deadline - performance.now(), halt, { unref: true });
    const keys = watched.map((queue) => this.#keys(redis, queue));
    const markers = keys.map(({ marker }) => marker);
    const due = keys.flatMap(({ list, delayed, reserved, priority }) => [list, delayed, reserved, priority]);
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
    let hung: { clear(): void } | undefined;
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
      const remaining = Math.min(
        deadline - performance.now(),
        dueAt === undefined ? Number.POSITIVE_INFINITY : dueAt - this.#clock.now(),
        MAX_TIMER_MS - POP_GRACE,
      );

      if (!(remaining > 0)) return undefined;
      // Never 0 (which would block forever): at least a millisecond.
      const milliseconds = Math.max(1, Math.ceil(remaining));
      const pop = blocking.command<[string, string, number | string] | null>([
        'BZPOPMIN',
        ...markers,
        String(milliseconds / 1000),
      ]);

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
      hung = longTimeout(
        () => {
          if (settled) return;
          discard = true;
          void blocking.destroy().catch(() => {});
        },
        milliseconds + POP_GRACE,
        { unref: true },
      );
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
      hung?.clear();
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

    return Number(await redis.run(size, [keys.list, keys.delayed, keys.reserved, keys.priority]));
  }

  async clear(queue: string): Promise<number> {
    assertQueueName(queue);
    const [redis, { clear }] = await Promise.all([this.#connection(), loadScripts()]);
    const keys = this.#keys(redis, queue);

    return Number(await redis.run(clear, [keys.list, keys.delayed, keys.priority]));
  }

  async counts(queue: string): Promise<QueueCounts> {
    assertQueueName(queue);
    const redis = await this.#connection();
    const keys = this.#keys(redis, queue);
    const [waiting, prioritized, delayed, reserved] = await Promise.all([
      redis.command<number>(['LLEN', keys.list]),
      redis.command<number>(['ZCARD', keys.priority]),
      redis.command<number>(['ZCARD', keys.delayed]),
      redis.command<number>(['ZCARD', keys.reserved]),
    ]);

    return { ready: Number(waiting) + Number(prioritized), delayed: Number(delayed), reserved: Number(reserved) };
  }

  async queues(): Promise<string[]> {
    const redis = await this.#connection();

    return (await redis.command<string[]>(['SMEMBERS', redis.key('queues')])).filter((queue) => !isReservedName(queue)).sort();
  }

  #keys(redis: RedisConnection, queue: string) {
    const list = redis.key(`queues:${queue}`);

    return {
      list,
      delayed: `${list}:delayed`,
      reserved: `${list}:reserved`,
      marker: redis.key(`queues-wake:${queue}`),
      priority: redis.key(`queues-priority:${queue}`),
    };
  }

  /** The keys of the batch `id`, built from nothing but a UUID: an id that is not one never reaches a key. */
  #batchKeys(redis: RedisConnection, id: string) {
    if (!isCompositionId(id)) throw new TypeError('The keys of a batch are built from a UUID.');
    const hash = redis.key(`queues-batch:${id}`);

    return {
      hash,
      failed: `${hash}:failed`,
      results: `${hash}:results`,
      order: `${hash}:order`,
      members: redis.key(`queues-batch-members:${id}`),
    };
  }

  #resultKey(redis: RedisConnection, id: string): string {
    if (!isCompositionId(id)) throw new TypeError('The key of a result is built from a UUID.');

    return redis.key(`queues-result:${id}`);
  }

  /** The time the batch scripts work with: a whole number of milliseconds, since it is written into job records as text. */
  #now(): number {
    return Math.floor(this.#clock.now());
  }

  /**
   * The continuations a batch owes, read before a script runs: their queues are fixed when the batch is created, and the script takes the keys
   * of those queues from here (the script checks that what it reads is what was read here). A batch of another format version has none: the script refuses it.
   */
  async #continuations(redis: RedisConnection, hash: string): Promise<Candidate[]> {
    const fields = await redis.command<(string | null)[]>([
      'HMGET',
      hash,
      'v',
      ...CONTINUATIONS.flatMap((name) => [`${name}.queue`, `${name}.priority`]),
    ]);

    if (fields[0] !== null && fields[0] !== String(BATCH_FORMAT)) return [];
    const found: Candidate[] = [];

    for (const [index, name] of CONTINUATIONS.entries()) {
      const queue = fields[1 + 2 * index];

      if (queue === null || queue === undefined) continue;
      found.push(checkedContinuation(name, queue, fields[2 + 2 * index] ?? '0'));
    }

    return found;
  }

  /** The keys (list, delayed set, wake marker, priority set of each) and the arguments (name, queue, priority, a fresh job id) the batch scripts take for the continuations. */
  #targets(redis: RedisConnection, candidates: readonly Candidate[]): { keys: string[]; args: string[] } {
    const keys: string[] = [];
    const args: string[] = [];

    for (const { name, queue, priority } of candidates) {
      const target = this.#keys(redis, queue);

      keys.push(target.list, target.delayed, target.marker, target.priority);
      args.push(name, queue, priority, crypto.randomUUID());
    }

    return { keys, args };
  }

  /** `ack` and `fail` with a settlement: the claim, the chain, the counting, the continuations and the result in one script. */
  async #settle(
    job: ReservedJob,
    next: readonly QueuedPush[],
    priorities: readonly number[],
    settlement: Settlement,
    failing: boolean,
  ): Promise<boolean> {
    const { batch, result, parentOf } = settlement;
    const [redis, { settle }] = await Promise.all([this.#connection(), loadScripts()]);
    const now = this.#now();
    const id = batch?.id ?? result?.batch;
    const block = id === undefined ? undefined : this.#batchKeys(redis, id);
    // A continuation that cannot be read is a batch this release cannot count, as the script below would find: the same refusal.
    const candidates =
      batch === undefined || block === undefined
        ? []
        : await this.#continuations(redis, block.hash).catch((error: unknown) => Promise.reject(refusalOf(error)));
    const continuations = this.#targets(redis, candidates);
    const keys = [this.#keys(redis, job.queue).reserved, redis.key('queues'), redis.key('queues-results')];
    const args: (string | number)[] = [
      member(job),
      now,
      batch?.outcome ?? '',
      batch?.member ?? '',
      batch?.job ?? '',
      id ?? '',
      block === undefined ? 0 : 1,
      result === undefined ? 0 : 1,
      parentOf === undefined ? 0 : failing ? 2 : 1,
      candidates.length,
      next.length,
    ];

    if (block !== undefined) keys.push(block.hash, block.failed, block.members, block.results);
    if (parentOf !== undefined) keys.push(this.#batchKeys(redis, parentOf).hash);
    if (result !== undefined) {
      keys.push(this.#resultKey(redis, result.id));
      const life = Math.ceil(result.expiresAt - now);

      // A result that has expired already is listed (or kept with its flow) but never written as a key: SET refuses a time of 0 or less.
      // Redis keeps the key a moment longer than the result lives, so that its own clock never ends a result earlier than `expiresAt` says; `result` compares the time.
      args.push(
        result.id,
        clampTime(result.expiresAt),
        life >= 1 ? Math.min(life + RESULT_GRACE_MS, Number.MAX_SAFE_INTEGER) : 0,
        storedResultHead(result),
        result.batch === undefined ? 0 : 1,
      );
    }

    keys.push(...continuations.keys);
    args.push(...continuations.args);
    for (const [index, push] of next.entries()) {
      const target = this.#keys(redis, push.queue);

      keys.push(target.list, target.delayed, target.marker, target.priority);
      args.push(
        push.queue,
        `${crypto.randomUUID()}:0:${push.payload}`,
        availableAtOf(now, push.delaySeconds),
        priorities[index]!,
      );
    }

    const code = Number(await redis.run(settle, keys, args));

    if (code === -3) throw refusalOf(refusal(-1, parentOf));
    if (code < 0) throw refusalOf(refusal(code, id));

    return code === 1;
  }

  /**
   * Refuses a continuation the settlement, cancel and add scripts would refuse: a queue without a payload that fits (the script's own test: the text of an object with fields),
   * a queue name the driver cannot use, or a priority out of range. It refuses a payload without a queue as well, which the scripts only skip: an extra fail-closed rule of `find`,
   * so a worker never runs the members of a batch it cannot count.
   * `verdicts` holds, per continuation, 1 for a payload that fits, 0 for none and -1 for one that is broken.
   */
  #readContinuations(id: string, fields: readonly (string | null)[], verdicts: readonly number[]): void {
    for (const [index, name] of CONTINUATIONS.entries()) {
      const queue = fields[2 * index];
      const verdict = Number(verdicts[index]);

      if (queue === null || queue === undefined) {
        if (verdict !== 0)
          throw new QueueError(
            `The stored batch ${id} cannot be read: the ${name} has a payload and no queue. Nothing was changed.`,
          );
        continue;
      }

      if (verdict !== 1)
        throw new QueueError(
          `The stored batch ${id} cannot be read: the ${name} has a queue and no payload that is a job record. Nothing was changed.`,
        );
      checkedContinuation(name, queue, fields[2 * index + 1] ?? '0');
    }
  }

  /** A batch as `find` reports it, or a `QueueError` for a stored structure this release cannot read. */
  #read(id: string, scalars: readonly (string | null)[]): BatchState {
    const [v, kind, name, total, pending, failed, allow, created, cancelled, finished, parentSettled, parentFailed] = scalars;
    const count = (text: string | null | undefined) =>
      text === null || text === undefined ? undefined : /^\d{1,16}$/.test(text) ? Number(text) : text;
    const read = readBatchState({
      v: count(v),
      id,
      kind,
      name: name ?? undefined,
      totalJobs: count(total),
      pendingJobs: count(pending),
      failedJobs: count(failed),
      allowFailures: allow === '1' ? true : allow === '0' ? false : allow,
      createdAt: count(created),
      cancelledAt: count(cancelled),
      finishedAt: count(finished),
      parentSettledAt: count(parentSettled),
      parentFailedAt: count(parentFailed),
    });

    if (read.state === undefined)
      throw new QueueError(`The stored batch ${id} cannot be read: ${read.reason}. Nothing was changed.`);

    return read.state;
  }

  readonly #composition: QueueComposition = {
    create: async (batches: readonly NewBatch[], jobs: readonly QueuedPush[]) => {
      const seen = new Set<string>();

      for (const batch of batches) {
        const problem = newBatchProblem(batch);

        if (problem !== undefined) throw new QueueError(problem);
        if (seen.has(batch.id)) throw new QueueError(`The batch ${batch.id} exists already.`);
        seen.add(batch.id);
        for (const name of CONTINUATIONS) {
          const continuation = batch[name];

          if (continuation !== undefined) assertContinuation(continuation);
        }
      }

      for (const { queue } of jobs) assertQueueName(queue);
      const priorities = jobs.map(({ priority }) => priorityOf(priority));
      const [redis, { createBatches }] = await Promise.all([this.#connection(), loadScripts()]);
      const now = this.#now();
      const available = jobs.map(({ delaySeconds }) => availableAtOf(now, delaySeconds));
      const keys = [redis.key('queues'), redis.key('queues-batches')];
      const batchArgs: (string | number)[] = [];
      const pushKeys: string[] = [];
      const pushArgs: (string | number)[] = [];
      let pushes = 0;
      const add = (queue: string, member: string, availableAt: number, priority: number) => {
        const target = this.#keys(redis, queue);

        pushKeys.push(target.list, target.delayed, target.marker, target.priority);
        pushArgs.push(queue, member, availableAt, priority);
        pushes++;
      };

      for (const batch of batches) {
        const { state, push, members } = startBatch(batch, now);
        const target = this.#batchKeys(redis, state.id);

        keys.push(target.hash, target.members, target.order);
        const fields = batchFields(state);

        batchArgs.push(state.id, state.createdAt, fields.length / 2, ...fields, members.length);
        for (const { member: id, job } of members) batchArgs.push(id, `${id}:${job}`);
        for (const continuation of push)
          add(
            continuation.queue,
            `${crypto.randomUUID()}:0:${withAvailableAt(continuation.payload, now)}`,
            now,
            priorityOf(continuation.priority),
          );
      }

      for (const [index, job] of jobs.entries())
        add(job.queue, `${crypto.randomUUID()}:0:${job.payload}`, available[index]!, priorities[index]!);
      const code = Number(
        await redis.run(createBatches, [...keys, ...pushKeys], [now, batches.length, pushes, ...batchArgs, ...pushArgs]),
      );

      if (code === -5) throw new QueueError('A batch exists already. Nothing was created.');
      if (code < 0) throw refusal(code, undefined);
    },

    find: async (id: string): Promise<StoredBatch | undefined> => {
      if (!isCompositionId(id)) return undefined;
      const [redis, { findBatch }] = await Promise.all([this.#connection(), loadScripts()]);
      const keys = this.#batchKeys(redis, id);
      const found = await redis.run<[(string | null)[], string[], string[], (string | null)[], number[], string[]] | null>(
        findBatch,
        [keys.hash, keys.failed, keys.order, keys.members],
      );

      if (!Array.isArray(found)) return undefined;
      const state = this.#read(id, found[0]);

      this.#readContinuations(id, found[3], found[4]);
      const failed = new Map<string, string>();

      for (let index = 0; index + 1 < found[1].length; index += 2) failed.set(found[1][index]!, found[1][index + 1]!);
      if (state.kind === 'batch') return toStoredBatch(state, [...failed.values()].toSorted(), undefined);
      const ended = new Map<string, string>();

      for (let index = 0; index + 1 < found[5].length; index += 2) ended.set(found[5][index]!, found[5][index + 1]!);
      const members = found[2].map((entry): StoredMember => {
        if (entry.length < 38 || entry[36] !== ':' || !isCompositionId(entry.slice(0, 36)))
          throw new QueueError(
            `The stored batch ${id} cannot be read: a member of the flow is not an id and a job name. Nothing was changed.`,
          );
        const memberId = entry.slice(0, 36);
        const stored = ended.get(memberId);

        // A state this release does not know counts as not ended: a caller that compensates for work then treats the job as possibly running.
        return {
          id: memberId,
          job: entry.slice(37),
          state:
            stored === 'done'
              ? 'done'
              : stored?.startsWith('failed:') === true && isCompositionId(stored.slice(7))
                ? 'failed'
                : 'pending',
        };
      });

      return toStoredBatch(
        state,
        members.flatMap((entry) => failed.get(entry.id) ?? []),
        members,
      );
    },

    state: async (id: string): Promise<StoredBatchState | undefined> => {
      if (!isCompositionId(id)) return undefined;
      const [redis, { stateBatch }] = await Promise.all([this.#connection(), loadScripts()]);
      const found = await redis.run<[(string | null)[], (string | null)[], number[]] | null>(stateBatch, [
        this.#batchKeys(redis, id).hash,
      ]);

      if (!Array.isArray(found)) return undefined;
      try {
        const state = this.#read(id, found[0]);

        this.#readContinuations(id, found[1], found[2]);

        return toStoredState(state);
      } catch (error) {
        throw refusalOf(error);
      }
    },

    cancel: async (id: string): Promise<boolean> => {
      if (!isCompositionId(id)) return false;
      const [redis, { cancelBatch }] = await Promise.all([this.#connection(), loadScripts()]);
      const keys = this.#batchKeys(redis, id);
      const candidates = await this.#continuations(redis, keys.hash);
      const continuations = this.#targets(redis, candidates);
      const code = Number(
        await redis.run(
          cancelBatch,
          [redis.key('queues'), keys.hash, ...continuations.keys],
          [this.#now(), candidates.length, ...continuations.args],
        ),
      );

      if (code < 0) throw refusal(code, id);

      return code === 1;
    },

    reopenParent: async (id: string): Promise<boolean> => {
      if (!isCompositionId(id)) return false;
      const [redis, { reopenParent }] = await Promise.all([this.#connection(), loadScripts()]);
      const code = Number(await redis.run(reopenParent, [this.#batchKeys(redis, id).hash], []));

      if (code < 0) throw refusalOf(refusal(code, id));

      return code === 1;
    },

    add: async (id: string, jobs: readonly QueuedPush[]): Promise<boolean> => {
      if (!isCompositionId(id)) return false;
      for (const { queue } of jobs) assertQueueName(queue);
      const priorities = jobs.map(({ priority }) => priorityOf(priority));
      const [redis, { addToBatch }] = await Promise.all([this.#connection(), loadScripts()]);
      const now = this.#now();
      const available = jobs.map(({ delaySeconds }) => availableAtOf(now, delaySeconds));
      const keys = this.#batchKeys(redis, id);
      const candidates = await this.#continuations(redis, keys.hash);
      const continuations = this.#targets(redis, candidates);
      const jobKeys: string[] = [];
      const jobArgs: (string | number)[] = [];

      for (const [index, job] of jobs.entries()) {
        const target = this.#keys(redis, job.queue);

        jobKeys.push(target.list, target.delayed, target.marker, target.priority);
        jobArgs.push(job.queue, `${crypto.randomUUID()}:0:${job.payload}`, available[index]!, priorities[index]!);
      }

      const code = Number(
        await redis.run(
          addToBatch,
          [redis.key('queues'), keys.hash, ...continuations.keys, ...jobKeys],
          [now, jobs.length, candidates.length, ...continuations.args, ...jobArgs],
        ),
      );

      if (code < 0) throw refusal(code, id);

      return code === 1;
    },

    result: async (id: string): Promise<StoredResult | undefined> => {
      if (!isCompositionId(id)) return undefined;
      const redis = await this.#connection();
      const text = await redis.command<string | null>(['GET', this.#resultKey(redis, id)]);
      const stored = typeof text === 'string' ? parseStoredResult(text) : undefined;

      return stored !== undefined && stored.id === id && stored.expiresAt > this.#clock.now() ? stored : undefined;
    },

    results: async (batch: string): Promise<StoredResult[]> => {
      if (!isCompositionId(batch)) return [];
      const [redis, { batchResults }] = await Promise.all([this.#connection(), loadScripts()]);
      const keys = this.#batchKeys(redis, batch);
      const found = await redis.run<[string[], string[]] | number>(batchResults, [keys.hash, keys.results, keys.order]);

      if (Array.isArray(found)) {
        const [members, flat] = found;
        // A hash keeps no order: the flow's member list, read in the same script, does — and only its members' results count.
        const order = new Map(members.map((entry, index) => [entry.slice(0, 36), index] as const));
        const results: StoredResult[] = [];

        for (let index = 0; index + 1 < flat.length; index += 2) {
          const field = flat[index]!;

          if (!order.has(field)) continue;
          const text = flat[index + 1]!.slice(flat[index + 1]!.indexOf(' ') + 1);
          const stored = parseStoredResult(text);

          // A member's entry that cannot be read is no job that kept no result: it comes back with no job name, which no class reads, so a parent that wants it is told.
          results.push(
            stored !== undefined && stored.id === field && stored.batch === batch
              ? stored
              : { id: field, job: '', value: text, expiresAt: 0, batch },
          );
        }

        return results.toSorted((a, b) => order.get(a.id)! - order.get(b.id)!);
      }

      if (Number(found) < 0) throw refusal(Number(found), batch);

      return [];
    },

    prune: async (options: PruneBatchesOptions): Promise<{ batches: number; results: number }> => {
      const cutoffs = [options.finishedBefore, options.cancelledBefore, options.unfinishedBefore, options.failedBefore];

      if (
        ![options.now, ...cutoffs].every(
          (time, at) => (time === undefined && at > 0) || (Number.isSafeInteger(time) && time! >= 0),
        )
      )
        throw new QueueError('Pruning takes whole epoch milliseconds of 0 or more.');
      const [redis, { pruneBatch, pruneResults }] = await Promise.all([this.#connection(), loadScripts()]);
      let batches = 0;
      let results = 0;
      // Every batch that is due was created before the latest of its cutoffs, so the pages stop there.
      const ceiling = Math.max(...cutoffs.filter((cutoff): cutoff is number => cutoff !== undefined));

      if (Number.isFinite(ceiling)) {
        const index = redis.key('queues-batches');
        const cutoffArgs = cutoffs.map((cutoff) => cutoff ?? '');

        // A page of batches that stay keeps its place: the next page starts behind them.
        for (let offset = 0; ;) {
          const page = await redis.command<string[]>([
            'ZRANGEBYSCORE',
            index,
            '-inf',
            `(${ceiling}`,
            'LIMIT',
            offset,
            PRUNE_PAGE,
          ]);
          let kept = 0;

          for (const id of page) {
            if (!isCompositionId(id)) {
              kept++;
              continue;
            }

            const keys = this.#batchKeys(redis, id);
            const held = (await redis.command<string[]>(['HKEYS', keys.results])).filter(isCompositionId);
            const [removed, expired] = await redis.run<[number, number]>(
              pruneBatch,
              [
                index,
                keys.hash,
                keys.failed,
                keys.members,
                keys.results,
                keys.order,
                ...held.map((result) => this.#resultKey(redis, result)),
              ],
              [id, options.now, ...cutoffArgs, ...held],
            );

            if (Number(removed) === 1) {
              batches++;
              results += Number(expired);
            } else if (Number(removed) === 0) {
              kept++;
            }
          }

          if (page.length < PRUNE_PAGE) break;
          offset += kept;
        }
      }

      const index = redis.key('queues-results');

      for (;;) {
        const page = await redis.command<string[]>(['ZRANGEBYSCORE', index, '-inf', options.now, 'LIMIT', 0, PRUNE_PAGE]);
        const valid = page.filter(isCompositionId);
        const invalid = page.filter((id) => !isCompositionId(id));

        if (invalid.length > 0) await redis.command(['ZREM', index, ...invalid]);
        const removed =
          valid.length === 0
            ? 0
            : Number(
                await redis.run(pruneResults, [index, ...valid.map((id) => this.#resultKey(redis, id))], [options.now, ...valid]),
              );

        results += removed;
        // A page that removed nothing would be asked again forever.
        if (page.length < PRUNE_PAGE || (removed === 0 && invalid.length === 0)) break;
      }

      return { batches, results };
    },
  };
}

const CONTINUATIONS = ['then', 'catch', 'finally', 'parent'] as const;

/** A continuation as the batch hash stores it, refused with a `QueueError` unless its queue is a name the driver can use and its priority a whole number in range. */
function checkedContinuation(name: Candidate['name'], queue: string, priority: string): Candidate {
  const named = queueNameProblem(queue);

  if (named !== undefined) throw new QueueError(`${named} The stored ${name} of a batch names it. Nothing was changed.`);
  if (!/^-?\d+$/.test(priority))
    throw new QueueError(`The stored priority of the ${name} of a batch is not a whole number. Nothing was changed.`);
  priorityOf(Number(priority));

  return { name, queue, priority };
}

/** A continuation a batch still owes, as the reading before a script found it: the priority is the text stored. */
interface Candidate {
  readonly name: (typeof CONTINUATIONS)[number];
  readonly queue: string;
  readonly priority: string;
}

/** How many batches or results one page of a prune holds. */
const PRUNE_PAGE = 100;

/** How long (ms) the key of a result outlives its `expiresAt`. */
const RESULT_GRACE_MS = 1000;

/** The format of the result a queue keeps under `queues-result:<id>`: the key's own `v`, apart from the envelope in `value`. */
const RESULT_FORMAT = 1;

/** A time as a whole number a sorted set scores exactly. */
function clampTime(time: number): number {
  return Math.min(Math.max(Math.ceil(time), -Number.MAX_SAFE_INTEGER), Number.MAX_SAFE_INTEGER);
}

/**
 * The JSON of a stored result without its closing brace: a script closes it, after it added the batch the result belongs to when the job
 * settled a flow's member. A JSON encoder runs here, never in Lua.
 */
function storedResultHead(result: NonNullable<Settlement['result']>): string {
  return JSON.stringify({
    v: RESULT_FORMAT,
    id: result.id,
    job: result.job,
    value: result.value,
    expiresAt: result.expiresAt,
    ...(result.batch === undefined ? {} : { batch: result.batch }),
  }).slice(0, -1);
}

function parseStoredResult(text: string): StoredResult | undefined {
  try {
    const value: unknown = JSON.parse(text);

    if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
    const { v, id, job, value: envelope, expiresAt, batch } = value as Record<string, unknown>;

    if (
      v !== RESULT_FORMAT ||
      !isCompositionId(id) ||
      typeof job !== 'string' ||
      typeof envelope !== 'string' ||
      typeof expiresAt !== 'number' ||
      !Number.isFinite(expiresAt)
    )
      return undefined;
    if (batch !== undefined && !isCompositionId(batch)) return undefined;

    return { id, job, value: envelope, expiresAt, ...(batch === undefined ? {} : { batch }) };
  } catch {
    return undefined;
  }
}

/** The fields of the batch hash for a state: plain text, a continuation as three fields of its own. A priority of 0 has no field. */
function batchFields(state: BatchState): string[] {
  const fields = [
    'v',
    String(state.v),
    'kind',
    state.kind,
    'total',
    String(state.totalJobs),
    'pending',
    String(state.pendingJobs),
    'failed',
    String(state.failedJobs),
    'allow',
    state.allowFailures ? '1' : '0',
    'created',
    String(state.createdAt),
  ];

  if (state.name !== undefined) fields.push('name', state.name);
  if (state.cancelledAt !== undefined) fields.push('cancelled', String(state.cancelledAt));
  if (state.finishedAt !== undefined) fields.push('finished', String(state.finishedAt));
  if (state.parentSettledAt !== undefined) fields.push('parentSettled', String(state.parentSettledAt));
  if (state.parentFailedAt !== undefined) fields.push('parentFailed', String(state.parentFailedAt));
  for (const name of CONTINUATIONS) {
    const continuation = state[name];

    if (continuation === undefined) continue;
    fields.push(`${name}.queue`, continuation.queue, `${name}.payload`, continuation.payload);
    if (continuation.priority !== undefined && continuation.priority !== 0)
      fields.push(`${name}.priority`, String(continuation.priority));
  }

  return fields;
}

/**
 * What a continuation's payload has to be for the script that queues it: the JSON text of an object that has fields and no `availableAt` of
 * its own, since the script writes `{"availableAt":<now>,` and the rest of the text after the first brace. JSON.parse decides what is a key, so a `data`
 * field that holds the word, or a key written with escapes, is judged right.
 */
function assertContinuation(continuation: StoredPush): void {
  assertQueueName(continuation.queue);
  priorityOf(continuation.priority);
  const problem = payloadProblem(continuation.payload);

  if (problem !== undefined) throw new QueueError(`The payload of a continuation ${problem}.`);
}

function payloadProblem(payload: string): string | undefined {
  if (!payload.startsWith('{')) return 'must be the JSON text of an object, which starts with a brace';
  let parsed: unknown;

  try {
    parsed = JSON.parse(payload);
  } catch {
    return 'is not valid JSON';
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return 'must be the JSON text of an object';
  if (Object.keys(parsed).length === 0) return 'must be a job record with fields, not an empty object';
  if (Object.hasOwn(parsed, 'availableAt'))
    return 'must not have an availableAt of its own: the queue sets it when it queues the job';

  return undefined;
}

/** `payload` with `availableAt` first, by text: the script writes the same prefix, so the record stays as it was written. */
function withAvailableAt(payload: string, now: number): string {
  return `{"availableAt":${now},${payload.slice(1)}`;
}

/** The error for a refusal code of a batch script: nothing was written. */
function refusal(code: number, id: string | undefined): QueueError {
  const batch = id === undefined ? 'A stored batch' : `The stored batch ${id}`;

  if (code === -2)
    return new QueueError(
      `A member of ${id === undefined ? 'a batch' : `the batch ${id}`} has a state this release does not know. Nothing was changed.`,
    );

  return new QueueError(
    `${batch} cannot be read: it has a format version this release does not read, or a field is missing or wrong, and a newer release may own it. Nothing was changed.`,
  );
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
      await sleep(25, undefined, { unref: true });
    }
  } catch {
    return false;
  }

  return settled();
}
