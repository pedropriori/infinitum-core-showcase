// Prepara o banco local: aplica migrations/ em ordem como dono do schema e termina. Recusa banco que já
// tem o schema, para nunca reaplicar por cima; `--reset` apaga o schema public antes (só em localhost).
import '../src/env.ts';
import fs from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import { CORE_REPO_ROOT } from '../src/env.ts';

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} não definida: copie .env.example para .env na raiz do repo.`);
  return value;
}

const adminUrl = new URL(required('DATABASE_ADMIN_URL'));
const appUrl = new URL(required('DATABASE_URL'));
const accountId = required('INFINITUM_ACCOUNT_ID');
const reset = process.argv.includes('--reset');
if (!LOCAL_HOSTS.has(adminUrl.hostname)) throw new Error(`db:setup só roda em banco local; host recebido: ${adminUrl.hostname}.`);
if (!/^[0-9a-f-]{36}$/i.test(accountId)) throw new Error('INFINITUM_ACCOUNT_ID não é um uuid.');

const client = new pg.Client({ connectionString: adminUrl.toString() });
await client.connect();
try {
  if (reset) await client.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  const found = await client.query<{ present: boolean }>("SELECT to_regclass('public.account') IS NOT NULL AS present");
  if (found.rows[0]?.present) throw new Error('o banco já tem o schema. Para recriar do zero: npm run db:reset');

  const dir = path.join(CORE_REPO_ROOT, 'migrations');
  const password = decodeURIComponent(appUrl.password).replaceAll("'", "''");
  for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
    const sql = fs.readFileSync(path.join(dir, file), 'utf8').replaceAll('__ACCOUNT_ID__', accountId).replaceAll('__APP_PASSWORD__', password);
    await client.query(sql);
    console.log(`ok  ${file}`);
  }
} finally {
  await client.end();
}
