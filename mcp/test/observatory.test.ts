// Leituras do Observatório: contas puras e as quatro leituras contra o banco real,
// num projeto de teste criado dentro de uma transação que termina em ROLLBACK (helpers/tx.ts).
import './helpers/env.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { closePool } from '../src/db.ts';
import type { Q } from '../src/harness/domain.ts';
import { CoreError } from '../src/harness/errors.ts';
import {
  cacheHitRate,
  dayLabel,
  insideInfinitum,
  modelsByCalls,
  observatoryGates,
  observatoryOverview,
  observatorySession,
  observatorySessions,
  seriesDays,
} from '../src/harness/observatory.ts';
import { getPolicy } from '../src/harness/policy.ts';
import { createProject } from '../src/harness/projects.ts';
import { withRollback } from './helpers/tx.ts';

test.after(() => closePool());

const model = (calls: number, input: number, output: number, cache_read: number, cache_write_1h: number, cache_write_5m = 0) => ({
  calls,
  input,
  output,
  cache_read,
  cache_write_1h,
  cache_write_5m,
});

test('observatory: contas puras', () => {
  assert.equal(insideInfinitum('systems/infinitum-core/mcp/src/x.ts'), true);
  assert.equal(insideInfinitum('AGENTS.md'), true);
  assert.equal(insideInfinitum('C:\\Users\\dev\\.codex\\memories\\MEMORY.md'), false);
  assert.equal(insideInfinitum('/Users/dev/.claude/x.md'), false);
  assert.equal(insideInfinitum('~/notas.md'), false);
  assert.equal(insideInfinitum('\\\\wsl$\\Ubuntu\\x'), false);
  assert.equal(insideInfinitum('systems/../../fora.md'), false);
  assert.equal(insideInfinitum(''), false);

  assert.equal(dayLabel('2026-10-06'), '06/10');
  assert.deepEqual(
    seriesDays(['2026-10-05', '2026-10-06'], new Map([['2026-10-06', { a: 2 }]]), ['a', 'b']),
    [
      { date: '2026-10-05', label: '05/10', values: { a: 0, b: 0 } },
      { date: '2026-10-06', label: '06/10', values: { a: 2, b: 0 } },
    ]
  );

  assert.equal(cacheHitRate([]), null);
  assert.equal(cacheHitRate([model(1, 10, 99, 80, 5, 5)]), 0.8);
  const usage = { calls: 3, models: { b: model(1, 0, 0, 0, 0), a: model(1, 0, 0, 0, 0), c: model(2, 0, 0, 0, 0) }, max_context: 1, last_context: 1 };
  assert.deepEqual(modelsByCalls(usage), ['c', 'a', 'b']);
  assert.deepEqual(modelsByCalls(null), []);
});

const SLUG = 'teste-observatorio';

interface Seed {
  single: string;
  multi: string;
  bare: string;
}

