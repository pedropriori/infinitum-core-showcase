// Página da task no painel: leitura integral, relações e histórico paginado na mesma conta.
import { toCount, type ConversationCtx, type Q, type TaskStatus } from './domain.ts';
import { CoreError, notFound } from './errors.ts';
import { formatActor } from './format.ts';
import { pageOffset, type PageInput } from './pagination.ts';
import { readTask, type TaskRead } from './reads.ts';
import { updateTask, type TaskUpdate, type UpdatedTask } from './tasks.ts';

export interface TaskRelation {
  id: string;
  title: string;
  status: TaskStatus;
  project_slug: string;
}

export interface TaskEvent {
  id: string;
  verb: string;
  occurred_at: Date;
  actor: string | null;
  payload: unknown;
}

export interface TaskDetail {
  version: string;
  task: TaskRead;
  depends_on: TaskRelation[];
  holds: TaskRelation[];
  history: { total: number; shown: number; items: TaskEvent[] };
}

export async function readTaskDetail(q: Q, taskId: string, page: PageInput): Promise<TaskDetail> {
  const offset = pageOffset(page);
  // Versão com precisão do banco, antes de ler os campos: mudança concorrente causa recusa,
  // mesmo que aconteça entre consultas da transação READ COMMITTED do consumidor.
  const version = await q<{ version: string }>(`SELECT extract(epoch FROM updated_at)::text AS version FROM task WHERE id = $1`, [taskId]);
  const versionRow = version.rows[0];
  if (!versionRow) throw notFound('task', taskId);
  const task = await readTask(q, taskId); // NOT_FOUND antes das relações; RLS em todas as consultas.
  const relations = await q<TaskRelation & { direction: 'depends_on' | 'holds' }>(
    `WITH relations AS (
       SELECT depends_on AS id, 'depends_on' AS direction FROM task_dependency WHERE task_id = $1
       UNION SELECT blocked_by, 'depends_on' FROM task WHERE id = $1 AND blocked_by IS NOT NULL
       UNION SELECT task_id, 'holds' FROM task_dependency WHERE depends_on = $1
       UNION SELECT id, 'holds' FROM task WHERE blocked_by = $1
     )
     SELECT t.id, t.title, t.status, p.slug AS project_slug, r.direction
     FROM relations r JOIN task t ON t.id = r.id JOIN project p ON p.id = t.project_id
     ORDER BY t.title, t.id`, [taskId]
  );
  const count = await q<{ n: string }>(
    `SELECT count(*) AS n FROM event WHERE subject_kind = 'task' AND subject_id = $1 AND verb LIKE 'task.%'`, [taskId]
  );
  const events = await q<Omit<TaskEvent, 'actor'> & { actor_name: string | null; actor_machine: string | null }>(
    `SELECT e.id, e.verb, e.occurred_at, e.payload, a.name AS actor_name, a.machine AS actor_machine
     FROM event e LEFT JOIN actor a ON a.id = e.actor_id
     WHERE e.subject_kind = 'task' AND e.subject_id = $1 AND e.verb LIKE 'task.%'
     ORDER BY e.occurred_at DESC, e.id LIMIT $2 OFFSET $3`, [taskId, page.limit, offset]
  );
  const items = events.rows.map(({ actor_name, actor_machine, ...event }) => ({
    ...event, actor: formatActor(actor_name, actor_machine),
  }));
  const select = (direction: 'depends_on' | 'holds') => relations.rows
    .filter((r) => r.direction === direction).map(({ direction: _direction, ...r }) => r);
  return { version: versionRow.version, task, depends_on: select('depends_on'), holds: select('holds'),
    history: { total: toCount(count.rows[0]?.n), shown: items.length, items } };
}

// A página edita um snapshot. Não transforma um formulário antigo em uma atualização nova.
export async function editTaskDetail(ctx: ConversationCtx, input: {
  task_id: string;
  version: string;
  changes: Pick<TaskUpdate, 'body' | 'why' | 'done_when' | 'next_action' | 'outcome' | 'status' | 'depends_on_add' | 'depends_on_remove'>;
}): Promise<UpdatedTask> {
  const current = await ctx.q<{ version: string }>(
    `SELECT extract(epoch FROM updated_at)::text AS version FROM task WHERE id = $1 FOR UPDATE`, [input.task_id]
  );
  const row = current.rows[0];
  if (!row) throw notFound('task', input.task_id);
  if (row.version !== input.version) throw new CoreError('DB_REJECTED',
    'A task mudou desde que você abriu a página. Nada foi gravado.',
    'Seu rascunho deve ser preservado. Releia o contrato atual e compare antes de reaplicar a edição.');
  return updateTask(ctx, { ...input.changes, task_id: input.task_id });
}
