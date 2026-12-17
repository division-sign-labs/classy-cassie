// strategies/proper-bet/test/strategy.test.ts
// Full proper-bet ticks against a fake feed, venue, memory and executor snapshot: side and gap
// at the bid, sizing and caps, the 5-day window and cutoffs, topic and series filters, the
// liquidity gate, one bet per event, commodity rungs and the 40% cap, re-admission rules,
// working-entry Q updates, dry run, and pending-entry dedupe.
import { describe, expect, it } from "vitest";
import { VENUE_FORBIDDEN_REASON, parseMakerEntry } from "@quotient-forecasting/cassie-core";
import { MEMORY_KEYS, ProperBetStrategy } from "../src/index.js";
import { DAY, HOUR, MIN, NOW, MemoryMap, cancels, ctxFor, enters, forecast, parent, position, world, type Mkt } from "./helpers.js";

const NBA_LAL = "KXNBAGAME-26DEC04LALDEN-LAL";
const NBA_DEN = "KXNBAGAME-26DEC04LALDEN-DEN";
const GOV = "KXGOVSHUT-26DEC07-T1";

describe("proper-bet qualification at the ask (default)", () => {
  it("buys YES at the YES ask when q − ask beats bid − q, sized 2·k·(q − ask) with k = 0.12 × equity", async () => {
    const w = world({ markets: { [NBA_LAL]: { yesBid: 0.50, yesAsk: 0.52 } }, forecasts: [forecast({ ref: NBA_LAL, q: 0.62, id: "fc-1" })] });
    const actions = await new ProperBetStrategy().tick(ctxFor(w));
    const [e] = enters(actions);
    expect(enters(actions)).toHaveLength(1);
    // 12 × (0.52 + 0.07 × 0.52 × 0.48) = 6.4497 → 6.45
    expect(e).toMatchObject({ marketRef: NBA_LAL, side: "YES", limitPrice: 0.52, notional: 6.45 });
    expect(e!.provenance).toMatchObject({ qSource: "strategy", sleeve: "sports", qHeld: 0.62, forecastId: "fc-1", gapPp: 10, takerFeeRate: 0.07, limitPrice: 0.52 });
    expect(parseMakerEntry(e!.provenance)).toEqual({
      floor: 0.05, scale: 60, targetShares: 12, stepEveryMs: 10 * MIN, stepTicks: 1, repriceMinRestMs: 60_000,
      deadlineAt: NOW + 6 * HOUR - 120_000, makerFeeRate: 0.07, take: true, superviseEveryMs: 20_000,
    });
    expect(w.info.some((l) => l.startsWith(`entry YES ${NBA_LAL}: q=0.620 vs ask 0.52`) && l.includes("12 shares"))).toBe(true);
  });

  it("buys NO at 1 − yesBid when Q thinks NO is cheap", async () => {
    const w = world({ markets: { [NBA_LAL]: { yesBid: 0.40, yesAsk: 0.42 } }, forecasts: [forecast({ ref: NBA_LAL, q: 0.30 })] });
    const [e] = enters(await new ProperBetStrategy().tick(ctxFor(w)));
    expect(e).toMatchObject({ side: "NO", limitPrice: 0.6 });
    expect(e!.provenance).toMatchObject({ qHeld: 0.7, gapPp: 10 });
    expect(parseMakerEntry(e!.provenance)!.targetShares).toBe(12); // floor(60 × 2 × 0.10)
    expect(w.bookCalls).toEqual([`${NBA_LAL}:NO`]);
  });

  // kalshi-pb, 2026-12-05: Columbus at q 0.40 with the YES book 0.35/0.38 rested a bid at
  // 0.35. Measured at the ask the gap is 2pp, so there is no bet; at q 0.43 it buys at 0.38.
  it("measures the gap at the ask: 5pp under Q buys at the ask; 2pp and 4pp do not", async () => {
    const CBJ = "KXNHLGAME-26DEC07CBJTB-CBJ";
    const at = (q: number) => world({ markets: { [CBJ]: { yesBid: 0.35, yesAsk: 0.38 } }, forecasts: [forecast({ ref: CBJ, q })] });
    expect(enters(await new ProperBetStrategy().tick(ctxFor(at(0.40))))).toHaveLength(0);
    expect(enters(await new ProperBetStrategy().tick(ctxFor(at(0.42))))).toHaveLength(0);
    const [e] = enters(await new ProperBetStrategy().tick(ctxFor(at(0.43))));
    expect(e).toMatchObject({ marketRef: CBJ, side: "YES", limitPrice: 0.38 });
    expect(parseMakerEntry(e!.provenance)).toMatchObject({ targetShares: 6, take: true });
  });

  it("follows the bankroll: k = 60 at $500 and 120 at $1000", async () => {
    const mk = (equity: number) => world({ equity, markets: { [NBA_LAL]: { yesBid: 0.50, yesAsk: 0.52 } }, forecasts: [forecast({ ref: NBA_LAL, q: 0.62 })] });
    const small = enters(await new ProperBetStrategy().tick(ctxFor(mk(500))))[0]!;
    const big = enters(await new ProperBetStrategy().tick(ctxFor(mk(1000))))[0]!;
    expect(parseMakerEntry(small.provenance)).toMatchObject({ scale: 60, targetShares: 12 });
    expect(parseMakerEntry(big.provenance)).toMatchObject({ scale: 120, targetShares: 24 });
    expect(big.notional).toBe(12.9); // 24 × 0.537472 = 12.8993
  });

  it("caps one bet at maxBetPct of equity on shares × price", async () => {
    // gap 0.30 → floor(60 × 0.6) = 36 shares; 3% of $500 = $15 at 0.62 → 24 shares.
    const w = world({ markets: { [NBA_LAL]: { yesBid: 0.60, yesAsk: 0.62 } }, forecasts: [forecast({ ref: NBA_LAL, q: 0.92 })] });
    const e = enters(await new ProperBetStrategy().tick(ctxFor(w)))[0]!;
    expect(parseMakerEntry(e.provenance)!.targetShares).toBe(24);
    expect(e.notional).toBe(15.28); // 24 × (0.62 + 0.07 × 0.62 × 0.38) = 15.2758
  });

  it("uses 0.01 lots where Kalshi fractional trading is on", async () => {
    const w = world({ markets: { [NBA_LAL]: { yesBid: 0.50, yesAsk: 0.52, fractional: true } }, forecasts: [forecast({ ref: NBA_LAL, q: 0.625 })] });
    const e = enters(await new ProperBetStrategy().tick(ctxFor(w)))[0]!;
    expect(parseMakerEntry(e.provenance)!.targetShares).toBeCloseTo(12.6, 9);
    expect(e.provenance!.lotStep).toBe(0.01);
    const whole = world({ markets: { [NBA_LAL]: { yesBid: 0.50, yesAsk: 0.52 } }, forecasts: [forecast({ ref: NBA_LAL, q: 0.625 })] });
    expect(parseMakerEntry(enters(await new ProperBetStrategy().tick(ctxFor(whole)))[0]!.provenance)!.targetShares).toBe(12);
  });

  it("reserves the taker fee, 0.07 × the series multiplier, and 0.07 when the fee read fails; caches per series", async () => {
    const w = world({
      markets: { [NBA_LAL]: { yesBid: 0.50, yesAsk: 0.52 }, [GOV]: { yesBid: 0.50, yesAsk: 0.52 } },
      forecasts: [forecast({ ref: NBA_LAL, q: 0.62 }), forecast({ ref: GOV, q: 0.62, kind: "politics" })],
      fees: { KXNBAGAME: { feeType: "quadratic_with_maker_fees", feeMultiplier: 0.5 }, KXGOVSHUT: new Error("timeout") },
    });
    const s = new ProperBetStrategy();
    const es = enters(await s.tick(ctxFor(w)));
    const nba = es.find((e) => e.marketRef === NBA_LAL)!;
    const gov = es.find((e) => e.marketRef === GOV)!;
    // 12 × (0.52 + 0.035 × 0.52 × 0.48) = 6.3448 → 6.35
    expect(nba.notional).toBe(6.35);
    expect(nba.provenance).toMatchObject({ takerFeeRate: 0.035 });
    expect(parseMakerEntry(nba.provenance)!.makerFeeRate).toBe(0.035);
    expect(gov.provenance).toMatchObject({ takerFeeRate: 0.07 });
    const NBA2 = "KXNBAGAME-26DEC04BOSNYK-BOS";
    w.markets[NBA2] = { yesBid: 0.50, yesAsk: 0.52 };
    w.forecasts.push(forecast({ ref: NBA2, q: 0.62, at: NOW }));
    w.now = NOW + MIN;
    await s.tick(ctxFor(w));
    expect(w.feeCalls.filter((x) => x === "KXNBAGAME")).toHaveLength(1);
    expect(w.feeCalls.filter((x) => x === "KXGOVSHUT")).toHaveLength(1);
  });
});

