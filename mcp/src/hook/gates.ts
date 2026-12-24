// Gates da camada ② (HARNESS-SPEC-v0.2 §6), puros: recebem o evento normalizado e a config, devolvem
// o veredito. Quem executa (git, disco, banco) é o chamador — aqui não há efeito, por isso dá para
// testar cada regra sem sessão real. A mensagem de cada veredito é escrita para o modelo corrigir:
// o que está errado, o que fazer, onde mora aquilo.
import { createHash } from 'node:crypto';
import path from 'node:path';
import type { HarnessConfig } from './config.ts';
import { COMMIT_COMMAND, isObject, pendingTaskWork, str, type Json, type JsonObject, type TranscriptSummary } from './transcript.ts';

export type GateId = 'G1' | 'G2' | 'G4' | 'G5' | 'G6' | 'G9';
export type Verdict = 'allow' | 'ask' | 'deny' | 'block';

export interface GateFired {
  gate: GateId;
  verdict: Exclude<Verdict, 'allow'>;
  rule: string;
  message: string;
  // hash do insumo que disparou (nunca o texto — §2 princípio 5)
  hash: string;
}

export interface ToolCall {
  name: string;
  input: JsonObject;
  cwd: string;
}

// Json nunca serializa para undefined (ao contrário de unknown).
export function contentHash(value: Json): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 16);
}

function re(pattern: string, flags?: string): RegExp {
  return new RegExp(pattern, flags);
}

// ─────────────────────────── G5 risco ───────────────────────────
export function g5Risk(config: HarnessConfig, call: ToolCall): GateFired | null {
  let fired: GateFired | null = null;
  for (const rule of config.g5.rules) {
    if (!re(rule.tools).test(call.name)) continue;
    if (rule.pattern) {
      const target = rule.field ? str(call.input[rule.field]) : JSON.stringify(call.input);
      if (!target || !re(rule.pattern, rule.flags).test(target)) continue;
    }
    const candidate: GateFired = {
      gate: 'G5',
      verdict: rule.verdict,
      rule: rule.id,
      hash: contentHash(call.input),
      message:
        rule.verdict === 'deny'
          ? `[infinitum G5 ${rule.id}] Negado: ${rule.reason}. Isto não é ação de agente (CLAUDE.md regras 2 e 10); se for mesmo necessário, explique ao humano e deixe que ele faça.`
          : `[infinitum G5 ${rule.id}] ${rule.reason}. Ação irreversível ou para fora: o humano confirma antes (D-31).`,
    };
    if (candidate.verdict === 'deny') return candidate; // deny vence qualquer ask
    fired ??= candidate;
  }
  return fired;
}

// ─────────────────────────── patch (Codex apply_patch) ───────────────────────────
// Formato do apply_patch: blocos '*** Add File: p' (linhas '+' = conteúdo), '*** Update File: p'
// (opcional '*** Move to: q'; linhas '+' = texto novo) e '*** Delete File: p'.
export interface PatchFile {
  path: string;
  op: 'add' | 'update' | 'delete';
  // destino de um '*** Move to:' (o arquivo nasce com esse nome)
  moveTo: string | null;
  added: string;
}

export function parsePatch(patch: string): PatchFile[] {
  const files: PatchFile[] = [];
  let cur: PatchFile | null = null;
  const lines: string[] = [];
  const close = (): void => {
    if (cur) files.push({ ...cur, added: lines.join('\n') });
    cur = null;
    lines.length = 0;
  };
  for (const line of patch.split(/\r?\n/)) {
    const header = /^\*\*\* (Add|Update|Delete) File: (.+)$/.exec(line);
    if (header?.[1] && header[2]) {
      close();
      cur = { path: header[2].trim(), op: header[1] === 'Add' ? 'add' : header[1] === 'Update' ? 'update' : 'delete', moveTo: null, added: '' };
      continue;
    }
    const move = /^\*\*\* Move to: (.+)$/.exec(line);
    if (move?.[1] && cur) {
      cur.moveTo = move[1].trim();
      continue;
    }
    if (cur && line.startsWith('+')) lines.push(line.slice(1));
  }
  close();
  return files;
}

