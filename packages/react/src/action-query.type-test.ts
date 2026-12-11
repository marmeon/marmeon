// Type guarantees of an action's query where the app's routes have no entry for the name (a package's own type check) — checked by `tsc`, never run.
import type { Query } from '@marmeon/http/page';
import type { ActionSubmitOptions } from './use-action.ts';
import { useAction } from './use-action.ts';

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;

export function packageQuery(query: Equal<NonNullable<ActionSubmitOptions<'cms.entries.versions'>['query']>, Query>) {
  const checked: true[] = [query];

  return checked;
}

export async function packageSubmit() {
  const versions = useAction('cms.entries.versions');

  await versions.submit({ query: { page: 2, tag: ['a', 'b'] } });
  // Type '{}' is not assignable to type 'QueryValue'.
  // @ts-expect-error
  await versions.submit({ query: { page: {} } });
}
