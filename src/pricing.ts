/**
 * 模型目录定价与请求费用估算。
 *
 * CC 上游的流里不返回实际扣费：官方 CLI 自己用模型目录的 pricing 本地估算
 * （command-code@1.93.4 的 estimateCatalogCostUsd）。这里复用同一份目录
 * （GET /provider/v1/models?view=client）与同一套公式，因此 UI 展示的是估算值，
 * 不等于账单扣费。目录单价单位：USD / 1M tokens；contextTiers 按输入 token 数选档。
 *
 * ── 高峰 / 非高峰（DeepSeek 系列）────────────────────────────────
 * 官方定价页（commandcode.ai/models 与 /docs/resources/pricing-limits）约定：
 *   · 目录端点返回的 pricing 就是**非高峰**价；
 *   · 高峰时段 = 北京时间（UTC+8）周一至周五 09:00–12:00 与 14:00–18:00，
 *     等价于官方原文的 "01–04 & 06–10 UTC, Mon–Fri"，共 7h/天；
 *   · 高峰价 = 非高峰价 × 2（官方原文：off-peak $0.66/$1.98，peak $1.32/$3.96）。
 * 仅 5 个 DeepSeek 模型带该规则，其余模型全天同价。目录端点不返回分时字段，
 * 因此规则必须在本模块内维护；新增分时模型时在 TIME_OF_DAY_MODELS 中登记。
 */
import { CFG } from './config.ts';
import { log } from './logger.ts';
import { upstreamFetch } from './upstream-client.ts';
import type { UsageRef } from './types.ts';

export interface ModelRates {
  inputCost: number;
  outputCost: number;
  cacheReadCost: number;
  cacheWriteCost?: number;
  cacheWrite1hCost?: number;
}

export interface ContextTier {
  maxContext?: number;
  rates: ModelRates;
}

export interface ModelPricing extends ModelRates {
  contextTiers?: ContextTier[];
}

export interface CatalogEntry {
  id: string;
  pricing: ModelPricing;
}

export type CatalogIndex = Map<string, CatalogEntry>;

const RATE_SCALE = 1e6;
const RETRY_AFTER_ERROR_MS = 60_000;

/**
 * 计费口径版本。规则（公式、分时、cacheWrite 拆分）发生任何影响金额的变化时必须 +1，
 * 否则启动期重算会认为历史记录已是最新而跳过，旧金额永远得不到纠正。
 * 变更历史：
 *   1 — 初版（无分时、cacheWrite 混在 inputCost 里）
 *   2 — 加入 DeepSeek 高峰/非高峰分时；cacheWrite 按 cacheWriteCost 单独计价
 */
export const COST_MODEL_VERSION = 2;

// ── 高峰时段（北京时间 UTC+8）────────────────────────────────
// 周一至周五 09:00–12:00 与 14:00–18:00。用固定 UTC 偏移而非进程本地时区：
// 服务器 / Docker 默认 UTC，跟随本地时区会让同一请求在不同部署下算出不同费用。
const PEAK_WINDOWS_UTC8: ReadonlyArray<readonly [number, number]> = [
  [9 * 60, 12 * 60],   // 09:00–12:00（左闭右开）
  [14 * 60, 18 * 60],  // 14:00–18:00
];

// 官方定价页标记了 timeOfDay 的模型。目录端点不返回分时信息，只能在此登记。
// 注意 deepseek-v4-flash-fast / deepseek-v4.1-flash-ultrafast 名字相近但**无**分时价。
const TIME_OF_DAY_MODELS: ReadonlySet<string> = new Set([
  'deepseek/deepseek-v4-pro',
  'deepseek/deepseek-v4-flash',
  'deepseek/deepseek-v4-flash-vision-exp',
  'deepseek/deepseek-v4.1-flash',
  'deepseek/deepseek-v4.1-flash-fast',
]);

const PEAK_MULTIPLIER = 2;

/** 该时刻是否处于 DeepSeek 高峰时段（北京时间周一至周五 9–12 / 14–18）。 */
export function isPeakHour(at: Date = new Date()): boolean {
  const d = new Date(at.getTime() + 8 * 60 * 60 * 1000);
  const day = d.getUTCDay();            // 0=周日 … 6=周六
  if (day === 0 || day === 6) return false;
  const minutes = d.getUTCHours() * 60 + d.getUTCMinutes();
  return PEAK_WINDOWS_UTC8.some(([start, end]) => minutes >= start && minutes < end);
}

