// O brief (HARNESS-SPEC-v0.2 §4.5): ponteiro antes de carga, com teto em tokens medido.
// Entregue pelo get_context (quem não tem hook) e, na F1.3, pelo session.start do infinitum-hook.
// Só este projeto e as decisões do ecossistema; sessões de ecossistema ficam fora (D-12).
// Corpo completo sob demanda: read_task, read_session, list_sessions, read_document.
//
// Quantos itens entram vem de BRIEF_LIMITS; o teto, de BRIEF_MAX_TOKENS (policy). Se passar do teto,
// os blocos encolhem numa ordem fixa (fitBrief) e o que saiu aparece como contagem — nunca some calado.
import { z } from 'zod';
import {
  TASK_LANES,
  toCount,
  type DecisionStatus,
  type Q,
  type SessionOutcome,
  type SessionState,
  type TaskAssignee,
  type TaskKind,
  type TaskLane,
  type TaskQuadrant,
  type TaskStatus,
} from './domain.ts';
import { CoreError, notFound, PLAYBOOK_URI_PREFIX } from './errors.ts';
import { formatActor, isoMinute } from './format.ts';
import { shortId } from './ids.ts';
import { needHuman, type HumanItem, type NeedHumanResult } from './human.ts';
import { ownerActiveMinutes, ownerColumnsSql, taskOwner, type OwnerRow } from './owner.ts';
import { getPolicy, type BriefLimits } from './policy.ts';
import { projectContextRef } from './project-context.ts';
import { formatSessionCost, sessionCostFromFacts, type SessionCost } from './session-cost.ts';
import { sessionActivitySql, sessionStateSql } from './reads.ts';
import { projectIdBySlug, quadrantSql, readyP1Count, TASK_LANE_LABEL } from './tasks.ts';
import { estimateTokens } from './tokens.ts';

// Ordem de exibição das tasks (raias da view task_flow, migration 007): o que dá para pegar agora
// primeiro, depois o que alguém já tem, o que espera o humano, o que espera dependência e o que é
// para depois. Dentro da raia: vencida primeiro, quadrante (agora, agende, delegue, sem, algum_dia;
// quadrante), prioridade, quantas segura, prazo, idade.
const LANE_RANK_SQL = `array_position(ARRAY[${TASK_LANES.map((l) => `'${l}'`).join(',')}]::text[], f.lane)`;
// Piso de cada bloco ao encolher: abaixo disto o brief deixa de orientar.
const MIN_ITEMS_WHEN_SHRINKING = 3;
// Itens da fila do humano no topo do brief (não encolhe: é o que mais espera).
const HUMAN_ITEMS_IN_BRIEF = 3;
// Mensagem de erro do contexto carrega caminho; o corte protege o teto do brief.
const CONTEXT_WARNING_MAX = 200;
const HUMAN_KIND_LABEL: Record<HumanItem['kind'], string> = { decision: 'decisão', task: 'task', question: 'pergunta' };

// project.doc_pointers é jsonb: confere a forma na fronteira em vez de confiar.
const DocPointers = z.array(z.looseObject({ ref: z.string(), title: z.string().optional() }));

export interface BriefTask {
  id: string;
  title: string;
  status: TaskStatus;
  priority: number;
  kind: TaskKind | null;
  assignee: TaskAssignee;
  next_action: string | null;
  claimed_by: string | null;
  // conversa com a task em andamento (migration 008): "<cliente>:<conv> · estado · ativa|parada há N"
  // ou "sem conversa"; null fora da raia doing
  owner: string | null;
  lane: TaskLane;
  overdue: boolean;
  due: string | null; // YYYY-MM-DD
  available_at: string | null; // YYYY-MM-DD
  pending_on: string[];
  blocks_open: number;
  quadrant: TaskQuadrant | null;
}

