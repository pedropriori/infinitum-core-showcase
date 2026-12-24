// Leitura do transcript JSONL do cliente — a única fonte que um hook tem sobre o que aconteceu na
// sessão (um hook é um processo à parte: não enxerga o MCP nem a conversa).
//
// Um leitor por formato (harness.config.json clients.<c>.transcript), a mesma contagem para todos.
// Claude Code, verificado ao vivo (2.x, Windows, 2026-09-13 e 2026-09-24): uma linha JSON por
// evento; tool_use em message.content[] como {type:'tool_use', name, input}; turno do usuário é
// type:'user' cujo content não é só tool_result; uma resposta do modelo pode vir em várias linhas
// com o mesmo message.id e o mesmo usage (conta uma vez). Codex: ver codexItems. Se o formato mudar,
// as contagens zeram e os gates liberam (fail-open) — nunca travam a sessão.
import { existsSync, readFileSync } from 'node:fs';
import { ID_REF, SHORT_ID_LENGTH } from '../harness/ids.ts';
import type { TranscriptFormat } from './config.ts';

export type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
export type JsonObject = { [k: string]: Json };

export function isObject(v: unknown): v is JsonObject {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

export function str(v: unknown): string | null {
  return typeof v === 'string' ? v : null;
}

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}

export interface UsageTotals {
  calls: number;
  input: number;
  cache_read: number;
  cache_write_5m: number;
  cache_write_1h: number;
  output: number;
}

export interface ModelUsage extends UsageTotals {
  // Totais por modelo continuam compatíveis; esforço ausente não herda o turno anterior.
  efforts?: Record<string, UsageTotals>;
}

export interface TranscriptSummary {
  userTurns: number;
  coreToolsUsed: string[];
  getContextSlugs: string[];
  claimedTaskIds: string[];
  // update_task e checkpoint.task_updates (ids completos)
  updatedTaskIds: string[];
  // Trabalho explicitamente vinculado e confirmado; leitura nunca estabelece vínculo.
  touchedTaskIds: string[];
  taskEvents: TaskEvent[];
  diagnostics: string[];
  // checkpoints com o conversation_id desta conversa (os únicos que contam para o G1)
  checkpoints: number;
  // checkpoints chamados sem o conversation_id desta conversa (gravam em outra linha)
  foreignCheckpoints: number;
  turnsSinceCheckpoint: number;
  // escritas no Core e commits depois do último checkpoint válido
  significantSinceCheckpoint: string[];
  filesSinceCheckpoint: number;
  // escritas no Core na conversa inteira, por tool curta: fonte do facts.core_writes quando o
  // PostToolUse do cliente não vê a tool (Codex chama o MCP de dentro do exec, com outro nome)
  coreWrites: Record<string, number>;
  usage: Record<string, ModelUsage>;
  lastContext: number;
  maxContext: number;
  sessionId: string | null;
  cwd: string | null;
}

// Conteúdo que o cliente injeta como se fosse do usuário (corpo de skill, lembretes de sistema,
// notificações) não é um turno de trabalho.
function isInjected(text: string): boolean {
  return text.startsWith('Base directory for this skill:') || /^<(system-reminder|command-name|task-notification|local-command)/.test(text);
}

function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter(isObject)
    .filter((b) => b.type === 'text')
    .map((b) => str(b.text) ?? '')
    .join('\n');
}

