/**
 * CC NDJSON → OpenAI SSE 转换。
 */
import { log } from '../logger.ts';
import { normalizeUsage } from '../usage.ts';
import { mapCcEventError } from '../errors.ts';
import type { MappedCcEventError } from '../errors.ts';
import {
  mapFinishReason, toOpenAIFinishReason, incompleteUpstreamDetail, OPENAI_FINISH_REASONS,
} from '../finish.ts';
import type { CcStreamEvent, UsageRef } from '../types.ts';

interface OpenAISseUsage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  prompt_tokens_details: { cached_tokens: number };
}

export interface ChatSseTranslator {
  lastCcEvent: string;
  upstreamError: MappedCcEventError | null;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  parseLine(line: string): string[] | null;
  incompleteDetail(): string | null;
  getDoneEvent(): string;
}

export function createSseTranslator(model: string, completionId: string, created: number): ChatSseTranslator {
  // 是否见过终态 finish 事件。CLI 用同一个标志判定「流是不是被截断了」。
  let sawFinish = false;
  let chunkIndex = 0;
  let finishReason: string | null = null;
  let unsupportedFinishReason: string | null = null;
  // 只承载「上游连接失败族」的 finishReason（见 toOpenAIFinishReason 的说明）：
  // 不认识的结束原因折成 stop 正常收尾，不再进这里。
  let usage: UsageRef | null = null;
  let toolCallIndex = 0;

  return {
    lastCcEvent: '',
    upstreamError: null,
    inputTokens: 0,
    outputTokens: 0,
    cachedInputTokens: 0,
    /** 解析一行 NDJSON，返回 OpenAI chunk 数组 */
    parseLine(line: string): string[] | null {
      const trimmed = line.trim();
      if (!trimmed || trimmed === '[DONE]' || trimmed.startsWith(':')) return null;

      let event: CcStreamEvent;
      try { event = JSON.parse(trimmed) as CcStreamEvent; } catch { return null; }
      if (!event.type) return null;
      this.lastCcEvent = event.type;

      const out: string[] = [];

      switch (event.type) {
        case 'text-start':
        case 'reasoning-start':
        case 'start':
        case 'start-step':
          // 忽略，无用户可见内容
          break;

        case 'text-delta': {
          const text = event.text || event.delta || '';
          if (!text) break;
          const delta = chunkIndex === 0 ? { role: 'assistant', content: text } : { content: text };
          chunkIndex++;
          out.push(makeChunk(completionId, created, model, delta, null, undefined));
          break;
        }

        case 'reasoning-delta': {
          const text = event.text || '';
          if (!text) break;
          const delta = chunkIndex === 0
            ? { role: 'assistant', reasoning_content: text }
            : { reasoning_content: text };
          chunkIndex++;
          out.push(makeChunk(completionId, created, model, delta, null, undefined));
          break;
        }

        case 'tool-call': {
          const id = event.toolCallId || `call_${Date.now()}_${toolCallIndex}`;
          const name = event.toolName || '';
          const args = typeof event.input === 'string' ? event.input : JSON.stringify(event.input || {});
          const tcEntry = { index: toolCallIndex, id, type: 'function', function: { name, arguments: args } };
          const delta = chunkIndex === 0
            ? { role: 'assistant', content: null, tool_calls: [tcEntry] }
            : { tool_calls: [tcEntry] };
          chunkIndex++;
          toolCallIndex++;
          out.push(makeChunk(completionId, created, model, delta, null, undefined));
          break;
        }

        case 'finish-step': {
          sawFinish = true;
          if (event.finishReason) finishReason = mapFinishReason(event.finishReason);
          if (event.usage) {
            usage = event.usage;
            this.inputTokens = event.usage.inputTokens ?? 0;
            this.outputTokens = event.usage.outputTokens ?? 0;
            this.cachedInputTokens = event.usage.cachedInputTokens ?? 0;
          }
          break;
        }

        case 'finish': {
          sawFinish = true;
          const fr = toOpenAIFinishReason(finishReason || mapFinishReason(event.finishReason || 'stop'));
          const u: UsageRef = event.totalUsage || usage || {};
          normalizeUsage(u);
          this.inputTokens = u.inputTokens ?? 0;
          this.outputTokens = u.outputTokens ?? 0;
          this.cachedInputTokens = u.cachedInputTokens ?? 0;
          const openaiUsage: OpenAISseUsage = {
            prompt_tokens: u.inputTokens ?? 0,
            completion_tokens: u.outputTokens ?? 0,
            total_tokens: (u.inputTokens ?? 0) + (u.outputTokens ?? 0),
            prompt_tokens_details: { cached_tokens: u.cachedInputTokens ?? 0 },
          };
          if (OPENAI_FINISH_REASONS.has(fr)) {
            out.push(makeChunk(completionId, created, model, {}, fr, openaiUsage));
          } else {
            // 走到这里只剩「上游连接失败族」（upstream_error；CC 在 provider 返回空
            // 响应时发的裸 'error' 已在 mapFinishReason 里并入它）。原样写进 SSE 会让
            // 严格客户端把整条流判成反序列化失败（GrokZen：unknown variant `error`），
            // 且丢失「可重试」信号。交回流尾 incompleteDetail()，按可重试错误上报。
            // 不认识的结束原因（实测 'other'）不在这里 —— toOpenAIFinishReason 已把它
            // 折成 stop，因为它表示「这一轮结束了」，不是「没完成」。
            unsupportedFinishReason = fr;
          }
          break;
        }

        case 'error': {
          const msg = event.error?.message || event.message || 'Unknown error';
          this.upstreamError = mapCcEventError(event);
          // 先映射再记日志，并把上游自带的状态/可重试性一并打出 ——
          // 排查容量/限流类问题时，真正需要的就是这两个字段
          log('warn', 'CC stream error', {
            message: msg,
            upstreamStatus: this.upstreamError.reportedStatus,
            upstreamRetryable: event.error?.isRetryable,
            code: this.upstreamError.code,
            mappedTo: this.upstreamError.status,
          });
          // Don't emit a finish_reason chunk — let the natural stream termination
          // handle it. Otherwise a subsequent finish(tool_calls) would be ignored
          // by downstream agent loops that stop at the first finish_reason.
          break;
        }

        case 'reasoning-end': case 'provider-metadata': case 'tool-input-start': case 'tool-input-delta': case 'tool-input-end': case 'tool-error': case 'text-end':
          // Silent - no user-visible content
          break;
        default:
          log('warn', 'Unknown CC event type', { type: event.type });
          break;
      }

      return out.length > 0 ? out : null;
    },

    /** 这次上游流若没有正常走完 finish，返回可读原因；正常则为 null。 */
    incompleteDetail(): string | null {
      const standard = incompleteUpstreamDetail(sawFinish, finishReason);
      if (standard) return standard;
      if (!unsupportedFinishReason) return null;
      // 到这里只剩上游连接失败族（'upstream_error'），措辞与 network/connection-error
      // 一致。末句保留作防御：不认识的结束原因已由 toOpenAIFinishReason 折成 stop，
      // 不再走这条路径。
      return unsupportedFinishReason === 'upstream_error'
        ? 'provider reported an upstream connection failure'
        : `provider reported an unsupported finish reason (${unsupportedFinishReason})`;
    },

    /** 获取 SSE 结束标记 */
    getDoneEvent(): string {
      return 'data: [DONE]\n\n';
    },
  };
}

function makeChunk(
  id: string,
  created: number,
  model: string,
  delta: Record<string, unknown>,
  finishReason: string | null,
  usage?: OpenAISseUsage,
): string {
  const chunk: Record<string, unknown> = {
    id,
    object: 'chat.completion.chunk',
    created,
    model,
    choices: [{ index: 0, delta, finish_reason: finishReason || null }],
  };
  if (usage) chunk.usage = usage;
  return `data: ${JSON.stringify(chunk)}\n\n`;
}
