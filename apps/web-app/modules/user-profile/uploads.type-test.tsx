import type { ContextOf } from '@marmeon/http';
import type { Upload } from '@marmeon/http/page';
import { FileInput, useForm, type FormField } from '@marmeon/react';
import { upload, type TemporaryUpload } from '@marmeon/storage';
import type { TestApp } from '@marmeon/testing';
import type { SendSupportMessageRequest } from '../support/controllers/SendSupportMessageController.ts';
import type { UpdateAvatarRequest } from './controllers/UpdateAvatarController.ts';

// Uploads as types — checked by `pnpm typecheck`, never run.

/** On the server: an upload() field is a verified TemporaryUpload — never the token string. */
export function serverTypes(ctx: ContextOf<typeof UpdateAvatarRequest>) {
  const avatar: TemporaryUpload = ctx.body.avatar;
  void avatar.store;
  // @ts-expect-error — the field is the verified upload, not its token
  const token: string = ctx.body.avatar;
  void token;

  upload({ maxBytes: 1_000_000, mime: ['image/png', 'application/pdf'] });
  // @ts-expect-error — a type uploads cannot recognise by its bytes (did you mean …)
  upload({ maxBytes: 1_000_000, mime: ['image/pgn'] });
  // @ts-expect-error — SVG is never accepted: a browser runs script in it
  upload({ maxBytes: 1_000_000, mime: ['image/svg+xml'] });
  // @ts-expect-error — not a type at all
  upload({ maxBytes: 1_000_000, mime: ['text/csv'] });

  upload({ maxBytes: 1_000_000, mime: ['image/png', 'image/jpeg'], dimensions: { maxPixels: 40_000_000 } });
  // @ts-expect-error — dimensions needs mime: any type would let a file through unmeasured
  upload({ maxBytes: 1_000_000, dimensions: { maxPixels: 40_000_000 } });
  // A type that is no image passes without a pixel check; the images of the rule are measured.
  upload({ maxBytes: 1_000_000, mime: ['image/png', 'application/pdf'], dimensions: { maxPixels: 40_000_000 } });
  // @ts-expect-error — a PDF alone: dimensions needs a measured type beside it
  upload({ maxBytes: 1_000_000, mime: ['application/pdf'], dimensions: { maxPixels: 40_000_000 } });
  upload<'application/pdf', { maxPixels: 40_000_000 }>({
    maxBytes: 1_000_000,
    mime: [
      'dimensions needs one of image/gif, image/jpeg, image/png, image/webp in mime, beside any of application/pdf, application/zip',
    ],
    dimensions: { maxPixels: 40_000_000 },
  });
  // @ts-expect-error — ffmpeg reads an image inside an MP3, such as its cover
  upload({ maxBytes: 1_000_000, mime: ['image/png', 'audio/mpeg'], dimensions: { maxPixels: 40_000_000 } });
  // @ts-expect-error — an MP4 container can hold an image a decoder reads
  upload({ maxBytes: 1_000_000, mime: ['image/png', 'video/mp4'], dimensions: { maxPixels: 40_000_000 } });
  // @ts-expect-error — an image type that cannot be measured is refused beside a measured one
  upload({ maxBytes: 1_000_000, mime: ['image/png', 'image/avif'], dimensions: { maxPixels: 40_000_000 } });
  // The text the compiler shows for those mistakes: naming it as the expected type compiles only while it is exactly this.
  upload<'image/png' | 'image/avif', { maxPixels: 40_000_000 }>({
    maxBytes: 1_000_000,
    mime: [
      'image/png',
      "'image/avif' is not measured — its header holds the container's size, not the decoded image's (dimensions takes image/gif, image/jpeg, image/png, image/webp)",
    ],
    dimensions: { maxPixels: 40_000_000 },
  });
  // @ts-expect-error — at least one limit
  upload({ maxBytes: 1_000_000, mime: ['image/png'], dimensions: {} });
  // @ts-expect-error — a text file has no pixel size
  upload({ maxBytes: 1_000_000, text: true, dimensions: { maxPixels: 40_000_000 } });
  // @ts-expect-error — not a limit dimensions knows
  upload({ maxBytes: 1_000_000, mime: ['image/png'], dimensions: { maxPixel: 40_000_000 } });

  upload({ maxBytes: 1_000_000, text: true });
  // @ts-expect-error — text and mime are two statements about the same file
  upload({ maxBytes: 1_000_000, text: true, mime: ['image/png'] });
}

/** In the browser: the field holds an Upload (or nothing yet); `form.field()` only for upload fields. */
export function ClientTypes() {
  const avatar = useForm('user-profile.avatar.update', { avatar: null }, { params: { user: 1 } });
  const value: Upload | null = avatar.data.avatar;
  void value?.progress;
  const profile = useForm('user-profile.update', { name: '', bio: '' }, { params: { user: 1 } });
  // @ts-expect-error — `bio` has no upload() rule (and this form has no upload field)
  profile.field('bio');
  // @ts-expect-error — not a field of this form
  avatar.field('avatr');
  // @ts-expect-error — an upload field takes an Upload, never a string
  avatar.set('avatar', 'tu_…');
  // @ts-expect-error — `multiple` needs a list field; this one holds one file
  void (<FileInput field={avatar.field('avatar')} multiple />);
  const tokens = useForm('auth.tokens.store', { name: '', abilities: [], current_password: '' });
  // @ts-expect-error — a list of strings is no upload field
  tokens.field('abilities');
  return <FileInput field={avatar.field('avatar')} accept="image/png" />;
}

/** A list of files (`r.array(upload(…))`): a list of verified uploads on the server, a list of `Upload`s in the browser. */
export function listTypes(ctx: ContextOf<typeof SendSupportMessageRequest>) {
  const screenshots: TemporaryUpload[] = ctx.body.screenshots;
  void screenshots;
  // @ts-expect-error — the items are the verified uploads, not their tokens
  const tokens: string[] = ctx.body.screenshots;
  void tokens;
}

export function ClientListTypes() {
  const form = useForm('support.contact.send', { message: '', screenshots: [] });
  // @ts-expect-error — a list field starts as a list: an empty one means no file
  useForm('support.contact.send', { message: '' });
  const list: readonly (Upload | null)[] = form.data.screenshots;
  void list;
  // @ts-expect-error — `message` is no upload field
  form.field('message');
  // @ts-expect-error — the list holds uploads, never tokens
  form.set('screenshots', ['tu_…']);
  // A component of the app's own takes any upload field as a plain `FormField`.
  const single: FormField = useForm('user-profile.avatar.update', { avatar: null }, { params: { user: 1 } }).field('avatar');
  const listed: FormField = form.field('screenshots');
  void [single, listed];
  return <FileInput field={form.field('screenshots')} multiple accept="image/png" />;
}

/** In tests: `app.upload(route, field, file)` — the field must be one of the route's upload fields. */
export async function testTypes(app: TestApp) {
  const file = new File(['png'], 'a.png');
  const token: string = await app.upload('user-profile.avatar.update', 'avatar', file, { user: 1 });
  void token;
  // @ts-expect-error — `bio` has no upload() rule on this route
  await app.upload('user-profile.update', 'bio', file, { user: 1 });
  // @ts-expect-error — the route takes a user
  await app.upload('user-profile.avatar.update', 'avatar', file);
  // @ts-expect-error — a list of strings is no upload field
  await app.upload('auth.tokens.store', 'abilities', file);
  // A list field takes one file per call: each its own token.
  const listed: string = await app.upload('support.contact.send', 'screenshots', file, { locale: 'en' });
  void listed;
}
