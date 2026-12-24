import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { CaptureStorage, type StorageOptions, type StoragePolicy } from '../src/hook/capture-storage.ts';
import { captureHookResult } from '../src/hook/capture-runtime.ts';
import type { HookEvent } from '../src/hook/adapters.ts';
import { collectConversation } from '../src/hook/conversation-capture.ts';
import { sha256 } from '../src/hook/codex-capture.ts';
import { z } from 'zod';

const policy: StoragePolicy = { retention_hours: 168, quota_bytes: 10_000_000, reserve_bytes: 100_000, segment_bytes: 8192, log_bytes: 4096, log_hours: 168, tombstone_hours: 720 };
const row = (value: unknown): string => `${JSON.stringify(value)}\n`;
const codex = row({ type: 'session_meta', payload: { id: 'session' } });
const message = row({ type: 'response_item', payload: { type: 'message', id: 'msg', role: 'user', content: [{ type: 'input_text', text: 'public' }] } });
function fixture(t: test.TestContext) {
  const base = mkdtempSync(path.join(os.tmpdir(), 'capture-store-'));
  t.after(() => { rmSync(base, { recursive: true, force: true }); });
  const originals = path.join(base, 'originals'); mkdirSync(originals);
  const source = { path: path.join(originals, 'source.jsonl'), machine: 'fixture' };
  writeFileSync(source.path, codex);
  const options: StorageOptions = { root: path.join(base, 'managed'), protected_roots: [originals], policy, now: () => new Date('2026-10-21T12:00:00Z') };
  return { base, source, options, store: new CaptureStorage(options) };
}
const stateSchema = z.object({ version: z.number(), sources: z.record(z.string(), z.object({
  adapter_version: z.number(), cursor: z.object({ bytes: z.number(), lines: z.number(), prefix_sha256: z.string() }),
  usage: z.object({ calls: z.number(), input: z.number(), cached_input: z.number(), output: z.number() }),
  coverage: z.object({ event_count: z.number(), diagnostics: z.record(z.string(), z.number()), gaps: z.record(z.string(), z.number()) }),
})), batches: z.array(z.object({ id: z.string(), path: z.string(), captured_at: z.string(), expires_at: z.string(), expired_at: z.string().nullable(), event_ids: z.array(z.string()) })) });
function state(options: StorageOptions) {
  const raw: unknown = JSON.parse(readFileSync(path.join(options.root, 'manifest.json'), 'utf8'));
  return stateSchema.parse(raw);
}
const day = 86_400_000;
const start = Date.parse('2026-10-21T12:00:00Z');
const atDay = (options: StorageOptions, days: number) => new CaptureStorage({ ...options, now: () => new Date(start + days * day) });
const claudeRow = (uuid: string, output: number) => row({ type: 'assistant', sessionId: 'claude-fixture', uuid, message: { id: 'response-sentinel', role: 'assistant', model: 'fixture', usage: { input_tokens: 5, output_tokens: output }, content: [{ type: 'text', text: 'public' }] } });

test('storage: vencimento exato bloqueia conteúdo e boot antes da leitura mesmo sem limpeza', t => {
  const { store, source, options } = fixture(t);
  store.collect('codex', source);
  const id = collectConversation('codex', readFileSync(source.path), source).capture.events[0]?.id;
  assert.ok(id);
  const boot = store.preserveBoot({ client: 'codex', machine: 'fixture', conversation_id: 'fixture', harness_version: 'fixture' }, 'generated');
  assert.ok(atDay(options, 7 - 1 / day).recover(id));
  assert.ok(atDay(options, 7 - 1 / day).recoverBoot(boot));
  // Fonte original ausente e segmento adulterado não podem contornar ou preceder o prazo.
  unlinkSync(source.path);
  const content = state(options).batches[0]; assert.ok(content);
  appendFileSync(path.join(options.root, content.path), 'broken');
  assert.throws(() => atDay(options, 7).recover(id), /CAPTURE_EXPIRED/);
  assert.throws(() => atDay(options, 7).recoverBoot(boot), /CAPTURE_EXPIRED/);
  assert.throws(() => atDay(options, 8).preserveBoot({ client: 'codex', machine: 'fixture', conversation_id: 'fixture', harness_version: 'fixture' }, 'generated'), /CAPTURE_EXPIRED/);
  assert.equal(state(options).batches.length, 2);
  assert.ok(atDay(options, 8).health().expired_present_bytes > 0);
});

