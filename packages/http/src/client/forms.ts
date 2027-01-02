import { buildFields, fieldSegments } from '@marmeon/router/url';
import { FORM_NAME_FIELD, formNameOf } from '../form-name.ts';
import { SUBMIT_HEADER, type PageObject } from '../protocol.ts';
import type { IgnoredGuard } from './features/guard.ts';
import type { VisitOptions } from './navigation.ts';

export { FORM_NAME_FIELD };

/** The header of one submit of a form: a fresh id, which the conflict the server answers with waits for (`useForm`, `<Form>`). */
export function submitHeaders(headers?: Record<string, string>): Record<string, string> {
  return { ...headers, [SUBMIT_HEADER]: crypto.randomUUID() };
}

/**
 * A form's errors by field, without a prototype: a field named `toString` or `constructor` reads as no error, and `__proto__` is
 * a key, not the prototype. What `form.errors` and `action.errors` hand to an app; adapters build theirs the same way, see
 * docs/package-pages.md#writing-a-ui-adapter.
 */
export function errorRecord(entries: Iterable<readonly [string, string | undefined]> = []): Record<string, string> {
  return Object.assign(
    Object.create(null) as Record<string, string>,
    Object.fromEntries([...entries].filter((entry): entry is [string, string] => entry[1] !== undefined)),
  );
}

/**
 * The first validation message per field of a page — the server sends a list per field (the shared `errors` prop,
 * after it redirected back to the form); forms show the first. Empty when the page has none.
 */
export function firstErrors(page: PageObject): Record<string, string> {
  const errors = (page.props as { errors?: unknown }).errors;

  if (typeof errors !== 'object' || errors === null) return errorRecord();

  return errorRecord(
    Object.entries(errors).flatMap(([field, messages]) => {
      const first = Array.isArray(messages) ? messages[0] : messages;

      return typeof first === 'string' ? [[field, first] as const] : [];
    }),
  );
}

/** Whether a value is a form name the framework keeps: 1 to 128 UTF-16 units, no NUL, CR, LF or unpaired surrogate. `<Form formName>` refuses any other. */
export function isFormName(value: unknown): value is string {
  return formNameOf(value) !== undefined;
}

/**
 * Whether the errors of a page were sent back to a form of this name — what a form asks before it starts with them. The page
 * (the shared `_form` prop) names the form the request came from; a form that names itself skips only the errors another form
 * named. A page that names no form (`null`, absent or invalid), and a form without a name or with an invalid one (see `isFormName`),
 * take the errors as before: an error is never hidden for a name that cannot be compared. The name is no access check.
 * See `docs/forms.md#several-forms-on-one-page`.
 */
export function isSentBackTo(page: { readonly props: object }, formName: string | undefined): boolean {
  const pageName = formNameOf((page.props as { _form?: unknown })._form);
  const ownName = formNameOf(formName);

  return pageName === undefined || ownName === undefined || pageName === ownName;
}

/**
 * The input the form that sends to `target` was sent back with (the shared `_old` prop): `{}` unless the page's `_old` names that
 * very submit, its method and path, and the form's name (`formName`, the {@link FORM_NAME_FIELD}) — or none, for a form without
 * one. Unlike {@link isSentBackTo} a form without a name never takes the input of a named one. See docs/package-pages.md#writing-a-ui-adapter.
 */
export function oldInput(
  page: PageObject,
  target: { readonly method: string; readonly url: string; readonly formName?: string | undefined },
): Readonly<Record<string, unknown>> {
  const old = (page.props as { _old?: unknown })._old;

  if (typeof old !== 'object' || old === null || Array.isArray(old)) return {};
  const { action, form, input } = old as { action?: unknown; form?: unknown; input?: unknown };
  const path = new URL(target.url, 'http://local.invalid').pathname;

  if (action !== `${target.method.toUpperCase()} ${path}`) return {};
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return {};

  // Forms that send to the same submit tell themselves apart by their name: the input of one never refills another.
  return formNameOf(form) === formNameOf(target.formName) ? (input as Record<string, unknown>) : {};
}

/**
 * A field of that input by its bracket name (`links[0][url]`, own keys only): a text, a list of texts for a list name
 * (`abilities[]`), `undefined` for anything else. See docs/package-pages.md#writing-a-ui-adapter.
 */
