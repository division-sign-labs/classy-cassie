// strategies/proper-bet/test/helpers.ts
// A fake StrategyContext for proper-bet ticks: graph feed stub, Kalshi-like venue stub
// (marketStats, executionMarket, seriesFee, balances), memory map, positions and an executor
// snapshot.
import type {
  Action,
  BookLevel,
  GraphForecast,
  Logger,
  Order,
  Position,
  PredictionExecutionMarket,
  SeriesFee,
  StrategyContext,
  StrategyMemory,
} from "@quotient-forecasting/cassie-core";

export const NOW = Date.parse("2026-12-04T18:00:00Z");
export const MIN = 60_000;
export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;

export class MemoryMap implements StrategyMemory {
  store = new Map<string, unknown>();
  async get<T>(key: string): Promise<T | undefined> { return this.store.get(key) as T | undefined; }
  async set<T>(key: string, value: T): Promise<void> { this.store.set(key, JSON.parse(JSON.stringify(value))); }
}

export interface Mkt {
  shard?: { index: number; cash: number; updatedAt: number };
  yesBid: number;
  yesAsk: number;
  volume24h?: number;
  status?: string;
  fractional?: boolean;
  /** Ask sizes on the YES / NO books (two levels each, 1c apart). */
  yesAskSizes?: [number, number];
  noAskSizes?: [number, number];
}

export interface ParentInit {
  id?: string;
  ref: string;
  outcome?: "YES" | "NO";
  side?: "BUY" | "SELL";
  status?: "active" | "canceling" | "completed" | "canceled";
  filledSize?: number;
  reserved?: number;
  admittedAt?: number;
  provenance?: Record<string, unknown>;
  makerPrice?: number;
  arrivalBid?: number;
  cancelReason?: string;
}

export interface World {
  now: number;
  forecasts: GraphForecast[];
  markets: Record<string, Mkt>;
  positions: Position[];
  openOrders: Order[];
  parents: Array<Record<string, unknown>>;
  memory: MemoryMap;
  equity: number;
  cash?: number;
  fees: Record<string, SeriesFee | Error | undefined>;
  feedCalls: number[];
  statsCalls: string[][];
  bookCalls: string[];
  feeCalls: string[];
  info: string[];
  warn: string[];
  noFeed?: boolean;
  feedFails?: boolean;
  statsFail?: boolean;
}

export function world(p: Partial<World> = {}): World {
  return {
    now: NOW, forecasts: [], markets: {}, positions: [], openOrders: [], parents: [], memory: new MemoryMap(), equity: 500,
    fees: {}, feedCalls: [], statsCalls: [], bookCalls: [], feeCalls: [], info: [], warn: [], ...p,
  };
}

function levels(best: number, sizes: [number, number]): BookLevel[] {
  return [{ price: round(best), size: sizes[0] }, { price: round(best + 0.01), size: sizes[1] }];
}

const round = (x: number) => Math.round(x * 1e6) / 1e6;

export function executionMarket(w: World, ref: string, side: "YES" | "NO"): PredictionExecutionMarket {
  const m = w.markets[ref];
  if (!m) throw new Error(`no market ${ref}`);
  const bid = side === "YES" ? m.yesBid : round(1 - m.yesAsk);
  const ask = side === "YES" ? m.yesAsk : round(1 - m.yesBid);
  const sizes = (side === "YES" ? m.yesAskSizes : m.noAskSizes) ?? [300, 300];
  return {
    marketRef: ref, conditionId: ref, tokenId: `${ref}:${side}`, outcome: side, tickSize: 0.01, minOrderSize: m.fractional ? 0.01 : 1,
    acceptingOrders: true, observedAt: w.now,
    book: { marketRef: ref, bids: [{ price: bid, size: 200 }, { price: round(bid - 0.01), size: 200 }], asks: levels(ask, sizes), ts: w.now },
    quote: { marketRef: ref, bid, ask, mid: (bid + ask) / 2, volume24h: m.volume24h ?? 1000, spreadBps: 0, ts: w.now },
  };
}

