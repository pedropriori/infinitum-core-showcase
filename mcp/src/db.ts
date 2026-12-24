// Conexão com o Infinitum Core (Neon).
//
// Regras não-negociáveis:
// 1. Conectar SEMPRE como infinitum_core_app, nunca neondb_owner (que tem
//    rolbypassrls=true e ignora RLS mesmo com FORCE).
// 2. Conectar SEMPRE pela connection string DIRETA (sem "-pooler" no host) —
//    o RLS depende de `app.current_account_id` persistir na sessão, e o
//    pooler do Neon (PgBouncer, transaction mode) não garante isso entre
//    queries.
// 3. Toda conexão física NOVA precisa definir a conta antes de qualquer outra
//    query. O jeito ingênuo — `pool.on('connect', client => client.query(SET))`
//    — tem uma corrida real: o Pool não espera esse handler terminar antes de
//    entregar a conexão pra próxima query pendente, então a primeira query
//    real pode rodar antes do SET completar (RLS falha fechado: retorna vazio,
//    silenciosamente). Por isso aqui SEMPRE fazemos pool.connect() manual,
//    definimos a conta nessa mesma conexão física antes de liberá-la pra uso, e
//    só marcamos como "pronta" depois — nunca via pool.query() direto.
//
// O pool nasce na primeira query (não no import): quem importa este módulo só para tipos ou
// testes puros não precisa de banco, e a falta de configuração vira erro com código na hora do uso.
import pg, { type PoolClient } from 'pg';
import { z } from 'zod';
import type { Q } from './harness/domain.ts';
import { CoreError } from './harness/errors.ts';

const { Pool } = pg;

// Conexões simultâneas por processo: um processo MCP atende uma conversa, poucas queries em paralelo.
const POOL_MAX = 3;

interface DbConfig {
  url: string;
  accountId: string;
}

let config: DbConfig | null = null;
let pool: pg.Pool | null = null;

function loadConfig(): DbConfig {
  if (config) return config;
  const url = process.env.DATABASE_URL;
  const accountId = process.env.INFINITUM_ACCOUNT_ID;
  if (!url) throw new CoreError('CONFIG_MISSING', 'DATABASE_URL não definida (ver .env.example).');
  if (!accountId) throw new CoreError('CONFIG_MISSING', 'INFINITUM_ACCOUNT_ID não definida (ver .env.example).');
  if (!z.uuid().safeParse(accountId).success) {
    throw new CoreError('CONFIG_MISSING', `INFINITUM_ACCOUNT_ID não é um uuid: '${accountId}'.`);
  }
  if (url.includes('-pooler')) {
    throw new CoreError(
      'CONFIG_MISSING',
      'DATABASE_URL aponta para o endpoint pooled do Neon (-pooler). RLS depende da conta persistir na ' +
        'sessão — use a connection direta.'
    );
  }
  config = { url, accountId };
  return config;
}

export function accountId(): string {
  return loadConfig().accountId;
}

export function getPool(): pg.Pool {
  if (pool) return pool;
  const created = new Pool({ connectionString: loadConfig().url, max: POOL_MAX });
  created.on('error', (err) => {
    // Conexão ociosa caiu (comum com scale-to-zero do Neon) — não derruba o processo,
    // a próxima query pega uma conexão nova do pool.
    console.error('[db] erro em conexão ociosa do pool:', err.message);
  });
  pool = created;
  return pool;
}

export async function closePool(): Promise<void> {
  if (!pool) return;
  const current = pool;
  pool = null;
  await current.end();
}

// Conexões físicas que já definiram a conta nesta sessão do processo. Uma vez definida, a
// app.current_account_id persiste na conexão até ela cair — só na primeira vez que a vemos.
const readyConnections = new WeakSet<PoolClient>();

// Define a conta da conexão (parametrizado: set_config, não SET com string montada).
export async function prepareConnection(client: PoolClient): Promise<void> {
  if (readyConnections.has(client)) return;
  await client.query(`SELECT set_config('app.current_account_id', $1, false)`, [accountId()]);
  readyConnections.add(client);
}

function queryOn(client: PoolClient): Q {
  return (text, params) => client.query(text, params);
}

export const query: Q = async (text, params) => {
  const client = await getPool().connect();
  try {
    await prepareConnection(client);
    return await queryOn(client)(text, params);
  } finally {
    client.release();
  }
};

// Várias escritas que entram juntas ou nenhuma (checkpoint: sessão + tasks das perguntas
// excedentes). fn recebe um q com a mesma assinatura de query, preso a uma conexão só.
export async function withTransaction<T>(fn: (q: Q) => Promise<T>): Promise<T> {
  const client = await getPool().connect();
  try {
    await prepareConnection(client);
    await client.query('BEGIN');
    const result = await fn(queryOn(client));
    await client.query('COMMIT');
    return result;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally {
    client.release();
  }
}