export function oldValue(input: Readonly<Record<string, unknown>>, name: string): string | readonly string[] | undefined {
  // The segments as `formObject` splits them: a key in brackets may hold a dot (`meta[a.b]`).
  const path = fieldSegments(name);
  // The `[]` of a list name stands for all its items. A literal name may end in `[]` too.
  const list = path.length > 1 && path.at(-1) === '';

  if (list) path.pop();
  let value: unknown = input;

  for (const segment of path) {
    if (typeof value !== 'object' || value === null || !Object.hasOwn(value, segment)) return undefined;
    value = (value as Record<string, unknown>)[segment];
  }

  const text = (item: unknown) =>
    typeof item === 'string' ? item : typeof item === 'number' || typeof item === 'boolean' ? String(item) : undefined;

  if (!list) return text(value);
  const items = Array.isArray(value) ? value : [value];
  const texts = items.map(text);

  return texts.every((item) => item !== undefined) ? texts : undefined;
}

/**
 * The conflict a form was sent back with (the shared `_conflict` prop, after `conflict(current)` of its controller answered a
 * page request): `{ message, current }`, `current` undefined when the server left it out (over 64 KiB). Undefined when the page has
 * none — `null` (what the server shares when there is none), or anything that is not an object with a text `message` counts as none.
 */
export function conflictOf(page: PageObject): { readonly message: string; readonly current: unknown } | undefined {
  const conflict = (page.props as { _conflict?: unknown })._conflict;

  if (typeof conflict !== 'object' || conflict === null || Array.isArray(conflict)) return undefined;
  const { message } = conflict as { message?: unknown };

  if (typeof message !== 'string') return undefined;

  return { message, current: Object.hasOwn(conflict, 'current') ? (conflict as { current: unknown }).current : undefined };
}

/**
 * What the answer to a submitted form means. `errors` is what the form shows now: the first message per field, none unless `invalid`.
 *
 * @internal The framework's.
 */
export type SubmitAnswer =
  | { readonly kind: 'invalid' | 'saved'; readonly errors: Record<string, string> }
  | {
      readonly kind: 'conflict';
      readonly errors: Record<string, string>;
      readonly conflict: { readonly message: string; readonly current: unknown };
    };

/**
 * Sends a form as a visit, with a submit id of its own (see {@link submitHeaders}), and says what the answer means. Its own `guard`
 * is not asked, and neither are those of `options.ignoreGuards`; the rest still ask. The order is fixed: a page with errors is
 * `invalid`, also beside a conflict; a conflict is never `saved`. Undefined when the visit ended on no page (cancelled, stopped by
 * a guard or a `confirm`, a 5xx, the server's error page for the write, an answer that is no page, or the browser took over), or
 * on a page without errors or a conflict that the visit reported no outcome for (a middleware turned the write away): nothing is
 * known, the form stays as it is.
 *
 * @internal The framework's.
 */
export async function submitForm(
  visit: (url: string, options: VisitOptions) => Promise<PageObject | undefined>,
  url: string,
  options: VisitOptions,
  guard: IgnoredGuard,
): Promise<SubmitAnswer | undefined> {
  const { ignoreGuards } = options;
  let reported = false;
  const noted =
    <A extends unknown[]>(callback: ((...args: A) => void) | undefined) =>
    (...args: A): void => {
      reported = true;
      callback?.(...args);
    };
  const page = await visit(url, {
    ...options,
    onSuccess: noted(options.onSuccess),
    onError: noted(options.onError),
    headers: submitHeaders(options.headers),
    ignoreGuards: ignoreGuards === true ? true : [...(ignoreGuards ?? []), guard],
  });

  if (!page) return undefined;
  const errors = firstErrors(page);

  if (Object.keys(errors).length > 0) return { kind: 'invalid', errors };
  const conflict = conflictOf(page);

  if (conflict) return { kind: 'conflict', errors, conflict };

  return reported ? { kind: 'saved', errors } : undefined;
}

/**
 * The fields of a form that differ from where it started — as paths: `name`, `address.city`, `links.0.url`. Leaves of
 * objects and arrays are compared one by one; an array that changed its length is dirty as a whole (and so are the items
 * that differ). Values compare as JSON would send them (a `Date` by its string); a `File` by identity.
 */
