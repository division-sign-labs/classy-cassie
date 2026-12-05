// packages/runtime-node/src/graph-forecast-feed.ts
// Kalshi forecast feed for proper-bet, read straight from the Quotient Neo4j graph.
//
// A background loop polls committed Kalshi forecasts since a cursor and keeps the last 30 h
// in memory, keyed by forecast id. The engine tick reads that cache through allForecasts()
// and never waits on Neo4j. A failed or hung poll leaves the cache as it was; there is no
// bot-wide halt.

import { auth, driver as neo4jDriver, integer, isInt, routing } from "neo4j-driver";
import type { GraphForecast, GraphForecastQuery, Logger, Signal, SignalSource } from "@quotient-forecasting/cassie-core";

export const DEFAULT_GRAPH_POLL_MS = 60_000;
export const DEFAULT_EXCLUDED_FORECASTERS = [
  "quotient-ai-sports-member-rescore",
  "quotient-ai-sports-live",
  "quotient-tennis-v1-inmatch",
] as const;
export const DEFAULT_EXCLUDED_REFRESH_REASONS = ["sports_member_rescore", "sports_live"] as const;

/** First poll after boot reads this far back. Also the oldest the cursor may lag. */
const READ_BACK_MS = 24 * 60 * 60_000;
/** Rows stay cached while their availableAt is inside this window. */
const RETAIN_MS = 30 * 60 * 60_000;
/** allForecasts() returns rows a little older than the caller's cursor. */
const QUERY_OVERLAP_MS = 10 * 60_000;
const FAILURE_LOG_EVERY_MS = 5 * 60_000;
/** After an authentication failure the loop retries this often instead of every poll. */
const AUTH_RETRY_MS = 5 * 60_000;
const TRANSACTION_TIMEOUT_MS = 10_000;
/** A poll that has not settled by now counts as failed; its late result is discarded. */
const POLL_WATCHDOG_MS = 30_000;
const CLOSE_TIMEOUT_MS = 3_000;

/** Poll query, validated against the live graph. Parameters: cursor (ISO), createdLookback, overlap, the two exclude lists. */
export const GRAPH_FORECAST_QUERY = `
MATCH (p:Forecast)
WHERE p.createdAt > datetime($cursor) - duration($createdLookback)
  AND p:Kalshi
WITH p, coalesce(p.publicationCommittedAt, p.createdAt) AS availableAt
WHERE availableAt > datetime($cursor) - duration($overlap)
  AND p.probability IS NOT NULL
  AND coalesce(p.publicationState, 'committed') = 'committed'
  AND NOT coalesce(p.forecasterId, '') IN $excludeForecasters
  AND NOT coalesce(p.refreshReason, '') IN $excludeRefreshReasons
MATCH (p)-[:ON_MARKET]->(m:Market)
WHERE m.venue = 'kalshi'
WITH p, availableAt, m,
  head([(m)-[r:FOR_GAME]->(g:Game)
        WHERE g.codeA IS NOT NULL AND g.codeB IS NOT NULL AND r.sideCode IN [g.codeA, g.codeB]
        | {kickoffAt: g.kickoffUtc.epochSeconds, gameKey: g.gameKey, side: r.sideCode}]) AS game
RETURN p.id AS forecastId,
  availableAt.epochMillis AS availableAtMs,
  p.createdAt.epochMillis AS createdAtMs,
  p.probability AS q,
  p.forecasterId AS forecasterId,
  p.refreshReason AS refreshReason,
  m.nativeMarketId AS ticker,
  m.nativeEventId AS eventTicker,
  m.seriesTicker AS seriesTicker,
  m.question AS question,
  m.yesOutcomeLabel AS yesOutcomeLabel,
  coalesce(m.closed, false) AS closed,
  datetime(m.closesAt).epochSeconds AS closesAt,
  datetime(m.resolvesAt).epochSeconds AS resolvesAt,
  m.sport AS sport, m.league AS league, m.category AS category,
  [(a:Asset)-[:HAS_MARKET]->(m) | a.ticker] AS assetTickers,
  [(m)-[:PREDICTS]->(:Event)-[:TAGGED]->(t:Tag) | t.name] AS tags,
  coalesce(game.kickoffAt, datetime(m.eventTime).epochSeconds) AS kickoffAt,
  game.gameKey AS gameKey, game.side AS gameSide
ORDER BY availableAtMs, forecastId
`;

