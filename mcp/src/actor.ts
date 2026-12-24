// Identidade do servidor MCP.
//
// O MCP não pergunta "quem é você" a cada chamada — cada cliente (Claude Code,
// Codex, Gemini) declara quem ele é na própria configuração (env vars), e o
// servidor resolve isso UMA VEZ ao iniciar, olhando para a tabela `actor` que
// já existe (seed da migration 003). Toda escrita (task.created_by,
// capture.captured_by, session.actor_id, decision.proposed_by) usa esse id
// resolvido — o modelo do outro lado nunca precisa passar "quem sou eu" como
// parâmetro de nenhuma tool.
//
// Config esperada por cliente (em cada mcp.json / equivalente):
//   INFINITUM_ACTOR_NAME=claude-code   INFINITUM_ACTOR_MACHINE=windows
//   INFINITUM_ACTOR_NAME=claude-code   INFINITUM_ACTOR_MACHINE=mac
//   INFINITUM_ACTOR_NAME=codex         (sem machine — ainda não observado por máquina)
//   INFINITUM_ACTOR_NAME=gemini        (idem)
import { query } from './db.ts';
import type { Actor } from './harness/domain.ts';
import { CoreError } from './harness/errors.ts';

let cachedActor: Actor | null = null;

export async function resolveActor(): Promise<Actor> {
  if (cachedActor) return cachedActor;

  const name = process.env.INFINITUM_ACTOR_NAME;
  if (!name) {
    throw new CoreError(
      'CONFIG_MISSING',
      'INFINITUM_ACTOR_NAME não definida. Cada cliente MCP (Claude Code, Codex, Gemini) ' +
        'precisa declarar quem é na própria config — ver mcp/README.md.'
    );
  }
  const machine = process.env.INFINITUM_ACTOR_MACHINE ?? null;

  const res = await query<Actor>(`SELECT id, kind, name, machine FROM actor WHERE name = $1 AND machine IS NOT DISTINCT FROM $2`, [
    name,
    machine,
  ]);
  const actor = res.rows[0];
  if (!actor) {
    throw new CoreError(
      'CONFIG_MISSING',
      `Nenhum actor encontrado para name='${name}' machine='${machine ?? 'null'}'. ` +
        `Actors existentes são seedados manualmente (project.stage/actor são escrita humana).`,
      'confirme com o humano antes de criar um novo actor.'
    );
  }

  cachedActor = actor;
  return cachedActor;
}
