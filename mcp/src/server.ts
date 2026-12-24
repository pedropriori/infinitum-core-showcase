// Infinitum Core MCP — servidor fino (specs/FOUNDATION-SPEC-v0.1.md §6; v2 pela HARNESS-SPEC-v0.2 §4–§6).
// Não decide o que é verdade — expõe mecanismo; a política vive no schema (constraints, triggers,
// RLS) e na biblioteca harness (src/harness: tetos da tabela policy, DoR/DoD, checkpoint, brief).
// Toda escrita gera um `event` via trigger.
//
// createServer() só monta o servidor; quem escolhe o transporte é o ponto de entrada (index.ts,
// stdio) ou o teste. Todo input é z.object().strict(): campo desconhecido é erro, não é descartado.
import { McpServer, ResourceTemplate, type CallToolResult, type ToolAnnotations } from '@modelcontextprotocol/server';
import { z } from 'zod';
import pkg from '../package.json' with { type: 'json' };
import {
  CAPTURE_KINDS,
  DECISION_STATUSES,
  SESSION_OUTCOMES,
  STORY_STATUSES,
  TASK_ASSIGNEES,
  TASK_ESTIMATES,
  TASK_KINDS,
  TASK_MODEL_EFFORTS,
  TASK_MODEL_PROFILES,
  TASK_STATUSES,
} from './harness/domain.ts';
import { CoreError, fromDatabaseError, PLAYBOOK_URI_PREFIX } from './harness/errors.ts';
import { ID_REF, shortenIds } from './harness/ids.ts';
import { listPlaybooks, readPlaybook } from './harness/playbooks.ts';
import { PROJECT_STAGES, PROJECT_VISIBILITIES } from './harness/projects.ts';
import { READ_TASKS_MAX, TASK_READ_FIELDS } from './harness/reads.ts';
import { STORY_CREATE_STATUSES } from './harness/stories.ts';
import { TASK_LIST_FIELDS, TASK_STATUS_FILTERS } from './harness/tasks.ts';
import * as tools from './tools.ts';

// Enviado ao cliente na inicialização (hosts sem CLAUDE.md/AGENTS.md também recebem). Curto: vai
// para o contexto de toda conversa.
const INSTRUCTIONS =
  'Estado compartilhado entre agentes: projetos, tasks, histórias, decisões e conversas. ' +
  'Situação de um projeto: get_context(slug). Ids: o de 8 caracteres ' +
  'basta em toda tool (prefixo ambíguo → [AMBIGUOUS_ID] com os candidatos); verbose:true devolve ids inteiros e o ' +
  'formato antigo das escritas. Antes de parar, grave checkpoint; decisões só por propose_decision (só ' +
  "humano decide). Erros vêm como '[CÓDIGO] mensagem' com sugestão do que fazer.";

// ─────────────────────────── respostas ───────────────────────────
function ok(data: unknown): CallToolResult {
  // JSON compacto: indentação gasta ~20-30% de tokens a mais e o modelo não precisa dela.
  const text = typeof data === 'string' ? data : JSON.stringify(data);
  return { content: [{ type: 'text', text }] };
}

// Erro para o modelo se recuperar: '[CÓDIGO] mensagem' + 'sugestão: ...'. Recusa do banco por regra
// (constraint, trigger, RLS) vira código próprio ou DB_REJECTED; qualquer outra coisa é INTERNAL e vai ao stderr.
function fail(e: unknown): CallToolResult {
  let code: string;
  let message: string;
  let hint: string | null = null;
  const known = e instanceof CoreError ? e : fromDatabaseError(e);
  if (known) {
    ({ code, message, hint } = known);
  } else {
    code = 'INTERNAL';
    message = e instanceof Error ? e.message : String(e);
    console.error('[infinitum-core-mcp] erro interno:', e);
  }
  const text = `[${code}] ${message}${hint ? `\nsugestão: ${hint}` : ''}`;
  return { content: [{ type: 'text', text }], isError: true };
}

// Toda tool: prefixo de id vira o UUID antes do domínio, e a resposta sai com ids de 8. verbose:true
// (por uma versão, relatório 2026-10-06 §7.1) devolve ids inteiros e o eco antigo das escritas.
// keepIds: resposta que é conteúdo de fora (read_document) não tem id do Core para encurtar.
function wrap<A extends { verbose?: boolean | undefined }>(
  fn: (args: Omit<A, 'verbose'>, verbose: boolean) => unknown,
  { keepIds = false }: { keepIds?: boolean } = {}
): (args: A) => Promise<CallToolResult> {
  return async ({ verbose = false, ...args }) => {
    try {
      const data = await fn(await tools.resolveInputIds(args), verbose);
      return ok(verbose || keepIds ? data : shortenIds(data));
    } catch (e) {
      return fail(e);
    }
  };
}