export interface BriefSession {
  cost?: SessionCost | null;
  cost_usd?: string | null;
  id: string;
  at: Date | null;
  actor: string | null;
  outcome: SessionOutcome | null;
  state: SessionState;
  open_questions: string[];
  notes_ref: string | null;
  left_off: string | null;
  digest: string | null;
}

export interface BriefData {
  project: {
    slug: string;
    name: string;
    stage: string;
    one_line: string;
    objective: string | null;
    next_step: string | null;
    doc_pointers: { ref: string; title?: string | undefined }[];
    // Entrada do contexto que não pôde ser conferida: o brief segue e diz por quê (R-23).
    context_warning?: string | null;
  };
  // p1_ready/p1_max: p1 prontas e o teto (policy PRIORITY_LIMITS); acima do teto o brief avisa, nada é recusado.
  tasks: { total: number; overdue: number; p1_ready: number; p1_max: number; lanes: Record<TaskLane, number>; items: BriefTask[] };
  sessions: BriefSession[];
  decisions: {
    project_total: number;
    ecosystem_total: number;
    items: { id: string; title: string; status: DecisionStatus; own: boolean }[];
  };
  captures: { total: number; items: { id: string; kind: string; preview: string; confidence: string | null }[] };
  human: NeedHumanResult;
}

export interface BriefView {
  questions: number;
  tasks: number;
  decisions: number;
  previous_sessions: number;
  legacy_left_off: boolean;
  next_actions: boolean;
}

