import type { ServiceProviderClass } from '@marmeon/core';
import type { Mailable, MailPreviewContext, PackageMailPreviews } from './index.ts';

declare const mailable: Mailable;

class InviteMail {
  static preview(): Mailable {
    return mailable;
  }
}

class NoPreview {}

export const accepted: PackageMailPreviews = {
  package: '@acme/board',
  mails: {
    InviteMail: async () => InviteMail,
    Plain: async () => ({ preview: () => mailable }),
  },
};

export const refused: PackageMailPreviews = {
  package: '@acme/board',
  mails: {
    // @ts-expect-error — a class without preview()
    NoPreview: async () => NoPreview,
    // @ts-expect-error — the module instead of the class
    Module: async () => ({ InviteMail }),
    // @ts-expect-error — a loader without a promise
    Direct: () => InviteMail,
    // @ts-expect-error — a preview() that needs a locale: the context's may be undefined
    Narrow: async () => ({
      preview: (context: MailPreviewContext & { locale: string }) => (context.locale ? mailable : mailable),
    }),
  },
};

// @ts-expect-error — no package
export const unnamed: PackageMailPreviews = { mails: {} };

export const fine: ServiceProviderClass = class {
  static mailPreviews = { package: '@acme/board', mails: { InviteMail: async () => InviteMail } };
};

// @ts-expect-error — mails holds loaders, not the classes
export const wrong: ServiceProviderClass = class {
  static mailPreviews = { package: '@acme/board', mails: { InviteMail } };
};
