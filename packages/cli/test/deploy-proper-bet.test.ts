// packages/cli/test/deploy-proper-bet.test.ts
// proper-bet deploys on a Quotient key when one resolves, else on the Quotient graph credentials.

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseBotConfig, type BotConfig } from "@quotient-forecasting/cassie-core";
import { renderCloudInit } from "../src/cloud-init.js";
import {
  deployGraphCredentials,
  graphEnvEntries,
  isAdaptivePredictionDeployment,
  requiresQuotientKey,
  runtimeAutostartBeforePreflights,
} from "../src/commands/deploy.js";
import { resolveGraphCredentials } from "../src/local-env.js";

const NAMES = ["NEO4J_URI", "NEO4J_USER", "NEO4J_PASSWORD", "NEO4J_DATABASE"] as const;
const saved = new Map<string, string | undefined>();
const roots: string[] = [];

beforeEach(() => {
  for (const name of NAMES) {
    saved.set(name, process.env[name]);
    delete process.env[name];
  }
});

afterEach(() => {
  for (const name of NAMES) {
    const value = saved.get(name);
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function workdir(localEnv?: string): string {
  const root = mkdtempSync(join(tmpdir(), "cassie-proper-bet-"));
  roots.push(root);
  if (localEnv !== undefined) writeFileSync(join(root, ".local.env"), localEnv);
  return root;
}

function bot(strategy: string, venue: BotConfig["venue"] = "kalshi"): BotConfig {
  return parseBotConfig({ id: "pb-1", venue, strategy: { id: strategy, config: {} } });
}

const LOCAL_ENV = [
  'NEO4J_URI="neo4j+s://graph.test.invalid"',
  "NEO4J_USER=reader",
  "NEO4J_PASSWORD='fake-graph-password'",
  "NEO4J_DATABASE=neo4j",
  "WALLET_PRIVATE_KEY=0xnotread",
].join("\n");

describe("proper-bet deployment credentials", () => {
  it("does not need a Quotient signals key, and other strategies still do", () => {
    expect(requiresQuotientKey(bot("proper-bet"))).toBe(false);
    expect(requiresQuotientKey(bot("signals", "polymarket"))).toBe(true);
    expect(requiresQuotientKey(bot("kalshi-commodities"))).toBe(true);
    expect(requiresQuotientKey(bot("underdog-ladder"))).toBe(true);
  });

  it("deploys as an adaptive prediction bot that waits for preflights", () => {
    expect(isAdaptivePredictionDeployment(bot("proper-bet"))).toBe(true);
    expect(runtimeAutostartBeforePreflights(bot("proper-bet"))).toBe("0");
  });

  it("resolves NEO4J_* from the nearest .local.env and names only their origin", () => {
    const root = workdir(LOCAL_ENV);
    const graph = deployGraphCredentials(bot("proper-bet"), root);
    expect(graph).toMatchObject({
      uri: "neo4j+s://graph.test.invalid",
      user: "reader",
      password: "fake-graph-password",
      database: "neo4j",
    });
    expect(graph!.origins.join(" ")).toContain(join(root, ".local.env"));
    expect(graph!.origins.join(" ")).not.toContain("fake-graph-password");
    expect(graph!.origins.join(" ")).not.toContain("graph.test.invalid");
  });

  it("prefers the .local.env over the environment and falls back to the environment", () => {
    process.env.NEO4J_URI = "neo4j+s://stale.test.invalid";
    process.env.NEO4J_PASSWORD = "stale";
    expect(resolveGraphCredentials(workdir(LOCAL_ENV))).toMatchObject({ uri: "neo4j+s://graph.test.invalid", password: "fake-graph-password" });
    process.env.NEO4J_USER = "env-reader";
    const fromEnv = resolveGraphCredentials(workdir());
    expect(fromEnv).toMatchObject({ uri: "neo4j+s://stale.test.invalid", user: "env-reader", password: "stale" });
    expect(fromEnv).not.toHaveProperty("database");
    expect(fromEnv.origins).toEqual(["exported NEO4J_URI", "exported NEO4J_USER", "exported NEO4J_PASSWORD"]);
  });

  it("stops with a clear error naming the missing variable", () => {
    const root = workdir("NEO4J_USER=reader\nNEO4J_PASSWORD=fake-graph-password\n");
    expect(() => deployGraphCredentials(bot("proper-bet"), root)).toThrow(
      /needs NEO4J_URI in the nearest \.local\.env or the environment.*Deployment stopped before any droplet change/,
    );
    expect(() => deployGraphCredentials(bot("proper-bet"), workdir())).toThrow(/needs NEO4J_URI, NEO4J_USER, NEO4J_PASSWORD/);
  });

  it("ignores graph credentials for every other strategy", () => {
    expect(deployGraphCredentials(bot("signals", "polymarket"), workdir())).toBeUndefined();
    expect(deployGraphCredentials(bot("kalshi-commodities"), workdir(LOCAL_ENV))).toBeUndefined();
  });

  it("writes NEO4J_* into the droplet env file for proper-bet only", () => {
    const graph = deployGraphCredentials(bot("proper-bet"), workdir(LOCAL_ENV));
    expect(graphEnvEntries(bot("proper-bet"), graph)).toEqual([
      ["NEO4J_URI", "neo4j+s://graph.test.invalid"],
      ["NEO4J_USER", "reader"],
      ["NEO4J_PASSWORD", "fake-graph-password"],
      ["NEO4J_DATABASE", "neo4j"],
    ]);
    expect(graphEnvEntries(bot("signals", "polymarket"), graph)).toEqual([]);
    expect(graphEnvEntries(bot("underdog-ladder"), graph)).toEqual([]);
  });

  it("keeps graph credentials out of droplet user-data", () => {
    for (const userData of [renderCloudInit({ runtimeVersion: "1.2.3" }), renderCloudInit({ runtimeVersion: "1.2.3", tarball: true })]) {
      expect(userData).not.toMatch(/neo4j/i);
      expect(userData).not.toContain("fake-graph-password");
      expect(userData).not.toContain("graph.test.invalid");
    }
  });
});
