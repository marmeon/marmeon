/**
 * The framework's packages and their tarballs — shared by `pack:check`, `pack:smoke` and `license:sync`.
 *
 * Tarballs are always made with **pnpm** (`pnpm pack`): only pnpm applies `publishConfig.exports` (the exports without the
 * `@marmeon/source` condition) and turns `workspace:*` into the exact version; `npm pack` would ship the source condition.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export interface PackageManifest {
  readonly name: string;
  readonly version: string;
  readonly private?: boolean;
  readonly [field: string]: unknown;
}

export interface FrameworkPackage {
  /** `@marmeon/<short>` — or one of the two unscoped ones: the CLI `marmeon` (`packages/cli`) and `create-marmeon`. */
  readonly name: string;
  /** The directory name under `packages/`. */
  readonly short: string;
  readonly dir: string;
  readonly manifest: PackageManifest;
}

/** Every published package of the repository: `packages/*` with a `package.json` that is not private. */
export function frameworkPackages(root: string): FrameworkPackage[] {
  const packages = join(root, 'packages');

  return readdirSync(packages, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(join(packages, entry.name, 'package.json')))
    .map((entry) => {
      const dir = join(packages, entry.name);
      const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as PackageManifest;

      return { name: manifest.name, short: entry.name, dir, manifest };
    })
    .filter((pkg) => pkg.manifest.private !== true)
    .sort((a, b) => a.short.localeCompare(b.short));
}

export interface PackedPackage {
  readonly name: string;
  readonly version: string;
  /** Absolute path of the `.tgz`. */
  readonly tarball: string;
  /** Paths inside the tarball, relative to its `package/` directory. */
  readonly files: readonly string[];
}

