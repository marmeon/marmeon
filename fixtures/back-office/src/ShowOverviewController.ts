import { Gate } from '@marmeon/auth';
import { Controller, type HttpContext } from '@marmeon/http';
import { BackOfficeConfig } from './BackOfficeConfig.ts';
import { EditorSettings } from './guard.ts';
import { OfficePolicy } from './OfficePolicy.ts';
import type { EditorUser } from './OfficeUser.ts';

/** The back office's first page: who is signed in, and what they may do. */
export class ShowOverviewController extends Controller {
  static readonly inject = [Gate, BackOfficeConfig, EditorSettings] as const;

  readonly #gate: Gate;
  readonly #config: BackOfficeConfig;
  readonly #settings: EditorSettings;

  constructor(gate: Gate, config: BackOfficeConfig, settings: EditorSettings) {
    super();
    this.#gate = gate;
    this.#config = config;
    this.#settings = settings;
  }

  async handle(ctx: HttpContext<{ readonly user: EditorUser }>) {
    const { rememberDays, sessionMaxHours } = this.#settings;

    return this.view('office::Overview', {
      name: ctx.user.name,
      users: this.#config.users,
      sessionMaxHours,
      // A remember-me cookie that outlasts those hours signs the browser in again, so the page says so.
      rememberDays: rememberDays * 24 > sessionMaxHours ? rememberDays : undefined,
      // A capability prop: the page offers publishing to editors only, and the policy decides again where publishing happens.
      canPublish: await this.#gate.allows(OfficePolicy, 'publish'),
    });
  }
}
