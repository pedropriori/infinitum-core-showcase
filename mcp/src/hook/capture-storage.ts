// Armazenamento sob demanda. Nenhum destino, serviço ou limpeza é ativado por importar.
import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, statfsSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { collectConversation, recoverConversationEvent, type ConversationCapture } from './conversation-capture.ts';
import { CAPTURE_VERSION, sha256 } from './codex-capture.ts';
import type { Source } from './capture-contract.ts';

const integer = z.number().int().nonnegative();
const stamp = z.iso.datetime();
const ref = z.object({ path: z.string(), start: integer, end: integer, line: integer, sha256: z.string() }).strict();
const event = z.object({ id: z.string(), type: z.string(), at: z.string().nullable(), turn_id: z.string().nullable(), response_id: z.string().nullable(), call_id: z.string().nullable(), name: z.string().nullable(), role: z.string().nullable(), content: z.literal('reference_only'), truncation: z.enum(['marker_observed', 'unknown']), result_status: z.string().nullable(), reference: ref }).strict();
const code = z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/);
const counts = z.record(code, integer);
// Um registro por fonte. Nenhum evento, referência, boot ou usage_latest persistido aqui.
const checkpoint = z.object({
  client: z.enum(['codex', 'claude-code']), adapter_version: integer,
  source: z.object({ path: z.string(), machine: z.string() }).strict(),
  cursor: z.object({ bytes: integer, lines: integer, prefix_sha256: z.string() }).strict(),
  usage: z.object({ calls: integer, input: integer, cached_input: integer, output: integer }).strict(),
  coverage: z.object({ event_count: integer, client_boot_count: integer, diagnostics: counts, gaps: counts }).strict(),
}).strict();
const file = z.object({ path: z.string(), bytes: integer, sha256: z.string() }).strict();
const batch = file.extend({ id: z.string(), source: z.string(), kind: z.enum(['content', 'boot']), captured_at: stamp, expires_at: stamp, expired_at: stamp.nullable(), event_ids: z.array(z.string()), boot_digest: z.string().optional() }).strict();
const failure = z.object({ code: z.string(), count: integer, first_at: stamp, last_at: stamp, sample: z.string().max(256) }).strict();
export const storagePolicySchema = z.object({ retention_hours: z.number().positive(), quota_bytes: integer.positive(), reserve_bytes: integer, segment_bytes: integer.positive(), log_bytes: integer.positive(), log_hours: z.number().positive(), tombstone_hours: z.number().positive() }).strict();
const policySchema = storagePolicySchema;
export const pilotPolicySchema = z.object({ id: z.uuid(), cwd: z.string().min(1), excluded_conversations: z.array(z.string().min(1)).min(1) }).strict();
const pilotSlotSchema = z.object({ conversation_id: z.string().min(1), transcript_path: z.string().nullable(), boot_confirmed: z.boolean() }).strict();
const pilotStateSchema = z.object({ policy: pilotPolicySchema, machine: z.string(), codex: pilotSlotSchema.nullable(), 'claude-code': pilotSlotSchema.nullable() }).strict();
const manifestSchema = z.object({ version: z.literal(2), pilot: pilotStateSchema.optional(), policy: policySchema, sources: z.record(z.string(), checkpoint), batches: z.array(batch), errors: z.array(failure), last_collected_at: stamp.nullable(), last_cleanup_attempt_at: stamp.nullable(), last_cleanup_verified_at: stamp.nullable(), cleanup_state: z.enum(['not_attempted', 'pending', 'failed', 'verified']), cleanup_attempts: integer, paused: z.string().nullable() }).strict();
type Manifest = z.infer<typeof manifestSchema>;
type FileEntry = z.infer<typeof file>;
export type StoragePolicy = z.infer<typeof policySchema>;
type Operation = 'segment' | 'index' | 'manifest' | 'unlink';
export interface StorageOptions { pilot?: z.infer<typeof pilotPolicySchema>; machine?: string; root: string; protected_roots: string[]; policy: StoragePolicy; now?: () => Date; before?: (operation: Operation, target: string) => void; after?: (operation: Operation, target: string) => void }
const json = (value: unknown): string => JSON.stringify(value);
const sourceKey = (client: ConversationCapture['client'], source: Source): string => sha256(json({ client, path: source.path, machine: source.machine }));
function fail(code: string, detail: string): never { throw new Error(`[${code}] ${detail}`); }
const inside = (root: string, target: string): boolean => { const r = path.relative(root, target); return r === '' || (!r.startsWith(`..${path.sep}`) && r !== '..' && !path.isAbsolute(r)); };
function present(target: string): boolean {
  try { lstatSync(target); return true; }
  catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return false;
    throw error;
  }
}

