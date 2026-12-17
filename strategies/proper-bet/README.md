# proper-bet

A Cassie strategy for **Kalshi**: Brier proper betting on Q's forecasts.

**Rule.** When Q differs from the Kalshi price, buy `2 × k × (Q − price)` shares on the side
Q thinks is cheap, where `k = scalePerEquity × equity` (0.12 × $500 = 60; it follows the
real bankroll every tick). The price is that side's best ask, which is also the limit price,
and the gap is measured there (`order.entryAt: "bid"` measures and prices at the best bid). Enter once, at the first qualifying forecast, and hold to
settlement. The strategy never emits exits.

**Universe.** Markets that start within `maxDaysToStart` days: the kickoff for sports, the
close for everything else. Topics are /accuracy's topic keys, classified by a port of
trade-signals' `topicOf` (`src/topic.ts`, pinned by `test/topic.test.ts`). Sports must be in
`sportsSeries`; commodities must be in `commoditySeries` and pass the stricter commodity
liquidity profile, at most `maxRungsPerEvent` rungs per Kalshi event, under the commodities
topic cap.

## Each tick

1. Read new committed Kalshi forecasts from the runtime's forecast feed
   (`signals.allForecasts`) since the cursor in strategy memory. The feed is the Quotient API
   (`GET /api/v1/latest`, 6 h read-back) when the bot has a Quotient key, else the Quotient
   graph (24 h read-back). Drop off-record forecasters and refresh reasons, and closed
   markets.
2. Keep the configured topics and series.
3. Keep markets inside the window and before their cutoff: `kickoff − stopBeforeKickoffSec`
   (sports) or `close − stopBeforeCloseMin` (others). Commodities also need
   `close − now ≥ minHoursToClose`, checked again at every evaluation.
4. The latest such forecast is the market's current Q. A forecast at least as new as the
   current Q that puts the market past its cutoff, beyond the window, inside
   `minHoursToClose`, or closed drops the candidate and cancels a working entry admitted on
   older information. A candidate that reaches its cutoff is dropped and its working entry
   canceled too. These cancels repeat each tick until the executor snapshot shows the parent
   canceling.
5. A market with a held position, or a parent with any fill, is done for good. A canceled,
   zero-fill `PERMISSION_DENIED_FOR_SUBTRADER` without a venue order ID does not occupy
   an event slot. Cassie checks that the same subaccount has positive cash on the market's
   exchange index and that Kalshi updated that balance after the denial. An unrelated
   balance change can also advance this timestamp. Another refusal requires a later update.
   Other 403s stay blocked. Sports entries and recovered markets require a forecast
   published within 24 hours. Sports: one
   bet per Kalshi event (both team markets share it), read from positions and the executor
   snapshot as well as memory. Commodities: at most `maxRungsPerEvent` done or working rungs
   per event.
6. A working entry that sees a newer forecast: cancel it when Q flipped,
   `Q_side − (executor maker price ?? limit) < gapFloorPp`, or the order's end
   `min(admitted deadline, new cutoff)` is under a minute away. Otherwise re-emit the enter as
   a Q update: `provenance.qUpdateFor` names the parent, `makerEntry.deadlineAt` is
   `min(admitted deadline, new cutoff)` (an earlier kickoff or close shortens the order), and
   the target never grows. The executor recomputes the cap from the new Q. A Q update counts
   as delivered only when the executor answers with that parent's id; a refusal or a thrown
   admission leaves it unsent, and the next tick sends it again while the parent is active.
   A parent that is already fully filled gets no Q update.
7. Every other candidate is qualified at most once per 5 minutes: one batched
   `marketStats` read for all of them, then the side's order book for the survivors.
   - Side = YES when `q − yesBid ≥ yesAsk − q`, else NO; price = `yesBid` or `1 − yesAsk`.
   - Qualifies when the gap at that price is at least `gapFloorPp`.
   - Liquidity gate: spread, side price band, ask depth within 2c of the side's best ask,
     24 h volume, and the bet as a share of 24 h volume.
   - Larger gaps take the headroom first. Shares are capped by `maxBetPct`, `eventCapPct`,
     `topicCapPct` and cash less working orders, and skipped below one lot.
