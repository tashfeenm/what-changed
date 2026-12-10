// The reviewer's comments → a Markdown checklist the writer works through.
//
// This function is embedded verbatim into the review page (via
// Function.prototype.toString) AND unit-tested here in Node, so the page and
// the tests can never drift. It must therefore stay self-contained: no
// imports, no references to anything outside its own body.

/**
 * @param {object} input
 * @param {string} input.title
 * @param {string} input.reviewer
 * @param {string} input.date      e.g. "2026-12-10"
 * @param {string} input.base      short base revision
 * @param {string} input.head      short head revision, or "working tree"
 * @param {Array<{f:string, l:number[]|null, bl:number[]|null, s:string, st:string, m:boolean}>} input.blocks
 *        page blocks by index: file, head lines, base lines, section, status, moved
 * @param {Array<{n:number, text:string, quote?:string, ts?:number}>} input.comments
 * @returns {string} Markdown
 */
export function formatComments(input) {
  var blocks = input.blocks || [];
  var comments = (input.comments || []).filter(function (c) {
    return c && blocks[c.n] && String(c.text || '').trim();
  });
  var out = [];
  out.push('# Review comments: ' + (input.title || 'Untitled'));
  out.push('');
  out.push('Reviewer: ' + (String(input.reviewer || '').trim() || '(name not given)')
    + ' · ' + input.date + ' · ' + input.base + ' → ' + input.head);

  if (!comments.length) {
    out.push('');
    out.push('No comments.');
    return out.join('\n') + '\n';
  }

  function range(lines) {
    if (!lines) return '';
    return lines[0] === lines[1] ? 'L' + lines[0] : 'L' + lines[0] + '–' + lines[1];
  }

  // Page order: by block, then by when the comment was written.
  comments = comments.slice().sort(function (x, y) {
    return x.n - y.n || (x.ts || 0) - (y.ts || 0);
  });

  var currentFile = null;
  comments.forEach(function (c) {
    var block = blocks[c.n];
    if (block.f !== currentFile) {
      currentFile = block.f;
      out.push('');
      out.push('## ' + currentFile);
    }
    var where = [];
    // Removed text no longer has a line in the new version: cite the old one.
    if (block.st === 'removed') {
      if (block.bl) where.push('base ' + range(block.bl));
    } else if (block.l) {
      where.push(range(block.l));
    }
    if (block.s) where.push('§' + block.s);
    var status = block.st === 'unchanged' ? (block.m ? 'moved' : '') : block.st + (block.m ? ', moved' : '');
    if (status) where.push(status);

    var text = String(c.text).trim().split(/\r?\n/);
    out.push('- [ ] ' + (where.length ? where.join(' · ') + ': ' : '') + text[0]);
    for (var i = 1; i < text.length; i += 1) out.push('  ' + text[i]);
    var quote = String(c.quote || '').replace(/\s+/g, ' ').trim();
    if (quote) {
      if (quote.length > 200) quote = quote.slice(0, 199) + '…';
      out.push('  > "' + quote + '"');
    }
  });
  return out.join('\n') + '\n';
}
