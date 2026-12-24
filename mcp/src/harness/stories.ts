// Histórias (migration 011): transformação com fim que agrupa
// tasks. Não é a user story do Scrum. O cartão é before (antes), conflict (conflito), done_when
// (condição), due + on_fail (prazo e falha) e outcome (desfecho); fechar exige desfecho e a próxima
// história ou "fim" explícito com motivo. Essas regras são CHECKs do banco, para todo escritor (MCP,
// painel, SQL): aqui só se grava e se lê; a recusa volta traduzida por fromDatabaseError.
//
// Onda (wave) é calculada a cada leitura a partir de task_dependency (migration 007), nunca gravada:
// entre as tasks abertas da história, onda 1 = sem dependência aberta dentro da história; onda N =
// 1 + a maior onda das que ela espera. Dependência fora da história não muda a onda, só aparece em
// pending_outside.
import { toCount, type ConversationCtx, type Q, type StoryStatus, type TaskAssignee, type TaskKind, type TaskLane, type TaskModelEffort, type TaskModelProfile, type TaskStatus } from './domain.ts';
import { CoreError, fromDatabaseError, notFound } from './errors.ts';
import { formatActor } from './format.ts';
import { projectIdBySlug } from './tasks.ts';
import { pageOffset, type PageInput } from './pagination.ts';

// Status com que uma história pode nascer: fechar é update_story (exige desfecho e próxima/fim).
export const STORY_CREATE_STATUSES = ['active', 'waiting'] as const;
export type StoryCreateStatus = (typeof STORY_CREATE_STATUSES)[number];

const CLOSED_TASK: readonly TaskStatus[] = ['done', 'cancelled'];

export interface StoryCard {
  id: string;
  project_slug: string | null; // null = ecossistema
  title: string;
  before: string | null;
  conflict: string | null;
  done_when: string;
  due: string | null; // YYYY-MM-DD
  on_fail: string | null;
  status: StoryStatus;
  resume_when: string | null;
  outcome: string | null;
  next_story_id: string | null;
  end_reason: string | null;
  source_ref: string | null;
  created_by: string | null;
  created_at: Date;
  updated_at: Date;
  closed_at: Date | null;
}

// Colunas do cartão sobre story `s` e project `p`, e as do autor (actor `a`): uma lista só para
// create, update e read devolverem a mesma forma.
const CARD_COLUMNS = `s.id, p.slug AS project_slug, s.title, s.before, s.conflict, s.done_when,
  to_char(s.due, 'YYYY-MM-DD') AS due, s.on_fail, s.status, s.resume_when, s.outcome, s.next_story_id,
  s.end_reason, s.source_ref, a.name AS created_name, a.machine AS created_machine,
  s.created_at, s.updated_at, s.closed_at`;

type CardRow = Omit<StoryCard, 'created_by'> & { created_name: string; created_machine: string | null };

function toCard({ created_name, created_machine, ...card }: CardRow): StoryCard {
  return { ...card, created_by: formatActor(created_name, created_machine) };
}

async function readCard(q: Q, storyId: string): Promise<StoryCard> {
  const res = await q<CardRow>(
    `SELECT ${CARD_COLUMNS}
     FROM story s LEFT JOIN project p ON p.id = s.project_id JOIN actor a ON a.id = s.created_by
     WHERE s.id = $1`,
    [storyId]
  );
  const row = res.rows[0];
  if (!row) throw notFound('story', storyId);
  return toCard(row);
}

// ─────────────────────────── create_story ───────────────────────────
export interface StoryDraft {
  project_slug?: string | undefined; // omitido = ecossistema
  title: string;
  done_when: string;
  before?: string | undefined;
  conflict?: string | undefined;
  due?: string | undefined;
  on_fail?: string | undefined;
  status?: StoryCreateStatus | undefined;
  resume_when?: string | undefined;
  source_ref?: string | undefined;
}

// O trigger log_event grava story.created com actor = created_by.
export async function createStory(ctx: ConversationCtx, input: StoryDraft): Promise<StoryCard> {
  const { q, actor } = ctx;
  const projectId = input.project_slug ? await projectIdBySlug(q, input.project_slug) : null;
  let res;
  try {
    res = await q<{ id: string }>(
      `INSERT INTO story (account_id, project_id, title, before, conflict, done_when, due, on_fail, status,
                          resume_when, source_ref, created_by)
       VALUES (current_account(), $1, $2, $3, $4, $5, $6::date, $7, $8::story_status, $9, $10, $11)
       RETURNING id`,
      [
        projectId,
        input.title,
        input.before ?? null,
        input.conflict ?? null,
        input.done_when,
        input.due ?? null,
        input.on_fail ?? null,
        input.status ?? 'active',
        input.resume_when ?? null,
        input.source_ref ?? null,
        actor.id,
      ]
    );
  } catch (e) {
    throw fromDatabaseError(e) ?? e;
  }
  const row = res.rows[0];
  if (!row) throw new Error('INSERT sem RETURNING — RLS/account errado');
  return readCard(q, row.id);
}

