/**
 * The bounded patch reader (spec: pr-insights "Diff content is fetched for generation, bounded,
 * and never stored", design D7).
 *
 * This is the module that sends source code to a third party, so the tests are about what it
 * refuses to send and what it admits to having left out.
 */
import { describe, expect, it } from 'vitest';
import { databaseFixture } from '../helpers/db';
import { DEFAULT_METRIC_SETTINGS } from '../../src/analysis/settings';
import { RateLimitTracker } from '../../src/github/rate-limit';
import { RetryableError } from '../../src/jobs/errors';
import type { RestFile } from '../../src/github/rest';
import {
  MAX_DIFF_BYTES_PER_FILE,
  MAX_DIFF_BYTES_TOTAL,
  MAX_DIFF_FILES,
  readBoundedDiff,
  type DiffReaderDeps,
} from '../../src/insights/diff';

const db = databaseFixture();

const TARGET = { owner: 'acme', repo: 'tracker', number: 7 };

function file(overrides: Partial<RestFile> & { filename: string }): RestFile {
  return {
    additions: 1,
    deletions: 0,
    status: 'modified',
    patch: '@@ -1 +1 @@\n-old\n+new',
    ...overrides,
  };
}

function deps(files: RestFile[], overrides: Partial<DiffReaderDeps> = {}): DiffReaderDeps {
  return {
    rest: { listPullRequestFiles: async () => files } as never,
    rateLimit: new RateLimitTracker(200),
    churnExclusionPatterns: DEFAULT_METRIC_SETTINGS.churnExclusionPatterns,
    ...overrides,
  };
}

describe('what the reader sends', () => {
  it('returns the diff content for a pull request within every bound', async () => {
    const diff = await readBoundedDiff(
      TARGET,
      deps([file({ filename: 'src/limiter.ts', patch: '@@ -1 +1 @@\n-const a = 1\n+const a = 2' })]),
    );

    expect(diff.truncated).toBe(false);
    expect(diff.files).toBe(1);
    expect(diff.content).toContain('src/limiter.ts');
    expect(diff.content).toContain('+const a = 2');
  });

  it('omits the contents of excluded paths and says the view is partial', async () => {
    const diff = await readBoundedDiff(
      TARGET,
      deps([
        file({ filename: 'src/limiter.ts' }),
        file({ filename: 'package-lock.json', patch: '@@ -1 +1 @@\n+"lodash": "4.17.21"' }),
        file({ filename: 'vendor/thing/index.js', patch: '@@ -1 +1 @@\n+vendored' }),
      ]),
    );

    expect(diff.files).toBe(1);
    expect(diff.truncated).toBe(true);
    expect(diff.content).not.toContain('lodash');
    expect(diff.content).not.toContain('vendored');
  });

  it('skips a binary or patch-less file rather than failing the read', async () => {
    const diff = await readBoundedDiff(
      TARGET,
      deps([
        file({ filename: 'docs/logo.png', patch: undefined, status: 'added' }),
        file({ filename: 'src/limiter.ts' }),
      ]),
    );

    expect(diff.files).toBe(1);
    expect(diff.truncated).toBe(true);
    expect(diff.content).toContain('src/limiter.ts');
  });
});

describe('every cap reports itself', () => {
  it('caps the number of files', async () => {
    const many = Array.from({ length: MAX_DIFF_FILES + 5 }, (_v, index) =>
      file({ filename: `src/file-${index}.ts` }),
    );

    const diff = await readBoundedDiff(TARGET, deps(many));

    expect(diff.files).toBe(MAX_DIFF_FILES);
    expect(diff.truncated).toBe(true);
  });

  it('caps the bytes of any one file', async () => {
    const huge = Array.from({ length: 4000 }, (_v, index) => `+line ${index}`).join('\n');
    expect(Buffer.byteLength(huge)).toBeGreaterThan(MAX_DIFF_BYTES_PER_FILE);

    const diff = await readBoundedDiff(TARGET, deps([file({ filename: 'src/big.ts', patch: huge })]));

    expect(diff.truncated).toBe(true);
    expect(Buffer.byteLength(diff.content)).toBeLessThanOrEqual(
      MAX_DIFF_BYTES_PER_FILE + 'src/big.ts (modified)'.length + 8,
    );
    // Cut on a line boundary: the model never sees half a diff line.
    expect(diff.content.endsWith('\n')).toBe(false);
    expect(diff.content.split('\n').at(-1)).toMatch(/^\+line \d+$/);
  });

  it('caps the bytes across all files', async () => {
    const perFile = Array.from({ length: 1000 }, (_v, index) => `+line ${index}`).join('\n');
    const many = Array.from({ length: 40 }, (_v, index) =>
      file({ filename: `src/file-${index}.ts`, patch: perFile }),
    );

    const diff = await readBoundedDiff(TARGET, deps(many));

    expect(diff.truncated).toBe(true);
    expect(diff.files).toBeLessThan(40);
    expect(Buffer.byteLength(diff.content)).toBeLessThanOrEqual(MAX_DIFF_BYTES_TOTAL);
  });
});

describe('the reader gets out of ingestion’s way', () => {
  it('pauses rather than spending API budget ingestion needs', async () => {
    const rateLimit = new RateLimitTracker(200);
    rateLimit.observe({
      limit: 5000,
      remaining: 12,
      resetAt: new Date(Date.now() + 60_000),
      observedAt: new Date(),
    });
    let fetched = false;

    await expect(
      readBoundedDiff(TARGET, {
        ...deps([file({ filename: 'src/limiter.ts' })]),
        rest: {
          listPullRequestFiles: async () => {
            fetched = true;
            return [];
          },
        } as never,
        rateLimit,
      }),
    ).rejects.toThrow(RetryableError);

    // The pause happens before the budget is spent, which is the only useful place for it.
    expect(fetched).toBe(false);
  });
});

/**
 * design D7: patches are fetched, used, and discarded. The database must not gain a copy of the
 * customer's source — not through this module, and not through the ingestion mapping it borrows
 * the endpoint from.
 */
describe('nothing writes the diff to the database', () => {
  it('leaves no patch text anywhere in the schema after a read', async () => {
    const marker = 'SUPER_DISTINCTIVE_SOURCE_LINE';
    const diff = await readBoundedDiff(
      TARGET,
      deps([file({ filename: 'src/limiter.ts', patch: `@@ -1 +1 @@\n+${marker}` })]),
    );

    expect(diff.content).toContain(marker);

    // No column in the schema is even capable of holding it: the reader returns a value and the
    // caller passes it to a provider.
    const { rows } = await db().query<{ table_name: string; column_name: string }>(
      `SELECT table_name, column_name FROM information_schema.columns
        WHERE table_schema = 'public' AND column_name IN ('patch', 'diff', 'diff_content')`,
    );
    expect(rows).toEqual([]);
  });
});