export const COMMIT_COMMAND = /\bgit\s+(-C\s+\S+\s+)?commit\b/;
export const FILE_WRITE_TOOLS = ['Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'apply_patch'];
const TASK_REF = /\(([0-9a-f]{8}(?:-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})?)\)/g;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// As tools aceitam e devolvem id curto (harness/ids.ts): entrada e resposta casam por prefixo.
function sameId(a: unknown, b: string): boolean {
  if (typeof a !== 'string' || a.length < SHORT_ID_LENGTH) return false;
  const [x, y] = [a.toLowerCase(), b.toLowerCase()];
  return x.startsWith(y) || y.startsWith(x);
}
// Attribution exige invocação direta e saída do git, não só texto/exit code da shell.
// Scripts/wrappers ambíguos ficam sem atribuição. COMMIT_COMMAND continua sendo o probe do G4.
const DIRECT_COMMIT = /^\s*(?:cd\s+(?:"[^"]+"|'[^']+'|[^\s;&|]+)\s*&&\s*)?(git\s+(?:-C\s+(?:"[^"]+"|'[^']+'|\S+)\s+)?commit\b)/;
const COMMIT_OUTPUT = /^\[[^\]\r\n]+ [0-9a-f]{7,40}\](?:\s|$)/m;

function directCommitCommand(command: string): string | null {
  const match = DIRECT_COMMIT.exec(command);
  if (!match?.[1]) return null;
  const invocation = command.slice(match[0].length - match[1].length);
  let quote: string | null = null;
  for (let i = 0; i < invocation.length; i += 1) {
    const c = invocation[i];
    if ((c === '\\' || c === '`') && quote !== "'") { i += 1; continue; }
    if (c === quote) quote = null;
    else if (!quote && (c === "'" || c === '"')) quote = c;
    else if (!quote && (c === ';' || c === '&' || c === '|' || c === '\n' || c === '\r')) return null;
  }
  return quote === null ? invocation : null;
}

export interface TaskEvent {
  taskId: string;
  kind: 'work' | 'update';
  sequence: number;
  startedSequence: number;
  startedAt?: number;
  completedAt?: number;
  evidence: string;
}

// Ids de task citados numa mensagem de commit: entre parênteses, numa linha que fala de task
// (convenção dos commits: 'Task: «título»'). Hash de commit solto não conta.
export function taskIdsInCommit(command: string): string[] {
  return command
    .split(/\r?\n/)
    .filter((line) => /\btasks?\b/i.test(line))
    .flatMap((line) => [...line.matchAll(TASK_REF)].map((m) => m[1] ?? ''))
    .filter((id) => id !== '');
}

// Prefixo só casa com UUID inequívoco; sem UUID inteiro na conversa, os prefixos se comparam pelos
// 8 primeiros. A última atualização tem de ser posterior ao trabalho.
export function pendingTaskWork(t: Pick<TranscriptSummary, 'taskEvents'>): TaskEvent[] {
  const fullIds = [...new Set(t.taskEvents.map((e) => e.taskId.toLowerCase()).filter((id) => UUID.test(id)))];
  const work = new Map<string, TaskEvent>();
  const updates: TaskEvent[] = [];
  for (const event of t.taskEvents) {
    const ref = event.taskId.toLowerCase();
    const short = !UUID.test(ref);
    const matches = fullIds.filter((id) => id.startsWith(ref));
    if (short && matches.length > 1) continue; // ambíguo: fail-open
    const id = short ? matches[0] ?? ref.slice(0, SHORT_ID_LENGTH) : ref;
    const canonical = { ...event, taskId: id };
    if (event.kind === 'update') updates.push(canonical);
    else {
      const previous = work.get(id);
      if (!previous || event.sequence > previous.sequence) work.set(id, canonical);
    }
  }
  // Update iniciado antes de uma escrita não a cobre, mesmo se seu retorno chegar depois.
  return [...work.values()].filter((w) => !updates.some((u) => u.taskId === w.taskId &&
    (u.startedAt !== undefined && w.completedAt !== undefined ? u.startedAt > w.completedAt : u.startedSequence > w.sequence)));
}

export function tasksWithoutUpdate(t: Pick<TranscriptSummary, 'taskEvents'>): string[] {
  return pendingTaskWork(t).map((e) => e.taskId);
}

export function taskWarningKeys(t: Pick<TranscriptSummary, 'taskEvents'>): string[] {
  return pendingTaskWork(t).map((e) => `${e.taskId}:${e.sequence}`);
}

