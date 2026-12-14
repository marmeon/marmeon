# Localization

## Introduction

`@marmeon/i18n` translates your app. Each module keeps its texts in one TypeScript file per language, and the English file is
the source: the compiler checks every key and every placeholder against it, without generated code. A request speaks the
language of its visitor, and a page renders from the same files on the server and in the browser.

```ts title="modules/notes/lang/en.ts"
const en = {
  title: 'Notes',
  count: '{count, plural, =0 {No notes yet} one {# note} other {# notes}}',
  saved: 'Saved {title}.',
} as const;

export default en;

declare module '@marmeon/i18n/messages' {
  interface Translations {
    notes: typeof en;
  }
}
```

On the server, the injected `Translator` speaks the request's language. In a view, `useTranslation()` of `@marmeon/react` does:

```ts
this.#translator.get('notes.count', { count: 3 }); // "3 notes"
```

```tsx
const t = useTranslation('notes');
return <h1>{t('count', { count: notes.length })}</h1>;
```

Every new app has the package, with English and German texts for the framework's own messages.

## Language files

A module's texts live in `modules/<module>/lang/<locale>.ts`, and their namespace is the module's name. App-wide texts live in
`lang/<locale>.ts`, under the namespace `app`. A key is the namespace and the path: `notes.count`, `app.sign_out`. The namespace
`marmeon` belongs to the framework, and a module of that name fails the start.

A file default-exports strings, nested in objects as deep as you like. A key may not contain a dot. Every file is parsed when the
app starts, and a message that is malformed fails the start with its key and file:

```text
[marmeon:S5] Message notes.saved in /srv/app/modules/notes/lang/en.ts is malformed: Unclosed placeholder {title at position 12 of "Saved {title"
```

The English file is the source of the types. Declare it in `Translations` and keep `as const`: the texts as types are what
give the placeholders their types, so `{count, plural, …}` takes a number. Another language is checked against it:

```ts title="modules/notes/lang/de.ts"
import type { Messages } from '@marmeon/i18n/messages';
import type en from './en.ts';

export default {
  title: 'Notizen',
  count: '{count, plural, =0 {Noch keine Notizen} one {# Notiz} other {# Notizen}}',
  saved: '{title} gespeichert.',
} satisfies Messages<typeof en>;
```

`satisfies Messages<typeof en>` asks for every key of the English file and nothing more, and each text must keep the source's
placeholders. The app loads the files of every locale in `APP_LOCALES`, or of every locale it has files for when the variable is
not set. Files of other locales are skipped.

### The framework's texts

The framework's texts, under the namespace `marmeon`, come in English and German: the status pages, the CSRF and rate-limit
errors, and the message of every validation rule. Each package also keeps its English text in its code, for apps without this
package.

`lang/marmeon/<locale>.ts` rewords them or adds a language. Name only the texts to change; every other text stays the framework's:

```ts
// lang/marmeon/en.ts
import type { FrameworkTexts, MessageOverrides } from '@marmeon/i18n/messages';

export default {
  status: { '404': 'Nothing here' },
} satisfies MessageOverrides<FrameworkTexts>;
```

A language the framework does not ship (`lang/marmeon/fr.ts`) holds the texts of its own and falls back like any message, to `APP_FALLBACK_LOCALE` (English by default), for the rest. Like
any language file it counts as supported without `APP_LOCALES`, and is skipped when `APP_LOCALES` leaves it out. To translate every
text, write `satisfies Messages<FrameworkTexts>` instead; it asks for all of the keys.

The files are checked when the app starts. A key the framework's texts do not have, or a text that leaves out a placeholder of the
framework's (`{max}` in `validation.max.number`), stops the start with `S6`; a syntax error is `S5`. A text may reword and reorder
everything around the placeholders, but not leave one out. Placeholders are filled as in the framework's own texts,
and the result is plain text: render it as text, never as HTML. Only `lang/marmeon/` holds these files; a module named `marmeon`
is refused.

`marmeon publish @marmeon/i18n --only=lang` writes the framework's English and German texts into `lang/marmeon/` as a start: change what you need, delete what
you keep, copy `en.ts` to `fr.ts` to translate. The files carry the `satisfies MessageOverrides<FrameworkTexts>` above, so the start is checked like
any file of yours. A file that is already there stays as it is (the command says so) unless you pass `--force`, which replaces it; a link in its place is
refused, and so is a `lang/marmeon` that is not a real directory. The files are recorded in `marmeon-stubs.json`. Without a package the command lists
what is published and, at a terminal, asks. `--check` is for migrations only: the language files you published are yours.

