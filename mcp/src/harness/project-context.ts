// L8: o contexto do projeto é descoberto no layout, nunca persistido no Core.
// Só verifica a entrada; seu conteúdo continua exclusivo de read_document.
import fs from 'node:fs';
import path from 'node:path';
import { resolveDocPath } from '../documents.ts';
import { INFINITUM_ROOT, loadConfig } from '../hook/config.ts';
import { CoreError } from './errors.ts';
import { parseLayout } from './vault-layout.ts';

export interface ContextLocation {
  vaultRoot: string;
  layoutFile: string;
}

function configuredLocation(): ContextLocation {
  const { wiki } = loadConfig().config;
  return {
    vaultRoot: process.env.VAULT_ROOT ?? path.join(process.env.INFINITUM_ROOT ?? INFINITUM_ROOT, wiki.vault_dir),
    layoutFile: wiki.layout_file,
  };
}

export function projectContextRef(slug: string, location: ContextLocation = configuredLocation()): string | null {
  if (!/^[a-z0-9-]+$/.test(slug)) {
    throw new CoreError('INVALID_REF', `Slug '${slug}' não pode formar um ponteiro de contexto.`, 'use o slug do projeto no Core.');
  }
  const roots = { vault: location.vaultRoot };
  const layoutPath = resolveDocPath(`vault:${location.layoutFile}`, {}, roots).path;
  let contexts: string;
  try {
    contexts = parseLayout(fs.readFileSync(layoutPath, 'utf8')).zone('contexts');
  } catch (e) {
    throw new CoreError('POLICY_INVALID', `Layout do vault inválido: ${e instanceof Error ? e.message : String(e)}`, 'corrija zones.contexts e o schema de layout.yaml.');
  }
  const ref = `vault:${contexts}/${slug}/${slug}.md`;
  try {
    resolveDocPath(ref, {}, roots);
    return ref;
  } catch (e) {
    if (e instanceof CoreError && e.code === 'NOT_FOUND') return null;
    throw e;
  }
}
