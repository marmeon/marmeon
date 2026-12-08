import { token, type Application, type Duration } from '@marmeon/core';
import { RENDER_MAIL, rendersMail } from './content.ts';
import type { MailSentReporter } from './events.ts';
import { messageIdOf } from './events.ts';
import { fromHtml, Html } from './html.ts';
import type { Address, Mailable, MailContent, MailMessage } from './message.ts';
import { toQueued, type QueuedMailPayload } from './queued.ts';
import { traceMail } from './trace.ts';
import type { MailReceipt, MailTransport } from './transports.ts';

/** Where and when a queued mail goes (`mailer.queue(mail, options)`). */
export interface QueueMailOptions {
  /** The queue (default: the connection's default queue). A worker without `--queue` takes it; one with `--queue` must name it. */
  readonly queue?: string;
  /** Send no earlier than this — seconds, or a duration (`{ minutes: 5 }`), at most 2147483647 seconds (about 68 years): more is a `QueueError`. The `sync` queue connection sends without the delay and logs a warning, one for all queued mails. */
  readonly delay?: Duration;
  /** The queue connection (default: `QUEUE_DRIVER`). */
  readonly connection?: string;
}

/** A mail that was handed to the transport: the composed message and the message id the provider returned for it. */
export interface SentMail extends MailMessage {
  /** The provider's message id; `undefined` when the transport has none (`log`, `array`). */
  readonly messageId: string | undefined;
}

/**
 * Sends mailables — `constructor(mailer: Mailer)`, then:
 *
 * ```ts
 * await this.#mailer.send(new WelcomeMail(user, url, t));                       // now: composed and handed to the transport
 * await this.#mailer.queue(new ResetPasswordMail(user, url, t), { queue: 'mail' }); // composed now, sent by a worker
 * ```
 */
export interface Mailer {
  send(mailable: Mailable): Promise<SentMail>;
  /**
   * Composes the mail **now** and queues it **encrypted** for a worker to send — inside `connections.transaction()` only
   * once it commits. Resolves with the composed message. Needs @marmeon/queue and APP_KEY. See `docs/mail.md#sending-mails`.
   */
  queue(mailable: Mailable, options?: QueueMailOptions): Promise<MailMessage>;
}
export const Mailer = token<Mailer>('Mailer');

/** Puts a composed mail on the queue — the `marmeon.mail` job (`MailServiceProvider` wires it to @marmeon/queue). */
export type MailQueue = (payload: QueuedMailPayload, options: QueueMailOptions) => Promise<unknown>;

export class MailError extends Error {
  override name = 'MailError';
}

/** The mail driver cannot be set up: `MAIL_DRIVER` names a transport nobody brought, or a provider's factory breaks the contract. Stops the start. */
export class MailSetupError extends MailError {
  override name = 'MailSetupError';
}

/** Why a provider did not take a mail. Retrying helps for `throttled` and `unavailable` only. */
export type MailDeliveryReason = 'refused' | 'rejected' | 'unauthorized' | 'throttled' | 'unavailable';

/**
 * Thrown by a transport when the provider did not take a mail. A queued mail is retried for `throttled` and `unavailable`
 * only (after `retryAfterSeconds` when given) and fails at once otherwise (see `permanent`). It takes no `cause` and its
 * message must not hold the provider's response text, which can echo addresses and content. See `docs/drivers.md#mail-transports`.
 */
export class MailDeliveryError extends MailError {
  readonly reason: MailDeliveryReason;
  declare readonly status?: number;
  declare readonly providerCode?: string;
  declare readonly retryAfterSeconds?: number;

  constructor(
    reason: MailDeliveryReason,
    message: string,
    options?: { status?: number; providerCode?: string; retryAfterSeconds?: number },
  ) {
    super(message);
    this.name = 'MailDeliveryError';
    this.reason = reason;
    if (options?.status !== undefined) this.status = options.status;
    if (options?.providerCode !== undefined) this.providerCode = options.providerCode;
    if (options?.retryAfterSeconds !== undefined) this.retryAfterSeconds = options.retryAfterSeconds;
  }

  /** True when sending the same mail again cannot succeed: `refused`, `rejected` and `unauthorized`. */
  get permanent(): boolean {
    return this.reason === 'refused' || this.reason === 'rejected' || this.reason === 'unauthorized';
  }
}

/** A message from a mailable: addresses normalized and checked, the default sender filled in. */
export async function compose(mailable: Mailable, defaultFrom: Address): Promise<MailMessage> {
  const envelope = await mailable.envelope();
  const content = await contentOf(mailable);
  const to = addresses(envelope.to);

  if (to.length === 0) throw new MailError(`${mailable.constructor.name} has no recipient.`);
  const headers = { ...envelope.headers };

  for (const [name, value] of Object.entries(headers)) {
    if (!/^[A-Za-z0-9-]+$/.test(name)) throw new MailError(`Invalid mail header name "${name}".`);
    singleLine(value, `header ${name}`);
  }

  checkLinks(mailable, content.html);

  return {
    from: address(envelope.from ?? defaultFrom),
    to,
    cc: addresses(envelope.cc),
    bcc: addresses(envelope.bcc),
    ...(envelope.replyTo ? { replyTo: address(envelope.replyTo) } : {}),
    subject: singleLine(envelope.subject, 'subject'),
    html: content.html,
    text: content.text,
    attachments: (await mailable.attachments?.()) ?? [],
    headers,
  };
}

