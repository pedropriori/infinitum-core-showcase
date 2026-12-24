// Escritas da harness contra o banco real, cada teste numa transação que termina em ROLLBACK
// (helpers/tx.ts): checkpoint com upsert e perguntas adiadas, DoR/DoD de task, leituras.
import './helpers/env.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { closePool, getPool } from '../src/db.ts';
import { buildBrief } from '../src/harness/brief.ts';
import { acceptDecision, proposeDecision, rejectDecision } from '../src/harness/decisions.ts';
import { needHuman } from '../src/harness/human.ts';
import { restoreCapture, triageCapture } from '../src/harness/captures.ts';
import { checkpoint, compactCheckpoint, recordSessionCompat } from '../src/harness/checkpoint.ts';
import type { Actor, ConversationCtx, Ctx, Q, TaskDraft } from '../src/harness/domain.ts';
import { CoreError, HarnessError } from '../src/harness/errors.ts';
import { resolveId, resolveInputIds, shortenIds } from '../src/harness/ids.ts';
import { getPolicy } from '../src/harness/policy.ts';
import { createProject, moveTask, updateProject } from '../src/harness/projects.ts';
import { claimTask, conversationLabel, releaseTask } from '../src/harness/owner.ts';
import { listDecisions, listSessions, readDecision, readSession, readTask, readTasks, type TaskView } from '../src/harness/reads.ts';
import { createStory, listStories, readStory, updateStory } from '../src/harness/stories.ts';
import { compactTaskUpdate, createTask, listTasks, taskListLines, updateTask } from '../src/harness/tasks.ts';
import { withRollback } from './helpers/tx.ts';
import { checkpoint as toolCheckpoint, recordSession as toolRecordSession } from '../src/tools.ts';
import { serverState } from '../src/serverState.ts';

const PROJECT = 'infinitum-core';
const PROPOSAL_BODY =
  '## Contexto\n\nteste\n\n## Resumo para o humano\n\nO que é, por que importa, sim e não; recomendo sim.\n\n' +
  '## Rastreio\n\n| item | task / estado |\n|---|---|\n| `manter` | pendente |\n';
test.after(() => closePool());

function ctxWith(base: Ctx, conversationId: string): ConversationCtx {
  return { ...base, conversation: { client: 'test', conversationId, startedAt: new Date() } };
}

async function countTasks(q: Q, where: string, params: unknown[]): Promise<number> {
  return Number((await q<{ count: string }>(`SELECT count(*) FROM task WHERE ${where}`, params)).rows[0]?.count);
}

interface LinksRow {
  links: { sessions?: string[] };
}

