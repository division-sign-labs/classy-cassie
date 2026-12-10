// packages/runtime-node/test/api-forecast-feed.test.ts
// The Quotient API forecast feed: /latest event mapping, parity with the graph feed's rows,
// cache and exclusions, failure handling, and proper-bet's choice between the API and the graph.

import { describe, expect, it, vi } from "vitest";
import { int } from "neo4j-driver";
import { BotConfigSchema, type Logger } from "@quotient-forecasting/cassie-core";
import { classifyForecast, ProperBetConfigSchema } from "@quotient-forecasting/strategy-proper-bet";
import {
  apiForecastFromEvent,
  ApiForecastSource,
  DEFAULT_API_FORECAST_POLL_MS,
  hasClassificationFields,
  LATEST_PATH,
} from "../src/api-forecast-feed.js";
import {
  DEFAULT_EXCLUDED_FORECASTERS,
  DEFAULT_EXCLUDED_REFRESH_REASONS,
  GraphForecastSource,
  graphForecastFromRow,
} from "../src/graph-forecast-feed.js";
import { buildProperBetForecastFeed, configuredForecastPollMs, type BotRuntimeOptions } from "../src/service.js";

const HOUR = 3_600_000;
const T0 = Date.parse("2026-12-10T12:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();

interface EventInput {
  id: string;
  ticker?: string;
  venue?: string;
  q?: number;
  createdAt?: number;
  availableAt?: number | null;
  forecasterId?: string | null;
  refreshReason?: string | null;
  market?: Record<string, unknown>;
}

/** A sports forecast event in the API 21.2.0 shape. */
function sportsEvent(input: EventInput): Record<string, unknown> {
  const createdAt = input.createdAt ?? T0 - 60_000;
  return {
    type: "forecast",
    id: `forecast:${input.id}:kalshi:${input.ticker ?? "KXNBAGAME-26DEC11BOSNYK-BOS"}`,
    occurred_at: iso(createdAt),
    source: null,
    market: {
      venue: input.venue ?? "kalshi",
      nativeMarketId: input.ticker ?? "KXNBAGAME-26DEC11BOSNYK-BOS",
      nativeEventId: "KXNBAGAME-26DEC11BOSNYK",
      seriesTicker: "KXNBAGAME",
      question: "Boston wins",
      relationships: { assets: [], markets: [], signals: [], truncated: { assets: false, markets: false, signals: false } },
      sports: { sport: "basketball", league: "nba", game_key: "nba|boston|new-york|20261211T0000", game_title: "Celtics at Knicks",
        kickoff_at: iso(T0 + 24 * HOUR), yes_side: { code: "bos", name: "Boston", canonical_name: "Boston Celtics" } },
      venue_category: "Sports",
      event_tags: [],
      closes_at: iso(T0 + 72 * HOUR),
      resolves_at: iso(T0 + 30 * HOUR),
      closed: false,
      ...input.market,
    },
    forecast: {
      id: input.id,
      probability: input.q ?? 0.62,
      created_at: iso(createdAt),
      ...(input.availableAt === null ? {} : { available_at: iso(input.availableAt ?? createdAt) }),
      forecaster_id: input.forecasterId === undefined ? "quotient-ai-sports-adapter" : input.forecasterId,
      refresh_reason: input.refreshReason === undefined ? "sports_daily" : input.refreshReason,
      headline: null,
      thesis: null,
    },
    price_review: null,
  };
}

/** A geopolitics market: classified by its venue category and event tags, timed by its close. */
function worldEvent(id: string): Record<string, unknown> {
  return sportsEvent({
    id,
    ticker: "KXCEASEFIRE-26DEC31-UKR",
    refreshReason: "daily",
    forecasterId: "quotient-ai-adapter",
    market: {
      nativeEventId: "KXCEASEFIRE-26DEC31",
      seriesTicker: "KXCEASEFIRE",
      question: "Ceasefire in Ukraine by Dec 31?",
      sports: null,
      venue_category: "World",
      event_tags: ["Ukraine", "Geopolitics"],
      closes_at: iso(T0 + 3 * 24 * HOUR),
      resolves_at: iso(T0 + 4 * 24 * HOUR),
    },
  });
}

function logger(): Logger & { info: ReturnType<typeof vi.fn>; warn: ReturnType<typeof vi.fn>; error: ReturnType<typeof vi.fn> } {
  return { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

class FakeApi {
  events: Record<string, unknown>[] = [];
  status = 200;
  calls: { url: URL; headers: Record<string, string> }[] = [];
  readonly fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    this.calls.push({ url: new URL(String(input)), headers: Object.fromEntries(new Headers(init?.headers).entries()) });
    if (this.status !== 200) return jsonResponse({ error: "failed" }, this.status);
    return jsonResponse({ as_of: iso(T0), window: { hours: 6 }, types: ["forecast"], events: this.events, count: this.events.length });
  }) as unknown as typeof fetch;
}

function feed(api: FakeApi, options: { now?: () => number; log?: Logger; pollMs?: number } = {}) {
  return new ApiForecastSource({
    baseUrl: "https://gateway.test.invalid",
    token: "test-quotient-key",
    excludeForecasters: DEFAULT_EXCLUDED_FORECASTERS,
    excludeRefreshReasons: DEFAULT_EXCLUDED_REFRESH_REASONS,
    log: options.log ?? logger(),
    now: options.now ?? (() => T0),
    fetchImpl: api.fetch,
    ...(options.pollMs !== undefined ? { pollMs: options.pollMs } : {}),
  });
}

describe("apiForecastFromEvent", () => {
  it("maps a /latest sports event to the row the graph feed reads for the same forecast", () => {
    const fromApi = apiForecastFromEvent(sportsEvent({ id: "f-1", createdAt: T0 - 120_000, availableAt: T0 - 60_000 }));
    const fromGraph = graphForecastFromRow({
      forecastId: "f-1",
      availableAtMs: int(T0 - 60_000),
      createdAtMs: int(T0 - 120_000),
      q: 0.62,
      forecasterId: "quotient-ai-sports-adapter",
      refreshReason: "sports_daily",
      ticker: "KXNBAGAME-26DEC11BOSNYK-BOS",
      eventTicker: "KXNBAGAME-26DEC11BOSNYK",
      seriesTicker: "KXNBAGAME",
      question: "Boston wins",
      yesOutcomeLabel: null,
      closed: false,
      closesAt: int(Math.floor((T0 + 72 * HOUR) / 1000)),
      resolvesAt: int(Math.floor((T0 + 30 * HOUR) / 1000)),
      sport: "basketball",
      league: "nba",
      category: "Sports",
      assetTickers: [],
      tags: [],
      kickoffAt: int(Math.floor((T0 + 24 * HOUR) / 1000)),
      gameKey: "nba|boston|new-york|20261211T0000",
      gameSide: "bos",
    });
    expect(fromApi).toEqual(fromGraph);
  });

  it("reads asset tickers from the market's relationships and tags from event_tags", () => {
    const row = apiForecastFromEvent(sportsEvent({
      id: "f-cu",
      ticker: "KXCOPPERD-26DEC11-T5.40",
      market: {
        sports: null,
        seriesTicker: "KXCOPPERD",
        venue_category: "Financials",
        event_tags: ["Commodities"],
        relationships: { assets: [{ ticker: "COPPER" }, { ticker: null }], markets: [], signals: [] },
      },
    }));
    expect(row).toMatchObject({ assetTickers: ["COPPER"], tags: ["Commodities"], category: "Financials", seriesTicker: "KXCOPPERD" });
    expect(row).not.toHaveProperty("sport");
    expect(row).not.toHaveProperty("kickoffAt");
  });

  it("falls back to created_at when an older API sends no available_at", () => {
    expect(apiForecastFromEvent(sportsEvent({ id: "f-old", createdAt: T0 - 5_000, availableAt: null }))).toMatchObject({ availableAt: T0 - 5_000, createdAt: T0 - 5_000 });
  });

  it("drops anything but a Kalshi forecast with a usable Q", () => {
    expect(apiForecastFromEvent(sportsEvent({ id: "pm", venue: "polymarket" }))).toBeUndefined();
    expect(apiForecastFromEvent({ ...sportsEvent({ id: "a" }), type: "article" })).toBeUndefined();
    expect(apiForecastFromEvent({ ...sportsEvent({ id: "n" }), forecast: null })).toBeUndefined();
    expect(apiForecastFromEvent(sportsEvent({ id: "hi", q: 1.2 }))).toBeUndefined();
    expect(apiForecastFromEvent(sportsEvent({ id: "no-ticker", market: { nativeMarketId: "" } }))).toBeUndefined();
    expect(apiForecastFromEvent(null)).toBeUndefined();
  });

  it("gives proper-bet what it needs to classify and time a non-sports market", () => {
    const row = apiForecastFromEvent(worldEvent("f-world"))!;
    const cfg = ProperBetConfigSchema.parse({});
    const candidate = classifyForecast(row, cfg, T0);
    expect(candidate).toMatchObject({ topic: "geopolitics", closesAt: T0 + 3 * 24 * HOUR, eventRef: "KXCEASEFIRE-26DEC31" });
  });

  it("knows when a market lacks the API 21.2.0 fields", () => {
    const market = sportsEvent({ id: "x" }).market as Record<string, unknown>;
    expect(hasClassificationFields(market)).toBe(true);
    const { venue_category: _c, event_tags: _t, closes_at: _a, resolves_at: _r, closed: _x, ...older } = market;
    expect(hasClassificationFields(older)).toBe(false);
  });
});

describe("ApiForecastSource", () => {
  it("reads the full 6 h window of forecasts with the key header", async () => {
    const api = new FakeApi();
    api.events = [sportsEvent({ id: "f-1" })];
    const source = feed(api);
    await source.pollOnce();
    expect(api.calls).toHaveLength(1);
    const call = api.calls[0]!;
    expect(call.url.origin + call.url.pathname).toBe(`https://gateway.test.invalid${LATEST_PATH}`);
    expect(call.url.searchParams.get("hours")).toBe("6");
    expect(call.url.searchParams.get("types")).toBe("forecast");
    expect(call.headers["x-quotient-api-key"]).toBe("test-quotient-key");
    expect((await source.allForecasts({ sinceMs: 0 })).map((row) => row.forecastId)).toEqual(["f-1"]);
    expect(source.refreshedAt()).toBe(T0);
  });

  it("dedupes by forecast id, applies the exclusions, and serves rows after the cursor less 10 min", async () => {
    const api = new FakeApi();
    api.events = [
      sportsEvent({ id: "early", availableAt: T0 - 3 * HOUR }),
      sportsEvent({ id: "late", availableAt: T0 - 5 * 60_000 }),
      sportsEvent({ id: "rescore", forecasterId: "quotient-ai-sports-member-rescore" }),
      sportsEvent({ id: "live", refreshReason: "sports_live" }),
      sportsEvent({ id: "pm", venue: "polymarket" }),
    ];
    const source = feed(api);
    await source.pollOnce();
    await source.pollOnce();
    expect((await source.allForecasts({ sinceMs: 0 })).map((row) => row.forecastId)).toEqual(["early", "late"]);
    expect((await source.allForecasts({ sinceMs: T0 })).map((row) => row.forecastId)).toEqual(["late"]);
  });

  it("keeps rows across reads for 30 h and drops older ones", async () => {
    const api = new FakeApi();
    let now = T0;
    const source = feed(api, { now: () => now });
    api.events = [sportsEvent({ id: "old", availableAt: T0 - HOUR })];
    await source.pollOnce();
    api.events = [sportsEvent({ id: "new", availableAt: T0 + 2 * HOUR })];
    now = T0 + 2 * HOUR;
    await source.pollOnce();
    expect((await source.allForecasts({ sinceMs: 0 })).map((row) => row.forecastId)).toEqual(["old", "new"]);
    now = T0 + 30 * HOUR;
    api.events = [];
    await source.pollOnce();
    expect((await source.allForecasts({ sinceMs: 0 })).map((row) => row.forecastId)).toEqual(["new"]);
  });

  it("keeps the cache through a failed read and logs the failure", async () => {
    const api = new FakeApi();
    const log = logger();
    const source = feed(api, { log });
    api.events = [sportsEvent({ id: "f-1" })];
    await source.pollOnce();
    api.status = 503;
    await source.pollOnce();
    expect(log.warn).toHaveBeenCalledWith(expect.stringMatching(/\/api\/v1\/latest read failed; serving 1 cached forecasts/));
    expect((await source.allForecasts({ sinceMs: 0 })).map((row) => row.forecastId)).toEqual(["f-1"]);
    api.status = 200;
    await source.pollOnce();
    expect(log.info).toHaveBeenLastCalledWith(expect.stringMatching(/API reads recovered/));
  });

  it("names a refused key or exhausted credits", async () => {
    for (const [status, why] of [[401, "key refused"], [402, "out of Quotient credits"]] as const) {
      const api = new FakeApi();
      api.status = status;
      const log = logger();
      await feed(api, { log }).pollOnce();
      expect(log.error).toHaveBeenCalledWith(expect.stringContaining(`(${status}, `));
      expect(log.error).toHaveBeenCalledWith(expect.stringContaining(why));
    }
  });

  it("warns once when the API is older than 21.2.0", async () => {
    const api = new FakeApi();
    const log = logger();
    const source = feed(api, { log });
    const event = sportsEvent({ id: "f-1" });
    const { venue_category: _c, event_tags: _t, closes_at: _a, resolves_at: _r, closed: _x, ...market } = event.market as Record<string, unknown>;
    api.events = [{ ...event, market }];
    await source.pollOnce();
    await source.pollOnce();
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining("API 21.2.0"));
    expect((await source.allForecasts({ sinceMs: 0 })).map((row) => row.forecastId)).toEqual(["f-1"]);
  });

  it("check() makes one read, keeps it, and throws when the read fails", async () => {
    const api = new FakeApi();
    api.events = [sportsEvent({ id: "f-1" }), sportsEvent({ id: "f-2", refreshReason: "sports_live" }), sportsEvent({ id: "pm", venue: "polymarket" })];
    const source = feed(api);
    await expect(source.check()).resolves.toMatchObject({ count: 2, cached: 1, windowHours: 6, refreshedAt: T0 });
    api.status = 500;
    await expect(source.check()).rejects.toThrow(/\/api\/v1\/latest → 500/);
  });

  it("needs a key and a positive interval, and defaults to 10 minutes", () => {
    const api = new FakeApi();
    expect(feed(api).pollMs).toBe(DEFAULT_API_FORECAST_POLL_MS);
    expect(DEFAULT_API_FORECAST_POLL_MS).toBe(600_000);
    expect(() => feed(api, { pollMs: 0 })).toThrow(/greater than zero/);
    expect(() => new ApiForecastSource({ baseUrl: "https://gateway.test.invalid", token: "", excludeForecasters: [], excludeRefreshReasons: [], log: logger() }))
      .toThrow(/needs a Quotient API key/);
  });

  it("makes no read after close", async () => {
    const api = new FakeApi();
    const source = feed(api);
    source.start();
    await source.close();
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(api.calls).toHaveLength(0);
    expect(source.closed).toBe(true);
  });
});

