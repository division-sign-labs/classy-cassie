// strategies/proper-bet/src/index.ts
// proper-bet (Kalshi): when Q differs from the Kalshi price, buy 2·k·(Q − price) shares on the
// side Q thinks is cheap, measured at the entry price: that side's best ask by default
// (order.entryAt "ask"), its best bid for "bid". Enter once at the first qualifying forecast
// and hold to settlement; this strategy never emits exits.
//
// Each tick:
//   1. Read new committed forecasts from the runtime's forecast feed since the cursor
//      (ctx.signals.allForecasts: the Quotient API, or the graph for a bot with no key);
//      drop off-record forecasters/reasons and closed markets.
//   2. Keep configured /accuracy topics; sports must be in sportsSeries, commodities in
//      commoditySeries.
//   3. Keep markets that start within maxDaysToStart (sports kickoff, else close) and are
//      before their order cutoff.
//   4. The latest such forecast is the market's current Q (memory: candidates). A newer
//      forecast that puts the market past its cutoff, beyond the window, inside the commodity
//      minHoursToClose, or closed drops the candidate and stops any working entry admitted
//      on older information; so does reaching the candidate's cutoff (memory: stops).
//   5. Market state from positions and the executor snapshot: a fill anywhere makes the market
//      done for good; one bet per sports event; at most maxRungsPerEvent per commodity event.
//   6. A working entry that sees a newer forecast is canceled when the gap at its price falls
//      under the floor or its cutoff is under a minute away, else re-emitted as a Q update
//      (provenance.qUpdateFor = parent id) with the new Q and the deadline
//      min(admitted deadline, new cutoff). The executor recomputes the cap from the new Q and
//      may only lower the size. A Q update counts as delivered only when the executor
//      acknowledges it with that parent's id (memory: qSent); otherwise the next tick resends.
//   7. Every other candidate is qualified at most once per 5 minutes against one batched
//      marketStats read, then the side's book: gap, liquidity gate, sizing, caps, and an
//      `enter` carrying provenance.makerEntry for the executor: take = true buys at the ask
//      with one limit order; take = false works the post-only ladder from the bid.

import {
  MakerEntrySchema,
  KALSHI_TAKER_FEE_RATE,
  PROPER_BET_STRATEGY_ID,
  VENUE_FORBIDDEN_REASON,
  parseMakerEntry,
  properBetShares,
  type Action,
  type GraphForecast,
  type GraphForecastQuery,
  type MakerEntry,
  type MarketStats,
  type PredictionExecutionMarket,
  type PredictionExecutionParentSummary,
  type Strategy,
  type StrategyActionResult,
  type StrategyContext,
} from "@quotient-forecasting/cassie-core";
import { MEMORY_KEYS, ProperBetConfigSchema, type LiquidityProfile, type ProperBetConfig } from "./schema.js";
import { topicOf, type TopicKey } from "./topic.js";
import { bookGate, pickSide, qualifies, quoteGate, round6, type EntryAt } from "./liquidity.js";
import { KALSHI_MAKER_FEE_RATE, entryNotional, lotStepFor, makerFeeRateFor, scaleFor, sharesWithinUsd, takerFeeRateFor, targetShares } from "./sizing.js";

export * from "./schema.js";
export * from "./topic.js";
export * from "./liquidity.js";
export * from "./sizing.js";

const EPS = 1e-9;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** First boot reads back this far. */
export const CURSOR_READBACK_MS = 24 * HOUR;
/** Seen forecast ids are forgotten after this long (longer than the read-back). */
export const SEEN_TTL_MS = 30 * HOUR;
/** A market is qualified against live prices at most this often. */
export const REEVALUATE_MS = 5 * MINUTE;
/** An emitted entry holds its slot this long while the executor snapshot catches up. */
export const PENDING_ENTRY_TTL_MS = 15 * MINUTE;
/** An entry whose deadline is closer than this is not placed. */
export const MIN_ENTRY_LIFETIME_MS = 60_000;
export const SUPERVISE_EVERY_MS = 20_000;
const DONE_TTL_AFTER_CUTOFF_MS = 7 * DAY;
const DONE_TTL_MS = 60 * DAY;
const OPEN_STATUSES = new Set(["active", "open"]);
const CASH_ASSETS = new Set(["USD", "USDC", "pUSD"]);

/** The latest qualifying-window forecast for a market: its current Q. */
export interface Candidate {
  forecastId: string;
  probYes: number;
  availableAt: number;
  eventRef: string;
  series: string;
  topic: TopicKey;
  /** In commoditySeries: commodity liquidity profile, rung limit, minHoursToClose. */
  commodity: boolean;
  kickoffAt?: number;
  closesAt?: number;
  /** No order may work past this: kickoff − stopBeforeKickoffSec, or close − stopBeforeCloseMin. */
  cutoffAt: number;
}

interface DoneRecord {
  at: number;
  eventRef: string;
  topic?: TopicKey;
  cutoffAt?: number;
  // Old checkpoints used the same untyped record for fills and refusals.
  kind?: "filled" | "forbidden" | "permission";
  deniedAt?: number;
}

interface PendingEntry {
  placedAt: number;
  side: "YES" | "NO";
  eventRef: string;
  topic: TopicKey;
  series: string;
  /** shares × price, for the caps. */
  costUsd: number;
  /** Reserved USD including the maker fee, for cash. */
  notional: number;
  forecastId: string;
}

/**
 * Working entries on a market that must stop: a newer forecast took the market out of the
 * universe, or the candidate reached its cutoff. Kept until no matching parent is active, so
 * a cancel that did not take is sent again.
 */
interface Stop {
  /** Tick time it was recorded; parents admitted later are not affected. */
  at: number;
  /** Only parents whose Q (provenance.qTs) is no newer than this stop; absent = every parent. */
  qBefore?: number;
  reason: string;
  forecastId?: string;
}

interface Memory {
  cursor: number;
  seen: Record<string, number>;
  candidates: Record<string, Candidate>;
  done: Record<string, DoneRecord>;
  lastEvaluatedAt: Record<string, number>;
  pending: Record<string, PendingEntry>;
  /** Parent id → the last forecast id the executor acknowledged as a Q update for it. */
  qSent: Record<string, string>;
  /** Market → working entries to stop. */
  stops: Record<string, Stop>;
}

