// strategies/underdog-ladder/src/schema.ts
// Config for the underdog-ladder strategy. The exit-rule family is wide enough to express
// every rule the research/underdog-take-profit-2026-10-13 study compares (hold, fixed or
// tranche take-profit, arm/floor with optional trail, price stop, Q-flip stop), and every
// section can be overridden per league. Percentages are "percent of entry price" unless
// the name says pp (percentage points of probability).
//
// The adaptive executor reads a handful of keys RAW from the top level of strategy.config
// (prediction-execution.ts strategyNumber); they live here under the same names and
// assertUnderdogLadderExecutorKeys refuses to start a bot whose JSON omits them, because
// the executor's own fallbacks (entrySpreadPp 10, maxEntrySpreadPp 30, minExitDepth2cUsd
// 2500) would silently block sports entries.

import { z } from "zod";

const Pct = z.number().positive();
const EPS = 1e-9;

export const TrancheSchema = z.object({
  /** Fires when the held side's price reaches entry × (1 + gainPct/100). */
  gainPct: Pct,
  /** Share of the ORIGINAL position (size at ladder start) sold by this tranche. */
  fraction: z.number().gt(0).lte(1),
});

export const TakeProfitSchema = z
  .object({
    tranches: z.array(TrancheSchema).min(1),
    /** true = marketable sell now (FAK) bounded by minPricePct; false = the executor's passive-then-cross exit. */
    urgent: z.boolean().default(true),
    /** Lowest acceptable fill for a tranche, as % below its trigger price. Null = no floor. */
    minPricePct: Pct.nullable().default(3),
  })
  .superRefine((tp, ctx) => {
    let total = 0;
    for (let i = 0; i < tp.tranches.length; i++) {
      const t = tp.tranches[i]!;
      total += t.fraction;
      if (i > 0 && t.gainPct <= tp.tranches[i - 1]!.gainPct) ctx.addIssue({ code: "custom", message: "tranches must ascend by gainPct", path: ["tranches", i, "gainPct"] });
    }
    if (total > 1 + EPS) ctx.addIssue({ code: "custom", message: "tranche fractions must sum to at most 1", path: ["tranches"] });
  });

export const ArmFloorSchema = z
  .object({
    /** Gain (% of entry) at which the floor arms. */
    armPct: Pct.default(12),
    /** Once armed, exit the remainder if price falls to entry × (1 + floorPct/100). */
    floorPct: Pct.default(10),
    /** Trailing floor: once armed, floor also rises to highWater × (1 − trailPct/100). Null = fixed floor. */
    trailPct: Pct.nullable().default(null),
    /** Consecutive ticks a floor/stop breach must persist before firing (1 = first print). */
    confirmTicks: z.number().int().positive().default(1),
  })
  .refine((a) => a.floorPct <= a.armPct + EPS, { message: "floorPct must not exceed armPct", path: ["floorPct"] });

export const QFlipStopSchema = z.object({
  /** Distinct committed forecasts with held-side Q below 0.5 needed before selling. */
  confirmations: z.number().int().positive().default(1),
  /** Also require Q below the held side's mid (the production flip-flat rule). */
  requireBelowMarket: z.boolean().default(false),
  /** Only act on a flip once the game has started. */
  afterKickoffOnly: z.boolean().default(false),
  /** Count forecasts committed after kickoff (Quotient's live lane). false = pregame forecasts only. */
  includeLive: z.boolean().default(true),
});

export const StopSchema = z.object({
  /** Hard stop below entry (% of entry) while the floor is not armed. Null = ride to resolution. */
  pricePct: Pct.nullable().default(null),
  qFlip: QFlipStopSchema.nullable().default(null),
});

export const ExitRulesSchema = z.object({
  takeProfit: TakeProfitSchema.nullable().default(null),
  armFloor: ArmFloorSchema.nullable().prefault({}),
  stop: StopSchema.prefault({}),
  /** Price used for ladder tests. "bid" = what a sell actually gets; "mid" fires later on the way down. */
  priceBasis: z.enum(["bid", "mid"]).default("bid"),
  /** Floor for urgent floor/stop/Q-flip sells, as % below the trigger level. Null = sweep to the last bid. */
  urgentMinPricePct: Pct.nullable().default(null),
});

