// Contrato MCP pelo protocolo de verdade: sobe src/index.ts por stdio com um cliente MCP v2 e
// confere o que um host vê — tools, schemas estritos, annotations, instruções, erros com código,
// resources. Só leitura e recusas: nenhuma chamada aqui grava no Core.
import './helpers/env.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { DECISION_STATUSES, TASK_KINDS, TASK_MODEL_EFFORTS } from '../src/harness/domain.ts';

const MCP_DIR = path.resolve(import.meta.dirname, '..');
const client = new Client({ name: 'protocol-test', version: '0.0.0' });

function text(r: CallToolResult): string {
  return r.content.map((c) => (c.type === 'text' ? c.text : '')).join('\n');
}

async function call(name: string, args: Record<string, unknown>): Promise<CallToolResult> {
  return client.callTool({ name, arguments: args });
}

// O JSON da tool passa por um schema zod: o teste confere a forma, não confia nela.
function parse<S extends z.ZodType>(schema: S, r: CallToolResult): z.infer<S> {
  assert.ok(!r.isError, text(r));
  return schema.parse(JSON.parse(text(r)));
}

const Id = z.object({ id: z.string() });

before(async () => {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
  env.INFINITUM_ROOT = path.resolve(MCP_DIR, '..', 'examples', 'workspace');
  await client.connect(
    new StdioClientTransport({ command: process.execPath, args: [path.join(MCP_DIR, 'src', 'index.ts')], env, stderr: 'pipe' })
  );
});

after(() => client.close());

test('anuncia as tools com input estrito e annotations', async () => {
  const { tools } = await client.listTools();
  const names = tools.map((t) => t.name);
  for (const n of ['whoami', 'get_context', 'checkpoint', 'record_session', 'read_task', 'read_decision', 'list_decisions', 'read_session', 'list_sessions', 'read_document', 'triage_capture']) {
    assert.ok(names.includes(n), `tool ${n} registrada`);
  }
  for (const t of tools) {
    assert.equal(t.inputSchema.additionalProperties, false, `${t.name}: inputSchema estrito`);
    assert.equal(typeof t.annotations?.readOnlyHint, 'boolean', `${t.name}: tem readOnlyHint`);
    assert.equal(t.annotations?.openWorldHint, false, `${t.name}: openWorldHint false`);
    assert.ok('verbose' in (t.inputSchema.properties ?? {}), `${t.name}: aceita verbose`);
  }
  const readOnly = new Set(tools.filter((t) => t.annotations?.readOnlyHint).map((t) => t.name));
  for (const n of ['whoami', 'get_context', 'list_tasks', 'read_task', 'read_decision', 'list_decisions', 'read_document', 'need_human', 'read_story', 'list_stories']) assert.ok(readOnly.has(n), `${n} é leitura`);
  for (const n of ['create_task', 'checkpoint', 'claim_task', 'release_task', 'update_task', 'update_project', 'create_project', 'move_task', 'triage_capture', 'create_story', 'update_story']) assert.ok(!readOnly.has(n), `${n} escreve`);

  const createTask = tools.find((t) => t.name === 'create_task');
  const kind = createTask?.inputSchema.properties?.kind as { enum?: unknown } | undefined;
  assert.deepEqual(kind?.enum, [...TASK_KINDS], 'enum de kind vem de domain.ts');
  const decisions = tools.find((t) => t.name === 'list_decisions');
  const status = decisions?.inputSchema.properties?.status as { enum?: unknown } | undefined;
  assert.deepEqual(status?.enum, [...DECISION_STATUSES], 'enum de decisões vem de domain.ts');
});

test('decisões pelo MCP: escopo, teto, detalhe e recusas de input', async () => {
  const item = z.object({ id: z.string(), title: z.string(), status: z.enum(DECISION_STATUSES), project_slug: z.string().nullable(), decided_at: z.string().nullable() });
  const schema = z.object({ total: z.number(), shown: z.number(), items: z.array(item) });
  const list = parse(schema, await call('list_decisions', { status: 'decided', limit: 1 }));
  assert.equal(list.shown, 1);
  assert.ok(list.total > list.shown);
  const first = list.items[0];
  assert.ok(first);
  assert.equal(first.project_slug, null);
  const detail = parse(item.extend({ body: z.string(), proposed_by: z.string(), decided_by: z.string().nullable(), supersedes: z.string().nullable(), created_at: z.string() }),
    await call('read_decision', { decision_id: first.id }));
  assert.equal(detail.id, first.id);
  const scoped = parse(schema, await call('list_decisions', { project_slug: 'infinitum-core' }));
  assert.ok(scoped.items.every((d) => d.project_slug === null || d.project_slug === 'infinitum-core'));
  assert.match(text(await call('read_decision', { decision_id: '00000000-0000-4000-8000-000000000000' })), /^\[NOT_FOUND\]/);
  assert.match(text(await call('list_decisions', { project_slug: 'nao-existe' })), /^\[NOT_FOUND\]/);
  for (const args of [{ limit: 0 }, { limit: 201 }, { status: 'invalido' }, { extra: true }]) {
    assert.equal((await call('list_decisions', args)).isError, true);
  }
  for (const args of [{ decision_id: 'invalido' }, { decision_id: first.id, extra: true }]) {
    assert.equal((await call('read_decision', args)).isError, true);
  }
});

