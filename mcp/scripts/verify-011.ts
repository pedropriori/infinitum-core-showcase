// Fumaça da migration 011 (histórias: story, task.story_id, write_scope, model_profile/effort), como
// infinitum_core_app pela conexão direta. Tudo numa transação com ROLLBACK, inclusive a conta
// temporária B: seguro contra main.
//   node scripts/verify-011.ts                 → banco do .env (main)
//   VERIFY_HOST=<branch-host> node scripts/verify-011.ts → outro branch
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
const count = (sql: string, params: unknown[] = []): Promise<number> => scalar<number>(`SELECT count(*)::int AS v FROM ${sql}`, params);
const constraintDef = (name: string): Promise<string | null> =>
  scalar<string | null>(`SELECT (SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE conname = $1) AS v`, [name]);
const describe = (e: pg.DatabaseError | null): string => (e ? `${e.code} ${e.constraint ?? ''}` : 'passou');

// Recusa esperada: código e constraint batem.
function refused(name: string, e: pg.DatabaseError | null, code: string, constraint: string): void {
  check(`${name} (${code}, ${constraint})`, e?.code === code && e.constraint === constraint, describe(e));
}
function accepted(name: string, e: pg.DatabaseError | null): void {
  check(name, e === null, e?.message ?? '');
}

const accountA = accountId();
const accountB = randomUUID();