export function ctxFor(w: World, config: unknown = {}): StrategyContext {
  const log: Logger = {
    debug: () => {},
    info: (msg) => { w.info.push(msg); },
    warn: (msg) => { w.warn.push(msg); },
    error: (msg) => { w.warn.push(msg); },
  };
  return {
    botId: "t", venueId: "kalshi", config,
    signals: {
      latest: async () => [],
      ...(w.noFeed ? {} : {
        allForecasts: async ({ sinceMs }: { sinceMs: number }) => {
          w.feedCalls.push(sinceMs);
          if (w.feedFails) throw new Error("graph down");
          return w.forecasts.filter((f) => f.availableAt > sinceMs - 2 * MIN);
        },
      }),
    },
    venue: {
      balances: async () => [{ asset: "USD", total: w.cash ?? w.equity, available: w.cash ?? w.equity }],
      positions: async () => w.positions, openOrders: async () => w.openOrders, fills: async () => [],
      book: async (ref) => executionMarket(w, ref, "YES").book,
      quote: async (ref) => executionMarket(w, ref, "YES").quote,
      marketStats: async (refs) => {
        w.statsCalls.push([...refs]);
        if (w.statsFail) throw new Error("kalshi 503");
        return refs.filter((r) => w.markets[r]).map((r) => {
          const m = w.markets[r]!;
          return { marketRef: r, status: m.status ?? "active", yesBid: m.yesBid, yesAsk: m.yesAsk, volume24h: m.volume24h ?? 1000, fractionalTrading: m.fractional ?? false, shard: m.shard };
        });
      },
      executionMarket: async (ref, side) => { w.bookCalls.push(`${ref}:${side}`); return executionMarket(w, ref, side); },
      seriesFee: async (series) => {
        w.feeCalls.push(series);
        const fee = w.fees[series];
        if (fee instanceof Error) throw fee;
        return fee ?? { feeType: "quadratic", feeMultiplier: 1 };
      },
    },
    positions: w.positions, openOrders: w.openOrders, equity: w.equity, log, now: () => w.now, memory: w.memory,
    execution: { parents: w.parents as never, blocked: false, entryCooldowns: {}, dailySpentUsd: {} },
  };
}

let seq = 0;

export function forecast(p: {
  ref: string; q: number; id?: string; at?: number; kind?: "sports" | "politics" | "commodity" | "economy";
  kickoffAt?: number; closesAt?: number; series?: string; event?: string; category?: string; sport?: string; league?: string;
  assets?: string[]; forecasterId?: string; refreshReason?: string; closed?: boolean; noKickoff?: boolean;
}): GraphForecast {
  const kind = p.kind ?? "sports";
  const at = p.at ?? NOW - 10 * MIN;
  const prefix = p.ref.split("-")[0]!;
  const i = p.ref.lastIndexOf("-");
  const base: GraphForecast = {
    forecastId: p.id ?? `f${++seq}`, availableAt: at, createdAt: at, probYes: p.q, marketRef: p.ref,
    eventRef: p.event ?? (i > 0 ? p.ref.slice(0, i) : p.ref), seriesTicker: p.series ?? prefix, closed: p.closed ?? false,
    assetTickers: p.assets ?? [], tags: [],
    ...(p.forecasterId ? { forecasterId: p.forecasterId } : {}), ...(p.refreshReason ? { refreshReason: p.refreshReason } : {}),
  };
  if (kind === "sports") {
    return { ...base, sport: p.sport ?? "basketball", league: p.league ?? "nba", category: p.category ?? "Sports",
      closesAt: p.closesAt ?? NOW + 14 * DAY, ...(p.noKickoff ? {} : { kickoffAt: p.kickoffAt ?? NOW + 6 * HOUR }) };
  }
  if (kind === "commodity") {
    return { ...base, category: p.category ?? "Commodities", assetTickers: p.assets ?? ["WTI"], closesAt: p.closesAt ?? NOW + 20 * HOUR };
  }
  if (kind === "economy") return { ...base, category: p.category ?? "Economics", closesAt: p.closesAt ?? NOW + 2 * DAY };
  return { ...base, category: p.category ?? "Politics", closesAt: p.closesAt ?? NOW + 3 * DAY };
}

export function parent(p: ParentInit): Record<string, unknown> {
  return {
    id: p.id ?? `parent-${p.ref}`, marketRef: p.ref, tokenId: `${p.ref}:${p.outcome ?? "YES"}`, conditionId: p.ref, outcome: p.outcome ?? "YES",
    side: p.side ?? "BUY", status: p.status ?? "active", admittedAt: p.admittedAt ?? NOW - 5 * MIN, deadlineAt: NOW + HOUR,
    filledSize: p.filledSize ?? 0, filledNotionalUsd: 0, feeUsd: 0, reservedNotionalUsd: p.reserved ?? 0, reservedSize: 0, remainingSize: 0,
    priorMarketSize: 0, childOrderIds: [], reason: "test", urgent: false,
    ...(p.provenance ? { provenance: p.provenance } : {}), ...(p.makerPrice !== undefined ? { makerPrice: p.makerPrice } : {}),
    ...(p.arrivalBid !== undefined ? { arrivalBid: p.arrivalBid } : {}),
    ...(p.cancelReason !== undefined ? { cancelReason: p.cancelReason } : {}),
  };
}

export function position(ref: string, size: number, avgPrice: number, side: "YES" | "NO" = "YES"): Position {
  return { marketRef: ref, side, size, avgPrice };
}

export const enters = (a: Action[]) => a.filter((x): x is Extract<Action, { kind: "enter" }> => x.kind === "enter");
export const cancels = (a: Action[]) => a.filter((x): x is Extract<Action, { kind: "cancel" }> => x.kind === "cancel");
