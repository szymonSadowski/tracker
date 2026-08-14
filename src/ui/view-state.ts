/**
 * A chart surface's query state, and every link that carries it.
 *
 * The state a viewer has chosen — period, granularity, churn unit, which authors are drawn, which
 * team — lives in the URL, so every control has to reproduce the whole of it and change one field.
 * That was written out per control and per page, and the copies disagreed: switching granularity
 * dropped the churn unit and the author selection, and the period chips dropped both. Fixing one
 * page left the other broken, because there was nothing the two shared.
 *
 * So a control does not assemble a query string. It asks for one field changed and gets a URL that
 * carries the rest:
 *
 * ```ts
 * view.href({ granularity: 'week' })   // period, churn, authors and team all preserved
 * ```
 *
 * Only a field explicitly named changes, and only fields the viewer actually chose are emitted —
 * a default stays absent, so a shared link is as short as what it says.
 */
import {
  ALL_TIME,
  GRANULARITY_OPTIONS,
  PERIOD_OPTIONS,
  samePeriod,
  type Granularity,
  type PeriodSelection,
} from './format';

export const DEFAULT_PERIOD_DAYS = 30;

export const DEFAULT_PERIOD: PeriodSelection = { kind: 'days', days: DEFAULT_PERIOD_DAYS };

/** The churn chart's unit. Shares by default: "what kind of work is this" is the usual question. */
export type ChurnUnit = 'shares' | 'lines';

export interface ChartViewState {
  period: PeriodSelection;
  /**
   * The granularity the viewer chose, or `undefined` for the one derived from the period.
   *
   * The distinction is why this is not simply a `Granularity`: an unchosen granularity re-derives
   * when the period changes — seven days at month granularity is one bucket — while a chosen one
   * is carried across every other control. Storing only the resolved value cannot express the
   * difference, and comparing the resolved value against the default gets it wrong both ways.
   */
  granularity: Granularity | undefined;
  churn: ChurnUnit;
  /**
   * The contributors the per-author charts draw, or `undefined` for the surface's own default.
   *
   * The distinction is load-bearing and is why this is not simply an array: absent means "you have
   * not chosen", which opens on the first few authors in name order, while an empty array means
   * "you deselected the last one" and must stay empty. Collapsing the two would redraw the line
   * the viewer just removed.
   */
  authors: readonly string[] | undefined;
  team: string | undefined;
}

/** What a control may change. Anything omitted is carried through unchanged. */
export type ChartViewChange = Partial<{
  period: PeriodSelection;
  granularity: Granularity | undefined;
  churn: ChurnUnit;
  authors: readonly string[] | undefined;
  team: string | undefined;
}>;

export interface ChartViewQuery {
  period?: string;
  granularity?: string;
  churn?: string;
  authors?: string;
  team?: string;
}

/**
 * The period a URL names. `all` is a value like any other; anything unrecognized falls back to the
 * 30-day default rather than erroring, so a hand-edited link degrades to a valid view.
 *
 * This stays pure and synchronous: an all-time selection is a *choice*, and turning it into a range
 * is a read of the database that only a server component can do (design D1).
 */
export function parsePeriodSelection(value: string | undefined): PeriodSelection {
  if (value === 'all') return ALL_TIME;
  const parsed = Number.parseInt(value ?? '', 10);
  return PERIOD_OPTIONS.includes(parsed as (typeof PERIOD_OPTIONS)[number])
    ? { kind: 'days', days: parsed }
    : DEFAULT_PERIOD;
}

/** The parameter a selection is written back as. */
export function periodParam(selection: PeriodSelection): string {
  return selection.kind === 'all' ? 'all' : String(selection.days);
}

/**
 * The chart granularity, defaulting to whatever gives a readable number of buckets for the
 * selected period. Changing it re-buckets the same period; it never changes the period itself
 * (spec: "A viewer changes granularity").
 *
 * Derived from the selection rather than from the resolved day count, so it stays pure — all time
 * has no day count until the server has read one, and a chart that opened on days across several
 * years would not be a chart (design D3).
 */
export function parseGranularity(
  value: string | undefined,
  selection: PeriodSelection,
): Granularity {
  if (GRANULARITY_OPTIONS.includes(value as Granularity)) return value as Granularity;
  if (selection.kind === 'all') return 'month';
  if (selection.days <= 14) return 'day';
  if (selection.days <= 120) return 'week';
  return 'month';
}

/**
 * One surface's view state, and the links that preserve it.
 *
 * `basePath` is the surface the links point at, so a control on the personal view cannot
 * accidentally link to the team view.
 */
