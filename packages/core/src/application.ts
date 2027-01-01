import { shownFor } from './shown-errors.ts';
import cluster from 'node:cluster';
import { ConfigError, invalidConfiguration, loadEnv, validateConfig, type ConfigDefinition } from './config/config.ts';
import { EnvironmentConfig } from './config/environment-config.ts';
import { ShutdownConfig } from './config/shutdown-config.ts';
import { Container } from './container.ts';
import { withCode } from './error-codes.ts';
import { coreSolutions } from './core-solutions.ts';
import { Redactor, redactorFor, type RedactionAdditions } from './redact.ts';
import { ErrorSolutions } from './solutions.ts';
import { loadDiscoveredPackages } from './discovery/discover.ts';
import { environment, environmentChecks, resolveEnvironment } from './environment.ts';
import {
  EventDispatcher,
  EventRegistry,
  isQueuedListener,
  ListenerQueue,
  missingListenerQueue,
  type ListenerBinding,
} from './events.ts';
import { EventFake } from './events-fake.ts';
import { Clock, SystemClock } from './clock.ts';
import { ErrorReports } from './error-reports.ts';
import { HealthChecks, type HealthCheckClass } from './health.ts';
import { takeInjectionWarning } from './injection/artifacts.ts';
import { ConsoleLogger, LogContextSources, Logger } from './logger.ts';
import { guardedLog, guardedWarn } from './log-guard.ts';
import type { ModuleDefinition } from './module.ts';
import { providerJobs, type ServiceProvider, type ServiceProviderClass } from './provider.ts';
import { messageOf } from './thrown-name.ts';

/**
 * What an app boots for. `run` — serving, working a queue, a command: every configuration validated, every provider
 * registered and booted. `build` — what `marmeon build` needs of the app (the route types): every provider registered, **none
 * booted** (no connection, no check of a driver), and configuration that does not validate — the runtime secrets: `APP_KEY`,
 * database passwords, mail credentials — left out instead of failing: reading it then throws. So the build needs no `.env`
 * and no secret, and none can end up in what it writes.
 */
export type ApplicationPhase = 'run' | 'build';

/**
 * How an app is defined — what ships. Packages add their own app-level settings through declaration merging, like
 * `ModuleDefinition` (http adds `middleware`). What only a boot decides — the environment, the phase, test doubles — is
 * not part of it: see {@link CreateApplicationOptions}.
 */
export interface ApplicationDefinition {
  /** App root: package.json, `.marmeon/`, `index.html`. */
  root: string;
  /** Feature modules, in the order they should register and boot. */
  modules?: readonly ModuleDefinition[];
  /** Extra app-level providers (booted after packages, before modules). */
  providers?: readonly ServiceProviderClass[];
  /** App-level event listeners; modules bring their own through `listeners`. */
  listeners?: readonly ListenerBinding[];
  /** App-level configuration; modules can contribute their own through `config`. */
  config?: readonly ConfigDefinition<any>[];
  /** App-level readiness checks for `/up/ready`; packages and modules bring their own through `health`. */
  health?: readonly HealthCheckClass[];
  /** Register providers of the packages the app lists (`marmeon discover`). Default: true. See docs/modules.md#discovery. */
  discover?: boolean;
  /**
   * Names and patterns every redactor of the app masks besides the core's lists — logs, failed jobs, the devtools, traces and the
   * report of `marmeon check` for an app that could not start. A pattern that can stall the match stops the start (`K15`).
   * See [patterns of your own](docs/logging.md#patterns-of-your-own).
   */
  redact?: RedactionAdditions;
}

/**
 * What a boot decides, apart from the definition. Kept out of {@link ApplicationDefinition} on purpose: an `override`
 * (test doubles) or a foreign `env` in the definition that ships would replace bindings or configuration in production.
 */
export interface CreateApplicationOptions {
  /**
   * Environment to validate the configuration against. Default: `.env`, then
   * `.env.{NODE_ENV}`, then the real environment (which wins).
   */
  env?: Readonly<Record<string, string | undefined>>;
  /**
   * `build`: registered, not booted, without the configuration that does not validate — what `marmeon build` boots the
   * app with (`static boots = 'build'` on a built-in command). Default: `run`.
   */
  phase?: ApplicationPhase;
  /** @internal The container to bind into. Default: a new one. */
  container?: Container;
  /**
   * Runs after every provider registered and before any boots — the place to
   * replace or remove bindings, e.g. with test doubles, so even singletons see them.
   */
  override?: (container: Container) => void;
}

