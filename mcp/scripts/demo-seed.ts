// Dados fictícios da demo, criados pela biblioteca harness: passam pelos mesmos gates, constraints e
// triggers que a chamada de um agente. Roda uma vez, logo depois das migrations (npm run db:setup).
import '../src/env.ts';
import { closePool, query, withTransaction } from '../src/db.ts';
import { checkpoint } from '../src/harness/checkpoint.ts';
import { acceptDecision, proposeDecision } from '../src/harness/decisions.ts';
import type { Actor, Conversation, Q } from '../src/harness/domain.ts';
import { claimTask } from '../src/harness/owner.ts';
import { createProject } from '../src/harness/projects.ts';
import { createStory } from '../src/harness/stories.ts';
import { createTask, updateTask } from '../src/harness/tasks.ts';

const PROJECT = 'infinitum-core';

async function actor(name: string, machine: string | null): Promise<Actor> {
  const res = await query<Actor>('SELECT id, kind, name, machine FROM actor WHERE name = $1 AND machine IS NOT DISTINCT FROM $2', [name, machine]);
  const row = res.rows[0];
  if (!row) throw new Error(`actor ${name}@${machine ?? '-'} não existe: rode npm run db:setup.`);
  return row;
}

function decisionBody(context: string, choice: string, item: string): string {
  return `## Contexto\n\n${context}\n\n## Resumo para o humano\n\n${choice}\n\n## Rastreio\n\n| item | task / estado |\n|---|---|\n| \`${item}\` | pendente |\n`;
}

const claude = await actor('claude-code', 'windows');
const codex = await actor('codex', 'mac');
const conversation = (client: string, conversationId: string): Conversation => ({ client, conversationId, startedAt: new Date() });

async function seed(q: Q): Promise<void> {
  const a = { q, actor: claude, conversation: conversation('claude-code', 'demo-claude') };
  const b = { q, actor: codex, conversation: conversation('codex', 'demo-codex') };

  await createProject(a, {
    slug: PROJECT,
    name: 'Infinitum Core',
    one_line: 'Estado e coordenação para agentes de código',
    stage: 'albedo',
    objective: 'Qualquer agente abre o projeto e sabe o que fazer, sem ler a conversa anterior',
  });
  await createProject(a, { slug: 'loja-demo', name: 'Loja Demo', one_line: 'Projeto fictício de e-commerce', stage: 'nigredo' });

  const decisions = [
    ['Todo escritor passa pelas regras do banco', 'O MCP, o painel e o SQL à mão gravam nas mesmas tabelas.', 'Regra de estado mora em constraint e trigger.', 'regras-no-banco'],
    ['Só um humano fecha uma decisão', 'Agentes propõem rápido e às vezes registram o que ninguém aprovou.', 'O aceite exige a frase do humano.', 'aceite-humano'],
  ] as const;
  for (const [title, context, choice, item] of decisions) {
    const d = await proposeDecision(a, { title, body: decisionBody(context, choice, item) });
    await acceptDecision(a, { decision_id: d.id, human_quote: 'pode aceitar', resolutions: [{ item, disposition: 'no_action', reason: 'já implementado nas migrations' }] });
  }
  await proposeDecision(b, {
    project_slug: PROJECT,
    title: 'Expirar reserva de task sem sinal de vida',
    body: decisionBody('Uma conversa que caiu segura a task até alguém assumir.', 'Liberar sozinho após 2 h? Recomendo não: o take_over já resolve.', 'lease-expira'),
  });

  const story = await createStory(a, {
    project_slug: PROJECT,
    title: 'Retomar trabalho entre agentes',
    before: 'Cada conversa começa do zero',
    done_when: 'Um agente continua a task do outro lendo só o brief',
  });
  const base = { project_slug: PROJECT, kind: 'build' as const, story_id: story.id };
  const brief = await createTask(a, { ...base, title: 'Montar o brief com teto de tokens', why: 'O contexto inicial não pode crescer com o projeto', next_action: 'Medir o brief de cada projeto', done_when: 'Teste falha acima de 2.000 tokens', priority: 1, write_scope: ['mcp/src/harness/'] });
  const owner = await createTask(b, { ...base, title: 'Mostrar qual conversa está com a task', why: 'Dois chats na mesma máquina são o mesmo actor', next_action: 'Gravar claimed_session no claim', done_when: 'O segundo claim recebe o nome da dona', priority: 1, write_scope: ['migrations/'] });
  const resume = await createTask(a, { ...base, title: 'Testar a retomada de ponta a ponta', why: 'É a promessa da história', next_action: 'Abrir sessão nova no outro cliente', done_when: 'O outro agente fecha a task sem perguntar', blocked_by: brief.id });
  await updateTask(a, { task_id: resume.id, depends_on_add: [owner.id] });
  await createTask(a, { ...base, kind: 'ops', title: 'Escolher o nome do painel', why: 'O nome aparece na tela', next_action: 'Responder com um dos três nomes', assignee: 'human' });
  await createTask(b, { project_slug: 'loja-demo', kind: 'fix', title: 'Corrigir o frete grátis no carrinho', why: 'Cliente vê um valor e paga outro', next_action: 'Reproduzir com dois itens', done_when: 'Teste cobre o caso de dois itens' });

  await claimTask(a, { task_id: brief.id });
  await updateTask(a, { task_id: brief.id, status: 'in_progress', next_action: 'Cortar decisões antigas quando passar do teto' });
  await checkpoint(b, { project_slug: PROJECT, outcome: 'done' });
  await checkpoint(a, { project_slug: PROJECT, outcome: 'partial', open_questions: ['O brief deve mostrar o custo da última conversa?'] });
}

try {
  await withTransaction(seed);
  console.log('ok  dados de demonstração');
} finally {
  await closePool();
}