describe("proper-bet qualification at the bid (order.entryAt \"bid\")", () => {
  const BID = { order: { entryAt: "bid" } };
  it("buys YES at the YES bid when q − bid beats ask − q, sized 2·k·gap with k = 0.12 × equity", async () => {
    const w = world({ markets: { [NBA_LAL]: { yesBid: 0.50, yesAsk: 0.52 } }, forecasts: [forecast({ ref: NBA_LAL, q: 0.60, id: "fc-1" })] });
    const actions = await new ProperBetStrategy().tick(ctxFor(w, BID));
    const [e] = enters(actions);
    expect(enters(actions)).toHaveLength(1);
    expect(e).toMatchObject({ marketRef: NBA_LAL, side: "YES", limitPrice: 0.5, notional: 6 });
    expect(e!.provenance).toMatchObject({ qSource: "strategy", sleeve: "sports", qHeld: 0.6, forecastId: "fc-1", gapPp: 10, takerFeeRate: 0, limitPrice: 0.5, eventRef: "KXNBAGAME-26DEC04LALDEN" });
    expect(e!.provenance!.qTs).toBe(new Date(NOW - 10 * MIN).toISOString());
    const maker = parseMakerEntry(e!.provenance);
    expect(maker).toEqual({
      floor: 0.05, scale: 60, targetShares: 12, stepEveryMs: 10 * MIN, stepTicks: 1, repriceMinRestMs: 60_000,
      deadlineAt: NOW + 6 * HOUR - 120_000, makerFeeRate: 0, take: false, superviseEveryMs: 20_000,
    });
    // One structured log line per emitted entry.
    expect(w.info.some((l) => l.startsWith(`entry YES ${NBA_LAL}`) && l.includes("fc-1") && l.includes("12 shares"))).toBe(true);
  });

  it("buys NO at 1 − yesAsk when Q thinks NO is cheap", async () => {
    const w = world({ markets: { [NBA_LAL]: { yesBid: 0.40, yesAsk: 0.42 } }, forecasts: [forecast({ ref: NBA_LAL, q: 0.30 })] });
    const [e] = enters(await new ProperBetStrategy().tick(ctxFor(w, BID)));
    expect(e).toMatchObject({ side: "NO", limitPrice: 0.58 });
    expect(e!.provenance).toMatchObject({ qHeld: 0.7, gapPp: 12 });
    expect(parseMakerEntry(e!.provenance)!.targetShares).toBe(14); // floor(60 × 2 × 0.12)
    expect(w.bookCalls).toEqual([`${NBA_LAL}:NO`]);
  });

  it("measures the gap at the bid: 5pp over the bid qualifies even when the ask is 3pp under Q; 4pp does not", async () => {
    const at5 = world({ markets: { [NBA_LAL]: { yesBid: 0.50, yesAsk: 0.52 } }, forecasts: [forecast({ ref: NBA_LAL, q: 0.55 })] });
    expect(enters(await new ProperBetStrategy().tick(ctxFor(at5, BID)))).toHaveLength(1);
    const at4 = world({ markets: { [NBA_LAL]: { yesBid: 0.50, yesAsk: 0.52 } }, forecasts: [forecast({ ref: NBA_LAL, q: 0.54 })] });
    expect(enters(await new ProperBetStrategy().tick(ctxFor(at4, BID)))).toHaveLength(0);
  });

  it("follows the bankroll: k = 60 at $500 and 120 at $1000", async () => {
    const mk = (equity: number) => world({ equity, markets: { [NBA_LAL]: { yesBid: 0.50, yesAsk: 0.52 } }, forecasts: [forecast({ ref: NBA_LAL, q: 0.60 })] });
    const small = enters(await new ProperBetStrategy().tick(ctxFor(mk(500), BID)))[0]!;
    const big = enters(await new ProperBetStrategy().tick(ctxFor(mk(1000), BID)))[0]!;
    expect(parseMakerEntry(small.provenance)).toMatchObject({ scale: 60, targetShares: 12 });
    expect(parseMakerEntry(big.provenance)).toMatchObject({ scale: 120, targetShares: 24 });
    expect(big.notional).toBe(12);
  });

  it("caps one bet at maxBetPct of equity on shares × price", async () => {
    // gap 0.30 → floor(60 × 0.6) = 36 shares; 3% of $500 = $15 at 0.60 → 25 shares.
    const w = world({ markets: { [NBA_LAL]: { yesBid: 0.60, yesAsk: 0.62 } }, forecasts: [forecast({ ref: NBA_LAL, q: 0.90 })] });
    const e = enters(await new ProperBetStrategy().tick(ctxFor(w, BID)))[0]!;
    expect(parseMakerEntry(e.provenance)!.targetShares).toBe(25);
    expect(e.notional).toBe(15);
  });

  it("uses 0.01 lots where Kalshi fractional trading is on", async () => {
    const w = world({ markets: { [NBA_LAL]: { yesBid: 0.50, yesAsk: 0.52, fractional: true } }, forecasts: [forecast({ ref: NBA_LAL, q: 0.605 })] });
    const e = enters(await new ProperBetStrategy().tick(ctxFor(w, BID)))[0]!;
    expect(parseMakerEntry(e.provenance)!.targetShares).toBeCloseTo(12.6, 9);
    expect(e.provenance!.lotStep).toBe(0.01);
    const whole = world({ markets: { [NBA_LAL]: { yesBid: 0.50, yesAsk: 0.52 } }, forecasts: [forecast({ ref: NBA_LAL, q: 0.605 })] });
    expect(parseMakerEntry(enters(await new ProperBetStrategy().tick(ctxFor(whole, BID)))[0]!.provenance)!.targetShares).toBe(12);
  });

  it("reserves the maker fee on maker-fee series and the conservative rate when the fee read fails; caches per series", async () => {
    const w = world({
      markets: { [NBA_LAL]: { yesBid: 0.50, yesAsk: 0.52 }, [GOV]: { yesBid: 0.50, yesAsk: 0.52 } },
      forecasts: [forecast({ ref: NBA_LAL, q: 0.60 }), forecast({ ref: GOV, q: 0.60, kind: "politics" })],
      fees: { KXNBAGAME: { feeType: "quadratic_with_maker_fees", feeMultiplier: 1 }, KXGOVSHUT: new Error("timeout") },
    });
    const s = new ProperBetStrategy();
    const es = enters(await s.tick(ctxFor(w, BID)));
    const nba = es.find((e) => e.marketRef === NBA_LAL)!;
    const gov = es.find((e) => e.marketRef === GOV)!;
    // 12 × (0.50 + 0.0175 × 0.25) = 6.0525 → 6.06
    expect(nba.notional).toBe(6.06);
    expect(nba.provenance).toMatchObject({ takerFeeRate: 0.0175 });
    expect(parseMakerEntry(nba.provenance)!.makerFeeRate).toBe(0.0175);
    expect(gov.provenance).toMatchObject({ takerFeeRate: 0.0175 });
    // A later bet in the same series reuses the cached rate; the failed series is read again.
    const NBA2 = "KXNBAGAME-26DEC04BOSNYK-BOS";
    w.markets[NBA2] = { yesBid: 0.50, yesAsk: 0.52 };
    w.forecasts.push(forecast({ ref: NBA2, q: 0.60, at: NOW }));
    w.now = NOW + MIN;
    await s.tick(ctxFor(w, BID));
    expect(w.feeCalls.filter((x) => x === "KXNBAGAME")).toHaveLength(1);
    expect(w.feeCalls.filter((x) => x === "KXGOVSHUT")).toHaveLength(1);
  });
});

