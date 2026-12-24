import './helpers/env.ts';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { closePool } from '../src/db.ts';
import { buildBrief, loadBriefData } from '../src/harness/brief.ts';
import { CoreError } from '../src/harness/errors.ts';
import { projectContextRef } from '../src/harness/project-context.ts';
import { getPolicy } from '../src/harness/policy.ts';
import { createProject } from '../src/harness/projects.ts';
import { LAYOUT } from './helpers/layout.ts';
import { withRollback } from './helpers/tx.ts';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'infinitum-context-'));
const location = { vaultRoot: root, layoutFile: 'layout.yaml' };
execFileSync('git', ['init', '-q'], { cwd: root });
fs.writeFileSync(path.join(root, 'layout.yaml'), JSON.stringify(LAYOUT.data));
fs.writeFileSync(path.join(root, '.gitignore'), 'Contexts/ignorado/\n');
const previousVault = process.env.VAULT_ROOT;
process.env.VAULT_ROOT = root;
// buildBrief usa o layout_file real da harness; aqui é o mesmo layout, em fixture isolada.
fs.mkdirSync(path.join(root, 'System'));
fs.copyFileSync(path.join(root, 'layout.yaml'), path.join(root, 'System', 'layout.yaml'));

function page(slug: string, zone = 'Contexts'): string {
  const file = path.join(root, zone, slug, `${slug}.md`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, 'CONTEUDO_DO_CONTEXTO_NAO_ENTRA_NO_BRIEF');
  return file;
}

test.after(async () => {
  if (previousVault === undefined) delete process.env.VAULT_ROOT;
  else process.env.VAULT_ROOT = previousVault;
  await closePool();
  fs.rmSync(root, { recursive: true, force: true });
});

test('ponteiro só do slug pedido; entrada ausente não usa outro contexto', () => {
  page('projeto-a');
  page('projeto-b');
  assert.equal(projectContextRef('projeto-a', location), 'vault:Contexts/projeto-a/projeto-a.md');
  assert.equal(projectContextRef('sem-entrada', location), null);
  assert.equal(projectContextRef('infinitum-core', location), null, 'não herda o contexto infinitum');
});

test('zona vem do layout, relido após mudança; slug não pode escapar', () => {
  const layoutFile = 'layout-movido.yaml';
  fs.writeFileSync(path.join(root, layoutFile), JSON.stringify({ ...LAYOUT.data, zones: { ...LAYOUT.data.zones, contexts: 'Projetos' } }));
  page('projeto-a', 'Projetos');
  assert.equal(projectContextRef('projeto-a', { ...location, layoutFile }), 'vault:Projetos/projeto-a/projeto-a.md');
  fs.writeFileSync(path.join(root, layoutFile), JSON.stringify(LAYOUT.data));
  assert.equal(projectContextRef('projeto-a', { ...location, layoutFile }), 'vault:Contexts/projeto-a/projeto-a.md');
  assert.throws(() => projectContextRef('../projeto-a', location), (e: unknown) => e instanceof CoreError && e.code === 'INVALID_REF');
});

test('arquivo ignorado e diretório disfarçado de página são recusados', () => {
  page('ignorado');
  assert.throws(() => projectContextRef('ignorado', location), (e: unknown) => e instanceof CoreError && e.code === 'INVALID_REF');
  fs.mkdirSync(path.join(root, 'Contexts', 'diretorio', 'diretorio.md'), { recursive: true });
  assert.throws(() => projectContextRef('diretorio', location), (e: unknown) => e instanceof CoreError && e.code === 'INVALID_REF');
});

test('layout inválido ou ausente não é confundido com entrada ausente', () => {
  fs.writeFileSync(path.join(root, 'invalido.yaml'), 'zones: [');
  assert.throws(() => projectContextRef('projeto-a', { ...location, layoutFile: 'invalido.yaml' }),
    (e: unknown) => e instanceof CoreError && e.code === 'POLICY_INVALID' && e.hint !== null);
  assert.throws(() => projectContextRef('projeto-a', { ...location, layoutFile: 'ausente.yaml' }),
    (e: unknown) => e instanceof CoreError && e.code === 'NOT_FOUND');
  assert.throws(() => projectContextRef('projeto-a', { ...location, vaultRoot: path.join(root, 'raiz-ausente') }),
    (e: unknown) => e instanceof CoreError && e.code === 'CONFIG_MISSING' && e.hint !== null);
});

test('link simbólico para fora do vault é recusado também com raiz explícita', (t) => {
  const target = path.join(root, 'Contexts', 'atalho', 'atalho.md');
  fs.mkdirSync(path.dirname(target), { recursive: true });
  try {
    fs.symlinkSync(import.meta.filename, target);
  } catch (e) {
    if (e instanceof Error && 'code' in e && e.code === 'EPERM') {
      t.skip('máquina sem privilégio para symlink');
      return;
    }
    throw e;
  }
  assert.throws(() => projectContextRef('atalho', location), (e: unknown) => e instanceof CoreError && e.code === 'INVALID_REF');
});

