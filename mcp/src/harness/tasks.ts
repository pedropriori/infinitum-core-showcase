// Tasks v2 (HARNESS-SPEC-v0.2 §5): criação com DoR, atualização com DoD, busca para não duplicar.
// Toda função recebe ctx = { q, actor }: q é a função de query (db.query no servidor, cliente em
// transação nos testes); actor é a linha resolvida de `actor`.
import {
  toCount,
  type Conversation,
  type Ctx,
  type Q,
  type TaskAssignee,
  type TaskDraft,
  type TaskKind,
  type TaskLane,
  type TaskModelEffort,
  type TaskModelProfile,
  type TaskStatus,
} from './domain.ts';
import { fromDatabaseError, HarnessError, notFound } from './errors.ts';
import { ownerActiveMinutes, ownerCheck, ownerColumnsSql, taskOwner, type OwnerRow } from './owner.ts';
import { getPolicy } from './policy.ts';
import { assertTaskDone, assertTaskReady, taskUpdateProblems } from './validate.ts';

export const OPEN_STATUSES: readonly TaskStatus[] = ['open', 'claimed', 'in_progress', 'blocked'];

// Quadrante derivado sobre uma linha da task_flow `f`: p1 com prazo em até 7 dias
// ou que segura outra = agora; p1 sem isso = agende; p2/p3 com prazo = delegue; p3 sem prazo =
// algum_dia; p2 sem prazo fica sem quadrante (null).
export function quadrantSql(f: string): string {
  return `CASE WHEN ${f}.priority = 1 AND (${f}.due <= current_date + 7 OR ${f}.blocks_open > 0) THEN 'agora'
               WHEN ${f}.priority = 1 THEN 'agende'
               WHEN ${f}.due IS NOT NULL THEN 'delegue'
               WHEN ${f}.priority = 3 THEN 'algum_dia' END`;
}

// p1 prontas do projeto (abertas, sem dependência pendente). O teto (policy PRIORITY_LIMITS) só
// avisa no brief, nunca recusa.
export async function readyP1Count(q: Q, projectId: string): Promise<number> {
  const res = await q<{ n: string }>(
    `SELECT count(*) AS n FROM task_flow WHERE project_id = $1 AND priority = 1 AND lane <> 'waiting'`,
    [projectId]
  );
  return toCount(res.rows[0]?.n);
}

export async function projectIdBySlug(q: Q, slug: string): Promise<string> {
  const res = await q<{ id: string }>(`SELECT id FROM project WHERE slug = $1`, [slug]);
  const row = res.rows[0];
  if (!row) throw notFound('project', slug);
  return row.id;
}

export interface InsertedTask {
  id: string;
  title: string;
  status: TaskStatus;
  priority: number;
  kind: TaskKind;
  assignee: TaskAssignee;
  created_at: Date;
}

// Insere sem validar: quem chama já passou pelo DoR (createTask, checkpoint).
// Recusa do banco (história inexistente, write_scope inválido, esforço sem perfil) volta traduzida.
export async function insertTask({ q, actor }: Ctx, projectId: string, draft: TaskDraft): Promise<InsertedTask> {
  const res = await q<InsertedTask>(
    `INSERT INTO task (account_id, project_id, title, body, priority, created_by, source_ref, blocked_by,
                       kind, why, done_when, next_action, links, assignee, estimate, due,
                       story_id, write_scope, model_profile, model_effort)
     VALUES (current_account(), $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15,
             $16, $17::text[], $18::task_model_profile, $19::task_model_effort)
     RETURNING id, title, status, priority, kind, assignee, created_at`,
    [
      projectId,
      draft.title,
      draft.body ?? null,
      draft.priority ?? 2,
      actor.id,
      draft.source_ref ?? null,
      draft.blocked_by ?? null,
      draft.kind,
      draft.why,
      draft.done_when ?? null,
      draft.next_action,
      JSON.stringify(draft.links ?? {}),
      draft.assignee ?? 'agent',
      draft.estimate ?? null,
      draft.due ?? null,
      draft.story_id ?? null,
      draft.write_scope ?? null,
      draft.model_profile ?? null,
      draft.model_effort ?? null,
    ]
  ).catch((e: unknown) => {
    throw fromDatabaseError(e) ?? e;
  });
  const row = res.rows[0];
  if (!row) throw new Error('INSERT sem RETURNING — RLS/account errado');
  return row;
}

