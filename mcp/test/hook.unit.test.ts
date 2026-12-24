// infinitum-hook sem banco: gates G1/G2/G4/G5/G6, leitura do transcript, fatos, custo, install e o
// processo de ponta a ponta (tool.before/after pelo ponto de entrada real, com HOME temporário).
// Segredos de teste são montados em tempo de execução: o próprio arquivo não pode disparar o G4.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { CONFIG_PATH, CORE_REPO_ROOT, INFINITUM_ROOT, parseConfig } from '../src/hook/config.ts';
import { renderCodex, type HookEvent } from '../src/hook/adapters.ts';
import { commitDir, commitScope, shellWords, g1Checkpoint, g1TaskUpdates, nativePath, g2ContextBudget, g4Secret, g5Risk, g6ForbiddenFile, g9HumanQuote, parsePatch, type GitProbe, type ToolCall } from '../src/hook/gates.ts';
import { gitProbe, needsConstitution } from '../src/hook/hook.ts';
import { planInstall } from '../src/hook/install.ts';
import { humanText, isContinueWord, lastModelCall, resumeMessage, resumePrompt, resumeVerdict } from '../src/hook/resume.ts';
import { parseNotebook, preferenceRules, preferencesText } from '../src/hook/preferences.ts';
import { estimateTokens } from '../src/harness/tokens.ts';
import { costUsd, emptyFacts, mergeFacts, mergeTranscriptFacts, normalizeFacts } from '../src/hook/store.ts';
import { CODEX_UNKNOWN_MODEL, commandText, isObject, parseTranscriptText, str, taskIdsInCommit, tasksWithoutUpdate, taskWarningKeys, userMessages, type JsonObject, type TranscriptSummary } from '../src/hook/transcript.ts';

const config = parseConfig(readFileSync(CONFIG_PATH, 'utf8'));
const CWD = path.join(INFINITUM_ROOT, 'systems', 'infinitum-core');
const call = (name: string, input: JsonObject, cwd = CWD): ToolCall => ({ name, input, cwd });
const bash = (command: string): ToolCall => call('Bash', { command });

const FAKE_GH = 'ghp' + '_' + 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8';
const FAKE_DB = 'postgresql://app:' + 'Sup3rS3cretPw' + '@ep-x.neon.tech/db';

// ─────────────────────────── G5 ───────────────────────────
test('G5: irreversíveis pedem confirmação; raiz é negada; comando comum passa', () => {
  assert.equal(g5Risk(config, bash('git push --force origin main'))?.verdict, 'ask');
  assert.equal(g5Risk(config, bash('git push --force-with-lease'))?.verdict, undefined);
  assert.equal(g5Risk(config, bash('git reset --hard HEAD~1'))?.rule, 'git-reset-hard');
  assert.equal(g5Risk(config, bash('rm -rf node_modules'))?.verdict, 'ask');
  assert.equal(g5Risk(config, bash('rm -rf /'))?.verdict, 'deny');
  assert.equal(g5Risk(config, bash('rm -rf ~'))?.verdict, 'deny');
  assert.equal(g5Risk(config, call('PowerShell', { command: 'Remove-Item -Recurse -Force x' }))?.verdict, 'ask');
  assert.equal(g5Risk(config, bash('psql -c "DROP TABLE task"'))?.rule, 'sql-destructive');
  assert.equal(g5Risk(config, call('mcp__neon__run_sql', { sql: 'truncate event' }))?.rule, 'sql-destructive');
  assert.equal(g5Risk(config, call('mcp__abc__delete_branch', {}))?.rule, 'mcp-destructive');
  assert.equal(g5Risk(config, call('mcp__abc__clickup_delete_task', {}))?.rule, 'mcp-destructive');
  assert.equal(g5Risk(config, call('mcp__abc__send_message', {}))?.rule, 'mcp-outward');
  assert.equal(g5Risk(config, call('mcp__abc__apply_migration', {}))?.verdict, 'ask');
  // o Core e comandos de trabalho normais não disparam
  assert.equal(g5Risk(config, call('mcp__infinitum-core__create_capture', { text: 'DROP TABLE foo' })), null);
  assert.equal(g5Risk(config, bash('git status && git commit -m "x" && git push')), null);
  assert.equal(g5Risk(config, bash('npm test')), null);
  assert.equal(g5Risk(config, call('mcp__abc__list_tables', {})), null);
});

// ─────────────────────────── G6 ───────────────────────────
test('G6: handoff e TODO soltos negados; raiz só com a lista; editar existente passa', () => {
  const none = (): boolean => false;
  const write = (p: string): ToolCall => call('Write', { file_path: p, content: 'x' });
  assert.equal(g6ForbiddenFile(config, write('HANDOFF.md'), INFINITUM_ROOT, none)?.rule, 'handoff');
  assert.equal(g6ForbiddenFile(config, write('docs/next-session-notes.md'), INFINITUM_ROOT, none)?.rule, 'handoff');
  assert.equal(g6ForbiddenFile(config, write('TASKS.md'), INFINITUM_ROOT, none)?.rule, 'loose-todo');
  assert.equal(g6ForbiddenFile(config, write(path.join(INFINITUM_ROOT, 'notas.md')), INFINITUM_ROOT, none)?.rule, 'root-file');
  assert.equal(g6ForbiddenFile(config, write(path.join(INFINITUM_ROOT, 'BRAND-SPEC-v0.1.md')), INFINITUM_ROOT, none)?.rule, 'root-file');
  assert.equal(g6ForbiddenFile(config, write(path.join(INFINITUM_ROOT, 'specs', 'BRAND-SPEC-v0.1.md')), INFINITUM_ROOT, none), null);
  assert.equal(g6ForbiddenFile(config, write('src/x.ts'), INFINITUM_ROOT, none), null);
  assert.equal(g6ForbiddenFile(config, write('HANDOFF.md'), INFINITUM_ROOT, () => true), null);
  assert.equal(g6ForbiddenFile(config, call('Edit', { file_path: 'TODO.md' }), INFINITUM_ROOT, none), null);
});

// ─────────────────────────── G4 ───────────────────────────
function probe(opts: { ignored?: boolean; diff?: string; files?: string[]; fail?: boolean }): GitProbe {
  return {
    isIgnored: () => {
      if (opts.fail) throw new Error('git quebrado');
      return opts.ignored ?? false;
    },
    pendingChanges: () => {
      if (opts.fail) throw new Error('git quebrado');
      return { diff: opts.diff ?? '', files: opts.files ?? [] };
    },
  };
}

test('G4: segredo em arquivo versionado nega; em arquivo ignorado passa; marcador de doc passa', () => {
  const w = (file: string, content: string): ToolCall => call('Write', { file_path: file, content });
  assert.equal(g4Secret(config, w('src/a.ts', `const t = '${FAKE_GH}'`), probe({}))?.rule, 'github-token');
  assert.equal(g4Secret(config, w('.env', `DATABASE_URL=${FAKE_DB}`), probe({ ignored: true })), null);
  assert.equal(g4Secret(config, w('.env', 'X=1'), probe({ ignored: false }))?.rule, 'env-not-ignored');
  assert.equal(g4Secret(config, w('.env.example', 'DATABASE_URL=postgresql://app:<senha>@host/db'), probe({})), null);
  assert.equal(g4Secret(config, call('Edit', { file_path: 'a.md', new_string: FAKE_DB }), probe({}))?.rule, 'db-url-with-password');
  assert.equal(g4Secret(config, w('a.md', 'texto comum'), probe({})), null);
});

test('G4: commit com segredo ou .env no diff nega; falha do probe nega; commit limpo passa', () => {
  const commit = bash('git add -A && git commit -m "x"');
  assert.equal(g4Secret(config, commit, probe({ diff: `+++ b/a.ts\n+const k = '${FAKE_GH}'` }))?.rule, 'github-token');
  assert.equal(g4Secret(config, commit, probe({ diff: `-const k = '${FAKE_GH}'` })), null); // remover segredo é bom
  assert.equal(g4Secret(config, commit, probe({ files: ['sub/.env'] }))?.rule, 'env-in-commit');
  assert.equal(g4Secret(config, commit, probe({ files: ['.env.example'] })), null);
  assert.equal(g4Secret(config, commit, probe({ fail: true }))?.rule, 'probe-failed');
  assert.equal(g4Secret(config, bash('git status'), probe({ fail: true })), null);
});

test('G4 commitScope: commit simples só o staged; -a/pathspec o worktree rastreado; git que muda o índice antes alarga', () => {
  const scope = (c: string): string => commitScope(config, c);
  assert.equal(scope('git commit -m "docs: x"'), 'staged');
  assert.equal(scope('cd /c/x && git commit -m "a -a b" --amend --no-edit'), 'staged');
  assert.equal(scope('git -C ventures/x commit -F msg.txt'), 'staged');
  assert.equal(scope("git status && git diff --cached && git commit -m 'x' && git push"), 'staged');
  assert.equal(scope('git commit -m "$(cat <<\'EOF\'\nfix: x\n\nCo-Authored-By: C <n@a.com>\nEOF\n)" 2>&1'), 'staged');
  assert.equal(scope("git commit -m @'\nfix: x\n'@"), 'staged');
  assert.equal(scope('git commit -F - <<EOF\nmsg com -a e path/x\nEOF'), 'staged');
  assert.equal(scope('git commit --message=x --author "A B <a@b>" -uno -v'), 'staged');
  assert.equal(scope('git commit -am "x"'), 'tracked');
  assert.equal(scope('git commit --all -m x'), 'tracked');
  assert.equal(scope('git commit -m x src/a.ts'), 'tracked');
  assert.equal(scope('git commit -m x -- docs/'), 'tracked');
  assert.equal(scope('git commit -i -m x a.ts'), 'tracked');
  assert.equal(scope('git commit -p'), 'tracked');
  assert.equal(scope('git commit --pathspec-from-file=list.txt -m x'), 'tracked');
  assert.equal(scope('git add -A && git commit -m x'), 'all');
  assert.equal(scope('git -C sub stage a.ts; git -C sub commit -m x'), 'all');
  assert.equal(scope('git apply --cached p.diff && git commit -m x'), 'all');
  assert.equal(scope('git commit -m "sem fechar'), 'all');
  assert.deepEqual(shellWords('-m "a b" 2> err.log x && y'), ['-m', 'a b', 'x']);
  assert.equal(shellWords('-m "aberta'), null);
});

