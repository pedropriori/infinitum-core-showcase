// Formatação compartilhada entre brief e leituras sob demanda.
export function formatActor(name: string | null, machine: string | null): string | null {
  if (!name) return null;
  return machine ? `${name}@${machine}` : name;
}

// Data em UTC com minuto: curta, ordenável, sem ambiguidade de fuso.
export function isoMinute(date: Date | string | null): string {
  if (!date) return '—';
  return new Date(date).toISOString().slice(0, 16) + 'Z';
}

// Primeira linha de um texto, com corte visível. Só para prévias em listas (list_sessions);
// o texto inteiro fica em read_session.
export function firstLine(text: string | null, maxChars: number): string | null {
  if (!text) return null;
  const line = text.trim().split('\n')[0] ?? '';
  return line.length > maxChars ? line.slice(0, maxChars - 1).trimEnd() + '…' : line;
}

// Texto longo cortado com teto, dizendo que cortou e quanto tinha: quem precisa do resto pede
// (read_task com fields: ['body']). Sem corte, só o texto.
export interface ClippedText {
  text: string | null;
  truncated: boolean;
  chars: number;
}

export function clipText(text: string | null, maxChars: number): ClippedText {
  if (text === null) return { text: null, truncated: false, chars: 0 };
  if (text.length <= maxChars) return { text, truncated: false, chars: text.length };
  return { text: text.slice(0, maxChars).trimEnd() + '…', truncated: true, chars: text.length };
}
