// packages/core/test/proper-bet-kalshi-engine.test.ts
// proper-bet on a Kalshi account inside the real engine: maker entries post at the external
// bid, step one tick at a time up to min(ask − tick, qSide − floor), follow a rising bid,
// resize down on every reprice, end at their deadline, and never cross. A scripted strategy
// stands in for the proper-bet strategy so these tests exercise only the executor contract.
import { describe, expect, it } from "vitest";
import { MemoryStateStore } from "../src/state.js";
import { parseBotConfig } from "../src/config.js";
import { Engine } from "../src/engine/engine.js";
import { VENUE_FORBIDDEN_REASON } from "../src/engine/prediction-execution.js";
import type { Action, Fill, Logger, MarketStats, Order, OrderAck, OrderBook, OrderIntent, OrderLifecycleHooks, Position, PredictionExecutionMarket,
  PredictionOrderState, SeriesFee, SignalSource, Strategy, StrategyActionResult, StrategyContext, VenueAccount, VenueAdapter } from "../src/types.js";

const START = Date.parse("2026-12-04T15:00:00Z");
const DEADLINE = START + 6 * 3_600_000;
const REF = "KXPOLITICS-26DEC-A";
const ACCOUNT: VenueAccount = { venue: "kalshi", keyId: "test" };
const MAKER_FEE = 0.0175;
const token = (ref: string) => `kalshi:${ref}:YES`;
const unit = (price: number) => price + MAKER_FEE * price * (1 - price);

/** The approved plan's strategy config: the executor reads eventCapPct from it. */
const PLAN_CONFIG = {
  gapFloorPp: 5, scalePerEquity: 0.12, maxDaysToStart: 5,
  topics: ["sports", "geopolitics", "elections", "tech", "politics", "commodities"],
  sportsSeries: ["KXWTAMATCH", "KXNCAAMBGAME", "KXNFLGAME", "KXNBAGAME", "KXNHLGAME"],
  commoditySeries: ["KXCOPPERD", "KXCOPPERW", "KXCOPPERMON", "KXWTI", "KXWTIW", "KXNATGASD", "KXNATGASW", "KXNATGASMON", "KXGOLDD", "KXGOLDW"],
  liquidity: {
    default: { maxSpreadC: 5, sidePriceMin: 0.05, sidePriceMax: 0.95, minOppositeDepth2cUsd: 25, minVolume24h: 100, maxParticipationPct: 5 },
    commodities: { maxSpreadC: 3, sidePriceMin: 0.15, sidePriceMax: 0.85, minOppositeDepth2cUsd: 100, minVolume24h: 1000, maxParticipationPct: 2, maxRungsPerEvent: 2, minHoursToClose: 2 },
  },
  topicCapPct: { commodities: 40 }, maxBetPct: 3, eventCapPct: 6,
  order: { stepEveryMin: 10, stepTicks: 1, repriceMinRestSec: 60, lifetimeHours: 24, stopBeforeKickoffSec: 120, stopBeforeCloseMin: 60 },
  forecastPollSec: 60,
  excludeForecasters: ["quotient-ai-sports-member-rescore", "quotient-ai-sports-live", "quotient-tennis-v1-inmatch"],
  excludeRefreshReasons: ["sports_member_rescore", "sports_live"],
};

type Book = { bid?: number; ask?: number };

/** Kalshi account simulation: our resting orders show in the book; maker fills pay the maker fee. */
class MakerVenue implements VenueAdapter {
  readonly id = "kalshi" as const;
  readonly verifiedAgainst = "2026-12-04";
  readonly placements: Array<{ orderId: string; intent: OrderIntent; at: number }> = [];
  readonly attempts: Array<{ at: number; intent: OrderIntent; rejected: boolean }> = [];
  readonly events: string[] = [];
  readonly marketReads = new Map<string, number>();
  orderReads = 0;
  readonly orders = new Map<string, { intent: OrderIntent; matched: number; status: "open" | "matched" | "canceled"; createdAt: number }>();
  readonly holdings = new Map<string, Position>();
  readonly settlements: Fill[] = [];
  readonly books = new Map<string, Book>();
  readonly failingEvents = new Set<string>();
  cash = 1000;
  rejectNext = 0;
  /** The next submissions fail with HTTP 403, as Kalshi does for a subaccount without permission. */
  forbidNext = 0;
  /**
   * Contracts offered at the external ask: a crossing order buys at most this many, the level is
   * used up (the ask moves one cent higher) and the rest of the order rests at its price.
   */
  askSize = Number.POSITIVE_INFINITY;
  /** The next submissions stop before their POST: the prepared order names another token. */
  prepareMismatchNext = 0;
  /** Cancellations that fail with a timeout before the venue takes one. */
  cancelFailures = 0;
  cancelAttempts = 0;
  /** The fills read answers 429 while set. */
  failSettlements = false;

  constructor(private readonly clock: { now: number }) {}
  async setup(): Promise<VenueAccount> { return ACCOUNT; }
  async fundingInstructions() { return { venue: this.id, addresses: [], summary: "fixture" }; }
  async awaitFunding() { return { asset: "USD", total: this.cash, available: this.cash }; }
  async balances() { return [{ asset: "USD", total: this.cash, available: this.cash }]; }
  async positions() { return [...this.holdings.values()].filter(position => position.size > 0).map(position => ({ ...position })); }
  /** Kalshi's adapter swallows lookup failures and answers undefined. */
  async eventRef(marketRef: string) { return this.failingEvents.has(marketRef) ? undefined : `kalshi:event-${marketRef}`; }
  async marketStats(refs: readonly string[]): Promise<MarketStats[]> { return refs.map(marketRef => ({ marketRef })); }
  async seriesFee(_series: string): Promise<SeriesFee | undefined> { return { feeType: "quadratic_with_maker_fees", feeMultiplier: 1 }; }
  normalizeOrderSize(size: number) { return Math.floor((size + 1e-10) * 100) / 100; }
  async tokenBalance(_account: VenueAccount, tokenId: string) { return this.holdings.get(tokenId)?.size ?? 0; }

