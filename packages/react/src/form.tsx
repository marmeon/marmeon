import {
  defaultFormEntries,
  errorRecord,
  fieldPath,
  firstErrors,
  FORM_METHOD_FIELD,
  FORM_NAME_FIELD,
  FORM_TOKEN_FIELD,
  formEntries,
  formObject,
  isFormName,
  isSentBackTo,
  linkQuery,
  liveValidationOnFirstUse,
  oldInput,
  oldValue,
  restoreFormEntries,
  sameEntries,
  sensitiveControl,
  submitForm,
  type FormLiveValidation,
} from '@marmeon/http/client/adapter';
import {
  isSensitiveRememberField,
  resolveRoute,
  type Confirm,
  type LooksLikePassword,
  type VisitMethod,
  type VisitOptions,
  type VisitProgress,
} from '@marmeon/http/client';
import type {
  ActionConflictOf,
  BrowserParamsOf,
  BrowserRouteNameInput,
  CheckBrowserRouteName,
  MethodOf,
  RouteQueryOf,
  Routes,
} from '@marmeon/http/page';
import {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type FormEvent,
  type FormHTMLAttributes,
  type ReactNode,
} from 'react';
import { useRouterContext } from './app.tsx';
import { useRememberStore } from './remember.ts';
import { pageUrlOptions, RoutesContext } from './routes.ts';
import { useGuard } from './state.ts';
import type { FormConflict, LiveValidationSetting, PasswordNeverRemembered, RouteFormFields } from './use-form.ts';

type Primitive = string | number | boolean | bigint | null | undefined | Date;

/**
 * The `name` attributes of a form's fields, in bracket notation (what a browser sends and the server parses back): `label`,
 * `user[name]`, `abilities[]` for a list of values, `links[0][url]` for a list of objects. Four levels deep at most.
 */
export type FieldName<F, Depth extends unknown[] = []> = Depth['length'] extends 4
  ? never
  : { [K in keyof F & string]-?: NameOf<K, NonNullable<F[K]>, Depth> }[keyof F & string];

type NameOf<P extends string, V, Depth extends unknown[]> = V extends Primitive | Blob
  ? P
  : V extends readonly (infer Item)[]
    ? NonNullable<Item> extends Primitive | Blob
      ? `${P}[]`
      : `${P}[${number}]` | Nested<`${P}[${number}]`, NonNullable<Item>, Depth>
    : V extends object
      ? Nested<P, V, Depth>
      : P;

type Nested<P extends string, V, Depth extends unknown[]> = {
  [K in keyof V & string]-?: NameOf<`${P}[${K}]`, NonNullable<V[K]>, [...Depth, 0]>;
}[keyof V & string];

/** A GET form writes the query: its fields are the route's query schema's — never a body. */
type QueryFieldsOf<N extends string> = [RouteQueryOf<N>] extends [never] ? {} : RouteQueryOf<N>;

/** The fields of `<Form route>`: a GET route's query schema, any other route's request schema (none: a button-only form). */
export type FormFieldsOf<N extends string> = [MethodOf<N>] extends ['get']
  ? QueryFieldsOf<N>
  : RouteFormFields<N> extends Record<string, unknown>
    ? string extends keyof RouteFormFields<N>
      ? {}
      : RouteFormFields<N>
    : RouteFormFields<N>;

/**
 * A route `<Form>` may send to: one the browser knows — a GET route only with a query schema (its fields are the query:
 * a form never puts body fields into a URL).
 */
export type CheckFormElementRoute<N extends string> =
  CheckBrowserRouteName<N> extends N
    ? N extends keyof Routes
      ? [MethodOf<N>] extends ['get']
        ? [RouteQueryOf<N>] extends [never]
          ? `'${N}' is a GET route without a query schema — a form's fields would go into its URL; give its controller \`static request = defineRequest({ query })\`, or send it with a <Link>`
          : N
        : N
      : N
    : CheckBrowserRouteName<N>;

/** What the render function of `<Form>` gets — the form's state, typed by its route. */
export interface FormRenderState<F, C = unknown> {
  /** The first message per field (by path: `label`, `links.0.url`) — from the server's answer, or a live validation. */
  readonly errors: Partial<Record<string, string>>;
  readonly hasErrors: boolean;
  /** Its request is under way (`data-pending` on the form). */
  readonly processing: boolean;
  /** How far an upload is (a form with a file), else null. */
  readonly progress: VisitProgress | null;
  /** The last submit succeeded — never after a conflict. */
  readonly wasSuccessful: boolean;
  /** The last submit succeeded less than two seconds ago — for a short "Saved." It also turns `false` when a later submit ends without saving. */
  readonly recentlySuccessful: boolean;
  /**
   * The conflict the last submit ended with — someone else saved first — else undefined. The form is not saved: it stays dirty and
   * keeps what was typed. Cleared by the next submit and by `reset()`. See `docs/forms.md#conflicts`.
   */
  readonly conflict: FormConflict<C> | undefined;
  /** Whether a field differs from where the form started (`data-dirty` on the form) — any field, or the one named. */
  isDirty(name?: FieldName<F>): boolean;
  /**
   * The attributes of a field, its name checked against the route's fields — spread them onto any input, shadcn's
   * `<Input>` too: `<input {...form.field('label')} />` gives `name="label"` and `aria-invalid` while it has an error. (A
   * `name` written out by hand is not checked: the DOM's names are strings.)
   */
  field(name: FieldName<F>): { name: string; 'aria-invalid'?: true };
  /** The first message of a field — `form.error('links[0][url]')` — or `'_'`, the one that belongs to the form. */
  error(name: FieldName<F> | '_'): string | undefined;
  /**
   * What the field held when this form's submit was refused — a text, a list of texts for a list name (`abilities[]`) — else
   * undefined: `defaultValue={form.old('title') ?? note.title}`. Read from the page the form mounted with, so a form sent without
   * JavaScript comes back filled in; a form that sends to another method or path, or has another `formName`, gets undefined. See
   * `docs/forms.md#without-javascript`.
   */
  old<K extends FieldName<F>>(name: K): OldValue<K>;
  /** Whether a live check of the field (or any) is under way (`validate`). */
  validating(name?: FieldName<F>): boolean;
  /** Sends it — what pressing its submit button does. */
  submit(): void;
  /**
   * Back to where it started: the markup's values (the DOM's reset), no errors — not the input it was sent back with. Your state
   * stays as it is: reset a controlled field's state too. See `docs/forms.md#forms-without-state`.
   */
  reset(): void;
  clearErrors(...names: FieldName<F>[]): void;
}

