/**
 * HTTP 服务器：路由、在途上限、keep-alive 时序与启动日志。
 */
import http from 'node:http';
import { CFG, MAX_BODY_SIZE, MAX_INFLIGHT, CLIENT_DRAIN_TIMEOUT_MS, STREAM_IDLE_TIMEOUT_MS, NONSTREAM_IDLE_TIMEOUT_MS, UPSTREAM_RETRY_MAX, UPSTREAM_RETRY_BASE_MS } from './config.ts';
import { log } from './logger.ts';
import { sendJSON, getApiKey } from './http.ts';
import { isRetryableUpstreamError } from './errors.ts';
import { UPSTREAM_PROXY, redactProxyUrl } from './upstream-client.ts';
import { MODELS, fetchModels } from './models.ts';
import { nowUnix } from './util.ts';
import { recordUsage, maskApiKey, getMaxRecords, getPersistStatus, recalcCosts } from './metrics.ts';
import {
  estimateCostUsd, ensureCatalog, getLoadedCatalog, costFromCatalog, COST_MODEL_VERSION,
} from './pricing.ts';
import { handleWebUiRoute } from './webui/routes.ts';
import { handleChatCompletions } from './chat/handler.ts';
import { handleMessages } from './anthropic/handler.ts';
import { handleResponses } from './responses/handler.ts';
import type { ProxyRequest, RequestContext, UsageOutcome, UsageRef } from './types.ts';

async function handleModels(req: ProxyRequest, res: http.ServerResponse): Promise<void> {
  const apiKey = getApiKey(req.headers);
  const models = await fetchModels(apiKey);
  const now = nowUnix();
  sendJSON(res, 200, {
    object: 'list',
    data: models.map(m => ({
      id: m.id,
      object: 'model',
      created: now,
      owned_by: 'command-code',
    })),
  });
}

function handleHealth(_req: ProxyRequest, res: http.ServerResponse): void {
  res.writeHead(200, { 'Content-Type': 'text/plain' });
  res.end('OK');
}

// 白名单法：只记录真实业务端点。排除法会让公网扫描流量（/wp-admin、/.env、/favicon.ico 等）
// 迅速填满环形缓冲并淘汰真实记录，同时把扫描器 IP/UA 写进统计。
// /health、/ui*、/api/admin/* 自然不在白名单内，也避免 UI 轮询自我污染。
const RECORDED_PREFIXES = ['/v1/'];
function shouldRecordUsage(pathname: string): boolean {
  return RECORDED_PREFIXES.some((p) => pathname.startsWith(p));
}

function clientIpOf(req: http.IncomingMessage): string {
  const xff = req.headers['x-forwarded-for'];
  if (typeof xff === 'string' && xff) return xff.split(',')[0].trim();
  return req.socket?.remoteAddress || '';
}

/**
 * 在请求开始时建立统计上下文，响应结束（finish 或 close）时落一条记录。
 * handlers 只需补充 model / stream / usageRef（见任务 4）。
 */
function attachUsageContext(req: ProxyRequest, res: http.ServerResponse, pathname: string): void {
  const apiKey = getApiKey(req.headers);
  const ctx: RequestContext = {
    startedAt: Date.now(),
    method: req.method || 'GET',
    endpoint: pathname,
    apiKeyPrefix: maskApiKey(apiKey),
    apiKey,            // 仅内存：用于按需拉取目录定价，绝不写入记录或日志
    model: '',
    stream: false,
    effort: '',        // 本次实际下发上游的 reasoning_effort；空 = 未指定（上游默认）
    usageRef: null,
    outcome: 'ok',
    error: '',
  };
  req.ctx = ctx;
  if (!shouldRecordUsage(pathname)) return;

  // 预热定价目录：costUsd 在 finalize（finish/close）时才计算，那时再拉已经太晚 ——
  // 服务重启后的首个请求会因 catalog 尚未加载被记成 costUsd: null（UI 显示 "-"）。
  // 上游一次生成通常耗时数百毫秒以上，在请求开始时预热即可让目录就绪；
  // ensureCatalog 自带 in-flight 去重与 60s 失败退避，高频请求不会打爆目录端点。
  if (apiKey) void ensureCatalog(apiKey);

  let recorded = false;
  const finalize = (event: 'finish' | 'close') => {
    if (recorded) return;
    recorded = true;
    const aborted = event === 'close' && !res.writableEnded;
    // 流式响应一旦发出 200 头，后续上游失败只体现在 SSE body 里，statusCode 仍是 200；
    // 这类失败由 handler 显式写入 ctx.outcome（见各 handler 的 failed 分支），否则会被统计成成功。
    const outcome: UsageOutcome = aborted ? 'client_aborted'
      : (ctx.outcome === 'failed' || res.statusCode >= 400 ? 'failed' : 'ok');
    const u: UsageRef = ctx.usageRef || {};
    recordUsage({
      key: ctx.apiKeyPrefix,
      method: ctx.method,
      endpoint: ctx.endpoint,
      model: ctx.model,
      stream: ctx.stream,
      effort: ctx.effort,
      status: res.statusCode,
      outcome,
      inputTokens: u.inputTokens,
      outputTokens: u.outputTokens,
      cachedTokens: u.cachedInputTokens,
      costUsd: estimateCostUsd(ctx.model, u, ctx.apiKey),
    costVersion: COST_MODEL_VERSION,
      durationMs: Date.now() - ctx.startedAt,
      clientIp: clientIpOf(req),
      userAgent: req.headers['user-agent'],
      error: ctx.error,
    });
  };
  // finish 与 close 谁先到谁落库，幂等；close 且未写完 = 客户端中断
  res.once('finish', () => finalize('finish'));
  res.once('close', () => finalize('close'));
}