// ─────────────────────────── update_story ───────────────────────────
// Campo omitido fica; null limpa os opcionais. title e done_when nunca ficam nulos (NOT NULL).
export interface StoryUpdate {
  story_id: string;
  title?: string | undefined;
  done_when?: string | undefined;
  before?: string | null | undefined;
  conflict?: string | null | undefined;
  due?: string | null | undefined;
  on_fail?: string | null | undefined;
  status?: StoryStatus | undefined;
  resume_when?: string | null | undefined;
  outcome?: string | null | undefined;
  next_story_id?: string | null | undefined;
  end_reason?: string | null | undefined;
  source_ref?: string | null | undefined;
}

const STORY_EDITABLE = [
  'title', 'done_when', 'before', 'conflict', 'due', 'on_fail', 'status', 'resume_when', 'outcome',
  'next_story_id', 'end_reason', 'source_ref',
] as const;
type StoryEditable = (typeof STORY_EDITABLE)[number];
type StoryEditableRow = Record<StoryEditable, string | null>;
const STORY_CASTS: Partial<Record<StoryEditable, string>> = { due: '::date', status: '::story_status', next_story_id: '::uuid' };

export interface UpdatedStory extends StoryCard {
  changed: StoryEditable[];
}

// O trigger grava story.updated com actor = created_by (o autor, não quem mudou); por isso a mesma
// transação grava story.edited com quem mudou, a conversa e o valor anterior (como task.edited).
export async function updateStory(ctx: ConversationCtx, input: StoryUpdate): Promise<UpdatedStory> {
  const { q, actor, conversation } = ctx;
  const wanted: Partial<StoryEditableRow> = {};
  for (const field of STORY_EDITABLE) {
    const value = input[field];
    if (value !== undefined) wanted[field] = value;
  }
  if (Object.keys(wanted).length === 0) {
    throw new CoreError('DATA_INVALID', 'Nada para mudar.', `passe ao menos um de ${STORY_EDITABLE.join(', ')}.`);
  }

  const found = await q<StoryEditableRow>(
    `SELECT title, done_when, before, conflict, to_char(due, 'YYYY-MM-DD') AS due, on_fail, status::text AS status,
            resume_when, outcome, next_story_id, end_reason, source_ref
     FROM story WHERE id = $1 FOR UPDATE`,
    [input.story_id]
  );
  const before = found.rows[0];
  if (!before) throw notFound('story', input.story_id);

  const changed = STORY_EDITABLE.filter((f) => f in wanted && wanted[f] !== before[f]);
  if (changed.length === 0) return { ...(await readCard(q, input.story_id)), changed };

  const params: unknown[] = [input.story_id];
  const sets = ['updated_at = now()'];
  for (const f of changed) {
    params.push(wanted[f]);
    sets.push(`${f} = $${params.length}${STORY_CASTS[f] ?? ''}`);
  }
  try {
    await q(`UPDATE story SET ${sets.join(', ')} WHERE id = $1`, params);
  } catch (e) {
    throw fromDatabaseError(e) ?? e;
  }
  await q(
    `INSERT INTO event (account_id, actor_id, verb, subject_kind, subject_id, payload)
     VALUES (current_account(), $1, 'story.edited', 'story', $2, $3)`,
    [
      actor.id,
      input.story_id,
      JSON.stringify({
        changed,
        before: Object.fromEntries(changed.map((f) => [f, before[f]])),
        client: conversation.client,
        conversation_id: conversation.conversationId,
      }),
    ]
  );
  return { ...(await readCard(q, input.story_id)), changed };
}

// ─────────────────────────── read_story ───────────────────────────
export interface StoryTask {
  id: string;
  project_slug: string;
  title: string;
  status: TaskStatus;
  kind: TaskKind | null;
  priority: number;
  assignee: TaskAssignee;
  lane: TaskLane | null; // null = fechada
  wave: number | null; // null = fechada
  next_action: string | null;
  depends_on: string[]; // dependências abertas dentro da história
  pending_outside: string[]; // dependências abertas fora da história
  write_scope: string[] | null;
  model_profile: TaskModelProfile | null;
  model_effort: TaskModelEffort | null;
}

