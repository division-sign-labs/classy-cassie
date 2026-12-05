// packages/core/src/risk/capacity.ts
// Capacity checks (§9). Runs before every order the strategy or
// manual-trade path emits. Pure functions over book/quote snapshots.

import type { OrderBook, OrderSide, Quote } from "../types.js";
import type { RiskConfig } from "../config.js";

export interface CapacityInput {
  side: OrderSide;
  /** Desired size in base units. */
  desiredSize: number;
  /** Reference price used to convert notional caps to size. */
  refPrice: number;
  book: OrderBook;
  quote: Quote;
  risk: RiskConfig;
  /** Per-order floor. May tighten, but never weaken, risk.minViableNotional. */
  minimumNotional?: number;
  /**
   * Whether the minimum-notional floor applies. Entry BUYs keep it (skip
   * rather than dribble). A strategy exit passes false: closing a small
   * position must never be blocked by the entry floor, while slippage and
   * depth checks still apply.
   */
  enforceMinimumNotional?: boolean;
  /**
   * A post-only maker bid rests on its own side of the book: the opposite side's depth
   * neither caps its size nor gates it (an empty ask side is fine). The notional cap and
   * the minimum-notional floor still apply.
   */
  restingMaker?: boolean;
}

export interface CapacityResult {
  ok: boolean;
  /** Final size after capping; 0 when skipped. */
  size: number;
  /** Crossing limit price at the edge of the slippage band. */
  limitPrice: number;
  /** Depth (base units) executable within the slippage band. */
  bandDepth: number;
  capped: boolean;
  skipReasons: string[];
  notes: string[];
  /** The only skip reason is the minimum notional: a non-event, not a failure. */
  belowMinimum?: boolean;
}

/**
 * Compute executable size within the slippage band — `risk.slippagePct`
 * measured from the best executable price (the touch) — cap at
 * min(desired, depthCapPct × bandDepth, maxOrderNotional), and enforce
 * minViableNotional (entries only unless `enforceMinimumNotional` is false). Execution quality is
 * governed by how far the order may walk the book, not by the quoted
 * bid–ask spread: a wide quote costs nothing when the order fills at the
 * touch, so there is no spread-based eligibility gate.
 */
export function checkCapacity(input: CapacityInput): CapacityResult {
  const { side, desiredSize, refPrice, book, quote, risk } = input;
  const minimumNotional = Math.max(risk.minViableNotional, input.minimumNotional ?? 0);
  const skipReasons: string[] = [];
  const notes: string[] = [];

  const levels = side === "BUY" ? book.asks : book.bids;
  const touch = levels[0]?.price;
  const anchor = touch ?? quote.mid;
  const band = anchor * (risk.slippagePct / 100);
  const limitPrice = side === "BUY" ? anchor + band : anchor - band;

  // Executable depth within the band.
  let bandDepth = 0;
  for (const lvl of levels) {
    const inBand = side === "BUY" ? lvl.price <= limitPrice : lvl.price >= limitPrice;
    if (!inBand) break;
    bandDepth += lvl.size;
  }
  if (bandDepth <= 0 && !input.restingMaker) {
    skipReasons.push(`no depth within ${risk.slippagePct}% of best ${side === "BUY" ? "ask" : "bid"}`);
  }

  const depthCap = input.restingMaker ? Number.POSITIVE_INFINITY : bandDepth * (risk.depthCapPct / 100);
  const notionalCap = risk.maxOrderNotional / refPrice;
  let size = Math.min(desiredSize, depthCap, notionalCap);
  const capped = size < desiredSize;
  if (capped && size === depthCap) {
    notes.push(`size capped by depth: ${risk.depthCapPct}% of ${bandDepth.toFixed(2)} in-band = ${depthCap.toFixed(2)}`);
  } else if (capped && size === notionalCap) {
    notes.push(`size capped by maxOrderNotional $${risk.maxOrderNotional}`);
  }

  const enforceMinimumNotional = input.enforceMinimumNotional ?? true;
  if (size * refPrice < minimumNotional) {
    if (enforceMinimumNotional) {
      skipReasons.push(
        `capped notional $${(size * refPrice).toFixed(2)} < minimum notional $${minimumNotional} — skip rather than dribble`,
      );
    } else {
      notes.push(
        `notional $${(size * refPrice).toFixed(2)} is below the $${minimumNotional} entry floor; floor not enforced for this exit`,
      );
    }
  }

  if (skipReasons.length > 0) {
    const belowMinimum = (bandDepth > 0 || input.restingMaker === true) && skipReasons.length === 1;
    return { ok: false, size: 0, limitPrice, bandDepth, capped, skipReasons, notes, ...(belowMinimum ? { belowMinimum } : {}) };
  }
  return { ok: true, size, limitPrice, bandDepth, capped, skipReasons, notes };
}
