-- Migration 004 — harness v2 (HARNESS-SPEC-v0.2 §4.3, §5, §7, §8, §16; D-33)
--
-- Só aditiva: nenhuma coluna removida ou reescrita; sessões e tasks antigas continuam legíveis
-- (campos novos ficam NULL ou no default).
--
-- Onde ficam as regras de forma (tetos de tamanho, quantos open_questions, DoR por kind):
-- na tabela `policy` (seed no fim), aplicadas pelo MCP (F1.2) com erro que aponta o playbook.
-- Não viram CHECK aqui porque (a) dados antigos já as violam (título de task com 111 caracteres)
-- e (b) mudar um teto deve ser mudar uma linha, não escrever migration (D-27).

BEGIN;

-- ═══════════════════════════ SESSION v2 (§4.3) ═══════════════════════════
CREATE TYPE session_outcome AS ENUM ('done','partial','blocked','abandoned');

ALTER TABLE session
  ADD COLUMN conversation_id  text,                      -- id da conversa no cliente (session_id do hook)
  ADD COLUMN client           text,                      -- 'claude-code' | 'codex' | 'gemini' | 'claude-ai' ... string livre, nunca enum de fornecedor
  ADD COLUMN harness_version  text,                      -- hash de AGENTS.md + playbooks + config + versão do MCP (§3)
  ADD COLUMN outcome          session_outcome,           -- checkpoint: intenção
  ADD COLUMN open_questions   text[] NOT NULL DEFAULT '{}', -- checkpoint: o que depende do humano (teto em policy)
  ADD COLUMN notes_ref        text,                      -- ponteiro para prosa longa ('git:…' | 'vault:…')
  ADD COLUMN checkpoint_at    timestamptz,               -- último checkpoint; G1 usa para "checkpoint velho"
  ADD COLUMN facts            jsonb NOT NULL DEFAULT '{}', -- gravado pela máquina: tasks, commits, arquivos, erros
  ADD COLUMN usage            jsonb NOT NULL DEFAULT '{}', -- modelo(s), tokens de entrada/cache/saída, contexto máximo
  ADD COLUMN digest           text,                      -- resumo por modelo barato, assíncrono, só painel
  ADD COLUMN resumable_score  numeric(4,3) CHECK (resumable_score BETWEEN 0 AND 1); -- teste de retomada
-- cost_usd já existe desde a 001 e passa a ser preenchido pelo session.end; `tokens` fica como legado.

-- Um registro por conversa, atualizado a cada checkpoint (versões ficam no event).
-- Linhas antigas têm client/conversation_id NULL e não colidem (NULLs distintos).
ALTER TABLE session
  ADD CONSTRAINT session_conversation_unique UNIQUE (account_id, client, conversation_id);

-- ═══════════════════════════ TASK v2 (§5) ═══════════════════════════
CREATE TYPE task_kind     AS ENUM ('build','research','decision','fix','content','ops');
-- A spec escreve "<nome> | agent | any". Aqui é 'human' para não gravar identidade no schema (D-27):
-- a raia "Precisa do humano" é assignee='human'; quem é o humano é dado em actor.
CREATE TYPE task_assignee AS ENUM ('human','agent','any');
CREATE TYPE task_estimate AS ENUM ('S','M','L');

ALTER TABLE task
  ADD COLUMN kind         task_kind,                         -- obrigatório em task nova (DoR no MCP); NULL nas antigas
  ADD COLUMN why          text,
  ADD COLUMN done_when    text,
  ADD COLUMN next_action  text,                              -- verbo + objeto + onde; atualizado por quem toca
  ADD COLUMN links        jsonb NOT NULL DEFAULT '{}',       -- { decisions, sessions, capture, docs, research }
  ADD COLUMN assignee     task_assignee NOT NULL DEFAULT 'any',
  ADD COLUMN estimate     task_estimate,
  ADD COLUMN due          date,
  ADD COLUMN outcome      text;                              -- ao fechar: o que foi feito + ponteiro de evidência (DoD no MCP)

