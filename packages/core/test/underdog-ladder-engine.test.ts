// packages/core/test/underdog-ladder-engine.test.ts
// The underdog-ladder strategy inside the real engine with the adaptive executor: an entry
// carrying the strategy's own Q is admitted without a published signal and stopped once that
// Q view is stale; a take-profit tranche sells half the inventory; exits keep working after
// kickoff because the sports hold is off for this strategy.
import { describe, expect, it } from "vitest";
import { MemoryStateStore, parseBotConfig, type Logger, type MarketForecast, type SignalSource } from "@quotient-forecasting/cassie-core";
import { Engine } from "../src/engine/engine.js";
import { ACCOUNT, PredictionVenue } from "./prediction-venue.js";
import { UNDERDOG_LADDER_PRESET, UnderdogLadderStrategy, type SportsGame, type SportsLister } from "../../../strategies/underdog-ladder/dist/index.js";

const START = Date.parse("2026-10-14T12:00:00Z");
const KICK = START + 6 * 3_600_000;

class FakeLister implements SportsLister {
  constructor(public games: SportsGame[]) {}
  async listGames() { return this.games; }
  async lastMeeting() { return undefined; }
}

function harness(options: { exit?: Record<string, unknown>; entry?: Record<string, unknown>; probYes?: number; makerSec?: number; kickoff?: number; maxAgeSec?: number } = {}) {
  const clock = { now: START };
  const logs: string[] = [];
  const log: Logger = { debug: () => undefined, info: (m, d) => { logs.push(`info ${m} ${d ? JSON.stringify(d) : ""}`); }, warn: (m, d) => { logs.push(`warn ${m} ${d ? JSON.stringify(d) : ""}`); }, error: (m, d) => { logs.push(`error ${m} ${d ? JSON.stringify(d) : ""}`); } };
  const venue = new PredictionVenue(clock);
  venue.prices.YES = { bid: 0.40, ask: 0.42 };
  const kickoff = options.kickoff ?? KICK;
  const forecasts: MarketForecast[] = [{ id: "polymarket:a", ts: new Date(START - 60_000).toISOString(), venue: "polymarket", marketRef: "a", probYes: options.probYes ?? 0.65,
    sports: { gameKey: "nba|lal|den|x", kickoffAt: kickoff } }];
  let refreshedAt = START;
  const signals: SignalSource = { latest: async () => [], refreshedAt: () => refreshedAt, forecasts: async ({ marketRefs }) => forecasts.filter((f) => marketRefs.includes(f.marketRef)) };
  const state = new MemoryStateStore();
  const config = parseBotConfig({ id: "underdog-engine", venue: "polymarket",
    ...(options.makerSec !== undefined ? { execution: { entryDeadlineSec: options.makerSec } } : {}),
    ...(options.maxAgeSec !== undefined ? { signals: { maxAgeSec: options.maxAgeSec } } : {}),
    strategy: { id: "underdog-ladder", config: { ...UNDERDOG_LADDER_PRESET, signalPollIntervalMin: 1, scanIntervalMin: 1,
      entry: { ...UNDERDOG_LADDER_PRESET.entry, ...(options.entry ?? {}) }, exit: { ...UNDERDOG_LADDER_PRESET.exit, ...(options.exit ?? {}) } } },
    risk: { slippagePct: 10, depthCapPct: 100, minViableNotional: 1, maxOrderNotional: 1000 },
  });
  const lister = new FakeLister([{ venue: "polymarket", marketRef: "a", conditionId: "condition:a", question: "Lakers vs. Nuggets", outcomes: ["Lakers", "Nuggets"], yesPrice: 0.41,
    volume24h: 500_000, gameStartAt: kickoff, live: false, marketType: "moneyline", seriesTicker: "nba-2026", eventTicker: "nba-lal-den" }]);
  const strategy = new UnderdogLadderStrategy({ lister });
  const engine = new Engine({ botId: config.id, config, adapter: venue, account: ACCOUNT, strategy, signals, state, alerter: { send: async () => undefined }, log, now: () => clock.now });
  return { clock, venue, engine, strategy, forecasts, logs, refresh: () => { refreshedAt = clock.now; },
    advance: async (milliseconds = 5000) => { clock.now += milliseconds; refreshedAt = clock.now; await engine.supervisePredictions(); } };
}

