// harness.config.json — a definição canônica da harness (HARNESS-SPEC-v0.2 §3). Lida e validada
// uma vez por processo do hook: config mal formada é erro claro aqui, não um gate que libera calado.
// Chaves que começam com '$' são comentário e somem antes da validação.
import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { CoreError } from '../harness/errors.ts';

// hooks/ e harness.config.json ficam na raiz do repo infinitum-core; este arquivo está em mcp/src/hook/.
export const CORE_REPO_ROOT = path.resolve(import.meta.dirname, '..', '..', '..');
export const CONFIG_PATH = path.join(CORE_REPO_ROOT, 'harness.config.json');
// Pasta de trabalho dos agentes: playbooks/, vault/ e os projetos. Relativa à raiz do repo ou absoluta.
export const INFINITUM_ROOT = path.resolve(CORE_REPO_ROOT, process.env.INFINITUM_ROOT ?? path.join('examples', 'workspace'));

export const CANONICAL_EVENTS = ['session.start', 'prompt.submit', 'tool.before', 'tool.after', 'turn.end', 'context.compact', 'session.end'] as const;
export type CanonicalEvent = (typeof CANONICAL_EVENTS)[number];

const regexSource = z.string().refine((s) => {
  try {
    new RegExp(s);
    return true;
  } catch {
    return false;
  }
}, 'regex inválida');

const NativeEvent = z
  .object({
    canonical: z.enum(CANONICAL_EVENTS),
    timeout: z.number().int().positive(),
    matcher: z.string().optional(),
    // teto de contexto injetado pelo hook, em tokens (Codex: additionalContextLimit; 0 = sem teto)
    context_limit: z.number().int().nonnegative().optional(),
  })
  .strict();

export const TRANSCRIPT_FORMATS = ['claude', 'codex'] as const;
export type TranscriptFormat = (typeof TRANSCRIPT_FORMATS)[number];

const Client = z
  .object({
    actor_name: z.string().min(1),
    settings_file: z.string().min(1),
    transcript: z.enum(TRANSCRIPT_FORMATS),
    // 'native': o cliente carrega AGENTS.md da raiz sozinho; 'inject': o session.start injeta quando o cwd é repo-filho
    constitution: z.enum(['native', 'inject']),
    // o cliente mostra a mensagem segurada junto com o aviso do prompt.submit (Claude: "Original prompt: …"):
    // o aviso não repete a mensagem
    echoes_blocked_prompt: z.boolean(),
    events: z.record(z.string(), NativeEvent),
  })
  .strict();

const PatternRule = z.object({ id: z.string().min(1), pattern: regexSource, flags: z.string().optional() }).strict();

const G5Rule = z
  .object({
    id: z.string().min(1),
    tools: regexSource,
    field: z.string().optional(),
    pattern: regexSource.optional(),
    flags: z.string().optional(),
    verdict: z.enum(['ask', 'deny']),
    reason: z.string().min(1),
  })
  .strict();

const Price = z
  .object({ input: z.number(), cache_read: z.number(), cache_write_5m: z.number(), cache_write_1h: z.number(), output: z.number() })
  .strict();