test('G4 placeholder: marcador de doc não é segredo; segredo real ao lado dele ainda nega', () => {
  const w = (content: string): ToolCall => call('Write', { file_path: 'docs/api.txt', content });
  assert.equal(g4Secret(config, w('API_KEY="frm_live_' + 'REPLACE_WITH_SECRET"'), probe({})), null);
  assert.equal(g4Secret(config, w('token: "your_' + 'token_goes_here_0123456789"'), probe({})), null);
  assert.equal(g4Secret(config, w('AKIA' + 'IOSFODNN7EXAMPLE'), probe({})), null);
  assert.equal(g4Secret(config, w('API_KEY="frm_live_' + 'REPLACE_WITH_SECRET"\napi_key = "' + 'q8Zr2LmP0xVb7NcT4kWs9HyD"'), probe({}))?.rule, 'assigned-secret');
  assert.equal(g4Secret(config, w(`a ${FAKE_GH}`), probe({}))?.rule, 'github-token');
});

test('G4 gitProbe (git real): commit simples ignora untracked e não staged; git add -A antes os inclui', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'g4-probe-'));
  const outside = mkdtempSync(path.join(os.tmpdir(), 'g4-norepo-'));
  try {
    const git = (...args: string[]): void => {
      const r = spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
      assert.equal(r.status, 0, r.stderr);
    };
    const g4 = (command: string, cwd = dir): string | undefined => g4Secret(config, call('Bash', { command }, cwd), gitProbe)?.rule;
    const secretLine = `const k = '${FAKE_GH}'\n`;
    git('init', '-q');
    writeFileSync(path.join(dir, 'spec.md'), 'texto limpo\n');
    git('add', 'spec.md');
    // sem HEAD: o staged sai contra a árvore vazia
    assert.deepEqual(gitProbe.pendingChanges(dir, 'staged').files, ['spec.md']);
    git('-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=', 'commit', '-q', '-m', 'init');
    writeFileSync(path.join(dir, 'evidence.txt'), secretLine);
    writeFileSync(path.join(dir, 'spec.md'), `texto limpo\n${secretLine}`);
    writeFileSync(path.join(dir, 'novo.md'), 'outra spec\n');
    git('add', 'novo.md');
    assert.equal(g4('git commit -m "docs: novo"'), undefined); // o caso de 2026-10-11
    assert.equal(g4('git commit -am "docs: tudo"'), 'github-token'); // spec.md rastreado, mudança não staged
    assert.equal(g4('git commit -m x spec.md'), 'github-token');
    writeFileSync(path.join(dir, 'spec.md'), 'texto limpo\n');
    assert.equal(g4('git commit -am "docs: tudo"'), undefined);
    assert.equal(g4('git add -A && git commit -m x'), 'github-token'); // evidence.txt untracked
    mkdirSync(path.join(dir, 'sub'));
    assert.equal(g4('git add -A && git commit -m x', path.join(dir, 'sub')), 'github-token'); // untracked pela raiz do repo
    assert.equal(g4('git commit -m x', outside), 'probe-failed'); // fora de repo: falha do probe nega (§6)
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test('commitDir: git -C e cd no início; senão o cwd', () => {
  assert.equal(commitDir(bash('git -C "../x" commit -m a')), path.resolve(CWD, '../x'));
  assert.equal(commitDir(bash('cd mcp && git commit -m a')), path.resolve(CWD, 'mcp'));
  assert.equal(commitDir(bash('git commit -m a')), CWD);
});

test('nativePath: caminho MSYS do Git Bash vira caminho Windows; fora do Windows fica igual', () => {
  assert.equal(nativePath('/c/Users/x', 'win32'), 'C:/Users/x');
  assert.equal(nativePath('/d', 'win32'), 'D:/');
  assert.equal(nativePath('/c/Users/x', 'darwin'), '/c/Users/x');
  assert.equal(nativePath('/usr/local', 'win32'), '/usr/local');
  assert.equal(nativePath('mcp', 'win32'), 'mcp');
  assert.equal(commitDir(call('Bash', { command: 'cd /c/Users/x && git commit -m a' })), process.platform === 'win32' ? path.resolve('C:/Users/x') : '/c/Users/x');
});

// ─────────────────────────── transcript ───────────────────────────
const CONV = 'conv-1';
const TASK = 'e1dd1171-0000-4000-8000-000000000001';
const OTHER_TASK = 'd55ebb37-1111-4222-8333-444455556666';
const SESSION = '11111111-1111-4111-8111-111111111111';
const PREFIX = config.core_tool_prefix;
const line = (o: JsonObject): string => JSON.stringify(o);
const user = (text: string): string => line({ type: 'user', message: { role: 'user', content: [{ type: 'text', text }] } });
const toolResult = (): string => line({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: 'ok' }] } });
const resultData = (name: string, input: JsonObject): JsonObject => {
  if (name === PREFIX + 'claim_task') return { claimed: true, task: { id: input.task_id ?? null } };
  if (name === PREFIX + 'update_task') return { id: input.task_id ?? null, status: input.status ?? 'in_progress', changed: ['next_action'] };
  if (name === PREFIX + 'checkpoint') return {
    session_id: SESSION, checkpoint_at: '2026-10-03T18:00:00Z', conversation_id: input.conversation_id ?? 'other',
    task_updates: Array.isArray(input.task_updates) ? input.task_updates.filter(isObject).map((u) => ({ id: u.task_id ?? null, status: u.status ?? 'in_progress' })) : [],
  };
  return {};
};
const tool = (name: string, input: JsonObject = {}, id = `m-${Math.random()}`, usage?: JsonObject): string =>
  [line({
    type: 'assistant',
    message: { id, model: 'claude-opus-5-5', role: 'assistant', content: [{ type: 'tool_use', id, name, input }], ...(usage ? { usage } : {}) },
  }), line({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: [{ type: 'text', text: name === 'Bash' && typeof input.command === 'string' && input.command.startsWith('git commit') ? '[main abcdef1] fixture commit' : JSON.stringify(resultData(name, input)) }] }] } })].join('\n');
const core = (n: string, input: JsonObject = {}): string => tool(PREFIX + n, input);
const parse = (lines: string[]): TranscriptSummary =>
  parseTranscriptText(lines.join('\n'), { coreToolPrefix: PREFIX, coreWriteTools: config.g1.core_write_tools, conversationId: CONV }, 'claude');

test('transcript: turnos reais, checkpoint desta conversa zera, o de outra conversa não conta', () => {
  const t = parse([
    user('oi'),
    line({ type: 'user', message: { role: 'user', content: '<system-reminder>x</system-reminder>' } }),
    core('get_context', { project_slug: 'infinitum-core' }),
    toolResult(),
    core('claim_task', { task_id: TASK }),
    core('checkpoint', { outcome: 'partial' }),
    user('segue'),
  ]);
  assert.equal(t.userTurns, 2);
  assert.deepEqual(t.getContextSlugs, ['infinitum-core']);
  // get_context recusado (NOT_FOUND) não vira o slug sugerido pelo G1
  const failedId = 'gc-fail';
  const failed = parse([
    line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: failedId, name: PREFIX + 'get_context', input: { project_slug: 'infinitum' } }] } }),
    line({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: failedId, is_error: true, content: "[NOT_FOUND] Projeto 'infinitum' não encontrado." }] } }),
    core('get_context', { project_slug: 'infinitum-core' }),
  ]);
  assert.deepEqual(failed.getContextSlugs, ['infinitum-core']);
  assert.equal(t.checkpoints, 0);
  assert.equal(t.foreignCheckpoints, 1);
  assert.deepEqual(t.significantSinceCheckpoint, ['claim_task']);

  const after = parse([user('a'), core('update_task', { task_id: TASK }), core('checkpoint', { conversation_id: CONV, outcome: 'done' }), user('b')]);
  assert.equal(after.checkpoints, 1);
  assert.equal(after.turnsSinceCheckpoint, 1);
  assert.deepEqual(after.significantSinceCheckpoint, []);
});

test('transcript: uso conta cada message.id uma vez; contexto = input + cache', () => {
  const usage = { input_tokens: 10, cache_read_input_tokens: 1000, cache_creation_input_tokens: 200, output_tokens: 50, cache_creation: { ephemeral_1h_input_tokens: 200, ephemeral_5m_input_tokens: 0 } };
  const t = parse([tool('Read', {}, 'msg-a', usage), tool('Bash', {}, 'msg-a', usage), tool('Read', {}, 'msg-b', { ...usage, cache_read_input_tokens: 5000 })]);
  const u = t.usage['claude-opus-5-5'];
  assert.equal(u?.calls, 2);
  assert.equal(u.cache_read, 6000);
  assert.equal(u.cache_write_1h, 400);
  assert.equal(t.lastContext, 5210);
  assert.equal(t.maxContext, 5210);
  // opus 5.5: 20 in × 4 + 6000 read × 0.2 + 400 w1h × 8 + 100 out × 20, por milhão
  assert.equal(costUsd(t.usage, config.pricing_usd_per_mtok).cost_usd, Math.round(((20 * 4 + 6000 * 0.2 + 400 * 8 + 100 * 20) / 1e6) * 10000) / 10000);
  assert.deepEqual(costUsd({ 'modelo-sem-preco': u }, config.pricing_usd_per_mtok), { cost_usd: null, coverage: 'unknown', unpriced_models: ['modelo-sem-preco'], missing_sources: [] });
});

