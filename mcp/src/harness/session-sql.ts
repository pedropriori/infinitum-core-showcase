// Fragmentos SQL do estado e da atividade de uma conversa (linha de session). Moram aqui, sem
// importar nada do domínio, para leituras (reads.ts, brief.ts, human.ts) e a reserva de task
// (owner.ts) usarem o mesmo cálculo sem ciclo de import.

// Estado da conversa. ended_at só o close do hook grava; até 2026-10-03 o checkpoint
// também gravava (ended_at = checkpoint_at, mesmo now()), e esse fim não prova nada. Sem hook
// (harness_version NULL) ninguém fecha a conversa: desconhecida, não um fim inventado.
export function sessionStateSql(s: string): string {
  return `CASE WHEN ${s}.harness_version IS NULL THEN 'desconhecida'
               WHEN ${s}.ended_at IS NULL THEN 'aberta'
               WHEN ${s}.ended_at = ${s}.checkpoint_at THEN 'desconhecida'
               ELSE 'encerrada' END`;
}

// Última atividade registrada: checkpoint (ou record_session) e, sem ele, o fechamento pelo hook.
// Conversa aberta pelo hook que ainda não escreveu nada fica de fora das listas até escrever.
export function sessionActivitySql(s: string): string {
  return `COALESCE(${s}.checkpoint_at, ${s}.ended_at)`;
}

// Último sinal de vida (migration 008): checkpoint do agente ou last_seen_at (flush do hook no fim de
// cada turno, início da conversa, claim_task). NULL = nenhum dos dois desde a 008.
export function sessionLastSeenSql(s: string): string {
  return `GREATEST(${s}.checkpoint_at, ${s}.last_seen_at)`;
}
