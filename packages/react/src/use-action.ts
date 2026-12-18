import type { Submission } from '@marmeon/http/client/adapter';
import {
  resolveRoute,
  type ActionError,
  type ActionMethod,
  type ActionOutcome,
  type Confirm,
  type OptimisticUpdate,
  type Reloading,
} from '@marmeon/http/client';
import { actions, errorRecord } from '@marmeon/http/client/adapter';
import type {
  ActionBodyOf,
  ActionConflictOf,
  ActionConflicts,
  ActionDataOf,
  ActionRedirects,
  BrowserParamsOf,
  BrowserRouteNameInput,
  CheckActionRouteName,
  CheckBrowserRouteName,
  FlashMessage,
  MethodOf,
  Param,
  Query,
  QueryParams,
} from '@marmeon/http/page';
import { useCallback, useContext, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useRouterContext } from './app.tsx';
import { pageUrlOptions, RoutesContext } from './routes.ts';
import type { ActionFields, FieldPath, RouteFormFields } from './use-form.ts';

export type { ActionError } from '@marmeon/http/client';

/** The fields of an action's body (its request schema's input), by name — any string without a schema. */
export type ActionField<N extends string> = [ActionBodyOf<N>] extends [never] ? string : keyof ActionBodyOf<N> & string;

/**
 * What an action's `errors` and `clearErrors` are keyed by: the body's fields, every path into them and `_` — any string without a
 * schema. See `docs/actions.md#the-result`. The paths are typed eight levels deep; `docs/forms.md#errors-at-nested-and-dynamic-fields`
 * shows how to read a deeper one.
 */
export type ActionErrorKey<N extends string> = [ActionBodyOf<N>] extends [never]
  ? string
  : ActionField<N> | FieldPath<ActionBodyOf<N>> | '_';

/**
 * How an action of route `N` ended, typed by its controller: `data` (what JSON made of its `this.json(…)`), `redirect`
 * (reported, not followed), `invalid` (422), `conflict` (its `conflict(current)`: a stale save), `exception` (offline or a
 * failure status — never retried by itself) or `cancelled`. `data` and `redirect` carry its flash messages; `data`, `redirect`
 * and `conflict` exist only when the controller can answer so (a conflict carries no flash messages).
 * See docs/actions.md#the-result.
 */
export type ActionResultOf<N extends string> =
  | ([ActionDataOf<N>] extends [never]
      ? never
      : {
          readonly ok: true;
          readonly kind: 'data';
          readonly status: number;
          readonly data: ActionDataOf<N>;
          readonly flash: readonly FlashMessage[];
        })
  | (ActionRedirects<N> extends true
      ? { readonly ok: true; readonly kind: 'redirect'; readonly redirect: string; readonly flash: readonly FlashMessage[] }
      : never)
  | {
      readonly ok: false;
      readonly kind: 'invalid';
      readonly errors: Partial<Record<ActionErrorKey<N>, string>>;
      readonly message: string | undefined;
    }
  | (ActionConflicts<N> extends true
      ? { readonly ok: false; readonly kind: 'conflict'; readonly current: ActionConflictOf<N>; readonly message: string }
      : never)
  | { readonly ok: false; readonly kind: 'exception'; readonly exception: ActionError }
  | { readonly ok: false; readonly kind: 'cancelled' };

/** Reloads to run once an action succeeded — from `router.reloading(…)` / `useIsland().reloading(…)`. */
export type ActionReload = Reloading | readonly Reloading[];

type DataOption<N extends string> = [ActionBodyOf<N>] extends [never]
  ? { data?: `'${N}' takes no body — its controller has no request schema (or it is a GET: pass \`query\`)` }
  : {} extends ActionBodyOf<N>
    ? { data?: ActionFields<ActionBodyOf<N>> }
    : { data: ActionFields<ActionBodyOf<N>> };

type ParamsOption<N extends string, RequiresParams extends boolean> = RequiresParams extends true
  ? { params: BrowserParamsOf<N> }
  : { params?: BrowserParamsOf<N> };

// No generated entry (a package's own type check): the method is unknown, so any query goes, as `ActionBodyOf` takes any fields.
type QueryOption<N extends string> =
  string extends MethodOf<N>
    ? { query?: QueryParams<N> }
    : MethodOf<N> extends 'get'
      ? { query?: QueryParams<N> }
      : { query?: never };

