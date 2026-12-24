// Contagens do rail do painel (fatia 1): uma ida ao banco, o mesmo critério das telas.
// Tarefas ativas = open, claimed, in_progress, blocked (como list_tasks 'active'); conversas = as que
// começaram nas últimas 24 h.
import { toCount, type Q } from './domain.ts';
import { pageOffset } from './pagination.ts';

export interface RailCounts {
  tasks_active: number;
  stories_active: number;
  projects: number;
  conversations_24h: number;
  decisions_proposed: number;
  inbox: number;
}

export async function railCounts(q: Q): Promise<RailCounts> {
  const res = await q<Record<keyof RailCounts, string>>(
    `SELECT (SELECT count(*) FROM task WHERE status IN ('open', 'claimed', 'in_progress', 'blocked')) AS tasks_active,
            (SELECT count(*) FROM story WHERE status = 'active') AS stories_active,
            (SELECT count(*) FROM project) AS projects,
            (SELECT count(*) FROM session WHERE started_at > now() - interval '24 hours') AS conversations_24h,
            (SELECT count(*) FROM decision WHERE status = 'proposed') AS decisions_proposed,
            (SELECT count(*) FROM capture WHERE status = 'inbox') AS inbox`
  );
  const r = res.rows[0];
  return {
    tasks_active: toCount(r?.tasks_active),
    stories_active: toCount(r?.stories_active),
    projects: toCount(r?.projects),
    conversations_24h: toCount(r?.conversations_24h),
    decisions_proposed: toCount(r?.decisions_proposed),
    inbox: toCount(r?.inbox),
  };
}

// Índice da paleta ⌘K do painel: o que dá para abrir pelo nome. Tarefas e histórias ativas, decisões
// propostas e as decididas mais recentes, projetos. Só id, título e projeto: o detalhe vem do painel.
export type CommandEntryKind = 'task' | 'story' | 'decision' | 'project';
export interface CommandEntry {
  kind: CommandEntryKind;
  id: string;
  title: string;
  project_slug: string | null;
  status: string;
}

export async function commandIndex(q: Q, input: { decided_limit: number }): Promise<CommandEntry[]> {
  pageOffset({ limit: input.decided_limit });
  const res = await q<CommandEntry>(
    `SELECT 'task' AS kind, t.id, t.title, p.slug AS project_slug, t.status::text AS status
       FROM task t JOIN project p ON p.id = t.project_id WHERE t.status IN ('open', 'claimed', 'in_progress', 'blocked')
     UNION ALL
     SELECT 'story', s.id, s.title, p.slug, s.status::text FROM story s LEFT JOIN project p ON p.id = s.project_id WHERE s.status IN ('active', 'waiting')
     UNION ALL
     SELECT 'decision', d.id, d.title, p.slug, d.status::text FROM decision d LEFT JOIN project p ON p.id = d.project_id WHERE d.status = 'proposed'
     UNION ALL
     (SELECT 'decision', d.id, d.title, p.slug, d.status::text FROM decision d LEFT JOIN project p ON p.id = d.project_id
       WHERE d.status <> 'proposed' ORDER BY d.decided_at DESC NULLS LAST, d.id LIMIT $1)
     UNION ALL
     SELECT 'project', p.id, p.name, p.slug, p.stage::text FROM project p`,
    [input.decided_limit]
  );
  return res.rows;
}
