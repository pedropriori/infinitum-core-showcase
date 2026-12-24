// infinitum-hook contra o banco real, cada teste numa transação que termina em ROLLBACK: a linha da
// conversa aberta pelo hook é a mesma que o checkpoint do MCP atualiza; o flush grava fatos, uso,
// custo e um event gate.fired sem conteúdo.
import './helpers/env.ts';
import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { closePool } from '../src/db.ts';
import { checkpoint } from '../src/harness/checkpoint.ts';
import { INFINITUM_ROOT } from '../src/hook/config.ts';
import { listSessions, readSession } from '../src/harness/reads.ts';
import { costUsd, flushToCore, openSession, projectForCwd } from '../src/hook/store.ts';
import { observatorySession } from '../src/harness/observatory.ts';
import { sessionCostFromFacts } from '../src/harness/session-cost.ts';
import { withRollback } from './helpers/tx.ts';

test.after(() => closePool());

test('hook: custo e cobertura atômicos; recálculo desconhecido limpa valor antigo; flush sem uso preserva (rollback)', () =>
  withRollback(async ({ q, actor }) => {
    const conversationId = `coverage-test-${Date.now()}`;
    const sessionId = await openSession(q, { actor, client: actor.name, conversationId, projectId: null, harnessVersion: 'coverage-test', startedAt: new Date() });
    const u = { calls: 1, input: 1000000, output: 0, cache_read: 0, cache_write_5m: 0, cache_write_1h: 0 };
    const price = { input: 2, output: 0, cache_read: 0, cache_write_5m: 0, cache_write_1h: 0 };
    const base = { sessionId, actor, client: actor.name, harnessVersion: 'coverage-test', lines: [], infinitumRoot: INFINITUM_ROOT, close: false, transcript: null };
    const usage = { models: { priced: u, newModel: u }, calls: 2, max_context: 1000000, last_context: 1000000 };
    const partial = costUsd(usage.models, { priced: price }, ['claude_subagents']);
    await flushToCore(q, { ...base, usage, cost: partial });
    let s = await readSession(q, sessionId);
    assert.equal(Number(s.cost_usd), 2);
    assert.deepEqual(sessionCostFromFacts(s.facts), partial);
    const view = await observatorySession(q, sessionId);
    assert.equal(view.cost_coverage, 'partial');
    assert.deepEqual(view.unpriced_models, ['newModel']);
    assert.deepEqual(view.missing_cost_sources, ['claude_subagents']);

    await flushToCore(q, { ...base, usage: null, cost: null });
    s = await readSession(q, sessionId);
    assert.equal(Number(s.cost_usd), 2);
    assert.deepEqual(sessionCostFromFacts(s.facts), partial);
    const unknown = costUsd(usage.models, {}, ['claude_subagents']);
    await flushToCore(q, { ...base, usage, cost: unknown });
    s = await readSession(q, sessionId);
    assert.equal(s.cost_usd, null);
    assert.deepEqual(sessionCostFromFacts(s.facts), unknown);
    assert.equal((await observatorySession(q, sessionId)).cost_coverage, 'unknown');

    const complete = costUsd(usage.models, { priced: price, newModel: price });
    await flushToCore(q, { ...base, usage, cost: complete });
    assert.equal((await observatorySession(q, sessionId)).cost_coverage, 'complete');
  }));

const CORE_DIR = path.join(INFINITUM_ROOT, 'systems', 'infinitum-core');

test('projeto pelo diretório: subpasta do repo resolve para o projeto; a raiz não é projeto', () =>
  withRollback(async ({ q }) => {
    const machine = process.env.INFINITUM_ACTOR_MACHINE ?? null;
    assert.ok(machine, 'INFINITUM_ACTOR_MACHINE no .env desta máquina');
    // O teste pode rodar em checkout isolado; o caminho de produção não é o fixture.
    await q(`UPDATE project SET paths = paths || jsonb_build_object($1::text, $2::text) WHERE slug = 'infinitum-core'`, [machine, CORE_DIR]);
    assert.equal((await projectForCwd(q, path.join(CORE_DIR, 'mcp', 'src'), machine))?.slug, 'infinitum-core');
    assert.equal(await projectForCwd(q, INFINITUM_ROOT, machine), null);
    assert.equal(await projectForCwd(q, CORE_DIR, null), null);
  }));

