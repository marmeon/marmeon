import { pathToFileURL } from 'node:url';
import { Application, type Redactor } from '@marmeon/core';
import { environmentChecks, loadDiscoveredPackages } from '@marmeon/core/internal';
import type { CommandInput } from '../command.ts';
import { checkRegistryOf, describeFailure, runAppChecks } from '../check/app.ts';
import { nodeCheck } from '../check/node.ts';
import { migrationsCheck, statusCommandOf, type MigrationsInput, type StatusCommand } from '../check/migrations.ts';
import { packagesCheck } from '../check/packages.ts';
import { printReports } from '../check/print.ts';
import { releaseApp } from '../check/release.ts';
import { strayWindow } from '../check/strays.ts';
import { exitCodeOf, reportJson, unrunReport, type CheckReport, type TextMask } from '../check/report.ts';
import type { CheckRun } from '../check/tools.ts';
import { CheckRegistry, type AppCheckClass } from '../check/registry.ts';
import { appRedactor, loadApplication, redactorAfter } from '../load.ts';
import { ownFile } from '../own-package.ts';

/** The process exits with this when `marmeon doctor` is called wrongly (see docs/check.md#exit-codes). */
const EXIT_USAGE = 2;

/** The checks of `marmeon doctor`, in report order. Its own list: checks that packages register are not among them. */
export const DOCTOR_CHECKS = [
  'node',
  'packages',
  'boot',
  'route-types',
  'package-migrations',
  'db-types',
  'migrations',
  'readiness',
] as const;

/** One of the names of {@link DOCTOR_CHECKS}. */
export type DoctorCheck = (typeof DOCTOR_CHECKS)[number];

/** What each check needs: `tool` runs without the app, with its runner; `app` is run by the app's checks; `database` is one that `@marmeon/database` registers; `status` is run by doctor itself, in a child process, once the app's checks have run. */
const CHECKS = {
  node: { kind: 'tool', run: nodeCheck },
  packages: { kind: 'tool', run: packagesCheck },
  boot: { kind: 'app' },
  'route-types': { kind: 'app' },
  'package-migrations': { kind: 'database' },
  'db-types': { kind: 'database' },
  migrations: { kind: 'status', run: migrationsCheck },
  readiness: { kind: 'app' },
} as const satisfies Record<
  DoctorCheck,
  | { kind: 'tool'; run: (root: string) => CheckRun }
  | { kind: 'status'; run: (root: string, input: MigrationsInput) => Promise<CheckRun> }
  | { kind: 'app' | 'database' }
>;

/** The package and the provider whose own class a check must be: a check is told by its class, since an app may register any name. */
const OWNER: Partial<Record<DoctorCheck, { readonly package: string; readonly provider: string }>> = {
  'route-types': { package: 'marmeon', provider: 'CliServiceProvider' },
  'package-migrations': { package: '@marmeon/database', provider: 'DatabaseServiceProvider' },
  'db-types': { package: '@marmeon/database', provider: 'DatabaseServiceProvider' },
};

/**
 * The class `static checks` of the owner's provider names `name`, loaded from the app's own copy of the package; none when it cannot be told.
 * `refused` when that copy lies in a folder discovery would not load from, or has nothing to import: it cannot be compared then.
 */
async function ownCheck(root: string, name: DoctorCheck): Promise<{ check?: AppCheckClass; refused?: Error }> {
  const owner = OWNER[name];

  if (!owner) return {};
  try {
    const own = ownFile(root, owner.package);

    if (!own) return {};
    if ('refused' in own) return own;
    if ('unresolved' in own) return { refused: new Error(own.unresolved) };
    const provider = (
      (await import(pathToFileURL(own.file).href)) as Record<string, { checks?: readonly AppCheckClass[] } | undefined>
    )[owner.provider];

    return { check: provider?.checks?.find((check) => check.check === name) };
  } catch {
    return {};
  }
}

/**
 * `marmeon doctor`: whether this machine can run the app — Node, the versions of the @marmeon packages, the configuration and `APP_KEY`,
 * the generated files, the migrations that have not run and the services — with the reports, exit codes and `--json` of `marmeon check`. See docs/check.md#the-environment-marmeon-doctor.
 */
