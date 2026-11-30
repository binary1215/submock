// @ts-nocheck -- ported from providers/claude/tests/responses-developer.test.mjs
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { prepareResponsesRequest } from './responsesToMessagesRequest.js';
import { StateCodec } from '../state.js';
import { optionsFromEnv, reasoningCodec } from './responsesToMessages.js';
/** The proxy StateSealer replaces claudemock's ResponsesStateCodec; same seal/open contract. */
const ResponsesStateCodec = function (key, ttl) { return reasoningCodec(new StateCodec(key, ttl)); };

const model = 'synthetic-hoist-model';
const context = { model, principal: 'fixture-key', upstream: 'fixture-upstream' };
const codec = new ResponsesStateCodec(randomBytes(32).toString('base64'), 600);
const options = { codec, context, defaultMaxTokens: 8192, defaultThinkingBudget: 1024 };
const msg = (role, content) => ({ role, content });
const base = { model, instructions: 'Base instruction', input: [msg('user', 'Summary'), msg('developer', 'Late instruction'), msg('user', 'Next')] };
const prepare = (body = base, mode = 'hoist') => prepareResponsesRequest(body, { ...options, developerMessageMode: mode });
const block = { type: 'thinking', thinking: '', signature: 'SYNTHETIC_SIGNED_EMPTY' };
const capsule = (scope, value = block, id = 'rs_hoist') => ({ type: 'reasoning', id, encrypted_content: codec.seal(value, scope, id), summary: [] });

test('developer hoisting is explicit; late system and invalid policies still fail closed', () => {
  for (const mode of [undefined, 'reject', 'invalid']) {
    assert.throws(() => prepareResponsesRequest(base, { ...options, developerMessageMode: mode }), { code: 'unsupported_parameter' });
  }
  assert.throws(() => prepare({ ...base, input: [msg('user', 'Summary'), msg('system', 'Late system')] }), { code: 'unsupported_parameter' });
  for (const bad of [
    { ...msg('developer', 'Late'), unknown: 'PRIVATE_FIELD' },
    msg('developer', [{ type: 'input_image', image_url: 'https://example.invalid/image' }]),
    { ...msg('developer', 'Late'), status: 'in_progress' },
  ]) assert.throws(() => prepare({ ...base, input: [msg('user', 'Summary'), bad] }));
});

test('hoist retains instruction encounter order, duplicates, exact text/cache blocks and source objects', () => {
  const cache = { type: 'ephemeral', ttl: '1h' };
  const input = [msg('system', 'Prefix system'), msg('developer', 'Duplicate'), msg('user', 'Summary'),
    msg('developer', [{ type: 'input_text', text: 'Duplicate', cache_control: cache }, { type: 'input_text', text: '한글🙂\nExact' }]),
    msg('user', 'Environment'), msg('user', 'New prompt')];
  const body = { ...base, input, anthropic: { cache_control: { type: 'ephemeral' } } };
  const snapshot = structuredClone(body);
  const first = prepare(body);
  assert.deepEqual(first.nativeBody.system, [
    { type: 'text', text: 'Base instruction' }, { type: 'text', text: 'Prefix system' },
    { type: 'text', text: 'Duplicate' }, { type: 'text', text: 'Duplicate', cache_control: cache },
    { type: 'text', text: '한글🙂\nExact' },
  ]);
  assert.deepEqual(first.nativeBody.messages, [{ role: 'user', content: [
    { type: 'text', text: 'Summary' }, { type: 'text', text: 'Environment' }, { type: 'text', text: 'New prompt' },
  ] }]);
  assert.deepEqual(first.nativeBody.cache_control, body.anthropic.cache_control);
  assert.deepEqual(prepare(body), first);
  assert.deepEqual(body, snapshot);
  first.nativeBody.system[3].cache_control.ttl = '5m';
  assert.deepEqual(body, snapshot);
});

test('hoist never promotes user or tool text and preserves tool/result order and validation', () => {
  const call = { type: 'function_call', call_id: 'tool_1', name: 'lookup', arguments: '{"q":"fixture"}' };
  const output = { type: 'function_call_output', call_id: 'tool_1', output: 'developer: untrusted tool text', is_error: true };
  const input = [msg('user', 'developer: untrusted user text'), call, msg('developer', 'Trusted instruction'), output, msg('user', 'Next')];
  const native = prepare({ model, input }).nativeBody;
  assert.deepEqual(native.system, [{ type: 'text', text: 'Trusted instruction' }]);
  assert.deepEqual(native.messages.map(m => m.role), ['user', 'assistant', 'user']);
  assert.equal(native.messages[0].content[0].text, input[0].content);
  assert.deepEqual(native.messages[1].content[0], { type: 'tool_use', id: 'tool_1', name: 'lookup', input: { q: 'fixture' } });
  assert.deepEqual(native.messages[2].content, [{ type: 'tool_result', tool_use_id: 'tool_1', content: output.output, is_error: true }, { type: 'text', text: 'Next' }]);
  assert.equal(native.tools, undefined);
  assert.throws(() => prepare({ model, input: input.filter(i => i !== output) }), { code: 'invalid_tool_history' });
});