/**
 * Describes the application without booting it — the default export of
 * `bootstrap/app.ts`. The CLI boots it; tests boot a fresh instance per test.
 */
export function defineApplication(definition: ApplicationDefinition): ApplicationDefinition {
  return definition;
}

/**
 * The application: owns the container, the modules and the provider lifecycle.
 *
 * Configuration is validated and bound first — a start with missing or invalid
 * variables fails before anything else runs, listing every problem at once.
 *
 * Boot order — every provider registers before any provider boots:
 * 1. providers of the packages the app lists (dependencies first, from `marmeon discover`)
 * 2. app-level providers
 * 3. module providers, in module order
 */
export class Application {
  readonly root: string;
  readonly container: Container;
  readonly modules: readonly ModuleDefinition[];
  /** Names of the listed packages whose providers were discovered. */
  readonly packages: readonly string[];
  /**
   * The provider classes in register order: the packages', the app's, the modules'. Set before any provider registers, so
   * one may read the others' static lists in `register()`.
   */
  readonly providers: readonly ServiceProviderClass[];
  /** What the app was defined with — packages read their app-level settings from here (e.g. http's `middleware`). */
  readonly definition: ApplicationDefinition;
  /** `build`: registered, never booted — see {@link ApplicationPhase}. */
  readonly phase: ApplicationPhase;
  readonly #providers: ServiceProvider[] = [];
  #shutdown: Promise<void> | undefined;
  readonly #stuck: string[] = [];
  #shutdownRunning = false;

  /** @internal `createApplication()` builds the app; nothing else does. */
  constructor(options: {
    root: string;
    container: Container;
    modules: readonly ModuleDefinition[];
    packages: readonly string[];
    providers?: readonly ServiceProviderClass[];
    definition?: ApplicationDefinition;
    phase?: ApplicationPhase;
  }) {
    this.root = options.root;
    this.container = options.container;
    this.modules = options.modules;
    this.packages = options.packages;
    this.providers = options.providers ?? [];
    this.definition = options.definition ?? { root: options.root };
    this.phase = options.phase ?? 'run';
  }

  /** @internal Register phase: build each provider through the container and let it bind services. `createApplication()` calls it; an app never does. */
  register(providers: readonly ServiceProviderClass[]): void {
    // A provider may also only bring configuration (`static config`, validated earlier), health checks, solutions or commands.
    for (const Provider of providers) {
      const provider = this.container.make(Provider);
      const hooks = [provider.register, provider.boot, provider.shutdown].some((hook) => typeof hook === 'function');

      if (!hooks && !declaresStatics(Provider)) {
        throw new TypeError(
          withCode(
            'K9',
            `${Provider.name} is listed as a service provider but has no register(), boot(), shutdown(), ${STARTUP_STATICS.map(
              (key) => `static ${startupName(key)}`,
            )
              .join(', ')
              .replace(/, ([^,]*)$/, ' or $1')}.`,
          ),
        );
      }

      provider.register?.(this.container);
      this.#providers.push(provider);
    }
  }

