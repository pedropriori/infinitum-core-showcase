#!/usr/bin/env node
// Infinitum Echo — cliente de desktop. Um script para Windows e Mac (Node nos
// dois); nada de máquina em código: só lê ECHO_URL e ECHO_TOKEN do
// .env (gitignored).
//
//   node capture.js "uma ideia pro creator"
//   node capture.js https://exemplo.com/artigo
//   node capture.js ./print.png            (arquivo → R2)
//   node capture.js ./audio.m4a "contexto opcional"
//   echo "texto" | node capture.js         (stdin)
//
// Dica: um alias `capture` no shell (ver README) e isso vira `capture "ideia"`.

import { readFileSync, existsSync, statSync } from 'node:fs';
import { basename, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
loadDotEnv(resolve(here, '..', '.env'));

const ECHO_URL = process.env.ECHO_URL;
const ECHO_TOKEN = process.env.ECHO_TOKEN;
if (!ECHO_URL || !ECHO_TOKEN) {
  console.error('ECHO_URL e ECHO_TOKEN precisam estar em .env (ver echo/README.md).');
  process.exit(2);
}

const args = process.argv.slice(2);
let input = args[0];
if (!input && !process.stdin.isTTY) input = readFileSync(0, 'utf8').trim();
if (!input) {
  console.error('uso: capture <texto | url | caminho-de-arquivo> [texto extra]');
  process.exit(2);
}

const endpoint = ECHO_URL.replace(/\/+$/, '') + '/capture';
const headers = { authorization: `Bearer ${ECHO_TOKEN}` };
const client_ts = new Date().toISOString();

let res;
if (existsSync(input) && statSync(input).isFile()) {
  const form = new FormData();
  form.set('file', new Blob([readFileSync(input)]), basename(input));
  if (args[1]) form.set('text', args.slice(1).join(' '));
  form.set('client_ts', client_ts);
  res = await fetch(endpoint, { method: 'POST', headers, body: form });
} else {
  const text = args.join(' ');
  res = await fetch(endpoint, {
    method: 'POST',
    headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify({ text, client_ts }),
  });
}

const body = await res.json().catch(() => ({}));
if (!res.ok) {
  console.error(`falhou (${res.status}):`, body.error || body, body.detail || '');
  process.exit(1);
}
console.log(`capturado ${body.kind} ${body.id}${body.object_ref ? ' → ' + body.object_ref : ''}`);

// dotenv mínimo — sem dependência, sem sobrescrever o que já está no ambiente.
function loadDotEnv(path) {
  if (!existsSync(path)) return;
  for (const line of readFileSync(path, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (!m || line.trim().startsWith('#')) continue;
    let v = m[2];
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    if (process.env[m[1]] === undefined) process.env[m[1]] = v;
  }
}