test('histórias pelo MCP: descrição diz que não é user story, lista com teto, recusas de input', async () => {
  const { tools } = await client.listTools();
  for (const n of ['create_story', 'update_story', 'read_story', 'list_stories']) {
    assert.match(tools.find((t) => t.name === n)?.description ?? '', /não é a user story do Scrum/, `${n} explica o que é história`);
  }
  const createTask = tools.find((t) => t.name === 'create_task');
  for (const field of ['story_id', 'write_scope', 'model_profile', 'model_effort']) assert.ok(createTask?.inputSchema.properties?.[field], `create_task aceita ${field}`);
  const effort = createTask?.inputSchema.properties?.model_effort as { enum?: unknown } | undefined;
  assert.deepEqual(effort?.enum, [...TASK_MODEL_EFFORTS], 'esforço vem de domain.ts (com max da 012)');
  const checkpoint = tools.find((t) => t.name === 'checkpoint');
  const updates = checkpoint?.inputSchema.properties?.task_updates as { items?: { properties?: Record<string, unknown> } } | undefined;
  assert.ok(updates?.items?.properties?.story_id, 'checkpoint.task_updates aceita story_id');

  const list = parse(z.object({ total: z.number(), shown: z.number(), items: z.array(z.looseObject({ id: z.string() })) }), await call('list_stories', { project_slug: 'infinitum-core', limit: 1 }));
  assert.ok(list.shown <= 1 && list.total >= list.shown);
  assert.match(text(await call('read_story', { story_id: '00000000-0000-4000-8000-000000000000' })), /^\[NOT_FOUND\] História.*\nsugestão: use list_stories/);
  assert.match(text(await call('list_stories', { project_slug: 'nao-existe' })), /^\[NOT_FOUND\]/);
  for (const args of [{ limit: 0 }, { status: 'invalido' }, { extra: true }]) assert.equal((await call('list_stories', args)).isError, true);
  assert.equal((await call('create_story', { title: 'x', done_when: 'y', status: 'done' })).isError, true, 'história não nasce fechada');
  assert.equal((await call('update_story', { story_id: '00000000-0000-4000-8000-000000000000', extra: 1 })).isError, true);
});

test('manda instruções e a versão do package.json', () => {
  assert.match(client.getInstructions() ?? '', /Situação de um projeto: get_context\(slug\)/);
  assert.match(client.getInstructions() ?? '', /Estado compartilhado entre agentes/);
  assert.match(client.getInstructions() ?? '', /Antes de parar, grave checkpoint/);
  assert.match(client.getInstructions() ?? '', /AMBIGUOUS_ID/);
  assert.match(client.getServerVersion()?.version ?? '', /^\d+\.\d+\.\d+$/);
});

test('record_session anuncia conversation_id opcional e recusa ID vazio', async () => {
  const { tools } = await client.listTools();
  const alias = tools.find((tool) => tool.name === 'record_session');
  assert.ok(alias);
  assert.ok(alias.inputSchema.properties);
  assert.ok(alias.inputSchema.required);
  assert.ok(alias.annotations);
  const id = alias.inputSchema.properties.conversation_id as { type?: unknown; minLength?: unknown } | undefined;
  assert.ok(id);
  assert.equal(id.type, 'string');
  assert.equal(id.minLength, 1);
  assert.ok(!alias.inputSchema.required.includes('conversation_id'), 'v1 sem ID permanece válido');
  assert.equal(alias.annotations.readOnlyHint, false);
  assert.equal(alias.annotations.idempotentHint, true);
  assert.match(alias.description ?? '', /processo MCP/);
  assert.equal((await call('record_session', { summary: 's', left_off: 'l', conversation_id: '' })).isError, true);
});

