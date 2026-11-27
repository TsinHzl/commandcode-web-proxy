/**
 * Anthropic /v1/messages 协议转换（请求：Anthropic → OpenAI；响应：CC → Anthropic）。
 */
import crypto from 'node:crypto';
import { randomUUID } from 'node:crypto';
import type http from 'node:http';
import { normalizeUsage, anthropicInputTokens } from '../usage.ts';
import type {
  CacheControl,
  OpenAIChatRequest,
  OpenAIContentPart,
  OpenAIMessage,
  OpenAIToolCall,
  UsageRef,
} from '../types.ts';

export interface AnthropicSystemBlock {
  type: string;
  text?: string;
  cache_control?: CacheControl;
}

export interface AnthropicImageSource {
  type?: string;
  media_type?: string;
  data?: string;
  url?: string;
}

export interface AnthropicContentBlock {
  type: string;
  text?: string;
  thinking?: string;
  id?: string;
  name?: string;
  input?: Record<string, unknown>;
  tool_use_id?: string;
  content?: string | Array<{ text?: string }>;
  source?: AnthropicImageSource;
  cache_control?: CacheControl;
}

export interface AnthropicMessage {
  role: string;
  content: string | AnthropicContentBlock[];
}

export interface AnthropicTool {
  name: string;
  description?: string;
  input_schema?: Record<string, unknown>;
}

export interface AnthropicToolChoice {
  type?: 'auto' | 'any' | 'tool' | 'none';
  name?: string;
}

export interface AnthropicThinkingConfig {
  type?: string;
  display?: string;
  effort?: string;
  budget_tokens?: number;
}

export interface AnthropicRequest {
  model?: string;
  system?: string | AnthropicSystemBlock[];
  messages?: AnthropicMessage[];
  max_tokens?: number;
  stream?: boolean;
  tools?: AnthropicTool[];
  tool_choice?: AnthropicToolChoice;
  temperature?: number;
  top_p?: number;
  stop_sequences?: string[];
  metadata?: { user_id?: string };
  thinking?: AnthropicThinkingConfig;
  output_config?: { effort?: string };
}

export interface AnthropicResponseContentBlock {
  type: 'thinking' | 'text' | 'tool_use';
  thinking?: string;
  signature?: string;
  text?: string;
  id?: string;
  name?: string;
  input?: Record<string, unknown>;
}

export interface AnthropicResponse {
  id: string;
  type: 'message';
  role: 'assistant';
  model: string;
  content: AnthropicResponseContentBlock[];
  stop_reason: string;
  stop_sequence: null;
  usage: {
    input_tokens: number;
    output_tokens: number;
    cache_creation_input_tokens: number;
    cache_read_input_tokens: number;
  };
}

export function mapAnthropicStopReason(finishReason: string): string {
  switch (finishReason) {
    case 'tool_calls': return 'tool_use';
    case 'length': return 'max_tokens';
    case 'stop': return 'end_turn';
    // Anthropic 的原生枚举，必须原样透出：它表示「这一轮被暂停，后面还有内容」。
    // 折成 end_turn 会让下游把半截回答当成写完了（CLI 是靠自动续写把它吸收掉的，
    // 代理不自动续写，就必须如实上报，不能吞掉）。
    case 'pause_turn': return 'pause_turn';
    case 'refusal': return 'refusal';
    default: return 'end_turn';
  }
}

// Generate a Claude-format fake signature for thinking blocks.
// Anthropic validates thinking signatures cryptographically; third-party
// proxies cannot mint valid ones. Claude Code's shallow check only requires
// base64 starting with 'E' (single-layer) / 'R' (double-layer) with payload
// first byte 0x12 — this satisfies that, letting CC display thinking.
// The payload is derived from the thinking text so each block's signature
// differs (closer to spec, avoids identical-signature quirks).
export function fakeThinkingSignature(thinkingText: string): string {
  const seed = crypto.createHash('sha256').update(thinkingText || 'dsh-proxy-thinking').digest().subarray(0, 64);
  const raw = Buffer.concat([Buffer.from([0x12, seed.length]), seed]);
  return raw.toString('base64');
}

