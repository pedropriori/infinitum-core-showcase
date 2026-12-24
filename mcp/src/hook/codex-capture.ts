// Leitor local sob demanda. Não grava conteúdo, não exporta e não altera o hook.
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { codexItems } from './transcript.ts';

type Obj = Record<string, unknown>;
const object = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const string = (v: unknown): string | null => typeof v === 'string' ? v : null;
export const sha256 = (v: Uint8Array | string): string => createHash('sha256').update(v).digest('hex');
export const CAPTURE_VERSION = 1;

export type { Source, Reference, CaptureEvent, Capture } from './capture-contract.ts';
import type { Source, CaptureEvent, Capture } from './capture-contract.ts';

function fail(code: string, message: string): never { throw new Error(`[${code}] ${message}`); }
function parse(bytes: Uint8Array, line: number): Obj {
  let value: unknown;
  try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
  catch { return fail('CAPTURE_JSON', `Linha ${line} inválida; preserve a fonte e revise o formato.`); }
  if (!object(value) || typeof value.type !== 'string' || !object(value.payload)) {
    return fail('CAPTURE_FORMAT', `Linha ${line} sem envelope suportado; revise o adaptador.`);
  }
  return value;
}
function payload(record: Obj): Obj {
  if (!object(record.payload)) return fail('CAPTURE_FORMAT', 'Payload inválido; revise a fonte.');
  return record.payload;
}
function textOf(p: Obj): string {
  return Array.isArray(p.content) ? p.content.filter(object).map(c => string(c.text) ?? '').join('\n') : '';
}
const known = new Set(['session_meta', 'response_item', 'token_usage_record', 'event_msg', 'turn_context', 'world_state', 'compacted']);
const responseTypes = new Set(['message', 'additional_tools', 'custom_tool_call', 'custom_tool_call_output', 'function_call', 'function_call_output']);
const itemTypes = new Set(['UserMessage', 'AgentMessage', 'CommandExecution', 'McpToolCall', 'FileChange', 'Extension']);

