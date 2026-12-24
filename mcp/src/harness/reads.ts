// Leituras sob demanda (HARNESS-SPEC-v0.2 §4.5): o brief só aponta; o corpo completo vem daqui.
import { toCount, type DecisionStatus, type Q, type SessionOutcome, type SessionState, type TaskAssignee, type TaskEstimate, type TaskKind, type TaskModelEffort, type TaskModelProfile, type TaskStatus } from './domain.ts';
import { CoreError, notFound } from './errors.ts';
import { clipText, firstLine, formatActor } from './format.ts';
import { ownerColumnsSql, taskOwner, type OwnerRow, type TaskOwner } from './owner.ts';
import { getPolicy } from './policy.ts';
import { sessionActivitySql, sessionStateSql } from './session-sql.ts';
import { projectIdBySlug } from './tasks.ts';
import { pageOffset, type PageInput } from './pagination.ts';

export { sessionActivitySql, sessionStateSql } from './session-sql.ts';

// Prévia de uma sessão em list_sessions: o digest (quando o worker da F3 existir) ou a primeira
// linha do summary v1. O texto inteiro está em read_session.
const SESSION_PREVIEW_CHARS = 160;

export interface DecisionListItem {
  id: string;
  project_slug: string | null;
  title: string;
  status: DecisionStatus;
  decided_at: Date | null;
}

export interface DecisionFull extends DecisionListItem {
  body: string;
  proposed_by: string | null;
  decided_by: string | null;
  supersedes: string | null;
  created_at: Date;
}

export interface DecisionListInput extends PageInput {
  project_slug?: string | undefined;
  status?: DecisionStatus | undefined;
  // painel pode pedir todos os projetos explicitamente; omitido preserva o escopo do MCP.
  all_projects?: boolean | undefined;
}

export async function readDecision(q: Q, decisionId: string): Promise<DecisionFull> {
  const res = await q<Omit<DecisionFull, 'proposed_by' | 'decided_by'> & {
    proposed_name: string; proposed_machine: string | null;
    decided_name: string | null; decided_machine: string | null;
  }>(
    `SELECT d.id, p.slug AS project_slug, d.title, d.status, d.body, d.supersedes, d.created_at, d.decided_at,
            pa.name AS proposed_name, pa.machine AS proposed_machine,
            da.name AS decided_name, da.machine AS decided_machine
     FROM decision d
     LEFT JOIN project p ON p.id = d.project_id
     JOIN actor pa ON pa.id = d.proposed_by
     LEFT JOIN actor da ON da.id = d.decided_by
     WHERE d.id = $1`,
    [decisionId]
  );
  const row = res.rows[0];
  if (!row) throw notFound('decision', decisionId);
  const { proposed_name, proposed_machine, decided_name, decided_machine, ...decision } = row;
  return { ...decision, proposed_by: formatActor(proposed_name, proposed_machine), decided_by: formatActor(decided_name, decided_machine) };
}

// Sem slug: só ecossistema. Com slug: projeto + ecossistema, como o brief (D-12).
export async function listDecisions(q: Q, input: DecisionListInput): Promise<{
  total: number; shown: number; items: DecisionListItem[];
}> {
  const { project_slug, status, limit, all_projects = false } = input;
  const offset = pageOffset(input);
  if (all_projects && project_slug) throw new CoreError('INVALID_FIELD', 'Escopos conflitantes.', 'use project_slug ou all_projects, não ambos.');
  const projectId = project_slug ? await projectIdBySlug(q, project_slug) : null;
  const where = `WHERE ($3::boolean OR d.project_id IS NULL OR d.project_id = $1)
       AND ($2::decision_status IS NULL OR d.status = $2::decision_status)`;
  const params = [projectId, status ?? null, all_projects];
  const count = await q<{ n: string }>(`SELECT count(*) AS n FROM decision d ${where}`, params);
  const res = await q<DecisionListItem>(
    `SELECT d.id, p.slug AS project_slug, d.title, d.status, d.decided_at
     FROM decision d LEFT JOIN project p ON p.id = d.project_id
     ${where}
     ORDER BY d.created_at DESC, d.id
     LIMIT $4 OFFSET $5`,
    [...params, limit, offset]
  );
  const total = toCount(count.rows[0]?.n);
  const items = res.rows;
  return { total, shown: items.length, items };
}

