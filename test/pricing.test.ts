import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseCatalog, costFromCatalog, isPeakHour, isTimeOfDayModel, getActiveRates,
} from '../src/pricing.ts';

const BODY = {
  data: [
    { id: 'deepseek/deepseek-v4.1-flash', aliases: ['ds-flash'],
      pricing: { inputCost: 0.15, outputCost: 0.6, cacheReadCost: 0.003 } },
    { id: 'tiered', aliases: [],
      pricing: {
        inputCost: 1, outputCost: 2, cacheReadCost: 0.1,
        contextTiers: [
          { maxContext: 100000, rates: { inputCost: 0.1, outputCost: 0.5, cacheReadCost: 0.01 } },
          { rates: { inputCost: 0.5, outputCost: 2.5, cacheReadCost: 0.05 } },
        ],
      } },
    { id: 'no-pricing', aliases: [] },
  ],
};

test('parseCatalog 建索引并跳过无定价模型', () => {
  const index = parseCatalog(BODY);
  assert.ok(index);
  assert.ok(index.has('deepseek/deepseek-v4.1-flash'));
  assert.ok(index.has('ds-flash'));
  assert.equal(index.has('no-pricing'), false);
});

test('costFromCatalog 按未缓存/缓存/输出分别计价', () => {
  const index = parseCatalog(BODY);
  // 1000 输入（其中 400 缓存）+ 100 输出 = 600×0.15 + 400×0.003 + 100×0.6
  // 必须显式传非高峰时刻：deepseek-v4.1-flash 在 TIME_OF_DAY_MODELS 内，
  // 默认 new Date() 会在工作日高峰时段把费率 ×2，导致断言随运行时钟随机失败。
  const cost = costFromCatalog(index, 'deepseek/deepseek-v4.1-flash',
    { inputTokens: 1000, cachedInputTokens: 400, outputTokens: 100 },
    new Date('2026-12-05T02:00:00Z'));   // 周六，非高峰
  assert.equal(cost, (600 * 0.15 + 400 * 0.003 + 100 * 0.6) / 1e6);
});

test('costFromCatalog 按输入 token 选择 contextTier', () => {
  const index = parseCatalog(BODY);
  const small = costFromCatalog(index, 'tiered', { inputTokens: 50000, outputTokens: 1000 });
  assert.equal(small, (50000 * 0.1 + 1000 * 0.5) / 1e6);
  const large = costFromCatalog(index, 'tiered', { inputTokens: 200000, outputTokens: 1000 });
  assert.equal(large, (200000 * 0.5 + 1000 * 2.5) / 1e6);
});

test('无法定价时返回 null', () => {
  const index = parseCatalog(BODY);
  assert.equal(costFromCatalog(index, 'unknown-model', { inputTokens: 10, outputTokens: 1 }), null);
  assert.equal(costFromCatalog(index, 'tiered', { inputTokens: 0, outputTokens: 0 }), null);
  assert.equal(costFromCatalog(null, 'tiered', { inputTokens: 10 }), null);
});

// ── 高峰 / 非高峰（北京时间 UTC+8，工作日 9–12 / 14–18）──────────────
// 2026-11-30 周一、2026-12-04 周五、2026-12-05 周六、12-06 周日均已核对。
// 传参一律用 UTC 时刻：北京 = UTC+8，故北京 09:30 = UTC 01:30。
const at = (iso: string) => new Date(iso);

test('isPeakHour 按北京时间判定工作日两个窗口（边界左闭右开）', () => {
  assert.equal(isPeakHour(at('2026-11-30T01:30:00Z')), true,  '周一 北京09:30 高峰');
  assert.equal(isPeakHour(at('2026-11-30T03:59:00Z')), true,  '周一 北京11:59 高峰');
  assert.equal(isPeakHour(at('2026-11-30T04:00:00Z')), false, '周一 北京12:00 非高峰');
  assert.equal(isPeakHour(at('2026-11-30T06:00:00Z')), true,  '周一 北京14:00 高峰');
  assert.equal(isPeakHour(at('2026-11-30T09:59:00Z')), true,  '周一 北京17:59 高峰');
  assert.equal(isPeakHour(at('2026-11-30T10:00:00Z')), false, '周一 北京18:00 非高峰');
  assert.equal(isPeakHour(at('2026-11-30T00:59:00Z')), false, '周一 北京08:59 非高峰');
  assert.equal(isPeakHour(at('2026-11-30T05:00:00Z')), false, '周一 北京13:00 午间非高峰');
});

test('isPeakHour 周末与周五跨日边界全为非高峰', () => {
  assert.equal(isPeakHour(at('2026-12-05T02:00:00Z')), false, '周六 北京10:00');
  assert.equal(isPeakHour(at('2026-12-06T07:00:00Z')), false, '周日 北京15:00');
  assert.equal(isPeakHour(at('2026-12-04T15:30:00Z')), false, '周五 北京23:30');
});

