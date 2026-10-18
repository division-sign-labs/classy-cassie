// strategies/underdog-ladder/src/entry.ts
// Entry predicates as pure functions, so the research replay can run the shipped rule over
// minute price paths. A watch row is one game Q favours; `dipEntryDue` says whether the
// current held-side ask is a buy under the resolved entry rules.

import type { EntryRules } from "./schema.js";

export interface WatchRow {
  marketRef: string;
  side: "YES" | "NO";
  /** Q's probability for `side`. */
  qSide: number;
  qYes: number;
  /** When the Q view was last confirmed against Quotient (ms). */
  qRefreshedAt: number;
  /** Committed timestamp of the forecast behind qSide (ISO), for provenance. */
  qForecastTs?: string;
  league?: string;
  gameKey?: string;
  kickoffAt?: number;
  endsAt?: number;
  /** Dip target on the held side's ask; undefined in immediate mode. */
  targetPx?: number;
  outcomes?: [string, string];
  source: "forecast" | "signal";
  signalId?: string;
  zigzag?: boolean;
  /** Consecutive ticks the entry condition has held. */
  dueTicks?: number;
  volume24h?: number;
  /** Taker fee rate (on P·(1−P)) the edge is computed net of; 0 when the venue charges none. */
  feeRate?: number;
}

/** Taker fee per contract at price `px`: rate × px × (1 − px). */
export function takerFee(px: number, feeRate: number): number {
  return feeRate > 0 ? feeRate * px * (1 - px) : 0;
}

/** Q's edge over the held-side ask net of the taker fee, in probability units. */
export function netEdge(qSide: number, ask: number, feeRate = 0): number {
  return qSide - ask - takerFee(ask, feeRate);
}

/**
 * The ask at which the net edge equals `edge`: solves qSide − px − rate·px·(1−px) = edge.
 * With no fee it is qSide − edge; with a fee it is the smaller root of the quadratic.
 */
export function priceForNetEdge(qSide: number, edge: number, feeRate = 0): number {
  if (!(feeRate > 0)) return qSide - edge;
  const a = feeRate, b = -(1 + feeRate), c = qSide - edge;
  const disc = b * b - 4 * a * c;
  if (disc < 0) return qSide - edge;
  return (-b - Math.sqrt(disc)) / (2 * a);
}

export function round4(n: number): number {
  return Math.round(n * 1e4) / 1e4;
}

/**
 * The held-side ask at which a dip entry triggers (net of `feeRate`), or undefined when the rules
 * cannot admit this side. `rules.takerFeeRate` overrides `feeRate` when set.
 */
export function entryTarget(qSide: number, rules: EntryRules, edgeDiscountPp = 0, feeRate = 0): number | undefined {
  if (!(qSide > 0.5)) return undefined;
  const rate = rules.takerFeeRate ?? feeRate;
  const edge = (rules.mode === "dip" ? rules.dipEdgePp : rules.minEdgePp) - edgeDiscountPp;
  const target = Math.min(priceForNetEdge(qSide, edge / 100, rate), rules.underdogMaxPrice - 0.01);
  if (!(target >= rules.underdogMinPrice)) return undefined;
  return round4(target);
}

/** Pure entry predicate on the held side's ask; the edge is net of the taker fee. */
export function dipEntryDue(row: Pick<WatchRow, "qSide" | "targetPx" | "zigzag" | "feeRate">, ask: number, rules: EntryRules, edgeDiscountPp = 0, feeRate = 0): boolean {
  if (!(ask > 0 && ask < 1) || !(row.qSide > 0.5)) return false;
  if (ask >= rules.underdogMaxPrice || ask < rules.underdogMinPrice) return false;
  const discount = row.zigzag ? edgeDiscountPp : 0;
  const rate = rules.takerFeeRate ?? row.feeRate ?? feeRate;
  if (rules.mode === "dip") {
    const target = row.targetPx ?? entryTarget(row.qSide, rules, discount, rate);
    return target !== undefined && ask <= target + 1e-9;
  }
  return netEdge(row.qSide, ask, rate) * 100 + 1e-9 >= rules.minEdgePp - discount;
}

/** Entry window: before kickoff (less the lead) unless in-play entries are allowed; never after the game is over. */
export function entryWindowOpen(row: Pick<WatchRow, "kickoffAt" | "endsAt">, now: number, rules: EntryRules): "open" | "too-close-to-start" | "in-play" | "ended" | "beyond-window" {
  if (row.endsAt !== undefined && now >= row.endsAt) return "ended";
  if (row.kickoffAt === undefined) return rules.allowInPlay ? "open" : "in-play";
  if (row.kickoffAt - now > rules.resolveWithinDays * 86_400_000) return "beyond-window";
  if (now >= row.kickoffAt) {
    if (!rules.allowInPlay) return "in-play";
    return now - row.kickoffAt > 12 * 3_600_000 ? "ended" : "open";
  }
  if (row.kickoffAt - now < rules.minMinutesBeforeStart * 60_000) return rules.allowInPlay ? "open" : "too-close-to-start";
  return "open";
}

/**
 * Quarter-Kelly stake in USD for a binary token bought at `price` with win probability
 * `p`: b = (1−price)/price, f* = p − (1−p)/b, stake = (f* ÷ 4) × bankroll.
 */
export function quarterKellyNotional(p: number, price: number, bankroll: number): number {
  if (!(price > 0 && price < 1) || !(bankroll > 0)) return 0;
  const b = (1 - price) / price;
  const full = p - (1 - p) / b;
  return Math.max(0, (full / 4) * bankroll);
}
