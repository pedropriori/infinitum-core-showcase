// Aceite de decisão (R-08/R-09). Quem decide é sempre um humano: decided_by aponta para um actor
// kind=human (trigger no banco). Dois caminhos chegam aqui:
//   - o humano chama direto (actor humano) → decided_by = ele;
//   - o agente registra a decisão que o humano deu na conversa → decided_by = o humano da conta, com a
//     frase dele (human_quote) e a conversa gravadas num event. O hook (G9) confere, antes da chamada,
//     que a frase está numa mensagem do usuário no transcript; aqui só se exige que ela exista.
// A decisão que esta substitui (supersedes) vira deprecated na mesma transação: sem isso a antiga
// fica 'proposed' para sempre e volta ao humano como pergunta.
import { parseDecisionTrace, resolveDecisionTrace, validateTraceReferences, type TaskTraceRecord } from './backlog-trace.ts';
import type { ConversationCtx, Ctx, TaskDraft } from './domain.ts';
import { CoreError, HarnessError } from './errors.ts';
import { HUMAN_SUMMARY_HEADING, markdownSection } from './human.ts';
import * as harnessTasks from './tasks.ts';

export type DecisionResolution =
  | { item: string; disposition: 'task'; task: TaskDraft & { project_slug: string } }
  | { item: string; disposition: 'no_action'; reason: string };

export interface AcceptDecisionInput {
  decision_id: string;
  resolutions: DecisionResolution[];
  human_quote?: string | undefined;
}

export interface AcceptDecisionResult {
  id: string;
  title: string;
  status: 'decided';
  decided_by: string;
  on_behalf: boolean;
  deprecated: { id: string; title: string } | null;
  created_tasks: Array<{ item: string; id: string }>;
}

// Quem fica como decided_by: o próprio actor, se humano; senão o único humano da conta.
async function decider(ctx: ConversationCtx, quote: string | undefined): Promise<{ id: string; name: string; onBehalf: boolean }> {
  if (ctx.actor.kind === 'human') return { id: ctx.actor.id, name: ctx.actor.name, onBehalf: false };
  if (!quote?.trim()) {
    throw new HarnessError(
      'G9 decisão só humana',
      [
        'agente só registra decisão que o humano deu na conversa',
        'passe human_quote com a frase dele que decide (ex.: "sim, pode aceitar a 4c9cf806"); sem essa frase, pergunte antes',
      ],
      'decision'
    );
  }
  const humans = await ctx.q<{ id: string; name: string }>(`SELECT id, name FROM actor WHERE kind = 'human' ORDER BY name`);
  const only = humans.rows[0];
  if (!only || humans.rows.length > 1) {
    throw new CoreError(
      'DATA_INVALID',
      `A conta tem ${humans.rows.length} actor(s) humano(s); o aceite em nome do humano precisa de exatamente um.`,
      'com mais de um humano na conta, accept_decision precisa ganhar o campo que diz qual deles decidiu.'
    );
  }
  return { id: only.id, name: only.name, onBehalf: true };
}

