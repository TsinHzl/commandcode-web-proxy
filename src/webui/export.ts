/**
 * 使用日志 CSV 导出（借鉴 kiro2cc-proxy 的 usage/export.rs）。
 *
 * 与分页接口的差异：不分页，导出筛选范围内仍留存于环形缓冲的全部记录（上限即 usageMaxRecords）。
 * 整份文本在内存同步拼好再写出，不走分块流式：那会引入「遍历期间环形缓冲被并发改写」的游标一致性问题
 * 与 waitDrain 背压处理。代价要写准（默认 20 万条实测）：UTF-8 文本约 35MB，但行数组与 join 结果都是
 * V8 two-byte 字符串（脱敏 key 必含 `…`），堆峰值 +170MB 左右；事件循环阻塞约 0.4~0.5s，期间在途流式转发停摆。
 * 管理员手动触发的低频操作，这个代价可接受；usageMaxRecords 调到 100 万时按 ×5 放大，调大前先掂量。
 */
import type http from 'node:http';
import { forEachMatch } from '../metrics.ts';
import type { CostResolver, UsageFilters, UsageRecord } from '../metrics.ts';

/** 固定 UTC+8 偏移：不读进程时区，Docker 默认 UTC 不能让同一记录导出成另一个时间。 */
const CST_OFFSET_MS = 8 * 3600_000;

/** 北京时间 `YYYY-MM-DD HH:MM:SS`（Excel 可直接识别为日期；带 T / Z 的 ISO 会被当成文本）。 */
function cstTime(iso: string): string {
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? '' : new Date(ms + CST_OFFSET_MS).toISOString().slice(0, 19).replace('T', ' ');
}

/**
 * 单元格来源：
 * - raw：数字 / 时间 / 服务端枚举，原样输出
 * - text：来自客户端或上游的自由文本，需做 CSV 公式注入防护
 */
type CellKind = 'raw' | 'text';

/** 一列的定义：表头与取值放在同一处，避免表头与数据行错位。列顺序即 CSV 列顺序，与页面表格一致。 */
interface Column {
  readonly name: string;
  readonly kind: CellKind;
  readonly value: (rec: UsageRecord, cost: number | null) => string;
}

const COLUMNS: readonly Column[] = [
  { name: 'time_cst', kind: 'raw', value: (r) => cstTime(r.ts) },
  { name: 'api_key', kind: 'text', value: (r) => r.key },
  { name: 'endpoint', kind: 'text', value: (r) => r.endpoint },
  { name: 'model', kind: 'text', value: (r) => r.model },
  { name: 'effort', kind: 'text', value: (r) => r.effort },
  { name: 'stream', kind: 'raw', value: (r) => String(r.stream) },
  { name: 'status', kind: 'raw', value: (r) => (r.status ? String(r.status) : '') },
  { name: 'outcome', kind: 'raw', value: (r) => r.outcome },
  // input_tokens 含缓存命中（CC 的 usage.inputTokens 口径），与页面「输入」列一致
  { name: 'input_tokens', kind: 'raw', value: (r) => String(r.inputTokens) },
  { name: 'output_tokens', kind: 'raw', value: (r) => String(r.outputTokens) },
  { name: 'cached_tokens', kind: 'raw', value: (r) => String(r.cachedTokens) },
  // 6 位小数：覆盖单次请求的最小量级，又避免浮点噪声；未定价留空而不是「-」，否则 Excel 会把整列当文本
  { name: 'cost_usd', kind: 'raw', value: (_, cost) => (cost == null ? '' : cost.toFixed(6)) },
  { name: 'duration_ms', kind: 'raw', value: (r) => (r.durationMs ? String(r.durationMs) : '') },
  { name: 'client_ip', kind: 'text', value: (r) => r.clientIp },
  { name: 'user_agent', kind: 'text', value: (r) => r.userAgent },
  { name: 'error', kind: 'text', value: (r) => r.error },
];

/**
 * 渲染一个 CSV 字段（RFC 4180 转义）。
 * text 列以 `= + - @ \t \r` 开头时前置单引号：model / user_agent / error 直接交给 Excel / WPS 打开会被当作公式执行。
 */
function field(value: string, kind: CellKind): string {
  const guard = kind === 'text' && /^[=+\-@\t\r]/.test(value);
  if (!guard && !/[",\r\n]/.test(value)) return value;
  return `"${guard ? "'" : ''}${value.replaceAll('"', '""')}"`;
}

/**
 * 筛选范围内的全部记录渲染为 CSV 文本（UTF-8 带 BOM、CRLF 换行、最新在前）。
 * 无匹配时只含表头。`costOf` 与分页接口同口径：costUsd 为 null 的记录按记录时刻回填。
 */
export function recordsToCsv(filters: UsageFilters = {}, costOf?: CostResolver): string {
  const rows: string[] = [COLUMNS.map((c) => c.name).join(',')];
  forEachMatch(filters, costOf, (rec, cost) => {
    rows.push(COLUMNS.map((c) => field(c.value(rec, cost), c.kind)).join(','));
  });
  // BOM 让 Excel 正确识别 UTF-8 中文，否则中文列会显示为乱码
  return String.fromCharCode(0xfeff) + rows.join('\r\n') + '\r\n';
}

/**
 * 以附件形式写出 CSV。文件名由当前北京时间拼成，只含数字与 `-`，不接收外部输入，避免注入响应头。
 * 内容是用户用量数据，禁止中间层缓存。
 */
export function sendCsv(res: http.ServerResponse, body: string): void {
  const stamp = new Date(Date.now() + CST_OFFSET_MS).toISOString().slice(0, 19).replace(/[T:]/g, '-');
  res.writeHead(200, {
    'Content-Type': 'text/csv; charset=utf-8',
    'Content-Disposition': `attachment; filename="usage-logs-${stamp}.csv"`,
    'Cache-Control': 'no-store',
  });
  res.end(body);
}
