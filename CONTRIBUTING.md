# Contributing to Marmeon

Thank you for helping. This page covers the rules for a contribution: the sign-off, the checks, pull requests and their labels. It says how a
release is made, and what the repository holds that the documentation does not: its layout, its own test suites and
benchmarks, and the inside of the framework's client. The principles the framework is built on are in the [README](README.md#principles); the
documentation is under `docs/` ([Writing documentation](#writing-documentation)).

## Sign your commits off (DCO)

Marmeon takes contributions under the [Developer Certificate of Origin 1.1](https://developercertificate.org/) (DCO), as the
Linux kernel and Node.js do — no contributor licence agreement. With the sign-off you certify that you wrote the change or have
the right to submit it under the project's licence (MIT, `LICENSE`; copyright [BespokeCode](https://bespokecode.de)). Every commit of a pull
request carries a `Signed-off-by` line with your real name and the e-mail of the commit:

```text
Signed-off-by: Jane Doe <jane@example.com>
```

`git commit -s` adds it (`git commit --amend -s --no-edit` for the last commit, `git rebase --signoff main` for a whole branch).
A check on every pull request (the DCO app) refuses commits without it. The text you certify:

```text
By making a contribution to this project, I certify that:

(a) The contribution was created in whole or in part by me and I
    have the right to submit it under the open source license
    indicated in the file; or

(b) The contribution is based upon previous work that, to the best
    of my knowledge, is covered under an appropriate open source
    license and I have the right under that license to submit that
    work with modifications, whether created in whole or in part
    by me, under the same open source license (unless I am
    permitted to submit under a different license), as indicated
    in the file; or

(c) The contribution was provided directly to me by some other
    person who certified (a), (b) or (c) and I have not modified
    it.

(d) I understand and agree that this project and the contribution
    are public and that a record of the contribution (including all
    personal information I submit with it, including my sign-off) is
    maintained indefinitely and may be redistributed consistent with
    this project or the open source license(s) involved.
```

## Set up

Node 26.10 or newer and pnpm 12 (the version in `packageManager` — `pnpm self-update` or Corepack-free `npm i -g pnpm@12.30.1`).

```sh
pnpm install
docker compose up -d   # Postgres, Redis, S3 and MySQL for test:pgsql, test:redis, test:s3 and test:mysql (this repository's containers only)
pnpm dev               # the web app (apps/web-app) on http://localhost:3000 — first its .env and database (apps/web-app/README.md)
```

`pnpm-workspace.yaml` holds the install policy: a release younger than three days is not installed, a package whose trust evidence got weaker is refused, and no dependency runs an install script. The compose services listen on `127.0.0.1` only.

Optional: [zizmor](https://docs.zizmor.sh) (`brew install zizmor` or `uv tool install zizmor==<version>`), so that `pnpm run ci` can check the workflows ([The workflows: zizmor](#the-workflows-zizmor)).

## Before you open a pull request

```sh
pnpm run ci            # every check CI runs: build, typecheck, lint, format, the test suites, sizes, types, docs, tarballs, image, release, workflows
```

`pnpm ci` without `run` is pnpm's own clean install — it checks nothing. The run has 19 parts (`pnpm run ci --list`;
[The repository](#the-repository) names them); some of them: `pnpm run ci --only test,lint`. `pack:smoke` and `image` need the
package store, the registry and Docker, `zizmor` needs [zizmor](#the-workflows-zizmor) — without them they are reported as skipped, which is not green.

- **Tests** come with the change — type guarantees as `@ts-expect-error` tests, behaviour in Vitest, a feature shown in
  `apps/web-app` (principle 9).
- **Bundle sizes are reported, not limited:** the `size` check puts a table of the client bundles, this branch against its base
  commit, into the job summary and fails only when a build or measurement breaks. A maintainer decides per pull request whether
  its growth is worth it; say in the description what the bytes buy ([The bundle sizes](#the-bundle-sizes)).
- **Tests leave nothing behind:** every run gets its own temporary directory (`TMPDIR`), and `pnpm test` fails with a list when a
  test leaves a `marmeon-*` entry in it. Make temporary directories with `tempDir('marmeon-…')` (`scripts/test/temp-dir.js`): it
  removes them when the test, or the file, is done. The root of an app whose modules come from the repository's fixtures is made with
  `workspaceTempDir('marmeon-…')` instead: it lies in `.tmp/` of the checkout (ignored by git), because migrations have to lie in the
  app or its workspace.
- **`pnpm check:source` holds** — the rules over the repository's own files ([next section](#rules-over-the-source-pnpm-checksource)).
- **A pull request** is one change; its title is its line in the release notes, and a maintainer gives it one release label
  ([Pull requests and releases](#pull-requests-and-releases)). You write no changelog entry. A breaking change or a security hardening
  gets its entry in [UPGRADING.md](UPGRADING.md) — impact, before → after, the way back — when the release is prepared; say in the
  description what an app has to do.
- **A change to a public API, an environment default or a command** changes its page under `docs/` in the same commit
  ([Writing documentation](#writing-documentation)).
- Code, comments and commit messages are in English; a commit subject says what the change does, in the imperative.

## The repository

```text
packages/*        the framework's packages, each with a short README for npm
apps/web-app      the app every feature is shown and tested in
apps/blank-app    an app without modules: what create-marmeon --minimal writes (pnpm template:sync), and what make:auth is tested against
examples/*        demos on the starter kit, each an overlay (files, edits, commands) that pack:smoke applies to its kit app and runs
apps/website      the documentation as a Marmeon app: docs/*.md and the policies at the root (pnpm website:dev; apps/website/Dockerfile, deploy/website)
docs              the documentation's pages, in the order apps/website/docs.config.ts lists them
scripts/ci.ts     pnpm run ci — its 19 parts, from the build to the release rules (below)
scripts/bench     pnpm bench — the start and the request path, measured (never a gate)
scripts/test      the test suite's temporary directory per run, tempDir() and workspaceTempDir() — the repository's own, not exported by a package
                  (pnpm test fails when a test leaves an entry behind)
deploy/website    the docs' Compose file and Caddyfile (one server)
.agents           the coding agents' roles and skills, for every agent tool ([Coding agents](#coding-agents))
UPGRADING.md      what changes for apps from one version to the next
.github           workflows/ (ci.yml: pnpm run ci in parallel jobs; release.yml: started by hand, staged publishing; pr-label.yml: the release label
                  check; api-label.yml: the API label check; kysely-canary.yml: the scheduled Kysely canary; codeql.yml and codeql/: code scanning; scorecard.yml: the OpenSSF Scorecard), zizmor.yml (the rules of the zizmor job), release.yml (the notes' categories,
                  generated) and release-base (the commit a release was prepared from)
```

```sh
pnpm run ci            # everything, as CI runs it (pnpm ci without `run` is pnpm's clean install)
pnpm test              # the test suite; test:pgsql, test:redis, test:s3, test:mysql against the containers (docker compose up -d)
pnpm website:dev       # the docs on http://localhost:3970
pnpm website:image     # the docs' image (apps/website/Dockerfile): built, run read-only and behind Caddy (deploy/website) — part of `image`
pnpm pack:check        # the tarballs: clean build, pnpm pack, no tests or leftovers, LICENSE, exact versions, publint, attw
pnpm pack:smoke        # create-marmeon from the tarballs, outside the repository: the starter kit (pnpm) and a blank app (npm) — install, tests, lint, build, start
pnpm api:check         # every package's public surface against its api.md (after a build); pnpm api:update rewrites the files
pnpm template:sync     # apps/blank-app → the template of create-marmeon (a test fails while they differ)
pnpm release:prepare   # the next version, changelogs and upgrade-guide heading from the merged pull requests (below); pnpm check-release checks the release rules
pnpm csp:probe --app apps/web-app --build --throwaway   # the CI check in headless Chrome under style-src 'self'
```

`pnpm csp:probe` checks guest and signed-in pages, a layer opened by deep link and by click, and failed visits in headless Chrome under a second
`style-src 'self'` policy. It needs Chrome (`--chrome <path>` or `CHROME`). With `--build` it builds the app before starting it. Pass `--url` to
probe an already running app. For the workspace web app, `--throwaway` pins the database settings to fresh SQLite files and seeds them
in development mode before starting the built app in production mode. CI runs this command in the check job.

`pnpm run ci` runs 19 parts one after the other, each with its exit code and time, and fails when one is red: `build`,
`typecheck`, `lint`, `format`, `check:source` ([below](#rules-over-the-source-pnpm-checksource)), `test`, then `test:pgsql`, `test:redis`,
`test:s3` and `test:mysql` against this repository's containers (`compose.yaml`, started as needed), `size` (the bundle sizes against the base commit —
[The bundle sizes](#the-bundle-sizes)), `types:check` (the apps' generated route and table types are current), `api:check` (each package's `api.md` matches its built declarations — [The API snapshot](#the-api-snapshot)), `website:check`,
`pack:check`, `pack:smoke`, `image` (the starter kit's image from `make:docker`, then the docs' image), `check-release` and `zizmor`
(the workflows, [below](#the-workflows-zizmor)).
`pack:smoke` and `image` without a package store, the registry or Docker, and `zizmor` without zizmor, are reported as skipped, never as green.
`--only a,b`, `--skip a,b`, `--bail`, `--no-compose` (the databases already run) and `--list` choose; `--shard i/n` runs one n-th
of the files of the selected test parts (Vitest's `--shard`; with no test part selected it is an error). `ci.yml` splits the parts
into jobs that run side by side (the checks, the tests as three shards `test (1/3)` to `test (3/3)`, the tarballs, the image,
Postgres as two shards `test:pgsql (1/2)` and `(2/2)`, Redis, MySQL as two servers `test:mysql (8.4)` and `test:mysql (9.7)`, S3, zizmor); a shard builds for itself, and a job's name is what a required
check of the repository would list. The jobs `test:pgsql` and `test:mysql` only wait for both Postgres shards and both MySQL servers and fail unless they passed, so the
name a required check lists stays the same.

### Coding agents

The subagents and skills the maintainers' coding agents use live in tool-neutral places, so Claude Code, Codex and other
tools share them:

- `.agents/roles/<name>.md` is the one source of a subagent: its text, and in the front matter `name`, `description`, the
  skills it reads first (`skills`) and the model settings per tool (`claude-model`, `claude-effort`, `claude-tools`,
  `codex-model`, `codex-effort`).
- `pnpm agents:roles` writes `.claude/agents/<name>.md` for Claude Code and `.codex/agents/<name>.toml` for Codex from it,
  and removes the files of a role that is gone. Change the role and run the command; `pnpm check:source` fails while the
  generated files differ ([rule 15](#rules-over-the-source-pnpm-checksource)).
- `.agents/skills/<name>/SKILL.md` holds a skill in the open format Codex reads. `.claude/skills` is a link to that folder,
  for Claude Code.
- `AGENTS.md` holds the rules for every agent; `CLAUDE.md` imports it for Claude Code.

### The test suites against real services

`pnpm test` runs every package's tests and the web app's on SQLite and in memory. Each run gets a temporary directory of its own
(`TMPDIR` points into it) and fails when a test leaves a `marmeon-*` entry behind; the framework's tests make theirs with
`tempDir()` of `scripts/test/temp-dir.js`. The cases for other backends run when their variable is set — the services come from
`compose.yaml` (`docker compose up -d`, ports of their own):

```sh
pnpm test:pgsql   # MARMEON_TEST_PGSQL_URL, DB_DRIVER=pgsql and DB_URL → postgres://marmeon:secret@127.0.0.1:55432/marmeon
pnpm test:redis   # MARMEON_TEST_REDIS_URL=redis://127.0.0.1:56379
pnpm test:s3      # MARMEON_TEST_S3_ENDPOINT=http://127.0.0.1:56333
                  # (MARMEON_TEST_S3_KEY / MARMEON_TEST_S3_SECRET default to the compose identity)
pnpm test:mysql   # MARMEON_TEST_MYSQL_URL, DB_DRIVER=mysql and DB_URL → mysql://root:secret@127.0.0.1:53306/marmeon (MySQL 8.4; CI also runs 9.7)
```

Each of them runs only the test files that use its service, not the whole suite again. `scripts/test/services.ts` derives the
selection from the source — nothing is listed or marked by hand — and `vitest.config.ts` makes one Vitest project per set of
services (`plain`, `pgsql`, `pgsql+redis`, …; `pnpm test:pgsql` is `pnpm test --project '*pgsql*'`, and a path filter still
narrows it). A file is selected for a service by the files it reaches through relative imports (never through a package
specifier, so import a `__fixtures__` file relatively; the selection throws on a package specifier that names `__fixtures__`):

- **Postgres**: a file reads `MARMEON_TEST_PGSQL_URL`; a test or helper file (anything in `apps/`, `scripts/`, `__fixtures__/`,
  `test-helpers/`, `*.test-support.ts` or a test) builds a `database: 'refresh'` app; the test lives in an app that depends on
  `@marmeon/database` (`DB_DRIVER` from the environment wins over the app's `.env`); a test or helper starts a nested Vitest
  (its refresh tests inherit `DB_DRIVER`).
- **MySQL**: a file reads `MARMEON_TEST_MYSQL_URL`; a test or helper that builds a `database: 'refresh'` app or starts a nested Vitest runs
  on MySQL too, each time with its own `DB_DRIVER` (`test:pgsql` and `test:mysql` set it). Apps in `apps/` stay on Postgres.
- **Redis** and **S3**: a file reads `MARMEON_TEST_REDIS_URL` or `MARMEON_TEST_S3_ENDPOINT`.

A suite that loops over `drivers` of a fixture runs on every server whose variable is set. The fixture spells the MySQL variable in pieces, so such a file
names `MARMEON_TEST_MYSQL_URL` itself (a comment is enough); `scripts/test/services.test.ts` checks it. A suite whose statements are SQLite's and Postgres's
SQL loops over `otherDrivers` instead, and MySQL has its own cases in the `mysql-*.test.ts` files.

Each project gets tripwire values for the services its files were not selected for: `DB_DRIVER=pgsql` with a Postgres URL, a Redis URL, an S3
endpoint and a MySQL URL on `not-selected-for-test-….invalid` hosts (which never resolve), so a file that reaches a service the rules do not
see fails in the plain `pnpm test` instead of silently dropping out of the service runs. An error that names
`not-selected-for-test-pgsql.invalid` (or `-redis`, `-s3`, `-mysql`) means exactly that: import the helper relatively, or extend the
rule in `scripts/test/services.ts` — do not change the test.

The random comparison of the query builder (`random-queries.test.ts`) builds the same statements in every run;
`MARMEON_TEST_RANDOM_SEED` chooses another first one and `MARMEON_TEST_RANDOM_COUNT` how many. Run a big count against a throwaway
server of your own, not the shared one.

Tests that assert something about wall-clock time (a ratio, an upper bound) live in a file `<name>.timing.test.ts`. These files run
in the `timing` project on SQLite, after all others and one at a time, so nothing of this run competes with the measurement; they need no
service, and `pnpm test:pgsql` and its siblings leave them out.

Tests that start processes — a file that, or a relative import it reaches, imports `node:child_process`, starts a nested Vitest,
imports `vite` as a value or builds a test app with the `ssr` option — run in their own projects, `<services>-process` (for
example `plain-process`, `pgsql-process`; `--project '*pgsql*'` takes both). They run after the other projects with half as many
workers as the machine has cores, or half the run's share under test slots (`MARMEON_TEST_PROCESS_WORKERS` sets the number), a 30 s test timeout and a 60 s hook timeout,
so what they take depends on their own work, not on the load next to them. The rule is in `scripts/test/services.ts`
(`startsProcesses`); a new file lands in the right project without being marked.

With `DB_DRIVER=pgsql` and `DB_URL` in the environment, refreshed test apps of any app use Postgres: the role needs the
right to create databases (one per worker, next to the configured one). With `DB_DRIVER=mysql` and `DB_URL` they use MySQL, and
the account needs the same rights to create and drop databases. Run `test:pgsql` and `test:mysql` for every change to the database,
sessions, auth, queues or locks — Postgres and MySQL find races SQLite hides. A session store of the framework is held to the shared suite in
`packages/session/src/stores/stores.test.ts`, the contract's test: compare and write in one atomic step.

### Test runs side by side

Runs of any suites may run at the same time, in one checkout or in several, against the one set of `compose.yaml` containers. Each
run tags the databases it creates with its host and process (`MARMEON_TEST_DATABASE_TAG`), drops its own at the end, and then
drops those of runs on this host whose process is gone. A database that starts with the configured name and an underscore and
contains `_<tag>_` is swept this way; a database without a tag is never dropped. Remove a database without a tag with
`docker compose down && docker compose up -d --wait` while nothing runs. The servers allow 300 (Postgres) and 500 (MySQL)
connections, room for two runs side by side; after `compose.yaml` changes, `docker compose up -d --wait` recreates the changed
servers, so run it while nothing runs.

The servers are shared, so a test keeps to its own names:

- Every database, role, user, Redis prefix and S3 root a test creates carries the run's tag or a random part.
- A test that looks at `pg_stat_activity` or the MySQL `processlist` filters by its own database or marker.
- No test runs a statement that reaches the whole server, such as `set password` or `set global` in MySQL, `alter system` in Postgres, `SCRIPT FLUSH` or `FLUSHALL` in Redis. Ending a connection (`pg_terminate_backend`, `CLIENT KILL ID`) is fine only for a connection the test opened itself.
- A test of a guard aims at a nonexistent account or at its own tables, so a guard that lets the statement through harms nothing.

A timing test can fail while another run is working; run its file again alone.

A big local run waits for one of the machine's test slots, so that parallel runs do not starve each other of cores. A run with at
least 50 test files takes a slot; a smaller one takes none. No run takes a slot in CI (`CI` or `GITHUB_ACTIONS` is `true`), with
`MARMEON_TEST_SLOTS=0`, in watch mode, or when another run that holds a slot started it. The last case sets `MARMEON_TEST_SLOT_HELD`;
do not set it by hand.

| Variable | Default | Effect |
| --- | --- | --- |
| `MARMEON_TEST_SLOTS` | `2` | The number of slots on the machine; `0` turns slots and the worker share off. |
| `MARMEON_TEST_SLOT_PORT` | `47130` | The first of the ports on 127.0.0.1 that stand for the slots. |
| `MARMEON_TEST_SLOT_WAIT` | `1800` | The seconds a run waits for a slot; `0` waits without limit. |
| `MARMEON_TEST_SLOT_FILES` | `50` | The number of test files from which a run takes a slot. |

A run with slots gets `floor((cores - 1) / slots)` workers for its projects, and half of that, at least one, for the process
projects. `MARMEON_TEST_SLOTS=1` gives a run all cores but one. `VITEST_MAX_WORKERS` replaces the share for the other projects. A
run below the file threshold takes no slot but gets the share. Without slots, a run uses half the cores for the process projects.

While every slot is taken, the run prints who holds them, now and every 30 seconds:

```text
Waiting for a test slot (2 of 2 taken): port 47130 says it is pid 4711 running "test --configLoader native --project *pgsql*" in "/work/marmeon" for 3m12s; port 47131 says it is pid 4720 running "test --configLoader native" in "/work/marmeon-2" for 0m41s.
```

A port that is taken by something that is not a run shows as "taken by something unknown", and a port that cannot be bound while
nobody answers shows as "cannot be bound and nobody answers". On Linux the default port 47130 lies in the range of ephemeral
ports (32768–60999), where any outgoing connection may hold it; set `MARMEON_TEST_SLOT_PORT` to a free range there. When no slot
comes free within the wait, the run fails with the same list and the advice: end a run (the pid in a line is what the answer on
the port claims, so the message names `lsof -nP -iTCP:<port> -sTCP:LISTEN` to find the real owner, never a `kill` command),
raise `MARMEON_TEST_SLOTS`, set `MARMEON_TEST_SLOTS=0` to run without a slot, or give `MARMEON_TEST_SLOT_WAIT` more seconds (`0` for
no limit).

A run makes the docs copy of the CLI (`packages/cli/docs`) when it is missing, under a lock (`packages/cli/.docs-ship.lock`), so two runs that start
together do not write it at the same time. `pnpm build` and `pnpm pack:check` do not take the lock. A lock written on another host or in another pid namespace (a checkout mounted into a container), and a lock without that
identity, is never taken over; a run that waits for one names the path to remove by hand once you know its holder is gone.

### Benchmarks

`pnpm bench` keeps the measurements in the repository — none of them is part of `pnpm run ci`, a laptop's noise (±3–5 % between
runs) would make a gate flaky:

```sh
pnpm bench boot --app apps/web-app                    # marmeon start → /up 200: median of 7, a breakdown from a CPU profile
pnpm bench login --base f785159 --without all         # the request path, A/B: this checkout against a commit, each side in a git worktree
pnpm bench people                                     # GET /people signed in
pnpm bench login --profile --base f785159             # CPU profiles of the measured requests: top lists (self, inclusive) and their diff
```

The request benchmarks boot the web app in-process (SQLite in memory, `SESSION_DRIVER=memory`) and send the requests through the
kernel as a browser would — the cookies as the server set them, the body read; none of the test helpers' work per response. Each
side runs from a `git worktree` under `$TMPDIR/marmeon-bench/` (this checkout as a snapshot with its uncommitted changes; before a
run each one must import what a measured process imports — a missing module reinstalls its `node_modules`), the sides
alternate in fresh processes, and the report gives the median, the mean's 95 % confidence interval and Welch's test per pair.
`--in-place` measures the checkout itself instead of a snapshot; the repository's own `apps/web-app/.env` (read under `.env.test`)
and the location of the worktrees changed results by several per cent, so every side runs from the same place.
`--without <measure>` (`session-hash`, `fetch-metadata`, `csp`, `epoch`; `all` for all four) switches one of the request path's
security measures off in one variant — counted, and refused when one still runs — so its cost shows on its own.
`--socket` sends the same requests to a bare `createServer` on `127.0.0.1` (one keep-alive connection, the body read) instead of
through the kernel. It measures the request listener of the measured side (`guarded` over the kernel's `fetch`), not the server
`listen()` builds. The client runs in the same process, so its HTTP parsing is in the numbers, the same for every side. Compare
`--socket` numbers only with each other; a side needs a checkout from `1a3e3b819` on, older ones are refused.

What one request cost the server at `0dd3448`, measured with `pnpm bench login` and `pnpm bench people` (`SESSION_ENCRYPT=false`;
median of 6 alternating runs, each the median of 3 × 10 000 requests) on an Apple M1 Pro (16 GB) with Node 26.10:

| Request | µs per request | without the four measures | at `f785159` |
| --- | --- | --- | --- |
| JSON visit of `/login` with a guest session — **the budget** | **≈ 117** | ≈ 115 | ≈ 141 |
| JSON visit of `/login` without a cookie (no session) | ≈ 87 | ≈ 85 | ≈ 112 (a session per request) |
| the `/login` document (HTML, CSP nonce) | ≈ 120 | ≈ 117 (without the CSP) | — |
| JSON visit of `/people` signed in (session, auth, queries, shared props) | ≈ 336 | ≈ 332 | ≈ 362 |

The measures cost, each switched off on its own: the session id's hash ≈ 0.3 µs per request with a cookie (`crypto.hash`), the
Fetch Metadata stage nothing on a GET (it checks unsafe methods only; ≈ 0.4 µs per POST), the CSP ≈ 1.5 µs per request (its
middleware) and ≈ 3 µs per document (the nonce, the header), the tab-sync epoch ≈ 0.9 µs per page (a memoized HMAC).
`SESSION_ENCRYPT=true` adds ≈ 9 µs to a request with a session (≈ 18 for `/people`): one decryption, one encryption.

What took the time back after `f785159` (CPU profiles, `pnpm bench login --profile --base f785159`): the cookie encryption moved
from WebCrypto (≈ 18 µs per call, three calls per page) to `node:crypto`; at most one copy of a response per request
(`editableResponse`, instead of four or five); the middleware list sorted once per route instead of per request; fewer
allocations in the container's lookups; the cookie headers serialized once; a cheaper request translator. Without the encryption
change the rest alone is level with `f785159`, within the noise.

## Rules over the source: `pnpm check:source`

A part of `pnpm run ci` (`scripts/check-source.ts`, its tests in `scripts/ci.test.ts`): rules a test of one package cannot see,
checked over every file of the repository — tracked, or new and not ignored. Exit 1 lists every hit as `path:line: text`.

1. **The old name is gone**: no file and no path says the framework's name from before 0.1.0, in any letter case.
   Allowed is the company name and its website's URL only (the `LICENSE` holder — every copy, the policies, the licence rule of `check-release`):
   nothing was released under the old name, so there is no rename hint. Code that must spell the old name — a test — builds it
   from parts (`['Bes', 'poke'].join('')`); the rule knows no file exceptions.
2. **No app installs a validation engine**: apps, the starter's template, the `make:auth` stubs, scripts and what the `make:*`
   generators write validate with `rules` of `@marmeon/validation` — no file outside a package's `src/` imports Valibot (in code or in
   a generator's template text), and no `package.json` of an app or of the template lists it. Inside `packages/<name>/src/` Valibot
   stays an internal engine. A test that must write the import builds the name from parts as well.
3. **`NODE_ENV` is checked positively**: no `!== 'production'` / `!= 'production'` (any quotes, either side), no
   `NODE_ENV === 'production'` and no `import.meta.env.DEV` / `!import.meta.env.PROD` (Vite derives them from `NODE_ENV ===
   'production'`: a build with any other value, or none, is `DEV`) in code people run or copy — a package's code
   (`packages/<name>/src/` and the stubs), the starter's template (`packages/create-marmeon/template/`) and the apps (`apps/<name>/`);
   tests, type tests and fixtures aside — comments count too. Either sends a missing `NODE_ENV`, which is production, down the
   development branch. Development branches ask
   `process.env.NODE_ENV === 'development' || process.env.NODE_ENV === 'test'` inline (a client build folds it away), server code
   `environment.isDevelopment()` / `environment.isProtected()` of `@marmeon/core`.
4. **The old prefix of API tokens is gone**: `AUTH_TOKEN_PREFIX` defaults to `marmeon_`; no file says the two letters and the
   underscore of before in front of a digit, a `|`, a quote, whitespace or a line's end, anywhere. Tests spell it from parts like
   the old name.
5. **The docs speak to their readers**: no page under `docs/` carries the placeholder marker as a line of its own
   ([Writing documentation](#writing-documentation)) — every page is written. The pages, the packages' READMEs, the root
   `README.md`, the three policies the docs show (`UPGRADING.md`, `CONTRIBUTING.md`, `SECURITY.md`), what every new app copies
   (the starter's template `packages/create-marmeon/template/` and the packages' stubs `packages/<name>/stubs/`) and what a
   reader of one of the apps sees first (its `README.md` and `.env` files), the examples (`examples/`) and the skills the CLI
   ships (`packages/cli/skills/`) compare Marmeon with no other framework. Each part is an entry of `DOC_TEXT_RULES` with its
   pattern and the files it reads; the names the pattern lists are the tools the website compares Marmeon with, so extend it when the
   website compares a new one. A line is matched on its own, so a name broken across two lines is missed. The website's own pages (`apps/website/modules/site/`) and its comparison pages
   (`apps/website/content/compare/`) are not read, because the site may name other tools.
6. **The framework's messages speak to app developers**: no string of a package's code (`packages/<name>/src/`, tests and
   fixtures aside) or of its launchers (`packages/<name>/bin/*.js`) names a decision number, a wave or another framework —
   errors, warnings, solutions, command descriptions and output, the files the `make:*` generators write and the devtools'
   pages reach every app. Only strings count, read with oxc-parser; comments, names and regular expressions are rule 7's.
7. **No references to the private record**: no tracked file names a decision number (an `E` and two or three digits as a word
   of its own — a hex value, an exponent, `E2E`, `E.164` or `E164` is none), a wave or a step of the maintainers' plan, a
   personal date or a path into the maintainers' notes — a comment says what holds and links a page under `docs/`
   ([Comments](#comments)). `pnpm pack:check` holds every file of the packed tarballs to the same patterns.
8. **No mutant is switched off without a reason**: every `disable` comment of the mutation tester in code
   (`// Stryker disable next-line <Mutator>[, <Mutator>]: <why>`, also inside `/* */`; comments are read with oxc-parser, in
   Stryker's own grammar) names its mutators and gives a reason of at least three words after a colon directly behind them — why the
   mutant changes nothing anyone can observe. A range (`disable` without `next-line`) must be closed by `restore` comments
   covering every one of its mutators later in the same file and never covers `all`; `disable next-line all: <why>` needs only its reason.

9. **The internal subpath of a package is not API**: no code file outside `packages/<name>/src/` imports
   `@marmeon/<name>/internal` (the framework's own packages mark their routes with it). Apps, stubs, templates and scripts decide
   access with `everyone` or a check.

10. **Every deprecation shows the way forward**: each `@deprecated` tag in `packages/<name>/src/` (tests and fixtures aside) names
    the replacement (`Use {@link x}` or ``Use `x` ``), links the docs (`docs/<page>.md#<anchor>`, which the docs link test checks
    against the real page) and says when it goes (`Removed in x.y`):
    `@deprecated Use {@link isSensitiveRememberField}. Removed in 0.5; docs/forms.md#remembering-input.` Each
    `deprecated(id, message, removeIn)` call has three string literals: an id `<package>.<name>` whose package is the file's and
    that no other call uses, the message, and `removeIn` as `major.minor`. The version must lie after the current one — otherwise it
    is a typo or overdue. From 1.0 on it is a major version (`Removed in 2.0`). [Package development](docs/package-publishing.md#deprecating-an-api) shows both.

11. **Only `@marmeon/database` imports the query builder**: no code file outside `packages/database/src/` (the other packages
    and their tests, apps, the template, stubs, scripts, the templates of `make:*`, the edits of an example) names `kysely` as a
    quoted module specifier — `import`, `import type`, `export … from`, `import()`, `require()`, `import.meta.resolve()`, any
    subpath such as `kysely/helpers/postgres` — and no code block of a docs page or README of a package, app or example imports
    it. No manifest but `packages/database/package.json` installs it — the root `package.json` is checked too, `pnpm-workspace.yaml` is not: not as a dependency, an alias (`npm:kysely@…`), a bundled
    dependency or an override. Packages and apps take the builder, `sql`, `Kysely`, `Transaction` and the types
    (`Connection`, `SelectQuery`, `ColumnReference` …) from `@marmeon/database`. `UPGRADING.md` may show an old import.

12. **No test is retried**: in every test file and every Vite or Vitest configuration — the framework's tests, the stubs, the
    template and the examples alike — each property `retry` is refused unless its value is `0` or `{ count: 0 }`, as are `.retry()`
    on `it`/`test`/`describe` and `--retry` in a `package.json` script. So that nothing hides a retry from the rule, so are an
    options argument of a test that is not an object literal or that spreads another object, and a name that takes over `it`/`test`
    (`const t = it`, `t = it`; an alias in an import or a destructuring counts as the export, and the result of a call such as
    `it.skipIf(x)` or `test.extend({})` is bound the same way without being refused). In a test file, a `retry` in an object passed directly to a call
    or a `new` outside the test API (`expect(config).toMatchObject({ retry: 3000 })`) is something else and passes; in a
    configuration nothing does. The rule catches a retry written by accident, it is no barrier against one who sets out to get around it. A test that passes on the second try measures noise:
    prove the property without a clock (count the work), or move the measurement of time into a `<name>.timing.test.ts`. There is no
    list of exceptions.

13. **No lint rule is disabled without a reason**: every `eslint-disable` or `oxlint-disable` comment in code (`-next-line`, `-line`
    or a range, also inside `/* */`; comments are read with oxc-parser) gives its reason after ` -- `, at least three words — why the
    rule is wrong for this line. `// oxlint-disable-next-line no-control-regex -- control characters are exactly what it removes`.
14. **Real paths come from the system**: no `realpathSync` without `.native` (a call, a value such as `map(realpathSync)`, or an alias), no
    `fs.realpath(` and no `realpath` imported from `node:fs` in a package's sources or launchers (`packages/<name>/src/` and `bin/`; tests,
    type tests and fixtures aside). The JavaScript implementation joins a link's target with `path.resolve`, so with
    `d -> ../outside/sub` and `evil -> d/../x` it answers `x` inside the root while the kernel lands in `outside/x`; a containment
    check built on it passes what escapes. `realpathSync.native` asks the system, and `realpath` of `node:fs/promises` already does.

15. **The coding agents are the ones their roles make**: `.claude/agents/` and `.codex/agents/` hold exactly the files `pnpm
    agents:roles` writes from `.agents/roles/` ([Coding agents](#coding-agents)) — none missing, none changed by hand, none left
    from a removed role. A file there that no role makes and that lacks the generated note is someone's own and is not checked.

A new rule joins the same script, with its test.

### Environment variables

The names of the variables are frozen, and `scripts/env-names.test.ts` holds them to these rules; the
list is `docs/configuration.md` › "Every variable", compared with the `Environment` sections of every `api.md`:

- A variable starts with the prefix of its area; only `NODE_ENV`, `PORT`, `HOST` and the names of the OpenTelemetry specification have none.
- `<AREA>_DRIVER` picks a driver, `<AREA>_CONNECTION` names a connection of the database or Redis, never anything else.
- A duration ends with its unit (`_MILLISECONDS`, `_SECONDS`, `_MINUTES`, `_HOURS`, `_DAYS`); a name with one of the words
  `LIFETIME`, `TIMEOUT`, `DELAY`, `EXPIRE`, `EXPIRES`, `EXPIRY`, `EXPIRATION`, `THROTTLE`, `RETRY`, `HEARTBEAT`, `WITHIN`, `AFTER`, `INTERVAL`, `TTL`, `AGE`,
  `DURATION`, `WINDOW`, `PERIOD`, `GRACE`, `IDLE`, `BACKOFF`, `WAIT` or `STALE` is read as one (whole words: `USER_AGENT` is none). An abbreviated unit (`_MS`, `_SEC`,
  `_MIN`, `_HRS`) is refused.
- A switch is read with `env.boolean()`: no `env.in(['true', 'false'])`, no `true|false` pattern and no compare with `'true'` in a package's
  source, and no variable that reads `true` and `false` as text.
- One variable has one meaning: two configs of a package do not read it differently.
- One name has one default: every package that reads a variable gives it the same default, or leaves it optional in all of them.
- A retired name is never given out again.

A rename is a `breaking` pull request with `.renamed()`; its `UPGRADING.md` entry is written when the release is prepared, and the description says what an app renames.
A new variable adds its row to the table.

## Dependencies of drivers

A driver of another package, such as a queue driver for SQS, comes through the static record of its provider
(`static queueDrivers`), never through a change to the service's own package; see [drivers](docs/drivers.md).

Third-party driver libraries follow one rule. Each package README names the part that applies to it, with the exact install
command, and the [package development](docs/package-publishing.md#dependencies-of-drivers) page explains it to package authors:

1. A package that wraps exactly **one** third-party driver and is useless without it lists it in **`dependencies`**, at a caret
   range of the tested major: `@marmeon/redis` → `redis`, `@marmeon/validation` → `valibot` (its engine, never re-exported). The app
   installs the package, nothing else.
2. A package with **several** selectable drivers (usually with a built-in one) keeps the third-party drivers as **optional peers**,
   and its error names the **exact** install command with the major — `pnpm add @aws-sdk/client-s3@^3 @aws-sdk/s3-request-presigner@^3`
   (storage), `pnpm add mjml@^5` (mail), `pnpm add pg@^8` (database). Where the driver is surely used (an S3 default disk, a
   Redis cache), the start fails with it, not the first request.
3. A library whose instance or types the app must **share** stays a **peer** — the OpenTelemetry API, React, Vite. A dependency would
   install a second copy, and the app's SDK would register on an API the framework never reads.
4. Decided exception: **`nodemailer` is a dependency of `@marmeon/mail`** — no dependencies of its own, the production path.
5. Decided exception: **`@simplewebauthn/server` is a dependency of `@marmeon/auth`** — passkeys are a required standard and their
   verification is security-critical, so a proven implementation; loaded only by `@marmeon/auth/passkeys`.
6. Decided exception: **`kysely` is an exact dependency of `@marmeon/database` only** — no caret. The other packages take the builder
   and its types from there. The builder's shape is public API and the security plugins are tested against exactly this version.
   A Kysely update is a pull request of its own that changes its manifest. Once a week the
   workflow `.github/workflows/kysely-canary.yml` installs the newest Kysely under the `next` tag over that pin on its runner
   (nothing is committed), builds, typechecks and tests `database`, `table` and `queue`, and fails when something breaks or a
   new builder method or statement is unclassified. It is no required check and opens no issue: a red run is the cue to prepare the update. A version younger than the
   release-age gate of `pnpm-workspace.yaml`, or a `next` not newer than the pin, is skipped with a note in the run's summary
   (green). A schedule runs only on the default branch and GitHub disables it after 60 days without activity in the repository, so
   start the workflow by hand once after it merges. It runs
   code nobody pinned, so `pnpm check-release` holds it to a schedule and a manual start (never a pull request or a push), the
   `contents: read` permission and no secret, a checkout without credentials, actions pinned by SHA, and no cache, restored or saved.
7. Decided exception: **`@modelcontextprotocol/server` is an exact dependency of `marmeon`** (the CLI package) — the official SDK of
   the protocol `marmeon mcp` speaks, loaded only by that command (`import()` after the check for `NODE_ENV=development`, only
   from `packages/cli/src/mcp/`). The tool schemas and the protocol negotiation are tested against one version. An update is a
   pull request of its own; `@modelcontextprotocol/client` at the same version is a devDependency of the repository for the tests.
8. Decided exception: **`oxc-transform` is an optional peer of `@marmeon/core`**, at `>=0.157.0 <1.0.0` — it compiles the mail views of an
   app (`modules/*/mail/**/*.tsx`) in development and in `marmeon build`; a production start runs the build's output and never
   loads it. An app that has mail views installs it as a devDependency; without it the load hook names the install command.
9. Decided exception: **`@faire/mjml-react` is an exact dependency of `@marmeon/react`**, imported only by `src/mail/implementation.ts`;
   no name or type of it is public. The components of `@marmeon/react/mail` are Marmeon's own wrappers with their own prop types
   and run-time checks, so a fork or another library replaces it without an app noticing. An update is a pull request of its own;
   `packages/react/src/mail/implementation.type-test.ts` and `scripts/mail-implementation.test.ts` hold the version to the props and
   to the `mjml` range the framework is tested against, and `pnpm api:check` refuses a name of it in a declaration or the snapshot.

A driver sub-package (`@marmeon/<package>-<driver>`) only when a driver brings its own code and configuration — ask first. Optional
peers on other framework packages (`@marmeon/queue` for `mailer.queue()`, `@marmeon/redis` for a Redis cache) are a different
thing: the coupling between the framework's packages. `pnpm pack:check` holds every packed manifest to the rule (`DRIVER_RULE` in
`scripts/packages.ts` — a new driver gets its line there), and `pnpm pack:smoke` boots the starter kit on the Redis drivers without
`redis` in its `package.json`, sends a mail over SMTP from the production install, and starts it with an S3 default disk and no AWS
SDK (the exact command, exit 1).

## Pull requests and releases

The framework is released in lockstep: every `@marmeon/*` package, the CLI `marmeon` and `create-marmeon` always have the same
version. Nobody writes a changelog entry: the release notes are made from the pull requests merged since the last release.

### Pull requests

- **One change per pull request.** Its **title is its line in the release notes**: in the imperative, saying what the change
  does, like a commit subject (`Add a dry-run flag to make:migration`, not `dry-run` or `Fixes #12`).
- **Exactly one label**, set by a maintainer at review, sorts it into the notes: `breaking` (an app has to change something),
  `hardening` (a security hardening an app may notice), `feature` (something new), `fix` (a bug fixed), `docs` (documentation
  only) or `internal` (tests, tooling, refactoring — no line in the notes). A `hardening` pull request may break an app in a minor
  or a patch ([What is public API](docs/releases.md#what-is-public-api)) and counts as a fix for the version; a vulnerability fix
  that changes nothing an app relies on stays `fix`. The `release label` check fails a pull request with none or with two;
  contributors need not label.
  A `breaking` or `hardening` pull request says in its description what an app has to do — the release preparation turns that into the
  upgrade guide's entry.
- **Pull requests are squash-merged:** the title and `(#N)` become the commit's subject, and the pull request keeps its
  individual commits on GitHub. Merge commits and rebase merges are switched off.
- **Only release preparation writes the `CHANGELOG.md` files and the package versions;** a pull request that edits them is sent
  back at review. A breaking change's or a hardening's entry in the upgrade guide is written there too ([The upgrade guide](#the-upgrade-guide)).

### The API snapshot

Every package with an entry point has a `packages/<name>/api.md`: its public surface as the built `.d.ts` files emit it, so a
change to what an app can import shows in the pull request's diff. `pnpm api:check` (part of `pnpm run ci`, after the build)
fails on any difference; `pnpm api:update` builds and rewrites the files — commit them with the change that caused it. A
conflict in an `api.md` is never merged by hand: take either side, run `pnpm api:update`, commit.

Per entry point (every subpath of `exports` with `types`, except `./internal`) the file lists each exported declaration without
its comments, sorted by name: **Stable**; **Referenced, not exported** — the local helper types and `@internal` exports that a
public signature names, because their shape is public too; **Augments** — `declare module` and `declare global` blocks of the
files the entry reaches (a file belongs to the first entry that reaches it); **Experimental** — what is experimental (below).
Members and declarations tagged `@internal` are left out, a `@deprecated` declaration carries a `// @deprecated` line, and a
re-export from another package is the `export … from` statement (its declaration is in that package's snapshot). Below the
entry's heading, "Types from other packages" names the libraries whose types the entry's declarations mention.

A retired environment variable (`.renamed()`) is listed under Environment as `OLD` → `NEW` (renamed), so a lock stands in the diff like a variable.

Experimental has three forms, one source each: a whole entry point or package through `marmeon.experimental` in the
`package.json` (`true` for every entry point, variable and command of the package, or a list of subpaths such as
`["./preview"]`); one option of an options interface through `@experimental` in the JSDoc of the member, which the
snapshot takes out of its declaration and lists as the item `<Declaration>.<member>`; one command through `static experimental
= true` on its class (`marmeon list` and `--help` say so). Experimental variables and commands stand in a section `## Experimental`
of the package. `pnpm api:check` fails unless `docs/releases.md` › "What is public API" › "Experimental" names every experimental
entry point (`@marmeon/x/y`), package and command (`marmeon tinker`) as inline code in a list item, and names nothing else. The helper types an experimental entry names but does not export are listed apart under "Experimental, referenced (not exported)", so a name nobody can import stays visible. `api label` does not
enforce Experimental, but moving something from Stable to Experimental removes it from the stable surface: label it `breaking`.

A class, function, constant or enum that an entry exports only as a type (`export type { Foo }`) carries a `// type-only` line:
an app can no longer `new` it. A public signature must not name a type of another package's `./internal` (no snapshot holds
its shape), and an entry cannot export a module of its own package as a namespace; `pnpm api:check` reports both. Stability is
transitive: a stable item — a stable declaration without its `@experimental` members, an augmentation or a re-export of a
stable entry — must not name a type that only experimental entry points export or that is marked `@experimental`, in its
own package or another one (the check walks through a helper type that no entry exports); `pnpm api:check` names the item,
the type and the file that declares it — mark the item or member `@experimental`, or name a stable type. A
`FOREIGN_TYPES` entry that no entry point of its package uses any more is reported, so it gets deleted with the change that
made it unnecessary.

One exported name stands for one declaration: when two entry points of the framework (stable or experimental, not `./internal`
or `@internal`) export the same name, they must export the same declaration — a re-export, or a helper type with the same text such
as `Simplify` — or `pnpm api:check` names both files and asks for a rename. The only exceptions are a typed view of the
same value, each with its reason in `SAME_VALUE` of `scripts/api-names.ts`, and the names of parallel entry points. Two entry
points of one package that offer the same names on purpose, each entry's own version of one thing, are listed in `PARALLEL_ENTRIES`
of that file with each name and its reason: such a name has exactly two declarations, one in each. A listed name that no longer
collides fails the check until its line is deleted.

A span of time is a `Duration`, or a number with its unit in its name ([docs/time.md](docs/time.md#spans-of-time)): a member, a
parameter or a return value of a stable entry whose name ends in a span word (`timeout`, `ttl`, `delay`, `maxAge`, … — the list is
`SPAN_WORDS` in `scripts/api-spans.ts`) and whose type holds a bare `number` fails `pnpm api:check`. A number that is no span
for the framework, such as a point in time or a field the WebAuthn JSON defines, or a parameter of a contract an app implements
([docs/time.md](docs/time.md#spans-of-time), rule 4), stands in `SPAN_EXCEPTIONS` with its reason. A listed name that follows the
rule fails the check until its line is deleted. The check holds the position too: a positional parameter whose name, without a
unit (`Seconds`, `Ms`, `Milliseconds`, `Minutes`, `Hours`, `Days`), is a span name and whose type is a bare `number` fails,
because a span in a position of a parameter is a `Duration` or moves into an options object. So does a parameter named only for its unit (`seconds`, `ms`, `minutes`, …) with a bare `number`.

What a package keeps behind `./internal` is for other packages: `pnpm api:check` fails for a name of an `./internal` entry that no file outside its package imports (imported by the code or tests of another package), and for a class that a public signature names but no entry point exports (mark the member that names it `@internal`, or export the class). A name that stands on purpose is in `INTERNAL_EXCEPTIONS` of `scripts/api-internal.ts` with its reason. A listed name that follows the rules fails the check until its line is deleted.

A public constructor or member of a stable class that nothing outside its package uses is not API either: `pnpm api:check` (the `members:` block) fails for a constructor or member that no docs page, README, app (tests included), starter file or `stubs/` file uses, and for one that only the code of other framework packages uses — those may keep calling it once it is `@internal`, which hides it from the snapshot only. A use is `.member` or `?.member` in the text of such a file (`new Class(` for the constructor), Markdown read whole, so `session.flash()` in prose counts; the tests of a framework package never count. A class that a file of the docs, an app or the kit extends keeps its members, since they are the contract of a base class; a new public method of a class that apps extend needs a `Low` line in the upgrade guide, since a subclass may already have a member of that name. Not checked: `private`, `protected` and `#` members, `@internal` and `@experimental` ones, abstract and error classes, computed keys, `toString`, `toJSON`, `valueOf` and `then`. The match is by name, so a common name (`get`, `size`, `run`) is found somewhere anyway and escapes the check; the review of the snapshot catches the rest. A member that stays public on purpose is in `MEMBER_EXCEPTIONS` of `scripts/api-members.ts` with the reason an app needs it (the key `<entry> <Class>.*` covers a class, `<entry> *` an entry point). A line that matches nothing any more fails the check. `pnpm api:usage <entry> --members` (after `pnpm build`) shows per constructor and member where it is used.

The same goes for a function, a constant and a type: `pnpm api:check` (the `exports:` block) fails for one of a stable entry point that no docs page, README, app (tests included), starter file or `stubs/` file uses (an import, also through an entry point that re-exports the name, or the name as code in a Markdown page), and for one that only the code or a `bin/` launcher of other framework packages uses; mark it `@internal`, stop exporting it, or list it. A type that a public declaration names is not checked (its shape is public anyway), nor are classes (the members rule covers them), re-exports, `@experimental` exports and names ending in `Error`, `Config` or `ServiceProvider`. An export that stays public on purpose is in `EXPORT_EXCEPTIONS` of `scripts/api-exports.ts` with the reason an app needs it (`<entry> *` covers an entry point). A line that matches nothing any more fails the check. `pnpm api:usage <entry> --files` shows per name where it is used.

An entry point may only expose the types of the libraries `FOREIGN_TYPES` in `scripts/api.ts` lists for its package (Node's
built-ins, `@marmeon/*` and `marmeon` are free); `pnpm api:check` fails otherwise. Each entry says why it is there — a peer the
app installs, or the change that removes it. Add an entry only for a peer, and give a type of your own to anything else.

A library a package builds on and never shows stands in `IMPLEMENTATION_ONLY` of `scripts/api-implementation.ts` (`@faire/mjml-react` for
`@marmeon/react`): `pnpm api:check` fails when any `.d.ts` under the package's `dist/` names it, also one no entry point reaches, when
the `api.md` lists it under "Types from other packages", or when a source file other than the listed adapter imports it.

The same file ends with the package's **Environment** and **Commands**, read from the built code of the providers its
`package.json` lists under `marmeon.providers` (`static config`, `static commands`) and, for the CLI, its built-in commands.
A variable shows its default as JSON, or `required`, or `optional`; a default that only a config's `resolve` sets is not
seen. A command shows its usage and its sorted options with their types — never its description, whose wording is no API.
A command with `static hidden` is listed apart under **Hidden commands (not API)** and is no API, except those in
`HIDDEN_COMMANDS_IN_API` of `scripts/api.ts`, each with its reason; a key that names no hidden command fails `pnpm api:check`.
Exit codes cannot be read from the code; tests secure them. A config whose `env` is not made by `env({ … })` fails
`pnpm api:check`, because its variables cannot be listed.

`pnpm api:usage <entry>` (for example `pnpm api:usage @marmeon/core`) lists, per export of an entry point from its `api.md`,
the docs, apps, kit files, neighbour packages and tests that import it outside the package, with a first guess — `keep`,
`testing`, `internal` or `drop` — for where the export belongs; `--files` names the importing files, `--json` prints the data.
An export that a public declaration of another entry or package names (`namedBy`) is always a `keep`, since an app would
otherwise meet it as a type it cannot import.

A pull request that changes an `api.md` needs matching labels. The check "api label" (`.github/workflows/api-label.yml`,
`scripts/api-label.ts`) compares the merge commit GitHub builds for the pull request with its first parent, `Experimental`
and hidden-command items left out — so what merged into the base meanwhile is not counted as its change. A **removed** entry needs `breaking`, or `hardening` for a security
hardening; a removed `Referenced, not exported` item counts as a change, since an app cannot import it by name. A **changed** entry needs
`breaking` or `hardening`, or `api-compatible` when no app breaks — a loosened parameter, or a constructor that is only exported as a type
(core's `EnvString` and its kin), which no app can call anyway; `api-compatible` never covers a removal. A **new** entry needs
a release label other than `docs` and `internal`; a new `Referenced, not exported` item is none, and under these two labels it counts
as a change. Environment variables and commands are entries like any other; hiding a command
moves it out of Commands, so it counts as a removal and needs `breaking` (or `hardening`). The check
reminds and does not protect — a pull request runs its own copy of the workflow, the review is the protection — and it runs on
untrusted code, so it holds no token and installs nothing: `pnpm check-release` keeps that shape, down to the files the script
may import. What it says about a fixture or a migration depends on the releases at the time of the run: a pull request that was green can merge
after a release shipped the file it changes, unless the ruleset of `main` requires the branch to be up to date, so that the check runs
again on the merge commit.

#### Fixtures of stored and wire formats

A format that outlives a process — a stored record, a cookie, a message between two nodes — keeps one fixture per supported
version in `packages/<name>/src/__fixtures__/formats/<format>/v<N>[-<case>].<ext>`. One test of the package reads every file
of that directory and checks that the code still reads it, or refuses it once its version is no longer supported, so a
fixture nobody tests cannot sit there. The directory is append-only from the first release that ships a fixture: a new version adds a
fixture and leaves the old ones, but a fixture that no release has shipped yet may still change or go.
Only a version that was once supported gets a fixture; data without the mark is a negative case written inside the test.
A signature under a key derived from `APP_KEY` (signed URLs, live and upload tokens, session fingerprints, reset seals,
device cookies) has no fixture file of its own, so its known values stand as literals in its package's tests, under the current and a previous
key (the session epoch: the current key only); changing such a literal is a change of format.
"api label" asks for `breaking` (or `hardening`, for a security hardening) when a pull request changes, renames or deletes a file under `formats/` that a release ships: any
`vMAJOR.MINOR.PATCH` tag (no pre-release) contains it, or the last release commit of the base does, which counts before its tag exists.
A new file and a file no release contains are free. When the check finds no release tag (no tags, a shallow checkout) every file
counts as shipped. `api-compatible` does not lift that — an old node or old data would otherwise read something else without
anyone noticing before a rolling deploy.

The DDL the schema builder writes is held the same way, per dialect, in `packages/database/src/__fixtures__/formats/ddl/{sqlite,pgsql}/`
(`schema/ddl.test.ts` compares byte for byte; the Postgres files are written against the Postgres major in `compose.yaml`).
`MARMEON_UPDATE_DDL=1 pnpm test:pgsql packages/database/src/schema/ddl.test.ts` writes them again — for a new group or a new
file only. A changed v1 file means old migrations build another database, which is `breaking`.

### The upgrade guide

`UPGRADING.md` has a section `## Upgrading to <version> from <version>` for every breaking release and every release with a
`hardening` pull request. `pnpm check-release` (a part of `pnpm run ci`) refuses a section that is not headed exactly so — level 2, the version as x.y.z, steps as `###` inside it; any
other heading that starts with "Upgrading to" or "Upgrading from" is refused. A section's `from` is the line directly below it
(for 1.0.0 any 0.y.z), its entries are listed in `UPGRADING_ANCHORS` (`scripts/check-release.ts`) and every listed entry must
stand under its release with its impact and its likelihood. A breaking release is a version `0.y.0` (y of 2 or more) or `x.0.0`
(x of 1 or more), and `check-release` asks for its section; a patch or a feature release asks for nothing unless its changelog
section lists `### Security hardening`: then `check-release` asks for its section with that step and at least one entry.
Prerelease versions are refused. An entry is a `####` heading that starts with its impact (`#### High: …`, `Medium:` or `Low:`) under the section, and
a line `*Likelihood of impact: high|medium|low…` in its body.

### Preparing a release

Preparation is one command, again as often as needed. It needs a clean working tree, `HEAD` equal to `origin/<branch>` (`main`
or the maintenance branch) and an authenticated `gh` with write access to the repository (it asks GitHub to generate the notes):

```sh
git describe --tags --abbrev=0 --match 'v*'   # the last release
pnpm release:prepare --dry-run                # the version and the notes it would write; nothing written
pnpm release:prepare                          # write them and print the next steps
```

- **The version** comes from the last tag and the labels of the pull requests merged since: below 1.0 a `breaking` pull request
  makes a minor, anything else a patch; from 1.0 on `breaking` makes a major, `feature` a minor, anything else (`hardening` too) a patch. On a
  maintenance branch `breaking` is refused (it would leave the line); `hardening` is not. It stops while a merged pull request has no label and names
  it. Every published package gets the version and the same `## <version>` section on top of its `CHANGELOG.md` —
  `### Breaking changes`, `### Security hardening`, `### Features`, `### Fixes`, `### Documentation`, new contributors, the full-changelog link. Sections of
  maintenance releases that `main` does not hold yet are carried over from their tags.
- **1.0 and release candidates:** `pnpm release:prepare --major` makes `1.0.0` from a 0.x release whatever the labels ask for
  (from 1.0 on it is refused: the labels decide); it says whether a merged pull request is `breaking`. `--rc` makes a release
  candidate `x.y.z-rc.N` of the version the labels (or `--major`) ask for: the first run `-rc.1`, a run after `v<x.y.z>-rc.1` is
  tagged `-rc.2`, and so on, for the same release. When the labels (or `--major`) come to ask for a higher release than the
  candidates lead to, they replace them: the version starts over (`--rc` at `-rc.1`), the log names the replaced candidates and
  their changelog sections stay. Candidates are made on `main` only. A run without `--rc` after a candidate makes the release itself. A
  candidate has its own changelog section, with the notes since the previous candidate; the release's section covers everything
  since the last release, and the candidates' sections stay below it. Only the release gets the `UPGRADING.md` heading (also for hardening). The
  deprecation check below sees the version already (`--major --rc` is refused for what `1.0.0` would be refused for). Other
  prereleases (`beta`, `alpha`) are not supported.
- **A breaking release** gets the heading of its `UPGRADING.md` section and a placeholder comment naming the pull requests.
  Replace it with one entry per breaking pull request (impact, before → after, the way back) and list the anchors in
  `UPGRADING_ANCHORS` **before** the printed `git add -A` and commit; `check-release` refuses the comment.
- **A release with `hardening` pull requests** gets the same heading with a `### Security hardening` step and a placeholder naming
  them — in a breaking release inside its section, after the breaking placeholder; a section of the release that exists already
  gets the step appended when it has none. Replace the placeholder with one entry per hardening pull request and list the anchors,
  as above. When the step is there already, a comment naming every hardening pull request of the release goes under its heading
  (an earlier one is replaced, never doubled): check that each has an entry, then delete the comment; `check-release` refuses it.
- **A release is refused while a deprecation is due:** every `@deprecated` tag or `deprecated()` call whose "Removed in x.y" is
  the release's version or an earlier one is listed with its path and line. Remove the API and its `deprecated()` calls with an
  entry in `UPGRADING.md`, or move the "Removed in" to the next breaking release. `--dry-run` refuses the same way.
- **`.github/release-base`** holds the version and the commit the preparation started from (`<version> <sha>`). The release
  commit has to sit directly on that commit; if another pull request merged in between, the release workflow refuses with
  "main moved after the release was prepared" — merge nothing else first, or run `pnpm release:prepare` again, which rewrites the
  section and the base.
- Then follow the printed next steps: a branch `release-<version>`, `git add -A`, the signed-off commit `Release <version>` (`git commit -s`),
  **`pnpm run ci`**, and a pull request titled `Release <version>` with the label `internal` (it is no line of the notes
  itself). To update an open release pull request instead, recreate its branch from `main` (`git switch -C release-<version>`),
  commit with `-s`, and push with `--force-with-lease`; if the version changed (0.1.3 became 0.2.0 because a `breaking` pull request
  arrived), close the old one and open a new one.
- **A release pull request changes the release files only:** the package versions and changelogs, `UPGRADING.md`,
  `.github/release-base` and `scripts/check-release.ts` (the anchor list). The release guard refuses a release commit that
  changes anything else. A failure that `pnpm run ci` finds elsewhere is fixed in its own pull request, merged first; then run
  `pnpm release:prepare` again.

### Releasing

These are the maintainer's gates:

1. Merge the release pull request.
2. Start the *Release* workflow ("Run workflow") on `main`, or on the maintenance branch for a late fix of an older line.
3. Run `pnpm release:verify <commit>` — it rebuilds the release commit and compares its tarballs with the staged ones (below).
4. Approve the staged versions on npmjs.com with two-factor authentication.
5. Publish the draft GitHub Release.
6. From 1.0 on, after a release (not a candidate), pin the release line's docs for the website (below).

The run releases the **release commit** — the last commit of the branch that changed a package's `CHANGELOG.md` or
`.github/release-base` — not the branch head, so whatever merged after it goes into the next release. The first job (`build`,
`contents: read`, **no** OIDC token) runs `scripts/release-guard.ts` before anything is installed: the
branch, the release commit (checked out, detached), one `x.y.z` or `x.y.z-rc.N` version, the same changelog section in every package,
`v<version>` not yet tagged, the version on no package of npm, the release base, the release commit changing release files only
and the dist-tag (a release candidate: `main` only, above npm's `latest`). Then `pnpm run ci --only build,pack:check,check-release`, and `scripts/release-pack.ts` packs every package
(`pnpm pack`) and writes `SHA512SUMS`; the tarballs and `SHA512SUMS` leave the job as an artifact (kept for a day), the hash of
`SHA512SUMS` as its output. The second job (`stage`, `id-token: write`, the only job in the `npm-release` environment) checks out nothing, installs nothing and runs no script
of the repository or of a dependency, so the code that runs in the first job never meets the OIDC token. It downloads the artifact, checks `SHA512SUMS` against the output and every tarball
against `SHA512SUMS`. Then it asks npm, for every package whose tarball `SHA512SUMS` names, whether the package trusts this workflow. It makes the token exchange that
`npm stage publish` makes, with a fresh ID token per package. It first refuses a tarball whose `publishConfig` holds anything but `access: "public"` and `provenance: true`: npm copies every `publishConfig` key into its options, a registry or a proxy among them. As defence in depth it refuses the tarball shapes it knows to be read differently by `tar` and by npm: entries that are not plain files below `package/`, and more than one `package/package.json`. `npm stage publish` gets the registry (`--scope=@marmeon` also covers the unscoped packages), the proxies, `strict-ssl` and `cafile` as flags, which win over `publishConfig`, so a manifest cannot move where npm sends the token or the tarball. A `ca` from a manifest can only make TLS fail. If one package does not answer with success, the job stops before it stages anything. Only then it stages the tarballs with `npm stage publish` (trusted publishing, OIDC,
no token in the repository; provenance) and prints `SHA512SUMS`. The step tries a transient registry error again, skips a version the registry already holds (409) with a warning in a re-run (on the first attempt, a 409 on a tarball's first try stops the job; so does one after an error that left the upload unprocessed, such as a 429, `ENEEDAUTH` or a refused connection), and `pnpm release:verify` must pass before the approval. The hashes show that the staged files are the ones the first job
packed, not that the first job packed what the release commit builds — step 3 closes that gap. The third job (`release`,
`contents: write`, installs nothing) tags `v<version>` on the release commit (one tag per
release, none per package) and drafts the GitHub Release with the version's changelog section as its notes (a prerelease for a release candidate).

**Before approving (required):** the builds are reproducible, so a rebuild of the release commit must give the very tarballs npm
holds. The run's log has the commit's SHA; with an `npm login` session run `pnpm release:verify <commit>`. It rebuilds the commit in
a temporary worktree (your checkout stays as it is), downloads every staged tarball with `npm stage download`, compares the SHA-512
of each with the rebuilt tarball of the same name, flags staged packages without a rebuild and rebuilt ones that are not staged, and
exits 0 only when all match. That catches tarballs changed in CI (a compromised runner or action, a modified workflow), not a
compromised dependency in the lockfile: the rebuild uses the same lockfile. The log's `SHA512SUMS` (printed by the *stage* job) is
only a pointer to the right files: the log shows what the job checked, npm holds what will go live. Any difference — or a staged
package you cannot account for — means: do not approve. Reject the staged versions (`npm stage reject <stage-id>`; the command prints
the ids when the tarballs differ, otherwise `npm stage list` shows them) and look into the build job. By hand: `git switch --detach <commit>`, then
`pnpm install --frozen-lockfile && pnpm run clean && pnpm build && node scripts/release-pack.ts "$(mktemp -d)/tarballs"`, then
`npm stage download <stage-id>` per package (`npm stage list` shows the ids) and `shasum -a 512` against the rebuilt tarball.

Anyone with write access can start the workflow; the guards are conveniences and `check-release`'s check of the workflow files
is a review aid, not a barrier. The gate is the maintainer's two-factor approval on npm — nothing is public without it, and the
trusted-publisher configuration allows staging only, and only from the `npm-release` environment. npm accepts the OIDC token of
a run in that environment only, so a workflow started on another branch cannot stage. Set it up as follows (npm >= 11.15, an
`npm login` with 2FA, a maintainer's `gh`):

1. Create the environment (Settings › Environments) with deployment branches "Selected branches and tags": branch rules `main`
   and `*.x`, no tag rule, no secrets, no required reviewer — npm's 2FA approval is the gate. GitHub creates a referenced
   environment that does not exist *without* a branch policy, so never let the first run create it.
2. Verify the policy: `gh api repos/marmeon/marmeon/environments/npm-release --jq .deployment_branch_policy` must show
   `custom_branch_policies: true`, and
   `gh api repos/marmeon/marmeon/environments/npm-release/deployment-branch-policies --jq '.branch_policies[].name'` must list
   exactly `main` and `*.x`.
3. The "Protect Main" ruleset that covers `*.x` must include "Restrict creations", so only a maintainer can create a branch the
   environment admits.
4. Revoke each package's old trust: npm keeps one configuration per package, so `npm trust list <package>` and
   `npm trust revoke --id <id> <package>`.
5. Run `bash scripts/npm-trust.sh` (generated; passes `--environment npm-release`). It stops at the first package that still has
   an old configuration.
6. Verify: `npm trust list <package>` shows `environment: npm-release` for every package.

A package's very first version has to be published by hand, before
trusted publishing can be set up for it. The policies stay in place: the `LICENSE` holder, private reporting in `SECURITY.md`
and the deprecation policy in the README.

### Pinning the docs of a release line

Each release line from 1.0 on (`1.x`, `2.x`) has its docs on the website under `/docs/<line>/`, with its own `llms.txt`. A line is
pinned to the commit of its release tag, and its docs are checked into `apps/website/content/lines/<line>/`; before 1.0 there are
no lines, and `/docs` shows `main`. The website's image is built without a network and without `.git`, so it holds only what is
checked in. After the draft GitHub Release is published (the tag `v<version>` stands on the release commit, on `main` or on the
line's branch):

```sh
git fetch --no-tags origin main '+refs/heads/*.x:refs/remotes/origin/*.x' && git fetch origin refs/tags/v<version>:refs/tags/v<version>
pnpm website:lines add v<version>
```

The command writes the pin (`apps/website/docs-lines.json`) and the snapshot, and refuses a tag that is not an annotated
`v<x.y.z>`, that origin has elsewhere, or whose commit is on neither `origin/main` nor `origin/<line>`. Open a pull request against `main`
with the label `internal`; its diff is the text agents will read — review the snapshot before merging, since ancestry and the tag
are checked only when the line is added. Then deploy the website (`deploy/website/compose.yaml`). Never edit a snapshot by hand: `pnpm
website:check` (the `check` job) compares each one, byte for byte, with the tagged commit and the tag on origin with the pin, so a
moved tag turns CI red while the website keeps showing the pinned commit. The `image` job builds the website's image, checks that the
pins and snapshots are in it and, in a second container, a fixture line
(`apps/website/modules/docs/__fixtures__/lines`) mounted in place of the pins, so no real line is needed in the repository for that.

A maintainer sets up once, in the repository's settings: a ruleset on the tags `v*` that restricts updates and deletions and
blocks force pushes (not creations: the release job creates the tag), and the protection of `*.x` branches — restricted creation
and the rules of `main` — so that no branch from an unreviewed commit satisfies the ancestry check of a pin. Check with `gh api repos/marmeon/marmeon/rulesets`.

### A fix that comes late

- **The release pull request is still open:** merge the fix, run `pnpm release:prepare` again on `main` and update the release
  pull request's branch.
- **The release pull request is merged, the workflow not started:** run `pnpm release:prepare` again — for the same version it
  rebuilds the section from the previous tag to `HEAD` — and merge that small release pull request; its merge is the new release
  commit.
- **Staged, not yet approved:** reject the staged versions on npmjs.com and release the next patch (a candidate: the next one, `--rc`).
- **Released:** the next patch. A broken version is never unpublished; it is deprecated (`npm deprecate 'marmeon@0.2.1' 'Broken:
  use 0.2.2'`, for every package of the release).

### When a run fails

- **The guard, a check or the packing in the `build` job is red:** nothing was staged. Merge the fix through a pull request, run
  `pnpm release:prepare` again (any merge moves the release base), merge that release pull request and start the workflow again.
- **A hash check of the `stage` job is red** (before its first `npm stage publish`; the log says which line failed): nothing was
  staged, but the artifact is not what the `build` job hashed — do not re-run, look into the run, and start a new one.
- ***"SHA512SUMS has a line that is not a hash and a tarball name"*** or ***"the build job's hash of SHA512SUMS is not a SHA-512
  hash"***: nothing was staged. The file matched the `build` job's hash, or the hash itself came out wrong, so the `build` job
  wrote it that way: do not re-run, look into the `build` job (`scripts/release-pack.ts` and the dependencies it ran), and start
  a new release after the fix.
- **The trust check of the `stage` job is red:** the "stage the tarballs" step is the same step, so read its log first. The step's
  messages speak for this attempt only. Nothing was staged only when this attempt's log ends with the trust check's `::error::`
  lines, and neither it nor an earlier attempt of the run (the attempt selector of the run page) shows output of `npm stage
  publish`: no `+ … (staged with id …)` line, no `npm notice Staging to …` line, no `npm error` line. Anything else falls under the bullet on a partly
  staged run below.
  - *"has no working trusted publisher"* (npm answered 401, 403 or 404): run the `npm trust github` line the log prints for each
    package it names. Revoke the package's old configuration first, as in the trust setup above (`npm trust list`, `npm trust revoke`);
    `scripts/npm-trust.sh` is no help here, it stops at the first package that already has one. Then use **"Re-run failed jobs"**.
  - *"could not ask the registry"* (any other answer, or none) or *"the trust check took … seconds"*: use **"Re-run failed jobs"**.
  - *"is not a tarball of version"*, *"a package name that is not one of ours"*, *"a publishConfig the stage job does not accept"* or *"is not a tarball the stage job accepts"*: the `build` job packed a tarball the stage job does not accept.
    Do not re-run; look into the run and the package list, merge the fix through a pull request and start a new release.

  A re-run keeps the `build` job's tarballs and outputs, so the version stays. The artifact is kept for a day: after that, start the
  workflow again, which costs nothing as long as nothing was staged.
- **The "stage the tarballs" step is red once `npm stage publish` has run** (its log shows a `+ … (staged with id …)` line, an
  `npm notice Staging to …` line or `npm error` lines after the trust check): treat it as possibly partly staged. Read the log's
  last `::error::`:
  - *"is not confirmed as staged after 3 attempts"* (the registry answered 429, 500, 502, 503, 504, `ENEEDAUTH` or a connection error or timeout
    each time), *"ran out of time"*, or the job was cancelled by its time limit (the log ends without an `::error::`): use
    **"Re-run failed jobs"**, and **do not reject anything before it**. A rejected version answers 409 too, so the re-run would skip
    it and `pnpm release:verify` would then fail. The re-run stages every tarball again; on a re-run a 409 is skipped (on the first attempt, one on a tarball's first try stops the job, and a 409 after a timeout, a reset connection, `FETCH_ERROR` or a 5xx answer of the same tarball is skipped), so one that an earlier attempt staged prints a
    `::warning::` ("was staged before", the registry answered 409) and is skipped, and a closing `::notice::` counts them. The job then
    ends green, so the `release` job tags `v<version>` and drafts the release before you verify: run `pnpm release:verify <commit>`
    as always. If it reports a rebuilt package that is not staged or a hash that differs, do not approve: reject everything staged,
    delete the draft and release the next version as under "Staged, not yet approved". `--replace` refuses a tagged version, and plain
    `pnpm release:prepare` says "Nothing to release" until a pull request labelled `fix`, `hardening`, `feature`, `breaking` or `docs` has merged
    after the release commit (`internal` ones are not in the notes): merge the fix, or another such pull request, first. Its label
    decides the next version (a `feature` gives the next minor); a candidate uses `--rc`. The tag `v<version>` and that version's changelog section
    stay; the tag is protected.
  - *"is on the registry already"* (a 409 in a first attempt that cannot be this run's own upload), a 401, 403 or 404, an unknown or unreadable code: never re-run it. A version the registry already holds cannot be this run's upload and this run tags nothing, but a re-run would skip the 409 and tag. Reject whatever was staged on npmjs.com, then
    run `pnpm release:prepare --replace` (a candidate: `--rc --replace`). It takes the
    untagged version the packages carry as rejected, removes its CHANGELOG sections and prepares the one after it (the next patch,
    or what the labels ask for if higher; a candidate: the next number) with the notes since the last tag. Merge that release pull
    request and start the workflow. A rejected release moves its UPGRADING.md section (a breaking release's, or one with Security hardening) to the new version; the script says
    which `UPGRADING_ANCHORS` key in `scripts/check-release.ts` to rename. Later plain runs stay on the replacing version (within its line: a release that labels pushed too high still comes down when the label is fixed).
- **The tag step or the draft step failed after staging:** use **"Re-run failed jobs"** on the run. It repeats only the `release`
  job with the `build` job's outputs; nothing is staged again, a tag that already stands on the release commit is kept, and the
  draft is created. **Never "Re-run all jobs"**, and never start a new run after one that staged: a staged version is invisible
  to `npm view`, so the guards cannot see it.
- **If the re-run does not help,** or the workflow file itself was wrong (a re-run executes the same file again), approve on npmjs.com first, then tag and draft by hand (the release commit's SHA is in the
  run's log):

  ```sh
  git switch --detach <commit>
  notes=$(mktemp)
  git ls-remote --tags origin refs/tags/v<version>   # prints a line: the tag stands, skip the next two lines
  git tag -a v<version> <commit> -m v<version>
  git push origin refs/tags/v<version>
  node scripts/release-notes.ts <version> > "$notes"
  gh release create v<version> --draft --verify-tag --title v<version> --notes-file "$notes"   # plus --latest=false for a maintenance release, --prerelease for a candidate
  ```

### Maintenance releases

A **line** is `0.<minor>` before 1.0 and `<major>` from 1.0 on. Its branch is the line plus `.x` (`0.1.x`, `1.x`), cut from the
line's last tag; it releases versions of its line only. Each fix is cherry-picked from `main` as its own pull request into that
branch, with the same title and its own label so the notes find it. Then `pnpm release:prepare`, the release pull request and
the workflow run on that branch exactly as on `main`. A patch of a pinned line moves that line's pin: after the release, `pnpm
website:lines add v<version>` as in "Pinning the docs of a release line" (older versions are refused). The branch needs the same ruleset as `main`: the `release label` check,
squash merges only. Delete the branch when the line is done.

The dist-tag follows from the version: above npm's `latest` (or none yet) it is `latest`, and the draft is marked latest; below
it, `latest-<line>` (`latest-0.1`, `latest-1`) and the draft is not marked latest, so `latest` never moves back. `main` never
releases below `latest`, and a version equal to `latest` is refused. An app on an old line installs the exact version, or
`pnpm add @marmeon/core@latest-0.1`. The section of a maintenance release reaches `main`'s changelogs with `main`'s next
`pnpm release:prepare`. A `hardening` pull request may go into a maintenance release (it counts as a fix); its entry stands in that
release's section on the branch, and `main` writes its own entry with the release that ships the pull request there (only the
CHANGELOG sections are carried over).

### Release candidates

A release candidate (`x.y.z-rc.N`, prepared with `pnpm release:prepare --rc`) goes through the same workflow, staging and approval,
but only from `main` and only under the dist-tag `next`: never `latest`. Its draft GitHub Release is marked a prerelease, not the
latest release. `scripts/release-guard.ts` picks the dist-tag and the prerelease flag from the checked version alone
(`releaseTarget` in `scripts/release-rules.ts`); the workflow has no input, and `check-release` refuses one. The staging job checks
the pair again: a version with `-rc.` is staged as `next` only, any other version never as `next`. A candidate must be above npm's
`latest`; the release itself, `x.y.z`, is an ordinary release and takes `latest` from the candidates. To try one:
`pnpm add @marmeon/core@next`. The first release of a package is a plain `x.y.z`: on a first publish npm points `latest` at the version
whatever the tag, so the guard refuses a candidate while npm has no `latest`. After `x.y.z` ships, `next` still points at the last
candidate (below `latest`) until a maintainer moves or removes it (`npm dist-tag add|rm`, with two-factor authentication).

Between the first candidate and its release, the project is frozen: only pull requests labelled `fix`, `hardening`, `docs` or
`internal` are merged, and `feature` and `breaking` ones wait. A security hardening is the exception
([Releases and Support](docs/releases.md#what-is-public-api)): it carries `hardening` even when it breaks an app, may be merged and
brings the next candidate; it counts as a fix, so the release the candidates lead to stays, and its entry in the upgrade guide
comes with the release.

### The tarballs

- Packages are packed with **pnpm** only — `npm pack` and `npm publish` of a directory ignore `publishConfig.exports` and would
  ship the `@marmeon/source` condition, TypeScript sources Node does not strip under `node_modules` (`pnpm pack:check` proves the
  tarballs). A release stages the finished tarballs as files (`npm stage publish ./<name>.tgz`, from `scripts/release-pack.ts`
  and its `SHA512SUMS`), never a package directory.
- **`pnpm pack:check`** holds each tarball to these rules: no tests, type tests, `__fixtures__`, `test-helpers` or build info
  (`stubs/` and `template/` ship whole — generators and create-marmeon copy them into apps, tests included); no `dist/` file
  without its source in `src/` (a leftover of an earlier build) and every source map's sources in the tarball; `LICENSE` byte
  for byte the root's (`pnpm license:sync`) and a `README.md`; the packed manifest without the `@marmeon/source` condition and
  `workspace:` ranges, every internal dependency (optional peers too) at the package's own version; every `exports`/`bin` target
  in the tarball and none of them TypeScript source; MIT, a repository with the package's directory, `engines.node`, public
  access with provenance; the driver rule (`checkDriverRule` in `scripts/packages.ts`: one wrapped driver is a dependency, one
  of several an optional peer, a library the app must share one instance of — OpenTelemetry API, React, Vite — a peer); no
  reference to the private record. Then publint (warnings count) and attw with the `esm-only` profile (the packages are ESM
  only, so the CommonJS resolutions are not checked). `create-marmeon` has no dependencies at all — it is the first thing a
  stranger runs — and its template has no `.env` and no `APP_KEY` with a value. The root `tsconfig.json` references every package.
- The `marmeon` tarball carries the docs of its version: `pnpm build` copies `docs/*.md`, `UPGRADING.md`, `SECURITY.md` and
  `CONTRIBUTING.md` into `packages/cli/` (`scripts/docs-ship.ts`, gitignored, never checked in) and writes `docs/index.json` and
  `docs/llms.txt`. `pnpm pack:check` demands every copy byte for byte and nothing else under `docs/`.
- `pnpm pack:smoke` makes a starter-kit app (pnpm) and a minimal one (npm) from the tarballs outside the repository and runs
  install, tests, lint, `marmeon doctor --json` (every check must pass, on both apps), build without `.env`, and `marmeon start` as exactly one Node process, loading neither oxc-parser nor
  pino-pretty; the Redis step needs the Redis of `compose.yaml`. The apps live under `$TMPDIR`, with no `node_modules/@marmeon`
  or `pnpm-workspace.yaml` above them. On the starter kit it then applies the notes demo (`examples/notes`: `commands.json`,
  `files/`, `edits.json` — each `find` of an edit occurs exactly once, and only `marmeon <command>` lines run) and runs that app's
  tests, type check, lint, build and start; `--keep` leaves the app with a confirmed test user and a few notes to look at.
- A broken version is never unpublished; it is deprecated (`npm deprecate 'marmeon@0.2.1' 'Broken: use 0.2.2'`, for every
  package of the release) and fixed by the next patch.
- `scripts/npm-trust.sh` is generated (`node scripts/npm-trust.ts`) — the `npm trust github` call for every package, run once by
  a maintainer after the first publish.

## Inside the framework

What a contributor to the framework needs and an app never does. The exported functions and classes document themselves in their
sources; these are the rules that span several files.

### The request context

The context a handler and a middleware receive holds the keys of `RESERVED_CONTEXT_KEYS` (`@marmeon/router`) — everything of
`RequestContext` plus `body` and `pageQuery` — and nothing in it may be replaced: `next(extension)` throws for a reserved key and
for any key the context has already, and the router hands every context on frozen (nothing in the framework assigns to `ctx`; add
a key with `next()`). A middleware that adds keys declares them in `static adds`, so that two on one route stop the start. A type test keeps the list equal to `keyof RequestContext | 'body' | 'pageQuery'`, so a key
added to the context is added to the list in the same commit. After 1.0 the framework adds no new key to `ctx`; new
request-scoped state goes into a container token, because an app's middleware may already use the name.

### The entry points of `@marmeon/core`

Besides its main entry and the documented `@marmeon/core/diagnostics`, `@marmeon/core/dev` and `@marmeon/core/deprecation`
(`deprecated()` without the rest of the core, for client code) and `@marmeon/core/testing` (`TestClock` and `EventFake`, for a test
that builds its own container — the fakes of any package go to the `./testing` of their package, never to its main entry), the core
has three entry points that only the framework imports:

| Import | What |
| --- | --- |
| `@marmeon/core/internal` | what the framework's packages share and an app has no use for: injection analysis and embedding, the manifest, the file guard, the transaction frames, the request/job/task context, `messageBase`/`trace`/`publishEnded` of the diagnostics, `marmeonInjection()` (part of `marmeon()` in `@marmeon/vite`) and `CSP_NONCE_PLACEHOLDER`. Not API, outside semver; a name only a neighbour imports goes here, one nobody imports has no export |
| `@marmeon/core/environment` | `environment` and `resolveEnvironment` alone, without dependencies — what `marmeon` loads before anything else |
| `@marmeon/core/register` | the Node loader hook that writes the injection lists of app code. `marmeon` registers it in its own process (`module.registerHooks`) before a command loads; in a protected environment it takes `marmeon build`'s precomputed lists |

`pnpm api:usage @marmeon/core` shows who imports each export and suggests where it belongs.

### The helpers of `Controller`

`Controller` has six helpers (`view`, `island`, `json`, `redirect`, `back`, `closeLayer`) and gets no more: a new `protected` name would collide with a method of the same name in an app's controller. A new helper is a free function exported from `@marmeon/http`; a test in `controller.test.ts` holds the list.

### The source condition and the manifests

The `@marmeon/source` condition is public: an app uses it for a package of its own workspace, and its name and meaning are API
([what is public API](docs/releases.md#what-is-public-api)). The app sets `NODE_OPTIONS=--conditions=@marmeon/source` itself
([a package in your app's workspace](docs/package-workspace.md#a-package-in-your-apps-workspace)); the installed CLI never does that for an app.
Inside this repository the packages resolve to their TypeScript sources through the same condition, and the launcher adds it from its
own location. A published package does not carry it (`publishConfig.exports`). `marmeon` runs a command in its own process and starts Node a second time
only for what a running process cannot switch on: `node --watch` for `marmeon dev`, and the source condition when the CLI runs
inside this repository — a `pnpm-workspace.yaml` above it lists its directory among `packages`. Never for `marmeon start`, which
serves the packages' `dist/` here too. A copy of the CLI under `node_modules` (what `pnpm deploy` leaves) runs its `dist/` like a
published package.

Discovery writes one manifest per set of resolution conditions: `.marmeon/manifest.json` for the published packages and
`.marmeon/manifest.source.json` inside this repository, so switching between `marmeon dev` and `marmeon start` here rewrites
neither. Any other set gets its own file — Vitest adds `development`: `manifest.development+source.json`.

### The package protocol

What a community package may rely on is the tables of [`docs/package-development.md`](docs/package-development.md#the-package-protocol):
the keys of the `"marmeon"` field, the statics of a provider and of the classes a package brings. A new static or key is additive
and comes into its table in the same change (`scripts/package-protocol.test.ts` fails for a provider static that the table lacks);
a new key of the field is also added to `MARMEON_KEYS` in `packages/core/src/discovery/discover.ts`, which refuses every other.

### The starter's template

`packages/create-marmeon/template/base` is `apps/blank-app`: change the blank app, then run `pnpm template:sync` — a test fails
while the two differ (`node scripts/sync-template.ts --check` names every file). The template stores `.gitignore` and
`package.json` as `_gitignore` and `_package.json` (npm turns a `.gitignore` into `.npmignore` when it packs, and a nested `package.json` in a
tarball confuses publint and bundlers; the scaffolder renames them back), makes `tsconfig.json` standalone, empties every `APP_KEY=` and leaves
`README.md` out — the scaffolder writes each app its own README and keys. `template/kit` holds what the starter kit adds: the
home module, the app's dialog, the look (`styles/app.css`) and, through `KIT_DEV_DEPENDENCIES` in `src/template.ts`, the font it imports as a dev dependency (kept equal to the website's).

`MARMEON_CREATE_TARBALLS=<dir>` makes `create-marmeon` take the framework from the tarballs of `pnpm pack` in that directory
instead of the registry. They are copied into the app's `vendor/marmeon/`, and every `@marmeon/*` dependency and `marmeon` point
there (`file:`), the packages' dependencies on each other too — through `overrides` in `pnpm-workspace.yaml` for pnpm, with
nothing hoisted and only for what gets installed (pnpm installs an overridden optional peer as if the app had asked for it), and
in `package.json` for npm, the optional peers nobody installs by absolute path (npm resolves a relative override from the
dependent's directory). A package the app adds later comes from its tarball:
`pnpm add ./vendor/marmeon/marmeon-redis-<version>.tgz`. That is how `pnpm pack:smoke` and `pnpm image:smoke` make their apps
before anything is published. It is not for apps: the variable never reaches the install and the generators.

The tests next to the kit's stubs (`packages/auth/stubs/react/modules/*/`) do not run where they lie: they import the app's paths, and the root `include` of Vitest takes no package's `stubs/`. They run once in `pnpm test`, in an app that `make:auth` writes: the starter kit in `packages/create-marmeon/src/kit.test.ts` ("the starter kit works"), on SQLite and, under `pnpm test:pgsql`, on Postgres. That one run also generates the routes, migrates, type-checks, lints (module boundaries on `modules/auth` and `modules/system`) and builds the kit. `pnpm pack:smoke` runs the tests again from the tarballs. `kit.test.ts` counts the passing tests of each `describe`, so a test added to one changes its count there. To run them alone: `pnpm test packages/create-marmeon/src/kit.test.ts`. Redis is covered by the copies of the modules in `apps/web-app`, so a change to a stub test belongs in its copy too. The stub tests of `@marmeon/oauth` (`packages/oauth/stubs/react/modules/oauth/`) run the same way in `packages/create-marmeon/src/kit-oauth.test.ts`, in a kit app that also ran `make:oauth` and `make:social-accounts-table`, with the same per-`describe` counts; `pnpm pack:smoke` does not run them.

### The client core and its adapters

A UI adapter — `@marmeon/react` is the one there is — is a rendering layer. Everything else lives in the UI-free client core,
`@marmeon/http/client`: the protocol, the history, the in-memory page cache, background requests and every security invariant.
What an adapter builds on is `@marmeon/http/client/adapter` (stable, like every entry point); `@marmeon/http/client` keeps what an app uses —
the `hooks` and `tabSync` handles for `useFeature()` (typed `FeatureHandle`), `xsrfToken` and the types an adapter re-exports. Adapter code and the browser parts of other
packages import the core from these two entries only, never from `@marmeon/http/internal`; a name an adapter lacks goes into
`/client/adapter`. A new required member of an interface an adapter implements is a `breaking` change; a new capability comes as an optional member or as a feature of the core (`defineFeature` is the framework's own route and `@internal`). `packages/http/src/client/adapter.test.ts` is the proof, written against the two entries: a complete adapter in plain DOM visits, goes back and forward, loads
deferred props, reloads partially, follows a 409, and drives islands, layers, actions with their optimistic patches, flash
messages, the navigation guard, live validation, instant visits, remembered state and tab sync between two tabs — with no UI
framework anywhere. New protocol, visit, region or cache logic goes into the core first, with its case in that test, then into
the React hook, then into the default component.

An adapter provides:

1. **Rendering a page object.** `new Navigator({ initialPage, render, confirm, revalidateOnBack })`, then `navigator.start()`.
   `render(page, { preserveState, owner, layers, placeholder, transition })` shows the page and resolves once it is on screen —
   the navigator restores the scroll position after that; a rejection makes the browser load the URL itself. Islands render
   from `navigator.use(islands).region(url, { owner })` and their snapshots, layers in a modal frame with a page context of
   their own; render `layer.view` and a region's `snapshot.region`, which carry the optimistic patches. Flash messages come from
   `navigator.on('flash')`, never from props.
2. **Persistent layouts**, with error boundaries inside them.
3. **Head management** through a `TitleRegistry`; on the server the head is recorded for the SSR entry.
4. **The SSR renderer** (`SsrRender` of `@marmeon/http/page`): it resolves with the shell — the whole page with `complete` — and
   rejects when the shell cannot render. Each eager island and each streamed deferred group renders behind a boundary of its own,
   with its result in an inert JSON data block (`scriptJson`); groups inside a host element, returned as `streamedProps`.
5. **The hydration entry:** `readInitialPage()`, the component and the messages resolved before hydrating, `hasServerMarkup(root)`
   to hydrate or render. Without the Navigation API, `loadHistoryFallback()` in the same round trip, passed in `features` before
   the navigator writes its first entry.
6. **Hooks and components** over the navigator. Form state — values, errors, `processing` — stays per adapter; the core gives it
   the requests, the validation, the guard and the memory.
7. **Its route sinks:** every place where app code hands the adapter a route name is a row in `ROUTE_SINKS` of `@marmeon/vite`,
   so the client build ships only the names written out there.

`@marmeon/react` has no provider: `"marmeon": { "browser": ["src/**"] }` marks every source as browser code, so discovery
registers nothing for it and `marmeon package:build` embeds no injection lists. A test bundles it for the browser and fails on any module
outside its own sources, the client core and its adapter entry, `@marmeon/http/page`, `@marmeon/http/protocol` and `@marmeon/router/url`, and on any npm package but React.

### Client features

The navigator alone is the fixed core. Everything optional is a feature, and `NavigatorOptions.features` is empty by default. A
feature is attached where it is used (`navigator.use(feature)`), loaded on first use as a chunk of its own
(`navigator.load(loader)`), loaded beside the first page by default (tab sync, the History fallback), or loaded by the core when
an answer of the server needs it (the layers, live props). A new feature:

- is `defineFeature(name, setup, order?)`: `setup(host)` runs once per navigator, hooks into the pipeline with `host.on(…)` and
  returns what adapters use of it;
- keeps what came from the server or the user **only in slots** — `host.entry(slot, key)` per history entry,
  `host.document(slot)` per document. The core empties an entry's slots when memory lets go of it and every slot when the document
  is left (every 409), so nothing of a signed-in user outlives a sign-out;
- writes a history entry's state only through `host.history`, which takes positions and the fields registered with
  `host.history.field(name, check, value?)`. Anything else throws in development and is left out in production: no props in
  `history.state` or browser storage;
- joins `ALL_FEATURES` in `packages/http/src/client/security-matrix.test.ts` (every feature × every event that must forget) and
  gets markers in the leak test of `packages/react/src/bundle-size.test.ts`, so it is in a bundle only with its own import.

What any answer may need stays in the core, and so does every security invariant: the visit pipeline, Back and Forward, scroll
restoration, the page cache and the history writer; the 409 that leaves the document, empties every slot and aborts every request;
once, flash, deferred, merged and streamed props; a visit's own `confirm` and its optimistic patches; the `RegionOwner` of each
entry on screen. The devtools' hook (`globalThis.__MARMEON_DEVTOOLS_HOOK__`) is called only under an inline positive `NODE_ENV`
check, so a production build drops the calls.

### The bundle sizes

`pnpm size` reports each scenario in KB gzip of the initial download, measured in Vite's app mode
against `dist/` — minified, with production defines, without React, i18n and Vite's preload helper:

| Scenario | What |
| --- | --- |
| `core` | the client core as an adapter uses it: the navigator, the document, links, forms, routes, titles, messages |
| `emptyApp` | `createMarmeonApp` alone — an app without a page |
| `minimalApp` | `createMarmeonApp`, `Link`, `useForm`, `usePage`, `Head` |
| `everything` | all of `@marmeon/react`'s main entry |
| `table` | `createMarmeonApp` and `useTable` |
| `blank-app`, `web-app`, `website` | the real apps' client builds: the marginal cost of core and adapter in their initial load (React and the app's code do not move it) |

- `pnpm size` prints the table; the `size` check measures this commit and the pull request's base commit (a worktree of it,
  installed from the lockfile and built) and writes base, this commit and the delta into the job summary. There is no limit: it
  fails when a build or a measurement breaks, never for a size. `pnpm size --base <ref>` does the same locally (an install and a
  build of that ref).
- `bundle-size.test.ts` is also the **leak test**: every feature has markers (its modules) and must be in a bundle only with its own import —
  a lazy one only in a lazy chunk.
- `pnpm size web-app` (or a scenario name) attributes every byte to its module (source maps) and gives the marginal cost of core
  and adapter.
- `marmeon()` splits an app's first download into a `vendor` and an `index` chunk (`CLIENT_CHUNKS` of `@marmeon/vite`), initial
  modules only; the scenarios are built the same way.

### Changing a stored or wire format

A format is anything that outlives a process or crosses between two: a record, a cookie, a header, a message between nodes, a
table the framework creates, a file it generates. [The public list](docs/releases.md#stored-and-wire-formats) shows each with its
mark. Seven rules:

1. **One mark per format, in a fixed place, with a frozen meaning**: a header value (`x-marmeon: 1`), a field (`v` in a job record,
   `_v` in a session), a version byte, a prefix, the columns of a table (`migrations`), a first line (`// @marmeon-format 1`). The envelope fields never change name or meaning.
2. **Additive changes need no new version, only when a reader that ignores the addition permits nothing more and misreads
   nothing.** A field that is ignored may cost comfort, never protection. Every change that restricts is a new version.
3. **A reader knows a set of versions**, one table `readers[version]` per format, and a test registers a synthetic next version to
   show that it reads the versions it should and refuses the one after. A newer version than the set is refused and left
   untouched, since a newer process may be running. An older version, or none, is carried over by a migration, or counts as
   missing: never interpreted, never defaulted.
4. **A writer writes version N only once every reader of the release before reads N**: expand in one release, contract in the
   next. Without that step, a change of format belongs to a major release with an upgrade guide. A record that only a feature new in
   this release writes may carry N in that release: readers of the release before hold it untouched.
5. **A fixture per version**, under `__fixtures__/formats/`, append-only, read by a test over the whole directory
   ([fixtures](#fixtures-of-stored-and-wire-formats)). A format that a pull request changes needs `breaking` (`hardening` for a security hardening), once a release ships its fixture.
6. **Tables the framework creates have plain names** (`jobs`, `sessions`, …; only `migrations` and `migration_lock` are the migrator's),
   and the migrations a package ships (the files under a package's `stubs/`, the kit's among them) are append-only: once a file is
   on `main` it never moves or goes, and once a release ships it, it never changes either (an app may have run it). Until then its
   content may still change, judged by the releases as for fixtures, and every file counts as released when no release tag can be
   found. Any other change is a new file that sorts after every file in its directory and does
   not repeat the name of one in its directory. Change the copies in the apps and the starter's template in the same commit. A package ships its migrations from one directory, `stubs/migrations` (the kit's directory aside), and never moves them or adds a second. The "api
   label" check refuses a pull request that breaks this, whatever its labels. It judges each pull request against its own base:
   two pull requests that each add a file to the same directory are green apart and can sort wrongly once both are merged.
   An updated database is identical to a new one: tables, columns, and the names of indexes and constraints. Readiness is red
   while a required column does not fit the code.
   A kit migration that `make:auth` replaces for new apps under a new name (`REPLACED_MIGRATIONS` in `packages/auth/src/make-auth.ts`)
   is the one exception: the package's store serves both shapes, `make:auth` never writes the old file again, and
   `framework-tables.test.ts` pins the exact difference.
7. **From 1.0 on, a change of format and a rename of a shared table is rolling**: rules 3 and 4, and for a table create anew,
   write twice, drop over two releases. In a release whose upgrade stops every process, nothing exists only so that an old process
   can run beside a new one: data of the old release is carried over by a migration or refused.

A change of format also changes its row in the [public list](docs/releases.md#stored-and-wire-formats) and, where it helps a
mixed fleet, [the deployment page](docs/deployment.md#what-else-a-mixed-fleet-does).

### Formatting

The code (`.ts`, `.tsx`, `.js`, and `.mts`, `.cts`, `.mjs`, `.cjs`, `.jsx`) is formatted by oxfmt, configured in `.oxfmtrc.json` (line
width 130, single quotes, semicolons). `pnpm format` writes it; `pnpm format:check` is the `format` part of `pnpm run ci` and fails
on a file that would change. Everything that is not code stays as written: markdown, JSON, YAML, CSS and HTML. So do the files a
test or a check compares byte for byte, each with its reason in `ignorePatterns`: the generators' output (`bootstrap/routes.ts`,
`bootstrap/database.d.ts`), the stubs `make:*` copies into an app, the `make:resource` reference in
`apps/web-app/modules/bookmarks`, the example files that the docs pages show, the migrations of apps, the starter template and
fixtures (a migration that has run is history, its checksum is recorded) and the tracked output of `tsc`. Formatting the stubs would
change what the generators write, which is a change of its own.

oxfmt adds no blank line; it removes one right after an opening brace and folds several into one. The blank lines it keeps are
the author's, and the ones that must exist come from two rules of `@stylistic/eslint-plugin` in the root `.oxlintrc.json`: a
blank line before `return`, after a block, after a run of declarations and after a directive, and between class members unless
the one before is a single line. `pnpm format` runs oxfmt, then `oxlint --fix`, then oxfmt again, so one run leaves a tree on
which `format:check` and `pnpm lint` are green. `format:check` does not look at blank lines: `pnpm lint` enforces them. And
`oxlint --fix` applies every safe fix of the lint, not only the blank lines. The apps carry their own `.oxlintrc.json` (the preset of
`marmeon make:lint-config`), so the rules do not reach them; the preset is an app's choice and stays as it is.

A line break can part a comment from the line it governs: an `// oxlint-disable-next-line` or `// @ts-expect-error` then sits
above the first line of a statement that now spans several, and `pnpm lint` or `pnpm typecheck` reports it. Move the comment to the
line that is reported. In an editor, run `oxfmt --lsp` (or the Oxc extension) with the repository's config.

`.git-blame-ignore-revs` lists the commits that only change the layout, so that `git blame` shows the change before them. GitHub
reads it on its own; locally, run `git config blame.ignoreRevsFile .git-blame-ignore-revs` once per clone. A pull request that
reformats the tree adds its squash commit there in a follow-up, once it is on `main`: the hash exists only after the merge.

### Lint

The repository lints itself with `pnpm lint` (`oxlint --deny-warnings`, part of `pnpm run ci`): the root `.oxlintrc.json` has
oxlint's correctness rules as errors, plus `no-import-type-side-effects`, and turns a few off with a reason — unused private
brands such as `readonly #event = true`, deliberate copies before deleting while iterating, `this` aliases that walk a parent
chain. The apps carry the preset of `marmeon make:lint-config` — `apps/web-app` with `--boundaries`, `apps/blank-app` without —
which oxlint takes for their files instead: nested configs replace, they do not merge.

Two plugins load as oxlint JS plugins. `@stylistic/eslint-plugin` brings `padding-line-between-statements` and
`lines-between-class-members` (see [Formatting](#formatting)); they are switched off for the files that stay byte for byte, the same
set as `.oxfmtrc.json`'s `ignorePatterns` (apart from the files of other types, `dist/` and `.tmp/`, which oxlint does not read, and the files of an app, which oxlint reads with the app's own config), and the
`apps/*` preset does not carry them.

Two rules of `eslint-plugin-regexp` (the other plugin) refuse regular expressions that run in super-linear time:
`no-super-linear-backtracking` and `no-super-linear-move`, the latter catching trims such as `/^[. ]+|[. ]+$/g`, which restart at every
character of a long run. They apply to `packages/*/{src,bin,stubs}` only — code an app runs, where text from a request or a user
must not tie up the event loop — not to tests, fixtures, `scripts/` or the apps. Rewrite before allowing: `(?<!x)x+$` starts a
match only at the first character of a run, and `indexOf` and `slice` or `split(',')` and `trim()` replace the rest. Allow only where
the rewrite makes the pattern unreadable, with a reason that names where the text comes from (`-- the heading comes from a
markdown file of the app`). The plugin is alpha in oxlint, so `scripts/lint.test.ts` lints sample files with a copy of the root
config and compares the exact hits: a plugin that loads but stops reporting turns that test red.

The repository's own plugin, `scripts/lint-rules.ts` (rules `marmeon/…`), checks for mistakes that review would otherwise catch
by hand. It applies to the repository only: the `apps/*` preset does not carry its rules.

- `identity-by-name` applies to `packages/*/src`, not to tests. It refuses a comparison (`===`, `!==`, `==`, `!=`) or a `switch`
  on `constructor.name`, also as `x.constructor?.name`, `x?.constructor.name`, `(x.constructor as T).name` and
  `x['constructor'].name`. Tell a class apart by `instanceof`, by comparing `x.constructor` itself, or by a brand.
- `fixture-app-root` applies to tests. It refuses `import.meta.dirname`, `import.meta.filename` or `import.meta.url`, or a path or
  URL built from them, as the `root` of a `createApplication` whose modules take `migrations` from a `__fixtures__` folder. Those
  migrations must lie in the workspace, so the root comes from `workspaceTempDir`. The rule follows a `const` in the same file
  for the definition, the root, the modules and the migrations; it does not follow a helper call or an import.
- `exact-body-assertion` applies to tests. It refuses any `.not` matcher (`.not.toContain`, `.not.toBe`, `.not.toHaveProperty`, …) on
  `await x.json()` or `await x.text()`, also inside `String(…)` or `JSON.stringify(…)`, with `expect.soft`, and when the body is held
  in a `const`. A `let`, a destructured `const { a } = await r.json()` and a `.body` member are not followed or counted as a response body. An error body passes a negative
  assertion too, so assert the exact expected answer. Where the body carries a value that differs per session or per request and
  cannot be compared whole, prove first that it is the right page, then allow the negative check with a reason.

`scripts/lint.test.ts` copies the config and the plugin into a temporary directory and compares the exact hits of sample files,
so a rule that loads but stops reporting turns that test red. It does the same for the two blank-line rules, and it compares the
paths of the formatter's ignore list with those of the lint override that switches them off.

A lint-disable comment gives its reason after ` -- `; `check:source` refuses one without ([rule 13](#rules-over-the-source-pnpm-checksource)).

The generated preset is long on purpose. oxlint matches import specifiers as text, so whether an import leaves its module
depends on the folder depth, and the preset has one override per depth. Its patterns are gitignore globs with negations
(`!../*/index.*`), because oxlint's `regex` has no lookaround and drops a pattern it cannot compile without a word; the
generator's test lints a fixture app to prove every pattern fires. The `make:auth` fixture test lints the generated module with
and without `--boundaries`.

### Code scanning

CodeQL (`.github/workflows/codeql.yml`, configured by `.github/codeql/codeql-config.yml`) analyzes the TypeScript and the
workflows with the `security-extended` queries, on every pull request, on every push to `main` and once a week. It is not a
required check; its alerts show in the repository's Security tab, which only maintainers see. The job that uploads them runs no
step of the repository — no install, no build — and `pnpm check-release` holds that shape.
`codeql.yml` and its config are printable ASCII (a CRLF line end and one leading byte order mark pass): `pnpm check-release` compares the workflow with a shape line by line and reads the config line by line.

A false positive is dismissed on GitHub with its reason, never suppressed in the code. A real finding becomes its own `fix`
pull request; one an attacker can exploit goes through a private advisory first ([SECURITY.md](SECURITY.md)).

### The OpenSSF Scorecard

`.github/workflows/scorecard.yml` runs the [OpenSSF Scorecard](https://scorecard.dev) on every push to `main`, once a week and
when the branch protection changes, publishes the score to the public Scorecard API (the README's badge) and uploads the SARIF to
code scanning. It is not a required check. Publishing limits the job: no top-level `env` or `defaults`, no container, only approved actions. The file is printable ASCII, like `codeql.yml`.

### The workflows: zizmor

[zizmor](https://docs.zizmor.sh) reads `.github/workflows/*.yml` and `.github/dependabot.yml` for the mistakes that make a workflow
exploitable: an expression injected into a script, a token that outlives its job, an action on a moving tag, a cache a pull
request can poison. The job `zizmor` in `ci.yml` runs it online with the `regular` persona and turns red on any finding; the
action installs the version pinned there from a hash-checked lock file and uploads no SARIF, so `ci.yml` keeps `contents: read`
alone. `.github/zizmor.yml` holds the rules we set: every action by its full commit SHA, and a Dependabot cooldown of three
days (the install policy's wait for npm packages — change both together).

`pnpm run ci --only zizmor` (`pnpm zizmor`) runs the same persona with `--offline` (no audit that needs the network, no token from the environment), and notes when the
installed version differs from the one in `ci.yml`. Without zizmor installed the part is skipped (exit 75), never green. Fix a
finding first; ignore one only inline, with `# zizmor: ignore[<audit>] <reason>` on the same line (a comment above does not count), never by line
number in `zizmor.yml`. `pnpm check-release` holds `ci.yml` to the shape the job relies on.
In the workflows `pnpm check-release` reads with a comment strip (`release.yml`, `ci.yml`, `pr-label.yml`, `api-label.yml`, `kysely-canary.yml`) a Unicode space, a vertical tab, a form feed, a line separator, a lone carriage return or a byte order mark after the first character is refused anywhere in the file. Outside a block scalar every line is a comment, blank, `key: value` or a port item such as `- 8080:80` under `ports:` (one key per line; no anchors, tags or flow mappings, no double-quoted value, a `[` only for a list of plain words), and a `#` after a space follows a plain value only. A quote or `[` that a line opens must close on that line; a `{` is allowed only as `{}` or inside `${{ … }}`. The only block scalars are `run: |` (with an optional `-` or `+`, and only as the `run` key of a step, never as an input under `with:`) and, in `ci.yml` only, `options: >-`; the key rules read the workflow without the bodies of its block scalars, so a line of a script is no key. A `#` after a space is refused in them: write a comment in a script above its step as a YAML comment. The check also reads each of them as a tree. It refuses, with the line, a duplicate key (in any letter case), a line deeper than the `key: value` before it and an indentation between two levels. A blank or comment line inside a map or a list ends neither; a comment line less deep than the body of a `run: |` ends that block, as in YAML. A line of nothing but spaces before the first line of a block scalar may not be deeper than that first line, as in YAML. `.github/workflows/` holds only the files named in `WORKFLOW_CHECKS` (`scripts/check-release.ts`). Any other entry makes `pnpm check-release` fail, a local `.DS_Store` too, and so does a directory or a symlink in the place of a workflow. A new workflow gets its check there first. In each of them a `uses:` stands unquoted and in lower case as `<action>@<full SHA>`. `release.yml` has its three jobs fixed key by key: the keys of the workflow and of each job are exact, the steps of the build job have an allow list of keys (`name` and `id` optional) and those of the staging and the release job exactly the keys of their kind, and the inputs of every action (but the `fetch-depth` of the build checkout), the `env` of every step and the script of the staging, the tag and the draft step are exact, the scripts line by line. The checks on the text stay as a second layer and check, among other things, the order of the build job (guard, install, pack:check, pack, the upload last), its scripts (no `${{ … }}`), no action after the guard and the `fetch-depth: 0` checkout before it; the build job has exactly one step with the id `guard`, and it is the single line `run: node scripts/release-guard.ts` (a line of that text inside another script does not count); both layers report and the findings are merged. `ci.yml` has the keys of the workflow, of each job and of each step listed. The events are limited to `push`, `pull_request` and `workflow_dispatch` (no `pull_request_target`). Every job runs on `ubuntu-latest` and has no job-level `uses`, `secrets`, `container`, `environment`, `env` or `defaults`; `needs` and `if: always()` come together or not at all, and no other `if` is allowed. Service containers exist only in the jobs that have them today (never in one that saves the cache), with their keys, images and health options listed, and the images of the MySQL matrix are pinned by digest. The matrix is exact, too: only the jobs that have one, `fail-fast: false`, one dimension each. The shards are `[1, 2, 3]` for `test` and `[1, 2]` for `pgsql-shards`, as many as the script's `--shard` counts. MySQL has a list of entries of exactly `server` and `image`, the servers `'8.4'` and `'9.7'` once each, and an image only as `mysql:<version>@sha256:<digest>` with the version of its server (a digest of another version than its tag cannot be seen offline). The table `CI_JOBS` lists every job with its `name` and its `run` steps in order. The required checks of the branch protection go by job names, and the Postgres shards and the MySQL servers count through their aggregators, `test:pgsql` and `test:mysql`. A job outside the table, or a listed job that is missing, is refused. So is another `name`, another number of `run` steps, a script that differs in a line, and a step `env` other than the listed one (none for most steps). Change `CI_JOBS` with every added or removed job, and with every change of a job's name, a `run` step or its `env`. The check does not hold what `pnpm run ci` itself does (`package.json`, `scripts/ci.ts`). Every `${{ … }}` in the file, a script's included, is one the file uses today (`github.ref`, the base commit of the pull request, `runner.os`, `hashFiles` of the lockfile, `matrix.shard`, `matrix.server`, `matrix.image`, `needs.<job>.result` and `steps.<id>.outputs.<name>`, in lower case), so that no secret or the token is read in another spelling. Only the actions of `CI_ACTIONS` may run, each with its listed inputs, no step that uses an action has an `env` (it would reach the action, as `NODE_OPTIONS` or an `INPUT_*` variable), and the cache save has exactly the main-only condition. No other step has an `if`, as a skipped step lets a required check pass without running. The `zizmor` job is exactly one job of exactly two steps with the audits on. `pr-label.yml`, `api-label.yml` and `kysely-canary.yml` list the keys of the workflow, the one job and each step, the events, the actions and their inputs; `api-label.yml` has exactly three steps, and a step of the canary has no `env` but exactly `VERSION`. The two label checks take `LABELS` (and, in `pr-label.yml`, `CATEGORIES`) from the `env` of their own step, the one their script reads, and refuse an `env` of the job or the workflow. The checks on the text stay as a second layer, except for those label variables: their text rule runs only when the reader refuses the file.

## Comments

A comment earns its place by saying what the code cannot. Try a better name or a smaller function first; what is left to say
follows these rules. No check reads a comment's quality — the review does.

What stays:

- **JSDoc on exported API** — the hover an app developer reads: one or two sentences on what it does, plus only what is not
  obvious (the default, when it throws, a security note). For more, link the docs page instead of retelling it.

  ```ts
  // Good
  /** Signs `url` for `hasValidSignature()`, valid until `expires`. See docs/urls.md#signed-urls. */
  // Bad: the page retold, line by line
  /** Signs the URL. The signature is an HMAC over the path and the query, the key is APP_KEY, the expiry … */
  ```

- **The why**, where the code would otherwise look wrong: a security invariant, a race, a browser or driver quirk, a deliberate
  deviation — one to three lines.

  ```ts
  // Good
  // Compare in constant time: an early exit would tell how much of the token matched.
  // Bad
  // Compare the tokens.
  ```

- **A file header** only when the file's role is not clear from its name and exports — a few lines. Good: "Vitest global setup:
  a temporary directory per run, and a red run when a test leaves an entry in it." Bad: a header that lists the exports.

What goes:

- **History and derivation** — "used to", "after the review", "we decided", "since", who wanted what when. Git keeps the
  history. Bad: `// Not cached any more since the logout bug.` Good: `// Not cached: a cached copy would outlive a sign-out.`
- **Narration of the next line.** Bad: `// Increment the counter` above `count++`. Good: no comment — or the reason, if there is
  one: `// Counted before the await, so a second request sees it.`
- **References to decisions, plans, findings and people** — `pnpm check:source` refuses them (rule 7). Bad:
  `// Changed as the review asked.` Good: `// Claimed in one statement, so two workers never take the same job.`
- **Essays about behaviour.** What an app developer needs to know belongs on the docs page — move the sentence there, in the
  same commit; the rest goes. Bad: twenty lines on every option in a config file. Good: one line and
  `docs/queues.md#connections-and-drivers`.
- **Duplicate JSDoc** on an interface and its implementation, or the same text on every overload. Document it once, where the
  reader hovers. Bad: the same paragraph above `interface Mailer` and `class SmtpMailer`. Good: the interface's only.
- **Comments in tests that repeat the test's name.** The name says what is checked; a comment explains only setup that is not
  obvious. Bad: `// it logs out` inside `it('logs out')`. Good: `// Two processes on one database file: the lock must hold
  across them.`

**Security invariants stay.** A comment that says what must never happen, or in which order something must run, may be
shortened, never deleted.

## Writing documentation

The docs under `docs/` are the framework's documentation: one page per topic, in the order `apps/website/docs.config.ts` lists
them. They are the only source, written in English for people who build apps. **A change to a public API, an environment
default or a command changes its docs page in the same commit.** No check compiles the examples, except those of the recipes, of
"Your First App", of the section "A package in your app's workspace" of `docs/package-workspace.md` and of the `package.json`
block of its section "Build packages before the app", which `pnpm test` and `pnpm pack:smoke` check against an app; for every
other page that commit is where they stay true. The two sections' headings, the titles of their code blocks, the `sh` block and
the build script are tied to `scripts/workspace-package-smoke.ts`: the smoke writes the files from the blocks and runs the
commands and the build script, so a rename there fails the smoke and `scripts/workspace-package-smoke.test.ts`. Comments in the code follow [Comments](#comments).
`pnpm website:dev` shows the pages on http://localhost:3970. `docs/installation.md` and `docs/routing.md` are the model for every
other page.

- **Structure.** `# Title`, then `## Introduction`: what the feature is, what it is for, and a first example, in one to three
  paragraphs. Then the sections, from the common to the rare. A short `## Testing` section at the end only where it helps — it
  links to the Fakes page instead of repeating it.
- **One example per section** — a file and what goes with it, such as a route and its controller. Derive examples from real
  code: `apps/web-app`, the starter's template and the `make:auth` stubs. Compile a complex example once in a temporary file in
  `apps/web-app`, and delete the file again.
- **Titles and imports.** A code block with a title names its file — the fence reads ```` ```ts title="modules/notes/routes.ts" ````
  — and is complete enough to copy, imports included. A block without a title may continue an example of the same page, and
  leaves out the imports the page has already shown.
- **Tone.** Address the reader as "you", in the present tense and the active voice. One idea per sentence. No chains of
  parentheses, no strings of abbreviations, no marketing adjectives. No decision numbers and no wave numbers, and no comparisons
  with other frameworks: a page stands on its own. The website's comparison pages (`apps/website/content/compare/`) are the one
  place that compares, and they argue for Marmeon's combined set — see [Comparison pages](#comparison-pages).
- **Callouts, sparingly** — at most about one per section: `> [!NOTE]` for extra knowledge, `> [!WARNING]` for security and data
  loss, `> [!TIP]` for a shortcut.
- **Security defaults** get two to four sentences: what the default does, why, and how to change it on purpose.
- **Configuration** is a table with the columns Variable, Default and Effect. The default is the one in the code's schema.
- **Links** are relative links to other docs pages: `[route model binding](routing.md#route-model-binding)`. Link to an anchor
  only on a page that is written; a page still marked pending gets a link without one. Never link to a package README or a
  source file — a reader of the website cannot follow it.
- **Placeholders.** Every page is written: `pnpm check:source` refuses a page that carries `<!-- docs:pending -->` as a line
  of its own. While you write a new page, the marker on line 2 marks it "draft" in the navigation of `pnpm website:dev` (the website
  removes the line); delete it before you commit.
- **Code that names a page** — a solution's `docs`, an error message, a comment — names its repository path with the anchor:
  `docs/migrations.md#running-migrations`. A test of the website (`apps/website/modules/docs/links.test.ts`) follows every such path
  in the packages' code, the stubs, the starter's template, the apps, the package READMEs and the root README to its page and
  anchor, refuses a path to a package README, and refuses a page without its anchor outside the READMEs (which list pages).
- **Recipes** are flat pages, `docs/recipe-<task>.md`, in the navigation section "Recipes". A recipe walks through one task with
  the generators: `# Task`, `## Introduction` (the task, what it writes, the threat it guards against), `## Generate` (the `make:*`
  commands in order, in one `sh` block), `## What it writes` (a table of file and purpose), `## The code`, `## The test`,
  `## Check` and `## Where to go next`. A recipe shows only what exists: where there is no generator, it writes the file as the
  topic's page shows it and does not say a generator exists. Its code is checked like "Your First App": the directory
  `examples/recipes/<task>` holds an overlay in the format of `examples/notes` (`files/` optional, `edits.json`, `commands.json`)
  and a `recipe.json` with the `page` and, for what a generator writes, a `reference` directory such as `apps/web-app`. `pnpm test`
  (`scripts/recipes.test.ts`) requires every `ts`, `tsx` and `json` block to carry a `title`, every titled block to be part of an
  overlay file, an edit or the reference file of that path, and every command of `commands.json` to stand in the `sh` blocks in order.
  `pnpm pack:smoke` lays all overlays on the starter kit after the notes demo and requires each titled block to stand word for
  word in the app's file, the tests, the type check and the lint to pass, `marmeon check` to pass without a finding in `raw-sql`,
  `inner-html` or `throttle`, and `marmeon docs` to list every recipe. A recipe has a module of its own and changes no file of the
  kit that another overlay changes.
- **Length:** as long as the topic needs. A page past about 600 lines probably wants splitting — propose it rather than
  splitting on your own.
- **Package READMEs are cards for npm**, not documentation: one sentence on what the package is, how to install it (or that a
  new app has it), one short example taken from its docs page, the page's links and the licence line. npm shows a README without
  the repository, so a card links with absolute website URLs
  (`https://marmeon.com/docs/<slug>#<anchor>`) — the website's links test checks each page and
  anchor. A package that needs a third-party driver names the exact install command. Everything else belongs on a docs page.

When the code and a README disagree, the code is right: describe what it does, and report the difference (or the bug) rather
than writing around it.

### Comparison pages

The website compares Marmeon with other tools on `/compare`. The pages are Markdown files in `apps/website/content/compare/`,
one per entry of `apps/website/modules/site/comparisons.ts`. Adding a page means a registry entry (slug, name, kind, summary, a
description of 50 to 160 characters, the "as of" month and version, a `group` that is one of `GROUPS` and a claim per feature key in
`features`; `label` and `plural` are optional) and its file. The start stops with one message that
lists every problem it finds in the registry and the files, such as a missing or unlisted file, a wrong heading, a code block, a
link that is no page, or a description outside 50 to 160 characters.

- **Argue for the set, with facts.** Marmeon exists because other tools do not offer its pieces as one set, and a page may say so:
  the lead and "How they differ" say plainly what Marmeon gives that the other tool does not. `When <Name> is the better choice`
  lists only the cases Marmeon does not cover, in two to five bullets of one or two sentences each, without hedging. It never counts what Marmeon reaches
  through an extension point (its own providers, OpenID Connect) or what comes from the platform underneath (Postgres
  extensions, React itself), and that section names no tool but `<Name>`. The Tone rules apply, and no marketing adjectives. The other tool's official documentation sets what it ships: a piece its documentation does not include is one you bring yourself, and the page may say so. Any other claim about the other tool needs a source like any other fact, and the page never invents details of what is missing.
- **Claims about features.** Each registry entry rates the other tool on every key of `FEATURES` with a status (built in, partly,
  hosted service, bring your own). The content test checks each claim: a source that is an https URL, not on marmeon.com, and listed
  under `## Sources`; a note of 1 to 120 characters, without a trailing period or a marketing word, for every status but built in.
  The scope rule is the one claim without a source: `scope: true`, for bring-your-own only, with a note that starts "Not covered by".
  The entries stand in `GROUPS` order. The page shows each status as a badge with its note; the source is never shown. Marmeon's own side comes from `MARMEON_FEATURES`.
  `/compare` opens with a matrix of these statuses (a shape and a hidden word per cell, a legend under it, Marmeon first, then the rows in registry order), followed by the cards under a heading per group in `GROUPS` order.
- **`When Marmeon is the better choice`** says what the set gives in a concrete situation, and each item links the docs that back it. It never invents a gap of the other tool: a claim that the other tool lacks something rests on a status other than built in or on a fact from its documentation.
- **Facts about Marmeon** come only from `docs/` and the code, and each claim links its docs page with an anchor.
- **Facts about the other tool** come only from its official documentation. List each source under `## Sources` in the file (it is listed there, not shown on the page), and
  update the registry's `asOf` month and version whenever you re-check a fact.
- **No code of the other tool.** A code block is refused when the app starts, so name its features in text. Inline code is for
  Marmeon's own names. No logos.
- **Sections**, in this order, under the heading `# Marmeon vs <Name>` and a short lead: `## What each is`, `## At a glance` (a
  table; first column the row labels, second column Marmeon), `## How they differ`, `## When Marmeon is the better choice`, `## When <Name> is the better choice` (with a plural `name`: "are"), the optional `## Using Marmeon with <Name>`, `## Moving from <Name>` and `## Sources`. The page lays them out as cards, a status checklist and a table: under "At a glance" the checklist comes first (a badge per feature for Marmeon and for the other tool, with a legend), then the table under "In detail". "What each is" holds exactly two
  paragraphs (Marmeon first, then the other tool), "How they differ" one `###` heading per topic and no text before the first.
  The two "better choice" sections hold nothing but one list each, side by side: five to eight items for Marmeon, each with a link to a page of the docs, and two to five for the other tool. `Using Marmeon with <Name>` is prose or a list with at least one link to the docs, for a page where the two work together; it comes before `Moving from <Name>`.
- **Links** are written as on GitHub, relative to the file (`../../../../docs/routing.md#route-model-binding`). The website's
  links test (`apps/website/modules/docs/links.test.ts`) follows each one to its anchor.
- **The content test** (`apps/website/modules/site/compare-content.test.ts`) also enforces the section order, those shapes, a table, https sources that are
  not on marmeon.com, the shapes of the "as of" month and version, and a list of marketing words. Images render as their alt text, so no logo can show.

## Reporting a vulnerability

Never in a public issue — see [SECURITY.md](SECURITY.md).
