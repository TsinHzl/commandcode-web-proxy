/**
 * CC 请求体构建（OpenAI 请求 → CC 信封）与上游转发。
 */
import crypto from 'crypto';
import { CFG } from './config.mjs';
import { DEVICE_PROFILE } from './fingerprint.mjs';
import { CC_VERSION } from './version.mjs';
import { upstreamFetch } from './upstream-client.mjs';
import { getDateStr, generateTraceparent, slugifyProjectPath, tryParseJSON, isWireUuid } from './util.mjs';

/**
 * params.system 的块形态（toWireSystem），非末块补 \n，可带缓存断点。
 * @typedef {Object} CcSystemBlock
 * @property {'text'} type
 * @property {string} text
 * @property {{ type: 'ephemeral' }} [cache_control]
 */

/**
 * messages 里的内容块联合类型：text / image / reasoning / tool-call / tool-result。
 * @typedef {Object} CcTextPart
 * @property {'text'} type
 * @property {string} text
 * @property {{ type: 'ephemeral' }} [cache_control]
 * @typedef {Object} CcImagePart
 * @property {'image'} type
 * @property {string} image        // data:<mime>;base64,...
 * @property {string} [mimeType]
 * @typedef {Object} CcReasoningPart
 * @property {'reasoning'} type
 * @property {string} text
 * @typedef {Object} CcToolCallPart
 * @property {'tool-call'} type
 * @property {string} toolCallId
 * @property {string} toolName
 * @property {string|object} input
 * @typedef {Object} CcToolResultPart
 * @property {'tool-result'} type
 * @property {string} toolCallId
 * @property {string} toolName
 * @property {{ type: 'text', value: string }} output
 * @typedef {CcTextPart|CcImagePart|CcReasoningPart|CcToolCallPart|CcToolResultPart} CcContentPart
 */

/**
 * wire 格式的单条消息（buildCcRequest 的 ccMessages 元素）。
 * @typedef {Object} CcMessage
 * @property {'user'|'assistant'|'tool'} role
 * @property {CcContentPart[]} content
 */

/**
 * 信封 params 块。
 * @typedef {Object} CcRequestParams
 * @property {string} model
 * @property {CcMessage[]} messages
 * @property {CcSystemBlock[]} [system]
 * @property {number} max_tokens
 * @property {true} stream            // CC API 总是 stream
 * @property {number} [temperature]
 * @property {string} [reasoning_effort]
 * @property {{ name: string, description: string, input_schema: object }[]} tools
 * @property {{ type: 'auto'|'none'|'any'|'tool', name?: string }} [tool_choice]
 * @property {boolean} [parallel_tool_calls]
 */

/**
 * /alpha/generate 的 9 键信封（threadId 由 forwardToCC 重排时插入）。
 * @typedef {Object} CcRequestBody
 * @property {{ workingDir: string, date: string, environment: string, structure: string[],
 *   isGitRepo: boolean, currentBranch: string, mainBranch: string, gitStatus: string,
 *   recentCommits: string[] }} config
 * @property {null} memory
 * @property {null} taste
 * @property {null} skills
 * @property {'standard'} permissionMode
 * @property {string} mode
 * @property {CcRequestParams} params
 */

/**
 * @returns {CcRequestBody}
 */
