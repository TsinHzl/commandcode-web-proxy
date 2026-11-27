/**
 * 跨 handler 共享的进程内运行时状态。
 */

export interface RuntimeState {
  consecutiveTimeouts: number;
}

// 连续超时计数：连续 3 次超时才提醒压缩上下文，任意成功请求后重置
export const runtimeState: RuntimeState = { consecutiveTimeouts: 0 };
export const TIMEOUT_REDUCE_CONTEXT_THRESHOLD = 3;
