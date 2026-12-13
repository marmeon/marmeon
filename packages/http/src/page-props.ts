import { createHash } from 'node:crypto';
import {
  ONCE_HEADER,
  ONCE_SCOPE_HEADER,
  PARTIAL_COMPONENT_HEADER,
  PARTIAL_DATA_HEADER,
  PARTIAL_EXCEPT_HEADER,
  speaksProtocol,
  type OnceInfo,
  type PageObject,
} from './protocol.ts';
import { mergeOf, propKind, resolveProp, type OnceProp } from './props.ts';
import type { SharedData } from './shared-data.ts';

/** What a partial reload asks for: the props named in `only` (if given), minus those in `except`. */
export interface PartialReload {
  readonly only: readonly string[] | undefined;
  readonly except: readonly string[];
}

/**
 * The partial reload a request asks for — only for a client-side visit (`x-marmeon`) whose partial component is
 * the one being rendered. Anything else (a full page load, a visit that ends on another page) gets every prop.
 */
export function partialReloadOf(request: Request, component: string): PartialReload | undefined {
  const { headers } = request;

  if (!speaksProtocol(headers) || headers.get(PARTIAL_COMPONENT_HEADER) !== component) return undefined;
  const only = headers.has(PARTIAL_DATA_HEADER) ? list(headers.get(PARTIAL_DATA_HEADER)) : undefined;
  const except = list(headers.get(PARTIAL_EXCEPT_HEADER));

  return only === undefined && except.length === 0 ? undefined : { only, except };
}

function list(header: string | null): string[] {
  return (header ?? '')
    .split(',')
    .map((key) => key.trim())
    .filter(Boolean);
}

/** The part of the page object the props make up. */
export type ResolvedPage = Pick<
  PageObject,
  'props' | 'deferredProps' | 'mergeProps' | 'deepMergeProps' | 'matchPropsOn' | 'onceProps'
>;

/** How a page's once props are resolved: for which view, and which of them the browser holds. */
export interface OnceContext {
  /** The view — the default key of a page's own once prop is `<view>:<prop>`. */
  readonly component: string;
  /** The keys the browser holds under the current scope (see {@link heldOnceProps}) — not computed again. */
  readonly held: ReadonlySet<string>;
  /** Now, by the server's clock (for the expiry of a once prop). Default `Date.now()`. */
  readonly now?: number;
}

/**
 * The scope once props are sent under (`PageObject.onceScope`): who the page is for (the session's `PageSession.scope`, none for
 * a guest) and in which language. An opaque hash of both — the page object and the browser's memory never hold the session's
 * scope itself — so a switch of language, like a switch of user, sends the props again.
 */
export function onceScopeOf(sessionScope: string | undefined, locale: string | undefined): string {
  return createHash('sha256')
    .update(`${sessionScope ?? ''}\0${locale ?? ''}`)
    .digest()
    .subarray(0, 16)
    .toString('base64url');
}

/**
 * The once props the browser of `request` holds — only when it names the scope they were sent under and that is the
 * request's scope now (`current`, see {@link onceScopeOf}). A browser that kept them for someone else — another
 * tab signed in as another user, the cookie changed under this tab, another language — holds nothing as far as the server is concerned.
 */
export function heldOnceProps(request: Request, current: string): ReadonlySet<string> {
  const { headers } = request;

  if (!speaksProtocol(headers)) return new Set();
  if ((headers.get(ONCE_SCOPE_HEADER) ?? undefined) !== current) return new Set();

  return new Set(list(headers.get(ONCE_HEADER)));
}

/** The key the browser keeps a once prop under: its own, the shared prop's name, or `<view>:<prop>`. */
function onceKey(prop: OnceProp<unknown>, name: string, shared: boolean, component: string): string {
  return prop.key ?? (shared ? name : `${component}:${name}`);
}

/** The shared prop the session fills with the conflict of a form that was sent back. */
const CONFLICT_PROP = '_conflict';
/** The shared prop the session fills with the name of the form the errors were sent back from. */
const FORM_PROP = '_form';
/** The shared prop the session fills with the input a form was sent back with. */
const OLD_PROP = '_old';

/**
 * A page's own props without the framework's `_conflict`, `_form` and `_old`: the shared one alone is the conflict a form shows, the
 * name of the form the errors go to and the input a form refills from, so a page's own prop of that name — typed away with `as`, a wide record or `undefined` — is dropped before
 * the props are resolved, and can neither shadow it nor fake one. For a page (and a layer) only: an island has no forms to show it to.
 */