### Texts of a package

A package that declares a `namespace` and `lang` in its `package.json` ships texts of its own (see [Pages of a package](package-pages.md#pages-of-a-package)).
They load with the app's, under the package's namespace: a package with the namespace `status` and `lang/en.js` gives `status.title`
and so on, in every locale the package has a file for. The package's English file declares its keys in `Translations` itself, as a
module's does, so `t('title')` of `useTranslation('status')` is typed without anything in the app.

The app rewords them key by key in `lang/<namespace>/<locale>.ts`, as `lang/marmeon/<locale>.ts` rewords the framework's. Name only the texts to
change; every other text stays the package's:

```ts title="lang/status/en.ts"
import type { MessageOverrides } from '@marmeon/i18n/messages';
import type en from '@acme/status-board/lang/en';

export default {
  title: 'Health',
} satisfies MessageOverrides<typeof en>;
```

`satisfies MessageOverrides<typeof en>` rejects a key the package does not have, and most texts that leave out a placeholder. The type check of
placeholders is approximate (`{names}` passes where the package has `{name}`); the check when the app starts, below, is the exact one.

- A locale the package has: the file is checked when the app starts against the package's English texts, or, when it has no
  English one, its keys against all of the package's files and its placeholders against the file of that locale (a key that file lacks keeps the app's placeholders).
  A key the package does not have, or a text that leaves out a placeholder of the package's, stops the start with `S6`; a syntax error is `S5`.
- A locale the package lacks (`lang/status/fr.ts` for a package with English and German): the file is a translation of its own, and keys it leaves out fall back like any
  message, to `APP_FALLBACK_LOCALE`. The start checks that every key exists in one of the package's files (`S6` otherwise), not the placeholders;
  `satisfies Messages<typeof en>` asks for every key and every placeholder of the English texts, which is stricter than the start.
- A file for a locale outside `APP_LOCALES` is skipped, and so is a file whose name is no language tag. A folder `lang/<x>/` for a namespace no package has texts for is ignored.
- The spelling of a locale does not matter: `lang/status/DE.ts` rewords the package's `de.js`. A package with two files for one locale (`de.js` and `DE.js`) stops the start when the app supports that locale, with both paths.

A package's namespace and a module of the app cannot both hold texts: if `modules/status/lang/` and a package with the namespace `status` and `lang` both
have files, the start fails with `S7`. Rename the module, and reword the package's texts in `lang/status/` instead. A module with a package's
namespace and a package that ships no texts is no conflict.

### In the browser

The browser gets a package's texts through a virtual module, merged the way the server merges them: the package's file with the app's
`lang/<namespace>/<locale>.ts` laid over it key by key, so a key the locale's file has shows the same text on both sides (a key it leaves
out falls back on the server only, see below). Where they go depends on the package:

