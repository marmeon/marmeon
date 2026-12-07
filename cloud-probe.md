# Cloud session environment probe

Probe run on 2026-12-07 in a Claude Code cloud session, starting from commit `8393b28` (branch
`claude/quirky-knuth-da2rip`). Environment variables are listed by name only, and tokens are masked.

## Summary

| Question | Answer |
| --- | --- |
| Commits signed? | Yes, by default. `/root/.gitconfig` sets `commit.gpgsign=true` with `gpg.format=ssh` and `gpg.ssh.program=/tmp/code-sign` (a symlink to `/opt/env-runner/environment-manager`), so the environment's runner signs each commit (SSH, ed25519). **GitHub shows it as Verified** (`reason: valid`), attributed to the GitHub account `claude` (step 9). |
| Git author | `Claude <noreply@anthropic.com>` (set in `/root/.gitconfig`), not Max. |
| DCO sign-off (`-s`) | Works. The trailer uses that same identity: `Signed-off-by: Claude <noreply@anthropic.com>` (see step 8). |
| Node 26 | Not preinstalled (the default is `/opt/node22`, v22.23.5). The official v26.10.0 tarball downloads in 0.6 s, its sha256 matches, and it unpacks in 3 s. It ships **no corepack**. |
| pnpm 12.9.1 | Already the default `pnpm` (via corepack in `/opt/node22`). `npm i -g pnpm@12.9.1` under Node 26 takes 2 s. |
| Docker | Installed (29.9.3, Compose v5.7.1), but the daemon is not running at start. `service docker start` fails; `dockerd &` works in 2 s. |
| Docker Hub | Pulls from the shared IP hit **429 Too Many Requests** at first. A retry about 10 s later worked. |
| compose up | All 4 services (pgsql, redis, mysql, s3) healthy in 10 s once images are pulled. |
| typecheck + lint | Pass in 45.9 s wall. |
| build + test:pgsql | Pass in 15 m 9 s wall (pgsql tests 900 s). |
| Repo agents | `architect`, `implementer` and every `review-*` agent appear as agent types. |
| Linear | A claude.ai Linear connector provides `mcp__Linear__*` tools (they appeared mid-session). The plugin's `linear` MCP server is blocked by the proxy. |
| GitHub | `gh api` (REST) works as `maxeckel`. `gh pr list` is refused (GraphQL blocked). |

## 1. Basics

```
uname -a          Linux vm 6.18.44-fc-v1300 #1 SMP PREEMPT_DYNAMIC x86_64 GNU/Linux
nproc             4
free -h           Mem 15Gi total, 14Gi available, no swap
df -h .           /dev/vda 252G size, 9.0G used, 60G avail (writable allowance, not the disk)
pwd               /home/user/marmeon
git --version     2.43.0
CLAUDE_CODE_REMOTE=true
ls /opt           apache-maven-3.9.11 claude-code cu-desktop env-runner google google-cloud-sdk gradle gradle-8.14.3
                  lavapipe maven node-tools node22 node22-stock node24 npm-tools nvm pw-browsers pw-code-cache
                  rbenv rclone rclone-attach ruby-3.1.6 ruby-3.2.6 ruby-3.3.6 swiftshader-llvm-fast
which node        /opt/node22/bin/node  ->  v22.23.5
pnpm -v           12.9.1   (corepack shim, honours packageManager)
corepack          0.36.0   (from /opt/node22)
/usr/bin/time     not installed (use bash `time`)
```

Environment variable names that match CLAUDE|GIT|GH|ANTHROPIC (names only):

```
ANTHROPIC_BASE_URL CCR_PRELOAD_CLAUDE CLAUDECODE CLAUDE_ADDITIONAL_DIRECTORIES CLAUDE_AFTER_LAST_COMPACT
CLAUDE_AUTOCOMPACT_PCT_OVERRIDE CLAUDE_AUTO_BACKGROUND_TASKS CLAUDE_CODE_* (about 60, incl. CLAUDE_CODE_REMOTE,
CLAUDE_CODE_REMOTE_SESSION_ID, CLAUDE_CODE_USER_EMAIL, CLAUDE_CODE_VERSION, CLAUDE_CODE_CONTAINER_ID)
CLAUDE_EFFORT CLAUDE_ENABLE_STREAM_WATCHDOG CLAUDE_PID CLAUDE_SESSION_INGRESS_TOKEN_FILE
GH_NO_UPDATE_NOTIFIER GH_TOKEN GITHUB_TOKEN GIT_ASKPASS (empty) GIT_CONFIG_COUNT GIT_CONFIG_KEY_0..2
GIT_CONFIG_VALUE_0..2 GIT_EDITOR GIT_SSL_CAINFO GIT_TERMINAL_PROMPT
PLAYWRIGHT_BROWSERS_PATH PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD
```

