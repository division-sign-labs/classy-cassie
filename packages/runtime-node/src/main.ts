#!/usr/bin/env node
// packages/runtime-node/src/main.ts
// Process entry point for a deployed bot. systemd starts this with
// EnvironmentFile=/etc/cassie/<botId>.env and stops it with SIGTERM, which
// cancels resting orders before exit.

import { existsSync, readFileSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseBotConfig, parsePolymarketGaslessAuth, consoleLogger, type RuntimeCreds } from "@quotient-forecasting/cassie-core";
import { BotService } from "./service.js";
import { graphConnectionFromEnv } from "./graph-forecast-feed.js";
import { serveControl } from "./control.js";
import { requireRegion } from "./region.js";
import { dashboardSampleMinutesFromEnv } from "./dashboard/sampler.js";
import { fileDashboardAuth, singleBotSource, startDashboardServer } from "./dashboard/server.js";

/** The installed package's own version, so `--version` reports what is running. */
function version(): string {
  try {
    const manifest = join(dirname(fileURLToPath(import.meta.url)), "../package.json");
    return (JSON.parse(readFileSync(manifest, "utf8")) as { version: string }).version;
  } catch {
    return process.env.CASSIE_RUNTIME_VERSION ?? "unknown";
  }
}

const VERSION = version();

function installedBuildId(): string | undefined {
  const path = join(dirname(fileURLToPath(import.meta.url)), "../workspace-build.json");
  if (!existsSync(path)) return undefined;
  const value = JSON.parse(readFileSync(path, "utf8")) as { id?: unknown };
  if (typeof value.id !== "string" || !/^[a-f0-9]{64}$/.test(value.id)) throw new Error("invalid installed workspace build identity");
  return value.id;
}

/** Unset means no hosted dashboard; anything else must be a port above 1023. */
export function parseDashboardPort(raw: string | undefined): number | undefined {
  if (raw === undefined || raw === "") return undefined;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error("CASSIE_DASHBOARD_PORT must be an integer from 1024 to 65535");
  return port;
}

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`missing environment variable ${name}`);
  return value;
}

async function main(): Promise<void> {
  // `cassie deploy` reads this to decide whether a redeploy needs to move the
  // droplet's runtime forward.
  if (process.argv.includes("--version")) {
    console.log(VERSION);
    return;
  }

  const botId = required("CASSIE_BOT_ID");
  const log = consoleLogger(botId);
  const config = parseBotConfig(JSON.parse(required("CASSIE_BOT_CONFIG")));
  if (config.id !== botId) throw new Error(`bot id mismatch: ${config.id} != ${botId}`);
  if (!config.account) throw new Error(`bot ${botId} has no venue account configured`);
  const creds = JSON.parse(required("CASSIE_BOT_CREDS")) as RuntimeCreds;

  const requiredRegion = required("CASSIE_REQUIRED_REGION");
  const region = await requireRegion(requiredRegion);
  log.info(`region ${region} confirmed by droplet metadata`);

  const service = new BotService({
    config,
    account: config.account,
    creds,
    polymarketGaslessAuth: process.env.CASSIE_POLYMARKET_GASLESS_AUTH
      ? parsePolymarketGaslessAuth(process.env.CASSIE_POLYMARKET_GASLESS_AUTH) : undefined,
    statePath: process.env.CASSIE_STATE_PATH ?? `/var/lib/cassie/${botId}.sqlite`,
    runtime: "droplet",
    requiredRegion,
    region,
    deploymentId: process.env.CASSIE_DEPLOYMENT_ID,
    version: VERSION,
    buildId: installedBuildId(),
    // proper-bet reads forecasts from the Quotient graph instead of the signals API.
    quotientToken: config.strategy.id === "proper-bet" ? process.env.QUOTIENT_API_TOKEN || undefined : required("QUOTIENT_API_TOKEN"),
    graph: graphConnectionFromEnv(config.strategy.id),
    telegramToken: process.env.TELEGRAM_BOT_TOKEN,
    telegramChatId: process.env.TELEGRAM_CHAT_ID,
    webhookUrl: process.env.CASSIE_WEBHOOK_URL,
    webhookSecret: process.env.CASSIE_WEBHOOK_SECRET,
    // Required only when the bot runs the agent strategy; buildStrategy throws
    // a targeted error there, so a plain signals bot keeps booting without it.
    surplusApiKey: config.strategy.id === "agent" ? required("SURPLUS_API_KEY") : process.env.SURPLUS_API_KEY,
    dashboard: { sampleMinutes: dashboardSampleMinutesFromEnv() },
    log,
  });

  const server = serveControl(service, process.env.CASSIE_CONTROL_SOCKET ?? `/run/cassie/${botId}.sock`);

  // Read-only HTTPS dashboard behind the operator's password; off unless deploy set a port.
  const dashboardPort = parseDashboardPort(process.env.CASSIE_DASHBOARD_PORT);
  const dashboard = dashboardPort === undefined ? undefined : await startDashboardServer({
    port: dashboardPort,
    tlsDir: process.env.CASSIE_DASHBOARD_TLS_DIR ?? "/etc/cassie/tls",
    auth: fileDashboardAuth(process.env.CASSIE_DASHBOARD_AUTH_FILE ?? `/etc/cassie/${botId}.dashboard.json`, log),
    mode: "hosted",
    bot: { id: botId, venue: config.venue, strategy: config.strategy.id },
    bots: singleBotSource(service, hostname()),
    log,
  });

  // Deployment holds startup until region, venue and signal checks pass.
  // Durable pause/activation state still governs later process restarts.
  if (process.env.CASSIE_AUTOSTART !== "0") {
    await service.start().catch((error) => log.error(`autostart failed: ${(error as Error).message}`));
  }

  let terminating = false;
  const terminate = async (signal: string): Promise<void> => {
    if (terminating) return;
    terminating = true;
    log.info(`${signal} received`);
    // A failed cancellation is logged and the process still exits: native stops stay on
    // the venue, and the next process's first reconciliation protects any late fill.
    try { await service.shutdown(true); }
    catch (error) { log.error(`shutdown failed: ${(error as Error).message}`); }
    await dashboard?.close().catch(() => undefined);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(1), 30_000).unref();
  };
  process.on("SIGTERM", () => void terminate("SIGTERM"));
  process.on("SIGINT", () => void terminate("SIGINT"));
}

main().catch((error) => {
  console.error(`[${new Date().toISOString()}] FATAL ${(error as Error).message}`);
  process.exit(1);
});
