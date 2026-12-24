import assert from 'node:assert/strict';
import test from 'node:test';
import { countIndexTokens, generateWikiIndex, lintWikiIndex, parseTags } from '../src/harness/wiki-index.ts';
import { lintWiki, type WikiFile } from '../src/harness/wiki-lint.ts';
import type { WikiLintConfig } from '../src/harness/wiki-lint.ts';
import { LAYOUT, LAYOUT_INDEX_IN_WIKI } from './helpers/layout.ts';

const tags = parseTags('tags:\n  produtividade: { cobre: organização }\n  ia: { cobre: agentes }\n');
const page = (path: string, type: string, pageTags: string[], summary?: string): WikiFile => ({
  path,
  content: ['---', 'id: 01K6B3M8Z2Q4R5T7V9X1Y3Z5A7', `type: ${type}`, 'created: 2026-09-27', `tags: [${pageTags.join(', ')}]`, ...(summary ? [`summary: ${summary}`] : []), '---', '# Corpo'].join('\n'),
});

test('gera mapa e índices de assunto/tipo no lugar do layout; fontes aparecem só por assunto', () => {
  const pages = [page('wiki/frameworks/GTD.md', 'framework', ['produtividade'], 'Organiza compromissos.'), page('wiki/fontes/produtividade/Guia.md', 'fonte', ['produtividade'])];
  const index = generateWikiIndex(pages, tags, LAYOUT);
  assert.match(index.get('System/index.md') ?? '', /\[\[System\/index\/tipo\/framework\|Frameworks\]\]/);
  assert.match(index.get('System/index.md') ?? '', /2 fontes|1 fontes/);
  assert.match(index.get('System/index/assunto/produtividade.md') ?? '', /\[\[Guia\]\]/);
  assert.match(index.get('System/index/tipo/framework.md') ?? '', /Organiza compromissos/);
  assert.equal(index.has('System/index/tipo/fonte.md'), false);
  assert.ok(countIndexTokens(index.get('System/index.md') ?? '') < 2000);
  // antes do L3 o mesmo código grava dentro de wiki/, porque o layout diz isso
  assert.deepEqual([...generateWikiIndex(pages, tags, LAYOUT_INDEX_IN_WIKI).keys()].sort(), ['wiki/index.md', 'wiki/index/assunto/produtividade.md', 'wiki/index/tipo/framework.md']);
});

test('índice ignora página fora da wiki, evidência e o próprio índice', () => {
  const pages = [
    page('wiki/frameworks/GTD.md', 'framework', ['produtividade']),
    page('Contexts/infinitum/Infinitum.md', 'projeto', ['produtividade']),
    page('wiki/fontes/produtividade/gtd/Easy GTD/2026-09-28 transcrição.md', 'fonte', ['produtividade']),
    page('wiki/index/tipo/framework.md', 'framework', ['produtividade']),
  ];
  const assunto = generateWikiIndex(pages, tags, LAYOUT_INDEX_IN_WIKI).get('wiki/index/assunto/produtividade.md') ?? '';
  assert.match(assunto, /^1 página\(s\)/m);
});

test('lint detecta índice divergente, página gerada extra e teto de tokens', () => {
  const expected = new Map([['System/index.md', '# Mapa\n']]);
  const actual = [{ path: 'System/index.md', content: '# Velho\n' }, { path: 'System/index/tipo/fonte.md', content: '# Extra\n' }];
  assert.deepEqual(lintWikiIndex(expected, actual, 1).map((f) => f.check), ['index-budget', 'index-stale', 'index-extra']);
});

test('vocabulário rejeita tag desconhecida e summary não textual', () => {
  const schemas: WikiFile[] = [
    { path: 'schema/types/_common.yaml', content: 'properties:\n  id: { kind: ulid, required: true }\n  type: { kind: type, required: true }\n  created: { kind: date, required: true }\n  tags: { kind: tags }\n  summary: { kind: text }\nrelations: {}\n' },
    { path: 'schema/types/framework.yaml', content: 'type: framework\nfolder: wiki/frameworks\n' },
  ];
  const cfg: WikiLintConfig = { zones: ['wiki'], relation_zones: [], skip: [], legacy_created: '2026-01-01', state_patterns: [], label_zones: [], label_pattern: '(?!)' };
  const bad = page('wiki/frameworks/X.md', 'framework', ['inventada']);
  bad.content = bad.content.replace('---\n# Corpo', 'summary: [texto]\n---\n# Corpo');
  assert.deepEqual(lintWiki(schemas, [bad], cfg, LAYOUT, new Set(tags)).map((f) => f.check), ['tag-unknown', 'property-invalid']);
});
