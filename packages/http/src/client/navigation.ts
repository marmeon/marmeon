/**
 * The heart of the UI-free client core (`@marmeon/http/client`): the Navigator — visits and their pipeline, the browser
 * history and Back/Forward, the request primitives and leaving the document. What it builds on lives next to it (history,
 * cache, scroll, request, events, document-change, deferred); the features (`features/`: layers, guard, prefetch, instant,
 * optimistic patches, actions, islands' requests, revalidateOnBack, …) attach through the feature host (`feature.ts`): hooks
 * into the pipeline, and slots the core empties itself. None is attached by default: the adapter attaches each where it is
 * used — and the core loads the layers itself when the server answers with one.
 * No UI framework in here — an adapter (`<MarmeonApp>` of @marmeon/react) renders what the navigator hands it.
 */
import type { DeferredResult, FlashKey, FlashMessage, ValidationErrors } from '../page.ts';
import {
  ACTION_REDIRECT_HEADER,
  ENTRY_HEADER,
  ERROR_HEADER,
  LOCATION_HEADER,
  MAX_LAYER_DEPTH,
  protocolHeaders,
  REGION_HEADER,
  RELOAD_HEADER,
  speaksProtocol,
  TURNED_AWAY_HEADER,
  VERSION_HEADER,
  type PageObject,
} from '../protocol.ts';
import { pageInfo } from '../page-support.ts';
import { DEFAULT_PAGE_CACHE_SIZE, LruMap, type CachedEntry } from './cache.ts';
import {
  accepted,
  confirmRequest,
  DEFAULT_LEAVE_MESSAGE,
  nativeConfirm,
  type Confirm,
  type ConfirmHandler,
  type NativeDialogs,
} from './confirm.ts';
import type { DrawOptions, NavigatorCore, PlaceOptions, ReadOptions, SendInit } from './core.ts';
import { PropLoader } from './deferred.ts';
import { DocumentChange } from './document-change.ts';
import {
  VisitEmitter,
  type Visit,
  type VisitCallbacks,
  type VisitEvent,
  type VisitEvents,
  type VisitProgress,
} from './events.ts';
import type { FeatureHandle } from './handle.ts';
import {
  emptySlot,
  emptySlots,
  featureOf,
  type EntryStack,
  type Feature,
  type FeatureHook,
  type FeatureHooks,
  type PendingVisit,
  type Slot,
  type VisitPart,
} from './feature.ts';
import type { IgnoredGuard } from './features/guard.ts';
import type { InstantVisit } from './features/instant.ts';
import type { DevtoolsGlobal } from './features/devtools.ts';
import type { LayerStack } from './features/layers.ts';
import type { DeclaredRevalidation } from './features/revalidate-on-back.ts';
import { FLASH, HELD, INBOX, takeFlash, type FlashListener } from './flash.ts';
import { conflictOf, firstErrors } from './forms.ts';
import {
  entry,
  HistoryWriter,
  isHistoryState,
  newKey,
  OWN,
  withPosition,
  type HistoryState,
  type NavigateEvent,
  type NavigationLike,
} from './history.ts';
import type { Layer, LayerControl } from './layer.ts';
import { loadLayers, loadViewTransitions } from './lazy.ts';
import { mergePage, withQueryOf } from './merge.ts';
import { notify } from './notify.ts';
import { ONCE } from './once.ts';
import type { OptimisticUpdate } from './optimistic.ts';
import { applyPatches, listOf, rollBack } from './patches.ts';
import { mintOwner, type RegionOwner } from './owner.ts';
import { atOrigin, buildRequest, isForeign, navigable, partialReloadHeaders, untilAborted } from './request.ts';
import { ScrollMemory, TOP, type Scroll, type ScrollRegion } from './scroll.ts';

export { DEFAULT_PAGE_CACHE_SIZE } from './cache.ts';
export { DEFAULT_LEAVE_MESSAGE } from './confirm.ts';
export { DEFAULT_NEW_VERSION_MESSAGE } from './document-change.ts';
export type { Visit, VisitCallbacks, VisitError, VisitEvent, VisitEvents, VisitProgress, VersionChange } from './events.ts';
export type { IgnoredGuard, NavigationGuard } from './features/guard.ts';
export type { InstantVisit } from './features/instant.ts';
export type { PrefetchOptions } from './features/prefetch.ts';
export type { RevalidateOnBack } from './features/revalidate-on-back.ts';
export { isHistoryState } from './history.ts';
export type { HistoryState } from './history.ts';
export { mergePage } from './merge.ts';
export { xsrfToken } from './request.ts';
export { SCROLL_REGION_ATTRIBUTE } from './scroll.ts';
export type { ScrollPosition, ScrollRegion } from './scroll.ts';

/**
 * A view transition: on (`true`), off (`false`), or on with types of the app's own — beside the direction the navigator adds
 * (`'forward'`, `'back'`, `'replace'`) for `:active-view-transition-type()` in the app's CSS.
 */
export type ViewTransitionOption = boolean | { readonly types?: readonly string[] };

/** Scroll and focus stay the navigator's (`ScrollMemory`, the adapter's focus handling) in what it intercepts. */
const MANUAL = { scroll: 'manual', focusReset: 'manual' } as const;

/**
 * The questions about unsaved changes one round asks at most — a visit has one before its request and one for its answer:
 * guards that keep appearing end it instead of chaining.
 */
const MAX_LEAVE_QUESTIONS = 2;

/** A visit that takes longer than this with nothing new on screen draws a development warning (C14). */
const SLOW_VISIT_MS = 1000;

/** The HTTP methods a visit may use. */
export type VisitMethod = 'get' | 'post' | 'put' | 'patch' | 'delete';

/**
 * What a visit takes: method, data, history and scroll behaviour, and the callbacks.
 * See docs/navigation.md#visiting-from-code.
 */
export interface VisitOptions extends VisitCallbacks {
  /** Default `get`. Other methods send `data` and the CSRF token (`X-XSRF-TOKEN`). */
  method?: VisitMethod;
  /** Sent as JSON — or as multipart when it is a `FormData` (file uploads, with `onProgress`). For `get`, as query string. */
  data?: Record<string, unknown> | FormData;
  /** Replace the current history entry instead of pushing a new one. */
  replace?: boolean;
  /** Keep the scroll position — of the window and of every `scroll-region` (default: back to the top on a new page). */
  preserveScroll?: boolean;
  /**
   * Keep component state (form input, open panels) when the same page component
   * comes back. Default: true for non-GET visits — a form that failed validation
   * keeps what was typed — false for GET visits. Without it, the view mounts anew
   * and the navigation guard asks first. See docs/navigation.md#leaving-with-unsaved-changes.
   */
  preserveState?: boolean;
  headers?: Record<string, string>;
  /**
   * A partial reload: the server sends (and computes) only these props of the current page, merged into the props the page
   * has. Applies when the response is the same page component; `always()` props come anyway. Keeps component state only with
   * `preserveState`. An answer that is another page of
   * the app (a redirect elsewhere), leaves the app or is no page asks the navigation guard first, as any visit does, unless `ignoreGuards` passes it; in the
   * background it is dropped instead (see `async`). See docs/navigation.md#leaving-with-unsaved-changes.
   */
  only?: readonly string[];
  /** A partial reload of every prop but these (`optional()`/`defer()` props still only by name, with `only`). */
  except?: readonly string[];
  /** Props to replace instead of merge, though the server marked them `merge()` (start a list over). */
  reset?: readonly string[];
  /**
   * In the background (a poll, "load more" as you scroll): no progress bar, it does not cancel the visit under way
   * and a newer visit does not cancel it. It lands only on the page it started from — moved on meanwhile, the
   * answer is dropped, and so is any answer that would close a dialog with a guard, replace a guarded page (a page, a dialog in
   * place, a dialog over a dialog, a `closeLayer()`, another document) or mount a guarded view anew (no `preserveState`).
   */
  async?: boolean;
  /**
   * Open the answer as a layer — `<Link layer>`: sent as a layer's request (`x-marmeon-region: layer`). An answer
   * that is a layer opens over what is on screen whatever this says; one that is a page is shown as the page.
   */
  layer?: boolean;
  /**
   * Patches shown while the visit is under way — a form's optimistic update: gone once its answer is shown (the server's
   * props then), or when it fails.
   */
  optimistic?: OptimisticUpdate | readonly OptimisticUpdate[];
  /**
   * The route's name: while a write is under way, it is listed in `navigator.submissions` by it (ghost rows); while any visit
   * is under way, `navigator.visiting.name` says it (`usePending(name)`).
   */
  name?: string;
  /**
   * Ask first: `'Remove this link?'`, or with a title, labels or a text to type (`{ message, prompt: 'DELETE' }`). A no
   * sends nothing (the visit ends `cancel`).
   */
  confirm?: Confirm;
  /**
   * Leaves unsaved changes without asking (the navigation guard): `true` past every guard — a form's own submit passes
   * its guard (`useForm(…, { guard })` does), so the others still ask.
   */
  ignoreGuards?: true | readonly IgnoredGuard[];
  /**
   * Keep the URL of the page on screen, though the request went elsewhere — "load more" with `data: { cursor }`: a reload
   * starts the list over instead of showing one later page alone. Keeps component state only with `preserveState`.
   */
  preserveUrl?: boolean;
  /**
   * An instant visit: shows the view's placeholder at once (with `props`, inside the view's layouts), then the page when its
   * answer lands. Only for a plain GET visit of a page. The history entry is pushed when the page lands, not before. See
   * docs/navigation.md#instant-visits.
   */
  instant?: InstantVisit;
  /**
   * A view transition around the page change — after the page loaded, so nothing freezes while the server answers — with the
   * types `'forward'` (or `'replace'`) and the app's own. `false` turns the app's off for this visit. See
   * docs/navigation.md#view-transitions.
   */
  viewTransition?: ViewTransitionOption;
}

type WindowEvent = 'popstate' | 'pageshow' | 'scroll' | 'beforeunload';