export interface ParseOptions {
  coreToolPrefix: string;
  coreWriteTools: string[];
  conversationId: string;
}

export function emptySummary(): TranscriptSummary {
  return {
    userTurns: 0,
    coreToolsUsed: [],
    getContextSlugs: [],
    claimedTaskIds: [],
    updatedTaskIds: [],
    touchedTaskIds: [],
    taskEvents: [],
    diagnostics: [],
    checkpoints: 0,
    foreignCheckpoints: 0,
    turnsSinceCheckpoint: 0,
    significantSinceCheckpoint: [],
    filesSinceCheckpoint: 0,
    coreWrites: {},
    usage: {},
    lastContext: 0,
    maxContext: 0,
    sessionId: null,
    cwd: null,
  };
}

// O cliente passa o caminho nativo da máquina; um caminho MSYS (/c/Users/…) só aparece em teste
// manual no Git Bash — aceitar os dois para o teste não mentir sobre o comportamento real.
export function resolveTranscriptPath(p: string | null): string | null {
  if (!p) return null;
  if (existsSync(p)) return p;
  const m = /^\/([a-zA-Z])\/(.*)$/.exec(p);
  if (m?.[1] && m[2] !== undefined) {
    const win = `${m[1].toUpperCase()}:/${m[2]}`;
    if (existsSync(win)) return win;
  }
  return null;
}

// ─────────────────────────── itens normalizados ───────────────────────────
// Cada cliente grava o transcript num formato; o leitor de cada um devolve a mesma sequência de itens e
// a contagem (turnos, ferramentas do Core, checkpoints, uso) é uma só.
export interface UsageItem {
  model: string;
  effort: string;
  input: number;
  cache_read: number;
  cache_write_5m: number;
  cache_write_1h: number;
  output: number;
}

export type TranscriptItem =
  | { kind: 'meta'; sessionId: string | null; cwd: string | null }
  | { kind: 'user'; text: string }
  | { kind: 'usage'; usage: UsageItem }
  | { kind: 'tool'; name: string; input: JsonObject; id?: string; result?: ToolResult; startedAt?: number; completedAt?: number }
  | { kind: 'result'; id: string; result: ToolResult };

export interface ToolResult {
  status: 'success' | 'failure' | 'unknown';
  data: JsonObject | null;
  output?: string;
}

// O envelope MCP pode estar em tool_result.content (Claude) ou item.result (Codex).
// Texto de erro codificado pelo Core não é sucesso mesmo quando o transporte completou.
function toolResult(value: unknown, failed = false): ToolResult {
  if (failed) return { status: 'failure', data: null };
  if (typeof value === 'string') {
    if (/^\s*\[[A-Z][A-Z0-9_]+\]/.test(value)) return { status: 'failure', data: null };
    try {
      const parsed: unknown = JSON.parse(value);
      return toolResult(parsed);
    } catch {
      return { status: 'unknown', data: null, output: value };
    }
  }
  if (Array.isArray(value)) {
    const texts = value.filter(isObject).filter((b) => b.type === 'text').map((b) => str(b.text) ?? '');
    return toolResult(texts.join('\n'));
  }
  if (!isObject(value)) return { status: 'unknown', data: null };
  if (value.isError === true || value.is_error === true || value.error != null || value.refused === true) {
    return { status: 'failure', data: null };
  }
  if (isObject(value.structuredContent)) return toolResult(value.structuredContent);
  if ('content' in value) {
    const decoded = toolResult(value.content);
    return decoded.status === 'unknown'
      ? { ...decoded, status: 'success' } : decoded;
  }
  return { status: 'success', data: value };
}