  /** @internal Boot phase: runs once every provider has registered. `createApplication()` calls it; an app never does. */
  async boot(): Promise<void> {
    if (this.phase === 'build')
      throw new Error(
        "An app in the build phase is never booted: createApplication(definition, { phase: 'build' }) registers its providers only.",
      );
    for (const provider of this.#providers) await provider.boot?.(this);
  }

  /**
   * Stops the app: every provider's `shutdown`, in reverse order (a provider shuts down
   * before the ones it was booted after). Runs once — later calls return the same promise.
   * Every provider gets its turn even if an earlier one fails; failures are thrown together. A `shutdown()` that is still
   * pending after `APP_SHUTDOWN_TIMEOUT_SECONDS` (default 10) is logged as a warning and left behind — not a failure — so
   * one stuck provider does not keep the ones before it from stopping. See docs/providers.md#shutting-down.
   *
   * The CLI calls it after a command, the server on SIGINT/SIGTERM, tests via `await using`. An app in the build phase never booted and
   * opened nothing: no provider's `shutdown` runs.
   */
  shutdown(): Promise<void> {
    this.#shutdown ??= (async () => {
      this.#shutdownRunning = true;
      try {
        const errors: unknown[] = [];

        // Reporters send what they buffer while the providers they may depend on are still up; waits at most 2 s, never throws.
        if (this.phase !== 'build') await this.container.make(ErrorReports).flush();
        // Read here, not above: a build's app never shuts providers down, so its (possibly invalid) env must not matter.
        const limit = this.phase === 'build' ? 0 : this.shutdownTimeoutMs;

        for (const provider of this.phase === 'build' ? [] : this.#providers.toReversed()) {
          try {
            if (!provider.shutdown) continue;
            if (!(await this.#within(provider.shutdown(this), limit, provider.constructor.name))) {
              this.#stuck.push(provider.constructor.name);
              guardedLog(() =>
                this.container
                  .make(Logger)
                  .warn(
                    `${provider.constructor.name}.shutdown() did not finish within ${limit / 1000} s (APP_SHUTDOWN_TIMEOUT_SECONDS); going on with the next provider`,
                  ),
              );
            }
          } catch (error) {
            errors.push(error);
          }
        }

        if (errors.length === 1) throw errors[0];
        if (errors.length > 1) throw new AggregateError(errors, `${errors.length} providers failed to shut down.`);
      } finally {
        this.#shutdownRunning = false;
      }
    })();

    return this.#shutdown;
  }

  /** Resolves `true` when `work` settled in time (rethrowing its failure), `false` when `limit` ms passed first. */
  async #within(work: void | Promise<void>, limit: number, name: string): Promise<boolean> {
    let timer: NodeJS.Timeout | undefined;
    let timedOut = false;
    const timeout = new Promise<false>((resolve) => {
      timer = setTimeout(() => {
        timedOut = true;
        resolve(false);
      }, limit);
    });
    const settled = Promise.resolve(work).then(() => true as const);

