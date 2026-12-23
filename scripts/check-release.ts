/**
 * `pnpm check-release` — the release rules, a part of `pnpm run ci`. Exit 1 names every broken rule: one version across the
 * published packages (and `workspace:*` between them), their changelogs (the top section is the version, the same in every package
 * after 0.1.2), `.github/workflows/release.yml` (read-only by default; the build job packs and hashes the tarballs after
 * `pack:check` without an OIDC token; `id-token: write` only in the job that stages them, which checks out and installs nothing and
 * verifies the hashes and every package's trusted publisher before `npm stage publish`, which skips a version the registry answers 409 for and tries a transient error again; never `npm publish`, a plain `pnpm publish` or an npm token; a
 * GitHub Release only as a draft, and the draft is there; the dist-tag and the prerelease flag come from the release guard's outputs alone, a candidate is staged as `next` only), `scripts/npm-trust.sh` (staged publishing only), the policies (LICENSE, DCO,
 * SECURITY.md, the deprecation policy) and `UPGRADING.md` bound to the packages' version ({@link UPGRADING_ANCHORS}),
 * `.github/workflows/pr-label.yml` (the release label check, token-free), `.github/workflows/api-label.yml` (the API label check:
 * reads a checkout, installs nothing, holds no token), `.github/workflows/kysely-canary.yml` (the scheduled Kysely canary: no token, no cache, no pull request), `.github/workflows/codeql.yml` (code scanning: the write-capable job runs no `run:` step, never `pull_request_target`), `.github/workflows/scorecard.yml` (the Scorecard: the whole file held to a golden shape, never a pull request) and `.github/release.yml` (what the release rules generate). Besides: actionlint over the workflows when it is installed (a note, never a failure).
 *
 * Each rule in full: CONTRIBUTING.md, "Pull requests and releases".
 */
import { spawnSync } from 'node:child_process';
import { closeSync, constants, existsSync, fstatSync, openSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { frameworkPackages, type FrameworkPackage } from './packages.ts';
import { trustScript, TRUST_SCRIPT, ENVIRONMENT } from './npm-trust.ts';
import {
  CATEGORIES,
  compareVersions,
  fromLine,
  HARDENING,
  isBreakingRelease,
  parseChangelog,
  parseReleasedPackages,
  parseVersion,
  rcOf,
  RELEASE_CONFIG,
  RELEASED_PACKAGES,
  releaseConfigCurrent,
  releaseOf,
  releaseSection,
  upgradesFrom,
} from './release-rules.ts';

const root = fileURLToPath(new URL('..', import.meta.url));

/**
 * The names a published package may have, as the stage job's trust check tests them (a bash pattern) and as `checkPackageNames`
 * holds every framework package to: a name outside it would stop the release run, after the build job.
 */
export const PACKAGE_NAME_PATTERN = '^(marmeon|create-marmeon|@marmeon/[a-z0-9-]+)$';
export const PACKAGE_NAME = new RegExp(PACKAGE_NAME_PATTERN);

/**
 * What a published package's `publishConfig` may hold: npm copies every key of it into its own options before the token exchange
 * (`registry`, `https-proxy`, `@scope:registry` …), so the stage job refuses a tarball that carries anything else. `pnpm pack` moves
 * `publishConfig.exports` to the top level, so a packed manifest holds these keys only.
 */
export const PUBLISH_CONFIG: Readonly<Record<string, string | boolean>> = { access: 'public', provenance: true };
/** The jq program of the stage job that reads a manifest: `<name> <true|false>`, true when `publishConfig` is missing or within {@link PUBLISH_CONFIG}. */
const PUBLISH_CONFIG_JQ = `[.name, (has("publishConfig") | not) or (.publishConfig | type == "object" and (to_entries | all(${Object.entries(
  PUBLISH_CONFIG,
)
  .map(([key, value]) => `.key == ${JSON.stringify(key)} and .value == ${JSON.stringify(value)}`)
  .join(' or ')})))] | join(" ")`;

/**
 * What the stage job's trust check may say with `npm`, besides the audience `npm:registry.npmjs.org` and the exchange path
 * `/-/npm/v1/oidc/token/exchange/package/`: this hint of its error line (what a maintainer runs, then what to click).
 */
const TRUST_HINT =
  'for the environment npm-release (exchange: $status); this attempt staged nothing: run npm trust github $package --repository marmeon/marmeon --file release.yml --environment npm-release --allow-stage-publish, then Re-run failed jobs';

/** The text of the skip warning and the notice of the staging loop, which the scan for `pnpm` ignores. */
const VERIFY_HINT = 'pnpm release:verify';

/**
 * The entries UPGRADING.md must keep, by release — the version of its section (`## Upgrading to 0.2.0 from 0.1.0` → `'0.2.0'`) to
 * GitHub's anchors of its entries (`#### Medium: …`). A reworded heading changes its anchor: update it here.
 *
 * `check-release` requires every listed entry to stand under its release, and a breaking release to have a section whose
 * entries are listed here.
 */
export const UPGRADING_ANCHORS: Readonly<Record<string, readonly string[]>> = {
  '1.5.1': [
    'medium-mysql-needs-mysql2-3265-and-a-password-login-to-another-host-needs-tls',
    'low-a-nested-transaction-started-beside-a-running-dbtransaction-is-refused',
    'low-a-statement-sent-beside-a-running-nested-transaction-or-savepoint-write-is-refused',
    'low-an-index-on-a-column-whose-name-ends-in-a-direction-is-built-on-that-column',
    'low-an-upload-is-no-mp4-when-it-names-a-heif-brand-and-no-mp3-by-an-id3-tag-alone',
    'low-a-page-that-must-not-be-stored-drops-the-cdn-headers-of-its-route',
    'low-a-chat-message-waits-at-least-its-own-backoff-when-the-webhook-asks-for-less',
    'low-a-mysql-connection-takes-no-statement-after-its-release',
  ],
  '1.5.0': [
    'medium-a-response-that-reaches-a-second-request-is-refused-head-included-and-a-middleware-may-return-only-a-platform-response',
    'medium-accounts-without-a-session-key-are-signed-out-once-and-a-deleted-account-no-longer-opens-a-new-account-with-its-id',
    'medium-startserver-refuses-a-host-and-a-path-that-a-proxy-would-read-differently',
    'medium-after-commit-and-after-rollback-work-waits-for-the-savepoint-it-was-registered-in',
    'low-signedin-and-signedout-are-dispatched-once-the-session-is-saved',
    'low-a-password-reset-link-is-sealed-to-the-account-it-was-made-for',
    'low-a-queue-claim-on-mysql-inside-your-transaction-needs-read-committed',
    'low-a-server-module-that-the-browser-loads-through-a-plugins-module-a-package-importmetaglob-or-new-url-stops-the-build',
    'low-discovery-refuses-a-listed-package-from-an-untrusted-folder-and-the-exports-forms-node-refuses',
    'low-a-route-for-head-alone-answers-head-and-a-parameter-value-that-holds-a-dot-segment-ends-in-a-404',
    'low-routes-are-matched-by-marmeons-router-a-stray--in-a-pattern-stops-the-start-and-assets-are-served-from-their-real-path',
    'low-the-signal-of-a-request-is-aborted-once-the-answer-to-a-head-is-sent',
    'low-the-auth-and-oauth-stores-check-their-mysql-tables-on-first-use',
    'low-a-sign-in-whose-saved-session-no-longer-holds-it-ends-its-row-and-a-failed-sign-out-ends-it-later',
    'low-messages-and-log-lines-name-the-declared-route-never-the-requests-path',
    'low-the-old-input-leaves-out-a-top-level-_back-and-_form-and-a-pages-own-_form-and-_old-props-are-dropped',
  ],
  '1.4.1': [
    'low-discovery-reads-a-packages-packagejson-the-way-node-does-and-judges-the-folders-of-its-lookup-at-every-start',
    'low-the-file-cache-and-file-sessions-fence-a-process-that-stalls-inside-its-guard',
    'low-a-sending-link-takes-no-formaction-formmethod-formtarget-or-formenctype',
  ],
  '1.4.0': [
    'low-a-limiter-that-answers-without-a-valid-limit-fails-and-a-limit-key-must-be-a-string',
    'low-a-relation-callback-that-joins-the-outer-table-under-its-name-is-refused',
    'low-a-relation-callback-with-a-union-is-refused-in-with-and-withrelation',
    'medium-discovery-registers-only-the-packages-your-packagejson-lists',
    'low-the-secret-column-check-judges-select-lists-and-some-queries-it-refused-now-run',
    'low-a-function-name-or-an-operator-that-would-change-the-sql-is-refused-on-every-connection',
    'low-a-fragment-of-raw-sql-that-ends-in-a-line-comment-is-followed-by-a-line-break',
    'low-a-page-of-the-app-under-assets-keeps-its-own-cache-control',
    'low-the-development-server-resolves-relative-urls-of-indexhtml-from-the-root',
    'low-a-route-constraint-that-is-no-regular-expression-on-its-own-stops-the-start-with-h13',
    'low-a-host-that-is-no-host-name-address-or-socket-path-is-refused-for-postgres-and-mysql',
    'low-attach-and-sync-skip-only-an-existing-link',
    'low-a-sqlite-stream-that-another-query-interrupts-fails-with-d33',
    'low-account-claims-run-at-read-committed-and-the-social-account-store-is-stricter-on-postgres',
    'low-uploadsprune-keeps-the-row-of-a-file-it-cannot-delete-and-ends-with-exit-code-1',
    'low-a-locale-is-found-in-any-spelling-of-its-tag-and-two-spellings-of-one-locale-stop-the-start',
    'low-the-cache-refuses-a-value-without-a-json-form-and-a-count-past-the-safe-integers-on-every-store',
    'medium-the-queue-has-two-migrations-to-run-before-you-deploy',
    'medium-the-queues-redis-user-needs-more-keys-and-commands',
    'low-workers-renew-their-claims-and-a-lock-of-your-own-must-hold-for-holdseconds',
    'low-a-delay-above-2147483647-seconds-and-a-blank-number-option-are-refused',
    'low-a-job-on-the-sync-connection-is-aborted-at-its-timeout',
    'low-a-unique-job-that-waits-for-a-middleware-keeps-its-key-until-handle-runs',
    'low-a-static-member-of-a-job-class-that-the-queue-reads-now-has-a-meaning',
    'low-queue-interfaces-and-unions-gain-members',
    'low-the-queue-adds-the-commands-queuerestart-queueclear-queuepause-queueresume-and-queueprune-batches',
    'low-the-mail-drivers-postmark-and-resend-are-built-in',
  ],
  '1.3.0': [
    'low-a-table-refuses-a-nul-character-or-half-of-a-surrogate-pair-in-its-search-filters-and-row-keys',
    'low-an-upload-name-with-a-nul-character-is-refused-and-a-long-one-is-cut-by-code-points',
    'low-cookiesset-refuses-a-value-with-half-of-a-surrogate-pair-and-options-a-browser-would-ignore',
    'low-password-refuses-a-nul-character-and-a-password-of-more-than-4096-characters-as-typed',
    'low-json-and-view-throw-for-a-status-outside-200-to-599',
    'low-a-migration-that-drops-a-name-postgres-would-cut-stops-with-d5-and-names-are-judged-by-the-database',
    'low-schemacreate-and-schemarename-refuse-a-table-name-with-a-dot-in-an-up',
    'low-a-new-migration-is-stamped-behind-the-migrations-of-every-module',
    'low-a-statement-that-reaches-a-transaction-after-its-commit-or-rollback-is-refused',
    'low-an-aborted-commit-and-a-transaction-left-open-end-in-d24',
    'low-a-job-key-that-names-the-lock-of-another-job-is-refused-and-queuework-warns-at-its-start',
    'low-queue-log-lines-name-a-dispatched-job-apart-from-the-running-one',
    'low-schedulework-waits-for-a-run-that-hangs-at-the-stop-and---stop-timeout-has-an-upper-bound',
    'low-claimedby-in-a-command-answers-as-in-a-request',
    'low-a-route-pattern-that-can-be-empty-matches-the-path-',
    'low-the-storage-routes-answer-range-requests-with-206-and-416',
    'low-tinker-finds-its-helpers-by-their-package-and-refuses---sandbox-beside-a-second-copy-of-the-database-package',
    'low-a-failed-log-write-stops-the-logger-instead-of-ending-the-process',
    'low-auth-and-the-queue-finish-their-work-before-they-depend-on-the-logger',
    'low-discovery-and-the-database-look-for-packages-and-lockfiles-only-up-to-your-workspace',
    'low-the-vite-peer-range-starts-at-836',
    'low-a-sync-delay-a-scheduled-job-of-another-class-and-a-second-copy-of-a-package-are-warned-about',
  ],
  '1.2.3': ['low-startserver-holds-a-response-to-its-length-answers-a-failed-body-and-refuses-a-fetched-response'],
  '1.2.2': [
    'low-a-command-of-your-own-named-add-doctor-upgrade-or-dbquery-needs-another-name',
    'low-marmeonoauth-brings-the-commands-makeoauth-and-makesocial-accounts-table',
    'low-a-policys-static-guard-names-the-guard-whose-users-it-judges',
    'low-every-page-of-the-web-group-carries-the-prop-_conflict',
    'low-upload-refuses-an-option-it-does-not-know',
    'low-raw-sql-in-a-data-step-that-names-the-migrators-tables-stops-with-d4',
    'low-a-query-parameter-named-state-is-masked-in-logs-the-error-page-the-devtools-and-traces',
    'low-a-coding-agent-can-read-rows-of-the-development-database-through-marmeon-mcp',
    'low-marmeon-check-reports-the-agentsmd-block-and-the-installed-skills-as-out-of-date',
    'low-a-langmarmeon-folder-that-cannot-be-read-stops-the-start',
  ],
  '1.1.0': ['low-a-passkey-with-an-rsa-key-under-2048-bits-or-an-unlisted-algorithm-no-longer-signs-in'],
  '1.0.0': [
    'high-before-you-upgrade',
    'high-apps-made-with-the-starter-kit-take-its-auth-module-once-more',
    'medium-every-encryption-takes-a-context-of-its-own',
    'medium-a-signed-link-carries-its-expiry-and-signed-refuses-one-without',
    'medium-access-tokens-password-changes-and-reset-links-have-safe-defaults',
    'medium-a-string-from-a-route-is-sent-as-text-and-only-html-as-html',
    'low-a-0-proxy-range-stops-the-start-and-development-details-go-only-to-allowed-hosts',
    'low-a-named-redis-connection-needs-a-prefix',
    'low-a-middleware-list-that-would-drop-a-layer-throws',
    'low-a-binder-of-your-own-declares-that-it-scopes',
    'low-live-validation-leaves-out-every-field-named-like-a-secret',
    'low-the-deprecated-remembered-field-patterns-are-gone',
    'medium-a-rate-limit-takes-its-numbers-by-name',
    'low-only-the-test-app-turns-csrf-protection-off',
    'low-a-temporary-url-lasts-at-most-seven-days-on-every-disk',
    'low-abilities-needs-at-least-one-ability',
    'low-only-html-and-raw-make-an-html',
    'low-mails-load-a-web-font-only-from-an-mj-font-of-the-template',
    'low-mjml-components-without-an-image-source-of-their-own-are-refused',
    'low-a-wildcard-in-a-csrf-exclusion-matches-within-one-path-segment',
    'medium-a-tables-endpoints-hang-on-its-page-with-endpoints',
    'medium-the-log-mailer-writes-only-recipients-and-subject-outside-development-and-tests',
    'low-the-image-of-makedocker-no-longer-holds-the-projects-npmrc',
    'medium-spans-of-time-are-seconds-or-a-duration-and-values-handed-back-name-their-unit',
    'medium-the-clients-spans-of-time-name-their-unit-in-milliseconds',
    'high-the-generated-table-types-declare-primary-keys',
    'low-postgres-connections-time-out-after-10-seconds-and-keep-utc',
    'low-queueusingtrx-follows-its-own-transaction-and-a-stopped-job-keeps-its-attempt',
    'low-a-transaction-takes-one-of-three-isolation-levels',
    'low-a-lock-that-waits-returns-a-result',
    'low-queue-sizes-and-unique-jobs-in-tests-name-what-they-mean',
    'low-the-where-of-unique-and-exists-is-typed-by-the-repositorys-query',
    'low-equal-live-hints-of-one-transaction-go-out-once',
    'medium-a-redis-queue-name-must-not-collide-with-the-keys-of-another-queue',
    'medium-a-size-in-an-environment-variable-names-its-unit',
    'low-a-mail-transport-of-your-own-returns-the-providers-message-id',
    'low-the-vite-plugin-has-no-pages-and-lang-options',
    'low-createpinologger-takes-its-destination-and-app-as-options',
    'low-the-kernels-asset-version-is-assetversion',
    'low-vites-base-is--or-an-absolute-url-and-the-server-links-a-pages-chunks-under-it',
    'low-a-session-codec-of-your-own-has-no-encrypts',
    'low-a-route-pattern-reads-the-same-everywhere-or-the-start-stops',
    'low-a-file-in-a-list-a-union-or-an-optional-object-stops-the-start',
    'low-twitterimage-takes-the-shape-of-opengraphimage',
    'low-head-keeps-its-server-tags-when-the-page-hydrates',
    'low-once-props-are-scoped-by-the-pages-language',
    'low-block-on-a-route-takes-lock-and-wait-by-name',
    'low-flash-data-is-put-with-sessionflashdata',
    'low-whenvisible-takes-reload-and-resolveroute-takes-options',
    'low-the-error-pages-and-the-layer-backdrop-live-in-the-system-module',
    'low-a-binders-context-is-typed-by-the-state-of-its-route',
    'low-a-forms-field-for-a-boolean-rule-is-a-boolean',
    'medium-a-route-form-types-number-fields-as-numbers-and-defaulted-fields-as-present',
    'low-a-later-when-sees-the-fields-of-the-whens-before-it',
    'low-a-standalone-describeaccess-check-sees-httpcontext-not-any',
    'low-an-island-request-reaches-only-a-controller-that-returns-island',
    'low-a-resolver-you-pass-to-the-router-takes-a-class-or-a-token',
    'low-a-tables-filters-and-its-actions-answers-are-typed-by-name-and-by-handler',
    'low-islandelementprops-is-a-union-of-route-and-href',
    'medium-an-island-rendered-with-its-page-sees-cookies-only-while-the-page-is-private',
    'low-a-tables-authorize-must-return-true',
    'low-names-that-two-packages-exported-have-names-of-their-own',
    'low-postgresconnection-is-postgresconnectionoptions',
    'low-the-data-tables-have-names-of-their-own',
    'low-marmeonlive-names-the-units-of-its-config-and-its-test-reader',
    'low-marmeondevtools-has-names-of-its-own',
    'low-the-client-adapter-api-is-stable-and-smaller',
    'low-undocumented-machinery-leaves-the-stable-api',
    'low-auth-events-take-the-user-the-details-and-the-time-service-constructors-are-internal',
    'low-more-names-only-the-framework-used-leave-the-api',
    'low-the-last-machinery-of-the-services-leaves-the-api',
    'low-passkeys-need-the-password-and-everysessionended-takes-the-time-last',
    'low-the-built-in-command-classes-are-no-longer-exported',
    'low-a-refused-command-argument-exits-with-2',
    'low-dev-and-start-are-reserved-for-the-launcher',
    'low-the-scheduler-writes-timezone-and-a-task-definition-is-read-only',
    'low-the-scheduler-names-the-time-a-task-was-due-dueat',
    'low-modulescheck-and-schemaproject-are-steps-of-marmeon-build',
    'low-schedulelist---json-writes-format-2',
    'low-the-live-stream-carries-its-protocol-version',
  ],
  '0.4.0': [
    'high-upgrade-with-every-process-of-the-old-release-stopped',
    'high-apps-made-with-the-starter-kit-take-its-auth-module-again',
    'high-a-migration-is-a-plan-up-and-down-describe-the-change-instead-of-running-it',
    'high-apps-made-with-makeauth-on-03-write-the-migrations-of-their-auth-tables',
    'high-the-app-reads-its-schema-from-the-migrations-and-refuses-queries-while-one-is-pending',
    'high-environment-variables-are-named-after-what-they-configure-and-their-unit',
    'high-an-app-with-marmeonredis-sets-app_name-or-redis_prefix',
    'high-an-app-on-postgres-sets-db_database-or-a-db_url-with-the-databases-name',
    'high-api-tokens-have-a-new-form-and-every-token-is-issued-again',
    'high-a-queued-listener-needs-a-stable-name-or-the-app-does-not-start',
    'high-an-exceptionhandler-with-a-report-method-no-longer-reports',
    'high-a-userprovider-writes-the-session-key-with-the-password-and-compares-both',
    'medium-auth-events-methods-and-types-are-named-after-signing-in',
    'medium-password-checks-and-sign-in-limits-are-part-of-auth',
    'medium-the-auth-stores-and-the-session-store-are-abstract-classes',
    'medium-the-session-and-remember-me-cookies-are-named-__host--over-https',
    'medium-pages-and-visits-give-pageinfo-not-the-page-object',
    'medium-a-controller-passes-the-status-and-headers-of-a-result-as-options',
    'medium-a-middleware-adds-to-the-request-context-and-never-replaces-a-key',
    'medium-useform-takes-the-route-parameters-as-an-option',
    'medium-the-databases-types-have-names-of-their-own-and-a-modules-database-runs-queries-only',
    'medium-the-migrations-of-a-module-come-only-from-the-app-or-its-workspace',
    'medium-the-page-clients-adapter-api-moves-to-marmeonhttpclientadapter',
    'low-the-page-protocol-has-a-version',
    'low-test-doubles-come-from-testing-and-the-internals-of-the-packages-are-no-longer-exported',
    'low-some-packages-and-options-are-experimental',
    'low-the-apps-definition-is-apart-from-the-options-that-boot-it',
    'low-the-schemas-of-the-frameworks-queued-payloads-are-standard-schemas',
    'low-marmeon-exits-with-2-when-a-command-is-called-wrongly',
    'low-a-cache-store-of-your-own-is-a-driver-and-its-locks-a-lockstore',
    'low-the-passkey-types-come-from-marmeonauthpasskeys',
    'low-a-packages-marmeon-field-holds-only-the-keys-the-protocol-knows',
    'low-next-takes-the-extension-when-any-member-of-a-union-adds-keys',
  ],

  '0.3.0': [
    'high-a-server-listens-on-127001-unless-host-says-otherwise',
    'high-accounts-keep-a-session-key-that-userproviderupdatesessionkey-compares-and-sets',
    'high-changing-a-second-factor-needs-a-second-factor-proven-in-the-last-15-minutes',
    'high-the-cookie-session-driver-is-gone',
    'high-remember-me-tokens-are-bound-to-the-account-state-and-need-an-account_fingerprint-column',
    'high-marmeon-start-refuses-a-development-node_env-that-comes-from-env',
    'medium-a-passkey-confirms-sudo-mode-and-some-actions-ask-for-the-password-again',
    'medium-sign-ins-remember-me-cookies-and-second-factor-proofs-have-upper-bounds',
    'medium-the-session-cookie-ends-when-the-browser-closes',
    'medium-a-second-factor-a-passkey-and-an-api-token-need-a-confirmed-address',
    'medium-open-uploads-are-capped-per-session-and-in-total',
    'medium-vite-reads-no-env-file-and-no-vite_-variable',
    'medium-apps-made-with-the-starter-kit-copy-its-security-fixes-by-hand',
    'low-confirming-a-second-factor-can-answer-signed-out',
    'low-livestreamrequest-takes-accounts-instead-of-account',
  ],
  '0.2.0': [
    'high-every-route-has-to-say-who-may-call-it',
    'medium-authattempt-and-authlogin-can-wait-for-a-second-factor',
    'low-a-custom-remembertokenstore-has-to-return-createdat',
    'low-loginvia-has-a-fourth-member-passkey',
  ],
};

/** `gh release create` stays a draft: `--draft` or `--draft=true`. gh reads the last flag and any value but `true` may mean false. */
const DRAFT = /\s--draft(?:=true)?(?=\s|$)/;
const NOT_DRAFT = /\s--draft=(?!true(?=\s|$))/;

/** A release's section: `## Upgrading to <version> from <version>`. Steps (`### …`) inside it keep the release as the section. */
const RELEASE_SECTION = /^## Upgrading to (\d+\.\d+\.\d+) from (\d+\.\d+\.\d+)\s*$/;

/** GitHub's anchor for a heading: lower case, punctuation dropped (not `-` and `_`), every space a hyphen. */
export function slug(heading: string): string {
  return heading
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\p{M}\s_-]/gu, '')
    .replace(/\s/g, '-');
}

/** Up to this version the changelog sections were written per package and differ; from the next version on every package has the same one. */
export const CHANGESETS_UNTIL = '0.1.2';

/** The name of every framework package fits what the stage job's trust check accepts: else the run stops after the build. */
export function checkPackageNames(packages: readonly FrameworkPackage[]): string[] {
  return packages
    .filter((pkg) => !PACKAGE_NAME.test(pkg.name))
    .map(
      (pkg) =>
        `${pkg.name}: not a name the stage job accepts (${PACKAGE_NAME_PATTERN}) — it would stop the release run after the build; rename the package or widen PACKAGE_NAME_PATTERN in scripts/check-release.ts and the stage step together`,
    );
}

/** The `publishConfig` of every framework package (as `pnpm pack` leaves it, without `exports`) is within {@link PUBLISH_CONFIG}: else the stage job refuses the tarball. */
export function checkPublishConfig(packages: readonly FrameworkPackage[]): string[] {
  const problems: string[] = [];

  for (const pkg of packages) {
    const config = (pkg.manifest as Record<string, unknown>).publishConfig;

    if (config === undefined) continue;
    const packed =
      typeof config === 'object' && config !== null && !Array.isArray(config)
        ? Object.fromEntries(Object.entries(config).filter(([key]) => key !== 'exports'))
        : config;
    const within =
      typeof packed === 'object' &&
      packed !== null &&
      !Array.isArray(packed) &&
      Object.entries(packed).every(([key, value]) => Object.hasOwn(PUBLISH_CONFIG, key) && PUBLISH_CONFIG[key] === value);

    if (!within)
      problems.push(
        `${pkg.name}: publishConfig holds more than ${JSON.stringify(PUBLISH_CONFIG)} (besides exports) — npm copies every key into its options, so the stage job refuses the tarball; keep other settings out of the manifest`,
      );
  }

  return problems;
}

/** The dependency fields in which a published package names another one only as `workspace:*`. */
const DEPENDENCY_FIELDS = ['dependencies', 'peerDependencies', 'optionalDependencies'] as const;

/** 1 · one version, and the internal ranges that carry it. */
export function checkVersion(_repository: string, packages: readonly FrameworkPackage[]): string[] {
  const problems: string[] = [];
  const versions = new Map<string, string[]>();

  for (const pkg of packages) versions.set(pkg.manifest.version, [...(versions.get(pkg.manifest.version) ?? []), pkg.name]);
  if (versions.size > 1) {
    const listed = [...versions].map(
      ([version, names]) =>
        `${version}: ${names.length > 3 ? `${names.slice(0, 3).join(', ')} and ${names.length - 3} more` : names.join(', ')}`,
    );

    problems.push(
      `the packages have ${versions.size} versions (${listed.join('; ')}) — one version for all (pnpm release:prepare)`,
    );
  }

  const published = new Set(packages.map((pkg) => pkg.name));

  for (const pkg of packages) {
    for (const field of DEPENDENCY_FIELDS) {
      const dependencies = (pkg.manifest[field] ?? {}) as Record<string, string>;

      for (const [name, range] of Object.entries(dependencies)) {
        if (published.has(name) && range !== 'workspace:*') {
          problems.push(
            `${pkg.name}: ${field}["${name}"] is "${range}" — a framework package depends on another with "workspace:*", so the release version reaches it`,
          );
        }
      }
    }
  }

  return problems;
}

/**
 * The packages the last preparation did not publish (`.github/released-packages`): their changelog may be a heading only until
 * `pnpm release:prepare` writes the first section. A missing or malformed record names nobody, so the exception never opens by a guess.
 */
