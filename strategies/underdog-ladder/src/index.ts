// strategies/underdog-ladder/src/index.ts
// Underdog ladder: Q-favoured sports underdogs bought on a favourable price and exited by a
// per-league take-profit ladder.
//
//   Scan (every scanIntervalMin): discover upcoming games on the venue catalog (Gamma or the
//   Kalshi game series; plus published sports
//   signals for free), read Q's latest forecast for them through ctx.signals.forecasts
//   (cached per market, refreshed pre-game every pregameRefreshMin and in-play every
//   liveRefreshMin, bounded by a lookup budget), keep the games where Q's side can be bought
//   below underdogMaxPrice, and write them to the watch list with a dip target.
//
//   Every tick (venue reads only): quote each watched game and emit an entry once the ask is
//   at the target (dip) or the edge clears minEdgePp (immediate); run the ladder over every
//   held position and emit its standing exit. On the adaptive executor the exit is
//   re-emitted every tick while the condition holds, which is what the engine's re-emit
//   rule requires; on the legacy path exits are urgent and gated on a resting sell.
//
// The engine sizes, risk-checks and executes every action. Entries carry provenance
// {qSource:"strategy", sleeve:"sports", qHeld, qTs, …} so the executor admits them without
// a published signal and stops them once the strategy's Q view is stale.

import {
  isPredictionVenue,
  isSignalFresh,
  type Action,
  type MarketForecast,
  type Order,
  type Position,
  type Signal,
  type Strategy,
  type StrategyActionResult,
  type StrategyContext,
} from "@quotient-forecasting/cassie-core";
import { MEMORY_KEYS, UnderdogLadderConfigSchema, rulesForLeague, type LeagueRules, type UnderdogLadderConfig } from "./schema.js";
import { MIN_TRANCHE_NOTIONAL_USD, evaluateLadder, newLadder, sidePrice, type LadderState } from "./ladder.js";
import { dipEntryDue, entryTarget, entryWindowOpen, netEdge, quarterKellyNotional, round4, type WatchRow } from "./entry.js";
import { forecastVersion, heldForecasts, newQFlipState, observeForecast, qFlipTriggered } from "./qflip.js";
import { filterGames, leagueOf, type SportsGame, type SportsLister } from "./universe.js";
import { KALSHI_TAKER_FEE_RATE } from "./universe-kalshi.js";

export * from "./schema.js";
export * from "./ladder.js";
export * from "./entry.js";
export * from "./qflip.js";
export * from "./universe.js";
export * from "./universe-kalshi.js";

export interface UnderdogLadderDeps {
  /** Venue catalog discovery (Gamma on Polymarket, game series on Kalshi). Without it only published sports signals seed the watch list. */
  lister?: SportsLister;
}

/** Taker fee rate for a candidate: the operator's override, else the catalog's rate, else the venue default. */
export function venueTakerFeeRate(venueId: string, override: number | null, game?: Pick<SportsGame, "takerFeeRate">): number {
  if (override !== null) return override;
  if (game?.takerFeeRate !== undefined) return game.takerFeeRate;
  return venueId === "kalshi" ? KALSHI_TAKER_FEE_RATE : 0;
}

interface DailyBudgetState { utcDay: string; placedUsd: number }

interface PendingEntry {
  side: "YES" | "NO";
  qSide: number;
  estEntryPx: number;
  league?: string;
  gameKey?: string;
  kickoffAt?: number;
  placedAt: number;
  placed?: boolean;
}

/** Cached Q view per market from the forecast lookups. */
interface QView {
  probYes?: number;
  forecastTs?: string;
  refreshedAt: number;
  gameKey?: string;
  kickoffAt?: number;
  endsAt?: number;
  signalId?: string;
}

export interface ScanReport {
  at: number;
  gamesInUniverse: number;
  watched: number;
  lookupBatches: number;
  skipped: Record<string, number>;
}

export const PENDING_ENTRY_TTL_MS = 15 * 60_000;
const EPS = 1e-9;

export class UnderdogLadderStrategy implements Strategy {
  readonly id = "underdog-ladder";
  lastScan?: ScanReport;

  constructor(private readonly deps: UnderdogLadderDeps = {}) {}

