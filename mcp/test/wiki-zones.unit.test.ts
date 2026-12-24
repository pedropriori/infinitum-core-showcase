import assert from 'node:assert/strict';
import test from 'node:test';
import { lintVaultZones, type WikiFile } from '../src/harness/wiki-lint.ts';
import { VaultLayout } from '../src/harness/vault-layout.ts';
import { LAYOUT } from './helpers/layout.ts';

const layout = new VaultLayout({ ...LAYOUT.data, rules: { ...LAYOUT.data.rules, inbox_max_age_days: 7 } });
const cfg = { skip: [] };
const date = '2026-10-12';
const page = (path: string, front = ''): WikiFile => ({ path, content: `---\n${front}\n---\nTexto preservado.` });
const lint = (pages: WikiFile[], bytes: string[] = []) => lintVaultZones(pages, bytes, cfg, layout, date);

test('nome único entre zonas, ignorando caixa e normalização Unicode, sem repetir inventário', () => {
  const a = page('wiki/processos/A/Anotação.md');
  const b = page('Contexts/projeto/anotação.md');
  assert.equal(lint([a, a]).length, 0);
  assert.equal(lint([a, b]).filter((f) => f.check === 'name-duplicate').length, 1);
  assert.equal(lint([a, page('Archive/Anotação.md'), page('System/Templates/Anotação.md')]).length, 0);
});

test('evidências de vários itens podem repetir nome sem confundir páginas principais', () => {
  assert.equal(lint([page('wiki/fontes/A/raw.md'), page('wiki/fontes/B/raw.md')]).length, 0);
  const a = page('wiki/A.md');
  assert.equal(lintVaultZones([a, page('Contexts/A.md')], [], { skip: ['^Contexts/'] }, layout, date).length, 0);
});

test('byte requer ponteiro remoto na página dona, não em página vizinha ou no acervo', () => {
  const byte = 'wiki/fontes/Curso/aula.MP4';
  for (const front of ['', 'files: []', 'files: ["drive:"]', 'files: ["r2: "]', 'files: ["acervo:aula.mp4"]', 'files: [https://example.org]']) {
    assert.equal(lint([page('wiki/fontes/Curso/Curso.md', front)], [byte])[0]?.check, 'byte-without-pointer', front);
  }
  for (const ref of ['drive:123', 'r2:pasta/aula.mp4']) {
    assert.equal(lint([page('wiki/fontes/Curso/Curso.md', `files: ["${ref}"]`)], [byte]).length, 0);
  }
  assert.equal(lint([page('wiki/fontes/Outro/Outro.md', 'files: [drive:123]')], [byte])[0]?.check, 'byte-without-pointer');
  assert.equal(lint([], ['Archive/a.mp4', 'wiki/fontes/original.pdf']).length, 0);
  const upper = new VaultLayout({ ...layout.data, rules: { ...layout.data.rules, ignored_bytes: ['*.MP4'] } });
  assert.equal(lintVaultZones([], ['wiki/Curso/a.mp4'], cfg, upper, date)[0]?.check, 'byte-without-pointer');
});

test('Inbox com sete dias passa, oito avisa; updated e created não reiniciam a idade', () => {
  assert.equal(lint([page('Inbox/A.md', 'inbox_since: 2026-10-05')]).length, 0);
  const stale = lint([page('Inbox/A.md', 'inbox_since: 2026-10-04\nupdated: 2026-10-12\ncreated: 2026-10-12')]);
  assert.equal(stale[0]?.check, 'inbox-stale');
  assert.equal(stale[0].level, 'warning');
  assert.equal(lint([page('wiki/fontes/A.md', 'inbox_since: 2020-01-01')]).length, 0);
});

test('Inbox sem data confiável, data impossível ou futura avisa sem inventar idade', () => {
  for (const front of ['', 'created: 2026-01-01', 'inbox_since: 2026-02-30', 'inbox_since: 2026-10-13']) {
    assert.equal(lint([page('Inbox/A.md', front)])[0]?.check, 'inbox-date-missing');
  }
});

test('data de referência e prazo ausente são erros explícitos de configuração', () => {
  assert.throws(() => lintVaultZones([], [], cfg, layout, '2026-02-30'), /CONFIG_INVALID/);
  assert.throws(() => lintVaultZones([], [], cfg, LAYOUT, date), /CONFIG_MISSING/);
});