describe("proper-bet forecast feed choice", () => {
  const config = (strategyConfig: Record<string, unknown> = {}) =>
    BotConfigSchema.parse({ id: "pb-test", venue: "kalshi", strategy: { id: "proper-bet", config: strategyConfig }, tickIntervalMin: 1 });
  const opts = (extra: Partial<BotRuntimeOptions>, strategyConfig?: Record<string, unknown>): BotRuntimeOptions => ({
    config: config(strategyConfig), account: { venue: "kalshi", keyId: "test" }, statePath: "/nonexistent/bot.sqlite", runtime: "local",
    log: { info() {}, warn() {}, error() {}, debug() {} }, ...extra,
  });
  const graph = { uri: "neo4j+s://graph.test.invalid", user: "reader", password: "not-a-real-password" };

  it("reads the Quotient API whenever the runtime has a key, even with graph credentials", async () => {
    const source = buildProperBetForecastFeed(opts({ quotientToken: "test-quotient-key", graph }));
    await source.close();
    expect(source).toBeInstanceOf(ApiForecastSource);
  });

  it("falls back to the graph with no key", async () => {
    const source = buildProperBetForecastFeed(opts({ graph }));
    await source.close();
    expect(source).toBeInstanceOf(GraphForecastSource);
  });

  it("asks for a Quotient API key when it has neither", () => {
    expect(() => buildProperBetForecastFeed(opts({}))).toThrow(/needs a Quotient API key \(QUOTIENT_API_KEY/);
  });

  it("polls every 600 s on the API and 60 s on the graph unless forecastPollSec is set", () => {
    expect(configuredForecastPollMs(config(), "api")).toBe(600_000);
    expect(configuredForecastPollMs(config(), "graph")).toBe(60_000);
    expect(configuredForecastPollMs(config({ forecastPollSec: 120 }), "api")).toBe(120_000);
    expect(() => configuredForecastPollMs(config({ forecastPollSec: 0 }), "api")).toThrow(/greater than zero/);
  });
});
