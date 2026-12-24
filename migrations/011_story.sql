-- Migration 011 — histórias: tabela story e, na task, story_id, write_scope e model_profile.
-- Decisão «Histórias e ondas: tasks agrupadas em histórias com fim, avançando em ondas calculadas pelas
-- dependências» (2026-10-05). Task «Criar a migration 011 de histórias: story,
-- story_id, write_scope e model_profile».
--
--
-- Por quê: o agrupamento de tasks vive improvisado nos títulos (F0–F5, L3–L8, Dia 14) e nas tabelas de
-- Rastreio. A história é a transformação com fim que agrupa tasks; a onda é calculada a cada leitura a
-- partir de task_dependency (007) e não tem coluna.
--
-- O que entra:
-- 1. story: o cartão (before, conflict, done_when, due, on_fail, outcome), o rastreio (source_ref,
--    status, project_id nulo = ecossistema) e o loop (next_story_id ou end_reason). Regras no banco,
--    para todo escritor (MCP, painel, SQL):
--    - done_when obrigatório: história é transformação com fim (não é área permanente).
--    - due exige on_fail: o prazo vem com o que acontece se falhar (critério de falsificação, §14).
--    - waiting exige resume_when: "em espera com gatilho" (data, evento ou task que traz de volta).
--    - done e cancelled exigem outcome (desfecho; no cancelamento, o motivo).
--    - done exige next_story_id ou end_reason ("fim" explícito com motivo), nunca os dois.
--    - closed_at é do banco: preenchido ao entrar em done/cancelled, limpo ao sair (trigger).
--    Texto obrigatório não vale em branco (btrim). Sem grafo de status: reabrir é permitido.
-- 2. Conta: project ganha UNIQUE (account_id, id) e as FKs novas são compostas com account_id (como a
--    009 fez com claimed_session): a checagem de FK ignora RLS, e FK simples aceitaria story ou projeto
--    de outra conta.
-- 3. task.story_id: no máximo uma história; NULL = avulsa. Apagar a história solta as tasks
--    (SET NULL só de story_id; account_id é NOT NULL). História não precisa ser do projeto da task.
-- 4. task.write_scope (text[]): caminhos que a task escreve, relativos à raiz do Infinitum e com "/"
--    (ex.: systems/infinitum-core/mcp/src/hook/). NULL = não declarado (quem calcula paralelismo trata
--    como conflito); '{}' = não escreve arquivo. Recusa elemento vazio ou nulo, "\" e caminho absoluto
--    (/…, C:…): o mesmo valor precisa servir no Windows e no Mac.
-- 5. task.model_profile (fast | standard | deep = rápido | padrão | profundo) e task.model_effort
--    (low | medium | high | xhigh, a escala comum a Claude e Codex), o "perfil + esforço" da decisão.
--    Esforço só com perfil. A tabela perfil → modelo por cliente fica na harness.config.json (tabela
--    perfil → modelo); valor novo de esforço (ex.: max) entra com ALTER TYPE … ADD VALUE quando o guia de
--    modelo e esforço pedir.
-- 6. log_event() ganha story (actor = created_by); trigger de evento em story; RLS ligada e forçada.
--
-- Não entra: onda guardada (só por gatilho, na decisão), tools do MCP, brief,
-- story_id na view task_flow (o MCP junta com task quando precisar). Sem índice novo: task tem ~200
-- linhas e story terá ~10.

BEGIN;

-- ═══════════════════════════ 2. alvo das FKs compostas ═══════════════════════════
-- id já é PK: nada novo é recusado; custa um índice numa tabela de ~20 linhas.
ALTER TABLE project ADD CONSTRAINT project_account_id_id_unique UNIQUE (account_id, id);

-- ═══════════════════════════ 1. story ═══════════════════════════
CREATE TYPE story_status AS ENUM ('active', 'waiting', 'done', 'cancelled');

CREATE TABLE story (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id     uuid NOT NULL REFERENCES account(id),
  project_id     uuid,                          -- NULL = ecossistema; FK composta abaixo
  title          text NOT NULL,
  before         text,                          -- antes: o estado de partida
  conflict       text,                          -- conflito e restrições
  done_when      text NOT NULL,                 -- condição verificável de fim
  due            date,                          -- prazo, quando existe
  on_fail        text,                          -- o que acontece se o prazo passar ou a história falhar
  status         story_status NOT NULL DEFAULT 'active',
  resume_when    text,                          -- gatilho de volta (status waiting)
  outcome        text,                          -- desfecho, ao fechar
  next_story_id  uuid,                          -- próxima história (loop); FK composta abaixo
  end_reason     text,                          -- "fim" explícito com motivo, no lugar da próxima
  source_ref     text,                          -- decisão, spec ou doc que originou
  created_by     uuid NOT NULL REFERENCES actor(id),
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  closed_at      timestamptz,                   -- do banco: trigger story_set_closed_at
  CONSTRAINT story_account_id_id_unique UNIQUE (account_id, id),
  CONSTRAINT story_project_fkey
    FOREIGN KEY (account_id, project_id) REFERENCES project (account_id, id),
  CONSTRAINT story_next_story_fkey
    FOREIGN KEY (account_id, next_story_id) REFERENCES story (account_id, id),
  CONSTRAINT story_title_not_blank      CHECK (btrim(title) <> ''),
  CONSTRAINT story_done_when_not_blank  CHECK (btrim(done_when) <> ''),
  CONSTRAINT story_due_needs_on_fail    CHECK (due IS NULL OR btrim(COALESCE(on_fail, '')) <> ''),
  CONSTRAINT story_waiting_needs_resume_when
    CHECK (status <> 'waiting' OR btrim(COALESCE(resume_when, '')) <> ''),
  CONSTRAINT story_closed_needs_outcome
    CHECK (status NOT IN ('done', 'cancelled') OR btrim(COALESCE(outcome, '')) <> ''),
  CONSTRAINT story_done_needs_next_or_end
    CHECK (status <> 'done' OR next_story_id IS NOT NULL OR btrim(COALESCE(end_reason, '')) <> ''),
  CONSTRAINT story_next_or_end_not_both CHECK (next_story_id IS NULL OR end_reason IS NULL),
  CONSTRAINT story_next_not_self        CHECK (next_story_id <> id)
);

