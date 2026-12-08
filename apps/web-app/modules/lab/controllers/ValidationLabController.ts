import { failOnDuplicate } from '@marmeon/database';
import { abort, defineRequest, type ContextOf } from '@marmeon/http';
import { rules as r, toLocalDateTime, type CheckIssue, type CheckPath } from '@marmeon/validation';
import { UserRepository } from '#modules/auth';
import { LabConfig } from '../config.ts';
import { LabController } from './ShowLabPageController.ts';

/** `authorize` of the lab's forms: a 404 unless the lab is on — before the schema runs (it asks the database). */
export class LabGate {
  readonly #enabled: boolean;

  constructor(config: LabConfig) {
    this.#enabled = config.enabled;
  }

  open(): boolean {
    if (!this.#enabled) abort(404);
    return true;
  }
}

/** Invitation codes, looked up asynchronously — as a table or another service would be: what an async `custom()` asks. */
export class LabInvites {
  static readonly CODES: readonly string[] = ['MARMEON-2026', 'LAB-INVITE'];

  async valid(code: string): Promise<boolean> {
    await Promise.resolve();
    return LabInvites.CODES.includes(code);
  }
}

/** The rules of @marmeon/validation at work: one form, every kind of message, in English and German. */
export class ShowValidationLabController extends LabController {
  handle() {
    this.enabled();
    return this.view('lab/Validation', {});
  }
}

/** The characters that change the direction of the text around them. */
function withoutBidiControls(text: string): string {
  return text.replace(/[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g, '');
}

/** What both of the lab's forms take — the rules of a value; the database's ones come per form. */
const fields = {
  // Bidirectional control characters (they reorder the text on screen) come off first: a name of nothing else is "required", and `max()` counts what is left.
  name: r.string().normalize(withoutBidiControls).trim().required().max(40),
  email: r.string().trim().lowercase().required().email().max(255),
  website: r.url().nullable(),
  age: r.integer().between(1, 150).optional(),
  terms: r.accepted(),
  // A date as `<input type="date">` sends it, a port as a form spells it.
  starts: r.date().optional(),
  ends: r.date().optional(),
  port: r.port().optional(),
  // A `datetime-local` field read in the zone another field names: it becomes an instant, 02:30 of the night the clocks go forward
  // is 03:30. `toLocalDateTime()` is the way back, what an edit form would show.
  time_zone: r.timeZone().optional(),
  at: r.localDateTime({ field: 'time_zone' }).optional(),
  // Asked asynchronously (a table, a service): on submit only — an async check never runs live unless it says .live(). An empty
  // field reaches the check as '' (a string's empty value is a value) — no code, nothing to ask.
  invite: r
    .string()
    .trim()
    .custom(
      async (code, { request }) =>
        code === '' || (await request!.resolve(LabInvites).valid(code)) || 'This invitation code is unknown.',
    )
    .optional(),
  // An account the form names: it must exist — on submit only, like every database rule (no enumeration while typing).
  inviter: r.email().exists(UserRepository, 'email').optional(),
  kind: r.in(['person', 'company']).default('person'),
  // A tree a form cannot type (JSON): a check walks it and reports the tag that is wrong at its own path, `outline.items.1.tags.0`.
  outline: r
    .value<Outline | undefined>((value) =>
      value === undefined || isOutline(value) ? undefined : 'An outline is a list of items with tags.',
    )
    .optional()
    .custom(unknownTags),
};

/** A tree of items, each with tags — what `outline` takes. */
interface Outline {
  items: { title: string; tags: string[] }[];
}
const TAGS: readonly string[] = ['draft', 'review', 'done'];

function isOutline(value: unknown): value is Outline {
  const items = (value as Partial<Outline> | null)?.items;
  return (
    Array.isArray(items) &&
    items.every(
      (item) =>
        typeof item?.title === 'string' && Array.isArray(item.tags) && item.tags.every((tag: unknown) => typeof tag === 'string'),
    )
  );
}

/** Every tag that is not known is an error at its own place in the tree — the path is typed against `Outline`. */
function unknownTags(outline: Outline | undefined): CheckIssue<CheckPath<Outline>>[] {
  return (outline?.items ?? []).flatMap((item, index) =>
    item.tags.flatMap((tag, at) =>
      TAGS.includes(tag) ? [] : [{ path: ['items', index, 'tags', at], message: `The tag "${tag}" is unknown.` }],
    ),
  );
}

/** A company needs its VAT number — checked only for one (`when`). */
const company = (data: { kind: 'person' | 'company' }) => data.kind === 'company';
const vat = {
  vat: r
    .string()
    .trim()
    .required()
    .regex(/^[A-Z]{2}[0-9A-Z]{8,12}$/, 'A VAT number: two letters, then 8 to 12 letters or digits.'),
};

/** Checks over several fields, run once each is valid: the first reports at `ends`, the second belongs to the form (`_`). */
const endsAfterStart = (data: { starts?: string; ends?: string }) => !data.starts || !data.ends || data.ends >= data.starts;
const startsWithEnd = (data: { starts?: string; ends?: string }) =>
  !data.ends || !!data.starts || 'Give a start date with the end date.';
const endsAt = { message: 'The end comes before the start.', field: 'ends' } as const;
// The fields' names in messages, by key — the registration's labels (`Das Feld E-Mail …`).
const attributes = { name: 'auth.register.name', email: 'auth.register.email' };

export const ValidationLabRequest = defineRequest({
  schema: r
    .object({ ...fields, email: fields.email.unique(UserRepository, 'email') })
    .custom(endsAfterStart, endsAt)
    .custom(startsWithEnd)
    .when(company, vat),
  attributes,
  authorize: (_ctx, resolve) => resolve(LabGate).open(),
});

/**
 * The same form without the friendly `unique` — as if a second request had raced past it: the unique index answers, and
 * `failOnDuplicate()` turns its conflict into the same 422, in the request's language and with its `attributes` (the router lends
 * them).
 */
export const RaceValidationLabRequest = defineRequest({
  schema: r.object(fields).custom(endsAfterStart, endsAt).custom(startsWithEnd).when(company, vat),
  attributes,
  authorize: (_ctx, resolve) => resolve(LabGate).open(),
});

/** What a valid form says: the account, and the time as an instant and as the field shows it again in its zone. */
function validMessage(body: { name: string; email: string; at?: string | undefined; time_zone?: string | undefined }): string {
  const time =
    body.at !== undefined && body.time_zone !== undefined
      ? ` At ${body.at} (${toLocalDateTime(body.at, body.time_zone)} in ${body.time_zone}).`
      : '';
  return `Valid: ${body.name} <${body.email}> — nothing was saved.${time}`;
}

/** A sentinel: the insert of the lab only shows the index at work — it is rolled back every time. */
class RolledBack extends Error {}

/** Takes the form — valid means nothing more here: the account is inserted to meet the unique index, then rolled back. */
abstract class StoresInLab extends LabController {
  readonly #users: UserRepository;

  constructor(config: LabConfig, users: UserRepository) {
    super(config);
    this.#users = users;
  }

  protected async tryInsert(body: { name: string; email: string }): Promise<void> {
    await this.#users
      .transaction(async (users) => {
        // The unique index is the truth (two requests at once): a conflict on `email` is a 422 at the field, the transaction rolled back.
        await failOnDuplicate(
          'email',
          () => users.insert({ name: body.name, email: body.email, password: 'lab: never saved', locale: 'en' }),
          body,
        );
        throw new RolledBack();
      })
      .catch((error: unknown) => {
        if (!(error instanceof RolledBack)) throw error;
      });
  }
}

export class StoreValidationLabController extends StoresInLab {
  static request = ValidationLabRequest;

  async handle(ctx: ContextOf<typeof ValidationLabRequest>) {
    this.enabled();
    await this.tryInsert(ctx.body);
    return this.redirect('/lab/validation').flash('toast', { kind: 'success', message: validMessage(ctx.body) });
  }
}

export class RaceValidationLabController extends StoresInLab {
  static request = RaceValidationLabRequest;

  async handle(ctx: ContextOf<typeof RaceValidationLabRequest>) {
    this.enabled();
    await this.tryInsert(ctx.body);
    return this.redirect('/lab/validation').flash('toast', { kind: 'success', message: validMessage(ctx.body) });
  }
}
