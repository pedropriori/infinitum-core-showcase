// prompt.submit: pausa longa.
//
// O cache do prompt vive 1 h no Claude. Voltar a uma conversa parada há mais que isso regrava o
// contexto inteiro (média ~183k tokens, US$ 33,7 em 23 casos desde 26/09); uma sessão nova pelo brief
// grava ~75k. Quando a última chamada ao modelo passou de resume.idle_minutes e o contexto dela de
// resume.min_context, a primeira mensagem é segurada (o cliente não a manda ao modelo, então nada é
// regravado) e o humano escolhe: responder uma das resume.continue_words segue aqui e o modelo recebe a
// mensagem segurada (additionalContext); qualquer outra mensagem também passa. O aviso vale uma vez por
// pausa (marcador <conversa>.resume.json com a hora da chamada avisada e a mensagem segurada). Prompt só
// com blocos automáticos do cliente (resume.automated_tags) não é segurado. O marcador
// não some no fechamento da conversa: `claude -p --resume` e o terminal encerram a sessão a cada
// envio, e o reenvio ficaria preso. Marcadores com mais de MARKER_MAX_AGE_MS somem no próximo aviso.
//
// Sem banco e sem parse do transcript inteiro: lê só o fim do arquivo. Falha libera (fail-open).
import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import type { HookEvent, HookResult } from './adapters.ts';
import { clientConfig, type HarnessConfig, type TranscriptFormat } from './config.ts';
import type { HookContext } from './hook.ts';
import { isObject, resolveTranscriptPath, str, type JsonObject } from './transcript.ts';

export interface ModelCall {
  at: number;
  context: number;
}

const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

// Uma linha do transcript que é chamada ao modelo: hora e tamanho do contexto enviado.
function modelCall(o: JsonObject, format: TranscriptFormat): ModelCall | null {
  const at = Date.parse(str(o.timestamp) ?? '');
  if (!Number.isFinite(at)) return null;
  if (format === 'claude') {
    if (o.type !== 'assistant' || o.isSidechain === true || !isObject(o.message) || !isObject(o.message.usage)) return null;
    const u = o.message.usage;
    return { at, context: num(u.input_tokens) + num(u.cache_read_input_tokens) + num(u.cache_creation_input_tokens) };
  }
  // Codex: input_tokens já inclui o que veio do cache.
  const p = isObject(o.payload) ? o.payload : null;
  if (!p) return null;
  if (o.type === 'token_usage_record' && isObject(p.usage)) return { at, context: num(p.usage.input_tokens) };
  if (o.type === 'event_msg' && p.type === 'token_count' && isObject(p.info) && isObject(p.info.last_token_usage)) {
    return { at, context: num(p.info.last_token_usage.input_tokens) };
  }
  return null;
}

// Última chamada ao modelo num trecho final de transcript (a primeira linha pode vir cortada).
export function lastModelCall(text: string, format: TranscriptFormat): ModelCall | null {
  const lines = text.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]?.trim();
    if (!line) continue;
    let o: unknown;
    try {
      o = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isObject(o)) continue;
    const call = modelCall(o, format);
    // contexto 0 = mensagem sintética do cliente (erro de API, interrupção): não é chamada real
    if (call && call.context > 0) return call;
  }
  return null;
}

function readTail(file: string, bytes: number): string {
  const fd = openSync(file, 'r');
  try {
    const size = fstatSync(fd).size;
    const len = Math.min(size, bytes);
    const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, size - len);
    return buf.toString('utf8');
  } finally {
    closeSync(fd);
  }
}

export interface ResumeVerdict {
  idleMinutes: number;
  context: number;
}

// Decide sem efeito colateral: avisa quando a pausa e o contexto passam dos limites e esta pausa
// (identificada pela hora da última chamada) ainda não foi avisada.
export function resumeVerdict(cfg: HarnessConfig['resume'], call: ModelCall | null, now: number, warnedFor: number | null): ResumeVerdict | null {
  if (!call) return null;
  const idleMinutes = Math.floor((now - call.at) / 60_000);
  if (idleMinutes < cfg.idle_minutes || call.context < cfg.min_context) return null;
  if (warnedFor === call.at) return null;
  return { idleMinutes, context: call.context };
}