export class DoctorCommand {
  static command = 'doctor';
  static description =
    'Check that this machine can run the app: Node, packages, configuration, generated files, migrations that have not run, services';

  static usage = '[--only=<names>] [--skip=<names>] [--json]';
  static options = { only: { type: 'string' }, skip: { type: 'string' }, json: { type: 'boolean' } } as const;
  static boots = false;

  async handle({ options, output, root }: CommandInput): Promise<number> {
    const only = list(options.only);
    const skip = list(options.skip);
    const names: readonly string[] = DOCTOR_CHECKS;
    const usage = (problem: string) => {
      output.error(`${problem}. The checks are: ${names.join(', ')}.\nUsage: marmeon doctor ${DoctorCommand.usage}`);

      return EXIT_USAGE;
    };

    for (const [flag, given] of [
      ['--only', only],
      ['--skip', skip],
    ] as const) {
      if (given?.length === 0) return usage(`${flag} needs check names`);
      const wrong = given?.filter((name) => !names.includes(name));

      if (wrong && wrong.length > 0) return usage(`${flag} names no check: ${wrong.join(', ')}`);
    }

    const selected = DOCTOR_CHECKS.filter((name) => (only ? only.includes(name) : true) && !skip?.includes(name));

    if (selected.length === 0) return usage('--only and --skip leave no check to run');

    // Taken before the app loads: what `marmeon start` would refuse on this machine.
    const warnings: string[] = [];
    const nodeEnv = process.env.NODE_ENV;

    if (environmentChecks.fromDotEnv() && (nodeEnv === 'development' || nodeEnv === 'test')) {
      warnings.push(
        `marmeon start refuses on this machine: NODE_ENV=${nodeEnv} comes from .env alone, and doctor checked the ${nodeEnv} configuration.`,
      );
    }

    const tools = new Map<DoctorCheck, CheckRun>();

    for (const name of selected) {
      const check = CHECKS[name];

      if (check.kind === 'tool') tools.set(name, check.run(root));
    }

    const appNames = selected.filter((name) => CHECKS[name].kind === 'app' || CHECKS[name].kind === 'database');
    const statusNames = selected.filter((name) => CHECKS[name].kind === 'status');
    const appReports = new Map<DoctorCheck, CheckReport>();
    let unowned = 0;
    let status: StatusCommand | undefined;
    // What app code rejects or throws while no check of the app runs (its load, the wait for the child of `migrations`) belongs to no check: it is kept, masked.
    const strays = strayWindow(root);
    let build: Application | Error | undefined;

    // What masked the failures of the app's checks: the redactor of the app booted for them, else of the build app, or of the definition when that did not load.
    let used: Redactor | undefined;
    // Set once `migrations` booted an app of its own: masks with that app's redactor and with `used`. A failure can come from either app, and each may
    // know patterns the other does not (a `boot()` can add one for a value it made itself).
    let both: TextMask | undefined;
    const onBooted = (redactor: Redactor) => {
      const first = used;

      both = first ? { text: (text) => redactor.text(first.text(text)) } : redactor;
      // Masks an error of doctor itself too: `runAppChecks` left the mask of its own app here.
      strays.hold.mask = () => both;
    };
    const watched = await strays.watch(
      async () => {
        build = appNames.length > 0 || statusNames.length > 0 ? await loadApplication(root, 'build') : undefined;
        if (build !== undefined && statusNames.length > 0) {
          // Read before the checks shut the build app down.
          status = statusCommandOf(build);
          // Only the registry is needed from it: the child of `migrations` loads the app again.
          if (appNames.length === 0 && build instanceof Application) await releaseApp(build, strays.hold);
        }

        if (build !== undefined && appNames.length > 0) {
          // Only the class of the owning package runs under these names: any app can register a check named `db-types`, and its handler
          // must not run (it could write, connect or hang). A rejected check has no report and falls into the miss branch below.
          const own = new Map<string, AppCheckClass | undefined>();
          const refusals = new Map<string, Error>();

          for (const name of appNames) {
            if (!OWNER[name]) continue;
            const { check, refused } = await ownCheck(root, name);

            own.set(name, check);
            if (refused) refusals.set(name, refused);
          }

          const accept = (check: AppCheckClass) => !own.has(check.check) || own.get(check.check) === check;

          const loadedApp = build;

          ({ unowned, redactor: used } = await strays.aside(() =>
            runAppChecks({
              root,
              build: loadedApp,
              selected: appNames,
              reports: appReports,
              warnings,
              accept,
              hold: strays.hold,
            }),
          ));

          // A check without a report was not registered, or `accept` rejected it. Only a package the app does not depend on is proof that this is no fault.
          const hasRegistry = build instanceof Application && build.container.has(CheckRegistry);
          let discovered: readonly string[] | Error | undefined;
          const registry = build instanceof Application ? checkRegistryOf(build) : undefined;
          const registered = new Set(
            [...(registry?.all('build') ?? []), ...(registry?.all('run') ?? [])].map((check) => check.check),
          );

          for (const name of appNames) {
            if (appReports.has(name)) continue;
            const refused = refusals.get(name);

            // The app registered the check from a copy that was not imported to compare it: that is no app without the package.
            if (refused && registered.has(name)) {
              const reason = describeFailure(refused, used ?? (await appRedactor(root)), root);

              appReports.set(name, unrunReport(name, 'error', reason, 0));
              continue;
            }

            if (CHECKS[name].kind === 'database' && hasRegistry) {
              if (discovered === undefined)
                discovered = await loadDiscoveredPackages({ root }).then(
                  (found) => found.packages,
                  (error: unknown) => (error instanceof Error ? error : new Error(String(error))),
                );
              if (discovered instanceof Error)
                appReports.set(
                  name,
                  unrunReport(
                    name,
                    'error',
                    `the packages of the app could not be discovered: ${describeFailure(discovered, used ?? (await appRedactor(root)), root)}`,
                    0,
                  ),
                );
              else if (!discovered.includes('@marmeon/database'))
                appReports.set(name, unrunReport(name, 'skipped', "@marmeon/database is not in the app's package.json", 0));
              else
                appReports.set(
                  name,
                  unrunReport(
                    name,
                    'error',
                    `the check ${name} is not registered: add \`DatabaseServiceProvider\` of @marmeon/database to the app's providers`,
                    0,
                  ),
                );
            } else {
              appReports.set(
                name,
                unrunReport(
                  name,
                  'error',
                  `the check ${name} is not registered: add \`CliServiceProvider\` of marmeon to the app's providers`,
                  0,
                ),
              );
            }
          }
        }

        // After the app's checks: a `migrations` run asks whether the app loaded, and its child process starts the app once more.
        for (const name of statusNames) {
          const check = CHECKS[name];

          if (check.kind === 'status' && status !== undefined)
            tools.set(name, await check.run(root, { status, boot: appReports.get('boot'), onBooted, hold: strays.hold }));
        }
      },
      async () => both ?? used ?? (await redactorAfter(build instanceof Application ? build : undefined, root)),
    );

    // The error of the command is one more failure that belongs to no check, after the ones the window caught.
    const unownedWarnings =
      watched.ended === 'threw' ? [...watched.warnings, `marmeon doctor failed: ${watched.failure}`] : watched.warnings;

    warnings.push(...unownedWarnings);
    unowned += unownedWarnings.length;

    // A run that never finished has the reports it had by then.
    const runs = selected.flatMap((name): CheckRun[] => {
      const run = tools.get(name) ?? (appReports.has(name) ? { report: appReports.get(name)! } : undefined);

      return run ? [run] : [];
    });
    const reports = runs.map((run) => run.report);
    // A failure outside every check is no finding, but a run that had one did not finish cleanly.
    const exitCode = unowned > 0 && exitCodeOf(reports) === 0 ? 3 : exitCodeOf(reports);

    if (options.json === true) {
      output.json({ format: 1, ok: exitCode === 0, exitCode, checks: reports.map(reportJson), warnings });

      return exitCode;
    }

    printReports(output, runs, warnings, exitCode);

    return exitCode;
  }
}

/** A comma list option (`--only=node,boot`); undefined when the option is not given. */
function list(value: unknown): string[] | undefined {
  return typeof value === 'string'
    ? value
        .split(',')
        .map((name) => name.trim())
        .filter(Boolean)
    : undefined;
}
