// Reserva de task por conversa, sem trava (migration 008; decisão «Reserva de task visível sem trava,
// com release de claimed, in_progress e blocked para open»).
//
// O claim grava a sessão dona (task.claimed_session), resolvida pelo mesmo par cliente + conversa do
// checkpoint; sem conversation_id cai na linha mcp:… deste processo. Qualquer conversa atualiza,
// fecha ou libera a task: se a dona está ativa, o retorno traz `warning` (nunca recusa). Assumir é
// explícito (claim_task com take_over) e vira event task.handoff; release volta a task para open
// (o banco limpa o dono) e vira task.released com o motivo.
//
// Ativa = conversa aberta (o hook abriu e não fechou) com sinal de vida (checkpoint ou last_seen_at)
// dentro de TASK_OWNER_ACTIVE_MINUTES (008). Pode estar ativa = desconhecida
// (sem hook, ou com o fim falso do MCP antigo) com sinal na mesma janela: não há prova de que está
// aberta, mas pode estar viva com a task, então também avisa, com texto próprio (decisão «Reserva sem
// trava também avisa quando a dona tem estado desconhecido e sinal recente»).
//
// Sem trava de reserva, mas cada escrita lê o dono com a linha da task travada (SELECT … FOR UPDATE,
// só até o fim da transação): o aviso, o evento e o resultado descrevem a reserva no instante da
// escrita, e duas escritas na mesma task entram uma depois da outra (revisão F1/F2).
import type { Conversation, ConversationCtx, Q, SessionState, TaskKind, TaskLane, TaskModelEffort, TaskModelProfile, TaskStatus } from './domain.ts';
import { CoreError, fromDatabaseError, HarnessError, notFound } from './errors.ts';
import { clipText, formatActor } from './format.ts';
import { getPolicy } from './policy.ts';
import { sessionLastSeenSql, sessionStateSql } from './session-sql.ts';

export const DOING_STATUSES = ['claimed', 'in_progress', 'blocked'] as const satisfies readonly TaskStatus[];
const FINAL_STATUSES: readonly TaskStatus[] = ['done', 'cancelled'];

// Colunas do dono num SELECT com `LEFT JOIN session <s> ON <s>.id = t.claimed_session` e
// `LEFT JOIN actor <a> ON <a>.id = t.claimed_by`. Minutos parados contados pelo relógio do banco.
export function ownerColumnsSql(s: string, a: string): string {
  return `${s}.id AS owner_session, ${s}.client AS owner_client, ${s}.conversation_id AS owner_conversation,
          CASE WHEN ${s}.id IS NULL THEN NULL ELSE ${sessionStateSql(s)} END AS owner_state,
          CASE WHEN ${sessionLastSeenSql(s)} IS NULL THEN NULL
               ELSE GREATEST(0, floor(extract(epoch FROM now() - ${sessionLastSeenSql(s)}) / 60))::int END AS owner_idle_minutes,
          ${a}.name AS claimed_name, ${a}.machine AS claimed_machine`;
}

export interface OwnerRow {
  owner_session: string | null;
  owner_client: string | null;
  owner_conversation: string | null;
  owner_state: SessionState | null;
  owner_idle_minutes: number | null;
  claimed_name: string | null;
  claimed_machine: string | null;
}

export interface TaskOwner {
  actor: string | null; // claimed_by
  session_id: string | null; // null = sem conversa (reserva antiga, painel ou SQL)
  conversation: string | null; // <cliente>:<8 primeiros da conversa>
  state: SessionState | null;
  idle_minutes: number | null; // desde o último sinal de vida; null = nenhum registrado
  active: boolean; // aberta e sinal dentro de TASK_OWNER_ACTIVE_MINUTES
  possibly_active: boolean; // desconhecida e sinal dentro da mesma janela
  label: string;
}

// Teto do rótulo: o conversation_id vem do cliente sem limite de tamanho, e o rótulo vai inteiro para
// o brief (≤ BRIEF_MAX_TOKENS). O id completo fica em session_id/read_session para lookup.
const CONVERSATION_HEAD_MAX = 24; // cliente + prefixo do id até o último ':'
const ACTOR_LABEL_MAX = 40;

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

