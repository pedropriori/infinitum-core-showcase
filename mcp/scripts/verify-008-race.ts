// Corrida real da reserva da migration 008 (claim, take_over, release e update em duas conexões ao
// mesmo tempo), pelas funções de domínio do MCP. Diferente do verify-008, COMMITA: só roda num branch
// Neon descartável.
//   VERIFY_HOST=<branch-host> node scripts/verify-008-race.ts
//
// A corrida é forçada, não sorteada: a conexão 1 trava a linha da task; a 2 começa a sua operação e
// fica presa na trava — conferido pelo pid da 2 em pg_stat_activity (wait_event_type = Lock) com o pid
// da 1 em pg_blocking_pids, não por contagem global; a 1 roda a sua operação e commita; a 2 continua
// e tem de agir sobre o estado que a 1 deixou (revisão F1/F2).
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { accountId } from '../src/db.ts';
import type { Actor, ConversationCtx } from '../src/harness/domain.ts';
import { claimTask, releaseTask, type ClaimResult, type ReleaseResult } from '../src/harness/owner.ts';
import { updateTask, type UpdatedTask } from '../src/harness/tasks.ts';
import { connect, firstRow, report, verifyUrl, type Check } from './verify-support.ts';

const url = verifyUrl();
const mainHost = new URL(process.env.DATABASE_URL ?? '').hostname;
if (!process.env.VERIFY_HOST || url.hostname === mainHost) {
  throw new Error('verify-008-race commita dados: rode só num branch descartável (VERIFY_HOST diferente do host do .env).');
}

const results: Check[] = [];
const check = (name: string, ok: boolean, detail = ''): void => {
  results.push({ name, ok, detail });
};

const c1 = await connect(url);
const c2 = await connect(url);
const setup = await connect(url);
const pidOf = async (c: pg.Client): Promise<number> => firstRow(await c.query<{ pid: number }>(`SELECT pg_backend_pid() AS pid`), 'pid').pid;
const pid1 = await pidOf(c1);
const pid2 = await pidOf(c2);

const actor = firstRow(
  await setup.query<Actor>(`SELECT id, kind, name, machine FROM actor WHERE kind = 'agent' ORDER BY name LIMIT 1`),
  'actor'
);
const project = firstRow(await setup.query<{ id: string }>(`SELECT id FROM project WHERE slug = 'infinitum-core'`), 'project').id;
const run = randomUUID().slice(0, 8);
const CLIENT = 'race-008';
const conversationOf = (name: string): string => `${name}-${run}`;

function ctx(c: pg.Client, conversation: string): ConversationCtx {
  return {
    q: (text, params) => c.query(text, params),
    actor,
    conversation: { client: CLIENT, conversationId: conversationOf(conversation), startedAt: new Date() },
  };
}

// Conversa aberta pelo hook (harness_version, sem ended_at) e com sinal agora: conta como ativa.
async function openConversation(name: string): Promise<string> {
  return firstRow(
    await setup.query<{ id: string }>(
      `INSERT INTO session (account_id, project_id, actor_id, started_at, client, conversation_id, harness_version, last_seen_at)
       VALUES ($1, $2, $3, now(), $4, $5, 'race', now())
       ON CONFLICT ON CONSTRAINT session_conversation_unique DO UPDATE SET harness_version = 'race', ended_at = NULL, last_seen_at = now()
       RETURNING id`,
      [accountId(), project, actor.id, CLIENT, conversationOf(name)]
    ),
    'session'
  ).id;
}

async function newTask(title: string): Promise<string> {
  return firstRow(
    await setup.query<{ id: string }>(
      `INSERT INTO task (account_id, project_id, title, created_by) VALUES ($1, $2, $3, $4) RETURNING id`,
      [accountId(), project, `race-008 ${title} ${run}`, actor.id]
    ),
    'task'
  ).id;
}

// Task in_progress com a conversa `owner` (que fica aberta e ativa).
async function doingTask(title: string, owner: string): Promise<string> {
  const id = await newTask(title);
  await openConversation(owner);
  const claimed = await claimTask(ctx(setup, owner), { task_id: id });
  if (!claimed.claimed) throw new Error(`setup: claim de ${title} falhou`);
  await updateTask(ctx(setup, owner), { task_id: id, status: 'in_progress' });
  return id;
}

interface Waiting {
  wait: string;
  blockers: number[];
  query: string;
}

