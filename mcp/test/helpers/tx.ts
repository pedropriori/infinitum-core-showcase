// Transação que sempre termina em ROLLBACK: os testes de escrita rodam contra o banco real sem
// deixar rastro (nem linha, nem event). Mesma regra do db.ts: conta definida antes de tudo.
import { resolveActor } from '../../src/actor.ts';
import { getPool, prepareConnection } from '../../src/db.ts';
import type { Ctx, Q } from '../../src/harness/domain.ts';

export async function withRollback<T>(fn: (ctx: Ctx) => Promise<T>): Promise<T> {
  const actor = await resolveActor();
  const client = await getPool().connect();
  try {
    await prepareConnection(client);
    await client.query('BEGIN');
    const q: Q = (text, params) => client.query(text, params);
    return await fn({ q, actor });
  } finally {
    await client.query('ROLLBACK').catch(() => undefined);
    client.release();
  }
}
