import type { Application, StandardSchemaV1 } from '@marmeon/core';
import type { JobContext } from '@marmeon/queue';
import * as v from 'valibot';
import type { Attachment, MailMessage } from './message.ts';
import { messageIdOf, type MailSentReporter } from './events.ts';
import { traceMail } from './trace.ts';
import { MailDeliveryError, type SentMail } from './mailer.ts';
import type { MailTransport } from './transports.ts';

const address = v.object({ address: v.string(), name: v.optional(v.string()) });

const message = v.object({
  from: address,
  to: v.array(address),
  cc: v.array(address),
  bcc: v.array(address),
  replyTo: v.optional(address),
  subject: v.string(),
  html: v.string(),
  text: v.string(),
  attachments: v.array(
    v.object({
      filename: v.string(),
      content: v.string(),
      encoding: v.picklist(['utf8', 'base64']),
      contentType: v.optional(v.string()),
    }),
  ),
  headers: v.record(v.string(), v.string()),
});

/** An address as the queue keeps it. */
export interface QueuedMailAddress {
  address: string;
  name?: string | undefined;
}

/** A composed message as the queue keeps it: JSON, attachments as text or base64. */
export interface QueuedMailMessage {
  from: QueuedMailAddress;
  to: QueuedMailAddress[];
  cc: QueuedMailAddress[];
  bcc: QueuedMailAddress[];
  replyTo?: QueuedMailAddress | undefined;
  subject: string;
  html: string;
  text: string;
  attachments: { filename: string; content: string; encoding: 'utf8' | 'base64'; contentType?: string | undefined }[];
  headers: Record<string, string>;
}

/** What a queued mail carries: the composed message and, for logs, the mailable's class name. */
export interface QueuedMailPayload {
  mailable: string;
  message: QueuedMailMessage;
}

/** @internal The validation behind `SendQueuedMail.schema`; the type tests compare its output with `QueuedMailPayload`. */
export const queuedMailSchema = v.object({ mailable: v.string(), message });

/** The longest a provider's Retry-After holds a queued mail back: an hour. */
const MAX_RELEASE_SECONDS = 3600;

/**
 * The framework job behind `mailer.queue(mail)`: hands the message composed where it was queued to the transport.
 * **Encrypted** (APP_KEY): a queued mail carries what only its recipient may see, such as a reset link, so `jobs` and
 * `failed_jobs` keep only ciphertext. Delivery is at-least-once. See `docs/mail.md#sending-mails`.
 */
export class SendQueuedMail {
  static readonly job = 'marmeon.mail';
  static readonly schema: StandardSchemaV1<QueuedMailPayload> = queuedMailSchema;
  static readonly encrypted = true;
  static readonly tries = 5;
  static readonly backoff = [10, 60, 300];
  static readonly timeout = 30;

  readonly #transport: MailTransport;
  readonly #app: Application | undefined;
  readonly #report: MailSentReporter | undefined;

  constructor(transport: MailTransport, app?: Application, report?: MailSentReporter) {
    this.#transport = transport;
    this.#app = app;
    this.#report = report;
  }

  async handle(payload: QueuedMailPayload, job: JobContext): Promise<void> {
    let sent: SentMail;

    try {
      sent = await traceMail(this.#app, payload.mailable, 'worker', async () => {
        const message = fromQueued(payload.message);
        // The job id stays over retries, so every attempt of one mail carries the same key.
        const receipt = await this.#transport.send(message, { signal: job.signal, idempotencyKey: `marmeon-mail-${job.id}` });

        return { ...message, messageId: messageIdOf(receipt) };
      });
    } catch (error) {
      if (error instanceof MailDeliveryError) {
        // A transport parses the provider's Retry-After, so this is the first framework code to see the number: it is checked
        // and clamped here, and a wait is only worth a try while one is left (a release on the last attempt would hide the delivery error).
        // The wait is never shorter than the job's own backoff for this attempt: a provider that says "1 second" must not turn five tries
        // into four seconds, which a burst of throttled mails would drain into the failed jobs.
        const seconds = error.retryAfterSeconds;

        if (
          (error.reason === 'throttled' || error.reason === 'unavailable') &&
          seconds !== undefined &&
          Number.isFinite(seconds) &&
          seconds >= 0 &&
          job.attempt < job.tries
        ) {
          const backoff = SendQueuedMail.backoff[Math.min(Math.max(job.attempt, 1), SendQueuedMail.backoff.length) - 1] ?? 0;

          return job.release(Math.min(MAX_RELEASE_SECONDS, Math.max(1, Math.ceil(seconds), backoff)));
        }

        if (error.permanent) return job.fail(error);
      }

      throw error;
    }

    // The mail is out and the job is done: it does not wait for the listeners. A job that waited would hold its claim while a
    // stopping worker releases it, and the retry would send the mail twice. The reporter never rejects, and its listeners come
    // from the root container, so no job scope ends under them.
    void this.#report?.({ mailable: payload.mailable, message: sent, messageId: sent.messageId, queued: true });
  }
}

/** A message as the queue keeps it — binary attachments as base64. */
export function toQueued(message: MailMessage): QueuedMailMessage {
  return {
    from: plain(message.from),
    to: message.to.map(plain),
    cc: message.cc.map(plain),
    bcc: message.bcc.map(plain),
    ...(message.replyTo ? { replyTo: plain(message.replyTo) } : {}),
    subject: message.subject,
    html: message.html,
    text: message.text,
    attachments: message.attachments.map((attachment) => ({
      filename: attachment.filename,
      ...(typeof attachment.content === 'string'
        ? { content: attachment.content, encoding: 'utf8' as const }
        : { content: Buffer.from(attachment.content).toString('base64'), encoding: 'base64' as const }),
      ...(attachment.contentType === undefined ? {} : { contentType: attachment.contentType }),
    })),
    headers: { ...message.headers },
  };
}

/** The message back from the queue. */
export function fromQueued(queued: QueuedMailMessage): MailMessage {
  return {
    from: plain(queued.from),
    to: queued.to.map(plain),
    cc: queued.cc.map(plain),
    bcc: queued.bcc.map(plain),
    ...(queued.replyTo ? { replyTo: plain(queued.replyTo) } : {}),
    subject: queued.subject,
    html: queued.html,
    text: queued.text,
    attachments: queued.attachments.map((attachment): Attachment => ({
      filename: attachment.filename,
      content: attachment.encoding === 'base64' ? new Uint8Array(Buffer.from(attachment.content, 'base64')) : attachment.content,
      ...(attachment.contentType === undefined ? {} : { contentType: attachment.contentType }),
    })),
    headers: { ...queued.headers },
  };
}

function plain(value: { readonly address: string; readonly name?: string | undefined }): { address: string; name?: string } {
  return value.name === undefined ? { address: value.address } : { address: value.address, name: value.name };
}
