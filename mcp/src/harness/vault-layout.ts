// Layout do vault: onde mora cada zona vem de <vault>/System/layout.yaml,
// nunca do código. Funções puras sobre o conteúdo do layout; quem lê o disco é scripts/vault.ts.
// O campo `folder` dos schemas começa por uma chave de zona (`wiki/fontes`, `reports`) e se resolve por aqui.
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';

const KEY = /^[a-z][a-z0-9_]*$/;
const RelPath = z
  .string()
  .min(1)
  .refine((p) => !p.startsWith('/') && !p.includes('\\') && !p.split('/').includes('..') && !p.endsWith('/'), {
    error: 'caminho relativo ao vault, com /, sem .. nem barra no fim',
  });

const LayoutFile = z
  .object({
    zones: z.record(z.string().regex(KEY), RelPath),
    system: z.record(z.string().regex(KEY), RelPath),
    rules: z
      .object({
        type_folder_only_in: z.string().regex(KEY),
        // Pastas de área dentro de `type_folder_only_in` (wiki/copywriting): moram nelas páginas de qualquer tipo
        // daquela zona. Lista vazia = só pastas por tipo. A migração por área vai uma área por vez.
        area_folders: z.array(z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u)),
        subfolder_min_items: z.number().int().positive(),
        evidence_files: z.array(z.string().min(1)),
        ignored_bytes: z.array(z.string().min(1)),
        inbox_max_age_days: z.number().int().positive().optional(),
      })
      .strict(),
  })
  .strict()
  .refine((l) => l.rules.type_folder_only_in in l.zones, { error: "rules.type_folder_only_in deve ser uma chave de 'zones'" });

export type LayoutData = z.infer<typeof LayoutFile>;

function globToRegex(glob: string): RegExp {
  const body = glob.replace(/[.+^${}()|[\]\\]/gu, '\\$&').replace(/\*/gu, '.*').replace(/\?/gu, '.');
  return new RegExp(`^${body}$`, 'u');
}

function under(file: string, dir: string): boolean {
  return file === dir || file.startsWith(`${dir}/`);
}

export class VaultLayout {
  readonly data: LayoutData;
  private readonly evidence: RegExp[];
  private readonly bytes: RegExp[];

  constructor(data: LayoutData) {
    this.data = data;
    this.evidence = data.rules.evidence_files.map(globToRegex);
    this.bytes = data.rules.ignored_bytes.map((glob) => new RegExp(globToRegex(glob).source, 'iu'));
  }

  has(zone: string): boolean {
    return zone in this.data.zones;
  }

  zone(key: string): string {
    const p = this.data.zones[key];
    if (p === undefined) throw new Error(`[CONFIG_MISSING] zona '${key}' não está em layout.yaml → zones`);
    return p;
  }

  system(key: string): string {
    const p = this.data.system[key];
    if (p === undefined) throw new Error(`[CONFIG_MISSING] '${key}' não está em layout.yaml → system`);
    return p;
  }

  // Zona de um caminho relativo ao vault: a de prefixo mais longo (System/schema cai em system).
  zoneOf(file: string): string | null {
    let best: string | null = null;
    let len = -1;
    for (const [key, dir] of Object.entries(this.data.zones)) {
      if (under(file, dir) && dir.length > len) {
        best = key;
        len = dir.length;
      }
    }
    return best;
  }

  // `folder` do schema: primeiro segmento é chave de zona, o resto é a subpasta dentro dela.
  resolveFolder(folder: string): { zone: string; path: string } {
    const [head = '', ...rest] = folder.split('/');
    const base = this.zone(head);
    return { zone: head, path: rest.length ? `${base}/${rest.join('/')}` : base };
  }

  // Caminhos gerados ou de sistema (índice, log, Bases) que podem cair dentro de uma zona de objetos.
  isSystemPath(file: string): boolean {
    return Object.values(this.data.system).some((p) => (p.endsWith('.md') ? file === p : under(file, p)));
  }

  // Evidência na pasta do item (raw.md, 01-fonte.md, "… transcrição.md"): nunca é página nem se edita.
  isEvidence(file: string): boolean {
    const name = file.split('/').at(-1) ?? file;
    return this.evidence.some((re) => re.test(name));
  }

  isIgnoredByte(file: string): boolean {
    const name = file.split('/').at(-1) ?? file;
    return this.bytes.some((re) => re.test(name));
  }

  // Pasta de área (wiki/copywriting/…) a que o arquivo pertence, ou null.
  areaOf(file: string): string | null {
    const base = this.zone(this.data.rules.type_folder_only_in);
    return this.data.rules.area_folders.find((area) => file.startsWith(`${base}/${area}/`)) ?? null;
  }

  // O tipo mora na pasta dele ou numa pasta de área dentro de `type_folder_only_in` (wiki); em Contexts/<slug>
  // mora qualquer tipo. Tipo cuja pasta está noutra zona (relatorio → reports) mora só lá.
  folderProblem(file: string, folder: string): string | null {
    const target = this.resolveFolder(folder);
    const zone = this.zoneOf(file);
    const bound = target.zone !== this.data.rules.type_folder_only_in;
    if (!bound && zone !== this.data.rules.type_folder_only_in) return null;
    if (!bound && this.areaOf(file) !== null) return null;
    if (file.startsWith(`${target.path}/`)) return null;
    const areas = this.data.rules.area_folders;
    return bound || areas.length === 0 ? `mora em ${target.path}/` : `mora em ${target.path}/ ou numa área (${areas.join(', ')})`;
  }
}

export function parseLayout(content: string): VaultLayout {
  return new VaultLayout(LayoutFile.parse(parseYaml(content)));
}
