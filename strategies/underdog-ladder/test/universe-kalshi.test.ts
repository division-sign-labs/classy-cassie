// strategies/underdog-ladder/test/universe-kalshi.test.ts
// Kalshi game discovery: team-market parsing with the sibling opponent, league mapping from the
// series ticker, cursor paging across configured series, and the universe filter keeping Kalshi
// rows that have no kickoff yet.
import { describe, expect, it, vi } from "vitest";
import { DEFAULT_KALSHI_SERIES, KALSHI_TAKER_FEE_RATE, KalshiSportsLister, filterGames, kalshiLeagueOf, leagueOf, toKalshiSportsGame } from "../src/index.js";

const phi = { ticker: "KXNFLGAME-26OCT26DALPHI-PHI", event_ticker: "KXNFLGAME-26OCT26DALPHI", title: "Philadelphia wins", yes_sub_title: "Philadelphia", status: "active", market_type: "binary",
  open_time: "2026-10-13T04:06:00Z", close_time: "2026-10-29T00:15:00Z", expected_expiration_time: "2026-10-27T03:15:00Z", yes_bid_dollars: "0.4900", yes_ask_dollars: "0.5100", volume_24h_fp: "319.63" };
const dal = { ...phi, ticker: "KXNFLGAME-26OCT26DALPHI-DAL", title: "Dallas wins", yes_sub_title: "Dallas", yes_bid_dollars: "0.4900", yes_ask_dollars: "0.5100" };

describe("Kalshi team markets as sports games", () => {
  it("parses a team market with its sibling as the opponent, mid price, contract volume in USD and the Kalshi fee", () => {
    const g = toKalshiSportsGame(phi, [phi, dal] as never)!;
    expect(g).toMatchObject({ venue: "kalshi", marketRef: "KXNFLGAME-26OCT26DALPHI-PHI", outcomes: ["Philadelphia", "Dallas"], yesPrice: 0.5, marketType: "moneyline",
      seriesTicker: "KXNFLGAME", eventTicker: "KXNFLGAME-26OCT26DALPHI", live: false, takerFeeRate: KALSHI_TAKER_FEE_RATE });
    expect(g.gameStartAt).toBeUndefined();
    expect(g.expectedEndAt).toBe(Date.parse("2026-10-27T03:15:00Z"));
    expect(g.volume24h).toBeCloseTo(319.63 * 0.5, 6);
  });

  it("names the second outcome No without a sibling and drops provisional, combo and non-binary rows", () => {
    expect(toKalshiSportsGame(phi)!.outcomes).toEqual(["Philadelphia", "No"]);
    expect(toKalshiSportsGame({ ...phi, is_provisional: true })).toBeUndefined();
    expect(toKalshiSportsGame({ ...phi, mve_collection_ticker: "KXMVE" })).toBeUndefined();
    expect(toKalshiSportsGame({ ...phi, market_type: "scalar" })).toBeUndefined();
    expect(toKalshiSportsGame({ ...phi, status: "settled" })).toBeUndefined();
  });

  it("maps game series to league codes and leaves tournament-winner series out", () => {
    expect(kalshiLeagueOf("KXNFLGAME-26OCT26DALPHI-PHI")).toBe("nfl");
    expect(kalshiLeagueOf("KXNCAAFGAME-26OCT17ILSTSIU-SIU")).toBe("cfb");
    expect(kalshiLeagueOf("KXATPMATCH-26OCT14ABC-XYZ")).toBe("atp");
    expect(kalshiLeagueOf("KXATPGAME-26-ALC")).toBeUndefined();
    expect(leagueOf(undefined, "KXNHLGAME", "KXNHLGAME-26OCT13BOSSJ")).toBe("nhl");
    expect(leagueOf("nhl|bos|sj|x", "KXNHLGAME")).toBe("nhl");
    expect(DEFAULT_KALSHI_SERIES).toContain("KXWNBAGAME");
  });

  it("keeps Kalshi rows without a kickoff through the universe filter and still drops Polymarket rows without one", () => {
    const k = toKalshiSportsGame(phi, [phi, dal] as never)!;
    const p = { ...k, venue: "polymarket" as const };
    const now = Date.parse("2026-10-14T12:00:00Z");
    const kept = filterGames([k, p], { marketTypes: ["moneyline"], leagues: [], minVolume24h: 0, maxHoursToStart: 336, now });
    expect(kept.map((g) => g.venue)).toEqual(["kalshi"]);
    expect(filterGames([k], { marketTypes: ["moneyline"], leagues: ["nba"], minVolume24h: 0, maxHoursToStart: 336, now })).toEqual([]);
    expect(filterGames([k], { marketTypes: ["moneyline"], leagues: ["nfl"], minVolume24h: 0, maxHoursToStart: 336, now })).toHaveLength(1);
  });

  it("pages every configured series by cursor and skips games ending beyond the horizon", async () => {
    const calls: URL[] = [];
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      calls.push(url);
      const series = url.searchParams.get("series_ticker");
      const cursor = url.searchParams.get("cursor");
      if (series === "KXNFLGAME" && !cursor) return Response.json({ markets: [phi], cursor: "c2" });
      if (series === "KXNFLGAME" && cursor === "c2") return Response.json({ markets: [dal], cursor: null });
      if (series === "KXNBAGAME") return Response.json({ markets: [{ ...phi, ticker: "KXNBAGAME-27JAN01LALDEN-LAL", event_ticker: "KXNBAGAME-27JAN01LALDEN", yes_sub_title: "LA Lakers", expected_expiration_time: "2027-01-02T03:00:00Z" }], cursor: null });
      return Response.json({ markets: [], cursor: null });
    }) as typeof fetch;
    const lister = new KalshiSportsLister("https://api.example/trade-api/v2/", ["KXNFLGAME", "KXNBAGAME"], fetchImpl);
    const games = await lister.listGames({ minVolume24h: 0, maxHoursToStart: 336, now: Date.parse("2026-10-14T12:00:00Z") });
    expect(games.map((g) => g.marketRef)).toEqual(["KXNFLGAME-26OCT26DALPHI-PHI", "KXNFLGAME-26OCT26DALPHI-DAL"]);
    // Siblings are resolved across pages of the same event.
    expect(games[0]!.outcomes).toEqual(["Philadelphia", "Dallas"]);
    expect(calls.map((u) => `${u.pathname}?${u.searchParams.get("series_ticker")}:${u.searchParams.get("cursor") ?? ""}`)).toEqual([
      "/trade-api/v2/markets?KXNFLGAME:", "/trade-api/v2/markets?KXNFLGAME:c2", "/trade-api/v2/markets?KXNBAGAME:",
    ]);
    expect(await lister.lastMeeting(games[0]!, { maxDays: 4, now: 0 })).toBeUndefined();
  });
});
