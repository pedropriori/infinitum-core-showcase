-- Migration 002 — role de aplicação sem BYPASSRLS para o MCP conectar
-- neondb_owner tem rolbypassrls=true (padrão do provedor) e por isso ignora RLS mesmo com FORCE.
-- O MCP nunca deve conectar como neondb_owner; deve usar esta role.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'infinitum_core_app') THEN
    CREATE ROLE infinitum_core_app LOGIN PASSWORD '__APP_PASSWORD__' NOBYPASSRLS NOSUPERUSER NOCREATEDB NOCREATEROLE;
  ELSE
    ALTER ROLE infinitum_core_app PASSWORD '__APP_PASSWORD__';
  END IF;
END
$$;

GRANT USAGE ON SCHEMA public TO infinitum_core_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO infinitum_core_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO infinitum_core_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO infinitum_core_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO infinitum_core_app;