describe("proper-bet universe", () => {
  it("applies a narrower sports list to saved and new forecasts without selling positions", async () => {
    const college = "KXNCAAMBGAME-26DEC04AAABBB-AAA";
    const quote = { yesBid: 0.50, yesAsk: 0.52 };
    const w = world({
      markets: { [NBA_LAL]: quote, [NBA_DEN]: quote, [college]: quote, [GOV]: quote },
      forecasts: [forecast({ ref: NBA_LAL, q: 0.53 })],
    });
    await new ProperBetStrategy().tick(ctxFor(w));
    expect(w.memory.store.get(MEMORY_KEYS.candidates)).toHaveProperty(NBA_LAL);
    w.now += 10 * MIN;
    w.markets[NBA_LAL] = { yesBid: 0.40, yesAsk: 0.42 };
    w.forecasts = [
      forecast({ ref: NBA_DEN, q: 0.65, series: "KXNCAAMBGAME", at: w.now }),
      forecast({ ref: college, q: 0.65, league: "cbb", at: w.now }),
      forecast({ ref: GOV, q: 0.65, kind: "politics", at: w.now }),
    ];
    w.positions = [position("KXNBAGAME-26DEC04BOSNYK-BOS", 3, 0.45)];
    const actions = await new ProperBetStrategy().tick(ctxFor(w, { sportsSeries: ["KXNCAAMBGAME"] }));
    expect(actions).toHaveLength(2);
    expect(enters(actions).map(a => a.marketRef).sort()).toEqual([college, GOV].sort());
    expect(w.memory.store.get(MEMORY_KEYS.candidates)).not.toHaveProperty(NBA_LAL);
    expect(w.memory.store.get(MEMORY_KEYS.candidates)).not.toHaveProperty(NBA_DEN);
  });

  it("cancels only working buys in a disabled league even without a cached forecast", async () => {
    const w = world({ parents: [
      parent({ ref: NBA_LAL, provenance: { sleeve: "sports" } }),
      parent({ ref: NBA_DEN, side: "SELL", provenance: { sleeve: "sports" } }),
      parent({ ref: "KXNCAAMBGAME-26DEC04AAABBB-AAA", provenance: { sleeve: "sports" } }),
    ] });
    const actions = await new ProperBetStrategy().tick(ctxFor(w, { sportsSeries: ["KXNCAAMBGAME"] }));
    expect(actions).toEqual([expect.objectContaining({ kind: "cancel", marketRef: NBA_LAL })]);
  });

  it("keeps markets that start within 5 days and before their cutoff", async () => {
    const refs = {
      in4d: "KXNBAGAME-26DEC08AAABBB-AAA", in6d: "KXNBAGAME-26DEC10CCCDDD-CCC", in90s: "KXNBAGAME-26DEC04EEEFFF-EEE",
      pol6d: "KXGOVSHUT-26DEC10-T1", pol30m: "KXGOVSHUT-26DEC04-T1", pol4d: "KXGOVSHUT-26DEC08-T1", noKick: "KXNBAGAME-26DEC05GGGHHH-GGG",
    };
    const markets = Object.fromEntries(Object.values(refs).map((r) => [r, { yesBid: 0.50, yesAsk: 0.52 }]));
    const w = world({
      markets,
      forecasts: [
        forecast({ ref: refs.in4d, q: 0.6, kickoffAt: NOW + 4 * DAY }),
        forecast({ ref: refs.in6d, q: 0.6, kickoffAt: NOW + 6 * DAY }),
        forecast({ ref: refs.in90s, q: 0.6, kickoffAt: NOW + 90_000 }),
        forecast({ ref: refs.noKick, q: 0.6, noKickoff: true }),
        forecast({ ref: refs.pol6d, q: 0.6, kind: "politics", closesAt: NOW + 6 * DAY }),
        forecast({ ref: refs.pol30m, q: 0.6, kind: "politics", closesAt: NOW + 30 * MIN }),
        forecast({ ref: refs.pol4d, q: 0.6, kind: "politics", closesAt: NOW + 4 * DAY }),
      ],
    });
    const es = enters(await new ProperBetStrategy().tick(ctxFor(w)));
    expect(es.map((e) => e.marketRef).sort()).toEqual([refs.pol4d, refs.in4d].sort());
    // Deadline: the earlier of 24 h and the cutoff (close − 60 min for non-sports).
    const pol = es.find((e) => e.marketRef === refs.pol4d)!;
    expect(parseMakerEntry(pol.provenance)!.deadlineAt).toBe(NOW + 24 * HOUR);
  });

  it("ends the order at kickoff − 2 min or close − 60 min, and skips an entry with under a minute left", async () => {
    const kick = "KXNBAGAME-26DEC04AAABBB-AAA";
    const close = "KXGOVSHUT-26DEC04-T2";
    const w = world({
      markets: { [kick]: { yesBid: 0.50, yesAsk: 0.52 }, [close]: { yesBid: 0.50, yesAsk: 0.52 } },
      forecasts: [forecast({ ref: kick, q: 0.6, kickoffAt: NOW + 3 * HOUR }), forecast({ ref: close, q: 0.6, kind: "politics", closesAt: NOW + 2 * HOUR })],
    });
    const es = enters(await new ProperBetStrategy().tick(ctxFor(w)));
    expect(parseMakerEntry(es.find((e) => e.marketRef === kick)!.provenance)!.deadlineAt).toBe(NOW + 3 * HOUR - 120_000);
    expect(parseMakerEntry(es.find((e) => e.marketRef === close)!.provenance)!.deadlineAt).toBe(NOW + HOUR);

    const late = world({ markets: { [kick]: { yesBid: 0.50, yesAsk: 0.52 } }, forecasts: [forecast({ ref: kick, q: 0.6, kickoffAt: NOW + 150_000 })] });
    expect(enters(await new ProperBetStrategy().tick(ctxFor(late)))).toHaveLength(0);
  });

  it("filters by topic, series and record", async () => {
    const r = {
      nba: NBA_LAL, cfb: "KXNCAAFGAME-26DEC05AAABBB-AAA", pol: GOV, econ: "KXCPI-26DEC-T3.0", silver: "KXSILVERD-26DEC0517-T60",
      offFc: "KXNHLGAME-26DEC04AAABBB-AAA", offReason: "KXNFLGAME-26DEC04AAABBB-AAA", closed: "KXWTAMATCH-26DEC04AAABBB-AAA",
      truth: "KXTRUTHSOCIAL-26DEC07-T100", world: "KXUNSC-26DEC07-T1", elect: "KXSENATE-26DEC07-T1",
    };
    const markets = Object.fromEntries(Object.values(r).map((ref) => [ref, { yesBid: 0.50, yesAsk: 0.52, volume24h: 5000 }]));
    const w = world({
      markets,
      forecasts: [
        forecast({ ref: r.nba, q: 0.6 }),
        forecast({ ref: r.cfb, q: 0.6, league: "cfb", sport: "football" }),
        forecast({ ref: r.pol, q: 0.6, kind: "politics" }),
        forecast({ ref: r.econ, q: 0.6, kind: "economy" }),
        forecast({ ref: r.silver, q: 0.6, kind: "commodity", assets: ["SILVER"] }),
        forecast({ ref: r.offFc, q: 0.6, league: "nhl", forecasterId: "quotient-ai-sports-live" }),
        forecast({ ref: r.offReason, q: 0.6, league: "nfl", refreshReason: "sports_member_rescore" }),
        forecast({ ref: r.closed, q: 0.6, league: "wta", closed: true }),
        forecast({ ref: r.truth, q: 0.6, kind: "politics" }),
        forecast({ ref: r.world, q: 0.6, kind: "politics", category: "World" }),
        forecast({ ref: r.elect, q: 0.6, kind: "politics", category: "Elections" }),
      ],
    });
    const es = enters(await new ProperBetStrategy().tick(ctxFor(w)));
    expect(es.map((e) => e.marketRef).sort()).toEqual([r.nba, r.pol, r.world, r.elect].sort());
    expect(es.find((e) => e.marketRef === r.world)!.provenance).toMatchObject({ sleeve: "geopolitics" });
    expect(es.find((e) => e.marketRef === r.elect)!.provenance).toMatchObject({ sleeve: "elections" });
    // A narrower topic list drops the rest.
    const w2 = world({ markets, forecasts: w.forecasts });
    const only = enters(await new ProperBetStrategy().tick(ctxFor(w2, { topics: ["politics"] })));
    expect(only.map((e) => e.marketRef)).toEqual([r.pol]);
  });

  it("matches the series list on seriesTicker or the ticker prefix", async () => {
    const w = world({ markets: { [NBA_LAL]: { yesBid: 0.50, yesAsk: 0.52 } }, forecasts: [{ ...forecast({ ref: NBA_LAL, q: 0.6 }), seriesTicker: undefined }] });
    expect(enters(await new ProperBetStrategy().tick(ctxFor(w)))).toHaveLength(1);
  });
});

