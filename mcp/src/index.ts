#!/usr/bin/env node
// Ponto de entrada: um processo por sessão de IA numa máquina (Claude Code, Codex ou Gemini), por
// stdio. Rodar: node src/index.ts (Node >= 22.18 roda TypeScript direto; não há build).
// stdout é o protocolo MCP — log só em stderr.
import './env.ts';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { closePool } from './db.ts';
import { createServer } from './server.ts';

async function main(): Promise<void> {
  const server = createServer();
  await server.connect(new StdioServerTransport());
  console.error('[infinitum-core-mcp] conectado via stdio');
  // O cliente fecha o stdin ao encerrar a sessão: devolve as conexões ao Neon (compute dorme antes).
  process.stdin.on('close', () => {
    void closePool().finally(() => process.exit(0));
  });
}

main().catch((e: unknown) => {
  console.error('[infinitum-core-mcp] falha fatal:', e);
  process.exit(1);
});
