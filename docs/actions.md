# Actions

## Introduction

An action is a request that does not navigate: pin a note, delete a row, mark a message read. The page stays, the URL stays, and
the answer comes back to the component that sent it. `useAction()` takes a route's name and is typed by it:

```tsx title="modules/notes/views/Index.tsx"
import type { PageProps } from '@marmeon/http';
import { Head, useAction, useRouter } from '@marmeon/react';
import type { ListNotesController } from '../controllers/ListNotesController.ts';

export default function Index({ notes }: PageProps<ListNotesController>) {
  const router = useRouter<ListNotesController>();
  const destroy = useAction('notes.destroy');

  const remove = (id: number) =>
    void destroy.submit({
      params: { note: id },
      confirm: { message: 'Delete this note?', destructive: true },
      optimistic: router.optimistic((props) => ({ notes: props.notes.filter((note) => note.id !== id) })),
      reload: router.reloading({ only: ['notes'] }),
    });

  return (
    <main>
      <Head title="Notes" />
      <ul>
        {notes.map((note) => (
          <li key={note.id}>
            {note.title} <button type="button" onClick={() => remove(note.id)}>Delete</button>
          </li>
        ))}
      </ul>
    </main>
  );
}
```

The note disappears at once. When the server confirms, the list reloads in the background. When it refuses, the note comes back.
An action is an ordinary request of its route, so its middleware, CSRF protection, authorization and validation run as for a form.

## The controller

An action's controller answers with data or with a redirect, never with a page:

```ts title="modules/notes/controllers/DestroyNoteController.ts"
import { can } from '@marmeon/auth';
import { Controller, defineRequest, type ContextOf } from '@marmeon/http';
import { NotePolicy } from '../policies/NotePolicy.ts';
import { NoteRepository } from '../NoteRepository.ts';

export const DestroyNoteRequest = defineRequest({
  authorize: can(NotePolicy, 'delete', 'note'),
});

export class DestroyNoteController extends Controller {
  static request = DestroyNoteRequest;

  readonly #notes: NoteRepository;

  constructor(notes: NoteRepository) {
    super();
    this.#notes = notes;
  }

  async handle(ctx: ContextOf<typeof DestroyNoteRequest>) {
    await this.#notes.delete(ctx.params.note.id);
    return this.json({ deleted: ctx.params.note.id }).flash('toast', { kind: 'success', message: 'Note deleted.' });
  }
}
```

```ts title="modules/notes/routes.ts"
import { authenticate, can, verified } from '@marmeon/auth';
import { defineRoutes, everyone } from '@marmeon/http';
import { DestroyNoteController } from './controllers/DestroyNoteController.ts';
import { ListNotesController } from './controllers/ListNotesController.ts';
import { PinNoteController } from './controllers/PinNoteController.ts';
import { NotePolicy } from './policies/NotePolicy.ts';
import { NoteRepository } from './NoteRepository.ts';

export default defineRoutes((Route) => {
  const notes = Route.prefix('/notes').middleware(authenticate()).middleware(verified()).name('notes.');
  notes.authorize(everyone).get('/', ListNotesController).name('index'); // the user's own notes

  const note = notes.bind('note', NoteRepository).authorize(can(NotePolicy, 'update', 'note')); // the group asks; a controller's request may ask more
  note.post('/:note/pin', PinNoteController).name('pin');
  note.delete('/:note', DestroyNoteController).name('destroy');
});
```

