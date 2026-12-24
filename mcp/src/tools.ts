// Adaptador MCP → biblioteca harness (mcp/src/harness). A política (tetos, DoR/DoD, brief) mora
// na biblioteca, para o hook da F1.3 usar a mesma; aqui só se monta o contexto de cada chamada.
import { resolveActor } from './actor.ts';
import { query, withTransaction } from './db.ts';
import { readDocument as readDocumentFile, type DocumentRead } from './documents.ts';
import { loadConfig } from './hook/config.ts';
import { buildBrief } from './harness/brief.ts';
import { triageCapture as harnessTriageCapture, type CaptureTriage } from './harness/captures.ts';
import { needHuman as harnessNeedHuman } from './harness/human.ts';
import {
  acceptDecision as acceptDecisionTx,
  proposeDecision as harnessProposeDecision,
  type AcceptDecisionInput,
  type DecisionProposal,
} from './harness/decisions.ts';
import {
  checkpoint as harnessCheckpoint,
  compactCheckpoint,
  recordSessionCompat,
  type CheckpointInput,
  type CheckpointResult,
  type CompactCheckpoint,
  type RecordSessionInput,
} from './harness/checkpoint.ts';
import { toCount, type CaptureKind, type ConversationCtx, type TaskDraft } from './harness/domain.ts';
import { notFound } from './harness/errors.ts';
import { formatActor } from './harness/format.ts';
import { resolveInputIds as harnessResolveInputIds } from './harness/ids.ts';
import {
  createProject as harnessCreateProject,
  moveTask as harnessMoveTask,
  updateProject as harnessUpdateProject,
  type ProjectDraft,
  type ProjectUpdate,
  type TaskMove,
} from './harness/projects.ts';
import { claimTask as harnessClaimTask, releaseTask as harnessReleaseTask } from './harness/owner.ts';
import * as reads from './harness/reads.ts';
import * as stories from './harness/stories.ts';
import * as harnessTasks from './harness/tasks.ts';
import { serverState } from './serverState.ts';

// Conversa deste processo; o cliente pode informar o id real da conversa (hook da F1.3).
async function conversationCtx(conversationId: string | undefined): Promise<Omit<ConversationCtx, 'q'>> {
  const actor = await resolveActor();
  return {
    actor,
    conversation: {
      client: actor.name,
      conversationId: conversationId ?? serverState.conversationId,
      startedAt: serverState.startedAt,
    },
  };
}

// Id curto (§7.1 do relatório de 2026-10-06): prefixo de 8+ hex vira o UUID antes de qualquer tool.
export async function resolveInputIds<T>(input: T): Promise<T> {
  return harnessResolveInputIds(query, input);
}

// ───────────────────────────── whoami ─────────────────────────────
export async function whoami() {
  const actor = await resolveActor();
  const account = await query<{ name: string }>(`SELECT name FROM account`);
  const projects = await query<{ slug: string; name: string; stage: string }>(
    `SELECT slug, name, stage FROM project WHERE visibility = 'internal' ORDER BY slug`
  );
  const privateCount = await query<{ count: string }>(`SELECT count(*) FROM project WHERE visibility != 'internal'`);
  return {
    actor: { name: actor.name, machine: actor.machine, kind: actor.kind },
    account: account.rows[0]?.name ?? null,
    projects_visible: projects.rows,
    private_projects_hidden: toCount(privateCount.rows[0]?.count),
  };
}

// ─────────────────────────── get_context ───────────────────────────
// Devolve o brief (§4.5) em texto: ≤ BRIEF_MAX_TOKENS, com teste (mcp/test/brief.budget.test.ts).
export async function getContext({ project_slug }: { project_slug: string }): Promise<string> {
  const brief = await buildBrief(query, project_slug);
  return `${brief.text}\n\n(brief: ~${brief.tokens} de ${brief.max_tokens} tokens estimados${brief.shrunk ? '; encolhido para caber' : ''})`;
}

// ─────────────────────── get_project / list_projects ───────────────────────
export async function getProject({ project_slug }: { project_slug: string }): Promise<Record<string, unknown>> {
  const res = await query<Record<string, unknown>>(`SELECT * FROM project WHERE slug = $1`, [project_slug]);
  const row = res.rows[0];
  if (!row) throw notFound('project', project_slug);
  return row;
}

