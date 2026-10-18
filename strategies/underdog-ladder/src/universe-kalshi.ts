// strategies/underdog-ladder/src/universe-kalshi.ts
// Sports-game discovery over Kalshi's public (unauthenticated) markets endpoint. Kalshi lists
// one YES/NO market per team under a game series (KXNFLGAME-26OCT26DALPHI-PHI, "Philadelphia
// wins"); the two team markets share an event ticker. The record carries no kickoff, so the
// row leaves `gameStartAt` undefined and the strategy fills it from the Q lookup
// (`sports.kickoffAt`); `expected_expiration_time` is only a logging hint.
//
// Read-only, like core's KalshiMarketLister; kept in the strategy because the fields are
// sports-specific. Prices are the post-March-2026 fixed-point `*_dollars` strings.

import { z } from "zod";
import { boundFetch } from "@quotient-forecasting/cassie-core";
import type { LastMeeting, SportsGame, SportsLister } from "./universe.js";

/** Kalshi game series → league code. Tournament-winner series (KXATPGAME, KXWTAGAME) are not games. */
export const KALSHI_SERIES_LEAGUES: Record<string, string> = {
  KXNFLGAME: "nfl",
  KXNCAAFGAME: "cfb",
  KXNBAGAME: "nba",
  KXWNBAGAME: "wnba",
  KXMLBGAME: "mlb",
  KXNHLGAME: "nhl",
  KXATPMATCH: "atp",
  KXWTAMATCH: "wta",
  KXUFCFIGHT: "ufc",
};

export const DEFAULT_KALSHI_SERIES = Object.keys(KALSHI_SERIES_LEAGUES);

/** Kalshi's taker fee: 7% of P·(1−P) per contract, both legs. */
export const KALSHI_TAKER_FEE_RATE = 0.07;

const Num = z.union([z.string(), z.number()]).nullish();

const KalshiMarketSchema = z
  .object({
    ticker: z.string(),
    event_ticker: z.string().nullish(),
    title: z.string().nullish(),
    yes_sub_title: z.string().nullish(),
    no_sub_title: z.string().nullish(),
    status: z.string().nullish(),
    market_type: z.string().nullish(),
    open_time: z.string().nullish(),
    close_time: z.string().nullish(),
    expected_expiration_time: z.string().nullish(),
    yes_bid_dollars: Num,
    yes_ask_dollars: Num,
    volume_24h_fp: Num,
    volume_fp: Num,
    is_provisional: z.boolean().nullish(),
    mve_collection_ticker: z.string().nullish(),
  })
  .loose();

export type KalshiMarketRow = z.output<typeof KalshiMarketSchema>;

function fp(value: string | number | null | undefined): number | undefined {
  if (value == null || value === "") return undefined;
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : undefined;
}

/** League code for a Kalshi ticker (`KXNFLGAME-26OCT26DALPHI-PHI` → nfl), or undefined. */
export function kalshiLeagueOf(ticker: string | null | undefined): string | undefined {
  if (!ticker) return undefined;
  const series = ticker.toUpperCase().split("-")[0] ?? "";
  return KALSHI_SERIES_LEAGUES[series];
}

/** Series ticker of a Kalshi market/event ticker (`KXNFLGAME-26OCT26DALPHI-PHI` → KXNFLGAME). */
export function kalshiSeriesOf(ticker: string | null | undefined): string | undefined {
  const series = ticker?.toUpperCase().split("-")[0];
  return series || undefined;
}

/**
 * One Kalshi team market as a SportsGame. `siblings` (other markets of the same event) name
 * the opponent; without them the second outcome reads "No".
 */
