# Forms

## Introduction

A form sends what the user typed to a route, and the route's request schema checks it. `useForm()` takes the route's name, so
the form knows its method, its URL and the types of its fields:

```tsx title="modules/notes/views/Edit.tsx"
import type { PageProps } from '@marmeon/http';
import { Head, useForm } from '@marmeon/react';
import type { EditNoteController } from '../controllers/EditNoteController.ts';

export default function Edit({ note }: PageProps<EditNoteController>) {
  const form = useForm('notes.update', { title: note.title, body: note.body }, { params: { note: note.id } });
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        void form.submit();
      }}
    >
      <Head title="Edit note" />
      <input value={form.data.title} onChange={(event) => form.set('title', event.target.value)} aria-invalid={!!form.errors.title} />
      {form.errors.title && <p role="alert">{form.errors.title}</p>}
      <textarea value={form.data.body} onChange={(event) => form.set('body', event.target.value)} />
      <button disabled={form.processing || !form.isDirty()}>Save</button>
    </form>
  );
}
```

When the server rejects the input, the errors come back by field, and nothing the user typed is lost. When it succeeds, the
controller usually redirects, and the browser shows the next page. Forms come in two kinds: `useForm()` holds the fields in React
state, and `<Form>` reads them from the inputs, which also works without JavaScript.

## Forms by route name

### Fields and errors

`useForm(name, initial, options)` takes the route's name, the fields' first values and the options. The route's parameters are the
option `params`, and the compiler asks for it when the route has required parameters; a route without them takes
`useForm(name, initial)`. The fields come from the route's request schema, as `FormOf<UpdateNoteController>` has them, with a number rule's field as `number` and a field
with `.default()` present, so a field the schema does not have is a compile error:

```ts title="modules/notes/controllers/UpdateNoteController.ts"
import { can } from '@marmeon/auth';
import { Controller, defineRequest, type ContextOf } from '@marmeon/http';
import { rules as r } from '@marmeon/validation';
import { NotePolicy } from '../policies/NotePolicy.ts';
import { NoteRepository } from '../NoteRepository.ts';

export const UpdateNoteRequest = defineRequest({
  schema: r.object({
    title: r.string().trim().min(1).max(120),
    body: r.string().max(10_000),
  }),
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
    await this.#notes.update(ctx.params.note.id, ctx.body);
    return this.redirect().route('notes.show', { note: ctx.params.note.id }).flash('toast', { kind: 'success', message: 'Note saved.' });
  }
}
```

A route whose controller has no request schema cannot type a form, and `useForm()` says so.

A field whose rule is a number rule (`r.integer()`, `r.number()`, `r.port()`) holds a `number` in the form, also inside an object or a
list. An empty input is `''`, or `null` where the field is nullable, and the server reads both as missing. A number input
therefore reads and writes a field of `r.integer().nullable().optional()` like this:

```tsx
<input
  type="number"
  value={form.data.capacity ?? ''}
  onChange={(event) => form.set('capacity', event.target.value === '' ? '' : event.target.valueAsNumber)}
/>
```

A required number has no empty state: the compiler refuses `''` for it. A field with `.default()` is always there in the form,
so `form.data.resource_ids` is a `number[]` without a `?? []`, and the field belongs in `initial`. The data of `useAction()`
stays as the request takes it, since an action has no first values.