// Próximo passo, estágio e objetivo: projeto + event project.edited numa transação.
export async function updateProject({ conversation_id, ...input }: ProjectUpdate & { conversation_id?: string | undefined }) {
  const ctx = await conversationCtx(conversation_id);
  return withTransaction((q) => harnessUpdateProject({ ...ctx, q }, input));
}

// Projeto novo: project + event project.created numa transação (agente cria direto, D-09).
export async function createProject({ conversation_id, ...input }: ProjectDraft & { conversation_id?: string | undefined }) {
  const ctx = await conversationCtx(conversation_id);
  return withTransaction((q) => harnessCreateProject({ ...ctx, q }, input));
}

export async function listProjects() {
  const res = await query<{ slug: string; name: string; one_line: string; stage: string; objective: string | null; next_step: string | null }>(
    `SELECT slug, name, one_line, stage, objective, next_step FROM project ORDER BY stage, slug`
  );
  return res.rows;
}

// ─────────────────────────── tasks ───────────────────────────
// Linhas de texto por padrão (relatório 2026-10-06 §7.2); verbose devolve os itens em JSON.
export async function listTasks(
  { fields, ...input }: harnessTasks.TaskListInput & { fields?: harnessTasks.TaskListField[] | undefined },
  verbose = false
): Promise<harnessTasks.TaskList | string> {
  const list = await harnessTasks.listTasks(query, input);
  return verbose ? list : harnessTasks.taskListLines(list, { status: input.status, fields });
}

// Fila do humano: decisões propostas, tasks humanas prontas, perguntas da última conversa.
export async function needHuman(input: { project_slug?: string | undefined; limit: number }) {
  return harnessNeedHuman(query, input);
}

// Agentes têm autonomia sobre tasks (D-09, spec §8). v2: DoR (G7) na harness.
export async function createTask(input: TaskDraft & { project_slug: string }) {
  const actor = await resolveActor();
  const row = await harnessTasks.createTask({ q: query, actor }, input);
  return { ...row, created_by: formatActor(actor.name, actor.machine) };
}

// Reserva por conversa sem trava: claim grava a sessão dona; take_over assume uma
// task em andamento (event task.handoff). Sessão, task e event numa transação.
export async function claimTask({ conversation_id, ...input }: { task_id: string; take_over?: boolean | undefined; conversation_id?: string | undefined }) {
  const ctx = await conversationCtx(conversation_id);
  return withTransaction((q) => harnessClaimTask({ ...ctx, q }, input));
}

// Devolve a task à fila (claimed | in_progress | blocked → open) + event task.released com o motivo.
export async function releaseTask({ conversation_id, ...input }: { task_id: string; reason: string; conversation_id?: string | undefined }) {
  const ctx = await conversationCtx(conversation_id);
  return withTransaction((q) => harnessReleaseTask({ ...ctx, q }, input));
}

// Progresso e planejamento (priority, due, available_at, why, done_when, dependências) + event
// task.edited numa transação; done exige outcome com evidência (G7 DoD). Responde sem eco; verbose
// devolve a task atualizada inteira (formato antigo, por uma versão).
export async function updateTask(
  { conversation_id, ...input }: harnessTasks.TaskUpdate & { conversation_id?: string | undefined },
  verbose = false
): Promise<harnessTasks.UpdatedTask | harnessTasks.CompactTaskUpdate> {
  const ctx = await conversationCtx(conversation_id);
  const updated = await withTransaction((q) => harnessTasks.updateTask({ ...ctx, q }, input));
  return verbose ? updated : harnessTasks.compactTaskUpdate(updated);
}

// Muda a task de projeto (qualquer status; blocked_by fica) + event task.moved.
export async function moveTask({ conversation_id, ...input }: TaskMove & { conversation_id?: string | undefined }) {
  const ctx = await conversationCtx(conversation_id);
  return withTransaction((q) => harnessMoveTask({ ...ctx, q }, input));
}

// ─────────────────────────── histórias ───────────────────────────
// Cartão + event story.created (trigger) numa transação; a recusa do banco volta com código.
export async function createStory({ conversation_id, ...input }: stories.StoryDraft & { conversation_id?: string | undefined }) {
  const ctx = await conversationCtx(conversation_id);
  return withTransaction((q) => stories.createStory({ ...ctx, q }, input));
}

