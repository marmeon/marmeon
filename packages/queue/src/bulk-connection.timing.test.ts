import * as v from 'valibot';
import { describe, expect, it } from 'vitest';
import type { PendingJob } from './job.ts';
import { withSharedConnection } from './queue.ts';
import { QueueError } from './registry.ts';

// Wall-clock tests run alone and last (the `timing` project). Finding the one connection of a bulk() looks at each job once: a large
// bulk() must not cost work that grows with the square of its size.
const time = (run: () => unknown): number => {
  const started = performance.now();

  run();

  return performance.now() - started;
};

class PlainJob {
  static readonly job = 'test.plain';
  static readonly schema = v.object({ n: v.number() });
  handle(): void {}
}

class RemoteJob {
  static readonly job = 'test.remote';
  static readonly schema = v.object({ n: v.number() });
  static readonly connection = 'remote-x';
  handle(): void {}
}

const many = (count: number, last?: PendingJob): PendingJob[] => {
  const jobs: PendingJob[] = Array.from({ length: count }, (_, n) => [PlainJob, { n }] as PendingJob);

  if (last) jobs.push(last);

  return jobs;
};

describe('the time of finding the connection of a large bulk()', () => {
  it('takes linear time for 50,000 jobs of a class without statics', () => {
    const jobs = many(50_000);
    let shared: object | undefined;

    expect(time(() => (shared = withSharedConnection('bulk', jobs, {}, 'home-x')))).toBeLessThan(500);
    expect(shared).toEqual({});
  });

  it('takes linear time to refuse 50,000 jobs whose last names another connection, and names each class once', () => {
    const jobs = many(50_000, [RemoteJob, { n: 0 }] as PendingJob);
    let error: unknown;
    const took = time(() => {
      try {
        withSharedConnection('bulk', jobs, {}, 'home-x');
      } catch (thrown) {
        error = thrown;
      }
    });

    expect(took).toBeLessThan(500);
    expect(error).toBeInstanceOf(QueueError);
    expect((error as Error).message).toBe(
      'bulk() queues its jobs on one connection, but they name different ones: PlainJob on "home-x"; RemoteJob on "remote-x". Name one with the connection option, or queue them in separate calls.',
    );
  });
});