export function buildCcRequest(openaiReq) {
  const { model, messages, max_tokens, temperature, tools, stream, reasoning_effort, tool_choice, parallel_tool_calls, prompt_cache_key } = openaiReq;

  // 提取系统提示：OpenAI 的 system / developer 都映射为系统提示。
  // 形态对齐 CLI 的 toWireSystem —— **块数组**，非最后一块补 \n，cache_control 逐块保留。
  // （CLI 的 composeSystemPrompt：基础提示词是字符串时发字符串、是 sections 时发块数组；
  //   真机验证两种形态服务端都接受，见 PROTOCOL-FACTS-1.53.1.md。这里统一用块数组，
  //   才能把客户端标在 system 上的缓存断点原样送上去。）
  const systemMsgs = messages.filter(m => m.role === 'system' || m.role === 'developer');
  const systemBlocks = [];
  for (const m of systemMsgs) {
    if (typeof m.content === 'string') {
      if (m.content) systemBlocks.push({ type: 'text', text: m.content });
    } else if (Array.isArray(m.content)) {
      for (const c of m.content) {
        const text = c?.text ?? c?.content ?? '';
        if (text === '' && !c?.cache_control) continue;
        const block = { type: 'text', text: String(text) };
        if (c?.cache_control) block.cache_control = c.cache_control;
        systemBlocks.push(block);
      }
    } else if (m.content != null) {
      systemBlocks.push({ type: 'text', text: String(m.content) });
    }
  }
  for (let i = 0; i < systemBlocks.length - 1; i++) systemBlocks[i].text += '\n';
  const chatMessages = messages.filter(m => m.role !== 'system' && m.role !== 'developer');

  // Build tool_call_id → tool_name reverse lookup
  // 名字原样透传（理由见 toWireToolName 删除处的注释）。
  const toolNameMap = {};
  for (const msg of chatMessages) {
    if (msg.role === 'assistant' && msg.tool_calls) {
      for (const tc of msg.tool_calls) {
        if (tc.id) {
          toolNameMap[tc.id] = tc.function?.name || '';
        }
      }
    }
  }

  // 转换 messages 为 CC 格式
  const ccMessages = chatMessages.map(msg => {
    if (msg.role === 'user') {
      if (typeof msg.content === 'string') {
        return { role: 'user', content: [{ type: 'text', text: msg.content }] };
      }
      // 多模态：数组 content 原样透传（text + image_url → CC image 格式）
      if (Array.isArray(msg.content)) {
        const parts = msg.content.map(part => {
          if (part.type === 'image_url') {
            const url = part.image_url?.url || '';
            // CC CLI 真实格式: { type: "image", image: "data:<mime>;base64,...", mimeType: "<mime>" }
            const mediaType = /^data:([^;,]+)/.exec(url)?.[1];
            const imagePart = { type: 'image', image: url };
            if (mediaType) imagePart.mimeType = mediaType;
            return imagePart;
          }
          return part;
        }).filter(Boolean);
        return { role: 'user', content: parts };
      }
      return { role: 'user', content: [{ type: 'text', text: String(msg.content) }] };
    }
    if (msg.role === 'assistant') {
      const parts = [];
      // 思考内容必须回传：CC 在 thinking 模式下校验 reasoning 是否随历史带回，
      // 丢弃会让上游直接拒绝。次序也必须与 CC CLI 的抓包格式一致 ——
      // [reasoning, text, tool-call]，reasoning 在最前。
      if (msg.reasoning_content) {
        parts.push({ type: 'reasoning', text: msg.reasoning_content });
      }
      if (msg.content && typeof msg.content === 'string') {
        if (msg.content) parts.push({ type: 'text', text: msg.content });
      } else if (msg.content && Array.isArray(msg.content)) {
        for (const part of msg.content) {
          if (!part) continue;
          if (part.type === 'text') parts.push(part);
          // 客户端直接把 reasoning 放在 content 数组里时同样透传；
          // 已有 reasoning_content 字段则不重复
          else if (part.type === 'reasoning' && !msg.reasoning_content) parts.push(part);
        }
      }
      if (msg.tool_calls) {
        for (const tc of msg.tool_calls) {
          parts.push({
            type: 'tool-call',
            toolCallId: tc.id,
            toolName: tc.function?.name || '',
            input: (typeof tc.function?.arguments === 'string' ? tryParseJSON(tc.function.arguments) : (tc.function?.arguments || {})),
          });
        }
      }
      return { role: 'assistant', content: parts };
    }
    if (msg.role === 'tool') {
      // toolName 与上面 tool-call 里的一致（同一张 map），不重命名
      return {
        role: 'tool',
        content: [{
          type: 'tool-result',
          toolCallId: msg.tool_call_id,
          toolName: toolNameMap[msg.tool_call_id] || msg.name || '',
          output: { type: 'text', value: toWireToolOutputValue(msg.content) },
        }],
      };
    }
    // 未知 role 兜底：归一化为 user 并保证 content 为数组，避免 CC 校验拒绝
    return { role: 'user', content: [{ type: 'text', text: String(msg.content ?? '') }] };
  });

  // 缓存断点：system 是块数组，断点可以原样留在 system 上（CLI 的 systemSections[].cache 同义）。
  // 客户端已在任意消息块 / system 块上打过断点就保留；否则若给了 OpenAI 系的 prompt_cache_key，
  // 把断点落在 system 最后一块 —— 缓存按前缀计算，system 正是最前的那段前缀。
  const hasCacheMarker = systemBlocks.some(b => b.cache_control) || ccMessages.some(msg =>
    Array.isArray(msg.content) && msg.content.some(part => part?.cache_control));
  if (prompt_cache_key && !hasCacheMarker && systemBlocks.length) {
    systemBlocks[systemBlocks.length - 1].cache_control = { type: 'ephemeral' };
  }

  const body = {
    config: {
      // 伪造的项目目录（不再发宿主真实 cwd）；environment 用伪装的平台词，与指纹保持自洽
      workingDir: DEVICE_PROFILE.projectDir,
      date: getDateStr(),
      environment: DEVICE_PROFILE.platform,
      structure: [],
      isGitRepo: false,
      currentBranch: '',
      mainBranch: '',
      gitStatus: '',
      recentCommits: [],
    },
    memory: null,
    taste: null,
    skills: null,          // CLI 发 null，不是空串
    permissionMode: 'standard',
    mode: CFG.cliMode || 'agent',
    // threadId 需为合法 UUID，否则整键省略（CLI 的 toWireThreadId）—— 在 forwardToCC 拿到 sessionId 后补
    params: {
      model: model || 'deepseek/deepseek-v4-flash',
      messages: ccMessages,
      max_tokens: Math.min(max_tokens || 64000, 200000),
      stream: true,  // CC API 总是 stream
    },
  };

  // 条件字段
  if (systemBlocks.length) {
    body.params.system = systemBlocks;
  } else if (CFG.emptySystemPlaceholder) {
    // CC 上游在 params.system 缺省时会注入自身约 7.5K token 的默认提示词（进入
    // 默认上下文/前缀路径），既产生大量 cached tokens 又污染对话（模型会以为
    // 自己在 CC 的可执行目录里，见 issue #17）。发一个空格占位即可绕过，
    // 真机验证 prompt_tokens 从 7653 降到 85。
    // 默认开启；config.json 设 "emptySystemPlaceholder": false 或环境变量
    // CC_EMPTY_SYSTEM_PLACEHOLDER=false 可关闭（回到原生的缺省行为）。
    body.params.system = [{ type: 'text', text: ' ' }];
  }
  if (temperature !== undefined) {
    body.params.temperature = temperature;
  }
  if (reasoning_effort !== undefined) {
    body.params.reasoning_effort = reasoning_effort;
  }
  // CLI 总是下发 tools（没有工具时是空数组）—— 空数组与缺键在 wire 上可观测，这里对齐
  // CLI 的 toWireTools：只有 name / description / input_schema，没有 type 字段；
  // 且**不做**任何名字重写（理由见下面「工具名重写整段删除」的注释）
  body.params.tools = (tools || []).map(t => ({
      name: t.function?.name || t.name || '',
      description: t.function?.description || t.description || '',
      input_schema: t.function?.parameters || t.input_schema || { type: 'object', properties: {} },
    }));
  if (tool_choice !== undefined) {
    if (tool_choice === 'none' || (typeof tool_choice === 'object' && tool_choice?.type === 'none')) {
      // none 表示本轮禁用工具：CC 上游 tool_choice 枚举只有 auto / any / tool，
      // 传 none 会被 CC 以 400 拒绝。语义上清空 tools 且不下发 tool_choice。
      body.params.tools = [];
    } else if (typeof tool_choice === 'string') {
      const map = { 'auto': 'auto', 'required': 'any' };
      body.params.tool_choice = { type: map[tool_choice] || 'auto' };
    } else if (tool_choice.type === 'function') {
      // OpenAI object → Anthropic object
      body.params.tool_choice = { type: 'tool', name: tool_choice.function?.name };
    } else {
      body.params.tool_choice = tool_choice;
    }
  }
  if (parallel_tool_calls !== undefined) {
    body.params.parallel_tool_calls = parallel_tool_calls;
  }

  return body;
}

