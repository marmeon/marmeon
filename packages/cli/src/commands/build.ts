import { existsSync } from 'node:fs';
import { join, relative } from 'node:path';
import { errorCodeOf, Redactor } from '@marmeon/core';
import {
  declaredServerModules,
  DISCOVERY_SAID,
  runtimeConditions,
  writeInjectionArtifacts,
  writeMailViewArtifacts,
  writeManifest,
} from '@marmeon/core/internal';
import { ViteSetupError } from '@marmeon/server';
import { marmeonEntries, explainConfigError, importVite } from '@marmeon/server/internal';
import type { CommandInput } from '../command.ts';
import { keepLastBuild, type LastBuild } from '../last-build.ts';
import { precompressAssets } from '../precompress.ts';
import { internalImports } from '../check/internal-imports.ts';
import { escapeControl } from '../check/report.ts';
import { terminalText, type Output } from '../output.ts';
import { typecheckApp } from '../typecheck.ts';

/**
 * `marmeon build`: the app's injection lists, its compiled mail views (`.marmeon/mail-views.json`, needs `oxc-transform` when there are any), the route types, the schema projection of the migrations (`.marmeon/schema.json`) and a warning for job classes no module or app provider lists and notification classes no module lists (each in a process of its own, with the app in its build phase — no
 * `.env`, no key, so no secret can end up in `dist/`; the build stops when the app cannot be registered, e.g. a command name used twice or a broken module), the type check (`--no-typecheck` skips it), the client and SSR bundles
 * with the app's own Vite (`dist/client` and `dist/server` are put back when one fails), the precompressed assets and the production discovery manifest. See
 * docs/deployment.md#building-and-starting.
 */
export class BuildCommand {
  static command = 'build';
  static description = 'Build the app for production (client + SSR)';
  static usage = '[--no-typecheck]';
  static options = { 'no-typecheck': { type: 'boolean' } } as const;
  static boots = false;

