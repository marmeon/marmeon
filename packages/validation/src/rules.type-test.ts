// Type guarantees of the rules — checked by `tsc` (pnpm build / typecheck), never run. The messages, as the
// compiler shows them (directives removed once and read), are quoted in the comments.
import { defineRequest, type ContextOf, type FormOf, type QueryOf } from '@marmeon/router';
import { rules as r, type CheckAnswer, type CheckPath, type Rule, type StringRule } from './index.ts';

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const same = <A, B>(proof: Equal<A, B>) => proof;

/** A query as the repositories' are: its `where()` takes the columns of the rows and a value of the column's type. */
interface UserQuery {
  where<C extends 'id' | 'name' | 'email'>(
    column: C,
    operator: '=' | '<>',
    value: { id: number; name: string; email: string }[C],
  ): UserQuery;
}

/** A repository as @marmeon/database's are: `query()`, and `find()` says what a row has. */
class UserRepository {
  query(): UserQuery {
    throw new Error('never run');
  }

  find(_id: number): Promise<{ id: number; name: string; email: string } | undefined> {
    return Promise.resolve(undefined);
  }
}

// ——— A request's schema ———

export const UpdateProfileRequest = defineRequest({
  schema: r.object({
    name: r.string().trim().required().max(255),
    email: r
      .string()
      .trim()
      .lowercase()
      .required()
      .email()
      .max(255)
      .unique(UserRepository, 'email', { ignore: (ctx) => ctx.user.id }),
    website: r.url().nullable(),
    tags: r.array(r.string().max(30)).max(10).default([]),
  }),
  messages: { 'email.unique': 'profile.validation.email_taken' },
  attributes: { email: 'profile.fields.email' },
});

class UpdateProfileController {
  static request = UpdateProfileRequest;
  handle(ctx: ContextOf<typeof UpdateProfileRequest>) {
    // What the handler gets: the output — every field there, `tags` filled in.
    same<typeof ctx.body, { name: string; email: string; website: string | null; tags: string[] }>(true);

    return ctx.body;
  }
}

// What the browser sends: the input — `tags` may be left out (it has a default).
same<FormOf<UpdateProfileController>, { name: string; email: string; website: string | null; tags?: string[] | undefined }>(true);

export const ListPeopleRequest = defineRequest({
  query: r.query({
    sort: r.in(['name', '-name']).default('name'),
    page: r.integer().min(1).default(1),
    per_page: r.in([10, 25, 50]).default(10),
    q: r.string().optional(),
  }),
});

class ListPeopleController {
  static request = ListPeopleRequest;
  handle(ctx: ContextOf<typeof ListPeopleRequest>) {
    return ctx.query;
  }
}

// Strings in, typed values out: `page` a number, `per_page` one of the sizes — every field there but the optional one.
same<QueryOf<ListPeopleController>, { sort: 'name' | '-name'; page: number; per_page: 10 | 25 | 50; q?: string | undefined }>(
  true,
);

// Type 'NumberRule' is not assignable to type 'NumberRule & "Query field 'page' needs .default(…) — …"'.
//   Type 'NumberRule' is not assignable to type '"Query field 'page' needs .default(…) — a query is parsed field by field and never
//   answers 422; .optional() leaves it undefined"'.
// @ts-expect-error — a query field without a default
r.query({ page: r.integer().min(1) });

// Type 'Rule<{ city: string; } | undefined, { city: string; } | undefined>' is not assignable to type '"Query field 'address' is read
// from the URL as text — give it a rule that takes a string: r.string(), r.integer(), r.boolean(), r.in([…]), r.array(…)"'.
// @ts-expect-error — an object cannot come from a URL
r.query({ address: r.object({ city: r.string() }).optional() });

// ——— The output changes with the modifiers and transform ———

same<ReturnType<typeof r.string>['~standard']['types'], { readonly input: string; readonly output: string } | undefined>(true);
const optional = r.string().max(3).optional();

same<
  NonNullable<(typeof optional)['~standard']['types']>,
  { readonly input: string | undefined; readonly output: string | undefined }
>(true);
const wellFormed = r.string().trim().wellFormed().max(3);

same<NonNullable<(typeof wellFormed)['~standard']['types']>, { readonly input: string; readonly output: string }>(true);
same<typeof wellFormed, StringRule>(true);
const wellFormedOptional = r.string().wellFormed('Plain text only.').optional();

