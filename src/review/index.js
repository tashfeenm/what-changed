// `what-changed review`: Git change set → one self-contained HTML review
// page for people who do not read diffs. Git stays the source of truth; the
// page is a disposable view, regenerated rather than maintained.
import { basename } from 'node:path';
import { collectChanges, ReviewInputError } from './git.js';
import { renderPage } from './page.js';

export { ReviewInputError } from './git.js';
export { renderPage, buildModel } from './page.js';
export { formatComments } from './export.js';

/** Generation time: SOURCE_DATE_EPOCH (seconds) when set, so output is
 *  reproducible; the clock otherwise. */
export function generationTime(env = process.env) {
  const epoch = env.SOURCE_DATE_EPOCH;
  if (epoch !== undefined && /^\d+$/.test(epoch)) return new Date(Number(epoch) * 1000);
  return new Date();
}

/**
 * @param {object} options
 * @param {string} options.range   "<base>", "<base>..<head>" or "<base>...<head>"
 * @param {string[]} [options.paths]
 * @param {string} [options.cwd]
 * @param {string} [options.title] defaults to the repository folder name
 * @param {Date} [options.now]
 */
export function buildReview({ range, paths = [], cwd = process.cwd(), title = null, now = generationTime() }) {
  const changes = collectChanges({ range, paths, cwd });
  if (!changes.files.length) {
    throw new ReviewInputError(`No Markdown files changed between ${changes.base.ref} and ${changes.head.ref}.`);
  }
  const page = renderPage({
    title: title ?? basename(changes.root),
    base: changes.base,
    head: changes.head,
    files: changes.files,
    now,
  });
  if (!page.files) {
    throw new ReviewInputError(
      `No reviewable changes between ${changes.base.ref} and ${changes.head.ref}: only spacing or line wrapping differs.`,
    );
  }
  return { ...page, base: changes.base, head: changes.head };
}