    // A provider left behind may still fail later: said here, since nobody awaits it any more (and it must not turn into an unhandled
    // rejection, so a failing logger or a Logger that cannot be built is guarded too).
    settled.catch((error: unknown) => {
      if (!timedOut) return;
      guardedLog(() => {
        const shown = shownFor(error) ?? error;
        // Like a failing error reporter: the message through the redactor, the class name beside it — never the error object, its stack or its cause chain.
        const redactor = this.container.has(Redactor) ? this.container.make(Redactor) : new Redactor();

        return this.container
          .make(Logger)
          .warn(`${name}.shutdown() failed after its time limit: ${redactor.text(messageOf(shown))}`, {
            exception: nameOf(shown),
          });
      });
    });
    try {
      return await Promise.race([settled, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** @internal The limit for one provider's `shutdown()`, in milliseconds — the CLI's own backstops add it to theirs. */
  get shutdownTimeoutMs(): number {
    return this.container.has(ShutdownConfig) ? this.container.make(ShutdownConfig).providerMs : 10_000;
  }

  /** @internal Whether `shutdown()` has begun and not yet finished. */
  get shuttingDown(): boolean {
    return this.#shutdownRunning;
  }

  /** @internal The providers whose `shutdown()` outlasted the limit, once the app has shut down: their work may still hold the process open. */
  get stuckProviders(): readonly string[] {
    return this.#stuck;
  }

  [Symbol.asyncDispose](): Promise<void> {
    return this.shutdown();
  }
}

/** The `name` of an error for a log line; `Error` where it is none, is no identifier or cannot be read. */
function nameOf(error: unknown): string {
  try {
    const name: unknown = error instanceof Error ? error.name : undefined;

    return typeof name === 'string' && /^[A-Za-z_$][\w$]*$/.test(name) ? name : 'Error';
  } catch {
    return 'Error';
  }
}

/** Set by the primary of `marmeon start --workers=N` for its workers: the boot's warnings were said once, by the primary. */
export const CLUSTER_WORKER = 'MARMEON_CLUSTER_WORKER';

/**
 * @internal Set by `marmeon build` to its own process id for the commands it runs after the first: they do not repeat what discovery
 * reported (the build phase says it once per build). A command skips the notice only when the value is the id of its parent process:
 * a value `marmeon build` did not set silences nothing unless it happens to be that id. Where the launcher starts Node a second time
 * (inside the Marmeon repository), it rebinds the value to its own pid for its child, the process that runs the command.
 */
export const DISCOVERY_SAID = 'MARMEON_DISCOVERY_SAID';

/**
 * The statics a package's provider lists drivers in — each service package adds its own through declaration merging —
 * `mailPreviews`, the mails a package offers for the development preview, `checks`, what `marmeon check` runs, `migrations`, the migrations a package ships, and `publishes`, the files it lets an app copy in.
 */
const DRIVER_STATICS = [
  'queueDrivers',
  'failedJobDrivers',
  'diskDrivers',
  'cacheDrivers',
  'mailDrivers',
  'mailPreviews',
  'fetchDrivers',
  'oauthProviders',
  'chatDrivers',
  'searchDrivers',
  'searchIndexes',
  'checks',
  'migrations',
  'publishes',
] as const;

/**
 * Every static of a provider class (docs/package-development.md#provider-statics), the symbol key of `static [providerJobs]` last:
 * the table of the page and the K9 message list exactly these. @internal
 */
export const STARTUP_STATICS = [
  'config',
  'health',
  'errorReporters',
  'solutions',
  'commands',
  ...DRIVER_STATICS,
  providerJobs,
] as const;

/** How the K9 message and the page of the package protocol write a key of {@link STARTUP_STATICS}. @internal */
export const startupName = (key: (typeof STARTUP_STATICS)[number]): string => (typeof key === 'symbol' ? '[providerJobs]' : key);

/** Whether `Provider` lists anything in a static of the {@link STARTUP_STATICS}: a non-empty list, or a record with an entry. */
function declaresStatics(Provider: ServiceProviderClass): boolean {
  return STARTUP_STATICS.some((key) => {
    const value = (Provider as unknown as Record<string | symbol, unknown>)[key];

    return typeof value === 'object' && value !== null && Object.keys(value).length > 0;
  });
}

/**
 * The app's logger, without `warn` until `end()` — every child too, and every service that took it while booting logs its
 * warnings again afterwards (the same logger, switched on).
 */
function quietWhileBooting(container: Container): { end(): void } {
  const logger = container.make(Logger);
  let booting = true;
  const quiet = (inner: Logger): Logger => ({
    debug: (message, context) => inner.debug(message, context),
    info: (message, context) => inner.info(message, context),
    warn: (message, context) => (booting ? undefined : inner.warn(message, context)),
    error: (message, context) => inner.error(message, context),
    child: (bindings) => quiet(inner.child(bindings)),
    enabled: (level) => (level === 'warn' && booting ? false : (inner.enabled?.(level) ?? true)),
  });

  container.instance(Logger, quiet(logger));

  return {
    end: () => {
      booting = false;
    },
  };
}

/**
 * Every configuration definition an app validates: the environment's and the shutdown's, then the app's, its modules' and
 * every provider's. Not API: `createApplication` and the commands that list the variables share it.
 * @internal
 */
export function configDefinitions(
  definition: ApplicationDefinition,
  modules: readonly ModuleDefinition[],
  providers: readonly ServiceProviderClass[],
): Set<ConfigDefinition<unknown>> {
  return new Set<ConfigDefinition<unknown>>([
    EnvironmentConfig,
    ShutdownConfig,
    ...(definition.config ?? []),
    ...modules.flatMap((module) => module.config ?? []),
    ...providers.flatMap((Provider) => Provider.config ?? []),
  ]);
}

/** The keys of {@link CreateApplicationOptions}: never part of a definition. */
const BOOT_OPTIONS = ['env', 'phase', 'container', 'override'] as const;

/**
 * Creates and boots the application from its definition — the composition root of `bootstrap/app.ts`. The boot options
 * (`env`, `phase`, `override`) are what tests and scripts decide; the definition never carries them: one that
 * does — also by a spread, which the types cannot see — is refused, so no test double or foreign environment ships.
 */
export async function createApplication(
  definition: ApplicationDefinition,
  options: CreateApplicationOptions = {},
): Promise<Application> {
  for (const key of BOOT_OPTIONS) {
    if (key in definition)
      throw new TypeError(
        withCode(
          'K10',
          `\`${key}\` is a boot option: pass it as createApplication(definition, { ${key} }), not in the definition.`,
        ),
      );
  }

  // The first thing: a pattern that cannot be accepted stops the start before discovery and before any provider logs.
  const redactor = redactorFor(definition);
  const container = options.container ?? new Container();
  const modules = definition.modules ?? [];

  const discovered = definition.discover === false ? undefined : await loadDiscoveredPackages({ root: definition.root });
  const phase = options.phase ?? 'run';
  // What discovery reports is said once per process, so it must be said once it is consumed: a start that fails anywhere after discovery
  // (configuration, environment, register, boot) would otherwise hide it, and the later loads of the process would not say it again.
  // The core's own logger says it then: the app's Logger binding may not exist yet.
  let said = false;
  const sayOnConsole = () => {
    // A worker of `marmeon start --workers=N` keeps these to itself: its primary said them once (see below).
    if (said || !discovered?.warning || (process.env[CLUSTER_WORKER] === '1' && cluster.isWorker)) return;
    said = true;
    new ConsoleLogger({}).warn(discovered.warning);
  };

  try {
    const providers: ServiceProviderClass[] = [
      ...((discovered?.providers ?? []) as ServiceProviderClass[]),
      ...(definition.providers ?? []),
      ...modules.flatMap((module) => module.providers ?? []),
    ];

    // Configuration from the app, its modules and every provider (packages bring their own) — and the environment, every app's.
    const definitions = configDefinitions(definition, modules, providers);
    // NODE_ENV resolved once for the process: the environment's, else the app's .env — `marmeon` did it already; a script
    // that boots the app itself gets the same answer here. An app given its own `env` (a test fixture) decides for itself.
    const resolved = options.env ? undefined : resolveEnvironment(definition.root);
    const env = options.env ?? loadEnv(definition.root);

    // An unknown NODE_ENV stops the start before anything asks it — also for an app given its own `env`.
    environmentChecks.check(env);
    const { resolved: config, problems, thrown } = await validateConfig([...definitions], env);

    if (problems.size > 0 && phase === 'run') throw invalidConfiguration(problems);
    // Code that throws is a defect, not a secret the build lacks.
    if (thrown.size > 0) throw invalidConfiguration(thrown);
    for (const [definition, value] of config) container.instance(definition, value);
    // The build phase goes on without them — the runtime secrets a build has no business with. Whoever reads one learns why.
    for (const [definition, issues] of problems) {
      container.bind(definition, () => {
        throw unavailableWhileBuilding(definition, issues);
      });
    }

    const app = new Application({
      root: definition.root,
      container,
      modules,
      packages: discovered?.packages ?? [],
      providers: Object.freeze([...providers]),
      definition,
      phase,
    });

    container.instance(Application, app);
    container.instance(Container, container);
    // Fields every log entry carries besides the request's or job's (@marmeon/otel: the active span's ids).
    container.instance(LogContextSources, new LogContextSources());
    // Fallback until a logging package (e.g. @marmeon/log) binds its own.
    container.singleton(Logger, () => new ConsoleLogger({}, app));
    container.singleton(Clock, () => new SystemClock());
    // What may be shown or recorded of a value — packages add names (the session's cookie) while booting.
    container.instance(Redactor, redactor);
    // The solutions the development error page shows: every provider's `static solutions` (the specific ones), then the core's.
    container.instance(
      ErrorSolutions,
      new ErrorSolutions([...providers.flatMap((Provider) => Provider.solutions ?? []), ...coreSolutions]),
    );
    // The readiness checks of `/up/ready`: the packages' (database, redis, cache, queue), then the app's and its modules'.
    container.instance(
      HealthChecks,
      new HealthChecks([
        ...providers.flatMap((Provider) => Provider.health ?? []),
        ...(definition.health ?? []),
        ...modules.flatMap((module) => module.health ?? []),
      ]),
    );
    // Where the errors of requests, jobs, tasks and commands go: the log line, then every provider's `static errorReporters`, masked.
    container.singleton(
      ErrorReports,
      () =>
        new ErrorReports(
          container.make(Logger),
          container.make(Redactor),
          container,
          providers.flatMap((Provider) => Provider.errorReporters ?? []),
          new Map(
            providers.flatMap((Provider) =>
              (Provider.errorReporters ?? []).map((Reporter) => [Reporter, Provider.name] as const),
            ),
          ),
        ),
    );
    // A defaulted or optional constructor parameter of an injectable type is never injected: said once per class, in
    // development — `container.warnings` keeps them for the error page.
    if (environment.isDevelopment(env)) {
      container.onWarning((warning) =>
        guardedLog(() => container.make(Logger).warn(`Injection: ${warning.message}`, { class: warning.className })),
      );
    }

    // One registry; a dispatcher per resolution, bound to the asking container (e.g. the request scope).
    const events = new EventRegistry().add(definition.listeners ?? []).add(modules.flatMap((module) => module.listeners ?? []));

    container.instance(EventRegistry, events);
    // Queued listeners go to the app's ListenerQueue (@marmeon/queue); a test's EventFake sees every event first.
    container.bind(
      EventDispatcher,
      (resolver) =>
        new EventDispatcher(events, resolver, {
          app,
          queue: () => (container.has(ListenerQueue) ? container.make(ListenerQueue) : undefined),
          ...(container.has(EventFake) ? { observer: container.make(EventFake) } : {}),
        }),
    );

    app.register(providers);
    options.override?.(container);

    // The build phase ends here: registered, not booted — no connection, no driver check, no secret needed.
    if (phase === 'build') {
      // What discovery reports (an unwritable .marmeon/, a dependency out of reach, a package with providers the app does not list) is said
      // here too: `marmeon route:types` would otherwise write types for an app without those providers (no routes, no views) in silence.
      // The core's own logger, not the app's binding: a build holds no secret, and the app's factory may read one or connect.
      // `marmeon build` runs several of these commands: after the first it sets DISCOVERY_SAID, so the notice comes once per build.
      if (process.env[DISCOVERY_SAID] !== String(process.ppid)) sayOnConsole();

      return app;
    }

    // A worker of `marmeon start --workers=N` keeps the boot's warnings to itself: its primary said them once. Only in a
    // node:cluster worker — the variable left in an operator's environment must not silence a single process.
    const quiet = process.env[CLUSTER_WORKER] === '1' && cluster.isWorker ? quietWhileBooting(container) : undefined;

    try {
      await app.boot();
      // The error reporters are built now, outside any request: what their constructors start is the app's, not a request's.
      if (providers.some((Provider) => Provider.errorReporters?.length)) container.make(ErrorReports);
      // An out-of-date manifest in a read-only .marmeon/: discovered in memory — said once per process, in the app's log.
      if (discovered?.warning && !said) {
        // Said once the app's logger took it, or the console when that logger throws — a sink that rejected may have written it, so it is not said again.
        guardedWarn(container.make(Logger), discovered.warning);
        said = true;
      }

      // The logger is made here, outside the guard: a factory that throws fails the start (the catch around the whole start says what discovery found).
      // Both lines below are said once per process, so a sink that throws would lose them: they go to the console instead.
      for (const warning of resolved?.warnings ?? []) guardedWarn(container.make(Logger), warning);

      // Modules that changed since `marmeon build`: they were analysed at start — said once per process.
      const staleInjections = takeInjectionWarning();

      if (staleInjections) guardedWarn(container.make(Logger), staleInjections);
    } finally {
      quiet?.end();
    }

    // A queued listener in an app without a queue fails the start, not its first dispatch.
    const queued = events.all().find((binding) => isQueuedListener(binding.listener));

    if (queued && !container.has(ListenerQueue)) throw new ConfigError(missingListenerQueue(queued.listener as { name: string }));

    return app;
  } catch (error) {
    if (phase !== 'build' || process.env[DISCOVERY_SAID] !== String(process.ppid)) sayOnConsole();
    throw error;
  }
}

/** Reading configuration the build phase left out: which variables, and why the build does not have them. */
function unavailableWhileBuilding(definition: ConfigDefinition<unknown>, issues: readonly string[]): ConfigError {
  const error = new ConfigError(
    `The configuration "${definition.name}" is not available while building — the build boots the app without runtime secrets:\n${issues.join('\n')}\n` +
      'Read it when the app runs (in boot(), a request, a job, a command) — not while a provider registers or the build runs.',
  );

  error.stack = `${error.name}: ${error.message}`;

  return error;
}