/**
 * What `form.old(name)` reads: a list of texts for a list name (`abilities[]`), else a text. A name typed only as `string` (the
 * fields of a wide record) may be either.
 */
export type OldValue<K extends string> =
  | (string extends K ? string | readonly string[] : K extends `${string}[]` ? readonly string[] : string)
  | undefined;

/** The fields of a form that `remember.include` may name: any but those named like a password, which are never remembered. */
type IncludableName<F> =
  Extract<FieldName<F>, string> extends infer N
    ? N extends string
      ? LooksLikePassword<N> extends true
        ? never
        : N
      : never
    : never;

type ParamsProp<N extends string> =
  {} extends BrowserParamsOf<N> ? { params?: BrowserParamsOf<N> } : { params: BrowserParamsOf<N> };

/**
 * The props of {@link Form}: the `route` it sends to, its `children`, and the options for a confirmation, live
 * validation, the guard, remembered input and the focus after a rejected submit. See docs/forms.md#forms-without-state.
 */
export type FormProps<N extends string> = {
  /** The route it sends to — method and URL from it; a GET route writes its query. */
  route: CheckFormElementRoute<N>;
  children: ReactNode | ((form: FormRenderState<FormFieldsOf<N>, ActionConflictOf<N>>) => ReactNode);
  /** Ask first: `confirm="Revoke the token?"`, or with a title, labels or a text to type. A no sends nothing. */
  confirm?: Confirm;
  /** Live validation: fields checked against the server's schema when they are left (or while typed into). Not for GET. */
  validate?: true | (Omit<LiveValidationSetting<FormFieldsOf<N>>, 'fields'> & { fields?: readonly string[] });
  /** The navigation guard while the form is dirty — `true`, or the question to ask. Its own submit passes. */
  guard?: boolean | string;
  /**
   * Remember the input across Back/Forward: `true` (as `form:<route>`), a key, or `{ key, include }` — in memory only, never
   * password-, token-, secret-, code- or card-like fields, nor password, one-time-code or card controls (`include` lets the non-password ones in, a card control by its name) or files.
   */
  remember?: true | string | { key?: string; include?: readonly (PasswordNeverRemembered | IncludableName<FormFieldsOf<N>>)[] };
  /**
   * The name of this form on a page with several, 1 to 128 UTF-16 units without NUL, line breaks or unpaired surrogates (any other throws a `TypeError`). A form of a write route
   * sends it as `_form` (a hidden field, also in the JavaScript body), and every named form starts without the errors another named
   * form was sent back with. The input of a refused submit refills only the form with the same name, or the one without, among forms
   * that send to the same route and parameters (`form.old()`). A GET form sends nothing: it only skips those errors, and with a name it never refills. See `docs/forms.md#several-forms-on-one-page`.
   */
  formName?: string;
  /**
   * After it succeeded, back to the markup's values (a create form: empty again) — never to the input it was sent back with.
   * That clears what the user typed while the request ran, too: disable the fields while `processing` to prevent it. Your state
   * stays as it is: reset a controlled field's state too. See `docs/forms.md#forms-without-state`.
   */
  resetOnSuccess?: boolean;
  /**
   * After the server rejects a submit, the focus moves to the first field marked `aria-invalid` — the first box of a group.
   * Off by default. See `docs/forms.md#focus-after-a-rejected-submit`.
   */
  focusFirstError?: boolean;
  /** Visit options of the submit — keep the scroll position (the default), replace the history entry, a partial reload. */
  preserveScroll?: boolean;
  preserveState?: boolean;
  replace?: boolean;
  only?: readonly string[];
  reset?: readonly string[];
  /** The save went through — not after a conflict, which is not one, or a write a middleware turned away. */
  onSuccess?: () => void;
  /** The controller answered `conflict(current)`: someone else changed the record first. The form keeps its edits. See `docs/forms.md#conflicts`. */
  onConflict?: (conflict: FormConflict<ActionConflictOf<N>>) => void;
  /** The server rejected the input: the first message per field. */
  onError?: (errors: Record<string, string>) => void;
  onFinish?: () => void;
} & ParamsProp<N> &
  Omit<FormHTMLAttributes<HTMLFormElement>, 'action' | 'method' | 'children' | 'onSubmit' | 'onError'>;

const noSubscription = () => () => {};
/**
 * The sent-back input (a page's `_old`) a form has refilled from. A page shown again from memory (Back, Forward) carries the same
 * object: it refills no form again, as without JavaScript, where Back asks the server, whose record was taken once.
 */
const TAKEN = new WeakSet<object>();
const NOTHING_PENDING: readonly string[] = [];

/**
 * An uncontrolled form for a named route: it reads its fields from the DOM — any input with a `name` — and
 * sends them like `useForm` does. Without JavaScript it is a real `<form>` (`_method`, the CSRF token as `_token`, `formName` as `_form`); only a GET
 * route's form writes its fields into the URL, any other sends them in the body. See docs/forms.md#forms-without-state.
 */