  async tick(ctx: StrategyContext): Promise<Action[]> {
    const cfg = UnderdogLadderConfigSchema.parse(ctx.config ?? {});
    if (!isPredictionVenue(ctx.venueId)) {
      throw new Error(`underdog-ladder runs on prediction venues; bot venue is "${ctx.venueId}"`);
    }
    const now = ctx.now();
    const actions: Action[] = [];
    for (const pos of ctx.positions) {
      if (pos.redeemable) actions.push({ kind: "redeem", marketRef: pos.marketRef, reason: "market resolved" });
    }
    actions.push(...(await this.exitLane(ctx, cfg, now)));
    const lastScanAt = (await ctx.memory.get<number>(MEMORY_KEYS.lastScanAt)) ?? 0;
    if (now - lastScanAt >= cfg.scanIntervalMin * 60_000) {
      await this.scan(ctx, cfg, now);
      await ctx.memory.set(MEMORY_KEYS.lastScanAt, now);
    }
    actions.push(...(await this.entryLane(ctx, cfg, now)));
    return actions;
  }

  async onActionResult(ctx: StrategyContext, action: Action, result: StrategyActionResult): Promise<void> {
    if (action.kind !== "enter") return;
    const pending = (await ctx.memory.get<Record<string, PendingEntry>>(MEMORY_KEYS.pendingEntries)) ?? {};
    const entry = pending[action.marketRef];
    // Under the adaptive executor admission returns placed:false with an executionId; the
    // parent works on. Only an outright refusal (no executionId) frees the slot.
    if (!result.placed && !result.executionId) {
      delete pending[action.marketRef];
      await ctx.memory.set(MEMORY_KEYS.pendingEntries, pending);
      return;
    }
    if (entry) {
      entry.placed = true;
      await ctx.memory.set(MEMORY_KEYS.pendingEntries, pending);
    }
    if (result.placedNotional && result.placedNotional > 0) {
      const current = await this.dailyBudgetState(ctx, ctx.now());
      await ctx.memory.set<DailyBudgetState>(MEMORY_KEYS.dailyBudget, { utcDay: current.utcDay, placedUsd: current.placedUsd + result.placedNotional });
    }
  }

  // -------------------------------------------------------------------------
  // Scan — discovery, Q view, watch list (Quotient reads happen only here)
  // -------------------------------------------------------------------------

