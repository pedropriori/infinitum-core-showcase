// wiki lint (MEMORY-SPEC §4.0, §4.5, §5.4, §15): cada página da wiki contra o schema do tipo dela.
// Funções puras sobre o conteúdo; quem lê o disco é scripts/wiki-lint.ts. Os tipos vêm de
// <layout.system.schema>/types/*.yaml e o caminho das zonas do layout do vault, nunca daqui (D-27).
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';
import type { LintFinding, LintLevel } from './lint.ts';
import type { VaultLayout } from './vault-layout.ts';

const PROP_KINDS = ['ulid', 'type', 'date', 'text', 'url', 'url-list', 'enum', 'enum-list', 'list', 'tags', 'number'] as const;
type PropKind = (typeof PROP_KINDS)[number];

const PropDef = z
  .object({ kind: z.enum(PROP_KINDS), required: z.boolean().default(false), values: z.array(z.string().min(1)).optional() })
  .strict()
  .refine((p) => (p.kind === 'enum' || p.kind === 'enum-list') === (p.values !== undefined), {
    error: "'values' é obrigatório em enum/enum-list e proibido nos outros kinds",
  });
const RelDef = z
  .object({
    target: z.union([z.string().min(1), z.array(z.string().min(1)).min(1)]),
    cardinality: z.enum(['0..1', '1', '0..n', '1..n']),
    inverse: z.string().min(1),
  })
  .strict();
const CommonFile = z.object({ properties: z.record(z.string(), PropDef), relations: z.record(z.string(), RelDef) }).strict();
const TypeFile = z
  .object({
    type: z.string().regex(/^[a-z0-9-]+$/),
    folder: z.string().min(1),
    status: z.array(z.string().min(1)).optional(),
    properties: z.record(z.string(), PropDef).default({}),
    relations: z.record(z.string(), RelDef).default({}),
    evidence_any_of: z.array(z.string().min(1)).min(1).optional(),
    body: z.array(z.string().min(1)).default([]), // seções sugeridas; o lint não exige
  })
  .strict();

type Prop = z.infer<typeof PropDef>;
type Rel = z.infer<typeof RelDef>;

export interface TypeSchema {
  type: string;
  folder: string;
  status: string[] | null;
  properties: Record<string, Prop>;
  relations: Record<string, Rel>;
  evidence_any_of?: string[];
  body: string[];
}

export interface WikiLintConfig {
  zones: string[]; // chaves de zona do layout com objetos (wiki, reports)
  relation_zones: string[]; // chaves de zona cujas páginas valem como alvo de relação (contexts), sem lint próprio
  skip: string[]; // regex sobre o caminho relativo ao vault: cadernos de feedback e de preferência
  legacy_created: string; // data de preenchimento em massa do v4
  state_patterns: string[]; // regex (sem flags; TODO só em maiúscula, porque "todo" é português) de estado escrito na wiki (R-04)
  label_zones: string[]; // chaves de zona onde rótulo de pesquisa em nota vira aviso (pref-013); reports/ e evidência ficam de fora
  label_pattern: string; // regex (sem flags) dos rótulos [FATO], [INFERÊNCIA]… que nota, conteúdo e ensino não levam
}

export interface WikiFile {
  path: string; // relativo ao vault, com '/'
  content: string;
}

const ULID = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const TAG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const WIKILINK = /^\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|[^\]]*)?\]\]$/;

