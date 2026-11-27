import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';

// 持久化配置（路径、容量）在 config.ts / metrics.ts 模块加载时一次性求值，
// 且 config.ts 会被 Node 模块缓存复用 —— 同一进程内无法切换配置。
// 因此每个场景都在独立子进程里跑：环境变量注入 → import → 执行 → 输出 JSON。

const dir = mkdtempSync(join(tmpdir(), 'cc-usage-persist-'));
const file = join(dir, 'usage.ndjson');
const METRICS_URL = pathToFileURL(join(import.meta.dirname, '..', 'src', 'metrics.ts')).href;

process.on('exit', () => { try { rmSync(dir, { recursive: true, force: true }); } catch {} });

interface ChildOptions {
  maxRecords: number;
  persistFile: string;
  script: string;
}

/** 在子进程里执行脚本，返回其 stdout 解析出的 JSON。 */
function runInChild<T = unknown>({ maxRecords, persistFile, script }: ChildOptions): T {
  // metrics.ts 的回灌 / 压缩日志走 console.log，会污染 stdout 里的 JSON —— 先静默。
  const code = `
    console.log = () => {};
    const m = await import(${JSON.stringify(METRICS_URL)});
    const out = await (async () => { ${script} })();
    process.stdout.write(JSON.stringify(out));
  `;
  const stdout = execFileSync(process.execPath, ['--input-type=module', '-e', code], {
    env: {
      ...process.env,
      CC_USAGE_MAX_RECORDS: String(maxRecords),
      CC_USAGE_PERSIST_FILE: persistFile,
    },
    encoding: 'utf-8',
  });
  return JSON.parse(stdout) as T;
}

test('写入后文件有对应行，重新加载可回灌', () => {
  rmSync(file, { force: true });
  runInChild({
    maxRecords: 5, persistFile: file, script: `
      m.recordUsage({ key: 'k1', endpoint: '/v1/messages', status: 200, outcome: 'ok', effort: 'high', costUsd: 0.001 });
      m.recordUsage({ key: 'k2', endpoint: '/v1/chat/completions', status: 200, outcome: 'ok' });
      return null;
    `,
  });

  const lines = readFileSync(file, 'utf-8').trim().split('\n');
  assert.equal(lines.length, 2);
  assert.equal(JSON.parse(lines[0]).effort, 'high');
  assert.equal(JSON.parse(lines[0]).costUsd, 0.001);

  // 新进程从文件回灌
  const r = runInChild<{
    total: number;
    records: Array<{ key: string; effort: string }>;
    persist: { state: string; file: string };
  }>({
    maxRecords: 5, persistFile: file, script: `
      const { records, total } = m.queryRecords({ limit: 10 });
      return { total, records: records.map((x) => ({ key: x.key, effort: x.effort })), persist: m.getPersistStatus() };
    `,
  });
  assert.equal(r.total, 2);
  assert.equal(r.records[0].key, 'k2');   // 最新在前
  assert.equal(r.records[1].effort, 'high');
  assert.equal(r.persist.state, 'active');
  assert.equal(r.persist.file, file);
});

test('超过 maxRecords 时只保留最新的，且文件被压缩', () => {
  rmSync(file, { force: true });
  runInChild({
    maxRecords: 3, persistFile: file, script: `
      for (let i = 1; i <= 8; i++) m.recordUsage({ key: 'k' + i, endpoint: '/v1/x', status: 200, outcome: 'ok' });
      return null;
    `,
  });

  // 容量 3、压缩阈值 6：文件行数不会超过 maxRecords×2
  const lines = readFileSync(file, 'utf-8').trim().split('\n');
  assert.ok(lines.length <= 6, `文件行数应被压缩，实际 ${lines.length}`);

  const r = runInChild<{ keys: string[] }>({
    maxRecords: 3, persistFile: file, script: `
      const { records } = m.queryRecords({ limit: 10 });
      return { keys: records.map((x) => x.key) };
    `,
  });
  assert.equal(r.keys.length, 3);
  assert.equal(r.keys[0], 'k8');
  assert.equal(r.keys[2], 'k6');
});

test('文件行数超过容量时回灌只保留最新的（环形满分支）', () => {
  // 直接手写一个超出容量的文件，绕开压缩逻辑，专门验证 pushRestored 的淘汰路径
  rmSync(file, { force: true });
  const rows: string[] = [];
  for (let i = 1; i <= 10; i++) {
    rows.push(JSON.stringify({ ts: new Date(1700000000000 + i * 1000).toISOString(), key: 'k' + i, endpoint: '/v1/x', status: 200, outcome: 'ok' }));
  }
  writeFileSync(file, rows.join('\n') + '\n', 'utf-8');

  const r = runInChild<{ keys: string[]; count: number }>({
    maxRecords: 3, persistFile: file, script: `
      const { records } = m.queryRecords({ limit: 10 });
      return { keys: records.map((x) => x.key), count: m.getRecordCount() };
    `,
  });
  assert.equal(r.count, 3);
  assert.deepEqual(r.keys, ['k10', 'k9', 'k8']);   // 最新在前，且只留最后 3 条
});