// Task aberta com o mesmo título no projeto (e, se dado, o mesmo assignee): base da regra
// "não duplica" do checkpoint.
export async function findOpenTaskByTitle(
  q: Q,
  projectId: string,
  title: string,
  assignee: TaskAssignee | null
): Promise<{ id: string; title: string } | null> {
  const res = await q<{ id: string; title: string }>(
    `SELECT id, title FROM task
     WHERE project_id = $1 AND title = $2 AND status = ANY($3::task_status[])
       AND ($4::task_assignee IS NULL OR assignee = $4::task_assignee)
     ORDER BY created_at
     LIMIT 1`,
    [projectId, title, OPEN_STATUSES, assignee]
  );
  return res.rows[0] ?? null;
}

// Acrescenta uma sessão em links.sessions de uma task reaproveitada, sem repetir.
export async function linkSession(q: Q, taskId: string, sessionId: string): Promise<void> {
  await q(
    `UPDATE task
     SET links = jsonb_set(links, '{sessions}',
                 COALESCE(links->'sessions', '[]'::jsonb) || to_jsonb($2::text)),
         updated_at = now()
     WHERE id = $1 AND NOT COALESCE(links->'sessions', '[]'::jsonb) ? $2::text`,
    [taskId, sessionId]
  );
}

export async function createTask(ctx: Ctx, input: TaskDraft & { project_slug: string }): Promise<InsertedTask & { project_slug: string }> {
  const projectId = await projectIdBySlug(ctx.q, input.project_slug);
  const limits = await getPolicy(ctx.q, 'TASK_LIMITS', projectId);
  assertTaskReady(input, limits);
  const row = await insertTask(ctx, projectId, input);
  return { ...row, project_slug: input.project_slug };
}

// Progresso (status, body, next_action, outcome, história, write_scope, perfil de modelo) e
// planejamento (assignee, priority, due, available_at, why, done_when, dependências).
// Datas: 'YYYY-MM-DD'; null limpa. A forma de write_scope e o par perfil/esforço são do banco (011).
export interface TaskProgress {
  task_id: string;
  status?: 'in_progress' | 'blocked' | 'done' | 'cancelled' | undefined;
  body?: string | undefined;
  next_action?: string | undefined;
  outcome?: string | undefined;
  story_id?: string | null | undefined;
  write_scope?: string[] | null | undefined;
  model_profile?: TaskModelProfile | null | undefined;
  model_effort?: TaskModelEffort | null | undefined;
}

export interface TaskUpdate extends TaskProgress {
  assignee?: TaskAssignee | undefined;
  priority?: number | undefined;
  due?: string | null | undefined;
  available_at?: string | null | undefined;
  why?: string | undefined;
  done_when?: string | undefined;
  depends_on_add?: string[] | undefined;
  depends_on_remove?: string[] | undefined;
}

export interface UpdatedTask {
  id: string;
  title: string;
  status: TaskStatus;
  assignee: TaskAssignee;
  next_action: string | null;
  outcome: string | null;
  priority: number;
  due: string | null;
  available_at: string | null;
  story_id: string | null;
  write_scope: string[] | null;
  model_profile: TaskModelProfile | null;
  model_effort: TaskModelEffort | null;
  // raia da view task_flow (migration 007); null para task fechada
  lane: TaskLane | null;
  pending_on: string[];
  changed: string[];
  // outra conversa ativa está com a task: gravado assim mesmo, só avisa
  warning: string | null;
}

// Colunas simples que update_task edita; valor anterior vai no event task.edited.
const EDITABLE = [
  'status', 'body', 'next_action', 'outcome', 'assignee', 'priority', 'due', 'available_at', 'why', 'done_when',
  'story_id', 'write_scope', 'model_profile', 'model_effort',
] as const;
type Editable = (typeof EDITABLE)[number];
type EditableValue = string | number | string[] | null;
type EditableRow = Record<Editable, EditableValue>;
const CASTS: Partial<Record<Editable, string>> = {
  status: '::task_status',
  assignee: '::task_assignee',
  priority: '::smallint',
  due: '::date',
  available_at: '::date',
  story_id: '::uuid',
  write_scope: '::text[]',
  model_profile: '::task_model_profile',
  model_effort: '::task_model_effort',
};