function finding(level: LintLevel, file: string, line: number | null, check: string, message: string): LintFinding {
  return { level, file, line, check, message };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isHttpUrl(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  try {
    const url = new URL(value);
    return (url.protocol === 'http:' || url.protocol === 'https:') && url.hostname.length > 0;
  } catch {
    return false;
  }
}

// Schemas: _common.yaml + um arquivo por tipo. Schema inválido é erro de configuração, não achado.
export function parseSchemas(files: WikiFile[]): { common: z.infer<typeof CommonFile>; types: Map<string, TypeSchema> } {
  const commonFile = files.find((f) => f.path.endsWith('_common.yaml'));
  if (!commonFile) throw new Error('schema: falta _common.yaml');
  const common = CommonFile.parse(parseYaml(commonFile.content));
  const types = new Map<string, TypeSchema>();
  for (const file of files) {
    if (file === commonFile) continue;
    const parsed = TypeFile.safeParse(parseYaml(file.content));
    if (!parsed.success) throw new Error(`schema ${file.path}: ${parsed.error.message}`);
    const t = parsed.data;
    if (types.has(t.type)) throw new Error(`schema ${file.path}: tipo '${t.type}' repetido`);
    types.set(t.type, { ...t, status: t.status ?? null });
  }
  return { common, types };
}

interface Page {
  file: WikiFile;
  basename: string;
  front: Record<string, unknown> | null;
  bodyStartLine: number;
  body: string[];
}

function splitFrontmatter(file: WikiFile): Page {
  const lines = file.content.replace(/\r\n/g, '\n').split('\n');
  const basename = file.path.split('/').at(-1)?.replace(/\.md$/, '') ?? file.path;
  if (lines[0] !== '---') return { file, basename, front: null, bodyStartLine: 1, body: lines };
  const end = lines.indexOf('---', 1);
  if (end === -1) return { file, basename, front: null, bodyStartLine: 1, body: lines };
  let front: unknown;
  try {
    front = parseYaml(lines.slice(1, end).join('\n'));
  } catch {
    front = null;
  }
  return { file, basename, front: isRecord(front) ? front : null, bodyStartLine: end + 2, body: lines.slice(end + 1) };
}

// Raw source layers are not schema v5 wiki objects, but Obsidian still parses their YAML.
// Catch invalid frontmatter here so a successful wiki-lint means these layers open cleanly.
export function lintRawFrontmatter(files: WikiFile[]): LintFinding[] {
  const out: LintFinding[] = [];
  for (const file of files) {
    const front = splitFrontmatter(file).front;
    if (!front) {
      out.push(finding('error', file.path, 1, 'raw-frontmatter-invalid', 'camada raw sem frontmatter YAML válido'));
      continue;
    }
    if (front.layer !== 'fonte' && front.layer !== 'contexto') {
      out.push(finding('error', file.path, 1, 'raw-layer-invalid', "'layer' deve ser fonte ou contexto"));
    }
    if (typeof front.source_title !== 'string' || front.source_title.length === 0) {
      out.push(finding('error', file.path, 1, 'raw-title-invalid', "'source_title' deve ser texto"));
    }
  }
  return out;
}

function checkValue(name: string, def: Prop, value: unknown, types: Map<string, TypeSchema>): string | null {
  const kind: PropKind = def.kind;
  switch (kind) {
    case 'ulid':
      return typeof value === 'string' && ULID.test(value) ? null : `'${name}' deve ser um ULID (26 caracteres Crockford)`;
    case 'type':
      return typeof value === 'string' && types.has(value) ? null : `'${name}' = '${String(value)}' não tem schema em types/`;
    case 'date':
      return typeof value === 'string' && DATE.test(value) ? null : `'${name}' deve ser AAAA-MM-DD`;
    case 'text':
      return typeof value === 'string' ? null : `'${name}' deve ser texto`;
    case 'number':
      return typeof value === 'number' ? null : `'${name}' deve ser número`;
    case 'url':
      return typeof value === 'string' && /^https?:\/\//.test(value) ? null : `'${name}' deve ser URL http(s)`;
    case 'url-list':
      return Array.isArray(value) && value.length > 0 && value.every(isHttpUrl)
        ? null
        : `'${name}' deve ser lista não vazia de URLs http(s)`;
    case 'enum':
      return typeof value === 'string' && (def.values ?? []).includes(value) ? null : `'${name}' = '${String(value)}' fora de [${(def.values ?? []).join(', ')}]`;
    case 'enum-list':
      return Array.isArray(value) && value.length > 0 && value.every((v) => typeof v === 'string' && (def.values ?? []).includes(v))
        ? null
        : `'${name}' deve ser lista com valores de [${(def.values ?? []).join(', ')}]`;
    case 'list':
      return Array.isArray(value) ? null : `'${name}' deve ser lista`;
    case 'tags':
      return Array.isArray(value) && value.every((v) => typeof v === 'string' && TAG.test(v))
        ? null
        : `'${name}' deve ser lista de tags minúsculas, sem acento, com hífen`;
  }
}

function linkTargets(value: unknown): { names: string[]; bad: boolean } {
  const items = Array.isArray(value) ? value : [value];
  const names: string[] = [];
  let bad = false;
  for (const item of items) {
    const m = typeof item === 'string' ? WIKILINK.exec(item.trim()) : null;
    const name = m?.[1];
    if (name) names.push(name.trim().split('/').at(-1) ?? name.trim());
    else bad = true;
  }
  return { names, bad };
}

function relationTargets(rel: Rel): string[] {
  return Array.isArray(rel.target) ? rel.target : [rel.target];
}

// Arquivos de uma zona que são objetos: fora índice/log/Bases (layout.system), evidência da pasta do item
// (layout.rules.evidence_files) e os nomes de cfg.skip.
export function isWikiObject(file: string, cfg: Pick<WikiLintConfig, 'skip'>, layout: VaultLayout): boolean {
  return file.endsWith('.md') && !layout.isSystemPath(file) && !layout.isEvidence(file) && !cfg.skip.some((s) => new RegExp(s).test(file));
}

function dirOf(file: string): string {
  return file.slice(0, Math.max(0, file.lastIndexOf('/')));
}

// Página principal de uma pasta de item: <pasta>/<Título>/<Título>.md (AGENTS.md do vault, "item com anexos é uma pasta").
function isItemMainPage(file: string, basename: string): boolean {
  return dirOf(file).split('/').at(-1) === basename;
}

function calendarDay(value: unknown): number | null {
  if (typeof value !== 'string' || !DATE.test(value)) return null;
  const time = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value ? time / 86_400_000 : null;
}

// Invariantes entre zonas: recebem só inventário vivo, nunca Archive nem bytes lidos em memória.
// inbox_since é data de entrada, distinta de created/updated e dos timestamps da sincronização.
export function lintVaultZones(
  files: WikiFile[],
  bytePaths: readonly string[],
  cfg: Pick<WikiLintConfig, 'skip'>,
  layout: VaultLayout,
  asOf: string
): LintFinding[] {
  const today = calendarDay(asOf);
  const maxAge = layout.data.rules.inbox_max_age_days;
  if (today === null) throw new Error('[CONFIG_INVALID] data de referência do lint deve ser AAAA-MM-DD válida');
  if (maxAge === undefined) throw new Error('[CONFIG_MISSING] layout.rules.inbox_max_age_days ausente; configure o prazo de triagem');
  const live = [...new Map(files.map((f) => [f.path, f])).values()]
    .filter((f) => layout.zoneOf(f.path) !== 'archive' && isWikiObject(f.path, cfg, layout)).map(splitFrontmatter);
  const names = new Map<string, string>();
  const out: LintFinding[] = [];
  for (const page of live) {
    const name = page.basename.normalize('NFC').toLocaleLowerCase('pt-BR');
    const previous = names.get(name);
    if (previous) out.push(finding('error', page.file.path, null, 'name-duplicate', `nome repetido com ${previous}; renomeie pela lista aprovada`));
    else names.set(name, page.file.path);
    if (layout.zoneOf(page.file.path) !== 'inbox') continue;
    const entered = calendarDay(page.front?.inbox_since);
    if (entered === null || entered > today) {
      out.push(finding('warning', page.file.path, null, 'inbox-date-missing', 'inbox_since deve registrar uma data válida de entrada, não futura; não inferir de created/mtime'));
    } else if (today - entered > maxAge) {
      out.push(finding('warning', page.file.path, null, 'inbox-stale', `há ${today - entered} dias no Inbox (prazo ${maxAge}); triar sem mover automaticamente`));
    }
  }
  for (const file of new Set(bytePaths)) {
    if (layout.zoneOf(file) === 'archive' || !layout.isIgnoredByte(file)) continue;
    const owner = live.find((p) => dirOf(p.file.path) === dirOf(file) && isItemMainPage(p.file.path, p.basename));
    const refs = owner?.front?.files;
    const remote = Array.isArray(refs) && refs.some((r: unknown) => typeof r === 'string' && r === r.trim() && /^(?:drive|r2):\S/.test(r));
    if (!remote) out.push(finding('error', file, null, 'byte-without-pointer', 'byte sem página principal da pasta com files: [drive:<id> ou r2:<chave>]; preserve o arquivo e registre a cópia remota'));
  }
  return out;
}

export function lintWiki(
  schemaFiles: WikiFile[],
  pageFiles: WikiFile[],
  cfg: WikiLintConfig,
  layout: VaultLayout,
  allowedTags?: ReadonlySet<string>,
  targetFiles: WikiFile[] = [], // páginas de cfg.relation_zones (Contexts/<slug>): alvo de relação, sem lint próprio
  otherPaths: readonly string[] = [] // arquivos não-.md das zonas (original.pdf…), só o caminho: contam como evidência do item
): LintFinding[] {
  const { common, types } = parseSchemas(schemaFiles);
  for (const t of types.values()) layout.resolveFolder(t.folder); // pasta de schema com zona desconhecida é erro de configuração
  const statePatterns = cfg.state_patterns.map((s) => new RegExp(s));
  const labelPattern = new RegExp(cfg.label_pattern);
  const labelZones = cfg.label_zones.filter((z) => layout.has(z));
  const zoneDirs = [...new Set([...cfg.zones, ...cfg.relation_zones])].filter((z) => layout.has(z)).map((z) => layout.zone(z));
  const pages = pageFiles.filter((f) => isWikiObject(f.path, cfg, layout)).map(splitFrontmatter);
  const targets = targetFiles.filter((f) => isWikiObject(f.path, cfg, layout)).map(splitFrontmatter);
  const out: LintFinding[] = [];

  // Nome do arquivo → tipo (o Obsidian liga pelo nome do arquivo). Nome repetido é ambíguo.
  const byName = new Map<string, string | null>();
  for (const p of [...pages, ...targets]) {
    const t = p.front?.type;
    byName.set(p.basename, byName.has(p.basename) ? null : typeof t === 'string' ? t : null);
  }
  const ids = new Map<string, string>();
  // Pastas com arquivo de evidência direto nelas (layout.rules.evidence_files); subpasta não conta.
  const evidenceDirs = new Set([...pageFiles.map((f) => f.path), ...otherPaths].filter((f) => layout.isEvidence(f)).map(dirOf));

  for (const p of pages) {
    const file = p.file.path;
    if (!p.front) {
      out.push(finding('error', file, 1, 'frontmatter-missing', 'página sem frontmatter YAML válido'));
      continue;
    }
    const typeName = p.front.type;
    const schema = typeof typeName === 'string' ? types.get(typeName) : undefined;
    const props: Record<string, Prop> = { ...common.properties, ...(schema?.properties ?? {}) };
    const rels: Record<string, Rel> = { ...common.relations, ...(schema?.relations ?? {}) };

    for (const [name, def] of Object.entries(props)) {
      const value = p.front[name];
      if (value === undefined || value === null || value === '') {
        if (def.required) out.push(finding('error', file, null, 'property-missing', `falta '${name}'`));
        continue;
      }
      const problem = checkValue(name, def, value, types);
      if (problem) out.push(finding('error', file, null, 'property-invalid', problem));
      if (name === 'tags' && allowedTags && Array.isArray(value)) {
        for (const tag of value) {
          if (typeof tag === 'string' && TAG.test(tag) && !allowedTags.has(tag)) {
            out.push(finding('error', file, null, 'tag-unknown', `tag '${tag}' não está no vocabulário (tags.yaml)`));
          }
        }
      }
    }
    if (!schema) continue;

    const misplaced = layout.folderProblem(file, schema.folder);
    if (misplaced) out.push(finding('error', file, null, 'wrong-folder', `tipo '${schema.type}' ${misplaced}`));
    const id = p.front.id;
    if (typeof id === 'string') {
      const other = ids.get(id);
      if (other) out.push(finding('error', file, null, 'id-duplicate', `id repetido com ${other}`));
      else ids.set(id, file);
    }
    const status = p.front.status;
    if (schema.status) {
      if (typeof status !== 'string' || !schema.status.includes(status)) {
        out.push(finding('error', file, null, 'status-invalid', `status de '${schema.type}' deve ser um de [${schema.status.join(', ')}]`));
      }
    } else if (status !== undefined) {
      out.push(finding('warning', file, null, 'status-unexpected', `'${schema.type}' não tem status`));
    }
    if (p.front.created === cfg.legacy_created) {
      out.push(finding('warning', file, null, 'created-legacy', `created = ${cfg.legacy_created} (preenchimento em massa do v4); use a data real`));
    }
    for (const key of Object.keys(p.front)) {
      if (!(key in props) && !(key in rels)) out.push(finding('warning', file, null, 'property-unknown', `'${key}' não está no schema de '${schema.type}'`));
    }

    if (schema.evidence_any_of) {
      const hasEvidence =
        schema.evidence_any_of.some((name) => {
          const value = p.front?.[name];
          return value !== undefined && value !== null && value !== '' && (!Array.isArray(value) || value.length > 0);
        }) ||
        // Original sem URL pública (arquivo baixado) fica na pasta do item e vale para a página principal dela.
        (isItemMainPage(file, p.basename) && evidenceDirs.has(dirOf(file)));
      if (!hasEvidence) {
        out.push(
          finding('error', file, null, 'evidence-missing', `falta evidência: um de [${schema.evidence_any_of.join(', ')}] ou um arquivo de evidência (original.*, raw.md…) na pasta do item`)
        );
      }
    }

    for (const [name, rel] of Object.entries(rels)) {
      const value = p.front[name];
      const empty = value === undefined || value === null || (Array.isArray(value) && value.length === 0);
      if (empty) {
        if (rel.cardinality === '1' || rel.cardinality === '1..n') out.push(finding('error', file, null, 'relation-missing', `falta a relação '${name}'`));
        continue;
      }
      const { names, bad } = linkTargets(value);
      if (bad) out.push(finding('error', file, null, 'relation-not-link', `'${name}' deve ser link "[[Nome]]" (ou lista deles)`));
      if ((rel.cardinality === '1' || rel.cardinality === '0..1') && names.length > 1) {
        out.push(finding('error', file, null, 'relation-cardinality', `'${name}' aceita um só alvo`));
      }
      const allowed = relationTargets(rel);
      for (const target of names) {
        if (!byName.has(target)) {
          out.push(finding('error', file, null, 'relation-broken', `'${name}' → [[${target}]] não existe em ${zoneDirs.join('/, ')}/`));
          continue;
        }
        const targetType = byName.get(target) ?? null;
        if (!allowed.includes('*') && (targetType === null || !allowed.includes(targetType))) {
          out.push(
            finding('error', file, null, 'relation-type', `'${name}' → [[${target}]] é '${targetType ?? '?'}'; aceita ${allowed.join(', ')}`)
          );
        }
      }
    }

    // `body` do schema é sugestão de seções, não exigência: o lint não confere o corpo (2026-09-28).
    p.body.forEach((line, i) => {
      if (line.trimStart().startsWith('|') && /\[\[[^\]]*(?<!\\)\|/.test(line)) {
        out.push(finding('error', file, p.bodyStartLine + i, 'table-wikilink-pipe', 'link [[alvo|alias]] dentro de tabela Markdown quebra a célula; use link Markdown ou escape o pipe'));
      }
      if (statePatterns.some((re) => re.test(line))) {
        out.push(finding('warning', file, p.bodyStartLine + i, 'state-in-wiki', 'estado na wiki (R-04): próximo passo e pendência vão para o Core'));
      }
      const label = labelZones.includes(layout.zoneOf(file) ?? '') ? labelPattern.exec(line) : null;
      if (label) {
        out.push(
          finding('warning', file, p.bodyStartLine + i, 'label-in-note', `rótulo ${label[0]} em nota: escreva em prosa; rótulo só em pesquisa, análise de decisão e conversa com IA`)
        );
      }
    });
  }
  return out;
}

// Link com caminho no corpo: [[wiki/.../Nota]] e link Markdown relativo quebram quando a nota muda de pasta;
// o Obsidian não avisa. Link só com o nome ([[Nota]]) sobrevive à mudança e fica de fora, como código e URL.
const BODY_WIKILINK = /!?\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|[^\]]*)?\]\]/g;
const BODY_MDLINK = /\]\((?:<([^>]+)>|((?:[^()\s]|\([^()\s]*\))+))\)/g;
const FENCE = /^\s*(```|~~~)/;
const INLINE_CODE = /`[^`]*`/g;

// Junta e resolve '..'. Caminho que sobe acima do vault volta com os '../' que sobraram (alvo fora do vault).
function normalizePath(parts: string[]): string {
  const out: string[] = [];
  let up = 0;
  for (const part of parts) {
    if (part === '' || part === '.') continue;
    if (part === '..') {
      if (out.length > 0) out.pop();
      else up += 1;
    } else out.push(part);
  }
  return [...Array<string>(up).fill('..'), ...out].join('/');
}

export function lintBodyLinks(
  files: WikiFile[],
  allPaths: readonly string[], // todos os arquivos do vault, Archive incluído (alvo vale; origem não é conferida)
  errorZones: readonly string[], // chaves de zona em que link quebrado é erro; nas outras é aviso
  layout: VaultLayout,
  options: {
    outsideExists?: (relToVault: string) => boolean; // alvo fora do vault (../systems/…): quem tem disco confere
    skipDirs?: readonly string[]; // pastas que guardam histórico (System/log): caminho antigo é registro, não link
  } = {}
): LintFinding[] {
  const known = new Set(allPaths.map((p) => p.normalize('NFC').toLowerCase()));
  const knownList = [...known];
  const exists = (target: string): boolean =>
    target.startsWith('../')
      ? (options.outsideExists?.(target) ?? true)
      : known.has(target) || known.has(`${target}.md`) || knownList.some((p) => p.startsWith(`${target.replace(/\/$/, '')}/`));
  // O Obsidian aceita caminho parcial: [[gtd/GTD]] acha wiki/productivity/gtd/GTD.md.
  const existsBySuffix = (target: string): boolean => exists(target) || knownList.some((p) => p.endsWith(`/${target}`) || p.endsWith(`/${target}.md`));
  const out: LintFinding[] = [];
  for (const file of files) {
    const zone = layout.zoneOf(file.path);
    if (zone === 'archive' || (options.skipDirs ?? []).some((d) => file.path.startsWith(`${d}/`))) continue;
    const level: LintLevel = zone !== null && errorZones.includes(zone) ? 'error' : 'warning';
    const dir = file.path.includes('/') ? file.path.slice(0, file.path.lastIndexOf('/')) : '';
    let fenced = false;
    file.content.split(/\r?\n/).forEach((raw, i) => {
      if (FENCE.test(raw)) {
        fenced = !fenced;
        return;
      }
      if (fenced) return;
      const line = raw.replace(INLINE_CODE, '');
      for (const m of line.matchAll(BODY_WIKILINK)) {
        const target = (m[1] ?? '').trim();
        if (!target.includes('/')) continue;
        if (!existsBySuffix(target.normalize('NFC').toLowerCase())) {
          out.push(finding(level, file.path, i + 1, 'body-link-broken', `[[${target}]] não existe`));
        }
      }
      for (const m of line.matchAll(BODY_MDLINK)) {
        const rawTarget = (m[1] ?? m[2] ?? '').trim();
        if (rawTarget === '' || rawTarget.startsWith('#') || /^[a-z][a-z0-9+.-]*:/i.test(rawTarget)) continue;
        let target = rawTarget.replace(/[#?].*$/, '');
        try {
          target = decodeURIComponent(target);
        } catch {
          // fica como está: % solto no nome
        }
        const key = target.normalize('NFC').toLowerCase();
        const relative = normalizePath([...dir.toLowerCase().normalize('NFC').split('/'), ...key.split('/')]);
        // Caminho a partir da raiz do vault vale só para link que não começa por '.' ou '..'.
        const fromRoot = key.startsWith('.') ? null : normalizePath(key.split('/'));
        if (!exists(relative) && (fromRoot === null || !exists(fromRoot))) {
          out.push(finding(level, file.path, i + 1, 'body-link-broken', `(${target}) não existe`));
        }
      }
    });
  }
  return out;
}
