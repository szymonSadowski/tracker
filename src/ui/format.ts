/** Presentation helpers. Absent values render as "unavailable", never as zero (design.md D6). */

export const UNAVAILABLE = 'Not available';

export function formatDuration(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined) return UNAVAILABLE;
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = minutes / 60;
  if (hours < 48) {
    const wholeHours = Math.floor(hours);
    const remainder = Math.round((hours - wholeHours) * 60);
    return remainder > 0 ? `${wholeHours}h ${remainder}m` : `${wholeHours}h`;
  }
  const days = hours / 24;
  return days < 10 ? `${days.toFixed(1)}d` : `${Math.round(days)}d`;
}

export function formatCount(value: number | null | undefined): string {
  return value === null || value === undefined ? UNAVAILABLE : value.toLocaleString('en-GB');
}

export function formatNumber(value: number | null | undefined, digits = 1): string {
  return value === null || value === undefined ? UNAVAILABLE : value.toFixed(digits);
}

export function formatDate(value: Date | null | undefined): string {
  if (!value) return UNAVAILABLE;
  return value.toLocaleString('en-GB', {
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  });
}

/**
 * A coverage boundary as a day.
 *
 * Fixed to UTC, unlike `formatDate`: the boundary is a claim about what data exists, and rendering
 * it in the viewer's zone shifts it a day either way — westward, into claiming a day of coverage
 * that was never fetched. Same date for every viewer, matching the stored value.
 */
export function formatDay(value: Date | null | undefined): string {
  if (!value) return UNAVAILABLE;
  return value.toLocaleDateString('en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  });
}

/**
 * How far back a repository's pull request data reaches.
 *
 * Coverage is a floor — everything created from this point onwards is present, and older rows may
 * exist too — so the wording is "from X onwards" and never "only from X" (design.md R4).
 */
export function coverageLabel(coveredFrom: Date | null, historyComplete: boolean): string {
  if (historyComplete) return 'all history';
  if (!coveredFrom) return 'not recorded yet';
  return `from ${formatDay(coveredFrom)}`;
}

export function relativeTime(value: Date | null | undefined, now: Date = new Date()): string {
  if (!value) return 'never';
  const seconds = Math.round((now.getTime() - value.getTime()) / 1000);
  if (seconds < 60) return 'just now';
  if (seconds < 3600) return `${Math.round(seconds / 60)} minutes ago`;
  if (seconds < 86400) return `${Math.round(seconds / 3600)} hours ago`;
  return `${Math.round(seconds / 86400)} days ago`;
}

/** "covers 12 of 30 pull requests" — an aggregate always reports its own coverage. */
export function coverageNote(covered: number, total: number, noun = 'pull requests'): string {
  if (total === 0) return `no ${noun} in this period`;
  if (covered === total) return `covers all ${total} ${noun}`;
  return `covers ${covered} of ${total} ${noun}`;
}

/** A change against one's own previous period — never against another person. */
export function trend(
  current: number | null,
  previous: number | null,
): { label: string; direction: 'up' | 'down' | 'flat' | 'unknown' } {
  if (current === null || previous === null || previous === 0) {
    return { label: 'no comparison available', direction: 'unknown' };
  }
  const delta = ((current - previous) / previous) * 100;
  if (Math.abs(delta) < 5) return { label: 'about the same as last period', direction: 'flat' };
  return {
    label: `${Math.abs(Math.round(delta))}% ${delta > 0 ? 'higher' : 'lower'} than last period`,
    direction: delta > 0 ? 'up' : 'down',
  };
}

export const PERIOD_OPTIONS = [7, 30, 90] as const;

/**
 * What a viewer chose, rather than how long it is.
 *
 * All time has no length: it resolves at request time to the earliest activity the workspace holds,
 * which is a read of the database and cannot happen where a URL is parsed. A sentinel day count
 * (`0`, `Infinity`) would keep every signature and silently produce garbage everywhere `days` is
 * used arithmetically — the period label, the granularity thresholds, `periodOfDays` — with nothing
 * to make the compiler point at them (design D1).
 */
export type PeriodSelection = { kind: 'days'; days: number } | { kind: 'all' };

export const ALL_TIME: PeriodSelection = { kind: 'all' };

/** Two selections naming the same period. */
export function samePeriod(a: PeriodSelection, b: PeriodSelection): boolean {
  return a.kind === 'all' ? b.kind === 'all' : b.kind === 'days' && a.days === b.days;
}

/**
 * The choices the period control offers, each with its own label — "7 days" and "All time" are not
 * the same sentence with a different number in it, so a chip renders the label rather than
 * assembling one.
 */
export const PERIOD_CHOICES: readonly { selection: PeriodSelection; label: string }[] = [
  ...PERIOD_OPTIONS.map((days) => ({
    selection: { kind: 'days', days } as PeriodSelection,
    label: `${days} days`,
  })),
  { selection: ALL_TIME, label: 'All time' },
];

/**
 * What the surface says the active period is. All time has no length to state, so it states where
 * it resolved to instead — the range moves as coverage extends, and a viewer should be able to see
 * that it did (spec: "the surface states the range that all time resolved to").
 */
export function periodLabel(selection: PeriodSelection, resolved: { start: Date }): string {
  return selection.kind === 'all'
    ? `All time — from ${formatDay(resolved.start)}`
    : `Showing the last ${selection.days} days`;
}

export const GRANULARITY_OPTIONS = ['day', 'week', 'month'] as const;

export type Granularity = (typeof GRANULARITY_OPTIONS)[number];

/*
 * `parsePeriodDays` and `parseGranularity` live in `./view-state` beside the links that carry
 * them: reading a field out of the URL and writing it back are one concern, and separating them
 * is how the two came to disagree.
 */
