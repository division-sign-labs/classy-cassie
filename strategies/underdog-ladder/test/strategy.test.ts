// strategies/underdog-ladder/test/strategy.test.ts
// A full strategy tick with fake lister, forecast source, venue and memory: the watch list,
// dip and immediate entries, one position per game, in-play and window gates, stale Q,
// lookup budget, provenance, and the exit lane on the adaptive and legacy paths.
import { describe, expect, it } from "vitest";
import type { Action, MarketForecast, Order, Position, Quote, Signal, StrategyContext, StrategyMemory } from "@quotient-forecasting/cassie-core";
import { silentLogger } from "@quotient-forecasting/cassie-core";
import { MEMORY_KEYS, UNDERDOG_LADDER_PRESET, UnderdogLadderStrategy, type LastMeeting, type SportsGame, type SportsLister, type WatchRow } from "../src/index.js";

const NOW = Date.parse("2026-10-14T18:00:00Z");
const HOUR = 3_600_000;

class MemoryMap implements StrategyMemory {
  store = new Map<string, unknown>();
  async get<T>(key: string): Promise<T | undefined> { return this.store.get(key) as T | undefined; }
  async set<T>(key: string, value: T): Promise<void> { this.store.set(key, JSON.parse(JSON.stringify(value))); }
}

class FakeLister implements SportsLister {
  constructor(public games: SportsGame[], public meetings: Record<string, LastMeeting | undefined> = {}, public fail = false) {}
  async listGames(): Promise<SportsGame[]> { if (this.fail) throw new Error("gamma down"); return this.games; }
  async lastMeeting(game: SportsGame): Promise<LastMeeting | undefined> { return this.meetings[game.marketRef]; }
}

function game(p: { ref: string; outcomes?: [string, string]; yes: number; startAt: number; live?: boolean; series?: string; vol?: number }): SportsGame {
  return { venue: "polymarket", marketRef: p.ref, conditionId: `cid-${p.ref}`, question: `${p.outcomes?.[0] ?? "A"} vs. ${p.outcomes?.[1] ?? "B"}`, outcomes: p.outcomes ?? ["A", "B"],
    yesPrice: p.yes, volume24h: p.vol ?? 400_000, gameStartAt: p.startAt, live: p.live ?? false, marketType: "moneyline", seriesId: "1", seriesTicker: `${p.series ?? "nba"}-2026`, eventTicker: `${p.series ?? "nba"}-${p.ref}` };
}

function forecast(p: { ref: string; probYes: number; gameKey?: string; kickoffAt?: number; ts?: number }): MarketForecast {
  return { id: `polymarket:${p.ref}`, ts: new Date(p.ts ?? NOW - HOUR).toISOString(), venue: "polymarket", marketRef: p.ref, probYes: p.probYes,
    ...(p.gameKey || p.kickoffAt ? { sports: { ...(p.gameKey ? { gameKey: p.gameKey } : {}), ...(p.kickoffAt !== undefined ? { kickoffAt: p.kickoffAt } : {}) } } : {}) };
}

interface World {
  now: number;
  quotes: Record<string, Quote>;
  positions: Position[];
  openOrders: Order[];
  signals: Signal[];
  forecasts: MarketForecast[];
  memory: MemoryMap;
  equity: number;
  lookups: string[][];
  adaptive: boolean;
  parents: Array<Record<string, unknown>>;
  failForecasts?: boolean;
  venueId?: "polymarket" | "kalshi";
}

function quote(ref: string, bid: number, ask: number): Quote {
  return { marketRef: ref, bid, ask, mid: (bid + ask) / 2, volume24h: 1_000_000, spreadBps: 0, ts: NOW };
}