function duration(minutes: number): string {
  if (minutes < 120) return `${minutes} min`;
  const h = Math.floor(minutes / 60);
  if (h < 48) return `${h} h ${minutes % 60} min`;
  return `${Math.floor(h / 24)} dias`;
}

// Teto do eco da mensagem no aviso: o bastante para copiar um pedido comum sem inundar a tela.
const PROMPT_ECHO_MAX = 2000;

function echoed(prompt: string): string {
  return prompt.length > PROMPT_ECHO_MAX ? `${prompt.slice(0, PROMPT_ECHO_MAX)}… (cortada no aviso)` : prompt;
}

// O que o humano escreveu: o prompt sem os blocos que o cliente injeta sozinho (automated_tags). Vazio = mensagem
// automática do app (aviso de sessão lateral): não é segurada, porque ninguém está ali para reenviar.
export function humanText(prompt: string | null, automatedTags: readonly string[]): string {
  let text = prompt ?? '';
  for (const tag of automatedTags) text = text.replace(new RegExp(`<${tag}>[\\s\\S]*?</${tag}>`, 'g'), '');
  return text.trim();
}

// Resposta curta que escolhe seguir aqui: comparada sem caixa, pontuação e espaços nas pontas.
export function isContinueWord(text: string, words: readonly string[]): boolean {
  const norm = (s: string): string => s.toLowerCase().replace(/[\p{P}\p{S}]/gu, '').replace(/\s+/g, ' ').trim();
  const t = norm(text);
  return t !== '' && words.some((w) => norm(w) === t);
}

// De onde a sessão nova lê o que esta conversa deixou: a linha dela no Core (session.id, o que o read_session lê;
// null antes do primeiro flush), o projeto e o nome do cliente, para o humano reconhecer a conversa.
export interface ResumeHandoff {
  conversationId: string;
  sessionId: string | null;
  projectSlug: string | null;
  client: string;
}

// Prompt de retomada: a primeira mensagem de uma sessão nova (outro modelo, outro cliente) para ela ler no Core o
// que esta conversa deixou, em vez de herdar o histórico inteiro. O mesmo texto sai do /retomar do mod core-faixa
// (mods/core-faixa/hooks/register.tsx, resumePrompt), que também sabe a task reivindicada. `ask` é a mensagem que o
// humano ia mandar; null quando o cliente já a mostra embaixo do aviso (echoes_blocked_prompt).
export function resumePrompt(h: ResumeHandoff, ask: string | null): string {
  const about = h.projectSlug === null ? '' : ` (projeto ${h.projectSlug})`;
  const steps = [
    h.sessionId === null
      ? `esta conversa ainda não tem linha no Core: comece pelo brief do projeto (get_context${h.projectSlug === null ? '' : `('${h.projectSlug}')`})`
      : `read_session('${h.sessionId.slice(0, 8)}'): checkpoints, tasks tocadas e perguntas abertas`,
    'se uma task dela estiver em andamento, claim_task(<id>, take_over=true) antes de mexer nela',
  ];
  const tail = ask?.trim() ? [`O que eu ia pedir lá:\n${echoed(ask.trim())}`] : [];
  return [
    `Retome a conversa ${h.conversationId.slice(0, 8)} do ${h.client}${about}.`,
    'Antes de responder, leia no Infinitum Core o que ela deixou:',
    ...steps.map((step, i) => `${i + 1}. ${step}`),
    'Depois me diga em até 5 linhas onde paramos e qual é o próximo passo, e espere meu ok para seguir.',
    ...tail,
  ].join('\n');
}

export interface ResumeMessageInput {
  verdict: ResumeVerdict;
  // a mensagem do humano, já sem blocos automáticos
  ask: string;
  // o cliente mostra a mensagem segurada embaixo do aviso: o aviso não a repete
  clientEchoes: boolean;
  continueWord: string;
  handoff: ResumeHandoff;
}

