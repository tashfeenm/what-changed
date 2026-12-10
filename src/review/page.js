// Assemble the review page: one self-contained HTML file. Inline CSS and JS,
// no network requests, and a Content-Security-Policy that allows exactly the
// one stylesheet and one script this file writes (by hash) and nothing else.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { read, contentOf } from 'read-better';
import { alignBlocks } from '../core/blockdiff.js';
import { esc, renderBlock, renderChanged } from './html.js';
import { formatComments } from './export.js';

const CSS = readFileSync(new URL('./styles.css', import.meta.url), 'utf8');
const CLIENT = readFileSync(new URL('./client.js', import.meta.url), 'utf8');

const sha256 = (text) => createHash('sha256').update(text).digest();

function parseMarkdown(text) {
  return text === null ? [] : read(text, { format: 'markdown' }).blocks;
}

/** Inline Markdown → plain words, for navigation labels and section names. */
function plain(text) {
  return String(text ?? '')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[`*_~]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function clip(text, max = 70) {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** A reviewer-facing name for a block ("Table (3 rows)", first words of a paragraph). */
function navLabel(block) {
  switch (block.type) {
    case 'heading': return `Heading: ${clip(plain(block.text), 60)}`;
    case 'code': return `Code block${block.language ? ` (${block.language})` : ''}`;
    case 'table': return `Table (${block.rows?.length ?? 0} rows)`;
    case 'list': return `List (${block.items?.length ?? 0} items)`;
    case 'tasks': return `Task list (${block.items?.length ?? 0} tasks)`;
    case 'quote': return `Quote: ${clip(plain(block.text), 60)}`;
    case 'rule': return 'Divider';
    case 'frontmatter': return 'Page metadata';
    default: return clip(plain(contentOf(block))) || block.type;
  }
}

const STATUS_WORD = { added: 'Added', removed: 'Removed', changed: 'Changed', unchanged: '' };
const NAV_MARK = { added: '+', removed: '−', changed: '~', moved: '↕' };
const FILE_STATUS = { added: 'New file', deleted: 'Deleted file', renamed: 'Renamed', modified: '' };

/**
 * Build the review model from a change set (see git.js collectChanges, or
 * hand-built in tests): parse both versions of every file, align them, and
 * number every block across the whole page.
 *
 * Files whose Markdown blocks did not change at all (whitespace or reflow
 * only) are left out of `files` and listed in `unchangedFiles`.
 */
export function buildModel({ files }) {
  const model = { files: [], unchangedFiles: [], blocks: [], stats: { added: 0, removed: 0, changed: 0, moved: 0 } };
  for (const file of files) {
    const before = parseMarkdown(file.before);
    const after = parseMarkdown(file.after);
    const rows = alignBlocks(before, after);
    const touched = rows.some((row) => row.status !== 'unchanged' || row.moved);
    if (!touched && file.status === 'modified') {
      model.unchangedFiles.push(file.path);
      continue;
    }
    // Each side keeps its own outline: removed text belongs to the section
    // it sat under in the OLD document — which may itself be gone.
    const sectionsOf = (blocks) => {
      const map = new Map();
      let current = '';
      for (const block of blocks) {
        if (block.type === 'heading') current = plain(block.text);
        map.set(block, current);
      }
      return map;
    };
    const baseSection = sectionsOf(before);
    const headSection = sectionsOf(after);
    const fileRows = rows.map((row) => {
      const shown = row.after ?? row.before;
      const section = row.status === 'removed' ? baseSection.get(row.before) : headSection.get(row.after);
      if (row.status !== 'unchanged') model.stats[row.status] += 1;
      if (row.moved) model.stats.moved += 1;
      const n = model.blocks.length;
      model.blocks.push({
        f: file.path,
        l: row.after?.lines ?? null,
        bl: row.before?.lines ?? null,
        s: section,
        st: row.status,
        m: row.moved,
      });
      return { ...row, n, label: navLabel(shown) };
    });
    model.files.push({ path: file.path, oldPath: file.oldPath ?? null, status: file.status, rows: fileRows });
  }
  return model;
}

function renderRow(row) {
  const tags = [];
  if (STATUS_WORD[row.status]) tags.push(`<span class="badge b-${row.status}">${STATUS_WORD[row.status]}</span>`);
  if (row.moved) tags.push('<span class="badge b-moved">Moved</span>');
  const body = row.status === 'changed'
    ? renderChanged(row.before, row.after)
    : renderBlock(row.after ?? row.before);
  const what = [STATUS_WORD[row.status], row.moved ? 'Moved' : ''].filter(Boolean).join(', ');
  return `<section class="blk s-${row.status}${row.moved ? ' is-moved' : ''}" id="b${row.n}"${what ? ` aria-label="${esc(`${what}: ${row.label}`)}"` : ''}>`
    + `<div class="blk-tags">${tags.join('')}</div>`
    + `<div class="blk-body">${body}</div>`
    + `<button type="button" class="cbtn" data-n="${row.n}" aria-label="${esc(`Comment on: ${row.label}`)}">Comment</button>`
    + `<div class="cmts" data-for="${row.n}"></div>`
    + '</section>';
}

/** Unchanged blocks collapse into runs in "only changes" mode. Headings
 *  stay out of the runs, so the document's outline is always visible. */
function renderFileBody(rows) {
  const out = [];
  let run = [];
  const flush = () => {
    if (!run.length) return;
    const noun = run.length === 1 ? 'block' : 'blocks';
    out.push(`<div class="run"><button type="button" class="run-toggle">Show ${run.length} unchanged ${noun}</button>`
      + `<div class="run-body">${run.map(renderRow).join('')}</div></div>`);
    run = [];
  };
  for (const row of rows) {
    const collapsible = row.status === 'unchanged' && !row.moved && (row.after ?? row.before).type !== 'heading';
    if (collapsible) run.push(row);
    else { flush(); out.push(renderRow(row)); }
  }
  flush();
  return out.join('\n');
}

function renderFile(file, index) {
  const status = FILE_STATUS[file.status];
  const badge = status ? `<span class="badge b-${file.status === 'added' ? 'added' : file.status === 'deleted' ? 'removed' : 'moved'}">${status}</span>` : '';
  const note = file.status === 'renamed' ? `<p class="file-note">Renamed from <code>${esc(file.oldPath)}</code></p>` : '';
  return `<section class="file" id="f${index}" aria-labelledby="fh${index}">`
    + `<h2 class="file-h" id="fh${index}"><span class="file-path">${esc(file.path)}</span>${badge}</h2>${note}\n`
    + `${renderFileBody(file.rows)}\n</section>`;
}

function renderNav(model) {
  const files = model.files.map((file, index) => {
    const items = file.rows.filter((row) => row.status !== 'unchanged' || row.moved).map((row) => {
      const kind = row.status === 'unchanged' ? 'moved' : row.status;
      const word = row.status === 'unchanged' ? 'Moved' : STATUS_WORD[row.status] + (row.moved ? ', moved' : '');
      return `<li><a href="#b${row.n}"><span class="nav-mark m-${kind}" aria-hidden="true">${NAV_MARK[kind]}</span>`
        + `<span class="nav-label"><span class="vh">${word}: </span>${esc(row.label)}</span></a></li>`;
    });
    return `<li class="nav-file"><a href="#f${index}">${esc(file.path)}</a>${items.length ? `<ul>${items.join('')}</ul>` : ''}</li>`;
  });
  return `<nav class="side" aria-label="Changes"><h2>Changes</h2><ol>${files.join('')}</ol></nav>`;
}

function plural(count, word) {
  return `${count} ${word}`;
}

/** JSON for a <script type="application/json"> block: nothing in it may be
 *  able to close the element or open a comment. */
function embedJson(value) {
  const unsafe = { '<': '\\u003c', '>': '\\u003e', '&': '\\u0026', [LS]: '\\u2028', [PS]: '\\u2029' };
  return JSON.stringify(value).replace(UNSAFE_JSON, (ch) => unsafe[ch]);
}
const LS = String.fromCharCode(0x2028);
const PS = String.fromCharCode(0x2029);
const UNSAFE_JSON = new RegExp(`[<>&${LS}${PS}]`, 'g');

function formatWhen(date) {
  return `${date.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

/**
 * Render the page.
 * @param {object} input
 * @param {string} input.title
 * @param {{ref:string, short:string|null, subject?:string}} input.base
 * @param {{ref:string, short:string|null, subject?:string, worktree?:boolean}} input.head
 * @param {Array<{path:string, oldPath?:string|null, status:string, before:string|null, after:string|null}>} input.files
 * @param {Date} [input.now]
 * @returns {{ html: string, stats: object, files: number, unchangedFiles: string[], id: string }}
 */
export function renderPage({ title, base, head, files, now = new Date() }) {
  const model = buildModel({ files });
  const baseName = base.short ?? base.ref;
  const headName = head.worktree ? 'working tree' : (head.short ?? head.ref);

  // The id keys saved comments. It is derived from content, so regenerating
  // the same review finds the reviewer's comments again, while a new draft
  // starts clean instead of pinning old comments onto different text.
  const id = sha256(JSON.stringify([
    baseName,
    headName,
    files.map((file) => [file.path, sha256(file.before ?? '').toString('hex'), sha256(file.after ?? '').toString('hex')]),
  ])).toString('hex').slice(0, 16);

  const { stats } = model;
  const counts = [
    ['changed', stats.changed], ['added', stats.added], ['removed', stats.removed], ['moved', stats.moved],
  ].filter(([, count]) => count > 0)
    .map(([kind, count]) => `<li><span class="badge b-${kind}">${count} ${kind}</span></li>`);
  counts.unshift(`<li><span class="badge b-plain">${plural(model.files.length, model.files.length === 1 ? 'file' : 'files')}</span></li>`);

  const headDesc = head.worktree
    ? '<code>working tree</code> (uncommitted files)'
    : `<code>${esc(head.ref)}</code> (${esc(head.short)}${head.subject ? `: ${esc(head.subject)}` : ''})`;
  const baseDesc = `<code>${esc(base.ref)}</code>${base.short ? ` (${esc(base.short)})` : ''}`;

  const data = embedJson({ id, title, base: baseName, head: headName, blocks: model.blocks });
  const script = `${formatComments.toString().replace(/^export\s+/, '')}\n${CLIENT}`;
  if (/<\/script|<!--/i.test(script)) throw new Error('review client script contains a sequence that would break out of <script>');
  const csp = [
    "default-src 'none'",
    `style-src 'sha256-${sha256(CSS).toString('base64')}'`,
    `script-src 'sha256-${sha256(script).toString('base64')}'`,
    "base-uri 'none'",
    "form-action 'none'",
  ].join('; ');

  const unchangedNote = model.unchangedFiles.length
    ? `<p>Not shown — only spacing or line wrapping changed: ${model.unchangedFiles.map((path) => `<code>${esc(path)}</code>`).join(', ')}.</p>`
    : '';

  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="${esc(csp)}">
<meta name="generator" content="what-changed review">
<meta name="referrer" content="no-referrer">
<title>${esc(`Review: ${title}`)}</title>
<style>${CSS}</style>
</head>
<body>
<a class="skip" href="#main">Skip to the document</a>
<header class="top"><div class="top-inner">
<p class="eyebrow">Review copy</p>
<h1>${esc(title)}</h1>
<p class="meta">Changes from ${baseDesc} to ${headDesc} · generated ${esc(formatWhen(now))}</p>
<ul class="counts" aria-label="Summary of changes">${counts.join('')}</ul>
<p class="legend">How to read this: <ins>underlined green text was added</ins>, <del>struck-through red text was removed</del>. A coloured bar on the left marks each block that changed.</p>
<div class="toolbar">
<label for="reviewer">Your name <input type="text" id="reviewer" autocomplete="name" size="18"></label>
<label><input type="checkbox" id="only-changes"> Show only changes</label>
<span class="spacer"></span>
<button type="button" class="btn primary" id="open-export">Send comments back<span class="pill" id="ccount">0</span></button>
</div>
<p class="warning" id="storage-warning" hidden>This browser is not saving your comments. Keep this tab open, and use “Send comments back” before you close it.</p>
<noscript><p class="warning">Commenting needs JavaScript. You can still read the changes.</p></noscript>
</div></header>
<div class="layout">
${renderNav(model)}
<main id="main">
${model.files.map(renderFile).join('\n')}
</main>
</div>
<dialog id="export-dialog" aria-labelledby="export-title">
<h2 id="export-title">Send comments back</h2>
<p>Copy this list, or download it as a file, and send it to the writer. Nothing is sent automatically.</p>
<p class="warning" id="export-name-missing" hidden>Tip: add your name at the top of the page so the writer knows who reviewed.</p>
<label class="vh" for="export-text">Your comments as a checklist</label>
<textarea id="export-text" readonly spellcheck="false"></textarea>
<div class="dialog-row">
<button type="button" class="btn primary" id="export-copy">Copy comments</button>
<button type="button" class="btn" id="export-download">Download comments (.md)</button>
<button type="button" class="btn" id="export-close">Close</button>
<span id="export-status" role="status" aria-live="polite"></span>
</div>
</dialog>
<footer>
${unchangedNote}<p>Your comments are saved only in this browser, on this computer, until you send them. This page works offline and sends nothing anywhere.</p>
<p>Generated by what-changed. Regenerate it from Git rather than editing it.</p>
</footer>
<script type="application/json" id="review-data">${data}</script>
<script>${script}</script>
</body>
</html>
`;

  return { html, stats, files: model.files.length, unchangedFiles: model.unchangedFiles, id };
}
