// Leituras do Observatório do painel (spec F2-COCKPIT: e1 Visão, d Sessões, e2 Gates).
// A leitura nasce aqui e o painel a recebe por `npm run core`. Contrato no body da task:
// cada número sai de session.cost_usd, session.usage, session.facts ou do payload de event gate.fired.
// Privacidade (§16 b): só números, ids, nomes de cliente/modelo/gate/regra e ponteiros — nada de
// summary, digest ou texto de pergunta, e facts.files só com caminho dentro do Infinitum.
// O jsonb chega como unknown e passa por zod aqui; fora da forma é DATA_INVALID, nunca zero inventado.
import { z } from 'zod';
import { toCount, type Q, type SessionOutcome, type SessionState } from './domain.ts';
import { CoreError, notFound } from './errors.ts';
import { formatActor } from './format.ts';
import { getPolicy } from './policy.ts';
import { sessionActivitySql, sessionStateSql } from './session-sql.ts';
import { projectIdBySlug } from './tasks.ts';
import { sessionCostFromFacts, type CostCoverage, type MissingCostSource } from './session-cost.ts';

// Fuso em que o dia é contado (o mesmo do painel, lib/fmt.ts): o painel importa daqui.
export const OBSERVATORY_TZ = 'America/Sao_Paulo';
export const OBSERVATORY_DAYS_MAX = 366;

// Mesma forma do SeriesDay do DailySeries (@infinitum/ui molecules.tsx): entra no componente sem conversão.
export interface SeriesDay {
  date: string;
  label: string;
  values: Record<string, number>;
}

// Props do ContextMeter (@infinitum/ui atoms.tsx).
export interface ContextMeterValue {
  value: number;
  mark: number;
  max: number;
}

export interface ObservatoryWindow {
  from: string;
  to: string;
  days: number;
  tz: string;
}

// ── forma do jsonb ───────────────────────────────────────────────────────────

const count = z.number().int().nonnegative();
const UsageModel = z.object({
  calls: count,
  input: count,
  output: count,
  cache_read: count,
  cache_write_1h: count,
  cache_write_5m: count,
});
const UsageFull = z.object({ calls: count, models: z.record(z.string(), UsageModel), max_context: count.nullable(), last_context: count.nullable() });
const Commit = z.object({ sha: z.string(), branch: z.string().nullable(), dir: z.string() });
const FactsFull = z.object({
  files: z.array(z.string()),
  files_total: count,
  tasks: z.array(z.string()),
  commits: z.array(Commit),
  gates: z.record(z.string(), count),
  core_writes: z.record(z.string(), count),
  tool_errors: z.record(z.string(), count),
  compactions: count,
});
// usage = {} até o hook gravar no fim da conversa; facts = {} quando a conversa não passou pelo hook
// (Codex sem hook, record_session). Vazio é "não gravado" (null), não zero.
const Empty = z.object({}).strict();
const GatePayload = z.object({ gate: z.string(), verdict: z.string(), rule: z.string(), client: z.string(), harness_version: z.string() });

type UsageModelRow = z.infer<typeof UsageModel>;
type ParsedUsage = z.infer<typeof UsageFull>;
type ParsedFacts = z.infer<typeof FactsFull>;

function parseJson<T>(schema: z.ZodType<T>, value: unknown, what: string): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new CoreError('DATA_INVALID', `${what} fora da forma esperada pelo Observatório: ${parsed.error.message}`);
  return parsed.data;
}

function parseUsage(value: unknown, sessionId: string): ParsedUsage | null {
  return Empty.safeParse(value).success ? null : parseJson(UsageFull, value, `session.usage de ${sessionId}`);
}

function parseFacts(value: unknown, sessionId: string): ParsedFacts | null {
  return Empty.safeParse(value).success ? null : parseJson(FactsFull, value, `session.facts de ${sessionId}`);
}

