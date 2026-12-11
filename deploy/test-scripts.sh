#!/usr/bin/env bash
# The decisions of the deployment scripts, against stand-ins for Docker, GitHub and the host: which image is used,
# what a failure leaves behind, how a release is fetched and unpacked. No Docker, network or root needed.
set -euo pipefail
ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
TEMP="$(mktemp -d)"
trap 'rm -rf -- "$TEMP"' EXIT
export MOCK_LOG="$TEMP/docker.log" MOCK_RELEASE="$TEMP/release" CC_DESK_TUNNEL_COMMAND="$TEMP/bin/cc-desk-tunnel"
export PATH="$TEMP/bin:$PATH"
mkdir -p "$TEMP/bin" "$MOCK_RELEASE"

# A program directory as a release archive unpacks it, at a version of our choosing.
program() {
  mkdir -p "$1/deploy/docker" "$1/apps/desktop"
  for file in manage.sh install.sh; do tr -d '\r' < "$ROOT/deploy/$file" > "$1/deploy/$file"; done
  cp "$ROOT/deploy/compose.yml" "$1/deploy/"
  cp "$ROOT/deploy/docker/compose.yaml" "$1/deploy/docker/"
  printf '{\n  "version": "%s",\n}\n' "$2" > "$1/apps/desktop/package.json"
}
# The release on the stand-in GitHub: its archive and SHA256SUMS.
release() {
  rm -rf "$TEMP/archive" "$MOCK_RELEASE"/*
  program "$TEMP/archive" "$1"
  tar -czf "$MOCK_RELEASE/codex-desk-tunnel-server-$1.tar.gz" -C "$TEMP/archive" deploy apps
  (cd "$MOCK_RELEASE" && sha256sum "codex-desk-tunnel-server-$1.tar.gz" | sed 's/ \*/  /' > SHA256SUMS)
}
cat > "$TEMP/bin/docker" <<'MOCK'
#!/usr/bin/env bash
echo "$*" >> "$MOCK_LOG"
case "$1 $2" in
  'ps --no-trunc')
    printf '%064d\n' 1
    [[ "${MOCK_MULTIPLE:-0}" = 0 ]] || printf '%064d\n' 2
    exit ;;
  'port '*)
    if [[ -n "${MOCK_PORT:-}" ]]; then CONTROL_PORT="$MOCK_PORT"; else source "${PROXY_DEPLOY_CONFIG:-$CC_DESK_TUNNEL_DIR/.local/docker.env}"; fi
    echo "0.0.0.0:$CONTROL_PORT"
    exit ;;
  'pull '*) [[ "${FAIL_PULL:-0}" != 1 ]]; exit ;;
  'image inspect')
    [[ "${MISSING_IMAGE:-0}" != 1 ]] || exit 1
    [[ "$*" != *'{{.Id}}'* ]] || echo "sha256:${*: -1}"
    exit ;;
  'image rm') exit 0 ;;
  'inspect '*)
    if [[ "$*" = *'.State.Status'* ]]; then echo 'running healthy'; else echo healthy; fi
    exit ;;
esac
case " $* " in
  *' node - '*)
    if [[ -n "${MOCK_DATA:-}" ]]; then DATA_DIR="$MOCK_DATA"; else source "${PROXY_DEPLOY_CONFIG:-$CC_DESK_TUNNEL_DIR/.local/docker.env}"; fi
    node - "${@: -2:1}" "$DATA_DIR/config/service.env"
    exit ;;
  *' node --env-file='*)
    cat >/dev/null
    cat "$MOCK_LIVE"
    exit ;;
  *' restart '*) [[ -z "${MOCK_LIVE:-}" || "${MOCK_RESTART_DISABLED:-}" = 1 ]] || echo enabled > "$MOCK_LIVE" ;;
  *' build '*) [[ "${FAIL_BUILD:-0}" != 1 ]]; exit ;;
  *' ps '*) echo mock-container ;;