  private async scan(ctx: StrategyContext, cfg: UnderdogLadderConfig, now: number): Promise<void> {
    const report: ScanReport = { at: now, gamesInUniverse: 0, watched: 0, lookupBatches: 0, skipped: {} };
    const skip = (why: string) => (report.skipped[why] = (report.skipped[why] ?? 0) + 1);
    const qview = (await ctx.memory.get<Record<string, QView>>(MEMORY_KEYS.qview)) ?? {};
    const oldWatch = (await ctx.memory.get<Record<string, WatchRow>>(MEMORY_KEYS.watch)) ?? {};
    const pending = (await ctx.memory.get<Record<string, PendingEntry>>(MEMORY_KEYS.pendingEntries)) ?? {};
    const ladders = (await ctx.memory.get<Record<string, LadderState>>(MEMORY_KEYS.ladders)) ?? {};

    let signals: Signal[] = [];
    try {
      signals = await ctx.signals.latest({ venue: ctx.venueId });
    } catch (err) {
      ctx.log.warn(`signals feed failed: ${(err as Error).message}`);
    }
    const sportsSignals = signals.filter((s) => s.sleeve === "sports" && s.prob !== undefined && (s.side === "YES" || s.side === "NO") && isSignalFresh(s, now));

    let games: SportsGame[] = [];
    if (cfg.universe.enrichFromGamma && this.deps.lister) {
      try {
        const all = await this.deps.lister.listGames({ minVolume24h: cfg.universe.minVolume24h, maxHoursToStart: cfg.universe.maxHoursToStart, now });
        games = filterGames(all, { ...cfg.universe, now, allowLive: cfg.entry.allowInPlay });
      } catch (err) {
        ctx.log.warn(`${ctx.venueId} discovery failed: ${(err as Error).message}`);
        skip("discovery-failed");
      }
    }
    games.sort((a, b) => b.volume24h - a.volume24h);
    games = games.slice(0, cfg.universe.maxMarketsPerScan);
    report.gamesInUniverse = games.length;
    const gameByRef = new Map(games.map((g) => [g.marketRef, g]));

    // Published sports signals are a free Q view; the lookup only refreshes what is older.
    for (const s of sportsSignals) {
      const cur = qview[s.marketRef];
      if (!cur || !cur.forecastTs || Date.parse(s.ts) > Date.parse(cur.forecastTs)) {
        qview[s.marketRef] = {
          probYes: s.side === "YES" ? s.prob! : 1 - s.prob!, forecastTs: s.ts, refreshedAt: now, signalId: s.id,
          ...(s.sports?.gameKey ? { gameKey: s.sports.gameKey } : {}), ...(s.sports?.kickoffAt !== undefined ? { kickoffAt: s.sports.kickoffAt } : {}),
          ...(s.endsAt !== undefined ? { endsAt: s.endsAt } : {}),
        };
      }
    }
    const candidateRefs = [...new Set([...gameByRef.keys(), ...sportsSignals.map((s) => s.marketRef)])];
    const kickoffOf = (ref: string): number | undefined => qview[ref]?.kickoffAt ?? gameByRef.get(ref)?.gameStartAt;
    const stale = candidateRefs.filter((ref) => {
      const v = qview[ref];
      if (!v) return true;
      const kick = kickoffOf(ref);
      const interval = kick !== undefined && now >= kick ? cfg.quotient.liveRefreshMin : cfg.quotient.pregameRefreshMin;
      return now - v.refreshedAt >= interval * 60_000;
    });
    // In-play games first (their Q moves fastest), then by volume; bounded by the lookup budget.
    stale.sort((a, b) => {
      const liveA = (kickoffOf(a) ?? Infinity) <= now ? 0 : 1, liveB = (kickoffOf(b) ?? Infinity) <= now ? 0 : 1;
      if (liveA !== liveB) return liveA - liveB;
      return (gameByRef.get(b)?.volume24h ?? 0) - (gameByRef.get(a)?.volume24h ?? 0);
    });
    const refs = stale.slice(0, cfg.quotient.maxLookupsPerScan * 10);
    if (stale.length > refs.length) skip("lookup-budget");
    const fetchForecasts = ctx.signals.forecasts?.bind(ctx.signals);
    if (refs.length > 0 && fetchForecasts) {
      report.lookupBatches = Math.ceil(refs.length / 10);
      try {
        const rows = await fetchForecasts({ venue: ctx.venueId, marketRefs: refs });
        const byRef = new Map(rows.map((f) => [f.marketRef, f]));
        for (const ref of refs) {
          const f = byRef.get(ref);
          const prev = qview[ref];
          qview[ref] = f
            ? { probYes: f.probYes, forecastTs: f.ts, refreshedAt: now, ...(f.sports?.gameKey ? { gameKey: f.sports.gameKey } : prev?.gameKey ? { gameKey: prev.gameKey } : {}),
                ...(f.sports?.kickoffAt !== undefined ? { kickoffAt: f.sports.kickoffAt } : prev?.kickoffAt !== undefined ? { kickoffAt: prev.kickoffAt } : {}),
                ...(f.endsAt !== undefined ? { endsAt: f.endsAt } : prev?.endsAt !== undefined ? { endsAt: prev.endsAt } : {}) }
            : { ...(prev ?? {}), refreshedAt: now }; // no forecast yet: remember the attempt so it is not re-billed every scan
        }
      } catch (err) {
        ctx.log.warn(`forecast lookup failed: ${(err as Error).message}`);
        skip("lookup-failed");
      }
    } else if (refs.length > 0) {
      skip("no-forecast-source");
    }
    // Forget views nobody asks about any more.
    const keep = new Set(candidateRefs);
    for (const [ref, v] of Object.entries(qview)) if (!keep.has(ref) && now - v.refreshedAt > cfg.quotient.qMaxAgeMin * 60_000) delete qview[ref];

    // Watch list.
    const occupied = new Set<string>([
      ...ctx.positions.filter((p) => p.size > 0).map((p) => p.marketRef),
      ...ctx.openOrders.map((o) => o.marketRef),
      ...Object.keys(pending),
      ...(ctx.execution?.parents ?? []).filter((p) => p.status === "active" || p.status === "canceling").map((p) => p.marketRef),
    ]);
    const heldGames = new Set<string>([
      ...Object.values(pending).map((p) => p.gameKey).filter((g): g is string => Boolean(g)),
      ...Object.values(ladders).map((l) => l.gameKey).filter((g): g is string => Boolean(g)),
    ]);
    const watch: Record<string, WatchRow> = {};
    const seenGames = new Set<string>();
    const ordered = [...candidateRefs].sort((a, b) => (gameByRef.get(b)?.volume24h ?? 0) - (gameByRef.get(a)?.volume24h ?? 0));
    for (const ref of ordered) {
      const v = qview[ref];
      if (!v || v.probYes === undefined) { skip("no-q-view"); continue; }
      if (occupied.has(ref)) { skip("occupied"); continue; }
      const game = gameByRef.get(ref);
      const league = leagueOf(v.gameKey, game?.seriesTicker, game?.eventTicker);
      const rules = rulesForLeague(cfg, league);
      const gameKey = v.gameKey ?? game?.eventTicker ?? ref;
      if (rules.entry.onePositionPerGame && (seenGames.has(gameKey) || heldGames.has(gameKey))) { skip("game-held"); continue; }
      const kickoffAt = kickoffOf(ref);
      const window = entryWindowOpen({ kickoffAt, endsAt: v.endsAt }, now, rules.entry);
      if (window !== "open") { skip(window); continue; }
      if (now - v.refreshedAt > cfg.quotient.qMaxAgeMin * 60_000) { skip("stale-q"); continue; }
      const side: "YES" | "NO" = v.probYes >= 0.5 ? "YES" : "NO";
      const qSide = side === "YES" ? v.probYes : 1 - v.probYes;
      if (!(qSide > 0.5)) { skip("q-at-even"); continue; }
      const feeRate = venueTakerFeeRate(ctx.venueId, rules.entry.takerFeeRate, game);
      let zigzag = false;
      if (cfg.zigzag.enabled && game && game.venue === "polymarket" && this.deps.lister) {
        try {
          const last = await this.deps.lister.lastMeeting(game, { maxDays: cfg.zigzag.maxDaysSinceLastMeeting, now });
          const qTeam = side === "YES" ? game.outcomes[0] : game.outcomes[1];
          zigzag = last !== undefined && last.loser.toLowerCase() === qTeam.toLowerCase();
        } catch (err) {
          ctx.log.warn(`zig-zag lookup failed for ${game.eventTicker ?? ref}: ${(err as Error).message}`);
        }
      }
      const target = rules.entry.mode === "dip" ? entryTarget(qSide, rules.entry, zigzag ? cfg.zigzag.edgeDiscountPp : 0, feeRate) : undefined;
      if (rules.entry.mode === "dip" && target === undefined) { skip("no-target"); continue; }
      const gammaSidePx = game?.yesPrice !== undefined ? (side === "YES" ? game.yesPrice : 1 - game.yesPrice) : undefined;
      if (rules.entry.mode === "immediate" && gammaSidePx !== undefined && gammaSidePx >= rules.entry.underdogMaxPrice) { skip("q-side-is-favorite"); continue; }
      watch[ref] = {
        marketRef: ref, side, qSide, qYes: v.probYes, qRefreshedAt: v.refreshedAt, ...(v.forecastTs ? { qForecastTs: v.forecastTs } : {}),
        ...(league ? { league } : {}), gameKey, ...(kickoffAt !== undefined ? { kickoffAt } : {}), ...(v.endsAt !== undefined ? { endsAt: v.endsAt } : {}),
        ...(target !== undefined ? { targetPx: target } : {}), ...(game ? { outcomes: game.outcomes, volume24h: game.volume24h } : {}),
        source: v.signalId && !game ? "signal" : "forecast", ...(v.signalId ? { signalId: v.signalId } : {}), zigzag,
        dueTicks: oldWatch[ref]?.dueTicks ?? 0, feeRate,
      };
      seenGames.add(gameKey);
    }
    report.watched = Object.keys(watch).length;
    await ctx.memory.set(MEMORY_KEYS.watch, watch);
    await ctx.memory.set(MEMORY_KEYS.qview, qview);
    this.lastScan = report;
    ctx.log.info(
      `scan: ${report.gamesInUniverse} games, ${sportsSignals.length} sports signals, ${report.watched} watched, ` +
        `${report.lookupBatches} lookup batch(es)` + (Object.keys(report.skipped).length ? `; skipped ${JSON.stringify(report.skipped)}` : ""),
    );
  }