test('brief inclui ponteiro sem conteúdo, sem duplicar cadastro nem alterar o projeto', () =>
  withRollback(async (ctx) => {
    const slug = 'teste-contexto-l8';
    const ref = `vault:Contexts/${slug}/${slug}.md`;
    page(slug);
    page('outro-contexto-l8');
    const project = await createProject({ ...ctx, conversation: { client: 'test', conversationId: 'l8-context', startedAt: new Date() } },
      { slug, name: 'Contexto L8', one_line: 'Teste de ponteiro' });
    const limits = await getPolicy(ctx.q, 'BRIEF_LIMITS', project.id);
    const data = await loadBriefData(ctx.q, slug, limits);
    assert.deepEqual(data.project.doc_pointers, [{ ref, title: 'contexto do projeto' }]);
    const brief = await buildBrief(ctx.q, slug);
    assert.ok(brief.text.includes(ref));
    assert.ok(!brief.text.includes('outro-contexto-l8'));
    assert.ok(!brief.text.includes('CONTEUDO_DO_CONTEXTO'));
    assert.ok(brief.tokens <= brief.max_tokens);
    const stored = await ctx.q<{ doc_pointers: unknown }>('SELECT doc_pointers FROM project WHERE id = $1', [project.id]);
    assert.deepEqual(stored.rows[0]?.doc_pointers, [], 'descoberta não persiste caminho');
    await ctx.q('UPDATE project SET doc_pointers = $1::jsonb WHERE id = $2', [JSON.stringify([{ ref, title: 'Título cadastrado' }]), project.id]);
    assert.deepEqual((await loadBriefData(ctx.q, slug, limits)).project.doc_pointers, [{ ref, title: 'Título cadastrado' }]);
    fs.unlinkSync(path.join(root, 'Contexts', slug, `${slug}.md`));
    await ctx.q('UPDATE project SET doc_pointers = $1::jsonb WHERE id = $2', ['[]', project.id]);
    assert.deepEqual((await loadBriefData(ctx.q, slug, limits)).project.doc_pointers, []);
  })
);

test('vault ou layout ausente não derruba o brief: aviso com código no lugar do ponteiro', () =>
  withRollback(async (ctx) => {
    const slug = 'teste-contexto-l8-aviso';
    page(slug);
    const project = await createProject({ ...ctx, conversation: { client: 'test', conversationId: 'l8-warning', startedAt: new Date() } },
      { slug, name: 'Contexto L8 aviso', one_line: 'Teste de aviso' });
    const limits = await getPolicy(ctx.q, 'BRIEF_LIMITS', project.id);
    const layout = path.join(root, 'System', 'layout.yaml');
    const saved = fs.readFileSync(layout);
    try {
      fs.unlinkSync(layout);
      const noLayout = await loadBriefData(ctx.q, slug, limits);
      assert.deepEqual(noLayout.project.doc_pointers, []);
      assert.match(noLayout.project.context_warning ?? '', /^indisponível \[NOT_FOUND\]/);
      assert.match((await buildBrief(ctx.q, slug)).text, /contexto do projeto: indisponível \[NOT_FOUND\]/);

      process.env.VAULT_ROOT = path.join(root, 'raiz-ausente');
      const noVault = await buildBrief(ctx.q, slug);
      assert.match(noVault.text, /contexto do projeto: indisponível \[CONFIG_MISSING\].* · confira o caminho/);
      assert.ok(noVault.tokens <= noVault.max_tokens);
    } finally {
      process.env.VAULT_ROOT = root;
      fs.writeFileSync(layout, saved);
    }
    const back = await loadBriefData(ctx.q, slug, limits);
    assert.equal(back.project.context_warning, null);
    assert.equal(back.project.doc_pointers[0]?.ref, `vault:Contexts/${slug}/${slug}.md`);
  })
);

test('MCP stdio descobre entrada criada depois do boot e read_document abre a mesma referência', async () => {
  const client = new Client({ name: 'l8-context-test', version: '0.0.0' });
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) if (value !== undefined) env[key] = value;
  const ref = 'vault:Contexts/infinitum-core/infinitum-core.md';
  const resultText = (result: CallToolResult): string => {
    assert.ok(!result.isError, JSON.stringify(result));
    return result.content.map((block) => block.type === 'text' ? block.text : '').join('\n');
  };
  const brief = async (): Promise<string> => resultText(await client.callTool({ name: 'get_context', arguments: { project_slug: 'infinitum-core' } }));
  try {
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [path.resolve(import.meta.dirname, '../src/index.ts')], env, stderr: 'pipe' }));
    assert.ok(!(await brief()).includes(ref));
    const file = page('infinitum-core');
    const withContext = await brief();
    assert.equal(withContext.split(ref).length - 1, 1);
    assert.ok(!withContext.includes('CONTEUDO_DO_CONTEXTO'));
    assert.ok(!withContext.includes('vault:Contexts/projeto-b/'));
    const read = resultText(await client.callTool({ name: 'read_document', arguments: { ref } }));
    assert.ok(read.includes('CONTEUDO_DO_CONTEXTO_NAO_ENTRA_NO_BRIEF'));
    fs.unlinkSync(file);
    assert.ok(!(await brief()).includes(ref), 'o processo não guarda ponteiro de entrada removida');
  } finally {
    await client.close();
  }
});
