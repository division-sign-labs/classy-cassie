// strategies/underdog-ladder/src/universe.ts
// Sports-game discovery over Polymarket's public Gamma API. Gamma marks game
// markets with `gameStartTime`, `sportsMarketType` (moneyline/spreads/totals)
// and, on the parent event, `live`, `score`, `period` and the league `series`.
// That is everything the entry gate needs: pre-game, which sport, who is the
// underdog — and, for the zig-zag proxy, the result of the same two teams'
// previous meeting in the series.
//
// Read-only and unauthenticated, like core's discovery listers. Kept in the
// strategy rather than core because the fields are sports-specific. Gamma is
// enrichment here (universe, outcome names, live flag, zig-zag); Q comes from the
// forecast lookups in index.ts.

import { z } from "zod";
import { boundFetch } from "@quotient-forecasting/cassie-core";

export interface SportsGame {
  venue: "polymarket" | "kalshi";
  /** Polymarket: YES-token CLOB id = outcome[0] (the first-listed team). Kalshi: the team market's ticker. The engine's marketRef. */
  marketRef: string;
  conditionId?: string;
  question: string;
  /** [outcome0, outcome1], e.g. ["Rangers", "Capitals"]. */
  outcomes: [string, string];
  yesPrice?: number;
  volume24h: number;
  gameStartAt?: number;
  live: boolean;
  marketType: "moneyline" | "spreads" | "totals" | "other";
  seriesId?: string;
  seriesTicker?: string;
  seriesTitle?: string;
  eventTicker?: string;
  /** Kalshi: expected settlement time, roughly game end; a logging hint, never the entry window. */
  expectedEndAt?: number;
  /** Venue taker fee as a rate on P·(1−P) per contract leg, when the catalog states one (Gamma feeSchedule, Kalshi 0.07). */
  takerFeeRate?: number;
}

export interface LastMeeting {
  /** Outcome name that lost the previous meeting. */
  loser: string;
  gameStartAt?: number;
  eventTicker?: string;
}

export interface SportsLister {
  listGames(p: { minVolume24h: number; maxHoursToStart: number; now: number }): Promise<SportsGame[]>;
  /** Most recent closed meeting of the same two outcomes in the same series, or undefined. */
  lastMeeting(game: SportsGame, p: { maxDays: number; now: number }): Promise<LastMeeting | undefined>;
}

const Str = z.string().nullish();

const SeriesSchema = z.object({ id: z.union([z.string(), z.number()]).nullish(), ticker: Str, title: Str, slug: Str }).loose();

const EventSchema = z
  .object({
    ticker: Str,
    slug: Str,
    live: z.boolean().nullish(),
    closed: z.boolean().nullish(),
    series: z.array(SeriesSchema).nullish(),
    markets: z.array(z.unknown()).nullish(),
  })
  .loose();

const MarketSchema = z
  .object({
    question: Str,
    conditionId: Str,
    clobTokenIds: z.union([z.string(), z.array(z.string())]).nullish(),
    outcomes: z.union([z.string(), z.array(z.string())]).nullish(),
    outcomePrices: z.union([z.string(), z.array(z.union([z.string(), z.number()]))]).nullish(),
    volume24hr: z.union([z.number(), z.string()]).nullish(),
    gameStartTime: Str,
    sportsMarketType: Str,
    closed: z.boolean().nullish(),
    active: z.boolean().nullish(),
    events: z.array(EventSchema).nullish(),
    feesEnabled: z.boolean().nullish(),
    feeType: Str,
    feeSchedule: z.union([z.string(), z.object({ rate: z.union([z.number(), z.string()]).nullish() }).loose()]).nullish(),
  })
  .loose();

/** Gamma's taker fee rate for a sports market (feeSchedule.rate when fees are on), else 0. */
export function gammaTakerFeeRate(m: { feesEnabled?: boolean | null; feeType?: string | null; feeSchedule?: string | { rate?: number | string | null } | null }): number {
  if (m.feesEnabled === false || m.feeType === "zero_fees") return 0;
  let sched: { rate?: number | string | null } | null | undefined = typeof m.feeSchedule === "string" ? undefined : m.feeSchedule;
  if (typeof m.feeSchedule === "string") {
    try { sched = JSON.parse(m.feeSchedule) as { rate?: number | string | null }; } catch { sched = undefined; }
  }
  const rate = Number(sched?.rate);
  return Number.isFinite(rate) && rate >= 0 && rate < 0.5 ? rate : 0;
}