describe("proper-bet liquidity gate", () => {
  const gated = async (m: Partial<Mkt>, q = 0.60, config: Record<string, unknown> = {}) => {
    const w = world({ markets: { [NBA_LAL]: { yesBid: 0.50, yesAsk: 0.52, ...m } }, forecasts: [forecast({ ref: NBA_LAL, q })] });
    const out = enters(await new ProperBetStrategy().tick(ctxFor(w, config)));
    return { out, w };
  };

  it("rejects a wide spread", async () => {
    const { out, w } = await gated({ yesBid: 0.50, yesAsk: 0.56 }, 0.62);
    expect(out).toHaveLength(0);
    expect(w.info.some((l) => l.includes('"spread":1'))).toBe(true);
  });

  it("rejects a side price outside the band", async () => {
    const { out, w } = await gated({ yesBid: 0.02, yesAsk: 0.04 }, 0.12);
    expect(out).toHaveLength(0);
    expect(w.info.some((l) => l.includes('"price-band":1'))).toBe(true);
    // With a 5pp floor the default 0.95 ceiling cannot bind (qSide ≤ 1); a narrower band does.
    const narrow = { liquidity: { default: { sidePriceMax: 0.55 } } };
    const { out: high } = await gated({ yesBid: 0.60, yesAsk: 0.62 }, 0.70, narrow);
    expect(high).toHaveLength(0);
    const { out: inside } = await gated({ yesBid: 0.50, yesAsk: 0.52 }, 0.60, narrow);
    expect(inside).toHaveLength(1);
  });

  it("rejects thin sellers within 2c of the side's best ask", async () => {
    // YES asks 0.52 × 20 + 0.53 × 20 = $21 < $25.
    const { out, w } = await gated({ yesAskSizes: [20, 20] });
    expect(out).toHaveLength(0);
    expect(w.info.some((l) => l.includes('"depth":1'))).toBe(true);
    const { out: ok } = await gated({ yesAskSizes: [30, 20] });
    expect(ok).toHaveLength(1);
  });

  it("rejects low 24 h volume", async () => {
    const { out, w } = await gated({ volume24h: 99 });
    expect(out).toHaveLength(0);
    expect(w.info.some((l) => l.includes('"volume":1'))).toBe(true);
  });

  it("rejects a bet larger than 5% of 24 h volume", async () => {
    // 9 shares at the 0.52 ask > 5% of 160 = 8.
    const { out, w } = await gated({ volume24h: 160 });
    expect(out).toHaveLength(0);
    expect(w.info.some((l) => l.includes('"participation":1'))).toBe(true);
    const { out: ok } = await gated({ volume24h: 180 });
    expect(ok).toHaveLength(1);
  });
});