test('hook abre a conversa; checkpoint do MCP com o mesmo conversation_id atualiza a mesma linha; flush grava fatos, uso e gate', () =>
  withRollback(async ({ q, actor }) => {
    const conversationId = `hook-test-${Date.now()}`;
    const sessionId = await openSession(q, { actor, client: actor.name, conversationId, projectId: null, harnessVersion: 'test123', startedAt: new Date() });
    const again = await openSession(q, { actor, client: actor.name, conversationId, projectId: null, harnessVersion: 'test456', startedAt: new Date() });
    assert.equal(again, sessionId);

    const cp = await checkpoint(
      { q, actor, conversation: { client: actor.name, conversationId, startedAt: new Date() } },
      { project_slug: 'infinitum-core', outcome: 'partial' }
    );
    assert.equal(cp.session_id, sessionId);
    assert.equal(cp.created, false);

    const at = new Date().toISOString();
    const taskId = '00000000-0000-4000-8000-00000000abcd';
    await flushToCore(q, {
      sessionId,
      actor,
      client: actor.name,
      harnessVersion: 'test456',
      lines: [
        { type: 'task', task_id: taskId, at },
        { type: 'gate', gate: 'G5', verdict: 'ask', rule: 'git-reset-hard', hash: 'abc', at },
      ],
      infinitumRoot: INFINITUM_ROOT,
      usage: { models: {}, max_context: 1234, last_context: 1000, calls: 3 },
      cost: { cost_usd: 0.5, coverage: 'complete', unpriced_models: [], missing_sources: [] },
      close: true,
      transcript: null,
    });

    const row = (
      await q<{ harness_version: string; outcome: string; facts: { tasks: string[]; gates: Record<string, number> }; usage: { max_context: number }; cost_usd: string; ended_at: Date | null; tasks_touched: string[] }>(
        `SELECT harness_version, outcome, facts, usage, cost_usd, ended_at, tasks_touched FROM session WHERE id = $1`,
        [sessionId]
      )
    ).rows[0];
    assert.ok(row);
    assert.equal(row.harness_version, 'test456');
    assert.equal(row.outcome, 'partial');
    assert.deepEqual(row.facts.tasks, [taskId]);
    assert.deepEqual(row.facts.gates, { 'G5:ask': 1 });
    assert.equal(row.usage.max_context, 1234);
    assert.equal(Number(row.cost_usd), 0.5);
    assert.ok(row.ended_at);
    assert.ok(row.tasks_touched.includes(taskId));

    const ev = (
      await q<{ payload: Record<string, string> }>(`SELECT payload FROM event WHERE verb = 'gate.fired' AND subject_id = $1`, [sessionId])
    ).rows;
    assert.equal(ev.length, 1);
    assert.deepEqual(Object.keys(ev[0]?.payload ?? {}).sort(), ['client', 'gate', 'harness_version', 'hash', 'rule', 'verdict']);
  }));

test('flush: id curto de task (spool e transcript) vira o UUID; prefixo sem task fica de fora', () =>
  withRollback(async ({ q, actor }) => {
    const conversationId = `hook-short-${Date.now()}`;
    const sessionId = await openSession(q, { actor, client: actor.name, conversationId, projectId: null, harnessVersion: 'test', startedAt: new Date() });
    const task = (await q<{ id: string }>(`SELECT id FROM task ORDER BY created_at LIMIT 1`)).rows[0];
    assert.ok(task);
    const at = new Date().toISOString();
    const { facts } = await flushToCore(q, {
      sessionId, actor, client: actor.name, harnessVersion: 'test', infinitumRoot: INFINITUM_ROOT, usage: null, cost: null, close: false,
      lines: [{ type: 'task', task_id: task.id.slice(0, 8), at }, { type: 'task', task_id: 'fffffff0', at }],
      transcript: { coreWrites: {}, taskIds: [task.id.slice(0, 13)] },
    });
    assert.deepEqual(facts.tasks, [task.id]);
    const row = (await q<{ tasks_touched: string[] }>(`SELECT tasks_touched FROM session WHERE id = $1`, [sessionId])).rows[0];
    assert.deepEqual(row?.tasks_touched, [task.id]);
  }));