8. Each `enter` carries `limitPrice` (the side's ask) and `provenance.makerEntry`
   (`packages/core/src/engine/maker-entry.ts`): the floor, `k`, target shares, the deadline
   `min(now + lifetimeHours, cutoff)`, `take: true`, and the fee rate to reserve: the taker
   rate, 0.07 × the series multiplier (0.07 when the read fails). The executor sends one
   limit order at the current ask (rounded up to the tick) while that price is at most
   `Q_side − floor`. It buys what is offered there. Any remainder rests at that price until
   the deadline, and it is never repriced or sent again. The remainder ends early in four
   cases: a newer forecast leaves less than the floor at its price, a newer forecast's cutoff
   comes earlier, the portfolio caps shrink below it, or the bot pauses, restarts or stops.
   With `order.entryAt: "bid"` the entry carries `take: false`, step and reprice timing,
   and the maker fee rate (0.0175 × multiplier on series that charge makers, else 0). The
   executor then works a post-only bid that steps up to `min(ask − tick, Q_side − floor)`.

An emitted entry holds its market for 15 minutes until the executor snapshot shows the
parent; an outright refusal frees it at once. A parent that ends with zero fills (deadline,
restart, pause, outage) lets the market qualify again on a later evaluation.

## Config

| key | meaning | default |
|---|---|---|
| `gapFloorPp` | minimum `Q_side − price` at the entry price, probability points | 5 |
| `scalePerEquity` | `k = scalePerEquity × equity` | 0.12 |
| `maxDaysToStart` | window to kickoff (sports) or close | 5 |
| `topics` | /accuracy topic keys to trade (sports, politics, elections, mentions, geopolitics, economy, tech-business, commodities, crypto, equities, culture, other) | sports, geopolitics, elections, tech-business, politics, commodities |
| `sportsSeries` | Allowed Kalshi ticker prefixes. Use `["KXNCAAMBGAME"]` for men's college basketball only. Removing a series drops cached candidates and cancels working entries. Filled positions stay open. | KXWTAMATCH, KXNCAAMBGAME, KXNFLGAME, KXNBAGAME, KXNHLGAME |
| `commoditySeries` | Kalshi commodity series | KXCOPPERD, KXCOPPERW, KXCOPPERMON, KXWTI, KXWTIW, KXNATGASD, KXNATGASW, KXNATGASMON, KXGOLDD, KXGOLDW |
| `liquidity.default` | `maxSpreadC`, `sidePriceMin`, `sidePriceMax`, `minOppositeDepth2cUsd`, `minVolume24h` (contracts), `maxParticipationPct` | 5, 0.05, 0.95, 25, 100, 5 |
| `liquidity.commodities` | the same keys plus `maxRungsPerEvent`, `minHoursToClose` | 3, 0.15, 0.85, 100, 1000, 2, 2, 2 |
| `topicCapPct` | topic exposure cap, % of equity (held at cost + working orders) | `{ "commodities": 40 }` |
| `maxBetPct` | one bet's `shares × price`, % of equity | 3 |
| `eventCapPct` | one Kalshi event's exposure, % of equity; the executor reads it too | 6 |
| `order` | `entryAt` (`ask` or `bid`), `stepEveryMin`, `stepTicks`, `repriceMinRestSec` (the last three for `bid` only), `lifetimeHours`, `stopBeforeKickoffSec`, `stopBeforeCloseMin` | ask, 10, 1, 60, 24, 120, 60 |
| `forecastPollSec` | forecast feed read interval, seconds | 600 on the Quotient API ($0.02 a read), 60 on the graph |
| `excludeForecasters` | forecasters off Q's record | quotient-ai-sports-member-rescore, quotient-ai-sports-live, quotient-tennis-v1-inmatch |
| `excludeRefreshReasons` | refresh reasons off Q's record | sports_member_rescore, sports_live |
| `dryRun` | log each would-be bet; emit nothing | false |

Every object is strict. The executor's legacy-allocation keys (`dailyBudgetUsd`,
`positionBudgetPct`, `allocationMode`, `entrySpreadPp`, `maxEntrySpreadPp`,
`minExitDepth2cUsd`, `marketCapPct`) are refused, because any of them switches the executor
into legacy allocation.

## Logs

One line per emitted entry (`entry YES <ticker>: q=… vs ask …, gap …pp, N shares @ …, until …,
forecast …`, with the same fields as structured data), one per cancel or Q update, and one
per tick that evaluated markets, with the skip reasons counted.

## Tests

`strategies/proper-bet/test/`: `strategy.test.ts` (full ticks against a fake feed, venue and
executor snapshot), `working-entries.test.ts` (Q update delivery, deadlines, cutoff and
newer-forecast stops), `schema.test.ts`, and `topic.test.ts` with its fixture
`fixtures/topic-parity.json` (real Kalshi graph rows plus edge cases, expected topics from
trade-signals' own `accuracyTopic`).
