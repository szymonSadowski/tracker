/**
 * What a surface may compare its numbers against (design.md D7, `docs/dignity-review.md`).
 *
 * A team surface may state an industry norm. A personal one may not: the only comparison offered
 * to an individual is against their own previous period, never against a colleague or a published
 * band. Everything else — drill-through, the churn coverage statement, the shares/lines toggle —
 * is a fact about the data rather than a judgement about the person, and withholding those is a
 * loss, not a protection.
 *
 * That asymmetry reads as an oversight to anyone seeing the two pages side by side, and the
 * instinct is to make them match. It was previously guarded by a test that grepped the personal
 * pages for `benchmark=` — which catches the prop name and nothing else, and says nothing about
 * why. Here the rule is a type: a personal scope has no field to put a norm in, so passing one is
 * a compile error rather than a review catch.
 */
import 'server-only';
import type { BenchmarkAssignment, BenchmarkThreshold } from '../analysis/benchmarks';
import { assignTiers } from '../analysis/benchmarks';

/** A surface about a group. Norms are meaningful here. */
export interface TeamComparison {
  scope: 'team';
  /** Published tiers, keyed by metric. */
  benchmarks: Record<string, BenchmarkAssignment>;
  /** The lower bound of the "needs focus" band, where a chart draws a threshold rule. */
  needsFocusBound(metric: string): number | null;
}

/**
 * A surface about one person. It carries no benchmarks and no thresholds — not "carries empty
 * ones": there is nowhere to put them.
 */
export interface PersonalComparison {
  scope: 'personal';
}

export type Comparison = TeamComparison | PersonalComparison;

export function teamComparison(
  period75: Readonly<Record<string, number | null>>,
  thresholds: readonly BenchmarkThreshold[],
): TeamComparison {
  return {
    scope: 'team',
    benchmarks: assignTiers(period75, thresholds),
    needsFocusBound: (metric) =>
      thresholds.find(
        (threshold) => threshold.metric === metric && threshold.tier === 'needs_focus',
      )?.lowerBound ?? null,
  };
}

export const personalComparison: PersonalComparison = { scope: 'personal' };

/**
 * The tier for one metric, where the surface is allowed to state one.
 *
 * A personal surface gets `undefined` — the same thing a chart receives when no threshold has been
 * seeded, so the chart needs no notion of scope and cannot be given one by accident.
 */
export function tierFor(
  comparison: Comparison,
  metric: string,
): BenchmarkAssignment | undefined {
  return comparison.scope === 'team' ? comparison.benchmarks[metric] : undefined;
}

/** The threshold rule for one metric, where the surface is allowed to draw one. */
export function thresholdFor(comparison: Comparison, metric: string): number | null {
  return comparison.scope === 'team' ? comparison.needsFocusBound(metric) : null;
}