// ── contas puras ─────────────────────────────────────────────────────────────

const modelTokens = (m: UsageModelRow): number => m.input + m.output + m.cache_read + m.cache_write_1h + m.cache_write_5m;
const usageTokens = (u: ParsedUsage | null): number => (u ? Object.values(u.models).reduce((s, m) => s + modelTokens(m), 0) : 0);

// Custo somado em décimos de milésimo (numeric(…,4) do banco) para a soma não carregar erro de float.
const COST_SCALE = 10_000;
const toUnits = (usd: number | null): number => (usd === null ? 0 : Math.round(usd * COST_SCALE));
const fromUnits = (units: number): number => units / COST_SCALE;

// Modelo principal: o de mais chamadas (empate: nome, para ser estável).
export function modelsByCalls(u: ParsedUsage | null): string[] {
  if (!u) return [];
  return Object.entries(u.models)
    .sort(([a, x], [b, y]) => y.calls - x.calls || a.localeCompare(b))
    .map(([name]) => name);
}

// Taxa de cache: leitura de cache sobre tudo o que entrou de prompt (input + cache lido + cache escrito).
export function cacheHitRate(models: UsageModelRow[]): number | null {
  const read = models.reduce((s, m) => s + m.cache_read, 0);
  const prompt = models.reduce((s, m) => s + m.input + m.cache_read + m.cache_write_1h + m.cache_write_5m, 0);
  return prompt === 0 ? null : read / prompt;
}

// Caminho dentro do Infinitum: o hook grava relativo à raiz o que está dentro (portablePath) e absoluto o
// que está fora. Relativo sem '..' fica; absoluto (drive, /, \\, ~) ou que sobe da raiz sai.
export function insideInfinitum(p: string): boolean {
  if (p === '' || /^([A-Za-z]:|[\\/]|~)/.test(p)) return false;
  return !p.split(/[\\/]/).includes('..');
}

export function dayLabel(date: string): string {
  const [, month, day] = date.split('-');
  return `${day}/${month}`;
}

// Todo dia da janela com toda chave: o que não aconteceu entra com zero, explícito.
export function seriesDays(calendar: string[], values: Map<string, Record<string, number>>, keys: string[]): SeriesDay[] {
  return calendar.map((date) => {
    const day = values.get(date) ?? {};
    return { date, label: dayLabel(date), values: Object.fromEntries(keys.map((k) => [k, day[k] ?? 0])) };
  });
}

function bump(map: Map<string, Record<string, number>>, day: string, key: string, by: number): void {
  const v = map.get(day) ?? {};
  v[key] = (v[key] ?? 0) + by;
  map.set(day, v);
}

// ── janela e filtros ─────────────────────────────────────────────────────────

function checkDays(days: number): void {
  if (!Number.isInteger(days) || days < 1 || days > OBSERVATORY_DAYS_MAX) {
    throw new CoreError('INVALID_FIELD', `days fora de 1..${OBSERVATORY_DAYS_MAX}: ${days}.`, 'mande o número de dias da janela, terminando hoje (7 = semana).');
  }
}

// Os dias da janela, de generate_series: dia sem dado entra com zero.
async function calendar(q: Q, days: number): Promise<{ window: ObservatoryWindow; dates: string[] }> {
  checkDays(days);
  const res = await q<{ d: string }>(
    `SELECT to_char(d, 'YYYY-MM-DD') AS d
     FROM generate_series((now() AT TIME ZONE $1)::date - ($2::int - 1), (now() AT TIME ZONE $1)::date, interval '1 day') d
     ORDER BY d`,
    [OBSERVATORY_TZ, days]
  );
  const dates = res.rows.map((r) => r.d);
  const from = dates[0];
  const to = dates[dates.length - 1];
  if (from === undefined || to === undefined) throw new CoreError('DATA_INVALID', `generate_series não devolveu os ${days} dias da janela.`);
  return { window: { from, to, days, tz: OBSERVATORY_TZ }, dates };
}

