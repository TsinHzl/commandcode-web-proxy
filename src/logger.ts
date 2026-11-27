/**
 * 日志输出：控制台 + 可选文件追加。
 */
import { appendFileSync } from 'node:fs';
import { CFG } from './config.ts';

export type LogLevel = 'info' | 'warn' | 'error' | 'debug';

export function log(level: LogLevel | string, msg: string, data?: Record<string, unknown>): void {
  const line = `[${new Date().toISOString()}] [${level}] ${msg}${data ? ' ' + JSON.stringify(data) : ''}`;
  console.log(line);
  if (CFG.logFile) {
    try { appendFileSync(CFG.logFile, line + '\n', 'utf-8'); } catch {}
  }
}

// 把上游错误体摘要成单行，便于日志排查。
// 之前 CC API error 只记 status，不记 body —— 遇到 400 只能靠猜（问题来源见 hk_sji 排查）。
// 截断到 500 字符，避免异常大的 body 刷爆日志；同时压掉换行，保证一条日志一行。
export function summarizeUpstreamError(text: unknown, limit = 500): string {
  if (!text) return '';
  const flat = String(text).replace(/\s+/g, ' ').trim();
  return flat.length > limit ? flat.slice(0, limit) + '…(' + (flat.length - limit) + ' more)' : flat;
}
