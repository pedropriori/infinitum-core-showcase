// Orçamento do brief (HARNESS-SPEC-v0.2 §4.5): o brief de TODO projeto cabe em BRIEF_MAX_TOKENS.
// Lê o banco de verdade (só leitura). Rodar: npm test (em mcp/).
import './helpers/env.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { closePool, query } from '../src/db.ts';
import { buildBrief } from '../src/harness/brief.ts';
import { getPolicy } from '../src/harness/policy.ts';

test.after(() => closePool());

test('brief de todo projeto fica dentro de BRIEF_MAX_TOKENS', async () => {
  const projects = await query<{ slug: string }>(`SELECT slug FROM project ORDER BY slug`);
  assert.ok(projects.rows.length > 0, 'nenhum projeto visível — RLS/account errado?');
  const max = await getPolicy(query, 'BRIEF_MAX_TOKENS', null);
  const report: string[] = [];
  for (const { slug } of projects.rows) {
    const brief = await buildBrief(query, slug);
    report.push(`${slug}: ${brief.tokens}`);
    assert.ok(brief.tokens <= max, `brief de '${slug}' tem ~${brief.tokens} tokens, teto ${max}:\n${brief.text}`);
    assert.equal(brief.max_tokens, max);
  }
  console.log(`brief (tokens estimados, teto ${max}) — ${report.join(' · ')}`);
});