/** Newer-forecast skips that take a market out of the universe (as opposed to filters). */
const ENDING_SKIPS = new Set(["past-cutoff", "closed"]);
/** Entry-only filters: they stop new entries, but a working entry still takes the newer Q. */
const ENTRY_ONLY_SKIPS = new Set(["beyond-window", "near-close"]);

/** The executor's parent summary; makerPrice/makerCap arrive with the maker ladder. */
type Parent = PredictionExecutionParentSummary & { makerPrice?: number; makerCap?: number };

interface Screened {
  ref: string;
  cand: Candidate;
  stats: MarketStats & { yesBid: number; yesAsk: number; volume24h: number };
  side: "YES" | "NO";
  qSide: number;
  price: number;
  gap: number;
  profile: LiquidityProfile;
}

interface Qualified extends Screened {
  shares: number;
  lotStep: number;
  tickSize: number;
  minOrderSize: number;
}

type EnterAction = Extract<Action, { kind: "enter" }>;

export class ProperBetStrategy implements Strategy {
  readonly id = PROPER_BET_STRATEGY_ID;
  private readonly feeCache = new Map<string, number>();
  private readonly warned = new Set<string>();

  async tick(ctx: StrategyContext): Promise<Action[]> {
    const cfg = ProperBetConfigSchema.parse(ctx.config ?? {});
    if (ctx.venueId !== "kalshi") throw new Error(`proper-bet runs on Kalshi; bot venue is "${ctx.venueId}"`);
    const read = ctx.signals.allForecasts?.bind(ctx.signals);
    if (!read) {
      this.warnOnce(ctx, "no-feed", "proper-bet needs a forecast feed (signals.allForecasts): a Quotient API key, or graph credentials; no entries until one is configured");
      return [];
    }
    const now = ctx.now();
    const mem = await this.load(ctx, now);
    await this.ingest(ctx, cfg, mem, read, now);
    this.prune(ctx, cfg, mem, now);

    const actions: Action[] = [];
    const stopped = this.stopWorkingEntries(ctx, cfg, mem, actions);
    actions.push(...this.updateWorkingEntries(ctx, cfg, mem, now, stopped));
    actions.push(...(await this.admit(ctx, cfg, mem, now)));
    await this.save(ctx, mem);
    return cfg.dryRun ? [] : actions;
  }

  async onActionResult(ctx: StrategyContext, action: Action, result: StrategyActionResult): Promise<void> {
    if (action.kind !== "enter") return;
    const qUpdateFor = stringOf(action.provenance?.qUpdateFor);
    if (qUpdateFor !== undefined) {
      // A Q update is delivered only when the executor answers with that parent's id. Anything
      // else (a refusal, or another parent) leaves it unsent, so the next tick resends it while
      // the parent is active. A thrown admission never reaches here and is resent the same way.
      const forecastId = stringOf(action.provenance?.forecastId);
      const qSent = (await ctx.memory.get<Record<string, string>>(MEMORY_KEYS.qSent)) ?? {};
      if (result.executionId === qUpdateFor && forecastId !== undefined) qSent[qUpdateFor] = forecastId;
      else delete qSent[qUpdateFor];
      await ctx.memory.set(MEMORY_KEYS.qSent, qSent);
      return;
    }
    // Admission returns placed:false with an executionId while the parent works; only an
    // outright refusal (no executionId) frees the slot.
    if (result.placed || result.executionId) return;
    const pending = (await ctx.memory.get<Record<string, PendingEntry>>(MEMORY_KEYS.pendingEntries)) ?? {};
    if (!pending[action.marketRef]) return;
    delete pending[action.marketRef];
    await ctx.memory.set(MEMORY_KEYS.pendingEntries, pending);
  }

  // -------------------------------------------------------------------------
  // 1-4. Forecast ingest
  // -------------------------------------------------------------------------

  private async ingest(ctx: StrategyContext, cfg: ProperBetConfig, mem: Memory, read: (q: GraphForecastQuery) => Promise<GraphForecast[]>, now: number): Promise<void> {
    let rows: GraphForecast[] = [];
    try {
      rows = await read({ sinceMs: mem.cursor });
    } catch (err) {
      ctx.log.warn(`graph forecast feed failed: ${(err as Error).message}`);
      return;
    }
    if (rows.length === 0) return;
    const filters = forecastFilters(cfg);
    const skipped: Record<string, number> = {};
    let added = 0;
    let dropped = 0;
    let cursor = mem.cursor;
    for (const f of [...rows].sort((a, b) => a.availableAt - b.availableAt)) {
      if (typeof f.forecastId !== "string" || !Number.isFinite(f.availableAt)) continue;
      if (mem.seen[f.forecastId] !== undefined) continue;
      mem.seen[f.forecastId] = f.availableAt;
      cursor = Math.max(cursor, f.availableAt);
      let result = classifyForecast(f, cfg, now, filters);
      if (typeof result === "string" && ENTRY_ONLY_SKIPS.has(result) && hasActiveParent(ctx, f.marketRef)) {
        skipped[result] = (skipped[result] ?? 0) + 1;
        result = classifyForecast(f, cfg, now, filters, false);
      }
      if (typeof result === "string") {
        skipped[result] = (skipped[result] ?? 0) + 1;
        if (ENDING_SKIPS.has(result) && this.endMarket(ctx, mem, f, result, now)) dropped += 1;
        continue;
      }
      const cur = mem.candidates[f.marketRef];
      if (!cur || result.availableAt >= cur.availableAt) {
        mem.candidates[f.marketRef] = result;
        added += 1;
        // A newer forecast back inside the universe supersedes an earlier stop.
        const stop = mem.stops[f.marketRef];
        if (stop?.qBefore !== undefined && result.availableAt > stop.qBefore) delete mem.stops[f.marketRef];
      }
    }
    mem.cursor = cursor;
    const summary = `forecasts: ${rows.length} read, ${added} candidate update(s), ${dropped} dropped, ${Object.keys(mem.candidates).length} candidates` +
      (Object.keys(skipped).length ? `; skipped ${JSON.stringify(skipped)}` : "");
    if (added > 0 || dropped > 0) ctx.log.info(summary);
    else ctx.log.debug(summary);
  }

