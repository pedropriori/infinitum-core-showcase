// Infinitum Echo — a porta HTTP de captura (FOUNDATION-SPEC §7).
//
// Uma rota: POST /capture. Recebe qualquer coisa (texto, link, arquivo) e
// cria uma linha `capture(status='inbox')` no Core. Zero classificação na
// entrada — o único "kind" é inferido do que veio, nunca pedido a quem envia.
// Triagem (virar task / decisão / nota / swipe) é outra etapa, nunca aqui.
//
// Regras que este arquivo respeita:
// - identidade não vive em código: quem captura por esta porta é o actor cujo
//   id está no secret INFINITUM_CAPTURED_BY. Um humano, um
//   token. Quando houver mais de um humano, isto vira login — sem mudar schema.
// - RLS: toda escrita roda `set_config('app.current_account_id', …, true)` e o
//   INSERT na MESMA transação (driver HTTP do Neon, sql.transaction). Não há
//   sessão para o SET "vazar" ou faltar — cada request é uma transação fechada.
// - role infinitum_core_app (sem BYPASSRLS), connection direta — o DATABASE_URL
//   é o mesmo do MCP.
// - bytes vão para o R2; o Core guarda só o ponteiro `r2:<bucket>/<key>`.

import { neon } from '@neondatabase/serverless';

const BUCKET_NAME = 'infinitum-echo';
const MAX_FILE_BYTES = 100 * 1024 * 1024; // limite do Worker free; vídeo longo fica para depois
const CAPTURE_KINDS = new Set(['text', 'link', 'file', 'audio', 'image', 'video']);
const MAX_INLINE_TEXT_BYTES = 64 * 1024; // .txt até isto vira `text` na linha; acima, é arquivo mesmo

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === 'GET' && url.pathname === '/health') {
      return json({ ok: true, service: 'infinitum-echo' });
    }
    if (request.method !== 'POST' || url.pathname !== '/capture') {
      return json({ error: 'not found' }, 404);
    }

    // Auth: um token estático = o único humano hoje. Comparação em tempo
    // constante para não vazar o prefixo do segredo por timing.
    const auth = request.headers.get('authorization') || '';
    const presented = auth.startsWith('Bearer ') ? auth.slice(7) : '';
    if (!env.ECHO_TOKEN || !timingSafeEqual(presented, env.ECHO_TOKEN)) {
      return json({ error: 'unauthorized' }, 401);
    }

    for (const name of ['DATABASE_URL', 'INFINITUM_ACCOUNT_ID', 'INFINITUM_CAPTURED_BY']) {
      if (!env[name]) return json({ error: `secret ${name} não configurado` }, 500);
    }
    if (env.DATABASE_URL.includes('-pooler')) {
      return json({ error: 'DATABASE_URL aponta para o endpoint pooled — use a connection direta' }, 500);
    }

    let payload;
    try {
      payload = await parseRequest(request, env);
    } catch (err) {
      return json({ error: err.message }, err.status || 400);
    }

    const { kind, text, url: link, object_ref, client_ts } = payload;

    const sql = neon(env.DATABASE_URL);
    let row;
    try {
      // set_config(..., is_local=true) vale só nesta transação — exatamente o
      // escopo que queremos: nenhuma outra request herda a conta.
      const [, inserted] = await sql.transaction([
        sql`SELECT set_config('app.current_account_id', ${env.INFINITUM_ACCOUNT_ID}, true)`,
        sql`INSERT INTO capture (account_id, kind, text, url, object_ref, captured_by, client_ts)
            VALUES (${env.INFINITUM_ACCOUNT_ID}::uuid, ${kind}::capture_kind, ${text}, ${link}, ${object_ref},
                    ${env.INFINITUM_CAPTURED_BY}::uuid, ${client_ts})
            RETURNING id, kind, status, captured_at`,
      ]);
      row = inserted[0];
    } catch (err) {
      // Se o INSERT falhou depois de um upload, o objeto no R2 ficaria órfão.
      // Removemos para o R2 não acumular bytes que o Core não conhece.
      if (object_ref) await env.ECHO_BUCKET.delete(object_ref.slice(`r2:${BUCKET_NAME}/`.length)).catch(() => {});
      return json({ error: 'falha ao gravar no Core', detail: String(err.message || err) }, 502);
    }

    if (!row) {
      // RLS falhou fechado (conta errada, role errada): o INSERT "funciona" mas
      // não retorna linha. Não tratar como sucesso silencioso.
      return json({ error: 'INSERT não retornou linha — verifique INFINITUM_ACCOUNT_ID e a role' }, 500);
    }

    return json({ id: row.id, kind: row.kind, status: row.status, captured_at: row.captured_at, object_ref }, 201);
  },
};

// ───────────────────────────── parsing ─────────────────────────────

