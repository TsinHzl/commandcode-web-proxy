/**
 * 请求用量指标：内存环形缓冲 + 按 API Key 聚合。
 * 数据不落盘，进程重启即清空（见 openspec/changes/add-usage-web-ui/proposal.md）。
 */
import { CFG } from './config.mjs';

const DEFAULT_MAX_RECORDS = 5000;
const MAX_ALLOWED_RECORDS = 1000000;

const maxRecords = (() => {
  const n = Number(CFG.usageMaxRecords ?? process.env.CC_USAGE_MAX_RECORDS);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_MAX_RECORDS;
  return Math.min(Math.floor(n), MAX_ALLOWED_RECORDS);
})();

// 环形缓冲：定长数组 + 起点 + 有效长度，避免 cap 时 O(n) 的 shift
const ring = new Array(maxRecords);
let start = 0;
let count = 0;
let nextId = 1;

/**
 * API Key 脱敏：只保留前 12 位与后 4 位，既可用于区分又不会把完整 key 暴露在 UI/日志中。
 * @param {string|null|undefined} apiKey
 */
export function maskApiKey(apiKey) {
  if (!apiKey) return '(anonymous)';
  // 短 key 也必须掩码：完整回显会让自建 / 测试 key 以明文进入 UI 与统计 API
  if (apiKey.length <= 6) return '…';
  if (apiKey.length <= 16) return `${apiKey.slice(0, 3)}…${apiKey.slice(-3)}`;
  return `${apiKey.slice(0, 12)}…${apiKey.slice(-4)}`;
}

/**
 * 写入一条用量记录（O(1)，无 IO）。
 * @param {object} rec
 * @param {string} rec.key            已脱敏的 key
 * @param {string} rec.endpoint       请求路径
 * @param {string} rec.model
 * @param {boolean} rec.stream
 * @param {number} rec.status         HTTP 状态码
 * @param {'ok'|'failed'|'client_aborted'} rec.outcome
 * @param {number} rec.inputTokens
 * @param {number} rec.outputTokens
 * @param {number} rec.cachedTokens
 * @param {number} rec.durationMs
 * @param {string} rec.method
 * @param {string} rec.clientIp
 * @param {string} rec.userAgent
 * @param {string} [rec.effort]       本次下发给上游的 reasoning_effort（空 = 上游默认）
 * @param {number|null} [rec.costUsd] 按模型目录定价估算的 USD 费用（null = 无法定价）
 * @param {string} [rec.error]
 */
export function recordUsage(rec) {
  const entry = Object.freeze({
    id: nextId++,
    ts: new Date().toISOString(),
    key: rec.key || '(anonymous)',
    method: rec.method || 'POST',
    endpoint: rec.endpoint || '(unknown)',
    model: rec.model || '',
    stream: rec.stream === true,
    effort: truncate(rec.effort, 32),
    status: Number.isFinite(rec.status) ? rec.status : 0,
    outcome: rec.outcome || 'ok',
    inputTokens: Number(rec.inputTokens) || 0,
    outputTokens: Number(rec.outputTokens) || 0,
    cachedTokens: Number(rec.cachedTokens) || 0,
    costUsd: Number.isFinite(rec.costUsd) ? rec.costUsd : null,
    durationMs: Number(rec.durationMs) || 0,
    clientIp: rec.clientIp || '',
    userAgent: truncate(rec.userAgent, 200),
    error: truncate(rec.error, 300),
  });
  if (count < maxRecords) {
    ring[(start + count) % maxRecords] = entry;
    count++;
  } else {
    ring[start] = entry;
    start = (start + 1) % maxRecords;
  }
  return entry;
}

function truncate(v, limit) {
  if (v === undefined || v === null) return '';
  const s = String(v);
  return s.length > limit ? s.slice(0, limit) + '…' : s;
}

/** 按「最新在前」遍历当前所有有效记录。 */
function forEachNewestFirst(fn) {
  for (let i = count - 1; i >= 0; i--) {
    fn(ring[(start + i) % maxRecords]);
  }
}

export function getMaxRecords() {
  return maxRecords;
}

export function getRecordCount() {
  return count;
}

