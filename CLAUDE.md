# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## 项目定位

Command Code（CC）上游的协议适配反代：对外提供 OpenAI Chat Completions、Anthropic Messages、OpenAI Responses 三种协议入口，统一转换为 CC 的 `/alpha/generate` 信封协议。零第三方运行时依赖，Node.js >= 22.18 原生 TypeScript ESM，无构建步骤 —— 新增能力优先用 Node 内置模块实现，不要引入运行时 npm 依赖。

## 常用命令

```bash
npm start            # node src/index.ts
npm run dev          # node --watch src/index.ts
npm run typecheck    # tsc --noEmit
npm test             # node --test test/*.test.ts
node --test test/metrics.test.ts   # 跑单个测试文件
./start.sh           # 后台启动（先 stop.sh 再启动，PID 文件 + 端口探活），日志写 proxy.log
./stop.sh            # 停止（PID 文件 + 端口兜底；端口被非本服务进程占用会拒绝终止）
docker compose up -d
curl -s localhost:3050/health   # 探活；默认监听 0.0.0.0:3050，/ui 是使用统计页
```

无 lint / 无 build；类型检查走 `npm run typecheck`（`tsc --noEmit`）。验证方式 = `npm run typecheck` + `npm test` + 启动服务实际打请求（或把 `CC_API_BASE` 指向 mock 上游）。

## 请求链路

`src/index.ts` → `src/server.ts`（路由 / CORS / 在途上限 / keep-alive / usage 上下文）→ 三个协议 handler → `src/cc-request.ts`（`buildCcRequest` 构建信封 + `forwardToCC` 转发）→ `src/upstream-client.ts`（原生 `fetch`，配置 `upstreamProxy` 时走自建 CONNECT 隧道）。

- `src/chat/` 是 `handler.ts` + `translator.ts`（chat 本身就是公共中间语言，没有 convert 层）；`src/anthropic/`、`src/responses/` 是 `convert.ts`（入站协议 → OpenAI 中间态）+ `handler.ts`（读 body / 建 CC 请求 / 错误映射）+ `stream.ts`（CC NDJSON → 目标协议 SSE）。新增协议入口按此结构复制，并在 `server.ts` 注册路由。**上游闪断重试循环只存在于 `chat/handler.ts`**（`attemptLoop`），另两条入口没有重试。
- OpenAI 请求形态是三种协议的公共中间语言：Anthropic / Responses 都先 convert 成 OpenAI 请求再统一走 `buildCcRequest`。改 CC 信封行为只需改 `cc-request.ts`。
- 横切模块：`config.ts`（启动时一次性求值）、`errors.ts`（CC 状态码 / 事件错误映射）、`finish.ts`（finishReason 归一化与截断判定）、`http.ts`（读 body / 背压 / idle watchdog）、`usage.ts`（token 口径）、`session.ts` + `fingerprint.ts`（设备指纹与 lifecycle 预请求）、`version.ts`（协议版本钉死 + npm 漂移告警）、`pricing.ts`（目录定价估算，含 DeepSeek 高峰/非高峰分时）、`models.ts`（`/v1/models`，Provider 拉取失败回退内置清单）、`state.ts`（跨请求超时计数）、`metrics.ts` + `webui/`。

## 必须知道的行为约束

**协议层**
- CC 上游永远返回 NDJSON 流。下游要非流式时也是在 handler 内缓冲整条流后组装 JSON，不存在「让上游走非流式」的路径。
- 绝不能把截断谎报成完整回答：没有 finish 事件 / provider 报连接失败 → 可重试 502 + `retry_after`，而不是补一个 `finish_reason: stop`（见 `finish.ts`）。把未知 finishReason 折成 stop 仅用于「确实收到过 finish」的情况。
- 工具名全程原样透传，不做任何重写（`cc-request.ts` 底部注释记录了踩坑历史）。assistant 历史里的 reasoning 必须按 `[reasoning, text, tool-call]` 次序回传，丢弃会被上游拒绝。
- CC 的 `usage.inputTokens` 含缓存命中部分；Anthropic 侧必须用 `anthropicInputTokens()` 减成非缓存部分，否则下游相加会翻倍。
- 上游闪断重试只在「尚未向下游写出任何字节」时进行（`UPSTREAM_RETRY_MAX`）；一旦吐字就不可重试，否则会重复文本。该循环只在 chat 入口实现，改重试策略时别假设 `/v1/messages`、`/v1/responses` 行为一致。
- 零输出也是错误：三条入口都把「零输出 token / 无任何内容」映射成 429 `rate_limit_error`（chat 流式会 abort 上游），不要改成 200 空响应。
- `/v1/responses` 无状态：`previous_response_id` / `store` 一律 400，不静默降级。tool output 里的 data URL 图片必须抽出、排在**全部** tool_result 之后（并行 tool_call 也不能插在中间），并按 `CC_MAX_TOOL_IMAGE_MB`（默认 6，0 关闭）从最新往回保留。绝不能 stringify 成文本 —— 单张 2.76MB 截图 ≈1.92M token，直接撞穿上下文窗口。
- `version.ts` 的 `CC_PROTOCOL_VERSION` 是本代理**已实现**的 wire 版本（1.53.1 对齐）；npm 出现新版本只打 warn，不要跟着自动提升（「自称最新版、说旧方言」比版本号过期更可疑）。
- `getApiKey` 只接受 `user_[A-Za-z0-9_-]+`（`Authorization: Bearer` 或 `x-api-key`）；`sk-...` 等其它形态一律 401。`upstream-client.ts` 只支持 `http://` CONNECT 代理，地址非法时启动即退出，日志里只允许出现 host:port（`redactProxyUrl`）。

