// Carrega .env (segredos: DATABASE_URL, INFINITUM_ACCOUNT_ID — nunca no mcp.json do
// cliente). Importado primeiro pelos pontos de entrada (servidor, scripts, testes): em ESM os
// imports avaliam na ordem, então o ambiente está pronto antes de qualquer módulo que o leia.
// O mcp.json de cada cliente só declara identidade (INFINITUM_ACTOR_NAME/MACHINE) e caminhos
// (INFINITUM_ROOT/VAULT_ROOT).
import path from 'node:path';
import dotenv from 'dotenv';

export const CORE_REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');

dotenv.config({ path: path.join(CORE_REPO_ROOT, '.env'), quiet: true });
// Relativo vale a partir da raiz do repo, para o .env.example funcionar em qualquer máquina.
if (process.env.INFINITUM_ROOT) process.env.INFINITUM_ROOT = path.resolve(CORE_REPO_ROOT, process.env.INFINITUM_ROOT);