interface ActorNames {
  claimed_name: string | null;
  claimed_machine: string | null;
  created_name: string;
  created_machine: string | null;
}

export interface TaskFull {
  id: string;
  project_slug: string;
  title: string;
  kind: TaskKind | null;
  status: TaskStatus;
  priority: number;
  assignee: TaskAssignee;
  estimate: TaskEstimate | null;
  due: Date | null;
  why: string | null;
  done_when: string | null;
  next_action: string | null;
  body: string | null;
  outcome: string | null;
  links: unknown;
  source_ref: string | null;
  blocked_by: string | null;
  story_id: string | null; // história (migration 011); null = avulsa
  story_title: string | null;
  write_scope: string[] | null; // null = não declarado; [] = não escreve arquivo
  model_profile: TaskModelProfile | null;
  model_effort: TaskModelEffort | null;
  claimed_at: Date | null;
  created_at: Date;
  updated_at: Date;
  done_at: Date | null;
}

export interface SessionRef {
  id: string;
  at: Date | null;
  outcome: SessionOutcome | null;
  state: SessionState;
  actor: string | null;
}

export type TaskRead = TaskFull & { claimed_by: string | null; created_by: string | null; owner: TaskOwner | null; sessions: SessionRef[] };

// owner: quem está com a task — conversa, estado, se está ativa (migration 008);
// em task fechada é o histórico de quem estava com ela. null = ninguém.
export async function readTask(
  q: Q,
  taskId: string
): Promise<TaskRead> {
  const res = await q<TaskFull & ActorNames & OwnerRow & { project_id: string }>(
    `SELECT t.id, p.slug AS project_slug, t.project_id, t.title, t.kind, t.status, t.priority, t.assignee, t.estimate, t.due,
            t.why, t.done_when, t.next_action, t.body, t.outcome, t.links, t.source_ref, t.blocked_by,
            t.story_id, st.title AS story_title, t.write_scope, t.model_profile, t.model_effort,
            ${ownerColumnsSql('os', 'ca')}, t.claimed_at,
            cr.name AS created_name, cr.machine AS created_machine,
            t.created_at, t.updated_at, t.done_at
     FROM task t
     JOIN project p ON p.id = t.project_id
     JOIN actor cr ON cr.id = t.created_by
     LEFT JOIN story st ON st.id = t.story_id
     LEFT JOIN actor ca ON ca.id = t.claimed_by
     LEFT JOIN session os ON os.id = t.claimed_session
     WHERE t.id = $1`,
    [taskId]
  );
  const row = res.rows[0];
  if (!row) throw notFound('task', taskId);
  const { claimed_name, claimed_machine, created_name, created_machine, owner_session, owner_client, owner_conversation, owner_state, owner_idle_minutes, project_id, ...task } = row;
  const owner = taskOwner(
    { claimed_name, claimed_machine, owner_session, owner_client, owner_conversation, owner_state, owner_idle_minutes },
    await getPolicy(q, 'TASK_OWNER_ACTIVE_MINUTES', project_id)
  );
  const sessions = await q<{ id: string; at: Date | null; outcome: SessionOutcome | null; state: SessionState; name: string; machine: string | null }>(
    `SELECT s.id, ${sessionActivitySql('s')} AS at, s.outcome, ${sessionStateSql('s')} AS state, a.name, a.machine
     FROM session s JOIN actor a ON a.id = s.actor_id
     WHERE $1 = ANY(s.tasks_touched) OR COALESCE($2::jsonb->'sessions', '[]'::jsonb) ? s.id::text
     ORDER BY at DESC NULLS LAST`,
    [taskId, JSON.stringify(task.links)]
  );
  return {
    ...task,
    claimed_by: formatActor(claimed_name, claimed_machine),
    created_by: formatActor(created_name, created_machine),
    owner,
    sessions: sessions.rows.map((s) => ({ id: s.id, at: s.at, outcome: s.outcome, state: s.state, actor: formatActor(s.name, s.machine) })),
  };
}

