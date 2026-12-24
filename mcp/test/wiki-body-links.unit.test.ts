// Link com caminho no corpo da nota: quebra quando a nota muda de pasta. Sem disco: arquivos em memória.
import assert from 'node:assert/strict';
import test from 'node:test';
import { lintBodyLinks, type WikiFile } from '../src/harness/wiki-lint.ts';
import { LAYOUT } from './helpers/layout.ts';

const PATHS = [
  'wiki/productivity/gtd/GTD.md',
  'wiki/productivity/gtd/Easy GTD (David Galloway)/01-fonte.md',
  'wiki/productivity/gtd/Easy GTD (David Galloway)/raw.txt',
  'Archive/v4/Velha.md',
  'System/manual/consulta.md',
];

function run(file: WikiFile): string[] {
  return lintBodyLinks([file], PATHS, ['wiki'], LAYOUT).map((f) => `${f.level}:${f.line}:${f.message}`);
}

test('wikilink com caminho que existe passa, com ou sem .md, alias e cabeçalho', () => {
  const body = [
    '[[wiki/productivity/gtd/GTD]]',
    '[[wiki/productivity/gtd/GTD.md|GTD]]',
    '![[wiki/productivity/gtd/Easy GTD (David Galloway)/01-fonte#Resumo|fonte]]',
    '[[Archive/v4/Velha]]',
    '[[gtd/GTD]]',
  ].join('\n');
  assert.deepEqual(run({ path: 'wiki/a.md', content: body }), []);
});

test('wikilink com caminho antigo é erro na wiki, com a linha', () => {
  const body = ['---', 'type: x', '---', '', 'Ver [[wiki/fontes/produtividade/gtd/GTD|GTD]].'].join('\n');
  assert.deepEqual(run({ path: 'wiki/a.md', content: body }), ['error:5:[[wiki/fontes/produtividade/gtd/GTD]] não existe']);
});

test('wikilink só com o nome fica de fora: não quebra quando a nota muda de pasta', () => {
  assert.deepEqual(run({ path: 'wiki/a.md', content: '[[Nota que ainda não existe]] e [[GTD]]' }), []);
});

test('link Markdown relativo resolve pela pasta da nota, com %20 e parênteses', () => {
  const ok = '[fonte](Easy%20GTD%20%28David%20Galloway%29/01-fonte.md) e [raw](<Easy GTD (David Galloway)/raw.txt>)';
  assert.deepEqual(run({ path: 'wiki/productivity/gtd/GTD.md', content: ok }), []);
  const old = '[fonte](../../fontes/produtividade/gtd/Easy%20GTD%20%28David%20Galloway%29/01-fonte.md)';
  assert.deepEqual(run({ path: 'wiki/productivity/gtd/GTD.md', content: old }), [
    'error:1:(../../fontes/produtividade/gtd/Easy GTD (David Galloway)/01-fonte.md) não existe',
  ]);
});

test('URL, âncora e link dentro de código ficam de fora', () => {
  const body = ['[site](https://x.com/a) [topo](#topo) [m](mailto:a@b.c)', '`[[wiki/velho/Nota]]`', '```', '[[wiki/velho/Nota]]', '```'].join('\n');
  assert.deepEqual(run({ path: 'wiki/a.md', content: body }), []);
});

test('fora das zonas de erro, o link quebrado é aviso; Archive não é conferido', () => {
  const body = '[[wiki/velho/Nota]]';
  assert.deepEqual(run({ path: 'Contexts/x/x.md', content: body }), ['warning:1:[[wiki/velho/Nota]] não existe']);
  assert.deepEqual(run({ path: 'Archive/v4/Velha.md', content: body }), []);
});

test('alvo fora do vault vale pelo disco; pasta vale como alvo; log fica de fora', () => {
  const file: WikiFile = { path: 'wiki/productivity/gtd/GTD.md', content: '[ok](../../../../skills/x.md) [velho](../../../../skills/sumiu.md) [pasta](Easy%20GTD%20%28David%20Galloway%29/)' };
  const outsideExists = (rel: string): boolean => rel === '../skills/x.md';
  const found = lintBodyLinks([file], PATHS, ['wiki'], LAYOUT, { outsideExists }).map((f) => f.message);
  assert.deepEqual(found, ['(../../../../skills/sumiu.md) não existe']);
  const log: WikiFile = { path: 'System/log/2026-10.md', content: '[[wiki/fontes/Velha]]' };
  assert.deepEqual(lintBodyLinks([log], PATHS, ['wiki'], LAYOUT, { skipDirs: ['System/log'] }), []);
});
