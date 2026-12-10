// `what-changed review` — Git change set → self-contained HTML review page.
// Covers the shared matcher's layout view, the fine-grained differs, the
// escape-first renderer, the page's security envelope, the comment export
// format, Git input, and the CLI door.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { read } from 'read-better';
import { alignBlocks, blockDiff, matchBlocks } from '../src/core/blockdiff.js';
import { diffSeq } from '../src/core/seq.js';
import { tokenize, wordDiff, WORD_DIFF_TOKEN_CAP } from '../src/review/worddiff.js';
import { esc, renderBlock, renderChanged, renderInline } from '../src/review/html.js';
import { buildModel, renderPage } from '../src/review/page.js';
import { formatComments } from '../src/review/export.js';
import { collectChanges, parseNameStatus, parseRange, ReviewInputError } from '../src/review/git.js';
import { buildReview, generationTime } from '../src/review/index.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURES = join(HERE, '..', 'fixtures');
const CLI = join(HERE, '..', 'src', 'cli.js');
const md = (text) => read(text, { format: 'markdown' }).blocks;
const fixture = (name) => readFileSync(join(FIXTURES, name), 'utf8');

// ---------------------------------------------------------------------------
// matchBlocks / alignBlocks
// ---------------------------------------------------------------------------

test('alignBlocks: every block of A and B appears exactly once, in B order', () => {
  const a = md(fixture('notes-v1.md'));
  const b = md(fixture('notes-v2.md'));
  const rows = alignBlocks(a, b);

  const befores = rows.filter((row) => row.before).map((row) => row.before);
  const afters = rows.filter((row) => row.after).map((row) => row.after);
  assert.equal(new Set(befores).size, a.length);
  assert.equal(befores.length, a.length);
  assert.deepEqual(afters, b, 'after-blocks are exactly B, in B order');

  assert.deepEqual(rows.map((row) => `${row.status}:${(row.after ?? row.before).type}`), [
    'unchanged:heading',
    'unchanged:paragraph',
    'removed:quote',
    'unchanged:heading',
    'changed:code',
    'unchanged:heading',
    'changed:tasks',
    'changed:table',
    'added:heading',
    'added:paragraph',
  ]);
});

test('alignBlocks: identical documents are all unchanged; views agree with blockDiff', () => {
  const a = md(fixture('notes-v1.md'));
  const b = md(fixture('notes-v2.md'));
  assert.ok(alignBlocks(a, md(fixture('notes-v1.md'))).every((row) => row.status === 'unchanged' && !row.moved));

  // Two views over one matcher: the counts must line up.
  const ops = blockDiff(a, b);
  const rows = alignBlocks(a, b);
  for (const kind of ['added', 'removed', 'changed']) {
    assert.equal(rows.filter((row) => row.status === kind).length, ops.filter((op) => op.op === kind).length, kind);
  }
  assert.equal(rows.filter((row) => row.moved).length, ops.filter((op) => op.op === 'moved').length);
});

test('alignBlocks: removed blocks sit after their nearest surviving in-place neighbour', () => {
  const rows = alignBlocks(
    md('gone at the very top\n\n# One\n\nalpha stays\n\ngone in the middle\n\n# Two\n\nomega stays\n\ngone at the end'),
    md('# One\n\nalpha stays\n\n# Two\n\nomega stays'),
  );
  assert.deepEqual(rows.map((row) => `${row.status}:${(row.after ?? row.before).text}`), [
    'removed:gone at the very top',
    'unchanged:One',
    'unchanged:alpha stays',
    'removed:gone in the middle',
    'unchanged:Two',
    'unchanged:omega stays',
    'removed:gone at the end',
  ]);
});

test('alignBlocks: a moved block is flagged, and is not used as an anchor for removals', () => {
  const a = md('# A\n\nfirst paragraph here\n\nsecond paragraph here\n\ndoomed sentence entirely\n\nthird paragraph here');
  const b = md('# A\n\nsecond paragraph here\n\nthird paragraph here\n\nfirst paragraph here');
  const rows = alignBlocks(a, b);
  const moved = rows.filter((row) => row.moved);
  assert.equal(moved.length, 1);
  assert.equal(moved[0].status, 'unchanged');
  assert.equal(moved[0].after.text, 'first paragraph here');
  // "doomed" followed "second" in A; it must render right after "second".
  const texts = rows.map((row) => (row.after ?? row.before).text);
  assert.equal(texts[texts.indexOf('doomed sentence entirely') - 1], 'second paragraph here');
});

test('matchBlocks: reports how each pair was made', () => {
  const { pairs, removed, added } = matchBlocks(
    md('# Title\n\nThe quick brown fox jumps over the lazy dog.\n\nUnrelated farewell.'),
    md('# Title\n\nThe quick brown fox leaps over the lazy dog.\n\nSomething else entirely new.'),
  );
  assert.deepEqual(pairs.map((pair) => `${pair.via}:${pair.status}`), ['id:same', 'similarity:changed']);
  assert.equal(removed.length, 1);
  assert.equal(added.length, 1);
});

