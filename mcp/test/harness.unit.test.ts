// Testes puros da biblioteca harness (sem banco): validação G7/G8, título de pergunta, encolhimento do brief.
import assert from 'node:assert/strict';
import test from 'node:test';
import { fitBrief, renderBrief, type BriefData } from '../src/harness/brief.ts';
import { markdownSection } from '../src/harness/human.ts';
import type { TaskDraft } from '../src/harness/domain.ts';
import { fromDatabaseError, HarnessError } from '../src/harness/errors.ts';
import type { BriefLimits, TaskLimits } from '../src/harness/policy.ts';
import { estimateTokens } from '../src/harness/tokens.ts';
import * as v from '../src/harness/validate.ts';

const LIMITS: TaskLimits = { title_max_chars: 80, why_max_chars: 300, next_action_max_chars: 200, done_when_required_kinds: ['build', 'fix', 'research'] };
const READY: TaskDraft = { kind: 'build', title: 'Implementar X', why: 'porque sim', done_when: 'teste passa', next_action: 'Escrever o teste em test/x.ts' };

test('DoR aceita task completa', () => {
  assert.deepEqual(v.taskReadyProblems(READY, LIMITS), []);
});

test('DoR: done_when obrigatório só nos kinds da policy', () => {
  const { done_when: _doneWhen, ...noDoneWhen } = READY;
  assert.equal(v.taskReadyProblems(noDoneWhen, LIMITS).length, 1);
  assert.deepEqual(v.taskReadyProblems({ ...noDoneWhen, kind: 'decision' }, LIMITS), []);
});

test('DoR: tetos e campos vazios viram lista de problemas, erro aponta o playbook', () => {
  const bad: TaskDraft = { kind: 'fix', title: 'x'.repeat(81), why: ' ', next_action: 'y'.repeat(201), done_when: 'ok' };
  assert.equal(v.taskReadyProblems(bad, LIMITS).length, 3);
  assert.throws(
    () => {
      v.assertTaskReady(bad, LIMITS);
    },
    (e: unknown) => e instanceof HarnessError && e.code === 'GATE_REJECTED' && /infinitum:\/\/playbook\/task/.test(e.message)
  );
});

test('DoD: outcome precisa de ponteiro de evidência', () => {
  assert.throws(() => {
    v.assertTaskDone('');
  }, HarnessError);
  assert.throws(() => {
    v.assertTaskDone('fiz tudo e ficou ótimo');
  }, /sem ponteiro de evidência/);
  for (const ok of ['commit 75c475a', 'ver git:HARNESS-SPEC-v0.2.md', 'https://x.dev/a', 'mcp/src/tools.ts', 'task d90ef58b']) {
    assert.doesNotThrow(() => {
      v.assertTaskDone(ok);
    }, ok);
  }
});

test('G8: forma do checkpoint', () => {
  assert.deepEqual(v.checkpointProblems({ open_questions: ['a'], project_slug: 'p' }, false), []);
  assert.equal(v.checkpointProblems({ open_questions: [''], project_slug: 'p' }, false).length, 1);
  assert.equal(v.checkpointProblems({ open_questions: [], notes_ref: 'docs/x.md', project_slug: 'p' }, false).length, 1);
  assert.deepEqual(v.checkpointProblems({ open_questions: [], notes_ref: 'git:docs/x.md', project_slug: 'p' }, false), []);
  assert.deepEqual(v.checkpointProblems({ open_questions: Array.from({ length: 12 }, (_, i) => `p${i}`), project_slug: 'p' }, false), [], 'quantidade nunca é erro');
  const deferred = [{ question: 'Refazer as 19 fontes?', trigger: 'depois do piloto 0c518ee9' }];
  assert.deepEqual(v.checkpointProblems({ open_questions: [], deferred_questions: deferred, project_slug: 'p' }, false), []);
  assert.equal(v.checkpointProblems({ open_questions: [], deferred_questions: deferred }, false).length, 1, 'adiada sem projeto');
  assert.match(v.checkpointProblems({ open_questions: [], deferred_questions: [{ question: 'x', trigger: ' ' }], project_slug: 'p' }, false)[0] ?? '', /trigger vazio/);
});

