// strategies/underdog-ladder/test/schema.test.ts
import { describe, expect, it } from "vitest";
import {
  EXECUTOR_KEYS,
  ExitRulesSchema,
  HOLD_EXIT_RULES,
  UNDERDOG_LADDER_PRESET,
  UnderdogLadderConfigSchema,
  assertUnderdogLadderExecutorKeys,
  rulesForLeague,
} from "../src/schema.js";

describe("underdog-ladder config", () => {
  it("hold-to-resolution is all-null", () => {
    const hold = ExitRulesSchema.parse(HOLD_EXIT_RULES);
    expect(hold.takeProfit).toBeNull();
    expect(hold.armFloor).toBeNull();
    expect(hold.stop).toEqual({ pricePct: null, qFlip: null });
  });

  it("a league override replaces a section and falls back to the default league, then top-level", () => {
    const cfg = UnderdogLadderConfigSchema.parse({
      exit: { armFloor: { armPct: 15, floorPct: 12 } },
      leagues: {
        default: { entry: { dipEdgePp: 12 } },
        nhl: { exit: { armFloor: null, takeProfit: { tranches: [{ gainPct: 20, fraction: 1 }] } } },
        NFL: { entry: { allowInPlay: true } },
      },
    });
    const nhl = rulesForLeague(cfg, "nhl");
    expect(nhl.exit.armFloor).toBeNull();
    expect(nhl.exit.takeProfit?.tranches).toEqual([{ gainPct: 20, fraction: 1 }]);
    expect(nhl.exit.takeProfit?.urgent).toBe(true); // section defaults still apply inside a replaced section
    expect(nhl.entry.dipEdgePp).toBe(12);
    const nfl = rulesForLeague(cfg, "nfl");
    expect(nfl.exit.armFloor).toMatchObject({ armPct: 15, floorPct: 12 });
    expect(nfl.entry.allowInPlay).toBe(true);
    expect(nfl.entry.dipEdgePp).toBe(12);
    const other = rulesForLeague(cfg, "mlb");
    expect(other.exit.armFloor).toMatchObject({ armPct: 15, floorPct: 12 });
    expect(other.entry.dipEdgePp).toBe(12);
    expect(rulesForLeague(cfg, undefined).league).toBe("default");
  });

  it("tranches must ascend and sum to at most 1; the floor cannot exceed the arm", () => {
    expect(() => ExitRulesSchema.parse({ takeProfit: { tranches: [{ gainPct: 20, fraction: 0.5 }, { gainPct: 10, fraction: 0.5 }] } })).toThrow(/ascend/);
    expect(() => ExitRulesSchema.parse({ takeProfit: { tranches: [{ gainPct: 10, fraction: 0.6 }, { gainPct: 20, fraction: 0.6 }] } })).toThrow(/at most 1/);
    expect(() => ExitRulesSchema.parse({ armFloor: { armPct: 8, floorPct: 10 } })).toThrow(/floorPct/);
  });

  it("executor keys are top-level and the assert names the missing ones with a paste block", () => {
    const preset = UNDERDOG_LADDER_PRESET;
    for (const key of EXECUTOR_KEYS) expect(preset).toHaveProperty(key);
    expect(preset.minExitDepth2cUsd).toBe(0);
    expect(preset.entrySpreadPp).toBe(0);
    expect(preset.maxEntrySpreadPp).toBeNull();
    expect(preset.exitRetrySec).toBe(60);
    expect(() => assertUnderdogLadderExecutorKeys({ dailyBudgetUsd: 100 })).toThrow(/minExitDepth2cUsd/);
    expect(() => assertUnderdogLadderExecutorKeys({ dailyBudgetUsd: 100 })).toThrow(/"exitRetrySec":60/);
    expect(() => assertUnderdogLadderExecutorKeys(preset)).not.toThrow();
  });

  it("the preset round-trips and ships the conservative defaults", () => {
    const again = UnderdogLadderConfigSchema.parse(JSON.parse(JSON.stringify(UNDERDOG_LADDER_PRESET)));
    expect(again).toEqual(UNDERDOG_LADDER_PRESET);
    expect(again.entry.allowInPlay).toBe(false);
    expect(again.entry.mode).toBe("dip");
    expect(again.zigzag.enabled).toBe(false);
    expect(again.universe.maxHoursToStart).toBe(336);
  });
});
