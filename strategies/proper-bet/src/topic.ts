// strategies/proper-bet/src/topic.ts
// The /accuracy topic classifier, ported from trade-signals so proper-bet's universe matches
// the topics the research scored. Sources (read-only, trade-signals 88207aa):
//   lib/accuracy/cohort.ts       topicOf (exported there as accuracyTopic), ELECTION_TAGS,
//                                isElectionTag, MENTION_SERIES, ASSET_SECTIONS
//   lib/sports.ts                isSportsMarket
//   lib/assets.ts                ASSETS (graphTicker → section)
//   lib/enterprise-feeds/generated/sections.ts
//                                SECTION_TAG_RULES, VENUE_CATEGORY_RULES, mapTagsToSection,
//                                readsForVenueCategory
// test/topic.test.ts pins the port against trade-signals' own output on real Kalshi rows
// (test/fixtures/topic-parity.json). Change the tables only together with the source.

/** /accuracy topic keys (trade-signals lib/accuracy/model.ts TOPIC_KEYS). */
export const TOPIC_KEYS = [
  "sports", "politics", "elections", "mentions", "geopolitics", "economy",
  "tech-business", "commodities", "crypto", "equities", "culture", "other",
] as const;
export type TopicKey = (typeof TOPIC_KEYS)[number];

type FeedSection = "politics" | "economy" | "commodities" | "equities" | "sports" | "culture" | "geopolitics" | "tech-business" | "crypto";

/** The graph stamps topicOf reads. GraphForecast rows carry exactly these fields. */
export interface TopicInput {
  sport?: string | null;
  league?: string | null;
  category?: string | null;
  seriesTicker?: string | null;
  assetTickers: readonly string[];
  tags: readonly string[];
}

/** lib/assets.ts ASSETS: graph Asset.ticker → home section (assets with a section only). */
const ASSET_SECTIONS = new Map<string, TopicKey>([
  ["WTI", "commodities"], ["BRENT", "commodities"], ["GOLD", "commodities"], ["SILVER", "commodities"],
  ["PLATINUM", "commodities"], ["COPPER", "commodities"], ["NATGAS", "commodities"],
  ["NVDA", "equities"], ["INTC", "equities"], ["META", "equities"], ["TSLA", "equities"],
  ["AAPL", "equities"], ["ORCL", "equities"], ["HOOD", "equities"], ["PLTR", "equities"],
  ["BTC", "crypto"], ["ETH", "crypto"],
]);

/** sections.ts SECTION_TAG_RULES: first match by table order wins, against lowercased tags joined by " · ". */
export const SECTION_TAG_RULES: [FeedSection, RegExp][] = [
  ["politics", /\b(election|primary|primaries|senate|congress|president|presidential|governor|mayor|ballot|midterm|politics|political|vote|poll|policy|legislation|supreme court|impeach)\b/],
  ["economy", /\b(econom|fed|federal reserve|interest rate|rates|inflation|cpi|gdp|recession|jobs|unemployment|payroll|rent|housing|tariff)\b/],
  ["commodities", /\b(commodit|oil|crude|wti|brent|gold|silver|copper|natural gas|energy|opec|wheat|corn)\b/],
  ["equities", /\b(stock|stocks|s&p|s&p 500|nasdaq|dow|equit|earnings|share price)\b/],
  ["sports", /\b(nfl|nba|mlb|nhl|wnba|mls|ncaa|soccer|football|baseball|basketball|hockey|tennis|golf|ufc|f1|formula 1|olympic)\b/],
  ["culture", /\b(music|movie|film|box office|oscar|grammy|emmy|celebrit|entertainment|pop culture|tv|television|award)\b/],
  ["geopolitics", /\b(geopolitic|war|conflict|military|ceasefire|nuclear|missile|nato|diploma|sanction|ukraine|russia|israel|gaza|iran|hezbollah|hamas|middle east|taiwan|north korea|treaty|peace)\b/],
  ["sports", /\b(sport|sports)\b/],
  ["tech-business", /\b(ai|artificial intelligence|tech|openai|anthropic|claude|gpt|gemini|llm|software|chip|semiconductor|crypto|bitcoin|ethereum|spacex|nasa|science|trade|business|finance|ipo)\b/],
];