export function Form<const N extends BrowserRouteNameInput>(props: FormProps<N>) {
  const {
    route,
    params,
    children,
    confirm,
    formName,
    validate,
    guard: guardSetting,
    remember: rememberSetting,
    resetOnSuccess = false,
    focusFirstError = false,
    preserveScroll = true,
    preserveState,
    replace,
    only,
    reset: resetProps,
    onSuccess,
    onConflict,
    onError,
    onFinish,
    ...attributes
  } = props as FormProps<string> & { params?: Record<string, string | number> };
  const { visit, page } = useRouterContext();
  const manifest = useContext(RoutesContext);
  const target = resolveRoute(manifest, route as string, { params, ...pageUrlOptions(page) });
  const method = target.method.toLowerCase() as VisitMethod;
  const element = useRef<HTMLFormElement | null>(null);

  if (formName !== undefined && !isFormName(formName))
    throw new TypeError(
      '<Form formName> takes a name of 1 to 128 UTF-16 units, without NUL, line breaks or unpaired surrogates.',
    );
  const [errors, setErrors] = useState<Partial<Record<string, string>>>(() =>
    isSentBackTo(page, formName) ? firstErrors(page) : errorRecord(),
  );
  // The input it was sent back with, as it mounted: a later answer does not move the markup's defaults (what `isDirty` compares).
  // Refilled from it, the form holds input that was not saved: dirty (the guard asks) until a success or `reset()`.
  const sentBack = (page.props as { _old?: unknown })._old;
  const submit = { method, url: target.url, formName };
  const [old, setOld] = useState(() =>
    typeof sentBack === 'object' && sentBack !== null && TAKEN.has(sentBack) ? {} : oldInput(page, submit),
  );
  const [refilled, setRefilled] = useState(() => Object.keys(old).length > 0);

  // This form's input, on screen — refilled at mount, or typed into the form an answer sent back: no later mount refills from it.
  useEffect(() => {
    if (typeof sentBack !== 'object' || sentBack === null) return;
    if (Object.keys(oldInput(page, submit)).length > 0) TAKEN.add(sentBack);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- follows the page's `_old`: the page and the target are read with it
  }, [sentBack]);
  const [processing, setProcessing] = useState(false);
  const [progress, setProgress] = useState<VisitProgress | null>(null);
  // Counted, not a flag: a submit sent again from `onSuccess` is still running when the first one ends.
  const running = useRef(0);
  const progressOf = useRef<object | undefined>(undefined);
  const [wasSuccessful, setWasSuccessful] = useState(false);
  const [recentlySuccessful, setRecentlySuccessful] = useState(false);
  const [conflict, setConflict] = useState<FormConflict | undefined>(undefined);
  const [focusTurn, setFocusTurn] = useState(0);
  const handledTurn = useRef(0);
  const focusedOnSend = useRef<Element | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => () => clearTimeout(timer.current), []);

  // Dirty: the entries now against where the form started — the markup's defaults, or what the last success saved.
  const baseline = useRef<[string, string][] | undefined>(undefined);
  // The elements an input or change event came from since the last submit was sent, each with its name then.
  const edited = useRef(new Map<Element, string>());
  // Set by a success until the commit that ends the request: what it sent (undefined after `resetOnSuccess`) and what the form
  // held before `onSuccess` ran.
  const saved = useRef<{ readonly sent: [string, string][] | undefined; readonly before: [string, string][] } | undefined>(
    undefined,
  );
  // A page can move a list's rows, so that a name shows another row's saved value: in doubt the form asks. An edited control that
  // stands elsewhere than at the last save stays unsaved, as does one whose list (`tags[]`) is in another order. A control new
  // since that save has no place there: it also stays unsaved while it differs from its defaults or stands elsewhere than at its
  // first edit. `touched` holds the controls edited since the save, or since the mount before the first one, with the place and
  // what the control started with at the first edit (later, React has moved the default of a controlled input along); `start` is
  // undefined where that is unknown, and `beside` has the controls that were there then. It outlives a submit, unlike `edited`:
  // a failed one saved nothing.
  const touched = useRef(
    new Map<
      Element,
      { readonly first: Place; readonly start: readonly string[] | undefined; readonly beside: ReadonlyMap<Element, Place> }
    >(),
  );
  // What each `<select>` showed when the form first saw it, for a client render of a controlled one, which marks no option.
  const selects = useRef(new WeakMap<Element, SelectRecord>());
  const savedPlaces = useRef<ReadonlyMap<Element, Place>>(new Map());
  const sentPlaces = useRef<ReadonlyMap<Element, Place>>(new Map());
  const unsavedNames = useCallback((form: HTMLFormElement): string[] => {
    // Control by control, in document order: what an edited one or a `<select>` started with, else the default.
    const markup = Array.from(form.elements).flatMap((control): [string, string][] => {
      const { name, disabled } = control as HTMLInputElement;
      const begun =
        name && !disabled
          ? (touched.current.get(control)?.start ?? recordedStart(selects.current.get(control), control))
          : undefined;

      if (!begun) return defaultFormEntries({ elements: [control] });
      // A page may have re-sorted the options of a multiple select: its values go in the order the options have now.
      const order = control.matches('select') ? Array.from((control as HTMLSelectElement).options, (option) => option.value) : [];

      return begun.toSorted((a, b) => order.indexOf(a) - order.indexOf(b)).map((value) => [name, value]);
    });
    const start = baseline.current ?? markup;
    const now = formEntries(form);
    const moved = new Set<string>();

    if (touched.current.size > 0) {
      const places = placesOf(form);

      for (const [control, { first, start: begun, beside }] of touched.current) {
        const place = places.get(control);

        if (!baseline.current) {
          const name = nameOf(control);

          if (!name) continue;
          // An unknown start asks.
          if (place) {
            if (!begun) moved.add(name);
            continue;
          }

          // Gone: the app's state may hold the edit, in a control mounted anew (one that was there before is no such control). Then
          // what this one added still stands under its name, or what it took away is still missing there.
          if (![...places].some(([other, at]) => at.name === name && !beside.has(other))) continue;
          const shown = shownOf(control);
          const stands = (value: string) => now.some(([n, v]) => n === name && v === value);
          const added = shown.some((value) => !begun?.includes(value) && stands(value));
          const removed =
            begun !== undefined && shown.length < begun.length && begun.some((value) => !shown.includes(value) && !stands(value));

          if (added || removed) moved.add(name);
          continue;
        }

        if (!place) continue;
        const known = savedPlaces.current.get(control);
        const was = known ?? first;

        if (
          (was && (was.name !== place.name || was.turn !== place.turn)) ||
          (!known && !begun) ||
          differs(entriesOf(known ? start : markup, place.name, ''), entriesOf(now, place.name, ''), place.turn)
        )
          moved.add(place.name);
      }
    }

    return [...new Set([...[...start, ...now].map(([name]) => name), ...moved])].filter(
      // Before the first save both lists come from the same controls, so the order counts; after it a page may have moved them.
      (name) => moved.has(name) || differs(entriesOf(start, name), entriesOf(now, name), baseline.current ? 0 : 1),
    );
  }, []);
  const [dirtyNames, setDirtyNames] = useState<readonly string[]>([]);
  const measure = useCallback(() => {
    const form = element.current;

    if (!form) return;
    const names = unsavedNames(form);

    setDirtyNames((current) =>
      current.length === names.length && current.every((name, index) => name === names[index]) ? current : names,
    );
  }, [unsavedNames]);

  const dirty = dirtyNames.length > 0 || refilled;
  const guard = useGuard(
    guardSetting !== undefined && guardSetting !== false && dirty,
    typeof guardSetting === 'string' ? guardSetting : undefined,
  );

  // Remembered input: the entries (never sensitive ones, never files) and the errors, with the history entry.
  const remember = rememberSetting === undefined ? undefined : rememberOf(rememberSetting, route as string);
  const { store, key: rememberKey } = useRememberStore(remember?.key ?? '');

  // A choice made before hydration is the user's, not where the `<select>` started.
  const hydrating = useSyncExternalStore(
    noSubscription,
    () => false,
    () => true,
  );

  const recordSelects = () => {
    for (const control of element.current?.elements ?? []) {
      // An edited one shows the edit, not its start.
      if (!control.matches('select') || touched.current.has(control)) continue;
      const select = control as HTMLSelectElement;
      const record = selects.current.get(select);
      const options = Array.from(select.options);

      // Once code has chosen another option, only a reset takes it anew. Nothing is recorded before there is a choice, such as
      // behind a disabled "Loading" option.
      if ((record && (!record.values || record.moved)) || options.every(isDisabledOption)) continue;
      if (record?.values?.every((value) => options.some((option) => option.value === value))) {
        // Code chose another option: the record stays, and no longer says what a later edit starts from.
        if (String(record.values.toSorted()) !== String(selectedOf(select).toSorted()))
          selects.current.set(select, { ...record, moved: true });
        continue;
      }

      // New, or its options were replaced, such as a placeholder while they load.
      selects.current.set(select, {
        values: hydrating || select.querySelector('option[selected]') ? undefined : selectedOf(select),
      });
    }
  };
  const retakeSelects = () => {
    selects.current = new WeakMap();
    recordSelects();
  };

  // Before remembered input is restored: that is input of the user, not a start.
  useLayoutEffect(recordSelects);

  useLayoutEffect(() => {
    const form = element.current;

    if (!form || !remember || !store?.has(rememberKey)) return;
    const kept = store.get(rememberKey) as KeptEntries;
    // Rows may have moved while another page was shown: one that has another id by now keeps what the page shows. A row
    // without an id field counts as one with an empty id.
    const ids = rowIds(form);
    const keptIds = new Map(kept.ids);
    const otherRows = [...new Set([...keptIds.keys(), ...ids.keys()])].filter(
      (row) => (keptIds.get(row) ?? '') !== (ids.get(row) ?? ''),
    );
    const names = kept.names.filter((name) => !otherRows.some((row) => name.startsWith(row)));
    const otherPaths = otherRows.map(fieldPath);
    const keptErrors = Object.entries(kept.errors).filter(
      ([path]) => !otherPaths.some((row) => path === row || path.startsWith(`${row}.`)),
    );

    // Restored input is an edit: a `<select>` keeps the start it had before.
    const restored = Array.from(form.elements)
      .filter((control) => control.matches('select') && names.includes((control as HTMLSelectElement).name))
      .map((select) => {
        // Edited before this effect ran again (StrictMode, `<Activity>`): it stays edited.
        const edited = touched.current.has(select);

        touch(select);

        return [select, JSON.stringify(shownOf(select)), edited] as const;
      });

    restoreFormEntries(form, kept.entries, names);
    for (const [select, shown, edited] of restored)
      if (!edited && JSON.stringify(shownOf(select)) === shown) touched.current.delete(select);
    setErrors(errorRecord(keptErrors));
    measure();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- runs once, when the form mounts in its entry: `remember` and `measure` are read then, not followed
  }, [store, rememberKey]);
  const neverNames = useRef(new Set<string>());
  // The name each password or one-time code control was noted under, numbers left out.
  const neverControls = useRef(new WeakMap<Element, string>());
  // A control that says what it holds (a password, a one-time code, a card detail) counts, whatever its name; only a card
  // detail can be let in, by name, with `include`. A name stays one it has been: a show-password toggle that turns the field
  // into plain text does not let it in, nor does a page that moves its row to another name. The element stops counting once
  // its name has another shape: React may have put another field into it.
  const noteSensitive = useCallback((form: HTMLFormElement) => {
    const card = new Set<string>();
    const controls = Array.from(form.elements as unknown as ArrayLike<HTMLInputElement>);

    for (const control of controls) {
      const kind = sensitiveControl(control);
      const name = nameOf(control) ?? '';
      const shape = name.replace(/\d+/g, '');

      if (kind === 'never') neverControls.current.set(control, shape);
      else if (kind) card.add(name);
      if (neverControls.current.get(control) === shape) neverNames.current.add(name);
    }

    return { controls, card };
  }, []);
  // The unsaved fields the last write found enabled: the elements, as a page can move a row to another name.
  const written = useRef<readonly Element[]>([]);
  const keep = useCallback(
    (nextErrors: Partial<Record<string, string>>) => {
      const form = element.current;

      if (!form || !remember || !store) return;
      // What the controls say about themselves is noted now, before a toggle can change it; the rest is read when the rules that
      // tell sensitive names are there (the first write waits for their chunk).
      const noted = noteSensitive(form);

      store.set(rememberKey, () => {
        // Looked at again: a field may have come or taken another name while the write waited.
        const { controls, card } = noteSensitive(form);
        const never = neverNames.current;
        const allowed = (name: string) =>
          !never.has(name) &&
          !((noted.card.has(name) || card.has(name)) && !remember.include.includes(fieldPath(name))) &&
          !isSensitiveRememberField(fieldPath(name), remember.include);
        const entries = formEntries(form).filter(([name]) => allowed(name));
        // A disabled field is not in the form's data: its name is left out with its value, or it would be restored empty.
        const enabled = controls.filter((control) => !control.matches(':disabled'));
        const names = [...new Set(enabled.map((control) => control.name).filter((name) => name && allowed(name)))];

        const unsaved = unsavedNames(form).filter(allowed);

        written.current = enabled.filter((control) => unsaved.includes(control.name));

        // Nothing typed and nothing to show: nothing to keep.
        return unsaved.length === 0 && Object.keys(nextErrors).length === 0
          ? undefined
          : ({
              entries,
              names,
              // An id can be as telling as the name it stands under: a row with nothing kept leaves its id out too.
              ids: [...rowIds(form)].filter(([row]) => names.some((name) => name.startsWith(row))),
              errors: nextErrors,
            } satisfies KeptEntries);
      });
    },
    [remember?.key, remember?.include.join(','), store, rememberKey, unsavedNames, noteSensitive],
  );

  // The `keep` that had an entry (another one once the store or the key changes). An input event while an edited field is
  // disabled writes without it, and may drop the entry: it comes back when the field does.
  const hadEntry = useRef<typeof keep | undefined>(undefined);

  // A field that a render of the form brings is noted before a toggle can show it as text, with or without an entry.
  useLayoutEffect(() => {
    if (element.current && remember) noteSensitive(element.current);
    // Before this commit's writes, which may delete the entry.
    if (store?.has(rememberKey)) hadEntry.current = keep;
  });
  // A write on a commit would lose what the entry holds of a field the app has disabled since, for the form's request or for
  // anything else.
  const disablesKept = () =>
    store?.has(rememberKey) === true && written.current.some((control) => control.isConnected && control.matches(':disabled'));
  // Errors that changed are written anyway: the entry would show the old ones. `processing` is a dependency for the end of a
  // request: a first write still waiting when the request disabled the fields kept nothing.
  const writtenErrors = useRef(JSON.stringify(errors));

  useEffect(() => {
    const next = JSON.stringify(errors);

    if (next !== writtenErrors.current || !disablesKept()) keep(errors);
    writtenErrors.current = next;
  }, [keep, errors, processing]);
  // A page can move a list's rows without any input, so an entry follows every commit. None is made where none was: a page
  // that only changes values left nothing to keep.
  useEffect(() => {
    if ((store?.has(rememberKey) || hadEntry.current === keep) && !disablesKept()) keep(errors);
  });

  // Saved: the form starts over at what it shows once the request is over (fields disabled meanwhile are back), values the answer's
  // page, `onSuccess` or `onFinish` set included. A field edited while the request was under way was not sent: it starts at what
  // was sent, unless a callback has changed it since, and live validation counts it as touched again.
  // An edit is what fires `input`/`change`: a control outside the form or a button that adds a row fires neither at the form.
  // `locked`: the next submit settles it, so the fields disabled for this request are still disabled, and start at what was sent.
  const settle = (locked: boolean): boolean => {
    const form = element.current;

    if (!form || !saved.current) return false;
    const { sent, before } = saved.current;
    const now = formEntries(form);
    const controls = Array.from(form.elements);
    // The edited fields that were not sent: the name each has now, and the one it had when edited.
    const late = new Map<string, string>();

    for (const [control, name] of edited.current) {
      // A row the answer's page renamed is the same element; a remounted one is found by its name. Else the field is gone and has
      // nothing left to save: the page removed it, or its own edit did. An unchecked box has no entry, but is still there.
      const found = entriesOf(now, name).length > 0 || controls.some((other) => nameOf(other) === name);
      // Both tests: a control of the form may sit outside its element (a portal), and not every element with a name is a control.
      const here = controls.includes(control) || form.contains(control);
      const current = here ? nameOf(control) : found ? name : null;

      // A field that is still here says more about its name than one that is gone, such as a row that moved into its place.
      if (!here && current && late.has(current)) continue;

      // A row moved since the request went out was sent under the name it had then.
      if (current && [name, current].some((from) => sameEntries(entriesOf(before, from, current), entriesOf(now, current))))
        late.set(current, (here && sentPlaces.current.get(control)?.name) || name);
    }

    const unsent = [...late.keys()];

    for (const name of locked ? controls.filter((control) => control.matches(':disabled')).map(nameOf) : [])
      if (name && !late.has(name) && entriesOf(now, name).length === 0) late.set(name, name);

    const places = placesOf(form);

    // A field that was not sent is saved under its name now with the turn it had when the request went out; one that was not there
    // then, nowhere.
    for (const [control, place] of places) {
      if (!late.has(place.name)) continue;
      const was = sentPlaces.current.get(control);

      if (was) places.set(control, { ...place, turn: was.turn });
      else places.delete(control);
    }

    savedPlaces.current = places;
    for (const control of touched.current.keys()) if (!edited.current.has(control)) touched.current.delete(control);
    // What the selects show once the request is over is where they start from now.
    retakeSelects();

    saved.current = undefined;
    hadEntry.current = undefined;
    baseline.current = sent && [
      ...now.filter(([name]) => !late.has(name)),
      ...[...late].flatMap(([as, from]) => entriesOf(sent, from, as)),
    ];
    // Here and not at the success: a field `onSuccess` emptied would show an error on the saved form.
    if (sent) for (const name of unsent) live?.changed(fieldPath(name));

    return true;
  };

  // What each edited control showed when the fields were last reset, until the commit that follows.
  const resetFrom = useRef<ReadonlyMap<Element, string> | undefined>(undefined);
  const resetFields = () => {
    resetFrom.current = new Map(Array.from(touched.current.keys(), (control) => [control, JSON.stringify(shownOf(control))]));
    element.current?.reset();
  };

  // An edit is over if the control shows something else now, by the reset or by the app resetting its state, or a `<select>`
  // shows its start. Text the state puts back is still unsaved. A control that is gone and showed less than it started with
  // cannot change any more, unless it is a `<select>`: its element mounted anew may still show the edit.
  useLayoutEffect(() => {
    const before = resetFrom.current;

    if (!before) return;
    resetFrom.current = undefined;
    for (const [control, { start }] of touched.current) {
      const shown = shownOf(control);
      const now = JSON.stringify(shown);

      if (
        now !== before.get(control) ||
        now === JSON.stringify(recordedStart(selects.current.get(control), control)) ||
        (!control.isConnected && !control.matches('select') && shown.length < (start?.length ?? 0))
      )
        touched.current.delete(control);
    }

    retakeSelects();
    measure();
  });

  // Set when a submit settled a success: measured once the fields disabled for the request are back.
  const unmeasured = useRef(false);

  // Remembered input is written again: a callback that renders at once (`flushSync`) had it written against the old start.
  useLayoutEffect(() => {
    if (processing || !(settle(false) || unmeasured.current)) return;
    unmeasured.current = false;
    measure();
    keep(errors);
  });

  // An effect: the `aria-invalid` marks of `form.field()` render in the commit after `setErrors`.
  // A turn is used once: an effect that runs again (`<Activity>` shown after it was hidden) must not focus without a rejection.
  useEffect(() => {
    if (focusTurn <= handledTurn.current) return;
    handledTurn.current = focusTurn;
    if (element.current) focusFirstInvalid(element.current, focusedOnSend.current);
  }, [focusTurn]);

  // Live validation: the form's data as the server would parse it, the field left by its path.
  const live = useFormLiveValidation(method, target.url, validate, element, errors, setErrors);

  const send = async (submitter?: HTMLElement | null) => {
    const form = element.current;

    if (!form || processing) return;
    // Sent again before a success was committed (from `onSuccess`): that one is settled first, or this request's fields would count
    // as saved with it.
    if (settle(true)) unmeasured.current = true;
    live?.cancel();
    // Only a submit button that has the focus is the user's place; a script's submit leaves the focus to whoever has it.
    focusedOnSend.current =
      submitter && (submitter as HTMLButtonElement).form === form && form.ownerDocument.activeElement === submitter
        ? submitter
        : null;
    // The button that sent it adds its `name=value` (a form of buttons: the language switcher) — when it is this form's.
    const data = submitter && (submitter as HTMLButtonElement).form === form ? new FormData(form, submitter) : new FormData(form);

    data.delete(FORM_TOKEN_FIELD);
    data.delete(FORM_METHOD_FIELD);
    const entries = [...data];
    let url = target.url;
    let body: VisitOptions['data'];

    if (method === 'get') {
      // A GET form writes the query — its fields, nothing else; defaults of the page on screen left out.
      const query: Record<string, string | string[]> = {};

      for (const [name, value] of entries) {
        if (typeof value !== 'string') continue;
        const current = query[name];

        query[name] = current === undefined ? value : [...(Array.isArray(current) ? current : [current]), value];
      }

      url = resolveRoute(manifest, route as string, {
        params,
        query: linkQuery(page as never, target.url, query),
        ...pageUrlOptions(page),
      }).url;
    } else {
      // Files: multipart (with progress), as the browser would; else the fields as the server parses them.
      body = entries.some(([, value]) => value instanceof Blob) ? data : formObject(entries);
    }

    const sent = formEntries(form);

    edited.current.clear();
    sentPlaces.current = placesOf(form);
    setProcessing(true);
    setWasSuccessful(false);
    setConflict(undefined);
    const turn = {};

    running.current += 1;
    try {
      const visitOptions: VisitOptions = {
        method,
        ...(body !== undefined ? { data: body } : {}),
        preserveScroll,
        ...(preserveState !== undefined ? { preserveState } : {}),
        ...(replace !== undefined ? { replace } : {}),
        ...(only ? { only } : {}),
        ...(resetProps ? { reset: resetProps } : {}),
        ...(confirm !== undefined ? { confirm } : {}),
        name: route as string,
        onProgress: (next) => {
          progressOf.current = turn;
          setProgress(next);
        },
      };
      const answer = await submitForm(visit, url, visitOptions, guard);

      // Only a saved submit may still say so.
      if (answer?.kind !== 'saved') {
        setWasSuccessful(false);
        setRecentlySuccessful(false);
        clearTimeout(timer.current);
      }

      if (!answer) return;
      setErrors(answer.errors);
      if (answer.kind === 'invalid') {
        if (focusFirstError) setFocusTurn((turn) => turn + 1);
        onError?.(answer.errors);

        return;
      }

      if (answer.kind === 'conflict') {
        // Not saved: the form keeps what was typed — no reset, no new baseline, no success.
        setConflict(answer.conflict);
        (onConflict as ((conflict: FormConflict) => void) | undefined)?.(answer.conflict);

        return;
      }

      setRefilled(false);
      if (resetOnSuccess) {
        // The refused input leaves the markup's defaults: the fields the reset cleared follow the page's own values when React commits.
        setOld({});
        resetFields();
      }

      saved.current = { sent: resetOnSuccess ? undefined : sent, before: formEntries(form) };
      // Saved: what was touched before it is not checked again when it is left.
      live?.reset();
      setWasSuccessful(true);
      setRecentlySuccessful(true);
      clearTimeout(timer.current);
      timer.current = setTimeout(() => setRecentlySuccessful(false), 2000);
      onSuccess?.();
    } finally {
      running.current -= 1;
      setProcessing(running.current > 0);
      if (progressOf.current === turn) setProgress(null);
      onFinish?.();
    }
  };

  /** Notes where a control stood and what it started with, at its first edit. */
  const touch = (control: Element) => {
    const form = element.current;

    if (!form || touched.current.has(control)) return;
    const beside = placesOf(form);
    const first = beside.get(control);

    // Not a control of this form: React events bubble out of a portaled dialog too.
    if (!first) return;
    const record = selects.current.get(control);
    // Unknown after code chose another option, and for a `<select>` without a marked option that appeared without a render of
    // the form: its first option is not its start.
    const unknown = record ? record.moved : control.matches('select') && !control.querySelector('option[selected]');

    touched.current.set(control, {
      first,
      beside,
      start: unknown
        ? undefined
        : (recordedStart(record, control) ?? defaultFormEntries({ elements: [control] }).map(([, value]) => value)),
    });
  };

  const edit = (event: FormEvent<HTMLFormElement>) => {
    const control = event.target as Element;
    const name = nameOf(control);

    if (name) {
      if (!edited.current.has(control)) edited.current.set(control, name);
      const form = element.current;
      const pending = saved.current;

      touch(control);

      // Between a success and its commit this is still the user's key, not a callback's change: the snapshot takes it over.
      if (form && pending) {
        const before = pending.before.filter(([n]) => n !== name);

        saved.current = { ...pending, before: [...before, ...formEntries(form).filter(([n]) => n === name)] };
      }
    }

    measure();
    keep(errors);
  };

  const onSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void send((event.nativeEvent as SubmitEvent).submitter);
  };

  const state: FormRenderState<Record<string, unknown>> = {
    errors,
    hasErrors: Object.keys(errors).length > 0,
    processing,
    progress,
    wasSuccessful,
    recentlySuccessful,
    conflict,
    isDirty: (name?: string) =>
      name === undefined ? dirty : dirtyNames.includes(name) || (refilled && oldValue(old, name) !== undefined),
    field: (name: string) => ({ name, ...(Object.hasOwn(errors, fieldPath(name)) ? { 'aria-invalid': true as const } : {}) }),
    error: (name: string) => (Object.hasOwn(errors, fieldPath(name)) ? errors[fieldPath(name)] : undefined),
    old: (name: string) => oldValue(old, name),
    validating: (name?: string) =>
      live
        ? live.pending.some((path) => name === undefined || path === fieldPath(name) || path.startsWith(`${fieldPath(name)}.`))
        : false,
    submit: () => void send(),
    reset: () => {
      // Back to the page's own values, not to the input it was sent back with.
      setOld({});
      setRefilled(false);
      resetFields();
      baseline.current = undefined;
      edited.current.clear();
      setErrors(errorRecord());
      setConflict(undefined);
      live?.reset();
    },
    clearErrors: (...names: string[]) => {
      const paths = names.map(fieldPath);

      setErrors((current) =>
        errorRecord(paths.length === 0 ? [] : Object.entries(current).filter(([path]) => !paths.includes(path))),
      );
    },
  } as unknown as FormRenderState<Record<string, unknown>>;

  // Without JavaScript: a plain form — POST for every write (the method in `_method`), the token in `_token`, the name in `_form`.
  const native = method === 'get' ? 'get' : 'post';

  return (
    <form
      {...attributes}
      ref={element}
      action={target.url}
      method={native}
      onSubmit={onSubmit}
      // Focus comes before a choice: a `<select>` a component added or changed by its own state is noticed here.
      onFocusCapture={(event) => {
        recordSelects();
        attributes.onFocusCapture?.(event);
      }}
      // A click comes before the toggle it triggers: a field a component added by its own state is still a password here.
      onClickCapture={(event) => {
        if (element.current && remember) noteSensitive(element.current);
        attributes.onClickCapture?.(event);
      }}
      // Before the app's handlers, which may render at once and move the field's default.
      onInputCapture={(event) => {
        touch(event.target as Element);
        attributes.onInputCapture?.(event);
      }}
      onInput={(event) => {
        attributes.onInput?.(event);
        edit(event);
        const name = (event.target as { name?: unknown }).name;

        if (typeof name === 'string' && name !== '') live?.changed(fieldPath(name));
      }}
      onChange={(event) => {
        attributes.onChange?.(event);
        edit(event);
      }}
      onBlur={(event) => {
        attributes.onBlur?.(event);
        const name = (event.target as { name?: unknown }).name;

        if (typeof name === 'string' && name !== '') live?.blurred(fieldPath(name));
      }}
      {...(processing ? { 'data-pending': '' } : {})}
      {...(dirty ? { 'data-dirty': '' } : {})}
    >
      {/* `_method` first: the server looks for it at the start of the body only. */}
      {native === 'post' && method !== 'post' && <input type="hidden" name={FORM_METHOD_FIELD} value={method.toUpperCase()} />}
      {native === 'post' && page.csrf !== undefined && <input type="hidden" name={FORM_TOKEN_FIELD} value={page.csrf} />}
      {native === 'post' && formName !== undefined && <input type="hidden" name={FORM_NAME_FIELD} value={formName} />}
      {typeof children === 'function'
        ? (children as (form: FormRenderState<Record<string, unknown>>) => ReactNode)(state)
        : children}
    </form>
  );
}

