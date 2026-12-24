// Testes puros do wiki lint (sem disco, sem banco): schemas e páginas em memória, config real.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { CONFIG_PATH, parseConfig } from '../src/hook/config.ts';
import type { LintFinding } from '../src/harness/lint.ts';
import { lintRawFrontmatter, lintWiki, parseSchemas, type WikiFile } from '../src/harness/wiki-lint.ts';
import { LAYOUT, LAYOUT_INDEX_IN_WIKI } from './helpers/layout.ts';

const cfg = parseConfig(readFileSync(CONFIG_PATH, 'utf8')).wiki;

const SCHEMAS: WikiFile[] = [
  {
    path: 'schema/types/_common.yaml',
    content: [
      'properties:',
      '  id: { kind: ulid, required: true }',
      '  type: { kind: type, required: true }',
      '  status: { kind: text }',
      '  created: { kind: date, required: true }',
      '  tags: { kind: tags }',
      '  originals: { kind: url-list }',
      'relations:',
      '  project: { target: projeto, cardinality: "0..1", inverse: paginas }',
    ].join('\n'),
  },
  {
    path: 'schema/types/fonte.yaml',
    content: [
      'type: fonte',
      'folder: wiki/fontes',
      'status: [salvo, visto]',
      'properties:',
      '  url: { kind: url }',
      '  format: { kind: enum, values: [artigo, video-longo] }',
      'body: [Resumo]',
    ].join('\n'),
  },
  {
    path: 'schema/types/conceito.yaml',
    content: [
      'type: conceito',
      'folder: wiki/conceitos',
      'status: [rascunho, revisado]',
      'evidence_any_of: [sources, originals]',
      'relations:',
      '  sources: { target: [fonte], cardinality: "0..n", inverse: sustenta }',
      'body: [Explicação]',
    ].join('\n'),
  },
];

function page(path: string, front: string[], body = '## Resumo\n\nTexto.\n## Explicação\n\nTexto.'): WikiFile {
  return { path, content: ['---', ...front, '---', '', body].join('\n') };
}

const FONTE = page('wiki/fontes/Gist LLM Wiki.md', [
  'id: 01K6B3M8Z2Q4R5T7V9X1Y3Z5A7',
  'type: fonte',
  'status: salvo',
  'created: 2026-09-26',
  'tags: [ia, llm-wiki]',
  'format: artigo',
  'url: https://gist.github.com/karpathy/442a6bf555914893e9891c11519de94f',
]);

function checks(findings: LintFinding[]): string[] {
  return findings.map((f) => `${f.level}:${f.check}`);
}

test('página válida não gera achado; conceito que se apoia em fonte passa', () => {
  const conceito = page('wiki/conceitos/LLM Wiki.md', [
    'id: 01K6B3M8Z2Q4R5T7V9X1Y3Z5A8',
    'type: conceito',
    'status: rascunho',
    'created: 2026-09-26',
    'sources: ["[[Gist LLM Wiki]]"]',
  ]);
  assert.deepEqual(checks(lintWiki(SCHEMAS, [FONTE, conceito], cfg, LAYOUT)), []);
});

test('originals aponta diretamente a originais http(s) e continua opcional para páginas antigas', () => {
  const withOriginal = page('wiki/conceitos/LLM Wiki.md', [
    'id: 01K6B3M8Z2Q4R5T7V9X1Y3Z5A8',
    'type: conceito',
    'status: rascunho',
    'created: 2026-09-26',
    'sources: ["[[Gist LLM Wiki]]"]',
    'originals: [https://example.org/original, http://example.org/archive]',
  ]);
  const invalid = { ...withOriginal, content: withOriginal.content.replace('https://example.org/original, http://example.org/archive', 'raw/fontes/item/raw.md') };
  const malformed = { ...withOriginal, content: withOriginal.content.replace('https://example.org/original, http://example.org/archive', 'https://') };
  assert.deepEqual(checks(lintWiki(SCHEMAS, [FONTE, withOriginal], cfg, LAYOUT)), []);
  assert.deepEqual(checks(lintWiki(SCHEMAS, [FONTE, invalid], cfg, LAYOUT)), ['error:property-invalid']);
  assert.deepEqual(checks(lintWiki(SCHEMAS, [FONTE, malformed], cfg, LAYOUT)), ['error:property-invalid']);
  assert.deepEqual(checks(lintWiki(SCHEMAS, [FONTE], cfg, LAYOUT)), []);
});

