/**
 * 请求用量指标：内存环形缓冲 + 按 API Key 聚合 + NDJSON 持久化。
 *
 * 持久化用「追加写 + 定期压缩」而不是每次全量重写：
 * - 每条记录追加一行 JSON（约 300B），LLM 代理的 RPS 很低，writeSync 的开销可忽略，
 *   换来的是零丢失、无竞态、不需要退出钩子。
 * - 文件行数涨到 maxRecords×2 时原子压缩（写 tmp → rename），
 *   文件大小上界约为 2 × maxRecords × 300B（默认约 3MB），不会无限增长。
 * - 启动时读回最后 maxRecords 条；行数超限则立即压缩一次，避免历史膨胀文件反复被读入。
 * - 读写失败只降级（记 warn，不抛错），业务请求路径不受影响。
 * - usagePersistFile 为空串 = 仅内存（测试与纯内存部署）。
 */
import { CFG } from './config.mjs';
import { log } from './logger.mjs';
import fs from 'fs';
import path from 'path';
import readline from 'readline';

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

// ── 持久化状态 ─────────────────────────────────────
// 路径相对进程 cwd（与 config.json 的加载方式无关：config.json 在项目根，
// 而 data/ 跟随启动目录，Docker 里是 /app/data，本地是仓库根下的 data/）。
const persistPath = (CFG.usagePersistFile ?? '').trim();
const compactThreshold = maxRecords * 2;
let fd = null;
let appendedLines = 0;   // 当前文件里的行数（用于触发压缩）
let persistDisabled = false; // 首次失败后关闭，避免每条记录都抛异常刷日志

function persistEnabled() {
  return Boolean(persistPath) && !persistDisabled;
}

function persistWarn(msg, err) {
  log('warn', msg, { file: persistPath, error: err?.message || String(err) });
}

function ensureDir() {
  const dir = path.dirname(persistPath);
  if (dir && dir !== '.') fs.mkdirSync(dir, { recursive: true });
}

/** 序列化一条记录为 NDJSON 行（不含 id，id 在回灌时按顺序重排）。 */
function toLine(entry) {
  const { id, ...rest } = entry;
  return JSON.stringify(rest) + '\n';
}

/** 原子压缩：只保留最新的 maxRecords 条，写 tmp 后 rename 覆盖。 */
function compactFile() {
  const tmp = `${persistPath}.tmp`;
  try {
    ensureDir();
    const lines = [];
    forEachNewestFirst((rec) => {
      if (lines.length < maxRecords) lines.push(toLine(rec));
    });
    // forEachNewestFirst 是最新在前，写文件时要反过来（文件按时间正序追加）
    const body = lines.reverse().join('');
    if (fd !== null) { try { fs.closeSync(fd); } catch {} fd = null; }
    fs.writeFileSync(tmp, body, 'utf-8');
    fs.renameSync(tmp, persistPath);
    appendedLines = lines.length;
    fd = fs.openSync(persistPath, 'a');
  } catch (e) {
    persistWarn('Usage log compaction failed; persistence disabled', e);
    // 压缩失败必须整体停用：只把 fd 置空会让 appendedLines 恒在阈值之上，
    // 之后每条记录都重试一次全量压缩（目录不可写时必然再失败），
    // 旧行永不裁剪 → 文件随请求线性增长，同时刷屏 warn。
    // 典型触发：目录只读但已存在文件可追加（writeSync 成功、writeFileSync 新建失败）。
    if (fd !== null) { try { fs.closeSync(fd); } catch {} fd = null; }
    persistDisabled = true;
    // 半成品 tmp 不能留在目录里被误当成数据
    try { fs.rmSync(tmp, { force: true }); } catch {}
  }
}

/**
 * 把一条已解析的记录归一化后放进环形缓冲（回灌路径）。
 * 必须自己处理「缓冲已满」：回灌时文件行数可能超过 maxRecords，
 * 直接写 ring[(start+count)%maxRecords] 会越界（count 超过容量后取模会覆盖错位置）。
 */
