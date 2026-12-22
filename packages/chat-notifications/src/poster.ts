import type { Clock, Logger } from '@marmeon/core';
import { readBoundedText, retryAfterSeconds } from '@marmeon/core/internal';
import { FetchError, type HttpClient } from '@marmeon/fetch';
import { checkWebhook, type WebhookHref } from './destination.ts';
import { abortedDelivery, ChatDeliveryError, type ChatDeliveryReason, ChatError } from './errors.ts';
import type { ChatContent } from './message.ts';
import { addressProblem, type ChatTargets, type PreparedChat, type Rendered, type Target } from './targets.ts';

/** The error code a provider's answer names, in the short form of that provider and nothing else: the body is the provider's, not ours. */
function providerCode(driver: string, text: string): string | undefined {
  const body = text.trim();

  if (driver === 'slack') return /^[a-z_]{1,64}$/.test(body) ? body : undefined;
  if (driver !== 'discord' && driver !== 'teams') return undefined;
  let parsed: unknown;

  try {
    parsed = JSON.parse(body);
  } catch {
    return undefined;
  }

  if (typeof parsed !== 'object' || parsed === null) return undefined;
  if (driver === 'discord') {
    const { code } = parsed as { code?: unknown };

    return typeof code === 'number' && Number.isSafeInteger(code) && code >= 0 ? String(code) : undefined;
  }

  const { error } = parsed as { error?: unknown };
  const code = typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : undefined;

  return typeof code === 'string' && /^[A-Za-z0-9_.]{1,64}$/.test(code) ? code : undefined;
}

/** The most of a failed answer's body that is read, to find the provider's code. */
const MAX_ANSWER_BYTES = 16 * 1024;

export interface PosterOptions {
  readonly targets: ChatTargets;
  /** Resolved for every request, so a test's `HttpClientFake` is the one used. */
  readonly http: () => HttpClient;
  readonly logger: Logger;
  readonly clock: Clock;
  /** Protected environment: the log sink writes no text. */
  readonly protected: boolean;
}

/**
 * Waits for a log line that is the delivery, until `signal` aborts: a logger whose promise never settles must not outlive it.
 * The race also handles a promise that rejects after the abort.
 */
