// packages/core/src/engine/prediction-execution.ts
// Durable directional prediction execution; strategy output never signs or places orders.
import type { BotConfig } from "../config.js";
import type { Action, Alerter, Balance, Fill, Logger, Order, OrderBook, OrderIntent, Position, PredictionCancellationResult, PredictionExecutionMarket, Signal, StateStore, StrategyActionResult, VenueAccount, VenueAdapter } from "../types.js";
import { getJson, setJson } from "../state.js";
import { closingPnl } from "../alerts/format.js";
import { isTransientVenueError, retryAfterMs } from "../venues/transient.js";
import { checkCapacity } from "../risk/capacity.js";
import { SPORTS_POSITION_CAP_PCT } from "../risk/sports.js";
import { derivePredictionExecutionMetrics, type PredictionExecutionMetrics } from "./prediction-execution-metrics.js";
import { positionMarketValue } from "../portfolio.js";
import { RefusalLog } from "./refusal-log.js";
import { SPORTS_HOLD_REASON, type SportsHoldGuard } from "./sports-hold.js";
import { ExcludedSignalCategoriesSchema, excludedSignalCategory } from "../signals/categories.js";
import { PROPER_BET_STRATEGY_ID, entryCap, makerFeePerContract, parseMakerEntry, properBetShares, type MakerEntry } from "./maker-entry.js";

export const PREDICTION_EXECUTION_KEY = "prediction:execution:v1";

/** Changing strategy or mode cannot discard an executor's unresolved obligations. */
export async function assertPredictionExecutionSettled(state: StateStore): Promise<void> {
  const saved = await getJson<Checkpoint>(state, PREDICTION_EXECUTION_KEY);
  if (!saved) return;
  if (saved.version !== 1 || !saved.children || !saved.parents
    || Object.values(saved.children).some(child => !["terminal", "rejected"].includes(child.status))
    || Object.values(saved.parents).some(parent => !["completed", "canceled"].includes(parent.status))
    || Object.keys(saved.queuedExits ?? {}).length > 0
    || Object.values(saved.settlements ?? {}).some(fill => !["CONFIRMED", "FAILED"].includes(fill.status))) {
    throw new Error("unresolved adaptive prediction execution; restart in adaptive mode and reconcile orders and fills before changing execution mode or strategy");
  }
}
const EPS = 1e-8;
const BOOK_AGE_MS = 10_000;
const MINIMUM_REST_MS = 10_000;
const FILL_OVERLAP_MS = 300_000;
/** Reconciliation passes needed after the late-fill window before a canceled maker order counts as final. */
const MAKER_SETTLE_SLACK_MS = 60_000;
/** A venue that cannot be read for this long stops resting orders gracefully; shorter outages only defer. */
const SUPERVISION_STALE_MS = 60_000;
const SNAPSHOT_TIMEOUT_MS = 8_000;
/** Cold starts resolve market metadata for every token in the settlement history before the caches warm. */
const COLD_START_TIMEOUT_MS = 30_000;
const SNAPSHOT_REUSE_MS = 3_000;
/** Idle accounts do not need the five-second cadence used to supervise live execution. */
const IDLE_RECONCILE_MS = 30_000;
const DEFAULT_DEFER_MS = 5_000;
const DEFER_LOG_INTERVAL_MS = 30_000;
/** An ambiguous POST is resolved from venue evidence; after this long with no trace it is treated as never landed. */
const AMBIGUOUS_RESOLVE_MS = 30_000;
const KALSHI_CROSSING_WINDOW_MS = 30_000;
/** Taker fee allowance on free cash for a crossing entry: protocol rate × p(1−p) plus the builder fee. */
const ENTRY_TAKER_FEE_ALLOWANCE = 0.02;
/**
 * Maker entries (proper-bet): the longest gap between book reads for a resting parent. It
 * stays well inside the sixty-second stale-book cancel even with a five-second pass cadence.
 */
const MAKER_SUPERVISE_MAX_MS = 25_000;
/** A maker entry needs at least this long before its deadline to be admitted; inside it, every pass supervises. */
const MAKER_DEADLINE_GUARD_MS = 60_000;
/** Consecutive refused maker submissions before the parent stops instead of retrying. */
const MAKER_MAX_REJECTIONS = 5;
/**
 * Cancel-reason prefix for a maker entry the venue forbids (HTTP 403), such as a Kalshi
 * subaccount without permission for a market (PERMISSION_DENIED_FOR_SUBTRADER). A retry cannot
 * succeed, so the parent ends on the first refusal and the strategy does not admit it again.
 */
export const VENUE_FORBIDDEN_REASON = "venue forbids this order";
/** proper-bet's eventCapPct when its config omits the key: the strategy schema's default (strategies/proper-bet/src/schema.ts). */
const PROPER_BET_EVENT_CAP_PCT = 6;
/** Terminal maker parents leave the checkpoint after this long (outside the fill-reconcile window). */
const MAKER_PRUNE_AFTER_MS = 3 * 86_400_000;
/**
 * One CLOB size unit. Fill receipts carry five decimals and the position index four,
 * so any smaller residue between them is rounding, never missing inventory.
 */
export const INVENTORY_DUST_SHARES = 0.01;
type DirectionalAction = Extract<Action, { kind: "enter" | "exit" }>;
type ParentStatus = "active" | "canceling" | "completed" | "canceled";
type ChildStatus = "reserved" | "signed" | "unknown" | "open" | "canceling" | "terminal" | "rejected";

export interface PredictionExecutionParentSummary {
  id: string;
  marketRef: string;
  tokenId: string;
  conditionId: string;
  outcome: "YES" | "NO";
  side: "BUY" | "SELL";
  status: ParentStatus;
  admittedAt: number;
  deadlineAt: number;
  filledSize: number;
  filledNotionalUsd: number;
  feeUsd: number;
  reservedNotionalUsd: number;
  reservedSize: number;
  remainingSize: number;
  priorMarketSize: number;
  childOrderIds: string[];
  firstFillAt?: number;
  lastFillAt?: number;
  terminalAt?: number;
  signalId?: string;
  signalTs?: string;
  qHeld?: number;
  provenance?: Record<string, unknown>;
  reason: string;
  urgent: boolean;
  arrivalBid?: number;
  arrivalAsk?: number;
  /** End of the marketable-limit window that follows the maker deadline (Polymarket entries). */
  crossingDeadlineAt?: number;
  cancelReason?: string;
  metrics?: PredictionExecutionMetrics;
  /** Maker entries (proper-bet): the price the ladder rests at now. */
  makerPrice?: number;
  /** Maker entries: the highest price allowed now, min(ask − tick, qSide − floor). */
  makerCap?: number;
}

export interface PredictionSupervisionDeferral {
  deferredSince: number;
  until: number;
  stage: string;
  reason: string;
}

export interface PredictionExecutionSnapshot {
  parents: PredictionExecutionParentSummary[];
  blocked: boolean;
  queuedExitCount?: number;
  unsettledFillCount?: number;
  /** Present only while the operator pause is latched. */
  haltReason?: string;
  /** Markets whose latest submission is being resolved from venue evidence. */
  reconcilingMarkets?: string[];
  /** Markets holding a resting order this executor did not place; entries there wait. */
  unownedMarkets?: string[];
  refreshedAt?: number;
  entryCooldowns: Record<string, { admittedAt: number; refreshedAt: number }>;
  dailySpentUsd: Record<string, number>;
  /** Present while venue reads are being retried instead of canceling orders. */
  supervision?: PredictionSupervisionDeferral;
}

interface Parent extends Omit<PredictionExecutionParentSummary, "reservedNotionalUsd" | "reservedSize" | "remainingSize" | "childOrderIds"> {
  targetSize: number;
  maximumPrice: number;
  minimumPrice?: number;
  budgetUsd: number;
  minimumEdge: number;
  /** The publisher owns sports entry-edge eligibility; retain this through restarts. */
  sportsSignal?: boolean;
  /** The strategy owns Q for this sports entry (provenance.qSource === "strategy"); no published signal is required. */
  strategyQ?: boolean;
  /** When the strategy last confirmed its Q view (ms); a stale view stops the entry. */
  qTs?: number;
  minimumNotional: number;
  children: string[];
  lastExitDecision?: "hold" | "normal" | "urgent";
  lastExitEvaluationAt?: number;
  fakSubmitted?: boolean;
  /** Set when the single marketable-limit crossing child is reserved; never cross twice. */
  crossingAt?: number;
  /** When the crossing window started: the first pass after the maker order was final. */
  crossingOpenedAt?: number;
  minOrderSize?: number;
  inventoryObserved?: boolean;
  lastValidatedBookAt?: number;
  /** SELL only: the held position's size-weighted average entry price at admission, the P&L basis for its fills. */
  entryAvgPrice?: number;
  /**
   * Maker entry terms (proper-bet), persisted so a restart works the ladder by the same rules.
   * Such a parent never crosses: every child is a post-only GTC bid that expires at deadlineAt.
   */
  makerEntry?: MakerEntry;
  /** Price grid of the market at admission; Q updates snap the cap to it. */
  makerTick?: number;
  /** External best ask at the last book read; a Q update recomputes the cap against it. */
  makerAsk?: number;
  /** Last ladder step or re-peg (ms). */
  makerLastStepAt?: number;
  /** Last cancel for a reprice (ms). */
  makerLastRepriceAt?: number;
  /** Last supervised pass, and the parent's order state then; a changed state supervises at once. */
  makerSupervisedAt?: number;
  makerOrderState?: string;
  /** Consecutive submissions the venue refused (post-only would cross, or any definitive refusal). */
  makerRejections?: number;
}

interface Child {
  id: string;
  parentId: string;
  intent: OrderIntent;
  status: ChildStatus;
  createdAt: number;
  venueId?: string;
  preparedHash?: string;
  /** The submission stopped before its POST could reach the venue (stale book, safety stop, mismatched terms). */
  notPosted?: boolean;
  observedMatched: number;
  confirmedSize: number;
  failedSize: number;
  terminalObservedAt?: number;
  terminalFirstObservedAt?: number;
  terminalObservations?: number;
  cancelRequestedAt?: number;
  cancelAcceptedAt?: number;
  cancelFailures?: number;
  notOpenAt?: number;
  nextCancelAt?: number;
  reconciliationError?: string;
  reconciliationErrorSince?: number;
  reconciliationTransient?: boolean;
  /** A settlement record that contradicts this order; stops its parent, never the account. */
  settlementError?: string;
  error?: string;
  /** HTTP status of a failed submission, when the venue gave one. */
  errorStatus?: number;
  /** Set when a signed POST failed ambiguously; cleared by adoption or rejection. */
  unknownSince?: number;
  unknownPasses?: number;
}

/** One venue view per supervision pass; SELL sizing never reads inventory from here. */
interface PortfolioSnapshot {
  balances: Balance[];
  cash: number;
  positions: Position[];
  tokenBalances: Map<string, number>;
  observedAt: number;
}

interface Settlement {
  childId: string;
  quantity: number;
  price: number;
  fee: number;
  ts: number;
  status: NonNullable<Fill["settlementStatus"]>;
  alertedAt?: number;
}

interface Checkpoint {
  version: 1;
  sequence: number;
  parents: Record<string, Parent>;
  children: Record<string, Child>;
  settlements: Record<string, Settlement>;
  entryCooldowns: PredictionExecutionSnapshot["entryCooldowns"];
  dailySpentUsd: Record<string, number>;
  refreshedAt?: number;
  initializedAt: number;
  lastSettlementScanAt?: number;
  queuedExits: Record<string, { action: Extract<Action, { kind: "exit" }>; evaluatedAt: number }>;
}

export interface PredictionExecutorDeps {
  sportsHold?: SportsHoldGuard;
  botId: string;
  adapter: VenueAdapter;
  account: VenueAccount;
  state: StateStore;
  config: BotConfig;
  log: Logger;
  alerter?: Alerter;
  now?: () => number;
}

export interface PredictionSupervisionOptions {
  /** Scheduled passes can defer idle account reads; explicit supervision still forces a read. */
  routine?: boolean;
  paused?: boolean;
  signals?: Signal[];
  refreshedAt?: number;
  exitDecisions?: Record<string, "hold" | "normal" | "urgent">;
  exitsEvaluatedAt?: number;
}

function working(child: Child): boolean { return child.status !== "terminal" && child.status !== "rejected"; }
function active(parent: Parent): boolean { return ["active", "canceling"].includes(parent.status); }
function finitePositive(value: number): boolean { return Number.isFinite(value) && value > 0; }
function floorTick(value: number, tick: number): number { return Number((Math.floor((value + EPS) / tick) * tick).toFixed(8)); }
function ceilTick(value: number, tick: number): number { return Number((Math.ceil((value - EPS) / tick) * tick).toFixed(8)); }
function probability(value: unknown): value is number { return typeof value === "number" && Number.isFinite(value) && value > 0 && value < 1; }
function floorLot(value: number, lot: number): number { return Number((Math.floor(Math.max(0, value) / lot + 1e-9) * lot).toFixed(6)); }
function timestamp(value: unknown): number { return typeof value === "string" ? Date.parse(value) : typeof value === "number" ? value : NaN; }
function maker(p: Parent): p is Parent & { makerEntry: MakerEntry } { return p.side === "BUY" && p.makerEntry !== undefined; }
function takeEntry(p: Parent): boolean { return maker(p) && p.makerEntry.take; }
type EnterAction = Extract<Action, { kind: "enter" }>;

export class PredictionExecutor {
  private checkpoint?: Checkpoint;
  private loading?: Promise<Checkpoint>;
  private queue: Promise<unknown> = Promise.resolve();
  private readonly now: () => number;
  private heartbeatPending?: Promise<boolean>;
  private safetyGeneration = 0;
  private paused = false;
  private operatorPaused = false;
  private stopping = false;
  private signals?: Signal[];
  private lastReconciledAt?: number;
  private readonly startedAt: number;
  private portfolio?: PortfolioSnapshot;
  private deferral?: { since: number; until: number; stage: string; reason: string; loggedAt: number };
  private readonly refusals: RefusalLog;
  private readonly excludedCategories: string[];
  /** Resting orders this executor did not place, and the markets they sit in. In memory: a restart re-observes them. */
  private unownedOrderIds = new Set<string>();
  private unownedMarkets = new Set<string>();
  private heartbeatFailureLoggedAt = 0;
  /** Set while the venue's dead-man renewal fails; new orders would be cancelled by it within seconds. In memory. */
  private heartbeatFailing = false;

  constructor(private readonly d: PredictionExecutorDeps) {
    this.now = d.now ?? Date.now; this.startedAt = this.now();
    this.refusals = new RefusalLog(d.log, this.now);
    this.excludedCategories = ["signals", "flip-flat"].includes(d.config.strategy.id)
      ? ExcludedSignalCategoriesSchema.parse(d.config.strategy.config.excludedCategories) : [];
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const pending = this.queue.then(fn, fn);
    this.queue = pending.catch(() => {});
    return pending;
  }

