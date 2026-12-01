# commandcode-web-proxy

Command Code → OpenAI / Anthropic / Responses 兼容代理，零第三方运行时依赖（Node.js >= 22.18 原生 TypeScript ESM）。

## 快速开始

```bash
./start.sh      # 后台启动（已在运行会先停止再启动）
./stop.sh       # 停止
```

或直接运行：`npm start`（等价于 `node src/index.ts`）。

## 接入使用（Base URL 与 API Key）

代理本身不保存任何密钥：API Key 由客户端**逐请求**携带，代理只校验格式后透传给上游。
Key 必须是 Command Code 的 `user_` 开头形态（如 `user_ab12cd34`），`sk-...` 等其他形态一律返回 401。

| 客户端协议 | Base URL | Key 传递方式 |
|---|---|---|
| OpenAI Chat Completions | `http://127.0.0.1:3050/v1` | `Authorization: Bearer user_xxx` |
| OpenAI Responses | `http://127.0.0.1:3050/v1` | `Authorization: Bearer user_xxx` |
| Anthropic Messages | `http://127.0.0.1:3050` | `x-api-key: user_xxx` 或 `Authorization: Bearer user_xxx` |

> OpenAI SDK 的 `base_url` 要带 `/v1`；Anthropic SDK 的 `base_url` **不带** `/v1`（SDK 自己拼 `/v1/messages`）。

### 先确认代理可用

```bash
curl -s http://127.0.0.1:3050/health                                         # 返回 OK
curl -s http://127.0.0.1:3050/v1/models -H "Authorization: Bearer user_xxx"  # 模型列表
```

### OpenAI SDK

```python
from openai import OpenAI

client = OpenAI(base_url="http://127.0.0.1:3050/v1", api_key="user_xxxxxxxx")
resp = client.chat.completions.create(
    model="deepseek/deepseek-v4-flash",
    messages=[{"role": "user", "content": "你好"}],
)
print(resp.choices[0].message.content)
```

```ts
import OpenAI from "openai";

const client = new OpenAI({ baseURL: "http://127.0.0.1:3050/v1", apiKey: "user_xxxxxxxx" });
```

### Anthropic SDK

```python
from anthropic import Anthropic

client = Anthropic(base_url="http://127.0.0.1:3050", api_key="user_xxxxxxxx")  # 不带 /v1
msg = client.messages.create(
    model="claude-sonnet-4-6",
    max_tokens=1024,
    messages=[{"role": "user", "content": "你好"}],
)
print(msg.content)
```

### curl

```bash
# OpenAI Chat
curl -s http://127.0.0.1:3050/v1/chat/completions \
  -H "Authorization: Bearer user_xxx" -H "Content-Type: application/json" \
  -d '{"model":"deepseek/deepseek-v4-flash","messages":[{"role":"user","content":"你好"}],"stream":true}'

# Anthropic Messages
curl -s http://127.0.0.1:3050/v1/messages \
  -H "x-api-key: user_xxx" -H "Content-Type: application/json" \
  -d '{"model":"claude-sonnet-4-6","max_tokens":1024,"messages":[{"role":"user","content":"你好"}]}'

# OpenAI Responses
curl -s http://127.0.0.1:3050/v1/responses \
  -H "Authorization: Bearer user_xxx" -H "Content-Type: application/json" \
  -d '{"model":"gpt-5.5","input":"你好"}'
```

### 常见 CLI / 客户端

- **Claude Code**：`ANTHROPIC_BASE_URL=http://127.0.0.1:3050`、`ANTHROPIC_AUTH_TOKEN=user_xxx`
- **Codex CLI**：在 `~/.codex/config.toml` 配自定义 provider，`base_url = "http://127.0.0.1:3050/v1"`、`wire_api = "responses"`，`env_key` 指向存 `user_xxx` 的环境变量
- **Cherry Studio / NextChat / LobeChat 等 GUI**：选「OpenAI 兼容」，API 地址填 `http://127.0.0.1:3050/v1`，密钥填 `user_xxx`；要用 Anthropic 协议则选 Anthropic 类型、地址填 `http://127.0.0.1:3050`

### 注意事项

- 代理不存 key：`config.json` 的 `apiKey` 字段不参与请求，仅用于启动日志提示；换 key 不需要重启。
- 实际模型由请求体 `model` 决定，可用值以 `/v1/models` 为准（带 key 时从 Provider 拉取，失败回退内置清单）。
- `/v1/responses` 无状态：不支持 `previous_response_id` / `store`，每轮都要发完整会话。
- 每个 key 首次请求会额外做一次设备指纹 / lifecycle 预请求，首字延迟略高属正常。
- 对外网暴露时务必设置 `CC_ADMIN_TOKEN`，并建议前置反向代理做并发 / 限流控制。

## 接口

| 路径 | 说明 |
|---|---|
| `POST /v1/chat/completions` | OpenAI Chat Completions |
| `POST /v1/messages` | Anthropic Messages |
| `POST /v1/responses` | OpenAI Responses |
| `GET /v1/models` | 模型列表 |
| `GET /health` | 探活 |

