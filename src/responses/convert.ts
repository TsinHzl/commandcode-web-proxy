/**
 * OpenAI Responses API（/v1/responses）⟷ 内部 Chat 格式的转换与响应构造。
 * 供 Codex 等使用 Responses 协议的客户端接入。代理仍是无状态转换层：
 * 把 input 翻译成内部 Chat 格式，复用同一套 CC 转发管线。
 * 不支持 previous_response_id / store（需要服务端保存会话，与无状态定位冲突），
 * 收到直接 400，避免静默降级成错误答案。
 */
import { randomUUID } from 'node:crypto';
import type http from 'node:http';
import { log } from '../logger.ts';
import { sendJSON } from '../http.ts';
import { normalizeUsage } from '../usage.ts';
import { nowUnix } from '../util.ts';
import type {
  OpenAIChatRequest,
  OpenAIContentPart,
  OpenAIMessage,
  OpenAITool,
  OpenAIToolCall,
  OpenAIToolChoice,
  UsageRef,
} from '../types.ts';

export interface ResponsesContentPart {
  type?: string;
  text?: string;
  image_url?: string | { url?: string };
  input_image?: string | { url?: string };
}

export interface ResponsesInputItem {
  type?: string;
  role?: string;
  content?: string | ResponsesContentPart[];
  summary?: Array<{ type?: string; text?: string }>;
  text?: string;
  call_id?: string;
  id?: string;
  name?: string;
  arguments?: string;
  output?: unknown;
}

export interface ResponsesTool {
  type?: string;
  name?: string;
  description?: string;
  parameters?: Record<string, unknown>;
}

export interface ResponsesRequest {
  model?: string;
  input?: string | ResponsesInputItem[];
  instructions?: string | ResponsesContentPart[] | null;
  previous_response_id?: string;
  max_output_tokens?: number | null;
  temperature?: number;
  top_p?: number;
  reasoning?: { effort?: string } | null;
  tool_choice?: string | { type?: string; name?: string };
  tools?: ResponsesTool[];
  parallel_tool_calls?: boolean;
  stream?: boolean;
}

export interface ResponsesEchoOptions {
  instructions?: string | ResponsesContentPart[] | null;
  max_output_tokens?: number | null;
  temperature?: number;
  top_p?: number;
  reasoning?: { effort?: string } | null;
  tool_choice?: string;
  tools?: ResponsesTool[];
  input?: unknown[];
  finishReason?: string;
}

export interface ResponsesOutputItem {
  type: 'reasoning' | 'message' | 'function_call';
  id: string;
  status?: string;
  role?: string;
  summary?: Array<{ type: 'summary_text'; text: string }>;
  content?: Array<{ type: 'output_text'; text: string; annotations: unknown[] }>;
  call_id?: string;
  name?: string;
  arguments?: string;
}

export interface ResponsesUsage {
  input_tokens: number;
  input_tokens_details: {
    cached_tokens: number;
    cache_write_tokens: number;
  };
  output_tokens: number;
  output_tokens_details: { reasoning_tokens: number };
  total_tokens: number;
}

export function responsesTextOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map(p => (p && typeof p === 'object' ? ((p as { text?: string }).text || '') : '')).join('');
}

/** `input_image` 部件（含省略 type 只带 image_url 的写法）。 */
export function isResponsesImagePart(part: unknown): part is ResponsesContentPart {
  return !!part && typeof part === 'object'
    && ((part as ResponsesContentPart).type === 'input_image' || (part as ResponsesContentPart).image_url !== undefined);
}

/** Responses 的图 → Chat 的 `image_url` 部件（对象形的 image_url，CC 侧读 `.url`）。 */
export function responsesImagePartsOf(parts: unknown): OpenAIContentPart[] {
  if (!Array.isArray(parts)) return [];
  return parts.filter(isResponsesImagePart).map((part): OpenAIContentPart | null => {
    const raw = part.image_url !== undefined ? part.image_url : part.input_image;
    const url = typeof raw === 'string' ? raw : (raw && raw.url) || '';
    return url ? { type: 'image_url', image_url: { url } } : null;
  }).filter((p): p is OpenAIContentPart => Boolean(p));
}

