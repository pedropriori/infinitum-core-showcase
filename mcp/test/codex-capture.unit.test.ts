import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { collectCodex, inventoryCodex, inventoryPage, recoverEvent, toolLinks } from '../src/hook/codex-capture.ts';

const source = { path: '/fixture.jsonl', machine: 'fixture' };
const row = (type: string, payload: object): string => `${JSON.stringify({ type, payload })}\n`;
const meta = row('session_meta', { id: 'session', cli_version: 'test' });
const usage = row('token_usage_record', { response_id: 'response', usage: { input_tokens: 100, cached_input_tokens: 30, output_tokens: 8 } });

test('replay, append e cauda parcial preservam IDs, bytes UTF-8 e consumo único', () => {
  const boot = row('response_item', { type: 'message', id: 'boot', role: 'developer', content: [{ text: 'Infinitum Core (infinitum-hook, contexto de início) ação' }] });
  const first = Buffer.from(meta + boot + usage);
  const a = collectCodex(first, source);
  const replay = collectCodex(first, source, a);
  assert.equal(replay.new_events, 0);
  assert.deepEqual(replay.events, a.events);
  assert.deepEqual(replay.usage, { calls: 1, input: 100, cached_input: 30, output: 8 });
  assert.equal(a.coverage.client_boot.length, 1);
  assert.equal(a.coverage.generated_boot, 'not_captured');
  const pending = collectCodex(Buffer.concat([first, Buffer.from('{"type":')]), source, a);
  assert.equal(pending.pending_bytes, 8);
  assert.equal(pending.cursor.bytes, first.length);
  const append = collectCodex(Buffer.from(first.toString() + usage + row('event_msg', { type: 'task_complete' })), source, pending);
  assert.equal(append.new_events, 1);
  assert.equal(append.usage.calls, 1);
  assert.deepEqual(append.events.slice(0, a.events.length), a.events);
  assert.equal(append.state, 'unknown');
  const e = a.events[1];
  assert.ok(e);
  assert.equal((recoverEvent(first, e).payload as { id: string }).id, 'boot');
});

test('não aceita prefixo reescrito, formato inválido, corrupção completa ou uso sem identidade', () => {
  const a = collectCodex(Buffer.from(meta), source);
  assert.throws(() => collectCodex(Buffer.from(meta.replace('session', 'changed')), source, a), /CAPTURE_REWRITTEN/);
  assert.throws(() => collectCodex(Buffer.alloc(0), source, a), /CAPTURE_REWRITTEN/);
  assert.throws(() => collectCodex(Buffer.from(meta), { ...source, machine: 'other' }, a), /CAPTURE_CURSOR/);
  assert.throws(() => collectCodex(Buffer.from(meta + 'broken\n'), source), /CAPTURE_JSON/);
  assert.throws(() => collectCodex(Buffer.from('{}\n'), source), /CAPTURE_FORMAT/);
  assert.throws(() => collectCodex(Buffer.from(meta + row('token_usage_record', { usage: {} })), source), /CAPTURE_USAGE/);
  assert.throws(() => collectCodex(Buffer.from(meta + usage.replace('"cached_input_tokens":30', '"cached_input_tokens":101')), source), /CAPTURE_USAGE/);
  const e = a.events[0];
  assert.ok(e);
  assert.throws(() => recoverEvent(Buffer.alloc(0), e), /CAPTURE_REFERENCE/);
});

test('correlação exige call_id; uso por response_id não atribui consultas por proximidade', () => {
  const raw = Buffer.from(meta + row('response_item', { type: 'function_call', id: 'tool', call_id: 'call', name: 'read_task' }) + usage + row('response_item', { type: 'function_call_output', call_id: 'call', output: 'done_when' }));
  const a = collectCodex(raw, source);
  const links = toolLinks(a);
  assert.equal(links.length, 1);
  assert.equal(links[0]?.results.length, 1);
  assert.equal(links[0].response_id, null);
  assert.equal(a.events.find(e => e.type === 'token_usage_record')?.response_id, 'response');
});

test('conflito de identidade, formato desconhecido e ausência de uso são explícitos', () => {
  const a = collectCodex(Buffer.from(meta + usage + usage.replace('100', '101') + row('future', { x: 1 })), source);
  assert.ok(a.diagnostics.some(s => s.startsWith('IDENTITY_CONFLICT')));
  assert.ok(a.diagnostics.some(s => s.startsWith('UNSUPPORTED')));
  assert.equal(a.usage.input, 100);
  const b = collectCodex(Buffer.from(meta + row('event_msg', { type: 'token_count', info: { last_token_usage: { input_tokens: 200 } } })), source);
  assert.equal(b.usage.calls, 0);
  assert.ok(b.diagnostics.includes('USAGE_WITH_RESPONSE_ID_MISSING'));
});

test('raciocínio privado não entra no índice; ausência de newline aguarda confirmação', () => {
  const a = collectCodex(Buffer.from(meta + row('response_item', { type: 'reasoning', id: 'private', encrypted_content: 'secret' }) + row('event_msg', { type: 'item_completed', item: { type: 'Reasoning', id: 'private2' } })), source);
  assert.equal(a.events.length, 1);
  assert.equal(collectCodex(Buffer.from(meta.trimEnd()), source).events.length, 0);
});

test('inventário inclui ativas/arquivo/erros, pagina sem corte e detecta alteração do conjunto', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'codex-capture-'));
  try {
    mkdirSync(path.join(dir, 'archived'));
    writeFileSync(path.join(dir, 'open.jsonl'), meta);
    writeFileSync(path.join(dir, 'archived', 'old.jsonl'), row('session_meta', { id: 'old' }));
    writeFileSync(path.join(dir, 'bad.jsonl'), 'bad\n');
    const a = inventoryCodex([dir, path.join(dir, 'absent')]);
    assert.equal(a.entries.length, 3);
    assert.equal(a.errors.length, 1);
    assert.equal(a.entries.filter(e => e.error !== null).length, 1);
    const one = inventoryPage(a, 1);
    assert.ok(one.next);
    const two = inventoryPage(a, 2, one.next);
    assert.equal(two.entries.length, 2);
    assert.equal(two.next, null);
    assert.throws(() => inventoryPage(a, 1, { fingerprint: 'changed', offset: 1 }), /CAPTURE_PAGE/);
    assert.throws(() => inventoryPage(a, 0), /CAPTURE_PAGE/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
