// Fila do humano (need_human; fluxo-de-trabalho §2.1): decisões propostas, tasks humanas prontas e
// as perguntas da última conversa de cada projeto. Nada expira: a ordem é vencida, o que mais segura
// e a mais antiga. O brief abre com a contagem e os primeiros itens desta mesma função.
import { toCount, type Q, type TaskQuadrant } from './domain.ts';
import { notFound } from './errors.ts';
import { sessionActivitySql } from './reads.ts';
import { quadrantSql } from './tasks.ts';

export const HUMAN_SUMMARY_HEADING = 'Resumo para o humano';
const SUMMARY_MAX_CHARS = 280;

// Conteúdo de uma seção '## <título>' do markdown, até a próxima '## '; null se não existe ou está vazia.
export function markdownSection(body: string, heading: string): string | null {
  const lines = body.split(/\r?\n/);
  const start = lines.findIndex((l) => l.trim().toLowerCase() === `## ${heading.toLowerCase()}`);
  if (start < 0) return null;
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((l) => /^##\s/.test(l));
  const text = (end < 0 ? rest : rest.slice(0, end)).join('\n').trim();
  return text === '' ? null : text;
}

function clip(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > SUMMARY_MAX_CHARS ? `${flat.slice(0, SUMMARY_MAX_CHARS - 1)}…` : flat;
}

export type HumanItemKind = 'decision' | 'task' | 'question';

export interface HumanItem {
  kind: HumanItemKind;
  id: string;
  title: string;
  project_slug: string | null;
  since: Date;
  age_days: number;
  summary: string | null;
  has_summary: boolean;
  holds: number;
  due?: string | null | undefined;
  overdue?: boolean | undefined;
  quadrant?: TaskQuadrant | null | undefined;
  // Só em task: a história a que pertence (null = avulsa). O painel agrupa a raia por ela.
  story_id?: string | null | undefined;
  story_title?: string | null | undefined;
}

export interface NeedHumanResult {
  total: number;
  shown: number;
  counts: { decisions: number; tasks: number; questions: number };
  items: HumanItem[];
  note: string | null;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const ageDays = (since: Date, now: Date): number => Math.max(0, Math.floor((now.getTime() - since.getTime()) / DAY_MS));

export async function needHuman(q: Q, input: { project_slug?: string | undefined; limit: number }): Promise<NeedHumanResult> {
  let projectId: string | null = null;
  if (input.project_slug) {
    const res = await q<{ id: string }>(`SELECT id FROM project WHERE slug = $1`, [input.project_slug]);
    const row = res.rows[0];
    if (!row) throw notFound('project', input.project_slug);
    projectId = row.id;
  }
  const now = new Date();

  // Projeto dado: as dele + as de ecossistema (como o brief). Sem projeto: todas.
  const decisions = await q<{ id: string; title: string; body: string; project_slug: string | null; created_at: Date; holds: string }>(
    `SELECT d.id, d.title, d.body, p.slug AS project_slug, d.created_at,
            (SELECT count(*) FROM task t
              WHERE t.status NOT IN ('done', 'cancelled') AND COALESCE(t.links->'decisions', '[]'::jsonb) ? d.id::text) AS holds
     FROM decision d LEFT JOIN project p ON p.id = d.project_id
     WHERE d.status = 'proposed' AND ($1::uuid IS NULL OR d.project_id = $1 OR d.project_id IS NULL)`,
    [projectId]
  );
  const tasks = await q<{ id: string; title: string; next_action: string | null; project_slug: string; created_at: Date; blocks_open: number; due: string | null; overdue: boolean; quadrant: TaskQuadrant | null; story_id: string | null; story_title: string | null }>(
    `SELECT t.id, t.title, t.next_action, p.slug AS project_slug, t.created_at, f.blocks_open,
            to_char(f.due, 'YYYY-MM-DD') AS due, f.overdue, ${quadrantSql('f')} AS quadrant,
            t.story_id::text AS story_id, st.title AS story_title
     FROM task_flow f JOIN task t ON t.id = f.id JOIN project p ON p.id = t.project_id
     LEFT JOIN story st ON st.id = t.story_id
     WHERE f.lane = 'human' AND ($1::uuid IS NULL OR f.project_id = $1)`,
    [projectId]
  );
  // A última conversa com checkpoint de cada projeto (a que o brief mostra): cada checkpoint novo substitui.
  const sessions = await q<{ id: string; project_slug: string | null; at: Date; open_questions: string[] }>(
    `SELECT DISTINCT ON (s.project_id) s.id, p.slug AS project_slug, ${sessionActivitySql('s')} AS at, s.open_questions
     FROM session s LEFT JOIN project p ON p.id = s.project_id
     WHERE ${sessionActivitySql('s')} IS NOT NULL AND ($1::uuid IS NULL OR s.project_id = $1)
     ORDER BY s.project_id, ${sessionActivitySql('s')} DESC`,
    [projectId]
  );

  const items: HumanItem[] = [
    ...decisions.rows.map((d): HumanItem => {
      const resumo = markdownSection(d.body, HUMAN_SUMMARY_HEADING);
      const fallback = markdownSection(d.body, 'Contexto') ?? d.body;
      return {
        kind: 'decision',
        id: d.id,
        title: d.title,
        project_slug: d.project_slug,
        since: d.created_at,
        age_days: ageDays(d.created_at, now),
        summary: clip(resumo ?? fallback),
        has_summary: resumo !== null,
        holds: toCount(d.holds),
      };
    }),
    ...tasks.rows.map(
      (t): HumanItem => ({
        kind: 'task',
        id: t.id,
        title: t.title,
        project_slug: t.project_slug,
        since: t.created_at,
        age_days: ageDays(t.created_at, now),
        summary: t.next_action === null ? null : clip(t.next_action),
        has_summary: t.next_action !== null,
        holds: t.blocks_open,
        due: t.due,
        overdue: t.overdue,
        quadrant: t.quadrant,
        story_id: t.story_id,
        story_title: t.story_title,
      })
    ),
    ...sessions.rows.flatMap((s) =>
      s.open_questions.map(
        (question): HumanItem => ({
          kind: 'question',
          id: s.id,
          title: question,
          project_slug: s.project_slug,
          since: s.at,
          age_days: ageDays(s.at, now),
          summary: null,
          has_summary: false,
          holds: 0,
        })
      )
    ),
  ];
  items.sort(
    (a, b) =>
      Number(b.overdue === true) - Number(a.overdue === true) || b.holds - a.holds || a.since.getTime() - b.since.getTime()
  );

  const shown = items.slice(0, input.limit);
  return {
    total: items.length,
    shown: shown.length,
    counts: {
      decisions: decisions.rows.length,
      tasks: tasks.rows.length,
      questions: items.length - decisions.rows.length - tasks.rows.length,
    },
    items: shown,
    note: shown.length < items.length ? `mostrando ${shown.length} de ${items.length}; aumente limit ou filtre por project_slug` : null,
  };
}
