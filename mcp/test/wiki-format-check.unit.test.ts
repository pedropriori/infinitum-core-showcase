import assert from 'node:assert/strict';
import test from 'node:test';
import { checkWikiFormat } from '../src/harness/wiki-format-check.ts';

const files = new Set(['wiki/frameworks/4DX.md', 'wiki/frameworks/GTD.md']);
const exists = (file: string): boolean => file === 'raw/fonte.md';

test('quebras de parágrafo preservam texto e destinos', () => {
  const before = 'Uma frase. Outra frase com [[GTD]] e [fonte](../../raw/fonte.md).';
  const after = 'Uma frase.\n\nOutra frase com [[GTD]] e [fonte](../../raw/fonte.md).';
  assert.deepEqual(checkWikiFormat(before, after, 'wiki/frameworks/4DX.md', files, exists), {
    textPreserved: true, removedDestinations: [], addedDestinations: [], missingLocalLinks: [], unsupportedLinks: [],
  });
});

test('redação e destino trocados são relatados', () => {
  const result = checkWikiFormat('Uma [fonte](../../raw/fonte.md).', 'Outra [fonte](../../raw/outra.md).', 'wiki/frameworks/4DX.md', files, exists);
  assert.equal(result.textPreserved, false);
  assert.deepEqual(result.removedDestinations, ['md:../../raw/fonte.md']);
  assert.deepEqual(result.addedDestinations, ['md:../../raw/outra.md']);
  assert.deepEqual(result.missingLocalLinks, ['md:../../raw/outra.md']);
});

test('conteúdo de bloco de código não é reduzido a espaços', () => {
  const before = 'Exemplo:\n```text\na  b\n```';
  const after = 'Exemplo:\n```text\na b\n```';
  assert.equal(checkWikiFormat(before, after, 'wiki/frameworks/4DX.md', files, exists).textPreserved, false);
});