  // -------------------------------------------------------------------------
  // Entry lane — watch list against live asks, every tick
  // -------------------------------------------------------------------------

  private async entryLane(ctx: StrategyContext, cfg: UnderdogLadderConfig, now: number): Promise<Action[]> {
    const watch = (await ctx.memory.get<Record<string, WatchRow>>(MEMORY_KEYS.watch)) ?? {};
    if (Object.keys(watch).length === 0) return [];
    const pending = (await ctx.memory.get<Record<string, PendingEntry>>(MEMORY_KEYS.pendingEntries)) ?? {};
    const budget = await this.dailyBudgetState(ctx, now);
    let remainingBudgetUsd = Math.max(0, cfg.dailyBudgetUsd - budget.placedUsd);
    const occupied = new Set<string>([
      ...ctx.positions.filter((p) => p.size > 0).map((p) => p.marketRef),
      ...ctx.openOrders.map((o) => o.marketRef),
      ...Object.keys(pending),
      ...(ctx.execution?.parents ?? []).filter((p) => p.status === "active" || p.status === "canceling").map((p) => p.marketRef),
    ]);
    let openSlots = Math.max(0, cfg.sizing.maxPositions - occupied.size);
    const actions: Action[] = [];
    for (const [ref, row] of Object.entries(watch)) {
      const rules = rulesForLeague(cfg, row.league);
      const window = entryWindowOpen(row, now, rules.entry);
      if (window !== "open" || now - row.qRefreshedAt > cfg.quotient.qMaxAgeMin * 60_000) { delete watch[ref]; continue; }
      if (occupied.has(ref)) continue; // held, working or pending: the next scan drops it
      let ask: number;
      try {
        ask = await this.heldAsk(ctx, ref, row.side);
      } catch (err) {
        ctx.log.warn(`quote failed for ${short(ref)}: ${(err as Error).message}`);
        continue;
      }
      const due = dipEntryDue(row, ask, rules.entry, cfg.zigzag.edgeDiscountPp, row.feeRate ?? 0);
      row.dueTicks = due ? (row.dueTicks ?? 0) + 1 : 0;
      const need = rules.entry.mode === "dip" ? rules.entry.dipConfirmTicks : 1;
      if (!due || row.dueTicks < need) continue;
      if (openSlots <= 0) { ctx.log.info(`entry due for ${short(ref)} but maxPositions ${cfg.sizing.maxPositions} reached`); continue; }
      const notional = await this.entryNotional(ctx, cfg, row.qSide, ask, remainingBudgetUsd, ref);
      if (notional <= 0) continue;
      const limitPrice = rules.entry.mode === "dip" && row.targetPx !== undefined
        ? row.targetPx
        : round4(Math.min(ask * 1.02, rules.entry.underdogMaxPrice - 0.01));
      const feeRate = row.feeRate ?? venueTakerFeeRate(ctx.venueId, rules.entry.takerFeeRate);
      const edgePp = netEdge(row.qSide, ask, feeRate) * 100;
      const team = row.outcomes ? (row.side === "YES" ? row.outcomes[0] : row.outcomes[1]) : row.side;
      actions.push({
        kind: "enter",
        marketRef: ref,
        side: row.side,
        notional,
        minNotional: cfg.sizing.minEntryNotional,
        limitPrice,
        reason:
          `${rules.entry.mode} entry: ${team} ${row.side} @ ${ask.toFixed(3)} (target ${row.targetPx !== undefined ? row.targetPx.toFixed(3) : "n/a"}), ` +
          `q=${row.qSide.toFixed(3)}, edge ${edgePp.toFixed(1)}pp${feeRate > 0 ? ` net of ${(feeRate * 100).toFixed(0)}% taker fee` : ""}, ${row.league ?? "league?"}${row.kickoffAt !== undefined ? `, kickoff in ${((row.kickoffAt - now) / 60_000).toFixed(0)}m` : ""}${row.zigzag ? ", zig-zag" : ""}`,
        provenance: {
          qSource: "strategy", sleeve: "sports", qHeld: row.qSide, qTs: new Date(row.qRefreshedAt).toISOString(), takerFeeRate: feeRate,
          ...(row.qForecastTs ? { qForecastTs: row.qForecastTs } : {}), ...(row.league ? { league: row.league } : {}),
          ...(row.gameKey ? { gameKey: row.gameKey } : {}), ...(row.kickoffAt !== undefined ? { kickoffAt: row.kickoffAt } : {}),
          edgePp: round4(edgePp), entryMode: rules.entry.mode, ...(row.targetPx !== undefined ? { targetPx: row.targetPx } : {}),
          ...(row.signalId ? { signalId: row.signalId } : {}), zigzag: row.zigzag === true,
        },
      });
      pending[ref] = { side: row.side, qSide: row.qSide, estEntryPx: limitPrice, placedAt: now,
        ...(row.league ? { league: row.league } : {}), ...(row.gameKey ? { gameKey: row.gameKey } : {}), ...(row.kickoffAt !== undefined ? { kickoffAt: row.kickoffAt } : {}) };
      remainingBudgetUsd -= notional;
      openSlots -= 1;
      row.dueTicks = 0;
      occupied.add(ref);
    }
    await ctx.memory.set(MEMORY_KEYS.watch, watch);
    await ctx.memory.set(MEMORY_KEYS.pendingEntries, pending);
    return actions;
  }

