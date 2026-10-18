// strategies/underdog-ladder/src/qflip.ts
// Q-flip stop as a pure counter over committed forecast versions, mirroring the production
// flip-flat rule (strategies/flip-flat/src/index.ts applyForecastObservation) in the ~50
// lines this strategy needs. A flip counts once per distinct committed version; a version
// that puts Q back on the held side resets the count. Reimplemented rather than imported:
// no strategy package depends on another.

import { marketForecastFromSignal, type MarketForecast, type Signal, type StrategyContext } from "@quotient-forecasting/cassie-core";
import type { QFlipStopRules } from "./schema.js";

export interface QFlipState {
  lastVersion?: string;
  lastForecastTs?: string;
  lastQHeld?: number;
  count: number;
  versions: string[];
}

export function newQFlipState(): QFlipState {
  return { count: 0, versions: [] };
}

/** Identity of one committed forecast: id plus committed timestamp (a lookup row reuses the market key). */
export function forecastVersion(f: MarketForecast): string {
  const ts = Date.parse(f.ts);
  return Number.isFinite(ts) && ts > 0 ? `${f.id}@${f.ts}` : `${f.id}@q=${f.probYes}`;
}

/**
 * Observe the latest forecast for a held market. Returns the next state; `newVersion`
 * is true when the counters moved. Forecasts committed after kickoff are ignored when
 * `includeLive` is off (the live lane carries no explicit stamp through the lookup).
 */
export function observeForecast(
  state: QFlipState,
  obs: { version: string; forecastTs: string; qHeld: number },
  rules: QFlipStopRules,
  kickoffAt?: number,
): { state: QFlipState; newVersion: boolean } {
  const committed = Date.parse(obs.forecastTs);
  if (!rules.includeLive && kickoffAt !== undefined && Number.isFinite(committed) && committed >= kickoffAt) return { state, newVersion: false };
  if (state.lastVersion === obs.version) return { state, newVersion: false };
  const next: QFlipState = { ...state, lastVersion: obs.version, lastForecastTs: obs.forecastTs, lastQHeld: obs.qHeld, versions: [...state.versions] };
  if (obs.qHeld < 0.5) {
    next.count += 1;
    next.versions.push(obs.version);
  } else {
    next.count = 0;
    next.versions = [];
  }
  return { state: next, newVersion: true };
}

/** True when the flip is confirmed and every gate in the rules passes at `now`. */
export function qFlipTriggered(state: QFlipState, rules: QFlipStopRules, ctx: { now: number; kickoffAt?: number; midHeld?: number }): boolean {
  if (state.count < rules.confirmations) return false;
  if (rules.afterKickoffOnly && !(ctx.kickoffAt !== undefined && ctx.now >= ctx.kickoffAt)) return false;
  if (rules.requireBelowMarket) {
    if (state.lastQHeld === undefined || ctx.midHeld === undefined) return false;
    if (!(state.lastQHeld < ctx.midHeld)) return false;
  }
  return true;
}

/**
 * Latest Q forecast per held market: queried forecasts (independent of signal publication)
 * merged with signal-derived forecasts; the newer committed timestamp wins and `endsAt`
 * is carried across. Mirrors flip-flat's heldForecasts.
 */
export async function heldForecasts(ctx: StrategyContext, signals: Signal[], refs: Set<string>): Promise<Map<string, MarketForecast>> {
  const fallback = signals.map(marketForecastFromSignal).filter((f): f is MarketForecast => f !== null && refs.has(f.marketRef));
  let queried: MarketForecast[] = [];
  const fetch = ctx.signals.forecasts?.bind(ctx.signals);
  if (fetch && refs.size > 0) {
    try {
      queried = await fetch({ venue: ctx.venueId, marketRefs: [...refs] });
    } catch (err) {
      ctx.log.warn(`held forecast refresh failed: ${(err as Error).message}`);
    }
  }
  const committedAt = (f: MarketForecast): number => {
    const ts = Date.parse(f.ts);
    return Number.isFinite(ts) ? ts : 0;
  };
  const byMarket = new Map<string, MarketForecast>();
  for (const f of [...queried, ...fallback]) {
    const cur = byMarket.get(f.marketRef);
    if (!cur || committedAt(f) > committedAt(cur)) byMarket.set(f.marketRef, f);
  }
  for (const f of [...queried, ...fallback]) {
    const cur = byMarket.get(f.marketRef);
    if (cur && cur.endsAt === undefined && f.endsAt !== undefined) byMarket.set(f.marketRef, { ...cur, endsAt: f.endsAt });
  }
  return byMarket;
}
