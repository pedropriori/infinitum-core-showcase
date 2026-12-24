import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { collectClaude, recoverClaudeEvent, inventoryClaude, claudeToolLinks } from '../src/hook/claude-capture.ts';
import { inventoryPage } from '../src/hook/codex-capture.ts';
import { collectConversation, recoverConversationEvent, conversationTools } from '../src/hook/conversation-capture.ts';

const source = { path: '/claude.jsonl', machine: 'fixture' };
const row = (r: object): string => `${JSON.stringify(r)}\n`;
const usage = { input_tokens: 2, cache_read_input_tokens: 30, cache_creation_input_tokens: 8, output_tokens: 4 };
const assistant = (uuid: string, content: unknown[], overrides: object = {}): string => row({ type: 'assistant', sessionId: 'session', version: 'test', uuid, requestId: 'req1', parentUuid: 'parent', isSidechain: false, message: { id: 'msg1', role: 'assistant', model: 'claude-test', usage, content }, ...overrides });
const call = assistant('u1', [{ type: 'thinking', thinking: 'PRIVATE' }, { type: 'tool_use', id: 'call1', name: 'Read', input: { file_path: '/ação.md' } }]);
const result = row({ type: 'user', sessionId: 'session', uuid: 'u2', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call1', content: 'consultado', is_error: false }] } });

test('Claude: permission-mode observado no host é metadado sem payload; formato novo segue diagnosticado', () => {
  const raw = Buffer.from(row({ type: 'permission-mode', sessionId: 'session', permissionMode: 'sentinel-not-copied', privateField: 'private-sentinel' }) + row({ type: 'future-unknown', sessionId: 'session', content: 'not-authorized' }));
  const capture = collectClaude(raw, source);
  assert.ok(!capture.diagnostics.some(d => d.startsWith('UNSUPPORTED:permission-mode')));
  assert.ok(capture.diagnostics.some(d => d.startsWith('UNSUPPORTED:future-unknown')));
  const event = capture.events.find(e => e.type === 'claude:permission-mode');
  assert.ok(event);
  assert.deepEqual(recoverClaudeEvent(raw, event), { type: 'permission-mode', subtype: null, uuid: null, timestamp: null, content: 'unsupported_or_metadata_only' });
});

test('Claude: replay e append preservam IDs e uso único de resposta multipartes', () => {
  const raw = Buffer.from(call);
  const first = collectClaude(raw, source);
  assert.deepEqual(first.usage, { calls: 1, input: 40, cached_input: 30, output: 4 });
  const replay = collectClaude(raw, source, first);
  assert.equal(replay.new_events, 0);
  const next = collectClaude(Buffer.from(call + assistant('u3', [{ type: 'text', text: 'ok' }]) + result), source, replay);
  assert.deepEqual(next.events.slice(0, first.events.length), first.events);
  assert.deepEqual(next.usage, first.usage);
  assert.equal(claudeToolLinks(next)[0]?.results.length, 1);
  assert.equal(claudeToolLinks(next)[0]?.response_id, 'msg1');
  assert.equal(next.events.find(e => e.call_id === 'call1')?.request_id, 'req1');
  assert.equal(next.events.find(e => e.call_id === 'call1')?.parent_uuid, 'parent');
  const pending = collectClaude(Buffer.from(call + '{"type":'), source, first);
  assert.equal(pending.pending_bytes, 8);
  assert.equal(pending.cursor.bytes, raw.length);
  assert.throws(() => collectClaude(Buffer.from(call.replace('ação', 'outra')), source, first), /CAPTURE_REWRITTEN/);
  assert.throws(() => collectClaude(Buffer.alloc(0), source, first), /CAPTURE_REWRITTEN/);
  assert.throws(() => collectClaude(raw, { ...source, machine: 'other' }, first), /CAPTURE_CURSOR/);
});

test('Claude: recuperação de linha mista nunca devolve thinking; hash/índice validados', () => {
  const raw = Buffer.from(call + result);
  const capture = collectClaude(raw, source);
  assert.ok(!JSON.stringify(capture).includes('PRIVATE'));
  for (const event of capture.events) assert.ok(!JSON.stringify(recoverClaudeEvent(raw, event)).includes('PRIVATE'));
  const event = capture.events.find(e => e.type === 'claude:tool_use');
  assert.ok(event);
  assert.deepEqual(recoverClaudeEvent(raw, event), { type: 'tool_use', id: 'call1', name: 'Read', input: { file_path: '/ação.md' } });
  assert.throws(() => recoverClaudeEvent(raw, { ...event, block_index: 0 }), /CAPTURE_PRIVATE/);
  assert.throws(() => recoverClaudeEvent(Buffer.alloc(0), event), /CAPTURE_REFERENCE/);
});

test('Claude: revisões de uso em streaming contam a última observação, sem somar blocos', () => {
  const first = collectClaude(Buffer.from(call), source);
  const final = assistant('u3', [{ type: 'text', text: 'final' }]).replace('"output_tokens":4', '"output_tokens":20');
  const next = collectClaude(Buffer.from(call + final), source, first);
  assert.equal(next.usage.calls, 1);
  assert.equal(next.usage.output, 20);
  assert.deepEqual(next.events.slice(0, first.events.length), first.events);
  assert.ok(next.diagnostics.some(d => d.startsWith('USAGE_REVISED')));
  assert.equal(collectClaude(Buffer.from(call + final), source, next).new_events, 0);
  // A fonte também pode repetir uma observação antiga; a última linha continua sendo
  // o valor observado, sem declarar que o servidor confirmou um total final.
  assert.equal(collectClaude(Buffer.from(call + final + call), source, next).usage.output, 4);
});

test('Claude: erros, identidades conflitantes, uso inválido e tipos novos são explícitos', () => {
  assert.throws(() => collectClaude(Buffer.from('broken\n'), source), /CAPTURE_JSON/);
  assert.throws(() => collectClaude(Buffer.from('{}\n'), source), /CAPTURE_FORMAT/);
  assert.throws(() => collectClaude(Buffer.from(call + result.replace('session"', 'other"')), source), /CAPTURE_IDENTITY/);
  assert.throws(() => collectClaude(Buffer.from(call.replace('"input_tokens":2', '"input_tokens":-1')), source), /CAPTURE_USAGE/);
  assert.throws(() => collectClaude(Buffer.from(call.replace('"id":"msg1",', '')), source), /CAPTURE_USAGE/);
  assert.throws(() => collectClaude(Buffer.from(call.replace('"cache_creation_input_tokens":8', '"cache_creation_input_tokens":8,"cache_creation":{"ephemeral_5m_input_tokens":3,"ephemeral_1h_input_tokens":0}')), source), /CAPTURE_USAGE/);
  const c = collectClaude(Buffer.from(call + call.replace('ação', 'other') + row({ type: 'future' })), source);
  assert.ok(c.diagnostics.some(d => d.startsWith('IDENTITY_CONFLICT')));
  assert.ok(c.diagnostics.some(d => d.startsWith('UNSUPPORTED')));
  const failed = collectClaude(Buffer.from(call + result.replace('"is_error":false', '"is_error":true')), source);
  assert.equal(claudeToolLinks(failed)[0]?.results[0]?.result_status, 'error');
  const linked = collectClaude(Buffer.from(result.replace('"uuid":"u2"', '"uuid":"u2","toolUseResult":{"agentId":"child"}')), source);
  assert.equal(linked.events[0]?.child_agent_id, 'child');
});

test('Claude: boot do cliente não vira boot gerado; sidechain tem identidade e uso próprios', () => {
  const boot = row({ type: 'attachment', attachment: { type: 'hook_additional_context', hookEvent: 'SessionStart', content: 'Infinitum Core infinitum-hook' } });
  const c = collectClaude(Buffer.from(boot + call), source);
  assert.equal(c.coverage.client_boot.length, 1);
  assert.equal(c.coverage.generated_boot, 'not_captured');
  const sub = collectClaude(Buffer.from(assistant('u1', [{ type: 'text', text: 'sub' }], { agentId: 'agent1', isSidechain: true })), source);
  assert.equal(sub.agent_id, 'agent1');
  assert.equal(sub.conversation_id, 'session');
  assert.equal(sub.usage.calls, 1);
  assert.notEqual(sub.events[0]?.id, collectClaude(Buffer.from(call), source).events[0]?.id);
  assert.throws(() => collectClaude(Buffer.from(assistant('u1', [], { agentId: 'agent1', isSidechain: true }) + assistant('u2', [], { agentId: 'agent2', isSidechain: true })), source), /CAPTURE_IDENTITY/);
});

test('contrato comum: despacha cliente explícito, correlaciona e recupera por ID', () => {
  const raw = Buffer.from(call + result);
  const c = collectConversation('claude-code', raw, source);
  assert.equal(conversationTools(c).length, 1);
  assert.equal(collectConversation('claude-code', raw, source, c).capture.new_events, 0);
  assert.throws(() => collectConversation('codex', raw, source, c), /CAPTURE_CURSOR/);
  assert.throws(() => recoverConversationEvent(raw, c, 'absent'), /CAPTURE_EVENT/);
  assert.ok(c.capture.events[0]);
  assert.ok(recoverConversationEvent(raw, c, c.capture.events[0].id));
  const codexRaw = Buffer.from(row({ type: 'session_meta', payload: { id: 'codex' } }));
  assert.equal(collectConversation('codex', codexRaw, source).capture.conversation_id, 'codex');
});

test('Claude: inventário inclui subagentes e pagina sem colapsar sessionId compartilhado', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'claude-capture-'));
  try {
    mkdirSync(path.join(dir, 'subagents'));
    writeFileSync(path.join(dir, 'main.jsonl'), row({ type: 'queue-operation' }) + call);
    writeFileSync(path.join(dir, 'subagents', 'agent.jsonl'), assistant('sub', [], { agentId: 'agent', isSidechain: true }));
    writeFileSync(path.join(dir, 'bad.jsonl'), 'bad\n');
    const inventory = inventoryClaude([dir, path.join(dir, 'absent')]);
    assert.equal(inventory.entries.length, 3);
    assert.equal(inventory.entries.filter(e => e.conversation_id === 'session').length, 2);
    assert.equal(inventory.errors.length, 1);
    const page = inventoryPage(inventory, 1);
    assert.ok(page.next);
    assert.equal(inventoryPage(inventory, 2, page.next).entries.length, 2);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