// ---------------------------------------------------------------------------
// diffSeq / wordDiff
// ---------------------------------------------------------------------------

test('diffSeq: covers both inputs in order, deletions before insertions', () => {
  const a = ['a', 'b', 'c', 'd', 'e'];
  const b = ['a', 'x', 'c', 'y', 'z', 'e'];
  const steps = diffSeq(a, b);
  assert.deepEqual(steps.filter((s) => s.a !== undefined).map((s) => s.a), [0, 1, 2, 3, 4]);
  assert.deepEqual(steps.filter((s) => s.b !== undefined).map((s) => s.b), [0, 1, 2, 3, 4, 5]);
  assert.deepEqual(steps.map((s) => s.op), ['same', 'del', 'ins', 'same', 'del', 'ins', 'ins', 'same']);
  assert.deepEqual(diffSeq([], ['x']).map((s) => s.op), ['ins']);
  assert.deepEqual(diffSeq(['x'], []).map((s) => s.op), ['del']);
  assert.deepEqual(diffSeq([], []), []);
});

test('wordDiff: marks only the words that changed and reconstructs both sides', () => {
  const before = 'The server listens on port 8080 by default.';
  const after = 'The server listens on port 8443 unless configured otherwise.';
  const { runs, coarse } = wordDiff(before, after);
  assert.equal(coarse, false);
  assert.deepEqual(runs, [
    { op: 'same', text: 'The server listens on port ' },
    { op: 'del', text: '8080 by default' },
    { op: 'ins', text: '8443 unless configured otherwise' },
    { op: 'same', text: '.' },
  ]);
  const side = (op) => runs.filter((run) => run.op === 'same' || run.op === op).map((run) => run.text).join('');
  assert.equal(side('ins'), after);
  assert.equal(side('del'), before);
});

test('wordDiff: a reflowed paragraph is not an edit', () => {
  const { runs } = wordDiff('one two\nthree four', 'one\ntwo three\nfour');
  assert.deepEqual(runs.map((run) => run.op), ['same']);
});

test('wordDiff: inline constructs are atomic — markup is never split', () => {
  assert.deepEqual(
    tokenize('See [the docs](https://x.y/a_(b)) and `npm run x` for **bold text** in snake_case v1.2.'),
    ['See', ' ', '[the docs](https://x.y/a_(b))', ' ', 'and', ' ', '`npm run x`', ' ', 'for', ' ',
      '**bold text**', ' ', 'in', ' ', 'snake_case', ' ', 'v1.2', '.'],
  );
  const { runs } = wordDiff('Read [the guide](https://a.example/one) first.', 'Read [the guide](https://a.example/two) first.');
  assert.deepEqual(runs.filter((run) => run.op !== 'same'), [
    { op: 'del', text: '[the guide](https://a.example/one)' },
    { op: 'ins', text: '[the guide](https://a.example/two)' },
  ]);
});

test('wordDiff: over the size cap it degrades to whole-text before/after', () => {
  const big = Array.from({ length: WORD_DIFF_TOKEN_CAP }, (_, i) => `w${i}`).join(' ');
  const { runs, coarse } = wordDiff(big, `${big} more`);
  assert.equal(coarse, true);
  assert.deepEqual(runs.map((run) => run.op), ['del', 'ins']);
});

// ---------------------------------------------------------------------------
// HTML renderer — escape-first
// ---------------------------------------------------------------------------

test('renderInline: the supported subset renders; everything else is text', () => {
  assert.equal(
    renderInline('**bold _it_** and `a<b` and ~~old~~'),
    '<strong>bold <em>it</em></strong> and <code>a&lt;b</code> and <s>old</s>',
  );
  assert.equal(renderInline('snake_case_name and 2 * 3 * 4'), 'snake_case_name and 2 * 3 * 4');
  assert.equal(renderInline('line one\nline two'), 'line one line two');
  assert.equal(renderInline('\\*not emphasis\\*'), '*not emphasis*');
  assert.match(renderInline('![Diagram](img/arch.png)'), /^<span class="img-ph">\[image: Diagram\]<\/span>$/);
});

test('renderInline: only http(s) and mailto links are live', () => {
  assert.equal(
    renderInline('[site](https://example.com/a?b=1&c=2)'),
    '<a href="https://example.com/a?b=1&amp;c=2" target="_blank" rel="noopener noreferrer">site</a>',
  );
  assert.match(renderInline('<https://example.com>'), /^<a href="https:\/\/example\.com"/);
  assert.match(renderInline('[mail](mailto:a@example.com)'), /^<a href="mailto:a@example\.com"/);
  for (const target of ['javascript:alert(1)', 'JaVaScRiPt:alert(1)', 'data:text/html,<script>1</script>',
    'vbscript:x', 'file:///etc/passwd', './other.md', '#section', '//evil.example/x']) {
    const html = renderInline(`[click](${target})`);
    assert.ok(!/<a\s/i.test(html), `${target} must not become a link: ${html}`);
    assert.ok(!/href=/i.test(html), `${target} must not produce an href: ${html}`);
  }
});

