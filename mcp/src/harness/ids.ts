// Id curto (relatório de desperdício 2026-10-06 §7.1): toda tool aceita o UUID inteiro ou um prefixo de
// 8+ hex, que é como o humano, o brief e os commits citam tasks e decisões. O prefixo vira o UUID antes
// do domínio ver a entrada; as respostas devolvem o id de 8 (verbose:true devolve o inteiro).
// Sem driver: o hook usa a mesma resolução no flush.
import type { Q } from './domain.ts';
import { CoreError, notFound } from './errors.ts';

export const SHORT_ID_LENGTH = 8;
// UUID inteiro ou prefixo: 8 hex, depois até 28 de hex e hífen (o UUID inteiro tem 36).
export const ID_REF = /^[0-9a-fA-F]{8}[0-9a-fA-F-]{0,28}$/;
const FULL_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ANY_UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;

export type IdEntity = 'task' | 'decision' | 'session' | 'story' | 'capture';

// Campo da entrada → entidade. Vale em qualquer nível (task_updates[].task_id, next_steps[].story_id,
// links.decisions…), porque o nome do campo diz o que ele aponta em todas as tools.
const FIELD_ENTITY: Readonly<Record<string, IdEntity>> = {
  task_id: 'task',
  task_ids: 'task',
  existing_task_id: 'task',
  blocked_by: 'task',
  depends_on_add: 'task',
  depends_on_remove: 'task',
  tasks_touched: 'task',
  decision_id: 'decision',
  supersedes: 'decision',
  decisions: 'decision',
  session_id: 'session',
  sessions: 'session',
  story_id: 'story',
  next_story_id: 'story',
  capture_id: 'capture',
  capture: 'capture',
};

// Rótulo do candidato no [AMBIGUOUS_ID]: o que o modelo precisa para escolher sem outra chamada.
const LABEL_SQL: Readonly<Record<IdEntity, string>> = {
  task: `SELECT id::text AS id, title AS label FROM task`,
  decision: `SELECT id::text AS id, title AS label FROM decision`,
  story: `SELECT id::text AS id, title AS label FROM story`,
  session: `SELECT id::text AS id, to_char(started_at, 'YYYY-MM-DD HH24:MI') AS label FROM session`,
  capture: `SELECT id::text AS id, left(coalesce(text, url, object_ref, ''), 60) AS label FROM capture`,
};
const AMBIGUOUS_SHOWN = 5;

export function isFullUuid(id: string): boolean {
  return FULL_UUID.test(id);
}

export function shortId(id: string): string {
  return id.slice(0, SHORT_ID_LENGTH);
}

// Prefixo → faixa de UUIDs [menor, maior] que começam com ele: usa o índice da chave primária
// (id::text LIKE não usaria).
function prefixRange(prefix: string): [string, string] {
  const hex = prefix.replace(/-/g, '').toLowerCase();
  const pad = (fill: string) => {
    const h = hex.padEnd(32, fill);
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
  };
  return [pad('0'), pad('f')];
}

// Um prefixo → o UUID inteiro. Nenhum: NOT_FOUND da entidade; mais de um: AMBIGUOUS_ID com os candidatos.
export async function resolveId(q: Q, entity: IdEntity, ref: string): Promise<string> {
  if (isFullUuid(ref)) return ref.toLowerCase();
  if (!ID_REF.test(ref)) throw new CoreError('INVALID_FIELD', `id '${ref}' mal formado.`, 'use o UUID inteiro ou um prefixo de 8+ caracteres hexadecimais.');
  const [low, high] = prefixRange(ref);
  const res = await q<{ id: string; label: string }>(`${LABEL_SQL[entity]} WHERE id BETWEEN $1::uuid AND $2::uuid ORDER BY id LIMIT $3`, [
    low,
    high,
    AMBIGUOUS_SHOWN + 1,
  ]);
  const [only, ...rest] = res.rows;
  if (!only) throw notFound(entity, ref);
  if (rest.length === 0) return only.id;
  const shown = res.rows.slice(0, AMBIGUOUS_SHOWN).map((r) => `«${r.label}» (${r.id})`);
  throw new CoreError(
    'AMBIGUOUS_ID',
    `prefixo '${ref}' casa com mais de um registro: ${shown.join('; ')}${res.rows.length > AMBIGUOUS_SHOWN ? '; …' : ''}.`,
    'repita com mais caracteres do id (ou o UUID inteiro) do candidato certo.'
  );
}

// Entrada de uma tool com os prefixos trocados pelo UUID inteiro, em qualquer nível. Campo sem id
// (texto, slug, conversation_id) passa intacto.
export async function resolveInputIds<T>(q: Q, input: T): Promise<T> {
  return (await walk(q, input, null)) as T;
}

async function walk(q: Q, value: unknown, entity: IdEntity | null): Promise<unknown> {
  if (typeof value === 'string') return entity ? resolveId(q, entity, value) : value;
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    for (const item of value) out.push(await walk(q, item, entity));
    return out;
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, v] of Object.entries(value)) out[key] = await walk(q, v, FIELD_ENTITY[key] ?? null);
    return out;
  }
  return value;
}

// Saída com todo UUID encurtado para 8, inclusive dentro de texto. conversation_id fica inteiro: é o
// id do cliente (o hook e o checkpoint casam por igualdade), não um registro do Core.
const KEEP_FULL = new Set(['conversation_id']);

export function shortenIds(value: unknown): unknown {
  return shorten(value, null);
}

function shorten(value: unknown, key: string | null): unknown {
  if (typeof value === 'string') return key !== null && KEEP_FULL.has(key) ? value : value.replace(ANY_UUID, (id) => shortId(id).toLowerCase());
  if (value instanceof Date) return value;
  if (Array.isArray(value)) return value.map((v) => shorten(v, key));
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, shorten(v, k)]));
  }
  return value;
}
