// Text for a Jira description or comment, turned into Atlassian Document Format (ADF), the one
// format Jira Cloud shows with its formatting. Copilot writes Jira wiki markup (h3., *bold*,
// {{code}}) or Markdown; Jira would show that markup as text. Clearsky's twg door turns it into
// HTML (through ADF) before twg sees it, and tells twg it's HTML (twgTextArgs).

const ENTITIES = { '&quot;': '"', '&#34;': '"', '&#39;': "'", '&apos;': "'", '&amp;': '&', '&lt;': '<', '&gt;': '>', '&nbsp;': ' ' };
const decode = (s) => s.replace(/&(?:quot|#34|#39|apos|amp|lt|gt|nbsp);/g, (m) => ENTITIES[m]);

// Wiki markup has signs Markdown never uses; without them it's read as Markdown.
export const isWiki = (s) => /^\s*h[1-6]\.\s|\{\{.+?\}\}|^\s*\{(code|noformat|quote|panel)[:}]|^\s*\|\||^\s*bq\.\s|\[[^\]|\n]+\|https?:\/\/[^\]]+\]/m.test(s);

const text = (t, marks) => (t ? [{ type: 'text', text: t, ...(marks?.length ? { marks } : {}) }] : []);
const withMark = (nodes, mark) => nodes.map((n) => (n.type === 'text' && !(n.marks || []).some((m) => m.type === 'code') ? { ...n, marks: [...(n.marks || []), mark] } : n));
const link = (href) => ({ type: 'link', attrs: { href } });

