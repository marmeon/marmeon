import type { Logger, Redactor } from '@marmeon/core';
import { guardedLog } from '@marmeon/core/internal';
import type { RedisConnection, RedisScript } from '@marmeon/redis';
import { errorText, messageText, parseMessage, type LiveBackend, type LiveMessage } from './backend.ts';

/** How long Redis keeps a channel's sequence after its last hint — a stream away longer reloads once (unknown = changed). */
const SEQ_TTL_SECONDS = 86_400;

/**
 * Counts the channel's sequence up and publishes the hint with it — one step, so the order of the messages is the order of
 * the sequence. KEYS: the sequence, the pub/sub channel. ARGV: the TTL, the message up to its `seq`.
 */
const REFRESH = `
local seq = redis.call('INCR', KEYS[1])
redis.call('EXPIRE', KEYS[1], ARGV[1])
redis.call('PUBLISH', KEYS[2], ARGV[2] .. seq .. '}')
return seq
`;

/** The parts of @marmeon/redis this backend uses (its module is an optional peer: imported when the driver is `redis`). */
export interface RedisLiveDependencies {
  readonly connection: RedisConnection;
  readonly script: (name: string, lua: string) => RedisScript;
  readonly logger: Logger;
  readonly redactor: Redactor;
}

/** A standing subscription: the connection copy it runs on and the function that ends it. */
interface Subscription {
  readonly subscriber: RedisConnection;
  readonly stop: () => Promise<void>;
}

/**
 * Redis pub/sub: every process of the app hears every hint and every session that ended, over one subscriber
 * connection per process; the sequences are Redis keys (`<prefix>live:seq:<channel>`, a day after the last hint).
 *
 * A hint published while Redis is unreachable is lost — the refresh logs it and the change stays without a hint; a stream that
 * reconnects later compares sequences and reloads only what it knows it missed.
 *
 * A subscription that breaks while the server runs gets nothing back from Redis for the gap, and no message reaches it until
 * it is back. When it is, the backend tells every listener that gave an `onLost` before the first message after the gap, so
 * the hub sends every stream to reconnect and catch up.
 */
export class RedisLiveBackend implements LiveBackend {
  readonly #connection: RedisConnection;
  readonly #logger: Logger;
  readonly #redactor: Redactor;
  readonly #refresh: RedisScript;
  readonly #channel: string;
  #subscription: Promise<Subscription> | undefined;
  /** Each listener with the function that tells it of a gap (none for a listener that gave no `onLost`). */
  readonly #listeners = new Map<(message: LiveMessage) => void, (() => void) | undefined>();
  /** Counts up with every `close()`: a subscription of an earlier count tells nobody of a gap, even while its stop is still pending. */
  #generation = 0;

  constructor({ connection, script, logger, redactor }: RedisLiveDependencies) {
    this.#connection = connection;
    this.#logger = logger;
    this.#redactor = redactor;
    this.#refresh = script('marmeon-live-refresh', REFRESH);
    this.#channel = connection.key('live');
  }

  async refresh(channel: string, only: readonly string[] | null, except: string | undefined): Promise<number> {
    const head = messageText({ kind: 'refresh', channel, only, except }).slice(0, -1) + ',"seq":';

    return Number(await this.#connection.run(this.#refresh, [this.#seqKey(channel), this.#channel], [SEQ_TTL_SECONDS, head]));
  }

  async end(scope: string): Promise<void> {
    await this.#connection.command(['PUBLISH', this.#channel, messageText({ kind: 'end', scope })]);
  }

  async seqs(channels: readonly string[]): Promise<number[]> {
    if (channels.length === 0) return [];
    const values = await this.#connection.command<(string | null)[]>([
      'MGET',
      ...channels.map((channel) => this.#seqKey(channel)),
    ]);

    return values.map((value) => (value === null ? 0 : Number(value)));
  }

  async listen(listener: (message: LiveMessage) => void, onLost?: () => void): Promise<() => Promise<void>> {
    this.#listeners.set(listener, onLost);
    if (!this.#subscription) {
      // A failed start forgets itself only while it is still the stored one: a close() and a newer start may have come between.
      const pending: Promise<Subscription> = this.#subscribe().catch((error: unknown) => {
        if (this.#subscription === pending) this.#subscription = undefined;
        throw error;
      });

      this.#subscription = pending;
    }

    const subscription = this.#subscription;

    try {
      await subscription;
      // close() came while it subscribed: that start is closed once it stands, so nothing hears this listener.
      if (this.#subscription !== subscription) throw new Error('The live backend closed while it subscribed.');
    } catch (error) {
      this.#listeners.delete(listener);
      throw error;
    }

    return async () => void this.#listeners.delete(listener);
  }

  async close(): Promise<void> {
    this.#generation++;
    this.#listeners.clear();
    const subscription = this.#subscription;

    this.#subscription = undefined;
    const open = await subscription?.catch(() => undefined);

    await open?.stop().catch(() => undefined);
    await open?.subscriber.close();
  }

  /** Subscribes on a copy of the connection; a subscription that fails closes the copy, so nothing of it stays open. */
  async #subscribe(): Promise<Subscription> {
    const generation = this.#generation;
    const subscriber = this.#connection.duplicate();

    try {
      // After close() the stop may still be pending, and the connection can call onResume until it resolves: only this count's own subscription tells of a gap.
      const onResume = () => {
        this.#resumed(generation);
      };

      return { subscriber, stop: await subscriber.subscribe(this.#channel, (text) => this.#hear(text), { onResume }) };
    } catch (error) {
      await subscriber.close().catch(() => undefined);
      throw error;
    }
  }

  #hear(text: string): void {
    const message = parseMessage(text);

    if (!message) {
      // Guarded: a throw (or a rejection) must not reach the connection's subscribe callback or become an unhandled rejection.
      guardedLog(() =>
        this.#logger.warn('A live message that is not one was published on the live channel; ignored', {
          liveChannel: this.#channel,
        }),
      );

      return;
    }

    for (const each of [...this.#listeners.keys()]) {
      // A listener that an earlier one stopped hears nothing more.
      if (this.#listeners.has(each)) each(message);
    }
  }

  /**
   * The subscription is back after a gap: Redis kept nothing of it, so every listener hears of the loss. It runs inside the
   * connection's handler, so nothing may escape. A listener that an earlier `onLost` stopped (or `close()` ended) is not told.
   */
  #resumed(generation: number): void {
    for (const listener of [...this.#listeners.keys()]) {
      if (generation !== this.#generation) return;
      const onLost = this.#listeners.get(listener);

      if (!onLost) continue;
      try {
        onLost();
      } catch (error) {
        // Guarded: the closure also masks the text, and a rejecting logger must not become an unhandled rejection.
        guardedLog(() =>
          this.#logger.error('A listener of the live backend failed to catch up', {
            exception: this.#redactor.text(errorText(error)),
          }),
        );
      }
    }
  }

  #seqKey(channel: string): string {
    return this.#connection.key(`live:seq:${channel}`);
  }
}