// Espera a conexão 2 (pelo pid) ficar presa numa trava cuja dona é a conexão 1.
async function waitBlocked(label: string): Promise<void> {
  let last: Waiting | undefined;
  for (let i = 0; i < 100; i++) {
    last = (
      await setup.query<Waiting>(
        `SELECT coalesce(wait_event_type || '/' || wait_event, state) AS wait, pg_blocking_pids(pid) AS blockers, left(regexp_replace(query, '\\s+', ' ', 'g'), 90) AS query
         FROM pg_stat_activity WHERE pid = $1`,
        [pid2]
      )
    ).rows[0];
    if (last?.wait.startsWith('Lock/') && last.blockers.includes(pid1)) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  check(
    `${label}: conexão 2 (pid ${pid2}) presa na trava da conexão 1 (pid ${pid1})`,
    (last?.wait.startsWith('Lock/') ?? false) && (last?.blockers.includes(pid1) ?? false),
    last ? `${last.wait}, bloqueada por [${last.blockers.join(',')}]: ${last.query}` : 'pid sumiu'
  );
}

// c1 trava a linha; c2 começa `second` e fica presa; c1 roda `first` e commita; c2 termina e commita.
async function race<A, B>(label: string, taskId: string, first: (c: pg.Client) => Promise<A>, second: (c: pg.Client) => Promise<B>): Promise<[A, B]> {
  await c1.query('BEGIN');
  await c1.query(`SELECT id FROM task WHERE id = $1 FOR UPDATE`, [taskId]);
  await c2.query('BEGIN');
  const late = second(c2).then(async (r) => {
    await c2.query('COMMIT');
    return r;
  });
  await waitBlocked(label);
  const early = await first(c1);
  await c1.query('COMMIT');
  return [early, await late];
}

const ownerOf = async (id: string): Promise<{ status: string; claimed_session: string | null }> =>
  firstRow(await setup.query<{ status: string; claimed_session: string | null }>(`SELECT status, claimed_session FROM task WHERE id = $1`, [id]), 'owner');
const events = async (verb: string, id: string): Promise<Record<string, unknown>[]> =>
  (await setup.query<{ payload: Record<string, unknown> }>(`SELECT payload FROM event WHERE verb = $1 AND subject_id = $2 ORDER BY occurred_at, id`, [verb, id])).rows.map(
    (r) => r.payload
  );
const show = (v: unknown): string => JSON.stringify(v).slice(0, 300);

try {
  // 1. Dois claims na mesma task aberta: um ganha, o outro recebe claimed:false com a vencedora.
  const t1 = await newTask('claim');
  const [win, lose] = await race<ClaimResult, ClaimResult>(
    'claim×claim',
    t1,
    (c) => claimTask(ctx(c, 'a'), { task_id: t1 }),
    (c) => claimTask(ctx(c, 'b'), { task_id: t1 })
  );
  check('claim: a primeira ganha', win.claimed);
  check('claim: a segunda perde sem erro (claimed:false)', !lose.claimed, show(lose));
  const o1 = await ownerOf(t1);
  check('claim: dona gravada é a vencedora', win.claimed && o1.claimed_session === win.session_id && o1.status === 'claimed');
  check('claim: a perdedora vê a dona', !lose.claimed && win.claimed && lose.owner?.session_id === win.session_id);

  // 2. Dois take_over na mesma task em andamento: um passa, o outro vê a dona nova e não passa calado.
  await setup.query(`UPDATE task SET status = 'in_progress' WHERE id = $1`, [t1]);
  const [takeC, takeB] = await race<ClaimResult, ClaimResult>(
    'take_over×take_over',
    t1,
    (c) => claimTask(ctx(c, 'c'), { task_id: t1, take_over: true }),
    (c) => claimTask(ctx(c, 'b'), { task_id: t1, take_over: true })
  );
  check('take_over×take_over: o primeiro passa', takeC.claimed);
  check('take_over×take_over: o segundo não assume por cima calado', !takeB.claimed && /mudou durante o take_over/.test(takeB.reason), show(takeB));
  const o2 = await ownerOf(t1);
  check('take_over×take_over: dona é quem passou primeiro, status mantido', takeC.claimed && o2.claimed_session === takeC.session_id && o2.status === 'in_progress');
  check('take_over×take_over: um só task.handoff', (await events('task.handoff', t1)).length === 1);

  // 3. Release antes do take_over: o release libera; o take_over que esperava encontra a task open.
  const [released3, after3] = await race<ReleaseResult, ClaimResult>(
    'release→take_over',
    t1,
    (c) => releaseTask(ctx(c, 'a'), { task_id: t1, reason: 'corrida de teste' }),
    (c) => claimTask(ctx(c, 'd'), { task_id: t1, take_over: true })
  );
  check('release→take_over: release libera', released3.released);
  const o3 = await ownerOf(t1);
  check('release→take_over: o take_over que esperava não pega (task fica open sem dona)', !after3.claimed && o3.status === 'open' && o3.claimed_session === null, show({ after3, o3 }));

  // 4. F1 — take_over antes do release: o release vê a nova dona (b), avisa e a registra no evento.
  const t4 = await doingTask('take_over antes do release', 'a');
  const sessionB = await openConversation('b');
  const [take4, rel4] = await race<ClaimResult, ReleaseResult>(
    'take_over→release',
    t4,
    (c) => claimTask(ctx(c, 'b'), { task_id: t4, take_over: true }),
    (c) => releaseTask(ctx(c, 'a'), { task_id: t4, reason: 'A desiste' })
  );
  check('take_over→release: take_over passa', take4.claimed && take4.session_id === sessionB, show(take4));
  check('take_over→release: release permitido (sem trava de reserva)', rel4.released && rel4.task.status === 'open', show(rel4));
  check('take_over→release: aviso cita a dona nova (b)', /outra conversa ativa \(race-008:b-/.test(rel4.warning ?? ''), rel4.warning ?? 'sem aviso');
  check('take_over→release: from = b', /^race-008:b-/.test(rel4.from ?? ''), rel4.from ?? '');
  const rel4ev = await events('task.released', t4);
  check(
    'take_over→release: um task.released com from_session = b e from_was_active',
    rel4ev.length === 1 && rel4ev[0]?.from_session === sessionB && rel4ev[0].from_was_active === true,
    show(rel4ev)
  );

  // 5. F1 — release×release: um libera; o outro encontra open (released:false) e não grava evento.
  const t5 = await doingTask('release x release', 'a');
  const [rel5a, rel5b] = await race<ReleaseResult, ReleaseResult>(
    'release×release',
    t5,
    (c) => releaseTask(ctx(c, 'a'), { task_id: t5, reason: 'primeiro' }),
    (c) => releaseTask(ctx(c, 'b'), { task_id: t5, reason: 'segundo' })
  );
  check('release×release: o primeiro libera', rel5a.released);
  check('release×release: o segundo devolve released:false (já open)', !rel5b.released && /já está open/.test(rel5b.reason ?? ''), show(rel5b));
  const rel5ev = await events('task.released', t5);
  check('release×release: um só task.released', rel5ev.length === 1 && rel5ev[0]?.reason === 'primeiro', show(rel5ev));

  // 6. F2 — take_over antes do update de A: grava, avisa sobre b, task.edited com a dona efetiva.
  const t6 = await doingTask('take_over antes do update', 'a');
  const [take6, upd6] = await race<ClaimResult, UpdatedTask>(
    'take_over→update',
    t6,
    (c) => claimTask(ctx(c, 'b'), { task_id: t6, take_over: true }),
    (c) => updateTask(ctx(c, 'a'), { task_id: t6, next_action: 'A segue sem saber' })
  );
  check('take_over→update: take_over passa', take6.claimed);
  check('take_over→update: update grava', upd6.next_action === 'A segue sem saber' && upd6.changed.includes('next_action'), show(upd6));
  check('take_over→update: aviso cita b', /outra conversa ativa \(race-008:b-/.test(upd6.warning ?? ''), upd6.warning ?? 'sem aviso');
  const ed6 = (await events('task.edited', t6)).at(-1);
  check('take_over→update: task.edited.owner_session = b, owner_warned', ed6?.owner_session === sessionB && ed6.owner_warned === true, show(ed6));

  // 7. F2 — take_over antes de A fechar: fecha (sem trava), com aviso e evento da dona efetiva.
  const t7 = await doingTask('take_over antes do close', 'a');
  const [, close7] = await race<ClaimResult, UpdatedTask>(
    'take_over→close',
    t7,
    (c) => claimTask(ctx(c, 'b'), { task_id: t7, take_over: true }),
    (c) => updateTask(ctx(c, 'a'), { task_id: t7, status: 'done', outcome: 'feito na corrida (commit abc1234)' })
  );
  check('take_over→close: fecha', close7.status === 'done', show(close7));
  check('take_over→close: aviso cita b', /outra conversa ativa \(race-008:b-/.test(close7.warning ?? ''), close7.warning ?? 'sem aviso');
  const ed7 = (await events('task.edited', t7)).at(-1);
  check('take_over→close: task.edited.owner_session = b, owner_warned', ed7?.owner_session === sessionB && ed7.owner_warned === true, show(ed7));

  // 8. Ordem inversa — A fecha antes do take_over: o take_over que esperava não reabre nem assume.
  const t8 = await doingTask('close antes do take_over', 'a');
  const [close8, take8] = await race<UpdatedTask, ClaimResult>(
    'close→take_over',
    t8,
    (c) => updateTask(ctx(c, 'a'), { task_id: t8, status: 'done', outcome: 'feito na corrida (commit abc1234)' }),
    (c) => claimTask(ctx(c, 'b'), { task_id: t8, take_over: true })
  );
  check('close→take_over: fecha sem aviso (era a dona)', close8.status === 'done' && close8.warning === null, show(close8));
  check('close→take_over: take_over recusa task final', !take8.claimed && /status final/.test(take8.reason), show(take8));
  check('close→take_over: nenhum task.handoff', (await events('task.handoff', t8)).length === 0);

  // 9. Release de task encerrada continua INVALID_TRANSITION, mesmo com a linha travada.
  const err = await releaseTask(ctx(setup, 'a'), { task_id: t8, reason: 'reabrir' }).then(
    () => null,
    (e: unknown) => e
  );
  check('release de task done: INVALID_TRANSITION', err instanceof Error && 'code' in err && err.code === 'INVALID_TRANSITION', String(err));
} finally {
  await c1.query('ROLLBACK').catch(() => undefined);
  await c2.query('ROLLBACK').catch(() => undefined);
  await Promise.all([c1.end(), c2.end(), setup.end()]);
}

process.exit(report(results, url));
