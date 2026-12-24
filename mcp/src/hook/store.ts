// Escritas do hook no Core. Mesma linha de sessão que o checkpoint do MCP atualiza
// (UNIQUE account_id, client, conversation_id): o hook grava fatos, uso e custo; o agente grava
// intenção. Tudo recebe um Q para rodar dentro de transação (withTransaction) e nos testes (ROLLBACK).
import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import type { Actor, Q } from '../harness/domain.ts';
import { CoreError } from '../harness/errors.ts';
import { isFullUuid, resolveId } from '../harness/ids.ts';
import { SessionCostSchema, sessionCostFromFacts, type SessionCost, type MissingCostSource } from '../harness/session-cost.ts';
import type { Price } from './config.ts';
import type { SpoolLine } from './state.ts';
import type { ModelUsage } from './transcript.ts';

// Tetos das listas em session.facts: o que é contagem continua contando; a lista guarda os primeiros.
export const FACT_LIST_MAX = 200;

export interface SessionFacts {
  cost?: SessionCost;
  tasks: string[];
  core_writes: Record<string, number>;
  commits: { sha: string; branch: string | null; dir: string }[];
  files: string[];
  files_total: number;
  tool_errors: Record<string, number>;
  compactions: number;
  gates: Record<string, number>;
}

export function emptyFacts(): SessionFacts {
  return { tasks: [], core_writes: {}, commits: [], files: [], files_total: 0, tool_errors: {}, compactions: 0, gates: {} };
}

const counts = z.record(z.string(), z.number()).default({});
const SessionFactsSchema = z.object({
  cost: SessionCostSchema.optional(),
  tasks: z.array(z.string()).default([]),
  core_writes: counts,
  commits: z.array(z.object({ sha: z.string(), branch: z.string().nullable(), dir: z.string() })).default([]),
  files: z.array(z.string()).default([]),
  files_total: z.number().default(0),
  tool_errors: counts,
  compactions: z.number().default(0),
  gates: counts,
});

// session.facts vem do banco como jsonb livre (linhas antigas têm '{}'): completa o que faltar.
// Fatos legados malformados recomeçam do vazio; cobertura inválida falha explicitamente.
export function normalizeFacts(raw: unknown): SessionFacts {
  const cost = raw !== null && typeof raw === 'object' && 'cost' in raw ? sessionCostFromFacts(raw) : null;
  const parsed = SessionFactsSchema.safeParse(raw);
  return parsed.success ? parsed.data : { ...emptyFacts(), ...(cost ? { cost } : {}) };
}

function bump(map: Record<string, number>, key: string): void {
  map[key] = (map[key] ?? 0) + 1;
}

// Caminho relativo à raiz Infinitum quando está dentro dela (ponteiro portável entre máquinas).
export function portablePath(p: string, infinitumRoot: string): string {
  const rel = path.relative(infinitumRoot, p);
  return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel.split(path.sep).join('/') : p;
}

export function mergeFacts(facts: SessionFacts, lines: SpoolLine[], infinitumRoot: string): SessionFacts {
  const f: SessionFacts = structuredClone(facts);
  for (const l of lines) {
    switch (l.type) {
      case 'task':
        if (!f.tasks.includes(l.task_id) && f.tasks.length < FACT_LIST_MAX) f.tasks.push(l.task_id);
        break;
      case 'core_write':
        bump(f.core_writes, l.tool);
        break;
      case 'commit':
        if (!f.commits.some((c) => c.sha === l.sha) && f.commits.length < FACT_LIST_MAX) {
          f.commits.push({ sha: l.sha, branch: l.branch, dir: portablePath(l.dir, infinitumRoot) });
        }
        break;
      case 'file': {
        const p = portablePath(l.path, infinitumRoot);
        if (!f.files.includes(p)) {
          f.files_total += 1;
          if (f.files.length < FACT_LIST_MAX) f.files.push(p);
        }
        break;
      }
      case 'tool_error':
        bump(f.tool_errors, l.tool);
        break;
      case 'compact':
        f.compactions += 1;
        break;
      case 'gate':
        bump(f.gates, `${l.gate}:${l.verdict}`);
        break;
    }
  }
  return f;
}

export interface SessionUsage {
  models: Record<string, ModelUsage>;
  max_context: number;
  last_context: number;
  calls: number;
}

export function costUsd(usage: Record<string, ModelUsage>, pricing: Record<string, Price>, missingSources: MissingCostSource[] = []): SessionCost {
  let total = 0;
  let priced = false;
  const unpricedModels: string[] = [];
  for (const [model, u] of Object.entries(usage)) {
    const p = pricing[model];
    if (!p) { unpricedModels.push(model); continue; }
    priced = true;
    total +=
      (u.input * p.input + u.cache_read * p.cache_read + u.cache_write_5m * p.cache_write_5m + u.cache_write_1h * p.cache_write_1h + u.output * p.output) /
      1e6;
  }
  const missing = [...new Set(missingSources)].sort();
  return {
    cost_usd: priced ? Math.round(total * 10000) / 10000 : null,
    coverage: !priced ? 'unknown' : unpricedModels.length || missing.length ? 'partial' : 'complete',
    unpriced_models: unpricedModels.sort(),
    missing_sources: missing,
  };
}

