import test from 'node:test';
import assert from 'node:assert/strict';
import { parseCatalog, costFromCatalog } from '../src/pricing.ts';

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
  const cost = costFromCatalog(index, 'deepseek/deepseek-v4.1-flash',
    { inputTokens: 1000, cachedInputTokens: 400, outputTokens: 100 });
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