/** Preflight read: committed Kalshi forecasts created in the last 24 h. */
export const GRAPH_CHECK_QUERY = `
MATCH (p:Forecast)
WHERE p.createdAt > datetime() - duration('P1D') AND p:Kalshi
RETURN count(p) AS count
`;

export interface GraphRecordLike {
  toObject(): Record<string, unknown>;
}

export interface GraphQueryConfig {
  database?: string;
  timeoutMs: number;
}

/** The slice of a neo4j Driver the feed uses. Reads only. */
export interface GraphDriverLike {
  read(query: string, parameters: Record<string, unknown>, config: GraphQueryConfig): Promise<{ records: GraphRecordLike[] }>;
  close(): Promise<void>;
}

export interface GraphConnection {
  uri: string;
  user: string;
  password: string;
  database?: string;
}

export type GraphDriverFactory = (connection: GraphConnection) => GraphDriverLike;

/**
 * Graph credentials from NEO4J_URI/NEO4J_USER/NEO4J_PASSWORD (NEO4J_DATABASE optional).
 * proper-bet requires them; other strategies get them only when all three are present.
 */
export function graphConnectionFromEnv(strategyId: string, env: NodeJS.ProcessEnv = process.env): GraphConnection | undefined {
  const missing = ["NEO4J_URI", "NEO4J_USER", "NEO4J_PASSWORD"].filter((name) => !env[name]);
  if (missing.length > 0) {
    if (strategyId === "proper-bet") {
      throw new Error(`proper-bet reads forecasts from the Quotient graph; missing environment variable ${missing.join(", ")}`);
    }
    return undefined;
  }
  return {
    uri: env.NEO4J_URI!,
    user: env.NEO4J_USER!,
    password: env.NEO4J_PASSWORD!,
    ...(env.NEO4J_DATABASE ? { database: env.NEO4J_DATABASE } : {}),
  };
}

export interface GraphForecastSourceOptions extends GraphConnection {
  pollMs?: number;
  excludeForecasters: readonly string[];
  excludeRefreshReasons: readonly string[];
  log: Logger;
  now?: () => number;
  /** Test hook. Defaults to the neo4j-driver bolt driver. */
  driverFactory?: GraphDriverFactory;
}

/** Bolt driver with bounded connection and retry times. */
export const defaultGraphDriverFactory: GraphDriverFactory = (connection) => {
  const driver = neo4jDriver(connection.uri, auth.basic(connection.user, connection.password), {
    connectionAcquisitionTimeout: 10_000,
    connectionTimeout: 10_000,
    maxTransactionRetryTime: 5_000,
  });
  return {
    async read(query, parameters, config) {
      const result = await driver.executeQuery(query, parameters, {
        routing: routing.READ,
        ...(config.database ? { database: config.database } : {}),
        transactionConfig: { timeout: config.timeoutMs },
      });
      return { records: result.records };
    },
    close: () => driver.close(),
  };
};

/** Neo4j security errors (bad credentials, missing role) will not clear on retry. */
export function isGraphAuthError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && code.startsWith("Neo.ClientError.Security.");
}

function finiteNumber(value: unknown): number | undefined {
  if (value === null || value === undefined) return undefined;
  if (isInt(value)) {
    const n = integer.toNumber(value);
    return Number.isFinite(n) ? n : undefined;
  }
  if (typeof value === "bigint") return Number(value);
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value === "string" && value.trim() !== "") {
    const n = Number(value);
    return Number.isFinite(n) ? n : undefined;
  }
  return undefined;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function texts(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string" && v.length > 0) : [];
}

function secondsToMs(value: unknown): number | undefined {
  const seconds = finiteNumber(value);
  return seconds === undefined ? undefined : seconds * 1000;
}

