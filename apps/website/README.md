# Marmeon website

The website of Marmeon: the landing page (`modules/site`) at `/`, the comparison pages at `/compare` and the documentation
(`modules/docs`) under `/docs` — the pages in `docs/` in ten sections and the policies at the root (`UPGRADING.md`, `CONTRIBUTING.md`, `SECURITY.md`). It is a
normal Marmeon app, not a static export: server-rendered React pages in a layout, `<Link prefetch>` between them, a search
route on the server. The start page is `/docs`, every page `/docs/<slug>` and the search `/docs/search` — so `search` is a
reserved slug. Deployed as an image behind Caddy ([below](#deployment)).

The imprint (`/imprint`) and the privacy policy (`/privacy`) are Markdown files in `content/legal/`: edit the text there, no code
change needed. They are read at boot (a missing file stops the start), are no pages of the docs (not in its navigation or
search) and ship in the image through `files` in `package.json`. The comparison pages (`/compare` and `/compare/<slug>`) are
Markdown files in `content/compare/`, listed in `modules/site/comparisons.ts`; they are read at boot the same way
([below](#comparison-pages)).

```sh
pnpm website:dev      # from the repository root: http://localhost:3970 (writes .env with a fresh APP_KEY the first time)
pnpm website:check    # marmeon build, the production server on a free port, a smoke test — part of `pnpm run ci`
pnpm website:image    # the image: built from this checkout, checked, run read-only and behind Caddy — part of the `image` part
```

- **Layouts**: `layouts/DocsLayout.tsx` for the `docs/*` pages, `layouts/SiteLayout.tsx` for the landing page and the error pages;
  `bootstrap/layouts.ts` picks by page name. Both headers and the footer sit on the fixed dark stage in either colour scheme.
  The landing's header holds the wordmark, a mega menu (Framework, Packages, Resources: `<details>` panels that share a `name`,
  so a click opens one and closes the others without JavaScript; with it Escape and a press outside close them), Docs, "Search
  docs", GitHub and Get started. Below 900 px it folds into one `<details>` menu with an icon-only toggle: open, it is a full-screen sheet under the header that scrolls on its own and locks the page scroll (and, with JavaScript, makes the rest of the page `inert`). Each panel is a group row; opening it replaces the list with that group's links until its back row is pressed, and below the rows come Docs, GitHub and Get started. Escape closes the innermost open level first. The panels list only targets that exist and
  are made at boot from `docs.config.ts`, `packages.ts` and `links.ts` (`modules/site/menu.ts`, shared once as `site.menu`; a docs
  page, a package's page or a feature link that `docs.config.ts` does not list, or a package `packages.ts` does not list, stops the
  start; the off-site links (GitHub, Discord, YouTube) and the `/compare` link are constants and not checked at boot — `menu.test.ts` checks `/compare`); a 404 has no shared props and gets flat links. The docs' top bar is sticky and
  64 px on a desktop: brand, version badge, the search box, Framework and GitHub; at 760 px and below it scrolls away and shows the
  magnifier instead of the box and the links. The landing's "Search docs" shows icon and shortcut only below 1150 px, and below 900 px (the menu is closed) a magnifier link beside the menu button, so ⌘K still has a visible trigger to click. The footer is full (about, three link columns, the legal
  line) on the landing and compact (one row) in the docs. The shared pieces — mark, wordmark, version badge, copy button,
  terminal, code block — live in `modules/site/components`. The copy button renders only in the browser, so a page without
  JavaScript carries none.
- **`docs.config.ts`** lists the sections and their pages, in reading order: a slug (`/docs/<slug>`), the label in the
  navigation, and the file — `docs/<slug>.md`, or a policy at the root via `file`. Previous and next lead through every page of
  every section in this order. There are no package pages: the package READMEs are short cards for npm that link here, and
  `/packages/…` is a 404.
- **The boot checks** stop the start (`DocsError`, every problem listed) when a slug is not lower-case words with dashes or is
  listed twice, when a file is listed twice, lies elsewhere or is gone, when a page names the root `README.md`, and when a
  `docs/*.md` has no entry in a section (hidden names are ignored).
  `UPGRADING.md` is marked `changes: true`: its sections come after every other hit of the search.
- **The search** (`modules/docs/search.ts`, a route on the server) finds the sections that have every word of the query. The
  page's name weighs most, then the heading — also a heading of the words of a name the section uses, `onOneServer` under "One
  server only" — then how often the prose has the word, and last whether a code block uses it: a section that explains a word
  comes before an example that only calls it. `scope` (`all`, `pages` or `sections`; any other value is `all`) narrows the answer:
  `pages` lists the pages whose title holds every word (at most 6, in the order of the docs, the record of changes last), `sections` the
  ranked hits (20), `all` both as "Pages" and "On a page" (each hit with its page and navigation section, and its excerpt). An empty
  query lists "Where to start" (`modules/docs/components/start-pages.tsx`, the cards of the docs' start page). The search is a dark panel — centred
  on the page, and as a layer a palette near the top (the whole screen on a phone) — and works as a plain GET form without JavaScript: the scopes are radio buttons and the
  results plain links. Hydrated, the field is a combobox over the results (`aria-activedescendant`; ↑ ↓ Home End move, ↵ opens the active
  one like a click, Esc is the dialog's own). While the list is the previous query's (the field changes at once, the answer a pause later) ↵ opens nothing and the count says
  "Searching…". The route stays throttled (`DOCS_SEARCH_PER_MINUTE`); each scope has its own URL and cache entry.
- **Every page is written.** A page still to be written would carry the line `<!-- docs:pending -->`, which the app strips and
  marks "draft" in the navigation; `pnpm check:source` refuses it in `docs/`.
- **The text speaks to app developers.** `pnpm check:source` rule 5 refuses comparisons with another framework in the docs pages,
  the package READMEs, the root's README, the three policies, the starter's template, the packages' stubs, the apps' READMEs
  and `.env` files, the examples and the skills the CLI ships. Rule 5 does not read the website's own pages (`modules/site`).
  Rule 7 refuses decision numbers, wave references, personal dates and paths into the maintainers' notes in
  every tracked file. Rule 6 reads the strings of the packages' code and launchers — messages, solutions, command output — for a
  decision number, a wave or another framework.
- **The landing** (`/`, `modules/site`) is the app's own: `views/Landing.tsx` lists its sections (`components/landing/*Section.tsx`),
  each with its own stylesheet in `styles/landing/` (`base.css` holds what they share).
  The order is hero (with the stats strip), batteries, audience, chain, the devtools and agents band, secure, testing and islands, principles, packages, start.
  The hero's numbers are computed, never typed: `HeroSection` counts `PACKAGES`, `FAKES` (`modules/site/fakes.ts`, checked against `docs/fakes.md` and `TestApp`), `AGENT_TOOLS` and the chain's steps and passes them to `StatsStrip`; the release link is `releaseNotesUrl(site.version)`;
  the diagram beside the copy is five layers and eight battery chips from `modules/site/stack.ts`: `buildStack` resolves them at boot into `SiteStack`, and a docs slug `docs.config.ts` does not list or a package `packages.ts` does not list stops the start.
  Its code lives in `modules/site/snippets.ts` — files of the notes example the docs build up, so keep them in step with the API.
  Every snippet names its `source`, the file it is a piece of (`app`: a file of the smoke app; `repo`: a file of this repository), and
  `scripts/landing.ts` checks it: `pnpm test` the `repo` sources and the files of `examples/landing`, `pnpm pack:smoke` every `app` snippet word
  for word in the smoke app with `examples/landing` laid over it. A snippet holds no comment lines (the landing shows code without them);
  it is compared with its file after the file's whole-line comments (as oxc-parser reports them; a file it cannot read fails the check) are dropped. A trailing comment stays on its line, so a line that should be shown without it needs its comment moved onto a line of its own. The folder tree of the "Modules" card (`modules/site/module-files.ts`) is checked too: `pnpm test` checks its shape (unique entries, each one name directly in the folder, a folder ending in `/`), and `pnpm pack:smoke` checks that each entry is in `modules/notes/` of the smoke app, a folder as a directory and nothing a symlink. The seven typos of "one type, end to end" are `modules/site/chain.ts`: each names its snippet, the misspelt line
  (`mistakeLine`) and the compiler's error (`error`), which `pnpm pack:smoke` reproduces word for word, so a TypeScript update that rewords it
  turns that check red until `chain.ts` follows. `components/landing/ChainSection.tsx` shows them on the stage as a step bar (`Tabs`), the number of steps counted from the chain: a window with the step's file and snippet
  (line numbers are a CSS counter), the step's sentence with its docs link, and the "This does not compile" box with the misspelt line highlighted at boot (`SiteSnippets.chain()`) and the error printed from `chain.ts`; without JavaScript
  the steps stand one under the other with the same content.
  `SiteSnippets` highlights them once at boot with the docs' Shiki and theme (the browser gets markup, no highlighter), and the
  controller hands them to the page. `modules/site` owns the `public` group, the answers' headers and the Content-Security-Policy;
  the version of the framework it shows comes from `@marmeon/core`'s manifest (shared once as `site.version`, with the license and the origin of `APP_URL`). `modules/site/structured-data.ts` builds each page's JSON-LD graph from these (rendered by `SiteHead` through `<Head jsonLd>`).
  `components/Tabs.tsx` stacks its items under their headings in the server's HTML and turns them into an ARIA tablist once React has hydrated, so the page needs no JavaScript to be read.
  `components/Editor.tsx` is the dark window the batteries cards and the islands section show their code in: file names in a title bar, its own `--editor-syn-*` palette, the
  highlighted markup from the server.
  The batteries section (`components/landing/BatteriesSection.tsx`) is a bento grid of twelve cards in plain HTML (it reads without JavaScript), each with a sentence, the package it is about (a name in `PACKAGES`, which `site.test.ts` checks) and its docs link. The wide Auth card holds the section's only code, an `Editor` with the `batteryAuth` snippet (4 to 10 lines of a real file, a complete unit with balanced brackets,
  checked like the others); the other cards draw a small picture from `modules/site/batteries.ts` (the notes table, jobs, a mail, a field with its error, a profile page and its live hint, scheduled tasks, the module's folder from `module-files.ts`, two disks, a cached key, one notification and its channels, one key in two languages). Their names are real, and `batteries.test.ts` checks them against the jobs, the mail's texts, the schedule files, the storage config, the notes migration, the message of `@marmeon/validation`, the profile channel and props (`user-profile/live.ts` and its two controllers), the sign-in notification class and its lang entries (`notifications`, `auth`, the app's `name`), the `auth` lang files' `verify.title` in both languages, and the cache key and time to live of `MemberStats`.
  `components/landing/PackagesSection.tsx` lists every package in three groups ("Dev tools" notes that `@marmeon/vite`, `@marmeon/testing` and `@marmeon/devtools` are in every new app's dev dependencies, as `docs/packages.md` says) with a link to its docs page, from `modules/site/packages.ts` (`PACKAGES`, and `PACKAGE_GROUPS` with the group titles and the note, passed as the `packageGroups` prop so the note's package names stay out of the client bundle); the count on the page is its length,
  and `site.test.ts` compares its names with the `name` of every `packages/*/package.json`, so a new package without an entry turns the test red.
  `/islands/render-clock` is a real island the landing page loads (`ShowRenderClockController`, `views/islands/RenderClock.tsx`): public, no session or cookie, outside the sitemap, a 404 when visited directly. `CachePublicly` keeps its answer (recognised by the response header `x-marmeon-region: island`, which only the kernel sets) for `ISLAND_CACHE_MAX_AGE` (5 s, in `config/site.ts`, capped by `SITE_CACHE_MAX_AGE`) instead of the pages' 300 s. `components/landing/IslandSection.tsx` shows it under its own code, in a card next to the testing card on a white band (`<Island load="visible" pollMs={10_000}>`): without JavaScript, and before it scrolls into view, the page holds a fallback sentence and the code, and the snippets are checked against the two files.
- **The landing's devtools section** is a copy of the devtools with invented data (`modules/site/devtools-sample.ts`, drawn by
  `components/landing/DevtoolsReplica.tsx`): its page, tab and column names are read from `packages/devtools` by
  `devtools-sample.test.ts`, so a rename there turns the website red. The figure holds no link. It sits on the dark band with the agents section, which counts its skills and MCP tools from `modules/site/agents.ts`; the colours of its windows are the stage tokens, which `contrast.test.ts` pairs. The landing ends with the final call (`StartSection`: the three commands, the installation guide, GitHub and three places to read next); the community links live in the footer.
- **The docs' start page** (`/docs`) is the app's own (`views/Home.tsx`): a stage hero with a search trigger and the terminal, the three first
  pages (`modules/docs/components/start-pages.tsx`), the recipes, every section with its pages, and a block for coding agents
  (`/llms.txt` and `/llms-full.txt` as plain links, a page as Markdown, the MCP tools).
  The root `README.md` is no page — a link to it stays code text.
- **`modules/docs/DocsRepository.ts`** reads, renders (markdown-it, CommonMark + GFM tables; raw HTML stays text; GitHub's heading
  anchors via github-slugger; code highlighted by Shiki on the server — one Shiki per process — with the `marmeon` theme in `shiki-theme.ts`: one placeholder colour per role, turned into a class by `highlight.ts`; the colours live in `styles/code.css`) and indexes the pages when the app
  boots — again when one changes under `marmeon dev`. An app singleton without request data, and the route binder of
  `/docs/:page` (`DocBinding`).
- **Pages** are a tree of elements, not HTML: links to other pages become `<Link prefetch>`, links to source files code text. A
  code block names its file with `title="…"` in its info string (```` ```ts title="modules/notes/routes.ts" ````): a caption
  above the block. A page starts with a breadcrumb, its section's numeral (`roman()`, the section's place in `docs.config.ts`) and the
  packages it documents (`PACKAGES`, by `docs` slug, chosen in `ShowDocController` so the browser never imports the list). A newest
  page also carries "For your agent" beside its table of contents: the `docs_read` call of the MCP server (`marmeon mcp`) for the page's
  slug. A release-line page numbers its section by the line's own navigation, its breadcrumb leads to the line's start, and it has
  neither packages nor the agent block.
- **Markdown for tools:** every page is also served at `/docs/<slug>.md` (`text/markdown; charset=utf-8`, `Link: <…/docs/<slug>>; rel="canonical"`),
  and its HTML page names it with `<link rel="alternate" type="text/markdown">`. The route comes before `/docs/:page` and takes
  only `[a-z0-9-]+.md`; it answers from what the boot read, never from the file system. Links are rewritten where they would
  break: a link to a page becomes its `.md` sibling (`../UPGRADING.md` → `upgrading.md`), a link to a file that is no page
  (`README.md#principles`) points to GitHub; a `docs/*.md` file whose links are all siblings is served byte for byte. The
  rewrite needs the exact place of each link, so a scanner finds them and the boot checks it against markdown-it: a link the two
  read differently (a reference link, an image inside a link) stops the start — write links inline. Absolute URLs come from
  `APP_URL` (`modules/site/public-url.ts`), never from the request's host: the answers are cached publicly.
  `/docs/<slug>` and `/docs` answer Markdown too when `Accept` names `text/markdown` with a weight at least that of `text/html`
  (`modules/docs/negotiate.ts`; naming only `text/*` or `*/*` is not enough, so a browser always gets HTML; a Visit with `x-marmeon` always gets
  the page object): the page's `.md` body, and for `/docs` the index of `/llms.txt`. Both variants carry `Vary: Accept` and have
  their own ETag, so a shared cache never serves one for the other.
  Every docs page shows a "View as Markdown" link to its `.md` above the heading — a plain `<a>` (no `<Link>`, no JavaScript) — and,
  once hydrated, a "Copy page" button that fetches that `.md` and writes it to the clipboard (the server renders none).
- **Head tags** (`modules/site/components/SiteHead.tsx`): every HTML page has `<meta name="description">`, `<link rel="canonical">` and
  Open Graph (`og:title`, `og:description`, `og:url`, `og:type`, `og:site_name`; no image). A docs page describes itself with whole
  sentences of its first paragraph, up to 160 characters (`modules/docs/description.ts`; when that gives under 110 characters and more
  follows, the paragraph is cut at a word and ends in `…`); a comparison page takes its description from the registry (`modules/site/comparisons.ts`), and the other pages use the fixed texts in `modules/site/descriptions.ts`. The
  canonical URL is the page's path from its data, which the framework makes absolute against `APP_URL` — never the request's URL, which
  may carry a query or a forged host into a cached page. The search has a description only, and an error page names no canonical URL.
- **Comparison pages** (`modules/site/ComparePages.ts`, `modules/site/comparisons.ts`): `/compare` opens with a matrix of every tool's statuses (a shape and a hidden word per cell, a legend under it; the data is `features`, and no note or source reaches the page), then lists the comparisons as cards under a heading per group, in the order of
  `GROUPS` and the registry; `/compare/<slug>` shows one. The text of each is `content/compare/<slug>.md`; the registry holds what code and tests
  need — slug, name, kind, summary, the meta description (50 to 160 characters), the "as of" month and version that the page shows
  under its heading, a `group` (one of `GROUPS`, entries stand in that order) and a `features` claim per key of `FEATURES` (`label` and `plural` are optional). `ComparePages` reads and renders every file once at boot with the docs' Markdown renderer (raw HTML stays text)
  and stops the start with one error that lists every refusal: an invalid or duplicate slug, a description outside 50 to 160
  characters, a listed file that is missing, a `.md` the registry does not list (names with a leading dot are ignored), a first
  heading other than `# Marmeon vs <name>`, a code block, a link to a file that is no page, and a link to a path that is neither a
  page of the docs nor a comparison. `modules/site/compare-content.test.ts` also enforces the H2 template, a table whose first column holds the row labels and whose second is headed Marmeon, the shapes the layout reads (exactly two paragraphs under "What each is", at least one H3 and no text before it under "How they differ", one list of five to eight items under `When Marmeon is the better choice`, each with a link to the docs, one list of two to five items under `When <Name> is the better choice`, and, when the optional `Using Marmeon with <Name>` is there, a link to the docs in it, placed before `Moving from <Name>`), https sources that are not on marmeon.com, the claims of `features` (each source listed under `## Sources`; a note of 1 to 120 characters, without a trailing period or a marketing word, for every status but built in; the scope rule with `scope: true` for bring-your-own only, whose note starts "Not covered by"), the order of the groups, the shapes of the "as of" month and version, and a list of marketing words. The page is a product comparison that argues for Marmeon's combined set, with every fact about the other tool from its official documentation, and its `When <Name> is the better choice` section lists only what Marmeon does not cover. It shows the lead, two cards for what each is, the status checklist (a badge per feature for Marmeon and for the other tool, with a legend; Marmeon's side comes from `MARMEON_FEATURES`, and a claim's source stays in the registry and never reaches the page), then the table under "In detail" at the full width with the Marmeon column highlighted, one card per H3, two columns for when Marmeon is the better choice (first, with the accent border) and when the other tool is (they stack below 760 px), the optional `Using Marmeon with <Name>` at the reading width, and the way over, whose list runs in two columns where there is room. `## Sources` stays in the file for the content test, but is listed there and not shown on the page: `ComparePages` cuts the page into sections (`compare-sections.ts`) and the view never gets it. Images render as their alt text, so no logo can show. Links are written as on GitHub, relative to the file's path (`../../../../docs/routing.md#route-model-binding`,
  a sibling as `other.md`); `modules/docs/links.test.ts` follows each one to its anchor. The pages sit in the `public` group like the
  legal pages, are no pages of the docs (not in its search, `llms.txt` or `.md` variant; `/compare/<slug>.md` is a 404) and are in
  the sitemap. They ship in the image through `files` in `package.json`, and the image check allows exactly the files the registry
  lists. The menu's Framework › Overview and the full footer link `/compare`.
- **Sitemap and robots.txt** (`modules/site/seo.ts`): `/sitemap.xml` is the framework's: the routes marked `.sitemap()` (the landing, `/docs`,
  the legal pages, `/compare`, `/compare/:comparison`, whose controller's `sitemap()` lists every registered comparison, and `/docs/:page`, whose controller's `sitemap()` lists every written page of the docs) as absolute URLs from `APP_URL` —
  drafts left out, no `lastmod` (the image has no history; a wrong date does more harm than none). The framework's endpoint runs
  without the `public` group (no `CachePublicly`, so no ETag) and says `Cache-Control: public, max-age=300`. `/robots.txt` is the site's own
  route, which wins over the framework's, and the same in every environment: everything may be crawled but `/docs/search` (an endless URL space behind
  a rate limit; `$` and `?` close the rule, a plain prefix would also shut out a later slug starting with `search`), and it names the sitemap.
- **llms.txt** (`modules/docs/llms.ts`): `/llms.txt` lists the sections and pages of `docs.config.ts` with a link to each page's `.md`
  (link text: the page's title); `/llms-full.txt` joins every page, the Contribution Guide included, each after a
  `<!-- Source: … -->` line, with the links written as absolute URLs (relative ones lose their base in one file). Drafts are left
  out; the summary is a constant that keeps pace with the root README's first paragraph.
- **Routes** live in the `public` middleware group (`modules/site`): no session, no CSRF, no cookies; answers are `Cache-Control: public`
  with an `ETag` (`no-cache` in development) and a `Vary` that keeps the document and its JSON apart. The docs' routes add
  the navigation as route middleware (`ShareNavigation`); the landing does not carry it. `DocsLayout` renders it twice: a sidebar beside the page and, on a phone, a `<details>` menu above it; the section of the current page is open on the server, and both work without JavaScript. ⌘K or Ctrl+K opens the search (`useSearchShortcut`, on the docs pages and the landing; the release-line pages have no search trigger, so no shortcut): it clicks the visible `[data-search-trigger]` link. Inside the open search layer or on the search page it focuses and selects the field; another open dialog keeps ⌘K and Ctrl+K, and a held key opens the layer once.
- **Content-Security-Policy:** `script-src 'self'; object-src 'none'; base-uri 'self'; style-src 'self'; frame-ancestors 'none'` on every document —
  **no nonce**, because the pages are cached publicly and a nonce (one per response) must never reach a shared cache. The pages
  need none: the server renders no inline script (the page object is inert JSON, nothing streams, code blocks are spans), and the
  entry, its chunks and tab sync's chunk come from `/assets/`. `style-src 'self'` allows stylesheets from `/assets/` only (fonts and the
  favicon come from there too, under `font-src` and `img-src`, which stay open): no `style` attribute (not in SVG either), no inline `<style>`, no CSS-in-JS. The links test checks every page for inline
  scripts, handlers and `style` attributes.
  **Analytics:** with `SITE_FATHOM_SITE` set (a Fathom site id; anything but uppercase letters and digits stops the boot) and in production
  only, every document — landing, docs, 404 — carries Fathom's external script in its head (`bootstrap/ssr.tsx`, handed the id by
  `ShareAnalytics`; not a `<Head>`, so the client router never reloads it; every pageview, the first included, is sent by `Pageviews` (`data-auto="false"`; Fathom's `data-spa` mode cannot see the Navigation API) with the page's address without query or hash — Fathom itself reads the address bar's query and sends `q`, so a page whose address has one (the docs search) is not counted) and
  `script-src` adds `https://cdn.usefathom.com/script.js`. The policy has no `default-src`, `img-src` or `connect-src`, so the beacon needs
  nothing else; its beacon image gets `img.style.position` through the CSSOM, which `style-src` does not govern. Without an id the page and the policy are the ones above.
  In development (`no-cache`, nothing shared) Vite's client, React Refresh and the devtools' bar are inline: the strict nonce
  policy there.
- **Styles** (`styles/`): `app.css` is the only entry (`index.html`) and only `@import`s the parts. `tokens.css` holds every
  colour, size, space and radius as a custom property, in blocks that each open with a comment: the fixed palette (the stage,
  the code panels, the dark callout panel, the landing's light sections: the same in both colour schemes), the themed names (`--bg`,
  `--fg`, `--muted`, `--accent`, `--line` …: Stone, Ink and Teal in the light theme) and their dark values under
  `prefers-color-scheme` (Stage, Panel, Rail dark and Thread). So the stage parts look the same everywhere, while the reading
  surfaces (docs pages, search, legal and error pages) have a dark variant. Fonts are Inter (text), Inter Tight (headlines),
  Instrument Serif italic (accent words) and IBM Plex Mono (code, labels) from the `@fontsource` packages, which Vite bundles
  into `/assets/` (dev dependencies; the image needs none); `vite.config.ts` preloads the ones the first screen sets.
  `base.css` has the reset, headings, links, buttons, chips, the focus ring, the `.stage` ground and the helpers; `code.css`
  makes every code block a dark panel, with line numbers (a CSS counter) on captioned ones. The marble veins on the stage are
  static SVG files (`styles/stage/`) used as CSS backgrounds, because the policy allows no `style` attribute. `favicon.svg`
  carries its own dark variant. The legal pages (`styles/legal.css`) and the error page (the framework's `marmeon-error` markup, restyled in `chrome.css`) are reading surfaces in the site layout. No `.css` file but `tokens.css` declares a hex colour (shadows and faint edges in black or white alpha are not colours of the palette and stay as `rgb()`/`rgba()`), and no token is declared that nothing reads; `modules/site/contrast.test.ts` computes the WCAG contrast of the pairs the pages use, in both themes, and fails on a hex colour anywhere else.
- **Headers:** `securityHeaders()` in `SiteServiceProvider`, global like the policy (so the 404 has them too): `nosniff`,
  `Referrer-Policy: strict-origin-when-cross-origin`, `X-Frame-Options: DENY` — the same for everybody, so cacheable.
  `Strict-Transport-Security` comes from Caddy (`deploy/website/Caddyfile`). `pnpm website:check` and `pnpm website:image` check `nosniff`
  on the pages they fetch.
- **Tests:** `modules/docs/links.test.ts` renders every page on the server and checks every link and anchor, that no page
  runs an inline script, and that a page names only files that exist (a link to a README is "no such page", a link to a
  directory fails) — and that every `docs/<page>.md#<anchor>` the framework's code, every package's stubs, the starter's
  template, the apps, the package READMEs and the root README name (the READMEs by their GitHub URL) leads to a page and its
  anchor (a path to a package README fails, and so does an anchor GitHub cannot make or, outside the READMEs, a page without
  one). `styles.test.ts` reads the layout stylesheet: the phone menu is a panel that scrolls, and the side navigation and the menu are each shown at one breakpoint.
  `search.test.ts` checks the search's order. `modules/site/site.test.ts` checks the landing (server-rendered, public, no navigation, the
  version). The `modules/docs/docs-*.test.ts` files check the sections and their pages, previous and next, the start
  page, the search, caching, the policy and the headers, cookies, the 404 (also for `/packages/…`) and the boot checks (the reserved slug included).
- **Release lines:** the docs of an older release are pinned to the commit of its tag. `docs-lines.json` holds one pin per line
  (`<major>.x` from 1.0 on: `version`, `tag`, `commit`); `content/lines/<line>/` holds that commit's `docs/*.md`,
  `UPGRADING.md`, `SECURITY.md` and `CONTRIBUTING.md` byte for byte, plus `docs/index.json` (format 1, as in `node_modules/marmeon/docs/`).
  The snapshot is frozen: `pnpm check:source` and the other repository scans skip it, and it is written by nothing but
  `pnpm website:lines add v<x.y.z>`. That command reads Git objects only — it unpacks no archive and runs no code from the tag
  (`docs.config.ts` is read as text, literals only) — and refuses a tag that is not annotated, one that differs from `origin`'s,
  a commit that is neither on `main` nor on the line's branch, a package of another version, anything in `docs/` but regular
  `[a-z0-9-]+.md` files, and a version older than the line's pin. Open a pull request with the pin and the snapshot; the diff is the
  text agents will read. `pnpm website:lines verify` (the first step of `pnpm website:check`, so of the `check` job) holds every
  snapshot byte for byte to its commit, fetching the commit when the checkout lacks it, and every pin to the tag on `origin`:
  a tag moved afterwards turns the run red while the site keeps showing the pinned commit. `add` checks the ancestry of the commit
  once, when the line is added; after that the pull request that carries the pin is what a maintainer reviews. There are no lines
  before 1.0: the first one is made with `pnpm website:lines add v1.0.0` after the release (tagged on `main`), in a pull request against
  `main` ([Pinning the docs of a release line](../../CONTRIBUTING.md#pinning-the-docs-of-a-release-line)). `scripts/website-lines.test.ts`
  covers each refusal.
- **Release line routes:** `DocsLines` (`modules/docs/DocsLines.ts`) reads the pins and the snapshots when the app boots; without
  `docs-lines.json` and `content/lines/` there are no lines and nothing under `/docs/` changes. The website does not start (a
  `DocsError` listing every problem) when a folder has no pin, a pin no folder, a name is no line, a line's `docs/index.json` is not
  format 1 or not the pin's version, or it names a file that is not `docs/<slug>.md` or a policy at the root, or a file that is not
  a regular file. A line has the routes `/docs/<line>` (with `Accept: text/markdown`: its `llms.txt`), `/docs/<line>/<page>`,
  `/docs/<line>/<page>.md`, `/docs/<line>/llms.txt` and `/docs/<line>/llms-full.txt`, registered before `/docs/:page`. The line and
  the page are looked up by name in what the boot read (`LineBinding`, `LinePageBinding`); nothing of the URL is joined into a
  path, and a name that is not there is a 404. A line has no search and shares no once-prop: its navigation is a prop of its own
  pages (`lineNav`), as it differs per line. Its Markdown starts with a line naming the version, the line and the newest page (agents
  read the body only); the snapshot files themselves stay byte for byte. Every answer under a line carries `X-Robots-Tag: noindex`; its HTML pages `<meta name="robots" content="noindex">`
  and a canonical link to the newest version of the page (`/docs` when the page is gone). Its Markdown, `llms.txt` and `llms-full.txt`
  name the newest counterpart in `Link: …; rel="canonical"`. A link in a line's Markdown to a file that is no page points at GitHub at
  the pinned commit, not at `main`. `/llms.txt` ends with a "Release lines" section and `/docs` lists the lines; the sitemap
  does not. `modules/docs/__fixtures__/lines/` is the fixture line (0.9.x) the tests use through `DOCS_LINES` and `DOCS_LINE_PINS`.

Settings: `config/docs.ts` has `DOCS_SOURCE` (the repository, default `../..`; `/app/content` in the image),
`DOCS_LINES` (the snapshots, default `content/lines`), `DOCS_LINE_PINS` (default `docs-lines.json`) and
`DOCS_SEARCH_PER_MINUTE` (120); `config/site.ts` has `SITE_CACHE_MAX_AGE` (300 s) and `SITE_FATHOM_SITE` (empty: no analytics).

## Deployment

`apps/website/Dockerfile` is the monorepo variant of what `marmeon make:docker` writes: built from the repository's root, it
installs the workspace, builds the packages and the docs, then `pnpm deploy --prod` takes the website alone — its `files` (no
tests, no `.env`), its production dependencies, the framework's packages with their `dist/` (their manifests keep the
workspace's `exports` with the source condition — `marmeon` sets it only inside the workspace, so the copies run `dist/`) — and
the discovery manifest is written for exactly these packages. `marmeon build` runs without a key or any other secret; PID 1 of
the image is `tini` (signals, orphans). The pages are copied into `/app/content`: a new version of the docs is
a new image; `/app/content` also holds `content/legal` and `content/compare` (from `pnpm deploy`). `node:26-slim`, `USER node`, `NODE_ENV=production`, the root file system may be read-only (only `storage/` — the
rate limit's cache and the compile cache — is written). `apps/website/Dockerfile.dockerignore` keeps every `.env`, `node_modules`,
the builds and the other apps' code out of the build context.

```sh
docker build -f apps/website/Dockerfile -t marmeon-website .    # from the repository's root
```

`deploy/website/compose.yaml` runs it behind Caddy on one server: Caddy gets the certificate for `WEBSITE_DOMAIN`, speaks HTTP/1.1, 2
and 3, sets `Strict-Transport-Security` and compresses the pages (they carry no secret — an app's pages would, BREACH); it sets
`X-Forwarded-*` itself and drops a client's. The docs trust them from the Compose network's two subnets only (`SERVER_TRUSTED_PROXIES`,
IPv4 and IPv6 — with IPv6 on the network every visitor keeps their address for the search's rate limit), run read-only with a
`tmpfs` for `/tmp` and a `storage` volume, and Caddy waits for them to be healthy. Next to the file, a `.env` holds `WEBSITE_DOMAIN`
(`marmeon.com`, the apex; the docs are under `/docs`), `WEBSITE_REDIRECT_DOMAINS` and `APP_KEY` (never committed); then `docker compose up -d --build` — `WEBSITE_TAG=$(git rev-parse --short HEAD)` names the build,
and an older tag still on the machine starts again without one (the way back). The guide for a server — firewall, DNS, updates,
rollback — is [deployment](../../docs/deployment.md#one-server-with-compose).

```sh
WEBSITE_DOMAIN=marmeon.com
WEBSITE_REDIRECT_DOMAINS=www.marmeon.com, marmeon.de, www.marmeon.de, marmeon.dev, www.marmeon.dev
```

Every host in `WEBSITE_REDIRECT_DOMAINS` (comma-separated Caddy addresses; empty or unset: none) gets its own certificate and
answers `301` to `https://$WEBSITE_DOMAIN` with path and query kept. The target is the configured domain, never the request's
`Host`, so it is no open redirect; HTTPS on the `.dev` hosts is mandatory (HSTS preload), which is why they need a certificate too.
DNS: an `A` and an `AAAA` record for each of the six names to the server, before the first start (Let's Encrypt validates over
ports 80 and 443).
