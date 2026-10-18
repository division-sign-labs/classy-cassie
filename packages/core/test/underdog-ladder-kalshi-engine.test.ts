// packages/core/test/underdog-ladder-kalshi-engine.test.ts
// underdog-ladder on a Kalshi account inside the real engine: the adaptive executor is built
// for this strategy on Kalshi, a strategy-Q entry is admitted on the generic path with the
// Kalshi taker fee reserved in the unit cost, and a take-profit tranche sells as a FAK.
import { describe, expect, it } from "vitest";
import { MemoryStateStore, parseBotConfig, type Logger, type MarketForecast, type SignalSource } from "@quotient-forecasting/cassie-core";
import { Engine } from "../src/engine/engine.js";
import { KALSHI_ACCOUNT, PredictionVenue } from "./prediction-venue.js";
import { UNDERDOG_LADDER_PRESET, UnderdogLadderStrategy, type SportsGame, type SportsLister } from "../../../strategies/underdog-ladder/dist/index.js";

const START = Date.parse("2026-10-14T12:00:00Z");
const KICK = START + 6 * 3_600_000;
const REF = "KXNBAGAME-26OCT14LALDEN-LAL";

class FakeLister implements SportsLister {
  constructor(public games: SportsGame[]) {}
  async listGames() { return this.games; }
  async lastMeeting() { return undefined; }
}

function harness(options: { exit?: Record<string, unknown>; entry?: Record<string, unknown>; kickoff?: number } = {}) {
  const clock = { now: START };
  const logs: string[] = [];
  const log: Logger = { debug: () => undefined, info: (m) => { logs.push(`info ${m}`); }, warn: (m) => { logs.push(`warn ${m}`); }, error: (m) => { logs.push(`error ${m}`); } };
  const venue = new PredictionVenue(clock, "kalshi");
  venue.prices.YES = { bid: 0.40, ask: 0.42 };
  const kickoff = options.kickoff ?? KICK;
  const forecasts: MarketForecast[] = [{ id: `kalshi:${REF}`, ts: new Date(START - 60_000).toISOString(), venue: "kalshi", marketRef: REF, probYes: 0.65, sports: { gameKey: "nba|lal|den|x", kickoffAt: kickoff } }];
  let refreshedAt = START;
  const signals: SignalSource = { latest: async () => [], refreshedAt: () => refreshedAt, forecasts: async ({ marketRefs }) => forecasts.filter((f) => marketRefs.includes(f.marketRef)) };
  const state = new MemoryStateStore();
  const config = parseBotConfig({ id: "underdog-kalshi", venue: "kalshi",
    strategy: { id: "underdog-ladder", config: { ...UNDERDOG_LADDER_PRESET, signalPollIntervalMin: 1, scanIntervalMin: 1,
      entry: { ...UNDERDOG_LADDER_PRESET.entry, mode: "immediate", minEdgePp: 5, ...(options.entry ?? {}) }, exit: { ...UNDERDOG_LADDER_PRESET.exit, ...(options.exit ?? {}) } } },
    risk: { slippagePct: 10, depthCapPct: 100, minViableNotional: 1, maxOrderNotional: 1000 },
  });
  const lister = new FakeLister([{ venue: "kalshi", marketRef: REF, question: "LA Lakers wins", outcomes: ["LA Lakers", "Denver"], yesPrice: 0.41, volume24h: 50_000, live: false,
    marketType: "moneyline", seriesTicker: "KXNBAGAME", eventTicker: "KXNBAGAME-26OCT14LALDEN", takerFeeRate: 0.07 }]);
  const strategy = new UnderdogLadderStrategy({ lister });
  const engine = new Engine({ botId: config.id, config, adapter: venue, account: KALSHI_ACCOUNT, strategy, signals, state, alerter: { send: async () => undefined }, log, now: () => clock.now });
  return { clock, venue, engine, strategy, logs, advance: async (milliseconds = 5000) => { clock.now += milliseconds; refreshedAt = clock.now; await engine.supervisePredictions(); } };
}

describe("underdog-ladder on Kalshi in the engine", () => {
  it("builds the adaptive executor on Kalshi and admits a strategy-Q entry with the taker fee reserved", async () => {
    const h = harness();
    expect(h.engine.adaptivePredictionExecution).toBe(true);
    expect((await h.engine.tick(1)).errors).toBe(0);
    const buy = h.venue.placements.find((p) => p.intent.side === "BUY");
    expect(buy).toBeDefined();
    expect(buy!.intent).toMatchObject({ tokenId: `${REF}:YES`, outcome: "YES" });
    const parent = (await h.engine.predictionStatus())!.parents.find((p) => p.side === "BUY")!;
    expect(parent.provenance).toMatchObject({ qSource: "strategy", sleeve: "sports", qHeld: 0.65, league: "nba", takerFeeRate: 0.07 });
    // The sports cap limits the $25 request to $20 (2% of $1,000 equity), including the fee reserve.
    const px = buy!.intent.limitPrice;
    const feeFree = 20 / px, withFee = 20 / (px + 0.07 * px * (1 - px) + 0.01);
    expect(buy!.intent.size).toBeLessThan(feeFree);
    expect(buy!.intent.size).toBeCloseTo(Math.floor(withFee * 100) / 100, 1);
    expect((await h.venue.positions())[0]).toMatchObject({ marketRef: REF, side: "YES" });
  });

  it("sells a take-profit tranche as a FAK after kickoff", async () => {
    const h = harness({ exit: { armFloor: null, takeProfit: { tranches: [{ gainPct: 10, fraction: 0.5 }, { gainPct: 25, fraction: 0.5 }] } }, kickoff: START - 3_600_000 });
    h.venue.holdings.set(`${REF}:YES`, { marketRef: REF, tokenId: `${REF}:YES`, conditionId: `condition:${REF}`, outcome: "YES", side: "YES", size: 100, avgPrice: 0.30 });
    h.venue.prices.YES = { bid: 0.34, ask: 0.35 };
    expect((await h.engine.tick(1)).errors).toBe(0);
    const sells = h.venue.placements.filter((p) => p.intent.side === "SELL");
    expect(sells).toHaveLength(1);
    expect(sells[0]!.intent).toMatchObject({ tokenId: `${REF}:YES`, size: 50, tif: "FAK" });
    expect((await h.venue.positions())[0]!.size).toBe(50);
  });
});
