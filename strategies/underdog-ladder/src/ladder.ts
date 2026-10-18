// strategies/underdog-ladder/src/ladder.ts
// The exit ladder as a pure state machine. No I/O: the strategy feeds it a price (and the
// held size plus the Q-flip verdict) and it returns the next state with an optional exit,
// so every branch is unit-testable and the per-tick lane stays cheap.
//
// Lifecycle for one held position under the resolved ExitRules:
//   unarmed ──(price ≥ entry·(1+arm))──▶ armed(floor = entry·(1+floor), trail optional)
//   unarmed ──(price ≤ entry·(1−stop.pricePct))──▶ exit "stop"       (optional)
//   any     ──(Q-flip confirmed)──▶ exit "qflip"                      (optional)
//   armed   ──(price ≤ floor)──▶ exit "floor"
//   any     ──(price ≥ entry·(1+tranche.gain))──▶ exit "tp" for that tranche's remaining shares
// Decisions are standing: the same exit is returned every evaluation while its condition
// holds, which is what the adaptive executor's re-emit rule needs. Full exits outrank a due
// tranche on the same tick. A sub-minimum tranche folds forward into the next one.

import type { ExitRules } from "./schema.js";
import type { QFlipState } from "./qflip.js";
import { round4 } from "./entry.js";

export interface TrancheState {
  gainPct: number;
  /** Share of the original position this tranche sells. */
  fraction: number;
  state: "pending" | "submitted" | "done";
  /** Held size when the tranche was first emitted; the fill is inferred from the drop. */
  sizeBefore?: number;
  targetShares?: number;
  submittedAt?: number;
}

export interface LadderState {
  marketRef: string;
  /** Held outcome, so the price basis can be mirrored for NO. */
  side: "YES" | "NO";
  league?: string;
  gameKey?: string;
  kickoffAt?: number;
  entryPx: number;
  /** Position size at ladder start; tranche fractions refer to it. */
  size0: number;
  enteredAt: number;
  armed: boolean;
  floorPx?: number;
  stopPx?: number;
  highWater: number;
  /** Consecutive breach count for the pending full-exit condition. */
  breachTicks: number;
  breachKind?: "floor" | "stop";
  tranches: TrancheState[];
  qflip?: QFlipState;
  lastPx?: number;
  lastEvalAt?: number;
}

export type ExitKind = "stop" | "floor" | "qflip" | "tp";

export interface LadderExit {
  kind: ExitKind;
  reason: string;
  /** Market sell (true) or the executor's passive-then-cross exit (false). */
  urgent: boolean;
  /** Share of the CURRENT position to sell; omitted = all of it. */
  fraction?: number;
  /** Lowest acceptable fill, when the rules set one. */
  limitPrice?: number;
  /** Price level that triggered the exit. */
  level: number;
  trancheIndex?: number;
}

export interface LadderDecision {
  next: LadderState;
  exit?: LadderExit;
  /** True on the evaluation where the floor first armed. */
  armedNow: boolean;
}

export interface LadderInputs {
  /** Current held size; defaults to size0. */
  heldSize?: number;
  /** A tranche worth less than this folds into the next (venue minimum order). */
  minNotionalUsd?: number;
  qFlip?: { triggered: boolean; qHeld?: number; version?: string };
}

const EPS = 1e-9;
export const MIN_TRANCHE_NOTIONAL_USD = 1;

export function newLadder(
  p: { marketRef: string; side: "YES" | "NO"; entryPx: number; size0: number; enteredAt: number; league?: string; gameKey?: string; kickoffAt?: number },
  rules: ExitRules,
): LadderState {
  return {
    marketRef: p.marketRef,
    side: p.side,
    ...(p.league ? { league: p.league } : {}),
    ...(p.gameKey ? { gameKey: p.gameKey } : {}),
    ...(p.kickoffAt !== undefined ? { kickoffAt: p.kickoffAt } : {}),
    entryPx: p.entryPx,
    size0: p.size0,
    enteredAt: p.enteredAt,
    armed: false,
    ...(rules.stop.pricePct !== null ? { stopPx: round4(p.entryPx * (1 - rules.stop.pricePct / 100)) } : {}),
    highWater: p.entryPx,
    breachTicks: 0,
    tranches: (rules.takeProfit?.tranches ?? []).map((t) => ({ gainPct: t.gainPct, fraction: t.fraction, state: "pending" as const })),
  };
}

/** Return % of entry, signed. */
export function gainPct(state: Pick<LadderState, "entryPx">, px: number): number {
  return ((px - state.entryPx) / state.entryPx) * 100;
}

function fmtPx(px: number | undefined): string {
  return px !== undefined && Number.isFinite(px) ? px.toFixed(3) : "n/a";
}

/**
 * Evaluate one price. `px` is already expressed on the held side's own token (the strategy
 * mirrors NO before calling). Pure: returns a new state.
 */