test('transcript Claude: esforço por resposta, override do turno, ausência e deduplicação', () => {
  const usage = { input_tokens: 10, cache_read_input_tokens: 100, cache_creation_input_tokens: 20, output_tokens: 5 };
  const response = (id: string, fields: JsonObject = {}, model = 'claude-opus-5-5') => line({
    type: 'assistant', ...fields, message: { id, model, usage, content: [] },
  });
  const t = parse([
    response('a', { effort: 'high', perTurnEffort: 'medium' }),
    response('a', { effort: 'high', perTurnEffort: 'medium' }),
    response('b', { effort: 'high' }), response('c'),
    response('d', { effort: null, perTurnEffort: 42 }),
    response('side', { isSidechain: true, effort: 'low' }),
    response('synthetic', { effort: 'low' }, '<synthetic>'),
    response('e', { effort: 'low' }, 'claude-sonnet-5-5'),
  ]);
  const u = t.usage['claude-opus-5-5'];
  assert.equal(u?.calls, 4);
  assert.equal(u.efforts?.medium?.calls, 1);
  assert.equal(u.efforts.high?.calls, 1);
  assert.equal(u.efforts.unknown?.calls, 2);
  assert.equal(t.usage['claude-sonnet-5-5']?.efforts?.low?.calls, 1);
  for (const field of ['calls', 'input', 'cache_read', 'cache_write_5m', 'cache_write_1h', 'output'] as const) {
    assert.equal(Object.values(u.efforts ?? {}).reduce((n, e) => n + e[field], 0), u[field]);
  }
  // Custo usa somente os totais do modelo, sem cobrar os buckets novamente.
  const totals = Object.fromEntries(Object.entries(t.usage).map(([model, total]) => [model, { ...total, efforts: {} }]));
  assert.deepEqual(costUsd(t.usage, config.pricing_usd_per_mtok), costUsd(totals, config.pricing_usd_per_mtok));
});

// ─────────────────────────── G1 / G2 ───────────────────────────
const turnEnd = (t: TranscriptSummary, over: Partial<{ projectSlug: string | null; contextSoftLimit: number | null; g2AlreadyFired: boolean }> = {}) => ({
  t,
  conversationId: CONV,
  projectSlug: 'infinitum-core',
  contextSoftLimit: 300000,
  g2AlreadyFired: false,
  ...over,
});

test('G1: primeira escrita no Core sem checkpoint bloqueia, com o conversation_id na mensagem', () => {
  const t = parse([user('a'), core('claim_task', { task_id: TASK })]);
  const g = g1Checkpoint(config, turnEnd(t));
  assert.equal(g?.rule, 'first');
  assert.match(g.message, /conversation_id='conv-1'/);
  assert.match(g.message, /e1dd1171/);
});

test('G1: sem mudança não bloqueia; fora de sessão Infinitum não bloqueia; checkpoint recente segura', () => {
  assert.equal(g1Checkpoint(config, turnEnd(parse([user('a'), tool('Read')]))), null);
  assert.equal(g1Checkpoint(config, turnEnd(parse([user('a'), tool('Write', { file_path: 'x' })]), { projectSlug: null })), null);
  const recent = parse([user('a'), core('checkpoint', { conversation_id: CONV }), core('update_task', { task_id: TASK }), user('b')]);
  assert.equal(g1Checkpoint(config, turnEnd(recent)), null);
});

test('G1: mudança + turnos depois do checkpoint bloqueia; arquivos só no checkpoint velho', () => {
  const turns = (n: number): string[] => Array.from({ length: n }, (_, i) => user(`t${i}`));
  const changed = parse([user('a'), core('checkpoint', { conversation_id: CONV }), core('update_task', { task_id: TASK }), ...turns(config.g1.turns_after_change)]);
  assert.equal(g1Checkpoint(config, turnEnd(changed))?.rule, 'changed');
  const filesOnly = parse([user('a'), core('checkpoint', { conversation_id: CONV }), tool('Edit', { file_path: 'x' }), ...turns(config.g1.turns_after_change)]);
  assert.equal(g1Checkpoint(config, turnEnd(filesOnly)), null);
  const stale = parse([user('a'), core('checkpoint', { conversation_id: CONV }), tool('Edit', { file_path: 'x' }), ...turns(config.g1.stale_turns)]);
  assert.equal(g1Checkpoint(config, turnEnd(stale))?.rule, 'stale');
  const commit = parse([user('a'), tool('Bash', { command: 'git commit -m x' })]);
  assert.deepEqual(g1Checkpoint(config, turnEnd(commit))?.rule, 'first');
});

test('taskIdsInCommit: id entre parênteses numa linha com "task"; hash solto não conta', () => {
  const msg = 'git commit -m "hook: aviso no g1 (abc12345)\n\nTask: «Atualizar tasks» (e1dd1171)\nTasks: (00c6729b-1111-4222-8333-444455556666) e (d55ebb37)"';
  assert.deepEqual(taskIdsInCommit(msg), ['e1dd1171', '00c6729b-1111-4222-8333-444455556666', 'd55ebb37']);
  assert.deepEqual(taskIdsInCommit('git commit -m "corrige (deadbeef)"'), []);
});

test('transcript: read_task nunca vincula escrita; claim e commit confirmados vinculam; task_updates conta', () => {
  const T = 'e1dd1171-0000-4000-8000-000000000001';
  const onlyRead = parse([user('a'), core('read_task', { task_id: T }), tool('Read')]);
  assert.deepEqual(onlyRead.touchedTaskIds, []);
  const worked = parse([user('a'), core('read_task', { task_id: T }), tool('Edit', { file_path: 'x' })]);
  assert.deepEqual(worked.touchedTaskIds, []);
  const committed = parse([user('a'), tool('Bash', { command: 'git commit -m "x\n\nTask: «y» (d55ebb37)"' })]);
  assert.deepEqual(committed.touchedTaskIds, ['d55ebb37']);
  assert.deepEqual(tasksWithoutUpdate(committed), ['d55ebb37']);
  const claimed = parse([user('a'), core('claim_task', { task_id: T })]);
  assert.deepEqual(tasksWithoutUpdate(claimed), [T]);
  // atualizar pelo checkpoint (id completo) cobre o prefixo citado no commit
  const viaCheckpoint = parse([
    user('a'),
    core('claim_task', { task_id: T }),
    tool('Bash', { command: 'git commit -m "x\n\nTask: «y» (e1dd1171)"' }),
    core('checkpoint', { conversation_id: CONV, outcome: 'partial', task_updates: [{ task_id: T, next_action: 'z' }] }),
  ]);
  assert.deepEqual(viaCheckpoint.updatedTaskIds, [T]);
  assert.deepEqual(tasksWithoutUpdate(viaCheckpoint), []);
});

test('G1 tasks: claim_task gravado para outra conversa não cobra desta', () => {
  const T = 'e1dd1171-0000-4000-8000-000000000001';
  const foreign = parse([user('a'), core('claim_task', { task_id: T, conversation_id: 'outra-conv' }), tool('Edit', { file_path: 'x' })]);
  assert.deepEqual(tasksWithoutUpdate(foreign), []);
  assert.deepEqual(foreign.claimedTaskIds, []);
  assert.equal(g1TaskUpdates(turnEnd(foreign), []), null);
  const own = parse([user('a'), core('claim_task', { task_id: T, conversation_id: CONV }), tool('Edit', { file_path: 'x' })]);
  assert.deepEqual(tasksWithoutUpdate(own), [T]);
});

test('G1 tasks: cobra uma vez por evidência; atualizada não dispara', () => {
  const T = 'e1dd1171-0000-4000-8000-000000000001';
  const t = parse([user('a'), core('checkpoint', { conversation_id: CONV, outcome: 'partial' }), core('claim_task', { task_id: T }), tool('Edit', { file_path: 'x' })]);
  const g = g1TaskUpdates(turnEnd(t), []);
  assert.equal(g?.rule, 'tasks');
  assert.equal(g.verdict, 'block');
  assert.match(g.message, /e1dd1171/);
  assert.match(g.message, /task_updates/);
  assert.equal(g1TaskUpdates(turnEnd(t), taskWarningKeys(t)), null);
  const updated = parse([user('a'), core('claim_task', { task_id: T }), core('update_task', { task_id: T, next_action: 'z' })]);
  assert.equal(g1TaskUpdates(turnEnd(updated), []), null);
});

test('G2: acima do teto bloqueia uma vez; sem policy não dispara', () => {
  const t = parse([tool('Read', {}, 'm1', { input_tokens: 1, cache_read_input_tokens: 350000, cache_creation_input_tokens: 0, output_tokens: 1 })]);
  assert.equal(g2ContextBudget(turnEnd(t))?.gate, 'G2');
  assert.equal(g2ContextBudget(turnEnd(t, { g2AlreadyFired: true })), null);
  assert.equal(g2ContextBudget(turnEnd(t, { contextSoftLimit: null })), null);
  assert.equal(g2ContextBudget(turnEnd(t, { contextSoftLimit: 400000 })), null);
});

