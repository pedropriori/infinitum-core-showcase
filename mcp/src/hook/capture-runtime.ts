// Ativação só por caminho explícito; nenhum fallback LOCALAPPDATA ou configuração instalada.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { CaptureStorage, storagePolicySchema, pilotPolicySchema } from './capture-storage.ts';
import type { HookEvent, HookResult } from './adapters.ts';

export const captureRuntimeSchema = z.object({ root: z.string(), machine: z.string().min(1), protected_roots: z.array(z.string()).min(1), policy: storagePolicySchema, pilot: pilotPolicySchema }).strict();
// O launcher limita a ativação ao processo filho; configuração global não é alterada.
export function captureConfigPath(argument: string | undefined, environment: string | undefined): string | undefined {
  if (argument && environment && argument !== environment) throw new Error('[CAPTURE_CONFIG] Argumento e ambiente apontam configurações diferentes; escolha um único piloto.');
  const selected = argument ?? environment;
  if (selected !== undefined && (!selected || !path.isAbsolute(selected))) throw new Error('[CAPTURE_CONFIG] Configuração de captura precisa ser caminho absoluto não vazio.');
  return selected;
}
export function processCaptureConfig(client: string, argument: string | undefined, environment: string | undefined, selectedClient: string | undefined): string | undefined {
  if (environment !== undefined && selectedClient !== 'claude' && selectedClient !== 'codex') throw new Error('[CAPTURE_CLIENT] Ativação por processo exige INFINITUM_CAPTURE_CLIENT=claude|codex.');
  if (environment !== undefined && client !== selectedClient) {
    if (argument !== undefined) throw new Error('[CAPTURE_CLIENT] Cliente filho fora do launcher não pode trocar a configuração.');
    return undefined;
  }
  return captureConfigPath(argument, environment);
}
export function configuredCapture(configPath: string) {
  if (!path.isAbsolute(configPath)) throw new Error('[CAPTURE_CONFIG] Caminho de configuração precisa ser absoluto.');
  const raw: unknown = JSON.parse(readFileSync(configPath, 'utf8'));
  const config = captureRuntimeSchema.parse(raw);
  return { config, storage: new CaptureStorage(config) };
}
export function captureHookResult(configPath: string, event: HookEvent, result: HookResult, harnessVersion: string): HookResult {
  const { storage, config } = configuredCapture(configPath);
  const client = event.client === 'claude' ? 'claude-code' : event.client === 'codex' ? 'codex' : null;
  if (!client) throw new Error('[CAPTURE_CLIENT] Cliente não validado; não iniciar captura.');
  try {
  if (path.resolve(event.cwd) !== path.resolve(config.pilot.cwd)) throw new Error('[CAPTURE_SCOPE] cwd fora do piloto; use o diretório aprovado.');
  if (event.event === 'session.start') {
    if (result.kind !== 'context') throw new Error('[CAPTURE_BOOT] Hook não produziu contexto; boot não preservado.');
    storage.preserveBoot({ client, machine: config.machine, conversation_id: event.conversationId, harness_version: harnessVersion }, result.text, event.source === 'startup');
  }
  if (event.event === 'turn.end' || event.event === 'session.end') {
    storage.assertPilotConversation(client, event.conversationId);
    if (!event.transcriptPath) throw new Error('[CAPTURE_SOURCE] Cliente não informou transcript_path; coleta não realizada.');
    storage.collect(client, { path: event.transcriptPath, machine: config.machine });
  }
  storage.verify();
  return result;
  } catch (error) { storage.recordFailure(error); throw error; }
}