/** The name of a control: a custom element may carry it as a property or as an attribute only. */
function nameOf(control: Element & { readonly name?: unknown }): string | null {
  return typeof control.name === 'string' && control.name !== '' ? control.name : control.getAttribute('name');
}

/** The values a control shows. */
function shownOf(control: Element): string[] {
  if (control.matches('select'))
    return Array.from((control as HTMLSelectElement).options)
      .filter((option) => option.selected && !isDisabledOption(option))
      .map((option) => option.value);
  const { type, checked, value } = control as HTMLInputElement;

  return (type === 'checkbox' || type === 'radio') && !checked ? [] : [value];
}

/** A disabled option is not submitted. */
function isDisabledOption(option: HTMLOptionElement): boolean {
  return option.disabled || (option.parentElement?.matches('optgroup[disabled]') ?? false);
}

/**
 * What a `<select>` showed when the form first saw it. `values` is undefined where the markup's default holds; `moved` says
 * that code has chosen another option since.
 */
interface SelectRecord {
  readonly values: readonly string[] | undefined;
  readonly moved?: boolean;
}

/** The selected options, disabled ones too: a placeholder is what the `<select>` shows. */
function selectedOf(select: HTMLSelectElement): string[] {
  return Array.from(select.options)
    .filter((option) => option.selected)
    .map((option) => option.value);
}