  /**
   * A forecast no older than the market's current Q says the market is past its cutoff or
   * closed: the stale candidate goes, and any working entry admitted on older information
   * stops. Returns whether a candidate was dropped.
   */
  private endMarket(ctx: StrategyContext, mem: Memory, f: GraphForecast, why: string, now: number): boolean {
    const ref = f.marketRef;
    if (typeof ref !== "string" || ref === "") return false;
    const cur = mem.candidates[ref];
    if (cur && f.availableAt < cur.availableAt) return false;
    delete mem.candidates[ref];
    delete mem.lastEvaluatedAt[ref];
    this.recordStop(ctx, mem, ref, { at: now, qBefore: f.availableAt, reason: `newer forecast ${f.forecastId}: ${why}`, forecastId: f.forecastId });
    return cur !== undefined;
  }

  /** Record a stop only while a parent it would cancel is working. */
  private recordStop(ctx: StrategyContext, mem: Memory, ref: string, stop: Stop): void {
    if (parentsOf(ctx).some((p) => stopsParent(p, ref, stop))) mem.stops[ref] = stop;
  }

  private prune(ctx: StrategyContext, cfg: ProperBetConfig, mem: Memory, now: number): void {
    for (const [id, at] of Object.entries(mem.seen)) if (now - at > SEEN_TTL_MS) delete mem.seen[id];
    // Cached forecasts survive a deployment. Apply the current sports list even
    // when the feed has stopped sending the removed league entirely.
    const sports = upperSet(cfg.sportsSeries);
    const allowedSport = (ref: string) => cfg.topics.includes("sports") && sports.has(tickerSeries(ref));
    for (const [ref, c] of Object.entries(mem.candidates)) {
      if (c.topic === "sports" && !allowedSport(ref)) {
        delete mem.candidates[ref];
        delete mem.lastEvaluatedAt[ref];
        this.recordStop(ctx, mem, ref, { at: now, reason: "sports series disabled", forecastId: c.forecastId });
        continue;
      }
      if (outsideWindow(c, cfg, now) && !hasActiveParent(ctx, ref)) {
        // Kept only to carry newer Q to a working entry; it cannot be entered afresh.
        delete mem.candidates[ref];
        delete mem.lastEvaluatedAt[ref];
        continue;
      }
      if (now >= c.cutoffAt) {
        delete mem.candidates[ref];
        delete mem.lastEvaluatedAt[ref];
        // No order works past the cutoff, whatever deadline the executor holds.
        this.recordStop(ctx, mem, ref, { at: now, reason: `cutoff ${new Date(c.cutoffAt).toISOString()} passed`, forecastId: c.forecastId });
      }
    }
    for (const [ref, at] of Object.entries(mem.lastEvaluatedAt)) if (!mem.candidates[ref] && now - at > REEVALUATE_MS) delete mem.lastEvaluatedAt[ref];
    for (const [ref, d] of Object.entries(mem.done)) {
      if ((d.cutoffAt !== undefined && now - d.cutoffAt > DONE_TTL_AFTER_CUTOFF_MS) || now - d.at > DONE_TTL_MS) delete mem.done[ref];
    }
    const parents = parentsOf(ctx);
    for (const p of parents) {
      if (p.side === "BUY" && p.status === "active" && p.provenance?.sleeve === "sports" && !allowedSport(p.marketRef)) {
        mem.stops[p.marketRef] ??= { at: now, reason: "sports series disabled" };
      }
    }
    for (const [ref, p] of Object.entries(mem.pending)) {
      // Once the executor snapshot shows the parent, the parent governs the market.
      const visible = parents.some((x) => x.marketRef === ref && x.side === "BUY" && x.admittedAt >= p.placedAt - MINUTE);
      if (visible || now - p.placedAt > PENDING_ENTRY_TTL_MS) delete mem.pending[ref];
    }
    const activeIds = new Set(parents.filter((p) => isActive(p)).map((p) => p.id));
    for (const id of Object.keys(mem.qSent)) if (!activeIds.has(id)) delete mem.qSent[id];
  }

  // -------------------------------------------------------------------------
  // 5. Market state
  // -------------------------------------------------------------------------