/** One poll row → GraphForecast. Undefined when an identifying field or Q is missing. */
export function graphForecastFromRow(row: Record<string, unknown>): GraphForecast | undefined {
  const forecastId = text(row.forecastId);
  const marketRef = text(row.ticker);
  const availableAt = finiteNumber(row.availableAtMs);
  const probYes = finiteNumber(row.q);
  if (!forecastId || !marketRef || availableAt === undefined || probYes === undefined || probYes < 0 || probYes > 1) return undefined;
  const optional: Partial<GraphForecast> = {};
  const set = <K extends keyof GraphForecast>(key: K, value: GraphForecast[K] | undefined): void => {
    if (value !== undefined) optional[key] = value;
  };
  set("forecasterId", text(row.forecasterId));
  set("refreshReason", text(row.refreshReason));
  set("eventRef", text(row.eventTicker));
  set("seriesTicker", text(row.seriesTicker));
  set("question", text(row.question));
  set("yesOutcomeLabel", text(row.yesOutcomeLabel));
  set("closesAt", secondsToMs(row.closesAt));
  set("resolvesAt", secondsToMs(row.resolvesAt));
  set("sport", text(row.sport));
  set("league", text(row.league));
  set("category", text(row.category));
  set("kickoffAt", secondsToMs(row.kickoffAt));
  set("gameKey", text(row.gameKey));
  set("gameSide", text(row.gameSide));
  return {
    forecastId,
    availableAt,
    createdAt: finiteNumber(row.createdAtMs) ?? availableAt,
    probYes,
    marketRef,
    closed: row.closed === true,
    assetTickers: texts(row.assetTickers),
    tags: texts(row.tags),
    ...optional,
  };
}