function matches(rec, f) {
  if (f.key && rec.key !== f.key) return false;
  if (f.outcome && rec.outcome !== f.outcome) return false;
  if (f.model && rec.model !== f.model) return false;
  if (f.endpoint && rec.endpoint !== f.endpoint) return false;
  if (Number.isFinite(f.status) && rec.status !== f.status) return false;
  if (f.since && Date.parse(rec.ts) < Date.parse(f.since)) return false;
  return true;
}

/**
 * 查询明细（最新在前）。
 * @param {{key?:string, outcome?:string, model?:string, endpoint?:string, status?:number,
 *          since?:string, limit?:number, offset?:number}} [filters]
 */
export function queryRecords(filters = {}) {
  const limit = clampInt(filters.limit, 100, 1, 1000);
  const offset = clampInt(filters.offset, 0, 0, Number.MAX_SAFE_INTEGER);
  // 单遍遍历：只保留当前页，不物化全部匹配项（上限可配到 1,000,000 条）
  const records = [];
  let total = 0;
  forEachNewestFirst((rec) => {
    if (!matches(rec, filters)) return;
    if (total >= offset && records.length < limit) records.push(rec);
    total++;
  });
  return { total, limit, offset, records };
}

function clampInt(v, fallback, min, max) {
  const n = Number.parseInt(v, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(n, min), max);
}

/**
 * 按 API Key 聚合（最新活跃在前）。
 * @param {{since?:string}} [filters]
 */
export function summarizeByKey(filters = {}) {
  const byKey = new Map();
  const totals = {
    requests: 0, ok: 0, failed: 0, aborted: 0,
    inputTokens: 0, outputTokens: 0, cachedTokens: 0,
    totalDurationMs: 0, avgDurationMs: 0,
  };

  forEachNewestFirst((rec) => {
    if (filters.since && Date.parse(rec.ts) < Date.parse(filters.since)) return;
    let s = byKey.get(rec.key);
    if (!s) {
      s = {
        key: rec.key, requests: 0, ok: 0, failed: 0, aborted: 0,
        inputTokens: 0, outputTokens: 0, cachedTokens: 0,
        totalDurationMs: 0, avgDurationMs: 0,
        firstSeen: rec.ts, lastSeen: rec.ts,
        models: new Map(),
      };
      byKey.set(rec.key, s);
    }
    s.requests++;
    if (rec.outcome === 'ok') s.ok++;
    else if (rec.outcome === 'client_aborted') s.aborted++;
    else s.failed++;
    s.inputTokens += rec.inputTokens;
    s.outputTokens += rec.outputTokens;
    s.cachedTokens += rec.cachedTokens;
    s.totalDurationMs += rec.durationMs;
    if (rec.ts > s.lastSeen) s.lastSeen = rec.ts;
    if (rec.ts < s.firstSeen) s.firstSeen = rec.ts;

    const modelKey = rec.model || '(unknown)';
    let m = s.models.get(modelKey);
    if (!m) {
      m = { model: modelKey, requests: 0, inputTokens: 0, outputTokens: 0, cachedTokens: 0 };
      s.models.set(modelKey, m);
    }
    m.requests++;
    m.inputTokens += rec.inputTokens;
    m.outputTokens += rec.outputTokens;
    m.cachedTokens += rec.cachedTokens;

    totals.requests++;
    if (rec.outcome === 'ok') totals.ok++;
    else if (rec.outcome === 'client_aborted') totals.aborted++;
    else totals.failed++;
    totals.inputTokens += rec.inputTokens;
    totals.outputTokens += rec.outputTokens;
    totals.cachedTokens += rec.cachedTokens;
    totals.totalDurationMs += rec.durationMs;
  });

  const keys = [...byKey.values()].map((s) => {
    const { totalDurationMs, models, ...rest } = s;
    return {
      ...rest,
      avgDurationMs: s.requests ? Math.round(totalDurationMs / s.requests) : 0,
      byModel: [...models.values()].sort((a, b) => b.requests - a.requests),
    };
  }).sort((a, b) => (a.lastSeen < b.lastSeen ? 1 : -1));

  const totalsOut = { ...totals };
  totalsOut.avgDurationMs = totals.requests ? Math.round(totals.totalDurationMs / totals.requests) : 0;
  delete totalsOut.totalDurationMs;

  return { keys, totals: totalsOut, recordCount: count, maxRecords };
}

/** 清空（测试用）。 */
export function resetUsage() {
  start = 0;
  count = 0;
  nextId = 1;
}
