// strategies/underdog-ladder/test/universe.test.ts
import { describe, expect, it } from "vitest";
import { GammaSportsLister, filterGames, leagueOf, parseGammaTime, toSportsGame, type SportsGame } from "../src/universe.js";

const now = Date.parse("2026-10-09T18:00:00Z");

function row(p: { id: string; q: string; outcomes: [string, string]; prices: [string, string]; start: string; type?: string; series?: string; live?: boolean; closed?: boolean; vol?: number }) {
  return {
    id: p.id, question: p.q, conditionId: `0x${p.id}`, clobTokenIds: JSON.stringify([`${p.id}-a`, `${p.id}-b`]), outcomes: JSON.stringify(p.outcomes),
    outcomePrices: JSON.stringify(p.prices), volume24hr: p.vol ?? 400_000, gameStartTime: p.start, sportsMarketType: p.type ?? "moneyline", closed: p.closed ?? false, active: true,
    events: [{ ticker: `${p.series ?? "nba"}-${p.id}`, slug: `${p.series ?? "nba"}-${p.id}`, live: p.live ?? false, series: [{ id: 7, ticker: `${p.series ?? "nba"}-2026`, title: (p.series ?? "nba").toUpperCase() }] }],
  };
}

describe("gamma universe", () => {
  it("parses Gamma rows and filters to pre-game moneylines inside the window", () => {
    const rows = [
      row({ id: "1", q: "Rangers vs. Capitals", outcomes: ["Rangers", "Capitals"], prices: ["0.42", "0.58"], start: "2026-10-09 23:00:00+00", series: "nhl" }),
      row({ id: "2", q: "Lakers vs. Nuggets", outcomes: ["Lakers", "Nuggets"], prices: ["0.35", "0.65"], start: "2026-10-11 02:00:00+00" }),
      row({ id: "3", q: "Spread", outcomes: ["Lakers", "Nuggets"], prices: ["0.5", "0.5"], start: "2026-10-11 02:00:00+00", type: "spreads" }),
      row({ id: "4", q: "Started", outcomes: ["A", "B"], prices: ["0.2", "0.8"], start: "2026-10-09 17:00:00+00", live: true }),
      row({ id: "5", q: "Far", outcomes: ["A", "B"], prices: ["0.2", "0.8"], start: "2026-11-09 17:00:00+00" }),
    ];
    const games = rows.map((r) => toSportsGame(r)).filter((g): g is SportsGame => g !== undefined);
    expect(games).toHaveLength(5);
    expect(games[0]!.gameStartAt).toBe(Date.parse("2026-10-09T23:00:00Z"));
    expect(parseGammaTime("2026-10-03 19:30:00+00")).toBe(Date.parse("2026-10-03T19:30:00Z"));
    const kept = filterGames(games, { marketTypes: ["moneyline"], leagues: [], minVolume24h: 25_000, maxHoursToStart: 336, now });
    expect(kept.map((g) => g.question)).toEqual(["Rangers vs. Capitals", "Lakers vs. Nuggets"]);
    const live = filterGames(games, { marketTypes: ["moneyline"], leagues: [], minVolume24h: 0, maxHoursToStart: 336, now, allowLive: true });
    expect(live.map((g) => g.question)).toContain("Started");
    const nba = filterGames(games, { marketTypes: ["moneyline"], leagues: ["nba"], minVolume24h: 0, maxHoursToStart: 336, now });
    expect(nba.map((g) => g.question)).toEqual(["Lakers vs. Nuggets"]);
  });

  it("derives the league from the gameKey prefix, else the series ticker", () => {
    expect(leagueOf("nfl|car|cle|20260927T1700")).toBe("nfl");
    expect(leagueOf("NCAAF|a|b|x")).toBe("cfb");
    expect(leagueOf(undefined, "nhl-2026")).toBe("nhl");
    expect(leagueOf(undefined, undefined, "wnba-2026-lv-ny")).toBe("wnba");
    expect(leagueOf(undefined, "setkameua-games")).toBeUndefined();
  });

  it("lastMeeting accepts 0.99/0.01 closed prices and ignores the game itself", async () => {
    const game: SportsGame = { venue: "polymarket", marketRef: "x", question: "A vs. B", outcomes: ["A", "B"], volume24h: 1, gameStartAt: now + 3_600_000, live: false, marketType: "moneyline", seriesId: "7" };
    const body = [{ ticker: "nba-prev", series: [{ id: 7 }], markets: [
      { question: "A vs. B", clobTokenIds: '["t1","t2"]', outcomes: '["A","B"]', outcomePrices: '["0.01","0.99"]', sportsMarketType: "moneyline", gameStartTime: "2026-10-08 00:00:00+00" },
    ] }];
    const fetchImpl = (async () => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } })) as unknown as typeof fetch;
    const lister = new GammaSportsLister("https://gamma.example", fetchImpl);
    const last = await lister.lastMeeting(game, { maxDays: 4, now });
    expect(last?.loser).toBe("A");
  });
});
