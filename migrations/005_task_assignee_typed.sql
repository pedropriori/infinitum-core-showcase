-- Migration 005 — task.assignee sem valor coringa (2026-09-24)
-- A 004 criou task_assignee ('human','agent','any'). 'any' adiava a decisão de quem faz; regra do
-- ecossistema: nada de any, nem tipo nem valor coringa. Fica 'human' | 'agent', padrão 'agent'.
--
--
-- Postgres não remove valor de enum: cria o tipo novo, converte a coluna, troca o nome.
-- ALTER COLUMN TYPE não dispara trigger de linha, então a conversão não gera event.
-- Todas as linhas estão em 'any' (default da 004) e viram 'agent'; quais tasks são do humano
-- é dado, não schema — ajustado fora desta migration (ver outcome da task no Core).

BEGIN;

CREATE TYPE task_assignee_v2 AS ENUM ('human','agent');

ALTER TABLE task ALTER COLUMN assignee DROP DEFAULT;
ALTER TABLE task ALTER COLUMN assignee TYPE task_assignee_v2
  USING (CASE assignee WHEN 'human' THEN 'human' ELSE 'agent' END)::task_assignee_v2;
ALTER TABLE task ALTER COLUMN assignee SET DEFAULT 'agent';

DROP TYPE task_assignee;
ALTER TYPE task_assignee_v2 RENAME TO task_assignee;

COMMIT;