test('ponteiro: aceita nota do vault com espaço, acento e vírgula; recusa vazio, .., absoluto e prefixo desconhecido', () => {
  const vaultNote = 'vault:Projects/Infinitum/Infinitum - Organização pessoal, repertório e o papel do Core.md';
  for (const ok of [vaultNote, 'git:docs/x.md', 'git:HARNESS-SPEC-v0.2.md', 'vault:vault/Ação (rascunho) #2.md', 'git:a..b/c.md']) {
    assert.equal(v.pointerProblem(ok), null, ok);
  }
  const bad: [string, RegExp][] = [
    ['git:', /vazio/],
    ['vault:   ', /vazio/],
    ['git:../fora.md', /'\.\.'/],
    ['vault:Projects/../../.env', /'\.\.'/],
    ['git:docs\\..\\x.md', /'\.\.'/],
    ['git:/etc/passwd', /absoluto/],
    ['vault:C:\\Users\\x.md', /absoluto/],
    ['r2:bucket/x.png', /prefixo/],
    ['docs/x.md', /prefixo/],
    ['GIT:docs/x.md', /prefixo/],
    ['git: docs/x.md', /começo ou no fim/],
    ['git:docs/x.md\nvault:y.md', /controle/],
  ];
  for (const [ref, why] of bad) assert.match(v.pointerProblem(ref) ?? 'aceito', why, ref);

  assert.deepEqual(v.checkpointProblems({ open_questions: [], notes_ref: vaultNote, project_slug: 'p' }, false), []);
  assert.match(v.checkpointProblems({ open_questions: [], notes_ref: 'git:../x.md', project_slug: 'p' }, false)[0] ?? '', /notes_ref .* não é ponteiro/);
});

test('DoR: links.docs usa a mesma regra de ponteiro', () => {
  assert.deepEqual(v.taskReadyProblems({ ...READY, links: { docs: ['vault:Projects/Infinitum/Infinitum - Sistemas e Ventures.md'] } }, LIMITS), []);
  const problems = v.taskReadyProblems({ ...READY, links: { docs: ['git:ok.md', 'solto.md', 'vault:'] } }, LIMITS, 'next_steps[0]');
  assert.equal(problems.length, 2);
  assert.match(problems[0] ?? '', /^next_steps\[0\]: links\.docs\[1\] 'solto\.md'/);
  assert.match(problems[1] ?? '', /links\.docs\[2\] .*vazio/);
});

test('título de pergunta: curto fica igual, longo corta em palavra com … e é determinístico', () => {
  assert.equal(v.questionTitle('  Aprovar  o preset? ', 80), 'Aprovar o preset?');
  const long = 'Qual das três opções de preset compartilhado de tsconfig e ESLint o humano prefere para os repos filhos?';
  const t = v.questionTitle(long, 80);
  assert.ok(t.length <= 80 && t.endsWith('…'), t);
  assert.equal(v.questionTitle(long, 80), t);
});

function syntheticBrief({ tasks = 10, decisions = 10, leftOff = 0, questions = 0 } = {}): BriefData {
  const id = '00000000-0000-4000-8000-000000000000';
  return {
    project: { slug: 'p', name: 'P', stage: 'albedo', one_line: 'um', objective: 'obj', next_step: 'próximo', doc_pointers: [] },
    tasks: {
      total: tasks + 5,
      overdue: 0,
      p1_ready: 0,
      p1_max: 5,
      lanes: { ready: tasks + 5, doing: 0, human: 0, waiting: 0, later: 0 },
      items: Array.from({ length: tasks }, (_, i) => ({
        id,
        title: `Task ${i} `.padEnd(80, 'x'),
        status: 'open' as const,
        priority: 1,
        kind: 'build' as const,
        assignee: 'agent' as const,
        next_action: 'n'.repeat(200),
        claimed_by: null,
        owner: null,
        lane: 'ready' as const,
        overdue: false,
        due: null,
        available_at: null,
        pending_on: [],
        blocks_open: 0,
        quadrant: null,
      })),
    },
    sessions: [
      { id, at: new Date(), actor: 'a@b', outcome: null, state: 'aberta', open_questions: Array.from({ length: questions }, (_, i) => `Pergunta ${i + 1}?`), notes_ref: null, left_off: 'l'.repeat(leftOff), digest: null },
      { id, at: new Date(), actor: 'a@b', outcome: 'done', state: 'encerrada', open_questions: [], notes_ref: null, left_off: null, digest: 'd' },
    ],
    decisions: {
      project_total: 0,
      ecosystem_total: decisions + 20,
      items: Array.from({ length: decisions }, () => ({ id, title: 'D'.repeat(150), status: 'decided' as const, own: false })),
    },
    captures: { total: 0, items: [] },
    human: { total: 0, shown: 0, counts: { decisions: 0, tasks: 0, questions: 0 }, items: [], note: null },
  };
}
const BRIEF_LIMITS: BriefLimits = { tasks: 10, decisions: 10, captures: 5, lessons: 3, previous_sessions: 2 };

