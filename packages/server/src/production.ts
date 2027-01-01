import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { PACKAGE_ENTRIES_FILE, type PackageEntries, parsePackageEntries, ssrEntryName, withCode } from '@marmeon/core/internal';
import type { SsrRender } from '@marmeon/http';
import { packageTemplate } from './documents.ts';
import { assetPreloads, baseOf, parseManifest, type ViteManifest } from './preloads.ts';
import { createDocumentRenderer, type EntryDocumentOptions, type PageRenderer } from './render.ts';

export interface ProductionOptions {
  root: string;
  /** Build output, relative to `root` (what `marmeon()` from `@marmeon/vite` writes). */
  clientDir?: string;
  /** The SSR bundle, relative to `root`. */
  ssrBundle?: string;
}

/** Loads the built template and SSR bundle once at boot. */
export async function createProductionRenderer({
  root,
  clientDir = 'dist/client',
  ssrBundle = 'dist/server/ssr.js',
}: ProductionOptions): Promise<PageRenderer> {
  const template = await readFile(join(root, clientDir, 'index.html'), 'utf8').catch((error: NodeJS.ErrnoException) => {
    throw error.code === 'ENOENT' ? new Error(`No production build in ${clientDir} — run \`marmeon build\` first.`) : error;
  });
  // Without a manifest (a build that turned it off) the documents preload nothing; one that cannot be read or parsed stops the boot.
  const manifest = await readFile(join(root, clientDir, '.vite/manifest.json'), 'utf8').then(
    (text) => parseManifest(parseJson(text), `${clientDir}/.vite/manifest.json`),
    (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    },
  );
  // Checked even without a manifest: a build whose base the server cannot serve would 404 every asset.
  const base = baseOf(template, manifest);
  const { render } = (await import(pathToFileURL(join(root, ssrBundle)).href)) as { render: SsrRender };

  // Without package entries this file is absent: one document, preloaded from every entry of the manifest.
  const entries = await readEntries(
    join(root, clientDir, PACKAGE_ENTRIES_FILE),
    `${clientDir}/${PACKAGE_ENTRIES_FILE}`,
    manifest,
  );
  const packages = new Map<string, EntryDocumentOptions>();
  const appEntry = entries === undefined ? undefined : 'index.html';

  if (entries !== undefined) {
    if (!Object.hasOwn(manifest!, 'index.html'))
      throw entryError(`${clientDir}/.vite/manifest.json has no chunk for index.html.`);
    for (const [namespace, client] of Object.entries(entries.entries)) {
      const bundle = join(dirname(ssrBundle), `${ssrEntryName(namespace)}.js`);
      const file = join(root, bundle);
      const found = await stat(file).then(
        (info) => info.isFile(),
        () => false,
      );

      if (!found) throw entryError(`${bundle} is missing for the package entry "${namespace}" — run \`marmeon build\` again.`);
      const { render: packageRender } = (await import(pathToFileURL(file).href)) as { render?: unknown };

      if (typeof packageRender !== 'function') throw entryError(`${bundle} does not export \`render\`.`);
      const pages = Object.fromEntries(Object.entries(entries.pages).filter(([view]) => view.startsWith(`${namespace}::`)));
      const preloads = assetPreloads(manifest!, { base, entry: client, pages });
      const document = packageTemplate({
        script: preloads.initial[0]!.href,
        preloads: preloads.initial.slice(1).map((preload) => preload.href),
        stylesheets: preloads.entryStylesheets,
      });

      packages.set(namespace, {
        template: () => document,
        ssr: () => packageRender as SsrRender,
        preloads,
        version: createHash('sha256').update(document).digest('hex').slice(0, 12),
      });
    }
  }

  return createDocumentRenderer({
    template: () => template,
    ssr: () => render,
    ...(manifest ? { preloads: assetPreloads(manifest, { base, ...(appEntry !== undefined ? { entry: appEntry } : {}) }) } : {}),
    // The built index.html names every hashed asset: it changes exactly when the assets do.
    version: createHash('sha256').update(template).digest('hex').slice(0, 12),
    ...(entries !== undefined ? { packages } : {}),
  });
}

function entryError(message: string): Error {
  return new Error(withCode('H16', message));
}

/** The package entries the build recorded, or `undefined` for a build without any. A file `parsePackageEntries` refuses stops the boot. */
async function readEntries(path: string, where: string, manifest: ViteManifest | undefined): Promise<PackageEntries | undefined> {
  const text = await readFile(path, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });

  if (text === undefined) return undefined;

  return parsePackageEntries(text, {
    where,
    hasChunk: manifest && ((key) => Object.hasOwn(manifest, key)),
    refuse: entryError,
  });
}

/** The parsed `text`, or `undefined` — which `parseManifest` then rejects with its message. */
function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