// ─────────────────────────── fatos ───────────────────────────
test('fatos: mescla sem repetir, caminho relativo à raiz, contagens de gate', () => {
  const at = new Date().toISOString();
  const file = path.join(INFINITUM_ROOT, 'systems', 'x.ts');
  const f = mergeFacts(
    emptyFacts(),
    [
      { type: 'task', task_id: '00000000-0000-4000-8000-000000000001', at },
      { type: 'task', task_id: '00000000-0000-4000-8000-000000000001', at },
      { type: 'file', path: file, at },
      { type: 'file', path: file, at },
      { type: 'commit', sha: 'abc1234', branch: 'main', dir: CWD, at },
      { type: 'gate', gate: 'G5', verdict: 'ask', rule: 'rm-recursive', hash: 'h', at },
      { type: 'tool_error', tool: 'Bash', at },
      { type: 'compact', at },
    ],
    INFINITUM_ROOT
  );
  assert.deepEqual(f.tasks, ['00000000-0000-4000-8000-000000000001']);
  assert.deepEqual(f.files, ['systems/x.ts']);
  assert.equal(f.files_total, 1);
  assert.equal(f.commits[0]?.dir, 'systems/infinitum-core');
  assert.deepEqual(f.gates, { 'G5:ask': 1 });
  assert.deepEqual(f.tool_errors, { Bash: 1 });
  assert.equal(f.compactions, 1);
  assert.deepEqual(normalizeFacts({}), emptyFacts());
  assert.deepEqual(normalizeFacts('lixo'), emptyFacts());
});

// ─────────────────────────── install ───────────────────────────
test('install: troca os hooks antigos pelos da harness, preserva o resto e é idempotente', () => {
  const current = JSON.stringify({
    hooks: {
      Stop: [{ hooks: [{ type: 'command', command: 'node "C:\\x\\hooks\\session-gate.js"', timeout: 15 }] }],
      PreCompact: [{ hooks: [{ type: 'command', command: 'node precompact-capture.js' }] }],
      PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'outro-hook' }] }],
    },
    enabledPlugins: { a: true },
  });
  const first = planInstall(config, 'claude', '/r/hooks/infinitum-hook.mjs', current, 'settings.json');
  assert.equal(first.removed, 2);
  const after = JSON.parse(first.after) as { hooks: Record<string, { hooks: { command: string }[] }[]>; enabledPlugins: Record<string, boolean> };
  assert.deepEqual(after.enabledPlugins, { a: true });
  assert.equal(after.hooks.PreToolUse?.length, 2); // o de terceiro fica
  assert.equal(after.hooks.Stop?.[0]?.hooks[0]?.command, 'node "/r/hooks/infinitum-hook.mjs" claude Stop');
  const second = planInstall(config, 'claude', '/r/hooks/infinitum-hook.mjs', first.after, 'settings.json');
  assert.equal(second.after, first.after);
});

test('install: PreToolUse só nas ferramentas que algum gate olha; UserPromptSubmit no Claude e no Codex', () => {
  for (const client of ['claude', 'codex']) {
    const after = JSON.parse(planInstall(config, client, '/r/hooks/infinitum-hook.mjs', null, 'f.json').after) as { hooks: Record<string, { matcher?: string }[]> };
    const matcher = after.hooks.PreToolUse?.[0]?.matcher;
    assert.ok(matcher, `${client}: PreToolUse sem matcher roda em toda ferramenta`);
    // o cliente testa o matcher como regex sem âncora implícita (RegExp.prototype.test)
    const re = new RegExp(matcher);
    for (const t of ['Bash', 'PowerShell', 'Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'apply_patch', 'mcp__infinitum-core__accept_decision', 'mcp__neon__run_sql']) {
      assert.ok(re.test(t), `${client}: ${t} precisa passar pelos gates`);
    }
    for (const t of ['Read', 'Grep', 'Glob', 'ToolSearch', 'Skill', 'WebFetch', 'AskUserQuestion', 'TodoWrite']) {
      assert.ok(!re.test(t), `${client}: ${t} não tem gate`);
    }
    assert.ok(after.hooks.UserPromptSubmit?.length, `${client}: sem UserPromptSubmit`);
  }
  // toda ferramenta citada pelos gates passa pelo matcher
  const re = new RegExp(config.clients.claude?.events.PreToolUse?.matcher ?? '');
  for (const t of [...config.g4.write_tools, ...config.g4.shell_tools, ...config.g6.write_tools, ...config.patch_tools]) assert.ok(re.test(t), t);
});

// ─────────────────────────── pausa longa (prompt.submit) ───────────────────────────
const HOUR = 3_600_000;
const T0 = Date.parse('2026-10-06T10:00:00Z');
const claudeLine = (at: number, ctx: number, extra: JsonObject = {}): string =>
  JSON.stringify({ type: 'assistant', timestamp: new Date(at).toISOString(), message: { id: `m${at}`, usage: { input_tokens: 10, cache_read_input_tokens: ctx - 10, cache_creation_input_tokens: 0 } }, ...extra });

test('pausa longa: última chamada ao modelo no fim do transcript (Claude e Codex); linha cortada e sintética não contam', () => {
  const claude = [
    '{"type":"assistant","timest', // primeira linha cortada pelo tail
    claudeLine(T0, 120_000),
    claudeLine(T0 + 1000, 200_000),
    claudeLine(T0 + 2000, 999_999, { isSidechain: true }),
    JSON.stringify({ type: 'assistant', timestamp: new Date(T0 + 3000).toISOString(), message: { model: '<synthetic>', usage: { input_tokens: 0 } } }),
    JSON.stringify({ type: 'user', timestamp: new Date(T0 + 5000).toISOString(), message: { content: 'voltei' } }),
  ].join('\n');
  assert.deepEqual(lastModelCall(claude, 'claude'), { at: T0 + 1000, context: 200_000 });
  const codex = [
    JSON.stringify({ type: 'event_msg', timestamp: new Date(T0).toISOString(), payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 170_000, cached_input_tokens: 160_000 } } } }),
    JSON.stringify({ type: 'event_msg', timestamp: new Date(T0 + 9000).toISOString(), payload: { type: 'item_completed', item: {} } }),
  ].join('\n');
  assert.deepEqual(lastModelCall(codex, 'codex'), { at: T0, context: 170_000 });
  assert.equal(lastModelCall('', 'claude'), null);
});

test('pausa longa: avisa uma vez por pausa, só acima de 60 min e 150k', () => {
  const cfg = config.resume;
  assert.equal(cfg.idle_minutes, 60);
  assert.equal(cfg.min_context, 150_000);
  const call = { at: T0, context: 183_000 };
  assert.deepEqual(resumeVerdict(cfg, call, T0 + 2 * HOUR, null), { idleMinutes: 120, context: 183_000 });
  assert.equal(resumeVerdict(cfg, call, T0 + 59 * 60_000, null), null); // cache ainda vivo
  assert.equal(resumeVerdict(cfg, { ...call, context: 149_999 }, T0 + 2 * HOUR, null), null); // pequena: regravar é barato
  assert.equal(resumeVerdict(cfg, call, T0 + 2 * HOUR, T0), null); // já avisada: reenviar segue
  assert.ok(resumeVerdict(cfg, call, T0 + 2 * HOUR, T0 - HOUR)); // pausa nova avisa de novo
  assert.equal(resumeVerdict(cfg, null, T0, null), null);
  const handoff = { conversationId: '4a87988d-f15a-4ef0-bd32-803b9ca03113', sessionId: '91ad6163-0000-4000-8000-000000000000', projectSlug: 'infinitum-core', client: 'Claude Code' };
  const base = { verdict: { idleMinutes: 135, context: 183_400 }, ask: 'continua a task', continueWord: 'seguir', handoff };
  // Claude: o cliente anexa a mensagem ("Original prompt"); o aviso não a repete
  const claude = resumeMessage({ ...base, clientEchoes: true });
  assert.match(claude, /parada há 2 h 15 min, com ~183k tokens/);
  assert.match(claude, /responda «seguir»/);
  assert.match(claude, /Sessão nova/);
  assert.doesNotMatch(claude, /continua a task/);
  assert.match(claude, /\nRetome a conversa 4a87988d do Claude Code \(projeto infinitum-core\)\./);
  assert.match(claude, /read_session\('91ad6163'\)/);
  assert.match(claude, /take_over=true/);
  // Codex: a mensagem vai uma vez só, no fim do bloco de retomada
  const codex = resumeMessage({ ...base, clientEchoes: false });
  assert.equal(codex.split('continua a task').length - 1, 1);
  assert.match(codex, /O que eu ia pedir lá:\ncontinua a task$/);
  assert.match(resumeMessage({ ...base, ask: 'x'.repeat(5000), clientEchoes: false }), /x… \(cortada no aviso\)$/);
  assert.match(resumePrompt({ ...handoff, sessionId: null }, null), /get_context\('infinitum-core'\)/);
  assert.doesNotMatch(resumePrompt(handoff, '  '), /O que eu ia pedir/);
});

test('pausa longa: texto do humano sem blocos automáticos e palavra de seguir', () => {
  const tags = config.resume.automated_tags;
  assert.equal(humanText('<system-reminder>\nsessão lateral terminou\n</system-reminder>\n<system-reminder>x</system-reminder>', tags), '');
  assert.equal(humanText('<system-reminder>aviso</system-reminder>\nfaz o commit', tags), 'faz o commit');
  assert.equal(humanText(null, tags), '');
  const words = config.resume.continue_words;
  assert.ok(isContinueWord('Seguir', words));
  assert.ok(isContinueWord('  seguir aqui! ', words));
  assert.ok(isContinueWord('ok.', words));
  assert.equal(isContinueWord('continua a task', words), false);
  assert.equal(isContinueWord('', words), false);
});

// ─────────────────────────── ponta a ponta, sem banco ───────────────────────────
const ENTRY = path.join(CORE_REPO_ROOT, 'hooks', 'infinitum-hook.mjs');

function runHook(home: string, native: string, input: JsonObject, client = 'claude'): JsonObject {
  const r = spawnSync(process.execPath, [ENTRY, client, native], {
    input: JSON.stringify(input),
    encoding: 'utf8',
    env: { ...process.env, HOME: home, USERPROFILE: home },
  });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout) as JsonObject;
}

