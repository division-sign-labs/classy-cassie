// strategies/proper-bet/test/working-entries.test.ts
// Working entries against newer forecasts and cutoffs: a Q update counts as delivered only on
// the executor's acknowledgment (refused or thrown updates are resent), Q updates name their
// parent (qUpdateFor) and skip filled-out parents, the deadline follows an earlier kickoff,
// working entries stop when a newer forecast or the cutoff takes the market out, stale
// candidates are dropped, and commodity minHoursToClose holds at every evaluation.
import { describe, expect, it } from "vitest";
import { parseMakerEntry } from "@quotient-forecasting/cassie-core";
import { MEMORY_KEYS, ProperBetStrategy } from "../src/index.js";
import { DAY, HOUR, MIN, NOW, cancels, ctxFor, enters, forecast, parent, world } from "./helpers.js";

const NBA = "KXNBAGAME-26DEC04LALDEN-LAL";
const GOV = "KXGOVSHUT-26DEC07-T1";
const WTI = "KXWTI-26DEC04-T60.99";
const OLD_KICKOFF = NOW + 6 * HOUR;

const admitted = (over: Partial<Parameters<typeof parent>[0]> = {}, qTs = NOW - 30 * MIN) => parent({
  id: "pe-1", ref: NBA, outcome: "YES", status: "active", reserved: 6, makerPrice: 0.5, admittedAt: NOW - 30 * MIN,
  provenance: {
    qSource: "strategy", sleeve: "sports", qHeld: 0.6, qTs: new Date(qTs).toISOString(), forecastId: "fc-old", gapPp: 10, limitPrice: 0.5, lotStep: 1,
    takerFeeRate: 0, eventRef: "KXNBAGAME-26DEC04LALDEN", kickoffAt: OLD_KICKOFF,
    makerEntry: { floor: 0.05, scale: 60, targetShares: 12, stepEveryMs: 600_000, stepTicks: 1, repriceMinRestMs: 60_000, deadlineAt: OLD_KICKOFF - 2 * MIN, makerFeeRate: 0, superviseEveryMs: 20_000 },
  },
  ...over,
});

/** The executor summary carries the parent's deadline too. */
const withDeadline = (p: Record<string, unknown>, deadlineAt = OLD_KICKOFF - 2 * MIN) => ({ ...p, deadlineAt, remainingSize: 12 });