same<
  NonNullable<(typeof wellFormedOptional)['~standard']['types']>,
  { readonly input: string | undefined; readonly output: string | undefined }
>(true);
// @ts-expect-error — only the string rule has wellFormed()
r.integer().wellFormed();
// @ts-expect-error — the message is a key, a text or a function, not an options object
r.string().wellFormed({ message: 'x' });
const nullable = r.integer().nullable();

same<
  NonNullable<(typeof nullable)['~standard']['types']>,
  { readonly input: number | `${number}` | null; readonly output: number | null }
>(true);
const filled = r.boolean().default(false);

same<NonNullable<(typeof filled)['~standard']['types']>['output'], boolean>(true);
const words = r
  .string()
  .trim()
  .transform((text) => text.split(' '));

same<NonNullable<(typeof words)['~standard']['types']>, { readonly input: string; readonly output: string[] }>(true);
const counted = r.string().transform(async (text) => text.length);

same<NonNullable<(typeof counted)['~standard']['types']>['output'], number>(true);
const either = r.union([r.literal('all'), r.integer()]);

same<NonNullable<(typeof either)['~standard']['types']>['output'], 'all' | number>(true);
const terms = r.accepted();

same<NonNullable<(typeof terms)['~standard']['types']>['output'], true>(true);

// Conditional fields are optional in what comes out.
const company = r
  .object({ kind: r.in(['person', 'company']) })
  .when((data) => data.kind === 'company', { vat: r.string().required() });

same<NonNullable<(typeof company)['~standard']['types']>['output'], { kind: 'person' | 'company'; vat?: string | undefined }>(
  true,
);

// Property 'max' does not exist on type 'Rule<string | undefined, string | undefined>'.
// @ts-expect-error — the modifiers come last: after optional() the string's rules are gone
r.string().optional().max(3);

// Argument of type 'string' is not assignable to parameter of type 'number'.
// @ts-expect-error — a default is a value of the rule's output
r.integer().default('1');

// Argument of type '"mail"' is not assignable to parameter of type '"email" | "id" | "name"'.
// @ts-expect-error — unique() names a column of the repository's rows
r.string().unique(UserRepository, 'mail');

// ——— The query of unique() and exists(): the repository's ———

type Workspace = { id: number };
type Scoped = { user: { id: number }; params: { workspace: Workspace } };

r.integer().exists(UserRepository, 'id', { where: (query, ctx: Scoped) => query.where('id', '=', ctx.params.workspace.id) }); // typed ctx: fine
r.string().unique(UserRepository, 'email', { where: (query) => query.where('name', '=', 'Ada') }); // an untyped ctx stays any: fine

// @ts-expect-error — the column of `where` is one of the repository's rows
r.integer().exists(UserRepository, 'id', { where: (query) => query.where('team_id', '=', 1) });

// @ts-expect-error — the value has the column's type
r.integer().exists(UserRepository, 'id', { where: (query) => query.where('id', '=', 'one') });

// @ts-expect-error — a callback that returns something else than the query
r.string().unique(UserRepository, 'email', { where: () => 'nothing' });

// @ts-expect-error — a typo in an annotated ctx
r.integer().exists(UserRepository, 'id', { where: (query, ctx: Scoped) => query.where('id', '=', ctx.params.workspce.id) });

// @ts-expect-error — the callback takes the repository's query, not another one
r.integer().exists(UserRepository, 'id', { where: (query: { select(): void }) => query });

// Argument of type '"nope"' is not assignable to parameter of type '"kind"'.
// @ts-expect-error — confirmed() names a field of the object
company.confirmed('nope');

// A when-condition sees the other fields' output.
r.object({ count: r.integer() }).when((data) => data.count > 2, { reason: r.string() });

// Only true and false count, so the types refuse these. At run time a truthy answer of another type can be a TypeError; a
// falsy one, such as the `undefined` of the last, only leaves the block out.
// @ts-expect-error — `false | 1`
r.object({ kind: r.string() }).when((data) => data.kind === 'company' && 1, { vat: r.string() });
// @ts-expect-error — a string
r.object({ kind: r.string() }).when((data) => data.kind, { vat: r.string() });
// @ts-expect-error — `boolean | undefined`
r.object({ agree: r.boolean().optional() }).when((data) => data.agree, { note: r.string() });

// ——— Entries, r.value(), message functions ———

