-- Migration 007 — fluxo de tasks: dependências, available_at e liberação.
-- Task «Criar a migration 007 do fluxo de tasks».
--
-- Por quê: brief.ts ordena por status e prioridade e ignora blocked_by; dependência concluída não
-- liberava ninguém (5 tasks abertas presas a tasks já done em 03/10) e gatilho por data era texto livre.
--
-- O que entra:
-- 1. task_dependency (task_id depende de depends_on), muitos-para-muitos, sem ciclo. É a fonte da
--    verdade da ordem; task.blocked_by fica como entrada de compatibilidade (create_task, checkpoint,
--    painel): gravar blocked_by cria a dependência. Nunca apaga dependência — remover é explícito.
-- 2. task.available_at (date): "pode começar em". Comparado com current_date do banco (GMT):
--    no Brasil, vira o dia às 21h da véspera. Aceito no v0; conta com fuso fica para quando houver.
-- 3. Liberação: quando uma task vai a done/cancelled, o blocked_by que aponta para ela é limpo nas
--    dependentes abertas, e cada dependente que ficou sem dependência pendente ganha event task.unblocked.
-- 4. task_flow: leitura de prontidão em uma view (security_invoker: RLS de quem consulta), usada
--    pelo brief, pelo need_human e, depois, pelo painel. lane:
--      doing   — claimed, in_progress ou blocked (alguém está com ela)
--      waiting — aberta com dependência pendente                        (Esperando)
--      later   — available_at futura, next_action começa com "Gatilho", ou p3 sem due (Mais tarde)
--      human   — aberta, pronta e assignee human                         (need_human)
--      ready   — aberta, pronta e assignee agent                         (Prontas)
--    human vem antes da regra "p3 sem due": pendência humana não some por ser p3.
--    Prazo (due) nunca esconde task: overdue = due < hoje é coluna de alerta, e task vencida não vai
--    para later (nem por available_at nem por gatilho) — volta a ready/human (2026-10-03).
-- 5. Dados: os blocked_by atuais viram task_dependency; os que apontam para task fechada são limpos
--    nas tasks abertas, com task.unblocked (payload.reason = 'migration 007').

BEGIN;

-- ═══════════════════════════ 1. task_dependency ═══════════════════════════
CREATE TABLE task_dependency (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),   -- log_event() usa NEW.id
  account_id  uuid NOT NULL REFERENCES account(id),
  task_id     uuid NOT NULL REFERENCES task(id) ON DELETE CASCADE,
  depends_on  uuid NOT NULL REFERENCES task(id) ON DELETE CASCADE,
  created_by  uuid REFERENCES actor(id),
  created_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT task_dependency_unique UNIQUE (task_id, depends_on),
  CONSTRAINT task_dependency_not_self CHECK (task_id <> depends_on)
);
CREATE INDEX idx_task_dependency_depends_on ON task_dependency (depends_on);

-- Sem ciclo: depends_on não pode depender (direta ou indiretamente) de task_id.
-- A recusa sai com CONSTRAINT = 'task_dependency_cycle' (o MCP traduz como DB_REJECTED).
CREATE OR REPLACE FUNCTION enforce_task_dependency_acyclic() RETURNS trigger AS $$
BEGIN
  IF EXISTS (
    WITH RECURSIVE up(id) AS (
      SELECT NEW.depends_on
      UNION
      SELECT d.depends_on FROM task_dependency d JOIN up ON d.task_id = up.id
    )
    SELECT 1 FROM up WHERE id = NEW.task_id
  ) THEN
    RAISE EXCEPTION 'Dependência % → % fecharia um ciclo.', NEW.task_id, NEW.depends_on
      USING ERRCODE = 'check_violation',
            CONSTRAINT = 'task_dependency_cycle',
            HINT = 'A task de que esta depende já depende dela (direta ou indiretamente).';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_task_dependency_acyclic
  BEFORE INSERT OR UPDATE OF task_id, depends_on ON task_dependency
  FOR EACH ROW EXECUTE FUNCTION enforce_task_dependency_acyclic();

ALTER TABLE task_dependency ENABLE ROW LEVEL SECURITY;
ALTER TABLE task_dependency FORCE ROW LEVEL SECURITY;
CREATE POLICY account_isolation ON task_dependency USING (account_id = current_account());
GRANT SELECT, INSERT, UPDATE, DELETE ON task_dependency TO infinitum_core_app;

-- ═══════════════════════════ 2. available_at ═══════════════════════════
ALTER TABLE task ADD COLUMN available_at date;   -- pode começar em; NULL = já