/** 模型是否适用高峰定价。 */
export function isTimeOfDayModel(model: string): boolean {
  return TIME_OF_DAY_MODELS.has(String(model || '').toLowerCase());
}

/** 按给定时刻把非高峰基价换算成实际生效费率。 */
export function getActiveRates(model: string, base: ModelRates, at: Date = new Date()): ModelRates {
  if (!isTimeOfDayModel(model) || !isPeakHour(at)) return base;
  return {
    ...base,
    inputCost: base.inputCost * PEAK_MULTIPLIER,
    outputCost: base.outputCost * PEAK_MULTIPLIER,
    cacheReadCost: base.cacheReadCost * PEAK_MULTIPLIER,
    ...(base.cacheWriteCost !== undefined ? { cacheWriteCost: base.cacheWriteCost * PEAK_MULTIPLIER } : {}),
    // cacheWrite1hCost 不翻倍：CC 上游不回报 1h 缓存写入 token，costFromCatalog 没有消费者。
    // 将来接入时再补，届时需同时扩 UsageRef 字段。
  };
}

let catalog: { index: CatalogIndex; fetchedAt: number } | null = null;
let inflight: Promise<void> | null = null;
let lastErrorAt = 0;

const num = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined;

export function parseRates(v: unknown): ModelRates | null {
  if (!v || typeof v !== 'object') return null;
  const obj = v as Record<string, unknown>;
  const inputCost = num(obj.inputCost);
  const outputCost = num(obj.outputCost);
  const cacheReadCost = num(obj.cacheReadCost);
  if (inputCost === undefined || outputCost === undefined || cacheReadCost === undefined) return null;
  const rates: ModelRates = { inputCost, outputCost, cacheReadCost };
  const cw = num(obj.cacheWriteCost);
  const cw1h = num(obj.cacheWrite1hCost);
  if (cw !== undefined) rates.cacheWriteCost = cw;
  if (cw1h !== undefined) rates.cacheWrite1hCost = cw1h;
  return rates;
}

function parseContextTiers(v: unknown): ContextTier[] | undefined {
  if (!Array.isArray(v) || !v.length) return undefined;
  const tiers: ContextTier[] = [];
  for (const t of v) {
    if (!t || typeof t !== 'object') return undefined;
    const tierObj = t as { maxContext?: unknown; rates?: unknown };
    const rates = parseRates(tierObj.rates);
    if (!rates) return undefined;
    tiers.push(tierObj.maxContext === undefined
      ? { rates }
      : { maxContext: tierObj.maxContext as number, rates });
  }
  return tiers;
}

/** 解析目录响应为 name(小写) → {id, pricing} 索引；没有可定价模型时返回 null。 */
export function parseCatalog(body: unknown): CatalogIndex | null {
  if (!body || typeof body !== 'object') return null;
  const data = (body as { data?: unknown }).data;
  if (!Array.isArray(data)) return null;
  const index: CatalogIndex = new Map();
  for (const raw of data) {
    if (!raw || typeof raw !== 'object') continue;
    const m = raw as { id?: unknown; aliases?: unknown; pricing?: { contextTiers?: unknown } };
    if (typeof m.id !== 'string' || !m.id) continue;
    const base = parseRates(m.pricing);
    if (!base) continue;
    const tiers = parseContextTiers(m.pricing?.contextTiers);
    const entry: CatalogEntry = { id: m.id, pricing: tiers ? { ...base, contextTiers: tiers } : base };
    for (const name of [m.id, ...(Array.isArray(m.aliases) ? m.aliases : [])]) {
      if (typeof name === 'string' && name) index.set(name.toLowerCase(), entry);
    }
  }
  return index.size ? index : null;
}

// contextTiers 的 rates 可能省略 cacheWriteCost（目录里部分档位只给三项），
// 展开时必须用基价补齐，否则该档位下缓存写入会被当成 0 计费。
function ratesForContext(pricing: ModelPricing, contextTokens: number): ModelRates {
  const tier = pricing.contextTiers?.find((t) => t.maxContext === undefined || contextTokens <= t.maxContext);
  return tier ? { ...pricing, ...tier.rates } : pricing;
}

/**
 * 纯函数：按目录与 usage 估算 USD；模型不在目录或无 token 时返回 null。
 * `at` 用于分时判定（测试可注入固定时刻），默认当前时间。
 */