/** The values a recorded `<select>` started with, as it would have submitted them. */
function recordedStart(record: SelectRecord | undefined, control: Element): string[] | undefined {
  return record?.values?.filter(
    (value) =>
      !Array.from((control as HTMLSelectElement).options).some((option) => option.value === value && isDisabledOption(option)),
  );
}

/** Where a control stands: its name, and its turn among those of that name (0 where the values tell them apart). */
interface Place {
  readonly name: string;
  readonly turn: number;
}

function placesOf(form: HTMLFormElement): Map<Element, Place> {
  const places = new Map<Element, Place>();
  const turns = new Map<string, number>();

  // `elements` has the controls outside the element; `*` finds the custom elements `elements` leaves out.
  for (const control of new Set<Element>([...Array.from(form.elements), ...form.querySelectorAll('*')])) {
    const name = nameOf(control);

    if (!name) continue;
    const turn = control.matches('[type="checkbox"][value], [type="radio"], select[multiple]') ? 0 : (turns.get(name) ?? 0) + 1;

    if (turn > 0) turns.set(name, turn);
    places.set(control, { name, turn });
  }

  return places;
}

/** The entries of one name, under another name if `as` says so. */
function entriesOf(entries: [string, string][], name: string, as = name): [string, string][] {
  return entries.filter(([n]) => n === name).map(([, value]) => [as, value]);
}

