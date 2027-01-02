/**
 * `@marmeon/http/client/adapter` — the interface a UI adapter builds on: the navigator, regions and layers, the feature
 * wiring, loading the first page, the form helpers and the page helpers. What an app uses (the `hooks` and `tabSync`
 * handles, `xsrfToken`, the types an adapter re-exports) stays in `@marmeon/http/client`. See
 * docs/package-pages.md#writing-a-ui-adapter.
 */
export type { FeatureHandle } from './handle.ts';
export { xsrfToken, isHistoryState, Navigator } from './navigation.ts';
export { createPoll } from './poll.ts';
export { progressBar, PROGRESS_ATTRIBUTE, showProgress } from './progress.ts';
export { accepted } from './confirm.ts';
export { isDevelopment, hasServerMarkup, readAppOrigin, readInitialPage, rootElement } from './document.ts';
export { resolveRoute, routeEntry, type ResolveRouteOptions } from './routes.ts';
export { pageQueryOf, linkQuery, queryUrl } from './query.ts';
export { isSensitiveRememberField, loadSensitiveFields, Remembered } from './remember.ts';
export type { Confirm, ConfirmAnswer, ConfirmOptions, ConfirmRequest, ConfirmHandler, NativeDialogs } from './confirm.ts';
export type { ProgressIndicator, ProgressOptions, ProgressSource } from './progress.ts';
export type { Poll, PollOptions, PollDocument } from './poll.ts';
export type {
  PrefetchOptions,
  ViewTransitionOption,
  Visit,
  VisitCallbacks,
  VisitError,
  VisitEvent,
  VisitEvents,
  VisitMethod,
  VisitOptions,
  VisitProgress,
  RevalidateOnBack,
  InstantVisit,
  VersionChange,
  ViewTransitionLike,
  NavigationGuard,
  NavigatorOptions,
  NavigatorWindow,
  RenderOptions,
  ScrollRegion,
  HistoryState,
} from './navigation.ts';
export type { PrefetchTrigger, LinkClick, PrefetchSetting } from './links.ts';
export type { TitleTemplate } from './title.ts';
export type { LayerCloseOptions, LayerControl, LayerHost } from './layer.ts';
export type {
  RegionFailure,
  RegionStatus,
  RegionSnapshot,
  RegionInitial,
  RegionReloadOptions,
  RegionTransport,
  KeptRegion,
  DeclaredOnBack,
  RegionResponse,
} from './region.ts';
export type { ActionError, ActionMethod, ActionOptions, ActionOutcome, ActionHost, Submissions, Submission } from './action.ts';
export type { OptimisticUpdate, Reloading, PropsPatch, PatchTarget, ReloadSpec } from './optimistic.ts';
export type { QueryStateOptions, QueryUpdate, QueryStateTarget } from './query-state.ts';
export type { SelectionKey, SelectionFeature } from './features/selection.ts';
export type { LooksLikePassword, LooksSensitive } from '../sensitive-fields.ts';
export type { ClientHooks, HookEvents, BeforeVisit, InvalidAnswer } from './features/hooks.ts';
export type { TabSync, EpochChange, EpochOrigin } from './features/tab-sync.ts';
export { optimistic } from './features/optimistic.ts';
export { Actions } from './action.ts';
export { actions } from './features/actions.ts';
export { remember } from './features/remember.ts';
export { islands } from './features/islands.ts';
export { live } from './features/live.ts';
export { layers, LayerStack } from './features/layers.ts';
export { queryState } from './features/query-state.ts';
export { Selection, selection } from './features/selection.ts';
export { liveValidation } from './features/live-validation.ts';
export { prefetch } from './features/prefetch.ts';
export { revalidateOnBack } from './features/revalidate-on-back.ts';
export { instant } from './features/instant.ts';
export { guard } from './features/guard.ts';
export { devtools, devtoolsReports } from './features/devtools.ts';
export type {
  DevtoolsFeature,
  DevtoolsGlobal,
  HydrationIssue,
  PatchSnapshot,
  DevtoolsHook,
  TimelineEntry,
  TimelineKind,
  TimelineOutcome,
} from './features/devtools.ts';
export { viewTransitions } from './features/view-transitions.ts';
export { uploads } from './features/uploads.ts';
export type { ActionsFeature } from './features/actions.ts';
export type { BackRevalidation, DeclaredRevalidation } from './features/revalidate-on-back.ts';
export type { Guards, IgnoredGuard } from './features/guard.ts';
export type { IslandsFeature } from './features/islands.ts';
export type { LiveFeature, LiveUpdates } from './features/live.ts';
export type { LiveValidationFeature } from './features/live-validation.ts';
export type { PagePatches } from './features/optimistic.ts';
export type { Prefetches } from './features/prefetch.ts';
export type { QueryStateFeature } from './features/query-state.ts';
export type { RememberFeature } from './features/remember.ts';
export type { UploadsFeature, UploadRequest } from './features/uploads.ts';
export type { InstantVisits, InstantShown } from './features/instant.ts';
export type { NavigateEvent, PositionCheck, Commit, NavigationEntry, NavigationLike } from './history.ts';
export type { Scroll, ScrollPosition } from './scroll.ts';
export type {
  LiveValidationRequest,
  LiveValidationOutcome,
  LiveValidationTrigger,
  LiveValidation,
  LiveValidationOptions,
} from './live-validation.ts';
export type { CachedEntry, PageCache } from './cache.ts';
export type { CachedLevel, CachedStack } from './features/layers.ts';
export { defineFeature, slot } from './feature.ts';
export type { Feature, FeatureHook, FeatureHooks, FeatureHost, Slot, PendingVisit, VisitPart, EntryStack } from './feature.ts';
export { markBusy } from './busy.ts';
export { loadPageMessages, pageLocale } from './messages.ts';
export type { PageMessages } from './messages.ts';
export { HOVER_PREFETCH_DELAY_MS, isCurrentLink, prefetchTriggers, prefetchUrlOf, visitUrlOf } from './links.ts';
export {
  conflictOf,
  defaultFormEntries,
  dirtyPaths,
  errorRecord,
  fieldPath,
  firstErrors,
  FORM_METHOD_FIELD,
  FORM_NAME_FIELD,
  FORM_TOKEN_FIELD,
  formEntries,
  formObject,
  isDirtyPath,
  isFormName,
  isSentBackTo,
  oldInput,
  oldValue,
  restoreFormEntries,
  sameEntries,
  sensitiveControl,
  submitForm,
  submitHeaders,
} from './forms.ts';
export type { SubmitAnswer } from './forms.ts';
export { defaultTitle, TitleRegistry } from './title.ts';
export { Region, regionInitial } from './region.ts';
export { RegionOwner } from './owner.ts';
export { loadLive } from './load-live.ts';
export { Layer } from './layer.ts';
export { assertQueryPage, QueryState } from './query-state.ts';
export {
  liveValidationOnFirstUse,
  loadInstant,
  loadLayers,
  loadHistoryFallback,
  laterTarget,
  loadOptimistic,
  loadTabSync,
  observeWith,
  prefetchWith,
} from './lazy.ts';
export { loadUploads } from './load-uploads.ts';
export type { FormLiveValidation } from './lazy.ts';
export { ERROR_PAGE, isPackagePageName, LAYER_BACKDROP, pageInfo, pageName, scriptJson } from '../page-support.ts';
export type { ErrorPageProps } from '../page-support.ts';
export { matchesPath } from '@marmeon/router/url';
export { matchesRoute } from './routes.ts';
export type { FlashChannel, FlashListener } from './flash.ts';
export type { OnceStore } from './once.ts';
export type { LiveRegion } from './owner.ts';
export type { PlaceOptions, FeatureEvent, DrawOptions, SendInit, ReadOptions } from './core.ts';
export type { VisitEmitter } from './events.ts';
export type { DocumentChange, DocumentChangeHow } from './document-change.ts';
export type { ViewTransitions } from './features/view-transitions.ts';
