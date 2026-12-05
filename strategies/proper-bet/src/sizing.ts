// strategies/proper-bet/src/sizing.ts
// Brier proper-bet sizing: k = scalePerEquity × equity, target shares = k × 2 × (qSide − price)
// floored to the lot step (1 contract, or 0.01 where Kalshi fractional trading is on), then
// capped by USD headrooms (maxBetPct, event cap, topic cap, cash) measured on shares × price.

import { KALSHI_TAKER_FEE_RATE, makerFeePerContract, properBetShares, type SeriesFee } from "@quotient-forecasting/cassie-core";

/** Kalshi's maker fee coefficient on P·(1−P) for series that charge makers. */
export const KALSHI_MAKER_FEE_RATE = 0.0175;
export const MAKER_FEE_TYPE = "quadratic_with_maker_fees";

export function lotStepFor(fractionalTrading: boolean | undefined): number {
  return fractionalTrading ? 0.01 : 1;
}

/** k at the current bankroll: 0.12 × $500 = 60. */
export function scaleFor(scalePerEquity: number, equity: number): number {
  return scalePerEquity * equity;
}

export function targetShares(scale: number, qSide: number, price: number, lotStep: number): number {
  return properBetShares(scale, qSide, price, lotStep);
}

/** Largest whole number of lots whose shares × price fits inside `usd`. */
export function sharesWithinUsd(usd: number, price: number, lotStep: number): number {
  if (!(usd > 0) || !(price > 0)) return 0;
  const steps = Math.floor(usd / price / lotStep + 1e-9);
  return Number((steps * lotStep).toFixed(6));
}

/**
 * Maker fee rate for a series: 0.0175 × multiplier when the series charges makers, else 0.
 * Any maker-fee variant (e.g. quadratic_with_combo_maker_fees) reserves the full rate.
 */
export function makerFeeRateFor(fee: SeriesFee): number {
  return fee.feeType.includes("maker") ? KALSHI_MAKER_FEE_RATE * fee.feeMultiplier : 0;
}

/** Taker fee rate for a series: 0.07 × multiplier, whatever its maker-fee type. */
export function takerFeeRateFor(fee: SeriesFee): number {
  return KALSHI_TAKER_FEE_RATE * fee.feeMultiplier;
}

/** USD to reserve for `shares` at `price` plus the fee at `makerFeeRate`, rounded up to the cent. */
export function entryNotional(shares: number, price: number, makerFeeRate: number): number {
  const usd = shares * (price + makerFeePerContract(makerFeeRate, price));
  return Math.ceil(usd * 100 - 1e-6) / 100;
}
