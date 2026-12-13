// Type guarantees of `isSentBackTo` — checked by `tsc` (pnpm build / typecheck), never run.
import type { PageInfo, SharedProps } from '../page.ts';
import type { PageObject } from '../protocol.ts';
import { isSentBackTo } from './adapter.ts';

export function sentBack(page: PageObject, info: PageInfo<SharedProps>) {
  isSentBackTo(page, 'a');
  // What `usePage()` gives a view: props without an index signature.
  isSentBackTo(info, 'a');
  isSentBackTo({ props: { _form: 'a' } }, undefined);
  // @ts-expect-error — a form's name is a string
  isSentBackTo(page, 1);
  // @ts-expect-error — the page's props are an object
  isSentBackTo({ props: 1 }, 'a');
}
