/**
 * 通用工具函数。
 */
import crypto from 'node:crypto';

export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export function nowUnix(): number {
  return Math.floor(Date.now() / 1000);
}

export function getDateStr(): string {
  return new Date().toISOString().slice(0, 10);
}

// CLI 的 slug 规则：对**完整工作目录**做 slugify（@sindresorhus/slugify），空则 "root"，无随机后缀；
// 同一个 slug 也是 CLI 本地会话目录名。所以 slug 与 config.workingDir 同源：slug = slugify(workingDir)。
export function slugifyProjectPath(p: unknown): string {
  const s = String(p || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return s || 'root';
}

export function generateTraceparent(): string {
  const traceId = crypto.randomBytes(16).toString('hex');
  const parentId = crypto.randomBytes(8).toString('hex');
  return `00-${traceId}-${parentId}-01`;
}

export function tryParseJSON(str: string): Record<string, unknown> {
  try {
    return JSON.parse(str) as Record<string, unknown>;
  } catch {
    return {};
  }
}

// CC 线上信封的 threadId 只接受合法 UUID —— 对应 CLI 的 toWireThreadId：
// uuid.safeParse 失败即返回 undefined，该键随之被 JSON.stringify 丢弃。
// 非 UUID 的 session 值一律不发，避免上游看到真 CLI 永远不会产生的 threadId。
export function isWireUuid(v: unknown): v is string {
  return typeof v === 'string'
    && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
}
