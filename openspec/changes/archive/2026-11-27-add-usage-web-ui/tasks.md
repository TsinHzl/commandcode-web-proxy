# 任务清单：add-usage-web-ui

## 状态：ARCHIVED

## 任务
- [x] 1. 新增 `src/metrics.mjs`：环形缓冲记录存储（上限可配）、`recordUsage()`、`queryRecords()`、`summarizeByKey()`；验证：`node -e` 导入模块插入 3 条记录后查询与聚合结果正确，超过上限时最旧记录被丢弃
- [x] 2. 扩展 `src/config.mjs` 与 `config.json`：新增 `adminToken`、`usageMaxRecords`（环境变量 `CC_ADMIN_TOKEN`、`CC_USAGE_MAX_RECORDS` 覆盖）；验证：设置环境变量后 `node -e "import('./src/config.mjs').then(m=>console.log(m.CFG))"` 输出对应值
- [x] 3. `src/server.mjs` 增加请求级上下文（startedAt / endpoint / apiKey 前缀 / IP / UA）并在 `finish`/`close` 时落记录（成功 / failed / client_aborted，含状态码与耗时）；验证：启动服务发一次 `/v1/models` 与一次 404，`/api/admin/usage/records`（任务 6 完成后）或模块级自测可见两条记录且 outcome 正确
- [x] 4. 三个 handler 挂载统计字段：`chat/handler.mjs`、`anthropic/handler.mjs`、`responses/handler.mjs` 写入 `model`、`stream`，并在流式/非流式出口绑定 usage 载体到 `req.ctx.usageRef`；验证：mock 上游各跑流式与非流式一次，记录中 input/output/cached token 与响应体 usage 一致
- [x] 5. 新增 `src/webui/routes.mjs`：鉴权中间逻辑 + `/api/admin/usage/summary`、`/api/admin/usage/records`、`/ui`、`/ui/app.js`、`/ui/styles.css` 路由处理；验证：未配置 token 时直接 200；配置 token 后无 token 返回 401、带头或 `?token=` 返回 200
- [x] 6. 新增静态资源 `src/webui/index.html`、`src/webui/app.js`、`src/webui/styles.css`：使用日志页（过滤 + 自动刷新 + 分页）、API Key 统计页（汇总表）、行点击跳转 `#/keys/<prefix>` 钻取；验证：浏览器打开 `/ui` 两页可切换，统计页点击某 key 后日志页过滤条件与列表正确
- [x] 7. `src/server.mjs` 注册 UI/统计路由并输出启动提示（UI 地址、是否启用 adminToken）；验证：启动日志出现 UI 地址，`/health` 与 `/v1/*` 行为不变
- [x] 8. 端到端验证：mock 上游下依次请求 chat / messages / responses 的流式与非流式各一次，并制造一次 401 与一次客户端中断；核对 `/api/admin/usage/summary` 与 `/api/admin/usage/records` 的计数、token、outcome、耗时字段

## 验收标准
- [ ] 访问 `http://<host>:<port>/ui` 可看到使用日志页面，列出最近请求的时间、key、端点、模型、状态、token、耗时
- [ ] API Key 统计页按 key 聚合展示请求数、成功率、input/output/cached token、平均耗时、最后活跃时间
- [ ] 在统计页点击任一 key 后，自动进入该 key 的使用日志视图，且可清除过滤返回全量
- [ ] 配置 `adminToken` 后，未携带 token 访问 UI 与统计 API 返回 401；携带后正常
- [ ] 现有 `/health`、`/v1/models`、`/v1/chat/completions`、`/v1/messages`、`/v1/responses` 的响应与变更前一致
- [ ] 记录数达到 `usageMaxRecords` 后最旧记录被淘汰，进程内存不随请求数无界增长
