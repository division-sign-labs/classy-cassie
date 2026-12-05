// packages/runtime-node/test/proper-bet-service.test.ts
// proper-bet's strategy.config is validated when the runtime builds the strategy, so a bad
// config stops `cassie run` and the deploy health wait before the bot resumes, instead of
// failing every tick of a bot reported live.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BotConfigSchema } from "@quotient-forecasting/cassie-core";
import { ProperBetStrategy } from "@quotient-forecasting/strategy-proper-bet";
import { BotService, buildStrategy, type BotRuntimeOptions } from "../src/service.js";

const doubles = vi.hoisted(() => ({ engine: vi.fn(), adapter: vi.fn() }));
vi.mock("@quotient-forecasting/cassie-core", async original => ({ ...await original<typeof import("@quotient-forecasting/cassie-core")>(),
  Engine: class { constructor(...args: unknown[]) { return doubles.engine(...args); } }, createAdapter: doubles.adapter }));
vi.mock("../src/swing-controller.js", () => ({ SwingController: class {} }));

const config = (strategyConfig: Record<string, unknown>) =>
  BotConfigSchema.parse({ id: "pb-test", venue: "kalshi", strategy: { id: "proper-bet", config: strategyConfig }, tickIntervalMin: 1 });
const opts = (strategyConfig: Record<string, unknown>, statePath = "/nonexistent/bot.sqlite"): BotRuntimeOptions => ({
  config: config(strategyConfig), account: { venue: "kalshi", keyId: "test" }, statePath, runtime: "local",
  log: { info() {}, warn() {}, error() {}, debug() {} },
});

describe("proper-bet strategy config at startup", () => {
  it("builds the strategy from a valid config", () => {
    expect(buildStrategy(opts({}))).toBeInstanceOf(ProperBetStrategy);
    expect(buildStrategy(opts({ dryRun: true, topics: ["sports", "tech-business"], eventCapPct: 6 }))).toBeInstanceOf(ProperBetStrategy);
  });

  it("refuses an invalid config and names the bad key", () => {
    // The approved plan's draft topic list wrote "tech"; the topic key is "tech-business".
    expect(() => buildStrategy(opts({ topics: ["sports", "tech"] }))).toThrow(/proper-bet strategy\.config is invalid: topics\.1:/);
    // Strict: unknown keys (including the executor's legacy-allocation keys) are refused.
    expect(() => buildStrategy(opts({ dailyBudgetUsd: 50 }))).toThrow(/proper-bet strategy\.config is invalid: .*dailyBudgetUsd/);
    expect(() => buildStrategy(opts({ order: { lifetimeHours: "24" } }))).toThrow(/order\.lifetimeHours/);
  });

  describe("BotService", () => {
    let dir: string;
    beforeEach(() => {
      vi.clearAllMocks();
      dir = mkdtempSync(join(tmpdir(), "cassie-proper-bet-service-"));
      doubles.engine.mockReturnValue({ adaptivePredictionExecution: true });
      doubles.adapter.mockReturnValue({ cancelAll: vi.fn(), openOrders: vi.fn().mockResolvedValue([]) });
    });
    afterEach(() => rmSync(dir, { recursive: true, force: true }));

    it("fails in the constructor, before the graph feed or engine, on a bad config", () => {
      expect(() => new BotService(opts({ topics: ["tech"] }, join(dir, "bot.sqlite")))).toThrow(/proper-bet strategy\.config is invalid/);
      expect(doubles.engine).not.toHaveBeenCalled();
    });
  });
});
