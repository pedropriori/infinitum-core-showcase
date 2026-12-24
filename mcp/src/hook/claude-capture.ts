// Leitor puro: nenhum logger, serviço, cópia de transcript ou limpeza é instalado.
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { CAPTURE_VERSION, sha256 } from './codex-capture.ts';
import type { Capture, CaptureEvent, Reference, Source } from './capture-contract.ts';
import type { Inventory } from './codex-capture.ts';
import { claudeItems } from './transcript.ts';

type Obj = Record<string, unknown>;
const obj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | null => typeof v === 'string' ? v : null;
function fail(code: string, message: string): never { throw new Error(`[${code}] ${message}`); }
function parse(bytes: Uint8Array, line: number): Obj {
  let value: unknown;
  try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
  catch { return fail('CAPTURE_JSON', `Linha ${line} inválida; preserve a fonte e revise o formato.`); }
  if (!obj(value) || !str(value.type)) return fail('CAPTURE_FORMAT', `Linha ${line} sem tipo; revise o adaptador.`);
  return value;
}

export interface ClaudeEvent extends CaptureEvent {
  block_index: number | null;
  parent_uuid: string | null;
  message_uuid: string | null;
  request_id: string | null;
  child_agent_id: string | null;
}
export interface ClaudeCapture extends Capture {
  agent_id: string | null;
  sidechain: boolean | null;
  events: ClaudeEvent[];
  usage_latest: Record<string, Reference>;
}
const known = new Set(['user', 'assistant', 'attachment', 'system', 'queue-operation', 'last-prompt', 'custom-title', 'agent-name', 'file-history-snapshot', 'file-history-delta', 'atis-latch', 'bridge-session', 'mode', 'permission-mode', 'cost-state', 'progress', 'summary']);
const blockTypes = new Set(['text', 'tool_use', 'tool_result']);
const privateTypes = new Set(['thinking', 'redacted_thinking', 'reasoning']);

