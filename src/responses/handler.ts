/**
 * POST /v1/responses：OpenAI Responses 协议入口（无状态）。
 */
import { randomUUID } from 'node:crypto';
import type http from 'node:http';
import { STREAM_IDLE_TIMEOUT_MS, NONSTREAM_IDLE_TIMEOUT_MS } from '../config.ts';
import { log, summarizeUpstreamError } from '../logger.ts';
import { readBody, sendJSON, getApiKey, waitDrain, createIdleWatchdog, BodyTooLargeError } from '../http.ts';
import { mapCcError, mapCcEventError } from '../errors.ts';
import type { MappedCcEventError } from '../errors.ts';
import { mapFinishReason, incompleteUpstreamDetail, incompleteUpstreamError } from '../finish.ts';
import { runtimeState, TIMEOUT_REDUCE_CONTEXT_THRESHOLD } from '../state.ts';
import { buildCcRequest, forwardToCC } from '../cc-request.ts';
import { ensureInitialized } from '../session.ts';
import { nowUnix } from '../util.ts';
import {
  convertResponsesToChat, buildResponsesObject, sendResponsesError, newResponsesId,
} from './convert.ts';
import type { ResponsesEchoOptions, ResponsesRequest } from './convert.ts';
import { createResponsesSseTranslator } from './stream.ts';
import type { ResponsesSseTranslator } from './stream.ts';
import type { CcStreamEvent, OpenAIChatRequest, OpenAIToolCall, ProxyRequest, UsageRef } from '../types.ts';

