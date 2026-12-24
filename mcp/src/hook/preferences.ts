// Preferências do humano no início de toda sessão (R-25): o caderno como-eu-gosto.md diz
// "lido em toda sessão", mas nada o carregava. O hook injeta só id + regra de cada item (o porquê fica no
// arquivo) e aponta os cadernos por tipo de trabalho, com o assunto de cada um. Caminhos vêm do layout do
// vault: system.preferences e system.feedback. Fica fora do get_context: não pesa no
// teto do brief (§14 c).
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { parseLayout } from '../harness/vault-layout.ts';
import { estimateTokens } from '../harness/tokens.ts';

// Teto do bloco injetado. Passou: entram os itens em ordem até caber, e o resto fica apontado no arquivo.
// 2400 (era 1200, aprovado pelo humano em 2026-10-16): com 1200 o caderno real já perdia itens; o teste
// do vault real falha se algum item vigente ficar de fora.
export const PREFERENCES_MAX_TOKENS = 2400;

const ITEM = /^- \[([a-z0-9-]+)\]/u;
const RULE = /^\s+regra:\s*(.*)$/u;
// outro campo do item (porquê:, origem: …) encerra a regra; linha recuada sem campo é continuação dela
const FIELD = /^\s+[\p{L}-]+:\s/u;

// Linhas dos itens vigentes: antes da linha do tempo (`---`) e fora do bloco de código com o exemplo do formato.
function itemLines(md: string): string[] {
  const body = md.split(/^---$/mu)[0] ?? md;
  const out: string[] = [];
  let fence = false;
  for (const line of body.split(/\r?\n/u)) {
    if (line.startsWith('```')) {
      fence = !fence;
      continue;
    }
    if (!fence) out.push(line);
  }
  return out;
}

// `- [pref-001] …` seguido de `  regra: …` (e as linhas que a continuam) → "[pref-001] …".
export function preferenceRules(md: string): string[] {
  const rules: string[] = [];
  let id: string | null = null;
  let rule: string[] | null = null;
  const close = (): void => {
    if (id && rule) rules.push(`[${id}] ${rule.join(' ').trim()}`);
    id = null;
    rule = null;
  };
  for (const line of itemLines(md)) {
    const item = ITEM.exec(line);
    if (item) {
      close();
      id = item[1] ?? null;
      continue;
    }
    const start = RULE.exec(line);
    if (start && id && !rule) {
      rule = [start[1] ?? ''];
      continue;
    }
    if (rule && line.trim() && /^\s/u.test(line) && !FIELD.test(line)) {
      rule.push(line.trim());
      continue;
    }
    if (rule) close();
  }
  close();
  return rules;
}

export interface Notebook {
  name: string; // <tipo>: o nome do arquivo sem .md
  title: string; // o assunto, do título `# Feedback — …`
  items: number;
}

export function parseNotebook(name: string, md: string): Notebook {
  const heading = /^#\s+(.+)$/mu.exec(md)?.[1]?.trim() ?? name;
  return { name, title: heading.replace(/^Feedback\s*[—–-]\s*/u, ''), items: itemLines(md).filter((l) => ITEM.test(l)).length };
}

export function preferencesText(rules: string[], notebooks: Notebook[], files: { preferences: string; feedback: string }, maxTokens = PREFERENCES_MAX_TOKENS): string {
  const head = `Preferências do humano (${files.preferences}, R-25), injetadas pelo infinitum-hook: valem para toda resposta e todo texto que ele lê.`;
  const books = notebooks.filter((b) => b.items > 0).sort((a, b) => a.name.localeCompare(b.name));
  const tail = books.length
    ? [
        `Antes de uma task de um destes tipos de trabalho, leia o caderno dele em ${files.feedback}/<tipo>.md (correções já feitas; o nome não basta, escolha pelo assunto):`,
        ...books.map((b) => `- ${b.name}: ${b.title} (${b.items})`),
      ].join('\n')
    : '';
  const render = (lines: string[]): string => [head, ...lines, tail].filter(Boolean).join('\n');
  const lines = rules.map((r) => `- ${r}`);
  let kept = lines.length;
  const fits = (n: number): boolean => {
    const extra = n < lines.length ? [`- (+${lines.length - n} item(ns) no arquivo; leia antes de responder)`] : [];
    return estimateTokens(render([...lines.slice(0, n), ...extra])) <= maxTokens;
  };
  while (kept > 0 && !fits(kept)) kept--;
  const extra = kept < lines.length ? [`- (+${lines.length - kept} item(ns) no arquivo; leia antes de responder)`] : [];
  return render([...lines.slice(0, kept), ...extra]);
}

// Lê do disco. Falha não trava a sessão: quem chama (hook.ts) devolve um ponteiro para o arquivo.
// `vaultName` é o vault_dir da config (relativo à raiz Infinitum), usado só no texto dos caminhos.
export function preferencesBlock(vaultDir: string, layoutFile: string, vaultName: string): string {
  const layout = parseLayout(readFileSync(path.join(vaultDir, layoutFile), 'utf8'));
  const preferences = layout.system('preferences');
  const feedback = layout.system('feedback');
  const feedbackDir = path.join(vaultDir, feedback);
  const notebooks = existsSync(feedbackDir)
    ? readdirSync(feedbackDir)
        .filter((f) => f.endsWith('.md'))
        .map((f) => parseNotebook(f.slice(0, -3), readFileSync(path.join(feedbackDir, f), 'utf8')))
    : [];
  const rules = preferenceRules(readFileSync(path.join(vaultDir, preferences), 'utf8'));
  return preferencesText(rules, notebooks, { preferences: `${vaultName}/${preferences}`, feedback: `${vaultName}/${feedback}` });
}