test('storage: tombstones partem da ausência confirmada e somem no limite sem deixar IDs em manifesto ou relatório', t => {
  const { store, source, options } = fixture(t);
  store.collect('codex', source);
  const id = collectConversation('codex', readFileSync(source.path), source).capture.events[0]?.id;
  assert.ok(id);
  appendFileSync(source.path, message);
  atDay(options, 6).collect('codex', source);
  const batches = state(options).batches;
  assert.equal(batches[0]?.expires_at, new Date(start + 7 * day).toISOString());
  assert.equal(batches[1]?.expires_at, new Date(start + 13 * day).toISOString());
  assert.equal(store.health().current_index_retention.snapshot_files, 0);
  assert.equal(atDay(options, 40).cleanup(true).removed, 2);
  assert.ok(state(options).batches.every(b => b.expired_at === new Date(start + 40 * day).toISOString()));
  atDay(options, 69).cleanup(true);
  assert.throws(() => atDay(options, 69).recover(id), /CAPTURE_EXPIRED/);
  atDay(options, 70).cleanup(true);
  assert.equal(state(options).batches.length, 0);
  assert.ok(!readFileSync(path.join(options.root, 'manifest.json'), 'utf8').includes(id));
  assert.ok(!readFileSync(path.join(options.root, 'health.json'), 'utf8').includes(id));
  assert.throws(() => atDay(options, 70).recover(id), /CAPTURE_REFERENCE/);
  assert.equal(atDay(options, 71).collect('codex', source).new_events, 0);
  assert.equal(state(options).batches.length, 0);
});

for (const client of ['codex', 'claude-code'] as const) {
  test(`storage: ${client} preserva dedupe, uso e append após expirar todo catálogo`, t => {
    const { source, options } = fixture(t);
    const initial = client === 'codex' ? codex + row({ type: 'token_usage_record', payload: { response_id: 'response-sentinel', usage: { input_tokens: 5, cached_input_tokens: 0, output_tokens: 1 } } }) : claudeRow('first', 1);
    writeFileSync(source.path, initial);
    atDay(options, 0).collect(client, source);
    atDay(options, 8).cleanup(true);
    atDay(options, 38).cleanup(true);
    assert.equal(state(options).batches.length, 0);
    const before = Object.values(state(options).sources)[0]; assert.ok(before);
    const suffix = client === 'claude-code' ? initial + claudeRow('revised', 3) : initial + message;
    appendFileSync(source.path, suffix);
    const appended = atDay(options, 40).collect(client, source);
    assert.ok(appended.new_events > 0);
    const full = collectConversation(client, readFileSync(source.path), source);
    const current = Object.values(state(options).sources)[0]; assert.ok(current);
    assert.deepEqual(current.usage, full.capture.usage);
    assert.deepEqual(current.cursor, full.capture.cursor);
    assert.equal(current.coverage.event_count, full.capture.events.length);
    if (client === 'claude-code') {
      assert.equal(current.usage.calls, 1);
      assert.equal(current.usage.output, 3);
      assert.equal(current.coverage.diagnostics.USAGE_REVISED, 1);
    }
    const content = state(options).batches.map(b => readFileSync(path.join(options.root, b.path), 'utf8')).join('');
    for (const old of collectConversation(client, Buffer.from(initial), source).capture.events) assert.ok(!content.includes(JSON.stringify(old.id)), 'não copia eventos anteriores ao cursor');
    assert.equal(atDay(options, 40).collect(client, source).new_events, 0);
    assert.equal(sha256(readFileSync(source.path)), sha256(initial + suffix));
  });
}

