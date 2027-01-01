# Asset Bundling (Vite)

## Introduction

A Marmeon app builds its browser code and its server rendering with Vite. The `marmeon()` plugin of `@marmeon/vite` sets Vite up for
the app, and React's plugin goes next to it:

```ts title="vite.config.ts"
import { marmeon } from '@marmeon/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({ plugins: [marmeon(), react()] });
```

The plugin adds the client entry to `index.html`, builds the browser's files and the server rendering, serves the app's pages, its
language files and its route manifest as virtual modules, and refuses server code in the browser. A new app comes with this file.
`marmeon dev` and `marmeon build` run Vite for you, so you rarely start it yourself.

## Installation

Vite and the plugin are development dependencies. Nothing of them runs on a production server:

```sh
pnpm add -D vite@^8 @vitejs/plugin-react
pnpm marmeon add vite
```

Where [`marmeon add`](packages.md#packages-you-add) refuses (yarn, bun, a workspace and the other cases listed there), run `pnpm add -D @marmeon/vite@<version of your app>` instead of the second line.

Vite is a peer of the plugin, so the plugin runs inside your app's own Vite. The types of the virtual modules come from
`@marmeon/vite/client` in `compilerOptions.types` of `tsconfig.json`, which a new app lists. The plugin also makes the app and the
framework share one copy of React, which hooks need.

## The entries

The plugin looks for two entries:

| Entry | Default | What it does |
| --- | --- | --- |
| Client | `bootstrap/client.tsx` | Starts the app in the browser. The plugin adds it to `index.html`. |
| Server | `bootstrap/ssr.tsx` | Exports `render`, which the server calls for every page. |

`index.html` is the document every page renders into. The server puts the page's head where `<!--app-head-->` stands and its
markup where `<!--app-html-->` stands. Keep both comments, and keep the element with the id `app` around the markup. The
[pages](pages.md#the-entries) page shows what the entries contain.

## The dev server

`marmeon dev` runs Vite inside the app's server, on the app's port. An edited page or layout updates in the browser without a
reload, and the server renders the edited page on the next request without a restart. A change to server code restarts the server.

Before you change `server` in `vite.config.ts`, know what the app relies on:

- **Host names.** Vite answers only the host names it allows, and refuses others with a 403, which protects against DNS rebinding.
  `localhost` and IP addresses are allowed. When `APP_URL` uses another name, such as `http://notes.test`, add it:
  `server: { allowedHosts: ['notes.test'] }`. `allowedHosts: true` turns the check off, and so does `server.https`. Use either
  only on a network you trust, because then any page the browser visits can reach the dev server under a name of its own. The
  framework's own development routes keep their own check either way.
- **Other origins.** The server answers no other origin, so a page on another site cannot read the app's development answers.
- **Files Vite will not serve.** Beyond Vite's own list (`.env` files, keys and certificates, `.git`), the dev server refuses
  `storage/`, `dist/` and `.marmeon/` of the app root, and every database file (`*.sqlite`, `*.sqlite3`, `*.db`, `*.db3` and their `-wal`/`-shm` companions), with a 403, even to
  a client on the network. A page that loads a file from `storage/` through Vite stops working: serve it with a route. An entry
  of your own in `server.fs.deny` is added to the list. A symlink elsewhere in the app that points into `storage/` is still
  served, so do not create one. Tests and builds are unchanged.
- **Server files.** The dev server answers a request for a [server file](#server-files-among-the-assets) with a 403, whatever
  `server.fs` says, and fails a module request for one with an error in the overlay. `!glob` takes a file out. A file in
  `publicDir` with the same path as a server file, such as `public/config/data.json` beside `config/data.json`, is refused
  in development too, so give one of them another name. A server file that a style sheet names in `url()` with `?inline`, or
  pulls in with `@import`, reaches the browser; `marmeon build` refuses the first. A `server.proxy` entry whose `bypass`
  returns a path is not checked either.
- **Styles and the policy.** The stylesheets the client entry imports are linked in development with a `<link>` to the
  app's own origin that carries the response's CSP nonce; the `<style>` elements Vite adds later carry it too. A
  Content-Security-Policy with `styleSrc: ["'self'", NONCE]` therefore holds in development too. The
  [styling](styling.md#a-strict-policy-for-styles) page explains the policy.

Vite resolves the packages your app uses under the condition `@marmeon/source`, in development and in tests. A package of your
workspace that offers it is served from its `src/`. Node does not follow Vite here: it needs `NODE_OPTIONS=--conditions=@marmeon/source`
too, as [a package in your app's workspace](package-workspace.md#a-package-in-your-apps-workspace) shows. An installed `marmeon build` and
`marmeon start` never add the condition themselves. A build whose `NODE_OPTIONS` sets it resolves the sources in Vite as well
([build from the sources](package-workspace.md#build-from-the-sources)).

## Building

`marmeon build` runs the type check and both Vite builds, among other steps that the
[deployment](deployment.md#building-and-starting) page lists. Vite writes the browser's files to `dist/client/` and the server
rendering to `dist/server/ssr.js`.

The first page loads two scripts: `vendor`, with the npm packages such as React, and `index`, with the framework, your entry and
your layouts. `vendor` stays cached across your own deployments, as long as the packages do not change. Pages, dialogs and features
that load on first use stay in chunks of their own. The client entry starts as soon as it has arrived, so a streamed page hydrates
its first part while slower parts still arrive.

In production, each document also names the scripts its page needs, so the browser fetches them with the document instead of
after `index` has run: the page's chunk, the chunks it imports and the one for tab sync, as `<link rel="modulepreload">` tags, and the page's stylesheets as `<link rel="stylesheet">` tags.
The server reads them from `dist/client/.vite/manifest.json` when it starts. Without that file the documents preload nothing; a
file that is no Vite manifest stops the start. Nothing is preloaded in development, and the manifest is never served.

### Source maps

`marmeon build` loads your `vite.config.ts`, so `build.sourcemap` there applies to both builds. Without it, no `.map` file is written.

```ts title="vite.config.ts"
import { marmeon } from '@marmeon/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({ plugins: [marmeon(), react()], build: { sourcemap: true } });
```

The server build gets its maps in `dist/server/`, where nothing serves them. The browser build writes them next to its files in
`dist/client/assets/`, and the server sends every file there, `.map` files included, to anyone who asks for its URL. `true` adds the
`sourceMappingURL` comment, so a browser's developer tools find the map. `'hidden'` leaves the comment out but still writes the
file, and it is served as well. `marmeon build` also writes a `.map.br` next to each map, and a `.map.gz` when it comes out
smaller, and the server sends those under their own URLs. To keep the maps private, upload them to your error tracker and delete
every `.map`, `.map.br` and `.map.gz` file from `dist/client/assets/` before you deploy.

### Packages with an entry

When a package your app lists declares a `namespace` and an `entry` (see [packages with pages or components](#packages-with-pages-or-components)),
`marmeon build` still runs one client build and one server build, and each entry is an input of it: `index.html` for the app, the package's
client entry for the package, and `dist/server/ssr-<namespace>.js` next to `ssr.js`. Without such a package nothing changes: the same inputs,
the same chunks, the same file names.

A document loads only code its own entry imports, through any import. A module only the package's entry reaches never lands in a chunk the
app's first page loads, and the other way round, and the stylesheets stay separate. A module that several entries import lies in a chunk
shared by exactly those entries, named by a hash of them: React and other npm packages in `vendor-shared-*`, the framework and your code
in `shared-*`. With more entries, each combination of them has chunks of its own. A page of the app that imports a module of the package
loads just that module.

The build also writes `dist/client/.vite/marmeon-entries.json` (format `1`): `entries` gives each namespace the key of its client entry
in `manifest.json`, `pages` each `<namespace>::<view>` the key of its page. Like the manifest, it is read by the server and never served.

### The base

The server serves `dist/client` under `/`, so Vite's `base` is `/` (the default) or an absolute URL where you put the assets
yourself, such as `base: 'https://cdn.example/app/'`. With a URL, `index.html`, the preload tags and the page stylesheets all
start with it. The server reads it from the built `index.html`. A path such as `/static/` or a relative `./` fails
`marmeon build`, because the server would answer every asset with a 404; a build made earlier stops `marmeon start` with a message
that names the value. Every tag is `crossorigin`, so the CDN must answer scripts, stylesheets and fonts with `Access-Control-Allow-Origin`. Under the
default policy (`'nonce-…' 'strict-dynamic'`) the nonce admits the scripts and, with the [strict
recipe](styling.md#a-strict-policy-for-styles), the stylesheets; a policy without the nonce needs the origin in `script-src` and
`style-src`.

Every script, stylesheet and preload tag of `index.html` gets a nonce placeholder. The server puts each response's nonce in its
place, or removes the attribute when the response has no policy.

## Fonts

A web font starts to load only when the browser has parsed the stylesheet that names it, so text paints late or swaps. `fonts`
names the files the first screen sets, and `marmeon build` adds a `<link rel="preload" as="font" crossorigin>` for each to the
built `index.html`:

```ts title="vite.config.ts"
export default defineConfig({
  plugins: [
    marmeon({ fonts: [{ file: '@fontsource-variable/ibm-plex-sans/files/ibm-plex-sans-latin-wght-normal.woff2' }] }),
    react(),
  ],
});
```

The stylesheet still declares the font, for example with `@import '@fontsource-variable/ibm-plex-sans/wght.css'`. `file` is the
path inside the package, and only `.woff2` is accepted: every browser that preloads fonts reads it, and a `.ttf` or `.woff` would
be a second download. The URL in the tag is the file's hashed one under `/assets/`, so it caches for good. The option never
becomes a URL by itself.

Name only what the first screen sets, since a preloaded file competes with the styles and scripts for the first bytes. A font
package ships many subsets and weights, and the manifest cannot tell which ones your pages use, so the plugin does not guess.
More than four files log a warning. A named font is never inlined into the stylesheet, whatever its size. A file that the build does not emit, because the name is wrong or no stylesheet loads it, stops
the build with its name. A `file` that is not a `.woff2` path of a package stops the config. Nothing is preloaded in development,
where the dev server loads the font with the stylesheet, and `test: true` checks the entries but adds no preload.

### A fallback with the same size

While the font loads, the browser sets the text in the next font of the stack, and when the font arrives the lines move,
because every font takes another width and height. With `family` and `fallback`, the plugin reads the font's own metrics
(`head`, `hhea` and `OS/2`, from the file; no extra package) and writes a fallback that takes the same room:

```ts title="vite.config.ts"
marmeon({
  fonts: [{ file: '@fontsource-variable/ibm-plex-sans/files/ibm-plex-sans-latin-wght-normal.woff2', family: 'IBM Plex Sans Variable', fallback: 'Arial' }],
});
```

The fallback is a font named `<family> Fallback`, made from the local font `fallback` with `size-adjust` and the three `*-override`
descriptors. Import the stylesheet from the client entry and put the fallback after the font in `font-family`:

```ts title="bootstrap/client.tsx"
import 'virtual:marmeon/fonts.css';
```

```css title="styles/app.css"
body { font-family: 'IBM Plex Sans Variable', 'IBM Plex Sans Variable Fallback', system-ui, sans-serif; }
```

`family` is the name the font's own `@font-face` gives it, with letters, digits, spaces and `-` only: it is written into CSS, so
anything else stops the config. `fallback` is one of `Arial`, `Helvetica`, `Times New Roman`, `Georgia` and `Courier New`; pick the
one that looks closest (sans-serif, serif or monospace). Both go together. The font may be `.woff2` only, as for the preload; a
file the plugin cannot read stops the build with its name. `Helvetica` exists only on Apple systems, and `Arial` or `Times New Roman` are often missing on Linux and Android; there the browser takes the next font of the stack, as it would without a fallback. The stylesheet is bundled with the app's own, so a strict `style-src`
needs nothing, and it works in development the same way. It exists once `fonts` has an entry.

## Virtual modules

The plugin serves these modules for your entries to import:

| Module | What it exports | Used by |
| --- | --- | --- |
| `virtual:marmeon/pages` | Every page, each loaded on its own, keyed by its path | `resolveModulePages(pages)` |
| `virtual:marmeon/lang` | Every language file, each loaded on its own | `createMessageLoader(lang)` of `@marmeon/i18n/messages` |
| `virtual:marmeon/lang/<namespace>` | The language files of one package with an entry, with the app's `lang/<namespace>/` laid over them, each loaded on its own; the app's `virtual:marmeon/lang` holds none of them ([texts of a package](localization.md#in-the-browser)) | the package's entry, `createMessageLoader(lang)` |
| `virtual:marmeon/pages/<namespace>` | The pages of one [package with pages](#packages-with-pages-or-components), keyed `<namespace>::<view>`, each loaded on its own | `resolveModulePages(pages)` |
| `virtual:marmeon/routes` | `routes`: the named routes the browser knows | `createMarmeonApp({ routes })`, `createSsrRenderer(…, { routes })` |
| `virtual:marmeon/fonts.css` | The stylesheet of the fallback fonts, once `fonts` has an entry | the client entry, `import 'virtual:marmeon/fonts.css'` ([fonts](#fonts)) |
| `virtual:marmeon/test-packages` | Nothing: importing it makes the packages of your workspace load once in your tests, and only with `test: true` ([packages of your workspace](#packages-of-your-workspace)) | the setup file of a test project |

```ts title="bootstrap/pages.ts"
import { resolveModulePages } from '@marmeon/react';
import pages from 'virtual:marmeon/pages';

export const resolvePage = resolveModulePages(pages);
```

Vite keeps them current when you add or remove a page or a language file. The browser loads only the language files of the page's
locale. The route manifest holds only the routes your client code names. The [URL
generation](urls.md#which-routes-the-browser-knows) page explains which those are.

## Packages with pages or components

A package that declares a `namespace` in the `"marmeon"` field of its `package.json` is user interface: the plugin has the app's
Vite compile it like the app's own source, in development, in `marmeon build` and in server rendering, so every plugin of the app
sees its modules. For each such package the plugin

- adds the package to `ssr.noExternal`, so server rendering bundles it and a stylesheet it imports does not reach Node;
- adds it to `optimizeDeps.exclude`, so the dev server serves its modules through the plugin chain instead of pre-bundling them,
  and scans its client entry and views for browser dependencies before your first visit;
- lets the dev server serve its folder (`server.fs.allow`: added to your own list, or, when you set none, to the workspace the app lies in; `server.fs.deny` stays);
- collects the route names its code writes out (`<Link route>`, `useRoute()`, `useAction()`; see [which routes the browser knows](urls.md#which-routes-the-browser-knows)), so they reach the browser's route manifest like
  the app's own. Only declared packages count: the code of any other package in `node_modules` stays out. A package ships compiled JSX, so the build also reads the compiled form
  `jsx(Link, { route: 'status.index' })` (`jsx`, `jsxs` and `jsxDEV` from `react/jsx-runtime` or `react/jsx-dev-runtime`, and
  `createElement` from `react`), with the component imported from `@marmeon/react` and the props written as an object literal. This needs ES module output:
  props built by a helper (`Object.assign`, `_objectSpread`) or CommonJS `require` calls are not read, and their route names are missing.

You can import a component by package name, for example `status-board/components/Card`. Vite scans the component even if the
package has no client entry. If your plugin replaces a package file through its `load` hook, return code that matches the
file extension. For a different language, return `{ code, moduleType }` so Vite can scan it.

In any app, Vite can call your plugin's `load` hook for virtual modules when the dev server starts, before the first request.
Use a bare import or a name like `virtual:app/slots` that your plugin resolves to an ID starting with `\0`.
If your virtual module imports a widget by absolute path, the scan follows JavaScript and TypeScript files inside your app,
including JSX and TSX. It skips `.vue` files, files under `node_modules` and links that lead outside your app.

A package with an entry gets the same treatment. Its entries, its views and the package's own modules they import pass through every
plugin of your app: in development in the browser and in server rendering, in `marmeon build`, and in `dist/server/ssr-<namespace>.js`.
So do the modules a plugin of your app supplies to them, whether a virtual module or a module of the package that the plugin replaces.
An `import()` in such a module stays a chunk of its own as long as nothing imports that module statically; neither your app's
first scripts nor the package entry's first scripts contain it then. Such a module may not bring a server file of your app into the
browser either: development and the build refuse it as described in [server code in the browser](#server-code-in-the-browser).

Discovery does not search `node_modules`: the plugin acts on the packages the app's dependencies declare, and lists only the folders
their `package.json` names. A package with a client entry also gets `virtual:marmeon/pages/<namespace>`, the same as
`virtual:marmeon/pages` for the pages the package lists under `views`, keyed `<namespace>::<view>` (`status::entries/Edit`). A namespace
no package declares, or a package without pages, is an error when the module is imported. The plugin checks each file again when
it builds the module, so a file that has turned into a link out of the package is refused.

Put the files that run in the browser (the client entry, the views, the components) under the package's `browser` globs, and ship
them as compiled ESM with finished CSS: the app's Tailwind sees no directive inside it. Only packages the app lists count; a copy nested in another package is not read (see [discovery](modules.md#discovery)).

## Options

`marmeon()` works without options. These change its conventions:

| Option | Default | Effect |
| --- | --- | --- |
| `entries` | `{ client: 'bootstrap/client.tsx', ssr: 'bootstrap/ssr.tsx' }` | Where the entries are, relative to the app root. |
| `fonts` | none | `.woff2` files to preload from `index.html`, as `{ file }`, and with `family` and `fallback` a fallback font of the same size. See [Fonts](#fonts). |
| `serverModules` | none | More server modules for this config only, as globs; `'!glob'` takes files out of the conventions. Declare them in [package.json](#server-folders-of-your-own) so that tests and the lint preset see them too. |
| `routeSinks` | none | More places where client code hands the framework a route name, for an adapter of your own. |
| `images` | `{ widths: [640, 960, 1280, 1920, 2560], formats: ['avif', 'webp'], quality: 70 }` | How `?image` imports are built. See [Images of the app](images.md#images-of-the-app). |
| `test` | `false` | For `vitest.config.ts`. |
| `viteEnv` | `false` | Keep Vite's own handling of `.env` files and `VITE_*` variables. See [Environment variables](#environment-variables). |

Pages are the `.tsx` files in `modules/<module>/views/`, and language files are the `.ts` files in `lang/` and `modules/<module>/lang/`. `marmeon()` takes no `pages` or `lang` option and throws a `TypeError` if you pass one.

## Environment variables

Vite normally reads the `.env` files of the app's folder and writes every `VITE_*` variable that client code reads through
`import.meta.env` into the public bundle, whatever its value. A misnamed variable, or a CI secret that happens to start with
`VITE_`, would reach every visitor without passing the [configuration](configuration.md#values-for-the-browser) checks.

`marmeon()` therefore reads no `.env` file and gives `import.meta.env` no variable prefix: `import.meta.env.VITE_*` is
`undefined`, in `marmeon dev` and in `marmeon build`. `import.meta.env.MODE`, `DEV`, `PROD`, `SSR` and `BASE_URL` stay. This holds in client and in server (SSR) code. To hand a value to
the browser, [share it as a prop](configuration.md#values-for-the-browser).

The plugin owns `envDir` and `envPrefix`: an app's own value, or a prefix another plugin adds, stops the start with an error that
names `viteEnv: true`.

An app that needs Vite's behaviour sets `marmeon({ viteEnv: true })` in `vite.config.ts`, and in `vitest.config.ts` if its tests
read the variables. Then every `VITE_*` variable of the process and of the `.env` files is public.

## Server code in the browser

A page, a layout, the client entry and every module they import run in the browser. None of them may import a server module as a
value, because a value import bundles the module, and everything it imports, into the browser:

```tsx
import { ShowNoteController } from '../controllers/ShowNoteController.ts';        // refused: ships the controller
import type { ShowNoteController } from '../controllers/ShowNoteController.ts';   // erased: the view needs the type only
```

A class is a value even where only its type is used. `import { type ShowNoteController }` is not enough either, because the
compiler keeps it as an empty import that still loads the module. The plugin refuses such an import in Vite's overlay while you
develop, and the build stops with the file, the line and the fix:

```text
✗ [marmeon] modules/notes/views/Show.tsx:3:1 — imports modules/notes/controllers/ShowNoteController.ts as a value: a controller is server code, and a value import bundles it — with everything it imports — into the browser. A class is a value even where only its type is used: write import type { ShowNoteController } from '../controllers/ShowNoteController.ts'. If the browser needs a value from it, move that value into a module both sides import.
✗ Not built: 1 import brings server code into the browser.
```

An indirect import counts too. When a page imports a helper that imports a controller, the error names the helper's line and the
way from the page to it. Tests check the same: server rendering in tests and Vitest with `marmeon({ test: true })`.

These files are server modules by convention:

| Pattern | What |
| --- | --- |
| `modules/*/controllers/**` | Controllers |
| `modules/*/listeners/**`, `jobs/**`, `mail/**`, `notifications/**`, `policies/**`, `middleware/**`, `tasks/**`, `health/**`, `commands/**`, `migrations/**`, `seeders/**`, `factories/**` | Each of its kind, inside a module |
| `modules/*/index.ts`, `routes.ts`, `api-routes.ts`, `schedule.ts`, `config.ts` | A module's definition, routes, schedule and configuration |
| `**/*ServiceProvider.ts`, `**/*Repository.ts` | Service providers and repositories |
| `bootstrap/app.ts`, `config/**`, `middleware/**` | The app's definition, its configuration and its middleware |

Anything else becomes client code as soon as a page imports it: views, layouts, language files, a `shared.ts`. When the browser
needs a value from a server module, move the value into a module both sides import. [Server folders of your own](#server-folders-of-your-own)
adds folders of your own.

Two packages count as server modules too: `@marmeon/mail` and `@marmeon/react/mail`. A mail is composed on the server, and a value
import of either in client code would bundle the mailer and the MJML compiler into the browser; the error says to render it in
`modules/<module>/mail/`. `import type` from them stays fine.

The import check reads the source and adds no code to any chunk. The lint preset, which `marmeon make:lint-config`
writes, flags the common case in the editor already. The [console](console.md#lint) page lists the command.

The import check also looks at the server module itself. Every server module the browser loads any other way than through a value import in
your code is refused where it is loaded, when it comes through one of these ways: `import.meta.glob`, a plugin's virtual module, `?raw` or `?url`, a package's code, a name a
plugin resolves to one of your files. A file in a server folder that is no script (a `.sql`, a `.html`) counts, and so does a test file there; a style sheet or an image outside the server folders does not. The overlay and the build name the module and, where Vite knows it, the importer, and show none of its source.
An app that ships server code this way stops: an `import.meta.glob` over a folder with server modules is the case to expect, and its
build fails. A third-party package that imports your files, and that Vite pre-bundles in development, is read without this
check there; the build refuses it. Tests with `marmeon({ test: true })` skip this check, because nothing there reaches a browser; the
check on the imports of your own code still runs. With `server.warmup.clientFiles` naming server modules, `marmeon dev` logs a
pre-transform error for each. The list above is what the check knows today, not a promise that nothing else loads a file.

`new URL('./file', import.meta.url)` in your code counts like a value import, because Vite ships the file with the browser's
assets. The plugin names the line when the path is a string literal and the second argument is `import.meta.url` itself, as two
arguments, without a type expression such as `as const` or parentheses around either. A `/* @vite-ignore */` comment right after
the opening parenthesis skips the line.

### Server files among the assets

A server file is a file that the table above or your own list matches. `marmeon build` refuses one that it would write to the
browser's assets, however your code named it: `url()` in a style sheet, `<img src>` in `index.html`, any spelling of `new URL()`.
A worker's build is checked too, and the SSR build is not, because nothing serves its assets. `marmeon dev` refuses a request
for such a file, and `!glob` takes a file out there too, see [the dev server](#the-dev-server). A path counts under its own name
and under the name of the file it opens, so a link in a client folder to a server file is refused. So is a name in another
letter case on a file system that ignores case. A server folder or file that is itself a link has a limit, see
[What the checks miss](#what-the-checks-miss).

The build refuses a server file inlined as a `data:` URL too. The plugin tells
[`build.assetsInlineLimit`](https://vite.dev/config/build-options#build-assetsinlinelimit) not to inline a server file, and your
own limit or function still decides for every other file.

```text
✗ [marmeon] modules/demo/config.ts — a module's config (read from the server's environment) is server code, and the build writes it to the browser's assets as assets/config-B1x2y3z4.ts. Named in modules/demo/views/Home.tsx. Ask the server for what the page needs (a prop, a route) instead.
✗ Not built: 1 problem with server files in the browser's output.
```

`Named in` lists up to three of your modules that mention the file's name, as a place to look. If the browser may have the file,
move it out of the server folder or take it out with `!glob` (see [Server folders of your own](#server-folders-of-your-own)).

With `?inline` and in a library build, the build can only compare contents. It lets a match pass when the same content is part of
the build without the server file: a client file that Vite inlines, a module (also a `data:` URL that you wrote yourself), or a
file of `publicDir`. For an image, a font, audio or video, a copy elsewhere in your app or in an installed package counts too,
as does a style sheet or HTML file there that holds the `data:` URL, whether the browser gets it or not. Hidden files and
folders, `dist`, `storage`, the output folder and nested checkouts do not count. A server folder that cannot be listed stops the
build while the output holds a `data:` URL that nothing in the build explains.

### Server files in `publicDir`

Vite publishes every file of [`publicDir`](https://vite.dev/config/shared-options#publicdir) as it is, `public/` by default.
`marmeon build` and `marmeon dev` stop when it holds a server file or a link to one. A file that really lies there, outside
`modules/`, may match `**/*Repository.ts` or `**/*ServiceProvider.ts`, such as a sample you publish. A build with
`build.copyPublicDir: false` skips the check.

### Server code of a package

A package your app lists declares some of its code as server code in its
[`"marmeon"` field](package-development.md#the-marmeon-field):

- the scripts in its `mailViews` folders, except a file that one of its `browser` globs names;
- the classes it lists in `providers`, but not the other exports of their files;
- `render` of its `ssr` entry, where the entry's file declares it itself, unless that file is also its client entry or one
  of its views. A `browser` glob does not take it out.

`marmeon build` refuses such code in the browser's output. It does not matter who imports it: a view of the package, a page of
yours or another package. A provider that a re-export passes on from another file or package counts too.

```text
✗ [marmeon] @acme/board/src/mail/Welcome.tsx — a file of its "mailViews" is server code of the package @acme/board, and the build bundles it into the browser: @acme/board/src/area/client.ts → @acme/board/src/views/Index.tsx → @acme/board/src/mail/Welcome.tsx. Fix it in the package: move what its browser code needs into a module outside "mailViews", or name the file in the package's "browser" globs if the browser may have it.
```

Only what is in the output counts. A script of a `mailViews` folder counts as a whole, so any value of it that stays in the
output is refused. Beside a provider class or `render`, another export of the same file builds when the bundler drops the class
or function.

A [source map](#source-maps) carries the whole text of each file it is made from. With source maps on (`build.sourcemap`, or
`output.sourcemap` in `build.rolldownOptions`), a value that you import from the file of a provider class or of `render` is
therefore refused too. Turn the source maps off, or move the value into a module of its own.

You fix a package of your workspace yourself. An installed package its authors fix. When a file of your app leads to the
package's server code, the message names the file: import what you need from a module without server code, or report it to the
authors.

The build warns once when it cannot find a provider that a package lists, such as one in a CommonJS entry. It does not check
that provider. It also warns when the package takes a provider out of an object
(`export const { BoardServiceProvider } = registry`). It then checks a use of that name, but not a class that the package keeps
under another name.

### What the checks miss

- `marmeon dev` checks no output. It refuses a request for a server file, but a server file that a style sheet names in
  `url()` with `?inline`, or pulls in with `@import`, reaches the browser there.
- A [`server.proxy`](https://vite.dev/config/server-options#server-proxy) entry whose `bypass` returns a path is answered
  without the check, because Vite rewrites the URL after it. Return only paths of files the browser may have.
- `publicDir` is checked as a whole once, when `marmeon build` or `marmeon dev` starts. The dev server still refuses a request
  for a server file added to it later; the build checks again.
- CSS that `@import`, a preprocessor's `@use`, or `composes … from` and `@value … from` in CSS Modules pull into a style sheet
  is not refused.
- A plugin's asset is seen only when its `originalFileName` names the server file, and when it is emitted before this check.
  Text of a server file that a plugin or `define` puts into a module is not seen.
- A hidden file or folder, such as `config/.env`, is no server file.
- With `?inline`, a server file that only its name makes one (such as `*Repository.ts`) is not seen in a folder that can be
  entered but not listed.
- A server folder or file that is itself a link, such as `modules/billing/jobs -> ../../shared`: Vite follows the link before
  the checks see the path. Name the real folder in `serverModules` too. A target outside the app cannot be named. The dev server
  still refuses a request that names the file by its path in the server folder.
- `marmeon dev` does not check [a package's server code](#server-code-of-a-package). Only `marmeon build` does.
- Of a package, only `mailViews`, the classes in `providers` and `render` of the `ssr` entry count. A controller, a
  repository, a route file or a configuration class that its browser code imports is not refused unless the provider comes
  with it. A `render` that the `ssr` entry passes on from another file is not judged.
- A package your app does not list is not checked, nor is a provider or `render` in a CommonJS entry.
- A mail view is judged by the folder it lies in. A view that the package's own bundler moved out of its `mailViews`
  folders is not covered, nor is a copy of the provider class that it wrote into another file.
- With an old [`build.target`](https://vite.dev/config/build-options#build-target) such as `es2020`, the `static {}` block of a
  class and the initialiser of a private static field are moved out of it. That code can ship unseen when the class itself is
  dropped.
- A plugin that loads a package's own source maps puts the package's original sources into the app's map. Such a source
  counts only when its path leads to the server file or its text is the file's.
- With [`output.sourcemapPathTransform`](https://rollupjs.org/configuration-options/#output-sourcemappathtransform), a file
  that a transform rewrites is not seen in a source map: neither its path nor its text matches. Neither is such a file when it is
  imported with a query of your own, as in `./provider.ts?x`.
- A provider class that only a side effect keeps in the output is not seen when its entry exports it through an expression such as
  `export default Board as typeof Board`, `<typeof Board>Board` or `(classes as Classes).Board`. A use of the exported name is.
- A short constant that the bundler writes into the importing module, and a small file of a provider or a server entry that
  you name with `new URL()`, are not seen.
- `?inline` in a style sheet and `publicDir` are checked for the files of your app only.

### Server folders of your own

A feature folder such as `modules/billing/invoices/` or a renamed folder is no convention. Declare it once in the `"marmeon"`
field of the app's package.json:

```json title="package.json"
{
  "marmeon": {
    "serverModules": ["modules/billing/invoices/**", "!modules/notes/jobs/labels.ts"]
  }
}
```

`marmeon dev`, `marmeon build` and Vitest with `marmeon({ test: true })` read the list, so a value import from one of these
folders fails in all three without a line in `vite.config.ts` or `vitest.config.ts`. Each entry is a glob relative to the app
root:

- `!glob` takes files out of the conventions and out of the list, such as `!modules/notes/jobs/labels.ts`.
- Write a folder as `folder/**`; a name with no `*` and no file extension matches no file.
- No leading `/`, no `\`, no `.` or `..` segment, no empty segment, no space at either end and no leading `#`.
- No braces, `(`, `)` or `|`: list each alternative as its own entry. No `?` and no `[…]` either: the build and the lint preset
  would read them differently, so spell the name out or use `*`.

An entry that does not hold to this, an unreadable package.json or a misspelt key in `"marmeon"` stops the dev server, the build
and the tests with `H14`. A declaration that is silently skipped would leave a folder unchecked, which is why it is an error.
Restart `marmeon dev` after you change the list.

The lint preset takes the list over when `marmeon make:lint-config --force` (with `--boundaries`, if you use it) writes it anew. See
[lint](console.md#lint).

The `serverModules` option of the plugin adds patterns for one config only. It takes globs too, but they are not checked against
these rules, and the lint preset does not see them, so declare folders in package.json.

## Tests

`vitest.config.ts` uses the plugin with `test: true`:

```ts title="vitest.config.ts"
import { marmeon } from '@marmeon/vite';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [marmeon({ test: true })],
  test: { include: ['modules/**/*.test.ts'] },
});
```

In this mode the plugin sets up module resolution, the container's injection, the virtual modules and the check of your own code's server imports,
and nothing for the browser: no entries, no HTML, no nonce and no build settings.

Resolution includes the condition `@marmeon/source`, so a test loads the sources of a package in your workspace with no variable. A
process a test starts does not.

To share one instance of a package of your workspace between a test and the app it boots, see [packages of your workspace](#packages-of-your-workspace).

### Packages of your workspace

A package of your own workspace is one that your app links, with `workspace:` or `link:`, and that lies outside `node_modules`.
In a test such a package is loaded twice: the app boots it through Node's `import()`, and your test imports it through Vitest.

The two copies show as a provider that your test imports and the booted app does not list, a token that resolves to nothing
([K1](errors.md#server-error-codes)), a class without its injection list ([K3](errors.md#server-error-codes)), a second singleton,
or a `vi.mock` that the booted app never sees.

Import `virtual:marmeon/test-packages` in a setup file to load these packages once, through Vitest, for the tests and for the app they boot.
The import needs `marmeon({ test: true })` and Vitest 5.1.1 or newer.

```ts title="vitest.setup.ts"
import 'virtual:marmeon/test-packages';
```

```ts title="vitest.config.ts"
import { marmeon } from '@marmeon/vite';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [marmeon({ test: true })],
  test: { include: ['modules/**/*.test.ts'], setupFiles: ['./vitest.setup.ts'] },
});
```

With `test.projects`, give the plugin and the setup file to each project that boots an app.
A project without the import, and everything outside tests, loads these packages through Node.

What changes with the import:

- The provider class your test imports is the one the app boots, and so are its tokens and singletons.
- A `vi.mock` of a module of the package reaches the boot, except where [one variant per test file](#packages-of-your-workspace) says otherwise.
- A mock of an entry must export what discovery needs: the providers, the classes with constructor dependencies and what they inject.
  A mock that leaves one out fails the boot with Vitest's error, which names the export. An export that is `undefined` and a class to inject that is `null` or a primitive fail it with [K7](errors.md#server-error-codes).
- To change a mock between two boots, use `vi.resetModules()` with `vi.doMock()`, and then import the app's definition and the classes again
  with `await import()`: what the file imported before the reset keeps the first variant. [One variant per test file](#packages-of-your-workspace) names the classes
  that this does not change.
- Remove `server.deps.external` entries of these packages if their mocks and resets shall reach the boot.

**One variant per test file.** Some classes are not evaluated again with what they inject: a class of an installed package that injects
a class of your workspace, a class of a package in `server.deps.external`, and, without a reset, a class of a built package that has no
embedded injection lists. With the import, the first boot that discovers such a class decides what is injected into it, for the whole test
file and for apps that already run. That boot can be one in a setup file, and a boot that failed counts too. A mock that comes later does not
reach the class, and a mock of the first boot stays, also in a boot that stubs production and in an app with `discover: false`.
Put each variant in a test file of its own, with `isolate` on (the default), and boot in that file rather than in a setup file.

Where the import does not apply, discovery loads the package through Node:

- DOM environments (`happy-dom`, `jsdom`) and browser mode: the import registers nothing and removes a registered importer.
- Installed packages, below `node_modules`: a mock of one does not reach discovery's own import of it, and their imports of a workspace package
  are Node's.
- A package in `server.deps.external`: it is one instance, through Node. A mock of its entry reaches the boot. A mock of a module inside it
  and `vi.resetModules()` do not, and its imports of a workspace package are Node's.
- Files that are loaded by URL: migrations, language files and `tinker`.
- A boot while the process's `NODE_ENV` is neither `development` nor `test`, for example after `vi.stubEnv()`: discovery loads the real
  providers. What your app imports itself stays mocked, and so can an injected class. The `env` option of `createTestApp()` reaches the
  app's configuration and not the process. For a protection that is asked per request,
  boot first and stub afterwards ([which environment a test runs in](testing.md#which-environment-a-test-runs-in)).

The import refuses:

- When it loads: a Vitest older than 5.1.1, a prerelease or a version it cannot read (the message has the install command), and
  `resolve.preserveSymlinks: true`.
- At the boot, naming the file: a name with `?` or `#`, a file that Vite resolves to another file or cannot resolve, and one that a plugin
  resolves as external.
- With Vitest's native runner (`experimental.viteModuleRunner: false`) the import cannot load at all: leave it out.

What it does not cover:

- A package that boots an app while it loads and waits for it: the boot waits for the package, and neither ends.
- A mock factory that boots an app: that inner boot runs the real module.
- `@marmeon/core` run by Vitest itself (`server.deps.inline`, or linked from a checkout): discovery's own import is then the runner's,
  so a mock reaches every boot, also one under a production stub.
- `isolate: false` and the pools `vmThreads` and `vmForks` are not tested.
- With `sequence.setupFiles: 'parallel'`, import it in the test file that boots the app.

## When the plugin is missing

The server reads the entries from the plugin. A `vite.config.ts` without `marmeon()` stops `marmeon dev` and `marmeon build`:

```text
vite.config.ts does not use the marmeon() plugin, which tells the server where the app's entries are:
  import { marmeon } from '@marmeon/vite';
  export default defineConfig({ plugins: [marmeon(), react()] });
```
