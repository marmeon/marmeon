import type { FeatureHandle } from '@marmeon/http/client';
import {
  loadInstant,
  loadPageMessages,
  readAppOrigin,
  markBusy,
  Navigator,
  laterTarget,
  loadOptimistic,
  pageLocale,
  prefetchWith,
  RegionOwner,
  TitleRegistry,
  type Feature,
  type Layer,
  type LayerStack as LayersFeature,
  type PatchTarget,
  type NavigatorWindow,
  type RegionOwner as RegionOwnerType,
} from '@marmeon/http/client/adapter';
import type {
  ConfirmAnswer,
  ConfirmRequest,
  OptimisticUpdate,
  PrefetchOptions,
  Reloading,
  ProgressIndicator,
  TitleTemplate,
  ViewTransitionOption,
  VisitError,
  VisitEvent,
  VisitEvents,
  VisitOptions,
} from '@marmeon/http/client';
import type {
  BrowserRouteNameInput,
  CheckIslandRouteName,
  PageInfo,
  PageProps,
  RouteManifest,
  SharedProps,
} from '@marmeon/http/page';
import { matchesRoute, pageInfo, type ConfirmHandler } from '@marmeon/http/client/adapter';
import type { PageObject } from '@marmeon/http/protocol';
import type { Catalog, MessageLoader } from '@marmeon/i18n/messages';
import {
  addTransitionType,
  createContext,
  startTransition,
  Suspense,
  use,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentType,
  type ReactNode,
} from 'react';
import { ErrorBoundary, LayoutError, RenderErrorFallback, Rethrow, VisitFailure } from './fallbacks.tsx';
import { ConfirmHost, type ConfirmComponent, type PendingQuestion } from './confirm.tsx';
import { defaultTitle, HeadContext, sweepServerTags, type HeadCollector } from './head.tsx';
import { absoluteResolver, HeadRegistry, languagesOf } from './head-fields.ts';
import { I18nContext } from './i18n.tsx';
import type { LayerEntry, LayerFrame } from './layer.tsx';
import { loadView } from './views.ts';
import { layoutsOf, viewName, type DefaultLayout, type PageComponent, type ResolvePage } from './pages.ts';
import { RoutesContext } from './routes.ts';
import { SsrContext, StreamedDeferred, type SsrResolvers } from './streamed.tsx';

// The visit types of the client core, under the names React apps already import them by.
export type {
  PrefetchOptions,
  ProgressOptions,
  Visit,
  VisitCallbacks,
  VisitError,
  VisitEvent,
  VisitEvents,
  VisitMethod,
  VisitOptions,
  VisitProgress,
} from '@marmeon/http/client';

/** The props of page `T`: a controller (`PageProps<T>`) or the props themselves. */
type PropsOf<T> = T extends { handle: (...args: never[]) => unknown } ? PageProps<T> : T;

/**
 * The name of a prop of page `T` (a controller or its props) — any string when `T` is not given. What a partial
 * reload asks for (`only`, `except`) and what `<Deferred data>` waits for.
 */
export type PropName<T> = unknown extends T ? string : keyof PropsOf<T> & string;

/** A partial reload's options, typed against the props of page `T`. */
export interface PartialReloadOptions<T = unknown> {
  /** Only these props — the server computes and sends nothing else (and `always()` props). */
  only?: readonly PropName<T>[];
  /** Every prop but these. */
  except?: readonly PropName<T>[];
  /** Replace these instead of merging them (`merge()` props). */
  reset?: readonly PropName<T>[];
}

/** The props a patch of page `T` sees — any props when `T` is not given. */
export type PatchedProps<T> = unknown extends T ? Readonly<Record<string, unknown>> : PropsOf<T>;

/**
 * What a patch `(props) => R` of page props `P` must be: the props it changes, from the props shown (the server's, with
 * the patches under way before it), each of its type — a prop the page does not have is named (`'profle' is not a prop of this
 * page`), a value of the wrong type is the usual error, down to the field. It runs again whenever those change: no side effects.
 */
export type CheckedPatch<R, P> = (props: P) => {
  readonly [K in keyof R]: K extends keyof P ? P[K] : `'${K & string}' is not a prop of this page`;
};

/**
 * What an action reloads once it succeeded — some props of the page (`only`), all but some (`except`), its islands of a
 * route (`islands`): `router.reloading({ only: ['profile'] })`. Neither props nor islands: the whole page. What it brings replaces
 * what was there, also a `merge()`d list (a row the action deleted is gone).
 */
export interface ReloadingOptions<T = unknown, I extends readonly string[] = readonly string[]> {
  only?: readonly PropName<T>[];
  except?: readonly PropName<T>[];
  /** The merged props it replaces — default: every prop it brings. `[]` merges them instead (appends). */
  reset?: readonly PropName<T>[];
  /** The islands of these routes the page (or layer) shows — each one on screen reloads. Alone: only them, not the page. */
  islands?: { readonly [K in keyof I]: CheckIslandRouteName<I[K] & string> };
}

