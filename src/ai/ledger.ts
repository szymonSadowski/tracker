/**
 * The spend ledger both AI features keep, and the gate every run passes (design D11, R6).
 *
 * `./spend` is the arithmetic — deliberately free of the database, so every rule in it is testable
 * without a table. This is the half that was missing: the *persistence* of that arithmetic, which
 * had been written out once per feature. `workspace_insight_settings` and
 * `workspace_classification_settings` carry the same five ledger columns, and rolling the period,
 * charging a delivered result, and pausing at the bound were implemented twice against them,
 * differing only in the table name. The admission gate — roll the period, check enabled, take the
 * affordable prefix, record the pause — was written out three times.
 *
 * A feature declares an estimate and never writes `spend_consumed_cents` SQL.
 *
 * The two features differ in exactly one respect, and it is stated once below: insights are bound
 * by a deployment-wide value that no surface can change, classification by the bound on its own
 * row.
 */
import 'server-only';
import type { Queryable } from '../db/driver';
import { aiDefaults } from '../config/env';
import type { AiFeature } from './provider';
import { affordablePrefix, periodElapsed, SpendMeter } from './spend';

/** The ledger columns, as they stand for one workspace and one feature. */
export interface Ledger {
  enabled: boolean;
  /** The bound in force. `null` is unbounded; zero permits no spend at all. */
  boundCents: number | null;
  consumedCents: number;
  periodStart: Date;
  pausedReason: string | null;
}

interface LedgerTable {
  name: string;
  /**
   * The bound that applies, given the one stored on the row. Derived on read and never written
   * back, so changing a deployment value takes effect everywhere at once.
   */
  boundFor: (storedBound: number | null) => number | null;
}

/**
 * The two tables, and the one place their rules differ.
 *
 * Table names are interpolated into SQL below. They come from this map and nowhere else — there is
 * no path from a caller's input to a table name.
 */
const TABLES: Record<AiFeature, LedgerTable> = {
  insights: {
    name: 'workspace_insight_settings',
    // Always the deployment bound: no surface can set a per-workspace one, so a value on the row
    // can only be a leftover from when one could — and a leftover too low to run would pause the
    // workspace forever with no way for an owner to see or raise it.
    boundFor: () => aiDefaults().insightSpendBoundCents,
  },
  classification: {
    name: 'workspace_classification_settings',
    boundFor: (storedBound) => storedBound,
  },
};

interface LedgerRow {
  enabled: boolean;
  spend_bound_cents: number | null;
  spend_consumed_cents: number;
  spend_period_start: Date;
  paused_reason: string | null;
}

export async function loadLedger(
  db: Queryable,
  feature: AiFeature,
  workspaceId: string,
): Promise<Ledger> {
  const table = TABLES[feature];
  const { rows } = await db.query<LedgerRow>(
    `SELECT enabled, spend_bound_cents, spend_consumed_cents, spend_period_start, paused_reason
       FROM ${table.name} WHERE workspace_id = $1`,
    [workspaceId],
  );
  const row = rows[0];
  if (!row) {
    return {
      // Both features are off until a workspace turns them on (design R8).
      enabled: false,
      boundCents: table.boundFor(null),
      consumedCents: 0,
      periodStart: new Date(0),
      pausedReason: null,
    };
  }
  return {
    enabled: row.enabled,
    boundCents: table.boundFor(row.spend_bound_cents),
    consumedCents: row.spend_consumed_cents,
    periodStart: row.spend_period_start,
    pausedReason: row.paused_reason,
  };
}

/**
 * Charge the ledger for work the provider delivered.
 *
 * An increment rather than a write of a computed total, because results land concurrently and from
 * more than one pass: read-modify-write here would lose charges. Consumption is only ever moved by
 * a delivered result — a dispatch that never returns costs nothing, which is correct, because it
 * also produced nothing.
 */
export async function chargeLedger(
  db: Queryable,
  feature: AiFeature,
  workspaceId: string,
  cents: number,
): Promise<void> {
  if (cents <= 0) return;
  const table = TABLES[feature].name;
  await db.query(
    `INSERT INTO ${table} (workspace_id, spend_consumed_cents)
     VALUES ($1, $2)
     ON CONFLICT (workspace_id) DO UPDATE
       SET spend_consumed_cents = ${table}.spend_consumed_cents + $2,
           updated_at = now()`,
    [workspaceId, Math.round(cents)],
  );
}

