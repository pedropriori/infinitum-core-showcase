// Contenção do read_document (sem banco): numa raiz de mentira com git, lê o documento versionável
// e recusa o que sai da raiz ou o que o git ignora.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { readDocument } from '../src/documents.ts';
import { CoreError } from '../src/harness/errors.ts';

const NO_MOVES = {};

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'infinitum-docs-'));
const root = path.join(base, 'root');
fs.mkdirSync(path.join(root, 'docs'), { recursive: true });
fs.mkdirSync(path.join(root, 'node_modules', 'x'), { recursive: true });
execFileSync('git', ['init', '-q'], { cwd: root });
fs.writeFileSync(path.join(root, '.gitignore'), '.env\nnode_modules/\n');
fs.writeFileSync(path.join(root, 'docs', 'spec.md'), '# spec');
fs.writeFileSync(path.join(root, '.env'), 'DATABASE_URL=segredo');
fs.writeFileSync(path.join(root, 'node_modules', 'x', 'README.md'), 'dep');
fs.writeFileSync(path.join(base, 'fora.md'), 'fora da raiz');

process.env.INFINITUM_ROOT = root;
test.after(() => {
  fs.rmSync(base, { recursive: true, force: true });
});

function rejectsWith(ref: string, code: string, pattern: RegExp): void {
  assert.throws(
    () => readDocument(ref, NO_MOVES),
    (e: unknown) => e instanceof CoreError && e.code === code && pattern.test(e.message),
    ref
  );
}

test('lê documento versionável dentro da raiz', () => {
  const doc = readDocument('git:docs/spec.md', NO_MOVES);
  assert.equal(doc.content, '# spec');
  assert.equal(doc.truncated, false);
});

test('recusa caminho que sai da raiz', () => {
  rejectsWith('git:../fora.md', 'INVALID_REF', /sai da raiz/);
  rejectsWith('git:docs/../../fora.md', 'INVALID_REF', /sai da raiz/);
  rejectsWith(`git:${path.join(base, 'fora.md')}`, 'INVALID_REF', /absoluto/);
});

test('recusa arquivo que o git ignora (.env, node_modules)', () => {
  rejectsWith('git:.env', 'INVALID_REF', /git ignora/);
  rejectsWith('git:node_modules/x/README.md', 'INVALID_REF', /git ignora/);
});

test('ref mal formada, raiz ausente e arquivo inexistente têm código próprio', () => {
  rejectsWith('docs/spec.md', 'INVALID_REF', /formato desconhecido/);
  rejectsWith('git:docs/nao-existe.md', 'NOT_FOUND', /não existe/);
  const vault = process.env.VAULT_ROOT;
  delete process.env.VAULT_ROOT;
  try {
    rejectsWith('vault:nota.md', 'CONFIG_MISSING', /VAULT_ROOT/);
  } finally {
    if (vault !== undefined) process.env.VAULT_ROOT = vault;
  }
});

test('link simbólico para fora da raiz é recusado', (t) => {
  const link = path.join(root, 'docs', 'atalho.md');
  try {
    fs.symlinkSync(path.join(base, 'fora.md'), link);
  } catch {
    t.skip('sem permissão para criar symlink nesta máquina');
    return;
  }
  rejectsWith('git:docs/atalho.md', 'INVALID_REF', /link simbólico/);
});

test('ponteiro antigo de documento movido é redirecionado e avisa o caminho novo', () => {
  const moved = { 'SPEC-ANTIGA.md': 'docs/spec.md', 'SUMIU.md': 'docs/nao-existe.md', 'docs/spec.md': 'docs/outro.md' };
  const doc = readDocument('git:SPEC-ANTIGA.md', moved);
  assert.equal(doc.content, '# spec');
  assert.equal(doc.moved_to, 'git:docs/spec.md');
  assert.equal(readDocument('git:docs/spec.md', moved).moved_to, null, 'arquivo que existe não é redirecionado');
  assert.throws(() => readDocument('git:SUMIU.md', moved), (e: unknown) => e instanceof CoreError && e.code === 'NOT_FOUND');
  assert.throws(() => readDocument('vault:SPEC-ANTIGA.md', moved), (e: unknown) => e instanceof CoreError && (e.code === 'NOT_FOUND' || e.code === 'CONFIG_MISSING'), 'vault: não usa a lista de movidos');
});
