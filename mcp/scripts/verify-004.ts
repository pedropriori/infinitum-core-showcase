// Fumaça da migration 004 (harness v2), como infinitum_core_app pela conexão direta.
// Tudo que escreve roda numa transação com ROLLBACK: seguro contra main.
//   node scripts/verify-004.ts                 → banco do .env (main)
//   VERIFY_HOST=<branch-host> node scripts/verify-004.ts → outro branch
// Sai com código 1 se qualquer checagem falhar.
import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { accountId } from '../src/db.ts';
import { connect, firstRow, report, verifyUrl, type Check } from './verify-support.ts';

const url = verifyUrl();
const results: Check[] = [];
const check = (name: string, ok: boolean, detail = ''): void => {
  results.push({ name, ok, detail });
};

async function expectError(c: pg.Client, sql: string, params: unknown[], name: string): Promise<void> {
  await c.query('SAVEPOINT s');
  try {
    await c.query(sql, params);
    check(name, false, 'não deu erro');
  } catch (e) {
    check(name, true, (e instanceof Error ? e.message : String(e)).split('\n')[0] ?? '');
  }
  await c.query('ROLLBACK TO SAVEPOINT s');
}

interface EventRow {
  verb: string;
  actor_id: string | null;
}

const c = await connect(url);
try {
  const ACCOUNT_ID = accountId();
  const who = firstRow(
    await c.query<{ current_user: string; bypass: boolean }>(
      `SELECT current_user, (SELECT rolbypassrls FROM pg_roles WHERE rolname = current_user) bypass`
    ),
    'current_user'
  );
  check(
    'role infinitum_core_app sem BYPASSRLS',
    who.current_user === 'infinitum_core_app' && !who.bypass,
    `${who.current_user} bypass=${who.bypass}`
  );

  // Linhas antigas legíveis, com os campos novos no default
  const old = firstRow(
    await c.query<{ sessions: number; sessions_legacy: number; tasks: number; tasks_legacy: number }>(`
      SELECT (SELECT count(*) FROM session)::int sessions,
             (SELECT count(*) FROM session WHERE conversation_id IS NULL AND open_questions = '{}' AND facts = '{}')::int sessions_legacy,
             (SELECT count(*) FROM task)::int tasks,
             (SELECT count(*) FROM task WHERE kind IS NULL AND links = '{}')::int tasks_legacy`),
    'linhas antigas'
  );
  check('sessões antigas legíveis', old.sessions > 0 && old.sessions_legacy > 0, `${old.sessions} sessões, ${old.sessions_legacy} no formato antigo`);
  check('tasks antigas legíveis', old.tasks > 0 && old.tasks_legacy > 0, `${old.tasks} tasks, ${old.tasks_legacy} no formato antigo`);

  const pol = (await c.query<{ key: string; value: unknown }>(`SELECT key, value FROM policy WHERE project_id IS NULL ORDER BY key`)).rows;
  const soft = pol.find((p) => p.key === 'CONTEXT_SOFT_LIMIT');
  check('policy semeada', pol.length >= 6 && Number(soft?.value) === 300000, pol.map((p) => p.key).join(', '));
  const chainValue = pol.find((p) => p.key === 'DECIDE_PROVIDER_CHAIN')?.value;
  const chainDefault =
    typeof chainValue === 'object' && chainValue !== null && 'default' in chainValue && Array.isArray(chainValue.default)
      ? chainValue.default.join('>')
      : null;
  check('cadeia de provedores (§16)', chainDefault === 'rule>cli>hosted>local>api', JSON.stringify(chainValue));

  await c.query('BEGIN');
  const actors = (await c.query<{ id: string; kind: string }>(`SELECT id, kind FROM actor`)).rows;
  const agent = actors.find((a) => a.kind === 'agent')?.id;
  const human = actors.find((a) => a.kind === 'human')?.id;
  if (!agent || !human) throw new Error('seed sem actor agent/human');
  const project = firstRow(await c.query<{ id: string }>(`SELECT id FROM project WHERE slug = 'infinitum-core'`), 'projeto').id;
  const conv = 'verify-004-' + randomUUID();

  // Checkpoint com upsert por conversa
  const upsert = `
    INSERT INTO session (account_id, project_id, actor_id, client, conversation_id, outcome, open_questions, checkpoint_at)
    VALUES ($1, $2, $3, 'verify', $4, $5, $6, now())
    ON CONFLICT (account_id, client, conversation_id)
    DO UPDATE SET outcome = EXCLUDED.outcome, open_questions = EXCLUDED.open_questions, checkpoint_at = now()
    RETURNING id, outcome`;
  const s1 = firstRow(await c.query<{ id: string; outcome: string }>(upsert, [ACCOUNT_ID, project, agent, conv, 'partial', ['q1']]), 'upsert 1');
  const s2 = firstRow(await c.query<{ id: string; outcome: string }>(upsert, [ACCOUNT_ID, project, agent, conv, 'done', []]), 'upsert 2');
  check('checkpoint faz upsert por conversa', s1.id === s2.id && s2.outcome === 'done', `id=${s2.id}`);
  const sev = (await c.query<EventRow>(`SELECT verb, actor_id FROM event WHERE subject_id = $1 ORDER BY id`, [s1.id])).rows;
  check(
    'versões do checkpoint no event',
    sev.map((e) => e.verb).join(',') === 'session.created,session.updated' && sev.every((e) => e.actor_id === agent),
    sev.map((e) => e.verb).join(',')
  );
  await expectError(c, `INSERT INTO session (account_id, actor_id, outcome) VALUES ($1, $2, 'talvez')`, [ACCOUNT_ID, agent], 'outcome fora do enum recusado');

  // Task v2
  const t = firstRow(
    await c.query<{ id: string; assignee: string }>(
      `
    INSERT INTO task (account_id, project_id, title, created_by, kind, why, done_when, next_action, links, assignee, estimate, due)
    VALUES ($1, $2, 'verify-004', $3, 'build', 'porque', 'quando', 'fazer x em y', '{"decisions":[]}', 'human', 'S', current_date)
    RETURNING id, assignee`,
      [ACCOUNT_ID, project, agent]
    ),
    'task v2'
  );
  check('task v2 grava campos novos', t.assignee === 'human');

  // Judgment: só humano rotula
  const j = firstRow(
    await c.query<{ id: string }>(
      `
    INSERT INTO judgment (account_id, type, question_version, provider, answer, confidence)
    VALUES ($1, 'capture.triage', 'v1', 'rule', '{"project":"infinitum-core"}', 0.9) RETURNING id`,
      [ACCOUNT_ID]
    ),
    'judgment'
  );
  check('judgment grava', true);
  await expectError(c, `UPDATE judgment SET label = '{"ok":true}', labeled_by = $2 WHERE id = $1`, [j.id, agent], 'rótulo por agente recusado');
  await c.query(`UPDATE judgment SET label = '{"ok":true}', labeled_by = $2, labeled_at = now() WHERE id = $1`, [j.id, human]);
  const jev = (await c.query<EventRow>(`SELECT verb, actor_id FROM event WHERE subject_id = $1 ORDER BY id`, [j.id])).rows;
  check(
    'judgment no event, actor = quem rotulou',
    jev.length === 2 && jev[0]?.actor_id === null && jev[1]?.actor_id === human,
    jev.map((e) => `${e.verb}:${e.actor_id ? 'actor' : 'null'}`).join(',')
  );

  // eval_result e policy: event sem actor falso (a 001 gravaria account_id como actor)
  const ev = firstRow(
    await c.query<{ id: string }>(`INSERT INTO eval_result (account_id, eval, source, passed) VALUES ($1, 'brief.budget', 'online', true) RETURNING id`, [
      ACCOUNT_ID,
    ]),
    'eval_result'
  );
  const eve = (await c.query<EventRow>(`SELECT verb, actor_id FROM event WHERE subject_id = $1`, [ev.id])).rows;
  check('eval_result no event com actor NULL', eve.length === 1 && eve[0]?.actor_id === null);
  const p = firstRow(
    await c.query<{ id: string }>(
      `INSERT INTO policy (account_id, project_id, key, value, description, updated_by) VALUES ($1, $2, 'CONTEXT_SOFT_LIMIT', '200000', 'override de teste', $3) RETURNING id`,
      [ACCOUNT_ID, project, human]
    ),
    'policy'
  );
  const pe = (await c.query<EventRow>(`SELECT verb, actor_id FROM event WHERE subject_id = $1`, [p.id])).rows;
  check('policy por projeto sobrepõe e vai ao event', pe.length === 1 && pe[0]?.actor_id === human);
  await expectError(
    c,
    `INSERT INTO policy (account_id, key, value, description) VALUES ($1, 'CONTEXT_SOFT_LIMIT', '1', 'dup')`,
    [ACCOUNT_ID],
    'policy duplicada no ecossistema recusada (NULLS NOT DISTINCT)'
  );
  const pev = (await c.query<EventRow>(`SELECT verb, actor_id FROM event WHERE subject_kind = 'project' ORDER BY id DESC LIMIT 1`)).rows[0];
  check('event de project continua sem actor', !pev || pev.actor_id === null);

  // RLS nas tabelas novas: escrever em outra conta falha; outra conta não vê nada
  await expectError(c, `INSERT INTO eval_result (account_id, eval, source) VALUES ($1, 'x', 'online')`, [randomUUID()], 'RLS recusa escrita em outra conta');
  await c.query(`SELECT set_config('app.current_account_id', $1, true)`, [randomUUID()]);
  const other = firstRow(
    await c.query<{ j: number; e: number; p: number; s: number }>(
      `SELECT (SELECT count(*) FROM judgment)::int j, (SELECT count(*) FROM eval_result)::int e, (SELECT count(*) FROM policy)::int p, (SELECT count(*) FROM session)::int s`
    ),
    'contagem outra conta'
  );
  check('RLS: outra conta vê zero', other.j + other.e + other.p + other.s === 0, JSON.stringify(other));
} finally {
  await c.query('ROLLBACK').catch(() => undefined);
  await c.end();
}

process.exit(report(results, url));