describe("underdog-ladder in the engine", () => {
  it("gets the adaptive executor and admits a strategy-Q sports entry with no published signal", async () => {
    const h = harness();
    expect(h.engine.adaptivePredictionExecution).toBe(true);
    expect((await h.engine.strategyContext()).execution).toBeDefined();
    expect((await h.engine.tick(1)).errors).toBe(0);
    const buy = h.venue.placements.find((p) => p.intent.side === "BUY");
    expect(buy).toBeDefined();
    // The dip target (min(0.65 − 0.10, 0.49)) bounds the price; the executor crosses at the ask inside it.
    expect(buy!.intent).toMatchObject({ tokenId: "a:YES", outcome: "YES", limitPrice: 0.42 });
    const parent = (await h.engine.predictionStatus())!.parents.find((p) => p.side === "BUY")!;
    expect(parent.provenance).toMatchObject({ qSource: "strategy", sleeve: "sports", qHeld: 0.65, league: "nba" });
    expect((await h.venue.positions())[0]).toMatchObject({ marketRef: "a", side: "YES" });
    expect(h.strategy.lastScan?.watched).toBe(1);
  });

  it("stops a working strategy-Q entry once the Q view is older than signals.maxAgeSec", async () => {
    const h = harness({ makerSec: 600, maxAgeSec: 120, kickoff: START + 8 * 3_600_000 }); // maker phase rests; Q goes stale after two minutes
    expect((await h.engine.tick(1)).errors).toBe(0);
    const buy = h.venue.placements.find((p) => p.intent.side === "BUY")!;
    expect(buy.intent.postOnly).toBe(true);
    await h.advance(5000);
    expect((await h.engine.predictionStatus())!.parents.find((p) => p.side === "BUY")!.status).toBe("active");
    await h.advance(125_000);
    const parent = (await h.engine.predictionStatus())!.parents.find((p) => p.side === "BUY")!;
    expect(parent.status).not.toBe("active");
    expect(parent.cancelReason).toBe("strategy Q is stale");
    expect(h.venue.events).toContain(`cancel:${buy.orderId}`);
  });

  it("a take-profit tranche sells half the inventory, then the rest at the next tranche, after kickoff with no sports hold", async () => {
    const h = harness({ exit: { armFloor: null, takeProfit: { tranches: [{ gainPct: 10, fraction: 0.5 }, { gainPct: 25, fraction: 0.5 }] } }, kickoff: START - 3_600_000 });
    h.venue.holdings.set("a:YES", { marketRef: "a", tokenId: "a:YES", conditionId: "condition:a", outcome: "YES", side: "YES", size: 100, avgPrice: 0.30 });
    h.venue.prices.YES = { bid: 0.34, ask: 0.35 }; // +13%
    expect((await h.engine.tick(1)).errors).toBe(0);
    const sells = h.venue.placements.filter((p) => p.intent.side === "SELL");
    expect(sells).toHaveLength(1);
    expect(sells[0]!.intent).toMatchObject({ tokenId: "a:YES", size: 50, tif: "FAK" });
    expect((await h.venue.positions())[0]!.size).toBe(50);
    await h.advance(5000);
    expect((await h.engine.tick(2)).errors).toBe(0);
    expect(h.venue.placements.filter((p) => p.intent.side === "SELL")).toHaveLength(1); // tranche 1 done, nothing due
    h.venue.prices.YES = { bid: 0.38, ask: 0.39 }; // +27%
    // The exit retry cooldown (exitRetrySec 60) runs from the first tranche's terminal time; the standing decision is re-emitted until it clears.
    for (let i = 0; i < 4 && h.venue.placements.filter((p) => p.intent.side === "SELL").length < 2; i++) {
      await h.advance(65_000);
      expect((await h.engine.tick(3 + i)).errors).toBe(0);
    }
    expect(h.venue.placements.filter((p) => p.intent.side === "SELL")).toHaveLength(2);
    expect((await h.venue.positions())).toEqual([]);
  });

  it("the floor exit is a bounded market sell of the whole position", async () => {
    const h = harness({ exit: { urgentMinPricePct: 5 } });
    h.venue.holdings.set("a:YES", { marketRef: "a", tokenId: "a:YES", conditionId: "condition:a", outcome: "YES", side: "YES", size: 100, avgPrice: 0.30 });
    h.venue.prices.YES = { bid: 0.34, ask: 0.35 }; // arms at +13%
    expect((await h.engine.tick(1)).errors).toBe(0);
    expect(h.venue.placements.filter((p) => p.intent.side === "SELL")).toHaveLength(0);
    h.venue.prices.YES = { bid: 0.33, ask: 0.34 }; // back to the +10% floor
    await h.advance(5000);
    expect((await h.engine.tick(2)).errors).toBe(0);
    const sell = h.venue.placements.find((p) => p.intent.side === "SELL");
    expect(sell?.intent).toMatchObject({ size: 100, tif: "FAK" });
    expect(sell!.intent.limitPrice).toBeCloseTo(0.32, 6); // 0.33 × 0.95 = 0.3135, rounded up to the tick
    expect(await h.venue.positions()).toEqual([]);
  });
});
