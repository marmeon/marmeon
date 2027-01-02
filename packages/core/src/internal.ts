/**
 * What the framework's own packages import from the core: injection analysis and embedding, the manifest, the transaction
 * frames and the context of a request, job or task. Not API, can change in any release — an app imports from `@marmeon/core`.
 * @internal
 */
export { CLUSTER_WORKER, configDefinitions, DISCOVERY_SAID } from './application.ts';
export { messageBase, observe, publishEnded, shownInWarning, trace } from './channels.ts';
export { originalOf, showInstead, shownFor, standsFor } from './shown-errors.ts';
export { describeKey } from './token.ts';
export { CSP_NONCE_PLACEHOLDER } from './csp.ts';
export { PAGES_GLOB, PAGE_TESTS_GLOB } from './pages.ts';
export { coreSolutions } from './core-solutions.ts';
export { objectFromEntries } from './object-from-entries.ts';
export { isNoNumber } from './is-no-number.ts';
export { environmentChecks } from './environment.ts';
export { exitAfterShutdown } from './exit-after-shutdown.ts';
export { FirstUseCheck, type CheckAnswer } from './first-use-check.ts';
export { withCode, withoutCode } from './error-codes.ts';
export { describeError, maskedFor, maskUrlPasswords, redactorFor } from './redact.ts';
export { errorOf, isThrown, messageOf, namedMessageOf, stackOf, thrownName } from './thrown-name.ts';
export { ownIssue } from './config/config.ts';
export { collectDrivers } from './drivers.ts';
export { bindingNameOf } from './definition-edit.ts';
export { migrationTimestamp, newestMigration, stampsBehind } from './migration-stamps.ts';
export { loadDiscoveredPackages, writeManifest } from './discovery/discover.ts';
export { packageServerEntries, packageSurfaces, packageTexts, workspaceRoot } from './discovery/discover.ts';
export { missingEntryError } from './discovery/unbuilt.ts';
export { packageServerCode } from './discovery/server-code.ts';
export type { PackageServerCode } from './discovery/server-code.ts';
export { importPackage } from './discovery/import-package.ts';
export { isNamespace, isViewName } from './discovery/surface.ts';
export type { PackageSurface } from './discovery/surface.ts';
export { PACKAGE_ENTRIES_FILE, packageEntriesText, parsePackageEntries, ssrEntryName } from './discovery/package-entries.ts';
export type { PackageEntries } from './discovery/package-entries.ts';
export { belongsTo, isInside, leavesApp } from './discovery/contain.ts';
export { definingLocations } from './function-source.ts';
export { findLockfile } from './discovery/trusted-folders.ts';
export { packageFolderRefusal } from './discovery/discover.ts';
export {
  findPackage,
  inNodeModules,
  lenientPackageJsonText,
  nodeModulesSlot,
  packageJsonText,
  parsePackageJson,
  printable,
  resolveNodeEntry,
  runtimeConditions,
} from './discovery/resolve.ts';
export { canonicalTimeZone, isTimeZone } from './time-zone.ts';
export { readBoundedText } from './bounded-body.ts';
export { retryAfterSeconds } from './retry-after.ts';
export { sameValue, trialRead } from './read-back.ts';
export { startedByReporter } from './error-reports.ts';
export { guardedLog, guardedWarn } from './log-guard.ts';
export { isQueuedListener } from './events.ts';
export { withFileGuard, type FileGuardHold } from './file-guard.ts';
export { browserSources } from './injection/browser.ts';
export { ISLAND_CONTROLLER } from './injection/analyze.ts';
export { embedPackageInjections } from './injection/embed.ts';
export { writeInjectionArtifacts } from './injection/artifacts.ts';
export { writeMailViewArtifacts } from './mail-view-artifacts.ts';
export { HTML_KEY, interpolateHtml } from './html.ts';
export { loadEnv } from './config/config.ts';
export {
  boundFields,
  consoleLogsGoToStderr,
  entryFields,
  redactedFrameworkFields,
  redactedLogPart,
  sendConsoleLogsToStderr,
  UNREADABLE_PART,
} from './logger.ts';
export { runWithJob, runWithRequest, runWithTask } from './request-context.ts';
export { declaredServerModules, SERVER_MODULES, type ServerModule } from './server-modules.ts';
export { staticNames } from './static-names.ts';
export { parseSync } from './oxc.ts';
export { sourceComments, stringLiterals } from './string-literals.ts';
export {
  TransactionFrame,
  type LevelHold,
  addAfterCommitOf,
  afterTransactionEnds,
  anyTransactionOf,
  bindTransaction,
  errOfRollback,
  endLevelHold,
  followsTransaction,
  holdInLevels,
  leftTransactionOf,
  openLevelHold,
  openTransactionOf,
  outermostTransaction,
  refuseSavepointOutside,
  rollBackOnErr,
  runInSavepoint,
  runTransaction,
  transactionOf,
} from './transaction-context.ts';
export { fillPlaceholders, PreferredLocale } from './translator.ts';
export { marmeonInjection } from './vite.ts';
export { recordStubSet, readStubManifest, STUB_MANIFEST, stubHash } from './stubs/manifest.ts';
export { removeLeftovers } from './stubs/leftovers.ts';
export { escapesRoot, unreadableGeneratedPath, unsafeGeneratedPath } from './paths.ts';
export {
  refusedLink,
  refusedOverwrite,
  refusedWrite,
  refuseLeavingProject,
  writeGeneratedFile,
  writeProjectFile,
} from './project-file.ts';
