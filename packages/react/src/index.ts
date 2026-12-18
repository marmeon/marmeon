/**
 * `@marmeon/react` — the React rendering layer on the UI-free client core `@marmeon/http/client`:
 * components, hooks, context, layouts, error boundaries and `<Head>`. Visits, history, caching, prefetching, polling
 * and the progress bar come from the core (import `createPoll` and `progressBar` from `@marmeon/http/client`, `Navigator` from
 * `@marmeon/http/client/adapter`).
 */
export { useAlternates, useFeature, usePage, useRouter } from './app.tsx';
// The progress bar (opt-in): `createMarmeonApp({ progress: progressBar({ delayMs: 250 }) })`.
export { progressBar } from '@marmeon/http/client';
export type { ProgressIndicator, ViewTransitionOption } from '@marmeon/http/client';
export type { PageInfo } from '@marmeon/http/page';
export { I18nContext, useLocale, useTranslation } from './i18n.tsx';
export type { I18nValue } from './i18n.tsx';
export type {
  CheckedPatch,
  ClientRouter,
  PartialReloadOptions,
  PatchedProps,
  PrefetchOptions,
  ProgressOptions,
  PropName,
  ReloadOptions,
  ReloadingOptions,
  TypedVisitOptions,
  Visit,
  VisitCallbacks,
  VisitError,
  VisitEvent,
  VisitEvents,
  VisitMethod,
  VisitOptions,
  VisitProgress,
} from './app.tsx';
export { Deferred } from './deferred.tsx';
export type { DeferredProps } from './deferred.tsx';
export { useForm } from './use-form.ts';
export { FileInput, useUpload } from './file-input.tsx';
export type { FileInputProps } from './file-input.tsx';
export { useFlash } from './flash.ts';
export type { FlashHandler } from './flash.ts';
export { useBlocker, useNewVersion, usePending } from './state.ts';
export type { NewVersion, UseBlockerOptions, UsePendingOptions } from './state.ts';
export { useRemember } from './remember.ts';
export type { RememberKey, UseRememberOptions } from './remember.ts';
export { Form } from './form.tsx';
export type { CheckFormElementRoute, FieldName, FormFieldsOf, FormProps, FormRenderState, OldValue } from './form.tsx';
export { ConfirmDialog } from './confirm.tsx';
export type {
  Confirm,
  ConfirmAnswer,
  ConfirmComponent,
  ConfirmDialogProps,
  ConfirmOptions,
  ConfirmProps,
  ConfirmRequest,
} from './confirm.tsx';
export { useAction, usePendingSubmissions } from './use-action.ts';
export type {
  ActionError,
  ActionErrorKey,
  ActionField,
  ActionReload,
  ActionResultOf,
  ActionSubmitOptions,
  ClientAction,
  PendingSubmission,
} from './use-action.ts';
export type {
  ActionFields,
  FieldPath,
  Form as FormHandle,
  FormConflict,
  FormField,
  FormOptions,
  FormPart,
  FormState,
  FormSubmitOptions,
  LiveValidationSetting,
  PasswordNeverRemembered,
  RememberFormOptions,
  RouteForm,
  RouteFormFields,
  RouteFormOptions,
  UploadFieldKind,
} from './use-form.ts';
export { useRoute } from './routes.ts';
export type { RouteFunction } from './routes.ts';
export { createMarmeonApp } from './client.tsx';
export type { CreateMarmeonAppOptions } from './client.tsx';
export { Link } from './link.tsx';
export { Island, useIsland } from './island.tsx';
export { useLayer } from './layer.tsx';
export { LayerDialog } from './layer-dialog.tsx';
export type { LayerDialogProps } from './layer-dialog.tsx';
export type {
  LayerCloseOptions,
  LayerFrame,
  LayerFrameProps,
  LayerState,
  LayerVariant,
  PageLayer,
  UseLayerOptions,
} from './layer.tsx';
export type { IslandElementProps, IslandReloadOptions, IslandState } from './island.tsx';
export type { ActiveMatch, LinkProps, PrefetchTrigger } from './link.tsx';
export { resolveModulePages } from './pages.ts';
export type {
  DefaultLayout,
  ErrorFallback,
  ErrorFallbackProps,
  Layout,
  LayoutProps,
  PageComponent,
  PageLayout,
  PageSsr,
  Placeholder,
  ResolvePage,
  RevalidateOnBack,
} from './pages.ts';
export { Head, useAbsoluteUrl } from './head.tsx';
export type { HeadProps, JsonLd, JsonLdGraph, JsonLdNode, OpenGraph, TitleTemplate, TwitterCard } from './head.tsx';
export { Image } from './image.tsx';
export type { ImageProps } from './image.tsx';
export { Pagination } from './pagination.tsx';
export type { PaginationLabels, PaginationProps } from './pagination.tsx';
export { usePoll } from './use-poll.ts';
export { useLiveUpdates } from './live.ts';
export type { LiveUpdatesState } from './live.ts';
export { useQueryState } from './use-query-state.ts';
export type { SetQueryState, UseQueryStateOptions } from './use-query-state.ts';
export type { UsePollOptions } from './use-poll.ts';
export { WhenVisible } from './when-visible.tsx';
export type { WhenVisibleProps } from './when-visible.tsx';
