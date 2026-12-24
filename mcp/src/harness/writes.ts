// Escritas do domínio do Core para quem não é o servidor MCP — hoje o painel:
// as mesmas funções, as mesmas regras (DoR/DoD, grafo de status, triagem atômica) e os mesmos erros.
// Também as leituras que só o painel usa (Observatório; raia Precisa do humano;
// quadro de tasks), pela mesma porta.
// Quem chama monta o ctx (q preso a UMA transação com a conta setada, actor, conversa) e faz o
// COMMIT/ROLLBACK. Este arquivo e o que ele importa não usam driver, .env nem singleton: o painel
// copia o fechamento deles para packages/core-domain (scripts/sync-core.mjs do painel).
export { parseDecisionTrace } from './backlog-trace.ts';
export {
  BOARD_LANES,
  BOARD_NO_KIND,
  BOARD_NO_STORY,
  taskBoard,
  type BoardFilters,
  type BoardItem,
  type BoardOption,
  type TaskBoard,
} from './board.ts';
export { restoreCapture, triageCapture, type CaptureTriage, type RestoreResult, type TriageResult } from './captures.ts';
export {
  acceptDecision,
  proposeDecision,
  rejectDecision,
  type AcceptDecisionInput,
  type AcceptDecisionResult,
  type DecisionProposal,
  type DecisionResolution,
  type ProposedDecision,
  type RejectDecisionInput,
  type RejectDecisionResult,
} from './decisions.ts';
export {
  TASK_ASSIGNEES,
  TASK_KINDS,
  type Actor,
  type Conversation,
  type ConversationCtx,
  type Q,
  type QueryResult,
  type TaskDraft,
  type TaskAssignee,
  type TaskKind,
  type TaskLane,
} from './domain.ts';
export { CoreError, HarnessError, type CoreErrorCode } from './errors.ts';
export { needHuman, type HumanItem, type HumanItemKind, type NeedHumanResult } from './human.ts';
export { listInbox, readCapture, type CaptureFull, type InboxItem } from './inbox.ts';
export { type PageInput } from './pagination.ts';
export {
  OBSERVATORY_DAYS_MAX,
  OBSERVATORY_TZ,
  observatoryGates,
  observatoryOverview,
  observatorySession,
  observatorySessions,
  type ContextMeterValue,
  type ObservatoryGateFiring,
  type ObservatoryGates,
  type ObservatoryOverview,
  type ObservatorySession,
  type ObservatorySessionRow,
  type ObservatorySessions,
  type ObservatoryTotals,
  type ObservatoryWindow,
  type SeriesDay,
} from './observatory.ts';
export { claimTask, releaseTask, type ClaimResult, type ReleaseResult } from './owner.ts';
export { listDecisions, readDecision, readTask, type TaskRead, type DecisionFull, type DecisionListItem, type DecisionListInput } from './reads.ts';
export { readTaskDetail, editTaskDetail, type TaskDetail, type TaskRelation, type TaskEvent } from './task-detail.ts';
export { listStories, readStory, type StoryListInput, type StoryListItem, type StoryRead, type StoryProgress, type StoryTask, type StoryWave } from './stories.ts';
export { TASK_LANE_LABEL, createTask, updateTask, type TaskUpdate, type UpdatedTask } from './tasks.ts';
export { commandIndex, railCounts, type CommandEntry, type CommandEntryKind, type RailCounts } from './rail.ts';
export { CHANGE_KINDS, changesSince, lastVisit, recordVisit, type ChangeGroup, type ChangeItem, type ChangeKind, type ChangesSince } from './visits.ts';
export { COST_COVERAGE_LABEL, MISSING_COST_SOURCE_LABEL, formatSessionCost } from './session-cost.ts';
