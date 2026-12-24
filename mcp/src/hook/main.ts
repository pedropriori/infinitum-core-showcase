// CLI do infinitum-hook. Ponto de entrada fino em hooks/infinitum-hook.mjs.
//
//   infinitum-hook <cliente> <EventoNativo>          (stdin: JSON do cliente; stdout: JSON de resposta)
//   infinitum-hook install --client <cliente> [--dry-run]
//   infinitum-hook close <cliente> <conversa>        (worker destacado do session.end)
//   infinitum-hook version
//
// Um evento nunca derruba a sessão: erro → '{}' no stdout (sem decisão) e registro em errors.log.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { RENDERERS, normalize, type HookEvent, type HookResult } from './adapters.ts';
import { clientConfig, CORE_REPO_ROOT, loadConfig } from './config.ts';
import { closeConversation, logError, onCompact, onSessionEnd, onSessionStart, onToolAfter, onToolBefore, onTurnEnd, type HookContext } from './hook.ts';
import { install } from './install.ts';
import { onPromptSubmit } from './resume.ts';
import { StateStore } from './state.ts';
import { harnessVersion } from './version.ts';
import { captureHookResult, processCaptureConfig } from './capture-runtime.ts';

export const HOOK_ENTRY = path.join(CORE_REPO_ROOT, 'hooks', 'infinitum-hook.mjs');

function context(client: string): HookContext {
  const { raw, config } = loadConfig();
  return { config, configRaw: raw, version: harnessVersion(raw), store: new StateStore(config, client), entry: HOOK_ENTRY };
}

function readStdin(): unknown {
  const raw = readFileSync(0, 'utf8');
  return raw.trim() ? JSON.parse(raw) : {};
}

async function dispatch(ctx: HookContext, ev: HookEvent): Promise<HookResult> {
  switch (ev.event) {
    case 'session.start':
      return onSessionStart(ctx, ev);
    case 'tool.before':
      return onToolBefore(ctx, ev);
    case 'tool.after':
      return onToolAfter(ctx, ev);
    case 'turn.end':
      return onTurnEnd(ctx, ev);
    case 'context.compact':
      return onCompact(ctx, ev);
    case 'session.end':
      return onSessionEnd(ctx, ev);
    case 'prompt.submit':
      return onPromptSubmit(ctx, ev); // pausa longa; decide() escolhe o projeto na F3
  }
}

async function runEvent(client: string, native: string, captureConfig?: string): Promise<void> {
  let out = '{}';
  let ctx: HookContext | null = null;
  try {
    ctx = context(client);
    const render = RENDERERS[client];
    if (!render) throw new Error(`sem adaptador de saída para o cliente '${client}'`);
    const ev = normalize(client, clientConfig(ctx.config, client), native, readStdin());
    let result = await dispatch(ctx, ev);
    if (captureConfig && ['session.start', 'turn.end', 'session.end'].includes(ev.event)) {
      try { result = captureHookResult(captureConfig, ev, result, ctx.version); }
      catch (error) {
        const message = `[infinitum-capture] ${error instanceof Error ? error.message : String(error)}`;
        process.stderr.write(`${message}\n`);
        if (result.kind === 'context') result = { kind: 'context', text: `${result.text}\n\n${message}` };
      }
    }
    out = render(ev, result);
  } catch (e) {
    if (ctx) logError(ctx.config, `${client} ${native}`, e);
    else process.stderr.write(`[infinitum-hook] ${client} ${native}: ${e instanceof Error ? e.message : String(e)}\n`);
  }
  process.stdout.write(out);
}

async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  if (cmd === 'install') {
    const i = rest.indexOf('--client');
    const client = i >= 0 ? rest[i + 1] : undefined;
    if (!client) {
      process.stderr.write('uso: infinitum-hook install --client <cliente> [--dry-run]\n');
      return 2;
    }
    const dry = rest.includes('--dry-run');
    const plan = install(loadConfig().config, client, HOOK_ENTRY, dry);
    process.stdout.write(
      `${dry ? '[dry-run] ' : ''}${plan.file}: ${plan.removed} entrada(s) antigas removidas; ${plan.added.length} adicionadas (${plan.added.join(', ')})\n` +
        (dry ? plan.after : `backup em ${plan.file}.bak-infinitum-hook\n`)
    );
    return 0;
  }
  if (cmd === 'close') {
    const [client, conversationId] = rest;
    if (!client || !conversationId) return 2;
    const ctx = context(client);
    try {
      await closeConversation(ctx, client, conversationId);
    } catch (e) {
      logError(ctx.config, `close ${conversationId} (tenta de novo no próximo session.start)`, e);
    }
    return 0;
  }
  if (cmd === 'version') {
    process.stdout.write(context('claude').version + '\n');
    return 0;
  }
  const native = rest[0];
  if (!cmd || !native) {
    process.stderr.write('uso: infinitum-hook <cliente> <EventoNativo> | install --client <c> | close <c> <id> | version\n');
    return 0;
  }
  const captureIndex = rest.indexOf('--capture-config');
  const captureArgument = captureIndex < 0 ? undefined : rest[captureIndex + 1];
  if (captureIndex >= 0 && !captureArgument) throw new Error('[CAPTURE_CONFIG] Informe caminho absoluto após --capture-config.');
  const captureConfig = processCaptureConfig(cmd, captureArgument, process.env.INFINITUM_CAPTURE_CONFIG, process.env.INFINITUM_CAPTURE_CLIENT);
  await runEvent(cmd, native, captureConfig);
  return 0;
}

process.exitCode = await main(process.argv.slice(2));