// write_scope é array: igualdade por valor, na ordem gravada.
function sameValue(a: EditableValue, b: EditableValue): boolean {
  return Array.isArray(a) || Array.isArray(b) ? JSON.stringify(a) === JSON.stringify(b) : a === b;
}

// ctx.conversation (opcional) entra no event task.edited; o checkpoint passa a conversa dele.
// `label` prefixa os problemas do G7 quando várias tasks são atualizadas juntas (task_updates[i]).
export async function updateTask(
  ctx: Ctx & { conversation?: Conversation | undefined },
  input: TaskUpdate,
  label?: string
): Promise<UpdatedTask> {
  const { q, actor } = ctx;
  const { task_id } = input;
  // FOR UPDATE: o dono lido no ownerCheck, a escrita e o task.edited valem para a mesma reserva; um
  // take_over/release simultâneo espera este COMMIT (trava curta, não reserva — revisão F2).
  const current = await q<EditableRow & { project_id: string; kind: TaskKind | null; blocked_by: string | null }>(
    `SELECT project_id, kind, blocked_by, status::text AS status, body, next_action, outcome, assignee::text AS assignee, priority,
            to_char(due, 'YYYY-MM-DD') AS due, to_char(available_at, 'YYYY-MM-DD') AS available_at, why, done_when,
            story_id, write_scope, model_profile::text AS model_profile, model_effort::text AS model_effort
     FROM task WHERE id = $1 FOR UPDATE`,
    [task_id]
  );
  const before = current.rows[0];
  if (!before) throw notFound('task', task_id);

  // O grafo de transições (open → claimed → in_progress → done …) é do banco: trigger da migration
  // 006, que vale para todo escritor (MCP, painel, scripts). A recusa volta como INVALID_TRANSITION.
  const problems = taskUpdateProblems(input, before.kind, await getPolicy(q, 'TASK_LIMITS', before.project_id), label);
  if (problems.length) throw new HarnessError('G7 (update_task)', problems, 'task');
  if (input.status === 'done') assertTaskDone(input.outcome ?? (typeof before.outcome === 'string' ? before.outcome : ''), label);
  const wanted: Partial<Record<Editable, EditableValue>> = {};
  for (const field of EDITABLE) {
    const value = input[field];
    if (value !== undefined) wanted[field] = value;
  }
  const changed: string[] = EDITABLE.filter((f) => {
    const value = wanted[f];
    return value !== undefined && !sameValue(value, before[f]);
  });
  // Reserva sem trava: outra conversa ativa com a task gera aviso, nunca recusa.
  const owner = await ownerCheck(q, task_id, ctx.conversation);

  const sets = ['updated_at = now()'];
  const params: unknown[] = [];
  for (const field of EDITABLE) {
    if (!(field in wanted)) continue;
    params.push(wanted[field]);
    sets.push(`${field} = $${params.length}${CASTS[field] ?? ''}`);
  }
  if (input.status === 'done') sets.push('done_at = now()');
  params.push(task_id);

  try {
    await q(`UPDATE task SET ${sets.join(', ')} WHERE id = $${params.length}`, params);
    const added = await addDependencies(q, task_id, input.depends_on_add ?? [], actor.id);
    const removed = await removeDependencies(q, task_id, input.depends_on_remove ?? [], before.blocked_by);
    if (added.length) changed.push('depends_on_add');
    if (removed.length) changed.push('depends_on_remove');
    if (changed.length) {
      const prior = Object.fromEntries(changed.filter((f): f is Editable => (EDITABLE as readonly string[]).includes(f)).map((f) => [f, before[f]]));
      await q(
        `INSERT INTO event (account_id, actor_id, verb, subject_kind, subject_id, payload)
         VALUES (current_account(), $1, 'task.edited', 'task', $2, $3)`,
        [
          actor.id,
          task_id,
          JSON.stringify({
            changed,
            before: prior,
            after: Object.fromEntries(changed.filter((f): f is Editable => (EDITABLE as readonly string[]).includes(f)).map((f) => [f, wanted[f]])),
            client: ctx.conversation?.client ?? null,
            depends_on_added: added,
            depends_on_removed: removed,
            conversation_id: ctx.conversation?.conversationId ?? null,
            owner_session: owner.owner_session,
            owner_warned: owner.warning !== null,
          }),
        ]
      );
    }
  } catch (e) {
    throw fromDatabaseError(e) ?? e;
  }

  const res = await q<Omit<UpdatedTask, 'changed' | 'warning'>>(
    `SELECT t.id, t.title, t.status, t.assignee, t.next_action, t.outcome, t.priority,
            to_char(t.due, 'YYYY-MM-DD') AS due, to_char(t.available_at, 'YYYY-MM-DD') AS available_at,
            t.story_id, t.write_scope, t.model_profile, t.model_effort, f.lane, COALESCE(f.pending_on, '{}'::uuid[]) AS pending_on
     FROM task t LEFT JOIN task_flow f ON f.id = t.id
     WHERE t.id = $1`,
    [task_id]
  );
  const updated = res.rows[0];
  if (!updated) throw notFound('task', task_id);
  return { ...updated, changed, warning: owner.warning };
}