- A package **with an entry** (see [Pages of a package](package-pages.md#pages-of-a-package)): `virtual:marmeon/lang/<namespace>` holds them, and only its entry
  loads that module. A page of the app, and any other entry, never loads them, so texts meant for an admin area stay out of the public bundle.
  The entry hands them to the loader: `createMessageLoader(lang)` with `import lang from 'virtual:marmeon/lang/status'`. A namespace that no package declares with an entry is a build error.
- A package **without an entry**: its texts are part of the app's `virtual:marmeon/lang`, next to the app's own.

Both modules key their files `modules/<namespace>/lang/<locale>.ts`, so a loader for several modules takes the spread of them:
`createMessageLoader({ ...appLang, ...statusLang })`. The browser reads the texts under the browser's conditions, so a package's `lang` subpath needs a target for them (the one the server uses
does, as long as it names no `node`-only file). The package's client entry, views and `lang` are resolved the same way; only its server entry may have a target for the server alone.
A package with an entry but no `lang` has no `virtual:marmeon/lang/<namespace>`.
The loader finds the files of a locale in any spelling, as the server does. Like every language file, it reads one file of a namespace per locale: a text a locale's file leaves out is not
filled in from the fallback locale in the browser, so a translation of a package's texts should name every key.

## Messages

A message is text with placeholders, in a subset of ICU's message format. It is parsed once and formatted with `Intl`:

| Syntax | Takes |
| --- | --- |
| `{name}` | A value. Numbers and dates are formatted for the locale. |
| `{n, number}`, `{n, number, integer}`, `{n, number, percent}` | A number. |
| `{d, date}`, `{d, date, short}`, … `medium`, `long`, `full`; `{t, time, …}` | A `Date`, a timestamp or an ISO string. |
| `{count, plural, =0 {none} one {# item} other {# items}}` | A number. `#` is the number. |
| `{n, selectordinal, one {#st} two {#nd} few {#rd} other {#th}}` | A number. |
| `{kind, select, link {…} other {…}}` | A string. |

Branches nest, and a `select` inside a `plural` keeps `#`. `plural`, `selectordinal` and `select` need an `other` branch. A
literal brace is `'{'` and an apostrophe `''`, while a lone apostrophe, as in "it's", is just itself. `offset:`, number
skeletons and placeholder types other than those in the table are not supported. A value that is missing at runtime leaves its
placeholder visible, `{name}`, instead of failing.

> [!WARNING]
> A formatted message is plain text. Render it as text, never as HTML: markup in a message or in a value stays as written, and
> React escapes it. Never put a translated text through `dangerouslySetInnerHTML`.

## On the server

The `Translator` is scoped to the request: two requests never share one, and each speaks its own visitor's language. Inject it
like any service:

```ts title="modules/notes/controllers/StoreNoteController.ts"
import type { Authenticated } from '@marmeon/auth';
import { Controller, defineRequest, type ContextOf } from '@marmeon/http';
import { Translator } from '@marmeon/i18n';
import { rules as r } from '@marmeon/validation';
import { NoteRepository } from '../NoteRepository.ts';

export const StoreNoteRequest = defineRequest({
  schema: r.object({ title: r.string().trim().required().max(200) }),
});

export class StoreNoteController extends Controller {
  static request = StoreNoteRequest;

  readonly #notes: NoteRepository;
  readonly #translator: Translator;

  constructor(notes: NoteRepository, translator: Translator) {
    super();
    this.#notes = notes;
    this.#translator = translator;
  }

  async handle(ctx: ContextOf<typeof StoreNoteRequest> & Authenticated) {
    await this.#notes.insert({ user_id: ctx.user.id, title: ctx.body.title, body: '' });
    return this.back().flash('toast', { kind: 'success', message: this.#translator.get('notes.saved', { title: ctx.body.title }) });
  }
}
```

- **`get(key, params)`** returns the message in the translator's locale, else in its language (`de-AT` falls back to `de`), else
  in `APP_FALLBACK_LOCALE`, formatted for the locale it was found in. When no locale has the key, it returns the key.
- **Keys are checked.** `get('notes.titel')` is a compile error that names the namespace and suggests keys nearby. A value for a
  placeholder that is missing, misspelt or of the wrong type is a compile error too.
- **`forLocale(locale)`** gives a translator fixed to another supported locale, for a text meant for someone else. An unknown
  locale keeps this translator's.
- **`has(key)`** says whether a key exists, `locale` is the translator's locale, `locales` the supported ones with the default
  first, and `format` formats numbers and dates, as [formatting](#formatting) shows.

A route's `authorize` check and `afterAuthorize` hook take it from `resolve`: `resolve(Translator)` gives the request's translator, and
a `RequestLocale.use()` before it in the same hook or an earlier one changes the language it speaks (see
[after the checks](routing.md#after-the-checks)).

Outside a request, in a job or a command, each of which has a scope of its own, the `Translator` speaks `APP_LOCALE`. It cannot be
resolved from the root container, since it is scoped. Use `Translators` there.

Validation messages are translated into the request's language as well. A request's `messages` and `attributes` name your own
keys, and `trans(key, params)` gives a rule a checked key of its own. The [validation](validation.md#messages) page explains them.

## `Translators`: any language, anywhere

`Translators` is a service of the whole app that hands out a translator for any locale. A job, a command, a scheduled task, a
queued listener or a notification injects it. Whoever a text is for, a mail or a notification, decides its language, never the
request that caused it:

```ts title="modules/auth/verification.ts"
import { EmailVerification } from '@marmeon/auth';
import { Translators } from '@marmeon/i18n';
import { Mailer } from '@marmeon/mail';
import { AppConfig } from '../../config/app.ts';
import { VerifyEmailMail } from './mail/VerifyEmailMail.ts';
import type { User } from './users.ts';

export class VerificationMailer {
  readonly #verification: EmailVerification;
  readonly #mailer: Mailer;
  readonly #app: AppConfig;
  readonly #translators: Translators;

  constructor(verification: EmailVerification, mailer: Mailer, app: AppConfig, translators: Translators) {
    this.#verification = verification;
    this.#mailer = mailer;
    this.#app = app;
    this.#translators = translators;
  }

  async send(user: User): Promise<void> {
    const mail = new VerifyEmailMail(user, this.#verification.link(user, { base: this.#app.url }), this.#translators.for(user.locale));
    await this.#mailer.queue(mail, { queue: 'mail' });
  }
}
```

`for(locale)` takes the supported locale the value names, in the app's spelling, so `DE` is `de`. Anything else, `null`
included, gets `APP_LOCALE`: never a locale the app does not have. `default` is the translator of `APP_LOCALE`, and `locales`
the supported locales. The [mail](mail.md#the-recipients-language) and [notifications](notifications.md#recipients) pages use it.

## The request's locale

The `SetLocale` middleware of the `web` group picks the request's locale, after the session starts and before the CSRF check, so
its errors are translated too. With only one supported locale there is nothing to choose, and every request speaks it. With more,
it takes the first supported locale of:

1. the URL's, on a [localized route](#the-locale-in-the-url) only;
2. the session's `locale`, a language switcher's choice;
3. the signed-in user's, through `LocalePreference`;
4. the browser's `Accept-Language`, by quality, then by order. `de-AT` falls back to `de`, and `de` matches the first supported
   `de-…`;
5. `APP_LOCALE`.

The default `LocalePreference` knows no user. The starter kit binds one in its provider that reads the account's stored language:

```ts
container.scoped(LocalePreference, (c) => ({ preferredLocale: async () => (await c.make(Auth).user())?.locale }));
```

A value from a session, a header or a form becomes a locale only when it names a supported one, and then in the app's spelling.
So what reaches `<html lang>`, the page and the browser's language files is always one of your locales, never a path or markup.
Every response of the `web` group carries `Content-Language`. With more than one supported locale, a route that is not localized
also carries `Vary: accept-language`, so a cache keeps the languages apart. But the chosen locale lives in the session (a guest's
is gone when the browser closes), so a shared cache must not store such pages per URL: put the locale into the URL with
[a localized route](#the-locale-in-the-url). Routes of the `api` group pass no `SetLocale`: their `Translator` speaks
`APP_LOCALE`. The page carries its `locale` and the fallback locale, never the messages: the browser loads those itself.

`Locales` is a service of the whole app: `default`, `fallback`, `supported` with the default first, `explicit` for whether
`APP_LOCALES` names them, `unprefixed`, the locale whose localized pages have no prefix (the default with `APP_LOCALE_PREFIX=false`,
else `undefined`), and `find(value)`, which returns the supported locale a value names, or `undefined`.

### A page in the language of a record

Some pages have a language of their own: the event a visitor reads is held in German, whatever the visitor's browser says. A
route sets it once the record is bound, in an [`afterAuthorize`](routing.md#after-the-checks) hook:

```ts title="modules/events/routes.ts"
import { RequestLocale } from '@marmeon/i18n';

Route.authorize(everyone)
  .bind('event', EventRepository, { public: true })
  .afterAuthorize((ctx, resolve) => {
    resolve(RequestLocale).use(ctx.params.event.locale);
  })
  .get('/events/:event', ShowEventController);
```

From then on the request speaks that language: the `Translator` of the controller, the messages of a failed form, `<html lang>`,
the page's `locale`, dates and numbers, mails written with the request's translator, and the `Content-Language` header. The
visitor's own choice (the session, the account) is not touched, and the next request starts from it again.

`negotiated` reads what `SetLocale` chose before any `use()`: the visitor's language, or the URL's on a localized route. It is
`undefined` on a route that `SetLocale` does not run for, such as one of the `api` group. Read it when a message belongs to the
visitor's next page and not to the record, such as a flash message after a form:

```ts
const visitorLocale = resolve(RequestLocale).negotiated;
```

`use()` returns `true` when it set the language. A locale that is not supported, `null` or `undefined` (an event without a
language) changes nothing and returns `false`, so the visitor's language stays. The spelling is the app's own, like everywhere
else. `afterAuthorize` runs after the bindings and the checks, so the answer to a request they refuse (a 404, a 403) is in the language
that held before, and tells a stranger nothing about the record.

Call `use()` only once every decision is made: never in a binder or a check, since a 404 or 403 they cause would speak the
record's language. On a route that decides in `handle` (a `Gate` call, the `authorize` of a table), call it in the controller after
that check, not in `afterAuthorize`.

The route keeps `Vary: accept-language`: a visitor without a record still reads by the browser's languages.

A [localized route](#the-locale-in-the-url) cannot use it. Its URL names the locale, so `use()` throws there.

The language has to be known before the schema runs, so it cannot come from the body of the form it is posted with. A hook gets
the context, not the body: a `locale` field of a posted form reaches the checks of your controller, but the messages of a failed
schema have been written in the request's language by then. When a form's schema errors must speak the record's or the guest's
language, put the language into the address and read it in the hook:

```ts title="modules/registration/routes.ts"
import { defineRoutes, everyone } from '@marmeon/http';
import { RequestLocale } from '@marmeon/i18n';
import { SubmitRegistrationController } from './controllers/SubmitRegistrationController.ts';

export default defineRoutes((Route) => {
  Route.authorize(everyone)
    .afterAuthorize((ctx, resolve) => {
      // An unsupported or missing value changes nothing: the visitor's language stays.
      resolve(RequestLocale).use(new URL(ctx.request.url).searchParams.get('lang'));
    })
    .post('/register', SubmitRegistrationController);
});
```

The form posts to `/register?lang=de`. Any value of `lang` becomes a locale only when it names a supported one.

### The locale in the URL

A route under [`Route.localized()`](routing.md#routes-under-a-locale) speaks the locale of its URL: `/de/about` is in German
whatever the session and the browser say, and `/en/about` in English. One URL is one language, so nothing about the visitor
decides the answer and a response of such a route carries `Content-Language` but no `Vary: accept-language`.

`SetLocale` never writes the locale of a URL into the session. A link that someone else sends you must not change the language
you chose, and the session keeps its `locale` for your own switch. It reads the session only for the preferred locale that the
tab-sync epoch follows. A localized route does not need a session at all: in a group of your own, without `StartSession`,
`SetLocale` reads none, and its pages carry no epoch, because one that followed the browser's languages could come out of a shared
cache with the wrong visitor's. Such a group adds the middleware itself, as the `web` group has it from
the provider:

```ts title="modules/site/SiteServiceProvider.ts"
import { SetLocale } from '@marmeon/i18n';

async boot(app: Application): Promise<void> {
  app.container.make(Router).middleware.append('public', SetLocale);
}
```

`@marmeon/i18n` also binds what the router needs to serve the routes: the locales a URL can name, the one without a prefix and the
visitor's preferred one. The visitor's preferred locale is the answer the URL without a locale redirects to: the session's locale, then the signed-in user's, then the browser's
languages, then `APP_LOCALE`. A group without a session skips the first two.

The page object of a localized page carries `alternates`: the same page in every locale, as paths, with the query as it came,
and `x-default` for the path without a locale.

```json
{ "de": "/de/about?tab=1", "en": "/en/about?tab=1", "x-default": "/about?tab=1" }
```

A page built for a language switcher reads them from there; the head names them as `hreflang` links by itself (see
[Pages in several languages](seo.md#pages-in-several-languages)). The paths come from the route's pattern and the
parameters that matched, each encoded, never from the request's path. A page that is not localized has no `alternates`.

With `APP_LOCALE_PREFIX=false` the default locale's page is the bare address (`de` is the default locale here), and `x-default` names it as well:

```json
{ "de": "/about?tab=1", "en": "/en/about?tab=1", "x-default": "/about?tab=1" }
```

`redirect().route()` to a localized route that names no `locale` takes the locale of the request (the URL's, on a localized page):
`this.redirect().route('about')` from a German page leads to `/de/about` (to `/about`, when `de` is the locale without a prefix). Give `{ locale }` to choose another. `Router.url()`
never guesses: its `locale` is required, because a mail for Ada is in Ada's language, not the request's.

The tab-sync epoch follows the visitor's *preferred* locale (session, account, browser), not the URL's. Moving from `/de/about` to
`/en/about` changes nothing for the other tabs, which would otherwise discard everything and load again.

#### The default locale at the bare address

`APP_LOCALE_PREFIX=false` answers the pages of the default locale (`APP_LOCALE`) at the address without a locale: with `APP_LOCALE=de`,
`/about` is the German page and `/en/about` the English one. The bare address is that page, not a redirect. Session, account and
`Accept-Language` do not decide its language, so a visitor who chose English sees German at `/about` until they follow a link to `/en/about`. (`SetLocale` still reads the session for the preferred locale that the tab-sync epoch follows.) `Locales.unprefixed`
says which locale has no prefix. The [routing](routing.md#the-default-locale-without-a-prefix) page describes the `301` from `/de/about`, the
route order at the root and what to check when you switch.

The page object of every page carries `urlLocales: { unprefixed, supported }` while a locale has no prefix, and has no such field otherwise. The browser builds
the address of a route by it: with `de` as the default, a link on an English page leads to `/en/about`, on a German page to `/about`. A parameter whose value
looks like a locale (`/:username` with `EN`) keeps the prefix there too.

#### Translated paths

`alternates` assumes the page has the same parameters in every language, which fits `/de/about` and `/en/about`. A page whose
path differs per language (`/de/help/erste-schritte`, `/en/help/getting-started`) names its versions itself, with
`PageAlternates` of `@marmeon/http`, resolved in the controller. `replace()` takes the parameters of the answering route by
language; the framework builds each path from the route's pattern, appends the query, and refuses anything the route would not
answer:

```ts
export class ShowHelpPageController extends Controller {
  readonly #pages: HelpPages;
  readonly #alternates: PageAlternates;

  constructor(pages: HelpPages, alternates: PageAlternates) {
    super();
    this.#pages = pages;
    this.#alternates = alternates;
  }

  handle(ctx: HttpContext<{}, { locale: string; path: string }>) {
    const page = this.#pages.find(ctx.params.locale, ctx.params.path) ?? abort(404);
    this.#alternates.replace({
      en: { path: page.paths.en },
      de: { path: page.paths.de },
      'x-default': { locale: 'en', path: page.paths.en },
    });
    return this.view('help/Show', { page });
  }
}
```

The page object's `alternates` and the page's `hreflang` links, the language switcher included, follow. A language without an entry
has no version, and `none()` says the page exists in this language only. Both throw a `TypeError` for a key that is not a
supported locale or `x-default`, for parameters the route does not match, and when called on a page that is not localized: a
mistake in the code or the data, not in the request. The call replaces what the framework derived, so name every version, the
page itself among them.

- **`x-default`.** The address without a locale keeps the path it was given and redirects to the visitor's language, so for a
  German visitor `/help/getting-started` leads to `/de/help/getting-started`, a 404. Give `x-default` a `locale` and it names
  that language's page instead. Without `locale` it is the address without a locale, which suits pages with one path in every
  language. With `APP_LOCALE_PREFIX=false` that address is the page of the default locale with the path you gave, so `x-default`
  without `locale` is that page and never a redirect.
- **Another language's path.** The same redirect lets a visitor arrive on a slug of another language. The controller looks the
  path up in the other languages and redirects: `this.redirect().route('help.page', { locale, path }).status(301)`, to the page's
  path in the language of the address.
- **The sitemap.** An entry of a localized route that names its `locale` in `params` is that language's `<url>` alone, with
  the `alternates` it writes; see [the sitemap](seo.md#sitemap-and-robotstxt).

#### Caches

A localized URL is one language, so a cache can key a page by its URL alone. That is a condition for a shared cache, not a
promise: a page of the `web` group still carries a nonce, a CSRF token and the session cookie, and stays private. A CDN fits a
group without a session, where nothing belongs to one visitor, like the `public` group above. The URL without a locale
depends on the cookie and the browser's language, so it is `private, no-store`. With
[`APP_LOCALE_PREFIX=false`](#the-default-locale-at-the-bare-address) the bare address is the default locale's page instead, one language
like any other localized URL: it has no `Vary: accept-language`, and the `private, no-store` of the redirect does not apply. The `301` of the
prefixed address carries `Cache-Control: max-age=3600` and nothing that depends on the visitor. See [pages in a shared cache](csp.md#pages-in-a-shared-cache).

### A language switcher

On a [localized page](#the-locale-in-the-url) the switcher is made of links, because each language has an address of its own.
`useAlternates()` of `@marmeon/react` lists the page in every language, `x-default` left out, with the language on screen marked:

```tsx title="modules/about/layouts/LanguageSwitch.tsx"
import { Link, useAlternates } from '@marmeon/react';

export function LanguageSwitch() {
  return (
    <nav aria-label="Language">
      {useAlternates().map(({ locale, url, current }) =>
        current ? <span key={locale} lang={locale}>{locale}</span> : <Link key={locale} href={url} hrefLang={locale} lang={locale}>{locale}</Link>,
      )}
    </nav>
  );
}
```

`url` is a path of this site with the query kept, and the list is empty on a page that is not localized. A click is a visit to
the other language's page: it loads that locale's language files and changes no stored choice, so the session's `locale` and the
account's stay as they were. The links on the new page take its language by themselves
([links to routes](navigation.md#links-to-routes)).

The query stays because on some pages it means the same in every language, such as an open tab (`?tab=details`). On others it
does not: a list in another language may have fewer entries, so its `?page=3` can be a 404, a search term is written in one
language, and tracking parameters (`?utm_source=…`) would follow the visitor to the other page. For such pages, write the
switcher with the path alone instead:

```tsx title="modules/about/layouts/LanguageSwitch.tsx"
import { Link, useAlternates } from '@marmeon/react';

/** The address without its query: the other language's page starts without this page's search or tracking. */
const withoutQuery = (url: string) => url.split('?', 1)[0]!;

export function LanguageSwitch() {
  return (
    <nav aria-label="Language">
      {useAlternates().map(({ locale, url, current }) =>
        current ? <span key={locale} lang={locale}>{locale}</span> : <Link key={locale} href={withoutQuery(url)} hrefLang={locale} lang={locale}>{locale}</Link>,
      )}
    </nav>
  );
}
```

To keep one parameter that means the same in every language, read it from `url` with `URLSearchParams` and add it back to the path. The
`hreflang` links in the head never carry the query ([pages in several languages](seo.md#pages-in-several-languages)).

With [`APP_LOCALE_PREFIX=false`](#the-default-locale-at-the-bare-address) the entry of the default locale `de` has the url `/about` and the one of `en` has `/en/about`
(the `alternates` of the page object say `{ de: '/about', en: '/en/about' }`), and the switcher above needs no change. The choice of a language lives in the links of the pages: on an English page every link takes the
locale of the page, so the visitor stays in English. A visit to a bare address starts in the default locale, whatever was chosen before.

A page that is not localized, or a switcher that is meant to remember the choice, posts the chosen locale, checks it with
`Locales` and writes it into the session:

```ts title="modules/locale/controllers/UpdateLocaleController.ts"
import { ClientHistory, Controller, defineRequest, ValidationError, type ContextOf } from '@marmeon/http';
import { Locales } from '@marmeon/i18n';
import { Session } from '@marmeon/session';
import { rules as r } from '@marmeon/validation';

export const UpdateLocaleRequest = defineRequest({
  schema: r.object({ locale: r.string().max(35) }),
});

export class UpdateLocaleController extends Controller {
  static request = UpdateLocaleRequest;

  readonly #locales: Locales;
  readonly #session: Session;
  readonly #history: ClientHistory;

  constructor(locales: Locales, session: Session, history: ClientHistory) {
    super();
    this.#locales = locales;
    this.#session = session;
    this.#history = history;
  }

  handle(ctx: ContextOf<typeof UpdateLocaleRequest>) {
    const locale = this.#locales.find(ctx.body.locale);
    if (!locale) throw new ValidationError({ locale: ['Choose one of the offered languages.'] }, { locale: ctx.body.locale });
    this.#session.put('locale', locale);
    this.#history.clear({ siteData: false });
    return this.back('/');
  }
}
```

A message that is no translation key, like this one, stays as written. A key of your `lang/` files is translated instead. The
session holds the choice for this browser. To make it the account's too, so that mails come in it and other devices start in
it, also write it into the `locale` column of the signed-in user's row, which the starter kit's `users` table has: a small method
of your `UserRepository` that updates the column, called when `Auth` has a user. The starter kit's `LocalePreference` then reads
it on every device.

`this.#history.clear({ siteData: false })` makes the browser load the next page in full and drops the pages the client keeps in
memory in the old language. It does not clear the browser's HTTP cache: pages without a `Cache-Control` that grants freshness are
asked for again on a normal visit (Back and Forward may still show a page in the old language until the next visit), and clearing it is slow in Chrome ([the cost](client-features.md#the-browsers-storage-on-sign-out)).
The preferred locale is part of what the browser's other tabs watch, so they load again in the new language, as
[tab sync](client-features.md#tab-sync) explains.

## In the browser

Pages render from the same language files in the browser and on the server. A new app loads them in `bootstrap/i18n.ts` and
hands them to its client and server entries:

```ts title="bootstrap/i18n.ts"
import { createMessageLoader } from '@marmeon/i18n/messages';
import lang from 'virtual:marmeon/lang';

export const messages = createMessageLoader(lang);
```

`virtual:marmeon/lang` comes from the `marmeon()` Vite plugin: every language file as a chunk of its own, loaded when a page
needs its locale. A page loads, for each namespace, its file in the page's locale, else in that locale's language, else in the
fallback locale. A locale is only ever a key into these files, checked to be a language tag first.

The browser gets the app's namespaces only, never the framework's `marmeon` texts: status pages, server errors and validation
messages arrive translated. `useTranslation(namespace)` returns `t(key, params)`, typed like the server's, with `t.locale`,
`t.format` and `t.has(key)`. The [pages](pages.md#translations) page shows the hooks in views.

## Formatting

`translator.format`, `t.format` in a view and `useLocale().format` format numbers and dates for their locale:

```ts
format.number(1234.5);                              // "1,234.5", and "1.234,5" in German
format.date(note.created_at, { dateStyle: 'long' }); // a Date, a timestamp or an ISO string; medium by default
format.relativeTime(-3, 'day');                     // "3 days ago"
format.relative(note.updated_at, now);              // "3 minutes ago", "yesterday", "in 2 days"
```

`relative()` picks the largest unit that fits. Pass it the server's `now` as a prop rather than the browser's clock, so the server
and the browser render the same text.

A calendar day (`2026-10-14`, what a `date` column reads back as) is shown as that day in every time zone by a `date` placeholder
and by `format.date()` without a `timeZone`; see [Time](time.md#a-calendar-day).

An instant (a `Date`, a timestamp or an ISO string with a time) is shown in the zone the call names with `timeZone`, else in the
app's zone, `APP_TIMEZONE`, else in the zone of the process; see [Time](time.md#the-apps-zone). The `date` and `time` placeholders of a
message follow the same order.

## Configuration

| Variable | Default | Effect |
| --- | --- | --- |
| `APP_LOCALE` | `en` | The default locale, for visitors whose session, account and browser name none of the supported ones. |
| `APP_FALLBACK_LOCALE` | `en` | Where a message missing in a locale comes from: the language of the source files. |
| `APP_LOCALES` | every locale with language files | The supported locales, comma-separated: `en,de`. |
| `APP_LOCALE_PREFIX` | `true` | `false` [answers the default locale's localized pages without a prefix](routing.md#the-default-locale-without-a-prefix): with `APP_LOCALE=de`, `/about` is the German page and the other locales keep theirs (`/en/about`). `GET` and `HEAD` of the default locale's prefixed address (`/de/about`) get a `301` to `/about`, other methods a `404`; a page whose address without a prefix would start with a locale (`/de/en`) keeps its prefix. Only `true`, `false`, `1` and `0` are values: any other stops the start. |
| `APP_TIMEZONE` | the zone of the process | The IANA time zone dates and times are shown in when a call names none: `Europe/Berlin`. |

Each value must be a language tag, such as `en` or `de-AT`. With `APP_LOCALES` set, `APP_LOCALE` and `APP_FALLBACK_LOCALE` must be
among them, or the app does not start. Without it, the supported locales are those the app has files for, plus the two others.

Language tags are not case-sensitive: `de-AT`, `de-at` and `DE-AT` are one locale. The app writes a locale in one spelling, the one
`APP_LOCALES` has. That spelling is in the URL, in `<html lang>`, in `Content-Language`, in the page's `locale` and in `Translator.locale`.
Language files and the framework's texts are found in any spelling: `lang/de.ts` serves `DE`. Without `APP_LOCALES`, the spelling comes
from `APP_LOCALE`, then from `APP_FALLBACK_LOCALE`, then from the first language file the start reads: the app's `lang/` and `modules/`
(by name), then `lang/marmeon/`, then the packages'. A locale has one address, in that spelling only; see
[routes under a locale](routing.md#routes-under-a-locale). `APP_LOCALES=en-US,en-us` stops the start: name the locale once, in the
spelling its URLs should have. `APP_LOCALES=en,en` is read as one locale.

`APP_TIMEZONE` must name an IANA time zone, or the app does not start. The server sends the zone with each page, so the browser
formats an instant the way the server did. `Translator.timeZone` and `Translators` carry it too, so a mail or a job shows the
same time as a page. It is a display setting: it moves no task, which keeps `SCHEDULE_TIMEZONE`.

## Testing

A test speaks to the app like a browser, with its languages or a session:

```ts title="modules/notes/locale.test.ts"
import { Translators } from '@marmeon/i18n';
import { createTestApp } from '@marmeon/testing';
import { expect, it } from 'vitest';
import application from '../../bootstrap/app.ts';

it('answers in the browser’s language', async () => {
  const app = await createTestApp(application);
  const login = await app.withHeaders({ 'accept-language': 'de-DE,de;q=0.9' }).navigating().get('/login');
  expect(login.page()).toMatchObject({ locale: 'de' });
  await app.withSession({ locale: 'de' }).get('/').assertOk();
  expect(app.make(Translators).for('de').get('notes.title')).toBe('Notizen');
});
```

The type checks, a key missing in a translation or a placeholder dropped, are best kept in a `*.type-test.ts` file with
`@ts-expect-error`: the type check compiles it, and nothing runs it.