// An object's entries spread into another query keep their types.
const paging = r.query({ page: r.integer().min(1).default(1) });
const withTab = r.query({ ...paging.entries, tab: r.in(['all', 'mine']).default('all') });

export const ListWithTabRequest = defineRequest({ query: withTab });
same<NonNullable<(typeof withTab)['~standard']['types']>['output'], { page: number; tab: 'all' | 'mine' }>(true);

// r.value(): its own output and input — a form sends the input.
class Upload {
  readonly size = 0;
}
const file = r.value<Upload, string | null>((value) => (value instanceof Upload ? undefined : 'Choose a file.'));
const avatarForm = r.object({ avatar: file, cover: file.nullable() });

same<NonNullable<(typeof avatarForm)['~standard']['types']>['output'], { avatar: Upload; cover: Upload | null }>(true);
type AvatarInput = NonNullable<(typeof avatarForm)['~standard']['types']>['input'];
export const sent: AvatarInput = { avatar: 'token', cover: null };
export const back: { avatar: string | null; cover: string | null } = sent;

// A message may be a function (translatable()/trans()) — a number is none.
r.string().custom(
  (value) => value !== '',
  (_issue: object) => 'Fill this in.',
);
// Argument of type '42' is not assignable to parameter of type 'RuleMessage | undefined'.
// @ts-expect-error — a message is a key, a text or a message function
r.string().regex(/x/, 42);

// Type 'number' is not assignable to type 'void | RuleMessage | undefined'. — r.value()'s check answers a message or nothing.
// @ts-expect-error — a check answers a message, never a number
r.value<string>(() => 1);

// ——— .live() belongs on a field, never on a container ———

r.object({ slug: r.string().unique(UserRepository, 'email').live() }); // on the field: fine
// @ts-expect-error — on an object it would open every rule inside, the address too
r.object({ email: r.string().unique(UserRepository, 'email') }).live();
// The 'this' context of type 'ObjectRule<{ readonly email: StringRule; }, {}>' is not assignable to method's 'this' of type '".live() goes on
// the field whose being taken is no secret — r.object({ slug: r.string().unique(Teams, 'slug').live() }) — never on an object, a list
// or a union: it would open every rule inside."'.
// @ts-expect-error — on a list: put it on the item rule
r.array(r.string().unique(UserRepository, 'email')).live();

// ——— An empty string, by type: the types stay — '' is a string, and what a rule keeps is in its output ———

export const BlockRequest = defineRequest({
  schema: r.object({
    title: r.string().trim().required(),
    subtitle: r.string().max(120).optional(),
    style: r.in(['', 'bold']).optional(),
  }),
});
class BlockController {
  static request = BlockRequest;
  handle(ctx: ContextOf<typeof BlockRequest>) {
    // A subtitle cleared on purpose arrives as '' — a string; left out it is undefined.
    same<typeof ctx.body, { title: string; subtitle?: string | undefined; style?: '' | 'bold' | undefined }>(true);

    return ctx.body;
  }
}
// What a page builder sends to clear it.
export const cleared: FormOf<BlockController> = { title: 'Pricing', subtitle: '', style: '' };
// r.in() without '' among its options never gives '' (an empty <select> is missing there).
const align = r.in(['left', 'center']).optional();

same<NonNullable<(typeof align)['~standard']['types']>['output'], 'left' | 'center' | undefined>(true);

// ——— An object's custom() ———
const ends = r.object({ starts_at: r.string(), ends_at: r.string() });
const never = () => true;

ends.custom(never, { field: 'ends_at' }); // fine
ends.custom(never, { message: 'The end comes before the start.', field: 'starts_at' }); // fine
ends.custom(never, 'The end comes before the start.'); // fine
// @ts-expect-error — a typo in the field
ends.custom(never, { field: 'end_at' });
// @ts-expect-error — only an object's check reports at a field
r.string().custom(never, { field: 'x' });
// @ts-expect-error — the other rules take a message, not options
r.string().custom(never, { message: 'x' });
// A later condition sees the fields of the earlier blocks, optional; a field no block has stays an error.
r.object({ kind: r.in(['a', 'b']) })
  .when((data) => data.kind === 'b', { mid: r.in(['yes', 'no']) })
  .when(
    (data) => {
      const mid: 'yes' | 'no' | undefined = data.mid;
      // @ts-expect-error — an earlier block's field may be absent
      const sure: 'yes' | 'no' = data.mid;

      void sure;
      // @ts-expect-error — no block has this field
      data.nothing;

      return mid === 'yes';
    },
    { last: r.string() },
  );

