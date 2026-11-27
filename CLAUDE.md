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
```

无 lint / 无 build；类型检查走 `npm run typecheck`（`tsc --noEmit`）。验证方式 = `npm run typecheck` + `npm test` + 启动服务实际打请求（或把 `CC_API_BASE` 指向 mock 上游）。

## 请求链路

`src/index.ts` → `src/server.ts`（路由 / CORS / 在途上限 / keep-alive / usage 上下文）→ 三个协议 handler → `src/cc-request.ts`（`buildCcRequest` 构建信封 + `forwardToCC` 转发）→ `src/upstream-client.ts`（原生 `fetch`，配置 `upstreamProxy` 时走自建 CONNECT 隧道）。

- `src/chat/`、`src/anthropic/`、`src/responses/` 各自是 `convert`（入站协议 → OpenAI 中间态）、`handler`（读 body / 建 CC 请求 / 重试 / 错误映射）、`stream|translator`（CC NDJSON → 目标协议 SSE）。新增协议入口按这个三件套复制，并在 `server.ts` 注册路由。
- OpenAI 请求形态是三种协议的公共中间语言：Anthropic / Responses 都先 convert 成 OpenAI 请求再统一走 `buildCcRequest`。改 CC 信封行为只需改 `cc-request.ts`。
- 横切模块：`config.ts`（启动时一次性求值）、`errors.ts`（CC 状态码 / 事件错误映射）、`finish.ts`（finishReason 归一化与截断判定）、`http.ts`（读 body / 背压 / idle watchdog）、`usage.ts`（token 口径）、`session.ts` + `fingerprint.ts`（设备指纹与 lifecycle 预请求）、`metrics.ts` + `webui/`。

## 必须知道的行为约束

**协议层**
- CC 上游永远返回 NDJSON 流。下游要非流式时也是在 handler 内缓冲整条流后组装 JSON，不存在「让上游走非流式」的路径。
- 绝不能把截断谎报成完整回答：没有 finish 事件 / provider 报连接失败 → 可重试 502 + `retry_after`，而不是补一个 `finish_reason: stop`（见 `finish.ts`）。把未知 finishReason 折成 stop 仅用于「确实收到过 finish」的情况。
- 工具名全程原样透传，不做任何重写（`cc-request.ts` 底部注释记录了踩坑历史）。assistant 历史里的 reasoning 必须按 `[reasoning, text, tool-call]` 次序回传，丢弃会被上游拒绝。
- CC 的 `usage.inputTokens` 含缓存命中部分；Anthropic 侧必须用 `anthropicInputTokens()` 减成非缓存部分，否则下游相加会翻倍。
- 上游闪断重试只在「尚未向下游写出任何字节」时进行（`UPSTREAM_RETRY_MAX`）；一旦吐字就不可重试，否则会重复文本。

**状态与身份**
- 设备指纹由 apiKey 确定性派生（`generateFingerprint`），不是随机值。改成随机或按桶取模会导致设备身份漂移 / 多账号共用指纹，是上游可观测的信号。换身份只能用 `CC_FINGERPRINT_SALT`。
- `DEVICE_PROFILE` 同时供 `config.environment` / `workingDir` / `x-project-slug` / 指纹使用，改一处要保证四处自洽。
- `config.json` + 环境变量双通道、环境变量优先，且 `config.ts` 在进程启动时一次性求值 —— 新配置项必须同时加进 `loadConfig()` 默认值、`config.json`、环境变量覆写三处。`metrics.ts` 的容量与持久化路径同样在模块加载时求值，测试必须用子进程隔离配置（见 `test/metrics-persist.test.ts`）。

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
- 规范驱动开发产物在 `openspec/`（`project.md` + `changes/`）；commit 格式 `<type>: <description>`。