  /** Best ask on the held side's own token: the execution market when the venue has one, else the mirrored YES quote. */
  private async heldAsk(ctx: StrategyContext, marketRef: string, side: "YES" | "NO"): Promise<number> {
    if (ctx.venue.executionMarket) {
      const m = await ctx.venue.executionMarket(marketRef, side);
      return m.quote.ask;
    }
    const q = await ctx.venue.quote(marketRef);
    return side === "YES" ? q.ask : 1 - q.bid;
  }

  /** USD notional: fixed-fractional of the daily budget, capped by quarter-Kelly, budget and cash. */
  private async entryNotional(ctx: StrategyContext, cfg: UnderdogLadderConfig, qSide: number, price: number, remainingBudgetUsd: number, ref: string): Promise<number> {
    if (remainingBudgetUsd <= 0) {
      ctx.log.info(`daily entry budget $${cfg.dailyBudgetUsd} exhausted; skipping ${short(ref)}`);
      return 0;
    }
    let available = ctx.equity;
    try {
      available = (await ctx.venue.balances()).reduce((s, b) => s + b.available, 0);
    } catch {
      /* fall back to equity */
    }
    const fixed = (cfg.dailyBudgetUsd * cfg.positionBudgetPct) / 100;
    let notional = Math.min(fixed, remainingBudgetUsd, available * 0.95);
    if (cfg.sizing.quarterKellyCap) {
      const bankroll = cfg.sizing.kellyBankrollUsd ?? ctx.equity;
      const kellyCap = quarterKellyNotional(qSide, price, bankroll);
      if (kellyCap < notional) {
        ctx.log.info(`quarter-Kelly caps ${short(ref)} at $${kellyCap.toFixed(2)} (p=${qSide.toFixed(3)}, px=${price.toFixed(3)})`);
        notional = kellyCap;
      }
    }
    if (notional < cfg.sizing.minEntryNotional) {
      ctx.log.info(`entry notional $${notional.toFixed(2)} < minEntryNotional $${cfg.sizing.minEntryNotional}; skipping ${short(ref)}`);
      return 0;
    }
    return round4(notional);
  }

