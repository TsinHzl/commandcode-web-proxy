import test from 'node:test';
import assert from 'node:assert/strict';

// usageMaxRecords 在模块加载时一次性求值，必须在 import 之前注入环境变量。
// 取值需大于其余用例写入的记录数，淘汰行为由专门的用例验证。
process.env.CC_USAGE_MAX_RECORDS = '10';
// 单元测试不落盘：空串 = 仅内存，否则 resetUsage 会删掉仓库里的真实 data/usage.ndjson。
// 持久化行为由 test/metrics-persist.test.ts 用临时目录单独验证。
process.env.CC_USAGE_PERSIST_FILE = '';
const {
  recordUsage, queryRecords, summarizeByKey, resetUsage, maskApiKey, getMaxRecords, recalcCosts,
  monthKeyOf, listAvailableMonths, summarizeByMonth,
} = await import('../src/metrics.ts');

test('环形缓冲达到上限后淘汰最旧记录', () => {
  resetUsage();
  assert.equal(getMaxRecords(), 10);
  for (let i = 1; i <= 12; i++) {
    recordUsage({ key: `k${i}`, endpoint: '/v1/x', status: 200, outcome: 'ok' });
  }
  const { records, total } = queryRecords({ limit: 100 });
  assert.equal(total, 10);
  assert.equal(records[0].key, 'k12');  // 最新在前
  assert.equal(records[9].key, 'k3');   // k1、k2 已被淘汰
});

test('maskApiKey 不泄露完整 key（含短 key）', () => {
  assert.equal(maskApiKey('user_abcdefghijklmnop'), 'user_abcdefg…mnop');
  assert.equal(maskApiKey(''), '(anonymous)');
  assert.equal(maskApiKey(null), '(anonymous)');
  // 短 key 同样掩码：自建 / 测试 key 不得以明文出现在 UI 与统计 API
  assert.equal(maskApiKey('short_key'), 'sho…key');
  assert.equal(maskApiKey('abc'), '…');
});

test('summarizeByKey 区分 ok / failed / aborted 并累计 token', () => {
  resetUsage();
  recordUsage({ key: 'k', outcome: 'ok', status: 200, inputTokens: 10, outputTokens: 5, cachedTokens: 2, durationMs: 100, model: 'm1' });
  recordUsage({ key: 'k', outcome: 'failed', status: 500, model: 'm1' });
  recordUsage({ key: 'k', outcome: 'client_aborted', status: 200, model: 'm2' });
  const s = summarizeByKey();
  const k = s.keys.find((x) => x.key === 'k');
  assert.ok(k);
  assert.equal(k.requests, 3);
  assert.equal(k.ok, 1);
  assert.equal(k.failed, 1);
  assert.equal(k.aborted, 1);
  assert.equal(k.inputTokens, 10);
  assert.equal(k.outputTokens, 5);
  assert.equal(k.cachedTokens, 2);
  assert.equal(k.avgDurationMs, 33); // 100ms / 3 条
  assert.equal(k.byModel.length, 2);
  assert.equal(s.totals.requests, 3);
});

test('queryRecords 支持过滤与分页', () => {
  resetUsage();
  for (let i = 0; i < 5; i++) {
    recordUsage({ key: i < 3 ? 'k1' : 'k2', endpoint: '/v1/chat/completions', status: 200, outcome: 'ok', model: 'm' });
  }
  assert.equal(queryRecords({ key: 'k1' }).total, 3);
  assert.equal(queryRecords({ key: 'k2' }).total, 2);
  const page = queryRecords({ limit: 2, offset: 2 });
  assert.equal(page.total, 5);
  assert.equal(page.records.length, 2);
  assert.equal(page.offset, 2);
  assert.equal(queryRecords({ outcome: 'failed' }).total, 0);
  // 越界 offset 返回空页但 total 仍准确
  const beyond = queryRecords({ limit: 2, offset: 99 });
  assert.equal(beyond.total, 5);
  assert.equal(beyond.records.length, 0);
});

