// Checkpoint (HARNESS-SPEC-v0.2 §4.3): o agente grava intenção — outcome, open_questions,
// notes_ref — cedo e mais de uma vez. Um registro por conversa (UNIQUE account_id, client,
// conversation_id), atualizado a cada chamada; as versões ficam no event (trigger).
//
// Perguntas (2026-10-01; antes, desde 2026-09-24, o excedente do teto virava task e isso
// gerava duplicata e limitava as perguntas): toda open_question fica na sessão, sem teto; o brief
// mostra as primeiras CHECKPOINT_LIMITS.open_questions_max e aponta o resto em read_session.
// Pergunta só vira task quando é adiada de propósito, com gatilho (deferred_questions): task
// kind=decision, assignee=human, gatilho na next_action, reaproveitando a aberta de mesmo título.
// Quantidade nunca é erro; só forma inválida (G8).
//
// "Próximo passo que sobrevive à sessão vira task" (§4.3 item 2): next_steps passam pelo mesmo DoR
// do create_task e viram tasks (ou reaproveitam a aberta de mesmo título).
//
// Pergunta aberta vai para o humano, que não reconhece id (2026-09-27): todo id de decisão ou task
// citado ganha o título ao lado antes de gravar — «título». Id que não bate com nada,
// bate com mais de uma linha, ou já vem nomeado («qualquer nome» (id)), fica como está.
//
// ctx = { q, actor, conversation: { client, conversationId, startedAt } }. Chame dentro de uma
// transação: a validação vem antes de qualquer escrita, e as escritas entram juntas ou nenhuma.
import type { ConversationCtx, Q, SessionOutcome, TaskAssignee, TaskDraft } from './domain.ts';
import { HarnessError } from './errors.ts';
import { getPolicy, type TaskLimits } from './policy.ts';
import { compactTaskUpdate, findOpenTaskByTitle, insertTask, type CompactTaskUpdate, linkSession, projectIdBySlug, updateTask, type TaskProgress, type UpdatedTask } from './tasks.ts';
import { checkpointProblems, questionTitle, taskReadyProblems } from './validate.ts';