let inflightCount = 0;   // 当前在途请求数（不含 /health）

const server = http.createServer(async (req: ProxyRequest, res: http.ServerResponse) => {
  // CORS
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', '*');
  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  const host = req.headers.host || 'localhost';
  const url = new URL(req.url || '/', `http://${host}`);

  attachUsageContext(req, res, url.pathname);

  // 在途上限准入。/health 与 / 例外：探活与编排器不该因业务繁忙而收 503。
  const isLiveness = url.pathname === '/health' || url.pathname === '/';
  if (!isLiveness && MAX_INFLIGHT > 0) {
    if (inflightCount >= MAX_INFLIGHT) {
      log('warn', 'In-flight limit reached, rejecting request', {
        maxInflight: MAX_INFLIGHT, inflight: inflightCount, path: url.pathname,
      });
      sendJSON(res, 503, {
        error: { message: `Too many concurrent requests (limit ${MAX_INFLIGHT}), retry shortly`, type: 'server_busy' },
        retry_after: 5,
      });
      return;
    }
    inflightCount++;
    // 释放时机：响应写完（finish）或连接终止（close）—— 取先到者，且幂等，
    // 保证任何退出路径（成功/出错/客户端断连/超时）都不会泄漏槽位。
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      if (inflightCount > 0) inflightCount--;
    };
    res.once('finish', release);
    res.once('close', release);
  }

  try {
    // Web UI 与统计 API（/ui、/api/admin/usage/*）
    if (await handleWebUiRoute(req, res, url)) return;
    if (url.pathname === '/v1/chat/completions' && req.method === 'POST') {
      await handleChatCompletions(req, res);
    } else if (url.pathname === '/v1/messages' && req.method === 'POST') {
      await handleMessages(req, res);
    } else if (url.pathname === '/v1/responses' && req.method === 'POST') {
      await handleResponses(req, res);
    } else if (url.pathname === '/v1/models' && req.method === 'GET') {
      await handleModels(req, res);
    } else if (url.pathname === '/health' || url.pathname === '/') {
      handleHealth(req, res);
    } else {
      sendJSON(res, 404, { error: { message: 'Not found', type: 'not_found' } });
    }
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    sendJSON(res, 500, { error: { message, type: 'internal_error' } });
  }
});

// 全局兜底：abort 触发的异步 rejection 不会让进程崩溃
process.on('unhandledRejection', (reason: unknown) => {
  const err = reason as { name?: string; code?: string; message?: string; stack?: string } | null | undefined;
  if (err?.name === 'AbortError' || err?.code === 'ABORT_ERR') {
    // 客户端断连触发的 abort — 预期行为，静默处理
    log('info', 'Aborted request cleaned up');
  } else if (isRetryableUpstreamError(reason)) {
    // 上游传输层闪断造成的异步 rejection（如 socket terminated），已被重试机制或上层吸收
    log('info', 'Upstream socket terminated asynchronously (handled)');
  } else {
    log('error', 'Unhandled rejection', { message: err?.message || String(reason), stack: err?.stack?.split('\n')[0] });
  }
});

// ── keep-alive 时序（放在反向代理后面时是必调项） ──────────────
// 反代（nginx/OpenResty）的 upstream keepalive_timeout 必须**小于**这里的值，
// 否则反代会复用一条后端已经关掉的连接：它把请求体写过去，后端早已 FIN，
// 写这一侧就是 EPIPE —— nginx 侧表现为
//   sendfile() failed (32: Broken pipe) while sending request to upstream
// 而这条请求是 POST（非幂等），nginx 默认不会重试 → 客户端直接吃 502。
//
// Node 默认 keepAliveTimeout=5s。反代若用常见的 4s，余量只有 1 秒；一旦反代的
// 空闲判定基准与后端差一点（大响应体读完的时刻 vs 后端写完的时刻），就会踩上。
// 这里显式抬到 65s，让「谁先关」不再取决于一两秒的抖动 —— 与 Node 官方在
// 反向代理后部署的建议一致（keepAliveTimeout > 前端 idle timeout）。
// 反代侧仍建议设 keepalive_timeout 60s 以内。
const KEEPALIVE_TIMEOUT_MS = (() => {
  const ms = Number.parseInt(process.env.CC_KEEPALIVE_TIMEOUT_MS ?? '', 10);
  return Number.isFinite(ms) && ms > 0 ? ms : 65000;
})();
server.keepAliveTimeout = KEEPALIVE_TIMEOUT_MS;
server.headersTimeout = KEEPALIVE_TIMEOUT_MS + 1000;   // Node 要求 headersTimeout > keepAliveTimeout

