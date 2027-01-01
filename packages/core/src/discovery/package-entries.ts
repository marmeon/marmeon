import { isNamespace } from './surface.ts';

/** Where the client build lists its package entries and pages, below its output directory (docs/vite.md#packages-with-an-entry). */
export const PACKAGE_ENTRIES_FILE = '.vite/marmeon-entries.json';

/** The format of the file; a reader refuses any other. */
const FORMAT = 1;

/** The package entries of a build, each with its key in the client build's manifest. */
export interface PackageEntries {
  /** Namespace → key of the package's client entry. */
  readonly entries: Readonly<Record<string, string>>;
  /** `<namespace>::<view>` → key of the page. */
  readonly pages: Readonly<Record<string, string>>;
}

/** The name of a package's entry in the server build, whose file is `<name>.js` beside the app's `ssr.js`. */
export function ssrEntryName(namespace: string): string {
  return `ssr-${namespace}`;
}

/** The text of {@link PACKAGE_ENTRIES_FILE}. */
export function packageEntriesText(listed: PackageEntries): string {
  const entries = Object.fromEntries(Object.entries(listed.entries).map(([namespace, client]) => [namespace, { client }]));

  return `${JSON.stringify({ format: FORMAT, entries, pages: listed.pages }, null, 2)}\n`;
}

/**
 * The package entries in `text`. Refused are text that is no JSON, an unknown `format`, a value of the wrong type, a namespace that is
 * none, a page of a namespace without an entry and a key the manifest lacks. A field it does not know is ignored.
 */
export function parsePackageEntries(
  text: string,
  check: {
    /** The file, as the messages name it. */
    readonly where: string;
    /** Whether the build's manifest has a chunk at `key`; `undefined` for a build without a manifest, which is refused. */
    readonly hasChunk: ((key: string) => boolean) | undefined;
    /** The error for a message. */
    readonly refuse: (message: string) => Error;
  },
): PackageEntries {
  const { where, hasChunk, refuse } = check;
  const invalid = () =>
    refuse(
      `${where} is not a list of package entries this server reads — run \`marmeon build\` again with the same version of Marmeon.`,
    );
  let json: unknown;

  try {
    json = JSON.parse(text);
  } catch {
    throw invalid();
  }

  if (typeof json !== 'object' || json === null || Array.isArray(json)) throw invalid();
  const { format, entries, pages } = json as Record<string, unknown>;

  if (format !== FORMAT) throw invalid();
  if (!isRecord(entries) || !isRecord(pages)) throw invalid();
  if (!hasChunk) throw refuse(`${where} needs the build's .vite/manifest.json, which is missing.`);
  const clients: Record<string, string> = {};

  for (const [namespace, entry] of Object.entries(entries)) {
    const client = isRecord(entry) ? entry.client : undefined;

    if (!isNamespace(namespace) || typeof client !== 'string') throw invalid();
    if (!hasChunk(client))
      throw refuse(
        `${where} names a client entry for "${namespace}" that .vite/manifest.json does not have — run \`marmeon build\` again.`,
      );
    clients[namespace] = client;
  }

  const keys: Record<string, string> = {};

  for (const [view, key] of Object.entries(pages)) {
    const at = view.indexOf('::');

    if (at === -1 || typeof key !== 'string' || !Object.hasOwn(clients, view.slice(0, at))) throw invalid();
    if (!hasChunk(key))
      throw refuse(`${where} lists a page that .vite/manifest.json does not have — run \`marmeon build\` again.`);
    keys[view] = key;
  }

  return { entries: clients, pages: keys };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