export async function loadBriefData(q: Q, slug: string, limits: BriefLimits): Promise<BriefData> {
  const projRes = await q<{
    id: string;
    slug: string;
    name: string;
    stage: string;
    one_line: string;
    objective: string | null;
    next_step: string | null;
    doc_pointers: unknown;
  }>(`SELECT id, slug, name, stage, one_line, objective, next_step, doc_pointers FROM project WHERE slug = $1`, [slug]);
  const project = projRes.rows[0];
  if (!project) throw notFound('project', slug);
  const docs = DocPointers.safeParse(project.doc_pointers);
  if (!docs.success) {
    throw new CoreError('DATA_INVALID', `project.doc_pointers de '${slug}' fora da forma [{ref, title?}]: ${docs.error.message}`);
  }
  let contextRef: string | null = null;
  let contextWarning: string | null = null;
  try {
    contextRef = projectContextRef(project.slug);
  } catch (e) {
    if (!(e instanceof CoreError)) throw e;
    contextWarning = `indisponível [${e.code}] ${e.message.slice(0, CONTEXT_WARNING_MAX)}${e.hint ? ` · ${e.hint}` : ''}`;
  }
  const docPointers = contextRef && !docs.data.some((doc) => doc.ref === contextRef)
    ? [{ ref: contextRef, title: 'contexto do projeto' }, ...docs.data]
    : docs.data;

  const tasksRes = await q<
    Omit<BriefTask, 'claimed_by' | 'owner'> & OwnerRow & {
      total: string;
      n_overdue: string;
    } & Record<`n_${TaskLane}`, string>
  >(
    `SELECT t.id, t.title, t.status, t.priority, t.kind, t.assignee, t.next_action,
            f.lane, f.overdue, to_char(f.due, 'YYYY-MM-DD') AS due, to_char(f.available_at, 'YYYY-MM-DD') AS available_at,
            f.pending_on, f.blocks_open, qd.quadrant,
            ${ownerColumnsSql('os', 'a')},
            count(*) OVER () AS total,
            count(*) FILTER (WHERE f.overdue) OVER () AS n_overdue,
            ${TASK_LANES.map((l) => `count(*) FILTER (WHERE f.lane = '${l}') OVER () AS n_${l}`).join(', ')}
     FROM task_flow f JOIN task t ON t.id = f.id LEFT JOIN actor a ON a.id = t.claimed_by
     LEFT JOIN session os ON os.id = t.claimed_session
     CROSS JOIN LATERAL (SELECT ${quadrantSql('f')} AS quadrant) qd
     WHERE f.project_id = $1
     ORDER BY ${LANE_RANK_SQL}, f.overdue DESC,
              CASE qd.quadrant WHEN 'agora' THEN 1 WHEN 'agende' THEN 2 WHEN 'delegue' THEN 3 WHEN 'algum_dia' THEN 5 ELSE 4 END,
              t.priority, f.blocks_open DESC, f.due NULLS LAST, t.created_at
     LIMIT $2`,
    [project.id, limits.tasks]
  );
  const firstTask = tasksRes.rows[0];

  const sessionsRes = await q<Omit<BriefSession, 'at' | 'actor'> & {
    ended_at: Date | null;
    checkpoint_at: Date | null;
    actor_name: string;
    actor_machine: string | null;
    facts: unknown;
  }>(
    `SELECT s.id, s.ended_at, s.checkpoint_at, ${sessionStateSql('s')} AS state, s.outcome, s.open_questions, s.notes_ref,
            s.left_off, s.digest, s.facts, s.cost_usd, a.name AS actor_name, a.machine AS actor_machine
     FROM session s JOIN actor a ON a.id = s.actor_id
     WHERE s.project_id = $1 AND ${sessionActivitySql('s')} IS NOT NULL
     ORDER BY ${sessionActivitySql('s')} DESC
     LIMIT $2`,
    [project.id, 1 + limits.previous_sessions]
  );

  // Só as vigentes; as propostas aparecem em «precisa do humano» (need_human). Projeto antes do ecossistema.
  const decisionsRes = await q<{
    id: string;
    title: string;
    status: DecisionStatus;
    own: boolean;
    project_total: string;
    ecosystem_total: string;
  }>(
    `SELECT id, title, status, project_id IS NOT NULL AS own,
            count(*) FILTER (WHERE project_id IS NOT NULL) OVER () AS project_total,
            count(*) FILTER (WHERE project_id IS NULL) OVER () AS ecosystem_total
     FROM decision
     WHERE (project_id = $1 OR project_id IS NULL) AND status NOT IN ('deprecated', 'proposed')
     ORDER BY (project_id IS NULL), decided_at DESC NULLS LAST, created_at DESC
     LIMIT $2`,
    [project.id, limits.decisions]
  );

  const capturesRes = await q<{ id: string; kind: string; preview: string; confidence: string | null; total: string }>(
    `SELECT id, kind, left(coalesce(text, url, object_ref, ''), 120) AS preview,
            suggested->>'confidence' AS confidence, count(*) OVER () AS total
     FROM capture
     WHERE status = 'inbox' AND suggested->>'project' = $1
     ORDER BY captured_at DESC
     LIMIT $2`,
    [slug, limits.captures]
  );

  const human = await needHuman(q, { project_slug: slug, limit: HUMAN_ITEMS_IN_BRIEF });
  const p1Ready = await readyP1Count(q, project.id);
  const { p1_max } = await getPolicy(q, 'PRIORITY_LIMITS', project.id);
  const activeMinutes = await ownerActiveMinutes(q, project.id);

  const firstDecision = decisionsRes.rows[0];
  return {
    project: {
      slug: project.slug,
      name: project.name,
      stage: project.stage,
      one_line: project.one_line,
      objective: project.objective,
      next_step: project.next_step,
      doc_pointers: docPointers,
      context_warning: contextWarning,
    },
    tasks: {
      total: toCount(firstTask?.total),
      overdue: toCount(firstTask?.n_overdue),
      p1_ready: p1Ready,
      p1_max,
      lanes: {
        ready: toCount(firstTask?.n_ready),
        doing: toCount(firstTask?.n_doing),
        human: toCount(firstTask?.n_human),
        waiting: toCount(firstTask?.n_waiting),
        later: toCount(firstTask?.n_later),
      },
      items: tasksRes.rows.map((t) => {
        const owner = taskOwner(t, activeMinutes);
        return {
          id: t.id,
          title: t.title,
          status: t.status,
          priority: t.priority,
          kind: t.kind,
          assignee: t.assignee,
          next_action: t.next_action,
          claimed_by: owner?.actor ?? null,
          owner: t.lane === 'doing' && owner ? (owner.conversation ? owner.label : 'sem conversa') : null,
          lane: t.lane,
          overdue: t.overdue,
          due: t.due,
          available_at: t.available_at,
          pending_on: t.pending_on,
          blocks_open: t.blocks_open,
          quadrant: t.quadrant,
        };
      }),
    },
    sessions: sessionsRes.rows.map((s) => ({
      cost: sessionCostFromFacts(s.facts),
      cost_usd: s.cost_usd,
      id: s.id,
      at: s.checkpoint_at ?? s.ended_at,
      actor: formatActor(s.actor_name, s.actor_machine),
      outcome: s.outcome,
      state: s.state,
      open_questions: s.open_questions,
      notes_ref: s.notes_ref,
      left_off: s.left_off,
      digest: s.digest,
    })),
    decisions: {
      project_total: toCount(firstDecision?.project_total),
      ecosystem_total: toCount(firstDecision?.ecosystem_total),
      items: decisionsRes.rows.map((d) => ({ id: d.id, title: d.title, status: d.status, own: d.own })),
    },
    captures: {
      total: toCount(capturesRes.rows[0]?.total),
      items: capturesRes.rows.map((c) => ({ id: c.id, kind: c.kind, preview: c.preview, confidence: c.confidence })),
    },
    human,
  };
}