/** Whether the values of one name differ. With a turn they are a list, such as `tags[]`, and their order counts. */
function differs(a: [string, string][], b: [string, string][], turn: number): boolean {
  return turn > 0 ? a.length !== b.length || a.some(([, value], index) => value !== b[index]![1]) : !sameEntries(a, b);
}

/** The id each list row sends in a hidden `id` field, by the row's name (`rows[1]`). */
function rowIds(form: HTMLFormElement): Map<string, string> {
  return new Map(
    Array.from(form.elements as unknown as ArrayLike<HTMLInputElement>)
      .filter(({ type, name }) => type === 'hidden' && /\[\d+\]\[id\]$/.test(name))
      .map(({ name, value }) => [name.slice(0, -'[id]'.length), value]),
  );
}

/** What a remembered `<Form>` keeps: its entries, which names it kept (the others were left out), its row ids, its errors. */
interface KeptEntries {
  readonly entries: [string, string][];
  readonly names: string[];
  readonly ids: [string, string][];
  readonly errors: Partial<Record<string, string>>;
}

function rememberOf(
  setting: NonNullable<FormProps<string>['remember']>,
  route: string,
): { key: string; include: readonly string[] } {
  if (setting === true) return { key: `form:${route}`, include: [] };
  if (typeof setting === 'string') return { key: setting, include: [] };

  return { key: setting.key ?? `form:${route}`, include: ((setting.include ?? []) as readonly string[]).map(fieldPath) };
}

