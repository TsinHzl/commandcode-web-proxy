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
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { CFG } from './config.ts';
import { log } from './logger.ts';
import type { UsageOutcome } from './types.ts';

export interface UsageRecord {
  readonly id: number;
  readonly ts: string;
  readonly key: string;
  readonly method: string;
  readonly endpoint: string;
  readonly model: string;
  readonly stream: boolean;
  readonly effort: string;
  readonly status: number;
  readonly outcome: UsageOutcome | string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedTokens: number;
  readonly costUsd: number | null;
  /** 计算该费用所用的计费口径版本；与 pricing.COST_MODEL_VERSION 不等时启动期会重算。 */
  readonly costVersion: number;
  readonly durationMs: number;
  readonly clientIp: string;
  readonly userAgent: string;
  readonly error: string;
}

export interface RecordUsageInput {
  key?: string;
  method?: string;
  endpoint?: string;
  model?: string;
  stream?: boolean;
  effort?: string;
  status?: number;
  outcome?: UsageOutcome | string;
  inputTokens?: number;
  outputTokens?: number;
  cachedTokens?: number;
  costUsd?: number | null;
  costVersion?: number;
  durationMs?: number;
  clientIp?: string;
  userAgent?: string;
  error?: string;
}

export interface UsageFilters {
  key?: string;
  outcome?: string;
  model?: string;
  endpoint?: string;
  status?: number;
  since?: string;
  limit?: number | string;
  offset?: number | string;
}

/**
 * 费用解析器：记录自带的 costUsd 可能为 null（落库时定价目录未就绪，或模型当时不在目录）。
 * 由调用方（webui/routes）注入按记录时刻回填的逻辑，metrics 本身不依赖 pricing ——
 * 纯函数聚合不应拖进定价模块（那会连带 version.ts 的定时器）。
 */
export type CostResolver = (rec: UsageRecord) => number | null;

/** 匹配结果集的费用合计；覆盖全部匹配项而非当前页，翻页时合计不会跳变。 */
export interface QuerySummary {
  costUsd: number;
  pricedRecords: number;
  unpricedRecords: number;
  /** token 合计，与 costUsd 同口径：覆盖全部匹配项，翻页不跳变。 */
  inputTokens: number;
  outputTokens: number;
}

export interface QueryRecordsResult {
  total: number;
  limit: number;
  offset: number;
  records: UsageRecord[];
  summary: QuerySummary;
}

export interface ModelUsageSummary {
  model: string;
  requests: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  costUsd: number;
  unpricedRequests: number;
}

export interface KeyUsageSummary {
  key: string;
  requests: number;
  ok: number;
  failed: number;
  aborted: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  avgDurationMs: number;
  firstSeen: string;
  lastSeen: string;
  byModel: ModelUsageSummary[];
  costUsd: number;
  unpricedRequests: number;
}

export interface UsageTotals {
  requests: number;
  ok: number;
  failed: number;
  aborted: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  avgDurationMs: number;
  costUsd: number;
  unpricedRequests: number;
}

export interface UsageSummaryResult {
  keys: KeyUsageSummary[];
  totals: UsageTotals;
  recordCount: number;
  maxRecords: number;
}

/**
 * 单个自然月的汇总（键为 `YYYY-MM`，按记录 ts 的 UTC 时刻归属）。
 * 与 total 汇总同构，便于前端复用同一套卡片与表格渲染。
 */
export interface MonthlyUsageSummary extends UsageSummaryResult {
  /** 该月对应的 `YYYY-MM`。 */
  month: string;
  /** 该月是否完整落在可查询范围内（早于 12 个月前的月份会被截断）。 */
  available: boolean;
}

export interface PersistStatus {
  state: 'off' | 'disabled' | 'active';
  file: string;
}

const DEFAULT_MAX_RECORDS = 200000;
const MAX_ALLOWED_RECORDS = 1000000;

const maxRecords: number = (() => {
  const n = Number(CFG.usageMaxRecords ?? process.env.CC_USAGE_MAX_RECORDS);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_MAX_RECORDS;
  return Math.min(Math.floor(n), MAX_ALLOWED_RECORDS);
})();

// 环形缓冲：定长数组 + 起点 + 有效长度，避免 cap 时 O(n) 的 shift
const ring: Array<UsageRecord | undefined> = new Array(maxRecords);
let start = 0;
let count = 0;
let nextId = 1;

