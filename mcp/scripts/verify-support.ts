// Base dos scripts verify-00N: conexão direta como infinitum_core_app (opcionalmente noutro branch
// Neon via VERIFY_HOST), lista de checagens e saída com código 1 se alguma falhar.
import '../src/env.ts';
import pg from 'pg';
import { accountId } from '../src/db.ts';

export interface Check {
  name: string;
  ok: boolean;
  detail: string;
}

export function verifyUrl(): URL {
  const raw = process.env.DATABASE_URL;
  if (!raw) throw new Error('DATABASE_URL não definida (ver .env.example)');
  const url = new URL(raw);
  if (process.env.VERIFY_HOST) url.hostname = process.env.VERIFY_HOST;
  if (url.hostname.includes('-pooler')) throw new Error('conexão pooled recusada');
  return url;
}

export async function connect(url: URL): Promise<pg.Client> {
  const c = new pg.Client({ connectionString: url.toString() });
  await c.connect();
  await c.query(`SELECT set_config('app.current_account_id', $1, false)`, [accountId()]);
  return c;
}

export function report(results: Check[], url: URL): number {
  for (const r of results) console.log(`${r.ok ? 'ok  ' : 'FAIL'} ${r.name}${r.detail ? ' — ' + r.detail : ''}`);
  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} ok (host ${url.hostname})`);
  return failed ? 1 : 0;
}

export function firstRow<R>(res: pg.QueryResult<R & pg.QueryResultRow>, what: string): R {
  const row = res.rows[0];
  if (!row) throw new Error(`consulta sem linha: ${what}`);
  return row;
}
