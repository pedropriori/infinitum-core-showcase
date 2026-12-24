#!/usr/bin/env node
// harness lint (HARNESS-SPEC-v0.2 §8, §10.1): índice de instruções, ponteiros, estado em arquivo de
// instrução, playbooks e prosa. Sem banco. Regras em harness.config.json → lint.
//
// Rodar: cd systems/infinitum-core/mcp && npm run harness-lint   (sai 1 se houver erro)
import fs from 'node:fs';
import path from 'node:path';
import { INFINITUM_ROOT, loadConfig } from '../src/hook/config.ts';
import { runLint, type LintFile } from '../src/harness/lint.ts';

const cfg = loadConfig().config.lint;

function read(rel: string): LintFile {
  const abs = path.join(INFINITUM_ROOT, rel);
  return { path: rel, content: fs.existsSync(abs) ? fs.readFileSync(abs, 'utf8') : null };
}

function childInstructionFiles(): LintFile[] {
  const out: LintFile[] = [];
  for (const dir of cfg.child_dirs) {
    const abs = path.join(INFINITUM_ROOT, dir);
    if (!fs.existsSync(abs)) continue;
    for (const child of fs.readdirSync(abs, { withFileTypes: true })) {
      if (!child.isDirectory()) continue;
      for (const name of cfg.instruction_files) {
        const rel = path.posix.join(dir, child.name, name);
        if (fs.existsSync(path.join(INFINITUM_ROOT, rel))) out.push(read(rel));
      }
    }
  }
  return out;
}

const playbooksAbs = path.join(INFINITUM_ROOT, cfg.playbooks_dir);
const playbooksPresent = fs.existsSync(playbooksAbs)
  ? fs.readdirSync(playbooksAbs).filter((f) => f.endsWith('.md')).map((f) => f.slice(0, -3))
  : [];

const index = read(cfg.index_file);
const pointers = cfg.pointer_files.map(read);
const findings = runLint(
  {
    index,
    pointers,
    instructions: [index, ...pointers, ...childInstructionFiles()],
    playbooks: cfg.playbook_catalog.map((name) => read(path.posix.join(cfg.playbooks_dir, `${name}.md`))),
    playbooksPresent,
  },
  cfg
);

for (const f of findings) {
  const where = f.line === null ? f.file : `${f.file}:${f.line}`;
  console.log(`[${f.level === 'error' ? 'ERRO' : 'AVISO'}] ${where} (${f.check}) ${f.message}`);
}
const errors = findings.filter((f) => f.level === 'error').length;
const warnings = findings.length - errors;
console.log(`harness lint: ${errors} erro(s), ${warnings} aviso(s) — raiz ${INFINITUM_ROOT}`);
process.exitCode = errors > 0 ? 1 : 0;
