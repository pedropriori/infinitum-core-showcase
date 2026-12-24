// Base dos scripts wiki-*: acha o vault (harness.config.json → wiki.vault_dir, ou INFINITUM_VAULT para rodar
// numa prévia), lê o layout dele e caminha pelas zonas. Caminho de zona só vem do layout.
import fs from 'node:fs';
import path from 'node:path';
import { INFINITUM_ROOT, loadConfig, type WikiConfig } from '../src/hook/config.ts';
import { parseLayout, type VaultLayout } from '../src/harness/vault-layout.ts';
import type { WikiFile } from '../src/harness/wiki-lint.ts';

export interface Vault {
  dir: string;
  cfg: WikiConfig;
  layout: VaultLayout;
  read(rel: string): string;
  exists(rel: string): boolean;
  walk(rel: string, ext: string): WikiFile[];
  list(rel: string): string[]; // caminhos de todos os arquivos, sem ler o conteúdo
}

export function loadVault(): Vault {
  const cfg = loadConfig().config.wiki;
  const dir = process.env.INFINITUM_VAULT ? path.resolve(process.env.INFINITUM_VAULT) : path.join(INFINITUM_ROOT, cfg.vault_dir);
  if (!fs.existsSync(dir)) throw new Error(`[CONFIG_MISSING] vault não encontrado em ${dir} (harness.config.json → wiki.vault_dir ou INFINITUM_VAULT)`);
  const layoutPath = path.join(dir, cfg.layout_file);
  if (!fs.existsSync(layoutPath)) throw new Error(`[CONFIG_MISSING] layout não encontrado em ${layoutPath} (harness.config.json → wiki.layout_file)`);
  const layout = parseLayout(fs.readFileSync(layoutPath, 'utf8'));
  const abs = (rel: string): string => path.join(dir, rel);
  const relOf = (full: string): string => path.relative(dir, full).split(path.sep).join('/').normalize('NFC');
  return {
    dir,
    cfg,
    layout,
    read: (rel) => fs.readFileSync(abs(rel), 'utf8'),
    exists: (rel) => fs.existsSync(abs(rel)),
    walk(rel, ext) {
      if (!fs.existsSync(abs(rel))) return [];
      if (fs.statSync(abs(rel)).isFile()) return rel.endsWith(ext) ? [{ path: rel, content: fs.readFileSync(abs(rel), 'utf8') }] : [];
      return fs
        .readdirSync(abs(rel), { recursive: true, withFileTypes: true })
        .filter((d) => d.isFile() && d.name.endsWith(ext) && !d.name.startsWith('.'))
        .map((d) => {
          const full = path.join(d.parentPath, d.name);
          return { path: relOf(full), content: fs.readFileSync(full, 'utf8') };
        });
    },
    list(rel) {
      if (!fs.existsSync(abs(rel))) return [];
      if (fs.statSync(abs(rel)).isFile()) return [rel];
      return fs
        .readdirSync(abs(rel), { recursive: true, withFileTypes: true })
        .filter((d) => d.isFile() && !d.name.startsWith('.'))
        .map((d) => relOf(path.join(d.parentPath, d.name)));
    },
  };
}

// Schema e vocabulário moram em layout.system.schema: types/*.yaml e tags.yaml.
export function schemaPaths(vault: Vault): { types: string; tags: string } {
  const schema = vault.layout.system('schema');
  return { types: `${schema}/types`, tags: `${schema}/tags.yaml` };
}

// Arquivos de índice que existem hoje (mapa + pasta gerada), para o lint comparar com o esperado.
export function indexFiles(vault: Vault): WikiFile[] {
  return [...vault.walk(vault.layout.system('index_map'), '.md'), ...vault.walk(vault.layout.system('index'), '.md')];
}

// Zonas do config que o layout não tem são relatadas e puladas (ex.: 'raw' depois que a evidência foi para a pasta do item).
export function zonesPresent(vault: Vault, keys: string[]): string[] {
  const missing = keys.filter((k) => !vault.layout.has(k));
  for (const k of missing) console.log(`[ZONA] '${k}' não está no layout; pulada`);
  return keys.filter((k) => vault.layout.has(k));
}