export function packagesNewSinceLastRelease(repository: string, packages: readonly FrameworkPackage[]): ReadonlySet<string> {
  const file = join(repository, RELEASED_PACKAGES);
  const released = existsSync(file) ? parseReleasedPackages(readFileSync(file, 'utf8')) : undefined;

  return released === undefined ? new Set() : new Set(packages.map((pkg) => pkg.name).filter((name) => !released.has(name)));
}

/**
 * 2 · the changelogs: every published package has one, its top section is the version, and from the release after {@link CHANGESETS_UNTIL} on the section is the same everywhere.
 * A package the last preparation did not publish may have the heading only; the preparation writes its first section. `newPackages` is what the record says by default.
 */
export function checkChangelogs(
  repository: string,
  packages: readonly FrameworkPackage[],
  newPackages?: ReadonlySet<string>,
): string[] {
  const problems: string[] = [];
  const version = packages[0]?.manifest.version;
  let fresh = newPackages;
  const waiting = new Set<string>();

  for (const pkg of packages) {
    const file = join(pkg.dir, 'CHANGELOG.md');
    const where = `${pkg.name}: packages/${pkg.short}/CHANGELOG.md`;

    if (!existsSync(file)) {
      problems.push(`${where} is missing`);
      continue;
    }

    try {
      const top = parseChangelog(readFileSync(file, 'utf8')).sections[0]?.version;

      if (top === undefined && (fresh ??= packagesNewSinceLastRelease(repository, packages)).has(pkg.name)) {
        waiting.add(pkg.name);
      } else if (top !== pkg.manifest.version) {
        problems.push(
          `${where}: its first section is ${top === undefined ? 'missing' : `"## ${top}"`}, but the package is at ${pkg.manifest.version} — pnpm release:prepare writes it`,
        );
      }
    } catch (error) {
      problems.push(`${where}: ${(error as Error).message}`);
    }
  }

  if (problems.length === 0 && version !== undefined && parseVersion(version) && compareVersions(version, CHANGESETS_UNTIL) > 0) {
    const read = readReleaseSection(repository, version, waiting);

    if (typeof read !== 'string') problems.push(read.problem);
  }

  return problems;
}

/** The section `releaseSection` reads, or the problem it throws; the one place both the changelog check and {@link listsHardening} read it. */
function readReleaseSection(repository: string, version: string, waiting: ReadonlySet<string>): string | { problem: string } {
  try {
    return releaseSection(repository, version, waiting);
  } catch (error) {
    return { problem: (error as Error).message };
  }
}

/** The jobs of a workflow file: name → its lines (the YAML is simple enough to cut at the two-space job keys). */
function jobsOf(workflow: string): Map<string, string> {
  const jobs = new Map<string, string>();
  const lines = workflow.split('\n');
  const start = lines.findIndex((line) => /^jobs:\s*$/.test(line));

  if (start < 0) return jobs;
  let current: string | undefined;

  for (const line of lines.slice(start + 1)) {
    if (/^\S/.test(line)) break;
    const job = /^ {2}([\w-]+):\s*$/.exec(line);

    if (job) {
      current = job[1]!;
      jobs.set(current, '');
    } else if (current !== undefined) jobs.set(current, `${jobs.get(current)}${line}\n`);
  }

  return jobs;
}

/**
 * The steps of a job: the list of its own `steps:` key (at the job's key column, 4) cut at the `- ` items; a `steps:` nested in
 * another key is no list of steps. The list may sit at the indent of `steps:` itself; it ends at the first non-blank line
 * indented less, or indented the same and not an item, so a job key after the steps never counts as part of the last step.
 */
export function stepsOf(job: string): string[] {
  const lines = job.split('\n');
  const start = lines.findIndex((line) => /^ {4}steps:\s*$/.test(line));

  if (start < 0) return [];
  const indent = lines[start]!.length - lines[start]!.trimStart().length;
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => {
    const deep = line.length - line.trimStart().length;

    return line.trim() !== '' && (deep < indent || (deep === indent && !line.trimStart().startsWith('- ')));
  });
  const body = end < 0 ? rest : rest.slice(0, end);
  const item = /^(\s*)- /.exec(body.find((line) => /^\s*- /.test(line)) ?? '');

  if (!item) return [];
  const steps: string[] = [];

  for (const line of body) {
    if (line.startsWith(`${item[1]}- `)) steps.push(`${line}\n`);
    else if (steps.length > 0) steps[steps.length - 1] += `${line}\n`;
  }

  return steps;
}

/** The scripts of every `run:` in a text — inline or a block scalar (the lines indented deeper than the key). */
export function runScripts(text: string): string[] {
  const lines = text.split('\n');
  const scripts: string[] = [];

  for (const [index, line] of lines.entries()) {
    const key = /^(\s*)(?:- )?run:\s*(.*)$/.exec(line);

    if (!key) continue;
    const indent = blockHeaderColumn(line);

    if (indent === undefined) {
      scripts.push(key[2]!);
      continue;
    }

    const body: string[] = [];

    for (const next of lines.slice(index + 1)) {
      if (next.trim() !== '' && next.length - next.trimStart().length <= indent) break;
      body.push(next);
    }

    scripts.push(body.join('\n'));
  }

  return scripts;
}

/** The events under `on:` — `undefined` when `on:` is not a block (`on: push`, `on: [push]`). */
function eventsOf(workflow: string): string[] | undefined {
  const lines = workflow.split('\n');
  const start = lines.findIndex((line) => line.startsWith('on:'));

  if (start < 0 || !/^on:\s*$/.test(lines[start]!)) return undefined;
  const events: string[] = [];

  for (const line of lines.slice(start + 1)) {
    if (/^\S/.test(line)) break;
    const event = /^ {2}([\w-]+):/.exec(line);

    if (event) events.push(event[1]!);
  }

  return events;
}

const TREE_COMMAND = /^(?:checkout|switch|reset|restore|pull|merge|rebase|cherry-pick|worktree|stash|read-tree|apply|am)\b/;

/**
 * After the checkout of the release commit nothing may move the tree: a second checkout, a switch, a reset, a pull, a merge.
 * A scan over the whitespace-separated tokens, not a regex: a pattern restarts at every "git" of the line, and a line of
 * `git -! git -! …` would make each start read the rest of it.
 *
 * A start is a token that ends in "git" not preceded by a word character or "-". After it come options ("-x"), each with one
 * optional argument (a token that does not start with "-", or a lone "-"), and then the command.
 */
export function movesTheTree(text: string): boolean {
  const tokens = text.split(/\s+/);
  const isOption = (token: string) => token.length >= 2 && token.startsWith('-');
  const isArgument = (token: string) => token === '-' || (token !== '' && !token.startsWith('-'));
  // expectsCommand[j]: from token j on come options and then a command; afterOption[j]: the same, with an optional argument first.
  const expectsCommand = Array.from({ length: tokens.length + 2 }, () => false);
  const afterOption = Array.from({ length: tokens.length + 2 }, () => false);

  for (let j = tokens.length - 1; j >= 0; j--) {
    const token = tokens[j]!;

    expectsCommand[j] = TREE_COMMAND.test(token) || (isOption(token) && afterOption[j + 1]!);
    afterOption[j] = expectsCommand[j]! || (isArgument(token) && expectsCommand[j + 1]!);
  }

  return tokens.some(
    (token, i) => token.endsWith('git') && !/[\w-]/.test(token[token.length - 4] ?? ' ') && expectsCommand[i + 1]!,
  );
}

/** A command that continues on the next line (`\`) as one line, to look for a flag on it. */
const joined = (text: string) => text.replace(/\\\r?\n/g, ' ');

/** The commands of the draft step, line by line. */
const DRAFT_SCRIPT = [
  'node scripts/release-notes.ts "$VERSION" > "$RUNNER_TEMP/release-notes.md"',
  'gh release create "v$VERSION" --draft --verify-tag --title "v$VERSION" --notes-file "$RUNNER_TEMP/release-notes.md" --latest="$LATEST" --prerelease="$PRERELEASE"',
];

/** The commands of the staging step, line by line. */
const STAGE_SCRIPT = [
  'set -o pipefail',
  // The build job's output: anything but a bare hash would reach the log through the hash check's own messages.
  `[[ "$SUMS" =~ ^[0-9a-f]{128}$ ]] || { echo "::error::the build job's hash of SHA512SUMS is not a SHA-512 hash; this attempt staged nothing"; exit 1; }`,
  // A candidate is staged under `next` and nothing else; every other version under `latest` or `latest-<line>`, never `next`.
  'if [[ "$VERSION" == *-rc.* ]]; then [[ "$DIST_TAG" == next ]] || { echo "::error::a release candidate goes out under next only"; exit 1; }; else [[ "$DIST_TAG" =~ ^latest(-[0-9]+(\\.[0-9]+)?)?$ ]] || { echo "::error::a release goes out under latest or latest-<line>, never next"; exit 1; }; fi',
  'mkdir "$RUNNER_TEMP/empty"',
  'cd "$TARBALLS"',
  'printf \'%s  SHA512SUMS\\n\' "$SUMS" | sha512sum --check --strict -',
  // SHA512SUMS is the build job's file: before a command prints a name from it, every line must be a hash and a plain tarball name.
  `! grep -qvxE '[0-9a-f]{128}  [a-z0-9.-]+\\.tgz' SHA512SUMS || { echo "::error::SHA512SUMS has a line that is not a hash and a tarball name"; exit 1; }`,
  'sha512sum --check --strict SHA512SUMS',
  // Nothing but SHA512SUMS and the files it names, dotfiles and directories included: npm would read a planted .npmrc.
  'expected=$( { echo ./SHA512SUMS; awk \'{ print "./" $2 }\' SHA512SUMS; } | sort )',
  'found=$(find . -mindepth 1 | sort)',
  'test "$expected" = "$found"',
  'cat SHA512SUMS',
  'cd "$RUNNER_TEMP/empty"',
  // Every package must trust this workflow before the first one is staged: the token exchange of npm, one fresh ID token each; its answer is discarded.
  'failures=0',
  'while read -r _ name; do',
  `test "\${name%-"$VERSION".tgz}" != "$name" || { echo "::error::$name is not a tarball of version $VERSION"; exit 1; }`,
  // Defence in depth: refuse the tarball shapes known to make tar and npm read different manifests (a second package.json under another spelling, a tar that reads past zero blocks so that a second package.json behind one is seen, entries that are not plain files).
  `members=$(tar -tizf "$TARBALLS/$name" < /dev/null 2> /dev/null) || members=`,
  `kinds=$(tar -tvizf "$TARBALLS/$name" < /dev/null 2> /dev/null | cut -c1) || kinds=`,
  `if ! { [[ -n "$members" && -n "$kinds" && "$(grep -cxF package/package.json <<< "$members")" == 1 ]] && ! grep -qvE '^package/' <<< "$members" && ! grep -qE '//|(^|/)\\.\\.?(/|$)' <<< "$members" && ! grep -qvx -- - <<< "$kinds"; }; then`,
  `echo "::error::$name is not a tarball the stage job accepts; this attempt staged nothing"`,
  'exit 1',
  'fi',
  `info=$(tar -xizOf "$TARBALLS/$name" package/package.json < /dev/null 2> /dev/null | jq -r '${PUBLISH_CONFIG_JQ}') || info=`,
  'package=${info% *}',
  `[[ "$package" =~ ${PACKAGE_NAME_PATTERN} ]] || { echo "::error::$name holds a package name that is not one of ours"; exit 1; }`,
  `[[ "\${info##* }" == true ]] || { echo "::error::$package has a publishConfig the stage job does not accept; this attempt staged nothing"; exit 1; }`,
  // The credentials go through stdin (-H @-), never onto a command line.
  `token=$(curl -q --proto '=https' -sS --max-time 10 -H @- "$ACTIONS_ID_TOKEN_REQUEST_URL&audience=npm:registry.npmjs.org" <<< "Authorization: Bearer $ACTIONS_ID_TOKEN_REQUEST_TOKEN" | jq -r '.value // empty') || token=`,
  'status=no-id-token',
  `if [[ -n "$token" ]]; then`,
  // npm counts a 2xx without a token in the body as a failure. The body goes straight into jq: of the token only "there is one" comes out, never a shell variable or a file.
  `exchange=$(curl -q --proto '=https' -sS --max-time 10 -X POST -H @- -o - -w '\\n%{http_code}' "https://registry.npmjs.org/-/npm/v1/oidc/token/exchange/package/\${package/\\//%2F}" <<< "Authorization: Bearer $token" | jq -Rrs '(split("\\n") | last) as $code | .[:length - ($code | length) - 1] as $body | "\\($code) \\($body | try (fromjson | (.token | type == "string" and length > 0)) catch false)"') || exchange='failed false'`,
  'status=${exchange% *}',
  `[[ "$status" =~ ^2[0-9][0-9]$ && "\${exchange#* }" != true ]] && status="$status-without-token"`,
  'fi',
  `[[ "$status" =~ ^2[0-9][0-9]$ ]] && continue`,
  'failures=$((failures + 1))',
  `if [[ "$status" =~ ^(401|403|404)$ ]]; then`,
  `echo "::error::$package has no working trusted publisher for the environment npm-release (exchange: $status); this attempt staged nothing: run npm trust github $package --repository marmeon/marmeon --file release.yml --environment npm-release --allow-stage-publish, then Re-run failed jobs"`,
  'else',
  `echo "::error::$package: could not ask the registry (exchange: $status); this attempt staged nothing: Re-run failed jobs"`,
  'fi',
  `done < "$TARBALLS/SHA512SUMS"`,
  `test "$failures" = 0 || exit 1`,
  // Up to 60 requests of 10 seconds at most: the staging keeps the time the job has left.
  `test "$SECONDS" -lt 300 || { echo "::error::the trust check took $SECONDS seconds; this attempt staged nothing: Re-run failed jobs"; exit 1; }`,
  // npm's --json prints an error's code on stdout; a transient one is tried again 3 times in all, a 409 is skipped only after an uncertain error of the same tarball or in a re-run, every other code stops. No attempt starts after 780 seconds; one takes 310 at most with the fetch timeout of 60, inside the job's 25 minutes.
  'run_attempt=${GITHUB_RUN_ATTEMPT:-1}',
  '[[ "$run_attempt" =~ ^[0-9]{1,6}$ ]] || run_attempt=1',
  'delays=(15 45)',
  'skipped=0',
  'while read -r _ name; do',
  'test "${name%-"$VERSION".tgz}" != "$name"',
  'package=$(tar -xizOf "$TARBALLS/$name" package/package.json < /dev/null 2> /dev/null | jq -r .name)',
  'attempt=1',
  'uncertain=0',
  'while true; do',
  `test "$SECONDS" -lt 780 || { echo "::error::$package ran out of time; this attempt may have staged packages: Re-run failed jobs"; exit 1; }`,
  'code=unreadable',
  // Flags win over the manifest's publishConfig: they pin the registry (--scope: an unscoped package takes its registry from the scope too), the proxies, strict-ssl and cafile; a `ca` from a manifest can only make TLS fail, so it is not pinned.
  'if out=$(npm stage publish "$TARBALLS/$name" --provenance --access public --tag="$DIST_TAG" --registry=https://registry.npmjs.org/ --@marmeon:registry=https://registry.npmjs.org/ --scope=@marmeon --strict-ssl=true --proxy=null --https-proxy=null --cafile=null --fetch-timeout=60000 --json < /dev/null); then',
  `id=$(jq -r --arg package "$package" '.[$package].stageId | strings' <<< "$out" 2> /dev/null) || id=`,
  'if [[ "$id" =~ ^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$ ]]; then echo "+ $package@$VERSION (staged with id $id)"; break; fi',
  'else',
  `code=$(jq -r '.error.code | strings' <<< "$out" 2> /dev/null) || code=unreadable`,
  '[[ "$code" =~ ^[A-Z][A-Z0-9_]{1,30}$ ]] || code=unreadable',
  'fi',
  'status=',
  'if [[ "$code" =~ ^E([0-9]{3})$ ]]; then status=${BASH_REMATCH[1]}; fi',
  'if [[ "$status" == 409 ]]; then',
  'if [[ "$uncertain" == 1 || "$run_attempt" -gt 1 ]]; then',
  `echo "::warning::$package@$VERSION was staged before (the registry answered 409); skipped, ${VERIFY_HINT} shows whether it is this run's tarball"`,
  'skipped=$((skipped + 1))',
  'break',
  'fi',
  `echo "::error::$package@$VERSION is on the registry already: it was staged or rejected before this run, so it is not this run's upload; this run tags nothing, but do not re-run: a re-run skips it and tags v$VERSION; look at what is staged (CONTRIBUTING.md, When a run fails)"`,
  'exit 1',
  'fi',
  `[[ "$status" =~ ^(429|500|502|503|504)$ || "$code" =~ ^(ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|ENOTFOUND|EPIPE|ERR_SOCKET_TIMEOUT|ECONNECTIONTIMEOUT|EIDLETIMEOUT|ERESPONSETIMEOUT|ETRANSFERTIMEOUT|FETCH_ERROR|ENEEDAUTH)$ ]] || { echo "::error::$package is not confirmed as staged: the registry answered $code; this attempt may have staged packages"; exit 1; }`,
  `test "$attempt" -lt 3 || { echo "::error::$package is not confirmed as staged after 3 attempts: the registry answered $code; this attempt may have staged packages: Re-run failed jobs"; exit 1; }`,
  // The POST may have been processed (so a 409 after it is this run's own upload) only after these: not after a refusal, a missing login or no connection.
  'if [[ "$status" =~ ^(500|502|503|504)$ || "$code" =~ ^(ETIMEDOUT|ECONNRESET|EPIPE|ERR_SOCKET_TIMEOUT|ECONNECTIONTIMEOUT|EIDLETIMEOUT|ERESPONSETIMEOUT|ETRANSFERTIMEOUT|FETCH_ERROR)$ ]]; then uncertain=1; fi',
  'sleep "${delays[attempt - 1]}"',
  'attempt=$((attempt + 1))',
  'done',
  'done < "$TARBALLS/SHA512SUMS"',
  `test "$skipped" = 0 || echo "::notice::$skipped package(s) were staged before this attempt and skipped: ${VERIFY_HINT} must pass before you approve"`,
];

/** The commands of the tag step, line by line. */
const TAG_SCRIPT = [
  'set -o pipefail',
  'test "$(git rev-parse HEAD)" = "$COMMIT"',
  'existing=$(git ls-remote origin "refs/tags/v$VERSION^{}" | cut -f1)',
  'if [ -z "$existing" ]; then existing=$(git ls-remote origin "refs/tags/v$VERSION" | cut -f1); fi',
  'if [ -z "$existing" ]; then',
  `git -c user.name='github-actions[bot]' -c user.email='41898282+github-actions[bot]@users.noreply.github.com' tag -a "v$VERSION" -m "v$VERSION" "$COMMIT"`,
  `encoded=$(printf 'x-access-token:%s' "$GH_TOKEN" | base64 -w0)`,
  'echo "::add-mask::$encoded"',
  'git -c "http.https://github.com/.extraheader=AUTHORIZATION: basic $encoded" push origin "refs/tags/v$VERSION"',
  'elif [ "$existing" = "$COMMIT" ]; then',
  'echo "::notice::v$VERSION is already tagged on $COMMIT"',
  'else',
  'echo "::error::v$VERSION already points to $existing, not to the release commit $COMMIT"',
  'exit 1',
  'fi',
];

/** The env of the staging step: the only step that runs npm, with these variables and no other. */
const STAGE_ENV: Readonly<Record<string, string>> = {
  TARBALLS: '${{ runner.temp }}/tarballs',
  SUMS: '${{ needs.build.outputs.sums }}',
  VERSION: '${{ needs.build.outputs.version }}',
  DIST_TAG: '${{ needs.build.outputs.dist-tag }}',
  NPM_CONFIG_USERCONFIG: '${{ runner.temp }}/no-userconfig',
  NPM_CONFIG_GLOBALCONFIG: '${{ runner.temp }}/no-globalconfig',
};

const commands = (lines: readonly string[]) => lines.map((line) => `\`${line}\``).join(', ');

const stageScriptMessage = (where: string, name: string) =>
  `${where}: the job "${name}" stages with exactly ${commands(STAGE_SCRIPT)} — the hash of SHA512SUMS and of every tarball and the trusted publisher of every package are checked before the first npm stage publish, and only the files SHA512SUMS names are staged with the build job's dist-tag`;

const stageEnvMessage = (where: string, name: string) =>
  `${where}: the job "${name}" stages with the env ${Object.keys(STAGE_ENV).sort().join(', ')} and no other (NPM_CONFIG_USERCONFIG and NPM_CONFIG_GLOBALCONFIG are two different files that do not exist, \${{ runner.temp }}/no-userconfig and /no-globalconfig; npm refuses one file for both) — npm reads its settings, a proxy and a registry among them, from the environment and from npmrc files`;

const stageStepsMessage = (where: string, name: string) =>
  `${where}: the job "${name}" has exactly three steps — the download of the artifact, actions/setup-node, the staging: it holds the OIDC token and runs nothing else`;

const releaseStepsMessage = (where: string, name: string) =>
  `${where}: the job "${name}" has exactly four steps — the checkout, actions/setup-node, the tag, the draft: it holds the write token and runs nothing else`;

const nodeVersionMessage = (where: string, name: string, nvmrc: string | undefined) =>
  `${where}: the job "${name}" sets up Node with "node-version: ${nvmrc ?? '<the version of .nvmrc>'}" — the job has no checkout to read .nvmrc from, so the version is written out and kept equal to .nvmrc, the Node that built the tarballs`;

const tagScriptMessage = (where: string, name: string) =>
  `${where}: the job "${name}" tags with exactly these commands, one per line: ${commands(TAG_SCRIPT)} — it holds the write token: a line in a quote, a forced tag or push, or another command would change what is tagged or where the token goes`;

const draftScriptMessage = (where: string, name: string) =>
  `${where}: the job "${name}" drafts with exactly these commands, one per line: ${commands(DRAFT_SCRIPT)} — a quote that spans two lines or another command would change what is published`;

/** An action reference as the rules read it: lower case, unquoted, the full SHA. */
const ACTION_REF = /^[a-z0-9][a-z0-9._/-]*@[0-9a-f]{40}$/;

/**
 * Every `uses` in the tree (a step's own, one under `with` or anywhere else) must be a one-line value in the plain form
 * `<action>@<full SHA>` (lower case). The rules then compare the start of the value (`actions/checkout@`) without a quote or a case to spell around.
 */
export function actionRefProblems(where: string, node: YamlNode): string[] {
  const problems: string[] = [];

  function walk(current: YamlNode): void {
    if (current.kind === 'list') current.items.forEach(walk);
    if (current.kind !== 'map') return;

    for (const [key, child] of current.entries) {
      if (key === 'uses' && !(child.kind === 'scalar' && ACTION_REF.test(child.raw)))
        problems.push(
          `${where}: "${child.kind === 'scalar' ? child.raw : `a ${child.kind}`}" is not pinned to a commit in the plain form <action>@<full SHA> (unquoted, lower case) — every action is pinned by its full SHA, and a quoted or upper-case reference would slip past the rules for one action`,
        );
      walk(child);
    }
  }

  walk(node);

  return problems;
}

/**
 * `release.yml` read key by key, for the three jobs: the keys of the workflow and of every job, the inputs of every action and the
 * `env` of every step are exact lists with their values as written (but for the `fetch-depth` of the build checkout); the steps of
 * the build job have an allow list of keys (`name` and `id` are optional), those of stage and release exactly the keys of their kind; the
 * staging, the tag and the draft step run exactly their scripts, line by line. The checks on the text stay as a second layer and
 * check, among other things, the order of the build job (guard, install, pack:check, pack), the pack script, the upload as its last
 * step, no action after the guard, the `fetch-depth: 0` checkout before it and no expression in a script. Both layers report, and
 * the findings are merged.
 */
