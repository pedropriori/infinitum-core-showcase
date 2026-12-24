import './helpers/env.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { closePool } from '../src/db.ts';
import { CoreError } from '../src/harness/errors.ts';
import { createProject } from '../src/harness/projects.ts';
import { readTaskDetail, editTaskDetail } from '../src/harness/task-detail.ts';
import { claimTask } from '../src/harness/owner.ts';
import { createTask, updateTask } from '../src/harness/tasks.ts';
import { withRollback } from './helpers/tx.ts';

test.after(() => closePool());

test('task detail: texto integral, relações, sessões, histórico e edição validados pelo Core (rollback)', () => withRollback(async (ctx) => {
  const cctx = { ...ctx, conversation: { client: 'test', conversationId: 'teste-detalhe', startedAt: new Date() } };
  const slug = 'teste-detalhe-task';
  await createProject(cctx, { slug, name: 'Detalhe', one_line: 'Projeto em rollback' });
  const draft = { project_slug: slug, kind: 'build' as const, why: 'Ler a task inteira', next_action: 'Verificar a página', done_when: 'Teste passar' };
  const a = await createTask(ctx, { ...draft, title: 'Dependência do detalhe' });
  const body = 'Conteúdo completo com acentuação.\n\n'.repeat(200);
  const b = await createTask(ctx, { ...draft, title: 'Task detalhada', body, blocked_by: a.id });
  const c = await createTask(ctx, { ...draft, title: 'Task dependente', blocked_by: b.id });
  const detail = await readTaskDetail(ctx.q, b.id, { limit: 1 });
  assert.equal(detail.task.body, body);
  assert.deepEqual(detail.depends_on.map((t) => t.id), [a.id]);
  assert.deepEqual(detail.holds.map((t) => t.id), [c.id]);
  assert.ok(detail.history.total >= 1);
  assert.equal(detail.history.shown, 1);
  assert.ok(detail.history.items.every((e) => e.verb.startsWith('task.')));
  assert.deepEqual((await readTaskDetail(ctx.q, b.id, { limit: 1, offset: detail.history.total })).history,
    { total: detail.history.total, shown: 0, items: [] });
  const claim = await claimTask(cctx, { task_id: a.id });
  assert.equal(claim.claimed, true);
  // As sessões tocadas vêm do checkpoint; claim registra somente a reserva da conversa.
  await ctx.q(`UPDATE session SET tasks_touched = ARRAY[$1::uuid] WHERE conversation_id = $2 AND client = 'test'`,
    [a.id, cctx.conversation.conversationId]);
  await updateTask(cctx, { task_id: a.id, status: 'in_progress', next_action: 'Conferir acentuação e histórico' });
  await assert.rejects(updateTask(cctx, { task_id: a.id, status: 'done', outcome: '' }),
    (e) => e instanceof CoreError && e.code === 'GATE_REJECTED');
  assert.equal((await readTaskDetail(ctx.q, a.id, { limit: 50 })).task.status, 'in_progress');
  await updateTask(cctx, { task_id: a.id, status: 'done', outcome: 'Verificado no teste mcp/test/task-detail.test.ts, em rollback.' });
  const edited = await readTaskDetail(ctx.q, a.id, { limit: 50 });
  assert.equal(edited.task.status, 'done');
  assert.equal(edited.task.next_action, 'Conferir acentuação e histórico');
  assert.ok(edited.task.sessions.length > 0);
  assert.ok(edited.history.items.some((e) => e.verb === 'task.edited'));
  const original = await readTaskDetail(ctx.q, b.id, { limit: 25 });
  await updateTask(cctx, { task_id: b.id, outcome: 'Resultado registrado por outra conversa.' });
  // now() é constante dentro do rollback único. Simula a versão de uma segunda
  // transação (uma outra conversa), mantendo o fixture inteiro reversível.
  await ctx.q(`UPDATE task SET updated_at = clock_timestamp() WHERE id = $1`, [b.id]);
  await assert.rejects(editTaskDetail(cctx, { task_id: b.id, version: original.version,
    changes: { next_action: 'Minha edição da próxima ação' } }),
  (e) => e instanceof CoreError && e.code === 'DB_REJECTED');
  const current = await readTaskDetail(ctx.q, b.id, { limit: 25 });
  assert.equal(current.task.next_action, original.task.next_action);
  assert.equal(current.task.outcome, 'Resultado registrado por outra conversa.');
  await editTaskDetail(cctx, { task_id: b.id, version: current.version,
    changes: { next_action: 'Minha edição da próxima ação' } });
  const saved = await readTaskDetail(ctx.q, b.id, { limit: 25 });
  assert.equal(saved.task.next_action, 'Minha edição da próxima ação');
  assert.equal(saved.task.outcome, current.task.outcome);
  await assert.rejects(readTaskDetail(ctx.q, b.id, { limit: 0 }),
    (e) => e instanceof CoreError && e.code === 'INVALID_FIELD');
  await ctx.q("SELECT set_config('app.current_account_id', $1, true)", ['00000000-0000-4000-8000-000000000000']);
  await assert.rejects(readTaskDetail(ctx.q, b.id, { limit: 25 }),
    (e) => e instanceof CoreError && e.code === 'NOT_FOUND');
}));


