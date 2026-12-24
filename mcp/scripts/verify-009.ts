// Fumaça da migration 009 (sessão dona da mesma conta da task), como infinitum_core_app pela conexão
// direta. Tudo numa transação com ROLLBACK, inclusive a conta temporária B: seguro contra main.
//   node scripts/verify-009.ts                 → banco do .env (main)
//   VERIFY_HOST=<branch-host> node scripts/verify-009.ts → outro branch
//
// Antes da 009 a referência cruzada passa (é o defeito F3 da revisão); depois, é recusada.
// Isolamento de task e de session é conferido separado, nos dois sentidos.
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { accountId } from '../src/db.ts';
import { connect, firstRow, report, verifyUrl, type Check } from './verify-support.ts';

const url = verifyUrl();
const results: Check[] = [];
const check = (name: string, ok: boolean, detail = ''): void => {
  results.push({ name, ok, detail });
};

const c = await connect(url);

async function attempt(sql: string, params: unknown[]): Promise<pg.DatabaseError | null> {
  await c.query('SAVEPOINT s');
  try {
    await c.query(sql, params);
    await c.query('RELEASE SAVEPOINT s');
    return null;
  } catch (e) {
    await c.query('ROLLBACK TO SAVEPOINT s');
    if (e instanceof pg.DatabaseError) return e;
    throw e;
  }
}

async function scalar<T>(sql: string, params: unknown[] = []): Promise<T> {
  return firstRow(await c.query<{ v: T }>(sql, params), sql).v;
}

const asAccount = (id: string): Promise<pg.QueryResult> => c.query(`SELECT set_config('app.current_account_id', $1, true)`, [id]);
const count = (sql: string, params: unknown[]): Promise<number> => scalar<number>(`SELECT count(*)::int AS v FROM ${sql}`, params);

const accountA = accountId();
const accountB = randomUUID();