## 2. Git identity and signing

```
file:/root/.gitconfig  user.name=Claude
file:/root/.gitconfig  user.email=noreply@anthropic.com
file:/root/.gitconfig  user.signingkey=/home/claude/.ssh/commit_signing_key.pub   (file exists, 0 bytes)
file:/root/.gitconfig  gpg.format=ssh
file:/root/.gitconfig  gpg.ssh.program=/tmp/code-sign   -> symlink to /opt/env-runner/environment-manager
file:/root/.gitconfig  commit.gpgsign=true
file:/root/.gitconfig  http.proxyauthmethod=basic, core.checkstat=minimal, core.trustctime=false, push.negotiate=true
command line (GIT_CONFIG_*)  credential.interactive=false
command line (GIT_CONFIG_*)  url.https://github.com/.insteadof=git@github.com:
command line (GIT_CONFIG_*)  url.https://github.com/.insteadof=ssh://git@github.com/
/etc/gitconfig         git-lfs filters with --skip (LFS objects are not fetched)
```

```
git remote -v
origin  https://github.com/marmeon/marmeon (fetch)
origin  https://github.com/marmeon/marmeon (push)
```

The remote URL holds no token, and there is no credential helper in the config. Auth happens in the agent proxy.
`ssh-keygen` is not installed. `gpg` is installed.

## 3. Node 26 and pnpm

```
download node-v26.10.0-linux-x64.tar.xz   real 0.564s   (33.9 MB)
sha256    ca70e9e3…f022  == SHASUMS256.txt entry   OK
unpack -> $HOME/.local/node-26               real 3.0s
PATH=$HOME/.local/node-26/bin:$PATH; node -v -> v26.10.0
```

- `corepack enable && corepack prepare pnpm@12.9.1 --activate` exited 0, but Node 26's tarball ships no
  `corepack`. The command ran `/opt/node22/bin/corepack`, so its shims landed in `/opt/node22/bin`.
- `npm i -g pnpm@12.9.1` (installs into the Node 26 prefix) took 2.05 s. npm 26 warns that it skipped pnpm's
  `preinstall`/`postinstall` scripts (`allow-scripts`), and pnpm 12.9.1 still works without them.
  `which -a pnpm` -> `/root/.local/node-26/bin/pnpm`, then `/opt/node22/bin/pnpm`. `pnpm -v` -> 12.9.1.
- **Install timing:** a probe command (`pnpm exec node -v`) made pnpm auto-run a cold install before the timed run.
  That install started from an empty store: 37 workspace projects, 581 packages downloaded, supply-chain lockfile
  check 6.9 s, `Done in 7.5s` by pnpm's own count. The timed `pnpm install --frozen-lockfile` afterwards was
  warm: `Done in 45ms`, real 0.07 s.
- The working tree stayed clean (no lockfile changes).

## 4. Docker

```
docker 29.9.3, compose v5.7.1, buildx 0.39.0 installed; running as root (uid 0)
docker info                -> "failed to connect to the docker API at unix:///var/run/docker.sock" (no daemon)
service docker start       -> "/etc/init.d/docker: 62: ulimit: error setting limit (Operation not permitted)"; no daemon
dockerd > /tmp/dockerd.log 2>&1 &   -> WORKS, API ready after ~2s
   server 29.9.3, storage overlayfs (containerd snapshotter), cgroupfs, cgroup v1 (deprecation warning), seccomp builtin
```

`docker compose up -d --wait` (all services):

- First attempt failed after 1.4 s. Docker Hub returned `429 Too Many Requests` on the HEAD request for
  `docker.io/library/mysql:8.4`, and the other pulls were interrupted. Pulls are anonymous, and the egress IP is
  shared.
- Pulling each image again in sequence: `postgres:18-alpine` hit 429 once and succeeded on the retry 10 s
  later. `redis:8-alpine`, `mysql:8.4` and `chrislusf/seaweedfs:4.48` succeeded on the first try.
- A second `docker compose up -d --wait` with the images local took **real 10.06 s**. Exit 0.

| service | image | result |
| --- | --- | --- |
| pgsql | postgres:18-alpine | healthy |
| redis | redis:8-alpine | healthy |
| mysql | mysql:8.4 | healthy |
| s3 | chrislusf/seaweedfs:4.48 | healthy |

