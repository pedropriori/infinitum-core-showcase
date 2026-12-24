import assert from 'node:assert/strict';
import test from 'node:test';
import {
  parseDecisionTrace,
  parseSpecTrace,
  resolveDecisionTrace,
  validateTraceReferences,
  type TaskTraceRecord,
} from '../src/harness/backlog-trace.ts';
import { proposeDecision } from '../src/harness/decisions.ts';
import type { Q } from '../src/harness/domain.ts';

const TASK_ID = '11111111-1111-4111-8111-111111111111';
const DECISION_ID = '22222222-2222-4222-8222-222222222222';

const SPEC = `# SPEC (DECIDED)

<!-- infinitum:backlog -->
| item | entrega |
|---|---|
| \`f2-atlas\` | construir Atlas |
| \`transcript-local\` | guardar localmente |

## Rastreio

Cada item decidido precisa de um destino explícito.

| item | seção | task / estado |
|---|---|---|
| \`f2-atlas\` | §2 | \`task:${TASK_ID}\` |
| \`transcript-local\` | §2 | sem ação: política já cobre |
`;

test('spec: tabela marcada e Rastreio completo geram referência determinística', () => {
  const result = parseSpecTrace('HARNESS-SPEC.md', SPEC);
  assert.deepEqual(result.issues, []);
  assert.deepEqual(result.references, [
    {
      origin: 'spec:HARNESS-SPEC.md',
      item: 'f2-atlas',
      taskId: TASK_ID,
    },
  ]);
});

test('spec: item marcado sem Rastreio e linha órfã viram deriva', () => {
  const changed = SPEC.replace('| `transcript-local` | §2 | sem ação: política já cobre |', '| `item-orfan` | §2 | sem ação: não se aplica |');
  const result = parseSpecTrace('x.md', changed);
  assert.ok(result.issues.some((finding) => finding.item === 'transcript-local' && /ausente/.test(finding.message)));
  assert.ok(result.issues.some((finding) => finding.item === 'item-orfan' && /não existe/.test(finding.message)));
});

test('spec: ausência de marca e destinos livres falham explicitamente', () => {
  const changed = SPEC.replace('<!-- infinitum:backlog -->', '').replace(`\`task:${TASK_ID}\``, '`entregue`');
  const result = parseSpecTrace('x.md', changed);
  assert.ok(result.issues.some((finding) => /sem tabela marcada/.test(finding.message)));
  assert.ok(result.issues.some((finding) => /destino deve ser/.test(finding.message)));
});

test('decisão: pendente só é válido antes do aceite', () => {
  const body = `## Consequências
Criar o G6.

## Rastreio

| item | task / estado |
|---|---|
| \`implementar-g6\` | pendente |
`;
  const proposed = parseDecisionTrace(DECISION_ID, 'proposed', body);
  assert.deepEqual(proposed.issues, []);
  assert.deepEqual(proposed.pendingItems, ['implementar-g6']);
  assert.ok(parseDecisionTrace(DECISION_ID, 'decided', body).issues.some((finding) => /só é válido/.test(finding.message)));
});

test('decisão: resolução troca pendente por task ou justificativa', () => {
  const body = `## Rastreio

| item | task / estado |
|---|---|
| \`implementar-g6\` | pendente |
| \`manter-local\` | pendente |
`;
  const resolved = resolveDecisionTrace(
    body,
    new Map([
      ['implementar-g6', `\`task:${TASK_ID}\``],
      ['manter-local', 'sem ação: política já cobre'],
    ])
  );
  const parsed = parseDecisionTrace(DECISION_ID, 'decided', resolved);
  assert.deepEqual(parsed.issues, []);
  assert.equal(parsed.references[0]?.taskId, TASK_ID);
  assert.match(resolved, /sem ação: política já cobre/);
});

test('decisão: referência aponta para task existente', () => {
  const body = `## Rastreio

| item | task / estado |
|---|---|
| \`implementar-g6\` | \`task:${TASK_ID}\` |
`;
  const result = parseDecisionTrace(DECISION_ID, 'decided', body);
  assert.deepEqual(result.issues, []);
  assert.equal(result.references[0]?.taskId, TASK_ID);
});

test('referências: task inexistente é deriva; uma task existente pode ter outra origem primária', () => {
  const parsed = parseSpecTrace('HARNESS-SPEC.md', SPEC);
  assert.match(validateTraceReferences(parsed.references, new Map())[0]?.message ?? '', /não encontrada/);

  const tasks = new Map<string, TaskTraceRecord>([[TASK_ID, { id: TASK_ID }]]);
  assert.deepEqual(validateTraceReferences(parsed.references, tasks), []);
});

test('duas consequências podem apontar para a mesma task de uma decisão', () => {
  const shared = SPEC.replace('sem ação: política já cobre', `\`task:${TASK_ID}\``);
  const parsed = parseSpecTrace('HARNESS-SPEC.md', shared);
  assert.equal(parsed.references.length, 2);
  assert.deepEqual(parsed.issues, []);
  const tasks = new Map<string, TaskTraceRecord>([[TASK_ID, { id: TASK_ID }]]);
  assert.deepEqual(validateTraceReferences(parsed.references, tasks), []);
});

test('uma consequência aceita duas tasks em code spans separados', () => {
  const secondTask = '33333333-3333-4333-8333-333333333333';
  const shared = SPEC.replace(`\`task:${TASK_ID}\``, `\`task:${TASK_ID}\`, \`task:${secondTask}\``);
  const parsed = parseSpecTrace('HARNESS-SPEC.md', shared);
  assert.deepEqual(parsed.issues, []);
  assert.deepEqual(parsed.references.map((reference) => reference.taskId), [TASK_ID, secondTask]);
});

test("'sem ação:' exige motivo", () => {
  const changed = SPEC.replace('sem ação: política já cobre', 'sem ação:');
  assert.ok(parseSpecTrace('x.md', changed).issues.some((finding) => /exige motivo/.test(finding.message)));
});

const untouchable: Q = () => Promise.reject(new Error('tocou o banco'));

test('propose_decision recusa body sem Rastreio antes de tocar o banco', async () => {
  await assert.rejects(
    proposeDecision(
      { q: untouchable, actor: { id: '00000000-0000-4000-8000-000000000000', kind: 'agent', name: 'teste', machine: null } },
      { title: 'Decidir X', body: '## Contexto\nX', project_slug: 'infinitum-core' }
    ),
    /G7 decisão → backlog/
  );
});