/**
 * 启动期重算历史费用。
 *
 * 计费规则变更后（COST_MODEL_VERSION +1），磁盘上的旧记录带着旧公式算出的金额。
 * 那些值非 null，展示时的回填逻辑不会纠正 —— 只能在这里主动重算并写回。
 * 目录拉取失败（离线 / 上游故障）时跳过：保留旧值好过把全部金额清成 null。
 * 不阻塞 listen：目录拉取是背景任务，首个请求到达时 handler 自己也会预热。
 */
function recalcHistoricalCosts(): void {
  ensureCatalog(null).then(() => {
    const index = getLoadedCatalog();
    if (!index) {
      log('warn', 'Cost recalculation skipped: pricing catalog unavailable');
      return;
    }
    const changed = recalcCosts(COST_MODEL_VERSION, (rec) => (
      rec.model
        ? costFromCatalog(index, rec.model, {
            inputTokens: rec.inputTokens,
            cachedInputTokens: rec.cachedTokens,
            outputTokens: rec.outputTokens,
          }, new Date(rec.ts))
        : null
    ));
    if (changed > 0) {
      log('info', 'Historical costs recalculated', {
        records: changed, version: COST_MODEL_VERSION,
      });
    }
  });
}
recalcHistoricalCosts();

server.listen(CFG.port, CFG.host, () => {
  log('info', 'CC Proxy started', {
    url: `http://${CFG.host}:${CFG.port}`,
    api: CFG.apiBase,
    models: MODELS.length,
    session: 'content-derived x-session-id',
    zdr: CFG.zdr ? 'enabled (x-cmd-zdr: 1 on generation/init requests)' : 'off (CMD_ZDR=1 or per-request x-cmd-zdr: 1 to enable)',
    emptySystemPlaceholder: CFG.emptySystemPlaceholder ? 'on (space placeholder for requests without system prompt, issue #17)' : 'off',
    logFile: CFG.logFile || '(console only)',
    clientDrainTimeout: CLIENT_DRAIN_TIMEOUT_MS > 0 ? `${CLIENT_DRAIN_TIMEOUT_MS}ms` : 'disabled',
    keepAliveTimeout: `${KEEPALIVE_TIMEOUT_MS}ms (反代侧 keepalive_timeout 必须小于它)`,
    idleTimeouts: `stream ${STREAM_IDLE_TIMEOUT_MS}ms / nonstream ${NONSTREAM_IDLE_TIMEOUT_MS}ms`,
    maxInflight: MAX_INFLIGHT > 0 ? `${MAX_INFLIGHT} (global, /health exempt)` : 'unlimited (CC_MAX_INFLIGHT=0)',
    upstreamProxy: redactProxyUrl(UPSTREAM_PROXY),
    upstreamRetry: UPSTREAM_RETRY_MAX > 0
      ? `${UPSTREAM_RETRY_MAX} retries, base ${UPSTREAM_RETRY_BASE_MS}ms (only before first byte)`
      : 'disabled (CC_UPSTREAM_RETRY_MAX=0)',
    fingerprint: `derived from API key (salt: ${CFG.fingerprintSalt ? 'set' : 'unset'})`,
  });
  if (CLIENT_DRAIN_TIMEOUT_MS > 0) {
    log('info', 'Client drain timeout enabled', { timeoutMs: CLIENT_DRAIN_TIMEOUT_MS });
  }
  // 内存提示：body 上限隐含的最坏内存 = 上限 × 实测放大系数（见 MAX_BODY_SIZE 注释 / issue #20）
  const bodyCapMB = Math.round(MAX_BODY_SIZE / 1048576);
  const worstCaseMB = Math.round(bodyCapMB * 5.5);
  if (worstCaseMB >= 500) {
    log('warn', 'Request body limit implies high per-request worst-case memory', {
      maxBodyMB: bodyCapMB,
      worstCaseRSSPerRequestMB: worstCaseMB,
      hint: 'lower CC_MAX_BODY_MB, set CC_MAX_INFLIGHT, and/or cap in-flight requests at the reverse proxy (see README)',
    });
  }
  if (!CFG.apiKey) {
    log('info', 'No API key in config. API key must be sent in Authorization: Bearer <key> header per request.');
  }
  log('info', 'Usage UI available', {
    url: `http://${CFG.host === '0.0.0.0' ? '127.0.0.1' : CFG.host}:${CFG.port}/ui`,
    adminAuth: CFG.adminToken ? 'enabled (x-admin-token / Authorization: Bearer)' : 'disabled (adminToken empty)',
    maxRecords: getMaxRecords(),
    estMemoryMB: +((getMaxRecords() * 300) / 1048576).toFixed(2),
    persist: (() => {
      const p = getPersistStatus();
      return p.state === 'active' ? p.file : `${p.state}${p.file ? ` (${p.file})` : ''}`;
    })(),
  });
});
