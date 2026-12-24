#!/usr/bin/env node
// Confere que uma revisão só de formato preservou texto e destinos de link de uma página da zona wiki.
// A zona vem do layout do vault (System/layout.yaml).
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { checkWikiFormat } from '../src/harness/wiki-format-check.ts';
import { loadVault } from './wiki-support.ts';

const vault = loadVault();
const wiki = vault.layout.zone('wiki');
const [revision, page] = process.argv.slice(2);
if (!revision || !page || revision.startsWith('-') || path.isAbsolute(page) || page.includes('..') || !page.startsWith(`${wiki}/`) || !page.endsWith('.md')) {
  throw new Error(`[USAGE] npm run wiki-format-check -- <revisão-base> ${wiki}/<pasta>/<nota>.md`);
}
const file = path.resolve(vault.dir, page);
if (!file.startsWith(`${path.resolve(vault.dir)}${path.sep}`)) throw new Error(`[INVALID_PATH] fora do vault: ${page}`);
const before = execFileSync('git', ['-c', `safe.directory=${vault.dir.replace(/\\/gu, '/')}`, '-C', vault.dir, 'show', `${revision}:${page}`], { encoding: 'utf8' });
const after = fs.readFileSync(file, 'utf8');
const wikiFiles = new Set(vault.walk(wiki, '.md').map((f) => f.path));
const result = checkWikiFormat(before, after, page, wikiFiles, (relative) => {
  const target = path.resolve(vault.dir, relative);
  return target.startsWith(`${path.resolve(vault.dir)}${path.sep}`) && fs.existsSync(target) && fs.statSync(target).isFile();
});
console.log(JSON.stringify({ page, revision, ...result }, null, 2));
process.exitCode = result.textPreserved && result.removedDestinations.length === 0 && result.addedDestinations.length === 0 && result.missingLocalLinks.length === 0 && result.unsupportedLinks.length === 0 ? 0 : 1;
