// packages/cli/test/cloud-init.test.ts

import { describe, expect, it } from "vitest";
import { DEFAULT_REGION, DEFAULT_SIZE, READY_MARKER, RUNTIME_PACKAGE, renderCloudInit, renderWorkspaceOverride } from "../src/cloud-init.js";

describe("renderCloudInit", () => {
  const rendered = renderCloudInit({ runtimeVersion: "1.2.3" });

  it("pins the runtime to the version it was given", () => {
    expect(RUNTIME_PACKAGE).toBe("@quotient-forecasting/cassie");
    expect(rendered).toContain(`${RUNTIME_PACKAGE}@1.2.3`);
    expect(rendered).toContain("Environment=CASSIE_RUNTIME_VERSION=1.2.3");
    expect(rendered).toContain("ExecStart=/usr/bin/cassie runtime");
    expect(rendered).not.toContain("@quotient-forecasting/cassie-runtime-node@");
  });

  it("carries no credential", () => {
    // Droplet user-data is served by the metadata service to anything on the
    // box, so a secret here would be readable by every process it runs.
    for (const name of [
      "CASSIE_BOT_CREDS",
      "QUOTIENT_API_TOKEN",
      "TELEGRAM_BOT_TOKEN",
      "ARES_API_KEY",
      "PRIVATE",
      "signerPk",
      "NEO4J_URI",
      "NEO4J_USER",
      "NEO4J_PASSWORD",
      "NEO4J_DATABASE",
    ]) {
      expect(rendered).not.toContain(name);
    }
    expect(rendered).not.toMatch(/0x[0-9a-fA-F]{64}/);
  });

  it("carries no graph credential in either install mode", () => {
    // proper-bet's NEO4J_* values reach the droplet only in /etc/cassie/<bot>.env over SSH stdin.
    for (const userData of [rendered, renderCloudInit({ runtimeVersion: "1.2.3", tarball: true })]) {
      expect(userData).not.toMatch(/neo4j/i);
    }
  });

  it("runs the bot as an unprivileged user under a template unit", () => {
    expect(rendered).toContain("/etc/systemd/system/cassie@.service");
    expect(rendered).toContain("User=cassie");
    expect(rendered).toContain("NoNewPrivileges=true");
    expect(rendered).toContain("EnvironmentFile=/etc/cassie/%i.env");
  });

  it("leaves the stop path enough time to cancel resting orders", () => {
    expect(rendered).toContain("KillSignal=SIGTERM");
    const timeout = Number(rendered.match(/TimeoutStopSec=(\d+)/)?.[1]);
    expect(timeout).toBeGreaterThanOrEqual(30);
  });

  it("opens ssh and nothing else", () => {
    expect(rendered).toContain("ufw default deny incoming");
    expect(rendered).toContain("ufw allow 22/tcp");
    expect(rendered).toContain("PasswordAuthentication no");
  });

  it("keeps the journal across reboots so `cassie logs` has history", () => {
    expect(rendered).toContain("Storage=persistent");
  });

  it("signals completion with a marker the deploy polls for", () => {
    expect(rendered).toContain(READY_MARKER);
  });

  it("defaults to a Bangalore droplet", () => {
    expect(DEFAULT_REGION).toBe("blr1");
    expect(DEFAULT_SIZE).toBe("s-1vcpu-1gb");
  });

  it("can provision Node and the completion marker while waiting for workspace artifacts", () => {
    const workspace = renderCloudInit({ runtimeVersion: "1.2.3", tarball: true });
    expect(workspace).toContain("apt-get install -y nodejs");
    expect(workspace).toContain(READY_MARKER);
    expect(workspace).toContain("awaiting workspace runtime");
    expect(workspace).not.toContain("npm install");
    expect(workspace).not.toContain("CASSIE_BOT_CREDS");
  });

  it("overrides one bot's executable without changing its sandbox or the global binary", () => {
    expect(renderWorkspaceOverride("local-build")).toBe(
      "[Service]\nExecStart=\nExecStart=/usr/bin/node /opt/cassie/bots/local-build/current/packages/runtime-node/dist/main.js\n",
    );
    expect(() => renderWorkspaceOverride("../other-bot")).toThrow(/invalid bot id/);
  });
});