// data URL 图片：一段文本里超过这个长度的 data URL 就当成"图"，提出来单独发；小图留在文本里
const INLINE_IMAGE_MIN = 256 * 1024;
// 单张 data URL 上限：再大就不要了，只留一句占位说明（既撑爆上游窗口，也撑爆内存）
const MAX_TOOL_IMAGE_URL = 12 * 1024 * 1024;
const DATA_URL_RE = /data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]+/gi;

// 从一段文本里捞出体积可观的 data URL 图片，原地替换成 [image] 占位。
// 必要性：base64 一旦被上游按**文本**分词就极其昂贵 —— 真机实测单张 2.76MB 截图 ≈ 1.92M token。
export function extractInlineImages(text: unknown): { text: string; images: string[] } {
  const images: string[] = [];
  const stripped = String(text).replace(DATA_URL_RE, (url) => {
    if (url.length < INLINE_IMAGE_MIN) return url;          // 小图留文本，别把工具输出切碎
    if (url.length > MAX_TOOL_IMAGE_URL) return '[image omitted: too large]';
    images.push(url);
    return '[image]';
  });
  return { text: stripped, images };
}

// Responses 的 function_call_output.output 可能是字符串，也可能是内容块数组；后者能带图。
// Codex Desktop 的截图工具就是 [{type:'input_image', image_url:'data:image/png;base64,...'}]。
// 返回 { text, images }，images 为 data URL 字符串数组。
export function splitToolOutput(output: unknown): { text: string; images: string[] } {
  if (output === undefined || output === null) return { text: '', images: [] };
  const texts: string[] = [];
  const images: string[] = [];
  const pushText = (raw: unknown) => {
    const r = extractInlineImages(raw);
    if (r.text) texts.push(r.text);
    images.push(...r.images);
  };
  if (typeof output === 'string') {
    pushText(output);
  } else if (Array.isArray(output)) {
    for (const part of output) {
      if (!part) continue;
      const p = part as ResponsesContentPart;
      if (p.type === 'input_image' || p.type === 'image_url') {
        const url = typeof p.image_url === 'string' ? p.image_url : (p.image_url && p.image_url.url) || '';
        if (url.startsWith('data:')) {
          if (url.length <= MAX_TOOL_IMAGE_URL) images.push(url);
          else texts.push('[image omitted: too large]');
        } else if (url) {
          texts.push(`[image: ${url}]`);      // 外链图上游不认，只能留个说明
        }
      } else if (typeof p.text === 'string') {
        pushText(p.text);
      } else {
        pushText(JSON.stringify(part));       // 未知块保持原样，与旧行为一致
      }
    }
  } else {
    pushText(JSON.stringify(output));
  }
  return { text: texts.filter(Boolean).join('\n'), images };
}
// 单条请求内"工具截图"的总字节预算。工具截图会随每一轮请求全量重传，是内存与首字延迟的
// 头号杀手：真机实测一个 Codex 会话里 11 张截图 ≈5.5MB base64，配合 README 记录的内存放大
// ×5.1~7.4，把 1GB 的机器打到 global OOM（node anon-rss 532MB，内核把整机拖死）。
// 策略：从**最新**往回保留，预算内照发，超预算的老图替换成占位说明 —— 让模型知道有图被丢，
// 而不是以为历史里本来就没图。CC_MAX_TOOL_IMAGE_MB=0 关闭该行为。
const MAX_TOOL_IMAGE_BYTES = (() => {
  const mb = Number.parseFloat(process.env.CC_MAX_TOOL_IMAGE_MB ?? '6');
  return Number.isFinite(mb) && mb > 0 ? Math.round(mb * 1024 * 1024) : 0;
})();

