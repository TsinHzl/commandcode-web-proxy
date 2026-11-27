/**
 * 模型目录定价与请求费用估算。
 *
 * CC 上游的流里不返回实际扣费：官方 CLI 自己用模型目录的 pricing 本地估算
 * （command-code@1.93.4 的 estimateCatalogCostUsd）。这里复用同一份目录
 * （GET /provider/v1/models?view=client）与同一套公式，因此 UI 展示的是估算值，
 * 不等于账单扣费。目录单价单位：USD / 1M tokens；contextTiers 按输入 token 数选档。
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

function ratesForContext(pricing: ModelPricing, contextTokens: number): ModelRates {
  const tier = pricing.contextTiers?.find((t) => t.maxContext === undefined || contextTokens <= t.maxContext);
  return tier ? { ...pricing, ...tier.rates } : pricing;
}

/** 纯函数：按目录与 usage 估算 USD；模型不在目录或无 token 时返回 null。 */
export function costFromCatalog(
  index: CatalogIndex | null | undefined,
  model: string,
  usage: UsageRef | null | undefined,
): number | null {
  if (!index || !model) return null;
  const entry = index.get(String(model).toLowerCase());
  if (!entry) return null;
  const input = Number(usage?.inputTokens) || 0;
  const cached = Number(usage?.cachedInputTokens) || 0;
  const output = Number(usage?.outputTokens) || 0;
  if (input <= 0 && output <= 0) return null;
  const rates = ratesForContext(entry.pricing, input);
  const uncached = Math.max(0, input - cached);
  return (uncached * rates.inputCost + output * rates.outputCost + cached * rates.cacheReadCost) / RATE_SCALE;
}

/** 用已加载的目录估算；目录未就绪返回 null，并后台预热。 */
export function estimateCostUsd(model: string, usage: UsageRef | null | undefined, apiKey: string | null): number | null {
  void ensureCatalog(apiKey);
  return catalog ? costFromCatalog(catalog.index, model, usage) : null;
}

/** 拉取/刷新模型目录（TTL 复用 CFG.modelRefreshIntervalMs，in-flight 去重，失败退避 60s）。 */
export function ensureCatalog(apiKey: string | null): Promise<void> {
  if (!apiKey) return Promise.resolve();
  if (catalog && Date.now() - catalog.fetchedAt < CFG.modelRefreshIntervalMs) return Promise.resolve();
  if (inflight) return inflight;
  if (Date.now() - lastErrorAt < RETRY_AFTER_ERROR_MS) return Promise.resolve();
  inflight = (async () => {
    // 动态 import：version.ts 在模块顶层起了一个 24h 的 setInterval，
    // 静态引入会让纯函数测试（import pricing.ts）无法退出。
    const { CC_VERSION } = await import('./version.ts');
    const res = await upstreamFetch(`${CFG.apiBase}/provider/v1/models?view=client`, {
      headers: {
        Authorization: `Bearer ${apiKey}`,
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