export function buildAnthropicResponse(
  model: string,
  fullText: string,
  toolCalls: OpenAIToolCall[] | null,
  finishReason: string,
  usage: UsageRef | null,
  thinkingText: string,
): AnthropicResponse {
  const content: AnthropicResponseContentBlock[] = [];
  if (thinkingText) content.push({ type: 'thinking', thinking: thinkingText, signature: fakeThinkingSignature(thinkingText) });
  if (fullText) content.push({ type: 'text', text: fullText });
  if (toolCalls) {
    for (const tc of toolCalls) {
      let input: Record<string, unknown> = {};
      try {
        input = typeof tc.function.arguments === 'string'
          ? (JSON.parse(tc.function.arguments) as Record<string, unknown>)
          : tc.function.arguments;
      } catch { input = {}; }
      content.push({ type: 'tool_use', id: tc.id, name: tc.function.name, input });
    }
  }
  return {
    id: `msg_${randomUUID().slice(0, 12)}`,
    type: 'message',
    role: 'assistant',
    model,
    content,
    stop_reason: mapAnthropicStopReason(finishReason || 'stop'),
    stop_sequence: null,
    usage: (() => {
      normalizeUsage(usage || {});
      // CC 未回报 usage 时按内容长度估算输出 token，避免客户端展示/记账为 0
      const estOut = Math.max(1,
        Math.ceil(((fullText || '').length + (thinkingText || '').length) / 4) + (toolCalls ? toolCalls.length * 20 : 0));
      return {
        // input_tokens 只计非缓存部分（Anthropic 语义），与 cache_* 相加才等于总输入
        input_tokens: anthropicInputTokens(usage),
        output_tokens: usage?.outputTokens || estOut,
        cache_creation_input_tokens: usage?.inputTokenDetails?.cacheWriteTokens ?? 0,
        cache_read_input_tokens: usage?.cachedInputTokens ?? 0,
      };
    })(),
  };
}