-- ═══════════════════════════ JUDGMENT (§7) ═══════════════════════════
-- Todo julgamento do decide(): quem respondeu, o quê, com que confiança e custo.
-- Sem conteúdo de prompt (§16, nível b): o insumo é referenciado por subject_* e input_hash.
CREATE TABLE judgment (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id        uuid NOT NULL REFERENCES account(id),
  project_id        uuid REFERENCES project(id),
  session_id        uuid REFERENCES session(id),
  type              text NOT NULL,              -- 'capture.triage' | 'handoff.resumable' | ... (§7)
  question_version  text NOT NULL,              -- versão da pergunta, para comparar antes/depois
  provider          text NOT NULL,              -- 'rule' | 'cli' | 'hosted' | 'local' | 'api' | 'human' — string livre
  model             text,
  subject_kind      text,                       -- 'capture' | 'task' | 'session' | ...
  subject_id        uuid,
  input_hash        text,
  answer            jsonb NOT NULL,
  probabilities     jsonb,
  confidence        numeric(4,3) CHECK (confidence BETWEEN 0 AND 1),
  latency_ms        integer,
  cost_usd          numeric(12,6),
  label             jsonb,                      -- correção humana (painel); vira rótulo de treino do modelo local
  labeled_by        uuid REFERENCES actor(id),
  labeled_at        timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now()
);

-- Rótulo é verdade de treino: só humano rotula (mesmo invariante do decided_by da 001).
CREATE OR REPLACE FUNCTION enforce_judgment_label_by_human() RETURNS trigger AS $$
BEGIN
  IF NEW.label IS NOT NULL THEN
    IF NEW.labeled_by IS NULL THEN
      RAISE EXCEPTION 'judgment.label exige labeled_by preenchido';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM actor WHERE id = NEW.labeled_by AND kind = 'human') THEN
      RAISE EXCEPTION 'judgment.labeled_by deve ser um actor.kind=human';
    END IF;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_judgment_label_by_human
  BEFORE INSERT OR UPDATE ON judgment
  FOR EACH ROW EXECUTE FUNCTION enforce_judgment_label_by_human();

-- ═══════════════════════════ EVAL_RESULT (§8) ═══════════════════════════
-- Uma linha por avaliação: checagem online de sessão, ensaio de suíte (pass^k) ou anotação humana.
CREATE TABLE eval_result (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id       uuid NOT NULL REFERENCES account(id),
  project_id       uuid REFERENCES project(id),
  session_id       uuid REFERENCES session(id),
  eval             text NOT NULL,               -- 'handoff.resumable' | 'brief.budget' | 'gate.g8' | caso da suíte ...
  source           text NOT NULL,               -- 'online' | 'suite' | 'annotation'
  run_id           text,                        -- agrupa os ensaios de uma rodada de suíte
  trial            smallint,                    -- número do ensaio, para pass^k
  client           text,
  model            text,
  harness_version  text,
  evaluator        text,                        -- 'rule' | 'hosted' | 'human' | ...
  passed           boolean,
  score            numeric,
  details          jsonb NOT NULL DEFAULT '{}', -- ponteiros e números; nunca texto de prompt
  created_at       timestamptz NOT NULL DEFAULT now()
);

-- ═══════════════════════════ POLICY (§6, §7, §16) ═══════════════════════════
-- Configuração da harness como dado: tetos, gates, cadeia de provedores por type.
-- project_id NULL = vale para o ecossistema; linha com project_id sobrepõe para aquele projeto.
CREATE TABLE policy (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id   uuid NOT NULL REFERENCES account(id),
  project_id   uuid REFERENCES project(id),
  key          text NOT NULL,
  value        jsonb NOT NULL,
  description  text NOT NULL,
  updated_by   uuid REFERENCES actor(id),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT policy_key_unique UNIQUE NULLS NOT DISTINCT (account_id, project_id, key)
);

-- ═══════════════════════════ EVENT: trigger nas tabelas novas ═══════════════════════════
-- log_event() da 001 cai em ELSE 'account_id' para tabela sem actor mapeado, o que gravaria o
-- account como actor. Reescrita para mapear as tabelas novas e deixar NULL no resto.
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
    WHEN 'session'  THEN 'actor_id'
    WHEN 'task'     THEN 'created_by'
    WHEN 'capture'  THEN 'captured_by'
    WHEN 'decision' THEN 'proposed_by'
    WHEN 'judgment' THEN 'labeled_by'
    WHEN 'policy'   THEN 'updated_by'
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