/** `pnpm pack` of every published framework package into `destination` (one pnpm process); throws with pnpm's output on failure. A private package is not packed, so no tarball of it lands in `destination`. */
export function packAll(root: string, destination: string): PackedPackage[] {
  const published = frameworkPackages(root).map((pkg) => pkg.name);
  const result = spawnSync(
    'pnpm',
    ['--recursive', ...published.flatMap((name) => ['--filter', name]), 'pack', '--pack-destination', destination, '--json'],
    {
      cwd: root,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    },
  );

  if (result.status !== 0)
    throw new Error(`pnpm pack failed (exit ${result.status ?? result.signal}):\n${result.stderr}${result.stdout}`);
  type Packed = { name: string; version: string; filename: string; files: { path: string }[] };
  const output = JSON.parse(result.stdout) as Packed | Packed[];

  return (Array.isArray(output) ? output : [output])
    .map((pkg) => ({
      name: pkg.name,
      version: pkg.version,
      tarball: pkg.filename,
      files: pkg.files.map((file) => file.path).sort(),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** How a package lists a third-party library under the driver rule. */
export type DriverKind = 'dependency' | 'exact dependency' | 'optional peer' | 'peer';

/**
 * The driver rule, per package — `pack:check` holds the packed manifests to it, a test in `scripts/ci.test.ts` the sources:
 *   1. a package that wraps exactly one third-party driver and is useless without it lists it in `dependencies`, at a caret range
 *      of the tested major (`@marmeon/redis` → `redis`); decided exceptions: `nodemailer` in `@marmeon/mail`, `@simplewebauthn/server` in `@marmeon/auth` (loaded only by `@marmeon/auth/passkeys`);
 *      `kysely` is an exact dependency of `@marmeon/database` only (docs/database.md#kysely-and-its-version);
 *      `@modelcontextprotocol/server` is an exact dependency of `marmeon`, loaded only by `marmeon mcp`;
 *      `oxc-transform` is an optional peer of `@marmeon/core` (it compiles mail views in development and in `marmeon build`);
 *      `@faire/mjml-react` is an exact dependency of `@marmeon/react`, imported only by `src/mail/implementation.ts`; no name or type of it is public (docs/mail.md#mail-views-in-react);
 *   2. a package with several drivers (usually with a built-in one) keeps the third-party ones as optional peers — its error names the
 *      exact install command with the major (`pnpm add pg@^8`);
 *   3. a library whose instance or types the app must share (the OpenTelemetry API, React, Vite) is a peer — and no framework package
 *      lists it as a dependency: a second copy would be a second instance.
 */
export const DRIVER_RULE: Readonly<Record<string, Readonly<Record<string, DriverKind>>>> = {
  // Compiles an app's mail views (TSX) in development and in `marmeon build`; a production start runs the build's output and never loads it.
  core: { 'oxc-transform': 'optional peer' },
  redis: { redis: 'dependency' },
  // The engine under `rules`: internal, never re-exported — the app installs nothing for its validation.
  validation: { valibot: 'dependency' },
  // Passkey verification is security-critical and passkeys are a required standard: a proven implementation, imported by the `passkeys` subpath only.
  auth: { '@simplewebauthn/server': 'dependency' },
  mail: { nodemailer: 'dependency', mjml: 'optional peer' },
  storage: {
    '@aws-sdk/client-s3': 'optional peer',
    '@aws-sdk/s3-request-presigner': 'optional peer',
    '@aws-sdk/s3-presigned-post': 'optional peer',
  },
  // The builders' shape is public API and the secret guard is tested against one version: exact.
  database: { pg: 'optional peer', mysql2: 'optional peer', kysely: 'exact dependency' },
  // The protocol and the tool schemas of `marmeon mcp` are tested against one version; only `src/mcp/` loads it, and only that command.
  cli: { '@modelcontextprotocol/server': 'exact dependency' },
  otel: { '@opentelemetry/api': 'peer' },
  server: { vite: 'peer' },
  vite: { vite: 'peer' },
  // The components of `@marmeon/react/mail` stand on it, in the one version their props are tested against; an app never installs or imports it.
  react: {
    react: 'peer',
    'react-dom': 'peer',
    '@tanstack/react-table': 'optional peer',
    '@faire/mjml-react': 'exact dependency',
  },
};

/** Libraries the app and the framework must share one instance of (rule 3): a dependency of no framework package. */
export const SHARED_LIBRARIES: readonly string[] = ['@opentelemetry/api', 'react', 'react-dom', 'vite'];

/** What breaks the driver rule in one package's manifest (`short` = its directory under `packages/`). */
export function checkDriverRule(short: string, manifest: Record<string, any>): string[] {
  const problems: string[] = [];
  const dependencies = (manifest.dependencies ?? {}) as Record<string, string>;
  const peers = (manifest.peerDependencies ?? {}) as Record<string, string>;
  const optional = (name: string) =>
    (manifest.peerDependenciesMeta as Record<string, { optional?: boolean }> | undefined)?.[name]?.optional === true;

  for (const [library, kind] of Object.entries(DRIVER_RULE[short] ?? {})) {
    if (kind === 'exact dependency') {
      if (!dependencies[library] || !/^\d+\.\d+\.\d+$/.test(dependencies[library]) || peers[library]) {
        problems.push(
          `${library} must be an exact dependency (x.y.z, no range) — the framework is tested against one version of it`,
        );
      }

      continue;
    }

    if (kind === 'dependency') {
      if (!dependencies[library])
        problems.push(`${library} must be a dependency (the one driver this package wraps — the app installs nothing else)`);
      else if (!/^\^\d+\.\d+\.\d+$/.test(dependencies[library]))
        problems.push(`dependencies.${library} is "${dependencies[library]}" — a caret range of the tested major (^6.2.1)`);
      if (dependencies[library] && peers[library]) problems.push(`${library} is a dependency and a peer — one or the other`);
      continue;
    }

    if (dependencies[library]) {
      problems.push(
        kind === 'peer'
          ? `${library} must stay a peer, not a dependency — the app and the framework share one instance; a dependency installs a second copy`
          : `${library} must stay an optional peer, not a dependency — one of several drivers; every app would install it`,
      );
    }

    if (!peers[library])
      problems.push(`${library} must be a${kind === 'optional peer' ? 'n optional' : ''} peer of this package`);
    else if (kind === 'optional peer' && !optional(library))
      problems.push(`${library} must be an optional peer (peerDependenciesMeta) — the app installs it only for that driver`);
  }

  for (const library of SHARED_LIBRARIES) {
    if (dependencies[library])
      problems.push(`${library} is a dependency — the app and the framework must share one instance of it: a peer`);
  }

  return problems;
}

const PINNED_FIELDS = ['dependencies', 'peerDependencies', 'optionalDependencies'] as const;

/** Every library the driver rule makes an exact dependency stands at the same version in all packages that list it — one version installs one copy. */
export function checkExactPins(packages: readonly FrameworkPackage[]): string[] {
  const problems: string[] = [];
  const libraries = new Set<string>();

  for (const rules of Object.values(DRIVER_RULE))
    for (const [library, kind] of Object.entries(rules)) if (kind === 'exact dependency') libraries.add(library);
  for (const library of libraries) {
    const versions = packages.flatMap((pkg) => {
      return PINNED_FIELDS.flatMap((field) => {
        const version = ((pkg.manifest[field] ?? {}) as Record<string, string>)[library];

        return version === undefined ? [] : [{ name: pkg.name, version }];
      });
    });

    if (new Set(versions.map((entry) => entry.version)).size > 1) {
      problems.push(
        `${library} must be the same exact version in every package: ${versions.map((entry) => `${entry.name} ${entry.version}`).join(', ')}`,
      );
    }
  }

  return problems;
}