/** {@link VisitOptions}, with the props of a partial reload checked against page `T`. */
export type TypedVisitOptions<T = unknown> = Omit<VisitOptions, keyof PartialReloadOptions> & PartialReloadOptions<T>;

/** {@link TypedVisitOptions} of a reload — a GET of the current URL; `data` goes into its query string. */
export type ReloadOptions<T = unknown> = Omit<TypedVisitOptions<T>, 'method' | 'data'> & { data?: Record<string, unknown> };

/** Programmatic navigation, from {@link useRouter}. */
export interface ClientRouter<T = unknown> {
  /**
   * Resolves with the {@link PageInfo} of the page the visit ended on (undefined if it did not end on one). A page is no
   * proof of a save: a rejected form and a write a middleware turned away end on one too — use `onSuccess`.
   */
  visit(url: string, options?: TypedVisitOptions<T>): Promise<PageInfo | undefined>;
  /** The current page again from the server, keeping scroll position and component state — `reload({ only: ['stats'] })`. */
  reload(options?: ReloadOptions<T>): Promise<PageInfo | undefined>;
  /**
   * Fetches a page ahead of the visit — GET only, kept in memory for `cacheForMs` (default 30 s); a visit of that
   * URL then shows it at once. What `<Link prefetch>` does on hover.
   */
  prefetch(url: string, options?: PrefetchOptions): Promise<void>;
  /** Listens to the events of every visit; returns the function that stops listening (for an effect's cleanup). */
  on<E extends VisitEvent>(event: E, listener: VisitEvents[E]): () => void;
  /**
   * A patch of this page's props (or the layer's, inside one) for an action or a form — shown at once, rolled back unless it
   * succeeds: `submit({ optimistic: router.optimistic((props) => ({ likes: props.likes + 1 })) })`. Never in the page's memory
   * before it succeeded, never in `history.state`.
   */
  optimistic<R extends object>(
    patch: ((props: PatchedProps<T>) => R) & NoInfer<CheckedPatch<R, PatchedProps<T>>>,
  ): OptimisticUpdate;
  /** What an action reloads of this page (or layer) once it succeeded — `submit({ reload: router.reloading({ only: ['profile'] }) })`. */
  reloading<const I extends readonly BrowserRouteNameInput[] = []>(options?: ReloadingOptions<T, I>): readonly Reloading[];
}

/**
 * @internal What the hooks read: the page (or the layer) around them and how to navigate from it. A layer brings its own patches
 * and reloads; the page's are its history entry's — `useRouter()` makes them, attaching the optimistic patches on first use.
 */
export interface RouterValue
  extends
    Omit<ClientRouter, 'visit' | 'reload' | 'optimistic' | 'reloading'>,
    Partial<Pick<ClientRouter, 'optimistic' | 'reloading'>> {
  page: PageObject;
  /** {@link ClientRouter.visit}, resolving with the page object — `useRouter()` turns it into the app's `PageInfo`. */
  visit(url: string, options?: TypedVisitOptions): Promise<PageObject | undefined>;
  reload(options?: ReloadOptions): Promise<PageObject | undefined>;
  /** The navigator — null while rendering on the server (for the hooks of this package). */
  navigator(): Navigator | null;
  /** Page components by name — `<Island>` renders its region's view with it. */
  resolve: ResolvePage;
  /** The layer this router is a layer's — null for the page: what a navigation guard in it belongs to. */
  layer: Layer | null;
}

/**
 * The reloads `reloading()` names: the page's (or layer's) props — unless only islands are named — and every island on screen
 * of the routes named (the routes the browser knows, `<Island route>`).
 */
export function reloadsOf(
  own: (spec: { only?: readonly string[]; except?: readonly string[]; reset?: readonly string[] }) => Reloading,
  owner: RegionOwnerType | null,
  manifest: RouteManifest | undefined,
  {
    only,
    except,
    reset,
    islands,
  }: { only?: readonly string[]; except?: readonly string[]; reset?: readonly string[]; islands?: readonly string[] } = {},
  urlLocales?: PageObject['urlLocales'],
): readonly Reloading[] {
  const reloads: Reloading[] = [];

  if (!islands || only || except)
    reloads.push(own({ ...(only ? { only } : {}), ...(except ? { except } : {}), ...(reset ? { reset } : {}) }));
  for (const name of islands ?? []) {
    const route = manifest && Object.hasOwn(manifest, name) ? manifest[name] : undefined;

    if (!route) {
      throw new Error(
        process.env.NODE_ENV === 'development' || process.env.NODE_ENV === 'test'
          ? `[marmeon:R8] reloading({ islands: ['${name}'] }): [${name}] is not a route the browser knows — an island reloads where <Island route="${name}"> shows it.`
          : `[marmeon:R8] ${name}`,
      );
    }

    for (const region of owner?.live.values() ?? [])
      if (matchesRoute(route, new URL(region.url, 'http://marmeon.invalid').pathname, urlLocales))
        reloads.push(region.reloading());
  }

  return reloads;
}