// read_task compacto (relatório 2026-10-06 §7.2): body, outcome e sessions eram 60% das respostas.
// Padrão: o que serve para agir (why, done_when, next_action, links, dono, história), body até
// READ_BODY_MAX_CHARS e as READ_SESSIONS_SHOWN sessões mais recentes com o total. fields acrescenta:
// 'body' (inteiro), 'outcome', 'sessions' (todas), 'meta' (origem, estimativa, autores, datas); '*' é a
// task inteira, no formato de antes.
export const TASK_READ_FIELDS = ['body', 'outcome', 'sessions', 'meta', '*'] as const;
export type TaskReadField = (typeof TASK_READ_FIELDS)[number];
const READ_BODY_MAX_CHARS = 4000;
const READ_SESSIONS_SHOWN = 3;
// Teto do lote: 33 de 105 read_task vinham logo depois de outro read_task.
export const READ_TASKS_MAX = 10;

export interface TaskView {
  id: string;
  project_slug: string;
  title: string;
  kind: TaskKind | null;
  status: TaskStatus;
  priority: number;
  assignee: TaskAssignee;
  due: Date | null;
  why: string | null;
  done_when: string | null;
  next_action: string | null;
  links: unknown;
  story_id: string | null;
  story_title: string | null;
  write_scope: string[] | null;
  model_profile: TaskModelProfile | null;
  model_effort: TaskModelEffort | null;
  owner: TaskOwner | null;
  body: string | null;
  body_truncated?: { chars: number; hint: string };
  outcome?: string | null;
  // outcome fora do padrão: só o tamanho, para o agente saber se vale pedir
  outcome_chars?: number;
  sessions: SessionRef[];
  sessions_total: number;
  meta?: Pick<TaskFull, 'source_ref' | 'estimate' | 'blocked_by' | 'claimed_at' | 'created_at' | 'updated_at' | 'done_at'> & {
    claimed_by: string | null;
    created_by: string | null;
  };
}

export function taskView(task: TaskRead, fields: readonly TaskReadField[] = []): TaskView | TaskRead {
  if (fields.includes('*')) return task;
  const { body, outcome, sessions, source_ref, estimate, blocked_by, claimed_at, created_at, updated_at, done_at, claimed_by, created_by, ...rest } = task;
  const clipped = fields.includes('body') ? clipText(body, Number.POSITIVE_INFINITY) : clipText(body, READ_BODY_MAX_CHARS);
  return {
    ...rest,
    body: clipped.text,
    ...(clipped.truncated ? { body_truncated: { chars: clipped.chars, hint: "read_task com fields: ['body'] traz inteiro" } } : {}),
    ...(fields.includes('outcome') ? { outcome } : outcome ? { outcome_chars: outcome.length } : {}),
    sessions: fields.includes('sessions') ? sessions : sessions.slice(0, READ_SESSIONS_SHOWN),
    sessions_total: sessions.length,
    ...(fields.includes('meta') ? { meta: { source_ref, estimate, blocked_by, claimed_at, created_at, updated_at, done_at, claimed_by, created_by } } : {}),
  };
}

// Uma task (task_id) ou até READ_TASKS_MAX numa chamada (task_ids), na ordem pedida.
export async function readTasks(
  q: Q,
  { task_id, task_ids, fields }: { task_id?: string | undefined; task_ids?: string[] | undefined; fields?: readonly TaskReadField[] | undefined }
): Promise<TaskView | TaskRead | { tasks: (TaskView | TaskRead)[] }> {
  if ((task_id === undefined) === (task_ids === undefined)) {
    throw new CoreError('INVALID_FIELD', 'read_task pede task_id ou task_ids (um dos dois).', `task_id para uma task; task_ids para até ${READ_TASKS_MAX}.`);
  }
  if (task_id !== undefined) return taskView(await readTask(q, task_id), fields);
  const ids = [...new Set(task_ids)];
  if (ids.length === 0 || ids.length > READ_TASKS_MAX) {
    throw new CoreError('INVALID_FIELD', `task_ids com ${ids.length} ids distintos.`, `passe de 1 a ${READ_TASKS_MAX}; para mais, list_tasks.`);
  }
  const tasks: (TaskView | TaskRead)[] = [];
  for (const id of ids) tasks.push(taskView(await readTask(q, id), fields));
  return { tasks };
}