function addUsage(summary: TranscriptSummary, u: UsageItem): void {
  const m = (summary.usage[u.model] ??= { calls: 0, input: 0, cache_read: 0, cache_write_5m: 0, cache_write_1h: 0, output: 0 });
  const efforts = (m.efforts ??= {});
  const e = (efforts[u.effort] ??= { calls: 0, input: 0, cache_read: 0, cache_write_5m: 0, cache_write_1h: 0, output: 0 });
  for (const total of [m, e]) {
    total.calls += 1;
    total.input += u.input;
    total.cache_read += u.cache_read;
    total.cache_write_5m += u.cache_write_5m;
    total.cache_write_1h += u.cache_write_1h;
    total.output += u.output;
  }
  const ctx = u.input + u.cache_read + u.cache_write_5m + u.cache_write_1h;
  summary.lastContext = ctx;
  summary.maxContext = Math.max(summary.maxContext, ctx);
}

function jsonLines(text: string): JsonObject[] {
  const out: JsonObject[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let o: unknown;
    try {
      o = JSON.parse(line);
    } catch {
      continue; // linha cortada no meio de uma escrita: ignora (fail-open)
    }
    if (isObject(o)) out.push(o);
  }
  return out;
}

// ─────────────────────────── Claude Code ───────────────────────────
export function claudeItems(text: string): TranscriptItem[] {
  const items: TranscriptItem[] = [];
  const seenMessages = new Set<string>();
  for (const o of jsonLines(text)) {
    items.push({ kind: 'meta', sessionId: str(o.sessionId), cwd: str(o.cwd) });
    if (o.isSidechain === true) continue; // subagente: o trabalho dele não é turno desta conversa
    const msg = o.message;
    if (!isObject(msg)) continue;
    const content = msg.content;

    if (o.type === 'user') {
      const blocks = Array.isArray(content) ? content : [];
      for (const b of blocks) {
        if (!isObject(b) || b.type !== 'tool_result') continue;
        const id = str(b.tool_use_id);
        if (id) items.push({ kind: 'result', id, result: toolResult(b) });
      }
      if (blocks.length > 0 && blocks.every((b) => isObject(b) && b.type === 'tool_result')) continue;
      const t = textOf(content).trim();
      if (!t || isInjected(t)) continue;
      items.push({ kind: 'user', text: t });
      continue;
    }

    if (o.type !== 'assistant') continue;
    const id = str(msg.id);
    const model = str(msg.model);
    const u = msg.usage;
    if (isObject(u) && model && model !== '<synthetic>' && !(id && seenMessages.has(id))) {
      if (id) seenMessages.add(id);
      const write = num(u.cache_creation_input_tokens);
      const detail = isObject(u.cache_creation) ? u.cache_creation : null;
      // Sem o detalhe por TTL, trata toda escrita como 5 min (o mais barato): custo nunca inflado.
      items.push({
        kind: 'usage',
        usage: {
          model,
          effort: str(o.perTurnEffort) || str(o.effort) || 'unknown',
          input: num(u.input_tokens),
          cache_read: num(u.cache_read_input_tokens),
          cache_write_5m: detail ? num(detail.ephemeral_5m_input_tokens) : write,
          cache_write_1h: detail ? num(detail.ephemeral_1h_input_tokens) : 0,
          output: num(u.output_tokens),
        },
      });
    }
    if (!Array.isArray(content)) continue;
    for (const b of content) {
      if (!isObject(b) || b.type !== 'tool_use') continue;
      const name = str(b.name);
      const toolId = str(b.id);
      if (name) items.push({ kind: 'tool', name, input: isObject(b.input) ? b.input : {}, ...(toolId ? { id: toolId } : {}) });
    }
  }
  return items;
}

