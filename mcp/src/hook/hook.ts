// infinitum-hook: evento canônico → política → evidência (HARNESS-SPEC-v0.2 §3, §4.3, §6).
//
//   session.start   abre a linha da conversa no Core e injeta o brief (≤ 2k) + o conversation_id
//   tool.before     G4 segredo, G6 arquivo proibido, G5 risco — sem banco (roda a cada ferramenta)
//   tool.after      fato da ferramenta → spool local (sem banco)
//   turn.end        G2 orçamento e G1 checkpoint; spool → Core (só se há algo a gravar)
//   context.compact spool → Core, com a compactação contada
//   session.end     marca encerrada e dispara o fechamento destacado (uso, custo) — o cliente dá ~1,5 s
//
// Falha de gate libera e registra em <state_dir>/errors.log (nunca trava sessão), exceto o G4, que
// nega. O banco só é importado quando um evento precisa dele: tool.before/after não abrem conexão.
import { execFileSync, spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import type { Actor, Q } from '../harness/domain.ts';
import { ID_REF } from '../harness/ids.ts';
import type { HookEvent, HookResult } from './adapters.ts';
import { clientConfig, expandHome, INFINITUM_ROOT, type HarnessConfig } from './config.ts';
import { commitDir, fileWrites, g1Checkpoint, g1TaskUpdates, g2ContextBudget, g4Secret, g5Risk, g6ForbiddenFile, g9HumanQuote, type GateFired, type GitProbe, type ToolCall } from './gates.ts';
import { StateStore, type ConversationState } from './state.ts';
import { costUsd, type SessionUsage } from './store.ts';
import { COMMIT_COMMAND, parseTranscript, str, taskWarningKeys, userMessages, type TranscriptSummary } from './transcript.ts';

export interface HookContext {
  config: HarnessConfig;
  configRaw: string;
  version: string;
  store: StateStore;
  // caminho do próprio ponto de entrada, para o worker destacado do session.end
  entry: string;
}

// Tamanho máximo de arquivo novo lido pelo G4 antes de um commit (binários grandes não são segredo).
const G4_UNTRACKED_MAX_BYTES = 512 * 1024;

export function logError(config: HarnessConfig, where: string, e: unknown): void {
  const msg = e instanceof Error ? e.message : String(e);
  process.stderr.write(`[infinitum-hook] ${where}: ${msg}\n`);
  try {
    const dir = expandHome(config.state_dir);
    mkdirSync(dir, { recursive: true });
    appendFileSync(path.join(dir, 'errors.log'), `${new Date().toISOString()} ${where}: ${msg}\n`);
  } catch {
    // sem disco para o log: o stderr acima já registrou
  }
}

// ─────────────────────────── banco, só quando precisa ───────────────────────────
interface Db {
  q: Q;
  withTransaction: <T>(fn: (q: Q) => Promise<T>) => Promise<T>;
  actor: Actor;
  close: () => Promise<void>;
}

async function openDb(config: HarnessConfig, client: string): Promise<Db> {
  await import('../env.ts');
  // O actor é o do cliente (config canônica); a máquina vem do .env desta máquina (D-27).
  process.env.INFINITUM_ACTOR_NAME = clientConfig(config, client).actor_name;
  const db = await import('../db.ts');
  const { resolveActor } = await import('../actor.ts');
  return { q: db.query, withTransaction: db.withTransaction, actor: await resolveActor(), close: db.closePool };
}

function transcriptSummary(ctx: HookContext, ev: { client: string; transcriptPath: string | null; conversationId: string }): TranscriptSummary {
  return parseTranscript(
    ev.transcriptPath,
    { coreToolPrefix: ctx.config.core_tool_prefix, coreWriteTools: ctx.config.g1.core_write_tools, conversationId: ev.conversationId },
    clientConfig(ctx.config, ev.client).transcript
  );
}

function usageOf(t: TranscriptSummary): SessionUsage {
  return {
    models: t.usage,
    max_context: t.maxContext,
    last_context: t.lastContext,
    calls: Object.values(t.usage).reduce((n, u) => n + u.calls, 0),
  };
}

function newState(ctx: HookContext, ev: HookEvent): ConversationState {
  return {
    client: ev.client,
    conversation_id: ev.conversationId,
    session_id: null,
    project_slug: null,
    harness_version: ctx.version,
    context_soft_limit: null,
    g2_fired: false,
    tasks_warned: [],
    transcript_path: ev.transcriptPath,
    cwd: ev.cwd,
    started_at: new Date().toISOString(),
    ended: false,
  };
}

// Linha da conversa no Core + o que o hook guarda dela localmente (projeto, teto do G2).
async function ensureSession(ctx: HookContext, db: Db, state: ConversationState): Promise<ConversationState> {
  if (state.session_id) return state;
  const { projectForCwd, openSession } = await import('./store.ts');
  const { getPolicy } = await import('../harness/policy.ts');
  const project = await projectForCwd(db.q, state.cwd, process.env.INFINITUM_ACTOR_MACHINE ?? null);
  const sessionId = await openSession(db.q, {
    actor: db.actor,
    // session.client = nome do actor, o mesmo que o checkpoint do MCP usa na chave da conversa
    client: clientConfig(ctx.config, state.client).actor_name,
    conversationId: state.conversation_id,
    projectId: project?.id ?? null,
    harnessVersion: ctx.version,
    startedAt: new Date(state.started_at),
  });
  let limit: number | null = null;
  try {
    limit = await getPolicy(db.q, 'CONTEXT_SOFT_LIMIT', project?.id ?? null);
  } catch (e) {
    logError(ctx.config, 'policy CONTEXT_SOFT_LIMIT (G2 fica desligado nesta conversa)', e);
  }
  const next = { ...state, session_id: sessionId, project_slug: project?.slug ?? null, context_soft_limit: limit };
  ctx.store.write(next);
  return next;
}

// Spool → Core numa transação. Falhou: o spool volta para o próximo flush.
async function flush(ctx: HookContext, db: Db, state: ConversationState, t: TranscriptSummary | null, close: boolean): Promise<ConversationState> {
  const ready = await ensureSession(ctx, db, state);
  const sessionId = ready.session_id;
  if (!sessionId) return ready;
  const { flushToCore } = await import('./store.ts');
  const taken = ctx.store.take(ready.conversation_id);
  try {
    await db.withTransaction((q) =>
      flushToCore(q, {
        sessionId,
        actor: db.actor,
        client: clientConfig(ctx.config, ready.client).actor_name,
        harnessVersion: ctx.version,
        lines: taken.lines,
        infinitumRoot: INFINITUM_ROOT,
        usage: t ? usageOf(t) : null,
        cost: t ? costUsd(t.usage, ctx.config.pricing_usd_per_mtok,
          [clientConfig(ctx.config, ready.client).transcript === 'claude' ? 'claude_subagents' : 'codex_subagents']) : null,
        close,
        transcript: t ? { coreWrites: t.coreWrites, taskIds: [...t.claimedTaskIds, ...t.updatedTaskIds].filter((id) => ID_REF.test(id)) } : null,
      })
    );
    taken.commit();
  } catch (e) {
    taken.restore();
    throw e;
  }
  return ready;
}

// ─────────────────────────── session.start ───────────────────────────
// Constituição para o cliente que só lê AGENTS.md da raiz git para baixo (Codex, constitution='inject'):
// o AGENTS.md da raiz entra em repo-filho e worktree externa reconhecida. Na raiz o cliente já leu.
export function needsConstitution(config: HarnessConfig, client: string, cwd: string, gitTop: string | null, knownProject = false): boolean {
  if (clientConfig(config, client).constitution !== 'inject') return false;
  const rel = path.relative(INFINITUM_ROOT, path.resolve(cwd));
  if (rel === '') return false;
  if (rel.startsWith('..') || path.isAbsolute(rel)) return knownProject;
  return gitTop === null || path.relative(INFINITUM_ROOT, path.resolve(gitTop)) !== '';
}

function constitution(ctx: HookContext, ev: HookEvent, knownProject: boolean): string | null {
  const top = run(['rev-parse', '--show-toplevel'], ev.cwd).out.trim();
  if (!needsConstitution(ctx.config, ev.client, ev.cwd, top || null, knownProject)) return null;
  const file = path.join(INFINITUM_ROOT, ctx.config.lint.index_file);
  try {
    return `Constituição do ecossistema (${file}, injetada pelo infinitum-hook porque este cliente não lê AGENTS.md acima da raiz git; o AGENTS.md do repo-filho, se houver, vale para o local):

${readFileSync(file, 'utf8')}`;
  } catch (e) {
    logError(ctx.config, 'session.start constituição', e);
    return `Leia ${file} antes de agir: é a constituição do ecossistema (o hook não conseguiu injetá-la).`;
  }
}

// Preferências do humano (R-25): lidas do vault em disco, sem banco; entram mesmo com o Core fora do ar.
async function preferences(ctx: HookContext): Promise<string> {
  const { vault_dir, layout_file } = ctx.config.wiki;
  try {
    const { preferencesBlock } = await import('./preferences.ts');
    return preferencesBlock(path.join(INFINITUM_ROOT, vault_dir), layout_file, vault_dir);
  } catch (e) {
    logError(ctx.config, 'session.start preferências', e);
    return `Leia as preferências do humano em ${vault_dir} (layout → system.preferences) antes de responder: o hook não conseguiu injetá-las.`;
  }
}

export async function onSessionStart(ctx: HookContext, ev: HookEvent): Promise<HookResult> {
  const result = await sessionStartBrief(ctx, ev);
  if (result.kind !== 'context') return result;
  const law = constitution(ctx, ev, Boolean(ctx.store.read(ev.conversationId)?.project_slug));
  const parts = [law, result.text, await preferences(ctx)].filter((p): p is string => Boolean(p));
  return { kind: 'context', text: parts.join('\n\n---\n\n') };
}

async function sessionStartBrief(ctx: HookContext, ev: HookEvent): Promise<HookResult> {
  const prior = ctx.store.read(ev.conversationId);
  // resume/compact reabrem a mesma conversa: preserva o que já se sabe (G2 disparado, sessão).
  const base = prior ? { ...prior, ended: false, transcript_path: ev.transcriptPath ?? prior.transcript_path, cwd: ev.cwd } : newState(ctx, ev);
  ctx.store.write(base);
  retryPendingCloses(ctx, ev.conversationId);

  const header =
    `[infinitum-hook] conversa ${ev.client}:${ev.conversationId} · harness ${ctx.version}. ` +
    `O checkpoint desta conversa leva conversation_id='${ev.conversationId}' — sem ele grava em outra linha e o gate G1 não conta.`;
  let db: Db | null = null;
  try {
    db = await openDb(ctx.config, ev.client);
    const state = await ensureSession(ctx, db, base);
    if (!state.project_slug) {
      return {
        kind: 'context',
        text: `${header}\nNenhum projeto do Core corresponde ao diretório ou ao checkout principal do Git (${ev.cwd}). Se for trabalhar num projeto, chame get_context('<slug>').`,
      };
    }
    const { buildBrief } = await import('../harness/brief.ts');
    const brief = await buildBrief(db.q, state.project_slug);
    return {
      kind: 'context',
      text: `${header}\nProjeto pelo diretório: ${state.project_slug} — o brief abaixo já é o get_context; não precisa chamar de novo.\n\n${brief.text}\n\n(brief: ~${brief.tokens} de ${brief.max_tokens} tokens estimados)`,
    };
  } catch (e) {
    logError(ctx.config, 'session.start', e);
    return { kind: 'context', text: `${header}\nCore indisponível no início (${e instanceof Error ? e.message : String(e)}): chame whoami e get_context('<slug>') pelo MCP.` };
  } finally {
    await db?.close();
  }
}

// ─────────────────────────── tool.before ───────────────────────────
function run(args: string[], cwd: string): { status: number; out: string } {
  try {
    return { status: 0, out: execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 }) };
  } catch (e) {
    const status = typeof e === 'object' && e !== null && 'status' in e && typeof e.status === 'number' ? e.status : -1;
    return { status, out: '' };
  }
}