export function costFromCatalog(
  index: CatalogIndex | null | undefined,
  model: string,
  usage: UsageRef | null | undefined,
  at: Date = new Date(),
): number | null {
  if (!index || !model) return null;
  const entry = index.get(String(model).toLowerCase());
  if (!entry) return null;
  const input = Number(usage?.inputTokens) || 0;
  const cached = Number(usage?.cachedInputTokens) || 0;
  const output = Number(usage?.outputTokens) || 0;
  if (input <= 0 && output <= 0) return null;

  const base = ratesForContext(entry.pricing, input);
  // 用目录里的规范 id 而非原始请求名做分时判定：alias 命中的请求（如 ds-flash）
  // 原名不在 TIME_OF_DAY_MODELS 中，会让高峰时段按非高峰价计费、系统性低估一倍。
  const rates = getActiveRates(entry.id, base, at);

  // CC 的 inputTokens 是总数，含 cacheRead 与 cacheWrite。三类 token 互斥拆分：
  //   cacheWrite / cacheRead 按各自单价，剩余未缓存部分按 inputCost。
  // 原实现只减 cached、把 cacheWrite 混进 inputCost 计费，34 个带 cacheWriteCost 的模型会偏高。
  const cacheWrite = Number(usage?.inputTokenDetails?.cacheWriteTokens)
    || Number(usage?.cacheWriteTokens) || 0;
  const uncached = Math.max(0, input - cached - cacheWrite);
  // 目录未给 cacheWriteCost 时退回 inputCost（写入价通常等于或略高于输入价）
  const writeRate = rates.cacheWriteCost ?? rates.inputCost;

  return (uncached * rates.inputCost
    + cached * rates.cacheReadCost
    + cacheWrite * writeRate
    + output * rates.outputCost) / RATE_SCALE;
}

/**
 * 只读访问已加载的目录（不触发拉取）。
 * 供 Web UI 查询历史记录时回填 costUsd 为 null 的行 —— 那些行多是服务重启后
 * 首个请求目录尚未就绪时落库的，目录一旦加载就能按记录自身的时刻重算。
 */
export function getLoadedCatalog(): CatalogIndex | null {
  return catalog ? catalog.index : null;
}

/** 用已加载的目录估算；目录未就绪返回 null，并后台预热。 */
export function estimateCostUsd(model: string, usage: UsageRef | null | undefined, apiKey: string | null): number | null {
  void ensureCatalog(apiKey);
  return catalog ? costFromCatalog(catalog.index, model, usage) : null;
}

/**
 * 拉取/刷新模型目录（TTL 复用 CFG.modelRefreshIntervalMs，in-flight 去重，失败退避 60s）。
 *
 * apiKey 为 null 时仍会拉取：`/provider/v1/models?view=client` 是公开的（实测无
 * Authorization 也返回 200），启动期重算历史费用时手里没有 key，不能因此跳过。
 * 有 key 时带上，行为与原来一致。
 */
export function ensureCatalog(apiKey: string | null): Promise<void> {
  if (catalog && Date.now() - catalog.fetchedAt < CFG.modelRefreshIntervalMs) return Promise.resolve();
  if (inflight) return inflight;
  if (Date.now() - lastErrorAt < RETRY_AFTER_ERROR_MS) return Promise.resolve();
  inflight = (async () => {
    // 动态 import：version.ts 在模块顶层起了一个 24h 的 setInterval，
    // 静态引入会让纯函数测试（import pricing.ts）无法退出。
    const { CC_VERSION } = await import('./version.ts');
    const res = await upstreamFetch(`${CFG.apiBase}/provider/v1/models?view=client`, {
      headers: {
        // 无 key 时不带 Authorization：该端点是公开的，发 `Bearer null` 反而是脏请求
        ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
        accept: 'application/json',
        'x-cli-environment': 'production',
        'x-command-code-version': CC_VERSION,
      },
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const index = parseCatalog(await res.json());
    if (!index) throw new Error('catalog has no priced models');
    catalog = { index, fetchedAt: Date.now() };
    log('info', 'Model pricing catalog loaded', { models: index.size });
  })().catch((e: unknown) => {
    lastErrorAt = Date.now();
    const message = e instanceof Error ? e.message : String(e);
    log('warn', 'Model pricing catalog fetch failed; cost column will show "-"', { error: message });
  }).finally(() => { inflight = null; });
  return inflight;
}
