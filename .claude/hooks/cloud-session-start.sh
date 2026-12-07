#!/usr/bin/env bash
# SessionStart hook of a Claude Code cloud session: Node from .nvmrc, pnpm from packageManager, the dependencies and a running
# Docker daemon. Locally (no CLAUDE_CODE_REMOTE) it does nothing. Idempotent: a second run downloads and starts nothing again.
set -euo pipefail

[ "${CLAUDE_CODE_REMOTE:-}" = "true" ] || exit 0

# Self-hosted runners set CLAUDE_CODE_REMOTE too, and may be any machine; the pinned Node archive fits one platform only.
if [ "$(uname -s)-$(uname -m)" != "Linux-x86_64" ]; then
  echo "cloud-session-start: sets up linux-x64 only, skipped" >&2
  exit 0
fi

root="${CLAUDE_PROJECT_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)}"
cd "$root"

node_version="$(tr -d '[:space:]' < .nvmrc)"
if ! [[ "$node_version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo "cloud-session-start: .nvmrc must hold an exact version like 26.10.0, got '$node_version'" >&2
  exit 1
fi

pnpm_version="$(sed -n 's/^[[:space:]]*"packageManager":[[:space:]]*"pnpm@\([0-9]\{1,\}\.[0-9]\{1,\}\.[0-9]\{1,\}\)".*$/\1/p' package.json | head -n 1)"
if [ -z "$pnpm_version" ]; then
  echo "cloud-session-start: package.json packageManager must be pnpm@X.Y.Z" >&2
  exit 1
fi

archive="node-v$node_version-linux-x64.tar.xz"
pinned="$(cat .claude/hooks/node-linux-x64.sha256)"
if ! [[ "$pinned" =~ ^[0-9a-f]{64}\ \ node-v[0-9]+\.[0-9]+\.[0-9]+-linux-x64\.tar\.xz$ ]] || [ "${pinned#*  }" != "$archive" ]; then
  echo "cloud-session-start: .claude/hooks/node-linux-x64.sha256 does not pin $archive, update the pinned checksum" >&2
  exit 1
fi

node_dir="$HOME/.local/node-$node_version"
tmp=""
trap '[ -z "$tmp" ] || rm -rf "$tmp"' EXIT

if [ ! -x "$node_dir/bin/node" ]; then
  mkdir -p "$HOME/.local"
  tmp="$(mktemp -d "$HOME/.local/.node-setup.XXXXXX")"
  curl -fsSL --proto '=https' --proto-redir '=https' -o "$tmp/$archive" "https://nodejs.org/dist/v$node_version/$archive"
  (cd "$tmp" && printf '%s\n' "$pinned" | sha256sum -c --quiet -) || {
    echo "cloud-session-start: checksum mismatch for $archive, nothing unpacked" >&2
    exit 1
  }
  mkdir "$tmp/unpacked"
  tar -xJf "$tmp/$archive" -C "$tmp/unpacked" --strip-components=1
  rm -rf "$node_dir"
  mv "$tmp/unpacked" "$node_dir"
fi

export PATH="$node_dir/bin:$PATH"

if [ "$("$node_dir/bin/node" --version)" != "v$node_version" ]; then
  echo "cloud-session-start: $node_dir/bin/node is not v$node_version" >&2
  exit 1
fi

if [ "$("$node_dir/bin/pnpm" -v 2>/dev/null || true)" != "$pnpm_version" ]; then
  "$node_dir/bin/npm" i -g --prefix "$node_dir" "pnpm@$pnpm_version" >&2
fi
pnpm_found="$("$node_dir/bin/pnpm" -v 2>/dev/null || true)"
if [ "$pnpm_found" != "$pnpm_version" ]; then
  echo "cloud-session-start: pnpm $pnpm_version is not installed in $node_dir (found '$pnpm_found')" >&2
  exit 1
fi

docker_ready=no
if command -v docker >/dev/null 2>&1; then
  if ! docker info >/dev/null 2>&1; then
    nohup dockerd >"${TMPDIR:-/tmp}/dockerd.log" 2>&1 &
    for _ in $(seq 1 30); do
      docker info >/dev/null 2>&1 && break
      sleep 1
    done
  fi
  if docker info >/dev/null 2>&1; then
    docker_ready=yes
  else
    echo "cloud-session-start: Docker did not start (see ${TMPDIR:-/tmp}/dockerd.log); the session runs without database suites" >&2
  fi
fi

"$node_dir/bin/pnpm" install --frozen-lockfile >&2

if [ -n "${CLAUDE_ENV_FILE:-}" ]; then
  path_line="export PATH=\"$node_dir/bin:\$PATH\""
  grep -qxF "$path_line" "$CLAUDE_ENV_FILE" 2>/dev/null || echo "$path_line" >> "$CLAUDE_ENV_FILE"
fi

echo "Cloud session ready: Node $("$node_dir/bin/node" --version | tr -d v), pnpm $pnpm_found, Docker $docker_ready. Start test services with 'docker compose up -d --wait <service>'."