export function convertAnthropicToOpenAI(anthropicReq: AnthropicRequest): OpenAIChatRequest {
  // 1. Extract system prompt (top-level, not in messages array)
  let systemPrompt = '';
  let systemBlocks: OpenAIContentPart[] | null = null;
  if (anthropicReq.system) {
    if (typeof anthropicReq.system === 'string') {
      systemPrompt = anthropicReq.system;
    } else if (Array.isArray(anthropicReq.system)) {
      // 保留 cache_control：buildCcRequest 需要块数组才能把断点下发（CLI 的 params.system 就是块数组）
      systemBlocks = anthropicReq.system
        .filter(b => b && b.type === 'text')
        .map(b => {
          const blk: OpenAIContentPart = { type: 'text', text: b.text ?? '' };
          if (b.cache_control) blk.cache_control = b.cache_control;
          return blk;
        });
      systemPrompt = systemBlocks.map(b => b.text).join('\n');
    }
  }

  // 2. Build tool name map + convert messages
  const toolNameFromId: Record<string, string> = {};
  const openaiMessages: OpenAIMessage[] = [];

  if (systemPrompt) {
    openaiMessages.push({ role: 'system', content: systemBlocks && systemBlocks.length ? systemBlocks : systemPrompt });
  }

  const messages = anthropicReq.messages || [];
  for (const msg of messages) {
    if (msg.role === 'assistant') {
      let textContent = '';
      // Anthropic 的 thinking block 承载思考内容，需转成 reasoning_content
      // 交给 buildCcRequest 回传，否则 CC 会因缺少 reasoning 而拒绝
      let thinkingContent = '';
      const textParts: OpenAIContentPart[] = [];
      let textHasCache = false;
      const toolCalls: OpenAIToolCall[] = [];
      const blocks: AnthropicContentBlock[] = Array.isArray(msg.content)
        ? msg.content
        : [{ type: 'text', text: msg.content || '' }];
      for (const block of blocks) {
        if (block.type === 'text') {
          textContent += block.text || '';
          const part: OpenAIContentPart = { type: 'text', text: block.text || '' };
          if (block.cache_control) { part.cache_control = block.cache_control; textHasCache = true; }
          textParts.push(part);
        } else if (block.type === 'thinking') {
          thinkingContent += block.thinking || '';
        } else if (block.type === 'tool_use') {
          const blockId = block.id || '';
          const blockName = block.name || '';
          toolNameFromId[blockId] = blockName;
          toolCalls.push({
            id: blockId,
            type: 'function',
            function: {
              name: blockName,
              arguments: JSON.stringify(block.input || {}),
            },
          });
        }
      }
      const assistantMsg: OpenAIMessage = {
        role: 'assistant',
        content: (textParts.length > 1 || textHasCache) ? textParts : (textContent || null),
      };
      if (thinkingContent) assistantMsg.reasoning_content = thinkingContent;
      if (toolCalls.length > 0) assistantMsg.tool_calls = toolCalls;
      openaiMessages.push(assistantMsg);
    } else if (msg.role === 'user') {
      let textContent = '';
      // parts 保持原始顺序（text / image_url），与 CLI 的 toWireMessages 一致
      const parts: OpenAIContentPart[] = [];
      let textHasCache = false;
      const toolResults: AnthropicContentBlock[] = [];
      if (typeof msg.content === 'string') {
        textContent = msg.content;
      } else if (Array.isArray(msg.content)) {
        for (const block of msg.content) {
          if (block.type === 'text') {
            textContent += block.text || '';
            const part: OpenAIContentPart = { type: 'text', text: block.text || '' };
            if (block.cache_control) { part.cache_control = block.cache_control; textHasCache = true; }
            parts.push(part);
          } else if (block.type === 'image') {
            // Anthropic 图片块：{ type:'image', source:{ type:'base64', media_type, data } } 或 source.url
            const s = block.source || {};
            const url = s.type === 'base64' && s.data
              ? `data:${s.media_type || 'image/png'};base64,${s.data}`
              : (s.url || '');
            if (url) parts.push({ type: 'image_url', image_url: { url } });
          } else if (block.type === 'tool_result') {
            toolResults.push(block);
          }
        }
      }
      for (const tr of toolResults) {
        const toolContent = typeof tr.content === 'string' ? tr.content
          : Array.isArray(tr.content) ? tr.content.map(c => c.text || '').join('\n')
          : String(tr.content || '');
        // OpenAI 语义里 tool 消息的 name 是可选的；会话恢复等场景下 tool_use_id 可能
        // 找不到对应 assistant tool_use（历史被客户端裁剪），此时不硬塞空 name，
        // 避免 CC 上游报 "Tool result is missing"（issue #15）
        const trId = tr.tool_use_id || '';
        const toolMsg: OpenAIMessage = { role: 'tool', tool_call_id: trId, content: toolContent };
        if (toolNameFromId[trId]) toolMsg.name = toolNameFromId[trId];
        openaiMessages.push(toolMsg);
      }
      // tool_result 先入队：OpenAI 语义要求 tool 消息紧跟 assistant 的 tool_calls，
      // 同一条 user 消息里的文本要排在 tool 结果之后（上面的循环已保证这一点）
      if (parts.length || textContent) {
        // 单块纯文本仍用字符串（线格不变）；多块 / 带断点 / 含图片时用块数组（CLI 的形态）。
        // 注意：content 为字符串时 parts 为空，必须用 textContent 判空（否则整条消息会丢）
        const singleText = parts.length <= 1 && (parts.length === 0 || parts[0].type === 'text') && !textHasCache;
        openaiMessages.push({ role: 'user', content: singleText ? textContent : parts });
      }
    }
  }

  // 3. Build OpenAI request
  const openaiReq: OpenAIChatRequest = {
    model: anthropicReq.model || 'deepseek/deepseek-v4-flash',
    messages: openaiMessages,
    max_tokens: anthropicReq.max_tokens || 64000,
    stream: anthropicReq.stream === true,
  };

  // 4. Map tools
  if (anthropicReq.tools && anthropicReq.tools.length > 0) {
    openaiReq.tools = anthropicReq.tools.map(t => ({
      type: 'function',
      function: {
        name: t.name,
        description: t.description || '',
        parameters: t.input_schema || { type: 'object', properties: {} },
      },
    }));
  }

  // 5. Map tool_choice
  if (anthropicReq.tool_choice) {
    const tc = anthropicReq.tool_choice;
    if (tc.type === 'auto' || tc.type === undefined) {
      openaiReq.tool_choice = 'auto';
    } else if (tc.type === 'any') {
      openaiReq.tool_choice = 'required';
    } else if (tc.type === 'tool') {
      openaiReq.tool_choice = { type: 'function', function: { name: tc.name } };
    } else if (tc.type === 'none') {
      openaiReq.tool_choice = 'none';
    }
  }

  // 6. Optional params
  if (anthropicReq.temperature !== undefined) openaiReq.temperature = anthropicReq.temperature;
  if (anthropicReq.top_p !== undefined) openaiReq.top_p = anthropicReq.top_p;
  if (anthropicReq.stop_sequences) openaiReq.stop = anthropicReq.stop_sequences;
  if (anthropicReq.metadata?.user_id) openaiReq.user = anthropicReq.metadata.user_id;

  // 7. 思考深度 → reasoning_effort
  // 优先级：output_config.effort > thinking.effort > budget_tokens 分档。
  // Claude Code 在 adaptive 模式下把用户选的深度放在 **output_config.effort**
  // （thinking 只有 { type:'adaptive', display }），旧代码只读 thinking.effort，
  // 导致 `?? 'medium'` 永远命中，下游看到的 effort 一律是 medium。
  // 合法枚举以上游为准：low | medium | high | xhigh | max（CC CLI 的 HC 列表另有 off）。
  // 见 test/anthropic-effort.test.ts 的回归用例。
  const EFFORTS = new Set(['off', 'low', 'medium', 'high', 'xhigh', 'max']);
  const asEffort = (v: unknown): string | undefined => (typeof v === 'string' && EFFORTS.has(v.trim().toLowerCase())
    ? v.trim().toLowerCase() : undefined);

  const ocEffort = asEffort(anthropicReq.output_config?.effort);
  if (anthropicReq.thinking) {
    const t = anthropicReq.thinking;
    if (t.type === 'disabled' || t.type === 'none') {
      // 显式关闭思考：不下发 reasoning_effort
    } else if (ocEffort !== undefined || t.effort !== undefined) {
      // adaptive / enabled 且客户端显式给了深度。
      // output_config.effort 是当前 Anthropic 的正式字段（Claude Code 的 --effort 走这里），
      // thinking.effort 是旧变体，两者同时出现以正式字段为准。
      openaiReq.reasoning_effort = ocEffort ?? asEffort(t.effort);
    } else if (t.budget_tokens !== undefined) {
      if (t.budget_tokens >= 10000) openaiReq.reasoning_effort = 'high';
      else if (t.budget_tokens >= 5000) openaiReq.reasoning_effort = 'medium';
      else openaiReq.reasoning_effort = 'low'; // <5000 → low（原 <2000 分支与 else 重复，合并）
    }
  } else if (ocEffort !== undefined) {
    // 未带 thinking 但带 output_config.effort（部分客户端只发后者）
    openaiReq.reasoning_effort = ocEffort;
  }

  return openaiReq;
}

export function sendAnthropicError(
  res: http.ServerResponse,
  status: number,
  type: string,
  message: string,
  retryAfter?: number,
): void {
  const body: { type: 'error'; error: { type: string; message: string }; retry_after?: number } = {
    type: 'error',
    error: { type, message },
  };
  const headers: http.OutgoingHttpHeaders = { 'Content-Type': 'application/json' };
  if (retryAfter !== undefined) {
    body.retry_after = retryAfter;
    headers['Retry-After'] = String(retryAfter);
  }
  res.writeHead(status, headers);
  res.end(JSON.stringify(body));
}