**状态与身份**
- 设备指纹由 apiKey 确定性派生（`generateFingerprint`），不是随机值。改成随机或按桶取模会导致设备身份漂移 / 多账号共用指纹，是上游可观测的信号。换身份只能用 `CC_FINGERPRINT_SALT`。
- `DEVICE_PROFILE` 同时供 `config.environment` / `workingDir` / `x-project-slug` / 指纹使用，改一处要保证四处自洽。
- `config.json` 只覆盖 `ProxyConfig` 字段（端口、上游地址、指纹、usage、admin 等），环境变量优先；`loadConfig()` 启动时一次性求值，新字段要同时改 `loadConfig()` 默认值与 `config.json`。**数值上限类**开关是纯环境变量、各自在模块顶层求值：`CC_MAX_BODY_MB`、`CC_STREAM_IDLE_MS` / `CC_NONSTREAM_IDLE_MS`、`CC_MAX_INFLIGHT`、`CC_UPSTREAM_RETRY_MAX` / `CC_UPSTREAM_RETRY_BASE_MS`、`CC_CLIENT_DRAIN_TIMEOUT_MS`、`CC_KEEPALIVE_TIMEOUT_MS`（`server.ts`）、`CC_MAX_TOOL_IMAGE_MB`（`responses/convert.ts`）。`metrics.ts` 的容量与持久化路径同样在模块加载时求值，测试必须用子进程隔离配置（见 `test/metrics-persist.test.ts`）。

**定价口径**
- `pricing.ts` 的费用是**估算值**，非账单扣费。目录端点 `/provider/v1/models?view=client` 的 `pricing` 即**非高峰**价；DeepSeek 5 个模型（`TIME_OF_DAY_MODELS`）在北京时间（UTC+8）工作日 09–12 / 14–18 按 ×2 计费，其余时段与其余模型同价。目录端点**不返回**分时字段，规则写死在模块内，新增分时模型必须同步登记 `TIME_OF_DAY_MODELS`，注意 `deepseek-v4-flash-fast` 与 `deepseek-v4.1-flash-ultrafast` 名字相近但无分时价。
- 时段判定用固定 UTC+8 偏移，不读进程本地时区（Docker 默认 UTC 会让同一请求算出不同费用）。
- token 拆分：`cacheWrite`（按 `cacheWriteCost`，缺失回落 `inputCost`）+ `cacheRead` + 其余按 `inputCost`，三者互斥；`inputTokens` 是含缓存的总数。

**资源**
- 请求体在转发前存在 5~6 份副本（chunks / concat / utf8 字符串 / JSON 对象树 / 重建对象树 / 序列化体），默认 100MB 上限意味着单请求最坏约 550MB。不要下调默认上限（多模态长会话真实存在），并发约束优先用 `CC_MAX_INFLIGHT` 或反代 `limit_conn`。
- 流式响应必须 `await waitDrain(res)`，否则客户端不读时上游流会在内存里无界堆积。
- 反代部署时，反代的 `keepalive_timeout` 必须小于 `CC_KEEPALIVE_TIMEOUT_MS`（默认 65s），否则 POST 请求会吃 EPIPE / 502。

**可观测性**
- usage 统计只记录 `/v1/` 前缀的白名单路径（排除法会被公网扫描流量填满环形缓冲）。handler 负责补 `req.ctx.model` / `stream` / `usageRef`，落库在 `server.ts` 的 finish/close 回调。
- 日志禁止出现完整 apiKey 与代理口令，只允许前 8 位 `keyPrefix`。
- 流式响应一旦发出 200 头，后续失败只体现在 SSE body 里、`statusCode` 仍是 200 —— 这类失败必须由 handler 显式写 `req.ctx.outcome = 'failed'`，否则会被统计成成功。

## Web UI

零依赖静态页（`src/webui/`，原生 JS，无构建）：`/ui` + `/api/admin/usage/{summary,records}`，hash 路由 `#/logs`、`#/keys`、`#/keys/<prefix>`。`adminToken` 非空时页面与统计 API 均要求 `x-admin-token` 或 `Authorization: Bearer`，token 只走请求头不进 URL。

使用日志默认持久化到 `data/usage.ndjson`（`usagePersistFile`，留空 = 仅内存）：每条同步追加一行，行数达 `usageMaxRecords × 2` 时原子压缩，启动回灌最后 `usageMaxRecords` 条。读写失败只降级记 warn，不影响请求路径。

## 开发约定

- 注释与文档用中文，标识符与 wire 字段保持英文。注释密度偏高且常带「为什么 / 对应哪个 issue」的历史背景，改动时保留这类说明而不是删掉。
- 行为变更必须有可复现验证（启动服务 + 实际请求或 mock 上游对比），不能只靠单测。
- 测试：`test/*.test.ts`，Node 内置 `node:test`。`metrics.ts` 的缓冲上限在模块加载时求值，测试必须在 import 前注入 `process.env`（见 `test/metrics.test.ts`）。
- 不要在会被纯函数测试 import 的模块里静态 import `version.ts`：它顶层起了一个 24h `setInterval`（被 ref），`node:test` 进程不会退出；`pricing.ts` 用动态 import 正是为此（见该文件注释）。
- 规范驱动开发产物在 `openspec/`（`project.md` + `changes/`）；commit 格式 `<type>: <description>`。