// Três sessões de hoje no projeto de teste: uma de um modelo só acima do limite, uma de dois modelos
// com arquivo fora do Infinitum, uma sem usage nem facts (record_session); e dois disparos de gate.
async function seed(q: Q, limit: number): Promise<Seed> {
  const project = (await q<{ id: string }>(`SELECT id FROM project WHERE slug = $1`, [SLUG])).rows[0];
  assert.ok(project);
  const actor = (await q<{ id: string }>(`SELECT id FROM actor LIMIT 1`)).rows[0];
  assert.ok(actor);
  const insert = async (client: string, cost: string | null, usage: object, facts: object, questions: string[]): Promise<string> => {
    const res = await q<{ id: string }>(
      `INSERT INTO session (account_id, project_id, actor_id, client, conversation_id, cost_usd, usage, facts, open_questions, checkpoint_at)
       VALUES (current_account(), $1, $2, $3, gen_random_uuid()::text, $4, $5, $6, $7, now()) RETURNING id`,
      [project.id, actor.id, client, cost, JSON.stringify(usage), JSON.stringify(facts), questions]
    );
    const row = res.rows[0];
    assert.ok(row);
    return row.id;
  };
  const facts = (files: string[], gates: Record<string, number>) => ({
    files,
    files_total: files.length,
    tasks: [],
    commits: [{ sha: 'abc1234', branch: 'main', dir: 'systems/infinitum-core' }],
    gates,
    core_writes: {},
    tool_errors: {},
    compactions: 0,
  });
  const single = await insert(
    'claude-code',
    '1.2345',
    { calls: 10, models: { 'modelo-a': model(10, 100, 50, 800, 100) }, max_context: limit + 1, last_context: 1000 },
    facts(['systems/infinitum-core/x.ts'], { 'G5:ask': 2 }),
    ['pergunta que não pode vazar']
  );
  const multi = await insert(
    'codex',
    '0.5000',
    { calls: 4, models: { 'modelo-a': model(1, 10, 10, 0, 0), 'modelo-b': model(3, 30, 30, 60, 0) }, max_context: 1000, last_context: 500 },
    facts(['AGENTS.md', 'C:\\Users\\fora\\segredo.md'], {}),
    []
  );
  const bare = await insert('codex', null, {}, {}, []);
  for (const [gate, verdict, sid] of [
    ['G5', 'ask', single],
    ['G1', 'block', multi],
  ] as const) {
    await q(
      `INSERT INTO event (account_id, actor_id, verb, subject_kind, subject_id, payload)
       VALUES (current_account(), $1, 'gate.fired', 'session', $2, $3)`,
      [actor.id, sid, JSON.stringify({ gate, verdict, rule: 'teste', client: 'claude-code', harness_version: 'teste-hv', hash: 'x' })]
    );
  }
  return { single, multi, bare };
}