function shownOf(total: number, shown: number, where: string): string {
  return shown < total ? ` (${shown} abaixo; o resto ${where})` : '';
}

function renderHumanItem(h: HumanItem): string {
  const title = h.title.length > 140 ? `${h.title.slice(0, 139)}…` : h.title;
  const extras = [
    h.overdue ? `VENCIDA ${h.due ?? ''}` : h.due ? `prazo ${h.due}` : null,
    `${h.age_days}d`,
    h.holds > 0 ? `segura ${h.holds}` : null,
  ].filter((e) => e !== null);
  return `- ${HUMAN_KIND_LABEL[h.kind]} «${title}» (${shortId(h.id)}) · ${extras.join(' · ')}`;
}

// Prazo vencido não esconde a task: ela aparece marcada como VENCIDA (2026-10-03).
function renderTask(t: BriefTask, withNextAction: boolean): string[] {
  const who = t.assignee === 'human' ? 'HUMANO' : (t.claimed_by ?? t.assignee);
  const where = t.lane === 'doing' ? t.status : TASK_LANE_LABEL[t.lane];
  const extras = [
    t.quadrant ? t.quadrant.replace('_', ' ') : null,
    t.overdue ? `VENCIDA ${t.due ?? ''}` : t.due ? `prazo ${t.due}` : null,
    t.lane === 'waiting' && t.pending_on.length ? `espera ${t.pending_on.map(shortId).join(',')}` : null,
    t.lane === 'later' && t.available_at ? `a partir de ${t.available_at}` : null,
    t.blocks_open > 0 ? `segura ${t.blocks_open}` : null,
    t.owner ? `com ${t.owner}` : null,
  ].filter((e) => e !== null);
  const tail = extras.length ? ` · ${extras.join(' · ')}` : '';
  const lines = [`- ${shortId(t.id)} ${where} p${t.priority} ${t.kind ?? 'sem-kind'} ${who}${tail} | ${t.title}`];
  if (withNextAction && t.next_action) lines.push(`  próxima ação: ${t.next_action}`);
  return lines;
}

