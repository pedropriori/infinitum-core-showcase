// Fumaça da migration 008 (dono por sessão, last_seen_at, release para open), como
// infinitum_core_app pela conexão direta. Tudo numa transação com ROLLBACK: seguro contra main.
//   node scripts/verify-008.ts                 → banco do .env (main)
//   VERIFY_HOST=<branch-host> node scripts/verify-008.ts → outro branch
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { accountId } from '../src/db.ts';
import type { TaskStatus } from '../src/harness/domain.ts';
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

let agent = '';
let project = '';

async function newSession(): Promise<string> {
  return scalar<string>(
    `INSERT INTO session (account_id, actor_id, started_at, client, conversation_id)
     VALUES ($1, $2, now(), 'verify-008', $3) RETURNING id AS v`,
    [accountId(), agent, randomUUID()]
  );
}

async function newTask(): Promise<string> {
  return scalar<string>(
    `INSERT INTO task (account_id, project_id, title, created_by) VALUES ($1, $2, 'verify-008', $3) RETURNING id AS v`,
    [accountId(), project, agent]
  );
}

async function claim(taskId: string, sessionId: string): Promise<void> {
  await c.query(
    `UPDATE task SET status = 'claimed', claimed_by = $2, claimed_at = now(), claimed_session = $3 WHERE id = $1 AND status = 'open'`,
    [taskId, agent, sessionId]
  );
}

async function move(taskId: string, ...path: TaskStatus[]): Promise<void> {
  for (const s of path) await c.query(`UPDATE task SET status = $2::task_status WHERE id = $1`, [taskId, s]);
}

interface Owner {
  status: TaskStatus;
  claimed_by: string | null;
  claimed_at: Date | null;
  claimed_session: string | null;
}
const owner = async (id: string): Promise<Owner> =>
  firstRow(await c.query<Owner>(`SELECT status, claimed_by, claimed_at, claimed_session FROM task WHERE id = $1`, [id]), 'owner');
const ownerless = (o: Owner): boolean => o.status === 'open' && o.claimed_by === null && o.claimed_at === null && o.claimed_session === null;

