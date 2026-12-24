import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { Q, QueryResult } from '../src/harness/domain.ts';
import { CoreError } from '../src/harness/errors.ts';
import { CONFIG_PATH, parseConfig } from '../src/hook/config.ts';
import { needsConstitution } from '../src/hook/hook.ts';
import { projectForCwd } from '../src/hook/store.ts';

interface ProjectRow { id: string; slug: string; root: string }
function projects(rows: ProjectRow[]): Q {
  return <R extends object>(sql: string, params?: unknown[]): Promise<QueryResult<R>> => {
    assert.match(sql, /paths->>\$1/);
    assert.deepEqual(params, ['test-machine']);
    // Stub da única consulta do resolvedor; sem banco e sem driver.
    return Promise.resolve({ rows: rows as unknown as R[], rowCount: rows.length });
  };
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
}

test('projectForCwd: caminho cadastrado prevalece, mais específico ganha e prefixo parcial não casa', async () => {
  const root = path.resolve(os.tmpdir(), 'hook-projects');
  const child = path.join(root, 'core');
  const q = projects([{ id: 'parent', slug: 'parent', root }, { id: 'core', slug: 'core', root: child }]);
  // Não existem no disco: prova que o caminho direto não invoca Git.
  assert.deepEqual(await projectForCwd(q, path.join(child, 'src'), 'test-machine'), { id: 'core', slug: 'core' });
  assert.deepEqual(await projectForCwd(q, `${child}-other`, 'test-machine'), { id: 'parent', slug: 'parent' });
  assert.deepEqual(await projectForCwd(q, root, 'test-machine'), { id: 'parent', slug: 'parent' });
  assert.equal(await projectForCwd(projects([]), '/absent', 'test-machine'), null);
  assert.equal(await projectForCwd(() => { throw new Error('não consultar sem máquina'); }, child, null), null);
});

test('projectForCwd: worktree externa real, subpasta, checkout principal e projeto desconhecido', async () => {
  const temp = mkdtempSync(path.join(os.tmpdir(), 'infinitum-hook-project-'));
  try {
    const main = path.join(temp, 'principal com espaço e ç');
    const linked = path.join(temp, 'worktree externa ç');
    mkdirSync(main);
    git(main, 'init');
    git(main, '-c', 'user.name=Hook Test', '-c', 'user.email=hook@example.invalid', 'commit', '--allow-empty', '-m', 'fixture');
    git(main, 'worktree', 'add', '--detach', linked);
    const nested = path.join(linked, 'nested', 'src');
    mkdirSync(nested, { recursive: true });
    const row = { id: 'core', slug: 'core', root: main };
    const q = projects([row]);
    assert.deepEqual(await projectForCwd(q, linked, 'test-machine'), { id: 'core', slug: 'core' });
    assert.deepEqual(await projectForCwd(q, nested, 'test-machine'), { id: 'core', slug: 'core' });
    assert.deepEqual(await projectForCwd(q, main, 'test-machine'), { id: 'core', slug: 'core' });
    assert.equal(await projectForCwd(projects([{ ...row, root: main + '-different' }]), linked, 'test-machine'), null);
    assert.equal(await projectForCwd(q, temp, 'test-machine'), null);
    const broken = path.join(temp, 'broken-worktree');
    mkdirSync(broken);
    writeFileSync(path.join(broken, '.git'), `gitdir: ${path.join(temp, 'missing-metadata')}\n`);
    await assert.rejects(projectForCwd(q, broken, 'test-machine'), (e: unknown) => e instanceof CoreError && e.code === 'CONFIG_MISSING');
    // Cadastro explícito da worktree continua prevalecendo sobre o fallback.
    assert.deepEqual(await projectForCwd(projects([row, { id: 'override', slug: 'override', root: linked }]), nested, 'test-machine'), { id: 'override', slug: 'override' });
    await assert.rejects(projectForCwd(q, path.join(temp, 'missing'), 'test-machine'), (e: unknown) => e instanceof CoreError && e.code === 'CONFIG_MISSING');
  } finally {
    // Diretório exclusivo de fixture criado acima, nunca um checkout do usuário.
    assert.ok(path.resolve(temp).startsWith(path.resolve(os.tmpdir()) + path.sep));
    rmSync(temp, { recursive: true, force: true });
  }
});

test('constituição: worktree externa reconhecida recebe as regras; pasta externa desconhecida não', () => {
  const config = parseConfig(readFileSync(CONFIG_PATH, 'utf8'));
  const external = path.join(os.tmpdir(), 'infinitum-external-worktree');
  assert.equal(needsConstitution(config, 'codex', external, external, true), true);
  assert.equal(needsConstitution(config, 'codex', external, external), false);
  assert.equal(needsConstitution(config, 'claude', external, external, true), false);
});