export function toKalshiSportsGame(raw: unknown, siblings: KalshiMarketRow[] = []): SportsGame | undefined {
  const parsed = KalshiMarketSchema.safeParse(raw);
  if (!parsed.success) return undefined;
  const m = parsed.data;
  if (m.is_provisional === true || m.mve_collection_ticker) return undefined;
  if (m.market_type && m.market_type !== "binary") return undefined;
  if (m.status && !["active", "open", "initialized"].includes(m.status)) return undefined;
  const team = m.yes_sub_title ?? m.title ?? m.ticker;
  const opponent = siblings.find((s) => s.ticker !== m.ticker && s.event_ticker === m.event_ticker)?.yes_sub_title ?? m.no_sub_title ?? "No";
  const bid = fp(m.yes_bid_dollars), ask = fp(m.yes_ask_dollars);
  const mid = bid !== undefined && ask !== undefined ? (bid + ask) / 2 : bid ?? ask;
  const contracts = fp(m.volume_24h_fp) ?? 0;
  const expectedEnd = m.expected_expiration_time ? Date.parse(m.expected_expiration_time) : NaN;
  return {
    venue: "kalshi",
    marketRef: m.ticker,
    question: m.title ?? `${team} wins`,
    outcomes: [String(team), String(opponent)],
    ...(mid !== undefined ? { yesPrice: mid } : {}),
    volume24h: contracts * (mid ?? 0.5),
    // Kickoff is not in the record; the Q lookup supplies it. Keep the expected end for logs.
    live: false,
    marketType: "moneyline",
    seriesTicker: kalshiSeriesOf(m.ticker),
    eventTicker: m.event_ticker ?? undefined,
    ...(Number.isFinite(expectedEnd) ? { expectedEndAt: expectedEnd } : {}),
    takerFeeRate: KALSHI_TAKER_FEE_RATE,
  };
}

export class KalshiSportsLister implements SportsLister {
  private readonly base: string;
  private readonly fetchImpl: typeof fetch;

  constructor(apiBase: string, private readonly series: readonly string[] = DEFAULT_KALSHI_SERIES, fetchImpl?: typeof fetch) {
    this.base = apiBase.replace(/\/$/, "");
    this.fetchImpl = boundFetch(fetchImpl);
  }

  private async getJson(path: string, query: Record<string, string>): Promise<unknown> {
    const url = new URL(`${this.base}${path}`);
    for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
    const res = await this.fetchImpl(url.toString(), { headers: { accept: "application/json" } });
    if (!res.ok) throw new Error(`kalshi ${path} → ${res.status}`);
    return res.json();
  }

  /** Open team markets across the configured game series, paged by cursor (≤ 5 pages per series). */
  async listGames(p: { minVolume24h: number; maxHoursToStart: number; now: number }): Promise<SportsGame[]> {
    const rows: KalshiMarketRow[] = [];
    for (const series of this.series) {
      let cursor: string | undefined;
      for (let page = 0; page < 5; page++) {
        const body = (await this.getJson("/markets", { series_ticker: series, status: "open", limit: "200", ...(cursor ? { cursor } : {}) })) as { markets?: unknown[]; cursor?: string | null };
        for (const raw of body.markets ?? []) {
          const parsed = KalshiMarketSchema.safeParse(raw);
          if (parsed.success) rows.push(parsed.data);
        }
        cursor = body.cursor ?? undefined;
        if (!cursor || (body.markets ?? []).length === 0) break;
      }
    }
    // A game whose expected end is already past its horizon is not an upcoming game.
    const horizon = p.now + (p.maxHoursToStart + 12) * 3_600_000;
    const out: SportsGame[] = [];
    for (const m of rows) {
      const g = toKalshiSportsGame(m, rows.filter((s) => s.event_ticker === m.event_ticker));
      if (!g) continue;
      if (g.volume24h < p.minVolume24h) continue;
      if (g.expectedEndAt !== undefined && g.expectedEndAt > horizon) continue;
      out.push(g);
    }
    return out;
  }

  /** Kalshi carries no series history the zig-zag proxy can read; the proxy is a no-op here. */
  async lastMeeting(_game: SportsGame, _p: { maxDays: number; now: number }): Promise<LastMeeting | undefined> {
    return undefined;
  }
}
