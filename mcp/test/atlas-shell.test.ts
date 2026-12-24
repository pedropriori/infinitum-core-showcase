import './helpers/env.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { closePool } from '../src/db.ts';
import { CoreError } from '../src/harness/errors.ts';
import { commandIndex, railCounts } from '../src/harness/rail.ts';
import { CHANGE_KINDS, changesSince, lastVisit, recordVisit } from '../src/harness/visits.ts';
import { withRollback } from './helpers/tx.ts';

test.after(() => closePool());

test('Visitas: grava a hora, lê a última e conta o que mudou depois dela (rollback)', () => withRollback(async (ctx) => {
  const { q, actor } = ctx;
  const { visited_at } = await recordVisit(ctx);
  assert.equal((await lastVisit(q, actor.id))?.getTime(), visited_at.getTime());

  // Dentro da transação now() é fixo: a captura nova fica no mesmo instante da visita, então
  // mede-se a partir de um segundo antes.
  const since = new Date(visited_at.getTime() - 1000);
  const before = await changesSince(q, since, 5);
  const cap = await q<{ id: string }>(
    `INSERT INTO capture (account_id, kind, text, captured_by) VALUES (current_account(), 'text', 'teste de visita', $1) RETURNING id`, [actor.id]
  );
  const after = await changesSince(q, since, 5);
  assert.deepEqual(after.groups.map((g) => g.kind), [...CHANGE_KINDS]);
  const captures = after.groups.find((g) => g.kind === 'captures');
  const capturesBefore = before.groups.find((g) => g.kind === 'captures');
  assert.ok(captures && capturesBefore);
  assert.equal(captures.total, capturesBefore.total + 1);
  assert.ok(captures.items.some((i) => i.id === cap.rows[0]?.id && i.title === 'teste de visita'));
  assert.equal(after.total, before.total + 1);
  assert.ok(after.groups.every((g) => g.items.length <= 5 && g.items.length <= g.total));

  const future = await changesSince(q, new Date('2100-01-01'), 5);
  assert.equal(future.total, 0);
  await assert.rejects(changesSince(q, since, 0), (e) => e instanceof CoreError && e.code === 'INVALID_FIELD');

  await q("SELECT set_config('app.current_account_id', $1, true)", ['00000000-0000-4000-8000-000000000000']);
  assert.equal(await lastVisit(q, actor.id), null);
}));

test('Rail: contagens numa ida, e a captura nova entra no Inbox (rollback)', () => withRollback(async ({ q, actor }) => {
  const before = await railCounts(q);
  assert.ok(Object.values(before).every((n) => Number.isSafeInteger(n) && n >= 0));
  await q(`INSERT INTO capture (account_id, kind, text, captured_by) VALUES (current_account(), 'text', 'rail', $1)`, [actor.id]);
  assert.equal((await railCounts(q)).inbox, before.inbox + 1);
}));

test('Paleta: índice com tarefas ativas, projetos e decisões, sem fechadas (rollback)', () => withRollback(async ({ q }) => {
  const index = await commandIndex(q, { decided_limit: 3 });
  const projects = await q<{ n: string }>(`SELECT count(*) AS n FROM project`);
  assert.equal(index.filter((e) => e.kind === 'project').length, Number(projects.rows[0]?.n));
  assert.ok(index.filter((e) => e.kind === 'task').every((e) => ['open', 'claimed', 'in_progress', 'blocked'].includes(e.status)));
  assert.ok(index.filter((e) => e.kind === 'decision' && e.status !== 'proposed').length <= 3);
  await assert.rejects(commandIndex(q, { decided_limit: 0 }), (e) => e instanceof CoreError && e.code === 'INVALID_FIELD');
}));
