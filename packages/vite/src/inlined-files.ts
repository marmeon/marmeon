import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, extname, join, resolve, sep } from 'node:path';
import { searchForWorkspaceRoot } from 'vite';
import { readings, walkFiles, type ServerCode } from './server-code.ts';

/** Vite's default `build.assetsInlineLimit`. */
const VITE_LIMIT = 4096;
/** How a file that Git LFS has not downloaded begins: Vite's own limit never inlines one. */
const LFS = Buffer.from('version https://git-lfs.github.com');

const PAYLOAD = /;base64,([A-Za-z0-9+/]+={0,2})/g;
const SVG_URL = 'data:image/svg+xml,';
/** An SVG that Vite wrote percent-encoded: it begins with `<`, ends with `>` and holds no double quote. */
const SVG_BODY = /data:image\/svg\+xml,(%3c[^"`\n]*%3e)/gi;
const SHEET_OR_MARKUP = /^\.(?:css|scss|sass|less|styl|stylus|pcss|postcss|sss|html?|shtml)$/;

/**
 * The images, fonts, audio and video an app is likely to hold, grouped as Vite's MIME table types their extensions (`ico`,
 * which it lacks, on its own). A copy elsewhere explains inlined content of these only.
 */
const MEDIA = [
  'png',
  'jpg jpeg jpe',
  'gif',
  'webp',
  'avif',
  'apng',
  'heic',
  'heif',
  'jxl',
  'svg svgz',
  'bmp dib',
  'tif tiff',
  'ico',
  'eot',
  'woff',
  'woff2',
  'ttf',
  'otf',
  'ttc',
  'mp3 mp2 mp2a mpga m2a m3a',
  'm4a mp4a',
  'oga ogg opus spx',
  'aac adts',
  'mid midi kar rmi',
  'wav',
  'weba',
  'mp4 mp4v mpg4',
  'mpeg mpg mpe m1v m2v',
  'mov qt',
  '3gp 3gpp',
  'webm',
  'ogv',
].map((group) => group.split(' '));

const mediaType = (path: string) => {
  const extension = extname(path).slice(1).toLowerCase();

  return MEDIA.find((group) => group.includes(extension))?.[0];
};

/** What two spellings of one SVG differ in: quotes, backslashes and whitespace. */
const bare = (text: string) => text.replace(/["'`\\\s]/g, '');

const codePoint = (hex: string, whole: string) => {
  const point = Number.parseInt(hex, 16);

  return point <= 0x10ffff ? String.fromCodePoint(point) : whole;
};

const unescapedCss = (text: string) =>
  text.replace(/\\([\da-f]{1,6})\s?|\\([^\n])/gi, (whole, hex: string | undefined, char: string) =>
    hex === undefined ? char : codePoint(hex, whole),
  );

const CONTROLS: Readonly<Record<string, string>> = { b: '\b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v' };

const unescapedJs = (text: string) =>
  text.replace(
    /\\u([\da-f]{4})|\\x([\da-f]{2})|\\([^\n])/gi,
    (whole, unicode: string | undefined, byte: string | undefined, char: string) => {
      const hex = unicode ?? byte;

      return hex === undefined ? (CONTROLS[char] ?? char) : codePoint(hex, whole);
    },
  );

/**
 * The forms a text of the output is searched in: as written, with the escapes of CSS resolved, with those of a JavaScript
 * string, and with both, for a style sheet that a chunk holds as a string.
 */
const forms = (text: string): readonly string[] => {
  const js = unescapedJs(text);

  return [bare(text), bare(unescapedCss(text)), bare(js), bare(unescapedCss(js))];
};

/**
 * The texts a file is searched for: as written, and as CSS reads it, because a CSS minifier reads a backslash of the file
 * (`C:\Users`) as an escape. Never as a JavaScript string reads it: no build step does that to a file.
 */
const needles = (text: string): readonly string[] => [bare(text), bare(unescapedCss(text))];

const includesForm = (haystack: readonly string[], needle: readonly string[]) =>
  needle.some((form) => form !== '' && haystack.some((text) => text.includes(form)));

/** Every `%XX` decoded once; a sequence that is none stays. */
const decoded = (text: string) =>
  text.replace(/(?:%[\da-f]{2})+/gi, (run) => Buffer.from(run.replaceAll('%', ''), 'hex').toString());

/** How `seen` records the text of an SVG, next to the base64 of every content. */
const seenForm = (form: string) => `svg:${form}`;

type Limit = number | ((file: string, content: Buffer) => boolean | undefined);

/**
 * `build.assetsInlineLimit` that keeps a server file a file of its own, so that its name refuses it, and otherwise answers
 * what Vite would answer with `limit`. The content of every client file it lets Vite inline goes into `seen`.
 */
export function inlineLimit(limit: Limit, code: ServerCode, seen: Set<string>): Exclude<Limit, number> {
  return (file, content) => {
    if (code.serverFile(file)) return false;
    const placeholder = content.length >= LFS.length && content.subarray(0, LFS.length).equals(LFS);
    const byDefault = content.length < VITE_LIMIT && !placeholder;
    const record = (inlines: unknown) => {
      if (!inlines) return;
      seen.add(content.toString('base64'));
      // Vite rewrites an SVG it inlines, so another one that differs in quotes or line ends gives the same URL.
      if (extname(file).toLowerCase() === '.svg') {
        for (const form of needles(content.toString())) seen.add(seenForm(form));
      }
    };

    if (typeof limit === 'function') {
      const answer = limit(file, content);

      record(answer ?? byDefault);

      return answer;
    }

    if (!(content.length < Number(limit))) return false;
    record(!placeholder);
    // Below Vite's default its own rule applies; above it, ours has to say yes for it.
    if (content.length < VITE_LIMIT) return undefined;

    return !placeholder;
  };
}

/** What the build puts into a `data:` URL, or a server file that may have gone into one. */
interface Carried {
  readonly payload?: string;
  readonly content?: Buffer;
  /** The texts an SVG is searched for: the needles of a file, or the forms of what the output holds. */
  readonly svg?: readonly string[];
}

/** A server file that files of the output carry as a `data:` URL. */
export interface Inlined {
  readonly rel: string;
  readonly server: NonNullable<ReturnType<ServerCode['serverFile']>>['server'];
  readonly fileNames: readonly string[];
}

export interface InlineCheck {
  readonly inlined: readonly Inlined[];
  /** Server folders that cannot be listed, while the output holds content that nothing explains. */
  readonly unlisted: readonly { readonly folder: string; readonly fileNames: readonly string[] }[];
}

export interface InlineInput {
  /** The chunks of the output, and its assets that may hold a `data:` URL. */
  readonly outputs: readonly { fileName: string; text: string }[];
  readonly code: ServerCode;
  readonly moduleIds: Iterable<string>;
  /** The files that the assets of the output were written from. */
  readonly assetSources: Iterable<string>;
  /** The source of a module that is no file on disk, as it was loaded: what Vite inlines into it later explains nothing. */
  readonly codeOf: (id: string) => string | null | undefined;
  readonly outDir: string;
  /** Set when the build publishes it. */
  readonly publicDir?: string | undefined;
  /** Takes what this check explains, too: a worker's bundle reaches the app's build as one asset, without its modules. */
  readonly seen: Set<string>;
}

/** The file on disk a module is read from; `undefined` for a virtual one. */
export const fileOf = (id: string): string | undefined => {
  const path = readings(id)[0];

  return path === undefined || id.startsWith('\0') || !existsSync(path) ? undefined : path;
};

const read = (path: string): Buffer | undefined => {
  try {
    return readFileSync(path);
  } catch {
    return undefined;
  }
};

const realOf = (path: string): string => {
  try {
    return realpathSync.native(path);
  } catch {
    return path;
  }
};

const sameBytes = (path: string, content: Buffer | undefined) => {
  try {
    return content !== undefined && statSync(path).size === content.length && read(path)?.equals(content) === true;
  } catch {
    return false;
  }
};

const holds = (text: string, { payload, svg }: Carried) =>
  (payload !== undefined && text.includes(payload)) ||
  (svg !== undefined && (includesForm(forms(text), svg) || includesForm(forms(decoded(text)), svg)));

/**
 * The server files that the output carries as `data:` URLs, and that nothing else explains: a URL that Vite inlines without
 * asking `assetsInlineLimit` (`?inline`, a library build) names no file, so it is judged by content. A match is explained by a
 * client file Vite inlined (`seen`), by a module of the graph or the source of a written asset that is no server file, or by a
 * file of `publicDir`. An image,
 * a font, audio or video is also explained by a copy elsewhere in the app or in an installed package, whether the browser
 * gets that copy or not. See docs/vite.md#server-files-among-the-assets.
 */
export function inlinedServerFiles(input: InlineInput): InlineCheck {
  const { outputs, code, codeOf, outDir, publicDir, seen } = input;
  const moduleIds = [...input.moduleIds];
  const assetSources = [...input.assetSources];
  const payloads = new Map<string, Set<string>>();
  const svgOutputs: { fileName: string; text: string; forms: readonly string[] }[] = [];

  for (const { fileName, text } of outputs) {
    for (const [, payload] of text.matchAll(PAYLOAD)) {
      const files = payloads.get(payload!) ?? new Set();

      payloads.set(payload!, files.add(fileName));
    }

    if (text.includes(SVG_URL)) svgOutputs.push({ fileName, text, forms: forms(decoded(text)) });
  }

  if (payloads.size === 0 && svgOutputs.length === 0) return { inlined: [], unlisted: [] };
  const padding = (payload: string) => (payload.endsWith('==') ? 2 : payload.endsWith('=') ? 1 : 0);
  const sizes = new Set([...payloads.keys()].map((payload) => Math.floor((payload.length * 3) / 4) - padding(payload)));
  const root = resolve(code.roots[0]!);
  // A server file is one under every name: a copy by another name of the same file explains nothing.
  const serverReals = new Set<string>();
  const servers: { path: string; hit: NonNullable<ReturnType<ServerCode['serverFile']>> }[] = [];
  const unlisted: string[] = [];
  const walk = walkFiles(root, (_, name) => name !== 'node_modules', {
    unlisted: (folder) => {
      // A folder is a server folder when a file in it would be a server file.
      if (code.serverFile(join(folder, 'file'))) unlisted.push(folder);
    },
  });

  for (const { path, real } of walk) {
    const hit = code.walkedFile(path, real);

    if (!hit) continue;
    serverReals.add(real);
    servers.push({ path, hit });
  }

  const isServer = (path: string, real = realOf(path)) => code.walkedFile(path, real) !== undefined || serverReals.has(real);

  /** Remembers explained content for the build that takes this one's output. */
  const explain = ({ payload, svg }: Carried) => {
    if (payload !== undefined) seen.add(payload);
    for (const form of svg ?? []) if (form !== '') seen.add(seenForm(form));
  };

  /** Whether the build itself publishes the content without a server file. */
  const built = (carried: Carried): boolean => {
    if (carried.payload !== undefined && seen.has(carried.payload)) return true;
    if (carried.svg?.some((form) => form !== '' && seen.has(seenForm(form)))) return true;
    const inFile = (path: string) =>
      !isServer(path) && (sameBytes(path, carried.content) || holds(read(path)?.toString() ?? '', carried));

    for (const id of moduleIds) {
      const path = fileOf(id);

      if (path === undefined) {
        const text = codeOf(id);

        if (typeof text === 'string' && holds(text, carried)) return true;
      } else if (inFile(path)) return true;
    }

    // A client file written as a file of its own may hold a data: URL itself.
    if (assetSources.some(inFile)) return true;

    if (publicDir !== undefined) {
      for (const { path } of walkFiles(publicDir, () => true)) if (sameBytes(path, carried.content)) return true;
    }

    return false;
  };

  /** Whether a copy of a media file, or a style sheet or HTML file that holds its URL, lies in the app or a package. */
  const copied = (carried: Carried, server: string): boolean => {
    const type = mediaType(server);

    if (type === undefined) return false;
    // Vite rewrites an SVG it inlines, so a copy of one may differ in quotes or line ends.
    const sameSvg = (path: string) => {
      if (carried.svg === undefined || extname(path).toLowerCase() !== '.svg') return false;
      const content = read(path);

      return content !== undefined && needles(content.toString()).some((form) => form !== '' && carried.svg!.includes(form));
    };
    const copy = (path: string, real: string) => {
      if (basename(path).startsWith('.') || isServer(path, real)) return false;
      if (mediaType(path) === type && (sameBytes(path, carried.content) || sameSvg(path))) return true;

      return SHEET_OR_MARKUP.test(extname(path).toLowerCase()) && holds(read(path)?.toString() ?? '', carried);
    };
    const generated = new Set([join(root, 'dist'), join(root, 'storage'), outDir]);
    const ownFolder = (path: string, name: string) =>
      name !== 'node_modules' && !name.startsWith('.') && !generated.has(path) && !existsSync(join(path, '.git'));

    for (const { path, real } of walkFiles(root, ownFolder)) if (copy(path, real)) return true;

    return inPackages(root, copy);
  };

  const inlined: Inlined[] = [];

  for (const { path, hit } of servers) {
    const isSvg = extname(path).toLowerCase() === '.svg';
    let size: number;

    try {
      size = statSync(path).size;
    } catch {
      continue;
    }

    if (!sizes.has(size) && !(isSvg && svgOutputs.length > 0)) continue;
    const content = read(path);

    if (content === undefined) continue;
    const carried: Carried = {
      content,
      payload: content.toString('base64'),
      ...(isSvg ? { svg: needles(content.toString()) } : {}),
    };
    const fileNames = new Set(payloads.get(carried.payload!));

    for (const output of svgOutputs) if (carried.svg && includesForm(output.forms, carried.svg)) fileNames.add(output.fileName);

    if (fileNames.size === 0) continue;

    if (built(carried) || copied(carried, path)) {
      explain(carried);
      continue;
    }

    inlined.push({ rel: hit.rel, server: hit.server, fileNames: [...fileNames] });
  }

  if (unlisted.length === 0) return { inlined, unlisted: [] };
  // Any content nothing explains may come from a folder nobody could list.
  const unexplained = new Set<string>();

  for (const [payload, fileNames] of payloads) {
    if (!built({ payload, content: Buffer.from(payload, 'base64') })) for (const name of fileNames) unexplained.add(name);
  }

  for (const output of svgOutputs) {
    for (const [, body] of output.text.matchAll(SVG_BODY)) {
      if (!built({ svg: forms(decoded(body!)) })) unexplained.add(output.fileName);
    }
  }

  return {
    inlined,
    unlisted: unexplained.size === 0 ? [] : unlisted.map((folder) => ({ folder, fileNames: [...unexplained] })),
  };
}

/**
 * Whether `copy` accepts a file of an installed package: of every `node_modules` from the app up to its workspace's root,
 * through links, and of the folder a linked package really lies in, where pnpm puts what that package depends on.
 */
function inPackages(root: string, copy: (path: string, real: string) => boolean): boolean {
  const workspace = resolve(searchForWorkspaceRoot(root));
  const folders = new Set<string>();

  for (let dir = root; ; dir = dirname(dir)) {
    folders.add(join(dir, 'node_modules'));
    if (dir === workspace || dirname(dir) === dir) break;
  }

  const once = new Set<string>();
  const marker = `${sep}node_modules${sep}`;
  const enter = (path: string, name: string) => {
    if (name.startsWith('.')) return false;
    const real = realOf(path);
    const at = real.lastIndexOf(marker);

    if (at !== -1) folders.add(real.slice(0, at + marker.length - 1));

    return true;
  };

  // A set takes what is added while it is read.
  for (const folder of folders) {
    for (const { path, real } of walkFiles(folder, enter, { once })) if (copy(path, real)) return true;
  }

  return false;
}