test('conceito pode apontar diretamente ao original sem criar página de fonte', () => {
  const direct = page('wiki/conceitos/System prompt learning.md', [
    'id: 01K6B3M8Z2Q4R5T7V9X1Y3Z5A8',
    'type: conceito',
    'status: rascunho',
    'created: 2026-09-26',
    'originals: [https://x.com/karpathy/status/1921368644069765486]',
  ]);
  assert.deepEqual(checks(lintWiki(SCHEMAS, [direct], cfg, LAYOUT)), []);
});

test('sem frontmatter, id inválido, tipo sem schema e pasta errada são erro', () => {
  const semFront = { path: 'wiki/fontes/Solta.md', content: '# Solta\n' };
  const ruim = page('wiki/conceitos/Errada.md', ['id: abc', 'type: fonte', 'status: salvo', 'created: 2026-09-26']);
  const semTipo = page('wiki/coisas/X.md', ['id: 01K6B3M8Z2Q4R5T7V9X1Y3Z5A9', 'type: coisa', 'created: 2026-09-26']);
  assert.deepEqual(checks(lintWiki(SCHEMAS, [semFront, ruim, semTipo], cfg, LAYOUT)), [
    'error:frontmatter-missing',
    'error:property-invalid',
    'error:wrong-folder',
    'error:property-invalid',
  ]);
});

test('síntese que se apoia em outra síntese é erro (MEMORY-SPEC §5.4); relação quebrada também', () => {
  const a = page('wiki/conceitos/A.md', ['id: 01K6B3M8Z2Q4R5T7V9X1Y3Z5B1', 'type: conceito', 'status: rascunho', 'created: 2026-09-26', 'sources: ["[[B]]"]']);
  const b = page('wiki/conceitos/B.md', ['id: 01K6B3M8Z2Q4R5T7V9X1Y3Z5B2', 'type: conceito', 'status: rascunho', 'created: 2026-09-26', 'sources: ["[[Nada]]"]']);
  const c = page('wiki/conceitos/C.md', ['id: 01K6B3M8Z2Q4R5T7V9X1Y3Z5B3', 'type: conceito', 'status: rascunho', 'created: 2026-09-26']);
  assert.deepEqual(checks(lintWiki(SCHEMAS, [a, b, c], cfg, LAYOUT)), ['error:relation-type', 'error:relation-broken', 'error:evidence-missing']);
});

test('status fora do vocabulário, enum inválido, tag com acento e id repetido', () => {
  const x = page('wiki/fontes/X.md', ['id: 01K6B3M8Z2Q4R5T7V9X1Y3Z5A7', 'type: fonte', 'status: lido', 'created: 2026-09-26', 'format: livro', 'tags: [Copywriting]']);
  assert.deepEqual(checks(lintWiki(SCHEMAS, [FONTE, x], cfg, LAYOUT)), [
    'error:property-invalid',
    'error:property-invalid',
    'error:id-duplicate',
    'error:status-invalid',
  ]);
});

test('avisos: created do v4, propriedade fora do schema e estado na wiki; seção do body é só sugestão', () => {
  const x = page(
    'wiki/fontes/X.md',
    ['id: 01K6B3M8Z2Q4R5T7V9X1Y3Z5C1', 'type: fonte', 'status: visto', 'created: 2026-01-01', 'domain: [AI]'],
    '## Outra\n\n- [ ] ler de novo\n'
  );
  assert.deepEqual(checks(lintWiki(SCHEMAS, [x], cfg, LAYOUT)), ['warning:created-legacy', 'warning:property-unknown', 'warning:state-in-wiki']);
});