// Aviso: o que aconteceu numa linha, as duas saídas com o custo de cada uma, e o bloco para a sessão nova.
// A mensagem do humano aparece uma vez só: no bloco (Codex) ou no eco do próprio cliente (Claude: "Original prompt").
export function resumeMessage(m: ResumeMessageInput): string {
  const k = Math.round(m.verdict.context / 1000);
  const below = m.clientEchoes ? '; logo depois dele, cole a sua mensagem (o Claude Code a mostra no fim deste aviso)' : '';
  return [
    `[infinitum-hook] Mensagem segurada: a conversa está parada há ${duration(m.verdict.idleMinutes)}, com ~${k}k tokens de contexto, e o cache expirou.`,
    '',
    `• Seguir aqui: responda «${m.continueWord}» e o modelo recebe a mensagem segurada (ou mande outra mensagem qualquer). Regrava ~${k}k tokens; o aviso não volta nesta pausa.`,
    `• Sessão nova, mais barata (~75k pelo brief): abra uma sessão nesta pasta e cole o bloco abaixo${below}.`,
    '',
    resumePrompt(m.handoff, m.clientEchoes ? null : m.ask),
  ].join('\n');
}

const CLIENT_NAMES: Record<string, string> = { claude: 'Claude Code', codex: 'Codex' };

// warned_for: hora da chamada ao modelo cuja pausa foi avisada; held: a mensagem segurada, até o humano escolher seguir.
const Marker = z.object({ warned_for: z.number(), held: z.string().nullable().default(null) });
type Marker = z.infer<typeof Marker>;

function readMarker(file: string): Marker | null {
  if (!existsSync(file)) return null;
  try {
    const parsed = Marker.safeParse(JSON.parse(readFileSync(file, 'utf8')));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

const MARKER_MAX_AGE_MS = 7 * 24 * 3_600_000;

function pruneMarkers(dir: string, now: number): void {
  for (const f of readdirSync(dir)) {
    if (!f.endsWith('.resume.json')) continue;
    const full = path.join(dir, f);
    try {
      if (now - statSync(full).mtimeMs > MARKER_MAX_AGE_MS) rmSync(full, { force: true });
    } catch {
      // outro processo apagou no meio: nada a fazer
    }
  }
}

// Contexto do "seguir": o modelo nunca viu a mensagem segurada, então ela vai junto com a resposta curta.
export function heldContext(held: string): string {
  return `[infinitum-hook] A mensagem abaixo foi segurada pelo aviso de pausa longa e o humano respondeu que quer seguir nesta conversa. Atenda a ela como se tivesse chegado agora:\n\n${held}`;
}

export function onPromptSubmit(ctx: HookContext, ev: HookEvent, now = Date.now()): HookResult {
  const file = resolveTranscriptPath(ev.transcriptPath);
  if (!file) return { kind: 'none' };
  const cfg = ctx.config.resume;
  const ask = humanText(ev.prompt, cfg.automated_tags);
  if (ask === '') return { kind: 'none' };
  const call = lastModelCall(readTail(file, cfg.tail_bytes), clientConfig(ctx.config, ev.client).transcript);
  const markerFile = ctx.store.resumePath(ev.conversationId);
  const marker = readMarker(markerFile);
  // esta pausa já foi avisada: a mensagem passa; "seguir" leva junto a que ficou segurada
  if (call && marker?.warned_for === call.at) {
    if (marker.held === null) return { kind: 'none' };
    writeFileSync(markerFile, JSON.stringify({ warned_for: marker.warned_for, held: null }));
    return isContinueWord(ask, cfg.continue_words) ? { kind: 'context', text: heldContext(marker.held) } : { kind: 'none' };
  }
  const verdict = resumeVerdict(cfg, call, now, marker?.warned_for ?? null);
  if (!verdict || !call) return { kind: 'none' };
  mkdirSync(ctx.store.dir, { recursive: true });
  pruneMarkers(ctx.store.dir, now);
  writeFileSync(markerFile, JSON.stringify({ warned_for: call.at, held: ask }));
  const state = ctx.store.read(ev.conversationId);
  const handoff: ResumeHandoff = {
    conversationId: ev.conversationId,
    sessionId: state?.session_id ?? null,
    projectSlug: state?.project_slug ?? null,
    client: CLIENT_NAMES[ev.client] ?? ev.client,
  };
  return {
    kind: 'block',
    message: resumeMessage({ verdict, ask, clientEchoes: clientConfig(ctx.config, ev.client).echoes_blocked_prompt, continueWord: cfg.continue_words[0], handoff }),
  };
}
