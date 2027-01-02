# Validation

## Introduction

Every input of an app passes a schema: a form's body, a URL's query, a job's payload.
The framework writes its schemas with `rules` of `@marmeon/validation`. The rules carry familiar names such as `required`, `max`,
`email`, `in`, `confirmed` and `unique`, they are typed from end to end, and their messages come in the request's language:

```ts title="modules/notes/controllers/UpdateNoteController.ts"
import { can } from '@marmeon/auth';
import { Controller, defineRequest, type ContextOf } from '@marmeon/http';
import { rules as r } from '@marmeon/validation';
import { NoteRepository } from '../NoteRepository.ts';
import { NotePolicy } from '../policies/NotePolicy.ts';

export const UpdateNoteRequest = defineRequest({
  schema: r.object({
    title: r.string().trim().required().max(120),
    slug: r.string().trim().lowercase().required().max(80).unique(NoteRepository, 'slug', { ignore: (ctx) => ctx.params.note.id }),
    link: r.url().nullable(),
    tags: r.array(r.string().max(30)).max(10).default([]),
  }),
  messages: { 'slug.unique': 'notes.validation.slug_taken' },
  attributes: { slug: 'notes.fields.slug' },
  authorize: can(NotePolicy, 'update', 'note'),
});

export class UpdateNoteController extends Controller {
  static request = UpdateNoteRequest;

  readonly #notes: NoteRepository;

  constructor(notes: NoteRepository) {
    super();
    this.#notes = notes;
  }

  async handle(ctx: ContextOf<typeof UpdateNoteRequest>) {
    // ctx.body: { title: string; slug: string; link: string | null; tags: string[] }: trimmed, lower-cased, filled in
    await this.#notes.update(ctx.params.note.id, { title: ctx.body.title, slug: ctx.body.slug });
    return this.redirect().route('notes.show', { note: ctx.params.note.id });
  }
}
```