-- ═══════════════════════════ 5. Dados (antes dos triggers, para não gerar evento de backfill) ═══
INSERT INTO task_dependency (account_id, task_id, depends_on, created_by, created_at)
SELECT t.account_id, t.id, t.blocked_by, t.created_by, t.created_at
FROM task t
WHERE t.blocked_by IS NOT NULL
ON CONFLICT (task_id, depends_on) DO NOTHING;

-- ═══════════════════════════ 3. Liberação ═══════════════════════════
-- Emite task.unblocked para a dependente se ela está aberta e não tem mais dependência pendente.
CREATE OR REPLACE FUNCTION task_emit_unblocked(p_task uuid, p_actor uuid, p_payload jsonb) RETURNS void AS $$
  INSERT INTO event (account_id, actor_id, verb, subject_kind, subject_id, payload)
  SELECT t.account_id, p_actor, 'task.unblocked', 'task', t.id, p_payload
  FROM task t
  WHERE t.id = p_task
    AND t.status NOT IN ('done', 'cancelled')
    AND NOT EXISTS (
      SELECT 1 FROM task_dependency d JOIN task b ON b.id = d.depends_on
      WHERE d.task_id = t.id AND b.status NOT IN ('done', 'cancelled')
    );
$$ LANGUAGE sql;

-- Task fechou: limpa o blocked_by legado das dependentes abertas e libera as que ficaram sem pendência.
-- actor do evento = quem estava com a task fechada (claimed_by); o banco não sabe quem fez o UPDATE.
CREATE OR REPLACE FUNCTION release_dependents() RETURNS trigger AS $$
DECLARE
  dep uuid;
BEGIN
  UPDATE task SET blocked_by = NULL
  WHERE blocked_by = NEW.id AND status NOT IN ('done', 'cancelled');
  FOR dep IN SELECT d.task_id FROM task_dependency d WHERE d.depends_on = NEW.id LOOP
    PERFORM task_emit_unblocked(dep, NEW.claimed_by,
      jsonb_build_object('released_by', NEW.id, 'released_by_status', NEW.status));
  END LOOP;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_task_release_dependents
  AFTER UPDATE OF status ON task
  FOR EACH ROW
  WHEN (NEW.status IN ('done', 'cancelled') AND OLD.status NOT IN ('done', 'cancelled'))
  EXECUTE FUNCTION release_dependents();

-- Dependência removida à mão (update_task, task «Atualizar tasks no checkpoint»): pode liberar.
CREATE OR REPLACE FUNCTION release_on_dependency_removed() RETURNS trigger AS $$
BEGIN
  PERFORM task_emit_unblocked(OLD.task_id, NULL,
    jsonb_build_object('removed_dependency_on', OLD.depends_on));
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_task_dependency_removed
  AFTER DELETE ON task_dependency
  FOR EACH ROW EXECUTE FUNCTION release_on_dependency_removed();

-- blocked_by (compatibilidade) → task_dependency. Só acrescenta; limpar blocked_by não apaga a dependência.
CREATE OR REPLACE FUNCTION sync_blocked_by_dependency() RETURNS trigger AS $$
BEGIN
  INSERT INTO task_dependency (account_id, task_id, depends_on, created_by)
  VALUES (NEW.account_id, NEW.id, NEW.blocked_by, NEW.created_by)
  ON CONFLICT (task_id, depends_on) DO NOTHING;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_task_blocked_by_sync
  AFTER INSERT OR UPDATE OF blocked_by ON task
  FOR EACH ROW
  WHEN (NEW.blocked_by IS NOT NULL)
  EXECUTE FUNCTION sync_blocked_by_dependency();

-- log_event() da 004 + task_dependency (actor = created_by). Resto idêntico.
CREATE OR REPLACE FUNCTION log_event() RETURNS trigger AS $$
DECLARE
  v_verb text;
  v_account uuid;
  v_actor uuid;
  v_actor_col text;