`this.json(data)` is what the action's result carries, typed. A redirect is reported to the component, not followed. A flash
message on either goes to the browser with the answer and fires once, as a toast. Flash messages travel in the
`x-marmeon-flash` header of the answer, up to 1 KB encoded. Larger ones, such as the summary of a bulk action, travel in its
body instead, so they no longer take the header's share of a proxy's buffer. That holds for clients that send the marker
(`useAction()` and `useTable()` do). `result.flash` holds the messages either way. A route whose controller only answers
`conflict(…)` is accepted too ([a stale save](#a-stale-save)). A route whose controller renders a page, and an island's route, are
compile errors in `useAction()`:

```text
'notes.index' answers with a page — visit it (<Link>, useForm); an action's controller returns this.json(…), a redirect or conflict(…)
```

## Sending

`submit()` takes what the call sends and what it does on screen:

| Option | Effect |
| --- | --- |
| `params` | The route's parameters. Required when its path has required ones, unless `useAction(name, params)` bound them. |
| `data` | The body, typed by the route's request schema. A route without a schema takes none. |
| `query` | The query of a `GET` route, typed by its query schema. |
| `optimistic` | Patches of the page shown at once. See [optimistic updates](#optimistic-updates). |
| `reload` | What reloads once the call succeeded. See [reloading](#reloading-after-an-action). |
| `confirm` | Asks first. A no sends nothing, and the call ends `cancelled`. |
| `key` | A newer call with the same key cancels the older one, so the last click of a toggle wins. The server may have run the older call already: see [a stale save](#a-stale-save). |
| `onRedirect` | `'visit'` follows the controller's redirect, and the call's flash messages fire once that page is on screen, or on the page that stays when the visit is refused or fails. By default it is only reported. |

Calls run side by side, each with its own patches. A body with a file goes as `multipart/form-data`.

## The result

`submit()` resolves with how the call ended, and never rejects because a request failed:

```tsx
const pin = useAction('notes.pin');
const result = await pin.submit({ params: { note: note.id } });
if (result.ok && result.kind === 'data') console.log(result.data.pinned);
```

| `kind` | `ok` | What happened |
| --- | --- | --- |
| `data` | `true` | The controller answered `this.json(…)`. `data` is that value as JSON made it. |
| `redirect` | `true` | The request was redirected. `redirect` is the URL. |
| `invalid` | `false` | The request schema refused the input. `errors` has the first message per field. A nested or listed field is keyed by its path (`items.0.name`), and a message that belongs to no field by `_`, as [`useForm()`](forms.md#errors-at-nested-and-dynamic-fields) keys them. |
| `conflict` | `false` | The controller answered `conflict(current)`: the save was stale. `current` is that value as JSON made it, `message` says so in the request's language. |
| `exception` | `false` | Offline, or a status such as 403, 404 or 500. `exception` says which; see below. |
| `cancelled` | `false` | `cancel()`, a newer call with the same `key`, a no to `confirm`, or the page was left. |

`exception` is `{ type: 'network', cause }` when the request never got an answer, and `{ type: 'server', status, message }` when the
server answered with a failure. `message` is the `message` of the JSON body of that answer, and `undefined` when the body has none.
Nothing else of the body reaches the page. For `abort(403, 'Not your note')` it is `'Not your note'`; for any other thrown error it is
the status text, such as `Internal Server Error`, because the error's own text is only sent in debug mode. A redirect the server did not
turn has `status` 3xx and no `message`.

```tsx
const result = await pin.submit({ params: { note: note.id } });
if (!result.ok && result.kind === 'exception') {
  setNotice(result.exception.type === 'server' ? (result.exception.message ?? 'The note could not be pinned.') : 'You are offline.');
}
```

A missing record that a user can run into is an expected answer, not a failure: answer `200` with a field such as `outcome` in
`this.json(…)` and branch on `result.data.outcome`, so that the page does not parse an error.

An action ends as `redirect`, although the controller did not run, behind `guest()` for a signed-in user, or behind a
[middleware of your own](middleware.md#redirecting-a-form-away) that redirects.
`authenticate()`, `verified()`, `confirmedPassword()` and the second-factor middleware answer an action with 401, 403 or 423,
which ends as `exception`.

`data` and `redirect` also carry the call's flash messages. `data`, `redirect` and `conflict` exist only when the controller can answer so. The action itself keeps the state of its last call for rendering:

| Member | What it is |
| --- | --- |
| `pending` | A call is under way. |
| `submissions` | This component's calls under way, oldest first. |
| `result` | How the last finished call ended. |
| `data` | The data of the last call that answered with data. |
| `errors`, `hasErrors`, `clearErrors(...fields)` | The validation errors of the last call, keyed by field, path and `_`; `clearErrors('items.0.name')` removes that one key. `errors` has no prototype: ask `Object.hasOwn(errors, field)`. |
| `conflict` | The `current` of the last call's conflict, until the next call ends otherwise. |
| `exception` | Why the last call failed, until the next one. |
| `cancel()` | Aborts this component's calls under way and rolls back their patches. |

An action is never retried by itself. A 401 or 419 means the session is gone, for example after a sign-out in another tab: say so,
and let the user reload. When the answer says that the user signed out, the browser loads the page anew.

### A stale save

A controller that finds the record changed under the user answers with `conflict(current)`, and the action ends `conflict`, with
`current` typed as the controller sends it. See [responses](responses.md#conflict). Its optimistic patches roll back like those of
any failure. A `conflict` carries no flash messages: whatever the session holds stays for the next page. A form sent as a visit
gets the same answer as `form.conflict` ([forms](forms.md#conflicts)).

An autosave sends one save at a time. Each save sends the version that the last save returned. Do not give it a `key`. A newer
call with the same key cancels the older one in the tab only. The server may already have saved the older call, and the version in
its answer never reaches the page. The next save then sends the old version and ends `conflict` against the tab's own save, so the
user reads that someone else saved. On a conflict the action does not retry, and the page compares `current` with the draft the
user typed:

```tsx
const save = useAction('notes.save', { note: note.id });
const version = useRef(note.version);
const next = useRef<string | undefined>(undefined);
const saving = useRef(false);

async function autosave(draft: string) {
  next.current = draft;
  if (saving.current) return;
  saving.current = true;
  while (next.current !== undefined) {
    const body = next.current;
    next.current = undefined;
    const result = await save.submit({ data: { body, version: version.current } });
    if (result.ok && result.kind === 'data') version.current = result.data.version;
    else {
      if (result.kind === 'conflict') setTheirs(result.current);
      break;
    }
  }
  saving.current = false;
}
```

A draft typed while a save is under way waits in `next`. A newer draft replaces it, so only the newest one goes out. Any answer
other than data stops the loop, and the next draft starts it again. After a conflict, that draft still sends the old version and
ends `conflict` again. Once the user has chosen between their draft and `current`, set `version.current` to `current.version`.

## Showing the result after a redirect

Some actions end on a page: archive the selected notes, go back to the list, and say there how many were archived. The controller
redirects, and a flash message of its own key carries the result:

```ts
return this.redirect().route('notes.index').flash('archived', { done: 3, skipped: 1 });
```

Declare the key next to the others in [`interface FlashData`](responses.md#flash-data-and-flash-messages):
`archived: { done: number; skipped: number }`. The page it redirects to listens with `useFlash()`, and the call follows the
redirect with `onRedirect: 'visit'`. Here the list both sends the action and shows its result:

```tsx title="modules/notes/components/ArchiveNotes.tsx"
import { useAction, useFlash } from '@marmeon/react';
import { useState } from 'react';

export function ArchiveNotes({ selected }: { selected: readonly number[] }) {
  const archive = useAction('notes.archive');
  const [result, setResult] = useState<{ done: number; skipped: number }>();
  useFlash('archived', (archived) => setResult(archived));

  return (
    <div>
      <button type="button" onClick={() => void archive.submit({ data: { notes: [...selected] }, onRedirect: 'visit' })}>
        Archive
      </button>
      <p role="status">{result && `${result.done} archived, ${result.skipped} skipped.`}</p>
    </div>
  );
}
```

The visit mounts the page anew, even when it leads back to the same one, so the state of the page before it is gone. The message
fires after that, and the new page keeps it in its own state. Three things to know:

- **`usePage().flash` does not have the message.** The action's answer delivers it, and the page that follows comes without it.
- **Following the redirect yourself loses it.** Without `onRedirect: 'visit'`, the message fires as soon as the call has ended, on
  the page that sent it. When you then call `router.visit(result.redirect)`, a listener in that page has taken the message, and its
  state goes with the page. Only a listener in a [layout that stays](pages.md#layouts-that-stay) still shows it.
- **The message is shown once.** A reload of the page does not bring it back. A result the user has to find again belongs in the
  database.

A test of this sends the action, not only the page: see [testing an action's flash message](testing-pages.md#an-actions-flash-message).

## Optimistic updates

`router.optimistic(patch)` describes how the page looks once the action has worked. The patch is a function of the page's props:

```tsx
const router = useRouter<ListNotesController>();
const pin = useAction('notes.pin');

void pin.submit({
  params: { note: note.id },
  optimistic: router.optimistic((props) => ({
    notes: props.notes.map((other) => (other.id === note.id ? { ...other, pinned: true } : other)),
  })),
  reload: router.reloading({ only: ['notes'] }),
});
```

The page shows the patch at once, over its props. A failed or cancelled call takes its patch out again, and only its own: several
patches on one list compose. The patch is checked against the props of `ListNotesController`, so a prop the page does not have is
a compile error.

A patch never changes what the tab keeps. The props in memory, the history and the browser's storage hold the server's answers
only. The patching code loads with the first `router.optimistic()` or `router.reloading()` of a page, so the first patch shows a
moment later and every later one at once.

## Reloading after an action

`router.reloading(options)` names what the page asks the server for again once the call succeeded. The reload runs in the
background, and the patches go in the same render the server's props land in:

```tsx
reload: router.reloading({ only: ['notes', 'counts'] }),
```

`only` and `except` take prop names, checked against the page. Name every prop the patches touch, so the server's answer replaces
them. Without options, every prop reloads. `islands: ['notes.recent']` reloads the islands of those routes on the page, and without
`only` or `except` it reloads only them.

What a reload brings replaces what the page has, also a list that was merged with "load more": a deleted row is gone, and the list
starts over at its first page. `router.reloading({ only: ['notes'], reset: [] })` merges instead. The [deferred
props](deferred-props.md#merged-props) page explains merged props.

## Ghost rows

`usePendingSubmissions(name)` lists the calls of a route under way, from every component, actions and route forms alike:

```tsx
const adding = usePendingSubmissions('notes.store');

{adding.map((call) => (
  <li key={`adding-${call.id}`} aria-busy="true">{call.input.title}</li>
))}
```

Each call has its `id`, its `input`, typed by the route's schema, its `method` and its `url`. An action's `input` is its `data` as it
was passed (a number field you gave as `'3'` is `'3'`); a route form's `input` holds the form's fields (an empty number field is `''`). A call stays listed until the props it
reloads have landed, so its row never blinks out before the real one is there. Nothing has to be rolled back.

## In a dialog or an island

Inside a [dialog](dialogs.md#inside-a-layer), `useRouter()` belongs to the dialog: `router.optimistic()` patches the dialog's
props, and `router.reloading()` reloads them. Inside an island, `useIsland()` has `optimistic()` and `reloading()` for the
island's props:

```tsx
const island = useIsland<ShowRecentNotesController>();
const archive = useAction('notes.archive');
void archive.submit({ params: { note: id }, optimistic: island.optimistic((props) => ({ notes: props.notes.filter((n) => n.id !== id) })), reload: island.reloading() });
```

## What an action never does

An action writes no history entry and leaves the URL alone. Its answer is never cached, it shows no progress bar, and it fires no
visit events. It cannot run while a page renders on the server: `submit()` there throws.

Other tabs that show the same list do not learn about the change by themselves. A live update after the write reloads the list
there, which the [real time](realtime.md#sending-hints) page shows.