export function dirtyPaths(initial: unknown, current: unknown, prefix = ''): string[] {
  if (Object.is(initial, current)) return [];
  const plain = (value: unknown) =>
    typeof value === 'object' && value !== null && !(value instanceof Blob) && !(value instanceof Date);

  if (!plain(initial) || !plain(current) || Array.isArray(initial) !== Array.isArray(current)) {
    return comparable(initial) === comparable(current) ? [] : [prefix];
  }

  const paths: string[] = [];

  if (Array.isArray(initial) && Array.isArray(current) && initial.length !== current.length) paths.push(prefix);
  const before = initial as Record<string, unknown>;
  const after = current as Record<string, unknown>;

  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    paths.push(...dirtyPaths(before[key], after[key], prefix === '' ? key : `${prefix}.${key}`));
  }

  return paths.filter((path) => path !== '' || prefix !== '');
}

/** Whether `path` (or anything under it) is among `dirty` — no path: anything at all. */
export function isDirtyPath(dirty: readonly string[], path?: string): boolean {
  if (path === undefined || path === '') return dirty.length > 0;

  return dirty.some((candidate) => candidate === path || candidate.startsWith(`${path}.`));
}

function comparable(value: unknown): unknown {
  if (value instanceof Blob) return value;

  return value === undefined ? undefined : JSON.stringify(value);
}

// -- Uncontrolled forms (`<Form>`): what a native form element holds ----------------------------------------------

/** The fields `<Form>` adds for browsers without JavaScript — never sent by a client-side submit (the header carries them). */
export const FORM_TOKEN_FIELD = '_token';
export const FORM_METHOD_FIELD = '_method';

/** The hidden field an app sets to the page a refused form returns to (`BACK_FIELD` in `redirect.ts`, which the client may not import). A JavaScript submit still sends it. */
const FORM_BACK_FIELD = '_back';

/** The fields a form renders for the server's bookkeeping, not for its user: never part of its entries, so never dirty, remembered or restored. */
const BOOKKEEPING_FIELDS: readonly string[] = [FORM_TOKEN_FIELD, FORM_METHOD_FIELD, FORM_NAME_FIELD, FORM_BACK_FIELD];

/** Entries of a form, in document order: `[name, value]` — strings, or files. */
export type FormEntries = readonly (readonly [string, FormDataEntryValue])[];

/**
 * A form field's name as a path into its data: `links[0][url]` → `links.0.url`, `abilities[]` → `abilities` (errors are keyed so).
 * A name that is not well-formed (`a[b]c`) stays as it is.
 */
export function fieldPath(name: string): string {
  const path = fieldSegments(name);

  while (path.length > 1 && path.at(-1) === '') path.pop();

  return path.join('.');
}

/**
 * A form's entries as the data the server builds from them (bracket notation, the router's own reading): `user[name]` →
 * `{ user: { name } }`, `tags[]` → a list, `links[0][url]` → a list of objects. Later entries win, an empty file field is left
 * out, `__proto__` never becomes a key, and the data is always an object. Sent as JSON, two things differ from a submit without
 * JavaScript: line breaks stay as the field holds them, where a native form writes CRLF, and the limit is the 256 levels of a JSON
 * body, where the router refuses a name of more than 20 groups in a form body.
 */
export function formObject(entries: Iterable<readonly [string, FormDataEntryValue]>): Record<string, unknown> {
  return buildFields(entries);
}

/** The parts of a form control `<Form>` reads (a DOM element). */
interface Control {
  readonly name: string;
  readonly type: string;
  readonly disabled?: boolean;
  value: string;
  defaultValue?: string;
  checked?: boolean;
  defaultChecked?: boolean;
  readonly options?: ArrayLike<{
    value: string;
    selected: boolean;
    defaultSelected: boolean;
    readonly disabled?: boolean;
    /** An `<optgroup>` disables its options. */
    readonly parentElement?: { readonly disabled?: boolean } | null;
  }>;
  readonly multiple?: boolean;
}