export async function handleResponses(req: ProxyRequest, res: http.ServerResponse): Promise<void> {
  let respReq: ResponsesRequest | null;
  try {
    respReq = await readBody<ResponsesRequest>(req);
  } catch (e) {
    if (e instanceof BodyTooLargeError) { sendResponsesError(res, 413, 'invalid_request_error', e.message); return; }
    sendResponsesError(res, 400, 'invalid_request_error', 'Invalid JSON body');
    return;
  }

  if (respReq.previous_response_id) {
    sendResponsesError(res, 400, 'invalid_request_error',
      'previous_response_id is not supported (this proxy is stateless); send the full input each turn');
    return;
  }

  const apiKey = getApiKey(req.headers);
  if (!apiKey) {
    sendResponsesError(res, 401, 'authentication_error',
      'Missing API key. Send in Authorization: Bearer <key> or x-api-key header');
    return;
  }

  let chatReq: OpenAIChatRequest | null = convertResponsesToChat(respReq);
  if (!chatReq.messages.length) {
    sendResponsesError(res, 400, 'invalid_request_error', 'input is required');
    return;
  }

  const stream = chatReq.stream === true;
  const model = chatReq.model || 'deepseek/deepseek-v4-flash';
  if (req.ctx) { req.ctx.model = model; req.ctx.stream = stream; }
  const responseId = newResponsesId('resp_');
  const created = nowUnix();
  const echoOpts: ResponsesEchoOptions = {
    instructions: respReq.instructions === undefined ? null : respReq.instructions,
    max_output_tokens: respReq.max_output_tokens === undefined ? null : respReq.max_output_tokens,
    temperature: respReq.temperature,
    top_p: respReq.top_p,
    reasoning: respReq.reasoning || null,
    tool_choice: typeof respReq.tool_choice === 'string' ? respReq.tool_choice : 'auto',
    tools: respReq.tools || [],
  };
  const ccBody = buildCcRequest(chatReq);
  if (req.ctx) req.ctx.effort = ccBody.params.reasoning_effort || '';
  const promptCacheKey = chatReq.prompt_cache_key;
  // respReq 是 Codex/客户端送来的完整会话，比 chatReq 还大一份，及时释放避免内存驻留
  chatReq = null;
  respReq = null;

  const abortController = new AbortController();
  let aborted = false;
  const startTime = Date.now();
  let bytesReceived = 0;
  let lastCcEvent = '';
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  let translator: ResponsesSseTranslator | null = null;

  res.on('close', () => {
    if (res.writableEnded) return;
    aborted = true;
    log('warn', 'Client disconnected', {
      path: '/v1/responses', model, responseId, elapsedMs: Date.now() - startTime,
      bytesSent: bytesReceived, lastCcEvent: lastCcEvent || '(none)',
    });
    if (!abortController.signal.aborted) { try { abortController.abort(); } catch {} }
  });

  try {
    await ensureInitialized(apiKey, abortController.signal);
    const ccResponse = await forwardToCC(ccBody, apiKey, req.headers, abortController.signal, promptCacheKey);

    if (!ccResponse.ok) {
      const errorText = await ccResponse.text().catch(() => '');
      const mapped = mapCcError(ccResponse.status, errorText);
      log('error', 'CC API error', { status: ccResponse.status, path: '/v1/responses', code: mapped.code, body: summarizeUpstreamError(errorText) });
      sendResponsesError(res, mapped.status, mapped.body.error.type, mapped.body.error.message, mapped.body.retry_after);
      return;
    }
    if (!ccResponse.body) {
      throw new Error('Empty upstream response body');
    }

    if (stream) {
      const sseTranslator = createResponsesSseTranslator(model, responseId, created);
      translator = sseTranslator;
      if (req.ctx) req.ctx.usageRef = sseTranslator;
      let buffer = '';
      let started = false;
      const decoder = new TextDecoder();
      reader = ccResponse.body.getReader();
      const idle = createIdleWatchdog(STREAM_IDLE_TIMEOUT_MS);
      const SSE_HEADERS: http.OutgoingHttpHeaders = {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        'Connection': 'keep-alive',
        'X-Accel-Buffering': 'no',
      };
      const writeEvents = async (evts: string[]) => {
        if (!started) { res.writeHead(200, SSE_HEADERS); started = true; }
        for (const e2 of evts) res.write(e2);
        await waitDrain(res);
      };

      // 上游已 200：立刻把响应头 + response.created / response.in_progress 推下去。
      // 不能等首个内容事件 —— Codex 实测 reasoning_effort=max + 大 prompt，首字要 15s+，
      // 这段时间此前**零字节出网**，于是 nginx access.log 全是 `499 0`（body_bytes_sent=0）、
      // 中间 CDN（EdgeOne）按源站超时掐掉连接、客户端只能每 15 秒重试一次。
      // created 是不带内容的协议首事件，先发符合 Responses 语义；上游随后失败会走 response.failed。
      await writeEvents(sseTranslator.start());

      // SSE 保活：对齐 /v1/messages 的心跳思路，但这里发**注释行**。
      // Responses 协议没有 ping 事件，塞未知 event 类型有被严格解析器判错的风险；
      // 注释行（以 ':' 开头）按 SSE 规范必须被忽略 —— chat 端点在静默事件时也是这么发的。
      // 为什么必须发：首字前的静默期实测 15~40s，中间层的"源站空闲"超时（EdgeOne 实测约 15s）
      // 会把连接掐掉 —— 现象是客户端 ~16s 断连、代理侧 Client disconnected、nginx 只记到很少字节。
      const heartbeat = setInterval(() => {
        // 回调是同步的，无法 await waitDrain，所以用 writableNeedDrain 直接跳过（背压时少一条注释无副作用）
        if (aborted || !started || res.writableEnded || res.writableNeedDrain) return;
        try { res.write(': keepalive\n\n'); } catch {}
      }, 5000);

      try {
        while (true) {
          const { done, value } = await Promise.race([reader.read(), idle.arm()]);
          if (done) break;
          if (aborted || res.destroyed) break;
          bytesReceived += value.length;

          const chunkText = decoder.decode(value, { stream: true });
          buffer += chunkText;
          let lines: string[] = [];
          if (chunkText.indexOf('\n') !== -1) {
            lines = buffer.split('\n');
            buffer = lines.pop() || '';
          }

          for (const line of lines) {
            const evts = sseTranslator.parseLine(line);
            if (evts) await writeEvents(evts);
            if (sseTranslator.lastCcEvent) lastCcEvent = sseTranslator.lastCcEvent;
          }
        }

        if (!aborted) {
          if (buffer.trim()) {
            const evts = sseTranslator.parseLine(buffer);
            if (evts) await writeEvents(evts);
          }
          if (sseTranslator.upstreamError) {
            if (req.ctx) { req.ctx.outcome = 'failed'; req.ctx.error = sseTranslator.upstreamError.body?.error?.message || 'upstream error'; }
            if (!started) {
              sendResponsesError(res, sseTranslator.upstreamError.status,
                sseTranslator.upstreamError.body.error.type, sseTranslator.upstreamError.body.error.message,
                sseTranslator.upstreamError.body.retry_after);
              return;
            }
            const failed = sseTranslator.fail(sseTranslator.upstreamError.body.error.message);
            if (failed.length) await writeEvents(failed);
          } else if (sseTranslator.outputTokens === 0 && !sseTranslator.hasOutput) {
            if (req.ctx) { req.ctx.outcome = 'failed'; req.ctx.error = 'zero output tokens'; }
            try { if (!abortController.signal.aborted) abortController.abort(); } catch {}
            if (!started) {
              sendResponsesError(res, 429, 'rate_limit_error',
                'Empty response from upstream (zero output tokens)', 10);
              return;
            }
            // created 已随 200 先行发出，响应头按 200 提交后状态码改不回 429 ——
            // 这里再调 sendResponsesError 会抛 ERR_HTTP_HEADERS_SENT（issue #56）。
            // 按本文件既有失败口径走 response.failed：空响应绝不能经 finish() 包装成
            // response.completed 谎报成功（与 #38/#39 修掉的静默截断同类）。
            const failed = sseTranslator.fail('Empty response from upstream (zero output tokens)');
            if (failed.length) await writeEvents(failed);
            // 就地收尾：下面的 return 会跳过流式分支尾部的 res.end()，
            // 漏掉这条客户端会挂在永不结束的 SSE 上。
            if (!res.writableEnded) res.end();
            return;
          } else {
            if (!started) { res.writeHead(200, SSE_HEADERS); started = true; }
            for (const e2 of sseTranslator.finish()) res.write(e2);
          }
          runtimeState.consecutiveTimeouts = 0;
        }
      } catch (e) {
        const errMsg = e instanceof Error ? e.message : String(e);
        if (aborted) {
          try { reader.cancel().catch(() => {}); } catch {}
        } else if (errMsg === 'STREAM_IDLE_TIMEOUT') {
          if (req.ctx) { req.ctx.outcome = 'failed'; req.ctx.error = 'stream idle timeout'; }
          log('warn', 'Stream idle timeout', {
            path: '/v1/responses', model, streaming: true, timeoutMs: STREAM_IDLE_TIMEOUT_MS,
            elapsedMs: Date.now() - startTime, bytesReceived, lastCcEvent: lastCcEvent || '(none)',
          });
          runtimeState.consecutiveTimeouts++;
          const timeoutMsg = runtimeState.consecutiveTimeouts >= TIMEOUT_REDUCE_CONTEXT_THRESHOLD
            ? 'Response timeout - try reducing context length (summarize earlier messages)'
            : 'Response timeout - request timed out';
          if (!started) { sendResponsesError(res, 429, 'rate_limit_error', timeoutMsg, 5); return; }
          if (!res.writableEnded) {
            // end() 而不是 destroy()：理由见 handleChatCompletions 流式超时分支
            try { res.end(sseTranslator.errorEvent(timeoutMsg)); } catch {}
          }
        } else {
          log('error', 'Stream error', { message: errMsg, path: '/v1/responses' });
          if (req.ctx) { req.ctx.outcome = 'failed'; req.ctx.error = errMsg; }
          try { abortController.abort(); } catch {}
          if (!started) {
            sendResponsesError(res, 502, 'proxy_error', 'Upstream error: ' + errMsg, 10);
            return;
          }
          if (!res.writableEnded) {
            try { res.write(sseTranslator.errorEvent(errMsg)); } catch {}
          }
        }
      } finally {
        clearInterval(heartbeat);
        idle.dispose();
      }

      if (!res.writableEnded) res.end();
    } else {
      // ── 非流式：缓冲完整 NDJSON 后一次性构造 Responses 对象 ──
      let fullText = '';
      let thinkingText = '';
      let usage: UsageRef | null = null;
      let finishReason = 'stop';
      let sawFinish = false;
      let upstreamError: MappedCcEventError | null = null;
      const toolCalls: OpenAIToolCall[] = [];
      reader = ccResponse.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';

      const processLines = () => {
        const lines = buf.split('\n');
        buf = lines.pop() || '';
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed || trimmed === '[DONE]' || trimmed.startsWith(':')) continue;
          let event: CcStreamEvent;
          try { event = JSON.parse(trimmed) as CcStreamEvent; } catch { continue; }
          switch (event.type) {
            case 'text-delta': lastCcEvent = event.type; fullText += event.text || ''; break;
            case 'reasoning-delta': lastCcEvent = event.type; thinkingText += event.text || ''; break;
            case 'tool-call': {
              lastCcEvent = event.type;
              toolCalls.push({
                id: event.toolCallId || ('call_' + randomUUID().slice(0, 8)),
                type: 'function',
                function: {
                  name: event.toolName || '',
                  arguments: typeof event.input === 'string' ? event.input : JSON.stringify(event.input || {}),
                },
              });
              break;
            }
            case 'finish-step':
            case 'finish':
              lastCcEvent = event.type;
              sawFinish = true;
              finishReason = mapFinishReason(event.finishReason || 'stop');
              if (event.totalUsage || event.usage) usage = event.totalUsage || event.usage || null;
              break;
            case 'error':
              lastCcEvent = event.type;
              upstreamError = mapCcEventError(event);
              log('warn', 'CC stream error (non-stream)', {
                message: event.error ? event.error.message : event.message,
                upstreamStatus: upstreamError.reportedStatus,
                upstreamRetryable: event.error?.isRetryable,
                code: upstreamError.code,
                mappedTo: upstreamError.status,
              });
              break;
            // 无内容的事件：与流式翻译器以及另两条非流式路径保持一致。
            // 这条路径原先**没有静默列表**，于是上游每个响应都会发的一串无内容事件
            //（text-start / text-end / start / start-step / reasoning-start / reasoning-end /
            //  provider-metadata / tool-input-* / tool-error）全部掉进 default 打成
            // 'Unknown CC event type'，线上刷屏、把真正的错误淹掉。
            case 'text-start': case 'text-end': case 'start': case 'start-step':
            case 'reasoning-start': case 'reasoning-end':
            case 'provider-metadata': case 'tool-input-start': case 'tool-input-delta': case 'tool-input-end':
            case 'tool-error':
              // Silent - no user-visible content
              break;
            default:
              log('warn', 'Unknown CC event type', { type: event.type });
              break;
          }
        }
      };

      const idle = createIdleWatchdog(NONSTREAM_IDLE_TIMEOUT_MS);
      try {
        while (true) {
          const { done, value } = await Promise.race([reader.read(), idle.arm()]);
          if (done) break;
          bytesReceived += value.length;
          const chunkText = decoder.decode(value, { stream: true });
          buf += chunkText;
          if (chunkText.indexOf('\n') !== -1) processLines();
        }
      } finally {
        idle.dispose();
      }
      processLines();

      if (upstreamError) {
        const err = upstreamError as MappedCcEventError;
        if (req.ctx) { req.ctx.outcome = 'failed'; req.ctx.error = err.body?.error?.message || 'upstream error'; }
        sendResponsesError(res, err.status, err.body.error.type,
          err.body.error.message, err.body.retry_after);
        return;
      }

      // 上游没有正常走完 finish —— 对齐 CLI 按可重试 502 处理，不谎报成功
      {
        const incomplete = incompleteUpstreamDetail(sawFinish, finishReason);
        if (incomplete) {
          if (req.ctx) { req.ctx.outcome = 'failed'; req.ctx.error = incomplete; }
          log('warn', 'Upstream stream incomplete', { path: '/v1/responses', reason: incomplete });
          const err = incompleteUpstreamError(incomplete);
          try { if (!abortController.signal.aborted) abortController.abort(); } catch {}
          sendResponsesError(res, err.status, err.body.error.type, err.body.error.message, err.retry_after);
          return;
        }
      }

      if (!fullText && !thinkingText && !toolCalls.length) {
        if (req.ctx) { req.ctx.outcome = 'failed'; req.ctx.error = 'zero output tokens'; }
        try { if (!abortController.signal.aborted) abortController.abort(); } catch {}
        sendResponsesError(res, 429, 'rate_limit_error',
          'Empty response from upstream (zero output tokens)', 10);
        return;
      }

      runtimeState.consecutiveTimeouts = 0;
      if (req.ctx) req.ctx.usageRef = usage;
      echoOpts.finishReason = finishReason;
      sendJSON(res, 200, buildResponsesObject(
        responseId, model, created, fullText, thinkingText, toolCalls, usage, echoOpts));
    }
  } catch (e) {
    const errObj = e as { name?: string; code?: string; message?: string };
    const errMsg = errObj?.message || String(e);
    if (errObj?.name === 'AbortError' || errObj?.code === 'ABORT_ERR') return;
    if (req.ctx) { req.ctx.outcome = 'failed'; req.ctx.error = errMsg; }
    log('error', 'Responses handler error', { message: errMsg });
    if (!res.headersSent) {
      sendResponsesError(res, 502, 'proxy_error', 'Upstream error: ' + errMsg, 10);
    } else if (!res.writableEnded) {
      try { res.write(translator ? translator.errorEvent(errMsg) : ''); } catch {}
      try { res.end(); } catch {}
    }
  }
}
