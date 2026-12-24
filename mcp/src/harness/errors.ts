// Erros do Core escritos para o modelo se recuperar (HARNESS-SPEC-v0.2 §2 princípio 5): um código
// estável para decidir o que fazer, a mensagem do que está errado e, quando há, a sugestão do
// próximo passo. O servidor MCP devolve os três no texto do erro.
// Playbooks moram em <INFINITUM_ROOT>/playbooks/<nome>.md e são servidos como MCP resource.
// Sem import de driver: o painel roda este domínio pelo driver do Neon, então o
// erro do Postgres é reconhecido pela forma (SQLSTATE), não pela classe do pg.

export const PLAYBOOK_URI_PREFIX = 'infinitum://playbook/';

export type CoreErrorCode =
  | 'NOT_FOUND' // o id/slug não existe (ou o RLS não deixa ver)
  | 'AMBIGUOUS_ID' // prefixo de id que casa com mais de um registro (ids.ts)
  | 'INVALID_TRANSITION' // mudança de status fora do grafo (trigger da migration 006)
  | 'GATE_REJECTED' // G7/G8: forma do registro recusada, nada gravado
  | 'INVALID_REF' // ponteiro de documento fora da raiz, ignorado pelo git ou mal formado
  | 'CONFIG_MISSING' // env var ou policy ausente nesta máquina/conta
  | 'POLICY_INVALID' // policy existe mas não passa no schema
  | 'DATA_INVALID' // coluna jsonb do Core fora da forma esperada (dado a corrigir no banco)
  | 'INVALID_FIELD' // um campo enviado fere uma CHECK nomeada do banco (cartão da história, write_scope…)
  | 'CORE_FROZEN' // banco em modo só leitura
  | 'DB_REJECTED'; // o Postgres recusou por regra (constraint, trigger, RLS, valor inválido)

export class CoreError extends Error {
  readonly code: CoreErrorCode;
  readonly hint: string | null;

  constructor(code: CoreErrorCode, message: string, hint: string | null = null) {
    super(message);
    this.name = 'CoreError';
    this.code = code;
    this.hint = hint;
  }
}

export function playbookPointer(name: string): string {
  return `${PLAYBOOK_URI_PREFIX}${name} (ou read_document('git:playbooks/${name}.md'))`;
}

// Erro de forma da camada ① (G7/G8): a lista do que corrigir e o playbook.
export class HarnessError extends CoreError {
  readonly gate: string;
  readonly problems: string[];
  readonly playbook: string;

  constructor(gate: string, problems: string[], playbook: string) {
    const list = problems.map((p) => `- ${p}`).join('\n');
    super('GATE_REJECTED', `${gate}: recusado, nada foi gravado.\n${list}\nPlaybook: ${playbookPointer(playbook)}`);
    this.name = 'HarnessError';
    this.gate = gate;
    this.problems = problems;
    this.playbook = playbook;
  }
}

// NOT_FOUND por entidade: a mensagem e onde o modelo acha o id certo.
const NOT_FOUND = {
  decision: { message: (id: string) => `Decisão '${id}' não encontrada.`, hint: 'use list_decisions(project_slug) ou list_decisions() para achar o id.' },
  project: { message: (id: string) => `Projeto '${id}' não encontrado.`, hint: 'use whoami para ver os slugs visíveis.' },
  task: { message: (id: string) => `Task '${id}' não encontrada.`, hint: 'use list_tasks(project_slug) para achar o id.' },
  session: { message: (id: string) => `Sessão '${id}' não encontrada.`, hint: 'use list_sessions(project_slug) para achar o id.' },
  capture: { message: (id: string) => `Captura '${id}' não encontrada.`, hint: 'o brief lista as capturas sugeridas do projeto; o painel mostra o inbox inteiro.' },
  story: { message: (id: string) => `História '${id}' não encontrada.`, hint: 'use list_stories(project_slug) ou list_stories() para achar o id.' },
} as const;

export function notFound(what: keyof typeof NOT_FOUND, id: string): CoreError {
  return new CoreError('NOT_FOUND', NOT_FOUND[what].message(id), NOT_FOUND[what].hint);
}

