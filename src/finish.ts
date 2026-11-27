/**
 * finishReason 归一化与「未正常完成」判定。
 */
import { log } from './logger.ts';

export interface IncompleteUpstreamError {
  status: 502;
  body: {
    error: {
      message: string;
      type: 'upstream_error';
    };
    retry_after: 10;
  };
  retry_after: 10;
}

// 上游 finishReason → 本代理内部规范化取值。
// 对齐 CLI 的 normalizeStopReason2 / isNetworkFailureFinish（command-code@1.54.0）：
//   tool_use | tool-calls | tool_calls                    → tool_calls
//   length | max_tokens | max_output_tokens
//          | model_context_window_exceeded                → length
//   error | /^(network|connection|upstream)[-_\s]?error$/i → upstream_error
//   pause_turn                                            → pause_turn（原样保留）
// 关键点：'length' 家族**不止 'length' 一个值**。max_output_tokens 与
// model_context_window_exceeded 都是「输出被截断」，折成 stop/end_turn 等于
// 把半截回答谎报成完整回答。未知值一律原样返回，宁可让它露出来也不要静默折成 stop。
// 这里只是**内部**词汇表：露出来的值到出口会由 toOpenAIFinishReason 处理（连接失败族
// 保原值走可重试 502，其余折成 stop），不会以非法 finish_reason 透给客户端。
//
// 例外：裸 'error' 必须并进 upstream_error。Command Code 在 provider 返回空响应时
// 发 `finish` + `finishReason:"error"`；它不是可透出的业务值，原样返回会变成非法的
// OpenAI finish_reason（严格客户端整条流反序列化失败），也会丢掉可重试语义。
export function mapFinishReason(reason: unknown): string {
  const r = String(reason ?? '').trim().toLowerCase();
  if (!r) return 'stop';
  if (r === 'tool-calls' || r === 'tool_calls' || r === 'tool_use') return 'tool_calls';
  if (r === 'length' || r === 'max_tokens'
      || r === 'max_output_tokens' || r === 'model_context_window_exceeded') return 'length';
  if (r === 'error' || /^(?:network|connection|upstream)[-_\s]?error$/.test(r)) return 'upstream_error';
  return r;
}

// 上游「没有正常走完」的两种情形，CLI 都当成可重试的 502：
//   · 流里根本没有 finish 事件 —— "Stream ended unexpectedly before completion
//     (no finish event) — response was truncated"
//   · provider 报 network/connection/upstream-error —— isNetworkFailureFinish
// 返回 null 表示这次流是正常结束的。
//
// sawFinish 的口径是「上游给过任何完成信号」：终态 finish，以及本代理一直在处理的
// finish-step。（'finish-step' 在 CLI 的事件集里不存在 —— 见 chat / anthropic / responses
// 三个翻译器中的相应注释 ——
// 但既然代理认它，就不能让它变成「没完成」，否则会把原本正常的响应误判成 502。
// 真正要拦的是「一个完成信号都没有就断了」。）
export function incompleteUpstreamDetail(sawFinish: boolean, finishReason: string | null): string | null {
  if (!sawFinish) return 'no finish event';
  if (finishReason === 'upstream_error') return 'provider reported an upstream connection failure';
  return null;
}

export function incompleteUpstreamError(detail: string): IncompleteUpstreamError {
  return {
    status: 502,
    // retry_after 同时放在 body 里与顶层：sendJSON 只发 body，
    // 而 sendAnthropicError / sendResponsesError 需要单独的形参。
    body: {
      error: {
        message: `Upstream stream ended without a completion finish (${detail}) — response was truncated`,
        type: 'upstream_error',
      },
      retry_after: 10,
    },
    retry_after: 10,
  };
}

// OpenAI 的 finish_reason 只有 stop | length | tool_calls | content_filter | function_call。
// pause_turn 没有对应值：折成 'stop' 是谎报完成（正是要修的问题），
// 折成 'length' 至少如实表达了「输出不完整」，下游的截断处理会做对的事。
export const OPENAI_FINISH_REASONS: Set<string> = new Set([
  'stop', 'length', 'tool_calls', 'content_filter', 'function_call',
]);

// 内部规范化取值 → 可透出的 OpenAI finish_reason。必须**全函数**：任何非标准值
// 原样写进 SSE / JSON body，严格客户端（GrokZen 的 FinishReason 是无兜底的枚举）
// 会把整条流判成反序列化失败，丢的是已经流出去的回答。
//
// 三种未知值，两种待遇：
//   · upstream_error —— 上游连接失败族，保留原值：流尾 incompleteDetail() /
//     incompleteUpstreamDetail() 按可重试 502 上报（语义不动）。
//   · 其余不认识的值（实测 'other'）—— 上游**确实发过** finish，只是原因不在标准
//     词汇表里：AI SDK 把不认识的 finish_reason 归成 other，而「一个完成信号都没
//     收到」在同一实现里归成 error，两者不是一回事。本代理另外两条协议面本来也
//     就是这么判的（/v1/messages 的 mapAnthropicStopReason 默认 end_turn、
//     /v1/responses 在本模块 incompleteUpstreamDetail 只拦 no finish / upstream_error，其余走
//     response.completed），这里对齐成 stop；以前 chat 路径把它折成可重试 502 并
//     写 response was truncated，既把「完成了但原因不认识」说成「没完成」，又白丢
//     一轮回答（provider 若稳定返回 other 会重试到上限后整轮失败）。
export function toOpenAIFinishReason(finishReason: string): string {
  if (finishReason === 'pause_turn') return 'length';
  if (finishReason === 'upstream_error') return finishReason;
  if (OPENAI_FINISH_REASONS.has(finishReason)) return finishReason;
  log('warn', 'Unrecognized upstream finish reason', { reason: String(finishReason), mappedTo: 'stop' });
  return 'stop';
}
