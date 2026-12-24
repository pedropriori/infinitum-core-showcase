// Tipos do domínio do Core. Os enums espelham os tipos do Postgres (migrations 001, 004, 005): o
// banco é a fonte; se uma migration mudar um enum, muda aqui também (o teste de protocolo confere
// o que o servidor anuncia). Um lugar só: os schemas zod do servidor e os tipos das linhas leem daqui.

export const ACTOR_KINDS = ['human', 'agent', 'service'] as const;
export const TASK_STATUSES = ['open', 'claimed', 'in_progress', 'blocked', 'done', 'cancelled'] as const;
export const TASK_KINDS = ['build', 'research', 'decision', 'fix', 'content', 'ops'] as const;
export const TASK_ASSIGNEES = ['human', 'agent'] as const;
export const TASK_ESTIMATES = ['S', 'M', 'L'] as const;
export const SESSION_OUTCOMES = ['done', 'partial', 'blocked', 'abandoned'] as const;
export const CAPTURE_KINDS = ['text', 'link', 'file', 'audio', 'image', 'video'] as const;
export const DECISION_STATUSES = ['proposed', 'decided', 'implemented', 'verified', 'deprecated'] as const;
// Raia de uma task não fechada, derivada pela view task_flow (migration 007, fluxo-de-trabalho §2.1).
export const TASK_LANES = ['ready', 'doing', 'human', 'waiting', 'later'] as const;
// Quadrante de Eisenhower derivado de priority × due × blocks_open; nunca gravado.
export const TASK_QUADRANTS = ['agora', 'agende', 'delegue', 'algum_dia'] as const;
// Estado de uma conversa, derivado de ended_at (gravado só pelo close do hook), checkpoint_at e
// harness_version (sessionStateSql em reads.ts); nunca gravado.
export const SESSION_STATES = ['aberta', 'encerrada', 'desconhecida'] as const;
// História (migration 011): transformação com fim que agrupa tasks.
export const STORY_STATUSES = ['active', 'waiting', 'done', 'cancelled'] as const;
// Perfil + esforço de modelo da task (migrations 011 e 012); a tabela perfil → modelo por cliente
// fica na harness.config.json. Esforço só com perfil (CHECK no banco).
export const TASK_MODEL_PROFILES = ['fast', 'standard', 'deep'] as const;
export const TASK_MODEL_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;

export type ActorKind = (typeof ACTOR_KINDS)[number];
export type TaskStatus = (typeof TASK_STATUSES)[number];
export type TaskKind = (typeof TASK_KINDS)[number];
export type TaskAssignee = (typeof TASK_ASSIGNEES)[number];
export type TaskEstimate = (typeof TASK_ESTIMATES)[number];
export type SessionOutcome = (typeof SESSION_OUTCOMES)[number];
export type CaptureKind = (typeof CAPTURE_KINDS)[number];
export type DecisionStatus = (typeof DECISION_STATUSES)[number];
export type TaskLane = (typeof TASK_LANES)[number];
export type TaskQuadrant = (typeof TASK_QUADRANTS)[number];
export type SessionState = (typeof SESSION_STATES)[number];
export type StoryStatus = (typeof STORY_STATUSES)[number];
export type TaskModelProfile = (typeof TASK_MODEL_PROFILES)[number];
export type TaskModelEffort = (typeof TASK_MODEL_EFFORTS)[number];

// Função de query: db.query no servidor, cliente preso a uma transação em withTransaction e nos
// testes, cliente do Pool do Neon no painel. O tipo da linha é declarado por quem consulta — o driver
// não confere em tempo de execução, então a declaração tem que bater com o SELECT ao lado. Só o que o
// domínio lê do resultado, sem importar tipo de driver: o pg e o Neon entregam os dois campos.
export interface QueryResult<R> {
  rows: R[];
  rowCount: number | null;
}
export type Q = <R extends object>(text: string, params?: unknown[]) => Promise<QueryResult<R>>;

export interface Actor {
  id: string;
  kind: ActorKind;
  name: string;
  machine: string | null;
}

// A conversa que o checkpoint atualiza (UNIQUE account_id, client, conversation_id).
export interface Conversation {
  client: string;
  conversationId: string;
  startedAt: Date;
}

export interface Ctx {
  q: Q;
  actor: Actor;
}

export interface ConversationCtx extends Ctx {
  conversation: Conversation;
}

// task.links (jsonb): ponteiros para o que originou ou acompanha a task.
export interface TaskLinks {
  decisions?: string[] | undefined;
  sessions?: string[] | undefined;
  capture?: string | undefined;
  docs?: string[] | undefined;
  research?: string[] | undefined;
}

// Rascunho de task v2 (HARNESS-SPEC §5) — create_task e next_steps do checkpoint.
export interface TaskDraft {
  kind: TaskKind;
  title: string;
  why: string;
  next_action: string;
  done_when?: string | undefined;
  body?: string | undefined;
  priority?: number | undefined;
  assignee?: TaskAssignee | undefined;
  estimate?: TaskEstimate | undefined;
  due?: string | undefined;
  links?: TaskLinks | undefined;
  source_ref?: string | undefined;
  blocked_by?: string | undefined;
  // história (NULL = avulsa), caminhos que escreve (NULL = não declarado; [] = não escreve arquivo),
  // perfil e esforço de modelo — migration 011; a forma é checada pelo banco.
  story_id?: string | undefined;
  write_scope?: string[] | undefined;
  model_profile?: TaskModelProfile | undefined;
  model_effort?: TaskModelEffort | undefined;
}

// count(*) volta do pg como string (bigint): converter sempre por aqui.
export function toCount(value: string | number | null | undefined): number {
  return Number(value ?? 0);
}