function existingDir(p: string): string {
  let dir = path.dirname(p);
  while (!existsSync(dir) && path.dirname(dir) !== dir) dir = path.dirname(dir);
  return dir;
}

export const gitProbe: GitProbe = {
  isIgnored(absPath) {
    const dir = existingDir(absPath);
    const r = run(['check-ignore', '-q', absPath], dir);
    if (r.status === 0) return true; // ignorado
    if (r.status === 1) return false; // no repo e não ignorado
    // 128: fora de repo git — não há commit que leve o arquivo. Outro código: erro real.
    if (r.status === 128) return true;
    throw new Error(`git check-ignore saiu com ${r.status}`);
  },
  pendingChanges(cwd, scope) {
    // qualquer git que falhe aqui nega o commit (§6): sem saída confiável não há como dizer que está limpo
    const must = (args: string[], dir = cwd): string => {
      const r = run(args, dir);
      if (r.status !== 0) throw new Error(`git ${args.slice(0, 2).join(' ')} saiu com ${r.status} em ${dir}`);
      return r.out;
    };
    const lines = (out: string): string[] => out.split('\n').filter(Boolean);
    // índice contra HEAD (sem HEAD, contra a árvore vazia); tracked soma o worktree contra o índice
    const diffs = [must(['diff', '--cached', '--no-color', '--no-ext-diff'])];
    const changed = lines(must(['diff', '--cached', '--name-only']));
    if (scope !== 'staged') {
      diffs.push(must(['diff', '--no-color', '--no-ext-diff']));
      changed.push(...lines(must(['diff', '--name-only'])));
    }
    if (scope !== 'all') return { diff: diffs.join('\n'), files: changed };
    // ls-files num subdiretório só lista o que está abaixo dele; o commit leva o repo inteiro
    const top = must(['rev-parse', '--show-toplevel']).trim();
    const untracked = lines(must(['ls-files', '--others', '--exclude-standard'], top));
    const extra: string[] = [];
    for (const f of untracked) {
      const abs = path.join(top, f);
      try {
        if (statSync(abs).size <= G4_UNTRACKED_MAX_BYTES) {
          extra.push(...readFileSync(abs, 'utf8').split('\n').map((l) => `+${l}`));
        }
      } catch {
        // sumiu entre o ls-files e a leitura: não entra no commit
      }
    }
    return { diff: [...diffs, ...extra].join('\n'), files: [...changed, ...untracked] };
  },
};