API Key 由客户端逐请求携带，格式与接入方式见上文「接入使用」。

## Web UI

启动后访问 `http://<host>:<port>/ui`（默认 `http://127.0.0.1:3050/ui`）：

- **使用日志**：按时间倒序列出每次请求的 key、端点、模型、状态、结果、token、耗时，支持按 key / 结果 / 模型 / 起始时间过滤，分页与自动刷新
- **思考深度**：显示本次实际下发给上游的 `reasoning_effort`（Anthropic 的 `output_config.effort` / `thinking.effort` / `budget_tokens` 与 Responses 的 `reasoning.effort` 会先映射到该字段）；空值显示「默认」，表示未指定、由上游决定
- **费用**：按模型目录定价（`/provider/v1/models?view=client` 的 `pricing`，USD/1M tokens，含 contextTiers 分段）与本次 token 估算，**不是账单扣费**；上游不返回实际扣费金额，模型不在目录或目录未拉取成功时显示 `-`
- **API Key 统计**：按 key 聚合请求数、成功率、输入 / 输出 / 缓存 token、平均耗时、最后活跃时间与模型分布；点击任意一行钻取该 key 的使用日志

数据默认持久化到 `data/usage.ndjson`（NDJSON 追加写，启动时回灌最后 `usageMaxRecords` 条），重启不丢；
把 `usagePersistFile` 设为空串可退回纯内存模式。只记录元数据与 token 统计，不保存请求 / 响应正文。

文件写入策略：每条记录同步追加一行（约 300B）；行数涨到 `usageMaxRecords × 2` 时原子压缩（写临时文件后 rename），
文件大小上界约 3MB（默认配置）。读写失败只记 warn 并降级，不影响业务请求；损坏行在回灌时跳过。

## 配置

配置来源优先级：环境变量 > `config.json` > 内置默认值。

| 变量 | 默认值 | 说明 |
|---|---|---|
| `PORT` / `HOST` | `3050` / `0.0.0.0` | 监听地址 |
| `CC_API_BASE` | `https://api.commandcode.ai` | 上游地址 |
| `CC_ADMIN_TOKEN` / `adminToken` | `''` | Web UI 与 `/api/admin/usage/*` 的访问令牌；留空 = 不鉴权。监听 `0.0.0.0` 时建议设置 |
| `CC_USAGE_MAX_RECORDS` / `usageMaxRecords` | `5000` | 使用日志环形缓冲上限（条），最大 1,000,000；约 300B/条，仅占进程内存 |
| `CC_USAGE_PERSIST_FILE` / `usagePersistFile` | `data/usage.ndjson` | 使用日志持久化文件（NDJSON 追加写）；留空 = 仅内存，重启清空 |
| `CC_UPSTREAM_PROXY` / `upstreamProxy` | `''` | 上游 HTTP 代理，如 `http://127.0.0.1:7890` |
| `CC_MAX_BODY_MB` | `100` | 单请求体上限（MB） |
| `CC_MAX_INFLIGHT` | `0`（不限） | 进程内并发上限，超限返回 503 |
| `CC_STREAM_IDLE_MS` / `CC_NONSTREAM_IDLE_MS` | `30000` / `90000` | 上游读空闲超时（毫秒） |
| `CC_UPSTREAM_RETRY_MAX` | `2` | 未吐字前的上游闪断重试次数，`0` 关闭 |
| `CC_CLI_MODE` / `CC_CLI_SESSION_MODE` | `agent` / `interactive` | 信封与 lifecycle 上报的模式 |
| `CC_FINGERPRINT_SALT` | `''` | 更换设备指纹派生盐（成批换设备身份） |
| `CC_DEVICE_PROJECT_DIR` | `''` | 伪造的项目目录 |
| `CC_EMPTY_SYSTEM_PLACEHOLDER` | `true` | 无 system prompt 时发空格占位 |
| `CC_KEEPALIVE_TIMEOUT_MS` | `65000` | keep-alive 空闲超时（反代侧须小于此值） |

设置 `adminToken` 后，UI 页面与统计 API 需携带 `x-admin-token: <token>` 或 `Authorization: Bearer <token>`；
页面首次打开时在顶部输入框填入令牌即可（保存在 sessionStorage，仅当前标签页有效）。

## 开发

```bash
npm test        # node --test test/*.test.ts
npm run typecheck # tsc --noEmit
npm run dev     # 文件变更自动重启
```

## 部署

- `Dockerfile` / `docker-compose.yml`：`docker compose up -d`
- 使用日志持久化在 `./data`（compose 已挂载为 `/app/data`）；宿主目录保留则容器重建不丢数据
- 反向代理后面部署时，反代的 `keepalive_timeout` 必须小于本服务的 `CC_KEEPALIVE_TIMEOUT_MS`（默认 65s）
