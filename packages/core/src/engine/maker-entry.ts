// packages/core/src/engine/maker-entry.ts
// Contract between the proper-bet strategy and the prediction executor for maker entries:
// a post-only bid that starts at the side's best bid, steps up one tick at a time while it
// rests unfilled, follows a rising bid, and never prices above min(ask − tick, qSide − floor).
//
// The strategy writes `provenance.makerEntry` on an `enter` action; the executor parses it
// with `parseMakerEntry` and works the parent by these terms. Prices are on the held side.
import { z } from "zod";

export const PROPER_BET_STRATEGY_ID = "proper-bet";

export const MakerEntrySchema = z.object({
  /** Gap floor as a probability (0.05 = 5pp): the price never exceeds qSide − floor. */
  floor: z.number().positive().max(0.5),
  /** Shares per unit of 2·gap: target shares = floor(scale × 2 × (qSide − price)). */
  scale: z.number().positive(),
  /** Target shares at the admission price; the executor may only reduce it. */
  targetShares: z.number().positive(),
  /** Step the resting price up by stepTicks after this long without a fill. */
  stepEveryMs: z.number().int().positive(),
  stepTicks: z.number().int().positive().max(10),
  /** Minimum rest before a reprice (step or follow). */
  repriceMinRestMs: z.number().int().nonnegative(),
  /** Epoch ms. The parent ends here and the venue order carries it as its expiry. */
  deadlineAt: z.number().int().positive(),
  /** Maker fee rate (0.0175 × series fee multiplier on maker-fee series, else 0). */
  makerFeeRate: z.number().min(0).max(0.1),
  /** Supervise this parent at most this often unless its order changed. */
  superviseEveryMs: z.number().int().positive().default(20_000),
}).strict();
export type MakerEntry = z.output<typeof MakerEntrySchema>;

/** Parse `provenance.makerEntry`; undefined when absent or invalid. */
export function parseMakerEntry(provenance: Record<string, unknown> | undefined): MakerEntry | undefined {
  const raw = provenance?.makerEntry;
  if (raw === undefined) return undefined;
  const parsed = MakerEntrySchema.safeParse(raw);
  return parsed.success ? parsed.data : undefined;
}

/** Kalshi maker fee per contract at price p (before the venue's per-order rounding). */
export function makerFeePerContract(rate: number, price: number): number {
  return rate * price * (1 - price);
}

/** Brier proper-bet shares at a price, floored to the lot step (1 = whole contracts). */
export function properBetShares(scale: number, qSide: number, price: number, lotStep = 1): number {
  const raw = scale * 2 * (qSide - price);
  if (!(raw > 0)) return 0;
  const steps = Math.floor(raw / lotStep + 1e-9);
  return Number((steps * lotStep).toFixed(6));
}

/**
 * Highest price a maker entry may rest at: qSide − floor, and one tick under the ask when an
 * external ask exists, snapped down to the tick grid.
 */
export function makerEntryCap(qSide: number, floor: number, tick: number, externalAsk?: number): number {
  const byQ = qSide - floor;
  const byAsk = externalAsk !== undefined && Number.isFinite(externalAsk) ? externalAsk - tick : Number.POSITIVE_INFINITY;
  const cap = Math.min(byQ, byAsk);
  return Math.floor(cap / tick + 1e-9) * tick;
}