const REF_ID = /\b[0-9a-f]{8}(?:-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})?\b/g;
const REF_TITLE_MAX = 90;
const ALREADY_NAMED = /»\s*\(\s*$/;

function refLabel(title: string): string {
  const t = title.trim();
  return `«${t.length > REF_TITLE_MAX ? `${t.slice(0, REF_TITLE_MAX - 1).trimEnd()}…` : t}»`;
}

export async function nameReferences(q: Q, questions: string[]): Promise<string[]> {
  const prefixes = [...new Set(questions.flatMap((question) => [...question.matchAll(REF_ID)].map((m) => m[0].slice(0, 8))))];
  if (prefixes.length === 0) return questions;
  const rows = await q<{ prefix: string; title: string }>(
    `SELECT left(id::text, 8) AS prefix, title FROM decision WHERE left(id::text, 8) = ANY($1::text[])
     UNION ALL
     SELECT left(id::text, 8), title FROM task WHERE left(id::text, 8) = ANY($1::text[])`,
    [prefixes]
  );
  const titles = new Map<string, string | null>();
  for (const row of rows.rows) titles.set(row.prefix, titles.has(row.prefix) ? null : row.title);
  return questions.map((question) =>
    question.replace(REF_ID, (ref, offset: number) => {
      const title = titles.get(ref.slice(0, 8));
      if (!title) return ref;
      // Quem escreveu já nomeou o id — «nome curto» (id) — mesmo que não seja o título do banco.
      if (ALREADY_NAMED.test(question.slice(0, offset))) return ref;
      const label = refLabel(title);
      return question.includes(label) ? ref : `${label} (${ref})`;
    })
  );
}

const DEFERRED_QUESTION_WHY = 'Pergunta adiada de propósito num checkpoint: só volta ao humano quando o gatilho acontecer.';

export interface DeferredQuestion {
  question: string;
  trigger: string;
}

export function deferredNextAction(trigger: string): string {
  return `Quando ${trigger.trim()}: responder a pergunta do body; se virar decisão, propose_decision.`;
}

interface SessionFields {
  outcome?: SessionOutcome | undefined;
  open_questions?: string[] | null | undefined;
  notes_ref?: string | undefined;
  tasks_touched?: string[] | undefined;
  summary?: string | undefined;
  left_off?: string | undefined;
}

interface UpsertedSession {
  id: string;
  inserted: boolean;
  started_at: Date;
  ended_at: Date | null;
  checkpoint_at: Date;
  outcome: SessionOutcome | null;
  open_questions: string[];
}

// Grava ou atualiza a linha da conversa. Campos null preservam o que já existe (o alias
// record_session não apaga o checkpoint, e vice-versa).
//
// Não toca em ended_at (2026-10-03): checkpoint é "cedo e mais de uma vez", com a
// conversa aberta; até então gravava ended_at = now() e o brief tratava chat aberto como encerrado.
// Quem marca o fim é o close do hook (flushToCore com close). checkpoint_at é a última escrita do
// agente nesta linha — checkpoint ou record_session — e é por ela que brief e list_sessions ordenam.
// ended_at = checkpoint_at é o fim que o código antigo gravava (nunca foi fim): a linha que recebe
// checkpoint novo o apaga, senão a conversa aberta antes da troca de código pareceria encerrada.
export async function upsertSession(ctx: ConversationCtx, projectId: string | null, fields: SessionFields): Promise<UpsertedSession> {
  const { q, actor, conversation } = ctx;
  const res = await q<UpsertedSession>(
    `INSERT INTO session (account_id, project_id, actor_id, started_at, client, conversation_id,
                          outcome, open_questions, notes_ref, checkpoint_at, tasks_touched, summary, left_off)
     VALUES (current_account(), $1, $2, $3, $4, $5,
             $6::session_outcome, COALESCE($7::text[], '{}'), $8, now(),
             $9::uuid[], $10, $11)
     ON CONFLICT ON CONSTRAINT session_conversation_unique DO UPDATE SET
       project_id     = COALESCE(EXCLUDED.project_id, session.project_id),
       ended_at       = CASE WHEN session.ended_at = session.checkpoint_at THEN NULL ELSE session.ended_at END,
       outcome        = COALESCE(EXCLUDED.outcome, session.outcome),
       open_questions = CASE WHEN $7::text[] IS NULL THEN session.open_questions ELSE EXCLUDED.open_questions END,
       notes_ref      = COALESCE(EXCLUDED.notes_ref, session.notes_ref),
       checkpoint_at  = now(),
       tasks_touched  = ARRAY(SELECT DISTINCT unnest(session.tasks_touched || EXCLUDED.tasks_touched)),
       summary        = COALESCE(EXCLUDED.summary, session.summary),
       left_off       = COALESCE(EXCLUDED.left_off, session.left_off)
     RETURNING id, (xmax = 0) AS inserted, started_at, ended_at, checkpoint_at, outcome, open_questions`,
    [
      projectId,
      actor.id,
      conversation.startedAt,
      conversation.client,
      conversation.conversationId,
      fields.outcome ?? null,
      fields.open_questions ?? null,
      fields.notes_ref ?? null,
      fields.tasks_touched ?? [],
      fields.summary ?? null,
      fields.left_off ?? null,
    ]
  );
  const row = res.rows[0];
  if (!row) throw new Error('upsert de session sem RETURNING — RLS/account errado');
  return row;
}

async function addTasksTouched(q: Q, sessionId: string, taskIds: string[]): Promise<void> {
  if (taskIds.length === 0) return;
  await q(`UPDATE session SET tasks_touched = ARRAY(SELECT DISTINCT unnest(tasks_touched || $2::uuid[])) WHERE id = $1`, [
    sessionId,
    taskIds,
  ]);
}

export interface DerivedTask {
  task_id: string;
  title: string;
  reused: boolean;
}

// Cria a task ou reaproveita a aberta de mesmo título; em ambos os casos liga à sessão.
async function taskFromDraft(
  ctx: ConversationCtx,
  projectId: string,
  sessionId: string,
  draft: TaskDraft,
  assigneeFilter: TaskAssignee | null
): Promise<DerivedTask> {
  const existing = await findOpenTaskByTitle(ctx.q, projectId, draft.title, assigneeFilter);
  if (existing) {
    await linkSession(ctx.q, existing.id, sessionId);
    return { task_id: existing.id, title: existing.title, reused: true };
  }
  const links = { ...(draft.links ?? {}), sessions: [...(draft.links?.sessions ?? []), sessionId] };
  const row = await insertTask(ctx, projectId, { ...draft, links });
  return { task_id: row.id, title: row.title, reused: false };
}

export interface CheckpointInput {
  project_slug?: string | undefined;
  outcome: SessionOutcome;
  open_questions?: string[] | undefined;
  deferred_questions?: DeferredQuestion[] | undefined;
  notes_ref?: string | undefined;
  next_steps?: TaskDraft[] | undefined;
  task_updates?: TaskProgress[] | undefined;
  tasks_touched?: string[] | undefined;
}

export interface CheckpointResult {
  session_id: string;
  created: boolean;
  conversation_id: string;
  outcome: SessionOutcome | null;
  open_questions: string[];
  checkpoint_at: Date;
  deferred_questions_as_tasks: (DerivedTask & { question: string })[];
  next_steps_as_tasks: DerivedTask[];
  task_updates: Pick<UpdatedTask, 'id' | 'title' | 'status' | 'lane' | 'next_action' | 'outcome' | 'changed' | 'warning'>[];
}

export async function checkpoint(ctx: ConversationCtx, input: CheckpointInput): Promise<CheckpointResult> {
  const { q } = ctx;
  const openQuestions = await nameReferences(q, input.open_questions ?? []);
  const nextSteps = input.next_steps ?? [];
  const deferred = input.deferred_questions ?? [];
  const projectId = input.project_slug ? await projectIdBySlug(q, input.project_slug) : null;

  const problems = checkpointProblems({ ...input, open_questions: openQuestions, deferred_questions: deferred }, nextSteps.length > 0);
  // Só lê TASK_LIMITS se algo vai virar task; e só vira task com projeto (G8 acima garante).
  let taskLimits: TaskLimits | null = null;
  const deferredDrafts: { question: string; draft: TaskDraft }[] = [];
  if (projectId && (deferred.length || nextSteps.length)) {
    const limits = await getPolicy(q, 'TASK_LIMITS', projectId);
    taskLimits = limits;
    nextSteps.forEach((draft, i) => problems.push(...taskReadyProblems(draft, limits, `next_steps[${i}]`)));
    deferred.forEach(({ question, trigger }, i) => {
      const draft: TaskDraft = {
        kind: 'decision',
        assignee: 'human',
        title: questionTitle(question, limits.title_max_chars),
        why: DEFERRED_QUESTION_WHY,
        next_action: deferredNextAction(trigger),
        body: `${question.trim()}

Gatilho: ${trigger.trim()}`,
      };
      problems.push(...taskReadyProblems(draft, limits, `deferred_questions[${i}]`));
      deferredDrafts.push({ question, draft });
    });
  }
  if (problems.length) throw new HarnessError('G8 checkpoint', problems, 'checkpoint');

  const session = await upsertSession(ctx, projectId, {
    outcome: input.outcome,
    // omitido preserva as perguntas do checkpoint anterior; [] explícito limpa.
    open_questions: input.open_questions === undefined ? null : openQuestions,
    notes_ref: input.notes_ref,
    tasks_touched: input.tasks_touched,
  });

  const deferredTasks: CheckpointResult['deferred_questions_as_tasks'] = [];
  const nextStepTasks: DerivedTask[] = [];
  if (projectId && taskLimits) {
    for (const { question, draft } of deferredDrafts) {
      deferredTasks.push({ question, ...(await taskFromDraft(ctx, projectId, session.id, draft, 'human')) });
    }
    for (const draft of nextSteps) {
      nextStepTasks.push(await taskFromDraft(ctx, projectId, session.id, draft, null));
    }
  }
  // Progresso das tasks no mesmo gesto (fluxo-de-trabalho §2.3 item 3): mesmas regras do update_task;
  // um item recusado recusa o checkpoint inteiro (a transação volta), com task_updates[i] no problema.
  // warning: outra conversa ativa está com a task — gravado assim mesmo.
  const updatedTasks: CheckpointResult['task_updates'] = [];
  for (const [i, update] of (input.task_updates ?? []).entries()) {
    const { id, title, status, lane, next_action, outcome, changed, warning } = await updateTask(ctx, update, `task_updates[${i}]`);
    updatedTasks.push({ id, title, status, lane, next_action, outcome, changed, warning });
  }
  await addTasksTouched(q, session.id, [
    ...[...deferredTasks, ...nextStepTasks].map((t) => t.task_id),
    ...updatedTasks.map((t) => t.id),
  ]);

  return {
    session_id: session.id,
    created: session.inserted,
    conversation_id: ctx.conversation.conversationId,
    outcome: session.outcome,
    open_questions: session.open_questions,
    checkpoint_at: session.checkpoint_at,
    deferred_questions_as_tasks: deferredTasks,
    next_steps_as_tasks: nextStepTasks,
    task_updates: updatedTasks,
  };
}

// Resposta sem eco (relatório 2026-10-06 §7.3): as perguntas e os outcomes que o agente mandou não
// voltam; só o que ele precisa para seguir (tasks criadas com título, o que mudou em cada task).
// verbose:true no checkpoint devolve o CheckpointResult inteiro.
export interface CompactCheckpoint {
  session: string;
  outcome: SessionOutcome | null;
  open_questions: number;
  tasks_created?: { id: string; title: string; reused?: true }[];
  task_updates?: CompactTaskUpdate[];
}

export function compactCheckpoint(r: CheckpointResult): CompactCheckpoint {
  const created = [...r.deferred_questions_as_tasks, ...r.next_steps_as_tasks].map((t) => ({
    id: t.task_id,
    title: t.title,
    ...(t.reused ? { reused: true as const } : {}),
  }));
  return {
    session: r.session_id,
    outcome: r.outcome,
    open_questions: r.open_questions.length,
    ...(created.length ? { tasks_created: created } : {}),
    ...(r.task_updates.length ? { task_updates: r.task_updates.map(compactTaskUpdate) } : {}),
  };
}

export interface RecordSessionInput {
  project_slug?: string | undefined;
  summary: string;
  left_off: string;
  tasks_touched?: string[] | undefined;
}

// Alias compatível do v1: mesmos campos, mesma linha da conversa (upsert em vez de uma linha por chamada).
export async function recordSessionCompat(
  ctx: ConversationCtx,
  { project_slug, summary, left_off, tasks_touched }: RecordSessionInput
): Promise<{ id: string; started_at: Date; ended_at: Date | null; note: string }> {
  const projectId = project_slug ? await projectIdBySlug(ctx.q, project_slug) : null;
  const session = await upsertSession(ctx, projectId, { summary, left_off, tasks_touched });
  return {
    id: session.id,
    started_at: session.started_at,
    ended_at: session.ended_at,
    note: 'record_session é alias do v1; prefira checkpoint(outcome, open_questions, notes_ref, next_steps). ' +
      'Informe conversation_id do brief, igual ao checkpoint; sem ele, grava na linha do processo MCP, ' +
      'que pode ficar separada dos fatos, uso e custo da conversa.',
  };
}