const localDaySql = (col: string): string => `(${col} AT TIME ZONE '${OBSERVATORY_TZ}')::date`;

// ── sessões da janela (base de e1 e d) ──────────────────────────────────────

interface SessionRow {
  id: string;
  day: string;
  started_at: Date;
  at: Date;
  project_slug: string | null;
  client: string | null;
  actor_name: string | null;
  actor_machine: string | null;
  cost_usd: string | null;
  usage: unknown;
  facts: unknown;
  outcome: SessionOutcome | null;
  state: SessionState;
  open_questions: number;
}

interface SessionFilter {
  from: string;
  to: string;
  projectId: string | null;
  client?: string | undefined;
  before?: string | undefined;
  limit?: number | undefined;
  sessionId?: string | undefined;
}

// Sessão conta no dia (no fuso) em que começou. at = última atividade (checkpoint ou fim), senão o
// último sinal do hook, senão o início: conversa só com usage também aparece no Observatório.
async function loadSessions(q: Q, f: SessionFilter): Promise<SessionRow[]> {
  const res = await q<SessionRow>(
    `SELECT s.id, to_char(${localDaySql('s.started_at')}, 'YYYY-MM-DD') AS day, s.started_at,
            COALESCE(${sessionActivitySql('s')}, s.last_seen_at, s.started_at) AS at,
            p.slug AS project_slug, s.client, a.name AS actor_name, a.machine AS actor_machine,
            s.cost_usd, s.usage, s.facts, s.outcome, ${sessionStateSql('s')} AS state,
            cardinality(s.open_questions) AS open_questions
     FROM session s LEFT JOIN project p ON p.id = s.project_id LEFT JOIN actor a ON a.id = s.actor_id
     WHERE ($1::uuid IS NULL OR s.id = $1)
       AND ($1::uuid IS NOT NULL OR ${localDaySql('s.started_at')} BETWEEN $2::date AND $3::date)
       AND ($4::uuid IS NULL OR s.project_id = $4)
       AND ($5::text IS NULL OR s.client = $5)
       AND ($6::timestamptz IS NULL OR s.started_at < $6::timestamptz)
     ORDER BY s.started_at DESC
     LIMIT $7`,
    [f.sessionId ?? null, f.from, f.to, f.projectId, f.client ?? null, f.before ?? null, f.limit ?? null]
  );
  return res.rows;
}

const costOf = (s: SessionRow): number | null => (s.cost_usd === null ? null : Number(s.cost_usd));

// ── e1 · Visão ───────────────────────────────────────────────────────────────

export interface ObservatoryTotals {
  cost_coverage: Record<CostCoverage, number>;
  sessions: number;
  sessions_with_cost: number;
  cost_usd: number;
  tokens: number;
  calls: number;
}

export interface ObservatoryOverview {
  window: ObservatoryWindow;
  context_soft_limit: number;
  today: ObservatoryTotals;
  period: ObservatoryTotals;
  clients: string[];
  daily: { cost: SeriesDay[]; tokens: SeriesDay[]; sessions: SeriesDay[] };
  by_client: { client: string; sessions: number; cost_usd: number; tokens: number; calls: number }[];
  by_model: { model: string; sessions: number; calls: number; input: number; output: number; cache_read: number; cache_write: number; tokens: number; cost_usd: number }[];
  cost_usd_multi_model: number;
  by_project: { project_slug: string | null; sessions: number; cost_usd: number; tokens: number }[];
  context: {
    sessions_with_usage: number;
    avg_max_context: number | null;
    sessions_over_limit: number;
    pct_sessions_over_limit: number | null;
    cache_hit_rate: number | null;
    not_recorded: string[];
  };
}