/** The parts of `window` the navigator uses (a fake one in tests). The optional ones only add features. */
export interface NavigatorWindow {
  readonly history: Pick<History, 'state' | 'pushState' | 'replaceState'> & {
    scrollRestoration?: ScrollRestoration;
    /** Back (`go(-n)`) — closing a layer goes back to the entry beneath. Without it, the entry is replaced. */
    go?(delta: number): void;
    /** How many entries the tab's history has — where a fresh document's entry is (the last). */
    readonly length?: number;
  };
  /** The browser's own dialogs — the default way to ask when the app brings none (`confirm`). */
  confirm?: NativeDialogs['confirm'];
  prompt?: NativeDialogs['prompt'];
  readonly location: Pick<Location, 'href' | 'origin' | 'pathname' | 'search' | 'assign' | 'replace' | 'reload'>;
  readonly scrollX: number;
  readonly scrollY: number;
  scrollTo(x: number, y: number): void;
  fetch(input: string, init?: RequestInit): Promise<Response>;
  addEventListener(type: WindowEvent, listener: (event: Event) => void, options?: AddEventListenerOptions): void;
  removeEventListener(type: WindowEvent, listener: (event: Event) => void, options?: EventListenerOptions): void;
  /** For `scroll-region` elements and `#fragment` targets. */
  readonly document?: {
    querySelectorAll(selectors: string): Iterable<ScrollRegion>;
    getElementById(id: string): { scrollIntoView(): void } | null;
    /** `loading` while the document still streams in — streamed deferred props wait for its end. */
    readonly readyState?: string;
    /** Whether the tab is shown — a live stream over HTTP/1.1 connects only while it is. */
    readonly visibilityState?: DocumentVisibilityState;
    addEventListener?(
      type: 'DOMContentLoaded' | 'visibilitychange' | 'resume',
      listener: () => void,
      options?: AddEventListenerOptions,
    ): void;
    removeEventListener?(type: 'visibilitychange' | 'resume', listener: () => void): void;
    /** View transitions — without them, a page changes without one. */
    startViewTransition?(options: { update: () => Promise<void>; types: string[] }): ViewTransitionLike;
  };
  /** For `prefers-reduced-motion` (no view transition then). */
  matchMedia?(query: string): { readonly matches: boolean };
  /** The Navigation API — without it, the History fallback feature (`loadHistoryFallback`) writes and follows the history. */
  readonly navigation?: NavigationLike;
  /** Live hints: one stream per document — without it, none. */
  readonly EventSource?: new (url: string) => EventSource;
  /** Tab sync: the tabs of the browser hear each other's session epoch — without it, a tab checks when it becomes visible. */
  readonly BroadcastChannel?: new (name: string) => BroadcastChannel;
  /** How the document was loaded — its protocol (`nextHopProtocol`): a live stream over HTTP/1.1 waits while the tab is hidden. */
  readonly performance?: Pick<Performance, 'getEntriesByType'>;
  /** Links that prefetch when they scroll into view (`prefetch="viewport"`) — without it, they do nothing. */
  readonly IntersectionObserver?: new (
    callback: (
      entries: readonly { readonly target: Element; readonly isIntersecting: boolean; readonly intersectionRatio: number }[],
    ) => void,
    options: { threshold: number },
  ) => { observe(element: Element): void; unobserve(element: Element): void; disconnect(): void };
  /** For the upload progress of `FormData` visits — `fetch` cannot report it (over HTTP/1.1). */
  readonly XMLHttpRequest?: new () => XMLHttpRequest;
}

/** What the navigator tells the adapter with a page to render. */
export interface RenderOptions {
  /** Keep component state (the same component stays mounted). */
  readonly preserveState: boolean;
  /** The regions of this page's history entry (see {@link Navigator.region}). */
  readonly owner: RegionOwner;
  /**
   * The layers over the page, bottom first — rendered over it, each with its own page object, visits and islands.
   * When only these change, `page` is the one on screen already (with `preserveState`): it must not render again. What the
   * layers feature contributes to a render (`extras` hook) — empty without it.
   */
  readonly layers: readonly Layer[];
  /**
   * An instant visit's placeholder: render `page.component`'s placeholder with `page.props` (what the link handed it), inside
   * that view's layouts — not the view itself, and not as the page (`usePage()` stays the page on screen). A view without a
   * placeholder: nothing changes. A later render replaces it — one that resolves after a later render started is dropped.
   */
  readonly placeholder?: boolean;
  /**
   * Aborted when a later page render started (a newer visit, Back/Forward) or the document is left: the adapter must not
   * commit this one (no state update, no DOM change) — and resolves. Absent for renders that nothing can supersede.
   */
  readonly signal?: AbortSignal;
  /**
   * A view transition's types — only for an adapter that starts them itself (`NavigatorOptions.viewTransition: 'adapter'`):
   * render this page in one, with these types. Undefined: a plain render.
   */
  readonly transition?: readonly string[];
}

/** The parts of a running view transition the navigator uses. */
export interface ViewTransitionLike {
  readonly updateCallbackDone: Promise<void>;
  readonly ready: Promise<void>;
  readonly finished: Promise<void>;
  skipTransition(): void;
}

/** What a navigator is built from: the first page and how an adapter renders one. Adapters only; apps use their adapter. */
export interface NavigatorOptions {
  /** The page the server rendered (from `#marmeon-page`) — always fresh: a full load asks the server. */
  initialPage: PageObject;
  /**
   * Shows a page: resolve its component and render it. Resolves once it is on screen (scroll restores after that).
   * `owner` is where the page's regions (islands) live — its history entry's memory: the adapter hands it to
   * `navigator.use(islands).region(url, { owner })`, so an island loads into the entry it is rendered for.
   */
  render: (page: PageObject, options: RenderOptions) => Promise<void>;
  /** Default: the browser's `window`. */
  window?: NavigatorWindow;
  /** Pages kept in memory, one per history entry; the least recently shown goes first. Default 20. */
  cacheSize?: number;
  /**
   * What a view declares to reload when Back/Forward shows it from memory (`Show.revalidateOnBack = ['notifications']`): `true`
   * all its props, a list some of them, nothing none. Read by the `revalidateOnBack` feature.
   */
  revalidateOnBack?: DeclaredRevalidation;
  /**
   * Asks the user: a confirmation (`confirm` of a visit or an action) or the navigation guard's question. Default: the
   * browser's own `confirm()` (and `prompt()` to type a text). The answer of a type-to-confirm question is the text typed —
   * the core compares it.
   */
  confirm?: ConfirmHandler;
  /**
   * The features to attach from the start — default: none. An adapter attaches each where it is used
   * (`navigator.use(feature)`, or `navigator.load(loader)` on first use).
   */
  features?: readonly FeatureHandle<unknown>[] | undefined;
  /**
   * How the layers load when the server answers with one and nothing attached them yet — default {@link loadLayers}. An
   * adapter loads its own layer UI with it, and uses the same loader where layers open, so the navigator knows it is loaded.
   */
  loadLayers?: () => Promise<Feature<LayerStack>>;
  /**
   * View transitions for every page change and each Back/Forward between pages — see `VisitOptions.viewTransition`; a visit's
   * own wins. `'adapter'` (or `'react'`): the adapter starts them itself and the core hands the render the types
   * (`RenderOptions.transition`) — never two for one page change.
   */
  viewTransition?: ViewTransitionOption | 'adapter' | 'react';
}

/** The core while the navigator builds it: what is made after it joins it once. */
type Writable<T> = { -readonly [K in keyof T]: T[K] };

/** The hooks of the features, by name. */
type Hooks = { [K in FeatureHook]?: FeatureHooks[K][] };

/** What `slots` keeps in `slot` — created on first use. */
function held<T>(slots: Map<Slot<unknown>, unknown>, slot: Slot<T>): T {
  if (!slots.has(slot)) slots.set(slot, slot.create());

  return slots.get(slot) as T;
}

/**
 * Navigates without full page loads: a visit fetches the next page object as JSON (`x-marmeon`), keeps it
 * in memory and pushes a history entry *without* its props. Back and Forward show the page from memory —
 * or ask the server when it is not there — and restore where it was scrolled to. A `409` with
 * `x-marmeon-location` (a new build, or signing in or out — `ClientHistory` on the server) loads that URL
 * fully and drops every page kept in memory. Every request reports its events (`on('start', …)`).
 */
export class Navigator {
  /**
   * What the navigator shares with the modules around it and with its features (`FeatureHost`). First, so minifiers give it
   * the same short name in each class.
   */
  readonly #core: Writable<NavigatorCore>;
  readonly #render: NavigatorOptions['render'];
  readonly #events = new VisitEmitter();
  #inFlight: AbortController | undefined;
  /**
   * The page as it is mounted: a new object when another one takes the screen, the same while it keeps its state. A visit that
   * waited for an answer goes on only while the page it was sent from is the one mounted.
   */
  #mounted: object = {};
  /**
   * The token of the page a draw under way mounts: a visit sent meanwhile goes on when that page takes the screen, as a view
   * sends one while it mounts.
   */
  #mounting: object | undefined;
  /**
   * The order in which visits in the foreground came to send, and Back/Forward of the user (`#turns` counts, `#sent` is the
   * latest that did): a visit that waits for a chunk ends when a later one sent meanwhile.
   */
  #turns = 0;
  #sent = 0;
  /**
   * The visit in the foreground whose answer is not on screen yet: until it is, no other render fires the flash messages waiting.
   * Released when its answer is on screen (`#show`, `#arrive` of a restore, a feature's render that carries its signal: `#handOff`)
   * or when its request ends.
   */
  #awaited: AbortSignal | undefined;
  /** The page render under way (`#show`, `#arrive`): a later one, Back/Forward or leaving the document aborts it. */
  #drawing: AbortController | undefined;
  /**
   * The instant visit's placeholder on screen, a token of its own each: no flash message fires over it while a draw may still
   * replace it. Cleared when a later draw is through (rendered, failed or dropped — unless a newer placeholder showed
   * meanwhile), or when Back/Forward ended the visit without one.
   */
  #placeholder: object | undefined;
  /** Requests in the background (`visit.async`): they die with the document's pages when it is left. */
  readonly #background = new Set<AbortController>();
  /** Development only: the routes (or paths) already warned about as slow — once each per document. */
  readonly #slowVisits = new Set<string>();
  /** Who follows the page on screen (`subscribe`) — query state, say. */
  readonly #pageListeners = new Set<(page: PageObject) => void>();
  /** The visit under way in the foreground (not in the background) — `data-pending`, `usePending`. */
  #visiting: Visit | undefined;
  readonly #visitingListeners = new Set<() => void>();
  /** The features attached (`use`), with what their setup returned. */
  readonly #features = new Map<Feature, unknown>();
  /** Their hooks, by name — in the features' order (`Feature.order`), then in the order they were attached. */
  readonly #hooks: Hooks = {};
  /** The order of the feature each hook belongs to. */
  readonly #orders = new WeakMap<object, number>();
  /** The order of the feature whose setup runs (`use`) — a hook registered outside a setup comes last. */
  #order = Infinity;
  /** The features loaded on first use (`load`), by their loader — attached from then on without waiting. */
  readonly #loaded = new Map<() => Promise<Feature>, Feature>();
  /** The layers' code on its way — whether it loaded. */
  #layersLoading: Promise<boolean> | undefined;
  /** What the history entries keep in slots, by key — emptied when memory lets go of an entry, and when the document is left. */
  readonly #entries = new Map<string, Map<Slot<unknown>, unknown>>();
  /** What the document keeps in slots — emptied when it is left. */
  readonly #document = new Map<Slot<unknown>, unknown>();