export function trimToolImages(messages: OpenAIMessage[]): void {
  if (!MAX_TOOL_IMAGE_BYTES) return;
  const refs: Array<{ m: OpenAIMessage; part: OpenAIContentPart }> = [];
  for (const m of messages) {
    if (!Array.isArray(m.content)) continue;
    for (const part of m.content) if (part && part._toolImage) refs.push({ m, part });
  }
  if (!refs.length) return;
  const keep = new Set<number>();
  let used = 0;
  for (let i = refs.length - 1; i >= 0; i--) {           // 从最新往回挑，至少保一张
    const len = (refs[i].part.image_url?.url || '').length;
    if (keep.size === 0 || used + len <= MAX_TOOL_IMAGE_BYTES) { keep.add(i); used += len; }
  }
  if (keep.size === refs.length) return;                 // 没超预算，原样不动
  let droppedBytes = 0;
  for (let i = 0; i < refs.length; i++) {
    if (keep.has(i)) continue;
    const content = refs[i].m.content;
    if (!Array.isArray(content)) continue;
    const idx = content.indexOf(refs[i].part);
    if (idx === -1) continue;
    droppedBytes += (refs[i].part.image_url?.url || '').length;
    content[idx] = { type: 'text', text: '[older tool screenshot omitted: image budget exceeded]' };
  }
  log('warn', 'Tool images trimmed to budget', {
    total: refs.length, kept: keep.size, dropped: refs.length - keep.size,
    keptBytes: used, droppedBytes, budgetBytes: MAX_TOOL_IMAGE_BYTES,
  });
}

export function responsesReasoningOf(item: ResponsesInputItem | null | undefined): string {
  if (!item) return '';
  if (Array.isArray(item.summary) && item.summary.length) return item.summary.map(p => (p && p.text) || '').join('');
  if (Array.isArray(item.content) && item.content.length) return item.content.map(p => (p && p.text) || '').join('');
  return typeof item.text === 'string' ? item.text : '';
}

export function newResponsesId(prefix: string): string {
  return prefix + randomUUID().replace(/-/g, '').slice(0, 24);
}