function laneSummary(tasks: BriefData['tasks']): string {
  const { lanes } = tasks;
  const parts = [`prontas ${lanes.ready}`, `andamento ${lanes.doing}`, `humano ${lanes.human}`, `esperando ${lanes.waiting}`, `depois ${lanes.later}`];
  if (tasks.overdue > 0) parts.unshift(`VENCIDAS ${tasks.overdue}`);
  if (tasks.p1_ready > tasks.p1_max) parts.push(`p1 prontas ${tasks.p1_ready} > teto ${tasks.p1_max}: rebaixe as que não são as mais importantes`);
  return parts.join(' · ');
}

// Renderiza com as quantidades de `view` (≤ as carregadas). Puro: testável sem banco.
export function renderBrief(data: BriefData, view: BriefView): string {
  const { project, tasks, sessions, decisions, captures, human } = data;
  const out: string[] = [];

  out.push(`# brief · ${project.slug} (${project.stage}) · ${project.name}`);
  out.push(project.one_line);
  if (project.objective) out.push(`objetivo: ${project.objective}`);
  if (project.next_step) out.push(`próximo passo: ${project.next_step}`);

  if (human.total > 0) {
    const { decisions: d, tasks: t, questions: qs } = human.counts;
    out.push('', `## precisa do humano: ${human.total} (decisões ${d} · tasks ${t} · perguntas ${qs})${human.shown < human.total ? ' · resto em need_human' : ''}`);
    human.items.forEach((h) => out.push(renderHumanItem(h)));
  }

  const shownTasks = tasks.items.slice(0, view.tasks);
  out.push('', `## tasks abertas: ${tasks.total}${shownOf(tasks.total, shownTasks.length, 'em list_tasks')}`);
  if (tasks.total > 0) out.push(laneSummary(tasks));
  shownTasks.forEach((t) => out.push(...renderTask(t, view.next_actions)));

  const [last, ...previous] = sessions;
  if (last) {
    out.push('', `## última conversa: ${isoMinute(last.at)} · ${last.actor ?? '?'} · ${last.outcome ?? 'sem checkpoint'} · ${last.state} · ${shortId(last.id)}`);
    if (last.cost || last.cost_usd != null) {
      out.push(`custo: ${formatSessionCost(last.cost_usd == null ? null : Number(last.cost_usd), last.cost?.coverage ?? 'unknown')}`);
      if (last.cost?.unpriced_models.length) out.push(`modelos sem preço: ${last.cost.unpriced_models.length} · detalhe em read_session('${shortId(last.id)}')`);
    }
    // Todas as perguntas ficam na sessão; o brief mostra as primeiras e aponta o resto.
    last.open_questions.slice(0, view.questions).forEach((question, i) => out.push(`pergunta ${i + 1}: ${question}`));
    const hidden = last.open_questions.length - Math.min(view.questions, last.open_questions.length);
    if (hidden > 0) out.push(`+${hidden} pergunta(s) em read_session('${shortId(last.id)}')`);
    if (last.notes_ref) out.push(`notas: ${last.notes_ref}`);
    if (!last.outcome && last.left_off) {
      out.push(view.legacy_left_off ? `onde parou (registro v1): ${last.left_off}` : 'onde parou: read_session');
    }
  } else {
    out.push('', '## última conversa: nenhuma registrada');
  }
  const shownPrevious = previous.slice(0, view.previous_sessions);
  if (shownPrevious.length) {
    out.push('', '## antes');
    shownPrevious.forEach((s) =>
      out.push(`- ${isoMinute(s.at)} · ${s.actor ?? '?'} · ${s.outcome ?? 'v1'} · ${s.state} · ${s.digest ?? '—'} · ${shortId(s.id)}`)
    );
  }

  const shownDecisions = decisions.items.slice(0, view.decisions);
  const decisionsTotal = decisions.project_total + decisions.ecosystem_total;
  out.push(
    '',
    `## decisões vigentes: projeto ${decisions.project_total} · ecossistema ${decisions.ecosystem_total}` +
      shownOf(decisionsTotal, shownDecisions.length, 'em list_decisions')
  );
  shownDecisions.forEach((d) =>
    out.push(`- ${shortId(d.id)} ${d.own ? '' : '[eco] '}${d.title}`)
  );

  if (captures.total > 0) {
    out.push('', `## capturas sugeridas: ${captures.total}${shownOf(captures.total, captures.items.length, 'no painel')} · triagem: triage_capture`);
    captures.items.forEach((c) => out.push(`- ${shortId(c.id)} ${c.kind}${c.confidence ? ` p=${c.confidence}` : ''} | ${c.preview}`));
  }

  out.push('', '## ponteiros');
  if (project.doc_pointers.length) {
    out.push(`docs: ${project.doc_pointers.map((d) => `${d.ref}${d.title ? ` (${d.title})` : ''}`).join(' · ')}`);
  }
  if (project.context_warning) out.push(`contexto do projeto: ${project.context_warning}`);
  out.push(`playbooks: ${PLAYBOOK_URI_PREFIX}<nome> (ciclo de task: work-loop) · sob demanda: read_task, read_decision, list_decisions, read_session, list_sessions, read_document`);
  return out.join('\n');
}

