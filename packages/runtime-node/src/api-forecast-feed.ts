// packages/runtime-node/src/api-forecast-feed.ts
// Kalshi forecast feed for proper-bet, read through the Quotient API (GET /api/v1/latest).
//
// A background loop reads the last 6 h of committed forecasts every 10 min by default and
// keeps the last 30 h in memory, keyed by forecast id. The engine tick reads that cache
// through allForecasts() and never waits on the API. Each read is one paid /latest call
// ($0.02 at API 21.2.0), so 10 min costs about $2.88 a day. A failed read leaves the cache
// as it was; there is no bot-wide halt.
//
// The rows match the graph feed's (graph-forecast-feed.ts): the API reads the same graph
// fields. API 21.2.0 added the market's venue category, event tags, close and settle times,
// closed flag, and the forecast's forecaster id and availability time. Against an older API
// those fields are absent: sports markets still classify, non-sports and commodity markets
// do not, and the feed logs that once.

import {
  boundFetch,
  QuotientApiError,
  type GraphForecast,
  type GraphForecastQuery,
  type Logger,
  type Signal,
  type SignalSource,
} from "@quotient-forecasting/cassie-core";

export const DEFAULT_API_FORECAST_POLL_MS = 10 * 60_000;
export const LATEST_PATH = "/api/v1/latest";
/** /latest's longest window. Every read asks for all of it: the price is per call, not per hour. */
export const LATEST_WINDOW_HOURS = 6;

/** Rows stay cached while their availableAt is inside this window. */
const RETAIN_MS = 30 * 60 * 60_000;
/** allForecasts() returns rows a little older than the caller's cursor. */
const QUERY_OVERLAP_MS = 10 * 60_000;
const FAILURE_LOG_EVERY_MS = 5 * 60_000;
/** A failed read retries this soon instead of waiting a whole poll interval. */
const FAILURE_RETRY_MS = 60_000;
/** After a refused key or exhausted credits the loop retries this often. */
const ACCESS_RETRY_MS = 15 * 60_000;
/** /latest hydrates live venue prices for every market in the window; give it time. */
const REQUEST_TIMEOUT_MS = 90_000;

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

function texts(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string" && v.trim().length > 0) : [];
}

function timeMs(value: unknown): number | undefined {
  const raw = text(value);
  if (!raw) return undefined;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : undefined;
}

/** True when a /latest market carries the API 21.2.0 classification fields. */
export function hasClassificationFields(market: Record<string, unknown>): boolean {
  return Array.isArray(market.event_tags) && "venue_category" in market && "closes_at" in market && typeof market.closed === "boolean";
}

/** One /latest event → GraphForecast. Undefined for anything but a Kalshi forecast with a usable Q. */
export function apiForecastFromEvent(event: unknown): GraphForecast | undefined {
  const row = record(event);
  if (!row || row.type !== "forecast") return undefined;
  const market = record(row.market);
  const forecast = record(row.forecast);
  if (!market || !forecast || market.venue !== "kalshi") return undefined;
  const forecastId = text(forecast.id);
  const marketRef = text(market.nativeMarketId);
  const probYes = typeof forecast.probability === "number" && Number.isFinite(forecast.probability) ? forecast.probability : undefined;
  const createdAt = timeMs(forecast.created_at);
  const availableAt = timeMs(forecast.available_at) ?? createdAt;
  if (!forecastId || !marketRef || availableAt === undefined || probYes === undefined || probYes < 0 || probYes > 1) return undefined;
  const sports = record(market.sports);
  const yesSide = record(sports?.yes_side);
  const assets = record(market.relationships)?.assets;
  const optional: Partial<GraphForecast> = {};
  const set = <K extends keyof GraphForecast>(key: K, value: GraphForecast[K] | undefined): void => {
    if (value !== undefined) optional[key] = value;
  };
  set("forecasterId", text(forecast.forecaster_id));
  set("refreshReason", text(forecast.refresh_reason));
  set("eventRef", text(market.nativeEventId));
  set("seriesTicker", text(market.seriesTicker));
  set("question", text(market.question));
  set("closesAt", timeMs(market.closes_at));
  set("resolvesAt", timeMs(market.resolves_at));
  set("sport", text(sports?.sport));
  set("league", text(sports?.league));
  set("category", text(market.venue_category));
  set("kickoffAt", timeMs(sports?.kickoff_at));
  set("gameKey", text(sports?.game_key));
  set("gameSide", text(yesSide?.code));
  return {
    forecastId,
    availableAt,
    createdAt: createdAt ?? availableAt,
    probYes,
    marketRef,
    closed: market.closed === true,
    assetTickers: Array.isArray(assets) ? texts(assets.map((asset) => record(asset)?.ticker)) : [],
    tags: texts(market.event_tags),
    ...optional,
  };
}

