// Configuração da harness como dado (tabela policy, migration 004; HARNESS-SPEC-v0.2 §6, §16).
// Linha com project_id sobrepõe a do ecossistema (project_id NULL). Chave ausente é erro claro,
// nunca default em código (D-27). Cada chave tem schema estrito: policy mal formada falha aqui,
// não no meio de uma validação. O valor sai do banco como unknown e só vira tipo depois do zod.
import { z } from 'zod';
import { TASK_KINDS, type Q } from './domain.ts';
import { CoreError } from './errors.ts';

const positiveInt = z.number().int().positive();

export const POLICY_SCHEMAS = {
  BRIEF_MAX_TOKENS: positiveInt,
  BRIEF_LIMITS: z
    .object({
      tasks: positiveInt,
      decisions: positiveInt,
      captures: positiveInt,
      lessons: positiveInt,
      previous_sessions: positiveInt,
    })
    .strict(),
  // open_questions_max: quantas perguntas da última conversa o brief mostra (2026-10-01; não é mais
  // teto de gravação — todas ficam na sessão e nenhuma vira task sozinha).
  CHECKPOINT_LIMITS: z.object({ open_questions_max: positiveInt }).strict(),
  TASK_LIMITS: z
    .object({
      title_max_chars: positiveInt,
      why_max_chars: positiveInt,
      next_action_max_chars: positiveInt,
      done_when_required_kinds: z.array(z.enum(TASK_KINDS)),
    })
    .strict(),
  CONTEXT_SOFT_LIMIT: positiveInt,
  // MEMORY-SPEC §7: aviso (sem bloquear) quando a fila de consumo da wiki passar disto
  CONSUME_QUEUE_ALERT: positiveInt,
  // No máximo p1_max tasks p1 prontas (sem dependência pendente) por projeto.
  PRIORITY_LIMITS: z.object({ p1_max: positiveInt }).strict(),
  // Decisão (migration 008): minutos sem sinal de vida até a conversa dona de uma task deixar
  // de contar como ativa (sem aviso para quem mexe na task).
  TASK_OWNER_ACTIVE_MINUTES: positiveInt,
} as const;

export type PolicyKey = keyof typeof POLICY_SCHEMAS;
export type Policy<K extends PolicyKey> = z.infer<(typeof POLICY_SCHEMAS)[K]>;
export type BriefLimits = Policy<'BRIEF_LIMITS'>;
export type TaskLimits = Policy<'TASK_LIMITS'>;

export async function getPolicy<K extends PolicyKey>(q: Q, key: K, projectId: string | null): Promise<Policy<K>> {
  const res = await q<{ value: unknown }>(
    `SELECT value FROM policy
     WHERE key = $1 AND (project_id = $2 OR project_id IS NULL)
     ORDER BY project_id NULLS LAST
     LIMIT 1`,
    [key, projectId]
  );
  const row = res.rows[0];
  if (!row) {
    throw new CoreError(
      'CONFIG_MISSING',
      `policy '${key}' ausente no Core (seed nas migrations) — não há valor padrão em código.`,
      'peça ao humano para semear a policy; não invente um valor.'
    );
  }
  // O TS não correlaciona a chave genérica K com o schema indexado por ela (vira a união de todos);
  // a asserção só nomeia o que POLICY_SCHEMAS[key] já é para esse K.
  const schema = POLICY_SCHEMAS[key] as unknown as z.ZodType<Policy<K>>;
  const parsed = schema.safeParse(row.value);
  if (!parsed.success) {
    throw new CoreError('POLICY_INVALID', `policy '${key}' mal formada no Core: ${parsed.error.message}`);
  }
  return parsed.data;
}