  private book(ctx: StrategyContext, cfg: ProperBetConfig, mem: Memory, now: number): Book {
    const parents = parentsOf(ctx).filter((p) => p.side === "BUY");
    const commoditySet = upperSet(cfg.commoditySeries);
    const sportsSet = upperSet(cfg.sportsSeries);
    const eventOf = (ref: string, parent?: Parent): string =>
      mem.candidates[ref]?.eventRef ?? mem.done[ref]?.eventRef ?? mem.pending[ref]?.eventRef
        ?? stringOf(parent?.provenance?.eventRef) ?? eventOfTicker(ref);
    const topicOfRef = (ref: string, parent?: Parent): TopicKey | undefined => {
      const known = mem.candidates[ref]?.topic ?? mem.done[ref]?.topic ?? mem.pending[ref]?.topic ?? stringOf(parent?.provenance?.sleeve);
      if (known) return known as TopicKey;
      const series = tickerSeries(ref);
      return commoditySet.has(series) ? "commodities" : sportsSet.has(series) ? "sports" : undefined;
    };
    const markDone = (ref: string, kind: NonNullable<DoneRecord["kind"]>, parent?: Parent) => {
      const prior = mem.done[ref];
      // A position (including a manual purchase) or even a partial fill always wins.
      if (prior?.kind === "filled") return;
      if (kind === "permission") {
        // Never reinterpret an older, unrelated legacy fill as this refusal.
        if (!parent?.terminalAt || prior?.kind === "forbidden" ||
          (prior && !prior.kind && prior.at < parent.terminalAt) ||
          (prior?.deniedAt ?? 0) >= parent.terminalAt) return;
      }
      if (kind === "forbidden" && prior?.kind === "forbidden") return;
      const c = mem.candidates[ref];
      const topic = topicOfRef(ref, parent);
      mem.done[ref] = { at: prior?.at ?? now, eventRef: eventOf(ref, parent), kind,
        ...(kind === "permission" ? { deniedAt: parent?.terminalAt } : {}),
        ...(topic ? { topic } : {}), ...(c ? { cutoffAt: c.cutoffAt } : {}) };
      if (kind === "permission") ctx.log.info(`zero-fill permission denial on ${ref}: recheck shard cash before entry`);
      if (kind === "forbidden") ctx.log.info(`not retrying ${ref}: ${parent?.cancelReason}`);
    };
    for (const pos of ctx.positions) if (pos.size > EPS) markDone(pos.marketRef, "filled");
    for (const p of parents) {
      if (p.filledSize > EPS || p.priorMarketSize > EPS) markDone(p.marketRef, "filled", p);
      else if (p.cancelReason?.startsWith(VENUE_FORBIDDEN_REASON)) {
        const denied = p.status === "canceled" && p.terminalAt !== undefined && p.filledSize === 0 &&
          p.priorMarketSize === 0 && p.childOrderIds.length === 0 &&
          p.cancelReason.includes("PERMISSION_DENIED_FOR_SUBTRADER");
        markDone(p.marketRef, denied ? "permission" : "forbidden", p);
      }
    }

    const active = new Map<string, Parent>();
    for (const p of parents) if (isActive(p)) active.set(p.marketRef, p);
    const openBuys = new Set(ctx.openOrders.filter((o) => o.side === "BUY" && (o.status === "open" || o.status === "partial")).map((o) => o.marketRef));
    const unowned = new Set(ctx.execution?.unownedMarkets ?? []);

    // Markets that occupy their event: done, working, pending, or resting a buy.
    const eventMarkets = new Map<string, Set<string>>();
    const occupy = (ref: string, event: string) => {
      let set = eventMarkets.get(event);
      if (!set) eventMarkets.set(event, (set = new Set()));
      set.add(ref);
    };
    for (const [ref, d] of Object.entries(mem.done)) if (d.kind !== "permission") occupy(ref, d.eventRef);
    for (const [ref, p] of active) occupy(ref, eventOf(ref, p));
    for (const [ref, p] of Object.entries(mem.pending)) occupy(ref, p.eventRef);
    for (const ref of openBuys) occupy(ref, eventOf(ref));

    // Exposure at cost: held positions, working parents' reserve, pending entries.
    const eventUsd = new Map<string, number>();
    const topicUsd = new Map<string, number>();
    const add = (ref: string, usd: number, parent?: Parent) => {
      if (!(usd > 0)) return;
      const event = eventOf(ref, parent);
      eventUsd.set(event, (eventUsd.get(event) ?? 0) + usd);
      const topic = topicOfRef(ref, parent);
      if (topic) topicUsd.set(topic, (topicUsd.get(topic) ?? 0) + usd);
    };
    for (const pos of ctx.positions) if (pos.size > EPS) add(pos.marketRef, pos.size * (pos.avgPrice > 0 ? pos.avgPrice : pos.currentPrice ?? 0));
    let reservedUsd = 0;
    for (const p of active.values()) {
      add(p.marketRef, p.reservedNotionalUsd, p);
      reservedUsd += p.reservedNotionalUsd;
    }
    for (const [ref, p] of Object.entries(mem.pending)) {
      add(ref, p.costUsd);
      reservedUsd += p.notional;
    }
    return { active, openBuys, unowned, eventMarkets, eventUsd, topicUsd, reservedUsd, occupy };
  }

  // -------------------------------------------------------------------------
  // 6. Working entries and newer forecasts
  // -------------------------------------------------------------------------

  /**
   * Cancel the working entries named by stops; returns the parent ids canceled. A stop stays
   * until no matching parent is active (the executor snapshot shows the cancel took), so a
   * cancel that failed is sent again on the next tick.
   */
  private stopWorkingEntries(ctx: StrategyContext, cfg: ProperBetConfig, mem: Memory, actions: Action[]): Set<string> {
    const stopped = new Set<string>();
    const parents = parentsOf(ctx);
    for (const [ref, stop] of Object.entries(mem.stops)) {
      const hit = parents.filter((p) => stopsParent(p, ref, stop));
      if (hit.length === 0) {
        delete mem.stops[ref];
        continue;
      }
      for (const p of hit) stopped.add(p.id);
      const p = hit[0]!;
      ctx.log.info(`${cfg.dryRun ? "dry run: would cancel" : "cancel"} ${p.outcome} ${ref}: ${stop.reason}`,
        { marketRef: ref, parentId: p.id, side: p.outcome, reason: stop.reason, ...(stop.forecastId ? { forecastId: stop.forecastId } : {}) });
      actions.push({ kind: "cancel", orderId: p.id, marketRef: ref, reason: stop.reason });
      // Dry run sends nothing, so it reports a stop once.
      if (cfg.dryRun) delete mem.stops[ref];
    }
    return stopped;
  }

