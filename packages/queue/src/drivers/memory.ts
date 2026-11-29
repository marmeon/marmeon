import { SystemClock, type Clock } from '@marmeon/core';
import type { FailedJob, FailedJobStore, PushOptions, QueueCounts, QueuedPush, QueueDriver, ReleaseOptions, ReservedJob } from '../driver.ts';
import { availableAtOf, withReleaseFields } from '../driver.ts';

interface Entry {
  readonly id: string;
  readonly queue: string;
  payload: string;
  attempts: number;
  reservedAt: number | undefined;
  availableAt: number;
  readonly priority: number;
}

/**
 * Jobs in this process's memory — what the `QueueFake` runs `app.queue.work()` on, and a driver for unit tests. Every
 * operation is synchronous, so it is atomic within the process; it is never shared between processes.
 */
export class MemoryQueueDriver implements QueueDriver {
  readonly #clock: Clock;
  readonly #retryAfterSeconds: number;
  readonly #entries: Entry[] = [];
  #next = 1;

  constructor(options: { clock?: Clock; retryAfterSeconds?: number } = {}) {
    this.#clock = options.clock ?? new SystemClock();
    this.#retryAfterSeconds = options.retryAfterSeconds ?? 90;
  }

  async push(queue: string, payload: string, delaySeconds: number, options: PushOptions = {}): Promise<string> {
    const availableAt = availableAtOf(this.#clock.now(), delaySeconds);
    const id = String(this.#next++);
    this.#entries.push({ id, queue, payload, attempts: 0, reservedAt: undefined, availableAt, priority: options.priority ?? 0 });
    return id;
  }

  async priorities(): Promise<boolean> {
    return true;
  }

  async pushMany(entries: readonly QueuedPush[]): Promise<void> {
    for (const { delaySeconds } of entries) availableAtOf(0, delaySeconds);
    for (const { queue, payload, delaySeconds, priority } of entries) await this.push(queue, payload, delaySeconds, priority === undefined ? undefined : { priority });
  }

  /**
   * The first of `queues` that has a claimable job (due, or with an expired claim) gives it: the one with the lowest priority, among equals the
   * one that became due first, then the oldest. A priority orders the jobs of one queue; the order of `queues` decides between queues.
   */
  async reserve(queues: readonly string[]): Promise<ReservedJob | undefined> {
    const now = this.#clock.now();
    for (const queue of queues) {
      // Entries are kept in the order of arrival, so the first of equal priority and due time is the oldest.
      let entry: Entry | undefined;
      for (const candidate of this.#entries) {
        if (candidate.queue !== queue) continue;
        if (entry !== undefined && (candidate.priority > entry.priority || (candidate.priority === entry.priority && candidate.availableAt >= entry.availableAt))) continue;
        if (candidate.reservedAt === undefined ? candidate.availableAt <= now : candidate.reservedAt <= now - this.#retryAfterSeconds * 1000) entry = candidate;
      }
      if (!entry) continue;
      entry.attempts += 1;
      entry.reservedAt = now;
      return { id: entry.id, queue: entry.queue, payload: entry.payload, attempts: entry.attempts, reservedAt: now };
    }
    return undefined;
  }

  /**
   * An expired claim first (the oldest claim, then the job that became due first), as before. Otherwise each queue (but those in `except`) offers its
   * head, the due job with the lowest priority — then the earliest due, then the oldest — and the head that became due first, then the oldest, is
   * handed out. With every priority 0 that is the job that became due first; a job with a high number never keeps a queue from being asked.
   */
  async reserveAny(except: readonly string[] = []): Promise<ReservedJob | undefined> {
    const now = this.#clock.now();
    const candidates = this.#entries.filter((entry) => !except.includes(entry.queue));
    const expired = candidates.filter((entry) => entry.reservedAt !== undefined && entry.reservedAt <= now - this.#retryAfterSeconds * 1000);
    // Stable sorts: entries are kept in the order they were pushed (the id's order).
    let entry = expired.sort((a, b) => a.reservedAt! - b.reservedAt! || a.availableAt - b.availableAt)[0];
    if (!entry) {
      const heads = new Map<string, Entry>();
      for (const candidate of candidates) {
        if (candidate.reservedAt !== undefined || candidate.availableAt > now) continue;
        const head = heads.get(candidate.queue);
        if (!head || candidate.priority < head.priority || (candidate.priority === head.priority && candidate.availableAt < head.availableAt)) heads.set(candidate.queue, candidate);
      }
      entry = [...heads.values()].sort((a, b) => a.availableAt - b.availableAt || this.#entries.indexOf(a) - this.#entries.indexOf(b))[0];
    }
    if (!entry) return undefined;
    entry.attempts += 1;
    entry.reservedAt = now;
    return { id: entry.id, queue: entry.queue, payload: entry.payload, attempts: entry.attempts, reservedAt: now };
  }

  async ack(job: ReservedJob, next: readonly QueuedPush[] = []): Promise<boolean> {
    // Every delay is checked before the claim goes: a refused successor leaves the job claimed.
    for (const { delaySeconds } of next) availableAtOf(0, delaySeconds);
    if (!this.#remove(job)) return false;
    for (const push of next) await this.push(push.queue, push.payload, push.delaySeconds, push.priority === undefined ? undefined : { priority: push.priority });
    return true;
  }

  async release(job: ReservedJob, delaySeconds: number, options: ReleaseOptions = {}): Promise<boolean> {
    const availableAt = availableAtOf(this.#clock.now(), delaySeconds);
    const entry = this.#claimed(job);
    if (!entry) return false;
    if (options.refund) entry.attempts -= 1;
    entry.reservedAt = undefined;
    entry.availableAt = availableAt;
    entry.payload = withReleaseFields(entry.payload, options);
    return true;
  }

  async fail(job: ReservedJob): Promise<boolean> {
    return this.#remove(job);
  }

  async extend(job: ReservedJob): Promise<boolean> {
    const entry = this.#claimed(job);
    if (!entry) return false;
    entry.reservedAt = this.#clock.now();
    return true;
  }

  async size(queue: string): Promise<number> {
    return this.#entries.filter((entry) => entry.queue === queue).length;
  }

  async clear(queue: string): Promise<number> {
    let kept = 0;
    for (const entry of this.#entries) {
      if (entry.queue !== queue || entry.reservedAt !== undefined) this.#entries[kept++] = entry;
    }
    const removed = this.#entries.length - kept;
    this.#entries.length = kept;
    return removed;
  }

  async counts(queue: string): Promise<QueueCounts> {
    const now = this.#clock.now();
    const entries = this.#entries.filter((entry) => entry.queue === queue);
    const reserved = entries.filter((entry) => entry.reservedAt !== undefined).length;
    const ready = entries.filter((entry) => entry.reservedAt === undefined && entry.availableAt <= now).length;
    return { ready, delayed: entries.length - reserved - ready, reserved };
  }

  async queues(): Promise<string[]> {
    return [...new Set(this.#entries.map((entry) => entry.queue))].sort();
  }

  /** Every job waiting or running, oldest first (for the fake's inspection). */
  entries(): readonly { readonly id: string; readonly queue: string; readonly payload: string; readonly attempts: number; readonly reserved: boolean; readonly availableAt: number; readonly priority: number }[] {
    return this.#entries.map((entry) => ({ id: entry.id, queue: entry.queue, payload: entry.payload, attempts: entry.attempts, reserved: entry.reservedAt !== undefined, availableAt: entry.availableAt, priority: entry.priority }));
  }

  #claimed(job: ReservedJob): Entry | undefined {
    return this.#entries.find((entry) => entry.id === job.id && entry.attempts === job.attempts && entry.reservedAt !== undefined);
  }

  #remove(job: ReservedJob): boolean {
    const entry = this.#claimed(job);
    if (!entry) return false;
    this.#entries.splice(this.#entries.indexOf(entry), 1);
    return true;
  }
}

/** Failed jobs in memory — the fake's, and a driver for tests. */
export class MemoryFailedJobStore implements FailedJobStore {
  readonly #jobs = new Map<string, FailedJob>();

  async record(job: FailedJob): Promise<void> {
    this.#jobs.delete(job.uuid);
    this.#jobs.set(job.uuid, job);
  }

  async all(): Promise<FailedJob[]> {
    return [...this.#jobs.values()].reverse();
  }

  async find(uuid: string): Promise<FailedJob | undefined> {
    return this.#jobs.get(uuid);
  }

  async forget(uuid: string): Promise<boolean> {
    return this.#jobs.delete(uuid);
  }

  async flush(): Promise<number> {
    const count = this.#jobs.size;
    this.#jobs.clear();
    return count;
  }

  async prune(before: number): Promise<number> {
    let count = 0;
    for (const [uuid, job] of this.#jobs) {
      if (job.failedAt < before) {
        this.#jobs.delete(uuid);
        count++;
      }
    }
    return count;
  }
}

/** `QUEUE_FAILED_DRIVER=null`: failed jobs are only logged (by the worker), never kept. */
export class NullFailedJobStore implements FailedJobStore {
  async record(): Promise<void> {}
  async all(): Promise<FailedJob[]> {
    return [];
  }
  async find(): Promise<FailedJob | undefined> {
    return undefined;
  }
  async forget(): Promise<boolean> {
    return false;
  }
  async flush(): Promise<number> {
    return 0;
  }
  async prune(): Promise<number> {
    return 0;
  }
}