  /** Late read results cannot mutate state; late cancellation still requires reconciliation. */
  private async rpc<T>(label: string, operation: () => Promise<T>, onTimeout?: () => void, timeoutMs = 4000): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([operation(), new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          onTimeout?.();
          reject(Object.assign(new Error(`${label} exceeded ${timeoutMs === 4000 ? "four" : timeoutMs / 1000} seconds`), { name: "TimeoutError" }));
        }, timeoutMs);
        timer.unref?.();
      })]);
    } finally { if (timer) clearTimeout(timer); }
  }

  private async load(): Promise<Checkpoint> {
    if (this.checkpoint) return this.checkpoint;
    this.loading ??= (async () => {
      const saved = await getJson<Checkpoint>(this.d.state, PREDICTION_EXECUTION_KEY);
      if (saved && saved.version !== 1) throw new Error("unsupported prediction execution checkpoint");
      if (saved) {
        // Earlier runtimes latched an account-wide halt in the checkpoint; every market now resolves on its own.
        const legacy = saved as Checkpoint & { haltReason?: string };
        if (legacy.haltReason) { this.d.log.warn("legacy prediction halt ignored; execution resolves per market", { reason: legacy.haltReason }); delete legacy.haltReason; }
        for (const parent of Object.values(saved.parents)) if ((parent.status as string) === "blocked") parent.status = "active";
      }
      this.checkpoint = saved ?? { version: 1, sequence: 0, parents: {}, children: {}, settlements: {}, entryCooldowns: {}, dailySpentUsd: {}, initializedAt: this.now(), queuedExits: {} };
      this.checkpoint.queuedExits ??= {};
      return this.checkpoint;
    })();
    return this.loading;
  }

  private save(): Promise<void> { return setJson(this.d.state, PREDICTION_EXECUTION_KEY, this.checkpoint!); }
  private strategyNumber(key: string, fallback: number): number {
    const value = (this.d.config.strategy.config as Record<string, unknown> | undefined)?.[key];
    return typeof value === "number" && Number.isFinite(value) ? value : fallback;
  }
  private get legacySignalAllocation(): boolean {
    const cfg = this.d.config.strategy.config;
    const mode = cfg.allocationMode ?? ("dailyBudgetUsd" in cfg || "positionBudgetPct" in cfg ? "daily-budget" : "portfolio-kelly");
    return mode === "daily-budget" || mode === "fixed-notional";
  }
  private latestSignal(marketRef: string): Signal | undefined {
    const candidates = (this.signals ?? []).filter(signal => signal.venue === this.d.config.venue && signal.marketRef === marketRef)
      .sort((a, b) => Date.parse(b.ts) - Date.parse(a.ts));
    const latest = candidates[0];
    if (!latest || !Number.isFinite(Date.parse(latest.ts))) return undefined;
    if (candidates.some(signal => signal.ts === latest.ts && signal.side !== latest.side)) return undefined;
    return latest;
  }
  private excludedEntryReason(marketRef: string, provenance?: Record<string, unknown>, sportsSignal = false): string | undefined {
    const signal = this.latestSignal(marketRef);
    const saved = {
      sleeve: typeof provenance?.signalSleeve === "string" ? provenance.signalSleeve : undefined,
      sleeveGroup: typeof provenance?.signalSleeveGroup === "string" ? provenance.signalSleeveGroup : undefined,
      ...(sportsSignal || provenance?.sports ? { sports: {} } : {}),
    };
    const category = (signal && excludedSignalCategory(signal, this.excludedCategories))
      || excludedSignalCategory(saved, this.excludedCategories);
    return category ? `signal category disabled: ${category}` : undefined;
  }
  private get entryDuration(): number { return (this.d.config.execution?.entryDeadlineSec ?? (this.commodities ? this.strategyNumber("entryDeadlineSec", 20) : 0)) * 1000; }
  private get exitDuration(): number { return (this.d.config.execution?.exitPassiveSec ?? (this.commodities ? this.strategyNumber("exitPassiveSec", 20) : 60)) * 1000; }
  /** Polymarket entries only: how long a marketable limit may work after the maker deadline. */
  private get entryCrossingDuration(): number { return this.commodities ? 0 : (this.d.config.execution?.entryCrossingSec ?? 60) * 1000; }
  private entryPhase(p: Parent): "maker" | "taker" | "expired" {
    const now = this.now();
    if (now < p.deadlineAt) return "maker";
    const closesAt = this.crossingClosesAt(p);
    return closesAt !== undefined && now < closesAt ? "taker" : "expired";
  }
  /**
   * Polymarket keeps no record of a canceled order, so the canceled maker child is final only
   * after the late-fill window, which outlasts the crossing window. Until the window opens the
   * entry waits for that; once open, the window runs its full length from that moment.
   */
  private crossingClosesAt(p: Parent): number | undefined {
    if (p.crossingDeadlineAt === undefined) return undefined;
    return p.crossingOpenedAt === undefined && p.crossingAt === undefined
      ? p.crossingDeadlineAt + FILL_OVERLAP_MS + MAKER_SETTLE_SLACK_MS : p.crossingDeadlineAt;
  }

  private deferring(): boolean { return this.deferral !== undefined && this.now() < this.deferral.until; }
  /** A transient venue failure keeps orders and retries; the log line repeats at most every thirty seconds. */
  private defer(stage: string, error: unknown, minMs = 0): void {
    const now = this.now();
    const until = now + Math.max(minMs, retryAfterMs(error) ?? DEFAULT_DEFER_MS);
    const current = this.deferral;
    const announce = !current || current.stage !== stage || now - current.loggedAt >= DEFER_LOG_INTERVAL_MS;
    if (announce) {
      this.d.log.warn("prediction supervision deferred", { stage, retryAfterMs: until - now, error: String(error), ...(current ? { deferredMs: now - current.since } : {}) });
    }
    this.deferral = { since: current?.since ?? now, until: Math.max(until, current?.until ?? 0), stage, reason: String(error), loggedAt: announce ? now : current!.loggedAt };
  }
  private clearDeferral(): void {
    if (!this.deferral) return;
    this.d.log.info("prediction supervision resumed", { deferredMs: this.now() - this.deferral.since });
    this.deferral = undefined;
  }

  /** One account view per pass. Reused within a few seconds; dropped on every fill or acknowledgement. */
  private async portfolioSnapshot(maxAgeMs: number): Promise<PortfolioSnapshot> {
    const cached = this.portfolio;
    if (cached && this.now() - cached.observedAt <= maxAgeMs) return cached;
    const c = this.checkpoint!;
    const observedAt = this.now();
    const [balances, positions] = await this.rpc("portfolio", () => Promise.all([this.d.adapter.balances(this.d.account), this.d.adapter.positions(this.d.account)]), undefined, SNAPSHOT_TIMEOUT_MS);
    const cash = balances.filter(b => ["pUSD", "USDC", "USD"].includes(b.asset)).reduce((sum, b) => sum + b.total, 0);
    if (!Number.isFinite(cash) || cash < 0) throw new Error("invalid collateral snapshot");
    // Authenticated token balances supply inventory the public position index has not caught up
    // with. Only tokens with an active parent, a recent settlement, or an unobserved fill can lag.
    const tokens = new Set(Object.values(c.parents)
      .filter(p => active(p) || (p.filledSize > 0 && !p.inventoryObserved) || this.now() - (p.terminalAt ?? p.admittedAt) < FILL_OVERLAP_MS)
      .map(p => p.tokenId));
    const tokenBalances = new Map(await Promise.all([...tokens].map(async tokenId =>
      [tokenId, await this.rpc("token balance", () => this.d.adapter.tokenBalance!(this.d.account, tokenId), undefined, SNAPSHOT_TIMEOUT_MS)] as const)));
    for (const quantity of tokenBalances.values()) if (!Number.isFinite(quantity) || quantity < 0) throw new Error("invalid authenticated inventory snapshot");
    const snapshot: PortfolioSnapshot = { balances, cash, positions, tokenBalances, observedAt };
    this.portfolio = snapshot;
    return snapshot;
  }
  private get commodities(): boolean { return this.d.config.strategy.id === "kalshi-commodities" && this.d.adapter.id === "kalshi"; }
  /** Strategies that carry their own Q run the generic path on Kalshi too (underdog-ladder, proper-bet). */
  private get kalshiGeneric(): boolean { return this.d.adapter.id === "kalshi" && !this.commodities && ["underdog-ladder", PROPER_BET_STRATEGY_ID].includes(this.d.config.strategy.id); }
  /** proper-bet on Kalshi: every entry is a maker-entry parent (an order at the ask, or a post-only ladder). */
  private get properBet(): boolean { return this.d.adapter.id === "kalshi" && this.d.config.strategy.id === PROPER_BET_STRATEGY_ID; }
  /** Maker-entry parents reserve their terms' fee rate at their own price and no other allowance. */
  private makerUnitCost(terms: MakerEntry, price: number): number { return price + makerFeePerContract(terms.makerFeeRate, price); }
  /** An entry at the ask has sent its one order: some child got past the pre-POST checks. */
  private takePosted(p: Parent): boolean { return this.children(p).some(child => !child.notPosted); }
  /** Cash one more share of this BUY parent can still consume. */
  private reserveUnit(p: Parent): number {
    if (!maker(p)) return p.maximumPrice;
    const price = Math.max(p.makerPrice ?? p.maximumPrice, ...this.children(p).filter(working).map(child => child.intent.limitPrice));
    return this.makerUnitCost(p.makerEntry, price);
  }
  private reservation(p: Parent): number { return this.remaining(p) * this.reserveUnit(p); }
  private entryUnitCost(price: number, provenance?: Record<string, unknown>): number {
    if (!this.commodities && !this.kalshiGeneric) return price;
    const rate = provenance?.takerFeeRate;
    if (typeof rate !== "number" || !Number.isFinite(rate) || rate < 0 || rate > .5) {
      if (this.commodities) throw new Error("commodity fee rate unavailable");
      return price + .07 * price * (1 - price) + .01; // Kalshi's published taker schedule when the strategy did not stamp one
    }
    return price + rate * price * (1 - price) + .01;
  }

  private requireSupport(): void {
    const a = this.d.adapter;
    if ((!this.commodities && !this.kalshiGeneric && a.id !== "polymarket") || !a.executionMarket || !a.executionOrder || !a.cancelOrderChecked || !a.placeOrderWithLifecycle || !a.tradeSettlements || !a.tokenBalance || (a.id === "polymarket" && !a.heartbeat)) {
      throw new Error("managed prediction execution requires authoritative venue execution APIs");
    }
  }

  /** Startup reconciles every retained receipt before admitting more risk. */
  recover(): Promise<void> {
    return this.serial(async () => {
      this.requireSupport();
      const c = await this.load();
      await this.d.sportsHold?.refresh(Object.values(c.parents).filter(active).map(p => p.marketRef));
      for (const child of Object.values(c.children)) {
        if (child.status === "reserved") { child.status = "rejected"; child.notPosted = true; }
        else if (child.status === "signed") {
          // A POST interrupted by the restart is resolved from venue evidence like any other.
          child.status = "unknown"; child.unknownSince = this.now(); child.unknownPasses = 0;
        }
      }
      await this.save();
      await this.reconcile(COLD_START_TIMEOUT_MS);
      for (const p of Object.values(c.parents).filter(active)) {
        const categoryReason = p.side === "BUY" && this.excludedEntryReason(p.marketRef, p.provenance, p.sportsSignal);
        if (categoryReason) { await this.stopParent(p, categoryReason); continue; }
        if (p.side === "BUY" && this.now() >= (this.crossingClosesAt(p) ?? p.deadlineAt)) {
          await this.stopParent(p, p.crossingDeadlineAt === undefined ? "entry deadline elapsed during restart" : "entry crossing window elapsed during restart");
        }
      }
      await this.save();
    });
  }

  admit(action: DirectionalAction, positions: Position[]): Promise<StrategyActionResult> {
    return this.serial(() => this.admitInternal(action, positions));
  }

  /** Every refused admission names its reason once per market; a silent gate hid a nine-hour outage. */
  private refuse(action: DirectionalAction, reason: string, data?: Record<string, unknown>): StrategyActionResult {
    this.refusals.refuse(`admit:${action.marketRef}`, `${action.kind} refused for ${action.marketRef}: ${reason}`, data);
    return { placed: false };
  }

  /**
   * proper-bet entries resolve from local state before any venue read. A working maker parent
   * takes the action as a Q update, so a failed reconcile cannot drop it. A Q update whose parent
   * has ended is refused, never admitted as a new bet, and a market with any fill or a held
   * position is done. Undefined means the action continues to ordinary admission.
   */
  private async admitProperBetLocal(action: EnterAction, positions: Position[]): Promise<StrategyActionResult | undefined> {
    const c = this.checkpoint!;
    const working = Object.values(c.parents).find(p => p.marketRef === action.marketRef && active(p));
    if (working && maker(working)) {
      await this.updateMakerQ(working, action);
      return { placed: false, executionId: working.id };
    }
    const qUpdateFor = action.provenance?.qUpdateFor;
    if (qUpdateFor !== undefined) return this.refuse(action, "Q update for an entry that is no longer working", { qUpdateFor });
    return this.properBetDoneRefusal(action, positions);
  }

  /** "A market with any fill is done": a filled BUY parent or a held position refuses a new proper-bet entry. */
  private properBetDoneRefusal(action: EnterAction, positions: Position[]): StrategyActionResult | undefined {
    const filled = Object.values(this.checkpoint!.parents).find(p => p.marketRef === action.marketRef && p.side === "BUY" && p.filledSize > EPS);
    if (filled) return this.refuse(action, "market already has a filled entry", { executionId: filled.id, filledSize: filled.filledSize });
    const held = positions.find(p => p.marketRef === action.marketRef && p.size > EPS);
    if (held) return this.refuse(action, "market already has a held position", { size: held.size });
    return undefined;
  }

  private async admitInternal(action: DirectionalAction, positions: Position[], exitEvaluatedAt = this.now()): Promise<StrategyActionResult> {
      this.requireSupport();
      const c = await this.load();
      if (action.kind === "enter" && this.properBet) {
        const local = await this.admitProperBetLocal(action, positions);
        if (local) return local;
      }
      const categoryReason = action.kind === "enter" && this.excludedEntryReason(action.marketRef, action.provenance);
      if (categoryReason) return this.refuse(action, categoryReason);
      await this.d.sportsHold?.refresh([action.marketRef], this.signals);
      if (this.d.sportsHold?.isHeld(action.marketRef)) return this.refuse(action, SPORTS_HOLD_REASON);
      // A supervision pass moments ago already applied every settlement; admission reuses it.
      if (this.now() - (this.lastReconciledAt ?? 0) > SNAPSHOT_REUSE_MS) {
        try { await this.reconcile(); }
        catch (error) {
          if (!isTransientVenueError(error)) throw error;
          this.defer("reconcile", error);
          return this.refuse(action, "supervision deferred (reconcile)");
        }
      }
      const existing = Object.values(c.parents).find(p => p.marketRef === action.marketRef && active(p));
      if (existing) {
        if (action.kind === "exit") {
          if (existing.side === "BUY") {
            c.queuedExits[action.marketRef] = { action, evaluatedAt: this.now() };
            await this.stopParent(existing, "entry preempted by position exit");
          } else {
            existing.lastExitDecision = action.urgent ? "urgent" : "normal";
            existing.lastExitEvaluationAt = this.now();
            if (action.urgent && !existing.urgent) {
              existing.urgent = true;
              for (const child of this.children(existing).filter(working)) await this.cancel(child, "exit became urgent");
            }
          }
          await this.save();
        } else if (maker(existing)) {
          await this.updateMakerQ(existing, action);
        }
        return { placed: false, executionId: existing.id };
      }
      // The reconcile above can apply a late fill to an ended parent of this market.
      const done = action.kind === "enter" && this.properBet ? this.properBetDoneRefusal(action, positions) : undefined;
      if (done) return done;
      if (this.stopping) return this.refuse(action, "shutting down");
      if (this.paused) return this.refuse(action, "execution paused");
      if (this.deferring()) return this.refuse(action, `supervision deferred (${this.deferral!.stage})`);
      if (this.heartbeatFailing && action.kind === "enter") return this.refuse(action, "venue heartbeat failing");
      if (action.kind === "enter" && this.unownedMarkets.has(action.marketRef)) return this.refuse(action, "an order this executor did not place rests in this market");
      if (this.commodities && action.kind === "enter" && Object.values(c.parents).some(p => active(p) && p.marketRef !== action.marketRef
        && p.provenance?.asset === action.provenance?.asset)) return this.refuse(action, "another market of the same asset is working");
      const held = positions.filter(p => p.marketRef === action.marketRef && p.size > EPS);
      const outcome = action.kind === "enter" ? action.side : held[0]?.outcome ?? held[0]?.side;
      if (outcome !== "YES" && outcome !== "NO") return this.refuse(action, "no held outcome to act on");
      if (held.some(p => (p.outcome ?? p.side) !== outcome)) return this.refuse(action, "mixed outcomes held");
      const makerTerms = action.kind === "enter" && this.properBet ? parseMakerEntry(action.provenance) : undefined;
      if (action.kind === "enter" && this.properBet) {
        // proper-bet entries carry their price rule in the maker terms; without them there is no safe way to execute.
        if (!makerTerms) return this.refuse(action, "proper-bet entry carries no valid maker terms");
        if (makerTerms.deadlineAt - this.now() < MAKER_DEADLINE_GUARD_MS) return this.refuse(action, "maker entry deadline is less than a minute away", { deadlineAt: makerTerms.deadlineAt });
      }
      if (action.kind === "enter") {
        const previous = c.entryCooldowns[action.marketRef];
        const cooldown = this.strategyNumber("signalPollIntervalMin", 5) * 60_000;
        if (previous && (this.now() - previous.admittedAt < cooldown || (c.refreshedAt ?? 0) <= previous.refreshedAt)) return this.refuse(action, "entry cooldown until the next signal refresh");
        if (!c.refreshedAt) return this.refuse(action, "no refreshed signals yet");
      } else {
        const lastAttempt = Object.values(c.parents).filter(p => p.marketRef === action.marketRef && p.side === "SELL" && p.fakSubmitted && p.terminalAt !== undefined)
          .reduce((latest, p) => Math.max(latest, p.terminalAt!), 0);
        if (lastAttempt && this.now() - lastAttempt < this.strategyNumber("exitRetrySec", 300) * 1000) return this.refuse(action, "exit retry cooldown");
      }
      let market: PredictionExecutionMarket;
      let snapshot: PortfolioSnapshot | undefined;
      try {
        market = await this.rpc("execution market", () => this.d.adapter.executionMarket!(action.marketRef, outcome));
        snapshot = action.kind === "enter" ? await this.portfolioSnapshot(SNAPSHOT_REUSE_MS) : undefined;
      } catch (error) {
        if (!isTransientVenueError(error)) throw error;
        this.defer("admission", error);
        return this.refuse(action, "supervision deferred (admission)");
      }
      if (makerTerms && action.kind === "enter") return this.admitMaker(action, makerTerms, market, snapshot!, held, outcome);
      this.validateMarket(market, action.marketRef, outcome, action.kind === "exit" && (action.urgent === true || this.exitDuration === 0));
      const external = this.externalBook(market.book, market.tokenId);
      const bid = external.bids[0]!.price;
      const ask = external.asks[0]?.price ?? bid;
      const provenance = action.provenance;
      const latestSignal = this.latestSignal(action.marketRef);
      const rawQ = provenance?.qHeld ?? (latestSignal?.side === outcome ? latestSignal.prob : undefined);
      // A sports strategy may carry its own Q (underdog-ladder): the entry is admitted without a
      // published signal and is stopped once that Q view is older than signals.maxAgeSec.
      const strategyQ = !this.commodities && action.kind === "enter" && provenance?.qSource === "strategy" && provenance?.sleeve === "sports" && probability(provenance?.qHeld);
      const qTs = typeof provenance?.qTs === "string" ? Date.parse(provenance.qTs) : typeof provenance?.qTs === "number" ? provenance.qTs : NaN;
      const sportsSignal = strategyQ || (!this.commodities && action.kind === "enter" && latestSignal?.side === outcome && latestSignal.sleeve === "sports");
      const minimumEdge = this.strategyNumber("entrySpreadPp", this.commodities || this.legacySignalAllocation ? 10 : 0) / 100;
      if (action.kind === "enter" && !probability(rawQ)) return this.refuse(action, "no usable Q probability");
      const maximumPrice = action.kind === "enter"
        ? floorTick(Math.min(ask, sportsSignal ? ask : (rawQ as number) - minimumEdge, action.limitPrice ?? 1), market.tickSize)
        : 1;
      if (!(maximumPrice > 0) || (action.kind === "enter" && maximumPrice + EPS < bid)) return this.refuse(action, "price bound below the best bid", { maximumPrice, bid, ask });
      const cash = snapshot?.cash ?? 0;
      const reserved = Object.values(c.parents).filter(p => active(p) && p.side === "BUY").reduce((sum, p) => sum + this.reservation(p), 0);
      const sportsHeadroom = sportsSignal && snapshot
        ? await this.entryHeadroom({ id: "", marketRef: action.marketRef, sportsSignal: true, provenance }, market, snapshot) : Infinity;
      const budget = action.kind === "enter" ? Math.min(action.notional, this.d.config.risk.maxOrderNotional, Math.max(0, cash - reserved), sportsHeadroom) : 0;
      const heldSize = held.reduce((sum, p) => sum + p.size, 0);
      const pricedSize = held.reduce((sum, p) => sum + (p.avgPrice > 0 ? p.size : 0), 0);
      const entryAvgPrice = action.kind === "exit" && pricedSize > EPS
        ? held.reduce((sum, p) => sum + (p.avgPrice > 0 ? p.size * p.avgPrice : 0), 0) / pricedSize : undefined;
      const desiredSize = action.kind === "enter" ? budget / this.entryUnitCost(maximumPrice, provenance) : heldSize * Math.min(1, Math.max(0, action.fraction ?? 1));
      // An urgent exit is a market sell of the whole position, so book depth does not cap it.
      const marketExit = action.kind === "exit" && action.urgent === true;
      const cap = marketExit ? undefined : checkCapacity({ side: action.kind === "enter" ? "BUY" : "SELL", desiredSize, refPrice: action.kind === "enter" ? maximumPrice : bid, book: external,
        quote: { ...market.quote, bid, ask, mid: (bid + ask) / 2 }, risk: this.d.config.risk,
        minimumNotional: action.kind === "enter" ? action.minNotional : undefined, enforceMinimumNotional: action.kind === "enter" });
      if (cap && !cap.ok) return this.refuse(action, `capacity: ${cap.skipReasons.join("; ")}`);
      let size = this.normalize(cap ? cap.size : desiredSize);
      if (action.kind === "exit") {
        let balance: number;
        try { balance = await this.rpc("token balance", () => this.d.adapter.tokenBalance!(this.d.account, market.tokenId, { refresh: true })); }
        catch (error) {
          if (!isTransientVenueError(error)) throw error;
          this.defer("admission", error);
          return this.refuse(action, "supervision deferred (inventory)");
        }
        size = this.normalize(Math.min(size, balance));
      }
      if (!(size > EPS) || (action.kind === "enter" && size + EPS < market.minOrderSize)) return this.refuse(action, "size below the venue minimum", { size, minOrderSize: market.minOrderSize });
      const now = this.now();
      const id = `prediction:${this.d.botId}:${++c.sequence}`;
      const p: Parent = { id, marketRef: action.marketRef, tokenId: market.tokenId, conditionId: market.conditionId, outcome,
        side: action.kind === "enter" ? "BUY" : "SELL", status: "active", admittedAt: now,
        deadlineAt: now + (action.kind === "enter" ? this.entryDuration : this.exitDuration), targetSize: size, maximumPrice,
        ...(action.kind === "enter" && this.entryCrossingDuration > 0 ? { crossingDeadlineAt: now + this.entryDuration + this.entryCrossingDuration } : {}),
        minOrderSize: market.minOrderSize,
        ...(action.kind === "exit" && action.limitPrice !== undefined ? { minimumPrice: action.limitPrice } : {}), budgetUsd: budget,
        minimumEdge, ...(sportsSignal ? { sportsSignal: true } : {}),
        ...(strategyQ ? { strategyQ: true, qTs: Number.isFinite(qTs) ? qTs : now } : {}),
        minimumNotional: action.kind === "enter" ? Math.max(this.d.config.risk.minViableNotional, action.minNotional ?? 0) : 0,
        filledSize: 0, filledNotionalUsd: 0, feeUsd: 0, children: [], priorMarketSize: heldSize,
        ...(entryAvgPrice !== undefined ? { entryAvgPrice } : {}),
        arrivalBid: bid, ...(external.asks.length ? { arrivalAsk: ask } : {}),
        reason: action.reason ?? (action.kind === "enter" ? "signal entry" : "position exit"), urgent: action.kind === "exit" && action.urgent === true,
        ...(typeof provenance?.signalId === "string" ? { signalId: provenance.signalId } : {}),
        ...(typeof provenance?.signalTs === "string" ? { signalTs: provenance.signalTs } : {}),
        ...(probability(rawQ) ? { qHeld: rawQ } : {}), ...(provenance ? { provenance } : {}),
        ...(action.kind === "exit" ? { lastExitDecision: action.urgent ? "urgent" as const : "normal" as const, lastExitEvaluationAt: exitEvaluatedAt } : {}) };
      c.parents[id] = p;
      this.refusals.resolve(`admit:${action.marketRef}`);
      if (p.side === "BUY") c.entryCooldowns[p.marketRef] = { admittedAt: now, refreshedAt: c.refreshedAt ?? 0 };
      await this.save();
      await this.workParent(p, market, snapshot);
      return { placed: false, executionId: id };
  }

  /**
   * proper-bet admission. take: buy at the external best ask when ask ≤ qSide − floor. maker: a
   * post-only bid that joins the external best bid, capped at min(ask − tick, qSide − floor).
   * Sized by the proper-bet rule at that price, the strategy's target, the budget and the
   * portfolio caps, with the terms' fee rate reserved. The order lives until the deadline.
   */
  private async admitMaker(action: EnterAction, terms: MakerEntry, market: PredictionExecutionMarket, snapshot: PortfolioSnapshot, held: Position[], outcome: "YES" | "NO"): Promise<StrategyActionResult> {
    const c = this.checkpoint!;
    this.validateMarket(market, action.marketRef, outcome, false, true);
    const external = this.externalBook(market.book, market.tokenId);
    const bid = external.bids[0]?.price, ask = external.asks[0]?.price, tick = market.tickSize, lot = market.minOrderSize;
    const provenance = action.provenance ?? {};
    const qHeld = provenance.qHeld;
    if (!probability(qHeld)) return this.refuse(action, "no usable Q probability");
    const cap = floorTick(entryCap(terms.take, qHeld, terms.floor, tick, ask), tick);
    let price: number;
    if (terms.take) {
      if (ask === undefined) return this.refuse(action, "no external ask to buy from", { bid });
      // A limit at the ask rounded up to the tick buys the offer at the ask itself (a sub-cent ask
      // on a tapered grid included) and never pays more than that limit.
      price = ceilTick(ask, tick);
      if (price > cap + EPS) return this.refuse(action, "gap at the ask is below the floor", { bid, ask, cap, qHeld });
    } else {
      if (bid === undefined) return this.refuse(action, "no external bid to join", { ask });
      if (bid > cap + EPS) return this.refuse(action, "gap at the bid is below the floor", { bid, ask, cap, qHeld });
      price = floorTick(Math.min(bid, cap), tick);
    }
    if (!probability(price)) return this.refuse(action, "invalid entry start price", { bid, ask, cap });
    // A failed event lookup refuses this market only; other markets fall back to their own event.
    let event: string | undefined;
    try { event = await this.rpc("event identity", async () => this.d.adapter.eventRef?.(action.marketRef)); } catch { event = undefined; }
    if (this.d.adapter.eventRef && !event) return this.refuse(action, "event identity unavailable");
    const sportsSignal = provenance.sleeve === "sports";
    const reserved = Object.values(c.parents).filter(p => active(p) && p.side === "BUY").reduce((sum, p) => sum + this.reservation(p), 0);
    const headroom = await this.entryHeadroom({ id: "", marketRef: action.marketRef, sportsSignal, provenance }, market, snapshot);
    const budget = Math.min(action.notional, this.d.config.risk.maxOrderNotional, Math.max(0, snapshot.cash - reserved), headroom);
    const desired = Math.min(terms.targetShares, properBetShares(terms.scale, qHeld, price, lot), floorLot(budget / this.makerUnitCost(terms, price), lot));
    const capacity = checkCapacity({ side: "BUY", desiredSize: desired, refPrice: price, book: external, quote: market.quote, risk: this.d.config.risk,
      minimumNotional: action.minNotional, enforceMinimumNotional: true, restingMaker: true });
    if (!capacity.ok) return this.refuse(action, `capacity: ${capacity.skipReasons.join("; ")}`);
    const size = floorLot(this.normalize(capacity.size), lot);
    if (!(size > EPS) || size + EPS < market.minOrderSize) return this.refuse(action, "size below the venue minimum", { size, minOrderSize: market.minOrderSize, budget, headroom });
    const now = this.now();
    const qTs = timestamp(provenance.qTs);
    const id = `prediction:${this.d.botId}:${++c.sequence}`;
    const p: Parent = { id, marketRef: action.marketRef, tokenId: market.tokenId, conditionId: market.conditionId, outcome, side: "BUY", status: "active",
      admittedAt: now, deadlineAt: terms.deadlineAt, targetSize: size, maximumPrice: floorTick(qHeld - terms.floor, tick), minOrderSize: market.minOrderSize,
      budgetUsd: budget, minimumEdge: terms.floor, ...(sportsSignal ? { sportsSignal: true } : {}), strategyQ: true, qTs: Number.isFinite(qTs) ? qTs : now,
      minimumNotional: Math.max(this.d.config.risk.minViableNotional, action.minNotional ?? 0),
      filledSize: 0, filledNotionalUsd: 0, feeUsd: 0, children: [], priorMarketSize: held.reduce((sum, position) => sum + position.size, 0),
      ...(bid !== undefined ? { arrivalBid: bid } : {}), ...(ask !== undefined ? { arrivalAsk: ask } : {}),
      reason: action.reason ?? "proper-bet maker entry", urgent: false,
      ...(typeof provenance.signalId === "string" ? { signalId: provenance.signalId } : {}),
      ...(typeof provenance.signalTs === "string" ? { signalTs: provenance.signalTs } : {}),
      qHeld, provenance, makerEntry: terms, makerTick: tick, ...(ask !== undefined ? { makerAsk: ask } : {}), makerPrice: price, makerCap: cap, makerLastStepAt: now };
    c.parents[id] = p;
    this.refusals.resolve(`admit:${action.marketRef}`);
    c.entryCooldowns[p.marketRef] = { admittedAt: now, refreshedAt: c.refreshedAt ?? 0 };
    this.d.log.info(terms.take ? "prediction entry at the ask admitted" : "prediction maker entry admitted",
      { executionId: id, marketRef: p.marketRef, outcome, price, cap, size, qHeld, deadlineAt: p.deadlineAt, event });
    await this.save();
    await this.workParent(p, market, snapshot);
    return { placed: false, executionId: id };
  }

  /**
   * A newer forecast for a market with a working maker entry updates Q. The cap follows the new
   * Q in both directions, min(ask − tick, qSide − floor); the target only falls. When the gap at
   * the working price drops under the floor the remainder ends. An earlier deadline shortens
   * the entry, and a resting order whose venue expiry outlives it is replaced.
   */
  private async updateMakerQ(p: Parent & { makerEntry: MakerEntry }, action: DirectionalAction): Promise<void> {
    if (action.kind !== "enter" || !parseMakerEntry(action.provenance) || p.status !== "active") return;
    const raw = action.provenance?.qHeld;
    if (!probability(raw)) return;
    const qTs = timestamp(action.provenance?.qTs);
    const forecastId = action.provenance?.forecastId;
    // Only a newer forecast (or a different one stamped at the same instant) updates Q.
    if (Number.isFinite(qTs) && p.qTs !== undefined && (qTs < p.qTs || (qTs === p.qTs && forecastId === p.provenance?.forecastId))) return;
    // Binary market: Q for the side this parent buys.
    const q = action.side === p.outcome ? raw : 1 - raw;
    const terms = p.makerEntry;
    const tick = p.makerTick ?? .01;
    const now = this.now();
    p.qHeld = q;
    p.qTs = Number.isFinite(qTs) ? qTs : now;
    p.provenance = { ...p.provenance, qHeld: q, ...(action.provenance?.qTs !== undefined ? { qTs: action.provenance.qTs } : {}), ...(forecastId !== undefined ? { forecastId } : {}) };
    // Recomputed from the new Q, up or down, against the last ask seen; the next pass re-reads the book.
    p.maximumPrice = floorTick(q - terms.floor, tick);
    p.makerCap = floorTick(Math.min(entryCap(terms.take, q, terms.floor, tick, p.makerAsk), p.maximumPrice), tick);
    const next = parseMakerEntry(action.provenance)!;
    const shortened = next.deadlineAt < p.deadlineAt;
    if (shortened) {
      p.deadlineAt = next.deadlineAt;
      p.makerEntry = { ...terms, deadlineAt: next.deadlineAt };
      p.provenance = { ...p.provenance, makerEntry: p.makerEntry };
    }
    p.makerSupervisedAt = undefined;
    const workingPrice = Math.max(p.makerPrice ?? 0, ...this.children(p).filter(working).map(child => child.intent.limitPrice));
    this.d.log.info("prediction maker entry Q updated", { executionId: p.id, marketRef: p.marketRef, qHeld: q, cap: p.makerCap, price: workingPrice, forecastId,
      ...(shortened ? { deadlineAt: p.deadlineAt } : {}) });
    // Admission needs a minute of life; a deadline moved inside that ends the entry now.
    if (shortened && p.deadlineAt - now < MAKER_DEADLINE_GUARD_MS) { await this.stopParent(p, "maker entry deadline moved earlier by a newer forecast"); return; }
    if (workingPrice > p.maximumPrice + EPS) { await this.stopParent(p, "gap at the working price fell below the floor on a newer forecast"); return; }
    // An order at the ask is never sent again, so a lower target would cancel the remainder for
    // good: it keeps resting while its price clears the floor.
    if (!terms.take) await this.lowerMakerTarget(p, properBetShares(terms.scale, q, p.makerPrice ?? workingPrice, p.minOrderSize ?? 1), "maker order exceeds the target of a newer forecast");
    if (shortened) {
      // The venue expiry must not outlive the new deadline: cancel, and the replacement carries it.
      for (const child of this.children(p).filter(working)) {
        if (child.intent.expiration === undefined || child.intent.expiration * 1000 > p.deadlineAt) await this.cancel(child, "maker deadline moved earlier by a newer forecast");
      }
    }
    await this.save();
  }

  /**
   * Lower a maker parent's total target (never raise it). A working child that could fill past
   * the new target is canceled first; the next placement recomputes the size from scratch.
   */
  private async lowerMakerTarget(p: Parent, total: number, reason: string): Promise<boolean> {
    const target = Math.max(p.filledSize, Math.min(p.targetSize, total));
    if (target >= p.targetSize - EPS) return true;
    const current = this.children(p).find(working);
    if (current && p.filledSize + Math.max(0, current.intent.size - current.confirmedSize) > target + EPS) {
      await this.cancel(current, reason);
      return false;
    }
    p.targetSize = target;
    return true;
  }

  supervise(options: PredictionSupervisionOptions = {}): Promise<void> {
    // Latch pause synchronously so a signing operation currently awaiting IO cannot POST afterward.
    if (options.paused !== undefined) this.operatorPaused = options.paused;
    if (options.paused) { this.paused = true; this.safetyGeneration += 1; }
    return this.serial(async () => {
      this.requireSupport();
      const c = await this.load();
      this.paused = this.stopping || this.operatorPaused;
      if (options.signals) this.signals = options.signals;
      await this.d.sportsHold?.refresh([...Object.values(c.parents).filter(active).map(p => p.marketRef), ...Object.keys(c.queuedExits)], this.signals);
      for (const p of Object.values(c.parents).filter(active)) {
        if (this.d.sportsHold?.isHeld(p.marketRef)) await this.stopParent(p, SPORTS_HOLD_REASON);
      }
      if (options.refreshedAt !== undefined && Number.isFinite(options.refreshedAt) && options.refreshedAt > (c.refreshedAt ?? 0)) c.refreshedAt = options.refreshedAt;
      for (const p of Object.values(c.parents).filter(active)) {
        const decision = options.exitDecisions?.[p.marketRef];
        if (p.side === "SELL" && decision && options.exitsEvaluatedAt !== undefined && options.exitsEvaluatedAt >= (p.lastExitEvaluationAt ?? 0)) {
          p.lastExitDecision = decision; p.lastExitEvaluationAt = options.exitsEvaluatedAt;
          if (decision === "urgent") p.urgent = true;
        }
      }
      for (const [marketRef, queued] of Object.entries(c.queuedExits)) {
        if (this.d.sportsHold?.isHeld(marketRef)) { delete c.queuedExits[marketRef]; continue; }
        const action = queued.action;
        const decision = options.exitDecisions?.[marketRef];
        if (!action.urgent) {
          if (decision === "hold") { delete c.queuedExits[marketRef]; continue; }
          if ((decision === "normal" || decision === "urgent") && options.exitsEvaluatedAt !== undefined) queued.evaluatedAt = options.exitsEvaluatedAt;
          if (decision === "urgent") action.urgent = true;
          const freshness = Math.min(60_000, this.d.config.tickIntervalMin * 60_000);
          if (!action.urgent && (!decision || this.now() - queued.evaluatedAt > freshness)) continue;
        }
        if (this.paused || this.deferring() || Object.values(c.parents).some(p => p.marketRef === marketRef && active(p))) continue;
        const prior = Object.values(c.parents).filter(p => p.marketRef === marketRef && p.side === "BUY").sort((a, b) => b.admittedAt - a.admittedAt)[0];
        if (!prior) { delete c.queuedExits[marketRef]; continue; }
        let quantity: number;
        try { quantity = await this.rpc("token balance", () => this.d.adapter.tokenBalance!(this.d.account, prior.tokenId)); }
        catch (error) {
          if (!isTransientVenueError(error)) throw error;
          this.defer("queued exit", error);
          continue;
        }
        if (!(quantity > EPS)) { delete c.queuedExits[marketRef]; continue; }
        const positions: Position[] = [{ marketRef, tokenId: prior.tokenId, conditionId: prior.conditionId, outcome: prior.outcome, side: prior.outcome,
          size: quantity, avgPrice: prior.filledSize > 0 ? prior.filledNotionalUsd / prior.filledSize : 0 }];
        const result = await this.admitInternal(action, positions, queued.evaluatedAt);
        if (result.executionId) {
          c.parents[result.executionId]!.lastExitEvaluationAt = queued.evaluatedAt;
          delete c.queuedExits[marketRef];
        }
      }
      await this.save();
      if (options.routine && !this.deferral && this.lastReconciledAt !== undefined
        && this.now() - this.lastReconciledAt < IDLE_RECONCILE_MS && !this.needsFastSupervision(c)) return;
      let snapshot: PortfolioSnapshot | undefined;
      try { await this.reconcile(); }
      catch (error) {
        const anchor = Math.max(this.lastReconciledAt ?? 0, c.lastSettlementScanAt ?? 0, this.startedAt);
        if (isTransientVenueError(error) && this.now() - anchor <= SUPERVISION_STALE_MS) {
          // Orders stay resting; the engine skips new actions until a pass succeeds.
          this.defer("reconcile", error);
          await this.save();
          throw error;
        }
        // A persistent read failure keeps orders resting and retries; parents stop one at a
        // time through their own reconciliation-age and stale-supervision rules.
        this.defer("reconcile", error, DEFER_LOG_INTERVAL_MS);
        await this.save();
        throw error;
      }
      try { snapshot = await this.portfolioSnapshot(0); }
      catch (error) {
        if (!isTransientVenueError(error)) throw error;
        this.defer("snapshot", error);
      }
      let skipped = false;
      for (const p of Object.values(c.parents).filter(active)) {
        const pending = this.children(p).filter(child => working(child) && (child.reconciliationError || child.settlementError));
        if (this.paused) await this.stopParent(p, "execution paused");
        else if (pending.some(child => child.settlementError || !child.reconciliationTransient || this.now() - (child.reconciliationErrorSince ?? this.now()) > SUPERVISION_STALE_MS)) {
          await this.stopParent(p, "order reconciliation pending");
        } else if (pending.length) {
          // A throttled order read keeps the order resting; nothing is re-quoted from a partial view.
          skipped = true;
        } else if (p.status === "canceling") {
          await this.stopParent(p, p.cancelReason ?? "order cancellation pending");
        } else {
          try { await this.workParent(p, undefined, snapshot); }
          catch (error) {
            if (isTransientVenueError(error) && this.now() - Math.max(p.lastValidatedBookAt ?? p.admittedAt, this.startedAt) <= SUPERVISION_STALE_MS) {
              this.defer("work", error);
              skipped = true;
              continue;
            }
            await this.stopParent(p, `execution book unavailable: ${String(error)}`);
          }
        }
      }
      if (snapshot && !skipped) this.clearDeferral();
      await this.save();
    });
  }

  private needsFastSupervision(c: Checkpoint): boolean {
    return Object.values(c.parents).some(p => active(p)
      || (p.terminalAt !== undefined && this.now() - p.terminalAt < FILL_OVERLAP_MS))
      || Object.values(c.children).some(working)
      || Object.keys(c.queuedExits).length > 0
      || Object.values(c.settlements).some(fill => !["CONFIRMED", "FAILED"].includes(fill.status))
      || this.unownedOrderIds.size > 0;
  }

  private children(p: Parent): Child[] { return p.children.map(id => this.checkpoint!.children[id]!).filter(Boolean); }
  private remaining(p: Parent): number { return Math.max(0, p.targetSize - p.filledSize); }
  private normalize(size: number): number { return this.d.adapter.normalizeOrderSize?.(Math.max(0, size)) ?? Math.floor(Math.max(0, size) * 100) / 100; }

  /** `restingMaker`: a maker bid may be the only bid and needs no ask side; a crossed book still fails. */
  private validateMarket(m: PredictionExecutionMarket, ref: string, outcome: "YES" | "NO", bidOnly = false, restingMaker = false): void {
    const b = m.book;
    if (m.marketRef !== ref || m.outcome !== outcome || !m.tokenId || !m.conditionId || !finitePositive(m.tickSize) || m.tickSize >= 1 || !finitePositive(m.minOrderSize)) throw new Error("invalid execution market identity or terms");
    if (!m.acceptingOrders || !Number.isFinite(m.observedAt) || this.now() - m.observedAt > BOOK_AGE_MS || m.observedAt - this.now() > 1000) throw new Error("market is not accepting orders or metadata is stale");
    if (!Number.isFinite(b.ts) || this.now() - b.ts > BOOK_AGE_MS || b.ts - this.now() > 1000) throw new Error("stale execution book");
    if (b.bids.some(l => !probability(l.price) || !finitePositive(l.size)) || b.asks.some(l => !probability(l.price) || !finitePositive(l.size))) throw new Error("invalid execution book levels");
    if ((!restingMaker && (!b.bids.length || (!bidOnly && !b.asks.length))) || (b.bids.length && b.asks.length && b.bids[0]!.price >= b.asks[0]!.price)) throw new Error("empty or crossed execution book");
  }

  private externalBook(book: OrderBook, tokenId: string): OrderBook {
    const bids = book.bids.map(l => ({ ...l })); const asks = book.asks.map(l => ({ ...l }));
    for (const child of Object.values(this.checkpoint!.children).filter(c => working(c) && c.venueId && c.intent.tokenId === tokenId)) {
      const levels = child.intent.side === "BUY" ? bids : asks;
      const level = levels.find(l => Math.abs(l.price - child.intent.limitPrice) <= EPS);
      if (level) level.size = Math.max(0, level.size - Math.max(0, child.intent.size - child.observedMatched));
    }
    return { ...book, bids: bids.filter(l => l.size > EPS), asks: asks.filter(l => l.size > EPS) };
  }

  private async workParent(p: Parent, supplied?: PredictionExecutionMarket, snapshot?: PortfolioSnapshot): Promise<void> {
    const categoryReason = p.side === "BUY" && this.excludedEntryReason(p.marketRef, p.provenance, p.sportsSignal);
    if (categoryReason) { await this.stopParent(p, categoryReason); return; }
    if (this.d.sportsHold?.isHeld(p.marketRef)) { await this.stopParent(p, SPORTS_HOLD_REASON); return; }
    const children = this.children(p);
    const current = children.find(working);
    if (p.status === "canceling") {
      if (current) await this.cancel(current, p.cancelReason ?? "parent stopped");
      else this.finishParent(p);
      return;
    }
    if (maker(p)) { await this.workMaker(p, current, supplied, snapshot); return; }
    const entryCross = this.commodities && p.side === "BUY" && (this.d.config.strategy.config.entryStyle !== "adaptive" || this.now() >= p.deadlineAt);
    const polymarketEntry = !this.commodities && p.side === "BUY";
    const phase = polymarketEntry ? this.entryPhase(p) : undefined;
    if (phase === "expired") { await this.stopParent(p, p.crossingDeadlineAt === undefined ? "entry deadline" : "entry crossing window expired"); return; }
    if (entryCross && this.now() > p.deadlineAt + KALSHI_CROSSING_WINDOW_MS) { await this.stopParent(p, "entry crossing window expired"); return; }
    if (p.side === "SELL" && !p.urgent && p.lastExitDecision === "hold") { await this.stopParent(p, "exit condition cleared"); return; }
    if (this.remaining(p) <= EPS) { if (!current) this.finish(p, "completed"); return; }
    if ((p.fakSubmitted || p.crossingAt !== undefined) && !current) { this.finishParent(p); return; }
    if (current?.status === "canceling" || current?.status === "unknown" || current?.status === "signed") return;
    if (p.side === "BUY" && p.strategyQ) {
      if (this.now() - (p.qTs ?? p.admittedAt) > this.d.config.signals.maxAgeSec * 1000) { await this.stopParent(p, "strategy Q is stale"); return; }
    } else if (p.side === "BUY" && this.signals) {
      const signal = this.latestSignal(p.marketRef);
      const ttl = Math.min(this.d.config.signals.maxAgeSec, signal?.ttlSec ?? this.d.config.signals.maxAgeSec) * 1000;
      if (!signal || signal.side !== p.outcome || !probability(signal.prob) || (p.sportsSignal && signal.sleeve !== "sports") || !Number.isFinite(ttl) || ttl <= 0 || this.now() - Date.parse(signal.ts) > ttl || Date.parse(signal.ts) - this.now() > 1000) {
        await this.stopParent(p, "entry signal is no longer eligible"); return;
      }
      if (this.commodities && (signal.settlementBasis !== p.provenance?.settlementBasis || signal.rulesHash !== p.provenance?.rulesHash
        || !signal.endsAt || signal.endsAt - this.now() < this.strategyNumber("minHoursToClose", 2) * 3_600_000)) {
        await this.stopParent(p, "settlement terms changed or entry cutoff passed"); return;
      }
      if (!p.sportsSignal) p.maximumPrice = Math.min(p.maximumPrice, signal.prob - p.minimumEdge);
    }
    const m = supplied ?? await this.rpc("execution market", () => this.d.adapter.executionMarket!(p.marketRef, p.outcome));
    const crossing = entryCross || phase === "taker" || (p.side === "SELL" && (p.urgent || this.now() >= p.deadlineAt || this.remaining(p) + EPS < m.minOrderSize));
    if (polymarketEntry && phase === "taker" && !current && p.crossingOpenedAt === undefined && p.crossingAt === undefined) {
      p.crossingOpenedAt = this.now();
      p.crossingDeadlineAt = Math.max(p.crossingDeadlineAt!, p.crossingOpenedAt + this.entryCrossingDuration);
      await this.save();
    }
    this.validateMarket(m, p.marketRef, p.outcome, crossing && p.side === "SELL");
    if (m.tokenId !== p.tokenId || m.conditionId !== p.conditionId) throw new Error("execution token identity changed");
    const b = this.externalBook(m.book, m.tokenId);
    if (!b.bids.length || ((!crossing || p.side === "BUY") && !b.asks.length)) { await this.stopParent(p, "no external executable book"); return; }
    const bid = b.bids[0]!.price, ask = b.asks[0]?.price ?? bid, tick = m.tickSize;
    p.lastValidatedBookAt = Math.min(m.book.ts, m.observedAt);
    if (polymarketEntry && !current && this.remaining(p) + EPS < m.minOrderSize) { this.finish(p, "completed"); return; }
    if (p.side === "BUY") {
      const latestSignal = this.latestSignal(p.marketRef);
      const signalQ = p.strategyQ ? p.qHeld : latestSignal?.side === p.outcome ? latestSignal.prob : this.signals ? undefined : p.qHeld;
      const maximumEdge = this.d.config.strategy.config.maxEntrySpreadPp === null ? Number.POSITIVE_INFINITY
        : this.strategyNumber("maxEntrySpreadPp", this.commodities || this.legacySignalAllocation ? 30 : Number.POSITIVE_INFINITY) / 100;
      if (!probability(signalQ) || (!this.commodities && !p.sportsSignal && (signalQ - (bid + ask) / 2 + EPS < p.minimumEdge || signalQ - (bid + ask) / 2 > maximumEdge + EPS))) {
        await this.stopParent(p, "live entry edge is outside its configured band"); return;
      }
      if (this.commodities) {
        const rawEdge = signalQ - ask;
        const rate = typeof p.provenance?.takerFeeRate === "number" ? p.provenance.takerFeeRate : NaN;
        const robust = (bid + ask) / 2 + this.strategyNumber("qWeight", .5) * (signalQ - (bid + ask) / 2) - this.strategyNumber("uncertaintyPp", 1) / 100;
        const fee = rate * (ask * (1 - ask) + robust * (1 - robust)) + .02;
        const fair = Math.min(p.qHeld ?? 0, robust - fee);
        if (!Number.isFinite(fair) || ask - bid > this.strategyNumber("maxSpread", .05) + EPS || rawEdge < this.strategyNumber("rawMinEdgePp", 5) / 100 - EPS
          || rawEdge > maximumEdge + EPS || fair - ask < p.minimumEdge - EPS) {
          await this.stopParent(p, "commodity executable edge or spread deteriorated"); return;
        }
        p.maximumPrice = Math.min(p.maximumPrice, floorTick(fair - p.minimumEdge, tick));
      }
      const exitDepth = b.bids.filter(level => level.price + EPS >= bid - .02).reduce((sum, level) => sum + level.size * level.price, 0);
      if (exitDepth + EPS < this.strategyNumber("minExitDepth2cUsd", this.commodities || this.legacySignalAllocation ? 2500 : 0)) { await this.stopParent(p, "entry exit liquidity fell below its minimum"); return; }
      if (this.commodities && this.remaining(p) * p.maximumPrice > Math.min(exitDepth, (b.asks[0]?.size ?? 0) * ask) * this.strategyNumber("depthParticipationPct", 2) / 100 + EPS) {
        await this.stopParent(p, "commodity depth participation exceeded after book change"); return;
      }
      if (snapshot) {
        const headroom = await this.entryHeadroom(p, m, snapshot);
        if (this.remaining(p) * p.maximumPrice > headroom + EPS) { await this.stopParent(p, "parent commitment exceeds refreshed portfolio capacity"); return; }
      }
    }
    const age = this.now() - p.admittedAt;
    if (crossing && p.side === "SELL" && !p.urgent) {
      const freshness = Math.min(60_000, this.d.config.tickIntervalMin * 60_000);
      if (p.lastExitDecision !== "normal" || p.lastExitEvaluationAt === undefined || this.now() - p.lastExitEvaluationAt > freshness
        || (this.now() >= p.deadlineAt && p.lastExitEvaluationAt < p.deadlineAt)) {
        if (current) await this.cancel(current, "normal exit awaits fresh evaluation");
        return;
      }
    }
    if (phase === "taker" && p.crossingAt !== undefined && current) {
      // The crossing remainder rests at the bound until the window closes; it is never chased.
      if (current.intent.limitPrice > p.maximumPrice + EPS) await this.cancel(current, "price bound moved below the crossing remainder");
      return;
    }
    let price: number;
    if (p.side === "BUY" && crossing && this.commodities) {
      price = floorTick(Math.min(ask, p.maximumPrice), tick);
      if (price < ask - EPS) { await this.stopParent(p, "marketable entry exceeds original price bound"); return; }
    } else if (p.side === "BUY" && crossing) {
      // Take every offer inside the bound; the remainder rests there at the top of the book.
      if (ask > p.maximumPrice + EPS) { await this.stopParent(p, "entry deadline reached with ask above price limit"); return; }
      price = floorTick(p.maximumPrice, tick);
    } else if (p.side === "BUY") {
      // Polymarket rests at the most aggressive maker price; Kalshi keeps its three-phase ladder.
      const ladder = age / this.entryDuration;
      const requested = !this.commodities ? ask - tick : ladder < .25 ? Math.min(bid + tick, ask - tick) : ladder < .5 ? floorTick((bid + ask) / 2, tick) : ask - tick;
      price = floorTick(Math.min(requested, ask - tick, p.maximumPrice), tick);
      if (price + EPS < bid || !(price > 0)) { await this.stopParent(p, "entry price bound is no longer competitive"); return; }
    } else if (crossing && p.urgent) {
      // Market sell: the lowest valid price takes every resting bid, best first.
      price = ceilTick(Math.max(p.minimumPrice ?? tick, tick), tick);
    } else if (crossing) {
      price = ceilTick(Math.max(bid * (1 - this.d.config.risk.slippagePct / 100), p.minimumPrice ?? tick), tick);
    } else {
      const phase = age / this.exitDuration;
      const requested = phase < 1 / 3 ? Math.max(ask - tick, bid + tick) : phase < 2 / 3 ? ceilTick((bid + ask) / 2, tick) : bid + tick;
      price = ceilTick(Math.max(requested, bid + tick, p.minimumPrice ?? tick), tick);
    }
    if (!probability(price)) { await this.stopParent(p, "invalid bounded order price"); return; }
    if (this.now() - m.book.ts > BOOK_AGE_MS) { await this.stopParent(p, "book expired during risk checks"); return; }
    if (current) {
      if (current.intent.postOnly === !crossing && Math.abs(current.intent.limitPrice - price) + EPS < tick) return;
      const safety = crossing || (p.side === "BUY" && current.intent.limitPrice > p.maximumPrice + EPS);
      // Without a portfolio view a resting order cannot be replaced, so it is not canceled for a phase change.
      if (!safety && (this.now() - current.createdAt < MINIMUM_REST_MS || (polymarketEntry && !snapshot))) return;
      await this.cancel(current, crossing ? (p.side === "BUY" ? "passive entry transitioning to marketable limit" : "passive exit transitioning to FAK") : "quote phase or external book changed");
      return;
    }
    if (Object.values(this.checkpoint!.children).some(c => working(c) && this.checkpoint!.parents[c.parentId]?.marketRef === p.marketRef)) return;
    if (this.heartbeatFailing) { this.refusals.refuse("heartbeat", "no new orders while the venue heartbeat is failing; resting orders expire on the venue"); return; }
    let size = this.normalize(this.remaining(p));
    if (p.side === "BUY") {
      if (!snapshot) return; // no new commitment while the account view is being retried
      const cash = snapshot.cash;
      const otherReserved = Object.values(this.checkpoint!.parents).filter(other => other.id !== p.id && active(other) && other.side === "BUY")
        .reduce((sum, other) => sum + this.reservation(other), 0);
      const unitCost = this.entryUnitCost(price, p.provenance);
      const cashUnitCost = unitCost * (polymarketEntry && crossing ? 1 + ENTRY_TAKER_FEE_ALLOWANCE : 1);
      size = this.normalize(Math.min(size, Math.max(0, p.budgetUsd - p.filledNotionalUsd - p.feeUsd) / unitCost, Math.max(0, cash - otherReserved) / cashUnitCost));
      // The crossing child is bounded by the target that passed capacity at admission; its
      // remainder rests as a maker, so the visible-depth participation cap does not apply.
      if (!(polymarketEntry && crossing)) {
        const cap = checkCapacity({ side: "BUY", desiredSize: size, refPrice: price, book: b, quote: m.quote, risk: this.d.config.risk, enforceMinimumNotional: false });
        if (!cap.ok) { await this.stopParent(p, "entry no longer passes volume or depth checks"); return; }
        size = this.normalize(cap.size);
      }
      if (size + EPS < m.minOrderSize) { await this.stopParent(p, "remaining entry is below venue minimum"); return; }
    } else {
      const balance = await this.rpc("token balance", () => this.d.adapter.tokenBalance!(this.d.account, p.tokenId, { refresh: true }));
      if (!Number.isFinite(balance) || balance < 0) throw new Error("invalid authenticated token balance");
      size = this.normalize(Math.min(size, balance));
      if (crossing && !p.urgent) {
        const depth = b.bids.filter(l => l.price + EPS >= price).reduce((sum, l) => sum + l.size, 0);
        size = this.normalize(Math.min(size, depth * this.d.config.risk.depthCapPct / 100, this.d.config.risk.maxOrderNotional / bid));
      }
    }
    if (!(size > EPS)) { await this.stopParent(p, crossing ? "exit has no executable size inside price bound" : "no free order size"); return; }
    if (!crossing && size + EPS < m.minOrderSize) { await this.stopParent(p, "order remainder is below venue minimum"); return; }
    if (polymarketEntry && crossing) {
      this.d.log.info("prediction entry crossing", { executionId: p.id, ask, cap: p.maximumPrice, price, size, windowEndsAt: p.crossingDeadlineAt });
    }
    await this.place(p, { marketRef: p.marketRef, tokenId: p.tokenId, conditionId: p.conditionId, outcome: p.outcome, side: p.side, size, limitPrice: price,
      tif: crossing ? (this.commodities || p.side === "SELL" ? "FAK" : "GTC") : "GTC", postOnly: !crossing,
      ...(this.commodities && !crossing ? { expiration: Math.ceil(Math.max(this.now() + 1000, p.deadlineAt) / 1000) } : {}),
      purpose: p.side === "BUY" ? "entry" : p.urgent ? "urgent-exit" : "normal-exit", clientId: "" }, m);
  }

  /** Order-state signature of a maker parent: any fill, cancellation, refusal or new child changes it. */
  private makerOrderState(p: Parent): string {
    const live = this.children(p).filter(working).map(child => `${child.id}:${child.status}:${child.observedMatched}:${child.confirmedSize}`);
    return `${p.filledSize}|${p.children.length}|${live.join(",")}`;
  }

  /** A maker parent is read at most every superviseEveryMs (never past 25s) unless its order changed or its deadline is near. */
  private makerDue(p: Parent & { makerEntry: MakerEntry }, state: string): boolean {
    const now = this.now();
    if (p.makerSupervisedAt === undefined || state !== p.makerOrderState || p.deadlineAt - now <= MAKER_DEADLINE_GUARD_MS) return true;
    return now - p.makerSupervisedAt >= Math.min(p.makerEntry.superviseEveryMs, MAKER_SUPERVISE_MAX_MS)
      || now - (p.lastValidatedBookAt ?? 0) >= MAKER_SUPERVISE_MAX_MS;
  }

  /**
   * The maker ladder (proper-bet). The bid joins the external best bid, steps up stepTicks
   * after stepEveryMs without a fill, follows a rising bid once it has rested repriceMinRestMs,
   * stays put when the bid falls, and never prices above min(ask − tick, qSide − floor). A bid
   * above that cap ends the entry. Each replacement is resized to the proper-bet target at its
   * price, which only shrinks. Every child is post-only GTC with the venue expiry at deadlineAt.
   */
  private async workMaker(p: Parent & { makerEntry: MakerEntry }, current: Child | undefined, supplied?: PredictionExecutionMarket, snapshot?: PortfolioSnapshot): Promise<void> {
    const terms = p.makerEntry;
    const now = this.now();
    if (now >= p.deadlineAt) { await this.stopParent(p, "maker entry deadline"); return; }
    if (this.remaining(p) <= EPS) { if (!current) this.finish(p, "completed"); return; }
    if (current?.status === "canceling" || current?.status === "unknown" || current?.status === "signed") {
      // A reprice cancel the venue did not take is sent again; cancel() keeps its own backoff.
      if (current.status === "canceling" && current.cancelAcceptedAt === undefined && current.notOpenAt === undefined) await this.cancel(current, "maker cancel retry");
      // The book stays validated while the order is in flight, so the stale-supervision cancel
      // fires only when the venue is unreadable. Nothing is repriced until the order settles.
      if (!supplied && now - (p.lastValidatedBookAt ?? 0) < MAKER_SUPERVISE_MAX_MS) return;
      const m = supplied ?? await this.rpc("execution market", () => this.d.adapter.executionMarket!(p.marketRef, p.outcome));
      this.validateMarket(m, p.marketRef, p.outcome, false, true);
      if (m.tokenId !== p.tokenId || m.conditionId !== p.conditionId) throw new Error("execution token identity changed");
      p.lastValidatedBookAt = Math.min(m.book.ts, m.observedAt);
      return;
    }
    const state = this.makerOrderState(p);
    if (!supplied && !this.makerDue(p, state)) return;
    const m = supplied ?? await this.rpc("execution market", () => this.d.adapter.executionMarket!(p.marketRef, p.outcome));
    this.validateMarket(m, p.marketRef, p.outcome, false, true);
    if (m.tokenId !== p.tokenId || m.conditionId !== p.conditionId) throw new Error("execution token identity changed");
    p.lastValidatedBookAt = Math.min(m.book.ts, m.observedAt);
    p.makerSupervisedAt = now; p.makerOrderState = state;
    const b = this.externalBook(m.book, m.tokenId);
    // Our own order may be the only bid, and the ask side may be empty.
    const bid = b.bids[0]?.price, ask = b.asks[0]?.price, tick = m.tickSize, lot = m.minOrderSize;
    p.makerAsk = ask;
    const q = p.qHeld;
    if (!probability(q)) { await this.stopParent(p, "no usable Q probability"); return; }
    const cap = floorTick(Math.min(entryCap(terms.take, q, terms.floor, tick, ask), p.maximumPrice), tick);
    p.makerCap = cap;
    if (!probability(cap)) { await this.stopParent(p, "maker cap is not a valid price"); return; }
    // The ladder would follow a bid above its cap; a resting order at the ask keeps its own price.
    if (!terms.take && bid !== undefined && bid > cap + EPS) { await this.stopParent(p, "bid above the gap-floor cap"); return; }
    if (current && current.intent.limitPrice > cap + EPS) { await this.cancel(current, "maker order rests above its cap"); return; }
    // A shortened deadline: the venue expiry of the resting order must not outlive it.
    if (current && (current.intent.expiration === undefined || current.intent.expiration * 1000 > p.deadlineAt)) { await this.cancel(current, "maker order expiry outlives its deadline"); return; }
    let price: number;
    if (terms.take) {
      // One order at the ask per parent: what it does not buy at once rests at its price until
      // the deadline. Once that order could have reached the venue, the parent ends with it.
      if (current) price = current.intent.limitPrice;
      else if (this.takePosted(p)) { this.finishParent(p); await this.save(); return; }
      else if (ask === undefined) { await this.save(); return; }
      else if (ceilTick(ask, tick) > cap + EPS) { await this.stopParent(p, "ask above the gap-floor cap"); return; }
      else price = ceilTick(ask, tick);
    } else {
      price = p.makerPrice ?? Math.min(bid ?? cap, cap);
      const lastMove = Math.max(p.makerLastStepAt ?? p.admittedAt, p.lastFillAt ?? 0);
      if (bid !== undefined && bid > price + EPS) {
        // Outbid: follow the bid once the order has rested; never step while outbid.
        if (!current || now - current.createdAt >= terms.repriceMinRestMs) { price = Math.min(bid, cap); p.makerLastStepAt = now; }
      } else if (now - lastMove >= terms.stepEveryMs) {
        // Unfilled for a full step interval: become the best bid one step higher.
        price = Math.min(price + terms.stepTicks * tick, cap); p.makerLastStepAt = now;
      }
    }
    price = floorTick(Math.min(price, cap), tick);
    p.makerPrice = price;
    if (!probability(price) || (!terms.take && ask !== undefined && price > ask - tick + EPS)) { await this.stopParent(p, "invalid bounded maker price"); return; }
    if (this.now() - m.book.ts > BOOK_AGE_MS) { await this.stopParent(p, "book expired during risk checks"); return; }
    const headroom = snapshot ? await this.entryHeadroom(p, m, snapshot) : Number.POSITIVE_INFINITY;
    if (current) {
      // Portfolio caps shrink a resting entry instead of stopping it.
      if (this.reservation(p) > headroom + EPS) {
        const allowed = p.filledSize + floorLot(headroom / this.reserveUnit(p), lot);
        if (allowed - p.filledSize + EPS < m.minOrderSize) { await this.stopParent(p, "parent commitment exceeds refreshed portfolio capacity"); return; }
        if (!await this.lowerMakerTarget(p, allowed, "maker order exceeds refreshed portfolio capacity")) return;
      }
      if (p.filledSize + Math.max(0, current.intent.size - current.confirmedSize) > p.targetSize + EPS) { await this.cancel(current, "maker order exceeds its target"); return; }
      if (Math.abs(current.intent.limitPrice - price) + EPS < tick) return;
      if (now - current.createdAt < Math.max(MINIMUM_REST_MS, terms.repriceMinRestMs)) return;
      p.makerLastRepriceAt = now;
      await this.cancel(current, "maker reprice");
      return;
    }
    if (Object.values(this.checkpoint!.children).some(c => working(c) && this.checkpoint!.parents[c.parentId]?.marketRef === p.marketRef)) return;
    if (this.heartbeatFailing) { this.refusals.refuse("heartbeat", "no new orders while the venue heartbeat is failing; resting orders expire on the venue"); return; }
    if (!snapshot) return; // no new commitment while the account view is being retried
    // Resize at the new price: the proper-bet target there, never more than before.
    p.targetSize = Math.max(p.filledSize, Math.min(p.targetSize, properBetShares(terms.scale, q, price, lot)));
    if (this.remaining(p) <= EPS) { this.finish(p, "completed"); return; }
    const unit = this.makerUnitCost(terms, price);
    const otherReserved = Object.values(this.checkpoint!.parents).filter(other => other.id !== p.id && active(other) && other.side === "BUY")
      .reduce((sum, other) => sum + this.reservation(other), 0);
    let size = floorLot(this.normalize(Math.min(this.remaining(p), Math.max(0, p.budgetUsd - p.filledNotionalUsd - p.feeUsd) / unit,
      Math.max(0, snapshot.cash - otherReserved) / unit, headroom / unit)), lot);
    const capacity = checkCapacity({ side: "BUY", desiredSize: size, refPrice: price, book: b, quote: m.quote, risk: this.d.config.risk, enforceMinimumNotional: false, restingMaker: true });
    if (!capacity.ok) { await this.stopParent(p, "entry no longer passes capacity checks"); return; }
    size = floorLot(this.normalize(capacity.size), lot);
    if (!(size > EPS) || size + EPS < m.minOrderSize) { await this.stopParent(p, "remaining entry is below venue minimum"); return; }
    // The parent commits only what rests; a cash- or cap-limited remainder is not kept in reserve.
    p.targetSize = p.filledSize + size;
    // The venue expiry never outlives the deadline; with under a second left the deadline ends the parent.
    const expiration = Math.floor(p.deadlineAt / 1000);
    if (expiration * 1000 <= now + 1000) return;
    await this.place(p, { marketRef: p.marketRef, tokenId: p.tokenId, conditionId: p.conditionId, outcome: p.outcome, side: "BUY", size, limitPrice: price,
      tif: "GTC", postOnly: !terms.take, expiration, purpose: "entry", clientId: "" }, m);
    const placed = this.checkpoint!.children[p.children[p.children.length - 1]!]!;
    if (placed.status === "rejected" && placed.errorStatus === 403) {
      await this.stopParent(p, `${VENUE_FORBIDDEN_REASON}: ${(placed.error ?? "").slice(0, 200)}`); return;
    }
    if (placed.status === "rejected") {
      p.makerRejections = (p.makerRejections ?? 0) + 1;
      if (p.makerRejections >= MAKER_MAX_REJECTIONS) { await this.stopParent(p, `venue refused the maker order ${p.makerRejections} times`); return; }
    } else p.makerRejections = 0;
    // A maker refusal is retried on a later supervised pass at a recomputed price, never in a tight
    // loop; an order at the ask the venue refused ends its parent on the next pass.
    p.makerSupervisedAt = this.now(); p.makerOrderState = this.makerOrderState(p);
    await this.save();
  }

  private async place(p: Parent, intent: OrderIntent, m: PredictionExecutionMarket): Promise<void> {
    const c = this.checkpoint!;
    const generation = this.safetyGeneration;
    const id = `${p.id}:child:${++c.sequence}`;
    intent.clientId = id;
    const child: Child = { id, parentId: p.id, intent, status: "reserved", createdAt: this.now(), observedMatched: 0, confirmedSize: 0, failedSize: 0 };
    c.children[id] = child; p.children.push(id);
    if (intent.tif === "FAK") p.fakSubmitted = true;
    if (!this.commodities && intent.side === "BUY" && !intent.postOnly) p.crossingAt = this.now();
    await this.save();
    let stoppedBeforePost = false;
    try {
      const ack = await this.rpc("order submission", () => this.d.adapter.placeOrderWithLifecycle!(this.d.account, intent, { onPrepared: async meta => {
        const horizon = intent.postOnly ? p.deadlineAt : this.commodities ? p.deadlineAt + KALSHI_CROSSING_WINDOW_MS : (p.crossingDeadlineAt ?? p.deadlineAt);
        if (this.paused || this.stopping || generation !== this.safetyGeneration || p.status !== "active" || this.d.sportsHold?.isHeld(p.marketRef) || this.now() - m.book.ts > BOOK_AGE_MS || (p.side === "BUY" && this.now() >= horizon)) {
          stoppedBeforePost = true; throw new Error("execution authorization or book expired before POST");
        }
        if (meta.tokenId !== p.tokenId || (meta.conditionId && meta.conditionId !== p.conditionId)) { stoppedBeforePost = true; throw new Error("prepared token identity mismatch"); }
        const signedPrice = meta.limitPrice ?? intent.limitPrice, signedSize = meta.size ?? intent.size;
        if (!probability(signedPrice) || !finitePositive(signedSize) || signedSize > intent.size + EPS || (intent.side === "BUY" ? signedPrice > intent.limitPrice + EPS : signedPrice + EPS < intent.limitPrice)) {
          stoppedBeforePost = true; throw new Error("prepared terms exceed authorized size or price");
        }
        child.intent = { ...intent, limitPrice: signedPrice, size: signedSize };
        child.preparedHash = meta.preparedHash; child.status = "signed"; await this.save();
        if (generation !== this.safetyGeneration || this.d.sportsHold?.isHeld(p.marketRef)) { stoppedBeforePost = true; throw new Error("execution halted before POST"); }
      } }), () => { this.safetyGeneration += 1; });
      child.venueId = ack.orderId;
      child.observedMatched = ack.filledSize ?? (ack.status === "filled" ? child.intent.size : 0);
      child.status = ack.status === "rejected" ? "rejected" : "open";
      if (!ack.orderId && child.status !== "rejected") throw new Error("venue acknowledgement omitted order id");
      if (ack.status === "canceled") { child.status = "canceling"; child.cancelRequestedAt = this.now(); }
      this.portfolio = undefined;
      await this.save();
      this.d.log.info("prediction order acknowledged", { executionId: p.id, orderId: child.venueId, side: p.side, outcome: p.outcome, size: child.intent.size, price: child.intent.limitPrice, postOnly: intent.postOnly });
      if (generation !== this.safetyGeneration || this.paused) await this.cancel(child, "acknowledgement arrived after stop");
    } catch (error) {
      const rejected = stoppedBeforePost || (error as { submissionRejected?: boolean })?.submissionRejected === true || !child.preparedHash;
      child.status = rejected ? "rejected" : "unknown";
      if (stoppedBeforePost || !child.preparedHash) child.notPosted = true;
      child.error = String(error);
      const status = (error as { status?: unknown })?.status;
      if (typeof status === "number") child.errorStatus = status;
      // An ambiguous POST reserves only this market until the venue shows whether it landed.
      if (!rejected) { child.unknownSince = this.now(); child.unknownPasses = 0; }
      await this.save();
      this.d.log.warn("prediction submission failed", { executionId: p.id, marketRef: p.marketRef, ambiguous: !rejected, error: String(error) });
    }
    if (working(child)) await this.heartbeat().catch(() => undefined);
  }

  /** Recheck portfolio caps without mistaking a delayed public position for free risk. */
  private async entryHeadroom(parent: Pick<Parent, "id" | "marketRef" | "sportsSignal" | "provenance">, market: PredictionExecutionMarket, snapshot: PortfolioSnapshot): Promise<number> {
    const c = this.checkpoint!;
    const { cash, positions } = snapshot;
    const exposure = new Map<string, number>();
    let positionValue = 0;
    for (const position of positions) {
      if (!(position.size > EPS)) continue;
      exposure.set(position.marketRef, (exposure.get(position.marketRef) ?? 0) + position.size * position.avgPrice);
      positionValue += positionMarketValue(position);
    }
    // Authenticated token balances supply inventory that the public position index has not caught up with.
    for (const [tokenId, quantity] of snapshot.tokenBalances) {
      const tracked = Object.values(c.parents).filter(candidate => candidate.tokenId === tokenId);
      const p = tracked.sort((a, b) => b.admittedAt - a.admittedAt)[0];
      if (!p) continue;
      const visible = positions.filter(position => position.tokenId === tokenId || (position.marketRef === p.marketRef && (position.outcome ?? position.side) === p.outcome));
      const invisible = Math.max(0, quantity - visible.reduce((sum, position) => sum + position.size, 0));
      if (invisible <= INVENTORY_DUST_SHARES + EPS) for (const candidate of tracked) candidate.inventoryObserved = true;
      const average = p.filledSize > 0 ? p.filledNotionalUsd / p.filledSize : visible[0]?.avgPrice ?? p.maximumPrice;
      exposure.set(p.marketRef, (exposure.get(p.marketRef) ?? 0) + invisible * average);
      positionValue += invisible * (p.tokenId === market.tokenId ? market.quote.mid : average);
    }
    let otherReserved = 0;
    for (const p of Object.values(c.parents).filter(p => p.id !== parent.id && active(p) && p.side === "BUY")) {
      const reserve = this.reservation(p);
      otherReserved += reserve;
      exposure.set(p.marketRef, (exposure.get(p.marketRef) ?? 0) + reserve);
    }
    const cfg = this.d.config.strategy.config;
    const mode = cfg.allocationMode ?? ("dailyBudgetUsd" in cfg || "positionBudgetPct" in cfg ? "daily-budget" : "portfolio-kelly");
    let headroom = Math.max(0, cash - otherReserved);
    const equity = cash + positionValue;
    if (parent.sportsSignal) {
      const capPct = Math.min(this.strategyNumber("marketCapPct", Infinity), SPORTS_POSITION_CAP_PCT);
      headroom = Math.min(headroom, Math.max(0, equity * capPct / 100 - (exposure.get(parent.marketRef) ?? 0)));
    }
    if (mode === "daily-budget") {
      const today = new Date(this.now()).toISOString().slice(0, 10);
      return Math.min(headroom, Math.max(0, this.strategyNumber("dailyBudgetUsd", 100) - (c.dailySpentUsd[today] ?? 0) - otherReserved));
    }
    if (this.commodities) {
      const asset = parent.provenance?.asset, direction = parent.provenance?.direction;
      const allowed = ["oil", "gold", "btc", "copper", "silver"];
      const theme = (a: string): string => ["oil", "copper"].includes(a) ? "cyclical" : "monetary";
      if (typeof asset !== "string" || !allowed.includes(asset) || typeof direction !== "string") return 0;
      let gross = 0, sameAsset = 0, sameTheme = 0, sameDirection = 0;
      for (const [ref, cost] of exposure) {
        if (cost <= EPS) continue;
        const identity = ref === parent.marketRef ? parent : Object.values(c.parents).find(p => p.marketRef === ref && p.provenance?.asset);
        const otherAsset = identity?.provenance?.asset, otherDirection = identity?.provenance?.direction;
        if (typeof otherAsset !== "string" || !allowed.includes(otherAsset) || typeof otherDirection !== "string") return 0;
        if (otherAsset === asset && ref !== parent.marketRef) return 0;
        gross += cost;
        if (otherAsset === asset) sameAsset += cost;
        if (theme(otherAsset) === theme(asset)) sameTheme += cost;
        if (otherDirection === direction) sameDirection += cost;
      }
      headroom = Math.min(headroom, equity * this.strategyNumber("grossCapPct", 10) / 100 - gross,
        equity * this.strategyNumber("assetCapPct", 2.5) / 100 - sameAsset,
        equity * this.strategyNumber("themeCapPct", 5) / 100 - sameTheme,
        equity * this.strategyNumber("directionCapPct", 6) / 100 - sameDirection);
    }
    const refs = [...new Set([parent.marketRef, ...[...exposure].filter(([, amount]) => amount > EPS).map(([ref]) => ref)])];
    // proper-bet isolates a failed event lookup: an unknown event refuses only the market being
    // sized, and any other held or reserved market counts as its own event.
    const isolate = this.properBet;
    const events = new Map(await Promise.all(refs.map(async ref => {
      const lookup = this.rpc("event identity", async () => this.d.adapter.eventRef?.(ref));
      return [ref, isolate ? await lookup.catch(() => undefined) : await lookup] as const;
    })));
    const event = events.get(parent.marketRef);
    if (!event) return 0;
    let eventExposure = 0;
    for (const [ref, amount] of exposure) {
      if (!(amount > EPS)) continue;
      const candidate = events.get(ref) ?? (isolate && this.d.adapter.eventRef ? `market:${ref}` : undefined);
      if (!candidate) return 0;
      if (candidate === event) eventExposure += amount;
    }
    const marketCapPct = cfg.marketCapPct === null ? Number.POSITIVE_INFINITY
      : this.strategyNumber("marketCapPct", this.commodities || this.legacySignalAllocation ? 2.5 : Number.POSITIVE_INFINITY);
    if (Number.isFinite(marketCapPct)) headroom = Math.min(headroom, Math.max(0, equity * marketCapPct / 100 - (exposure.get(parent.marketRef) ?? 0)));
    headroom = Math.min(headroom, Math.max(0, equity * this.strategyNumber("eventCapPct", this.properBet ? PROPER_BET_EVENT_CAP_PCT : 5) / 100 - eventExposure));
    return headroom;
  }

  private async reconcile(timeoutMs = SNAPSHOT_TIMEOUT_MS): Promise<void> {
    const c = await this.load();
    const oldest = Math.min(c.lastSettlementScanAt ?? c.initializedAt, ...Object.values(c.children).filter(working).map(child => child.createdAt),
      ...Object.values(c.settlements).filter(settlement => !["CONFIRMED", "FAILED"].includes(settlement.status)).map(settlement => settlement.ts));
    const scanStartedAt = this.now();
    const fills = await this.rpc("trade settlements", () => this.d.adapter.tradeSettlements!(this.d.account, Math.max(0, oldest - FILL_OVERLAP_MS)), undefined, timeoutMs);
    for (const fill of fills) this.applySettlement(fill);
    const orders = await this.rpc("open orders", () => this.d.adapter.openOrders(this.d.account), undefined, timeoutMs);
    const owned = new Set(Object.values(c.children).flatMap(child => child.venueId ? [child.venueId] : []));
    for (const child of Object.values(c.children).filter(child => child.status === "unknown")) await this.resolveUnknown(child, orders, fills, owned);
    this.noteUnownedOrders(orders, owned);
    await Promise.all(Object.values(c.children).filter(working).map(async child => {
      if (!child.venueId) return;
      try {
        await this.reconcileChild(child, orders);
        child.reconciliationError = undefined;
        child.reconciliationErrorSince = undefined;
        child.reconciliationTransient = undefined;
      } catch (error) {
        const message = String(error);
        if (child.reconciliationError !== message) this.d.log.warn("prediction order reconciliation pending", { orderId: child.venueId, error: message });
        child.reconciliationError = message;
        child.reconciliationErrorSince ??= this.now();
        child.reconciliationTransient = isTransientVenueError(error);
        this.resetTerminalObservations(child);
      }
    }));
    for (const p of Object.values(c.parents).filter(active)) {
      if (!this.children(p).some(working)) {
        if (p.status === "canceling" || p.filledSize + EPS >= p.targetSize || p.fakSubmitted
          || (takeEntry(p) ? this.takePosted(p) : p.crossingAt !== undefined)) this.finishParent(p);
      }
    }
    this.lastReconciledAt = scanStartedAt;
    c.lastSettlementScanAt = scanStartedAt;
    this.pruneMakerParents();
    await this.save();
    await this.alertConfirmedFills();
  }

  /**
   * Terminal maker parents (proper-bet), their children and settlements leave the checkpoint
   * three days after they end, once nothing of theirs can reappear in the fill scan. Parents of
   * other strategies are never pruned.
   */
  private pruneMakerParents(): void {
    const c = this.checkpoint!;
    const now = this.now();
    const unsettled = Object.values(c.settlements).filter(fill => !["CONFIRMED", "FAILED"].includes(fill.status));
    const windowStart = Math.min(c.lastSettlementScanAt ?? c.initializedAt, ...Object.values(c.children).filter(working).map(child => child.createdAt),
      ...unsettled.map(fill => fill.ts)) - FILL_OVERLAP_MS;
    for (const p of Object.values(c.parents)) {
      if (!maker(p) || active(p) || p.terminalAt === undefined || now - p.terminalAt < MAKER_PRUNE_AFTER_MS || p.terminalAt >= windowStart) continue;
      const childIds = new Set(p.children);
      if (p.children.some(id => c.children[id] && working(c.children[id]!))) continue;
      const settlements = Object.entries(c.settlements).filter(([, fill]) => childIds.has(fill.childId));
      if (settlements.some(([, fill]) => !["CONFIRMED", "FAILED"].includes(fill.status) || fill.ts >= windowStart
        || (this.d.alerter && fill.status === "CONFIRMED" && fill.alertedAt === undefined))) continue;
      for (const [id] of settlements) delete c.settlements[id];
      for (const id of childIds) delete c.children[id];
      delete c.parents[p.id];
    }
  }

  /** One bad settlement record pins its own order; it no longer aborts the pass for every market. */
  private applySettlement(fill: Fill): void {
    const c = this.checkpoint!;
    const child = Object.values(c.children).find(o => o.venueId === (fill.makerOrderId ?? fill.orderId));
    try { this.applyFill(fill); if (child) delete child.settlementError; }
    catch (error) {
      const message = String(error);
      if (!child) { this.refusals.refuse(`settlement:${fill.id}`, "prediction settlement could not be applied", { fillId: fill.id, error: message }); return; }
      if (child.settlementError !== message) this.d.log.warn("prediction settlement inconsistent with its order", { orderId: child.venueId, error: message });
      child.settlementError = message;
      this.resetTerminalObservations(child);
    }
  }

  /**
   * A signed POST whose answer was lost is resolved from what the venue shows: an unowned
   * order with the signed terms is adopted, an unowned settlement on the parent's token is
   * adopted, and an unchanged inventory after a short wait means the order never landed.
   * Only this market waits meanwhile.
   */
  private async resolveUnknown(child: Child, orders: Order[], fills: Fill[], owned: Set<string>): Promise<void> {
    const c = this.checkpoint!;
    const p = c.parents[child.parentId]!;
    const since = child.createdAt - 5_000;
    const adopt = (venueId: string, how: string): void => {
      child.venueId = venueId; child.status = "open"; owned.add(venueId);
      child.unknownSince = undefined; child.unknownPasses = undefined;
      this.refusals.resolve(`unknown:${child.id}`);
      this.d.log.info(`prediction submission adopted ${how}`, { executionId: p.id, orderId: venueId, marketRef: p.marketRef });
    };
    const order = orders.find(o => !owned.has(o.id) && o.tokenId === child.intent.tokenId && o.side === child.intent.side
      && Math.abs(o.price - child.intent.limitPrice) <= EPS && Math.abs(o.size - child.intent.size) <= .011 && (o.createdAt === undefined || o.createdAt >= since));
    if (order) { adopt(order.id, "from the venue's open orders"); child.observedMatched = Math.max(child.observedMatched, order.filledSize); return; }
    const settled = fills.find(f => { const id = f.makerOrderId ?? f.orderId; return id !== undefined && !owned.has(id) && f.tokenId === p.tokenId && f.side === p.side && f.ts >= since; });
    if (settled) {
      const venueId = (settled.makerOrderId ?? settled.orderId)!;
      adopt(venueId, "from a settlement");
      for (const fill of fills) if ((fill.makerOrderId ?? fill.orderId) === venueId) this.applySettlement(fill);
      return;
    }
    child.unknownPasses = (child.unknownPasses ?? 0) + 1;
    const unknownFor = this.now() - (child.unknownSince ?? child.createdAt);
    if (child.unknownPasses < 2 || unknownFor < AMBIGUOUS_RESOLVE_MS) return;
    let quantity: number;
    try { quantity = await this.rpc("ambiguous-order token balance", () => this.d.adapter.tokenBalance!(this.d.account, p.tokenId, { refresh: true })); }
    catch (error) { this.refusals.refuse(`unknown:${child.id}`, "ambiguous submission awaits an inventory read", { executionId: p.id, marketRef: p.marketRef, error: String(error) }); return; }
    const expected = p.priorMarketSize + (p.side === "BUY" ? 1 : -1) * p.filledSize;
    if (Number.isFinite(quantity) && Math.abs(quantity - expected) <= INVENTORY_DUST_SHARES + EPS) {
      child.status = "rejected"; child.error = "no order, settlement or inventory change observed after an ambiguous submission";
      this.refusals.resolve(`unknown:${child.id}`);
      this.d.log.info("prediction submission resolved as not placed", { executionId: p.id, marketRef: p.marketRef, unknownForMs: unknownFor });
      return;
    }
    if (unknownFor >= FILL_OVERLAP_MS) {
      child.status = "terminal"; child.error = "ambiguous submission released after the settlement window with unattributed inventory";
      this.refusals.resolve(`unknown:${child.id}`);
      this.d.log.warn("prediction submission released with unattributed inventory", { executionId: p.id, marketRef: p.marketRef, quantity, expected });
      return;
    }
    this.refusals.refuse(`unknown:${child.id}`, "ambiguous submission has unattributed inventory; awaiting settlement", { executionId: p.id, marketRef: p.marketRef, quantity, expected });
  }

  /** Orders this executor did not place (an operator's manual order, a lost receipt) pause entries in their market only. */
  private noteUnownedOrders(orders: Order[], owned: Set<string>): void {
    const unowned = orders.filter(order => !owned.has(order.id));
    const ids = new Set(unowned.map(order => order.id));
    for (const order of unowned) {
      if (!this.unownedOrderIds.has(order.id)) this.d.log.warn("unowned open order; entries in its market wait until it clears", { orderId: order.id, marketRef: order.marketRef, side: order.side, price: order.price, size: order.size });
    }
    for (const id of this.unownedOrderIds) if (!ids.has(id)) this.d.log.info("unowned open order cleared", { orderId: id });
    this.unownedOrderIds = ids;
    this.unownedMarkets = new Set(unowned.map(order => order.marketRef));
  }

  private resetTerminalObservations(child: Child): void {
    child.terminalFirstObservedAt = undefined;
    child.terminalObservedAt = undefined;
    child.terminalObservations = 0;
  }

  private observeTerminal(child: Child, waitMs: number, since = 0): boolean {
    const observedAt = this.now();
    child.terminalFirstObservedAt ??= observedAt;
    if (observedAt > (child.terminalObservedAt ?? 0)) {
      child.terminalObservedAt = observedAt;
      child.terminalObservations = (child.terminalObservations ?? 0) + 1;
    }
    return (child.terminalObservations ?? 0) >= 2 && observedAt - Math.max(since, child.terminalFirstObservedAt) >= waitMs;
  }

  private async reconcileChild(child: Child, orders: Order[]): Promise<void> {
      const listed = orders.some(candidate => candidate.id === child.venueId);
      // Confirmed settlement for the entire signed quantity is terminal even if
      // the venue has already discarded its order-detail record (notably FAKs).
      if (!listed && child.confirmedSize + EPS >= child.intent.size && !this.pendingSettlements(child)) {
        if (this.observeTerminal(child, 5000)) child.status = "terminal";
        return;
      }
      // A resting maker order listed with the same size and remaining quantity has not changed:
      // the authenticated resting list already proves it open, so its detail read is skipped.
      const resting = listed ? orders.find(candidate => candidate.id === child.venueId) : undefined;
      const parent = this.checkpoint!.parents[child.parentId];
      if (resting && parent && maker(parent) && Math.abs(resting.size - child.intent.size) <= .011
        && Number.isFinite(resting.filledSize) && Math.abs((resting.size - resting.filledSize) - (child.intent.size - child.observedMatched)) <= EPS) {
        child.cancelAcceptedAt = undefined; child.notOpenAt = undefined;
        this.resetTerminalObservations(child);
        return;
      }
      const order = await this.rpc("order state", () => this.d.adapter.executionOrder!(this.d.account, child.venueId!));
      if (listed || order?.status === "open" || order?.status === "unknown") {
        if (listed || order?.status === "open") { child.cancelAcceptedAt = undefined; child.notOpenAt = undefined; }
        this.resetTerminalObservations(child);
      }
      if (!order && (child.cancelAcceptedAt !== undefined || child.notOpenAt !== undefined) && !listed) {
        // A confirmed cancellation plus repeated absence can outlive the venue's
        // order-detail record. Keep the reservation for the full late-fill window
        // and reconcile every known match before releasing it.
        if (child.notOpenAt !== undefined && child.cancelAcceptedAt === undefined) {
          const parent = this.checkpoint!.parents[child.parentId]!;
          const quantity = await this.rpc("missing-order token balance", () => this.d.adapter.tokenBalance!(this.d.account, parent.tokenId, { refresh: true }));
          const expected = parent.priorMarketSize + (parent.side === "BUY" ? 1 : -1) * parent.filledSize;
          // A missing trade or external inventory change keeps this market
          // reserved. Never manufacture a fill from the inventory difference.
          if (!Number.isFinite(quantity) || Math.abs(quantity - expected) > INVENTORY_DUST_SHARES + EPS) {
            this.resetTerminalObservations(child);
            return;
          }
        }
        if (this.observeTerminal(child, FILL_OVERLAP_MS, child.cancelAcceptedAt ?? child.notOpenAt) &&
          child.confirmedSize + child.failedSize + EPS >= child.observedMatched &&
          !this.pendingSettlements(child)) child.status = "terminal";
        return;
      }
      if (!order || order.status === "unknown") return;
      if (order.orderId !== child.venueId || Math.abs(order.size - child.intent.size) > .011 || !Number.isFinite(order.matchedSize) || order.matchedSize < 0 || order.matchedSize > child.intent.size + EPS || !Number.isFinite(order.observedAt) || this.now() - order.observedAt > BOOK_AGE_MS || order.observedAt - this.now() > 1000) throw new Error(`invalid authoritative order state for ${child.id}`);
      child.observedMatched = Math.max(child.observedMatched, order.matchedSize);
      const terminal = ["matched", "canceled", "expired"].includes(order.status) && !listed;
      if (terminal && this.observeTerminal(child, 5000) && child.confirmedSize + child.failedSize + EPS >= child.observedMatched && !this.pendingSettlements(child)) child.status = "terminal";
  }

  /** Persist deduplication before best-effort delivery; notifications never block execution. */
  private async alertConfirmedFills(): Promise<void> {
    if (!this.d.alerter) return;
    const c = this.checkpoint!;
    const pending = Object.entries(c.settlements).filter(([, fill]) => fill.status === "CONFIRMED" && fill.alertedAt === undefined);
    if (!pending.length) return;
    for (const [, fill] of pending) fill.alertedAt = this.now();
    await this.save();
    for (const [settlementId, fill] of pending) {
      const child = c.children[fill.childId]!;
      const parent = c.parents[child.parentId]!;
      const held = this.portfolio?.positions.find(p => parent.tokenId !== undefined && p.tokenId === parent.tokenId)
        ?? this.portfolio?.positions.find(p => p.marketRef === parent.marketRef && (p.outcome ?? p.side) === parent.outcome);
      const pnl = parent.side === "SELL"
        ? closingPnl(parent.entryAvgPrice ?? held?.avgPrice, parent.outcome, fill.quantity, fill.price, fill.fee, "realized")
          ?? (typeof parent.provenance?.executablePnlPct === "number" ? { pct: parent.provenance.executablePnlPct, basis: "executable" as const } : undefined)
        : undefined;
      void this.rpc("fill notification", () => this.d.alerter!.send({
        kind: parent.side === "BUY" ? "entry" : "exit", botId: this.d.botId,
        message: `${parent.side === "BUY" ? "Entry" : "Exit"} filled: ${fill.quantity} ${parent.outcome} @ ${fill.price}`,
        data: { executionId: parent.id, orderId: child.venueId, settlementId, marketRef: parent.marketRef,
          feeUsd: fill.fee, maker: child.intent.postOnly === true, reason: parent.reason },
        at: new Date(Number.isFinite(fill.ts) ? fill.ts : this.now()).toISOString(),
        venue: this.d.adapter.id, strategy: this.d.config.strategy.id,
        market: { ref: parent.marketRef, ...(held?.label ? { title: held.label } : {}), outcome: parent.outcome,
          ...(this.d.adapter.id === "polymarket" ? { tokenId: parent.tokenId, conditionId: parent.conditionId } : {}) },
        trade: { side: parent.side, size: fill.quantity, price: fill.price, notionalUsd: fill.quantity * fill.price,
          ...(fill.fee !== undefined ? { feeUsd: fill.fee } : {}), ...(child.venueId ? { orderId: child.venueId } : {}),
          maker: child.intent.postOnly === true, positionSide: parent.outcome, filled: true },
        ...(pnl ? { pnl } : {}),
        ...(parent.reason ? { reason: parent.reason } : {}),
      })).catch(error => this.d.log.warn("prediction fill notification failed", { error: String(error) }));
    }
  }

  private pendingSettlements(child: Child): boolean {
    return Object.values(this.checkpoint!.settlements).some(s => s.childId === child.id && s.status !== "CONFIRMED" && s.status !== "FAILED");
  }

  private applyFill(fill: Fill): void {
    const c = this.checkpoint!;
    const child = Object.values(c.children).find(o => o.venueId === (fill.makerOrderId ?? fill.orderId));
    if (!child) return;
    const parent = c.parents[child.parentId]!;
    const quantity = fill.matchedAmountDelta ?? fill.size;
    if (!fill.id || !finitePositive(quantity) || !probability(fill.price) || !Number.isFinite(fill.fee ?? 0) || (fill.fee ?? 0) < 0 || fill.tokenId !== parent.tokenId || fill.side !== parent.side || fill.outcome !== parent.outcome || (fill.conditionId && fill.conditionId !== parent.conditionId)) throw new Error(`invalid settlement terms for ${child.id}`);
    const status = fill.settlementStatus ?? "CONFIRMED";
    const settlementId = `${fill.id}:${child.venueId}`;
    const previous = c.settlements[settlementId];
    if (previous && (previous.childId !== child.id || Math.abs(previous.quantity - quantity) > EPS || Math.abs(previous.price - fill.price) > EPS)) throw new Error(`settlement identity changed for ${fill.id}`);
    if (previous?.status === "CONFIRMED") return;
    if (previous?.status === "FAILED") { if (status !== "FAILED") throw new Error(`failed settlement changed for ${fill.id}`); return; }
    c.settlements[settlementId] = { childId: child.id, quantity, price: fill.price, fee: fill.fee ?? 0, ts: fill.ts, status };
    const childSettlements = Object.values(c.settlements).filter(s => s.childId === child.id);
    const observed = childSettlements.reduce((sum, s) => sum + s.quantity, 0);
    if (observed > child.intent.size + EPS) throw new Error(`settlements exceed child order ${child.id}`);
    child.observedMatched = Math.max(child.observedMatched, observed);
    if (status === "FAILED") { child.failedSize += quantity; return; }
    if (status !== "CONFIRMED") return;
    child.confirmedSize += quantity;
    parent.filledSize += quantity;
    parent.filledNotionalUsd += quantity * fill.price;
    parent.feeUsd += fill.fee ?? 0;
    parent.firstFillAt = Math.min(parent.firstFillAt ?? fill.ts, fill.ts);
    parent.lastFillAt = Math.max(parent.lastFillAt ?? fill.ts, fill.ts);
    parent.inventoryObserved = false;
    this.portfolio = undefined;
    this.d.adapter.invalidateTokenBalance?.(parent.tokenId);
    if (parent.filledSize > parent.targetSize + EPS) throw new Error(`fills exceed parent target ${parent.id}`);
    if (parent.side === "BUY") {
      const day = new Date(fill.ts).toISOString().slice(0, 10);
      c.dailySpentUsd[day] = (c.dailySpentUsd[day] ?? 0) + quantity * fill.price + (fill.fee ?? 0);
    }
    const pnl = parent.side === "SELL" ? closingPnl(parent.entryAvgPrice, parent.outcome, quantity, fill.price, fill.fee, "realized") : undefined;
    this.d.log.info("prediction fill confirmed", { executionId: parent.id, orderId: child.venueId, side: parent.side, size: quantity, price: fill.price, fee: fill.fee ?? 0,
      ...(parent.entryAvgPrice !== undefined ? { entryAvgPrice: parent.entryAvgPrice } : {}), ...(pnl ? { pnlUsd: pnl.usd, pnlPct: pnl.pct } : {}) });
  }

  private async cancel(child: Child, reason: string): Promise<void> {
    if (!working(child)) return;
    // Reconciliation clears this acknowledgement if the order is observed live.
    if (child.cancelAcceptedAt !== undefined || child.notOpenAt !== undefined || child.confirmedSize + EPS >= child.intent.size || child.observedMatched + EPS >= child.intent.size) return;
    if (child.nextCancelAt !== undefined && this.now() < child.nextCancelAt) return;
    if (child.status === "reserved") { child.status = "rejected"; child.notPosted = true; await this.save(); return; }
    if (child.status !== "unknown") child.status = "canceling";
    child.cancelRequestedAt ??= this.now();
    await this.save();
    if (!child.venueId) return;
    try {
      const result = await this.rpc("order cancellation", () => this.d.adapter.cancelOrderChecked!(this.d.account, child.venueId!));
      this.recordCancellation(child, result);
      this.d.log.info("prediction cancellation requested", { executionId: child.parentId, orderId: child.venueId, reason, confirmed: result.status === "canceled", ...(result.notOpen ? { notOpen: true } : {}) });
    } catch (error) { child.error = String(error); child.cancelFailures = (child.cancelFailures ?? 0) + 1; this.d.log.warn("prediction cancellation remains pending", { orderId: child.venueId, error: String(error) }); }
    if (child.cancelFailures) child.nextCancelAt = this.now() + Math.min(60_000, 5000 * 2 ** Math.min(child.cancelFailures - 1, 4));
    await this.save();
  }

  private recordCancellation(child: Child, result: PredictionCancellationResult): void {
    if (result.status === "canceled") { child.cancelFailures = 0; child.cancelAcceptedAt = this.now(); child.nextCancelAt = undefined; }
    else if (result.notOpen) { child.cancelFailures = 0; child.notOpenAt ??= this.now(); child.nextCancelAt = undefined; child.error = result.reason; }
    else {
      child.error = result.reason ?? "venue did not cancel order";
      child.cancelFailures = (child.cancelFailures ?? 0) + 1;
      child.nextCancelAt = this.now() + Math.min(60_000, 5000 * 2 ** Math.min(child.cancelFailures - 1, 4));
    }
  }

  private async stopParent(parent: Parent, reason: string): Promise<void> {
    if (!active(parent)) return;
    parent.status = "canceling";
    parent.cancelReason = reason;
    await this.save();
    for (const child of this.children(parent).filter(working)) await this.cancel(child, reason);
    if (!this.children(parent).some(working)) this.finishParent(parent);
    await this.save();
  }

  private finish(p: Parent, status: "completed" | "canceled"): void { p.status = status; p.terminalAt ??= this.now(); }
  /** A parent that crossed is complete once nothing tradable remains; otherwise it ends as canceled-with-partial. */
  private finishParent(p: Parent): void {
    const remaining = this.remaining(p);
    const untradable = p.crossingAt !== undefined && p.minOrderSize !== undefined && remaining + EPS < p.minOrderSize;
    const status = remaining <= EPS || untradable ? "completed" : "canceled";
    this.finish(p, status);
    if (p.crossingAt !== undefined) this.d.log.info("prediction entry crossing finished", { executionId: p.id, filledSize: p.filledSize, remaining, status });
  }
  cancelMarket(marketRef: string, reason: string): Promise<void> {
    this.safetyGeneration += 1;
    return this.serial(async () => { const c = await this.load(); delete c.queuedExits[marketRef]; for (const p of Object.values(c.parents).filter(p => active(p) && p.marketRef === marketRef)) await this.stopParent(p, reason); });
  }

  cancelAll(reason = "execution stopped"): Promise<void> {
    this.operatorPaused = true; this.paused = true; this.safetyGeneration += 1;
    return this.serial(async () => { const c = await this.load(); c.queuedExits = {}; for (const p of Object.values(c.parents).filter(active)) await this.stopParent(p, reason); await this.reconcile(); });
  }

  /** Permanent, synchronous admission latch used before the runtime drains a slow tick. */
  beginShutdown(): Promise<void> {
    this.stopping = true;
    this.paused = true;
    this.safetyGeneration += 1;
    return this.cancelAll("runtime shutting down");
  }

  /** Operator resume clears the pause; order state is resolved by ordinary reconciliation. */
  resume(): Promise<void> {
    return this.serial(async () => {
      if (this.stopping) throw new Error("prediction execution is shutting down");
      await this.load();
      this.operatorPaused = false;
      this.paused = false;
      try { await this.reconcile(COLD_START_TIMEOUT_MS); }
      catch (error) {
        if (!isTransientVenueError(error)) throw error;
        this.defer("reconcile", error);
      }
      await this.save();
    });
  }

  /** Independent safety lane: never queues a heartbeat behind slow strategy or venue reads. */
  async heartbeat(): Promise<boolean> {
    const c = await this.load();
    // With nothing resting there is nothing to renew, except to learn that a failing venue heartbeat has recovered.
    if (!Object.values(c.children).some(working) && !this.heartbeatFailing) return false;
    if (this.heartbeatPending) return this.heartbeatPending;
    const pending = (async () => {
      const resting = Object.values(c.children).filter(child => working(child) && child.intent.tif === "GTC" &&
        child.confirmedSize + EPS < child.intent.size && child.observedMatched + EPS < child.intent.size &&
        child.cancelAcceptedAt === undefined && child.notOpenAt === undefined &&
        (child.nextCancelAt === undefined || this.now() >= child.nextCancelAt));
      // A post-only child expires at the maker deadline; a crossing remainder at the end of its window.
      const horizon = (child: Child): number => {
        const parent = c.parents[child.parentId]!;
        return child.intent.postOnly ? parent.deadlineAt : (parent.crossingDeadlineAt ?? parent.deadlineAt);
      };
      const expired = resting.filter(child => this.now() >= horizon(child));
      if (expired.length) {
        // Ordinary deadlines cancel immediately without turning a scheduled expiry
        // into a permanent account halt. Suppress this beat until cancellation is known.
        this.safetyGeneration += 1;
        const results = await Promise.all(expired.map(async child => ({ child, result: child.venueId
          ? await this.rpc("deadline cancellation", () => this.d.adapter.cancelOrderChecked!(this.d.account, child.venueId!)) : undefined })));
        void this.serial(async () => {
          for (const { child, result } of results) {
            const parent = c.parents[child.parentId]!;
            // A maker child expiring with a crossing window ahead is only canceled; the supervise lane crosses.
            if (parent.side === "BUY" && !this.commodities && this.now() >= (this.crossingClosesAt(parent) ?? parent.deadlineAt)) {
              parent.status = "canceling"; parent.cancelReason = parent.crossingDeadlineAt === undefined ? "entry deadline" : "entry crossing window expired";
            }
            if (working(child) && child.venueId) {
              child.status = "canceling"; child.cancelRequestedAt ??= this.now();
              if (result) this.recordCancellation(child, result);
            }
          }
          await this.save();
        }).catch(error => this.d.log.error("prediction deadline persistence failed", { error: String(error) }));
        return false;
      }
      const stale = resting.filter(child => {
        const parent = c.parents[child.parentId]!;
        return this.now() - Math.max(parent.lastValidatedBookAt ?? child.createdAt, this.startedAt) > SUPERVISION_STALE_MS
          || this.now() - Math.max(this.lastReconciledAt ?? child.createdAt, this.startedAt) > SUPERVISION_STALE_MS;
      });
      if (stale.length) {
        // The venue has been unreadable for a minute: cancel what rests, per parent, without
        // latching an account halt. A failed cancellation leaves the dead-man's switch to expire.
        this.safetyGeneration += 1;
        const results = await Promise.all(stale.map(async child => ({ child, result: child.venueId
          ? await this.rpc("stale cancellation", () => this.d.adapter.cancelOrderChecked!(this.d.account, child.venueId!)).catch((error: unknown) => { child.error = String(error); return undefined; })
          : undefined })));
        this.d.log.warn("prediction supervision stale; canceling resting orders without halting the account", {
          orderIds: stale.map(child => child.venueId), staleForMs: SUPERVISION_STALE_MS });
        void this.serial(async () => {
          for (const { child, result } of results) {
            const parent = c.parents[child.parentId]!;
            if (active(parent)) { parent.status = "canceling"; parent.cancelReason = "supervision stale for more than 60 seconds"; }
            if (working(child) && child.venueId) {
              child.status = "canceling"; child.cancelRequestedAt ??= this.now();
              if (result) this.recordCancellation(child, result);
            }
          }
          await this.save();
        }).catch(error => this.d.log.error("prediction stale-supervision persistence failed", { error: String(error) }));
        return false;
      }
      if (this.d.adapter.heartbeat) await this.rpc("prediction heartbeat", () => this.d.adapter.heartbeat!(this.d.account));
      if (this.heartbeatFailing) { this.heartbeatFailing = false; this.refusals.resolve("heartbeat", "venue heartbeat recovered; new orders resume"); }
      return true;
    })().catch(error => {
      // The venue's dead-man switch cancels resting orders if renewals lapse, and reconciliation
      // observes that per order. New orders wait for a successful renewal; nothing is halted.
      const now = this.now();
      this.heartbeatFailing = true;
      if (now - this.heartbeatFailureLoggedAt >= DEFER_LOG_INTERVAL_MS) {
        this.heartbeatFailureLoggedAt = now;
        this.d.log.warn("prediction heartbeat failed; resting orders expire on the venue if renewals keep failing", { error: String(error) });
      }
      throw error;
    }).finally(() => { this.heartbeatPending = undefined; });
    this.heartbeatPending = pending;
    return pending;
  }

  snapshot(): Promise<PredictionExecutionSnapshot> {
    return this.serial(async () => {
      const c = await this.load();
      const parents = Object.values(c.parents).map((p): PredictionExecutionParentSummary => {
        const remaining = this.remaining(p);
        const { targetSize: _target, maximumPrice: _max, minimumPrice: _min, budgetUsd: _budget, minimumEdge: _edge, sportsSignal: _sports, minimumNotional: _minimum,
          children: _children, lastExitDecision: _decision, lastExitEvaluationAt: _evaluated, fakSubmitted: _fak, crossingAt: _crossing, crossingOpenedAt: _opened, minOrderSize: _minSize,
          inventoryObserved: _inventory, lastValidatedBookAt: _bookTime, makerEntry: _maker, makerTick: _tick, makerAsk: _ask, makerLastStepAt: _step, makerLastRepriceAt: _reprice,
          makerSupervisedAt: _supervised, makerOrderState: _orderState, makerRejections: _rejections, ...summary } = p;
        return { ...summary, remainingSize: remaining, reservedNotionalUsd: active(p) && p.side === "BUY" ? this.reservation(p) : 0,
          reservedSize: active(p) && p.side === "SELL" ? remaining : 0, childOrderIds: this.children(p).flatMap(child => child.venueId ? [child.venueId] : []),
          metrics: derivePredictionExecutionMetrics({ targetSize: p.targetSize, side: p.side, arrivalBid: p.arrivalBid, arrivalAsk: p.arrivalAsk,
            admittedAt: p.admittedAt, terminalAt: p.terminalAt,
            children: this.children(p).map(child => ({ postOnly: child.intent.postOnly === true, createdAt: child.createdAt, cancelRequestedAt: child.cancelRequestedAt })),
            fills: Object.values(c.settlements).filter(fill => fill.status === "CONFIRMED" && c.children[fill.childId]?.parentId === p.id)
              .map(fill => ({ size: fill.quantity, price: fill.price, fee: fill.fee, ts: fill.ts, postOnly: c.children[fill.childId]!.intent.postOnly === true })),
          }) };
      });
      const deferral = this.deferral;
      const reconcilingMarkets = [...new Set(Object.values(c.children).filter(child => child.status === "unknown").map(child => c.parents[child.parentId]!.marketRef))];
      return structuredClone({ parents, blocked: this.operatorPaused, queuedExitCount: Object.keys(c.queuedExits).length,
        unsettledFillCount: Object.values(c.settlements).filter(fill => !["CONFIRMED", "FAILED"].includes(fill.status)).length,
        ...(this.operatorPaused ? { haltReason: "operator pause" } : {}),
        ...(reconcilingMarkets.length ? { reconcilingMarkets } : {}), ...(this.unownedMarkets.size ? { unownedMarkets: [...this.unownedMarkets] } : {}),
        ...(c.refreshedAt ? { refreshedAt: c.refreshedAt } : {}), entryCooldowns: c.entryCooldowns, dailySpentUsd: c.dailySpentUsd,
        ...(deferral ? { supervision: { deferredSince: deferral.since, until: deferral.until, stage: deferral.stage, reason: deferral.reason } } : {}) });
    });
  }
}