test('processo: PreToolUse nega/pergunta no formato do Claude e registra o disparo no spool; PostToolUse grava fato', () => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'infinitum-hook-'));
  try {
    const base = { session_id: 'e2e-1', transcript_path: null, cwd: CWD };
    const deny = runHook(home, 'PreToolUse', { ...base, tool_name: 'Write', tool_input: { file_path: 'HANDOFF.md', content: 'x' } });
    assert.deepEqual(Object.keys(deny), ['hookSpecificOutput']);
    assert.match(JSON.stringify(deny), /"permissionDecision":"deny".*G6 handoff/);
    const ask = runHook(home, 'PreToolUse', { ...base, tool_name: 'Bash', tool_input: { command: 'git reset --hard' } });
    assert.match(JSON.stringify(ask), /"permissionDecision":"ask"/);
    assert.deepEqual(runHook(home, 'PreToolUse', { ...base, tool_name: 'Bash', tool_input: { command: 'ls' } }), {});
    runHook(home, 'PostToolUse', { ...base, tool_name: 'Edit', tool_input: { file_path: 'mcp/src/x.ts' }, tool_response: {} });
    runHook(home, 'PostToolUseFailure', { ...base, tool_name: 'Bash', tool_input: { command: 'false' }, error: 'exit 1' });

    const spool = path.join(home, '.infinitum', 'harness', 'claude', 'e2e-1.spool.jsonl');
    assert.ok(existsSync(spool));
    const types = readFileSync(spool, 'utf8').trim().split('\n').map((l) => (JSON.parse(l) as { type: string }).type);
    assert.deepEqual(types, ['gate', 'gate', 'file', 'tool_error']);
    // nada de conteúdo no spool: só regra e hash
    assert.doesNotMatch(readFileSync(spool, 'utf8'), /git reset/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('processo: UserPromptSubmit segura a primeira mensagem após pausa longa; «seguir» devolve a segurada ao modelo', () => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'infinitum-hook-'));
  try {
    const transcript = path.join(home, 't.jsonl');
    const old = Date.now() - 2 * HOUR;
    writeFileSync(transcript, claudeLine(old, 190_000) + '\n');
    const input = { session_id: 'e2e-resume', transcript_path: transcript, cwd: CWD, user_prompt: '<system-reminder>aviso do app</system-reminder>\nsegue a task' };
    // mensagem só com blocos automáticos (aviso de sessão lateral do app) passa: ninguém está ali para reenviar
    assert.deepEqual(runHook(home, 'UserPromptSubmit', { ...input, user_prompt: '<system-reminder>sessão lateral terminou</system-reminder>' }), {});
    const first = runHook(home, 'UserPromptSubmit', input);
    assert.equal(first.decision, 'block');
    const reason = str(first.reason) ?? '';
    assert.match(reason, /~190k tokens/);
    // sem flush ainda, a conversa não tem linha no Core: o prompt manda começar pelo brief
    assert.match(reason, /Retome a conversa e2e-resu do Claude Code\.[\s\S]*get_context/);
    // o Claude Code anexa "Original prompt": o aviso não repete a mensagem
    assert.doesNotMatch(reason, /segue a task|aviso do app/);
    // «seguir» passa e leva junto a mensagem segurada, sem os blocos automáticos
    const cont = runHook(home, 'UserPromptSubmit', { ...input, user_prompt: 'Seguir' });
    assert.match(JSON.stringify(cont), /"hookEventName":"UserPromptSubmit","additionalContext":".*segurada.*segue a task"/);
    assert.doesNotMatch(JSON.stringify(cont), /aviso do app/);
    assert.deepEqual(runHook(home, 'UserPromptSubmit', { ...input, user_prompt: 'seguir' }), {}); // já entregue
    assert.deepEqual(runHook(home, 'UserPromptSubmit', input), {}); // reenvio segue
    // reenvio direto (sem «seguir») também libera, sem contexto extra
    const reenvio = { ...input, session_id: 'e2e-resend' };
    assert.equal(runHook(home, 'UserPromptSubmit', reenvio).decision, 'block');
    assert.deepEqual(runHook(home, 'UserPromptSubmit', reenvio), {});
    // Codex: mesmo bloqueio, com systemMessage visível e a mensagem uma vez no bloco
    const rollout = path.join(home, 'rollout.jsonl');
    writeFileSync(rollout, JSON.stringify({ type: 'event_msg', timestamp: new Date(old).toISOString(), payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 160_000 } } } }) + '\n');
    const codex = runHook(home, 'UserPromptSubmit', { session_id: 'e2e-resume-codex', transcript_path: rollout, cwd: CWD, prompt: 'oi' }, 'codex');
    assert.deepEqual(Object.keys(codex).sort(), ['decision', 'reason', 'systemMessage']);
    assert.match(str(codex.reason) ?? '', /O que eu ia pedir lá:\noi$/);
    // conversa recente não é segurada
    writeFileSync(transcript, claudeLine(Date.now() - 60_000, 190_000) + '\n');
    assert.deepEqual(runHook(home, 'UserPromptSubmit', { ...input, session_id: 'e2e-fresh' }), {});
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('processo: entrada inválida nunca trava — sai 0 com {}', () => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'infinitum-hook-'));
  try {
    assert.deepEqual(runHook(home, 'PreToolUse', {}), {});
    assert.deepEqual(runHook(home, 'EventoInexistente', { session_id: 'x' }), {});
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// ─────────────────────────── Codex ───────────────────────────
const patchCall = (patch: string): ToolCall => call('apply_patch', { command: patch });
const PATCH = ['*** Begin Patch', '*** Add File: docs/nova.md', '+linha 1', '+linha 2', '*** Update File: src/a.ts', '@@', '-velho', '+novo', '*** Move to: src/b.ts', '*** Delete File: lixo.txt', '*** End Patch'].join('\n');

test('patch: Add/Update/Move/Delete com o texto acrescentado de cada arquivo', () => {
  const files = parsePatch(PATCH);
  assert.deepEqual(
    files.map((f) => [f.op, f.path, f.moveTo, f.added]),
    [
      ['add', 'docs/nova.md', null, 'linha 1\nlinha 2'],
      ['update', 'src/a.ts', 'src/b.ts', 'novo'],
      ['delete', 'lixo.txt', null, ''],
    ]
  );
  assert.deepEqual(parsePatch('texto qualquer'), []);
});

test('Codex apply_patch: G6 barra arquivo proibido criado por patch; G4 vê segredo no texto do patch', () => {
  const none = (): boolean => false;
  const add = (p: string, body: string): ToolCall => patchCall(['*** Begin Patch', `*** Add File: ${p}`, `+${body}`, '*** End Patch'].join('\n'));
  assert.equal(g6ForbiddenFile(config, add('HANDOFF.md', 'x'), INFINITUM_ROOT, none)?.rule, 'handoff');
  assert.equal(g6ForbiddenFile(config, add(path.join(INFINITUM_ROOT, 'notas.md'), 'x'), INFINITUM_ROOT, none)?.rule, 'root-file');
  // editar um TODO.md que existe não é G6; mover para um nome proibido é criar
  const update = patchCall(['*** Begin Patch', '*** Update File: TODO.md', '+x', '*** End Patch'].join('\n'));
  assert.equal(g6ForbiddenFile(config, update, INFINITUM_ROOT, none), null);
  const move = patchCall(['*** Begin Patch', '*** Update File: a.md', '*** Move to: NEXT_SESSION.md', '*** End Patch'].join('\n'));
  assert.equal(g6ForbiddenFile(config, move, INFINITUM_ROOT, none)?.rule, 'handoff');

  assert.equal(g4Secret(config, add('src/a.ts', `const t = '${FAKE_GH}'`), probe({}))?.rule, 'github-token');
  assert.equal(g4Secret(config, add('.env', `DATABASE_URL=${FAKE_DB}`), probe({ ignored: true })), null);
  assert.equal(g4Secret(config, add('.env', 'X=1'), probe({ ignored: false }))?.rule, 'env-not-ignored');
  assert.equal(g4Secret(config, patchCall(PATCH), probe({})), null);
  // shell do Codex chega como Bash: G5 vale igual
  assert.equal(g5Risk(config, bash('git reset --hard'))?.verdict, 'ask');
});

// Linhas no formato do rollout real (Codex CLI 0.158, 2026-09-25), com o que não importa cortado.
const cx = (type: string, payload: JsonObject): string => line({ timestamp: '2026-09-25T21:53:04.887Z', type, payload });
const cxItem = (item: JsonObject): string => cx('event_msg', { type: 'item_completed', item });
const cxUser = (text: string): string => cxItem({ type: 'UserMessage', content: [{ type: 'text', text }] });
const cxMcp = (name: string, args: JsonObject): string => cxItem({ type: 'McpToolCall', server: 'infinitum-core', tool: name, arguments: JSON.stringify(args), status: 'completed', result: { content: [{ type: 'text', text: JSON.stringify(resultData(PREFIX + name, args)) }] } });
const cxUsage = (id: string, input: number, cached: number, output: number): string =>
  cx('token_usage_record', { response_id: id, usage: { input_tokens: input, cached_input_tokens: cached, cache_write_input_tokens: 0, output_tokens: output, reasoning_output_tokens: 0 } });
const parseCodex = (lines: string[]): TranscriptSummary =>
  parseTranscriptText(lines.join('\n'), { coreToolPrefix: PREFIX, coreWriteTools: config.g1.core_write_tools, conversationId: CONV }, 'codex');

// Fixtures correlacionadas: Claude separa chamada/resultado; Codex registra o item completado.
for (const format of ['claude', 'codex'] as const) {
  let fixtureId = 0;
  const invoke = (name: string, input: JsonObject, data: JsonObject = resultData(PREFIX + name, input), mode: 'ok' | 'failed' | 'unknown' = 'ok'): string => {
    const id = `fixture-${fixtureId++}`;
    if (format === 'codex') return cxItem({
      type: 'McpToolCall', invocation: { server: 'infinitum-core', tool: name, arguments: input }, status: 'completed',
      ...(mode === 'unknown' ? {} : { result: { content: [{ type: 'text', text: JSON.stringify(data) }], isError: mode === 'failed' } }),
    });
    const callLine = line({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name: PREFIX + name, input }] } });
    return mode === 'unknown' ? callLine : [callLine, line({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, is_error: mode === 'failed', content: JSON.stringify(data) }] } })].join('\n');
  };
  const read = (id: string): string => invoke('read_task', { task_id: id }, { id });
  const claim = (): string => invoke('claim_task', { task_id: TASK });
  const update = (mode: 'ok' | 'failed' | 'unknown' = 'ok'): string => invoke('update_task', { task_id: TASK, next_action: 'continuar' }, resultData(PREFIX + 'update_task', { task_id: TASK }), mode);
  const checkpoint = (updates = false, mode: 'ok' | 'failed' | 'unknown' = 'ok'): string => {
    const input: JsonObject = { conversation_id: CONV, outcome: 'partial', ...(updates ? { task_updates: [{ task_id: TASK, next_action: 'continuar' }] } : {}) };
    return invoke('checkpoint', input, resultData(PREFIX + 'checkpoint', input), mode);
  };
  const edit = (): string => format === 'claude' ? tool('Edit', { file_path: 'vault/wiki/outro-assunto.md' }) : cxItem({ type: 'FileChange', status: 'completed', changes: [{ path: 'vault/wiki/outro-assunto.md' }] });
  const turn = (): string => format === 'claude' ? user('outro assunto') : cxUser('outro assunto');
  const parseFixture = (lines: string[]): TranscriptSummary => format === 'claude' ? parse(lines) : parseCodex(lines);
  const commit = (exitCode = 0): string => {
    const command = 'git commit -m "fix\n\nTask: correção (e1dd1171)"';
    if (format === 'codex') return cxItem({ type: 'CommandExecution', command, exit_code: exitCode, aggregated_output: '[main abcdef1] fixture commit' });
    const id = `commit-${fixtureId++}`;
    return [line({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }] } }), line({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, is_error: exitCode !== 0, content: '[main abcdef1] fixture commit' }] } })].join('\n');
  };

  test(`G1 ${format}: ler A/B e editar outro assunto, inclusive após checkpoint/turno, não cobra tasks`, () => {
    for (const lines of [[read(TASK), read(OTHER_TASK), edit()], [read(TASK), read(OTHER_TASK), checkpoint(), turn(), edit()]]) {
      const t = parseFixture(lines);
      assert.deepEqual(tasksWithoutUpdate(t), []);
      assert.equal(g1TaskUpdates(turnEnd(t), []), null);
      assert.equal(t.filesSinceCheckpoint, 1); // G1 checkpoint continua vendo mudança real
    }
  });

  test(`G1 ${format}: claim e escrita confirmados cobram e a mensagem cita evidência`, () => {
    const t = parseFixture([claim(), checkpoint(), edit()]);
    assert.deepEqual(tasksWithoutUpdate(t), [TASK]);
    const gate = g1TaskUpdates(turnEnd(t), []);
    assert.match(gate?.message ?? '', /confirmado sob claim único/);
    assert.doesNotMatch(gate?.message ?? '', /só leu/);
    assert.equal(g1TaskUpdates(turnEnd(t), taskWarningKeys(t)), null);
  });

  test(`G1 ${format}: recusa, claimed:false, UUID inválido e resultado desconhecido não assumem task`, () => {
    for (const [data, mode] of [[{ claimed: false }, 'ok'], [{ claimed: true, task: { id: TASK } }, 'failed'], [{ refused: true }, 'ok'], [{ claimed: true }, 'unknown']] as const) {
      const t = parseFixture([invoke('claim_task', { task_id: TASK }, data, mode), edit()]);
      assert.deepEqual(tasksWithoutUpdate(t), []);
      assert.deepEqual(t.claimedTaskIds, []);
      assert.ok(t.diagnostics.length > 0);
    }
    assert.deepEqual(tasksWithoutUpdate(parseFixture([invoke('claim_task', { task_id: 'not-a-uuid' }), edit()])), []);
    assert.deepEqual(tasksWithoutUpdate(parseFixture([invoke('read_task', { task_id: TASK }, {}, 'failed'), edit()])), []);
  });

  test(`G1 ${format}: update/checkpoint falhos ou desconhecidos mantêm pendência e não zeram checkpoint`, () => {
    for (const mode of ['failed', 'unknown'] as const) {
      const t = parseFixture([claim(), edit(), update(mode), checkpoint(true, mode)]);
      assert.deepEqual(tasksWithoutUpdate(t), [TASK]);
      assert.equal(t.checkpoints, 0);
      assert.equal(t.filesSinceCheckpoint, 1);
      assert.equal(g1Checkpoint(config, turnEnd(t))?.rule, 'first');
    }
  });

  test(`G1 ${format}: atualização antiga não cobre nova escrita; atualização posterior cobre e reabre aviso`, () => {
    const first = [claim(), checkpoint(), edit()];
    const original = parseFixture(first);
    const newWork = parseFixture([...first, update(), checkpoint(), turn(), edit()]);
    assert.deepEqual(tasksWithoutUpdate(newWork), [TASK]);
    assert.ok(g1TaskUpdates(turnEnd(newWork), taskWarningKeys(original)));
    assert.deepEqual(tasksWithoutUpdate(parseFixture([...first, update()])), []);
    assert.deepEqual(tasksWithoutUpdate(parseFixture([...first, checkpoint(true)])), []);
    // Um checkpoint sem task_updates não quita; tasks_touched também não cria obrigação.
    assert.deepEqual(tasksWithoutUpdate(parseFixture([...first, checkpoint()])), [TASK]);
    const touched = { conversation_id: CONV, tasks_touched: [TASK], outcome: 'partial' };
    assert.deepEqual(tasksWithoutUpdate(parseFixture([invoke('checkpoint', touched), edit()])), []);
  });

  test(`G1 ${format}: commit explícito confirmado cobra; falho não cobra; prefixo e atualização obedecem ordem`, () => {
    assert.deepEqual(tasksWithoutUpdate(parseFixture([commit()])), ['e1dd1171']);
    assert.deepEqual(tasksWithoutUpdate(parseFixture([commit(1)])), []);
    assert.deepEqual(tasksWithoutUpdate(parseFixture([update(), commit()])), [TASK]);
    assert.deepEqual(tasksWithoutUpdate(parseFixture([commit(), update()])), []);
  });

  // As tools aceitam e devolvem id de 8; update_task e checkpoint respondem sem eco.
  test(`G1 ${format}: id curto e respostas compactas confirmam claim, update e checkpoint`, () => {
    const short = TASK.slice(0, 8);
    const claimShort = invoke('claim_task', { task_id: short }, { claimed: true, task: { id: short } });
    const compactUpdate = { id: short, status: 'in_progress', lane: 'andamento', changed: ['next_action'] };
    const pending = parseFixture([claimShort, edit()]);
    assert.deepEqual(pending.claimedTaskIds, [short]);
    assert.deepEqual(tasksWithoutUpdate(pending), [short]);
    assert.deepEqual(tasksWithoutUpdate(parseFixture([claimShort, edit(), invoke('update_task', { task_id: short, next_action: 'x' }, compactUpdate)])), []);
    // UUID inteiro na entrada, id de 8 na resposta: casam pelo prefixo
    const claimFull = invoke('claim_task', { task_id: TASK }, { claimed: true, task: { id: short } });
    assert.deepEqual(tasksWithoutUpdate(parseFixture([claimFull, edit()])), [TASK]);
    assert.deepEqual(tasksWithoutUpdate(parseFixture([claimFull, edit(), invoke('update_task', { task_id: short }, compactUpdate)])), []);
    const cpInput = { conversation_id: CONV, outcome: 'partial', task_updates: [{ task_id: short, next_action: 'x' }] };
    const cp = invoke('checkpoint', cpInput, { session: SESSION.slice(0, 8), outcome: 'partial', open_questions: 0, task_updates: [compactUpdate] });
    const viaCheckpoint = parseFixture([claimShort, edit(), cp]);
    assert.deepEqual(tasksWithoutUpdate(viaCheckpoint), []);
    assert.equal(viaCheckpoint.checkpoints, 1);
    const foreign = parseFixture([invoke('checkpoint', { ...cpInput, conversation_id: 'outra' }, { session: SESSION.slice(0, 8), outcome: 'partial', open_questions: 0 })]);
    assert.equal(foreign.checkpoints, 0);
    assert.equal(foreign.foreignCheckpoints, 1);
  });

  test(`G1 ${format}: múltiplos claims e encerramento não atribuem escrita genérica`, () => {
    const t = parseFixture([claim(), invoke('claim_task', { task_id: OTHER_TASK }), update(), invoke('update_task', { task_id: OTHER_TASK }), edit()]);
    assert.deepEqual(tasksWithoutUpdate(t), []);
    assert.ok(t.diagnostics.some((d) => d.includes('múltiplas tasks')));
    assert.deepEqual(tasksWithoutUpdate(parseFixture([claim(), invoke('update_task', { task_id: TASK, status: 'done' }), edit()])), []);
    const colliding = 'e1dd1171-1111-4222-8333-444455556666';
    assert.deepEqual(tasksWithoutUpdate(parseFixture([update(), invoke('update_task', { task_id: colliding }), commit()])), []);
  });
}

