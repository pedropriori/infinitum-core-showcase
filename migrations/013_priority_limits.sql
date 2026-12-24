-- Migration 013 — policy PRIORITY_LIMITS.
-- O brief lê este teto e recusa valor padrão em código. A linha tinha sido criada à mão no banco original
-- e faltava aqui: um banco novo subia inteiro e só falhava no primeiro get_context.

BEGIN;

INSERT INTO policy (account_id, key, value, description)
SELECT a.id, 'PRIORITY_LIMITS', '{"p1_max": 5}'::jsonb,
       'Quantas tasks p1 prontas um projeto comporta antes de o brief avisar. Só avisa, nunca recusa.'
FROM account a;

COMMIT;