  async handle({ options, output, root, spawn }: CommandInput): Promise<number> {
    // First: a broken declaration of the app's server folders (H14) would otherwise surface from Vite's config as a stack.
    try {
      declaredServerModules(root);
    } catch (error) {
      output.error(`Not built: ${(error as Error).message}`);

      return 1;
    }

    if (existsSync(join(root, 'bootstrap', 'app.ts'))) {
      const injections = writeInjectionArtifacts({ root });

      output.success(
        `Precomputed the injection lists of ${injections.modules} module${injections.modules === 1 ? '' : 's'} → ${relative(root, injections.path)}`,
      );
      const views = writeMailViewArtifacts({ root });

      if (views.views > 0)
        output.success(`Compiled ${views.views} mail view${views.views === 1 ? '' : 's'} → ${relative(root, views.path)}`);
    }

    // A value left in the shell would silence the notice of the first step: only this build's own is honoured, and it sets it later.
    delete process.env[DISCOVERY_SAID];
    if (existsSync(join(root, 'bootstrap', 'app.ts')) && (await spawn('route:types')) !== 0) {
      output.error(
        'Not built: marmeon route:types failed — see its error above (it registers the app without booting it, so a broken module or a command name used twice stops it too).',
      );

      return 1;
    }

    // route:types said what discovery reports; the two commands after it, run as processes of their own, do not say it again.
    process.env[DISCOVERY_SAID] = String(process.pid);
    try {
      // The schema the migrations describe: a migration that cannot be projected (a table created twice, a change of a table raw SQL made)
      // stops the build here, not the deploy. A process of its own, like route:types.
      if (existsSync(join(root, 'bootstrap', 'app.ts')) && (await spawn('schema:project')) !== 0) {
        output.error(
          'Not built: marmeon schema:project failed — see its error above (the migrations describe a schema that cannot be computed).',
        );

        return 1;
      }

      // Only a warning: job classes no module or app provider lists, notification classes no module lists. A process of its own, like route:types, so the app is not booted here.
      if (existsSync(join(root, 'bootstrap', 'app.ts')) && (await spawn('modules:check')) !== 0) {
        output.warn('marmeon modules:check failed — the build goes on without the check for unlisted jobs and notifications.');
      }
    } finally {
      delete process.env[DISCOVERY_SAID];
    }

    // Only a warning here: `marmeon check` is what fails on them.
    try {
      const internals = internalImports(root);

      for (const problem of internals)
        output.warn(`${escapeControl(problem.file ?? '')}:${problem.line}:${problem.column} ${problem.message}`);
      if (internals.length > 0) output.warn('marmeon check fails on these imports.');
    } catch (error) {
      output.warn(
        `the scan for framework internals could not run: ${new Redactor().text(error instanceof Error ? error.message : String(error))}`,
      );
    }

    if (options['no-typecheck'] !== true) {
      const checked = await typecheckApp(root);

      if (checked.status === 'missing') {
        output.error(
          'Not built: TypeScript is not installed in this app — pnpm add -D typescript (or build with --no-typecheck).',
        );

        return 1;
      }

      if (checked.status === 'failed') {
        process.stdout.write(terminalText(checked.output.endsWith('\n') ? checked.output : `${checked.output}\n`));
        const errors = `${checked.errors} type error${checked.errors === 1 ? '' : 's'}`;
        const files = checked.files > 0 ? ` in ${checked.files} file${checked.files === 1 ? '' : 's'}` : '';

        output.error(`Not built: ${errors}${files} (tsc --noEmit). Fix them — or build anyway with --no-typecheck.`);

        return 1;
      }

      if (checked.status === 'passed') output.success('Type-checked the app');
    }

    try {
      const vite = await importVite(root);
      const shared = { root, configLoader: 'native' as const, logLevel: 'warn' as const };
      // Fail before building anything if the config is not set up for Marmeon. Resolving sets
      // NODE_ENV when it is unset, so it must be a production resolve — or the build bundles React's dev build.
      const config = await vite.resolveConfig(shared, 'build', 'production', 'production').catch((error: unknown) => {
        throw explainConfigError(error);
      });

      marmeonEntries(config);
      await bothOrNeither(root, output, async () => {
        await vite.build(shared);
        await vite.build({ ...shared, build: { ssr: true } });
      });
    } catch (error) {
      const problems = pluginProblems(error);

      if (problems) {
        for (const line of [...problems.routes, ...problems.imports, ...problems.files]) output.error(line);
        const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

        if (problems.routes.length > 0)
          output.error(
            `Not built: ${count(problems.routes.length, 'route name', 'route names')} the browser's route manifest cannot be built from.`,
          );
        if (problems.imports.length > 0)
          output.error(
            `Not built: ${count(problems.imports.length, 'import brings', 'imports bring')} server code into the browser.`,
          );
        if (problems.files.length > 0)
          output.error(
            `Not built: ${count(problems.files.length, 'problem', 'problems')} with server files in the browser's output.`,
          );

        return 1;
      }

      // A refusal whose own message carries K7, such as a workspace package without its build: it names its fix. A K7 only in a cause
      // does not count (the outer message may quote a secret, and `errorCodeOf` of a copy without the cause reads the message alone).
      if (error instanceof Error && errorCodeOf(new Error(error.message)) === 'K7') {
        output.error(new Redactor().text(error.message));

        return 1;
      }

      if (!(error instanceof ViteSetupError)) throw error;
      output.error(error.message);

      return 1;
    }

    output.success('Built dist/client and dist/server');
    // Compressed once, here: the server sends these by Accept-Encoding and never compresses per request (BREACH).
    const compressed = await precompressAssets(join(root, 'dist', 'client', 'assets'));

    if (compressed.files > 0) {
      const kb = (bytes: number) => `${(bytes / 1024).toFixed(1)} KB`;

      output.success(
        `Compressed ${compressed.files} asset${compressed.files === 1 ? '' : 's'} (.br, .gz): ${kb(compressed.bytes)} → ${kb(compressed.brotliBytes)} with Brotli`,
      );
    }

    // What `marmeon start` resolves with: Node's conditions and NODE_OPTIONS' — never this process's `@marmeon/source`.
    if (existsSync(join(root, 'package.json'))) {
      const manifest = writeManifest({ root, conditions: runtimeConditions([], process.env.NODE_OPTIONS ?? '') });

      output.success(`Discovered ${manifest.packages.length} packages → ${relative(root, manifest.path)}`);
    }

    return 0;
  }
}