describe("proper-bet Q update delivery", () => {
  it("resends a refused Q update while the parent is active, and stops once acknowledged", async () => {
    const w = world({ parents: [withDeadline(admitted())], forecasts: [forecast({ ref: NBA, q: 0.57, id: "fc-new", at: NOW - MIN, kickoffAt: OLD_KICKOFF })] });
    const s = new ProperBetStrategy();
    const [first] = enters(await s.tick(ctxFor(w)));
    expect(first!.provenance).toMatchObject({ qUpdateFor: "pe-1", forecastId: "fc-new" });
    // Refused before it reached the parent (e.g. "supervision deferred (reconcile)").
    await s.onActionResult(ctxFor(w), first!, { placed: false });
    expect(await w.memory.get(MEMORY_KEYS.qSent)).toEqual({});
    w.now += MIN;
    const [again] = enters(await s.tick(ctxFor(w)));
    expect(again!.provenance).toMatchObject({ qUpdateFor: "pe-1", forecastId: "fc-new" });
    await s.onActionResult(ctxFor(w), again!, { placed: false, executionId: "pe-1" });
    expect(await w.memory.get(MEMORY_KEYS.qSent)).toEqual({ "pe-1": "fc-new" });
    w.now += MIN;
    expect(await s.tick(ctxFor(w))).toHaveLength(0);
  });

  it("resends a Q update whose admission threw (onActionResult never called)", async () => {
    const w = world({ parents: [withDeadline(admitted())], forecasts: [forecast({ ref: NBA, q: 0.57, id: "fc-new", at: NOW - MIN, kickoffAt: OLD_KICKOFF })] });
    const s = new ProperBetStrategy();
    expect(enters(await s.tick(ctxFor(w)))).toHaveLength(1);
    w.now += MIN;
    expect(enters(await s.tick(ctxFor(w))).map((e) => e.provenance?.forecastId)).toEqual(["fc-new"]);
  });

  it("does not count an answer naming another parent as delivery, and a refusal clears an earlier record", async () => {
    const w = world({ parents: [withDeadline(admitted())], forecasts: [forecast({ ref: NBA, q: 0.57, id: "fc-a", at: NOW - 2 * MIN, kickoffAt: OLD_KICKOFF })] });
    const s = new ProperBetStrategy();
    const [a] = enters(await s.tick(ctxFor(w)));
    await s.onActionResult(ctxFor(w), a!, { placed: false, executionId: "pe-other" });
    expect(await w.memory.get(MEMORY_KEYS.qSent)).toEqual({});
    await s.onActionResult(ctxFor(w), a!, { placed: false, executionId: "pe-1" });
    expect(await w.memory.get(MEMORY_KEYS.qSent)).toEqual({ "pe-1": "fc-a" });
    // A newer forecast's update is refused: the record clears and the update is resent.
    w.now += MIN;
    w.forecasts.push(forecast({ ref: NBA, q: 0.58, id: "fc-b", at: w.now - 10_000, kickoffAt: OLD_KICKOFF }));
    const [b] = enters(await s.tick(ctxFor(w)));
    expect(b!.provenance).toMatchObject({ forecastId: "fc-b", qUpdateFor: "pe-1" });
    await s.onActionResult(ctxFor(w), b!, { placed: false });
    expect(await w.memory.get(MEMORY_KEYS.qSent)).toEqual({});
    w.now += MIN;
    expect(enters(await s.tick(ctxFor(w))).map((e) => e.provenance?.forecastId)).toEqual(["fc-b"]);
  });

  it("a refused Q update leaves another market's pending entry alone", async () => {
    const w = world({
      markets: { [GOV]: { yesBid: 0.50, yesAsk: 0.52 } }, parents: [withDeadline(admitted())],
      forecasts: [forecast({ ref: NBA, q: 0.57, id: "fc-new", at: NOW - MIN, kickoffAt: OLD_KICKOFF }), forecast({ ref: GOV, q: 0.6, kind: "politics" })],
    });
    const s = new ProperBetStrategy();
    const es = enters(await s.tick(ctxFor(w)));
    const update = es.find((e) => e.marketRef === NBA)!;
    expect(es.find((e) => e.marketRef === GOV)!.provenance?.qUpdateFor).toBeUndefined();
    await s.onActionResult(ctxFor(w), update, { placed: false });
    expect(await w.memory.get(MEMORY_KEYS.pendingEntries)).toHaveProperty(GOV);
  });

  it("skips a Q update for a parent that is already fully filled, but updates a partial fill", async () => {
    const fc = forecast({ ref: NBA, q: 0.57, id: "fc-new", at: NOW - MIN, kickoffAt: OLD_KICKOFF });
    const full = world({ parents: [{ ...withDeadline(admitted({ filledSize: 12 })), remainingSize: 0 }], forecasts: [fc] });
    expect(await new ProperBetStrategy().tick(ctxFor(full))).toHaveLength(0);
    const partial = world({ parents: [{ ...withDeadline(admitted({ filledSize: 4 })), remainingSize: 8 }], forecasts: [fc] });
    expect(enters(await new ProperBetStrategy().tick(ctxFor(partial)))).toHaveLength(1);
  });
});