  async executionMarket(marketRef: string, outcome: "YES" | "NO"): Promise<PredictionExecutionMarket> {
    if (outcome !== "YES") throw new Error("fixture supports YES only");
    this.marketReads.set(marketRef, (this.marketReads.get(marketRef) ?? 0) + 1);
    const tokenId = token(marketRef);
    const external = this.books.get(marketRef) ?? {};
    const book: OrderBook = { marketRef, ts: this.clock.now,
      bids: external.bid !== undefined ? [{ price: external.bid, size: 500 }] : [], asks: external.ask !== undefined ? [{ price: external.ask, size: 500 }] : [] };
    for (const order of this.orders.values()) {
      if (order.status !== "open" || order.intent.tokenId !== tokenId) continue;
      const levels = order.intent.side === "BUY" ? book.bids : book.asks;
      const level = levels.find(row => Math.abs(row.price - order.intent.limitPrice) < 1e-9);
      if (level) level.size += order.intent.size - order.matched;
      else levels.push({ price: order.intent.limitPrice, size: order.intent.size - order.matched });
    }
    book.bids.sort((a, b) => b.price - a.price);
    book.asks.sort((a, b) => a.price - b.price);
    const bid = book.bids[0]?.price ?? 0, ask = book.asks[0]?.price ?? 1, mid = (bid + ask) / 2;
    return { marketRef, tokenId, conditionId: `kalshi:${marketRef}`, outcome, tickSize: 0.01, minOrderSize: 1, acceptingOrders: true, observedAt: this.clock.now, book,
      quote: { marketRef, bid, ask, mid, volume24h: 100000, spreadBps: (ask - bid) / mid * 10000, ts: this.clock.now } };
  }
  async book(marketRef: string) { return (await this.executionMarket(marketRef, "YES")).book; }
  async quote(marketRef: string) { return (await this.executionMarket(marketRef, "YES")).quote; }

  async placeOrderWithLifecycle(_account: VenueAccount, intent: OrderIntent, hooks: OrderLifecycleHooks): Promise<OrderAck> {
    if (this.prepareMismatchNext > 0) {
      this.prepareMismatchNext -= 1;
      await hooks.onPrepared({ preparedHash: "prepared-mismatch", tokenId: "another-token", conditionId: intent.conditionId, outcome: intent.outcome });
    }
    await hooks.onPrepared({ preparedHash: `prepared-${this.attempts.length + 1}`, tokenId: intent.tokenId!, conditionId: intent.conditionId, outcome: intent.outcome });
    const external = this.books.get(intent.marketRef) ?? {};
    const crossing = intent.side === "BUY" ? external.ask !== undefined && intent.limitPrice >= external.ask - 1e-9 : external.bid !== undefined && intent.limitPrice <= external.bid + 1e-9;
    if (this.forbidNext > 0) {
      this.forbidNext -= 1;
      this.attempts.push({ at: this.clock.now, intent: { ...intent }, rejected: true });
      throw Object.assign(new Error('kalshi POST /trade-api/v2/portfolio/events/orders → 403: {"error":{"code":"PERMISSION_DENIED_FOR_SUBTRADER"}}'), { status: 403, submissionRejected: true });
    }
    const rejected = (intent.postOnly === true && crossing) || this.rejectNext > 0;
    this.attempts.push({ at: this.clock.now, intent: { ...intent }, rejected });
    if (rejected) {
      this.rejectNext = Math.max(0, this.rejectNext - 1);
      throw Object.assign(new Error("kalshi POST /portfolio/events/orders → 400: post only cross"), { status: 400, submissionRejected: true });
    }
    const orderId = `order-${this.placements.length + 1}`;
    this.placements.push({ orderId, intent: { ...intent }, at: this.clock.now });
    this.events.push(`place:${orderId}:${intent.side}:${intent.tif}`);
    this.orders.set(orderId, { intent: { ...intent }, matched: 0, status: "open", createdAt: this.clock.now });
    if (crossing) {
      this.confirm(orderId, Math.min(intent.size, this.askSize), intent.side === "BUY" ? external.ask : external.bid);
      if (intent.side === "BUY" && intent.size > this.askSize && external.ask !== undefined) this.books.set(intent.marketRef, { ...external, ask: Math.round((external.ask + 0.01) * 1e6) / 1e6 });
    }
    const order = this.orders.get(orderId)!;
    if (intent.tif === "FAK" && order.status === "open") order.status = "canceled";
    return { orderId, clientId: intent.clientId, tokenId: intent.tokenId, status: order.matched >= intent.size ? "filled" : "open",
      ...(order.matched > 0 ? { filledSize: order.matched, avgFillPrice: intent.side === "BUY" ? external.ask : external.bid } : {}) };
  }

  confirm(orderId: string, quantity: number, price?: number) {
    const order = this.orders.get(orderId)!;
    if (!(quantity > 0) || quantity > order.intent.size - order.matched + 1e-8) throw new Error("invalid fixture match quantity");
    const intent = order.intent, fillPrice = price ?? intent.limitPrice;
    const fee = quantity * (intent.postOnly ? MAKER_FEE : 0.07) * fillPrice * (1 - fillPrice);
    const current = this.holdings.get(intent.tokenId!);
    const oldSize = current?.size ?? 0, nextSize = intent.side === "BUY" ? oldSize + quantity : oldSize - quantity;
    this.cash += (intent.side === "BUY" ? -1 : 1) * quantity * fillPrice - fee;
    this.holdings.set(intent.tokenId!, { marketRef: intent.marketRef, tokenId: intent.tokenId, conditionId: intent.conditionId, outcome: "YES", side: "YES", size: Math.max(0, nextSize),
      avgPrice: intent.side === "BUY" ? (oldSize * (current?.avgPrice ?? 0) + quantity * fillPrice) / nextSize : current!.avgPrice });
    order.matched += quantity;
    if (order.matched + 1e-8 >= intent.size) order.status = "matched";
    this.settlements.push({ id: `fill-${this.settlements.length + 1}`, orderId, ...(intent.postOnly ? { makerOrderId: orderId } : {}),
      marketRef: intent.marketRef, tokenId: intent.tokenId, conditionId: intent.conditionId, outcome: "YES", side: intent.side,
      size: quantity, matchedAmountDelta: quantity, price: fillPrice, ts: this.clock.now, settlementStatus: "CONFIRMED", fee });
  }
  async executionOrder(_account: VenueAccount, orderId: string): Promise<PredictionOrderState | null> {
    this.orderReads += 1;
    const order = this.orders.get(orderId);
    return order ? { orderId, status: order.status, size: order.intent.size, matchedSize: order.matched, observedAt: this.clock.now } : null;
  }
  async openOrders(): Promise<Order[]> {
    return [...this.orders].filter(([, order]) => order.status === "open").map(([id, order]) => ({
      id, marketRef: order.intent.marketRef, tokenId: order.intent.tokenId, conditionId: order.intent.conditionId, outcome: order.intent.outcome,
      side: order.intent.side, size: order.intent.size, filledSize: order.matched, price: order.intent.limitPrice, tif: "GTC" as const,
      status: order.matched > 0 ? "partial" as const : "open" as const, createdAt: order.createdAt,
    }));
  }
  async fills(_account: VenueAccount, sinceTs: number) { return this.settlements.filter(fill => fill.ts >= sinceTs); }
  async tradeSettlements(account: VenueAccount, sinceTs: number) {
    if (this.failSettlements) throw Object.assign(new Error("kalshi GET /portfolio/fills → 429"), { status: 429 });
    return this.fills(account, sinceTs);
  }
  async cancelOrderChecked(_account: VenueAccount, orderId: string): Promise<{ status: "canceled" | "not-canceled"; reason?: string }> {
    this.cancelAttempts += 1;
    if (this.cancelFailures > 0) {
      this.cancelFailures -= 1;
      throw Object.assign(new Error("order cancellation exceeded four seconds"), { name: "TimeoutError" });
    }
    const order = this.orders.get(orderId);
    if (!order || order.status !== "open") return { status: "not-canceled", reason: "missing or final" };
    order.status = "canceled";
    this.events.push(`cancel:${orderId}`);
    return { status: "canceled" };
  }
  async placeOrder(): Promise<OrderAck> { throw new Error("managed execution only"); }
  async cancelOrder(account: VenueAccount, orderId: string) {
    if ((await this.cancelOrderChecked(account, orderId)).status !== "canceled") throw new Error("unconfirmed cancellation");
  }
  async cancelAll(account: VenueAccount) { for (const order of await this.openOrders()) await this.cancelOrder(account, order.id); }
}