// ─────────────────────────── annotations ───────────────────────────
// Dicas para o host (permissão, UI). Nenhuma tool apaga nada e toda escrita vai para o event por
// trigger (o histórico fica), por isso destructiveHint é false em todas. Nenhuma sai do Core.
const READ: ToolAnnotations = { readOnlyHint: true, openWorldHint: false };
const WRITE_ONCE: ToolAnnotations = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
// Repetir com os mesmos argumentos não muda o resultado (upsert por conversa, claim atômico, update).
const WRITE_IDEMPOTENT: ToolAnnotations = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false };

// ─────────────────────────── schemas ───────────────────────────
const strict = <S extends z.ZodRawShape>(shape: S) => z.object(shape).strict();
// Entrada de tool: os campos dela + verbose, que todas aceitam (ver wrap).
const toolInput = <S extends z.ZodRawShape>(shape: S) => strict({ ...shape, verbose: z.boolean().optional() });

// UUID inteiro ou prefixo de 8+ hex (ids.ts resolve antes do domínio).
const uuid = z.string().regex(ID_REF);
const slug = z.string().min(1);
const taskAssignee = z.enum(TASK_ASSIGNEES).describe("'human' = raia Precisa do humano; 'agent' = qualquer agente");
const taskLinks = strict({
  decisions: z.array(uuid).optional(),
  sessions: z.array(uuid).optional(),
  capture: uuid.optional(),
  docs: z.array(z.string().min(1)).optional().describe("ponteiros 'git:…' | 'vault:…'"),
  research: z.array(z.string().min(1)).optional(),
});

// Campos da migration 011 na task. A forma (caminho relativo com '/', esforço só com perfil, história
// que existe) é do banco; a recusa volta com código e sugestão.
const storyIdDescription = 'história a que a task pertence (list_stories); omitida = avulsa';
const writeScopeDescription =
  "caminhos que a task escreve, relativos à raiz do Infinitum com '/' (ex.: 'systems/infinitum-core/mcp/src/harness/'); [] = não escreve arquivo";
const modelProfile = z.enum(TASK_MODEL_PROFILES).describe('perfil de modelo: fast (rápido) | standard (padrão) | deep (profundo)');
const modelEffort = z.enum(TASK_MODEL_EFFORTS).describe('esforço do modelo; só com model_profile');

// Campos de uma task v2 (§5). Tetos de tamanho e done_when por kind vêm da policy TASK_LIMITS
// e são checados pela harness (G7), com erro que aponta o playbook.
const taskDraftShape = {
  kind: z.enum(TASK_KINDS),
  title: z.string().min(3).describe('verbo + objeto; teto em policy TASK_LIMITS'),
  why: z.string().describe('por que a task existe; teto em policy TASK_LIMITS'),
  done_when: z.string().optional().describe('como se verifica que acabou; obrigatório nos kinds de TASK_LIMITS'),
  next_action: z.string().describe('verbo + objeto + onde; atualizado por quem toca a task'),
  body: z.string().optional().describe('markdown a partir do template do kind (playbook task)'),
  priority: z.number().int().min(1).max(3).optional().describe('1=alta 2=normal (padrão) 3=baixa'),
  assignee: taskAssignee.optional().describe("padrão 'agent'"),
  estimate: z.enum(TASK_ESTIMATES).optional(),
  due: z.iso.date().optional(),
  links: taskLinks.optional(),
  source_ref: z.string().optional().describe('decisão, capture ou doc que originou'),
  blocked_by: uuid.optional(),
  story_id: uuid.optional().describe(storyIdDescription),
  write_scope: z.array(z.string()).optional().describe(writeScopeDescription),
  model_profile: modelProfile.optional(),
  model_effort: modelEffort.optional(),
};
const { source_ref: _decisionSourceRef, ...decisionTaskDraftShape } = taskDraftShape;

// Progresso de uma task: update_task e cada item de checkpoint.task_updates.
const taskProgressShape = {
  task_id: uuid,
  status: z.enum(['in_progress', 'blocked', 'done', 'cancelled']).optional(),
  body: z.string().optional(),
  next_action: z.string().optional(),
  outcome: z.string().optional().describe('o que foi feito + ponteiro de evidência'),
  story_id: uuid.nullable().optional().describe('história da task; null tira da história (avulsa)'),
  write_scope: z.array(z.string()).nullable().optional().describe(`${writeScopeDescription}; null = não declarado`),
  model_profile: modelProfile.nullable().optional(),
  model_effort: modelEffort.nullable().optional(),
};
const dateOrNull = z.union([z.iso.date(), z.null()]);
const textOrNull = z.string().nullable();