test('effort 与 costUsd 的默认值与透传', () => {
  resetUsage();
  recordUsage({ key: 'k', status: 200, outcome: 'ok', effort: 'high', costUsd: 0.00123 });
  recordUsage({ key: 'k', status: 200, outcome: 'ok' });
  const { records } = queryRecords({ limit: 10 });
  assert.equal(records[0].effort, '');
  assert.equal(records[0].costUsd, null);
  assert.equal(records[1].effort, 'high');
  assert.equal(records[1].costUsd, 0.00123);
});

test('summarizeByKey 聚合费用并统计未定价条数', () => {
  resetUsage();
  recordUsage({ key: 'k', outcome: 'ok', status: 200, model: 'm1', costUsd: 0.001 });
  recordUsage({ key: 'k', outcome: 'ok', status: 200, model: 'm1', costUsd: 0.002 });
  recordUsage({ key: 'k', outcome: 'ok', status: 200, model: 'm2', costUsd: null });
  const s = summarizeByKey();
  const k = s.keys.find((x) => x.key === 'k')!;
  assert.equal(k.costUsd, 0.003);
  assert.equal(k.unpricedRequests, 1);
  assert.equal(k.byModel.find((m) => m.model === 'm1')!.costUsd, 0.003);
  assert.equal(k.byModel.find((m) => m.model === 'm2')!.unpricedRequests, 1);
  assert.equal(s.totals.costUsd, 0.003);
  assert.equal(s.totals.unpricedRequests, 1);
});

test('queryRecords 的 summary 覆盖全部匹配项而非当前页', () => {
  resetUsage();
  for (let i = 0; i < 5; i++) {
    recordUsage({
      key: 'k', outcome: 'ok', status: 200, costUsd: 0.001,
      inputTokens: 10, outputTokens: 3,
    });
  }
  const page = queryRecords({ limit: 2 });
  assert.equal(page.records.length, 2);
  assert.equal(page.summary.pricedRecords, 5);
  assert.ok(Math.abs(page.summary.costUsd - 0.005) < 1e-12);
  // token 合计同样覆盖全部 5 条，不是只算当前页的 2 条
  assert.equal(page.summary.inputTokens, 50);
  assert.equal(page.summary.outputTokens, 15);
});

test('costOf resolver 回填 null 费用且不改动原记录', () => {
  resetUsage();
  recordUsage({ key: 'k', outcome: 'ok', status: 200, model: 'm', costUsd: null });
  const resolver = (r: { costUsd: number | null; model: string }) =>
    (r.costUsd == null && r.model === 'm' ? 0.0042 : r.costUsd);
  const { records, summary } = queryRecords({}, resolver);
  assert.equal(records[0].costUsd, 0.0042);
  assert.equal(summary.costUsd, 0.0042);
  assert.equal(summary.unpricedRecords, 0);
  // 原记录仍是 null —— frozen 对象未被改写，回填只作用于返回的副本
  assert.equal(queryRecords({}).records[0].costUsd, null);
});

test('summarizeByKey 的 resolver 同样用于 key / model / totals', () => {
  resetUsage();
  recordUsage({ key: 'k', outcome: 'ok', status: 200, model: 'm', costUsd: null });
  const s = summarizeByKey({ costOf: () => 0.007 });
  assert.equal(s.totals.costUsd, 0.007);
  assert.equal(s.keys[0].costUsd, 0.007);
  assert.equal(s.keys[0].byModel[0].costUsd, 0.007);
  assert.equal(s.totals.unpricedRequests, 0);
});

test('recalcCosts 重算落后版本的记录并写回口径版本', () => {
  resetUsage();
  recordUsage({ key: 'k', outcome: 'ok', status: 200, model: 'm', costUsd: 0.001 });
  assert.equal(queryRecords({}).records[0].costVersion, 0);   // 未标注口径
  const changed = recalcCosts(999, () => 0.5);
  assert.equal(changed, 1);
  const after = queryRecords({}).records[0];
  assert.equal(after.costUsd, 0.5);
  assert.equal(after.costVersion, 999);
  // 同口径再跑不应产生变化（也不触发写盘）
  assert.equal(recalcCosts(999, () => 0.9), 0);
  assert.equal(queryRecords({}).records[0].costUsd, 0.5);
});