// <cliente>:<prefixo>:<8 primeiros depois do último ':'>, com cliente + prefixo cortados em
// CONVERSATION_HEAD_MAX: mcp:<uuid> vira mcp:<8>; id do cliente vira os 8 primeiros.
export function conversationLabel(client: string | null, id: string | null): string {
  const raw = id ?? '?';
  const cut = raw.lastIndexOf(':') + 1;
  return clip(`${client ?? '?'}:${raw.slice(0, cut)}`, CONVERSATION_HEAD_MAX) + raw.slice(cut, cut + 8);
}

function ago(minutes: number): string {
  if (minutes < 60) return `${minutes} min`;
  if (minutes < 48 * 60) return `${Math.floor(minutes / 60)} h`;
  return `${Math.floor(minutes / (24 * 60))} d`;
}

// null = ninguém com a task (nem actor nem sessão).
export function taskOwner(row: OwnerRow, activeMinutes: number): TaskOwner | null {
  const actor = formatActor(row.claimed_name, row.claimed_machine);
  if (!row.owner_session) {
    return actor
      ? {
          actor,
          session_id: null,
          conversation: null,
          state: null,
          idle_minutes: null,
          active: false,
          possibly_active: false,
          label: `${clip(actor, ACTOR_LABEL_MAX)} · sem conversa`,
        }
      : null;
  }
  const conversation = conversationLabel(row.owner_client, row.owner_conversation);
  const idle = row.owner_idle_minutes;
  const recent = idle !== null && idle < activeMinutes;
  const active = row.owner_state === 'aberta' && recent;
  const possiblyActive = row.owner_state === 'desconhecida' && recent;
  // Desconhecida não é "ativa" nem "parada": só se sabe quando foi o último sinal.
  const seen =
    idle === null
      ? 'sem atividade registrada'
      : active
        ? `ativa há ${ago(idle)}`
        : possiblyActive
          ? `pode estar ativa · sinal há ${ago(idle)}`
          : row.owner_state === 'desconhecida'
            ? `último sinal há ${ago(idle)}`
            : `parada há ${ago(idle)}`;
  return {
    actor,
    session_id: row.owner_session,
    conversation,
    state: row.owner_state,
    idle_minutes: idle,
    active,
    possibly_active: possiblyActive,
    label: `${conversation} · ${row.owner_state ?? '?'} · ${seen}`,
  };
}

export async function ownerActiveMinutes(q: Q, projectId: string | null): Promise<number> {
  return getPolicy(q, 'TASK_OWNER_ACTIVE_MINUTES', projectId);
}

interface Ownership extends OwnerRow {
  id: string;
  title: string;
  status: TaskStatus;
  kind: TaskKind | null;
  next_action: string | null;
  project_id: string;
  lane: TaskLane | null;
  pending_on: string[];
  my_session: string | null;
}

// Trava a linha da task até o fim da transação (trava curta de escrita, não reserva) e devolve o
// projeto. Leituras depois dela, no READ COMMITTED, veem o dono que a escrita vai encontrar; outra
// escrita na mesma task espera este COMMIT. Fora de transação a trava não vale nada: as fachadas
// (tools.ts) sempre chamam o domínio dentro de withTransaction.
export async function lockTask(q: Q, taskId: string): Promise<{ project_id: string }> {
  const res = await q<{ project_id: string }>(`SELECT project_id FROM task WHERE id = $1 FOR UPDATE`, [taskId]);
  const row = res.rows[0];
  if (!row) throw notFound('task', taskId);
  return row;
}

async function loadOwnership(q: Q, taskId: string, conversation: Conversation | undefined): Promise<Ownership> {
  const res = await q<Ownership>(
    `SELECT t.id, t.title, t.status, t.kind, t.next_action, t.project_id, f.lane, COALESCE(f.pending_on, '{}'::uuid[]) AS pending_on,
            ${ownerColumnsSql('s', 'ca')},
            (SELECT m.id FROM session m WHERE m.client = $2 AND m.conversation_id = $3) AS my_session
     FROM task t
     LEFT JOIN task_flow f ON f.id = t.id
     LEFT JOIN session s ON s.id = t.claimed_session
     LEFT JOIN actor ca ON ca.id = t.claimed_by
     WHERE t.id = $1`,
    [taskId, conversation?.client ?? null, conversation?.conversationId ?? null]
  );
  const row = res.rows[0];
  if (!row) throw notFound('task', taskId);
  return row;
}

