import type { LockLease } from '@marmeon/cache/internal';
import { Container, Logger, Redactor } from '@marmeon/core';
import { shownFor } from '@marmeon/core/internal';
import { DOCUMENT_HEADER, LOCATION_HEADER, ParentRequest, ReadOnly, SUBMIT_HEADER } from '@marmeon/http/internal';
import { HttpError, type HttpContext, type Next } from '@marmeon/router';
import { SessionConfig, sessionCookieName } from './config.ts';
import { sessionScope, SessionEndings } from './ended.ts';
import { Session, type BoundCookie, type SessionEffect, type SessionSettlement } from './session.ts';
import { SESSION_ID, sessionKey, SessionStore } from './store.ts';

/**
 * The chance that a request cleans up expired sessions after its response: `SESSION_LOTTERY` — or 0
 * when the app's scheduler runs `session:prune` (then that is the one sweeper, not the requests).
 */
export class SessionLottery {
  chance: number;

  /** @internal Built by the container. */
  constructor(chance: number) {
    this.chance = chance;
  }
}

/** How long freeing a block() route's session lock waits for the cache: the 2 seconds `schedule:work` gives its locks when it stops. */
const LEASE_RELEASE_WAIT_MS = 2000;

/**
 * Waits at most `ms` for `lease.release()` and throws when the cache does not answer by then. The call itself cannot be
 * cancelled and goes on: a late answer is dropped (it frees only the lock of its own owner), a late rejection is handled by the race.
 * The timer is not unref'd, so the process stays until the warning is out, and it is cleared once the wait ends.
 */