test('仅 5 个 DeepSeek 模型适用分时价', () => {
  for (const m of [
    'deepseek/deepseek-v4-pro', 'deepseek/deepseek-v4-flash',
    'deepseek/deepseek-v4-flash-vision-exp', 'deepseek/deepseek-v4.1-flash',
    'deepseek/deepseek-v4.1-flash-fast',
  ]) {
    assert.equal(isTimeOfDayModel(m), true, m);
  }
  // 名字相近但官方未标分时的两个 Fast/Ultrafast 变体不能误纳
  for (const m of [
    'deepseek/deepseek-v4-flash-fast', 'deepseek/deepseek-v4.1-flash-ultrafast',
    'claude-sonnet-4-6', 'gpt-5.5', '',
  ]) {
    assert.equal(isTimeOfDayModel(m), false, m);
  }
});

test('高峰价 = 非高峰价 × 2（方向以官方文档为准）', () => {
  const base = { inputCost: 0.15, outputCost: 0.6, cacheReadCost: 0.003 };
  const peak = getActiveRates('deepseek/deepseek-v4-flash', base, at('2026-11-30T02:00:00Z'));
  assert.equal(peak.inputCost, 0.3);
  assert.equal(peak.outputCost, 1.2);
  assert.equal(peak.cacheReadCost, 0.006);
  // 非分时模型任何时刻都是原价
  const plain = getActiveRates('claude-sonnet-4-6', base, at('2026-11-30T02:00:00Z'));
  assert.deepEqual(plain, base);
  // 分时模型在非高峰时段也是原价
  const off = getActiveRates('deepseek/deepseek-v4-flash', base, at('2026-12-05T02:00:00Z'));
  assert.deepEqual(off, base);
});

test('costFromCatalog 在高峰时段对 DS 模型翻倍', () => {
  const index = parseCatalog({ data: [
    { id: 'deepseek/deepseek-v4-flash', aliases: [],
      pricing: { inputCost: 0.15, outputCost: 0.6, cacheReadCost: 0.003 } },
  ] });
  const usage = { inputTokens: 1_000_000, cachedInputTokens: 0, outputTokens: 1_000_000 };
  const offPeak = costFromCatalog(index, 'deepseek/deepseek-v4-flash', usage, at('2026-11-30T12:00:00Z'));
  const peak = costFromCatalog(index, 'deepseek/deepseek-v4-flash', usage, at('2026-11-30T02:00:00Z'));
  assert.equal(offPeak, 0.15 + 0.6);
  assert.equal(peak, 0.3 + 1.2);
});

test('cacheWrite 按 cacheWriteCost 计价，缺失时退回 inputCost', () => {
  const index = parseCatalog({ data: [
    { id: 'with-cw', aliases: [],
      pricing: { inputCost: 3, outputCost: 15, cacheReadCost: 0.3, cacheWriteCost: 3.75 } },
    { id: 'no-cw', aliases: [],
      pricing: { inputCost: 3, outputCost: 15, cacheReadCost: 0.3 } },
  ] });
  // 1000 总输入 = 400 cacheRead + 200 cacheWrite + 400 uncached
  const usage = {
    inputTokens: 1000, cachedInputTokens: 400, outputTokens: 0,
    inputTokenDetails: { cacheWriteTokens: 200 },
  };
  const withCw = costFromCatalog(index, 'with-cw', usage, at('2026-12-05T02:00:00Z'));
  assert.equal(withCw, (400 * 3 + 400 * 0.3 + 200 * 3.75) / 1e6);
  const noCw = costFromCatalog(index, 'no-cw', usage, at('2026-12-05T02:00:00Z'));
  assert.equal(noCw, (400 * 3 + 400 * 0.3 + 200 * 3) / 1e6);
});

test('alias 请求同样按规范 id 享受高峰价（回归：曾低估一倍）', () => {
  const index = parseCatalog({ data: [
    { id: 'deepseek/deepseek-v4.1-flash', aliases: ['ds-flash'],
      pricing: { inputCost: 0.15, outputCost: 0.6, cacheReadCost: 0.003 } },
  ] });
  const usage = { inputTokens: 1_000_000, cachedInputTokens: 0, outputTokens: 0 };
  const peakAt = new Date('2026-11-30T02:00:00Z');   // 周一 北京10:00
  const byAlias = costFromCatalog(index, 'ds-flash', usage, peakAt);
  const byId = costFromCatalog(index, 'deepseek/deepseek-v4.1-flash', usage, peakAt);
  assert.equal(byAlias, byId);
  assert.equal(byAlias, 0.3);   // 非高峰 0.15 × 2
});

test('contextTier 切档时 cacheWriteCost 按档位生效', () => {
  const index = parseCatalog({ data: [
    { id: 'tiered-cw', aliases: [],
      pricing: {
        inputCost: 0.1, outputCost: 0.5, cacheReadCost: 0.01, cacheWriteCost: 0.125,
        contextTiers: [
          { maxContext: 100000, rates: { inputCost: 0.1, outputCost: 0.5, cacheReadCost: 0.01, cacheWriteCost: 0.125 } },
          { rates: { inputCost: 0.5, outputCost: 2.5, cacheReadCost: 0.05, cacheWriteCost: 0.625 } },
        ],
      } },
  ] });
  const usage = {
    inputTokens: 200000, cachedInputTokens: 0, outputTokens: 0,
    inputTokenDetails: { cacheWriteTokens: 1000 },
  };
  const cost = costFromCatalog(index, 'tiered-cw', usage, at('2026-12-05T02:00:00Z'));
  assert.equal(cost, (199000 * 0.5 + 1000 * 0.625) / 1e6);
});