test('recalcCosts 对模型已下架的记录置 null，不保留错误旧值', () => {
  resetUsage();
  recordUsage({ key: 'k', outcome: 'ok', status: 200, model: 'gone', costUsd: 0.001 });
  recalcCosts(999, () => null);
  const r = queryRecords({}).records[0];
  assert.equal(r.costUsd, null);
  assert.equal(r.costVersion, 999);   // 版本仍推进，避免每次启动重复重算
});

test('recalcCosts 逐条独立计算，不因单条失败影响其余', () => {
  resetUsage();
  recordUsage({ key: 'k', outcome: 'ok', status: 200, model: 'good', costUsd: 0.001 });
  recordUsage({ key: 'k', outcome: 'ok', status: 200, model: 'bad', costUsd: 0.001 });
  recalcCosts(999, (r) => (r.model === 'good' ? 0.42 : null));
  const recs = queryRecords({}).records;
  assert.equal(recs[0].costUsd, null);     // 最新在前：bad
  assert.equal(recs[1].costUsd, 0.42);     // good
});

// ── 按月统计 ─────────────────────────────────────────
// recordUsage 的 ts 取当前时间，无法直接构造历史月份，故用子进程模式不可行；
// 这里直接验证纯函数 monthKeyOf / listAvailableMonths 的边界，以及 summarizeByMonth
// 对非法与超窗月份的拒绝行为。
test('monthKeyOf 按 UTC 取月份键', () => {
  assert.equal(monthKeyOf(new Date('2026-11-30T23:59:59Z')), '2026-11');
  assert.equal(monthKeyOf(new Date('2026-12-01T00:00:00Z')), '2026-12');
  assert.equal(monthKeyOf(new Date('2026-01-05T12:00:00Z')), '2026-01');
});

test('listAvailableMonths 包含当前月且最多 12 个，倒序', () => {
  const now = new Date('2026-11-15T00:00:00Z');
  const months = listAvailableMonths(now);
  assert.ok(months.includes('2026-11'), '当前月必须在列表里');
  assert.ok(months.length <= 12, `最多 12 个月，实际 ${months.length}`);
  // 倒序：每一项都不大于前一项
  for (let i = 1; i < months.length; i++) assert.ok(months[i] < months[i - 1]);
  // 一年前的同月不在窗口内
  assert.equal(months.includes('2025-11'), false);
});

test('summarizeByMonth 拒绝非法月份与超窗月份', () => {
  const now = new Date('2026-11-15T00:00:00Z');
  assert.equal(summarizeByMonth('bad', { now }), null);
  assert.equal(summarizeByMonth('2026-13', { now }), null);
  assert.equal(summarizeByMonth('2026-11-01', { now }), null);
  // 13 个月前：超出窗口
  assert.equal(summarizeByMonth('2025-10', { now }), null);
});

test('summarizeByMonth 汇总当月记录且不串月', () => {
  resetUsage();
  // 直接写入环形缓冲不便，这里退而验证区间逻辑：当前月记录被计入，非法月份被拒绝
  recordUsage({ key: 'k', outcome: 'ok', status: 200, model: 'm', costUsd: 0.5 });
  const now = new Date();
  const cur = monthKeyOf(now);
  const s = summarizeByMonth(cur, { now });
  assert.ok(s);
  assert.equal(s.month, cur);
  assert.equal(s.totals.requests, 1);
  assert.equal(s.totals.costUsd, 0.5);
  // 上个月的区间不应包含这条记录
  const prev = monthKeyOf(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1)));
  const prevS = summarizeByMonth(prev, { now });
  assert.ok(prevS);
  assert.equal(prevS.totals.requests, 0);
});

test('records 为不可变对象', () => {
  resetUsage();
  const rec = recordUsage({ key: 'k', status: 200, outcome: 'ok' });
  assert.throws(() => { (rec as { key: string }).key = 'x'; }, TypeError);
});
