// strategies/proper-bet/test/schema.test.ts
// The config defaults as the operator decided them, strict keys, the refused legacy-allocation
// keys, and topic validation against the /accuracy topic set.
import { describe, expect, it } from "vitest";
import { PROPER_BET_DEFAULTS, ProperBetConfigSchema } from "../src/index.js";

describe("proper-bet config", () => {
  it("defaults to the decided strategy", () => {
    expect(PROPER_BET_DEFAULTS).toEqual({
      gapFloorPp: 5,
      scalePerEquity: 0.12,
      maxDaysToStart: 5,
      topics: ["sports", "geopolitics", "elections", "tech-business", "politics", "commodities"],
      sportsSeries: ["KXWTAMATCH", "KXNCAAMBGAME", "KXNFLGAME", "KXNBAGAME", "KXNHLGAME"],
      commoditySeries: ["KXCOPPERD", "KXCOPPERW", "KXCOPPERMON", "KXWTI", "KXWTIW", "KXNATGASD", "KXNATGASW", "KXNATGASMON", "KXGOLDD", "KXGOLDW"],
      liquidity: {
        default: { maxSpreadC: 5, sidePriceMin: 0.05, sidePriceMax: 0.95, minOppositeDepth2cUsd: 25, minVolume24h: 100, maxParticipationPct: 5 },
        commodities: { maxSpreadC: 3, sidePriceMin: 0.15, sidePriceMax: 0.85, minOppositeDepth2cUsd: 100, minVolume24h: 1000, maxParticipationPct: 2, maxRungsPerEvent: 2, minHoursToClose: 2 },
      },
      topicCapPct: { commodities: 40 },
      maxBetPct: 3,
      eventCapPct: 6,
      order: { entryAt: "ask", stepEveryMin: 10, stepTicks: 1, repriceMinRestSec: 60, lifetimeHours: 24, stopBeforeKickoffSec: 120, stopBeforeCloseMin: 60 },
      forecastPollSec: 60,
      excludeForecasters: ["quotient-ai-sports-member-rescore", "quotient-ai-sports-live", "quotient-tennis-v1-inmatch"],
      excludeRefreshReasons: ["sports_member_rescore", "sports_live"],
      dryRun: false,
    });
  });

  it("fills nested defaults around a partial override", () => {
    const cfg = ProperBetConfigSchema.parse({ liquidity: { commodities: { maxRungsPerEvent: 3 } }, order: { lifetimeHours: 12 } });
    expect(cfg.liquidity.commodities).toMatchObject({ maxRungsPerEvent: 3, maxSpreadC: 3, minHoursToClose: 2 });
    expect(cfg.liquidity.default.maxSpreadC).toBe(5);
    expect(cfg.order).toMatchObject({ lifetimeHours: 12, stepEveryMin: 10, stopBeforeKickoffSec: 120 });
  });

  it.each(["dailyBudgetUsd", "positionBudgetPct", "allocationMode", "entrySpreadPp", "maxEntrySpreadPp", "minExitDepth2cUsd", "marketCapPct"])(
    "refuses the legacy-allocation key %s",
    (key) => {
      const parsed = ProperBetConfigSchema.safeParse({ [key]: key === "allocationMode" ? "daily-budget" : 10 });
      expect(parsed.success).toBe(false);
    },
  );

  it("refuses unknown keys at every level", () => {
    expect(ProperBetConfigSchema.safeParse({ gapFloor: 5 }).success).toBe(false);
    expect(ProperBetConfigSchema.safeParse({ liquidity: { default: { maxSpread: 5 } } }).success).toBe(false);
    expect(ProperBetConfigSchema.safeParse({ liquidity: { sports: {} } }).success).toBe(false);
    expect(ProperBetConfigSchema.safeParse({ order: { stepEveryMinutes: 5 } }).success).toBe(false);
  });

  it("validates topics against the /accuracy topic keys", () => {
    expect(ProperBetConfigSchema.safeParse({ topics: ["tech"] }).success).toBe(false);
    expect(ProperBetConfigSchema.safeParse({ topics: ["sports", "weather"] }).success).toBe(false);
    expect(ProperBetConfigSchema.safeParse({ topicCapPct: { tech: 10 } }).success).toBe(false);
    for (const topic of ["sports", "politics", "elections", "mentions", "geopolitics", "economy", "tech-business", "commodities", "crypto", "equities", "culture", "other"]) {
      expect(ProperBetConfigSchema.safeParse({ topics: [topic] }).success).toBe(true);
    }
  });

  it("keeps the gap floor inside what the executor's maker terms accept", () => {
    expect(ProperBetConfigSchema.safeParse({ gapFloorPp: 0 }).success).toBe(false);
    expect(ProperBetConfigSchema.safeParse({ gapFloorPp: 51 }).success).toBe(false);
    expect(ProperBetConfigSchema.safeParse({ order: { stepTicks: 11 } }).success).toBe(false);
  });
});
