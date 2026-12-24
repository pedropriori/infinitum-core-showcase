// Projetos pelo MCP: criar, editar a linha (próximo passo, estágio, objetivo — o topo do brief) e mover
// task entre projetos. Edição (update_project):
// antes só mudava por SQL direto e o brief ficava apontando para trabalho já feito.
// O trigger log_event grava project.updated sem actor (project não tem coluna de autor); por isso
// a mesma transação grava project.edited com quem mudou, a conversa e o valor anterior.
import type { ConversationCtx } from './domain.ts';
import { CoreError, fromDatabaseError, notFound } from './errors.ts';

export const PROJECT_STAGES = ['nigredo', 'albedo', 'citrinitas', 'rubedo', 'dormant', 'archived'] as const;
export type ProjectStage = (typeof PROJECT_STAGES)[number];

export interface ProjectUpdate {
  project_slug: string;
  next_step?: string | undefined;
  stage?: ProjectStage | undefined;
  objective?: string | undefined;
}

type EditableField = 'next_step' | 'stage' | 'objective';
type EditableRow = Record<EditableField, string | null>;

export interface UpdatedProject extends EditableRow {
  slug: string;
  changed: EditableField[];
}

export async function updateProject(ctx: ConversationCtx, input: ProjectUpdate): Promise<UpdatedProject> {
  const { q } = ctx;
  const wanted: Partial<EditableRow> = {};
  for (const field of ['next_step', 'objective'] as const) {
    const value = input[field];
    if (value === undefined) continue;
    if (!value.trim()) {
      throw new CoreError('DATA_INVALID', `${field} vazio.`, `para mudar, mande o texto novo; para manter, omita ${field}.`);
    }
    wanted[field] = value.trim();
  }
  if (input.stage !== undefined) wanted.stage = input.stage;
  const fields = Object.keys(wanted) as EditableField[];
  if (fields.length === 0) {
    throw new CoreError('DATA_INVALID', 'Nada para mudar.', 'passe ao menos um de next_step, stage, objective.');
  }

  const found = await q<EditableRow & { id: string }>(
    `SELECT id, next_step, stage::text AS stage, objective FROM project WHERE slug = $1 FOR UPDATE`,
    [input.project_slug]
  );
  const before = found.rows[0];
  if (!before) throw notFound('project', input.project_slug);

  const changed = fields.filter((f) => wanted[f] !== before[f]);
  if (changed.length === 0) {
    return { slug: input.project_slug, next_step: before.next_step, stage: before.stage, objective: before.objective, changed };
  }

  const params: unknown[] = [before.id];
  const sets = ['updated_at = now()'];
  for (const f of changed) {
    params.push(wanted[f]);
    sets.push(`${f} = $${params.length}${f === 'stage' ? '::project_stage' : ''}`);
  }
  let res;
  try {
    res = await q<EditableRow>(
      `UPDATE project SET ${sets.join(', ')} WHERE id = $1 RETURNING next_step, stage::text AS stage, objective`,
      params
    );
  } catch (e) {
    throw fromDatabaseError(e) ?? e;
  }
  const after = res.rows[0];
  if (!after) throw notFound('project', input.project_slug);

  await q(
    `INSERT INTO event (account_id, actor_id, verb, subject_kind, subject_id, payload)
     VALUES (current_setting('app.current_account_id')::uuid, $1, 'project.edited', 'project', $2, $3)`,
    [
      ctx.actor.id,
      before.id,
      JSON.stringify({
        changed,
        before: Object.fromEntries(changed.map((f) => [f, before[f]])),
        recorded_by: `${ctx.actor.name}@${ctx.actor.machine ?? '-'}`,
        client: ctx.conversation.client,
        conversation_id: ctx.conversation.conversationId,
      }),
    ]
  );
  return { slug: input.project_slug, ...after, changed };
}

// Projeto novo: antes só por SQL. Agente cria direto, como create_task (D-09,
// humano 2026-10-01). Slug em kebab-case; repetido na conta → DB_REJECTED pela UNIQUE.
export const PROJECT_VISIBILITIES = ['internal', 'private'] as const;
export type ProjectVisibility = (typeof PROJECT_VISIBILITIES)[number];
const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export interface ProjectDraft {
  slug: string;
  name: string;
  one_line: string;
  stage?: ProjectStage | undefined;
  objective?: string | undefined;
  next_step?: string | undefined;
  visibility?: ProjectVisibility | undefined;
}

