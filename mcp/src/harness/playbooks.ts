// Playbooks servidos como MCP resources (HARNESS-SPEC-v0.2 §10.1, §10.4): markdown em
// <INFINITUM_ROOT>/playbooks/<nome>.md, versionado no repo raiz. Os erros de G7/G8 apontam para cá.
import fs from 'node:fs';
import path from 'node:path';
import { CoreError } from './errors.ts';

// Só nome simples: sem barra nem ponto, então não há como sair da pasta de playbooks.
const NAME_RE = /^[a-z0-9-]+$/;

function playbooksDir(): string {
  const root = process.env.INFINITUM_ROOT;
  if (!root) {
    throw new CoreError('CONFIG_MISSING', 'INFINITUM_ROOT não configurada — playbooks moram em <INFINITUM_ROOT>/playbooks.');
  }
  return path.join(root, 'playbooks');
}

export function listPlaybooks(): string[] {
  const dir = playbooksDir();
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.md') && NAME_RE.test(f.slice(0, -3)))
    .map((f) => f.slice(0, -3))
    .sort();
}

export function readPlaybook(name: string): string {
  if (!NAME_RE.test(name)) throw new CoreError('INVALID_REF', `Nome de playbook inválido: '${name}' (só [a-z0-9-]).`);
  const file = path.join(playbooksDir(), `${name}.md`);
  if (!fs.existsSync(file)) {
    const available = listPlaybooks();
    throw new CoreError(
      'NOT_FOUND',
      `Playbook '${name}' não existe ainda (${file}). Disponíveis: ${available.join(', ') || 'nenhum'}.`
    );
  }
  return fs.readFileSync(file, 'utf8');
}