describe("proper-bet one bet per event", () => {
  it("enters only the best gap of a game's two team markets", async () => {
    const w = world({
      markets: { [NBA_LAL]: { yesBid: 0.50, yesAsk: 0.52 }, [NBA_DEN]: { yesBid: 0.46, yesAsk: 0.48 } },
      // LAL YES gap 0.10; DEN NO gap 0.48 − 0.40 = 0.08.
      forecasts: [forecast({ ref: NBA_LAL, q: 0.60 }), forecast({ ref: NBA_DEN, q: 0.40 })],
    });
    const s = new ProperBetStrategy();
    const es = enters(await s.tick(ctxFor(w)));
    expect(es.map((e) => e.marketRef)).toEqual([NBA_LAL]);
    w.now += 6 * MIN;
    expect(enters(await s.tick(ctxFor(w)))).toHaveLength(0); // pending entry still holds the event
  });

  it("holds the event from positions and parents alone after memory is wiped", async () => {
    const markets = { [NBA_DEN]: { yesBid: 0.46, yesAsk: 0.48 } };
    const fc = [forecast({ ref: NBA_DEN, q: 0.30 })];
    const held = world({ markets, forecasts: fc, positions: [position(NBA_LAL, 10, 0.5)] });
    expect(enters(await new ProperBetStrategy().tick(ctxFor(held)))).toHaveLength(0);

    const working = world({ markets, forecasts: fc, parents: [parent({ ref: NBA_LAL, status: "active", reserved: 6 })] });
    expect(enters(await new ProperBetStrategy().tick(ctxFor(working)))).toHaveLength(0);

    const filledThenCanceled = world({ markets, forecasts: fc, parents: [parent({ ref: NBA_LAL, status: "canceled", filledSize: 2 })] });
    expect(enters(await new ProperBetStrategy().tick(ctxFor(filledThenCanceled)))).toHaveLength(0);

    // A zero-fill parent that ended does not hold the event.
    const ended = world({ markets, forecasts: fc, parents: [parent({ ref: NBA_LAL, status: "canceled", filledSize: 0 })] });
    expect(enters(await new ProperBetStrategy().tick(ctxFor(ended))).map((e) => e.marketRef)).toEqual([NBA_DEN]);
  });
});

describe("proper-bet commodities", () => {
  const rung = (strike: string) => `KXWTI-26DEC0514-T${strike}`;
  const deep = { volume24h: 5000, yesAskSizes: [400, 400] as [number, number], noAskSizes: [400, 400] as [number, number] };

  it("enters at most 2 rungs per event, largest gaps first", async () => {
    const w = world({
      markets: { [rung("76.49")]: { yesBid: 0.50, yesAsk: 0.52, ...deep }, [rung("76.99")]: { yesBid: 0.40, yesAsk: 0.42, ...deep }, [rung("77.49")]: { yesBid: 0.30, yesAsk: 0.32, ...deep } },
      forecasts: [
        forecast({ ref: rung("76.49"), q: 0.58, kind: "commodity" }), // gap 8
        forecast({ ref: rung("76.99"), q: 0.52, kind: "commodity" }), // gap 12
        forecast({ ref: rung("77.49"), q: 0.40, kind: "commodity" }), // gap 10
      ],
    });
    const s = new ProperBetStrategy();
    const es = enters(await s.tick(ctxFor(w)));
    expect(es.map((e) => e.marketRef)).toEqual([rung("76.99"), rung("77.49")]);
    expect(es[0]!.provenance).toMatchObject({ sleeve: "commodities" });
    // The third rung stays out on later ticks while the two are pending.
    w.now += 6 * MIN;
    expect(enters(await s.tick(ctxFor(w)))).toHaveLength(0);
  });

  it("applies the commodity liquidity profile", async () => {
    // Spread 4c passes the default 5c but not the commodity 3c.
    const w = world({ markets: { [rung("76.49")]: { yesBid: 0.50, yesAsk: 0.54, ...deep } }, forecasts: [forecast({ ref: rung("76.49"), q: 0.62, kind: "commodity" })] });
    expect(enters(await new ProperBetStrategy().tick(ctxFor(w)))).toHaveLength(0);
    // Volume 900 < 1000.
    const v = world({ markets: { [rung("76.49")]: { yesBid: 0.50, yesAsk: 0.52, ...deep, volume24h: 900 } }, forecasts: [forecast({ ref: rung("76.49"), q: 0.60, kind: "commodity" })] });
    expect(enters(await new ProperBetStrategy().tick(ctxFor(v)))).toHaveLength(0);
    // Closing within 2 h.
    const c = world({ markets: { [rung("76.49")]: { yesBid: 0.50, yesAsk: 0.52, ...deep } }, forecasts: [forecast({ ref: rung("76.49"), q: 0.60, kind: "commodity", closesAt: NOW + 90 * MIN })] });
    expect(enters(await new ProperBetStrategy().tick(ctxFor(c)))).toHaveLength(0);
  });

  it("caps commodity exposure at 40% of equity, counting held positions at cost and working parents' reserve", async () => {
    const gold = "KXGOLDD-26DEC0517-T3449";
    const nat = "KXNATGASD-26DEC0517-T3.800";
    const w = world({
      markets: { [rung("76.49")]: { yesBid: 0.50, yesAsk: 0.52, ...deep } },
      forecasts: [forecast({ ref: rung("76.49"), q: 0.70, kind: "commodity" })],
      // $190 held + $5 reserved = $195 of a $200 cap.
      positions: [position(gold, 380, 0.5)],
      parents: [parent({ ref: nat, status: "active", reserved: 5 })],
    });
    const e = enters(await new ProperBetStrategy().tick(ctxFor(w)))[0]!;
    expect(parseMakerEntry(e.provenance)!.targetShares).toBe(9); // $5 headroom at the 0.52 ask
    // At the cap nothing is entered.
    const full = world({ ...w, memory: new MemoryMap(), info: [], positions: [position(gold, 390, 0.5)], parents: [parent({ ref: nat, status: "active", reserved: 5 })] });
    expect(enters(await new ProperBetStrategy().tick(ctxFor(full)))).toHaveLength(0);
  });
});