test('observatory: Visão, Sessões, sessão e Gates contra o banco (rollback)', async () => {
  await withRollback(async (ctx) => {
    await createProject({ ...ctx, conversation: { client: 'test', conversationId: 'teste-observatorio', startedAt: new Date() } }, { slug: SLUG, name: 'Observatório', one_line: 'Projeto de teste do Observatório' });
    const limit = await getPolicy(ctx.q, 'CONTEXT_SOFT_LIMIT', null);
    const ids = await seed(ctx.q, limit);

    const ov = await observatoryOverview(ctx.q, { days: 3, project_slug: SLUG });
    assert.equal(ov.window.days, 3);
    assert.equal(ov.daily.cost.length, 3);
    assert.equal(ov.context_soft_limit, limit);
    assert.deepEqual(ov.period, { sessions: 3, sessions_with_cost: 2, cost_usd: 1.7345, tokens: 1050 + 20 + 120, calls: 14, cost_coverage: { complete: 0, partial: 0, unknown: 3 } });
    assert.deepEqual(ov.today, ov.period);
    assert.deepEqual(ov.clients, ['claude-code', 'codex']);
    assert.deepEqual(ov.daily.cost.at(-1)?.values, { 'claude-code': 1.2345, codex: 0.5 });
    assert.deepEqual(ov.daily.cost[0]?.values, { 'claude-code': 0, codex: 0 });
    assert.deepEqual(ov.daily.sessions.at(-1)?.values, { 'claude-code': 1, codex: 2 });
    assert.deepEqual(
      ov.by_model.map((m) => [m.model, m.sessions, m.calls, m.tokens, m.cost_usd]),
      [
        ['modelo-a', 2, 11, 1070, 1.2345],
        ['modelo-b', 1, 3, 120, 0],
      ]
    );
    assert.equal(ov.cost_usd_multi_model, 0.5);
    assert.deepEqual(ov.by_project, [{ project_slug: SLUG, sessions: 3, cost_usd: 1.7345, tokens: 1190 }]);
    assert.equal(ov.context.sessions_with_usage, 2);
    assert.equal(ov.context.sessions_over_limit, 1);
    assert.equal(ov.context.pct_sessions_over_limit, 0.5);
    assert.equal(ov.context.cache_hit_rate, 860 / (140 + 860 + 100));
    assert.deepEqual(ov.context.not_recorded, ['contexto no início', 'chamadas acima do limite']);

    const list = await observatorySessions(ctx.q, { days: 1, project_slug: SLUG, limit: 10 });
    assert.deepEqual(list.context_scale, { mark: limit, max: limit + 1 });
    assert.equal(list.rows.length, 3);
    const single = list.rows.find((r) => r.id === ids.single);
    assert.ok(single);
    assert.equal(single.model, 'modelo-a');
    assert.deepEqual(single.context, { value: limit + 1, mark: limit, max: limit + 1 });
    assert.deepEqual(single.gates, { 'G5:ask': 2 });
    assert.equal(single.gates_total, 2);
    assert.equal(single.open_questions, 1);
    assert.equal(JSON.stringify(list).includes('pergunta que não pode vazar'), false);
    const bare = list.rows.find((r) => r.id === ids.bare);
    assert.ok(bare);
    assert.deepEqual([bare.cost_usd, bare.tokens, bare.context, bare.gates, bare.files_total], [null, null, null, null, null]);
    const codex = await observatorySessions(ctx.q, { days: 1, project_slug: SLUG, client: 'codex', limit: 1 });
    assert.equal(codex.rows.length, 1);
    assert.equal(codex.rows[0]?.client, 'codex');

    const multi = await observatorySession(ctx.q, ids.multi);
    assert.deepEqual(multi.models, ['modelo-b', 'modelo-a']);
    assert.ok(multi.facts);
    assert.deepEqual(multi.facts.files, ['AGENTS.md']);
    assert.equal(multi.facts.files_hidden, 1);
    assert.equal(JSON.stringify(multi).includes('segredo'), false);
    assert.equal(multi.usage_by_model.length, 2);

    const gates = await observatoryGates(ctx.q, { days: 2, project_slug: SLUG, recent_limit: 1 });
    assert.equal(gates.total, 2);
    assert.deepEqual(gates.keys, ['G1:block', 'G5:ask']);
    assert.deepEqual(gates.daily.at(-1)?.values, { 'G1:block': 1, 'G5:ask': 1 });
    assert.deepEqual(gates.daily[0]?.values, { 'G1:block': 0, 'G5:ask': 0 });
    assert.deepEqual(gates.by_client, [{ client: 'claude-code', count: 2 }]);
    assert.equal(gates.by_harness_version[0]?.harness_version, 'teste-hv');
    assert.equal(gates.recent.length, 1);
    assert.equal(gates.recent[0]?.project_slug, SLUG);
    const filtered = await observatoryGates(ctx.q, { days: 2, project_slug: SLUG, harness_version: 'outra', recent_limit: 5 });
    assert.equal(filtered.total, 0);
  });
});

test('observatory: erros com código', async () => {
  await withRollback(async ({ q }) => {
    for (const days of [0, 367, 1.5]) {
      await assert.rejects(observatoryOverview(q, { days }), (e) => e instanceof CoreError && e.code === 'INVALID_FIELD');
    }
    await assert.rejects(observatoryGates(q, { days: 7, project_slug: 'nao-existe', recent_limit: 1 }), (e) => e instanceof CoreError && e.code === 'NOT_FOUND');
    await assert.rejects(observatorySession(q, '00000000-0000-0000-0000-000000000000'), (e) => e instanceof CoreError && e.code === 'NOT_FOUND');
    await q(`UPDATE session SET usage = '{"calls": "muitas"}'::jsonb WHERE id = (SELECT id FROM session ORDER BY started_at DESC LIMIT 1)`);
    await assert.rejects(observatoryOverview(q, { days: 1 }), (e) => e instanceof CoreError && e.code === 'DATA_INVALID');
  });
});
