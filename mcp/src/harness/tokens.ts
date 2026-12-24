// Estimativa de tokens para o orçamento do brief. Não há tokenizador local do Claude atual; a régua
// é medida: nos transcripts do Claude Code, o delta de contexto de 16 respostas de get_context (o
// brief puro) deu mediana de 2,05 bytes UTF-8 por token (p25 2,04, p75 2,21); texto em geral, 2,24
// (2026-10-06; a régua antiga de 3 subestimava o brief em ~30%). Arredonda para baixo
// de propósito (errar para cima nos tokens). Se um dia houver contagem exata (count_tokens), ela
// substitui esta função e o teste continua igual.
export const BYTES_PER_TOKEN = 2;

export function estimateTokens(text: string): number {
  return Math.ceil(Buffer.byteLength(text, 'utf8') / BYTES_PER_TOKEN);
}
