import { afterCommit, outsideTransaction, Redactor, token, type Application, type Logger } from '@marmeon/core';
import { channels } from '@marmeon/core/diagnostics';
import { guardedLog, messageBase, outermostTransaction, trace } from '@marmeon/core/internal';
import { checkedChannel } from '@marmeon/http/internal';
import { errorText, type LiveBackend } from './backend.ts';
import type { BroadcastTester } from './recorder.ts';

/** What a refresh says besides its channel. */
export interface RefreshOptions {
  /**
   * The props that changed — a page following the channel reloads those of them it named (`.live(channel, { only })`), an
   * island or a layer likewise. Default: every prop each one follows.
   */
  readonly only?: readonly string[];
}

/**
 * Hints the browsers on a channel that it changed: `await this.#broadcast.refresh(\`users.${user.id}\`, { only: ['profile'] })`.
 * A hint, never data — each tab reloads through the page's own route and policies. It goes out after the commit (a
 * rollback sends nothing; equal hints of one transaction go out once), and reaches the tab that caused it with nothing to reload. Given to your code, not meant to be implemented — a later release may add
 * a member. See `docs/realtime.md#sending-hints`.
 */
export interface Broadcaster {
  refresh(channel: string, options?: RefreshOptions): Promise<void>;
}
export const Broadcaster = token<Broadcaster>('Broadcaster');

/** A connection's id as a request names it — anything else is ignored (the hint then goes to every tab). */
export const CONNECTION_ID = /^[\w-]{8,64}$/;

export interface LiveBroadcasterDependencies {
  readonly backend: () => LiveBackend;
  /** The tab that sent the current request (`x-marmeon-connection`) — none outside a request (a job, a command). */
  readonly connection: string | undefined;
  readonly logger: Logger;
  /** Tests: what was refreshed (`app.broadcast`). */
  readonly recorder?: BroadcastTester | undefined;
  /** The app its hints are reported for on the `live.refresh` channel. */
  readonly app?: Application | undefined;
  /** Masks a failure's text in the log — the app's, so the names its packages add (the session cookie) count; without one, the core's key list. */
  readonly redactor?: Redactor | undefined;
}

const refreshes = channels.tracing('live.refresh');

/** The hints each outermost transaction has sent so far, by their {@link hintKey}. */
const sentInTransaction = new WeakMap<object, Set<string>>();

/** What makes two hints equal: channel, the props named (in any order) and the tab left out. */
const hintKey = (channel: string, only: readonly string[] | null, connection: string | undefined) =>
  JSON.stringify([channel, only === null ? null : [...only].sort(), connection ?? null]);

export class LiveBroadcaster implements Broadcaster {
  readonly #backend: () => LiveBackend;
  readonly #connection: string | undefined;
  readonly #logger: Logger;
  readonly #recorder: BroadcastTester | undefined;
  readonly #app: Application | undefined;
  readonly #redactor: Redactor;

  constructor({ backend, connection, logger, recorder, app, redactor }: LiveBroadcasterDependencies) {
    this.#backend = backend;
    this.#connection = connection !== undefined && CONNECTION_ID.test(connection) ? connection : undefined;
    this.#logger = logger;
    this.#recorder = recorder;
    this.#app = app;
    this.#redactor = redactor ?? new Redactor();
  }

  async refresh(channel: string, options: RefreshOptions = {}): Promise<void> {
    const name = checkedChannel(channel, 'broadcast.refresh()');
    const given = (options as { only?: unknown }).only;

    if (given !== undefined && (!Array.isArray(given) || !given.every((prop) => typeof prop === 'string' && prop !== ''))) {
      throw new TypeError(
        `broadcast.refresh(${JSON.stringify(name)}): only is a list of prop names, got ${JSON.stringify(given)}.`,
      );
    }

    const only = given === undefined ? null : [...(given as string[])];
    const except = this.#connection;
    const transaction = outermostTransaction();
    const key = hintKey(name, only, except);

    // After the commit — and outside of any transaction: it is no part of one. Equal hints of one transaction go out once:
    // decided when they run, so a hint of a savepoint that rolled back never takes the place of one that stays.
    await afterCommit(() =>
      outsideTransaction(async () => {
        if (transaction) {
          const sent = sentInTransaction.get(transaction) ?? new Set<string>();

          sentInTransaction.set(transaction, sent);
          if (sent.has(key)) return;
          sent.add(key);
        }

        this.#recorder?.record({ channel: name, only, connection: except });
        try {
          const send = () => this.#backend().refresh(name, only, except);

          if (this.#app && refreshes.hasSubscribers)
            await trace(refreshes, { ...messageBase(this.#app), channel: name, only }, send);
          else await send();
        } catch (error) {
          // The change is committed; its hint is lost — a tab that reconnects later still compares sequences.
          guardedLog(() =>
            this.#logger.error(`A live hint on "${name}" could not be sent`, {
              liveChannel: name,
              exception: this.#redactor.text(errorText(error)),
            }),
          );
        }
      }),
    );
  }
}