describe("proper-bet re-admission", () => {
  const denied = (ref: string, terminalAt = NOW - MIN) => ({
    ...parent({ ref, status: "canceled", cancelReason: `${VENUE_FORBIDDEN_REASON}: 403 PERMISSION_DENIED_FOR_SUBTRADER` }),
    terminalAt,
  });
  const funded = { index: 3, cash: 150, updatedAt: NOW };
  const market = { yesBid: .50, yesAsk: .52, shard: funded };

  it("recovers a legacy zero-fill denial only with newer shard cash, and stops on another refusal", async () => {
    const w = world({ markets: { [NBA_LAL]: { ...market } }, parents: [denied(NBA_LAL)], forecasts: [forecast({ ref: NBA_LAL, q: .62 })] });
    await w.memory.set(MEMORY_KEYS.done, { [NBA_LAL]: { at: NOW, eventRef: "KXNBAGAME-26DEC04LALDEN" } });
    const tick = async () => enters(await new ProperBetStrategy().tick(ctxFor(w)));
    for (const shard of [undefined, { ...funded, cash: 0 }, { ...funded, updatedAt: NOW - 2 * MIN }]) {
      w.markets[NBA_LAL] = { ...market, shard };
      expect(await tick()).toHaveLength(0);
      w.now += 6 * MIN;
    }
    w.markets[NBA_LAL] = market;
    expect(await tick()).toHaveLength(1);
    w.parents.push({ ...denied(NBA_LAL, w.now + 1000), id: "retry", admittedAt: w.now });
    w.now += 6 * MIN;
    expect(await tick()).toHaveLength(0);
    w.parents = [];
    w.now += 20 * MIN;
    expect(await tick()).toHaveLength(0);
  });

  it("waits for a new sports forecast after a day even when the shard is funded", async () => {
    const w = world({ markets: { [NBA_LAL]: market }, parents: [denied(NBA_LAL)], forecasts: [
      forecast({ ref: NBA_LAL, q: .62, at: NOW - DAY + MIN }),
    ] });
    w.now += 2 * MIN;
    await w.memory.set(MEMORY_KEYS.cursor, NOW - 2 * DAY);
    expect(enters(await new ProperBetStrategy().tick(ctxFor(w)))).toHaveLength(0);
    w.forecasts.push(forecast({ ref: NBA_LAL, q: .62, at: w.now }));
    expect(enters(await new ProperBetStrategy().tick(ctxFor(w)))).toHaveLength(1);
  });

  it("keeps true fills and manual holdings done even after a restart and a balance change", async () => {
    for (const manual of [true, false]) {
      const w = world({ markets: { [NBA_LAL]: market }, parents: [denied(NBA_LAL)],
        forecasts: [forecast({ ref: NBA_LAL, q: .62 })] });
      if (manual) w.positions.push(position(NBA_LAL, 5, .50, "NO"));
      else w.parents.push(parent({ ref: NBA_LAL, id: "partial", status: "canceled", filledSize: 1 }));
      expect(enters(await new ProperBetStrategy().tick(ctxFor(w)))).toHaveLength(0);
      w.positions = [];
      w.parents = [denied(NBA_LAL)];
      w.now += 6 * MIN;
      expect(enters(await new ProperBetStrategy().tick(ctxFor(w)))).toHaveLength(0);
    }
  });

  it("zero-fill denials do not occupy both commodity slots, and orders share shard cash", async () => {
    const refs = [1, 2, 3, 4].map(i => `KXWTI-26DEC0514-T${i}`);
    const w = world({ parents: refs.slice(0, 2).map(ref => denied(ref)),
      forecasts: refs.map((ref, i) => forecast({ ref, q: i < 2 ? .50 : .64, kind: "commodity" })),
      markets: Object.fromEntries(refs.map(ref => [ref, { ...market, shard: { ...funded, index: 2, cash: 3 } }])),
    });
    const es = enters(await new ProperBetStrategy().tick(ctxFor(w)));
    expect(es.map(e => e.marketRef)).toEqual([refs[2]]);
    expect(es[0]!.notional).toBeLessThanOrEqual(3);
  });

  it("re-admits a market whose parent ended with zero fills, on a later evaluation", async () => {
    const w = world({ markets: { [NBA_LAL]: { yesBid: 0.50, yesAsk: 0.52 } }, forecasts: [forecast({ ref: NBA_LAL, q: 0.60 })] });
    const s = new ProperBetStrategy();
    expect(enters(await s.tick(ctxFor(w)))).toHaveLength(1);
    // The executor admitted it, then the order ended unfilled (deadline, restart, outage).
    w.parents = [parent({ ref: NBA_LAL, status: "canceled", filledSize: 0, admittedAt: NOW + 1000 })];
    w.now = NOW + 2 * MIN;
    expect(enters(await s.tick(ctxFor(w)))).toHaveLength(0); // within the 5-minute re-evaluation window
    w.now = NOW + 6 * MIN;
    expect(enters(await s.tick(ctxFor(w))).map((e) => e.marketRef)).toEqual([NBA_LAL]);
  });

  it("never re-admits a market with any fill", async () => {
    const w = world({ markets: { [NBA_LAL]: { yesBid: 0.50, yesAsk: 0.52 } }, forecasts: [forecast({ ref: NBA_LAL, q: 0.60 })] });
    const s = new ProperBetStrategy();
    expect(enters(await s.tick(ctxFor(w)))).toHaveLength(1);
    w.parents = [parent({ ref: NBA_LAL, status: "canceled", filledSize: 3, admittedAt: NOW + 1000 })];
    for (const t of [10, 30, 90]) {
      w.now = NOW + t * MIN;
      expect(enters(await s.tick(ctxFor(w)))).toHaveLength(0);
    }
    // Even after the parent drops out of the snapshot, the done set holds.
    w.parents = [];
    w.now = NOW + 2 * HOUR;
    w.forecasts.push(forecast({ ref: NBA_LAL, q: 0.70, at: NOW + 2 * HOUR - MIN }));
    expect(enters(await s.tick(ctxFor(w)))).toHaveLength(0);
    expect(await w.memory.get<Record<string, unknown>>(MEMORY_KEYS.done)).toHaveProperty(NBA_LAL);
  });

  // kalshi-pb, 2026-12-05: Kalshi refused subaccount 5's gold orders with 403
  // PERMISSION_DENIED_FOR_SUBTRADER; re-admitting every 5 minutes only repeats the refusal.
  it("never re-admits a market the venue forbids", async () => {
    const w = world({ markets: { [NBA_LAL]: { yesBid: 0.50, yesAsk: 0.52 } }, forecasts: [forecast({ ref: NBA_LAL, q: 0.60 })] });
    const s = new ProperBetStrategy();
    expect(enters(await s.tick(ctxFor(w)))).toHaveLength(1);
    w.parents = [parent({ ref: NBA_LAL, status: "canceled", filledSize: 0, admittedAt: NOW + 1000,
      cancelReason: `${VENUE_FORBIDDEN_REASON}: kalshi POST → 403: PERMISSION_DENIED_FOR_SUBTRADER` })];
    for (const t of [6, 30, 90]) {
      w.now = NOW + t * MIN;
      expect(enters(await s.tick(ctxFor(w)))).toHaveLength(0);
    }
    w.parents = [];
    w.now = NOW + 2 * HOUR;
    w.forecasts.push(forecast({ ref: NBA_LAL, q: 0.70, at: NOW + 2 * HOUR - MIN }));
    expect(enters(await s.tick(ctxFor(w)))).toHaveLength(0);
  });
});

