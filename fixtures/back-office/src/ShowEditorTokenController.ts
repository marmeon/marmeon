import type { GuardAccessToken } from '@marmeon/auth';
import { Controller, type HttpContext } from '@marmeon/http';
import type { OfficeUser } from './OfficeUser.ts';

/** Who the bearer token of the back office's guard belongs to, and what it may do. */
export class ShowEditorTokenController extends Controller {
  handle(ctx: HttpContext<{ readonly user: OfficeUser; readonly token: GuardAccessToken<OfficeUser> }>) {
    return { id: ctx.user.id, name: ctx.user.name, token: { id: ctx.token.id, abilities: ctx.token.abilities } };
  }
}