test('E1: contrato integral, dependências, autoria e conflitos na mesma versão (rollback)', () => withRollback(async (ctx) => {
  const cctx = { ...ctx, conversation: { client: 'test', conversationId: 'e1-correcao', startedAt: new Date() } };
  await createProject(cctx, { slug: 'teste-e1', name: 'E1', one_line: 'Contrato em rollback' });
  const draft = { project_slug: 'teste-e1', kind: 'build' as const, why: 'Contrato original', next_action: 'Ler fonte', done_when: 'Conferir fonte' };
  const a = await createTask(cctx, { ...draft, title: 'Pré-requisito' });
  const b = await createTask(cctx, { ...draft, title: 'Contrato', body: 'Texto original', blocked_by: a.id });
  const c = await createTask(cctx, { ...draft, title: 'Novo pré-requisito' });
  const original = await readTaskDetail(ctx.q, b.id, { limit: 25 });
  await assert.rejects(editTaskDetail(cctx, { task_id: b.id, version: original.version, changes: { why: '' } }),
    (e) => e instanceof CoreError && e.code === 'GATE_REJECTED');
  assert.equal((await readTaskDetail(ctx.q, b.id, { limit: 25 })).task.why, draft.why);
  const changes = { body: '## Orientação vigente\n- [x] Preservar fontes\n- [ ] Conferir retomada', why: 'Corrigir interpretação',
    done_when: 'Outra conversa usa a correção com evidência', next_action: 'Reler o contrato antes da próxima ação',
    depends_on_add: [c.id], depends_on_remove: [a.id] };
  await editTaskDetail(cctx, { task_id: b.id, version: original.version, changes });
  // Em produção são transações distintas; now() é constante neste rollback.
  await ctx.q(`UPDATE task SET updated_at = clock_timestamp() WHERE id = $1`, [b.id]);
  const saved = await readTaskDetail(ctx.q, b.id, { limit: 25 });
  for (const field of ['body', 'why', 'done_when', 'next_action'] as const) assert.equal(saved.task[field], changes[field]);
  assert.deepEqual(saved.depends_on.map((r) => r.id), [c.id]);
  const event = saved.history.items.find((e) => e.verb === 'task.edited');
  assert.ok(event?.actor);
  assert.deepEqual(event.payload, { changed: ['body', 'next_action', 'why', 'done_when', 'depends_on_add', 'depends_on_remove'],
    before: { body: 'Texto original', next_action: draft.next_action, why: draft.why, done_when: draft.done_when },
    after: { body: changes.body, next_action: changes.next_action, why: changes.why, done_when: changes.done_when },
    client: 'test', depends_on_added: [c.id], depends_on_removed: [a.id], conversation_id: 'e1-correcao', owner_session: null, owner_warned: false });
  await assert.rejects(editTaskDetail(cctx, { task_id: b.id, version: original.version, changes: { body: 'Edição antiga' } }),
    (e) => e instanceof CoreError && e.code === 'DB_REJECTED');
  assert.equal((await readTaskDetail(ctx.q, b.id, { limit: 25 })).task.body, changes.body);
  // Um ciclo recusa toda a transação do consumidor, inclusive campos válidos anteriores.
  await ctx.q('SAVEPOINT invalid_dependency');
  await assert.rejects(editTaskDetail(cctx, { task_id: b.id, version: saved.version,
    changes: { body: 'Não pode ficar', depends_on_add: [b.id] } }), (e) => e instanceof CoreError);
  await ctx.q('ROLLBACK TO SAVEPOINT invalid_dependency');
  assert.equal((await readTaskDetail(ctx.q, b.id, { limit: 25 })).task.body, changes.body);
}));