class ScriptedStrategy implements Strategy {
  readonly id = "proper-bet";
  next: Action[] = [];
  readonly contexts: StrategyContext[] = [];
  readonly results: Array<{ action: Action; result: StrategyActionResult }> = [];
  async tick(ctx: StrategyContext): Promise<Action[]> { this.contexts.push(ctx); const out = this.next; this.next = []; return out; }
  async onActionResult(_ctx: StrategyContext, action: Action, result: StrategyActionResult): Promise<void> { this.results.push({ action, result }); }
}

interface EnterOptions { ref?: string; sleeve?: string; notional?: number; qTs?: number; terms?: Record<string, unknown>; side?: "YES" | "NO"; qUpdateFor?: string }

function harness(strategyConfig: Record<string, unknown> = PLAN_CONFIG) {
  const clock = { now: START };
  const logs: string[] = [];
  const log: Logger = { debug: () => undefined, info: (m) => { logs.push(`info ${m}`); }, warn: (m) => { logs.push(`warn ${m}`); }, error: (m) => { logs.push(`error ${m}`); } };
  const venue = new MakerVenue(clock);
  venue.books.set(REF, { bid: 0.40, ask: 0.50 });
  const state = new MemoryStateStore();
  // No published signals at all: proper-bet owns Q and needs none.
  const signals: SignalSource = { latest: async () => [], refreshedAt: () => clock.now };
  const config = parseBotConfig({ id: "proper-bet-test", venue: "kalshi", strategy: { id: "proper-bet", config: strategyConfig },
    risk: { minViableNotional: 1, maxOrderNotional: 1000 } });
  const strategy = new ScriptedStrategy();
  const createEngine = () => new Engine({ botId: config.id, config, adapter: venue, account: ACCOUNT, strategy, signals, state,
    alerter: { send: async () => undefined }, log, now: () => clock.now });
  const h = {
    clock, venue, strategy, logs, engine: createEngine(),
    terms: (overrides: Record<string, unknown> = {}) => ({ floor: 0.05, scale: 60, targetShares: 1000, stepEveryMs: 600_000, stepTicks: 1,
      repriceMinRestMs: 60_000, deadlineAt: DEADLINE, makerFeeRate: MAKER_FEE, superviseEveryMs: 20_000, ...overrides }),
    enterAction: (q: number, o: EnterOptions = {}): Action => ({ kind: "enter", marketRef: o.ref ?? REF, side: o.side ?? "YES", notional: o.notional ?? 100, limitPrice: 0.40,
      reason: "proper-bet", provenance: { qSource: "strategy", qHeld: q, qTs: o.qTs ?? clock.now, sleeve: o.sleeve ?? "politics", forecastId: `f-${o.qTs ?? clock.now}`,
        gapFloor: 0.05, scale: o.terms?.scale ?? 60, makerEntry: h.terms(o.terms), ...(o.qUpdateFor !== undefined ? { qUpdateFor: o.qUpdateFor } : {}) } }),
    async act(...actions: Action[]) { strategy.next = actions; const result = await h.engine.tick(); expect(result.errors).toBe(0); },
    lastResult: () => strategy.results.at(-1)!.result,
    async enter(q: number, o: EnterOptions = {}) { await h.act(h.enterAction(q, o)); },
    /** One runtime pass: supervision, then the independent heartbeat lane. */
    async pass(ms = 5000) { clock.now += ms; await h.engine.supervisePredictions(); await h.engine.heartbeatIfResting(); },
    async run(totalMs: number, step = 5000) { for (let t = 0; t < totalMs; t += step) await h.pass(step); },
    /** Enough passes for a canceled child to be observed final twice and its replacement placed. */
    async settle() { await h.run(15_000); },
    async parent(ref = REF) { return (await h.engine.predictionStatus())!.parents.filter(p => p.marketRef === ref && p.side === "BUY").at(-1)!; },
    prices: () => venue.placements.map(p => p.intent.limitPrice),
    sizes: () => venue.placements.map(p => p.intent.size),
    async restart() { h.engine = createEngine(); await h.engine.recoverPredictions(); },
  };
  return h;
}

function expectMakerOnly(venue: MakerVenue) {
  for (const { intent } of venue.attempts.filter(a => a.intent.side === "BUY")) {
    expect(intent).toMatchObject({ tif: "GTC", postOnly: true, expiration: expect.any(Number) });
  }
}

