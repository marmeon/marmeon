// Type guarantees of useFlash with several FlashData keys — checked by `tsc` (pnpm build / typecheck), never run.
// The augmentation is package-wide for tsc, so `toast` stays what the runtime tests send.
import type { CheckFlashKey, FlashMessage, FlashValue } from '@marmeon/http/page';
import { expectTypeOf } from 'vitest';
import { useFlash } from './flash.ts';

declare module '@marmeon/http/page' {
  interface FlashData {
    toast: { message: string };
    draft: { saved: boolean };
    'cms.taken': { by: string };
    notice: { text: string };
  }
  interface PackageFlashData {
    'cms.form': { form: string; sent: boolean };
    'cms.taken': { by: string };
    form: { form: string };
    notice: { text: string };
  }
}

export function severalKeys() {
  useFlash('toast', (data, message) => {
    const text: string = data.message;
    const id: string = message.id;

    // @ts-expect-error — `saved` belongs to the `draft` key
    data.saved;

    return [text, id];
  });
  useFlash('draft', (data) => {
    const saved: boolean = data.saved;

    // @ts-expect-error — `message` belongs to the `toast` key
    data.message;

    return saved;
  });
  // @ts-expect-error — not a key of the app
  useFlash('missing', () => {});
  const both: FlashMessage['key'] = 'draft';

  return both;
}

export function packageKeys() {
  // A package's key next to the app's declared ones: typed, and the app's keys stay what they are.
  useFlash('cms.form', (data) => {
    const sent: boolean = data.sent;

    // @ts-expect-error — `saved` belongs to the `draft` key
    data.saved;

    return sent;
  });
  // @ts-expect-error — still not a key: the package's declaration does not open the app's
  useFlash('missing', () => {});
  // @ts-expect-error — declared by the app and by a package
  useFlash('cms.taken', () => {});
  // @ts-expect-error — a package's key needs a prefix, also next to the app's declared ones
  useFlash('form', () => {});
  const key: FlashMessage['key'] = 'cms.form';

  // A key both declare carries nothing: no data fits it.
  expectTypeOf<FlashValue<'cms.taken'>>().toEqualTypeOf<never>();
  expectTypeOf<FlashMessage<'cms.form'>['data']>().toEqualTypeOf<{ form: string; sent: boolean }>();
  expectTypeOf<
    CheckFlashKey<'cms.taken'>
  >().toEqualTypeOf<"'cms.taken' is declared twice — in FlashData and in PackageFlashData of @marmeon/http/page: a package owns it, so the app declares a key of its own">();
  // The missing prefix wins over a key declared twice: the package broke the rule, so its declaration is the one to move.
  expectTypeOf<
    CheckFlashKey<'notice'>
  >().toEqualTypeOf<"'notice' is a package's flash key without a prefix — PackageFlashData of @marmeon/http/page takes '<package>.notice'">();
  expectTypeOf<
    CheckFlashKey<'form'>
  >().toEqualTypeOf<"'form' is a package's flash key without a prefix — PackageFlashData of @marmeon/http/page takes '<package>.form'">();
  expectTypeOf<
    CheckFlashKey<'missing'>
  >().toEqualTypeOf<"'missing' is not a flash key — declared are cms.form, cms.taken, draft, notice, toast (interfaces FlashData and PackageFlashData of @marmeon/http/page)">();

  return key;
}