export function releaseTreeProblems(where: string, tree: YamlMap, nvmrc: string | undefined): string[] {
  const problems: string[] = [];
  const mapIn = (what: string, node: YamlNode | undefined, why: string): YamlMap | undefined => {
    if (node?.kind === 'map') return node;
    problems.push(`${where}: ${what} is ${node === undefined ? 'missing' : `a ${node.kind}, not a map`} — ${why}`);

    return undefined;
  };
  const keys = (
    what: string,
    map: YamlMap | undefined,
    allowed: readonly string[],
    why: string,
    required?: readonly string[],
  ) => {
    if (map) problems.push(...keyProblems(where, what, map, allowed, why, required));
  };
  const values = (what: string, map: YamlMap | undefined, wanted: Readonly<Record<string, string>>, why: string) => {
    if (map) problems.push(...valueProblems(where, what, map, wanted, why));
  };
  const exact = (what: string, node: YamlNode | undefined, wanted: Readonly<Record<string, string>>, why: string) => {
    const map = mapIn(what, node, why);

    if (map) problems.push(...exactProblems(where, what, map, wanted, why));
  };
  const output = (source: string) => `\${{ ${source} }}`;
  const STEP_KEYS_WHY =
    'a step key such as if, shell, working-directory, continue-on-error or timeout-minutes would change how the step runs or whether it runs at all';
  const ACTION_WHY = 'the step runs exactly this action with exactly these inputs';
  const SCRIPT_WHY = 'the step runs exactly its own script';
  const PERMISSIONS_WHY = 'the scopes of a job are what its token can do';

  keys(
    'the workflow',
    tree,
    ['name', 'on', 'concurrency', 'permissions', 'jobs'],
    'a key at the top (env, defaults, run-name) would reach every job, the ones that hold a token too',
  );
  exact('"on"', tree.entries.get('on'), { workflow_dispatch: '' }, 'a release is started by hand, by someone with write access');
  exact(
    '"concurrency"',
    tree.entries.get('concurrency'),
    { group: 'release', 'cancel-in-progress': 'false' },
    'two releases never run side by side, and a running one is never cancelled halfway through staging',
  );
  exact(
    'the workflow\'s "permissions"',
    tree.entries.get('permissions'),
    { contents: 'read' },
    'each job asks for what it needs',
  );
  const jobs = mapIn('"jobs"', tree.entries.get('jobs'), 'the three jobs are read by their names');

  keys('"jobs"', jobs, ['build', 'stage', 'release'], 'the three jobs hold the tokens; a fourth would run beside them');

  /** The steps of a job as maps, each with its shape checked: one action or one script, the keys of that kind and no other. */
  function stepListOf(name: string, job: YamlMap, generic: boolean): YamlMap[] {
    const node = job.entries.get('steps');
    const items = listOf(node);

    if (node !== undefined && items === undefined)
      problems.push(`${where}: the job "${name}" has steps that are no list — the steps are read one by one`);
    const steps = (items ?? []).filter((item): item is YamlMap => item.kind === 'map');

    for (const [index, step] of steps.entries()) {
      const what = `step ${index + 1} of the job "${name}"`;
      const action = step.entries.has('uses');

      if (action === step.entries.has('run')) {
        problems.push(
          `${where}: ${what} has ${action ? 'both "uses" and "run"' : 'neither "uses" nor "run"'} — a step is one action or one script`,
        );
        continue;
      }

      // The steps of stage and release are held to the exact keys of their kind below (actionStep, scriptStep).
      // `[]`, not the default: with no `required` argument every allowed key would be required, and the branch above already demands uses or run.
      if (generic) keys(what, step, action ? ['name', 'id', 'uses', 'with'] : ['name', 'id', 'env', 'run'], STEP_KEYS_WHY, []);
    }

    return steps;
  }

  /** The step at `index`: a given action with exactly its inputs. */
  function actionStep(
    name: string,
    steps: readonly YamlMap[],
    index: number,
    action: string,
    wanted: Readonly<Record<string, string>>,
    why: string,
  ): void {
    const step = steps[index];
    const what = `step ${index + 1} of the job "${name}"`;

    if (step === undefined) return;
    keys(what, step, ['uses', 'with'], ACTION_WHY);

    if (!(valueOf(step.entries.get('uses')) ?? '').startsWith(`${action}@`))
      problems.push(
        `${where}: ${what} uses ${valueOf(step.entries.get('uses')) ?? 'something that is no plain value'} — here ${action}: ${why}`,
      );
    const given = mapIn(`the "with" of ${what}`, step.entries.get('with'), ACTION_WHY);

    if (given === undefined) return;
    problems.push(...exactProblems(where, `the "with" of ${what}`, given, wanted, why));
  }

  /** The step at `index`: a script with its env and exactly its commands. */
  function scriptStep(
    name: string,
    steps: readonly YamlMap[],
    index: number,
    env: Readonly<Record<string, string>>,
    script: readonly string[],
    message: string,
    envWhy: string,
  ): void {
    const step = steps[index];
    const what = `step ${index + 1} of the job "${name}"`;

    if (step === undefined) return;
    keys(what, step, ['name', 'env', 'run'], SCRIPT_WHY);
    exact(`the env of ${what}`, step.entries.get('env'), env, envWhy);
    const run = step.entries.get('run');

    if (run?.kind !== 'scalar' || !run.block) {
      problems.push(`${where}: ${what} has a "run" that is no block of lines (run: |) — ${SCRIPT_WHY}`);

      return;
    }

    if ((scriptOf(step) ?? []).join('\n') !== script.join('\n')) problems.push(message);
  }

  const build = mapIn('the job "build"', jobs?.entries.get('build'), 'the job that packs and hashes the tarballs');

  if (build) {
    const what = 'the job "build"';
    const why =
      'it packs the tarballs and hashes them itself, so a key such as container, defaults, services or strategy would change what is staged without a hash showing it';

    keys(what, build, ['name', 'runs-on', 'timeout-minutes', 'permissions', 'outputs', 'steps'], why);
    values(what, build, { 'runs-on': 'ubuntu-latest' }, "the job runs on GitHub's own runner");

    const minutes = build.entries.get('timeout-minutes');

    if (minutes !== undefined && !/^\d+$/.test(valueOf(minutes) ?? ''))
      problems.push(`${where}: ${what} has a "timeout-minutes" that is no plain number of minutes — ${why}`);
    exact('the permissions of the job "build"', build.entries.get('permissions'), { contents: 'read' }, PERMISSIONS_WHY);
    exact(
      'the outputs of the job "build"',
      build.entries.get('outputs'),
      {
        commit: output('steps.guard.outputs.commit'),
        version: output('steps.guard.outputs.version'),
        latest: output('steps.guard.outputs.latest'),
        prerelease: output('steps.guard.outputs.prerelease'),
        'dist-tag': output('steps.guard.outputs.dist-tag'),
        sums: output('steps.pack.outputs.sums'),
      },
      'the staging and the release job work on these, and on nothing else of the build job',
    );

    const steps = stepListOf('build', build, true);
    const guards = steps.filter((step) => valueOf(step.entries.get('id')) === 'guard');

    if (guards.length !== 1 || (scriptOf(guards[0]!) ?? []).join('\n') !== 'node scripts/release-guard.ts')
      problems.push(
        `${where}: the job "build" has no one step with the id "guard" that runs exactly \`node scripts/release-guard.ts\` — it picks the release commit and refuses a version that is tagged or on npm; a line of that text inside another script is no step`,
      );
    else if (guards[0]!.entries.get('run')?.kind === 'scalar' && (guards[0]!.entries.get('run') as YamlScalar).block)
      problems.push(
        `${where}: the guard step of the job "build" has a "run" that is a block (run: |) — it is the one line \`run: node scripts/release-guard.ts\``,
      );

    for (const [index, step] of steps.entries()) {
      const stepWhat = `step ${index + 1} of the job "build"`;
      const uses = step.entries.get('uses');

      if (uses === undefined) {
        const env = step.entries.get('env');

        if (env === undefined) continue;
        if (valueOf(step.entries.get('id')) !== 'pack')
          problems.push(
            `${where}: ${stepWhat} has an "env" — only the step with the id "pack" has one, a variable here reaches the build`,
          );
        else
          exact(
            `the env of ${stepWhat}`,
            env,
            { COMMIT: output('steps.guard.outputs.commit') },
            'the pack step checks the tree against the commit the guard picked, and no other variable reaches it',
          );
        continue;
      }

      const action = valueOf(uses) ?? '';
      /** The `with` of an action that takes inputs. */
      const inputs = () => mapIn(`the "with" of ${stepWhat}`, step.entries.get('with'), ACTION_WHY);

      if (action.startsWith('actions/checkout@')) {
        const given = inputs();

        if (given === undefined) continue;
        keys(
          `the "with" of ${stepWhat}`,
          given,
          ['fetch-depth', 'persist-credentials'],
          'the token must not stay in .git/config',
          ['persist-credentials'],
        );
        values(`the "with" of ${stepWhat}`, given, { 'persist-credentials': 'false' }, 'the token must not stay in .git/config');
      } else if (action.startsWith('pnpm/action-setup@')) {
        keys(stepWhat, step, ['uses'], 'pnpm/action-setup reads its version from package.json, nothing else configures it');
      } else if (action.startsWith('actions/setup-node@')) {
        const given = inputs();

        if (given === undefined) continue;
        problems.push(
          ...exactProblems(
            where,
            `the "with" of ${stepWhat}`,
            given,
            { 'node-version-file': '.nvmrc', 'package-manager-cache': 'false' },
            'the Node of .nvmrc, and no store restored by the action; a mirror or another input would change what runs',
          ),
        );
      } else if (action.startsWith('actions/upload-artifact@')) {
        const given = inputs();

        if (given === undefined) continue;
        problems.push(
          ...exactProblems(
            where,
            `the "with" of ${stepWhat}`,
            given,
            {
              name: 'tarballs',
              path: '${{ runner.temp }}/tarballs',
              'retention-days': '1',
              'if-no-files-found': 'error',
            },
            'the staging job downloads exactly this artifact',
          ),
        );
      } else {
        problems.push(
          `${where}: ${stepWhat} uses ${action || 'something that is no plain value'} — the build job runs actions/checkout, pnpm/action-setup, actions/setup-node and actions/upload-artifact, no other action`,
        );
      }
    }
  }

  const stage = mapIn('the job "stage"', jobs?.entries.get('stage'), 'the job that holds the OIDC token');

  if (stage) {
    const what = 'the job "stage"';
    const why =
      'it holds the OIDC token, so a key such as container, defaults, services, strategy or env would run or change what the token meets';

    keys(what, stage, ['name', 'needs', 'runs-on', 'timeout-minutes', 'environment', 'permissions', 'steps'], why);
    values(what, stage, { needs: 'build' }, 'the job stages what the build job packed and hashed, and waits for nothing else');
    values(what, stage, { 'runs-on': 'ubuntu-latest' }, 'trusted publishing needs a GitHub-hosted runner');
    values(
      what,
      stage,
      { 'timeout-minutes': '25' },
      'the staging may take 25 minutes and no more: its attempts are timed to fit',
    );
    values(what, stage, { environment: ENVIRONMENT }, `npm trusts the staging only from the environment ${ENVIRONMENT}`);
    exact(
      'the permissions of the job "stage"',
      stage.entries.get('permissions'),
      { contents: 'read', 'id-token': 'write' },
      PERMISSIONS_WHY,
    );
    const steps = stepListOf('stage', stage, false);

    if (steps.length !== 3) problems.push(stageStepsMessage(where, 'stage'));
    actionStep(
      'stage',
      steps,
      0,
      'actions/download-artifact',
      { name: 'tarballs', path: '${{ runner.temp }}/tarballs' },
      'the job downloads exactly the artifact the build job uploaded',
    );
    // The job has no checkout to read .nvmrc from: the Node of the build job is written out and kept equal to .nvmrc.
    const written = valueOf(mapOf(steps[1]?.entries.get('with'))?.get('node-version'));
    const version = nvmrc ?? (written !== undefined && /^\d+\.\d+\.\d+$/.test(written) ? written : '<the version of .nvmrc>');

    if (written !== version) problems.push(nodeVersionMessage(where, 'stage', nvmrc));
    actionStep(
      'stage',
      steps,
      1,
      'actions/setup-node',
      { 'node-version': version, 'package-manager-cache': 'false' },
      'the Node of the build job, and no store restored by the action',
    );
    scriptStep(
      'stage',
      steps,
      2,
      STAGE_ENV,
      STAGE_SCRIPT,
      stageScriptMessage(where, 'stage'),
      'npm reads its settings, a proxy and a registry among them, from the environment',
    );
  }

  const release = mapIn('the job "release"', jobs?.entries.get('release'), 'the job that holds the write token');

  if (release) {
    const what = 'the job "release"';
    const why =
      'it holds the write token, so a key such as container, defaults, services, strategy or env would run or change what the token meets';

    keys(what, release, ['name', 'needs', 'runs-on', 'timeout-minutes', 'permissions', 'steps'], why);
    values(what, release, { needs: '[build, stage]' }, 'the release job waits for build and stage: it tags only what was staged');
    values(what, release, { 'runs-on': 'ubuntu-latest' }, "the job runs on GitHub's own runner");
    values(
      what,
      release,
      { 'timeout-minutes': '10' },
      'the tag and the draft take minutes; a longer job holds the write token for nothing',
    );
    exact('the permissions of the job "release"', release.entries.get('permissions'), { contents: 'write' }, PERMISSIONS_WHY);
    const steps = stepListOf('release', release, false);

    if (steps.length !== 4) problems.push(releaseStepsMessage(where, 'release'));
    actionStep(
      'release',
      steps,
      0,
      'actions/checkout',
      { ref: output('needs.build.outputs.commit'), 'persist-credentials': 'false' },
      'the job checks out the release commit the guard picked, and leaves no credentials in .git/config',
    );
    actionStep(
      'release',
      steps,
      1,
      'actions/setup-node',
      { 'node-version-file': '.nvmrc', 'package-manager-cache': 'false' },
      'the Node of .nvmrc, and no store restored by the action',
    );
    const token = output('github.token');
    const version = output('needs.build.outputs.version');

    scriptStep(
      'release',
      steps,
      2,
      { GH_TOKEN: token, VERSION: version, COMMIT: output('needs.build.outputs.commit') },
      TAG_SCRIPT,
      tagScriptMessage(where, 'release'),
      'the script reads these variables, and one it does not name could change what is tagged or where the token goes',
    );
    scriptStep(
      'release',
      steps,
      3,
      {
        GH_TOKEN: token,
        VERSION: version,
        LATEST: output('needs.build.outputs.latest'),
        PRERELEASE: output('needs.build.outputs.prerelease'),
      },
      DRAFT_SCRIPT,
      draftScriptMessage(where, 'release'),
      'the script reads these variables, and one it does not name could change what is drafted or where the token goes',
    );
  }

  return problems;
}

/**
 * The text of the regular file at `file`: opened once, checked with `fstat` on the descriptor it was opened as and read through it, so
 * the file cannot change between the check and the read. `null` for a file that is not there (also a parent that is a file),
 * `undefined` for anything else that is not a regular file (a directory, a FIFO); the open does not block on a FIFO. Every other error
 * (EACCES …) is thrown: a check that cannot read its file does not pass it.
 */
export function readRegularFile(file: string): string | null | undefined {
  let descriptor: number;

  try {
    descriptor = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;

    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    throw error;
  }

  try {
    return fstatSync(descriptor).isFile() ? readFileSync(descriptor, 'utf8') : undefined;
  } finally {
    closeSync(descriptor);
  }
}

