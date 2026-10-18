// strategies/underdog-ladder/test/qflip.test.ts
import { describe, expect, it } from "vitest";
import type { MarketForecast, Signal, StrategyContext } from "@quotient-forecasting/cassie-core";
import { silentLogger } from "@quotient-forecasting/cassie-core";
import { QFlipStopSchema } from "../src/schema.js";
import { forecastVersion, heldForecasts, newQFlipState, observeForecast, qFlipTriggered } from "../src/qflip.js";

const KICK = Date.parse("2026-10-20T00:00:00Z");
const obs = (version: string, qHeld: number, ts = "2026-10-19T12:00:00Z") => ({ version, forecastTs: ts, qHeld });

describe("q-flip stop", () => {
  it("counts a flip once per committed forecast version", () => {
    const rules = QFlipStopSchema.parse({ confirmations: 2 });
    let s = newQFlipState();
    s = observeForecast(s, obs("v1", 0.45), rules).state;
    s = observeForecast(s, obs("v1", 0.45), rules).state; // re-poll of the same version
    expect(s.count).toBe(1);
    expect(qFlipTriggered(s, rules, { now: KICK })).toBe(false);
    s = observeForecast(s, obs("v2", 0.44), rules).state;
    expect(s.count).toBe(2);
    expect(qFlipTriggered(s, rules, { now: KICK })).toBe(true);
  });

  it("a forecast back on the held side resets the count", () => {
    const rules = QFlipStopSchema.parse({});
    let s = observeForecast(newQFlipState(), obs("v1", 0.4), rules).state;
    expect(qFlipTriggered(s, rules, { now: KICK })).toBe(true);
    s = observeForecast(s, obs("v2", 0.6), rules).state;
    expect(s.count).toBe(0);
    expect(qFlipTriggered(s, rules, { now: KICK })).toBe(false);
  });

  it("requireBelowMarket needs Q below the held mid", () => {
    const rules = QFlipStopSchema.parse({ requireBelowMarket: true });
    const s = observeForecast(newQFlipState(), obs("v1", 0.45), rules).state;
    expect(qFlipTriggered(s, rules, { now: KICK, midHeld: 0.5 })).toBe(true);
    expect(qFlipTriggered(s, rules, { now: KICK, midHeld: 0.4 })).toBe(false);
    expect(qFlipTriggered(s, rules, { now: KICK })).toBe(false);
  });

  it("afterKickoffOnly waits for kickoff", () => {
    const rules = QFlipStopSchema.parse({ afterKickoffOnly: true });
    const s = observeForecast(newQFlipState(), obs("v1", 0.3), rules).state;
    expect(qFlipTriggered(s, rules, { now: KICK - 1, kickoffAt: KICK })).toBe(false);
    expect(qFlipTriggered(s, rules, { now: KICK, kickoffAt: KICK })).toBe(true);
    expect(qFlipTriggered(s, rules, { now: KICK })).toBe(false); // unknown kickoff never counts as started
  });

  it("includeLive off ignores forecasts committed after kickoff", () => {
    const rules = QFlipStopSchema.parse({ includeLive: false });
    const live = observeForecast(newQFlipState(), obs("v1", 0.3, "2026-10-20T01:00:00Z"), rules, KICK);
    expect(live.newVersion).toBe(false);
    expect(live.state.count).toBe(0);
    const pre = observeForecast(newQFlipState(), obs("v1", 0.3, "2026-10-19T23:00:00Z"), rules, KICK);
    expect(pre.state.count).toBe(1);
  });

  it("heldForecasts prefers the newer committed timestamp and carries endsAt", async () => {
    const queried: MarketForecast[] = [{ id: "polymarket:1", ts: "2026-10-19T10:00:00Z", venue: "polymarket", marketRef: "m", probYes: 0.4 }];
    const signals: Signal[] = [{ id: "sig", ts: "2026-10-19T12:00:00Z", venue: "polymarket", marketRef: "m", side: "YES", prob: 0.62, refPrice: 0.4, ttlSec: 3600, endsAt: KICK }];
    const ctx = { venueId: "polymarket", log: silentLogger, signals: { latest: async () => signals, forecasts: async () => queried } } as unknown as StrategyContext;
    const merged = await heldForecasts(ctx, signals, new Set(["m"]));
    expect(merged.get("m")?.probYes).toBe(0.62);
    expect(merged.get("m")?.endsAt).toBe(KICK);
    expect(forecastVersion(queried[0]!)).toBe("polymarket:1@2026-10-19T10:00:00Z");
  });
});
