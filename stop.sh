#!/usr/bin/env bash
# commandcode-web-proxy 停止（Linux / macOS）
set -euo pipefail

APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$APP_DIR"

PID_FILE="$APP_DIR/.proxy.pid"
STOP_TIMEOUT="${STOP_TIMEOUT:-10}"

info() { printf '[stop] %s\n' "$*"; }
fail() { printf '[stop] ERROR: %s\n' "$*" >&2; exit 1; }

NODE="${NODE_BIN:-$(command -v node 2>/dev/null || true)}"
if [[ -n "$NODE" ]]; then
  PORT_RESOLVED="$("$NODE" -e '
    const fs = require("fs"), path = require("path");
    let port = 3050;
    try {
      const c = JSON.parse(fs.readFileSync(path.join(process.argv[1], "config.json"), "utf-8"));
      if (c.port) port = c.port;
    } catch {}
    if (process.env.PORT) port = parseInt(process.env.PORT, 10);
    process.stdout.write(String(port));
  ' "$APP_DIR" 2>/dev/null || true)"
fi
[[ -n "${PORT_RESOLVED:-}" ]] || PORT_RESOLVED=3050

pid_cmdline() {
  if [[ -r "/proc/$1/cmdline" ]]; then
    tr '\0' ' ' <"/proc/$1/cmdline"
  else
    ps -o command= -p "$1" 2>/dev/null || true
  fi
}

is_proxy() {
  local cmd; cmd="$(pid_cmdline "$1")"
  [[ "$cmd" == *"src/index.ts"* || "$cmd" == *"src/index.mjs"* || "$cmd" == *"proxy.mjs"* ]]
}

pid_on_port() {
  local p="$1"
  if command -v lsof >/dev/null 2>&1; then
    lsof -nP -iTCP:"$p" -sTCP:LISTEN -t 2>/dev/null | head -n1 || true
  elif command -v ss >/dev/null 2>&1; then
    ss -lptn "sport = :$p" 2>/dev/null | grep -o 'pid=[0-9]*' | head -n1 | cut -d= -f2 || true
  elif command -v fuser >/dev/null 2>&1; then
    fuser -n tcp "$p" 2>/dev/null | tr -s ' ' '\n' | grep -E '^[0-9]+$' | head -n1 || true
  fi
}

PIDS=()

# ── 1. PID 文件 ──
if [[ -f "$PID_FILE" ]]; then
  pid="$(tr -dc '0-9' <"$PID_FILE")"
  if [[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null; then
    if is_proxy "$pid"; then
      PIDS+=("$pid")
    else
      info "PID 文件中的进程 $pid 不是本服务，忽略"
    fi
  else
    info "清理失效的 PID 文件"
  fi
fi

# ── 2. 端口兜底（覆盖手动 npm start 等未写 PID 文件的实例）──
PORT_PID="$(pid_on_port "$PORT_RESOLVED")"
if [[ -n "$PORT_PID" ]]; then
  DUP=0
  for x in "${PIDS[@]:-}"; do
    if [[ "$x" == "$PORT_PID" ]]; then DUP=1; fi
  done
  if (( DUP == 0 )); then
    if is_proxy "$PORT_PID"; then
      PIDS+=("$PORT_PID")
    else
      fail "端口 $PORT_RESOLVED 被非本服务进程占用 (PID $PORT_PID: $(pid_cmdline "$PORT_PID"))，拒绝终止"
    fi
  fi
fi

if (( ${#PIDS[@]} == 0 )); then
  rm -f "$PID_FILE"
  info "未发现运行中的实例"
  exit 0
fi

# ── 3. SIGTERM → 超时 SIGKILL ──
info "停止进程: ${PIDS[*]}"
for p in "${PIDS[@]}"; do
  kill -TERM "$p" 2>/dev/null || true
done

for ((i = 0; i < STOP_TIMEOUT * 4; i++)); do
  ALIVE=0
  for p in "${PIDS[@]}"; do
    if kill -0 "$p" 2>/dev/null; then ALIVE=1; fi
  done
  if (( ALIVE == 0 )); then break; fi
  sleep 0.25
done

for p in "${PIDS[@]}"; do
  if kill -0 "$p" 2>/dev/null; then
    info "进程 $p 未响应 SIGTERM，发送 SIGKILL"
    kill -KILL "$p" 2>/dev/null || true
  fi
done

rm -f "$PID_FILE"
info "已停止"
