// Adaptadores finos (HARNESS-SPEC-v0.2 §3): JSON nativo do cliente → evento canônico, e resultado
// canônico → JSON que o cliente entende. A política não mora aqui; só a tradução.
import type { CanonicalEvent, ClientConfig } from './config.ts';
import type { ToolCall } from './gates.ts';
import { isObject, str, type Json } from './transcript.ts';

export interface HookEvent {
  event: CanonicalEvent;
  native: string;
  client: string;
  conversationId: string;
  transcriptPath: string | null;
  cwd: string;
  tool: ToolCall | null;
  toolResponse: Json;
  toolFailed: boolean;
  stopActive: boolean;
  source: string | null;
  // texto do prompt no prompt.submit (Claude: user_prompt ou prompt; Codex: prompt)
  prompt: string | null;
}

export type HookResult =
  | { kind: 'none' }
  | { kind: 'context'; text: string }
  | { kind: 'tool'; verdict: 'ask' | 'deny'; message: string }
  | { kind: 'block'; message: string };

// Eventos nativos que chegam como falha de ferramenta (o canônico é o mesmo tool.after).
const FAILURE_EVENTS = new Set(['PostToolUseFailure']);

export function normalize(client: string, clientCfg: ClientConfig, native: string, raw: unknown): HookEvent {
  const mapped = clientCfg.events[native];
  if (!mapped) throw new Error(`evento '${native}' não mapeado para o cliente '${client}' em harness.config.json`);
  const input = isObject(raw) ? raw : {};
  const conversationId = str(input.session_id);
  if (!conversationId) throw new Error('entrada do hook sem session_id');
  const cwd = str(input.cwd) ?? process.cwd();
  const toolName = str(input.tool_name);
  return {
    event: mapped.canonical,
    native,
    client,
    conversationId,
    transcriptPath: str(input.transcript_path),
    cwd,
    tool: toolName ? { name: toolName, input: isObject(input.tool_input) ? input.tool_input : {}, cwd } : null,
    toolResponse: input.tool_response ?? input.error ?? null,
    toolFailed: FAILURE_EVENTS.has(native),
    stopActive: input.stop_hook_active === true,
    source: str(input.source),
    prompt: str(input.user_prompt) ?? str(input.prompt),
  };
}

// Claude Code: formatos verificados ao vivo — Stop com {decision:'block', reason} (session-gate,
// 2026-09-24); SessionStart e PreToolUse com hookSpecificOutput (docs de hooks, 2026-09).
export function renderClaude(ev: HookEvent, result: HookResult): string {
  switch (result.kind) {
    case 'none':
      return '{}';
    case 'context':
      return JSON.stringify({ hookSpecificOutput: { hookEventName: ev.native, additionalContext: result.text } });
    case 'tool':
      return JSON.stringify({
        hookSpecificOutput: { hookEventName: ev.native, permissionDecision: result.verdict, permissionDecisionReason: result.message },
      });
    case 'block':
      return JSON.stringify({ decision: 'block', reason: result.message });
  }
}

// Codex: formato da doc de hooks (learn.chatgpt.com/docs/hooks, 2026-09), ainda não visto ao vivo.
// SessionStart injeta o stdout em texto puro como contexto de developer (a linha de abertura não
// pode parecer JSON). PreToolUse só nega (não há 'ask'): o G5 'ask' vira deny com o pedido ao humano.
// Stop continua com {decision:'block', reason}, igual ao Claude. No UserPromptSubmit a doc não garante
// que o reason apareça na tela: vai também em systemMessage (aviso visível na interface).
export const CODEX_ASK_SUFFIX =
  ' O Codex não tem "perguntar" no hook: pare, descreva ao humano o comando e o motivo, e deixe que ele rode ou autorize no chat antes de tentar outro caminho.';

export function renderCodex(ev: HookEvent, result: HookResult): string {
  switch (result.kind) {
    case 'none':
      return '{}';
    case 'context':
      return ev.native === 'SessionStart'
        ? `Infinitum Core (infinitum-hook, contexto de início)\n\n${result.text}`
        : JSON.stringify({ hookSpecificOutput: { hookEventName: ev.native, additionalContext: result.text } });
    case 'tool':
      return JSON.stringify({
        hookSpecificOutput: {
          hookEventName: ev.native,
          permissionDecision: 'deny',
          permissionDecisionReason: result.verdict === 'ask' ? `${result.message}${CODEX_ASK_SUFFIX}` : result.message,
        },
      });
    case 'block':
      return JSON.stringify({
        decision: 'block',
        reason: result.message,
        ...(ev.event === 'prompt.submit' ? { systemMessage: result.message } : {}),
      });
  }
}

export const RENDERERS: Record<string, (ev: HookEvent, result: HookResult) => string> = {
  claude: renderClaude,
  codex: renderCodex,
};
