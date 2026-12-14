// Type guarantees of a package's flash keys while the app declares none — checked by `tsc` (pnpm build / typecheck), never
// run. This package's `FlashData` stays empty, so the app's keys are open; `react` checks the same next to declared ones.
import type { CheckFlashKey, FlashKey, FlashValue } from './page.ts';
import { RedirectResult } from './redirect.ts';

declare module './page.ts' {
  interface PackageFlashData {
    'cms.form': { form: string; sent: boolean };
    form: { form: string };
  }
}

export function packageKeys() {
  // The package's key is typed for everyone.
  new RedirectResult('/').flash('cms.form', { form: 'contact', sent: true });
  // @ts-expect-error — `sent` is a boolean
  new RedirectResult('/').flash('cms.form', { form: 'contact', sent: 'yes' });
  // The app's own keys stay open: it declares none.
  new RedirectResult('/').flash('toast', { anything: 1 });
  // @ts-expect-error — a package's key needs a prefix
  new RedirectResult('/').flash('form', { form: 'contact' });
  // @ts-expect-error — a union with an open key would lose the package's type: it carries nothing
  new RedirectResult('/').flash(Math.random() > 0.5 ? 'cms.form' : 'toast', 42);

  const open: string extends FlashKey ? true : false = true;
  const value: FlashValue<'cms.form'> = { form: 'contact', sent: false };
  const unknownValue: unknown extends FlashValue<'toast'> ? true : false = true;
  const mixed: [FlashValue<'cms.form' | 'toast'>] extends [never] ? true : false = true;
  const prefix: CheckFlashKey<'form'> = `'form' is a package's flash key without a prefix — PackageFlashData of @marmeon/http/page takes '<package>.form'`;

  return [open, value, unknownValue, mixed, prefix];
}
