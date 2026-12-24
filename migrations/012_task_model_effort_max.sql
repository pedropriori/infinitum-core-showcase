-- Migration 012 — esforço 'max' em task_model_effort.
-- Revisão da 011 com o humano (2026-10-05): o Claude Code tem low, medium, high, xhigh e max; a 011
-- parou no xhigh (o comum a Claude e Codex). A escala da task é neutra: a harness.config.json
-- traduz por cliente, e no Codex max vira xhigh. Task «Criar a migration 011 de histórias»
--
--
-- Não entra: "ultracode" não é esforço de modelo, é o modo de orquestração com vários agentes do
-- Claude Code; se um dia a task precisar dizer isso, é outro campo, não um valor desta escala.

BEGIN;

ALTER TYPE task_model_effort ADD VALUE 'max' AFTER 'xhigh';

COMMIT;

-- ═══════════════════════════ DESFAZER (manual, só com o humano) ═══════════════════════════
-- Postgres não remove valor de enum: recriar o tipo sem 'max' (nenhuma task pode estar com ele).