  private updateWorkingEntries(ctx: StrategyContext, cfg: ProperBetConfig, mem: Memory, now: number, stopped: Set<string>): Action[] {
    const actions: Action[] = [];
    for (const p of parentsOf(ctx)) {
      if (p.side !== "BUY" || p.status !== "active" || stopped.has(p.id)) continue;
      const cand = mem.candidates[p.marketRef];
      if (!cand) continue;
      const prov = p.provenance ?? {};
      if (cand.forecastId === stringOf(prov.forecastId) || cand.forecastId === mem.qSent[p.id]) continue;
      const admittedTs = typeof prov.qTs === "string" ? Date.parse(prov.qTs) : typeof prov.qTs === "number" ? prov.qTs : NaN;
      if (Number.isFinite(admittedTs) && cand.availableAt < admittedTs) continue;
      const maker = parseMakerEntry(prov);
      // A fully filled parent has nothing left to work; the executor finishes it on its next pass.
      if (p.filledSize > EPS && (p.remainingSize <= EPS || (maker !== undefined && p.filledSize + EPS >= maker.targetShares))) continue;
      // Live, a Q update counts as sent only on the executor's acknowledgment (onActionResult)
      // and a cancel is sent until the snapshot shows it took. Dry run sends nothing and
      // reports each forecast once.
      if (cfg.dryRun) mem.qSent[p.id] = cand.forecastId;
      const qSide = p.outcome === "YES" ? cand.probYes : 1 - cand.probYes;
      const limit = numberOf(prov.limitPrice);
      const price = numberOf(p.makerPrice) ?? limit ?? numberOf(p.arrivalBid);
      const detail = { forecastId: cand.forecastId, marketRef: p.marketRef, parentId: p.id, side: p.outcome, q: round6(qSide), price, floorPp: cfg.gapFloorPp };
      // The order ends at min(admitted deadline, the newer forecast's cutoff).
      const deadlineAt = Math.floor(Math.min(maker?.deadlineAt ?? Number.POSITIVE_INFINITY,
        Number.isFinite(p.deadlineAt) ? p.deadlineAt : Number.POSITIVE_INFINITY, cand.cutoffAt));
      if (deadlineAt - now < MIN_ENTRY_LIFETIME_MS) {
        ctx.log.info(`${cfg.dryRun ? "dry run: would cancel" : "cancel"} ${p.outcome} ${p.marketRef}: newer forecast ${cand.forecastId} leaves under a minute before ${new Date(deadlineAt).toISOString()}`, { ...detail, deadline: new Date(deadlineAt).toISOString() });
        actions.push({ kind: "cancel", orderId: p.id, marketRef: p.marketRef, reason: "newer forecast's cutoff is under a minute away" });
        continue;
      }
      if (price !== undefined && (qSide - price < 0 || !qualifies(qSide - price, cfg.gapFloorPp))) {
        ctx.log.info(`${cfg.dryRun ? "dry run: would cancel" : "cancel"} ${p.outcome} ${p.marketRef}: newer forecast q=${qSide.toFixed(3)} is ${((qSide - price) * 100).toFixed(1)}pp over ${price.toFixed(2)}, under the ${cfg.gapFloorPp}pp floor`, detail);
        actions.push({ kind: "cancel", orderId: p.id, marketRef: p.marketRef, reason: "newer forecast below the gap floor" });
        continue;
      }
      if (!maker) {
        this.warnOnce(ctx, `no-maker:${p.id}`, `working entry ${p.id} on ${p.marketRef} carries no makerEntry terms; Q update not sent`);
        continue;
      }
      const lotStep = numberOf(prov.lotStep) ?? 1;
      const atPrice = price !== undefined ? properBetShares(maker.scale, qSide, price, lotStep) : maker.targetShares;
      const shares = atPrice > 0 ? Math.min(maker.targetShares, atPrice) : maker.targetShares;
      const limitPrice = limit ?? price;
      if (limitPrice === undefined) continue;
      const gapPp = price !== undefined ? round2((qSide - price) * 100) : prov.gapPp;
      ctx.log.info(`Q update for ${p.outcome} ${p.marketRef}: forecast ${cand.forecastId} q=${qSide.toFixed(3)}${price !== undefined ? ` vs ${price.toFixed(2)} (${gapPp}pp)` : ""}, until ${new Date(deadlineAt).toISOString()}`, { ...detail, deadline: new Date(deadlineAt).toISOString() });
      actions.push({
        kind: "enter",
        marketRef: p.marketRef,
        side: p.outcome,
        notional: entryNotional(shares, limitPrice, maker.makerFeeRate),
        limitPrice,
        reason: `proper-bet Q update: forecast ${cand.forecastId}, q=${qSide.toFixed(3)}`,
        provenance: {
          ...prov,
          qUpdateFor: p.id,
          qHeld: qSide,
          qTs: new Date(cand.availableAt).toISOString(),
          forecastId: cand.forecastId,
          ...(gapPp !== undefined ? { gapPp } : {}),
          makerEntry: { ...maker, targetShares: shares, deadlineAt },
        },
      });
    }
    return actions;
  }

  // -------------------------------------------------------------------------
  // 7-11. Qualify, size, cap, enter
  // -------------------------------------------------------------------------