try {
  await c.query('BEGIN');
  check('conectado como infinitum_core_app', (await scalar<string>(`SELECT current_user AS v`)) === 'infinitum_core_app');

  // Catálogo
  const fk = await scalar<string | null>(`SELECT pg_get_constraintdef(oid) AS v FROM pg_constraint WHERE conname = 'task_claimed_session_fkey'`);
  check(
    'FK composta (account_id, claimed_session) → session(account_id, id), SET NULL só da sessão',
    fk === 'FOREIGN KEY (account_id, claimed_session) REFERENCES session(account_id, id) ON DELETE SET NULL (claimed_session)',
    fk ?? 'sem FK'
  );
  check('FK validada', (await scalar<boolean | null>(`SELECT convalidated AS v FROM pg_constraint WHERE conname = 'task_claimed_session_fkey'`)) === true);
  check('UNIQUE (account_id, id) em session', (await count(`pg_constraint WHERE conname = 'session_account_id_id_unique' AND contype = 'u'`, [])) === 1);
  const policy = await scalar<string>(`SELECT description AS v FROM policy WHERE key = 'TASK_OWNER_ACTIVE_MINUTES' AND project_id IS NULL`);
  check('policy TASK_OWNER_ACTIVE_MINUTES descreve ativa = aberta', /está aberta/.test(policy), policy.slice(0, 80));
  check('policy TASK_OWNER_ACTIVE_MINUTES descreve pode estar ativa (010)', /pode estar ativa/.test(policy), policy.slice(0, 80));

  // Conta A: actor, projeto, task e sessão
  const agentA = await scalar<string>(`SELECT id AS v FROM actor WHERE kind = 'agent' ORDER BY name LIMIT 1`);
  const projectA = await scalar<string>(`SELECT id AS v FROM project WHERE slug = 'infinitum-core'`);
  const newTask = (account: string, project: string, actor: string): Promise<string> =>
    scalar<string>(`INSERT INTO task (account_id, project_id, title, created_by) VALUES ($1, $2, 'verify-009', $3) RETURNING id AS v`, [account, project, actor]);
  const newSession = (account: string, actor: string): Promise<string> =>
    scalar<string>(
      `INSERT INTO session (account_id, actor_id, started_at, client, conversation_id) VALUES ($1, $2, now(), 'verify-009', $3) RETURNING id AS v`,
      [account, actor, randomUUID()]
    );
  const taskA = await newTask(accountA, projectA, agentA);
  const sessionA = await newSession(accountA, agentA);

  // Conta B temporária (bootstrap: a conta corrente precisa ser B antes do INSERT em account)
  await asAccount(accountB);
  await c.query(`INSERT INTO account (id, name) VALUES ($1, 'verify-009 B')`, [accountB]);
  const agentB = await scalar<string>(`INSERT INTO actor (account_id, kind, name, machine) VALUES ($1, 'agent', 'verify-009', 'b') RETURNING id AS v`, [accountB]);
  const projectB = await scalar<string>(
    `INSERT INTO project (account_id, slug, name, one_line, stage) VALUES ($1, 'verify-009-b', 'B', 'conta B temporária', 'nigredo') RETURNING id AS v`,
    [accountB]
  );
  const taskB = await newTask(accountB, projectB, agentB);
  const sessionB = await newSession(accountB, agentB);

  // Isolamento, separado por tabela e nos dois sentidos
  check('isolamento task: B não vê a task de A', (await count(`task WHERE id = $1`, [taskA])) === 0);
  check('isolamento session: B não vê a sessão de A', (await count(`session WHERE id = $1`, [sessionA])) === 0);
  check('B vê a própria task e a própria sessão', (await count(`task WHERE id = $1`, [taskB])) === 1 && (await count(`session WHERE id = $1`, [sessionB])) === 1);
  await asAccount(accountA);
  check('isolamento task: A não vê a task de B', (await count(`task WHERE id = $1`, [taskB])) === 0);
  check('isolamento session: A não vê a sessão de B', (await count(`session WHERE id = $1`, [sessionB])) === 0);

  // Negativo: task de A apontando para a sessão de B (invisível por RLS)
  const cross = await attempt(
    `UPDATE task SET status = 'claimed', claimed_by = $2, claimed_at = now(), claimed_session = $3 WHERE id = $1`,
    [taskA, agentA, sessionB]
  );
  check(
    'UPDATE com sessão de outra conta recusado (23503, task_claimed_session_fkey)',
    cross?.code === '23503' && cross.constraint === 'task_claimed_session_fkey',
    cross ? `${cross.code} ${cross.constraint ?? ''}` : 'passou'
  );
  const crossInsert = await attempt(
    `INSERT INTO task (account_id, project_id, title, created_by, status, claimed_by, claimed_at, claimed_session)
     VALUES ($1, $2, 'verify-009 insert', $3, 'claimed', $3, now(), $4)`,
    [accountA, projectA, agentA, sessionB]
  );
  check(
    'INSERT com sessão de outra conta recusado',
    crossInsert?.code === '23503' && crossInsert.constraint === 'task_claimed_session_fkey',
    crossInsert ? `${crossInsert.code} ${crossInsert.constraint ?? ''}` : 'passou'
  );

  // Positivo: mesma conta e reserva sem conversa
  const same = await attempt(
    `UPDATE task SET status = 'claimed', claimed_by = $2, claimed_at = now(), claimed_session = $3 WHERE id = $1`,
    [taskA, agentA, sessionA]
  );
  check('sessão da mesma conta aceita', same === null, same?.message ?? '');
  const legacy = await newTask(accountA, projectA, agentA);
  const noConversation = await attempt(`UPDATE task SET status = 'claimed', claimed_by = $2, claimed_at = now() WHERE id = $1`, [legacy, agentA]);
  check('reserva sem conversa (claimed_session NULL) aceita', noConversation === null, noConversation?.message ?? '');

  // Apagar a sessão dona: a task fica, com a conta, e só perde a conversa
  await c.query(`DELETE FROM session WHERE id = $1`, [sessionA]);
  const after = firstRow(
    await c.query<{ status: string; account_id: string; claimed_session: string | null; claimed_by: string | null }>(
      `SELECT status, account_id, claimed_session, claimed_by FROM task WHERE id = $1`,
      [taskA]
    ),
    'task depois do DELETE'
  );
  check(
    'DELETE da sessão: task fica claimed, mesma conta, claimed_session NULL',
    after.status === 'claimed' && after.account_id === accountA && after.claimed_session === null && after.claimed_by === agentA,
    JSON.stringify(after)
  );
} finally {
  await c.query('ROLLBACK').catch(() => undefined);
  await c.end();
}

process.exit(report(results, url));
