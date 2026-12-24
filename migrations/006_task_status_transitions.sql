-- Migration 006 — transições de status de task no banco (FOUNDATION-SPEC §4; 2026-09-24).
--
--
-- Por quê: o grafo de transições existia em duas cópias — mcp/src/harness/tasks.ts e
-- app/actions.ts do painel — e qualquer outro escritor (script, SQL à mão, o hook da F1.3)
-- podia pular etapa (open → done) ou reabrir task fechada. Aqui ele vale para todo escritor.
-- O grafo é o mesmo das duas cópias, então nenhum caminho que funciona hoje deixa de funcionar.
--
-- Fica fora de propósito: "done exige outcome com evidência" (G7 DoD). É regra para agente, aplicada
-- pelo MCP; o humano fecha task pelo painel sem outcome e isso continua valendo.
-- INSERT não passa por aqui: task nasce com o status que o INSERT disser (hoje sempre 'open').
-- done e cancelled são finais; reabrir exige uma migration que acrescente a aresta.

BEGIN;

-- Para onde cada status pode ir. claim_task (MCP e painel) cobre open → claimed.
CREATE OR REPLACE FUNCTION task_status_next(from_status task_status) RETURNS task_status[]
LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE from_status
    WHEN 'open'        THEN ARRAY['claimed', 'cancelled']::task_status[]
    WHEN 'claimed'     THEN ARRAY['in_progress', 'cancelled']::task_status[]
    WHEN 'in_progress' THEN ARRAY['blocked', 'done', 'cancelled']::task_status[]
    WHEN 'blocked'     THEN ARRAY['in_progress', 'cancelled']::task_status[]
    ELSE ARRAY[]::task_status[]
  END
$$;

-- A recusa sai com CONSTRAINT = 'task_status_transition': o MCP traduz para INVALID_TRANSITION.
CREATE OR REPLACE FUNCTION enforce_task_status_transition() RETURNS trigger AS $$
DECLARE
  allowed task_status[] := task_status_next(OLD.status);
BEGIN
  IF NOT (NEW.status = ANY (allowed)) THEN
    RAISE EXCEPTION 'Transição de task ''%'' → ''%'' não é permitida (FOUNDATION-SPEC §4). De ''%'' só pode ir para: %.',
      OLD.status, NEW.status, OLD.status, COALESCE(NULLIF(array_to_string(allowed, ', '), ''), '(nenhuma: é status final)')
      USING ERRCODE = 'check_violation',
            CONSTRAINT = 'task_status_transition',
            HINT = 'open → claimed é claim_task; done e cancelled são finais.';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_task_status_transition
  BEFORE UPDATE OF status ON task
  FOR EACH ROW
  WHEN (OLD.status IS DISTINCT FROM NEW.status)
  EXECUTE FUNCTION enforce_task_status_transition();

COMMIT;