test('storage: fonte ausente/truncada/reescrita deixa cursor e uso intactos com lacuna por código', t => {
  const { source, options, store } = fixture(t);
  const original = codex + message;
  writeFileSync(source.path, original);
  store.collect('codex', source);
  const before = Object.values(state(options).sources)[0]; assert.ok(before);
  for (const broken of [null, codex, original.replace('public', 'mutate')]) {
    if (broken === null) unlinkSync(source.path); else writeFileSync(source.path, broken);
    assert.throws(() => atDay(options, 40).collect('codex', source), /CAPTURE_SOURCE|CAPTURE_REWRITTEN/);
    const after = Object.values(state(options).sources)[0]; assert.ok(after);
    assert.deepEqual(after.cursor, before.cursor);
    assert.deepEqual(after.usage, before.usage);
    assert.ok(Object.keys(after.coverage.gaps).length);
  }
  writeFileSync(source.path, original + row({ type: 'event_msg', payload: { type: 'task_complete' } }));
  assert.equal(atDay(options, 40).collect('codex', source).new_events, 1);
});

test('storage: falha depois do commit conserva novo cursor e replay não recopia o lote', t => {
  const { source, options, store } = fixture(t);
  store.collect('codex', source);
  appendFileSync(source.path, message);
  let once = true;
  const failing = new CaptureStorage({ ...options, after(operation) { if (operation === 'manifest' && once) { once = false; throw new Error('[INJECTED_AFTER_COMMIT] operação seguinte falhou'); } } });
  assert.throws(() => failing.collect('codex', source), /INJECTED_AFTER_COMMIT/);
  const durable = Object.values(state(options).sources)[0]; assert.ok(durable);
  assert.equal(durable.cursor.bytes, Buffer.byteLength(codex + message));
  assert.equal(store.collect('codex', source).new_events, 0);
  assert.equal(state(options).batches.length, 2);
  assert.equal(store.health().untracked_count, 0);
});

for (const stage of ['before-segment', 'after-segment'] as const) {
  test(`storage: falha ${stage} não avança cursor; órfãos são visíveis e preservados`, t => {
    const { store, options, source } = fixture(t);
    store.collect('codex', source);
    const before = Object.values(state(options).sources)[0]; assert.ok(before);
    appendFileSync(source.path, message);
    const inject: NonNullable<StorageOptions['before']> = operation => { if (operation === 'segment') throw new Error('[INJECTED_SEGMENT] stopped'); };
    const failing = new CaptureStorage({ ...options, ...(stage === 'before-segment' ? { before: inject } : { after: inject }) });
    assert.throws(() => failing.collect('codex', source), /INJECTED_SEGMENT/);
    assert.deepEqual(Object.values(state(options).sources)[0]?.cursor, before.cursor);
    assert.equal(store.health().untracked_count, stage === 'after-segment' ? 1 : 0);
    if (stage === 'after-segment') {
      assert.equal(store.health().event_catalog_retention.state, 'unknown_with_orphans');
      atDay(options, 100).cleanup(true);
      assert.equal(store.health().untracked_count, 1);
    }
    assert.equal(store.collect('codex', source).new_events, 1);
    assert.equal(store.collect('codex', source).new_events, 0);
  });
}

test('storage: reserva recusa append mantendo uso/cursor e todos os bytes sob cota', t => {
  const { source, options } = fixture(t);
  const limited = { ...options, policy: { ...policy, quota_bytes: 15_000, reserve_bytes: 8_000 } };
  const store = new CaptureStorage(limited);
  store.collect('codex', source);
  const before = Object.values(state(limited).sources)[0]; assert.ok(before);
  appendFileSync(source.path, row({ type: 'response_item', payload: { type: 'message', id: 'large', content: [{ type: 'input_text', text: 'x'.repeat(5000) }] } }));
  assert.throws(() => store.collect('codex', source), /CAPTURE_STORAGE_FULL/);
  const after = Object.values(state(limited).sources)[0]; assert.ok(after);
  assert.deepEqual(after.cursor, before.cursor);
  assert.deepEqual(after.usage, before.usage);
  assert.ok(store.health().managed_bytes <= limited.policy.quota_bytes);
  assert.equal(store.health().paused, 'CAPTURE_STORAGE_FULL');
});

