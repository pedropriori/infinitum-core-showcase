#!/usr/bin/env node
// Gera a navegação da wiki a partir do frontmatter; nunca edita páginas-fonte.
// Lê a zona wiki e grava em system.index_map e system.index, os dois pelo layout do vault.
import fs from 'node:fs';
import path from 'node:path';
import { generateWikiIndex, parseTags } from '../src/harness/wiki-index.ts';
import { indexFiles, loadVault, schemaPaths } from './wiki-support.ts';

const vault = loadVault();
const { tags: tagPath } = schemaPaths(vault);
if (!vault.exists(tagPath)) throw new Error(`[CONFIG_MISSING] vocabulário não encontrado em ${tagPath}`);

const pages = vault.walk(vault.layout.zone('wiki'), '.md');
const expected = generateWikiIndex(pages, parseTags(vault.read(tagPath)), vault.layout);
for (const [rel, content] of expected) {
  const full = path.join(vault.dir, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  if (!fs.existsSync(full) || fs.readFileSync(full, 'utf8').replace(/\r\n/g, '\n') !== content) fs.writeFileSync(full, content, 'utf8');
}
for (const page of indexFiles(vault)) {
  if (!expected.has(page.path)) fs.unlinkSync(path.join(vault.dir, page.path));
}
console.log(`wiki-index: ${expected.size} arquivo(s) gerado(s) em ${vault.dir}`);
