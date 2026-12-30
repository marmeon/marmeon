import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Container, Key, ServiceProviderClass } from '@marmeon/core';
import { escapeHtml } from './html.ts';
import { compose, MailError } from './mailer.ts';
import type { Address, Mailable, MailMessage } from './message.ts';

/** What a mail's `static preview()` gets: the container (a fresh scope) and the locale asked for (`?locale=de`). */
export interface MailPreviewContext {
  make<T>(key: Key<T>): T;
  /** The `locale` of the preview's URL — pass it to `Translators.for()`; undefined: the app's default. */
  readonly locale: string | undefined;
}

/**
 * Something the preview page can show: a mail class with `static preview()`, or an object with `preview()`. See
 * `docs/mail.md#previews-of-a-package`.
 */
export interface MailPreview {
  readonly preview: (context: MailPreviewContext) => Mailable | Promise<Mailable>;
}

/** What a provider declares in `static mailPreviews`. See `docs/mail.md#previews-of-a-package`. */
export interface PackageMailPreviews {
  /** The name in the package's `package.json` (`@acme/board`): it stands in the previews' names and URLs. */
  readonly package: string;
  /**
   * By the name shown: an ASCII letter, then ASCII letters, digits, `-` and `_`. The preview page calls a loader when that preview is opened,
   * in development only.
   */
  readonly mails: Readonly<Record<string, () => Promise<MailPreview>>>;
}

/**
 * A mail class with sample data — `static preview()` builds an instance (factory data: `make()`, never `create()`),
 * shown under `/_marmeon/mail/<module>/<Class>` in development. See `docs/mail.md#previews`.
 */
export interface PreviewableMail extends MailPreview {
  readonly name: string;
}

/** The previewable mails of an app: `modules/<module>/mail/*.ts`, every exported class with `static preview()` — by `<module>/<Class>`. */
export async function findMailPreviews(root: string): Promise<Map<string, PreviewableMail>> {
  const found = new Map<string, PreviewableMail>();
  const modules = await readdir(join(root, 'modules'), { withFileTypes: true }).catch(() => []);

  for (const module of modules.filter((entry) => entry.isDirectory()).sort((a, b) => a.name.localeCompare(b.name))) {
    const dir = join(root, 'modules', module.name, 'mail');
    const files = (await readdir(dir, { withFileTypes: true }).catch(() => [])).filter(
      (entry) => entry.isFile() && entry.name.endsWith('.ts') && !/\.(test|type-test|d)\.ts$/.test(entry.name),
    );

    for (const file of files.sort((a, b) => a.name.localeCompare(b.name))) {
      const exports = (await import(pathToFileURL(join(dir, file.name)).href)) as Record<string, unknown>;

      for (const value of Object.values(exports)) {
        if (typeof value !== 'function') continue;
        const mail = value as unknown as PreviewableMail;

        if (typeof mail.preview === 'function') found.set(`${module.name}/${mail.name}`, mail);
      }
    }
  }

  return found;
}