// Recusas do banco que têm código próprio: a regra é o trigger/constraint; aqui só o nome dele, a
// mensagem em português e o que fazer. A regra mora no banco (migration 011 para história e task);
// o MCP só traduz. FK composta (23503) que não acha o alvo vira NOT_FOUND da entidade apontada.
interface ConstraintRule {
  code: CoreErrorCode;
  message?: string;
  hint?: string;
}
const CONSTRAINT_RULES: Readonly<Record<string, ConstraintRule>> = {
  task_status_transition: { code: 'INVALID_TRANSITION' },
  story_title_not_blank: { code: 'INVALID_FIELD', message: 'title da história vazio.', hint: 'mande o título com texto: o nome da transformação.' },
  story_done_when_not_blank: {
    code: 'INVALID_FIELD',
    message: 'done_when da história vazio: história é transformação com fim.',
    hint: 'diga a condição verificável de fim; área permanente não é história.',
  },
  story_due_needs_on_fail: {
    code: 'INVALID_FIELD',
    message: 'história com prazo (due) e sem on_fail.',
    hint: 'mande on_fail (o que acontece se o prazo passar) junto com due, ou tire o prazo com due: null.',
  },
  story_waiting_needs_resume_when: {
    code: 'INVALID_FIELD',
    message: "status 'waiting' sem resume_when.",
    hint: 'mande resume_when com o gatilho de volta (data, evento ou task) junto com o status.',
  },
  story_closed_needs_outcome: {
    code: 'INVALID_FIELD',
    message: 'fechar a história (done ou cancelled) exige outcome.',
    hint: 'mande outcome com o desfecho (no cancelamento, o motivo) junto com o status.',
  },
  story_done_needs_next_or_end: {
    code: 'INVALID_FIELD',
    message: "status 'done' sem next_story_id nem end_reason.",
    hint: 'feche com a próxima história (next_story_id) ou com "fim" explícito e o motivo (end_reason).',
  },
  story_next_or_end_not_both: {
    code: 'INVALID_FIELD',
    message: 'next_story_id e end_reason ao mesmo tempo.',
    hint: 'escolha um: para trocar, mande o novo e o outro como null.',
  },
  story_next_not_self: { code: 'INVALID_FIELD', message: 'next_story_id aponta para a própria história.', hint: 'a próxima história é outra; ache o id em list_stories.' },
  task_write_scope_paths: {
    code: 'INVALID_FIELD',
    message: 'write_scope com caminho inválido (vazio, com \\ ou absoluto).',
    hint: "use caminhos relativos à raiz do Infinitum com '/', ex.: 'systems/infinitum-core/mcp/src/harness/'; [] = não escreve arquivo; null = não declarado.",
  },
  task_model_effort_needs_profile: {
    code: 'INVALID_FIELD',
    message: 'model_effort sem model_profile.',
    hint: 'mande model_profile (fast | standard | deep) junto, ou tire o esforço com model_effort: null.',
  },
  story_project_fkey: { code: 'NOT_FOUND', message: 'projeto da história não encontrado nesta conta.', hint: NOT_FOUND.project.hint },
  story_next_story_fkey: { code: 'NOT_FOUND', message: 'next_story_id não é uma história desta conta.', hint: NOT_FOUND.story.hint },
  task_story_fkey: { code: 'NOT_FOUND', message: 'story_id não é uma história desta conta.', hint: NOT_FOUND.story.hint },
};

// Classes de SQLSTATE que são recusa por regra (não bug nosso): 22 dado inválido, 23 integridade
// (constraint, CHECK de trigger), P0001 RAISE sem código, 42501 privilégio/RLS.
function isRuleRejection(sqlState: string | undefined): boolean {
  return sqlState !== undefined && (sqlState.startsWith('22') || sqlState.startsWith('23') || sqlState === 'P0001' || sqlState === '42501');
}

// Campos que o pg e o @neondatabase/serverless (que embute um pg) põem no erro do servidor.
interface PostgresError extends Error {
  code: string;
  severity: string;
  constraint?: string | undefined;
  detail?: string | undefined;
  hint?: string | undefined;
}

function isPostgresError(e: unknown): e is PostgresError {
  if (!(e instanceof Error)) return false;
  const { code, severity } = e as Partial<Record<'code' | 'severity', unknown>>;
  return typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code) && typeof severity === 'string';
}

// O papel infinitum_core_app abre toda transação em modo só leitura
// (ALTER ROLE infinitum_core_app SET default_transaction_read_only = on; volta com RESET).
const READ_ONLY_SQL_TRANSACTION = '25006';
const FROZEN_HINT =
  'não repita a gravação; liste na resposta o que ficou sem registrar.';

// Erro do Postgres → CoreError com código; null se não for recusa por regra (aí é INTERNAL).
export function fromDatabaseError(e: unknown): CoreError | null {
  if (!isPostgresError(e)) return null;
  if (e.code === READ_ONLY_SQL_TRANSACTION) return new CoreError('CORE_FROZEN', 'O Core está congelado: o banco só aceita leitura.', FROZEN_HINT);
  if (!isRuleRejection(e.code)) return null;
  const name = e.constraint;
  const rule = name ? CONSTRAINT_RULES[name] : undefined;
  if (name && rule?.message) return new CoreError(rule.code, `${rule.message} (constraint ${name})`, rule.hint ?? null);
  const message = [e.message, e.detail].filter(Boolean).join(' — ');
  const hint = e.hint ?? rule?.hint ?? (rule ? null : 'o banco recusou por regra (constraint, trigger ou RLS); corrija o dado, não repita igual.');
  return new CoreError(rule?.code ?? 'DB_REJECTED', message, hint);
}
