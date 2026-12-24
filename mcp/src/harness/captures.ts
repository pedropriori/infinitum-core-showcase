// Triagem de captura (Echo → Core): tira a captura do inbox e dá destino na mesma transação — task
// nova (DoR), decisão proposta, task que já existe ou arquivo. Uma porta só: o painel passa a chamar
// isto em vez de escrever o próprio SQL. triaged_to segue a convenção do painel: 'task:<id>' | 'decision:<id>'.
// Idempotente: captura fora do inbox volta com triaged:false e nada é criado (padrão do claim_task).
import type { ConversationCtx, TaskDraft, TaskStatus } from './domain.ts';
import { CoreError, notFound } from './errors.ts';
import { proposeDecision, type DecisionProposal } from './decisions.ts';
import { createTask } from './tasks.ts';

export interface CaptureTriage {
  capture_id: string;
  task?: (TaskDraft & { project_slug: string }) | undefined;
  decision?: Omit<DecisionProposal, 'supersedes'> | undefined;
  existing_task_id?: string | undefined;
  archive_reason?: string | undefined;
}

type CaptureStatus = 'inbox' | 'triaged' | 'archived';

export interface TriageResult {
  capture_id: string;
  triaged: boolean;
  status: CaptureStatus;
  triaged_to: string | null;
  task?: { id: string; title: string; project_slug: string; status: TaskStatus } | undefined;
  decision?: { id: string; title: string; status: string } | undefined;
}

const DESTINATIONS = ['task', 'decision', 'existing_task_id', 'archive_reason'] as const;

export async function triageCapture(ctx: ConversationCtx, input: CaptureTriage): Promise<TriageResult> {
  const { q, actor } = ctx;
  const given = DESTINATIONS.filter((d) => input[d] !== undefined);
  if (given.length !== 1) {
    throw new CoreError(
      'DATA_INVALID',
      `triage_capture pede exatamente um destino; veio ${given.length ? given.join(', ') : 'nenhum'}.`,
      'escolha um de task (task nova), decision (proposta), existing_task_id (ligar a task que já existe) ou archive_reason (descartar).'
    );
  }
  if (input.archive_reason !== undefined && input.archive_reason.trim() === '') {
    throw new CoreError('DATA_INVALID', 'archive_reason vazio.', 'diga em uma frase por que a captura é descartada.');
  }

  const found = await q<{ status: CaptureStatus; triaged_to: string | null }>(
    `SELECT status::text AS status, triaged_to FROM capture WHERE id = $1 FOR UPDATE`,
    [input.capture_id]
  );
  const capture = found.rows[0];
  if (!capture) throw notFound('capture', input.capture_id);
  if (capture.status !== 'inbox') {
    return { capture_id: input.capture_id, triaged: false, status: capture.status, triaged_to: capture.triaged_to };
  }

  let triagedTo: string | null = null;
  let status: CaptureStatus = 'triaged';
  const result: Pick<TriageResult, 'task' | 'decision'> = {};
  if (input.task) {
    const { links, source_ref, ...draft } = input.task;
    const task = await createTask(ctx, {
      ...draft,
      links: { ...links, capture: input.capture_id },
      source_ref: source_ref ?? `capture:${input.capture_id}`,
    });
    result.task = { id: task.id, title: task.title, project_slug: task.project_slug, status: task.status };
    triagedTo = `task:${task.id}`;
  } else if (input.decision) {
    const decision = await proposeDecision(ctx, input.decision);
    result.decision = decision;
    triagedTo = `decision:${decision.id}`;
  } else if (input.existing_task_id) {
    result.task = await linkExistingTask(ctx, input.existing_task_id, input.capture_id);
    triagedTo = `task:${input.existing_task_id}`;
  } else {
    status = 'archived';
  }

  await q(`UPDATE capture SET status = $2::capture_status, triaged_to = $3, triaged_at = now() WHERE id = $1`, [
    input.capture_id,
    status,
    triagedTo,
  ]);
  await q(
    `INSERT INTO event (account_id, actor_id, verb, subject_kind, subject_id, payload)
     VALUES (current_account(), $1, 'capture.triaged', 'capture', $2, $3)`,
    [
      actor.id,
      input.capture_id,
      JSON.stringify({
        status,
        triaged_to: triagedTo,
        archive_reason: input.archive_reason?.trim() ?? null,
        conversation_id: ctx.conversation.conversationId,
      }),
    ]
  );
  return { capture_id: input.capture_id, triaged: true, status, triaged_to: triagedTo, ...result };
}

// Liga a captura a uma task que já existe: links.capture vazio ou igual; outra captura → recusa.
async function linkExistingTask(ctx: ConversationCtx, taskId: string, captureId: string): Promise<NonNullable<TriageResult['task']>> {
  const res = await ctx.q<{ id: string; title: string; project_slug: string; status: TaskStatus; capture: string | null }>(
    `SELECT t.id, t.title, p.slug AS project_slug, t.status, t.links->>'capture' AS capture
     FROM task t JOIN project p ON p.id = t.project_id WHERE t.id = $1`,
    [taskId]
  );
  const task = res.rows[0];
  if (!task) throw notFound('task', taskId);
  if (task.capture && task.capture !== captureId) {
    throw new CoreError(
      'DATA_INVALID',
      `Task '${taskId}' já está ligada à captura ${task.capture}.`,
      'triage a captura para uma task nova (task) ou para outra task sem captura.'
    );
  }
  if (!task.capture) {
    await ctx.q(`UPDATE task SET links = jsonb_set(links, '{capture}', to_jsonb($2::text)), updated_at = now() WHERE id = $1`, [
      taskId,
      captureId,
    ]);
  }
  const { capture: _capture, ...rest } = task;
  return rest;
}

export interface RestoreResult {
  capture_id: string;
  restored: boolean;
  status: CaptureStatus;
}

// Desfaz um arquivamento: archived → inbox, limpando a triagem, + event capture.restored. Só a
// arquivada volta: triaged aponta para task/decisão que existe, e desfazer isso é outra operação.
// Captura fora de archived volta com restored:false e nada muda (mesma idempotência da triagem).
export async function restoreCapture(ctx: ConversationCtx, { capture_id }: { capture_id: string }): Promise<RestoreResult> {
  const { q, actor } = ctx;
  const found = await q<{ status: CaptureStatus }>(`SELECT status::text AS status FROM capture WHERE id = $1 FOR UPDATE`, [capture_id]);
  const capture = found.rows[0];
  if (!capture) throw notFound('capture', capture_id);
  if (capture.status !== 'archived') return { capture_id, restored: false, status: capture.status };
  await q(`UPDATE capture SET status = 'inbox', triaged_to = NULL, triaged_at = NULL WHERE id = $1`, [capture_id]);
  await q(
    `INSERT INTO event (account_id, actor_id, verb, subject_kind, subject_id, payload)
     VALUES (current_account(), $1, 'capture.restored', 'capture', $2, $3)`,
    [actor.id, capture_id, JSON.stringify({ from: 'archived', conversation_id: ctx.conversation.conversationId })]
  );
  return { capture_id, restored: true, status: 'inbox' };
}