test('storage: replay não renova prazo e observação nova remove diagnóstico vencido sem restaurar texto', t => {
  const { store, options, source } = fixture(t);
  store.collect('codex', source);
  const expires = state(options).batches[0]?.expires_at;
  store.recordFailure(new Error('[SYNTHETIC] response-sentinel texto-que-nao-deve-permanecer'));
  assert.ok(!readFileSync(path.join(options.root, 'manifest.json'), 'utf8').includes('texto-que-nao-deve-permanecer'));
  atDay(options, 6).collect('codex', source);
  assert.equal(state(options).batches[0]?.expires_at, expires);
  atDay(options, 8).collect('codex', source);
  assert.equal(store.health().failures.length, 0);
  assert.equal(state(options).batches[0]?.expires_at, expires);
});

test('storage: marcador mínimo não conserva eventos, revisões, diagnósticos com IDs ou snapshots por append', t => {
  const { options, source } = fixture(t);
  const prefix = claudeRow('first', 1);
  writeFileSync(source.path, prefix);
  atDay(options, 0).collect('claude-code', source);
  const firstBytes = Buffer.byteLength(JSON.stringify(Object.values(state(options).sources)));
  for (let i = 1; i <= 16; i++) {
    appendFileSync(source.path, claudeRow(`append-${i}`, i + 1));
    atDay(options, i).collect('claude-code', source);
  }
  atDay(options, 40).cleanup(true);
  atDay(options, 70).cleanup(true);
  const text = readFileSync(path.join(options.root, 'manifest.json'), 'utf8');
  for (const forbidden of ['response-sentinel', 'append-1', 'usage_latest', 'reference', 'event_ids', 'public']) assert.ok(!text.includes(forbidden), forbidden);
  const finalBytes = Buffer.byteLength(JSON.stringify(Object.values(state(options).sources)));
  assert.ok(finalBytes - firstBytes < 100, `marcador variou só ${finalBytes - firstBytes} bytes`);
  assert.equal(atDay(options, 70).health().current_index_retention.snapshot_files, 0);
  assert.equal(atDay(options, 70).health().categories.indexes, 0);
  assert.equal(state(options).batches.length, 0);
  assert.equal(Object.keys(state(options).sources).length, 1);
});