describe("proper-bet Q update deadline", () => {
  it("shortens the deadline to the newer forecast's earlier kickoff − 2 min", async () => {
    const newKickoff = NOW + 3 * HOUR;
    const w = world({ parents: [withDeadline(admitted())], forecasts: [forecast({ ref: NBA, q: 0.58, id: "fc-new", at: NOW - MIN, kickoffAt: newKickoff })] });
    const [e] = enters(await new ProperBetStrategy().tick(ctxFor(w)));
    expect(parseMakerEntry(e!.provenance)!.deadlineAt).toBe(newKickoff - 2 * MIN);
  });

  it("keeps the admitted deadline when the newer kickoff is later", async () => {
    const w = world({ parents: [withDeadline(admitted())], forecasts: [forecast({ ref: NBA, q: 0.58, id: "fc-new", at: NOW - MIN, kickoffAt: OLD_KICKOFF + 3 * HOUR })] });
    const [e] = enters(await new ProperBetStrategy().tick(ctxFor(w)));
    expect(parseMakerEntry(e!.provenance)!.deadlineAt).toBe(OLD_KICKOFF - 2 * MIN);
  });

  it("cancels instead when the newer cutoff is under a minute away", async () => {
    const w = world({ parents: [withDeadline(admitted())], forecasts: [forecast({ ref: NBA, q: 0.58, id: "fc-new", at: NOW - MIN, kickoffAt: NOW + 2 * MIN + 30_000 })] });
    const actions = await new ProperBetStrategy().tick(ctxFor(w));
    expect(enters(actions)).toHaveLength(0);
    expect(cancels(actions)).toEqual([{ kind: "cancel", orderId: "pe-1", marketRef: NBA, reason: "newer forecast's cutoff is under a minute away" }]);
  });

  it("cancels the working entry at the new cutoff after a Q update moved kickoff earlier", async () => {
    const newKickoff = NOW + 2 * HOUR;
    const w = world({ parents: [withDeadline(admitted())], forecasts: [forecast({ ref: NBA, q: 0.60, id: "fc-new", at: NOW - MIN, kickoffAt: newKickoff })] });
    const s = new ProperBetStrategy();
    const [e] = enters(await s.tick(ctxFor(w)));
    await s.onActionResult(ctxFor(w), e!, { placed: false, executionId: "pe-1" });
    // The executor took Q and forecast id from the update; the parent is still working at the cutoff.
    w.parents = [withDeadline(admitted({ provenance: { ...(e!.provenance as Record<string, unknown>) } }))];
    w.now = newKickoff - 2 * MIN;
    const actions = await s.tick(ctxFor(w));
    expect(cancels(actions)).toEqual([{ kind: "cancel", orderId: "pe-1", marketRef: NBA, reason: `cutoff ${new Date(newKickoff - 2 * MIN).toISOString()} passed` }]);
    expect(await w.memory.get<Record<string, unknown>>(MEMORY_KEYS.candidates)).toEqual({});
  });
});