test('renderer: hostile document content is inert everywhere it can land', () => {
  const hostile = [
    '<script>alert(1)</script>',
    '<img src=x onerror=alert(1)>',
    '"><svg onload=alert(1)>',
    "' onmouseover='alert(1)",
    '</script><script>alert(1)</script>',
    '<!-- comment -->',
    '</style><style>*{display:none}',
  ];
  for (const payload of hostile) {
    const blocks = md([
      `# ${payload}`,
      '',
      `para ${payload} [${payload}](https://example.com/${encodeURIComponent(payload)})`,
      '',
      `- item ${payload}`,
      `  - nested ${payload}`,
      '',
      `> quote ${payload}`,
      '',
      '| h |',
      '|---|',
      `| ${payload.replace(/\|/g, '')} |`,
      '',
      `\`\`\`${payload.replace(/\s/g, '')}`,
      payload,
      '```',
    ].join('\n'));
    const html = blocks.map(renderBlock).join('\n')
      + blocks.map((block) => renderChanged(block, block)).join('\n');
    assert.ok(!/<script|<img|<svg|<style|<!--/i.test(html), `payload survived as markup: ${payload}\n${html}`);
    // Content can never open a tag or an attribute: every tag in the output
    // is one the renderer wrote, well-formed, using only known attributes.
    const TAG = /^<\/?[a-z][a-z0-9]*(?:\s+(?:class|href|target|rel|title|scope|role|aria-label|data-lang|open)(?:="[^"<>]*")?)*\s*>$/;
    for (const tag of html.match(/<[^>]*>/g)) assert.match(tag, TAG, `unexpected tag from ${payload}`);
  }
});

test('renderChanged: fine-grained marks per block type', () => {
  const [p1] = md('Install takes ten minutes.');
  const [p2] = md('Install takes fifteen minutes.');
  assert.match(renderChanged(p1, p2), /Install takes <del>.*ten.*<\/del><ins>.*fifteen.*<\/ins> minutes\./);

  const [c1] = md('```bash\nstart\ngateway init --port 8080\nend\n```');
  const [c2] = md('```bash\nstart\ngateway init --port 8443 --tls\nend\nextra\n```');
  const code = renderChanged(c1, c2);
  assert.match(code, /<span class="ln">start<\/span>/);
  assert.match(code, /<span class="ln chg">gateway init --port <del>.*8080.*<\/del><ins>.*8443 --tls.*<\/ins><\/span>/);
  assert.match(code, /<span class="ln ins"><ins>.*extra.*<\/ins><\/span>/);

  const [t1] = md('| k | v |\n|---|---|\n| port | 8080 |\n| workers | 4 |');
  const [t2] = md('| k | v |\n|---|---|\n| port | 8443 |\n| workers | 4 |\n| tls | on |');
  const table = renderChanged(t1, t2);
  assert.match(table, /<tr class="tr-changed"><td>port<\/td><td><del>.*8080.*<\/del><ins>.*8443.*<\/ins><\/td><\/tr>/);
  assert.match(table, /<tr><td>workers<\/td><td>4<\/td><\/tr>/);
  assert.match(table, /<tr class="tr-added">/);

  const [l1] = md('- keep me\n- a Linux host with 2 GB of RAM\n- drop this entirely');
  const [l2] = md('- keep me\n- a Linux host with 4 GB of RAM\n- brand new requirement');
  const list = renderChanged(l1, l2);
  assert.match(list, /<li>keep me<\/li>/);
  assert.match(list, /<li class="li-changed">a Linux host with <del>.*2.*<\/del><ins>.*4.*<\/ins> GB of RAM<\/li>/);
  assert.match(list, /<li class="li-removed">/);
  assert.match(list, /<li class="li-added">/);

  const [k1] = md('- [ ] ship it');
  const [k2] = md('- [x] ship it');
  assert.match(renderChanged(k1, k2), /<li class="li-changed"><del>.*To do.*<\/del><ins>.*Done.*<\/ins>ship it<\/li>/);

  const [h1] = md('## Setup');
  const [h2] = md('### Setup');
  assert.match(renderChanged(h1, h2), /Formatting changed: heading level 2 → 3/);
});

test('renderer: marks are not colour-only — screen-reader text names each change', () => {
  const [p1] = md('alpha beta');
  const [p2] = md('alpha gamma');
  const html = renderChanged(p1, p2);
  assert.match(html, /<del><span class="vh">Removed: <\/span>beta/);
  assert.match(html, /<ins><span class="vh">Added: <\/span>gamma/);
});

// ---------------------------------------------------------------------------
// Page
// ---------------------------------------------------------------------------

const PAGE_INPUT = () => ({
  title: 'Docs <2.0> & "friends"',
  base: { ref: 'main', short: 'aaaaaaa', subject: 'base' },
  head: { ref: 'feature', short: 'bbbbbbb', subject: 'feat: </script><script>alert(1)</script>' },
  files: [
    { path: 'docs/notes.md', oldPath: null, status: 'modified', before: fixture('notes-v1.md'), after: fixture('notes-v2.md') },
    { path: 'docs/new <b>.md', oldPath: null, status: 'added', before: null, after: '# New\n\nHello </script> world.' },
    { path: 'docs/gone.md', oldPath: null, status: 'deleted', before: '# Gone\n\nBye.', after: null },
    { path: 'docs/moved.md', oldPath: 'docs/old-name.md', status: 'renamed', before: '# Same\n\nThis sentence ends with one.', after: '# Same\n\nThis sentence ends with two.' },
    { path: 'docs/reflow.md', oldPath: null, status: 'modified', before: 'one two\nthree', after: 'one\ntwo three' },
  ],
  now: new Date('2026-12-10T08:00:00Z'),
});

test('page: is one self-contained file under a hash-locked CSP', () => {
  const { html } = renderPage(PAGE_INPUT());
  assert.match(html, /^<!doctype html>/);

  const csp = html.match(/<meta http-equiv="Content-Security-Policy" content="([^"]+)">/)[1].replace(/&#39;/g, "'");
  assert.match(csp, /default-src 'none'/);
  assert.ok(!/unsafe-inline|unsafe-eval|\*/.test(csp), csp);

  const style = html.match(/<style>([\s\S]*?)<\/style>/)[1];
  const scripts = [...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/g)];
  assert.equal(scripts.length, 2, 'exactly one data block and one script');
  const executable = scripts.find((match) => !/type="application\/json"/.test(match[0]))[1];
  const hash = (text) => createHash('sha256').update(text).digest('base64');
  assert.ok(csp.includes(`style-src 'sha256-${hash(style)}'`), 'style hash matches');
  assert.ok(csp.includes(`script-src 'sha256-${hash(executable)}'`), 'script hash matches');

  // Nothing is fetched: no external scripts, stylesheets, images, frames,
  // fonts, or inline handlers/styles (which the CSP would block anyway).
  assert.ok(!/<(link|img|iframe|object|embed|video|audio|source)\b/i.test(html));
  assert.ok(!/<script[^>]+src=/i.test(html));
  assert.ok(!/\sstyle="/i.test(html));
  assert.ok(!/\son[a-z]+="/i.test(html));
  assert.ok(!/@import|url\(/i.test(style));
  const hrefs = [...html.matchAll(/href="([^"]*)"/g)].map((match) => match[1]);
  assert.ok(hrefs.every((href) => href.startsWith('#') || /^https?:\/\//.test(href)), hrefs.join(' '));
});

test('page: titles, paths, and commit subjects cannot break out of the markup', () => {
  const { html } = renderPage(PAGE_INPUT());
  assert.ok(html.includes('<h1>Docs &lt;2.0&gt; &amp; &quot;friends&quot;</h1>'));
  assert.ok(html.includes('docs/new &lt;b&gt;.md'));
  assert.ok(!html.includes('<script>alert(1)</script>'));
  // The JSON data block cannot be closed from inside.
  const data = html.match(/<script type="application\/json" id="review-data">([\s\S]*?)<\/script>/)[1];
  assert.ok(!/[<>&]/.test(data), 'JSON block carries no raw <, > or &');
  const parsed = JSON.parse(data);
  assert.equal(parsed.title, 'Docs <2.0> & "friends"');
  assert.equal(parsed.base, 'aaaaaaa');
  assert.equal(parsed.head, 'bbbbbbb');
});

test('page: block metadata carries file, line ranges, section, and status', () => {
  const model = buildModel(PAGE_INPUT());
  assert.deepEqual(model.unchangedFiles, ['docs/reflow.md']);
  assert.deepEqual(model.files.map((file) => `${file.path}:${file.status}`), [
    'docs/notes.md:modified', 'docs/new <b>.md:added', 'docs/gone.md:deleted', 'docs/moved.md:renamed',
  ]);
  const notes = model.blocks.filter((block) => block.f === 'docs/notes.md');
  const quote = notes.find((block) => block.st === 'removed');
  assert.deepEqual(quote, { f: 'docs/notes.md', l: null, bl: [5, 5], s: 'Release Notes — Sprint 14', st: 'removed', m: false });
  // Removed text is filed under its OLD section, even when that section's
  // heading was removed too (here: a whole deleted file).
  const gone = model.blocks.filter((block) => block.f === 'docs/gone.md');
  assert.deepEqual(gone.map((block) => [block.st, block.s]), [['removed', 'Gone'], ['removed', 'Gone']]);
  const dropped = buildModel({ files: [{ path: 'a.md', status: 'modified',
    before: '# Keep\n\nkept text here\n\n## Dropped\n\ndropped paragraph text\n\n## Stays\n\nstaying text here',
    after: '# Keep\n\nkept text here\n\n## Stays\n\nstaying text here' }] });
  assert.deepEqual(dropped.blocks.map((block) => `${block.st}:${block.s}`), [
    'unchanged:Keep', 'unchanged:Keep', 'removed:Dropped', 'removed:Dropped', 'unchanged:Stays', 'unchanged:Stays',
  ]);
  const code = notes.find((block) => block.st === 'changed');
  assert.deepEqual(code, { f: 'docs/notes.md', l: [7, 9], bl: [9, 11], s: 'Deployment', st: 'changed', m: false });
  const comms = notes.filter((block) => block.st === 'added');
  assert.deepEqual(comms.map((block) => [block.l, block.s]), [[[22, 22], 'Comms'], [[24, 24], 'Comms']]);
  assert.deepEqual(model.stats, { added: 4, removed: 3, changed: 4, moved: 0 });
  // Block numbers are page-global and match the rendered ids.
  const { html } = renderPage(PAGE_INPUT());
  for (let n = 0; n < model.blocks.length; n += 1) assert.ok(html.includes(`id="b${n}"`), `b${n}`);
  assert.ok(!html.includes(`id="b${model.blocks.length}"`));
});

test('page: byte-deterministic for the same input and time; id tracks content', () => {
  const first = renderPage(PAGE_INPUT());
  const second = renderPage(PAGE_INPUT());
  assert.equal(first.html, second.html);
  assert.equal(first.id, second.id);
  assert.match(first.html, /generated 2026-12-10 08:00 UTC/);

  const edited = PAGE_INPUT();
  edited.files[0].after += '\nOne more line.\n';
  assert.notEqual(renderPage(edited).id, first.id, 'a new draft must not inherit old comments');
});

test('page: renames, new and deleted files are labelled; unchanged runs collapse', () => {
  const { html, files, unchangedFiles } = renderPage(PAGE_INPUT());
  assert.equal(files, 4);
  assert.deepEqual(unchangedFiles, ['docs/reflow.md']);
  assert.match(html, /Renamed from <code>docs\/old-name\.md<\/code>/);
  assert.match(html, />New file<\/span>/);
  assert.match(html, />Deleted file<\/span>/);
  assert.match(html, /only spacing or line wrapping changed: <code>docs\/reflow\.md<\/code>/);
  assert.match(html, /<button type="button" class="run-toggle">Show 1 unchanged block<\/button>/);
  // Headings never hide inside a collapsed run.
  for (const run of html.matchAll(/<div class="run-body">([\s\S]*?)<\/div><\/div>/g)) {
    assert.ok(!/class="md-h /.test(run[1]));
  }
});

test('generationTime: honours SOURCE_DATE_EPOCH', () => {
  assert.equal(generationTime({ SOURCE_DATE_EPOCH: '1700000000' }).toISOString(), '2023-11-14T22:13:20.000Z');
  assert.ok(Math.abs(generationTime({}).getTime() - Date.now()) < 5000);
  assert.ok(Math.abs(generationTime({ SOURCE_DATE_EPOCH: 'soon' }).getTime() - Date.now()) < 5000);
});

// ---------------------------------------------------------------------------
// Comment export
// ---------------------------------------------------------------------------

const EXPORT_BLOCKS = [
  { f: 'docs/install.md', l: [3, 3], bl: [3, 3], s: 'Install', st: 'unchanged', m: false },
  { f: 'docs/install.md', l: [42, 45], bl: [40, 43], s: 'Prerequisites', st: 'changed', m: false },
  { f: 'docs/install.md', l: null, bl: [71, 71], s: 'Upgrade', st: 'removed', m: false },
  { f: 'docs/install.md', l: [80, 82], bl: [10, 12], s: '', st: 'unchanged', m: true },
  { f: 'docs/tuning.md', l: [1, 1], bl: null, s: 'Tuning', st: 'added', m: false },
];

test('formatComments: a Markdown checklist grouped by file, in page order', () => {
  const text = formatComments({
    title: 'Gateway docs',
    reviewer: 'Dana',
    date: '2026-12-10',
    base: 'abc1234',
    head: 'def5678',
    blocks: EXPORT_BLOCKS,
    comments: [
      { n: 4, text: 'Looks good.', ts: 5 },
      { n: 2, text: 'Please keep this warning.', ts: 4 },
      { n: 1, text: 'Second on this block.', ts: 3 },
      { n: 1, text: 'Port should be 8443, not 8080.\nSame in the table below.', quote: 'listens on\n port   8080', ts: 2 },
      { n: 3, text: 'Why did this move?', ts: 1 },
      { n: 0, text: 'Fine.', ts: 9 },
    ],
  });
  assert.equal(text, [
    '# Review comments: Gateway docs',
    '',
    'Reviewer: Dana · 2026-12-10 · abc1234 → def5678',
    '',
    '## docs/install.md',
    '- [ ] L3 · §Install: Fine.',
    '- [ ] L42–45 · §Prerequisites · changed: Port should be 8443, not 8080.',
    '  Same in the table below.',
    '  > "listens on port 8080"',
    '- [ ] L42–45 · §Prerequisites · changed: Second on this block.',
    '- [ ] base L71 · §Upgrade · removed: Please keep this warning.',
    '- [ ] L80–82 · moved: Why did this move?',
    '',
    '## docs/tuning.md',
    '- [ ] L1 · §Tuning · added: Looks good.',
    '',
  ].join('\n'));
});

test('formatComments: empty, anonymous, stale, and oversized input', () => {
  const base = { title: 'T', date: '2026-12-10', base: 'a', head: 'working tree', blocks: EXPORT_BLOCKS };
  assert.equal(
    formatComments({ ...base, reviewer: '  ', comments: [] }),
    '# Review comments: T\n\nReviewer: (name not given) · 2026-12-10 · a → working tree\n\nNo comments.\n',
  );
  // Comments pointing at blocks that do not exist, or blank ones, are dropped.
  const text = formatComments({ ...base, reviewer: 'R', comments: [{ n: 99, text: 'x' }, { n: 0, text: '   ' }, { n: 0, text: 'ok', quote: 'q'.repeat(400) }] });
  assert.equal(text.match(/- \[ \]/g).length, 1);
  assert.match(text, /> "q{199}…"/);
});

test('formatComments: is self-contained — it runs when rebuilt from its own source', () => {
  // This is exactly how the page gets it; an accidental outer reference
  // would work in Node and break in the browser.
  const rebuilt = new Function(`return (${formatComments.toString().replace(/^export\s+/, '')})`)();
  const input = { title: 'T', reviewer: 'R', date: 'D', base: 'a', head: 'b', blocks: EXPORT_BLOCKS, comments: [{ n: 1, text: 'hi' }] };
  assert.equal(rebuilt(input), formatComments(input));
});

// ---------------------------------------------------------------------------
// Git input
// ---------------------------------------------------------------------------

function makeRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'wc-review-'));
  const git = (...args) => execFileSync('git', args, {
    cwd: dir,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null',
      GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@example.invalid',
      GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z' },
  });
  const write = (path, text) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  };
  git('init', '-q', '-b', 'main');
  write('docs/guide.md', '# Guide\n\nThe port is 8080.\n\nStable paragraph.\n');
  write('docs/old name.md', '# Renamed\n\nThis text stays exactly the same across the rename.\n\nSo does this second paragraph.\n');
  write('docs/gone.md', '# Gone\n\nBye.\n');
  write('docs/reflow.md', 'one two\nthree\n');
  write('other/notes.md', '# Other\n\nOutside docs.\n');
  write('src/app.js', 'console.log(1);\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'docs: first draft');
  git('tag', 'v1');

  write('docs/guide.md', '# Guide\n\nThe port is 8443.\n\nStable paragraph.\n');
  git('mv', 'docs/old name.md', 'docs/new name.md');
  git('rm', '-q', 'docs/gone.md');
  write('docs/reflow.md', 'one\ntwo three\n');
  write('docs/added.md', '# Added\n\nNew page.\n');
  write('other/notes.md', '# Other\n\nOutside docs, edited.\n');
  write('src/app.js', 'console.log(2);\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'docs: second draft <b>bold</b>');
  return { dir, git, write, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test('git: parseRange and parseNameStatus', () => {
  assert.deepEqual(parseRange('main'), { base: 'main', head: null, mergeBase: false });
  assert.deepEqual(parseRange('main..feature'), { base: 'main', head: 'feature', mergeBase: false });
  assert.deepEqual(parseRange('main...feature'), { base: 'main', head: 'feature', mergeBase: true });
  assert.deepEqual(parseRange('main..'), { base: 'main', head: 'HEAD', mergeBase: false });
  assert.deepEqual(
    parseNameStatus('M\0a.md\0R087\0old name.md\0new name.md\0A\0b.md\0D\0c.md\0T\0d.md\0U\0e.md\0'),
    [
      { status: 'modified', path: 'a.md', oldPath: null },
      { status: 'renamed', path: 'new name.md', oldPath: 'old name.md' },
      { status: 'added', path: 'b.md', oldPath: null },
      { status: 'deleted', path: 'c.md', oldPath: null },
      { status: 'modified', path: 'd.md', oldPath: null },
      { status: 'unmerged', path: 'e.md', oldPath: null },
    ],
  );
});

test('git: collects modified, added, deleted and renamed Markdown; ignores other files', (t) => {
  const repo = makeRepo();
  t.after(repo.cleanup);
  const changes = collectChanges({ range: 'v1..HEAD', cwd: repo.dir });
  assert.equal(changes.base.ref, 'v1');
  assert.match(changes.base.short, /^[0-9a-f]{7,}$/);
  assert.equal(changes.head.subject, 'docs: second draft <b>bold</b>');
  assert.deepEqual(changes.files.map((file) => [file.status, file.path, file.oldPath]), [
    ['added', 'docs/added.md', null],
    ['deleted', 'docs/gone.md', null],
    ['modified', 'docs/guide.md', null],
    ['renamed', 'docs/new name.md', 'docs/old name.md'],
    ['modified', 'docs/reflow.md', null],
    ['modified', 'other/notes.md', null],
  ]);
  const byPath = Object.fromEntries(changes.files.map((file) => [file.path, file]));
  assert.equal(byPath['docs/added.md'].before, null);
  assert.equal(byPath['docs/gone.md'].after, null);
  assert.match(byPath['docs/guide.md'].before, /8080/);
  assert.match(byPath['docs/guide.md'].after, /8443/);
  assert.match(byPath['docs/new name.md'].before, /stays exactly the same/);

  // Path filter, from a subdirectory, with a pathspec relative to it.
  const scoped = collectChanges({ range: 'v1..HEAD', paths: ['.'], cwd: join(repo.dir, 'other') });
  assert.deepEqual(scoped.files.map((file) => file.path), ['other/notes.md']);
});

test('git: no head means the working tree — uncommitted edits and untracked drafts', (t) => {
  const repo = makeRepo();
  t.after(repo.cleanup);
  repo.write('docs/guide.md', '# Guide\n\nThe port is 9000.\n\nStable paragraph.\n');
  repo.write('docs/draft.md', '# Draft\n\nNot committed, not even added.\n');
  repo.write('docs/scratch.txt', 'not markdown\n');
  const changes = collectChanges({ range: 'HEAD', cwd: repo.dir });
  assert.equal(changes.head.worktree, true);
  assert.deepEqual(changes.files.map((file) => [file.status, file.path]), [
    ['added', 'docs/draft.md'],
    ['modified', 'docs/guide.md'],
  ]);
  assert.match(changes.files[1].after, /9000/);
});

test('git: working-tree mode never follows a symlink out of the repository', (t) => {
  const repo = makeRepo();
  t.after(repo.cleanup);
  const outside = mkdtempSync(join(tmpdir(), 'wc-secret-'));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  writeFileSync(join(outside, 'secret.txt'), '# TOP SECRET\n\nprivate key material\n');
  // An untracked link, and a tracked file swapped for a link.
  symlinkSync(join(outside, 'secret.txt'), join(repo.dir, 'docs', 'leak.md'));
  rmSync(join(repo.dir, 'docs', 'guide.md'));
  symlinkSync(join(outside, 'secret.txt'), join(repo.dir, 'docs', 'guide.md'));
  repo.write('docs/real.md', '# Real\n');
  const changes = collectChanges({ range: 'HEAD', cwd: repo.dir });
  assert.deepEqual(changes.files.map((file) => file.path), ['docs/real.md']);
  assert.ok(!JSON.stringify(changes).includes('TOP SECRET'));
});

test('git: an unresolved merge conflict stops the review instead of dropping the file', (t) => {
  const repo = makeRepo();
  t.after(repo.cleanup);
  repo.git('checkout', '-q', '-b', 'theirs', 'v1');
  repo.write('docs/guide.md', '# Guide\n\nThe port is 1111.\n\nStable paragraph.\n');
  repo.git('commit', '-q', '-am', 'docs: theirs');
  repo.git('checkout', '-q', 'main');
  assert.throws(() => repo.git('merge', '-q', 'theirs'));
  assert.throws(
    () => collectChanges({ range: 'v1', cwd: repo.dir }),
    (error) => error instanceof ReviewInputError && /Resolve merge conflicts first — unmerged: docs\/guide\.md/.test(error.message),
  );
});

test('git: "a...b" compares from the merge base (the pull-request view)', (t) => {
  const repo = makeRepo();
  t.after(repo.cleanup);
  repo.git('checkout', '-q', '-b', 'feature', 'v1');
  repo.write('docs/feature.md', '# Feature\n');
  repo.git('add', '-A');
  repo.git('commit', '-q', '-m', 'docs: feature page');
  // main has moved on since v1, but the PR view shows only the branch's work.
  const pr = collectChanges({ range: 'main...feature', cwd: repo.dir });
  assert.deepEqual(pr.files.map((file) => file.path), ['docs/feature.md']);
  const direct = collectChanges({ range: 'main..feature', cwd: repo.dir });
  assert.ok(direct.files.length > 1);
});

test('git: bad input fails clearly and can never be read as an option', (t) => {
  const repo = makeRepo();
  t.after(repo.cleanup);
  const outside = mkdtempSync(join(tmpdir(), 'wc-norepo-'));
  t.after(() => rmSync(outside, { recursive: true, force: true }));

  assert.throws(() => collectChanges({ range: 'no-such-ref', cwd: repo.dir }), (e) => e instanceof ReviewInputError && /Unknown Git revision: no-such-ref/.test(e.message));
  assert.throws(() => collectChanges({ range: 'HEAD', cwd: outside }), /Not inside a Git repository/);
  assert.throws(() => collectChanges({ range: '', cwd: repo.dir }), /base revision is required/);
  for (const evil of ['--output=pwned.txt', '-p', '--upload-pack=touch pwned', 'v1..--output=pwned.txt']) {
    assert.throws(() => collectChanges({ range: evil, cwd: repo.dir }), ReviewInputError, evil);
  }
  // A pathspec that looks like an option is still only a path.
  const changes = collectChanges({ range: 'v1..HEAD', paths: ['--output=pwned.txt'], cwd: repo.dir });
  assert.deepEqual(changes.files, []);
  assert.ok(!existsSync(join(repo.dir, 'pwned.txt')));
  assert.ok(!existsSync(join(repo.dir, 'pwned')));
});

test('buildReview: end to end from a repository', (t) => {
  const repo = makeRepo();
  t.after(repo.cleanup);
  const review = buildReview({ range: 'v1..HEAD', cwd: repo.dir, now: new Date('2026-12-10T00:00:00Z') });
  assert.equal(review.files, 5);
  assert.deepEqual(review.unchangedFiles, ['docs/reflow.md']);
  assert.match(review.html, /The port is <del>.*8080.*<\/del><ins>.*8443.*<\/ins>\./);
  assert.match(review.html, /Renamed from <code>docs\/old name\.md<\/code>/);
  assert.ok(review.html.includes('docs: second draft &lt;b&gt;bold&lt;/b&gt;'));
  // Default title is the repository folder name.
  assert.ok(review.html.includes(`<h1>${esc(repo.dir.split('/').pop())}</h1>`));

  assert.throws(() => buildReview({ range: 'HEAD..HEAD', cwd: repo.dir }), /No Markdown files changed/);
  assert.throws(() => buildReview({ range: 'v1..HEAD', paths: ['docs/reflow.md'], cwd: repo.dir }), /only spacing or line wrapping differs/);
});

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

test('cli review: writes the page, reports counts, honours --out/--title and SOURCE_DATE_EPOCH', (t) => {
  const repo = makeRepo();
  t.after(repo.cleanup);
  const run = (args, env = {}) => spawnSync(process.execPath, [CLI, 'review', ...args], {
    cwd: repo.dir, encoding: 'utf8', env: { ...process.env, ...env },
  });

  const first = run(['v1..HEAD', 'docs', '--out', 'out/page.html', '--title', 'My Docs'], { SOURCE_DATE_EPOCH: '1700000000' });
  assert.equal(first.status, 1, 'the out/ directory does not exist: a real error, not a silent mkdir');
  assert.match(first.stderr, /^review: cannot write .*out\/page\.html \(ENOENT\)\n$/);
  mkdirSync(join(repo.dir, 'out'));
  const ok = run(['v1..HEAD', 'docs', '--out', 'out/page.html', '--title', 'My Docs'], { SOURCE_DATE_EPOCH: '1700000000' });
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /review: 4 files, 1 changed, 2 added, 2 removed/);
  assert.match(ok.stdout, /skipped 1 file with only spacing or line-wrap changes/);
  assert.match(ok.stdout, /wrote .*out\/page\.html/);
  const html = readFileSync(join(repo.dir, 'out', 'page.html'), 'utf8');
  assert.ok(html.includes('<h1>My Docs</h1>'));
  assert.match(html, /generated 2023-11-14 22:13 UTC/);
  assert.ok(!html.includes('other/notes.md'), 'path filter applied');

  const again = run(['v1..HEAD', 'docs', '--out', 'out/again.html', '--title', 'My Docs'], { SOURCE_DATE_EPOCH: '1700000000' });
  assert.equal(again.status, 0);
  assert.equal(readFileSync(join(repo.dir, 'out', 'again.html'), 'utf8'), html, 'reproducible');

  // Default filename: review-<base>-<head>.html, or -wt for the working tree.
  const named = run(['v1..HEAD']);
  assert.match(named.stdout, /wrote .*review-[0-9a-f]{7,}-[0-9a-f]{7,}\.html/);
  repo.write('docs/guide.md', '# Guide\n\nUncommitted edit.\n');
  const wt = run(['HEAD']);
  assert.match(wt.stdout, /wrote .*review-[0-9a-f]{7,}-wt\.html/);
});

test('cli review: usage and input errors exit non-zero with a clear message', (t) => {
  const repo = makeRepo();
  t.after(repo.cleanup);
  const run = (args) => spawnSync(process.execPath, [CLI, 'review', ...args], { cwd: repo.dir, encoding: 'utf8' });

  const usage = run([]);
  assert.equal(usage.status, 1);
  assert.match(usage.stderr, /Usage: what-changed review <base>/);
  assert.equal(run(['v1', '--out']).status, 1);
  assert.equal(run(['v1', '--bogus']).status, 1);

  const bad = run(['nope..HEAD']);
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /review: Unknown Git revision: nope/);

  const none = run(['HEAD..HEAD']);
  assert.equal(none.status, 1);
  assert.match(none.stderr, /review: No Markdown files changed/);
});
