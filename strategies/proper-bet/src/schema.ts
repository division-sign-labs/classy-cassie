// strategies/proper-bet/src/schema.ts
// Config for the proper-bet strategy (Kalshi): buy 2·k·(Q − price) shares on the side Q
// thinks is cheap when the gap at the entry price (the side's ask by default, see
// order.entryAt) is at least gapFloorPp, enter once, hold to settlement. Every object is strict: an unknown key is a config error, and the executor's
// legacy-allocation keys (dailyBudgetUsd, positionBudgetPct, allocationMode, entrySpreadPp,
// maxEntrySpreadPp, minExitDepth2cUsd, marketCapPct) are refused, because any of them at the
// top level of strategy.config switches the executor into legacy allocation. The executor
// reads `eventCapPct` raw from this block as its event cap; keep that name.

import { z } from "zod";
import { TOPIC_KEYS } from "./topic.js";

const Pct = z.number().positive().max(100);
const Price = z.number().min(0).max(1);
const Topic = z.enum(TOPIC_KEYS);

export const DEFAULT_SPORTS_SERIES = ["KXWTAMATCH", "KXNCAAMBGAME", "KXNFLGAME", "KXNBAGAME", "KXNHLGAME"] as const;
export const DEFAULT_COMMODITY_SERIES = [
  "KXCOPPERD", "KXCOPPERW", "KXCOPPERMON", "KXWTI", "KXWTIW",
  "KXNATGASD", "KXNATGASW", "KXNATGASMON", "KXGOLDD", "KXGOLDW",
] as const;
export const DEFAULT_TOPICS = ["sports", "geopolitics", "elections", "tech-business", "politics", "commodities"] as const;

const liquidityShape = {
  /** yesAsk − yesBid, in cents. */
  maxSpreadC: z.number().positive(),
  /** The side's limit price must sit inside [sidePriceMin, sidePriceMax]. */
  sidePriceMin: Price,
  sidePriceMax: Price,
  /** USD value of the side's ask levels within 2c of its best ask (the sellers who can hit us). */
  minOppositeDepth2cUsd: z.number().nonnegative(),
  /** Contracts traded in the last 24 h. */
  minVolume24h: z.number().nonnegative(),
  /** The bet may be at most this percent of the 24 h volume, in contracts. */
  maxParticipationPct: Pct,
};

export const LiquidityProfileSchema = z.object({
  maxSpreadC: liquidityShape.maxSpreadC.default(5),
  sidePriceMin: liquidityShape.sidePriceMin.default(0.05),
  sidePriceMax: liquidityShape.sidePriceMax.default(0.95),
  minOppositeDepth2cUsd: liquidityShape.minOppositeDepth2cUsd.default(25),
  minVolume24h: liquidityShape.minVolume24h.default(100),
  maxParticipationPct: liquidityShape.maxParticipationPct.default(5),
}).strict().refine((p) => p.sidePriceMin <= p.sidePriceMax, { message: "sidePriceMin must not exceed sidePriceMax", path: ["sidePriceMin"] });

export const CommodityLiquiditySchema = z.object({
  maxSpreadC: liquidityShape.maxSpreadC.default(3),
  sidePriceMin: liquidityShape.sidePriceMin.default(0.15),
  sidePriceMax: liquidityShape.sidePriceMax.default(0.85),
  minOppositeDepth2cUsd: liquidityShape.minOppositeDepth2cUsd.default(100),
  minVolume24h: liquidityShape.minVolume24h.default(1000),
  maxParticipationPct: liquidityShape.maxParticipationPct.default(2),
  /** At most this many markets (strike rungs) per Kalshi event, done or working. */
  maxRungsPerEvent: z.number().int().positive().default(2),
  /** A commodity market must close at least this many hours after now. */
  minHoursToClose: z.number().nonnegative().default(2),
}).strict().refine((p) => p.sidePriceMin <= p.sidePriceMax, { message: "sidePriceMin must not exceed sidePriceMax", path: ["sidePriceMin"] });

