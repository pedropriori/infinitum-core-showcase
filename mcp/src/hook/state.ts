// Estado local da conversa, por máquina (fora do git): o que o hook precisa entre um evento e outro
// sem acordar o banco a cada ferramenta.
//
//   <state_dir>/<cliente>/<conversa>.state.json   escrito só por session.start e turn.end/flush
//   <state_dir>/<cliente>/<conversa>.spool.jsonl  append-only: fatos do tool.after, disparos de gate
//
// Ferramentas rodam em paralelo, então o spool é só append (uma linha curta por vez); o flush renomeia
// o arquivo antes de ler, e o que chegar durante o flush cai num spool novo — nada se perde.
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { ID_REF } from '../harness/ids.ts';
import { expandHome, type HarnessConfig } from './config.ts';
import type { GateFired } from './gates.ts';

export const ConversationState = z.object({
  client: z.string(),
  conversation_id: z.string(),
  session_id: z.uuid().nullable(),
  project_slug: z.string().nullable(),
  harness_version: z.string(),
  context_soft_limit: z.number().int().positive().nullable(),
  g2_fired: z.boolean(),
  // Evidências já avisadas por G1 tasks (task:sequência); ids antigos não suprimem evidência nova.
  tasks_warned: z.array(z.string()).default([]),
  transcript_path: z.string().nullable(),
  cwd: z.string(),
  started_at: z.string(),
  ended: z.boolean(),
});
export type ConversationState = z.infer<typeof ConversationState>;

const at = z.string();
export const SpoolLine = z.discriminatedUnion('type', [
  // UUID ou prefixo (as tools aceitam id curto); o flush resolve para o UUID.
  z.object({ type: z.literal('task'), task_id: z.string().regex(ID_REF), at }),
  z.object({ type: z.literal('core_write'), tool: z.string(), at }),
  z.object({ type: z.literal('commit'), sha: z.string(), branch: z.string().nullable(), dir: z.string(), at }),
  z.object({ type: z.literal('file'), path: z.string(), at }),
  z.object({ type: z.literal('tool_error'), tool: z.string(), at }),
  z.object({ type: z.literal('compact'), at }),
  z.object({
    type: z.literal('gate'),
    gate: z.enum(['G1', 'G2', 'G4', 'G5', 'G6', 'G9']),
    verdict: z.enum(['ask', 'deny', 'block']),
    rule: z.string(),
    hash: z.string(),
    at,
  }),
]);
export type SpoolLine = z.infer<typeof SpoolLine>;

// Distribui Omit sobre a união (Omit direto numa união perde o discriminante).
type WithoutAt<T> = T extends unknown ? Omit<T, 'at'> : never;

export class StateStore {
  readonly dir: string;

  constructor(config: HarnessConfig, client: string) {
    this.dir = path.join(expandHome(config.state_dir), client);
  }

  // O id da conversa vem do cliente; só caracteres seguros no nome de arquivo.
  private base(conversationId: string): string {
    return path.join(this.dir, conversationId.replace(/[^A-Za-z0-9_.-]/g, '_'));
  }

  statePath(conversationId: string): string {
    return `${this.base(conversationId)}.state.json`;
  }

  spoolPath(conversationId: string): string {
    return `${this.base(conversationId)}.spool.jsonl`;
  }

  // Marcador do aviso de pausa longa (prompt.submit, resume.ts): a pausa já avisada. Sobrevive ao
  // fechamento da conversa (retomar pelo terminal encerra a sessão a cada envio); resume.ts limpa os velhos.
  resumePath(conversationId: string): string {
    return `${this.base(conversationId)}.resume.json`;
  }

  read(conversationId: string): ConversationState | null {
    const p = this.statePath(conversationId);
    if (!existsSync(p)) return null;
    const parsed = ConversationState.safeParse(JSON.parse(readFileSync(p, 'utf8')));
    return parsed.success ? parsed.data : null;
  }

  write(state: ConversationState): void {
    mkdirSync(this.dir, { recursive: true });
    const p = this.statePath(state.conversation_id);
    const tmp = `${p}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(state, null, 1));
    renameSync(tmp, p);
  }

  append(conversationId: string, line: WithoutAt<SpoolLine>): void {
    mkdirSync(this.dir, { recursive: true });
    const full = { ...line, at: new Date().toISOString() };
    appendFileSync(this.spoolPath(conversationId), JSON.stringify(full) + '\n');
  }

  appendGate(conversationId: string, fired: GateFired): void {
    this.append(conversationId, { type: 'gate', gate: fired.gate, verdict: fired.verdict, rule: fired.rule, hash: fired.hash });
  }

  hasSpool(conversationId: string): boolean {
    return existsSync(this.spoolPath(conversationId));
  }

  // Tira o spool do caminho e devolve as linhas; commit() apaga, restore() devolve para o próximo flush.
  take(conversationId: string): { lines: SpoolLine[]; commit: () => void; restore: () => void } {
    const p = this.spoolPath(conversationId);
    if (!existsSync(p)) return { lines: [], commit: () => undefined, restore: () => undefined };
    const taken = `${p}.${process.pid}.${Date.now()}.flushing`;
    renameSync(p, taken);
    const lines: SpoolLine[] = [];
    for (const raw of readFileSync(taken, 'utf8').split('\n')) {
      if (!raw.trim()) continue;
      try {
        const parsed = SpoolLine.safeParse(JSON.parse(raw));
        if (parsed.success) lines.push(parsed.data);
      } catch {
        // linha cortada (processo morto no meio do append): descarta só ela
      }
    }
    return {
      lines,
      commit: () => {
        rmSync(taken, { force: true });
      },
      restore: () => {
        appendFileSync(p, readFileSync(taken, 'utf8'));
        rmSync(taken, { force: true });
      },
    };
  }

  // Conversas encerradas cujo fechamento não chegou ao Core (worker morto, banco fora): o próximo
  // session.start tenta de novo. Inclui spools órfãos de flush interrompido.
  pendingClosed(): string[] {
    if (!existsSync(this.dir)) return [];
    const out: string[] = [];
    for (const f of readdirSync(this.dir)) {
      if (!f.endsWith('.state.json')) continue;
      const id = f.slice(0, -'.state.json'.length);
      const state = this.read(id);
      if (state?.ended) out.push(state.conversation_id);
    }
    return out;
  }

  recoverOrphanFlushes(conversationId: string): void {
    const prefix = path.basename(this.spoolPath(conversationId)) + '.';
    if (!existsSync(this.dir)) return;
    for (const f of readdirSync(this.dir)) {
      if (!f.startsWith(prefix) || !f.endsWith('.flushing')) continue;
      const full = path.join(this.dir, f);
      appendFileSync(this.spoolPath(conversationId), readFileSync(full, 'utf8'));
      rmSync(full, { force: true });
    }
  }

  remove(conversationId: string): void {
    rmSync(this.statePath(conversationId), { force: true });
  }
}
