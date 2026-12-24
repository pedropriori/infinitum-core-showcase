import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { CaptureStorage, type StorageOptions } from '../src/hook/capture-storage.ts';
import { captureHookResult, configuredCapture, captureConfigPath, processCaptureConfig } from '../src/hook/capture-runtime.ts';
import type { HookEvent } from '../src/hook/adapters.ts';
import { sha256 } from '../src/hook/codex-capture.ts';

test('pilot: launcher herda config/cliente e restaura ambiente sem abrir cliente real', { skip: process.platform !== 'win32' }, t => {
  const f = fixture(t);
  const fake = path.join(f.base, 'fake-client.ps1');
  const output = path.join(f.base, 'launcher-result.json');
  writeFileSync(fake, `$env:INFINITUM_CAPTURE_CONFIG + '|' + $env:INFINITUM_CAPTURE_CLIENT + '|' + (Get-Location).Path | Set-Content -LiteralPath $env:PILOT_LAUNCH_OUTPUT\n$global:LASTEXITCODE = 0\n`);
  const launcher = path.resolve(import.meta.dirname, '../src/hook/capture-launch.ps1');
  const script = `
    $ErrorActionPreference = 'Stop'
    function Get-Command { param($Name, $CommandType, $ErrorAction) [pscustomobject]@{ Source = $env:PILOT_FAKE_CLIENT } }
    $before = (Get-Location).Path
    & $env:PILOT_LAUNCH_SCRIPT -Client codex -ConfigPath $env:PILOT_LAUNCH_CONFIG
    if ($env:INFINITUM_CAPTURE_CONFIG -or $env:INFINITUM_CAPTURE_CLIENT) { throw 'environment leaked' }
    if ((Get-Location).Path -ne $before) { throw 'cwd leaked' }
  `;
  const child = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', env: {
    ...process.env, INFINITUM_CAPTURE_CONFIG: '', INFINITUM_CAPTURE_CLIENT: '', PILOT_FAKE_CLIENT: fake, PILOT_LAUNCH_OUTPUT: output, PILOT_LAUNCH_SCRIPT: launcher, PILOT_LAUNCH_CONFIG: f.config,
  } });
  assert.equal(child.status, 0, child.stderr);
  assert.equal(readFileSync(output, 'utf8').replace(/^\uFEFF/, '').trim(), `${f.config}|codex|${f.base}`);
});

const row = (v: unknown) => `${JSON.stringify(v)}\n`;
function fixture(t: test.TestContext) {
  const base = mkdtempSync(path.join(os.tmpdir(), 'capture-pilot-'));
  t.after(() => { rmSync(base, { recursive: true, force: true }); });
  const root = path.join(base, 'managed');
  const original = path.join(base, 'original.jsonl');
  const config = path.join(base, 'config.json');
  const options: StorageOptions = {
    root, machine: 'windows', protected_roots: [original],
    pilot: { id: 'a156d128-4a3c-42b0-a395-d5751e9fb080', cwd: base, excluded_conversations: ['old'] },
    policy: { retention_hours: 168, quota_bytes: 10000000, reserve_bytes: 100000, segment_bytes: 8192, log_bytes: 4096, log_hours: 168, tombstone_hours: 720 },
  };
  writeFileSync(config, JSON.stringify(options));
  const ev: HookEvent = { client: 'codex', event: 'session.start', native: 'SessionStart', conversationId: 'selected', transcriptPath: original, cwd: base, tool: null, toolResponse: null, toolFailed: false, stopActive: false, source: 'startup', prompt: null };
  const run = (event: HookEvent) => captureHookResult(config, event, event.event === 'session.start' ? { kind: 'context', text: 'boot público exato' } : { kind: 'none' }, 'fixture');
  return { base, root, original, config, options, ev, run };
}

