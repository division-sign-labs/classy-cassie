// packages/core/test/prediction-venue.ts
// Full Polymarket account simulation shared by the adaptive-execution tests: a match changes
// cash and inventory only when its CONFIRMED record is exposed.
import type {
  Fill, Order, OrderAck, OrderBook, OrderIntent, OrderLifecycleHooks,
  Position, PredictionExecutionMarket, PredictionOrderState, VenueAccount, VenueAdapter,
} from "@quotient-forecasting/cassie-core";

export const ACCOUNT: VenueAccount = { venue: "polymarket", signerAddress: "0x01", funder: "0x02", signatureType: 3 };

export const KALSHI_ACCOUNT: VenueAccount = { venue: "kalshi", keyId: "test" };

export class PredictionVenue implements VenueAdapter {
  readonly id: "polymarket" | "kalshi";
  readonly verifiedAgainst = "2026-09-04";
  readonly placements: Array<{ orderId: string; intent: OrderIntent }> = [];
  readonly events: string[] = [];
  readonly marketsRead: string[] = [];
  readonly orders = new Map<string, { intent: OrderIntent; matched: number; status: "open" | "matched" | "canceled"; createdAt: number }>();
  readonly holdings = new Map<string, Position>();
  readonly settlements: Fill[] = [];
  cash = 1000;
  hidePositions = false;
  fakFillLimit = Infinity;
  readonly prices = { YES: { bid: 0.48, ask: 0.52 }, NO: { bid: 0.24, ask: 0.28 } };

  constructor(private readonly clock: { now: number }, id: "polymarket" | "kalshi" = "polymarket") { this.id = id; }
  async setup(): Promise<VenueAccount> { return this.id === "kalshi" ? KALSHI_ACCOUNT : ACCOUNT; }
  async fundingInstructions() { return { venue: this.id, addresses: [], summary: "fixture" }; }
  async awaitFunding() { return { asset: "pUSD", total: this.cash, available: this.cash }; }
  async balances() { return [{ asset: "pUSD", total: this.cash, available: this.cash }]; }
  async positions() { return this.hidePositions ? [] : [...this.holdings.values()].filter(position => position.size > 0).map(position => ({ ...position })); }
  async eventRef(marketRef: string) { return `event:${marketRef}`; }
  normalizeOrderSize(size: number) { return Math.floor((size + 1e-10) * 100) / 100; }
  async tokenBalance(_account: VenueAccount, tokenId: string) { return this.holdings.get(tokenId)?.size ?? 0; }
  async heartbeat() { this.events.push("heartbeat"); }

  async executionMarket(marketRef: string, outcome: "YES" | "NO"): Promise<PredictionExecutionMarket> {
    this.marketsRead.push(outcome);
    const tokenId = `${marketRef}:${outcome}`;
    const { bid, ask } = this.prices[outcome];
    const book: OrderBook = { marketRef, bids: [{ price: bid, size: 100000 }], asks: [{ price: ask, size: 100000 }], ts: this.clock.now };
    for (const order of this.orders.values()) {
      if (order.status !== "open" || order.intent.tokenId !== tokenId) continue;
      const levels = order.intent.side === "BUY" ? book.bids : book.asks;
      const level = levels.find(row => row.price === order.intent.limitPrice);
      if (level) level.size += order.intent.size - order.matched;
      else levels.push({ price: order.intent.limitPrice, size: order.intent.size - order.matched });
    }
    book.bids.sort((a, b) => b.price - a.price);
    book.asks.sort((a, b) => a.price - b.price);
    return { marketRef, tokenId, conditionId: `condition:${marketRef}`, outcome, tickSize: 0.01, minOrderSize: 1,
      acceptingOrders: true, observedAt: this.clock.now, book,
      quote: { marketRef, bid: book.bids[0]!.price, ask: book.asks[0]!.price, mid: (book.bids[0]!.price + book.asks[0]!.price) / 2,
        volume24h: 100000, spreadBps: (ask - bid) / ((bid + ask) / 2) * 10000, ts: this.clock.now } };
  }
  async book(marketRef: string) { return (await this.executionMarket(marketRef, "YES")).book; }
  async quote(marketRef: string) { return (await this.executionMarket(marketRef, "YES")).quote; }