export function convertResponsesToChat(respReq: ResponsesRequest): OpenAIChatRequest {
  const messages: OpenAIMessage[] = [];

  if (respReq.instructions !== undefined && respReq.instructions !== null) {
    const sys = responsesTextOf(respReq.instructions);
    if (sys) messages.push({ role: 'system', content: sys });
  }

  // Responses 把 reasoning / message / function_call 拆成并列 item，
  // Chat 要求它们挂在同一条 assistant 消息上，故先累积再冲刷。
  let pending: OpenAIMessage | null = null;
  // 并行 tool_call 的图片必须集中放在所有 tool_result 之后：CC/Anthropic 要求
  // tool_result 紧跟 tool_use，若图片 user 消息插在多个 tool_result 之间，会打断
  // 配对 —— 上游报 "Tool result is missing for tool call ..."。
  // 单个 tool_call 带图时图片本就在序列末尾，不受影响；并行多个都带图时才触发。
  let pendingToolImages: OpenAIContentPart[] = [];
  const flushToolImages = () => {
    if (!pendingToolImages.length) return;
    messages.push({
      role: 'user',
      content: [
        { type: 'text', text: '[images returned by tool calls]' },
        ...pendingToolImages,
      ],
    });
    pendingToolImages = [];
  };
  const ensurePending = (): OpenAIMessage => (pending = pending || { role: 'assistant', content: null, tool_calls: [] });
  const flushPending = () => {
    if (!pending) return;
    if (!pending.tool_calls?.length) delete pending.tool_calls;
    if (!pending.reasoning_content) delete pending.reasoning_content;
    if (pending.content === null && !pending.tool_calls) { pending = null; return; }
    messages.push(pending);
    pending = null;
  };

  const input = respReq.input;
  if (typeof input === 'string') {
    messages.push({ role: 'user', content: input });
  } else if (Array.isArray(input)) {
    for (const item of input) {
      if (!item || typeof item !== 'object') continue;
      const _itemType = item.type ?? (item.role ? 'message' : undefined);
      // 非 function_call_output 的 item 打断了 tool_result 序列，先把累积的图片 flush
      if (_itemType !== 'function_call_output') flushToolImages();
      // OpenAI 规范里 input 数组的联合类型第一个成员是 EasyInputMessage，它的
      // required 只有 role 与 content —— type 是可选的（官方文档与 SDK 示例普遍写作
      // { role: 'user', content: 'hi' }）。item.type 为 undefined 但有 role 时按
      // message 处理，否则这类 item 会落进 default 被丢弃：全部省略时只剩
      // "input is required" 的误导性报错；混合形态时更糟 —— 校验能过，用户在
      // HTTP 200 下静默丢消息。这里只在 type 缺失时兜底，带 type 的 item 判定不变。
      switch (_itemType) {
        case 'reasoning': {
          const t = responsesReasoningOf(item);
          if (t) ensurePending().reasoning_content = t;
          break;
        }
        case 'message': {
          const text = responsesTextOf(item.content);
          const images = responsesImagePartsOf(item.content);
          if (item.role === 'assistant') {
            // assistant 消息上的图没有落点：Chat 的 assistant 内容只有文本槽
            if (text) ensurePending().content = text;
          } else if (item.role === 'system' || item.role === 'developer') {
            flushPending();
            messages.push({ role: 'system', content: text });
          } else if (images.length) {
            // 用户槽的图必须原样保留：CC 只收 user 角色上的图，丢掉时上游照样回 200，
            // 客户端侧看不见任何异常（只表现为模型"没看到图"）。
            flushPending();
            messages.push({
              role: 'user',
              content: [...(text ? [{ type: 'text', text }] : []), ...images],
            });
          } else {
            flushPending();
            messages.push({ role: 'user', content: text });
          }
          break;
        }
        case 'function_call': {
          const p = ensurePending();
          (p.tool_calls = p.tool_calls || []).push({
            id: item.call_id || item.id || ('call_' + randomUUID().slice(0, 8)),
            type: 'function',
            function: { name: item.name || '', arguments: item.arguments || '{}' },
          });
          break;
        }
        case 'function_call_output': {
          flushPending();
          // 工具结果里可能带图（Codex Desktop 截图工具即 output=[{type:'input_image', image_url:'data:image/png;base64,...'}]）。
          // 绝不能 JSON.stringify 成文本送上游：base64 会按文本分词，真机实测单张 2.76MB 截图 ≈ 1.92M token，
          // 直接撞穿模型 1M 窗口（"maximum context length is 1048576 tokens ... 1922800 in the messages"）。
          // 官方 CLI 的排布是：tool-result 只放文本，图片提出来放进紧跟其后的一条 user 消息
          // （见 command-code@1.66.0 dist/cli.mjs 的 convertUserMessage / tool_result 分支）。
          const { text, images } = splitToolOutput(item.output);
          messages.push({ role: 'tool', tool_call_id: item.call_id || '', content: text });
          if (images.length) {
            log('info', 'Deferred tool-output images (batched after tool results)', {
              call_id: item.call_id, count: images.length, bytes: images.reduce((a, u) => a + u.length, 0),
            });
            // 不立即 push：并行 tool_call 的图片统一累积，由 flushToolImages() 放到所有
            // tool_result 之后。content 走 image_url 形态，交给 buildCcRequest 的 user 图片分支转换。
            pendingToolImages.push(
              ...images.map((url): OpenAIContentPart => ({ type: 'image_url', image_url: { url }, _toolImage: true })),
            );
          }
          break;
        }
        default: {
          log('warn', 'Unknown Responses input item type', { type: item.type });
          break;
        }
      }
    }
  }
  flushPending();
  flushToolImages();

  // 统一裁剪工具截图（此时所有 item 都已转成 chat 形态，按顺序处理最直观）
  trimToolImages(messages);

  let tools: OpenAITool[] | undefined;
  if (Array.isArray(respReq.tools) && respReq.tools.length) {
    tools = respReq.tools.filter(t => t && (t.type === 'function' || t.name)).map(t => ({
      type: 'function',
      function: {
        name: t.name || '',
        description: t.description || '',
        parameters: t.parameters || { type: 'object', properties: {} },
      },
    }));
    if (!tools.length) tools = undefined;
  }

  let toolChoice: OpenAIToolChoice | undefined;
  const tc = respReq.tool_choice;
  if (typeof tc === 'string') toolChoice = tc;
  else if (tc && typeof tc === 'object' && tc.name) toolChoice = { type: 'function', function: { name: tc.name } };

  const out: OpenAIChatRequest = { model: respReq.model, messages, stream: respReq.stream === true };
  if (tools) out.tools = tools;
  if (toolChoice) out.tool_choice = toolChoice;
  if (respReq.max_output_tokens !== undefined && respReq.max_output_tokens !== null) out.max_tokens = respReq.max_output_tokens;
  if (respReq.temperature !== undefined) out.temperature = respReq.temperature;
  if (respReq.top_p !== undefined) out.top_p = respReq.top_p;
  if (respReq.parallel_tool_calls !== undefined) out.parallel_tool_calls = respReq.parallel_tool_calls;
  const eff = respReq.reasoning && typeof respReq.reasoning === 'object' ? respReq.reasoning.effort : undefined;
  if (eff) out.reasoning_effort = eff;
  return out;
}

