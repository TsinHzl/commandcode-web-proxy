# 变更提案：add-usage-web-ui

## 背景
当前代理是纯转发层，没有任何可观测性：运营者无法知道「谁在用、用了多少 token、哪些请求失败」。参考仓库 `kiro2cc-proxy` 提供了成熟的使用日志 + API Key 用量统计能力（`UsageRecord` / `UsageSummary` + `/api/admin/api-keys/usage`、`/api/admin/api-keys/{id}/usage/records`、`/api/admin/usage/records`），但其前端为 React + Vite 构建链。本变更借鉴其数据模型与页面结构，以零依赖方式在本仓库实现同样的可观测能力。

## 目标范围

**在范围内：**
- 请求级用量采集：每个请求记录时间、API Key（脱敏前缀）、端点、模型、是否流式、HTTP 状态、结果（成功 / 失败 / 客户端中断）、输入 / 输出 / 缓存命中 token、耗时、客户端 IP、User-Agent（截断）
- 内存环形缓冲存储（默认 5000 条，可配置），重启清空
- Web UI 两个页面：
  1. **使用日志页**：明细表格 + 过滤（API Key、状态、模型、时间范围）+ 自动刷新 + 分页加载
  2. **API Key 统计页**：按 key 聚合的请求数、成功率、input/output/cached token、平均耗时、最后活跃时间、按模型分组
- 点击统计页某个 API Key → 跳转到使用日志页并自动按该 key 过滤（hash 路由 `#/keys/<keyPrefix>`）
- 统计 API：`GET /api/admin/usage/summary`、`GET /api/admin/usage/records`
- 静态资源：`GET /ui`、`/ui/app.js`、`/ui/styles.css`
- 可选访问控制：`adminToken`（config.json / `CC_ADMIN_TOKEN`），留空不鉴权

**不在范围内：**
- 费用 / credits 估算（本项目无模型定价表）
- 数据持久化与回灌（重启后历史清空，属已知限制）
- 多实例聚合、实时 WebSocket 推送、导出 CSV
- API Key 的新增 / 编辑 / 删除（本代理的 key 由客户端逐请求携带，没有本地 key 库）
- 请求 / 响应报文内容留存（只记录元数据与 token 统计）

## 技术方案

**采集（instrumentation）**
- `src/server.mjs` 在路由前创建请求上下文 `req.ctx = { startedAt, method, path, endpoint, apiKeyPrefix, model, stream, usageRef, outcome, error }`
- 三个 handler 仅补充 `model` / `stream`，并把自身已存在的 usage 载体挂到 `req.ctx.usageRef`（chat 为 translator、messages 为 ctx、responses 为 translator，三者已有 `inputTokens/outputTokens/cachedInputTokens`）
- 在 `res` 的 `finish` / `close` 上统一落一条记录：状态码取 `res.statusCode`，`close` 且未 `writableEnded` 记为 `client_aborted`，异常路径记为 `failed`（带脱敏后的 message）
- 客户端 IP：优先 `x-forwarded-for` 首段，回退 `req.socket.remoteAddress`

**存储（`src/metrics.mjs`）**
- 环形缓冲数组 `records`（超过 `usageMaxRecords` 时丢最旧）；单调递增 `id`
- 记录字段：`id, ts, key, endpoint, model, stream, status, outcome, inputTokens, outputTokens, cachedTokens, durationMs, clientIp, userAgent, error`
- 聚合函数：按 key 汇总（请求数、成功/失败数、token 合计、平均耗时、lastSeen、byModel）
- 查询函数：按 key / 状态 / 模型 / 时间范围过滤，返回 `{ total, records }`，支持 `limit` / `offset`

**HTTP 路由（`src/webui/routes.mjs`）**
- `GET /ui`（及 `/ui/`）→ `index.html`
- `GET /ui/app.js`、`GET /ui/styles.css` → 静态资源（`Content-Type` 正确，`Cache-Control: no-cache`）
- `GET /api/admin/usage/summary?since=` → `{ keys: [...], totals: {...} }`
- `GET /api/admin/usage/records?key=&status=&model=&since=&limit=&offset=` → `{ total, records }`
- 鉴权：配置了 `adminToken` 时，数据 API 与 UI 页面均要求 `x-admin-token` 头或 `?token=` 查询参数；不匹配返回 401。token 留空则放行（与现有代理无本地鉴权一致）。`?token=` 仅为浏览器首次打开 UI 的便捷入口，前端拿到后转存 `sessionStorage` 并改用请求头携带，避免每次请求把 token 留在 URL 里

**前端（`src/webui/`）**
- 单页应用：`index.html` + `app.js` + `styles.css` 三个原生静态文件，无构建步骤；hash 路由 `#/logs`、`#/keys`、`#/keys/<prefix>`
- 统计页行点击写入 hash 跳转；日志页读取 hash 初始化过滤条件
- 自动刷新（5s，可关闭），API 调用失败显示错误条

**配置**
- `config.json` 新增 `adminToken`（默认 `""`）、`usageMaxRecords`（默认 `5000`）
- 环境变量：`CC_ADMIN_TOKEN`、`CC_USAGE_MAX_RECORDS` 覆盖

## 预期影响
- 业务请求路径新增：请求开始建一个对象、handler 内 2~3 行赋值、响应结束时一次对象写入（O(1)，无 IO）
- 内存：成本 ≈ 记录数 × ~300B，默认 5000 条约 1.5MB
- 兼容性：不改动现有响应体、头部与错误语义；新增路由与现有 `/v1/*`、`/health` 互不影响
- 启动参数、Dockerfile、启动脚本无需变更（UI 复用同一端口）

## 风险
| 风险 | 应对 |
|---|---|
| `adminToken` 为空时统计接口公开 | 保持与现有代理一致（无本地鉴权，靠网络层/反代保护）；启动日志明确提示当前 UI 是否启用鉴权 |
| 高 QPS 下记录分配带来 GC 压力 | 记录为扁平小对象，只在响应结束时写一次；上限可调小 |
| 流式请求中途被客户端断开时 token 统计不完整 | 记录标记 `client_aborted`，token 取当时已累计值，UI 中区分展示 |
| `usageMaxRecords` 配置过大导致内存膨胀 | 启动日志输出当前上限与估算内存；配置上限 100 万条 |
| UI 与代理同端口暴露 | 静态资源不敏感；数据 API 由 `adminToken` 保护；不提供任何写操作 |