export function toolBeforeGates(config: HarnessConfig, call: ToolCall, git: GitProbe, userTexts: () => string[] | null): GateFired | null {
  const fired = [
    g4Secret(config, call, git),
    g6ForbiddenFile(config, call, INFINITUM_ROOT, existsSync),
    g9HumanQuote(config, call, userTexts),
    g5Risk(config, call),
  ].filter(
    (g): g is GateFired => g !== null
  );
  return fired.find((g) => g.verdict === 'deny') ?? fired[0] ?? null;
}

export function onToolBefore(ctx: HookContext, ev: HookEvent): HookResult {
  if (!ev.tool) return { kind: 'none' };
  const fired = toolBeforeGates(ctx.config, ev.tool, gitProbe, () => userMessages(ev.transcriptPath, clientConfig(ctx.config, ev.client).transcript));
  if (!fired || fired.verdict === 'block') return { kind: 'none' };
  ctx.store.appendGate(ev.conversationId, fired);
  return { kind: 'tool', verdict: fired.verdict, message: fired.message };
}

// ─────────────────────────── tool.after ───────────────────────────
// id da task criada na resposta do create_task (JSON dentro do texto MCP, escapado ou não): curto ou inteiro.
const CREATED_ID = /\\?"id\\?":\\?"([0-9a-f]{8}[0-9a-f-]{0,28})\\?"/i;
const COMMIT_LINE = /\[([^\]\s]+)(?: \(root-commit\))? ([0-9a-f]{7,40})\]/;