// História não é a user story do Scrum: o texto vai em toda tool de história.
const STORY_WHAT =
  'História (story) = transformação com fim que agrupa tasks; não é a user story do Scrum. Cartão: before (antes), ' +
  'conflict (conflito e restrições), done_when (condição de fim), due + on_fail (prazo e o que acontece se falhar), ' +
  'outcome (desfecho). Ondas (waves) são calculadas das dependências entre as tasks, nunca guardadas.';

export function createServer(): McpServer {
  const server = new McpServer({ name: 'infinitum-core', version: pkg.version }, { instructions: INSTRUCTIONS });

  server.registerTool(
    'read_decision',
    {
      title: 'Ler uma decisão inteira',
      description: 'Título, status, corpo (incluindo Rastreio), proponente, decisor, supersedes e datas. Use antes de aplicar uma decisão; ache o id em list_decisions.',
      inputSchema: toolInput({ decision_id: uuid }),
      annotations: READ,
    },
    wrap((args) => tools.readDecision(args))
  );

  server.registerTool(
    'list_decisions',
    {
      title: 'Listar decisões',
      description: 'Lista sem corpo, com total, shown e items. Sem project_slug = só ecossistema; com ele = projeto + ecossistema. Filtre por status; corpo completo em read_decision.',
      inputSchema: toolInput({
        project_slug: slug.optional(),
        status: z.enum(DECISION_STATUSES).optional(),
        limit: z.number().int().min(1).max(200).default(50),
      }),
      annotations: READ,
    },
    wrap((args) => tools.listDecisions(args))
  );

  server.registerTool(
    'create_story',
    {
      title: 'Criar uma história',
      description:
        `${STORY_WHAT} Cria a história ativa (ou waiting com resume_when). project_slug omitido = ecossistema. ` +
        'done_when obrigatório; due exige on_fail. Tasks entram pela story_id de create_task/update_task. ' +
        'Antes, confira em list_stories que não existe uma que sirva.',
      inputSchema: toolInput({
        project_slug: slug.optional().describe('omitir para história de ecossistema'),
        title: z.string().min(1),
        done_when: z.string().min(1).describe('condição verificável de fim'),
        before: z.string().optional().describe('antes: o estado de partida'),
        conflict: z.string().optional().describe('conflito e restrições'),
        due: z.iso.date().optional().describe('prazo YYYY-MM-DD; exige on_fail'),
        on_fail: z.string().optional().describe('o que acontece se o prazo passar ou a história falhar'),
        status: z.enum(STORY_CREATE_STATUSES).optional().describe("padrão 'active'; 'waiting' exige resume_when"),
        resume_when: z.string().optional().describe('gatilho de volta (data, evento ou task), para waiting'),
        source_ref: z.string().optional().describe('decisão, spec ou doc que originou'),
        conversation_id: z.string().min(1).optional().describe('id da conversa no cliente (o mesmo do checkpoint)'),
      }),
      annotations: WRITE_ONCE,
    },
    wrap((args) => tools.createStory(args))
  );

  server.registerTool(
    'update_story',
    {
      title: 'Atualizar uma história',
      description:
        `${STORY_WHAT} Muda o cartão e o status (active | waiting | done | cancelled). Campo omitido fica; null limpa ` +
        'os opcionais. waiting exige resume_when; done e cancelled exigem outcome; done exige next_story_id (a ' +
        'próxima história) ou end_reason ("fim" explícito com motivo), nunca os dois. Recusa vem com código ' +
        '(INVALID_FIELD, NOT_FOUND) e sugestão. Grava event story.edited com quem mudou e o valor anterior.',
      inputSchema: toolInput({
        story_id: uuid,
        title: z.string().min(1).optional(),
        done_when: z.string().min(1).optional(),
        before: textOrNull.optional(),
        conflict: textOrNull.optional(),
        due: dateOrNull.optional().describe('prazo YYYY-MM-DD; null limpa; exige on_fail'),
        on_fail: textOrNull.optional(),
        status: z.enum(STORY_STATUSES).optional(),
        resume_when: textOrNull.optional(),
        outcome: textOrNull.optional().describe('desfecho; no cancelamento, o motivo'),
        next_story_id: uuid.nullable().optional().describe('a próxima história (loop)'),
        end_reason: textOrNull.optional().describe('"fim" explícito com motivo, no lugar da próxima'),
        source_ref: textOrNull.optional(),
        conversation_id: z.string().min(1).optional().describe('id da conversa no cliente (o mesmo do checkpoint)'),
      }),
      annotations: WRITE_IDEMPOTENT,
    },
    wrap((args) => tools.updateStory(args))
  );

  server.registerTool(
    'read_story',
    {
      title: 'Ler uma história',
      description:
        `${STORY_WHAT} Devolve o cartão inteiro, as tasks da história (sem corpo: status, raia, onda, depends_on ` +
        'dentro da história, pending_outside, write_scope, perfil de modelo), as ondas [{wave, task_ids}] e as ' +
        'contagens. Onda 1 = sem dependência aberta dentro da história; onda N depende só das anteriores. Duas ' +
        'tasks da mesma onda rodam juntas quando os write_scope não se cruzam. Corpo de uma task: read_task.',
      inputSchema: toolInput({ story_id: uuid }),
      annotations: READ,
    },
    wrap((args) => tools.readStory(args))
  );

  server.registerTool(
    'list_stories',
    {
      title: 'Listar histórias',
      description:
        `${STORY_WHAT} Lista sem cartão, com total, shown e items (status, prazo, tasks abertas e fechadas). Sem ` +
        'project_slug = só ecossistema; com ele = projeto + ecossistema. Ativas primeiro. Cartão e ondas: read_story.',
      inputSchema: toolInput({
        project_slug: slug.optional(),
        status: z.enum(STORY_STATUSES).optional(),
        limit: z.number().int().min(1).max(200).default(50),
      }),
      annotations: READ,
    },
    wrap((args) => tools.listStories(args))
  );

  server.registerTool(
    'whoami',
    {
      title: 'Quem sou eu',
      description: 'Identidade do actor conectado, conta, e projetos visíveis. Com o brief do hook na conversa, não precisa.',
      inputSchema: toolInput({}),
      annotations: READ,
    },
    wrap(() => tools.whoami())
  );

  server.registerTool(
    'get_context',
    {
      title: 'Brief de um projeto',
      description:
        'O brief do projeto (HARNESS-SPEC §4.5), em texto, com teto em tokens medido: estágio, próximo passo, ' +
        'tasks abertas com next_action, último checkpoint, decisões vigentes (projeto e ecossistema), capturas ' +
        'sugeridas e ponteiros (inclui a entrada do contexto no vault quando existe, pelo layout). Só aponta: corpo completo com read_task, read_decision, read_session, list_sessions, read_document. ' +
        'Nunca inclui outro projeto (D-12).',
      inputSchema: toolInput({ project_slug: slug.describe("slug do projeto, ex: 'infinitum-vault'") }),
      annotations: READ,
    },
    wrap((args) => tools.getContext(args))
  );

  server.registerTool(
    'get_project',
    {
      title: 'Linha de um projeto',
      description: 'Uma linha completa da tabela project (estágio, objetivo, próximo passo, paths).',
      inputSchema: toolInput({ project_slug: slug }),
      annotations: READ,
    },
    wrap((args) => tools.getProject(args))
  );

  server.registerTool(
    'update_project',
    {
      title: 'Atualizar um projeto',
      description:
        'Muda next_step (o "próximo passo" do topo do brief), stage e/ou objective de um projeto. Atualize ' +
        'next_step quando o que ele aponta já foi feito; cite tasks por «título» (id curto). Campo omitido fica ' +
        'como está. Grava o valor anterior no event project.edited.',
      inputSchema: toolInput({
        project_slug: slug,
        next_step: z.string().min(1).optional(),
        stage: z.enum(PROJECT_STAGES).optional(),
        objective: z.string().min(1).optional(),
        conversation_id: z.string().min(1).optional().describe('id da conversa no cliente (o mesmo do checkpoint)'),
      }),
      annotations: WRITE_IDEMPOTENT,
    },
    wrap((args) => tools.updateProject(args))
  );

  server.registerTool(
    'create_project',
    {
      title: 'Criar um projeto',
      description:
        'Cria um projeto (slug kebab-case único na conta, name, one_line; stage padrão nigredo; visibility padrão ' +
        "internal — 'private' some do whoami). Antes, confira em whoami/list_projects que não existe um que sirva. " +
        'Grava event project.created.',
      inputSchema: toolInput({
        slug: slug.describe("kebab-case, ex: 'meu-projeto'"),
        name: z.string().min(1),
        one_line: z.string().min(1).describe('o projeto numa linha'),
        stage: z.enum(PROJECT_STAGES).optional(),
        objective: z.string().min(1).optional(),
        next_step: z.string().min(1).optional(),
        visibility: z.enum(PROJECT_VISIBILITIES).optional(),
        conversation_id: z.string().min(1).optional().describe('id da conversa no cliente (o mesmo do checkpoint)'),
      }),
      annotations: WRITE_ONCE,
    },
    wrap((args) => tools.createProject(args))
  );

  server.registerTool(
    'list_projects',
    {
      title: 'Mapa do ecossistema',
      description: 'Todos os projetos com slug, nome, estágio, objetivo e próximo passo. Usado pelo painel.',
      inputSchema: toolInput({}),
      annotations: READ,
    },
    wrap(() => tools.listProjects())
  );

  server.registerTool(
    'list_tasks',
    {
      title: 'Listar tasks de um projeto',
      description:
        'Para ver o que fazer, use o brief; list_tasks é para buscar fora dele. Uma linha por task (id, prioridade, ' +
        "raia ou status, kind, título, dono), com cabeçalho de total. status: 'active' (padrão: open, claimed, " +
        "in_progress, blocked), 'closed', 'all', um status ou lista. fields: ['next_action'] acrescenta a próxima ação. " +
        'Se o cabeçalho diz que cortou, filtre ou aumente limit. Corpo de uma ou de várias: read_task.',
      inputSchema: toolInput({
        project_slug: slug,
        status: z
          .union([z.enum([...TASK_STATUS_FILTERS, ...TASK_STATUSES]), z.array(z.enum(TASK_STATUSES)).min(1)])
          .optional()
          .describe("padrão 'active'"),
        fields: z.array(z.enum(TASK_LIST_FIELDS)).optional(),
        limit: z.number().int().min(1).max(200).default(30),
      }),
      annotations: READ,
    },
    wrap((args, verbose) => tools.listTasks(args, verbose))
  );

  server.registerTool(
    'need_human',
    {
      title: 'Fila do humano',
      description:
        'O que espera uma pessoa decidir ou fazer: decisões propostas (com o Resumo para o humano), tasks humanas ' +
        'prontas e as perguntas da última conversa de cada projeto. Nada expira; ordem: vencida, o que mais segura, ' +
        'a mais antiga. Sem project_slug = ecossistema inteiro; com ele = o projeto + decisões de ecossistema. ' +
        'Devolve total, shown, counts e items (sem corpo: read_task, read_session ou o painel para o resto).',
      inputSchema: toolInput({
        project_slug: slug.optional().describe('omitir para o ecossistema inteiro'),
        limit: z.number().int().min(1).max(200).default(50),
      }),
      annotations: READ,
    },
    wrap((args) => tools.needHuman(args))
  );

  server.registerTool(
    'read_task',
    {
      title: 'Ler uma ou várias tasks',
      description:
        'Uma task (task_id) ou até 10 (task_ids). Padrão: o que serve para agir (why, done_when, next_action, links, ' +
        'dono, história, write_scope), body até 4 mil caracteres (body_truncated diz se cortou), as 3 sessões ' +
        "mais recentes e sessions_total. fields: 'body' (inteiro), 'outcome', 'sessions' (todas), 'meta' (origem, " +
        "autores, datas) ou '*' (tudo).",
      inputSchema: toolInput({
        task_id: uuid.optional(),
        task_ids: z.array(uuid).min(1).max(READ_TASKS_MAX).optional().describe('até 10 tasks numa chamada'),
        fields: z.array(z.enum(TASK_READ_FIELDS)).optional(),
      }),
      annotations: READ,
    },
    wrap((args, verbose) => tools.readTask(args, verbose))
  );

  server.registerTool(
    'create_task',
    {
      title: 'Abrir uma task',
      description:
        'Cria uma task open num projeto (autonomia de estado, D-09). Definition of Ready (G7): kind, title, why e ' +
        'next_action sempre; done_when conforme o kind; tetos na policy TASK_LIMITS. Recusa com a lista do que ' +
        `corrigir e o playbook ${PLAYBOOK_URI_PREFIX}task.`,
      inputSchema: toolInput({ project_slug: slug, ...taskDraftShape }),
      annotations: WRITE_ONCE,
    },
    wrap((args) => tools.createTask(args))
  );

  server.registerTool(
    'claim_task',
    {
      title: 'Pegar uma task',
      description:
        'Claim atômico de task open: grava a conversa dona (passe o conversation_id do checkpoint). Task já com ' +
        'outra conversa: claimed:false com owner (conversa, estado, se está ativa) — não é erro. Para continuar ' +
        'o trabalho de outra conversa (sessão nova, reviewer, outro modelo): take_over=true assume a task em ' +
        'andamento sem mudar o status (event task.handoff). Já sua: claimed:true. Task esperando dependência: ' +
        `reserva com warning. Devolver à fila: release_task. Playbook: ${PLAYBOOK_URI_PREFIX}task.`,
      inputSchema: toolInput({
        task_id: uuid,
        take_over: z.boolean().optional().describe('assume a task em andamento de outra conversa (explícito, registrado)'),
        conversation_id: z.string().min(1).optional().describe('id da conversa no cliente (o mesmo do checkpoint)'),
      }),
      annotations: WRITE_IDEMPOTENT,
    },
    wrap((args) => tools.claimTask(args))
  );

  server.registerTool(
    'release_task',
    {
      title: 'Devolver uma task à fila',
      description:
        'Desfaz o claim: claimed, in_progress ou blocked → open, sem dono nem conversa; next_action, body e ' +
        'outcome ficam. Use para claim acidental ou trabalho que vai parar. reason obrigatório (vai no event ' +
        'task.released). Qualquer conversa pode (sem trava): se a dona está ativa, devolve warning. Task já ' +
        'open: released:false. done/cancelled: INVALID_TRANSITION (são finais).',
      inputSchema: toolInput({
        task_id: uuid,
        reason: z.string().trim().min(1).describe('por que a task volta para a fila'),
        conversation_id: z.string().min(1).optional().describe('id da conversa no cliente (o mesmo do checkpoint)'),
      }),
      annotations: WRITE_IDEMPOTENT,
    },
    wrap((args) => tools.releaseTask(args))
  );

  server.registerTool(
    'update_task',
    {
      title: 'Atualizar uma task',
      description:
        'Muda status (transições: claimed→in_progress→done, in_progress↔blocked, qualquer→cancelled — NÃO abre ' +
        'uma task, isso é claim_task; voltar para open é release_task), body, next_action, outcome, assignee e o planejamento: priority, due, ' +
        'available_at (pode começar em), why, done_when e dependências (depends_on_add/remove; ciclo é recusado). ' +
        'Grava event task.edited com quem mudou e o valor anterior; devolve só id, status, raia (lane) e o que mudou ' +
        '(verbose:true devolve a task). Sem ' +
        'trava: se outra conversa ativa está com a task, grava e devolve warning. Várias ' +
        'tasks de uma vez: checkpoint(task_updates). Atualize next_action sempre que tocar a task. Definition of ' +
        'Done (G7): status=done exige outcome com ponteiro de evidência (commit, arquivo, git:/vault:, URL ou id). ' +
        `Playbook: ${PLAYBOOK_URI_PREFIX}task.`,
      inputSchema: toolInput({
        ...taskProgressShape,
        assignee: taskAssignee.optional(),
        priority: z.number().int().min(1).max(3).optional().describe('1=alta 2=normal 3=baixa'),
        due: dateOrNull.optional().describe('prazo YYYY-MM-DD; null limpa. Vencida alerta no brief, nunca some'),
        available_at: dateOrNull.optional().describe('pode começar em YYYY-MM-DD (raia depois até lá); null limpa'),
        why: z.string().optional(),
        done_when: z.string().optional(),
        depends_on_add: z.array(uuid).optional().describe('tasks de que esta passa a depender'),
        depends_on_remove: z.array(uuid).optional().describe('dependências a remover (libera se não sobrar nenhuma)'),
        conversation_id: z.string().min(1).optional().describe('id da conversa no cliente (o mesmo do checkpoint)'),
      }),
      annotations: WRITE_IDEMPOTENT,
    },
    wrap((args, verbose) => tools.updateTask(args, verbose))
  );

  server.registerTool(
    'move_task',
    {
      title: 'Mover task de projeto',
      description:
        'Muda a task para outro projeto, em qualquer status. blocked_by e quem ela bloqueia ficam como estão ' +
        '(bloqueio entre projetos vale). Mesmo projeto → moved:false. Grava event task.moved com origem e destino.',
      inputSchema: toolInput({
        task_id: uuid,
        to_project_slug: slug,
        conversation_id: z.string().min(1).optional().describe('id da conversa no cliente (o mesmo do checkpoint)'),
      }),
      annotations: WRITE_IDEMPOTENT,
    },
    wrap((args) => tools.moveTask(args))
  );

  server.registerTool(
    'create_capture',
    {
      title: 'Capturar algo (Echo)',
      description:
        'Sem classificação nenhuma — só kind + conteúdo. Triagem (virar task/decisão/nota) acontece depois, nunca aqui.',
      inputSchema: toolInput({
        kind: z.enum(CAPTURE_KINDS),
        text: z.string().optional(),
        url: z.string().optional(),
        object_ref: z.string().optional(),
      }),
      annotations: WRITE_ONCE,
    },
    wrap((args) => tools.createCapture(args))
  );

  server.registerTool(
    'triage_capture',
    {
      title: 'Triar uma captura',
      description:
        'Tira a captura do inbox e dá exatamente um destino, na mesma transação: task (task nova, mesmo DoR do ' +
        'create_task, ligada à captura), decision (proposta, como propose_decision), existing_task_id (liga a uma ' +
        'task que já existe) ou archive_reason (descarta). Captura já triada volta triaged:false e nada é criado ' +
        `(repetir não duplica). Grava event capture.triaged. Playbook: ${PLAYBOOK_URI_PREFIX}capture.`,
      inputSchema: toolInput({
        capture_id: uuid,
        task: strict({ project_slug: slug, ...taskDraftShape }).optional().describe('destino: task nova'),
        decision: strict({
          project_slug: slug.optional().describe('omitir para decisão de nível ecossistema'),
          title: z.string(),
          body: z.string().describe("MADR curto com '## Rastreio' (playbook decision)"),
        })
          .optional()
          .describe('destino: decisão proposta (só humano decide)'),
        existing_task_id: uuid.optional().describe('destino: task que já existe (grava links.capture nela)'),
        archive_reason: z.string().optional().describe('destino: descartar, com o motivo'),
        conversation_id: z.string().min(1).optional().describe('id da conversa no cliente (o mesmo do checkpoint)'),
      }),
      annotations: WRITE_IDEMPOTENT,
    },
    wrap((args) => tools.triageCapture(args))
  );

  server.registerTool(
    'checkpoint',
    {
      title: 'Checkpoint da conversa',
      description:
        'Opcional, quando o humano pedir: grava a intenção desta conversa (HARNESS-SPEC §4.3). Uma linha ' +
        'por conversa, atualizada a cada chamada. outcome: done | partial | blocked | abandoned. open_questions: ' +
        'o que depende do humano, em ordem de importância e sem limite — todas ficam na sessão; o brief mostra as ' +
        'primeiras (policy CHECKPOINT_LIMITS) e aponta o resto em read_session. Nenhuma vira task. ' +
        'deferred_questions: só a pergunta adiada de propósito, com gatilho (quando volta) — vira task ' +
        'kind=decision assignee=human com o gatilho na next_action (sem duplicar). ' +
        "notes_ref: ponteiro 'git:…' | 'vault:…' para prosa longa. next_steps: próximo passo que sobrevive à " +
        'sessão vira task (mesmo DoR do create_task; reaproveita a aberta de mesmo título). task_updates: ' +
        'progresso das tasks que a conversa tocou (status, next_action, outcome, body) no mesmo gesto, com as ' +
        'regras do update_task; um item recusado recusa tudo. O que foi feito mora nas tasks (outcome), não aqui. ' +
        'Devolve session, outcome, nº de perguntas, tasks criadas e o que mudou em cada task (verbose:true: tudo). ' +
        `Playbook: ${PLAYBOOK_URI_PREFIX}checkpoint.`,
      inputSchema: toolInput({
        project_slug: slug.optional().describe('omitir para conversa transversal (aí sem deferred_questions nem next_steps)'),
        outcome: z.enum(SESSION_OUTCOMES),
        open_questions: z.array(z.string()).optional(),
        deferred_questions: z
          .array(
            strict({
              question: z.string().describe('a pergunta, com nomes de task/decisão, não só id'),
              trigger: z.string().describe("quando volta: data, evento ou task (ex.: 'depois do piloto 0c518ee9', '2026-10-23')"),
            })
          )
          .optional(),
        notes_ref: z.string().optional(),
        next_steps: z.array(strict(taskDraftShape)).optional(),
        task_updates: z.array(strict(taskProgressShape)).optional(),
        tasks_touched: z.array(uuid).optional(),
        conversation_id: z.string().min(1).optional().describe('id da conversa no cliente, se conhecido; omitido = este processo MCP'),
      }),
      annotations: WRITE_IDEMPOTENT,
    },
    wrap((args, verbose) => tools.checkpoint(args, verbose))
  );

  server.registerTool(
    'record_session',
    {
      title: 'Resumo da sessão (alias v1)',
      description:
        'Alias compatível do v1: grava summary/left_off na mesma linha do checkpoint quando recebe o mesmo ' +
        'conversation_id do brief. Sem esse ID, grava na linha deste processo MCP, que pode ficar separada da ' +
        'telemetria da conversa. Não encerra a conversa (quem encerra é o hook). ' +
        'Prefira checkpoint(outcome, open_questions, notes_ref, next_steps).',
      inputSchema: toolInput({
        project_slug: slug.optional().describe('omitir para sessão transversal, sem projeto único'),
        summary: z.string().describe('o que foi feito'),
        left_off: z.string().describe('onde parou / o que a próxima sessão deve fazer'),
        tasks_touched: z.array(uuid).optional(),
        conversation_id: z.string().min(1).optional().describe('id da conversa no cliente, igual ao checkpoint; omitido = este processo MCP'),
      }),
      annotations: WRITE_IDEMPOTENT,
    },
    wrap((args) => tools.recordSession(args))
  );

  server.registerTool(
    'read_session',
    {
      title: 'Ler uma sessão inteira',
      description:
        'Todos os campos de uma sessão: checkpoint, summary/left_off (v1), fatos, uso, tasks tocadas e state ' +
        '(aberta | encerrada | desconhecida: sem hook ninguém marca o fim).',
      inputSchema: toolInput({ session_id: uuid }),
      annotations: READ,
    },
    wrap((args) => tools.readSession(args))
  );

  server.registerTool(
    'list_sessions',
    {
      title: 'Listar sessões',
      description:
        'Sessões de um projeto, mais recentes primeiro (último checkpoint), com prévia de uma linha e state ' +
        '(aberta | encerrada | desconhecida). project_slug omitido = sessões transversais (sem projeto). ' +
        'before pagina (ISO 8601). Corpo completo: read_session.',
      inputSchema: toolInput({
        project_slug: slug.optional(),
        limit: z.number().int().min(1).max(50).default(10),
        before: z.iso.datetime({ offset: true }).optional(),
      }),
      annotations: READ,
    },
    wrap((args) => tools.listSessions(args))
  );

  server.registerTool(
    'propose_decision',
    {
      title: 'Propor uma decisão',
      description:
        "Sempre nasce status='proposed' — só um humano decide (decided_by precisa ser actor.kind='human', " +
        "reforçado por trigger no banco; esta tool nem aceita esse campo). O body traz '## Resumo para o humano' " +
        '(o que é, por que importa, o que muda com sim e com não, recomendação; é o que need_human mostra) e ' +
        "termina com '## Rastreio': cada consequência fica 'pendente' até virar task ou 'sem ação: motivo'.",
      inputSchema: toolInput({
        project_slug: slug.optional().describe('omitir para decisão de nível ecossistema'),
        title: z.string(),
        body: z.string().describe("MADR curto com consequências e tabela final '## Rastreio' (ver playbook decision)"),
        supersedes: uuid.optional(),
      }),
      annotations: WRITE_ONCE,
    },
    wrap((args) => tools.proposeDecision(args))
  );

  server.registerTool(
    'accept_decision',
    {
      title: 'Aceitar uma decisão e materializar o backlog',
      description:
        "Registra uma decisão tomada pelo humano (decided_by é sempre o humano). Humano chama direto; agente só " +
        "registra o que o humano decidiu nesta conversa, passando human_quote com a frase dele (o hook confere no " +
        "transcript) — sem a frase, pergunte antes. Numa transação, resolve todo item 'pendente' do Rastreio: " +
        "cria uma task com source_ref=decision:<id> ou grava 'sem ação: motivo'; então muda a decisão para decided.",
      inputSchema: toolInput({
        decision_id: uuid,
        human_quote: z
          .string()
          .min(1)
          .optional()
          .describe('a frase do humano nesta conversa que decide, copiada literalmente; obrigatória quando quem chama é agente'),
        conversation_id: z.string().min(1).optional().describe('id da conversa no cliente (o mesmo do checkpoint)'),
        resolutions: z.array(
          z.discriminatedUnion('disposition', [
            strict({
              item: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
              disposition: z.literal('task'),
              task: strict({ project_slug: slug, ...decisionTaskDraftShape }),
            }),
            strict({
              item: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
              disposition: z.literal('no_action'),
              reason: z.string().min(1),
            }),
          ])
        ),
      }),
      annotations: WRITE_ONCE,
    },
    wrap((args) => tools.acceptDecision(args))
  );

  server.registerTool(
    'read_document',
    {
      title: 'Ler um documento',
      description:
        "Carrega sob demanda um ponteiro de doc ('git:<caminho>' relativo à raiz Infinitum ou 'vault:<caminho>' " +
        'relativo ao vault). Isto é a única forma de ver conteúdo de documento — get_context nunca inclui isso. ' +
        'Recusa caminho fora da raiz e arquivo que o git ignora (.env, node_modules).',
      inputSchema: toolInput({ ref: z.string().min(1) }),
      annotations: READ,
    },
    wrap((args) => tools.readDocument(args), { keepIds: true })
  );

  // Playbooks (HARNESS-SPEC §10.4) como resources: <INFINITUM_ROOT>/playbooks/<nome>.md.
  server.registerResource(
    'playbook',
    new ResourceTemplate(`${PLAYBOOK_URI_PREFIX}{name}`, {
      list: () => ({
        resources: listPlaybooks().map((name) => ({
          uri: `${PLAYBOOK_URI_PREFIX}${name}`,
          name: `playbook ${name}`,
          mimeType: 'text/markdown',
        })),
      }),
    }),
    {
      title: 'Playbooks do Infinitum',
      description: 'Como se faz aqui: checkpoint, task, decision, capture… Os erros de G7/G8 apontam para eles.',
      mimeType: 'text/markdown',
    },
    (uri, { name }) => ({
      contents: [{ uri: uri.href, mimeType: 'text/markdown', text: readPlaybook(Array.isArray(name) ? name.join('/') : (name ?? '')) }],
    })
  );

  return server;
}