export class CaptureStorage {
  readonly root: string;
  private readonly options: StorageOptions;
  constructor(options: StorageOptions) {
    this.options = { ...options, policy: policySchema.parse(options.policy) };
    this.root = path.resolve(options.root);
    if (!path.isAbsolute(options.root) || this.root === path.parse(this.root).root || options.protected_roots.length === 0) fail('CAPTURE_ROOT', 'Configure raiz absoluta dedicada e originais protegidos.');
    for (const protectedRoot of options.protected_roots) {
      if (!path.isAbsolute(protectedRoot) || inside(path.resolve(protectedRoot), this.root) || inside(this.root, path.resolve(protectedRoot))) fail('CAPTURE_ROOT', 'Raiz sobrepõe original/evidência protegida; escolha diretório dedicado.');
    }
    const policy = policySchema.parse(options.policy);
    if (policy.reserve_bytes >= policy.quota_bytes || policy.log_bytes > policy.reserve_bytes) fail('CAPTURE_POLICY', 'Reserva/log incompatível com teto.');
    this.safe(this.root);
    mkdirSync(this.root, { recursive: true });
  }
  private at(): string { return (this.options.now?.() ?? new Date()).toISOString(); }
  // Confere todos os ancestrais, incluindo raiz e junctions Windows. Nunca segue links.
  private safe(target: string): string {
    const absolute = path.resolve(target);
    let part = absolute;
    for (;;) {
      if (present(part) && lstatSync(part).isSymbolicLink()) fail('CAPTURE_LINK', `Link/junction recusado: ${part}`);
      const parent = path.dirname(part);
      if (parent === part) break;
      part = parent;
    }
    return absolute;
  }
  private target(relative: string): string {
    const absolute = path.resolve(this.root, relative);
    if (path.isAbsolute(relative) || !inside(this.root, absolute) || absolute === this.root) fail('CAPTURE_PATH', 'Entrada fora da raiz; revise manifesto.');
    return this.safe(absolute);
  }
  private load(): Manifest {
    const target = this.target('manifest.json');
    if (!present(target)) return { version: 2, policy: this.options.policy, sources: {}, batches: [], errors: [], last_collected_at: null, last_cleanup_attempt_at: null, last_cleanup_verified_at: null, cleanup_state: 'not_attempted', cleanup_attempts: 0, paused: null };
    const raw: unknown = JSON.parse(readFileSync(target, 'utf8'));
    const parsed = manifestSchema.safeParse(raw);
    if (!parsed.success) fail('CAPTURE_MANIFEST', 'Manifesto incompatível ou inválido; preserve a raiz existente. Conversão exige revisão explícita, sem replay automático.');
    const m = parsed.data;
    if (json(m.policy) !== json(this.options.policy)) fail('CAPTURE_POLICY', 'Política difere do manifesto; revisão explícita necessária.');
    return m;
  }
  private lock<T>(work: () => T): T {
    const target = this.target('writer.lock');
    const fd = openSync(target, 'wx');
    try { writeFileSync(fd, json({ pid: process.pid, at: this.at(), id: randomUUID() })); return work(); } finally { closeSync(fd); unlinkSync(target); }
  }
  recoverInterruptedWriter(): void {
    const target = this.target('writer.lock');
    const raw = readFileSync(target, 'utf8');
    const value: unknown = JSON.parse(raw);
    const owner = z.object({ pid: integer.positive(), at: stamp, id: z.uuid() }).strict().parse(value);
    try { process.kill(owner.pid, 0); }
    catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ESRCH') {
        if (readFileSync(target, 'utf8') !== raw) fail('CAPTURE_LOCK', 'Lock mudou; não removido.');
        unlinkSync(target);
        return;
      }
      throw error;
    }
    fail('CAPTURE_LOCK', 'Processo dono ainda existe; não sobrescrever execução concorrente.');
  }
  private atomic(relative: string, data: string, operation: 'segment' | 'index' | 'manifest'): FileEntry {
    const target = this.target(relative);
    mkdirSync(path.dirname(target), { recursive: true });
    this.options.before?.(operation, target);
    const temporary = `${target}.${randomUUID()}.tmp`;
    const fd = openSync(temporary, 'wx');
    try { writeFileSync(fd, data); fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(temporary, this.target(relative));
    if (sha256(readFileSync(target)) !== sha256(data)) fail('CAPTURE_WRITE', 'Gravação divergente; cursor não confirmado.');
    this.options.after?.(operation, target);
    return { path: relative, bytes: Buffer.byteLength(data), sha256: sha256(data) };
  }
  private save(m: Manifest): void {
    m.errors = m.errors.filter(e => Date.parse(this.at()) - Date.parse(e.last_at) <= m.policy.log_hours * 3600000);
    const bytes = Buffer.byteLength(json(m));
    // Substituição atômica precisa caber com o manifesto anterior ainda presente.
    const health = this.scan(m);
    if (!health.measurement_complete || health.managed_bytes + bytes > m.policy.quota_bytes || (health.disk_free_bytes !== null && bytes > health.disk_free_bytes)) fail('CAPTURE_STORAGE_FULL', 'Manifesto não cabe no staging; verifique o commit corrente antes de retomar.');
    this.atomic('manifest.json', json(m), 'manifest');
  }
  recordFailure(error: unknown): void {
    this.lock(() => { const m = this.load(); this.error(m, error); this.save(m); });
  }
  private read(entry: FileEntry): Buffer {
    const raw = readFileSync(this.target(entry.path));
    if (raw.length !== entry.bytes || sha256(raw) !== entry.sha256) fail('CAPTURE_HASH', `Conteúdo divergente: ${entry.path}`);
    return raw;
  }
  private error(m: Manifest, error: unknown): void {
    const detail = error instanceof Error ? error.message : String(error);
    const candidate = /^\[([A-Z][A-Z0-9_]{0,63})\]/.exec(detail)?.[1];
    const code = candidate ?? 'CAPTURE_IO';
    // Diagnósticos persistidos não viram arquivo paralelo de IDs, texto ou paths por evento.
    const sample = `${code}: operação não concluída; consulte cobertura e verificação do armazenamento.`;
    const at = this.at();
    m.errors = m.errors.filter(e => Date.parse(at) - Date.parse(e.last_at) <= m.policy.log_hours * 3600000);
    const prior = m.errors.find(e => e.code === code);
    if (prior) { prior.count++; prior.last_at = at; prior.sample = sample; }
    else m.errors.push({ code, count: 1, first_at: at, last_at: at, sample });
    while (Buffer.byteLength(json(m.errors)) > m.policy.log_bytes && m.errors.length) m.errors.shift();
  }
  private room(m: Manifest, additional: number): void {
    const health = this.scan(m);
    if (!health.complete) fail('CAPTURE_SCAN', 'Varredura incompleta; corrija o erro antes de coletar.');
    const meta = Buffer.byteLength(json(m));
    if (health.managed_bytes + additional + meta > m.policy.quota_bytes - m.policy.reserve_bytes || (health.disk_free_bytes !== null && additional + m.policy.reserve_bytes > health.disk_free_bytes)) fail('CAPTURE_STORAGE_FULL', 'Cópia pausada; libere cota ou volume e tente novamente sem salto de cursor.');
  }
  private pilot(m: Manifest) {
    if (!this.options.pilot) {
      if (m.pilot) fail('CAPTURE_SCOPE', 'Raiz pertence a piloto; informe sua configuração, sem remover o filtro.');
      return null;
    }
    const policy = pilotPolicySchema.parse(this.options.pilot);
    if (!this.options.machine || !path.isAbsolute(policy.cwd)) fail('CAPTURE_SCOPE', 'Piloto exige máquina e cwd absoluto.');
    if (m.pilot && (json(m.pilot.policy) !== json(policy) || m.pilot.machine !== this.options.machine)) fail('CAPTURE_SCOPE', 'Escopo difere do piloto persistido; preserve a raiz e revise configuração.');
    if (!m.pilot && (m.batches.length || Object.keys(m.sources).length || this.scan(m).untracked_count)) fail('CAPTURE_SCOPE', 'Piloto exige raiz nova, sem fontes ou lotes anteriores.');
    return m.pilot ??= { policy, machine: this.options.machine, codex: null, 'claude-code': null };
  }
  assertPilotConversation(client: ConversationCapture['client'], conversationId: string): void {
    const pilot = this.pilot(this.load());
    if (!pilot || pilot[client]?.conversation_id !== conversationId || !pilot[client].boot_confirmed) fail('CAPTURE_SCOPE', 'Conversa sem boot confirmado neste piloto; não ler transcript.');
  }
  collect(client: ConversationCapture['client'], source: Source): { new_events: number; cursor_bytes: number } {
    // Windows pode fornecer o mesmo path com '/' ou '\\'; mantenha um único cursor.
    if (path.isAbsolute(source.path)) source = { ...source, path: path.resolve(source.path) };
    return this.lock(() => {
      const m = this.load();
      try {
        const pilot = this.pilot(m);
        const slot = pilot?.[client];
        if (pilot && (!slot?.boot_confirmed || source.machine !== pilot.machine)) fail('CAPTURE_SCOPE', 'Sem boot confirmado para cliente/máquina; não ler transcript.');
        if (slot?.transcript_path && slot.transcript_path !== source.path) fail('CAPTURE_SCOPE', 'Transcript difere do path vinculado; preserve ambos e revise.');
        const original = this.safe(source.path);
        if (!path.isAbsolute(source.path) || inside(this.root, original)) fail('CAPTURE_SOURCE', 'Fonte deve ser original absoluto fora do coletor.');
        const key = sourceKey(client, source);
        const prior = m.sources[key];
        let raw: Buffer;
        try { raw = readFileSync(original); }
        catch (error) { throw new Error('[CAPTURE_SOURCE] Fonte indisponível; leitura não confirmada e lacuna registrada.', { cause: error }); }
        if (prior && (prior.client !== client || prior.adapter_version !== CAPTURE_VERSION || prior.source.path !== source.path || prior.source.machine !== source.machine)) fail('CAPTURE_CURSOR', 'Adaptador/fonte incompatível; preserve o marcador e revise a versão.');
        if (prior && (raw.length < prior.cursor.bytes || sha256(raw.subarray(0, prior.cursor.bytes)) !== prior.cursor.prefix_sha256)) fail('CAPTURE_REWRITTEN', 'Fonte truncada/reescrita; marcador anterior preservado e lacuna registrada.');
        // Estado completo apenas transitório: o leitor existente valida o prefixo confirmado.
        const previous = prior ? collectConversation(client, raw.subarray(0, prior.cursor.bytes), source) : undefined;
        if (prior && previous && (json(previous.capture.cursor) !== json(prior.cursor) || json(previous.capture.usage) !== json(prior.usage))) fail('CAPTURE_CURSOR', 'Reconstrução diverge do marcador confirmado; revise o adaptador sem avançar.');
        const next = collectConversation(client, raw, source, previous);
        if (next.capture.diagnostics.some(d => d.startsWith('UNSUPPORTED'))) fail('CAPTURE_UNSUPPORTED', 'Formato novo não autorizado para cópia; revise adaptador e cobertura antes de avançar.');
        if (slot && (next.capture.conversation_id !== slot.conversation_id || (next.client === 'claude-code' && (next.capture.sidechain === true || next.capture.agent_id !== null)))) fail('CAPTURE_IDENTITY', 'Transcript não pertence à conversa principal admitida; nenhuma cópia confirmada.');
        if (slot) slot.transcript_path = source.path;
        const added = next.capture.events.slice(previous?.capture.events.length ?? 0);
        if (previous && next.capture.cursor.bytes === previous.capture.cursor.bytes) {
          m.last_collected_at = this.at(); m.paused = null;
          this.save(m); // Atualiza a observação, sem renovar nenhum expires_at.
          return { new_events: 0, cursor_bytes: previous.capture.cursor.bytes };
        }
        const lines = added.map(e => `${json({ event: e, payload: recoverConversationEvent(raw, next, e.id) })}\n`);
        if (lines.some(l => Buffer.byteLength(l) > m.policy.segment_bytes)) fail('CAPTURE_EVENT_LARGE', 'Evento supera limite de segmento; cursor preservado.');
        const chunks: { data: string; ids: string[] }[] = [];
        let chunk = '';
        let ids: string[] = [];
        for (const [i, line] of lines.entries()) {
          if (Buffer.byteLength(chunk + line) > m.policy.segment_bytes) { chunks.push({ data: chunk, ids }); chunk = ''; ids = []; }
          chunk += line;
          const e = added[i];
          if (e) ids.push(e.id);
        }
        if (chunk) chunks.push({ data: chunk, ids });
        const diagnostics: Record<string, number> = {};
        for (const diagnostic of next.capture.diagnostics) {
          const name = /^([A-Z][A-Z0-9_]{0,63})(?::|$)/.exec(diagnostic)?.[1];
          if (!name) fail('CAPTURE_DIAGNOSTIC', 'Código de cobertura inválido; revise adaptador.');
          diagnostics[name] = (diagnostics[name] ?? 0) + 1;
        }
        const minimal = checkpoint.parse({ client, adapter_version: next.capture.version, source, cursor: next.capture.cursor, usage: next.capture.usage, coverage: { event_count: next.capture.events.length, client_boot_count: next.capture.coverage.client_boot.length, diagnostics, gaps: prior?.coverage.gaps ?? {} } });
        this.room(m, Buffer.byteLength(json(minimal)) + chunks.reduce((n, c) => n + Buffer.byteLength(c.data), 0));
        const at = this.at();
        const entries: z.infer<typeof batch>[] = [];
        for (const { data: chunkData, ids } of chunks) {
          const id = sha256(`${key}:${next.capture.cursor.bytes}:${sha256(chunkData)}`);
          const entry = this.atomic(`segments/${key}/${id}.jsonl`, chunkData, 'segment');
          entries.push({ ...entry, id, source: key, kind: 'content', captured_at: at, expires_at: new Date(Date.parse(at) + m.policy.retention_hours * 3600000).toISOString(), expired_at: null, event_ids: ids });
        }
        // O marcador substitui o anterior no commit do manifesto, sem snapshots por append.
        m.sources[key] = minimal;
        m.batches.push(...entries);
        m.last_collected_at = at;
        m.paused = null;
        this.room(m, 0);
        this.save(m);
        return { new_events: added.length, cursor_bytes: next.capture.cursor.bytes };
      } catch (error) {
        this.error(m, error);
        // Nunca confirmar m com cursor de transação falhada.
        const durable = this.load();
        durable.errors = m.errors;
        durable.paused = /^\[([^\]]+)\]/.exec(error instanceof Error ? error.message : String(error))?.[1] ?? 'CAPTURE_IO';
        const prior = durable.sources[sourceKey(client, source)];
        if (prior) { const name = code.parse(durable.paused); prior.coverage.gaps[name] = (prior.coverage.gaps[name] ?? 0) + 1; }
        try { this.save(durable); }
        catch (recordError) { throw new Error(`[CAPTURE_FAILURE_RECORD] ${String(error)}; falha ao persistir diagnóstico: ${String(recordError)}`, { cause: recordError }); }
        throw error;
      }
    });
  }
  recover(eventId: string): unknown {
    const m = this.load();
    const entry = m.batches.find(b => b.kind === 'content' && b.event_ids.includes(eventId));
    if (!entry) {
      fail('CAPTURE_REFERENCE', 'Referência indisponível; pode nunca ter sido capturada ou seu recibo já ter vencido. Consulte cobertura.');
    }
    this.live(entry);
    const envelope = z.object({ event: z.union([event, event.extend({ block_index: integer.nullable(), parent_uuid: z.string().nullable(), message_uuid: z.string().nullable(), request_id: z.string().nullable(), child_agent_id: z.string().nullable() }).strict()]), payload: z.unknown() }).strict();
    for (const line of this.read(entry).toString('utf8').trimEnd().split('\n')) {
      const raw: unknown = JSON.parse(line);
      const value = envelope.parse(raw);
      if (value.event.id === eventId) return value.payload;
    }
    return fail('CAPTURE_REFERENCE', 'ID ausente no segmento; preserve-o para investigação.');
  }
  private live(entry: z.infer<typeof batch>): void {
    if (entry.expired_at || Date.parse(entry.expires_at) <= Date.parse(this.at())) fail('CAPTURE_EXPIRED', 'Prazo do conteúdo encerrado; não restaurado do original, mesmo com limpeza pendente.');
  }
  recoverBoot(id: string): unknown {
    const entry = this.load().batches.find(b => b.kind === 'boot' && b.id === id);
    if (!entry) fail('CAPTURE_REFERENCE', 'Boot indisponível; consulte cobertura.');
    this.live(entry);
    const raw: unknown = JSON.parse(this.read(entry).toString('utf8'));
    return raw;
  }
  verify() {
    return this.lock(() => { const m = this.load(); this.save(m); return this.persistReport(m); });
  }
  private persistReport(m: Manifest) {
      const report = this.scan(m);
      const target = this.target('health.json');
      if (present(target)) {
        const raw: unknown = JSON.parse(readFileSync(target, 'utf8'));
        const previous = z.object({ observed_at: stamp, managed_bytes: integer }).parse(raw);
        report.growth_since_previous_verification = { since: previous.observed_at, net_bytes: report.managed_bytes - previous.managed_bytes };
      }
      if (report.managed_bytes + Buffer.byteLength(json(report)) > this.options.policy.quota_bytes) fail('CAPTURE_STORAGE_FULL', 'Staging do relatório excederia teto; resultado persistido não atualizado.');
      this.atomic('health.json', json(report), 'index');
      return report;
  }
  preserveBoot(identity: { client: ConversationCapture['client']; machine: string; conversation_id: string; harness_version: string }, generated: string, startup = false): string {
    return this.lock(() => {
      const m = this.load();
      const at = this.at();
      const pilot = this.pilot(m);
      if (pilot) {
        if (identity.machine !== pilot.machine || pilot.policy.excluded_conversations.includes(identity.conversation_id)) fail('CAPTURE_SCOPE', 'Conversa/máquina fora do piloto; não preservar boot.');
        const slot = pilot[identity.client];
        if (slot && slot.conversation_id !== identity.conversation_id) fail('CAPTURE_SCOPE', 'Slot já vinculado a outra conversa; não substituir.');
        if (!slot && !startup) fail('CAPTURE_SCOPE', 'Primeiro boot precisa declarar source=startup; resume/clear/compact não inscrevem conversa.');
        if (!slot) {
          pilot[identity.client] = { conversation_id: identity.conversation_id, transcript_path: null, boot_confirmed: false };
          // Reserva durável antes de copiar o boot: falha posterior não abre vaga a outra conversa.
          this.save(m);
        }
      }
      const data = json({ identity, generated, generated_at: at, coverage: 'generated_hook_only' });
      const digest = sha256(json({ identity, generated }));
      const existing = m.batches.find(b => b.boot_digest === digest);
      if (existing) { this.live(existing); return existing.id; }
      const id = sha256(`${digest}:${at}:${randomUUID()}`);
      if (Buffer.byteLength(data) > m.policy.segment_bytes) fail('CAPTURE_EVENT_LARGE', 'Boot supera limite.');
      this.room(m, Buffer.byteLength(data));
      const entry = this.atomic(`boots/${id}.json`, data, 'segment');
      if (pilot) {
        const slot = pilot[identity.client];
        if (slot) slot.boot_confirmed = true;
      }
      m.batches.push({ ...entry, id, source: sha256(json(identity)), kind: 'boot', boot_digest: digest, captured_at: at, expires_at: new Date(Date.parse(at) + m.policy.retention_hours * 3600000).toISOString(), expired_at: null, event_ids: [] });
      this.room(m, 0);
      this.save(m);
      return id;
    });
  }
  cleanup(apply = false): { dry_run: boolean; candidates: { path: string; bytes: number }[]; removed: number; errors: string[] } {
    return this.lock(() => {
      const m = this.load();
      const at = this.at();
      const expired = m.batches.filter(b => !b.expired_at && Date.parse(b.expires_at) <= Date.parse(at));
      const result = { dry_run: !apply, candidates: expired.map(b => { const target = this.target(b.path); return { path: target, bytes: present(target) ? lstatSync(target).size : 0 }; }), removed: 0, errors: [] as string[] };
      if (!apply) return result;
      m.last_cleanup_attempt_at = at;
      m.cleanup_state = 'pending';
      m.cleanup_attempts++;
      this.save(m);
      for (const entry of expired) {
        try {
          const target = this.target(entry.path);
          const wasPresent = present(target);
          if (wasPresent) { this.read(entry); this.options.before?.('unlink', target); unlinkSync(this.target(entry.path)); }
          if (present(target)) fail('CAPTURE_DELETE', 'Arquivo continua presente após remoção.');
          entry.expired_at = at;
          if (wasPresent) result.removed++;
        } catch (error) { this.error(m, error); result.errors.push(error instanceof Error ? error.message : String(error)); }
      }
      // Só remove recibos após ausência confirmada; nenhum prazo é renovado por snapshot.
      m.batches = m.batches.filter(b => !b.expired_at || Date.parse(at) - Date.parse(b.expired_at) < m.policy.tombstone_hours * 3600000);
      const verification = this.scan(m);
      m.cleanup_state = 'failed';
      if (verification.complete && !verification.expired_present_count && !result.errors.length) { m.last_cleanup_verified_at = at; m.cleanup_state = 'verified'; }
      this.save(m);
      // Substitui também diagnósticos/relatório corrente; não deixa uma cópia de IDs antigos.
      this.persistReport(m);
      return result;
    });
  }
  health() { return this.scan(this.load()); }
  private scan(m: Manifest) {
    const at = this.at();
    const files = new Map<string, number>();
    const errors: string[] = [];
    const walk = (directory: string): void => {
      try {
        for (const entry of readdirSync(this.safe(directory), { withFileTypes: true })) {
          const absolute = this.safe(path.join(directory, entry.name));
          const info = lstatSync(absolute);
          if (info.isDirectory()) walk(absolute);
          else if (info.isFile()) files.set(path.relative(this.root, absolute).split(path.sep).join('/'), info.size);
          else fail('CAPTURE_SPECIAL', 'Entrada especial não suportada.');
        }
      } catch (error) { errors.push(error instanceof Error ? error.message : String(error)); }
    };
    walk(this.root);
    const measurementComplete = errors.length === 0;
    const tracked = new Set(['manifest.json', 'health.json', 'writer.lock', ...m.batches.map(b => b.path)]);
    const expired = m.batches.filter(b => Date.parse(b.expires_at) <= Date.parse(at) && files.has(b.path));
    const untracked = [...files].filter(([name]) => !tracked.has(name));
    const missing = m.batches.filter(b => !b.expired_at && !files.has(b.path)).map(e => e.path);
    const mismatched: string[] = [];
    for (const entry of m.batches.filter(b => !b.expired_at)) {
      if (!files.has(entry.path)) continue;
      try { this.read(entry); } catch (error) { mismatched.push(entry.path); errors.push(String(error)); }
    }
    const categories = { content: 0, indexes: 0, temporary: 0, manifest: 0, logs: 0, boots: 0, other: 0 };
    for (const [name, bytes] of files) {
      const kind = name.endsWith('.tmp') || name === 'writer.lock' ? 'temporary' : name.startsWith('segments/') ? 'content' : name.startsWith('indexes/') ? 'indexes' : name.startsWith('boots/') ? 'boots' : name === 'manifest.json' ? 'manifest' : 'other';
      categories[kind] += bytes;
    }
    let free: number | null = null;
    try { const disk = statfsSync(this.root); free = disk.bavail * disk.bsize; } catch (error) { errors.push(`CAPTURE_VOLUME: ${String(error)}`); }
    return {
      observed_at: at, last_scan_at: at, complete: errors.length === 0,
      measurement_complete: measurementComplete,
      verification_state: errors.length ? 'incomplete' : missing.length || mismatched.length || untracked.length ? 'differences' : 'complete',
      measurement: 'on_demand_logical_bytes',
      managed_bytes: [...files.values()].reduce((a, b) => a + b, 0),
      quota_bytes: m.policy.quota_bytes, categories,
      pilot: m.pilot ?? null,
      current_index_retention: {
        state: 'minimal_checkpoint_quota_limited',
        source_count: Object.keys(m.sources).length,
        logical_bytes: Buffer.byteLength(json(m.sources)),
        persisted_event_references: 0,
        snapshot_files: [...files.keys()].filter(name => name.startsWith('indexes/')).length,
        time_pruning: false,
        activation_review_required: true,
      },
      event_catalog_retention: { state: untracked.length ? 'unknown_with_orphans' : expired.length ? 'cleanup_overdue' : 'windowed', time_pruning: true, tombstone_hours: m.policy.tombstone_hours },
      expired_present_count: expired.length,
      expired_present_bytes: expired.reduce((n, b) => n + (files.get(b.path) ?? 0), 0),
      oldest_expired_at: expired.map(b => b.expires_at).sort()[0] ?? null,
      untracked_count: untracked.length,
      untracked_bytes: untracked.reduce((n, [, bytes]) => n + bytes, 0),
      untracked_paths: untracked.slice(0, 64).map(([name]) => name),
      missing_reference_count: missing.length, missing_references: missing.slice(0, 64),
      hash_mismatch_count: mismatched.length, hash_mismatches: mismatched.slice(0, 64),
      last_collected_at: m.last_collected_at,
      last_cleanup_attempt_at: m.last_cleanup_attempt_at,
      last_cleanup_verified_at: m.last_cleanup_verified_at,
      cleanup_state: m.cleanup_state, cleanup_attempts: m.cleanup_attempts,
      paused: m.paused, disk_free_bytes: free,
      error_count: errors.length, errors: errors.slice(0, 64), failures: m.errors.filter(e => Date.parse(at) - Date.parse(e.last_at) <= m.policy.log_hours * 3600000),
      logs_storage: 'bounded_manifest_errors', originals: 'outside_managed_root_not_measured',
      growth_since_previous_verification: null as { since: string; net_bytes: number } | null,
    };
  }
}
