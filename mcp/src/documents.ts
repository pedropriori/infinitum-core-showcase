// read_document: carrega sob demanda um ponteiro 'git:<caminho>' (relativo a INFINITUM_ROOT) ou
// 'vault:<caminho>' (relativo a VAULT_ROOT).
//
// Contenção (o conteúdo lido vai para o contexto de um modelo, e um ponteiro pode vir de texto
// não confiável): (1) o caminho real, depois de resolver ".." e links simbólicos, precisa ficar
// dentro da raiz; (2) o arquivo não pode ser ignorado pelo git do repo que o contém — é assim que
// .env, node_modules e caches ficam de fora sem lista de nomes em código. Documento é o que se
// versiona; o que o git ignora não é documento.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { CoreError } from './harness/errors.ts';

// Teto de leitura por chamada: documentos maiores voltam cortados com truncated=true.
const MAX_DOC_BYTES = 200 * 1024;

const REF_RE = /^(git|vault):(.+)$/;
const ROOT_ENV = { git: 'INFINITUM_ROOT', vault: 'VAULT_ROOT' } as const;

function invalid(ref: string, why: string): CoreError {
  return new CoreError('INVALID_REF', `Ref '${ref}' recusada: ${why}`, "use 'git:<caminho relativo>' ou 'vault:<caminho relativo>' de um arquivo versionado.");
}

function isInside(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

// git check-ignore: 0 = ignorado, 1 = não ignorado, outro = não deu para saber (fora de repo, git ausente).
function gitIgnores(file: string): boolean {
  const res = spawnSync('git', ['check-ignore', '-q', '--', path.basename(file)], { cwd: path.dirname(file), encoding: 'utf8' });
  if (res.status === 0) return true;
  if (res.status === 1) return false;
  const detail = res.error ? res.error.message : res.stderr.trim();
  throw new CoreError('INVALID_REF', `Não deu para confirmar pelo git se '${file}' é versionável: ${detail || `saída ${res.status ?? 'nula'}`}.`);
}

// Documentos movidos de lugar ('caminho antigo' → 'caminho novo', relativos à raiz git): vêm de
// harness.config.json (documents.moved). Ponteiros antigos em registros do Core (decisões, eventos,
// sessões) são histórico e não se reescrevem; o redirecionamento é o que os mantém legíveis.
export type MovedDocs = Readonly<Record<string, string>>;

export interface ResolvedDoc {
  path: string;
  // ponteiro atual quando a ref era um caminho antigo
  movedTo: string | null;
}

// O hook pode fornecer a raiz derivada da config, sem alterar process.env.
export function resolveDocPath(ref: string, moved: MovedDocs, roots: { git?: string; vault?: string } = {}): ResolvedDoc {
  const match = REF_RE.exec(ref);
  const scheme = match?.[1];
  const rel = match?.[2];
  if ((scheme !== 'git' && scheme !== 'vault') || !rel) throw invalid(ref, "formato desconhecido.");
  if (path.isAbsolute(rel)) throw invalid(ref, 'caminho absoluto; o caminho é relativo à raiz.');

  const rootEnv = ROOT_ENV[scheme];
  const rootValue = roots[scheme] ?? process.env[rootEnv];
  if (!rootValue) throw new CoreError('CONFIG_MISSING', `${rootEnv} não configurada nesta máquina (config do cliente MCP).`, 'configure a raiz de documentos no cliente MCP ou rode o bootstrap da máquina.');
  let root: string;
  try {
    root = fs.realpathSync(rootValue);
  } catch (e) {
    throw new CoreError('CONFIG_MISSING', `Raiz ${rootEnv} '${rootValue}' indisponível: ${e instanceof Error ? e.message : String(e)}`, 'confira o caminho e o acesso à raiz de documentos na config do cliente MCP ou no bootstrap.');
  }

  const candidate = path.resolve(root, rel);
  if (!isInside(root, candidate)) throw invalid(ref, `sai da raiz ${rootEnv}.`);
  const target = scheme === 'git' ? moved[rel] : undefined;
  if (!fs.existsSync(candidate) && target !== undefined) {
    const current = `git:${target}`;
    return { path: resolveDocPath(current, {}, roots).path, movedTo: current };
  }
  if (!fs.existsSync(candidate)) throw new CoreError('NOT_FOUND', `Documento '${ref}' não existe (${candidate}).`);
  const real = fs.realpathSync(candidate);
  if (!isInside(root, real)) throw invalid(ref, `um link simbólico leva para fora da raiz ${rootEnv}.`);
  if (!fs.statSync(real).isFile()) throw invalid(ref, 'não é um arquivo.');
  if (gitIgnores(real)) throw invalid(ref, 'o git ignora este arquivo (segredo, dependência ou cache) — não é documento.');
  return { path: real, movedTo: null };
}

export interface DocumentRead {
  ref: string;
  moved_to: string | null;
  path: string;
  content: string;
  truncated: boolean;
  size_bytes: number;
}

export function readDocument(ref: string, moved: MovedDocs): DocumentRead {
  const { path: filePath, movedTo } = resolveDocPath(ref, moved);
  const buf = fs.readFileSync(filePath);
  return {
    ref,
    moved_to: movedTo,
    path: filePath,
    content: buf.subarray(0, MAX_DOC_BYTES).toString('utf8'),
    truncated: buf.length > MAX_DOC_BYTES,
    size_bytes: buf.length,
  };
}