test('pilot: dois clientes desde boot, replay, fechamento e retomada; terceira conversa recusada antes da fonte', t => {
  const f = fixture(t);
  for (const client of ['codex', 'claude'] as const) {
    const transcriptPath = path.join(f.base, `${client}.jsonl`);
    const ev = { ...f.ev, client, transcriptPath };
    const raw = client === 'codex' ? row({ type: 'session_meta', payload: { id: ev.conversationId } }) : row({ type: 'user', sessionId: ev.conversationId, uuid: 'u', message: { role: 'user', content: 'public' } });
    writeFileSync(transcriptPath, raw);
    f.run(ev);
    f.run({ ...ev, event: 'turn.end' });
    const before = configuredCapture(f.config).storage.health().categories.content;
    f.run({ ...ev, event: 'session.end' });
    f.run({ ...ev, source: 'resume' });
    f.run({ ...ev, event: 'turn.end' });
    assert.equal(configuredCapture(f.config).storage.health().categories.content, before);
    assert.throws(() => f.run({ ...ev, conversationId: 'third', transcriptPath: 'missing', event: 'turn.end' }), /CAPTURE_SCOPE/);
    assert.throws(() => f.run({ ...ev, conversationId: 'third' }), /CAPTURE_SCOPE/);
    assert.equal(sha256(readFileSync(transcriptPath)), sha256(raw));
  }
  const health = configuredCapture(f.config).storage.health();
  assert.equal(health.current_index_retention.source_count, 2);
  assert.equal(health.untracked_count, 0);
});

test('pilot: ativação por processo é explícita; caminhos relativos/vazios e conflito não ativam fallback', () => {
  const config = path.join(os.tmpdir(), 'capture.json');
  assert.equal(captureConfigPath(undefined, undefined), undefined);
  assert.equal(captureConfigPath(undefined, config), config);
  assert.equal(captureConfigPath(config, config), config);
  for (const value of ['', 'relative.json']) assert.throws(() => captureConfigPath(undefined, value), /CAPTURE_CONFIG/);
  assert.throws(() => captureConfigPath(config, `${config}.other`), /CAPTURE_CONFIG/);
  assert.equal(processCaptureConfig('claude', undefined, config, 'claude'), config);
  assert.equal(processCaptureConfig('codex', undefined, config, 'claude'), undefined);
  assert.throws(() => processCaptureConfig('codex', config, config, 'claude'), /CAPTURE_CLIENT/);
  assert.throws(() => processCaptureConfig('codex', undefined, config, undefined), /CAPTURE_CLIENT/);
});

test('pilot: dois processos disputam slot; só um ganha e perdedor não entra no retry', async t => {
  const f = fixture(t);
  const script = `import { CaptureStorage } from './mcp/src/hook/capture-storage.ts';
    const o = JSON.parse(process.env.PILOT_FIXTURE_OPTIONS);
    const s = new CaptureStorage(o);
    try { s.preserveBoot({client:'codex',machine:'windows',conversation_id:process.env.PILOT_FIXTURE_ID,harness_version:'fixture'}, 'boot', true); process.stdout.write('won'); }
    catch { process.exitCode = 3; }`;
  const children = ['a', 'b'].map(id => spawn(process.execPath, ['--input-type=module', '-e', script], {
    cwd: path.resolve(import.meta.dirname, '../..'), env: { ...process.env, PILOT_FIXTURE_OPTIONS: JSON.stringify(f.options), PILOT_FIXTURE_ID: id }, stdio: ['ignore', 'pipe', 'pipe'],
  }));
  const exits = await Promise.all(children.map(async child => (await once(child, 'exit'))[0] as number));
  assert.equal(exits.filter(code => code === 0).length, 1);
  const loser = exits[0] === 0 ? 'b' : 'a';
  assert.throws(() => new CaptureStorage(f.options).preserveBoot({ client: 'codex', machine: 'windows', conversation_id: loser, harness_version: 'fixture' }, 'boot', true), /CAPTURE_SCOPE/);
  assert.equal(new CaptureStorage(f.options).health().untracked_count, 0);
});

test('pilot: sem boot, source ausente/resume/compact, conversa excluída e cwd divergente não admitem slot', t => {
  const f = fixture(t);
  assert.throws(() => f.run({ ...f.ev, event: 'turn.end' }), /CAPTURE_SCOPE/);
  for (const source of [null, 'resume', 'compact', 'clear']) assert.throws(() => f.run({ ...f.ev, source }), /CAPTURE_SCOPE/);
  assert.throws(() => f.run({ ...f.ev, conversationId: 'old' }), /CAPTURE_SCOPE/);
  assert.throws(() => f.run({ ...f.ev, cwd: path.dirname(f.base) }), /CAPTURE_SCOPE/);
  assert.equal(configuredCapture(f.config).storage.health().categories.boots, 0);
  f.run(f.ev);
});

