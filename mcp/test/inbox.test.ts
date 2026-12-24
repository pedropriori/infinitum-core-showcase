import './helpers/env.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { closePool } from '../src/db.ts';
import { CoreError } from '../src/harness/errors.ts';
import { listInbox, readCapture } from '../src/harness/inbox.ts';
import { withRollback } from './helpers/tx.ts';

test.after(() => closePool());

test('Inbox: paginação estável, prévia, detalhe e isolamento da conta (rollback)', () => withRollback(async ({ q, actor }) => {
  const text = 'Captura longa de teste. '.repeat(30);
  const added = await q<{ id: string }>(
    `INSERT INTO capture (account_id, kind, text, captured_by, captured_at)
     SELECT current_account(), 'text', $1, $2, '2100-01-01'::timestamptz FROM generate_series(1, 3) RETURNING id`, [text, actor.id]
  );
  const hidden = await q<{ id: string }>(
    `INSERT INTO capture (account_id, kind, text, captured_by, status)
     VALUES (current_account(), 'text', 'arquivada', $1, 'archived') RETURNING id`, [actor.id]
  );
  const first = await listInbox(q, { limit: 2 });
  const second = await listInbox(q, { limit: 1, offset: 2 });
  assert.equal(first.shown, 2);
  assert.equal(first.total, second.total);
  assert.deepEqual([...first.items, ...second.items].map((c) => c.id), added.rows.map((c) => c.id).sort());
  assert.ok(first.items.every((c) => c.text_preview?.length === 160 && c.text_chars === text.length && !('text' in c) && !('suggested' in c)));
  assert.ok(first.items.every((c) => c.captured_by !== null));
  assert.deepEqual(await listInbox(q, { limit: 2, offset: first.total }), { total: first.total, shown: 0, items: [] });
  const id = first.items[0]?.id;
  assert.ok(id);
  assert.equal((await readCapture(q, id)).text, text);
  assert.equal((await readCapture(q, hidden.rows[0]?.id ?? '')).status, 'archived');
  await assert.rejects(listInbox(q, { limit: 1, offset: 0.5 }), (e) => e instanceof CoreError && e.code === 'INVALID_FIELD');
  await assert.rejects(listInbox(q, { limit: 0 }), (e) => e instanceof CoreError && e.code === 'INVALID_FIELD');
  await q("SELECT set_config('app.current_account_id', $1, true)", ['00000000-0000-4000-8000-000000000000']);
  assert.deepEqual(await listInbox(q, { limit: 2 }), { total: 0, shown: 0, items: [] });
  await assert.rejects(readCapture(q, id), (e) => e instanceof CoreError && e.code === 'NOT_FOUND');
}));