test('decisões: corpo e autores; lista limitada sem corpo, escopo projeto + ecossistema e RLS', () =>
  withRollback(async (base) => {
    const ctx = ctxWith(base, 'conv-read-decisions');
    const slug = 'teste-leitura-decisoes';
    const otherSlug = 'teste-outras-decisoes';
    await createProject(ctx, { slug, name: 'Leitura', one_line: 'Teste das leituras de decisões' });
    await createProject(ctx, { slug: otherSlug, name: 'Outro', one_line: 'Teste do escopo de decisões' });
    const own = await proposeDecision(base, { project_slug: slug, title: 'Decisão do projeto de teste', body: PROPOSAL_BODY });
    const eco = await proposeDecision(base, { title: 'Decisão de ecossistema de teste', body: PROPOSAL_BODY });
    const other = await proposeDecision(base, { project_slug: otherSlug, title: 'Decisão de outro projeto', body: PROPOSAL_BODY });
    const proposed = await readDecision(base.q, own.id);
    assert.equal(proposed.body, PROPOSAL_BODY);
    assert.equal(proposed.project_slug, slug);
    assert.equal(proposed.decided_by, null);
    assert.equal(proposed.decided_at, null);
    assert.equal(proposed.supersedes, null);
    assert.equal(proposed.proposed_by, base.actor.machine ? `${base.actor.name}@${base.actor.machine}` : base.actor.name);
    assert.ok(proposed.created_at instanceof Date);

    const scoped = await listDecisions(base.q, { project_slug: slug, status: 'proposed', limit: 200 });
    assert.ok(scoped.items.some((d) => d.id === own.id));
    assert.ok(scoped.items.some((d) => d.id === eco.id));
    assert.ok(!scoped.items.some((d) => d.id === other.id));
    assert.ok(scoped.items.every((d) => d.project_slug === null || d.project_slug === slug));
    assert.ok(scoped.items.every((d) => d.status === 'proposed' && !('body' in d)));
    const global = await listDecisions(base.q, { limit: 200 });
    assert.ok(global.items.every((d) => d.project_slug === null));
    assert.ok(global.items.some((d) => d.id === eco.id));
    const cut = await listDecisions(base.q, { project_slug: slug, status: 'proposed', limit: 1 });
    assert.equal(cut.shown, 1);
    assert.equal(cut.total, scoped.total);
    assert.ok(cut.total > cut.shown);
    const paged = await listDecisions(base.q, { project_slug: slug, status: 'proposed', limit: 200, offset: 1 });
    assert.equal(paged.total, scoped.total);
    assert.deepEqual(paged.items, scoped.items.slice(1));
    const beyond = await listDecisions(base.q, { project_slug: slug, status: 'proposed', limit: 1, offset: scoped.total });
    assert.deepEqual(beyond, { total: scoped.total, shown: 0, items: [] });
    const across = await listDecisions(base.q, { all_projects: true, limit: 200 });
    assert.ok(across.items.some((d) => d.id === other.id));
    await assert.rejects(listDecisions(base.q, { all_projects: true, project_slug: slug, limit: 1 }),
      (e: unknown) => e instanceof CoreError && e.code === 'INVALID_FIELD');

    await acceptDecision(ctx, {
      decision_id: own.id,
      resolutions: [{ item: 'manter', disposition: 'no_action', reason: 'verificação de leitura com rollback' }],
      human_quote: 'sim',
    });
    const decided = await readDecision(base.q, own.id);
    assert.equal(decided.status, 'decided');
    assert.ok(decided.decided_by);
    assert.ok(decided.decided_at instanceof Date);
    assert.match(decided.body, /## Rastreio/);
    const filtered = await listDecisions(base.q, { project_slug: slug, status: 'decided', limit: 200 });
    assert.ok(filtered.items.some((d) => d.id === own.id));
    assert.ok(filtered.items.every((d) => d.status === 'decided'));
    await assert.rejects(readDecision(base.q, '00000000-0000-4000-8000-000000000000'),
      (e: unknown) => e instanceof CoreError && e.code === 'NOT_FOUND' && Boolean(e.hint?.includes('list_decisions')));
    await assert.rejects(listDecisions(base.q, { project_slug: 'projeto-inexistente-leitura', limit: 50 }),
      (e: unknown) => e instanceof CoreError && e.code === 'NOT_FOUND');

    const account = (await base.q<{ id: string }>('SELECT current_account() AS id')).rows[0];
    assert.ok(account);
    await base.q("SELECT set_config('app.current_account_id', $1, true)", ['00000000-0000-4000-8000-000000000000']);
    try {
      assert.deepEqual(await listDecisions(base.q, { limit: 50 }), { total: 0, shown: 0, items: [] });
      assert.deepEqual(await listDecisions(base.q, { all_projects: true, limit: 50 }), { total: 0, shown: 0, items: [] });
      await assert.rejects(readDecision(base.q, own.id), (e: unknown) => e instanceof CoreError && e.code === 'NOT_FOUND');
    } finally {
      await base.q("SELECT set_config('app.current_account_id', $1, true)", [account.id]);
    }
  }));

test('checkpoint: todas as perguntas ficam na sessão e nenhuma vira task; adiada com gatilho vira, sem duplicar', () =>
  withRollback(async (base) => {
    const { q } = base;
    const { open_questions_max } = await getPolicy(q, 'CHECKPOINT_LIMITS', null);
    const questions = Array.from({ length: open_questions_max + 3 }, (_, i) => `Pergunta de teste ${i + 1}: aprovar a opção ${i}?`);
    const deferred = [{ question: 'Pergunta adiada de teste: refazer as fontes?', trigger: 'depois do piloto de ingest' }];
    const ctx = ctxWith(base, 'test-conv-questions');

    const first = await checkpoint(ctx, { project_slug: PROJECT, outcome: 'partial', open_questions: questions, deferred_questions: deferred });
    assert.equal(first.created, true);
    assert.deepEqual(first.open_questions, questions, 'sem teto de gravação');
    assert.equal(await countTasks(q, `title LIKE 'Pergunta de teste%'`, []), 0, 'open_question nunca vira task');
    assert.equal(first.deferred_questions_as_tasks.length, 1);
    const made = first.deferred_questions_as_tasks[0];
    assert.ok(made);
    assert.equal(made.reused, false);

    const row = await q<LinksRow & { kind: string; assignee: string; status: string; body: string; next_action: string }>(
      `SELECT kind, assignee, status, body, next_action, links FROM task WHERE id = $1`,
      [made.task_id]
    );
    const task = row.rows[0];
    assert.ok(task);
    assert.equal(task.kind, 'decision');
    assert.equal(task.assignee, 'human');
    assert.match(task.next_action, /^Quando depois do piloto de ingest:/);
    assert.match(task.body, /Gatilho: depois do piloto de ingest/);
    assert.deepEqual(task.links.sessions, [first.session_id]);

    const second = await checkpoint(ctx, { project_slug: PROJECT, outcome: 'partial', open_questions: questions, deferred_questions: deferred });
    assert.equal(second.session_id, first.session_id, 'mesma conversa → mesma linha');
    assert.ok(second.deferred_questions_as_tasks.every((t) => t.reused));
    assert.equal(await countTasks(q, `title LIKE 'Pergunta adiada de teste%'`, []), 1, 'repetir não cria task nova');

    const brief = await buildBrief(q, PROJECT);
    assert.ok(brief.text.includes(`pergunta(s) em read_session('${first.session_id.slice(0, 8)}')`), 'brief aponta as perguntas que não mostra');

    const session = await readSession(q, first.session_id);
    assert.equal(session.open_questions.length, questions.length);
    assert.ok(session.tasks_touched.includes(made.task_id));
  }));

test('checkpoint: adiada sem gatilho é recusada', () =>
  withRollback(async (base) => {
    await assert.rejects(
      checkpoint(ctxWith(base, 'test-conv-deferred'), { project_slug: PROJECT, outcome: 'done', deferred_questions: [{ question: 'x?', trigger: '' }] }),
      /trigger vazio/
    );
  }));

test('checkpoint: forma inválida é recusada antes de gravar qualquer coisa', () =>
  withRollback(async (base) => {
    const ctx = ctxWith(base, 'test-conv-invalid');
    await assert.rejects(
      checkpoint(ctx, { project_slug: PROJECT, outcome: 'done', open_questions: [''], notes_ref: 'solto.md' }),
      (e: unknown) => e instanceof HarnessError && e.problems.length === 2 && /playbook\/checkpoint/.test(e.message)
    );
    await assert.rejects(
      checkpoint(ctx, { project_slug: PROJECT, outcome: 'done', next_steps: [{ kind: 'build', title: 'Sem why', why: '', next_action: 'x' }] }),
      /next_steps\[0\]: why vazio/
    );
    const rows = await base.q<{ count: string }>(`SELECT count(*) FROM session WHERE conversation_id = 'test-conv-invalid'`);
    assert.equal(Number(rows.rows[0]?.count), 0);
  }));

test('checkpoint: next_steps viram tasks (sem duplicar) e o brief mostra o checkpoint', () =>
  withRollback(async (base) => {
    const { q } = base;
    const ctx = ctxWith(base, 'test-conv-next');
    const step: TaskDraft = {
      kind: 'build',
      title: 'Teste: próximo passo vira task',
      why: 'regra §4.3 item 2',
      done_when: 'task existe',
      next_action: 'Rodar o teste em mcp/test',
    };
    const first = await checkpoint(ctx, {
      project_slug: PROJECT,
      outcome: 'partial',
      open_questions: ['Q1?'],
      notes_ref: 'git:x.md',
      next_steps: [step],
    });
    const firstTask = first.next_steps_as_tasks[0];
    assert.ok(firstTask);
    assert.equal(firstTask.reused, false);
    const again = await checkpoint(ctx, { project_slug: PROJECT, outcome: 'partial', next_steps: [step] });
    assert.equal(again.next_steps_as_tasks[0]?.task_id, firstTask.task_id);
    assert.deepEqual(again.open_questions, ['Q1?'], 'checkpoint sem open_questions preserva as anteriores');

    const task = await readTask(q, firstTask.task_id);
    assert.equal(task.next_action, step.next_action);
    assert.ok(task.sessions.some((s) => s.id === first.session_id));

    const brief = await buildBrief(q, PROJECT);
    assert.match(brief.text, new RegExp(`última conversa: .* · partial · desconhecida · ${first.session_id.slice(0, 8)}$`, 'm'));
    assert.match(brief.text, /pergunta 1: Q1\?/);
    assert.match(brief.text, /notas: git:x\.md/);
    assert.ok(brief.tokens <= brief.max_tokens);

    const listed = await listSessions(q, { project_slug: PROJECT, limit: 1 });
    assert.equal(listed[0]?.id, first.session_id);
  }));

test('record_session (alias v1) grava na mesma linha da conversa do checkpoint', () =>
  withRollback(async (base) => {
    const ctx = ctxWith(base, 'test-conv-alias');
    const cp = await checkpoint(ctx, { project_slug: PROJECT, outcome: 'done', open_questions: ['A?'] });
    const rec = await recordSessionCompat(ctx, { project_slug: PROJECT, summary: 's', left_off: 'l' });
    assert.equal(rec.id, cp.session_id);
    const s = await readSession(base.q, cp.session_id);
    assert.equal(s.outcome, 'done');
    assert.deepEqual(s.open_questions, ['A?']);
    assert.equal(s.summary, 's');
  }));

test('record_session público: ID explícito, conversas intercaladas e compatibilidade v1', (t) =>
  withRollback(async (base) => {
    // Exercita tools.ts com o banco real, mas transforma suas transações em savepoints
    // da transação externa. O rollback do helper desfaz todas as linhas e eventos.
    const q: Q = async (sql, params) => {
      if (sql === 'BEGIN') return base.q('SAVEPOINT alias_write');
      if (sql === 'COMMIT') return base.q('RELEASE SAVEPOINT alias_write');
      if (sql === 'ROLLBACK') {
        await base.q('ROLLBACK TO SAVEPOINT alias_write');
        return base.q('RELEASE SAVEPOINT alias_write');
      }
      return base.q(sql, params);
    };
    t.mock.method(getPool(), 'connect', () => Promise.resolve({ query: q, release: () => undefined }));

    const conversationA = 'test-alias-public-a';
    const conversationB = 'test-alias-public-b';
    const cpA = await toolCheckpoint({ conversation_id: conversationA, project_slug: PROJECT, outcome: 'partial', open_questions: ['A?'], notes_ref: 'git:alias-test.md' }, true);
    assert.ok('session_id' in cpA);
    const telemetry = { facts: { files: ['example.ts'] }, usage: { calls: 2 }, cost: '0.1234' };
    await base.q(`UPDATE session SET facts = $2::jsonb, usage = $3::jsonb, cost_usd = $4,
                  harness_version = 'alias-test', ended_at = checkpoint_at + interval '1 second' WHERE id = $1`,
      [cpA.session_id, JSON.stringify(telemetry.facts), JSON.stringify(telemetry.usage), telemetry.cost]);
    const before = await readSession(base.q, cpA.session_id);

    // B é a última escrita: o resumo de A não pode ser atribuído a B por recência.
    const recB = await toolRecordSession({ conversation_id: conversationB, project_slug: PROJECT, summary: 'B', left_off: 'retomar B' });
    const recA = await toolRecordSession({ conversation_id: conversationA, project_slug: PROJECT, summary: 'A', left_off: 'retomar A' });
    assert.equal(recA.id, cpA.session_id);
    assert.notEqual(recA.id, recB.id);
    const after = await readSession(base.q, recA.id);
    assert.equal(after.summary, 'A');
    assert.equal(after.left_off, 'retomar A');
    for (const field of ['outcome', 'open_questions', 'notes_ref', 'facts', 'usage', 'cost_usd', 'harness_version', 'ended_at'] as const) {
      assert.deepEqual(after[field], before[field], `${field} preservado`);
    }

    const cpB = await toolCheckpoint({ conversation_id: conversationB, project_slug: PROJECT, outcome: 'done' }, true);
    assert.ok('session_id' in cpB);
    assert.equal(cpB.session_id, recB.id, 'record_session antes de checkpoint também converge');
    assert.equal((await readSession(base.q, recB.id)).summary, 'B');
    assert.equal((await toolRecordSession({ conversation_id: conversationA, summary: 'A2', left_off: 'retomar A2' })).id, recA.id);

    // Omitir o ID preserva a identidade legada; nunca adivinha A ou B.
    const legacy = await toolRecordSession({ summary: 'legado', left_off: 'retomar legado' });
    const legacyCp = await toolCheckpoint({ outcome: 'partial' }, true);
    assert.ok('session_id' in legacyCp);
    assert.equal(legacy.id, legacyCp.session_id);
    assert.equal((await readSession(base.q, legacy.id)).conversation_id, serverState.conversationId);
    assert.notEqual(legacy.id, recA.id);
    assert.notEqual(legacy.id, recB.id);
    assert.match(legacy.note, /conversation_id.*brief/);
    const count = await base.q<{ count: string }>(`SELECT count(*) FROM session WHERE client = $1 AND conversation_id = ANY($2::text[])`,
      [base.actor.name, [conversationA, conversationB, serverState.conversationId]]);
    assert.equal(Number(count.rows[0]?.count), 3, 'uma linha por identidade');
  }));

test('create_task v2: DoR recusa e aceita; update_task→done exige outcome com evidência', () =>
  withRollback(async (base) => {
    await assert.rejects(
      createTask(base, { project_slug: PROJECT, kind: 'fix', title: 'Consertar algo', why: 'quebrou', next_action: 'olhar o log' }),
      /done_when é obrigatório/
    );
    const task = await createTask(base, {
      project_slug: PROJECT,
      kind: 'fix',
      title: 'Teste: consertar algo',
      why: 'quebrou',
      done_when: 'teste verde',
      next_action: 'olhar o log',
      assignee: 'human',
      estimate: 'S',
      links: { docs: ['git:HARNESS-SPEC-v0.2.md'] },
    });
    assert.equal(task.assignee, 'human');

    // A recusa vem do trigger da migration 006 e aborta a transação: isolada num savepoint.
    await base.q('SAVEPOINT transition');
    await assert.rejects(
      updateTask(base, { task_id: task.id, status: 'in_progress' }),
      (e: unknown) => e instanceof CoreError && e.code === 'INVALID_TRANSITION' && e.hint !== null && /claim_task/.test(e.hint)
    );
    await base.q('ROLLBACK TO SAVEPOINT transition');
    await base.q(`UPDATE task SET status = 'claimed', claimed_at = now() WHERE id = $1`, [task.id]);
    await base.q(`UPDATE task SET status = 'in_progress' WHERE id = $1`, [task.id]);
    await assert.rejects(updateTask(base, { task_id: task.id, status: 'done' }), /outcome vazio/);
    await assert.rejects(updateTask(base, { task_id: task.id, status: 'done', outcome: 'feito' }), /sem ponteiro/);
    await assert.rejects(updateTask(base, { task_id: task.id, next_action: 'z'.repeat(201) }), /next_action tem 201/);

    const moved = await updateTask(base, { task_id: task.id, next_action: 'Commitar', assignee: 'agent' });
    assert.equal(moved.assignee, 'agent');
    const done = await updateTask(base, { task_id: task.id, status: 'done', outcome: 'consertado em mcp/src/x.ts (commit abc1234)' });
    assert.equal(done.status, 'done');

    const full = await readTask(base.q, task.id);
    assert.equal(full.kind, 'fix');
    assert.deepEqual(full.links, { docs: ['git:HARNESS-SPEC-v0.2.md'] });
  }));

test('list_tasks: sem corpo, com teto e total', () =>
  withRollback(async ({ q }) => {
    const all = await listTasks(q, { project_slug: PROJECT, limit: 200 });
    assert.ok(all.total > 1, 'infinitum-core deveria ter mais de uma task');
    const one = await listTasks(q, { project_slug: PROJECT, limit: 1 });
    assert.equal(one.shown, 1);
    assert.equal(one.total, all.total);
    assert.match(one.note ?? '', /mostrando 1 de/);
    assert.ok(!('body' in (one.items[0] ?? {})), 'lista não traz o corpo');
  }));

test('list_tasks: active é o padrão, closed e lista de status; linhas compactas com raia e dono', () =>
  withRollback(async (base) => {
    const open = await ownerTask(base, 'Teste: lista compacta aberta');
    const closed = await ownerTask(base, 'Teste: lista compacta cancelada');
    await updateTask(base, { task_id: closed, status: 'cancelled' });
    const active = await listTasks(base.q, { project_slug: PROJECT, limit: 200 });
    assert.ok(active.items.every((t) => ['open', 'claimed', 'in_progress', 'blocked'].includes(t.status)), 'padrão só traz abertas');
    assert.ok(active.items.some((t) => t.id === open));
    assert.equal(active.items.find((t) => t.id === open)?.lane, 'ready');
    const done = await listTasks(base.q, { project_slug: PROJECT, status: 'closed', limit: 200 });
    assert.ok(done.items.every((t) => t.status === 'done' || t.status === 'cancelled'));
    assert.ok(done.items.some((t) => t.id === closed));
    assert.equal(done.items[0]?.lane, null, 'fechada não tem raia');
    const all = await listTasks(base.q, { project_slug: PROJECT, status: 'all', limit: 1 });
    assert.equal(all.total, active.total + done.total);
    const pair = await listTasks(base.q, { project_slug: PROJECT, status: ['open', 'cancelled'], limit: 200 });
    assert.ok(pair.items.some((t) => t.id === open) && pair.items.some((t) => t.id === closed));
    const firstClosed = pair.items.findIndex((t) => t.status === 'cancelled');
    assert.ok(pair.items.slice(firstClosed).every((t) => t.status === 'cancelled'), 'abertas antes das fechadas');

    const text = taskListLines(await listTasks(base.q, { project_slug: PROJECT, status: 'open', limit: 200 }), { status: 'open', fields: ['next_action'] });
    const [head, ...lines] = text.split('\n');
    assert.match(head ?? '', /^tasks open: \d+ de \d+$/);
    const line = lines.find((l) => l.startsWith(open));
    assert.match(line ?? '', / p2 pronta build · Teste: lista compacta aberta · próxima: testar$/);
    const cut = taskListLines(await listTasks(base.q, { project_slug: PROJECT, limit: 1 }), {});
    assert.match(cut.split('\n')[0] ?? '', /^tasks active: 1 de \d+ \(filtre por status ou aumente limit\)$/);
  }));

test('read_task: compacto por padrão, body cortado em 4 mil, fields e lote de até 10', () =>
  withRollback(async (base) => {
    const long = 'b'.repeat(5000);
    const big = await ownerTask(base, 'Teste: leitura compacta grande', { body: long });
    const small = await ownerTask(base, 'Teste: leitura compacta pequena', { body: 'curto' });
    await base.q(`UPDATE task SET outcome = 'feito (commit abc1234)' WHERE id = $1`, [small]);

    const view = (await readTasks(base.q, { task_id: big })) as TaskView;
    assert.equal(view.why, 'teste da reserva');
    assert.equal(view.done_when, 'teste verde');
    assert.equal(view.body?.length, 4001, '4 mil caracteres + reticência');
    assert.equal(view.body_truncated?.chars, 5000);
    assert.ok(!('outcome' in view) && !('meta' in view) && !('created_at' in view));
    assert.ok(view.sessions.length <= 3 && view.sessions_total >= view.sessions.length);

    const whole = (await readTasks(base.q, { task_id: big, fields: ['body', 'meta'] })) as TaskView;
    assert.equal(whole.body, long);
    assert.equal(whole.body_truncated, undefined);
    assert.ok(whole.meta?.created_at instanceof Date);

    const smallView = (await readTasks(base.q, { task_id: small })) as TaskView;
    assert.equal(smallView.body, 'curto');
    assert.equal(smallView.outcome_chars, 'feito (commit abc1234)'.length, 'outcome fora do padrão, só o tamanho');
    assert.equal(((await readTasks(base.q, { task_id: small, fields: ['outcome'] })) as TaskView).outcome, 'feito (commit abc1234)');
    assert.deepEqual(await readTasks(base.q, { task_id: small, fields: ['*'] }), await readTask(base.q, small), "'*' é a task inteira");

    const batch = await readTasks(base.q, { task_ids: [small, big, small] });
    assert.ok('tasks' in batch);
    assert.deepEqual(batch.tasks.map((t) => t.id), [small, big], 'na ordem pedida, sem repetir');
    for (const input of [{}, { task_id: big, task_ids: [big] }]) {
      await assert.rejects(readTasks(base.q, input), (e: unknown) => e instanceof CoreError && e.code === 'INVALID_FIELD');
    }
    await assert.rejects(readTasks(base.q, { task_ids: Array.from({ length: 11 }, () => crypto.randomUUID()) }), /task_ids com 11/);
    await assert.rejects(readTasks(base.q, { task_ids: [big, '00000000-0000-4000-8000-000000000000'] }), (e: unknown) => e instanceof CoreError && e.code === 'NOT_FOUND');
  }));

test('claim_task devolve o essencial para começar, com body até 2 mil', () =>
  withRollback(async (base) => {
    const taskId = await ownerTask(base, 'Teste: claim com essencial', { body: 'c'.repeat(2500), write_scope: ['systems/infinitum-core/mcp/src/'] });
    const first = await claimTask(ctxWith(base, 'conv-claim-essencial'), { task_id: taskId });
    assert.ok(first.claimed);
    assert.equal(first.task.why, 'teste da reserva');
    assert.equal(first.task.done_when, 'teste verde');
    assert.deepEqual(first.task.write_scope, ['systems/infinitum-core/mcp/src/']);
    assert.equal(first.task.body?.length, 2001);
    assert.equal(first.task.body_truncated, true);
    assert.ok(!('full_body' in first), 'não manda mais ler de novo');
    const again = await claimTask(ctxWith(base, 'conv-claim-essencial'), { task_id: taskId });
    assert.ok(again.claimed && again.task.done_when === 'teste verde', 'já sua: mesmo essencial');
  }));

test('NOT_FOUND vem com código e sugestão', () =>
  withRollback(async (base) => {
    await assert.rejects(
      updateTask(base, { task_id: '00000000-0000-4000-8000-000000000000', status: 'done' }),
      (e: unknown) => e instanceof CoreError && e.code === 'NOT_FOUND' && e.hint !== null && /list_tasks/.test(e.hint)
    );
    await assert.rejects(
      listTasks(base.q, { project_slug: 'nao-existe', limit: 1 }),
      (e: unknown) => e instanceof CoreError && e.code === 'NOT_FOUND' && /whoami/.test(e.hint ?? '')
    );
  }));

test('accept_decision: agente registra a decisão do humano com a frase dele; decided_by é o humano; sem frase recusa', () =>
  withRollback(async (base) => {
    const ctx = ctxWith(base, 'conv-accept');
    const body = '## Contexto\n\nteste\n\n## Rastreio\n\n| item | task / estado |\n|---|---|\n| `manter` | pendente |\n';
    const inserted = await base.q<{ id: string }>(
      `INSERT INTO decision (account_id, title, body, proposed_by)
       VALUES (current_setting('app.current_account_id')::uuid, 'teste aceite em nome', $1, $2) RETURNING id`,
      [body, base.actor.id]
    );
    const id = inserted.rows[0]?.id;
    assert.ok(id);
    const resolutions = [{ item: 'manter', disposition: 'no_action' as const, reason: 'teste' }];

    await assert.rejects(acceptDecision(ctx, { decision_id: id, resolutions }), (e: unknown) => e instanceof HarnessError);

    const accepted = await acceptDecision(ctx, { decision_id: id, resolutions, human_quote: 'sim pros dois' });
    assert.equal(accepted.status, 'decided');
    assert.equal(accepted.on_behalf, true);
    const row = await base.q<{ kind: string; status: string }>(
      `SELECT a.kind::text AS kind, d.status::text AS status FROM decision d JOIN actor a ON a.id = d.decided_by WHERE d.id = $1`,
      [id]
    );
    assert.deepEqual(row.rows[0], { kind: 'human', status: 'decided' });
    const ev = await base.q<{ actor_id: string; quote: string; conv: string }>(
      `SELECT actor_id::text, payload->>'human_quote' AS quote, payload->>'conversation_id' AS conv
         FROM event WHERE verb = 'decision.accepted_on_behalf' AND subject_id = $1`,
      [id]
    );
    assert.deepEqual(ev.rows[0], { actor_id: base.actor.id, quote: 'sim pros dois', conv: 'conv-accept' });
    const direct = await base.q(`SELECT 1 FROM event WHERE verb = 'decision.accepted' AND subject_id = $1`, [id]);
    assert.equal(direct.rows.length, 0);
  }));

test('accept_decision: aceite direto do humano grava decision.accepted com ele como actor, client e conversation_id; o proponente não vira decisor', () =>
  withRollback(async (base) => {
    const body = '## Contexto\n\nteste\n\n## Rastreio\n\n| item | task / estado |\n|---|---|\n| `manter` | pendente |\n';
    const inserted = await base.q<{ id: string }>(
      `INSERT INTO decision (account_id, title, body, proposed_by)
       VALUES (current_setting('app.current_account_id')::uuid, 'teste aceite direto', $1, $2) RETURNING id`,
      [body, base.actor.id]
    );
    const id = inserted.rows[0]?.id;
    assert.ok(id);
    const humans = await base.q<Actor>(`SELECT id, kind, name, machine FROM actor WHERE kind = 'human' ORDER BY name LIMIT 1`);
    const human = humans.rows[0];
    assert.ok(human);
    const asHuman: ConversationCtx = { q: base.q, actor: human, conversation: { client: 'atlas', conversationId: 'atlas-teste', startedAt: new Date() } };

    const accepted = await acceptDecision(asHuman, {
      decision_id: id,
      resolutions: [{ item: 'manter', disposition: 'no_action', reason: 'teste' }],
    });
    assert.equal(accepted.on_behalf, false);
    const ev = await base.q<{ actor_id: string; decided_by: string; client: string; conv: string; quote: string | null }>(
      `SELECT actor_id::text, payload->>'decided_by' AS decided_by, payload->>'client' AS client,
              payload->>'conversation_id' AS conv, payload->>'human_quote' AS quote
         FROM event WHERE verb = 'decision.accepted' AND subject_id = $1`,
      [id]
    );
    assert.equal(ev.rows.length, 1);
    assert.deepEqual(ev.rows[0], { actor_id: human.id, decided_by: human.name, client: 'atlas', conv: 'atlas-teste', quote: null });
    const onBehalf = await base.q(`SELECT 1 FROM event WHERE verb = 'decision.accepted_on_behalf' AND subject_id = $1`, [id]);
    assert.equal(onBehalf.rows.length, 0);
  }));

test('accept_decision: a decisão substituída (supersedes) vira deprecated na mesma transação', () =>
  withRollback(async (base) => {
    const body = '## Contexto\n\nteste\n\n## Rastreio\n\n| item | task / estado |\n|---|---|\n| `manter` | pendente |\n';
    const insert = (title: string, supersedes: string | null) =>
      base.q<{ id: string }>(
        `INSERT INTO decision (account_id, title, body, proposed_by, supersedes)
         VALUES (current_setting('app.current_account_id')::uuid, $1, $2, $3, $4) RETURNING id`,
        [title, body, base.actor.id, supersedes]
      );
    const old = (await insert('teste antiga', null)).rows[0]?.id;
    assert.ok(old);
    const fresh = (await insert('teste nova', old)).rows[0]?.id;
    assert.ok(fresh);

    const accepted = await acceptDecision(ctxWith(base, 'conv-supersede'), {
      decision_id: fresh,
      resolutions: [{ item: 'manter', disposition: 'no_action', reason: 'teste' }],
      human_quote: 'sim',
    });
    assert.deepEqual(accepted.deprecated, { id: old, title: 'teste antiga' });
    const row = await base.q<{ status: string }>(`SELECT status::text FROM decision WHERE id = $1`, [old]);
    assert.equal(row.rows[0]?.status, 'deprecated');
  }));

test('checkpoint: id de decisão ou task numa pergunta ganha o título ao lado, uma vez só', () =>
  withRollback(async (base) => {
    const ctx = ctxWith(base, 'conv-names');
    const inserted = await base.q<{ id: string }>(
      `INSERT INTO decision (account_id, title, body, proposed_by)
       VALUES (current_setting('app.current_account_id')::uuid, 'Decisão com nome legível', '## Contexto', $1) RETURNING id`,
      [base.actor.id]
    );
    const id = inserted.rows[0]?.id;
    assert.ok(id);
    const short = id.slice(0, 8);
    const questions = [`Deprecamos a ${short}?`, 'Sem id aqui, nem deadbeef.'];

    const first = await checkpoint(ctx, { project_slug: PROJECT, outcome: 'partial', open_questions: questions });
    assert.deepEqual(first.open_questions, [`Deprecamos a «Decisão com nome legível» (${short})?`, 'Sem id aqui, nem deadbeef.']);
    const again = await checkpoint(ctx, { project_slug: PROJECT, outcome: 'partial', open_questions: first.open_questions });
    assert.deepEqual(again.open_questions, first.open_questions);

    // nome curto escrito por quem chamou não ganha o título do banco por cima
    const named = [`Fechar a «nome curto» (${short})?`, `Fechar a «nome curto»(${id})?`];
    const third = await checkpoint(ctx, { project_slug: PROJECT, outcome: 'partial', open_questions: named });
    assert.deepEqual(third.open_questions, named);
  }));

test('update_project: muda next_step e stage, grava project.edited com o anterior; brief mostra o novo', () =>
  withRollback(async (base) => {
    const ctx = ctxWith(base, 'conv-update-project');
    const before = (await base.q<{ next_step: string | null; stage: string }>(
      `SELECT next_step, stage::text AS stage FROM project WHERE slug = $1`,
      [PROJECT]
    )).rows[0];
    assert.ok(before);
    const stage = before.stage === 'albedo' ? 'citrinitas' : 'albedo';

    const updated = await updateProject(ctx, { project_slug: PROJECT, next_step: '  Próximo passo de teste  ', stage });
    assert.deepEqual(updated.changed, ['next_step', 'stage']);
    assert.equal(updated.next_step, 'Próximo passo de teste');
    assert.equal(updated.stage, stage);

    const events = await base.q<{ actor_id: string; payload: { changed: string[]; before: Record<string, string | null>; conversation_id: string } }>(
      `SELECT actor_id, payload FROM event WHERE verb = 'project.edited' AND payload->>'conversation_id' = 'conv-update-project'`
    );
    const [edited, ...extra] = events.rows;
    assert.ok(edited);
    assert.equal(extra.length, 0);
    assert.equal(edited.actor_id, base.actor.id);
    assert.deepEqual(edited.payload.before, { next_step: before.next_step, stage: before.stage });

    const brief = await buildBrief(base.q, PROJECT);
    assert.match(brief.text, /próximo passo: Próximo passo de teste/);

    const same = await updateProject(ctx, { project_slug: PROJECT, next_step: 'Próximo passo de teste' });
    assert.deepEqual(same.changed, [], 'mesmo texto → nada muda, nenhum event novo');
    await assert.rejects(updateProject(ctx, { project_slug: PROJECT }), (e) => e instanceof CoreError && e.code === 'DATA_INVALID');
    await assert.rejects(updateProject(ctx, { project_slug: PROJECT, objective: '   ' }), (e) => e instanceof CoreError && e.code === 'DATA_INVALID');
  }));

test('create_project: cria com padrões e project.created; slug repetido ou fora do formato é recusado', () =>
  withRollback(async (base) => {
    const ctx = ctxWith(base, 'conv-create-project');
    const created = await createProject(ctx, { slug: 'teste-projeto-novo', name: ' Teste ', one_line: 'Projeto de teste' });
    assert.equal(created.slug, 'teste-projeto-novo');
    assert.equal(created.name, 'Teste');
    assert.equal(created.stage, 'nigredo');
    assert.equal(created.visibility, 'internal');
    assert.equal(created.objective, null);

    const events = await base.q<{ actor_id: string; subject_id: string }>(
      `SELECT actor_id, subject_id FROM event WHERE verb = 'project.created' AND payload->>'conversation_id' = 'conv-create-project'`
    );
    const [event, ...extra] = events.rows;
    assert.ok(event);
    assert.equal(extra.length, 0);
    assert.equal(event.actor_id, base.actor.id);
    assert.equal(event.subject_id, created.id);

    const brief = await buildBrief(base.q, 'teste-projeto-novo');
    assert.match(brief.text, /Projeto de teste/);

    await assert.rejects(createProject(ctx, { slug: 'Teste Ruim', name: 'x', one_line: 'x' }), (e) => e instanceof CoreError && e.code === 'DATA_INVALID');
    await assert.rejects(createProject(ctx, { slug: 'teste-vazio', name: '  ', one_line: 'x' }), (e) => e instanceof CoreError && e.code === 'DATA_INVALID');
    await assert.rejects(createProject(ctx, { slug: PROJECT, name: 'x', one_line: 'x' }), (e) => e instanceof CoreError && e.code === 'DB_REJECTED');
  }));

test('brief por raias: dependente espera a bloqueadora e vira pronta quando ela fecha (task.unblocked)', () =>
  withRollback(async (base) => {
    const ctx = ctxWith(base, 'conv-task-flow');
    await createProject(ctx, { slug: 'teste-fluxo', name: 'Fluxo', one_line: 'Projeto de teste do fluxo' });
    const draft = (title: string): TaskDraft => ({ kind: 'fix', title, why: 'teste do fluxo', done_when: 'teste verde', next_action: 'nada' });
    const blocker = await createTask(base, { project_slug: 'teste-fluxo', ...draft('Bloqueadora do fluxo') });
    const waiting = await createTask(base, { project_slug: 'teste-fluxo', ...draft('Dependente do fluxo'), blocked_by: blocker.id });

    let brief = await buildBrief(base.q, 'teste-fluxo');
    assert.match(brief.text, /^prontas 1 · andamento 0 · humano 0 · esperando 1 · depois 0$/m);
    assert.match(brief.text, new RegExp(`^- ${blocker.id.slice(0, 8)} pronta p2 fix agent · segura 1 \\| Bloqueadora`, 'm'));
    assert.match(brief.text, new RegExp(`^- ${waiting.id.slice(0, 8)} esperando p2 fix agent · espera ${blocker.id.slice(0, 8)} \\| Dependente`, 'm'));
    assert.doesNotMatch(brief.text, /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/, 'brief sem UUID inteiro');

    for (const s of ['claimed', 'in_progress', 'done']) {
      await base.q(`UPDATE task SET status = $2::task_status WHERE id = $1`, [blocker.id, s]);
    }
    brief = await buildBrief(base.q, 'teste-fluxo');
    assert.match(brief.text, new RegExp(`^- ${waiting.id.slice(0, 8)} pronta p2 fix agent \\| Dependente`, 'm'));
    const released = await base.q<{ payload: { released_by: string } }>(
      `SELECT payload FROM event WHERE verb = 'task.unblocked' AND subject_id = $1`,
      [waiting.id]
    );
    assert.deepEqual(released.rows.map((e) => e.payload.released_by), [blocker.id]);
  }));

function moveDraft(title: string): TaskDraft {
  return { kind: 'fix', title, why: 'teste do move_task', done_when: 'teste verde', next_action: 'nada' };
}

test('move_task: muda de projeto mantendo status e blocked_by, grava task.moved; mesmo projeto → moved:false', () =>
  withRollback(async (base) => {
    const ctx = ctxWith(base, 'conv-move-task');
    await createProject(ctx, { slug: 'teste-destino', name: 'Destino', one_line: 'Destino de teste' });
    const blocker = await createTask(base, { project_slug: PROJECT, ...moveDraft('Bloqueadora de teste do move') });
    const task = await createTask(base, { project_slug: PROJECT, ...moveDraft('Task de teste do move'), blocked_by: blocker.id });
    await base.q(`UPDATE task SET status = 'cancelled' WHERE id = $1`, [task.id]);

    const moved = await moveTask(ctx, { task_id: task.id, to_project_slug: 'teste-destino' });
    assert.deepEqual(
      { moved: moved.moved, from: moved.from_project, to: moved.to_project, status: moved.status },
      { moved: true, from: PROJECT, to: 'teste-destino', status: 'cancelled' }
    );
    const row = (await base.q<{ slug: string; blocked_by: string | null }>(
      `SELECT p.slug, t.blocked_by FROM task t JOIN project p ON p.id = t.project_id WHERE t.id = $1`,
      [task.id]
    )).rows[0];
    assert.ok(row);
    assert.equal(row.slug, 'teste-destino');
    assert.equal(row.blocked_by, blocker.id, 'blocked_by entre projetos fica');

    const events = await base.q<{ payload: { from: string; to: string } }>(
      `SELECT payload FROM event WHERE verb = 'task.moved' AND subject_id = $1`,
      [task.id]
    );
    assert.deepEqual(events.rows.map((e) => [e.payload.from, e.payload.to]), [[PROJECT, 'teste-destino']]);

    const again = await moveTask(ctx, { task_id: task.id, to_project_slug: 'teste-destino' });
    assert.equal(again.moved, false);
    await assert.rejects(moveTask(ctx, { task_id: task.id, to_project_slug: 'nao-existe' }), (e) => e instanceof CoreError && e.code === 'NOT_FOUND');
  }));

test('update_task: planejamento (priority, due, available_at, why, done_when) com task.edited; dependência add/remove; ciclo recusado', () =>
  withRollback(async (base) => {
    const ctx = ctxWith(base, 'conv-update-task');
    const a = await createTask(base, { project_slug: PROJECT, ...moveDraft('Task A de teste do update') });
    const b = await createTask(base, { project_slug: PROJECT, ...moveDraft('Task B de teste do update') });

    const edited = await updateTask(ctx, {
      task_id: a.id,
      priority: 1,
      due: '2026-12-31',
      available_at: '2026-12-01',
      why: 'por que novo',
      done_when: 'teste verde e revisado',
      depends_on_add: [b.id],
    });
    assert.deepEqual(edited.changed, ['priority', 'due', 'available_at', 'why', 'done_when', 'depends_on_add']);
    assert.equal(edited.priority, 1);
    assert.equal(edited.due, '2026-12-31');
    assert.equal(edited.available_at, '2026-12-01');
    assert.deepEqual(edited.pending_on, [b.id]);
    assert.equal(edited.lane, 'waiting');

    const ev = await base.q<{ actor_id: string; payload: { changed: string[]; before: Record<string, unknown>; depends_on_added: string[]; conversation_id: string } }>(
      `SELECT actor_id, payload FROM event WHERE verb = 'task.edited' AND subject_id = $1`,
      [a.id]
    );
    const [first, ...extra] = ev.rows;
    assert.ok(first);
    assert.equal(extra.length, 0);
    assert.equal(first.actor_id, base.actor.id);
    assert.equal(first.payload.conversation_id, 'conv-update-task');
    assert.deepEqual(first.payload.depends_on_added, [b.id]);
    assert.deepEqual(first.payload.before, { priority: 2, due: null, available_at: null, why: 'teste do move_task', done_when: 'teste verde' });

    // mesmo valor → nada muda, nenhum event novo; null limpa a data
    const same = await updateTask(ctx, { task_id: a.id, priority: 1 });
    assert.deepEqual(same.changed, []);
    const cleared = await updateTask(ctx, { task_id: a.id, due: null, available_at: null });
    assert.deepEqual(cleared.changed, ['due', 'available_at']);
    assert.equal(cleared.due, null);

    await assert.rejects(updateTask(ctx, { task_id: a.id, why: '  ' }), /why vazio/);
    await assert.rejects(updateTask(ctx, { task_id: a.id, done_when: '' }), /done_when não pode ficar vazio para kind='fix'/);
    await assert.rejects(updateTask(ctx, { task_id: a.id, depends_on_add: [b.id], depends_on_remove: [b.id] }), /ao mesmo tempo/);
    await assert.rejects(
      updateTask(ctx, { task_id: a.id, depends_on_add: ['00000000-0000-4000-8000-000000000000'] }),
      (e: unknown) => e instanceof CoreError && e.code === 'NOT_FOUND'
    );

    await base.q('SAVEPOINT cycle');
    await assert.rejects(
      updateTask(ctx, { task_id: b.id, depends_on_add: [a.id] }),
      (e: unknown) => e instanceof CoreError && e.code === 'DB_REJECTED' && /ciclo/.test(e.message)
    );
    await base.q('ROLLBACK TO SAVEPOINT cycle');

    const freed = await updateTask(ctx, { task_id: a.id, depends_on_remove: [b.id] });
    assert.deepEqual(freed.changed, ['depends_on_remove']);
    assert.deepEqual(freed.pending_on, []);
    assert.equal(freed.lane, 'ready');
  }));

test('update_task: remover a dependência que é o blocked_by legado limpa o blocked_by', () =>
  withRollback(async (base) => {
    const blocker = await createTask(base, { project_slug: PROJECT, ...moveDraft('Bloqueadora legado de teste') });
    const task = await createTask(base, { project_slug: PROJECT, ...moveDraft('Dependente legado de teste'), blocked_by: blocker.id });
    await updateTask(base, { task_id: task.id, depends_on_remove: [blocker.id] });
    const row = await base.q<{ blocked_by: string | null }>(`SELECT blocked_by FROM task WHERE id = $1`, [task.id]);
    assert.equal(row.rows[0]?.blocked_by, null);
  }));

test('checkpoint.task_updates: várias tasks num gesto, entram em tasks_touched; um item recusado recusa tudo', () =>
  withRollback(async (base) => {
    const ctx = ctxWith(base, 'conv-task-updates');
    const a = await createTask(base, { project_slug: PROJECT, ...moveDraft('Task A do task_updates') });
    const b = await createTask(base, { project_slug: PROJECT, ...moveDraft('Task B do task_updates') });

    const cp = await checkpoint(ctx, {
      project_slug: PROJECT,
      outcome: 'partial',
      task_updates: [
        { task_id: a.id, next_action: 'Próximo de A' },
        { task_id: b.id, next_action: 'Próximo de B', body: 'corpo novo' },
      ],
    });
    assert.deepEqual(
      cp.task_updates.map((t) => [t.id, t.next_action]),
      [[a.id, 'Próximo de A'], [b.id, 'Próximo de B']]
    );
    const session = await readSession(base.q, cp.session_id);
    assert.ok(session.tasks_touched.includes(a.id) && session.tasks_touched.includes(b.id));
    const ev = await base.q<{ conv: string }>(
      `SELECT payload->>'conversation_id' AS conv FROM event WHERE verb = 'task.edited' AND subject_id = ANY($1::uuid[])`,
      [[a.id, b.id]]
    );
    assert.deepEqual(ev.rows.map((r) => r.conv), ['conv-task-updates', 'conv-task-updates']);

    // o segundo item quer fechar sem evidência: G7 recusa com o índice, e o checkpoint não grava nada
    await base.q('SAVEPOINT refused');
    await assert.rejects(
      checkpoint(ctx, {
        project_slug: PROJECT,
        outcome: 'done',
        task_updates: [
          { task_id: a.id, next_action: 'Não deveria ficar' },
          { task_id: b.id, status: 'done', outcome: 'feito' },
        ],
      }),
      (e: unknown) => e instanceof HarnessError && /task_updates\[1\]: outcome sem ponteiro/.test(e.message)
    );
    await base.q('ROLLBACK TO SAVEPOINT refused');
    const row = await base.q<{ next_action: string }>(`SELECT next_action FROM task WHERE id = $1`, [a.id]);
    assert.equal(row.rows[0]?.next_action, 'Próximo de A');
  }));

async function newCapture(base: Ctx, text: string): Promise<string> {
  const res = await base.q<{ id: string }>(
    `INSERT INTO capture (account_id, kind, text, captured_by) VALUES (current_account(), 'text', $1, $2) RETURNING id`,
    [text, base.actor.id]
  );
  const id = res.rows[0]?.id;
  assert.ok(id);
  return id;
}

interface CaptureRow {
  status: string;
  triaged_to: string | null;
  triaged_at: Date | null;
}

const linkedCapture = async (q: Q, taskId: string): Promise<string | null | undefined> =>
  (await q<{ capture: string | null }>(`SELECT links->>'capture' AS capture FROM task WHERE id = $1`, [taskId])).rows[0]?.capture;

const captureRow = async (q: Q, id: string): Promise<CaptureRow | undefined> =>
  (await q<CaptureRow>(`SELECT status::text AS status, triaged_to, triaged_at FROM capture WHERE id = $1`, [id])).rows[0];

test('triage_capture: task nova ligada à captura, captura triada e event; repetir não duplica', () =>
  withRollback(async (base) => {
    const ctx = ctxWith(base, 'conv-triage');
    const id = await newCapture(base, 'ideia de teste para triagem');
    const draft = { project_slug: PROJECT, ...moveDraft('Task de teste da triagem') };

    const first = await triageCapture(ctx, { capture_id: id, task: draft });
    assert.equal(first.triaged, true);
    assert.equal(first.status, 'triaged');
    const taskId = first.task?.id;
    assert.ok(taskId);
    assert.equal(first.triaged_to, `task:${taskId}`);
    const row = await captureRow(base.q, id);
    assert.equal(row?.status, 'triaged');
    assert.ok(row.triaged_at);
    const task = await readTask(base.q, taskId);
    assert.equal(await linkedCapture(base.q, taskId), id);
    assert.equal(task.source_ref, `capture:${id}`);
    const ev = await base.q<{ payload: { triaged_to: string; conversation_id: string } }>(
      `SELECT payload FROM event WHERE verb = 'capture.triaged' AND subject_id = $1`,
      [id]
    );
    assert.deepEqual(ev.rows.map((e) => [e.payload.triaged_to, e.payload.conversation_id]), [[`task:${taskId}`, 'conv-triage']]);

    const again = await triageCapture(ctx, { capture_id: id, task: draft });
    assert.deepEqual(again, { capture_id: id, triaged: false, status: 'triaged', triaged_to: `task:${taskId}` });
    assert.equal(await countTasks(base.q, `title = 'Task de teste da triagem'`, []), 1);
  }));

test('triage_capture: task existente, decisão proposta e arquivo; destino inválido e DoR recusam sem consumir', () =>
  withRollback(async (base) => {
    const ctx = ctxWith(base, 'conv-triage-2');
    const existing = await createTask(base, { project_slug: PROJECT, ...moveDraft('Task existente da triagem') });
    const c1 = await newCapture(base, 'captura para task existente');
    const linked = await triageCapture(ctx, { capture_id: c1, existing_task_id: existing.id });
    assert.equal(linked.triaged_to, `task:${existing.id}`);
    assert.equal(linked.task?.project_slug, PROJECT);
    assert.equal(await linkedCapture(base.q, existing.id), c1);

    // a task já aponta para c1: outra captura não pode tomar o lugar
    const c2 = await newCapture(base, 'segunda captura');
    await assert.rejects(triageCapture(ctx, { capture_id: c2, existing_task_id: existing.id }), (e) => e instanceof CoreError && e.code === 'DATA_INVALID');
    await assert.rejects(triageCapture(ctx, { capture_id: c2 }), (e) => e instanceof CoreError && e.code === 'DATA_INVALID' && /nenhum/.test(e.message));
    await assert.rejects(
      triageCapture(ctx, { capture_id: c2, existing_task_id: existing.id, archive_reason: 'x' }),
      (e) => e instanceof CoreError && e.code === 'DATA_INVALID'
    );
    await assert.rejects(triageCapture(ctx, { capture_id: c2, archive_reason: '  ' }), (e) => e instanceof CoreError && e.code === 'DATA_INVALID');
    await assert.rejects(
      triageCapture(ctx, { capture_id: c2, task: { project_slug: PROJECT, kind: 'fix', title: 'Sem done_when', why: 'x', next_action: 'y' } }),
      (e) => e instanceof HarnessError
    );
    await assert.rejects(
      triageCapture(ctx, { capture_id: '00000000-0000-4000-8000-000000000000', archive_reason: 'x' }),
      (e) => e instanceof CoreError && e.code === 'NOT_FOUND'
    );
    assert.equal((await captureRow(base.q, c2))?.status, 'inbox', 'recusa não consome a captura');

    const proposed = await triageCapture(ctx, { capture_id: c2, decision: { project_slug: PROJECT, title: 'Decisão de teste da triagem', body: PROPOSAL_BODY } });
    assert.equal(proposed.decision?.status, 'proposed');
    assert.equal(proposed.triaged_to, `decision:${proposed.decision.id}`);

    const c3 = await newCapture(base, 'lixo');
    const archived = await triageCapture(ctx, { capture_id: c3, archive_reason: 'duplicada' });
    assert.deepEqual([archived.status, archived.triaged_to], ['archived', null]);
    assert.equal((await captureRow(base.q, c3))?.status, 'archived');
  }));

test('restoreCapture: arquivada volta ao inbox com event; triada ou já no inbox não muda', () =>
  withRollback(async (base) => {
    const ctx = ctxWith(base, 'conv-restore');
    const id = await newCapture(base, 'arquivada por engano');
    assert.deepEqual(await restoreCapture(ctx, { capture_id: id }), { capture_id: id, restored: false, status: 'inbox' });
    await triageCapture(ctx, { capture_id: id, archive_reason: 'engano' });

    assert.deepEqual(await restoreCapture(ctx, { capture_id: id }), { capture_id: id, restored: true, status: 'inbox' });
    assert.deepEqual(await captureRow(base.q, id), { status: 'inbox', triaged_to: null, triaged_at: null });
    const ev = await base.q<{ payload: { from: string; conversation_id: string } }>(
      `SELECT payload FROM event WHERE verb = 'capture.restored' AND subject_id = $1`,
      [id]
    );
    assert.deepEqual(ev.rows.map((e) => [e.payload.from, e.payload.conversation_id]), [['archived', 'conv-restore']]);

    const triaged = await triageCapture(ctx, { capture_id: id, task: { project_slug: PROJECT, ...moveDraft('Task da captura restaurada') } });
    assert.equal(triaged.status, 'triaged');
    assert.deepEqual(await restoreCapture(ctx, { capture_id: id }), { capture_id: id, restored: false, status: 'triaged' });
    await assert.rejects(
      restoreCapture(ctx, { capture_id: '00000000-0000-4000-8000-000000000000' }),
      (e) => e instanceof CoreError && e.code === 'NOT_FOUND'
    );
  }));

test('propose_decision: sem Resumo para o humano é recusada; com ele nasce proposed', () =>
  withRollback(async (base) => {
    const withoutSummary = PROPOSAL_BODY.replace(/## Resumo para o humano\n\n[^\n]*\n\n/, '');
    await assert.rejects(
      proposeDecision(base, { project_slug: PROJECT, title: 'Sem resumo', body: withoutSummary }),
      (e: unknown) => e instanceof HarnessError && /Resumo para o humano/.test(e.message)
    );
    const ok = await proposeDecision(base, { project_slug: PROJECT, title: 'Com resumo', body: PROPOSAL_BODY });
    assert.equal(ok.status, 'proposed');
  }));

test('need_human: decisões propostas, tasks humanas prontas e perguntas, na ordem vencida → segura → antiga; brief abre com ela', () =>
  withRollback(async (base) => {
    const slug = 'teste-humano';
    const ctx = ctxWith(base, 'conv-need-human');
    await createProject(ctx, { slug, name: 'Humano', one_line: 'Projeto de teste da fila do humano' });
    const withSummary = await proposeDecision(base, { project_slug: slug, title: 'Decisão com resumo', body: PROPOSAL_BODY });
    const old = await base.q<{ id: string }>(
      `INSERT INTO decision (account_id, project_id, title, body, proposed_by, created_at)
       SELECT current_account(), id, 'Decisão antiga sem resumo', '## Contexto\nContexto antigo', $2, now() - interval '10 days 1 hour'
       FROM project WHERE slug = $1 RETURNING id`,
      [slug, base.actor.id]
    );
    const oldId = old.rows[0]?.id;
    assert.ok(oldId);
    const human = (title: string, extra: Partial<TaskDraft> = {}): TaskDraft => ({
      kind: 'ops',
      title,
      why: 'teste da fila',
      done_when: 'feito',
      next_action: `Fazer ${title}`,
      assignee: 'human',
      ...extra,
    });
    const late = await createTask(base, { project_slug: slug, ...human('Humana vencida de teste', { due: '2026-01-01' }) });
    const holding = await createTask(base, { project_slug: slug, ...human('Humana que segura de teste') });
    await createTask(base, {
      project_slug: slug,
      ...moveDraft('Agente esperando de teste'),
      blocked_by: holding.id,
      links: { decisions: [oldId] },
    });
    await checkpoint(ctx, { project_slug: slug, outcome: 'partial', open_questions: ['Pergunta de teste da fila?'] });

    const all = await needHuman(base.q, { project_slug: slug, limit: 200 });
    assert.equal(all.counts.tasks, 2);
    assert.equal(all.counts.questions, 1);
    assert.ok(all.counts.decisions >= 2, 'as do projeto + as de ecossistema');
    const mine = all.items.filter((i) => i.project_slug === slug);
    assert.deepEqual(
      mine.map((i) => [i.kind, i.title]),
      [
        ['task', 'Humana vencida de teste'],
        ['decision', 'Decisão antiga sem resumo'],
        ['task', 'Humana que segura de teste'],
        ['decision', 'Decisão com resumo'],
        ['question', 'Pergunta de teste da fila?'],
      ]
    );
    const [first, oldItem, holdingItem, summaryItem] = mine;
    assert.ok(first && oldItem && holdingItem && summaryItem);
    assert.deepEqual([first.id, first.overdue, first.due], [late.id, true, '2026-01-01']);
    assert.deepEqual([oldItem.has_summary, oldItem.summary, oldItem.holds, oldItem.age_days], [false, 'Contexto antigo', 1, 10]);
    assert.equal(holdingItem.holds, 1);
    assert.deepEqual([summaryItem.id, summaryItem.has_summary], [withSummary.id, true]);
    assert.match(summaryItem.summary ?? '', /recomendo sim/);

    const one = await needHuman(base.q, { project_slug: slug, limit: 1 });
    assert.deepEqual([one.shown, one.total], [1, all.total]);
    assert.match(one.note ?? '', /mostrando 1 de/);
    await assert.rejects(needHuman(base.q, { project_slug: 'nao-existe', limit: 1 }), (e) => e instanceof CoreError && e.code === 'NOT_FOUND');

    const brief = await buildBrief(base.q, slug);
    assert.match(brief.text, new RegExp(`^## precisa do humano: ${all.total} \\(decisões ${all.counts.decisions} · tasks 2 · perguntas 1\\)`, 'm'));
    assert.match(brief.text, new RegExp(`^- task «Humana vencida de teste» \\(${late.id.slice(0, 8)}\\) · VENCIDA 2026-01-01`, 'm'));
    assert.doesNotMatch(brief.text, new RegExp(`^- ${withSummary.id.slice(0, 8)} `, 'm'), 'proposta fica só em precisa do humano');
  }));

test('teto de p1 só avisa: a 6ª p1 pronta é criada e o brief mostra o excesso; p1 esperando não conta', () =>
  withRollback(async (base) => {
    const slug = 'teste-teto-p1';
    await createProject(ctxWith(base, 'conv-p1'), { slug, name: 'Teto', one_line: 'Projeto de teste do teto de p1' });
    const { p1_max } = await getPolicy(base.q, 'PRIORITY_LIMITS', null);
    const made = [];
    for (let i = 0; i <= p1_max; i += 1) {
      made.push(await createTask(base, { project_slug: slug, ...moveDraft(`P1 de teste ${i}`), priority: 1 }));
    }
    const [first] = made;
    assert.ok(first);
    await createTask(base, { project_slug: slug, ...moveDraft('P1 esperando de teste'), priority: 1, blocked_by: first.id });
    const brief = await buildBrief(base.q, slug);
    assert.match(brief.text, new RegExp(`p1 prontas ${p1_max + 1} > teto ${p1_max}: rebaixe`));
    assert.match(brief.text, / · agora · segura 1 \| P1 de teste 0/);
  }));

// Reserva por conversa sem trava (migration 008, tasks 278d055f e 67058658).
// Sessões de teste não têm hook (state desconhecida): com sinal recente, "podem estar ativas" e avisam
// com texto próprio; markOpen as torna abertas (ativas de fato).
async function ownerTask(base: Ctx, title: string, extra: Partial<TaskDraft> = {}): Promise<string> {
  const task = await createTask(base, { project_slug: PROJECT, kind: 'build', title, why: 'teste da reserva', done_when: 'teste verde', next_action: 'testar', ...extra });
  return task.id;
}

// Conversa aberta pelo hook (harness_version gravada, sem ended_at): a única que conta como ativa
// (decisão, item 2). A linha criada pelo claim_task sem hook fica desconhecida.
async function markOpen(q: Q, sessionId: string): Promise<void> {
  await q(`UPDATE session SET harness_version = 'test', ended_at = NULL WHERE id = $1`, [sessionId]);
}

async function eventPayloads(q: Q, verb: string, taskId: string): Promise<Record<string, unknown>[]> {
  return (await q<{ payload: Record<string, unknown> }>(`SELECT payload FROM event WHERE verb = $1 AND subject_id = $2 ORDER BY occurred_at, id`, [verb, taskId])).rows.map(
    (r) => r.payload
  );
}

test('reserva: claim grava a conversa; outra recebe claimed:false com dono; take_over passa com task.handoff; aviso só com dona ativa', () =>
  withRollback(async (base) => {
    const a = ctxWith(base, 'conv-owner-a');
    const b = ctxWith(base, 'conv-owner-b');
    const taskId = await ownerTask(base, 'Teste: reserva por conversa');

    const first = await claimTask(a, { task_id: taskId });
    assert.ok(first.claimed);
    const sessionA = first.session_id;
    assert.equal((await eventPayloads(base.q, 'task.claimed', taskId))[0]?.conversation_id, 'conv-owner-a');
    const read = await readTask(base.q, taskId);
    assert.equal(read.owner?.session_id, sessionA);
    assert.equal(read.owner.active, false, 'desconhecida (claim sem hook) não é ativa');
    assert.equal(read.owner.possibly_active, true, 'mas pode estar: sinal recente (ac428fb4)');
    assert.equal(read.owner.label, 'test:conv-own · desconhecida · pode estar ativa · sinal há 0 min');
    const maybe = await updateTask(ctxWith(base, 'conv-owner-x'), { task_id: taskId, next_action: 'testar com a dona desconhecida' });
    assert.match(maybe.warning ?? '', /outra conversa que pode estar ativa \(estado desconhecido, sinal recente: test:conv-own/);
    assert.equal((await eventPayloads(base.q, 'task.edited', taskId)).at(-1)?.owner_warned, true);

    // Desconhecida com o último sinal fora da janela: sem aviso, rótulo só com o último sinal.
    const window = await getPolicy(base.q, 'TASK_OWNER_ACTIVE_MINUTES', null);
    await base.q(`UPDATE session SET checkpoint_at = NULL, last_seen_at = now() - make_interval(mins => $2 + 5) WHERE id = $1`, [sessionA, window]);
    const stale = (await readTask(base.q, taskId)).owner;
    assert.equal(stale?.possibly_active, false);
    assert.equal(stale.label, `test:conv-own · desconhecida · último sinal há ${window + 5} min`);
    assert.equal((await updateTask(ctxWith(base, 'conv-owner-x'), { task_id: taskId, next_action: 'testar de novo' })).warning, null, 'desconhecida parada não avisa');
    await base.q(`UPDATE session SET last_seen_at = now() WHERE id = $1`, [sessionA]);
    await markOpen(base.q, sessionA);
    const opened = (await readTask(base.q, taskId)).owner;
    assert.equal(opened?.active, true);
    assert.equal(opened.label, 'test:conv-own · aberta · ativa há 0 min');

    const race = await claimTask(b, { task_id: taskId });
    assert.equal(race.claimed, false);
    assert.equal(race.owner?.session_id, sessionA);
    assert.match(race.hint ?? '', /take_over/);
    const again = await claimTask(a, { task_id: taskId });
    assert.ok(again.claimed && again.session_id === sessionA && again.note !== null, 'claim repetido da dona é idempotente');

    const own = await updateTask(a, { task_id: taskId, status: 'in_progress' });
    assert.equal(own.warning, null, 'a dona não recebe aviso');
    const foreign = await updateTask(b, { task_id: taskId, next_action: 'revisar o diff' });
    assert.match(foreign.warning ?? '', /outra conversa ativa \(test:conv-own/);
    const edited = (await eventPayloads(base.q, 'task.edited', taskId)).at(-1);
    assert.equal(edited?.conversation_id, 'conv-owner-b');
    assert.equal(edited.owner_session, sessionA);
    assert.equal(edited.owner_warned, true);
    const cp = await checkpoint(b, { project_slug: PROJECT, outcome: 'partial', task_updates: [{ task_id: taskId, next_action: 'revisar de novo' }] });
    assert.match(cp.task_updates[0]?.warning ?? '', /outra conversa ativa/, 'checkpoint.task_updates traz o aviso');

    const handoff = await claimTask(b, { task_id: taskId, take_over: true });
    assert.ok(handoff.claimed);
    assert.equal(handoff.task.status, 'in_progress', 'take_over não muda o status');
    assert.match(handoff.from ?? '', /^test:conv-own/);
    assert.match(handoff.warning ?? '', /estava ativa/);
    const sessionB = handoff.session_id;
    await markOpen(base.q, sessionB);
    const [moved, ...extra] = await eventPayloads(base.q, 'task.handoff', taskId);
    assert.equal(extra.length, 0);
    assert.equal(moved?.from_session, sessionA);
    assert.equal(moved.to_session, sessionB);
    assert.equal(moved.conversation_id, 'conv-owner-b');
    assert.match((await updateTask(a, { task_id: taskId, next_action: 'olhar' })).warning ?? '', /outra conversa ativa/, 'agora a antiga dona recebe o aviso');

    // Dona parada além de TASK_OWNER_ACTIVE_MINUTES: sem aviso; read_task diz há quanto tempo.
    const minutes = await getPolicy(base.q, 'TASK_OWNER_ACTIVE_MINUTES', null);
    await base.q(
      `UPDATE session SET checkpoint_at = now() - make_interval(mins => $2 + 90), last_seen_at = now() - make_interval(mins => $2 + 90) WHERE id = $1`,
      [sessionB, minutes]
    );
    assert.equal((await updateTask(a, { task_id: taskId, next_action: 'seguir' })).warning, null);
    const idle = (await readTask(base.q, taskId)).owner;
    assert.equal(idle?.active, false);
    assert.match(idle.label, /parada há \d+ h$/);

    // Dona encerrada pelo hook, mesmo com atividade recente: sem aviso.
    await base.q(`UPDATE session SET harness_version = 'test', checkpoint_at = now(), last_seen_at = now(), ended_at = clock_timestamp() WHERE id = $1`, [sessionB]);
    assert.equal((await readTask(base.q, taskId)).owner?.state, 'encerrada');
    assert.equal((await updateTask(a, { task_id: taskId, next_action: 'fechar' })).warning, null);
  }));

test('release_task: claimed, in_progress e blocked voltam a open sem dono, com task.released; open, final e motivo vazio', () =>
  withRollback(async (base) => {
    const a = ctxWith(base, 'conv-release-a');
    const b = ctxWith(base, 'conv-release-b');
    const owners = async (id: string) =>
      (await base.q<{ claimed_by: string | null; claimed_at: Date | null; claimed_session: string | null }>(`SELECT claimed_by, claimed_at, claimed_session FROM task WHERE id = $1`, [id])).rows[0];

    const claimed = await ownerTask(base, 'Teste: release de claimed', { next_action: 'continuar daqui' });
    const claimedByA = await claimTask(a, { task_id: claimed });
    assert.ok(claimedByA.claimed);
    await markOpen(base.q, claimedByA.session_id);
    const r1 = await releaseTask(b, { task_id: claimed, reason: 'claim acidental' });
    assert.ok(r1.released);
    assert.equal(r1.task.status, 'open');
    assert.equal(r1.task.lane, 'ready');
    assert.equal(r1.task.next_action, 'continuar daqui', 'next_action fica');
    assert.match(r1.from ?? '', /^test:conv-rel/);
    assert.match(r1.warning ?? '', /outra conversa ativa/);
    assert.deepEqual(await owners(claimed), { claimed_by: null, claimed_at: null, claimed_session: null });
    const [released] = await eventPayloads(base.q, 'task.released', claimed);
    assert.equal(released?.reason, 'claim acidental');
    assert.equal(released.from_status, 'claimed');
    assert.equal(released.conversation_id, 'conv-release-b');
    assert.equal(released.from_was_active, true);
    assert.equal((await readTask(base.q, claimed)).owner, null);
    assert.ok((await claimTask(b, { task_id: claimed })).claimed, 'liberada pode ser reservada de novo');

    const doing = await ownerTask(base, 'Teste: release de in_progress');
    await claimTask(a, { task_id: doing });
    await updateTask(a, { task_id: doing, status: 'in_progress' });
    const r2 = await releaseTask(a, { task_id: doing, reason: 'vou parar' });
    assert.ok(r2.released && r2.warning === null, 'a dona libera sem aviso');

    const blocked = await ownerTask(base, 'Teste: release de blocked');
    await claimTask(a, { task_id: blocked });
    await updateTask(a, { task_id: blocked, status: 'in_progress' });
    await updateTask(a, { task_id: blocked, status: 'blocked' });
    assert.equal((await releaseTask(a, { task_id: blocked, reason: 'bloqueio externo longo' })).task.status, 'open');

    const twice = await releaseTask(a, { task_id: blocked, reason: 'de novo' });
    assert.equal(twice.released, false);
    assert.match(twice.reason ?? '', /já está open/);

    await claimTask(a, { task_id: doing });
    await updateTask(a, { task_id: doing, status: 'in_progress' });
    await updateTask(a, { task_id: doing, status: 'done', outcome: 'feito no teste (commit abc1234)' });
    await assert.rejects(
      releaseTask(a, { task_id: doing, reason: 'reabrir' }),
      (e: unknown) => e instanceof CoreError && e.code === 'INVALID_TRANSITION' && /create_task/.test(e.hint ?? '')
    );
    await assert.rejects(releaseTask(a, { task_id: blocked, reason: '  ' }), (e: unknown) => e instanceof HarnessError && /reason vazio/.test(e.message));
    await assert.rejects(
      releaseTask(a, { task_id: '00000000-0000-4000-8000-000000000000', reason: 'x' }),
      (e: unknown) => e instanceof CoreError && e.code === 'NOT_FOUND'
    );
  }));

test('reserva: task antiga sem conversa, claim em task esperando avisa (A09), list_tasks e brief mostram a conversa', () =>
  withRollback(async (base) => {
    const a = ctxWith(base, 'conv-legacy-a');
    const legacy = await ownerTask(base, 'Teste: reserva antiga sem conversa');
    await base.q(`UPDATE task SET status = 'claimed', claimed_by = $2, claimed_at = now() WHERE id = $1`, [legacy, base.actor.id]);
    const owner = (await readTask(base.q, legacy)).owner;
    assert.equal(owner?.session_id, null);
    assert.match(owner.label, /· sem conversa$/);
    const refused = await claimTask(a, { task_id: legacy });
    assert.ok(!refused.claimed && /sem conversa/.test(refused.reason));
    assert.equal((await updateTask(a, { task_id: legacy, next_action: 'continuar' })).warning, null, 'sem conversa não é dona ativa');
    const taken = await claimTask(a, { task_id: legacy, take_over: true });
    assert.ok(taken.claimed && taken.from === owner.label && taken.warning === null);

    const listed = await listTasks(base.q, { project_slug: PROJECT, status: 'claimed', limit: 200 });
    assert.match(listed.items.find((t) => t.id === legacy)?.owner ?? '', /^test:conv-leg · desconhecida · pode estar ativa · sinal há 0 min$/);

    // Dona que pode estar ativa: take_over e release de outra conversa avisam com o texto próprio.
    const c = ctxWith(base, 'conv-legacy-c');
    const again = await claimTask(c, { task_id: legacy, take_over: true });
    assert.ok(again.claimed);
    assert.match(again.warning ?? '', /pode estar ativa \(estado desconhecido, sinal recente\)/);
    const handoff = (await eventPayloads(base.q, 'task.handoff', legacy)).at(-1);
    assert.equal(handoff?.from_was_active, false);
    assert.equal(handoff.from_possibly_active, true);
    const released = await releaseTask(a, { task_id: legacy, reason: 'devolver à fila' });
    assert.ok(released.released);
    assert.match(released.warning ?? '', /outra conversa que pode estar ativa/);
    assert.equal((await eventPayloads(base.q, 'task.released', legacy))[0]?.from_possibly_active, true);

    const blocker = await ownerTask(base, 'Teste: bloqueadora da reserva');
    const waiting = await ownerTask(base, 'Teste: reserva esperando', { blocked_by: blocker });
    const early = await claimTask(a, { task_id: waiting });
    assert.ok(early.claimed);
    assert.match(early.warning ?? '', new RegExp(`raia esperando: depende de ${blocker.slice(0, 8)}`));

    await createProject(a, { slug: 'teste-dono-brief', name: 'Dono', one_line: 'Teste do dono no brief' });
    const inBrief = await createTask(base, { project_slug: 'teste-dono-brief', kind: 'build', title: 'Teste: dono no brief', why: 'x', done_when: 'y', next_action: 'z' });
    await claimTask(a, { task_id: inBrief.id });
    assert.match((await buildBrief(base.q, 'teste-dono-brief')).text, /claimed p2 build \S+ · com test:conv-leg · desconhecida · pode estar ativa · sinal há 0 min \| Teste: dono no brief/);
  }));

test('reserva: rótulo da conversa tem teto; o id completo continua em read_task/read_session', () => {
  assert.equal(conversationLabel('claude-code', 'a9fdd9f6-1234-5678-9abc-def012345678'), 'claude-code:a9fdd9f6');
  assert.equal(conversationLabel('claude-code', 'mcp:0b1c2d3e-aaaa-bbbb-cccc-dddddddddddd'), 'claude-code:mcp:0b1c2d3e');
  assert.equal(conversationLabel(null, null), '?:?');
  const hostile = conversationLabel('codex', `${'prefix'.repeat(1200)}:zz123456`);
  assert.equal(hostile, `${'codex:prefixprefixprefix'.slice(0, 23)}…zz123456`);
  assert.ok(hostile.length <= 32, `${hostile.length}`);
  assert.ok(conversationLabel('x'.repeat(500), 'y'.repeat(500)).length <= 32);
});

// Revisão ef91e561, F4: conversation_id = 'prefix'.repeat(1200) + ':' + 8 caracteres (7209) levava o
// brief a ~2880 tokens. Aqui várias tasks em andamento, cada uma com uma dona assim.
test('brief: donas com conversation_id adverso não passam do teto; encolhimento e omitidos continuam', () =>
  withRollback(async (base) => {
    const slug = 'teste-dono-longo';
    await createProject(ctxWith(base, 'conv-dono-longo'), { slug, name: 'Dono longo', one_line: 'Teste de orçamento do brief com donas adversas' });
    const max = await getPolicy(base.q, 'BRIEF_MAX_TOKENS', null);
    const { tasks: shownMax } = await getPolicy(base.q, 'BRIEF_LIMITS', null);
    const doing = shownMax + 4;
    let firstSession = '';
    let firstConversation = '';
    for (let i = 0; i < doing; i++) {
      const conversationId = `${'prefix'.repeat(1200)}:${String(i).padStart(2, '0')}abcdef`;
      assert.equal(conversationId.length, 7209);
      const owner = ctxWith(base, conversationId);
      const task = await createTask(base, {
        project_slug: slug,
        kind: 'build',
        title: `Teste: tarefa em andamento ${i} com dona de id longo`,
        why: 'orçamento do brief',
        done_when: 'brief no teto',
        next_action: 'conferir o brief com donas de conversation_id adverso',
      });
      const claimed = await claimTask(owner, { task_id: task.id });
      assert.ok(claimed.claimed);
      await markOpen(base.q, claimed.session_id);
      await updateTask(owner, { task_id: task.id, status: 'in_progress' });
      if (i === 0) {
        firstSession = claimed.session_id;
        firstConversation = conversationId;
        const owned = (await readTask(base.q, task.id)).owner;
        assert.equal(owned?.session_id, claimed.session_id, 'read_task traz o session_id completo');
        assert.ok(owned.label.length <= 32 + ' · aberta · ativa há 0 min'.length, owned.label);
        const listed = await listTasks(base.q, { project_slug: slug, status: 'in_progress', limit: 50 });
        assert.equal(listed.items.find((t) => t.id === task.id)?.owner, owned.label);
      }
    }
    assert.equal((await readSession(base.q, firstSession)).conversation_id, firstConversation, 'lookup pelo id completo');

    const brief = await buildBrief(base.q, slug);
    assert.ok(brief.tokens <= max, `~${brief.tokens} tokens, teto ${max}:\n${brief.text}`);
    assert.doesNotMatch(brief.text, /ACIMA DO TETO/);
    assert.doesNotMatch(brief.text, /prefixprefixprefixprefix/, 'o prefixo longo não vai para o brief');
    assert.match(brief.text, new RegExp(`## tasks abertas: ${doing} \\(\\d+ abaixo; o resto em list_tasks\\)`), 'omitidos continuam indicados');
    assert.match(brief.text, /com test:prefixprefixprefix…\d\dabcdef · aberta · ativa há 0 min/);
    console.log(`brief com ${doing} donas adversas: ~${brief.tokens} tokens (teto ${max}), shrunk=${brief.shrunk}`);
  }));

// Recusa do banco aborta a transação: cada uma isolada num savepoint, com o código e a constraint.
async function rejectsInSavepoint(q: Q, run: () => Promise<unknown>, code: string, pattern: RegExp): Promise<void> {
  await q('SAVEPOINT refused');
  await assert.rejects(run(), (e: unknown) => e instanceof CoreError && e.code === code && pattern.test(e.message) && e.hint !== null);
  await q('ROLLBACK TO SAVEPOINT refused');
}

const STORY_TASK = { kind: 'build', why: 'teste de história', done_when: 'teste verde', next_action: 'rodar o teste' } as const;

test('histórias: create, update, read e list; ondas pelas dependências; story.edited com o anterior; escopo', () =>
  withRollback(async (base) => {
    const ctx = ctxWith(base, 'conv-stories');
    const slug = 'teste-historias';
    const otherSlug = 'teste-outras-historias';
    await createProject(ctx, { slug, name: 'Histórias', one_line: 'Teste das histórias' });
    await createProject(ctx, { slug: otherSlug, name: 'Outras', one_line: 'Teste do escopo de histórias' });

    const story = await createStory(ctx, { project_slug: slug, title: 'Teste: história com fim', done_when: 'as três tasks fechadas', before: 'nada', due: '2026-12-01', on_fail: 'repensar' });
    assert.equal(story.status, 'active');
    assert.equal(story.project_slug, slug);
    assert.equal(story.due, '2026-12-01');
    assert.equal(story.closed_at, null);
    assert.equal(story.created_by, base.actor.machine ? `${base.actor.name}@${base.actor.machine}` : base.actor.name);
    const eco = await createStory(ctx, { title: 'Teste: história de ecossistema', done_when: 'fim', status: 'waiting', resume_when: 'depois do piloto' });
    assert.equal(eco.project_slug, null);
    const other = await createStory(ctx, { project_slug: otherSlug, title: 'Teste: história de outro projeto', done_when: 'fim' });

    // a ← b ← c (c depende de b, b de a) e d solta: ondas 1 = {a, d}, 2 = {b}, 3 = {c}. e fechada sem onda.
    const a = await createTask(base, { project_slug: slug, title: 'Teste: onda a', story_id: story.id, write_scope: ['systems/infinitum-core/mcp/src/'], model_profile: 'deep', model_effort: 'max', ...STORY_TASK });
    const b = await createTask(base, { project_slug: slug, title: 'Teste: onda b', story_id: story.id, ...STORY_TASK });
    const c = await createTask(base, { project_slug: slug, title: 'Teste: onda c', story_id: story.id, write_scope: [], ...STORY_TASK });
    const d = await createTask(base, { project_slug: slug, title: 'Teste: onda d', ...STORY_TASK });
    const e = await createTask(base, { project_slug: slug, title: 'Teste: onda e fechada', story_id: story.id, ...STORY_TASK });
    const outside = await createTask(base, { project_slug: slug, title: 'Teste: fora da história', ...STORY_TASK });
    await updateTask(ctx, { task_id: b.id, depends_on_add: [a.id] });
    await updateTask(ctx, { task_id: c.id, depends_on_add: [b.id, outside.id] });
    const linked = await updateTask(ctx, { task_id: d.id, story_id: story.id });
    assert.equal(linked.story_id, story.id);
    assert.deepEqual(linked.changed, ['story_id']);
    await updateTask(ctx, { task_id: e.id, status: 'cancelled' });

    const read = await readStory(base.q, story.id);
    assert.equal(read.done_when, 'as três tasks fechadas');
    // created_at é o mesmo dentro da transação: a ordem dentro da onda desempata por id.
    const sorted = (waves: { wave: number; task_ids: string[] }[]) => waves.map((w) => ({ wave: w.wave, task_ids: [...w.task_ids].sort() }));
    assert.deepEqual(sorted(read.waves), [
      { wave: 1, task_ids: [a.id, d.id].sort() },
      { wave: 2, task_ids: [b.id] },
      { wave: 3, task_ids: [c.id] },
    ]);
    assert.deepEqual(read.counts, { open: 4, done: 0, cancelled: 1 });
    assert.deepEqual(read.progress, { total: 5, done: 0, cancelled: 1,
      lanes: { ready: 2, doing: 0, human: 0, waiting: 2, later: 0 }, current_wave: 1, wave_count: 3 });
    const byId = new Map(read.tasks.map((t) => [t.id, t]));
    assert.deepEqual(byId.get(c.id)?.depends_on, [b.id]);
    assert.deepEqual(byId.get(c.id)?.pending_outside, [outside.id]);
    assert.deepEqual(byId.get(c.id)?.write_scope, []);
    assert.equal(byId.get(e.id)?.wave, null);
    assert.equal(byId.get(a.id)?.model_effort, 'max');
    assert.ok(read.tasks.every((t) => !('body' in t)));

    // a fecha: b sobe para a onda 1, c para a 2.
    await base.q(`UPDATE task SET status = 'claimed', claimed_at = now() WHERE id = $1`, [a.id]);
    await base.q(`UPDATE task SET status = 'in_progress' WHERE id = $1`, [a.id]);
    await updateTask(ctx, { task_id: a.id, status: 'done', outcome: 'feito no teste (commit abc1234)' });
    assert.deepEqual(sorted((await readStory(base.q, story.id)).waves), [{ wave: 1, task_ids: [b.id, d.id].sort() }, { wave: 2, task_ids: [c.id] }]);

    const scoped = await listStories(base.q, { project_slug: slug, limit: 200 });
    assert.ok(scoped.items.some((s) => s.id === story.id && s.tasks_open === 3 && s.tasks_closed === 2));
    assert.deepEqual(scoped.items.find((s) => s.id === story.id)?.progress, (await readStory(base.q, story.id)).progress);
    assert.equal(scoped.items.find((s) => s.id === story.id)?.progress.done, 1);
    assert.equal(scoped.items.find((s) => s.id === story.id)?.progress.cancelled, 1);
    assert.deepEqual(scoped.items.find((s) => s.id === eco.id)?.progress, { total: 0, done: 0, cancelled: 0,
      lanes: { ready: 0, doing: 0, human: 0, waiting: 0, later: 0 }, current_wave: null, wave_count: 0 });
    assert.ok(scoped.items.some((s) => s.id === eco.id));
    assert.ok(!scoped.items.some((s) => s.id === other.id));
    assert.ok(scoped.items.every((s) => !('done_when' in s)));
    const global = await listStories(base.q, { limit: 200 });
    assert.ok(global.items.every((s) => s.project_slug === null));
    const waiting = await listStories(base.q, { status: 'waiting', limit: 200 });
    assert.ok(waiting.items.some((s) => s.id === eco.id) && waiting.items.every((s) => s.status === 'waiting'));
    const cut = await listStories(base.q, { project_slug: slug, limit: 1 });
    assert.equal(cut.shown, 1);
    assert.equal(cut.total, scoped.total);
    const nextPage = await listStories(base.q, { project_slug: slug, limit: 200, offset: 1 });
    assert.equal(nextPage.total, scoped.total);
    assert.deepEqual(nextPage.items, scoped.items.slice(1));
    assert.deepEqual(await listStories(base.q, { project_slug: slug, limit: 1, offset: scoped.total }),
      { total: scoped.total, shown: 0, items: [] });
    assert.ok((await listStories(base.q, { all_projects: true, limit: 200 })).items.some((s) => s.id === other.id));
    await assert.rejects(listStories(base.q, { all_projects: true, project_slug: slug, limit: 1 }),
      (e: unknown) => e instanceof CoreError && e.code === 'INVALID_FIELD');
    // Fechar a última task da primeira onda avança a posição no grafo completo; ondas restantes
    // continuam renumeradas no readStory, e dependência externa não vira onda da história.
    await updateTask(ctx, { task_id: d.id, status: 'cancelled' });
    const advanced = await readStory(base.q, story.id);
    assert.equal(advanced.progress.current_wave, 2);
    assert.equal(advanced.progress.wave_count, 3);
    assert.equal(advanced.waves[0]?.wave, 1);
    await updateTask(ctx, { task_id: b.id, status: 'cancelled' });
    await updateTask(ctx, { task_id: c.id, status: 'cancelled' });
    const finished = await readStory(base.q, story.id);
    assert.equal(finished.progress.current_wave, null);
    assert.equal(finished.progress.done, 1, 'cancelar não conta como realizar');
    assert.equal(finished.progress.cancelled, 4);
    assert.deepEqual(finished.progress.lanes, { ready: 0, doing: 0, human: 0, waiting: 0, later: 0 });

    const unchanged = await updateStory(ctx, { story_id: story.id, title: 'Teste: história com fim' });
    assert.deepEqual(unchanged.changed, []);
    const closed = await updateStory(ctx, { story_id: story.id, status: 'done', outcome: 'feito', end_reason: 'fim do teste', due: null, on_fail: null });
    assert.equal(closed.status, 'done');
    assert.ok(closed.closed_at instanceof Date);
    assert.equal(closed.due, null);
    assert.deepEqual(closed.changed, ['due', 'on_fail', 'status', 'outcome', 'end_reason']);
    const edited = await base.q<{ actor_id: string; payload: { before: Record<string, string | null>; conversation_id: string } }>(
      `SELECT actor_id, payload FROM event WHERE verb = 'story.edited' AND subject_id = $1`,
      [story.id]
    );
    const [event, ...extra] = edited.rows;
    assert.ok(event);
    assert.equal(extra.length, 0, 'mudança vazia não grava event');
    assert.equal(event.actor_id, base.actor.id);
    assert.equal(event.payload.conversation_id, 'conv-stories');
    assert.deepEqual(event.payload.before, { due: '2026-12-01', on_fail: 'repensar', status: 'active', outcome: null, end_reason: null });
    const next = await updateStory(ctx, { story_id: story.id, next_story_id: eco.id, end_reason: null });
    assert.equal(next.next_story_id, eco.id);

    await assert.rejects(updateStory(ctx, { story_id: story.id }), (err: unknown) => err instanceof CoreError && err.code === 'DATA_INVALID');
    await assert.rejects(readStory(base.q, '00000000-0000-4000-8000-000000000000'),
      (err: unknown) => err instanceof CoreError && err.code === 'NOT_FOUND' && Boolean(err.hint?.includes('list_stories')));
    await assert.rejects(updateStory(ctx, { story_id: '00000000-0000-4000-8000-000000000000', title: 'x' }), (err: unknown) => err instanceof CoreError && err.code === 'NOT_FOUND');
    await assert.rejects(createStory(ctx, { project_slug: 'projeto-inexistente-historia', title: 'x', done_when: 'y' }), (err: unknown) => err instanceof CoreError && err.code === 'NOT_FOUND');
    await base.q("SELECT set_config('app.current_account_id', $1, true)", ['00000000-0000-4000-8000-000000000000']);
    assert.deepEqual(await listStories(base.q, { all_projects: true, limit: 50 }), { total: 0, shown: 0, items: [] });
    await assert.rejects(readStory(base.q, story.id), (err: unknown) => err instanceof CoreError && err.code === 'NOT_FOUND');
  }));

test('histórias: as CHECKs e FKs da 011 voltam com código, constraint e sugestão', () =>
  withRollback(async (base) => {
    const { q } = base;
    const ctx = ctxWith(base, 'conv-stories-refused');
    const ghost = '00000000-0000-4000-8000-000000000000';
    const story = await createStory(ctx, { project_slug: PROJECT, title: 'Teste: recusas', done_when: 'fim' });
    const other = await createStory(ctx, { project_slug: PROJECT, title: 'Teste: outra', done_when: 'fim' });

    await rejectsInSavepoint(q, () => createStory(ctx, { title: '  ', done_when: 'fim' }), 'INVALID_FIELD', /story_title_not_blank/);
    await rejectsInSavepoint(q, () => createStory(ctx, { title: 'x', done_when: ' ' }), 'INVALID_FIELD', /story_done_when_not_blank/);
    await rejectsInSavepoint(q, () => createStory(ctx, { title: 'x', done_when: 'fim', due: '2026-12-01' }), 'INVALID_FIELD', /story_due_needs_on_fail/);
    await rejectsInSavepoint(q, () => createStory(ctx, { title: 'x', done_when: 'fim', status: 'waiting' }), 'INVALID_FIELD', /story_waiting_needs_resume_when/);
    await rejectsInSavepoint(q, () => updateStory(ctx, { story_id: story.id, status: 'cancelled' }), 'INVALID_FIELD', /story_closed_needs_outcome/);
    await rejectsInSavepoint(q, () => updateStory(ctx, { story_id: story.id, status: 'done', outcome: 'feito' }), 'INVALID_FIELD', /story_done_needs_next_or_end/);
    await rejectsInSavepoint(q, () => updateStory(ctx, { story_id: story.id, next_story_id: other.id, end_reason: 'fim' }), 'INVALID_FIELD', /story_next_or_end_not_both/);
    await rejectsInSavepoint(q, () => updateStory(ctx, { story_id: story.id, next_story_id: story.id }), 'INVALID_FIELD', /story_next_not_self/);
    await rejectsInSavepoint(q, () => updateStory(ctx, { story_id: story.id, next_story_id: ghost }), 'NOT_FOUND', /story_next_story_fkey/);

    await rejectsInSavepoint(q, () => createTask(base, { project_slug: PROJECT, title: 'Teste: história fantasma', story_id: ghost, ...STORY_TASK }), 'NOT_FOUND', /task_story_fkey/);
    for (const scope of [['C:/Users/x'], ['/etc'], ['systems\\infinitum-core'], ['']]) {
      await rejectsInSavepoint(q, () => createTask(base, { project_slug: PROJECT, title: 'Teste: escopo ruim', write_scope: scope, ...STORY_TASK }), 'INVALID_FIELD', /task_write_scope_paths/);
    }
    await rejectsInSavepoint(q, () => createTask(base, { project_slug: PROJECT, title: 'Teste: esforço sem perfil', model_effort: 'high', ...STORY_TASK }), 'INVALID_FIELD', /task_model_effort_needs_profile/);

    const task = await createTask(base, { project_slug: PROJECT, title: 'Teste: campos novos', model_profile: 'standard', model_effort: 'high', ...STORY_TASK });
    await rejectsInSavepoint(q, () => updateTask(ctx, { task_id: task.id, model_profile: null }), 'INVALID_FIELD', /task_model_effort_needs_profile/);
    await rejectsInSavepoint(q, () => updateTask(ctx, { task_id: task.id, story_id: ghost }), 'NOT_FOUND', /task_story_fkey/);

    // checkpoint.task_updates leva os campos novos; read_task mostra a história pelo título.
    const cp = await checkpoint(ctx, {
      project_slug: PROJECT,
      outcome: 'partial',
      task_updates: [{ task_id: task.id, story_id: story.id, write_scope: ['systems/infinitum-core/'], model_profile: 'fast', model_effort: null }],
    });
    assert.equal(cp.task_updates.length, 1);
    const full = await readTask(q, task.id);
    assert.equal(full.story_id, story.id);
    assert.equal(full.story_title, 'Teste: recusas');
    assert.deepEqual(full.write_scope, ['systems/infinitum-core/']);
    assert.equal(full.model_profile, 'fast');
    assert.equal(full.model_effort, null);
    const same = await updateTask(ctx, { task_id: task.id, write_scope: ['systems/infinitum-core/'] });
    assert.deepEqual(same.changed, [], 'write_scope igual não conta como mudança');
    const cleared = await updateTask(ctx, { task_id: task.id, story_id: null, write_scope: null, model_profile: null });
    assert.deepEqual(cleared.changed, ['story_id', 'write_scope', 'model_profile']);
    assert.equal((await readTask(q, task.id)).story_title, null);

    // next_steps do checkpoint aceitam a história como o create_task.
    const steps = await checkpoint(ctx, { project_slug: PROJECT, outcome: 'partial', next_steps: [{ title: 'Teste: passo na história', story_id: story.id, ...STORY_TASK }] });
    const step = steps.next_steps_as_tasks[0];
    assert.ok(step);
    assert.equal((await readTask(q, step.task_id)).story_id, story.id);
  }));

// Relatório de desperdício 2026-10-06 §7.1 e §7.3: id curto em toda entrada e escrita sem eco.
test('id curto: prefixo vira UUID em qualquer nível; ambíguo lista candidatos; ausente é NOT_FOUND', () =>
  withRollback(async (base) => {
    const draft = (title: string) => ({ project_slug: PROJECT, kind: 'fix' as const, title, why: 'w', done_when: 'd', next_action: 'n' });
    const a = await createTask(base, draft('Teste: id curto A'));
    assert.equal(await resolveId(base.q, 'task', a.id.slice(0, 8)), a.id);
    assert.equal(await resolveId(base.q, 'task', a.id.slice(0, 13)), a.id, 'prefixo com hífen');
    assert.equal(await resolveId(base.q, 'task', a.id.toUpperCase()), a.id, 'UUID inteiro passa sem consulta');

    // Dois ids com o mesmo prefixo (trocados na transação, que volta no fim).
    const twins = ['abcdef01-0000-4000-8000-00000000000a', 'abcdef01-0000-4000-8000-00000000000b'];
    for (const [i, id] of twins.entries()) {
      const t = await createTask(base, draft(`Teste: gêmea ${i}`));
      await base.q(`UPDATE task SET id = $2 WHERE id = $1`, [t.id, id]);
    }
    await assert.rejects(resolveId(base.q, 'task', 'abcdef01'), (e: unknown) => {
      assert.ok(e instanceof CoreError);
      assert.equal(e.code, 'AMBIGUOUS_ID');
      assert.match(e.message, /«Teste: gêmea 0» \(abcdef01-0000-4000-8000-00000000000a\)/);
      assert.match(e.message, /«Teste: gêmea 1»/);
      assert.match(e.hint ?? '', /mais caracteres/);
      return true;
    });
    assert.equal(await resolveId(base.q, 'task', twins[1] ?? ''), twins[1]);
    await assert.rejects(resolveId(base.q, 'story', 'fffffff0'), (e: unknown) => e instanceof CoreError && e.code === 'NOT_FOUND' && /list_stories/.test(e.hint ?? ''));
    await assert.rejects(resolveId(base.q, 'task', 'xyz'), (e: unknown) => e instanceof CoreError && e.code === 'INVALID_FIELD');

    const resolved = await resolveInputIds(base.q, {
      title: a.id.slice(0, 8),
      conversation_id: a.id.slice(0, 8),
      task_updates: [{ task_id: a.id.slice(0, 8), story_id: null }],
      next_steps: [{ blocked_by: a.id.slice(0, 8), links: { decisions: [] } }],
    });
    assert.deepEqual(resolved, {
      title: a.id.slice(0, 8),
      conversation_id: a.id.slice(0, 8),
      task_updates: [{ task_id: a.id, story_id: null }],
      next_steps: [{ blocked_by: a.id, links: { decisions: [] } }],
    });
  }));

test('escrita sem eco: update_task e checkpoint respondem em até 200 caracteres, sem o texto enviado', () =>
  withRollback(async (base) => {
    const ctx = ctxWith(base, 'conv-sem-eco');
    const task = await createTask(base, { project_slug: PROJECT, kind: 'fix', title: 'Teste: sem eco', why: 'w', done_when: 'd', next_action: 'n' });
    await claimTask(ctx, { task_id: task.id });
    const longText = 'texto longo que o agente acabou de mandar '.repeat(20);
    const nextAction = 'texto longo que o agente acabou de mandar '.repeat(4);
    const updated = await updateTask(ctx, { task_id: task.id, status: 'in_progress', next_action: nextAction, outcome: longText });
    const compact = shortenIds(compactTaskUpdate(updated));
    assert.deepEqual(compact, { id: task.id.slice(0, 8), status: 'in_progress', lane: updated.lane, changed: updated.changed });
    assert.ok(JSON.stringify(compact).length <= 200, JSON.stringify(compact));

    const cp = await checkpoint(ctx, {
      project_slug: PROJECT,
      outcome: 'partial',
      open_questions: [longText, longText],
      task_updates: [{ task_id: task.id, next_action: `${nextAction}!` }],
    });
    const cpCompact = JSON.stringify(shortenIds(compactCheckpoint(cp)));
    assert.ok(cpCompact.length <= 200, cpCompact);
    assert.ok(!cpCompact.includes('texto longo'));
    assert.deepEqual(JSON.parse(cpCompact), {
      session: cp.session_id.slice(0, 8),
      outcome: 'partial',
      open_questions: 2,
      task_updates: [{ id: task.id.slice(0, 8), status: 'in_progress', lane: updated.lane, changed: ['next_action'] }],
    });
    // verbose (formato antigo por uma versão) continua com o texto e os UUIDs inteiros
    const [full] = cp.task_updates;
    assert.ok(full);
    assert.equal(full.next_action, `${nextAction}!`);
    assert.equal(full.id, task.id);
  }));

test('reject_decision: só humano recusa, com motivo; proposed vira deprecated com quem recusou e decision.rejected; need_human traz a história da task', () =>
  withRollback(async (base) => {
    const slug = 'teste-recusa';
    await createProject(ctxWith(base, 'conv-reject'), { slug, name: 'Recusa', one_line: 'Teste da recusa' });
    const proposed = await proposeDecision(base, { project_slug: slug, title: 'Decisão a recusar', body: PROPOSAL_BODY });
    const humans = await base.q<Actor>(`SELECT id, kind, name, machine FROM actor WHERE kind = 'human' ORDER BY name LIMIT 1`);
    const human = humans.rows[0];
    assert.ok(human);
    const asHuman: ConversationCtx = { q: base.q, actor: human, conversation: { client: 'test', conversationId: 'conv-reject', startedAt: new Date() } };

    await assert.rejects(rejectDecision(ctxWith(base, 'conv-reject'), { decision_id: proposed.id, reason: 'não' }), (e: unknown) => e instanceof HarnessError);
    await assert.rejects(rejectDecision(asHuman, { decision_id: proposed.id, reason: '  ' }), (e: unknown) => e instanceof CoreError && e.code === 'GATE_REJECTED');

    const rejected = await rejectDecision(asHuman, { decision_id: proposed.id, reason: 'não vale agora' });
    assert.deepEqual([rejected.status, rejected.rejected_by], ['deprecated', human.name]);
    const row = await base.q<{ status: string; decided_by: string }>(`SELECT status::text, decided_by::text FROM decision WHERE id = $1`, [proposed.id]);
    assert.deepEqual(row.rows[0], { status: 'deprecated', decided_by: human.id });
    const ev = await base.q<{ reason: string }>(`SELECT payload->>'reason' AS reason FROM event WHERE verb = 'decision.rejected' AND subject_id = $1`, [proposed.id]);
    assert.equal(ev.rows[0]?.reason, 'não vale agora');
    await assert.rejects(rejectDecision(asHuman, { decision_id: proposed.id, reason: 'de novo' }), (e: unknown) => e instanceof CoreError && e.code === 'INVALID_TRANSITION');

    const story = await createStory(ctxWith(base, 'conv-reject'), { project_slug: slug, title: 'Teste: história da raia', done_when: 'fim' });
    const inStory = await createTask(base, { project_slug: slug, kind: 'ops', title: 'Humana com história', why: 'teste', done_when: 'feito', next_action: 'fazer', assignee: 'human', story_id: story.id });
    await createTask(base, { project_slug: slug, kind: 'ops', title: 'Humana avulsa', why: 'teste', done_when: 'feito', next_action: 'fazer', assignee: 'human' });
    const queue = await needHuman(base.q, { project_slug: slug, limit: 200 });
    assert.ok(!queue.items.some((i) => i.id === proposed.id), 'recusada sai da fila');
    const tasks = queue.items.filter((i) => i.kind === 'task' && i.project_slug === slug);
    assert.deepEqual(
      tasks.map((t) => [t.title, t.story_id ?? null, t.story_title ?? null]).sort(),
      [['Humana avulsa', null, null], ['Humana com história', story.id, 'Teste: história da raia']]
    );
    assert.equal(inStory.id, tasks.find((t) => t.title === 'Humana com história')?.id);
  }));