// Sessão sem client (record_session antigo) entra como 'sem-cliente' para a soma bater com o total.
const NO_CLIENT = 'sem-cliente';
// Indicadores da spec e1 que o usage gravado não tem (só max_context e last_context por sessão).
const NOT_RECORDED = ['contexto no início', 'chamadas acima do limite'];

function totals(rows: { s: SessionRow; u: ParsedUsage | null }[]): ObservatoryTotals {
  const coverage: Record<CostCoverage, number> = { complete: 0, partial: 0, unknown: 0 };
  for (const { s } of rows) coverage[sessionCostFromFacts(s.facts)?.coverage ?? 'unknown'] += 1;
  return {
    cost_coverage: coverage,
    sessions: rows.length,
    sessions_with_cost: rows.filter((r) => r.s.cost_usd !== null).length,
    cost_usd: fromUnits(rows.reduce((t, r) => t + toUnits(costOf(r.s)), 0)),
    tokens: rows.reduce((t, r) => t + usageTokens(r.u), 0),
    calls: rows.reduce((t, r) => t + (r.u?.calls ?? 0), 0),
  };
}

export async function observatoryOverview(q: Q, input: { days: number; project_slug?: string | undefined }): Promise<ObservatoryOverview> {
  const { window, dates } = await calendar(q, input.days);
  const projectId = input.project_slug ? await projectIdBySlug(q, input.project_slug) : null;
  const limit = await getPolicy(q, 'CONTEXT_SOFT_LIMIT', projectId);
  const rows = (await loadSessions(q, { from: window.from, to: window.to, projectId })).map((s) => ({ s, u: parseUsage(s.usage, s.id) }));

  const cost = new Map<string, Record<string, number>>();
  const tokens = new Map<string, Record<string, number>>();
  const sessions = new Map<string, Record<string, number>>();
  const byClient = new Map<string, { sessions: number; cost: number; tokens: number; calls: number }>();
  const byModel = new Map<string, { sessions: number; calls: number; input: number; output: number; cache_read: number; cache_write: number; cost: number }>();
  const byProject = new Map<string | null, { sessions: number; cost: number; tokens: number }>();
  let multiModelCost = 0;

  for (const { s, u } of rows) {
    const client = s.client ?? NO_CLIENT;
    const units = toUnits(costOf(s));
    const tk = usageTokens(u);
    bump(cost, s.day, client, units);
    bump(tokens, s.day, client, tk);
    bump(sessions, s.day, client, 1);

    const c = byClient.get(client) ?? { sessions: 0, cost: 0, tokens: 0, calls: 0 };
    byClient.set(client, { sessions: c.sessions + 1, cost: c.cost + units, tokens: c.tokens + tk, calls: c.calls + (u?.calls ?? 0) });

    const p = byProject.get(s.project_slug) ?? { sessions: 0, cost: 0, tokens: 0 };
    byProject.set(s.project_slug, { sessions: p.sessions + 1, cost: p.cost + units, tokens: p.tokens + tk });

    const models = u ? Object.entries(u.models) : [];
    // Custo é por sessão: só vai para o modelo quando a sessão usou um só; ratear seria inventar número.
    if (models.length > 1) multiModelCost += units;
    for (const [name, m] of models) {
      const b = byModel.get(name) ?? { sessions: 0, calls: 0, input: 0, output: 0, cache_read: 0, cache_write: 0, cost: 0 };
      byModel.set(name, {
        sessions: b.sessions + 1,
        calls: b.calls + m.calls,
        input: b.input + m.input,
        output: b.output + m.output,
        cache_read: b.cache_read + m.cache_read,
        cache_write: b.cache_write + m.cache_write_1h + m.cache_write_5m,
        cost: b.cost + (models.length === 1 ? units : 0),
      });
    }
  }

  const clients = [...byClient.entries()].sort(([a, x], [b, y]) => y.cost - x.cost || a.localeCompare(b)).map(([k]) => k);
  const costDays = seriesDays(dates, cost, clients).map((d) => ({ ...d, values: Object.fromEntries(Object.entries(d.values).map(([k, v]) => [k, fromUnits(v)])) }));
  const withUsage = rows.filter((r) => r.u !== null && r.u.max_context !== null);
  const maxContexts = withUsage.map((r) => r.u?.max_context ?? 0);
  const over = maxContexts.filter((m) => m > limit).length;

  return {
    window,
    context_soft_limit: limit,
    today: totals(rows.filter((r) => r.s.day === window.to)),
    period: totals(rows),
    clients,
    daily: { cost: costDays, tokens: seriesDays(dates, tokens, clients), sessions: seriesDays(dates, sessions, clients) },
    by_client: clients.map((client) => {
      const c = byClient.get(client) ?? { sessions: 0, cost: 0, tokens: 0, calls: 0 };
      return { client, sessions: c.sessions, cost_usd: fromUnits(c.cost), tokens: c.tokens, calls: c.calls };
    }),
    by_model: [...byModel.entries()]
      .map(([model, m]) => ({
        model,
        sessions: m.sessions,
        calls: m.calls,
        input: m.input,
        output: m.output,
        cache_read: m.cache_read,
        cache_write: m.cache_write,
        tokens: m.input + m.output + m.cache_read + m.cache_write,
        cost_usd: fromUnits(m.cost),
      }))
      .sort((a, b) => b.tokens - a.tokens || a.model.localeCompare(b.model)),
    cost_usd_multi_model: fromUnits(multiModelCost),
    by_project: [...byProject.entries()]
      .map(([project_slug, p]) => ({ project_slug, sessions: p.sessions, cost_usd: fromUnits(p.cost), tokens: p.tokens }))
      .sort((a, b) => b.cost_usd - a.cost_usd || b.tokens - a.tokens),
    context: {
      sessions_with_usage: withUsage.length,
      avg_max_context: maxContexts.length ? Math.round(maxContexts.reduce((t, m) => t + m, 0) / maxContexts.length) : null,
      sessions_over_limit: over,
      pct_sessions_over_limit: maxContexts.length ? over / maxContexts.length : null,
      cache_hit_rate: cacheHitRate(rows.flatMap((r) => (r.u ? Object.values(r.u.models) : []))),
      not_recorded: NOT_RECORDED,
    },
  };
}