// The pattern of a package name in core's discovery.
const PACKAGE_NAME = /^(@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/i;
const PREVIEW_NAME = /^[A-Za-z][A-Za-z0-9_-]*$/;
const LOADER_EXAMPLE = "() => import('./InviteMail.ts').then((module) => module.InviteMail)";

/** A preview a provider offers: who offered it (for messages) and what loads it. */
interface PackagePreview {
  readonly provider: string;
  readonly load: () => Promise<MailPreview>;
}

/** The name a message gives a provider: a class can declare a `name` of its own, of any type, or one that throws. */
function providerLabel(Provider: ServiceProviderClass): string {
  try {
    const name: unknown = Provider.name;

    if (typeof name === 'string' && name !== '') return name;
  } catch {
    // Named like a provider without a name.
  }

  return 'a provider';
}

/**
 * The previews of the providers' `static mailPreviews`, by `<package>/<Name>`, and what is wrong with the rest. No loader is called here;
 * a record it cannot use is reported in `problems` instead of thrown.
 */
function packageMailPreviews(providers: readonly ServiceProviderClass[]): {
  previews: ReadonlyMap<string, PackagePreview>;
  problems: readonly string[];
} {
  const previews = new Map<string, PackagePreview>();
  const twice = new Map<string, string[]>();
  const problems: string[] = [];
  // A subclass inherits the static: the same provider class or record object counts once.
  const seen = new Set<unknown>();

  for (const Provider of providers) {
    if (seen.has(Provider)) continue;
    seen.add(Provider);
    const label = providerLabel(Provider);
    const at = `static mailPreviews of ${label}`;

    try {
      const record = Provider.mailPreviews as unknown;

      if (record === undefined) continue;

      if (typeof record !== 'object' || record === null) {
        problems.push(`${at} must be an object: { package: '@acme/board', mails: { InviteMail: ${LOADER_EXAMPLE} } }.`);
        continue;
      }

      if (seen.has(record)) continue;
      seen.add(record);

      const { package: name, mails } = record as { package?: unknown; mails?: unknown };

      if (typeof name !== 'string' || name.length > 214 || !PACKAGE_NAME.test(name)) {
        problems.push(`${at}: package must be the name in its package.json, such as '@acme/board'.`);
        continue;
      }

      const entries = typeof mails === 'object' && mails !== null && !Array.isArray(mails) ? Object.entries(mails) : [];

      // A `Map` or an instance with methods has no own entries: it would offer nothing and say nothing.
      if (entries.length === 0) {
        problems.push(`${at}: mails must be an object of loaders by name, such as { InviteMail: ${LOADER_EXAMPLE} }.`);
        continue;
      }

      for (const [mail, load] of entries) {
        if (!PREVIEW_NAME.test(mail)) {
          problems.push(
            `${at}: the mail name ${JSON.stringify(mail)} must start with an ASCII letter and hold only ASCII letters, digits, "-" and "_".`,
          );
          continue;
        }

        if (typeof load !== 'function') {
          problems.push(`${at}: "${mail}" must be a function that loads the mail, such as ${LOADER_EXAMPLE}.`);
          continue;
        }

        const key = `${name}/${mail}`;
        const owners = twice.get(key);
        const first = previews.get(key);

        if (owners) owners.push(label);
        else if (first) {
          previews.delete(key);
          twice.set(key, [first.provider, label]);
        } else previews.set(key, { provider: label, load: load as PackagePreview['load'] });
      }
    } catch {
      problems.push(`${at} cannot be read: reading it threw. Make it a plain object: { package, mails }.`);
    }
  }

  for (const [key, owners] of twice)
    problems.push(`"${key}" is offered by ${owners.join(' and ')}. None of them is shown: give each preview a name of its own.`);

  return { previews, problems };
}

const LOCALE = /^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8}){0,3}$/;

/**
 * The preview pages — only ever registered with `NODE_ENV=development`. The HTML is shown in a sandboxed frame (no script
 * of a template runs), and a name finds one of the mails found under `modules/<module>/mail` or one a provider offers in
 * `static mailPreviews` — never a file path from the URL. See `docs/mail.md#previews`.
 */
export class MailPreviews {
  readonly #root: string;
  readonly #container: Container;
  readonly #from: Address;
  readonly #providers: readonly ServiceProviderClass[];
  #found: Promise<Map<string, PreviewableMail>> | undefined;
  #offered: ReturnType<typeof packageMailPreviews> | undefined;

  constructor(root: string, container: Container, from: Address, providers: readonly ServiceProviderClass[]) {
    this.#root = root;
    this.#container = container;
    this.#from = from;
    this.#providers = providers;
  }

  /** The app's own previews, found on first use (`marmeon dev` restarts on a change). */
  all(): Promise<Map<string, PreviewableMail>> {
    this.#found ??= findMailPreviews(this.#root);

    return this.#found;
  }

  #packages(): ReturnType<typeof packageMailPreviews> {
    this.#offered ??= packageMailPreviews(this.#providers);