// Resposta sem eco (relatório 2026-10-06 §7.3): o agente acabou de mandar next_action e outcome, não
// precisa deles de volta. verbose:true no update_task devolve o UpdatedTask inteiro.
export interface CompactTaskUpdate {
  id: string;
  status: TaskStatus;
  lane: TaskLane | null;
  changed: string[];
  warning?: string;
}

export function compactTaskUpdate({ id, status, lane, changed, warning }: Pick<UpdatedTask, 'id' | 'status' | 'lane' | 'changed' | 'warning'>): CompactTaskUpdate {
  return { id, status, lane, changed, ...(warning ? { warning } : {}) };
}

// Dependências novas (task_dependency, migration 007): o banco recusa ciclo (DB_REJECTED).
async function addDependencies(q: Q, taskId: string, ids: string[], actorId: string): Promise<string[]> {
  if (ids.length === 0) return [];
  const found = await q<{ id: string }>(`SELECT id FROM task WHERE id = ANY($1::uuid[])`, [ids]);
  const missing = ids.filter((id) => !found.rows.some((r) => r.id === id));
  const [firstMissing] = missing;
  if (firstMissing) throw notFound('task', firstMissing);
  const res = await q<{ depends_on: string }>(
    `INSERT INTO task_dependency (account_id, task_id, depends_on, created_by)
     SELECT current_account(), $1, d, $3 FROM unnest($2::uuid[]) AS d
     ON CONFLICT (task_id, depends_on) DO NOTHING
     RETURNING depends_on`,
    [taskId, ids, actorId]
  );
  return res.rows.map((r) => r.depends_on);
}

// Remover libera (trigger da 007 emite task.unblocked se não sobrar pendência). Se a removida é o
// blocked_by legado, ele é limpo junto — senão blocked_by apontaria para dependência que não existe.
async function removeDependencies(q: Q, taskId: string, ids: string[], blockedBy: string | null): Promise<string[]> {
  if (ids.length === 0) return [];
  const res = await q<{ depends_on: string }>(
    `DELETE FROM task_dependency WHERE task_id = $1 AND depends_on = ANY($2::uuid[]) RETURNING depends_on`,
    [taskId, ids]
  );
  if (blockedBy && ids.includes(blockedBy)) await q(`UPDATE task SET blocked_by = NULL WHERE id = $1`, [taskId]);
  return res.rows.map((r) => r.depends_on);
}

// Filtro de status do list_tasks (relatório 2026-10-06 §7.2): 'active' é o padrão, porque a lista sem
// filtro trazia 38% de tasks fechadas.
export const TASK_STATUS_FILTERS = ['active', 'closed', 'all'] as const;
export type TaskStatusFilter = (typeof TASK_STATUS_FILTERS)[number] | TaskStatus | TaskStatus[];
const CLOSED_STATUSES: readonly TaskStatus[] = ['done', 'cancelled'];

export function statusesFor(filter: TaskStatusFilter | undefined): readonly TaskStatus[] {
  if (filter === undefined || filter === 'active') return OPEN_STATUSES;
  if (filter === 'closed') return CLOSED_STATUSES;
  if (filter === 'all') return [...OPEN_STATUSES, ...CLOSED_STATUSES];
  return Array.isArray(filter) ? filter : [filter];
}

// Onde a task está, numa palavra: a raia (task_flow) para a aberta que ninguém pegou, o status para a
// que alguém tem ou que fechou. Mesmo rótulo do brief.
export const TASK_LANE_LABEL: Record<Exclude<TaskLane, 'doing'>, string> = { ready: 'pronta', human: 'humano', waiting: 'esperando', later: 'depois' };