function pushRestored(rec) {
  const entry = Object.freeze({
    id: nextId++,
    ts: rec.ts,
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
}

/**
 * 启动时从 NDJSON 回灌最后 maxRecords 条。
 *
 * 流式按行读而不是 readFileSync 整读：usageMaxRecords 可配到 1,000,000，
 * 此时磁盘文件按压缩阈值可达 2×maxRecords 行（约 600MB），整读 + split
 * 会在模块加载期（服务监听之前）造成内存尖峰。
 * 直接写入环形缓冲（不再用中间数组）：中间数组 + shift() 在 1e6 容量下是 O(n²)，
 * 会让启动阻塞分钟级，且同时持有两份记录副本。
 */
async function loadFromFile() {
  if (!persistPath) return;
  if (!fs.existsSync(persistPath)) return;

  let fileLines = 0;
  let skipped = 0;

  try {
    const rl = readline.createInterface({
      input: fs.createReadStream(persistPath, { encoding: 'utf-8' }),
      crlfDelay: Infinity,
    });
    for await (const line of rl) {
      const t = line.trim();
      if (!t) continue;
      fileLines++;
      try {
        const rec = JSON.parse(t);
        if (!rec || typeof rec !== 'object' || !rec.ts) { skipped++; continue; }
        // 直接入 ring：超出容量时 pushRestored 自己淘汰最旧的一条
        pushRestored(rec);
      } catch {
        // 半行写入（进程被 SIGKILL）或人工编辑损坏：跳过而不是整份放弃
        skipped++;
      }
    }
  } catch (e) {
    // 中途 I/O 错误：已解析的部分保留（它们已经进了 ring），只记 warn
    persistWarn('Usage log read interrupted; keeping records parsed so far', e);
    appendedLines = fileLines;
    if (count > 0) log('info', 'Usage log partially restored', { file: persistPath, restored: count });
    return;
  }

  if (skipped > 0) log('warn', 'Usage log contains unreadable lines (skipped)', { file: persistPath, skipped });

  appendedLines = fileLines;

  log('info', 'Usage log restored from disk', {
    file: persistPath,
    restored: count,
    fileLines,
  });

  // 历史文件比缓冲容量大（或上次异常退出留下冗余行）：启动即压缩一次
  if (fileLines > maxRecords) compactFile();
  else {
    try {
      ensureDir();
      fd = fs.openSync(persistPath, 'a');
    } catch (e) {
      persistWarn('Usage log open failed; persistence disabled', e);
      persistDisabled = true;
    }
  }
}

/** 追加一行；失败则关闭持久化并记一次 warn。 */
function appendLine(entry) {
  if (!persistEnabled()) return;
  try {
    if (fd === null) {
      ensureDir();
      fd = fs.openSync(persistPath, 'a');
    }
    fs.writeSync(fd, toLine(entry));
    appendedLines++;
    if (appendedLines >= compactThreshold) compactFile();
  } catch (e) {
    persistWarn('Usage log write failed; persistence disabled', e);
    persistDisabled = true;
    if (fd !== null) { try { fs.closeSync(fd); } catch {} fd = null; }
  }
}

// 顶层 await：回灌必须在模块求值完成前结束，否则服务开始监听时缓冲还是空的。
await loadFromFile();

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
  appendLine(entry);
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

/**
 * 持久化状态：'active' 正常写入 | 'disabled' 运行期故障降级（文件仍在，重启会回灌）
 * | 'off' 未配置（纯内存）。
 * 不能只靠「路径是否为空」判断：降级时路径仍有效，磁盘上已有数据，
 * 把它说成「仅内存、重启清空」会误导运维。
 */
export function getPersistStatus() {
  if (!persistPath) return { state: 'off', file: '' };
  if (persistDisabled) return { state: 'disabled', file: persistPath };
  return { state: 'active', file: persistPath };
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
  // 持久化文件同步清空，避免测试 / 手工重置后旧记录在下次启动被回灌。
  // 用 persistPath 判断而非 persistEnabled()：运行期故障降级后磁盘旧文件仍在，
  // 若跳过清理，下次启动会把它重新灌回来，与「重置」语义相反。
  if (persistPath) {
    try {
      if (fd !== null) { try { fs.closeSync(fd); } catch {} fd = null; }
      fs.rmSync(persistPath, { force: true });
      fs.rmSync(`${persistPath}.tmp`, { force: true });
      appendedLines = 0;
      persistDisabled = false;   // 重置后重新尝试持久化
    } catch (e) {
      persistWarn('Usage log reset failed', e);
    }
  }
}