CREATE TRIGGER trg_event_judgment    AFTER INSERT OR UPDATE OR DELETE ON judgment    FOR EACH ROW EXECUTE FUNCTION log_event();
CREATE TRIGGER trg_event_eval_result AFTER INSERT OR UPDATE OR DELETE ON eval_result FOR EACH ROW EXECUTE FUNCTION log_event();
CREATE TRIGGER trg_event_policy      AFTER INSERT OR UPDATE OR DELETE ON policy      FOR EACH ROW EXECUTE FUNCTION log_event();

-- ═══════════════════════════ RLS ═══════════════════════════
ALTER TABLE judgment    ENABLE ROW LEVEL SECURITY;
ALTER TABLE eval_result ENABLE ROW LEVEL SECURITY;
ALTER TABLE policy      ENABLE ROW LEVEL SECURITY;
ALTER TABLE judgment    FORCE ROW LEVEL SECURITY;
ALTER TABLE eval_result FORCE ROW LEVEL SECURITY;
ALTER TABLE policy      FORCE ROW LEVEL SECURITY;
CREATE POLICY account_isolation ON judgment    USING (account_id = current_account());
CREATE POLICY account_isolation ON eval_result USING (account_id = current_account());
CREATE POLICY account_isolation ON policy      USING (account_id = current_account());

-- Os default privileges da 002 já cobrem tabelas criadas por neondb_owner; explícito por garantia.
GRANT SELECT, INSERT, UPDATE, DELETE ON judgment, eval_result, policy TO infinitum_core_app;

-- ═══════════════════════════ SEED de policy ═══════════════════════════
-- Valores tirados da HARNESS-SPEC-v0.2 (§4.3, §4.5, §5, §6, §16). Uma conta só hoje; o seed vale para todas.
INSERT INTO policy (account_id, key, value, description)
SELECT a.id, p.key, p.value, p.description
FROM account a
CROSS JOIN (VALUES
  ('CONTEXT_SOFT_LIMIT', '300000'::jsonb,
   'G2 (§6): tokens de contexto acima dos quais o turn.end pede checkpoint e sugere sessão nova.'),
  ('BRIEF_MAX_TOKENS', '2000'::jsonb,
   '§4.5: teto do brief (get_context / session.start), com teste que falha acima.'),
  ('BRIEF_LIMITS', '{"tasks": 10, "decisions": 10, "captures": 5, "lessons": 3, "previous_sessions": 2}'::jsonb,
   '§4.5: quantos itens de cada bloco entram no brief; o resto vira contagem.'),
  ('CHECKPOINT_LIMITS', '{"open_questions_max": 3}'::jsonb,
   '§4.3: G8 recusa checkpoint acima disto.'),
  ('TASK_LIMITS', '{"title_max_chars": 80, "why_max_chars": 300, "next_action_max_chars": 200, "done_when_required_kinds": ["build", "fix", "research"]}'::jsonb,
   '§5: G7 (DoR em create_task, DoD em update_task→done). Tasks antigas não são revalidadas.'),
  ('DECIDE_PROVIDER_CHAIN',
   '{"default": ["rule", "cli", "hosted", "local", "api"], "transaction.category": ["rule", "local"]}'::jsonb,
   '§16: ordem de provedores do decide() por type; provedor indisponível passa ao próximo. transaction.category nunca sai da máquina (§7).')
) AS p(key, value, description);

COMMIT;

-- ═══════════════════════════ DESFAZER (manual, só com o humano) ═══════════════════════════
-- DROP TABLE policy, eval_result, judgment;
-- DROP FUNCTION enforce_judgment_label_by_human();
-- ALTER TABLE task DROP COLUMN kind, DROP COLUMN why, DROP COLUMN done_when, DROP COLUMN next_action,
--   DROP COLUMN links, DROP COLUMN assignee, DROP COLUMN estimate, DROP COLUMN due, DROP COLUMN outcome;
-- ALTER TABLE session DROP CONSTRAINT session_conversation_unique, DROP COLUMN conversation_id, DROP COLUMN client,
--   DROP COLUMN harness_version, DROP COLUMN outcome, DROP COLUMN open_questions, DROP COLUMN notes_ref,
--   DROP COLUMN checkpoint_at, DROP COLUMN facts, DROP COLUMN usage, DROP COLUMN digest, DROP COLUMN resumable_score;
-- DROP TYPE session_outcome, task_kind, task_assignee, task_estimate;
-- (log_event() da 004 é compatível com a 001 para as tabelas antigas; não precisa voltar.)