async function releaseWithin(lease: LockLease, ms = LEASE_RELEASE_WAIT_MS): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const release = (async () => lease.release())();

  try {
    await Promise.race([
      release,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`the cache did not answer within ${ms} ms`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Marks the middleware that starts a session — internal: the kernel reads it from a route's middleware to tell an island that
 * needs the visitor's session (`Symbol.for`: the same symbol in @marmeon/server, without an export).
 */
const SESSION_MIDDLEWARE = Symbol.for('marmeon.middleware.session');

/**
 * Loads the session before the route and saves it afterwards — also when the
 * route throws, so flash data and a regenerated id are never lost. Sends the
 * session id as a cookie (encrypted by `EncryptCookies`, which must run first).
 * What holds only once the session is saved (the `SignedIn` and `SignedOut` events) runs after that, before the answer goes out.
 */
export class StartSession {
  /** @internal */
  static readonly [SESSION_MIDDLEWARE] = true;

  readonly #session: Session;
  readonly #config: SessionConfig;
  readonly #store: SessionStore;
  readonly #logger: Logger;
  readonly #readOnly: ReadOnly;
  readonly #parent: ParentRequest;
  readonly #lottery: SessionLottery;
  readonly #endings: SessionEndings;
  readonly #container: Container;

  /** @internal Built by the container. */
  constructor(
    session: Session,
    config: SessionConfig,
    store: SessionStore,
    logger: Logger,
    readOnly: ReadOnly,
    parent: ParentRequest,
    lottery: SessionLottery,
    endings: SessionEndings,
    container: Container,
  ) {
    this.#session = session;
    this.#config = config;
    this.#store = store;
    this.#logger = logger;
    this.#readOnly = readOnly;
    this.#parent = parent;
    this.#lottery = lottery;
    this.#endings = endings;
    this.#container = container;
  }

  async handle(ctx: HttpContext, next: Next<{}>) {
    const cookie = sessionCookieName(this.#config);

    if (this.#readOnly.active) {
      // An island resolved while its page renders reads the page request's session as it is now — whoever the page
      // signed in (a remember-me sign-in included, which the cookie does not know yet) — as a copy.
      const page = this.#parent.resolve(Session);

      if (page?.started) this.#session.adopt(page);
      else {
        try {
          await this.#session.start(ctx.cookies.get(cookie));
        } catch (error) {
          ctx.cookies.markPrivate(); // a failing start answers for a session: no shared cache keeps it
          throw error;
        }
      }

      // An island: it reads the session, never writes it — no save, no cookie, flash data stays for the page.
      if (this.#session.exists) ctx.cookies.markPrivate();
      this.#session.lock((what) => this.#readOnly.permit(what));

      return next();
    }

    const effects: SessionEffect[] = [];
    let response: Response;

    try {
      response = await this.#serve(ctx, next, cookie, effects);
    } catch (error) {
      const failures = await this.#run(effects);

      for (const failure of failures)
        this.#report(
          'An effect that runs once the session is settled (a SignedIn or SignedOut listener, or an unlessSaved() effect) failed as well',
          failure.error,
        );
      throw error;
    }

    // Run once the session is saved and its lock is free: a listener hears only what the store holds, and holds no lock.
    // A listener that fails answers with its error; the session stays saved.
    const [failure, ...more] = await this.#run(effects);

    if (failure !== undefined) {
      for (const other of more)
        this.#report(
          'A further effect that runs once the session is settled (a SignedIn or SignedOut listener, or an unlessSaved() effect) failed as well',
          other.error,
        );
      void response.body?.cancel().catch(() => {});
      throw failure.error;
    }

    return response;
  }

  /**
   * Every effect in turn — one that fails does not spare the rest, so a sign-in that stands is announced all the same — and the
   * errors in the order they happened. The session takes no write meanwhile: it is saved, and a write would be lost (a sign-out
   * that does not sign out), so it throws in every environment; afterwards it is locked as before.
   */
  async #run(effects: readonly SessionEffect[]): Promise<{ readonly error: unknown }[]> {
    const failures: { readonly error: unknown }[] = [];

    if (effects.length === 0) return failures;

    this.#session.lock((what) => {
      throw new Error(
        `${what} in a listener of SignedIn or SignedOut, or in an unlessSaved() effect: the session is saved already and takes no more writes — refuse a sign-in in the route or the UserProvider, not in a listener`,
      );
    });

    try {
      for (const effect of effects) {
        try {
          await effect();
        } catch (error) {
          failures.push({ error });
        }
      }
    } finally {
      this.#session.lock((what) => this.#readOnly.permit(what));
    }

    return failures;
  }

  /** The request between reading and saving its session; `effects` gets what the settlement made true. */
  async #serve(ctx: HttpContext, next: Next<{}>, cookie: string, effects: SessionEffect[]): Promise<Response> {
    const id = ctx.cookies.get(cookie);
    // A route that blocks: one request of this session at a time — from before it is read until it is saved.
    let lease: LockLease | undefined;

    try {
      lease = ctx.route?.blocking ? await this.#block(ctx, id) : undefined;
    } catch (error) {
      // The lock failed or the route stayed busy (423): the answer may belong to a session, so no shared cache keeps it.
      ctx.cookies.markPrivate();
      throw error;
    }

    try {
      try {
        // Every write of this request starts only while the lock is held.
        if (lease) this.#session.holdLease(lease);
        await this.#session.start(id);
      } catch (error) {
        // The store cannot read the session: that answer is private as well (a guest's costs a shared cache nothing).
        ctx.cookies.markPrivate();
        throw error;
      }

      // Marked before anything else can fail: the error page of an existing session is private too. A session created by
      // this request is marked after its save.
      if (this.#session.exists) ctx.cookies.markPrivate();
      let response: Response | undefined;
      let routeFailed = false;
      let routeError: unknown;

      try {
        response = await next();
        // An asset-version reload (409): the page is requested again, so flash data must survive it.
        if (response.status === 409 && response.headers.has(LOCATION_HEADER)) {
          this.#session.reflash();
          // What a form was sent back with waits for this submit's follow-up: the browser loads the document anew, with no submit id.
          const submit = ctx.request.headers.get(SUBMIT_HEADER);

          if (submit !== null) this.#session.releaseSentBack(ctx.request.headers.get(DOCUMENT_HEADER) ?? undefined, submit);
        }
      } catch (error) {
        // Saved all the same: flash data and a regenerated id are never lost. The route's error is thrown after the settlement.
        routeFailed = true;
        routeError = error;
      }

      let settled: SessionSettlement;

      try {
        try {
          settled = await this.#session.settle();
          effects.push(...settled.effects);

          // On a route that blocks, a save that gave up or was overtaken is a failed save: the session cookie stays (no new id),
          // what the request bound is expired, and the answer is the error. What ended stays ended: its endings run.
          if (lease !== undefined && settled.outcome === 'not-written' && (settled.abandoned || settled.overtaken)) {
            const route = ctx.route?.routeName ?? ctx.route?.path;

            settled = {
              outcome: 'failed',
              ended: settled.ended,
              effects: settled.effects,
              rotation: false,
              expire: this.#session.boundCookies,
              error: new Error(
                settled.abandoned
                  ? `Route ${route} gave up saving the session: other requests of the same session kept writing it — nothing of this request was saved`
                  : `Route ${route} could not save the session: another request rewrote it in a form this version cannot read — nothing of this request was saved`,
              ),
            };
          }
        } catch (error) {
          // The settlement itself threw (a programming error): nothing of the new session holds, and the browser keeps no id of it.
          effects.push(...this.#session.takeUnsaved());
          this.#expireCookies(ctx, cookie, this.#session.boundCookies, true);
          throw error;
        }

        await this.#afterSettlement(ctx, id, cookie, settled);
      } finally {
        // Saved: nothing that still runs in this request — a streamed page's deferred props — reaches the store any
        // more. Once the headers are out, the kernel makes the request read-only, and a write throws (or is dropped).
        this.#session.lock((what) => this.#readOnly.permit(what));
      }

      // A failed save always answers with the store's error, also over a route's response or error: a redirect or a 422 would
      // flash into a session that cannot be saved.
      if (settled.outcome === 'failed') {
        if (routeFailed) this.#report('The route failed as well, after the session could not be saved', routeError);
        void response?.body?.cancel().catch(() => {}); // the answer is dropped: its stream is not left open, nor waited for
        throw settled.error;
      }

      if (routeFailed) throw routeError;

      return response!;
    } finally {
      if (lease) {
        try {
          await releaseWithin(lease);
        } catch (error) {
          // A release error, or one that does not answer within 2 seconds, replaces neither the answer nor the error of the
          // request. The lease renews nothing any more, so the lock runs out on its own and no other owner holds it before.
          // The message names no lock or store key.
          this.#report(
            `The session lock could not be freed after the request: it may stay until it expires (${ctx.route?.blocking?.lockSeconds} s after its last renewal at most), and the next blocked request of this session may wait for it`,
            error,
          );
        }
      }
    }
  }

  /**
   * What the settlement means for the answer: the session cookie, what the browser may keep of the new session, the answer's
   * privacy, and who hears an old id end. See `docs/session.md#when-saving-a-sign-in-or-sign-out-fails`.
   */
  async #afterSettlement(ctx: HttpContext, id: string | undefined, cookie: string, settled: SessionSettlement): Promise<void> {
    const { secure, sameSite } = this.#config;

    try {
      // Only a written session gets a cookie: when a sign-out of the same browser overtook this request, the browser keeps the one the sign-out sent.
      if (settled.outcome === 'written') {
        // No Max-Age: the browser drops the cookie when it closes; the store's lifetime ends the session on the server either way.
        // Sent when the browser does not hold it yet: a cookie on every response would let a shared cache that stores one hand a session to a stranger.
        // Also when the browser's copy was sealed with a key that is retired since: the cookie must not outlive that key.
        if (this.#session.id !== id || ctx.cookies.isStale(cookie))
          ctx.cookies.set(cookie, this.#session.id, { secure, sameSite });
      } else if (settled.outcome === 'not-written' && (settled.abandoned || settled.overtaken)) {
        this.#warn(
          settled.abandoned
            ? 'The session was not saved: other requests of the same session kept writing it until this request gave up — Route.block() serialises such a route'
            : 'The session was not saved: another request rewrote it in a form this version cannot read (a newer app version during a rollout, or a changed SESSION_ENCRYPT or APP_KEY). The stored session is left as it is.',
          { route: ctx.route?.routeName ?? ctx.route?.path },
        );
      }

      // The answer of an existing session carries its data (CSRF token, flash data, who is signed in): the kernel keeps it
      // from shared caches, also when it is an error page.
      // A failed settlement marks it in `#expireCookies`, existing session or not.
      if (this.#session.exists) ctx.cookies.markPrivate();
      // A failed write-back keeps the session cookie — a store blip signs nobody out.
      if (settled.outcome === 'failed') this.#expireCookies(ctx, cookie, settled.expire, settled.rotation);
    } finally {
      // Signed in or out: the old session is gone — whoever listened through it stops (its live streams, everywhere).
      for (const ended of settled.ended) await this.#endings.ended(sessionScope(ended));
    }
  }

  /**
   * A failed settlement: the answer is private, and never carries a cookie with a value — what holds only with the new session
   * goes, and with `session` so does the id the request wanted to end. Each deletion is tried on its own: one that cannot be
   * written (a `__Host-` name without `secure`) is logged and does not spare the others.
   */
  #expireCookies(ctx: HttpContext, cookie: string, bound: readonly BoundCookie[], session: boolean): void {
    ctx.cookies.markPrivate();
    const gone = { maxAge: 0, expires: new Date(0) };

    for (const entry of bound) {
      try {
        ctx.cookies.set(entry.name, '', { ...entry.options, ...gone });
      } catch (error) {
        this.#report(`The cookie ${entry.name} could not be expired after the session failed to save`, error);
      }
    }

    if (session && ctx.cookies.get(cookie) !== undefined) {
      try {
        // Explicit options: a `__Host-` name needs `secure`, which `CookieJar.delete()` does not take.
        const { secure, sameSite } = this.#config;

        ctx.cookies.set(cookie, '', { secure, sameSite, ...gone });
      } catch (error) {
        this.#report('The session cookie could not be expired after the session failed to save', error);
      }
    }
  }

  /** Masked by the app's Redactor: the names its packages add (this one's cookie) count too. */
  #report(message: string, error: unknown): void {
    try {
      const redactor = this.#container.has(Redactor) ? this.#container.make(Redactor) : new Redactor();

      this.#warn(message, { exception: redactor.text(String(shownFor(error) ?? error)) });
    } catch {
      // the entry is lost; the effect it reports stands
    }
  }

  /** Never throws, also for a logger that throws or rejects: a log line must not change the answer or end the process. */
  #warn(message: string, context: Record<string, unknown>): void {
    try {
      const written: unknown = this.#logger.warn(message, context);

      if (typeof (written as { then?: unknown } | null | undefined)?.then === 'function')
        (written as PromiseLike<unknown>).then(undefined, () => {});
    } catch {
      // the entry is lost; what it reports stands
    }
  }

  /**
   * The session's lock for a route that `block()`s — taken before the session is read, through the app's cache (atomic
   * locks), keyed by the session's store key (never its id), and renewed while the request lives. Nothing to lock without a session cookie: a new session is
   * nobody else's.
   */
  async #block(ctx: HttpContext, id: string | undefined): Promise<LockLease | undefined> {
    const blocking = ctx.route?.blocking;

    if (!blocking || !id || !SESSION_ID.test(id)) return undefined;
    const cache = await import('@marmeon/cache').catch(() => undefined);

    if (!cache || !this.#container.has(cache.Cache)) {
      throw new Error(
        `Route ${ctx.route.path} uses block(): that needs the cache's atomic locks — install @marmeon/cache (marmeon add cache; if the app does not boot yet: pnpm add -E @marmeon/cache@<version of your app>).`,
      );
    }

    const lock = this.#container.make(cache.Cache).lock(`session:${sessionKey(id)}`, blocking.lockSeconds);
    const internal = await import('@marmeon/cache/internal');

    const lease = await internal.holdLock(lock, blocking.waitSeconds);

    if (!lease) {
      // Busy longer than the route waits: 423 Locked — the browser may try again. The error page may read the session (who is
      // signed in), never write it.
      await this.#session.start(id);
      this.#session.lock((what) => this.#readOnly.permit(what));
      throw new HttpError(423, undefined, { 'retry-after': String(Math.ceil(blocking.lockSeconds)) });
    }

    return lease;
  }

  /** After the response: now and then, clean up expired sessions — the client does not wait for it. */
  async terminate(): Promise<void> {
    if (Math.random() >= this.#lottery.chance) return;
    try {
      await this.#store.gc(this.#config.lifetimeMinutes * 60);
    } catch (error) {
      // Masked by the app's Redactor: the names its packages add (this one's cookie) count too.
      const redactor = this.#container.has(Redactor) ? this.#container.make(Redactor) : new Redactor();

      this.#warn('Session garbage collection failed', { exception: redactor.text(String(shownFor(error) ?? error)) });
    }
  }
}
