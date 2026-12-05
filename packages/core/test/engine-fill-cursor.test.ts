// packages/core/test/engine-fill-cursor.test.ts
// A new bot's fill cursor starts at its first tick. A venue account with earlier manual
// trading must not raise one alert per historical fill, and must not look those fills up:
// Kalshi 404s old orders, which failed fill reconciliation on every tick (kalshi-pb, 2026-12-05).
import { describe, expect, it, vi } from "vitest";
import { StateKeys, type Fill } from "@quotient-forecasting/cassie-core";
import { buildFixtureEngine } from "./helpers.js";

const fill = (id: string, ts: number): Fill => ({ id, orderId: `order-${id}`, marketRef: "fx-yes-1", outcome: "YES", side: "BUY", size: 1, price: 0.4, ts });

describe("engine fill cursor", () => {
  it("skips the account's fill history on the first tick, then reports later fills", async () => {
    const h = buildFixtureEngine();
    const history = [fill("old-1", Date.now() - 30 * 86_400_000), fill("old-2", Date.now() - 86_400_000)];
    const fills = vi.spyOn(h.venue, "fills").mockImplementation(async (_acct, since) => history.filter((f) => f.ts >= since));

    const before = Date.now();
    await h.engine.tick();
    expect(fills).not.toHaveBeenCalled();
    expect(h.alerter.ofKind("fill")).toHaveLength(0);
    const baseline = Number(await h.state.get(StateKeys.lastFillTs));
    expect(baseline).toBeGreaterThanOrEqual(before);

    history.push(fill("new-1", baseline + 5));
    await h.engine.tick();
    expect(fills).toHaveBeenLastCalledWith(h.account, baseline);
    expect(h.alerter.ofKind("fill").map((a) => a.trade?.orderId)).toEqual(["order-new-1"]);
    expect(Number(await h.state.get(StateKeys.lastFillTs))).toBe(baseline + 6);
  });

  it("keeps an existing cursor, including an explicit zero", async () => {
    const h = buildFixtureEngine();
    await h.state.set(StateKeys.lastFillTs, "0");
    vi.spyOn(h.venue, "fills").mockImplementation(async (_acct, since) => [fill("old-1", 1_000)].filter((f) => f.ts >= since));
    await h.engine.tick();
    expect(h.alerter.ofKind("fill")).toHaveLength(1);
  });
});