try {
  await c.query('BEGIN');
  agent = await scalar<string>(`SELECT id AS v FROM actor WHERE kind = 'agent' LIMIT 1`);
  project = await scalar<string>(`SELECT id AS v FROM project WHERE slug = 'infinitum-core'`);

  // Catálogo
  check(
    'task.claimed_session uuid → session ON DELETE SET NULL',
    (await scalar<string>(
      `SELECT format('%s/%s', a.atttypid::regtype, con.confdeltype) AS v
       FROM pg_attribute a JOIN pg_constraint con ON con.conrelid = a.attrelid AND a.attnum = ANY(con.conkey) AND con.contype = 'f'
       WHERE a.attrelid = 'task'::regclass AND a.attname = 'claimed_session'`
    )) === 'uuid/n'
  );
  check(
    'session.last_seen_at timestamptz',
    (await scalar<string>(`SELECT atttypid::regtype::text AS v FROM pg_attribute WHERE attrelid = 'session'::regclass AND attname = 'last_seen_at'`)) ===
      'timestamp with time zone'
  );
  check(
    'app pode gravar claimed_session e last_seen_at',
    await scalar<boolean>(
      `SELECT has_column_privilege(current_user, 'task', 'claimed_session', 'UPDATE')
          AND has_column_privilege(current_user, 'session', 'last_seen_at', 'UPDATE') AS v`
    ),
    await scalar<string>(`SELECT current_user AS v`)
  );
  check(
    'trigger trg_task_release_clears_owner existe',
    (await scalar<number>(`SELECT count(*)::int AS v FROM pg_trigger WHERE NOT tgisinternal AND tgname = 'trg_task_release_clears_owner'`)) === 1
  );
  check(
    'CHECK task_open_has_no_owner validada',
    await scalar<boolean>(`SELECT convalidated AS v FROM pg_constraint WHERE conname = 'task_open_has_no_owner'`)
  );
  check(
    'policy TASK_OWNER_ACTIVE_MINUTES = 30 (ecossistema)',
    (await scalar<number>(`SELECT value::int AS v FROM policy WHERE key = 'TASK_OWNER_ACTIVE_MINUTES' AND project_id IS NULL`)) === 30
  );
  check(
    'nenhuma task open com dono',
    (await scalar<number>(`SELECT count(*)::int AS v FROM task WHERE status = 'open' AND (claimed_by IS NOT NULL OR claimed_at IS NOT NULL OR claimed_session IS NOT NULL)`)) === 0
  );

  // Claim grava a sessão; release dos três status limpa o dono
  const s1 = await newSession();
  const s2 = await newSession();
  const t1 = await newTask();
  await claim(t1, s1);
  check('claim grava claimed_session', (await owner(t1)).claimed_session === s1);
  await move(t1, 'open');
  check('claimed → open limpa dono, data e sessão', ownerless(await owner(t1)));
  // Na mesma transação todo occurred_at é igual: confere o task.updated com status open (só o release).
  const released = await scalar<string>(
    `SELECT format('%s/%s', count(*), count(*) FILTER (WHERE payload->>'claimed_session' IS NULL AND payload->>'claimed_by' IS NULL)) AS v
     FROM event WHERE verb = 'task.updated' AND subject_id = $1 AND payload->>'status' = 'open'`,
    [t1]
  );
  check('task.updated do release já sai com a linha limpa', released === '1/1', released);

  const t2 = await newTask();
  await claim(t2, s1);
  await move(t2, 'in_progress', 'open');
  check('in_progress → open limpa o dono', ownerless(await owner(t2)));

  const t3 = await newTask();
  await claim(t3, s1);
  await move(t3, 'in_progress', 'blocked', 'open');
  check('blocked → open limpa o dono', ownerless(await owner(t3)));
  await claim(t3, s2);
  check('task liberada pode ser reservada de novo', (await owner(t3)).claimed_session === s2);

  // Passagem: troca a sessão sem mudar status
  const t4 = await newTask();
  await claim(t4, s1);
  await move(t4, 'in_progress');
  await c.query(`UPDATE task SET claimed_session = $2 WHERE id = $1`, [t4, s2]);
  const o4 = await owner(t4);
  check('passagem troca a sessão e mantém in_progress', o4.claimed_session === s2 && o4.status === 'in_progress');

  // Fechar não limpa: o dono fica como histórico
  await move(t4, 'done');
  check('done mantém claimed_session', (await owner(t4)).claimed_session === s2);

  // O que continua recusado
  const reopen = await attempt(`UPDATE task SET status = 'open' WHERE id = $1`, [t4]);
  check('done → open recusado (task_status_transition)', reopen?.constraint === 'task_status_transition', reopen?.message ?? 'passou');
  check('HINT aponta release_task', reopen?.hint?.includes('release_task') ?? false, reopen?.hint ?? '');
  const t5 = await newTask();
  await move(t5, 'cancelled');
  const reopenCancelled = await attempt(`UPDATE task SET status = 'open' WHERE id = $1`, [t5]);
  check('cancelled → open recusado', reopenCancelled?.constraint === 'task_status_transition', reopenCancelled?.message ?? 'passou');
  const skip = await attempt(`UPDATE task SET status = 'in_progress' WHERE id = $1`, [await newTask()]);
  check('open → in_progress continua recusado', skip?.constraint === 'task_status_transition', skip?.message ?? 'passou');
  const ownedOpen = await attempt(
    `INSERT INTO task (account_id, project_id, title, created_by, claimed_by) VALUES ($1, $2, 'verify-008', $3, $3)`,
    [accountId(), project, agent]
  );
  check('INSERT open com dono recusado (task_open_has_no_owner)', ownedOpen?.constraint === 'task_open_has_no_owner', ownedOpen?.message ?? 'passou');
  const sneak = await attempt(`UPDATE task SET claimed_session = $2 WHERE id = $1`, [await newTask(), s1]);
  check('dono em task open sem claim recusado', sneak?.constraint === 'task_open_has_no_owner', sneak?.message ?? 'passou');

  // last_seen_at
  await c.query(`UPDATE session SET last_seen_at = clock_timestamp() WHERE id = $1`, [s1]);
  check('app grava last_seen_at', (await scalar<Date | null>(`SELECT last_seen_at AS v FROM session WHERE id = $1`, [s1])) !== null);

  // RLS: outra conta não enxerga as tasks nem as sessões donas
  await c.query(`SELECT set_config('app.current_account_id', $1, true)`, [randomUUID()]);
  check(
    'outra conta vê 0 tasks com dono por sessão',
    (await scalar<number>(`SELECT count(*)::int AS v FROM task t JOIN session s ON s.id = t.claimed_session`)) === 0
  );
} finally {
  await c.query('ROLLBACK').catch(() => undefined);
  await c.end();
}

process.exit(report(results, url));
