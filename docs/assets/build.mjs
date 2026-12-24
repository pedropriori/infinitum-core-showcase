// Gera os SVGs do README: cada desenho em dois temas e dois idiomas, com as mesmas coordenadas.
// Uso: node docs/assets/build.mjs
import { writeFileSync } from 'node:fs';
import path from 'node:path';

const HERE = import.meta.dirname;
const SANS = `Switzer, ui-sans-serif, -apple-system, 'Segoe UI', 'Helvetica Neue', Arial, sans-serif`;
const MONO = `'Geist Mono', ui-monospace, SFMono-Regular, Menlo, Consolas, 'Liberation Mono', monospace`;

const THEMES = {
  dark: { bg: '#151514', surface: '#1e1e1d', surface2: '#282827', line: '#3b3b38', strong: '#5a5953', ink: '#f5f4ef', muted: '#a09e96', accent: '#e3ba69', soft: '#2b271d' },
  light: { bg: '#f8f7f3', surface: '#fdfcfa', surface2: '#efeee9', line: '#dcdad3', strong: '#b0aea6', ink: '#1a1a19', muted: '#6a6862', accent: '#8a6a26', soft: '#f1ebdd' },
};

const esc = (s) => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

function text(x, y, s, { size = 18, fill, weight = 400, mono = false, anchor = 'start', spacing = 0, cls = '' }) {
  return `<text x="${x}" y="${y}" font-family="${mono ? MONO : SANS}" font-size="${size}" font-weight="${weight}" fill="${fill}" text-anchor="${anchor}"${spacing ? ` letter-spacing="${spacing}"` : ''}${cls ? ` class="${cls}"` : ''} xml:space="preserve">${esc(s)}</text>`;
}

function box(x, y, w, h, { fill, stroke, rx = 10, width = 1.5 }) {
  return `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${rx}" fill="${fill}" stroke="${stroke}" stroke-width="${width}"/>`;
}

