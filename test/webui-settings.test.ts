import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';

test('UI 设置接口与服务器磁盘持久化', async (t) => {
  // node:test 按文件隔离进程；在 import 前切换目录并禁用真实日志写入。
  const cwd = process.cwd();
  const dir = mkdtempSync(join(tmpdir(), 'cc-webui-settings-'));
  process.chdir(dir);
  process.env.CC_USAGE_PERSIST_FILE = '';
  process.env.CC_ADMIN_TOKEN = 'test-admin';
  process.env.LOG_FILE = join(dir, 'test.log');
  const { handleWebUiRoute } = await import('../src/webui/routes.ts');
  const { recordUsage, resetUsage } = await import('../src/metrics.ts');
  const server = createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://localhost');
    handleWebUiRoute(req, res, url).then((handled) => {
      if (!handled) { res.writeHead(404); res.end(); }
    }).catch(() => { res.writeHead(500); res.end(); });
  });
  t.after(async () => {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    process.chdir(cwd);
    rmSync(dir, { recursive: true, force: true });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}`;
  const file = join(dir, 'data', 'webui-settings.json');
  const headers = { 'x-admin-token': 'test-admin', 'Content-Type': 'application/json' };
  const request = (init: RequestInit = {}) =>
    fetch(`${base}/api/admin/ui/settings`, { ...init, headers: { ...headers, ...init.headers } });

  await t.test('要求管理请求头，不接受 URL 凭证', async () => {
    for (const method of ['GET', 'POST']) {
      const res = await fetch(`${base}/api/admin/ui/settings?token=test-admin`, { method });
      assert.equal(res.status, 401);
      await res.text();
    }
  });

  await t.test('缺省开启，响应禁止缓存', async () => {
    const res = await request();
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await res.json(), { autoRefresh: true });
  });

  await t.test('关闭与开启均落盘，新进程读取同一设置', async () => {
    const moduleUrl = new URL('../src/webui/settings.ts', import.meta.url).href;
    for (const autoRefresh of [false, true, false]) {
      const res = await request({ method: 'POST', body: JSON.stringify({ autoRefresh }) });
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), { autoRefresh });
      assert.deepEqual(JSON.parse(readFileSync(file, 'utf-8')), { autoRefresh });
      const output = execFileSync(process.execPath, ['--input-type=module', '-e', `
        const { readUiSettings } = await import(${JSON.stringify(moduleUrl)});
        process.stdout.write(JSON.stringify(readUiSettings()));
      `], { cwd: dir, encoding: 'utf-8', timeout: 10000 });
      assert.deepEqual(JSON.parse(output), { autoRefresh });
    }
  });

  await t.test('非法 JSON、字段与类型不覆盖已保存设置', async () => {
    for (const body of ['{', 'null', '[]', '{}', '{"autoRefresh":"false"}', '{"autoRefresh":true,"extra":1}']) {
      const res = await request({ method: 'POST', body });
      assert.equal(res.status, 400);
      await res.text();
    }
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf-8')), { autoRefresh: false });
  });

  await t.test('拒绝其他方法、非 JSON 和跨站写入', async () => {
    for (const [init, status] of [
      [{ method: 'DELETE' }, 405],
      [{ method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: '{"autoRefresh":true}' }, 415],
      [{ method: 'POST', headers: { Origin: 'https://other.invalid' }, body: '{"autoRefresh":true}' }, 403],
    ] as const) {
      const res = await request(init);
      assert.equal(res.status, status);
      await res.text();
    }
  });

  await t.test('坏文件明确报错，写失败不伪报成功', async () => {
    writeFileSync(file, '{');
    const read = await request();
    assert.equal(read.status, 500);
    await read.text();
    rmSync(file);
    mkdirSync(file);
    const write = await request({ method: 'POST', body: '{"autoRefresh":true}' });
    assert.equal(write.status, 500);
    await write.text();
    rmSync(file, { recursive: true });
  });

  await t.test('模型来源覆盖全部日志，不受 records 的筛选与分页限制', async () => {
    resetUsage();
    recordUsage({ key: 'k1', model: 'model-b', outcome: 'ok', status: 200 });
    recordUsage({ key: 'k1', model: 'model-a', outcome: 'failed', status: 500 });
    recordUsage({ key: 'k2', model: 'model-b', outcome: 'ok', status: 200 });
    const filtered = await fetch(`${base}/api/admin/usage/records?key=k1&model=model-b&limit=1`, { headers });
    const page = await filtered.json() as { total: number; records: { model: string }[] };
    assert.equal(page.total, 1);
    assert.equal(page.records[0].model, 'model-b');
    const res = await fetch(`${base}/api/admin/usage/summary`, { headers });
    const summary = await res.json() as { keys: { byModel: { model: string }[] }[] };
    const models = [...new Set(summary.keys.flatMap((k) => k.byModel.map((m) => m.model)))].sort();
    assert.deepEqual(models, ['model-a', 'model-b']);
  });
});