function patchOf(call: ToolCall): PatchFile[] {
  return parsePatch(str(call.input.command) ?? str(call.input.patch) ?? str(call.input.input) ?? '');
}

// Arquivos que uma chamada escreve, qualquer que seja a ferramenta: caminho absoluto, texto gravado
// e se a ferramenta cria o arquivo (Write/NotebookEdit e Add/Move do patch) — base do G4, do G6 e dos fatos.
export interface FileWrite {
  abs: string;
  text: string;
  creates: boolean;
}

export function fileWrites(config: HarnessConfig, call: ToolCall): FileWrite[] {
  if (config.patch_tools.includes(call.name)) {
    return patchOf(call)
      .filter((f) => f.op !== 'delete')
      .map((f) => ({ abs: path.resolve(call.cwd, f.moveTo ?? f.path), text: f.added, creates: f.op === 'add' || f.moveTo !== null }));
  }
  if (!config.g4.write_tools.includes(call.name) && !config.g6.write_tools.includes(call.name)) return [];
  const target = str(call.input.file_path) ?? str(call.input.notebook_path);
  if (!target) return [];
  return [{ abs: path.resolve(call.cwd, target), text: writtenText(call.input), creates: config.g6.write_tools.includes(call.name) }];
}

// ─────────────────────────── G6 arquivo proibido ───────────────────────────
export function g6ForbiddenFile(
  config: HarnessConfig,
  call: ToolCall,
  infinitumRoot: string,
  fileExists: (p: string) => boolean
): GateFired | null {
  for (const w of fileWrites(config, call)) {
    if (!w.creates || fileExists(w.abs)) continue; // só a criação é barrada; editar o que existe não é G6
    const fired = g6Target(config, w.abs, infinitumRoot);
    if (fired) return fired;
  }
  return null;
}

function g6Target(config: HarnessConfig, abs: string, infinitumRoot: string): GateFired | null {
  const base = path.basename(abs);
  const hash = contentHash(abs);
  for (const rule of config.g6.forbidden_names) {
    if (re(rule.pattern, rule.flags).test(base)) {
      return {
        gate: 'G6',
        verdict: 'deny',
        rule: rule.id,
        hash,
        message: `[infinitum G6 ${rule.id}] Não crie ${base}: ${rule.where}. Playbook: infinitum://playbook/checkpoint.`,
      };
    }
  }
  const sameDir = path.relative(path.resolve(infinitumRoot), path.dirname(abs)) === '';
  if (sameDir && !config.g6.root_allowed.some((p) => re(p).test(base))) {
    return {
      gate: 'G6',
      verdict: 'deny',
      rule: 'root-file',
      hash,
      message: `[infinitum G6 root-file] Não crie ${base} na raiz Infinitum: ${config.g6.root_where}.`,
    };
  }
  return null;
}

