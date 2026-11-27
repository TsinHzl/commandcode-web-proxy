/**
 * 跨模块共享的请求上下文、用量与协议中间态类型定义。
 */
import type http from 'node:http';

export interface UsageRef {
  inputTokens?: number;
  outputTokens?: number;
  cachedInputTokens?: number;
  cacheWriteTokens?: number;
  inputTokenDetails?: {
    noCacheTokens?: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
  };
}

export type UsageOutcome = 'ok' | 'failed' | 'client_aborted';

export interface RequestContext {
  startedAt: number;
  method: string;
  endpoint: string;
  apiKeyPrefix: string;
  apiKey: string | null;
  model: string;
  stream: boolean;
  effort: string;
  usageRef: UsageRef | null;
  outcome: UsageOutcome;
  error: string;
}

export type ProxyRequest = http.IncomingMessage & { ctx?: RequestContext };

export interface CacheControl {
  type: 'ephemeral';
}

export interface OpenAIContentPart {
  type: string;
  text?: string;
  content?: string;
  image_url?: { url?: string };
  cache_control?: CacheControl;
  _toolImage?: boolean;
}

export interface OpenAIToolCall {
  id: string;
  type: 'function';
  function: {
    name: string;
    arguments: string | Record<string, unknown>;
  };
}

export interface OpenAIMessage {
  role: string;
  content?: string | OpenAIContentPart[] | null;
  reasoning_content?: string;
  tool_calls?: OpenAIToolCall[];
  tool_call_id?: string;
  name?: string;
}

export interface OpenAITool {
  type?: string;
  name?: string;
  description?: string;
  input_schema?: Record<string, unknown>;
  function?: {
    name?: string;
    description?: string;
    parameters?: Record<string, unknown>;
  };
}

export type OpenAIToolChoice =
  | string
  | {
      type?: string;
      name?: string;
      function?: { name?: string };
    };

export interface OpenAIChatRequest {
  model?: string;
  messages: OpenAIMessage[];
  max_tokens?: number;
  temperature?: number;
  top_p?: number;
  stop?: string | string[];
  user?: string;
  stream?: boolean;
  reasoning_effort?: string;
  tools?: OpenAITool[];
  tool_choice?: OpenAIToolChoice;
  parallel_tool_calls?: boolean;
  prompt_cache_key?: string;
}

export interface CcStreamEvent {
  type?: string;
  text?: string;
  delta?: string;
  toolCallId?: string;
  toolName?: string;
  input?: string | Record<string, unknown>;
  finishReason?: string;
  usage?: UsageRef;
  totalUsage?: UsageRef;
  message?: string;
  error?: {
    message?: string;
    code?: string;
    statusCode?: number;
    isRetryable?: boolean;
  };
}
