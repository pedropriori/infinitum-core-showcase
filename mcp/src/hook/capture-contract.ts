// Contrato local compartilhado; originais permanecem fora do índice.
export interface Source { path: string; machine: string }
export interface Reference { path: string; start: number; end: number; line: number; sha256: string }
export interface CaptureEvent {
  id: string;
  type: string;
  at: string | null;
  turn_id: string | null;
  response_id: string | null;
  call_id: string | null;
  name: string | null;
  role: string | null;
  content: 'reference_only';
  truncation: 'marker_observed' | 'unknown';
  result_status: string | null;
  reference: Reference;
}
export interface Capture {
  version: number;
  source: Source;
  conversation_id: string | null;
  client_version: string | null;
  originator: string | null;
  state: 'unknown';
  cursor: { bytes: number; lines: number; prefix_sha256: string };
  events: CaptureEvent[];
  diagnostics: string[];
  pending_bytes: number;
  new_events: number;
  usage: { calls: number; input: number; cached_input: number; output: number };
  coverage: { generated_boot: 'not_captured'; wire_requests: 'not_captured'; client_boot: Reference[] };
}