test('Claude: correlação por tool_use_id, resultado misto, duplicado e erro MCP dentro de sucesso do transporte', () => {
  const callLine = line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'claim-a', name: PREFIX + 'claim_task', input: { task_id: TASK } }] } });
  const resultLine = (id: string, content: string): string => line({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content }, { type: 'text', text: 'segue' }] } });
  assert.deepEqual(tasksWithoutUpdate(parse([callLine, resultLine('other', JSON.stringify({ claimed: true, task: { id: TASK } }))])), []);
  const result = resultLine('claim-a', JSON.stringify({ claimed: true, task: { id: TASK } }));
  const t = parse([callLine, result, result]);
  assert.equal(t.taskEvents.length, 1);
  assert.deepEqual(tasksWithoutUpdate(parse([callLine, resultLine('claim-a', '[GATE_REJECTED] recusado') ])), []);
});

test('Claude: update iniciado antes da escrita, com resultado atrasado, não quita trabalho novo', () => {
  const callLine = (id: string, name: string, input: JsonObject): string => line({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input }] } });
  const resultLine = (id: string, data: JsonObject): string => line({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: JSON.stringify(data) }] } });
  const t = parse([
    core('claim_task', { task_id: TASK }),
    callLine('update-old', PREFIX + 'update_task', { task_id: TASK, next_action: 'antes' }),
    tool('Edit', { file_path: 'x' }),
    resultLine('update-old', { id: TASK, changed: ['next_action'] }),
  ]);
  assert.deepEqual(tasksWithoutUpdate(t), [TASK]);
  const retroactiveClaim = parse([
    callLine('edit-early', 'Edit', { file_path: 'x' }), core('claim_task', { task_id: TASK }),
    core('update_task', { task_id: TASK, next_action: 'claim registrado' }), resultLine('edit-early', {}),
  ]);
  assert.deepEqual(tasksWithoutUpdate(retroactiveClaim), []);
});