// Responses 的 input_tokens 是总数，cached / cache_write 均为其子集 ——
// 与 Anthropic 相反（那里 cache_read 是独立增量，必须做减法，见 issue #25）。
// 本代理上游 CC 的 inputTokens 同样已含缓存，故此处直接沿用、不做减法。
// 实测：total_tokens === input_tokens + output_tokens（即使 cached 占绝大多数）。
export function buildResponsesUsage(usage: UsageRef | null | undefined, fallbackOutputTokens?: number): ResponsesUsage {
  const u: UsageRef = usage || {};
  normalizeUsage(u);
  const inTok = u.inputTokens || 0;
  const outTok = u.outputTokens || fallbackOutputTokens || 0;
  return {
    input_tokens: inTok,
    // 规范里 cached_tokens 与 cache_write_tokens 都是 required
    input_tokens_details: {
      cached_tokens: u.cachedInputTokens || 0,
      cache_write_tokens: (u.inputTokenDetails && u.inputTokenDetails.cacheWriteTokens) || 0,
    },
    output_tokens: outTok,
    output_tokens_details: { reasoning_tokens: 0 },
    total_tokens: inTok + outTok,
  };
}

export function buildResponsesOutput(
  fullText: string,
  thinkingText: string,
  toolCalls: OpenAIToolCall[] | null | undefined,
): ResponsesOutputItem[] {
  const output: ResponsesOutputItem[] = [];
  if (thinkingText) {
    output.push({ type: 'reasoning', id: newResponsesId('rs_'), summary: [{ type: 'summary_text', text: thinkingText }] });
  }
  if (fullText) {
    output.push({
      type: 'message', id: newResponsesId('msg_'), status: 'completed', role: 'assistant',
      content: [{ type: 'output_text', text: fullText, annotations: [] }],
    });
  }
  for (const tc of (toolCalls || [])) {
    const rawArgs = tc.function ? tc.function.arguments : '{}';
    output.push({
      type: 'function_call', id: newResponsesId('fc_'), call_id: tc.id,
      name: tc.function ? (tc.function.name || '') : '',
      arguments: typeof rawArgs === 'string' ? rawArgs : JSON.stringify(rawArgs || {}),
      status: 'completed',
    });
  }
  return output;
}

export function buildResponsesObject(
  responseId: string,
  model: string,
  created: number,
  fullText: string,
  thinkingText: string,
  toolCalls: OpenAIToolCall[] | null | undefined,
  usage: UsageRef | null,
  opts?: ResponsesEchoOptions,
): Record<string, unknown> {
  const o = opts || {};
  const truncated = o.finishReason === 'length';
  const paused = o.finishReason === 'pause_turn';
  return {
    id: responseId,
    object: 'response',
    created_at: created,
    status: (truncated || paused) ? 'incomplete' : 'completed',
    completed_at: nowUnix(),
    error: null,
    incomplete_details: truncated ? { reason: 'max_output_tokens' }
      : paused ? { reason: 'pause_turn' } : null,
    input: o.input || [],
    instructions: o.instructions === undefined ? null : o.instructions,
    max_output_tokens: o.max_output_tokens === undefined ? null : o.max_output_tokens,
    model,
    output: buildResponsesOutput(fullText, thinkingText, toolCalls),
    output_text: fullText || '',
    parallel_tool_calls: true,
    previous_response_id: null,
    reasoning: o.reasoning || null,
    store: false,
    temperature: o.temperature === undefined ? 1 : o.temperature,
    text: { format: { type: 'text' } },
    tool_choice: o.tool_choice || 'auto',
    tools: o.tools || [],
    top_p: o.top_p === undefined ? 1 : o.top_p,
    truncation: 'disabled',
    usage: buildResponsesUsage(usage, 0),
    user: null,
    metadata: {},
  };
}

export function sendResponsesError(
  res: http.ServerResponse,
  status: number,
  type: string,
  message: string,
  retryAfter?: number,
): void {
  const body: {
    error: { message: string; type: string; code: null; param: null };
    retry_after?: number;
  } = { error: { message, type, code: null, param: null } };
  if (retryAfter !== undefined) body.retry_after = retryAfter;
  sendJSON(res, status, body);
}