export function collectClaude(raw: Buffer, source: Source, previous?: ClaudeCapture): ClaudeCapture {
  if (previous && (previous.version !== CAPTURE_VERSION || previous.source.path !== source.path || previous.source.machine !== source.machine)) return fail('CAPTURE_CURSOR', 'Fonte/versão mudou; faça replay explícito.');
  const offset = previous?.cursor.bytes ?? 0;
  if (raw.length < offset || (previous && sha256(raw.subarray(0, offset)) !== previous.cursor.prefix_sha256)) return fail('CAPTURE_REWRITTEN', 'Prefixo mudou; preserve o índice e faça replay explícito.');
  const events = [...(previous?.events ?? [])];
  const diagnostics = [...(previous?.diagnostics ?? [])];
  const diagnostic = (s: string): void => { if (!diagnostics.includes(s)) diagnostics.push(s); };
  const seen = new Map(events.map(e => [e.id, e]));
  let conversation = previous?.conversation_id ?? null;
  let version = previous?.client_version ?? null;
  let agent = previous?.agent_id ?? null;
  let sidechain = previous?.sidechain ?? null;
  const boot = [...(previous?.coverage.client_boot ?? [])];
  const usageLatest = { ...(previous?.usage_latest ?? {}) };
  let start = offset;
  let line = previous?.cursor.lines ?? 0;
  for (let end = offset; end < raw.length; end++) {
    if (raw[end] !== 10) continue;
    line++;
    const reference: Reference = { path: source.path, start, end: end + 1, line, sha256: sha256(raw.subarray(start, end + 1)) };
    const bytes = raw.subarray(start, end + 1);
    start = end + 1;
    if (!bytes.toString('utf8').trim()) continue;
    const r = parse(bytes, line);
    const session = str(r.sessionId);
    if (session && conversation && conversation !== session) return fail('CAPTURE_IDENTITY', `Sessão conflitante na linha ${line}; separe as fontes.`);
    conversation = session ?? conversation;
    const nextAgent = str(r.agentId);
    if (nextAgent && agent && nextAgent !== agent) return fail('CAPTURE_IDENTITY', `Agente conflitante na linha ${line}; separe as fontes.`);
    agent = nextAgent ?? agent;
    if (typeof r.isSidechain === 'boolean') {
      if (sidechain !== null && sidechain !== r.isSidechain) return fail('CAPTURE_IDENTITY', `Sidechain conflitante na linha ${line}; separe as fontes.`);
      sidechain = r.isSidechain;
    }
    if (str(r.version) && version && r.version !== version) diagnostic(`CLIENT_VERSION_CHANGED:line=${line}`);
    version = str(r.version) ?? version;
    const m = obj(r.message) ? r.message : null;
    const attachment = obj(r.attachment) ? r.attachment : null;
    const add = (kind: string, block: Obj | null, index: number | null, identity?: string): boolean => {
      const id = `claude:${conversation ?? 'unknown'}:${agent ?? 'main'}:${kind}:${identity ?? str(r.uuid) ?? `${reference.start}:${reference.sha256}`}:${index ?? ''}`;
      const prior = seen.get(id);
      if (prior) {
        const original = parse(raw.subarray(prior.reference.start, prior.reference.end), prior.reference.line);
        const oldMessage = obj(original.message) ? original.message : null;
        const old: unknown = kind === 'usage' ? oldMessage?.usage : prior.block_index !== null && Array.isArray(oldMessage?.content) ? oldMessage.content[prior.block_index] : original;
        const current = kind === 'usage' ? m?.usage : block ?? r;
        if (JSON.stringify(old) !== JSON.stringify(current)) diagnostic(`IDENTITY_CONFLICT:${id}:line=${line}`);
        return false;
      }
      const e: ClaudeEvent = {
        id, type: `claude:${kind}`, at: str(r.timestamp), turn_id: str(r.promptId), response_id: m ? str(m.id) : null,
        call_id: block ? str(block.id) ?? str(block.tool_use_id) : null,
        name: block ? str(block.name) : null, role: m ? str(m.role) : null,
        content: 'reference_only', truncation: /(?:tokens truncated|output truncated|body_truncated["\\]*\s*:\s*true)/i.test(JSON.stringify(block ?? r)) ? 'marker_observed' : 'unknown',
        result_status: block?.type === 'tool_result' ? (block.is_error === true ? 'error' : 'returned') : null,
        reference, block_index: index, parent_uuid: str(r.parentUuid), message_uuid: str(r.uuid), request_id: str(r.requestId),
        child_agent_id: block?.type === 'tool_result' && obj(r.toolUseResult) ? str(r.toolUseResult.agentId) : null,
      };
      events.push(e); seen.set(id, e); return true;
    };
    if (r.type === 'assistant' && m && obj(m.usage) && m.model !== '<synthetic>') {
      if (!str(m.id)) return fail('CAPTURE_USAGE', `Uso sem message.id na linha ${line}; revise a fonte.`);
      for (const key of ['input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens']) {
        const n = m.usage[key];
        if (n !== undefined && (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 0)) return fail('CAPTURE_USAGE', `Uso inválido na linha ${line}; revise a fonte.`);
      }
      if (m.usage.cache_creation !== undefined) {
        const detail = m.usage.cache_creation;
        if (!obj(detail)) return fail('CAPTURE_USAGE', `Detalhe de cache inválido na linha ${line}; revise a fonte.`);
        for (const key of ['ephemeral_5m_input_tokens', 'ephemeral_1h_input_tokens']) {
          const n = detail[key];
          if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 0) return fail('CAPTURE_USAGE', `TTL de cache inválido na linha ${line}; revise a fonte.`);
        }
        if (Number(detail.ephemeral_5m_input_tokens) + Number(detail.ephemeral_1h_input_tokens) !== (m.usage.cache_creation_input_tokens ?? 0)) return fail('CAPTURE_USAGE', `TTL de cache diverge do total na linha ${line}; revise a fonte.`);
      }
      if (typeof m.usage.input_tokens !== 'number' || typeof m.usage.output_tokens !== 'number' || !str(m.model)) return fail('CAPTURE_USAGE', `Uso incompleto na linha ${line}; revise a fonte.`);
      // Sidechains reais atualizam usage entre blocos da mesma resposta. Preserve cada
      // observação, mas some somente a última por message.id, nunca os blocos.
      const revision = `${String(m.id)}:${sha256(JSON.stringify(m.usage))}`;
      if (events.some(e => e.type === 'claude:usage' && e.response_id === m.id && !e.id.endsWith(`:${revision}:`))) diagnostic(`USAGE_REVISED:${String(m.id)}`);
      add('usage', null, null, revision);
      usageLatest[String(m.id)] = reference;
    }
    if (m && (r.type === 'user' || r.type === 'assistant')) {
      if (typeof m.content === 'string') add('text', null, null);
      else if (Array.isArray(m.content)) m.content.forEach((b: unknown, index: number) => {
        if (!obj(b)) return fail('CAPTURE_FORMAT', `Bloco inválido na linha ${line}; revise o adaptador.`);
        const type = str(b.type) ?? 'unknown';
        if (privateTypes.has(type)) return;
        if (!blockTypes.has(type)) diagnostic(`UNSUPPORTED_BLOCK:${type}:line=${line}`);
        if ((type === 'tool_use' && !str(b.id)) || (type === 'tool_result' && !str(b.tool_use_id))) diagnostic(`TOOL_ID_MISSING:line=${line}:block=${index}`);
        add(type, b, index);
      });
      else diagnostic(`CONTENT_MISSING:line=${line}`);
    } else {
      const added = add(String(r.type), null, null);
      if (!known.has(String(r.type))) diagnostic(`UNSUPPORTED:${String(r.type)}:line=${line}`);
      if (added && attachment && (attachment.hookEvent === 'SessionStart') &&
        ['hook_success', 'hook_additional_context'].includes(String(attachment.type)) &&
        /infinitum-hook/.test(JSON.stringify(attachment))) boot.push(reference);
    }
  }
  if (!conversation) diagnostic('SESSION_ID_MISSING');
  if (sidechain && !agent) diagnostic('AGENT_ID_MISSING');
  // O hook exclui sidechains por desenho; aqui cada arquivo de agente é uma fonte separada.
  // Reusar a semântica de uso sem somá-lo novamente à conversa pai.
  const usageText = Object.values(usageLatest).map(ref => {
    const r = parse(raw.subarray(ref.start, ref.end), ref.line);
    return JSON.stringify({ ...r, isSidechain: false });
  }).join('\n');
  const usage = { calls: 0, input: 0, cached_input: 0, output: 0 };
  for (const item of claudeItems(usageText)) {
    if (item.kind !== 'usage') continue;
    usage.calls++; usage.input += item.usage.input + item.usage.cache_read + item.usage.cache_write_5m + item.usage.cache_write_1h;
    usage.cached_input += item.usage.cache_read; usage.output += item.usage.output;
  }
  if (!usage.calls) diagnostic('USAGE_WITH_MESSAGE_ID_MISSING');
  return { version: CAPTURE_VERSION, source, conversation_id: conversation, client_version: version, originator: 'claude-code', agent_id: agent, sidechain,
    state: 'unknown', cursor: { bytes: start, lines: line, prefix_sha256: sha256(raw.subarray(0, start)) }, events, diagnostics, usage_latest: usageLatest,
    pending_bytes: raw.length - start, new_events: events.length - (previous?.events.length ?? 0), usage,
    coverage: { generated_boot: 'not_captured', wire_requests: 'not_captured', client_boot: boot } };
}

// Retorna apenas o bloco selecionado ou metadados autorizados; nunca a linha mista inteira.
function publicValue(v: unknown): unknown {
  if (Array.isArray(v)) return v.filter(x => !obj(x) || !privateTypes.has(String(x.type))).map(publicValue);
  if (!obj(v)) return v;
  if (privateTypes.has(String(v.type))) return fail('CAPTURE_PRIVATE', 'Bloco privado indisponível.');
  return Object.fromEntries(Object.entries(v).filter(([key]) => !['thinking', 'signature', 'encrypted_content'].includes(key)).map(([key, value]) => [key, publicValue(value)]));
}
export function recoverClaudeEvent(raw: Buffer, event: ClaudeEvent): unknown {
  const ref = event.reference;
  const bytes = raw.subarray(ref.start, ref.end);
  if (sha256(bytes) !== ref.sha256) return fail('CAPTURE_REFERENCE', 'Fonte mudou; recapture antes de abrir o conteúdo.');
  const r = parse(bytes, ref.line);
  const m = obj(r.message) ? r.message : null;
  if (event.block_index !== null) {
    const b: unknown = Array.isArray(m?.content) ? m.content[event.block_index] : null;
    if (!obj(b) || !blockTypes.has(String(b.type))) return fail('CAPTURE_PRIVATE', 'Bloco privado/desconhecido indisponível; revise o adaptador.');
    return publicValue(b);
  }
  if (event.type === 'claude:usage') return { message_id: m?.id, request_id: str(r.requestId), model: m?.model, usage: m?.usage };
  if (event.type === 'claude:text' && typeof m?.content === 'string') return { type: 'text', text: m.content };
  if (event.type === 'claude:attachment' && obj(r.attachment) && ['hook_success', 'hook_additional_context'].includes(String(r.attachment.type))) return publicValue(r.attachment);
  return { type: r.type, subtype: str(r.subtype), uuid: str(r.uuid), timestamp: str(r.timestamp), content: 'unsupported_or_metadata_only' };
}

export function claudeToolLinks(capture: ClaudeCapture): { call: ClaudeEvent; results: ClaudeEvent[]; response_id: string | null }[] {
  return capture.events.filter(e => e.type === 'claude:tool_use').map(call => ({ call,
    results: capture.events.filter(e => e.type === 'claude:tool_result' && e.call_id !== null && e.call_id === call.call_id), response_id: call.response_id }));
}

export function inventoryClaude(roots: string[]): Inventory {
  const paths = new Set<string>();
  const errors: string[] = [];
  const visit = (dir: string): void => {
    try { for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) visit(p); else if (e.isFile() && e.name.endsWith('.jsonl')) paths.add(p);
    } } catch (e) { errors.push(`INVENTORY_READ:${dir}:${e instanceof Error ? e.message : String(e)}`); }
  };
  roots.forEach(visit);
  const entries = [...paths].sort().map(file => {
    try {
      const raw = readFileSync(file);
      let start = 0; let line = 0;
      for (let end = 0; end < raw.length; end++) {
        if (raw[end] !== 10) continue;
        const bytes = raw.subarray(start, end + 1); start = end + 1; line++;
        if (!bytes.toString('utf8').trim()) continue;
        const r = parse(bytes, line);
        if (str(r.sessionId)) return { path: file, conversation_id: String(r.sessionId), state: 'unknown' as const, error: null };
      }
      return fail('CAPTURE_IDENTITY', 'Fonte sem sessionId completo; preserve e revise o adaptador.');
    } catch (e) { return { path: file, conversation_id: null, state: 'unknown' as const, error: e instanceof Error ? e.message : String(e) }; }
  });
  // Identidade da entrada inclui path: sidechains compartilham sessionId, mas nunca são colapsadas.
  return { entries, errors, fingerprint: sha256(JSON.stringify(entries)) };
}