export interface StoryWave {
  wave: number;
  task_ids: string[];
}

export interface StoryRead extends StoryCard {
  tasks: StoryTask[];
  waves: StoryWave[];
  counts: { open: number; done: number; cancelled: number };
  progress: StoryProgress;
}

export interface StoryProgress {
  total: number;
  done: number;
  cancelled: number;
  lanes: Record<TaskLane, number>;
  // Posição no grafo completo, incluindo tasks fechadas. As `waves` de readStory continuam
  // sendo o plano restante (renumerado após cada fechamento), por compatibilidade.
  current_wave: number | null; // null = nenhuma task aberta
  wave_count: number; // 0 = história sem tasks
}

type ProgressRow = { id: string; story_id: string; status: TaskStatus; lane: TaskLane | null; depends_on: string[] };

// Uma consulta para todas as histórias da página, sem uma readStory por item.
async function storyProgress(q: Q, storyIds: string[]): Promise<Map<string, StoryProgress>> {
  if (!storyIds.length) return new Map();
  const res = await q<ProgressRow>(
    `SELECT t.id, t.story_id, t.status, f.lane,
            ARRAY(SELECT d.depends_on FROM task_dependency d JOIN task b ON b.id = d.depends_on
                  WHERE d.task_id = t.id AND b.story_id = t.story_id ORDER BY d.depends_on) AS depends_on
     FROM task t LEFT JOIN task_flow f ON f.id = t.id WHERE t.story_id = ANY($1::uuid[])`, [storyIds]
  );
  const grouped = new Map<string, ProgressRow[]>();
  for (const r of res.rows) {
    const tasks = grouped.get(r.story_id) ?? [];
    tasks.push(r);
    grouped.set(r.story_id, tasks);
  }
  return new Map(storyIds.map((id) => {
    const tasks = grouped.get(id) ?? [];
    const waveOf = computeWaves(tasks);
    const progress: StoryProgress = {
      total: tasks.length, done: 0, cancelled: 0,
      lanes: { ready: 0, doing: 0, human: 0, waiting: 0, later: 0 },
      current_wave: null, wave_count: 0,
    };
    for (const t of tasks) {
      const wave = waveOf.get(t.id);
      if (wave === undefined) throw new CoreError('DATA_INVALID', 'Task sem onda no grafo da história.', 'verifique task_dependency.');
      progress.wave_count = Math.max(progress.wave_count, wave);
      if (t.status === 'done') progress.done++;
      else if (t.status === 'cancelled') progress.cancelled++;
      else {
        if (t.lane === null) throw new CoreError('DATA_INVALID', 'Task aberta sem raia.', 'verifique a view task_flow.');
        progress.lanes[t.lane]++;
        progress.current_wave = Math.min(progress.current_wave ?? wave, wave);
      }
    }
    return [id, progress];
  }));
}

// Ondas por camadas sobre o grafo das tasks abertas: o banco recusa ciclo em task_dependency, então
// toda task recebe onda; sobra só se o grafo estiver corrompido, e isso é erro, não onda inventada.
export function computeWaves(open: { id: string; depends_on: string[] }[]): Map<string, number> {
  const wave = new Map<string, number>();
  let remaining = open;
  for (let n = 1; remaining.length > 0; n++) {
    const layer = remaining.filter((t) => t.depends_on.every((d) => wave.has(d)));
    if (layer.length === 0) {
      throw new CoreError(
        'DATA_INVALID',
        `Ciclo nas dependências entre as tasks ${remaining.map((t) => t.id).join(', ')}.`,
        'o banco deveria recusar ciclo (migration 007); corrija task_dependency com depends_on_remove.'
      );
    }
    for (const t of layer) wave.set(t.id, n);
    remaining = remaining.filter((t) => !wave.has(t.id));
  }
  return wave;
}

