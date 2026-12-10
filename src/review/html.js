// Canonical blocks → HTML for the review page. Zero dependencies and
// escape-first: every character that reaches the page from a document goes
// through esc(); the only markup emitted is what this file writes itself.
// Raw HTML inside Markdown is therefore shown as text, never interpreted.
import { contentOf } from 'read-better';
import { diffSeq } from '../core/seq.js';
import { similarity } from '../core/blockdiff.js';
import { wordDiff } from './worddiff.js';

const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => ESCAPES[ch]);
}

// Screen-reader text for inline marks; colour and strike/underline alone
// would be invisible to anyone not looking at the page.
const INS_OPEN = '<ins><span class="vh">Added: </span>';
const DEL_OPEN = '<del><span class="vh">Removed: </span>';
const MARK_END = '<span class="vh"> (end)</span>';

/** Only these targets become real links. A review page is a single file
 *  opened from disk: relative links and #anchors have nowhere to go, and
 *  anything else (javascript:, data:, file: …) has no business being live. */
function safeHref(url) {
  return /^(https?:\/\/|mailto:)/i.test(url) && !/[\s<>"'`]/.test(url) ? url : null;
}

const INLINE = new RegExp([
  '(?<code>(`+)([^`\\n]|[^`\\n][^\\n]*?[^`\\n])\\2(?!`))',
  '(?<image>!\\[(?<alt>[^\\]\\n]*)\\]\\((?<src>(?:[^()\\n]|\\([^()\\n]*\\))*)\\))',
  '(?<link>\\[(?<text>[^\\]\\n]*)\\]\\((?<href>(?:[^()\\s]|\\([^()\\s]*\\))*)(?:\\s+"[^"\\n]*")?\\))',
  '(?<auto><(?<autourl>(?:https?:\\/\\/|mailto:)[^>\\s]+)>)',
  '(?<br><br\\s*\\/?>)',
  '(?<strong>\\*\\*(?<s1>[^*\\n]+)\\*\\*|(?<![\\p{L}\\p{N}_])__(?<s2>[^_\\n]+)__(?![\\p{L}\\p{N}_]))',
  '(?<strike>~~(?<k1>[^~\\n]+)~~)',
  '(?<em>\\*(?<e1>[^*\\s](?:[^*\\n]*[^*\\s])?)\\*|(?<![\\p{L}\\p{N}_])_(?<e2>[^_\\s](?:[^_\\n]*[^_\\s])?)_(?![\\p{L}\\p{N}_]))',
  '(?<escape>\\\\(?<escaped>[\\\\`*_{}\\[\\]()#+\\-.!|<>~]))',
  '(?<para>\\n[^\\S\\n]*\\n\\s*)',
  '(?<soft>\\n)',
].join('|'), 'gu');

/** Render the small inline subset: code spans, links, images (as text
 *  placeholders), strong, emphasis, strikethrough, <br>, backslash escapes. */
export function renderInline(text) {
  const source = String(text ?? '');
  let out = '';
  let last = 0;
  for (const match of source.matchAll(INLINE)) {
    out += esc(source.slice(last, match.index));
    last = match.index + match[0].length;
    const g = match.groups;
    if (g.code !== undefined) out += `<code>${esc(match[3].trim() || match[3])}</code>`;
    else if (g.image !== undefined) out += `<span class="img-ph">[image: ${esc(g.alt || g.src)}]</span>`;
    else if (g.link !== undefined) {
      const href = safeHref(g.href);
      const label = renderInline(g.text || g.href);
      out += href
        ? `<a href="${esc(href)}" target="_blank" rel="noopener noreferrer">${label}</a>`
        : `<span class="link-local" title="${esc(g.href)}">${label}</span>`;
    } else if (g.auto !== undefined) {
      const href = safeHref(g.autourl);
      out += href
        ? `<a href="${esc(href)}" target="_blank" rel="noopener noreferrer">${esc(g.autourl)}</a>`
        : esc(match[0]);
    } else if (g.br !== undefined) out += '<br>';
    else if (g.strong !== undefined) out += `<strong>${renderInline(g.s1 ?? g.s2)}</strong>`;
    else if (g.strike !== undefined) out += `<s>${renderInline(g.k1)}</s>`;
    else if (g.em !== undefined) out += `<em>${renderInline(g.e1 ?? g.e2)}</em>`;
    else if (g.escape !== undefined) out += esc(g.escaped);
    else if (g.para !== undefined) out += '<br><br>';
    else if (g.soft !== undefined) out += ' ';
  }
  return out + esc(source.slice(last));
}

/** Word-diff runs → inline HTML. Runs never split an inline construct. */
function renderRuns(runs) {
  return runs.map((run) => {
    const html = renderInline(run.text);
    if (run.op === 'ins') return `${INS_OPEN}${html}${MARK_END}</ins>`;
    if (run.op === 'del') return `${DEL_OPEN}${html}${MARK_END}</del>`;
    return html;
  }).join('');
}

function proseDiff(before, after) {
  return renderRuns(wordDiff(before, after).runs);
}

function headingTag(level) {
  // The page owns h1 (title) and h2 (file); document headings start at h3.
  return `h${Math.min(6, Math.max(1, level ?? 1) + 2)}`;
}

/** A list item's text carries flattened nesting as "\n  - child" lines. */
function splitItem(text) {
  const [head, ...children] = String(text ?? '').split('\n  - ');
  return { head, children };
}

function renderItemBody(text, inline = renderInline) {
  const { head, children } = splitItem(text);
  const nested = children.length
    ? `<ul>${children.map((child) => `<li>${renderInline(child)}</li>`).join('')}</ul>`
    : '';
  return inline(head) + nested;
}

const itemText = (item) => (typeof item === 'string' ? item : item.text);
const itemState = (item) => (typeof item === 'string' ? null : item.state);

function taskMark(state) {
  if (state === null) return '';
  return state === 'done'
    ? '<span class="task done" role="img" aria-label="Done">&#9745;</span> '
    : '<span class="task" role="img" aria-label="To do">&#9744;</span> ';
}

function listTag(block) {
  return block.type === 'list' && block.ordered ? 'ol' : 'ul';
}

function renderTable(rows, cell = (text) => renderInline(text)) {
  const [head, ...body] = rows ?? [];
  if (!head) return '';
  const th = head.map((c, col) => `<th scope="col">${cell(c, 0, col)}</th>`).join('');
  const trs = body.map((row, r) => `<tr>${row.map((c, col) => `<td>${cell(c, r + 1, col)}</td>`).join('')}</tr>`).join('');
  return `<div class="table-wrap"><table><thead><tr>${th}</tr></thead><tbody>${trs}</tbody></table></div>`;
}

/** Render one block as it stands (no diff marks). */
export function renderBlock(block) {
  switch (block.type) {
    case 'heading': {
      const tag = headingTag(block.level);
      return `<${tag} class="md-h md-h${Math.min(6, block.level ?? 1)}">${renderInline(block.text)}</${tag}>`;
    }
    case 'paragraph':
      return `<p>${renderInline(block.text)}</p>`;
    case 'code':
      return `<pre class="code"${block.language ? ` data-lang="${esc(block.language)}"` : ''}><code>${esc(block.text)}</code></pre>`;
    case 'quote':
      return `<blockquote><p>${renderInline(block.text)}</p></blockquote>`;
    case 'list':
    case 'tasks': {
      const tag = listTag(block);
      const items = (block.items ?? []).map((item) => `<li>${taskMark(itemState(item))}${renderItemBody(itemText(item))}</li>`).join('');
      return `<${tag}${block.type === 'tasks' ? ' class="tasks"' : ''}>${items}</${tag}>`;
    }
    case 'table':
      return renderTable(block.rows);
    case 'rule':
      return '<hr>';
    case 'frontmatter':
      return `<details class="frontmatter"><summary>Page metadata</summary><pre class="code"><code>${esc(block.text)}</code></pre></details>`;
    default:
      return `<p>${renderInline(contentOf(block))}</p>`;
  }
}

/**
 * Walk a diffSeq result and, inside each changed region, pair a removed
 * element with an added one that resembles it — so an edit reads as one
 * edited thing rather than a delete plus an insert. Pairing is in order:
 * each removed element takes the first unused added element at or after the
 * previous match, and anything added before it is emitted first, keeping the
 * new document's order. `alike` decides resemblance (word overlap by default).
 * Yields { op: 'same'|'del'|'ins'|'pair', a?, b? } with indexes into the inputs.
 */
function pairEdits(steps, textA, textB, alike = (x, y) => similarity(x, y) >= 0.4) {
  const out = [];
  let i = 0;
  while (i < steps.length) {
    if (steps[i].op === 'same') { out.push(steps[i]); i += 1; continue; }
    const dels = [];
    const inss = [];
    while (i < steps.length && steps[i].op !== 'same') {
      (steps[i].op === 'del' ? dels : inss).push(steps[i]);
      i += 1;
    }
    let nextIns = 0;
    for (const del of dels) {
      let match = -1;
      for (let k = nextIns; k < inss.length; k += 1) {
        if (alike(textA(del.a), textB(inss[k].b), del.a, inss[k].b)) { match = k; break; }
      }
      if (match < 0) { out.push(del); continue; }
      for (; nextIns < match; nextIns += 1) out.push(inss[nextIns]);
      out.push({ op: 'pair', a: del.a, b: inss[match].b });
      nextIns = match + 1;
    }
    for (; nextIns < inss.length; nextIns += 1) out.push(inss[nextIns]);
  }
  return out;
}

/** Word-diff runs as plain escaped text (code is never inline-formatted). */
function renderPlainRuns(runs) {
  return runs.map((run) => {
    if (run.op === 'ins') return `${INS_OPEN}${esc(run.text)}${MARK_END}</ins>`;
    if (run.op === 'del') return `${DEL_OPEN}${esc(run.text)}${MARK_END}</del>`;
    return esc(run.text);
  }).join('');
}

/** Line-level diff for code and frontmatter. Inside a changed region, a
 *  removed and an added line that resemble each other collapse into one
 *  line with the differing words marked — "replicas=2" → "replicas=4"
 *  should not read as a whole-line rewrite. */
function renderLineDiff(before, after) {
  const a = String(before ?? '').split('\n');
  const b = String(after ?? '').split('\n');
  const delLine = (text) => `<span class="ln del">${DEL_OPEN}${esc(text)}${MARK_END}</del></span>`;
  const insLine = (text) => `<span class="ln ins">${INS_OPEN}${esc(text)}${MARK_END}</ins></span>`;
  if (a.length * b.length > 4_000_000) return `${delLine(before)}\n${insLine(after)}`;

  const out = pairEdits(diffSeq(a, b), (k) => a[k], (k) => b[k]).map((step) => {
    if (step.op === 'same') return `<span class="ln">${esc(b[step.b])}</span>`;
    if (step.op === 'del') return delLine(a[step.a]);
    if (step.op === 'ins') return insLine(b[step.b]);
    return `<span class="ln chg">${renderPlainRuns(wordDiff(a[step.a], b[step.b]).runs)}</span>`;
  });
  return out.join('\n');
}

/**
 * Item-level diff for lists and task lists. Exact matches anchor the
 * alignment; between anchors, a removed and an added item that resemble each
 * other are shown as one edited item instead of a delete plus an insert.
 */
function renderListDiff(before, after) {
  const a = before.items ?? [];
  const b = after.items ?? [];
  const stateMark = (oldItem, newItem) => (itemState(oldItem) !== itemState(newItem)
    ? `${DEL_OPEN}${taskMark(itemState(oldItem))}${MARK_END}</del>${INS_OPEN}${taskMark(itemState(newItem))}${MARK_END}</ins>`
    : taskMark(itemState(newItem)));
  const steps = pairEdits(diffSeq(a, b, itemText), (k) => itemText(a[k]), (k) => itemText(b[k]));
  const out = steps.map((step) => {
    if (step.op === 'del') {
      const item = a[step.a];
      return `<li class="li-removed">${DEL_OPEN}${taskMark(itemState(item))}${renderItemBody(itemText(item))}${MARK_END}</del></li>`;
    }
    if (step.op === 'ins') return addedItem(b[step.b]);
    const oldItem = a[step.a];
    const newItem = b[step.b];
    if (step.op === 'same') {
      const changed = itemState(oldItem) !== itemState(newItem);
      return `<li${changed ? ' class="li-changed"' : ''}>${stateMark(oldItem, newItem)}${renderItemBody(itemText(newItem))}</li>`;
    }
    const oldParts = splitItem(itemText(oldItem));
    const newParts = splitItem(itemText(newItem));
    const head = oldParts.head === newParts.head ? renderInline(newParts.head) : proseDiff(oldParts.head, newParts.head);
    return `<li class="li-changed">${stateMark(oldItem, newItem)}${head}${renderNestedDiff(oldParts.children, newParts.children)}</li>`;
  });
  const tag = listTag(after);
  return `<${tag}${after.type === 'tasks' ? ' class="tasks"' : ''}>${out.join('')}</${tag}>`;
}

function addedItem(item) {
  return `<li class="li-added">${INS_OPEN}${taskMark(itemState(item))}${renderItemBody(itemText(item))}${MARK_END}</ins></li>`;
}

function renderNestedDiff(oldChildren, newChildren) {
  const steps = pairEdits(diffSeq(oldChildren, newChildren), (k) => oldChildren[k], (k) => newChildren[k]);
  const items = steps.map((step) => {
    if (step.op === 'same') return `<li>${renderInline(newChildren[step.b])}</li>`;
    if (step.op === 'del') return `<li class="li-removed">${DEL_OPEN}${renderInline(oldChildren[step.a])}${MARK_END}</del></li>`;
    if (step.op === 'ins') return `<li class="li-added">${INS_OPEN}${renderInline(newChildren[step.b])}${MARK_END}</ins></li>`;
    return `<li class="li-changed">${proseDiff(oldChildren[step.a], newChildren[step.b])}</li>`;
  });
  return items.length ? `<ul>${items.join('')}</ul>` : '';
}

/** Align rows, then mark cells: an inserted row reads as one added row, and
 *  an edited row shows which cells changed, whatever happened around it. */
function renderTableDiff(before, after) {
  const a = before.rows ?? [];
  const b = after.rows ?? [];
  if (!a.length || !b.length) return renderTable(b);
  const width = Math.max(...a.map((row) => row.length), ...b.map((row) => row.length));
  const pad = (row) => [...row, ...new Array(width - row.length).fill('')];
  const rowKey = (row) => row.join('\u0001');
  const cellDiff = (oldRow, newRow) => pad(newRow).map((text, col) => {
    const old = oldRow[col] ?? '';
    return old === text ? renderInline(text) : proseDiff(old, text);
  });
  const head = cellDiff(a[0], b[0]).map((html) => `<th scope="col">${html}</th>`).join('');
  const bodyA = a.slice(1);
  const bodyB = b.slice(1);
  // A row is usually named by its first cell ("port", "workers"): the same
  // name is the same row, however much of the rest was rewritten.
  const sameRow = (x, y, i, j) => (bodyA[i][0] !== '' && bodyA[i][0] === bodyB[j][0]) || similarity(x, y) >= 0.4;
  const steps = pairEdits(diffSeq(bodyA, bodyB, rowKey), (k) => bodyA[k].join(' '), (k) => bodyB[k].join(' '), sameRow);
  const trs = steps.map((step) => {
    if (step.op === 'same') return `<tr>${pad(bodyB[step.b]).map((c) => `<td>${renderInline(c)}</td>`).join('')}</tr>`;
    if (step.op === 'del') return `<tr class="tr-removed">${pad(bodyA[step.a]).map((c) => `<td>${DEL_OPEN}${renderInline(c)}${MARK_END}</del></td>`).join('')}</tr>`;
    if (step.op === 'ins') return `<tr class="tr-added">${pad(bodyB[step.b]).map((c) => `<td>${INS_OPEN}${renderInline(c)}${MARK_END}</ins></td>`).join('')}</tr>`;
    return `<tr class="tr-changed">${cellDiff(bodyA[step.a], bodyB[step.b]).map((html) => `<td>${html}</td>`).join('')}</tr>`;
  }).join('');
  return `<div class="table-wrap"><table><thead><tr>${head}</tr></thead><tbody>${trs}</tbody></table></div>`;
}

/** What changed besides the words, in reviewer language. */
function structureNote(before, after) {
  const notes = [];
  if (before.type === 'heading' && before.level !== after.level) notes.push(`heading level ${before.level} → ${after.level}`);
  if (before.type === 'code' && (before.language ?? '') !== (after.language ?? '')) {
    notes.push(`code language ${before.language || 'none'} → ${after.language || 'none'}`);
  }
  if (before.type === 'list' && Boolean(before.ordered) !== Boolean(after.ordered)) {
    notes.push(after.ordered ? 'bulleted → numbered list' : 'numbered → bulleted list');
  }
  return notes.length ? `<p class="struct-note">Formatting changed: ${esc(notes.join('; '))}</p>` : '';
}

/** Render an edited block with fine-grained marks. */
export function renderChanged(before, after) {
  const note = structureNote(before, after);
  if (before.type !== after.type) {
    return `${note}<div class="whole-del">${renderBlock(before)}</div><div class="whole-ins">${renderBlock(after)}</div>`;
  }
  switch (after.type) {
    case 'heading': {
      const tag = headingTag(after.level);
      return `${note}<${tag} class="md-h md-h${Math.min(6, after.level ?? 1)}">${proseDiff(before.text, after.text)}</${tag}>`;
    }
    case 'paragraph':
      return `${note}<p>${proseDiff(before.text, after.text)}</p>`;
    case 'quote':
      return `${note}<blockquote><p>${proseDiff(before.text, after.text)}</p></blockquote>`;
    case 'code':
      return `${note}<pre class="code diff"${after.language ? ` data-lang="${esc(after.language)}"` : ''}><code>${renderLineDiff(before.text, after.text)}</code></pre>`;
    case 'frontmatter':
      return `<details class="frontmatter" open><summary>Page metadata</summary><pre class="code diff"><code>${renderLineDiff(before.text, after.text)}</code></pre></details>`;
    case 'list':
    case 'tasks':
      return note + renderListDiff(before, after);
    case 'table':
      return note + renderTableDiff(before, after);
    default:
      return `${note}<p>${proseDiff(contentOf(before), contentOf(after))}</p>`;
  }
}
