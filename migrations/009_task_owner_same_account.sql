-- Migration 009 — a sessão dona de uma task é da mesma conta que a task.
-- Revisão da migration 008, task «Mostrar qual conversa está com a task e passar a
-- reserva sem trava». A 008 já está aplicada e não é reescrita.
--
-- Por quê: a 008 criou `task.claimed_session REFERENCES session(id)`. A FK não olha a conta, e a
-- checagem de FK ignora RLS: como infinitum_core_app, com a conta A, um UPDATE de task A aceita a
-- sessão de uma conta B que o SELECT nem enxerga. O dono some ("sem conversa") e o aviso deixa de sair.
--
-- O que entra:
-- 1. UNIQUE (account_id, id) em session: alvo da FK composta. id já é PK, então nada novo é recusado;
--    custa um índice numa tabela de ~200 linhas.
-- 2. A FK de claimed_session vira composta (account_id, claimed_session) → session(account_id, id).
--    MATCH SIMPLE (padrão): claimed_session NULL não é checado, as reservas "sem conversa" ficam.
--    ON DELETE SET NULL (claimed_session): apagar a sessão limpa só a reserva; a task e o account_id
--    ficam (SET NULL sem lista de colunas tentaria anular account_id, que é NOT NULL).
--    Validada na criação: dados de 2026-10-04 têm 2 tasks com claimed_session e 0 entre contas.
-- 3. Descrição da policy TASK_OWNER_ACTIVE_MINUTES: "ativa" = conversa aberta (não "não encerrada"),
--    como diz a decisão (revisão F5); o MCP passa a calcular assim no mesmo commit.

BEGIN;

ALTER TABLE session ADD CONSTRAINT session_account_id_id_unique UNIQUE (account_id, id);

ALTER TABLE task DROP CONSTRAINT task_claimed_session_fkey;
ALTER TABLE task ADD CONSTRAINT task_claimed_session_fkey
  FOREIGN KEY (account_id, claimed_session) REFERENCES session (account_id, id)
  ON DELETE SET NULL (claimed_session);

UPDATE policy SET description =
  'A conversa dona de uma task conta como ativa se está aberta (o hook abriu e não '
  'fechou) e teve checkpoint ou flush do hook (session.last_seen_at) nestes minutos; desconhecida não '
  'conta. Ativa: update_task, checkpoint e release_task de outra conversa avisam (nunca recusam); '
  'claim_task sem take_over mostra a dona.'
WHERE key = 'TASK_OWNER_ACTIVE_MINUTES' AND project_id IS NULL;

COMMIT;

-- ═══════════════════════════ DESFAZER (manual, só com o humano) ═══════════════════════════
-- BEGIN;
-- ALTER TABLE task DROP CONSTRAINT task_claimed_session_fkey;
-- ALTER TABLE task ADD CONSTRAINT task_claimed_session_fkey
--   FOREIGN KEY (claimed_session) REFERENCES session (id) ON DELETE SET NULL;
-- ALTER TABLE session DROP CONSTRAINT session_account_id_id_unique;
-- UPDATE policy SET description = '<texto da 008>' WHERE key = 'TASK_OWNER_ACTIVE_MINUTES' AND project_id IS NULL;
-- COMMIT;