test('Codex: duração do item identifica update concorrente anterior à escrita e deduplica item.id', () => {
  const delayed = cx('event_msg', { type: 'item_completed', item: {
    type: 'McpToolCall', id: 'late-update', server: 'infinitum-core', tool: 'update_task', arguments: { task_id: TASK },
    duration: { secs: 4, nanos: 0 }, result: { content: [{ type: 'text', text: JSON.stringify({ id: TASK }) }] },
  } });
  const t = parseCodex([
    cxMcp('claim_task', { task_id: TASK }),
    cxItem({ type: 'FileChange', status: 'completed', duration: { secs: 0, nanos: 10000000 } }), delayed, delayed,
  ]);
  assert.deepEqual(tasksWithoutUpdate(t), [TASK]);
  assert.equal(t.updatedTaskIds.length, 1);
  assert.equal(t.taskEvents.filter((e) => e.kind === 'update').length, 1);
});

for (const format of ['claude', 'codex'] as const) {
  test(`G1 ${format}: texto de prompt, shell composta e resultado sem prova de commit não atribuem task`, () => {
    const shell = (command: string, output: string): string => {
      if (format === 'codex') return cxItem({ type: 'CommandExecution', command, exit_code: 0, aggregated_output: output });
      const id = `shell-${command}`;
      return [line({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }] } }), line({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: output }] } })].join('\n');
    };
    const parseShell = (lines: string[]): TranscriptSummary => format === 'claude' ? parse(lines) : parseCodex(lines);
    const prompt = parseShell([shell('Write-Output \'git commit -m "Task: fake (e1dd1171)"\'', 'git commit -m "Task: fake (e1dd1171)"')]);
    assert.deepEqual(tasksWithoutUpdate(prompt), []);
    assert.equal(g1Checkpoint(config, turnEnd(prompt)), null);
    const compound = parseShell([shell('git commit -m "Task: A (e1dd1171)"; Write-Output "Task: B (d55ebb37)"', '[main abcdef1] actual commit')]);
    assert.deepEqual(tasksWithoutUpdate(compound), []);
    assert.ok(compound.diagnostics.length > 0);
    assert.equal(g1Checkpoint(config, turnEnd(compound))?.rule, 'first'); // checkpoint vê commit real em wrapper
    assert.deepEqual(tasksWithoutUpdate(parseShell([shell('git commit -m "Task: A (e1dd1171)"', '')])), []);
  });
}

test('transcript Codex: turnos, comandos, MCP do Core, checkpoint e uso por resposta', () => {
  const t = parseCodex([
    cx('session_meta', { session_id: 'sess-9', cwd: 'C:\\x' }),
    cx('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context>…</environment_context>' }] }),
    cx('turn_context', { model: 'gpt-6-astra' }),
    cxUser('oi'),
    cxMcp('get_context', { project_slug: 'infinitum-core' }),
    cxMcp('claim_task', { task_id: TASK }),
    cxItem({ type: 'CommandExecution', command: ['C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', '-Command', 'git commit -m x'], exit_code: 0, aggregated_output: '[main abcdef1] fixture commit' }),
    cxItem({ type: 'FileChange', changes: [] }),
    cxUsage('r1', 20615, 13312, 66),
    cxUsage('r1', 20615, 13312, 66),
    cx('event_msg', { type: 'token_count', info: { last_token_usage: { input_tokens: 999999 } } }),
    cxUsage('r2', 20853, 20480, 5),
    cxUser('segue'),
  ]);
  assert.equal(t.sessionId, 'sess-9');
  assert.equal(t.userTurns, 2); // o environment_context injetado não conta
  assert.deepEqual(t.getContextSlugs, ['infinitum-core']);
  assert.deepEqual(t.claimedTaskIds, [TASK]);
  assert.deepEqual(t.significantSinceCheckpoint, ['claim_task', 'commit']);
  assert.equal(t.filesSinceCheckpoint, 1);
  const u = t.usage['gpt-6-astra'];
  assert.equal(u?.calls, 2); // r1 uma vez; token_count ignorado quando há token_usage_record
  assert.equal(u.cache_read, 13312 + 20480);
  assert.equal(u.input, 20615 - 13312 + (20853 - 20480));
  assert.equal(t.lastContext, 20853); // input_tokens da OpenAI já inclui o cache
  assert.equal(g1Checkpoint(config, turnEnd(t))?.rule, 'first');

  const ok = parseCodex([cxUser('a'), cxMcp('update_task', { task_id: TASK }), cxMcp('checkpoint', { conversation_id: CONV, outcome: 'partial' })]);
  assert.equal(ok.checkpoints, 1);
  assert.deepEqual(ok.significantSinceCheckpoint, []);
});

test('transcript Codex: escritas no Core contadas pela conversa inteira; o flush fica com o maior por tool', () => {
  const t = parseCodex([
    cxUser('a'),
    cxMcp('claim_task', { task_id: TASK }),
    cxMcp('update_task', { task_id: TASK }),
    cxMcp('checkpoint', { conversation_id: CONV, outcome: 'partial' }),
    cxMcp('update_task', { task_id: TASK }),
    cxMcp('read_task', { task_id: TASK }),
  ]);
  assert.deepEqual(t.coreWrites, { claim_task: 1, update_task: 2 }); // checkpoint e leitura não contam

  const spooled = { ...emptyFacts(), core_writes: { update_task: 3 }, tasks: ['t1'] };
  const merged = mergeTranscriptFacts(spooled, { coreWrites: t.coreWrites, taskIds: ['T1', 'T2'] });
  assert.deepEqual(merged.core_writes, { update_task: 3, claim_task: 1 });
  assert.deepEqual(merged.tasks, ['t1', 't2']);
  assert.deepEqual(mergeTranscriptFacts(spooled, null), spooled);
});

test('transcript Codex: sem token_usage_record usa token_count; sem turn_context o modelo fica desconhecido', () => {
  const t = parseCodex([cx('event_msg', { type: 'token_count', info: { last_token_usage: { input_tokens: 100, cached_input_tokens: 40, output_tokens: 7 } } })]);
  assert.equal(t.usage[CODEX_UNKNOWN_MODEL]?.input, 60);
  assert.equal(costUsd(t.usage, config.pricing_usd_per_mtok).cost_usd, null);
  assert.equal(parseCodex(['lixo', '{"type":"x"}']).userTurns, 0);
});

test('transcript Codex: modelo e esforço mudam por turno; esforço ausente não herda', () => {
  const usage = { input_tokens: 100, cached_input_tokens: 40, output_tokens: 7 };
  const record = (id: string) => cx('token_usage_record', { response_id: id, usage });
  const contexts = [
    cx('turn_context', { model: 'gpt-6.1-sol', reasoning_effort: 'medium' }), record('a'), record('a'),
    cx('turn_context', { model: 'gpt-6.1-sol', effort: 'high' }), record('b'),
    cx('turn_context', { model: 'gpt-6.1-sol' }), record('c'),
    cx('turn_context', { model: 'gpt-6-astra', reasoning_effort: 'low' }), record('d'),
  ];
  const t = parseCodex(contexts);
  assert.equal(t.usage['gpt-6.1-sol']?.calls, 3);
  for (const effort of ['medium', 'high', 'unknown']) {
    assert.deepEqual(t.usage['gpt-6.1-sol'].efforts?.[effort], { calls: 1, input: 60, cache_read: 40, cache_write_5m: 0, cache_write_1h: 0, output: 7 });
  }
  assert.equal(t.usage['gpt-6-astra']?.efforts?.low?.calls, 1);
  const fallback = parseCodex([
    cx('turn_context', { model: 'gpt-6.1-sol', effort: 'medium' }),
    cx('event_msg', { type: 'token_count', info: { last_token_usage: usage } }),
  ]);
  assert.equal(fallback.usage['gpt-6.1-sol']?.efforts?.medium?.calls, 1);
  assert.equal(parseCodex([record('no-context')]).usage[CODEX_UNKNOWN_MODEL]?.efforts?.unknown?.calls, 1);
});

test('commandText: script depois da flag do shell; string passa direto', () => {
  assert.equal(commandText(['powershell.exe', '-Command', 'git status']), 'git status');
  assert.equal(commandText(['bash', '-lc', 'git commit -m x']), 'git commit -m x');
  assert.equal(commandText(['git', 'status']), 'git status');
  assert.equal(commandText('ls'), 'ls');
  assert.equal(commandText(3), null);
});