/** What one call of an action sends, and what it does on screen meanwhile and afterwards. */
export type ActionSubmitOptions<N extends string, RequiresParams extends boolean = false> = DataOption<N> &
  ParamsOption<N, RequiresParams> &
  QueryOption<N> & {
    /**
     * Shown at once, rolled back unless it succeeds — `router.optimistic((props) => …)`, typed against the page (or
     * layer, or island) it patches.
     */
    optimistic?: OptimisticUpdate | readonly OptimisticUpdate[];
    /**
     * Reloaded in the background once it succeeded — `router.reloading({ only: ['profile'] })`, typed against the page. A patch
     * on what reloads goes in the same render the server's props land in; any other patch becomes the state.
     */
    reload?: ActionReload | readonly ActionReload[];
    /**
     * A newer call with the same key cancels this one (the last click of a toggle counts). The server may have run it already, so
     * an autosave sends one save at a time instead (`docs/actions.md#a-stale-save`). Without one, calls run side by side.
     */
    key?: string;
    /** `'visit'`: follow the controller's redirect afterwards. Default: report it (`{ kind: 'redirect' }`). */
    onRedirect?: 'visit';
    /**
     * Ask first: `confirm: t('links.confirm_remove')`, or `{ message, prompt: 'DELETE' }` to type a text. A no sends
     * nothing — the call ends `cancelled`, nothing optimistic shows.
     */
    confirm?: Confirm;
  };

type SubmitArgs<N extends string, RequiresParams extends boolean> =
  {} extends ActionSubmitOptions<N, RequiresParams>
    ? [options?: ActionSubmitOptions<N, RequiresParams>]
    : [options: ActionSubmitOptions<N, RequiresParams>];

/** A call of an action under way, as `usePendingSubmissions` and `action.submissions` list it — a ghost row's data. */
export interface PendingSubmission<N extends string, Input = ActionFields<ActionBodyOf<N>> | RouteFormFields<N>> {
  readonly id: number;
  /** What it sends: an action's data as it was passed, or a route form's fields. */
  readonly input: Input;
  readonly method: ActionMethod;
  readonly url: string;
}

/** What `useAction` gives a component. */
export interface ClientAction<N extends string, RequiresParams extends boolean = false> {
  /**
   * Sends the action — without navigating: no history entry, no page change. Resolves with how it ended (never rejects for a
   * failed request). Calls run side by side; each has its own optimistic patches.
   */
  submit(...args: SubmitArgs<N, RequiresParams>): Promise<ActionResultOf<N>>;
  /** A call is under way. */
  readonly pending: boolean;
  /** This component's calls under way, oldest first — their `input` is the `data` they were passed, so it goes back into `submit()`. */
  readonly submissions: readonly PendingSubmission<N, ActionFields<ActionBodyOf<N>>>[];
  /** How the last call that finished ended. */
  readonly result: ActionResultOf<N> | undefined;
  /** The data of the last call that succeeded with data. */
  readonly data: ([ActionDataOf<N>] extends [never] ? never : ActionDataOf<N>) | undefined;
  /** The first message per field or path (`items.0.name`, `_`) of the last call's validation errors (422). */
  readonly errors: Partial<Record<ActionErrorKey<N>, string>>;
  readonly hasErrors: boolean;
  /** Why the last call failed — offline, or the server's status (401/419: signed out). Cleared by the next call. */
  readonly exception: ActionError | undefined;
  /** The `current` of the last call's conflict (`conflict(current)`: someone saved first) — compare it with the local draft. Gone once the next call ends otherwise; also `undefined` for a conflict that has no `current`, so ask `result?.kind === 'conflict'`. */
  readonly conflict: ActionConflictOf<N> | undefined;
  clearErrors(...fields: ActionErrorKey<N>[]): void;
  /** Aborts this component's calls under way: each ends `cancelled`, its patches rolled back. */
  cancel(): void;
}

function firstMessages(errors: Readonly<Record<string, readonly string[]>>): Record<string, string> {
  return errorRecord(
    Object.entries(errors).flatMap(([field, messages]) =>
      typeof messages[0] === 'string' ? [[field, messages[0]] as const] : [],
    ),
  );
}

function flatten<T>(value: T | readonly T[] | readonly (T | readonly T[])[] | undefined): T[] {
  if (value === undefined) return [];

  return (Array.isArray(value) ? (value as unknown[]) : [value]).flat() as T[];
}

/**
 * A non-navigating request to a named route, typed by the route: the body
 * by its controller's request schema, the result by what its controller returns. An ordinary request of its route: middleware,
 * CSRF, authorization and validation run as for a form. It never touches the history; its answer is never cached; a redirect
 * is reported, not followed. See docs/actions.md#sending.
 */