// Linha da conversa para a reserva: a mesma do checkpoint (UNIQUE account_id, client, conversation_id);
// cria se não existe. Claim é sinal de vida: last_seen_at = now().
async function touchConversationSession({ q, actor, conversation }: ConversationCtx, projectId: string): Promise<string> {
  const res = await q<{ id: string }>(
    `INSERT INTO session (account_id, project_id, actor_id, started_at, client, conversation_id, last_seen_at)
     VALUES (current_account(), $1, $2, $3, $4, $5, now())
     ON CONFLICT ON CONSTRAINT session_conversation_unique DO UPDATE SET
       project_id   = COALESCE(session.project_id, EXCLUDED.project_id),
       last_seen_at = now()
     RETURNING id`,
    [projectId, actor.id, conversation.startedAt, conversation.client, conversation.conversationId]
  );
  const row = res.rows[0];
  if (!row) throw new Error('upsert de session sem RETURNING — RLS/account errado');
  return row.id;
}

function foreignActiveWarning(owner: TaskOwner | null, mySession: string | null, what: string): string | null {
  if (!owner || owner.session_id === mySession) return null;
  const tail = `; ${what} gravado assim mesmo (reserva sem trava). Combine com ela antes de seguir; para assumir: claim_task(take_over=true).`;
  if (owner.active) return `a task está com outra conversa ativa (${owner.label})${tail}`;
  if (owner.possibly_active) return `a task está com outra conversa que pode estar ativa (estado desconhecido, sinal recente: ${owner.label})${tail}`;
  return null;
}

// Para update_task e checkpoint.task_updates: aviso se a dona é outra conversa ativa, e a sessão dona
// (vai no event task.edited). Quem chama já travou a linha (lockTask), senão o dono lido pode mudar
// antes da escrita.
export async function ownerCheck(
  q: Q,
  taskId: string,
  conversation: Conversation | undefined
): Promise<{ warning: string | null; owner_session: string | null }> {
  const cur = await loadOwnership(q, taskId, conversation);
  const owner = taskOwner(cur, await ownerActiveMinutes(q, cur.project_id));
  return { warning: foreignActiveWarning(owner, cur.my_session, 'update'), owner_session: cur.owner_session };
}

async function emit(ctx: ConversationCtx, verb: string, taskId: string, payload: Record<string, unknown>): Promise<void> {
  await ctx.q(
    `INSERT INTO event (account_id, actor_id, verb, subject_kind, subject_id, payload)
     VALUES (current_account(), $1, $2, 'task', $3, $4)`,
    [ctx.actor.id, verb, taskId, JSON.stringify({ ...payload, conversation_id: ctx.conversation.conversationId })]
  );
}

// O essencial para começar (relatório 2026-10-06 §7.3): 14 de 48 claims eram seguidos de read_task só
// para ler why, done_when e o body. O body vem até CLAIM_BODY_MAX_CHARS; o inteiro, em read_task.
const CLAIM_BODY_MAX_CHARS = 2000;

export interface ClaimedTask {
  id: string;
  title: string;
  status: TaskStatus;
  kind: TaskKind | null;
  why: string | null;
  done_when: string | null;
  next_action: string | null;
  links: unknown;
  write_scope: string[] | null;
  model_profile: TaskModelProfile | null;
  model_effort: TaskModelEffort | null;
  body: string | null;
  body_truncated?: true;
}

export type ClaimResult =
  | {
      claimed: true;
      task: ClaimedTask;
      session_id: string;
      from: string | null; // dono anterior quando houve take_over
      note: string | null;
      warning: string | null;
    }
  | { claimed: false; reason: string; owner: TaskOwner | null; hint: string | null };

