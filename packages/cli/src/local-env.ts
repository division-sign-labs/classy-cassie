// packages/cli/src/local-env.ts
// Narrow dotenv reader for operator-owned .local.env files. Callers name the
// exact variables they need so loading one integration never splashes unrelated
// secrets (wallet keys in particular) into process.env.

import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

export type LocalValueSource = "local-env" | "env";

export interface ResolvedLocalValue {
  value: string;
  source: LocalValueSource;
  /** Human-readable origin. Never includes the value itself. */
  origin: string;
  name: string;
}

function decodeEnvValue(raw: string): string {
  const value = raw.trim();
  if (value.length < 2) return value;
  const quote = value[0];
  if ((quote === '"' || quote === "'") && value.at(-1) === quote) {
    const inner = value.slice(1, -1);
    return quote === '"' ? inner.replace(/\\n/g, "\n").replace(/\\r/g, "\r").replace(/\\"/g, '"') : inner;
  }
  return value.replace(/\s+#.*$/, "").trim();
}

function valueFromEnvFile(contents: string, name: string): string | null {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = contents.match(new RegExp(`^\\s*(?:export\\s+)?${escaped}\\s*=\\s*(.*)$`, "m"));
  if (!match?.[1]) return null;
  const value = decodeEnvValue(match[1]);
  return value.length > 0 ? value : null;
}

/** Find the nearest .local.env, walking from cwd toward the filesystem root. */
export function localEnvPath(startDir = process.cwd()): string | null {
  let dir = resolve(startDir);
  for (;;) {
    const candidate = join(dir, ".local.env");
    if (existsSync(candidate)) return candidate;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/** Resolve the first named variable from the nearest .local.env only. */
export function localEnvValue(names: readonly string[], startDir = process.cwd()): ResolvedLocalValue | null {
  const path = localEnvPath(startDir);
  if (!path) return null;
  try {
    const contents = readFileSync(path, "utf8");
    for (const name of names) {
      const value = valueFromEnvFile(contents, name);
      if (value) return { value, source: "local-env", origin: `${path} (${name})`, name };
    }
  } catch {
    return null;
  }
  return null;
}

/** Resolve the first named variable from the ambient process environment. */
export function environmentValue(names: readonly string[]): ResolvedLocalValue | null {
  for (const name of names) {
    const value = process.env[name];
    if (value) return { value, source: "env", origin: `exported ${name}`, name };
  }
  return null;
}

/** Project-local config deliberately wins over stale long-lived shell exports. */
export function resolveLocalValue(names: readonly string[], startDir = process.cwd()): ResolvedLocalValue | null {
  return localEnvValue(names, startDir) ?? environmentValue(names);
}

/** Read-only Quotient graph credentials: proper-bet's fallback when no Quotient API key resolves. */
export interface GraphCredentials {
  uri: string;
  user: string;
  password: string;
  database?: string;
  /** Where each value came from. Never includes a value. */
  origins: string[];
}

export const GRAPH_CREDENTIAL_NAMES = ["NEO4J_URI", "NEO4J_USER", "NEO4J_PASSWORD"] as const;

/**
 * NEO4J_URI/NEO4J_USER/NEO4J_PASSWORD (NEO4J_DATABASE optional), each from the nearest
 * .local.env and then the environment, the same order as the Quotient key.
 */
export function resolveGraphCredentials(startDir = process.cwd()): GraphCredentials {
  const found = new Map<string, ResolvedLocalValue>();
  for (const name of [...GRAPH_CREDENTIAL_NAMES, "NEO4J_DATABASE"]) {
    const value = resolveLocalValue([name], startDir);
    if (value) found.set(name, value);
  }
  const missing = GRAPH_CREDENTIAL_NAMES.filter((name) => !found.has(name));
  if (missing.length > 0) {
    throw new Error(
      "proper-bet reads Q forecasts through the Quotient API and needs a Quotient API key: set QUOTIENT_API_KEY in the " +
        "environment or nearest .local.env, log in with the quotient CLI, or run `cassie signals-key <bot>`. " +
        `With no key it reads the Quotient graph, which needs ${missing.join(", ")} in the nearest .local.env or the environment.`,
    );
  }
  const database = found.get("NEO4J_DATABASE")?.value;
  return {
    uri: found.get("NEO4J_URI")!.value,
    user: found.get("NEO4J_USER")!.value,
    password: found.get("NEO4J_PASSWORD")!.value,
    ...(database ? { database } : {}),
    origins: [...new Set([...found.values()].map((value) => value.origin))],
  };
}
