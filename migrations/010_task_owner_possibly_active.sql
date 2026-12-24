-- Migration 010 — descrição da policy TASK_OWNER_ACTIVE_MINUTES com "pode estar ativa".
-- Decisão «Reserva sem trava também avisa quando a dona tem estado desconhecido e sinal recente»
-- (2026-10-04), que refina o item 2 da 008. Task «Mostrar
-- qual conversa está com a task e passar a reserva sem trava». Só dado: nenhuma estrutura
-- muda.
--
-- Por quê: a 009 gravou "desconhecida não conta", que era a regra do MCP no commit 4e9df5f. Com a
-- regra nova, o MCP avisa também quando a dona tem estado desconhecido e sinal dentro da janela.

BEGIN;

UPDATE policy SET description =
  'A conversa dona de uma task conta como ativa se está aberta (o hook '
  'abriu e não fechou) e teve checkpoint ou flush do hook (session.last_seen_at) nestes minutos; com '
  'estado desconhecido e sinal nestes minutos, pode estar ativa. Nos dois casos, update_task, checkpoint, '
  'release_task e take_over de outra conversa avisam (nunca recusam), com texto próprio para cada um; '
  'claim_task sem take_over mostra a dona.'
WHERE key = 'TASK_OWNER_ACTIVE_MINUTES' AND project_id IS NULL;

COMMIT;

-- ═══════════════════════════ DESFAZER (manual, só com o humano) ═══════════════════════════
-- Regravar a descrição da 009 (migrations/009_task_owner_same_account.sql, seção 3).