test('rótulo de pesquisa em nota da wiki é aviso (pref-013); evidência da pasta e reports/ ficam de fora', () => {
  const front = (id: string) => [`id: ${id}`, 'type: fonte', 'status: visto', 'created: 2026-09-26'];
  const body = '## Resumo\n\n[FATO] o autor diz X.\n[INFERÊNCIA] vale para Y.\n[sem dado] sobre Z.\n';
  const dir = 'wiki/fontes/Item com rótulo';
  const note = page(`${dir}/Item com rótulo.md`, front('01K6B3M8Z2Q4R5T7V9X1Y3Z5D1'), body);
  const evidence: WikiFile = { path: `${dir}/raw.md`, content: body };
  const report = page('reports/2026-10-16.md', front('01K6B3M8Z2Q4R5T7V9X1Y3Z5D2'), body);
  const found = lintWiki(SCHEMAS, [note, evidence, report], cfg, LAYOUT).filter((f) => f.check === 'label-in-note');
  assert.deepEqual(
    found.map((f) => [f.level, f.file, f.line]),
    [10, 11, 12].map((line) => ['warning', note.path, line])
  );
  assert.match(found[0]?.message ?? '', /\[FATO\] em nota: escreva em prosa/);
  // em minúscula ou sem colchete é prosa, não rótulo
  const prose = page('wiki/fontes/Prosa.md', front('01K6B3M8Z2Q4R5T7V9X1Y3Z5D3'), '## Resumo\n\nUm fato e uma inferência, [fato] em minúscula.\n');
  assert.deepEqual(lintWiki(SCHEMAS, [prose], cfg, LAYOUT), []);
});

test('"todo" e "Método" em português não contam como TODO', () => {
  const x = page(
    'wiki/fontes/X.md',
    ['id: 01K6B3M8Z2Q4R5T7V9X1Y3Z5C2', 'type: fonte', 'status: visto', 'created: 2026-09-26'],
    '## Resumo\n\nMétodo, o texto todo e todos os pontos.\n'
  );
  assert.deepEqual(lintWiki(SCHEMAS, [x], cfg, LAYOUT), []);
});

test('índice, log, Bases e cadernos de feedback não são objetos', () => {
  const skipped: WikiFile[] = ['wiki/processos/copy/feedback.md', 'Contexts/owner/como-eu-gosto.md'].map((p) => ({
    path: p,
    content: '# sem frontmatter\n',
  }));
  assert.deepEqual(lintWiki(SCHEMAS, skipped, cfg, LAYOUT), []);
  // vault de antes do L3: índice, log e Bases moravam dentro de wiki/, e o layout diz isso
  const inWiki = ['wiki/index.md', 'wiki/index/tipo/fonte.md', 'wiki/log/2026-09.md', 'wiki/bases/fontes.base.md'].map((p) => ({ path: p, content: '# gerado\n' }));
  assert.deepEqual(lintWiki(SCHEMAS, inWiki, cfg, LAYOUT_INDEX_IN_WIKI), []);
  assert.equal(lintWiki(SCHEMAS, inWiki, cfg, LAYOUT).length, inWiki.length);
});

test('item com anexos é pasta: página em subpasta de assunto passa e a evidência ao lado não é página', () => {
  const dir = 'wiki/fontes/produtividade/gtd/Easy GTD (David Galloway)';
  const fonte = { ...FONTE, path: `${dir}/Easy GTD (David Galloway).md` };
  const evidence: WikiFile[] = ['raw.md', 'raw.txt', '01-fonte.md', '02-contexto.md', '2026-09-30 transcrição.md', 'extração 2026-09-25.md'].map((n) => ({
    path: `${dir}/${n}`,
    content: 'texto fiel, sem frontmatter\n',
  }));
  assert.deepEqual(checks(lintWiki(SCHEMAS, [fonte, ...evidence], cfg, LAYOUT)), []);
});

test('evidência na pasta do item vale só para a página principal dela', () => {
  const front = (id: string): string[] => [`id: 01K6B3M8Z2Q4R5T7V9X1Y3Z5${id}`, 'type: conceito', 'status: rascunho', 'created: 2026-10-11'];
  const dir = 'wiki/conceitos/copywriting/Upside-Down Funnel';
  const principal = page(`${dir}/Upside-Down Funnel.md`, front('E1'));
  const originalMd = { path: `${dir}/original.md`, content: 'texto fiel\n' };
  // .md ao lado chega nas páginas; binário (original.pdf) chega só como caminho.
  assert.deepEqual(checks(lintWiki(SCHEMAS, [principal, originalMd], cfg, LAYOUT)), []);
  assert.deepEqual(checks(lintWiki(SCHEMAS, [principal], cfg, LAYOUT, undefined, [], [`${dir}/original.pdf`])), []);
  // Pasta sem evidência, ou só com arquivo que não é evidência: continua erro.
  assert.deepEqual(checks(lintWiki(SCHEMAS, [principal], cfg, LAYOUT)), ['error:evidence-missing']);
  assert.deepEqual(checks(lintWiki(SCHEMAS, [principal], cfg, LAYOUT, undefined, [], [`${dir}/anotações.pdf`])), ['error:evidence-missing']);
  // Página solta na pasta de assunto não vale como item, mesmo com original.md ao lado.
  const solta = page('wiki/conceitos/copywriting/Solta.md', front('E2'));
  const aoLado = { path: 'wiki/conceitos/copywriting/original.md', content: 'texto\n' };
  assert.deepEqual(checks(lintWiki(SCHEMAS, [solta, aoLado], cfg, LAYOUT)), ['error:evidence-missing']);
  // Página secundária na pasta do item (nome ≠ pasta) não herda; evidência em subpasta do item não conta.
  const secundaria = page(`${dir}/Variação.md`, front('E3'));
  const outro = page('wiki/conceitos/Outro/Outro.md', front('E4'));
  const funda = { path: 'wiki/conceitos/Outro/eden/original.md', content: 'texto\n' };
  assert.deepEqual(checks(lintWiki(SCHEMAS, [secundaria, originalMd, outro, funda], cfg, LAYOUT)), ['error:evidence-missing', 'error:evidence-missing']);
});

