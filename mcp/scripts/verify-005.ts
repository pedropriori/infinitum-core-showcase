// Fumaça da migration 005 (task.assignee = 'human' | 'agent'), como infinitum_core_app pela conexão direta.
// Escrita em transação com ROLLBACK: seguro contra main.
//   node scripts/verify-005.ts                 → banco do .env (main)
//   VERIFY_HOST=<branch-host> node scripts/verify-005.ts → outro branch
import { accountId } from '../src/db.ts';
import { connect, firstRow, report, verifyUrl, type Check } from './verify-support.ts';

const url = verifyUrl();
const results: Check[] = [];
const check = (name: string, ok: boolean, detail = ''): void => {
  results.push({ name, ok, detail });
};

const c = await connect(url);
try {
  const ACCOUNT_ID = accountId();
  const labels = firstRow(
    await c.query<{ l: string[] }>(
      `SELECT array_agg(enumlabel::text ORDER BY enumsortorder) l FROM pg_enum WHERE enumtypid = 'task_assignee'::regtype`
    ),
    'enum task_assignee'
  ).l;
  check('enum task_assignee = human, agent', labels.join(',') === 'human,agent', labels.join(','));

  const def = firstRow(
    await c.query<{ column_default: string }>(
      `SELECT column_default FROM information_schema.columns WHERE table_name = 'task' AND column_name = 'assignee'`
    ),
    'default de assignee'
  ).column_default;
  check('default agent', /'agent'/.test(def), def);

  const dist = (await c.query<{ a: string; n: number }>(`SELECT assignee::text a, count(*)::int n FROM task GROUP BY 1 ORDER BY 1`)).rows;
  const total = dist.reduce((s, r) => s + r.n, 0);
  check(
    'todas as tasks com dono tipado',
    total > 0 && dist.every((r) => ['human', 'agent'].includes(r.a)),
    dist.map((r) => `${r.a}=${r.n}`).join(' ')
  );

  await c.query('BEGIN');
  const agent = firstRow(await c.query<{ id: string }>(`SELECT id FROM actor WHERE kind = 'agent' LIMIT 1`), 'actor agent').id;
  const project = firstRow(await c.query<{ id: string }>(`SELECT id FROM project WHERE slug = 'infinitum-core'`), 'projeto').id;
  const t = firstRow(
    await c.query<{ assignee: string }>(
      `INSERT INTO task (account_id, project_id, title, created_by) VALUES ($1, $2, 'verify-005', $3) RETURNING assignee`,
      [ACCOUNT_ID, project, agent]
    ),
    'insert task'
  );
  check('task nova nasce agent', t.assignee === 'agent');
  await c.query('SAVEPOINT s');
  try {
    await c.query(`INSERT INTO task (account_id, project_id, title, created_by, assignee) VALUES ($1, $2, 'verify-005', $3, 'any')`, [
      ACCOUNT_ID,
      project,
      agent,
    ]);
    check("'any' recusado", false, 'aceitou');
  } catch (e) {
    check("'any' recusado", true, (e instanceof Error ? e.message : String(e)).split('\n')[0] ?? '');
  }
  await c.query('ROLLBACK TO SAVEPOINT s');
} finally {
  await c.query('ROLLBACK').catch(() => undefined);
  await c.end();
}

process.exit(report(results, url));