export const HarnessConfigSchema = z
  .object({
    version: z.number().int(),
    clients: z.record(z.string(), Client),
    core_tool_prefix: z.string().min(1),
    // ferramentas de patch (Codex apply_patch): arquivos e texto vêm do patch em tool_input.command (G4, G6, fatos)
    patch_tools: z.array(z.string()),
    state_dir: z.string().min(1),
    g1: z
      .object({
        core_write_tools: z.array(z.string()),
        turns_after_change: z.number().int().positive(),
        stale_turns: z.number().int().positive(),
      })
      .strict(),
    g4: z
      .object({
        write_tools: z.array(z.string()),
        shell_tools: z.array(z.string()),
        env_file_pattern: regexSource,
        env_file_allowed: z.array(regexSource),
        secret_patterns: z.array(PatternRule),
        // trecho casado por secret_patterns que também casa aqui é marcador de doc, não segredo
        placeholder: z.object({ pattern: regexSource, flags: z.string().optional() }).strict(),
        // subcomandos git que não mudam o índice: antes do commit no mesmo comando, não alargam o escopo do G4
        index_readonly_commands: z.array(z.string().min(1)),
      })
      .strict(),
    g5: z.object({ rules: z.array(G5Rule) }).strict(),
    g6: z
      .object({
        write_tools: z.array(z.string()),
        forbidden_names: z.array(PatternRule.extend({ where: z.string().min(1) }).strict()),
        root_allowed: z.array(regexSource),
        root_where: z.string().min(1),
      })
      .strict(),
    g9: z.object({ accept_tool: z.string().min(1), quote_field: z.string().min(1) }).strict(),
    // prompt.submit: conversa parada além de idle_minutes com contexto acima de min_context tokens
    // segura a primeira mensagem e sugere sessão nova; uma das continue_words (ou reenviar) segue na mesma conversa.
    resume: z
      .object({
        idle_minutes: z.number().int().positive(),
        min_context: z.number().int().positive(),
        // resposta curta ao aviso que segue aqui e devolve ao modelo a mensagem segurada (comparada sem caixa nem pontuação)
        continue_words: z.tuple([z.string().min(1)]).rest(z.string().min(1)),
        // blocos que o cliente injeta no prompt sozinho (aviso de sessão lateral do app): prompt só com eles não é do humano
        automated_tags: z.array(z.string().regex(/^[a-z][a-z0-9-]*$/)),
        // bytes finais do transcript lidos para achar a última chamada ao modelo
        tail_bytes: z.number().int().positive(),
      })
      .strict(),
    lint: z
      .object({
        index_file: z.string().min(1),
        index_max_lines: z.number().int().positive(),
        pointer_files: z.array(z.string().min(1)),
        pointer_max_lines: z.number().int().positive(),
        rule_line: regexSource,
        rule_mechanism: regexSource,
        rule_mechanism_debt: regexSource,
        child_dirs: z.array(z.string().min(1)),
        instruction_files: z.array(z.string().min(1)),
        state_patterns: z.array(PatternRule),
        playbooks_dir: z.string().min(1),
        playbook_catalog: z.array(z.string().regex(/^[a-z0-9-]+$/)),
        playbook_sections: z.array(z.string().min(1)),
        playbook_max_lines: z.number().int().positive(),
      })
      .strict(),
    // wiki lint (MEMORY-SPEC §15): onde o vault mora (relativo à raiz Infinitum) e o que o lint confere.
    // Caminho de zona não mora aqui: zones e evidence_zones são chaves do layout do vault.
    wiki: z
      .object({
        vault_dir: z.string().min(1),
        layout_file: z.string().min(1),
        zones: z.array(z.string().regex(/^[a-z][a-z0-9_]*$/)).min(1),
        relation_zones: z.array(z.string().regex(/^[a-z][a-z0-9_]*$/)),
        evidence_zones: z.array(z.string().regex(/^[a-z][a-z0-9_]*$/)),
        skip: z.array(regexSource),
        legacy_created: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
        state_patterns: z.array(regexSource),
        label_zones: z.array(z.string().regex(/^[a-z][a-z0-9_]*$/)),
        label_pattern: regexSource,
      })
      .strict(),
    pricing_usd_per_mtok: z.record(z.string(), Price),
    // read_document: caminho antigo → caminho novo (relativos à raiz git), para ponteiros históricos
    documents: z.object({ moved: z.record(z.string().min(1), z.string().min(1)) }).strict(),
  })
  .strict();

export type HarnessConfig = z.infer<typeof HarnessConfigSchema>;
export type ClientConfig = z.infer<typeof Client>;
export type LintConfig = HarnessConfig['lint'];
export type WikiConfig = HarnessConfig['wiki'];
export type Price = z.infer<typeof Price>;

function stripComments(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripComments);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).filter(([k]) => !k.startsWith('$')).map(([k, v]) => [k, stripComments(v)])
    );
  }
  return value;
}

export function parseConfig(raw: string): HarnessConfig {
  const parsed = HarnessConfigSchema.safeParse(stripComments(JSON.parse(raw)));
  if (!parsed.success) {
    throw new CoreError('POLICY_INVALID', `harness.config.json mal formado: ${parsed.error.message}`);
  }
  return parsed.data;
}

let cached: { raw: string; config: HarnessConfig } | null = null;

export function loadConfig(): { raw: string; config: HarnessConfig } {
  if (cached) return cached;
  const raw = readFileSync(CONFIG_PATH, 'utf8');
  cached = { raw, config: parseConfig(raw) };
  return cached;
}

export function clientConfig(config: HarnessConfig, client: string): ClientConfig {
  const c = config.clients[client];
  if (!c) throw new CoreError('CONFIG_MISSING', `cliente '${client}' não está em harness.config.json (clients).`);
  return c;
}

// '~/x' → home desta máquina. Caminho por máquina nunca é hardcoded (D-27).
export function expandHome(p: string): string {
  return p === '~' || p.startsWith('~/') ? path.join(os.homedir(), p.slice(2)) : p;
}