export const OrderSchema = z.object({
  /**
   * Entry price. "ask": buy at the side's best ask when Q − ask ≥ the floor, with one limit
   * order that takes what sellers offer there and rests any remainder at that price. "bid":
   * post-only at the side's best bid when Q − bid ≥ the floor, stepped up by the fields below.
   */
  entryAt: z.enum(["ask", "bid"]).default("ask"),
  /** "bid" only: step the resting bid up after this many minutes without a fill. */
  stepEveryMin: z.number().positive().default(10),
  stepTicks: z.number().int().positive().max(10).default(1),
  /** "bid" only: minimum rest before any reprice (step or follow the bid). */
  repriceMinRestSec: z.number().nonnegative().default(60),
  /** An entry order lives at most this long... */
  lifetimeHours: z.number().positive().default(24),
  /** ...and ends this long before a sports kickoff... */
  stopBeforeKickoffSec: z.number().nonnegative().default(120),
  /** ...or this long before any other market closes. */
  stopBeforeCloseMin: z.number().nonnegative().default(60),
}).strict();

export const ProperBetConfigSchema = z.object({
  /** Minimum gap between Q and the entry price (order.entryAt), in probability points. */
  gapFloorPp: z.number().positive().max(50).default(5),
  /** k = scalePerEquity × equity (0.12 → k = 60 at $500); target shares = k × 2 × gap. */
  scalePerEquity: z.number().positive().default(0.12),
  /** Only markets that start within this many days (sports kickoff, else close). */
  maxDaysToStart: z.number().positive().default(5),
  /** /accuracy topic keys to trade. */
  topics: z.array(Topic).min(1).default([...DEFAULT_TOPICS]),
  /** Sports markets must belong to one of these Kalshi series. */
  sportsSeries: z.array(z.string().min(1)).default([...DEFAULT_SPORTS_SERIES]),
  /** Commodity markets must belong to one of these Kalshi series. */
  commoditySeries: z.array(z.string().min(1)).default([...DEFAULT_COMMODITY_SERIES]),
  liquidity: z.object({
    default: LiquidityProfileSchema.prefault({}),
    commodities: CommodityLiquiditySchema.prefault({}),
  }).strict().prefault({}),
  /** Cap on a topic's exposure (held at cost + working orders), percent of equity. */
  topicCapPct: z.partialRecord(Topic, Pct).default({ commodities: 40 }),
  /** Cap on one bet, shares × price, percent of equity. */
  maxBetPct: Pct.default(3),
  /** Cap on one Kalshi event's exposure, percent of equity. The executor reads this key too. */
  eventCapPct: Pct.default(6),
  order: OrderSchema.prefault({}),
  /**
   * How often the runtime's forecast feed reads. Unset: 600 s on the Quotient API (one paid
   * /latest call per read), 60 s on the graph. Read by the runtime, not the strategy.
   */
  forecastPollSec: z.number().positive().optional(),
  /** Forecasts off Q's record: member rescores and the in-game lanes. */
  excludeForecasters: z.array(z.string()).default(["quotient-ai-sports-member-rescore", "quotient-ai-sports-live", "quotient-tennis-v1-inmatch"]),
  excludeRefreshReasons: z.array(z.string()).default(["sports_member_rescore", "sports_live"]),
  /** Log each would-be bet and emit no orders. */
  dryRun: z.boolean().default(false),
}).strict();

export type ProperBetConfig = z.output<typeof ProperBetConfigSchema>;
export type LiquidityProfile = z.output<typeof LiquidityProfileSchema>;
export type CommodityLiquidity = z.output<typeof CommodityLiquiditySchema>;

/** The config block with every default written out, for setup and docs. */
export const PROPER_BET_DEFAULTS: ProperBetConfig = ProperBetConfigSchema.parse({});

export const MEMORY_KEYS = {
  cursor: "pb:cursor",
  seen: "pb:seen",
  candidates: "pb:candidates",
  done: "pb:done",
  lastEvaluatedAt: "pb:last-evaluated-at",
  pendingEntries: "pb:pending-entries",
  qSent: "pb:q-sent",
  stops: "pb:stops",
} as const;