// ─────────────────────────── Codex ───────────────────────────
// Forma verificada ao vivo (Codex CLI 0.158, Windows, 2026-09-25, rollout-*.jsonl em ~/.codex/sessions):
// {type, payload}. session_meta traz session_id e cwd; turn_context traz o modelo do turno;
// token_usage_record traz o uso por resposta (response_id; input_tokens INCLUI cached_input_tokens,
// semântica da OpenAI); event_msg/item_completed traz os itens já resolvidos — UserMessage (turno do
// humano) e CommandExecution (command em array) vistos ao vivo; FileChange e McpToolCall pelo mesmo
// padrão, ainda não vistos. As ferramentas vêm dos itens e não dos response_item porque o modelo pode
// chamar tudo por dentro do 'exec' (code mode, JavaScript) — o item resolvido é o mesmo nos dois modos.
export const CODEX_SHELL_TOOL = 'Bash';
export const CODEX_PATCH_TOOL = 'apply_patch';
// Modelo desconhecido: o uso fica gravado, o custo não é calculado (sem preço para ele).
export const CODEX_UNKNOWN_MODEL = 'codex-unknown';

function key(s: string | null): string {
  return (s ?? '').replace(/[_-]/g, '').toLowerCase();
}

function jsonArg(v: unknown): JsonObject {
  if (isObject(v)) return v;
  if (typeof v !== 'string') return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(v);
  } catch {
    return {}; // argumento que não é JSON: nada a contar
  }
  return isObject(parsed) ? parsed : {};
}

export function commandText(v: unknown): string | null {
  if (typeof v === 'string') return v;
  if (!Array.isArray(v)) return null;
  const parts = v.filter((p): p is string => typeof p === 'string');
  // [shell, '-Command'|'-c'|'-lc', '<script>']: o script vem depois da flag; sem ela, o comando é a lista inteira
  const flag = parts.findIndex((p) => /^-(Command|c|lc)$/i.test(p));
  return flag >= 0 ? parts.slice(flag + 1).join(' ') : parts.join(' ');
}

function codexToolItem(item: JsonObject): TranscriptItem | null {
  const failed = item.error != null || ['failed', 'refused', 'denied'].includes(str(item.status) ?? '');
  switch (key(str(item.type))) {
    case 'commandexecution': {
      const command = commandText(item.command);
      const exit = item.exit_code;
      const result: ToolResult = { status: failed || (typeof exit === 'number' && exit !== 0) ? 'failure' : exit === 0 ? 'success' : 'unknown', data: null, output: str(item.aggregated_output) ?? str(item.stdout) ?? '' };
      return command ? { kind: 'tool', name: CODEX_SHELL_TOOL, input: { command }, result } : null;
    }
    case 'filechange':
      return { kind: 'tool', name: CODEX_PATCH_TOOL, input: {}, result: { status: failed ? 'failure' : item.status === 'completed' ? 'success' : 'unknown', data: null } };
    case 'mcptoolcall': {
      const inv = isObject(item.invocation) ? item.invocation : item;
      const server = str(inv.server);
      const tool = str(inv.tool);
      return server && tool ? { kind: 'tool', name: `mcp__${server}__${tool}`, input: jsonArg(inv.arguments), result: toolResult(item.result, failed) } : null;
    }
    default:
      return null;
  }
}

function codexUsage(model: string, effort: string, u: JsonObject): UsageItem {
  const total = num(u.input_tokens);
  const cached = num(u.cached_input_tokens);
  const write = num(u.cache_write_input_tokens);
  return { model, effort, input: Math.max(0, total - cached - write), cache_read: cached, cache_write_5m: write, cache_write_1h: 0, output: num(u.output_tokens) };
}