A field whose rule is `r.boolean()` or `r.accepted()` holds a `boolean` in the form, also inside an object or a list, so a checkbox needs no cast:
`checked={form.data.agree}` and `onChange={(event) => form.set('agree', event.target.checked)}`. The form sends `true` or
`false`; the rules also take what a browser posts without JavaScript (`'on'` for a ticked box, a hidden `'0'` or `'1'`), see
[Validation](validation.md#available-rules). In the browser:

| Member | What it is |
| --- | --- |
| `data` | The fields as they are now. |
| `set(field, value)`, `setData(data)` | Change one field, or all of them. |
| `errors` | The first message per field, from the server. |
| `hasErrors`, `clearErrors(...fields)` | Whether there are errors, and clearing some or all. |
| `isDirty(path?)`, `dirty` | Whether anything differs from where the form started, or the field at `path`, and the list of paths that differ. |
| `reset(...fields)` | Back to the first values, all fields or some. |
| `processing` | The request is under way. |
| `progress` | How far the upload of a request with files is, or `null`. |
| `wasSuccessful`, `recentlySuccessful` | The last submit succeeded, and it did less than two seconds ago, for a short "Saved." A submit that does not save clears both. |
| `submit(options)` | Sends the form with the route's method to its URL. |
| `method`, `url` | Where it goes. |

### Errors at nested and dynamic fields

`errors` is keyed by every path into the form's data, with dots: `errors.title`, `errors['address.city']`,
`errors['items.0.name']` for a list (a tuple of fixed length has only the positions it declares), and `` errors[`answers.${key}`] `` for a field of a record whose keys are not known beforehand.
A path the data cannot have, `errors['adress.city']`, is a compile error. `clearErrors(...)` takes the same paths.
`errors` is an object without a prototype: a field named `toString` or `constructor` reads as no error, and `Object.hasOwn(form.errors, path)`
asks whether a path has one.

The paths are typed up to eight levels deep: every name or index between the dots counts one level, so
`` errors['sections.0.fields.1.guest_label.de'] `` is six levels. A path deeper than that is not known to the compiler; read
the errors as plain strings: `(form.errors as Partial<Record<string, string>>)[path]`, which is `string | undefined`. A record that refers to itself (`parent`, `children`) is typed like any other data for five levels; past the fifth level, each
step back into it counts three levels. So `` errors['children.0.children.0.children.0'] `` compiles, and a name after it does not.

A [custom check that reports below its field](validation.md#custom) uses the same keys: its message for `content.1.marks.0` of the field `body` is `errors['body.content.1.marks.0']`.

The key `_` holds a message that belongs to the form and to no field, such as a check over several fields that names none. Show
it above the form: `form.errors._`. A check that can say where the fault lies reports at that field instead, see
[`custom()` of an object](validation.md#objects). In `<Form>`, `error(name)` takes the names of the inputs (`items[0][name]`)
and `'_'`.

### Sending

`submit()` sends the fields as JSON, or as `multipart/form-data` when they hold a file, and keeps the scroll position. When the
answer is the same page with errors, the page keeps its state, so the form keeps what was typed. `submit()` takes callbacks and
the [visit options](navigation.md#link-options):

```tsx
void form.submit({
  onSuccess: () => form.reset('body'),
  onError: (errors) => console.warn(errors),
  onFinish: () => setOpen(false),
});
```

`submit()` sends what the form holds at that moment, including a `set()`, `setData()` or `reset()` earlier in the same handler,
so a button can decide a value and send it in one go (no `setTimeout` or `flushSync` between them):

```tsx
<button type="button" onClick={() => { form.set('status', 'published'); void form.submit(); }}>Publish</button>
```

`form.data` is the value of the last render; use `set()` per field when building on an earlier `set()`
(`form.set('a', 1); form.setData({ ...form.data, b: 2 })` drops `a`).

`onError` gets the first message per field. `onFinish` runs after every submit, whether it succeeded, failed or was cancelled.
Sending a `useForm` form again cancels the request that is still running, unless one of the two was sent with
[`async`](navigation.md#link-options). The server may already have run the cancelled one, so disable the button while
`processing` is `true`. `processing` stays `true` until no request of the form is left.
After a successful submit, what was sent becomes where the form starts, so it is no longer dirty, together with what `onSuccess`
and `onFinish` changed (a `reset()`, a `setData()`). An edit made while the request was under way was not sent: it stays
dirty, and the guard still asks.

A validation error on the server sends the browser back with the errors and the input, which the
[validation](validation.md#from-schema-to-handler) page explains. The first message of each field lands in `form.errors`.
The errors and the input wait for the page of that submit (for five minutes at most), so a prefetch or another tab in between neither takes nor shows them.

A request that fails leaves the page and everything typed in place: the server cannot be reached, answers with a server error,
or refuses the write with its error page (403, 404, 419, 429 …). `onSuccess` does not run. The app shows the failure over the
page, which the [error handling](errors.md#errors-in-the-browser) page describes. `onException` in the submit options hears it,
and gets the `status` and the error `page` when the server answered with one. `<Form>` has no `onException` prop: listen with
`router.on('exception', …)` of [`useRouter()`](navigation.md#visiting-from-code), which hears every visit.

A page your controller returns with a 4xx status and without errors counts as a success, so throw with
[`abort()`](errors.md#throwing-http-errors) when nothing was saved. A redirect of your controller to a page without errors counts
as a success too.

A write does not count when one of the framework's middleware redirects it before your controller runs, or a
[middleware of your own](middleware.md#redirecting-a-form-away) that marks its redirect. `authenticate()` sends a signed-out user
to the login page, `verified()`, `confirmedPassword()` and the second-factor middleware send users to their pages, and `guest()`
sends a signed-in user home. That page shows, `onSuccess` does not run, and `onFinish` does. A form that is still on screen stays
dirty. What you typed is gone once another page replaces the form, unless the form [remembers its input](#remembering-input):
then Back brings it again, as long as no sign-in, sign-out or other full load came in between.

### Forms by controller

A form for a URL you build yourself takes the controller's type instead of a route name:

```tsx
const form = useForm<StoreNoteController>({ title: '', body: '' });
void form.post('/notes');
```

`useForm(initial)` returns a `FormHandle<StoreNoteController>`; type the prop of a component you hand the form to with it: `function NoteFields({ form }: { form: FormHandle<StoreNoteController> })`. `get`, `post`, `put`, `patch` and `delete` send it, and `submit(method, url)` takes the method. Live validation needs a route
name, so this kind of form has no `validate` option.

#### A component shared by two forms

A create and an edit form show the same fields. Type the component with the fields it shows, `FormPart<Controller, 'field' | …>`,
and any form that has those fields fits it, whatever else the form holds:

```tsx
function NoteFields({ form }: { form: FormPart<StoreNoteController, 'title' | 'body'> }) {
  return (
    <>
      <input value={form.data.title} onChange={(event) => form.set('title', event.target.value)} />
      {form.errors.title && <small>{form.errors.title}</small>}
      <textarea value={form.data.body} onChange={(event) => form.set('body', event.target.value)} />
    </>
  );
}

const create = useForm<StoreNoteController>({ title: '', body: '' });
const edit = useForm<UpdateNoteController>({ title: note.title, body: note.body, pinned: note.pinned });
// <NoteFields form={create} /> and <NoteFields form={edit} /> both type-check.
```

`form.errors` and `form.clearErrors()` of the part are keyed by its fields, their paths and `_`. The part has no `setData`, which would
replace the data of the whole form, and `reset()` without arguments resets the whole form. A form whose controller lacks one of the
fields, or has a field that cannot hold what the part's type allows, is an error where it is handed to the component; type the part
from the controller with the narrower field types. A route form (`useForm('notes.update', …)`) fits as well.

## Forms without state

`<Form>` reads its fields from the inputs inside it, any input with a `name`. The render function gets the form's state:

```tsx title="modules/notes/views/Create.tsx"
import type { PageProps } from '@marmeon/http';
import { Form, Head } from '@marmeon/react';
import type { CreateNoteController } from '../controllers/CreateNoteController.ts';

export default function Create({ folders }: PageProps<CreateNoteController>) {
  return (
    <main>
      <Head title="New note" />
      <Form route="notes.store" resetOnSuccess>
        {(form) => (
          <>
            <input {...form.field('title')} placeholder="Title" />
            {form.error('title') && <p role="alert">{form.error('title')}</p>}
            <textarea {...form.field('body')} />
            {folders.map((folder) => (
              <label key={folder.id}>
                <input type="checkbox" {...form.field('folders[]')} value={folder.id} /> {folder.name}
              </label>
            ))}
            <button disabled={form.processing}>Create</button>
          </>
        )}
      </Form>
    </main>
  );
}
```

`form.field(name)` gives `name` and, while the field has an error, `aria-invalid`. The names are the route's fields in bracket
notation, checked by the compiler: `title`, `folders[]` for a list of values, `links[0][url]` for a list of objects. Spread it onto
any input, a component library's included. `form.error(name)` is the field's first message.

The state has `errors`, `hasErrors`, `processing`, `progress`, `wasSuccessful`, `recentlySuccessful`, `isDirty(name)`,
`validating(name)`, `old(name)`, `submit()`, `reset()` and `clearErrors()`. The form carries `data-pending` while it is sent and `data-dirty`
while a field differs. A form with an upload field needs `useForm()` instead, as [uploads](#uploads) explains.

Until a successful submit saves the form, and again after `reset()` or `resetOnSuccess`, a field the user edits stays dirty
until it shows its start again. The start is the field's default, with these exceptions for a field your state controls:

- A text field or textarea starts at the value right before the first edit.
- A select, checkbox or radio button starts at what it first showed.

For text fields that share a name (`tags[]`), their order counts too.

A value your code sets in a text field or textarea your state controls is not an edit. A value your code sets in a select,
checkbox or radio button, or in an uncontrolled field, counts as unsaved from the next input on. A hidden field is the
exception: a value your code sets there becomes its default.

Your code can also change a `<select>` that marks no option as selected in its markup. The form notices this when it renders, or
when one of its fields takes the focus. An edit by the user then stays dirty until the next save, or a `reset()` after which the
`<select>` shows another option or the one it first showed. Until the user edits it or your code changes its choice, such a
`<select>` starts over at what it shows once its options no longer include what it first showed. It also starts over after a
reset. Give each `<option>` a `key` from its value, not its position, if a page can re-sort them.

A new page can bring exactly the text the user typed as the field's default. The field then stays dirty until the form is saved.
`reset()` does not clear it while the field shows that text.

After a successful submit, the form starts over at what it shows when the request is over, so it is no longer dirty. A value that
the answer's page, `onSuccess` or `onFinish` sets is not an edit. A field the user edits while the request is under way was not
sent. It stays dirty, and the guard still asks. It counts as saved if `onSuccess` or `onFinish` then changes it.

An edit counts when the field itself fires `input` or `change` inside the form while the request runs. These changes count as
saved:

- a value your code sets, such as a picker that fills a hidden field
- a row a button adds or removes
- a control outside the `<form>` (`form="…"`)
- a field that is gone when the request is over, with no other field of its name, such as one the answer's page removes or a chip that
  disappears when unchecked. Give each row of a list a `key` from its own id: with the position as the `key`, the form does not
  find an edit in a row that moves up

A new page can also move the rows of a saved list, such as one that [`usePoll()`](deferred-props.md#polling) loads. The form
compares fields by name, and a moved row takes over the name of another (`links[0][url]`). A field the user edited since the
last save therefore stays dirty while it has another name than at that save, even if its value matches the saved one. Text
fields that share a name (`tags[]`) are a list: an edited one also stays dirty while it has another position, or the list
another order. An edited field in a new row stays dirty while it differs from its default at the first edit, or has moved
since. A `<select>` that marks no option as selected in its markup can appear without the form rendering again. If it takes the
focus first, the form notes what it shows. Otherwise its start is unknown: once edited, it stays dirty until the next save, or a
`reset()` after which it shows another option.

Give each row a `key` from its own id here too. With the position as the `key`, what the user typed stays at its position and shows
in the row that moved there. A field that is removed and shown again is a new field to the form, compared by name only.

A change that fires no `input` or `change` in the form, such as a value your code sets, is compared by name only. After a move, the
form can look clean although that change is not saved. Send each row's id in a hidden field (`links[0][id]`) if your rows have
any. After a move, the form is then dirty from the next input in any of its fields on, also without an edit in the row.

`resetOnSuccess` empties the fields again after a success, as a create form wants. It also clears what the user typed while the
request ran. Disable the fields while `form.processing` to prevent that.

`reset()` and `resetOnSuccess` reset the fields, not your state. Reset the state of a controlled field in the same handler. While
the field still shows an unsaved edit, the form stays dirty. A checkbox or radio button your state controls keeps its first
state as its start. The form is therefore also dirty while it shows another state that you saved before the `reset()`.

The button that sends the form adds its own `name` and `value`, so a row of buttons can be one field:

```tsx
<Form route="locale.update">
  {(form) => locales.map((code) => <button key={code} {...form.field('locale')} value={code}>{code}</button>)}
</Form>
```

### Focus after a rejected submit

Set `focusFirstError` and the focus moves to the first invalid field when the server rejects a submit. Keyboard and screen-reader users then learn where the error is. The option is off by default.

```tsx
<Form route="notes.store" focusFirstError>
  {(form) => <input {...form.field('title')} />}
</Form>
```

The first field in the form with `aria-invalid="true"` gets the focus, as `form.field()` marks it. A group marked as a whole gives the focus to its first control, and a checkbox group lands on its first box. Disabled and hidden fields are skipped. An error only under `_` belongs to no field, so the focus stays where it is.

The focus moves after a submit of this form that the server answers with field errors, which is when `onError` runs. It does not move when the page loads with errors, after a live check, after a conflict or after a success. Each rejection moves it again.

A field outside the form that you moved to while the form was sent keeps the focus. A submit button outside the form (`<button form="…">`) that had the focus when you sent it does not count as moved. The focus follows a rejected submit only, and a query route never answers with a rejection, so nothing moves in a `GET` form. With `preserveState={false}` the page renders anew and nothing is focused.

Without JavaScript the browser loads the answer as a new page, and the option does nothing. A `useForm()` form has no element to search, so you move the focus yourself.

### Without JavaScript

`<Form>` renders a real `<form>`. Before the app has started, or without JavaScript, the browser sends it by itself:

- A `GET` route's form writes its fields into the URL. Only a route with a query schema can take such a form, so a field never
  lands in a URL by accident.
- Any other route's form posts its fields. `PUT`, `PATCH` and `DELETE` travel as a hidden `_method` field.
- The page's CSRF token goes along as `_token`, when the page has one.
- A hidden `_back` field names the page a refused form returns to. `<Form>` does not render it: your app sets the hidden field
  itself (see [validation](validation.md#from-schema-to-handler)). It
  travels with the client-side submit too, because `<Form>` removes only `_token` and `_method`. `r.object()` leaves it out of the
  validated body; a strict schema of another library must allow it, as it allows `_token`. The field is never dirty, remembered or restored, like `_token` and `_form`.
- With `formName`, a form of a write route sends its name as `_form`. A `GET` form sends none.

The [CSRF protection](csrf.md#forms-and-javascript) page explains when the token is needed. A `useForm()` form has no such
fallback, because its fields live in React.

When the server refuses such a form, the browser loads the form's page again. `form.old(name)` returns what the field held, so the
form comes back filled in instead of empty. Use it as the field's default:

```tsx title="modules/notes/views/Edit.tsx"
// `note` and `folders` are props of the edit page.
<Form route="notes.update" params={{ note: note.id }}>
  {(form) => {
    const sentBack = form.old('title') !== undefined;

    return (
      <>
        <input {...form.field('title')} defaultValue={form.old('title') ?? note.title} />
        <textarea {...form.field('body')} defaultValue={form.old('body') ?? note.body} />
        {folders.map((folder) => (
          <input
            key={folder.id}
            type="checkbox"
            {...form.field('folders[]')}
            value={folder.id}
            defaultChecked={
              sentBack ? (form.old('folders[]')?.includes(String(folder.id)) ?? false) : note.folderIds.includes(folder.id)
            }
          />
        ))}
      </>
    );
  }}
</Form>
```

`form.old(name)` returns a text, or a list of texts for a list name such as `folders[]`. It returns `undefined` when the form was
not sent back, or when the input has no such field or holds no text there. A browser leaves a list without a ticked box out of the post, so
`form.old('folders[]')` cannot tell an untouched form from one whose boxes were all unticked. The example asks a field that is
always sent, `title`, whether the form came back, and only then reads the boxes from the input.

The session leaves every field whose name looks like a secret out of the input it sends back, so a field named `password` or
`current_password` stays empty. The rule goes by name ([flash data](responses.md#flash-data-and-flash-messages) lists the names), and the input it
keeps is part of the page the browser gets. Add the name of any other secret field, such as `pin` or `passwort`, with
[`redact.keys`](logging.md#patterns-of-your-own). A page that carries the input is never kept by a cache (`Cache-Control: no-store`). The [response headers](responses.md#headers) say which of your own `Cache-Control` directives stay.

A form posted before the app has started comes back filled in the same way.

The input is bound to the submit that was refused, its method and its path (`PUT /notes/1`). A form that sends to another method
or path gets `undefined` from `form.old()`, also a form of the same route for another record, such as the next row of a list
(`PUT /notes/2`). So one row's input never ends up in another row, where the next save would write it.

Forms that send to the same method and path share the input, unless a name tells them apart. A reply form per
comment is one such case:

```tsx
{comments.map((comment) => (
  <Form key={comment.id} route="comments.store" formName={`reply-${comment.id}`}>
    {(form) => (
      <>
        <input type="hidden" name="parent_id" value={comment.id} />
        <textarea {...form.field('body')} defaultValue={form.old('body') ?? ''} />
      </>
    )}
  </Form>
))}
```

The name is the one of [several forms on one page](#several-forms-on-one-page). Only the form with the same name refills, and a
form without a name never refills from the input of a named one, even where it would show that form's errors. Give each such form
a name, or a path of its own (`/comments/:parent/replies`). A `GET` form sends no name, so a `GET` form with a `formName` never refills.

The input comes from the page prop `_old`, `{ action, form, input }` with the submit in `action` and the form's name in `form`
(`null` without one), or `null` when there is none. The session
shares it like `errors`. Input flashed before a redirect, with `withInput()` or `flashInput()`, is bound to the request that
flashed it, so only a form that posts to that method and path refills. Input that the page's own request flashed, or plain flash
data, belongs to no submit: `_old` is then `null`, and `old()` alone returns it. The name is the framework's: a page's own prop called `_old` is a
type error at `view()` and is dropped, so a page can neither hide nor fake the input a form refills from.

`<Form>` reads `_old` once, when it mounts. With JavaScript, a form that is sent back keeps what was typed, and its defaults stay
where they were. A form refilled from `_old` holds input that was not saved: it is dirty, so `guard` asks, until it succeeds.
`reset()`, and `resetOnSuccess` after a success, go back to the page's own values (`note.title` in the example), not to the input.

A controller that throws a `ValidationError` passes the input to send back as its second argument:
`throw new ValidationError({ title: ['Taken.'] }, { title: ctx.body.title })`. A named form refills only when the server learned
its name, which it reads from a body the request already read, as it does for the errors.

### Several forms on one page

When a request is refused and sent back to the page, every `<Form>` that has a field of the same name starts with that field's
error. Without JavaScript, a contact form and a newsletter form that both have an `email` field would both show the error of
the one you sent. Give each form a `formName`:

```tsx title="modules/home/views/Contact.tsx"
import { Form, Head } from '@marmeon/react';

export default function Contact() {
  return (
    <main>
      <Head title="Contact" />
      <Form route="contact.send" formName="contact">
        {(form) => (
          <>
            <input {...form.field('email')} />
            {form.error('email') && <p role="alert">{form.error('email')}</p>}
            <button>Send</button>
          </>
        )}
      </Form>
      <Form route="newsletter.join" formName="newsletter">
        {(form) => (
          <>
            <input {...form.field('email')} />
            {form.error('email') && <p role="alert">{form.error('email')}</p>}
            <button>Subscribe</button>
          </>
        )}
      </Form>
    </main>
  );
}
```

A form of a write route (`POST`, `PUT`, `PATCH` or `DELETE`) renders its name as a hidden `_form` field, and the same name goes in the body of a JavaScript submit. The server
keeps the name of the request that was refused with the errors, and the page shares it as the `_form` prop. A named form skips the
errors another named form was sent back with and shows the others. Your controller needs nothing, as long as it has read the body (`ctx.input()`, or a request definition's `ctx.body`): the request carries the name,
also when it calls `withErrors()` itself. A name is 1 to 128 UTF-16 units without NUL, line breaks or unpaired surrogates, and `<Form>` throws a `TypeError` on any other, so build a name from a fixed string or an id, never from text a user entered. A `GET` form sends no name, because it would land in the URL, and only skips the errors of another named form.

A form without a name, and errors without a name, show everywhere, as they did before. So name every form of a page that mixes
the two, or the unnamed form still shows the errors of a named one. The server only learns the name from a body the request
already read; a controller that sends errors back without reading its body sends no name, and every form shows them
([flash data](session.md#flash-data)).

A form you write by hand adds the field itself:

```html
<form method="post" action="/newsletter">
  <input type="hidden" name="_form" value="newsletter" />
  <input name="email" />
</form>
```

The page's `_form` prop holds the name the errors were sent back to, or `null`. A form you write by hand shows the page's errors
when it is the one they belong to, or when the page names no form:

```tsx
const { props } = usePage();
const mine = props._form === null || props._form === 'newsletter';
// … {mine && props.errors.email && <p role="alert">{props.errors.email}</p>}
```

The name only tells a page which of its forms the errors belong to. It is no access check, and a request can send any name. With
JavaScript, a submit already shows its errors only in its own form.

## Validating while typing

A route form can check its fields against the server's schema while the user fills them in:

```tsx
const form = useForm('notes.update', { title: note.title, body: note.body }, { params: { note: note.id }, validate: true });

<input
  value={form.data.title}
  onChange={(event) => form.set('title', event.target.value)}
  onBlur={() => form.validate('title')}
  aria-busy={form.validating('title') || undefined}
/>
```

By default a field is checked when the user leaves it: call `form.validate('title')` in `onBlur`. A field that shows an error is
checked again while it is typed into, so fixing it clears the message. `{ on: 'change', debounceMs: 300 }` checks while typing, after
a pause, and `fields` limits the check to some fields. `form.validating(field)` says that a check is under way. `<Form validate>`
does the same, and calls the check on blur by itself. A form for a `GET` route has nothing to validate live, so `validate` does
nothing there.

The check is the form's own request with a header that names the fields. The route's middleware, its bindings, `authorize` and the
schema run, but never the controller. Fields that look like a secret are never sent, in the body or in the header: passwords, card numbers and security codes, one-time codes, tokens, secrets and keys, by the same names that keep them out of flashed and remembered input. Naming one in `fields` or in `form.validate()` is a type error, so check it when the form is sent. Files are not sent either. Database rules such as `unique()` and
your own async rules never answer while typing, so a form cannot be used to find out which addresses have an account. The
[validation](validation.md#live-validation) page covers the server's side and the rate limit. The checking code loads with a
form's first change, so an app that never validates live never downloads it.

## Conflicts

Two people open the same note, and both save. The second save would overwrite the first without knowing. Give the record a
version, send the version the form was opened with, and refuse the save when the record has moved on. The version is a column that
every save changes, such as `updated_at`. Send it as a field of the form:

```tsx
const form = useForm('notes.update', { title: note.title, version: note.version }, { params: { note: note.id } });
```

The controller compares it and answers `conflict(current)` when the record changed ([responses](responses.md#conflict)). Compare
and save in one step, for example inside a transaction that locks the row, or two saves with the same version can both pass:

```ts
const saved = await this.#notes.updateIfCurrent(ctx.params.note.id, ctx.body, ctx.body.version);
if (!saved.ok) return conflict({ version: saved.error.version, title: saved.error.title });
return this.redirect().route('notes.show', { note: ctx.params.note.id });
```

A form sent as a visit goes back to its page, like a failed validation, and `form.conflict` is set to `{ message, current }`:

```tsx
{form.conflict && (
  <p role="alert">
    {form.conflict.message} {form.conflict.current && `Now: ${form.conflict.current.title}`}
  </p>
)}
```

The conflict is not a success. `wasSuccessful` and `recentlySuccessful` stay `false`, the form keeps what was typed and stays
dirty (the guard still asks), `onSuccess` does not run and `onConflict` does:

```tsx
void form.submit({ onConflict: (conflict) => setTheirs(conflict.current) });
```

`conflict` clears on the next submit and on `reset()`. The server shares it as the page prop `_conflict`, `null` when there is
none. A page that carries it is never kept by a cache ([response headers](responses.md#headers)). The name is the framework's: a page's own prop called `_conflict` is dropped, so an app's `conflict` prop is no clash. `current` is typed from the controller, as what JSON makes of the value it
passes to `conflict(…)`, and is `undefined` when the controller sent none. It is also `undefined` when the value was too big to
keep: the session keeps at most 64 KiB of it, and then only `message` arrives. So return the version and the fields that differ,
not the whole document. The page's own props carry the rest.

The page reloads when a save is refused, so a version read from its props is the newer one. Keep the version the form was opened
with, as `useForm` does with its initial data, and do not follow the props while the form is open. `<Form>` gives `conflict` and
`onConflict` the same way: `{(form) => form.conflict && <p>{form.conflict.message}</p>}`. A form without JavaScript gets its
input back with [`form.old()`](#without-javascript), and the page reads the conflict from its `_conflict` prop.

An autosave is not a form visit: use an [action](actions.md#a-stale-save) that sends one save at a time. It ends `conflict`
instead of going back, and the page compares `current` with the draft.

## Unsaved changes

`guard` asks before the user leaves a form with unsaved changes, through the app's dialog:

```tsx
const form = useForm('notes.update', { title: note.title, body: note.body }, { params: { note: note.id }, guard: 'Discard your changes?' });
```

`true` asks with the default question. `<Form guard>` works the same way. The form's own submit passes its guard. The
[navigation](navigation.md#leaving-with-unsaved-changes) page lists what the guard can stop and what it cannot.

## Remembering input

`remember` keeps what was typed across Back and Forward. Leave the page, come back, and the input and its errors are still there:

```tsx
const form = useForm('notes.update', { title: note.title, body: note.body }, { params: { note: note.id }, remember: true });
```

The input stays in the tab's memory with the history entry, under the key `form:<route name>`. A string sets another key. A
reload, signing in or out and a new build start over. Fields named like a password and files are never kept, and neither is
any `<input type="password">` or a control with `autocomplete="one-time-code"`, `current-password` or `new-password`, whatever
its name; `include` does not change that. Fields named like a token, a secret, a credential, an API or private key, a session id, a recovery or one-time code (`otp`,
`code`, `recovery_code`, `sms_code`), a card or a bank account (`card_number`, `cvc`, `iban`), and controls with
`autocomplete="cc-*"`, are left out unless `{ include: [...] }` names them. A field that has been a password input stays out
even if a show-password toggle makes it plain text. A zip, postal, language, currency or promo code is kept. What is left out comes back from the initial data, at any depth: a nested `account.password` is its initial value again (usually `''`) while `account.email` keeps what was typed, and the password is not dirty. A list comes back as it was kept: a file in it is gone, and a left-out field of an item in it is missing — read such a field with a fallback, or keep the list's items free of passwords and files. Remembered input in the browser keeps this fixed list; the names you add with `redact.keys` reach the server's flashed input only. `<Form remember>` works the same way, and a form by
controller takes a key: `useForm<StoreNoteController>(initial, { remember: 'new-note' })`.

`<Form remember>` keeps a list's fields by their position (`links[0][url]`). While the form is on screen, its remembered
input follows rows that a new page moves. Give each row a `key` from its own id, so that its fields move with it. Rows can
also move while another page is shown, for example when an [action](actions.md#reloading-after-an-action) reloads the list
after the user left. Send each row's id in a hidden field named `id` (`links[0][id]`). A row that now has another id keeps
what the page shows, and shows no old error. A row without that field counts as a row with an empty id. The field holds the
row's id, and nothing your code changes. Without ids, the form cannot tell the rows apart and can restore an edit into
another row.

## Asking first

`<Form confirm>` asks before it sends, through the app's dialog:

```tsx
<Form route="notes.archive" params={{ note: note.id }} confirm={{ message: 'Archive this note?', prompt: note.title, destructive: true }}>
  <button>Archive</button>
</Form>
```

With `prompt`, the answer is yes only when the user types exactly that text. A no sends nothing. The
[dialogs](dialogs.md#asking-the-user) page shows the dialog that asks and how to word it in your app's language. A `useForm()`
form asks with the `confirm` option of `submit()`.

## Uploads

A file field uploads the chosen file at once, before the form is sent. Write a form with an upload field with `useForm()`:
`<Form>` cannot bind `<FileInput>`, and a file it posts with its fields is refused. The form then sends a token in its place. The
route's schema marks the field with `upload()`:

```ts title="modules/notes/controllers/UpdateCoverController.ts"
import { can } from '@marmeon/auth';
import { Controller, defineRequest, type ContextOf } from '@marmeon/http';
import { Storage, upload } from '@marmeon/storage';
import { rules as r } from '@marmeon/validation';
import { NoteRepository } from '../NoteRepository.ts';
import { NotePolicy } from '../policies/NotePolicy.ts';

export const UpdateCoverRequest = defineRequest({
  schema: r.object({ cover: upload({ maxBytes: 2_000_000, mime: ['image/png', 'image/jpeg', 'image/webp'] }) }),
  authorize: can(NotePolicy, 'update', 'note'),
});

export class UpdateCoverController extends Controller {
  static request = UpdateCoverRequest;

  readonly #storage: Storage;
  readonly #notes: NoteRepository;

  constructor(storage: Storage, notes: NoteRepository) {
    super();
    this.#storage = storage;
    this.#notes = notes;
  }

  async handle(ctx: ContextOf<typeof UpdateCoverRequest>) {
    const key = await ctx.body.cover.store(this.#storage.disk('public'), 'covers'); // a random name: keep it
    await this.#notes.update(ctx.params.note.id, { cover_path: key });
    return this.redirect().route('notes.show', { note: ctx.params.note.id });
  }
}
```

`<FileInput>` binds an input to the field of a route form:

```tsx title="modules/notes/views/Cover.tsx"
import type { PageProps } from '@marmeon/http';
import { FileInput, useForm } from '@marmeon/react';
import type { ShowCoverController } from '../controllers/ShowCoverController.ts';

export default function Cover({ note }: PageProps<ShowCoverController>) {
  const form = useForm('notes.cover.update', { cover: null }, { params: { note: note.id } });
  const cover = form.data.cover;
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        void form.submit();
      }}
    >
      {cover?.preview && <img src={cover.preview} alt="" width={96} height={96} />}
      <FileInput field={form.field('cover')} accept="image/png,image/jpeg,image/webp" />
      {cover?.uploading && <progress value={cover.progress} max={1} />}
      {cover?.uploading && <button type="button" onClick={() => cover.cancel()}>Cancel</button>}
      {(form.errors.cover ?? cover?.error) && <p role="alert">{form.errors.cover ?? cover?.error}</p>}
      <button disabled={cover?.status !== 'uploaded' || form.processing}>Save</button>
    </form>
  );
}
```

The field holds the upload: its `status` (`uploading`, `uploaded` or `failed`), `progress` from 0 to 1, a `preview` URL of the
chosen image, an `error` and `cancel()`. The upload's target comes from the form's own route, so its middleware and `authorize`
decide who may upload, and the `upload()` rule sets the limit. On submit, the server checks the file again by its size and by its
first bytes. The [requests](requests.md#files) page covers the server's side. `store()` names the file itself and returns the
key, so the controller keeps it in the record. The [storage](storage.md#replacing-a-file) page shows how to replace a cover and
delete the old file in the right order, and how to keep a file private until its record is published.

`useUpload(form.field('cover'))` returns a function that uploads a `File` you have, for a drop zone or a cropped image. Uploads
need JavaScript, because the upload field accepts only the token of a file uploaded ahead. The upload code loads when the first
`<FileInput>` renders.

### Several files

A field that takes several files is a list on both sides. The route's schema wraps the rule in `r.array()`, and the form starts
the field as an empty list. The list is never optional, because an empty list already means no file:

```ts title="modules/media/controllers/StorePhotosController.ts"
import { can } from '@marmeon/auth';
import { Controller, defineRequest, type ContextOf } from '@marmeon/http';
import { Storage, upload } from '@marmeon/storage';
import { rules as r } from '@marmeon/validation';
import { MediaPolicy } from '../policies/MediaPolicy.ts';

export const StorePhotosRequest = defineRequest({
  schema: r.object({ photos: r.array(upload({ maxBytes: 5_000_000, mime: ['image/png', 'image/jpeg'] })).min(1).max(20) }),
  authorize: can(MediaPolicy, 'create'),
});

export class StorePhotosController extends Controller {
  static request = StorePhotosRequest;

  readonly #storage: Storage;

  constructor(storage: Storage) {
    super();
    this.#storage = storage;
  }

  async handle(ctx: ContextOf<typeof StorePhotosRequest>) {
    for (const photo of ctx.body.photos) await photo.store(this.#storage.disk('public'), 'photos');
    return this.redirect().route('media.index');
  }
}
```

```tsx title="modules/media/views/Upload.tsx"
import { FileInput, useForm } from '@marmeon/react';

export default function Upload() {
  const form = useForm('media.photos.store', { photos: [] });
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        void form.submit();
      }}
    >
      <FileInput field={form.field('photos')} multiple accept="image/png,image/jpeg" />
      <ul>
        {form.data.photos.map(
          (photo, index) =>
            photo && (
              <li key={index}>
                {photo.name} {photo.uploading && <progress value={photo.progress} max={1} />}
                {(form.errors[`photos.${index}`] ?? photo.error) && <span role="alert">{form.errors[`photos.${index}`] ?? photo.error}</span>}
                <button type="button" onClick={() => photo.cancel()}>Remove</button>
              </li>
            ),
        )}
      </ul>
      <button disabled={form.data.photos.some((photo) => photo?.status !== 'uploaded') || form.processing}>Save</button>
    </form>
  );
}
```

Each chosen file is uploaded on its own and added to the list as its own `Upload`, with its progress, preview and error. A file
chosen later is added too, never swapped in. `cancel()` stops that upload and takes it out of the list. An upload that a
`reset()` took out of the list stops at its next change. The form sends the list of tokens, and the controller gets a
`TemporaryUpload` for each. `useUpload()` on a list field adds the file the same way. `multiple` on a field that holds one file
is a type error, and it throws at run time, because a single field keeps only the last file. The
[storage](storage.md#uploads) page lists the server's checks of a list.

`form.field()` knows whether the field holds one file or a list. A component of your own that wraps `<FileInput>` keeps that
knowledge with a type parameter, so `multiple` stays allowed for a list field only:

```tsx
import { FileInput, type FileInputProps, type UploadFieldKind } from '@marmeon/react';

export function PhotoInput<K extends UploadFieldKind>(props: FileInputProps<K>) {
  return <FileInput {...props} className="photo-input" />;
}
```

A component that takes a plain `FormField` accepts either kind of field, but cannot pass `multiple` on.

## Testing

A form test sends the request the form would send and checks the redirect, the errors and the database. The
[HTTP tests](http-tests.md#assertions) page covers it.