test('brief: custo parcial e histórico desconhecido; modelos ausentes ficam no detalhe sem estourar orçamento', () => {
  const data = syntheticBrief({ tasks: 2, decisions: 2 });
  const last = data.sessions[0];
  assert.ok(last);
  last.cost_usd = '1.2345';
  last.cost = { cost_usd: 1.2345, coverage: 'partial', unpriced_models: Array.from({ length: 1000 }, (_, i) => `missing-${i}`), missing_sources: ['claude_subagents'] };
  const partial = fitBrief(data, BRIEF_LIMITS, 2000, 3);
  assert.match(partial.text, /US\$ 1\.2345 · parcial · equivalente de lista/);
  assert.match(partial.text, /modelos sem preço: 1000 · detalhe em read_session/);
  assert.ok(partial.tokens <= 2000);
  last.cost = null;
  assert.match(fitBrief(data, BRIEF_LIMITS, 2000, 3).text, /cobertura desconhecida/);
  last.cost_usd = null;
  assert.doesNotMatch(fitBrief(data, BRIEF_LIMITS, 2000, 3).text, /custo:/);
});

test('brief que cabe não encolhe', () => {
  const r = fitBrief(syntheticBrief({ tasks: 2, decisions: 2 }), BRIEF_LIMITS, 2000, 3);
  assert.equal(r.shrunk, false);
  assert.ok(r.tokens <= 2000);
});

test('brief acima do teto encolhe até caber e mostra o que saiu como contagem', () => {
  const data = syntheticBrief({ leftOff: 900 });
  assert.ok(estimateTokens(renderBrief(data, { ...BRIEF_LIMITS, questions: 3, legacy_left_off: true, next_actions: true })) > 2000);
  const r = fitBrief(data, BRIEF_LIMITS, 2000, 3);
  assert.equal(r.shrunk, true);
  assert.ok(r.tokens <= 2000, `~${r.tokens}`);
  assert.match(r.text, /abaixo; o resto/);
  assert.doesNotMatch(r.text, /ACIMA DO TETO/);
});

test('brief mostra as N primeiras perguntas e aponta o resto em read_session', () => {
  const r = fitBrief(syntheticBrief({ tasks: 1, decisions: 1, questions: 5 }), BRIEF_LIMITS, 2000, 3);
  assert.match(r.text, /pergunta 3: Pergunta 3\?/);
  assert.doesNotMatch(r.text, /pergunta 4:/);
  assert.match(r.text, /\+2 pergunta\(s\) em read_session\('00000000'\)/);
});

test('brief mostra a raia de cada task, o resumo por raia e marca vencida sem esconder', () => {
  const data = syntheticBrief({ tasks: 3, decisions: 1 });
  const [late, waiting, later] = data.tasks.items;
  assert.ok(late && waiting && later);
  Object.assign(late, { overdue: true, due: '2026-10-01', blocks_open: 2 });
  Object.assign(waiting, { lane: 'waiting', pending_on: ['12d00103-0000-4000-8000-000000000003'] });
  Object.assign(later, { lane: 'later', available_at: '2026-10-23', priority: 3 });
  Object.assign(data.tasks, { overdue: 1, lanes: { ready: 6, doing: 0, human: 0, waiting: 1, later: 1 } });
  const text = renderBrief(data, { ...BRIEF_LIMITS, questions: 3, legacy_left_off: true, next_actions: false });
  assert.match(text, /^VENCIDAS 1 · prontas 6 · andamento 0 · humano 0 · esperando 1 · depois 1$/m);
  // teto de p1 só avisa: acima dele a linha das raias diz quantas são
  Object.assign(data.tasks, { p1_ready: 7 });
  assert.match(renderBrief(data, { ...BRIEF_LIMITS, questions: 3, legacy_left_off: true, next_actions: false }), / · p1 prontas 7 > teto 5: rebaixe/);
  assert.match(text, / pronta p1 build agent · VENCIDA 2026-10-01 · segura 2 \| Task 0/);
  assert.match(text, / esperando p1 build agent · espera 12d00103 \| Task 1/);
  assert.match(text, / depois p3 build agent · a partir de 2026-10-23 \| Task 2/);

  Object.assign(late, { quadrant: 'agora' });
  Object.assign(later, { quadrant: 'algum_dia' });
  const withQuadrant = renderBrief(data, { ...BRIEF_LIMITS, questions: 3, legacy_left_off: true, next_actions: false });
  assert.match(withQuadrant, / pronta p1 build agent · agora · VENCIDA 2026-10-01 · segura 2 \| Task 0/);
  assert.match(withQuadrant, / depois p3 build agent · algum dia · a partir de 2026-10-23 \| Task 2/);
});

