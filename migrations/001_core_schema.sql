-- Migration 001 — Infinitum Core v0
-- FOUNDATION-SPEC-v0.1.md §3, aplicada ao projeto Neon infinitum-core
-- Executada em 2026-09-12

-- ═══════════════════════════ IDENTIDADE MÍNIMA ═══════════════════════════
CREATE TABLE account (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name        text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TYPE actor_kind AS ENUM ('human','agent','service');
CREATE TABLE actor (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id  uuid NOT NULL REFERENCES account(id),
  kind        actor_kind NOT NULL,
  name        text NOT NULL,            -- 'owner' | 'claude-code' | 'codex' | 'gemini' | 'echo-mobile'
  model       text,                     -- string livre; nunca enum de provedor
  machine     text,                     -- 'windows' | 'mac' | 'phone' | 'cloud'
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, name, machine)
);

-- ═══════════════════════════ PROJETO ═══════════════════════════
CREATE TYPE project_stage AS ENUM ('nigredo','albedo','citrinitas','rubedo','dormant','archived');

CREATE TABLE project (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id    uuid NOT NULL REFERENCES account(id),
  slug          text NOT NULL,
  name          text NOT NULL,
  one_line      text NOT NULL,
  stage         project_stage NOT NULL,
  objective     text,
  next_step     text,
  paths         jsonb NOT NULL DEFAULT '{}',
  doc_pointers  jsonb NOT NULL DEFAULT '[]',
  visibility    text NOT NULL DEFAULT 'internal',
  updated_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, slug)
);

-- ═══════════════════════════ TASK ═══════════════════════════
CREATE TYPE task_status AS ENUM ('open','claimed','in_progress','blocked','done','cancelled');
CREATE TABLE task (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id    uuid NOT NULL REFERENCES account(id),
  project_id    uuid NOT NULL REFERENCES project(id),
  title         text NOT NULL,
  body          text,
  status        task_status NOT NULL DEFAULT 'open',
  priority      smallint NOT NULL DEFAULT 2 CHECK (priority BETWEEN 1 AND 3),
  claimed_by    uuid REFERENCES actor(id),
  claimed_at    timestamptz,
  blocked_by    uuid REFERENCES task(id),
  created_by    uuid NOT NULL REFERENCES actor(id),
  source_ref    text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  done_at       timestamptz
);

-- ═══════════════════════════ SESSION ═══════════════════════════
CREATE TABLE session (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id    uuid NOT NULL REFERENCES account(id),
  project_id    uuid REFERENCES project(id),
  actor_id      uuid NOT NULL REFERENCES actor(id),
  started_at    timestamptz NOT NULL DEFAULT now(),
  ended_at      timestamptz,
  summary       text,
  left_off      text,
  tasks_touched uuid[] NOT NULL DEFAULT '{}',
  cost_usd      numeric(10,4),
  tokens        integer
);

-- ═══════════════════════════ CAPTURE (Echo) ═══════════════════════════
CREATE TYPE capture_status AS ENUM ('inbox','triaged','archived');
CREATE TYPE capture_kind   AS ENUM ('text','link','file','audio','image','video');
CREATE TABLE capture (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id    uuid NOT NULL REFERENCES account(id),
  kind          capture_kind NOT NULL,
  text          text,
  url           text,
  object_ref    text,
  status        capture_status NOT NULL DEFAULT 'inbox',
  suggested     jsonb NOT NULL DEFAULT '{}',
  triaged_to    text,
  captured_by   uuid NOT NULL REFERENCES actor(id),
  captured_at   timestamptz NOT NULL DEFAULT now(),
  client_ts     timestamptz,
  triaged_at    timestamptz
);

-- ═══════════════════════════ DECISION ═══════════════════════════
CREATE TYPE decision_status AS ENUM ('proposed','decided','implemented','verified','deprecated');
CREATE TABLE decision (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id    uuid NOT NULL REFERENCES account(id),
  project_id    uuid REFERENCES project(id),
  title         text NOT NULL,
  body          text NOT NULL,
  status        decision_status NOT NULL DEFAULT 'proposed',
  proposed_by   uuid NOT NULL REFERENCES actor(id),
  decided_by    uuid REFERENCES actor(id),
  decided_at    timestamptz,
  supersedes    uuid REFERENCES decision(id),
  revisit_when  text,
  doc_ref       text,
  created_at    timestamptz NOT NULL DEFAULT now()
);

-- Invariante: status='decided' exige decided_by com actor.kind='human'.
CREATE OR REPLACE FUNCTION enforce_decision_decided_by_human() RETURNS trigger AS $$
BEGIN
  IF NEW.status IN ('decided','implemented','verified') THEN
    IF NEW.decided_by IS NULL THEN
      RAISE EXCEPTION 'decision.status=% exige decided_by preenchido', NEW.status;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM actor WHERE id = NEW.decided_by AND kind = 'human') THEN
      RAISE EXCEPTION 'decision.decided_by deve ser um actor.kind=human';
    END IF;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_decision_decided_by_human
  BEFORE INSERT OR UPDATE ON decision
  FOR EACH ROW EXECUTE FUNCTION enforce_decision_decided_by_human();

-- ═══════════════════════════ EVENT (ledger) ═══════════════════════════
CREATE TABLE event (
  id            bigserial PRIMARY KEY,
  account_id    uuid NOT NULL,
  actor_id      uuid,
  verb          text NOT NULL,
  subject_kind  text NOT NULL,
  subject_id    uuid NOT NULL,
  payload       jsonb NOT NULL DEFAULT '{}',
  occurred_at   timestamptz NOT NULL DEFAULT now()
);

