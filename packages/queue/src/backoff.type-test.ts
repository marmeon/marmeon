// What `static backoff`, `static jitter` and `static retryDelay` accept — checked by `tsc` (typecheck), never run.
import * as v from 'valibot';
import type { JobPayload } from './job.ts';
import { exponentialBackoff, Queue } from './index.ts';

declare const queue: Queue;

class Growing {
  static readonly job = 'test.growing';
  static readonly schema = v.object({});
  static readonly tries = 5;
  static readonly backoff = exponentialBackoff(5, { factor: 3, max: { minutes: 1 } });
  static readonly jitter = 0.2;
  static retryDelay(attempt: number, error: Error) {
    return error.message === '' ? undefined : { seconds: attempt };
  }

  handle(_payload: JobPayload<typeof Growing>): void {}
}

class WrongDelay {
  static readonly job = 'test.wrong-delay';
  static readonly schema = v.object({});
  static readonly retryDelay = () => 'x';
  handle(): void {}
}

void queue.dispatch(Growing, {});
// @ts-expect-error retryDelay returns a string, which is no Duration
void queue.dispatch(WrongDelay, {});

class WrongJitter {
  static readonly job = 'test.wrong-jitter';
  static readonly schema = v.object({});
  static readonly jitter = '0.2';
  handle(): void {}
}

class WrongAttempt {
  static readonly job = 'test.wrong-attempt';
  static readonly schema = v.object({});
  static retryDelay(_attempt: string, _error: Error) {
    return 5;
  }

  handle(): void {}
}

class RateLimited extends Error {
  readonly retryAfterSeconds = 5;
}

class NarrowError {
  static readonly job = 'test.narrow-error';
  static readonly schema = v.object({});
  static retryDelay(_attempt: number, error: RateLimited) {
    return error.retryAfterSeconds;
  }

  handle(): void {}
}

// @ts-expect-error the error is any Error, not a subclass
void queue.dispatch(NarrowError, {});
// @ts-expect-error jitter is a number
void queue.dispatch(WrongJitter, {});
// @ts-expect-error the attempt is a number
void queue.dispatch(WrongAttempt, {});
// @ts-expect-error there is no option `maximum`
exponentialBackoff(5, { maximum: 60 });
