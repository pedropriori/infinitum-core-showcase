// Regras de forma da camada ① (HARNESS-SPEC-v0.2 §5, §6): G7 (DoR em create_task, DoD em
// update_task→done) e G8 (checkpoint válido). Funções puras: recebem os tetos já lidos da policy.
// Tipos e enums são garantidos antes, pelo schema zod estrito de cada tool; aqui ficam as regras
// que dependem da policy ou do conteúdo.
import type { TaskDraft, TaskKind } from './domain.ts';
import { HarnessError } from './errors.ts';
import type { TaskLimits } from './policy.ts';

// O que conta como ponteiro de evidência num outcome (DoD). Formato, não conteúdo: quem lê
// segue o ponteiro. Constante aqui porque é a definição do formato, não um teto ajustável.
export const EVIDENCE_PATTERNS: readonly { label: string; re: RegExp }[] = [
  { label: 'hash de commit ou id (7+ hex)', re: /\b[0-9a-f]{7,40}\b/i },
  { label: "ref 'git:', 'vault:' ou 'r2:'", re: /\b(git|vault|r2):\S+/ },
  { label: 'URL', re: /\bhttps?:\/\/\S+/ },
  { label: 'caminho de arquivo', re: /[\w.-]+\/[\w./-]*\.\w+/ },
];

// Ponteiro de documento: 'git:<caminho>' ou 'vault:<caminho>', relativo à raiz do esquema. O vault
// nomeia notas com espaço, acento e vírgula ("[Projeto] - [Descrição].md"), então o caminho aceita
// qualquer caractere imprimível; recusa só o que nunca é caminho relativo válido.
const POINTER_RE = /^(git|vault):(.*)$/s;

// Problema de forma do ponteiro, ou null se ele é válido. Mesma regra para notes_ref e links.docs.
export function pointerProblem(ref: string): string | null {
  const rel = POINTER_RE.exec(ref)?.[2];
  if (rel === undefined) return 'prefixo desconhecido';
  if (rel.trim() === '') return 'caminho vazio';
  if (rel !== rel.trim()) return 'espaço no começo ou no fim do caminho';
  if (/\p{Cc}/u.test(rel)) return 'caractere de controle (quebra de linha, tab) no caminho';
  if (/^([/\\]|[a-z]:)/i.test(rel)) return 'caminho absoluto; o caminho é relativo à raiz';
  if (rel.split(/[/\\]/).includes('..')) return "'..' no caminho";
  return null;
}

function pointerMessage(field: string, ref: string, why: string): string {
  return `${field} '${ref}' não é ponteiro (${why}): use 'git:<caminho>' ou 'vault:<caminho>', relativo à raiz.`;
}

function blank(s: string | undefined): boolean {
  return s === undefined || s.trim() === '';
}

function lengthProblem(field: string, value: string, max: number): string {
  return `${field} tem ${value.length} caracteres; o teto é ${max} (policy TASK_LIMITS). Encurte — detalhe vai no body.`;
}

// DoR (§5): kind, why e next_action sempre; done_when conforme o kind; tetos de tamanho.
// `label` identifica o rascunho quando vários são validados juntos (next_steps do checkpoint).
export function taskReadyProblems(draft: TaskDraft, limits: TaskLimits, label?: string): string[] {
  const prefix = label ? `${label}: ` : '';
  const problems: string[] = [];
  if (blank(draft.title)) problems.push(`${prefix}title vazio. Use verbo + objeto.`);
  else if (draft.title.length > limits.title_max_chars) {
    problems.push(prefix + lengthProblem('title', draft.title, limits.title_max_chars));
  }
  if (blank(draft.why)) problems.push(`${prefix}why vazio — diga por que a task existe (≤ ${limits.why_max_chars} caracteres).`);
  else if (draft.why.length > limits.why_max_chars) {
    problems.push(prefix + lengthProblem('why', draft.why, limits.why_max_chars));
  }
  if (blank(draft.next_action)) {
    problems.push(`${prefix}next_action vazio — verbo + objeto + onde (≤ ${limits.next_action_max_chars} caracteres).`);
  } else if (draft.next_action.length > limits.next_action_max_chars) {
    problems.push(prefix + lengthProblem('next_action', draft.next_action, limits.next_action_max_chars));
  }
  if (limits.done_when_required_kinds.includes(draft.kind) && blank(draft.done_when)) {
    problems.push(
      `${prefix}done_when é obrigatório para kind='${draft.kind}' (${limits.done_when_required_kinds.join(', ')}): ` +
        'como se verifica que acabou.'
    );
  }
  draft.links?.docs?.forEach((ref, i) => {
    const why = pointerProblem(ref);
    if (why) problems.push(prefix + pointerMessage(`links.docs[${i}]`, ref, why));
  });
  return problems;
}

