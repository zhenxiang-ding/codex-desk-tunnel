#!/usr/bin/env bash
# Codex Desk Tunnel installer, adapted from sun168567/cc-desk-tunnel.
set -euo pipefail

REPO="${CC_DESK_TUNNEL_REPO:-zhenxiang-ding/codex-desk-tunnel}"
REF="${CC_DESK_TUNNEL_REF:-refs/tags/v0.1.23}"
TARGET="${CC_DESK_TUNNEL_DIR:-/opt/codex-desk-tunnel}"
fail() { echo "错误：$*" >&2; exit 1; }
confirm() {
  local answer
  read -r -p "$1 [Y/n]: " answer || return 1
  [[ -z "$answer" || "$answer" =~ ^[Yy] ]]
}
clone_release() {
  git clone --branch "${REF##*/}" --single-branch -- "$1" "$2"
  if [[ -z "$(git -C "$2" branch --show-current)" ]]; then
    git -C "$2" switch -c main
  fi
}
# Keep local source edits in place. Both checkouts use the same private deployment configuration,
# so the release's own management command can resume setup or update the existing Compose project.
create_managed_checkout() (
  local url="$1" original="$2" managed="$3" stage
  stage="$(mktemp -d -- "$managed.tmp.XXXXXXXX")"
  trap 'rm -rf -- "$stage"' EXIT
  clone_release "$url" "$stage"
  mkdir -p -m 700 -- "$original/.local"
  ln -sT -- "$original/.local" "$stage/.local"
  printf '\n/.local\n' >> "$stage/.git/info/exclude"
  mv -Tn -- "$stage" "$managed"
  [[ ! -d "$stage" ]] || fail "$managed 已被占用，保留原目录。"
)
# Early Codex installers wrote 'none' even when the operator never opted out.
# Keep this in the bootstrap so an installed service can enable its own updater
# without first checking out a new tag or rebuilding its image.
enable_updates() (
  local mode="$2" config="${PROXY_DEPLOY_CONFIG:-$1/.local/docker.env}" state live container bindings
  if [[ $# = 4 ]]; then
    PROJECT_NAME="$3"
    CONTROL_PORT="$4"
  else
    [[ -f "$config" ]] || fail "找不到 docker.env。可用 enable-updates 项目名 宿主机端口 指定已有容器。"
    source "$config"
  fi
  [[ "$PROJECT_NAME" =~ ^[a-z0-9][a-z0-9_-]*$ && "$CONTROL_PORT" =~ ^[0-9]{1,5}$ ]] || fail "无效的部署名称或宿主机端口。"
  container="$(docker ps --no-trunc -q --filter "label=com.docker.compose.project=$PROJECT_NAME" --filter 'label=com.docker.compose.service=proxy')"
  [[ "$container" =~ ^[a-f0-9]{64}$ ]] || fail "未找到唯一运行中的 $PROJECT_NAME/proxy 容器。"
  bindings="$(docker port "$container" 8787/tcp)"
  grep -Eq ":$CONTROL_PORT$" <<< "$bindings" || fail "所选 proxy 的宿主机端口与 $CONTROL_PORT 不符。"
  local run=(docker exec -i -w /app "$container" node)
  # Parse the same mounted file as Node's --env-file. Do not source it as root.
  settings() {
    "${run[@]}" - "$1" /data/config/service.env <<'SETTINGS'
const fs = require('node:fs');
const { parseEnv } = require('node:util');
const [action, file] = process.argv.slice(2);
const text = fs.readFileSync(file, 'utf8');
const env = parseEnv(text);
if (env.PROXY_TERMINAL_RUNTIME !== 'codex') console.log('other');
else if (process.env.PROXY_RELEASE_REPO === 'none') console.log('override');
else if (env.PROXY_RELEASE_REPO !== 'none') console.log('configured');
else if (action !== 'apply') console.log('disabled');
else {
  // Replace the disabled assignments only, preserving other keys and comments.
  const repo = 'zhenxiang-ding/codex-desk-tunnel';
  const next = text.replace(/^([ \t]*(?:export[ \t]+)?PROXY_RELEASE_REPO[ \t]*=[ \t]*)(?:'none'|"none"|none)(?=[ \t]*(?:#.*)?\r?$)/gm, "$1'" + repo + "'");
  if (parseEnv(next).PROXY_RELEASE_REPO !== repo) throw Error('无法安全修改发布仓库配置。');
  const tmp = file + '.' + require('node:crypto').randomUUID();
  try {
    fs.writeFileSync(tmp, next, {flag: 'wx', mode: 0o600});
    fs.chmodSync(tmp, fs.statSync(file).mode & 0o777);
    fs.renameSync(tmp, file);
  } finally { fs.rmSync(tmp, {force: true}); }
}
SETTINGS
  }
  # Ask the running service on loopback, using its own TLS trust, protocol and
  # credentials. Only the update capability leaves the container.
  capability() {
    "${run[@]}" --env-file=/data/config/service.env - <<'CAPABILITY'
const env = process.env;
const direct = env.PROXY_TLS_MODE !== 'reverse-proxy';
const tls = direct ? {ca: require('node:fs').readFileSync(env.PROXY_TLS_CERT),
  servername: env.PROXY_CERT_NAME, allowPartialTrustChain: true} : {};
const base = '127.0.0.1:' + (env.PROXY_PORT ?? '8787');
const transport = require(direct ? 'node:https' : 'node:http');
const timer = setTimeout(() => fail('等待本机服务握手超时。'), 10000);
function fail(message) { console.error(message); process.exit(1); }
transport.get((direct ? 'https://' : 'http://') + base + '/health', tls, async res => {
  try {
    let body = '';
    for await (const chunk of res) body += chunk;
    const {protocolVersion} = JSON.parse(body);
    if (res.statusCode !== 200 || !Number.isInteger(protocolVersion)) return fail('健康检查未返回协议版本。');
    const ws = new (require('ws'))((direct ? 'wss://' : 'ws://') + base + '/ws', tls);
    ws.on('error', e => fail(e.message));
    ws.on('close', () => fail('握手在返回更新状态前关闭。'));
    ws.on('open', () => ws.send(JSON.stringify({type: 'auth', protocolVersion, token: env.PROXY_TOKEN,
      deviceName: 'Codex Desk Tunnel update check', tunnel: false})));
    ws.on('message', raw => {
      const m = JSON.parse(raw);
      if (m.type === 'connection.error') return fail('本机服务拒绝握手：' + m.code);
      if (m.type !== 'ready') return;
      if (m.accountProvider && m.accountProvider !== 'codex') return fail('目标服务不是 Codex。');
      console.error('服务端 ' + m.version + '，更新状态 ' + (m.update?.state ?? 'disabled'));
      console.log(m.update?.state ? 'enabled' : m.sessions?.some(s => s.activeRun) ? 'busy' : 'disabled');
      clearTimeout(timer);
      ws.removeAllListeners('close');
      ws.terminate();
    });
  } catch (e) { fail(e.message); }
}).on('error', e => fail(e.message));
CAPABILITY
  }
  state="$(settings inspect)"
  if [[ "$mode" = offer ]]; then
    [[ "$state" = disabled ]] || return 0
    confirm "此 Codex 服务已关闭 GitHub 更新。启用客户端更新并重启该服务？" || return 0
  fi
  echo "检查部署 $PROJECT_NAME（宿主机端口 $CONTROL_PORT）。"
  [[ "$state" != other ]] || fail "该部署的运行时不是 Codex，请核对 CC_DESK_TUNNEL_DIR。"
  [[ "$state" != override ]] || fail "容器环境将 PROXY_RELEASE_REPO 覆盖为 none。请修改 Compose 或镜像中的该变量，重新创建 proxy 容器后重试。"
  live="$(capability)" || fail "无法读取运行中服务的更新能力。"
  [[ "$live" != busy ]] || fail "服务有任务正在执行，请等任务结束后重试。"
  if [[ "$state" = disabled ]]; then settings apply >/dev/null; fi
  if [[ "$live" = enabled ]]; then echo "已确认运行中的服务启用了更新。"; return 0; fi
  docker restart "$container" >/dev/null || fail "无法重启项目 $PROJECT_NAME 的 proxy 容器。"
  local status deadline=$((SECONDS + 120))
  while :; do
    status="$(docker inspect --format '{{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "$container")"
    case "$status" in
      'running healthy'|'running none') break ;;
      'running starting'|'restarting '*) ;;
      *) fail "proxy 容器重启后状态异常：$status" ;;
    esac
    (( SECONDS < deadline )) || fail "等待 proxy 容器恢复健康超时。"
    sleep 2
  done
  live="$(capability)" || fail "服务重启后未能验证更新能力。"
  [[ "$live" = enabled ]] || fail "该服务重启后仍未提供更新。请核对上方项目和端口，以及部署的 PROXY_ADAPTER（原生服务应为 claude-code）。"
  echo "Codex 服务已启用 GitHub 发布更新，可以从客户端检查更新。"
)
main() {
  # Without arguments the installer asks its questions, gets the image, starts and prints a summary.
  (($#)) || set -- setup
  [[ "$1" = init || "$1" = setup || "$1" = enable-updates ]] || fail "参数只接受 setup（默认）、init … 或 enable-updates。"
  [[ "$(id -u)" = 0 ]] || fail "需要 root 权限，请在命令前加 sudo。"
  [[ "$(uname -s)" = Linux && "$(uname -m)" =~ ^(x86_64|aarch64)$ ]] || fail "目前只支持 x86_64（amd64）和 aarch64（arm64）的 Linux。"
  # Piped from curl, the script itself is on standard input; the questions need the terminal. Without one (a
  # script answering for itself), standard input stays as it is.
  if [[ ! -t 0 ]] && (exec < /dev/tty) 2>/dev/null; then exec < /dev/tty; fi
  if [[ "$1" = enable-updates ]]; then
    [[ $# = 1 || $# = 3 ]] || fail "用法：enable-updates [项目名 宿主机端口]"
    shift
    enable_updates "$TARGET" explicit "$@"
    return
  fi
  local id=''
  [[ ! -r /etc/os-release ]] || id="$(. /etc/os-release && echo "${ID:-}")"
  [[ "$id" = ubuntu ]] || echo "提示：只在 Ubuntu 上验证过；其他发行版可以继续，遇到问题请参考部署手册。"

  local packages=() tool compose_package=docker-compose-v2
  for tool in curl tar openssl git; do
    command -v "$tool" >/dev/null || packages+=("$tool")
  done
  command -v sha256sum >/dev/null || packages+=(coreutils)
  command -v docker >/dev/null || packages+=(docker.io)
  if ! docker compose version >/dev/null 2>&1; then
    # Keep the existing Engine provider when installing its Compose plugin.
    if command -v dpkg-query >/dev/null && dpkg-query -W -f='${db:Status-Status}' docker-ce 2>/dev/null | grep -qx installed; then
      compose_package=docker-compose-plugin
    fi
    packages+=("$compose_package")
  fi
  if ((${#packages[@]})); then
    [[ "$id" = ubuntu ]] || fail "请先安装依赖：${packages[*]}"
    echo "将通过 apt 安装缺少的依赖：${packages[*]}"
    confirm "安装以上依赖并继续？" || exit 0
    apt-get update
    DEBIAN_FRONTEND=noninteractive apt-get install -y --no-remove "${packages[@]}"
  fi
  if ! docker info >/dev/null 2>&1; then
    confirm "启动 Docker 服务并设置开机启动？" || exit 0
    systemctl enable --now docker
    docker info >/dev/null || fail "Docker 启动失败，请检查 systemctl status docker。"
  fi

  # Run from an unpacked server archive or a checkout, that copy is used as it is.
  local self="${BASH_SOURCE[0]:-}" root=''
  if [[ "$self" = */install.sh || "$self" = install.sh ]] && [[ -f "$(dirname -- "$self")/manage.sh" ]]; then
    root="$(cd -- "$(dirname -- "$self")/.." && pwd)"
  else
    command -v git >/dev/null || fail "请先安装 Git：sudo apt-get install git"
    local url="https://github.com/$REPO.git" managed changes
    if [[ -d "$TARGET/.git" ]]; then
      TARGET="$(cd -- "$TARGET" && pwd -P)"
      managed="$TARGET.managed"
      [[ "$(git -C "$TARGET" config --get remote.origin.url)" = "$url" && "$(git -C "$TARGET" branch --show-current)" = main ]] \
        || fail "$TARGET 需要是 $REPO 的 main 分支。"
      if [[ -d "$managed/.git" && -L "$managed/.local" && "$managed/.local" -ef "$TARGET/.local" ]]; then
        TARGET="$managed"
        [[ "$(git -C "$TARGET" config --get remote.origin.url)" = "$url" && "$(git -C "$TARGET" branch --show-current)" = main ]] \
          || fail "$TARGET 的仓库或分支已改变，请检查该托管目录。"
      fi
      changes="$(git -C "$TARGET" status --porcelain=v1 --untracked-files=normal)" || fail "无法读取 $TARGET 的 Git 状态。"
      if [[ -z "$changes" ]]; then
        git -C "$TARGET" fetch origin "$REF"
        git -C "$TARGET" merge-base --is-ancestor HEAD FETCH_HEAD || changes='本地提交与发布标签不同'
      fi
      if [[ -n "$changes" ]]; then
        printf '保留 %s 中的本地改动：\n%s\n' "$TARGET" "$changes"
        [[ "$TARGET" != "$managed" && ! -e "$managed" && ! -L "$managed" ]] || fail "托管目录 $managed 已有其他内容，请核对该目录。"
        confirm "从发布标签安装到 $managed 并沿用此 VPS 的部署配置？" || exit 0
        create_managed_checkout "$url" "$TARGET" "$managed"
        TARGET="$managed"
      else
        confirm "在 ${TARGET} 使用发布版本继续部署？" || exit 0
        git -C "$TARGET" merge --ff-only FETCH_HEAD
      fi
    else
      echo "将从 $url 拉取 ${REF##*/} 到 ${TARGET}。连接期间，VPS 可通过 SSH 以你的用户身份操作本机项目。"
      confirm "继续安装？" || exit 0
      clone_release "$url" "$TARGET"
    fi
    root="$TARGET"
    if [[ "$1" = setup && -f "${PROXY_DEPLOY_CONFIG:-$root/.local/docker.env}" ]]; then set -- upgrade; fi
  fi

  bash "$root/deploy/manage.sh" "$@"
  if [[ "$1" = upgrade || "$1" = setup ]]; then enable_updates "$root" offer; fi
  if [[ "$1" = setup && -t 0 ]]; then
    if confirm "现在登录 Codex？已登录或想稍后登录可输入 n"; then
      bash "$root/deploy/manage.sh" login || echo "服务已部署，稍后可执行 sudo codex-desk-tunnel login 重试。"
    fi
  fi
  if [[ "$1" = init ]]; then
    echo "启动服务：sudo codex-desk-tunnel up"
  else
    echo "Windows 客户端：https://github.com/$REPO/releases/latest"
  fi
  echo "客户端请使用部署汇总列出的服务地址和端口。"
}
main "$@"