export function codexItems(text: string): TranscriptItem[] {
  const items: TranscriptItem[] = [];
  const counts: TranscriptItem[] = []; // uso de token_count: só vale se não houver token_usage_record
  const seenResponses = new Set<string>();
  const seenItems = new Set<string>();
  let model = CODEX_UNKNOWN_MODEL;
  let effort = 'unknown';
  let hasRecords = false;
  for (const o of jsonLines(text)) {
    const p = isObject(o.payload) ? o.payload : null;
    if (!p) continue;
    if (o.type === 'session_meta') {
      items.push({ kind: 'meta', sessionId: str(p.session_id) ?? str(p.id), cwd: str(p.cwd) });
    } else if (o.type === 'turn_context') {
      model = str(p.model) ?? model;
      // CLI e Desktop usam effort; reasoning_effort aparece em outras versões do rollout.
      effort = str(p.reasoning_effort) || str(p.effort) || 'unknown';
    } else if (o.type === 'token_usage_record') {
      hasRecords = true;
      const id = str(p.response_id);
      if ((id && seenResponses.has(id)) || !isObject(p.usage)) continue;
      if (id) seenResponses.add(id);
      items.push({ kind: 'usage', usage: codexUsage(model, effort, p.usage) });
    } else if (o.type === 'event_msg') {
      const info = p.info;
      if (p.type === 'token_count' && isObject(info) && isObject(info.last_token_usage)) {
        counts.push({ kind: 'usage', usage: codexUsage(model, effort, info.last_token_usage) });
        continue;
      }
      const item = p.item;
      if (p.type !== 'item_completed' || !isObject(item)) continue;
      const itemId = str(item.id);
      if (itemId && seenItems.has(itemId)) continue;
      if (itemId) seenItems.add(itemId);
      if (key(str(item.type)) === 'usermessage') {
        items.push({ kind: 'user', text: textOf(item.content).trim() });
        continue;
      }
      const tool = codexToolItem(item);
      if (tool?.kind === 'tool') {
        const completedAt = Date.parse(str(o.timestamp) ?? '');
        const duration = isObject(item.duration) ? item.duration : null;
        // Formato real Codex: duração do item em segundos/nanos. Detecta retorno tardio de update.
        const elapsed = duration && typeof duration.secs === 'number' && typeof duration.nanos === 'number'
          ? duration.secs * 1000 + duration.nanos / 1e6 : null;
        items.push(Number.isFinite(completedAt)
          ? { ...tool, completedAt, ...(elapsed !== null && elapsed >= 0 ? { startedAt: completedAt - elapsed } : {}) } : tool);
      }
    }
  }
  return hasRecords ? items : [...items, ...counts];
}