// ── 持久化状态 ─────────────────────────────────────
// 路径相对进程 cwd（与 config.json 的加载方式无关：config.json 在项目根，
// 而 data/ 跟随启动目录，Docker 里是 /app/data，本地是仓库根下的 data/）。
const persistPath = (CFG.usagePersistFile ?? '').trim();
const compactThreshold = maxRecords * 2;
let fd: number | null = null;
let appendedLines = 0;   // 当前文件里的行数（用于触发压缩）
let persistDisabled = false; // 首次失败后关闭，避免每条记录都抛异常刷日志

function persistEnabled(): boolean {
  return Boolean(persistPath) && !persistDisabled;
}

function persistWarn(msg: string, err: unknown): void {
  const message = err instanceof Error ? err.message : String(err);
  log('warn', msg, { file: persistPath, error: message });
}

function ensureDir(): void {
  const dir = path.dirname(persistPath);
  if (dir && dir !== '.') fs.mkdirSync(dir, { recursive: true });
}

/** 序列化一条记录为 NDJSON 行（不含 id，id 在回灌时按顺序重排）。 */
function toLine(entry: UsageRecord): string {
  const { id: _id, ...rest } = entry;
  return JSON.stringify(rest) + '\n';
}

/** 原子压缩：只保留最新的 maxRecords 条，写 tmp 后 rename 覆盖。 */
function compactFile(): void {
  const tmp = `${persistPath}.tmp`;
  try {
    ensureDir();
    const lines: string[] = [];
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

interface PersistedRecord extends RecordUsageInput {
  ts: string;
}

/**
 * 把一条已解析的记录归一化后放进环形缓冲（回灌路径）。
 * 必须自己处理「缓冲已满」：回灌时文件行数可能超过 maxRecords，
 * 直接写 ring[(start+count)%maxRecords] 会越界（count 超过容量后取模会覆盖错位置）。
 */
function pushRestored(rec: PersistedRecord): void {
  const entry: UsageRecord = Object.freeze({
    id: nextId++,
    ts: rec.ts,
    key: rec.key || '(anonymous)',
    method: rec.method || 'POST',
    endpoint: rec.endpoint || '(unknown)',
    model: rec.model || '',
    stream: rec.stream === true,
    effort: truncate(rec.effort, 32),
    status: Number.isFinite(rec.status) ? (rec.status as number) : 0,
    outcome: rec.outcome || 'ok',
    inputTokens: Number(rec.inputTokens) || 0,
    outputTokens: Number(rec.outputTokens) || 0,
    cachedTokens: Number(rec.cachedTokens) || 0,
    costUsd: Number.isFinite(rec.costUsd) ? (rec.costUsd as number) : null,
    // 老文件没有该字段 → 0，必然小于当前口径版本，启动期会被重算一次
    costVersion: Number.isFinite(rec.costVersion) ? (rec.costVersion as number) : 0,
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
async function loadFromFile(): Promise<void> {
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
        const rec = JSON.parse(t) as PersistedRecord | null;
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
function appendLine(entry: UsageRecord): void {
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
 */
export function maskApiKey(apiKey: string | null | undefined): string {
  if (!apiKey) return '(anonymous)';
  // 短 key 也必须掩码：完整回显会让自建 / 测试 key 以明文进入 UI 与统计 API
  if (apiKey.length <= 6) return '…';
  if (apiKey.length <= 16) return `${apiKey.slice(0, 3)}…${apiKey.slice(-3)}`;
  return `${apiKey.slice(0, 12)}…${apiKey.slice(-4)}`;
}

/**
 * 写入一条用量记录（O(1)，无 IO）。
 */
export function recordUsage(rec: RecordUsageInput): UsageRecord {
  const entry: UsageRecord = Object.freeze({
    id: nextId++,
    ts: new Date().toISOString(),
    key: rec.key || '(anonymous)',
    method: rec.method || 'POST',
    endpoint: rec.endpoint || '(unknown)',
    model: rec.model || '',
    stream: rec.stream === true,
    effort: truncate(rec.effort, 32),
    status: Number.isFinite(rec.status) ? (rec.status as number) : 0,
    outcome: rec.outcome || 'ok',
    inputTokens: Number(rec.inputTokens) || 0,
    outputTokens: Number(rec.outputTokens) || 0,
    cachedTokens: Number(rec.cachedTokens) || 0,
    costUsd: Number.isFinite(rec.costUsd) ? (rec.costUsd as number) : null,
    // 口径版本由调用方（server.ts）传入：metrics 不反向依赖 pricing。
    // 缺省 0 表示「未标注口径」，下次启动会被重算。
    costVersion: Number.isFinite(rec.costVersion) ? (rec.costVersion as number) : 0,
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

function truncate(v: unknown, limit: number): string {
  if (v === undefined || v === null) return '';
  const s = String(v);
  return s.length > limit ? s.slice(0, limit) + '…' : s;
}

/** 按「最新在前」遍历当前所有有效记录。 */
function forEachNewestFirst(fn: (rec: UsageRecord) => void): void {
  for (let i = count - 1; i >= 0; i--) {
    const rec = ring[(start + i) % maxRecords];
    if (rec) fn(rec);
  }
}

export function getMaxRecords(): number {
  return maxRecords;
}

export function getRecordCount(): number {
  return count;
}

/**
 * 持久化状态：'active' 正常写入 | 'disabled' 运行期故障降级（文件仍在，重启会回灌）
 * | 'off' 未配置（纯内存）。
 * 不能只靠「路径是否为空」判断：降级时路径仍有效，磁盘上已有数据，
 * 把它说成「仅内存、重启清空」会误导运维。
 */
export function getPersistStatus(): PersistStatus {
  if (!persistPath) return { state: 'off', file: '' };
  if (persistDisabled) return { state: 'disabled', file: persistPath };
  return { state: 'active', file: persistPath };
}

function matches(rec: UsageRecord, f: UsageFilters): boolean {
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
 * `costOf` 缺省时直接用记录自带的 costUsd（不回填）。
 */
export function queryRecords(filters: UsageFilters = {}, costOf?: CostResolver): QueryRecordsResult {
  const limit = clampInt(filters.limit, 100, 1, 1000);
  const offset = clampInt(filters.offset, 0, 0, Number.MAX_SAFE_INTEGER);
  const resolve = costOf || ((r: UsageRecord) => r.costUsd);
  // 单遍遍历：只保留当前页，不物化全部匹配项（上限可配到 1,000,000 条）
  const records: UsageRecord[] = [];
  const summary: QuerySummary = {
    costUsd: 0, pricedRecords: 0, unpricedRecords: 0,
    inputTokens: 0, outputTokens: 0,
  };
  let total = 0;
  forEachNewestFirst((rec) => {
    if (!matches(rec, filters)) return;
    const cost = resolve(rec);
    if (cost == null) summary.unpricedRecords++;
    else { summary.costUsd += cost; summary.pricedRecords++; }
    summary.inputTokens += rec.inputTokens;
    summary.outputTokens += rec.outputTokens;
    if (total >= offset && records.length < limit) {
      // 回填出的费用要落到展示对象上；UsageRecord 是 frozen 的，只能新建一份
      records.push(cost == null || cost === rec.costUsd ? rec : Object.freeze({ ...rec, costUsd: cost }));
    }
    total++;
  });
  return { total, limit, offset, records, summary };
}

/**
 * 按「最新在前」遍历**全部**匹配项（不分页、不物化），供 CSV 导出使用。
 * 费用回填与 queryRecords 同口径：costOf 缺省时直接用记录自带的 costUsd；回填值经第二个参数交给回调，不复制记录。
 */
export function forEachMatch(
  filters: UsageFilters,
  costOf: CostResolver | undefined,
  fn: (rec: UsageRecord, cost: number | null) => void,
): void {
  const resolve = costOf || ((r: UsageRecord) => r.costUsd);
  forEachNewestFirst((rec) => {
    if (!matches(rec, filters)) return;
    fn(rec, resolve(rec));
  });
}

function clampInt(v: number | string | undefined, fallback: number, min: number, max: number): number {
  const n = Number.parseInt(String(v ?? ''), 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(n, min), max);
}

interface InternalKeyBucket {
  key: string;
  requests: number;
  ok: number;
  failed: number;
  aborted: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  totalDurationMs: number;
  avgDurationMs: number;
  firstSeen: string;
  lastSeen: string;
  models: Map<string, ModelUsageSummary>;
  costUsd: number;
  unpricedRequests: number;
}

/**
 * 按 API Key 聚合（最新活跃在前）。
 * `costOf` 缺省时直接用记录自带的 costUsd（不回填）。
 */
export function summarizeByKey(
  filters: {
    since?: string;
    /** 左闭（含）。与 `since` 二选一，用于按自然月区间聚合。 */
    sinceMs?: number;
    /** 右开（不含）。与 `sinceMs` 配对使用。 */
    untilMs?: number;
    costOf?: CostResolver;
  } = {},
): UsageSummaryResult {
  const byKey = new Map<string, InternalKeyBucket>();
  const resolve = filters.costOf || ((r: UsageRecord) => r.costUsd);
  // since（ISO 字符串）用于既有调用方；sinceMs/untilMs 用于按月区间（左闭右开）。
  // 两者都只在遍历时读一次，不额外物化中间集合。
  const sinceMs = filters.sinceMs !== undefined
    ? filters.sinceMs
    : (filters.since ? Date.parse(filters.since) : null);
  const untilMs = filters.untilMs !== undefined ? filters.untilMs : null;
  const totals = {
    requests: 0, ok: 0, failed: 0, aborted: 0,
    inputTokens: 0, outputTokens: 0, cachedTokens: 0,
    totalDurationMs: 0, costUsd: 0, unpricedRequests: 0,
  };

  forEachNewestFirst((rec) => {
    const ts = Date.parse(rec.ts);
    if (sinceMs !== null && ts < sinceMs) return;
    if (untilMs !== null && ts >= untilMs) return;
    let s = byKey.get(rec.key);
    if (!s) {
      s = {
        key: rec.key, requests: 0, ok: 0, failed: 0, aborted: 0,
        inputTokens: 0, outputTokens: 0, cachedTokens: 0,
        totalDurationMs: 0, avgDurationMs: 0,
        firstSeen: rec.ts, lastSeen: rec.ts,
        models: new Map(),
        costUsd: 0, unpricedRequests: 0,
      };
      byKey.set(rec.key, s);
    }
    // 一条记录只解析一次，key / model / totals 三处共用同一个值
    const cost = resolve(rec);
    s.requests++;
    if (rec.outcome === 'ok') s.ok++;
    else if (rec.outcome === 'client_aborted') s.aborted++;
    else s.failed++;
    s.inputTokens += rec.inputTokens;
    s.outputTokens += rec.outputTokens;
    s.cachedTokens += rec.cachedTokens;
    s.totalDurationMs += rec.durationMs;
    if (cost == null) s.unpricedRequests++;
    else s.costUsd += cost;
    if (rec.ts > s.lastSeen) s.lastSeen = rec.ts;
    if (rec.ts < s.firstSeen) s.firstSeen = rec.ts;

    const modelKey = rec.model || '(unknown)';
    let m = s.models.get(modelKey);
    if (!m) {
      m = {
        model: modelKey, requests: 0, inputTokens: 0, outputTokens: 0, cachedTokens: 0,
        costUsd: 0, unpricedRequests: 0,
      };
      s.models.set(modelKey, m);
    }
    m.requests++;
    m.inputTokens += rec.inputTokens;
    m.outputTokens += rec.outputTokens;
    m.cachedTokens += rec.cachedTokens;
    if (cost == null) m.unpricedRequests++;
    else m.costUsd += cost;

    totals.requests++;
    if (rec.outcome === 'ok') totals.ok++;
    else if (rec.outcome === 'client_aborted') totals.aborted++;
    else totals.failed++;
    totals.inputTokens += rec.inputTokens;
    totals.outputTokens += rec.outputTokens;
    totals.cachedTokens += rec.cachedTokens;
    totals.totalDurationMs += rec.durationMs;
    if (cost == null) totals.unpricedRequests++;
    else totals.costUsd += cost;
  });

  const keys: KeyUsageSummary[] = [...byKey.values()].map((s) => {
    const { totalDurationMs, models, ...rest } = s;
    return {
      ...rest,
      avgDurationMs: s.requests ? Math.round(totalDurationMs / s.requests) : 0,
      byModel: [...models.values()].sort((a, b) => b.requests - a.requests),
    };
  }).sort((a, b) => (a.lastSeen < b.lastSeen ? 1 : -1));

  const totalsOut: UsageTotals = {
    requests: totals.requests,
    ok: totals.ok,
    failed: totals.failed,
    aborted: totals.aborted,
    inputTokens: totals.inputTokens,
    outputTokens: totals.outputTokens,
    cachedTokens: totals.cachedTokens,
    avgDurationMs: totals.requests ? Math.round(totals.totalDurationMs / totals.requests) : 0,
    costUsd: totals.costUsd,
    unpricedRequests: totals.unpricedRequests,
  };

  return { keys, totals: totalsOut, recordCount: count, maxRecords };
}

// ── 按月统计 ─────────────────────────────────────────
// 记录归属月份用 **UTC** 的 YYYY-MM：usage.ts 的 ts 本身就是 ISO UTC 字符串，
// 用本地时区切分会让同一批记录在不同部署（Docker 默认 UTC、本地 UTC+8）落到不同月份。
const MONTHS_BACK = 12;

/** 某个 Date 的 UTC 月份键，如 `2026-11`。 */
export function monthKeyOf(d: Date): string {
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

/**
 * 可查询窗口：当前月往回 12 个自然月（含当前月）的 YYYY-MM 集合。
 * 用于校验请求的月份是否在允许范围内 —— 注意这与「有数据的月份」是两件事：
 * 上个月完全没请求也是合法查询目标（应返回空汇总，而不是 400）。
 */
export function allowedMonthKeys(now: Date = new Date()): Set<string> {
  const allowed = new Set<string>();
  for (let i = 0; i < MONTHS_BACK; i++) {
    allowed.add(monthKeyOf(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1))));
  }
  return allowed;
}

/**
 * 可查询且有数据的月份列表，倒序；额外保证当前月始终在列表里
 * （否则用户打开页面默认落到「上个月」，与「默认展示当前月」的预期不符）。
 */
export function listAvailableMonths(now: Date = new Date()): string[] {
  const allowed = allowedMonthKeys(now);
  const seen = new Set<string>([monthKeyOf(now)]);
  forEachNewestFirst((rec) => {
    const m = rec.ts.slice(0, 7);   // ISO 字符串前 7 位即 YYYY-MM
    if (allowed.has(m)) seen.add(m);
  });
  // YYYY-MM 可直接按字符串降序比较
  return [...seen].sort((a, b) => (a < b ? 1 : -1));
}

/**
 * 汇总某个月（`YYYY-MM`）的用量。月份不合法或超出 12 个月窗口时返回 null。
 * 复用 summarizeByKey 的全部维度，只是先把范围限定在该月。
 */
export function summarizeByMonth(
  month: string,
  options: { now?: Date; costOf?: CostResolver } = {},
): MonthlyUsageSummary | null {
  if (!/^\d{4}-\d{2}$/.test(month)) return null;
  const now = options.now || new Date();
  // 用「允许窗口」而非「有数据的月份」校验：窗口内某月零请求是合法的，应返回空汇总
  if (!allowedMonthKeys(now).has(month)) return null;

  // 复用 summarizeByKey：它的 since 是下界，这里用月份区间的**起止**配合一次遍历，
  // 避免为按月统计再写一套聚合逻辑（两套逻辑迟早会漂移）。
  const base = summarizeByKeyRange(month, options.costOf);
  return { ...base, month, available: true };
}

/** 内部：按月区间聚合（起止均按 UTC 月界，左闭右开）。 */
function summarizeByKeyRange(month: string, costOf?: CostResolver): UsageSummaryResult {
  const [y, mo] = month.split('-').map(Number);
  return summarizeByKey({
    costOf,
    sinceMs: Date.UTC(y, mo - 1, 1),
    untilMs: Date.UTC(y, mo, 1),   // 下个月 1 号 00:00Z
  });
}

/**
 * 启动期批量重算历史费用并原子写回。
 *
 * 为什么必须做：计费规则变更后，磁盘上的旧记录带着旧公式算出的金额。这些值非 null，
 * 展示时的回填逻辑不会纠正它们 —— 只有主动重算才能修对。
 *
 * 只处理 costVersion 落后于当前口径的记录：同口径重启不做任何 IO，
 * 避免大文件下每次启动都重写一遍。`compute` 由调用方注入（metrics 不反向依赖 pricing）。
 *
 * @returns 实际重算的条数；无变化时返回 0 且不触碰文件。
 */
export function recalcCosts(
  version: number,
  compute: (rec: UsageRecord) => number | null,
): number {
  let changed = 0;
  for (let i = 0; i < count; i++) {
    const idx = (start + i) % maxRecords;
    const rec = ring[idx];
    if (!rec || rec.costVersion >= version) continue;
    ring[idx] = Object.freeze({ ...rec, costUsd: compute(rec), costVersion: version });
    changed++;
  }
  if (changed === 0) return 0;
  // 复用既有的原子压缩路径：它落盘的正是「当前 ring 的全部有效记录」，
  // 也顺带处理了文件行数超过容量时的压缩。
  if (persistEnabled()) compactFile();
  return changed;
}

/** 清空（测试用）。 */
export function resetUsage(): void {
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