function parseList<T = unknown>(v: string | T[] | null | undefined): T[] {
  try {
    const list = typeof v === "string" ? (JSON.parse(v) as unknown[]) : v;
    return Array.isArray(list) ? (list as T[]) : [];
  } catch {
    return [];
  }
}

/** Gamma writes "2026-10-09 23:00:00+00"; Date.parse wants ISO. */
export function parseGammaTime(s: string | null | undefined): number | undefined {
  if (!s) return undefined;
  const iso = s.trim().replace(" ", "T").replace(/([+-]\d\d)$/, "$1:00");
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : undefined;
}

export function marketTypeOf(s: string | null | undefined): SportsGame["marketType"] {
  return s === "moneyline" || s === "spreads" || s === "totals" ? s : "other";
}

export function toSportsGame(raw: unknown, parentEvent?: z.output<typeof EventSchema>): SportsGame | undefined {
  const parsed = MarketSchema.safeParse(raw);
  if (!parsed.success) return undefined;
  const m = parsed.data;
  const tokens = parseList<string>(m.clobTokenIds);
  const outcomes = parseList<string>(m.outcomes);
  const prices = parseList<string | number>(m.outcomePrices).map(Number);
  const ev = parentEvent ?? m.events?.[0];
  const series = ev?.series?.[0];
  if (!tokens[0] || !m.question || outcomes.length < 2 || m.closed === true) return undefined;
  return {
    venue: "polymarket",
    marketRef: tokens[0],
    conditionId: m.conditionId ?? undefined,
    question: m.question,
    outcomes: [String(outcomes[0]), String(outcomes[1])],
    yesPrice: Number.isFinite(prices[0]) ? prices[0] : undefined,
    volume24h: Number(m.volume24hr ?? 0) || 0,
    gameStartAt: parseGammaTime(m.gameStartTime),
    live: ev?.live === true,
    marketType: marketTypeOf(m.sportsMarketType),
    seriesId: series?.id !== undefined && series.id !== null ? String(series.id) : undefined,
    seriesTicker: series?.ticker ?? series?.slug ?? undefined,
    seriesTitle: series?.title ?? undefined,
    eventTicker: ev?.ticker ?? ev?.slug ?? undefined,
    takerFeeRate: gammaTakerFeeRate(m),
  };
}

const LEAGUE_ALIASES: Record<string, string> = { ncaaf: "cfb" };
const KNOWN_LEAGUES = new Set(["nfl", "cfb", "nba", "wnba", "mlb", "nhl", "atp", "wta", "ufc", "mls", "epl"]);

/** Kalshi game series → league code (mirrors universe-kalshi.ts without importing it). */
const KALSHI_SERIES: Record<string, string> = { kxnflgame: "nfl", kxncaafgame: "cfb", kxnbagame: "nba", kxwnbagame: "wnba", kxmlbgame: "mlb", kxnhlgame: "nhl", kxatpmatch: "atp", kxwtamatch: "wta", kxufcfight: "ufc" };

/** League code from the publisher's gameKey prefix (`nfl|car|cle|…`), else the Gamma series/event ticker prefix, else the Kalshi series. */
export function leagueOf(gameKey?: string | null, seriesTicker?: string | null, eventTicker?: string | null): string | undefined {
  const fromKey = gameKey?.split("|")[0]?.trim().toLowerCase();
  if (fromKey) return LEAGUE_ALIASES[fromKey] ?? fromKey;
  for (const ticker of [seriesTicker, eventTicker]) {
    const base = ticker?.trim().toLowerCase().split("-")[0];
    if (!base) continue;
    if (KNOWN_LEAGUES.has(LEAGUE_ALIASES[base] ?? base)) return LEAGUE_ALIASES[base] ?? base;
    if (KALSHI_SERIES[base]) return KALSHI_SERIES[base];
  }
  return undefined;
}

/** A game that started more than this long ago is over for entry purposes. */
export const GAME_OVER_AFTER_MS = 12 * 3_600_000;