async function claimedTask(q: Q, taskId: string): Promise<ClaimedTask> {
  const res = await q<Omit<ClaimedTask, 'body_truncated'>>(
    `SELECT id, title, status, kind, why, done_when, next_action, links, write_scope, model_profile, model_effort, body
     FROM task WHERE id = $1`,
    [taskId]
  );
  const row = res.rows[0];
  if (!row) throw notFound('task', taskId);
  const body = clipText(row.body, CLAIM_BODY_MAX_CHARS);
  return { ...row, body: body.text, ...(body.truncated ? { body_truncated: true as const } : {}) };
}

export async function claimTask(ctx: ConversationCtx, { task_id, take_over }: { task_id: string; take_over?: boolean | undefined }): Promise<ClaimResult> {
  const { q, actor } = ctx;
  // `seen` é a reserva no começo da chamada; a sessão é gravada antes da trava da task, na mesma ordem
  // do checkpoint (session → task_updates).
  const seen = await loadOwnership(q, task_id, ctx.conversation);
  const minutes = await ownerActiveMinutes(q, seen.project_id);
  const sessionId = await touchConversationSession(ctx, seen.project_id);
  await lockTask(q, task_id);
  let cur = await loadOwnership(q, task_id, ctx.conversation);

  // take_over que esperou a trava enquanto outra escrita trocou a dona ou liberou a task não assume
  // por cima calado: devolve o estado novo para a conversa decidir de novo.
  const doing = (s: TaskStatus): boolean => (DOING_STATUSES as readonly TaskStatus[]).includes(s);
  const moved = doing(seen.status) && !FINAL_STATUSES.includes(cur.status) && (!doing(cur.status) || cur.owner_session !== seen.owner_session);
  if (take_over && moved && cur.owner_session !== sessionId) {
    return {
      claimed: false,
      reason: `a reserva mudou durante o take_over (outra conversa assumiu ou liberou): task em '${cur.status}'.`,
      owner: taskOwner(cur, minutes),
      hint: 'leia de novo com read_task e decida.',
    };
  }

  if (cur.status === 'open') {
    const res = await q<{ id: string }>(
      `UPDATE task SET status = 'claimed', claimed_by = $2, claimed_at = now(), claimed_session = $3, updated_at = now()
       WHERE id = $1 AND status = 'open' RETURNING id`,
      [task_id, actor.id, sessionId]
    );
    if (res.rows[0]) {
      await emit(ctx, 'task.claimed', task_id, { session_id: sessionId, lane: cur.lane });
      // A09: claim numa task que espera dependência não é recusado, só avisado.
      const warning =
        cur.lane === 'waiting'
          ? `a task está na raia esperando: depende de ${cur.pending_on.map((id) => id.slice(0, 8)).join(', ')} ainda aberta(s). Reservada assim mesmo; confira se dá para começar.`
          : null;
      return { claimed: true, task: await claimedTask(q, task_id), session_id: sessionId, from: null, note: null, warning };
    }
    // Com a linha travada não acontece; fica para chamada fora de transação: segue com o estado novo.
    cur = await loadOwnership(q, task_id, ctx.conversation);
  }

  const owner = taskOwner(cur, minutes);
  if (FINAL_STATUSES.includes(cur.status)) {
    return { claimed: false, reason: `task em '${cur.status}' (status final): não há o que reservar.`, owner, hint: null };
  }
  if (cur.owner_session === sessionId) {
    return { claimed: true, task: await claimedTask(q, task_id), session_id: sessionId, from: null, note: 'a task já estava com esta conversa', warning: null };
  }
  if (!take_over) {
    return {
      claimed: false,
      reason: `task em '${cur.status}' com ${owner?.label ?? 'ninguém registrado'}`,
      owner,
      hint: 'para assumir: claim_task(task_id, take_over=true) — fica no event task.handoff; para devolver à fila: release_task(task_id, reason).',
    };
  }

  // Passagem: troca dono e sessão sem mudar status. A condição na sessão anterior impede que duas
  // passagens simultâneas se sobreponham caladas.
  const res = await q<{ id: string }>(
    `UPDATE task SET claimed_by = $2, claimed_at = now(), claimed_session = $3, updated_at = now()
     WHERE id = $1 AND status = ANY($4::task_status[]) AND claimed_session IS NOT DISTINCT FROM $5
     RETURNING id`,
    [task_id, actor.id, sessionId, DOING_STATUSES, cur.owner_session]
  );
  if (!res.rows[0]) {
    const now = await loadOwnership(q, task_id, ctx.conversation);
    return {
      claimed: false,
      reason: `a reserva mudou durante o take_over (outra conversa assumiu ou liberou): task em '${now.status}'.`,
      owner: taskOwner(now, minutes),
      hint: 'leia de novo com read_task e decida.',
    };
  }
  await emit(ctx, 'task.handoff', task_id, {
    from_session: cur.owner_session,
    from_actor: owner?.actor ?? null,
    from_was_active: owner?.active ?? false,
    from_possibly_active: owner?.possibly_active ?? false,
    to_session: sessionId,
    status: cur.status,
  });
  const warning = owner?.active
    ? `a conversa ${owner.label} estava ativa: avise-a de que a task passou para esta conversa.`
    : owner?.possibly_active
      ? `a conversa ${owner.label} pode estar ativa (estado desconhecido, sinal recente): avise-a de que a task passou para esta conversa.`
      : null;
  return { claimed: true, task: await claimedTask(q, task_id), session_id: sessionId, from: owner?.label ?? null, note: null, warning };
}