// A block that repeats a base key does not narrow it for the next condition: the block may have been skipped.
r.object({ kind: r.in(['a', 'b']) })
  .when((data) => data.kind === 'b', { kind: r.literal('b'), extra: r.string() })
  .when((data) => data.kind === 'a' && data.extra === undefined, { last: r.string() });

// A block that repeats a base key may replace its value: the output and the next condition see either type.
const replaced = r.object({ n: r.string() }).when((d) => d.n === '5', { n: r.number() });

same<NonNullable<(typeof replaced)['~standard']['types']>['output'], { n: string | number }>(true);
same<NonNullable<(typeof replaced)['~standard']['types']>['input'], { n: string }>(true);
replaced.when(
  (d) => {
    const n: string | number = d.n;

    return n === 5;
  },
  { m: r.string() },
);
// Two blocks that share a field: it is optional and either type.
const twice = r
  .object({ k: r.string() })
  .when((d) => d.k === 'a', { x: r.literal('a') })
  .when((d) => d.k === 'b', { x: r.literal('b') });

same<NonNullable<(typeof twice)['~standard']['types']>['output'], { k: string; x?: 'a' | 'b' | undefined }>(true);

// @ts-expect-error — a field of when() is not there before .when()
ends.custom(never, { field: 'vat' });
r.object({ kind: r.in(['a', 'b']) })
  .when((data) => data.kind === 'b', { vat: r.string() })
  .custom(never, { field: 'vat' }); // fine

// ——— A check that reports below its value ———
interface Doc {
  content: { text: string; marks: string[]; child?: { id: number } | null }[];
  title: string;
}
const docRule = r.value<Doc>(() => undefined);

docRule.custom(() => ({ path: ['content', 1, 'marks', 0], message: 'x' })); // fine
docRule.custom(() => ({ path: ['content', 0, 'child', 'id'], message: 'x' })); // fine: through an optional part
docRule.custom(() => ({ path: [], message: 'x' })); // fine: the value itself
docRule.custom(() => [
  { path: ['title'], message: 'x' },
  { path: ['content', 0], message: 'y' },
]); // fine
docRule.custom(async () => ({ path: ['title'], message: 'x' })); // fine
docRule.custom((doc) => (doc.title === '' ? { path: ['title'], message: 'x' } : undefined)); // fine
docRule.custom(() => ({ path: ['content', 0, 'marks', 0], message: 'x' }) as const); // fine
// @ts-expect-error — a field the value does not have
docRule.custom(() => ({ path: ['body'], message: 'x' }));
// @ts-expect-error — a list is entered by an index
docRule.custom(() => ({ path: ['content', 'text'], message: 'x' }));
// @ts-expect-error — an object is entered by a key
docRule.custom(() => ({ path: ['title', 0], message: 'x' }));
// @ts-expect-error — a path is a list of segments, not a string
docRule.custom(() => ({ path: 'title', message: 'x' }));
// @ts-expect-error — a message is needed
docRule.custom(() => ({ path: ['title'] }));
// @ts-expect-error — a part of the second issue does not exist
docRule.custom(() => [
  { path: ['title'], message: 'x' },
  { path: ['nope'], message: 'y' },
]);
// A string has no parts; a value of unknown type takes any path.
r.string().custom(() => ({ path: [], message: 'x' })); // fine
// @ts-expect-error — a string has nothing below it
r.string().custom(() => ({ path: ['a'], message: 'x' }));
r.value<unknown>(() => undefined).custom(() => ({ path: ['a', 3], message: 'x' })); // fine
// An object's check reports at its fields, with a path or the option.
ends.custom(() => ({ path: ['ends_at'], message: 'x' })); // fine
// @ts-expect-error — a typo in the field
ends.custom(() => ({ path: ['end_at'], message: 'x' }));
const exact: CheckPath<Doc> = ['content', 2, 'marks', 1];

void exact;
same<CheckPath<{ a: string }>, readonly [] | readonly ['a']>(true);
same<CheckPath<string>, readonly []>(true);
same<CheckPath<unknown>, readonly (string | number)[]>(true);
// @ts-expect-error — not a path of the value
const wrong: CheckPath<Doc> = ['content', 'marks'];

void wrong;

