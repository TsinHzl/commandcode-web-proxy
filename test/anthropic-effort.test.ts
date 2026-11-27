/**
 * 回归：Anthropic 思考深度 → reasoning_effort 的映射。
 * 背景见 src/anthropic/convert.ts 第 7 步注释：Claude Code adaptive 模式下
 * 真实深度在 output_config.effort，旧实现只读 thinking.effort 导致恒为 medium。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { convertAnthropicToOpenAI } from '../src/anthropic/convert.ts';

const base = {
  model: 'deepseek/deepseek-v4-flash',
  max_tokens: 16000,
  messages: [{ role: 'user', content: 'hi' }],
};

test('output_config.effort=max 必须原样下发（回归：旧代码恒为 medium）', () => {
  const out = convertAnthropicToOpenAI({
    ...base,
    thinking: { type: 'adaptive', display: 'summarized' },
    output_config: { effort: 'max' },
  });
  assert.equal(out.reasoning_effort, 'max');
});

test('全部合法深度均透传，不折成 medium', () => {
  for (const e of ['low', 'medium', 'high', 'xhigh', 'max']) {
    const out = convertAnthropicToOpenAI({
      ...base, thinking: { type: 'adaptive' }, output_config: { effort: e },
    });
    assert.equal(out.reasoning_effort, e, `effort=${e} 应原样透传`);
  }
});

test('output_config.effort 优先于旧变体 thinking.effort', () => {
  const out = convertAnthropicToOpenAI({
    ...base,
    thinking: { type: 'adaptive', effort: 'high' },
    output_config: { effort: 'low' },
  });
  assert.equal(out.reasoning_effort, 'low');
});

test('仅有 thinking.effort（旧变体）时也能透传', () => {
  const out = convertAnthropicToOpenAI({
    ...base, thinking: { type: 'adaptive', effort: 'xhigh' },
  });
  assert.equal(out.reasoning_effort, 'xhigh');
});

test('adaptive 且未给深度时不下发（不臆造 medium）', () => {
  const out = convertAnthropicToOpenAI({
    ...base, thinking: { type: 'adaptive', display: 'summarized' },
  });
  assert.equal(out.reasoning_effort, undefined);
});

test('disabled 不下发 reasoning_effort，即使同时给了 output_config', () => {
  const out = convertAnthropicToOpenAI({
    ...base, thinking: { type: 'disabled' }, output_config: { effort: 'max' },
  });
  assert.equal(out.reasoning_effort, undefined);
});

test('budget_tokens 分档保留', () => {
  const ef = (n: number) => convertAnthropicToOpenAI({
    ...base, thinking: { type: 'enabled', budget_tokens: n },
  }).reasoning_effort;
  assert.equal(ef(32000), 'high');
  assert.equal(ef(6000), 'medium');
  assert.equal(ef(1024), 'low');
});

test('无 thinking 但有 output_config.effort 也透传', () => {
  const out = convertAnthropicToOpenAI({ ...base, output_config: { effort: 'max' } });
  assert.equal(out.reasoning_effort, 'max');
});

test('非法 effort 值被丢弃，不下发脏值', () => {
  const out = convertAnthropicToOpenAI({
    ...base, thinking: { type: 'adaptive' }, output_config: { effort: 'ultra' },
  });
  assert.equal(out.reasoning_effort, undefined);
});

test('大小写与空白归一', () => {
  const out = convertAnthropicToOpenAI({
    ...base, thinking: { type: 'adaptive' }, output_config: { effort: ' MAX ' },
  });
  assert.equal(out.reasoning_effort, 'max');
});