// ── 工具名为什么一个都不重命名（已删掉的别名表的墓志铭） ──────────────
// 上游 d063b47 曾引入一张 4 项别名表并作用于 params.tools[].name。查 CLI 源码后
// （command-code@1.54.0 dist/cli.mjs）确认：**wire 协议里没有工具重命名这回事**。
//
// CLI 里确实存在两个改名的函数，但都不适用于反代：
//
//   toWireToolName(e){return e===rw?nw:e}      // rw="tool_search" → nw="search_tools"
//     —— 只作用在 toWireMessages（tool-call 与 tool-result，两边同名），
//        不作用在 toWireTools（声明原样下发）。它的存在前提是 CLI 自己退役过
//        tool_search 这个名字：createRetiredToolSearchTool 给的 visible:()=>false，
//        该工具从不进 params.tools，只有重放旧会话时历史里才会残留这个旧名。
//
//   resolveToolNameAlias(ow 表)                 // bash_output/task_output/read_multiple_files
//     —— 被工具执行器调用：模型喊了退役名时本地按新名跑，回一句给模型看的
//        "Repair note"，并按 defaults 补参（task_output 会补 wait:"exit"）。
//        这是执行语义、不是 wire 变换。
//
// 反代没有这个前提：params.tools 由下游客户端给出，proxy 没有 catalog、没有退役名，
// 请求里出现的每个名字对 proxy 来说都是当前名。若强行重命名，一旦客户端恰好声明了
// 一个叫 tool_search 的工具，就会变成「声明 tool_search、消息 search_tools」——
// 下游按自己声明的名字派发不到工具（issue #36 / #37 的根因）。
//
// 因此这里全程原样透传。若将来真要支持「重放真实 CLI 旧会话」，正确做法是**入站**
// 归一化 + 显式开关，并连 defaults 一起补，与 resolveToolNameAlias 同语义；
// 绝不要做成「上行改、下行不改」。

