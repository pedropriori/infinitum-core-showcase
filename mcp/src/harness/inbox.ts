// Inbox da conta: metadados e prévia limitada. O texto completo fica em readCapture.
// Não há project_id em capture: filtrar sugestão de projeto seria esconder capturas não triadas.
import { toCount, type CaptureKind, type Q } from './domain.ts';
import { notFound } from './errors.ts';
import { formatActor } from './format.ts';
import { pageOffset, type PageInput } from './pagination.ts';

export interface CaptureFull {
  id: string;
  kind: CaptureKind;
  text: string | null;
  url: string | null;
  object_ref: string | null;
  status: 'inbox' | 'triaged' | 'archived';
  suggested: unknown;
  captured_by: string | null;
  captured_at: Date;
  client_ts: Date | null;
  triaged_to: string | null;
}

export interface InboxItem extends Omit<CaptureFull, 'text' | 'suggested' | 'status' | 'triaged_to'> {
  text_preview: string | null;
  text_chars: number;
}

type CaptureRow = Omit<CaptureFull, 'captured_by'> & { captured_name: string; captured_machine: string | null };
type InboxRow = Omit<InboxItem, 'captured_by' | 'text_chars'> & { text_chars: number; captured_name: string; captured_machine: string | null };

export async function listInbox(q: Q, input: PageInput): Promise<{ total: number; shown: number; items: InboxItem[] }> {
  const offset = pageOffset(input);
  const count = await q<{ n: string }>(`SELECT count(*) AS n FROM capture WHERE status = 'inbox'`);
  const res = await q<InboxRow>(
    `SELECT c.id, c.kind, left(c.text, 160) AS text_preview, COALESCE(char_length(c.text), 0) AS text_chars,
            c.url, c.object_ref, c.captured_at, c.client_ts, a.name AS captured_name, a.machine AS captured_machine
     FROM capture c JOIN actor a ON a.id = c.captured_by
     WHERE c.status = 'inbox' ORDER BY c.captured_at DESC, c.id LIMIT $1 OFFSET $2`,
    [input.limit, offset]
  );
  const items = res.rows.map(({ captured_name, captured_machine, ...c }) => ({ ...c, captured_by: formatActor(captured_name, captured_machine) }));
  return { total: toCount(count.rows[0]?.n), shown: items.length, items };
}

export async function readCapture(q: Q, captureId: string): Promise<CaptureFull> {
  const res = await q<CaptureRow>(
    `SELECT c.id, c.kind, c.text, c.url, c.object_ref, c.status, c.suggested, c.captured_at, c.client_ts, c.triaged_to,
            a.name AS captured_name, a.machine AS captured_machine
     FROM capture c JOIN actor a ON a.id = c.captured_by WHERE c.id = $1`, [captureId]
  );
  const row = res.rows[0];
  if (!row) throw notFound('capture', captureId);
  const { captured_name, captured_machine, ...c } = row;
  return { ...c, captured_by: formatActor(captured_name, captured_machine) };
}