test('storage: formato antigo e versão do adaptador incompatível falham sem conversão ou replay silencioso', t => {
  const { options, source, store } = fixture(t);
  store.collect('codex', source);
  const target = path.join(options.root, 'manifest.json');
  const original = readFileSync(target, 'utf8');
  writeFileSync(target, original.replace('"version":2', '"version":1'));
  assert.throws(() => store.collect('codex', source), /CAPTURE_MANIFEST/);
  assert.equal(readFileSync(target, 'utf8'), original.replace('"version":2', '"version":1'));
  writeFileSync(target, original.replace('"adapter_version":1', '"adapter_version":999'));
  assert.throws(() => store.collect('codex', source), /CAPTURE_CURSOR/);
  assert.equal(Object.values(state(options).sources)[0]?.adapter_version, 999);
});
test('storage: replay, append, reabertura e cauda incompleta mantêm cursor e conteúdo incremental', t => {
  const { store, source, options } = fixture(t);
  assert.equal(store.collect('codex', source).new_events, 1);
  const firstId = collectConversation('codex', Buffer.from(codex), source).capture.events[0]?.id;
  assert.ok(firstId);
  assert.ok(store.recover(firstId));
  const initial = store.health().categories.content;
  assert.equal(store.health().current_index_retention.time_pruning, false);
  assert.equal(store.health().current_index_retention.activation_review_required, true);
  assert.equal(store.health().current_index_retention.source_count, 1);
  assert.ok(store.health().current_index_retention.logical_bytes > 0);
  assert.equal(new CaptureStorage(options).collect('codex', source).new_events, 0);
  assert.equal(store.collect('codex', { machine: source.machine, path: source.path }).new_events, 0);
  assert.equal(Object.keys(state(options).sources).length, 1);
  assert.equal(store.health().categories.content, initial);
  appendFileSync(source.path, message + '{');
  assert.equal(store.collect('codex', source).new_events, 1);
  assert.equal(store.collect('codex', source).cursor_bytes, Buffer.byteLength(codex + message));
  assert.equal(store.health().untracked_count, 0);
  assert.equal(store.health().missing_references.length, 0);
  writeFileSync(source.path, codex.replace('session', 'changed'));
  assert.throws(() => store.collect('codex', source), /CAPTURE_REWRITTEN/);
});
test('storage: falha de manifesto mantém cursor confirmado e expõe arquivos órfãos sem apagá-los', t => {
  const { store, source, options } = fixture(t);
  store.collect('codex', source);
  const before = readFileSync(path.join(options.root, 'manifest.json'), 'utf8');
  appendFileSync(source.path, message);
  let once = true;
  const failing = new CaptureStorage({ ...options, before(operation) { if (operation === 'manifest' && once) { once = false; throw new Error('[INJECTED_WRITE] falha'); } } });
  assert.throws(() => failing.collect('codex', source), /INJECTED_WRITE/);
  assert.equal(failing.health().untracked_count, 1);
  assert.equal(new CaptureStorage(options).collect('codex', source).new_events, 1);
  assert.ok(before.includes('sources'));
  assert.equal(store.collect('codex', source).new_events, 0);
});
test('storage: retenção dry-run, bloqueio, tentativas agregadas, ausência verificada e originais intactos', t => {
  const { store, source, options } = fixture(t);
  store.collect('codex', source);
  writeFileSync(path.join(options.root, 'orphan.txt'), 'keep');
  const future = { ...options, now: () => new Date('2026-10-29T12:00:00Z') };
  const expired = new CaptureStorage(future);
  assert.equal(expired.health().expired_present_count, 1);
  const dry = expired.cleanup();
  assert.equal(dry.candidates.length, 1);
  assert.ok(dry.candidates.every(c => existsSync(c.path)));
  const blocked = new CaptureStorage({ ...future, before(operation) { if (operation === 'unlink') throw new Error('[EACCES] locked'); } });
  for (let i = 0; i < 12; i++) assert.equal(blocked.cleanup(true).removed, 0);
  assert.equal(blocked.health().expired_present_count, 1);
  assert.equal(blocked.health().failures[0]?.count, 12);
  assert.equal(blocked.health().last_cleanup_verified_at, null);
  assert.equal(expired.cleanup(true).removed, 1);
  assert.equal(expired.health().expired_present_bytes, 0);
  assert.ok(expired.health().last_cleanup_verified_at);
  assert.equal(readFileSync(source.path, 'utf8'), codex);
  assert.ok(existsSync(path.join(options.root, 'orphan.txt')));
});
test('storage: saturação não avança cursor; logs limitados e referência ausente explícita', t => {
  const { source, options } = fixture(t);
  const small = new CaptureStorage({ ...options, root: path.join(path.dirname(options.root), 'small'), policy: { ...policy, quota_bytes: 1200, reserve_bytes: 200, log_bytes: 100 } });
  assert.throws(() => small.collect('codex', source), /CAPTURE_STORAGE_FULL/);
  assert.equal(small.health().last_collected_at, null);
  assert.equal(small.health().paused, 'CAPTURE_STORAGE_FULL');
  const store = new CaptureStorage(options); store.collect('codex', source);
  const late = new CaptureStorage({ ...options, now: () => new Date('2026-10-29T12:00:00Z') });
  const candidate = late.cleanup().candidates[0]; assert.ok(candidate);
  unlinkSync(candidate.path);
  assert.equal(store.health().missing_references.length, 1);
});
test('storage: hash divergente impede limpeza; relatório persiste divergência e bytes reais', t => {
  const { store, source, options } = fixture(t);
  store.collect('codex', source);
  const late = new CaptureStorage({ ...options, now: () => new Date('2026-10-29T12:00:00Z') });
  const target = late.cleanup().candidates[0]; assert.ok(target);
  appendFileSync(target.path, 'changed');
  assert.equal(late.cleanup().candidates[0]?.bytes, target.bytes + 7);
  assert.equal(late.cleanup(true).removed, 0);
  assert.ok(existsSync(target.path));
  assert.equal(late.verify().hash_mismatch_count, 1);
  assert.equal(late.health().cleanup_state, 'failed');
});
test('storage: Claude persiste somente blocos permitidos, conserva uso revisado e boot separado', t => {
  const { store, source, options } = fixture(t);
  writeFileSync(source.path, row({ type: 'assistant', sessionId: 'claude', uuid: 'uuid', message: { id: 'msg1', role: 'assistant', model: 'test', usage: { input_tokens: 2, output_tokens: 1 }, content: [{ type: 'thinking', thinking: 'PRIVATE' }, { type: 'text', text: 'public' }] } }));
  store.collect('claude-code', source);
  const late = new CaptureStorage({ ...options, now: () => new Date('2026-10-29T12:00:00Z') });
  for (const candidate of late.cleanup().candidates) assert.ok(!readFileSync(candidate.path, 'utf8').includes('PRIVATE'));
  const identity = { client: 'claude-code' as const, machine: 'fixture', conversation_id: 'claude', harness_version: 'test' };
  assert.equal(store.preserveBoot(identity, 'generated'), store.preserveBoot(identity, 'generated'));
  assert.ok(store.health().categories.boots > 0);
  const id = collectConversation('claude-code', readFileSync(source.path), source).capture.events[0]?.id;
  assert.ok(id);
  late.cleanup(true);
  assert.throws(() => late.recover(id), /CAPTURE_EXPIRED/);
});
test('storage: raiz protegida, link/junction e lock concorrente são recusados', t => {
  const { options, source, store } = fixture(t);
  assert.throws(() => new CaptureStorage({ ...options, root: path.dirname(source.path) }), /CAPTURE_ROOT/);
  writeFileSync(path.join(options.root, 'writer.lock'), 'interrupted');
  assert.throws(() => store.collect('codex', source), /EEXIST/);
  unlinkSync(path.join(options.root, 'writer.lock'));
  symlinkSync(path.dirname(source.path), path.join(options.root, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(store.health().complete, false);
  assert.throws(() => store.collect('codex', source), /CAPTURE_SCAN/);
});
test('storage: recupera lock de processo terminado e recusa lock de processo vivo', t => {
  const { options, store } = fixture(t);
  const lock = path.join(options.root, 'writer.lock');
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', "import {writeFileSync} from 'node:fs'; import {randomUUID} from 'node:crypto'; writeFileSync(process.argv[1],JSON.stringify({pid:process.pid,at:new Date().toISOString(),id:randomUUID()}))", lock], { windowsHide: true });
  assert.equal(child.status, 0);
  store.recoverInterruptedWriter();
  assert.ok(!existsSync(lock));
  writeFileSync(lock, JSON.stringify({ pid: process.pid, at: new Date().toISOString(), id: '5f5ca71b-c2fe-44ad-873d-f8ce7e67c82c' }));
  assert.throws(() => { store.recoverInterruptedWriter(); }, /CAPTURE_LOCK/);
});
test('storage: adaptador preserva exatamente saída gerada e declara transcript ausente', t => {
  const { base, options, store } = fixture(t);
  const config = path.join(base, 'capture.json');
  writeFileSync(config, JSON.stringify({ root: options.root, protected_roots: options.protected_roots, machine: 'fixture', policy, pilot: { id: 'a156d128-4a3c-42b0-a395-d5751e9fb080', cwd: base, excluded_conversations: ['old'] } }));
  const ev: HookEvent = { client: 'codex', event: 'session.start', native: 'SessionStart', conversationId: 'runtime-fixture', transcriptPath: null, cwd: base, tool: null, toolResponse: null, toolFailed: false, stopActive: false, source: 'startup', prompt: null };
  const result = { kind: 'context' as const, text: 'boot fixture exato\ncom UTF-8 ação' };
  assert.deepEqual(captureHookResult(config, ev, result, 'fixture-version'), result);
  assert.ok(store.health().categories.boots > 0);
  assert.ok(existsSync(path.join(options.root, 'health.json')));
  assert.throws(() => captureHookResult(config, { ...ev, event: 'turn.end' }, { kind: 'none' }, 'fixture-version'), /CAPTURE_SOURCE/);
  assert.equal(store.health().failures[0]?.code, 'CAPTURE_SOURCE');
});
test('storage: bloqueio real Windows impede exclusão e mantém bytes vencidos contabilizados', { skip: process.platform !== 'win32' }, async t => {
  const { store, source, options } = fixture(t);
  store.collect('codex', source);
  const late = new CaptureStorage({ ...options, now: () => new Date('2026-10-29T12:00:00Z') });
  const target = late.cleanup().candidates[0]; assert.ok(target);
  const script = "$s = [System.IO.File]::Open($env:CAPTURE_LOCK_TARGET, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::None); [Console]::WriteLine('locked'); [Console]::ReadLine() | Out-Null; $s.Dispose()";
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { env: { ...process.env, CAPTURE_LOCK_TARGET: target.path }, windowsHide: true });
  t.after(() => { if (child.exitCode === null) child.kill(); });
  await once(child.stdout, 'data');
  const failure = late.cleanup(true);
  assert.equal(failure.removed, 0);
  assert.ok(failure.errors.length > 0);
  assert.equal(late.health().expired_present_bytes, target.bytes);
  const finished = once(child, 'exit');
  child.stdin.end('\n');
  await finished;
  assert.equal(late.cleanup(true).removed, 1);
});

test('storage: bloqueio real Windows na troca do manifesto preserva commit anterior e retry recupera sem duplicar', { skip: process.platform !== 'win32' }, async t => {
  const { store, source, options } = fixture(t);
  store.collect('codex', source);
  const before = readFileSync(path.join(options.root, 'manifest.json'), 'utf8');
  appendFileSync(source.path, message);
  const script = "$s = [System.IO.File]::Open($env:CAPTURE_LOCK_TARGET, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::Read); [Console]::WriteLine('locked'); [Console]::ReadLine() | Out-Null; $s.Dispose()";
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { env: { ...process.env, CAPTURE_LOCK_TARGET: path.join(options.root, 'manifest.json') }, windowsHide: true });
  t.after(() => { if (child.exitCode === null) child.kill(); });
  await once(child.stdout, 'data');
  assert.throws(() => store.collect('codex', source), /EPERM|EACCES/);
  assert.equal(readFileSync(path.join(options.root, 'manifest.json'), 'utf8'), before);
  assert.ok(store.health().untracked_count >= 1);
  const finished = once(child, 'exit'); child.stdin.end('\n'); await finished;
  assert.equal(store.collect('codex', source).new_events, 1);
  assert.equal(store.collect('codex', source).new_events, 0);
  // Temporários que falharam permanecem visíveis, nunca apagados pelo retry.
  assert.ok(store.health().untracked_count >= 1);
  assert.equal(state(options).batches.length, 2);
});