  private async admit(ctx: StrategyContext, cfg: ProperBetConfig, mem: Memory, now: number): Promise<Action[]> {
    const book = this.book(ctx, cfg, mem, now);
    const rungLimit = cfg.liquidity.commodities.maxRungsPerEvent;
    const eventBlocked = (cand: Candidate, ref: string): string | undefined => {
      const others = book.eventMarkets.get(cand.eventRef);
      const count = others ? [...others].filter((r) => r !== ref).length : 0;
      if (cand.topic === "sports" && count > 0) return "event-held";
      if (cand.commodity && count >= rungLimit) return "event-rungs";
      return undefined;
    };

    const evalRefs: string[] = [];
    for (const [ref, cand] of Object.entries(mem.candidates)) {
      if (now >= cand.cutoffAt) continue;
      // Re-checked on every evaluation: a commodity candidate ingested earlier can drift inside it.
      if (insideMinHoursToClose(cand.commodity, cand.closesAt, cfg, now)) continue;
      if (outsideWindow(cand, cfg, now)) continue;
      const record = mem.done[ref];
      if (record && record.kind !== "permission") continue;
      if ((record || cand.topic === "sports") && now - cand.availableAt > DAY) continue;
      if (book.active.has(ref) || mem.pending[ref] || book.openBuys.has(ref) || book.unowned.has(ref)) continue;
      const last = mem.lastEvaluatedAt[ref];
      if (last !== undefined && now - last < REEVALUATE_MS) continue;
      if (eventBlocked(cand, ref)) continue;
      evalRefs.push(ref);
    }
    if (evalRefs.length === 0) return [];
    if (!ctx.venue.marketStats || !ctx.venue.executionMarket) {
      this.warnOnce(ctx, "no-market-stats", "proper-bet needs the venue's batched marketStats and executionMarket reads; no entries");
      return [];
    }
    let stats: MarketStats[];
    try {
      stats = await ctx.venue.marketStats(evalRefs);
    } catch (err) {
      ctx.log.warn(`market stats read failed for ${evalRefs.length} market(s): ${(err as Error).message}`);
      return [];
    }
    for (const ref of evalRefs) mem.lastEvaluatedAt[ref] = now;
    const statsByRef = new Map(stats.map((s) => [s.marketRef, s]));
    const skipped: Record<string, number> = {};
    const skip = (why: string) => { skipped[why] = (skipped[why] ?? 0) + 1; };

    // Quote screen.
    const screened: Screened[] = [];
    for (const ref of evalRefs) {
      const cand = mem.candidates[ref]!;
      const s = statsByRef.get(ref);
      if (!s) { skip("no-stats"); continue; }
      const deniedAt = mem.done[ref]?.deniedAt;
      if (deniedAt !== undefined && (!s.shard || s.shard.updatedAt <= deniedAt || s.shard.updatedAt > now)) {
        skip("permission"); continue;
      }
      if (s.shard && !(s.shard.cash > 0)) { skip("shard-cash"); continue; }
      if (s.status !== undefined && !OPEN_STATUSES.has(s.status.toLowerCase())) { skip("not-open"); continue; }
      if (s.yesBid === undefined || s.yesAsk === undefined) { skip("no-quote"); continue; }
      const pick = pickSide(cand.probYes, s.yesBid, s.yesAsk, cfg.order.entryAt);
      if (!qualifies(pick.gap, cfg.gapFloorPp)) { skip("gap"); continue; }
      const profile = cand.commodity ? cfg.liquidity.commodities : cfg.liquidity.default;
      const gate = quoteGate({ yesBid: s.yesBid, yesAsk: s.yesAsk, price: pick.price, volume24h: s.volume24h }, profile);
      if (gate) { skip(gate); continue; }
      screened.push({ ref, cand, stats: s as Screened["stats"], ...pick, profile });
    }

    // The side's book for survivors: fresher price, depth, tick, lot, participation.
    const equity = ctx.equity;
    const k = scaleFor(cfg.scalePerEquity, equity);
    const qualified: Qualified[] = [];
    for (const sc of screened) {
      let m: PredictionExecutionMarket;
      try {
        m = await ctx.venue.executionMarket(sc.ref, sc.side);
      } catch (err) {
        ctx.log.warn(`book read failed for ${sc.ref}: ${(err as Error).message}`);
        skip("book-failed");
        continue;
      }
      if (m.acceptingOrders === false) { skip("not-accepting"); continue; }
      const bid = m.book.bids[0]?.price;
      const ask = m.book.asks[0]?.price;
      const tick = m.tickSize > 0 ? m.tickSize : 0.01;
      let price: number;
      if (cfg.order.entryAt === "ask") {
        if (ask === undefined) { skip("no-ask"); continue; }
        price = round6(Math.ceil(ask / tick - EPS) * tick);
      } else {
        if (bid === undefined) { skip("no-bid"); continue; }
        price = round6(Math.floor(bid / tick + EPS) * tick);
      }
      const gap = sc.qSide - price;
      if (!qualifies(gap, cfg.gapFloorPp)) { skip("gap"); continue; }
      if (ask !== undefined && bid !== undefined && ask - bid > sc.profile.maxSpreadC / 100 + EPS) { skip("spread"); continue; }
      if (price + EPS < sc.profile.sidePriceMin || price > sc.profile.sidePriceMax + EPS) { skip("price-band"); continue; }
      const lotStep = lotStepFor(sc.stats.fractionalTrading);
      const raw = targetShares(k, sc.qSide, price, lotStep);
      const shares = Math.min(raw, sharesWithinUsd((equity * cfg.maxBetPct) / 100, price, lotStep));
      const gate = bookGate({ sideAsks: m.book.asks, shares, volume24h: sc.stats.volume24h }, sc.profile);
      if (gate) { skip(gate); continue; }
      qualified.push({ ...sc, price, gap, shares, lotStep, tickSize: tick, minOrderSize: m.minOrderSize });
    }

    // Largest gaps take the headroom first.
    qualified.sort((a, b) => b.gap - a.gap);
    let cash: number | undefined;
    let cashRead = false;
    const actions: Action[] = [];
    const shardSpent = new Map<number, number>();
    for (const q of qualified) {
      const why = eventBlocked(q.cand, q.ref);
      if (why) { skip(why); continue; }
      const feeRate = await this.feeRate(ctx, q.cand.series, cfg.order.entryAt);
      if (!cashRead) {
        cashRead = true;
        cash = await readCash(ctx);
      }
      const eventHeadroom = (equity * cfg.eventCapPct) / 100 - (book.eventUsd.get(q.cand.eventRef) ?? 0);
      const topicCap = cfg.topicCapPct[q.cand.topic];
      const topicHeadroom = topicCap !== undefined ? (equity * topicCap) / 100 - (book.topicUsd.get(q.cand.topic) ?? 0) : Number.POSITIVE_INFINITY;
      let shares = Math.min(q.shares, sharesWithinUsd(eventHeadroom, q.price, q.lotStep));
      if (Number.isFinite(topicHeadroom)) shares = Math.min(shares, sharesWithinUsd(topicHeadroom, q.price, q.lotStep));
      const unit = q.price * (1 + feeRate * (1 - q.price));
      const shard = q.stats.shard;
      if (shard) {
        const available = shard.cash - (shardSpent.get(shard.index) ?? 0);
        shares = Math.min(shares, sharesWithinUsd(Math.floor(available * 100) / 100, unit, q.lotStep));
      }
      if (cash !== undefined) {
        shares = Math.min(shares, sharesWithinUsd(cash - book.reservedUsd, unit, q.lotStep));
      }
      if (shares + EPS < q.lotStep || (q.minOrderSize > 0 && shares + EPS < q.minOrderSize)) {
        skip(shares < q.shares ? "capped-below-lot" : "below-lot");
        continue;
      }
      const deadlineAt = Math.floor(Math.min(now + cfg.order.lifetimeHours * HOUR, q.cand.cutoffAt));
      if (deadlineAt - now < MIN_ENTRY_LIFETIME_MS) { skip("deadline"); continue; }
      const action = this.enterAction(cfg, q, shares, k, feeRate, deadlineAt, now);
      if (!action) { skip("invalid-maker-terms"); continue; }
      const data = {
        forecastId: q.cand.forecastId, marketRef: q.ref, side: q.side, q: round6(q.qSide), qYes: q.cand.probYes,
        yesBid: q.stats.yesBid, yesAsk: q.stats.yesAsk, gapPp: round2(q.gap * 100), shares, limit: q.price,
        notional: action.notional, k: round2(k), topic: q.cand.topic, deadline: new Date(deadlineAt).toISOString(),
      };
      ctx.log.info(
        `${cfg.dryRun ? "dry run: would bet" : "entry"} ${q.side} ${q.ref}: q=${q.qSide.toFixed(3)} vs ${cfg.order.entryAt} ${q.price.toFixed(2)} ` +
          `(yes ${q.stats.yesBid.toFixed(2)}/${q.stats.yesAsk.toFixed(2)}), gap ${(q.gap * 100).toFixed(1)}pp, ${shares} shares @ ${q.price.toFixed(2)}, ` +
          `until ${data.deadline}, forecast ${q.cand.forecastId}`,
        data,
      );
      const costUsd = shares * q.price;
      book.eventUsd.set(q.cand.eventRef, (book.eventUsd.get(q.cand.eventRef) ?? 0) + costUsd);
      book.topicUsd.set(q.cand.topic, (book.topicUsd.get(q.cand.topic) ?? 0) + costUsd);
      book.reservedUsd += action.notional;
      if (shard) shardSpent.set(shard.index, (shardSpent.get(shard.index) ?? 0) + action.notional);
      book.occupy(q.ref, q.cand.eventRef);
      if (!cfg.dryRun) {
        mem.pending[q.ref] = {
          placedAt: now, side: q.side, eventRef: q.cand.eventRef, topic: q.cand.topic, series: q.cand.series,
          costUsd, notional: action.notional, forecastId: q.cand.forecastId,
        };
      }
      actions.push(action);
    }
    if (Object.keys(skipped).length > 0 || actions.length > 0) {
      ctx.log.info(`evaluated ${evalRefs.length} market(s): ${actions.length} ${cfg.dryRun ? "would-be bet(s)" : "entr(ies)"}` +
        (Object.keys(skipped).length ? `; skipped ${JSON.stringify(skipped)}` : ""));
    }
    return actions;
  }