-- Trigger genérico: qualquer INSERT/UPDATE/DELETE em project/task/session/capture/decision vira evento.
CREATE OR REPLACE FUNCTION log_event() RETURNS trigger AS $$
DECLARE
  v_verb text;
  v_account uuid;
  v_actor uuid;
BEGIN
  v_verb := lower(TG_TABLE_NAME) || '.' ||
    CASE TG_OP WHEN 'INSERT' THEN 'created' WHEN 'UPDATE' THEN 'updated' WHEN 'DELETE' THEN 'deleted' END;
  IF TG_OP = 'DELETE' THEN
    v_account := OLD.account_id;
  ELSE
    v_account := NEW.account_id;
  END IF;
  -- actor_id: usa created_by/claimed_by/actor_id/proposed_by quando existir na tabela; senão null
  v_actor := NULL;
  BEGIN
    IF TG_OP = 'DELETE' THEN
      v_actor := NULL;
    ELSE
      EXECUTE format('SELECT ($1).%I', CASE
        WHEN TG_TABLE_NAME = 'session' THEN 'actor_id'
        WHEN TG_TABLE_NAME = 'task' THEN 'created_by'
        WHEN TG_TABLE_NAME = 'capture' THEN 'captured_by'
        WHEN TG_TABLE_NAME = 'decision' THEN 'proposed_by'
        ELSE 'account_id' -- fallback inócuo (project não tem actor dedicado no v0)
      END) USING NEW INTO v_actor;
      IF TG_TABLE_NAME = 'project' THEN v_actor := NULL; END IF;
    END IF;
  EXCEPTION WHEN OTHERS THEN
    v_actor := NULL;
  END;
  INSERT INTO event (account_id, actor_id, verb, subject_kind, subject_id, payload)
  VALUES (
    v_account, v_actor, v_verb, lower(TG_TABLE_NAME),
    CASE TG_OP WHEN 'DELETE' THEN OLD.id ELSE NEW.id END,
    CASE TG_OP WHEN 'DELETE' THEN to_jsonb(OLD) ELSE to_jsonb(NEW) END
  );
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_event_project  AFTER INSERT OR UPDATE OR DELETE ON project  FOR EACH ROW EXECUTE FUNCTION log_event();
CREATE TRIGGER trg_event_task     AFTER INSERT OR UPDATE OR DELETE ON task     FOR EACH ROW EXECUTE FUNCTION log_event();
CREATE TRIGGER trg_event_session  AFTER INSERT OR UPDATE OR DELETE ON session  FOR EACH ROW EXECUTE FUNCTION log_event();
CREATE TRIGGER trg_event_capture  AFTER INSERT OR UPDATE OR DELETE ON capture  FOR EACH ROW EXECUTE FUNCTION log_event();
CREATE TRIGGER trg_event_decision AFTER INSERT OR UPDATE OR DELETE ON decision FOR EACH ROW EXECUTE FUNCTION log_event();

-- ═══════════════════════════ RLS ═══════════════════════════
-- current_account() não está definida na spec §3 — implementação padrão Postgres via session var,
-- setada pelo MCP a cada conexão com SET app.current_account_id = '<uuid>'. [INFERÊNCIA], sinalizar ao humano.
CREATE OR REPLACE FUNCTION current_account() RETURNS uuid
LANGUAGE sql STABLE AS $$
  SELECT NULLIF(current_setting('app.current_account_id', true), '')::uuid
$$;

ALTER TABLE account  ENABLE ROW LEVEL SECURITY;
ALTER TABLE actor    ENABLE ROW LEVEL SECURITY;
ALTER TABLE project  ENABLE ROW LEVEL SECURITY;
ALTER TABLE task     ENABLE ROW LEVEL SECURITY;
ALTER TABLE session  ENABLE ROW LEVEL SECURITY;
ALTER TABLE capture  ENABLE ROW LEVEL SECURITY;
ALTER TABLE decision ENABLE ROW LEVEL SECURITY;
ALTER TABLE event    ENABLE ROW LEVEL SECURITY;

-- FORCE para que a policy valha até para o dono da tabela (hoje só existe o owner conectando).
ALTER TABLE account  FORCE ROW LEVEL SECURITY;
ALTER TABLE actor    FORCE ROW LEVEL SECURITY;
ALTER TABLE project  FORCE ROW LEVEL SECURITY;
ALTER TABLE task     FORCE ROW LEVEL SECURITY;
ALTER TABLE session  FORCE ROW LEVEL SECURITY;
ALTER TABLE capture  FORCE ROW LEVEL SECURITY;
ALTER TABLE decision FORCE ROW LEVEL SECURITY;
ALTER TABLE event    FORCE ROW LEVEL SECURITY;

CREATE POLICY account_isolation ON account  USING (id = current_account());
CREATE POLICY account_isolation ON actor    USING (account_id = current_account());
CREATE POLICY account_isolation ON project  USING (account_id = current_account());
CREATE POLICY account_isolation ON task     USING (account_id = current_account());
CREATE POLICY account_isolation ON session  USING (account_id = current_account());
CREATE POLICY account_isolation ON capture  USING (account_id = current_account());
CREATE POLICY account_isolation ON decision USING (account_id = current_account());
CREATE POLICY account_isolation ON event    USING (account_id = current_account());

-- Índices de acesso mais comuns do get_context (§5) e claim_task (§6)
CREATE INDEX idx_task_project_status ON task (project_id, status);
CREATE INDEX idx_task_account ON task (account_id);
CREATE INDEX idx_session_project ON session (project_id, started_at DESC);
CREATE INDEX idx_decision_project_status ON decision (project_id, status);
CREATE INDEX idx_capture_status_suggested ON capture (status) WHERE status = 'inbox';
CREATE INDEX idx_event_account_time ON event (account_id, occurred_at DESC);