export function assertTaskReady(draft: TaskDraft, limits: TaskLimits): void {
  const problems = taskReadyProblems(draft, limits);
  if (problems.length) throw new HarnessError('G7 DoR (create_task)', problems, 'task');
}

export interface TaskEditShape {
  next_action?: string | undefined;
  why?: string | undefined;
  done_when?: string | undefined;
  depends_on_add?: string[] | undefined;
  depends_on_remove?: string[] | undefined;
}

// G7 no update_task (e em cada task_updates[i] do checkpoint): tetos, why e done_when não esvaziam.
// `kind` é o da task (null nas antigas, sem done_when obrigatório).
export function taskUpdateProblems(edit: TaskEditShape, kind: TaskKind | null, limits: TaskLimits, label?: string): string[] {
  const prefix = label ? `${label}: ` : '';
  const problems: string[] = [];
  if (edit.next_action !== undefined && edit.next_action.length > limits.next_action_max_chars) {
    problems.push(prefix + lengthProblem('next_action', edit.next_action, limits.next_action_max_chars));
  }
  if (edit.why !== undefined) {
    if (blank(edit.why)) problems.push(`${prefix}why vazio — diga por que a task existe.`);
    else if (edit.why.length > limits.why_max_chars) problems.push(prefix + lengthProblem('why', edit.why, limits.why_max_chars));
  }
  if (edit.done_when !== undefined && blank(edit.done_when) && kind !== null && limits.done_when_required_kinds.includes(kind)) {
    problems.push(`${prefix}done_when não pode ficar vazio para kind='${kind}': como se verifica que acabou.`);
  }
  const both = (edit.depends_on_add ?? []).filter((id) => edit.depends_on_remove?.includes(id));
  if (both.length) problems.push(`${prefix}dependência em depends_on_add e depends_on_remove ao mesmo tempo: ${both.join(', ')}.`);
  return problems;
}

export function hasEvidence(text: string): boolean {
  return EVIDENCE_PATTERNS.some(({ re }) => re.test(text));
}

// DoD (§5): fechar exige outcome com ponteiro de evidência — o que foi feito e onde se confere.
export function assertTaskDone(outcome: string, label?: string): void {
  const prefix = label ? `${label}: ` : '';
  if (blank(outcome)) {
    throw new HarnessError(
      'G7 DoD (update_task→done)',
      [`${prefix}outcome vazio. Diga o que foi feito e onde se confere (commit, arquivo, git:/vault:, URL, id).`],
      'task'
    );
  }
  if (!hasEvidence(outcome)) {
    throw new HarnessError(
      'G7 DoD (update_task→done)',
      [`${prefix}outcome sem ponteiro de evidência. Inclua um de: ${EVIDENCE_PATTERNS.map((p) => p.label).join('; ')}.`],
      'task'
    );
  }
}

export interface CheckpointShape {
  open_questions: string[];
  deferred_questions?: { question: string; trigger: string }[] | undefined;
  notes_ref?: string | undefined;
  project_slug?: string | undefined;
}

// G8 (§4.3). Quantidade de perguntas nunca é erro (todas ficam na sessão); forma é. Pergunta
// adiada precisa de gatilho: sem ele não há quando voltar, e ela é só uma open_question.
export function checkpointProblems(
  { open_questions, deferred_questions = [], notes_ref, project_slug }: CheckpointShape,
  hasNextSteps: boolean
): string[] {
  const problems: string[] = [];
  open_questions.forEach((question, i) => {
    if (blank(question)) problems.push(`open_questions[${i}] vazia.`);
  });
  deferred_questions.forEach(({ question, trigger }, i) => {
    if (blank(question)) problems.push(`deferred_questions[${i}].question vazia.`);
    if (blank(trigger)) problems.push(`deferred_questions[${i}].trigger vazio: diga quando a pergunta volta (data, evento ou task); sem gatilho, use open_questions.`);
  });
  const notesProblem = notes_ref === undefined ? null : pointerProblem(notes_ref);
  if (notes_ref !== undefined && notesProblem) problems.push(pointerMessage('notes_ref', notes_ref, notesProblem));
  if (!project_slug && (deferred_questions.length > 0 || hasNextSteps)) {
    problems.push(
      'project_slug é obrigatório quando há deferred_questions ou next_steps — elas viram tasks e task pertence a um projeto.'
    );
  }
  return problems;
}

// Título de task derivado de uma pergunta adiada. Corte visível ('…') e pergunta inteira no
// body da task: nada se perde, e o mesmo texto gera sempre o mesmo título (base da deduplicação).
export function questionTitle(question: string, maxChars: number): string {
  const clean = question.trim().replace(/\s+/g, ' ');
  if (clean.length <= maxChars) return clean;
  const cut = clean.slice(0, maxChars - 1);
  const lastSpace = cut.lastIndexOf(' ');
  return (lastSpace > maxChars / 2 ? cut.slice(0, lastSpace) : cut).trimEnd() + '…';
}