function copyForecast(row: GraphForecast): GraphForecast {
  return { ...row, assetTickers: [...row.assetTickers], tags: [...row.tags] };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class GraphForecastSource implements SignalSource {
  readonly #connection: GraphConnection;
  readonly #pollMs: number;
  readonly #excludeForecasters: string[];
  readonly #excludeRefreshReasons: string[];
  readonly #log: Logger;
  readonly #now: () => number;
  readonly #driverFactory: GraphDriverFactory;
  readonly #cache = new Map<string, GraphForecast>();
  #driver?: GraphDriverLike;
  #cursorMs?: number;
  #refreshedAt?: number;
  #timer?: NodeJS.Timeout;
  #started = false;
  #closed = false;
  #inFlight?: Promise<number | undefined>;
  #lastFailureLogAt?: number;
  #failing = false;

  constructor(options: GraphForecastSourceOptions) {
    this.#connection = {
      uri: options.uri,
      user: options.user,
      password: options.password,
      ...(options.database ? { database: options.database } : {}),
    };
    const pollMs = options.pollMs ?? DEFAULT_GRAPH_POLL_MS;
    if (!Number.isFinite(pollMs) || pollMs <= 0) throw new Error("graph forecast poll interval must be greater than zero");
    this.#pollMs = pollMs;
    this.#excludeForecasters = [...options.excludeForecasters];
    this.#excludeRefreshReasons = [...options.excludeRefreshReasons];
    this.#log = options.log;
    this.#now = options.now ?? Date.now;
    this.#driverFactory = options.driverFactory ?? defaultGraphDriverFactory;
  }

  /** Begin the background poll loop. The first poll runs now. Idempotent. */
  start(): void {
    if (this.#started || this.#closed) return;
    this.#started = true;
    this.#schedule(0);
  }

  /** Stop the loop and close the driver. Idempotent. */
  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = undefined;
    const driver = this.#driver;
    this.#driver = undefined;
    if (!driver) return;
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        driver.close(),
        new Promise<void>((resolve) => { timer = setTimeout(resolve, CLOSE_TIMEOUT_MS); timer.unref?.(); }),
      ]);
    } catch (error) {
      this.#log.warn(`graph driver close failed: ${errorMessage(error)}`);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  get closed(): boolean {
    return this.#closed;
  }

  /** proper-bet reads allForecasts(); there are no published signals on this feed. */
  async latest(_query?: unknown): Promise<Signal[]> {
    return [];
  }

  /** Time of the last successful poll; undefined before the first. */
  refreshedAt(): number | undefined {
    return this.#refreshedAt;
  }

  /** Cached forecasts available after sinceMs less 10 min, oldest first. Never touches Neo4j. */
  async allForecasts(query: GraphForecastQuery): Promise<GraphForecast[]> {
    const floor = query.sinceMs - QUERY_OVERLAP_MS;
    return [...this.#cache.values()]
      .filter((row) => row.availableAt > floor)
      .sort((a, b) => a.availableAt - b.availableAt || (a.forecastId < b.forecastId ? -1 : a.forecastId > b.forecastId ? 1 : 0))
      .map(copyForecast);
  }

  /** Deploy preflight: one bounded read of the last 24 h of Kalshi forecasts. Throws on failure. */
  async check(): Promise<{ count: number; refreshedAt?: number; cached: number }> {
    const result = await this.#graph().read(GRAPH_CHECK_QUERY, {}, this.#queryConfig());
    const count = finiteNumber(result.records[0]?.toObject().count) ?? 0;
    return { count, cached: this.#cache.size, ...(this.#refreshedAt !== undefined ? { refreshedAt: this.#refreshedAt } : {}) };
  }

  /** One poll, bounded by the watchdog. Resolves whether or not the read succeeded. */
  async pollOnce(): Promise<void> {
    await this.#pollTracked();
  }

  /** Resolves to a retry delay when the next poll should wait longer than pollMs. */
  #pollTracked(): Promise<number | undefined> {
    if (this.#inFlight) return this.#inFlight;
    const run = this.#poll().finally(() => { this.#inFlight = undefined; });
    this.#inFlight = run;
    return run;
  }

  #graph(): GraphDriverLike {
    if (this.#closed) throw new Error("graph forecast feed is closed");
    this.#driver ??= this.#driverFactory(this.#connection);
    return this.#driver;
  }

  #queryConfig(): GraphQueryConfig {
    return { timeoutMs: TRANSACTION_TIMEOUT_MS, ...(this.#connection.database ? { database: this.#connection.database } : {}) };
  }

  #schedule(delayMs: number): void {
    if (this.#closed) return;
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      void this.#pollTracked().then((retryMs) => this.#schedule(retryMs ?? this.#pollMs), () => this.#schedule(this.#pollMs));
    }, delayMs);
    this.#timer.unref?.();
  }

  async #poll(): Promise<number | undefined> {
    if (this.#closed) return undefined;
    const now = this.#now();
    const cursorMs = Math.max(this.#cursorMs ?? now - READ_BACK_MS, now - READ_BACK_MS);
    const parameters = {
      cursor: new Date(cursorMs).toISOString(),
      createdLookback: "PT6H",
      overlap: "PT10M",
      excludeForecasters: this.#excludeForecasters,
      excludeRefreshReasons: this.#excludeRefreshReasons,
    };
    let watchdog: NodeJS.Timeout | undefined;
    try {
      const read = this.#graph().read(GRAPH_FORECAST_QUERY, parameters, this.#queryConfig());
      const result = await Promise.race([
        read,
        new Promise<never>((_, reject) => {
          watchdog = setTimeout(() => reject(new Error(`graph poll did not finish within ${POLL_WATCHDOG_MS / 1000}s`)), POLL_WATCHDOG_MS);
          watchdog.unref?.();
        }),
      ]);
      if (this.#closed) return undefined;
      let added = 0;
      let maxAvailable = this.#cursorMs ?? cursorMs;
      for (const record of result.records) {
        const row = graphForecastFromRow(record.toObject());
        if (!row) continue;
        if (!this.#cache.has(row.forecastId)) added += 1;
        this.#cache.set(row.forecastId, row);
        if (row.availableAt > maxAvailable) maxAvailable = row.availableAt;
      }
      this.#cursorMs = maxAvailable;
      const retainFrom = this.#now() - RETAIN_MS;
      for (const [id, row] of this.#cache) if (row.availableAt < retainFrom) this.#cache.delete(id);
      this.#refreshedAt = this.#now();
      const message = `graph forecasts refreshed (${added} new, ${this.#cache.size} cached)`;
      if (this.#failing || added > 0) this.#log.info(this.#failing ? `${message}; graph reads recovered` : message);
      else this.#log.debug(message);
      this.#failing = false;
      return undefined;
    } catch (error) {
      if (this.#closed) return undefined;
      const authFailure = isGraphAuthError(error);
      const at = this.#now();
      if (this.#lastFailureLogAt === undefined || at - this.#lastFailureLogAt >= FAILURE_LOG_EVERY_MS) {
        this.#lastFailureLogAt = at;
        const served = this.#cache.size > 0 ? `serving ${this.#cache.size} cached forecasts` : "no cached forecasts";
        if (authFailure) {
          this.#log.error(`graph forecast read refused (${(error as { code?: string }).code}); check NEO4J_USER/NEO4J_PASSWORD; ${served}; retrying every ${AUTH_RETRY_MS / 60_000}m`);
        } else {
          this.#log.warn(`graph forecast read failed; ${served}: ${errorMessage(error)}`);
        }
      }
      this.#failing = true;
      return authFailure ? Math.max(this.#pollMs, AUTH_RETRY_MS) : undefined;
    } finally {
      if (watchdog) clearTimeout(watchdog);
    }
  }
}