/** A meter that commits whole cents to this feature's ledger as results land. */
export function ledgerMeter(
  db: Queryable,
  feature: AiFeature,
  workspaceId: string,
): SpendMeter {
  return new SpendMeter((cents) => chargeLedger(db, feature, workspaceId, cents));
}

/** Record why a run declined to start, or clear a stale reason once one does. */
export async function setPausedReason(
  db: Queryable,
  feature: AiFeature,
  workspaceId: string,
  reason: string | null,
): Promise<void> {
  await db.query(
    `UPDATE ${TABLES[feature].name} SET paused_reason = $2, updated_at = now()
      WHERE workspace_id = $1`,
    [workspaceId, reason],
  );
}

/**
 * Start a new spend period when the last one has elapsed (spec: "A spend period elapses").
 *
 * Without this the bound is a lifetime bound: `spend_period_start` was written and read but never
 * compared to now, so a workspace that once reached its bound stayed paused with no way back.
 * Called before the gate, so a new period unpauses a workspace rather than waiting for someone to
 * notice.
 */
export async function rollPeriod(
  db: Queryable,
  feature: AiFeature,
  workspaceId: string,
  now: Date = new Date(),
): Promise<Ledger> {
  const ledger = await loadLedger(db, feature, workspaceId);
  if (!periodElapsed(ledger.periodStart, now)) return ledger;

  await db.query(
    `INSERT INTO ${TABLES[feature].name}
       (workspace_id, spend_consumed_cents, spend_period_start, paused_reason)
     VALUES ($1, 0, $2, NULL)
     ON CONFLICT (workspace_id) DO UPDATE
       SET spend_consumed_cents = 0,
           spend_period_start = EXCLUDED.spend_period_start,
           -- A pause the previous period's bound caused does not survive it. A pause for another
           -- reason is re-established by the next pass that hits it.
           paused_reason = NULL,
           updated_at = now()`,
    [workspaceId, now],
  );
  return { ...ledger, consumedCents: 0, periodStart: now, pausedReason: null };
}

export interface AdmissionRequest<T> {
  /** What one item is expected to cost. An estimate, and only ever used as one. */
  estimateCentsPerItem: number;
  /** What to say when the feature is off. Each feature words this for its own surface. */
  disabledReason: string;
  /**
   * The items awaiting work.
   *
   * A callback rather than an argument, and that is the point: it is only invoked once the feature
   * is known to be on and its period rolled, so "off means off — nothing is fetched, and no
   * provider call is made" holds by construction rather than by every caller remembering to check
   * first.
   */
  candidates: (ledger: Ledger) => Promise<readonly T[]>;
  now?: Date;
}

export interface Admission<T> {
  /**
   * The items this run may work, in order. Empty means it does not start — which is a normal state
   * of the product, not an error in it.
   */
  admitted: readonly T[];
  /** How many were awaiting work before the bound was applied. */
  eligible: number;
  pausedReason: string | null;
  /** The ledger as it stands, after any period roll. */
  ledger: Ledger;
}

/**
 * May this run start, and over which items?
 *
 * The whole gate, in one place: roll the period first so a new one releases a workspace the
 * previous period's bound paused, refuse outright if the feature is off, then take the affordable
 * *prefix* rather than refusing a chunk there is partial headroom for — a workspace with 20 items
 * awaiting work and headroom for 12 should work 12, not zero (design D8 as amended). A refusal is
 * recorded on the row so an owner can see why nothing is happening.
 */
export async function admit<T>(
  db: Queryable,
  feature: AiFeature,
  workspaceId: string,
  request: AdmissionRequest<T>,
): Promise<Admission<T>> {
  const ledger = await rollPeriod(db, feature, workspaceId, request.now);
  if (!ledger.enabled) {
    return { admitted: [], eligible: 0, pausedReason: request.disabledReason, ledger };
  }

  const candidates = await request.candidates(ledger);
  if (candidates.length === 0) {
    return { admitted: [], eligible: 0, pausedReason: null, ledger };
  }

  const gate = affordablePrefix({
    eligible: candidates.length,
    estimateCentsPerItem: request.estimateCentsPerItem,
    consumedCents: ledger.consumedCents,
    boundCents: ledger.boundCents,
  });
  if (gate.affordable === 0) {
    await setPausedReason(db, feature, workspaceId, gate.pausedReason);
    return {
      admitted: [],
      eligible: candidates.length,
      pausedReason: gate.pausedReason,
      ledger,
    };
  }
  return {
    admitted: candidates.slice(0, gate.affordable),
    eligible: candidates.length,
    pausedReason: null,
    ledger,
  };
}
