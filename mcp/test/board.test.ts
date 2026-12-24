// Quadro de tasks do painel: filtros, raias e opções contra o banco real, num projeto
// de teste criado dentro de uma transação que termina em ROLLBACK (helpers/tx.ts).
import './helpers/env.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { closePool } from '../src/db.ts';
import { BOARD_NO_KIND, BOARD_NO_STORY, taskBoard } from '../src/harness/board.ts';
import { CoreError } from '../src/harness/errors.ts';
import { createProject } from '../src/harness/projects.ts';
import { createStory } from '../src/harness/stories.ts';
import { createTask } from '../src/harness/tasks.ts';
import { withRollback } from './helpers/tx.ts';

test.after(() => closePool());

const SLUG = 'teste-quadro';
const draft = (title: string) => ({ project_slug: SLUG, kind: 'build' as const, title, why: 'teste do quadro', next_action: 'nada', done_when: 'nunca' });

test('taskBoard: raias, filtros e opções (rollback)', async () => {
  await withRollback(async (ctx) => {
    const cctx = { ...ctx, conversation: { client: 'test', conversationId: 'teste-quadro', startedAt: new Date() } };
    await createProject(cctx, { slug: SLUG, name: 'Quadro', one_line: 'Projeto de teste do quadro' });
    const story = await createStory(cctx, { project_slug: SLUG, title: 'História do quadro', done_when: 'o teste passar' });
    const ready = await createTask(ctx, { ...draft('Pronta do quadro'), priority: 1, story_id: story.id });
    const human = await createTask(ctx, { ...draft('Humana do quadro'), assignee: 'human' });
    const waiting = await createTask(ctx, { ...draft('Esperando do quadro'), blocked_by: ready.id, story_id: story.id });
    const later = await createTask(ctx, { ...draft('Depois do quadro'), priority: 3 });
    await ctx.q(`UPDATE task SET kind = NULL WHERE id = $1`, [later.id]);

    const all = await taskBoard(ctx.q, { project_slug: SLUG, limit: 50 });
    assert.equal(all.total, 4);
    assert.deepEqual(all.lanes, { ready: 1, doing: 0, human: 1, waiting: 1, later: 1 });
    const byId = new Map(all.items.map((i) => [i.id, i]));
    assert.equal(byId.get(ready.id)?.lane, 'ready');
    assert.equal(byId.get(ready.id)?.holds, 1);
    assert.equal(byId.get(ready.id)?.story_title, 'História do quadro');
    assert.equal(byId.get(ready.id)?.project_slug, SLUG);
    assert.equal(byId.get(human.id)?.lane, 'human');
    assert.equal(byId.get(waiting.id)?.lane, 'waiting');
    assert.equal(byId.get(later.id)?.kind, null);
    // p1 que segura outra vem primeiro
    assert.equal(all.items[0]?.id, ready.id);

    const ids = async (f: Parameters<typeof taskBoard>[1]) => (await taskBoard(ctx.q, f)).items.map((i) => i.id).sort();
    assert.deepEqual(await ids({ project_slug: SLUG, story: story.id, limit: 50 }), [ready.id, waiting.id].sort());
    assert.deepEqual(await ids({ project_slug: SLUG, story: BOARD_NO_STORY, limit: 50 }), [human.id, later.id].sort());
    assert.deepEqual(await ids({ project_slug: SLUG, kind: BOARD_NO_KIND, limit: 50 }), [later.id]);
    assert.deepEqual(await ids({ project_slug: SLUG, assignee: 'human', limit: 50 }), [human.id]);
    assert.deepEqual(await ids({ project_slug: SLUG, priority: 3, limit: 50 }), [later.id]);

    const capped = await taskBoard(ctx.q, { project_slug: SLUG, limit: 2 });
    assert.equal(capped.shown, 2);
    assert.equal(capped.total, 4);
    assert.equal(capped.lanes.later, 1, 'a contagem das raias é do conjunto filtrado, não do corte');
    assert.ok(capped.note);
    const second = await taskBoard(ctx.q, { project_slug: SLUG, limit: 2, offset: 2 });
    assert.deepEqual([...capped.items, ...second.items].map((t) => t.id), all.items.map((t) => t.id));
    assert.equal(second.total, all.total);
    assert.deepEqual(second.lanes, all.lanes);
    assert.deepEqual(second.options, all.options);
    const pastEnd = await taskBoard(ctx.q, { project_slug: SLUG, limit: 2, offset: 100 });
    assert.equal(pastEnd.total, 4);
    assert.equal(pastEnd.shown, 0);
    assert.deepEqual(pastEnd.lanes, all.lanes);
    await assert.rejects(taskBoard(ctx.q, { limit: 2, offset: -1 }), (e) => e instanceof CoreError && e.code === 'INVALID_FIELD');

    // Opções cobrem todas as ativas (sem os filtros) e trazem o projeto e a história de teste.
    assert.ok(all.options.projects.some((o) => o.value === SLUG && o.n === 4));
    assert.ok(all.options.stories.some((o) => o.value === story.id && o.label === 'História do quadro' && o.n === 2));
    assert.equal(all.options.stories.at(-1)?.value, BOARD_NO_STORY);
    assert.ok(all.options.kinds.some((o) => o.value === BOARD_NO_KIND));
    assert.deepEqual(all.options.priorities.map((o) => o.value), [...all.options.priorities.map((o) => o.value)].sort());

    const unfiltered = await taskBoard(ctx.q, { limit: 1000 });
    assert.ok(unfiltered.total >= 4);
    assert.ok(unfiltered.items.some((i) => i.project_slug !== SLUG), 'sem projeto, cruza projetos');

    await assert.rejects(taskBoard(ctx.q, { project_slug: 'nao-existe-quadro', limit: 5 }), (e) => e instanceof CoreError && e.code === 'NOT_FOUND');
    await assert.rejects(taskBoard(ctx.q, { story: '00000000-0000-0000-0000-000000000000', limit: 5 }), (e) => e instanceof CoreError && e.code === 'NOT_FOUND');
    await ctx.q("SELECT set_config('app.current_account_id', $1, true)", ['00000000-0000-4000-8000-000000000000']);
    // A conta inexistente também não tem a policy obrigatória do dono: falha fechada, sem dados.
    await assert.rejects(taskBoard(ctx.q, { limit: 2 }), (e) => e instanceof CoreError && e.code === 'CONFIG_MISSING');
  });
});
