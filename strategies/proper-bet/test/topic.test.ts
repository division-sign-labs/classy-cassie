// strategies/proper-bet/test/topic.test.ts
// Parity with /accuracy's topic classifier: every row of the fixture (real Kalshi markets from
// the graph plus synthetic edge cases) carries the topic trade-signals' own accuracyTopic
// returned for it, and the port must agree on all of them.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { TOPIC_KEYS, topicOf, type TopicInput } from "../src/topic.js";

interface Row extends TopicInput { id: string; topic: string }
const fixture = JSON.parse(readFileSync(new URL("./fixtures/topic-parity.json", import.meta.url), "utf8")) as { rows: Row[] };

describe("topic parity with /accuracy", () => {
  it("has a broad fixture", () => {
    expect(fixture.rows.length).toBeGreaterThanOrEqual(150);
    const topics = new Set(fixture.rows.map((r) => r.topic));
    for (const t of ["sports", "commodities", "politics", "elections", "mentions", "geopolitics", "tech-business", "economy", "other"]) expect(topics.has(t)).toBe(true);
    for (const t of topics) expect((TOPIC_KEYS as readonly string[]).includes(t)).toBe(true);
  });

  it("matches trade-signals' accuracyTopic on every row", () => {
    const mismatches = fixture.rows
      .map((r) => ({ id: r.id, expected: r.topic, got: topicOf(r) }))
      .filter((m) => m.got !== m.expected);
    expect(mismatches).toEqual([]);
  });
});
