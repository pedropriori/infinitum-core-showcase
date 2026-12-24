// Índices derivados exclusivamente do frontmatter; sem estado editorial no arquivo gerado.
// Onde a wiki mora e onde o índice é gravado vêm do layout do vault (zona wiki; system.index_map e system.index).
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';
import type { LintFinding } from './lint.ts';
import type { VaultLayout } from './vault-layout.ts';
import type { WikiFile } from './wiki-lint.ts';

const TAG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const TagFile = z.object({ tags: z.record(z.string().regex(TAG), z.object({ cobre: z.string().min(1), veio_do_v4: z.string().optional() }).strict()) }).strict();
const INDEX_TYPES = new Set(['framework', 'conceito', 'tema', 'pessoa', 'ferramenta', 'prompt']);
const SINGULAR: Record<string, string> = { framework: 'Frameworks', conceito: 'Conceitos', tema: 'Temas', pessoa: 'Pessoas', ferramenta: 'Ferramentas', prompt: 'Prompts', processo: 'Processos', projeto: 'Projetos', livro: 'Livros', fonte: 'Fontes' };

interface Entry { name: string; type: string; tags: string[]; summary?: string; }

export function parseTags(content: string): string[] {
  const parsed = TagFile.parse(parseYaml(content));
  return Object.keys(parsed.tags).sort((a, b) => a.localeCompare(b, 'pt-BR'));
}

function entry(file: WikiFile, layout: VaultLayout): Entry | null {
  const wiki = layout.zone('wiki');
  if (!file.path.startsWith(`${wiki}/`) || !file.path.endsWith('.md') || layout.isSystemPath(file.path) || layout.isEvidence(file.path)) return null;
  const lines = file.content.replace(/\r\n/g, '\n').split('\n');
  if (lines[0] !== '---') return null;
  const end = lines.indexOf('---', 1);
  if (end < 0) return null;
  const front: unknown = parseYaml(lines.slice(1, end).join('\n'));
  if (front === null || typeof front !== 'object' || Array.isArray(front)) return null;
  const fields: Record<string, unknown> = front as Record<string, unknown>;
  if (typeof fields.type !== 'string') return null;
  const tags = Array.isArray(fields.tags) ? fields.tags.filter((x): x is string => typeof x === 'string') : [];
  const name = file.path.split('/').at(-1)?.replace(/\.md$/, '');
  if (!name) return null;
  return { name, type: fields.type, tags, ...(typeof fields.summary === 'string' && fields.summary.trim() ? { summary: fields.summary.trim() } : {}) };
}

function sortEntries(entries: Entry[]): Entry[] {
  return entries.sort((a, b) => a.name.localeCompare(b.name, 'pt-BR'));
}

function line(item: Entry): string {
  return `- [[${item.name}]]${item.summary ? ` — ${item.summary}` : ''}`;
}

export function countIndexTokens(content: string): number {
  // Estimativa conservadora e reproduzível; não depende do tokenizer de um provedor.
  return Math.ceil(Buffer.byteLength(content, 'utf8') / 4);
}

export function generateWikiIndex(pages: WikiFile[], tags: string[], layout: VaultLayout): Map<string, string> {
  const entries = sortEntries(pages.map((p) => entry(p, layout)).filter((x): x is Entry => x !== null));
  const map = layout.system('index_map');
  const dir = layout.system('index');
  const out = new Map<string, string>();
  const tagged = new Map(tags.map((tag) => [tag, entries.filter((e) => e.tags.includes(tag))]));
  const root = ['# Índice da wiki', '', 'Gerado do frontmatter. Abra o assunto ou tipo relevante; use `summary` para escolher páginas antes de ler o corpo.', '', '## Assuntos'];
  for (const [tag, items] of tagged) if (items.length) root.push(`- [[${dir}/assunto/${tag}|${tag}]] (${items.length})`);
  root.push('', '## Tipos');
  for (const type of INDEX_TYPES) {
    const items = entries.filter((e) => e.type === type);
    if (items.length) root.push(`- [[${dir}/tipo/${type}|${SINGULAR[type] ?? type}]] (${items.length})`);
  }
  root.push('', '## Fontes', `${entries.filter((e) => e.type === 'fonte').length} fontes; consulte pelos assuntos.`, '');
  out.set(map, root.join('\n'));
  for (const [tag, items] of tagged) {
    if (!items.length) continue;
    const lines = [`# ${tag}`, '', `${items.length} página(s) com a tag \`${tag}\`.`, ''];
    for (const type of [...new Set(items.map((e) => e.type))].sort()) {
      lines.push(`## ${SINGULAR[type] ?? type}`, ...sortEntries(items.filter((e) => e.type === type)).map(line), '');
    }
    out.set(`${dir}/assunto/${tag}.md`, lines.join('\n'));
  }
  for (const type of INDEX_TYPES) {
    const items = entries.filter((e) => e.type === type);
    if (items.length) out.set(`${dir}/tipo/${type}.md`, [`# ${SINGULAR[type] ?? type}`, '', `${items.length} página(s).`, '', ...items.map(line), ''].join('\n'));
  }
  return out;
}

// `actual` = os arquivos que existem hoje no mapa e na pasta de índice (o script os lê pelo layout).
export function lintWikiIndex(expected: Map<string, string>, actual: WikiFile[], maxTokens = 2000): LintFinding[] {
  const findings: LintFinding[] = [];
  const existing = new Map(actual.map((f) => [f.path, f.content]));
  for (const [path, content] of expected) {
    const tokens = countIndexTokens(content);
    if (tokens > maxTokens) findings.push({ level: 'error', file: path, line: null, check: 'index-budget', message: `${tokens} tokens estimados excedem ${maxTokens}` });
    if (existing.get(path)?.replace(/\r\n/g, '\n') !== content) findings.push({ level: 'error', file: path, line: null, check: 'index-stale', message: 'índice ausente ou diferente do frontmatter; rode npm run wiki-index' });
  }
  for (const path of existing.keys()) if (!expected.has(path)) findings.push({ level: 'error', file: path, line: null, check: 'index-extra', message: 'índice sem páginas correspondentes' });
  return findings;
}
