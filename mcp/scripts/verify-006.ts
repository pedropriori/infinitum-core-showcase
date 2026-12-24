// Fumaça da migration 006 (transições de status de task no banco), como infinitum_core_app pela
// conexão direta. Tudo numa transação com ROLLBACK: seguro contra main.
//   node scripts/verify-006.ts                 → banco do .env (main)
//   VERIFY_HOST=<branch-host> node scripts/verify-006.ts → outro branch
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

// Tenta a escrita num savepoint: devolve null se passou, ou o erro do Postgres se foi recusada.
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

function move(taskId: string, to: TaskStatus, extraSet = ''): Promise<pg.DatabaseError | null> {
  return attempt(`UPDATE task SET status = $2::task_status${extraSet} WHERE id = $1`, [taskId, to]);
}

async function newTask(): Promise<string> {
  const agent = firstRow(await c.query<{ id: string }>(`SELECT id FROM actor WHERE kind = 'agent' LIMIT 1`), 'actor agent').id;
  const project = firstRow(await c.query<{ id: string }>(`SELECT id FROM project WHERE slug = 'infinitum-core'`), 'projeto').id;
  return firstRow(
    await c.query<{ id: string }>(`INSERT INTO task (account_id, project_id, title, created_by) VALUES ($1, $2, 'verify-006', $3) RETURNING id`, [
      accountId(),
      project,
      agent,
    ]),
    'insert task'
  ).id;
}

function refused(name: string, err: pg.DatabaseError | null): void {
  check(name, err?.constraint === 'task_status_transition', err ? `${err.message} | hint: ${err.hint ?? '-'}` : 'passou');
}
function accepted(name: string, err: pg.DatabaseError | null): void {
  check(name, err === null, err?.message ?? '');
}

try {
  await c.query('BEGIN');
  const fnCount = firstRow(
    await c.query<{ n: number }>(`SELECT count(*)::int n FROM pg_trigger WHERE tgname = 'trg_task_status_transition' AND NOT tgisinternal`),
    'trigger'
  ).n;
  check('trigger trg_task_status_transition existe', fnCount === 1);

  const t = await newTask();
  refused('open → in_progress recusado (pula o claim)', await move(t, 'in_progress'));
  refused('open → done recusado', await move(t, 'done'));
  accepted('mudar outro campo sem mudar status passa', await attempt(`UPDATE task SET body = 'x' WHERE id = $1`, [t]));
  accepted('open → claimed (claim)', await move(t, 'claimed', ', claimed_at = now()'));
  accepted('claimed → in_progress', await move(t, 'in_progress'));
  accepted('in_progress → blocked', await move(t, 'blocked'));
  accepted('blocked → in_progress', await move(t, 'in_progress'));
  accepted('in_progress → done sem outcome (o DoD é do MCP; o painel fecha sem outcome)', await move(t, 'done', ', done_at = now()'));
  refused('done → in_progress recusado (final)', await move(t, 'in_progress'));
  refused('done → open recusado (final)', await move(t, 'open'));

  const u = await newTask();
  accepted('open → cancelled', await move(u, 'cancelled'));
  refused('cancelled → open recusado (final)', await move(u, 'open'));

  const err = await move(await newTask(), 'done');
  check(
    'mensagem diz para onde pode ir',
    err !== null && /só pode ir para: claimed, cancelled/.test(err.message) && err.code === '23514',
    err?.message ?? 'passou'
  );
} finally {
  await c.query('ROLLBACK').catch(() => undefined);
  await c.end();
}

process.exit(report(results, url));
