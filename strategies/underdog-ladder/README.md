# underdog-ladder

A Cassie strategy for Polymarket sports game markets: buy the **underdog Q favours** when
the price is right, then exit through a **per-league take-profit ladder**.

**Scan (every `scanIntervalMin`):** list upcoming games on Gamma (published sports signals
seed the same list for free), read Q's latest forecast for each through the bot's forecast
lookups (cached per market; pre-game views refresh every `quotient.pregameRefreshMin`,
in-play views every `quotient.liveRefreshMin`, under a per-scan lookup budget), and keep
every game where Q's side can be bought below `entry.underdogMaxPrice`. Each kept game goes
on a watch list with a target price.

**Every tick (venue reads only):** quote each watched game and buy once the held side's ask
is at the target (`entry.mode: "dip"` waits for a price drop that opens the spread to
`Q − dipEdgePp`; `"immediate"` buys as soon as `Q − ask ≥ minEdgePp`). Run the ladder over
every held position and emit its exit while the condition holds.

The exit rules a league runs under are the outcome of
`research/underdog-take-profit-2026-10-13/` (minute-level replay of Q sports forecasts
and a two-season Q-agnostic control), which also decides whether a stop belongs. Its
`recommended-config.json` is the block to paste; the schema below is wide enough to express
every rule the study compared.

## Exit rules

| section | what it does | default |
|---|---|---|
| `takeProfit.tranches` | ordered `{gainPct, fraction}`; each sells `fraction` of the original position once the price is `gainPct` above entry. `[{50, 1}]` is a plain cap; `[{10, .5}, {25, .5}]` scales out. `urgent` = marketable sell now (bounded by `minPricePct` below the trigger); `false` = the executor's passive-then-cross exit | `null` (off) |
| `armFloor` | once up `armPct`, a floor at `+floorPct` protects the remainder; `trailPct` lets the floor follow the high-water mark; `confirmTicks` filters a single bad print | arm 12 / floor 10 |
| `stop.pricePct` | hard stop below entry while the floor is not armed | `null` |
| `stop.qFlip` | sell when `confirmations` distinct committed forecasts put Q below 0.5 on the held side; `requireBelowMarket` is the production flip-flat rule; `afterKickoffOnly` and `includeLive` gate the live lane | `null` |
| `priceBasis` | `bid` tests what a sell actually gets; `mid` fires later on the way down | `bid` |
| `urgentMinPricePct` | floor for floor/stop/Q-flip market sells, as % below the trigger | `null` (sweep) |

"Hold to resolution" is `{ "takeProfit": null, "armFloor": null, "stop": { "pricePct": null, "qFlip": null } }`.

### Per-league overrides

```json
"leagues": {
  "default": { "entry": { "dipEdgePp": 12 } },
  "nhl":     { "exit": { "armFloor": null, "takeProfit": { "tranches": [{ "gainPct": 20, "fraction": 1 }] } } },
  "nfl":     { "entry": { "allowInPlay": true } }
}
```

Keys are league codes from the publisher's `gameKey` prefix (`nfl|car|cle|…`): nfl, cfb,
nba, wnba, mlb, nhl, atp, wta, ufc. An override replaces a whole section (`armFloor`,
`takeProfit`, `stop`, …); `default` applies to every league before the specific one.

## Entry rules

| key | meaning | default |
|---|---|---|
| `mode` | `dip` waits for the ask to reach `Q − dipEdgePp` (capped at `underdogMaxPrice − 1c`); `immediate` buys once `Q − ask ≥ minEdgePp` | `dip` |
| `dipEdgePp`, `minEdgePp`, `dipConfirmTicks` | edge in probability points; consecutive ticks the dip must hold | 10 / 8 / 1 |
| `underdogMaxPrice`, `underdogMinPrice` | Q's side must be priced in `[min, max)` | 0.5 / 0.08 |
| `resolveWithinDays` | games starting within this window only | 14 |
| `minMinutesBeforeStart`, `allowInPlay` | pre-game cutoff; whether a mid-game dip may open a position (Q then comes from the live lane) | 2 / `false` |
| `onePositionPerGame` | both moneyline tokens of a game share a `gameKey`; hold at most one | `true` |
| `takerFeeRate` | taker fee rate on `P·(1−P)` the edge and dip target are computed net of; `null` = the venue's rate (Kalshi 0.07; Polymarket the Gamma `feeSchedule.rate` when fees are on, else 0) | `null` |

## Venues

The strategy runs on **Polymarket** and **Kalshi**; the bot's venue decides the catalog, the
quotes and the fee.