/** The live validation of an uncontrolled form — its data read from the DOM when a check is sent. */
function useFormLiveValidation(
  method: VisitMethod,
  url: string,
  setting: FormProps<string>['validate'],
  element: { readonly current: HTMLFormElement | null },
  errors: Partial<Record<string, string>>,
  setErrors: (update: (current: Partial<Record<string, string>>) => Partial<Record<string, string>>) => void,
): FormLiveValidation | undefined {
  const navigator = useRouterContext().navigator();
  const errorsRef = useRef(errors);

  errorsRef.current = errors;
  const config = setting === true ? {} : setting || undefined;
  const fieldsKey = config?.fields?.join(',');
  const live = useMemo(() => {
    if (!navigator || !config || method === 'get') return undefined;

    return liveValidationOnFirstUse(navigator, url, {
      method,
      data: () => (element.current ? formObject(formEntries(element.current)) : {}),
      hasError: (field) => Object.hasOwn(errorsRef.current, field),
      on: config.on ?? 'blur',
      ...(config.debounceMs === undefined ? {} : { debounceMs: config.debounceMs }),
      ...(config.fields ? { fields: config.fields.map(fieldPath) } : {}),
      onResult: (outcome) =>
        setErrors((current) => {
          const kept = Object.entries(current).filter(
            ([field]) => !outcome.fields.some((name) => field === name || field.startsWith(`${name}.`)),
          );
          const added =
            outcome.kind === 'invalid'
              ? Object.entries(outcome.errors).flatMap(([field, messages]) =>
                  typeof messages[0] === 'string' ? [[field, messages[0]] as const] : [],
                )
              : [];

          return errorRecord([...kept, ...added]);
        }),
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `config` is a new object each render: the memo follows its URL, method, trigger, debounce and field list
  }, [navigator, url, method, config === undefined, config?.on, config?.debounceMs, fieldsKey]);

  useEffect(() => () => live?.cancel(), [live]);
  useSyncExternalStore(
    live?.subscribe ?? noSubscription,
    () => live?.pending ?? NOTHING_PENDING,
    () => NOTHING_PENDING,
  );

  return live;
}

const FOCUSABLE = 'input, select, textarea, button, a[href], [tabindex], [contenteditable=""], [contenteditable="true"]';

/**
 * Focuses the first control marked `aria-invalid="true"`; a marked group (a fieldset) hands over to its first control that takes
 * the focus. It does nothing when the user has moved the focus outside the form since the submit (a submit button outside the
 * form, `sentFrom`, keeps it and does not count as moved).
 */
function focusFirstInvalid(form: HTMLFormElement, sentFrom: Element | null): void {
  const doc = form.ownerDocument;
  const active = doc.activeElement;

  if (active !== null && active !== doc.body && active !== sentFrom && !form.contains(active) && !active.contains(form)) return;

  for (const marked of form.querySelectorAll<HTMLElement>('[aria-invalid="true"]')) {
    const inside = marked.querySelectorAll<HTMLElement>(FOCUSABLE);

    for (const target of marked.matches(FOCUSABLE) ? [marked, ...inside] : inside) {
      if ((target as HTMLInputElement).disabled === true) continue;
      if (target instanceof HTMLInputElement && target.type === 'hidden') continue;
      target.focus();
      if (doc.activeElement === target) return;
    }
  }
}