// ─────────────────────────── contagem comum ───────────────────────────
export function summarize(items: TranscriptItem[], opts: ParseOptions): TranscriptSummary {
  const s = emptySummary();
  const markChange = (what: string): void => {
    if (!s.significantSinceCheckpoint.includes(what)) s.significantSinceCheckpoint.push(what);
  };
  const active = new Map<string, { sequence: number; completedAt?: number }>();
  const pending = new Map<string, { call: Extract<TranscriptItem, { kind: 'tool' }>; startedSequence: number }>();
  const resolved = new Set<string>();
  const resultIds = new Set(items.filter((it) => it.kind === 'result').map((it) => it.id));
  const diagnostic = (text: string): void => {
    if (!s.diagnostics.includes(text)) s.diagnostics.push(text);
  };
  const taskEvent = (id: string, kind: TaskEvent['kind'], sequence: number, startedSequence: number, evidence: string, timing: { startedAt?: number; completedAt?: number }): void => {
    const ids = kind === 'work' ? s.touchedTaskIds : s.updatedTaskIds;
    if (!ids.includes(id)) ids.push(id);
    s.taskEvents.push({ taskId: id, kind, sequence, startedSequence, evidence, ...timing });
  };
  const processTool = (it: Extract<TranscriptItem, { kind: 'tool' }>, result: ToolResult, sequence: number, startedSequence = sequence): void => {
    const { name, input } = it;
    const timing = { ...(it.startedAt !== undefined ? { startedAt: it.startedAt } : {}), ...(it.completedAt !== undefined ? { completedAt: it.completedAt } : {}) };
    const success = result.status === 'success';
    const command = str(input.command);
    const commitCommand = command !== null ? directCommitCommand(command) : null;
    const commit = commitCommand !== null;
    const commitObserved = command !== null && COMMIT_COMMAND.test(command);
    const commitProven = commitObserved && success && COMMIT_OUTPUT.test(result.output ?? '');
    if (FILE_WRITE_TOOLS.includes(name) || commitObserved) {
      // Conserva G1 checkpoint para escritas observadas de formato antigo/desconhecido.
      if (result.status !== 'failure') {
        if (FILE_WRITE_TOOLS.includes(name)) s.filesSinceCheckpoint += 1;
        if (commitProven || (commit && result.status === 'unknown')) markChange('commit');
      }
      const confirmedWork = FILE_WRITE_TOOLS.includes(name) ? success : commit && commitProven;
      if (confirmedWork) {
        const refs = commit ? taskIdsInCommit(commitCommand) : [];
        const bound = [...active].filter(([, claimed]) => it.startedAt !== undefined && claimed.completedAt !== undefined
          ? claimed.completedAt < it.startedAt : claimed.sequence < startedSequence).map(([id]) => id);
        if (refs.length) {
          for (const id of refs) taskEvent(id, 'work', sequence, startedSequence, 'commit executado com referência explícita', timing);
        } else if (bound.length === 1) {
          for (const id of bound) taskEvent(id, 'work', sequence, startedSequence, `${commit ? 'commit' : name} confirmado sob claim único`, timing);
        } else if (bound.length > 1) {
          diagnostic(`${name}: múltiplas tasks assumidas; trabalho sem atribuição`);
        }
      } else if (result.status === 'unknown' || (success && commitObserved)) {
        diagnostic(`${name}: resultado desconhecido; trabalho sem atribuição`);
      }
    }
    if (command && COMMIT_COMMAND.test(command) && !commit) diagnostic(`${name}: possível commit em script; atribuição ambígua`);
    if (!name.startsWith(opts.coreToolPrefix)) return;
    const short = name.slice(opts.coreToolPrefix.length);
    if (!s.coreToolsUsed.includes(short)) s.coreToolsUsed.push(short);
    if (short === 'get_context') {
      // get_context recusado (slug inexistente) não é projeto: o G1 sugeriria um slug que o checkpoint recusa
      const slug = str(input.project_slug);
      if (slug && result.status !== 'failure' && !s.getContextSlugs.includes(slug)) s.getContextSlugs.push(slug);
    }
    if (!opts.coreWriteTools.includes(short) && short !== 'checkpoint') return; // leitura não vincula
    const data = result.data;
    const taskId = str(input.task_id);
    const validId = taskId !== null && ID_REF.test(taskId);
    const confirmed = success && data !== null && (
      short === 'claim_task' ? validId && data.claimed === true && isObject(data.task) && sameId(data.task.id, taskId) :
      short === 'update_task' ? validId && sameId(data.id, taskId) :
      // compacto: {session, outcome, …}; verbose (formato antigo): session_id + checkpoint_at
      short === 'checkpoint' ? ID_REF.test(str(data.session) ?? '') || (UUID.test(str(data.session_id) ?? '') && typeof data.checkpoint_at === 'string') : true
    );
    if (!confirmed) {
      diagnostic(`${short}: ${data?.claimed === false ? 'claimed:false' : result.status === 'failure' ? 'falhou/recusado' : 'resultado não confirmado'}; sem trabalho ou quitação`);
      return;
    }
    if (short === 'checkpoint') {
      // Só os itens confirmados pelo retorno atômico quitam progresso.
      const updates = Array.isArray(input.task_updates) ? input.task_updates : [];
      const returned = Array.isArray(data.task_updates) ? data.task_updates : [];
      for (const u of updates) {
        const id = isObject(u) ? str(u.task_id) : null;
        if (id && ID_REF.test(id) && returned.some((r) => isObject(r) && sameId(r.id, id))) {
          taskEvent(id, 'update', sequence, startedSequence, 'checkpoint.task_updates confirmado', timing);
          if (isObject(u) && (u.status === 'done' || u.status === 'cancelled')) active.delete(id);
        }
      }
      // A resposta compacta não ecoa a conversa: o servidor grava na conversa do input.
      if (str(input.conversation_id) === opts.conversationId && (data.conversation_id === undefined || data.conversation_id === opts.conversationId)) {
        s.checkpoints += 1;
        s.turnsSinceCheckpoint = 0;
        s.significantSinceCheckpoint = [];
        s.filesSinceCheckpoint = 0;
      } else {
        s.foreignCheckpoints += 1;
      }
      return;
    }
    // claim gravado para outra conversa (conversation_id explícito e diferente): a task é dela, não desta sessão
    const claimConversation = short === 'claim_task' ? str(input.conversation_id) : null;
    if (claimConversation !== null && claimConversation !== opts.conversationId) {
      diagnostic('claim_task: gravado para outra conversa; sem trabalho nesta sessão');
      return;
    }
    markChange(short);
    s.coreWrites[short] = (s.coreWrites[short] ?? 0) + 1;
    if (short === 'claim_task' && taskId) {
      s.claimedTaskIds.push(taskId);
      active.set(taskId, { sequence, ...('completedAt' in timing ? { completedAt: timing.completedAt } : {}) });
      taskEvent(taskId, 'work', sequence, startedSequence, 'claim_task confirmado (claimed:true)', timing);
    } else if (short === 'update_task' && taskId) {
      taskEvent(taskId, 'update', sequence, startedSequence, 'update_task confirmado', timing);
      if (data.status === 'done' || data.status === 'cancelled') active.delete(taskId);
    }
  };

  for (const [sequence, it] of items.entries()) {
    if (it.kind === 'meta') {
      s.sessionId ??= it.sessionId;
      s.cwd ??= it.cwd;
      continue;
    }
    if (it.kind === 'user') {
      s.userTurns += 1;
      s.turnsSinceCheckpoint += 1;
      continue;
    }
    if (it.kind === 'usage') {
      addUsage(s, it.usage);
      continue;
    }
    if (it.kind === 'result') {
      const call = pending.get(it.id);
      if (call && !resolved.has(it.id)) {
        resolved.add(it.id);
        pending.delete(it.id);
        processTool(call.call, it.result, sequence, call.startedSequence);
      }
    } else if (it.id) {
      if (!resolved.has(it.id)) {
        if (resultIds.has(it.id)) pending.set(it.id, { call: it, startedSequence: sequence });
        else {
          resolved.add(it.id);
          processTool(it, { status: 'unknown', data: null }, sequence);
        }
      }
    } else {
      processTool(it, it.result ?? { status: 'unknown', data: null }, sequence);
    }
  }
  return s;
}

const READERS: Record<TranscriptFormat, (text: string) => TranscriptItem[]> = { claude: claudeItems, codex: codexItems };

export function parseTranscriptText(text: string, opts: ParseOptions, format: TranscriptFormat): TranscriptSummary {
  return summarize(READERS[format](text), opts);
}

export function parseTranscript(transcriptPath: string | null, opts: ParseOptions, format: TranscriptFormat): TranscriptSummary {
  const resolved = resolveTranscriptPath(transcriptPath);
  if (!resolved) return emptySummary();
  return parseTranscriptText(readFileSync(resolved, 'utf8'), opts, format);
}

// Texto das mensagens do usuário (sem conteúdo injetado pelo cliente), para o G9 conferir uma citação.
// null = transcript ausente ou ilegível: quem chama decide (o G9 nega).
export function userMessages(transcriptPath: string | null, format: TranscriptFormat): string[] | null {
  const resolved = resolveTranscriptPath(transcriptPath);
  if (!resolved) return null;
  return READERS[format](readFileSync(resolved, 'utf8')).flatMap((it) => (it.kind === 'user' ? [it.text] : []));
}
