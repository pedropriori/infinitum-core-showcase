// Layouts de teste: LAYOUT é o do vault depois do L3 (zonas fixas);
// LAYOUT_INDEX_IN_WIKI é o de antes, com índice, log e Bases dentro de wiki/ e raw/ à parte.
import { parseLayout } from '../../src/harness/vault-layout.ts';

const RULES = [
  'rules:',
  '  type_folder_only_in: wiki',
  '  area_folders: [copywriting, content]',
  '  subfolder_min_items: 2',
  "  evidence_files: [raw.txt, raw.md, original.*, 01-fonte.md, 02-contexto.md, eval.json, '* transcrição.md', 'extração *.md']",
  "  ignored_bytes: ['*.mp4', '*.mov', '*.wav', '*.m4a']",
];

export const LAYOUT = parseLayout(
  [
    'zones: { inbox: Inbox, wiki: wiki, contexts: Contexts, daily: Daily, reports: reports, system: System, archive: Archive }',
    'system:',
    '  schema: System/schema',
    '  index: System/index',
    '  index_map: System/index.md',
    '  log: System/log',
    '  bases: System/bases',
    '  templates: System/Templates',
    ...RULES,
  ].join('\n')
);

export const LAYOUT_INDEX_IN_WIKI = parseLayout(
  [
    'zones: { inbox: Inbox, wiki: wiki, raw: raw, contexts: Contexts, daily: Daily, reports: reports, system: System, archive: Archive }',
    'system:',
    '  schema: schema',
    '  index: wiki/index',
    '  index_map: wiki/index.md',
    '  log: wiki/log',
    '  bases: wiki/bases',
    '  templates: System/Templates',
    ...RULES,
  ].join('\n')
);
