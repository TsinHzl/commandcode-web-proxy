/**
 * 实例共享的 UI 偏好。与使用日志独立保存，不读写含凭证的 config.json。
 */
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import type http from 'node:http';
import { BodyTooLargeError, readBody, sendJSON } from '../http.ts';
import { log } from '../logger.ts';

interface UiSettings {
  autoRefresh: boolean;
}

const SETTINGS_FILE = resolve('data/webui-settings.json');

function isSettings(value: unknown): value is UiSettings {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    && Object.keys(value).length === 1
    && 'autoRefresh' in value && typeof value.autoRefresh === 'boolean';
}

export function readUiSettings(): UiSettings {
  let text: string;
  try {
    text = readFileSync(SETTINGS_FILE, 'utf-8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { autoRefresh: true };
    throw error;
  }
  const settings: unknown = JSON.parse(text);
  if (!isSettings(settings)) throw new Error('Invalid UI settings file');
  return settings;
}

function saveUiSettings(settings: UiSettings): void {
  mkdirSync(dirname(SETTINGS_FILE), { recursive: true });
  const temp = `${SETTINGS_FILE}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, JSON.stringify(settings) + '\n', { encoding: 'utf-8', flag: 'wx', mode: 0o600 });
    renameSync(temp, SETTINGS_FILE);
  } finally {
    try {
      rmSync(temp, { force: true });
    } catch (error) {
      log('warn', '清理 UI 设置临时文件失败', { code: (error as NodeJS.ErrnoException).code });
    }
  }
}

/** 鉴权由 routes.ts 统一执行；这里仅处理设置协议与磁盘读写。 */
export async function handleUiSettings(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'GET' && req.method !== 'POST') {
    res.setHeader('Allow', 'GET, POST');
    sendJSON(res, 405, { error: { message: 'Method not allowed', type: 'invalid_request_error' } });
    return;
  }

  let settings: UiSettings;
  if (req.method === 'POST') {
    // 现有服务允许跨域读取；新增写操作不允许其他网站借浏览器修改实例设置。
    const origin = req.headers.origin;
    if (origin && (!URL.canParse(origin) || new URL(origin).host !== req.headers.host)) {
      sendJSON(res, 403, { error: { message: 'Cross-origin settings write denied', type: 'invalid_request_error' } });
      return;
    }
    if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
      sendJSON(res, 415, { error: { message: 'Content-Type must be application/json', type: 'invalid_request_error' } });
      return;
    }
    let body: unknown;
    try {
      body = await readBody<unknown>(req);
    } catch (error) {
      sendJSON(res, error instanceof BodyTooLargeError ? 413 : 400, {
        error: { message: 'Invalid settings request body', type: 'invalid_request_error' },
      });
      return;
    }
    if (!isSettings(body)) {
      sendJSON(res, 400, { error: { message: 'Expected only autoRefresh: boolean', type: 'invalid_request_error' } });
      return;
    }
    settings = { autoRefresh: body.autoRefresh };
  } else {
    try {
      sendJSON(res, 200, readUiSettings());
    } catch (error) {
      log('error', '读取 UI 设置失败', { code: (error as NodeJS.ErrnoException).code || 'INVALID_SETTINGS' });
      sendJSON(res, 500, { error: { message: '读取自动刷新设置失败', type: 'server_error' } });
    }
    return;
  }

  try {
    saveUiSettings(settings);
    sendJSON(res, 200, settings);
  } catch (error) {
    log('error', '保存 UI 设置失败', { code: (error as NodeJS.ErrnoException).code });
    sendJSON(res, 500, { error: { message: '保存自动刷新设置失败', type: 'server_error' } });
  }
}
