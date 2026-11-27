/**
 * Web UI 与统计 API 路由。
 * UI 是零依赖静态资源；数据接口只读，不做任何写操作。
 */
import { readFile } from 'fs/promises';
import crypto from 'crypto';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { CFG } from '../config.mjs';
import { sendJSON } from '../http.mjs';
import { queryRecords, summarizeByKey, getMaxRecords, getRecordCount, getPersistStatus } from '../metrics.mjs';

const WEBUI_DIR = dirname(fileURLToPath(import.meta.url));
const STATIC_FILES = {
  '/ui': ['index.html', 'text/html; charset=utf-8'],
  '/ui/': ['index.html', 'text/html; charset=utf-8'],
  '/ui/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/ui/styles.css': ['styles.css', 'text/css; charset=utf-8'],
};

function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

function providedToken(req) {
  const header = req.headers['x-admin-token'];
  if (typeof header === 'string' && header) return header;
  const auth = req.headers['authorization'];
  if (typeof auth === 'string' && auth.startsWith('Bearer ')) return auth.slice(7);
  // 凭证只走请求头：出现在 URL 里会落进浏览器历史、反向代理 access log 与 Referer
  return '';
}

/** adminToken 留空时放行（与现有代理无本地鉴权一致）。 */
function isAuthorized(req) {
  if (!CFG.adminToken) return true;
  return safeEqual(providedToken(req), CFG.adminToken);
}

async function serveStatic(res, [file, type]) {
  try {
    const body = await readFile(join(WEBUI_DIR, file));
    res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-cache' });
    res.end(body);
  } catch {
    sendJSON(res, 404, { error: { message: 'Not found', type: 'not_found' } });
  }
}

function parseFilters(url) {
  const q = url.searchParams;
  const filters = {};
  for (const k of ['key', 'outcome', 'model', 'endpoint', 'since']) {
    const v = q.get(k);
    if (v) filters[k] = v;
  }
  if (q.get('status')) filters.status = Number.parseInt(q.get('status'), 10);
  if (q.get('limit')) filters.limit = q.get('limit');
  if (q.get('offset')) filters.offset = q.get('offset');
  return filters;
}

function unauthorized(res) {
  sendJSON(res, 401, {
    error: {
      message: 'admin token required: pass x-admin-token header or Authorization: Bearer <token>',
      type: 'authentication_error',
    },
  });
}

/**
 * 尝试处理 Web UI / 统计 API 路由。
 * @returns {boolean} 是否已处理（true 时调用方不得再写响应）
 */
export async function handleWebUiRoute(req, res, url) {
  const { pathname } = url;

  const staticEntry = STATIC_FILES[pathname];
  if (staticEntry) {
    // 静态资源本身不含数据；但页面入口需要 token，避免把可操作的 UI 直接暴露出去
    if (pathname === '/ui' || pathname === '/ui/') {
      if (!isAuthorized(req)) { unauthorized(res); return true; }
    }
    if (req.method !== 'GET') { sendJSON(res, 405, { error: { message: 'Method not allowed', type: 'invalid_request_error' } }); return true; }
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
    sendJSON(res, 200, {
      ...queryRecords(parseFilters(url)),
      maxRecords: getMaxRecords(),
      recordCount: getRecordCount(),
      persist: getPersistStatus(),
    });
    return true;
  }

  return false;
}
