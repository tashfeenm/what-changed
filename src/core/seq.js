// Sequence diff shared by the review page's fine-grained views (words in a
// paragraph, lines in a code block, items in a list). Plain LCS with common
// prefix/suffix trimming — inputs here are one block at a time, so the
// quadratic table stays small; callers cap what they hand in.

/**
 * Diff two arrays. `key` maps an element to the value compared for equality.
 * Returns steps in document order: { op: 'same', a, b } | { op: 'del', a } |
 * { op: 'ins', b }, where a/b are indexes into the inputs. Deletions are
 * emitted before insertions inside a changed region.
 */
export function diffSeq(a, b, key = (x) => x) {
  const ka = a.map(key);
  const kb = b.map(key);
  let head = 0;
  while (head < ka.length && head < kb.length && ka[head] === kb[head]) head += 1;
  let tailA = ka.length;
  let tailB = kb.length;
  while (tailA > head && tailB > head && ka[tailA - 1] === kb[tailB - 1]) { tailA -= 1; tailB -= 1; }

  const steps = [];
  for (let i = 0; i < head; i += 1) steps.push({ op: 'same', a: i, b: i });

  const n = tailA - head;
  const m = tailB - head;
  if (n && m) {
    const width = m + 1;
    const table = new Uint32Array((n + 1) * width);
    for (let i = n - 1; i >= 0; i -= 1) {
      for (let j = m - 1; j >= 0; j -= 1) {
        table[i * width + j] = ka[head + i] === kb[head + j]
          ? table[(i + 1) * width + j + 1] + 1
          : Math.max(table[(i + 1) * width + j], table[i * width + j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (ka[head + i] === kb[head + j]) {
        steps.push({ op: 'same', a: head + i, b: head + j });
        i += 1; j += 1;
      } else if (table[(i + 1) * width + j] >= table[i * width + j + 1]) {
        steps.push({ op: 'del', a: head + i });
        i += 1;
      } else {
        steps.push({ op: 'ins', b: head + j });
        j += 1;
      }
    }
    for (; i < n; i += 1) steps.push({ op: 'del', a: head + i });
    for (; j < m; j += 1) steps.push({ op: 'ins', b: head + j });
  } else {
    for (let i = 0; i < n; i += 1) steps.push({ op: 'del', a: head + i });
    for (let j = 0; j < m; j += 1) steps.push({ op: 'ins', b: head + j });
  }

  for (let i = tailA, j = tailB; i < ka.length; i += 1, j += 1) steps.push({ op: 'same', a: i, b: j });
  return regroup(steps);
}

/** Within each changed region, put every deletion before every insertion. */
function regroup(steps) {
  const out = [];
  let dels = [];
  let inss = [];
  const flush = () => { out.push(...dels, ...inss); dels = []; inss = []; };
  for (const step of steps) {
    if (step.op === 'same') { flush(); out.push(step); }
    else if (step.op === 'del') dels.push(step);
    else inss.push(step);
  }
  flush();
  return out;
}
