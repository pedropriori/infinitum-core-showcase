// `infinitum-hook install --client <nome>`: compila a config canônica para o arquivo do cliente
// (HARNESS-SPEC-v0.2 §3, adaptadores gerados). Idempotente: remove as entradas antigas da harness
// (session-gate.js, precompact-capture.js, infinitum-hook) e escreve as atuais; o resto do arquivo
// (plugins, permissões, hooks de terceiros) fica como está.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { z } from 'zod';
import { clientConfig, expandHome, type HarnessConfig } from './config.ts';

// Comandos que pertencem à harness — os de hoje e os que ela substitui.
const OWNED_COMMAND = /infinitum-hook|session-gate\.js|precompact-capture\.js/;

const HookCommand = z.looseObject({ type: z.string(), command: z.string().optional() });
const HookGroup = z.looseObject({ matcher: z.string().optional(), hooks: z.array(HookCommand) });
const Settings = z.looseObject({ hooks: z.record(z.string(), z.array(HookGroup)).optional() });
type HookGroup = z.infer<typeof HookGroup>;

export interface InstallPlan {
  file: string;
  before: string | null;
  after: string;
  removed: number;
  added: string[];
}

export function hookCommand(entry: string, client: string, native: string): string {
  return `node "${entry}" ${client} ${native}`;
}

export function planInstall(config: HarnessConfig, client: string, entry: string, current: string | null, file: string): InstallPlan {
  const cfg = clientConfig(config, client);
  const parsed = Settings.safeParse(current ? JSON.parse(current) : {});
  if (!parsed.success) throw new Error(`${file} fora da forma esperada: ${parsed.error.message}`);
  const settings = parsed.data;
  const hooks: Record<string, HookGroup[]> = {};

  let removed = 0;
  for (const [event, groups] of Object.entries(settings.hooks ?? {})) {
    const kept = groups
      .map((g) => {
        const own = g.hooks.filter((h) => OWNED_COMMAND.test(h.command ?? ''));
        removed += own.length;
        return { ...g, hooks: g.hooks.filter((h) => !own.includes(h)) };
      })
      .filter((g) => g.hooks.length > 0);
    if (kept.length) hooks[event] = kept;
  }

  const added: string[] = [];
  for (const [native, ev] of Object.entries(cfg.events)) {
    const group: HookGroup = {
      ...(ev.matcher ? { matcher: ev.matcher } : {}),
      hooks: [
        {
          type: 'command',
          command: hookCommand(entry, client, native),
          timeout: ev.timeout,
          ...(ev.context_limit !== undefined ? { additionalContextLimit: ev.context_limit } : {}),
        },
      ],
    };
    hooks[native] = [...(hooks[native] ?? []), group];
    added.push(`${native} → ${ev.canonical}`);
  }

  const after = JSON.stringify({ ...settings, hooks }, null, 2) + '\n';
  return { file, before: current, after, removed, added };
}

export function install(config: HarnessConfig, client: string, entry: string, dryRun: boolean): InstallPlan {
  const file = expandHome(clientConfig(config, client).settings_file);
  const current = existsSync(file) ? readFileSync(file, 'utf8') : null;
  const plan = planInstall(config, client, entry, current, file);
  if (!dryRun) {
    if (current !== null) writeFileSync(`${file}.bak-infinitum-hook`, current);
    writeFileSync(file, plan.after);
  }
  return plan;
}