function ctxFor(w: World, config: unknown): StrategyContext {
  return {
    botId: "t", venueId: w.venueId ?? "polymarket", config,
    signals: { latest: async () => w.signals, forecasts: async ({ marketRefs }) => { w.lookups.push([...marketRefs]); if (w.failForecasts) throw new Error("quotient down"); return w.forecasts.filter((f) => marketRefs.includes(f.marketRef)); } },
    venue: {
      balances: async () => [{ asset: "USDC", total: w.equity, available: w.equity }],
      positions: async () => w.positions, openOrders: async () => w.openOrders, fills: async () => [],
      book: async (ref) => ({ marketRef: ref, bids: [{ price: w.quotes[ref]!.bid, size: 1000 }], asks: [{ price: w.quotes[ref]!.ask, size: 1000 }], ts: w.now }),
      quote: async (ref) => { const q = w.quotes[ref]; if (!q) throw new Error(`no quote for ${ref}`); return q; },
    },
    positions: w.positions, openOrders: w.openOrders, equity: w.equity, log: silentLogger, now: () => w.now, memory: w.memory,
    ...(w.adaptive ? { execution: { parents: w.parents as never, blocked: false, entryCooldowns: {}, dailySpentUsd: {} } } : {}),
  };
}

function world(p: Partial<World> = {}): World {
  return { now: NOW, quotes: {}, positions: [], openOrders: [], signals: [], forecasts: [], memory: new MemoryMap(), equity: 1000, lookups: [], adaptive: true, parents: [], ...p };
}

const cfg = (over: Record<string, unknown> = {}) => ({ ...UNDERDOG_LADDER_PRESET, ...over });
const enters = (a: Action[]) => a.filter((x): x is Extract<Action, { kind: "enter" }> => x.kind === "enter");
const exits = (a: Action[]) => a.filter((x): x is Extract<Action, { kind: "exit" }> => x.kind === "exit");

