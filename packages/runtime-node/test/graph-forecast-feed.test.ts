// packages/runtime-node/test/graph-forecast-feed.test.ts
// The Neo4j forecast feed: row mapping, cursor and dedupe, late commits, failure handling.

import { describe, expect, it, vi } from "vitest";
import { int } from "neo4j-driver";
import type { Logger } from "@quotient-forecasting/cassie-core";
import {
  DEFAULT_EXCLUDED_FORECASTERS,
  DEFAULT_EXCLUDED_REFRESH_REASONS,
  GRAPH_CHECK_QUERY,
  GRAPH_FORECAST_QUERY,
  GraphForecastSource,
  graphConnectionFromEnv,
  graphForecastFromRow,
  isGraphAuthError,
  type GraphDriverLike,
  type GraphQueryConfig,
} from "../src/graph-forecast-feed.js";

const HOUR = 3_600_000;
const T0 = Date.parse("2026-12-04T12:00:00.000Z");

interface StoredForecast {
  forecastId: string;
  createdAt: number;
  availableAt: number;
  q: number;
  ticker?: string;
}

function row(f: StoredForecast): Record<string, unknown> {
  return {
    forecastId: f.forecastId,
    availableAtMs: int(f.availableAt),
    createdAtMs: int(f.createdAt),
    q: f.q,
    forecasterId: "quotient-ai-sports-adapter",
    refreshReason: "sports_daily",
    ticker: f.ticker ?? `KXNBAGAME-26DEC05BOSNYK-${f.forecastId}`,
    eventTicker: "KXNBAGAME-26DEC05BOSNYK",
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
    gameKey: "nba|boston|new-york|20261206T0000",
    gameSide: "boston",
  };
}

/**
 * In-memory graph that applies the poll query's time filters to its stored forecasts:
 * createdAt > cursor − 6h, availableAt > cursor − 10 min, and only forecasts already
 * committed at the clock's current time.
 */
class FakeGraph {
  forecasts: StoredForecast[] = [];
  calls: { query: string; parameters: Record<string, unknown>; config: GraphQueryConfig }[] = [];
  closed = 0;
  failWith?: unknown;
  hang = false;
  constructor(private readonly clock: () => number) {}

  driver(): GraphDriverLike {
    return {
      read: async (query, parameters, config) => {
        this.calls.push({ query, parameters, config });
        if (this.hang) return new Promise(() => undefined);
        if (this.failWith) throw this.failWith;
        if (query === GRAPH_CHECK_QUERY) return { records: [{ toObject: () => ({ count: int(this.forecasts.length) }) }] };
        const cursor = Date.parse(String(parameters.cursor));
        const now = this.clock();
        const records = this.forecasts
          .filter((f) => f.availableAt <= now && f.createdAt > cursor - 6 * HOUR && f.availableAt > cursor - 10 * 60_000)
          .sort((a, b) => a.availableAt - b.availableAt)
          .map((f) => ({ toObject: () => row(f) }));
        return { records };
      },
      close: async () => { this.closed += 1; },
    };
  }
}