  async placeOrderWithLifecycle(account: VenueAccount, intent: OrderIntent, hooks: OrderLifecycleHooks): Promise<OrderAck> {
    await hooks.onPrepared({ preparedHash: `prepared-${this.placements.length + 1}`, tokenId: intent.tokenId!, conditionId: intent.conditionId, outcome: intent.outcome });
    return this.placeOrder(account, intent);
  }
  async placeOrder(_account: VenueAccount, original: OrderIntent): Promise<OrderAck> {
    const outcome = original.outcome ?? "YES";
    const intent: OrderIntent = { ...original, tokenId: original.tokenId ?? `${original.marketRef}:${outcome}`, conditionId: `condition:${original.marketRef}`, outcome };
    const { bid, ask } = this.prices[outcome];
    const crossing = intent.side === "BUY" ? intent.limitPrice >= ask : intent.limitPrice <= bid;
    if (intent.postOnly && crossing) throw Object.assign(new Error("post-only crosses"), { submissionRejected: true, postOnlyRejected: true });
    const orderId = `order-${this.placements.length + 1}`;
    this.placements.push({ orderId, intent });
    this.events.push(`place:${orderId}:${intent.side}:${intent.tif}`);
    this.orders.set(orderId, { intent, matched: 0, status: "open", createdAt: this.clock.now });
    if (crossing) this.confirm(orderId, intent.tif === "FAK" ? Math.min(intent.size, this.fakFillLimit) : intent.size, intent.side === "BUY" ? ask : bid);
    else if (intent.tif === "FAK") this.orders.get(orderId)!.status = "canceled";
    const matched = this.orders.get(orderId)!.matched;
    if (intent.tif === "FAK" && matched < intent.size) this.orders.get(orderId)!.status = "canceled";
    return { orderId, clientId: intent.clientId, tokenId: intent.tokenId, status: matched === intent.size ? "filled" : "open",
      ...(matched > 0 ? { filledSize: matched, avgFillPrice: intent.side === "BUY" ? ask : bid } : {}) };
  }

  confirm(orderId: string, quantity: number, price?: number) {
    const order = this.orders.get(orderId)!;
    if (!(quantity > 0) || quantity > order.intent.size - order.matched + 1e-8) throw new Error("invalid fixture match quantity");
    const intent = order.intent;
    const fillPrice = price ?? intent.limitPrice;
    const current = this.holdings.get(intent.tokenId!);
    const oldSize = current?.size ?? 0;
    const nextSize = intent.side === "BUY" ? oldSize + quantity : oldSize - quantity;
    if (nextSize < -1e-8) throw new Error("fixture oversell");
    this.cash += (intent.side === "BUY" ? -1 : 1) * quantity * fillPrice;
    this.holdings.set(intent.tokenId!, {
      marketRef: intent.marketRef, tokenId: intent.tokenId, conditionId: intent.conditionId, outcome: intent.outcome,
      side: intent.outcome!, size: Math.max(0, nextSize), avgPrice: intent.side === "BUY" ? (oldSize * (current?.avgPrice ?? 0) + quantity * fillPrice) / nextSize : current!.avgPrice,
    });
    order.matched += quantity;
    if (order.matched + 1e-8 >= intent.size) order.status = "matched";
    this.settlements.push({ id: `fill-${this.settlements.length + 1}`, orderId, ...(intent.postOnly ? { makerOrderId: orderId } : {}),
      marketRef: intent.marketRef, tokenId: intent.tokenId, conditionId: intent.conditionId, outcome: intent.outcome, side: intent.side,
      size: quantity, matchedAmountDelta: quantity, price: fillPrice, ts: this.clock.now, settlementStatus: "CONFIRMED", fee: 0 });
  }
  async executionOrder(_account: VenueAccount, orderId: string): Promise<PredictionOrderState | null> {
    const order = this.orders.get(orderId);
    return order ? { orderId, status: order.status, size: order.intent.size, matchedSize: order.matched, observedAt: this.clock.now } : null;
  }
  async openOrders(): Promise<Order[]> {
    return [...this.orders].filter(([, order]) => order.status === "open").map(([id, order]) => ({
      id, marketRef: order.intent.marketRef, tokenId: order.intent.tokenId, conditionId: order.intent.conditionId, outcome: order.intent.outcome,
      side: order.intent.side, size: order.intent.size, filledSize: order.matched, price: order.intent.limitPrice,
      status: order.matched > 0 ? "partial" : "open", createdAt: order.createdAt,
    }));
  }
  async fills(_account: VenueAccount, sinceTs: number) { return this.settlements.filter(fill => fill.ts >= sinceTs); }
  async tradeSettlements(account: VenueAccount, sinceTs: number) { return this.fills(account, sinceTs); }
  async cancelOrderChecked(_account: VenueAccount, orderId: string): Promise<{ status: "canceled" | "not-canceled"; reason?: string }> {
    const order = this.orders.get(orderId);
    if (!order || order.status === "matched") return { status: "not-canceled", reason: "missing or matched" };
    order.status = "canceled";
    this.events.push(`cancel:${orderId}`);
    return { status: "canceled" };
  }
  async cancelOrder(account: VenueAccount, orderId: string) {
    if ((await this.cancelOrderChecked(account, orderId)).status !== "canceled") throw new Error("unconfirmed cancellation");
  }
  async cancelAll(account: VenueAccount) {
    for (const order of await this.openOrders()) await this.cancelOrder(account, order.id);
  }
}