describe("proper-bet stops at the cutoff and on newer forecasts", () => {
  it("cancels an active parent when its candidate reaches the cutoff, resends while it stays active, then forgets the stop", async () => {
    const w = world({ parents: [withDeadline(admitted({ provenance: { ...(admitted().provenance as Record<string, unknown>), forecastId: "fc-1" } }))],
      forecasts: [forecast({ ref: NBA, q: 0.60, id: "fc-1", at: NOW - 30 * MIN, kickoffAt: OLD_KICKOFF })] });
    const s = new ProperBetStrategy();
    expect(await s.tick(ctxFor(w))).toHaveLength(0);
    w.now = OLD_KICKOFF - 2 * MIN;
    expect(cancels(await s.tick(ctxFor(w)))).toHaveLength(1);
    w.now += 20_000;
    expect(cancels(await s.tick(ctxFor(w)))).toHaveLength(1);
    w.parents = [{ ...(w.parents[0] as Record<string, unknown>), status: "canceling" }];
    w.now += 20_000;
    expect(await s.tick(ctxFor(w))).toHaveLength(0);
    expect(await w.memory.get(MEMORY_KEYS.stops)).toEqual({});
  });

  it("does not record a stop at the cutoff when nothing works the market", async () => {
    const w = world({ markets: { [NBA]: { yesBid: 0.58, yesAsk: 0.60 } }, forecasts: [forecast({ ref: NBA, q: 0.60, id: "fc-1", at: NOW - MIN, kickoffAt: NOW + HOUR })] });
    const s = new ProperBetStrategy();
    expect(await s.tick(ctxFor(w))).toHaveLength(0);
    w.now = NOW + HOUR;
    expect(await s.tick(ctxFor(w))).toHaveLength(0);
    expect(await w.memory.get(MEMORY_KEYS.stops)).toEqual({});
  });

  it("a newer forecast past its cutoff cancels the working entry and drops the stale candidate", async () => {
    const w = world({ parents: [withDeadline(admitted())], forecasts: [forecast({ ref: NBA, q: 0.60, id: "fc-old", at: NOW - 30 * MIN, kickoffAt: OLD_KICKOFF })] });
    const s = new ProperBetStrategy();
    expect(await s.tick(ctxFor(w))).toHaveLength(0);
    // The game was moved up and already started.
    w.now = NOW + 10 * MIN;
    w.forecasts.push(forecast({ ref: NBA, q: 0.60, id: "fc-new", at: w.now - MIN, kickoffAt: NOW + 5 * MIN }));
    const actions = await s.tick(ctxFor(w));
    expect(enters(actions)).toHaveLength(0);
    expect(cancels(actions)).toEqual([{ kind: "cancel", orderId: "pe-1", marketRef: NBA, reason: "newer forecast fc-new: past-cutoff" }]);
    expect(await w.memory.get<Record<string, unknown>>(MEMORY_KEYS.candidates)).toEqual({});
    expect(await w.memory.get<Record<string, unknown>>(MEMORY_KEYS.lastEvaluatedAt)).not.toHaveProperty(NBA);
  });

  it("a newer forecast past its cutoff leaves no stale candidate to admit during the game", async () => {
    const w = world({ markets: { [NBA]: { yesBid: 0.58, yesAsk: 0.60 } }, forecasts: [forecast({ ref: NBA, q: 0.60, id: "f1", at: NOW - MIN, kickoffAt: NOW + 10 * HOUR })] });
    const s = new ProperBetStrategy();
    expect(enters(await s.tick(ctxFor(w)))).toHaveLength(0); // 2pp: no bet
    w.now = NOW + 2 * HOUR + 5 * MIN;
    w.forecasts.push(forecast({ ref: NBA, q: 0.60, id: "f2", at: w.now - MIN, kickoffAt: NOW + 2 * HOUR }));
    w.markets[NBA] = { yesBid: 0.45, yesAsk: 0.47 }; // in-play price
    expect(enters(await s.tick(ctxFor(w)))).toHaveLength(0);
    w.now += 10 * MIN;
    expect(enters(await s.tick(ctxFor(w)))).toHaveLength(0);
  });

  it("a closed newer forecast stops a working entry", async () => {
    const closed = world({ parents: [withDeadline(admitted())], forecasts: [forecast({ ref: NBA, q: 0.60, id: "fc-closed", at: NOW - MIN, closed: true })] });
    expect(cancels(await new ProperBetStrategy().tick(ctxFor(closed)))).toEqual([{ kind: "cancel", orderId: "pe-1", marketRef: NBA, reason: "newer forecast fc-closed: closed" }]);
  });

  it("beyond-window and near-close newer forecasts update a working entry's Q instead of stopping it", async () => {
    const later = world({ parents: [withDeadline(admitted())], forecasts: [forecast({ ref: NBA, q: 0.60, id: "fc-far", at: NOW - MIN, kickoffAt: NOW + 6 * DAY })] });
    const farActions = await new ProperBetStrategy().tick(ctxFor(later));
    expect(cancels(farActions)).toEqual([]);
    expect(enters(farActions).map((a) => [a.marketRef, a.provenance?.forecastId, a.provenance?.qUpdateFor])).toEqual([[NBA, "fc-far", "pe-1"]]);
    const wti = parent({ id: "pe-w", ref: WTI, status: "active", admittedAt: NOW - HOUR, provenance: { qTs: new Date(NOW - HOUR).toISOString(), forecastId: "w0", limitPrice: 0.5 } });
    const near = world({ parents: [wti], forecasts: [forecast({ ref: WTI, q: 0.60, id: "fc-near", kind: "commodity", at: NOW - MIN, closesAt: NOW + 90 * MIN })] });
    expect(cancels(await new ProperBetStrategy().tick(ctxFor(near)))).toEqual([]);
  });

  it("a beyond-window forecast never starts a new entry", async () => {
    const w = world({ forecasts: [forecast({ ref: NBA, q: 0.60, id: "fc-far", at: NOW - MIN, kickoffAt: NOW + 6 * DAY })] });
    expect(enters(await new ProperBetStrategy().tick(ctxFor(w)))).toHaveLength(0);
  });

  it("ignores an ending forecast older than the market's current Q or the parent's Q", async () => {
    // Read-back: an old beyond-window row, then the newer row the parent was admitted on.
    const parentQ = NOW - 20 * MIN;
    const w = world({
      parents: [withDeadline(admitted({ provenance: { ...(admitted().provenance as Record<string, unknown>), forecastId: "fc-new", qTs: new Date(parentQ).toISOString() } }))],
      forecasts: [
        forecast({ ref: NBA, q: 0.60, id: "fc-stale", at: NOW - 3 * HOUR, kickoffAt: NOW + 6 * DAY }),
        forecast({ ref: NBA, q: 0.60, id: "fc-new", at: parentQ, kickoffAt: OLD_KICKOFF }),
      ],
    });
    const s = new ProperBetStrategy();
    expect(await s.tick(ctxFor(w))).toHaveLength(0);
    expect(await w.memory.get<Record<string, { forecastId: string }>>(MEMORY_KEYS.candidates)).toMatchObject({ [NBA]: { forecastId: "fc-new" } });
    // A late-committed row older than the current Q, already past its cutoff, arrives on a later poll.
    w.now += MIN;
    w.forecasts.push(forecast({ ref: NBA, q: 0.60, id: "fc-late", at: parentQ - MIN, kickoffAt: NOW - HOUR }));
    expect(await s.tick(ctxFor(w))).toHaveLength(0);
    expect(await w.memory.get<Record<string, { forecastId: string }>>(MEMORY_KEYS.candidates)).toMatchObject({ [NBA]: { forecastId: "fc-new" } });
    expect(await w.memory.get(MEMORY_KEYS.stops)).toEqual({});
  });

  it("dry run reports a stop once", async () => {
    const w = world({ parents: [withDeadline(admitted())], forecasts: [forecast({ ref: NBA, q: 0.60, id: "fc-closed", at: NOW - MIN, closed: true })] });
    const s = new ProperBetStrategy();
    expect(await s.tick(ctxFor(w, { dryRun: true }))).toEqual([]);
    w.now += MIN;
    await s.tick(ctxFor(w, { dryRun: true }));
    expect(w.info.filter((l) => l.startsWith(`dry run: would cancel YES ${NBA}`))).toHaveLength(1);
  });
});

