# 项目上下文

## 技术栈
- Node.js >= 22.18（原生 TypeScript ESM，零第三方运行时依赖），无构建步骤
- HTTP 服务：`node:http` / `node:https` / `node:tls`，Forward 代理仅用内置 `fetch` 与自建 CONNECT 隧道
- 多协议入口：OpenAI Chat Completions、Anthropic Messages、OpenAI Responses，统一转换为 CC 上游 wire 协议
- 部署：`start.sh` / `stop.sh`（Linux/macOS 前台脚本）、Dockerfile（node:24-alpine）、docker-compose

## 架构约定
- 分层：`src/index.ts` → `src/server.ts`（路由/在途上限/keep-alive）→ 三个协议 handler → `cc-request.ts`（信封构建 + 上游转发）→ `upstream-client.ts`（传输层）
- 横切模块：`config.ts`（config.json + 环境变量）、`logger.ts`、`errors.ts`、`finish.ts`、`http.ts`、`usage.ts`、`state.ts`
- 依赖方向单向，无循环依赖；模块级可变状态集中放在 `state.mjs` 或模块自身私有作用域
- 所有枚举值/配置项通过 `config.json` + 环境变量双通道覆盖，环境变量优先
- 日志统一走 `log(level, msg, data)`，敏感信息（完整 apiKey）禁止入日志，只允许 `keyPrefix` 前 8 位

## 目录结构
```
src/                       服务端源码（24 个模块）
src/chat/                  OpenAI Chat 协议：translator（CC→SSE）+ handler
src/anthropic/             Anthropic Messages 协议：convert + stream + handler
src/responses/             OpenAI Responses 协议：convert + stream + handler
config.json                运行时配置（端口、上游地址、行为开关）
start.sh / stop.sh         本地与服务器一键启停（PID 文件 + 端口探活）
Dockerfile / docker-compose.yml
openspec/                  规范驱动开发产物
```

## 开发约定
- 语言：注释与文档使用中文；标识符与 wire 字段保持英文
- 无第三方依赖优先：新增能力尽量用 Node 内置模块实现
- 行为变更必须附带可复现验证（启动服务 + 实际请求或 mock 上游对比）
- 分支：`feature/<change-name>`；commit 格式 `<type>: <description>`，归属信息全局禁用
- 代码风格：错误显式处理不静默吞、系统边界校验外部输入、函数 < 50 行、文件 < 800 行、嵌套 ≤ 4 层