/**
 * `page.urlLocales` as one value for as long as its content stays: a page object is a new one with every reload, and a hook
 * that depends on the locales must not run again for the same ones.
 * @internal
 */
export function useStableUrlLocales(urlLocales: PageObject['urlLocales']): PageObject['urlLocales'] {
  const key = urlLocales === undefined ? undefined : `${urlLocales.unprefixed}\n${urlLocales.supported.join('\n')}`;

  // oxlint-disable-next-line react-hooks/exhaustive-deps -- `key` is the content of `urlLocales`
  return useMemo(() => urlLocales, [key]);
}

/** The layer stack's module, loading or loaded — marked the way React reads a settled promise (`use()` returns at once). */
type StackModule = Promise<typeof import('./layer-stack.tsx')> & {
  status?: 'fulfilled';
  value?: typeof import('./layer-stack.tsx');
};
let stackModule: StackModule | undefined;

/**
 * @internal The layer stack — a chunk of its own, with the core's layers: loaded once per app, asked for again when
 * it failed. Loaded before a render with layers (and before hydrating a deep link), so the stack renders at once.
 */
export function loadLayerStack(): Promise<typeof import('./layer-stack.tsx')> {
  if (!stackModule) {
    const loading: StackModule = import('./layer-stack.tsx');

    loading.then(
      (module) => void Object.assign(loading, { status: 'fulfilled', value: module }),
      () => void (stackModule = undefined),
    );
    stackModule = loading;
  }

  return stackModule;
}

/** @internal How the app's navigator loads the layers: with the stack that renders them — one round trip. */
export const loadLayers = (): Promise<Feature<LayersFeature>> => loadLayerStack().then((module) => module.layers);

/** The layers over the page, rendered by the stack — loaded already: never suspends (but would, inside its boundary). */
function Layers(props: {
  entries: readonly LayerEntry[];
  resolve: ResolvePage;
  frame: LayerFrame | undefined;
  base: RouterValue;
  rethrow: boolean;
}) {
  const { LayerStack } = use(loadLayerStack());

  return <LayerStack {...props} />;
}

/** One id per layer object — a layer replaced by a fresh one (another state) mounts anew, even in the same entry. */
const layerIds = new WeakMap<Layer, string>();
let nextLayerId = 0;

/** A layer of the core, as the stack renders it. */
function entryOf(layer: Layer): LayerEntry {
  let id = layerIds.get(layer);

  if (id === undefined) layerIds.set(layer, (id = `layer-${++nextLayerId}`));

  return { id, layer, page: layer.view, depth: layer.depth };
}

/** The page object without the layers a deep link brought (they render over it). */
function withoutLayers(page: PageObject): PageObject {
  if (!page.layers) return page;
  const { layers: _layers, ...rest } = page;

  return rest;
}

/** The regions (islands) of the page on screen — its history entry's (null on the server: islands load in the browser). */
export const RegionOwnerContext = createContext<RegionOwner | null>(null);

/** @internal A layer provides its own: `usePage`, `useRouter` and `useForm` inside it act as the layer. */
export const RouterContext = createContext<RouterValue | null>(null);

export function useRouterContext(): RouterValue {
  const value = useContext(RouterContext);

  if (!value)
    throw new Error(
      process.env.NODE_ENV === 'development' || process.env.NODE_ENV === 'test'
        ? '[marmeon:R9] Marmeon hooks must be used inside the app createMarmeonApp() renders — or, in a test, inside <TestRouter> of @marmeon/react/testing.'
        : '[marmeon:R9]',
    );

  return value;
}

/**
 * A feature of the client core — what an adapter component uses of it, `useFeature(hooks).on(…)`:
 * attached to the app's navigator on first use, once per navigator (`navigator.use`). In the browser only — there is no
 * navigator while rendering on the server.
 */
export function useFeature<API>(feature: FeatureHandle<API>): API {
  const navigator = useRouterContext().navigator();

  if (!navigator) {
    throw new Error(
      process.env.NODE_ENV === 'development' || process.env.NODE_ENV === 'test'
        ? `[marmeon:R10] useFeature(${feature.name}): the ${feature.name} feature runs in the browser — there is no navigator while rendering on the server. Use it in a component that renders in the browser only.`
        : `[marmeon:R10] ${feature.name}`,
    );
  }

  return navigator.use(feature);
}

