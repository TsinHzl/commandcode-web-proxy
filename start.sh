#!/usr/bin/env bash
# commandcode-web-proxy 一键启动（Linux / macOS）
# 已有实例会先执行 stop.sh 再启动
set -euo pipefail

APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$APP_DIR"

PID_FILE="$APP_DIR/.proxy.pid"
LOG_FILE="$APP_DIR/proxy.log"
START_TIMEOUT="${START_TIMEOUT:-30}"

info() { printf '[start] %s\n' "$*"; }
fail() { printf '[start] ERROR: %s\n' "$*" >&2; exit 1; }

# ── 1. 定位 node（ssh / systemd / cron 等非交互环境常拿不到 nvm 的 PATH）──
NODE="${NODE_BIN:-}"
if [[ -z "$NODE" ]]; then
  NODE="$(command -v node 2>/dev/null || true)"
fi
if [[ -z "$NODE" ]]; then
  NODE="$(ls -1d "$HOME"/.nvm/versions/node/*/bin/node 2>/dev/null | sort -V | tail -n1 || true)"
fi
[[ -n "$NODE" ]] || fail "未找到 node，请安装 Node.js >= 22.18 或设置 NODE_BIN=/path/to/node"
"$NODE" -e 'process.exit(process.features && process.features.typescript ? 0 : 1)' 2>/dev/null \
  || fail "Node.js 版本过低 ($("$NODE" -v))，需要支持原生 TypeScript (>= 22.18)"

# ── 2. 解析配置（PORT / HOST 环境变量 > config.json > 默认值）──
read -r PORT_RESOLVED HOST_RESOLVED <<< "$("$NODE" -e '
  const fs = require("fs"), path = require("path");
  let port = 3050, host = "0.0.0.0";
  try {
    const c = JSON.parse(fs.readFileSync(path.join(process.argv[1], "config.json"), "utf-8"));
    if (c.port) port = c.port;
    if (c.host) host = c.host;
  } catch {}
  if (process.env.PORT) port = parseInt(process.env.PORT, 10);
  if (process.env.HOST) host = process.env.HOST;
  process.stdout.write(port + "\n" + host + "\n");
' "$APP_DIR")"
[[ -n "$PORT_RESOLVED" ]] || PORT_RESOLVED=3050
[[ -n "$HOST_RESOLVED" ]] || HOST_RESOLVED="0.0.0.0"
export PORT="$PORT_RESOLVED" HOST="$HOST_RESOLVED"

CHECK_HOST="$HOST_RESOLVED"
case "$CHECK_HOST" in ""|0.0.0.0|::|'[::]') CHECK_HOST="127.0.0.1" ;; esac

# ── 3. 先停旧实例（幂等；发现非本服务进程占端口会报错中止）──
[[ -f "$APP_DIR/stop.sh" ]] || fail "缺少 stop.sh，无法保证旧实例被安全停止"
STOP_CMD=("$APP_DIR/stop.sh")
[[ -x "${STOP_CMD[0]}" ]] || STOP_CMD=(bash "$APP_DIR/stop.sh")
"${STOP_CMD[@]}" || fail "旧实例停止失败，已中止启动"

# ── 4. 后台启动 ──
info "启动 node src/index.ts (host=$HOST_RESOLVED port=$PORT_RESOLVED)"
nohup "$NODE" src/index.ts >>"$LOG_FILE" 2>&1 &
PID=$!
printf '%s\n' "$PID" >"$PID_FILE"

# ── 5. 探活：端口可连接即视为就绪 ──
READY=0
for ((i = 0; i < START_TIMEOUT * 4; i++)); do
  if ! kill -0 "$PID" 2>/dev/null; then break; fi
  if (: >"/dev/tcp/$CHECK_HOST/$PORT_RESOLVED") 2>/dev/null; then READY=1; break; fi
  sleep 0.25
done

if (( READY == 0 )); then
  tail -n 20 "$LOG_FILE" >&2 || true
  kill "$PID" 2>/dev/null || true
  rm -f "$PID_FILE"
  fail "启动失败（${START_TIMEOUT}s 内端口未就绪），见 $LOG_FILE"
fi

info "启动成功 PID=$PID  http://$CHECK_HOST:$PORT_RESOLVED"
info "健康检查: curl http://$CHECK_HOST:$PORT_RESOLVED/health"
info "Web UI:   http://$CHECK_HOST:$PORT_RESOLVED/ui  （使用日志 / API Key 统计）"
info "日志: tail -f $LOG_FILE"