export async function readStory(q: Q, storyId: string): Promise<StoryRead> {
  const card = await readCard(q, storyId);
  const res = await q<Omit<StoryTask, 'wave' | 'depends_on' | 'pending_outside'> & { created_at: Date; pending: string[] }>(
    `SELECT t.id, p.slug AS project_slug, t.title, t.status, t.kind, t.priority, t.assignee, f.lane, t.next_action,
            t.write_scope, t.model_profile, t.model_effort, t.created_at, COALESCE(f.pending_on, '{}'::uuid[]) AS pending
     FROM task t JOIN project p ON p.id = t.project_id LEFT JOIN task_flow f ON f.id = t.id
     WHERE t.story_id = $1`,
    [storyId]
  );
  const openIds = new Set(res.rows.filter((t) => !CLOSED_TASK.includes(t.status)).map((t) => t.id));
  const shaped = res.rows.map(({ pending, created_at, ...t }) => ({
    ...t,
    created_at,
    depends_on: pending.filter((d) => openIds.has(d)),
    pending_outside: pending.filter((d) => !openIds.has(d)),
  }));
  const waveOf = computeWaves(shaped.filter((t) => openIds.has(t.id)));
  const tasks: StoryTask[] = shaped
    .map(({ created_at, ...t }) => ({ ...t, wave: waveOf.get(t.id) ?? null, created_at }))
    .sort((a, b) => (a.wave ?? Infinity) - (b.wave ?? Infinity) || a.priority - b.priority || a.created_at.getTime() - b.created_at.getTime() || a.id.localeCompare(b.id))
    .map(({ created_at: _created, ...t }) => t);
  const waves: StoryWave[] = [];
  for (const t of tasks) {
    if (t.wave === null) continue;
    const layer = waves[t.wave - 1] ?? { wave: t.wave, task_ids: [] };
    layer.task_ids.push(t.id);
    waves[t.wave - 1] = layer;
  }
  const count = (s: TaskStatus) => tasks.filter((t) => t.status === s).length;
  const progress = (await storyProgress(q, [storyId])).get(storyId);
  if (!progress) throw new CoreError('DATA_INVALID', 'História sem progresso calculado.', 'verifique o id da história.');
  return { ...card, tasks, waves, counts: { open: openIds.size, done: count('done'), cancelled: count('cancelled') }, progress };
}

// ─────────────────────────── list_stories ───────────────────────────
export interface StoryListItem {
  id: string;
  project_slug: string | null;
  title: string;
  status: StoryStatus;
  due: string | null;
  tasks_open: number;
  tasks_closed: number;
  closed_at: Date | null;
  progress: StoryProgress;
}

export interface StoryListInput extends PageInput {
  project_slug?: string | undefined;
  status?: StoryStatus | undefined;
  all_projects?: boolean | undefined;
}

// Sem slug: só ecossistema. Com slug: projeto + ecossistema, como list_decisions (D-12). Sem cartão:
// o cartão inteiro e as ondas vêm de read_story.
export async function listStories(q: Q, input: StoryListInput): Promise<{ total: number; shown: number; items: StoryListItem[] }> {
  const { project_slug, status, limit, all_projects = false } = input;
  const offset = pageOffset(input);
  if (all_projects && project_slug) throw new CoreError('INVALID_FIELD', 'Escopos conflitantes.', 'use project_slug ou all_projects, não ambos.');
  const projectId = project_slug ? await projectIdBySlug(q, project_slug) : null;
  const where = `WHERE ($3::boolean OR s.project_id IS NULL OR s.project_id = $1)
       AND ($2::story_status IS NULL OR s.status = $2::story_status)`;
  const params = [projectId, status ?? null, all_projects];
  const count = await q<{ n: string }>(`SELECT count(*) AS n FROM story s ${where}`, params);
  const res = await q<Omit<StoryListItem, 'tasks_open' | 'tasks_closed' | 'progress'>>(
    `SELECT s.id, p.slug AS project_slug, s.title, s.status, to_char(s.due, 'YYYY-MM-DD') AS due, s.closed_at
     FROM story s LEFT JOIN project p ON p.id = s.project_id
     ${where}
     ORDER BY CASE s.status WHEN 'active' THEN 0 WHEN 'waiting' THEN 1 ELSE 2 END, s.due NULLS LAST, s.created_at, s.id
     LIMIT $4 OFFSET $5`,
    [...params, limit, offset]
  );
  const total = toCount(count.rows[0]?.n);
  const progressById = await storyProgress(q, res.rows.map((s) => s.id));
  const items = res.rows.map((s) => {
    const progress = progressById.get(s.id);
    if (!progress) throw new CoreError('DATA_INVALID', 'História sem progresso calculado.', 'verifique o id da história.');
    return { ...s, tasks_open: progress.total - progress.done - progress.cancelled,
      tasks_closed: progress.done + progress.cancelled, progress };
  });
  return { total, shown: items.length, items };
}