    return this.#offered;
  }

  async index(): Promise<Response> {
    const link = (name: string, path: string) => `<li><a href="/_marmeon/mail/${escapeHtml(path)}">${escapeHtml(name)}</a></li>`;
    const items = [...(await this.all()).keys()].map((name) => link(name, name));
    const { previews, problems } = this.#packages();
    const offered = [...previews.keys()].sort().map((key) => link(key, `packages/${key}`));
    let body = items.length > 0 ? `<ul>${items.join('')}</ul>` : '';

    if (items.length === 0 && offered.length === 0)
      body = '<p>No mail has a <code>static preview()</code> yet (<code>modules/&lt;module&gt;/mail/*.ts</code>).</p>';
    if (offered.length > 0) body += `<h2>Packages</h2><ul>${offered.join('')}</ul>`;
    if (problems.length > 0)
      body += `<h2>Problems</h2><ul>${problems.map((problem) => `<li>${escapeHtml(problem)}</li>`).join('')}</ul>`;

    return page('Mail previews', `<h1>Mail previews</h1>${body}`);
  }

  /** One of the app's mails, by `<module>/<Class>`. */
  async show(name: string, url: URL): Promise<Response> {
    const Mail = (await this.all()).get(name);

    return Mail ? this.#render(name, Mail, url) : notFound();
  }

  /** A mail a provider offers, by `<package>/<Name>`: its loader is called here and nowhere else. */
  async showPackage(name: string, url: URL): Promise<Response> {
    const offered = this.#packages().previews.get(name);

    if (!offered) return notFound();
    const subject = `The mail preview "${name}" of ${offered.provider}`;
    let loaded: Partial<MailPreview> | undefined;

    try {
      loaded = await offered.load();
    } catch (cause) {
      throw new MailError(`${subject} cannot be loaded.`, { cause });
    }

    if (typeof loaded?.preview !== 'function') {
      throw new MailError(
        `${subject} has no preview(). Its loader must resolve to the mail class or an object with preview(), such as ${LOADER_EXAMPLE}.`,
      );
    }

    return this.#render(name, loaded as MailPreview, url);
  }

  async #render(name: string, preview: MailPreview, url: URL): Promise<Response> {
    const wanted = url.searchParams.get('locale');
    const locale = wanted !== null && LOCALE.test(wanted) ? wanted : undefined;
    const scope = this.#container.createScope();
    const message = await compose(await preview.preview({ make: (key) => scope.make(key), locale }), this.#from);

    // The HTML alone, in a tab of its own: sandboxed by its CSP like the frame — no script of the template runs on this origin.
    if (url.searchParams.has('raw'))
      return new Response(message.html, {
        headers: {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
          'content-security-policy': 'sandbox',
        },
      });
    if (url.searchParams.has('text'))
      return new Response(message.text, {
        headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
      });

    return page(
      `${name} — mail preview`,
      header(name, message, locale) +
        `<iframe sandbox title="${escapeHtml(message.subject)}" srcdoc="${escapeHtml(message.html)}"></iframe>`,
    );
  }
}

function notFound(): Response {
  return new Response('No such mail preview.', {
    status: 404,
    headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
  });
}

function header(name: string, message: MailMessage, locale: string | undefined): string {
  const list = (addresses: MailMessage['to']) =>
    addresses.map((to) => escapeHtml(to.name ? `${to.name} <${to.address}>` : to.address)).join(', ');
  const query = locale ? `&locale=${encodeURIComponent(locale)}` : '';
  const rows = [
    ['Subject', escapeHtml(message.subject)],
    ['From', list([message.from])],
    ['To', list(message.to)],
    ...(message.cc.length > 0 ? [['Cc', list(message.cc)]] : []),
    ...(message.attachments.length > 0
      ? [['Attachments', message.attachments.map((attachment) => escapeHtml(attachment.filename)).join(', ')]]
      : []),
  ];

  return (
    `<p><a href="/_marmeon/mail">All previews</a> · <a href="?text${query}">Text</a> · <a href="?raw${query}">HTML only</a></p>` +
    `<h1>${escapeHtml(name)}</h1><table>${rows.map(([label, value]) => `<tr><th>${label}</th><td>${value}</td></tr>`).join('')}</table>`
  );
}

function page(title: string, body: string): Response {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(title)}</title>
<style>:root{color-scheme:light}body{font:14px/1.5 system-ui,sans-serif;margin:0 auto;max-width:960px;padding:16px;background:#fff;color:#111}a{color:#1d4ed8}th{text-align:left;padding-right:12px;color:#555}iframe{width:100%;height:75vh;border:1px solid #ccc;border-radius:6px;margin-top:12px;background:#fff}</style>
</head><body>${body}</body></html>`;

  return new Response(html, {
    headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'content-security-policy': PREVIEW_CSP },
  });
}

/**
 * The preview page's own policy — an app's `contentSecurityPolicy()` leaves it alone: no script at all, its inline style
 * and the mail's (the `srcdoc` frame inherits this policy), images and fonts as a mail client loads them, framed only here.
 */
const PREVIEW_CSP = [
  "default-src 'none'",
  "style-src 'unsafe-inline'",
  'img-src data: http: https:',
  'font-src data: http: https:',
  "frame-src 'self'",
  "form-action 'none'",
  "base-uri 'none'",
  "frame-ancestors 'self'",
].join('; ');
