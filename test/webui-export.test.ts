import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';

// metrics 的容量与持久化路径在模块加载时求值：必须先关闭落盘，否则 resetUsage 会删掉仓库里真实的 data/usage.ndjson
process.env.CC_USAGE_PERSIST_FILE = '';
process.env.CC_ADMIN_TOKEN = 'test-admin';
// 进程时区故意设成非 UTC+8：导出时间列必须不受影响
process.env.TZ = 'America/New_York';
const { recordUsage, resetUsage } = await import('../src/metrics.ts');
const { recordsToCsv } = await import('../src/webui/export.ts');
const { handleWebUiRoute } = await import('../src/webui/routes.ts');

const HEADER = 'time_cst,api_key,endpoint,model,effort,stream,status,outcome,input_tokens,output_tokens,cached_tokens,cost_usd,duration_ms,client_ip,user_agent,error';
const CST_OFFSET_MS = 8 * 3600_000;

/** 去掉 BOM 后按 CRLF 拆行。 */
function lines(csv: string): string[] {
  assert.equal(csv.charCodeAt(0), 0xfeff, '应以 BOM 开头，Excel 才能识别 UTF-8 中文');
  return csv.slice(1).split('\r\n').filter((l) => l !== '');
}

test('recordsToCsv：表头、UTC+8 时间列与字段转义', () => {
  resetUsage();
  const rec = recordUsage({
    key: 'user_abcdefg…hijk', endpoint: '/v1/messages', model: 'deepseek-v4.1-flash', effort: 'max',
    stream: true, status: 200, outcome: 'ok', inputTokens: 32131, outputTokens: 245, cachedTokens: 30720,
    costUsd: 0.000843, durationMs: 3330, clientIp: '219.143.129.107', userAgent: 'claude-cli/2.1.231 (external, cli)',
  });
  const csv = recordsToCsv({});
  assert.ok(csv.endsWith('\r\n'), 'CRLF 行尾');
  const rows = lines(csv);
  assert.equal(rows.length, 2);
  assert.equal(rows[0], HEADER);
  const cst = new Date(Date.parse(rec.ts) + CST_OFFSET_MS).toISOString().slice(0, 19).replace('T', ' ');
  assert.equal(
    rows[1],
    `${cst},user_abcdefg…hijk,/v1/messages,deepseek-v4.1-flash,max,true,200,ok,32131,245,30720,0.000843,3330,219.143.129.107,"claude-cli/2.1.231 (external, cli)",`,
  );
});

test('recordsToCsv：公式注入防护只作用于文本列，数字列原样输出', () => {
  resetUsage();
  recordUsage({ key: 'k', model: '=HYPERLINK("http://evil")', userAgent: 'a,b"c', error: '+1', outcome: 'failed', status: 500 });
  const row = lines(recordsToCsv({}, () => -0.5))[1];
  assert.ok(row.includes(`"'=HYPERLINK(""http://evil"")"`), row);
  assert.ok(row.includes('"a,b""c"'), row);
  assert.ok(row.endsWith(`,"'+1"`), row);
  assert.ok(row.includes(',-0.500000,'), '负数费用不能被前置单引号');
});

test('recordsToCsv：筛选、未定价留空、费用回填与最新在前', () => {
  resetUsage();
  recordUsage({ key: 'k1', model: 'm', costUsd: 0.5 });
  recordUsage({ key: 'k2', model: 'm', costUsd: null });
  recordUsage({ key: 'k1', model: 'm', costUsd: null });
  const all = lines(recordsToCsv({}));
  assert.equal(all.length, 4);
  assert.ok(all[1].includes(',k1,'), '最新在前');
  assert.equal(all[1].split(',')[11], '');        // 第三条写入的 k1 记录：未定价
  assert.equal(all[3].split(',')[11], '0.500000');
  const k1 = lines(recordsToCsv({ key: 'k1' }, () => 0.25));
  assert.equal(k1.length, 3);
  assert.equal(k1[1].split(',')[11], '0.250000');  // costOf 回填与分页接口同口径
  assert.equal(k1[2].split(',')[11], '0.250000');
});

test('recordsToCsv：无匹配时只含表头', () => {
  resetUsage();
  const csv = recordsToCsv({ key: 'nope' });
  assert.deepEqual(lines(csv), [HEADER]);
  assert.ok(csv.endsWith('\r\n'));
});

test('GET /api/admin/usage/export', async (t) => {
  resetUsage();
  recordUsage({ key: 'user_abcdefgh…ijkl', model: 'm', costUsd: 1, status: 200, outcome: 'ok' });
  const server = createServer((req, res) => {
    handleWebUiRoute(req, res, new URL(req.url || '/', 'http://localhost')).then((handled) => {
      if (!handled) { res.writeHead(404); res.end(); }
    }).catch(() => { res.writeHead(500); res.end(); });
  });
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}/api/admin/usage/export`;

  await t.test('要求管理请求头，不接受 URL 凭证', async () => {
    for (const url of [base, `${base}?token=test-admin`]) {
      const res = await fetch(url);
      assert.equal(res.status, 401);
      await res.text();
    }
  });

  await t.test('附件响应头、禁止缓存、按筛选导出', async () => {
    const res = await fetch(`${base}?key=${encodeURIComponent('user_abcdefgh…ijkl')}`, { headers: { 'x-admin-token': 'test-admin' } });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'text/csv; charset=utf-8');
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.match(res.headers.get('content-disposition') || '', /^attachment; filename="usage-logs-\d{4}-\d{2}-\d{2}-\d{2}-\d{2}-\d{2}\.csv"$/);
    // fetch 的 res.text() 会按规范剥掉 BOM，必须看原始字节才能证明 BOM 确实发出了
    const bytes = new Uint8Array(await res.arrayBuffer());
    assert.deepEqual([...bytes.slice(0, 3)], [0xef, 0xbb, 0xbf], '响应应以 UTF-8 BOM 开头');
    const rows = lines(new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes));
    assert.equal(rows.length, 2);
    assert.equal(rows[0], HEADER);
    assert.ok(rows[1].includes(',user_abcdefgh…ijkl,'));
  });
});