describe("underdog-ladder scan and entries", () => {
  it("builds a watch list from forecasts on both sides, enters only when the ask dips to the target, and stamps provenance", async () => {
    const kick = NOW + 6 * HOUR;
    const w = world({
      quotes: { a: quote("a", 0.40, 0.42), b: quote("b", 0.58, 0.60) },
      forecasts: [forecast({ ref: "a", probYes: 0.60, gameKey: "nba|lal|den|x", kickoffAt: kick }), forecast({ ref: "b", probYes: 0.35, gameKey: "nhl|nyr|wsh|y", kickoffAt: kick })],
    });
    const s = new UnderdogLadderStrategy({ lister: new FakeLister([game({ ref: "a", yes: 0.41, startAt: kick }), game({ ref: "b", yes: 0.59, startAt: kick, series: "nhl" })]) });
    const config = cfg({ entry: { ...UNDERDOG_LADDER_PRESET.entry, mode: "dip", dipEdgePp: 10 } });
    let actions = await s.tick(ctxFor(w, config));
    const watch = (await w.memory.get<Record<string, WatchRow>>(MEMORY_KEYS.watch))!;
    expect(Object.keys(watch).sort()).toEqual(["a", "b"]);
    expect(watch.a).toMatchObject({ side: "YES", qSide: 0.6, league: "nba", targetPx: 0.49 });
    // Q favours the NO side of b: 0.65 − 0.10 = 0.55, capped at the underdog ceiling 0.49.
    expect(watch.b).toMatchObject({ side: "NO", qSide: 0.65, league: "nhl", targetPx: 0.49 });
    expect(w.lookups).toEqual([["a", "b"]]);
    // a asks 0.42 ≤ 0.49: due. b's NO ask is 1 − 0.58 = 0.42 ≤ 0.49: due too.
    expect(enters(actions).map((e) => e.marketRef).sort()).toEqual(["a", "b"]);
    const a = enters(actions).find((e) => e.marketRef === "a")!;
    expect(a).toMatchObject({ side: "YES", limitPrice: 0.49, minNotional: 2 });
    expect(a.provenance).toMatchObject({ qSource: "strategy", sleeve: "sports", qHeld: 0.6, league: "nba", gameKey: "nba|lal|den|x", kickoffAt: kick, entryMode: "dip" });
    expect(typeof a.provenance!.qTs).toBe("string");
    expect(a.notional).toBeCloseTo(25, 6); // 25% of the $100 daily budget, under the quarter-Kelly cap
    // The next tick does not re-enter: the pending entries occupy both markets.
    actions = await s.tick(ctxFor(w, config));
    expect(enters(actions)).toHaveLength(0);
    expect(Object.keys((await w.memory.get<Record<string, WatchRow>>(MEMORY_KEYS.watch))!).sort()).toEqual(["a", "b"]);
  });

  it("waits for the dip: no entry while the ask sits above the target, then enters when it drops", async () => {
    const kick = NOW + 6 * HOUR;
    const w = world({ quotes: { a: quote("a", 0.44, 0.46) }, forecasts: [forecast({ ref: "a", probYes: 0.55, gameKey: "nba|a|b|x", kickoffAt: kick })] });
    const s = new UnderdogLadderStrategy({ lister: new FakeLister([game({ ref: "a", yes: 0.45, startAt: kick })]) });
    const config = cfg({ entry: { ...UNDERDOG_LADDER_PRESET.entry, mode: "dip", dipEdgePp: 10, dipConfirmTicks: 2 } });
    expect(enters(await s.tick(ctxFor(w, config)))).toHaveLength(0); // target 0.45, ask 0.46
    w.quotes.a = quote("a", 0.43, 0.45);
    expect(enters(await s.tick(ctxFor(w, config)))).toHaveLength(0); // first due tick of two
    expect(enters(await s.tick(ctxFor(w, config)))).toHaveLength(1);
  });

  it("immediate mode enters on edge and skips a Q side that is the favourite", async () => {
    const kick = NOW + 6 * HOUR;
    const w = world({ quotes: { a: quote("a", 0.40, 0.42), f: quote("f", 0.70, 0.72) }, forecasts: [forecast({ ref: "a", probYes: 0.52 }), forecast({ ref: "f", probYes: 0.9 })] });
    const s = new UnderdogLadderStrategy({ lister: new FakeLister([game({ ref: "a", yes: 0.41, startAt: kick }), game({ ref: "f", yes: 0.71, startAt: kick })]) });
    const config = cfg({ entry: { ...UNDERDOG_LADDER_PRESET.entry, mode: "immediate", minEdgePp: 8 } });
    const actions = await s.tick(ctxFor(w, config));
    expect(enters(actions).map((e) => e.marketRef)).toEqual(["a"]);
    expect(enters(actions)[0]!.limitPrice).toBeCloseTo(0.4284, 4);
    expect(s.lastScan?.skipped["q-side-is-favorite"]).toBe(1);
  });

  it("holds one position per gameKey across two markets of one game", async () => {
    const kick = NOW + 6 * HOUR;
    const w = world({ quotes: { a: quote("a", 0.40, 0.42), a2: quote("a2", 0.56, 0.58) },
      forecasts: [forecast({ ref: "a", probYes: 0.60, gameKey: "nba|lal|den|x", kickoffAt: kick }), forecast({ ref: "a2", probYes: 0.40, gameKey: "nba|lal|den|x", kickoffAt: kick })] });
    const s = new UnderdogLadderStrategy({ lister: new FakeLister([game({ ref: "a", yes: 0.41, startAt: kick, vol: 500 }), game({ ref: "a2", yes: 0.57, startAt: kick, vol: 400 })]) });
    const actions = await s.tick(ctxFor(w, cfg()));
    expect(enters(actions).map((e) => e.marketRef)).toEqual(["a"]);
    expect(s.lastScan?.skipped["game-held"]).toBe(1);
  });

  it("rejects in-play unless allowInPlay, and games beyond the resolve window", async () => {
    const w = world({ quotes: { live: quote("live", 0.30, 0.32), far: quote("far", 0.30, 0.32) },
      forecasts: [forecast({ ref: "live", probYes: 0.6, kickoffAt: NOW - HOUR }), forecast({ ref: "far", probYes: 0.6, kickoffAt: NOW + 20 * 24 * HOUR })] });
    const lister = new FakeLister([game({ ref: "live", yes: 0.31, startAt: NOW - HOUR, live: true }), game({ ref: "far", yes: 0.31, startAt: NOW + 20 * 24 * HOUR })]);
    const s = new UnderdogLadderStrategy({ lister });
    const pre = await s.tick(ctxFor(w, cfg()));
    expect(enters(pre)).toHaveLength(0);
    expect(s.lastScan?.gamesInUniverse).toBe(0); // the live game is filtered out of the universe pre-game; the far one is beyond 336h
    const w2 = world({ ...w, memory: new MemoryMap(), lookups: [] });
    const s2 = new UnderdogLadderStrategy({ lister });
    const live = await s2.tick(ctxFor(w2, cfg({ entry: { ...UNDERDOG_LADDER_PRESET.entry, allowInPlay: true } })));
    expect(enters(live).map((e) => e.marketRef)).toEqual(["live"]);
  });

  it("drops stale Q views, respects the lookup budget, and survives Gamma and lookup failures", async () => {
    const kick = NOW + 6 * HOUR;
    const games = Array.from({ length: 25 }, (_, i) => game({ ref: `g${i}`, yes: 0.4, startAt: kick, vol: 1000 - i }));
    const w = world({ quotes: Object.fromEntries(games.map((g) => [g.marketRef, quote(g.marketRef, 0.38, 0.40)])), forecasts: games.map((g) => forecast({ ref: g.marketRef, probYes: 0.6 })) });
    const s = new UnderdogLadderStrategy({ lister: new FakeLister(games) });
    const config = cfg({ quotient: { ...UNDERDOG_LADDER_PRESET.quotient, maxLookupsPerScan: 2 } });
    await s.tick(ctxFor(w, config));
    expect(w.lookups[0]).toHaveLength(20);
    expect(s.lastScan?.lookupBatches).toBe(2);
    expect(s.lastScan?.skipped["lookup-budget"]).toBe(1);
    // A view not refreshed for longer than qMaxAgeMin leaves the watch list.
    const w3 = world({ quotes: { a: quote("a", 0.48, 0.495) }, forecasts: [forecast({ ref: "a", probYes: 0.6 })] }); // ask above the 0.49 target: watched, not bought
    const s3 = new UnderdogLadderStrategy({ lister: new FakeLister([game({ ref: "a", yes: 0.45, startAt: NOW + 48 * HOUR })]) });
    await s3.tick(ctxFor(w3, cfg()));
    expect(Object.keys((await w3.memory.get<Record<string, WatchRow>>(MEMORY_KEYS.watch))!)).toEqual(["a"]);
    w3.now = NOW + 5 * HOUR; w3.failForecasts = true; w3.quotes.a = quote("a", 0.30, 0.32);
    const stale = await s3.tick(ctxFor(w3, cfg()));
    expect(enters(stale)).toHaveLength(0);
    expect(s3.lastScan?.skipped["lookup-failed"]).toBe(1);
    expect(s3.lastScan?.skipped["stale-q"]).toBe(1);
    // Gamma failure: published sports signals still seed the watch list.
    const w4 = world({ quotes: { sig: quote("sig", 0.30, 0.32) }, signals: [{ id: "s1", ts: new Date(NOW - 60_000).toISOString(), venue: "polymarket", marketRef: "sig", side: "YES", sleeve: "sports", prob: 0.6, refPrice: 0.31, ttlSec: 3600, sports: { gameKey: "nfl|a|b|x", kickoffAt: kick } }] });
    const s4 = new UnderdogLadderStrategy({ lister: new FakeLister([], {}, true) });
    const seeded = await s4.tick(ctxFor(w4, cfg()));
    expect(s4.lastScan?.skipped["discovery-failed"]).toBe(1);
    expect(enters(seeded).map((e) => e.marketRef)).toEqual(["sig"]);
    expect(enters(seeded)[0]!.provenance).toMatchObject({ league: "nfl", signalId: "s1" });
    expect(w4.lookups).toEqual([]); // the signal is fresher than any lookup
  });
});

