-- Migration 003 — conta e actors de demonstração.
-- __ACCOUNT_ID__ vem de INFINITUM_ACCOUNT_ID (mcp/scripts/db-setup.ts). Projetos, tasks e decisões não
-- entram aqui: a demo os cria pela biblioteca harness, passando pelos mesmos gates que um agente passa.
SELECT set_config('app.current_account_id', '__ACCOUNT_ID__', false);

INSERT INTO account (id, name) VALUES ('__ACCOUNT_ID__', 'Demo');

INSERT INTO actor (account_id, kind, name, machine) VALUES
  ('__ACCOUNT_ID__', 'human', 'owner', NULL),
  ('__ACCOUNT_ID__', 'agent', 'claude-code', 'windows'),
  ('__ACCOUNT_ID__', 'agent', 'claude-code', 'mac'),
  ('__ACCOUNT_ID__', 'agent', 'codex', 'windows'),
  ('__ACCOUNT_ID__', 'agent', 'codex', 'mac');