describe("proper-bet working entries", () => {
  const admitted = (over: Partial<Parameters<typeof parent>[0]> = {}) => parent({
    id: "pe-1", ref: NBA_LAL, outcome: "YES", status: "active", reserved: 6,
    provenance: {
      qSource: "strategy", sleeve: "sports", qHeld: 0.6, qTs: new Date(NOW - 30 * MIN).toISOString(), forecastId: "fc-old", gapPp: 10, limitPrice: 0.5, lotStep: 1,
      takerFeeRate: 0, eventRef: "KXNBAGAME-26DEC04LALDEN",
      makerEntry: { floor: 0.05, scale: 60, targetShares: 12, stepEveryMs: 600_000, stepTicks: 1, repriceMinRestMs: 60_000, deadlineAt: NOW + 5 * HOUR, makerFeeRate: 0, superviseEveryMs: 20_000 },
    },
    ...over,
  });

  it("cancels on a newer forecast below the gap floor, until the snapshot shows the cancel took", async () => {
    const w = world({ markets: { [NBA_LAL]: { yesBid: 0.50, yesAsk: 0.52 } }, parents: [admitted()], forecasts: [forecast({ ref: NBA_LAL, q: 0.53, id: "fc-new" })] });
    const s = new ProperBetStrategy();
    const actions = await s.tick(ctxFor(w));
    expect(cancels(actions)).toEqual([{ kind: "cancel", orderId: "pe-1", marketRef: NBA_LAL, reason: "newer forecast below the gap floor" }]);
    expect(enters(actions)).toHaveLength(0);
    // The cancel did not take (it threw before reaching the parent): sent again.
    w.now += MIN;
    expect(cancels(await s.tick(ctxFor(w)))).toHaveLength(1);
    // The executor marks the parent canceling: nothing more.
    w.parents = [admitted({ status: "canceling" })];
    w.now += MIN;
    expect(await s.tick(ctxFor(w))).toHaveLength(0);
  });

  it("cancels when Q flips to the other side", async () => {
    const w = world({ parents: [admitted()], forecasts: [forecast({ ref: NBA_LAL, q: 0.40 })] });
    expect(cancels(await new ProperBetStrategy().tick(ctxFor(w)))).toHaveLength(1);
  });

  it("measures the gap at the executor's current maker price when it reports one", async () => {
    // 0.56 is 6pp over the 0.50 admission price but 4pp over the stepped 0.52.
    const w = world({ parents: [admitted({ makerPrice: 0.52 })], forecasts: [forecast({ ref: NBA_LAL, q: 0.56 })] });
    expect(cancels(await new ProperBetStrategy().tick(ctxFor(w)))).toHaveLength(1);
  });

  it("re-emits the enter with the newer Q when the gap still qualifies, once per forecast", async () => {
    const w = world({ parents: [admitted()], forecasts: [forecast({ ref: NBA_LAL, q: 0.57, id: "fc-new", at: NOW - MIN })] });
    const s = new ProperBetStrategy();
    const actions = await s.tick(ctxFor(w));
    expect(cancels(actions)).toHaveLength(0);
    const [e] = enters(actions);
    expect(e).toMatchObject({ marketRef: NBA_LAL, side: "YES", limitPrice: 0.5 });
    expect(e!.provenance).toMatchObject({ qHeld: 0.57, forecastId: "fc-new", qTs: new Date(NOW - MIN).toISOString(), gapPp: 7, limitPrice: 0.5, eventRef: "KXNBAGAME-26DEC04LALDEN" });
    // Size may only shrink: floor(60 × 2 × 0.07) = 8 < 12.
    expect(parseMakerEntry(e!.provenance)).toMatchObject({ targetShares: 8, scale: 60, floor: 0.05 });
    // The executor acknowledges it with the parent's id: not sent again.
    await s.onActionResult(ctxFor(w), e!, { placed: false, executionId: "pe-1" });
    w.now += MIN;
    expect(await s.tick(ctxFor(w))).toHaveLength(0);
  });

  it("leaves a working entry alone when the latest forecast is the one it was admitted on", async () => {
    const w = world({ parents: [admitted()], forecasts: [forecast({ ref: NBA_LAL, q: 0.60, id: "fc-old", at: NOW - 30 * MIN })] });
    expect(await new ProperBetStrategy().tick(ctxFor(w))).toHaveLength(0);
  });
});

