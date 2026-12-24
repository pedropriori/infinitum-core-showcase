// harness_version (HARNESS-SPEC-v0.2 §3): hash por conteúdo de AGENTS.md + playbooks + config + versão
// do MCP. Gravado em cada sessão, para comparar antes e depois de qualquer mudança na harness.
// Arquivo ausente entra como ausente (playbooks ainda não escritos mudam o hash quando chegarem).
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { CORE_REPO_ROOT, INFINITUM_ROOT } from './config.ts';

const PackageJson = z.looseObject({ version: z.string() });

// Ordem e paths relativos tornam a identidade independente da máquina e da ordem do FS.
// Falha explícita em links: uma release não pode depender de conteúdo externo ao src.
export function sourceVersion(root: string): string {
  const hash = createHash('sha256');
  const walk = (directory: string): void => {
    if (lstatSync(directory).isSymbolicLink()) throw new Error('[HARNESS_VERSION_LINK] Remova links do diretório de fontes antes de identificar a release.');
    for (const name of readdirSync(directory).sort()) {
      const target = path.join(directory, name);
      const info = lstatSync(target);
      if (info.isSymbolicLink()) throw new Error('[HARNESS_VERSION_LINK] Remova links das fontes antes de identificar a release.');
      if (info.isDirectory()) walk(target);
      else if (info.isFile()) {
        const relative = path.relative(root, target).split(path.sep).join('/');
        hash.update(`${relative}\0${info.size}\0`);
        hash.update(readFileSync(target));
      } else throw new Error('[HARNESS_VERSION_FILE] Entrada especial nas fontes; revise a release.');
    }
  };
  walk(root);
  return hash.digest('hex');
}

export function harnessVersion(configRaw: string): string {
  const h = createHash('sha256');
  const add = (label: string, content: string | null): void => {
    h.update(`${label}\0${content ?? '<ausente>'}\0`);
  };
  const read = (p: string): string | null => (existsSync(p) ? readFileSync(p, 'utf8') : null);

  add('harness.config.json', configRaw);
  add('AGENTS.md', read(path.join(INFINITUM_ROOT, 'AGENTS.md')));
  const playbooks = path.join(INFINITUM_ROOT, 'playbooks');
  if (existsSync(playbooks)) {
    for (const f of readdirSync(playbooks).filter((n) => n.endsWith('.md')).sort()) {
      add(`playbooks/${f}`, read(path.join(playbooks, f)));
    }
  }
  const pkg = PackageJson.safeParse(JSON.parse(read(path.join(CORE_REPO_ROOT, 'mcp', 'package.json')) ?? '{}'));
  add('mcp', pkg.success ? pkg.data.version : null);
  add('mcp/src', sourceVersion(path.join(CORE_REPO_ROOT, 'mcp', 'src')));
  add('hooks/infinitum-hook.mjs', read(path.join(CORE_REPO_ROOT, 'hooks', 'infinitum-hook.mjs')));
  return h.digest('hex').slice(0, 12);
}