export function onToolAfter(ctx: HookContext, ev: HookEvent): HookResult {
  const tool = ev.tool;
  if (!tool) return { kind: 'none' };
  const id = ev.conversationId;
  if (ev.toolFailed) {
    ctx.store.append(id, { type: 'tool_error', tool: tool.name });
    return { kind: 'none' };
  }
  const prefix = ctx.config.core_tool_prefix;
  if (tool.name.startsWith(prefix)) {
    const short = tool.name.slice(prefix.length);
    if (ctx.config.g1.core_write_tools.includes(short)) ctx.store.append(id, { type: 'core_write', tool: short });
    // task tocada: a do input (claim/update) ou a criada (id na resposta do create_task)
    const taskId = str(tool.input.task_id) ?? (short === 'create_task' ? (CREATED_ID.exec(JSON.stringify(ev.toolResponse))?.[1] ?? null) : null);
    if (taskId && ID_REF.test(taskId)) ctx.store.append(id, { type: 'task', task_id: taskId.toLowerCase() });
    return { kind: 'none' };
  }
  const command = str(tool.input.command);
  if (command && COMMIT_COMMAND.test(command)) {
    const dir = commitDir(tool);
    const m = COMMIT_LINE.exec(JSON.stringify(ev.toolResponse));
    if (m?.[2]) {
      ctx.store.append(id, { type: 'commit', sha: m[2], branch: m[1] ?? null, dir });
    } else {
      // `git commit -q` não imprime [branch sha]: o HEAD do diretório é o commit (repetido não conta duas vezes).
      const head = run(['rev-parse', '--short', 'HEAD'], dir);
      const branch = run(['branch', '--show-current'], dir).out.trim();
      if (head.status === 0 && head.out.trim()) ctx.store.append(id, { type: 'commit', sha: head.out.trim(), branch: branch || null, dir });
    }
    return { kind: 'none' };
  }
  for (const w of fileWrites(ctx.config, tool)) ctx.store.append(id, { type: 'file', path: w.abs });
  return { kind: 'none' };
}

