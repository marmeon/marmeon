// What `static retryFor` and `static maxExceptions` accept — checked by `tsc` (typecheck), never run.
import * as v from 'valibot';
import { Queue } from './index.ts';

declare const queue: Queue;

class Limited {
  static readonly job = 'test.limited';
  static readonly schema = v.object({});
  static readonly tries = 20;
  static readonly retryFor = { hours: 1 };
  static readonly maxExceptions = 3;
  handle(): void {}
}

class SecondsLimited {
  static readonly job = 'test.seconds-limited';
  static readonly schema = v.object({});
  static readonly retryFor = 600;
  handle(): void {}
}

class WrongCount {
  static readonly job = 'test.wrong-count';
  static readonly schema = v.object({});
  static readonly maxExceptions = '3';
  handle(): void {}
}

class WrongWindow {
  static readonly job = 'test.wrong-window';
  static readonly schema = v.object({});
  static readonly retryFor = '1h';
  handle(): void {}
}

class WrongUnit {
  static readonly job = 'test.wrong-unit';
  static readonly schema = v.object({});
  static readonly retryFor = { hour: 1 };
  handle(): void {}
}

void queue.dispatch(Limited, {});
void queue.dispatch(SecondsLimited, {});
// @ts-expect-error maxExceptions is a number, not a string
void queue.dispatch(WrongCount, {});
// @ts-expect-error retryFor is seconds or a duration, and '1h' is a string
void queue.dispatch(WrongWindow, {});
// @ts-expect-error a duration has the part `hours`, not `hour`
void queue.dispatch(WrongUnit, {});
