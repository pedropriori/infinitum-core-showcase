// Fumaça da migration 007 (fluxo de tasks: dependências, available_at, liberação, task_flow), como
// infinitum_core_app pela conexão direta. Tudo numa transação com ROLLBACK: seguro contra main.
//   node scripts/verify-007.ts                 → banco do .env (main)
//   VERIFY_HOST=<branch-host> node scripts/verify-007.ts → outro branch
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

interface TaskOpts {
  blockedBy?: string;
  assignee?: 'human' | 'agent';
  priority?: number;
  due?: string;
  availableAt?: string;
  nextAction?: string;
}

async function newTask(opts: TaskOpts = {}): Promise<string> {
  return firstRow(
    await c.query<{ id: string }>(
      `INSERT INTO task (account_id, project_id, title, created_by, blocked_by, assignee, priority, due, available_at, next_action)
       VALUES ($1, $2, 'verify-007', $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
      [
        accountId(),
        project,
        agent,
        opts.blockedBy ?? null,
        opts.assignee ?? 'agent',
        opts.priority ?? 2,
        opts.due ?? null,
        opts.availableAt ?? null,
        opts.nextAction ?? null,
      ]
    ),
    'insert task'
  ).id;
}

async function close(taskId: string, to: Extract<TaskStatus, 'done' | 'cancelled'>): Promise<void> {
  if (to === 'done') {
    for (const s of ['claimed', 'in_progress', 'done'] as const) {
      await c.query(`UPDATE task SET status = $2::task_status WHERE id = $1`, [taskId, s]);
    }
  } else {
    await c.query(`UPDATE task SET status = 'cancelled' WHERE id = $1`, [taskId]);
  }
}

async function depend(taskId: string, dependsOn: string): Promise<void> {
  await c.query(`INSERT INTO task_dependency (account_id, task_id, depends_on, created_by) VALUES ($1, $2, $3, $4)`, [
    accountId(),
    taskId,
    dependsOn,
    agent,
  ]);
}

const lane = (id: string): Promise<string> => scalar<string>(`SELECT lane AS v FROM task_flow WHERE id = $1`, [id]);
const unblocked = (id: string): Promise<number> =>
  scalar<number>(`SELECT count(*)::int AS v FROM event WHERE verb = 'task.unblocked' AND subject_id = $1`, [id]);

try {
  await c.query('BEGIN');
  agent = await scalar<string>(`SELECT id AS v FROM actor WHERE kind = 'agent' LIMIT 1`);
  project = await scalar<string>(`SELECT id AS v FROM project WHERE slug = 'infinitum-core'`);

  // Catálogo
  const rls = firstRow(
    await c.query<{ r: boolean; f: boolean }>(`SELECT relrowsecurity r, relforcerowsecurity f FROM pg_class WHERE relname = 'task_dependency'`),
    'pg_class task_dependency'
  );
  check('task_dependency com RLS ligada e forçada', rls.r && rls.f);
  const opts = await scalar<string[] | null>(`SELECT reloptions AS v FROM pg_class WHERE relname = 'task_flow' AND relkind = 'v'`);
  check('task_flow é view security_invoker', opts?.includes('security_invoker=true') ?? false, String(opts));
  const triggers = await scalar<number>(
    `SELECT count(*)::int AS v FROM pg_trigger WHERE NOT tgisinternal AND tgname IN
       ('trg_task_dependency_acyclic','trg_task_release_dependents','trg_task_dependency_removed',
        'trg_task_blocked_by_sync','trg_event_task_dependency')`
  );
  check('5 triggers da 007 existem', triggers === 5, `${triggers}`);
  const dead = await scalar<number>(
    `SELECT count(*)::int AS v FROM task t JOIN task b ON b.id = t.blocked_by
     WHERE b.status IN ('done','cancelled') AND t.status NOT IN ('done','cancelled')`
  );
  check('nenhuma task aberta com blocked_by apontando para task fechada', dead === 0, `${dead}`);
  const orphanBlocked = await scalar<number>(
    `SELECT count(*)::int AS v FROM task t WHERE t.blocked_by IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM task_dependency d WHERE d.task_id = t.id AND d.depends_on = t.blocked_by)`
  );
  check('todo blocked_by tem a dependência correspondente', orphanBlocked === 0, `${orphanBlocked}`);

  // blocked_by legado → dependência; liberação ao concluir
  const a = await newTask();
  const b = await newTask({ blockedBy: a });
  check('blocked_by cria a dependência', (await scalar<number>(`SELECT count(*)::int AS v FROM task_dependency WHERE task_id = $1 AND depends_on = $2`, [b, a])) === 1);
  check('dependente fica em waiting', (await lane(b)) === 'waiting');
  check('bloqueadora conta blocks_open = 1', (await scalar<number>(`SELECT blocks_open AS v FROM task_flow WHERE id = $1`, [a])) === 1);

  const cycle = await attempt(`INSERT INTO task_dependency (account_id, task_id, depends_on) VALUES ($1, $2, $3)`, [accountId(), a, b]);
  check('ciclo recusado (task_dependency_cycle)', cycle?.constraint === 'task_dependency_cycle', cycle?.message ?? 'passou');
  const self = await attempt(`INSERT INTO task_dependency (account_id, task_id, depends_on) VALUES ($1, $2, $2)`, [accountId(), a]);
  // O trigger de ciclo (BEFORE) pega antes do CHECK task_dependency_not_self; qualquer um dos dois vale.
  check(
    'auto-dependência recusada',
    self?.constraint === 'task_dependency_cycle' || self?.constraint === 'task_dependency_not_self',
    self?.message ?? 'passou'
  );

  await close(a, 'done');
  check('concluir a bloqueadora limpa o blocked_by', (await scalar<string | null>(`SELECT blocked_by AS v FROM task WHERE id = $1`, [b])) === null);
  check('concluir a bloqueadora emite task.unblocked', (await unblocked(b)) === 1);
  const payload = await scalar<{ released_by: string }>(
    `SELECT payload AS v FROM event WHERE verb = 'task.unblocked' AND subject_id = $1`,
    [b]
  );
  check('task.unblocked diz quem liberou', payload.released_by === a);
  check('dependente vai para ready', (await lane(b)) === 'ready');
  check('dependência fica como histórico', (await scalar<number>(`SELECT count(*)::int AS v FROM task_dependency WHERE task_id = $1`, [b])) === 1);

  // Duas dependências: só libera quando a última fecha (cancelar também libera)
  const d1 = await newTask();
  const d2 = await newTask();
  const m = await newTask();
  await depend(m, d1);
  await depend(m, d2);
  await close(d1, 'done');
  check('com uma dependência ainda aberta, não libera', (await unblocked(m)) === 0 && (await lane(m)) === 'waiting');
  await close(d2, 'cancelled');
  check('cancelar a última dependência libera', (await unblocked(m)) === 1 && (await lane(m)) === 'ready');

  // Remover dependência à mão libera
  const r1 = await newTask();
  const r = await newTask();
  await depend(r, r1);
  await c.query(`DELETE FROM task_dependency WHERE task_id = $1`, [r]);
  check('remover a dependência emite task.unblocked', (await unblocked(r)) === 1);

  // Raias
  check('available_at futura → later', (await lane(await newTask({ availableAt: '2999-01-01' }))) === 'later');
  check('next_action com Gatilho → later', (await lane(await newTask({ nextAction: 'Gatilho: quando R2 aparecer' }))) === 'later');
  check('p3 sem due → later', (await lane(await newTask({ priority: 3 }))) === 'later');
  check('p3 com due → ready', (await lane(await newTask({ priority: 3, due: '2999-01-01' }))) === 'ready');
  check('humana p3 sem due → human (pendência humana não some)', (await lane(await newTask({ assignee: 'human', priority: 3 }))) === 'human');
  const late = await newTask({ due: '2000-01-01', availableAt: '2999-01-01' });
  check('vencida não se esconde em later: ready com overdue', (await lane(late)) === 'ready' && (await scalar<boolean>(`SELECT overdue AS v FROM task_flow WHERE id = $1`, [late])));
  check('humana vencida → human', (await lane(await newTask({ assignee: 'human', due: '2000-01-01', nextAction: 'Gatilho: x' }))) === 'human');

  // RLS pela view: outra conta não vê nada
  await c.query(`SELECT set_config('app.current_account_id', $1, true)`, [randomUUID()]);
  check('outra conta vê 0 linhas em task_flow', (await scalar<number>(`SELECT count(*)::int AS v FROM task_flow`)) === 0);
  check('outra conta vê 0 linhas em task_dependency', (await scalar<number>(`SELECT count(*)::int AS v FROM task_dependency`)) === 0);
} finally {
  await c.query('ROLLBACK').catch(() => undefined);
  await c.end();
}

process.exit(report(results, url));