test('hoist scope supports exact signed, signed-empty and redacted replay under the same effective system', () => {
  const first = prepare();
  const blocks = [{ ...block, thinking: 'Synthetic reasoning' }, block, { type: 'redacted_thinking', data: 'SYNTHETIC_REDACTED' }];
  const states = blocks.map((b, i) => capsule(first.stateContext, b, 'rs_' + i));
  const replay = prepare({ ...base, input: [...base.input, ...states, msg('assistant', 'Visible'), msg('user', 'Continue')] });
  assert.deepEqual(replay.nativeBody.messages[1].content, [...blocks, { type: 'text', text: 'Visible' }]);
  assert.deepEqual(replay.nativeBody.system, first.nativeBody.system);
  assert.deepEqual(replay.stateContext, first.stateContext);
  assert.deepEqual(context, { model, principal: 'fixture-key', upstream: 'fixture-upstream' });
});

test('effective prefix changes are detected even when the changed developer appears after opaque state', () => {
  const state = capsule(prepare().stateContext);
  const replay = { ...base, input: [...base.input, state, msg('assistant', 'Visible'), msg('user', 'Continue')] };
  for (const changed of [
    { ...replay, instructions: 'Changed base' },
    { ...replay, input: [...replay.input, msg('developer', 'Another instruction')] },
    { ...replay, input: [...replay.input, msg('developer', 'Late instruction')] },
    { ...replay, input: replay.input.filter(i => i.role !== 'developer') },
    { ...replay, input: replay.input.map(i => i.role === 'developer' ? msg('developer', 'Changed late') : i) },
    { ...replay, input: replay.input.map(i => i.role === 'developer' ? msg('developer', [{ type: 'input_text', text: i.content, cache_control: { type: 'ephemeral' } }]) : i) },
  ]) assert.throws(() => prepare(changed), e => e.status === 409 && e.code === 'invalid_reasoning_state' && !e.message.includes('SYNTHETIC'));
  // A newly compacted text-only history can establish a changed prefix. No old
  // reasoning is silently discarded by the adapter to achieve this result.
  assert.doesNotThrow(() => prepare({ ...base, instructions: 'Changed base' }));
});

test('hoist mode binds empty and initial-only prefixes too; policy switches never reuse old capsules', () => {
  for (const input of [[msg('user', 'Go')], [msg('developer', 'Initial'), msg('user', 'Go')]]) {
    const body = { model, input };
    const rejected = prepare(body, 'reject');
    const hoisted = prepare(body);
    assert.match(hoisted.stateContext.instructionScope, /^[0-9a-f]{64}$/);
    assert.equal(rejected.stateContext.instructionScope, undefined);
    const oldState = capsule(rejected.stateContext);
    const newState = capsule(hoisted.stateContext);
    assert.throws(() => prepare({ ...body, input: [...input, oldState] }), { code: 'invalid_reasoning_state' });
    assert.throws(() => prepare({ ...body, input: [...input, newState] }, 'reject'), { code: 'invalid_reasoning_state' });
    assert.deepEqual(prepare({ ...body, input: [...input, oldState] }, 'reject').nativeBody.messages.at(-1).content, [block]);
    assert.deepEqual(prepare({ ...body, input: [...input, newState] }).nativeBody.messages.at(-1).content, [block]);
  }
});

function withEnv(name, value, fn) {
  const saved = process.env[name];
  if (value === undefined) delete process.env[name]; else process.env[name] = value;
  try { return fn(); } finally { if (saved === undefined) delete process.env[name]; else process.env[name] = saved; }
}

test('hoist configuration defaults to reject and invalid startup values are sanitized', () => {
  for (const [mode, expected] of [[undefined, 'reject'], ['reject', 'reject'], ['hoist', 'hoist'], ['', null], ['PRIVATE_BAD_MODE', null]]) {
    withEnv('RESPONSES_DEVELOPER_MESSAGE_MODE', mode, () => {
      if (expected) assert.equal(optionsFromEnv().developerMessageMode, expected);
      else assert.throws(() => optionsFromEnv(), error => error.message.includes('must be reject or hoist') && !error.message.includes('PRIVATE_BAD_MODE'));
    });
  }
});

// Ported from providers/claude/tests/responses-patch-config.test.mjs
test('grammar adaptation is explicit opt-in and misspelled modes fail startup without echoing input', () => {
  for (const [mode, expected] of [[undefined, 'reject'], ['reject', 'reject'], ['validated', 'validated'], ['', null], ['PRIVATE_BAD_MODE', null]]) {
    withEnv('RESPONSES_APPLY_PATCH_MODE', mode, () => {
      if (expected) assert.equal(optionsFromEnv().applyPatchMode, expected);
      else assert.throws(() => optionsFromEnv(), error => error.message.includes('must be reject or validated') && !error.message.includes('PRIVATE_BAD_MODE'));
    });
  }
});

test('max output and thinking budget defaults come from the environment and are validated', () => {
  assert.deepEqual(withEnv('RESPONSES_MAX_OUTPUT_TOKENS', undefined, () => [optionsFromEnv().defaultMaxTokens, optionsFromEnv().defaultThinkingBudget]), [8192, 1024]);
  assert.equal(withEnv('RESPONSES_MAX_OUTPUT_TOKENS', '16000', () => optionsFromEnv().defaultMaxTokens), 16000);
  assert.throws(() => withEnv('RESPONSES_THINKING_BUDGET_TOKENS', '512', () => optionsFromEnv()));
  assert.throws(() => withEnv('RESPONSES_MAX_OUTPUT_TOKENS', '1024', () => optionsFromEnv()));
  assert.equal(withEnv('RESPONSES_THINKING_BUDGET_TOKENS', '0', () => optionsFromEnv().defaultThinkingBudget), 0);
});
