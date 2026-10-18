// strategies/underdog-ladder/test/ladder.test.ts
// The exit ladder as a pure state machine: arm/floor, trail, price stop, Q-flip, tranche
// take-profit with inferred fills, sub-minimum folding, and the precedence of full exits.
import { describe, expect, it } from "vitest";
import { ExitRulesSchema } from "../src/schema.js";
import { evaluateLadder, newLadder, sidePrice } from "../src/ladder.js";
import { quarterKellyNotional } from "../src/entry.js";

const base = { marketRef: "m", side: "YES" as const, entryPx: 0.3, size0: 100, enteredAt: 0 };

describe("ladder state machine", () => {
  it("default rules have no take-profit: a winner rides to $1 under the floor", () => {
    const rules = ExitRulesSchema.parse({});
    expect(rules.takeProfit).toBeNull();
    expect(rules.armFloor).toMatchObject({ armPct: 12, floorPct: 10 });
    let d = evaluateLadder(newLadder(base, rules), 0.34, 1, rules);
    expect(d.armedNow).toBe(true);
    for (const px of [0.5, 0.7, 0.9, 0.98]) {
      d = evaluateLadder(d.next, px, 2, rules);
      expect(d.exit).toBeUndefined();
    }
    d = evaluateLadder(d.next, 0.33, 3, rules);
    expect(d.exit?.kind).toBe("floor");
    expect(d.exit?.urgent).toBe(true);
    expect(d.exit?.fraction).toBeUndefined();
  });

  it("arms at +arm, holds the floor at +floor, and a single-tranche TP fires as a cap", () => {
    const rules = ExitRulesSchema.parse({ takeProfit: { tranches: [{ gainPct: 50, fraction: 1 }] } });
    let d = evaluateLadder(newLadder(base, rules), 0.315, 1, rules);
    expect(d.exit).toBeUndefined();
    expect(d.next.armed).toBe(false);
    d = evaluateLadder(d.next, 0.339, 2, rules);
    expect(d.armedNow).toBe(true);
    expect(d.next.floorPx).toBeCloseTo(0.33, 6);
    d = evaluateLadder(d.next, 0.333, 3, rules);
    expect(d.exit).toBeUndefined();
    d = evaluateLadder(d.next, 0.33, 4, rules);
    expect(d.exit?.kind).toBe("floor");
    const cap = evaluateLadder(newLadder(base, rules), 0.46, 1, rules);
    expect(cap.exit?.kind).toBe("tp");
    expect(cap.exit?.fraction).toBeUndefined();
    expect(cap.exit?.limitPrice).toBeCloseTo(0.45 * 0.97, 6);
  });

  it("unarmed positions ride unless stop.pricePct is set; the floor supersedes the stop once armed", () => {
    const ride = ExitRulesSchema.parse({});
    expect(evaluateLadder(newLadder(base, ride), 0.05, 1, ride).exit).toBeUndefined();
    const rules = ExitRulesSchema.parse({ stop: { pricePct: 30 } });
    const s = newLadder(base, rules);
    expect(s.stopPx).toBeCloseTo(0.21, 6);
    expect(evaluateLadder(s, 0.2, 1, rules).exit?.kind).toBe("stop");
    const armed = evaluateLadder(s, 0.34, 2, rules).next;
    expect(armed.armed).toBe(true);
    expect(armed.stopPx).toBeUndefined();
  });

  it("confirmTicks filters a single bad print; a TP tranche never waits", () => {
    const rules = ExitRulesSchema.parse({ armFloor: { confirmTicks: 2 }, takeProfit: { tranches: [{ gainPct: 50, fraction: 1 }] } });
    let d = evaluateLadder(newLadder(base, rules), 0.34, 1, rules);
    expect(d.next.armed).toBe(true);
    d = evaluateLadder(d.next, 0.32, 2, rules);
    expect(d.exit).toBeUndefined();
    d = evaluateLadder(d.next, 0.335, 3, rules);
    expect(d.next.breachTicks).toBe(0);
    d = evaluateLadder(d.next, 0.32, 4, rules);
    d = evaluateLadder(d.next, 0.31, 5, rules);
    expect(d.exit?.kind).toBe("floor");
    expect(evaluateLadder(newLadder(base, rules), 0.5, 1, rules).exit?.kind).toBe("tp");
  });

  it("trailing floor rises with the high-water mark and never falls", () => {
    const rules = ExitRulesSchema.parse({ armFloor: { trailPct: 10 } });
    let d = evaluateLadder(newLadder(base, rules), 0.34, 1, rules);
    expect(d.next.floorPx).toBeCloseTo(0.33, 6);
    d = evaluateLadder(d.next, 0.42, 2, rules);
    expect(d.next.floorPx).toBeCloseTo(0.378, 6);
    d = evaluateLadder(d.next, 0.4, 3, rules);
    expect(d.next.floorPx).toBeCloseTo(0.378, 6);
    expect(d.exit).toBeUndefined();
    d = evaluateLadder(d.next, 0.37, 4, rules);
    expect(d.exit?.kind).toBe("floor");
  });

  it("prices NO positions on the NO token", () => {
    expect(sidePrice("NO", { bid: 0.6, ask: 0.64, mid: 0.62 }, "bid")).toBeCloseTo(0.36, 9);
    expect(sidePrice("NO", { bid: 0.6, ask: 0.64, mid: 0.62 }, "mid")).toBeCloseTo(0.38, 9);
    expect(sidePrice("YES", { bid: 0.6, ask: 0.64, mid: 0.62 }, "bid")).toBe(0.6);
  });

  it("quarter-Kelly caps a thin edge hard", () => {
    expect(quarterKellyNotional(0.55, 0.5, 1000)).toBeCloseTo(25, 6);
    expect(quarterKellyNotional(0.3, 0.3, 1000)).toBe(0);
    expect(quarterKellyNotional(0.9, 0.5, 1000)).toBeCloseTo(200, 6);
  });

  it("two-tranche TP sells 50% at +10 then the rest at +25, inferring fills from the size drop", () => {
    const rules = ExitRulesSchema.parse({ armFloor: null, takeProfit: { tranches: [{ gainPct: 10, fraction: 0.5 }, { gainPct: 25, fraction: 0.5 }] } });
    let d = evaluateLadder(newLadder(base, rules), 0.33, 1, rules, { heldSize: 100 });
    expect(d.exit?.kind).toBe("tp");
    expect(d.exit?.fraction).toBeCloseTo(0.5, 6);
    expect(d.exit?.trancheIndex).toBe(0);
    // Not filled yet: the same standing decision comes back next tick.
    d = evaluateLadder(d.next, 0.335, 2, rules, { heldSize: 100 });
    expect(d.exit?.kind).toBe("tp");
    expect(d.exit?.fraction).toBeCloseTo(0.5, 6);
    // Half filled: the remaining half of the tranche is re-requested as a fraction of what is left.
    d = evaluateLadder(d.next, 0.335, 3, rules, { heldSize: 75 });
    expect(d.exit?.fraction).toBeCloseTo(25 / 75, 3);
    // Filled: tranche 1 is done, nothing due until +25.
    d = evaluateLadder(d.next, 0.34, 4, rules, { heldSize: 50 });
    expect(d.next.tranches[0]!.state).toBe("done");
    expect(d.exit).toBeUndefined();
    d = evaluateLadder(d.next, 0.38, 5, rules, { heldSize: 50 });
    expect(d.exit?.kind).toBe("tp");
    expect(d.exit?.trancheIndex).toBe(1);
    expect(d.exit?.fraction).toBeUndefined(); // the rest
  });

  it("a sub-minimum tranche folds into the next one", () => {
    const rules = ExitRulesSchema.parse({ armFloor: null, takeProfit: { tranches: [{ gainPct: 10, fraction: 0.5 }, { gainPct: 25, fraction: 0.5 }] } });
    const tiny = newLadder({ ...base, size0: 5 }, rules); // 2.5 shares × 0.33 < $1
    let d = evaluateLadder(tiny, 0.33, 1, rules, { heldSize: 5, minNotionalUsd: 1 });
    expect(d.exit).toBeUndefined();
    expect(d.next.tranches[0]!.state).toBe("done");
    expect(d.next.tranches[1]!.fraction).toBeCloseTo(1, 6);
    d = evaluateLadder(d.next, 0.38, 2, rules, { heldSize: 5, minNotionalUsd: 1 });
    expect(d.exit?.kind).toBe("tp");
    expect(d.exit?.fraction).toBeUndefined();
  });

  it("full exits outrank a due tranche on the same tick and a Q-flip fires without confirmation ticks", () => {
    const rules = ExitRulesSchema.parse({ armFloor: { armPct: 5, floorPct: 5, confirmTicks: 3 }, takeProfit: { tranches: [{ gainPct: 5, fraction: 0.5 }] }, stop: { qFlip: {} } });
    const armed = evaluateLadder(newLadder(base, rules), 0.4, 1, rules, { heldSize: 100 });
    expect(armed.next.armed).toBe(true);
    expect(armed.exit?.kind).toBe("tp");
    const flipped = evaluateLadder(armed.next, 0.4, 2, rules, { heldSize: 100, qFlip: { triggered: true, qHeld: 0.4, version: "v2" } });
    expect(flipped.exit?.kind).toBe("qflip");
    expect(flipped.exit?.fraction).toBeUndefined();
    expect(flipped.exit?.urgent).toBe(true);
  });

  it("urgentMinPricePct bounds a market sell below its trigger level", () => {
    const rules = ExitRulesSchema.parse({ urgentMinPricePct: 5 });
    let d = evaluateLadder(newLadder(base, rules), 0.34, 1, rules);
    d = evaluateLadder(d.next, 0.33, 2, rules);
    expect(d.exit?.kind).toBe("floor");
    expect(d.exit?.limitPrice).toBeCloseTo(0.33 * 0.95, 6);
  });
});
