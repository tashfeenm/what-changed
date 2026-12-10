// Block-level diff over read-better's canonical blocks: added / removed /
// changed / moved. Format knowledge lives in the codec (block types, labels,
// stable IDs); this file is pure comparison — identity matching, similarity
// re-pairing of edits, LCS move detection. Moved here from the codec repo:
// reading is read-better's job, answering "what changed?" is ours.
// matchBlocks decides; blockDiff and alignBlocks are two views of it.
import { contentOf, labelOf } from 'read-better';

/**
 * Decide which blocks of A and B are the same thing. Pure matching, no
 * presentation — blockDiff (change ops) and alignBlocks (full-document
 * layout) are both views over this one answer, so they can never disagree.
 *
 * Returns:
 *   pairs   — [{ old, new, status: 'same'|'changed', via: 'id'|'similarity' }]
 *             id pairs first (B order), then similarity re-pairs (A order).
 *   removed — A blocks with no counterpart (A order).
 *   added   — B blocks with no counterpart (B order).
 *   moved   — B blocks whose id survived but whose relative order broke.
 */
export function matchBlocks(blocksA, blocksB) {
  const idsA = new Map(blocksA.map((blk, i) => [blk.id, { blk, i }]));
  const idsB = new Map(blocksB.map((blk, i) => [blk.id, { blk, i }]));

  let removed = blocksA.filter((blk) => !idsB.has(blk.id));
  let added = blocksB.filter((blk) => !idsA.has(blk.id));
  const pairs = [];

  // Same identity, different fingerprint → the block changed in place. This
  // is the only way edits surface in native-id formats (Figma nodes,
  // "METHOD /path" endpoints), where an edit does NOT change the id.
  for (const [id, { blk: newBlock }] of idsB) {
    const prev = idsA.get(id);
    if (!prev) continue;
    const oldBlock = prev.blk;
    const same = (oldBlock.hash ?? contentOf(oldBlock)) === (newBlock.hash ?? contentOf(newBlock));
    pairs.push({ old: oldBlock, new: newBlock, status: same ? 'same' : 'changed', via: 'id' });
  }

  // Pair up edits: same type, most-similar content above threshold. ONLY for
  // content-derived ids, where an edit changes the id — native-id blocks with
  // different ids are genuinely different things (their edits were already
  // caught by the same-id/different-hash pass above).
  for (const oldBlock of [...removed]) {
    if (oldBlock.idSource === 'native') continue;
    let best = null;
    for (const newBlock of added) {
      if (newBlock.type !== oldBlock.type) continue;
      if (newBlock.idSource === 'native') continue;
      const score = similarity(contentOf(oldBlock), contentOf(newBlock));
      if (score >= 0.4 && (!best || score > best.score)) best = { newBlock, score };
    }
    if (best) {
      pairs.push({ old: oldBlock, new: best.newBlock, status: 'changed', via: 'similarity' });
      removed = removed.filter((blk) => blk !== oldBlock);
      added = added.filter((blk) => blk !== best.newBlock);
    }
  }

  // Moves: ids present in both docs whose relative order broke. Blocks on the
  // longest common subsequence of shared ids kept their order; the rest moved.
  const sharedA = blocksA.filter((blk) => idsB.has(blk.id)).map((blk) => blk.id);
  const sharedB = blocksB.filter((blk) => idsA.has(blk.id)).map((blk) => blk.id);
  const stable = new Set(lcs(sharedA, sharedB));
  const moved = sharedB.filter((id) => !stable.has(id)).map((id) => idsB.get(id).blk);

  return { pairs, removed, added, moved };
}

/**
 * Diff two canonical block arrays.
 * Returns ops: { op: 'added'|'removed'|'changed'|'moved', type, label,
 *                before?, after?, summary }.
 */
export function blockDiff(blocksA, blocksB) {
  const { pairs, removed, added, moved } = matchBlocks(blocksA, blocksB);
  const ops = [];

  for (const pair of pairs) {
    if (pair.status !== 'changed') continue;
    ops.push({
      op: 'changed',
      // Similarity re-pairs have always reported the OLD block's type; the
      // two are equal by construction, but keep the historical field source.
      type: pair.via === 'id' ? pair.new.type : pair.old.type,
      label: labelOf(pair.new),
      before: contentOf(pair.old),
      after: contentOf(pair.new),
      summary: changeSummary(pair.old, pair.new),
    });
  }
  for (const blk of removed) {
    ops.push({ op: 'removed', type: blk.type, label: labelOf(blk), before: contentOf(blk),
      summary: `${labelOf(blk)} removed` });
  }
  for (const blk of added) {
    ops.push({ op: 'added', type: blk.type, label: labelOf(blk), after: contentOf(blk),
      summary: `${labelOf(blk)} added` });
  }
  for (const blk of moved) {
    ops.push({ op: 'moved', type: blk.type, label: labelOf(blk), summary: `${labelOf(blk)} moved` });
  }

  return ops;
}

/**
 * Lay out BOTH documents as one ordered sequence — the shape a full-page
 * review view needs (blockDiff only lists what changed, with no positions).
 *
 * Rows follow B's order. Each row:
 *   { status: 'unchanged'|'changed'|'added'|'removed', moved: boolean,
 *     before?: Block, after?: Block }
 * `moved` may accompany 'unchanged' or 'changed' (it describes position, not
 * content). A removed block sits directly after the row of its nearest
 * preceding A-neighbour that survived IN PLACE (a neighbour that moved away
 * is a misleading anchor), or at the top when there is none. Every block of
 * A and of B appears in exactly one row.
 */
