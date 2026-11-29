/**
 * Web UI 与统计 API 路由。
 * UI 是零依赖静态资源；数据接口只读，不做任何写操作。
 */
import { readFile } from 'node:fs/promises';
import crypto from 'node:crypto';
import type http from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CFG } from '../config.ts';
import { sendJSON } from '../http.ts';
import { queryRecords, summarizeByKey, getMaxRecords, getRecordCount, getPersistStatus } from '../metrics.ts';
import { costFromCatalog, getLoadedCatalog } from '../pricing.ts';
import type { UsageFilters } from '../metrics.ts';
import type { ProxyRequest } from '../types.ts';

const WEBUI_DIR = dirname(fileURLToPath(import.meta.url));
const STATIC_FILES: Record<string, readonly [string, string]> = {
  '/ui': ['index.html', 'text/html; charset=utf-8'],
  '/ui/': ['index.html', 'text/html; charset=utf-8'],
  '/ui/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/ui/styles.css': ['styles.css', 'text/css; charset=utf-8'],
};

function safeEqual(a: string, b: string): boolean {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

function providedToken(req: http.IncomingMessage): string {
  const header = req.headers['x-admin-token'];
  if (typeof header === 'string' && header) return header;
  const auth = req.headers['authorization'];
  if (typeof auth === 'string' && auth.startsWith('Bearer ')) return auth.slice(7);
  // 凭证只走请求头：出现在 URL 里会落进浏览器历史、反向代理 access log 与 Referer
  return '';
}

/** adminToken 留空时放行（与现有代理无本地鉴权一致）。 */
function isAuthorized(req: http.IncomingMessage): boolean {
  if (!CFG.adminToken) return true;
  return safeEqual(providedToken(req), CFG.adminToken);
}

async function serveStatic(res: http.ServerResponse, [file, type]: readonly [string, string]): Promise<void> {
  try {
    const body = await readFile(join(WEBUI_DIR, file));
    res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-cache' });
    res.end(body);
  } catch {
    sendJSON(res, 404, { error: { message: 'Not found', type: 'not_found' } });
  }
}

function parseFilters(url: URL): UsageFilters {
  const q = url.searchParams;
  const filters: UsageFilters = {};
  const key = q.get('key');
  if (key) filters.key = key;
  const outcome = q.get('outcome');
  if (outcome) filters.outcome = outcome;
  const model = q.get('model');
  if (model) filters.model = model;
  const endpoint = q.get('endpoint');
  if (endpoint) filters.endpoint = endpoint;
  const since = q.get('since');
  if (since) filters.since = since;
  const status = q.get('status');
  if (status) filters.status = Number.parseInt(status, 10);
  const limit = q.get('limit');
  if (limit) filters.limit = limit;
  const offset = q.get('offset');
  if (offset) filters.offset = offset;
  return filters;
}

function unauthorized(res: http.ServerResponse): void {
  sendJSON(res, 401, {
    error: {
      message: 'admin token required: pass x-admin-token header or Authorization: Bearer <token>',
      type: 'authentication_error',
    },
  });
}

/**
 * 尝试处理 Web UI / 统计 API 路由。
 * @returns 是否已处理（true 时调用方不得再写响应）
 */
export async function handleWebUiRoute(req: ProxyRequest, res: http.ServerResponse, url: URL): Promise<boolean> {
  const { pathname } = url;

  const staticEntry = STATIC_FILES[pathname];
  if (staticEntry) {
    // 静态资源本身不含数据；但页面入口需要 token，避免把可操作的 UI 直接暴露出去
    if (pathname === '/ui' || pathname === '/ui/') {
      if (!isAuthorized(req)) { unauthorized(res); return true; }
    }
    if (req.method !== 'GET') {
      sendJSON(res, 405, { error: { message: 'Method not allowed', type: 'invalid_request_error' } });
      return true;
    }
    await serveStatic(res, staticEntry);
    return true;
  }

  if (pathname === '/api/admin/usage/summary') {
    if (!isAuthorized(req)) { unauthorized(res); return true; }
    const filters = parseFilters(url);
    sendJSON(res, 200, {
      ...summarizeByKey({ since: filters.since }),
      adminAuthEnabled: Boolean(CFG.adminToken),
      persist: getPersistStatus(),
    });
    return true;
  }

  if (pathname === '/api/admin/usage/records') {
    if (!isAuthorized(req)) { unauthorized(res); return true; }
    const result = queryRecords(parseFilters(url));
    const index = getLoadedCatalog();
    // 回填 costUsd 为 null 的历史行。两类来源：① 服务重启后的首个请求，目录尚未加载
    // 就落库了；② 当时模型不在目录。目录现已加载时按**记录自身的 ts** 重算 ——
    // 必须用请求时刻而非当前时刻，否则历史记录会被按当下的高峰/非高峰重算。
    // 注：cacheWrite token 未持久化，回填时按 0 处理，对带 cacheWriteCost 的模型偏低；
    // DS 系列没有 cacheWriteCost，回填值与落库时一致。
    const records = index
      ? result.records.map((r) => (r.costUsd == null && r.model
        ? {
            ...r,
            costUsd: costFromCatalog(index, r.model, {
              inputTokens: r.inputTokens,
              cachedInputTokens: r.cachedTokens,
              outputTokens: r.outputTokens,
            }, new Date(r.ts)),
          }
        : r))
      : result.records;
    sendJSON(res, 200, {
      ...result,
      records,
      maxRecords: getMaxRecords(),
      recordCount: getRecordCount(),
      persist: getPersistStatus(),
    });
    return true;
  }

  return false;
}