export interface SessionFull {
  id: string;
  project_slug: string | null;
  client: string | null;
  conversation_id: string | null;
  harness_version: string | null;
  started_at: Date;
  ended_at: Date | null;
  checkpoint_at: Date | null;
  last_seen_at: Date | null; // último sinal de vida (hook ou claim_task; migration 008)
  state: SessionState;
  outcome: SessionOutcome | null;
  open_questions: string[];
  notes_ref: string | null;
  summary: string | null;
  left_off: string | null;
  digest: string | null;
  tasks_touched: string[];
  facts: unknown;
  usage: unknown;
  cost_usd: string | null; // numeric volta como string do pg: sem perda de precisão
  resumable_score: string | null;
}

export async function readSession(q: Q, sessionId: string): Promise<SessionFull & { actor: string | null }> {
  const res = await q<SessionFull & { actor_name: string; actor_machine: string | null }>(
    `SELECT s.id, p.slug AS project_slug, a.name AS actor_name, a.machine AS actor_machine,
            s.client, s.conversation_id, s.harness_version, s.started_at, s.ended_at, s.checkpoint_at, s.last_seen_at,
            ${sessionStateSql('s')} AS state, s.outcome, s.open_questions, s.notes_ref, s.summary, s.left_off, s.digest, s.tasks_touched,
            s.facts, s.usage, s.cost_usd, s.resumable_score
     FROM session s
     JOIN actor a ON a.id = s.actor_id
     LEFT JOIN project p ON p.id = s.project_id
     WHERE s.id = $1`,
    [sessionId]
  );
  const row = res.rows[0];
  if (!row) throw notFound('session', sessionId);
  const { actor_name, actor_machine, ...session } = row;
  return { ...session, actor: formatActor(actor_name, actor_machine) };
}

export interface SessionListItem {
  id: string;
  at: Date;
  actor: string | null;
  client: string | null;
  outcome: SessionOutcome | null;
  state: SessionState;
  open_questions: number;
  preview: string | null;
}

// project_slug omitido = sessões transversais (project_id NULL), nunca "todas": o escopo é
// sempre explícito (D-12).
export async function listSessions(
  q: Q,
  { project_slug, limit, before }: { project_slug?: string | undefined; limit: number; before?: string | undefined }
): Promise<SessionListItem[]> {
  const projectId = project_slug ? await projectIdBySlug(q, project_slug) : null;
  const res = await q<{
    id: string;
    at: Date;
    client: string | null;
    outcome: SessionOutcome | null;
    state: SessionState;
    open_questions: number;
    digest: string | null;
    summary: string | null;
    name: string;
    machine: string | null;
  }>(
    `SELECT s.id, ${sessionActivitySql('s')} AS at, s.client, s.outcome, ${sessionStateSql('s')} AS state,
            cardinality(s.open_questions) AS open_questions, s.digest, s.summary, a.name, a.machine
     FROM session s JOIN actor a ON a.id = s.actor_id
     WHERE s.project_id IS NOT DISTINCT FROM $1 AND ${sessionActivitySql('s')} IS NOT NULL
       AND ($2::timestamptz IS NULL OR ${sessionActivitySql('s')} < $2::timestamptz)
     ORDER BY at DESC
     LIMIT $3`,
    [projectId, before ?? null, limit]
  );
  return res.rows.map((s) => ({
    id: s.id,
    at: s.at,
    actor: formatActor(s.name, s.machine),
    client: s.client,
    outcome: s.outcome,
    state: s.state,
    open_questions: s.open_questions,
    preview: s.digest ?? firstLine(s.summary, SESSION_PREVIEW_CHARS),
  }));
}