interface ProjectPath { id: string; slug: string; root: string }
type ProjectRef = Pick<ProjectPath, 'id' | 'slug'>;

function projectAt(rows: ProjectPath[], cwd: string): ProjectRef | null {
  const norm = (p: string): string => path.resolve(p).toLowerCase();
  const here = norm(cwd);
  let best: { id: string; slug: string; len: number } | null = null;
  for (const row of rows) {
    const root = norm(row.root);
    const inside = here === root || here.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
    if (inside && (!best || root.length > best.len)) best = { id: row.id, slug: row.slug, len: root.length };
  }
  return best ? { id: best.id, slug: best.slug } : null;
}

const execGit = promisify(execFile);

async function mainWorktree(cwd: string): Promise<string | null> {
  let stdout: string;
  try {
    // O Git lista o checkout principal primeiro. -z preserva espaços, aspas e quebras
    // de linha; não supomos que o common-dir seja <repo>/.git (separate-git-dir).
    ({ stdout } = await execGit('git', ['worktree', 'list', '--porcelain', '-z'], {
      cwd, encoding: 'utf8', windowsHide: true, timeout: 3000, maxBuffer: 1024 * 1024,
      env: { ...process.env, LC_ALL: 'C' },
    }));
  } catch (e) {
    // Pasta sem Git é um caso normal. Falta do executável, timeout, permissões ou
    // metadados quebrados são falhas explícitas, registradas pelo hook no errors.log.
    const stderr = typeof e === 'object' && e !== null && 'stderr' in e && typeof e.stderr === 'string' ? e.stderr : '';
    if (/^fatal: not a git repository \(or any of the parent directories\): \.git\r?$/m.test(stderr)) return null;
    throw new CoreError('CONFIG_MISSING', `[CONFIG_MISSING] Não foi possível identificar o checkout principal de '${cwd}': ${e instanceof Error ? e.message : String(e)}. Verifique Git no PATH, acesso ao diretório e git worktree list; depois reabra a sessão.`);
  }
  const first = stdout.split('\0')[0];
  if (!first?.startsWith('worktree ') || first.length === 'worktree '.length) {
    throw new CoreError('DATA_INVALID', '[DATA_INVALID] git worktree list não retornou o checkout principal. Verifique os metadados com git worktree list antes de reabrir a sessão.');
  }
  return first.slice('worktree '.length);
}

// Caminho cadastrado mais específico primeiro; worktree externa herda o projeto
// do checkout principal. Uma única leitura do Core, sem cadastrar cada worktree.
export async function projectForCwd(q: Q, cwd: string, machine: string | null): Promise<{ id: string; slug: string } | null> {
  if (!machine) return null;
  const res = await q<ProjectPath>(
    `SELECT id, slug, paths->>$1 AS root FROM project WHERE paths ? $1`,
    [machine]
  );
  const direct = projectAt(res.rows, cwd);
  if (direct || res.rows.length === 0) return direct;
  const principal = await mainWorktree(cwd);
  return principal ? projectAt(res.rows, principal) : null;
}

export interface OpenSessionInput {
  actor: Actor;
  client: string;
  conversationId: string;
  projectId: string | null;
  harnessVersion: string;
  startedAt: Date;
}

// session.start: cria (ou reencontra, em resume/compact) a linha da conversa. ended_at fica NULL
// até o fechamento, que só este hook grava (flushToCore com close); conversa encerrada e retomada
// volta a aberta. O checkpoint do MCP, quando vier com este conversation_id, atualiza a mesma linha.
// last_seen_at: sinal de vida da conversa para a reserva de task (migration 008).
export async function openSession(q: Q, input: OpenSessionInput): Promise<string> {
  const res = await q<{ id: string }>(
    `INSERT INTO session (account_id, project_id, actor_id, started_at, client, conversation_id, harness_version, last_seen_at)
     VALUES (current_account(), $1, $2, $3, $4, $5, $6, clock_timestamp())
     ON CONFLICT ON CONSTRAINT session_conversation_unique DO UPDATE SET
       project_id      = COALESCE(session.project_id, EXCLUDED.project_id),
       harness_version = EXCLUDED.harness_version,
       ended_at        = NULL,
       last_seen_at    = clock_timestamp()
     RETURNING id`,
    [input.projectId, input.actor.id, input.startedAt, input.client, input.conversationId, input.harnessVersion]
  );
  const row = res.rows[0];
  if (!row) throw new Error('upsert de session sem RETURNING — RLS/account errado');
  return row.id;
}

export interface FlushInput {
  sessionId: string;
  actor: Actor;
  client: string;
  harnessVersion: string;
  lines: SpoolLine[];
  infinitumRoot: string;
  usage: SessionUsage | null;
  cost: SessionCost | null;
  close: boolean;
  // Do transcript (conversa inteira até aqui): completa o que o PostToolUse não viu.
  transcript: { coreWrites: Record<string, number>; taskIds: string[] } | null;
}