  // -------------------------------------------------------------------------
  // Exit lane — ladders over held positions, every tick
  // -------------------------------------------------------------------------

  private async exitLane(ctx: StrategyContext, cfg: UnderdogLadderConfig, now: number): Promise<Action[]> {
    const actions: Action[] = [];
    const ladders = (await ctx.memory.get<Record<string, LadderState>>(MEMORY_KEYS.ladders)) ?? {};
    const pending = (await ctx.memory.get<Record<string, PendingEntry>>(MEMORY_KEYS.pendingEntries)) ?? {};
    const held = ctx.positions.filter((p) => p.size > 0 && (p.side === "YES" || p.side === "NO") && !p.redeemable);
    const heldRefs = new Set(held.map((p) => p.marketRef));
    for (const ref of Object.keys(ladders)) if (!heldRefs.has(ref)) delete ladders[ref];
    // A pending entry is consumed by the ladder it seeds (league, game, kickoff) below, then pruned.
    const prunePending = () => {
      for (const [ref, pe] of Object.entries(pending)) {
        if ((heldRefs.has(ref) && ladders[ref]) || now - pe.placedAt > PENDING_ENTRY_TTL_MS) delete pending[ref];
      }
    };
    if (held.length === 0) {
      prunePending();
      await ctx.memory.set(MEMORY_KEYS.ladders, ladders);
      await ctx.memory.set(MEMORY_KEYS.pendingEntries, pending);
      return actions;
    }
    const adaptive = ctx.execution !== undefined;
    const rulesFor = new Map<string, LeagueRules>();
    const ruleOf = (league: string | undefined): LeagueRules => {
      const key = league ?? "";
      let r = rulesFor.get(key);
      if (!r) { r = rulesForLeague(cfg, league); rulesFor.set(key, r); }
      return r;
    };
    // Q-flip inputs, one feed read for every held market whose rules want them.
    const needQ = new Set<string>();
    for (const pos of held) {
      const league = ladders[pos.marketRef]?.league ?? pending[pos.marketRef]?.league;
      if (ruleOf(league).exit.stop.qFlip) needQ.add(pos.marketRef);
    }
    let forecasts = new Map<string, MarketForecast>();
    if (needQ.size > 0) {
      let signals: Signal[] = [];
      try { signals = await ctx.signals.latest({ venue: ctx.venueId }); } catch { /* fallback is the lookup alone */ }
      forecasts = await heldForecasts(ctx, signals, needQ);
    }

    for (const pos of held) {
      const side = pos.side as "YES" | "NO";
      const ref = pos.marketRef;
      let ladder = ladders[ref];
      if (!ladder) {
        const pe = pending[ref];
        const league = pe?.league;
        const rules = ruleOf(league);
        const entryPx = pos.avgPrice > 0 && pos.avgPrice < 1 ? pos.avgPrice : parentFillPrice(ctx, ref);
        if (entryPx === undefined) {
          ctx.log.warn(`no usable entry price for ${short(ref)} yet; ladder not started`);
          continue;
        }
        ladder = newLadder({ marketRef: ref, side, entryPx, size0: pos.size, enteredAt: now, ...(league ? { league } : {}),
          ...(pe?.gameKey ? { gameKey: pe.gameKey } : {}), ...(pe?.kickoffAt !== undefined ? { kickoffAt: pe.kickoffAt } : {}) }, rules.exit);
        ladders[ref] = ladder;
        ctx.log.info(
          `ladder started for ${side} ${short(ref)} (${rules.league}): entry ${entryPx.toFixed(3)}, size ${pos.size.toFixed(2)}` +
            (rules.exit.armFloor ? `, arm +${rules.exit.armFloor.armPct}% / floor +${rules.exit.armFloor.floorPct}%` : "") +
            (rules.exit.takeProfit ? `, tp ${rules.exit.takeProfit.tranches.map((t) => `${t.gainPct}%×${Math.round(t.fraction * 100)}%`).join(" → ")}` : "") +
            (ladder.stopPx !== undefined ? `, stop ${ladder.stopPx.toFixed(3)}` : "") +
            (rules.exit.stop.qFlip ? `, q-flip stop` : "") +
            (!rules.exit.armFloor && !rules.exit.takeProfit && !rules.exit.stop.qFlip && ladder.stopPx === undefined ? ", hold to resolution" : ""),
        );
      }
      const rules = ruleOf(ladder.league);
      let px: number;
      let midHeld: number | undefined;
      try {
        if (ctx.venue.executionMarket) {
          const m = await ctx.venue.executionMarket(ref, side);
          px = rules.exit.priceBasis === "bid" ? m.quote.bid : m.quote.mid;
          midHeld = m.quote.mid;
        } else {
          const q = await ctx.venue.quote(ref);
          px = sidePrice(side, q, rules.exit.priceBasis);
          midHeld = sidePrice(side, q, "mid");
        }
      } catch (err) {
        ctx.log.warn(`ladder quote failed for ${short(ref)}: ${(err as Error).message}`);
        continue;
      }
      let qInput: { triggered: boolean; qHeld?: number; version?: string } | undefined;
      const qRules = rules.exit.stop.qFlip;
      if (qRules) {
        let state = ladder.qflip ?? newQFlipState();
        const f = forecasts.get(ref);
        const kickoffAt = ladder.kickoffAt ?? f?.sports?.kickoffAt;
        if (f) {
          state = observeForecast(state, { version: forecastVersion(f), forecastTs: f.ts, qHeld: side === "YES" ? f.probYes : 1 - f.probYes }, qRules, kickoffAt).state;
        }
        ladder = { ...ladder, qflip: state };
        qInput = { triggered: qFlipTriggered(state, qRules, { now, kickoffAt, midHeld }), qHeld: state.lastQHeld, version: state.lastVersion };
      }
      const decision = evaluateLadder(ladder, px, now, rules.exit, { heldSize: pos.size, minNotionalUsd: MIN_TRANCHE_NOTIONAL_USD, ...(qInput ? { qFlip: qInput } : {}) });
      ladders[ref] = decision.next;
      if (decision.armedNow) ctx.log.info(`floor armed for ${side} ${short(ref)} at ${decision.next.floorPx?.toFixed(3)} (px ${px.toFixed(3)})`);
      const exit = decision.exit;
      if (!exit) continue;
      if (!adaptive && hasPendingSell(ctx.openOrders, ref)) continue; // legacy path: one working exit at a time
      actions.push({
        kind: "exit",
        marketRef: ref,
        urgent: adaptive ? exit.urgent : true,
        ...(exit.fraction !== undefined ? { fraction: exit.fraction } : {}),
        ...(exit.limitPrice !== undefined ? { limitPrice: exit.limitPrice } : {}),
        reason: `ladder ${exit.reason}`,
        provenance: {
          exitModel: "underdog-ladder", rule: exit.kind, ...(exit.trancheIndex !== undefined ? { tranche: exit.trancheIndex + 1 } : {}),
          league: rules.league, ...(ladder.gameKey ? { gameKey: ladder.gameKey } : {}), entryPx: ladder.entryPx, px, level: exit.level,
          gainPct: round4(((px - ladder.entryPx) / ladder.entryPx) * 100), highWater: decision.next.highWater,
          ...(qInput?.qHeld !== undefined ? { qHeld: qInput.qHeld } : {}), ...(qInput?.version ? { forecastVersion: qInput.version } : {}),
        },
      });
    }
    prunePending();
    await ctx.memory.set(MEMORY_KEYS.ladders, ladders);
    await ctx.memory.set(MEMORY_KEYS.pendingEntries, pending);
    return actions;
  }