describe("proper-bet maker entries on Kalshi in the engine", () => {
  it("builds the adaptive executor, exposes batched reads, and posts post-only at the external bid with the deadline as venue expiry", async () => {
    const h = harness();
    expect(h.engine.adaptivePredictionExecution).toBe(true);
    await h.enter(0.60);
    const ctx = h.strategy.contexts[0]!;
    expect(typeof ctx.venue.marketStats).toBe("function");
    expect(await ctx.venue.seriesFee!("KXNBAGAME")).toEqual({ feeType: "quadratic_with_maker_fees", feeMultiplier: 1 });
    expect(h.venue.placements).toHaveLength(1);
    // 60 × 2 × (0.60 − 0.40) = 24 shares at the bid; cap = min(0.50 − 0.01, 0.60 − 0.05).
    expect(h.venue.placements[0]!.intent).toMatchObject({ side: "BUY", outcome: "YES", tokenId: token(REF), limitPrice: 0.40, size: 24, tif: "GTC", postOnly: true,
      expiration: DEADLINE / 1000 });
    const parent = await h.parent();
    expect(parent).toMatchObject({ status: "active", deadlineAt: DEADLINE, makerPrice: 0.40, makerCap: 0.49, qHeld: 0.60 });
    expect(parent.crossingDeadlineAt).toBeUndefined();
    expect(parent.reservedNotionalUsd).toBeCloseTo(24 * unit(0.40), 9);
  });

  it("reserves the maker fee and no taker fee or one-cent allowance", async () => {
    const h = harness();
    // $10.20 buys 25 at 0.40 + maker fee (0.4042); a one-cent allowance (0.4142) would buy 24.
    await h.enter(0.90, { notional: 10.2 });
    expect(h.venue.placements[0]!.intent.size).toBe(25);
    expect((await h.parent()).reservedNotionalUsd).toBeCloseTo(25 * unit(0.40), 9);
  });

  it("keeps a non-sports entry outside the 2% sports cap and alive without any published signal", async () => {
    const h = harness();
    const SPORTS = "KXNBAGAME-26DEC04LALDEN-LAL";
    h.venue.books.set(SPORTS, { bid: 0.40, ask: 0.50 });
    // scale 100: 200 × (0.80 − 0.40) = 80 shares ≈ $32, above 2% of $1,000.
    await h.act(h.enterAction(0.80, { terms: { scale: 100 } }), h.enterAction(0.80, { ref: SPORTS, sleeve: "sports", terms: { scale: 100 } }));
    const [politics, sports] = h.venue.placements;
    expect(politics!.intent).toMatchObject({ marketRef: REF, size: 80 });
    expect(sports!.intent).toMatchObject({ marketRef: SPORTS, size: Math.floor(20 / unit(0.40)) });
    await h.run(120_000);
    expect(h.venue.events.filter(e => e.startsWith("cancel"))).toEqual([]);
    expect((await h.parent()).status).toBe("active");
    expect((await h.parent(SPORTS)).status).toBe("active");
  });

  it("steps up one tick per interval to ask − tick, resizing down each time", async () => {
    const h = harness();
    h.venue.books.set(REF, { bid: 0.40, ask: 0.45 });
    await h.enter(0.60);
    for (let i = 0; i < 6; i++) { await h.pass(600_000); await h.settle(); }
    expect(h.prices()).toEqual([0.40, 0.41, 0.42, 0.43, 0.44]);
    expect(h.sizes()).toEqual([24, 22, 21, 20, 19]);
    expect((await h.parent()).makerCap).toBe(0.44);
    expect(h.venue.attempts.every(a => a.intent.limitPrice <= 0.44 + 1e-9)).toBe(true);
    expectMakerOnly(h.venue);
  });

  it("never steps past qSide − floor when the ask is far away", async () => {
    const h = harness();
    h.venue.books.set(REF, { bid: 0.40, ask: 0.70 });
    await h.enter(0.50);
    for (let i = 0; i < 8; i++) { await h.pass(600_000); await h.settle(); }
    expect(h.prices()).toEqual([0.40, 0.41, 0.42, 0.43, 0.44, 0.45]);
    expect(h.sizes().at(-1)).toBe(6);
    expect((await h.parent()).status).toBe("active");
  });

  it("re-pegs to a rising bid after the minimum rest and restarts the step clock", async () => {
    const h = harness();
    await h.enter(0.60);
    h.venue.books.set(REF, { bid: 0.43, ask: 0.50 });
    await h.pass(25_000);
    expect(h.venue.placements).toHaveLength(1);
    await h.pass(40_000); // rested 65s
    expect(h.venue.events).toContain("cancel:order-1");
    await h.settle();
    expect(h.prices()).toEqual([0.40, 0.43]);
    expect(h.sizes()[1]).toBe(20);
    await h.pass(540_000); // 620s after admission, 555s after the re-peg: no step yet
    expect(h.venue.placements).toHaveLength(2);
    await h.pass(50_000);
    await h.settle();
    expect(h.prices()).toEqual([0.40, 0.43, 0.44]);
  });

  it("ends the entry when the bid rises above the gap-floor cap", async () => {
    const h = harness();
    h.venue.books.set(REF, { bid: 0.40, ask: 0.70 });
    await h.enter(0.60);
    h.venue.books.set(REF, { bid: 0.56, ask: 0.70 });
    await h.pass(25_000);
    await h.settle();
    const parent = await h.parent();
    expect(parent).toMatchObject({ status: "canceled", cancelReason: "bid above the gap-floor cap", reservedNotionalUsd: 0 });
    expect(h.venue.events).toContain("cancel:order-1");
    await h.run(60_000);
    expect(h.venue.placements).toHaveLength(1);
  });

  it("stays alive when its own order is the only bid and the ask side is empty, and still steps to qSide − floor", async () => {
    const h = harness();
    await h.enter(0.60);
    h.venue.books.set(REF, {});
    await h.run(120_000);
    expect(h.venue.events.filter(e => e.startsWith("cancel"))).toEqual([]);
    expect((await h.parent()).status).toBe("active");
    await h.pass(600_000);
    await h.settle();
    expect(h.prices()).toEqual([0.40, 0.41]);
    expect((await h.parent())).toMatchObject({ status: "active", makerCap: 0.55 });
  });

  it("resizes down on reprice after a partial fill and never up after a higher Q, while the cap rises with it", async () => {
    const h = harness();
    h.venue.books.set(REF, { bid: 0.40, ask: 0.70 });
    await h.enter(0.60);
    h.venue.confirm("order-1", 10);
    await h.pass(600_000);
    await h.settle();
    // Target at 0.41 is 60 × 2 × 0.19 = 22; 10 already filled.
    expect(h.sizes()).toEqual([24, 12]);
    h.clock.now += 1000;
    await h.enter(0.70, { qTs: h.clock.now });
    // The cap follows the higher Q: min(0.70 − 0.01, 0.70 − 0.05). The size does not.
    expect((await h.parent()).makerCap).toBe(0.65);
    await h.pass(600_000);
    await h.settle();
    expect(h.prices()).toEqual([0.40, 0.41, 0.42]);
    expect(h.sizes()).toEqual([24, 12, 12]);
    expect((await h.parent()).filledSize).toBe(10);
  });

  it("keeps a partial fill and ends the parent at its deadline without selling", async () => {
    const h = harness();
    await h.enter(0.60, { terms: { deadlineAt: START + 5 * 60_000 } });
    expect(h.venue.placements[0]!.intent.expiration).toBe((START + 5 * 60_000) / 1000);
    h.venue.confirm("order-1", 10);
    await h.run(5 * 60_000 + 20_000);
    const parent = await h.parent();
    expect(parent).toMatchObject({ status: "canceled", filledSize: 10, reservedNotionalUsd: 0 });
    expect(parent.cancelReason).toMatch(/deadline/);
    expect(h.venue.events).toContain("cancel:order-1");
    expect(h.venue.placements).toHaveLength(1);
    expect(h.venue.attempts.some(a => a.intent.side === "SELL")).toBe(false);
    expect(h.venue.holdings.get(token(REF))!.size).toBe(10);
  });

  it("keeps maker terms and ladder state across a restart", async () => {
    const h = harness();
    h.venue.books.set(REF, { bid: 0.40, ask: 0.45 });
    await h.enter(0.60);
    await h.pass(600_000);
    await h.settle();
    expect(h.prices()).toEqual([0.40, 0.41]);
    await h.restart();
    const parent = await h.parent();
    expect(parent).toMatchObject({ status: "active", makerPrice: 0.41, makerCap: 0.44 });
    expect(parent.provenance?.makerEntry).toEqual(h.terms());
    await h.pass(600_000);
    await h.settle();
    expect(h.prices()).toEqual([0.40, 0.41, 0.42]);
    expect(h.sizes()).toEqual([24, 22, 21]);
  });

  it("moves the cap with each newer Q, lowers the size and never raises it, and ends below the floor", async () => {
    const h = harness();
    h.venue.books.set(REF, { bid: 0.40, ask: 0.70 });
    await h.enter(0.60);
    expect((await h.parent()).makerCap).toBe(0.55);
    h.clock.now += 1000;
    await h.enter(0.55, { qTs: h.clock.now });
    expect((await h.parent())).toMatchObject({ makerCap: 0.50, qHeld: 0.55 });
    expect(h.venue.events).toContain("cancel:order-1");
    await h.settle();
    // 60 × 2 × (0.55 − 0.40) = 18.
    expect(h.sizes()).toEqual([24, 18]);
    h.clock.now += 1000;
    await h.enter(0.70, { qTs: h.clock.now });
    expect((await h.parent())).toMatchObject({ makerCap: 0.65, qHeld: 0.70 });
    // An older forecast is ignored.
    await h.enter(0.45, { qTs: START });
    expect((await h.parent()).status).toBe("active");
    await h.pass(600_000);
    await h.settle();
    expect(h.prices()).toEqual([0.40, 0.40, 0.41]);
    expect(h.sizes()).toEqual([24, 18, 18]);
    h.clock.now += 1000;
    await h.enter(0.44, { qTs: h.clock.now });
    await h.settle();
    expect(await h.parent()).toMatchObject({ status: "canceled", cancelReason: "gap at the working price fell below the floor on a newer forecast" });
    expect(h.venue.attempts.some(a => a.intent.side === "SELL")).toBe(false);
  });

  it("ends the parent on a strategy cancel without selling the fill", async () => {
    const h = harness();
    await h.enter(0.60);
    h.venue.confirm("order-1", 5);
    await h.pass();
    await h.act({ kind: "cancel", orderId: "order-1", marketRef: REF, reason: "strategy cancel" });
    await h.settle();
    expect(await h.parent()).toMatchObject({ status: "canceled", filledSize: 5, reservedNotionalUsd: 0 });
    expect(h.venue.attempts.some(a => a.intent.side === "SELL")).toBe(false);
    expect(h.venue.holdings.get(token(REF))!.size).toBe(5);
    await h.run(60_000);
    expect(h.venue.placements).toHaveLength(1);
  });

  it("refuses only the market whose event lookup fails", async () => {
    const h = harness();
    const OTHER = "KXOTHER-26DEC-B", BROKEN = "KXBROKEN-26DEC-C";
    h.venue.holdings.set(token(OTHER), { marketRef: OTHER, tokenId: token(OTHER), conditionId: `kalshi:${OTHER}`, outcome: "YES", side: "YES", size: 10, avgPrice: 0.5 });
    h.venue.failingEvents.add(OTHER).add(BROKEN);
    h.venue.books.set(BROKEN, { bid: 0.40, ask: 0.50 });
    await h.act(h.enterAction(0.60), h.enterAction(0.60, { ref: BROKEN }));
    expect(h.venue.placements.map(p => p.intent.marketRef)).toEqual([REF]);
    expect(h.logs.some(line => line.includes(`enter refused for ${BROKEN}: event identity unavailable`))).toBe(true);
    await h.run(60_000);
    expect((await h.parent()).status).toBe("active");
  });

  it("reads each resting parent's book at most every 20 seconds and skips order reads for unchanged resting orders", async () => {
    const h = harness();
    const refs = Array.from({ length: 8 }, (_, i) => `KXMANY-26DEC-${i}`);
    for (const ref of refs) h.venue.books.set(ref, { bid: 0.40, ask: 0.50 });
    await h.act(...refs.map(ref => h.enterAction(0.60, { ref })));
    expect(h.venue.placements).toHaveLength(8);
    const reads = new Map(h.venue.marketReads);
    const orderReads = h.venue.orderReads;
    await h.run(60_000);
    for (const ref of refs) expect(h.venue.marketReads.get(ref)! - reads.get(ref)!).toBeLessThanOrEqual(3);
    expect(h.venue.orderReads - orderReads).toBe(0);
    // Reads stay inside the 60-second stale-book cancel for minutes on end.
    await h.run(180_000);
    expect(h.venue.events.filter(e => e.startsWith("cancel"))).toEqual([]);
    for (const ref of refs) expect((await h.parent(ref)).status).toBe("active");
  });

  it("prunes terminal maker parents after three days and keeps other parents", async () => {
    const h = harness();
    const OTHER = "KXOTHER-26DEC-B";
    h.venue.books.set(OTHER, { bid: 0.30, ask: 0.35 });
    h.venue.holdings.set(token(OTHER), { marketRef: OTHER, tokenId: token(OTHER), conditionId: `kalshi:${OTHER}`, outcome: "YES", side: "YES", size: 10, avgPrice: 0.5 });
    await h.enter(0.60);
    h.venue.confirm("order-1", 24);
    await h.act({ kind: "exit", marketRef: OTHER, urgent: true, reason: "test exit" });
    await h.settle();
    let status = (await h.engine.predictionStatus())!;
    expect(status.parents.find(p => p.marketRef === REF)).toMatchObject({ status: "completed", filledSize: 24 });
    expect(status.parents.find(p => p.marketRef === OTHER && p.side === "SELL")).toMatchObject({ status: "completed" });
    await h.pass(3 * 86_400_000 - 60_000);
    status = (await h.engine.predictionStatus())!;
    expect(status.parents.some(p => p.marketRef === REF)).toBe(true);
    await h.pass(120_000);
    await h.pass();
    status = (await h.engine.predictionStatus())!;
    expect(status.parents.some(p => p.marketRef === REF)).toBe(false);
    expect(status.parents.find(p => p.marketRef === OTHER && p.side === "SELL")).toMatchObject({ status: "completed" });
  });

  it("retries a refused post-only order on a later pass, never in a loop and never crossing, then gives up", async () => {
    const h = harness();
    h.venue.rejectNext = 1;
    await h.enter(0.60);
    expect(h.venue.placements).toHaveLength(0);
    await h.run(15_000);
    expect(h.venue.attempts).toHaveLength(1);
    await h.run(10_000);
    expect(h.venue.attempts).toHaveLength(2);
    expect(h.venue.placements).toHaveLength(1);
    expect(h.venue.placements[0]!.intent).toMatchObject({ limitPrice: 0.40, postOnly: true });

    const g = harness();
    g.venue.rejectNext = 100;
    await g.enter(0.60);
    await g.run(180_000);
    const times = g.venue.attempts.map(a => a.at);
    expect(times).toHaveLength(5);
    for (let i = 1; i < times.length; i++) expect(times[i]! - times[i - 1]!).toBeGreaterThanOrEqual(20_000);
    expect(g.venue.attempts.every(a => a.intent.postOnly === true && a.intent.limitPrice < 0.50)).toBe(true);
    expect(await g.parent()).toMatchObject({ status: "canceled", cancelReason: "venue refused the maker order 5 times" });
  });

  // kalshi-pb, 2026-12-05: subaccount 5 has no permission for daily gold markets, and the parent
  // retried a 403 every ~25 s until it hit the five-refusal limit.
  it("ends a forbidden maker entry on the first 403", async () => {
    const h = harness();
    h.venue.forbidNext = 100;
    await h.enter(0.60);
    await h.run(180_000);
    expect(h.venue.attempts).toHaveLength(1);
    expect(h.venue.placements).toHaveLength(0);
    const parent = await h.parent();
    expect(parent).toMatchObject({ status: "canceled" });
    expect(parent?.cancelReason).toMatch(new RegExp(`^${VENUE_FORBIDDEN_REASON}: .*PERMISSION_DENIED_FOR_SUBTRADER`));
  });
});