export interface ApiForecastSourceOptions {
  /** Quotient gateway, e.g. https://quotient-api-gateway.onrender.com (config.signals.baseUrl). */
  baseUrl: string;
  token: string;
  pollMs?: number;
  excludeForecasters: readonly string[];
  excludeRefreshReasons: readonly string[];
  log: Logger;
  now?: () => number;
  fetchImpl?: typeof fetch;
}

interface ReadResult {
  forecasts: GraphForecast[];
  /** Kalshi forecast events in the response, before the exclusions. */
  kalshi: number;
  /** Some Kalshi market lacked the API 21.2.0 classification fields. */
  missingFields: boolean;
}

function copyForecast(row: GraphForecast): GraphForecast {
  return { ...row, assetTickers: [...row.assetTickers], tags: [...row.tags] };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 401/403: a refused or unscoped key. 402: no credits left. Neither clears on a quick retry. */
function isAccessError(error: unknown): error is QuotientApiError {
  return error instanceof QuotientApiError && (error.unauthorized || error.status === 402);
}

export class ApiForecastSource implements SignalSource {
  readonly #url: URL;
  readonly #token: string;
  readonly #pollMs: number;
  readonly #excludeForecasters: Set<string>;
  readonly #excludeRefreshReasons: Set<string>;
  readonly #log: Logger;
  readonly #now: () => number;
  readonly #fetch: typeof fetch;
  readonly #cache = new Map<string, GraphForecast>();
  #refreshedAt?: number;
  #timer?: NodeJS.Timeout;
  #started = false;
  #closed = false;
  #inFlight?: Promise<number | undefined>;
  readonly #aborts = new Set<AbortController>();
  #lastFailureLogAt?: number;
  #failing = false;
  #warnedMissingFields = false;

  constructor(options: ApiForecastSourceOptions) {
    if (!options.token) throw new Error("the Quotient API forecast feed needs a Quotient API key");
    const pollMs = options.pollMs ?? DEFAULT_API_FORECAST_POLL_MS;
    if (!Number.isFinite(pollMs) || pollMs <= 0) throw new Error("API forecast poll interval must be greater than zero");
    this.#url = new URL(LATEST_PATH, options.baseUrl);
    this.#url.searchParams.set("hours", String(LATEST_WINDOW_HOURS));
    this.#url.searchParams.set("types", "forecast");
    this.#token = options.token;
    this.#pollMs = pollMs;
    this.#excludeForecasters = new Set(options.excludeForecasters);
    this.#excludeRefreshReasons = new Set(options.excludeRefreshReasons);
    this.#log = options.log;
    this.#now = options.now ?? Date.now;
    this.#fetch = boundFetch(options.fetchImpl);
  }

  get pollMs(): number {
    return this.#pollMs;
  }

  /** Begin the background poll loop. The first read runs now. Idempotent. */
  start(): void {
    if (this.#started || this.#closed) return;
    this.#started = true;
    this.#schedule(0);
  }

  /** Stop the loop and abandon any read in flight. Idempotent. */
  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = undefined;
    for (const abort of this.#aborts) abort.abort();
    this.#aborts.clear();
  }

  get closed(): boolean {
    return this.#closed;
  }

  /** proper-bet reads allForecasts(); there are no published signals on this feed. */
  async latest(_query?: unknown): Promise<Signal[]> {
    return [];
  }

  /** Time of the last successful read; undefined before the first. */
  refreshedAt(): number | undefined {
    return this.#refreshedAt;
  }

  /** Cached forecasts available after sinceMs less 10 min, oldest first. Never calls the API. */
  async allForecasts(query: GraphForecastQuery): Promise<GraphForecast[]> {
    const floor = query.sinceMs - QUERY_OVERLAP_MS;
    return [...this.#cache.values()]
      .filter((row) => row.availableAt > floor)
      .sort((a, b) => a.availableAt - b.availableAt || (a.forecastId < b.forecastId ? -1 : a.forecastId > b.forecastId ? 1 : 0))
      .map(copyForecast);
  }

  /**
   * Deploy preflight: one /latest read, kept in the cache so the call is not wasted.
   * Throws on failure. `count` is the Kalshi forecasts in the last 6 h.
   */
  async check(): Promise<{ count: number; refreshedAt?: number; cached: number; windowHours: number }> {
    const result = await this.#read();
    this.#ingest(result);
    return { count: result.kalshi, cached: this.#cache.size, windowHours: LATEST_WINDOW_HOURS, ...(this.#refreshedAt !== undefined ? { refreshedAt: this.#refreshedAt } : {}) };
  }

  /** One read. Resolves whether or not it succeeded. */
  async pollOnce(): Promise<void> {
    await this.#pollTracked();
  }

  #pollTracked(): Promise<number | undefined> {
    if (this.#inFlight) return this.#inFlight;
    const run = this.#poll().finally(() => { this.#inFlight = undefined; });
    this.#inFlight = run;
    return run;
  }

  #schedule(delayMs: number): void {
    if (this.#closed) return;
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      void this.#pollTracked().then((retryMs) => this.#schedule(retryMs ?? this.#pollMs), () => this.#schedule(this.#pollMs));
    }, delayMs);
    this.#timer.unref?.();
  }

  async #read(): Promise<ReadResult> {
    if (this.#closed) throw new Error("API forecast feed is closed");
    const abort = new AbortController();
    this.#aborts.add(abort);
    const timeout = setTimeout(() => abort.abort(new Error(`${LATEST_PATH} did not answer within ${REQUEST_TIMEOUT_MS / 1000}s`)), REQUEST_TIMEOUT_MS);
    timeout.unref?.();
    try {
      const response = await this.#fetch(this.#url.toString(), {
        headers: { "x-quotient-api-key": this.#token, accept: "application/json" },
        signal: abort.signal,
      });
      if (!response.ok) throw new QuotientApiError(response.status, LATEST_PATH, response.statusText);
      const body = record(await response.json());
      if (!body || !Array.isArray(body.events)) throw new Error(`${LATEST_PATH} answered without an events list`);
      const forecasts: GraphForecast[] = [];
      let kalshi = 0;
      let missingFields = false;
      for (const event of body.events) {
        const row = apiForecastFromEvent(event);
        if (!row) continue;
        kalshi += 1;
        if (!hasClassificationFields(record(record(event)?.market) ?? {})) missingFields = true;
        if (row.forecasterId !== undefined && this.#excludeForecasters.has(row.forecasterId)) continue;
        if (row.refreshReason !== undefined && this.#excludeRefreshReasons.has(row.refreshReason)) continue;
        forecasts.push(row);
      }
      return { forecasts, kalshi, missingFields };
    } finally {
      clearTimeout(timeout);
      this.#aborts.delete(abort);
    }
  }

  /** Returns the number of new forecasts. */
  #ingest(result: ReadResult): number {
    let added = 0;
    for (const row of result.forecasts) {
      if (!this.#cache.has(row.forecastId)) added += 1;
      this.#cache.set(row.forecastId, row);
    }
    const retainFrom = this.#now() - RETAIN_MS;
    for (const [id, row] of this.#cache) if (row.availableAt < retainFrom) this.#cache.delete(id);
    this.#refreshedAt = this.#now();
    if (result.missingFields && !this.#warnedMissingFields) {
      this.#warnedMissingFields = true;
      this.#log.warn(
        "Quotient API forecasts lack the market category, event tags and close time (API 21.2.0); " +
          "sports markets still trade, non-sports and commodity markets are skipped until the API serves them",
      );
    }
    return added;
  }

  async #poll(): Promise<number | undefined> {
    if (this.#closed) return undefined;
    try {
      const result = await this.#read();
      if (this.#closed) return undefined;
      const added = this.#ingest(result);
      const message = `API forecasts refreshed (${added} new, ${this.#cache.size} cached)`;
      if (this.#failing || added > 0) this.#log.info(this.#failing ? `${message}; API reads recovered` : message);
      else this.#log.debug(message);
      this.#failing = false;
      return undefined;
    } catch (error) {
      if (this.#closed) return undefined;
      const access = isAccessError(error);
      const at = this.#now();
      if (this.#lastFailureLogAt === undefined || at - this.#lastFailureLogAt >= FAILURE_LOG_EVERY_MS) {
        this.#lastFailureLogAt = at;
        const served = this.#cache.size > 0 ? `serving ${this.#cache.size} cached forecasts` : "no cached forecasts";
        if (access) {
          const why = error.status === 402 ? "out of Quotient credits" : "Quotient API key refused";
          this.#log.error(`${LATEST_PATH} read failed (${error.status}, ${why}); ${served}; retrying every ${ACCESS_RETRY_MS / 60_000}m`);
        } else {
          this.#log.warn(`${LATEST_PATH} read failed; ${served}: ${errorMessage(error)}`);
        }
      }
      this.#failing = true;
      return access ? Math.max(this.#pollMs, ACCESS_RETRY_MS) : Math.min(this.#pollMs, FAILURE_RETRY_MS);
    }
  }
}
