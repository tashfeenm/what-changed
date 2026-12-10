// Word-level diff for prose blocks: which words inside an edited paragraph
// changed. Inline Markdown constructs are kept ATOMIC — a link, code span,
// image, or emphasis run is one token — so the renderer never has to close
// an <ins>/<del> in the middle of half a link.
import { diffSeq } from '../core/seq.js';

/** Above this many tokens on either side, don't attempt a word diff. */
export const WORD_DIFF_TOKEN_CAP = 2000;

const TOKEN = new RegExp([
  '`+[^`\\n]+`+',                                          // code span
  '!?\\[[^\\]\\n]*\\]\\((?:[^()\\n]|\\([^()\\n]*\\))*\\)',  // link or image
  '<(?:https?:\\/\\/|mailto:)[^>\\s]+>',                   // autolink
  '\\*\\*[^*\\n]+\\*\\*',                                  // **strong**
  '(?<![\\p{L}\\p{N}_])__[^_\\n]+__(?![\\p{L}\\p{N}_])',   // __strong__
  '~~[^~\\n]+~~',                                          // ~~strike~~
  '\\*[^*\\s](?:[^*\\n]*[^*\\s])?\\*',                     // *em*
  '(?<![\\p{L}\\p{N}_])_[^_\\s](?:[^_\\n]*[^_\\s])?_(?![\\p{L}\\p{N}_])', // _em_
  '\\\\.',                                                 // backslash escape
  "[\\p{L}\\p{N}_]+(?:['’.\\-/][\\p{L}\\p{N}_]+)*",        // word (incl. v1.2, a-b, a/b)
  '\\s+',                                                  // whitespace
  '[^]',                                                   // any other single char
].join('|'), 'gu');

export function tokenize(text) {
  return String(text).match(TOKEN) ?? [];
}

/** Whitespace compares equal whatever its exact shape — a reflowed paragraph
 *  is not an edit — except that a blank line (paragraph break) is distinct. */
function tokenKey(token) {
  if (/^\s+$/.test(token)) return /\n[^\S\n]*\n/.test(token) ? '\n\n' : ' ';
  return token;
}

/**
 * Diff two prose strings.
 * Returns { runs: [{ op: 'same'|'del'|'ins', text }], coarse: boolean }.
 * same+ins concatenated is exactly `after`; same+del is `before` up to
 * whitespace shape. `coarse` is true when the size cap forced a whole-text
 * before/after instead of a real word diff.
 */
export function wordDiff(before, after) {
  const a = tokenize(before);
  const b = tokenize(after);
  if (a.length > WORD_DIFF_TOKEN_CAP || b.length > WORD_DIFF_TOKEN_CAP) {
    const runs = [];
    if (before) runs.push({ op: 'del', text: String(before) });
    if (after) runs.push({ op: 'ins', text: String(after) });
    return { runs, coarse: true };
  }

  // Raw per-token ops. A matched token keeps the AFTER spelling (whitespace
  // shape can differ), plus the BEFORE spelling in case it gets absorbed.
  let ops = diffSeq(a, b, tokenKey).map((step) => (
    step.op === 'same' ? { op: 'same', text: b[step.b], old: a[step.a] }
      : step.op === 'del' ? { op: 'del', text: a[step.a] }
        : { op: 'ins', text: b[step.b] }
  ));

  // Readability: whitespace that "matches" between two changed words only
  // chops one edit into confetti. Fold it into both sides of the change.
  ops = ops.flatMap((op, i) => {
    const bridges = op.op === 'same' && /^\s+$/.test(op.text)
      && ops[i - 1] && ops[i - 1].op !== 'same' && ops[i + 1] && ops[i + 1].op !== 'same';
    return bridges ? [{ op: 'del', text: op.old }, { op: 'ins', text: op.text }] : [op];
  });

  // Merge into runs; inside a changed region, all deletions then insertions.
  const runs = [];
  let del = '';
  let ins = '';
  const flush = () => {
    if (del) runs.push({ op: 'del', text: del });
    if (ins) runs.push({ op: 'ins', text: ins });
    del = ''; ins = '';
  };
  for (const op of ops) {
    if (op.op === 'del') del += op.text;
    else if (op.op === 'ins') ins += op.text;
    else {
      flush();
      const last = runs[runs.length - 1];
      if (last?.op === 'same') last.text += op.text;
      else runs.push({ op: 'same', text: op.text });
    }
  }
  flush();
  return { runs, coarse: false };
}
