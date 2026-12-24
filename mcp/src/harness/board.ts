// Quadro de tasks do painel (F2 §b1): as tasks ativas de todos os projetos, por raia,
// com filtros por projeto, história, kind, dono e prioridade. O list_tasks continua por projeto; este
// cruza projetos e traz a história e as opções de filtro (com contagem) para a tela montar os chips.
import { TASK_ASSIGNEES, toCount, type Q, type TaskAssignee, type TaskKind, type TaskLane, type TaskQuadrant, type TaskStatus } from './domain.ts';
import { notFound } from './errors.ts';
import { ownerActiveMinutes, ownerColumnsSql, taskOwner, type OwnerRow } from './owner.ts';
import { quadrantSql } from './tasks.ts';
import { pageOffset, type PageInput } from './pagination.ts';

// Ordem das raias no quadro: o que dá para pegar, o que está com alguém, o que é do humano, o que
// espera dependência, o que fica para depois (a mesma do brief).
export const BOARD_LANES = ['ready', 'doing', 'human', 'waiting', 'later'] as const satisfies readonly TaskLane[];
// 'none' = task sem kind (as antigas e as de drift); avulsa = sem história.
export const BOARD_NO_KIND = 'none';
export const BOARD_NO_STORY = 'avulsa';

export interface BoardFilters {
  project_slug?: string | undefined;
  // id da história ou BOARD_NO_STORY
  story?: string | undefined;
  kind?: TaskKind | typeof BOARD_NO_KIND | undefined;
  assignee?: TaskAssignee | undefined;
  priority?: 1 | 2 | 3 | undefined;
}

export interface BoardItem {
  id: string;
  title: string;
  status: TaskStatus;
  lane: TaskLane;
  priority: number;
  kind: TaskKind | null;
  assignee: TaskAssignee;
  next_action: string | null;
  project_slug: string;
  story_id: string | null;
  story_title: string | null;
  due: string | null;
  overdue: boolean;
  // tasks abertas que esperam por esta
  holds: number;
  quadrant: TaskQuadrant | null;
  // "<cliente>:<conv> · estado · ativa|parada há N"; null = ninguém
  owner: string | null;
}

export interface BoardOption<V extends string | number> {
  value: V;
  label: string;
  n: number;
}

export interface TaskBoard {
  total: number;
  shown: number;
  lanes: Record<TaskLane, number>;
  items: BoardItem[];
  // Opções de cada filtro sobre todas as tasks ativas (sem os filtros), para os chips não sumirem
  // ao filtrar; a contagem é do conjunto inteiro.
  options: {
    projects: BoardOption<string>[];
    stories: BoardOption<string>[];
    kinds: BoardOption<string>[];
    assignees: BoardOption<TaskAssignee>[];
    priorities: BoardOption<number>[];
  };
  note: string | null;
}

const ASSIGNEE_LABEL: Record<TaskAssignee, string> = { human: 'humano', agent: 'agente' };

type Row = Omit<BoardItem, 'owner' | 'holds'> & OwnerRow & { holds: number };