describe("proper-bet dry run, feed and pending entries", () => {
  it("dry run logs each would-be bet and emits nothing", async () => {
    const w = world({ markets: { [NBA_LAL]: { yesBid: 0.50, yesAsk: 0.52 } }, forecasts: [forecast({ ref: NBA_LAL, q: 0.60 })] });
    expect(await new ProperBetStrategy().tick(ctxFor(w, { dryRun: true }))).toEqual([]);
    expect(w.info.some((l) => l.startsWith(`dry run: would bet YES ${NBA_LAL}`))).toBe(true);
    expect(await w.memory.get(MEMORY_KEYS.pendingEntries)).toEqual({});
    const cancel = world({ parents: [parent({ id: "pe-1", ref: NBA_LAL, provenance: { forecastId: "old", limitPrice: 0.5, qTs: new Date(NOW - HOUR).toISOString() } })], forecasts: [forecast({ ref: NBA_LAL, q: 0.52 })] });
    expect(await new ProperBetStrategy().tick(ctxFor(cancel, { dryRun: true }))).toEqual([]);
  });

  it("does not double-emit while the entry is pending, and frees the slot on an outright refusal", async () => {
    const w = world({ markets: { [NBA_LAL]: { yesBid: 0.50, yesAsk: 0.52 } }, forecasts: [forecast({ ref: NBA_LAL, q: 0.60 })] });
    const s = new ProperBetStrategy();
    const [first] = enters(await s.tick(ctxFor(w)));
    w.now = NOW + 6 * MIN; // past the re-evaluation window; the snapshot does not show a parent yet
    expect(enters(await s.tick(ctxFor(w)))).toHaveLength(0);
    // Admission with an executionId keeps the slot.
    await s.onActionResult(ctxFor(w), first!, { placed: false, executionId: "pe-9" });
    expect(await w.memory.get(MEMORY_KEYS.pendingEntries)).toHaveProperty(NBA_LAL);
    // A refusal frees it; the next evaluation enters again.
    await s.onActionResult(ctxFor(w), first!, { placed: false });
    expect(await w.memory.get(MEMORY_KEYS.pendingEntries)).toEqual({});
    w.now = NOW + 12 * MIN;
    expect(enters(await s.tick(ctxFor(w)))).toHaveLength(1);
  });

  it("drops a pending entry after its 15-minute TTL", async () => {
    const w = world({ markets: { [NBA_LAL]: { yesBid: 0.50, yesAsk: 0.52 } }, forecasts: [forecast({ ref: NBA_LAL, q: 0.60 })] });
    const s = new ProperBetStrategy();
    expect(enters(await s.tick(ctxFor(w)))).toHaveLength(1);
    w.now = NOW + 16 * MIN;
    expect(enters(await s.tick(ctxFor(w)))).toHaveLength(1);
  });

  it("reads the feed from a 24 h read-back cursor, advances it, and skips seen forecasts", async () => {
    const w = world({ forecasts: [forecast({ ref: GOV, q: 0.6, kind: "politics", id: "a", at: NOW - 2 * HOUR }), forecast({ ref: GOV, q: 0.62, kind: "politics", id: "b", at: NOW - HOUR })] });
    const s = new ProperBetStrategy();
    await s.tick(ctxFor(w));
    expect(w.feedCalls[0]).toBe(NOW - 24 * HOUR);
    expect(await w.memory.get(MEMORY_KEYS.cursor)).toBe(NOW - HOUR);
    const cands = await w.memory.get<Record<string, { forecastId: string }>>(MEMORY_KEYS.candidates);
    expect(cands![GOV]!.forecastId).toBe("b"); // the latest forecast is the market's Q
    w.now += MIN;
    await s.tick(ctxFor(w));
    expect(w.feedCalls[1]).toBe(NOW - HOUR);
  });

  it("returns nothing and warns once without the graph feed", async () => {
    const w = world({ noFeed: true });
    const s = new ProperBetStrategy();
    expect(await s.tick(ctxFor(w))).toEqual([]);
    expect(await s.tick(ctxFor(w))).toEqual([]);
    expect(w.warn.filter((l) => l.includes("allForecasts"))).toHaveLength(1);
  });

  it("screens all due markets in one batched stats read and re-screens each at most every 5 minutes", async () => {
    const w = world({
      markets: { [NBA_LAL]: { yesBid: 0.50, yesAsk: 0.52 }, [GOV]: { yesBid: 0.50, yesAsk: 0.52 } },
      forecasts: [forecast({ ref: NBA_LAL, q: 0.52 }), forecast({ ref: GOV, q: 0.53, kind: "politics" })],
    });
    const s = new ProperBetStrategy();
    expect(enters(await s.tick(ctxFor(w)))).toHaveLength(0);
    expect(w.statsCalls).toHaveLength(1);
    expect([...w.statsCalls[0]!].sort()).toEqual([GOV, NBA_LAL].sort());
    expect(w.bookCalls).toHaveLength(0); // nothing passed the quote screen
    w.now = NOW + 2 * MIN;
    await s.tick(ctxFor(w));
    expect(w.statsCalls).toHaveLength(1);
    // The price moves; the next evaluation after 5 minutes uses the current Q.
    w.markets[NBA_LAL] = { yesBid: 0.45, yesAsk: 0.47 };
    w.now = NOW + 6 * MIN;
    expect(enters(await s.tick(ctxFor(w))).map((e) => e.marketRef)).toEqual([NBA_LAL]);
    expect(w.statsCalls).toHaveLength(2);
  });

  it("never emits exits", async () => {
    const w = world({ markets: { [NBA_LAL]: { yesBid: 0.10, yesAsk: 0.12 } }, positions: [position(NBA_LAL, 12, 0.5)], forecasts: [forecast({ ref: NBA_LAL, q: 0.05 })] });
    const actions = await new ProperBetStrategy().tick(ctxFor(w));
    expect(actions.filter((a) => a.kind === "exit")).toHaveLength(0);
  });
});