// Encolhe na ordem abaixo até caber; cada passo aparece no texto como contagem.
const SHRINK_STEPS: readonly ((v: BriefView) => BriefView | null)[] = [
  (v) => (v.decisions > MIN_ITEMS_WHEN_SHRINKING ? { ...v, decisions: Math.max(MIN_ITEMS_WHEN_SHRINKING, Math.floor(v.decisions / 2)) } : null),
  (v) => (v.previous_sessions > 0 ? { ...v, previous_sessions: 0 } : null),
  (v) => (v.questions > 1 ? { ...v, questions: 1 } : null),
  (v) => (v.legacy_left_off ? { ...v, legacy_left_off: false } : null),
  (v) => (v.tasks > MIN_ITEMS_WHEN_SHRINKING ? { ...v, tasks: Math.max(MIN_ITEMS_WHEN_SHRINKING, Math.floor(v.tasks / 2)) } : null),
  (v) => (v.next_actions ? { ...v, next_actions: false } : null),
];

export interface Brief {
  text: string;
  tokens: number;
  max_tokens: number;
  shrunk: boolean;
  view: BriefView;
}

// questionsMax: quantas open_questions da última conversa o brief mostra (CHECKPOINT_LIMITS).
export function fitBrief(data: BriefData, limits: BriefLimits, maxTokens: number, questionsMax: number): Brief {
  let view: BriefView = {
    questions: questionsMax,
    tasks: limits.tasks,
    decisions: limits.decisions,
    previous_sessions: limits.previous_sessions,
    legacy_left_off: true,
    next_actions: true,
  };
  let text = renderBrief(data, view);
  let shrunk = false;
  while (estimateTokens(text) > maxTokens) {
    const next = SHRINK_STEPS.map((step) => step(view)).find((v) => v !== null);
    if (!next) break;
    view = next;
    shrunk = true;
    text = renderBrief(data, view);
  }
  const tokens = estimateTokens(text);
  if (tokens > maxTokens) {
    text += `\n\n[ACIMA DO TETO] ~${tokens} tokens com tudo encolhido; teto ${maxTokens} (policy BRIEF_MAX_TOKENS).`;
  }
  return { text, tokens: estimateTokens(text), max_tokens: maxTokens, shrunk, view };
}

export async function buildBrief(q: Q, slug: string): Promise<Brief> {
  const projectId = await projectIdBySlug(q, slug);
  const limits = await getPolicy(q, 'BRIEF_LIMITS', projectId);
  const maxTokens = await getPolicy(q, 'BRIEF_MAX_TOKENS', projectId);
  const { open_questions_max } = await getPolicy(q, 'CHECKPOINT_LIMITS', projectId);
  const data = await loadBriefData(q, slug, limits);
  return fitBrief(data, limits, maxTokens, open_questions_max);
}
