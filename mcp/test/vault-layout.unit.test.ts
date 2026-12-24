// Testes puros do layout do vault: zona → pasta, folder do schema e regra de pasta do tipo.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { CONFIG_PATH, INFINITUM_ROOT, parseConfig } from '../src/hook/config.ts';
import { parseLayout } from '../src/harness/vault-layout.ts';
import { LAYOUT, LAYOUT_INDEX_IN_WIKI } from './helpers/layout.ts';

test('folder do schema começa pela chave da zona e segue o layout', () => {
  assert.deepEqual(LAYOUT.resolveFolder('wiki/fontes'), { zone: 'wiki', path: 'wiki/fontes' });
  assert.deepEqual(LAYOUT.resolveFolder('reports'), { zone: 'reports', path: 'reports' });
  const moved = parseLayout('zones: { wiki: Wiki, reports: Reports }\nsystem: {}\nrules: { type_folder_only_in: wiki, area_folders: [], subfolder_min_items: 5, evidence_files: [], ignored_bytes: [] }\n');
  assert.deepEqual(moved.resolveFolder('wiki/fontes'), { zone: 'wiki', path: 'Wiki/fontes' }); // renomear a zona = uma linha no layout
  assert.throws(() => LAYOUT.resolveFolder('raw/fontes'), /zona 'raw'/);
});

test('tipo mora na pasta dele na wiki, em qualquer lugar de Contexts; relatorio só em reports', () => {
  assert.equal(LAYOUT.folderProblem('wiki/fontes/copywriting/X.md', 'wiki/fontes'), null);
  assert.equal(LAYOUT.folderProblem('wiki/fontes/ia/Item/Item.md', 'wiki/fontes'), null);
  assert.equal(LAYOUT.folderProblem('wiki/conceitos/X.md', 'wiki/fontes'), 'mora em wiki/fontes/ ou numa área (copywriting, content)');
  assert.equal(LAYOUT.folderProblem('wiki/copywriting/X.md', 'wiki/fontes'), null);
  assert.equal(LAYOUT.folderProblem('wiki/content/short-form/Item/Item.md', 'wiki/prompts'), null);
  assert.equal(LAYOUT.folderProblem('wiki/copywriting/X.md', 'reports'), 'mora em reports/');
  assert.equal(LAYOUT.areaOf('wiki/contentx/X.md'), null);
  assert.equal(LAYOUT.areaOf('wiki/content/X.md'), 'content');
  assert.equal(LAYOUT.folderProblem('Contexts/infinitum/Conversa/Conversa.md', 'wiki/fontes'), null);
  assert.equal(LAYOUT.folderProblem('reports/experimentos/X.md', 'reports'), null);
  assert.equal(LAYOUT.folderProblem('wiki/fontes/X.md', 'reports'), 'mora em reports/');
});

test('zona, caminho de sistema, evidência e byte ignorado', () => {
  assert.equal(LAYOUT.zoneOf('System/schema/types/fonte.yaml'), 'system');
  assert.equal(LAYOUT.zoneOf('Contexts/owner/Norte.md'), 'contexts');
  assert.equal(LAYOUT.zoneOf('README.md'), null);
  assert.ok(LAYOUT.isSystemPath('System/index.md'));
  assert.ok(!LAYOUT.isSystemPath('System/index.mdx'));
  assert.ok(LAYOUT_INDEX_IN_WIKI.isSystemPath('wiki/log/2026-10.md'));
  assert.ok(!LAYOUT.isSystemPath('wiki/log/2026-10.md'));
  for (const name of ['raw.md', 'original.html', '2026-09-25 transcrição.md', 'extração 2026-09-25.md', 'eval.json']) assert.ok(LAYOUT.isEvidence(`wiki/fontes/a/${name}`), name);
  assert.ok(!LAYOUT.isEvidence('wiki/fontes/a/Transcrição de um método.md'));
  assert.ok(LAYOUT.isIgnoredByte('wiki/fontes/a/aula.mp4'));
});

test('layout inválido é recusado: caminho absoluto, .., zona de regra inexistente', () => {
  const rules = 'rules: { type_folder_only_in: wiki, area_folders: [], subfolder_min_items: 5, evidence_files: [], ignored_bytes: [] }';
  assert.throws(() => parseLayout(`zones: { wiki: /abs }\nsystem: {}\n${rules}\n`));
  assert.throws(() => parseLayout(`zones: { wiki: ../fora }\nsystem: {}\n${rules}\n`));
  assert.throws(() => parseLayout(`zones: { reports: reports }\nsystem: {}\n${rules}\n`), /type_folder_only_in/);
});

test('o layout do vault real é válido e tem as chaves que o código usa', () => {
  const cfg = parseConfig(readFileSync(CONFIG_PATH, 'utf8')).wiki;
  const file = path.join(INFINITUM_ROOT, cfg.vault_dir, cfg.layout_file);
  const layout = parseLayout(readFileSync(file, 'utf8'));
  for (const key of ['wiki', 'reports', 'contexts', 'inbox', 'daily', 'system', 'archive']) assert.ok(layout.has(key), key);
  for (const key of ['schema', 'index', 'index_map', 'log', 'bases', 'templates']) assert.ok(layout.system(key).length > 0, key);
});