/** 4 · the release workflow. */
export function checkWorkflow(repository: string): string[] {
  const file = join(repository, '.github/workflows/release.yml');

  const source = readRegularFile(file);

  if (source === null) return ['.github/workflows/release.yml is missing'];
  // A directory or other non-file here is reported by checkWorkflowFiles; reading it would throw.
  if (source === undefined) return [];
  const workflow = yamlText(source);
  const code = codeOf(workflow); // comments say what must not happen — read only the YAML
  const where = 'release.yml';
  const problems: string[] = textProblems(where, workflow);
  const tree = readWorkflow(where, workflow);
  const nvmrc = existsSync(join(repository, '.nvmrc')) ? readFileSync(join(repository, '.nvmrc'), 'utf8').trim() : undefined;

  if (typeof tree === 'string') problems.push(tree);

  if (hidesKeys(code))
    problems.push(`${where}: an explicit key ("? key") or an escaped quoted key — the rules read keys as plain text`);

  // Exactly "contents: read": a scope added here (id-token: write) would reach every job, the build job that runs the repository's code too.
  if (defaultGrantsOf(code)?.join() !== 'contents: read')
    problems.push(
      `${where}: the workflow's default "permissions:" must be exactly "contents: read" — each job asks for what it needs`,
    );
  // One block, its grants on indented lines: a second block or `permissions: contents: read` on one line is not a workflow GitHub starts.
  const defaults = [...code.matchAll(/^["']?permissions["']?[ \t]*:[ \t]*(\S.*)?$/gm)];

  if (defaults.length !== 1 || defaults[0]![1] !== undefined)
    problems.push(`${where}: exactly one workflow-level "permissions:", with its grants on indented lines`);
  // An anchor, alias or tag on a value (`id-token: *w`, `!!str write`) hides what a grant says from a reader of plain text.
  if (/^\s*(?:- )?["']?[\w.-]+["']?\s*:\s+[&*!]/m.test(code))
    problems.push(`${where}: a YAML anchor, alias or tag — the rules read values as plain text`);
  if (/^env:/m.test(code))
    problems.push(
      `${where}: an env: for the whole workflow — every job, the staging one too, would inherit it; set variables on the step that needs them`,
    );
  if (/\bnpm\s+publish\b/.test(code))
    problems.push(
      `${where}: "npm publish" — npm ignores publishConfig.exports and ships the @marmeon/source condition; pnpm packs the packages and npm stages the tarballs`,
    );
  if (/NPM_TOKEN|NODE_AUTH_TOKEN|_authToken|registry-url:/.test(code))
    problems.push(
      `${where}: an npm token or registry-url — trusted publishing (OIDC) needs no token, and none may sit in the repository`,
    );
  if (/\bpnpm\s+(?:-r\s+|--recursive\s+)?publish\b/.test(code))
    problems.push(
      `${where}: a plain "pnpm publish" — every release is staged (npm stage publish) and waits for a maintainer's 2FA approval`,
    );
  if (/\bpnpm\s+(?:run\s+)?(?:-r\s+|--recursive\s+)?stage\b|\brelease:stage\b/.test(code))
    problems.push(
      `${where}: pnpm stage or release:stage — pnpm would run in the job that holds the OIDC token; the tarballs the build job packed are staged with "npm stage publish"`,
    );

  for (const line of joined(code).split('\n')) {
    if (/\bgh\s+release\s+create\b/.test(line) && (!DRAFT.test(line) || NOT_DRAFT.test(line))) {
      problems.push(
        `${where}: "${line.trim()}" creates a public GitHub Release — only a draft (--draft): the maintainer publishes it after approving on npm`,
      );
    }

    if (/\bgh\s+release\s+edit\b/.test(line) && NOT_DRAFT.test(line))
      problems.push(`${where}: "${line.trim()}" publishes a GitHub Release — only the maintainer does, by hand`);
  }

  if (/["']?\buses["']?\s*:\s*\S*(?:create-release|action-gh-release)\b/.test(code))
    problems.push(`${where}: a release action — the release is drafted with "gh release create --draft"`);
  const events = eventsOf(code);

  if (events?.join() !== 'workflow_dispatch') {
    problems.push(
      `${where}: "on:" holds ${events === undefined ? 'no block of events' : events.join(', ') || 'nothing'} — only workflow_dispatch: a release is started by hand, by someone with write access`,
    );
  }

  // The dist-tag and the prerelease flag follow from the version the guard checked, never from what the person starting the run types.
  if (/\binputs\b/.test(code))
    problems.push(
      `${where}: a workflow input — the dist-tag (--tag) and the prerelease flag come from the release-guard outputs alone, nothing the person starting the run types`,
    );
  for (const line of joined(code).split('\n')) {
    if (/(?<![\w-])--tag(?!="\$DIST_TAG"(?=[ \t]|$))/.test(line) && !/^[ \t]*#/.test(line))
      problems.push(`${where}: "${line.trim()}" sets a --tag other than --tag="$DIST_TAG" — the dist-tag is the guard's output`);
    if (/(?<![\w-])--prerelease(?!="\$PRERELEASE"(?=[ \t]|$))/.test(line) && !/^[ \t]*#/.test(line))
      problems.push(
        `${where}: "${line.trim()}" sets a --prerelease other than --prerelease="$PRERELEASE" — the flag is the guard's output`,
      );
  }

  if (/\bsecrets\b/.test(code))
    problems.push(`${where}: a secret — the release needs none (the write token is github.token, the staging uses OIDC)`);
  if (/^\s*(?:- )?cache:|\bactions\/cache\b/m.test(code))
    problems.push(`${where}: a cache — a store another workflow wrote could carry code into the job that holds the OIDC token`);
  // setup-node restores a pnpm store by itself when package.json names pnpm (`package-manager-cache` defaults to true), without any `cache:` key.
  for (const chunk of blank(code).split(/^(?=\s*- )/m)) {
    if (!/^\s*(?:- )?["']?uses["']?\s*:\s*actions\/setup-node@/m.test(chunk)) continue;
    const withBlock = /^(\s*)with:\s*\n((?:\1\s+\S.*(?:\n|$))*)/m.exec(chunk)?.[2] ?? '';

    if (!/^\s*package-manager-cache:\s*false\s*$/m.test(withBlock))
      problems.push(
        `${where}: an actions/setup-node step without "package-manager-cache: false" under "with:" — the action restores a package-manager cache by default`,
      );
  }

  if (/^\s*defaults:/m.test(code) || /^\s*(?:- )?shell:/m.test(code))
    problems.push(
      `${where}: "defaults:" or "shell:" — a step runs in the runner's own bash, with the flags every script here relies on`,
    );
  if (/^\s*(?:if|continue-on-error):|^\s*- (?:if|continue-on-error):/m.test(code))
    problems.push(`${where}: an "if:" or "continue-on-error:" — no step may be skipped or fail silently`);
  for (const [, action] of code.matchAll(/["']?\buses["']?\s*:\s*["']?([^\s"']+)/g)) {
    if (!/@[0-9a-f]{40}$/.test(action!))
      problems.push(
        `${where}: "${action}" is not pinned to a commit — every action is pinned by its full SHA, a moved tag must not change a job that holds a token`,
      );
  }

  for (const script of runScripts(code)) {
    if (/(?<!\|)\|(?!\|)/.test(script) && !/^\s*set -o pipefail\s*$/.test(script.trim().split('\n')[0] ?? '')) {
      problems.push(
        `${where}: a run script with a pipe ("${script.trim().split('\n')[0]}") must start with "set -o pipefail" — else a failing git ls-remote | cut reads as success and the step goes on to tag`,
      );
    }

    if (script.includes('${{'))
      problems.push(
        `${where}: an expression inside a run script ("${script.trim().split('\n')[0]}") — pass it through env:, a branch name could inject commands`,
      );
  }

  for (const line of joined(code).split('\n')) {
    for (const command of line.split(/;|&&|\|\||\|/)) {
      if (/(?<![\w-])git\s[^\n]*\bpush\b/.test(command) && !/\bpush origin "refs\/tags\/v\$VERSION"\s*$/.test(command.trim())) {
        problems.push(`${where}: "${command.trim()}" — a push is only the release's tag: git push origin "refs/tags/v$VERSION"`);
      }
    }

    if (/\bgh\s+api\b/.test(line))
      problems.push(
        `${where}: "${line.trim()}" calls gh api — the release is drafted with "gh release create --draft", nothing else talks to the API`,
      );
  }

  const jobs = jobsOf(code);
  /** The jobs another job waits for: `needs: a`, `needs: [a, b]`. */
  const needsOf = (body: string) =>
    (/^ {4}needs:\s*(.+?)\s*$/m.exec(blank(body))?.[1] ?? '')
      .replace(/[[\]]/g, '')
      .split(',')
      .map((job) => job.trim())
      .filter((job) => job !== '');
  const staging = [...jobs].filter(([, body]) => /\bnpm\s+stage\s+publish\b/.test(body));

  if (staging.length !== 1)
    problems.push(`${where}: ${staging.length} jobs stage the packages (npm stage publish) — exactly one`);
  const stagingName = staging[0]?.[0];
  const building = stagingName === undefined ? [] : needsOf(jobs.get(stagingName)!);

  if (stagingName !== undefined && (building.length !== 1 || !jobs.has(building[0]!))) {
    problems.push(
      `${where}: the staging job waits for ${building.length === 1 ? `"${building[0]}", which is no job` : `${building.length} jobs`} — for exactly one, the build job that packs and hashes the tarballs ("needs: build")`,
    );
  }

  const buildName = building.length === 1 && jobs.has(building[0]!) ? building[0] : undefined;
  const releasing = [...jobs].filter(
    ([name, body]) => stagingName !== undefined && name !== stagingName && needsOf(body).includes(stagingName),
  );

  if (releasing.length !== 1)
    problems.push(
      `${where}: ${releasing.length} jobs run after the staging job ("needs: ${stagingName}") — exactly one tags and drafts the release`,
    );
  const releaseName = releasing[0]?.[0];

  if (releaseName !== undefined && buildName !== undefined && !needsOf(jobs.get(releaseName)!).includes(buildName)) {
    problems.push(
      `${where}: the job "${releaseName}" waits for the build job too ("needs: [${buildName}, ${stagingName}]") — the commit, version and latest flag are its outputs`,
    );
  }

  const needs = (key: string) => `needs.${buildName}.outputs.${key}`;
  /** `KEY: ${{ source }}` in a step's env. */
  const env = (step: string, key: string, source: string) =>
    new RegExp(`^\\s*${key}:\\s*\\$\\{\\{\\s*${RegExp.escape(source)}\\s*\\}\\}\\s*$`, 'm').test(blank(step));
  const checkoutOf = (step: string) => /["']?\buses["']?\s*:\s*actions\/checkout\b/.test(blank(step));
  const usesOf = (step: string) => /^\s*(?:- )?["']?uses["']?\s*:\s*(\S+)/m.exec(blank(step))?.[1];
  /** The lines of a step's scripts, trimmed, without the empty ones. */
  const linesOf = (step: string) =>
    runScripts(step)
      .join('\n')
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line !== '');
  /** The artifact the build job uploads and the staging job downloads: its name and where it lies. */
  const ARTIFACT = { name: 'tarballs', path: '${{ runner.temp }}/tarballs' };
  const artifactWith = (step: string) =>
    new RegExp(`^\\s*name:\\s*${ARTIFACT.name}\\s*$`, 'm').test(blank(step)) &&
    new RegExp(`^\\s*path:\\s*${RegExp.escape(ARTIFACT.path)}\\s*$`, 'm').test(blank(step));

  for (const [name, body] of jobs) {
    const keys = blank(body);
    const own = /^ {4}["']?permissions["']?[ \t]*:[ \t]*(\S.*)?$/m.exec(keys);
    const grants = own === null ? [] : grantsAt(keys, own.index + own[0].length, own[1], 4);

    if (own === null || grants.length === 0)
      problems.push(
        `${where}: the job "${name}" has no "permissions:" block of its own with a grant in it — a job states what it needs, none inherits a scope`,
      );
    if (own?.[1] !== undefined)
      problems.push(`${where}: the job "${name}" has its permissions on the "permissions:" line — grants go on indented lines`);
    for (const grant of grants) {
      if (!/^[a-z-]+: (?:read|write|none)$/.test(grant))
        problems.push(`${where}: the job "${name}" has the permission "${grant}" — only plain "scope: read|write|none" lines`);
    }

    const scopes = grants.map((grant) => grant.split(':')[0]!);
    const repeated = scopes.filter((scope, index) => scopes.indexOf(scope) !== index);

    if (repeated.length > 0)
      problems.push(
        `${where}: the job "${name}" names ${[...new Set(repeated)].join(', ')} twice — GitHub refuses the workflow, so no release could start`,
      );
    const stages = name === stagingName;
    const builds = name === buildName;
    const releases = name === releaseName;
    const oidc = grants.includes('id-token: write');
    const environment = /^ {4}environment:\s*["']?([\w.-]+)["']?[ \t]*(#.*)?$/m.exec(keys)?.[1];

    if (stages && environment !== ENVIRONMENT)
      problems.push(
        `${where}: the job "${name}" stages without "environment: ${ENVIRONMENT}" — npm trusts the staging only from that environment, whose branch policy keeps other branches out`,
      );
    if (!stages && /^ {4}environment:/m.test(keys))
      problems.push(`${where}: the job "${name}" has an "environment:" — only the staging job enters ${ENVIRONMENT}`);
    if (stages && !oidc)
      problems.push(
        `${where}: the job "${name}" stages the packages without "id-token: write" — trusted publishing and provenance need the OIDC token`,
      );
    if (!stages && oidc)
      problems.push(
        `${where}: the job "${name}" has "id-token: write" but stages nothing — only the staging job gets the OIDC token`,
      );
    for (const [, scope] of keys.matchAll(/^\s+["']?([\w-]+)["']?\s*:\s*["']?write\b/gm)) {
      if (!stages && !releases)
        problems.push(
          `${where}: the job "${name}" asks for "${scope}: write" — only the staging job (id-token) and the job after it (contents) may write`,
        );
      else if (scope === 'contents' && !releases)
        problems.push(
          `${where}: the job "${name}" asks for "contents: write" — only the job after the staging, which installs nothing, may write contents`,
        );
      else if (scope !== 'contents' && scope !== 'id-token')
        problems.push(
          `${where}: the job "${name}" asks for "${scope}: write" — a release needs contents (tag, draft) and id-token (staging) only`,
        );
    }

    const steps = stepsOf(body);

    for (const step of steps) {
      if (checkoutOf(step) && !/^\s*persist-credentials:\s*false\s*$/m.test(blank(step))) {
        problems.push(
          `${where}: the job "${name}" checks out without "persist-credentials: false" — else the token sits in .git/config for every script that follows`,
        );
      }
    }

    const find = (test: RegExp) => steps.findIndex((step) => runScripts(step).some((script) => test.test(joined(script))));

    if (!releases && (find(/(?<![\w-])git\s[^\n]*\btag\b/) >= 0 || find(/\bgh\s+release\b/) >= 0)) {
      problems.push(`${where}: the job "${name}" tags or drafts the release — only the job after the staging does`);
    }

    if (stages) {
      if (!/^ {4}runs-on:\s*ubuntu-latest\s*$/m.test(keys))
        problems.push(
          `${where}: the job "${name}" must run on a GitHub-hosted runner (ubuntu-latest) — trusted publishing needs one`,
        );
      if (!/^ {4}timeout-minutes:\s*25\s*$/m.test(keys)) {
        problems.push(
          `${where}: the job "${name}" has "timeout-minutes: 25" — no attempt starts after 780 seconds and one takes 310 at most (3 tries of 60 and 2 waits of 10 and 60 for the packument, 60 for the POST): 780 + 310 s and 2 minutes of setup fit in 25 minutes with room for the signing`,
        );
      }

      // The OIDC token meets no code of the repository or of its dependencies: nothing is checked out, installed or built here.
      if (steps.some(checkoutOf))
        problems.push(
          `${where}: the job "${name}" checks out the repository — it holds the OIDC token and stages the build job's tarballs, nothing else`,
        );
      for (const step of steps) {
        const action = usesOf(step);

        if (
          action !== undefined &&
          !action.startsWith('actions/download-artifact@') &&
          !action.startsWith('actions/setup-node@') &&
          !checkoutOf(step)
        ) {
          problems.push(
            `${where}: the job "${name}" uses ${action} — besides the download of the artifact only actions/setup-node: this job holds the OIDC token`,
          );
        }

        for (const script of runScripts(step)) {
          // The trust check names npm in exactly these places (the audience, the exchange path, the hint of its error); nothing else may.
          const forbidden = joined(script)
            .split('npm:registry.npmjs.org')
            .join('')
            .split('/-/npm/v1/oidc/token/exchange/package/')
            .join('')
            .split(TRUST_HINT)
            .join('')
            .split(VERIFY_HINT)
            .join('');

          if (/(?<![\w./$-])(?:pnpm|npx|yarn|corepack|bun|deno|node|git)\b|\bnpm\b(?!\s+stage\s+publish\b)/.test(forbidden)) {
            problems.push(
              `${where}: the job "${name}" runs "${script.trim().split('\n')[0]}" — it holds the OIDC token: no pnpm, node, git or install, only the hash checks, the trust check and npm stage publish`,
            );
          }
        }
      }

      const [download, setup, stage] = steps;

      if (
        steps.length !== 3 ||
        !usesOf(download ?? '')?.startsWith('actions/download-artifact@') ||
        !usesOf(setup ?? '')?.startsWith('actions/setup-node@') ||
        usesOf(stage ?? '') !== undefined ||
        runScripts(stage ?? '').length !== 1
      ) {
        problems.push(stageStepsMessage(where, name));
      }

      if (download !== undefined && !artifactWith(download))
        problems.push(
          `${where}: the job "${name}" downloads the artifact "${ARTIFACT.name}" to ${ARTIFACT.path} — the one the build job uploads`,
        );
      const nodeVersion = /^\s*node-version:\s*(\S+)\s*$/m.exec(blank(setup ?? ''))?.[1];

      if (nodeVersion === undefined || (nvmrc !== undefined && nodeVersion !== nvmrc))
        problems.push(nodeVersionMessage(where, name, nvmrc));

      if (stage !== undefined && linesOf(stage).join('\n') !== STAGE_SCRIPT.join('\n'))
        problems.push(stageScriptMessage(where, name));

      if (
        stage !== undefined &&
        (!env(stage, 'SUMS', needs('sums')) ||
          !env(stage, 'VERSION', needs('version')) ||
          !env(stage, 'DIST_TAG', needs('dist-tag')) ||
          !/^\s*TARBALLS:\s*\$\{\{\s*runner\.temp\s*\}\}\/tarballs\s*$/m.test(blank(stage)))
      ) {
        problems.push(
          `${where}: the job "${name}" takes SUMS, VERSION and DIST_TAG of the staging from the build job's outputs (${needs('sums')}, .version, .dist-tag)`,
        );
      }

      // The environment of the one step that runs npm: these variables and no other (NODE_OPTIONS, a proxy or a registry would reach the token).
      const envKeys = [
        ...(/^(\s*)env:\s*\n((?:\1\s+\S.*(?:\n|$))*)/m.exec(blank(stage ?? ''))?.[2] ?? '').matchAll(/^\s*([\w-]+):/gm),
      ]
        .map((match) => match[1]!)
        .sort();
      const allowed = ['DIST_TAG', 'NPM_CONFIG_GLOBALCONFIG', 'NPM_CONFIG_USERCONFIG', 'SUMS', 'TARBALLS', 'VERSION'];

      if (
        stage !== undefined &&
        (envKeys.join() !== allowed.join() ||
          !/^\s*NPM_CONFIG_USERCONFIG:\s*\$\{\{\s*runner\.temp\s*\}\}\/no-userconfig\s*$/m.test(blank(stage)) ||
          !/^\s*NPM_CONFIG_GLOBALCONFIG:\s*\$\{\{\s*runner\.temp\s*\}\}\/no-globalconfig\s*$/m.test(blank(stage)))
      ) {
        problems.push(stageEnvMessage(where, name));
      }

      if ((keys.match(/^\s*env:/gm) ?? []).length !== 1)
        problems.push(
          `${where}: the job "${name}" has an env: besides the one of the staging step — a job or other step could set NODE_OPTIONS or a proxy for npm`,
        );
    }

    if (builds) {
      for (const key of ['commit', 'version', 'latest', 'prerelease', 'dist-tag']) {
        if (
          !new RegExp(
            `^\\s+outputs:\\s*\\n(?:\\s+\\w[\\w-]*:.*\\n)*?\\s+${key}:\\s*\\$\\{\\{\\s*steps\\.guard\\.outputs\\.${key}\\s*\\}\\}\\s*$`,
            'm',
          ).test(keys)
        ) {
          problems.push(
            `${where}: the job "${name}" hands the guard's "${key}" on as an output (steps.guard.outputs.${key}) — the staging and the release job work on it`,
          );
        }
      }

      if (
        !new RegExp(
          `^\\s+outputs:\\s*\\n(?:\\s+\\w[\\w-]*:.*\\n)*?\\s+sums:\\s*\\$\\{\\{\\s*steps\\.pack\\.outputs\\.sums\\s*\\}\\}\\s*$`,
          'm',
        ).test(keys)
      ) {
        problems.push(
          `${where}: the job "${name}" hands the hash of SHA512SUMS on as the output "sums" (steps.pack.outputs.sums) — the staging job checks the tarballs against it`,
        );
      }

      const guard = steps.findIndex(
        (step) =>
          runScripts(step).some((script) => script.trim() === 'node scripts/release-guard.ts') &&
          /^\s*(?:- )?id:\s*guard\s*$/m.test(blank(step)),
      );
      const [install, check, pack] = [
        /\bpnpm\s+install\b/,
        /pnpm run ci --only [\w:,-]*pack:check/,
        /\bnode scripts\/release-pack\.ts\b/,
      ].map(find) as [number, number, number];

      if (guard < 0) {
        problems.push(
          `${where}: the job "${name}" has no step "node scripts/release-guard.ts" with the id "guard" — it picks the release commit and refuses a version that is tagged or on npm`,
        );
      } else {
        const order = [
          ['pnpm install', install],
          ['pack:check', check],
          ['packing', pack],
        ] as const;
        let before = guard;
        let from = 'the guard';

        for (const [what, index] of order) {
          if (index < 0 || index < before)
            problems.push(
              `${where}: the job "${name}" ${what} must come after ${from} — in this order: guard, install, pack:check, packing`,
            );
          before = Math.max(before, index);
          from = what;
        }

        if (steps.slice(0, guard).some((step) => runScripts(step).length > 0)) {
          problems.push(
            `${where}: the job "${name}" runs a script before the guard — the guard comes first (only actions before it): scripts of the branch would run unchecked`,
          );
        }

        for (const [index, step] of steps.slice(guard + 1).entries()) {
          const last = guard + 1 + index === steps.length - 1;
          const action = usesOf(step);

          if (
            checkoutOf(step) ||
            runScripts(step).some((script) =>
              joined(script)
                .split('\n')
                .some((line) => movesTheTree(line)),
            )
          ) {
            problems.push(
              `${where}: the job "${name}" checks out or moves the tree after the guard — the release commit stays the tree that is built, packed and tagged`,
            );
          } else if (action !== undefined && !(last && action.startsWith('actions/upload-artifact@'))) {
            problems.push(
              `${where}: the job "${name}" uses an action after the guard — only run steps, and the upload of the artifact as the last step: an action could switch the tree or run code of its own`,
            );
          }
        }

        const checkout = steps.slice(0, guard).find(checkoutOf);

        if (!checkout || !/^\s*fetch-depth:\s*0\s*$/m.test(blank(checkout)))
          problems.push(
            `${where}: the job "${name}" checks out with "fetch-depth: 0" before the guard — the guard needs the history to find the release commit`,
          );
        const packStep = steps[pack] ?? '';
        const wanted = [
          'test "$(git rev-parse HEAD)" = "$COMMIT"',
          'status=$(git status --porcelain)',
          'test -z "$status"',
          'node scripts/release-pack.ts "$RUNNER_TEMP/tarballs"',
        ];

        if (pack >= 0 && linesOf(packStep).join('\n') !== wanted.join('\n')) {
          problems.push(
            `${where}: the job "${name}" packs with exactly ${wanted.map((line) => `\`${line}\``).join(', ')} — the tree is still the release commit and clean`,
          );
        }

        if (
          pack >= 0 &&
          (!/^\s*(?:- )?id:\s*pack\s*$/m.test(blank(packStep)) || !env(packStep, 'COMMIT', 'steps.guard.outputs.commit'))
        ) {
          problems.push(
            `${where}: the job "${name}" packs in the step with the id "pack" and takes COMMIT of it from the guard's output (steps.guard.outputs.commit)`,
          );
        }

        const upload = steps.at(-1) ?? '';

        if (
          !usesOf(upload)?.startsWith('actions/upload-artifact@') ||
          !artifactWith(upload) ||
          !/^\s*retention-days:\s*1\s*$/m.test(blank(upload))
        ) {
          problems.push(
            `${where}: the job "${name}" ends by uploading the artifact "${ARTIFACT.name}" from ${ARTIFACT.path} with "retention-days: 1" — the staging job downloads it`,
          );
        }
      }

      if (!/pnpm run ci --only [\w:,-]*pack:check/.test(joined(body)))
        problems.push(`${where}: the job "${name}" runs pack:check before the tarballs are packed for staging`);
      if (!/pnpm run ci --only [\w:,-]*\bcheck-release\b/.test(joined(body)))
        problems.push(
          `${where}: the job "${name}" runs check-release before the tarballs are packed for staging — the checks of the workflow and the version run on the release commit`,
        );
    }

    if (releases) {
      if (!/^\s+contents:\s*write\s*$/m.test(keys))
        problems.push(`${where}: the job "${name}" needs "contents: write" for the tag and the draft`);
      const first = steps[0] ?? '';

      if (
        !checkoutOf(first) ||
        !new RegExp(`^\\s*ref:\\s*\\$\\{\\{\\s*${RegExp.escape(needs('commit'))}\\s*\\}\\}\\s*$`, 'm').test(blank(first))
      ) {
        problems.push(
          `${where}: the job "${name}" starts by checking out the release commit (ref: \${{ ${needs('commit')} }}) — the guard's, not the branch head`,
        );
      }

      for (const [index, step] of steps.entries()) {
        if (index === 0) continue;
        const uses = usesOf(step);

        if (uses !== undefined && (!uses.startsWith('actions/setup-node@') || /^\s*cache:/m.test(blank(step)))) {
          problems.push(
            `${where}: the job "${name}" uses ${uses} — besides the checkout only actions/setup-node (without a cache): this job holds the write token`,
          );
        }

        if (runScripts(step).some((script) => /\bpnpm\s+(?:install|i|add|exec|dlx)\b|\bnpm\b|\bnpx\b|\byarn\b/.test(script))) {
          problems.push(
            `${where}: the job "${name}" installs or runs a package — it holds the write token and runs nothing but the release script`,
          );
        }

        if (
          runScripts(step).some((script) =>
            joined(script)
              .split('\n')
              .some((line) => movesTheTree(line)),
          )
        ) {
          problems.push(`${where}: the job "${name}" moves the tree — it tags the release commit it checked out`);
        }
      }

      const tag = find(/(?<![\w-])git\s[^\n]*\btag\b/);
      const draft = find(/\bgh\s+release\s+create\b/);

      if (
        tag >= 0 &&
        draft >= 0 &&
        (steps.length !== 4 ||
          tag !== 2 ||
          draft !== 3 ||
          !/["']?\buses["']?\s*:\s*actions\/setup-node@/.test(blank(steps[1] ?? '')))
      ) {
        problems.push(releaseStepsMessage(where, name));
      }

      if (tag < 0 || draft < 0 || draft < tag)
        problems.push(
          `${where}: the job "${name}" tags the release commit, then drafts the GitHub release (gh release create … --draft)`,
        );
      const tagStep = steps[tag] ?? '';
      const tagLines = runScripts(tagStep)
        .map((script) => joined(script))
        .join('\n');

      if (tag >= 0) {
        if (linesOf(tagStep).join('\n') !== TAG_SCRIPT.join('\n')) problems.push(tagScriptMessage(where, name));
        if (!/^\s*test "\$\(git rev-parse HEAD\)" = "\$COMMIT"\s*$/m.test(tagLines))
          problems.push(`${where}: the job "${name}" asserts that HEAD is "$COMMIT" before it tags`);
        if (
          !/\btag\b[^\n]*"\$COMMIT"/.test(tagLines) ||
          !env(tagStep, 'COMMIT', needs('commit')) ||
          !env(tagStep, 'VERSION', needs('version'))
        ) {
          problems.push(
            `${where}: the job "${name}" tags "$COMMIT" from the build job's output (${needs('commit')}) — the release commit, not whatever the branch head is`,
          );
        }

        if (
          !/^\s*existing=\$\(git ls-remote origin "refs\/tags\/v\$VERSION\^\{\}" \| cut -f1\)\s*$/m.test(tagLines) ||
          !/^\s*elif \[ "\$existing" = "\$COMMIT" \]; then\s*$/m.test(tagLines) ||
          !/^\s*exit 1\s*$/m.test(tagLines)
        ) {
          problems.push(
            `${where}: the job "${name}" looks for a tag that exists (git ls-remote origin "refs/tags/v$VERSION^{}") and skips tagging only when it is "$COMMIT" — a re-run after a failed draft must not push again, and another commit's tag must fail`,
          );
        }

        if (!/::add-mask::\$encoded/.test(tagLines))
          problems.push(
            `${where}: the job "${name}" masks the encoded token (echo "::add-mask::$encoded") before it uses it in a push`,
          );
      }

      const draftStep = steps[draft] ?? '';
      const draftLine =
        runScripts(draftStep)
          .map((script) => joined(script))
          .join('\n')
          .split('\n')
          .find((line) => /\bgh\s+release\s+create\b/.test(line)) ?? '';

      if (draft >= 0) {
        if (!/\s--verify-tag(?=\s|$)/.test(draftLine) || /\s--target\b/.test(draftLine))
          problems.push(
            `${where}: the job "${name}" drafts with --verify-tag and without --target — the draft belongs to the tag on the release commit`,
          );
        if (!/\s--latest="\$LATEST"/.test(draftLine) || !env(draftStep, 'LATEST', needs('latest'))) {
          problems.push(
            `${where}: the job "${name}" drafts with --latest="$LATEST" from the build job's output (${needs('latest')}) — a late fix of an older line is not the latest release`,
          );
        }

        if (!/\s--prerelease="\$PRERELEASE"(?=\s|$)/.test(draftLine) || !env(draftStep, 'PRERELEASE', needs('prerelease'))) {
          problems.push(
            `${where}: the job "${name}" drafts with --prerelease="$PRERELEASE" from the build job's output (${needs('prerelease')}) — a release candidate is a prerelease, a release is not`,
          );
        }

        if (!DRAFT.test(draftLine))
          problems.push(`${where}: the job "${name}" drafts the GitHub release (gh release create … --draft)`);

        const draftScript = runScripts(draftStep)
          .flatMap((script) => script.split('\n'))
          .map((line) => line.trim())
          .filter((line) => line !== '');

        if (draftScript.join('\n') !== DRAFT_SCRIPT.join('\n')) problems.push(draftScriptMessage(where, name));
      }

      // The write token reaches the tag and the draft step only — not another step, not the job's or the workflow's env.
      const rest = [tagStep, draftStep].reduce((text, step) => (step === '' ? text : text.replace(step.trimEnd(), '')), code);

      if (tag >= 0 && draft >= 0 && /github\.token/.test(rest)) {
        problems.push(
          `${where}: github.token outside the release job's tag and draft steps — no other step, no job or workflow env gets the write token`,
        );
      }
    }
  }

  if (releaseName === undefined && /github\.token/.test(code))
    problems.push(`${where}: github.token without a release job — only the tag and draft steps after the staging get it`);

  // A file the reader reads is also held to the tree rules; one it refuses has its refusal in the list already.
  if (typeof tree !== 'string') problems.push(...releaseTreeProblems(where, tree, nvmrc), ...actionRefProblems(where, tree));

  return [...new Set(problems)];
}

/** 5 · `scripts/npm-trust.sh`. */
export function checkTrust(repository: string): string[] {
  const file = join(repository, TRUST_SCRIPT);

  if (existsSync(file) && !new RegExp(`--environment ${ENVIRONMENT}\\b`).test(readFileSync(file, 'utf8')))
    return [
      `${TRUST_SCRIPT} does not pass --environment ${ENVIRONMENT} — a trust without the environment accepts the staging from any branch`,
    ];
  if (!existsSync(file) || readFileSync(file, 'utf8') !== trustScript(repository))
    return [`${TRUST_SCRIPT} is missing or out of date — node scripts/npm-trust.ts`];
  if (/--allow-publish\b/.test(readFileSync(file, 'utf8')))
    return [`${TRUST_SCRIPT} allows direct publishing — staged only (--allow-stage-publish)`];

  return [];
}

/**
 * Whether the changelog section of the packages' release lists "Security hardening" as a step of its own (a line of exactly that
 * heading): then the upgrade guide owes that release an entry. A candidate owes none. It reads the section the way `checkChangelogs`
 * does, a package that is new and has a heading only left out; a section it cannot read counts as listing it (fail closed), and
 * `checkChangelogs` names the cause.
 */
export function listsHardening(repository: string, packages: readonly FrameworkPackage[]): boolean {
  const version = packages[0]?.manifest.version;

  if (version === undefined || !parseVersion(version) || rcOf(version) !== undefined) return false;
  if (compareVersions(version, CHANGESETS_UNTIL) <= 0) return false;
  const fresh = packagesNewSinceLastRelease(repository, packages);
  const waiting = new Set(
    packages
      .filter((pkg) => {
        const file = join(pkg.dir, 'CHANGELOG.md');

        return fresh.has(pkg.name) && existsSync(file) && parseHeadingOnly(readFileSync(file, 'utf8'));
      })
      .map((pkg) => pkg.name),
  );
  const read = readReleaseSection(repository, version, waiting);

  return typeof read !== 'string' || new RegExp(`^### ${HARDENING}[ \\t]*$`, 'm').test(read);
}

/** Whether a changelog has no section yet; text that does not parse counts as having one, so the section read then fails by itself. */
function parseHeadingOnly(text: string): boolean {
  try {
    return parseChangelog(text).sections.length === 0;
  } catch {
    return false;
  }
}

/**
 * 6 · `UPGRADING.md`: nothing before the first release; from then on every listed entry under its release. With the packages'
 * `version` the sections are bound to it: none above it (a release candidate may have its release's section already), and a breaking release ({@link isBreakingRelease}) needs its section,
 * from a version of the line below, with its entries listed. A release whose changelog lists "Security hardening" (`hardened`) needs its section with
 * that step and at least one entry under it.
 */
export function checkUpgrading(
  repository: string,
  anchors: typeof UPGRADING_ANCHORS = UPGRADING_ANCHORS,
  version?: string,
  hardened = false,
): string[] {
  const file = join(repository, 'UPGRADING.md');

  if (!existsSync(file)) return ['UPGRADING.md is missing'];
  const problems: string[] = [];

  if (version !== undefined && !parseVersion(version)) {
    problems.push(
      `the packages are at ${version} — prerelease versions are not supported by this check: the sections of UPGRADING.md cannot be bound to them`,
    );
    version = undefined;
  }

  const text = readFileSync(file, 'utf8');
  /** Entry anchor → the release it stands under (`undefined`: before any release section) and its text. */
  const entries = new Map<string, { release: string | undefined; body: string }>();
  const releases = new Map<string, string>();
  let release: string | undefined;
  let current: string | undefined;
  let step: string | undefined;
  let hardeningEntries = 0;

  for (const line of text.split('\n')) {
    const heading = /^(#{1,4}) (.+)$/.exec(line);

    if (!heading) {
      if (current !== undefined) entries.get(current)!.body += `${line}\n`;
      continue;
    }

    const section = RELEASE_SECTION.exec(line);

    if (/^upgrading\s+(to|from)\b/i.test(heading[2]!) && !(heading[1] === '#' && heading[2] === 'Upgrading') && !section) {
      problems.push(`UPGRADING.md: "${line}" — a release's section is headed exactly "## Upgrading to <x.y.z> from <x.y.z>"`);
    }

    if (heading[1]!.length <= 2) {
      release = section?.[1];
      if (section) {
        const [, to, from] = section as unknown as [string, string, string];

        releases.set(to, from);
        if (!parseVersion(to) || !parseVersion(from))
          problems.push(`UPGRADING.md: "${line}" — "## Upgrading to <x.y.z> from <x.y.z>", plain versions`);
        else {
          if (compareVersions(to, from) <= 0)
            problems.push(`UPGRADING.md: "${line}" — a release upgrades from a lower version to a higher one`);
          if (version !== undefined && compareVersions(to, releaseOf(version)) > 0)
            problems.push(`UPGRADING.md has a section for ${to}, but the packages are at ${version}`);
        }
      }
    }

    if (heading[1]!.length <= 2) step = undefined;
    else if (heading[1] === '###') {
      step = heading[2]!.trimEnd();
    }

    if (heading[1] === '####' && release !== undefined && release === version && step === HARDENING) hardeningEntries++;
    current = heading[1] === '####' ? slug(heading[2]!) : undefined;
    if (current === undefined) continue;
    if (entries.has(current)) problems.push(`UPGRADING.md: two entries have the anchor #${current}`);
    entries.set(current, { release, body: '' });
    if (!/^#### (High|Medium|Low)( \(contributors\))?: /.test(line))
      problems.push(`UPGRADING.md: "${line}" — an entry starts with its impact (High:, Medium:, Low:)`);
    if (release === undefined) {
      problems.push(
        `UPGRADING.md: #${current} stands under no release — an entry goes under its "## Upgrading to <version> from <version>"`,
      );
    }
  }

  for (const released of releases.keys()) {
    if (!(released in anchors)) {
      problems.push(
        `UPGRADING.md has the section of ${released}, and scripts/check-release.ts lists none of its entries — add their anchors to UPGRADING_ANCHORS["${released}"]`,
      );
    }
  }

  if (version !== undefined && isBreakingRelease(version)) {
    const from = releases.get(version);
    const heading = `## Upgrading to ${version} from <a ${fromLine(version)} version>`;

    if (from === undefined) problems.push(`${version} is a breaking release — UPGRADING.md needs its section "${heading}"`);
    else if (!upgradesFrom(version, from))
      problems.push(
        `UPGRADING.md: the section of ${version} upgrades from ${from}, but it starts from ${fromLine(version)} — "${heading}"`,
      );
    else if (version in anchors && anchors[version]!.length === 0) {
      problems.push(
        `${version} is a breaking release — scripts/check-release.ts lists none of its entries: UPGRADING_ANCHORS["${version}"]`,
      );
    }
  }

  if (hardened && version !== undefined && rcOf(version) === undefined) {
    if (!releases.has(version)) {
      problems.push(
        `${version}'s changelog lists "### ${HARDENING}" (or cannot be read) — UPGRADING.md needs its section "## Upgrading to ${version} from <the release before it>" with that step and an entry per hardening pull request`,
      );
    } else if (hardeningEntries === 0) {
      problems.push(
        `UPGRADING.md: the section of ${version} needs "### ${HARDENING}" with at least one entry — its changelog lists hardening pull requests, or cannot be read`,
      );
    }
  }

  for (const [version, list] of Object.entries(anchors)) {
    if (!releases.has(version))
      problems.push(`UPGRADING.md has no section "## Upgrading to ${version} from …", which scripts/check-release.ts lists`);
    for (const anchor of list) {
      const entry = entries.get(anchor);

      if (!entry) problems.push(`UPGRADING.md lacks an entry of ${version}: #${anchor}`);
      else if (entry.release !== undefined && entry.release !== version)
        problems.push(`UPGRADING.md: #${anchor} (an entry of ${version}) is under ${entry.release}`);
    }
  }

  for (const [anchor, entry] of entries) {
    if (!/\*Likelihood of impact: (high|medium|low)\b/.test(entry.body))
      problems.push(`UPGRADING.md: #${anchor} does not say its likelihood of impact`);
  }

  if (/<!--/.test(text)) problems.push('UPGRADING.md still has a placeholder or a comment');

  return problems;
}

/** The label check's events: only the one that gives a fork's code no token, on every change of the commits or the labels. */
const LABEL_EVENT_TYPES = ['opened', 'reopened', 'synchronize', 'labeled', 'unlabeled'];

/** The findings of a tree check so far, and the ways to hold a map to a list: its place, its keys, its values. */
function treeRules(where: string) {
  const problems: string[] = [];
  const mapIn = (what: string, node: YamlNode | undefined, why: string): YamlMap | undefined => {
    if (node?.kind === 'map') return node;
    problems.push(`${where}: ${what} is ${node === undefined ? 'missing' : `a ${node.kind}, not a map`} — ${why}`);

    return undefined;
  };
  /** The map under `key`, silent when the key is not there: the key list of the parent reports that. */
  const mapAt = (what: string, parent: YamlMap, key: string, why: string): YamlMap | undefined =>
    parent.entries.has(key) ? mapIn(what, parent.entries.get(key), why) : undefined;
  const keys = (
    what: string,
    map: YamlMap | undefined,
    allowed: readonly string[],
    why: string,
    required?: readonly string[],
  ) => {
    if (map) problems.push(...keyProblems(where, what, map, allowed, why, required));
  };
  const values = (what: string, map: YamlMap | undefined, wanted: Readonly<Record<string, string>>, why: string) => {
    if (map) problems.push(...valueProblems(where, what, map, wanted, why));
  };
  const exact = (what: string, map: YamlMap | undefined, wanted: Readonly<Record<string, string>>, why: string) => {
    if (map) problems.push(...exactProblems(where, what, map, wanted, why));
  };

  return { problems, mapIn, mapAt, keys, values, exact };
}

type TreeRules = ReturnType<typeof treeRules>;

/** The map without the `dropped` keys: a key that has a finding of its own is not reported a second time by the key list. */
const without = (map: YamlMap, ...dropped: string[]): YamlMap => ({
  ...map,
  entries: new Map([...map.entries].filter(([key]) => !dropped.includes(key))),
});

const TREE_STEP_KEYS = ['name', 'id', 'if', 'uses', 'with', 'env', 'run'];
const TREE_STEP_KEYS_WHY =
  'a step key such as shell, working-directory, continue-on-error or timeout-minutes would change how the step runs or whether it runs at all';
const TREE_ACTION_WHY = 'the step runs exactly this action with exactly these inputs';
const TREE_SETUP_NODE_WHY =
  'the Node of .nvmrc and no store restored by the action; a mirror or another input would change what runs';
const TREE_PERMISSIONS_WHY = 'the scopes of a job are what its token can do';
const LABELS_EXPRESSION = '${{ toJSON(github.event.pull_request.labels.*.name) }}';

const labelsMessage = (where: string) => `${where}: LABELS must be "${LABELS_EXPRESSION}" in env`;
const envOfJobMessage = (where: string) =>
  `${where}: an env: of the job or the workflow — the step's own env is what its script reads; a list there would hide the step's`;
const ciEnvMessage = (where: string) =>
  `${where}: an env for the whole workflow or a ZIZMOR_ variable — it would reach the zizmor action and could switch its audits off; set variables on the step that needs them`;

/** `list` as the words of a flow list such as `[a, b]`, or `undefined` for anything else. */
function wordsOf(raw: string | undefined): string[] | undefined {
  return raw !== undefined && FLOW_LIST.test(raw)
    ? raw
        .slice(1, -1)
        .split(',')
        .map((word) => word.trim())
    : undefined;
}

/** Whether the `uses` of `step` is the plain form of one action (`action@<full SHA>`), and which action. */
function actionOf(step: YamlMap): string | undefined {
  const uses = valueOf(step.entries.get('uses'));

  return uses !== undefined && ACTION_REF.test(uses) ? uses.slice(0, uses.indexOf('@')) : undefined;
}

/** A step of a fixed place: it must use `action`. */
function usesProblems(r: TreeRules, where: string, what: string, step: YamlMap, action: string, why: string): void {
  if (!(valueOf(step.entries.get('uses')) ?? '').startsWith(`${action}@`))
    r.problems.push(
      `${where}: ${what} uses ${valueOf(step.entries.get('uses')) ?? 'something that is no plain value'} — here ${action}: ${why}`,
    );
}

/** The `with` of a checkout step: no credentials left behind, and only the inputs in `allowed`; `depth` also wants `fetch-depth: 0`. */
function checkoutProblems(
  r: TreeRules,
  where: string,
  what: string,
  step: YamlMap,
  allowed: readonly string[],
  missing: string,
  depth?: string,
): void {
  const node = step.entries.get('with');
  const given = node === undefined ? undefined : r.mapIn(`the "with" of ${what}`, node, TREE_ACTION_WHY);

  if (valueOf(given?.entries.get('persist-credentials')) !== 'false') r.problems.push(missing);
  if (depth !== undefined && valueOf(given?.entries.get('fetch-depth')) !== '0') r.problems.push(depth);
  r.keys(`the "with" of ${what}`, given, allowed, 'a repository, ref or path of its own would check out something else', []);
}

/** The `with` of a setup-node step: `.nvmrc` and no cache of the action; `cache:` and a switch other than `false` have `message`. */
function setupNodeProblems(r: TreeRules, what: string, step: YamlMap, message: string): void {
  const node = step.entries.get('with');
  const given = node === undefined ? undefined : r.mapIn(`the "with" of ${what}`, node, TREE_SETUP_NODE_WHY);

  if (valueOf(given?.entries.get('package-manager-cache')) !== 'false' || given?.entries.has('cache')) r.problems.push(message);
  if (given === undefined) return;
  const rest = without(given, 'cache', 'package-manager-cache');

  r.keys(`the "with" of ${what}`, rest, ['node-version-file'], TREE_SETUP_NODE_WHY);
  r.values(`the "with" of ${what}`, rest, { 'node-version-file': '.nvmrc' }, TREE_SETUP_NODE_WHY);
}

/** The steps of a job as maps; steps that are no list have a finding. */
function stepMapsOf(r: TreeRules, where: string, name: string, job: YamlMap): YamlMap[] {
  const node = job.entries.get('steps');
  const items = listOf(node);

  if (node !== undefined && items === undefined)
    r.problems.push(`${where}: the job "${name}" has steps that are no list — the steps are read one by one`);

  return (items ?? []).filter((item): item is YamlMap => item.kind === 'map');
}

interface ActionRules {
  /** The actions a step may use, as `owner/name[/path]`. */
  readonly actions: readonly string[];
  readonly unknown: (what: string, uses: string) => string;
  readonly checkoutInputs: readonly string[];
  readonly checkoutMissing: string;
  readonly setupNodeMessage: string;
  /** The message for a cache save that is not main-only (`ci.yml`); without it the cache actions are not allowed. */
  readonly cache?: { readonly saveMessage: string };
  /** The env a step may have, as written; without it (`ci.yml`) a step that uses an action has none, and the env of a step with a script is not held by these rules: {@link CI_JOBS} holds it. */
  readonly env?: Readonly<Record<string, string>>;
}

/**
 * The steps of the jobs `ci.yml` and the canary have: a step is a map with a known set of keys, it uses one of the listed actions
 * in the plain form, and each action has the inputs it needs and no other. With `inputs` false only the key list and the action are held.
 */
function actionStepProblems(r: TreeRules, where: string, name: string, job: YamlMap, rules: ActionRules, inputs = true): void {
  for (const [index, step] of stepMapsOf(r, where, name, job).entries()) {
    const what = `step ${index + 1} of the job "${name}"`;

    r.keys(what, step, TREE_STEP_KEYS, TREE_STEP_KEYS_WHY, []);
    if (rules.cache !== undefined && step.entries.has('if') && actionOf(step) !== 'actions/cache/save')
      r.problems.push(
        `${where}: ${what} has an "if" — only the cache save has a condition (main only): a skipped step lets a required check pass without running`,
      );
    if (rules.env !== undefined && step.entries.has('env'))
      r.exact(
        `the env of ${what}`,
        r.mapAt(`the env of ${what}`, step, 'env', 'the step reads exactly these variables'),
        rules.env,
        'a variable such as NODE_OPTIONS would change what the step runs, and the step has exactly these variables',
      );
    if (rules.env === undefined && step.entries.has('env') && step.entries.has('uses'))
      r.problems.push(
        `${where}: ${what} uses an action and has an "env" — the action runs with the env of its step: NODE_OPTIONS would change the Node it runs on, an INPUT_* variable would replace an input the file does not show`,
      );
    const action = actionOf(step);

    if (action === undefined) continue;

    if (!rules.actions.includes(action)) {
      r.problems.push(rules.unknown(what, valueOf(step.entries.get('uses'))!));
      continue;
    }

    if (!inputs) continue;
    const withOf = (why: string) => r.mapAt(`the "with" of ${what}`, step, 'with', why);

    if (action === 'actions/checkout') checkoutProblems(r, where, what, step, rules.checkoutInputs, rules.checkoutMissing);
    else if (action === 'actions/setup-node') setupNodeProblems(r, what, step, rules.setupNodeMessage);
    else if (action === 'pnpm/action-setup')
      r.keys(what, step, ['uses'], 'pnpm/action-setup reads its version from package.json, nothing else configures it');
    else if (action === 'actions/cache/restore')
      r.keys(
        `the "with" of ${what}`,
        withOf('the store is restored from this key'),
        ['path', 'key', 'restore-keys'],
        'the restore reads one store',
        [],
      );
    else if (action === 'actions/cache/save' && rules.cache) {
      r.keys(
        `the "with" of ${what}`,
        withOf('the store is saved under this key'),
        ['path', 'key'],
        'the save writes one store',
        [],
      );

      if (!MAIN_ONLY.includes(valueOf(step.entries.get('if')) ?? '')) r.problems.push(rules.cache.saveMessage);
    }
  }
}

/**
 * The two conditions the step that saves the cache may have, written exactly so: only on main, or only on main and when the
 * restore missed. Anything else (a `|| true`, another ref, no condition) would let a pull request write the cache.
 */
const MAIN_ONLY = [
  "github.ref == 'refs/heads/main'",
  "github.ref == 'refs/heads/main' && steps.cache.outputs.cache-hit != 'true'",
];

/** The shape the two label checks share: the workflow's keys, the one event, `permissions: {}`, `concurrency`, one job of its keys. */
function labelFrame(
  r: TreeRules,
  where: string,
  tree: YamlMap,
  frame: { readonly jobName: string; readonly jobKeys: readonly string[]; readonly permissionsMessage: string },
): { job: YamlMap | undefined; steps: YamlMap[] } {
  r.keys(
    'the workflow',
    without(tree, 'env'),
    ['name', 'on', 'permissions', 'concurrency', 'jobs'],
    'a key at the top (defaults, run-name) would reach the job, and the workflow has exactly these keys',
  );
  if (tree.entries.has('env')) r.problems.push(envOfJobMessage(where));
  const on = r.mapAt('"on"', tree, 'on', 'the check starts from the pull_request event');

  if (on) {
    const events = [...on.entries.keys()];

    if (events.join() !== 'pull_request') {
      r.problems.push(
        `${where}: "on:" must be exactly the pull_request event (found ${events.join(', ') || 'no event block'}) — pull_request_target and every other event would hand a fork's code a token`,
      );
    } else {
      const pullRequest = r.mapAt('"pull_request"', on, 'pull_request', "its types are the check's triggers");

      r.keys('"pull_request"', pullRequest, ['types'], 'a filter would skip the check for some pull requests', []);
      const types = wordsOf(valueOf(pullRequest?.entries.get('types')));

      if (!types || types.slice().sort().join() !== LABEL_EVENT_TYPES.slice().sort().join()) {
        r.problems.push(
          `${where}: the pull_request types must be [${LABEL_EVENT_TYPES.join(', ')}] — the check has to follow every push and every label change`,
        );
      }
    }
  }

  if (tree.entries.has('permissions') && valueOf(tree.entries.get('permissions')) !== '{}')
    r.problems.push(frame.permissionsMessage);
  r.keys(
    '"concurrency"',
    r.mapAt('"concurrency"', tree, 'concurrency', 'one run per pull request'),
    ['group', 'cancel-in-progress'],
    'one run per pull request, the older one cancelled',
    [],
  );
  const jobs = r.mapAt('"jobs"', tree, 'jobs', 'the one job is read by its keys');

  if (jobs === undefined) return { job: undefined, steps: [] };
  if (jobs.entries.size !== 1)
    r.problems.push(`${where}: "jobs" holds ${jobs.entries.size} jobs — the check is one job, and a second would run beside it`);
  const [name, node] = [...jobs.entries][0] ?? [];
  const job = name === undefined ? undefined : r.mapIn(`the job "${name}"`, node, 'the check is one job');

  if (job === undefined || name === undefined) return { job: undefined, steps: [] };
  r.keys(
    `the job "${name}"`,
    without(job, 'env'),
    frame.jobKeys,
    'a key such as container, services, strategy, defaults or if would change what runs on the pull request, and the job has exactly these keys',
  );
  if (job.entries.has('env')) r.problems.push(envOfJobMessage(where));
  if (valueOf(job.entries.get('name')) !== frame.jobName)
    r.problems.push(`${where}: the job must be named "${frame.jobName}" — that name is the required status check of the ruleset`);
  r.values(`the job "${name}"`, job, { 'runs-on': 'ubuntu-latest' }, "the job runs on GitHub's own runner");

  return { job, steps: stepMapsOf(r, where, name, job) };
}

/** The env of the step that reads the labels: `LABELS` from the event, and for the release label check `CATEGORIES` as the rules list them. */
function labelEnvProblems(r: TreeRules, where: string, what: string, step: YamlMap, categories: boolean): void {
  const env = r.mapAt(`the env of ${what}`, step, 'env', 'the script reads its labels from here');

  r.keys(
    `the env of ${what}`,
    env,
    categories ? ['LABELS', 'CATEGORIES'] : ['LABELS'],
    'the script reads exactly these variables; another one could change what it does',
    [],
  );
  if (valueOf(env?.entries.get('LABELS')) !== LABELS_EXPRESSION) r.problems.push(labelsMessage(where));

  if (categories) {
    const wanted = CATEGORIES.map((category) => category.label).join(' ');
    const listed = valueOf(env?.entries.get('CATEGORIES'));

    if (listed !== wanted)
      r.problems.push(
        `${where}: CATEGORIES is "${listed ?? ''}", release-rules.ts has "${wanted}" — one list, in the same order`,
      );
  }
}

/**
 * `pr-label.yml` read key by key: the keys of the workflow, the one job and its one step are exact lists, the event is exactly
 * `pull_request` with the five types, the workflow holds no permission, no `uses` and no `env` of its own. `LABELS` and `CATEGORIES`
 * are those of the step's own `env`, the one its script reads; an `env` of the job or the workflow is a finding. The checks on the text
 * stay as a second layer (the shape of the error message, the script, the expressions and secrets, among other things).
 */
export function labelTreeProblems(where: string, tree: YamlMap): string[] {
  const r = treeRules(where);
  const { job, steps } = labelFrame(r, where, tree, {
    jobName: 'release label',
    jobKeys: ['name', 'runs-on', 'timeout-minutes', 'steps'],
    permissionsMessage: `${where}: the workflow's "permissions:" must be "{}" — the labels are in the event, the job needs no token`,
  });

  if (job && steps.length !== 1)
    r.problems.push(`${where}: the job has ${steps.length} steps — it has one, the script that counts the labels, and no action`);
  const step = steps[0];

  if (step) {
    const what = 'step 1 of the job';

    r.keys(
      what,
      step,
      ['name', 'env', 'run'],
      'the step runs exactly its own script: no action, and no key that changes how it runs, and it has exactly these keys',
    );
    labelEnvProblems(r, where, what, step, true);
  }

  return r.problems;
}

/**
 * `api-label.yml` read key by key: the workflow as in {@link labelTreeProblems}, the one job with `contents: read` and exactly three
 * steps: the checkout (`persist-credentials: false`, `fetch-depth: 0`), `actions/setup-node` (`.nvmrc`, no cache) and the script
 * `node scripts/api-label.ts` with the `LABELS` of its own `env`. An `env` of the job or the workflow is a finding.
 */
export function apiLabelTreeProblems(where: string, tree: YamlMap): string[] {
  const r = treeRules(where);
  const { job, steps } = labelFrame(r, where, tree, {
    jobName: 'api label',
    jobKeys: ['name', 'runs-on', 'timeout-minutes', 'permissions', 'steps'],
    permissionsMessage: `${where}: the workflow's "permissions:" must be "{}" — only the job reads the contents`,
  });

  if (job === undefined) return r.problems;
  r.exact(
    'the permissions of the job',
    r.mapAt('the permissions of the job', job, 'permissions', TREE_PERMISSIONS_WHY),
    { contents: 'read' },
    TREE_PERMISSIONS_WHY,
  );
  if (steps.length !== 3)
    r.problems.push(
      `${where}: the job has ${steps.length} steps — it has three: the checkout, actions/setup-node and the script`,
    );
  const [checkout, setup, script] = steps;

  if (checkout) {
    const what = 'step 1 of the job';

    r.keys(what, checkout, ['uses', 'with'], TREE_ACTION_WHY);
    usesProblems(
      r,
      where,
      what,
      checkout,
      'actions/checkout',
      'the pull request is checked out, and the token is not left behind',
    );
    checkoutProblems(
      r,
      where,
      what,
      checkout,
      ['persist-credentials', 'fetch-depth'],
      `${where}: an actions/checkout step without "persist-credentials: false" — the token would stay in the checkout`,
      `${where}: the checkout needs "fetch-depth: 0" — the script reads the base commit's api.md files`,
    );
  }

  if (setup) {
    const what = 'step 2 of the job';

    r.keys(what, setup, ['uses', 'with'], TREE_ACTION_WHY);
    usesProblems(r, where, what, setup, 'actions/setup-node', TREE_SETUP_NODE_WHY);
    setupNodeProblems(
      r,
      what,
      setup,
      `${where}: an actions/setup-node step needs "package-manager-cache: false" and no "cache:" — nothing is restored into a run of untrusted code`,
    );
  }

  if (script) {
    const what = 'step 3 of the job';

    r.keys(
      what,
      script,
      ['name', 'env', 'run'],
      'the step runs exactly its own script: no action, and no key that changes how it runs, and it has exactly these keys',
    );
    labelEnvProblems(r, where, what, script, false);
    r.values(
      what,
      script,
      { run: 'node scripts/api-label.ts' },
      'the one script the check runs, which loads only node:* and the snapshot next to it',
    );
  }

  return r.problems;
}

const CI_ACTIONS = [
  'actions/checkout',
  'pnpm/action-setup',
  'actions/setup-node',
  'actions/cache/restore',
  'actions/cache/save',
  'zizmorcore/zizmor-action',
];

/** The jobs of `ci.yml` that have service containers: the database and queue jobs, never one that saves the cache. */
const CI_SERVICE_JOBS = ['pack', 'pgsql-shards', 'redis', 'mysql-servers'];
const CI_SERVICE_IMAGES = ['redis:8-alpine', 'postgres:18-alpine', '${{ matrix.image }}'];
/** An image of the MySQL matrix: a version and the digest of the image, so that a moved tag changes nothing. */
const MATRIX_IMAGE = /^mysql:\d+(?:\.\d+)*@sha256:[0-9a-f]{64}$/;
/** A server of the MySQL matrix, as written: a quoted version. */
const MATRIX_SERVER = /^'\d+(?:\.\d+)*'$/;
/** A line of the `options` of a service: only the health check of the container. */
const SERVICE_OPTION = /^--health-(?:cmd "[^"\\$`]*"|(?:interval|timeout) \d+s|retries \d+)$/;
/** The `${{ … }}` expressions `ci.yml` may have, trimmed inside and in lower case; the matrix keys are the ones it has. */
const CI_EXPRESSIONS = [
  /^github\.ref$/,
  /^github\.event\.pull_request\.base\.sha$/,
  /^runner\.os$/,
  /^hashFiles\('pnpm-lock\.yaml'\)$/,
  /^matrix\.(?:shard|server|image)$/,
  /^needs\.[a-z][a-z-]*\.result$/,
  /^steps\.[a-z][a-z-]*\.outputs\.[a-z][a-z-]*$/,
];

/**
 * The `${{ … }}` of a text (each up to the first `}}` after it) and the text without them. Found with `indexOf`: a text of many `${{`
 * and no `}}` is read once, not once per `${{`; from the first `${{` without a closing `}}` on, nothing more is cut out.
 */
function splitExpressions(text: string): { expressions: string[]; rest: string } {
  const expressions: string[] = [];
  let rest = '';
  let at = 0;

  for (let from = text.indexOf('${{'); from >= 0; from = text.indexOf('${{', at)) {
    const end = text.indexOf('}}', from + 3);

    if (end < 0) break;
    rest += text.slice(at, from);
    expressions.push(text.slice(from, end + 2));
    at = end + 2;
  }

  return { expressions, rest: rest + text.slice(at) };
}

/**
 * Every `${{ … }}` of a scalar of the tree that is none of the {@link CI_EXPRESSIONS}, with the line of the scalar; `expression` is
 * `undefined` for a `${{` that has no closing `}}` (reachable only in a block scalar).
 */
function foreignExpressions(node: YamlNode): { expression: string | undefined; line: number }[] {
  if (node.kind === 'list') return node.items.flatMap(foreignExpressions);
  if (node.kind === 'map') return [...node.entries.values()].flatMap(foreignExpressions);
  const found: (string | undefined)[] = [];

  for (let from = node.raw.indexOf('${{'); from >= 0;) {
    const end = node.raw.indexOf('}}', from + 3);

    if (end < 0) {
      found.push(undefined);
      break;
    }

    found.push(node.raw.slice(from + 3, end).trim());
    from = node.raw.indexOf('${{', end + 2);
  }

  return found
    .filter((expression) => expression === undefined || !CI_EXPRESSIONS.some((allowed) => allowed.test(expression)))
    .map((expression) => ({ expression, line: node.line }));
}

/** The shards of the test run and of the Postgres suite: the matrix, the job's name and the script's `--shard` count the same. */
const TEST_SHARDS = 3;
const PGSQL_SHARDS = 2;

/** The jobs of `ci.yml` that have a matrix: its one dimension, and every value the suite needs, once each. */
const CI_MATRIX: Readonly<Record<string, { readonly dimension: 'shard' | 'include'; readonly values: readonly string[] }>> = {
  test: { dimension: 'shard', values: Array.from({ length: TEST_SHARDS }, (_, index) => `${index + 1}`) },
  'pgsql-shards': { dimension: 'shard', values: Array.from({ length: PGSQL_SHARDS }, (_, index) => `${index + 1}`) },
  // The values of an include are its servers, as written.
  'mysql-servers': { dimension: 'include', values: ["'8.4'", "'9.7'"] },
};

/** A step of `ci.yml` with a `run`: its script line by line, and its whole env (none without it). */
interface CiRun {
  readonly script: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
}

const CI_STORE_RUN: CiRun = { script: ['echo "path=$(pnpm store path --silent)" >> "$GITHUB_OUTPUT"'] };
const CI_INSTALL_RUN: CiRun = { script: ['pnpm install --frozen-lockfile'] };

/** The run steps of a job that checks out, restores the store, installs and then runs `steps`. */
const ciRuns = (...steps: CiRun[]): readonly CiRun[] => [CI_STORE_RUN, CI_INSTALL_RUN, ...steps];

/** The one run step of an aggregator: it fails unless every job of `needs` passed. */
const ciAggregatorRuns = (needs: string, label: string): readonly CiRun[] => [
  {
    script: [`echo "${label}: $RESULT"`, 'test "$RESULT" = success'],
    env: { RESULT: `\${{ needs.${needs}.result }}` },
  },
];

const ciShard = { SHARD: '${{ matrix.shard }}' };

/**
 * The jobs of `ci.yml`, by id: the name and every step with a `run`, in order. The required checks of the branch protection go by
 * job names; the Postgres shards and the MySQL servers count through their aggregators, `test:pgsql` and `test:mysql`. Change the
 * entry with the job's name, its `run` steps or their env.
 */
const CI_JOBS: Readonly<Record<string, { readonly name: string; readonly runs: readonly CiRun[] }>> = {
  check: {
    name: 'build, typecheck, lint, size, types:check, api:check, website:check, check-release',
    runs: ciRuns(
      {
        script: ['pnpm run ci --only build,typecheck,lint,format,size,types:check,api:check,website:check,check-release'],
        env: { MARMEON_SIZE_BASE: '${{ github.event.pull_request.base.sha }}' },
      },
      { script: ['pnpm csp:probe --app apps/web-app --build --throwaway --chrome "$(command -v google-chrome)"'] },
    ),
  },
  test: {
    name: `test (\${{ matrix.shard }}/${TEST_SHARDS})`,
    runs: ciRuns({ script: [`pnpm run ci --only build,test --shard "$SHARD/${TEST_SHARDS}"`], env: ciShard }),
  },
  pack: { name: 'pack:check, pack:smoke', runs: ciRuns({ script: ['pnpm run ci --only pack:check,pack:smoke --no-compose'] }) },
  image: { name: 'image', runs: ciRuns({ script: ['pnpm run ci --only build,image'] }) },
  'pgsql-shards': {
    name: `test:pgsql (\${{ matrix.shard }}/${PGSQL_SHARDS})`,
    runs: ciRuns({
      script: [`pnpm run ci --only build,test:pgsql --no-compose --shard "$SHARD/${PGSQL_SHARDS}"`],
      env: ciShard,
    }),
  },
  pgsql: { name: 'test:pgsql', runs: ciAggregatorRuns('pgsql-shards', 'test:pgsql shards') },
  redis: { name: 'test:redis', runs: ciRuns({ script: ['pnpm run ci --only build,test:redis --no-compose'] }) },
  'mysql-servers': {
    name: 'test:mysql (${{ matrix.server }})',
    runs: ciRuns({ script: ['pnpm run ci --only build,test:mysql --no-compose'] }),
  },
  mysql: { name: 'test:mysql', runs: ciAggregatorRuns('mysql-servers', 'test:mysql servers') },
  s3: { name: 'test:s3', runs: ciRuns({ script: ['pnpm run ci --only build,test:s3'] }) },
  zizmor: { name: 'zizmor', runs: [] },
};

const CI_TABLE_HINT = 'change CI_JOBS in scripts/check-release.ts with it';
const CI_SCRIPT_WHY = `another command, \`true\` or \`|| true\` lets a required check pass without running; ${CI_TABLE_HINT}`;
const CI_RUN_ENV_WHY = `a variable such as RESULT or SHARD set to a fixed value would defeat the script, and NODE_OPTIONS or BASH_ENV would change what it runs; ${CI_TABLE_HINT}`;
const CI_NAME_WHY = `the required checks of the branch protection go by job names, the Postgres shards and the MySQL servers count through their aggregators; ${CI_TABLE_HINT}`;

/** The name of a job of `ci.yml` and its steps with a `run`, against {@link CI_JOBS}. */
function ciRunProblems(r: TreeRules, where: string, name: string, job: YamlMap): void {
  const what = `the job "${name}"`;
  const wanted = Object.hasOwn(CI_JOBS, name) ? CI_JOBS[name] : undefined;

  if (wanted === undefined) {
    r.problems.push(
      `${where}: ${what} is not in CI_JOBS of scripts/check-release.ts — a new job gets its name and its run steps there first`,
    );

    return;
  }

  r.values(what, job, { name: wanted.name }, CI_NAME_WHY);
  const runs = [...stepsOfList(job).entries()].filter(([, step]) => step.entries.has('run'));

  if (runs.length !== wanted.runs.length) {
    const has = `${where}: ${what} has ${runs.length} ${runs.length === 1 ? 'step' : 'steps'} with "run"`;

    r.problems.push(
      wanted.runs.length === 0
        ? `${has} and may have none — ${CI_SCRIPT_WHY}`
        : `${has}, not ${wanted.runs.length}: in this order ${commands(wanted.runs.flatMap((run) => run.script))} — ${CI_SCRIPT_WHY}`,
    );
  }

  for (const [position, [index, step]] of runs.entries()) {
    const run = wanted.runs[position];

    // A step beyond the list is reported by the count.
    if (run === undefined) continue;
    const at = `step ${index + 1} of ${what}`;

    if (scriptOf(step)?.join('\n') !== run.script.join('\n'))
      r.problems.push(`${where}: ${at} runs other commands — it runs exactly ${commands(run.script)}: ${CI_SCRIPT_WHY}`);
    const env = step.entries.get('env');

    if (run.env === undefined) {
      if (env !== undefined) r.problems.push(`${where}: ${at} has an "env" — its script runs with none: ${CI_RUN_ENV_WHY}`);
    } else if (env === undefined)
      r.problems.push(`${where}: ${at} lacks "env" with ${Object.keys(run.env).join(', ')} — ${CI_RUN_ENV_WHY}`);
    else r.exact(`the env of ${at}`, r.mapIn(`the env of ${at}`, env, CI_RUN_ENV_WHY), run.env, CI_RUN_ENV_WHY);
  }
}

/** The `strategy` of a job of `ci.yml`: only where it is today, `fail-fast: false` and one matrix of the keys the file has. */
function ciStrategyProblems(r: TreeRules, where: string, name: string, job: YamlMap): void {
  const strategy = job.entries.get('strategy');
  const what = `the job "${name}"`;
  const wanted = Object.hasOwn(CI_MATRIX, name) ? CI_MATRIX[name] : undefined;

  if (strategy === undefined) {
    if (wanted !== undefined)
      r.problems.push(`${where}: ${what} lacks "strategy" — its matrix is what runs every shard or server of the suite`);

    return;
  }

  if (wanted === undefined) {
    r.problems.push(
      `${where}: ${what} has "strategy" — only ${Object.keys(CI_MATRIX).join(', ')} have a matrix: a matrix can feed an expression anywhere in the job`,
    );

    return;
  }

  const { dimension, values } = wanted;
  const map = r.mapIn(`the strategy of ${what}`, strategy, 'the matrix is read key by key');

  r.keys(
    `the strategy of ${what}`,
    map,
    ['fail-fast', 'matrix'],
    'a key such as max-parallel or continue-on-error would change which jobs fail the run',
  );
  r.values(`the strategy of ${what}`, map, { 'fail-fast': 'false' }, 'a failing shard must not hide the others');
  const matrix = map?.entries.has('matrix')
    ? r.mapIn(`the matrix of ${what}`, map.entries.get('matrix'), 'the matrix is read key by key')
    : undefined;

  r.keys(
    `the matrix of ${what}`,
    matrix,
    [dimension],
    'a matrix key of another spelling or a second dimension would reach `matrix.<key>` in an expression',
  );
  const node = matrix?.entries.get(dimension);

  if (node === undefined) return;

  if (dimension === 'shard') {
    const shards = wordsOf(valueOf(node));

    if (shards === undefined || shards.some((shard) => !/^\d+$/.test(shard)))
      r.problems.push(
        `${where}: the shard of the matrix of ${what} is no list of numbers such as [1, 2, 3] — a shard is a number of the test run`,
      );
    else if (shards.join() !== values.join())
      r.problems.push(
        `${where}: the shard of the matrix of ${what} is [${shards.join(', ')}], not [${values.join(', ')}] — the script runs "$SHARD/${values.length}": a shard left out or run twice leaves part of the suite unrun behind a green check`,
      );

    return;
  }

  const entries = listOf(node);

  if (entries === undefined) {
    r.problems.push(`${where}: the include of the matrix of ${what} is no list of entries — each entry is read key by key`);

    return;
  }

  const servers = entries.map((entry) => valueOf(mapOf(entry)?.get('server')) ?? 'none');

  if (servers.toSorted().join() !== values.join())
    r.problems.push(
      `${where}: the matrix of ${what} has the servers ${servers.join(', ')}, not ${values.join(', ')} once each — a server left out leaves test:mysql green without it`,
    );

  for (const entry of entries) {
    const at = `an entry of the include of the matrix of ${what}`;
    const map = r.mapIn(at, entry, 'each entry has a server and an image');

    r.keys(
      at,
      map,
      ['server', 'image'],
      'a key of another spelling (an expression reads keys in any letter case) or a third key would reach `matrix.<key>`',
    );
    const image = map?.entries.get('image');

    if (image !== undefined && !(image.kind === 'scalar' && MATRIX_IMAGE.test(image.raw)))
      r.problems.push(
        `${where}: the matrix of ${what} has the image "${valueOf(image) ?? `a ${image.kind}`}" — only mysql:<version>@sha256:<64 hex digits>: it becomes the image of a service container`,
      );
    const server = map?.entries.get('server');
    const version = valueOf(server);
    const isServer = version !== undefined && MATRIX_SERVER.test(version);

    if (server !== undefined && !isServer)
      r.problems.push(`${where}: ${at} has the server "${version ?? `a ${server.kind}`}" — a quoted version such as '8.4'`);
    const reference = valueOf(image);

    // The tag alone is read: a digest of another version than its tag cannot be seen offline.
    if (isServer && reference !== undefined && MATRIX_IMAGE.test(reference)) {
      const tag = `mysql:${version.slice(1, -1)}`;

      if (!reference.startsWith(`${tag}@`))
        r.problems.push(
          `${where}: the matrix of ${what} has the image "${reference}" for the server ${version} — only ${tag}@sha256:<digest>: the job tests the version its name says`,
        );
    }
  }
}

/** The matrix and the service containers of a job of `ci.yml`: where they may be, which keys, which images, which options. */
function ciServiceProblems(r: TreeRules, where: string, name: string, job: YamlMap): void {
  const what = `the job "${name}"`;

  ciStrategyProblems(r, where, name, job);

  if (!job.entries.has('services')) return;
  const saves = stepsOfList(job).some((step) => (valueOf(step.entries.get('uses')) ?? '').startsWith('actions/cache/save@'));

  if (!CI_SERVICE_JOBS.includes(name) || saves)
    r.problems.push(
      `${where}: ${what} has "services" — only ${CI_SERVICE_JOBS.join(', ')} have service containers, and none that saves the cache: a container runs next to the checkout, on the job's network`,
    );
  const services = r.mapIn(`the services of ${what}`, job.entries.get('services'), 'the containers are read one by one');

  for (const [service, node] of services?.entries ?? []) {
    const at = `the service "${service}" of ${what}`;
    const map = r.mapIn(at, node, 'the containers are read one by one');

    r.keys(
      at,
      map,
      ['image', 'env', 'ports', 'options'],
      'a service key such as credentials, volumes or command would hand the container a secret or the host, and a service has an image, ports and options',
      ['image', 'ports', 'options'],
    );
    const image = valueOf(map?.entries.get('image'));

    if (map?.entries.has('image') && !CI_SERVICE_IMAGES.includes(image ?? ''))
      r.problems.push(
        `${where}: ${at} uses the image "${image ?? 'that is no plain value'}" — only ${CI_SERVICE_IMAGES.join(', ')}: a container image runs next to the build`,
      );
    const options = map?.entries.get('options');

    if (options === undefined) continue;
    if (options.kind !== 'scalar' || !options.block)
      r.problems.push(`${where}: the options of ${at} are no block (options: >-) — each line is read on its own`);
    else
      for (const line of options.raw.split('\n').filter((each) => each.trim() !== '')) {
        if (!SERVICE_OPTION.test(line.trim()))
          r.problems.push(
            `${where}: the options of ${at} have "${line.trim()}" — only --health-cmd, --health-interval, --health-timeout and --health-retries: an option such as --privileged or -v would give the container the host`,
          );
      }
  }
}

/** The steps of a job as maps, without a finding for steps that are no list. */
function stepsOfList(job: YamlMap): YamlMap[] {
  return (listOf(job.entries.get('steps')) ?? []).filter((item): item is YamlMap => item.kind === 'map');
}

/**
 * `ci.yml` read key by key: the keys of the workflow, the events (a choice of push, pull_request and workflow_dispatch, never
 * `pull_request_target`), the keys of every job (no `uses`, `secrets`, `container`, `environment`, `env` or `defaults`; `runs-on`
 * `ubuntu-latest`; `timeout-minutes` a number; `needs` and `if: always()` only together), the service containers (only in the jobs
 * that have them today, never in one that saves the cache, with their keys, images and health options), the strategy (only the
 * jobs that have a matrix, its keys and values exact with every shard and server once, the images pinned by digest and tagged with their server's version), the jobs of
 * {@link CI_JOBS} and no other, each with its name, its `run` scripts line by line and their `env` (what `pnpm run ci` itself does,
 * in package.json and scripts/ci.ts, is not held here), the keys of every step (an `if` only on the cache save, as a skipped step
 * lets a check pass unrun), the actions that may run and the inputs of each, with the conditions of the cache save. Every `${{ … }}` of every scalar, a script's included, is one
 * of {@link CI_EXPRESSIONS}: a search for a secret would miss another spelling of it. The `zizmor` job is exactly one job of exactly two steps, the checkout with
 * `persist-credentials: false` and the action with its audits on. The checks on the text stay as a second layer (the pins, the
 * default permissions, the grants of the jobs, among other things).
 */
export function ciTreeProblems(where: string, tree: YamlMap): string[] {
  const r = treeRules(where);

  r.keys(
    'the workflow',
    without(tree, 'env'),
    ['name', 'on', 'concurrency', 'permissions', 'jobs'],
    'a key at the top (defaults, run-name) would reach every job, and the workflow has exactly these keys',
  );
  if (tree.entries.has('env')) r.problems.push(ciEnvMessage(where));
  r.keys(
    '"on"',
    r.mapAt('"on"', tree, 'on', 'the events that start the workflow'),
    ['push', 'pull_request', 'workflow_dispatch'],
    "pull_request_target would run a fork's code in the context of main, and could write the cache of main",
    [],
  );
  const jobs = r.mapAt('"jobs"', tree, 'jobs', 'the jobs are read one by one');
  const rules: ActionRules = {
    actions: CI_ACTIONS,
    unknown: (what, uses) =>
      `${where}: ${what} uses ${uses} — only ${CI_ACTIONS.join(', ')}: every other action would run code nobody reviewed next to the cache and the checkout`,
    checkoutInputs: ['persist-credentials', 'fetch-depth'],
    checkoutMissing: `${where}: an actions/checkout step without "persist-credentials: false" — the token would stay in the checkout for every later step`,
    setupNodeMessage: `${where}: an actions/setup-node step needs "package-manager-cache: false" and no "cache:" — the store is restored by actions/cache/restore`,
    cache: {
      saveMessage: `${where}: an actions/cache/save step needs exactly "if: github.ref == 'refs/heads/main'", optionally with "&& steps.cache.outputs.cache-hit != 'true'" — only main writes the cache`,
    },
  };
  const zizmors = [...(jobs?.entries ?? [])].filter(([, job]) => valueOf(mapOf(job)?.get('name')) === 'zizmor');

  for (const [name, node] of jobs?.entries ?? []) {
    const job = r.mapIn(`the job "${name}"`, node, 'the jobs are read one by one');

    if (job === undefined) continue;
    const what = `the job "${name}"`;
    const condition = valueOf(job.entries.get('if'));

    r.keys(
      what,
      job,
      ['name', 'runs-on', 'timeout-minutes', 'strategy', 'services', 'needs', 'if', 'steps'],
      'a job key such as uses, secrets, container, environment, env, defaults or continue-on-error would run another workflow, hand the job a token or a variable, or let a failing job count as passed, and a job has name, runs-on, timeout-minutes and steps',
      ['name', 'runs-on', 'timeout-minutes', 'steps'],
    );
    r.values(what, job, { 'runs-on': 'ubuntu-latest' }, "the job runs on GitHub's own runner");
    if (job.entries.has('timeout-minutes') && !/^\d+$/.test(valueOf(job.entries.get('timeout-minutes')) ?? ''))
      r.problems.push(
        `${where}: ${what} has a "timeout-minutes" that is no plain number of minutes — a job that never ends holds a runner`,
      );
    if (job.entries.has('if') && condition !== 'always()')
      r.problems.push(
        `${where}: ${what} has an "if" other than "always()" — a job that is skipped counts as passed, so a required check would pass without running`,
      );
    if (job.entries.has('needs') !== (condition === 'always()'))
      r.problems.push(
        `${where}: ${what} has ${job.entries.has('needs') ? '"needs" without "if: always()"' : '"if: always()" without "needs"'} — only an aggregator job, which waits for others and fails unless they passed, has both`,
      );
    ciRunProblems(r, where, name, job);
    ciServiceProblems(r, where, name, job);
    actionStepProblems(r, where, name, job, rules, !zizmors.some(([zizmor]) => zizmor === name));
  }

  for (const name of Object.keys(CI_JOBS).filter((each) => !jobs?.entries.has(each)))
    r.problems.push(
      `${where}: the job "${name}" is missing — CI_JOBS of scripts/check-release.ts lists it, and without it its part of the run is not checked`,
    );

  for (const { expression, line } of foreignExpressions(tree)) {
    if (expression === undefined) {
      r.problems.push(
        `${where}:${line}: a "\${{" without a closing "}}" in a script — the rest of the text would be read as an expression, which cannot be held to the expressions ci.yml uses`,
      );
      continue;
    }

    r.problems.push(
      `${where}:${line}: "\${{ ${expression} }}" is an expression ci.yml does not use — only the expressions the file has (github.ref, github.event.pull_request.base.sha, runner.os, hashFiles of the lockfile, matrix.shard, matrix.server, matrix.image, needs.<job>.result and steps.<id>.outputs.<name>, all in lower case), so that no secret or the token is read through another spelling`,
    );
  }

  if (zizmors.length === 0)
    r.problems.push(`${where}: no job named "zizmor" that uses zizmorcore/zizmor-action pinned by its full SHA`);
  if (zizmors.length > 1) r.problems.push(`${where}: ${zizmors.length} jobs named "zizmor" — the one job is read by its name`);
  const [name, node] = zizmors[0] ?? [];
  const zizmor = mapOf(node) === undefined ? undefined : (node as YamlMap);

  if (name !== undefined && zizmor !== undefined) {
    const allowed = ['name', 'runs-on', 'timeout-minutes', 'steps'];
    const other = [...zizmor.entries.keys()].filter((key) => !allowed.includes(key));

    if (other.length > 0)
      r.problems.push(
        `${where}: the zizmor job has ${other.join(', ')} — it may only have ${allowed.join(', ')}, so that no finding is skipped or ignored`,
      );
    for (const key of allowed.filter((each) => !zizmor.entries.has(each)))
      r.problems.push(
        `${where}: the zizmor job lacks "${key}" — it may only have ${allowed.join(', ')}, so that no finding is skipped or ignored`,
      );
    if (zizmor.entries.has('runs-on') && valueOf(zizmor.entries.get('runs-on')) !== 'ubuntu-latest')
      r.problems.push(`${where}: the zizmor job must run on "runs-on: ubuntu-latest"`);
    const steps = stepMapsOf(r, where, name, zizmor);

    if (steps.length !== 2) r.problems.push(`${where}: the zizmor job must have exactly two steps, the checkout and the action`);
    const [checkout, action] = steps;
    const first = mapOf(checkout?.entries.get('with'));

    // The checkout is what zizmor reads: a repository, ref or path of its own would audit something else.
    if (
      checkout !== undefined &&
      (actionOf(checkout) !== 'actions/checkout' ||
        [...(first?.keys() ?? [])].join() !== 'persist-credentials' ||
        valueOf(first?.get('persist-credentials')) !== 'false' ||
        [...checkout.entries.keys()].join() !== 'uses,with')
    ) {
      r.problems.push(
        `${where}: the first step of the zizmor job must be actions/checkout with exactly "persist-credentials: false" — a repository, ref or path would have zizmor audit something else`,
      );
    }

    if (action !== undefined) {
      const what = 'step 2 of the job "zizmor"';
      const given = mapOf(action.entries.get('with'));
      const wanted = { persona: 'regular', 'online-audits': 'true', 'advanced-security': 'false', annotations: 'true' };

      r.keys(what, action, ['uses', 'with'], TREE_ACTION_WHY);
      if (actionOf(action) !== 'zizmorcore/zizmor-action')
        r.problems.push(
          `${where}: ${what} uses ${valueOf(action.entries.get('uses')) ?? 'something that is no plain value'} — here zizmorcore/zizmor-action: the job runs the audits`,
        );
      for (const [key, value] of Object.entries(wanted)) {
        if (valueOf(given?.get(key)) !== value)
          r.problems.push(
            `${where}: the zizmor action needs "${key}: ${value}"${key === 'advanced-security' ? ' — ci.yml holds no "security-events: write"' : ''}`,
          );
      }

      if (!/^\d+\.\d+\.\d+$/.test(valueOf(given?.get('version')) ?? ''))
        r.problems.push(
          `${where}: the zizmor action needs an exact "version: X.Y.Z" — pnpm zizmor compares the installed version against it`,
        );
      const unknown = [...(given?.keys() ?? [])].filter((key) => key !== 'version' && !(key in wanted));

      if (unknown.length > 0)
        r.problems.push(
          `${where}: the zizmor action has ${unknown.join(', ')} beyond version, persona, online-audits, advanced-security and annotations — each could hide findings`,
        );
    }
  }

  return r.problems;
}

/**
 * `kysely-canary.yml` read key by key: the keys of the workflow, the events (exactly `schedule` and `workflow_dispatch`), the one
 * job with exactly its keys and `contents: read`, the keys of every step, the `env` of a step (exactly `VERSION` from the resolve
 * step's output), the three actions it may use and their inputs. The checks
 * on the text stay as a second layer (no cache key, no expression, the pnpm settings, among other things).
 */
export function canaryTreeProblems(where: string, tree: YamlMap): string[] {
  const r = treeRules(where);

  r.keys(
    'the workflow',
    tree,
    ['name', 'on', 'permissions', 'concurrency', 'jobs'],
    'a key at the top (env, defaults, run-name) would reach the job, and the workflow has exactly these keys',
  );
  const on = r.mapAt('"on"', tree, 'on', 'the events that start the workflow');

  if (on) {
    const events = [...on.entries.keys()];

    if (events.slice().sort().join() !== 'schedule,workflow_dispatch') {
      r.problems.push(
        `${where}: "on:" must be exactly schedule and workflow_dispatch (found ${events.join(', ') || 'no event block'}) — a pull request or a push would run the unreviewed version with its trigger`,
      );
    }
  }

  if (tree.entries.has('permissions') && valueOf(tree.entries.get('permissions')) !== '{}')
    r.problems.push(`${where}: the workflow's "permissions:" must be "{}" — only the job reads the contents`);
  r.keys(
    '"concurrency"',
    r.mapAt('"concurrency"', tree, 'concurrency', 'one run at a time'),
    ['group', 'cancel-in-progress'],
    'one run at a time',
    [],
  );
  const jobs = r.mapAt('"jobs"', tree, 'jobs', 'the one job is read by its keys');

  if (jobs === undefined) return r.problems;
  if (jobs.entries.size !== 1)
    r.problems.push(`${where}: "jobs" holds ${jobs.entries.size} jobs — the canary is one job, and a second would run beside it`);
  const [name, node] = [...jobs.entries][0] ?? [];
  const job = name === undefined ? undefined : r.mapIn(`the job "${name}"`, node, 'the canary is one job');

  if (job === undefined || name === undefined) return r.problems;
  r.keys(
    `the job "${name}"`,
    job,
    ['name', 'runs-on', 'timeout-minutes', 'permissions', 'steps'],
    'it runs a package nobody has reviewed, so a key such as container, services, env, defaults or if would change what it meets, and the job has exactly these keys',
  );
  r.values(`the job "${name}"`, job, { 'runs-on': 'ubuntu-latest' }, "the job runs on GitHub's own runner");
  r.exact(
    `the permissions of the job "${name}"`,
    r.mapAt(`the permissions of the job "${name}"`, job, 'permissions', TREE_PERMISSIONS_WHY),
    { contents: 'read' },
    TREE_PERMISSIONS_WHY,
  );
  actionStepProblems(r, where, name, job, {
    actions: ['actions/checkout', 'actions/setup-node', 'pnpm/action-setup'],
    unknown: (_what, uses) =>
      `${where}: "${uses}" — only actions/checkout, actions/setup-node and pnpm/action-setup; no action may save a cache here`,
    checkoutInputs: ['persist-credentials'],
    checkoutMissing: `${where}: an actions/checkout step without "persist-credentials: false" — the token would stay in the checkout`,
    setupNodeMessage: `${where}: an actions/setup-node step needs "package-manager-cache: false" and no "cache:" — the run must not touch a cache`,
    env: { VERSION: '${{ steps.kysely.outputs.version }}' },
  });

  return r.problems;
}

/**
 * ci.yml: every action pinned by its full commit SHA, so a moved tag changes no job; read-only; the zizmor job in its shape. On a
 * file the reader reads, {@link ciTreeProblems} holds the keys, the events, the actions and their inputs; the rules on the text
 * are a second layer.
 */
export function checkCiWorkflow(repository: string): string[] {
  const file = join(repository, '.github/workflows/ci.yml');

  const source = readRegularFile(file);

  if (source === null) return ['.github/workflows/ci.yml is missing'];
  // A directory or other non-file here is reported by checkWorkflowFiles; reading it would throw.
  if (source === undefined) return [];
  const text = yamlText(source);
  const code = codeOf(text);
  const keys = blank(code);
  const problems: string[] = textProblems('ci.yml', text, true);
  const refusal = readWorkflow('ci.yml', text, true);

  if (typeof refusal === 'string') problems.push(refusal);
  else problems.push(...ciTreeProblems('ci.yml', refusal), ...actionRefProblems('ci.yml', refusal));

  for (const [, action] of keys.matchAll(/["']?\buses["']?\s*:\s*["']?([^\s"']+)/g)) {
    if (!/@[0-9a-f]{40}$/.test(action!))
      problems.push(`ci.yml: "${action}" is not pinned to a commit — every action is pinned by its full SHA`);
  }

  // A checkout leaves the token in .git/config for every later step, unless it is told not to.
  for (const chunk of keys.split(/^(?=\s*- )/m)) {
    if (!/^\s*(?:- )?["']?uses["']?\s*:\s*actions\/checkout@/m.test(chunk)) continue;
    if (!/^\s*persist-credentials:\s*false\s*$/m.test(chunk))
      problems.push(
        'ci.yml: an actions/checkout step without "persist-credentials: false" — the token would stay in the checkout for every later step',
      );
  }

  for (const chunk of keys.split(/^(?=\s*- )/m)) {
    if (
      /^\s*(?:- )?["']?uses["']?\s*:\s*actions\/cache\/save@/m.test(chunk) &&
      !/^\s*(?:- )?if:.*github\.ref == 'refs\/heads\/main'/m.test(chunk)
    ) {
      problems.push(
        'ci.yml: an actions/cache/save step without "if: github.ref == \'refs/heads/main\'" — only main writes the cache',
      );
    }

    if (/^\s*(?:- )?["']?uses["']?\s*:\s*actions\/setup-node@/m.test(chunk)) {
      const withBlock = /^(\s*)with:\s*\n((?:\1\s+\S.*(?:\n|$))*)/m.exec(chunk)?.[2] ?? '';

      if (!/^\s*package-manager-cache:\s*false\s*$/m.test(withBlock) || /^\s*cache:/m.test(withBlock)) {
        problems.push(
          'ci.yml: an actions/setup-node step needs "package-manager-cache: false" and no "cache:" — the store is restored by actions/cache/restore',
        );
      }
    }
  }

  // actions/cache itself saves on every run, a pull request's included; restore and save are the two halves.
  if (/\bactions\/cache@/.test(code))
    problems.push(
      'ci.yml: actions/cache — a pull request would write the cache; use actions/cache/restore, and actions/cache/save only on main',
    );
  // The workflow reads the contents and nothing else: no job asks for more (zizmor uploads no SARIF, so it needs no write grant).
  if (defaultGrantsOf(keys)?.join() !== 'contents: read')
    problems.push(
      'ci.yml: the workflow\'s default "permissions:" must be exactly "contents: read" — a wider default reaches every job',
    );
  // Keys a reader cannot match as text (an explicit `? key`, an escaped quoted key) would hide a rule above; a top-level env or a ZIZMOR_ variable would reach the zizmor action.
  if (hidesKeys(code))
    problems.push('ci.yml: an explicit key ("? key") or an escaped quoted key — the rules read keys as plain text');
  if (/^["']?env["']?\s*:/m.test(keys) || /\bZIZMOR_/.test(code)) problems.push(ciEnvMessage('ci.yml'));
  const extra = grantsOf(keys).filter((grant) => grant !== 'contents: read');

  if (extra.length > 0)
    problems.push(`ci.yml: a job asks for more than "contents: read" (${extra.join(', ')}) — the workflow is read-only`);
  // The job named "zizmor": the action pinned by SHA, an exact version (the local part compares against it), no SARIF upload.
  const zizmor = [...jobsOf(keys).values()].find((job) => /^\s+name:\s*zizmor\s*$/m.test(job));
  const action =
    zizmor === undefined
      ? undefined
      : stepsOf(zizmor).find((step) => /^\s*(?:- )?["']?uses["']?\s*:\s*zizmorcore\/zizmor-action@[0-9a-f]{40}\s*$/m.test(step));

  if (action === undefined)
    problems.push('ci.yml: no job named "zizmor" that uses zizmorcore/zizmor-action pinned by its full SHA');
  if (zizmor !== undefined) {
    // Only these job keys and steps: anything else (an `if`, `continue-on-error`, `env`, a container) could let a finding pass.
    const keys = [...zizmor.matchAll(/^ {4}["']?([\w-]+)["']?\s*:/gm)].map((match) => match[1]!);
    const allowed = ['name', 'runs-on', 'timeout-minutes', 'steps'];
    const other = keys.filter((key) => !allowed.includes(key));

    if (other.length > 0)
      problems.push(
        `ci.yml: the zizmor job has ${other.join(', ')} — it may only have ${allowed.join(', ')}, so that no finding is skipped or ignored`,
      );
    if (!/^ {4}runs-on:\s*ubuntu-latest\s*$/m.test(zizmor))
      problems.push('ci.yml: the zizmor job must run on "runs-on: ubuntu-latest"');
    if (/^\s*(?:- )?["']?(?:continue-on-error|if|env|permissions)["']?\s*:|\bsecrets\b/m.test(zizmor))
      problems.push(
        'ci.yml: the zizmor job has continue-on-error, if, env, permissions or a secret — a finding must turn it red, with no token of its own',
      );
    const steps = stepsOf(zizmor);

    if (steps.length !== 2) problems.push('ci.yml: the zizmor job must have exactly two steps, the checkout and the action');
    // The checkout is what zizmor reads: a repository, ref or path of its own would audit something else.
    const checkout = steps[0] ?? '';
    const checkoutWith = /^(\s*)with:\s*\n((?:\1\s+\S.*(?:\n|$))*)/m.exec(checkout)?.[2] ?? '';
    const checkoutKeys = [...checkoutWith.matchAll(/^\s*["']?([\w-]+)["']?\s*:\s*(.*?)\s*$/gm)].map(
      (match) => `${match[1]}: ${match[2]}`,
    );

    if (
      !/^\s*- uses:\s*actions\/checkout@[0-9a-f]{40}\s*$/m.test(checkout) ||
      checkoutKeys.join() !== 'persist-credentials: false'
    ) {
      problems.push(
        'ci.yml: the first step of the zizmor job must be actions/checkout with exactly "persist-credentials: false" — a repository, ref or path would have zizmor audit something else',
      );
    }
  }

  if (action !== undefined) {
    const withBlock = /^(\s*)with:\s*\n((?:\1\s+\S.*(?:\n|$))*)/m.exec(action)?.[2] ?? '';
    const wanted = new Map([
      ['persona', 'regular'],
      ['online-audits', 'true'],
      ['advanced-security', 'false'],
      ['annotations', 'true'],
    ]);
    const given = new Map(
      [...withBlock.matchAll(/^\s*["']?([\w-]+)["']?\s*:\s*(.*?)\s*$/gm)].map((match) => [match[1]!, match[2]!] as const),
    );

    for (const [key, value] of wanted) {
      if (given.get(key) !== value)
        problems.push(
          `ci.yml: the zizmor action needs "${key}: ${value}"${key === 'advanced-security' ? ' — ci.yml holds no "security-events: write"' : ''}`,
        );
    }

    if (!/^\d+\.\d+\.\d+$/.test(given.get('version') ?? ''))
      problems.push(
        'ci.yml: the zizmor action needs an exact "version: X.Y.Z" — pnpm zizmor compares the installed version against it',
      );
    const unknown = [...given.keys()].filter((key) => key !== 'version' && !wanted.has(key));

    if (unknown.length > 0)
      problems.push(
        `ci.yml: the zizmor action has ${unknown.join(', ')} beyond version, persona, online-audits, advanced-security and annotations — each could hide findings`,
      );
  }

  return [...new Set(problems)];
}

/**
 * The pull request label check: its shape (it runs untrusted code, so it holds no token) and the label list. On a file the reader
 * reads, {@link labelTreeProblems} holds the keys and takes the labels from the step's own env; the rules on the text are a second layer
 * for the rest, and the only ones for the label variables when the reader refuses the file.
 */
export function checkLabelWorkflow(repository: string): string[] {
  const where = 'pr-label.yml';
  const file = join(repository, '.github/workflows/pr-label.yml');

  const source = readRegularFile(file);

  if (source === null) return [`${where}: .github/workflows/pr-label.yml is missing`];
  // A directory or other non-file here is reported by checkWorkflowFiles; reading it would throw.
  if (source === undefined) return [];
  const text = yamlText(source);
  const problems: string[] = textProblems(where, text);
  const refusal = readWorkflow(where, text);

  if (typeof refusal === 'string') problems.push(refusal);
  else problems.push(...labelTreeProblems(where, refusal), ...actionRefProblems(where, refusal));
  const code = codeOf(text);
  const keys = blank(code);

  const events = eventsOf(code);

  if (events?.join() !== 'pull_request') {
    problems.push(
      `${where}: "on:" must be exactly the pull_request event (found ${events?.join(', ') || 'no event block'}) — pull_request_target and every other event would hand a fork's code a token`,
    );
  }

  const types = /^ {4}types:\s*\[([^\]]*)\]\s*$/m
    .exec(keys)?.[1]
    ?.split(',')
    .map((type) => type.trim());

  if (!types || types.slice().sort().join() !== LABEL_EVENT_TYPES.slice().sort().join()) {
    problems.push(
      `${where}: the pull_request types must be [${LABEL_EVENT_TYPES.join(', ')}] — the check has to follow every push and every label change`,
    );
  }

  if (!/^permissions:\s*\{\}\s*$/m.test(keys))
    problems.push(`${where}: the workflow's "permissions:" must be "{}" — the labels are in the event, the job needs no token`);
  if (/^[ \t]+permissions:/m.test(keys)) problems.push(`${where}: a job asks for permissions — it needs none`);
  if (/["']?\buses["']?\s*:/.test(keys))
    problems.push(
      `${where}: a "uses:" step (a checkout or an action) — the check runs on untrusted pull requests and needs neither`,
    );
  if (/\bsecrets\b|\bgithub\s*(?:\.\s*token\b|\[\s*['"]token)|GITHUB_TOKEN/.test(code))
    problems.push(`${where}: a secret or the token — the check must hold none`);
  for (const script of runScripts(code)) {
    if (script.includes('${{'))
      problems.push(
        `${where}: an expression inside a run script ("${script.trim().split('\n')[0]}") — pass it through env:, a label name could inject commands`,
      );
  }

  if (!/^\s+name:\s*release label\s*$/m.test(keys))
    problems.push(`${where}: the job must be named "release label" — that name is the required status check of the ruleset`);
  // Only when the reader refused the file: this pattern takes the first `LABELS:` line anywhere, a job's env included, so on a file the
  // reader reads the tree compares the env of the step itself and this would hide a wrong value behind a right one elsewhere.
  if (
    typeof refusal === 'string' &&
    !/^\s+LABELS:\s*\$\{\{\s*toJSON\(github\.event\.pull_request\.labels\.\*\.name\)\s*\}\}\s*$/m.test(keys)
  ) {
    problems.push(labelsMessage(where));
  }

  const errorLine =
    runScripts(code)
      .flatMap((script) => script.split('\n'))
      .find((line) => line.includes('::error')) ?? '';

  for (const { label } of CATEGORIES) {
    if (!new RegExp(`\\b${label} \\(`).test(errorLine))
      problems.push(`${where}: the ::error message does not explain the label "${label}" (as "${label} (…)")`);
  }

  const wanted = CATEGORIES.map((category) => category.label).join(' ');
  const listed = /^\s+CATEGORIES:[ \t]*(.*)$/m.exec(keys)?.[1]?.trimEnd();

  if (typeof refusal === 'string' && listed !== wanted)
    problems.push(`${where}: CATEGORIES is "${listed ?? ''}", release-rules.ts has "${wanted}" — one list, in the same order`);

  return [...new Set(problems)];
}

/** Whether a workflow spells a key a reader cannot match as text: an explicit `? key` or an escaped quoted key (`"id\\x2dtoken"`). */
function hidesKeys(code: string): boolean {
  return /^\s*(?:- )?\?\s/m.test(code) || /^\s*(?:- )?"[^"\n]*\\[^"\n]*"\s*:/m.test(code);
}

/** The `scope: level` lines under a `permissions:` key at `indent` (blank lines skipped, the block ends at the first line not deeper), or its inline value. */
function grantsAt(code: string, end: number, inline: string | undefined, indent: number): string[] {
  if (inline !== undefined) return [inline.trim()];
  const own: string[] = [];

  for (const line of code.slice(end).split('\n').slice(1)) {
    if (line.trim() === '') continue;
    if (line.length - line.trimStart().length <= indent) break;
    own.push(line.trim());
  }

  return own;
}

/** Every indented `permissions:` of a workflow — a block of `scope: level` lines or an inline value — as the grants it lists. */
function grantsOf(code: string): string[] {
  return [...code.matchAll(/^([ \t]+)["']?permissions["']?[ \t]*:[ \t]*(\S.*)?$/gm)].flatMap((match) =>
    grantsAt(code, match.index + match[0].length, match[2], match[1]!.length),
  );
}

/** The grants of the workflow-level `permissions:`; `undefined` when there is none. */
function defaultGrantsOf(code: string): string[] | undefined {
  const match = /^["']?permissions["']?[ \t]*:[ \t]*(\S.*)?$/m.exec(code);

  return match === null ? undefined : grantsAt(code, match.index + match[0].length, match[1], 0);
}

/**
 * The Kysely canary runs the newest Kysely, which nobody has pinned or reviewed, on a schedule: it holds no token and no secret,
 * writes no cache (a cache it saved would reach the normal CI) and never runs for a pull request or a push. On a file the reader
 * reads, {@link canaryTreeProblems} holds the keys, the events, the actions and their inputs; the rules on the text are a second layer.
 */
export function checkCanaryWorkflow(repository: string): string[] {
  const where = 'kysely-canary.yml';
  const file = join(repository, '.github/workflows/kysely-canary.yml');

  const source = readRegularFile(file);

  if (source === null) return [`${where}: .github/workflows/kysely-canary.yml is missing`];
  // A directory or other non-file here is reported by checkWorkflowFiles; reading it would throw.
  if (source === undefined) return [];
  const text = yamlText(source);
  const problems: string[] = textProblems(where, text);
  const refusal = readWorkflow(where, text);

  if (typeof refusal === 'string') problems.push(refusal);
  else problems.push(...canaryTreeProblems(where, refusal), ...actionRefProblems(where, refusal));
  const code = codeOf(text);
  const keys = blank(code);

  const events = eventsOf(code);

  if (events?.slice().sort().join() !== 'schedule,workflow_dispatch') {
    problems.push(
      `${where}: "on:" must be exactly schedule and workflow_dispatch (found ${events?.join(', ') || 'no event block'}) — a pull request or a push would run the unreviewed version with its trigger`,
    );
  }

  if (!/^permissions:\s*\{\}\s*$/m.test(keys))
    problems.push(`${where}: the workflow's "permissions:" must be "{}" — only the job reads the contents`);
  const grants = grantsOf(keys);
  const extra = grants.filter((grant) => grant !== 'contents: read');

  if (extra.length > 0)
    problems.push(`${where}: a job asks for more than "contents: read" (${extra.join(', ')}) — the checkout is all it needs`);
  if (!grants.includes('contents: read'))
    problems.push(
      `${where}: the job must say "permissions: contents: read" — the checkout needs it, and the workflow's own permissions are empty`,
    );

  for (const [, action] of keys.matchAll(/["']?\buses["']?\s*:\s*["']?([^\s"']+)/g)) {
    if (!/@[0-9a-f]{40}$/.test(action!))
      problems.push(`${where}: "${action}" is not pinned to a commit — every action is pinned by its full SHA`);
    if (!/^(?:actions\/(?:checkout|setup-node)|pnpm\/action-setup)@/.test(action!)) {
      problems.push(
        `${where}: "${action}" — only actions/checkout, actions/setup-node and pnpm/action-setup; no action may save a cache here`,
      );
    }
  }

  for (const chunk of keys.split(/^(?=\s*- )/m)) {
    if (
      /^\s*(?:- )?["']?uses["']?\s*:\s*actions\/checkout@/m.test(chunk) &&
      !/^\s*persist-credentials:\s*false\s*$/m.test(chunk)
    ) {
      problems.push(
        `${where}: an actions/checkout step without "persist-credentials: false" — the token would stay in the checkout`,
      );
    }

    if (/^\s*(?:- )?["']?uses["']?\s*:\s*actions\/setup-node@/m.test(chunk)) {
      const withBlock = /^(\s*)with:\s*\n((?:\1\s+\S.*(?:\n|$))*)/m.exec(chunk)?.[2] ?? '';

      if (!/^\s*package-manager-cache:\s*false\s*$/m.test(withBlock) || /^\s*cache:/m.test(withBlock)) {
        problems.push(
          `${where}: an actions/setup-node step needs "package-manager-cache: false" and no "cache:" — the run must not touch a cache`,
        );
      }
    }
  }

  if (/\bsecrets\b|\bgithub\s*(?:\.\s*token\b|\[\s*['"]token)|GITHUB_TOKEN/.test(code))
    problems.push(`${where}: a secret or the token — the canary must hold none`);
  for (const script of runScripts(code)) {
    if (script.includes('${{'))
      problems.push(`${where}: an expression inside a run script ("${script.trim().split('\n')[0]}") — pass it through env:`);
  }

  // The workflow may read pnpm-workspace.yaml (the age gate) but not change it: a deleted setting would be an override with no flag in it.
  for (const script of runScripts(code)) {
    for (const line of joined(script)
      .split('\n')
      .filter((candidate) => candidate.includes('pnpm-workspace'))) {
      if (
        />\s*\S*pnpm-workspace|\bsed\b[^|;&]*\s(?:-[a-zA-Z]*i|--in-place)|\b(?:tee|rm|mv|cp|truncate|ed|install|ln)\s|\b(?:perl|ruby|python3?)\b[^|;&]*\s-[a-zA-Z]*i/.test(
          line,
        )
      ) {
        problems.push(
          `${where}: a run script changes pnpm-workspace.yaml ("${line.trim()}") — the canary may read the repository's settings, never weaken them`,
        );
      }
    }
  }

  // The only value an expression may carry is a step's output (the resolved version); `github`, `env`, `runner` … stay out.
  for (const expression of splitExpressions(code).expressions) {
    if (!/^\$\{\{\s*steps\.[\w-]+\.outputs\.[\w-]+\s*\}\}$/.test(expression))
      problems.push(`${where}: the expression "${expression}" — only \${{ steps.<id>.outputs.<name> }} is allowed`);
  }

  // Any key about a cache (an action's `cache` input too: pnpm/action-setup can restore and save one), except the setup-node switch that turns it off.
  for (const [, key, value] of keys.matchAll(/^\s*(?:- )?["']?([\w-]*cache[\w-]*)["']?\s*:\s*(.*)$/gm)) {
    if (!(key === 'package-manager-cache' && value!.trim() === 'false'))
      problems.push(`${where}: "${key}: ${value!.trim()}" — the canary may not read or write a cache`);
  }

  // The age gate and the trust policy of pnpm-workspace.yaml are why an install of an unreviewed version is safe at all.
  if (
    /(?:minimum-?release-?age|trust-?policy)\w*\s*[:=]|--config\.|--(?:minimum|trust)|(?:npm|pnpm)_config_|\bconfig\s+set\b/i.test(
      code,
    )
  ) {
    problems.push(
      `${where}: an override of the release-age gate, the trust policy or another pnpm setting — the install keeps the repository's settings`,
    );
  }

  return [...new Set(problems)];
}

/**
 * The shape of `codeql.yml` without comments and blank lines, the pinned SHAs as `<sha>`. The job may write code-scanning results,
 * so it is compared line by line instead of read for what is wrong with it: an input, an `env:`, a `defaults:`, another runner,
 * a second document or any spelling of YAML a pattern does not see all fail here. A change of the workflow is a change of this.
 */
const CODEQL_SHAPE = [
  'name: CodeQL',
  'on:',
  '  push:',
  '    branches: [main]',
  '  pull_request:',
  '  schedule:',
  "    - cron: '23 4 * * 2'",
  'permissions: {}',
  'concurrency:',
  '  group: codeql-${{ github.ref }}',
  "  cancel-in-progress: ${{ github.event_name == 'pull_request' }}",
  'jobs:',
  '  analyze:',
  '    name: codeql (${{ matrix.language }})',
  '    runs-on: ubuntu-latest',
  '    timeout-minutes: 45',
  '    permissions:',
  '      contents: read',
  '      security-events: write',
  '    strategy:',
  '      fail-fast: false',
  '      matrix:',
  '        language: [javascript-typescript, actions]',
  '    steps:',
  '      - uses: actions/checkout@<sha>',
  '        with:',
  '          persist-credentials: false',
  '      - uses: github/codeql-action/init@<sha>',
  '        with:',
  '          languages: ${{ matrix.language }}',
  '          build-mode: none',
  '          config-file: ./.github/codeql/codeql-config.yml',
  '      - uses: github/codeql-action/analyze@<sha>',
  '        with:',
  '          category: /language:${{ matrix.language }}',
];

/**
 * The lines of a YAML file as YAML reads them: one leading BOM dropped, a comment only after a space or tab (JavaScript's `\s`
 * would also take a no-break space, which YAML keeps in the value), no trailing blanks, no blank lines.
 */
function yamlLines(text: string): string[] {
  return text
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/)
    .map((line) => line.replace(/(^|[ \t])#.*$/, '$1').replace(/[ \t\r]+$/, ''))
    .filter((line) => !/^[ \t\r]*$/.test(line));
}

/** The text of a workflow as {@link CODEQL_SHAPE} lists it: no comments, no blank lines, no trailing blanks, the SHAs as `<sha>`. */
function shapeOf(code: string): string[] {
  return yamlLines(code).map(maskShas);
}

/** A full SHA as `@<sha>`. A literal `@<sha>` in the file is a movable ref name: it must not read as a pinned SHA, so it stays unequal to the shape. */
function maskShas(line: string): string {
  return line.replaceAll('@<sha>', '@<sha, literal>').replace(/@[0-9a-f]{40}\b/g, '@<sha>');
}

/** A workflow's text as YAML reads it: one leading BOM dropped, every CRLF a line feed. What stays (a lone CR, a later BOM) is for the checks to refuse. */
export function yamlText(text: string): string {
  return text.replace(/^\uFEFF/, '').replaceAll('\r\n', '\n');
}

/**
 * Refuses a file with a character outside tab, line feed and printable ASCII (after {@link yamlText}). YAML reads U+0085, U+2028,
 * U+2029 and a lone carriage return as line breaks, so text a comment strip drops could start a line for the parser. For the
 * workflows compared against a shape or read line by line (`codeql.yml` and its config, `scorecard.yml`).
 */
function nonAsciiProblems(where: string, text: string): string[] {
  const line = text.split('\n').findIndex((each) => /[^\x20-\x7e\t]/.test(each));

  return line === -1
    ? []
    : [
        `${where}:${line + 1}: a character outside printable ASCII or a carriage return without a line feed — YAML reads some of them (U+0085, U+2028, U+2029, a lone CR) as a line break, so a comment could hide a line`,
      ];
}

/**
 * Refuses a character that the comment strips read differently from YAML or bash. JavaScript's `.` stops at a line feed, a carriage
 * return, U+2028 and U+2029 but not at U+0085, which YAML reads as a line break; a no-break or other Unicode space (and a vertical
 * tab, a form feed) is no space to YAML or bash, and a lone carriage return or a byte order mark after the start is read in ways
 * the checks do not follow. Text behind one of them could be a step or a command the checks never read. These workflows may keep
 * other non-ASCII text in their comments.
 */
function lineBreakProblems(where: string, text: string): string[] {
  return /[\u0085\u2028\u2029\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000\v\f\r\uFEFF]/.test(text)
    ? [
        `${where}: a character that is no plain line break or space for YAML and bash (U+0085, U+2028, U+2029, a carriage return without a line feed, a no-break or other Unicode space, a form feed, a vertical tab, a byte order mark after the start of the file) — a comment could hide a line`,
      ]
    : [];
}

/** The one block scalar header of a script: `run: |`, a `-` or `+` allowed, a `- ` before an item key. */
const PLAIN_BLOCK_HEADER = /^( *)(- )?run: \|[+-]?[ \t]*$/;

/** The one block scalar header of a text: `options: >-` (the options of a service container). */
const TEXT_BLOCK_HEADER = /^( *)options: >-[ \t]*$/;

/**
 * A line that may open a block scalar in any form: it ends in `|` or `>` (an indentation or chomping indicator allowed) behind a space,
 * with or without a trailing `# comment`. The line need not be a key: a tag, an anchor, a quoted key or an item without a key ends so too.
 */
const ANY_BLOCK_HEADER = /[ \t][|>][+\-\d]*[ \t]*(?:#.*)?$/;

/** The column of the key of a `run: |` header (what a body line must be indented deeper than), or `undefined` for any other line. */
function blockHeaderColumn(line: string): number | undefined {
  const header = PLAIN_BLOCK_HEADER.exec(line);

  return header ? header[1]!.length + (header[2] ? 2 : 0) : undefined;
}

/** A workflow without its comments (a `#` after a space or tab or at the start of a line): what the checks read for the commands it runs. */
function codeOf(text: string): string {
  return text.replace(/(^|[ \t])#.*$/gm, '$1');
}

/**
 * A text as the key rules read it: the body of every block scalar emptied, so a line a script or an `options:` holds is no key of the
 * workflow (a `needs:`, an `env:`, a `permissions:` line of a heredoc). The scripts themselves are read from the text with its bodies.
 */
export function blank(text: string): string {
  const lines = text.split('\n');
  let block: number | undefined;

  for (const [index, line] of lines.entries()) {
    if (block !== undefined && line.length - line.trimStart().length > block) {
      lines[index] = '';
      continue;
    }

    if (line.trim() === '') continue;
    const header = /^( *)(- )?[\w-]+: [|>][+-]?[ \t]*$/.exec(line);

    block = header ? header[1]!.length + (header[2] ? 2 : 0) : undefined;
  }

  return lines.join('\n');
}

/**
 * A leaf: the value of a `key: value` line as the file has it (quotes stay, a comment is gone), a block scalar's body (`block`),
 * a port item such as `8080:80` under `ports`, or `''` for a `key:` with nothing below it. `line` is 1-based.
 */
export interface YamlScalar {
  readonly kind: 'scalar';
  readonly raw: string;
  readonly block: boolean;
  readonly line: number;
}

export interface YamlMap {
  readonly kind: 'map';
  readonly entries: ReadonlyMap<string, YamlNode>;
  readonly line: number;
}

export interface YamlList {
  readonly kind: 'list';
  readonly items: readonly YamlNode[];
  readonly line: number;
}

export type YamlNode = YamlScalar | YamlMap | YamlList;

/** What the reader refuses: the 1-based line and why. */
class WorkflowRefusal extends Error {
  readonly line: number;
  readonly reason: string;

  constructor(line: number, reason: string) {
    super(reason);
    this.line = line;
    this.reason = reason;
  }
}

const KEY_LINE = /^([\w-]+):(?: (\S.*))?$/;
const PORT_ITEM = /^(?:\d{1,3}(?:\.\d{1,3}){3}:)?\d+(?::\d+)?$/;
const FLOW_LIST = /^\[[\w.-]+(?:, [\w.-]+)*\]$/;
const SINGLE_QUOTED = /^'(?:[^']|'')*'$/;

const indentOf = (line: string): number => line.length - line.replace(/^ +/, '').length;
/** A line's text without its indent and trailing spaces: ASCII spaces only, so a no-break space stays and fails the reader. */
const textOf = (line: string): string => {
  let end = line.length;

  while (end > 0 && line[end - 1] === ' ') end--;

  return line.slice(indentOf(line), Math.max(end, indentOf(line)));
};
const isItem = (text: string): boolean => text === '-' || text.startsWith('- ');

/**
 * A workflow as a tree, read exactly as far as the subset the rules allow: a map of `key: value` lines (one space after the colon,
 * plain keys) nested by indentation, lists of `- key: value` items (and of ports such as `- 8080:80`), and the block scalars
 * `run: |` and `options: >-`. Everything else is refused with its line: a tab, a duplicate key (in any case), a line deeper than the
 * `key: value` before it, a line between two levels, a quoted key, an anchor, a tag, a flow mapping other than `{}`, a
 * double-quoted value, a document marker. So a rule never reads a workflow differently from the YAML parser that runs it. A blank
 * or comment line ({@link codeOf}) ends no map or list; a comment line less deep than a block scalar's body ends the block, as in YAML. A line of nothing but spaces before the first line of a block scalar may not be deeper than that line (YAML refuses the file). The text of a tree that reads is also held to {@link textProblems}
 * (line breaks and spaces YAML reads differently, a `#` that may not be a comment), `allowOptionsScalar` (true for `ci.yml` only) also allows the `options: >-` block scalars of its service containers. The caller passes
 * the text through {@link yamlText} first.
 *
 * @returns the root map, or the refusal as a problem
 */
export function readWorkflow(where: string, text: string, allowOptionsScalar = false): YamlMap | string {
  const lines = codeOf(text).split('\n');
  const original = text.split('\n');
  let next = 0;

  function refuse(index: number, reason: string): never {
    throw new WorkflowRefusal(index + 1, reason);
  }

  /** The next line with content: its index, its column, and its text without the indent and the trailing spaces. */
  function peek(): { index: number; column: number; text: string } | undefined {
    let index = next;

    while (index < lines.length && /^ *$/.test(lines[index]!)) index++;
    if (index >= lines.length) return undefined;
    const line = lines[index]!;

    if (line.includes('\t')) refuse(index, 'a tab (indent with spaces)');

    return { index, column: indentOf(line), text: textOf(line) };
  }

  function scalar(key: string, value: string, column: number, index: number): YamlScalar {
    if ((key === 'run' && ['|', '|-', '|+'].includes(value)) || (key === 'options' && value === '>-')) {
      const body: string[] = [];
      let indent: number | undefined;
      let at = index + 1;
      /** The widest line of nothing but spaces before the first line of content, and where it is: YAML refuses a body less deep than it. */
      let widest = { width: 0, at: 0 };

      for (; at < lines.length; at++) {
        const line = lines[at]!;

        if (/^ *$/.test(line)) {
          // A comment line (blank once the comments are gone) less deep than the body ends the block, as in YAML.
          const depth = indentOf(original[at]!);

          if (!/^ *$/.test(original[at]!) && (indent === undefined ? depth <= column : depth < indent)) break;
          if (indent === undefined && /^ *$/.test(original[at]!) && original[at]!.length > widest.width)
            widest = { width: original[at]!.length, at };
          body.push('');
          continue;
        }

        const depth = indentOf(line);

        if (depth <= column) break;
        if (indent === undefined && widest.width > depth)
          refuse(widest.at, 'a line of spaces before the first line of a block scalar that is deeper than that first line');
        indent ??= depth;

        if (depth < indent) refuse(at, 'a block scalar line less indented than its first line');
        body.push(line.slice(indent));
      }

      if (indent === undefined) refuse(index, 'an empty block scalar');
      next = at;

      return { kind: 'scalar', raw: body.join('\n').replace(/\n+$/, ''), block: true, line: index + 1 };
    }

    if (/^[|>"&*!%@`{[\]},#?']/.test(value) || isItem(value)) {
      if (value !== '{}' && !FLOW_LIST.test(value) && !SINGLE_QUOTED.test(value))
        refuse(
          index,
          `the value ${value} (a block scalar other than "run: |" or "options: >-", a double-quoted value, an anchor, an alias, a tag, a flow mapping or a flow list of more than plain words, an unclosed quote)`,
        );
    } else if (/: |:$/.test(value)) {
      refuse(index, `the plain value ${value} holds a colon that ends a key`);
    }

    return { kind: 'scalar', raw: value, block: false, line: index + 1 };
  }

  function entry(entries: Map<string, YamlNode>, column: number, index: number, rest: string): void {
    const found = KEY_LINE.exec(rest);

    if (!found)
      refuse(
        index,
        `the line "${rest}" is no "key: value" (a plain key, one space after the colon) nor a port item under a list`,
      );
    const key = found[1]!;
    const known = [...entries.keys()].find((each) => each.toLowerCase() === key.toLowerCase());

    if (known !== undefined)
      refuse(index, `a duplicate key "${key}"${known === key ? '' : ` (the key "${known}" is there already)`}`);
    next = index + 1;

    if (found[2] === undefined) {
      const below = peek();

      if (below && below.column > column) entries.set(key, isItem(below.text) ? list(below.column, key) : mapAt(below.column));
      else if (below && below.column === column && isItem(below.text)) entries.set(key, list(column, key));
      else entries.set(key, { kind: 'scalar', raw: '', block: false, line: index + 1 });

      return;
    }

    entries.set(key, scalar(key, found[2].trimEnd(), column, index));
    const below = peek();

    if (below && below.column > column) refuse(below.index, 'a line deeper than the "key: value" before it');
  }

  function mapAt(column: number, entries: Map<string, YamlNode> = new Map(), line?: number): YamlMap {
    const first = line ?? peek()!.index + 1;

    for (;;) {
      const row = peek();

      if (!row || row.column < column) break;
      if (row.column > column) refuse(row.index, 'a line indented between two levels');
      if (isItem(row.text)) refuse(row.index, 'a list item where a key belongs');
      entry(entries, column, row.index, row.text);
    }

    return { kind: 'map', entries, line: first };
  }

  function list(column: number, key: string): YamlList {
    const items: YamlNode[] = [];
    const first = peek()!.index + 1;

    for (;;) {
      const row = peek();

      if (!row || row.column < column) break;
      if (row.column > column) refuse(row.index, 'a line indented between two levels');
      if (!isItem(row.text)) break;
      if (row.text === '-') refuse(row.index, 'a list item with nothing after the dash');
      const rest = row.text.slice(2);

      if (rest.startsWith(' ')) refuse(row.index, 'more than one space after the dash of a list item');
      next = row.index + 1;

      if (key === 'ports') {
        if (!PORT_ITEM.test(rest)) refuse(row.index, `the item "${rest}" under ports is no port such as 8080:80`);

        items.push({ kind: 'scalar', raw: rest, block: false, line: row.index + 1 });
        const below = peek();

        if (below && below.column > column) refuse(below.index, 'a line deeper than the list item before it');
        continue;
      }

      if (!KEY_LINE.test(rest)) refuse(row.index, `a list item "${rest}" that is neither "key: value" nor a port`);
      const entries = new Map<string, YamlNode>();

      entry(entries, column + 2, row.index, rest);
      items.push(mapAt(column + 2, entries, row.index + 1));
    }

    return { kind: 'list', items, line: first };
  }

  try {
    const first = peek();

    if (!first) refuse(0, 'a file with no key');
    if (first.column !== 0) refuse(first.index, 'the file does not start in column 0');
    if (isItem(first.text)) refuse(first.index, 'a list at the root (a workflow is a map)');

    const tree = mapAt(0);

    return textProblems(where, text, allowOptionsScalar)[0] ?? tree;
  } catch (error) {
    if (!(error instanceof WorkflowRefusal)) throw error;

    return `${where}:${error.line}: ${error.reason} — the checks read a workflow as a small subset of YAML (one "key: value" per line, nested by indentation) and refuse what lies outside it`;
  }
}

/** The entries of a map node, or `undefined` for a scalar, a list or nothing. */
export function mapOf(node: YamlNode | undefined): ReadonlyMap<string, YamlNode> | undefined {
  return node?.kind === 'map' ? node.entries : undefined;
}

/** The text of a one-line value, or `undefined` for a block scalar, a map, a list or nothing. */
export function valueOf(node: YamlNode | undefined): string | undefined {
  return node?.kind === 'scalar' && !node.block ? node.raw : undefined;
}

/** The items of a list node, or `undefined` for anything else. */
export function listOf(node: YamlNode | undefined): readonly YamlNode[] | undefined {
  return node?.kind === 'list' ? node.items : undefined;
}

/** The trimmed, non-empty lines of the step's own `run`, or `undefined` when it has none. */
export function scriptOf(step: YamlMap): string[] | undefined {
  const run = step.entries.get('run');

  if (run?.kind !== 'scalar') return undefined;

  return run.raw
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '');
}

/** The keys of `map` against an allow-list (`allowed`) and the keys that must be there (`required`, all of them by default). */
export function keyProblems(
  where: string,
  what: string,
  map: YamlMap,
  allowed: readonly string[],
  why: string,
  required: readonly string[] = allowed,
): string[] {
  return [
    ...[...map.entries.keys()]
      .filter((key) => !allowed.includes(key))
      .map((key) => `${where}: ${what} has "${key}" — only ${allowed.join(', ')}: ${why}`),
    ...required.filter((key) => !map.entries.has(key)).map((key) => `${where}: ${what} lacks "${key}" — ${why}`),
  ];
}

/** The values `wanted` names, as written (`raw`): a key that is not there is left to {@link keyProblems}. */
export function valueProblems(
  where: string,
  what: string,
  map: YamlMap,
  wanted: Readonly<Record<string, string>>,
  why: string,
): string[] {
  return Object.entries(wanted).flatMap(([key, value]) => {
    const node = map.entries.get(key);

    return node === undefined || (node.kind === 'scalar' && node.raw === value)
      ? []
      : [
          `${where}: ${what} sets ${key} to ${node.kind === 'scalar' ? `"${node.raw}"` : `a ${node.kind}`}, not "${value}": ${why}`,
        ];
  });
}

/** The keys of `map` exactly those of `wanted`, each with its value as written (`raw`). */
export function exactProblems(
  where: string,
  what: string,
  map: YamlMap,
  wanted: Readonly<Record<string, string>>,
  why: string,
): string[] {
  return [...keyProblems(where, what, map, Object.keys(wanted), why), ...valueProblems(where, what, map, wanted, why)];
}

/** A quote or a `[` a line opens and does not close. */
function opensUnclosed(line: string): boolean {
  let quote: string | undefined;
  let depth = 0;

  for (let index = 0; index < line.length; index++) {
    const char = line[index]!;

    if (quote === '"' && char === '\\') index++;
    else if (quote !== undefined) {
      if (char === quote) quote = undefined;
    } else if (char === '"' || char === "'") quote = char;
    else if (char === '[') depth++;
    else if (char === ']') depth--;
  }

  return quote !== undefined || depth > 0;
}

/**
 * Refuses a `#` the comment strip `(^|[ \t])#.*$` could read differently from YAML or bash, and any spelling of YAML the checks
 * do not follow: the rules read the text line by line, so a line that continues another, a key of another form or a script in a form
 * `runScripts` does not find would hide text from them. Outside a block scalar every line is a comment, blank or `key: value` (one
 * key per line, an item may lead with `- `), or a port item such as `- 8080:80` directly under `ports:` or another port item. A
 * value starts no anchor, tag or double quote (its escapes spell text the checks do not read), holds a `{` only as `{}` or inside
 * `${{ … }}`, opens no quote or `[` it does not close, and starts a `[` only for a list of plain words. An inline comment follows
 * a plain `key: value` only. A block scalar takes no `#` after a space; a comment sits above its step as a YAML comment. The only
 * block scalar headers are `run: |` (with `-` or `+` allowed), only as the run key of a step (`- run: |` at the item, `run: |`
 * under it), and, in `ci.yml` only, `options: >-`; any other key or form is refused.
 */
function commentProblems(where: string, text: string, options: boolean): string[] {
  const lines = text.split('\n');
  let block: number | undefined;
  let ports = false;
  /**
   * `undefined` before the first item of a `steps:` list, then the column of its `- `; back to `undefined` at a line indented
   * less than 4, or at 4 without `- `, where the list ends.
   */
  let items: number | undefined;
  let listing = false;

  for (const [index, line] of lines.entries()) {
    const at = `${where}:${index + 1}`;

    if (block !== undefined && line.length - line.trimStart().length > block) {
      if (/[ \t]#/.test(line))
        return [
          `${at}: a "#" after a space inside a block scalar — a script or text reads it as content, the checks would drop it; put the comment above the step as a YAML comment`,
        ];
      continue;
    }

    if (line.trim() === '' || line.trim().startsWith('#')) continue;

    const deep = line.length - line.trimStart().length;

    if (deep < 4 || (deep === 4 && !line.trimStart().startsWith('- '))) {
      items = undefined;
      listing = false;
    }

    if (/^ {4}steps:\s*$/.test(line)) listing = true;
    else if (listing && line.trimStart().startsWith('- ')) {
      items = line.length - line.trimStart().length;
      listing = false;
    }

    const script = PLAIN_BLOCK_HEADER.exec(line);
    const stepKey = script !== null && script[1]!.length === (script[2] ? items : items === undefined ? undefined : items + 2);

    if (script !== null && !stepKey)
      return [
        `${at}: a "run: |" that is no key of a step — "run: |" only as the run key of a step ("- run: |" at the item, or "run: |" under it), never under "with:", "env:" or "matrix:"`,
      ];
    block = blockHeaderColumn(line) ?? (options ? TEXT_BLOCK_HEADER.exec(line)?.[1]!.length : undefined);
    if (block !== undefined) continue;
    if (ANY_BLOCK_HEADER.test(line))
      return [
        `${at}: a block scalar header other than "run: |" (with "-" or "+"), or "options: >-" in ci.yml — the checks could not find the script or read the key it holds`,
      ];

    const comment = /(^|[ \t])#/.exec(line);
    const code = comment ? line.slice(0, comment.index) : line;
    const value = /^ *(?:- )?[\w-]+:(?: (.*))?$/.exec(code);
    const port = /^ *- [\d.:]+$/.test(code);

    if (!value && !(port && ports))
      return [
        `${at}: a line that is no "key: value", no comment and no port item like "- 8080:80" under "ports:" — a line that continues another, an explicit or quoted key, a document marker or a flow collection could hide text from the checks`,
      ];
    ports = port || /^ *ports:$/.test(code);
    const rest = value?.[1]?.trim() ?? '';

    if (/^[&!]/.test(rest)) return [`${at}: an anchor or a tag at the start of a value — the checks read plain text`];
    if (rest.startsWith('"'))
      return [
        `${at}: a double-quoted value — its escapes (\\x3e, \\u…) can spell text the checks do not read; use a plain or single-quoted value`,
      ];
    if (rest.startsWith('[') && !/^\[[\w.-]+(?:, [\w.-]+)*\]$/.test(rest))
      return [`${at}: a "[" value that is no list of plain words — a flow sequence could hold a key the checks do not read`];
    if (splitExpressions(rest).rest.replaceAll('{}', '').includes('{'))
      return [`${at}: a "{" in a value outside "\${{ … }}" and "{}" — a flow mapping could hold a key the checks do not read`];
    if (comment && !/^ *(?:- )?[\w-]+: [\w./@:-]+[ \t]*$/.test(code))
      return [
        `${at}: a "#" after more than a plain "key: value" — the checks cannot tell a comment from text of a string, a command or a flow collection`,
      ];
    if (opensUnclosed(code)) return [`${at}: a quote or "[" that the line does not close — the checks read one line at a time`];
  }

  return [];
}

/** The refusals the five workflows read with a comment strip (release, ci, pr-label, kysely-canary, api-label) get: odd line breaks and spaces, and a `#` that may not be a comment. */
function textProblems(where: string, text: string, options = false): string[] {
  return [...lineBreakProblems(where, text), ...commentProblems(where, text, options)];
}

const CODEQL_CONFIG = './.github/codeql/codeql-config.yml';

/**
 * The problems of the CodeQL config: its top-level keys are listed, `queries:` is the one suite, and no spelling of YAML that
 * could hide a remote query or pack (flow collections, quoted or explicit keys, anchors, aliases, tags, block scalars) is read.
 * `paths-ignore:` and `query-filters:` stay free for what they hold.
 */
function configProblems(lines: string[]): string[] {
  const where = 'codeql-config.yml';
  const problems: string[] = [];
  const keys = ['name', 'queries', 'paths-ignore', 'query-filters'];

  for (const line of lines.filter((candidate) => !/^[ \t]/.test(candidate))) {
    const key = /^([\w-]+):/.exec(line)?.[1];

    if (key === undefined || !keys.includes(key))
      problems.push(
        `${where}: top-level "${key ?? line}:" — only ${keys.join(', ')}; "packs:" and "paths:" would add what the suite and the ignore list do not show`,
      );
  }

  if (lines.filter((line) => line.startsWith('queries:')).length > 1)
    problems.push(`${where}: "queries:" twice — one list, so no reader takes the other one`);
  const start = lines.findIndex((line) => /^queries:[ \t]*$/.test(line));
  const rest = start < 0 ? [] : lines.slice(start + 1);
  const end = rest.findIndex((line) => !/^[ \t]/.test(line));
  const entries = end < 0 ? rest : rest.slice(0, end);

  if (start < 0 || entries.length !== 1 || !/^[ \t]+-[ \t]+uses:[ \t]*security-extended$/.test(entries[0]!)) {
    problems.push(
      `${where}: "queries:" must be exactly one entry, "- uses: security-extended" — nothing other than security-extended (found ${entries.map((entry) => entry.trim()).join(' | ') || 'none'})`,
    );
  }

  const plain = lines.map((line) => line.replace(/"[^"]*"|'[^']*'/g, '""'));

  if (lines.some((line) => /^[ \t]*(?:-[ \t]+)*["'][^"']*["'][ \t]*:/.test(line)))
    problems.push(`${where}: a quoted key — keys are plain`);
  if (plain.some((line) => /[{}[\]]/.test(line)))
    problems.push(`${where}: a flow collection ("{…}" or "[…]") — write the block form`);
  if (plain.some((line) => /^[ \t]*(?:-[ \t]+)*\?([ \t]|$)/.test(line))) problems.push(`${where}: an explicit key ("? …")`);
  if (plain.some((line) => /(?:^|[ \t:-])[&*!][^\s]/.test(line)))
    problems.push(`${where}: an anchor, an alias or a tag ("&x", "*x", "!x")`);
  if (plain.some((line) => /(?::|-)[ \t]*[|>][+-]?\d?$/.test(line))) problems.push(`${where}: a block scalar ("|" or ">")`);

  return problems;
}

/**
 * The CodeQL workflow: its job may write code-scanning results, so nothing of the repository runs in it — no `run:` step, no
 * install, no autobuild — and it never runs on `pull_request_target`.
 */
export function checkCodeqlWorkflow(repository: string): string[] {
  const where = 'codeql.yml';
  const file = join(repository, '.github/workflows/codeql.yml');

  const source = readRegularFile(file);

  if (source === null) return [`${where}: .github/workflows/codeql.yml is missing`];
  // A directory or other non-file here is reported by checkWorkflowFiles; reading it would throw.
  if (source === undefined) return [];
  const text = yamlText(source);
  const problems: string[] = nonAsciiProblems(where, text);
  const code = yamlLines(text).join('\n');

  const events = eventsOf(code);

  if (events?.slice().sort().join() !== 'pull_request,push,schedule') {
    problems.push(
      `${where}: "on:" must be exactly pull_request, push and schedule (found ${events?.join(', ') || 'no event block'}) — never pull_request_target, which would hand a fork's pull request the write token`,
    );
  }

  if (!/^permissions:\s*\{\}\s*$/m.test(code))
    problems.push(`${where}: the workflow's "permissions:" must be "{}" — only the job holds grants`);
  const grants = grantsOf(code);
  const extra = grants.filter((grant) => grant !== 'contents: read' && grant !== 'security-events: write');

  if (extra.length > 0)
    problems.push(
      `${where}: a job asks for more than "contents: read" and "security-events: write" (${extra.join(', ')}) — reading the checkout and uploading the results is all it does`,
    );
  for (const wanted of ['contents: read', 'security-events: write']) {
    if (!grants.includes(wanted)) problems.push(`${where}: the job must say "permissions: ${wanted}"`);
  }

  const codeqlShas = new Set<string>();

  for (const [, action] of code.matchAll(/["']?\buses["']?\s*:\s*["']?([^\s"']+)/g)) {
    if (!/@[0-9a-f]{40}$/.test(action!))
      problems.push(`${where}: "${action}" is not pinned to a commit — every action is pinned by its full SHA`);
    if (!/^(?:actions\/checkout|github\/codeql-action\/(?:init|analyze))@/.test(action!)) {
      problems.push(
        `${where}: "${action}" — only actions/checkout and github/codeql-action/init and analyze; no autobuild, nothing that runs the repository`,
      );
    }

    if (action!.startsWith('github/codeql-action/')) codeqlShas.add(action!.slice(action!.indexOf('@') + 1));
  }

  if (codeqlShas.size > 1)
    problems.push(
      `${where}: init and analyze must use the same commit of github/codeql-action (found ${[...codeqlShas].join(', ')})`,
    );
  // Every input of a step is listed: `tools`, `packs`, `queries` or `config` would run or load code the pin and the config file do not cover.
  const allowedInputs: Record<string, readonly string[]> = {
    'actions/checkout': ['persist-credentials'],
    'github/codeql-action/init': ['languages', 'build-mode', 'config-file'],
    'github/codeql-action/analyze': ['category'],
  };

  for (const chunk of code.split(/^(?=\s*- )/m)) {
    const action = /^\s*(?:- )?["']?uses["']?\s*:\s*["']?([^\s"'@]+)/m.exec(chunk)?.[1];

    if (action === undefined) continue;
    if (action === 'actions/checkout' && !/^\s*persist-credentials:\s*false\s*$/m.test(chunk)) {
      problems.push(
        `${where}: an actions/checkout step without "persist-credentials: false" — the token would stay in the checkout`,
      );
    }

    const lines = chunk.split('\n').filter((line) => line.trim() !== '');
    const stepIndent = lines[0]!.length - lines[0]!.trimStart().length + 2;
    let inWith = false;

    for (const line of lines) {
      const indent = line.length - line.trimStart().length;
      const key = /^\s*(?:- )?["']?([\w-]+)["']?\s*:(.*)$/.exec(line);

      if (!key) continue;
      const own = line.trimStart().startsWith('- ') ? indent + 2 : indent;

      if (own === stepIndent) {
        inWith = key[1] === 'with';
        if (inWith && key[2]!.trim() !== '')
          problems.push(`${where}: "with:" of ${action} must be a block — its inputs are checked one by one`);
        else if (!['uses', 'with', 'name', 'id'].includes(key[1]!))
          problems.push(`${where}: "${key[1]}:" on a step of ${action} — only uses, with, name and id`);
      } else if (inWith && own > stepIndent && !(allowedInputs[action] ?? []).includes(key[1]!)) {
        problems.push(
          `${where}: the input "${key[1]}" of ${action} — only ${(allowedInputs[action] ?? []).join(', ') || 'no input'}; a bundle, a pack or a query list would run code the pins and the config file do not cover`,
        );
      }
    }
  }

  if (/^\s*(?:container|services)\s*:/m.test(code))
    problems.push(`${where}: "container:" or "services:" — the job runs on the runner itself, in no image nobody pinned`);
  if (/(?:^|[\s:{[,-])[&*][\w-]+/m.test(splitExpressions(code).rest.replace(/'[^'\n]*'|"[^"\n]*"/g, ''))) {
    problems.push(`${where}: a YAML anchor or alias — it could hide a step or an input from this check`);
  }

  if (runScripts(code).length > 0 || /(?:^|[{,\s])["']?run["']?\s*:/m.test(code))
    problems.push(`${where}: a "run:" step — in the job that may write code-scanning results nothing of the repository runs`);
  if (/\bsecrets\b|\bgithub\s*(?:\.\s*token\b|\[\s*['"]token)|GITHUB_TOKEN/.test(code))
    problems.push(`${where}: a secret or the token — the job must hold none beyond its own grants`);
  const buildModes = [...code.matchAll(/^\s*build-mode\s*:(.*)$/gm)].map((match) => match[1]!.trim());

  if (buildModes.length === 0 || buildModes.some((mode) => mode !== 'none'))
    problems.push(`${where}: every "build-mode:" must be "none" — the analysis reads the source and builds nothing`);
  if (!new RegExp(`^\\s*config-file:\\s*${RegExp.escape(CODEQL_CONFIG)}\\s*$`, 'm').test(code)) {
    problems.push(`${where}: "config-file: ${CODEQL_CONFIG}" — the scanned paths and the query suite live in the repository`);
  }

  const languages = /^\s*language:\s*\[([^\]]*)\]\s*$/m
    .exec(code)?.[1]
    ?.split(',')
    .map((language) => language.trim())
    .sort()
    .join();

  if (languages !== 'actions,javascript-typescript')
    problems.push(`${where}: the matrix must be exactly javascript-typescript and actions (found ${languages || 'none'})`);

  const shape = shapeOf(text);

  if (shape.length !== CODEQL_SHAPE.length || shape.some((line, index) => line !== CODEQL_SHAPE[index])) {
    const first = shape.findIndex((line, index) => line !== CODEQL_SHAPE[index]);

    problems.push(
      `${where}: differs from the expected shape at "${(shape[first] ?? 'the end of the file').trim()}" — anything the checks above do not name (an env, a default, another runner, a second document, an input) fails here; a deliberate change goes into CODEQL_SHAPE too`,
    );
  }

  const config = join(repository, '.github/codeql/codeql-config.yml');

  const configSource = readRegularFile(config);

  if (configSource === null) problems.push(`${where}: .github/codeql/codeql-config.yml is missing`);
  else if (configSource === undefined) problems.push(`${where}: .github/codeql/codeql-config.yml is not a regular file`);
  else {
    const configText = yamlText(configSource);

    problems.push(...nonAsciiProblems('codeql-config.yml', configText));
    problems.push(...configProblems(yamlLines(configText)));
  }

  return problems;
}

/**
 * The shape of `scorecard.yml` as {@link CODEQL_SHAPE} lists it. The job publishes to the public Scorecard API with an OIDC token
 * and writes code-scanning results, so it is compared line by line: a trigger, a permission, an action, an input, an `env:`, a
 * `defaults:`, a container or any spelling of YAML not listed here fails. A change of the workflow is a change of this.
 */
const SCORECARD_SHAPE = [
  'name: Scorecard',
  'on:',
  '  push:',
  '    branches: [main]',
  '  schedule:',
  "    - cron: '41 5 * * 3'",
  '  branch_protection_rule:',
  '  workflow_dispatch:',
  'permissions: {}',
  'concurrency:',
  '  group: scorecard-${{ github.ref }}',
  '  cancel-in-progress: false',
  'jobs:',
  '  analysis:',
  '    name: scorecard',
  '    runs-on: ubuntu-latest',
  '    timeout-minutes: 15',
  '    permissions:',
  '      actions: read',
  '      contents: read',
  '      id-token: write',
  '      security-events: write',
  '    steps:',
  '      - uses: actions/checkout@<sha>',
  '        with:',
  '          persist-credentials: false',
  '      - uses: ossf/scorecard-action@<sha>',
  '        with:',
  '          results_file: results.sarif',
  '          results_format: sarif',
  '          publish_results: true',
  '      - uses: actions/upload-artifact@<sha>',
  '        with:',
  '          name: scorecard-sarif',
  '          path: results.sarif',
  '          retention-days: 5',
  '      - uses: github/codeql-action/upload-sarif@<sha>',
  '        with:',
  '          sarif_file: results.sarif',
  '          category: scorecard',
];

/**
 * The Scorecard workflow: its job holds `id-token: write` and `security-events: write`, so nothing of the repository runs in it and
 * the whole file is held to {@link SCORECARD_SHAPE}. Never a pull request: a fork's run must not reach the publication.
 */
export function checkScorecardWorkflow(repository: string): string[] {
  const where = 'scorecard.yml';
  const file = join(repository, '.github/workflows/scorecard.yml');

  const source = readRegularFile(file);

  if (source === null) return [`${where}: .github/workflows/scorecard.yml is missing`];
  // A directory or other non-file here is reported by checkWorkflowFiles; reading it would throw.
  if (source === undefined) return [];
  const text = yamlText(source);
  const ascii = nonAsciiProblems(where, text);
  const shape = shapeOf(text);

  if (shape.length === SCORECARD_SHAPE.length && shape.every((line, index) => line === SCORECARD_SHAPE[index])) return ascii;
  const first = shape.findIndex((line, index) => line !== SCORECARD_SHAPE[index]);

  return [
    ...ascii,
    `${where}: differs from the expected shape at "${(shape[first] ?? 'the end of the file').trim()}" — the triggers (never a pull request), the permissions, the actions (each pinned by its full SHA), their inputs, an env, a default or a container are all listed; a deliberate change goes into SCORECARD_SHAPE too`,
  ];
}

/**
 * The API label check: it checks out untrusted code, so it holds no token, installs nothing and runs one script of node-only imports.
 * On a file the reader reads, {@link apiLabelTreeProblems} holds the keys, the three steps and the label variable; the rules on the text
 * are a second layer for the rest, and the only ones for the label variable when the reader refuses the file.
 */
export function checkApiLabelWorkflow(repository: string): string[] {
  const where = 'api-label.yml';
  const file = join(repository, '.github/workflows/api-label.yml');

  const source = readRegularFile(file);

  if (source === null) return [`${where}: .github/workflows/api-label.yml is missing`];
  // A directory or other non-file here is reported by checkWorkflowFiles; reading it would throw.
  if (source === undefined) return [];
  const text = yamlText(source);
  const problems: string[] = textProblems(where, text);
  const refusal = readWorkflow(where, text);

  if (typeof refusal === 'string') problems.push(refusal);
  else problems.push(...apiLabelTreeProblems(where, refusal), ...actionRefProblems(where, refusal));
  const code = codeOf(text);
  const keys = blank(code);

  const events = eventsOf(code);

  if (events?.join() !== 'pull_request') {
    problems.push(
      `${where}: "on:" must be exactly the pull_request event (found ${events?.join(', ') || 'no event block'}) — pull_request_target and every other event would hand a fork's code a token`,
    );
  }

  const types = /^ {4}types:\s*\[([^\]]*)\]\s*$/m
    .exec(keys)?.[1]
    ?.split(',')
    .map((type) => type.trim());

  if (!types || types.slice().sort().join() !== LABEL_EVENT_TYPES.slice().sort().join()) {
    problems.push(
      `${where}: the pull_request types must be [${LABEL_EVENT_TYPES.join(', ')}] — the check has to follow every push and every label change`,
    );
  }

  if (!/^permissions:\s*\{\}\s*$/m.test(keys))
    problems.push(`${where}: the workflow's "permissions:" must be "{}" — only the job reads the contents`);
  // Every job's `permissions:` may grant `contents: read` and nothing else.
  const grants = grantsOf(keys);
  const extra = grants.filter((grant) => grant !== 'contents: read');

  if (extra.length > 0)
    problems.push(`${where}: a job asks for more than "contents: read" (${extra.join(', ')}) — the checkout is all it needs`);
  if (!grants.includes('contents: read'))
    problems.push(
      `${where}: the job must say "permissions: contents: read" — the checkout needs it, and the workflow's own permissions are empty`,
    );

  for (const [, action] of keys.matchAll(/["']?\buses["']?\s*:\s*["']?([^\s"']+)/g)) {
    if (!/@[0-9a-f]{40}$/.test(action!))
      problems.push(`${where}: "${action}" is not pinned to a commit — every action is pinned by its full SHA`);
    if (!/^actions\/(?:checkout|setup-node)@/.test(action!))
      problems.push(
        `${where}: "${action}" — only actions/checkout and actions/setup-node; the check runs on untrusted pull requests`,
      );
  }

  for (const chunk of keys.split(/^(?=\s*- )/m)) {
    if (/^\s*(?:- )?["']?uses["']?\s*:\s*actions\/checkout@/m.test(chunk)) {
      if (!/^\s*persist-credentials:\s*false\s*$/m.test(chunk))
        problems.push(
          `${where}: an actions/checkout step without "persist-credentials: false" — the token would stay in the checkout`,
        );
      if (!/^\s*fetch-depth:\s*0\s*$/m.test(chunk))
        problems.push(`${where}: the checkout needs "fetch-depth: 0" — the script reads the base commit's api.md files`);
    }

    if (/^\s*(?:- )?["']?uses["']?\s*:\s*actions\/setup-node@/m.test(chunk)) {
      const withBlock = /^(\s*)with:\s*\n((?:\1\s+\S.*(?:\n|$))*)/m.exec(chunk)?.[2] ?? '';

      if (!/^\s*package-manager-cache:\s*false\s*$/m.test(withBlock) || /^\s*cache:/m.test(withBlock)) {
        problems.push(
          `${where}: an actions/setup-node step needs "package-manager-cache: false" and no "cache:" — nothing is restored into a run of untrusted code`,
        );
      }
    }
  }

  if (/\bsecrets\b|\bgithub\s*(?:\.\s*token\b|\[\s*['"]token)|GITHUB_TOKEN/.test(code))
    problems.push(`${where}: a secret or the token — the check must hold none`);
  const scripts = runScripts(code);

  for (const script of scripts) {
    const first = script.trim().split('\n')[0];

    if (script.includes('${{'))
      problems.push(
        `${where}: an expression inside a run script ("${first}") — pass it through env:, a label name could inject commands`,
      );
    if (/\b(?:pnpm|npm|npx|yarn|bun|corepack)\b/.test(script))
      problems.push(
        `${where}: a package manager in a run script ("${first}") — nothing of the pull request is installed, an install script would run its code`,
      );
    if (script.trim() !== 'node scripts/api-label.ts')
      problems.push(`${where}: a run script other than "node scripts/api-label.ts" ("${first}")`);
  }

  if (scripts.length !== 1)
    problems.push(`${where}: exactly one run script, "node scripts/api-label.ts" (found ${scripts.length})`);
  if (!/^\s+name:\s*api label\s*$/m.test(keys))
    problems.push(`${where}: the job must be named "api label" — that name is the required status check of the ruleset`);
  // Only when the reader refused the file: this pattern takes the first `LABELS:` line anywhere, a job's env included, so on a file the
  // reader reads the tree compares the env of the step itself and this would hide a wrong value behind a right one elsewhere.
  if (
    typeof refusal === 'string' &&
    !/^\s+LABELS:\s*\$\{\{\s*toJSON\(github\.event\.pull_request\.labels\.\*\.name\)\s*\}\}\s*$/m.test(keys)
  ) {
    problems.push(labelsMessage(where));
  }

  // The merge commit's first parent is the base of the merge commit GitHub built last; `base.sha` may date from another moment than that commit.
  if (/\bbase\.sha\b|\bBASE_SHA\b/.test(code))
    problems.push(
      `${where}: the script compares the merge commit with its first parent — base.sha may date from another moment than the merge commit and would show what merged in between as the pull request's change`,
    );
  // The script runs next to the pull request's own code: what it imports is what it executes.
  for (const script of ['scripts/api-label.ts', 'scripts/api-snapshot.ts']) {
    const path = join(repository, script);

    if (!existsSync(path)) {
      problems.push(`${where}: ${script} is missing`);
      continue;
    }

    const withSnapshot = script === 'scripts/api-label.ts';
    const source = readFileSync(path, 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '');
    const specifiers = [...source.matchAll(/\b(?:from|import|require)\s*\(?\s*(['"`])(.+?)\1/g)].map((match) => match[2]!);

    for (const name of specifiers.filter(
      (specifier) => !specifier.startsWith('node:') && !(withSnapshot && specifier === './api-snapshot.ts'),
    )) {
      problems.push(
        `${where}: ${script} imports "${name}" — it may load only node:*${withSnapshot ? ' and ./api-snapshot.ts' : ''}, the workflow installs nothing`,
      );
    }
  }

  return [...new Set(problems)];
}

/** `.github/release.yml` is what the release rules generate. */
export function checkReleaseConfig(repository: string): string[] {
  return releaseConfigCurrent(repository)
    ? []
    : [`${RELEASE_CONFIG}: missing or out of date — run node scripts/release-rules.ts`];
}

/** 7 · licence and policies. */
export function checkPolicies(repository: string): string[] {
  const problems: string[] = [];
  const read = (file: string) => (existsSync(join(repository, file)) ? readFileSync(join(repository, file), 'utf8') : undefined);
  const license = read('LICENSE');

  if (!license?.startsWith('MIT License') || !/^Copyright \(c\) \d{4}(?:-\d{4})? BespokeCode\b/m.test(license)) {
    problems.push('LICENSE: MIT with "Copyright (c) <year> BespokeCode"');
  }

  const contributing = read('CONTRIBUTING.md');

  if (
    !contributing ||
    !/Developer Certificate of Origin/.test(contributing) ||
    !/Signed-off-by:/.test(contributing) ||
    !/git commit -s\b/.test(contributing)
  ) {
    problems.push('CONTRIBUTING.md: the DCO — "Developer Certificate of Origin", the Signed-off-by line, git commit -s');
  }

  const security = read('SECURITY.md');

  if (!security || !/private\s+vulnerability\s+reporting/i.test(security))
    problems.push('SECURITY.md: reports go through GitHub private vulnerability reporting');
  const readme = read('README.md');

  if (!readme || !/^## Versions and deprecations$/m.test(readme))
    problems.push('README.md: the deprecation policy, "## Versions and deprecations"');

  return problems;
}

function actionlint(repository: string): string | undefined {
  const result = spawnSync('actionlint', [], { cwd: repository, encoding: 'utf8' });

  if (result.error) return undefined;

  return result.status === 0 ? '' : (result.stdout + result.stderr).trim();
}

/**
 * The workflow files `.github/workflows/` may hold, each with the check that reads it. A check reports nothing for a file that is no
 * regular file (a directory, say): {@link checkWorkflowFiles} reports it in the same `check()` run.
 */
export const WORKFLOW_CHECKS: Readonly<Record<string, (repository: string) => string[]>> = {
  'release.yml': checkWorkflow,
  'ci.yml': checkCiWorkflow,
  'pr-label.yml': checkLabelWorkflow,
  'api-label.yml': checkApiLabelWorkflow,
  'kysely-canary.yml': checkCanaryWorkflow,
  'codeql.yml': checkCodeqlWorkflow,
  'scorecard.yml': checkScorecardWorkflow,
};

/**
 * Refuses everything in `.github/workflows/` that is not a regular file named in {@link WORKFLOW_CHECKS}. GitHub runs every `.yml`
 * and `.yaml` file; which other names it skips (the case of the extension, hidden files) is not documented, so any other name is
 * refused, a local `.DS_Store` too. A known name that is a directory or a symlink is refused as well.
 */
export function checkWorkflowFiles(repository: string): string[] {
  const directory = join(repository, '.github', 'workflows');

  if (!existsSync(directory)) return [];

  return readdirSync(directory, { withFileTypes: true })
    .filter((entry) => !Object.hasOwn(WORKFLOW_CHECKS, entry.name) || !entry.isFile())
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .map((entry) =>
      Object.hasOwn(WORKFLOW_CHECKS, entry.name)
        ? `.github/workflows/${entry.name}: not a regular file (a symlink or a directory)`
        : `.github/workflows/${entry.name}: not a workflow check-release knows — GitHub runs every .yml and .yaml file here, and it is not documented which other names it skips (a local .DS_Store counts); a new workflow gets its check in WORKFLOW_CHECKS first, anything else goes out of the folder`,
    );
}

export function check(repository: string = root): string[] {
  const packages = frameworkPackages(repository);

  return [
    ...checkVersion(repository, packages),
    ...checkPackageNames(packages),
    ...checkPublishConfig(packages),
    ...checkChangelogs(repository, packages),
    ...Object.values(WORKFLOW_CHECKS).flatMap((run) => run(repository)),
    ...checkWorkflowFiles(repository),
    ...checkReleaseConfig(repository),
    ...checkTrust(repository),
    ...checkUpgrading(repository, UPGRADING_ANCHORS, packages[0]?.manifest.version, listsHardening(repository, packages)),
    ...checkPolicies(repository),
  ];
}

if (import.meta.main) {
  const problems = check();
  const lint = actionlint(root);

  if (lint) problems.push(`actionlint:\n${lint.replace(/^/gm, '    ')}`);
  const packages = frameworkPackages(root);

  if (problems.length > 0) {
    for (const problem of problems) console.error(`✗ ${problem}`);
    console.error(`\ncheck-release: ${problems.length} problem${problems.length === 1 ? '' : 's'}.`);
    process.exitCode = 1;
  } else {
    const upgrading = Object.values(UPGRADING_ANCHORS).reduce((sum, list) => sum + list.length, 0);
    const guide = Object.keys(UPGRADING_ANCHORS).length === 0 ? 'UPGRADING.md (no entry yet)' : `${upgrading} UPGRADING entries`;

    console.log(
      `check-release: ${packages.length} packages at ${packages[0]?.manifest.version}, their changelogs, release.yml, pr-label.yml, api-label.yml, kysely-canary.yml, codeql.yml, scorecard.yml, .github/release.yml,` +
        ` npm-trust.sh, ${guide} and the policies are in order${lint === undefined ? ' (actionlint not installed — skipped)' : ', actionlint clean'}.`,
    );
  }
}