BEGIN
  v_verb := lower(TG_TABLE_NAME) || '.' ||
    CASE TG_OP WHEN 'INSERT' THEN 'created' WHEN 'UPDATE' THEN 'updated' WHEN 'DELETE' THEN 'deleted' END;
  IF TG_OP = 'DELETE' THEN
    v_account := OLD.account_id;
  ELSE
    v_account := NEW.account_id;
  END IF;
  v_actor_col := CASE TG_TABLE_NAME
    WHEN 'session'         THEN 'actor_id'
    WHEN 'task'            THEN 'created_by'
    WHEN 'capture'         THEN 'captured_by'
    WHEN 'decision'        THEN 'proposed_by'
    WHEN 'judgment'        THEN 'labeled_by'
    WHEN 'policy'          THEN 'updated_by'
    WHEN 'task_dependency' THEN 'created_by'
    ELSE NULL                                   -- project, eval_result: sem actor dedicado
  END;
  v_actor := NULL;
  IF TG_OP <> 'DELETE' AND v_actor_col IS NOT NULL THEN
    BEGIN
      EXECUTE format('SELECT ($1).%I', v_actor_col) USING NEW INTO v_actor;
    EXCEPTION WHEN OTHERS THEN
      v_actor := NULL;
    END;
  END IF;
  INSERT INTO event (account_id, actor_id, verb, subject_kind, subject_id, payload)
  VALUES (
    v_account, v_actor, v_verb, lower(TG_TABLE_NAME),
    CASE TG_OP WHEN 'DELETE' THEN OLD.id ELSE NEW.id END,
    CASE TG_OP WHEN 'DELETE' THEN to_jsonb(OLD) ELSE to_jsonb(NEW) END
  );
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_event_task_dependency AFTER INSERT OR UPDATE OR DELETE ON task_dependency
  FOR EACH ROW EXECUTE FUNCTION log_event();

-- ═══════════════════════════ 4. task_flow ═══════════════════════════
CREATE VIEW task_flow WITH (security_invoker = true) AS
SELECT
  t.id,
  t.account_id,
  t.project_id,
  t.status,
  t.priority,
  t.assignee,
  t.due,
  t.available_at,
  COALESCE(pend.ids, '{}'::uuid[]) AS pending_on,      -- dependências ainda abertas
  COALESCE(blk.n, 0)                AS blocks_open,     -- tasks abertas que esperam por esta
  COALESCE(t.due < current_date, false) AS overdue,     -- prazo passou: alerta, nunca esconde
  CASE
    WHEN t.status IN ('claimed', 'in_progress', 'blocked') THEN 'doing'
    WHEN pend.ids IS NOT NULL THEN 'waiting'
    WHEN COALESCE(t.due < current_date, false) THEN CASE t.assignee WHEN 'human' THEN 'human' ELSE 'ready' END
    WHEN t.available_at > current_date OR t.next_action ~* '^\s*gatilho\y' THEN 'later'
    WHEN t.assignee = 'human' THEN 'human'
    WHEN t.priority = 3 AND t.due IS NULL THEN 'later'
    ELSE 'ready'
  END AS lane
FROM task t
LEFT JOIN LATERAL (
  SELECT array_agg(d.depends_on ORDER BY b.created_at) AS ids
  FROM task_dependency d JOIN task b ON b.id = d.depends_on
  WHERE d.task_id = t.id AND b.status NOT IN ('done', 'cancelled')
) pend ON true
LEFT JOIN LATERAL (
  SELECT count(*)::int AS n
  FROM task_dependency d JOIN task w ON w.id = d.task_id
  WHERE d.depends_on = t.id AND w.status NOT IN ('done', 'cancelled')
) blk ON true
WHERE t.status NOT IN ('done', 'cancelled');

GRANT SELECT ON task_flow TO infinitum_core_app;

-- ═══════════════════════════ 5. Dados: bloqueios mortos ═══════════════════════════
-- O UPDATE gera task.updated (log_event);
-- o task.unblocked vai explícito, porque o trigger de liberação só dispara na mudança de status.
WITH dead AS (
  UPDATE task t SET blocked_by = NULL
  FROM task b
  WHERE b.id = t.blocked_by
    AND b.status IN ('done', 'cancelled')
    AND t.status NOT IN ('done', 'cancelled')
  RETURNING t.id, b.id AS released_by
)
SELECT task_emit_unblocked(dead.id, NULL,
  jsonb_build_object('released_by', dead.released_by, 'reason', 'migration 007'))
FROM dead;

COMMIT;

-- ═══════════════════════════ DESFAZER (manual, só com o humano) ═══════════════════════════
-- DROP VIEW task_flow;
-- DROP TRIGGER trg_task_release_dependents ON task; DROP TRIGGER trg_task_blocked_by_sync ON task;
-- DROP TABLE task_dependency;   -- leva os triggers dela
-- DROP FUNCTION release_dependents(), release_on_dependency_removed(), sync_blocked_by_dependency(),
--   task_emit_unblocked(uuid, uuid, jsonb), enforce_task_dependency_acyclic();
-- ALTER TABLE task DROP COLUMN available_at;
-- (log_event() da 007 é compatível com a 004; os blocked_by limpos ficam no payload dos task.updated.)
