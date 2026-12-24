-- Migration 008 — reserva de task visível por conversa e release para open.
-- Decisão «Reserva de task visível sem trava, com release de claimed, in_progress e blocked para open»
-- (2026-10-03). Tasks «Mostrar qual conversa está com a task e passar a reserva sem
-- trava» e «Permitir desfazer claim acidental de task no Core».
--
--
-- Por quê: o claim é por actor, e chats paralelos na mesma máquina são o mesmo actor; não há como
-- saber que conversa está com a task nem desfazer um claim (a 006 só deixa claimed ir a in_progress
-- ou cancelled).
--
-- O que entra:
-- 1. task.claimed_session: a sessão (linha da conversa) dona da reserva. NULL = "sem conversa" (tasks
--    antigas, claim pelo painel ou SQL). Nada é reescrito: as reservas atuais ficam sem conversa.
-- 2. session.last_seen_at: último sinal de vida da conversa. Quem grava é o flush do hook no fim de
--    cada turno (no UPDATE que ele já faz) e o claim_task do MCP. "Ativa" = não encerrada e
--    GREATEST(checkpoint_at, last_seen_at) dentro de TASK_OWNER_ACTIVE_MINUTES; quem calcula é o MCP.
-- 3. Release: claimed, in_progress e blocked passam a aceitar open. Sem trava: qualquer escritor pode
--    (o MCP avisa se a dona está ativa e grava task.released com motivo e conversa).
-- 4. Voltar para open limpa claimed_by, claimed_at e claimed_session no próprio banco (trigger), para
--    todo escritor (MCP, painel, SQL); a CHECK garante que task aberta nunca tem dono. next_action, body
--    e outcome ficam. Ir a done/cancelled não limpa: o dono fica como histórico de quem estava com ela.
-- 5. Policy TASK_OWNER_ACTIVE_MINUTES = 30.
--
-- Não entra: fencing (E7); lease com expiração (fica para o worker da F3); painel mostrar o
-- dono. O evento task.released/task.handoff é do MCP (o banco não sabe actor nem motivo);
-- o task.updated do log_event continua registrando a linha inteira em toda mudança.

BEGIN;

-- ═══════════════════════════ 1. dono por sessão ═══════════════════════════
-- ON DELETE SET NULL: sessão não é apagada na rotina; se for, a reserva vira "sem conversa" em vez de
-- impedir o DELETE. Sem índice: a leitura é task → session (pkey); a tabela task tem ~200 linhas.
ALTER TABLE task ADD COLUMN claimed_session uuid REFERENCES session(id) ON DELETE SET NULL;

-- ═══════════════════════════ 2. sinal de vida da conversa ═══════════════════════════
ALTER TABLE session ADD COLUMN last_seen_at timestamptz;   -- NULL = nenhum flush/claim desde a 008

-- ═══════════════════════════ 3. arestas de release ═══════════════════════════
-- Mesmo grafo da 006 mais "→ open" a partir dos três status em andamento.
CREATE OR REPLACE FUNCTION task_status_next(from_status task_status) RETURNS task_status[]
LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE from_status
    WHEN 'open'        THEN ARRAY['claimed', 'cancelled']::task_status[]
    WHEN 'claimed'     THEN ARRAY['in_progress', 'cancelled', 'open']::task_status[]
    WHEN 'in_progress' THEN ARRAY['blocked', 'done', 'cancelled', 'open']::task_status[]
    WHEN 'blocked'     THEN ARRAY['in_progress', 'cancelled', 'open']::task_status[]
    ELSE ARRAY[]::task_status[]
  END
$$;

-- Só o HINT muda em relação à 006.
CREATE OR REPLACE FUNCTION enforce_task_status_transition() RETURNS trigger AS $$
DECLARE
  allowed task_status[] := task_status_next(OLD.status);