  constructor(options: NavigatorOptions) {
    const { initialPage, render, window: win = globalThis.window, cacheSize = DEFAULT_PAGE_CACHE_SIZE, features = [] } = options;

    this.#render = render;
    const ask = options.confirm ?? nativeConfirm(win);
    const nav = this;
    const core = {
      navigator: this as Navigator,
      window: win,
      options,
      initial: initialPage,
      // One entry per history entry — never one on screen, and what an entry is used together with (beneath a layer) stays with it.
      cache: new LruMap<string, CachedEntry>(cacheSize, {
        pinned: () => new Set([core.key!, ...this.#all('pinned').flat()]),
        together: (key) => [...(this.#entries.get(key) ?? [])].flatMap(([slot, value]) => [...(slot.along?.(value) ?? [])]),
        forget: (key) => core.forget(key),
      }),
      scroll: new ScrollMemory(win),
      history: new HistoryWriter(win),
      get once() {
        return core.document(ONCE);
      },
      get flash() {
        return core.document(FLASH);
      },
      get inbox() {
        return core.document(INBOX);
      },
      get held() {
        return core.document(HELD);
      },
      key: undefined as string | undefined,
      left: false,
      started: false,
      transitioning: false,
      get layers(): readonly Layer[] {
        return nav.#extras().layers ?? [];
      },
      on: (name, hook) => {
        // A new list each time: a hook loop under way (a visit waiting for its guard's answer) runs the hooks it started with.
        const hooks = (this.#hooks[name] ?? []) as object[];
        const order = this.#order;

        this.#orders.set(hook, order);
        let at = hooks.length;

        while (at > 0 && this.#orders.get(hooks[at - 1]!)! > order) at--;
        this.#hooks[name] = [...hooks.slice(0, at), hook, ...hooks.slice(at)] as never;

        return () =>
          void (this.#hooks[name] = (this.#hooks[name] as object[] | undefined)?.filter((other) => other !== hook) as never);
      },
      fire: (name, ...args) => void this.#all(name, ...args),
      entry: (slot, key = core.key!) => {
        let slots = this.#entries.get(key);

        if (!slots) this.#entries.set(key, (slots = new Map()));

        return held(slots, slot);
      },
      peek: (slot, key) => this.#entries.get(key)?.get(slot) as never,
      forget: (key, slot) => {
        const slots = this.#entries.get(key);

        if (slot) {
          if (slots?.has(slot)) emptySlot(slot, slots.get(slot) as never);
          slots?.delete(slot);
        } else if (slots) {
          emptySlots(slots);
          this.#entries.delete(key);
        }
      },
      document: (slot) => held(this.#document, slot),
      top: () => this.#first('top') ?? core.key!,
      ownerOf: (key, back) => mintOwner(key, back, this),
      declared: (component) => this.#first('declared', component) ?? Promise.resolve(undefined),
      blocking: (leaving, ignore = []) => this.#all('unsaved', leaving, ignore).flat(),
      mayLeave: async (leaving, asked = { ignored: [] }, gone = () => core.left, message = DEFAULT_LEAVE_MESSAGE) => {
        for (let questions = 0; ; questions++) {
          const { ignored } = asked;

          if (ignored === true) return true;
          const blocking = core.blocking(leaving, ignored);

          if (blocking.length === 0) return true;
          if (questions === MAX_LEAVE_QUESTIONS) return false;
          // Before asking: whoever reads it meanwhile (the answer of the visit) must not ask about these again.
          asked.ignored = [...ignored, ...blocking];
          if (!(await core.ask({ kind: 'leave', message: blocking[0]!.message ?? message })) || gone()) return false;
        }
      },
      ask: async (request) => {
        try {
          return accepted(request, await ask(request));
        } catch {
          return false;
        }
      },
      render: (page, renderOptions) => {
        if (renderOptions.placeholder) this.#placeholder = {};

        return this.#render(page, renderOptions);
      },
      draw: async (page, drawOptions, visitSignal) => {
        await this.#draw(page, drawOptions);
        // A render dropped as stale leaves the messages in the inbox: they fire with the page that lands.
        if (drawOptions.signal?.aborted) return;
        // A token that is not the visit waiting (none waits, or another) counts as no token: what waits fires once nothing waits.
        if (visitSignal === undefined || visitSignal.aborted || this.#awaited !== visitSignal) return this.#flushFlashWhenIdle();
        this.#handOff(visitSignal);
        this.#flushFlash();
      },
      paint: (key, page) => (this.#hooks.paint ?? []).reduce((shown, paint) => paint(key, shown), page),
      setPage: (page) => this.#setPage(page),
      leave: () => this.#leave(),
      emit: this.#events.emit.bind(this.#events),
      request: (visit, callbacks, task) => this.#request(visit, callbacks, task),
      send: (url, init, onProgress) => this.#send(url, init, onProgress),
      read: (response, readOptions, visit, callbacks) => this.#read(response, readOptions, visit, callbacks),
      fetchPage: (url, headers, signal) => this.#fetchPage(url, headers, signal),
      foreign: (response) => isForeign(response, this.#core.window),
      flushFlashWhenIdle: () => this.#flushFlashWhenIdle(),
      pendingChanged: () => notify(this.#visitingListeners),
      visit: (from, url, visitOptions) => this.#visit(from, url, visitOptions),
      show: (page, history, showOptions, visitSignal) => this.#show(page, history, showOptions, visitSignal),
      restorePage: (page, key, position, visitSignal) => this.#restorePage(page, key, position, visitSignal),
      remounted: () => void (this.#mounted = {}),
      traverse: (state, own) => this.#traverse(state, own),
      own: () => this.#first('own') === true,
    } satisfies Partial<NavigatorCore> as Partial<Writable<NavigatorCore>> as Writable<NavigatorCore>;

    this.#core = core;
    core.version = initialPage.version ?? null;
    core.packageEntry = initialPage.entry ?? null;
    core.documentChange = new DocumentChange(core);
    // What the adapter attaches from the start (a deep link's layers take theirs from `initial`, until the history is taken over).
    for (const feature of features) this.use(feature);
    // Development only: without the Navigation API, the History fallback follows Back/Forward — it must be there before the
    // first entry is written.
    if ((process.env.NODE_ENV === 'development' || process.env.NODE_ENV === 'test') && !win.navigation && !this.#has('history')) {
      console.warn(
        '[marmeon:C13] This browser has no Navigation API, and the History fallback is not attached — the navigator writes its entries, but nothing follows Back/Forward. ' +
          'Load it before the navigator is made and pass it with the features: features: [await loadHistoryFallback()] (createMarmeonApp does).',
      );
    }

    // The first page's flash messages fire once the app has started — never kept with the page.
    const { layers: _layers, ...withFlash } = initialPage;
    const page = this.#collect(withFlash);

    core.page = page;
    core.props = new PropLoader(core, page, initialPage.streamedProps ?? []);
    // Development only: the devtools' bar attaches to the navigator (`__MARMEON_DEVTOOLS_HOOK__`, set by its client,
    // which the Vite dev server alone serves) — a production build drops this line.
    if (process.env.NODE_ENV === 'development' || process.env.NODE_ENV === 'test')
      (globalThis as DevtoolsGlobal).__MARMEON_DEVTOOLS_HOOK__?.navigator?.(this);
  }

  /**
   * Attaches a feature: its setup runs once per navigator — the first call — and what it returned comes back on every
   * call. What adapters use of a feature they get from here (`useFeature(islands)` in React).
   */
  use<API>(handle: FeatureHandle<API>): API {
    const feature = featureOf(handle);

    if (!this.#features.has(feature)) {
      const outer = this.#order;

      this.#order = feature.order ?? Infinity;
      try {
        this.#features.set(feature, feature.setup(this.#core));
      } finally {
        this.#order = outer;
      }
    }

    return this.#features.get(feature) as API;
  }

  /**
   * Attaches a feature whose code loads on first use — `navigator.load(loadLayers)`: its chunk is fetched once,
   * then it is attached like `use` (idempotent). Rejects when the chunk cannot load (offline, gone after a deployment).
   */
  async load<API>(loader: () => Promise<Feature<API>>): Promise<API> {
    const feature = await loader();

    this.#loaded.set(loader, feature);

    return this.use(feature);
  }

  /**
   * A feature `load` loaded already — attached, its API at once (no waiting for a promise: what a hovered link does next must
   * happen before the click it leads to); undefined before.
   */
  loaded<API>(loader: () => Promise<Feature<API>>): API | undefined {
    const feature = this.#loaded.get(loader);

    return feature && this.use(feature as Feature<API>);
  }

  /** The page on screen — under the layers, when some are open. */
  get page(): PageObject {
    return this.#core.page;
  }

  /** The layers on screen over the page, bottom first. */
  get layers(): readonly Layer[] {
    this.#adopt();

    return this.#core.layers;
  }

  /** @internal how many pages are kept in memory (tests). */
  get cachedPages(): number {
    return this.#core.cache.size;
  }

  /** Where the regions of the page on screen live — for the adapter's first page (later ones come with `render`). */
  get regionOwner(): RegionOwner {
    this.#adopt();

    return this.#core.owner;
  }

  /**
   * A deferred group of the first page, as the server streamed it with the document — `null` when it did not
   * arrive (it failed on the server, or the adapter rendered its part in the browser): then it is asked for, as without
   * streaming. It lands once the document has finished streaming: an update of the page while an island of it is still
   * streaming would make the adapter render that island in the browser — and load it again.
   */
  async receiveStreamed(group: string, streamed: DeferredResult | null): Promise<void> {
    this.#adopt();
    await this.#core.props.receiveStreamed(group, streamed);
  }

  /**
   * Takes over the history (Back/Forward, scroll restoration, the back/forward cache). Returns the function
   * that stops it.
   */
  start(): () => void {
    const core = this.#core;
    const restored = this.#adopt();

    // The navigator restores scroll positions itself — the browser's would apply before the page is rendered.
    if (core.window.history.scrollRestoration !== undefined) core.window.history.scrollRestoration = 'manual';
    // A reload or a session restore keeps the entry: back to where it was.
    if (restored) core.scroll.apply(core.scroll.of(restored));
    // The first render is on screen — now the props it was sent without (the layers' too).
    core.props.load();
    this.#all('deferred');
    // Back/Forward and the navigator's own commits: the Navigation API's `navigate` — without it, the History fallback
    // feature follows `popstate` (it is attached before, `loadHistoryFallback`).
    core.window.navigation?.addEventListener('navigate', this.#onNavigate);
    core.window.addEventListener('pageshow', this.#onPageShow);
    // Capturing: scroll events of elements do not bubble, but pass the window on their way down.
    core.window.addEventListener('scroll', this.#onScroll, { capture: true, passive: true });
    core.started = true;
    this.#all('started');
    this.#flushFlashWhenIdle();

    return () => {
      core.started = false;
      core.window.navigation?.removeEventListener('navigate', this.#onNavigate);
      core.window.removeEventListener('pageshow', this.#onPageShow);
      core.window.removeEventListener('scroll', this.#onScroll, { capture: true });
      this.#all('stopped');
      core.scroll.cancelSave();
    };
  }

  /**
   * Follows the page on screen: `listener` runs whenever it changes — a visit landed, Back/Forward, props merged in.
   * Returns the function that stops it.
   */
  subscribe(listener: (page: PageObject) => void): () => void {
    this.#pageListeners.add(listener);

    return () => void this.#pageListeners.delete(listener);
  }

  /**
   * Listens to the events of every request (a progress bar, logging) — and to the flash messages answers deliver
   * (`on('flash', …)`). Returns the function that stops listening.
   */
  on<E extends VisitEvent>(event: E, listener: VisitEvents[E]): () => void {
    if (event === 'flash') return this.#core.flash.listen(listener as FlashListener);

    return this.#events.on(event as Exclude<E, 'flash'>, listener as VisitEvents[Exclude<E, 'flash'>]);
  }

  /**
   * The flash messages of one key — each once, from now on, and those nobody heard yet at once: `useFlash('toast', …)`.
   * Returns the function that stops listening.
   */
  onFlash(key: FlashKey, listener: (message: FlashMessage) => void): () => void {
    return this.#core.flash.listen(listener, key);
  }

  /** The visit under way in the foreground, or undefined (`data-pending`, `usePending`). */
  get visiting(): Visit | undefined {
    return this.#visiting;
  }

  /** Follows {@link visiting} — and {@link isPending}. Returns the function that stops it. */
  subscribeVisiting(listener: () => void): () => void {
    this.#visitingListeners.add(listener);

    return () => void this.#visitingListeners.delete(listener);
  }

  /**
   * Whether a request of route `name` is under way — a visit (`<Link route>`, a route form) or what a feature has under way
   * (an action, when the actions feature is attached) — `usePending`.
   */
  isPending(name: string): boolean {
    return this.#visiting?.name === name || this.#first('pending', name) === true;
  }

  /**
   * Asks the user — what `confirm` of a visit or an action does: resolves with yes or no. A type-to-confirm question
   * (`prompt`) is a yes only when exactly that text was typed.
   */
  confirm(confirm: Confirm): Promise<boolean> {
    return this.#core.ask(confirmRequest(confirm));
  }

  /** Whether a guard would ask before leaving now (unsaved changes anywhere on screen — `navigator.use(guard).add(…)`). */
  isGuarded(): boolean {
    return this.#core.blocking(() => true).length > 0;
  }

  // -- The core ---------------------------------------------------------------------------------------------------------

  /**
   * The current page again from the server (fresh props), keeping scroll position and component state. `data`
   * goes into the query string — `reload({ data: { cursor }, only: ['people'], preserveUrl: true })` loads more.
   */
  reload(options: Omit<VisitOptions, 'method'> = {}): Promise<PageObject | undefined> {
    // The page's URL — not the window's: under a layer, the window shows the layer's.
    return this.visit(atOrigin(this.#core.page.url, this.#core.window), {
      replace: true,
      preserveScroll: true,
      preserveState: true,
      ...options,
    });
  }

  /** Where a postponed new build loads — undefined while none is waiting. For "a new version is available". */
  get newVersion(): string | undefined {
    return this.#core.documentChange.newVersion;
  }

  /** Follows {@link newVersion}. Returns the function that stops it. */
  subscribeNewVersion(listener: () => void): () => void {
    return this.#core.documentChange.subscribe(listener);
  }

  /** Loads the new build now — a full load of the page on screen (or where the postponed one was going). */
  reloadForNewVersion(): void {
    this.#core.documentChange.reloadNow();
  }

  /**
   * Resolves with the page the visit ended on — undefined if it did not end on a page: the browser took over,
   * a newer visit replaced it (`onCancel`), or it failed (`onException`). It never rejects for a failed request.
   * A visit whose page or dialog was replaced while a question about it was open (`confirm`, the navigation guard) resolves
   * with undefined too; before its request, no event fires. A visit overtaken before it sent resolves with undefined without
   * `onCancel`. A background visit (`async`) is still sent after a yes. A page is no proof of a save: a rejected form
   * and a write a middleware turned away end on one too — use `onSuccess`.
   */
  async visit(url: string, options: VisitOptions = {}): Promise<PageObject | undefined> {
    return this.#visit(undefined, url, options);
  }

  // -- The hooks of the features ------------------------------------------------------------------------------------------

  /** What every hook `name` returns, in order — an event's (all run). */
  #all<K extends FeatureHook>(name: K, ...args: Parameters<FeatureHooks[K]>): ReturnType<FeatureHooks[K]>[] {
    return (this.#hooks[name] ?? []).map((hook) => (hook as (...args: unknown[]) => ReturnType<FeatureHooks[K]>)(...args));
  }

  /** The first result of hook `name` that is not undefined — a pipeline hook's (the feature that takes it). */
  #first<K extends FeatureHook>(
    name: K,
    ...args: Parameters<FeatureHooks[K]>
  ): Exclude<ReturnType<FeatureHooks[K]>, void> | undefined {
    for (const hook of this.#hooks[name] ?? []) {
      const result = (hook as (...args: unknown[]) => unknown)(...args);

      if (result !== undefined) return result as Exclude<ReturnType<FeatureHooks[K]>, void>;
    }

    return undefined;
  }

  /** What the features contribute to a render (the layers on screen). */
  #extras(): Partial<RenderOptions> {
    return Object.assign({}, ...this.#all('extras'));
  }

  // -- The visit pipeline -----------------------------------------------------------------------------------------------

  /**
   * A visit — of the page (`from` undefined) or of a layer over it. Where its answer goes: a page replaces the page (and
   * the layers go) — unless a feature takes it (a layer's answer opens over the level it came from, a reload of the page under
   * the layers lands there); a layer's request that the server answers with `closeLayer()` closes it.
   */
  async #visit(from: LayerControl | undefined, url: string, options: VisitOptions): Promise<PageObject | undefined> {
    this.#adopt();
    const core = this.#core;
    const {
      method = 'get',
      data,
      replace = false,
      preserveScroll = false,
      headers = {},
      async: background = false,
      preserveUrl = false,
    } = options;
    const preserveState = options.preserveState ?? method !== 'get';

    // Nothing but http(s) is visited or loaded — a `javascript:` or `data:` address from a link, a redirect or app code does nothing.
    const target = navigable(url, core.window.location.href);

    if (!target) return undefined;
    const current = from ? from.layer.page : core.page;
    // A partial reload names the page (or layer) it reloads: the server sends only some props when it renders that one.
    const partial = options.only !== undefined || (options.except?.length ?? 0) > 0 ? current.component : undefined;
    const level = from ? from.layer.depth : 0;
    const sameUrl = target.pathname + target.search === current.url;
    const inPlace = partial !== undefined || replace || preserveUrl;
    // No page change: in the background, a partial reload, "load more", a reload of the same page.
    const keeps = background || preserveUrl || partial !== undefined || (preserveState && sameUrl);
    // A dialog keeps its state only when the answer lands in place: any other GET is a step of its own, a new layer.
    const keepsState = preserveState && (from === undefined || inPlace || method !== 'get');
    // Whether it expects to take the state of level `at`, so it asks about it before it goes. A visit that keeps the page and its
    // state takes none; one in the background asks nobody, its answer is dropped instead.
    const leaving = (at: number): boolean => {
      if (background || (keeps && keepsState)) return false;
      if (options.layer === true) return at > level;
      // The page reloading in place: the dialogs over it stay.
      if (from === undefined && (partial !== undefined || preserveUrl || (replace && sameUrl))) return at === 0;

      return at >= level;
    };
    // Taken before anything is awaited: the places the visit is sent from — the page mounted, and the one being drawn, whose
    // draw may still be dropped. One in the background ends only with the document: no newer visit supersedes it.
    const sentFrom = [this.#mounted, this.#mounting];
    const gone = () => core.left || (!background && (from ? from.layer.closed : !sentFrom.includes(this.#mounted)));
    const pending: PendingVisit = {
      options,
      method,
      target,
      from,
      layer: from !== undefined || options.layer === true,
      keeps,
      leaving,
      gone,
      ignored: options.ignoreGuards ?? [],
      url: '',
      partial: partial !== undefined,
      takes: false,
      turnedAway: undefined,
    };

    // Its own confirmation first — the core asks, whatever features are attached: a no sends nothing.
    if (options.confirm !== undefined && (!(await core.ask(confirmRequest(options.confirm))) || gone())) return undefined;
    // A feature may stop it (unsaved changes) — asking only when one is concerned: otherwise it starts at once (in the
    // same task).
    for (const hook of this.#hooks.visit ?? []) {
      let go = hook(pending);

      if (go instanceof Promise) {
        go = await go;
        if (gone()) return undefined;
      }

      if (go === false) return undefined;
    }

    // What the guard asked about is not asked again, whatever the answer takes — one that holds only after it went is asked,
    // only in a visit that is no page change.
    const { ignored } = pending;

    // A view transition: its code before the visit starts — the first time (a chunk of its own; one that cannot load: none).
    const turn = ++this.#turns;

    if (options.viewTransition ?? core.options.viewTransition) {
      await this.load(loadViewTransitions).catch(() => undefined);
      // No question lies between, so no decision of the user's: a later sender wins, and a closed dialog ends its visit — also
      // one an older visit's page closed. That page landing does not end a visit of the page.
      if (core.left || (!background && (from?.layer.closed || this.#sent > turn))) return undefined;
    }

    // A full load takes every level: to another site (visits only ever read answers of this one), or to a new build that was
    // postponed — on the user's next visit then (a GET — a form is never thrown away). Guards not passed yet ask first; in the
    // background the visit is dropped.
    const elsewhere = target.origin !== core.window.location.origin;

    if (elsewhere || (core.documentChange.newVersion !== undefined && !background && method === 'get')) {
      const may = this.#mayTake(() => true, pending, gone);

      if (may !== true && !(await may)) return undefined;
      // A document left already loads nothing else.
      if (core.left) return undefined;
      this.#all('unload');
      this.#away(target.href);

      return undefined;
    }

    // A visit that is no page change (`keeps`) passed guards only.
    const asked = keeps ? () => false : pending.leaving;
    // What a full load the server asks for (a new build) passes: every guard after a plain page change, which asked about every
    // level — else those passed before the request.
    const consented =
      ignored === true || (!keeps && level === 0 && options.layer !== true && !(replace && sameUrl)) ? true : ignored;

    // A write changes what pages fetched ahead show: none of them is used after it.
    if (method !== 'get') this.#all('write');

    const request = buildRequest(target, method, data);

    pending.url = request.url;
    // A layer's request: sent as one — and the layers' code, when it is not here yet, loads beside it.
    if (pending.layer) {
      request.headers[REGION_HEADER] = 'layer';
      void this.#layers(true);
    }

    // A plain GET visit — it may take a page fetched ahead (or wait for its request, still under way).
    pending.takes = method === 'get' && partial === undefined && Object.keys(headers).length === 0;
    // What the features add to it: a page fetched ahead, an instant visit's placeholder, a form's ghost row.
    const parts = this.#all('start', pending).filter(Boolean) as VisitPart[];
    // A form's optimistic patches — of the page, a layer or an island: shown while it is under way. The core applies them,
    // whatever is attached: each target keeps its own (the page's are the optimistic feature's, attached where they are made).
    const patched = applyPatches(listOf(options.optimistic));
    const prefetched = parts.find((part) => part.page)?.page;
    const named = options.name !== undefined ? { name: options.name } : {};
    const visit: Visit = background
      ? { url: request.url, method, async: true, ...named }
      : { url: request.url, method, ...named };
    // An async visit lands only on the page (or the layer) it started from.
    const fromKey = core.key;
    // Development only: a plain GET visit with nothing to show meanwhile — no placeholder, nothing fetched ahead — is timed.
    const timed =
      (process.env.NODE_ENV === 'development' || process.env.NODE_ENV === 'test') &&
      pending.takes &&
      !keeps &&
      !pending.layer &&
      !options.instant &&
      !prefetched;
    const startedAt = timed ? performance.now() : 0;

    if (!background) this.#sent = turn;

    try {
      return await this.#request(visit, options, async (signal, onProgress) => {
        for (const part of parts) part.sending?.(signal);
        let page = prefetched ? await untilAborted(prefetched, signal) : undefined;

        if (!page) {
          if (signal.aborted) return undefined;
          // What the write and a page asked for after it send alike.
          const shared = {
            ...Object.assign({}, ...parts.map((part) => part.headers)),
            ...(partial === undefined ? {} : partialReloadHeaders(partial, options.only, options.except)),
            ...headers,
          } as Record<string, string>;
          let response = await this.#send(
            request.url,
            {
              method,
              headers: { ...request.headers, ...(method === 'get' ? {} : { [TURNED_AWAY_HEADER]: '1' }), ...shared },
              body: request.body,
              signal,
            },
            onProgress,
          );
          // A middleware turned the write away: its answer names the page, which is asked for here, as `fetch` follows a redirect.
          const address = method === 'get' ? undefined : turnedAwayTo(response, core.window);
          const followed = address !== undefined && !signal.aborted;

          if (followed) {
            pending.turnedAway = address;
            response = await this.#send(address, {
              method: 'get',
              headers: { ...shared, ...(pending.layer ? { [REGION_HEADER]: 'layer' } : {}) },
              signal,
            });
          }

          // Left meanwhile (a 409 of a request in the background: signed out): the answer is not read — nothing of it is taken.
          if (signal.aborted) return undefined;
          // What answers a layer's request — a layer, its close — needs the layers' code.
          if (pending.layer && !(await this.#needLayers(signal, request.url))) return undefined;
          const answered = this.#first('response', response, pending, visit, signal);

          if (answered) return answered;
          // An answer that makes the browser load another document (another site, no page) takes every level: the ones the
          // visit did not ask about ask now — a plain page visit asked about all of them before it went. A dialog that closed
          // while its request was out, or while the question was open, gets no answer: closing it does not abort its request.
          const dropped = () => signal.aborted || core.left || from?.layer.closed === true;
          const leave = async () => !dropped() && (await this.#mayTake((at) => !asked(at), pending, dropped)) && !dropped();

          page = await this.#read(response, { replace, failed: true, followed, consented, leave }, visit, options);
        }

        if (!page || signal.aborted) return undefined;
        // The server answered with a layer (it may, to any visit) and nothing loaded the layers yet: their code
        // first — never shown as a page, never dropped.
        if (page.layer && !(await this.#needLayers(signal, page.url))) return undefined;
        // A layer that closed while its visit was out (Escape mid-request) gets no answer: it would open the layer again. A
        // request in the background also lands only where it started (the document still here, the page it started from).
        const lost = () =>
          signal.aborted ||
          (background && (core.left || core.key !== fromKey || core.transitioning)) ||
          from?.layer.closed === true;

        if (lost()) return undefined;
        // The answer may take more off the screen than the visit asked about before it went: a reload that keeps the page and its
        // state and a background request asked nobody, a dialog's request only about the dialog. A redirect elsewhere (`back()`
        // without a Referer lands on `/`) asks now, before anything of it lands; in the background it is dropped instead.
        const takes = takenBy(
          page,
          {
            current,
            from,
            level,
            partial: partial !== undefined,
            inPlace,
            keepsState,
            layers: core.layers.length,
            url: request.url,
          },
          core.window.location.href,
        );
        let may = this.#mayTake((at) => takes(at) && !asked(at), pending, lost);

        if (may !== true) {
          if (may instanceof Promise) may = await may;
          // The visit's layer may have closed meanwhile.
          if (!may || lost()) return undefined;
        }

        // The answer replaces what the parts and the patches showed — in the same render (the server's props then, or its errors).
        for (const part of parts) part.landed?.();
        for (const [target, ids] of patched) target.settle(ids, false, { quiet: true });
        // Some props of the same page (or layer): into the ones it has. (Another page — a redirect to the login — came in full.)
        if (partial !== undefined && page.component === partial && current.component === partial)
          page = mergePage(current, page, options.reset);
        // The URL — and so the query state — stays the one of the page on screen.
        if (preserveUrl) page = withQueryOf({ ...page, url: current.url }, current);
        const shown = await this.#place(
          from,
          page,
          {
            method,
            replace,
            preserveScroll,
            preserveState,
            preserveUrl,
            partial: partial !== undefined,
            hash: preserveUrl ? '' : target.hash,
          },
          signal,
        );

        if (timed && shown && performance.now() - startedAt > SLOW_VISIT_MS) {
          const where = options.name ?? page.route ?? target.pathname;

          if (!this.#slowVisits.has(where)) {
            this.#slowVisits.add(where);
            console.warn(
              `[marmeon:C14] The visit to ${where} took ${Math.round(performance.now() - startedAt)} ms with nothing new on screen — give its view a placeholder and the link \`instant\`, or prefetch it. See docs/navigation.md#instant-visits`,
            );
          }
        }

        if (shown) {
          const errors = validationErrors(shown);

          // A turned-away write lands on a page that is not its answer: its `errors` count only when they hold a message.
          if (errors && (!pending.turnedAway || Object.keys(firstErrors(shown)).length > 0))
            this.#events.emit('error', options.onError, errors, visit);
          else if (!pending.turnedAway) this.#events.emit('success', options.onSuccess, pageInfo(shown), visit);
        }

        return shown;
      });
    } finally {
      // Failed, cancelled, or the browser took over: nothing of the parts stays (the placeholder gone), the patches roll back.
      for (const part of parts.reverse()) part.end?.();
      rollBack(patched);
    }
  }

  /** Where a visit's answer goes — see {@link Navigator.#visit}: a feature takes it (layers), anything else is the page. */
  async #place(
    from: LayerControl | undefined,
    page: PageObject,
    options: PlaceOptions,
    signal: AbortSignal,
  ): Promise<PageObject | undefined> {
    const placed = this.#first('place', from, page, options, signal);

    if (placed) return placed;
    const { method, replace, preserveScroll, preserveState, preserveUrl, hash } = options;
    // Redirected back to the same URL (a failed form), or kept the URL ("load more"): replace, don't stack history entries.
    const sameUrl = page.url === this.#core.window.location.pathname + this.#core.window.location.search;
    const history = replace || preserveUrl || (method !== 'get' && sameUrl) ? 'replace' : 'push';

    return this.#show(page, history, { preserveScroll, preserveState, hash }, signal);
  }

  /**
   * The entry the document was loaded into gets a key, and its page goes into the cache — with the layers it came with (a
   * deep link): the page under them has no entry of its own then, the entry is the top layer's. Returns a restored entry.
   */
  #adopt(): HistoryState | undefined {
    const core = this.#core;

    if (core.key !== undefined) return undefined;
    const state: unknown = core.history.state;
    // A reload or session restore keeps the entry's key (and scroll); the page itself came fresh from the server.
    const restored = isHistoryState(state) ? state : undefined;
    const key = restored?.key ?? newKey();
    const position = restored ? core.scroll.of(restored) : TOP;
    // A deep link (a layer's URL): the layers take the entry — the page under them gets a key of its own, in memory only.
    const pageKey = this.#first('adopt', key, position) ?? key;

    if (
      (process.env.NODE_ENV === 'development' || process.env.NODE_ENV === 'test') &&
      pageKey === key &&
      core.initial?.layers?.length
    ) {
      console.warn(
        '[marmeon:C8] The document is a layer’s URL (a deep link, a reload), but the layers were not attached before the navigator took over the history — ' +
          'the page beneath shows without them. Attach them before the first render: await navigator.load(loadLayers) (createMarmeonApp does).',
      );
    }

    core.initial = undefined;
    core.key = pageKey;
    core.owner = core.ownerOf(pageKey);
    core.props.adopt(pageKey, core.page);
    core.cache.set(pageKey, { page: core.page });
    if (pageKey === key) core.history.replace(entry(core.page, key, position), core.window.location.href);

    return restored;
  }

  async #show(
    page: PageObject,
    history: 'push' | 'replace',
    { preserveScroll, preserveState, hash }: { preserveScroll: boolean; preserveState: boolean; hash: string },
    visitSignal?: AbortSignal,
  ): Promise<PageObject | undefined> {
    const core = this.#core;
    const drawing = this.#startDrawing();
    const signal = visitSignal ? AbortSignal.any([visitSignal, drawing.signal]) : drawing.signal;

    // Back restores where the page being left was scrolled to.
    if (history === 'push') this.#save();
    core.scroll.cancelSave();
    core.transitioning = true;
    const keep = preserveState && page.component === core.page.component;
    // The entry being left (or replaced): the top layer's, when layers are open — a page replaces them too.
    const top = core.top();
    const mounting = keep ? undefined : {};

    if (mounting) this.#mounting = mounting;
    // The entry the page goes into: a new one, or the one on screen (then its optimistic patches still show over the answer).
    const key = history === 'push' ? newKey() : top;
    // The page's islands: those of the page on screen when its state is kept (the same component — a partial reload, a
    // sort link): replaced in place, they stay; pushed, the new entry starts with a copy. Any other page starts empty — an
    // entry replaced by it forgets what it kept.
    let owner = core.owner;

    if (history === 'push' || !keep || top !== core.key) {
      // Before the draw on purpose: the new owner must start without the slots the entry kept (a stale replace has dropped them already).
      if (history === 'replace') core.forget(key);
      owner = core.ownerOf(key);
      if (keep) this.#all('carry', core.owner, owner);
    }

    try {
      try {
        // In a view transition's update when one runs — the history entry and the scroll follow once it is in.
        await this.#draw(core.paint(key, page), { preserveState, owner, layers: [], signal }, history, keep);
      } catch {
        if (owner !== core.owner) owner.close();
        // A newer visit (or Back) has the screen: this page's code failing changes nothing for it.
        if (signal.aborted) return undefined;
        // The page's code could not be loaded (a chunk gone after a deployment, offline): the browser loads it.
        this.#away(page.url);

        return undefined;
      }

      // Its code came in after a newer visit, Back/Forward or leaving the document took over: nothing of this page is written.
      if (signal.aborted) {
        if (owner !== core.owner) owner.close();

        return undefined;
      }

      // What its answer brought (and what waited for it) fires over the new page — unless a newer visit waits for its own.
      if (this.#mayFire(visitSignal)) {
        if (visitSignal) this.#handOff(visitSignal);
        this.#flushFlash();
      }

      const arrived = preserveScroll ? core.scroll.current() : TOP;

      core.key = key;
      core.history[history](entry(page, key, arrived), page.url + hash);
      this.#all('page');
      core.scroll.set(key, arrived);
      core.cache.set(key, { page });
      this.#switchOwner(owner, mounting);
      this.#setPage(page);
      if (!preserveScroll) core.scroll.apply(TOP);
      if (hash) core.window.document?.getElementById(decodeURIComponent(hash.slice(1)))?.scrollIntoView();
      core.props.load();

      return page;
    } finally {
      // Dropped or failed: that page never mounts.
      if (this.#mounting === mounting) this.#mounting = undefined;
      this.#endDrawing(drawing);
    }
  }

  /** A page render begins: the one under way (its answer is stale now) is aborted. */
  #startDrawing(): AbortController {
    this.#drawing?.abort();

    return (this.#drawing = new AbortController());
  }

  /** The render `drawing` is done — it was the last one started, nothing is drawing any more. */
  #endDrawing(drawing: AbortController): void {
    if (this.#drawing !== drawing) return;
    this.#drawing = undefined;
    this.#core.transitioning = false;
    // What waited while it drew (a revalidation's messages, an action's): fired now — the inbox unless a visit's answer is on its
    // way, what actions held unless a visit is under way. Needed when a Back that only changes layers cut the draw short: it starts
    // no draw of its own, and nothing else fires what waited.
    this.#flushFlashWhenIdle();
  }

  // -- Back/Forward -----------------------------------------------------------------------------------------------------

  /**
   * The entry being left keeps where it was scrolled to (under an instant visit's placeholder: where it was before it showed) —
   * written again as a whole: another script's `history.replaceState` erases the Navigation API's state of an entry.
   */
  #save(): void {
    const core = this.#core;
    const top = core.top();
    const leaving = this.#first('position') ?? core.scroll.current();

    core.scroll.set(top, leaving);
    core.history.replace(this.#first('state', top, leaving) ?? entry(core.page, top, leaving), core.window.location.href);
  }

  /**
   * The Navigation API's `navigate`: the navigator's own commits (its `info`: the URL changes, nothing loads), and
   * Back/Forward to its own entries (same-document, a state of its own) — nothing else: a plain link, a form, another site, an
   * entry without its state (a fragment's, another script's — never shown from what it holds) stay the browser's.
   * Back/Forward to the entry on screen (a fragment's that kept its state; the guard going back to it) changes nothing.
   */
  readonly #onNavigate = (event: Event): void => {
    const navigate = event as unknown as NavigateEvent;
    const core = this.#core;

    if (navigate.info === OWN) return navigate.intercept(MANUAL);
    // WebKit leaves a traversal's destination without its state; the entry it goes to has it (same entry, same invariant).
    const state: unknown =
      navigate.destination.getState() ??
      (navigate.navigationType === 'traverse' ? core.history.entryState(navigate.destination.key) : undefined);

    if (
      navigate.navigationType !== 'traverse' ||
      !navigate.canIntercept ||
      core.left ||
      !isHistoryState(state) ||
      state.key === core.top()
    )
      return;
    // A traversal a feature caused itself (a layer closing by going back): the visit under way is not cancelled by it.
    const own = this.#first('own') === true;

    // A feature takes it (the guard cancels it, or goes back when it cannot be cancelled).
    if (this.#first('navigate', navigate, state, own)) return;
    if (!core.transitioning) this.#save();
    // The browser's loading indicator shows while it runs (`navigation.transition`) — long only when the server is asked.
    navigate.intercept({ ...MANUAL, handler: () => this.#traverse(state, own) });
  };

  /** Back/Forward to an entry of this navigator — from the Navigation API (`navigate`) or the History fallback (`popstate`). */
  async #traverse(state: HistoryState, own: boolean): Promise<void> {
    const core = this.#core;

    if (!own) this.#sent = ++this.#turns;
    if (state.layer) {
      const loading = this.#layers();

      if (loading !== true) {
        // A layer's entry, and the layers' code is not here (the document was loaded since): it loads first, then the
        // entry is followed — unless Back/Forward went on meanwhile. The visit under way is left, as by any Back.
        this.#inFlight?.abort();
        const loaded = await loading;
        const now: unknown = core.history.state;

        if (core.left || !isHistoryState(now) || now.key !== state.key) return;
        // Like a page's code that cannot load: the browser loads the entry.
        if (!loaded) return this.#away();
      }
    }

    // A feature takes it (a layer closing by going back, tab sync: an entry of another epoch); others follow it (an instant visit ends).
    if (this.#first('popState', state, own)) return;
    if (!own) {
      this.#inFlight?.abort();
      this.#drawing?.abort();
    }

    // A save still pending belongs to the entry just left; the browser already switched to the new one.
    core.scroll.cancelSave();
    const stack = this.#first('stack', state.key) ?? (core.cache.get(state.key) && { page: state.key });

    if (stack) return this.#arriveAt(state, stack, own);
    // The server is asked, and that request can fail or be overtaken without anything drawing: the placeholder holds the messages
    // no longer (while it runs, the visit under way holds what waits).
    this.#placeholder = undefined;
    this.#all('popped');
    if (!this.#first('restore', state)) await this.#restore(state.url, state.key, core.scroll.of(state));
  }

  /**
   * Back/Forward to an entry in memory: its page and what features put over it (layers). When it is the page on screen (a
   * layer closed by Back, opened again by Forward), only what is over it changes — the page is not rendered again, does not
   * scroll, and none of its deferred props or islands load again.
   */
  async #arriveAt(state: HistoryState, stack: EntryStack, own: boolean): Promise<void> {
    const core = this.#core;

    try {
      if (stack.page === core.key && !core.left) {
        const rearranged = this.#first('rearrange', stack, own);

        // Nothing over the page changes (no layers attached): nothing draws, so the placeholder holds the messages no longer.
        if (rearranged === undefined) this.#placeholder = undefined;
        await rearranged;

        return;
      }

      this.#all('page');
      const base = core.cache.peek(stack.page)!;

      core.key = stack.page;
      // The entry's islands come back with it, from memory — no request (but what their views declare reloads).
      const owner = core.ownerOf(stack.page, true);

      this.#switchOwner(owner, {});
      this.#setPage(base.page);
      this.#all('arrive', stack);
      await this.#arrive(base.page, core.scroll.of(state), owner);
      // Shown from memory at once — then what the views declare reloads in the background.
      if (!own && core.key === stack.page) this.#all('restored', base.page, stack.page);
    } finally {
      this.#all('popped');
    }
  }

  /**
   * Renders a page of the history and scrolls to where it was. `visitSignal`: the visit whose answer this shows; its messages fire
   * with it.
   */
  async #arrive(page: PageObject, position: Scroll, owner: RegionOwner, visitSignal?: AbortSignal): Promise<void> {
    const core = this.#core;
    const drawing = this.#startDrawing();

    core.transitioning = true;
    try {
      await this.#draw(core.paint(core.key!, page), { preserveState: false, owner, signal: drawing.signal }, 'traverse');
      // Another entry (or a visit) took the screen meanwhile: its scroll and its props are the ones that count.
      if (drawing.signal.aborted) return;
      // Back/Forward fires what waits unless a visit still waits for its answer. A restore's answer (`visitSignal`) fires as that visit's page.
      if (this.#mayFire(visitSignal)) {
        if (visitSignal) this.#handOff(visitSignal);
        this.#flushFlash();
      }

      core.scroll.apply(position);
      core.props.load();
      this.#all('deferred');
    } catch {
      if (!drawing.signal.aborted) this.#away();
    } finally {
      this.#endDrawing(drawing);
    }
  }

  /** Back/Forward to an entry whose page is not in memory: the server decides what it shows now. */
  async #restore(url: string, key: string, position: Scroll): Promise<void> {
    const visit: Visit = { url, method: 'get' };

    await this.#request(visit, {}, async (signal) => {
      let response: Response;

      try {
        response = await this.#send(url, { method: 'get', headers: {}, signal });
      } catch (error) {
        if (signal.aborted) throw error;
        // The server cannot be asked (offline): let the browser load the entry itself.
        this.#away();

        return undefined;
      }

      if (signal.aborted) return undefined;
      // An error page is what this URL shows now — like a full load would.
      const page = await this.#read(response, { replace: true, failed: false }, visit, {});

      if (!page || signal.aborted) return undefined;
      // Signed out meanwhile? Then the server sent the login page — and the entry is the login page now.
      await this.#restorePage(page, key, position, signal);

      return page;
    });
  }

  /** The entry `key` shows `page` now (the server's answer for an entry not in memory — a page where a layer was, too). */
  async #restorePage(page: PageObject, key: string, position: Scroll, visitSignal: AbortSignal): Promise<void> {
    const core = this.#core;

    core.history.replace(entry(page, key, position), page.url);
    this.#all('page');
    core.key = key;
    core.forget(key);
    const owner = core.ownerOf(key);

    core.cache.set(key, { page });
    this.#switchOwner(owner, {});
    this.#setPage(page);
    await this.#arrive(page, position, owner, visitSignal);
  }

  readonly #onPageShow = (event: Event): void => {
    // Back into this document from the back/forward cache, after it was left for a full page load (signing
    // out, say): what it still shows may not be for whoever is here now. Ask the server.
    if ((event as PageTransitionEvent).persisted && this.#core.left) this.#core.window.location.reload();
  };

  readonly #onScroll = (): void => {
    const core = this.#core;

    if (core.transitioning || core.key === undefined) return;
    core.scroll.set(core.key, core.scroll.current());
    // Into the entry too, for a reload or a session restore — debounced: browsers throttle replaceState.
    core.scroll.saveLater(() => {
      const key = core.key;
      const state: unknown = core.history.state;

      if (core.transitioning || key === undefined || !isHistoryState(state) || state.key !== key) return;
      const position = core.scroll.get(key);

      if (position) core.history.replace(withPosition(state, position), core.window.location.href);
    });
  };

  // -- Requests ---------------------------------------------------------------------------------------------------------

  /**
   * One request with its events. A newer request always wins over a slower, older one (it aborts it — the
   * older one is cancelled); requests in the background (`visit.async`) run beside them. Failures become
   * `exception` events, never rejections.
   */
  async #request(
    visit: Visit,
    callbacks: VisitCallbacks,
    task: (signal: AbortSignal, onProgress: (progress: VisitProgress) => void) => Promise<PageObject | undefined>,
  ): Promise<PageObject | undefined> {
    const events = this.#events;
    const controller = new AbortController();

    if (visit.async) {
      this.#background.add(controller);
    } else {
      this.#inFlight?.abort();
      this.#inFlight = controller;
      this.#awaited = controller.signal;
      this.#setVisiting(visit);
    }

    events.emit('start', callbacks.onStart, visit);
    try {
      const page = await task(controller.signal, (progress) => events.emit('progress', callbacks.onProgress, progress, visit));

      if (controller.signal.aborted) events.emit('cancel', callbacks.onCancel, visit);

      return page;
    } catch (cause) {
      if (controller.signal.aborted) events.emit('cancel', callbacks.onCancel, visit);
      else events.emit('exception', callbacks.onException, { type: 'network', visit, cause });

      return undefined;
    } finally {
      if (this.#inFlight === controller) this.#inFlight = undefined;
      if (this.#awaited === controller.signal) this.#awaited = undefined;
      if (this.#visiting === visit) this.#setVisiting(undefined);
      this.#background.delete(controller);
      // Messages of an answer that did not land (moved on meanwhile, a failure page): they were taken — they fire anyway, once no
      // newer visit is under way or drawing (its page is not on screen yet: its messages wait for it, and its draw flushes them)
      // and no instant visit's placeholder is up.
      this.#flushFlashWhenIdle();
      events.emit('finish', callbacks.onFinish, visit);
    }
  }

  /**
   * Whether a visit's answer may take the levels `unasked` off the screen: at once (no promise) when no guard on them holds or the
   * visit passes them all (`pending.ignored`). Otherwise a request in the background is dropped, never asked; a visit asks the
   * guard, and the answer counts unless `gone()`.
   */
  #mayTake(unasked: (level: number) => boolean, pending: PendingVisit, gone: () => boolean): boolean | Promise<boolean> {
    const core = this.#core;
    const { ignored } = pending;

    if (ignored === true || core.blocking(unasked, ignored).length === 0) return true;

    return pending.options.async === true ? false : core.mayLeave(unasked, pending, gone);
  }

  /**
   * The page object of a response — or undefined when there is none to show: a full page load took over
   * (409, a response to a read that is not a page) — or would, and `leave` kept the page — or the visit failed: a 5xx or the
   * server's error page for a write (both when `failed`), or a write's answer that is no page, reported as an `exception`.
   */
  async #read(
    response: Response,
    { replace, failed, followed, consented, leave }: ReadOptions,
    visit: Visit,
    callbacks: VisitCallbacks,
  ): Promise<PageObject | undefined> {
    if (isForeign(response, this.#core.window)) {
      // A redirect led to another site: nothing of it is read as a page — the browser follows it with a full load.
      await response.body?.cancel();
      if (leave && !(await leave())) return undefined;
      this.#away(response.url);

      return undefined;
    }

    if (response.status === 409 && response.headers.has(LOCATION_HEADER)) {
      // A redirect to another site, which the server turned into a full load: leaving the app, unlike signing in or out.
      if (response.headers.get(RELOAD_HEADER) === 'foreign' && leave && !(await leave())) {
        await response.body?.cancel();

        return undefined;
      }

      // A new build, or signing in or out: load the page fully. The pages in memory go with this document.
      await this.#core.documentChange.change(response, replace ? 'replace' : 'assign', consented);

      return undefined;
    }

    const isPage = speaksProtocol(response.headers);

    if (failed && response.status >= 500) {
      // The page stays (and whatever was typed into it); the app shows the server's error as a fallback.
      const page = isPage ? this.#collect((await response.json()) as PageObject) : undefined;
      const html = isPage ? undefined : await response.text();

      if (page) this.#all('reported', page);
      this.#events.emit('exception', callbacks.onException, {
        type: 'server',
        visit,
        status: response.status,
        page: page && pageInfo(page),
        html,
      });

      return undefined;
    }

    // The write's own answer, not a redirect's: a redirect names a GET target (a download, say) the server took the write for.
    const redirected =
      followed === true ||
      response.redirected ||
      (response.url !== '' &&
        stripHash(response.url) !==
          stripHash(new URL(atOrigin(visit.url, this.#core.window), this.#core.window.location.href).href));

    if (!isPage && visit.method !== 'get' && !redirected) {
      // The answer to a write is no page (a proxy's 413 or 429, a JSON error): loading the URL with GET would lose what was typed.
      // The page stays, as after a 5xx.
      const isHtml = response.headers.get('content-type')?.includes('text/html');
      const html = isHtml ? await response.text() : undefined;

      if (!isHtml) await response.body?.cancel();
      this.#events.emit('exception', callbacks.onException, {
        type: 'server',
        visit,
        status: response.status,
        page: undefined,
        html,
      });

      return undefined;
    }

    if (!isPage) {
      // Not a page (e.g. a 401 JSON or a file download): let the browser handle it.
      if (leave && !(await leave())) {
        await response.body?.cancel();

        return undefined;
      }

      this.#away(response.url || visit.url);

      return undefined;
    }

    const page = this.#collect((await response.json()) as PageObject);

    // Errors and a conflict answer the input, whoever rendered the page; any other marked page says the write failed.
    if (
      failed &&
      visit.method !== 'get' &&
      response.headers.get(ERROR_HEADER) === '1' &&
      !validationErrors(page) &&
      !conflictOf(page)
    ) {
      this.#all('reported', page);
      this.#events.emit('exception', callbacks.onException, {
        type: 'server',
        visit,
        status: response.status,
        page: pageInfo(page),
        html: undefined,
      });

      return undefined;
    }

    return page;
  }

  /**
   * Sends a request with the page headers — through XHR for `FormData` with a progress listener (upload progress): its code loads
   * with the first such upload (a chunk of its own); one that cannot load sends it with `fetch`, without progress.
   */
  #send(
    url: string,
    { method, headers, body, signal }: SendInit,
    onProgress?: (progress: VisitProgress) => void,
  ): Promise<Response> {
    const init = {
      method: method.toUpperCase(),
      // The once props held: the server does not compute them again.
      headers: {
        ...protocolHeaders(),
        ...(this.#core.version ? { [VERSION_HEADER]: this.#core.version } : {}),
        ...(this.#core.packageEntry ? { [ENTRY_HEADER]: this.#core.packageEntry } : {}),
        ...this.#core.once.headers(),
        ...headers,
      },
      body,
      signal,
    };
    const Xhr = this.#core.window.XMLHttpRequest;
    // Always at this origin: a path of `//host/x` would be another host's.
    const target = atOrigin(url, this.#core.window);

    if (body instanceof FormData && onProgress && Xhr) {
      return import('./upload.ts').then(
        ({ sendWithProgress }) => sendWithProgress(Xhr, target, init, onProgress),
        () => this.#core.window.fetch(target, init),
      );
    }

    return this.#core.window.fetch(target, init);
  }

  /**
   * A page object fetched in the background — undefined for anything else (offline, a 4xx/5xx, not a page). Silent: no
   * events. A 409 with a location still changes the document (signed out, a new build).
   */
  async #fetchPage(url: string, headers: Record<string, string>, signal: AbortSignal): Promise<PageObject | undefined> {
    if (this.#core.left) return undefined;
    const controller = new AbortController();

    this.#background.add(controller);
    const combined = AbortSignal.any([signal, controller.signal]);

    try {
      const response = await this.#send(url, { method: 'get', headers, signal: combined });

      if (this.#core.left || combined.aborted || isForeign(response, this.#core.window)) {
        await response.body?.cancel();

        return undefined;
      }

      if (response.status === 409 && response.headers.has(LOCATION_HEADER)) {
        await this.#core.documentChange.change(response, 'assign');

        return undefined;
      }

      if (!response.ok || !speaksProtocol(response.headers)) {
        await response.body?.cancel();

        return undefined;
      }

      return this.#collect((await response.json()) as PageObject);
    } catch {
      return undefined;
    } finally {
      this.#background.delete(controller);
    }
  }

  // -- The page on screen, flash messages, pending visits ---------------------------------------------------

  #setPage(page: PageObject): void {
    this.#core.page = page;
    notify(this.#pageListeners, page);
  }

  /**
   * The page on screen now belongs to `owner`'s entry: the regions of the one before stop (their requests are aborted).
   * `mounting`: the token of the page that mounts anew with it — undefined: it keeps its state, even in a new entry (a filter
   * that pushes one), so what was sent from it still holds.
   */
  #switchOwner(owner: RegionOwner, mounting: object | undefined): void {
    if (owner === this.#core.owner) return;
    if (mounting) {
      this.#mounted = mounting;
      this.#mounting = undefined;
    }

    this.#core.owner.close();
    this.#core.owner = owner;
  }

  /** The page without its flash messages — they go into the inbox, fired once the page (or what it came with) is on screen. */
  #collect(page: PageObject): PageObject {
    // It follows live channels: the core attaches the live feature — server-driven, like the layers; once there, it
    // follows the screen itself. A chunk that cannot load: no hints (the page works without them).
    if (page.live)
      import('./features/live.ts').then(
        (module) => this.use(module.live),
        () => {},
      );
    // Not set yet while the navigator is made: the loader looks at its first page itself.
    this.#core.props?.expect(page);
    const { page: rest, flash } = takeFlash(page);

    if (flash.length > 0) this.#core.inbox.push(...flash);

    // Once props: kept when they came, put back when the server skipped them (they are held).
    return this.#core.once.receive(rest);
  }

  /** Fires the flash messages that arrived (each once). */
  #flushFlash(): void {
    if (this.#core.inbox.length === 0 || this.#core.left) return;
    this.#core.flash.deliver(this.#core.inbox.splice(0));
  }

  /** Fires what actions held for a visit — only here, never by the render of another page. */
  #releaseHeld(): void {
    if (this.#core.held.length === 0 || this.#core.left) return;
    this.#core.flash.deliver(this.#core.held.splice(0));
  }

  /** The answer of visit `signal` is on screen (its page, a restore, a feature's render): nothing waits for it any more. */
  #handOff(signal: AbortSignal): void {
    if (this.#awaited === signal) this.#awaited = undefined;
  }

  /** Whether a page drawn for `visitSignal` may fire the inbox: no visit in the foreground waits for its answer, or `visitSignal` is that visit. */
  #mayFire(visitSignal: AbortSignal | undefined): boolean {
    const awaited = this.#awaited;

    return awaited === undefined || awaited.aborted || awaited === visitSignal;
  }

  /**
   * Fires what waits — unless a page is drawing (its draw, or its end, fires it) or an instant visit's placeholder is on screen
   * (then once a later draw is through or has failed, or Back/Forward ended the visit without one): the inbox when no visit's
   * answer is still on its way, what actions held once no visit is under way at all.
   */
  #flushFlashWhenIdle(): void {
    if (this.#drawing !== undefined || this.#placeholder !== undefined) return;
    if (this.#mayFire(undefined)) this.#flushFlash();
    if (this.#inFlight === undefined) this.#releaseHeld();
  }

  /**
   * Renders — the owner on screen and what the features contribute (the layers) filled in. Its caller fires the messages: the
   * page of a visit (`#show`, `#arrive`) when it may, any other render once nothing waits. A page taking the screen (`how`: a visit's
   * `push`/`replace`, Back/Forward's `traverse`; `keep`: it keeps its state) may be swapped in by a feature (`swap`: in a view
   * transition's update) — the history entry and the scroll follow once it is in.
   */
  async #draw(page: PageObject, options: DrawOptions, how?: 'push' | 'replace' | 'traverse', keep = false): Promise<void> {
    this.#all('draw');
    const run = () => this.#render(page, { owner: this.#core.owner, layers: [], ...this.#extras(), ...options });
    const placeholder = this.#placeholder;

    try {
      await ((how && this.#first('swap', run, how, keep)) ?? run());
    } finally {
      if (this.#placeholder === placeholder) this.#placeholder = undefined;
    }
  }

  #setVisiting(visit: Visit | undefined): void {
    if (this.#visiting === visit) return;
    this.#visiting = visit;
    notify(this.#visitingListeners);
  }

  /** Whether a feature named `name` is attached — by name: a wrapped one (a test's) counts too. */
  #has(name: string): boolean {
    for (const feature of this.#features.keys()) if (feature.name === name) return true;

    return false;
  }

  /**
   * The layers' code: attached already (`true`) — or loading now, the first time the server answers with a layer (or
   * Back/Forward goes to a layer's entry, or a layer's request is sent: `asked`) and nothing here loaded it before. Resolves with
   * whether it loaded: not, offline or gone after a deployment (asked for again next time).
   */
  #layers(asked = false): true | Promise<boolean> {
    if (this.#has('layers')) return true;

    return (this.#layersLoading ??= this.#loadLayers(asked));
  }

  async #loadLayers(asked: boolean): Promise<boolean> {
    // Development: a layer nobody here asked for — the server's answer, or Back/Forward.
    if ((process.env.NODE_ENV === 'development' || process.env.NODE_ENV === 'test') && !asked) {
      console.info(
        '[marmeon:C7] The server answered with a layer (or Back/Forward went to one), but no code here had loaded the layers yet — loading them now, one round trip. ' +
          'Open layers with <Link layer> or visit(url, { layer: true }) to load them before.',
      );
    }

    try {
      await this.load(this.#core.options.loadLayers ?? loadLayers);

      return true;
    } catch {
      return false;
    } finally {
      this.#layersLoading = undefined;
    }
  }

  /**
   * What a visit's answer needs: the layers' code — false when the answer is dropped: the visit moved on meanwhile (a
   * newer one, Back), the document was left (a 409), or the code cannot load — then the browser loads `url` (a layer's URL
   * loads with what is beneath it), like a page whose code cannot load: never a half state.
   */
  #needLayers(signal: AbortSignal, url: string): true | Promise<boolean> {
    const loading = this.#layers();

    return (
      loading === true ||
      loading.then((loaded) => {
        if (signal.aborted || this.#core.left) return false;
        if (!loaded) this.#away(url);

        return loaded;
      })
    );
  }

  /** Leaves the document (see {@link #leave}): the browser loads `url` — or, without one, the entry it is on. */
  #away(url?: string): void {
    const target = url === undefined ? undefined : navigable(atOrigin(url, this.#core.window), this.#core.window.location.href);

    if (url !== undefined && !target) return;
    this.#leave();
    if (!target) this.#core.window.location.reload();
    else this.#core.window.location.assign(target.href);
  }

  /**
   * Before a full page load: nothing kept in memory survives it, should the browser bring this document back. What the
   * features keep is in their slots — emptied here, whichever feature it is: remembered state, once props, flash messages
   * waiting, optimistic patches, actions under way, layers, islands, pages fetched ahead.
   */
  #leave(): void {
    const core = this.#core;

    core.left = true;
    for (const slots of this.#entries.values()) emptySlots(slots);
    this.#entries.clear();
    emptySlots(this.#document);
    // The islands of the page on screen: none of them lands any more (signing out).
    core.owner?.close();
    core.cache.clear();
    // Nothing under way comes back into a page of someone who has left (signed out): not a deferred prop still loading, not
    // the visit the user started before — its answer is what the signed-in user was about to see.
    for (const request of this.#background) request.abort();
    this.#inFlight?.abort();
    this.#drawing?.abort();
  }
}

/** `url` as the address the browser shows for it: path and query, never the hash. */
function addressOf(url: string, base: string): string {
  const { pathname, search } = new URL(url, base);

  return pathname + search;
}

/**
 * The levels (0: the page, 1…: a layer's depth) an answer takes off the screen when it lands for a visit sent from `from` — none
 * when it is the view the visit kept with its state. Mirrors where `LayersFeature.place` puts an answer: a page replaces the page and the layers
 * (unless it is the page under open layers reloading in place: then only the page, or nothing when it is the kept view), a layer
 * answering its own layer lands in place and dismisses what is over it (its own level too, unless it is the kept view), another
 * layer opens over `level` and dismisses what is above it, and one too deep is shown as a page.
 */
function takenBy(
  page: PageObject,
  visit: {
    readonly current: PageObject;
    readonly from: LayerControl | undefined;
    readonly level: number;
    readonly partial: boolean;
    /** The page reloads where it is (a partial reload, `replace`, `preserveUrl`): open layers stay over it. */
    readonly inPlace: boolean;
    /** The visit keeps component state — without it, even the same view mounts anew. */
    readonly keepsState: boolean;
    /** The layers on screen when the answer came. */
    readonly layers: number;
    readonly url: string;
  },
  base: string,
): (at: number) => boolean {
  const { current, from, level, partial } = visit;
  const sameComponent = page.component === current.component;
  const sameView =
    visit.keepsState &&
    sameComponent &&
    [current.url, visit.url].some((address) => addressOf(address, base) === addressOf(page.url, base));

  if (!page.layer) {
    if (from) return () => true;
    // The page under open layers reloading in place: the layers stay, only the page is replaced.
    if (sameComponent && visit.inPlace && visit.layers > 0) return sameView ? () => false : (at) => at === 0;

    return sameView && visit.layers === 0 ? () => false : () => true;
  }

  // The same layer in place: what is over it goes, even when the view is the one the visit kept.
  if (from && (page.layer.key === from.layer.key || (partial && page.component === from.layer.page.component)))
    return sameView ? (at) => at > level : (at) => at >= level;
  if (level >= MAX_LAYER_DEPTH) return () => true;

  return (at) => at > level;
}

/** The validation errors a page carries (the shared `errors` prop), or undefined when there are none. */
function validationErrors(page: PageObject): ValidationErrors | undefined {
  const errors = (page.props as { errors?: unknown }).errors;

  return typeof errors === 'object' && errors !== null && Object.keys(errors).length > 0
    ? (errors as ValidationErrors)
    : undefined;
}

/**
 * The address a middleware turned the write away to: the server's `204` with the mark, from this site, and a path — undefined
 * for anything else, which is read as the write's own answer. `#send` puts this site's origin in front of the path, so
 * `//host/x` stays on this site.
 */
function turnedAwayTo(response: Response, window: NavigatorWindow): string | undefined {
  if (response.status !== 204 || response.headers.get(TURNED_AWAY_HEADER) !== '1' || isForeign(response, window))
    return undefined;
  const address = response.headers.get(ACTION_REDIRECT_HEADER);

  return address?.startsWith('/') ? address : undefined;
}

/** `url` without its fragment: a response's URL never has one. */
const stripHash = (url: string): string => url.split('#')[0]!;
