// Contrato determinístico entre itens decididos e o backlog do Core.
// Markdown é aceito apenas na forma documentada: erro de forma vira deriva explícita.

const BACKLOG_MARKER = '<!-- infinitum:backlog -->';
const TRACE_HEADING = '## Rastreio';
const ITEM_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export type TraceDecisionStatus = 'proposed' | 'decided' | 'implemented' | 'verified';

export interface TraceIssue {
  origin: string;
  item?: string | undefined;
  message: string;
}

export interface TraceReference {
  origin: string;
  item: string;
  taskId: string;
}

export interface TraceResult {
  issues: TraceIssue[];
  references: TraceReference[];
  pendingItems: string[];
}

export interface TaskTraceRecord {
  id: string;
}

interface MarkdownTable {
  headers: string[];
  rows: string[][];
  rowIndexes: number[];
}

function cleanCell(value: string): string {
  const trimmed = value.trim();
  if (/^`[^`]*`$/.test(trimmed)) return trimmed.slice(1, -1).trim();
  return trimmed;
}

function tableCells(line: string): string[] {
  const parts = line.split('|');
  if (parts[0]?.trim() === '') parts.shift();
  if (parts.at(-1)?.trim() === '') parts.pop();
  return parts.map(cleanCell);
}

function isSeparatorRow(cells: string[]): boolean {
  return cells.length > 0 && cells.every((cell) => /^:?-{3,}:?$/.test(cell));
}

function nextContentLine(lines: string[], from: number): number | null {
  for (let i = from; i < lines.length; i += 1) {
    if (lines[i]?.trim()) return i;
  }
  return null;
}

function parseTable(lines: string[], from: number): MarkdownTable | null {
  const headerIndex = nextContentLine(lines, from);
  if (headerIndex === null) return null;
  const separatorIndex = nextContentLine(lines, headerIndex + 1);
  if (separatorIndex === null) return null;
  const headerLine = lines[headerIndex];
  const separatorLine = lines[separatorIndex];
  if (!headerLine?.includes('|') || !separatorLine?.includes('|')) return null;
  const headers = tableCells(headerLine).map((cell) => cell.toLowerCase());
  const separators = tableCells(separatorLine);
  if (headers.length === 0 || headers.length !== separators.length || !isSeparatorRow(separators)) return null;

  const rows: string[][] = [];
  const rowIndexes: number[] = [];
  for (let i = separatorIndex + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line?.trim() || !line.includes('|')) break;
    const cells = tableCells(line);
    if (cells.length !== headers.length) break;
    rows.push(cells);
    rowIndexes.push(i);
  }
  return { headers, rows, rowIndexes };
}

function issue(origin: string, message: string, item?: string): TraceIssue {
  return { origin, message, ...(item ? { item } : {}) };
}

function traceTable(lines: string[], origin: string, expectedHeaders: string[], issues: TraceIssue[]): MarkdownTable | null {
  const headings = lines.flatMap((line, index) => (line.trim() === TRACE_HEADING ? [index] : []));
  if (headings.length === 0) {
    issues.push(issue(origin, `seção '${TRACE_HEADING}' ausente`));
    return null;
  }
  if (headings.length > 1) issues.push(issue(origin, `seção '${TRACE_HEADING}' duplicada`));
  const heading = headings[0];
  if (heading === undefined) return null;
  let table: MarkdownTable | null = null;
  for (let i = heading + 1; i < lines.length; i += 1) {
    const line = lines[i]?.trim() ?? '';
    if (/^##\s+/.test(line)) break;
    if (!line.includes('|')) continue;
    table = parseTable(lines, i);
    if (table) break;
  }
  if (!table) {
    issues.push(issue(origin, `tabela de '${TRACE_HEADING}' ausente ou inválida`));
    return null;
  }
  if (table.headers.join('|') !== expectedHeaders.join('|')) {
    issues.push(issue(origin, `cabeçalho de '${TRACE_HEADING}' deve ser: ${expectedHeaders.join(' | ')}`));
    return null;
  }
  if (table.rows.length === 0) issues.push(issue(origin, `tabela de '${TRACE_HEADING}' não pode ficar vazia`));
  return table;
}

function parseDestination(
  destination: string,
  origin: string,
  item: string,
  allowPending: boolean,
  issues: TraceIssue[],
  references: TraceReference[]
): void {
  if (destination === 'pendente') {
    if (!allowPending) issues.push(issue(origin, "'pendente' só é válido enquanto a decisão está proposed", item));
    return;
  }
  if (destination.startsWith('sem ação:')) {
    if (!destination.slice('sem ação:'.length).trim()) issues.push(issue(origin, "'sem ação:' exige motivo", item));
    return;
  }
  const refs = destination.split(',').map((value) => cleanCell(value));
  if (refs.length === 0 || refs.some((value) => !value.startsWith('task:'))) {
    issues.push(issue(origin, "destino deve ser 'task:<uuid>' ou 'sem ação: <motivo>'", item));
    return;
  }
  for (const ref of refs) {
    const taskId = ref.slice('task:'.length);
    if (!UUID_RE.test(taskId)) {
      issues.push(issue(origin, `task id inválido: '${taskId}' (use UUID completo)`, item));
      continue;
    }
    references.push({ origin, item, taskId });
  }
}

function validateItem(item: string, origin: string, issues: TraceIssue[]): boolean {
  if (ITEM_RE.test(item)) return true;
  issues.push(issue(origin, `item inválido: '${item}' (use kebab-case)`, item));
  return false;
}

export function parseSpecTrace(path: string, content: string): TraceResult {
  const origin = `spec:${path.replaceAll('\\', '/')}`;
  const lines = content.replaceAll('\r\n', '\n').split('\n');
  const issues: TraceIssue[] = [];
  const references: TraceReference[] = [];
  const expectedItems = new Set<string>();
  let markedTables = 0;

  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i]?.trim() !== BACKLOG_MARKER) continue;
    markedTables += 1;
    const table = parseTable(lines, i + 1);
    if (!table) {
      issues.push(issue(origin, `tabela ausente ou inválida depois de '${BACKLOG_MARKER}'`));
      continue;
    }
    for (const row of table.rows) {
      const item = row[0] ?? '';
      if (!validateItem(item, origin, issues)) continue;
      if (expectedItems.has(item)) issues.push(issue(origin, 'item duplicado em tabelas de backlog', item));
      expectedItems.add(item);
    }
  }
  if (markedTables === 0) issues.push(issue(origin, `spec DECIDED sem tabela marcada com '${BACKLOG_MARKER}'`));

  const table = traceTable(lines, origin, ['item', 'seção', 'task / estado'], issues);
  if (!table) return { issues, references, pendingItems: [] };
  const tracedItems = new Set<string>();
  for (const row of table.rows) {
    const item = row[0] ?? '';
    const destination = row[2] ?? '';
    if (!validateItem(item, origin, issues)) continue;
    if (tracedItems.has(item)) issues.push(issue(origin, 'item duplicado no Rastreio', item));
    tracedItems.add(item);
    parseDestination(destination, origin, item, false, issues, references);
  }
  for (const item of expectedItems) {
    if (!tracedItems.has(item)) issues.push(issue(origin, 'item marcado no plano está ausente do Rastreio', item));
  }
  for (const item of tracedItems) {
    if (!expectedItems.has(item)) issues.push(issue(origin, 'item do Rastreio não existe nas tabelas marcadas do plano', item));
  }
  return { issues, references, pendingItems: [] };
}

export function parseDecisionTrace(id: string, status: TraceDecisionStatus, body: string): TraceResult {
  const origin = `decision:${id}`;
  const lines = body.replaceAll('\r\n', '\n').split('\n');
  const issues: TraceIssue[] = [];
  const references: TraceReference[] = [];
  const pendingItems: string[] = [];
  const table = traceTable(lines, origin, ['item', 'task / estado'], issues);
  if (!table) return { issues, references, pendingItems };
  const seen = new Set<string>();
  for (const row of table.rows) {
    const item = row[0] ?? '';
    const destination = row[1] ?? '';
    if (!validateItem(item, origin, issues)) continue;
    if (seen.has(item)) issues.push(issue(origin, 'item duplicado no Rastreio', item));
    seen.add(item);
    if (destination === 'pendente') pendingItems.push(item);
    parseDestination(destination, origin, item, status === 'proposed', issues, references);
  }
  return { issues, references, pendingItems };
}

export function resolveDecisionTrace(body: string, destinations: ReadonlyMap<string, string>): string {
  const lines = body.replaceAll('\r\n', '\n').split('\n');
  const issues: TraceIssue[] = [];
  const table = traceTable(lines, 'decision:resolve', ['item', 'task / estado'], issues);
  if (!table || issues.length > 0) throw new Error(formatTraceIssues(issues));
  const applied = new Set<string>();
  table.rows.forEach((row, index) => {
    const item = row[0] ?? '';
    const current = row[1] ?? '';
    const destination = destinations.get(item);
    if (destination === undefined) return;
    if (current !== 'pendente') throw new Error(`decision:resolve#${item}: só item pendente pode ser resolvido`);
    const lineIndex = table.rowIndexes[index];
    if (lineIndex === undefined) throw new Error(`decision:resolve#${item}: linha da tabela não encontrada`);
    lines[lineIndex] = `| \`${item}\` | ${destination} |`;
    applied.add(item);
  });
  for (const item of destinations.keys()) {
    if (!applied.has(item)) throw new Error(`decision:resolve#${item}: item pendente não encontrado`);
  }
  return lines.join('\n');
}

export function validateTraceReferences(references: TraceReference[], tasks: ReadonlyMap<string, TaskTraceRecord>): TraceIssue[] {
  const issues: TraceIssue[] = [];
  for (const reference of references) {
    const task = tasks.get(reference.taskId);
    if (!task) {
      issues.push(issue(reference.origin, `task não encontrada: ${reference.taskId}`, reference.item));
    }
  }
  return issues;
}

export function formatTraceIssues(issues: TraceIssue[]): string {
  return issues.map((finding) => `${finding.origin}${finding.item ? `#${finding.item}` : ''}: ${finding.message}`).join('; ');
}
