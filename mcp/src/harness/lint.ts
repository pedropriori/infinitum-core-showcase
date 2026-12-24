// harness lint (HARNESS-SPEC-v0.2 §8, §10.1): o que é mecânico nas instruções e nos playbooks.
// Funções puras sobre o conteúdo dos arquivos; quem lê o disco é scripts/harness-lint.ts. As
// regras (tetos, padrões, catálogo) vêm de harness.config.json → lint, nunca daqui (D-27).
import type { LintConfig } from '../hook/config.ts';

export type LintLevel = 'error' | 'warning';

export interface LintFinding {
  level: LintLevel;
  file: string;
  line: number | null;
  check: string;
  message: string;
}

// Um arquivo lido: caminho relativo à raiz Infinitum e conteúdo; null = não existe.
export interface LintFile {
  path: string;
  content: string | null;
}

function lines(content: string): string[] {
  const all = content.replace(/\r\n/g, '\n').split('\n');
  if (all.at(-1) === '') all.pop();
  return all;
}

function finding(level: LintLevel, file: string, line: number | null, check: string, message: string): LintFinding {
  return { level, file, line, check, message };
}

// AGENTS.md: existe, cabe no teto, cada regra R-xx tem id único e mecanismo; "só playbook" é dívida.
export function lintIndex(file: LintFile, cfg: LintConfig): LintFinding[] {
  if (file.content === null) return [finding('error', file.path, null, 'index-missing', 'o índice de instruções não existe.')];
  const out: LintFinding[] = [];
  const ls = lines(file.content);
  if (ls.length > cfg.index_max_lines) {
    out.push(finding('error', file.path, null, 'index-size', `${ls.length} linhas; o teto é ${cfg.index_max_lines}. Mova o como-fazer para um playbook.`));
  }
  const ruleRe = new RegExp(cfg.rule_line);
  const mechRe = new RegExp(cfg.rule_mechanism);
  const debtRe = new RegExp(cfg.rule_mechanism_debt, 'i');
  const seen = new Map<string, number>();
  ls.forEach((text, i) => {
    const id = ruleRe.exec(text)?.[1];
    if (!id) return;
    const lineNo = i + 1;
    const first = seen.get(id);
    if (first !== undefined) out.push(finding('error', file.path, lineNo, 'rule-duplicate', `${id} repetida (primeira na linha ${first}).`));
    else seen.set(id, lineNo);
    const mechanism = mechRe.exec(text)?.[1]?.trim();
    if (!mechanism) {
      out.push(finding('error', file.path, lineNo, 'rule-no-mechanism', `${id} sem mecanismo: diga o que a impõe (schema, gate, eval, lint) ou 'só playbook'.`));
    } else if (debtRe.test(mechanism)) {
      out.push(finding('warning', file.path, lineNo, 'rule-debt', `${id} imposta só por playbook — dívida a pagar (§10.1: candidata a sair em 30 dias).`));
    }
  });
  if (seen.size === 0) out.push(finding('error', file.path, null, 'rule-none', 'nenhuma regra R-xx encontrada no formato de lint.rule_line.'));
  return out;
}

// CLAUDE.md / GEMINI.md: só apontam para o índice.
export function lintPointer(file: LintFile, cfg: LintConfig): LintFinding[] {
  if (file.content === null) return [finding('error', file.path, null, 'pointer-missing', `deveria existir e apontar para ${cfg.index_file}.`)];
  const out: LintFinding[] = [];
  const n = lines(file.content).length;
  if (n > cfg.pointer_max_lines) {
    out.push(finding('error', file.path, null, 'pointer-size', `${n} linhas; arquivo de ponteiro tem teto de ${cfg.pointer_max_lines}. O conteúdo vai para ${cfg.index_file}.`));
  }
  if (!file.content.includes(cfg.index_file)) {
    out.push(finding('error', file.path, null, 'pointer-target', `não menciona ${cfg.index_file}.`));
  }
  return out;
}

// Estado, história ou "onde parou" em arquivo de instrução (constituição §1; §10.1).
export function lintState(file: LintFile, cfg: LintConfig): LintFinding[] {
  if (file.content === null) return [];
  const patterns = cfg.state_patterns.map((p) => ({ id: p.id, re: new RegExp(p.pattern, p.flags) }));
  const out: LintFinding[] = [];
  outsideFences(lines(file.content)).forEach(({ text, lineNo }) => {
    for (const p of patterns) {
      if (p.re.test(text)) {
        out.push(finding('error', file.path, lineNo, `state:${p.id}`, 'estado em arquivo de instrução — isso mora no Core (task.next_action, checkpoint).'));
        break;
      }
    }
  });
  return out;
}