describe("underdog-ladder exits", () => {
  const held = (ref: string, side: "YES" | "NO", size = 100, avg = 0.3): Position => ({ marketRef: ref, tokenId: `${ref}:${side}`, conditionId: `c-${ref}`, outcome: side, side, size, avgPrice: avg });

  it("re-emits a take-profit exit every tick on the adaptive path and sells the rest at the second tranche", async () => {
    const w = world({ positions: [held("a", "YES")], quotes: { a: quote("a", 0.34, 0.35) } });
    const exitRules = { takeProfit: { tranches: [{ gainPct: 10, fraction: 0.5 }, { gainPct: 25, fraction: 0.5 }] }, armFloor: null };
    const s = new UnderdogLadderStrategy({});
    const config = cfg({ exit: exitRules });
    let a = exits(await s.tick(ctxFor(w, config)));
    expect(a).toHaveLength(1);
    expect(a[0]).toMatchObject({ marketRef: "a", fraction: 0.5, urgent: true, limitPrice: 0.3201 });
    expect(a[0]!.provenance).toMatchObject({ exitModel: "underdog-ladder", rule: "tp", tranche: 1, league: "default" });
    // Still unfilled, still re-emitted (no gating on open orders on the adaptive path).
    w.openOrders = [{ id: "o1", marketRef: "a", side: "SELL", size: 50, filledSize: 0, price: 0.33, status: "open", createdAt: NOW }];
    a = exits(await s.tick(ctxFor(w, config)));
    expect(a).toHaveLength(1);
    expect(a[0]!.fraction).toBe(0.5);
    // Filled half: nothing due until +25.
    w.positions = [held("a", "YES", 50)]; w.openOrders = [];
    expect(exits(await s.tick(ctxFor(w, config)))).toHaveLength(0);
    w.quotes.a = quote("a", 0.38, 0.39);
    a = exits(await s.tick(ctxFor(w, config)));
    expect(a[0]).toMatchObject({ marketRef: "a" });
    expect(a[0]!.fraction).toBeUndefined();
  });

  it("gates on a resting sell and forces urgent on the legacy path", async () => {
    const w = world({ adaptive: false, positions: [held("a", "YES")], quotes: { a: quote("a", 0.34, 0.35) } });
    const config = cfg({ exit: { takeProfit: { tranches: [{ gainPct: 10, fraction: 0.5 }], urgent: false }, armFloor: null } });
    const s = new UnderdogLadderStrategy({});
    const first = exits(await s.tick(ctxFor(w, config)));
    expect(first).toHaveLength(1);
    expect(first[0]!.urgent).toBe(true);
    w.openOrders = [{ id: "o1", marketRef: "a", side: "SELL", size: 50, filledSize: 0, price: 0.33, status: "open", createdAt: NOW }];
    expect(exits(await s.tick(ctxFor(w, config)))).toHaveLength(0);
  });

  it("floor exit is urgent with a price floor and a league override picks its own rules", async () => {
    const w = world({ positions: [held("a", "NO", 100, 0.3)], quotes: { a: quote("a", 0.60, 0.64) } }); // NO bid = 1 − 0.64 = 0.36 (+20%)
    w.memory.store.set(MEMORY_KEYS.pendingEntries, { a: { side: "NO", qSide: 0.6, estEntryPx: 0.3, league: "nhl", gameKey: "nhl|x|y|z", placedAt: NOW - 60_000 } });
    const config = cfg({ exit: { armFloor: { armPct: 12, floorPct: 10 }, urgentMinPricePct: 5 }, leagues: { nhl: { exit: { armFloor: { armPct: 15, floorPct: 12 } } } } });
    const s = new UnderdogLadderStrategy({});
    expect(exits(await s.tick(ctxFor(w, config)))).toHaveLength(0); // armed at +20%, no breach
    w.quotes.a = quote("a", 0.62, 0.67); // NO bid 0.33 = +10% < nhl floor +12%
    const a = exits(await s.tick(ctxFor(w, config)));
    expect(a).toHaveLength(1);
    expect(a[0]).toMatchObject({ urgent: true });
    expect(a[0]!.fraction).toBeUndefined();
    expect(a[0]!.limitPrice).toBeCloseTo(0.336 * 0.95, 4);
    expect(a[0]!.provenance).toMatchObject({ rule: "floor", league: "nhl", gameKey: "nhl|x|y|z" });
    expect(a[0]!.reason).toMatch(/^ladder floor/);
  });

  it("Q-flip stop sells when a new committed forecast puts Q below the held side, with the kickoff gate honoured", async () => {
    const kick = NOW + HOUR;
    const w = world({ positions: [held("a", "YES", 100, 0.4)], quotes: { a: quote("a", 0.41, 0.43) },
      forecasts: [forecast({ ref: "a", probYes: 0.42, kickoffAt: kick, ts: NOW - 60_000 })] });
    w.memory.store.set(MEMORY_KEYS.pendingEntries, { a: { side: "YES", qSide: 0.6, estEntryPx: 0.4, league: "nfl", kickoffAt: kick, placedAt: NOW - 60_000 } });
    const s = new UnderdogLadderStrategy({});
    const gated = cfg({ exit: { armFloor: null, stop: { qFlip: { afterKickoffOnly: true } } } });
    expect(exits(await s.tick(ctxFor(w, gated)))).toHaveLength(0);
    w.now = kick + 60_000;
    const a = exits(await s.tick(ctxFor(w, gated)));
    expect(a).toHaveLength(1);
    expect(a[0]!.provenance).toMatchObject({ rule: "qflip", qHeld: 0.42 });
    expect(a[0]!.urgent).toBe(true);
  });

  it("drops the ladder when the position is gone and starts a new one from the execution ledger when avgPrice is missing", async () => {
    const w = world({ positions: [held("a", "YES", 100, 0)], quotes: { a: quote("a", 0.34, 0.35) },
      parents: [{ id: "p1", marketRef: "a", side: "BUY", status: "completed", admittedAt: NOW - HOUR, filledSize: 100, filledNotionalUsd: 30 }] });
    const s = new UnderdogLadderStrategy({});
    const config = cfg({ exit: { takeProfit: { tranches: [{ gainPct: 10, fraction: 1 }] }, armFloor: null } });
    const a = exits(await s.tick(ctxFor(w, config)));
    expect(a).toHaveLength(1);
    expect(a[0]!.provenance).toMatchObject({ entryPx: 0.3 });
    w.positions = [];
    await s.tick(ctxFor(w, config));
    expect(await w.memory.get(MEMORY_KEYS.ladders)).toEqual({});
  });
});

