// strategies/underdog-ladder/test/entry.test.ts
// Fee-aware entry targets: the dip target solves the net-edge equation with the venue's taker
// fee, immediate-mode edges are net of the fee, and the fee-less call shapes still work.
import { describe, expect, it } from "vitest";
import { EntrySchema, dipEntryDue, entryTarget, netEdge, priceForNetEdge, takerFee } from "../src/index.js";

const rules = (over: Record<string, unknown> = {}) => EntrySchema.parse({ mode: "dip", dipEdgePp: 10, minEdgePp: 8, ...over });

describe("fee-aware entry edge", () => {
  it("solves the dip target so the edge net of the taker fee equals dipEdgePp", () => {
    const q = 0.60;
    const target = priceForNetEdge(q, 0.10, 0.07);
    expect(target).toBeLessThan(0.50);
    expect(netEdge(q, target, 0.07)).toBeCloseTo(0.10, 9);
    expect(priceForNetEdge(q, 0.10, 0)).toBeCloseTo(0.50, 9);
    expect(takerFee(0.45, 0.07)).toBeCloseTo(0.07 * 0.45 * 0.55, 12);
  });

  it("entryTarget and dipEntryDue accept the fee as a fourth/fifth argument and default to no fee", () => {
    const r = rules();
    expect(entryTarget(0.60, r)).toBe(0.49); // 0.50 capped at underdogMaxPrice − 0.01
    const withFee = entryTarget(0.60, r, 0, 0.07)!;
    expect(withFee).toBeLessThan(0.49);
    expect(netEdge(0.60, withFee, 0.07)).toBeGreaterThanOrEqual(0.10 - 1e-4);
    expect(dipEntryDue({ qSide: 0.60, targetPx: withFee }, withFee, r)).toBe(true);
    expect(dipEntryDue({ qSide: 0.60, targetPx: withFee }, withFee + 0.005, r)).toBe(false);
    // A row's own feeRate drives the recomputed target when none is stored.
    expect(dipEntryDue({ qSide: 0.60, feeRate: 0.07 }, 0.49, r)).toBe(false);
    expect(dipEntryDue({ qSide: 0.60, feeRate: 0 }, 0.49, r)).toBe(true);
  });

  it("rules.takerFeeRate overrides the venue fee, and immediate mode measures the edge net of fees", () => {
    const free = rules({ takerFeeRate: 0 });
    expect(entryTarget(0.60, free, 0, 0.07)).toBe(0.49);
    const imm = rules({ mode: "immediate", minEdgePp: 8 });
    // 0.60 − 0.50 = 10pp gross, but the 7% fee at 0.50 costs 1.75pp → 8.25pp net, still ≥ 8.
    expect(dipEntryDue({ qSide: 0.60 }, 0.50 - 1e-6, imm, 0, 0.07)).toBe(true);
    // At 0.515 the net edge is 6.75pp < 8.
    expect(dipEntryDue({ qSide: 0.60 }, 0.49, imm, 0, 0.30)).toBe(false);
  });
});
