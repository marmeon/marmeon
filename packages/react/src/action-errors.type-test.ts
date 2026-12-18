// Type guarantees of an action's errors — keyed by every field path and '_', any string without a schema — checked by `tsc` (pnpm build / typecheck), never run.
// This package has no generated routes, so every route name is one without a known schema; paths of a nested body are checked in apps/web-app/modules/user-profile/actions.type-test.tsx and apps/web-app/modules/auth/test-router.type-test.tsx.
import { useAction, type ActionErrorKey, type ActionResultOf } from './index.ts';

export function errorKeys(result: Extract<ActionResultOf<'x.y'>, { kind: 'invalid' }>) {
  const action = useAction('x.y');
  const key: ActionErrorKey<'x.y'> = 'items.0.name';

  action.clearErrors('items.0.name', '_', key);

  return [action.errors['items.0.name'], action.errors._, result.errors['items.0.name'], result.errors._];
}