// ── d · Sessões ──────────────────────────────────────────────────────────────

export interface ObservatorySessionRow {
  cost_coverage: CostCoverage;
  unpriced_models: string[];
  missing_cost_sources: MissingCostSource[];
  id: string;
  started_at: Date;
  at: Date;
  project_slug: string | null;
  client: string | null;
  actor: string | null;
  model: string | null;
  models: string[];
  cost_usd: number | null;
  calls: number | null;
  tokens: number | null;
  context: ContextMeterValue | null;
  last_context: number | null;
  gates: Record<string, number> | null;
  gates_total: number | null;
  outcome: SessionOutcome | null;
  state: SessionState;
  open_questions: number;
  files_total: number | null;
}

export interface ObservatorySessions {
  window: ObservatoryWindow;
  context_scale: { mark: number; max: number };
  rows: ObservatorySessionRow[];
}

function sessionRow(s: SessionRow, u: ParsedUsage | null, f: ParsedFacts | null, scale: { mark: number; max: number }): ObservatorySessionRow {
  const models = modelsByCalls(u);
  const cost = sessionCostFromFacts(s.facts);
  return {
    cost_coverage: cost?.coverage ?? 'unknown',
    unpriced_models: cost?.unpriced_models ?? [],
    missing_cost_sources: cost?.missing_sources ?? [],
    id: s.id,
    started_at: s.started_at,
    at: s.at,
    project_slug: s.project_slug,
    client: s.client,
    actor: formatActor(s.actor_name, s.actor_machine),
    model: models[0] ?? null,
    models,
    cost_usd: costOf(s),
    calls: u?.calls ?? null,
    tokens: u ? usageTokens(u) : null,
    context: u !== null && u.max_context !== null ? { value: u.max_context, mark: scale.mark, max: scale.max } : null,
    last_context: u?.last_context ?? null,
    gates: f?.gates ?? null,
    gates_total: f ? Object.values(f.gates).reduce((t, n) => t + n, 0) : null,
    outcome: s.outcome,
    state: s.state,
    open_questions: toCount(s.open_questions),
    files_total: f?.files_total ?? null,
  };
}

