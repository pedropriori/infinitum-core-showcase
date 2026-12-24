// «Desde a sua última visita» do painel.
// A visita é um event 'atlas.visited' do humano, gravado quando ele marca a faixa como vista — não a
// cada carregamento, para a faixa continuar de pé até ele dizer que viu. Vale em qualquer máquina
// porque mora no Core (2026-10-19). Sem visita gravada não há "desde": quem chama mostra isso.
import { toCount, type Ctx, type Q } from './domain.ts';
import { pageOffset } from './pagination.ts';

export const VISIT_VERB = 'atlas.visited';

export async function recordVisit(ctx: Ctx): Promise<{ visited_at: Date }> {
  const res = await ctx.q<{ occurred_at: Date }>(
    `INSERT INTO event (account_id, actor_id, verb, subject_kind, subject_id, payload)
     VALUES (current_account(), $1, $2, 'actor', $1, '{}') RETURNING occurred_at`,
    [ctx.actor.id, VISIT_VERB]
  );
  const row = res.rows[0];
  if (!row) throw new Error('INSERT sem RETURNING — RLS/account errado');
  return { visited_at: row.occurred_at };
}

export async function lastVisit(q: Q, actorId: string): Promise<Date | null> {
  const res = await q<{ at: Date | null }>(
    `SELECT max(occurred_at) AS at FROM event WHERE verb = $1 AND actor_id = $2`, [VISIT_VERB, actorId]
  );
  return res.rows[0]?.at ?? null;
}

export const CHANGE_KINDS = ['tasks_created', 'tasks_done', 'stories_created', 'decisions', 'captures', 'handoffs', 'conversations', 'gates'] as const;
export type ChangeKind = (typeof CHANGE_KINDS)[number];

export interface ChangeItem {
  id: string;
  title: string;
  project_slug: string | null;
  at: Date;
}

export interface ChangeGroup {
  kind: ChangeKind;
  total: number;
  items: ChangeItem[];
}

export interface ChangesSince {
  since: Date;
  total: number;
  groups: ChangeGroup[];
}

// Uma consulta só (o painel paga cada ida ao banco): cada tipo lê colunas que já existem, e o event só
// entra onde não há coluna (passagem de conversa e gate). Total e os `limit` mais recentes por tipo.
const SOURCES: Record<ChangeKind, string> = {
  tasks_created: `SELECT t.id, t.title, p.slug AS project_slug, t.created_at AS at
                  FROM task t LEFT JOIN project p ON p.id = t.project_id WHERE t.created_at > $1`,
  tasks_done: `SELECT t.id, t.title, p.slug AS project_slug, t.done_at AS at
               FROM task t LEFT JOIN project p ON p.id = t.project_id WHERE t.status = 'done' AND t.done_at > $1`,
  stories_created: `SELECT s.id, s.title, p.slug AS project_slug, s.created_at AS at
                    FROM story s LEFT JOIN project p ON p.id = s.project_id WHERE s.created_at > $1`,
  decisions: `SELECT d.id, d.title, p.slug AS project_slug, greatest(d.created_at, d.decided_at) AS at
              FROM decision d LEFT JOIN project p ON p.id = d.project_id WHERE d.created_at > $1 OR d.decided_at > $1`,
  captures: `SELECT c.id, coalesce(left(c.text, 120), c.url, c.kind::text) AS title, NULL::text AS project_slug, c.captured_at AS at
             FROM capture c WHERE c.captured_at > $1`,
  handoffs: `SELECT t.id, t.title, p.slug AS project_slug, e.occurred_at AS at
             FROM event e JOIN task t ON t.id = e.subject_id LEFT JOIN project p ON p.id = t.project_id
             WHERE e.verb = 'task.handoff' AND e.occurred_at > $1`,
  conversations: `SELECT s.id, coalesce(a.name || '@' || a.machine, a.name) AS title, p.slug AS project_slug, s.started_at AS at
                  FROM session s JOIN actor a ON a.id = s.actor_id LEFT JOIN project p ON p.id = s.project_id
                  WHERE s.started_at > $1`,
  gates: `SELECT e.subject_id AS id, coalesce(e.payload->>'gate', 'gate') || ' · ' || coalesce(e.payload->>'verdict', '') AS title,
                 NULL::text AS project_slug, e.occurred_at AS at
          FROM event e WHERE e.verb = 'gate.fired' AND e.occurred_at > $1`,
};

const CHANGES_SQL = `
  SELECT kind, id, title, project_slug, at, total FROM (
    SELECT u.*, count(*) OVER (PARTITION BY kind) AS total,
           row_number() OVER (PARTITION BY kind ORDER BY at DESC, id) AS rn
    FROM (${CHANGE_KINDS.map((k) => `SELECT '${k}'::text AS kind, x.* FROM (${SOURCES[k]}) x`).join(' UNION ALL ')}) u
  ) r WHERE rn <= $2`;

export async function changesSince(q: Q, since: Date, limit: number): Promise<ChangesSince> {
  pageOffset({ limit });
  const res = await q<ChangeItem & { kind: ChangeKind; total: string }>(CHANGES_SQL, [since, limit]);
  const groups: ChangeGroup[] = CHANGE_KINDS.map((kind) => {
    const rows = res.rows.filter((r) => r.kind === kind);
    return { kind, total: toCount(rows[0]?.total), items: rows.map(({ id, title, project_slug, at }) => ({ id, title, project_slug, at })) };
  });
  return { since, total: groups.reduce((t, g) => t + g.total, 0), groups };
}
