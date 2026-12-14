// Checked by `tsc` (pnpm build / typecheck), never run.
import { html, mjml, type Mjml } from './index.ts';
import type { MailFrame, MailLayout } from './index.ts';

// @ts-expect-error — a frame returns MJML, not a string
export const text: MailLayout = { frame: () => '<mjml></mjml>' };

// @ts-expect-error — a frame needs the preview
export const noPreview: MailFrame = { locale: 'de', body: mjml`<mj-text>x</mj-text>` };

// @ts-expect-error — a frame needs the locale
export const noLocale: MailFrame = { preview: 'p', body: mjml`<mj-text>x</mj-text>` };

export const asynchronous: MailLayout = { frame: async (): Promise<Mjml> => mjml`<mjml></mjml>` };

// @ts-expect-error — the body is an Mjml, not a string
export const stringBody: MailFrame = { locale: 'de', preview: 'p', body: '<mj-text>x</mj-text>' };

// @ts-expect-error — the body is an Mjml, not an Html
export const htmlBody: MailFrame = { locale: 'de', preview: 'p', body: html`<p/>` };

// @ts-expect-error — a frame returns an Mjml, not an Html
export const htmlFrame: MailLayout = { frame: () => html`` };

const german = ({ locale }: MailFrame & { locale: 'de' | 'en' }) => mjml`${locale}`;

// @ts-expect-error — a frame takes every locale, not only some
export const narrowed: MailLayout = { frame: german };
