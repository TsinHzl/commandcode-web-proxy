# 项目上下文

## 技术栈
- Node.js >= 22.18（原生 TypeScript ESM，零第三方运行时依赖，仅 devDependencies: typescript / @types/node），无构建步骤
- TypeScript 严格模式：`strict` + `erasableSyntaxOnly` + `verbatimModuleSyntax`，相对导入必须带 `.ts` 扩展名；类型检查走 `tsc --noEmit`
- HTTP 服务：`node:http` / `node:https` / `node:tls`；上游代理仅用内置 `fetch` 与自建 CONNECT 隧道
- 多协议入口：OpenAI Chat Completions、Anthropic Messages、OpenAI Responses，统一转换为 CC 上游 `/alpha/generate` 信封协议
- 测试：Node 内置 `node:test`（`npm test` = `node --test test/*.test.ts`）
- 部署：`start.sh` / `stop.sh`（PID 文件 + 端口探活）、Dockerfile（node:24-alpine）、docker-compose

## 架构约定
- 分层：`src/index.ts` → `src/server.ts`（路由 / CORS / 在途上限 / keep-alive / usage 上下文）→ 三个协议 handler → `cc-request.ts`（信封构建 + 上游转发）→ `upstream-client.ts`（传输层）
- OpenAI Chat 请求形态是三种协议的公共中间语言：Anthropic / Responses 先 convert 成 OpenAI 请求，再统一走 `buildCcRequest`
- 协议目录结构：`src/chat/` = handler + translator；`src/anthropic/`、`src/responses/` = convert + handler + stream。上游闪断重试循环仅存在于 `chat/handler.ts`
- 横切模块：`config.ts`（启动时一次性求值）、`logger.ts`、`errors.ts`、`finish.ts`、`http.ts`、`usage.ts`、`state.ts`、`session.ts`、`fingerprint.ts`、`version.ts`、`models.ts`、`pricing.ts`、`metrics.ts`、`webui/`
- 依赖方向单向，无循环依赖；模块级可变状态集中放在 `state.ts` 或模块自身私有作用域
- 配置双通道：`ProxyConfig` 字段走 `config.json` + 环境变量（环境变量优先）；数值上限类开关为纯环境变量、模块顶层求值
- 日志统一走 `log(level, msg, data)`；敏感信息（完整 apiKey、代理口令）禁止入日志，只允许 `keyPrefix` 前 8 位与 `redactProxyUrl()`

## 目录结构
```
src/                       服务端源码（28 个 .ts 模块）
src/chat/                  OpenAI Chat 协议：handler（含上游闪断重试循环）+ translator（CC→SSE）
src/anthropic/             Anthropic Messages 协议：convert + stream + handler
src/responses/             OpenAI Responses 协议：convert + stream + handler
src/webui/                 使用统计 UI（原生 JS + routes.ts，无构建）
test/                      单元测试（node:test）
config.json                运行时配置（端口、上游地址、行为开关）
start.sh / stop.sh         本地与服务器一键启停（PID 文件 + 端口探活）
Dockerfile / docker-compose.yml
openspec/                  规范驱动开发产物
```

## 开发约定
- 语言：注释与文档使用中文；标识符与 wire 字段保持英文
- 无第三方依赖优先：新增能力尽量用 Node 内置模块实现
- 行为变更必须附带可复现验证（启动服务 + 实际请求或 mock 上游对比），不能只靠单测
- 验证顺序：`npm run typecheck` → `npm test` → 起服务打真实请求
- 分支：`feature/<change-name>`；commit 格式 `<type>: <description>`
- 代码风格：错误显式处理不静默吞、系统边界校验外部输入、函数 < 50 行、文件 < 800 行、嵌套 ≤ 4 层

## 关键文件
- `src/cc-request.ts` — CC `/alpha/generate` 九键信封构建、threadId 重排、工具名零重写约束
- `src/server.ts` — 路由、CORS、`CC_MAX_INFLIGHT` 准入、keep-alive 时序、usage 落库回调
- `src/chat/handler.ts` / `src/anthropic/handler.ts` / `src/responses/handler.ts` — 三条入口的读 body、转发、错误映射、流式与非流式组装
- `src/chat/translator.ts` / `src/anthropic/stream.ts` / `src/responses/stream.ts` — CC NDJSON → 目标协议 SSE 的事件翻译与截断判定
- `src/finish.ts` — finishReason 归一化与「未正常完成」判定（502 语义的唯一来源）
- `src/metrics.ts` — 使用日志环形缓冲 + NDJSON 持久化 + 按 key 聚合
- `src/fingerprint.ts` — 设备指纹确定性派生（由 apiKey 派生，禁随机）
- `src/config.ts` — 配置加载与环境变量上限