export interface ReleaseResult {
  released: boolean;
  task: { id: string; title: string; status: TaskStatus; lane: TaskLane | null; next_action: string | null };
  from: string | null; // dono que a task tinha
  reason: string | null; // por que não liberou (released:false)
  warning: string | null;
}

// Devolve a task à fila: claimed | in_progress | blocked → open. Quem limpa dono e sessão é o banco
// (trigger da 008); next_action, body e outcome ficam. Task já open não é erro (released:false).
// Lê com a linha travada: o aviso e o task.released citam a dona que foi de fato liberada, e de dois
// releases simultâneos o segundo encontra a task open (released:false, sem segundo evento).
export async function releaseTask(ctx: ConversationCtx, { task_id, reason }: { task_id: string; reason: string }): Promise<ReleaseResult> {
  const { q } = ctx;
  if (!reason.trim()) throw new HarnessError('release_task', ['reason vazio: diga por que a task volta para a fila'], 'task');
  await lockTask(q, task_id);
  const cur = await loadOwnership(q, task_id, ctx.conversation);
  const owner = taskOwner(cur, await ownerActiveMinutes(q, cur.project_id));
  if (FINAL_STATUSES.includes(cur.status)) {
    throw new CoreError(
      'INVALID_TRANSITION',
      `task em '${cur.status}' é final: release_task só devolve claimed, in_progress ou blocked para open.`,
      'para refazer trabalho fechado, crie uma task nova (create_task) citando esta.'
    );
  }
  const snapshot = { id: cur.id, title: cur.title, status: cur.status, lane: cur.lane, next_action: cur.next_action };
  if (cur.status === 'open') {
    return { released: false, task: snapshot, from: null, reason: 'a task já está open (na fila).', warning: null };
  }

  const warning = foreignActiveWarning(owner, cur.my_session, 'release');
  try {
    // A condição repete a leitura travada: open → open nem passaria pelo trigger de transição.
    const res = await q(`UPDATE task SET status = 'open', updated_at = now() WHERE id = $1 AND status = ANY($2::task_status[])`, [task_id, DOING_STATUSES]);
    if (res.rowCount !== 1) throw new Error(`release_task: UPDATE sem linha com a task ${task_id} travada em '${cur.status}'`);
  } catch (e) {
    throw fromDatabaseError(e) ?? e;
  }
  await emit(ctx, 'task.released', task_id, {
    reason: reason.trim(),
    from_status: cur.status,
    from_session: cur.owner_session,
    from_actor: owner?.actor ?? null,
    from_was_active: owner?.active ?? false,
    from_possibly_active: owner?.possibly_active ?? false,
  });
  const after = await q<ReleaseResult['task']>(
    `SELECT t.id, t.title, t.status, f.lane, t.next_action FROM task t LEFT JOIN task_flow f ON f.id = t.id WHERE t.id = $1`,
    [task_id]
  );
  const task = after.rows[0];
  if (!task) throw notFound('task', task_id);
  return { released: true, task, from: owner?.label ?? null, reason: null, warning };
}