/**
 * The page on screen: its `component`, `props`, `url`, `route`, `locale`, `query` and `flash`. Its props include the shared
 * ones — `usePage().props.auth` — typed through `interface SharedProps`. `flash` holds the messages of the first document
 * only, as the server rendered them for a `<noscript>`; after a visit or an action it is absent, so a toast listens with
 * `useFlash()`. See docs/pages.md#reading-the-page.
 */
export function usePage<TProps extends object = {}>(): PageInfo<SharedProps & TProps> {
  const { page } = useRouterContext();

  return useMemo(() => pageInfo<SharedProps & TProps>(page), [page]);
}

/**
 * The page of a localized route in every language of the app, for a language switcher — empty on a page that is not localized
 * (`x-default` is left out, it is no language). `url` is a path of this site, its query kept; `current` marks the language the page is in.
 * Needs no messages. See docs/localization.md#a-language-switcher.
 */
export function useAlternates(): readonly { locale: string; url: string; current: boolean }[] {
  const { page } = useRouterContext();

  return useMemo(
    () =>
      Object.entries(page.alternates ?? {})
        .filter(([locale]) => locale !== 'x-default')
        .map(([locale, url]) => ({ locale, url, current: locale === page.locale })),
    [page.alternates, page.locale],
  );
}

const infoOf = (page: PageObject | undefined): PageInfo | undefined => (page ? pageInfo(page) : undefined);

/**
 * Programmatic navigation: `const { visit, reload, on } = useRouter(); visit('/users/2')`. Given the page's
 * controller (or props), the props of a partial reload are checked against the page:
 *
 * ```ts
 * const router = useRouter<ShowUserProfileController>();
 * router.reload({ only: ['stats'] });            // 'stat' would be a compile error
 * ```
 */
export function useRouter<T = unknown>(): ClientRouter<T> {
  const {
    page,
    visit: visitPage,
    reload: reloadPage,
    prefetch,
    on,
    optimistic: own,
    reloading: ownReloading,
    navigator,
  } = useRouterContext();
  const urlLocales = useStableUrlLocales(page.urlLocales);
  const routes = useContext(RoutesContext);
  // The page's patches and reloads are those of its history entry — never in its props in memory. The optimistic patches
  // attach on first use: an app that never patches the page carries none of their code (a layer brings its own).
  const optimistic = useCallback(
    (patch: (props: Readonly<Record<string, unknown>>) => object) =>
      own ? own(patch as never) : { target: pagePatches(navigator()), patch: patch as never },
    [own, navigator],
  );
  const reloading = useCallback(
    (options?: ReloadingOptions) =>
      ownReloading
        ? ownReloading(options as never)
        : reloadsOf(
            (spec) => ({ target: pagePatches(navigator()), spec }),
            navigator()?.regionOwner ?? null,
            routes,
            options as Parameters<typeof reloadsOf>[3],
            urlLocales,
          ),
    [ownReloading, navigator, routes, urlLocales],
  );
  // The app sees the page's info, never the wire object the navigator resolves with.
  const visit = useCallback(async (url: string, options?: VisitOptions) => infoOf(await visitPage(url, options)), [visitPage]);
  const reload = useCallback(async (options?: ReloadOptions) => infoOf(await reloadPage(options)), [reloadPage]);

  return useMemo(
    () => ({ visit, reload, prefetch, on, optimistic, reloading }) as ClientRouter<T>,
    [visit, reload, prefetch, on, optimistic, reloading],
  );
}

/**
 * The optimistic patches of the page on screen — its history entry's. Their code loads with the first use (a chunk of its
 * own): until it is there, a target that does what is asked of it once it is.
 */
function pagePatches(navigator: Navigator | null): PatchTarget {
  // Rendering on the server: a page may build its reloads while it renders (`router.reloading(…)`) — a target nothing uses
  // there (actions run in the browser), never an error that fails the server render.
  if (!navigator) return laterTarget(new Promise(() => {}));
  const loaded = navigator.loaded(loadOptimistic);
  const key = navigator.regionOwner.entry!;

  return loaded ? loaded.target(key) : laterTarget(navigator.load(loadOptimistic).then((feature) => feature.target(key)));
}

/** @internal The app's progress indicator — none by default. Anything but an indicator throws with what to import. */
export function progressIndicator(progress: MarmeonAppProps['progress'] | unknown): ProgressIndicator | undefined {
  if (progress === undefined) return undefined;
  if (typeof progress === 'function') return progress as ProgressIndicator;
  throw new TypeError(
    process.env.NODE_ENV === 'development' || process.env.NODE_ENV === 'test'
      ? `[marmeon:R16] progress takes an indicator: createMarmeonApp({ progress: progressBar({ delayMs: 250 }) }) — import { progressBar } from '@marmeon/react'. Leave it out for no progress bar.`
      : '[marmeon:R16]',
  );
}