async function lineWritten(
  write: () => unknown,
  signal: AbortSignal | undefined,
  aborted: () => ChatDeliveryError,
): Promise<void> {
  if (signal === undefined) return void (await write());
  if (signal.aborted) throw aborted();
  const stop = Promise.withResolvers<never>();
  const onAbort = () => stop.reject(aborted());

  // nobody waits for it when the logger aborts the signal and then throws
  stop.promise.catch(() => undefined);
  signal.addEventListener('abort', onAbort, { once: true });

  try {
    await Promise.race([write(), stop.promise]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

/**
 * Posts one chat message that its own `ChatTargets` prepared: nothing another configuration or a hand-built object carries. It
 * checks the address itself, every time, whoever calls it (the notifier, or the worker with a payload read from the queue), and
 * only the address the guard returned is requested. The only caller of `HttpClient.fetch` in this package.
 * @internal
 */
export class ChatPoster {
  readonly #options: PosterOptions;

  constructor(options: PosterOptions) {
    this.#options = options;
  }

  /**
   * Posts what `prepared` holds to its target, or under `CHAT_DRIVER=log` writes where it would go and sends nothing. Throws
   * `ChatDeliveryError` (`refused` before any request for an address the driver does not accept) or `ChatError` for a delivery
   * these targets did not prepare, before any request or log. An aborted `signal` ends the request; under `CHAT_DRIVER=log` it
   * writes nothing, or stops waiting for a line the logger has not finished: `ChatDeliveryError` (`unavailable`). A logger that fails on that line fails the call with its error. No message names a webhook address.
   */
  async deliver(prepared: PreparedChat, signal?: AbortSignal): Promise<void> {
    if (!this.#options.targets.owns(prepared))
      throw new ChatError('The chat message was not prepared by this chat configuration.');
    const { target, content, rendered } = prepared;

    if (target.sink) return this.#log(target, content, signal);
    // prepare() never makes this state; the branch refuses if that changes
    if (target.driver === undefined || rendered === undefined) throw this.#refused(target, 'it has no driver');
    const checked = checkWebhook(target.url, target.driver, target.driverName);

    if (!checked.ok) throw this.#refused(target, checked.problem);

    return this.#post(checked.href, rendered, target, signal);
  }

  /** The `log` sink: the address is checked (its driver's rule when it names one, the basic rule otherwise) and never requested. */
  async #log(target: Target, content: ChatContent, signal: AbortSignal | undefined): Promise<void> {
    const problem = addressProblem(target);

    if (problem !== undefined) throw this.#refused(target, problem);
    // The line is the delivery: a sink that fails, also by rejecting, fails deliver(). As a request would, an aborted send is not
    // logged as sent.
    await lineWritten(
      () =>
        this.#options.logger.info(`Chat message to ${target.label} (CHAT_DRIVER=log: not sent)`, {
          destination: target.label,
          title: content.title,
          ...(this.#options.protected ? {} : { text: content.text, fields: content.fields }),
        }),
      signal,
      () => abortedDelivery(target.label),
    );
  }

  #refused(target: Target, problem: string): ChatDeliveryError {
    return new ChatDeliveryError('refused', `The chat message to ${target.label} was refused: ${problem}`);
  }

  async #post(href: WebhookHref, request: Rendered, target: Target, signal: AbortSignal | undefined): Promise<void> {
    const url = new URL(href);

    // the query of the address is left as written unless the driver adds to it
    for (const [key, value] of request.search) url.searchParams.set(key, value);
    let response: Response;

    try {
      response = await this.#options.http().fetch(url, {
        method: 'POST',
        json: request.json,
        redirect: 'error',
        timeout: 10,
        // The client throws before the status is known when the answer declares more than this, which would turn a posted message
        // into a retry (a second post) and a 404 or 429 into `unavailable`: so the client's limit is out of the way. A declared length
        // above 2^53 - 1 still exceeds it (`too-large`, before the status). No path reads the body unbounded: a 2xx answer is
        // discarded, anything else is read through `readBoundedText`. Keep it so: `text()` or `json()` on this response would read
        // without a limit.
        maxResponseBytes: Number.MAX_SAFE_INTEGER,
        headers: { accept: 'application/json, text/plain' },
        ...(signal === undefined ? {} : { signal }),
      });
    } catch (error) {
      throw this.#failed(target, error);
    }

    if (response.status >= 200 && response.status < 300) {
      await response.body?.cancel().catch(() => undefined);

      return;
    }

    // an answer that cannot be read, or is longer than the limit, is no text: it still has its status
    const text = await readBoundedText(response, MAX_ANSWER_BYTES);

    throw this.#answered(target, response.status, providerCode(target.driverName, text), response.headers.get('retry-after'));
  }

  #answered(target: Target, status: number, code: string | undefined, retryAfter: string | null): ChatDeliveryError {
    let reason: ChatDeliveryReason;
    let seconds: number | undefined;

    if (status === 429) {
      reason = 'throttled';
      seconds = retryAfterSeconds(retryAfter, this.#options.clock.now());
    } else if (status === 404 || status === 410) {
      reason = 'gone';
    } else if (status === 408 || status === 425 || status >= 500) {
      reason = 'unavailable';
      if (status === 503) seconds = retryAfterSeconds(retryAfter, this.#options.clock.now());
    } else {
      reason = 'rejected';
    }

    const message =
      `The chat message to ${target.label} was not delivered: ${target.driverName} answered ${status}${code === undefined ? '' : ` (${code})`}.` +
      (reason === 'gone' ? ' The webhook was deleted or disabled; it is not tried again.' : '');

    return new ChatDeliveryError(reason, message, {
      status,
      ...(code === undefined ? {} : { providerCode: code }),
      ...(seconds === undefined ? {} : { retryAfterSeconds: seconds }),
    });
  }

  /**
   * A request that did not complete. No cause is kept: a transport error can hold the address (the client wraps whatever a
   * transport throws), so only the reason of the `FetchError` goes into the message.
   */
  #failed(target: Target, error: unknown): ChatError {
    const base = `The chat message to ${target.label} was not delivered:`;

    if (!(error instanceof FetchError)) return new ChatDeliveryError('unavailable', `${base} the request failed.`);
    if (error.reason === 'refused') return new ChatDeliveryError('refused', `${base} the HTTP client refused the request.`);
    if (error.reason === 'redirects')
      return new ChatDeliveryError('rejected', `${base} the webhook answered with a redirect, which is not followed.`);

    if (error.reason === 'aborted') return abortedDelivery(target.label);

    return new ChatDeliveryError('unavailable', `${base} the request ${error.reason === 'timeout' ? 'timed out' : 'failed'}.`);
  }
}