export async function acceptDecision(ctx: ConversationCtx, input: AcceptDecisionInput): Promise<AcceptDecisionResult> {
  const { q } = ctx;
  const who = await decider(ctx, input.human_quote);
  const found = await q<{ id: string; title: string; body: string; status: string; supersedes: string | null }>(
    `SELECT id, title, body, status::text, supersedes::text FROM decision WHERE id = $1 FOR UPDATE`,
    [input.decision_id]
  );
  const decision = found.rows[0];
  if (!decision) throw new CoreError('NOT_FOUND', `Decisão '${input.decision_id}' não encontrada.`, 'use o brief ou o painel para achar o id.');
  if (decision.status !== 'proposed') {
    throw new CoreError('INVALID_TRANSITION', `Decisão '${input.decision_id}' está ${decision.status}; só proposed pode virar decided.`);
  }

  const proposed = parseDecisionTrace(decision.id, 'proposed', decision.body);
  if (proposed.issues.length > 0) {
    throw new HarnessError(
      'G7 decisão → backlog',
      proposed.issues.map((finding) => `${finding.item ? `${finding.item}: ` : ''}${finding.message}`),
      'decision'
    );
  }
  const pending = new Set(proposed.pendingItems);
  const given = new Set<string>();
  const resolutionProblems: string[] = [];
  for (const resolution of input.resolutions) {
    if (given.has(resolution.item)) resolutionProblems.push(`${resolution.item}: resolução duplicada`);
    given.add(resolution.item);
    if (!pending.has(resolution.item)) resolutionProblems.push(`${resolution.item}: não é item pendente da decisão`);
    if (resolution.disposition === 'no_action' && !resolution.reason.trim()) {
      resolutionProblems.push(`${resolution.item}: sem ação exige motivo`);
    }
  }
  for (const item of pending) {
    if (!given.has(item)) resolutionProblems.push(`${item}: item pendente sem resolução`);
  }
  if (resolutionProblems.length > 0) throw new HarnessError('G7 decisão → backlog', resolutionProblems, 'decision');

  const destinations = new Map<string, string>();
  const createdTasks: Array<{ item: string; id: string }> = [];
  for (const resolution of input.resolutions) {
    if (resolution.disposition === 'no_action') {
      destinations.set(resolution.item, `sem ação: ${resolution.reason.trim()}`);
      continue;
    }
    const task = await harnessTasks.createTask(ctx, { ...resolution.task, source_ref: `decision:${decision.id}` });
    destinations.set(resolution.item, `\`task:${task.id}\``);
    createdTasks.push({ item: resolution.item, id: task.id });
  }

  const body = resolveDecisionTrace(decision.body, destinations);
  const decided = parseDecisionTrace(decision.id, 'decided', body);
  const taskIds = [...new Set(decided.references.map((reference) => reference.taskId))];
  const taskRecords = new Map<string, TaskTraceRecord>();
  if (taskIds.length > 0) {
    const rows = await q<{ id: string }>(`SELECT id::text FROM task WHERE id = ANY($1::uuid[])`, [taskIds]);
    for (const task of rows.rows) taskRecords.set(task.id, { id: task.id });
  }
  const finalProblems = [...decided.issues, ...validateTraceReferences(decided.references, taskRecords)];
  if (finalProblems.length > 0) {
    throw new HarnessError(
      'G7 decisão → backlog',
      finalProblems.map((finding) => `${finding.item ? `${finding.item}: ` : ''}${finding.message}`),
      'decision'
    );
  }

  await q(
    `UPDATE decision
        SET body = $2, status = 'decided', decided_by = $3, decided_at = now()
      WHERE id = $1`,
    [decision.id, body, who.id]
  );
  const retired = decision.supersedes
    ? await q<{ id: string; title: string }>(
        `UPDATE decision SET status = 'deprecated' WHERE id = $1 AND status <> 'deprecated' RETURNING id::text, title`,
        [decision.supersedes]
      )
    : null;
  // O trigger genérico atribui o evento da decisão ao proponente e não sabe o cliente; por isso o aceite
  // grava sempre um evento próprio com a origem. Em nome do humano: o agente é o actor e a frase vai junto;
  // direto: o actor é o próprio humano (decision.accepted), com client e conversation_id de onde ele clicou.
  await q(
    `INSERT INTO event (account_id, actor_id, verb, subject_kind, subject_id, payload)
     VALUES (current_setting('app.current_account_id')::uuid, $1, $2, 'decision', $3, $4)`,
    [
      ctx.actor.id,
      who.onBehalf ? 'decision.accepted_on_behalf' : 'decision.accepted',
      decision.id,
      JSON.stringify({
        decided_by: who.name,
        recorded_by: `${ctx.actor.name}@${ctx.actor.machine ?? '-'}`,
        ...(who.onBehalf ? { human_quote: input.human_quote?.trim() } : {}),
        client: ctx.conversation.client,
        conversation_id: ctx.conversation.conversationId,
      }),
    ]
  );
  return {
    id: decision.id,
    title: decision.title,
    status: 'decided',
    decided_by: who.name,
    on_behalf: who.onBehalf,
    deprecated: retired?.rows[0] ?? null,
    created_tasks: createdTasks,
  };
}

