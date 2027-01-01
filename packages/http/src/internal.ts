/**
 * The framework's own entry points. Packages of this repository load their routes with `FRAMEWORK_ROUTES`, build pages
 * and speak the page protocol with the rest; an app has no reason to, and none of it is API — it can change in any release.
 * @internal
 */
export { assertStatus, isResponseStatus, isViewResult } from './view.ts';
export { isJsonResult, jsonResponse } from './json.ts';
export { isConflictResult } from './conflict.ts';
export { isIslandResult } from './island.ts';
export { isLayerResult } from './layer.ts';
export { flashableInput, Flasher, INTENDED_KEY, IntendedKey, isRedirectResult, OLD_INPUT_KEY } from './redirect.ts';
export { FORM_NAME_FIELD, formNameOf } from './form-name.ts';
export type { SentBack } from './redirect.ts';
export { PageSession } from './page-session.ts';
export { ServerClosing, ServerServing } from './server-closing.ts';
export { warnIfSharedNonce, withDefaultPolicy } from './csp.ts';
export { ReadOnly } from './read-only.ts';
export { ParentRequest } from './parent-request.ts';
export { AssetVersion } from './asset-version.ts';
export { ERROR_PAGE, LAYER_BACKDROP, legacyFrameworkPage, pageName, scriptJson } from './page-support.ts';
export {
  ACTION_HEADER,
  ACTION_REDIRECT_HEADER,
  CONFLICT_HEADER,
  FLASH_BODY_HEADER,
  FLASH_HEADER,
  FLASH_WAITING_HEADER,
  LOCATION_HEADER,
  MAX_LAYER_DEPTH,
  ENTRY_HEADER,
  ONCE_HEADER,
  ONCE_SCOPE_HEADER,
  PAGE_HEADER,
  PAGE_SCRIPT_ID,
  APP_ORIGIN_META,
  PARTIAL_COMPONENT_HEADER,
  PARTIAL_DATA_HEADER,
  SUBMIT_HEADER,
  PARTIAL_EXCEPT_HEADER,
  flashBodyOf,
  protocolHeaders,
  PROTOCOL_VERSION,
  PURPOSE_HEADER,
  REGION_HEADER,
  REGION_STATUS_HEADER,
  RELOAD_HEADER,
  speaksProtocol,
  VALIDATE_HEADER,
  VALIDATED_HEADER,
  VERSION_HEADER,
} from './protocol.ts';
export { answersWithData, isProtocolRequest, isVisit, SUPPORTED_PROTOCOLS } from './protocol-request.ts';
export { heldOnceProps, onceScopeOf, pageOwnProps, partialReloadOf, propOrigins, resolvePageProps } from './page-props.ts';
export type { PropOrigins } from './page-props.ts';
export { flashOf, serializedFlash } from './flash.ts';
export type { FlashEntry } from './flash.ts';
export {
  BROWSER_ROUTES_FILE,
  browserRoutes,
  matchesRoutePatterns,
  pageNamesRoute,
  staticView,
  writeAppBrowserRoutes,
  writeBrowserRoutes,
} from './browser-routes.ts';
export type { BrowserRoutes } from './browser-routes.ts';
export { checkedChannel, isLiveChannel, liveOf, LiveSigner, signedLive } from './live.ts';
export type { LiveDeclaration } from './live.ts';
export { CONNECTION_HEADER, LIVE_PATH, LIVE_VERSION } from './live-protocol.ts';
export { DOCUMENT_HEADER, SESSION_PATH } from './tab-sync-protocol.ts';
export { IncomingRawHeaders, IncomingRequest } from './server-closing.ts';
export { epochOf } from './session-epoch.ts';
export { ResponseLifecycle } from './response-lifecycle.ts';
export { isWebhookMiddleware, signWebhook } from './webhooks.ts';
export { withoutCsrfSignature } from './signed-urls.ts';
export { FRAMEWORK_ROUTES } from '@marmeon/router/internal';