try {
  await c.query('BEGIN');
  check('conectado como infinitum_core_app', (await scalar<string>(`SELECT current_user AS v`)) === 'infinitum_core_app');

  // ═══════════ Catálogo ═══════════
  const rls = firstRow(
    await c.query<{ r: boolean; f: boolean }>(`SELECT relrowsecurity r, relforcerowsecurity f FROM pg_class WHERE relname = 'story'`),
    'pg_class story'
  );
  check('story com RLS ligada e forçada', rls.r && rls.f);
  check('UNIQUE (account_id, id) em project', (await count(`pg_constraint WHERE conname = 'project_account_id_id_unique' AND contype = 'u'`)) === 1);
  const fks: [string, string][] = [
    ['story_project_fkey', 'FOREIGN KEY (account_id, project_id) REFERENCES project(account_id, id)'],
    ['story_next_story_fkey', 'FOREIGN KEY (account_id, next_story_id) REFERENCES story(account_id, id)'],
    ['task_story_fkey', 'FOREIGN KEY (account_id, story_id) REFERENCES story(account_id, id) ON DELETE SET NULL (story_id)'],
  ];
  for (const [name, def] of fks) {
    const got = await constraintDef(name);
    check(`FK composta ${name}`, got === def, got ?? 'sem FK');
  }
  const triggers = await count(`pg_trigger WHERE NOT tgisinternal AND tgname IN ('trg_story_closed_at', 'trg_event_story')`);
  check('2 triggers da 011 existem', triggers === 2, `${triggers}`);
  const cols = await scalar<Record<string, string>>(
    `SELECT jsonb_object_agg(column_name, udt_name) AS v FROM information_schema.columns
     WHERE table_name = 'task' AND column_name IN ('story_id', 'write_scope', 'model_profile', 'model_effort')`
  );
  check(
    'task: story_id uuid, write_scope text[], model_profile e model_effort tipados',
    cols.story_id === 'uuid' && cols.write_scope === '_text' && cols.model_profile === 'task_model_profile' && cols.model_effort === 'task_model_effort',
    JSON.stringify(cols)
  );
  const enums = await scalar<string>(
    `SELECT string_agg(t.typname || ':' || e.enumlabel, ',' ORDER BY t.typname, e.enumsortorder) AS v
     FROM pg_type t JOIN pg_enum e ON e.enumtypid = t.oid
     WHERE t.typname IN ('story_status', 'task_model_profile', 'task_model_effort')`
  );
  check(
    'enums story_status, task_model_profile, task_model_effort',
    enums ===
      'story_status:active,story_status:waiting,story_status:done,story_status:cancelled,' +
        // max: migration 012
        'task_model_effort:low,task_model_effort:medium,task_model_effort:high,task_model_effort:xhigh,task_model_effort:max,' +
        'task_model_profile:fast,task_model_profile:standard,task_model_profile:deep',
    enums
  );
  check('nenhuma task existente ganhou história, escopo ou perfil', (await count(`task WHERE story_id IS NOT NULL OR write_scope IS NOT NULL OR model_profile IS NOT NULL`)) === 0);

  // ═══════════ Conta A: cartão ═══════════
  const agentA = await scalar<string>(`SELECT id AS v FROM actor WHERE kind = 'agent' ORDER BY name LIMIT 1`);
  const projectA = await scalar<string>(`SELECT id AS v FROM project WHERE slug = 'infinitum-core'`);
  const newStory = (extra = '', values: unknown[] = []): Promise<string> =>
    scalar<string>(
      `INSERT INTO story (account_id, created_by, title, done_when${extra ? ', ' + extra : ''})
       VALUES ($1, $2, 'verify-011', 'condição'${values.map((_, i) => `, $${i + 3}`).join('')}) RETURNING id AS v`,
      [accountA, agentA, ...values]
    );
  const insertStory = (extra: string, values: unknown[]): Promise<pg.DatabaseError | null> =>
    attempt(
      `INSERT INTO story (account_id, created_by, title, done_when, ${extra})
       VALUES ($1, $2, 'verify-011', 'condição'${values.map((_, i) => `, $${i + 3}`).join('')})`,
      [accountA, agentA, ...values]
    );

  const s1 = await newStory('project_id', [projectA]);
  const s1Row = firstRow(
    await c.query<{ status: string; closed_at: Date | null }>(`SELECT status, closed_at FROM story WHERE id = $1`, [s1]),
    'story nova'
  );
  check('história nova: active, sem closed_at', s1Row.status === 'active' && s1Row.closed_at === null, JSON.stringify(s1Row));
  const ev = await scalar<string | null>(
    `SELECT (SELECT actor_id FROM event WHERE verb = 'story.created' AND subject_id = $1) AS v`,
    [s1]
  );
  check('story.created no event com actor = created_by', ev === agentA, String(ev));
  accepted('história de ecossistema (project_id NULL)', await insertStory('before, conflict', ['antes', 'conflito']));

  refused(
    'done_when em branco recusado',
    await attempt(`INSERT INTO story (account_id, created_by, title, done_when) VALUES ($1, $2, 't', '  ')`, [accountA, agentA]),
    '23514',
    'story_done_when_not_blank'
  );
  refused(
    'título em branco recusado',
    await attempt(`INSERT INTO story (account_id, created_by, title, done_when) VALUES ($1, $2, '', 'c')`, [accountA, agentA]),
    '23514',
    'story_title_not_blank'
  );
  refused('due sem on_fail recusado', await insertStory('due', ['2026-10-23']), '23514', 'story_due_needs_on_fail');
  refused('due com on_fail em branco recusado', await insertStory('due, on_fail', ['2026-10-23', ' ']), '23514', 'story_due_needs_on_fail');
  accepted('due com on_fail aceito', await insertStory('due, on_fail', ['2026-10-23', 'decide se para ou muda']));
  refused('waiting sem resume_when recusado', await insertStory('status', ['waiting']), '23514', 'story_waiting_needs_resume_when');
  accepted('waiting com resume_when aceito', await insertStory('status, resume_when', ['waiting', '2026-11-15']));

  // ═══════════ Loop: fechar ═══════════
  const setStatus = (id: string, sets: string, values: unknown[]): Promise<pg.DatabaseError | null> =>
    attempt(`UPDATE story SET ${sets} WHERE id = $1`, [id, ...values]);
  refused('done sem outcome recusado', await setStatus(s1, `status = 'done', end_reason = 'fim'`, []), '23514', 'story_closed_needs_outcome');
  refused('cancelled sem outcome recusado', await setStatus(s1, `status = 'cancelled'`, []), '23514', 'story_closed_needs_outcome');
  refused('done sem próxima nem fim recusado', await setStatus(s1, `status = 'done', outcome = 'feito'`, []), '23514', 'story_done_needs_next_or_end');
  const s2 = await newStory();
  refused(
    'próxima e fim juntos recusados',
    await setStatus(s1, `next_story_id = $2, end_reason = 'fim'`, [s2]),
    '23514',
    'story_next_or_end_not_both'
  );
  refused('próxima = ela mesma recusada', await setStatus(s1, `next_story_id = id`, []), '23514', 'story_next_not_self');
  accepted(
    'done com outcome e próxima aceito (closed_at enviado é ignorado)',
    await setStatus(s1, `status = 'done', outcome = 'feito', next_story_id = $2, closed_at = '2000-01-01'`, [s2])
  );
  check('entrar em done grava closed_at = now()', (await count(`story WHERE id = $1 AND closed_at = now()`, [s1])) === 1);
  await setStatus(s1, `status = 'cancelled', closed_at = '2000-01-01'`, []);
  check('done → cancelled mantém o closed_at do primeiro fechamento', (await count(`story WHERE id = $1 AND closed_at = now()`, [s1])) === 1);
  accepted('reabrir (cancelled → active) aceito', await setStatus(s1, `status = 'active'`, []));
  check('reabrir limpa closed_at', (await count(`story WHERE id = $1 AND closed_at IS NULL`, [s1])) === 1);
  const s3 = await newStory();
  accepted('done com fim explícito aceito', await setStatus(s3, `status = 'done', outcome = 'feito', end_reason = 'fim: frente encerrada'`, []));
  check('INSERT já fechada grava closed_at', (await count(`story WHERE id = $1 AND closed_at IS NOT NULL`, [s3])) === 1);
  refused(
    'apagar história que é próxima de outra recusado',
    await attempt(`DELETE FROM story WHERE id = $1`, [s2]),
    '23503',
    'story_next_story_fkey'
  );

  // ═══════════ Task: story_id, write_scope, perfil ═══════════
  const newTask = (account: string, project: string, actor: string): Promise<string> =>
    scalar<string>(`INSERT INTO task (account_id, project_id, title, created_by) VALUES ($1, $2, 'verify-011', $3) RETURNING id AS v`, [
      account,
      project,
      actor,
    ]);
  const t1 = await newTask(accountA, projectA, agentA);
  const setTask = (sets: string, values: unknown[]): Promise<pg.DatabaseError | null> =>
    attempt(`UPDATE task SET ${sets} WHERE id = $1`, [t1, ...values]);
  accepted('task entra na história (mesma conta)', await setTask(`story_id = $2`, [s3]));
  accepted(
    'write_scope relativo aceito',
    await setTask(`write_scope = $2`, [['systems/infinitum-core/mcp/src/hook/', 'playbooks/work-loop.md']])
  );
  accepted('write_scope vazio ({}) aceito', await setTask(`write_scope = '{}'`, []));
  for (const [label, scope] of [
    ['elemento vazio', ['']],
    ['elemento nulo', ['a/b', null]],
    ['barra invertida', ['systems\\infinitum-core']],
    ['absoluto Unix', ['a/b', '/Users/dev/x']],
    ['absoluto Windows', ['C:/Users/dev/x']],
  ] as const) {
    refused(`write_scope com ${label} recusado`, await setTask(`write_scope = $2`, [scope]), '23514', 'task_write_scope_paths');
  }
  refused('esforço sem perfil recusado', await setTask(`model_effort = 'high'`, []), '23514', 'task_model_effort_needs_profile');
  accepted('perfil + esforço aceito', await setTask(`model_profile = 'deep', model_effort = 'high'`, []));
  accepted('perfil sem esforço aceito', await setTask(`model_profile = 'fast', model_effort = NULL`, []));

  const s4 = await newStory();
  const t2 = await newTask(accountA, projectA, agentA);
  await c.query(`UPDATE task SET story_id = $2 WHERE id = $1`, [t2, s4]);
  await c.query(`DELETE FROM story WHERE id = $1`, [s4]);
  const after = firstRow(
    await c.query<{ story_id: string | null; account_id: string }>(`SELECT story_id, account_id FROM task WHERE id = $1`, [t2]),
    'task depois do DELETE da história'
  );
  check('apagar a história solta a task (story_id NULL, mesma conta)', after.story_id === null && after.account_id === accountA, JSON.stringify(after));

  // ═══════════ Conta B temporária ═══════════
  await asAccount(accountB);
  await c.query(`INSERT INTO account (id, name) VALUES ($1, 'verify-011 B')`, [accountB]);
  const agentB = await scalar<string>(`INSERT INTO actor (account_id, kind, name, machine) VALUES ($1, 'agent', 'verify-011', 'b') RETURNING id AS v`, [accountB]);
  const projectB = await scalar<string>(
    `INSERT INTO project (account_id, slug, name, one_line, stage) VALUES ($1, 'verify-011-b', 'B', 'conta B temporária', 'nigredo') RETURNING id AS v`,
    [accountB]
  );
  const storyB = await scalar<string>(
    `INSERT INTO story (account_id, created_by, title, done_when) VALUES ($1, $2, 'verify-011 B', 'c') RETURNING id AS v`,
    [accountB, agentB]
  );
  check('isolamento: B não vê história de A', (await count(`story WHERE id = $1`, [s2])) === 0);
  check('B vê a própria história', (await count(`story WHERE id = $1`, [storyB])) === 1);
  await asAccount(accountA);
  check('isolamento: A não vê história de B', (await count(`story WHERE id = $1`, [storyB])) === 0);

  refused('task de A em história de B recusada', await setTask(`story_id = $2`, [storyB]), '23503', 'task_story_fkey');
  refused('história de A no projeto de B recusada', await insertStory('project_id', [projectB]), '23503', 'story_project_fkey');
  refused('próxima de A apontando para B recusada', await setStatus(s2, `next_story_id = $2`, [storyB]), '23503', 'story_next_story_fkey');
} finally {
  await c.query('ROLLBACK').catch(() => undefined);
  await c.end();
}

process.exit(report(results, url));