export class ChartView {
  readonly period: PeriodSelection;
  readonly churn: ChurnUnit;
  readonly authors: readonly string[] | undefined;
  readonly team: string | undefined;
  /** What the viewer chose, if anything. `granularity` is the resolved value to render with. */
  readonly chosenGranularity: Granularity | undefined;

  constructor(
    readonly basePath: string,
    state: ChartViewState,
  ) {
    this.period = state.period;
    this.chosenGranularity = state.granularity;
    this.churn = state.churn;
    this.authors = state.authors;
    this.team = state.team;
  }

  /** The granularity to bucket by: the viewer's choice, or the default for the period. */
  get granularity(): Granularity {
    return this.chosenGranularity ?? parseGranularity(undefined, this.period);
  }

  /** True when the churn chart is showing absolute line counts rather than shares. */
  get churnAbsolute(): boolean {
    return this.churn === 'lines';
  }

  /** The same state with `changes` applied. */
  with(changes: ChartViewChange): ChartView {
    return new ChartView(this.basePath, {
      period: changes.period ?? this.period,
      granularity: 'granularity' in changes ? changes.granularity : this.chosenGranularity,
      churn: changes.churn ?? this.churn,
      authors: 'authors' in changes ? changes.authors : this.authors,
      team: 'team' in changes ? changes.team : this.team,
    });
  }

  /**
   * Restrict the author selection to ids that still exist, and to the surface's cap.
   *
   * Ids that no longer appear in the period are dropped rather than held in the URL, so a link
   * shared across a period change degrades to a valid view instead of an empty one.
   */
  withKnownAuthors(known: Iterable<string>, limit: number): ChartView {
    if (this.authors === undefined) return this;
    const set = new Set(known);
    return this.with({ authors: this.authors.filter((id) => set.has(id)).slice(0, limit) });
  }

  /** Toggle one contributor in the author selection, starting from `fallback` if none was chosen. */
  toggleAuthor(contributorId: string, fallback: readonly string[]): ChartView {
    const current = this.authors ?? fallback;
    return this.with({
      authors: current.includes(contributorId)
        ? current.filter((id) => id !== contributorId)
        : [...current, contributorId],
    });
  }

  /**
   * This surface, with `changes` applied and everything else carried. A field left at its default
   * and never chosen is omitted, so the common case is a short link.
   */
  href(changes: ChartViewChange = {}): string {
    const next = this.with(changes);
    const params = new URLSearchParams();
    if (!samePeriod(next.period, DEFAULT_PERIOD)) params.set('period', periodParam(next.period));
    if (next.team !== undefined) params.set('team', next.team);
    // Only a chosen granularity is carried. An unchosen one re-derives for the new period, which
    // is what keeps a seven-day view from opening at month granularity as a single bucket.
    if (next.chosenGranularity !== undefined) {
      params.set('granularity', next.chosenGranularity);
    }
    if (next.churn !== 'shares') params.set('churn', next.churn);
    // An empty selection still has to be expressible, or deselecting the last author would fall
    // back to the default and redraw the line the viewer just removed.
    if (next.authors !== undefined) params.set('authors', next.authors.join(','));

    const query = params.toString();
    return query === '' ? next.basePath : `${next.basePath}?${query}`;
  }

  /**
   * A link to another surface carrying this one's period and team — the drill-through into the
   * pull request list, which shares those two and has its own filters besides.
   */
  drillThrough(path: string, extra: Record<string, string | undefined> = {}): string {
    // The selection, not a day count: a bucket drill-through out of an all-time chart that
    // stringified a number would silently land the list on 30 days (design D1).
    const params = new URLSearchParams({ period: periodParam(this.period) });
    if (this.team !== undefined) params.set('team', this.team);
    for (const [key, value] of Object.entries(extra)) {
      if (value !== undefined) params.set(key, value);
    }
    return `${path}?${params.toString()}`;
  }
}

/** Read a surface's view state out of its search params. */
export function chartView(
  basePath: string,
  query: ChartViewQuery,
  defaults: { team?: string } = {},
): ChartView {
  return new ChartView(basePath, {
    period: parsePeriodSelection(query.period),
    granularity: GRANULARITY_OPTIONS.includes(query.granularity as Granularity)
      ? (query.granularity as Granularity)
      : undefined,
    churn: query.churn === 'lines' ? 'lines' : 'shares',
    authors:
      query.authors === undefined
        ? undefined
        : query.authors
            .split(',')
            .map((id) => id.trim())
            .filter((id) => id !== ''),
    team: query.team ?? defaults.team,
  });
}
