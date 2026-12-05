/**
 * Web UI 与统计 API 路由。
 * UI 是零依赖静态资源；统计接口只读，偏好设置单独持久化。
 */
import { readFile } from 'node:fs/promises';
import crypto from 'node:crypto';
import type http from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CFG } from '../config.ts';
import { sendJSON } from '../http.ts';
import {
  queryRecords, summarizeByKey, summarizeByMonth, listAvailableMonths,
  getMaxRecords, getRecordCount, getPersistStatus,
} from '../metrics.ts';
import { costFromCatalog, getLoadedCatalog } from '../pricing.ts';
import type { CostResolver } from '../metrics.ts';
import { handleUiSettings } from './settings.ts';
import { recordsToCsv, sendCsv } from './export.ts';

/**
 * 构造费用解析器：优先用落库时的 costUsd，为 null 时按**记录自身时刻**用当前目录重算。
 * 分时判定必须用请求时刻而非当前时刻，否则周六的历史记录会被按工作日高峰重算。
 * 目录尚未加载时返回 undefined，聚合退化为只统计已有 costUsd 的记录。
 *
 * 注：cacheWrite token 未持久化，回填时按 0 处理，带 cacheWriteCost 的模型会略低估；
 * DS 系列没有该字段，回填值与落库时一致。
 */
function makeCostResolver(): CostResolver | undefined {
  const index = getLoadedCatalog();
  if (!index) return undefined;
  return (r) => {
    if (r.costUsd != null) return r.costUsd;
    if (!r.model) return null;
    return costFromCatalog(index, r.model, {
      inputTokens: r.inputTokens,
      cachedInputTokens: r.cachedTokens,
      outputTokens: r.outputTokens,
    }, new Date(r.ts));
  };
}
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

  if (pathname === '/api/admin/ui/settings') {
    if (!isAuthorized(req)) { unauthorized(res); return true; }
    await handleUiSettings(req, res);
    return true;
  }

  if (pathname === '/api/admin/usage/summary') {
    if (!isAuthorized(req)) { unauthorized(res); return true; }
    const filters = parseFilters(url);
    sendJSON(res, 200, {
      ...summarizeByKey({ since: filters.since, costOf: makeCostResolver() }),
      adminAuthEnabled: Boolean(CFG.adminToken),
      persist: getPersistStatus(),
    });
    return true;
  }

  if (pathname === '/api/admin/usage/months') {
    if (!isAuthorized(req)) { unauthorized(res); return true; }
    // 月份列表与记录数取自同一份环形缓冲；近 12 个月之外的记录不提供查询入口
    sendJSON(res, 200, {
      months: listAvailableMonths(),
      recordCount: getRecordCount(),
      maxRecords: getMaxRecords(),
      persist: getPersistStatus(),
    });
    return true;
  }

  if (pathname === '/api/admin/usage/monthly') {
    if (!isAuthorized(req)) { unauthorized(res); return true; }
    const month = url.searchParams.get('month') || '';
    const summary = summarizeByMonth(month, { costOf: makeCostResolver() });
    if (!summary) {
      // 月份非法 / 超出近一年窗口：明确报错而不是静默回退到当前月，
      // 否则用户选了一个看不到数据的月份会以为「这个月真的没请求」。
      sendJSON(res, 400, {
        error: {
          message: `month must be YYYY-MM within the last 12 months (got "${month}")`,
          type: 'invalid_request_error',
        },
        months: listAvailableMonths(),
      });
      return true;
    }
    sendJSON(res, 200, {
      ...summary,
      adminAuthEnabled: Boolean(CFG.adminToken),
      persist: getPersistStatus(),
    });
    return true;
  }

  if (pathname === '/api/admin/usage/records') {
    if (!isAuthorized(req)) { unauthorized(res); return true; }
    // 回填与聚合统一走 resolver：costUsd 为 null 的历史行按记录时刻重算；
    // summary 覆盖全部匹配项而非当前页，翻页时合计不会跳变。
    sendJSON(res, 200, {
      ...queryRecords(parseFilters(url), makeCostResolver()),
      maxRecords: getMaxRecords(),
      recordCount: getRecordCount(),
      persist: getPersistStatus(),
    });
    return true;
  }

  if (pathname === '/api/admin/usage/export') {
    if (!isAuthorized(req)) { unauthorized(res); return true; }
    // 不分页：parseFilters 解析出的 limit / offset 不会被 matches 读取，导出覆盖筛选范围内的全部留存记录
    sendCsv(res, recordsToCsv(parseFilters(url), makeCostResolver()));
    return true;
  }

  return false;
}