/**
 * The default `Mailer`: composes, then hands the message to the configured transport — now (`send`), or through the queue
 * (`queue`). The transport is built on first use: an app that only queues mails never opens an SMTP connection in its
 * web process.
 */
export class TransportMailer implements Mailer {
  readonly #transport: () => MailTransport;
  readonly #from: Address;
  readonly #queue: MailQueue | undefined;
  readonly #app: Application | undefined;
  readonly #report: MailSentReporter | undefined;

  /** `app`: the mails are reported on its `mail.send` channel. `report`: tells the app a sent mail went out (`MailSent`). */
  constructor(
    transport: MailTransport | (() => MailTransport),
    from: Address,
    queue?: MailQueue,
    app?: Application,
    report?: MailSentReporter,
  ) {
    this.#transport = typeof transport === 'function' ? transport : () => transport;
    this.#from = from;
    this.#queue = queue;
    this.#app = app;
    this.#report = report;
  }

  async send(mailable: Mailable): Promise<SentMail> {
    const sent = await traceMail(this.#app, mailable.constructor.name, 'send', async () => {
      const message = await compose(mailable, this.#from);
      // After delivery nothing may throw: a retry would send the mail twice. A transport that resolves with nothing has no id.
      const receipt = (await this.#transport().send(message, {})) as MailReceipt | undefined;

      return { ...message, messageId: messageIdOf(receipt) };
    });

    await this.#report?.({ mailable: mailable.constructor.name, message: sent, messageId: sent.messageId, queued: false });

    return sent;
  }

  async queue(mailable: Mailable, options: QueueMailOptions = {}): Promise<MailMessage> {
    if (!this.#queue)
      throw new MailError(
        'mailer.queue() needs @marmeon/queue (add it to the app: marmeon add queue; if the app does not boot yet: pnpm add -E @marmeon/queue@<version of your app>) — or send the mail now: mailer.send().',
      );
    const queue = this.#queue;

    return traceMail(this.#app, mailable.constructor.name, 'queue', async () => {
      const message = await compose(mailable, this.#from);

      await queue({ mailable: mailable.constructor.name, message: toQueued(message) }, options);

      return message;
    });
  }
}

/** The mail's tags — the attributes are inside them; text (escaped) never is. */
const TAG = /<[a-z][^>]*>/gi;
/** Every `href` and `src` of a tag, quoted or not. */
const LINK = /(?<![\w-])(?:href|src)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/gi;
/** What a mail client can follow: a scheme (`https:`, `mailto:`, `tel:`, `cid:`) — or a place in the mail itself (`#top`). */
const ABSOLUTE = /^(?:[a-z][a-z\d+.-]*:|#)/i;

/**
 * Links in a mail are absolute: a mail client has nothing to resolve `notes/7` against, and a Host header must never decide
 * where a link points. Every link without a scheme is refused, `//host/…` too.
 */
function checkLinks(mailable: Mailable, html: string): void {
  for (const [tag] of html.matchAll(TAG)) {
    for (const match of tag.matchAll(LINK)) {
      const link = (match[1] ?? match[2] ?? match[3] ?? '').trim();

      if (ABSOLUTE.test(link)) continue;
      throw new MailError(
        `${mailable.constructor.name} links to "${link}" — a link in a mail must be absolute. Build it from APP_URL: new URL(path, config.url).href, or a signed URL with { base: config.url }.`,
      );
    }
  }
}

async function contentOf(mailable: Mailable): Promise<MailContent> {
  const content = await mailable.content();
  // An engine first: an Mjml is an Html, and would otherwise go out uncompiled and unchecked.
  const engine = rendersMail(content);
  const rendered = engine ? await content[RENDER_MAIL]() : content instanceof Html ? fromHtml(content) : content;

  if (engine && (typeof rendered?.html !== 'string' || typeof rendered?.text !== 'string')) {
    throw new MailError(`${mailable.constructor.name}'s template rendered no { html, text } strings.`);
  }

  if (typeof rendered?.html !== 'string' || typeof rendered?.text !== 'string') {
    throw new MailError(`${mailable.constructor.name}.content() must return mjml\`…\`, html\`…\` or { html, text } strings.`);
  }

  return rendered;
}

function addresses(value: Address | readonly Address[] | undefined): { address: string; name?: string }[] {
  if (value === undefined) return [];

  return (Array.isArray(value) ? value : [value as Address]).map(address);
}

const EMAIL = /^[^\s@<>()",;:\\[\]]+@[^\s@<>()",;:\\[\]]+$/;

function address(value: Address): { address: string; name?: string } {
  const { address: email, name } = typeof value === 'string' ? { address: value, name: undefined } : value;

  if (!EMAIL.test(email)) throw new MailError(`Invalid mail address "${email}".`);

  return name === undefined ? { address: email } : { address: email, name: singleLine(name, 'address name') };
}

/** No line breaks where a header goes: a "\r\nBcc: …" in a subject would add recipients (header injection). */
function singleLine(value: string, what: string): string {
  if (/[\r\n]/.test(value)) throw new MailError(`The mail's ${what} must be a single line.`);

  return value;
}