export interface TaskListItem {
  id: string;
  title: string;
  status: TaskStatus;
  // raia da view task_flow (migration 007); null para task fechada
  lane: TaskLane | null;
  priority: number;
  kind: TaskKind | null;
  assignee: TaskAssignee;
  next_action: string | null;
  blocked_by: string | null;
  claimed_by: string | null;
  // conversa com a task (migration 008): "<cliente>:<conv> · estado · ativa|parada há N"; null = ninguém
  owner: string | null;
}

export interface TaskList {
  total: number;
  shown: number;
  items: TaskListItem[];
  note: string | null;
}

export interface TaskListInput {
  project_slug: string;
  status?: TaskStatusFilter | undefined;
  limit: number;
}

// Lista sem corpo (corpo em read_task), com teto: o total diz quanto ficou de fora. Abertas primeiro
// (prioridade, idade); fechadas depois, a mais recente primeiro.
export async function listTasks(q: Q, { project_slug, status, limit }: TaskListInput): Promise<TaskList> {
  const projectId = await projectIdBySlug(q, project_slug);
  const activeMinutes = await ownerActiveMinutes(q, projectId);
  const res = await q<Omit<TaskListItem, 'claimed_by' | 'owner'> & OwnerRow & { total: string }>(
    `SELECT t.id, t.title, t.status, f.lane, t.priority, t.kind, t.assignee, t.next_action, t.blocked_by,
            ${ownerColumnsSql('s', 'a')}, count(*) OVER () AS total
     FROM task t LEFT JOIN task_flow f ON f.id = t.id
       LEFT JOIN actor a ON a.id = t.claimed_by LEFT JOIN session s ON s.id = t.claimed_session
     WHERE t.project_id = $1 AND t.status = ANY($2::task_status[])
     ORDER BY t.status = ANY($4::task_status[]) DESC,
              CASE WHEN t.status = ANY($4::task_status[]) THEN t.priority END ASC,
              CASE WHEN t.status = ANY($4::task_status[]) THEN t.created_at END ASC,
              COALESCE(t.done_at, t.updated_at) DESC, t.id
     LIMIT $3`,
    [projectId, statusesFor(status), limit, OPEN_STATUSES]
  );
  const total = toCount(res.rows[0]?.total);
  const items = res.rows.map(
    ({ claimed_name, claimed_machine, owner_session, owner_client, owner_conversation, owner_state, owner_idle_minutes, total: _total, ...t }) => {
      const owner = taskOwner({ claimed_name, claimed_machine, owner_session, owner_client, owner_conversation, owner_state, owner_idle_minutes }, activeMinutes);
      // Task fechada guarda o dono como histórico; na lista só importa quem está com a aberta.
      const holding = OPEN_STATUSES.includes(t.status) ? (owner?.label ?? null) : null;
      return { ...t, claimed_by: owner?.actor ?? null, owner: holding };
    }
  );
  return {
    total,
    shown: items.length,
    items,
    note: items.length < total ? `mostrando ${items.length} de ${total}; filtre por status ou aumente limit` : null,
  };
}

export const TASK_LIST_FIELDS = ['next_action'] as const;
export type TaskListField = (typeof TASK_LIST_FIELDS)[number];

// Saída padrão do list_tasks: uma linha por task (~110 car. contra ~352 do item JSON), com cabeçalho
// de total. fields: ['next_action'] acrescenta a próxima ação na linha.
export function taskListLines(list: TaskList, { status, fields = [] }: { status?: TaskStatusFilter | undefined; fields?: readonly TaskListField[] | undefined }): string {
  const filter = Array.isArray(status) ? status.join(',') : (status ?? 'active');
  const head = `tasks ${filter}: ${list.shown} de ${list.total}${list.note ? ' (filtre por status ou aumente limit)' : ''}`;
  const lines = list.items.map((t) => {
    const where = t.lane && t.lane !== 'doing' ? TASK_LANE_LABEL[t.lane] : t.status;
    const parts = [`${t.id} p${t.priority} ${where} ${t.kind ?? 'sem-kind'}${t.assignee === 'human' ? ' HUMANO' : ''} · ${t.title}`];
    if (t.owner) parts.push(`dono: ${t.owner}`);
    if (fields.includes('next_action') && t.next_action) parts.push(`próxima: ${t.next_action}`);
    return parts.join(' · ');
  });
  return [head, ...lines].join('\n');
}