test('renderCodex: ask vira deny com o pedido ao humano; SessionStart sai em texto puro que não parece JSON', () => {
  const ev = (native: string): HookEvent => ({
    event: 'tool.before',
    native,
    client: 'codex',
    conversationId: 'c',
    transcriptPath: null,
    cwd: CWD,
    tool: null,
    toolResponse: null,
    toolFailed: false,
    stopActive: false,
    source: null,
    prompt: null,
  });
  const ask = JSON.parse(renderCodex(ev('PreToolUse'), { kind: 'tool', verdict: 'ask', message: '[infinitum G5 x] y.' })) as {
    hookSpecificOutput: { permissionDecision: string; permissionDecisionReason: string };
  };
  assert.equal(ask.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(ask.hookSpecificOutput.permissionDecisionReason, /humano/);
  const start = renderCodex(ev('SessionStart'), { kind: 'context', text: '[infinitum-hook] brief' });
  assert.ok(!start.startsWith('[') && !start.startsWith('{'));
  assert.match(start, /\[infinitum-hook\] brief/);
  assert.deepEqual(JSON.parse(renderCodex(ev('Stop'), { kind: 'block', message: 'm' })), { decision: 'block', reason: 'm' });
});

test('install Codex: hooks.json no formato do Codex, SessionEnd ≤ 3 s, brief sem teto de 2.500 tokens', () => {
  const plan = planInstall(config, 'codex', '/r/hooks/infinitum-hook.mjs', null, 'hooks.json');
  const after = JSON.parse(plan.after) as { hooks: Record<string, { matcher?: string; hooks: { command: string; timeout: number; additionalContextLimit?: number }[] }[]> };
  assert.deepEqual(Object.keys(after.hooks).sort(), ['PostToolUse', 'PreCompact', 'PreToolUse', 'SessionEnd', 'SessionStart', 'Stop', 'UserPromptSubmit']);
  assert.equal(after.hooks.SessionStart?.[0]?.hooks[0]?.command, 'node "/r/hooks/infinitum-hook.mjs" codex SessionStart');
  assert.equal(after.hooks.SessionStart[0].hooks[0].additionalContextLimit, 0);
  assert.ok((after.hooks.SessionEnd?.[0]?.hooks[0]?.timeout ?? 99) <= 3);
  assert.match(after.hooks.PostToolUse?.[0]?.matcher ?? '', /apply_patch/);
  assert.equal(planInstall(config, 'codex', '/r/hooks/infinitum-hook.mjs', plan.after, 'hooks.json').after, plan.after);
});

test('constituição: injetada no Codex só em repo-filho; nunca no Claude nem fora da raiz Infinitum', () => {
  const child = path.join(INFINITUM_ROOT, 'systems', 'infinitum-core');
  assert.equal(needsConstitution(config, 'codex', child, child), true);
  assert.equal(needsConstitution(config, 'codex', path.join(child, 'mcp'), child), true);
  assert.equal(needsConstitution(config, 'codex', INFINITUM_ROOT, INFINITUM_ROOT), false);
  assert.equal(needsConstitution(config, 'codex', path.join(INFINITUM_ROOT, 'playbooks'), INFINITUM_ROOT), false);
  assert.equal(needsConstitution(config, 'codex', os.tmpdir(), null), false);
  assert.equal(needsConstitution(config, 'claude', child, child), false);
});

test('processo Codex: PreToolUse nega apply_patch proibido e ask vira deny; PostToolUse grava os arquivos do patch', () => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'infinitum-hook-'));
  try {
    const base = { session_id: 'cx-1', transcript_path: null, cwd: CWD, hook_event_name: 'PreToolUse', model: 'gpt-6-astra', turn_id: 't' };
    const handoff = ['*** Begin Patch', '*** Add File: HANDOFF.md', '+x', '*** End Patch'].join('\n');
    const deny = runHook(home, 'PreToolUse', { ...base, tool_name: 'apply_patch', tool_use_id: 'u1', tool_input: { command: handoff } }, 'codex');
    assert.match(JSON.stringify(deny), /"permissionDecision":"deny".*G6 handoff/);
    const ask = runHook(home, 'PreToolUse', { ...base, tool_name: 'Bash', tool_use_id: 'u2', tool_input: { command: 'git reset --hard' } }, 'codex');
    assert.match(JSON.stringify(ask), /"permissionDecision":"deny".*git-reset-hard.*humano/);
    assert.deepEqual(runHook(home, 'PreToolUse', { ...base, tool_name: 'Bash', tool_input: { command: 'ls' } }, 'codex'), {});
    runHook(home, 'PostToolUse', { ...base, hook_event_name: 'PostToolUse', tool_name: 'apply_patch', tool_input: { command: PATCH }, tool_response: {} }, 'codex');

    const spool = path.join(home, '.infinitum', 'harness', 'codex', 'cx-1.spool.jsonl');
    const facts = readFileSync(spool, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { type: string; path?: string });
    assert.deepEqual(
      facts.map((f) => f.type),
      ['gate', 'gate', 'file', 'file']
    );
    assert.deepEqual(
      facts.filter((f) => f.type === 'file').map((f) => path.relative(CWD, f.path ?? '')),
      [path.join('docs', 'nova.md'), path.join('src', 'b.ts')]
    );
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// ─────────────────────────── G9 ───────────────────────────
test('G9: agente só aceita decisão citando uma frase que o humano escreveu nesta conversa', () => {
  const accept = (input: JsonObject): ToolCall => call(`${PREFIX}accept_decision`, { decision_id: 'x', resolutions: [], ...input });
  const said = (): string[] => ['Essa D-12 não faz sentido', 'sim pros dois, reverte o G6... memória automatica continua'];
  // a frase está numa mensagem (maiúsculas, espaços e aspas não importam)
  assert.equal(g9HumanQuote(config, accept({ human_quote: '"Sim  pros dois, REVERTE o G6"' }), said), null);
  // frase inventada ou sem transcript: nega
  const invented = g9HumanQuote(config, accept({ human_quote: 'pode aceitar a 4c9cf806' }), said);
  assert.equal(invented?.gate, 'G9');
  assert.equal(invented.verdict, 'deny');
  assert.equal(invented.rule, 'quote-not-found');
  assert.equal(g9HumanQuote(config, accept({ human_quote: 'sim pros dois' }), () => null)?.rule, 'no-transcript');
  assert.equal(g9HumanQuote(config, accept({ human_quote: '   ' }), said)?.rule, 'quote-not-found');
  // sem human_quote o servidor recusa o agente; outras ferramentas não são G9
  assert.equal(g9HumanQuote(config, accept({}), said), null);
  assert.equal(g9HumanQuote(config, call(`${PREFIX}update_task`, { human_quote: 'x' }), said), null);
});

test('userMessages: texto das mensagens do usuário, sem o que o cliente injeta', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'g9-'));
  try {
    const file = path.join(dir, 't.jsonl');
    writeFileSync(file, [user('sim pros dois'), toolResult(), line({ type: 'user', message: { role: 'user', content: '<system-reminder>sim pros dois</system-reminder>' } })].join('\n'));
    assert.deepEqual(userMessages(file, 'claude'), ['sim pros dois']);
    assert.equal(userMessages(path.join(dir, 'nao-existe.jsonl'), 'claude'), null);
    writeFileSync(file, cxUser('aceito a decisão'));
    assert.deepEqual(userMessages(file, 'codex'), ['aceito a decisão']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('preferências: id + regra de cada item, cadernos por processo e teto de tokens (e9b4c109)', () => {
  const md = [
    '# Como o humano gosta',
    '```',
    '- [pref-001] 2026-09-26 · sessão <id> · útil 0 · atrapalhou 0',
    '  regra: …',
    '```',
    '## Itens',
    '- [pref-001] 2026-09-27 · conversa x · útil 0 · atrapalhou 0',
    '  regra: task pelo nome, com o id entre parênteses.',
    '  porquê: o humano não reconhece id.',
    '',
    '- [pref-002] 2026-09-29 · conversa y · útil 0 · atrapalhou 0',
    '  regra: pessoal mora',
    '    em Contexts/owner/.',
    '---',
    '## Linha do tempo',
    '- [pref-009] 2026-01-01 · aposentado',
    '  regra: não entra.',
  ].join('\n');
  // o exemplo do formato (no bloco de código) e a linha do tempo não entram; regra em duas linhas vem inteira
  assert.deepEqual(preferenceRules(md), ['[pref-001] task pelo nome, com o id entre parênteses.', '[pref-002] pessoal mora em Contexts/owner/.']);

  // caderno: assunto do título e itens vigentes (o exemplo e a linha do tempo não contam)
  const book = parseNotebook('wiki-ingest', md.replace('# Como o humano gosta', '# Feedback — ingest da wiki'));
  assert.deepEqual(book, { name: 'wiki-ingest', title: 'ingest da wiki', items: 2 });

  const files = { preferences: 'V/prefs.md', feedback: 'V/feedback' };
  const books = [
    { name: 'wiki-ingest', title: 'ingest da wiki', items: 13 },
    { name: 'anotacao', title: 'anotação rápida', items: 0 },
    { name: 'copywriting', title: 'copywriting e análise de criativos', items: 2 },
  ];
  const text = preferencesText(['[pref-002] curta'], books, files);
  assert.match(text, /- \[pref-002\] curta/u);
  assert.match(text, /V\/feedback\/<tipo>\.md/u);
  assert.match(text, /- copywriting: copywriting e análise de criativos \(2\)\n- wiki-ingest: ingest da wiki \(13\)/u);
  assert.doesNotMatch(text, /anotacao/u); // caderno vazio não entra

  const many = Array.from({ length: 50 }, (_, i) => `[pref-${i}] ${'regra longa '.repeat(20)}`);
  const capped = preferencesText(many, books, files, 300);
  assert.ok(estimateTokens(capped) <= 300); // o teto vale com a linha do resto incluída
  assert.match(capped, /\(\+\d+ item\(ns\) no arquivo/u);
  // sem o trecho do vault real: system.preferences e os cadernos saíram do vault em 05/12
});
