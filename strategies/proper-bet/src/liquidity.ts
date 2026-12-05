// strategies/proper-bet/src/liquidity.ts
// Side choice, the gap at the entry price, and the liquidity gate. Pure, so every rule is
// tested without a venue.
//
//   at the ask (default): side = YES when (q − yesAsk) ≥ (yesBid − q), else NO; the price is
//   the side's best ask: yesAsk for YES, 1 − yesBid for NO.
//   at the bid: side = YES when (q − yesBid) ≥ (yesAsk − q), else NO; the price is the side's
//   best bid: yesBid for YES, 1 − yesAsk for NO.
//   gap = qSide − price, the larger of the two.
//
// Gate (profile = commodities for commodity series, else default): spread ≤ maxSpreadC,
// sidePriceMin ≤ price ≤ sidePriceMax, ask depth within 2c of the side's best ask ≥
// minOppositeDepth2cUsd, 24 h volume ≥ minVolume24h, and the bet ≤ maxParticipationPct of
// that volume.

import type { BookLevel } from "@quotient-forecasting/cassie-core";
import type { LiquidityProfile } from "./schema.js";

export const EPS = 1e-9;

export interface SidePick {
  side: "YES" | "NO";
  /** Q on the chosen side. */
  qSide: number;
  /** The side's entry price (best ask or best bid): the limit price. */
  price: number;
  /** qSide − price. */
  gap: number;
}

export type EntryAt = "ask" | "bid";

/** The side Q thinks is cheap, measured at that side's ask (the price paid) or its bid. */
export function pickSide(qYes: number, yesBid: number, yesAsk: number, at: EntryAt = "ask"): SidePick {
  const yesPrice = at === "ask" ? yesAsk : yesBid;
  const noPrice = round6(1 - (at === "ask" ? yesBid : yesAsk));
  const yesGap = qYes - yesPrice;
  const noGap = 1 - qYes - noPrice;
  if (yesGap >= noGap) return { side: "YES", qSide: qYes, price: yesPrice, gap: yesGap };
  return { side: "NO", qSide: 1 - qYes, price: noPrice, gap: noGap };
}

export function qualifies(gap: number, gapFloorPp: number): boolean {
  return gap + EPS >= gapFloorPp / 100;
}

/** USD value of the ask levels within 2c of the best ask. */
export function askDepthWithin2cUsd(asks: readonly BookLevel[]): number {
  const best = asks[0]?.price;
  if (best === undefined) return 0;
  let usd = 0;
  for (const level of asks) {
    if (level.price > best + 0.02 + EPS) break;
    usd += level.price * level.size;
  }
  return usd;
}

export type GateReason = "spread" | "price-band" | "volume" | "depth" | "participation";

/** Quote-only checks (no book needed): spread, price band, 24 h volume. */
export function quoteGate(p: { yesBid: number; yesAsk: number; price: number; volume24h: number | undefined }, profile: LiquidityProfile): GateReason | undefined {
  if (p.yesAsk - p.yesBid > profile.maxSpreadC / 100 + EPS) return "spread";
  if (p.price + EPS < profile.sidePriceMin || p.price > profile.sidePriceMax + EPS) return "price-band";
  if (!(p.volume24h !== undefined && p.volume24h + EPS >= profile.minVolume24h)) return "volume";
  return undefined;
}

/** Book checks: sellers within 2c of the side's best ask, and the bet's share of 24 h volume. */
export function bookGate(p: { sideAsks: readonly BookLevel[]; shares: number; volume24h: number }, profile: LiquidityProfile): GateReason | undefined {
  if (askDepthWithin2cUsd(p.sideAsks) + EPS < profile.minOppositeDepth2cUsd) return "depth";
  if (p.shares > (p.volume24h * profile.maxParticipationPct) / 100 + EPS) return "participation";
  return undefined;
}

export function round6(x: number): number {
  return Math.round(x * 1e6) / 1e6;
}