// ─────────────────────────── G9 decisão só humana ───────────────────────────
// O agente só registra decisão que o humano deu na conversa (R-09): a frase citada em human_quote tem de
// estar numa mensagem do usuário no transcript. Sem transcript legível, nega (decisão não passa no escuro).
function normalizeQuote(text: string): string {
  return text
    .normalize('NFC')
    .toLowerCase()
    .replace(/["'`“”‘’]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function g9HumanQuote(config: HarnessConfig, call: ToolCall, userTexts: () => string[] | null): GateFired | null {
  if (call.name !== config.core_tool_prefix + config.g9.accept_tool) return null;
  const quote = str(call.input[config.g9.quote_field]);
  if (!quote) return null; // sem frase, o servidor recusa o agente (G9 no MCP)
  const wanted = normalizeQuote(quote);
  const texts = userTexts();
  if (wanted && texts?.some((t) => normalizeQuote(t).includes(wanted))) return null;
  return {
    gate: 'G9',
    verdict: 'deny',
    rule: texts === null ? 'no-transcript' : 'quote-not-found',
    hash: contentHash(call.input),
    message:
      texts === null
        ? '[infinitum G9 no-transcript] Não consegui ler o transcript para conferir a frase do humano. Peça que ele confirme de novo ou aceite ele mesmo.'
        : `[infinitum G9 quote-not-found] A frase em ${config.g9.quote_field} não está em nenhuma mensagem do humano nesta conversa. Copie literalmente o trecho em que ele decide; se ele não decidiu, pergunte antes (R-09).`,
  };
}

// ─────────────────────────── G4 segredo ───────────────────────────
// O texto que uma ferramenta de escrita vai gravar (Write: content; Edit: new_string; MultiEdit: edits[]).
export function writtenText(input: JsonObject): string {
  const parts: string[] = [];
  for (const key of ['content', 'new_string', 'new_source']) {
    const v = str(input[key]);
    if (v) parts.push(v);
  }
  if (Array.isArray(input.edits)) {
    for (const e of input.edits) if (isObject(e)) parts.push(str(e.new_string) ?? '');
  }
  return parts.join('\n');
}

// Casamento que também casa com g4.placeholder (ex.: frm_live_REPLACE_WITH_SECRET) é marcador de doc, não segredo.
export function findSecret(config: HarnessConfig, text: string): string | null {
  const placeholder = re(config.g4.placeholder.pattern, config.g4.placeholder.flags?.replace('g', ''));
  for (const p of config.g4.secret_patterns) {
    const flags = p.flags?.includes('g') ? p.flags : `${p.flags ?? ''}g`;
    for (const m of text.matchAll(re(p.pattern, flags))) if (!placeholder.test(m[0])) return p.id;
  }
  return null;
}

export function isEnvFile(config: HarnessConfig, base: string): boolean {
  return re(config.g4.env_file_pattern).test(base) && !config.g4.env_file_allowed.some((p) => re(p).test(base));
}

export function isCommit(config: HarnessConfig, call: ToolCall): boolean {
  const command = str(call.input.command);
  return config.g4.shell_tools.includes(call.name) && command !== null && COMMIT_COMMAND.test(command);
}

// O que o commit leva, do mais estreito ao mais largo:
// staged  = só o índice (`git commit`, `-m`, `--amend`…)
// tracked = índice + worktree rastreado (`-a`, `-i`, `-o`, `-p`, pathspec)
// all     = tracked + untracked não ignorados (outro git muda o índice antes, ex. `git add -A && git commit`,
//           ou os argumentos não se deixam ler) — na dúvida o G4 escaneia mais, nunca menos (§6)
export type CommitScope = 'staged' | 'tracked' | 'all';

// O que o G4 precisa saber do git, perguntado pelo chamador (hook.ts).
export interface GitProbe {
  // o arquivo é ignorado pelo git (ou está fora de repo)? — pode receber segredo
  isIgnored(absPath: string): boolean;
  // o que um commit a partir deste diretório levaria, no escopo dado
  pendingChanges(cwd: string, scope: CommitScope): { diff: string; files: string[] };
}

// Opções do git commit que tomam o próximo argumento (ou o resto do grupo curto) como valor.
const COMMIT_VALUE_SHORT = new Set(['m', 'F', 'C', 'c', 't']);
const COMMIT_OPTIONAL_SHORT = new Set(['u', 'S']); // valor só colado: -uno, -S<key>
const COMMIT_TRACKED_SHORT = new Set(['a', 'i', 'o', 'p']);
const COMMIT_VALUE_LONG = new Set(['--message', '--file', '--reuse-message', '--reedit-message', '--author', '--date', '--template', '--cleanup', '--fixup', '--squash', '--trailer']);
const COMMIT_TRACKED_LONG = new Set(['--all', '--include', '--only', '--patch', '--interactive', '--pathspec-from-file']);

// Palavras do segmento de shell a partir de `text`, com aspas de bash/PowerShell; null = aspas sem fechar.
// Para no primeiro separador fora de aspas (&& || ; | quebra de linha) e pula redirecionamentos.
export function shellWords(text: string): string[] | null {
  const words: string[] = [];
  let cur = '';
  let inWord = false;
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charAt(i);
    if (quote) {
      if (ch === quote) quote = null;
      else if (ch === '\\' && quote === '"' && i + 1 < text.length) cur += text.charAt(++i);
      else cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      inWord = true;
    } else if (ch === '\\' && i + 1 < text.length) {
      cur += text.charAt(++i);
      inWord = true;
    } else if (ch === '\n' || ch === ';' || ch === '|' || ch === '&') {
      break;
    } else if (ch === ' ' || ch === '\t' || ch === '\r') {
      if (inWord) words.push(cur);
      cur = '';
      inWord = false;
    } else {
      cur += ch;
      inWord = true;
    }
  }
  if (quote) return null;
  if (inWord) words.push(cur);
  const out: string[] = [];
  for (let i = 0; i < words.length; i++) {
    const w = words[i] ?? '';
    const redirect = /^\d*(<<?-?|>>?)(&\d+)?(.*)$/.exec(w);
    if (redirect) {
      if (!redirect[2] && !redirect[3]) i++; // `> arquivo`: o alvo é a palavra seguinte
      continue;
    }
    out.push(w);
  }
  return out;
}

// Escopo do commit pelo comando (ver CommitScope). Comando sem git commit devolve 'all' (não é chamado).
export function commitScope(config: HarnessConfig, command: string): CommitScope {
  const m = COMMIT_COMMAND.exec(command);
  if (!m) return 'all';
  const before = command.slice(0, m.index);
  for (const g of before.matchAll(/\bgit\s+(?:-[Cc]\s+(?:"[^"]*"|'[^']*'|\S+)\s+)*([A-Za-z][\w-]*)/g)) {
    if (!config.g4.index_readonly_commands.includes(g[1] ?? '')) return 'all';
  }
  const words = shellWords(command.slice(m.index + m[0].length));
  if (words === null) return 'all';
  let tracked = false;
  for (let i = 0; i < words.length; i++) {
    const w = words[i] ?? '';
    if (w === '--') {
      if (i + 1 < words.length) tracked = true;
      break;
    }
    if (w.startsWith('--')) {
      const name = w.split('=')[0] ?? w;
      if (COMMIT_TRACKED_LONG.has(name)) tracked = true;
      else if (COMMIT_VALUE_LONG.has(name) && !w.includes('=')) i++;
      continue;
    }
    if (w.startsWith('-') && w.length > 1) {
      for (let j = 1; j < w.length; j++) {
        const c = w.charAt(j);
        if (COMMIT_TRACKED_SHORT.has(c)) tracked = true;
        else if (COMMIT_VALUE_SHORT.has(c)) {
          if (j === w.length - 1) i++;
          break;
        } else if (COMMIT_OPTIONAL_SHORT.has(c)) break;
      }
      continue;
    }
    tracked = true; // pathspec: o commit leva o worktree desses caminhos
  }
  return tracked ? 'tracked' : 'staged';
}

function g4(rule: string, hash: string, message: string): GateFired {
  return { gate: 'G4', verdict: 'deny', rule, hash, message: `[infinitum G4 ${rule}] ${message}` };
}

// Falha do G4 = nega (§6): qualquer exceção do probe vira deny com o motivo.
export function g4Secret(config: HarnessConfig, call: ToolCall, git: GitProbe): GateFired | null {
  try {
    if (config.g4.write_tools.includes(call.name) || config.patch_tools.includes(call.name)) {
      for (const { abs, text } of fileWrites(config, call)) {
        const secret = findSecret(config, text);
        const envFile = isEnvFile(config, path.basename(abs));
        if (!secret && !envFile) continue;
        if (git.isIgnored(abs)) continue;
        const hash = contentHash(abs);
        return envFile
          ? g4('env-not-ignored', hash, `${path.basename(abs)} não está no .gitignore deste repo: acrescente ao .gitignore antes de gravar segredo nele.`)
          : g4(secret ?? 'secret', hash, `O texto parece conter um segredo (${secret ?? '?'}). Segredo vai em .env (gitignored) e o código lê do ambiente (D-27); em doc use um marcador como <senha>.`);
      }
      return null;
    }
    if (isCommit(config, call)) {
      const { diff, files } = git.pendingChanges(commitDir(call), commitScope(config, str(call.input.command) ?? ''));
      const env = files.find((f) => isEnvFile(config, path.basename(f)));
      if (env) return g4('env-in-commit', contentHash(env), `${env} entraria no commit: acrescente ao .gitignore e tire do índice (git rm --cached).`);
      const added = diff
        .split('\n')
        .filter((l) => l.startsWith('+') && !l.startsWith('+++'))
        .join('\n');
      const secret = findSecret(config, added);
      if (secret) return g4(secret, contentHash(added), `O commit levaria um segredo (${secret}). Tire do arquivo, mova para .env (gitignored) e rode o commit de novo.`);
    }
    return null;
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e);
    return g4('probe-failed', contentHash(call.input), `Não consegui verificar segredos (${why}); por segurança o G4 nega. Confira o repo e tente de novo.`);
  }
}

// No Windows o shell do agente é o Git Bash: `cd /c/Users/x` é C:/Users/x, não C:\c\Users\x.
export function nativePath(p: string, platform: NodeJS.Platform = process.platform): string {
  const m = platform === 'win32' ? /^\/([a-zA-Z])(\/.*)?$/.exec(p) : null;
  return m?.[1] ? `${m[1].toUpperCase()}:${m[2] ?? '/'}` : p;
}

// Diretório do commit: `git -C <dir>` ou `cd <dir> &&` no início do comando; senão o cwd.
export function commitDir(call: ToolCall): string {
  const command = str(call.input.command) ?? '';
  const unquote = (s: string): string => nativePath(s.replace(/^["']|["']$/g, ''));
  const dashC = /\bgit\s+-C\s+("[^"]+"|'[^']+'|\S+)\s+commit\b/.exec(command);
  if (dashC?.[1]) return path.resolve(call.cwd, unquote(dashC[1]));
  const cd = /^\s*cd\s+("[^"]+"|'[^']+'|[^\s;&|]+)/.exec(command);
  if (cd?.[1]) return path.resolve(call.cwd, unquote(cd[1]));
  return call.cwd;
}

// ─────────────────────────── G1 checkpoint e G2 orçamento ───────────────────────────
export interface TurnEndInput {
  t: TranscriptSummary;
  conversationId: string;
  projectSlug: string | null;
  contextSoftLimit: number | null;
  g2AlreadyFired: boolean;
}

export function g1Checkpoint(config: HarnessConfig, input: TurnEndInput): GateFired | null {
  const { t, conversationId, projectSlug } = input;
  const infinitumSession = t.coreToolsUsed.length > 0 || projectSlug !== null;
  if (!infinitumSession) return null;
  const changed = t.significantSinceCheckpoint.length > 0;
  const anyChange = changed || t.filesSinceCheckpoint > 0;
  const firstCheckpointDue = t.checkpoints === 0 && changed;
  const changedAndDrifting = t.checkpoints > 0 && changed && t.turnsSinceCheckpoint >= config.g1.turns_after_change;
  const stale = anyChange && t.turnsSinceCheckpoint >= config.g1.stale_turns;
  if (!firstCheckpointDue && !changedAndDrifting && !stale) return null;

  const unclosed = pendingTaskWork(t);
  const why = firstCheckpointDue
    ? `o estado mudou (${t.significantSinceCheckpoint.join(', ')}) e esta conversa ainda não tem checkpoint`
    : `o estado mudou desde o último checkpoint (${[...t.significantSinceCheckpoint, t.filesSinceCheckpoint ? `${t.filesSinceCheckpoint} arquivo(s)` : ''].filter(Boolean).join(', ')}) há ${t.turnsSinceCheckpoint} turnos`;
  const foreign = t.foreignCheckpoints > 0 ? ' Checkpoint sem este conversation_id grava em outra linha e não conta.' : '';
  const claims = unclosed.length ? ` Task(s) com trabalho sem atualização: ${unclosed.map((e) => `${e.taskId} (${e.evidence})`).join(', ')} — atualize next_action/status (task_updates no checkpoint).` : '';
  return {
    gate: 'G1',
    verdict: 'block',
    rule: firstCheckpointDue ? 'first' : changedAndDrifting ? 'changed' : 'stale',
    hash: contentHash([conversationId, t.userTurns]),
    message:
      `[infinitum G1] Antes de encerrar: ${why}. Chame checkpoint(conversation_id='${conversationId}', project_slug='${projectSlug ?? t.getContextSlugs[0] ?? '<slug>'}', outcome, open_questions, next_steps) — ` +
      `o que foi feito mora nas tasks (update_task com outcome), não aqui.${foreign}${claims} Playbook: infinitum://playbook/checkpoint.`,
  };
}

// G1 tasks: vínculo e resultado confirmados, sem atualização posterior. Deduplica por evidência;
// novo trabalho após progresso registrado pode cobrar novamente. Leitura não estabelece vínculo.
export function g1TaskUpdates(input: TurnEndInput, warned: readonly string[]): GateFired | null {
  const { t, conversationId, projectSlug } = input;
  const fresh = pendingTaskWork(t).filter((e) => !warned.includes(`${e.taskId}:${e.sequence}`));
  if (fresh.length === 0) return null;
  return {
    gate: 'G1',
    verdict: 'block',
    rule: 'tasks',
    hash: contentHash([conversationId, ...fresh.map((e) => [e.taskId, e.sequence])]),
    message:
      `[infinitum G1 tasks] Trabalho confirmado sem atualização posterior: ${fresh.map((e) => `${e.taskId} (${e.evidence})`).join(', ')}. ` +
      `Atualize o progresso (next_action, status, outcome com evidência ao concluir): checkpoint(conversation_id='${conversationId}', ` +
      `project_slug='${projectSlug ?? t.getContextSlugs[0] ?? '<slug>'}', outcome, task_updates=[{task_id, next_action, …}]) ou update_task. ` +
      `Playbook: infinitum://playbook/task.`,
  };
}

export function g2ContextBudget(input: TurnEndInput): GateFired | null {
  const { t, contextSoftLimit, g2AlreadyFired, conversationId } = input;
  if (contextSoftLimit === null || g2AlreadyFired || t.lastContext <= contextSoftLimit) return null;
  return {
    gate: 'G2',
    verdict: 'block',
    rule: 'context-soft-limit',
    hash: contentHash([conversationId, 'G2']),
    message:
      `[infinitum G2] O contexto está em ~${Math.round(t.lastContext / 1000)}k tokens, acima do teto de ${Math.round(contextSoftLimit / 1000)}k (policy CONTEXT_SOFT_LIMIT): a qualidade cai daqui em diante. ` +
      `Grave checkpoint(conversation_id='${conversationId}', …) agora e sugira ao humano continuar numa sessão nova — o brief dela vem do Core. Este aviso não se repete nesta conversa.`,
  };
}