// Inline formatting, as ADF text nodes with marks.
function inline(s, wiki) {
  const rules = wiki ? [
    [/\{\{(.+?)\}\}/, (m) => text(m[1], [{ type: 'code' }])],
    [/\[([^\]|\n]+)\|(https?:\/\/[^\]\s]+)\]/, (m) => withMark(inline(m[1], wiki), link(m[2]))],
    [/\[(https?:\/\/[^\]\s]+)\]/, (m) => text(m[1], [link(m[1])])],
    [/(?<![\w*])\*(?!\s)([^*\n]+?)\*(?!\w)/, (m) => withMark(inline(m[1], wiki), { type: 'strong' })],
    [/(?<!\w)_(?!\s)([^_\n]+?)_(?!\w)/, (m) => withMark(inline(m[1], wiki), { type: 'em' })],
    [/(?<![\w-])-(?![\s-])([^-\n]+?)-(?![\w-])/, (m) => withMark(inline(m[1], wiki), { type: 'strike' })],
    [/(?<!\w)\+(?!\s)([^+\n]+?)\+(?!\w)/, (m) => withMark(inline(m[1], wiki), { type: 'underline' })],
    [/https?:\/\/[^\s<>)\]|]+/, (m) => text(m[0], [link(m[0])])],
  ] : [
    [/`([^`\n]+)`/, (m) => text(m[1], [{ type: 'code' }])],
    [/\[([^\]\n]+)\]\((https?:\/\/[^)\s]+)\)/, (m) => withMark(inline(m[1], wiki), link(m[2]))],
    [/\*\*(?!\s)(.+?)\*\*/, (m) => withMark(inline(m[1], wiki), { type: 'strong' })],
    [/__(?!\s)(.+?)__/, (m) => withMark(inline(m[1], wiki), { type: 'strong' })],
    [/(?<![\w*])\*(?![\s*])([^*\n]+?)\*(?![\w*])/, (m) => withMark(inline(m[1], wiki), { type: 'em' })],
    [/(?<!\w)_(?![\s_])([^_\n]+?)_(?!\w)/, (m) => withMark(inline(m[1], wiki), { type: 'em' })],
    [/~~(?!\s)(.+?)~~/, (m) => withMark(inline(m[1], wiki), { type: 'strike' })],
    [/<?(https?:\/\/[^\s<>)\]]+)>?/, (m) => text(m[1], [link(m[1])])],
  ];
  const out = [];
  let rest = s;
  while (rest) {
    let best = null;
    for (const [re, make] of rules) {
      const m = rest.match(re);
      if (m && (!best || m.index < best.m.index)) best = { m, make };
    }
    if (!best) { out.push(...text(rest)); break; }
    out.push(...text(rest.slice(0, best.m.index)), ...best.make(best.m));
    rest = rest.slice(best.m.index + best.m[0].length);
  }
  // Join neighbouring plain texts, so the document stays tidy.
  return out.reduce((a, n) => {
    const p = a[a.length - 1];
    if (p && p.type === 'text' && !p.marks && n.type === 'text' && !n.marks) p.text += n.text; else a.push({ ...n });
    return a;
  }, []);
}

const para = (lines, wiki) => {
  const content = [];
  lines.forEach((l, i) => {
    if (i) content.push(wiki ? { type: 'hardBreak' } : { type: 'text', text: ' ' });
    content.push(...inline(l.trim(), wiki));
  });
  return { type: 'paragraph', content: content.reduce((a, n) => {
    const p = a[a.length - 1];
    if (p && p.type === 'text' && !p.marks && n.type === 'text' && !n.marks) p.text += n.text; else a.push({ ...n });
    return a;
  }, []) };
};

// Nested lists from [{ depth, ordered, text }] items.
function lists(items, wiki) {
  const build = (start, depth) => {
    const ordered = items[start].ordered;
    const list = { type: ordered ? 'orderedList' : 'bulletList', content: [] };
    let i = start;
    while (i < items.length && items[i].depth >= depth) {
      if (items[i].depth > depth) {
        const [sub, next] = build(i, items[i].depth);
        const last = list.content[list.content.length - 1];
        if (last) last.content.push(sub); else list.content.push({ type: 'listItem', content: [{ type: 'paragraph', content: [] }, sub] });
        i = next;
        continue;
      }
      if (items[i].ordered !== ordered) break;
      list.content.push({ type: 'listItem', content: [para([items[i].text], wiki)] });
      i++;
    }
    return [list, i];
  };
  const out = [];
  let i = 0;
  while (i < items.length) { const [l, next] = build(i, items[i].depth); out.push(l); i = next; }
  return out;
}

function blocks(src, wiki) {
  const lines = src.replace(/\r\n?/g, '\n').split('\n');
  const out = [];
  let paraLines = [], items = [];
  const flush = () => {
    if (paraLines.length) { out.push(para(paraLines, wiki)); paraLines = []; }
    if (items.length) { out.push(...lists(items, wiki)); items = []; }
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    // Code and other blocks that span lines.
    const wb = wiki && line.match(/^\s*\{(code|noformat|quote|panel)(?::([^}]*))?\}(.*)$/);
    const fence = !wiki && line.match(/^\s*(```+|~~~+)\s*([\w+-]*)\s*$/);
    if (wb || fence) {
      flush();
      const body = [];
      if (wb) {
        const end = new RegExp(`\\{${wb[1]}\\}`);
        let rest = wb[3];
        while (!end.test(rest) && i + 1 < lines.length) { body.push(rest); rest = lines[++i]; }
        body.push(rest.split(end)[0]);
        const content = body.join('\n').replace(/^\n+|\n+$/g, '');
        if (wb[1] === 'code' || wb[1] === 'noformat') {
          const lang = wb[1] === 'code' && wb[2] && !wb[2].includes('=') ? wb[2] : null;
          out.push({ type: 'codeBlock', ...(lang ? { attrs: { language: lang } } : {}), content: text(content) });
        } else if (wb[1] === 'quote') out.push({ type: 'blockquote', content: blocks(content, wiki).filter((b) => b.type === 'paragraph' || /List$/.test(b.type)) });
        else out.push({ type: 'panel', attrs: { panelType: 'info' }, content: blocks(content, wiki).filter((b) => b.type === 'paragraph' || /List$|^heading$/.test(b.type)) });
      } else {
        while (i + 1 < lines.length && !lines[i + 1].trim().startsWith(fence[1])) body.push(lines[++i]);
        i++;
        out.push({ type: 'codeBlock', ...(fence[2] ? { attrs: { language: fence[2] } } : {}), content: text(body.join('\n')) });
      }
      continue;
    }
    const h = wiki ? line.match(/^\s*h([1-6])\.\s+(.*)$/) : line.match(/^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/);
    if (h) { flush(); out.push({ type: 'heading', attrs: { level: wiki ? Number(h[1]) : h[1].length }, content: inline(h[2], wiki) }); continue; }
    if (wiki ? /^\s*-{4,}\s*$/.test(line) : /^\s{0,3}([-*_])(\s*\1){2,}\s*$/.test(line)) { flush(); out.push({ type: 'rule' }); continue; }
    const q = wiki ? line.match(/^\s*bq\.\s+(.*)$/) : line.match(/^\s{0,3}>\s?(.*)$/);
    if (q) {
      flush();
      const ql = [q[1]];
      while (!wiki && i + 1 < lines.length && /^\s{0,3}>/.test(lines[i + 1])) ql.push(lines[++i].replace(/^\s{0,3}>\s?/, ''));
      out.push({ type: 'blockquote', content: blocks(ql.join('\n'), wiki).filter((b) => b.type === 'paragraph' || /List$/.test(b.type)) });
      continue;
    }
    const li = wiki ? line.match(/^\s*([*#]+|-)\s+(.*)$/) : line.match(/^(\s*)([-*+]|\d+[.)])\s+(.*)$/);
    if (li) {
      if (paraLines.length) { out.push(para(paraLines, wiki)); paraLines = []; }
      if (wiki) items.push({ depth: li[1] === '-' ? 1 : li[1].length, ordered: li[1].endsWith('#'), text: li[2] });
      else items.push({ depth: 1 + Math.floor(li[1].replace(/\t/g, '    ').length / 2), ordered: /\d/.test(li[2]), text: li[3] });
      continue;
    }
    // Tables: wiki ||head|| and |cell|, or Markdown | a | b | with a |---| line under the head.
    if (line.trim().startsWith('|')) {
      flush();
      const rows = [];
      i--;
      while (i + 1 < lines.length && lines[i + 1].trim().startsWith('|')) {
        const l = lines[++i].trim();
        if (!wiki && /^\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?$/.test(l)) { if (rows.length) rows[rows.length - 1].head = true; continue; }
        const cells = [];
        if (wiki) {
          const parts = l.replace(/\|+\s*$/, '').split(/(\|\|?)/).filter((x) => x !== '');
          let tag = 'tableCell';
          for (const c of parts) { if (c === '||') tag = 'tableHeader'; else if (c === '|') tag = 'tableCell'; else cells.push({ tag, text: c.trim() }); }
        } else for (const c of l.replace(/^\||\|$/g, '').split('|')) cells.push({ tag: 'tableCell', text: c.trim() });
        rows.push({ cells });
      }
      out.push({ type: 'table', content: rows.map((r) => ({ type: 'tableRow', content: r.cells.map((c) => ({ type: r.head ? 'tableHeader' : c.tag, content: [para([c.text], wiki)] })) })) });
      continue;
    }
    if (!line.trim()) { flush(); continue; }
    if (items.length) { out.push(...lists(items, wiki)); items = []; }
    paraLines.push(line);
  }
  flush();
  return out;
}

// The text as an ADF document. Text that's already ADF JSON is left to the caller.
export function toAdf(src) {
  const s = decode(String(src ?? ''));
  return { type: 'doc', version: 1, content: blocks(s, isWiki(s)) };
}

// ADF as the HTML twg takes. twg checks its HTML against a fixed list of tags, attributes and
// classes and refuses the whole text over one thing it doesn't know (target="_blank" on a link,
// <b>, class="panel"), so this writes only what that list holds. The app's own view of a ticket
// (adfToHtml in jira-rich.mjs) adds its own classes and link attributes; this must not.
const escHtml = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const PANELS = new Set(['info', 'note', 'tip', 'warning', 'error', 'success']);
const MARK_TAGS = { strong: 'strong', em: 'em', code: 'code', strike: 's', underline: 'u' };

function jiraMarks(t, list = []) {
  let h = escHtml(t);
  for (const m of list) {
    const href = String(m.attrs?.href || '').trim();
    if (MARK_TAGS[m.type]) h = `<${MARK_TAGS[m.type]}>${h}</${MARK_TAGS[m.type]}>`;
    else if (m.type === 'subsup') h = m.attrs?.type === 'sub' ? `<sub>${h}</sub>` : `<sup>${h}</sup>`;
    else if (m.type === 'link' && /^https?:\/\//i.test(href)) h = `<a href="${escHtml(href)}">${h}</a>`;
  }
  return h;
}

export function adfToJiraHtml(node) {
  if (!node) return '';
  if (Array.isArray(node)) return node.map(adfToJiraHtml).join('');
  if (typeof node !== 'object') return '';
  const at = node.attrs || {};
  const wrap = (tag, attrs = '') => `<${tag}${attrs}>${adfToJiraHtml(node.content)}</${tag}>`;
  switch (node.type) {
    case 'doc': return adfToJiraHtml(node.content);
    case 'text': return jiraMarks(node.text, node.marks);
    case 'hardBreak': return '<br>';
    case 'paragraph': return wrap('p');
    case 'heading': return wrap(`h${Math.min(6, Math.max(1, Number(at.level) || 3))}`);
    case 'bulletList': return wrap('ul');
    case 'orderedList': return wrap('ol', Number(at.order) > 1 ? ` start="${Number(at.order)}"` : '');
    case 'listItem': return wrap('li');
    case 'taskList': case 'decisionList': return wrap('ul');
    case 'taskItem': case 'decisionItem': return `<li><p>${node.type === 'decisionItem' ? '◆' : at.state === 'DONE' ? '☑' : '☐'} ${adfToJiraHtml(node.content)}</p></li>`;
    case 'expand': case 'nestedExpand': return `<details><summary>${escHtml(at.title || 'Details')}</summary>${adfToJiraHtml(node.content)}</details>`;
    case 'status': case 'mention': return escHtml(at.text || '');
    case 'blockquote': return wrap('blockquote');
    case 'rule': return '<hr>';
    case 'codeBlock': {
      const lang = /^[\w+#.-]+$/.test(at.language || '') ? ` data-language="${at.language}"` : '';
      return `<pre><code${lang}>${escHtml((node.content || []).map((t) => t.text || '').join(''))}</code></pre>`;
    }
    case 'panel': return wrap('div', ` data-type="panel-${PANELS.has(at.panelType) ? at.panelType : 'info'}"`);
    case 'table': return wrap('table');
    case 'tableRow': return wrap('tr');
    case 'tableHeader': return wrap('th');
    case 'tableCell': return wrap('td');
    default: return adfToJiraHtml(node.content);
  }
}

export const looksAdf = (s) => /^\s*\{[\s\S]*"type"\s*:\s*"doc"/.test(s);
export const hasMarkup = (s) => /\n|&(?:quot|#34|#39|amp|lt|gt);|\{\{|\*\*|`|^\s*(h[1-6]\.|#{1,6}\s|[-*#]\s)|\[[^\]]+\]\(|\[[^\]|]+\|/m.test(s);

// twg's text flags and the format flag that goes with each (twg converts only the matching one).
const TEXT_FLAGS = { '--description': '--description-format', '--body': '--body-format', '--transition-comment': '--transition-comment-format' };
const textFlagOf = (a) => {
  const m = a.match(/^(--(?:description|body|transition-comment))(-file)?(?:=(.*))?$/s);
  return m ? { name: m[1], file: !!m[2], value: m[3] } : null;
};

// twg's arguments with --description/--body/--transition-comment text (or its -file, read from
// `cwd`) written in Markdown or Jira wiki markup given to twg as HTML, with the format flag
// that says so, so Jira shows the headings, lists and code instead of "## Goal" or "h3. Goal".
// A short plain line, ADF, or text whose format the command already names is left as it is.
// File paths go on absolute (twg runs from Clearsky's folder, not the chat's); converted text
// from a file goes in a new private file (`writeFile(name, text)` returns its path).
export function twgTextArgs(argv, readFile, cwd, writeFile) {
  const out = [];
  const abs = (f) => (f.startsWith('/') || !cwd ? f : `${cwd.replace(/\/$/, '')}/${f}`);
  const formatted = new Set(argv.map((a) => a.split('=')[0]).filter((a) => Object.values(TEXT_FLAGS).includes(a)));
  const add = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const flag = textFlagOf(a);
    if (!flag) { out.push(a); continue; }
    const inline = flag.value !== undefined;
    const val = inline ? flag.value : argv[i + 1];
    if (val === undefined) { out.push(a); continue; }
    if (!inline) i++;
    const given = `${flag.name}${flag.file ? '-file' : ''}`;
    const fmt = TEXT_FLAGS[flag.name];
    let text = val;
    if (flag.file) { try { text = readFile(abs(val)); } catch { out.push(given, abs(val)); continue; } }
    if (formatted.has(fmt) || looksAdf(text) || !hasMarkup(text) || !/\S/.test(text)) { out.push(given, flag.file ? abs(val) : val); continue; }
    const html = adfToJiraHtml(toAdf(text));
    if (flag.file && writeFile) out.push(given, writeFile(`${flag.name.slice(2)}.html`, html));
    else out.push(flag.name, html);
    add.push(fmt, 'html');
  }
  return [...out, ...add];
}

// ADF that holds only plain paragraphs: what Jira keeps when it's sent wiki markup or Markdown
// as text. Their text, one paragraph per blank-line-separated block; null for anything richer.
export function plainAdfText(doc) {
  if (!doc || doc.type !== 'doc' || !Array.isArray(doc.content)) return null;
  const paras = [];
  for (const b of doc.content) {
    if (b.type !== 'paragraph') return null;
    let t = '';
    for (const n of b.content || []) {
      if (n.type === 'hardBreak') t += '\n';
      else if (n.type === 'text' && !(n.marks || []).some((m) => m.type !== 'link')) t += n.text || '';
      else return null;
    }
    paras.push(t);
  }
  return paras.join('\n\n');
}

// Wiki markup or Markdown signs that only show as text when Jira takes them literally.
export const hasLiteralMarkup = (s) => isWiki(s) || /^\s*(#{1,6}\s|```)|\*\*[^*\n]+\*\*|^\s*[-*]\s.+\n\s*[-*]\s/m.test(s);