  private enterAction(cfg: ProperBetConfig, q: Qualified, shares: number, k: number, feeRate: number, deadlineAt: number, now: number): EnterAction | undefined {
    const parsed = MakerEntrySchema.safeParse({
      floor: cfg.gapFloorPp / 100,
      scale: k,
      targetShares: shares,
      stepEveryMs: Math.round(cfg.order.stepEveryMin * MINUTE),
      stepTicks: cfg.order.stepTicks,
      repriceMinRestMs: Math.round(cfg.order.repriceMinRestSec * 1000),
      deadlineAt,
      makerFeeRate: feeRate,
      take: cfg.order.entryAt === "ask",
      superviseEveryMs: SUPERVISE_EVERY_MS,
    } satisfies MakerEntry);
    if (!parsed.success) return undefined;
    const gapPp = round2(q.gap * 100);
    return {
      kind: "enter",
      marketRef: q.ref,
      side: q.side,
      notional: entryNotional(shares, q.price, feeRate),
      limitPrice: q.price,
      reason: `proper-bet: q=${q.qSide.toFixed(3)} vs ${q.side} ${cfg.order.entryAt} ${q.price.toFixed(2)}, gap ${gapPp}pp, ${shares} shares (k=${round2(k)}), ${q.cand.topic}`,
      provenance: {
        qSource: "strategy",
        sleeve: q.cand.topic,
        qHeld: q.qSide,
        qTs: new Date(q.cand.availableAt).toISOString(),
        forecastId: q.cand.forecastId,
        gapPp,
        takerFeeRate: feeRate,
        makerEntry: parsed.data,
        limitPrice: q.price,
        lotStep: q.lotStep,
        eventRef: q.cand.eventRef,
        series: q.cand.series,
        yesBid: q.stats.yesBid,
        yesAsk: q.stats.yesAsk,
        ...(q.cand.kickoffAt !== undefined ? { kickoffAt: q.cand.kickoffAt } : {}),
        ...(q.cand.closesAt !== undefined ? { closesAt: q.cand.closesAt } : {}),
        evaluatedAt: now,
      },
    };
  }

  /**
   * Fee rate to reserve, cached per series. At the ask: the taker rate, 0.07 × multiplier. At
   * the bid: 0.0175 × multiplier on maker-fee series, else 0. A failed read reserves the base
   * rate (0.07 or 0.0175).
   */
  private async feeRate(ctx: StrategyContext, series: string, at: EntryAt): Promise<number> {
    const key = `${at}:${series}`;
    const hit = this.feeCache.get(key);
    if (hit !== undefined) return hit;
    const fallback = at === "ask" ? KALSHI_TAKER_FEE_RATE : KALSHI_MAKER_FEE_RATE;
    if (!ctx.venue.seriesFee) return fallback;
    try {
      const fee = await ctx.venue.seriesFee(series);
      if (!fee) return fallback;
      const rate = at === "ask" ? takerFeeRateFor(fee) : makerFeeRateFor(fee);
      this.feeCache.set(key, rate);
      return rate;
    } catch (err) {
      ctx.log.warn(`series fee read failed for ${series}; reserving the ${fallback} ${at === "ask" ? "taker" : "maker"} rate: ${(err as Error).message}`);
      return fallback;
    }
  }

  // -------------------------------------------------------------------------
  // Memory
  // -------------------------------------------------------------------------

  private async load(ctx: StrategyContext, now: number): Promise<Memory> {
    const m = ctx.memory;
    return {
      cursor: (await m.get<number>(MEMORY_KEYS.cursor)) ?? now - CURSOR_READBACK_MS,
      seen: (await m.get<Record<string, number>>(MEMORY_KEYS.seen)) ?? {},
      candidates: (await m.get<Record<string, Candidate>>(MEMORY_KEYS.candidates)) ?? {},
      done: (await m.get<Record<string, DoneRecord>>(MEMORY_KEYS.done)) ?? {},
      lastEvaluatedAt: (await m.get<Record<string, number>>(MEMORY_KEYS.lastEvaluatedAt)) ?? {},
      pending: (await m.get<Record<string, PendingEntry>>(MEMORY_KEYS.pendingEntries)) ?? {},
      qSent: (await m.get<Record<string, string>>(MEMORY_KEYS.qSent)) ?? {},
      stops: (await m.get<Record<string, Stop>>(MEMORY_KEYS.stops)) ?? {},
    };
  }

  private async save(ctx: StrategyContext, mem: Memory): Promise<void> {
    const m = ctx.memory;
    await m.set(MEMORY_KEYS.cursor, mem.cursor);
    await m.set(MEMORY_KEYS.seen, mem.seen);
    await m.set(MEMORY_KEYS.candidates, mem.candidates);
    await m.set(MEMORY_KEYS.done, mem.done);
    await m.set(MEMORY_KEYS.lastEvaluatedAt, mem.lastEvaluatedAt);
    await m.set(MEMORY_KEYS.pendingEntries, mem.pending);
    await m.set(MEMORY_KEYS.qSent, mem.qSent);
    await m.set(MEMORY_KEYS.stops, mem.stops);
  }

  private warnOnce(ctx: StrategyContext, key: string, msg: string): void {
    if (this.warned.has(key)) return;
    this.warned.add(key);
    ctx.log.warn(msg);
  }
}

interface Book {
  active: Map<string, Parent>;
  openBuys: Set<string>;
  unowned: Set<string>;
  eventMarkets: Map<string, Set<string>>;
  eventUsd: Map<string, number>;
  topicUsd: Map<string, number>;
  reservedUsd: number;
  occupy(ref: string, event: string): void;
}

