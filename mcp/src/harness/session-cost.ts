// Contrato compartilhado pelo hook, brief e painel. Preço de lista, nunca fatura.
import { z } from 'zod';
import { CoreError } from './errors.ts';

export const SessionCostSchema = z.object({
  cost_usd: z.number().nonnegative().nullable(),
  coverage: z.enum(['complete', 'partial', 'unknown']),
  unpriced_models: z.array(z.string()),
  missing_sources: z.array(z.enum(['claude_subagents', 'codex_subagents'])),
}).strict().superRefine((c, ctx) => {
  const expected = c.cost_usd === null ? 'unknown' : c.unpriced_models.length || c.missing_sources.length ? 'partial' : 'complete';
  if (c.coverage !== expected) ctx.addIssue({ code: 'custom', message: 'Cobertura incompatível com valor e lacunas do custo.' });
});
export type SessionCost = z.infer<typeof SessionCostSchema>;
export type CostCoverage = SessionCost['coverage'];
export type MissingCostSource = SessionCost['missing_sources'][number];

// Ausência do campo em registros antigos significa desconhecido, mesmo com cost_usd.
export function sessionCostFromFacts(facts: unknown): SessionCost | null {
  const result = z.object({ cost: SessionCostSchema.optional() }).safeParse(facts);
  if (!result.success) throw new CoreError('DATA_INVALID', `Cobertura em session.facts inválida: ${result.error.message}. Confira o produtor do custo.`);
  return result.data.cost ?? null;
}

export const COST_COVERAGE_LABEL: Record<CostCoverage, string> = { complete: 'completo', partial: 'parcial', unknown: 'cobertura desconhecida' };
export const MISSING_COST_SOURCE_LABEL: Record<MissingCostSource, string> = {
  claude_subagents: 'uso de subagentes do Claude não coletado',
  codex_subagents: 'uso de subagentes do Codex não coletado',
};

export function formatSessionCost(value: number | null, coverage: CostCoverage): string {
  return `${value === null ? 'valor desconhecido' : `US$ ${value.toFixed(4)}`} · ${COST_COVERAGE_LABEL[coverage]} · equivalente de lista`;
}