export function evaluateLadder(state: LadderState, px: number, now: number, rules: ExitRules, inputs: LadderInputs = {}): LadderDecision {
  const s: LadderState = { ...state, tranches: state.tranches.map((t) => ({ ...t })), lastPx: px, lastEvalAt: now };
  let armedNow = false;
  if (!(px > 0 && px < 1) || !(s.entryPx > 0)) return { next: s, armedNow };
  const heldSize = inputs.heldSize ?? s.size0;
  s.highWater = Math.max(s.highWater, px);
  const gain = gainPct(s, px);
  const arm = rules.armFloor;

  if (arm && !s.armed && gain >= arm.armPct - EPS) {
    s.armed = true;
    s.floorPx = round4(s.entryPx * (1 + arm.floorPct / 100));
    delete s.stopPx; // the floor supersedes any initial stop
    armedNow = true;
  }
  if (arm && s.armed && arm.trailPct !== null) {
    s.floorPx = Math.max(s.floorPx ?? 0, round4(s.highWater * (1 - arm.trailPct / 100)));
  }
  // Infer tranche fills from the size drop since submission.
  for (const t of s.tranches) {
    if (t.state === "submitted" && t.sizeBefore !== undefined && t.targetShares !== undefined && heldSize <= t.sizeBefore - t.targetShares + 1e-6) t.state = "done";
  }
  const detail = `(entry ${fmtPx(s.entryPx)}, ${gain >= 0 ? "+" : ""}${gain.toFixed(1)}%, high ${fmtPx(s.highWater)})`;
  const floorFor = (level: number): number | undefined => (rules.urgentMinPricePct !== null ? round4(level * (1 - rules.urgentMinPricePct / 100)) : undefined);

  // Full exits first: Q-flip fires on confirmation, floor/stop after confirmTicks.
  if (inputs.qFlip?.triggered) {
    s.breachTicks = 0; delete s.breachKind;
    const q = inputs.qFlip.qHeld;
    return { next: s, armedNow, exit: { kind: "qflip", urgent: true, level: px, limitPrice: floorFor(px),
      reason: `q-flip: ${s.side} Q ${q !== undefined ? q.toFixed(3) : "n/a"} vs px ${fmtPx(px)} ${detail}` } };
  }
  let breach: "floor" | "stop" | undefined;
  if (s.armed && s.floorPx !== undefined && px <= s.floorPx + EPS) breach = "floor";
  else if (!s.armed && s.stopPx !== undefined && px <= s.stopPx + EPS) breach = "stop";
  if (breach) {
    s.breachTicks = s.breachKind === breach ? s.breachTicks + 1 : 1;
    s.breachKind = breach;
    const required = arm?.confirmTicks ?? 1;
    if (s.breachTicks < required) return { next: s, armedNow };
    const level = (breach === "floor" ? s.floorPx : s.stopPx) ?? px;
    return { next: s, armedNow, exit: { kind: breach, urgent: true, level, limitPrice: floorFor(level),
      reason: `${breach}: ${s.side} ${fmtPx(px)} vs ${fmtPx(level)} ${detail}` } };
  }
  s.breachTicks = 0; delete s.breachKind;

  // Take-profit tranches.
  const tp = rules.takeProfit;
  if (!tp || s.tranches.length === 0) return { next: s, armedNow };
  const due: number[] = [];
  for (let i = 0; i < s.tranches.length; i++) {
    const t = s.tranches[i]!;
    if (t.state !== "done" && px >= s.entryPx * (1 + t.gainPct / 100) - EPS) due.push(i);
  }
  if (due.length === 0) return { next: s, armedNow };
  let remainingShares = 0;
  for (const i of due) {
    const t = s.tranches[i]!;
    if (t.state === "pending") {
      t.state = "submitted"; t.sizeBefore = heldSize; t.targetShares = Math.round(t.fraction * s.size0 * 1e6) / 1e6; t.submittedAt = now;
    }
    remainingShares += Math.max(0, (t.targetShares ?? 0) - Math.max(0, (t.sizeBefore ?? heldSize) - heldSize));
  }
  const minNotional = inputs.minNotionalUsd ?? MIN_TRANCHE_NOTIONAL_USD;
  const last = due[due.length - 1]!;
  const next = s.tranches.findIndex((t, i) => i > last && t.state !== "done");
  if (remainingShares * px < minNotional && next >= 0) {
    // Too small to sell on its own: fold the due shares into the next tranche.
    const nextT = s.tranches[next]!;
    nextT.fraction = Math.min(1, nextT.fraction + remainingShares / s.size0);
    for (const i of due) s.tranches[i]!.state = "done";
    return { next: s, armedNow };
  }
  const fraction = next < 0 && remainingShares * px < minNotional ? 1 : Math.min(1, remainingShares / Math.max(heldSize, EPS));
  if (!(fraction > EPS)) return { next: s, armedNow };
  const level = round4(s.entryPx * (1 + s.tranches[last]!.gainPct / 100));
  const soldOrDone = s.tranches.filter((t) => t.state === "done").length;
  return { next: s, armedNow, exit: { kind: "tp", urgent: tp.urgent, level, trancheIndex: last,
    ...(fraction < 1 - EPS ? { fraction: round4(fraction) } : {}),
    ...(tp.minPricePct !== null ? { limitPrice: round4(level * (1 - tp.minPricePct / 100)) } : {}),
    reason: `tp ${last + 1}/${s.tranches.length}: ${s.side} ${fmtPx(px)} vs ${fmtPx(level)}, selling ${(fraction * 100).toFixed(0)}% of ${heldSize.toFixed(2)} ${detail}${soldOrDone ? `, ${soldOrDone} tranche(s) done` : ""}` } };
}

/** Mirror a YES-token quote onto the NO token (bid/ask swap under 1 − p). */
export function sidePrice(side: "YES" | "NO", q: { bid: number; ask: number; mid: number }, basis: "bid" | "mid"): number {
  if (side === "YES") return basis === "bid" ? q.bid : q.mid;
  // Selling NO lifts the YES ask: NO bid = 1 − YES ask.
  return basis === "bid" ? 1 - q.ask : 1 - q.mid;
}