export function pageOwnProps(props: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>> {
  const { [CONFLICT_PROP]: _conflict, [FORM_PROP]: _form, [OLD_PROP]: _old, ...own } = props;

  return own;
}

/**
 * Resolves what a response sends of a page's props — the controller's and the shared ones (the controller's win).
 * Only what is sent is computed (lazy shared props, functions, `optional`, `defer`):
 * - a full response: everything except `optional` and `defer` props; the deferred ones are listed by group.
 * - a partial reload: the props named in `only` (else all but `optional`/`defer`), minus `except`, plus `always`.
 *
 * It only ever *filters* what the controller returned: a prop the controller left out (say, for someone not
 * allowed to see it) cannot be asked for.
 */
export async function resolvePageProps(
  props: Readonly<Record<string, unknown>>,
  shared: SharedData | undefined,
  partial: PartialReload | undefined,
  once?: OnceContext,
): Promise<ResolvedPage> {
  const all = new Map<string, unknown>(shared?.entries() ?? []);

  for (const [key, value] of Object.entries(props)) all.set(key, value);

  const send: string[] = [];
  const deferredProps: Record<string, string[]> = {};
  const mergeProps: string[] = [];
  const deepMergeProps: string[] = [];
  const matchPropsOn: string[] = [];
  const onceProps: Record<string, OnceInfo> = {};

  for (const [key, value] of all) {
    const kind = propKind(value);

    if (!included(key, kind, partial)) {
      // Deferred props are announced on full responses — a partial reload is the browser loading them.
      if (kind === 'defer' && partial === undefined) (deferredProps[(value as { group: string }).group] ??= []).push(key);
      continue;
    }

    if (kind === 'once' && once) {
      // A once prop: announced with its key — and not computed while the browser holds it, unless asked for by name.
      const prop = value as OnceProp<unknown>;
      const info: OnceInfo = {
        key: onceKey(prop, key, !Object.hasOwn(props, key), once.component),
        ...(prop.expiresInMs !== undefined ? { expiresAt: (once.now ?? Date.now()) + prop.expiresInMs } : {}),
      };

      onceProps[key] = info;
      if (once.held.has(info.key) && !partial?.only?.includes(key)) continue;
    }

    send.push(key);
    // `merge()`/`deepMerge()` — and `defer(…).merge()`, once it is sent.
    const merging = mergeOf(value);

    if (merging) {
      (merging.strategy === 'merge' ? mergeProps : deepMergeProps).push(key);
      for (const match of merging.match) matchPropsOn.push(`${key}.${match}`);
    }
  }

  const fromShared = send.filter((key) => !Object.hasOwn(props, key));
  // Every prop settles before the first failure (shared first, then the page's own in order) is thrown: a failing page leaves no prop running behind it.
  const [sharedSettled, ...ownSettled] = await Promise.allSettled([
    shared && fromShared.length > 0 ? shared.resolve(fromShared) : {},
    ...send.filter((key) => Object.hasOwn(props, key)).map(async (key) => [key, await resolveProp(props[key])] as const),
  ]);
  const failed = [sharedSettled, ...ownSettled].find((result) => result.status === 'rejected');

  if (failed) throw failed.reason;
  const sharedValues = (sharedSettled as PromiseFulfilledResult<Record<string, unknown>>).value;
  const own = ownSettled.map((result) => (result as PromiseFulfilledResult<readonly [string, unknown]>).value);
  // In the order the props were given — shared first.
  const values: Record<string, unknown> = { ...sharedValues, ...Object.fromEntries(own) };
  const resolved: Record<string, unknown> = {};

  for (const key of send) resolved[key] = values[key];

  return {
    props: resolved,
    ...(Object.keys(deferredProps).length > 0 ? { deferredProps } : {}),
    ...(mergeProps.length > 0 ? { mergeProps } : {}),
    ...(deepMergeProps.length > 0 ? { deepMergeProps } : {}),
    ...(matchPropsOn.length > 0 ? { matchPropsOn } : {}),
    ...(Object.keys(onceProps).length > 0 ? { onceProps } : {}),
  };
}

/** Where a page's props came from — what the devtools show beside each. */
export interface PropOrigins {
  /** Sent props that are shared (`SharedData`), not the controller's own. */
  readonly shared: readonly string[];
  /** `optional()` props the response left out — sent only when a partial reload names them. */
  readonly optional: readonly string[];
}

/** Which of the props `sent` are shared, and which `optional()` props were left out — from the props given, never resolved. */
export function propOrigins(
  props: Readonly<Record<string, unknown>>,
  shared: SharedData | undefined,
  sent: readonly string[],
): PropOrigins {
  const all = new Map<string, unknown>(shared?.entries() ?? []);

  for (const [key, value] of Object.entries(props)) all.set(key, value);

  return {
    shared: sent.filter((key) => !Object.hasOwn(props, key) && all.has(key)),
    optional: [...all].filter(([key, value]) => propKind(value) === 'optional' && !sent.includes(key)).map(([key]) => key),
  };
}

function included(key: string, kind: ReturnType<typeof propKind>, partial: PartialReload | undefined): boolean {
  if (kind === 'always') return true;
  const lazy = kind === 'optional' || kind === 'defer';

  if (!partial) return !lazy;
  if (partial.except.includes(key)) return false;

  // `optional` and `defer` props only by name: an `except` alone never computes them.
  return partial.only ? partial.only.includes(key) : !lazy;
}