describe("proper-bet executor review fixes", () => {
  it("applies a Q update from local state when the admission reconcile fails, so the ladder stops at the new cap", async () => {
    const h = harness();
    h.venue.books.set(REF, { bid: 0.40, ask: 0.70 });
    await h.enter(0.60);
    const id = (await h.parent()).id;
    expect((await h.parent()).makerCap).toBe(0.55);
    // The fills read is rate limited for the whole tick: its supervision fails and the
    // admission reconcile would fail the same way.
    h.venue.failSettlements = true;
    h.clock.now += 20_000;
    h.strategy.next = [h.enterAction(0.52, { qTs: h.clock.now, qUpdateFor: id })];
    await h.engine.tick();
    expect(h.logs.some(line => line.includes("prediction supervision deferred"))).toBe(true);
    expect(h.lastResult()).toEqual({ placed: false, executionId: id });
    expect(await h.parent()).toMatchObject({ id, status: "active", qHeld: 0.52, makerCap: 0.47 });
    // 60 × 2 × (0.52 − 0.40) = 14 < 24 resting: the order is canceled for the smaller target.
    expect(h.venue.events).toContain("cancel:order-1");
    h.venue.failSettlements = false;
    for (let i = 0; i < 12; i++) { await h.pass(600_000); await h.settle(); }
    expect(Math.max(...h.prices())).toBeCloseTo(0.47, 9);
    expect(h.venue.attempts.every(a => a.intent.limitPrice <= 0.47 + 1e-9 || a.at === START)).toBe(true);
    expect(h.sizes().slice(1).every(size => size <= 14)).toBe(true);
  });

  it("retries a failed reprice cancel and keeps the book validated, so the ladder continues instead of the stale cancel ending it", async () => {
    const h = harness();
    await h.enter(0.60);
    h.venue.books.set(REF, { bid: 0.43, ask: 0.50 });
    h.venue.cancelFailures = 4;
    await h.pass(65_000); // rested 65 s: the re-peg cancel times out
    expect(h.venue.cancelAttempts).toBe(1);
    const reads = h.venue.marketReads.get(REF)!;
    await h.run(90_000);
    // Sent again on the cancel backoff (5, 10, 20, 40 s) until the venue takes it.
    expect(h.venue.cancelAttempts).toBe(5);
    // The book is still read while the cancel is pending.
    expect(h.venue.marketReads.get(REF)! - reads).toBeGreaterThanOrEqual(3);
    expect(h.logs.some(line => line.includes("supervision stale"))).toBe(false);
    expect(await h.parent()).toMatchObject({ status: "active", makerPrice: 0.43 });
    expect(h.prices()).toEqual([0.40, 0.43]);
    expectMakerOnly(h.venue);
  });

  it("shortens the entry when a newer forecast moves its deadline earlier and replaces the resting order with the new venue expiry", async () => {
    const h = harness();
    await h.enter(0.60);
    const id = (await h.parent()).id;
    expect(h.venue.placements[0]!.intent.expiration).toBe(DEADLINE / 1000);
    h.clock.now += 60_000;
    const earlier = START + 2 * 3_600_000 - 120_000;
    await h.act(h.enterAction(0.60, { qTs: h.clock.now, qUpdateFor: id, terms: { deadlineAt: earlier } }));
    expect(h.lastResult()).toEqual({ placed: false, executionId: id });
    expect(await h.parent()).toMatchObject({ id, status: "active", deadlineAt: earlier });
    expect((await h.parent()).provenance?.makerEntry).toMatchObject({ deadlineAt: earlier });
    expect(h.venue.events).toContain("cancel:order-1");
    await h.settle();
    expect(h.venue.placements[1]!.intent).toMatchObject({ limitPrice: 0.40, size: 24, postOnly: true, expiration: earlier / 1000 });
    // A later forecast carrying the original deadline does not lengthen it.
    h.clock.now += 1000;
    await h.act(h.enterAction(0.60, { qTs: h.clock.now, qUpdateFor: id }));
    expect((await h.parent()).deadlineAt).toBe(earlier);
    await h.pass(earlier - h.clock.now - 10_000);
    await h.run(30_000);
    const parent = await h.parent();
    expect(parent).toMatchObject({ id, status: "canceled", reservedNotionalUsd: 0 });
    expect(parent.cancelReason).toMatch(/deadline/);
    expect(h.venue.placements.slice(1).every(p => p.intent.expiration! * 1000 <= earlier)).toBe(true);
    expect([...h.venue.orders.values()].some(order => order.status === "open")).toBe(false);
  });

  it("ends the entry when a newer forecast moves its deadline inside a minute", async () => {
    const h = harness();
    await h.enter(0.60);
    const id = (await h.parent()).id;
    h.clock.now += 60_000;
    await h.act(h.enterAction(0.60, { qTs: h.clock.now, qUpdateFor: id, terms: { deadlineAt: h.clock.now + 30_000 } }));
    expect(h.lastResult()).toEqual({ placed: false, executionId: id });
    expect(h.venue.events).toContain("cancel:order-1");
    await h.settle();
    expect(await h.parent()).toMatchObject({ id, status: "canceled", cancelReason: "maker entry deadline moved earlier by a newer forecast", reservedNotionalUsd: 0 });
    expect(h.venue.placements).toHaveLength(1);
  });

  it("sizes against a 6% event cap when the proper-bet config omits eventCapPct, and reads the key when set", async () => {
    // 200 × 2 × (0.90 − 0.40) = 200 contracts wanted; the event cap binds first.
    const h = harness({});
    await h.enter(0.90, { terms: { scale: 200 } });
    expect(h.venue.placements[0]!.intent.size).toBe(Math.floor(60 / unit(0.40)));
    const g = harness({ eventCapPct: 5 });
    await g.enter(0.90, { terms: { scale: 200 } });
    expect(g.venue.placements[0]!.intent.size).toBe(Math.floor(50 / unit(0.40)));
  });

  it("refuses a Q update whose parent has ended instead of admitting it as a new bet, and still re-admits a zero-fill market", async () => {
    const h = harness();
    await h.enter(0.60);
    const id = (await h.parent()).id;
    await h.act({ kind: "cancel", orderId: "order-1", marketRef: REF, reason: "strategy cancel" });
    await h.settle();
    expect(await h.parent()).toMatchObject({ id, status: "canceled", filledSize: 0 });
    h.clock.now += 6 * 60_000;
    await h.act(h.enterAction(0.62, { qTs: h.clock.now, qUpdateFor: id }));
    expect(h.lastResult()).toEqual({ placed: false });
    expect(h.venue.placements).toHaveLength(1);
    expect(h.logs.some(line => line.includes(`enter refused for ${REF}: Q update for an entry that is no longer working`))).toBe(true);
    // A new qualifying forecast is a new entry: a market whose order ended with zero fills may qualify again.
    await h.act(h.enterAction(0.62, { qTs: h.clock.now + 1 }));
    expect(h.lastResult().executionId).toBeDefined();
    expect(h.lastResult().executionId).not.toBe(id);
    expect(h.venue.placements).toHaveLength(2);
  });

  it("refuses a second entry in a market whose parent filled during the same tick, and in a market with a held position", async () => {
    const h = harness();
    await h.enter(0.60);
    const id = (await h.parent()).id;
    h.venue.confirm("order-1", 24);
    await h.pass(); // the fill is observed once; the parent stays active until the order is final
    expect((await h.parent()).status).toBe("active");
    h.clock.now += 6 * 60_000;
    // The strategy saw an active parent; the tick's own supervision completes it before the action runs.
    await h.act(h.enterAction(0.62, { qTs: h.clock.now }));
    expect(await h.parent()).toMatchObject({ id, status: "completed", filledSize: 24 });
    expect(h.lastResult()).toEqual({ placed: false });
    expect(h.logs.some(line => line.includes(`enter refused for ${REF}: market already has a filled entry`))).toBe(true);
    const HELD = "KXHELD-26DEC-D";
    h.venue.books.set(HELD, { bid: 0.40, ask: 0.50 });
    h.venue.holdings.set(token(HELD), { marketRef: HELD, tokenId: token(HELD), conditionId: `kalshi:${HELD}`, outcome: "YES", side: "YES", size: 5, avgPrice: 0.45 });
    await h.act(h.enterAction(0.60, { ref: HELD }));
    expect(h.lastResult()).toEqual({ placed: false });
    expect(h.logs.some(line => line.includes(`enter refused for ${HELD}: market already has a held position`))).toBe(true);
    expect(h.venue.placements).toHaveLength(1);
  });

  it("raises the cap on a newer, higher Q, so a bid inside the new cap is followed instead of ending the entry, with the size unchanged", async () => {
    const h = harness();
    h.venue.books.set(REF, { bid: 0.50, ask: 0.55 });
    await h.enter(0.58);
    // cap = min(0.55 − 0.01, 0.58 − 0.05) = 0.53; 60 × 2 × 0.08 = 9 contracts.
    expect(h.venue.placements[0]!.intent).toMatchObject({ limitPrice: 0.50, size: 9 });
    const id = (await h.parent()).id;
    h.venue.confirm("order-1", 3);
    h.clock.now += 120_000;
    await h.act(h.enterAction(0.70, { qTs: h.clock.now, qUpdateFor: id }));
    expect(await h.parent()).toMatchObject({ qHeld: 0.70, makerCap: 0.54 });
    // The new cap is min(0.58 − 0.01, 0.70 − 0.05) = 0.57, so a 0.54 bid still qualifies.
    h.venue.books.set(REF, { bid: 0.54, ask: 0.58 });
    await h.pass();
    await h.settle();
    expect(await h.parent()).toMatchObject({ id, status: "active", filledSize: 3, makerCap: 0.57, makerPrice: 0.54 });
    expect(h.prices()).toEqual([0.50, 0.54]);
    expect(h.sizes()).toEqual([9, 6]);
  });
});

