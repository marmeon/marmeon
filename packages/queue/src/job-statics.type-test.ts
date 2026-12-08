// What a job class's `static queue` and `static connection` accept — checked by `tsc` (typecheck), never run.
import * as v from 'valibot';
import type { DispatchOptions, Queue, UniqueDispatchOptions } from './index.ts';
import type { COPIED_OPTION_KEYS } from './queue.ts';

class Mail {
  static readonly job = 'test.mail';
  static readonly schema = v.object({});
  static readonly queue = 'mail';
  static readonly connection = 'redis';
  handle(): void {}
}

class ListenerStyle {
  static readonly job = 'test.listener-style';
  static readonly schema = v.object({});
  static readonly queue = { queue: 'mail' };
  handle(): void {}
}

declare const queue: Queue;

export const accepted = queue.dispatch(Mail, {});

// @ts-expect-error the static queue of a job class is the name of a queue, not the settings object of a queued listener
export const settingsObject = queue.dispatch(ListenerStyle, {});

class NumericConnection {
  static readonly job = 'test.numeric-connection';
  static readonly schema = v.object({});
  static readonly connection = 7;
  handle(): void {}
}

// @ts-expect-error the static connection of a job class is the name of a connection
export const numericConnection = queue.dispatch(NumericConnection, {});

// @ts-expect-error bulk() takes the same job classes: a settings object is no queue name there either
export const bulkSettingsObject = queue.bulk([[ListenerStyle, {}]]);

// Every field of the dispatch options is carried over when the options are copied: a new option fails here until `COPIED_OPTION_KEYS` lists it.
export const copiesEveryOption: Exclude<
  keyof DispatchOptions | keyof UniqueDispatchOptions,
  (typeof COPIED_OPTION_KEYS)[number] | 'queue' | 'connection'
> extends never
  ? true
  : never = true;
