import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sourceVersion } from '../src/hook/version.ts';

test('release: identidade muda com conteúdo e nome, é estável por árvore e recusa junction', t => {
  const base = mkdtempSync(path.join(os.tmpdir(), 'capture-release-'));
  t.after(() => { rmSync(base, { recursive: true, force: true }); });
  const a = path.join(base, 'a'); const b = path.join(base, 'b');
  mkdirSync(a); mkdirSync(b);
  writeFileSync(path.join(a, 'one.ts'), 'first'); writeFileSync(path.join(a, 'two.ts'), 'second');
  writeFileSync(path.join(b, 'two.ts'), 'second'); writeFileSync(path.join(b, 'one.ts'), 'first');
  const initial = sourceVersion(a);
  assert.equal(initial, sourceVersion(b));
  writeFileSync(path.join(b, 'one.ts'), 'other');
  assert.notEqual(initial, sourceVersion(b));
  writeFileSync(path.join(b, 'one.ts'), 'first');
  renameSync(path.join(b, 'one.ts'), path.join(b, 'renamed.ts'));
  assert.notEqual(initial, sourceVersion(b));
  symlinkSync(b, path.join(a, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => sourceVersion(a), /HARNESS_VERSION_LINK/);
});