// ─────────────────────────── turn.end ───────────────────────────
export async function onTurnEnd(ctx: HookContext, ev: HookEvent): Promise<HookResult> {
  let state = ctx.store.read(ev.conversationId) ?? newState(ctx, ev);
  const t = transcriptSummary(ctx, ev);

  const fired: GateFired[] = [];
  if (!ev.stopActive) {
    const input = {
      t,
      conversationId: ev.conversationId,
      projectSlug: state.project_slug,
      contextSoftLimit: state.context_soft_limit,
      g2AlreadyFired: state.g2_fired,
    };
    const g2 = g2ContextBudget(input);
    const g1 = g1Checkpoint(ctx.config, input);
    if (g2) {
      fired.push(g2);
      state = { ...state, g2_fired: true };
      ctx.store.write(state);
    }
    if (g1) fired.push(g1);
    // regra 'tasks': só quando o G1 de checkpoint não disparou (ele já lista as tasks sem atualização)
    const tasks = g1 ? null : g1TaskUpdates(input, state.tasks_warned);
    if (tasks) fired.push(tasks);
    if (g1 || tasks) {
      const warned = [...new Set([...state.tasks_warned, ...taskWarningKeys(t)])];
      if (warned.length !== state.tasks_warned.length) {
        state = { ...state, tasks_warned: warned };
        ctx.store.write(state);
      }
    }
    for (const f of fired) ctx.store.appendGate(ev.conversationId, f);
  }

  if (ctx.store.hasSpool(ev.conversationId) || !state.session_id) {
    let db: Db | null = null;
    try {
      db = await openDb(ctx.config, ev.client);
      await flush(ctx, db, state, t, false);
    } catch (e) {
      logError(ctx.config, 'turn.end flush (fica no spool para o próximo)', e);
    } finally {
      await db?.close();
    }
  }
  return fired.length ? { kind: 'block', message: fired.map((f) => f.message).join('\n\n') } : { kind: 'none' };
}

// ─────────────────────────── context.compact ───────────────────────────
export async function onCompact(ctx: HookContext, ev: HookEvent): Promise<HookResult> {
  ctx.store.append(ev.conversationId, { type: 'compact' });
  const state = ctx.store.read(ev.conversationId) ?? newState(ctx, ev);
  let db: Db | null = null;
  try {
    db = await openDb(ctx.config, ev.client);
    await flush(ctx, db, state, transcriptSummary(ctx, ev), false);
  } catch (e) {
    logError(ctx.config, 'context.compact flush', e);
  } finally {
    await db?.close();
  }
  return { kind: 'none' };
}

// ─────────────────────────── session.end ───────────────────────────
function spawnClose(ctx: HookContext, client: string, conversationId: string): void {
  const child = spawn(process.execPath, [ctx.entry, 'close', client, conversationId], { detached: true, stdio: 'ignore', windowsHide: true });
  child.unref();
}

export function onSessionEnd(ctx: HookContext, ev: HookEvent): HookResult {
  const state = ctx.store.read(ev.conversationId) ?? newState(ctx, ev);
  ctx.store.write({ ...state, ended: true, transcript_path: ev.transcriptPath ?? state.transcript_path });
  spawnClose(ctx, ev.client, ev.conversationId);
  return { kind: 'none' };
}

function retryPendingCloses(ctx: HookContext, current: string): void {
  for (const id of ctx.store.pendingClosed()) {
    if (id !== current) {
      const state = ctx.store.read(id);
      if (state) spawnClose(ctx, state.client, id);
    }
  }
}

// Worker destacado: uso e custo do transcript inteiro, spool restante, fim da conversa.
export async function closeConversation(ctx: HookContext, client: string, conversationId: string): Promise<void> {
  const state = ctx.store.read(conversationId);
  if (!state?.ended) return;
  ctx.store.recoverOrphanFlushes(conversationId);
  const t = transcriptSummary(ctx, { client, transcriptPath: state.transcript_path, conversationId });
  const db = await openDb(ctx.config, client);
  try {
    await flush(ctx, db, state, t, true);
    ctx.store.remove(conversationId);
  } finally {
    await db.close();
  }
}