export const EntrySchema = z.object({
  /** Q's side must be priced strictly below this to count as the underdog. */
  underdogMaxPrice: z.number().gt(0).lt(1).default(0.5),
  /** Skip lottery tickets: Q's side must be priced at or above this. */
  underdogMinPrice: z.number().gte(0).lt(1).default(0.08),
  /** "immediate": buy once Q − ask ≥ minEdgePp. "dip": wait until the ask falls to Q − dipEdgePp. */
  mode: z.enum(["immediate", "dip"]).default("dip"),
  minEdgePp: z.number().default(8),
  dipEdgePp: z.number().default(10),
  /** Consecutive ticks the dip condition must hold before buying. */
  dipConfirmTicks: z.number().int().positive().default(1),
  /** Only games that start (and therefore resolve) within this many days. */
  resolveWithinDays: Pct.default(14),
  /** Pre-game entries stop this many minutes before kickoff. */
  minMinutesBeforeStart: z.number().nonnegative().default(2),
  /** Also buy after kickoff when the dip condition appears mid-game (Q from the live lane). */
  allowInPlay: z.boolean().default(false),
  /** Both moneyline tokens of a game share a gameKey; hold at most one. */
  onePositionPerGame: z.boolean().default(true),
  /**
   * Taker fee rate applied to P·(1−P) when computing the edge and the dip target. Null = the
   * venue's own rate (Kalshi 0.07; Polymarket the Gamma feeSchedule rate when fees are on, else 0).
   */
  takerFeeRate: z.number().min(0).max(0.5).nullable().default(null),
});

export const UniverseSchema = z.object({
  marketTypes: z.array(z.enum(["moneyline", "spreads", "totals"])).default(["moneyline"]),
  /** League codes (gameKey prefix / Gamma series ticker): nfl, cfb, nba, wnba, mlb, nhl, atp, wta, ufc. Empty = all. */
  leagues: z.array(z.string()).default([]),
  minVolume24h: z.number().nonnegative().default(0),
  /** Discovery horizon in hours (14 days). */
  maxHoursToStart: Pct.default(336),
  /** Highest-volume games considered per scan. */
  maxMarketsPerScan: z.number().int().positive().default(60),
  /** Read the venue catalog (Gamma on Polymarket, the game series on Kalshi) for the universe and outcome names. Off = published signals only. */
  enrichFromGamma: z.boolean().default(true),
  /** Kalshi game series to scan (team markets). Tournament-winner series are not games. */
  kalshiSeries: z.array(z.string()).default(["KXNFLGAME", "KXNCAAFGAME", "KXNBAGAME", "KXWNBAGAME", "KXMLBGAME", "KXNHLGAME", "KXATPMATCH", "KXWTAMATCH", "KXUFCFIGHT"]),
});

export const QuotientSchema = z.object({
  /** Re-read Q for a pre-game market this often. */
  pregameRefreshMin: Pct.default(30),
  /** Re-read Q for a started game this often. */
  liveRefreshMin: Pct.default(3),
  /** A Q view not refreshed for this long leaves the watch list. */
  qMaxAgeMin: Pct.default(240),
  /** Billed lookup batches (10 markets each) per scan. */
  maxLookupsPerScan: z.number().int().nonnegative().default(10),
});

export const ZigZagSchema = z.object({
  /** Relax the entry edge when the underdog lost its last meeting with the same opponent recently. Unvalidated by data: off. */
  enabled: z.boolean().default(false),
  maxDaysSinceLastMeeting: z.number().positive().default(4),
  edgeDiscountPp: z.number().nonnegative().default(3),
});

export const SizingSchema = z.object({
  quarterKellyCap: z.boolean().default(true),
  kellyBankrollUsd: z.number().positive().nullable().default(null),
  /** Entry-only floor after sizing and engine caps. */
  minEntryNotional: z.number().nonnegative().default(2),
  maxPositions: z.number().int().positive().default(4),
});

const Overrides = z.record(z.string(), z.unknown()).optional();
export const LeagueOverrideSchema = z.object({ entry: Overrides, exit: Overrides });