export interface MarmeonAppProps {
  initialPage: PageObject;
  initialComponent: PageComponent;
  resolve: ResolvePage;
  /** Turns a page's `<Head title>` into the document title. */
  title?: TitleTemplate;
  /** The named routes the browser knows (`routes` of `virtual:marmeon/routes`) — for `route()`, `<Link route>` and `useForm(name, …)`. */
  routes?: RouteManifest;
  /** The layout of pages without their own `layout` — the same on the server and in the browser. */
  layout?: DefaultLayout;
  /**
   * An indicator of visits under way (opt-in): `progressBar({ delayMs: 250 })` — the core's bar, shown only for visits slower
   * than `delayMs` — or the app's own (`(navigator) => stop`). None by default: `aria-busy` on `<html>`, `data-pending` on links and
   * `usePending()` are there either way.
   */
  progress?: ProgressIndicator;
  /** Server rendering only: where `<Head>` records itself. */
  headCollector?: HeadCollector;
  /** Server rendering only: the app's `APP_URL`, the base of `useAbsoluteUrl()` (the browser reads the origin the first document carries). */
  appUrl?: string;
  /** Server rendering only (development): where `useAbsoluteUrl()` reports a dropped value. */
  warn?: (message: string) => void;
  /**
   * The app's language files (`createMessageLoader(lang)` of @marmeon/i18n/messages) — each page renders with the
   * messages of its `locale`, loaded before it renders (`useTranslation`). Without them, `useTranslation` throws.
   */
  messages?: MessageLoader;
  /** The first page's messages, loaded before hydrating (by `createMarmeonApp` and the SSR entry). */
  initialCatalog?: Catalog;
  /** Server rendering only: islands and deferred groups, resolved in-process by the page's request (the SSR entry). */
  ssr?: SsrResolvers;
  /** The frame around every layer's view — default `LayerDialog`, a native modal `<dialog>`. A view's own `layer` wins. */
  layer?: LayerFrame;
  /**
   * The dialog that asks the user: a link's, an action's or a form's `confirm`, and the navigation guard's question —
   * `ConfirmDialog`, or the app's own. Default: the browser's `confirm()` (and `prompt()` for a text to type).
   */
  confirm?: ConfirmComponent;
  /** Client features attached from the start (`NavigatorOptions.features`) — `createMarmeonApp` passes tab sync. */
  features?: readonly Feature[] | undefined;
  /**
   * View transitions for every page change: the core's (`true`, `{ types }`), or React's (`'react'`: each page change renders in
   * `startTransition` with its types, and the core starts none). See docs/navigation.md#view-transitions.
   */
  viewTransition?: ViewTransitionOption | 'react' | undefined;
  /**
   * Server rendering only: the first page is its view's placeholder (the values are what it gets, the page's props stay empty), as an instant visit
   * shows it — for `app.placeholder()` in tests.
   *
   * @internal
   */
  initialPlaceholder?: Readonly<Record<string, unknown>>;
  /**
   * Tests only (`TestRouter` of `@marmeon/react/testing`): the navigator's window and the handler of its questions; a render
   * error of a page, a layout, a placeholder or a layer goes on to the React root instead of the error page, and no fresh copy
   * of the props is asked for. An island keeps its own failure UI.
   *
   * @internal
   */
  harness?: { readonly window: NavigatorWindow; readonly confirm: ConfirmHandler } | undefined;
}

interface Current {
  page: PageObject;
  Component: PageComponent;
  /** The page's messages (in its locale). */
  catalog: Catalog | undefined;
  /** Changes remount the page component (fresh state); an unchanged key preserves it. */
  key: number;
  /** Where the page's islands live — from the navigator with each page (undefined for the first: the navigator's current). */
  owner?: RegionOwner;
  /**
   * An instant visit's placeholder in the page's place — the target view's `placeholder`, with what the link gave it,
   * inside that view's layouts. The page (the context `usePage()` reads) is still the one before.
   */
  placeholder?: {
    readonly Component: ComponentType<any>;
    readonly View: PageComponent;
    readonly name: string;
    readonly props: Readonly<Record<string, unknown>>;
  };
}

/**
 * Root component on server and client. Navigations fetch the next page object as JSON (via `PAGE_HEADER`)
 * and swap the page component in place — inside its layouts, which stay mounted while the next page has
 * them too. The {@link Navigator} keeps the history — without props — and the scroll positions.
 *
 * A page that throws while rendering shows the app's error page inside its layouts (after one fresh copy of its props) — or
 * the `error` of the nearest layout that has one, inside that layout;
 * a visit that fails (offline, 5xx, a write the server refused) leaves the page as it is and shows the failure over it.
 */