test('get_context devolve o brief em texto', async () => {
  const r = await call('get_context', { project_slug: 'infinitum-core' });
  assert.ok(!r.isError, text(r));
  assert.match(text(r), /^# brief · infinitum-core/);
});

test('recusas vêm com código e sugestão', async () => {
  const unknown = await call('get_context', { project_slug: 'infinitum-core', extra: 1 });
  assert.equal(unknown.isError, true, 'campo desconhecido é recusado');

  const missing = await call('get_context', { project_slug: 'nao-existe' });
  assert.equal(missing.isError, true);
  assert.match(text(missing), /^\[NOT_FOUND\] Projeto 'nao-existe'/);
  assert.match(text(missing), /sugestão: use whoami/);

  const cp = await call('checkpoint', { outcome: 'partial', open_questions: [''], notes_ref: 'solto.md' });
  assert.match(text(cp), /^\[GATE_REJECTED\] G8 checkpoint/);
  assert.match(text(cp), /playbook\/checkpoint/);

  const ct = await call('create_task', { project_slug: 'infinitum-core', kind: 'build', title: 'x'.repeat(90), why: 'w', next_action: 'n' });
  assert.match(text(ct), /^\[GATE_REJECTED\] G7 DoR/);
  assert.match(text(ct), /done_when/);

  const noKind = await call('create_task', { project_slug: 'infinitum-core', title: 'Sem kind', why: 'w', next_action: 'n' });
  assert.equal(noKind.isError, true, 'create_task sem kind recusada pelo schema');

  // Task inexistente é recusada com código; motivo vazio falha no schema.
  const ghost = '00000000-0000-4000-8000-000000000000';
  assert.match(text(await call('release_task', { task_id: ghost, reason: 'teste' })), /^\[NOT_FOUND\] Task.*\nsugestão: use list_tasks/);
  assert.equal((await call('release_task', { task_id: ghost, reason: '   ' })).isError, true, 'release_task sem motivo recusada pelo schema');
  assert.match(text(await call('claim_task', { task_id: ghost, take_over: true })), /^\[NOT_FOUND\] Task.*\nsugestão: use list_tasks/);

  const ignored = path.join(MCP_DIR, '..', 'examples', 'workspace', '.env');
  fs.writeFileSync(ignored, 'SEGREDO=1');
  let doc: CallToolResult;
  try {
    doc = await call('read_document', { ref: 'git:.env' });
  } finally {
    fs.rmSync(ignored);
  }
  assert.match(text(doc), /^\[INVALID_REF\]/, '.env nunca sai pelo read_document');
  const up = await call('read_document', { ref: 'git:../fora.md' });
  assert.match(text(up), /^\[INVALID_REF\].*sai da raiz/);
});

test('leituras: list_tasks em linhas com total; read_task compacto e em lote; list_sessions pagina', async () => {
  const lines = text(await call('list_tasks', { project_slug: 'infinitum-core', status: 'open', limit: 2 })).split('\n');
  assert.match(lines[0] ?? '', /^tasks open: [12] de \d+/);
  const first = lines[1]?.split(' ')[0] ?? '';
  assert.match(lines[1] ?? '', /^[0-9a-f]{8} p[123] \S+ \S+ /, 'linha começa pelo id de 8');
  const verbose = parse(
    z.object({ total: z.number(), shown: z.number(), items: z.array(z.looseObject({ id: z.string(), lane: z.string().nullable() })) }),
    await call('list_tasks', { project_slug: 'infinitum-core', status: ['open'], limit: 2, verbose: true })
  );
  assert.ok(verbose.shown <= 2 && !('body' in (verbose.items[0] ?? {})));
  assert.equal((await call('list_tasks', { project_slug: 'infinitum-core', status: 'aberta' })).isError, true);

  const task = parse(z.looseObject({ next_action: z.string().nullable(), sessions: z.array(z.unknown()), sessions_total: z.number() }), await call('read_task', { task_id: first }));
  assert.ok(task.sessions.length <= 3);
  assert.ok(!('outcome' in task) && !('created_at' in task), 'outcome e datas só com fields');
  const second = lines[2]?.split(' ')[0] ?? first;
  const batch = parse(z.object({ tasks: z.array(Id.loose()) }), await call('read_task', { task_ids: [first, second] }));
  assert.equal(batch.tasks[0]?.id, first);
  assert.equal((await call('read_task', { task_ids: Array.from({ length: 11 }, () => first) })).isError, true, 'mais de 10 recusado pelo schema');
  assert.match(text(await call('read_task', {})), /^\[INVALID_FIELD\]/);

  const sessions = parse(z.array(Id.loose()), await call('list_sessions', { project_slug: 'infinitum-core', limit: 2 }));
  assert.equal(sessions.length, 2);
  const s0 = sessions[0];
  assert.ok(s0);
  assert.equal(parse(Id.loose(), await call('read_session', { session_id: s0.id })).id, s0.id);
});

test('id curto: prefixo de 8 resolve, a resposta usa 8 e verbose devolve o UUID', async () => {
  const list = parse(
    z.object({ items: z.array(z.looseObject({ id: z.string() })) }),
    await call('list_tasks', { project_slug: 'infinitum-core', status: 'open', limit: 1, verbose: true })
  );
  const full = list.items[0]?.id ?? '';
  assert.match(full, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  const short = full.slice(0, 8);
  assert.equal(parse(Id.loose(), await call('read_task', { task_id: short })).id, short);
  assert.equal(parse(Id.loose(), await call('read_task', { task_id: short, verbose: true })).id, full);
  assert.match(text(await call('read_task', { task_id: 'fffffff0' })), /^\[NOT_FOUND\] Task 'fffffff0'/);
  assert.equal((await call('read_task', { task_id: 'abc' })).isError, true, 'menos de 8 hex é recusado pelo schema');
  assert.equal((await call('read_task', { task_id: `${short}-zz` })).isError, true, 'não-hex é recusado pelo schema');
});

test('playbooks como resource; nome com ../ recusado', async () => {
  const templates = await client.listResourceTemplates();
  assert.ok(templates.resourceTemplates.some((t) => t.uriTemplate === 'infinitum://playbook/{name}'));
  await assert.rejects(client.readResource({ uri: 'infinitum://playbook/../CLAUDE' }));
});