// Cartão, status e fechamento + event story.edited (quem mudou, conversa, valor anterior).
export async function updateStory({ conversation_id, ...input }: stories.StoryUpdate & { conversation_id?: string | undefined }) {
  const ctx = await conversationCtx(conversation_id);
  return withTransaction((q) => stories.updateStory({ ...ctx, q }, input));
}

export async function readStory({ story_id }: { story_id: string }) {
  return stories.readStory(query, story_id);
}

export async function listStories(input: stories.StoryListInput) {
  return stories.listStories(query, input);
}

// ─────────────────────── leituras sob demanda ───────────────────────
export async function readDecision({ decision_id }: { decision_id: string }) {
  return reads.readDecision(query, decision_id);
}

export async function listDecisions(input: reads.DecisionListInput) {
  return reads.listDecisions(query, input);
}

// Compacto por padrão; verbose (por uma versão) devolve a task inteira, como fields: ['*'].
export async function readTask(
  { fields, ...input }: { task_id?: string | undefined; task_ids?: string[] | undefined; fields?: reads.TaskReadField[] | undefined },
  verbose = false
) {
  return reads.readTasks(query, { ...input, fields: verbose ? ['*'] : fields });
}

export async function readSession({ session_id }: { session_id: string }) {
  return reads.readSession(query, session_id);
}

export async function listSessions(input: { project_slug?: string | undefined; limit: number; before?: string | undefined }) {
  return reads.listSessions(query, input);
}

// ─────────────────────────── create_capture ───────────────────────────
export async function createCapture({
  kind,
  text,
  url,
  object_ref,
}: {
  kind: CaptureKind;
  text?: string | undefined;
  url?: string | undefined;
  object_ref?: string | undefined;
}) {
  const actor = await resolveActor();
  const res = await query<{ id: string; kind: CaptureKind; status: string; captured_at: Date }>(
    `INSERT INTO capture (account_id, kind, text, url, object_ref, captured_by)
     VALUES (current_account(), $1, $2, $3, $4, $5)
     RETURNING id, kind, status, captured_at`,
    [kind, text ?? null, url ?? null, object_ref ?? null, actor.id]
  );
  const row = res.rows[0];
  if (!row) throw new Error('INSERT sem RETURNING — RLS/account errado');
  return row;
}

// ─────────────────────────── checkpoint / record_session ───────────────────────────
// checkpoint (§4.3) grava intenção numa linha por conversa; record_session é o alias do v1.
// Ambos numa transação: sessão e tasks derivadas entram juntas ou nenhuma.
// Responde sem eco; verbose devolve o resultado inteiro (formato antigo, por uma versão).
export async function checkpoint(
  { conversation_id, ...input }: CheckpointInput & { conversation_id?: string | undefined },
  verbose = false
): Promise<CheckpointResult | CompactCheckpoint> {
  const ctx = await conversationCtx(conversation_id);
  const result = await withTransaction((q) => harnessCheckpoint({ ...ctx, q }, input));
  return verbose ? result : compactCheckpoint(result);
}

export async function recordSession({ conversation_id, ...input }: RecordSessionInput & { conversation_id?: string | undefined }) {
  const ctx = await conversationCtx(conversation_id);
  return withTransaction((q) => recordSessionCompat({ ...ctx, q }, input));
}

// ─────────────────────────── triage_capture ───────────────────────────
// Destino (task nova, decisão proposta, task existente ou arquivo) e consumo da captura numa transação.
export async function triageCapture({ conversation_id, ...input }: CaptureTriage & { conversation_id?: string | undefined }) {
  const ctx = await conversationCtx(conversation_id);
  return withTransaction((q) => harnessTriageCapture({ ...ctx, q }, input));
}

// ─────────────────────────── propose_decision ───────────────────────────
export async function proposeDecision(input: DecisionProposal) {
  const actor = await resolveActor();
  return harnessProposeDecision({ q: query, actor }, input);
}

export async function acceptDecision(input: AcceptDecisionInput & { conversation_id?: string | undefined }) {
  const base = await conversationCtx(input.conversation_id);
  return withTransaction((q) => acceptDecisionTx({ ...base, q }, input));
}

// ─────────────────────────── read_document ───────────────────────────
export function readDocument({ ref }: { ref: string }): DocumentRead {
  return readDocumentFile(ref, loadConfig().config.documents.moved);
}