/** The named, enabled controls of a form — those whose values a submit would send. */
function controlsOf(form: { readonly elements: ArrayLike<unknown> }): Control[] {
  return Array.from(form.elements as ArrayLike<Control>).filter(
    (control) =>
      typeof control.name === 'string' &&
      control.name !== '' &&
      !control.disabled &&
      !['submit', 'button', 'reset', 'image', 'fieldset', 'output', 'object'].includes(control.type),
  );
}

/**
 * The entries a form starts with — its controls' defaults (`defaultValue`, `defaultChecked`, the options selected in the
 * markup), as `formEntries` would give them right after a reset: without disabled options, without files and without the bookkeeping fields. What "dirty" compares against.
 */
export function defaultFormEntries(form: { readonly elements: ArrayLike<unknown> }): [string, string][] {
  const entries: [string, string][] = [];

  for (const control of controlsOf(form)) {
    if (control.type === 'file' || BOOKKEEPING_FIELDS.includes(control.name)) continue;
    if (control.type === 'checkbox' || control.type === 'radio') {
      if (control.defaultChecked) entries.push([control.name, control.value || 'on']);
    } else if (control.options && control.type.startsWith('select')) {
      const options = Array.from(control.options);
      const selected = options.filter((option) => option.defaultSelected);
      const enabled = (option: (typeof options)[number]) => !option.disabled && !option.parentElement?.disabled;

      // A single select without a selected option starts on its first enabled one. A disabled option is not submitted.
      for (const option of selected.length > 0 || control.multiple ? selected : options.filter(enabled).slice(0, 1))
        if (enabled(option)) entries.push([control.name, option.value]);
    } else {
      entries.push([control.name, control.defaultValue ?? '']);
    }
  }

  return entries;
}

/** The entries of a form now, without files and without the no-JavaScript fields (`_token`, `_method`, `_form`, `_back`): a remembered name must never be written back over the form's own. */
export function formEntries(form: HTMLFormElement): [string, string][] {
  return [...new FormData(form)].filter(
    (entry): entry is [string, string] => typeof entry[1] === 'string' && !BOOKKEEPING_FIELDS.includes(entry[0]),
  );
}

/** The same entries, in any order? Compare the values of a name one by one where their order counts, such as the texts of `tags[]`. */
export function sameEntries(a: readonly (readonly [string, string])[], b: readonly (readonly [string, string])[]): boolean {
  const key = (entries: readonly (readonly [string, string])[]) =>
    JSON.stringify([...entries].map(([name, value]) => `${name}=${value}`).sort());

  return key(a) === key(b);
}

/**
 * Puts entries back into a form's controls — what was remembered: for each name in `names`, text-like controls get their
 * values in order, checkboxes and radios are checked when their value is there, options selected. Names not in `names` (left
 * out on purpose — sensitive) keep what they show.
 */
export function restoreFormEntries(
  form: { readonly elements: ArrayLike<unknown> },
  entries: readonly (readonly [string, string])[],
  names: readonly string[],
): void {
  const remaining = new Map<string, string[]>();

  for (const [name, value] of entries) remaining.set(name, [...(remaining.get(name) ?? []), value]);
  for (const control of controlsOf(form)) {
    if (!names.includes(control.name) || control.type === 'file') continue;
    const values = remaining.get(control.name) ?? [];

    if (control.type === 'checkbox' || control.type === 'radio') {
      control.checked = values.includes(control.value || 'on');
    } else if (control.options && control.type.startsWith('select')) {
      for (const option of Array.from(control.options)) option.selected = values.includes(option.value);
    } else if (values.length > 0) {
      control.value = values.shift()!;
    }
  }
}

/**
 * What a form control says about itself, apart from its name: `'never'` for a password or a one-time code, `'named'` for a
 * card detail (kept only when the form names the field), `undefined` for anything else.
 */
export function sensitiveControl(control: {
  readonly type: string;
  getAttribute(name: string): string | null;
}): 'never' | 'named' | undefined {
  const autocomplete = control.getAttribute('autocomplete')?.toLowerCase() ?? '';

  // `current-password`, `new-password`, `one-time-code`; the card details are `cc-number`, `cc-csc`, …
  return control.type === 'password' || /one-time-code|-password/.test(autocomplete)
    ? 'never'
    : autocomplete.includes('cc-')
      ? 'named'
      : undefined;
}