Every rule is a [Standard Schema](https://standardschema.dev) object, the common interface of TypeScript validation libraries.
So whatever takes a schema in the framework takes a rule, and a schema of Zod, ArkType or Valibot works in its place.

## From schema to handler

The router runs a request in a fixed order: the middleware, the route's bindings, `authorize`, the query, then the body's schema.
It builds the controller only when everything passed, so `handle()` never sees input that failed its schema. The schema sees the
body and only the body, never the query.

A body that fails answers in one of two ways:

- **A page's form** goes back to the page it names in a hidden `_back` field, a path of this site; without one, to where it came
  from, the `Referer` of this host. The errors and the input are flashed, and the page shows the errors next to the fields: the
  session shares them as the `errors` prop. A request with neither, say from a browser or policy that strips the `Referer`,
  goes to `/`. Add the field where a page can lose its `Referer`:

  ```tsx
  <input type="hidden" name="_back" value={usePage().url} />
  ```

  On a page whose URL carries a token, `usePage().url` carries it too. Put the field on the page you redirect to after the token
  is traded for a session entry, whose URL has none; see [a link that is a credential](security.md#a-link-that-is-a-credential).

  The field counts only for a form sent from this site (`Sec-Fetch-Site: same-origin`; without Fetch Metadata, an `Origin` of this
  site). Anything that is not a path of this site starting with `/` is ignored, and the form goes back as without the field: a
  full URL, even of your own site, a path that starts with `//`, a backslash, a tab, a line break or another control character
  below U+0020, and a path that is longer than 2048 characters once encoded. Other characters are percent-encoded. The field
  never goes into the old input. A `ValidationError` you throw yourself honours it when its `input` holds the field. `r.object()`
  removes `_back` from `ctx.body`, so pass the raw input on: `new ValidationError(errors, await ctx.input())`.
- **A JSON client** gets a 422 with the errors per field. So does an action of a page, and any request without a session. A route
  of the `api` group has no session, so it answers 422 whatever the client sends in `Accept`:

```json
{ "message": "The title field is required. (and 1 more error)", "errors": { "title": ["The title field is required."], "link": ["The link field must be a valid URL."] } }
```

A nested field carries its full path: `address.city`, `links.0.url`. `ValidationError.errors` is an object without a prototype, so a
field named `toString` or `constructor` is an ordinary key: read one with `Object.hasOwn(error.errors, field)`.

The same rules serve every other place that takes a schema: `query` of a request, `static schema` of a job, and `parseQuery()` by
hand. The rules are server code. A view imports the request's types, never a rule, so no code of
`@marmeon/validation` reaches the browser. An app needs no other validation library: the engine under the rules is the package's
own dependency, and no type of it shows in your code.

## Available rules

```ts
import { rules as r } from '@marmeon/validation';
```

| Rule | Takes | Gives |
| --- | --- | --- |
| `r.string()` | A string, never one with a NUL character; a lone surrogate passes without [`wellFormed()`](#lone-surrogates). | `string` |
| `r.number()`, `r.integer()` | A number, or a string that spells one in decimal: `'42'`, `'-1.5'`. | `number` |
| `r.boolean()` | `true` and `false`, `1` and `0`, `'on'` and `'off'`, `'yes'` and `'no'`, `'true'` and `'false'`. | `boolean` |
| `r.accepted()` | A ticked checkbox: `true`, `'on'`, `'yes'`, `'1'`. Missing is "must be accepted". | `true` |
| `r.in([...])` | One of the values. A number also as a form spells it: `'25'`. | The value |
| `r.literal(value)` | Exactly `value`. | The value |
| `r.union([a, b])` | What the first rule that takes it takes. | Either output |
| `r.object({...})` | An object, not a list. Fields the shape does not name are left out. | The fields' outputs |
| `r.array(rule)` | A list, each item checked by `rule`. | A list |
| `r.email()`, `r.url()`, `r.uuid()`, `r.date()`, `r.isoTimestamp()` | `r.string()` with that check. | `string` |
| `r.localDateTime(zone)` | What `<input type="datetime-local">` sends, `2026-10-07T14:30`, read in `zone`. | An instant, as `string` |
| `r.timeZone()` | A named time zone: `Europe/Berlin`, `UTC`. An offset (`+02:00`) or `Etc/GMT+2` is refused; the letter case becomes IANA's (`europe/berlin` → `Europe/Berlin`), link names stay as typed (`Asia/Calcutta` and `Asia/Kolkata` both). | `string` |
| `r.query({...})`, `r.port()`, `r.list(rule)` | A URL's fields, a port from 1 to 65535, a comma-separated list. | |
| `r.value<Output, Input>(check)` | What `check` passes: a type of your own. | The value |

In a [form](forms.md#fields-and-errors) a field of `r.boolean()` or `r.accepted()` is typed `boolean`, not the longer list `r.boolean()` takes: `useForm()` keeps and sends `true` or `false`, and only a form without JavaScript posts the spelled forms.

Each type then has its checks, which run **in the order you write them**: `trim()` before `required()` makes `' '` missing.

- **Strings:** `normalize(fn)` ([below](#cleaning-a-string-before-its-checks)), `trim()`, `lowercase()`, `required()` (not empty), `min(n)`, `max(n)`, `between(min, max)`, `email()`,
  `url({ protocols })`, `uuid()`, `wellFormed(message?)` ([below](#lone-surrogates)), `regex(pattern, message?)`, `date()` (a day that exists, `2026-10-07`), `isoTimestamp()`, `timeZone()`. Lengths
  count characters as code points, the way Postgres counts them.
- **Numbers:** `integer()` (a safe integer), `min(n)`, `max(n)`, `between(min, max)`.
- **Lists:** `required()` (not empty), `min(n)`, `max(n)`, `between(min, max)`, counting items.
- **Objects:** `when(condition, fields)`, `confirmed(field)`, and `entries`, the fields.
- **Every rule:** `transform(fn)`, `custom(check, message?)`, `unique(…)`, `exists(…)`, `live()`, and last the modifiers
  `optional()`, `nullable()` and `default(value)`.

A field reports its **first problem only**. The checks after the first one that fails do not run, so a form shows one message per
field: `r.string().trim().required().email()` says "required" for `' '`, never also "must be a valid email address".

Lists are checked until the input has 1,000 problems. The problems in all lists count together, and so do those a `custom()`
answers as a list, also outside a list. After that no list takes another entry, and the input is refused with the problems
found so far. The answer does not say that there were more. Correct the reported entries and send again, or check row by row
with [`validate()`](#outside-a-request).

A union is an exception. Problems of an option that does not fit are no problems of the input. So an option that may still fit
is read to its end, and its entries may start database queries, unless the input already has 1,000 problems outside the union.
Give a list inside a union a `max()`.

Fields outside lists are still checked, with one exception. A `.when()` whose condition reads a list that was not read to its
end does not hold, so its rules do not run.

A rule is **immutable**. Every method returns a new rule, so a shared `const email = r.email().max(255)` can be extended anywhere
without changing it for the others.

`r.url()` takes absolute `http` and `https` URLs only, since a `javascript:` URL in an `href` runs in every visitor's browser.
`r.url({ protocols: ['https', 'mailto'] })` names others. A `regex()` pattern loses its `g` and `y` flags, which would make it
remember where it stopped between two values.

A string with a NUL character (`\0`) is no string for `r.string()`, and so for every rule made from it: the field says "must be a string", since Postgres refuses the character and a
save would end in a 500. In a [query](#queries) there is no message: the field falls back to its default, like any value the schema rejects (unless `queryOptions: { onInvalid: 'reject' }` answers 400, see [requests](requests.md#how-a-query-is-parsed)).

The catalogue covers what apps use. `custom()` covers the rest.

### Lone surrogates

A lone surrogate is half of a UTF-16 pair, such as `'\uD83D'` without the rest of its emoji. `r.string()` accepts it, like any other character. `wellFormed()` refuses it: the field says "must be a string", or the `message` you pass.
Nothing is repaired, and whole pairs (emoji, flags, rare scripts), `\uFFFD` and the noncharacters are strings.

```ts
const bio = r.string().trim().wellFormed().max(500);
```

`url()` takes a half in the path, the query or the fragment, so a URL that is stored wants `r.url().wellFormed()`.
`email()`, `uuid()`, `date()`, `isoTimestamp()` and `timeZone()` refuse one by their own pattern.

A half has no UTF-8 form, so what becomes of it depends on where it lands. A text column stores `\uFFFD` in its place without an error: another text than the one your checks saw.
A `jsonb` column refuses it. JSON that you keep as text keeps the half. A route's path parameter throws a `URIError`. A query value takes `\uFFFD` without an error. `cookies.set()` refuses a value with a half, encrypted or not, with a `TypeError` that names the cookie. So a slug wants `wellFormed()`.

A half comes from a JSON escape (`"\ud83d"` in a request body) or from a `slice()` that cuts through an emoji, in client code or in yours.
A query string and a form body never carry one: their bytes are decoded first, and `\uFFFD` takes the half's place. The client chooses the encoding, though: a route that takes a form takes JSON too (`useForm()` sends it), so a form's field needs `wellFormed()` as much as an API's.

`wellFormed()` is a check like `required()` or `max()`: a `normalize()` stands before it, and it judges the cleaned text, so a half that a `normalize()` made is refused too.
Cut by code points, not by UTF-16 units: `Array.from(text).slice(0, 80).join('')` keeps a pair whole, `text.slice(0, 80)` can split it.

### Missing values

The modifiers come **last**. After them, the type's checks are gone from the rule, and `r.string().optional().max(3)` does not
compile.

| Modifier | The field | Its type |
| --- | --- | --- |
| `optional()` | May be missing. | `bio?: string`, in input and output. |
| `nullable()` | May be `null`, but must be there. | `link: string \| null` |
| `default(value)` | Becomes `value` when missing. | Optional in the input, always there in the output. |

A list or object default is copied for every validation, so no two requests share it.

### Empty strings: a value or missing — by type

A form sends every field as a string, an empty one as `''`. A JSON client sends `''` on purpose: a subtitle someone cleared must
arrive as `''`, neither as missing, which would keep the old subtitle, nor as an error. So the rules decide by type. Where `''` can
be a value of the rule, it is one. Where it never can, it is a form's empty field and counts as missing.

In a form, a number rule's field holds `''` for an empty input where it may be missing; [Forms](forms.md#fields-and-errors) shows the input.

| Rule | `''` with `optional()`, `nullable()` or `default(v)` | `''` without a modifier |
| --- | --- | --- |
| `r.string()` with `trim()`, `lowercase()`, `max()`, `custom()`, `transform()` | `''`, a value | `''` |
| `r.string()` with `required()`, `min(n)` or a `regex()` that wants a character | The check fails: "required", "at least n characters", "format is invalid". | The same |
| `r.in([…])`, `r.literal(v)` with `''` among the values | `''` | `''` |
| `r.in([…])`, `r.literal(v)` without `''`, such as a select's placeholder | Missing: `undefined`, `null` or `v` | "required" |
| `r.union([…])` | `''` when one of its rules keeps it, else missing | What its rules say |
| `r.number()`, `r.integer()`, `r.port()`, `r.boolean()`, `r.accepted()`, `r.localDateTime()` | Missing | "required", or "must be accepted" |
| `r.email()`, `r.url()`, `r.uuid()`, `r.date()`, `r.isoTimestamp()`, `r.timeZone()` | Missing | The format's message |
| `r.array()`, `r.list()`, `r.object()`, `r.value()`, an upload | Missing | `r.array()` and `r.object()`: "required". `r.list()`: an empty list. `r.value()`: its check. |

```ts
schema: r.object({
  title: r.string().trim().required().max(80),
  subtitle: r.string().trim().max(120).optional(), // '' → '' (cleared on purpose), left out → undefined (unchanged)
  width: r.integer().min(1).optional(), // '' → undefined: an empty number field
  link: r.url().nullable(), // '' → null
  align: r.in(['left', 'center']).default('left'), // '' → 'left': the select's placeholder
}),
```

`trim()` runs inside the rule, after the modifier looked: `'   '` with `r.string().trim().optional()` becomes `''` and is kept, like
a `''` sent as it is. With `required()` it is "required". A form and a JSON client get the same answer.

A query follows the same rules: `?q=` is `''` for `r.string()` and missing for `r.integer()`.

To make `''` missing in a string field, turn it into `undefined` or `null` after the checks:

```ts
subtitle: r.string().trim().max(120).transform((text) => (text === '' ? undefined : text)).optional(), // '' → undefined
caption: r.string().max(200).transform((text) => (text === '' ? null : text)).nullable(), // '' → null
// With a check that '' fails, such as min(2), let '' through first:
nickname: r.union([r.literal(''), r.string().trim().min(2).max(30)]).transform((name) => (name === '' ? undefined : name)).optional(),
```

### Input and output

A rule has two types: what it takes, its **input**, and what it gives, its **output**. The modifiers and `transform()` change
them, and the framework's helpers read them:

```ts
r.integer() // input number | `${number}`, output number
r.integer().nullable() // input number | `${number}` | null, output number | null
r.boolean().default(false) // input BooleanInput | undefined, output boolean
r.string().optional() // input string | undefined, output string | undefined
r.string().trim().transform((text) => text.split(' ')) // input string, output string[]
```

| Helper | Reads | For `UpdateNoteRequest` |
| --- | --- | --- |
| `ctx.body` | The body's output. | `{ title: string; slug: string; link: string \| null; tags: string[] }` |
| `FormOf<UpdateNoteController>` | The body's input: what a form sends. `useForm()` takes its fields from it: a boolean rule's as `boolean`, a number rule's as `number`. | `{ title: string; slug: string; link: string \| null; tags?: string[] }` |
| `FormOutputOf<UpdateNoteController>` | The body's output, defaults filled in; `useForm()` reads it to make a defaulted field present. | `{ title: string; slug: string; link: string \| null; tags: string[] }` |
| `QueryOf<ListNotesController>` | The parsed query, an output. | `{ sort: 'title' \| '-title'; page: number }` |

A field of `when()` is optional in the output.

## Objects

```ts
schema: r.object({ password: password(), password_confirmation: r.string() }).confirmed('password'),

r.object({ kind: r.in(['person', 'company']), name: r.string().required() })
  .when((data) => data.kind === 'company', { vat: r.string().trim().required() }),
```

- **`confirmed(field, confirmation)`** compares the confirmation, by default `<field>_confirmation`, with the field as typed. It
  reports on the confirmation, "The password confirmation does not match.", once the field itself is valid. In a
  [live validation](#never-in-a-live-validation), you also get it for a field whose `async` `transform()` did not run. A form that
  gets both wrong shows the password's problem first. `password()` of `@marmeon/auth` is the rule for a new password.
- **`when(condition, fields)`** checks the fields while the condition holds for the fields the object always has and those of the `.when()`s before it, in the order they
  are written, and leaves them out otherwise. The condition is synchronous: one that returns a promise, or any object with a `then` method, is a `TypeError`. A truthy answer
  that is not `true`, such as `1` or a text, is a `TypeError` too, while a falsy one means the block does not apply. While
  the rules of a field of the object or of an earlier `.when()` refuse its value, and in the [live validation](#never-in-a-live-validation) of a
  body when a field of the object or of one of its `.when()`s has an `async` rule, such an answer only leaves the block out, because the condition may have read a value that no rule has
  checked. A condition runs before `confirmed()`, the zone check of `r.localDateTime({ field })` and the object's own `custom()`, and before the
  checks of a list or an object around it. So check a value it reads at its field. A block's fields are checked alongside the other fields, not after them.

  Write a condition that does not throw for valid fields. Its error fails the request with a `500`, fails a job, or stops the
  start when the object checks your configuration. An [MCP tool](mcp-endpoints.md#arguments) answers `{ "error": "failed" }` instead.
  The start [hides the error's text](configuration.md#errors-from-your-own-code) and shows its class, unless it is a `ConfigError`. While the
  rules of a field of the object or of an earlier `.when()` refuse its value, and in any live validation, a
  condition that throws only leaves the block out. A field of an earlier `.when()` may be missing, because its block did not apply or the field
  is invalid. So read `data.address?.country`, not `data.address!.country`. A condition reads the time of
  `r.localDateTime({ field })` in its object as the text that was sent, before the zone applies. To make a field depend on a
  conditional one, chain the blocks:

  ```ts
  r.object({ kind: r.in(['press', 'guest']) })
    .when((data) => data.kind === 'press', { outlet: r.in(['print', 'online']) })
    .when((data) => data.outlet === 'print', { press_id: r.string().required() }) // required once kind is "press" and outlet "print"
  ```
- **`custom(check, options?)`** checks the object once every field is valid. The check gets the object, so it can compare fields.
  A failed check reports under the key `_`, the errors that belong to the form and no field, and a form shows it with
  `form.errors._`. To report it at one of the fields, where the user can fix it, name the field:
  `r.object({ starts_at, ends_at }).custom((event) => event.ends_at >= event.starts_at, { message: 'The end comes before the start.', field: 'ends_at' })`.
  `message` is a translation key, a text or a message function, as for any `custom()`; `field` is one of the object's fields, also one of
  `when()`. The `custom()` of a single field takes no `field`: it reports at that field. While a field is invalid the check does not run,
  and the first failing check of the object answers.
- **`entries`** are the fields, a rule each, without those of `when()`. Spread them into another object:
  `r.query({ ...MembersTable.query.entries, tab: r.in(['all', 'mine']).default('all') })`.

## A date and time in a zone

`r.localDateTime(zone)` reads what a `datetime-local` field sends, a date and a time without a zone, in the zone of the event, the
user or the venue, and gives the instant as `2026-10-07T12:30:00.000Z`, the way `Date#toISOString()` writes it. The text must have the shape `2026-10-07T14:30`, seconds
optional, and name a day that exists; anything else is "The … field must be a date and time like 2026-10-07T14:30." The `zone` is one of:

- **A name**, `'Europe/Berlin'`. It is checked when the rule is defined, and a wrong one throws a `RangeError`.
- **`{ field }`**, the zone that another field of the same object holds: `r.localDateTime({ field: 'time_zone' })`. The object reads that
  field once it is valid, so put `r.timeZone()` or an `r.in([…])` on it (an offset zone such as `+02:00` needs the `r.in([…])`). An unknown zone is reported at the zone field, "The time zone field must be a time zone such as Europe/Berlin." The rule belongs
  directly in an `r.object()` next to the zone field; anywhere else it refuses to run. The field's own `custom()` and `transform()` see the text as typed, so check the instants in the object's `custom()`.
- **A function** of the request's context, for a zone the request knows: `r.localDateTime((request) => zoneOf(request))`. A function that returns no known zone fails the field with "must be a time zone such as Europe/Berlin."

The two nights the clock changes have a fixed reading, described on the [time](time.md#a-time-typed-in-a-zone) page. `toLocalDateTime(instant, zone)` goes the other way for an edit form.

## Messages

Every rule's message has a key and parameters: `marmeon.validation.<rule>`, sometimes with the type, such as `required`,
`max.string`, `max.number`, `max.array`, `email` or `unique`, with parameters such as `attribute`, `min` and `max`. The request's
translator shows it in the request's language. The localization package ships English and German for every rule. Without it, the
messages are English.

```text
en  The email field must not be longer than 255 characters.    marmeon.validation.max.string  { attribute: 'email', max: 255 }
de  Das Feld E-Mail darf höchstens 255 Zeichen haben.          with attributes: { email: 'profile.fields.email' } → "E-Mail"
en  The password confirmation does not match.                  marmeon.validation.confirmed, on password_confirmation
de  Der Wert für E-Mail ist bereits vergeben.                  marmeon.validation.unique
```

- **`{attribute}`** is the field: its path with underscores as spaces, so `password_confirmation` is "password confirmation" and a
  nested one reads `users.1.email`. A request's `attributes` name fields themselves, with a translation key or a text per field,
  and `*` for one segment of a path: `{ 'links.*.url': 'link' }`.
- **`messages`** replace the framework's message of a rule. `{ 'slug.unique': 'notes.validation.slug_taken' }` replaces it for one
  field, `{ required: 'Fill this in.' }` for every field, and `<field>.<rule>` wins over `<rule>`. The rule is the part of the key
  after `marmeon.validation.`, so `max` for `max.string`. A message may use the rule's placeholders: `'Keep {attribute} under
  {max}.'`.
- **Own messages:** `regex()`, `custom()` and `unique(…, { message })` take a message of their own. It is a translation key, a
  text, or a message function, which `translatable(key, params, fallback)` of `@marmeon/http` and `trans()` of the localization
  package make: `.custom(isLongEnough, translatable('notes.validation.slug_min', { min: 3 }, 'At least {min}.'))`.

A request's `messages` and `attributes` reach the errors of a live validation too. The starter kit's registration shows the
pattern, the framework's rules in the app's words:

```ts
messages: { 'name.min': 'auth.validation.name_min', 'password_confirmation.confirmed': 'auth.validation.passwords_differ' },
```

## Live validation

A form can check a field while the user types, against the same schema that checks the submit. `useForm(…, { validate: true })`
and `<Form validate>` do it, and the [forms](forms.md#validating-while-typing) page shows the browser's side. The request is the
form's own: the same method, URL and body, plus a header that names the fields, `x-marmeon-validate: title,slug`.

The route runs as far as its validation: the middleware, including CSRF, authentication and rate limits, the bindings,
`authorize` and the schema. The controller is never built. The answer is a 204, or a 422 with the errors of the named fields only,
both with `x-marmeon-validated` naming the checked fields and `no-store`. Errors of fields not named are dropped, since they are not
filled in yet, and so are errors of the body as a whole.

- Field names are paths, such as `title`, `address.city` or `links.0.url`, at most 64 per request.
- A route without a body schema, such as a `GET` or a closure, has nothing to check and answers 400.
- A live validation is read-only: it writes no session, sets no cookie and does no work after its response.
- Live validations have a rate limit of their own, from the cache package that every new app has: 30 a minute per route and
  address. A `throttle()` on the route holds them to its limit without counting them. The
  [rate limiting](rate-limiting.md#live-validations) page shows how to change it.
- An entry of a list behind the first 1,000 problems is not checked, not by the submit either. Its field gets a message only
  once fewer than 1,000 problems stand before it. A value that a live validation leaves out, such as an `async` `transform()`,
  counts towards the limit too. So behind about 1,000 such rows nothing is told until the submit.
- Files are never sent, and neither is any field that looks like a secret: a password or passphrase, a card number or security code, a one-time code, a token, a secret or a key (the [forms](forms.md#remembering-input) page lists the names). A strength rule or a confirmation of such a field is checked when the form is sent.

## Database rules, and why they never run live

```ts
slug: r.string().trim().required().unique(NoteRepository, 'slug', { ignore: (ctx) => ctx.params.note.id, where: (query, ctx) => query.where('user_id', '=', ctx.user.id) }),
folder_id: r.integer().exists(FolderRepository, 'id', { where: (query, ctx) => query.where('user_id', '=', ctx.user.id) }),
tags: r.array(r.integer().exists(TagRepository, 'id', { where: (query, ctx) => query.where('user_id', '=', ctx.user.id) })).max(10),
```

`query` in `where` is the repository's own, so a wrong column or value type is a compile error, and so is a callback that returns
something other than the query. `ctx` is `any` unless you annotate it; annotate it with the context the request has and a typo in it
is an error too:

```ts
import type { Authenticated } from '@marmeon/auth';
import type { Row } from '@marmeon/database';
import type { HttpContext } from '@marmeon/http';

folder_id: r.integer().exists(FolderRepository, 'id', {
  where: (query, ctx: HttpContext<Authenticated, { workspace: Row<'workspaces'> }>) => query.where('workspace_id', '=', ctx.params.workspace.id),
}),
```

- **`unique(Repository, column, { ignore?, ignoreColumn?, where?, message? })`** passes when no row of the repository's table holds
  the value yet. `ignore` leaves out the row being edited, by `ignoreColumn`, `id` by default. `where` narrows the rows that count,
  say to one user's. Soft-deleted rows count, since the unique index holds them too.
- **`exists(Repository, column, { where?, message? })`** passes when a row holds the value. Soft-deleted rows do not count. It checks
  that the row exists, not that it belongs to the user: scope it with `where`, as above, or one user can point a record at another's.
- `column` is typed from the repository's rows.
- A repository of the [experimental query builder](query-builder.md#in-a-repository) works in both rules. Its `where` gets that
  builder's query: `(query, ctx) => query.where((n) => n.user_id.eq(ctx.user.id))`. That `where` adds conditions only, and both
  rules refuse a JSON column on every database.
- **On MySQL** ([MySQL](database.md#mysql); MariaDB is not supported), `exists` compares exactly. MySQL compares a number with text as numbers, so `'5abc'` would equal `5`.
  - On an integer column the value must be a whole number, or text of digits without a leading zero. On a text column it must be a
    string, or a number, which counts as its canonical string. Any other value does not exist.
  - In an app with migrations, a column of a table made by raw SQL has no kind, and `exists` compares it strictly. It can then fail
    where SQLite and Postgres pass.
  - On a column of a type that cannot be compared exactly (`json`, `time`, `bit`), `exists` throws an error. Check that column with
    `custom()` and a query of your own.
- `unique` on MySQL counts every row the server matches as taken, which is at least every row the unique index would refuse. It
  leaves out the `ignore` row only by its exact stored value. On a column of a table made by raw SQL, the `ignoreColumn` is compared
  strictly, as it is for `exists`: an `ignore` of `'5'` leaves out no row that stores `5`. A qualified name such as `users.id` works for
  the repository's own table only; on MySQL a column of another table throws an error. A fractional number on an integer column is a limit: MySQL rounds
  `5.5` to `6` when it stores it, but `unique` asks for `5.5`. It passes while `6` is taken, and the index refuses the insert.
- **Both rules read without a lock.** Inside a transaction at REPEATABLE READ (MySQL's default, or a level you set on Postgres) they
  see the snapshot of its first read. Check ownership again with a locking read in `handle()`.
- **In a list, the size comes first.** `r.array(…).min()`, `.max()` and `.between()` (and `r.list()`'s) check the number of items before
  the first item is looked at, so a list that is too long is refused without one query. The items of a list whose rules are
  asynchronous, database rules, `async` `custom()` rules and `async` `transform()`s, are checked eight at a time per list, not all at once. Without a `max()`, a list
  is as long as the request body allows: give such a list one. A form body also has the
  [limit on fields and groups](requests.md#the-body). After [1,000 problems](#available-rules) no further list entry starts a
  query. A union's option that may still fit is the exception described there: give a list inside a union a `max()`. A database
  rule outside a list still runs.
- **The repository comes from the request.** The router hands every schema the request's scope, so the rule needs no factory.
  Outside a request, in a configuration or a job's payload, a database rule says so instead of guessing.

### Never in a live validation

A live validation answers while a field is being typed. A `unique` rule there would tell anyone who types an address whether it
has an account: in the background, without a submit, and without a rate limit that ever notices, since the limit of live
validations is generous enough for typing. So database rules, `async` `custom()` rules and `async` `transform()`s do not run in
a live validation. After an `async` `transform()`, the rest of the field's rule does not run either, because it would judge a value
that is not there. A free and a taken value get the same answer there, and only the submit tells, where the request's own rules and
limits apply.

Around such a value, more waits for the submit:

- Every `custom()` and `transform()` of an object or list around the field waits, whether it reads the value or not.
- A `.when()` waits when its condition reads the value, or an object of an earlier `.when()` that holds it. The fields of such a
  block count as not there yet, so a later `.when()` whose condition reads one of them waits too.
- A union stops at an option whose only problem is such a value, and asks no later one.
- `r.localDateTime({ field })` is not converted when its date or its zone is such a value.

The rules before the `transform()`, the other fields and the other `.when()` blocks still answer. If the function asks nothing
secret, such as an async library that builds a slug, put `.live()` on the field. That opens every rule of the field, `unique()`,
`exists()` and `async` `custom()` included. You cannot opt in an `async` `transform()` of an object, a list or a union.

A synchronous `transform()` or `custom()` runs live, unless it follows an `async` `transform()`. So never let it ask whether an
account exists, for example in a list in memory or through a synchronous database driver.

A live validation runs the rules of the request's `query` too, with the same exceptions. An `async` `custom()` or `transform()`
is left out there, unless the rule says `.live()`. In a `query`, an `async` `custom()` has the same effect as an `async`
`transform()`. The checks after it on the same rule wait for the submit. So does everything listed above that waits around such a
value. A query schema of [another library](#other-libraries) is left out as a whole, unless the request says `live: true`.

A rule that runs and throws ends the live validation with its error in every mode, as on a submit. A [`when()` condition](#objects) that throws is the exception: it only leaves its block out. Where `onInvalid` is
[`'reject'`](requests.md#how-a-query-is-parsed), a value the rules refuse or an unknown key answers 400. There is one exception.
When the rules that run refuse nothing, something was left out and the URL has a key, the answer is a 204, even for an unknown
key. `__proto__` still answers 400 there, unless the whole schema was left out. The body is not checked then, and only the submit
tells. In every other case the live validation goes on to the body.

A rule of the `query` is no access check. An `async` `custom()` or `transform()` without `.live()`, a check that waits for it and
a query schema of another library without `live: true` do not run in a live validation, so they cannot refuse it, not even by
throwing. Decide who may send the form in `authorize` or in a check on the route. Both run in a live validation as on a submit,
and so do the route's bindings. Their 403 and 404 show there too. A `throttle()` on the route does not count these answers. An
ordinary request runs every rule of the `query`, so what they look up is as public as the route.

`.live()` opts a rule in, for a value whose being taken is no secret, such as a slug among one user's own notes. Never use it for
anything that tells whether an account exists. It goes on the field. On an object or a list it is a compile error. On a union it compiles, because a union is typed as any rule,
but it throws a `TypeError` when the rule is built. An object or a list wrapped in `.optional()` or `.nullable()` compiles the same way and throws the same way. All of them would open every rule inside, the address next to the slug:

```ts
r.object({ slug: r.string().unique(NoteRepository, 'slug').live(), email: r.email().unique(UserRepository, 'email') }); // slug live, email not
```

The starter kit's registration has no database rule at all. With private registration, the default, it never tells whether an
address is taken. With `AUTH_PRIVATE_REGISTRATION=false`, the unique index tells on submit, behind the registration's rate limit.

### The unique index is the truth

Two requests can race past `unique`: both see a free value, both insert. Keep the unique index in the migration, and let
`failOnDuplicate()` of `@marmeon/database` turn its conflict into the same 422 at the field:

```ts
import { failOnDuplicate } from '@marmeon/database';

await failOnDuplicate('slug', () => this.#notes.update(note.id, { slug: ctx.body.slug }), ctx.body);
await failOnDuplicate({ slug: 'address' }, () => this.#notes.insert(row), ctx.body); // column → form field, when they differ
```

The error speaks with the rule's message, in the request's language, with the request's `messages` and `attributes`. A violation of
another index stays a 500: a bug, not the user's input. In a transaction, the 422 rolls it back. `unique` gives the friendly
message before the insert, and the index is what holds.

On MySQL the duplicate-key error names only the index, so `failOnDuplicate()` finds the field of the
primary key and of a unique index a migration describes. A duplicate in an index you made with raw SQL stays a 500.

A [partial unique index](migrations.md#partial-indexes) holds for some rows only. The rule always checks the value that is submitted, so
apply it only when the submitted row falls under the index's condition, with `when()`. For `table.unique('slug', { where: { stage: 'live' } })`:

```ts
r.object({ stage: r.in(['draft', 'live']) })
  .when((data) => data.stage === 'draft', { slug: r.string().required() })
  .when((data) => data.stage === 'live', { slug: r.string().required().unique(PageRepository, 'slug', { where: (query) => query.where('stage', '=', 'live') }) }),
```

A draft with a taken slug passes, as the index lets it; a live page with a taken live slug fails with the rule's message.

> [!WARNING]
> An account's address is no slug: "taken" tells who has an account. Use a `unique` on an address only with
> `AUTH_PRIVATE_REGISTRATION=false`. Otherwise do what the starter kit does: the same answer for a free and a taken address, and a
> mail to the owner. The [security](security.md#private-registration) page explains why.

## Rules of your own

### `custom()`

`custom(check, message?)` runs a check of your own. It gets the value so far and `{ request }`, which holds the request's
`resolve`, its `ctx` and whether it is live, and is `undefined` outside a request and in a request's `query`. It answers `false`
for its message, a message of its own, or nothing for a valid value:

```ts
code: r.string().required().custom(async (code, { request }) => (await request!.resolve(Invites).valid(code)) || 'invites.validation.unknown'),
```

An `async` check makes the rule async, and like the database rules it does not run in a live validation unless the rule says
`.live()`. A check that returns a promise without being an `async` function is an error, never skipped in silence: a promise
taken for a valid answer would let everything through. A `transform()` that is not `async` refuses such an answer too, as it
refuses any object with a `then` method. A rule without an async part stays synchronous. An object with a `validate` method
works as the check too.

A check can also report an error inside its value. It answers `{ path, message }`, or a list of them, and the form shows
each message at the full path below the field. A list of answers counts towards the [1,000 problems](#available-rules).
Its messages are reported until that limit. Take a field `body` that holds a tree, where one mark is unknown:

```ts
body: r.value<Doc>(isDoc).custom((doc) =>
  doc.content.flatMap((node, i) => node.marks.flatMap((mark, j) => (MARKS.includes(mark) ? [] : [{ path: ['content', i, 'marks', j], message: `Unknown mark "${mark}".` }]))),
),
```

The error lands at `body.content.1.marks.0`. The path is relative to the rule's value, `[]` is the value itself, and it is typed
against the value, so a path that does not exist is a type error. A segment is a list index or an object key without a dot. It
never leaves the field: the path is cut at the first segment that is neither a non-negative integer nor a name other than
`__proto__`, `prototype` or `constructor`, after its 32nd segment, and where the value has no such part (the last key of an
object may be a missing one). The message stays at what is left of the path, and nothing throws. An answer without a usable
message gets the check's own message at the value. On an object, `{ path: ['ends_at'], message }` is the same as the `field`
option, also while an optional `ends_at` is absent. A live validation of
`body` includes the errors below it.

### `r.value()`

`r.value<Output, Input>(check, { meta })` is a rule for a value no other rule describes. `check` gets the value, a missing one
too, so it decides what missing means, and answers a message or nothing. The value is taken as it is. The rule has every rule's
methods, such as `nullable()`, `custom()` and `transform()`, and an async check goes into a `custom()` after it:

```ts
const slug = r.value<string>((value) => (typeof value === 'string' && /^[a-z0-9-]{1,40}$/.test(value) ? undefined : 'notes.validation.slug'));
```

`meta` marks the rule with values under symbols, and every rule made from it keeps the mark. `metaOf(rule, key)` reads it, and is
`undefined` for anything else. That is how a package finds its own fields in an app's schema.

### Cleaning a string before its checks

`normalize()` runs a function of yours on the text, and the rule stays a string rule: `trim()`, `required()`, `max()`, `email()` and the rest still chain after
it. The checks after `normalize()` see the cleaned text, and so does the output. It takes a synchronous function from
string to string, such as removing the bidirectional control characters, a Unicode normalization form or one space between words. Empty and too long keep the framework's
messages, and a length counts code points, the way `max()` does:

```ts
const clean = (text: string): string => text.normalize('NFC').replace(/[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g, '').replace(/\s+/g, ' ');

const name = r.string().normalize(clean).trim().required().max(80);
```

`'  Ada   Lovelace '` becomes `'Ada Lovelace'`, a text of control characters only is "required" and a missing field is still "required". A field that may stay empty leaves out `.required()`; `.optional()` lets it be missing as well.
The same function runs in a live validation. The form name is `normalize((text) => text.normalize('NFC'))`, not `normalize('NFC')`: it takes a function, and anything else (also
an `async` function or one that returns no string) is a `TypeError`, a mistake in the app, never a message to the user.

`normalize()` is refused after a check: `r.string().required().normalize(clean)` and `r.email().normalize(clean)` (`r.email()` and `r.url()` already hold a check) throw a `TypeError`
when the schema is defined. Only `trim()`, `lowercase()` and another `normalize()` may come before it, so the checks that decide what a value may be (`unique()`, `exists()`,
`regex()`, an allowlist in `custom()`) always judge the cleaned text, the text that is stored. A normalization such as `'NFKC'` turns lookalikes (a full-width `ＡＤＡ`) into other
characters; a check that ran before it would have judged the lookalike and let the other text through. Write `r.string().normalize(clean).email()`. A NUL character is refused
after `normalize()` just as `r.string()` refuses it in front.

`transform()` is still the way to change the type, or to wait for something (`async`), such as splitting a string into a list. An `async` one does not run in a
[live validation](#never-in-a-live-validation) unless the rule says `.live()`. A function that waits must be declared `async`. Without `async`, a function that returns a promise, or any object with a `then` method, is a `TypeError`, a mistake in the app, because a check after it would
judge the promise and not the value. Around a function that is not yours, such as a memoised lookup, write `transform(async (id) => lookup(id))`.

Await a promise inside the result as well: `transform(async (ids) => Promise.all(ids.map(find)))`. Rules do not look inside a result. When another field is invalid, a later check
refuses the value, or the validation is a live one, your code never gets the result, so nothing waits for a promise you left in it. If that promise rejects, Node.js ends the process.

`transform()` ends the string's own checks: the rule it returns is a plain rule of the new output,
so `required()`, `max()` and `trim()` are gone after it, and the checks that follow are `custom()` checks of your own.

## Uploads

A file field is `upload()` of `@marmeon/storage`, an `r.value()` rule with its limits as a mark. The upload's target, asked for
before the form is sent, and the submit both find the field by it:

```ts
schema: r.object({ avatar: upload({ maxBytes: 2_000_000, mime: ['image/png', 'image/jpeg', 'image/webp'] }) }),
```

`ctx.body.avatar` is then a `TemporaryUpload`, and an optional file is `upload(…).nullable()`. The type is read from the file's
first bytes, never from its name: HTML sent as `.png` is refused. `upload({ maxBytes, text: true })` takes a text file of any format, a CSV for one: no known binary
format, no markup at the start, no NUL byte (see [storage](storage.md#uploads) for what that does not promise). Nothing chosen is "Choose a file.". A file needs a field of its own, and several files a list of their own:
`photos: r.array(upload({ maxBytes: 2_000_000 })).max(10)` checks each item like a single file. The list is never optional:
an empty list means no file. A list longer than a session's open uploads (`UPLOADS_MAX_OPEN`) gets the message
`marmeon.validation.upload.count`. An `upload()` in a list of lists or of objects, in an optional list, in an `r.list()` (use `r.array()`), a union or an optional object stops the start. The [requests](requests.md#files) page shows a whole controller.

A browser decodes an image into every one of its pixels, however few bytes the file has: 33 bytes can state 100 000 × 100 000
pixels. To refuse such a file before any code decodes it, add `dimensions` to an image rule:

```ts
schema: r.object({
  avatar: upload({ maxBytes: 2_000_000, mime: ['image/png', 'image/jpeg', 'image/webp'], dimensions: { maxPixels: 40_000_000 } }),
}),
```

`dimensions` takes `maxWidth`, `maxHeight` and `maxPixels` (width times height). Give at least one, each a positive integer.
It needs `mime`, and `mime` must hold at least one type the rule can measure: PNG, JPEG, GIF or WebP. A rule without `mime`, or
with a `mime` that names no measured type (`['application/pdf']`, `[]`), is a type error when you write the list in the call, and the rule throws when you build it. It throws for an option or a limit it
does not know, too, so a typo never drops a limit.

The rule measures PNG, JPEG, GIF and WebP. AVIF, MP4 and MP3 are refused: an MP4 container can hold an image, and ffmpeg, the usual
consumer of an MP3, decodes an image inside it, such as the cover. Give video and audio their own field without `dimensions`.
A PDF and a ZIP may stand beside the measured types, as their usual consumer is no image decoder. They pass without a pixel check,
and so does an image inside them. A job that runs ffmpeg or a renderer over them sets its own pixel limit:

```ts
upload({ maxBytes: 5_000_000, mime: ['image/png', 'image/jpeg', 'application/pdf'], dimensions: { maxPixels: 40_000_000 } })
```

This rule measures a PNG or a JPEG and accepts a PDF as it is. To require that every file is measured, name only PNG, JPEG, GIF
and WebP. The type counts as the file's bytes show it, so a PDF sent as `.png` is a PDF.

AVIF is not among the measured types, and it is refused in a rule with `dimensions`. Its header states the size of the container, and a decoder decodes each tile, alpha image and other
image in the file at its own coded size, which the first bytes of the file do not reliably show. To accept AVIF, give it a field
without `dimensions` and set the pixel limit of the decoder that reads the file later, in the job that processes it. If you do not
accept AVIF, leave `image/avif` out of `mime`.

The size comes from the file's header, and nothing decodes the file. It is the size a browser shows. A turn that the file's EXIF
(JPEG, PNG, WebP) names is applied, so a JPEG stored 10 × 200 with the orientation 6 counts as 200 × 10. For a GIF it is the
larger of the logical screen and the right and bottom edge of any frame, on each side. For an extended WebP it is the larger of the canvas and the
coded image or first animation frame on each side. An animated WebP counts by that size, not by the pixels of all its frames. A job that decodes the file later sets the pixel limit of its own decoder as well.

A file is refused when its size cannot be read, with the message `marmeon.validation.upload.unreadable`. That covers a JPEG whose
frame header or start of scan lies past the first 256 KB, a PNG whose metadata cannot be followed in the first 256 KB, and a WebP
whose EXIF chunk lies behind the image data past the first 256 KB (typical for a large WebP with EXIF). It covers a GIF whose end (its trailer) lies past the
first 256 KB, an EXIF block that cannot be read, and a file that was not read on this request. The messages for a size over a
limit are `marmeon.validation.upload.width`, `.height` and `.pixels`.

## Queries

`r.query({ … })` reads a URL. A query never answers 422: a field the schema rejects falls back to its default, or with `onInvalid: 'reject'` answers 400. So every field needs
one or is `optional()`, and its rule must take a string, as `r.integer()`, `r.boolean()`, `r.in([10, 25])` and `r.array()` with a
repeated key do. `pageQuery()` of `@marmeon/database` brings the fields of a paginated list:

```ts
query: r.query({
  q: r.string().trim().max(60).default(''),
  sort: r.in(['title', '-title', 'created', '-created']).default('created'),
  ...pageQuery({ perPage: [10, 25, 50] }),
}),
// QueryOf: { q: string; sort: 'title' | '-title' | 'created' | '-created'; page: number; per_page: 10 | 25 | 50 }
```

The [requests](requests.md#query-schemas) page explains how a query is parsed, and the [pagination](pagination.md) page builds a
list on it. A [data table's](tables.md#the-url-is-strict) query is stricter on purpose: it answers 400, and
`queryOptions: { onInvalid: 'reject' }` makes any query refuse a URL with a key the schema does not take
([requests](requests.md#how-a-query-is-parsed)).

## A schema built per request

A form's fields sometimes come from rows: the questions of an event, the options of a workspace. `schema` then takes a function
instead of a schema, and the router calls it for each request with `resolve` and the request's context:

```ts
export const AnswersRequest = defineRequest({
  schema: async (resolve, ctx: HttpContext<{}, { event: Event }>) => {
    const questions = await resolve(QuestionRepository).of(ctx.params.event.id);
    return r.object({
      answers: r.object(Object.fromEntries(questions.map((q) => [q.key, q.required ? r.string().trim().required() : r.string().trim().optional()]))),
    });
  },
  authorize: (ctx) => ctx.params.event.open,
});
```

- **`ctx` is the context of a request that was let on**: the middleware ran, the route's bindings found their records, every
  check and `authorize` said yes, and so did the route's `afterAuthorize` hooks. The function may read a bound record, such as
  `ctx.params.event`. Declare the context it needs as the type of the parameter, as for `authorize`.
- **It runs only then.** A request that a check or `authorize` refuses, or whose binding finds nothing, gets its 403 or 404
  without the function running, so it cannot be used to tell what exists or to load rows for anybody. A live validation builds
  the schema after the same decisions.
- **A field that is there only sometimes keeps its type.** Spread it in conditionally, `...(named ? { guests: r.array(…) } : {})`, and the
  form and the handler see `guests?: …[] | undefined`, so `clearErrors('guests.0.email')` compiles. `{ guests: withGuests ? rule : undefined }` is refused; spread.
- **It may be `async`.** The router awaits it before the first field is validated. A function that throws or rejects ends the
  request with that error: an `HttpError` answers with its status, any other error is a 500. The controller does not run and
  no field is checked.
- **Errors sit at the fields you built**, such as `answers.diet`. `attributes` and `messages` are static, so they name fields
  you know in advance.
  How errors reach fields whose keys the rows decide is in [errors at nested and dynamic fields](forms.md#errors-at-nested-and-dynamic-fields).
- **The types follow the built schema.** `ContextOf` and `FormOf` read the schema the function returns, not its promise. A
  schema with keys that only the rows know is typed as a record (`Record<string, string>`), and `useForm()` gets that record.
- **Uploads in it are checked per request.** The start cannot read a schema that is built later, so a form shape it would refuse (a list of objects with a file, a file in an optional object; see [storage](storage.md#uploads)) is found when the request builds it, and answers 500.
- **It runs for every request.** Build as little as the schema needs, and keep rows in a repository that can cache them.
- **Live validation** of a schema built by `rules` works as for a static one. A schema of [another library](#other-libraries) is
  still left out unless the request says `live: true`.

The web app's lab shows it: `/lab/surveys/:survey` is a form whose fields are the rows of a table.

## JSON Schema

A machine interface describes its input as JSON Schema: the tools of an [MCP server](mcp-endpoints.md#tools), an API
description. `toJsonSchema(rule)` writes that schema from the rule that checks the input, so the two cannot drift apart:

```ts
import { rules as r, toJsonSchema } from '@marmeon/validation';

const input = r.object({
  number: r.integer().min(1),
  note: r.string().trim().max(500).optional(),
});

toJsonSchema(input);
// {
//   $schema: 'https://json-schema.org/draft/2020-12/schema',
//   type: 'object',
//   properties: {
//     number: { type: 'integer', minimum: 1 },
//     note: { type: 'string', maxLength: 500, 'x-marmeon-checks': ['trim'] },
//   },
//   required: ['number'],
//   additionalProperties: false,
// }
```

The schema uses draft 2020-12. `toJsonSchema(rule)` describes what the rule takes, and `toJsonSchema(rule, { io: 'output' })`
describes what a valid value becomes: there a field with a `default()` is always present and holds the rule's value or the default,
and the output of `transform()` can be anything. Each call returns a new copy that shares nothing with the rule or with another call. A rule of an object (`r.object()`,
`r.query()`) gives a schema typed with `type: 'object'`, which is what an MCP tool's `inputSchema` asks for.

The schema describes, and the rule decides. A schema says what a JSON client sends:

- **Types.** `r.integer()` is `{ type: 'integer' }` and `r.boolean()` is `{ type: 'boolean' }`. The spellings of a form, such as
  `'42'`, `'on'` or a comma-separated `r.list()`, are taken by the rule but left out of the schema.
- **Fields.** An object names its fields and allows no others, because the rule leaves other keys out. `required` lists the fields
  the rule refuses to miss: not those with `optional()` or `default()`, and never a field of `.when()`. A field with `nullable()`
  is required and may be `null`.
- **Checks.** Sizes become `minLength`, `maxLength`, `minimum`, `maximum`, `minItems` and `maxItems`. `minLength` and
  `maxLength` count code points, as the rule does. `required()` is a length of at least 1, `regex()` is a `pattern`. `email()`,
  `uuid()` and `isoTimestamp()` carry the pattern the rule checks next to their `format`. `r.in()` is an `enum` (a `const` for one
  option), `r.literal()` a `const`, and `r.union()` an `anyOf` (the option itself when there is one). `default()` writes its value
  as `default` when it is JSON.

Where a rule checks something the schema cannot say, the node names that part under `x-marmeon-checks`. A value the schema allows
may still be refused there:

| Name | What the rule checks |
| --- | --- |
| `custom`, `unique`, `exists` | Your own check, or the database. |
| `value` | `r.value()`: its check alone knows the value, and whether it may be missing. |
| `trim`, `lowercase`, `normalize` | The checks after them judge the cleaned text, not the text sent. They are named only when a check follows. In the output, a check before them no longer holds, so its keywords are left out. |
| `regex` | A pattern without the `u` flag: a JSON Schema validator reads it with `u`, which changes what some patterns mean. The schema keeps it as `pattern`. A flag other than `g`, `y`, `d` and `u`, or a pattern that does not compile with `u`, leaves no `pattern` at all. |
| `url` | The protocols, and what the URL parser accepts. The schema says `format: 'uri'`. |
| `date`, `localDateTime` | Whether the day exists. The pattern gives the shape. |
| `timeZone` | Whether the zone exists. |
| `wellFormed` | No lone surrogate. |
| `when`, `confirmed` | Whether the condition holds, and whether the two fields match. |
| `transform` | In the output: the value can be anything. |
| `default` | In the output: a default that is no JSON. |

Two checks are never written: a string rule never takes the character U+0000, and an integer rule takes only safe integers. A JSON Schema validator checks `format` only when you ask it to. `email()`, `uuid()` and `isoTimestamp()` do not depend
on it, because their `pattern` is the rule's own. Where a validator does check it, `format: 'date-time'` is stricter than
`isoTimestamp()`, which also takes a space between the date and the time.

The schema is plain JSON: no key holds `undefined`, and no `enum`, `anyOf` or `required` is empty. A rule that no value meets,
such as `r.in()` with no option JSON can carry, is `{ not: {} }`.

Every rule is a [Standard JSON Schema](https://standardschema.dev/json-schema) object too. A library that reads one calls
`rule['~standard'].jsonSchema.input({ target: 'draft-2020-12' })`, or `output(…)`. The rules also write `draft-07`; another
target throws a `RangeError`.

## Other libraries

A schema of any Standard Schema library works wherever a rule does: `defineRequest()`, `parseQuery()` and a job's
`static schema`. Your app installs the library itself:

```ts
import { z } from 'zod';
export const CreateNoteRequest = defineRequest({ schema: z.object({ title: z.string().min(1).max(120) }) });

import { type } from 'arktype';
export const RenameNoteRequest = defineRequest({ schema: type({ title: '0 < string <= 120' }) });
```

What you give up, and what to watch:

- **Messages** are the library's own. `messages`, `attributes` and `{attribute}` are for `rules`. For your language, pass the
  library a message function, such as `trans()` of the localization package, where it takes one.
- **The limit of 1,000 problems** is for `rules`. Another library collects every problem itself. Give the route a
  [`maxBodyBytes()`](requests.md#a-smaller-limit-on-one-route). A maximum length on a list helps only where the library checks
  it before the entries.
- **Live validation** leaves such a schema out. Another library knows nothing of "live": an async check that asks the database
  would answer while the field is typed. So the router answers 204 without running the schema. `defineRequest({ schema, live:
  true })` runs it live, all of it, on every check of a field: only for a schema none of whose checks tells more than a submit
  would. Checks that tell whether a record exists belong in `rules`, as `unique`, `exists` or an async `custom()`, or in `handle()`.
  A `query` schema of another library does not run in a live validation either. With `onInvalid: 'reject'` and a key in the URL,
  the answer is then a 204 and the body is not checked. In every other case the live validation goes on to the body. `live: true`
  runs the schema, and then an `async` rule of ours inside it runs too. Under `'reject'` with a key in the URL, whether the body
  is checked tells that rule's result: an `async` `custom()` that fails ends the live validation with the 204. In every mode, an
  error the rule throws becomes the answer. So such a `query` must not look up anything secret.
- **A query schema** must still accept an empty query and take strings. The compiler names the field that does not.
- `r.object()` takes rules only. Mix nothing in: wrap the whole object in one library.
- A rule of ours inside another library's schema runs without the request. A database rule there throws, on submit too, and in a
  live validation the error of an async `custom()` is dropped. With `live: true`, an `async` `transform()` of ours runs there.
  Only the error of a `custom()` that follows it on the same rule is dropped, with no `optional()`, `nullable()` or `default()`
  between them. Everything else that depends on the result still answers: a check after such a modifier, a check after an `async`
  `custom()` on a rule without such a `transform()`, the list, union or object around the field, a `.when()`, and a function
  that throws. So such a form must not look up accounts. Put the whole object into `rules` instead.

### Coming from Valibot

A Valibot schema works as it is, since it is a Standard Schema too. To move it into `rules`, these are the common pieces:

| Valibot | Rules |
| --- | --- |
| `v.object({ … })`, `v.array(item)` | `r.object({ … })`, `r.array(item)` |
| `v.pipe(v.string(), v.trim(), v.nonEmpty(), v.maxLength(255))` | `r.string().trim().required().max(255)` |
| `v.pipe(v.string(), v.email())` | `r.email()` |
| `v.optional(v.string())` | `r.string().optional()` |
| `v.nullable(v.pipe(v.string(), v.url()))` | `r.url().nullable()` |
| `v.optional(v.number(), 1)` | `r.number().default(1)` |
| `v.picklist(['title', '-title'])` | `r.in(['title', '-title'])` |
| `v.pipe(v.string(), v.transform(Number), v.integer())` | `r.integer()`, which takes `'42'` and `42` |
| `v.pipe(v.string(), v.check(isSlug, 'notes.validation.slug'))` | `r.string().custom(isSlug, 'notes.validation.slug')` |
| `v.forward(v.partialCheck(…, (input) => input.password === input.password_confirmation), ['password_confirmation'])` | `r.object({ … }).confirmed('password')` |

A message that used Valibot's `{requirement}` takes the rule's own placeholder, such as `{min}` or `{max}`.

## Type errors you will meet

The compiler refuses what cannot work, and its messages say what to do. TypeScript names the type first and the message on the
next line:

```text
r.query({ page: r.integer().min(1) })
  Type 'NumberRule' is not assignable to type '"Query field 'page' needs .default(…) — a query is parsed field by field and never
  answers 422 …"'.

r.query({ address: r.object({ city: r.string() }).optional() })
  … '"Query field 'address' is read from the URL as text — give it a rule that takes a string: r.string(), r.integer(),
  r.boolean(), r.in([…]), r.array(…)"'.

r.string().optional().max(3)
  Property 'max' does not exist on type 'Rule<string | undefined, string | undefined>'.        — the modifiers come last

r.integer().default('1')
  Argument of type 'string' is not assignable to parameter of type 'number'.                    — a default is an output value

r.string().unique(UserRepository, 'mail')
  Argument of type '"mail"' is not assignable to parameter of type '"email" | "id" | "name"'.   — a column of the repository's rows
```

## Outside a request

An import, a job or a command checks values with the same rules and messages as a form. `validate(schema, value, options?)` runs a
schema on a value and answers with a [Result](errors.md#results): the output, or the messages by field.

```ts
import { rules as r, validate } from '@marmeon/validation';

const Guest = r.object({ name: r.string().trim().required(), email: r.string().email().required() });

for (const [line, row] of rows.entries()) {
  const guest = await validate(Guest, row, { translator, resolve });
  if (!guest.ok) {
    report(line + 1, guest.error.errors); // { email: ['The email field must be a valid email address.'] }
    continue;
  }
  await guests.insert(guest.value);
}
```

- **`translator`** shows the messages in its language, such as `Translators.for('de')` ([localization](localization.md#translators-any-language-anywhere)). Without it, the
  messages are English. `messages` and `attributes` work as in `defineRequest()`.
- **`resolve`** builds the repositories of `unique` and `exists`: `(key) => container.make(key)`. It gets a class or a token (the
  same `ClassResolver` as a route's checks), so a resolver that builds a class itself refuses a token first, as
  [routing](routing.md#after-the-checks) shows, and one typed `(Class: new (...) => T) => T` does not compile. Without it, such a rule throws with a message that says so, since it cannot ask the database.
- **`ctx`** does not exist. A `where` or `ignore` of a database rule that reads it, even to test `ctx ? … : …`, fails with an
  error that says so, so a filter by the user never falls away silently. Keep such rules to a request.
- **Any Standard Schema** works, not only `rules`, but `messages` and `attributes` are for `rules`.
- The error is `{ kind: 'invalid', errors }`, and a value that is not an object reports under `_`.

## Testing

A test checks the answer of a submit, and of a live validation:

```ts title="modules/notes/validation.test.ts"
import { createTestApp, type TestApp } from '@marmeon/testing';
import { beforeEach, it } from 'vitest';
import application from '../../bootstrap/app.ts';
import { UserFactory } from '#modules/auth';
import type { UpdateNoteController } from './controllers/UpdateNoteController.ts';
import { NoteRepository } from './NoteRepository.ts';

let app: TestApp;
beforeEach(async () => {
  app = await createTestApp(application, { database: 'refresh' });
});

it('checks the title, on submit and while typing', async () => {
  const ada = await app.factory(UserFactory).create();
  const note = await app.make(NoteRepository).insert({ user_id: ada.id, title: 'Draft', body: '', slug: 'draft' });
  const signedIn = app.actingAs(ada);
  await signedIn.expectingJson().put(`/notes/${note.id}`, { json: { title: '', slug: 'draft' } }).assertInvalid<UpdateNoteController>({ title: /required/ });
  await signedIn.validating('slug').put(`/notes/${note.id}`, { json: { title: '', slug: 'draft' } }).assertLiveValid('slug');
});
```

`assertInvalid` matches each field's first message against a text or a pattern, and `assertLiveValid` checks the 204 of a live
validation for the named fields. The [HTTP tests](http-tests.md) page covers every assertion.