-- closed_at segue o status para todo escritor e ignora o valor enviado: entrar em done/cancelled grava
-- now(); continuar fechada (ex.: done → cancelled) mantém a hora do primeiro fechamento; sair limpa.
-- BEFORE: o log_event (AFTER) já vê a linha certa.
CREATE OR REPLACE FUNCTION story_set_closed_at() RETURNS trigger AS $$
BEGIN
  IF NEW.status IN ('done', 'cancelled') THEN
    IF TG_OP = 'UPDATE' AND OLD.status IN ('done', 'cancelled') THEN
      NEW.closed_at := COALESCE(OLD.closed_at, now());
    ELSE
      NEW.closed_at := now();
    END IF;
  ELSE
    NEW.closed_at := NULL;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_story_closed_at
  BEFORE INSERT OR UPDATE ON story
  FOR EACH ROW EXECUTE FUNCTION story_set_closed_at();

ALTER TABLE story ENABLE ROW LEVEL SECURITY;
ALTER TABLE story FORCE ROW LEVEL SECURITY;
CREATE POLICY account_isolation ON story USING (account_id = current_account());
GRANT SELECT, INSERT, UPDATE, DELETE ON story TO infinitum_core_app;

-- ═══════════════════════════ 3–5. colunas na task ═══════════════════════════
CREATE TYPE task_model_profile AS ENUM ('fast', 'standard', 'deep');
CREATE TYPE task_model_effort  AS ENUM ('low', 'medium', 'high', 'xhigh');

ALTER TABLE task
  ADD COLUMN story_id      uuid,                 -- NULL = avulsa
  ADD COLUMN write_scope   text[],               -- NULL = não declarado; '{}' = não escreve arquivo
  ADD COLUMN model_profile task_model_profile,   -- NULL = não declarado
  ADD COLUMN model_effort  task_model_effort;    -- NULL = o padrão do perfil

ALTER TABLE task
  ADD CONSTRAINT task_story_fkey
    FOREIGN KEY (account_id, story_id) REFERENCES story (account_id, id)
    ON DELETE SET NULL (story_id),
  -- array_to_string pula nulo: o nulo é checado à parte. Sem subconsulta (CHECK não aceita).
  ADD CONSTRAINT task_write_scope_paths CHECK (
    write_scope IS NULL OR (
      array_position(write_scope, NULL) IS NULL
      AND NOT ('' = ANY (write_scope))
      AND array_to_string(write_scope, chr(10)) !~ '\\'
      AND array_to_string(write_scope, chr(10)) !~ '(^|\n)(/|[A-Za-z]:)'
    )
  ),
  ADD CONSTRAINT task_model_effort_needs_profile CHECK (model_effort IS NULL OR model_profile IS NOT NULL);

-- ═══════════════════════════ 6. eventos ═══════════════════════════
-- log_event() da 007 + story (actor = created_by). Resto idêntico.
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
    WHEN 'story'           THEN 'created_by'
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

CREATE TRIGGER trg_event_story AFTER INSERT OR UPDATE OR DELETE ON story
  FOR EACH ROW EXECUTE FUNCTION log_event();

COMMIT;

-- ═══════════════════════════ DESFAZER (manual, só com o humano) ═══════════════════════════
-- Ordem: primeiro voltar MCP e painel para antes das tools de histórias, se já existirem.
-- O vínculo task → história se perde; o histórico fica nos story.* e task.updated do event.
-- BEGIN;
-- ALTER TABLE task DROP CONSTRAINT task_story_fkey, DROP CONSTRAINT task_write_scope_paths,
--   DROP CONSTRAINT task_model_effort_needs_profile;
-- ALTER TABLE task DROP COLUMN story_id, DROP COLUMN write_scope, DROP COLUMN model_profile,
--   DROP COLUMN model_effort;
-- DROP TYPE task_model_profile; DROP TYPE task_model_effort;
-- DROP TABLE story;            -- leva trg_story_closed_at, trg_event_story e a policy
-- DROP FUNCTION story_set_closed_at();
-- DROP TYPE story_status;
-- ALTER TABLE project DROP CONSTRAINT project_account_id_id_unique;
-- -- log_event(): a da 011 é compatível com tabelas sem story; voltar à da 007 é opcional.
-- COMMIT;
