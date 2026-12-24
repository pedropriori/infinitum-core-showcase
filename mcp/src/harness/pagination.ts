// Validação na fronteira do domínio: painel chama as funções sem passar pelo schema do MCP.
import { CoreError } from './errors.ts';

export interface PageInput {
  limit: number;
  offset?: number | undefined;
}

export function pageOffset({ limit, offset = 0 }: PageInput): number {
  if (!Number.isSafeInteger(limit) || limit < 1 || !Number.isSafeInteger(offset) || offset < 0) {
    throw new CoreError('INVALID_FIELD', 'Paginação inválida.', 'use limit inteiro positivo e offset inteiro não negativo.');
  }
  return offset;
}