export const UnderdogLadderConfigSchema = z.object({
  // --- read raw by the adaptive executor; keep the names and keep them top-level ---
  allocationMode: z.literal("daily-budget").default("daily-budget"),
  /** Cumulative entry notional allowed per UTC day. */
  dailyBudgetUsd: Pct.default(100),
  /** Desired notional per entry as % of the daily budget. */
  positionBudgetPct: Pct.max(100).default(25),
  signalPollIntervalMin: Pct.default(5),
  exitRetrySec: z.number().nonnegative().default(60),
  entrySpreadPp: z.number().default(0),
  maxEntrySpreadPp: z.number().nullable().default(null),
  minExitDepth2cUsd: z.number().nonnegative().default(0),
  // --- strategy-only ---
  /** Discovery + Quotient reads run at most this often; entries and exits run every tick. */
  scanIntervalMin: Pct.default(5),
  universe: UniverseSchema.prefault({}),
  entry: EntrySchema.prefault({}),
  exit: ExitRulesSchema.prefault({}),
  /** Per-league overrides, section-level replace, keyed by league code; "default" applies to every league first. */
  leagues: z.record(z.string(), LeagueOverrideSchema).default({}),
  quotient: QuotientSchema.prefault({}),
  zigzag: ZigZagSchema.prefault({}),
  sizing: SizingSchema.prefault({}),
});

export type UnderdogLadderConfig = z.output<typeof UnderdogLadderConfigSchema>;
export type ExitRules = z.output<typeof ExitRulesSchema>;
export type EntryRules = z.output<typeof EntrySchema>;
export type TakeProfitRules = z.output<typeof TakeProfitSchema>;
export type ArmFloorRules = z.output<typeof ArmFloorSchema>;
export type QFlipStopRules = z.output<typeof QFlipStopSchema>;
export interface LeagueRules { entry: EntryRules; exit: ExitRules; league: string }

/** Merge top-level rules → leagues.default → leagues[league], section by section, and re-validate. */
export function rulesForLeague(cfg: UnderdogLadderConfig, league: string | undefined): LeagueRules {
  const key = (league ?? "").toLowerCase();
  const lookup = (name: string) => Object.entries(cfg.leagues).find(([k]) => k.toLowerCase() === name)?.[1];
  const layers = [lookup("default"), key ? lookup(key) : undefined].filter((l): l is z.output<typeof LeagueOverrideSchema> => l !== undefined);
  let entry: Record<string, unknown> = { ...cfg.entry };
  let exit: Record<string, unknown> = { ...cfg.exit };
  for (const layer of layers) {
    if (layer.entry) entry = { ...entry, ...layer.entry };
    if (layer.exit) exit = { ...exit, ...layer.exit };
  }
  return { league: key || "default", entry: EntrySchema.parse(entry), exit: ExitRulesSchema.parse(exit) };
}

export const EXECUTOR_KEYS = [
  "allocationMode", "dailyBudgetUsd", "positionBudgetPct", "signalPollIntervalMin",
  "exitRetrySec", "entrySpreadPp", "maxEntrySpreadPp", "minExitDepth2cUsd",
] as const;

/** The executor reads these raw; a missing key silently selects a fallback that blocks sports entries. */
export function assertUnderdogLadderExecutorKeys(raw: unknown): void {
  const obj = (raw ?? {}) as Record<string, unknown>;
  const missing = EXECUTOR_KEYS.filter((k) => !(k in obj));
  if (missing.length === 0) return;
  const preset = UnderdogLadderConfigSchema.parse({});
  const paste = Object.fromEntries(EXECUTOR_KEYS.map((k) => [k, preset[k]]));
  throw new Error(
    `underdog-ladder strategy.config is missing executor keys ${missing.join(", ")}; ` +
      `add them explicitly to the bot JSON (the adaptive executor reads them raw and falls back to signals-strategy values otherwise): ${JSON.stringify(paste)}`,
  );
}

/** What the README tells operators to paste; research/underdog-take-profit-2026-10-13/recommended-config.json overrides it. */
export const UNDERDOG_LADDER_PRESET: UnderdogLadderConfig = UnderdogLadderConfigSchema.parse({});

export const HOLD_EXIT_RULES: z.input<typeof ExitRulesSchema> = { takeProfit: null, armFloor: null, stop: { pricePct: null, qFlip: null } };

export const MEMORY_KEYS = {
  dailyBudget: "ul:daily-entry-budget",
  lastScanAt: "ul:last-scan-at",
  ladders: "ul:ladders",
  pendingEntries: "ul:pending-entries",
  watch: "ul:watch",
  qview: "ul:qview",
} as const;
