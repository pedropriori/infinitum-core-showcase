import path from 'node:path';

export interface FormatCheckResult {
  textPreserved: boolean;
  removedDestinations: string[];
  addedDestinations: string[];
  missingLocalLinks: string[];
  unsupportedLinks: string[];
}

function normalizedText(markdown: string): string {
  const parts: string[] = [];
  let prose = '';
  let code = '';
  let fenced = false;
  for (const line of markdown.replace(/\r\n/g, '\n').split('\n')) {
    if (/^\s*(```|~~~)/u.test(line)) {
      if (fenced) { code += `${line}\n`; parts.push(code); code = ''; }
      else { parts.push(prose.replace(/\s+/gu, ' ').trim()); prose = ''; code = `${line}\n`; }
      fenced = !fenced;
    } else if (fenced) code += `${line}\n`;
    else prose += `${line}\n`;
  }
  parts.push(fenced ? code : prose.replace(/\s+/gu, ' ').trim());
  return parts.join('\u0000');
}

function destinations(markdown: string): { links: string[]; unsupported: string[] } {
  const links: string[] = [];
  const unsupported: string[] = [];
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  let fenced = false;
  for (const line of lines) {
    if (/^\s*(```|~~~)/u.test(line)) { fenced = !fenced; continue; }
    if (fenced) continue;
    const withoutCode = line.replace(/`[^`]*`/gu, '');
    for (const match of withoutCode.matchAll(/\[\[([^\]]+)\]\]/gu)) {
      const target = match[1]?.split('|', 1)[0]?.split('#', 1)[0]?.trim();
      if (target) links.push(`wiki:${target}`);
    }
    for (const match of withoutCode.matchAll(/!?\[[^\]]*\]\((?:\\.|[^)])*\)/gu)) {
      const token = match[0];
      const open = token.indexOf('](') + 2;
      const raw = token.slice(open, -1).trim();
      const target = raw.startsWith('<') ? raw.slice(1, raw.indexOf('>')) : raw.split(/\s+["']/u, 1)[0];
      if (target) links.push(`md:${target}`);
    }
    if (/\[[^\]]+\]\[[^\]]*\]|^\s*\[[^\]]+\]:\s*\S|<a\s|!\[\[/iu.test(withoutCode)) unsupported.push(line.trim());
  }
  return { links, unsupported };
}

function difference(left: string[], right: string[]): string[] {
  const remaining = [...right];
  const diff: string[] = [];
  for (const item of left) {
    const index = remaining.indexOf(item);
    if (index < 0) diff.push(item);
    else remaining.splice(index, 1);
  }
  return diff;
}

export function checkWikiFormat(
  before: string,
  after: string,
  pagePath: string,
  wikiFiles: ReadonlySet<string>,
  localFileExists: (relativeToVault: string) => boolean,
): FormatCheckResult {
  const oldLinks = destinations(before);
  const newLinks = destinations(after);
  const missingLocalLinks: string[] = [];
  for (const link of newLinks.links) {
    if (link.startsWith('wiki:')) {
      const target = link.slice(5);
      const matches = target.includes('/')
        ? [...wikiFiles].filter((file) => file === `${target}.md` || file === target || file === `wiki/${target}.md` || file === `wiki/${target}`)
        : [...wikiFiles].filter((file) => path.posix.basename(file, '.md') === target);
      if (matches.length !== 1) missingLocalLinks.push(`${link} (${matches.length} destinos)`);
      continue;
    }
    const target = link.slice(3);
    if (/^[a-z][a-z\d+.-]*:/iu.test(target) || target.startsWith('#')) continue;
    let decoded: string;
    try { decoded = decodeURIComponent(target.split('#', 1)[0] ?? ''); }
    catch { missingLocalLinks.push(`${link} (URL inválida)`); continue; }
    const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(pagePath), decoded));
    if (!localFileExists(resolved)) missingLocalLinks.push(link);
  }
  return {
    textPreserved: normalizedText(before) === normalizedText(after),
    removedDestinations: difference(oldLinks.links, newLinks.links),
    addedDestinations: difference(newLinks.links, oldLinks.links),
    missingLocalLinks,
    unsupportedLinks: [...new Set([...oldLinks.unsupported, ...newLinks.unsupported])],
  };
}
