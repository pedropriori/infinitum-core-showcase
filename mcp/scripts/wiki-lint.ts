#!/usr/bin/env node
// wiki lint (MEMORY-SPEC §15): cada página das zonas de objetos (wiki, reports) contra o schema do tipo dela.
// Sem banco. Caminho das zonas: layout do vault (System/layout.yaml); o resto em harness.config.json → wiki.
//
// Rodar: cd systems/infinitum-core/mcp && npm run wiki-lint   (sai 1 se houver erro)
// Noutra cópia do vault (prévia): INFINITUM_VAULT=<pasta> npm run wiki-lint
import fs from 'node:fs';
import path from 'node:path';
import { lintBodyLinks, lintRawFrontmatter, lintVaultZones, lintWiki } from '../src/harness/wiki-lint.ts';
import { countIndexTokens, generateWikiIndex, lintWikiIndex, parseTags } from '../src/harness/wiki-index.ts';
import { indexFiles, loadVault, schemaPaths, zonesPresent } from './wiki-support.ts';

const vault = loadVault();
const { cfg, layout } = vault;
const paths = schemaPaths(vault);
const schemas = vault.walk(paths.types, '.yaml');
if (schemas.length === 0) throw new Error(`[CONFIG_MISSING] nenhum schema em ${paths.types} (layout.yaml → system.schema)`);
const pages = zonesPresent(vault, cfg.zones).flatMap((zone) => vault.walk(layout.zone(zone), '.md'));
const targets = zonesPresent(vault, cfg.relation_zones).flatMap((zone) => vault.walk(layout.zone(zone), '.md'));
// Original sem URL (original.pdf…) entra só pelo caminho: vale como evidência da página principal da pasta do item.
const otherPaths = cfg.zones.filter((z) => layout.has(z)).flatMap((zone) => vault.list(layout.zone(zone))).filter((p) => !p.endsWith('.md'));
// Camadas analíticas do Prism (01-fonte, 02-contexto) ficam na pasta do item; raw.md é texto fiel, sem frontmatter.
const rawLayers = [...new Set(zonesPresent(vault, cfg.evidence_zones).map((z) => layout.zone(z)))]
  .flatMap((dir) => vault.walk(dir, '.md'))
  .filter((f) => /(^|\/)(?:01-fonte|02-contexto)\.md$/.test(f.path));
if (!vault.exists(paths.tags)) throw new Error(`[CONFIG_MISSING] vocabulário não encontrado em ${paths.tags}`);
const tags = parseTags(vault.read(paths.tags));
const expectedIndex = generateWikiIndex(pages, tags, layout);
const liveDirs = Object.entries(layout.data.zones).filter(([key]) => key !== 'archive').map(([, dir]) => dir);
const livePages = liveDirs.flatMap((dir) => vault.walk(dir, '.md'));
const bytePaths = liveDirs.flatMap((dir) => vault.list(dir)).filter((file) => layout.isIgnoredByte(file));
// Alvo de link: todo arquivo do vault fora das pastas ocultas (.git, .obsidian), Archive incluído.
const allPaths = fs.readdirSync(vault.dir).filter((name) => !name.startsWith('.')).flatMap((name) => vault.list(name));
const now = new Date();
const asOf = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
const findings = [...lintWiki(schemas, pages, cfg, layout, new Set(tags), targets, otherPaths), ...lintRawFrontmatter(rawLayers), ...lintWikiIndex(expectedIndex, indexFiles(vault)), ...lintVaultZones(livePages, bytePaths, cfg, layout, asOf), ...lintBodyLinks(livePages, allPaths, cfg.zones, layout, {
  outsideExists: (rel) => fs.existsSync(path.join(vault.dir, rel)),
  skipDirs: [layout.system('log')],
})];
for (const [rel, content] of expectedIndex) console.log(`[TOKENS] ${rel}: ${countIndexTokens(content)} estimados (teto 2000)`);

for (const f of findings) {
  const where = f.line === null ? f.file : `${f.file}:${f.line}`;
  console.log(`[${f.level === 'error' ? 'ERRO' : 'AVISO'}] ${where} (${f.check}) ${f.message}`);
}
const errors = findings.filter((f) => f.level === 'error').length;
const zoneNames = cfg.zones.filter((z) => layout.has(z)).map((z) => layout.zone(z)).join('/');
console.log(`wiki lint: ${pages.length} arquivo(s) ${zoneNames} + ${rawLayers.length} camada(s) raw, ${errors} erro(s), ${findings.length - errors} aviso(s) — vault ${vault.dir}`);
process.exitCode = errors > 0 ? 1 : 0;