export async function observatorySessions(
  q: Q,
  input: { days: number; project_slug?: string | undefined; client?: string | undefined; limit: number; before?: string | undefined }
): Promise<ObservatorySessions> {
  const { window } = await calendar(q, input.days);
  const projectId = input.project_slug ? await projectIdBySlug(q, input.project_slug) : null;
  const mark = await getPolicy(q, 'CONTEXT_SOFT_LIMIT', projectId);
  const loaded = (await loadSessions(q, { from: window.from, to: window.to, projectId, client: input.client, before: input.before, limit: input.limit })).map((s) => ({
    s,
    u: parseUsage(s.usage, s.id),
    f: parseFacts(s.facts, s.id),
  }));
  // Uma escala só para todas as barras da tabela: comparáveis entre linhas.
  const scale = { mark, max: Math.max(mark, ...loaded.map((r) => r.u?.max_context ?? 0)) };
  return { window, context_scale: scale, rows: loaded.map((r) => sessionRow(r.s, r.u, r.f, scale)) };
}

export interface ObservatorySession extends ObservatorySessionRow {
  usage_by_model: ({ model: string } & UsageModelRow)[];
  facts: {
    tasks: string[];
    commits: { sha: string; branch: string | null; dir: string | null }[];
    files: string[];
    files_hidden: number;
    files_total: number;
    core_writes: Record<string, number>;
    tool_errors: Record<string, number>;
    compactions: number;
  } | null;
}

export async function observatorySession(q: Q, sessionId: string): Promise<ObservatorySession> {
  const [s] = await loadSessions(q, { from: '1970-01-01', to: '1970-01-01', projectId: null, sessionId });
  if (!s) throw notFound('session', sessionId);
  const u = parseUsage(s.usage, s.id);
  const f = parseFacts(s.facts, s.id);
  const projectId = s.project_slug ? await projectIdBySlug(q, s.project_slug) : null;
  const mark = await getPolicy(q, 'CONTEXT_SOFT_LIMIT', projectId);
  const row = sessionRow(s, u, f, { mark, max: Math.max(mark, u?.max_context ?? 0) });
  const files = f ? f.files.filter(insideInfinitum) : [];
  return {
    ...row,
    usage_by_model: modelsByCalls(u).flatMap((model) => {
      const m = u?.models[model];
      return m ? [{ model, ...m }] : [];
    }),
    facts: f
      ? {
          tasks: f.tasks,
          commits: f.commits.map((c) => ({ sha: c.sha, branch: c.branch, dir: insideInfinitum(c.dir) ? c.dir : null })),
          files,
          files_hidden: f.files.length - files.length,
          files_total: f.files_total,
          core_writes: f.core_writes,
          tool_errors: f.tool_errors,
          compactions: f.compactions,
        }
      : null,
  };
}

// ── e2 · Gates ───────────────────────────────────────────────────────────────

export interface ObservatoryGateFiring {
  at: Date;
  gate: string;
  verdict: string;
  rule: string;
  client: string;
  harness_version: string;
  session_id: string | null;
  project_slug: string | null;
}

export interface ObservatoryGates {
  window: ObservatoryWindow;
  total: number;
  keys: string[];
  daily: SeriesDay[];
  by_gate: { gate: string; verdict: string; count: number }[];
  by_client: { client: string; count: number }[];
  by_harness_version: { harness_version: string; count: number; first_at: Date; last_at: Date }[];
  recent: ObservatoryGateFiring[];
}