export function collectCodex(raw: Buffer, source: Source, previous?: Capture): Capture {
  if (previous && (previous.version !== CAPTURE_VERSION || previous.source.path !== source.path || previous.source.machine !== source.machine)) {
    return fail('CAPTURE_CURSOR', 'Versão/fonte mudou; inicie replay explícito sem cursor.');
  }
  const offset = previous?.cursor.bytes ?? 0;
  if (raw.length < offset || (previous && sha256(raw.subarray(0, offset)) !== previous.cursor.prefix_sha256)) {
    return fail('CAPTURE_REWRITTEN', 'Prefixo alterado/truncado; preserve o índice anterior e faça replay explícito.');
  }
  const events = [...(previous?.events ?? [])];
  const diagnostics = [...(previous?.diagnostics ?? [])];
  const diagnostic = (s: string): void => { if (!diagnostics.includes(s)) diagnostics.push(s); };
  const identities = new Map(events.map(e => [e.id, e]));
  let conversation = previous?.conversation_id ?? null;
  let version = previous?.client_version ?? null;
  let originator = previous?.originator ?? null;
  let start = offset;
  let line = previous?.cursor.lines ?? 0;
  const boot = [...(previous?.coverage.client_boot ?? [])];
  for (let end = offset; end < raw.length; end++) {
    if (raw[end] !== 10) continue;
    line++;
    const bytes = raw.subarray(start, end + 1);
    const reference = { path: source.path, start, end: end + 1, line, sha256: sha256(bytes) };
    start = end + 1;
    if (!bytes.toString('utf8').trim()) continue;
    const record = parse(bytes, line);
    const p = payload(record);
    const type = String(record.type);
    if (type === 'session_meta') {
      const id = string(p.session_id) ?? string(p.id);
      if (!id || (conversation !== null && conversation !== id)) return fail('CAPTURE_IDENTITY', `Sessão ausente/conflitante na linha ${line}; revise a fonte.`);
      conversation = id;
      version = string(p.cli_version);
      originator = string(p.originator);
    }
    // Conteúdo privado não é indexado ou recuperável por este contrato.
    if (type === 'response_item' && p.type === 'reasoning') continue;
    if (type === 'event_msg' && (p.type === 'agent_reasoning' || (object(p.item) && p.item.type === 'Reasoning'))) continue;
    if (type === 'token_usage_record') {
      if (!string(p.response_id) || !object(p.usage)) return fail('CAPTURE_USAGE', `Uso sem identidade na linha ${line}; revise o adaptador.`);
      const u = p.usage;
      for (const key of ['input_tokens', 'cached_input_tokens', 'output_tokens']) {
        if (typeof u[key] !== 'number' || !Number.isSafeInteger(u[key]) || u[key] < 0) return fail('CAPTURE_USAGE', `Uso inválido na linha ${line}; revise a fonte.`);
      }
      if (Number(u.cached_input_tokens) > Number(u.input_tokens)) return fail('CAPTURE_USAGE', `Cache maior que input na linha ${line}; revise a fonte.`);
    }
    const sub = string(p.type);
    const item = object(p.item) ? p.item : null;
    const ownId = type === 'token_usage_record' ? string(p.response_id) : string(p.id) ?? (item ? string(item.id) : null);
    const id = `${conversation ?? 'unknown'}:${type}:${sub ?? ''}:${ownId ?? `${reference.start}:${reference.sha256}`}`;
    const prior = identities.get(id);
    if (prior) {
      // Compare payload, pois cópias do mesmo registro podem ter timestamp externo diferente.
      const original = payload(parse(raw.subarray(prior.reference.start, prior.reference.end), prior.reference.line));
      if (JSON.stringify(original) !== JSON.stringify(p)) diagnostic(`IDENTITY_CONFLICT:${id}:line=${line}`);
      continue;
    }
    const meta = object(p.internal_chat_message_metadata_passthrough) ? p.internal_chat_message_metadata_passthrough : null;
    const event: CaptureEvent = {
      id, type: `${type}${sub ? `:${sub}` : ''}`, at: string(record.timestamp),
      turn_id: string(p.turn_id) ?? (meta ? string(meta.turn_id) : null),
      response_id: string(p.response_id), call_id: string(p.call_id), name: string(p.name), role: string(p.role), reference,
      content: 'reference_only', truncation: /(?:tokens truncated|output truncated|body_truncated["\\]*\s*:\s*true)/i.test(JSON.stringify(p)) ? 'marker_observed' : 'unknown',
      result_status: item ? string(item.status) : string(p.status),
    };
    events.push(event);
    identities.set(id, event);
    if (!known.has(type) || (type === 'response_item' && !responseTypes.has(sub ?? ''))) diagnostic(`UNSUPPORTED:${type}:${sub ?? ''}:line=${line}`);
    if (type === 'event_msg' && p.type === 'item_completed' && (!item || !itemTypes.has(string(item.type) ?? ''))) diagnostic(`UNSUPPORTED_ITEM:${item ? string(item.type) ?? '' : 'missing'}:line=${line}`);
    if (type === 'response_item' && p.type === 'message' && textOf(p).startsWith('Infinitum Core (infinitum-hook')) boot.push(reference);
  }
  if (conversation === null) diagnostic('SESSION_META_MISSING');
  // Reuso da semântica do hook. Apenas registros de uso com identidade, uma vez cada.
  const usageText = events.filter(e => e.type === 'token_usage_record').map(e => raw.subarray(e.reference.start, e.reference.end).toString('utf8')).join('');
  const usage = { calls: 0, input: 0, cached_input: 0, output: 0 };
  for (const item of codexItems(usageText)) {
    if (item.kind !== 'usage') continue;
    usage.calls++;
    usage.input += item.usage.input + item.usage.cache_read + item.usage.cache_write_5m + item.usage.cache_write_1h;
    usage.cached_input += item.usage.cache_read;
    usage.output += item.usage.output;
  }
  if (!usage.calls) diagnostic('USAGE_WITH_RESPONSE_ID_MISSING');
  return {
    version: CAPTURE_VERSION, source, conversation_id: conversation, client_version: version, originator, state: 'unknown',
    cursor: { bytes: start, lines: line, prefix_sha256: sha256(raw.subarray(0, start)) },
    events, diagnostics, pending_bytes: raw.length - start, new_events: events.length - (previous?.events.length ?? 0), usage,
    coverage: { generated_boot: 'not_captured', wire_requests: 'not_captured', client_boot: boot },
  };
}

// Recuperação sob demanda verifica o intervalo, sem aceitar mudança silenciosa da fonte.
export function recoverEvent(raw: Buffer, event: CaptureEvent): Obj {
  const r = event.reference;
  const bytes = raw.subarray(r.start, r.end);
  if (sha256(bytes) !== r.sha256) return fail('CAPTURE_REFERENCE', 'Fonte mudou; recapture antes de abrir o conteúdo.');
  const record = parse(bytes, r.line);
  const p = payload(record);
  if (p.type === 'reasoning' || p.type === 'agent_reasoning' || (object(p.item) && p.item.type === 'Reasoning')) return fail('CAPTURE_PRIVATE', 'Item privado indisponível neste contrato.');
  return record;
}

export function toolLinks(capture: Capture): { call: CaptureEvent; results: CaptureEvent[]; response_id: string | null }[] {
  return capture.events.filter(e => /^(response_item):(custom_tool_call|function_call)$/.test(e.type)).map(call => ({
    call, results: capture.events.filter(e => e.call_id !== null && e.call_id === call.call_id && /_output$/.test(e.type)),
    response_id: call.response_id,
  }));
}

export interface InventoryEntry { path: string; conversation_id: string | null; state: 'unknown'; error: string | null }
export interface Inventory { entries: InventoryEntry[]; errors: string[]; fingerprint: string }
export function inventoryCodex(roots: string[]): Inventory {
  const paths = new Set<string>();
  const errors: string[] = [];
  const visit = (dir: string): void => {
    try {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const file = path.join(dir, entry.name);
        if (entry.isDirectory()) visit(file);
        else if (entry.isFile() && entry.name.endsWith('.jsonl')) paths.add(file);
      }
    } catch (e) { errors.push(`INVENTORY_READ:${dir}:${e instanceof Error ? e.message : String(e)}`); }
  };
  roots.forEach(visit);
  const entries = [...paths].sort().map(file => {
    try {
      const raw = readFileSync(file);
      const end = raw.indexOf(10);
      if (end < 0) return fail('CAPTURE_TAIL', 'Cabeçalho ainda incompleto; tente novamente.');
      const first = parse(raw.subarray(0, end + 1), 1);
      const p = payload(first);
      if (first.type !== 'session_meta') return fail('CAPTURE_FORMAT', 'Fonte sem session_meta inicial; revise o adaptador.');
      const id = string(p.session_id) ?? string(p.id);
      if (!id) return fail('CAPTURE_IDENTITY', 'Cabeçalho sem ID; revise a fonte.');
      return { path: file, conversation_id: id, state: 'unknown' as const, error: null };
    } catch (e) { return { path: file, conversation_id: null, state: 'unknown' as const, error: e instanceof Error ? e.message : String(e) }; }
  });
  return { entries, errors, fingerprint: sha256(JSON.stringify(entries)) };
}

export function inventoryPage(inventory: Inventory, size: number, cursor?: { fingerprint: string; offset: number }): { entries: InventoryEntry[]; next: { fingerprint: string; offset: number } | null } {
  if (!Number.isSafeInteger(size) || size <= 0) return fail('CAPTURE_PAGE', 'Tamanho deve ser inteiro positivo.');
  const offset = cursor?.offset ?? 0;
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > inventory.entries.length || (cursor && cursor.fingerprint !== inventory.fingerprint)) return fail('CAPTURE_PAGE', 'Inventário mudou/cursor inválido; reinicie a paginação.');
  const end = offset + size;
  return { entries: inventory.entries.slice(offset, end), next: end < inventory.entries.length ? { fingerprint: inventory.fingerprint, offset: end } : null };
}