function logger(): Logger & { warn: ReturnType<typeof vi.fn>; error: ReturnType<typeof vi.fn> } {
  return { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
}

function feed(options: { now: () => number; graph: FakeGraph; log?: Logger; database?: string }) {
  const factory = vi.fn(() => options.graph.driver());
  const source = new GraphForecastSource({
    uri: "neo4j+s://graph.example",
    user: "reader",
    password: "not-a-real-password",
    ...(options.database ? { database: options.database } : {}),
    excludeForecasters: DEFAULT_EXCLUDED_FORECASTERS,
    excludeRefreshReasons: DEFAULT_EXCLUDED_REFRESH_REASONS,
    log: options.log ?? logger(),
    now: options.now,
    driverFactory: factory,
  });
  return { source, factory };
}

describe("graphForecastFromRow", () => {
  it("converts neo4j Integers to ms timestamps and drops nulls", () => {
    const mapped = graphForecastFromRow({
      ...row({ forecastId: "f-1", createdAt: T0 - 1000, availableAt: T0, q: 0.68, ticker: "KXNBAGAME-26DEC05BOSNYK-BOS" }),
      yesOutcomeLabel: null,
      sport: null,
      gameKey: null,
      gameSide: null,
      kickoffAt: null,
      assetTickers: null,
      tags: ["NBA", null, ""],
    });
    expect(mapped).toEqual({
      forecastId: "f-1",
      availableAt: T0,
      createdAt: T0 - 1000,
      probYes: 0.68,
      forecasterId: "quotient-ai-sports-adapter",
      refreshReason: "sports_daily",
      marketRef: "KXNBAGAME-26DEC05BOSNYK-BOS",
      eventRef: "KXNBAGAME-26DEC05BOSNYK",
      seriesTicker: "KXNBAGAME",
      question: "Boston wins",
      closed: false,
      closesAt: Math.floor((T0 + 72 * HOUR) / 1000) * 1000,
      resolvesAt: Math.floor((T0 + 30 * HOUR) / 1000) * 1000,
      league: "nba",
      category: "Sports",
      assetTickers: [],
      tags: ["NBA"],
    });
    expect(mapped).not.toHaveProperty("kickoffAt");
    expect(mapped).not.toHaveProperty("yesOutcomeLabel");
  });

  it("keeps the game kickoff, side and key when the market has a game", () => {
    const mapped = graphForecastFromRow(row({ forecastId: "f-2", createdAt: T0, availableAt: T0, q: 0.4 }));
    expect(mapped).toMatchObject({
      kickoffAt: Math.floor((T0 + 24 * HOUR) / 1000) * 1000,
      gameKey: "nba|boston|new-york|20261206T0000",
      gameSide: "boston",
      sport: "basketball",
    });
  });

  it("accepts plain numbers and integer probabilities, and falls back to availableAt for createdAt", () => {
    const mapped = graphForecastFromRow({ forecastId: "f-3", ticker: "KXWTI-26DEC05-T60", availableAtMs: T0, q: int(1), closed: true });
    expect(mapped).toMatchObject({ forecastId: "f-3", availableAt: T0, createdAt: T0, probYes: 1, closed: true, tags: [], assetTickers: [] });
  });

  it("rejects rows without an id, ticker, timestamp, or a probability in [0, 1]", () => {
    const base = row({ forecastId: "f-4", createdAt: T0, availableAt: T0, q: 0.5 });
    expect(graphForecastFromRow({ ...base, forecastId: null })).toBeUndefined();
    expect(graphForecastFromRow({ ...base, ticker: null })).toBeUndefined();
    expect(graphForecastFromRow({ ...base, availableAtMs: null })).toBeUndefined();
    expect(graphForecastFromRow({ ...base, q: null })).toBeUndefined();
    expect(graphForecastFromRow({ ...base, q: 1.2 })).toBeUndefined();
  });
});

describe("GraphForecastSource", () => {
  it("serves nothing from latest()", async () => {
    let now = T0;
    const graph = new FakeGraph(() => now);
    const { source } = feed({ now: () => now, graph });
    await expect(source.latest({})).resolves.toEqual([]);
  });

  it("reads back 24 h on the first poll, then from the newest availableAt, with the query parameters as written", async () => {
    let now = T0;
    const graph = new FakeGraph(() => now);
    graph.forecasts.push({ forecastId: "old", createdAt: T0 - 30 * HOUR, availableAt: T0 - 30 * HOUR, q: 0.3 });
    graph.forecasts.push({ forecastId: "a", createdAt: T0 - 2 * HOUR, availableAt: T0 - 2 * HOUR, q: 0.6 });
    const { source } = feed({ now: () => now, graph, database: "neo4j" });
    await source.pollOnce();
    expect(graph.calls[0]).toMatchObject({
      query: GRAPH_FORECAST_QUERY,
      parameters: {
        cursor: new Date(T0 - 24 * HOUR).toISOString(),
        createdLookback: "PT6H",
        overlap: "PT10M",
        excludeForecasters: [...DEFAULT_EXCLUDED_FORECASTERS],
        excludeRefreshReasons: [...DEFAULT_EXCLUDED_REFRESH_REASONS],
      },
      config: { database: "neo4j", timeoutMs: 10_000 },
    });
    expect((await source.allForecasts({ sinceMs: 0 })).map((f) => f.forecastId)).toEqual(["a"]);
    now += 60_000;
    await source.pollOnce();
    expect(graph.calls[1]!.parameters.cursor).toBe(new Date(T0 - 2 * HOUR).toISOString());
  });

  it("dedupes forecasts returned by overlapping polls", async () => {
    let now = T0;
    const graph = new FakeGraph(() => now);
    graph.forecasts.push({ forecastId: "a", createdAt: T0 - 60_000, availableAt: T0 - 60_000, q: 0.6 });
    const { source } = feed({ now: () => now, graph });
    await source.pollOnce();
    graph.forecasts.push({ forecastId: "b", createdAt: T0 + 30_000, availableAt: T0 + 30_000, q: 0.55 });
    now += 60_000;
    await source.pollOnce();
    now += 60_000;
    await source.pollOnce();
    const rows = await source.allForecasts({ sinceMs: T0 - HOUR });
    expect(rows.map((f) => f.forecastId)).toEqual(["a", "b"]);
  });

  it("returns a late commit exactly once", async () => {
    let now = T0;
    const graph = new FakeGraph(() => now);
    graph.forecasts.push({ forecastId: "early", createdAt: T0 - 5 * 60_000, availableAt: T0 - 5 * 60_000, q: 0.5 });
    // Created two hours before it was committed: invisible until commit, then read once.
    graph.forecasts.push({ forecastId: "late", createdAt: T0 - 60 * 60_000, availableAt: T0 + 60 * 60_000, q: 0.71 });
    const { source } = feed({ now: () => now, graph });
    await source.pollOnce();
    const cursor = T0 - 5 * 60_000;
    expect((await source.allForecasts({ sinceMs: cursor })).map((f) => f.forecastId)).toEqual(["early"]);
    const seen: string[] = [];
    let strategyCursor = cursor;
    for (let minute = 1; minute <= 90; minute++) {
      now = T0 + minute * 60_000;
      await source.pollOnce();
      for (const f of await source.allForecasts({ sinceMs: strategyCursor })) {
        if (f.availableAt > strategyCursor) seen.push(f.forecastId);
        strategyCursor = Math.max(strategyCursor, f.availableAt);
      }
    }
    expect(seen).toEqual(["late"]);
    const late = (await source.allForecasts({ sinceMs: 0 })).filter((f) => f.forecastId === "late");
    expect(late).toHaveLength(1);
    expect(late[0]).toMatchObject({ createdAt: T0 - 60 * 60_000, availableAt: T0 + 60 * 60_000 });
  });

  it("returns cached rows with availableAt after sinceMs less 10 minutes, oldest first, as copies", async () => {
    let now = T0;
    const graph = new FakeGraph(() => now);
    graph.forecasts.push({ forecastId: "c", createdAt: T0 - 20 * 60_000, availableAt: T0 - 20 * 60_000, q: 0.5 });
    graph.forecasts.push({ forecastId: "b", createdAt: T0 - 9 * 60_000, availableAt: T0 - 9 * 60_000, q: 0.5 });
    graph.forecasts.push({ forecastId: "a", createdAt: T0 - 60_000, availableAt: T0 - 60_000, q: 0.5 });
    const { source } = feed({ now: () => now, graph });
    await source.pollOnce();
    const rows = await source.allForecasts({ sinceMs: T0 });
    expect(rows.map((f) => f.forecastId)).toEqual(["b", "a"]);
    rows[0]!.tags.push("mutated");
    expect((await source.allForecasts({ sinceMs: T0 }))[0]!.tags).toEqual([]);
  });

  it("drops cached rows older than 30 h", async () => {
    let now = T0;
    const graph = new FakeGraph(() => now);
    graph.forecasts.push({ forecastId: "a", createdAt: T0 - HOUR, availableAt: T0 - HOUR, q: 0.5 });
    const { source } = feed({ now: () => now, graph });
    await source.pollOnce();
    now = T0 + 28 * HOUR;
    await source.pollOnce();
    expect(await source.allForecasts({ sinceMs: 0 })).toHaveLength(1);
    now = T0 + 29 * HOUR + 1;
    await source.pollOnce();
    expect(await source.allForecasts({ sinceMs: 0 })).toHaveLength(0);
  });

  it("advances refreshedAt only on a successful poll", async () => {
    let now = T0;
    const graph = new FakeGraph(() => now);
    const log = logger();
    const { source } = feed({ now: () => now, graph, log });
    expect(source.refreshedAt()).toBeUndefined();
    graph.failWith = new Error("ServiceUnavailable");
    await source.pollOnce();
    expect(source.refreshedAt()).toBeUndefined();
    graph.failWith = undefined;
    await source.pollOnce();
    expect(source.refreshedAt()).toBe(T0);
    now += 60_000;
    graph.failWith = new Error("ServiceUnavailable");
    await source.pollOnce();
    expect(source.refreshedAt()).toBe(T0);
  });

  it("logs a transient failure at most once per 5 minutes and keeps serving the cache", async () => {
    let now = T0;
    const graph = new FakeGraph(() => now);
    graph.forecasts.push({ forecastId: "a", createdAt: T0 - 60_000, availableAt: T0 - 60_000, q: 0.5 });
    const log = logger();
    const { source } = feed({ now: () => now, graph, log });
    await source.pollOnce();
    graph.failWith = new Error("connection reset");
    for (let i = 1; i <= 6; i++) { now = T0 + i * 60_000; await source.pollOnce(); }
    expect(log.warn).toHaveBeenCalledTimes(2);
    expect(log.error).not.toHaveBeenCalled();
    expect(String(log.warn.mock.calls[0]![0])).toContain("serving 1 cached forecasts");
    expect((await source.allForecasts({ sinceMs: 0 })).map((f) => f.forecastId)).toEqual(["a"]);
  });

  it("logs an authentication failure as an error without the password", async () => {
    let now = T0;
    const graph = new FakeGraph(() => now);
    const error = Object.assign(new Error("The client is unauthorized due to authentication failure."), {
      code: "Neo.ClientError.Security.Unauthorized",
    });
    expect(isGraphAuthError(error)).toBe(true);
    expect(isGraphAuthError(new Error("timeout"))).toBe(false);
    graph.failWith = error;
    const log = logger();
    const { source } = feed({ now: () => now, graph, log });
    await source.pollOnce();
    expect(log.error).toHaveBeenCalledTimes(1);
    expect(String(log.error.mock.calls[0]![0])).toContain("Neo.ClientError.Security.Unauthorized");
    expect(String(log.error.mock.calls[0]![0])).not.toContain("not-a-real-password");
  });

  it("does not block allForecasts on a hung poll", async () => {
    vi.useFakeTimers();
    try {
      let now = T0;
      const graph = new FakeGraph(() => now);
      graph.forecasts.push({ forecastId: "a", createdAt: T0 - 60_000, availableAt: T0 - 60_000, q: 0.5 });
      const log = logger();
      const { source } = feed({ now: () => now, graph, log });
      await source.pollOnce();
      graph.hang = true;
      now += 60_000;
      const hung = source.pollOnce();
      let settled = false;
      void hung.then(() => { settled = true; });
      await expect(source.allForecasts({ sinceMs: 0 })).resolves.toHaveLength(1);
      expect(source.refreshedAt()).toBe(T0);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(settled).toBe(true);
      expect(log.warn).toHaveBeenCalledTimes(1);
      expect(String(log.warn.mock.calls[0]![0])).toContain("did not finish");
      expect(source.refreshedAt()).toBe(T0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("polls in the background after start() and stops on close()", async () => {
    vi.useFakeTimers();
    try {
      let now = T0;
      const graph = new FakeGraph(() => now);
      const { source, factory } = feed({ now: () => now, graph });
      source.start();
      source.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(graph.calls).toHaveLength(1);
      now += 60_000;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(graph.calls).toHaveLength(2);
      await source.close();
      await source.close();
      expect(graph.closed).toBe(1);
      expect(factory).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(300_000);
      expect(graph.calls).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("backs the poll off to 5 minutes after an authentication failure", async () => {
    vi.useFakeTimers();
    try {
      const now = T0;
      const graph = new FakeGraph(() => now);
      graph.failWith = Object.assign(new Error("unauthorized"), { code: "Neo.ClientError.Security.Unauthorized" });
      const { source } = feed({ now: () => now, graph });
      source.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(graph.calls).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(4 * 60_000);
      expect(graph.calls).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(graph.calls).toHaveLength(2);
      await source.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("check() counts the last day of Kalshi forecasts and throws when the read fails", async () => {
    const now = T0;
    const graph = new FakeGraph(() => now);
    graph.forecasts.push({ forecastId: "a", createdAt: T0, availableAt: T0, q: 0.5 });
    const { source } = feed({ now: () => now, graph });
    await expect(source.check()).resolves.toMatchObject({ count: 1, cached: 0 });
    expect(graph.calls[0]!.query).toBe(GRAPH_CHECK_QUERY);
    graph.failWith = new Error("unreachable");
    await expect(source.check()).rejects.toThrow("unreachable");
  });
});

describe("graphConnectionFromEnv", () => {
  const env = { NEO4J_URI: "neo4j+s://graph.example", NEO4J_USER: "reader", NEO4J_PASSWORD: "secret" };

  it("requires all three variables for proper-bet and names the missing ones", () => {
    expect(graphConnectionFromEnv("proper-bet", env)).toEqual({ uri: "neo4j+s://graph.example", user: "reader", password: "secret" });
    expect(graphConnectionFromEnv("proper-bet", { ...env, NEO4J_DATABASE: "neo4j" })).toMatchObject({ database: "neo4j" });
    expect(() => graphConnectionFromEnv("proper-bet", { NEO4J_USER: "reader" })).toThrow(/missing environment variable NEO4J_URI, NEO4J_PASSWORD/);
  });

  it("is optional for every other strategy", () => {
    expect(graphConnectionFromEnv("signals", {})).toBeUndefined();
    expect(graphConnectionFromEnv("signals", env)).toMatchObject({ uri: "neo4j+s://graph.example" });
  });
});