// O spool soma a cada flush; o transcript já é o total. Por chave vale o maior: no Claude os dois
// batem, no Codex (PostToolUse não vê o MCP) só o transcript conta.
export function mergeTranscriptFacts(facts: SessionFacts, transcript: FlushInput['transcript']): SessionFacts {
  if (!transcript) return facts;
  const f: SessionFacts = structuredClone(facts);
  for (const [tool, n] of Object.entries(transcript.coreWrites)) f.core_writes[tool] = Math.max(f.core_writes[tool] ?? 0, n);
  for (const id of transcript.taskIds) {
    const taskId = id.toLowerCase();
    if (!f.tasks.includes(taskId) && f.tasks.length < FACT_LIST_MAX) f.tasks.push(taskId);
  }
  return f;
}

// A conversa cita tasks por id curto (as tools aceitam); session.tasks_touched e facts guardam o UUID.
// Prefixo que não acha task ou é ambíguo fica de fora (fail-open: fato a menos, nunca flush falho).
async function withFullTaskIds(q: Q, input: FlushInput): Promise<FlushInput> {
  const full = new Map<string, string | null>();
  const resolve = async (ref: string): Promise<string | null> => {
    const key = ref.toLowerCase();
    if (isFullUuid(key)) return key;
    if (!full.has(key)) {
      try {
        full.set(key, await resolveId(q, 'task', key));
      } catch (e) {
        if (!(e instanceof CoreError)) throw e;
        full.set(key, null);
      }
    }
    return full.get(key) ?? null;
  };
  const lines: SpoolLine[] = [];
  for (const l of input.lines) {
    if (l.type !== 'task') lines.push(l);
    else {
      const taskId = await resolve(l.task_id);
      if (taskId) lines.push({ ...l, task_id: taskId });
    }
  }
  if (!input.transcript) return { ...input, lines };
  const taskIds: string[] = [];
  for (const id of input.transcript.taskIds) {
    const taskId = await resolve(id);
    if (taskId) taskIds.push(taskId);
  }
  return { ...input, lines, transcript: { ...input.transcript, taskIds } };
}

// Aplica o spool: fatos na sessão, tasks tocadas, um event gate.fired por disparo (sem conteúdo).
// Com usage, grava uso e custo; com close, marca o fim da conversa — clock_timestamp(), não now():
// ended_at = checkpoint_at é a marca do fim que o checkpoint antigo gravava (sessionStateSql).
// Sem close (fim de turno, compactação) a conversa está viva: apaga esse fim falso. O processo MCP
// aberto antes da troca de código segue regravando-o a cada checkpoint, e o hook roda o código novo.
// Todo flush (fim de turno, compactação, close) é sinal de vida: last_seen_at no mesmo UPDATE (migration 008).
export async function flushToCore(q: Q, raw: FlushInput): Promise<{ gates: number; facts: SessionFacts }> {
  const input = await withFullTaskIds(q, raw);
  const cur = await q<{ facts: unknown }>(`SELECT facts FROM session WHERE id = $1 FOR UPDATE`, [input.sessionId]);
  if (!cur.rows[0]) throw new Error(`session ${input.sessionId} não encontrada (RLS/account?)`);
  const facts = mergeTranscriptFacts(mergeFacts(normalizeFacts(cur.rows[0].facts), input.lines, input.infinitumRoot), input.transcript);
  // Mesmo cálculo alimenta os dois campos. NULL novo limpa o custo antigo; ausência preserva.
  if (input.cost) {
    sessionCostFromFacts({ cost: input.cost });
    facts.cost = input.cost;
  }
  const tasks = [
    ...new Set([
      ...input.lines.flatMap((l) => (l.type === 'task' ? [l.task_id] : [])),
      ...(input.transcript?.taskIds.map((id) => id.toLowerCase()) ?? []),
    ]),
  ];

  await q(
    `UPDATE session SET
       facts         = $2::jsonb,
       tasks_touched = ARRAY(SELECT DISTINCT unnest(tasks_touched || $3::uuid[])),
       usage         = COALESCE($4::jsonb, usage),
       cost_usd      = CASE WHEN $7::boolean THEN $5::numeric ELSE cost_usd END,
       ended_at      = CASE WHEN $6 THEN clock_timestamp()
                            WHEN ended_at = checkpoint_at THEN NULL
                            ELSE ended_at END,
       last_seen_at  = clock_timestamp()
     WHERE id = $1`,
    [input.sessionId, JSON.stringify(facts), tasks, input.usage ? JSON.stringify(input.usage) : null, input.cost?.cost_usd ?? null, input.close, input.cost !== null]
  );

  const gates = input.lines.filter((l) => l.type === 'gate');
  for (const g of gates) {
    await q(
      `INSERT INTO event (account_id, actor_id, verb, subject_kind, subject_id, payload, occurred_at)
       VALUES (current_account(), $1, 'gate.fired', 'session', $2, $3::jsonb, $4)`,
      [
        input.actor.id,
        input.sessionId,
        JSON.stringify({ gate: g.gate, verdict: g.verdict, rule: g.rule, hash: g.hash, client: input.client, harness_version: input.harnessVersion }),
        g.at,
      ]
    );
  }
  return { gates: gates.length, facts };
}