test('relação para página de Contexts/<slug> resolve pelo alvo, sem lint da página de contexto', () => {
  const conversa = page('Contexts/infinitum/Conversa sobre o Core/Conversa sobre o Core.md', [
    'id: 01K6B3M8Z2Q4R5T7V9X1Y3Z5D1',
    'type: fonte',
    'status: visto',
    'created: 2026-09-25',
  ]);
  const solta = { path: 'Contexts/infinitum/Rascunho do humano.md', content: '# sem frontmatter\n' };
  const conceito = page('wiki/conceitos/memoria-de-agente/Captura.md', [
    'id: 01K6B3M8Z2Q4R5T7V9X1Y3Z5D2',
    'type: conceito',
    'status: rascunho',
    'created: 2026-09-26',
    'sources: ["[[Conversa sobre o Core]]"]',
  ]);
  assert.deepEqual(checks(lintWiki(SCHEMAS, [conceito], cfg, LAYOUT, undefined, [conversa, solta])), []);
  assert.deepEqual(checks(lintWiki(SCHEMAS, [conceito], cfg, LAYOUT)), ['error:relation-broken']);
});

test('pasta de schema com zona fora do layout é erro de configuração', () => {
  const bad = [SCHEMAS[0], { path: 'schema/types/x.yaml', content: 'type: x\nfolder: Wiki/x\n' }].filter((f): f is WikiFile => f !== undefined);
  assert.throws(() => lintWiki(bad, [], cfg, LAYOUT), /zona 'Wiki'/);
});

test('schema com enum sem values é recusado', () => {
  const bad = [SCHEMAS[0], { path: 'schema/types/x.yaml', content: 'type: x\nfolder: wiki/x\nproperties:\n  a: { kind: enum }\n' }].filter(
    (f): f is WikiFile => f !== undefined
  );
  assert.throws(() => parseSchemas(bad), /values/);
});

test('camadas raw exigem frontmatter YAML válido e título textual', () => {
  const good: WikiFile = { path: 'wiki/fontes/produtividade/gtd/Easy GTD/01-fonte.md', content: '---\nlayer: fonte\nsource_title: "Easy GTD: How to Get Things Done"\n---\n\nTexto.' };
  const bad: WikiFile = { path: 'raw/fontes/gtd/02-contexto.md', content: '---\nlayer: contexto\nsource_title: Easy GTD: How to Get Things Done\n---\n\nTexto.' };
  const missing: WikiFile = { path: 'raw/fontes/gtd/03-sintese.md', content: '---\nlayer: sintese\n---\n' };
  assert.deepEqual(checks(lintRawFrontmatter([good, bad, missing])), [
    'error:raw-frontmatter-invalid',
    'error:raw-layer-invalid',
    'error:raw-title-invalid',
  ]);
});

test('wikilink com alias dentro de tabela é detectado', () => {
  const broken = page('wiki/fontes/Gist LLM Wiki.md', [
    'id: 01K6B3M8Z2Q4R5T7V9X1Y3Z5A7',
    'type: fonte',
    'status: salvo',
    'created: 2026-09-26',
  ], '| Papel | Evidência |\n|---|---|\n| oficial | [[raw/fontes/gtd/01-fonte|fonte fiel]] |');
  assert.deepEqual(checks(lintWiki(SCHEMAS, [broken], cfg, LAYOUT)), ['error:table-wikilink-pipe']);
});
