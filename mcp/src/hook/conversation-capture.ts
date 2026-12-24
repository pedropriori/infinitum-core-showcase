// Porta única do piloto. Clientes são explícitos: nunca deduzidos do path ou modelo.
import { collectCodex, recoverEvent, toolLinks } from './codex-capture.ts';
import { collectClaude, recoverClaudeEvent, claudeToolLinks } from './claude-capture.ts';
import type { ClaudeCapture } from './claude-capture.ts';
import type { Capture, Source } from './capture-contract.ts';

export type ConversationCapture = { client: 'codex'; capture: Capture } | { client: 'claude-code'; capture: ClaudeCapture };
export function collectConversation(client: ConversationCapture['client'], raw: Buffer, source: Source, previous?: ConversationCapture): ConversationCapture {
  if (previous && previous.client !== client) throw new Error('[CAPTURE_CURSOR] Cliente mudou; faça replay explícito.');
  if (client === 'claude-code') return { client, capture: collectClaude(raw, source, previous?.client === 'claude-code' ? previous.capture : undefined) };
  return { client, capture: collectCodex(raw, source, previous?.client === 'codex' ? previous.capture : undefined) };
}
export function conversationTools(conversation: ConversationCapture) {
  return conversation.client === 'codex' ? toolLinks(conversation.capture) : claudeToolLinks(conversation.capture);
}
export function recoverConversationEvent(raw: Buffer, conversation: ConversationCapture, id: string): unknown {
  if (conversation.client === 'claude-code') {
    const event = conversation.capture.events.find(e => e.id === id);
    if (!event) throw new Error('[CAPTURE_EVENT] Evento ausente; confira a identidade.');
    return recoverClaudeEvent(raw, event);
  }
  const event = conversation.capture.events.find(e => e.id === id);
  if (!event) throw new Error('[CAPTURE_EVENT] Evento ausente; confira a identidade.');
  return recoverEvent(raw, event);
}