// CLI 的 toWireToolOutput：只取文本块，用 '\n' 拼接
function toWireToolOutputValue(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.filter(c => c && c.type === 'text').map(c => c.text ?? '').join('\n');
  }
  return content == null ? '' : String(content);
}

/**
 * 按请求内容派生 UUID：apiKey + model + system + 首个非 user 消息之前的连续 user 文本。
 * @param {string} apiKey 上游账号 key
 * @param {CcRequestBody} ccBody buildCcRequest 的返回值
 * @returns {string} UUID 字符串
 */
function deriveSessionId(apiKey, ccBody) {
  const params = (ccBody && ccBody.params) || {};
  // 逐块喂入，'\0'分隔
  const h = crypto.createHash('sha1');
  h.update(apiKey || '').update('\0');
  h.update(params.model || '').update('\0');
  if (Array.isArray(params.system)) {
    for (const b of params.system || []) {
      if (b && typeof b.text === 'string') h.update(b.text).update('\0');
    }
  }
  for (const msg of params.messages || []) {
    if (msg.role !== 'user') break; // assistant / tool 起始后的输入不参与派生
    if (!Array.isArray(msg.content)) continue;
    for (const p of msg.content) {
      if (p.type === 'text' && typeof p.text === 'string') h.update(p.text).update('\0');
    }
  }
  const bytes = h.digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function getSessionId(incomingHeaders, apiKey, promptCacheKey, ccBody) {
  // 优先从客户端传来的 session 类 header 获取
  const candidates = [
    incomingHeaders['x-session-id'],
    incomingHeaders['x-claude-code-session-id'],
    incomingHeaders['session_id'],
    promptCacheKey,
  ];
  for (const id of candidates) {
    if (id && typeof id === 'string' && id.length >= 8) return id;
  }
  // 客户端未提供会话标识时按请求内容派生
  return deriveSessionId(apiKey, ccBody);
}

/**
 * 转发到 CC 上游。threadId 按 CLI 的键顺序重排后插入信封。
 */
export async function forwardToCC(body, apiKey, incomingHeaders = {}, signal, promptCacheKey) {
  const url = `${CFG.apiBase}/alpha/generate`;
  const traceparent = generateTraceparent();
  const sessionId = getSessionId(incomingHeaders, apiKey, promptCacheKey, body);
  // CLI 的 toWireThreadId：只有合法 UUID 才放进信封，否则整个键省略。
  // 同时按 CLI 的键顺序重排：config, memory, taste, skills, permissionMode, threadId, mode, params
  if (isWireUuid(sessionId)) {
    const ordered = {};
    for (const k of ['config', 'memory', 'taste', 'skills', 'permissionMode']) ordered[k] = body[k];
    ordered.threadId = sessionId;
    for (const k of ['mode', 'promptCache', 'params']) if (k in body) ordered[k] = body[k];
    body = ordered;
  }

  // 与 CLI 的 buildCommandAuthHeaders 对齐：没有 x-co-flag；User-Agent 固定 "cli"
  const headers = {
    'Content-Type': 'application/json',
    'User-Agent': 'cli',
    'x-command-code-version': CC_VERSION,
    'x-cli-environment': 'production',
    'x-project-slug': slugifyProjectPath(DEVICE_PROFILE.projectDir),
    'x-taste-learning': 'false',
    'x-session-id': sessionId,
    'Authorization': `Bearer ${apiKey}`,
    'traceparent': traceparent,
  };

  if (CFG.zdr || incomingHeaders['x-cmd-zdr'] === '1') {
    headers['x-cmd-zdr'] = '1';
  }

  const response = await upstreamFetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal,
  });

  return response;
}