// ─────────────────────────── recusar ───────────────────────────
// Recusa (painel, raia Precisa do humano): proposed → deprecated, sem tocar o corpo nem o Rastreio
// (nenhum item pendente vira task). Só o humano recusa por si (sem caminho "em nome", ao contrário
// do aceite): decided_by e decided_at guardam quem recusou e quando; o motivo vai no event
// decision.rejected. O brief e o drift-check já ignoram deprecated.
export interface RejectDecisionInput {
  decision_id: string;
  reason: string;
}

export interface RejectDecisionResult {
  id: string;
  title: string;
  status: 'deprecated';
  rejected_by: string;
}

export async function rejectDecision(ctx: ConversationCtx, input: RejectDecisionInput): Promise<RejectDecisionResult> {
  const { q, actor } = ctx;
  if (actor.kind !== 'human') {
    throw new HarnessError('G9 decisão só humana', ['só o humano recusa uma decisão proposta', 'pergunte ao humano; ele recusa pelo painel'], 'decision');
  }
  const reason = input.reason.trim();
  if (!reason) throw new CoreError('GATE_REJECTED', 'Recusa sem motivo.', 'escreva em uma frase por que a decisão não vale.');
  const found = await q<{ id: string; title: string; status: string }>(
    `SELECT id, title, status::text FROM decision WHERE id = $1 FOR UPDATE`,
    [input.decision_id]
  );
  const decision = found.rows[0];
  if (!decision) throw new CoreError('NOT_FOUND', `Decisão '${input.decision_id}' não encontrada.`, 'use o brief ou o painel para achar o id.');
  if (decision.status !== 'proposed') {
    throw new CoreError('INVALID_TRANSITION', `Decisão '${input.decision_id}' está ${decision.status}; só proposed pode ser recusada.`);
  }
  await q(`UPDATE decision SET status = 'deprecated', decided_by = $2, decided_at = now() WHERE id = $1`, [decision.id, actor.id]);
  await q(
    `INSERT INTO event (account_id, actor_id, verb, subject_kind, subject_id, payload)
     VALUES (current_setting('app.current_account_id')::uuid, $1, 'decision.rejected', 'decision', $2, $3)`,
    [actor.id, decision.id, JSON.stringify({ reason, client: ctx.conversation.client, conversation_id: ctx.conversation.conversationId })]
  );
  return { id: decision.id, title: decision.title, status: 'deprecated', rejected_by: actor.name };
}

// ─────────────────────────── propose_decision ───────────────────────────
// Sempre nasce 'proposed' (só humano decide). O body termina com '## Rastreio' (G7 decisão → backlog).
export interface DecisionProposal {
  project_slug?: string | undefined;
  title: string;
  body: string;
  supersedes?: string | undefined;
}

export interface ProposedDecision {
  id: string;
  title: string;
  status: string;
}

export async function proposeDecision({ q, actor }: Ctx, { project_slug, title, body, supersedes }: DecisionProposal): Promise<ProposedDecision> {
  const trace = parseDecisionTrace('proposta', 'proposed', body);
  const problems = trace.issues.map((finding) => `${finding.item ? `${finding.item}: ` : ''}${finding.message}`);
  // Quem decide lê o resumo na fila (need_human) e responde sem abrir o resto.
  if (markdownSection(body, HUMAN_SUMMARY_HEADING) === null) {
    problems.push(
      `falta a seção '## ${HUMAN_SUMMARY_HEADING}' com conteúdo: o que é, por que importa, o que muda com sim e com não, e a recomendação.`
    );
  }
  if (problems.length > 0) throw new HarnessError('G7 decisão → backlog', problems, 'decision');
  const projectId = project_slug ? await harnessTasks.projectIdBySlug(q, project_slug) : null;
  const res = await q<ProposedDecision>(
    `INSERT INTO decision (account_id, project_id, title, body, status, proposed_by, supersedes)
     VALUES (current_account(), $1, $2, $3, 'proposed', $4, $5)
     RETURNING id, title, status`,
    [projectId, title, body, actor.id, supersedes ?? null]
  );
  const row = res.rows[0];
  if (!row) throw new Error('INSERT sem RETURNING — RLS/account errado');
  return row;
}