// Fechamento separado do checkpoint: checkpoint com a conversa aberta não a encerra;
// só o close do hook grava ended_at; retomar reabre; sem hook o estado é desconhecido, não inventado.
test('sessão: checkpoint não encerra, close do hook encerra, retomar reabre; sem hook e legado ficam desconhecidas', () =>
  withRollback(async ({ q, actor }) => {
    const ctx = (conversationId: string) => ({ q, actor, conversation: { client: actor.name, conversationId, startedAt: new Date() } });
    const flushClose = (sessionId: string) =>
      flushToCore(q, { sessionId, actor, client: actor.name, harnessVersion: 'test', lines: [], infinitumRoot: INFINITUM_ROOT, usage: null, cost: null, close: true, transcript: null });

    const withHook = `hook-state-${Date.now()}`;
    const sessionId = await openSession(q, { actor, client: actor.name, conversationId: withHook, projectId: null, harnessVersion: 'test', startedAt: new Date() });
    const cp = await checkpoint(ctx(withHook), { project_slug: 'infinitum-core', outcome: 'partial' });
    assert.equal(cp.session_id, sessionId);
    let s = await readSession(q, sessionId);
    assert.equal(s.ended_at, null);
    assert.equal(s.state, 'aberta');
    const listed = await listSessions(q, { project_slug: 'infinitum-core', limit: 50 });
    assert.equal(listed.find((l) => l.id === sessionId)?.state, 'aberta', 'conversa aberta com checkpoint aparece na lista');

    await flushClose(sessionId);
    s = await readSession(q, sessionId);
    assert.ok(s.ended_at);
    assert.equal(s.state, 'encerrada');

    await openSession(q, { actor, client: actor.name, conversationId: withHook, projectId: null, harnessVersion: 'test', startedAt: new Date() });
    assert.equal((await readSession(q, sessionId)).state, 'aberta', 'resume reabre a conversa');

    const noHook = await checkpoint(ctx(`mcp-only-${Date.now()}`), { project_slug: 'infinitum-core', outcome: 'done' });
    s = await readSession(q, noHook.session_id);
    assert.equal(s.ended_at, null);
    assert.equal(s.state, 'desconhecida');

    // Linha gravada pelo checkpoint antigo: ended_at = checkpoint_at (mesmo now()) não prova fim.
    await q(`UPDATE session SET harness_version = 'old', ended_at = checkpoint_at WHERE id = $1`, [noHook.session_id]);
    assert.equal((await readSession(q, noHook.session_id)).state, 'desconhecida');

    // Conversa aberta antes da troca de código: o checkpoint novo apaga o fim falso e ela fica aberta.
    await q(`UPDATE session SET ended_at = checkpoint_at WHERE id = $1`, [sessionId]);
    await checkpoint(ctx(withHook), { project_slug: 'infinitum-core', outcome: 'partial' });
    s = await readSession(q, sessionId);
    assert.equal(s.ended_at, null);
    assert.equal(s.state, 'aberta');

    // Processo MCP antigo ainda vivo regrava o fim falso; o flush de fim de turno do hook o apaga.
    await q(`UPDATE session SET ended_at = checkpoint_at WHERE id = $1`, [sessionId]);
    await flushToCore(q, { sessionId, actor, client: actor.name, harnessVersion: 'test', lines: [], infinitumRoot: INFINITUM_ROOT, usage: null, cost: null, close: false, transcript: null });
    s = await readSession(q, sessionId);
    assert.equal(s.ended_at, null);
    assert.equal(s.state, 'aberta');

    // Fim de turno não desfaz um fim real (gravado pelo close).
    await flushClose(sessionId);
    const closed = (await readSession(q, sessionId)).ended_at;
    await flushToCore(q, { sessionId, actor, client: actor.name, harnessVersion: 'test', lines: [], infinitumRoot: INFINITUM_ROOT, usage: null, cost: null, close: false, transcript: null });
    s = await readSession(q, sessionId);
    assert.deepEqual(s.ended_at, closed);
    assert.equal(s.state, 'encerrada');
  }));

// Sinal de vida para a reserva de task (migration 008): abrir a conversa e cada
// flush gravam last_seen_at no UPDATE que já fazem; é por ele que outra conversa sabe se a dona está ativa.
test('hook: abrir a conversa e cada flush gravam last_seen_at', () =>
  withRollback(async ({ q, actor }) => {
    const lastSeen = async (id: string): Promise<Date | null> =>
      (await q<{ last_seen_at: Date | null }>(`SELECT last_seen_at FROM session WHERE id = $1`, [id])).rows[0]?.last_seen_at ?? null;
    const sessionId = await openSession(q, { actor, client: actor.name, conversationId: `hook-seen-${Date.now()}`, projectId: null, harnessVersion: 'test', startedAt: new Date() });
    const opened = await lastSeen(sessionId);
    assert.ok(opened);
    await q(`UPDATE session SET last_seen_at = now() - interval '2 hours' WHERE id = $1`, [sessionId]);
    await flushToCore(q, { sessionId, actor, client: actor.name, harnessVersion: 'test', lines: [], infinitumRoot: INFINITUM_ROOT, usage: null, cost: null, close: false, transcript: null });
    const flushed = await lastSeen(sessionId);
    assert.ok(flushed && flushed.getTime() >= opened.getTime(), 'flush de fim de turno renova last_seen_at');
  }));