export function MarmeonApp({
  initialPage,
  initialComponent,
  resolve,
  title = defaultTitle,
  routes,
  layout,
  progress,
  headCollector,
  appUrl,
  warn,
  messages,
  initialCatalog,
  ssr,
  layer: frame,
  confirm: Confirm,
  features,
  viewTransition,
  initialPlaceholder,
  harness,
}: MarmeonAppProps) {
  // A deep link's document brings the layers over its page: rendered over it, apart from it.
  const firstPage = useMemo(() => withoutLayers(initialPage), [initialPage]);
  const [current, setCurrent] = useState<Current>({
    page: firstPage,
    Component: initialComponent,
    catalog: initialCatalog,
    key: 0,
    ...(initialPlaceholder && initialComponent.placeholder
      ? {
          placeholder: {
            Component: initialComponent.placeholder,
            View: initialComponent,
            name: initialPage.component,
            props: initialPlaceholder,
          },
        }
      : {}),
  });
  const [failure, setFailure] = useState<VisitError | null>(null);

  // The navigator waits until a page is on screen before it restores the scroll position.
  const committed = useRef<(() => void)[]>([]);

  // Renders in order of the calls: a placeholder that resolves after a later render started is dropped.
  const renders = useRef(0);
  const render = useCallback(
    async (
      page: PageObject,
      {
        preserveState,
        owner,
        layers,
        placeholder,
        transition,
        signal,
      }: {
        preserveState: boolean;
        owner: RegionOwner;
        layers: readonly Layer[];
        placeholder?: boolean;
        transition?: readonly string[];
        signal?: AbortSignal;
      },
    ) => {
      const turn = ++renders.current;

      if (placeholder) {
        // An instant visit: the target view's placeholder — never the view itself, with props it does not have yet.
        const View = await resolve(viewName(resolve, page.component, page.props));
        const Placeholder = View.placeholder;

        if (!Placeholder || renders.current !== turn) return;
        await new Promise<void>((done) => {
          committed.current.push(done);
          setCurrent((previous) => ({
            ...previous,
            placeholder: { Component: Placeholder, View, name: viewName(resolve, page.component, page.props), props: page.props },
          }));
        });

        return;
      }

      // The page's component and its locale's messages, both before it renders: a page in another language (another
      // tab switched it) loads that language's files first. The layers' views too — they show at once.
      const [Component, catalog] = await Promise.all([
        resolve(viewName(resolve, page.component, page.props)),
        loadPageMessages(page, messages),
        ...(layers.length > 0 ? [loadLayerStack(), ...layers.map((layer) => loadView(resolve, layer.page.component))] : []),
      ]);

      // The navigator's call, not the turn counter's: a layer closing or an optimistic draw also counts a turn.
      if (signal?.aborted) return;
      await new Promise<void>((done) => {
        committed.current.push(done);
        // A view transition by React (`viewTransition: 'react'`): the page changes in a transition with its types — the views'
        // <ViewTransition> animate. Resolved, as any render, once it is committed (the layout effect below).
        (transition ? startTransition : (swap: () => void) => swap())(() => {
          transition?.forEach((type) => addTransitionType(type));
          // Only the layers changed: the page stays exactly as it is (no render of it, nothing above it changes).
          setCurrent((previous) =>
            previous.page === page && previous.owner === owner && preserveState && !previous.placeholder
              ? previous
              : {
                  page,
                  Component,
                  catalog,
                  key:
                    preserveState && previous.Component === Component && !previous.placeholder ? previous.key : previous.key + 1,
                  owner,
                },
          );
          setLayers(layers.map(entryOf));
        });
      });
    },
    [resolve, messages],
  );
  const renderRef = useRef(render);

  renderRef.current = render;

  const [questions, setQuestions] = useState<readonly PendingQuestion[]>([]);
  const nextQuestion = useRef(0);
  const ask = useCallback(
    (request: ConfirmRequest) =>
      new Promise<ConfirmAnswer>((resolve) => {
        const id = ++nextQuestion.current;
        const question: PendingQuestion = {
          id,
          request,
          resolve: (answer) => {
            setQuestions((current) => current.filter((pending) => pending.id !== id));
            resolve(answer);
          },
        };

        setQuestions((current) => [...current, question]);
      }),
    [],
  );
  // One navigator per app, in the browser only (the server renders a single page). Created during the first
  // render, so a page's own effects — which run before this component's — can already visit.
  const navigator = useRef<Navigator | null>(null);

  if (navigator.current === null && typeof window !== 'undefined') {
    navigator.current = new Navigator({
      initialPage,
      render: (page, options) => renderRef.current(page, options),
      revalidateOnBack: async (component) => (await resolve(component)).revalidateOnBack,
      ...(harness ? { window: harness.window } : {}),
      ...(harness ? { confirm: harness.confirm } : Confirm ? { confirm: ask } : {}),
      loadLayers,
      // Attached before the navigator takes over the history (tab sync).
      features,
      viewTransition,
    });
    // A deep link's layers: their code was loaded before hydrating (createMarmeonApp) — attached before the navigator stacks them.
    if (stackModule?.value) navigator.current.use(stackModule.value.layers);
    // What the views use: `revalidateOnBack` with the pages of `resolveModulePages`.
    for (const feature of resolve.features ?? []) navigator.current.use(feature);
  }

  // The layers on screen — the core's in the browser; on the server, the deep link's page objects.
  const [layers, setLayers] = useState<readonly LayerEntry[]>(() =>
    navigator.current
      ? navigator.current.layers.map(entryOf)
      : (initialPage.layers ?? []).map((page, index) => ({ id: `layer-${index}`, layer: null, page, depth: index + 1 })),
  );

  useLayoutEffect(() => {
    for (const done of committed.current.splice(0)) done();
  }, [current, layers]);
  useEffect(() => {
    // When the first page became interactive (hydrated, or rendered when the server sent no markup). A public mark, which browser
    // tests wait for — see docs/testing.md#testing-in-a-browser.
    if (typeof performance !== 'undefined') performance.mark('marmeon:hydrated');

    return navigator.current?.start();
  }, []);
  useEffect(() => {
    const nav = navigator.current;

    if (!nav) return undefined;
    // A new visit takes the failure notice away — loading deferred props in the background does not.
    const stops = [nav.on('exception', setFailure), nav.on('start', (visit) => visit.async || setFailure(null))];
    const indicator = progressIndicator(progress);

    if (indicator) stops.push(indicator(nav));
    if (typeof document !== 'undefined') stops.push(markBusy(nav));

    return () => {
      for (const stop of stops) stop();
    };
    // No dependencies: the progress indicator is read once, like the navigator itself.
  }, []);

  const browser = useCallback(() => {
    if (!navigator.current)
      throw new Error(
        process.env.NODE_ENV === 'development' || process.env.NODE_ENV === 'test'
          ? '[marmeon:R11] Visits run in the browser, not while rendering on the server.'
          : '[marmeon:R11]',
      );

    return navigator.current;
  }, []);
  const visit = useCallback(
    (url: string, options?: VisitOptions) => {
      const nav = browser();

      // An instant visit needs the instant code: `<Link instant>` loads it when it renders. A visit before it is here
      // goes without its placeholder.
      if (options?.instant) nav.load(loadInstant).catch(() => undefined);

      return nav.visit(url, options);
    },
    [browser],
  );
  const reload = useCallback((options?: ReloadOptions) => browser().reload(options), [browser]);
  // A prefetch while rendering on the server (an effect never runs there) has nothing to do. Its code loads with the first.
  const prefetch = useCallback(
    (url: string, options?: PrefetchOptions) =>
      navigator.current ? prefetchWith(navigator.current, url, options) : Promise.resolve(),
    [],
  );
  const on = useCallback(<E extends VisitEvent>(event: E, listener: VisitEvents[E]) => browser().on(event, listener), [browser]);

  // A page that throws gets one fresh copy of its props from the server: after a hot update, the code may
  // expect a shape the props in memory do not have yet (the controller changed with it). Throws again → fallback.
  const retried = useRef<PageObject | null>(null);
  const onPageError = useCallback((page: PageObject) => {
    const nav = navigator.current;

    if (!nav) return;
    if (retried.current && retried.current !== page && retried.current.url === page.url) {
      retried.current = null;

      return;
    }

    retried.current = page;
    void nav.reload({ preserveState: false });
  }, []);
  // Reloads the page on a click in a layout's error: this is the retry, so the automatic one does not follow it.
  const retry = useCallback(() => {
    const nav = navigator.current;

    if (!nav) return;
    retried.current = current.page;
    void nav.reload({ preserveState: false });
  }, [current.page]);
  const onPageRendered = useCallback((page: PageObject) => {
    if (retried.current && retried.current !== page) retried.current = null;
  }, []);

  const getNavigator = useCallback(() => navigator.current, []);
  const router = useMemo(
    () => ({ page: current.page, visit, reload, prefetch, on, navigator: getNavigator, resolve, layer: null }) as RouterValue,
    [current.page, visit, reload, prefetch, on, getNavigator, resolve],
  );
  const { Component, page, key, catalog, placeholder } = current;
  const owner = current.owner ?? navigator.current?.regionOwner ?? null;

  const locale = messages ? pageLocale(page, messages) : page.locale;
  const timeZone = page.timeZone;
  const i18n = useMemo(() => (catalog && locale ? { catalog, locale, timeZone } : null), [catalog, locale, timeZone]);

  useEffect(() => {
    if (locale && typeof document !== 'undefined' && document.documentElement.lang !== locale)
      document.documentElement.lang = locale;
  }, [locale]);

  const titles = useMemo(() => (typeof document === 'undefined' ? undefined : new TitleRegistry(title)), [title]);
  // Decided by `headCollector` (server rendering), not by `document`: a server render in a test has a `document` too.
  const appOrigin = useMemo(() => (headCollector ? appUrl : typeof document === 'undefined' ? undefined : readAppOrigin()), []);
  const absolute = useMemo(
    () =>
      absoluteResolver(
        appOrigin,
        headCollector
          ? warn
          : process.env.NODE_ENV === 'development' || process.env.NODE_ENV === 'test'
            ? (message) => console.warn(message)
            : undefined,
      ),
    [],
  );
  const fields = useMemo(
    () =>
      typeof document === 'undefined'
        ? undefined
        : new HeadRegistry(
            appOrigin,
            process.env.NODE_ENV === 'development' || process.env.NODE_ENV === 'test'
              ? (message) => console.warn(message)
              : undefined,
          ),
    [],
  );
  // The tags of `<Head>` the server wrote and none took over are removed once the next page is committed — not earlier: a `<Head>`
  // in a Suspense boundary may hydrate late, and a script it takes over has already run.
  const sweptFor = useRef(page);

  useEffect(() => {
    if (sweptFor.current === page) return;
    sweptFor.current = page;
    sweepServerTags();
  }, [page]);
  // The languages of the page shown: hreflang follows a navigation, also to a page without a `<Head>`.
  useEffect(() => fields?.setLanguages(languagesOf(page)), [fields, page.locale, page.alternates]);
  const head = useMemo(
    () => ({ template: title, collector: headCollector, titles, fields, absolute }),
    [title, headCollector, titles, fields, absolute],
  );

  const layouts = placeholder
    ? layoutsOf(placeholder.View, placeholder.name, layout)
    : layoutsOf(Component, viewName(resolve, page.component, page.props), layout);
  const layoutCatches = layouts.some((Layout) => Layout.error);
  const content = placeholder ? (
    // An instant visit's placeholder: what the link gave it — the real view renders only with its page.
    <ErrorBoundary resetKey={placeholder} fallback={(error) => (harness ? <Rethrow error={error} /> : null)}>
      <placeholder.Component {...placeholder.props} />
    </ErrorBoundary>
  ) : (
    <ErrorBoundary
      resetKey={page}
      onError={() => onPageError(page)}
      onRendered={() => onPageRendered(page)}
      // Under the harness a fallback that rethrows never commits: the boundary's `onError` (componentDidCatch) does not run, so no
      // fresh copy of the props is asked for.
      fallback={(error) =>
        harness || layoutCatches ? <Rethrow error={error} /> : <RenderErrorFallback resolve={resolve} error={error} />
      }
    >
      <Component key={key} {...page.props} />
    </ErrorBoundary>
  );
  // Same layout at the same depth → the same element type in the same place: React keeps it mounted (the placeholder's too).
  // A layout with `error` catches what fails below it and shows it inside itself (it stays mounted).
  const tree = layouts.reduceRight<ReactNode>(
    (children, Layout) => (
      <Layout>
        {Layout.error ? (
          <ErrorBoundary
            resetKey={placeholder ?? page}
            onError={() => onPageError(page)}
            fallback={(error) =>
              harness ? <Rethrow error={error} /> : <LayoutError fallback={Layout.error!} error={error} retry={retry} />
            }
          >
            {children}
          </ErrorBoundary>
        ) : (
          children
        )}
      </Layout>
    ),
    content,
  );

  return (
    <SsrContext.Provider value={ssr ?? null}>
      <HeadContext.Provider value={head}>
        <RoutesContext.Provider value={routes}>
          <I18nContext.Provider value={i18n}>
            <RouterContext.Provider value={router}>
              <RegionOwnerContext.Provider value={owner}>
                {/* A layout that throws takes the whole page down — to the error page, without layouts — unless a layout above has `error`. */}
                <ErrorBoundary
                  resetKey={page}
                  fallback={(error) =>
                    harness ? <Rethrow error={error} /> : <RenderErrorFallback resolve={resolve} error={error} />
                  }
                >
                  {tree}
                </ErrorBoundary>
              </RegionOwnerContext.Provider>
              {/* The layers over the page — apart from it: opening one changes nothing the page renders from. */}
              {layers.length > 0 && (
                <Suspense fallback={null}>
                  <Layers entries={layers} resolve={resolve} frame={frame} base={router} rethrow={harness !== undefined} />
                </Suspense>
              )}
              <VisitFailure failure={failure} resolve={resolve} onDismiss={() => setFailure(null)} />
              {/* The question a link, an action, a form or the navigation guard asks — over everything, one at a time. */}
              <ConfirmHost questions={questions} component={Confirm} />
              {/* The first page's deferred groups the server streams with the document: to the navigator as they arrive. */}
              <StreamedDeferred groups={initialPage.streamedProps} navigator={getNavigator} />
            </RouterContext.Provider>
          </I18nContext.Provider>
        </RoutesContext.Provider>
      </HeadContext.Provider>
    </SsrContext.Provider>
  );
}