  private async dailyBudgetState(ctx: StrategyContext, now: number): Promise<DailyBudgetState> {
    const utcDay = new Date(now).toISOString().slice(0, 10);
    const saved = await ctx.memory.get<DailyBudgetState>(MEMORY_KEYS.dailyBudget);
    return saved?.utcDay === utcDay ? saved : { utcDay, placedUsd: 0 };
  }
}

/** Average fill of the latest filled BUY parent, when the venue's position index lags. */
function parentFillPrice(ctx: StrategyContext, marketRef: string): number | undefined {
  const parents = (ctx.execution?.parents ?? []).filter((p) => p.marketRef === marketRef && p.side === "BUY" && p.filledSize > EPS).sort((a, b) => b.admittedAt - a.admittedAt);
  const p = parents[0];
  if (!p) return undefined;
  const px = p.filledNotionalUsd / p.filledSize;
  return px > 0 && px < 1 ? px : undefined;
}

function hasPendingSell(orders: Order[], marketRef: string): boolean {
  return orders.some((o) => o.marketRef === marketRef && o.side === "SELL" && (o.status === "open" || o.status === "partial"));
}

function short(ref: string): string {
  return ref.length > 12 ? `${ref.slice(0, 6)}…${ref.slice(-4)}` : ref;
}

export type { Position };
export const strategy = (deps: UnderdogLadderDeps = {}) => new UnderdogLadderStrategy(deps);