describe("underdog-ladder on Kalshi", () => {
  it("watches Kalshi team markets once the Q lookup supplies the kickoff, holds one per event, and prices the edge net of the 7% taker fee", async () => {
    const kick = NOW + 6 * HOUR;
    const phi: SportsGame = { venue: "kalshi", marketRef: "KXNFLGAME-26OCT26DALPHI-PHI", question: "Philadelphia wins", outcomes: ["Philadelphia", "Dallas"], yesPrice: 0.42,
      volume24h: 50_000, live: false, marketType: "moneyline", seriesTicker: "KXNFLGAME", eventTicker: "KXNFLGAME-26OCT26DALPHI", takerFeeRate: 0.07 };
    const dal: SportsGame = { ...phi, marketRef: "KXNFLGAME-26OCT26DALPHI-DAL", question: "Dallas wins", outcomes: ["Dallas", "Philadelphia"], yesPrice: 0.58, volume24h: 40_000 };
    const w = world({
      venueId: "kalshi",
      quotes: { [phi.marketRef]: quote(phi.marketRef, 0.485, 0.49), [dal.marketRef]: quote(dal.marketRef, 0.56, 0.58) },
      forecasts: [
        { ...forecast({ ref: phi.marketRef, probYes: 0.60, gameKey: "nfl|dal|phi|x", kickoffAt: kick }), venue: "kalshi" },
        { ...forecast({ ref: dal.marketRef, probYes: 0.40, gameKey: "nfl|dal|phi|x", kickoffAt: kick }), venue: "kalshi" },
      ],
    });
    const s = new UnderdogLadderStrategy({ lister: new FakeLister([phi, dal]) });
    const config = cfg({ entry: { ...UNDERDOG_LADDER_PRESET.entry, mode: "dip", dipEdgePp: 10 } });
    let actions = await s.tick(ctxFor(w, config));
    const watch = (await w.memory.get<Record<string, WatchRow>>(MEMORY_KEYS.watch))!;
    // Both team markets map to one game: the higher-volume market wins the slot.
    expect(Object.keys(watch)).toEqual([phi.marketRef]);
    expect(watch[phi.marketRef]).toMatchObject({ side: "YES", qSide: 0.6, league: "nfl", gameKey: "nfl|dal|phi|x", kickoffAt: kick, feeRate: 0.07 });
    // Net of the fee the target sits below the fee-free 0.49 cap: 0.60 − px − 0.07·px·(1−px) = 0.10.
    expect(watch[phi.marketRef]!.targetPx!).toBeLessThan(0.49);
    expect(0.6 - watch[phi.marketRef]!.targetPx! - 0.07 * watch[phi.marketRef]!.targetPx! * (1 - watch[phi.marketRef]!.targetPx!)).toBeCloseTo(0.10, 3);
    expect(enters(actions)).toHaveLength(0); // ask 0.49 is above the fee-adjusted target (~0.4825)
    w.quotes[phi.marketRef] = quote(phi.marketRef, 0.45, 0.47);
    actions = await s.tick(ctxFor(w, config));
    expect(enters(actions)).toHaveLength(1);
    expect(enters(actions)[0]!.provenance).toMatchObject({ qSource: "strategy", sleeve: "sports", league: "nfl", takerFeeRate: 0.07, gameKey: "nfl|dal|phi|x" });
    expect(enters(actions)[0]!.limitPrice).toBe(watch[phi.marketRef]!.targetPx);
  });

  it("never enters a Kalshi game whose kickoff is still unknown", async () => {
    const g: SportsGame = { venue: "kalshi", marketRef: "KXNHLGAME-26OCT13BOSSJ-SJ", question: "San Jose wins", outcomes: ["San Jose", "Boston"], yesPrice: 0.30,
      volume24h: 10_000, live: false, marketType: "moneyline", seriesTicker: "KXNHLGAME", eventTicker: "KXNHLGAME-26OCT13BOSSJ", takerFeeRate: 0.07 };
    const w = world({ venueId: "kalshi", quotes: { [g.marketRef]: quote(g.marketRef, 0.28, 0.30) },
      forecasts: [{ ...forecast({ ref: g.marketRef, probYes: 0.55 }), venue: "kalshi" }] });
    const s = new UnderdogLadderStrategy({ lister: new FakeLister([g]) });
    const actions = await s.tick(ctxFor(w, cfg({ entry: { ...UNDERDOG_LADDER_PRESET.entry, mode: "immediate", minEdgePp: 5 } })));
    expect(enters(actions)).toHaveLength(0);
    expect(await w.memory.get(MEMORY_KEYS.watch)).toEqual({});
    expect(s.lastScan?.skipped["in-play"]).toBe(1);
  });
});