export function alignBlocks(blocksA, blocksB) {
  const { pairs, removed, moved } = matchBlocks(blocksA, blocksB);
  const pairByNew = new Map(pairs.map((pair) => [pair.new, pair]));
  const pairByOld = new Map(pairs.map((pair) => [pair.old, pair]));
  const movedSet = new Set(moved);
  const removedSet = new Set(removed);

  // Anchor each removed block: walk back through A to a stable survivor.
  const START = Symbol('start');
  const removedAfter = new Map();
  let anchor = START;
  for (const blk of blocksA) {
    if (removedSet.has(blk)) {
      if (!removedAfter.has(anchor)) removedAfter.set(anchor, []);
      removedAfter.get(anchor).push(blk);
      continue;
    }
    const pair = pairByOld.get(blk);
    if (pair && !movedSet.has(pair.new)) anchor = pair.new;
  }

  const rows = [];
  const emitRemoved = (key) => {
    for (const blk of removedAfter.get(key) ?? []) rows.push({ status: 'removed', moved: false, before: blk });
  };
  emitRemoved(START);
  for (const blk of blocksB) {
    const pair = pairByNew.get(blk);
    if (pair) {
      rows.push({
        status: pair.status === 'same' ? 'unchanged' : 'changed',
        moved: movedSet.has(blk),
        before: pair.old,
        after: blk,
      });
    } else {
      rows.push({ status: 'added', moved: false, after: blk });
    }
    emitRemoved(blk);
  }
  return rows;
}

function changeSummary(oldBlock, newBlock) {
  if (oldBlock.type === 'heading' && oldBlock.text !== newBlock.text) {
    return `section retitled: "${oldBlock.text}" → "${newBlock.text}"`;
  }
  if (oldBlock.type === 'tasks') {
    const doneBefore = oldBlock.items.filter((t) => t.state === 'done').length;
    const doneAfter = newBlock.items.filter((t) => t.state === 'done').length;
    if (newBlock.items.length !== oldBlock.items.length) {
      return `task list: ${oldBlock.items.length} → ${newBlock.items.length} tasks`;
    }
    if (doneAfter !== doneBefore) {
      return `task list: ${doneAfter}/${newBlock.items.length} done (was ${doneBefore})`;
    }
  }
  if (oldBlock.type === 'list' && newBlock.items.length !== oldBlock.items.length) {
    return `${labelOf(newBlock)}: ${oldBlock.items.length} → ${newBlock.items.length} items`;
  }
  if (oldBlock.type === 'table' && newBlock.rows.length !== oldBlock.rows.length) {
    return `table: ${oldBlock.rows.length} → ${newBlock.rows.length} rows`;
  }
  const metaDelta = metaSummary(oldBlock.meta, newBlock.meta);
  if (metaDelta && contentOf(oldBlock) === contentOf(newBlock)) {
    return `${labelOf(newBlock)}: ${metaDelta}`;
  }
  return `${labelOf(newBlock)} edited${metaDelta ? ` (${metaDelta})` : ''}`;
}

/** Format-neutral summary of meta differences ("required param `role` added"). */
function metaSummary(oldMeta, newMeta) {
  if (!oldMeta && !newMeta) return null;
  const parts = [];
  const keys = new Set([...Object.keys(oldMeta ?? {}), ...Object.keys(newMeta ?? {})]);
  for (const key of keys) {
    const a = oldMeta?.[key];
    const b = newMeta?.[key];
    if (JSON.stringify(a) === JSON.stringify(b)) continue;
    if (Array.isArray(a) || Array.isArray(b)) {
      const setA = new Set((a ?? []).map(String));
      const setB = new Set((b ?? []).map(String));
      for (const v of setB) if (!setA.has(v)) parts.push(`${key} ${v} added`);
      for (const v of setA) if (!setB.has(v)) parts.push(`${key} ${v} removed`);
    } else {
      parts.push(`${key}: ${a ?? '(none)'} → ${b ?? '(none)'}`);
    }
  }
  return parts.length ? parts.join(', ') : null;
}

/** Word-set Jaccard similarity — cheap and good enough to pair edits. */
export function similarity(a, b) {
  const setA = new Set(a.toLowerCase().split(/\W+/).filter(Boolean));
  const setB = new Set(b.toLowerCase().split(/\W+/).filter(Boolean));
  if (!setA.size && !setB.size) return 1;
  let overlap = 0;
  for (const word of setA) if (setB.has(word)) overlap += 1;
  return overlap / (setA.size + setB.size - overlap);
}

function lcs(a, b) {
  const dp = Array.from({ length: a.length + 1 }, () => new Array(b.length + 1).fill(0));
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      dp[i][j] = a[i - 1] === b[j - 1] ? dp[i - 1][j - 1] + 1 : Math.max(dp[i - 1][j], dp[i][j - 1]);
    }
  }
  const out = [];
  let i = a.length, j = b.length;
  while (i > 0 && j > 0) {
    if (a[i - 1] === b[j - 1]) { out.unshift(a[i - 1]); i--; j--; }
    else if (dp[i - 1][j] >= dp[i][j - 1]) i--;
    else j--;
  }
  return out;
}