describe("proper-bet commodity minHoursToClose", () => {
  it("is checked at every evaluation, not only at ingest", async () => {
    const book = { volume24h: 50_000, yesAskSizes: [2000, 2000] as [number, number], noAskSizes: [2000, 2000] as [number, number] };
    const w = world({ markets: { [WTI]: { yesBid: 0.47, yesAsk: 0.49, ...book } },
      forecasts: [forecast({ ref: WTI, q: 0.50, id: "w1", kind: "commodity", at: NOW - MIN, closesAt: NOW + 3 * HOUR })] });
    const s = new ProperBetStrategy();
    expect(enters(await s.tick(ctxFor(w)))).toHaveLength(0); // 1pp at the ask: no bet
    w.markets[WTI] = { yesBid: 0.42, yesAsk: 0.44, ...book }; // 6pp at the ask now
    w.now = NOW + 50 * MIN; // close 2 h 10 min away: still inside the rule
    expect(enters(await s.tick(ctxFor(w)))).toHaveLength(1);
    const v = world({ markets: { [WTI]: { yesBid: 0.47, yesAsk: 0.49, ...book } },
      forecasts: [forecast({ ref: WTI, q: 0.50, id: "w1", kind: "commodity", at: NOW - MIN, closesAt: NOW + 3 * HOUR })] });
    const s2 = new ProperBetStrategy();
    expect(enters(await s2.tick(ctxFor(v)))).toHaveLength(0);
    v.markets[WTI] = { yesBid: 0.42, yesAsk: 0.44, ...book };
    v.now = NOW + 90 * MIN; // close 1.5 h away, under minHoursToClose = 2
    expect(enters(await s2.tick(ctxFor(v)))).toHaveLength(0);
  });
});
