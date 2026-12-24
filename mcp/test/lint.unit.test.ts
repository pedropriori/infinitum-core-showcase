// Testes puros do harness lint (sem disco, sem banco) sobre a config real de harness.config.json.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { CONFIG_PATH, parseConfig } from '../src/hook/config.ts';
import * as lint from '../src/harness/lint.ts';

const cfg = parseConfig(readFileSync(CONFIG_PATH, 'utf8')).lint;

function checks(findings: lint.LintFinding[]): string[] {
  return findings.map((f) => `${f.level}:${f.check}`);
}

const PLAYBOOK = cfg.playbook_sections.map((s) => `## ${s}\n\nTexto.\n`).join('\n');

test('índice: regra com mecanismo passa; sem mecanismo é erro; só playbook é aviso; id repetido é erro', () => {
  const ok = { path: 'AGENTS.md', content: '# AGENTS\n\n- **R-01** Faça X. — mecanismo: G7 (MCP)\n' };
  assert.deepEqual(lint.lintIndex(ok, cfg), []);
  const bad = {
    path: 'AGENTS.md',
    content: '- **R-01** Faça X.\n- **R-02** Faça Y. — mecanismo: só playbook (verify)\n- **R-02** Faça Z. — mecanismo: G4\n',
  };
  assert.deepEqual(checks(lint.lintIndex(bad, cfg)), ['error:rule-no-mechanism', 'warning:rule-debt', 'error:rule-duplicate']);
});

test('índice: acima do teto de linhas e sem regra nenhuma são erro', () => {
  const big = { path: 'AGENTS.md', content: 'x\n'.repeat(cfg.index_max_lines + 1) };
  assert.deepEqual(checks(lint.lintIndex(big, cfg)), ['error:index-size', 'error:rule-none']);
  assert.deepEqual(checks(lint.lintIndex({ path: 'AGENTS.md', content: null }, cfg)), ['error:index-missing']);
});

test('ponteiro: curto e apontando para o índice', () => {
  assert.deepEqual(lint.lintPointer({ path: 'CLAUDE.md', content: `@${cfg.index_file}\n` }, cfg), []);
  const long = { path: 'CLAUDE.md', content: 'regra\n'.repeat(cfg.pointer_max_lines + 1) };
  assert.deepEqual(checks(lint.lintPointer(long, cfg)), ['error:pointer-size', 'error:pointer-target']);
});

test('estado em arquivo de instrução é erro; dentro de bloco de código não conta', () => {
  const bad = { path: 'systems/x/CLAUDE.md', content: '# X\n\n## Onde parou\n\n**Próxima sessão:** fazer Y\n' };
  assert.deepEqual(checks(lint.lintState(bad, cfg)), ['error:state:state-heading', 'error:state:left-off-label']);
  const fenced = { path: 'AGENTS.md', content: '```\nleft_off: exemplo\n```\nEstado vive no Core.\n' };
  assert.deepEqual(lint.lintState(fenced, cfg), []);
});

test('playbook: seções obrigatórias (com sufixo entre parênteses) e teto', () => {
  assert.deepEqual(lint.lintPlaybook({ path: 'playbooks/x.md', content: PLAYBOOK.replace('## Template', '## Template (MADR)') }, cfg), []);
  const missing = { path: 'playbooks/x.md', content: PLAYBOOK.replace('## Passos', '## Etapas') };
  assert.deepEqual(checks(lint.lintPlaybook(missing, cfg)), ['error:playbook-section']);
});

test('prosa: parágrafo quebrado é erro; lista, tabela e código não', () => {
  assert.deepEqual(checks(lint.lintProse({ path: 'p.md', content: 'Uma frase que\ncontinua aqui.\n' })), ['error:prose-hard-wrap']);
  const ok = '# T\nTexto.\n\n- a\n- b\n\n| a |\n| b |\n\n```\nlinha\nlinha\n```\n';
  assert.deepEqual(lint.lintProse({ path: 'p.md', content: ok }), []);
});

test('catálogo: playbook fora dele é aviso', () => {
  assert.deepEqual(checks(lint.lintCatalog([...cfg.playbook_catalog, 'novo'], cfg)), ['warning:playbook-uncataloged']);
});