test('brief abre com a fila do humano: contagem, os primeiros itens e onde está o resto', () => {
  const data = syntheticBrief({ tasks: 1, decisions: 1 });
  data.human = {
    total: 5,
    shown: 2,
    counts: { decisions: 3, tasks: 1, questions: 1 },
    items: [
      { kind: 'task', id: '6ed14804-0000-4000-8000-000000000004', title: 'Revisar a tabela', project_slug: 'p', since: new Date(), age_days: 4, summary: 'x', has_summary: true, holds: 2, due: '2026-10-01', overdue: true },
      { kind: 'decision', id: '7ebfa301-0000-4000-8000-000000000002', title: 'Validar o piloto', project_slug: null, since: new Date(), age_days: 20, summary: 'y', has_summary: false, holds: 0 },
    ],
    note: null,
  };
  const text = renderBrief(data, { ...BRIEF_LIMITS, questions: 3, legacy_left_off: true, next_actions: false });
  const [head] = text.split('## tasks abertas');
  assert.match(head ?? '', /^## precisa do humano: 5 \(decisões 3 · tasks 1 · perguntas 1\) · resto em need_human$/m);
  assert.match(head ?? '', /^- task «Revisar a tabela» \(6ed14804\) · VENCIDA 2026-10-01 · 4d · segura 2$/m);
  assert.match(head ?? '', /^- decisão «Validar o piloto» \(7ebfa301\) · 20d$/m);
  const empty = renderBrief(syntheticBrief({ tasks: 1, decisions: 1 }), { ...BRIEF_LIMITS, questions: 3, legacy_left_off: true, next_actions: false });
  assert.doesNotMatch(empty, /precisa do humano/);
});

test('markdownSection: conteúdo até a próxima seção; vazia ou ausente é null', () => {
  const body = '## Contexto\nc\n\n## Resumo para o humano\nO que é.\nRecomendo sim.\n\n## Rastreio\nx';
  assert.equal(markdownSection(body, 'Resumo para o humano'), 'O que é.\nRecomendo sim.');
  assert.equal(markdownSection('## Resumo para o humano\n\n## Rastreio', 'Resumo para o humano'), null);
  assert.equal(markdownSection('## Contexto\nc', 'Resumo para o humano'), null);
});

test('brief impossível de caber avisa em vez de esconder', () => {
  const r = fitBrief(syntheticBrief(), BRIEF_LIMITS, 50, 3);
  assert.match(r.text, /ACIMA DO TETO/);
});

// O painel roda o domínio pelo driver do Neon, que tem a própria classe de erro: o erro do Postgres
// é reconhecido pela forma (SQLSTATE + severity), venha de qual driver vier.
test('fromDatabaseError: reconhece erro do Postgres pela forma, de qualquer driver', () => {
  const pgLike = (fields: Record<string, string>): Error => Object.assign(new Error('recusado'), { severity: 'ERROR', ...fields });
  const transition = fromDatabaseError(pgLike({ code: '23514', constraint: 'task_status_transition' }));
  assert.equal(transition?.code, 'INVALID_TRANSITION');
  const scope = fromDatabaseError(pgLike({ code: '23514', constraint: 'task_write_scope_paths' }));
  assert.equal(scope?.code, 'INVALID_FIELD');
  assert.equal(fromDatabaseError(pgLike({ code: '23505', detail: 'chave repetida' }))?.message, 'recusado — chave repetida');
  assert.equal(fromDatabaseError(pgLike({ code: '42P01' })), null, 'erro que não é recusa por regra fica INTERNAL');
  assert.equal(fromDatabaseError(Object.assign(new Error('rede'), { code: 'ECONNRESET' })), null, 'erro de rede não é do Postgres');
  assert.equal(fromDatabaseError('texto'), null);
});