describe("proper-bet entries at the ask on Kalshi in the engine", () => {
  const TAKE = { take: true, makerFeeRate: 0.07 };

  it("buys at the external ask with one limit order sized at the ask, and finishes when it fills", async () => {
    const h = harness();
    await h.enter(0.60, { terms: TAKE });
    expect(h.venue.placements).toHaveLength(1);
    // 60 × 2 × (0.60 − 0.50) = 12 contracts at the 0.50 ask.
    expect(h.venue.placements[0]!.intent).toMatchObject({ side: "BUY", limitPrice: 0.50, size: 12, tif: "GTC", postOnly: false, expiration: DEADLINE / 1000 });
    expect(h.logs.some(line => line.includes("prediction entry at the ask admitted"))).toBe(true);
    await h.run(120_000);
    expect(h.venue.attempts).toHaveLength(1);
    expect(await h.parent()).toMatchObject({ status: "completed", filledSize: 12 });
  });

  it("refuses an entry when Q − ask is under the floor", async () => {
    const h = harness();
    await h.enter(0.54, { terms: TAKE });
    expect(h.venue.attempts).toHaveLength(0);
    expect(h.logs.some(line => line.includes(`enter refused for ${REF}: gap at the ask is below the floor`))).toBe(true);
  });

  it("rests what the ask does not fill at its price, never reprices it and never sends a second order", async () => {
    const h = harness();
    h.venue.askSize = 5;
    await h.enter(0.60, { terms: TAKE });
    h.venue.books.set(REF, { bid: 0.40, ask: 0.53 });
    await h.run(30 * 60_000);
    expect(h.venue.attempts).toHaveLength(1);
    expect(h.venue.events.filter(e => e.startsWith("cancel:"))).toHaveLength(0);
    expect(await h.parent()).toMatchObject({ status: "active", filledSize: 5, makerPrice: 0.50 });
  });

  it("ends the entry when the venue refuses its order, without a retry", async () => {
    const h = harness();
    h.venue.rejectNext = 1;
    await h.enter(0.60, { terms: TAKE });
    await h.run(120_000);
    expect(h.venue.attempts).toHaveLength(1);
    expect(await h.parent()).toMatchObject({ status: "canceled", filledSize: 0 });
  });

  it("cancels the resting remainder when a newer Q puts its price under the floor", async () => {
    const h = harness();
    h.venue.askSize = 5;
    await h.enter(0.60, { terms: TAKE });
    const id = (await h.parent()).id;
    h.clock.now += 20_000;
    await h.act(h.enterAction(0.54, { qTs: h.clock.now, qUpdateFor: id, terms: TAKE }));
    await h.settle();
    expect(h.venue.events).toContain("cancel:order-1");
    expect(await h.parent()).toMatchObject({ status: "canceled", filledSize: 5, qHeld: 0.54,
      cancelReason: "gap at the working price fell below the floor on a newer forecast" });
    expect(h.venue.attempts).toHaveLength(1);
  });

  it("keeps the remainder resting at its size when a newer, lower Q still clears the floor at its price", async () => {
    const h = harness();
    h.venue.askSize = 5;
    await h.enter(0.60, { terms: TAKE });
    const id = (await h.parent()).id;
    h.clock.now += 20_000;
    // 60 × 2 × (0.58 − 0.50) = 9 < 5 filled + 7 resting; the order still rests, uncut.
    await h.act(h.enterAction(0.58, { qTs: h.clock.now, qUpdateFor: id, terms: TAKE }));
    await h.run(10 * 60_000);
    expect(h.venue.events.filter(e => e.startsWith("cancel:"))).toHaveLength(0);
    expect(h.venue.attempts).toHaveLength(1);
    expect(await h.parent()).toMatchObject({ status: "active", filledSize: 5, qHeld: 0.58 });
  });

  it("keeps the remainder resting when another trader bids above Q − floor", async () => {
    const h = harness();
    h.venue.askSize = 5;
    await h.enter(0.60, { terms: TAKE });
    h.venue.books.set(REF, { bid: 0.56, ask: 0.58 });
    await h.run(10 * 60_000);
    expect(h.venue.events.filter(e => e.startsWith("cancel:"))).toHaveLength(0);
    expect(await h.parent()).toMatchObject({ status: "active", filledSize: 5, makerPrice: 0.50 });
  });

  it("buys a sub-cent ask on a one-cent grid with a limit one tick up, never under the ask", async () => {
    const h = harness();
    h.venue.books.set(REF, { bid: 0.05, ask: 0.058 });
    await h.enter(0.30, { terms: TAKE });
    // Sized at the 0.06 limit: 60 × 2 × (0.30 − 0.06) = 28; Kalshi fills the offer at 0.058.
    expect(h.venue.placements[0]!.intent).toMatchObject({ limitPrice: 0.06, size: 28, postOnly: false });
    await h.run(60_000);
    expect(await h.parent()).toMatchObject({ status: "completed", filledSize: 28 });
  });

  it("sends its one order on a later pass when a submission stopped before the POST", async () => {
    const h = harness();
    h.venue.prepareMismatchNext = 1;
    await h.enter(0.60, { terms: TAKE });
    expect(h.venue.attempts).toHaveLength(0);
    expect(await h.parent()).toMatchObject({ status: "active", filledSize: 0 });
    await h.run(120_000);
    expect(h.venue.attempts).toHaveLength(1);
    expect(await h.parent()).toMatchObject({ status: "completed", filledSize: 12 });
  });
});