esac
exit 0
MOCK
cat > "$TEMP/bin/curl" <<'MOCK'
#!/usr/bin/env bash
output='' url=''
while (($#)); do
  case "$1" in -o) output="$2"; shift ;; https://*) url="$1" ;; esac
  shift
done
file="$MOCK_RELEASE/${url##*/}"
[[ "$url" == https://github.com/sun168567/cc-desk-tunnel/releases/* && -f "$file" ]] || exit 22
version="$(ls "$MOCK_RELEASE" | sed -n 's/^codex-desk-tunnel-server-\(.*\)\.tar\.gz$/\1/p')"
[[ "$url" == */latest/download/* || "$url" == */download/v$version/* ]] || exit 22
if [[ -n "$output" ]]; then cp "$file" "$output"; else cat "$file"; fi
MOCK
chmod +x "$TEMP/bin/"*

DEPLOYED="$TEMP/deployed"
export PROXY_DEPLOY_CONFIG="$TEMP/config.env"
mkdir -p "$TEMP/data/config"
touch "$TEMP/data/.cc-desk-tunnel-data" "$TEMP/data/config/service.env"
deployment() {
  rm -rf "$DEPLOYED"
  program "$DEPLOYED" "$1"
  cat > "$PROXY_DEPLOY_CONFIG" <<CONFIG
PROJECT_NAME='cc-desk-tunnel-deadbeef'
DATA_DIR='$TEMP/data'
PROXY_IMAGE='${2:-cc-desk-tunnel:local}'
MODE='nginx'
CONNECTION_URL='wss://fixture/ws'
CONTROL_PORT='8787'
CONTROL_BIND='127.0.0.1'
CONFIG
  : > "$MOCK_LOG"
}
manage() { bash "$DEPLOYED/deploy/manage.sh" "$@"; }
image() { sed -n "s/^PROXY_IMAGE='\(.*\)'$/\1/p" "$PROXY_DEPLOY_CONFIG"; }

# Exercise the public bootstrap with no deployment files at the original path.
(
  deployment 0.1.12
  mkdir -p "$TEMP/platform"
  printf '#!/bin/sh\necho 0\n' > "$TEMP/platform/id"
  printf '#!/bin/sh\ncase "$1" in -s) echo Linux ;; -m) echo x86_64 ;; *) exit 1 ;; esac\n' > "$TEMP/platform/uname"
  chmod +x "$TEMP/platform/"*
  export PATH="$TEMP/platform:$PATH" CC_DESK_TUNNEL_DIR="$DEPLOYED"
  export MOCK_LIVE="$TEMP/live-state" MOCK_DATA="$TEMP/data" MOCK_PORT=8787
  echo disabled > "$MOCK_LIVE"
  file="$TEMP/data/config/service.env"
  printf "PROXY_TERMINAL_RUNTIME='codex'\nPROXY_RELEASE_REPO='none'\nPROXY_TOKEN='private-fixture'\n" > "$file"
  chmod 600 "$file"
  mv "$DEPLOYED/deploy/manage.sh" "$TEMP/saved-manage.sh"
  mv "$DEPLOYED/deploy/compose.yml" "$TEMP/saved-compose.yml"
  # The name and external port printed by an earlier run suffice even after
  # the checkout has been moved. No exec or restart on an ambiguous target.
  repair=(bash "$DEPLOYED/deploy/install.sh" enable-updates cc-desk-tunnel-deadbeef 8788)
  if PROXY_DEPLOY_CONFIG="$TEMP/missing" "${repair[@]}" >/dev/null 2>&1; then exit 1; fi
  if MOCK_MULTIPLE=1 MOCK_PORT=8788 "${repair[@]}" >/dev/null 2>&1; then exit 1; fi
  if grep -Eq '^(exec|restart) ' "$MOCK_LOG"; then exit 1; fi
  PROXY_DEPLOY_CONFIG="$TEMP/missing" MOCK_PORT=8788 "${repair[@]}" > "$TEMP/repair.log"
  grep -Fxq "PROXY_RELEASE_REPO='zhenxiang-ding/codex-desk-tunnel'" "$file"
  grep -Fxq "PROXY_TOKEN='private-fixture'" "$file"
  if grep -q private-fixture "$TEMP/repair.log"; then exit 1; fi
  grep -Fqx "ps --no-trunc -q --filter label=com.docker.compose.project=cc-desk-tunnel-deadbeef --filter label=com.docker.compose.service=proxy" "$MOCK_LOG"
  grep -Fqx "restart $(printf '%064d' 1)" "$MOCK_LOG"
  : > "$MOCK_LOG"
  bash "$DEPLOYED/deploy/install.sh" enable-updates > /dev/null
  if grep -q '^restart ' "$MOCK_LOG"; then exit 1; fi
  echo disabled > "$MOCK_LIVE"
  if MOCK_RESTART_DISABLED=1 bash "$DEPLOYED/deploy/install.sh" enable-updates > /dev/null 2>&1; then exit 1; fi
  bash "$DEPLOYED/deploy/install.sh" enable-updates > /dev/null
  grep -q '^restart ' "$MOCK_LOG"
  : > "$MOCK_LOG"
  sed -i 's|zhenxiang-ding/codex-desk-tunnel|private/custom|' "$file"
  bash "$DEPLOYED/deploy/install.sh" enable-updates > /dev/null
  grep -Fxq "PROXY_RELEASE_REPO='private/custom'" "$file"
  if grep -q '^restart ' "$MOCK_LOG"; then exit 1; fi
  sed -i "/^PROXY_TERMINAL_RUNTIME=/d;s|private/custom|none|" "$file"
  if bash "$DEPLOYED/deploy/install.sh" enable-updates > /dev/null 2>&1; then exit 1; fi
  grep -Fxq "PROXY_RELEASE_REPO='none'" "$file"
  if grep -q '^restart ' "$MOCK_LOG"; then exit 1; fi
  mv "$TEMP/saved-manage.sh" "$DEPLOYED/deploy/manage.sh"
  mv "$TEMP/saved-compose.yml" "$DEPLOYED/deploy/compose.yml"
  echo "PROXY_TERMINAL_RUNTIME='codex'" >> "$file"
  bash "$DEPLOYED/deploy/install.sh" setup < /dev/null > /dev/null
  grep -Fxq "PROXY_RELEASE_REPO='none'" "$file"
  printf 'n\n' | bash "$DEPLOYED/deploy/install.sh" setup > /dev/null
  grep -Fxq "PROXY_RELEASE_REPO='none'" "$file"
  sed -i "s/PROXY_RELEASE_REPO='none'/export PROXY_RELEASE_REPO = \"none\" # old/" "$file"
  echo busy > "$MOCK_LIVE"
  if bash "$DEPLOYED/deploy/install.sh" enable-updates > /dev/null 2>&1; then exit 1; fi
  grep -Fq '# old' "$file"
  echo disabled > "$MOCK_LIVE"
  printf '\n' | bash "$DEPLOYED/deploy/install.sh" setup > /dev/null
  grep -Fq "PROXY_RELEASE_REPO = 'zhenxiang-ding/codex-desk-tunnel' # old" "$file"
)

# Exercise the opt-in prebuilt image and release modes against the fixture registry.
export CC_DESK_TUNNEL_BUILD=auto
export CC_DESK_TUNNEL_RELEASE_REPO=sun168567/cc-desk-tunnel
export CC_DESK_TUNNEL_IMAGE=ghcr.io/sun168567/cc-desk-tunnel
# The prebuilt image of the program's own version.
deployment 1.2.3
manage pull
test "$(image)" = ghcr.io/sun168567/cc-desk-tunnel:1.2.3
! grep -q ' build ' "$MOCK_LOG"
! grep -q ' up ' "$MOCK_LOG"
# No image to pull: built here, and only then configured.
deployment 1.2.3
FAIL_PULL=1 CC_DESK_TUNNEL_UNPACKED=1 manage upgrade > /dev/null
test "$(image)" = codex-desk-tunnel:local
grep -q ' build --pull' "$MOCK_LOG"
grep -q ' up -d --no-build' "$MOCK_LOG"
grep -Fq "PROJECT_NAME='cc-desk-tunnel-deadbeef'" "$PROXY_DEPLOY_CONFIG"
grep -q ' -p cc-desk-tunnel-deadbeef ' "$MOCK_LOG"
# Neither: the deployment stays as it was and nothing restarts.
for failure in 'FAIL_PULL=1 FAIL_BUILD=1' 'FAIL_PULL=1 CC_DESK_TUNNEL_BUILD=0'; do
  deployment 1.2.3 old:1
  if env $failure CC_DESK_TUNNEL_UNPACKED=1 bash "$DEPLOYED/deploy/manage.sh" upgrade > /dev/null 2>&1; then
    echo "Upgrade went on with no image ($failure)." >&2; exit 1
  fi
  test "$(image)" = old:1
  ! grep -q ' up ' "$MOCK_LOG"
done
# Asked to build: no pull.
deployment 1.2.3
CC_DESK_TUNNEL_BUILD=1 CC_DESK_TUNNEL_UNPACKED=1 manage upgrade > /dev/null
! grep -q '^pull ' "$MOCK_LOG"
# up gets the image first when there is none yet, as after init.
deployment 1.2.3
MISSING_IMAGE=1 manage up
grep -q '^pull ghcr.io/sun168567/cc-desk-tunnel:1.2.3' "$MOCK_LOG"

# upgrade fetches the newest release, checks it, unpacks it and goes on with the script it brought. The image it
# replaces goes; one of the administrator's own stays.
release 1.3.0
deployment 1.2.3 ghcr.io/sun168567/cc-desk-tunnel:1.2.3
manage upgrade > "$TEMP/upgrade.log"
grep -q '"version": "1.3.0"' "$DEPLOYED/apps/desktop/package.json"
test "$(image)" = ghcr.io/sun168567/cc-desk-tunnel:1.3.0
grep -q '^image rm ghcr.io/sun168567/cc-desk-tunnel:1.2.3' "$MOCK_LOG"
deployment 1.2.3 my-own:1
manage upgrade > /dev/null
! grep -q '^image rm' "$MOCK_LOG"
# Nothing newer: nothing is fetched, and the image of the version here is used again. The same without GitHub.
release 1.2.3
deployment 1.2.3 old:1
manage upgrade > /dev/null
test "$(image)" = ghcr.io/sun168567/cc-desk-tunnel:1.2.3
release 1.2.0
deployment 1.2.3 old:1
manage upgrade > /dev/null
grep -q '"version": "1.2.3"' "$DEPLOYED/apps/desktop/package.json"
rm -f "$MOCK_RELEASE"/*
deployment 1.2.3 old:1
manage upgrade > /dev/null
test "$(image)" = ghcr.io/sun168567/cc-desk-tunnel:1.2.3
# A version asked for, and one that does not exist.
release 1.2.9
deployment 1.2.3
CC_DESK_TUNNEL_VERSION=1.2.9 manage upgrade > /dev/null
test "$(image)" = ghcr.io/sun168567/cc-desk-tunnel:1.2.9
deployment 1.2.3 old:1
if CC_DESK_TUNNEL_VERSION=9.9.9 manage upgrade > /dev/null 2>&1; then echo 'A missing version was accepted.' >&2; exit 1; fi
if CC_DESK_TUNNEL_VERSION=latest manage upgrade > /dev/null 2>&1; then echo 'A malformed version was accepted.' >&2; exit 1; fi
test "$(image)" = old:1
test ! -s "$MOCK_LOG"
# An archive that does not match SHA256SUMS is not unpacked.
release 1.3.0
echo tampered >> "$MOCK_RELEASE/codex-desk-tunnel-server-1.3.0.tar.gz"
deployment 1.2.3 old:1
if manage upgrade > /dev/null 2>&1; then echo 'A tampered archive was accepted.' >&2; exit 1; fi
grep -q '"version": "1.2.3"' "$DEPLOYED/apps/desktop/package.json"

# A backup holds the data without what is of the moment, and says where it is from. A restore asks first, saves
# what it replaces, takes the backup's data and token and keeps this machine's way in.
deployment 1.2.3
data="$TEMP/data" backups="$TEMP/backups"
mkdir -p "$data"/{home,workspace,tls,state/connections} "$backups"
printf "PROXY_TOKEN='from-backup'\nPROXY_TLS_MODE='direct'\nPROXY_CERT_NAME='old.example'\n" > "$data/config/service.env"
echo kept > "$data/home/marker"; echo moment > "$data/state/connections/key"; echo old > "$data/tls/control.crt"
(cd "$backups" && manage backup > /dev/null)
archive="$(ls "$backups"/cc-desk-tunnel-backup-*.tar.gz)"
tar -tzf "$archive" > "$TEMP/backup-files"
grep -Fxq ./home/marker "$TEMP/backup-files"
! grep -q 'connections/key' "$TEMP/backup-files"
tar -xzOf "$archive" cc-desk-tunnel-backup.txt | grep -qx 'version=1.2.3'
if manage backup "$data/home/inside.tar.gz" > /dev/null 2>&1; then echo 'A backup inside the data was accepted.' >&2; exit 1; fi
printf "PROXY_TOKEN='here'\nPROXY_TLS_MODE='reverse-proxy'\nPROXY_CERT_NAME='new.example'\n" > "$data/config/service.env"
echo changed > "$data/home/marker"; echo added > "$data/home/added"; echo new > "$data/tls/control.crt"
if manage restore "$archive" < /dev/null > /dev/null 2>&1; then echo 'A restore went on unconfirmed.' >&2; exit 1; fi
test "$(cat "$data/home/marker")" = changed
manage restore "$archive" --yes > /dev/null
test "$(cat "$data/home/marker")" = kept
test ! -e "$data/home/added" && test ! -e "$data/.restore" && test ! -e "$data/.replaced"
grep -qx "PROXY_TOKEN='from-backup'" "$data/config/service.env"
grep -qx "PROXY_TLS_MODE='reverse-proxy'" "$data/config/service.env"
grep -qx "PROXY_CERT_NAME='new.example'" "$data/config/service.env"
test "$(cat "$data/tls/control.crt")" = new
grep -q ' up -d --no-build' "$MOCK_LOG"
test "$(tar -xzOf "$(ls "$backups"/*-before-restore.tar.gz)" ./home/added)" = added
# Data of a newer version is not given to an older one.
deployment 1.2.0
if manage restore "$archive" --yes > /dev/null 2>&1; then echo 'A newer backup was restored.' >&2; exit 1; fi
# A host is checked before anything else is done; underscores are fine (see the installer below).
if manage init --host https://example.com --data "$TEMP/none" > /dev/null 2>&1; then echo 'A URL was taken for a host.' >&2; exit 1; fi

# The one-line installer, as root on Linux: a first install, then the command it leaves, then an upgrade.
if [[ "$(uname -s)" != Linux ]]; then
  echo 'PASS: image choice, failures, release upgrade, backup and restore. SKIP: the installer, which needs Linux.'
  exit 0
fi
for tool in id chown uname openssl; do
  case "$tool" in
    id) body='echo 0' ;;
    chown) body='exit 0' ;;
    uname) body='if [[ "$1" = -s ]]; then echo Linux; else echo x86_64; fi' ;;
    openssl) body='printf "%0*d\n" "$(($3 * 2))" 0' ;;
  esac
  printf '#!/usr/bin/env bash\n%s\n' "$body" > "$TEMP/bin/$tool"
  chmod +x "$TEMP/bin/$tool"
done
unset PROXY_DEPLOY_CONFIG
export CC_DESK_TUNNEL_DIR="$TEMP/installed"
unset CC_DESK_TUNNEL_IMAGE CC_DESK_TUNNEL_BUILD CC_DESK_TUNNEL_RELEASE_REPO
source_repo="$TEMP/git-source"
program "$source_repo" 1.3.0
echo '.local/' > "$source_repo/.gitignore"
git -C "$source_repo" init -q -b main
commit_source() {
  git -C "$source_repo" add .
  git -C "$source_repo" -c user.name=fixture -c user.email=fixture@example.org commit -qm fixture
}
commit_source
git -C "$source_repo" tag v0.1.34
# Use a real clone and fast-forward, with an isolated URL rewrite in place of the network.
export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0="url.file://$source_repo.insteadOf"
export GIT_CONFIG_VALUE_0=https://github.com/zhenxiang-ding/codex-desk-tunnel.git
: > "$MOCK_LOG"
tr -d '\r' < "$ROOT/deploy/install.sh" > "$TEMP/install.sh"
printf 'y\n' | bash "$TEMP/install.sh" init --host my_box.example.com --mode nginx --data "$TEMP/installed-data" > "$TEMP/install.log"
grep -q '"version": "1.3.0"' "$TEMP/installed/apps/desktop/package.json"
grep -q "CONNECTION_URL='wss://my_box.example.com/ws'" "$TEMP/installed/.local/docker.env"
grep -Eq "^PROJECT_NAME='codex-desk-tunnel-[0-9a-f]{8}'$" "$TEMP/installed/.local/docker.env"
grep -q "deploy/manage.sh" "$CC_DESK_TUNNEL_COMMAND"
MISSING_IMAGE=1 bash "$CC_DESK_TUNNEL_COMMAND" up > /dev/null
grep -q "PROXY_IMAGE='codex-desk-tunnel:local'" "$TEMP/installed/.local/docker.env"
program "$source_repo" 1.4.0
commit_source
git -C "$source_repo" tag test-next
export CC_DESK_TUNNEL_REF=refs/tags/test-next
: > "$MOCK_LOG"
printf 'private fixture content\n' > "$TEMP/installed/operator-note.txt"
printf 'n\n' | bash "$TEMP/install.sh" > "$TEMP/dirty.log" 2>&1
grep -Fq '?? operator-note.txt' "$TEMP/dirty.log"
if grep -Fq 'private fixture content' "$TEMP/dirty.log"; then echo 'Installer printed private file contents.' >&2; exit 1; fi
test ! -e "$TEMP/installed.managed"
printf 'y\n' | bash "$TEMP/install.sh" > "$TEMP/reinstall.log"
test "$(cat "$TEMP/installed/operator-note.txt")" = 'private fixture content'
test ! -e "$TEMP/installed.managed/operator-note.txt"
test "$TEMP/installed.managed/.local/docker.env" -ef "$TEMP/installed/.local/docker.env"
test "$(git -C "$TEMP/installed.managed" rev-parse HEAD)" = "$(git -C "$source_repo" rev-parse HEAD)"
grep -Fq "$TEMP/installed.managed/deploy/manage.sh" "$CC_DESK_TUNNEL_COMMAND"
grep -q "PROXY_IMAGE='codex-desk-tunnel:local'" "$TEMP/installed/.local/docker.env"
grep -q ' build --pull' "$MOCK_LOG"
! grep -q '^pull ' "$MOCK_LOG"
bash "$CC_DESK_TUNNEL_COMMAND" uninstall > /dev/null
test ! -e "$CC_DESK_TUNNEL_COMMAND"
# An interrupted first installation only has a checkout. Keep even edited tracked files and
# initialize the deployment once, then continue from the same clean program directory on retry.
export CC_DESK_TUNNEL_DIR="$TEMP/interrupted"
git clone -q -- "$source_repo" "$CC_DESK_TUNNEL_DIR"
git -C "$CC_DESK_TUNNEL_DIR" remote set-url origin "$GIT_CONFIG_VALUE_0"
printf 'edited\n' >> "$CC_DESK_TUNNEL_DIR/deploy/manage.sh"
printf '\n' | bash "$TEMP/install.sh" init --host box.example.com --mode nginx --data "$TEMP/interrupted-data" > /dev/null
grep -Fxq edited "$CC_DESK_TUNNEL_DIR/deploy/manage.sh"
grep -Fq "$TEMP/interrupted-data" "$CC_DESK_TUNNEL_DIR/.local/docker.env"
project="$(grep '^PROJECT_NAME=' "$CC_DESK_TUNNEL_DIR/.local/docker.env")"
printf '\n' | bash "$TEMP/install.sh" > /dev/null
grep -Fxq "$project" "$CC_DESK_TUNNEL_DIR/.local/docker.env"
test ! -e "$CC_DESK_TUNNEL_DIR.managed.managed"
echo 'PASS: image choice, failures, release upgrade, backup and restore, installer, management command.'