export interface CreatedProject {
  id: string;
  slug: string;
  name: string;
  one_line: string;
  stage: ProjectStage;
  objective: string | null;
  next_step: string | null;
  visibility: ProjectVisibility;
}

export async function createProject(ctx: ConversationCtx, input: ProjectDraft): Promise<CreatedProject> {
  const { q } = ctx;
  if (!SLUG_RE.test(input.slug)) {
    throw new CoreError('DATA_INVALID', `slug '${input.slug}' fora do formato.`, "use kebab-case minúsculo, ex: 'meu-projeto'.");
  }
  const text: Record<'name' | 'one_line', string> = { name: input.name.trim(), one_line: input.one_line.trim() };
  for (const field of ['name', 'one_line'] as const) {
    if (!text[field]) throw new CoreError('DATA_INVALID', `${field} vazio.`, `mande ${field} com texto.`);
  }
  const optional = (v: string | undefined) => (v?.trim() ? v.trim() : null);

  let res;
  try {
    res = await q<CreatedProject>(
      `INSERT INTO project (account_id, slug, name, one_line, stage, objective, next_step, visibility)
       VALUES (current_setting('app.current_account_id')::uuid, $1, $2, $3, $4::project_stage, $5, $6, $7)
       RETURNING id, slug, name, one_line, stage::text AS stage, objective, next_step, visibility`,
      [input.slug, text.name, text.one_line, input.stage ?? 'nigredo', optional(input.objective), optional(input.next_step), input.visibility ?? 'internal']
    );
  } catch (e) {
    throw fromDatabaseError(e) ?? e;
  }
  const created = res.rows[0];
  if (!created) throw new CoreError('DB_REJECTED', `Projeto '${input.slug}' não foi gravado.`);

  await q(
    `INSERT INTO event (account_id, actor_id, verb, subject_kind, subject_id, payload)
     VALUES (current_setting('app.current_account_id')::uuid, $1, 'project.created', 'project', $2, $3)`,
    [
      ctx.actor.id,
      created.id,
      JSON.stringify({
        slug: created.slug,
        recorded_by: `${ctx.actor.name}@${ctx.actor.machine ?? '-'}`,
        client: ctx.conversation.client,
        conversation_id: ctx.conversation.conversationId,
      }),
    ]
  );
  return created;
}

// Task no projeto errado. Qualquer status, inclusive done/cancelled, para corrigir
// histórico; blocked_by fica como está nos dois sentidos — bloqueio entre projetos é permitido
// (humano 2026-10-01). O trigger log_event grava task.updated; task.moved leva origem, destino e actor.
export interface TaskMove {
  task_id: string;
  to_project_slug: string;
}

export interface MovedTask {
  id: string;
  title: string;
  status: string;
  from_project: string;
  to_project: string;
  moved: boolean;
}

export async function moveTask(ctx: ConversationCtx, input: TaskMove): Promise<MovedTask> {
  const { q } = ctx;
  const found = await q<{ id: string; title: string; status: string; project_id: string; from_slug: string }>(
    `SELECT t.id, t.title, t.status::text AS status, t.project_id, p.slug AS from_slug
     FROM task t JOIN project p ON p.id = t.project_id WHERE t.id = $1 FOR UPDATE OF t`,
    [input.task_id]
  );
  const task = found.rows[0];
  if (!task) throw notFound('task', input.task_id);
  const target = (await q<{ id: string }>(`SELECT id FROM project WHERE slug = $1`, [input.to_project_slug])).rows[0];
  if (!target) throw notFound('project', input.to_project_slug);

  const result = { id: task.id, title: task.title, status: task.status, from_project: task.from_slug, to_project: input.to_project_slug };
  if (target.id === task.project_id) return { ...result, moved: false };

  await q(`UPDATE task SET project_id = $2, updated_at = now() WHERE id = $1`, [task.id, target.id]);
  await q(
    `INSERT INTO event (account_id, actor_id, verb, subject_kind, subject_id, payload)
     VALUES (current_setting('app.current_account_id')::uuid, $1, 'task.moved', 'task', $2, $3)`,
    [
      ctx.actor.id,
      task.id,
      JSON.stringify({
        from: task.from_slug,
        to: input.to_project_slug,
        recorded_by: `${ctx.actor.name}@${ctx.actor.machine ?? '-'}`,
        client: ctx.conversation.client,
        conversation_id: ctx.conversation.conversationId,
      }),
    ]
  );
  return { ...result, moved: true };
}
