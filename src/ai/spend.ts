/**
 * The spend gate both AI features run through (design D11, R6).
 *
 * It answers two questions and nothing else: *how many of these items can the remaining bound
 * afford*, and *what did the work that actually landed cost*. Keeping them apart is the whole
 * point — the estimate seeds the gate, reported usage settles the ledger. A bound compared against
 * a count of requests-ever-sent multiplied by a guess is not a spend bound; it is a request quota
 * wearing a currency symbol, and it pauses workspaces that have spent nothing.
 *
 * Deliberately free of the database and of `server-only`: it is arithmetic over numbers a caller
 * has already loaded, which is what makes every rule here testable without a provider or a table.
 */
import { aiDefaults, type AiConfig } from '../config/env';
import type { AiUsage } from './provider';

export interface SpendGateInput {
  /** Items awaiting work. */
  eligible: number;
  /** What one item is expected to cost. An estimate, and only ever used as one. */
  estimateCentsPerItem: number;
  consumedCents: number;
  /** `null` is unbounded. Zero is not: zero means no spend is permitted at all. */
  boundCents: number | null;
}

export interface SpendGate {
  /**
   * How many of the eligible items the remaining bound covers, in order. Refusing to start is the
   * safe direction to be wrong in *per item*; it was never the safe direction per chunk, and as an
   * all-or-nothing check it wedged a workspace that had budget left (design D8 as amended).
   */
  affordable: number;
  /** Set only when nothing at all is affordable. A partial pass is not a pause. */
  pausedReason: string | null;
}

export function affordablePrefix(input: SpendGateInput): SpendGate {
  if (input.boundCents === null) return { affordable: input.eligible, pausedReason: null };

  const headroom = input.boundCents - input.consumedCents;
  const perItem = Math.max(input.estimateCentsPerItem, 0);
  // A free estimate cannot exhaust a bound, so everything is affordable while any headroom exists.
  const covered = perItem === 0 ? input.eligible : Math.floor(headroom / perItem);
  const affordable = Math.max(0, Math.min(input.eligible, covered));

  if (affordable > 0) return { affordable, pausedReason: null };
  return {
    affordable: 0,
    pausedReason:
      `Paused: the ${input.boundCents}c spend bound leaves no room for further work ` +
      `(${input.consumedCents}c used, about ${perItem}c per item)`,
  };
}

/**
 * Whether a ledger's period has elapsed. `spend_period_start` was written and read but never
 * compared to now, which made every bound a lifetime bound with no reset path (design D11).
 */
export function periodElapsed(
  periodStart: Date,
  now: Date = new Date(),
  config: AiConfig = aiDefaults(),
): boolean {
  const days = Math.max(1, config.spendPeriodDays);
  return now.getTime() - periodStart.getTime() >= days * 24 * 3600_000;
}

/**
 * What a delivered result cost, from what the provider reported.
 *
 * `null` when the provider reported no usage, or when this deployment has not been told the
 * price — the caller then falls back to its estimate. An unpriced ledger says so rather than
 * inventing a number.
 */
export function usageCents(
  usage: AiUsage | undefined,
  config: AiConfig = aiDefaults(),
): number | null {
  if (!usage) return null;
  const { inputCentsPerMillionTokens: input, outputCentsPerMillionTokens: output } = config;
  if (input === 0 && output === 0) return null;
  return (usage.inputTokens * input + usage.outputTokens * output) / 1_000_000;
}

/**
 * Accumulates fractional cents and commits whole ones.
 *
 * A single request can cost a fraction of a cent, and the ledger column is whole cents: charging
 * each result independently would round every one of them to zero and record a workspace as having
 * spent nothing. The carry is what makes "charge on delivery" survive an integer ledger. What is
 * lost to a crash is strictly under one cent.
 */
export class SpendMeter {
  private carried = 0;

  constructor(private readonly commit: (cents: number) => Promise<void>) {}

  /** Charge one delivered result. */
  async charge(cents: number): Promise<void> {
    if (!Number.isFinite(cents) || cents <= 0) return;
    this.carried += cents;
    const whole = Math.floor(this.carried);
    if (whole >= 1) {
      this.carried -= whole;
      await this.commit(whole);
    }
  }

  /** Settle the remainder at the end of a pass. */
  async flush(): Promise<void> {
    const rounded = Math.round(this.carried);
    this.carried = 0;
    if (rounded >= 1) await this.commit(rounded);
  }
}