/** Pure universe filter shared by the live lister and tests. */
export function filterGames(
  games: SportsGame[],
  p: { marketTypes: SportsGame["marketType"][]; leagues: string[]; minVolume24h: number; maxHoursToStart: number; now: number; allowLive?: boolean },
): SportsGame[] {
  const leagues = p.leagues.map((l) => l.toLowerCase()).filter(Boolean);
  const horizon = p.now + p.maxHoursToStart * 3_600_000;
  return games.filter((g) => {
    if (!p.marketTypes.includes(g.marketType)) return false;
    if (g.volume24h < p.minVolume24h) return false;
    if (g.gameStartAt === undefined) {
      // Kalshi rows carry no kickoff; the scan applies the window once the Q lookup supplies it.
      if (g.venue !== "kalshi") return false;
    } else {
      if (g.gameStartAt > horizon) return false;
      const started = g.live || g.gameStartAt <= p.now;
      if (started && !p.allowLive) return false;
      if (started && p.now - g.gameStartAt > GAME_OVER_AFTER_MS) return false;
    }
    if (leagues.length > 0) {
      const code = leagueOf(undefined, g.seriesTicker, g.eventTicker);
      const hay = `${g.seriesTicker ?? ""} ${g.seriesTitle ?? ""} ${g.eventTicker ?? ""}`.toLowerCase();
      if (!(code && leagues.includes(code)) && !leagues.some((l) => hay.includes(l))) return false;
    }
    return true;
  });
}

export class GammaSportsLister implements SportsLister {
  private readonly base: string;
  private readonly fetchImpl: typeof fetch;

  constructor(gammaBase: string, fetchImpl?: typeof fetch) {
    this.base = gammaBase.replace(/\/$/, "");
    this.fetchImpl = boundFetch(fetchImpl);
  }

  private async getJson(path: string, query: Record<string, string>): Promise<unknown> {
    const url = new URL(`${this.base}${path}`);
    for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
    const res = await this.fetchImpl(url.toString(), { headers: { accept: "application/json" } });
    if (!res.ok) throw new Error(`gamma ${path} → ${res.status}`);
    return res.json();
  }

  async listGames(p: { minVolume24h: number; maxHoursToStart: number; now: number }): Promise<SportsGame[]> {
    // Gamma pre-filters best-effort (snake_case params only); end_date_max
    // bounds the fetch since a game market ends at its start time.
    const body = await this.getJson("/markets", {
      closed: "false",
      active: "true",
      order: "volume24hr",
      ascending: "false",
      limit: "500",
      volume_num_min: String(p.minVolume24h),
      end_date_max: new Date(p.now + p.maxHoursToStart * 3_600_000).toISOString(),
    });
    const rows = Array.isArray(body) ? body : [];
    const out: SportsGame[] = [];
    for (const raw of rows) {
      const g = toSportsGame(raw);
      if (g && g.gameStartAt !== undefined) out.push(g);
    }
    return out;
  }

  async lastMeeting(game: SportsGame, p: { maxDays: number; now: number }): Promise<LastMeeting | undefined> {
    if (!game.seriesId) return undefined;
    const body = await this.getJson("/events", {
      series_id: game.seriesId,
      closed: "true",
      limit: "60",
      order: "startDate",
      ascending: "false",
    });
    const events = Array.isArray(body) ? body : [];
    const want = new Set(game.outcomes.map((o) => o.toLowerCase()));
    const floor = p.now - p.maxDays * 86_400_000;
    let best: LastMeeting | undefined;
    for (const rawEv of events) {
      const ev = EventSchema.safeParse(rawEv);
      if (!ev.success) continue;
      for (const rawM of ev.data.markets ?? []) {
        const m = MarketSchema.safeParse(rawM);
        if (!m.success || marketTypeOf(m.data.sportsMarketType) !== "moneyline") continue;
        const outcomes = parseList<string>(m.data.outcomes).map(String);
        if (outcomes.length < 2 || !outcomes.every((o) => want.has(o.toLowerCase()))) continue;
        const start = parseGammaTime(m.data.gameStartTime);
        if (start === undefined || start < floor || (game.gameStartAt !== undefined && start >= game.gameStartAt)) continue;
        const prices = parseList<string | number>(m.data.outcomePrices).map(Number);
        // Gamma's closed prices are often 0.99/0.01 rather than exactly 1/0.
        const p0 = prices[0] ?? NaN, p1 = prices[1] ?? NaN;
        const loserIdx = p0 <= 0.02 && p1 >= 0.98 ? 0 : p1 <= 0.02 && p0 >= 0.98 ? 1 : -1;
        if (loserIdx < 0) continue;
        if (!best || (best.gameStartAt ?? 0) < start) {
          best = { loser: outcomes[loserIdx]!, gameStartAt: start, eventTicker: ev.data.ticker ?? undefined };
        }
      }
    }
    return best;
  }
}