| | Polymarket | Kalshi |
|---|---|---|
| discovery | Gamma `sportsMarketType=moneyline` game markets (`universe.enrichFromGamma`) | open team markets in `universe.kalshiSeries` (default `KXNFLGAME`, `KXNCAAFGAME`, `KXNBAGAME`, `KXWNBAGAME`, `KXMLBGAME`, `KXNHLGAME`, `KXATPMATCH`, `KXWTAMATCH`, `KXUFCFIGHT`) |
| marketRef | YES CLOB token of the first-listed team | the team market's ticker (`KXNFLGAME-26OCT26DALPHI-PHI`) |
| kickoff | Gamma `gameStartTime` or the Q lookup | the Q lookup only (`sports.kickoffAt`); a game with no kickoff yet is watched but never entered |
| one position per game | `gameKey`, else the Gamma event | `gameKey`, else the Kalshi event ticker shared by both team markets |
| taker fee in the edge | Gamma `feeSchedule.rate` when fees are on (0.05 / 0.03 on 2026 sports), else 0 | 0.07 |
| zig-zag proxy | Gamma series history | off (no history to read) |
| execution | adaptive executor (strategy-Q admission) | adaptive executor on the same generic path; the executor reserves the Kalshi taker fee at entry (`provenance.takerFeeRate`) |
| settlement | auto-redeem through the gasless credential | Kalshi settles the account itself; no redeem step |

Kalshi bots need a US droplet region (`cassie deploy` refuses non-US regions for Kalshi).

## Execution

- Runs under the **adaptive executor**. Entries carry `provenance.qSource = "strategy"` with
  the strategy's own Q, so the executor admits them without a published signal and stops a
  working entry once that Q view is older than `signals.maxAgeSec` ("strategy Q is stale").
  The entry `limitPrice` is the dip target; the executor crosses inside it.
- Exits are re-emitted every tick while their condition holds, which the executor requires
  (an exit it does not see again is canceled as "exit condition cleared"). Floor, stop and
  Q-flip exits are market sells of the whole position, bounded by `urgentMinPricePct` when
  set; take-profit tranches sell a `fraction` of the current position.
- **No sports hold.** The engine's hold-after-kickoff guard is off for this strategy so
  in-game take-profits work; `entry.allowInPlay` governs entries only.
- Under `execution.mode: "legacy"` exits are IOC market sells gated on one resting sell per
  market; tranche fractions are honoured there too.
- The floor is a trigger, not a fill: a score that gaps the book between two ticks fills at
  the gap. `confirmTicks` trades a little latency for immunity to a single bad print.

## Setup

Create a Polymarket or Kalshi bot (`cassie init`, strategy `signals`), then edit
`~/.cassie/bots/<botId>.json`:

```json
{
  "tickIntervalMin": 0.25,
  "strategy": {
    "id": "underdog-ladder",
    "config": { "...": "paste research/underdog-take-profit-2026-10-13/recommended-config.json, or UNDERDOG_LADDER_PRESET" }
  }
}
```

The first eight keys of the config (`allocationMode`, `dailyBudgetUsd`, `positionBudgetPct`,
`signalPollIntervalMin`, `exitRetrySec`, `entrySpreadPp`, `maxEntrySpreadPp`,
`minExitDepth2cUsd`) are read raw by the executor and must be present; the bot refuses to
start and prints the block to paste when any is missing. `cassie strategy <botId>` is the
signals tuner and refuses this strategy; edit the JSON and restart.

## Quotient usage

Forecast lookups are the only billed call: one batch per 10 markets, at most
`quotient.maxLookupsPerScan` batches per scan, refreshed on the pre-game/in-play split
above. Published sports signals are read from the feed at no extra cost. Nothing about the
account flows to Quotient; calls are market-scoped.

## Reporting

One log line per scan (`scan: N games, S sports signals, W watched, B lookup batch(es);
skipped {...}`), one per ladder start and per floor arm, and the usual `entry` / `exit`
alerts whose reasons read `dip entry: …`, `ladder tp 1/2: …`, `ladder floor: …`,
`ladder stop: …`, `ladder q-flip: …`. `strategy.lastScan` holds the latest `ScanReport`.

## Tests

`strategies/underdog-ladder/test/` covers the ladder machine, the schema and league
overrides, the Q-flip counter, the Gamma universe, and full strategy ticks (watch list, dip
and immediate entries, one position per game, in-play and window gates, stale Q, lookup
budget, both exit paths). `packages/core/test/underdog-ladder-engine.test.ts` runs the
strategy inside the engine with the adaptive executor.