export const gateKey = (gate: string, verdict: string): string => `${gate}:${verdict}`;

export async function observatoryGates(
  q: Q,
  input: { days: number; project_slug?: string | undefined; client?: string | undefined; harness_version?: string | undefined; recent_limit: number }
): Promise<ObservatoryGates> {
  const { window, dates } = await calendar(q, input.days);
  const projectId = input.project_slug ? await projectIdBySlug(q, input.project_slug) : null;
  const res = await q<{ day: string; occurred_at: Date; payload: unknown; session_id: string | null; project_slug: string | null }>(
    `SELECT to_char(${localDaySql('e.occurred_at')}, 'YYYY-MM-DD') AS day, e.occurred_at, e.payload,
            s.id AS session_id, p.slug AS project_slug
     FROM event e
     LEFT JOIN session s ON e.subject_kind = 'session' AND s.id = e.subject_id
     LEFT JOIN project p ON p.id = s.project_id
     WHERE e.verb = 'gate.fired'
       AND ${localDaySql('e.occurred_at')} BETWEEN $1::date AND $2::date
       AND ($3::uuid IS NULL OR s.project_id = $3)
       AND ($4::text IS NULL OR e.payload->>'client' = $4)
       AND ($5::text IS NULL OR e.payload->>'harness_version' = $5)
     ORDER BY e.occurred_at DESC`,
    [window.from, window.to, projectId, input.client ?? null, input.harness_version ?? null]
  );
  const firings = res.rows.map((r) => ({ r, p: parseJson(GatePayload, r.payload, `payload de gate.fired em ${r.occurred_at.toISOString()}`) }));

  const daily = new Map<string, Record<string, number>>();
  const byGate = new Map<string, { gate: string; verdict: string; count: number }>();
  const byClient = new Map<string, number>();
  const byVersion = new Map<string, { count: number; first_at: Date; last_at: Date }>();
  for (const { r, p } of firings) {
    const key = gateKey(p.gate, p.verdict);
    bump(daily, r.day, key, 1);
    const g = byGate.get(key) ?? { gate: p.gate, verdict: p.verdict, count: 0 };
    byGate.set(key, { ...g, count: g.count + 1 });
    byClient.set(p.client, (byClient.get(p.client) ?? 0) + 1);
    const v = byVersion.get(p.harness_version);
    byVersion.set(
      p.harness_version,
      v
        ? { count: v.count + 1, first_at: r.occurred_at < v.first_at ? r.occurred_at : v.first_at, last_at: r.occurred_at > v.last_at ? r.occurred_at : v.last_at }
        : { count: 1, first_at: r.occurred_at, last_at: r.occurred_at }
    );
  }

  const gates = [...byGate.values()].sort((a, b) => b.count - a.count || gateKey(a.gate, a.verdict).localeCompare(gateKey(b.gate, b.verdict)));
  const keys = gates.map((g) => gateKey(g.gate, g.verdict));
  return {
    window,
    total: firings.length,
    keys,
    daily: seriesDays(dates, daily, keys),
    by_gate: gates,
    by_client: [...byClient.entries()].map(([client, n]) => ({ client, count: n })).sort((a, b) => b.count - a.count || a.client.localeCompare(b.client)),
    by_harness_version: [...byVersion.entries()]
      .map(([harness_version, v]) => ({ harness_version, ...v }))
      .sort((a, b) => b.last_at.getTime() - a.last_at.getTime()),
    recent: firings.slice(0, input.recent_limit).map(({ r, p }) => ({
      at: r.occurred_at,
      gate: p.gate,
      verdict: p.verdict,
      rule: p.rule,
      client: p.client,
      harness_version: p.harness_version,
      session_id: r.session_id,
      project_slug: r.project_slug,
    })),
  };
}