test('损坏行被跳过，不影响其余记录回灌', () => {
  rmSync(file, { force: true });
  runInChild({
    maxRecords: 5, persistFile: file, script: `
      m.recordUsage({ key: 'good1', endpoint: '/v1/x', status: 200, outcome: 'ok' });
      return null;
    `,
  });
  // 模拟进程被 SIGKILL 时的半行写入 + 人工编辑损坏
  writeFileSync(file, readFileSync(file, 'utf-8') + '{"key":"broken",\n', 'utf-8');

  const r = runInChild<{ keys: string[] }>({
    maxRecords: 5, persistFile: file, script: `
      const { records } = m.queryRecords({ limit: 10 });
      return { keys: records.map((x) => x.key) };
    `,
  });
  assert.deepEqual(r.keys, ['good1']);
});

test('persistFile 为空串时完全走内存', () => {
  rmSync(file, { force: true });
  const r = runInChild<{ persist: { state: string }; count: number }>({
    maxRecords: 5, persistFile: '', script: `
      m.recordUsage({ key: 'mem', endpoint: '/v1/x', status: 200, outcome: 'ok' });
      return { persist: m.getPersistStatus(), count: m.getRecordCount() };
    `,
  });
  assert.equal(existsSync(file), false);
  assert.equal(r.persist.state, 'off');
  assert.equal(r.count, 1);
});

test('压缩失败后停用持久化，文件不再增长（回归：目录只读但文件可追加）', (t) => {
  // root 无视目录权限，chmod 555 无法制造 EACCES，本用例会假失败
  if (typeof process.getuid === 'function' && process.getuid() === 0) {
    t.skip('root 下无法用 chmod 模拟只读目录');
    return;
  }
  const roDir = mkdtempSync(join(tmpdir(), 'cc-usage-ro-'));
  const roFile = join(roDir, 'usage.ndjson');
  try {
    // 先正常写入超过阈值，触发一次成功压缩，让文件存在且可追加
    runInChild({
      maxRecords: 2, persistFile: roFile, script: `
        for (let i = 1; i <= 4; i++) m.recordUsage({ key: 'k' + i, endpoint: '/v1/x', status: 200, outcome: 'ok' });
        return null;
      `,
    });
    const linesAfterFirst = readFileSync(roFile, 'utf-8').trim().split('\n').length;

    // 目录设为只读：追加到已存在文件仍可（writeSync 不需目录写权限），
    // 但压缩需要新建 tmp 文件 → EACCES。修复前会每条记录都重试压缩并无限增长。
    execFileSync('chmod', ['555', roDir]);
    const r = runInChild<{ persist: { state: string; file: string }; count: number }>({
      maxRecords: 2, persistFile: roFile, script: `
        for (let i = 1; i <= 10; i++) m.recordUsage({ key: 'x' + i, endpoint: '/v1/x', status: 200, outcome: 'ok' });
        return { persist: m.getPersistStatus(), count: m.getRecordCount() };
      `,
    });

    // 持久化已降级，但内存缓冲仍正常工作
    assert.equal(r.persist.state, 'disabled');
    assert.equal(r.persist.file, roFile);
    assert.equal(r.count, 2);

    // 文件不再随请求增长（只有压缩失败前的少量追加，绝不会到 14 行）
    const linesAfter = readFileSync(roFile, 'utf-8').trim().split('\n').length;
    assert.ok(linesAfter < linesAfterFirst + 10, `文件不应无界增长：${linesAfterFirst} → ${linesAfter}`);
    // tmp 半成品必须被清理
    assert.equal(existsSync(`${roFile}.tmp`), false);
  } finally {
    try { execFileSync('chmod', ['755', roDir]); } catch {}
    try { rmSync(roDir, { recursive: true, force: true }); } catch {}
  }
});

test('resetUsage 同时清空文件，避免旧记录在下次启动被回灌', () => {
  rmSync(file, { force: true });
  const r = runInChild<{ beforeReset: boolean; count: number }>({
    maxRecords: 5, persistFile: file, script: `
      m.recordUsage({ key: 'k', endpoint: '/v1/x', status: 200, outcome: 'ok' });
      const beforeReset = (await import('node:fs')).existsSync(${JSON.stringify(file)});
      m.resetUsage();
      return { beforeReset, count: m.getRecordCount() };
    `,
  });
  assert.equal(r.beforeReset, true);
  assert.equal(existsSync(file), false);
  assert.equal(r.count, 0);
});