// A check annotated with the answer type compiles, whatever the value.
r.string().custom((value: string): CheckAnswer => value !== ''); // fine
r.string().custom(async (value: string): Promise<CheckAnswer> => value !== ''); // fine
docRule.custom((doc: Doc): CheckAnswer => doc.title !== ''); // fine
docRule.custom({ validate: (doc: Doc): CheckAnswer => (doc.title === '' ? { path: [], message: 'x' } : undefined) }); // fine
// A rule of a narrower output stays a rule of a wider one.
declare const narrow: Rule<number>;
export const wide: Rule<string | number> = narrow;
declare const literal: Rule<{ a: 'x' }>;
export const loose: Rule<{ a: string }> = literal;

// ——— A local date and time ———
const zoned = r.object({
  time_zone: r.timeZone(),
  starts_at: r.localDateTime({ field: 'time_zone' }),
  ends_at: r.localDateTime('Europe/Berlin').optional(),
});

same<
  NonNullable<(typeof zoned)['~standard']['types']>['output'],
  { time_zone: string; starts_at: string; ends_at?: string | undefined }
>(true);
r.localDateTime((request) => (request ? 'UTC' : undefined)); // fine
// @ts-expect-error — a zone is a name, { field } or a function
r.localDateTime(2);
// @ts-expect-error — { field } names a field
r.localDateTime({ zone: 'time_zone' });

// ——— A field an object spreads in only sometimes ———
declare const withGuests: boolean;
const registration = r.object({
  name: r.string(),
  ...(withGuests ? { guests: r.array(r.object({ name: r.string(), email: r.string() })) } : {}),
});

type RegistrationTypes = NonNullable<(typeof registration)['~standard']['types']>;
same<RegistrationTypes['output'], { name: string; guests?: { name: string; email: string }[] | undefined }>(true);
same<RegistrationTypes['input'], { name: string; guests?: { name: string; email: string }[] | undefined }>(true);
class RegisterController {
  static request = defineRequest({ schema: registration });
  handle(ctx: ContextOf<typeof RegisterController.request>) {
    return ctx.body;
  }
}
same<FormOf<RegisterController>, { name: string; guests?: { name: string; email: string }[] | undefined }>(true);
// @ts-expect-error — the spread field is not a number
export const guestsAsNumber: RegistrationTypes['output']['guests'] extends number | undefined ? true : false = true;

// A rule looked up in a record may be missing — under noUncheckedIndexedAccess that is a type error, not a field.
declare const shared: Record<string, ReturnType<typeof r.string>>;
// @ts-expect-error — shared['term'] may be undefined
r.object({ terms: shared['term'] });

// A field spread in only sometimes inside two .when() blocks: either block may be skipped, so it is either rule's type, optional.
const mergedWhens = r
  .object({ kind: r.in(['a', 'b']), ...(withGuests ? { note: r.string() } : {}) })
  .when((data) => data.kind === 'a', { extra: r.string(), ...(withGuests ? { size: r.integer() } : {}) })
  .when((data) => data.kind === 'b', { extra: r.integer(), ...(withGuests ? { size: r.string() } : {}) });

type MergedTypes = NonNullable<(typeof mergedWhens)['~standard']['types']>;
same<
  MergedTypes['output'],
  { kind: 'a' | 'b'; note?: string | undefined; extra?: string | number | undefined; size?: number | string | undefined }
>(true);
same<
  MergedTypes['input'],
  { kind: 'a' | 'b'; note?: string | undefined; extra?: string | number | undefined; size?: number | string | undefined }
>(true);

// ——— normalize() keeps the string's rules ———

const cleaned = r
  .string()
  .normalize((text) => text.trim())
  .trim()
  .lowercase()
  .required()
  .min(1)
  .max(120)
  .email()
  .regex(/./)
  .optional();

same<typeof cleaned, Rule<string | undefined, string | undefined>>(true);
same<ReturnType<ReturnType<typeof r.string>['normalize']>, ReturnType<typeof r.string>>(true);
// @ts-expect-error normalize() takes a function, not the name of a form
r.string().normalize('NFC');
// @ts-expect-error normalize() returns a string: a number is no cleaned text
r.string().normalize((text) => text.length);
// @ts-expect-error a number rule has no normalize()
r.integer().normalize((text: string) => text);
// A rule after transform() is no string rule any more — which normalize() is for.
r.string()
  .transform((text) => text.trim())
  // @ts-expect-error
  .normalize((text: string) => text);