BEGIN
  IF NOT (NEW.status = ANY (allowed)) THEN
    RAISE EXCEPTION 'Transição de task ''%'' → ''%'' não é permitida (FOUNDATION-SPEC §4). De ''%'' só pode ir para: %.',
      OLD.status, NEW.status, OLD.status, COALESCE(NULLIF(array_to_string(allowed, ', '), ''), '(nenhuma: é status final)')
      USING ERRCODE = 'check_violation',
            CONSTRAINT = 'task_status_transition',
            HINT = 'open → claimed é claim_task; voltar para open é release_task; done e cancelled são finais.';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- ═══════════════════════════ 4. open sem dono ═══════════════════════════
-- BEFORE: roda antes de gravar, então o log_event (AFTER) já vê a linha limpa. Dispara só na volta a
-- open; a transição em si continua sendo validada pelo trg_task_status_transition.
CREATE OR REPLACE FUNCTION clear_task_owner_on_release() RETURNS trigger AS $$
BEGIN
  NEW.claimed_by := NULL;
  NEW.claimed_at := NULL;
  NEW.claimed_session := NULL;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_task_release_clears_owner
  BEFORE UPDATE OF status ON task
  FOR EACH ROW
  WHEN (NEW.status = 'open' AND OLD.status IS DISTINCT FROM 'open')
  EXECUTE FUNCTION clear_task_owner_on_release();

-- Vale para INSERT e para UPDATE que não muda status (ex.: gravar claimed_by numa task aberta).
-- Dados de 2026-10-03: 94 tasks open, nenhuma com claimed_by/claimed_at — a CHECK entra sem backfill.
ALTER TABLE task ADD CONSTRAINT task_open_has_no_owner
  CHECK (status <> 'open' OR (claimed_by IS NULL AND claimed_at IS NULL AND claimed_session IS NULL));

-- ═══════════════════════════ 5. policy ═══════════════════════════
INSERT INTO policy (account_id, key, value, description)
SELECT a.id, 'TASK_OWNER_ACTIVE_MINUTES', '30'::jsonb,
       'A conversa dona de uma task conta como ativa se não está encerrada e teve checkpoint '
       'ou flush do hook (session.last_seen_at) nestes minutos. Ativa: update_task, checkpoint e release_task '
       'de outra conversa avisam (nunca recusam); claim_task sem take_over mostra a dona.'
FROM account a;

COMMIT;

-- ═══════════════════════════ DESFAZER (manual, só com o humano) ═══════════════════════════
-- Ordem: primeiro voltar MCP e hook para o commit anterior à 008 (o código novo lê e grava
-- claimed_session e last_seen_at; o hook roda do repo a cada evento). Tasks que voltaram a open pela
-- 008 continuam open; a história de dono fica nos task.updated/task.released do event.
-- BEGIN;
-- DELETE FROM policy WHERE key = 'TASK_OWNER_ACTIVE_MINUTES' AND project_id IS NULL;
-- ALTER TABLE task DROP CONSTRAINT task_open_has_no_owner;
-- DROP TRIGGER trg_task_release_clears_owner ON task;
-- DROP FUNCTION clear_task_owner_on_release();
-- CREATE OR REPLACE FUNCTION task_status_next(from_status task_status) RETURNS task_status[]
-- LANGUAGE sql IMMUTABLE AS $$
--   SELECT CASE from_status
--     WHEN 'open'        THEN ARRAY['claimed', 'cancelled']::task_status[]
--     WHEN 'claimed'     THEN ARRAY['in_progress', 'cancelled']::task_status[]
--     WHEN 'in_progress' THEN ARRAY['blocked', 'done', 'cancelled']::task_status[]
--     WHEN 'blocked'     THEN ARRAY['in_progress', 'cancelled']::task_status[]
--     ELSE ARRAY[]::task_status[]
--   END
-- $$;
-- -- enforce_task_status_transition: o corpo da 006 (só o HINT difere; pode ficar o da 008).
-- ALTER TABLE session DROP COLUMN last_seen_at;
-- ALTER TABLE task DROP COLUMN claimed_session;
-- COMMIT;