export function useAction<const N extends BrowserRouteNameInput>(
  name: CheckActionRouteName<N>,
): ClientAction<N, {} extends BrowserParamsOf<N> ? false : true>;
export function useAction<const N extends BrowserRouteNameInput>(
  name: CheckActionRouteName<N>,
  params: BrowserParamsOf<N>,
): ClientAction<N, false>;
export function useAction(name: string, params?: Readonly<Record<string, Param>>): ClientAction<string, boolean> {
  const router = useRouterContext();
  const manifest = useContext(RoutesContext);
  const [calls, setCalls] = useState<readonly PendingSubmission<string>[]>([]);
  const [result, setResult] = useState<ActionResultOf<string> | undefined>(undefined);
  const [data, setData] = useState<unknown>(undefined);
  const [errors, setErrors] = useState<Record<string, string>>(errorRecord);
  const controller = useRef(new AbortController());
  const boundParams = useRef(params);

  boundParams.current = params;
  const nextCall = useRef(0);

  const submit = useCallback(
    async (
      options: Partial<ActionSubmitOptions<string>> & { params?: Readonly<Record<string, Param>>; query?: Query } = {},
    ): Promise<ActionResultOf<string>> => {
      const navigator = router.navigator();

      if (!navigator) {
        throw new Error(
          process.env.NODE_ENV === 'development' || process.env.NODE_ENV === 'test'
            ? `[marmeon:R7] useAction('${name}'): actions run in the browser, not while rendering on the server.`
            : `[marmeon:R7] ${name}`,
        );
      }

      const target = resolveRoute(manifest, name, {
        params: { ...boundParams.current, ...options.params },
        query: options.query,
        ...pageUrlOptions(router.page),
      });
      const method = target.method.split(',')[0]!.toLowerCase() as ActionMethod;
      const body = options.data as Record<string, unknown> | undefined;
      const id = ++nextCall.current;
      const pending: PendingSubmission<string> = {
        id,
        input: (body ?? {}) as PendingSubmission<string>['input'],
        method,
        url: target.url,
      };

      setCalls((current) => [...current, pending]);
      setErrors(errorRecord());
      let outcome: ActionOutcome;

      try {
        // The feature attaches on first use: an app without actions carries none of it.
        outcome = await navigator.use(actions).run(target.url, {
          method,
          ...(method === 'get' ? {} : { data: body ?? {} }),
          name,
          ...(options.key !== undefined ? { key: `${name}#${options.key}` } : {}),
          signal: controller.current.signal,
          ...(options.optimistic ? { optimistic: options.optimistic } : {}),
          reload: flatten<Reloading>(options.reload as ActionReload | readonly ActionReload[] | undefined),
          ...(options.onRedirect ? { onRedirect: options.onRedirect } : {}),
          ...(options.confirm !== undefined ? { confirm: options.confirm } : {}),
        });
      } finally {
        setCalls((current) => current.filter((call) => call !== pending));
      }

      const typed: ActionResultOf<string> =
        outcome.kind === 'invalid'
          ? { ok: false, kind: 'invalid', errors: firstMessages(outcome.errors), message: outcome.message }
          : outcome;

      setResult(typed);
      if (typed.kind === 'invalid') setErrors(typed.errors as Record<string, string>);
      if (typed.kind === 'data') setData(typed.data);

      return typed;
    },
    [router, manifest, name],
  );

  const cancel = useCallback(() => {
    controller.current.abort();
    controller.current = new AbortController();
  }, []);
  const clearErrors = useCallback(
    (...fields: string[]) =>
      setErrors((current) =>
        errorRecord(fields.length === 0 ? [] : Object.entries(current).filter(([field]) => !fields.includes(field))),
      ),
    [],
  );

  return useMemo(
    () => ({
      submit: submit as ClientAction<string, boolean>['submit'],
      pending: calls.length > 0,
      submissions: calls,
      result,
      data: data as never,
      errors,
      hasErrors: Object.keys(errors).length > 0,
      exception: result?.kind === 'exception' ? result.exception : undefined,
      conflict: result?.kind === 'conflict' ? (result.current as never) : undefined,
      clearErrors,
      cancel,
    }),
    [submit, calls, result, data, errors, clearErrors, cancel],
  );
}

const NO_SUBMISSIONS: readonly Submission[] = [];
const noSubscription = () => () => {};

/**
 * The calls under way to route `N` — of every component, actions and route forms (`useForm(name, …)`) alike, oldest first:
 * ghost rows derived from what is being sent, with nothing to roll back. A call is listed until
 * the props it reloads have landed, so its row never blinks out before the real one is there.
 *
 * ```tsx
 * const adding = usePendingSubmissions('user-profile.links.store');
 * {adding.map((call) => <li key={call.id} aria-busy="true">{call.input.label}</li>)}
 * ```
 */
export function usePendingSubmissions<const N extends BrowserRouteNameInput>(
  name: CheckBrowserRouteName<N>,
): readonly PendingSubmission<N>[] {
  // Attached while rendering: a route form's visit is listed from then on — the component showing its ghost rows is there first.
  const submissions = useRouterContext().navigator()?.use(actions).submissions();
  const all = useSyncExternalStore(
    submissions?.subscribe ?? noSubscription,
    () => submissions?.list ?? NO_SUBMISSIONS,
    () => NO_SUBMISSIONS,
  );

  return useMemo(
    () =>
      all
        .filter((submission) => submission.name === name)
        .map((submission) => ({
          id: submission.id,
          input: submission.input as PendingSubmission<N>['input'],
          method: submission.method,
          url: submission.url,
        })),
    [all, name],
  );
}