// Aceita três formas, sem exigir `kind` de ninguém:
//   application/json      → { text?, url?, client_ts? }   (kind = link se só url, senão text)
//   multipart/form-data   → campo `file` (+ text opcional) → R2; kind pelo MIME
//   text/plain            → corpo inteiro é o texto (o atalho iOS mais simples possível)
async function parseRequest(request, env) {
  const ctype = (request.headers.get('content-type') || '').toLowerCase();

  if (ctype.includes('multipart/form-data')) {
    const form = await request.formData();
    const file = form.get('file');
    const text = str(form.get('text'));
    const link = str(form.get('url'));
    const client_ts = str(form.get('client_ts'));
    if (!(file instanceof File)) {
      // multipart sem arquivo: trata como texto/link
      return fromTextOrLink(text, link, client_ts);
    }
    if (file.size > MAX_FILE_BYTES) throw httpError(413, `arquivo acima de ${MAX_FILE_BYTES} bytes`);
    // O atalho iOS manda a entrada no campo `file` mesmo quando é só texto
    // (vira um .txt). Texto puro e pequeno não é "bytes" — é o próprio
    // conteúdo da captura: lemos e gravamos como text/link, sem R2.
    if (isPlainText(file) && file.size <= MAX_INLINE_TEXT_BYTES) {
      const inline = (await file.text()).trim();
      return fromTextOrLink([inline, text].filter(Boolean).join('\n'), link, client_ts);
    }
    const key = objectKey(file);
    await env.ECHO_BUCKET.put(key, file.stream(), {
      httpMetadata: { contentType: file.type || 'application/octet-stream' },
      customMetadata: { original_name: file.name || '', captured_via: 'echo' },
    });
    return {
      kind: kindFromMime(file.type, file.name),
      text: text || null,
      url: link || null,
      object_ref: `r2:${BUCKET_NAME}/${key}`,
      client_ts: client_ts || null,
    };
  }

  if (ctype.includes('application/json')) {
    let body;
    try {
      body = await request.json();
    } catch {
      throw httpError(400, 'JSON inválido');
    }
    const kind = body.kind && CAPTURE_KINDS.has(body.kind) ? body.kind : null;
    const out = fromTextOrLink(str(body.text), str(body.url), str(body.client_ts));
    // kind explícito é permitido (ex.: o script de desktop sabe que é link),
    // mas nunca obrigatório.
    if (kind) out.kind = kind;
    return out;
  }

  // text/plain ou sem content-type: o corpo é o texto.
  const raw = (await request.text()).trim();
  return fromTextOrLink(raw, null, null);
}

function fromTextOrLink(text, link, client_ts) {
  text = text ? text.trim() : '';
  link = link ? link.trim() : '';
  // Texto que é só uma URL vira link — é o que o share sheet do Safari manda.
  if (!link && text && /^https?:\/\/\S+$/i.test(text)) {
    link = text;
    text = '';
  }
  // Texto com uma URL dentro ("Kallaway 30 days … https://…"): o texto fica
  // inteiro em `text` e a primeira URL vai também para `url`, para a triagem
  // não precisar reparsear. kind continua `text`.
  if (!link && text) {
    const m = text.match(/https?:\/\/\S+/i);
    if (m) link = m[0].replace(/[.,;:!?)\]]+$/, '');
  }
  if (!text && !link) throw httpError(400, 'nada para capturar: envie text, url ou file');
  return {
    kind: link && !text ? 'link' : 'text',
    text: text || null,
    url: link || null,
    object_ref: null,
    client_ts: client_ts || null,
  };
}

// ───────────────────────────── helpers ─────────────────────────────

// MIME primeiro; se o cliente não mandou (curl, capture.js, alguns atalhos),
// cai na extensão. Sem MIME nem extensão conhecida → 'file'.
const EXT_KIND = {
  png: 'image', jpg: 'image', jpeg: 'image', gif: 'image', webp: 'image', heic: 'image', heif: 'image', svg: 'image',
  m4a: 'audio', mp3: 'audio', wav: 'audio', aac: 'audio', ogg: 'audio', opus: 'audio', caf: 'audio',
  mp4: 'video', mov: 'video', webm: 'video', mkv: 'video', m4v: 'video',
};
function kindFromMime(mime, name) {
  mime = (mime || '').toLowerCase();
  if (mime.startsWith('image/')) return 'image';
  if (mime.startsWith('audio/')) return 'audio';
  if (mime.startsWith('video/')) return 'video';
  const ext = (name && name.includes('.') ? name.split('.').pop() : '').toLowerCase();
  return EXT_KIND[ext] || 'file';
}

// yyyy/mm/<uuid>.<ext> — nunca o nome original (pode ter espaços, acentos,
// colisões). O nome original vai em customMetadata.
function objectKey(file) {
  const now = new Date();
  const yyyy = now.getUTCFullYear();
  const mm = String(now.getUTCMonth() + 1).padStart(2, '0');
  const ext = (file.name && file.name.includes('.') ? file.name.split('.').pop() : '').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 8);
  return `${yyyy}/${mm}/${crypto.randomUUID()}${ext ? '.' + ext : ''}`;
}

function isPlainText(file) {
  const mime = (file.type || '').toLowerCase();
  const ext = (file.name && file.name.includes('.') ? file.name.split('.').pop() : '').toLowerCase();
  return mime.startsWith('text/plain') || (!mime.startsWith('image/') && !mime.startsWith('audio/') && !mime.startsWith('video/') && (ext === 'txt' || ext === 'md'));
}

function str(v) {
  return typeof v === 'string' ? v : null;
}

function httpError(status, message) {
  const e = new Error(message);
  e.status = status;
  return e;
}

function timingSafeEqual(a, b) {
  const enc = new TextEncoder();
  const ba = enc.encode(a);
  const bb = enc.encode(b);
  if (ba.length !== bb.length) return false;
  let diff = 0;
  for (let i = 0; i < ba.length; i++) diff |= ba[i] ^ bb[i];
  return diff === 0;
}

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}