function svg(id, w, h, t, title, desc, body, style = '') {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" role="img" aria-labelledby="${id}-title ${id}-desc">
<title id="${id}-title">${esc(title)}</title>
<desc id="${id}-desc">${esc(desc)}</desc>
<defs>
<marker id="${id}-a" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="8" markerHeight="8" orient="auto-start-reverse"><path d="M1 1 7 4 1 7" fill="none" stroke="${t.muted}" stroke-width="1.4"/></marker>
</defs>${style}
<rect x="0.75" y="0.75" width="${w - 1.5}" height="${h - 1.5}" rx="16" fill="${t.bg}" stroke="${t.line}" stroke-width="1.5"/>
${body.join('\n')}
</svg>
`;
}

// ─────────────────────────── abertura ───────────────────────────
const HERO = {
  pt: {
    title: 'Infinitum Core', head: ['A conversa acaba.', 'O trabalho continua.'],
    sub: ['Gestão de projetos para equipes de uma pessoa e vários agentes de código:', 'tasks, histórias, decisões e contexto de todos os projetos, num só lugar.'],
    desc: 'Três conversas separadas, de agentes e máquinas diferentes, leem e gravam na mesma linha contínua de estado em Postgres.',
    base: 'tasks · decisões · histórias · sessões · eventos',
  },
  en: {
    title: 'Infinitum Core', head: ['The chat ends.', 'The work goes on.'],
    sub: ['Project management for teams of one person and several coding agents:', 'tasks, stories, decisions and context for every project, in one place.'],
    desc: 'Three separate conversations, from different agents and machines, read from and write to one continuous line of state in Postgres.',
    base: 'tasks · decisions · stories · sessions · events',
  },
};

function hero(t, lang, id) {
  const c = HERO[lang];
  const b = [];
  b.push(text(80, 84, 'INFINITUM CORE', { size: 18, weight: 500, fill: t.accent, spacing: 4 }));
  c.head.forEach((l, i) => b.push(text(78, 168 + i * 72, l, { size: 66, weight: 600, fill: t.ink, spacing: -2 })));
  c.sub.forEach((l, i) => b.push(text(80, 296 + i * 32, l, { size: 22, fill: t.muted })));
  const rail = 508;
  const chats = [
    [80, 304, 'claude-code@windows', 'checkpoint'],
    [432, 328, 'codex@mac', 'checkpoint'],
    [808, 320, 'claude-code@windows', 'done'],
  ];
  for (const [x, w, who, end] of chats) {
    const a = x + 32;
    const z = x + w - 32;
    b.push(`<line x1="${a}" y1="${rail - 8}" x2="${a}" y2="430" stroke="${t.muted}" stroke-width="1.5" marker-end="url(#${id}-a)"/>`);
    b.push(`<line x1="${z}" y1="428" x2="${z}" y2="${rail - 10}" stroke="${t.muted}" stroke-width="1.5" marker-end="url(#${id}-a)"/>`);
    b.push(box(x, 384, w, 44, { fill: t.surface, stroke: t.strong }));
    b.push(text(x + 32, 412, who, { size: 17, mono: true, fill: t.ink }));
    b.push(text(a + 12, 472, 'get_context', { size: 15, mono: true, fill: t.muted }));
    b.push(text(z - 12, 472, end, { size: 15, mono: true, fill: t.muted, anchor: 'end' }));
  }
  b.push(`<line x1="80" y1="${rail}" x2="1200" y2="${rail}" stroke="${t.accent}" stroke-width="4" stroke-linecap="round"/>`);
  for (const [x, w] of chats) for (const p of [x + 32, x + w - 32]) b.push(`<circle cx="${p}" cy="${rail}" r="7" fill="${t.bg}" stroke="${t.accent}" stroke-width="3"/>`);
  b.push(text(80, 550, 'Postgres', { size: 17, weight: 600, fill: t.accent }));
  b.push(text(168, 550, c.base, { size: 17, fill: t.muted }));
  return svg(id, 1280, 592, t, c.title, c.desc, b);
}

// ─────────────────────────── arquitetura ───────────────────────────
const ARCH = {
  pt: {
    title: 'Arquitetura', desc: 'Agentes usam o hook e o servidor MCP. A pessoa usa o Atlas, painel web em outro repositório. Os três chamam a mesma biblioteca de domínio, que grava no Postgres. O Echo recebe capturas e grava no mesmo banco.',
    agents: ['Agentes', 'Claude Code, Codex', 'Windows e macOS'], human: ['Pessoa', 'decide e acompanha'], phone: ['Ideia solta', 'celular, terminal'],
    hook: ['Hook', 'observa a sessão e para', 'o comando antes de rodar'], mcp: ['Servidor MCP', '29 tools com contrato', 'playbooks sob demanda'],
    atlas: ['Atlas', 'painel web', 'em outro repositório'], echo: ['Echo', 'Worker na Cloudflare', 'arquivos no R2'],
    domain: ['Domínio', 'brief', 'checkpoint', 'tasks', 'histórias', 'decisões', 'sessões e custo'], one: ['uma regra,', 'três entradas'],
    pg: ['RLS por conta', 'constraints', 'transições de status', 'dependências sem ciclo', 'limites em policy', 'evento a cada escrita'],
    ev: 'eventos', web: 'web',
  },
  en: {
    title: 'Architecture', desc: 'Agents use the hook and the MCP server. The person uses Atlas, a web app in a separate repository. All three call the same domain library, which writes to Postgres. Echo receives captures and writes to the same database.',
    agents: ['Agents', 'Claude Code, Codex', 'Windows and macOS'], human: ['Person', 'decides and follows'], phone: ['Loose idea', 'phone, terminal'],
    hook: ['Hook', 'watches the session and', 'stops a call before it runs'], mcp: ['MCP server', '29 tools with contracts', 'playbooks on demand'],
    atlas: ['Atlas', 'web app', 'in a separate repository'], echo: ['Echo', 'Cloudflare Worker', 'files in R2'],
    domain: ['Domain', 'brief', 'checkpoint', 'tasks', 'stories', 'decisions', 'sessions and cost'], one: ['one set of rules,', 'three entry points'],
    pg: ['RLS per account', 'constraints', 'status transitions', 'acyclic dependencies', 'limits in policy', 'event on every write'],
    ev: 'events', web: 'web',
  },
};

function arch(t, lang, id) {
  const c = ARCH[lang];
  const b = [];
  const arrow = (x1, x2, y, label, both = false) => {
    b.push(`<line x1="${x1}" y1="${y}" x2="${x2 - 2}" y2="${y}" stroke="${t.muted}" stroke-width="1.5" marker-end="url(#${id}-a)"${both ? ` marker-start="url(#${id}-a)"` : ''}/>`);
    if (label) b.push(text((x1 + x2) / 2, y - 12, label, { size: 15, mono: true, fill: t.muted, anchor: 'middle' }));
  };
  const node = (x, y, w, h, lines, { stroke = t.strong, dash = false } = {}) => {
    b.push(box(x, y, w, h, { fill: t.surface, stroke }).replace('/>', dash ? ' stroke-dasharray="6 5"/>' : '/>'));
    b.push(text(x + 24, y + 40, lines[0], { size: 22, weight: 600, fill: t.ink }));
    lines.slice(1).forEach((l, i) => b.push(text(x + 24, y + 70 + i * 25, l, { size: 17, fill: t.muted })));
  };
  arrow(256, 360, 104, c.ev, true);
  arrow(256, 360, 244, 'stdio', true);
  arrow(256, 360, 384, c.web, true);
  arrow(256, 360, 524, 'HTTP');
  arrow(640, 712, 104, 'TS');
  arrow(640, 712, 244, 'TS');
  arrow(640, 712, 384, 'TS');
  arrow(912, 984, 244, 'SQL', true);
  arrow(640, 984, 524, 'SQL');
  node(40, 48, 216, 252, c.agents);
  node(40, 328, 216, 112, c.human);
  node(40, 468, 216, 112, c.phone);
  node(360, 48, 280, 112, c.hook);
  node(360, 188, 280, 112, c.mcp);
  node(360, 328, 280, 112, c.atlas, { dash: true });
  node(360, 468, 280, 112, c.echo);
  node(712, 48, 200, 392, c.domain);
  c.one.forEach((l, i) => b.push(text(736, 384 + i * 25, l, { size: 17, weight: 600, fill: t.accent })));
  b.push(box(984, 48, 256, 532, { fill: t.soft, stroke: t.accent }));
  b.push(text(1008, 90, 'Postgres', { size: 22, weight: 600, fill: t.accent }));
  c.pg.forEach((l, i) => {
    const y = 148 + i * 72;
    b.push(`<line x1="1008" y1="${y - 32}" x2="1216" y2="${y - 32}" stroke="${t.accent}" stroke-opacity="0.3" stroke-width="1"/>`);
    b.push(text(1008, y + 10, l, { size: 17, fill: t.ink }));
  });
  return svg(id, 1280, 628, t, c.title, c.desc, b);
}

// ─────────────────────────── vida de uma conversa ───────────────────────────
const LIFE = {
  pt: {
    title: 'A vida de uma conversa', desc: 'Cinco momentos: abrir, pegar uma task, trabalhar, gravar onde parou e fechar. Em cada um, o que o agente faz, o que o hook faz e o que fica no banco.',
    lanes: ['Agente', 'Hook', 'Banco'],
    steps: [
      ['Abre', ['lê o brief'], ['acha o projeto', 'pela pasta'], ['sessão aberta']],
      ['Pega', ['claim_task'], null, ['task com dona,', 'evento gravado']],
      ['Trabalha', ['edita, testa,', 'faz commit'], ['gates antes,', 'fatos depois'], null],
      ['Grava', ['checkpoint'], ['cobra se o', 'estado mudou'], ['perguntas,', 'próximos passos']],
      ['Fecha', null, ['soma uso e custo', 'em outro processo'], ['sessão encerrada']],
    ],
    next: 'a próxima conversa, de qualquer agente, começa daqui',
  },
  en: {
    title: 'The life of a conversation', desc: 'Five moments: open, claim a task, work, record where it stopped, and close. For each one, what the agent does, what the hook does and what stays in the database.',
    lanes: ['Agent', 'Hook', 'Database'],
    steps: [
      ['Open', ['reads the brief'], ['finds the project', 'from the folder'], ['open session']],
      ['Claim', ['claim_task'], null, ['task has an owner,', 'event recorded']],
      ['Work', ['edits, tests,', 'commits'], ['gates before,', 'facts after'], null],
      ['Record', ['checkpoint'], ['asks for it if', 'state changed'], ['questions,', 'next steps']],
      ['Close', null, ['adds up usage and', 'cost out of process'], ['closed session']],
    ],
    next: 'the next conversation, from any agent, starts here',
  },
};

function life(t, lang, id) {
  const c = LIFE[lang];
  const b = [];
  const left = 152;
  const cw = 216;
  const rows = [96, 216, 336];
  c.lanes.forEach((l, i) => {
    b.push(text(40, rows[i] + 54, l, { size: 18, weight: 600, fill: i === 2 ? t.accent : t.muted }));
    if (i) b.push(`<line x1="40" y1="${rows[i] - 12}" x2="1240" y2="${rows[i] - 12}" stroke="${t.line}" stroke-width="1.5"/>`);
  });
  c.steps.forEach(([name, ...cells], k) => {
    const x = left + k * (cw + 2);
    b.push(text(x + 12, 60, `${k + 1}`, { size: 18, mono: true, fill: t.accent }));
    b.push(text(x + 34, 60, name, { size: 22, weight: 600, fill: t.ink }));
    cells.forEach((lines, i) => {
      if (!lines) return;
      const db = i === 2;
      b.push(box(x, rows[i], cw - 12, 96, { fill: db ? t.soft : t.surface, stroke: db ? t.accent : t.strong }));
      const y0 = rows[i] + (lines.length === 1 ? 54 : 43);
      lines.forEach((l, n) => b.push(text(x + 16, y0 + n * 25, l, { size: 17, mono: /^(claim_task|checkpoint)$/.test(l), fill: t.ink })));
    });
  });
  b.push(`<path d="M1134 432 V474 Q1134 484 1124 484 H264 Q254 484 254 474 V438" fill="none" stroke="${t.accent}" stroke-width="2" marker-end="url(#${id}-a)"/>`);
  b.push(`<rect x="${694 - 250}" y="466" width="500" height="36" fill="${t.bg}"/>`);
  b.push(text(694, 490, c.next, { size: 18, weight: 600, fill: t.accent, anchor: 'middle' }));
  return svg(id, 1280, 532, t, c.title, c.desc, b);
}

// ─────────────────────────── contexto ───────────────────────────
const CTX = {
  pt: {
    title: 'Como o brief é montado', desc: 'O estado do projeto passa por quatro etapas: limitar, ordenar, medir e encolher. O resultado cabe em 2.000 tokens, e o que ficou de fora vira contagem com o caminho para buscar.',
    src: ['No banco', 'projeto', 'tasks', 'decisões', 'conversas', 'capturas'],
    steps: [['Limita', 'n por bloco,', 'vindo de policy'], ['Ordena', 'o que muda a', 'próxima ação vem antes'], ['Mede', '2 bytes por token,', 'medido em uso real'], ['Encolhe', 'em ordem fixa,', 'até caber']],
    out: ['Brief', 'até 2.000 tokens'], items: ['o que espera a pessoa', 'tasks prontas', 'quem está com o quê', 'última conversa', 'decisões vigentes'],
    rest: ['O que não coube vira contagem e aponta a tool que busca:', 'read_task, list_decisions, read_session'],
    back: 'ainda passa do teto',
  },
  en: {
    title: 'How the brief is built', desc: 'Project state goes through four steps: limit, rank, measure and shrink. The result fits in 2,000 tokens, and whatever is left out becomes a count with a way to fetch it.',
    src: ['In the database', 'project', 'tasks', 'decisions', 'conversations', 'captures'],
    steps: [['Limit', 'n per block,', 'read from policy'], ['Rank', 'what changes the', 'next action goes first'], ['Measure', '2 bytes per token,', 'from real usage'], ['Shrink', 'in a fixed order', 'until it fits']],
    out: ['Brief', 'up to 2,000 tokens'], items: ['what waits for the person', 'ready tasks', 'who has what', 'last conversation', 'standing decisions'],
    rest: ['Whatever does not fit becomes a count and names the tool to fetch it:', 'read_task, list_decisions, read_session'],
    back: 'still over budget',
  },
};

function context(t, lang, id) {
  const c = CTX[lang];
  const b = [];
  const line = (x1, y1, x2, y2) => b.push(`<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="${t.muted}" stroke-width="1.5" marker-end="url(#${id}-a)"/>`);
  b.push(box(40, 48, 216, 264, { fill: t.surface, stroke: t.strong }));
  b.push(text(64, 90, c.src[0], { size: 20, weight: 600, fill: t.ink }));
  c.src.slice(1).forEach((l, i) => b.push(text(64, 134 + i * 36, l, { size: 17, fill: t.muted })));
  const pos = [[312, 48], [588, 48], [588, 200], [312, 200]];
  line(256, 104, 310, 104);
  line(548, 104, 586, 104);
  line(706, 160, 706, 198);
  line(588, 246, 550, 246);
  line(548, 278, 586, 278);
  b.push(text(568, 334, c.back, { size: 16, fill: t.muted, anchor: 'middle' }));
  c.steps.forEach(([name, l1, l2], i) => {
    const [x, y] = pos[i];
    b.push(box(x, y, 236, 112, { fill: t.surface, stroke: t.strong }));
    b.push(text(x + 20, y + 38, name, { size: 20, weight: 600, fill: t.ink }));
    b.push(text(x + 20, y + 66, l1, { size: 17, fill: t.muted }));
    b.push(text(x + 20, y + 90, l2, { size: 17, fill: t.muted }));
  });
  line(824, 256, 886, 256);
  b.push(box(888, 48, 352, 264, { fill: t.soft, stroke: t.accent }));
  b.push(text(912, 90, c.out[0], { size: 20, weight: 600, fill: t.accent }));
  b.push(text(1216, 90, c.out[1], { size: 17, weight: 600, fill: t.accent, anchor: 'end' }));
  c.items.forEach((l, i) => b.push(text(912, 134 + i * 36, l, { size: 17, fill: t.ink })));
  b.push(`<line x1="40" y1="364" x2="1240" y2="364" stroke="${t.line}" stroke-width="1.5"/>`);
  b.push(text(40, 402, c.rest[0], { size: 17, fill: t.muted }));
  b.push(text(1240, 402, c.rest[1], { size: 16, mono: true, fill: t.ink, anchor: 'end' }));
  return svg(id, 1280, 436, t, c.title, c.desc, b);
}

// ─────────────────────────── camadas ───────────────────────────
const LAYERS = {
  pt: {
    title: 'Onde cada regra é cobrada', desc: 'Três camadas de cobrança: o hook antes da ferramenta, o servidor MCP na hora de gravar e o Postgres no dado, que vale para qualquer escritor.',
    rows: [
      ['Hook', 'antes de a ferramenta rodar', ['segredo em arquivo ou commit', 'comando de risco', 'arquivo proibido'], 'vale para clientes com o hook'],
      ['Servidor MCP', 'na hora de gravar', ['task com critério de pronto', 'checkpoint na forma certa', 'decisão só humana'], 'vale para todo cliente MCP'],
      ['Postgres', 'no próprio dado', ['conta isolada por RLS', 'transição de status válida', 'dependência sem ciclo', 'decisor humano'], 'vale para qualquer escritor, até SQL à mão'],
    ],
  },
  en: {
    title: 'Where each rule is enforced', desc: 'Three layers of enforcement: the hook before a tool runs, the MCP server at write time, and Postgres in the data itself, which applies to any writer.',
    rows: [
      ['Hook', 'before the tool runs', ['secret in a file or commit', 'risky command', 'forbidden file'], 'covers clients with the hook'],
      ['MCP server', 'at write time', ['task with a done condition', 'well-formed checkpoint', 'human-only decisions'], 'covers every MCP client'],
      ['Postgres', 'in the data itself', ['account isolated by RLS', 'valid status transition', 'no dependency cycles', 'human decider'], 'covers any writer, even hand-written SQL'],
    ],
  },
};

function layers(t, lang, id) {
  const c = LAYERS[lang];
  const b = [];
  c.rows.forEach(([name, when, rules, scope], i) => {
    const x = 208 - i * 80;
    const w = 1280 - 2 * x;
    const y = 48 + i * 144;
    const focal = i === 2;
    b.push(box(x, y, w, 120, { fill: focal ? t.soft : t.surface, stroke: focal ? t.accent : t.strong }));
    b.push(text(x + 28, y + 40, name, { size: 22, weight: 600, fill: focal ? t.accent : t.ink }));
    b.push(text(x + 208, y + 40, when, { size: 17, fill: t.muted }));
    b.push(text(x + w - 28, y + 40, scope, { size: 17, fill: focal ? t.accent : t.muted, anchor: 'end' }));
    const gap = 12;
    const cw = (w - 56 - gap * (rules.length - 1)) / rules.length;
    rules.forEach((r, k) => {
      const cx = x + 28 + k * (cw + gap);
      b.push(box(cx, y + 60, cw, 40, { fill: t.bg, stroke: t.line, rx: 8, width: 1 }));
      b.push(text(cx + cw / 2, y + 86, r, { size: 17, fill: t.ink, anchor: 'middle' }));
    });
  });
  return svg(id, 1280, 504, t, c.title, c.desc, b);
}

// ─────────────────────────── terminal ───────────────────────────
// Saída real de `npm run demo`, com as linhas longas cortadas em «…».
const TERM = [
  ['claude-code@windows', 'create_task', ['[GATE_REJECTED] G7 DoR (create_task): recusado, nada foi gravado.', "- done_when é obrigatório para kind='build' …: como se verifica que acabou."], 'no'],
  ['codex@mac', "claim_task('8b4a52c2')", ['{"claimed":false,"reason":"task em \'claimed\' com claude-code … sinal há 0 min",', ' "hint":"para assumir: claim_task(task_id, take_over=true) …"}'], 'wait'],
  ['codex@mac', "accept_decision('cbf206f2')", ['[GATE_REJECTED] G9 decisão só humana: recusado, nada foi gravado.'], 'no'],
  ['hook', 'git push --force', ['ASK  [infinitum G5 git-force-push] push forçado reescreve histórico remoto. …'], 'wait'],
  ['hook', 'Write config.ts com chave da AWS', ['DENY [infinitum G4 aws-access-key] O texto parece conter um segredo …'], 'no'],
  ['sql', 'SELECT count(*) FROM task', ['conta da demo: 6 tasks', 'outra conta:   0 tasks'], 'ok'],
];

function terminal(id) {
  const t = THEMES.dark;
  const tone = { no: '#d0756c', wait: t.accent, ok: '#8fb899' };
  const b = [];
  for (let i = 0; i < 3; i++) b.push(`<circle cx="${36 + i * 24}" cy="32" r="6" fill="${t.strong}"/>`);
  b.push(text(640, 38, 'npm run demo', { size: 16, mono: true, fill: t.muted, anchor: 'middle' }));
  b.push(`<line x1="1" y1="60" x2="1279" y2="60" stroke="${t.line}" stroke-width="1.5"/>`);
  let y = 108;
  TERM.forEach(([who, call, out, kind], i) => {
    b.push(`<g class="s" style="animation-delay:${(0.4 + i * 0.9).toFixed(1)}s">`);
    b.push(`<text x="40" y="${y}" font-family="${MONO}" font-size="22" fill="${t.ink}" xml:space="preserve"><tspan fill="${t.muted}">${esc(who)}</tspan>  ${esc(call)}</text>`);
    out.forEach((l) => { y += 32; b.push(text(64, y, l, { size: 21, mono: true, fill: tone[kind] })); });
    b.push('</g>');
    y += 52;
  });
  const h = y - 52 + 40;
  // Sem animação (ou com movimento reduzido) o quadro inteiro aparece de uma vez.
  const style = '\n<style>@media (prefers-reduced-motion: no-preference){.s{animation:in .36s cubic-bezier(.2,0,0,1) both}@keyframes in{from{opacity:0;transform:translateY(8px)}to{opacity:1;transform:none}}}</style>';
  return svg(id, 1280, h, t, 'npm run demo', 'Saída real da demonstração: uma task sem critério de pronto é recusada, uma reserva em uso é avisada, um agente não aprova decisão, o hook para push forçado e chave da AWS, e outra conta vê zero tasks.', b, style);
}

for (const [theme, t] of Object.entries(THEMES)) {
  for (const lang of ['pt', 'en']) {
    for (const [name, draw] of Object.entries({ hero, architecture: arch, lifecycle: life, context, layers })) {
      const id = `${name}-${lang}-${theme}`;
      writeFileSync(path.join(HERE, `${id}.svg`), draw(t, lang, id));
    }
  }
}
writeFileSync(path.join(HERE, 'demo.svg'), terminal('demo'));