test('pilot: identidade e sidechain divergentes não produzem segmentos; path vinculado não muda', t => {
  const f = fixture(t);
  f.run(f.ev);
  writeFileSync(f.original, row({ type: 'session_meta', payload: { id: 'another' } }));
  assert.throws(() => f.run({ ...f.ev, event: 'turn.end' }), /CAPTURE_IDENTITY/);
  assert.equal(configuredCapture(f.config).storage.health().categories.content, 0);
  writeFileSync(f.original, row({ type: 'session_meta', payload: { id: 'selected' } }));
  f.run({ ...f.ev, event: 'turn.end' });
  const other = path.join(f.base, 'other.jsonl');
  writeFileSync(other, readFileSync(f.original));
  assert.throws(() => f.run({ ...f.ev, event: 'turn.end', transcriptPath: other }), /CAPTURE_SCOPE/);
  f.run({ ...f.ev, client: 'claude' });
  writeFileSync(other, row({ type: 'user', sessionId: 'selected', agentId: 'child', isSidechain: true, uuid: 'child-u', message: { role: 'user', content: 'excluded child' } }));
  assert.throws(() => f.run({ ...f.ev, client: 'claude', event: 'turn.end', transcriptPath: other }), /CAPTURE_IDENTITY/);
});

test('pilot: reserva sobrevive falha antes do boot; outro processo/conversa não substitui slot', t => {
  const f = fixture(t);
  const identity = { client: 'codex' as const, machine: 'windows', conversation_id: 'selected', harness_version: 'fixture' };
  const failing = new CaptureStorage({ ...f.options, before: operation => { if (operation === 'segment') throw new Error('fixture failure'); } });
  assert.throws(() => failing.preserveBoot(identity, 'boot', true), /fixture failure/);
  const fresh = new CaptureStorage(f.options);
  assert.throws(() => fresh.preserveBoot({ ...identity, conversation_id: 'competitor' }, 'boot', true), /CAPTURE_SCOPE/);
  assert.throws(() => fresh.collect('codex', { path: f.original, machine: 'windows' }), /CAPTURE_SCOPE/);
  fresh.preserveBoot(identity, 'boot', true);
  fresh.assertPilotConversation('codex', 'selected');
});

test('pilot: remover/trocar escopo, máquina ou usar raiz anterior falha sem ampliar captura', t => {
  const f = fixture(t);
  f.run(f.ev);
  const identity = { client: 'codex' as const, machine: 'windows', conversation_id: 'selected', harness_version: 'fixture' };
  const { pilot: _pilot, ...withoutPilot } = f.options;
  assert.throws(() => new CaptureStorage(withoutPilot).preserveBoot(identity, 'boot'), /CAPTURE_SCOPE/);
  assert.throws(() => new CaptureStorage({ ...f.options, machine: 'mac' }).preserveBoot(identity, 'boot'), /CAPTURE_SCOPE/);
  const pilot = f.options.pilot;
  assert.ok(pilot);
  assert.throws(() => new CaptureStorage({ ...f.options, pilot: { ...pilot, id: 'a156d128-4a3c-42b0-a395-d5751e9fb081' } }).preserveBoot(identity, 'boot'), /CAPTURE_SCOPE/);
  const legacy = { ...withoutPilot, root: path.join(f.base, 'legacy') };
  new CaptureStorage(legacy).preserveBoot(identity, 'existing');
  assert.throws(() => new CaptureStorage({ ...legacy, pilot: f.options.pilot }).preserveBoot(identity, 'boot', true), /CAPTURE_SCOPE/);
});

test('pilot: append autorizado reutiliza leitor e cursor; CLI collect não contorna slot', t => {
  const f = fixture(t);
  const store = configuredCapture(f.config).storage;
  const source = { path: f.original, machine: 'windows' };
  assert.throws(() => store.collect('codex', source), /CAPTURE_SCOPE/);
  f.run(f.ev);
  writeFileSync(f.original, row({ type: 'session_meta', payload: { id: 'selected' } }));
  store.collect('codex', source);
  appendFileSync(f.original, row({ type: 'response_item', payload: { type: 'message', id: 'msg', role: 'user', content: [{ type: 'input_text', text: 'append' }] } }));
  assert.equal(store.collect('codex', source).new_events, 1);
  assert.equal(store.collect('codex', source).new_events, 0);
  if (process.platform === 'win32') {
    assert.equal(store.collect('codex', { ...source, path: source.path.split(path.sep).join('/') }).new_events, 0);
    assert.equal(store.health().current_index_retention.source_count, 1);
  }
  assert.throws(() => store.collect('codex', { ...source, machine: 'mac' }), /CAPTURE_SCOPE/);
});