(`s3-identities` is a `configs:` entry, not a service.)

## 5. Checks

Both runs used Node 26.10.0 and pnpm 12.9.1 from `$HOME/.local/node-26` first on PATH.

`pnpm run ci --only typecheck,lint` (log `/tmp/ci-typecheck-lint.log`): **passed**

```
✓ Built 33 package(s)
✓ typecheck   passed   42.1s
✓ lint        passed    3.6s   (oxlint --deny-warnings)
all green in 45.7s
real 0m45.886s   user 1m54.778s   sys 0m19.764s
```

`pnpm run ci --only build,test:pgsql` (log `/tmp/ci-build-pgsql.log`): **passed**

```
✓ build        passed     6.3s
✓ test:pgsql   passed   902.9s
 Test Files  348 passed | 15 skipped (363)
      Tests  10005 passed | 1 expected fail | 1414 skipped (11420)
   Duration  900.08s (tests 89%, import 10%, transform 1%)
all green in 909.1s
real 15m9.376s   user 24m23.265s   sys 3m32.485s
```

- The test run is not CPU-bound. It used about 28 CPU-minutes of the roughly 60 available on 4 cores, with a
  load average of 2–3.
- The log repeats `MARMEON_SERIAL_TRANSACTIONS` MarmeonDatabaseWarning lines. These are expected warnings from
  tests, and the run is green.

## 6. Tools

- **Agent types:** `architect`, `implementer`, `review-docs`, `review-security`, `review-security-deep`,
  `review-tests` and `review-types` all appear, loaded from `.claude/agents`. The built-in types are
  `general-purpose`, `Explore`, `Plan`, `claude`, `claude-code-guide`, `statusline-setup` and `web-fetch`, plus
  plugin agents (claude-security, searchfit-seo).
- **Linear:** the session has a Linear connector with `mcp__Linear__*` tools. They became available only partway
  through the session, and the first search for "linear" found none. Tool names: create_attachment,
  create_attachment_from_upload, create_issue_label, delete_attachment, delete_comment, delete_diff_comment,
  delete_home_resource, delete_status_update, extract_images, get_agent_skill, get_attachment, get_diff,
  get_diff_threads, get_document, get_issue, get_issue_status, get_milestone, get_notifications, get_project,
  get_release, get_release_note, get_status_updates, get_team, get_template, get_triage_responsibility, get_user,
  get_workspace, list_agent_skills, list_comments, list_custom_views, list_cycles, list_diffs, list_documents,
  list_home_resources, list_issue_labels, list_issue_statuses, list_issues, list_milestones, list_project_labels,
  list_projects, list_release_notes, list_release_pipelines, list_releases, list_teams, list_templates,
  list_users, mark_notification, merge_diff, prepare_attachment_upload, prepare_file_upload,
  resolve_diff_thread, restore_issue_label, restore_project_label, retire_issue_label, retire_project_label,
  save_comment, save_diff_comment, save_document, save_home_pin, save_home_section, save_issue,
  save_issue_label, save_milestone, save_project, save_project_label, save_release, save_release_note,
  save_status_update, search_documentation, share_document, share_issue, submit_diff_review, unshare_document,
  unshare_issue, update_diff, whoami.
- **Blocked plugin MCP servers:** the proxy refused the plugin-bundled servers `plugin:product-management:linear`,
  `plugin:engineering:github`, Slack, Notion and others with `ERR_PROXY_TUNNEL 403`.
- `gh api user --jq .login` -> `maxeckel`
- `gh pr list --limit 1` fails with `HTTP 403: GitHub GraphQL is not available from Claude Code sessions; use the
  REST API (gh api repos/{owner}/{repo}/...)`. The CLI still exited 0 through the pipe.
- `gh api 'repos/marmeon/marmeon/pulls?state=open&per_page=1' --jq '.[0].number'` -> `1070`

## 7. docker compose down

All 4 containers and the `marmeon_default` network were removed in 2.6 s, and `docker ps -a` lists nothing.
`dockerd` is still running in the background.

## 8. Commit

The branch `cloud-probe-env` was created from `8393b28`. This file was committed with
`git commit -s -m "Probe the cloud session environment"`. The `git log -1` output below was recorded after that
first commit, before `git commit -s --amend --no-edit`:

```
$ git log -1 --format='author=%an <%ae>%ncommitter=%cn <%ce>%nsig=%G? %GS%n%B' (first commit 60e2c3b)
error: gpg.ssh.allowedSignersFile needs to be configured and exist for ssh signature verification
error: gpg.ssh.allowedSignersFile needs to be configured and exist for ssh signature verification
author=Claude <noreply@anthropic.com>
committer=Claude <noreply@anthropic.com>
sig=N 
Probe the cloud session environment

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
Claude-Session: https://claude.ai/code/session_01XCcmkys74Q4toj5cLd5anc
Signed-off-by: Claude <noreply@anthropic.com>

```

- `sig=N` only means git cannot verify the signature locally, because no `gpg.ssh.allowedSignersFile` is set.
  The commit object **does** carry a signature. `git cat-file -p HEAD` shows a `gpgsig -----BEGIN SSH
  SIGNATURE-----` header with key type `ssh-ed25519` and namespace `git`, made by the runner through
  `/tmp/code-sign`.
- The commit itself succeeded, with no signing error.
- `-s` appended `Signed-off-by: Claude <noreply@anthropic.com>`, taken from `user.name`/`user.email`. A DCO
  check that requires the sign-off to match the author passes, but the identity is Claude's, not Max's.
- The `Co-Authored-By` and `Claude-Session` trailers come from the session's commit attribution rule.
- GitHub's verdict on the signature (Verified or Unverified) is recorded in step 9 after the push.

## 9. Push and GitHub verification

`git push -u origin cloud-probe-env` succeeded on the first try and created the branch. The remote's output also
says GitHub found 3 moderate Dependabot vulnerabilities on the default branch.

`gh api repos/marmeon/marmeon/commits/dca85d0… --jq .commit.verification` for the amended commit:

```
verified=true  reason=valid  verified_at=2026-12-07T15:41:56Z
author=Claude <noreply@anthropic.com> (GitHub login: claude)
committer=Claude <noreply@anthropic.com> (GitHub login: claude)
```

The runner's commits pass vigilant mode as **Verified**, but they are authored, committed and signed off as the
`claude` account, not as Max. To make commits appear as Max's, set `user.name`/`user.email`, which probably
breaks the signature match: the runner's key belongs to `claude`, so GitHub would likely show such a commit as
Unverified. This probe did not test that.

This section was added in a follow-up commit (not an amend), so the push stays a fast-forward.

## 10. Author override

Git 2.43.0 in the session. Set globally, leaving `user.*` and every signing setting untouched:

```
git config --global author.name "Max Eckel"
git config --global author.email "m.eckel@bespokecode.de"
```

`user.name`/`user.email` stay `Claude <noreply@anthropic.com>`, so the committer stays `claude`, and
`commit.gpgsign`, `gpg.format ssh`, `user.signingkey` and `gpg.ssh.program /tmp/code-sign` are unchanged.
This commit was made with `git commit --trailer "Signed-off-by: Max Eckel <m.eckel@bespokecode.de>"` (no `-s`)
and no other trailer. The results follow in a second commit.

### Results

`git log -1 --format='author=%an <%ae>%ncommitter=%cn <%ce>%n%B'` for `0445fc9`:

```
author=Max Eckel <m.eckel@bespokecode.de>
committer=Claude <noreply@anthropic.com>
Probe an author override in the cloud session

Signed-off-by: Max Eckel <m.eckel@bespokecode.de>
```

`git cat-file -p HEAD | head -8` shows `tree`, `parent`, `author Max Eckel …`, `committer Claude …` and a
`gpgsig -----BEGIN SSH SIGNATURE-----` header (`ssh-ed25519`), so the runner still signed the commit.

`git push origin cloud-probe-env` fast-forwarded `85a8e5e..0445fc9`. GitHub's verdict:

```
{"verified":true,"reason":"valid","author_login":"maxeckel","committer_login":"claude"}
```

GitHub checks the signature against the committer, so overriding only the author keeps the commit **Verified**,
and the commit is attributed to Max's account with Claude as committer.

Trailers: the message carries only the `Signed-off-by` from `--trailer`. No `Co-Authored-By` or
`Claude-Session` was added. `git config --get-regexp hook` prints nothing, `core.hooksPath` is unset, and
`.git/hooks` holds only `*.sample` files, so nothing in git adds trailers. The `Co-Authored-By` and
`Claude-Session` trailers of earlier commits came from the agent's own commit habit (the session's attribution
rule), which this probe skipped because the command was given verbatim.

This section was added in a follow-up commit with the same author override and `--trailer`.
