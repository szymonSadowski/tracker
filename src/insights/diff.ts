/**
 * The bounded patch reader (design D7).
 *
 * The single most consequential module in this change: it is the one place source code leaves the
 * system. Everything about it is therefore a bound.
 *
 * - **Fetched, used, discarded.** This module returns a string. Nothing writes it anywhere. The
 *   database stays a metrics store that happens to hold titles and paths rather than becoming a
 *   partial mirror of the customer's source at rest.
 * - **Excluded paths are excluded here too.** Lockfiles, generated code, and vendored trees are
 *   already declared noise for churn; they are noise for complexity, and they are the files most
 *   likely to blow the byte budget.
 * - **Every cap reports itself.** When a bound drops content, `truncated` is set, and the surface
 *   says the score was formed from part of the change. A partial view is reported as partial
 *   rather than scored as if complete.
 * - **It never competes with ingestion.** The calls go through the workspace's GitHub client and
 *   observe `rateLimitSafetyThreshold`; below it, insight generation pauses.
 */
import { isExcludedPath } from '../analysis/churn';
import type { GitHubRestClient } from '../github/rest';
import type { RateLimitTracker } from '../github/rate-limit';

/** Matches the path cap classification already uses. */
export const MAX_DIFF_FILES = 50;
/** One oversized file cannot consume the whole budget. */
export const MAX_DIFF_BYTES_PER_FILE = 16 * 1024;
/** Bounds prompt spend per pull request. */
export const MAX_DIFF_BYTES_TOTAL = 128 * 1024;

export interface BoundedDiff {
  /** The diff text to send, already bounded. Never persisted. */
  content: string;
  /** Files actually included. */
  files: number;
  /**
   * True when any bound or omission means the model sees less than the whole change — a cap, an
   * excluded path, or a file GitHub gave no patch for.
   */
  truncated: boolean;
}

export interface DiffReaderDeps {
  rest: GitHubRestClient;
  rateLimit: RateLimitTracker;
  churnExclusionPatterns: readonly string[];
}

export interface DiffTarget {
  owner: string;
  repo: string;
  number: number;
}

function byteLength(value: string): number {
  return Buffer.byteLength(value, 'utf8');
}

/** Cut to a byte budget on a line boundary, so the model is never shown half a diff line. */
function clipToBytes(patch: string, budget: number): string {
  if (byteLength(patch) <= budget) return patch;
  const lines = patch.split('\n');
  const kept: string[] = [];
  let used = 0;
  for (const line of lines) {
    const cost = byteLength(line) + 1;
    if (used + cost > budget) break;
    kept.push(line);
    used += cost;
  }
  return kept.join('\n');
}

/**
 * Read one pull request's diff, bounded.
 *
 * `assertHeadroom` runs *before* the fetch: pausing is only useful if it happens before the
 * budget is spent. It throws a `RetryableError` the worker turns into a scheduled retry, which is
 * how insight generation gets out of ingestion's way rather than competing with it.
 */
export async function readBoundedDiff(
  target: DiffTarget,
  deps: DiffReaderDeps,
): Promise<BoundedDiff> {
  deps.rateLimit.assertHeadroom(`insight diff read of ${target.owner}/${target.repo}`);

  const files = await deps.rest.listPullRequestFiles(target.owner, target.repo, target.number);

  let truncated = false;
  const sections: string[] = [];
  let included = 0;
  let totalBytes = 0;

  for (const file of files) {
    if (isExcludedPath(file.filename, deps.churnExclusionPatterns)) {
      truncated = true;
      continue;
    }
    // GitHub omits `patch` for binary files and for diffs it considers too large. Neither is a
    // failure: the file is left out and the insight is marked partial.
    if (!file.patch) {
      truncated = true;
      continue;
    }
    if (included >= MAX_DIFF_FILES) {
      truncated = true;
      break;
    }

    const clipped = clipToBytes(file.patch, MAX_DIFF_BYTES_PER_FILE);
    if (clipped.length < file.patch.length) truncated = true;

    const section = `--- ${file.filename} (${file.status})\n${clipped}`;
    const cost = byteLength(section) + 1;
    if (totalBytes + cost > MAX_DIFF_BYTES_TOTAL) {
      truncated = true;
      break;
    }

    sections.push(section);
    totalBytes += cost;
    included++;
  }

  return { content: sections.join('\n'), files: included, truncated };
}