/**
 * Runs the two Vite builds and puts the last `dist/client` and `dist/server` back when one throws. A copy that cannot be
 * made does not stop the build.
 */
async function bothOrNeither(root: string, output: Output, builds: () => Promise<void>): Promise<void> {
  const reason = (error: unknown) => new Redactor().text(error instanceof Error ? error.message : String(error));
  const mixed = (why: string) =>
    output.error(`dist/client and dist/server may be from two builds (${why}): do not start them until a build succeeds.`);
  let last: LastBuild | undefined;
  let uncopied = '';

  try {
    last = await keepLastBuild(root);
    if (last.reused)
      output.warn(
        'There is already a copy of an earlier build in .marmeon/last-build (from a build that was stopped, could not clean up or still runs). If this build fails, that copy is put back, not the dist/ from before this run.',
      );
  } catch (error) {
    uncopied = reason(error);
    output.warn(
      `Could not keep a copy of the last build (${uncopied}) — if this build fails, dist/client and dist/server are not put back.`,
    );
  }

  const discard = async (kept: LastBuild): Promise<boolean> => {
    try {
      return await kept.discard();
    } catch (error) {
      output.warn(
        `The copy of the last build could not be removed (${reason(error)}). Delete .marmeon/last-build: a later failed build would put it back.`,
      );

      return true;
    }
  };

  try {
    await builds();
  } catch (error) {
    let putBack = false;

    try {
      if (last === undefined) mixed(`there is no copy of the last build: ${uncopied}`);
      else if (!(putBack = await last.putBack())) mixed('the copy of the last build is gone or incomplete');
    } catch (failure) {
      mixed(`the last build could not be put back: ${reason(failure)}`);
    }

    if (last !== undefined && putBack && !(await discard(last))) mixed('another build ended in this folder meanwhile');

    throw error;
  }

  if (last !== undefined && !(await discard(last)))
    output.warn(
      'The copy of the last build is gone: another build may have ended in this folder meanwhile, and dist/client and dist/server may be from two builds: do not start them until a build succeeds.',
    );
}

/**
 * The messages of the route collector (`marmeon:routes`), the server-import check (`marmeon:server-imports`) and the
 * server-file check (`marmeon:server-files`) in `@marmeon/vite` — readable on their own, no stack. Anything else is thrown on.
 */
function pluginProblems(error: unknown): PluginProblems | undefined {
  const problems: PluginProblems = { routes: [], imports: [], files: [] };

  return collectProblems(error, problems) ? problems : undefined;
}

type PluginProblems = Record<'routes' | 'imports' | 'files', string[]>;

/** Fills `problems` from `error.errors`; an error of another plugin that wraps a bundle (a worker's) is read through its own `errors`. */
function collectProblems(error: unknown, problems: PluginProblems, depth = 0): boolean {
  const errors = (error as { errors?: unknown } | null)?.errors;

  if (!Array.isArray(errors) || errors.length === 0 || depth > 3) return false;
  const plugins = {
    'marmeon:routes': 'routes',
    'marmeon:server-imports': 'imports',
    'marmeon:server-files': 'files',
  } as const;

  for (const entry of errors as { plugin?: unknown; message?: unknown }[]) {
    const kind = plugins[entry.plugin as keyof typeof plugins];

    if (kind === undefined) {
      if (!collectProblems(entry, problems, depth + 1)) return false;
      continue;
    }

    problems[kind].push(
      ...String(entry.message ?? '')
        .split('\n')
        .filter(Boolean),
    );
  }

  return true;
}
