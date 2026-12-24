// Estado do processo do servidor MCP. Cada processo ≈ uma sessão de uma IA
// numa máquina (é assim que o checkpoint sabe quando a sessão começou,
// sem precisar de uma tool separada de "abrir sessão").
//
// conversationId: chave do upsert do checkpoint (UNIQUE account_id, client, conversation_id) quando
// o cliente não informa o id da própria conversa. Com o infinitum-hook, o brief do session.start diz ao
// agente qual conversation_id passar (o do cliente), e o checkpoint cai na linha que o hook abriu.
import { randomUUID } from 'node:crypto';

export const serverState = {
  startedAt: new Date(),
  conversationId: `mcp:${randomUUID()}`,
} as const;