export async function taskBoard(q: Q, filters: BoardFilters & PageInput): Promise<TaskBoard> {
  const offset = pageOffset(filters);
  let projectId: string | null = null;
  if (filters.project_slug) {
    const res = await q<{ id: string }>(`SELECT id FROM project WHERE slug = $1`, [filters.project_slug]);
    const row = res.rows[0];
    if (!row) throw notFound('project', filters.project_slug);
    projectId = row.id;
  }
  const story = filters.story && filters.story !== BOARD_NO_STORY ? filters.story : null;
  if (story) {
    const res = await q<{ id: string }>(`SELECT id FROM story WHERE id::text = $1`, [story]);
    if (!res.rows[0]) throw notFound('story', story);
  }
  // Janela de "ativa" do dono: a do ecossistema, porque o quadro cruza projetos.
  const activeMinutes = await ownerActiveMinutes(q, null);

  const where = `WHERE ($1::uuid IS NULL OR t.project_id = $1)
       AND ($2::text IS NULL OR ($2 = '${BOARD_NO_STORY}' AND t.story_id IS NULL) OR t.story_id::text = $2)
       AND ($3::text IS NULL OR ($3 = '${BOARD_NO_KIND}' AND t.kind IS NULL) OR t.kind::text = $3)
       AND ($4::text IS NULL OR t.assignee::text = $4)
       AND ($5::int IS NULL OR t.priority = $5)`;
  const params = [projectId, filters.story ?? null, filters.kind ?? null, filters.assignee ?? null, filters.priority ?? null];
  const counts = await q<{ lane: TaskLane; n: string }>(
    `SELECT f.lane, count(*) AS n FROM task_flow f JOIN task t ON t.id = f.id ${where} GROUP BY f.lane`, params
  );
  const lanes: Record<TaskLane, number> = { ready: 0, doing: 0, human: 0, waiting: 0, later: 0 };
  for (const r of counts.rows) lanes[r.lane] = toCount(r.n);
  const total = Object.values(lanes).reduce((sum, n) => sum + n, 0);

  const res = await q<Row>(
    `SELECT t.id, t.title, t.status, f.lane, t.priority, t.kind, t.assignee, t.next_action,
            p.slug AS project_slug, t.story_id, st.title AS story_title,
            to_char(f.due, 'YYYY-MM-DD') AS due, f.overdue, f.blocks_open AS holds, ${quadrantSql('f')} AS quadrant,
            ${ownerColumnsSql('s', 'a')}
     FROM task_flow f JOIN task t ON t.id = f.id JOIN project p ON p.id = t.project_id
       LEFT JOIN story st ON st.id = t.story_id
       LEFT JOIN actor a ON a.id = t.claimed_by LEFT JOIN session s ON s.id = t.claimed_session
     ${where}
     ORDER BY f.overdue DESC, t.priority ASC, f.blocks_open DESC, f.due ASC NULLS LAST, t.created_at ASC, t.id
     LIMIT $6 OFFSET $7`,
    [...params, filters.limit, offset]
  );

  const items = res.rows
    .map(({ owner_session, owner_client, owner_conversation, owner_state, owner_idle_minutes, claimed_name, claimed_machine, ...t }) => ({
      ...t,
      holds: toCount(t.holds),
      owner: taskOwner({ owner_session, owner_client, owner_conversation, owner_state, owner_idle_minutes, claimed_name, claimed_machine }, activeMinutes)?.label ?? null,
    }));

  return {
    total,
    shown: items.length,
    lanes,
    items,
    options: await boardOptions(q),
    note: items.length < total ? `mostrando ${items.length} de ${total}; offset ${offset}` : null,
  };
}

async function boardOptions(q: Q): Promise<TaskBoard['options']> {
  const res = await q<{ facet: 'project' | 'story' | 'kind' | 'assignee' | 'priority'; value: string; label: string; n: string }>(
    `WITH a AS (
       SELECT t.*, p.slug, st.title AS story_title FROM task_flow f JOIN task t ON t.id = f.id
         JOIN project p ON p.id = t.project_id LEFT JOIN story st ON st.id = t.story_id)
     SELECT 'project' AS facet, slug AS value, slug AS label, count(*) AS n FROM a GROUP BY slug
     UNION ALL SELECT 'story', COALESCE(story_id::text, '${BOARD_NO_STORY}'), COALESCE(min(story_title), 'Avulsas'), count(*) FROM a GROUP BY story_id
     UNION ALL SELECT 'kind', COALESCE(kind::text, '${BOARD_NO_KIND}'), COALESCE(kind::text, 'sem kind'), count(*) FROM a GROUP BY kind
     UNION ALL SELECT 'assignee', assignee::text, assignee::text, count(*) FROM a GROUP BY assignee
     UNION ALL SELECT 'priority', priority::text, 'p' || priority, count(*) FROM a GROUP BY priority`
  );
  const pick = (facet: string) =>
    res.rows
      .filter((r) => r.facet === facet)
      .map((r) => ({ value: r.value, label: r.label, n: toCount(r.n) }))
      .sort((x, y) => y.n - x.n || x.label.localeCompare(y.label));
  return {
    projects: pick('project'),
    // avulsas por último: não é uma história
    stories: pick('story').sort((x, y) => Number(x.value === BOARD_NO_STORY) - Number(y.value === BOARD_NO_STORY)),
    kinds: pick('kind'),
    assignees: TASK_ASSIGNEES.flatMap((value) => pick('assignee').filter((o) => o.value === value).map((o) => ({ ...o, value, label: ASSIGNEE_LABEL[value] }))),
    priorities: pick('priority')
      .map((o) => ({ ...o, value: Number(o.value) }))
      .sort((x, y) => x.value - y.value),
  };
}