/** sections.ts VENUE_CATEGORY_RULES (section half): Kalshi's single venue-stamped m.category. */
export const VENUE_CATEGORY_SECTIONS: Record<string, FeedSection | null> = {
  politics: "politics",
  elections: "politics",
  mentions: "politics",
  world: "geopolitics",
  economics: "economy",
  financials: "economy",
  business: "tech-business",
  companies: "equities",
  commodities: "commodities",
  crypto: "crypto",
  sports: "sports",
  "science and technology": "tech-business",
  entertainment: "culture",
};

/** cohort.ts ELECTION_TAGS: tags that name an election contest. */
const ELECTION_TAGS = new Set([
  "elections", "election", "global elections", "world elections", "us election", "usa election",
  "international election props", "main election", "primaries", "primary elections", "midterms",
  "senate midterms", "governor midterms", "house elections", "senate primary", "house primary",
  "governor primary", "republican primary", "democratic primary",
]);
const isElectionTag = (tag: string): boolean =>
  ELECTION_TAGS.has(tag) || tag.endsWith(" elections") || tag.endsWith(" primary") || tag.endsWith(" primaries") || tag.endsWith(" midterms")
  || (tag.endsWith(" election") && tag !== "israel election");

/** cohort.ts MENTION_SERIES: Kalshi count series stamped "Politics" with no tags. */
const MENTION_SERIES = new Set([
  "KXTRUTHSOCIAL", "KXTRUMPAPPROVE", "KXAPRPOTUS", "KXTRUMPACT", "KXEOWEEK", "KXTRUMPPHOTO",
  "KXTRUMPENDORSEMENTS", "KXDCGOLFVISITCOUNT", "KXVHGCB",
]);
const GEOPOLITICS_RULE = SECTION_TAG_RULES.find(([section]) => section === "geopolitics")?.[1];

/** lib/sports.ts: a market the sports ingest stamped. Either stamp is enough. */
export function isSportsMarket(row: { sport?: string | null; league?: string | null }): boolean {
  return row.sport != null || row.league != null;
}

/** sections.ts mapTagsToSection. */
export function mapTagsToSection(tags: readonly string[]): FeedSection | null {
  const haystack = tags.map((t) => t.toLowerCase()).join(" · ");
  for (const [section, re] of SECTION_TAG_RULES) if (re.test(haystack)) return section;
  return null;
}

/** sections.ts readsForVenueCategory(...).section. */
export function sectionForVenueCategory(category: string | null | undefined): FeedSection | null {
  if (!category) return null;
  return VENUE_CATEGORY_SECTIONS[category.trim().toLowerCase()] ?? null;
}

/**
 * /accuracy's topic: a sports stamp, then the market's one asset section, then mentions
 * (tags, venue category, Kalshi count series), elections (tags or category), geopolitics
 * tags, then the tag table, then the venue category, else "other".
 */
export function topicOf(row: TopicInput): TopicKey {
  if (isSportsMarket(row)) return "sports";
  const assets = new Set<TopicKey>();
  for (const ticker of row.assetTickers) {
    const section = ASSET_SECTIONS.get(ticker.trim().toUpperCase());
    if (section) assets.add(section);
  }
  if (assets.size === 1) return [...assets][0]!;
  const tags = row.tags.map((tag) => tag.trim().toLowerCase());
  const category = row.category?.trim().toLowerCase() ?? "";
  const series = row.seriesTicker?.trim().toUpperCase() ?? "";
  if (tags.includes("mentions") || tags.includes("tweet markets") || category === "mentions" || MENTION_SERIES.has(series)) return "mentions";
  if (tags.some(isElectionTag) || category === "elections") return "elections";
  if (GEOPOLITICS_RULE?.test(tags.join(" · "))) return "geopolitics";
  return mapTagsToSection(row.tags) ?? sectionForVenueCategory(row.category) ?? "other";
}

export function isTopicKey(value: string): value is TopicKey {
  return (TOPIC_KEYS as readonly string[]).includes(value);
}
