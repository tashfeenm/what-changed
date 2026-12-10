// Git input for the review page: which Markdown files differ between two
// points, and both versions of each. Every git call is an argument array —
// no shell — and user-supplied refs can never be read as options.
import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const MARKDOWN = /\.(md|markdown)$/i;

export class ReviewInputError extends Error {}

function git(args, cwd) {
  try {
    return execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      maxBuffer: 256 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    if (error.code === 'ENOENT') throw new ReviewInputError('git is not installed or not on PATH.');
    const detail = String(error.stderr ?? '').trim().split('\n')[0];
    const failure = new ReviewInputError(detail || `git ${args[0]} failed`);
    failure.cause = error;
    throw failure;
  }
}

function resolveCommit(ref, cwd) {
  if (!ref || ref.startsWith('-') || /[\0\n]/.test(ref)) {
    throw new ReviewInputError(`Not a valid Git revision: ${JSON.stringify(ref)}`);
  }
  try {
    return git(['rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`], cwd).trim();
  } catch {
    throw new ReviewInputError(`Unknown Git revision: ${ref}`);
  }
}

/**
 * Parse "<base>", "<base>..<head>", or "<base>...<head>".
 * - no head: compare base against the working tree (like `git diff <base>`);
 * - "a..b": compare a against b;
 * - "a...b": compare the merge base of a and b against b (the PR view).
 * An empty head ("main..") means HEAD, as in Git.
 */
export function parseRange(range) {
  const text = String(range ?? '');
  const three = text.indexOf('...');
  const two = text.indexOf('..');
  if (three >= 0) return { base: text.slice(0, three), head: text.slice(three + 3) || 'HEAD', mergeBase: true };
  if (two >= 0) return { base: text.slice(0, two), head: text.slice(two + 2) || 'HEAD', mergeBase: false };
  return { base: text, head: null, mergeBase: false };
}

/**
 * Collect the Markdown change set.
 * Returns { root, base, head, files } where base/head are
 * { ref, sha, short, subject } (head is { worktree: true, ... } with no sha
 * when comparing against uncommitted files) and files are
 * { path, oldPath, status: 'modified'|'added'|'deleted'|'renamed',
 *   before: string|null, after: string|null } in path order.
 */
export function collectChanges({ range, paths = [], cwd = process.cwd() }) {
  let root;
  try {
    root = git(['rev-parse', '--show-toplevel'], cwd).trim();
  } catch (error) {
    if (/git is not installed/.test(error.message)) throw error;
    throw new ReviewInputError('Not inside a Git repository.');
  }

  const parsed = parseRange(range);
  if (!parsed.base) throw new ReviewInputError('A base revision is required, e.g. `what-changed review main`.');
  let baseSha = resolveCommit(parsed.base, cwd);
  const headSha = parsed.head === null ? null : resolveCommit(parsed.head, cwd);
  if (parsed.mergeBase) {
    try {
      baseSha = git(['merge-base', baseSha, headSha], cwd).trim();
    } catch {
      throw new ReviewInputError(`${parsed.base} and ${parsed.head} have no common ancestor.`);
    }
  }

  const describe = (ref, sha) => {
    const [short, subject] = git(['log', '-1', '--format=%h%x00%s', sha], cwd).trim().split('\0');
    return { ref, sha, short, subject: subject ?? '' };
  };
  const base = describe(parsed.base, baseSha);
  const head = headSha ? describe(parsed.head, headSha) : { worktree: true, ref: 'working tree', sha: null, short: null, subject: '' };

  // `--` always separates revisions from paths; -z keeps odd filenames intact.
  const diffArgs = ['diff', '--name-status', '-M', '-z', '--no-ext-diff', baseSha];
  if (headSha) diffArgs.push(headSha);
  diffArgs.push('--', ...paths);
  const entries = parseNameStatus(git(diffArgs, cwd));

  // A file mid-merge has no single "after" to show. Dropping it quietly —
  // or rendering its conflict markers as prose — would hand the reviewer a
  // page that looks complete and is not. `git diff <commit>` does not
  // reliably flag these against the working tree, so ask the index.
  const unmerged = new Set(entries.filter((entry) => entry.status === 'unmerged').map((entry) => entry.path));
  if (!headSha) {
    for (const record of git(['ls-files', '--unmerged', '--full-name', '-z', '--', ...paths], cwd).split('\0')) {
      const tab = record.indexOf('\t');
      if (tab >= 0) unmerged.add(record.slice(tab + 1));
    }
  }
  const conflicted = [...unmerged].filter((path) => MARKDOWN.test(path)).sort();
  if (conflicted.length) {
    throw new ReviewInputError(`Resolve merge conflicts first — unmerged: ${conflicted.join(', ')}`);
  }

  // `git diff <base>` cannot see files Git is not tracking yet — exactly
  // the brand-new draft a writer is most likely to want reviewed.
  if (!headSha) {
    const known = new Set(entries.map((entry) => entry.path));
    const untracked = git(['ls-files', '--others', '--exclude-standard', '--full-name', '-z', '--', ...paths], cwd)
      .split('\0').filter(Boolean);
    for (const path of untracked) {
      if (!known.has(path)) entries.push({ status: 'added', path, oldPath: null });
    }
  }

  const readBase = (path) => git(['show', `${baseSha}:${path}`], cwd);
  const readHead = (path) => (headSha ? git(['show', `${headSha}:${path}`], cwd) : readFileSync(join(root, path), 'utf8'));

  // Working-tree mode reads the filesystem, and a page is made to be sent
  // to someone else: never follow a symlink (it could point at any file on
  // this machine) and never read anything that is not a plain file.
  const readable = (entry) => {
    if (headSha || entry.status === 'deleted') return true;
    try {
      return lstatSync(join(root, entry.path)).isFile();
    } catch {
      return false;
    }
  };

  const files = entries
    .filter((entry) => entry.status !== 'unmerged')
    .filter((entry) => MARKDOWN.test(entry.path) || (entry.oldPath && MARKDOWN.test(entry.oldPath)))
    .filter(readable)
    .sort((x, y) => (x.path < y.path ? -1 : x.path > y.path ? 1 : 0))
    .map((entry) => ({
      path: entry.path,
      oldPath: entry.oldPath,
      status: entry.status,
      before: entry.status === 'added' ? null : readBase(entry.oldPath ?? entry.path),
      after: entry.status === 'deleted' ? null : readHead(entry.path),
    }));

  return { root, base, head, files };
}

/** Parse `git diff --name-status -z`: "M\0path\0" and "R100\0old\0new\0". */
export function parseNameStatus(output) {
  const fields = output.split('\0');
  const entries = [];
  for (let i = 0; i < fields.length; i += 1) {
    const code = fields[i];
    if (!code) continue;
    const letter = code[0];
    if (letter === 'R' || letter === 'C') {
      const oldPath = fields[i + 1];
      const path = fields[i + 2];
      i += 2;
      // A copy leaves the original in place: the new file is simply added.
      entries.push(letter === 'R' ? { status: 'renamed', path, oldPath } : { status: 'added', path, oldPath: null });
      continue;
    }
    const path = fields[i + 1];
    i += 1;
    if (letter === 'A') entries.push({ status: 'added', path, oldPath: null });
    else if (letter === 'D') entries.push({ status: 'deleted', path, oldPath: null });
    else if (letter === 'M' || letter === 'T') entries.push({ status: 'modified', path, oldPath: null });
    else if (letter === 'U') entries.push({ status: 'unmerged', path, oldPath: null });
    // X (unknown) is a Git-internal oddity with nothing to show.
  }
  return entries;
}