// Playbook: seções obrigatórias (por quê · passos · template · bom/ruim · o que impõe) e teto.
export function lintPlaybook(file: LintFile, cfg: LintConfig): LintFinding[] {
  if (file.content === null) return [finding('error', file.path, null, 'playbook-missing', 'playbook do catálogo v1 (§10.4) não existe.')];
  const out: LintFinding[] = [];
  const ls = lines(file.content);
  if (ls.length > cfg.playbook_max_lines) {
    out.push(finding('error', file.path, null, 'playbook-size', `${ls.length} linhas; o teto é ${cfg.playbook_max_lines}.`));
  }
  const headings = outsideFences(ls)
    .map(({ text }) => /^##\s+(.+?)\s*$/.exec(text)?.[1])
    .filter((h) => h !== undefined);
  // "## Template (MADR mínimo)" conta como "## Template".
  for (const section of cfg.playbook_sections) {
    if (!headings.some((h) => h === section || h.startsWith(`${section} (`))) out.push(finding('error', file.path, null, 'playbook-section', `falta a seção '## ${section}'.`));
  }
  return out;
}

// Constituição regra 5: prosa sem quebra de linha no meio do parágrafo. Duas linhas seguidas de
// texto corrido (fora de bloco de código, lista, tabela, citação e título) = parágrafo quebrado.
export function lintProse(file: LintFile): LintFinding[] {
  if (file.content === null) return [];
  const out: LintFinding[] = [];
  let prev: { text: string; lineNo: number } | null = null;
  for (const cur of outsideFences(lines(file.content))) {
    if (prev && prev.lineNo === cur.lineNo - 1 && isProse(prev.text) && isProse(cur.text) && !/\s{2}$|\\$/.test(prev.text)) {
      out.push(finding('error', file.path, cur.lineNo, 'prose-hard-wrap', 'parágrafo quebrado no meio (regra 5 da constituição): junte com a linha anterior.'));
    }
    prev = cur;
  }
  return out;
}

function isProse(text: string): boolean {
  if (text.trim() === '') return false;
  if (/^\s/.test(text)) return false; // continuação de lista ou código indentado
  return !/^(#|[-*+]\s|\d+[.)]\s|\||>|<!--|---)/.test(text);
}

// Linhas fora de blocos ``` com o número original.
function outsideFences(ls: string[]): { text: string; lineNo: number }[] {
  const out: { text: string; lineNo: number }[] = [];
  let inFence = false;
  ls.forEach((text, i) => {
    if (/^\s*```/.test(text)) {
      inFence = !inFence;
      return;
    }
    if (!inFence) out.push({ text, lineNo: i + 1 });
  });
  return out;
}

// Playbooks fora do catálogo: aviso (pode ser novo, mas o catálogo e o AGENTS.md devem saber).
export function lintCatalog(present: string[], cfg: LintConfig): LintFinding[] {
  const catalog = new Set(cfg.playbook_catalog);
  return present
    .filter((name) => !catalog.has(name))
    .map((name) =>
      finding('warning', `${cfg.playbooks_dir}/${name}.md`, null, 'playbook-uncataloged', 'fora de lint.playbook_catalog: acrescente ao catálogo ou remova.')
    );
}

export interface LintInput {
  index: LintFile;
  pointers: LintFile[];
  instructions: LintFile[]; // índice, ponteiros e arquivos de instrução dos repos-filhos
  playbooks: LintFile[]; // catálogo, na ordem de lint.playbook_catalog
  playbooksPresent: string[];
}

export function runLint(input: LintInput, cfg: LintConfig): LintFinding[] {
  return [
    ...lintIndex(input.index, cfg),
    ...lintProse(input.index),
    ...input.pointers.flatMap((f) => lintPointer(f, cfg)),
    ...input.instructions.flatMap((f) => lintState(f, cfg)),
    ...input.playbooks.flatMap((f) => [...lintPlaybook(f, cfg), ...lintProse(f)]),
    ...lintCatalog(input.playbooksPresent, cfg),
  ];
}