export interface ForecastFilters {
  forecasters: Set<string>;
  reasons: Set<string>;
  topics: Set<TopicKey>;
  sports: Set<string>;
  commodities: Set<string>;
}

export function forecastFilters(cfg: ProperBetConfig): ForecastFilters {
  return {
    forecasters: new Set(cfg.excludeForecasters),
    reasons: new Set(cfg.excludeRefreshReasons),
    topics: new Set(cfg.topics),
    sports: upperSet(cfg.sportsSeries),
    commodities: upperSet(cfg.commoditySeries),
  };
}

/** Steps 1-3 for one forecast row: the market's candidate, or the reason it is skipped. */
export function classifyForecast(f: GraphForecast, cfg: ProperBetConfig, now: number, filters: ForecastFilters = forecastFilters(cfg), entryChecks = true): Candidate | string {
  if (f.forecasterId !== undefined && filters.forecasters.has(f.forecasterId)) return "off-record-forecaster";
  if (f.refreshReason !== undefined && filters.reasons.has(f.refreshReason)) return "off-record-reason";
  if (f.closed) return "closed";
  if (!(typeof f.probYes === "number" && f.probYes >= 0 && f.probYes <= 1)) return "bad-probability";
  if (typeof f.marketRef !== "string" || f.marketRef === "") return "no-market";
  const topic = topicOf({ sport: f.sport, league: f.league, category: f.category, seriesTicker: f.seriesTicker, assetTickers: f.assetTickers ?? [], tags: f.tags ?? [] });
  if (!filters.topics.has(topic)) return "topic";
  const seriesTicker = f.seriesTicker?.trim().toUpperCase();
  const prefix = tickerSeries(f.marketRef);
  const inSeries = (set: Set<string>) => (seriesTicker !== undefined && set.has(seriesTicker)) || set.has(prefix);
  // The venue ticker identifies the actual series to be traded.
  if (topic === "sports" && !filters.sports.has(prefix)) return "sports-series";
  const commodity = inSeries(filters.commodities);
  if (topic === "commodities" && !commodity) return "commodity-series";
  let start: number;
  let cutoffAt: number;
  if (topic === "sports") {
    if (f.kickoffAt === undefined || !Number.isFinite(f.kickoffAt)) return "no-kickoff";
    start = f.kickoffAt;
    cutoffAt = f.kickoffAt - cfg.order.stopBeforeKickoffSec * 1000;
  } else {
    if (f.closesAt === undefined || !Number.isFinite(f.closesAt)) return "no-close";
    start = f.closesAt;
    cutoffAt = f.closesAt - cfg.order.stopBeforeCloseMin * MINUTE;
  }
  if (entryChecks && start - now > cfg.maxDaysToStart * DAY) return "beyond-window";
  if (now >= cutoffAt) return "past-cutoff";
  if (entryChecks && insideMinHoursToClose(commodity, f.closesAt, cfg, now)) return "near-close";
  return {
    forecastId: f.forecastId,
    probYes: f.probYes,
    availableAt: f.availableAt,
    eventRef: f.eventRef ?? eventOfTicker(f.marketRef),
    series: seriesTicker || prefix,
    topic,
    commodity,
    ...(f.kickoffAt !== undefined ? { kickoffAt: f.kickoffAt } : {}),
    ...(f.closesAt !== undefined ? { closesAt: f.closesAt } : {}),
    cutoffAt,
  };
}

/** A commodity market must close at least minHoursToClose after now (at ingest and at every evaluation). */
/** The market starts (kickoff for sports, close otherwise) beyond the entry window. */
export function outsideWindow(cand: Candidate, cfg: ProperBetConfig, now: number): boolean {
  const start = cand.topic === "sports" ? cand.kickoffAt : cand.closesAt;
  return start !== undefined && start - now > cfg.maxDaysToStart * DAY;
}

export function insideMinHoursToClose(commodity: boolean, closesAt: number | undefined, cfg: ProperBetConfig, now: number): boolean {
  return commodity && (closesAt === undefined || closesAt - now < cfg.liquidity.commodities.minHoursToClose * HOUR);
}

/** An active BUY parent on `ref` admitted no later than the stop, on a Q no newer than it. */
function stopsParent(p: Parent, ref: string, stop: Stop): boolean {
  if (p.marketRef !== ref || p.side !== "BUY" || p.status !== "active" || p.admittedAt > stop.at) return false;
  if (stop.qBefore === undefined) return true;
  const qTs = p.provenance?.qTs;
  const ts = typeof qTs === "string" ? Date.parse(qTs) : typeof qTs === "number" ? qTs : NaN;
  return !Number.isFinite(ts) || ts <= stop.qBefore;
}

/** Kalshi series of a market ticker: the part before the first "-". */
export function tickerSeries(ticker: string): string {
  return (ticker.split("-")[0] ?? ticker).trim().toUpperCase();
}

/** Kalshi event of a market ticker: everything before the last "-" (both team markets share it). */
export function eventOfTicker(ticker: string): string {
  const i = ticker.lastIndexOf("-");
  return i > 0 ? ticker.slice(0, i) : ticker;
}

function parentsOf(ctx: StrategyContext): Parent[] {
  return (ctx.execution?.parents ?? []) as Parent[];
}

function isActive(p: Parent): boolean {
  return p.side === "BUY" && (p.status === "active" || p.status === "canceling");
}

function hasActiveParent(ctx: StrategyContext, ref: string): boolean {
  return parentsOf(ctx).some((p) => p.marketRef === ref && p.side === "BUY" && p.status === "active");
}

async function readCash(ctx: StrategyContext): Promise<number | undefined> {
  try {
    const balances = await ctx.venue.balances();
    const cash = balances.filter((b) => CASH_ASSETS.has(b.asset)).reduce((sum, b) => sum + b.total, 0);
    return Number.isFinite(cash) ? cash : undefined;
  } catch (err) {
    ctx.log.warn(`balance read failed; the executor's cash check still applies: ${(err as Error).message}`);
    return undefined;
  }
}

function upperSet(values: readonly string[]): Set<string> {
  return new Set(values.map((v) => v.trim().toUpperCase()));
}

function stringOf(v: unknown): string | undefined {
  return typeof v === "string" && v !== "" ? v : undefined;
}

function numberOf(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

function round2(x: number): number {
  return Math.round(x * 100) / 100;
}

export const strategy = () => new ProperBetStrategy();
